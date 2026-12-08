import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { Lead, normalizePhone, LEAD_SOURCES, LEAD_STATUSES } from '../models/Lead.js';
import { phoneSearchCandidates } from '../utils/phone.js';
import { DeletedContact } from '../models/DeletedContact.js';
import { Counter } from '../models/Counter.js';
import { Order } from '../models/Order.js';
import { Company } from '../models/Company.js';
import { tenantScope, tenantCompanyId } from '../middleware/auth.js';
import { notifyUsers, adminsOf } from '../utils/notify.js';
import { Cheque } from '../models/Cheque.js';
import { WhatsAppMessage } from '../models/WhatsAppMessage.js';
import { Notification } from '../models/Notification.js';
import { applyAsOf, overlayBuyers, orderCoverage } from '../utils/leadStatusAt.js';
import { monthOrders, reconcileOrderBuyers } from '../utils/orderBuyer.js';

// Human-readable labels for the fields we track edits on — used both in the
// stored history and the admin notification text.
const FIELD_LABELS = {
    name: 'Name', mobile: 'Mobile', country: 'Country', city: 'City', email: 'Email',
    source: 'Source', campaign: 'Campaign', interest: 'Interest', remark: 'Remark',
    delivery: 'Delivery', status: 'Status', followUpAt: 'Follow-up date', owner: 'Owner',
};

// Diff `fields` between the lead's current values and the incoming `body`,
// returning only entries that actually changed (skips undefined-in-body and
// no-op writes). Dates are compared by ISO string so re-saving the same
// followUpAt doesn't count as a change.
function diffFields(lead, body, fields) {
    const changes = [];
    fields.forEach((f) => {
        if (body[f] === undefined) return;
        const before = lead[f] instanceof Date ? lead[f].toISOString() : (lead[f] ?? null);
        const afterRaw = body[f];
        const after = afterRaw instanceof Date ? afterRaw.toISOString() : afterRaw;
        const beforeCmp = before === '' ? null : before;
        const afterCmp = after === '' ? null : after;
        if (String(beforeCmp ?? '') === String(afterCmp ?? '')) return;
        changes.push({ field: f, from: lead[f] ?? null, to: afterRaw ?? null });
    });
    return changes;
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Scope for listing / mutating: company (tenant) + role. Sales see only their
 *  own leads; admins see their whole company; developer sees all/one company. */
const ownerScope = (req) => {
    const t = tenantScope(req);
    return req.user.role === 'sales' ? {...t, owner: req.user._id } : t;
};

// ── Phone duplicate lookup (cross-employee, read-only) ────────────────────────
export const lookupByPhone = asyncHandler(async(req, res) => {
    const { mobile, country } = req.query;
    if (!mobile) return res.json({ success: true, exists: false });

    const key = normalizePhone(mobile, country || 'UAE');
    if (!key || key.replace(/\D/g, '').length < 5) {
        return res.json({ success: true, exists: false });
    }

    // Primary lookup: exact mobileKey (correct country code prepended).
    let lead = await Lead.findOne({ mobileKey: key, ...tenantScope(req) }).select(
        'name mobile country city status interest remark delivery callLogs notes owner ownerName converted orderNo createdAt'
    );

    // Fallback: if not found by exact key, search by raw digit suffix.
    // This catches existing leads whose mobileKey was computed with the wrong
    // dial code (e.g. '971' UAE fallback instead of the correct country code)
    // due to the case-sensitivity bug that has now been fixed. Without this,
    // those leads would never match and would keep generating duplicates.
    if (!lead) {
        const rawDigits = mobile.replace(/\D/g, '');
        if (rawDigits.length >= 6) {
            const suffixRegex = new RegExp(rawDigits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
            lead = await Lead.findOne({ mobileKey: suffixRegex, ...tenantScope(req) }).select(
                'name mobile country city status interest remark delivery callLogs notes owner ownerName converted orderNo createdAt'
            );
        }
    }

    if (!lead) return res.json({ success: true, exists: false });

    const ownedByMe = String(lead.owner) === String(req.user._id);
    return res.json({
        success: true,
        exists: true,
        ownedByMe,
        lead: {
            _id: lead._id,
            name: lead.name,
            mobile: lead.mobile,
            country: lead.country,
            city: lead.city,
            status: lead.status,
            interest: lead.interest,
            remark: lead.remark,
            delivery: lead.delivery,
            converted: lead.converted,
            orderNo: lead.orderNo,
            ownerName: lead.ownerName,
            callLogs: lead.callLogs,
            notes: lead.notes,
            createdAt: lead.createdAt,
        },
    });
});

// ── List all leads visible to the user ───────────────────────────────────────
export const listLeads = asyncHandler(async(req, res) => {
    const { search, status, source, converted } = req.query;
    const q = {...ownerScope(req) };

    if (status) q.status = status;
    if (source) q.source = source;
    if (converted === 'yes') q.converted = true;
    if (converted === 'no') q.converted = false;
    if (search) {
        const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        q.$or = [{ name: rx }, { mobile: rx }, { email: rx }, { city: rx }];
        // Phone-aware search: matches regardless of whether the typed number
        // includes the country code, a leading trunk zero, or any punctuation
        // — see phoneSearchCandidates for why this needs its own handling.
        const phone = phoneSearchCandidates(search);
        if (phone) q.$or.push({ mobileKey: phone.mobileKeyRegex });
    }

    // Support ?fields=_id,name,mobile,... for lean projections (e.g. blast modal).
    // When fields param is present, return plain objects — no toObject/toSafeJSON overhead.
    const { fields } = req.query;
    if (fields) {
        const projection = fields.split(',').reduce((acc, f) => { acc[f.trim()] = 1; return acc; }, {});
        const leanLeads = await Lead.find(q).select(projection).sort({ createdAt: -1 }).lean();
        return res.json({ success: true, leads: leanLeads });
    }

    // Select only the fields the list view needs — excludes heavy arrays
    // (editHistory, callLogs full text) to keep payload small for 7500+ leads.
    // The lead detail page fetches the full document separately.
    const projection = {
        name: 1, mobile: 1, altMobile: 1, country: 1, city: 1,
        email: 1, source: 1, campaign: 1, interest: 1, remark: 1,
        status: 1, converted: 1, orderNo: 1, owner: 1, ownerName: 1,
        mobileKey: 1, createdAt: 1, updatedAt: 1, delivery: 1,
        followUpAt: 1, monthlyReset: 1,
        // Include notes + callLogs summary (count only via slice trick)
        notes: { $slice: -1 },      // last note only for list display
        callLogs: { $slice: -1 },   // last call only
        // editHistory: admin gets it on detail page, skip on list
    };

    // ?asOf=YYYY-MM-DD[&from=YYYY-MM-DD][&tz=<Date#getTimezoneOffset>]
    // Returns each lead with the status it HAD at the end of `asOf` (so a
    // customer who bought on the 30th is a Buyer in the 30th's report even
    // though the monthly reset turned them into an Opportunity on the 1st).
    // editHistory is used server-side only and never sent to the browser, so
    // this works for sales users too.
    if (req.query.asOf) {
        const withHist = {...projection, 'editHistory.at': 1, 'editHistory.changes': 1 };
        const raw = await Lead.find(q, withHist).sort({ createdAt: -1 }).lean();
        // Non-cancelled orders dated inside [from, asOf] — compared by calendar day
        // (the order form stores its "Order date" as a plain date), so the result
        // doesn't shift with the viewer's timezone.
        let orders = null;
        const dayRe = /^\d{4}-\d{2}-\d{2}$/;
        if (req.query.from && dayRe.test(req.query.from) && dayRe.test(req.query.asOf)) {
            orders = await Order.find({
                ...tenantScope(req),
                status: { $ne: 'Cancelled' },
                date: {
                    $gte: new Date(`${req.query.from}T00:00:00.000Z`),
                    $lte: new Date(`${req.query.asOf}T23:59:59.999Z`),
                },
            }).select('orderNo mobile country salesperson').lean();
        }
        const leads = applyAsOf(raw, { asOf: req.query.asOf, from: req.query.from, tz: req.query.tz, orders });
        return res.json({ success: true, leads });
    }

    // Admin gets editHistory only when explicitly requested (?with=editHistory)
    if (req.user.role === 'admin' && req.query.with === 'editHistory') {
        delete projection.notes;
        delete projection.callLogs;
        const fullLeads = await Lead.find(q).sort({ createdAt: -1 }).lean();
        return res.json({ success: true, leads: fullLeads });
    }

    const leads = await Lead.find(q, projection).sort({ createdAt: -1 }).lean();

    // ?buyersMonth=YYYY-MM (sent by the Leads page, no date filter): leads with an order dated
    // in that month count as Buyers even if their stored status hasn't caught up.
    if (/^\d{4}-\d{2}$/.test(String(req.query.buyersMonth || ''))) {
        const orders = await monthOrders(req.query.buyersMonth, tenantCompanyId(req));
        // Coverage is only meaningful when this user sees every lead (admin), otherwise
        // orders of other people's customers would look like "no lead".
        const meta = req.user.role === 'sales' ? undefined : { month: req.query.buyersMonth, ...orderCoverage(leads, orders) };
        return res.json({ success: true, leads: overlayBuyers(leads, orders), meta });
    }
    res.json({ success: true, leads });
});

// ── Orders vs Buyers check / repair for a month (admin only) ─────────────────
// GET  /leads/order-check?month=YYYY-MM         → report only
// POST /leads/order-check { month, createMissing } → mark the matching leads as Buyers
//      (current month only — a past month's buyers can't be created "now")
const currentMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
export const orderCheck = asyncHandler(async(req, res) => {
    const month = req.query.month || currentMonth();
    if (!/^\d{4}-\d{2}$/.test(month)) throw new ApiError(400, 'month must look like 2026-11');
    const result = await reconcileOrderBuyers({ month, company: tenantCompanyId(req) });
    res.json({ success: true, month, ...result });
});
export const orderCheckFix = asyncHandler(async(req, res) => {
    const month = req.body.month || currentMonth();
    if (month !== currentMonth()) throw new ApiError(400, 'Buyers can only be repaired for the current month');
    const result = await reconcileOrderBuyers({ month, company: tenantCompanyId(req), apply: true, createMissing: !!req.body.createMissing });
    res.json({ success: true, month, ...result });
});

// ── Get single lead (owner OR any authenticated user — for cross-employee view) ──
export const getLead = asyncHandler(async(req, res) => {
    // Any authenticated employee may view a lead (to see the discussion)
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');

    const isOwner = String(lead.owner) === String(req.user._id);
    const canEdit = isOwner || req.user.role === 'admin';
    const canContribute = true; // any employee can add calls/notes

    // Edit history is admin-only.
    const out = req.user.role === 'admin' ?
        lead :
        (() => { const o = lead.toObject(); delete o.editHistory; return o; })();

    res.json({ success: true, lead: out, isOwner, canEdit, canContribute });
});

// ── Create lead (checks for duplicate phone) ──────────────────────────────────
export const createLead = asyncHandler(async(req, res) => {
    const { name, mobile, altMobile, altCountry, country = 'UAE', city, email, source, campaign, interest, remark, delivery, status, owner } = req.body;

    if (!name || !name.trim()) throw new ApiError(400, 'Lead name is required');

    // City is optional (blank is stored as '').

    // Resolve the target company up front (not just req.user.company, which
    // is empty for the developer role) so the duplicate guard checks the
    // SAME company the lead will actually be created in.
    const companyId = tenantCompanyId(req);

    // Duplicate phone guard
    if (mobile && mobile.trim()) {
        const key = normalizePhone(mobile, country);
        // Primary check: exact mobileKey match.
        let existing = key ? await Lead.findOne({ mobileKey: key, company: companyId }) : null;
        // Fallback: raw digit suffix match — catches leads stored with a wrong
        // dial code (from the now-fixed case-sensitivity bug in normalizePhone).
        if (!existing) {
            const rawDigits = String(mobile).replace(/\D/g, '');
            if (rawDigits.length >= 6) {
                const suffixRegex = new RegExp(rawDigits.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
                existing = await Lead.findOne({ mobileKey: suffixRegex, company: companyId });
            }
        }
        if (existing) {
            const ownedByMe = String(existing.owner) === String(req.user._id);
            return res.status(409).json({
                success: false,
                message: 'A lead with this phone number already exists.',
                details: {
                    duplicate: true,
                    leadId: existing._id,
                    ownedByMe,
                    ownerName: existing.ownerName,
                },
            });
        }
    }

    // Resolve owner
    let ownerId = req.user._id;
    let ownerName = req.user.name;
    if (req.user.role === 'admin' && owner) {
        const { User } = await
        import ('../models/User.js');
        // Owner must belong to the SAME company — never assign across tenants.
        const u = await User.findOne({ _id: owner, company: tenantCompanyId(req) });
        if (u) { ownerId = u._id;
            ownerName = u.name; }
    }

    // Enforce the company's lead limit (0 = unlimited).
    const company = await Company.findById(companyId);
    if (!company) throw new ApiError(404, 'Company not found');
    const leadLimit = (company.limits && company.limits.maxLeads) ? company.limits.maxLeads : 0;
    if (leadLimit > 0) {
        const current = await Lead.countDocuments({ company: companyId });
        if (current >= leadLimit) {
            throw new ApiError(403, `Lead limit reached: this company allows a maximum of ${leadLimit} leads.`);
        }
    }

    let lead;
    try {
        lead = await Lead.create({
            company: companyId,
            name,
            mobile,
            altMobile,
            altCountry: altCountry || country,
            country,
            city,
            email,
            source,
            campaign,
            interest,
            remark,
            delivery,
            status: status || 'New',
            owner: ownerId,
            ownerName,
        });
    } catch (err) {
        // The unique (company, mobileKey) index is the real guarantee against
        // duplicates — it can reject an insert here even if the pre-check
        // above raced with another near-simultaneous request. Converted to
        // the same friendly duplicate response as the pre-check, rather than
        // a raw 500, so the caller (e.g. the Order Form) handles it identically.
        if (err && err.code === 11000) {
            const key = normalizePhone(mobile, country);
            const existing = key ? await Lead.findOne({ mobileKey: key, company: companyId }) : null;
            return res.status(409).json({
                success: false,
                message: 'A lead with this phone number already exists.',
                details: {
                    duplicate: true,
                    leadId: existing ? existing._id : null,
                    ownedByMe: existing ? String(existing.owner) === String(req.user._id) : false,
                    ownerName: existing ? existing.ownerName : '',
                },
            });
        }
        throw err;
    }

    res.status(201).json({ success: true, lead });
});

// ── Bulk import (POST /leads/bulk) ────────────────────────────────────────────
// Used by the Leads page "Import CSV". One request carries up to
// BULK_MAX leads, so a 1000–2000 row file no longer burns one API call per row
// (which used to hit the 300-requests / 15-min rate limit).
const BULK_MAX = 2000;

export const bulkCreateLeads = asyncHandler(async (req, res) => {
    const rows = Array.isArray(req.body?.leads) ? req.body.leads : [];
    if (!rows.length) throw new ApiError(400, 'No leads supplied');
    if (rows.length > BULK_MAX) {
        throw new ApiError(400,
            `Import limit exceeded: a single import can contain at most ${BULK_MAX} leads, but this file has ${rows.length}. Split it into smaller files.`,
            { importLimitExceeded: true, max: BULK_MAX, requested: rows.length });
    }

    const companyId = tenantCompanyId(req);
    const company = await Company.findById(companyId);
    if (!company) throw new ApiError(404, 'Company not found');


    // Pre-load existing leads for this company by phone key (for merge)
    const keysInFile = rows
        .map((r) => normalizePhone(r?.mobile, r?.country || 'UAE'))
        .filter(Boolean);
    const existingLeads = keysInFile.length
        ? await Lead.find({ company: companyId, mobileKey: { $in: keysInFile } }).lean()
        : [];
    const existingByKey = new Map(existingLeads.map((l) => [l.mobileKey, l]));
    const seen = new Set();

    const docs   = [];
    const docRow = [];
    const merges = [];
    const errors = [];
    let skipped  = 0;
    let merged   = 0;
    const str = (v) => (v == null ? '' : String(v).trim());

    rows.forEach((r, i) => {
        const rowNo = i + 1;
        const name = str(r?.name);
        const city = str(r?.city);
        if (!name) return errors.push(`Row ${rowNo}: name is required`);

        const country   = str(r.country) || 'UAE';
        const mobile    = str(r.mobile);
        const mobileKey = normalizePhone(mobile, country);

        if (mobileKey && seen.has(mobileKey)) { skipped++; return; }

        if (mobileKey && existingByKey.has(mobileKey)) {
            const existing = existingByKey.get(mobileKey);
            const updates  = {};
            const changes  = [];
            const fieldMap = {
                name,
                city,
                email:    str(r.email),
                source:   LEAD_SOURCES.includes(r.source) ? r.source : existing.source,
                campaign: str(r.campaign) || existing.campaign,
                interest: str(r.interest) || existing.interest,
                remark:   str(r.remark)   || existing.remark,
                delivery: str(r.delivery) || existing.delivery,
                status:   LEAD_STATUSES.includes(r.status) ? r.status : existing.status,
            };
            for (const [field, newVal] of Object.entries(fieldMap)) {
                const oldVal = String(existing[field] || '');
                if (newVal && newVal !== oldVal) {
                    updates[field] = newVal;
                    changes.push({ field, from: oldVal, to: newVal });
                }
            }
            if (changes.length) { merges.push({ id: existing._id, updates, changes }); merged++; }
            else skipped++;
            if (mobileKey) seen.add(mobileKey);
            return;
        }

        const doc = new Lead({
            company: companyId,
            name, mobile, country, city,
            altCountry: country,
            email:    str(r.email),
            source:   LEAD_SOURCES.includes(r.source) ? r.source : 'Other',
            campaign: str(r.campaign),
            interest: str(r.interest),
            remark:   str(r.remark),
            delivery: str(r.delivery),
            status:   LEAD_STATUSES.includes(r.status) ? r.status : 'New',
            owner:    req.user._id,
            ownerName: req.user.name,
            mobileKey,
        });
        const vErr = doc.validateSync();
        if (vErr) return errors.push(`Row ${rowNo} (${name}): ${Object.values(vErr.errors).map((e) => e.message).join(', ')}`);

        if (mobileKey) seen.add(mobileKey);
        docs.push(doc);
        docRow.push(rowNo);
    });

    // Company lead limit (0 = unlimited). Checked against the NEW leads only
    // (duplicates/invalid rows already removed). All-or-nothing: if the file
    // would go over the limit, nothing is imported and the exact numbers are
    // returned so the user knows how many rows to remove.
    const leadLimit = (company.limits && company.limits.maxLeads) ? company.limits.maxLeads : 0;
    if (leadLimit > 0 && docs.length) {
        const current = await Lead.countDocuments({ company: companyId });
        const available = Math.max(0, leadLimit - current);
        if (docs.length > available) {
            throw new ApiError(403,
                available === 0
                    ? `Lead limit exceeded: your company's limit is ${leadLimit} leads and you already have ${current}. No more leads can be added — contact your administrator to increase the limit.`
                    : `Lead limit exceeded: your company's limit is ${leadLimit} leads and you already have ${current}, so only ${available} more can be added. This file has ${docs.length} new leads — remove ${docs.length - available} rows and try again.`,
                { limitExceeded: true, limit: leadLimit, current, available, requested: docs.length }
            );
        }
    }

    let created = docs.length;
    if (docs.length) {
        try {
            // ordered:false → one bad row doesn't stop the rest
            await Lead.insertMany(docs, { ordered: false });
        } catch (err) {
            const writeErrors = err.writeErrors || (err.writeError ? [err.writeError] : []);
            if (!writeErrors.length) throw err;
            created = docs.length - writeErrors.length;
            for (const we of writeErrors) {
                const rowNo = docRow[we.index ?? we.err?.index] ?? '?';
                if ((we.code ?? we.err?.code) === 11000) skipped++; // raced duplicate
                else errors.push(`Row ${rowNo}: ${we.errmsg || we.err?.errmsg || 'insert failed'}`);
            }
        }
    }

    // Apply merges — update existing leads + log to editHistory
    if (merges.length) {
        await Promise.allSettled(merges.map(async ({ id, updates, changes }) => {
            try {
                await Lead.findByIdAndUpdate(id, {
                    $set: updates,
                    $push: {
                        editHistory: {
                            by: req.user._id,
                            byName: req.user.name,
                            at: new Date(),
                            changes,
                        },
                    },
                });
            } catch (e) {
                errors.push(`Merge failed for lead ${id}: ${e.message}`);
            }
        }));
    }

    res.status(201).json({ success: true, created, merged, skipped, failed: errors.length, errors });
});

// ── Update core fields (owner or admin only) ──────────────────────────────────
// NOTE: `mobile` / `country` are deliberately NOT in the editable fields below.
// A lead's phone number is immutable once created — enforced in the UI (the
// Mobile input is read-only on edit) and mirrored here so the same rule holds
// for any direct API call too. This is what keeps the company-wide "one lead
// per phone number" guarantee airtight: the only way a mobileKey is ever set
// is at createLead time, where it's guarded by both a pre-check and the
// unique (company, mobileKey) index. If the number is genuinely wrong, use
// deleteLead + createLead (or mergeLeads) instead of changing it in place.
// ── Bulk UPDATE of existing leads (admin only) ───────────────────────────────
// Counterpart to the CSV import: the admin exports leads (each row carries its
// Lead ID), edits the file, and re-uploads it. Rows are matched by _id — never
// by phone — so a corrected phone number updates the lead instead of creating
// a duplicate. Only fields present on a row are touched; every real change is
// recorded in the lead's editHistory exactly like a manual edit.
//
// PUT /leads/bulk-update   body: { updates: [{ _id, name?, mobile?, country?,
//   email?, city?, source?, campaign?, interest?, remark?, delivery?, status?,
//   owner? (user NAME), followUpAt? ('YYYY-MM-DD' | '') }] }
const BULK_UPDATE_MAX = 1000;
const OID_RX = /^[0-9a-fA-F]{24}$/;

export const bulkUpdateLeads = asyncHandler(async (req, res) => {
    const rows = Array.isArray(req.body?.updates) ? req.body.updates : [];
    if (!rows.length) throw new ApiError(400, 'No updates supplied');
    if (rows.length > BULK_UPDATE_MAX) {
        throw new ApiError(400, `At most ${BULK_UPDATE_MAX} leads can be updated per request (received ${rows.length}).`);
    }

    const scope = tenantScope(req);
    const ids = [...new Set(rows.map((r) => String(r?._id || '')).filter((id) => OID_RX.test(id)))];
    const leads = await Lead.find({ _id: { $in: ids }, ...scope });
    const leadById = new Map(leads.map((l) => [String(l._id), l]));

    // Company users, for resolving the Owner column by name.
    const { User } = await import('../models/User.js');
    const companyId = leads[0]?.company || tenantCompanyId(req);
    const users = await User.find({ company: companyId }).select('name').lean();
    const usersByName = new Map();
    users.forEach((u) => {
        const k = String(u.name || '').trim().toLowerCase();
        if (!usersByName.has(k)) usersByName.set(k, []);
        usersByName.get(k).push(u);
    });

    const str = (v) => (v == null ? '' : String(v).trim());
    const result = { updated: 0, unchanged: 0, failed: 0, errors: [] };
    const fail = (label, msg) => { result.failed++; result.errors.push(`${label}: ${msg}`); };
    const touched = [];

    for (const r of rows) {
        const id = String(r?._id || '');
        const label = r?.name ? `${r.name}` : (id || 'row');
        if (!OID_RX.test(id)) { fail(label, 'missing or invalid Lead ID'); continue; }
        const lead = leadById.get(id);
        if (!lead) { fail(label, 'lead not found (deleted, or belongs to another company)'); continue; }
        const tag = `${lead.name}`;

        try {
            const next = {};          // simple fields → new value
            const changes = [];       // editHistory entries

            // ── simple text fields ──────────────────────────────────────
            if (r.name !== undefined) {
                const v = str(r.name);
                if (!v) throw new Error('name cannot be empty');
                next.name = v;
            }
            ['city', 'campaign', 'interest', 'remark', 'delivery'].forEach((f) => {
                if (r[f] !== undefined) next[f] = str(r[f]);
            });
            if (r.email !== undefined) {
                const v = str(r.email).toLowerCase();
                if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error(`invalid email "${v}"`);
                next.email = v;
            }
            if (r.source !== undefined && str(r.source)) {
                const v = str(r.source);
                const match = LEAD_SOURCES.find((s) => s.toLowerCase() === v.toLowerCase());
                if (!match) throw new Error(`unknown source "${v}" (use: ${LEAD_SOURCES.join(', ')})`);
                next.source = match;
            }
            if (r.status !== undefined && str(r.status)) {
                const v = str(r.status);
                const match = LEAD_STATUSES.find((s) => s.toLowerCase() === v.toLowerCase());
                if (!match) throw new Error(`unknown status "${v}" (use: ${LEAD_STATUSES.join(', ')})`);
                if (match === 'Won' && lead.status !== 'Won') {
                    throw new Error('status "Won" is set by converting the lead to an order, not by bulk update');
                }
                next.status = match;
            }
            if (r.country !== undefined && str(r.country)) next.country = str(r.country);

            // ── follow-up date ──────────────────────────────────────────
            if (r.followUpAt !== undefined) {
                const v = str(r.followUpAt);
                if (!v) next.followUpAt = null;
                else {
                    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T09:00:00` : v);
                    if (Number.isNaN(d.getTime())) throw new Error(`invalid follow-up date "${v}" (use YYYY-MM-DD)`);
                    next.followUpAt = d;
                }
            }

            // ── diff the simple fields ──────────────────────────────────
            const simple = ['name', 'country', 'city', 'email', 'source', 'campaign', 'interest', 'remark', 'delivery', 'status', 'followUpAt'];
            const fieldChanges = diffFields(lead, next, simple);
            changes.push(...fieldChanges);

            // ── mobile / country → mobileKey, with duplicate guard ─────
            const newCountry = next.country !== undefined ? next.country : lead.country;
            let newMobile = lead.mobile;
            if (r.mobile !== undefined && str(r.mobile)) {
                const raw = str(r.mobile);
                if (/e\+?\d+$/i.test(raw) && /^[\d.]+e/i.test(raw)) {
                    throw new Error(`mobile "${raw}" was converted to scientific notation by Excel — format the column as Text and re-enter it`);
                }
                const digits = raw.replace(/\D/g, '');
                if (digits.length < 6) throw new Error(`mobile "${raw}" is too short`);
                newMobile = raw;
            }
            const oldKey = lead.mobileKey || '';
            const newKey = normalizePhone(newMobile, newCountry);
            if (newKey && newKey !== oldKey) {
                const dup = await Lead.findOne({ mobileKey: newKey, company: lead.company, _id: { $ne: lead._id } }).select('name').lean();
                if (dup) throw new Error(`mobile ${newMobile} is already assigned to lead "${dup.name}"`);
                if (newMobile !== lead.mobile) changes.push({ field: 'mobile', from: lead.mobile, to: newMobile });
            } else if (newMobile !== lead.mobile && normalizePhone(newMobile, newCountry) === oldKey) {
                // same number written differently — keep the stored value
                newMobile = lead.mobile;
            }

            // ── owner (by name) ─────────────────────────────────────────
            let newOwner = null;
            if (r.owner !== undefined && str(r.owner) && str(r.owner) !== (lead.ownerName || '')) {
                const matches = usersByName.get(str(r.owner).toLowerCase()) || [];
                if (!matches.length) throw new Error(`owner "${str(r.owner)}" not found`);
                if (matches.length > 1) throw new Error(`owner name "${str(r.owner)}" matches more than one user`);
                if (String(matches[0]._id) !== String(lead.owner)) {
                    newOwner = matches[0];
                    changes.push({ field: 'owner', from: lead.ownerName || null, to: newOwner.name });
                }
            }

            if (!changes.length) { result.unchanged++; continue; }

            // ── apply ───────────────────────────────────────────────────
            fieldChanges.forEach((c) => { lead[c.field] = next[c.field]; });
            if (newMobile !== lead.mobile) lead.mobile = newMobile;
            if (newKey && newKey !== oldKey) lead.mobileKey = newKey;
            if (newOwner) { lead.owner = newOwner._id; lead.ownerName = newOwner.name; }
            lead.editHistory.push({ by: req.user._id, byName: `${req.user.name} (bulk update)`, changes });
            await lead.save();

            result.updated++;
            touched.push(lead.name);
        } catch (err) {
            // Duplicate-key from the unique (company, mobileKey) index is a race backstop.
            const msg = err?.code === 11000 ? 'that mobile number already belongs to another lead' : (err.message || 'update failed');
            fail(tag, msg);
        }
    }

    // One summary notification for the other admins instead of one per lead.
    if (result.updated) {
        const admins = await adminsOf(companyId);
        const recipients = admins.filter((id) => String(id) !== String(req.user._id));
        if (recipients.length) {
            notifyUsers({
                company: companyId,
                recipients,
                type: 'lead-edited',
                title: `Bulk lead update: ${result.updated} lead${result.updated === 1 ? '' : 's'}`,
                body: `${req.user.name} updated ${result.updated} lead${result.updated === 1 ? '' : 's'} via file upload.`,
                link: '/leads',
            });
        }
    }

    res.json({ success: true, ...result });
});


export const updateLead = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');

    const isOwner = String(lead.owner) === String(req.user._id);
    if (!isOwner && req.user.role !== 'admin') {
        throw new ApiError(403, 'Only the lead owner or an admin can edit core details');
    }

    const fields = ['name', 'country', 'altMobile', 'altCountry', 'city', 'email', 'source', 'campaign', 'interest', 'remark', 'delivery', 'status', 'followUpAt'];

    // Capture the diff BEFORE applying changes, so the history/notification
    // reflect exactly what this save actually changed.
    const changes = diffFields(lead, req.body, fields);

    fields.forEach((f) => { if (req.body[f] !== undefined) lead[f] = req.body[f]; });

    // Admin can update mobile number and/or country.
    // Recalculate mobileKey whenever either mobile or country changes.
    const mobileChanged = req.user.role === 'admin' && req.body.mobile !== undefined && String(req.body.mobile).trim() !== lead.mobile;
    const countryChanged = req.body.country !== undefined && req.body.country !== lead.country;

    if (req.user.role === 'admin' && (mobileChanged || countryChanged)) {
        const newMobile = mobileChanged ? String(req.body.mobile).trim() : lead.mobile;
        const newCountry = lead.country; // already updated above by fields.forEach
        const newKey = normalizePhone(newMobile, newCountry);
        if (newKey) {
            // Check no other lead in this company has the same mobileKey.
            const duplicate = await Lead.findOne({
                mobileKey: newKey,
                company: lead.company,
                _id: { $ne: lead._id },
            });
            if (duplicate) {
                throw new ApiError(409, `This mobile number is already assigned to lead "${duplicate.name}".`);
            }
            lead.mobileKey = newKey;
        }
        if (mobileChanged) {
            changes.push({ field: 'mobile', from: lead.mobile, to: newMobile });
            lead.mobile = newMobile;
        }
    }

    // Admin can re-assign owner. Failures are reported instead of being silently
    // ignored — previously a bad/missing owner still returned "Lead updated".
    if (req.body.owner && String(req.body.owner) !== String(lead.owner)) {
        if (req.user.role !== 'admin') throw new ApiError(403, 'Only an admin can re-assign a lead');
        if (!mongoose.Types.ObjectId.isValid(String(req.body.owner))) {
            throw new ApiError(400, `Invalid owner id "${req.body.owner}"`);
        }
        const { User } = await
        import ('../models/User.js');
        // Re-assignment is restricted to users within the same company.
        const u = await User.findOne({ _id: req.body.owner, company: lead.company });
        if (!u) throw new ApiError(400, 'Selected owner was not found in this company');
        if (String(u._id) !== String(lead.owner)) {
            changes.push({ field: 'owner', from: lead.ownerName || null, to: u.name });
            lead.owner = u._id;
            lead.ownerName = u.name;
        }
    }

    if (changes.length) {
        lead.editHistory.push({ by: req.user._id, byName: req.user.name, changes });
    }

    await lead.save();

    // Notify every admin whenever a lead is edited — the owner themselves
    // doesn't need a notification for their own edit, so admins only.
    if (changes.length) {
        const admins = await adminsOf(lead.company);
        // Don't also notify the editor if they happen to be an admin — they
        // already know they just made the change.
        const recipients = admins.filter((id) => String(id) !== String(req.user._id));
        if (recipients.length) {
            const summary = changes.map((c) => FIELD_LABELS[c.field] || c.field).join(', ');
            notifyUsers({
                company: lead.company,
                recipients,
                type: 'lead-edited',
                title: `Lead edited: ${lead.name}`,
                body: `${req.user.name} updated ${summary}.`,
                link: `/leads/${lead._id}`,
                lead: lead._id,
            });
        }
    }

    res.json({ success: true, lead });
});

// ── Set status (owner or admin only) ─────────────────────────────────────────
export const setLeadStatus = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');

    const isOwner = String(lead.owner) === String(req.user._id);
    if (!isOwner && req.user.role !== 'admin') {
        throw new ApiError(403, 'Only the owner or admin can change status');
    }

    const prevStatus = lead.status;
    lead.status = req.body.status;

    if (prevStatus !== lead.status) {
        lead.editHistory.push({
            by: req.user._id,
            byName: req.user.name,
            changes: [{ field: 'status', from: prevStatus, to: lead.status }],
        });
    }

    await lead.save();

    if (prevStatus !== lead.status) {
        const admins = await adminsOf(lead.company);
        const recipients = admins.filter((id) => String(id) !== String(req.user._id));
        if (recipients.length) {
            notifyUsers({
                company: lead.company,
                recipients,
                type: 'lead-edited',
                title: `Lead edited: ${lead.name}`,
                body: `${req.user.name} changed Status from "${prevStatus}" to "${lead.status}".`,
                link: `/leads/${lead._id}`,
                lead: lead._id,
            });
        }
    }

    res.json({ success: true, lead });
});

// ── Log a call (any authenticated employee can contribute) ────────────────────
export const logCall = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');
    if (!req.body.summary || !req.body.summary.trim()) throw new ApiError(400, 'Call summary is required');

    lead.callLogs.push({
        summary: req.body.summary.trim(),
        by: req.user._id,
        byName: req.user.name,
    });
    await lead.save();
    res.json({ success: true, lead });
});

// ── Add a note (any authenticated employee can contribute) ────────────────────
export const addNote = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');
    if (!req.body.text || !req.body.text.trim()) throw new ApiError(400, 'Note text is required');

    lead.notes.push({
        text: req.body.text.trim(),
        by: req.user._id,
        byName: req.user.name,
    });
    await lead.save();
    res.json({ success: true, lead });
});

// ── Convert lead → Order ──────────────────────────────────────────────────────

// ── Mark lead as Buyer (Won) from Order Form ─────────────────────────────────
// Lightweight alternative to convertLead — used when an order is already
// created via the Order Form. Just marks the lead Won + sets orderNo without
// creating a duplicate order.
export const markLeadBuyer = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');
    // Do NOT early-return if already converted — monthly reset sets status back
    // to Interested while keeping converted=true, so returning customers need
    // to be re-marked as Buyer when they place a new order.
    // Only skip if already Won (Buyer) to avoid noise in editHistory.
    if (lead.status === 'Won') return res.json({ success: true, lead });

    const { orderNo } = req.body;
    const changes = [{ field: 'status', from: lead.status, to: 'Won' }];

    lead.converted = true;
    lead.status    = 'Won';
    if (orderNo) lead.orderNo = orderNo;

    // Re-assign lead owner to the employee who created the order
    // Only reassign if different from current owner
    if (String(lead.owner) !== String(req.user._id)) {
        changes.push({ field: 'owner', from: lead.ownerName || String(lead.owner), to: req.user.name });
        lead.owner     = req.user._id;
        lead.ownerName = req.user.name;
    }

    lead.editHistory.push({
        by: req.user._id,
        byName: req.user.name,
        at: new Date(),
        changes,
    });
    await lead.save();

    res.json({ success: true, lead });
});

export const convertLead = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');

    const isOwner = String(lead.owner) === String(req.user._id);
    if (!isOwner && req.user.role !== 'admin') {
        throw new ApiError(403, 'Only the owner or admin can convert a lead');
    }
    if (lead.converted) throw new ApiError(400, 'Lead is already converted');

    const { items = [], discount = 0 } = req.body;
    if (!items.length) throw new ApiError(400, 'At least one order item is required');

    const companyId = tenantCompanyId(req);
    const orderNo = await Counter.next(`orderNo:${companyId}`);

    const order = new Order({
        company: companyId,
        orderNo,
        customer: lead.name,
        mobile: lead.mobile,
        country: lead.country,
        city: lead.city,
        delivery: lead.delivery,
        items,
        discount,
        salesperson: lead.owner,
        salespersonName: lead.ownerName,
        createdBy: req.user._id,
        statusHistory: [{ status: 'Pending', note: `Converted from lead`, by: req.user._id, byName: req.user.name }],
    });
    order.recalc();
    await order.save();

    const prevStatus = lead.status;
    lead.converted = true;
    lead.orderNo = orderNo;
    lead.status = 'Won';
    if (prevStatus !== 'Won') {
        // Log it so reports can tell when this customer became a Buyer.
        lead.editHistory.push({
            by: req.user._id,
            byName: req.user.name,
            at: new Date(),
            changes: [{ field: 'status', from: prevStatus, to: 'Won' }],
        });
    }
    await lead.save();

    res.json({ success: true, lead, order });
});

// ── Duplicate leads: find & merge (admin only) ───────────────────────────────
// Groups existing leads that share the same normalised phone number
// (mobileKey) within the company — this is for cleaning up leads that were
// already duplicated before the create-time guard existed/applied, or from
// any other historical gap. Empty/blank mobileKey is excluded so leads with
// no phone number never get grouped together.
export const listDuplicateLeads = asyncHandler(async(req, res) => {
    const companyId = tenantCompanyId(req);

    const groups = await Lead.aggregate([
        { $match: { company: companyId, mobileKey: { $ne: '' } } },
        { $group: { _id: '$mobileKey', ids: { $push: '$_id' }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
    ]);

    if (!groups.length) return res.json({ success: true, groups: [] });

    const allIds = groups.flatMap((g) => g.ids);
    const leads = await Lead.find({ _id: { $in: allIds } })
        .select('name mobile country city status owner ownerName converted orderNo createdAt callLogs notes mobileKey')
        .lean();
    const byId = new Map(leads.map((l) => [String(l._id), l]));

    const out = groups.map((g) => ({
        mobileKey: g._id,
        leads: g.ids
            .map((id) => byId.get(String(id)))
            .filter(Boolean)
            .map((l) => ({
                id: l._id,
                name: l.name,
                mobile: l.mobile,
                country: l.country,
                city: l.city,
                status: l.status,
                owner: l.owner,
                ownerName: l.ownerName,
                converted: l.converted,
                orderNo: l.orderNo,
                callLogCount: (l.callLogs || []).length,
                noteCount: (l.notes || []).length,
                createdAt: l.createdAt,
            }))
            .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)),
    }));

    res.json({ success: true, groups: out });
});

// Merges one or more duplicate leads into a single "keep" lead: combines call
// logs, notes, and edit history; reassigns any Cheque / WhatsAppMessage /
// Notification records pointing at a merged-away lead; archives each merged
// lead to DeletedContact (same append-only archive used for outright
// deletion); then removes the merged-away lead documents. Never touches
// Orders/Invoices — they store a snapshot (name/mobile), not a lead reference.
export const mergeLeads = asyncHandler(async(req, res) => {
    const { keepId, mergeIds } = req.body || {};
    if (!keepId || !Array.isArray(mergeIds) || !mergeIds.length) {
        throw new ApiError(400, 'keepId and at least one mergeIds entry are required.');
    }
    if (mergeIds.includes(keepId)) {
        throw new ApiError(400, 'keepId cannot also appear in mergeIds.');
    }

    const scope = tenantScope(req);
    const keepLead = await Lead.findOne({ _id: keepId, ...scope });
    if (!keepLead) throw new ApiError(404, 'The lead to keep was not found.');

    const duplicates = await Lead.find({ _id: { $in: mergeIds }, ...scope });
    if (!duplicates.length) throw new ApiError(404, 'None of the selected duplicate leads were found.');

    let mergedCallLogs = 0;
    let mergedNotes = 0;

    for (const dup of duplicates) {
        // Combine discussion history into the kept lead.
        if (dup.callLogs && dup.callLogs.length) {
            keepLead.callLogs.push(...dup.callLogs);
            mergedCallLogs += dup.callLogs.length;
        }
        if (dup.notes && dup.notes.length) {
            keepLead.notes.push(...dup.notes);
            mergedNotes += dup.notes.length;
        }
        if (dup.editHistory && dup.editHistory.length) {
            // Filter out any entries with null 'by' (from auto-advances on unowned leads)
            keepLead.editHistory.push(...dup.editHistory.filter(e => e.by));
        }
        // Record the merge itself as an edit-history entry for oversight.
        keepLead.editHistory.push({
            by: req.user._id,
            byName: req.user.name,
            changes: [{ field: 'merged', from: null, to: `Merged duplicate lead "${dup.name}" (${dup._id}) into this one` }],
        });

        // Reassign anything pointing at the duplicate lead over to the kept one.
        await Promise.all([
            Cheque.updateMany({ lead: dup._id }, { $set: { lead: keepLead._id } }),
            WhatsAppMessage.updateMany({ lead: dup._id }, { $set: { lead: keepLead._id } }),
            Notification.updateMany({ lead: dup._id }, { $set: { lead: keepLead._id } }),
        ]);

        // Archive the duplicate the same way an outright delete does, so its
        // phone number stays visible in the Deleted Contacts report.
        try {
            await DeletedContact.create({
                company: dup.company,
                name: dup.name || '',
                mobile: dup.mobile || '',
                mobileKey: dup.mobileKey || '',
                email: dup.email || '',
                country: dup.country || '',
                city: dup.city || '',
                source: dup.source || '',
                status: dup.status || '',
                interest: dup.interest || '',
                ownerName: dup.ownerName || '',
                originalLeadId: dup._id,
                deletedBy: req.user._id,
                deletedByName: req.user.name || '',
                leadCreatedAt: dup.createdAt || null,
            });
        } catch (err) {
            console.error('[lead] failed to archive merged-away lead:', err.message);
        }
    }

    await keepLead.save();
    await Lead.deleteMany({ _id: { $in: duplicates.map((d) => d._id) } });

    res.json({
        success: true,
        message: `Merged ${duplicates.length} duplicate lead(s) into "${keepLead.name}".`,
        lead: keepLead,
        mergedCallLogs,
        mergedNotes,
    });
});


// The lead's contact number is preserved in the append-only DeletedContact
// archive first, so it stays available in the "Deleted Contacts" report even
// after the lead itself is removed.
export const deleteLead = asyncHandler(async(req, res) => {
    const lead = await Lead.findOne({ _id: req.params.id, ...tenantScope(req) });
    if (!lead) throw new ApiError(404, 'Lead not found');

    // Best-effort archive — a failure here must never block the delete.
    try {
        await DeletedContact.create({
            company: lead.company,
            name: lead.name || '',
            mobile: lead.mobile || '',
            mobileKey: lead.mobileKey || '',
            email: lead.email || '',
            country: lead.country || '',
            city: lead.city || '',
            source: lead.source || '',
            status: lead.status || '',
            interest: lead.interest || '',
            ownerName: lead.ownerName || '',
            originalLeadId: lead._id,
            deletedBy: req.user._id,
            deletedByName: req.user.name || '',
            leadCreatedAt: lead.createdAt || null,
        });
    } catch (err) {
        console.error('[lead] failed to archive deleted contact:', err.message);
    }

    await lead.deleteOne();
    res.json({ success: true, message: 'Lead deleted' });
});

// ── Deleted contacts report (admin only) ─────────────────────────────────────
// Lists the archived contact numbers of deleted leads for the current company.
// Supports an optional ?search= over name / mobile / city.
export const listDeletedContacts = asyncHandler(async(req, res) => {
    const q = {...tenantScope(req) };

    const search = req.query.search;
    if (search) {
        const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        q.$or = [{ name: rx }, { mobile: rx }, { city: rx }, { email: rx }];
        const phone = phoneSearchCandidates(search);
        if (phone) q.$or.push({ mobileKey: phone.mobileKeyRegex });
    }

    // Exclude entries deleted by internal repair scripts — these are
    // deduplication artefacts, not genuine user deletions, and clutter the report.
    q.deletedByName = { $not: /^Repair script/ };

    const contacts = await DeletedContact.find(q).sort({ createdAt: -1 }).limit(1000).lean();
    res.json({ success: true, contacts });
});
