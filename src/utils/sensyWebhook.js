// utils/sensyWebhook.js
//
// Sends CRM event payloads to a company's configured SensyTalk outbound
// webhook URL. All calls are fire-and-forget (non-blocking) — a failed
// webhook should never break the user's request.
//
// USAGE:
//   import { fireSensyEvent } from '../utils/sensyWebhook.js';
//   fireSensyEvent(company, 'order_created', { ... });

import { Company } from '../models/Company.js';

const TIMEOUT_MS = 8000; // 8-second timeout for the outbound POST

/**
 * Fire a CRM event to the company's SensyTalk webhook.
 *
 * @param {Object|string} companyOrId — Company document or company _id
 * @param {string} eventType — one of: order_created, invoice_created,
 *                              payment_received, delivery_update
 * @param {Object} payload  — event-specific data (see callers)
 */
export async function fireSensyEvent(companyOrId, eventType, payload) {
  try {
    // Resolve company if only an ID was passed
    const company = typeof companyOrId === 'string' || companyOrId._bsontype
      ? await Company.findById(companyOrId).lean()
      : companyOrId;

    if (!company) return;

    const url = company.sensy?.outboundWebhookUrl;
    if (!url) return; // No outbound webhook configured

    // Check per-event toggle
    const events = company.sensy?.events || {};
    const toggleMap = {
      order_created:    events.onOrderCreated !== false,
      invoice_created:  events.onInvoiceCreated !== false,
      payment_received: events.onPaymentReceived !== false,
      delivery_update:  events.onDeliveryUpdate !== false,
    };
    if (toggleMap[eventType] === false) return; // Event disabled

    const body = {
      event:     eventType,
      timestamp: new Date().toISOString(),
      company:   { id: String(company._id), name: company.name },
      ...payload,
    };

    console.log(`[sensy-out] Firing ${eventType} to ${url}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timer);

    console.log(`[sensy-out] ${eventType} → ${res.status} ${res.statusText}`);
  } catch (err) {
    // Never throw — this is fire-and-forget
    console.error(`[sensy-out] ${eventType} FAILED:`, err.message || err);
  }
}

// ── Convenience helpers with structured payloads ─────────────────────────────

/**
 * Fire when a new order is created.
 */
export function fireOrderCreated(company, order) {
  return fireSensyEvent(company, 'order_created', {
    order: {
      id:           String(order._id),
      orderNo:      order.orderNo,
      date:         order.date,
      customer:     order.customer,
      mobile:       order.mobile || '',
      city:         order.city || '',
      country:      order.country || '',
      items:        (order.items || []).map(it => ({
        modelCode: it.modelCode,
        description: it.description || '',
        qty: it.qty,
        unit: it.unit,
        price: it.price,
      })),
      subTotal:     order.subTotal,
      discount:     order.discount || 0,
      grandTotal:   order.grandTotal,
      status:       order.status,
      payTerms:     order.payTerms || '',
      salesperson:  order.salespersonName || '',
    },
  });
}

/**
 * Fire when an invoice is generated from an order.
 */
export function fireInvoiceCreated(company, invoice, order) {
  return fireSensyEvent(company, 'invoice_created', {
    invoice: {
      id:          String(invoice._id),
      invoiceNo:   invoice.invoiceNo,
      date:        invoice.date,
      customer:    invoice.customer,
      mobile:      invoice.mobile || '',
      city:        invoice.city || '',
      country:     invoice.country || '',
      orderNo:     invoice.orderNo,
      items:       (invoice.items || []).map(it => ({
        modelCode: it.modelCode,
        description: it.description || '',
        qty: it.qty,
        unit: it.unit,
        price: it.price,
      })),
      subTotal:    invoice.subTotal,
      discount:    invoice.discount || 0,
      vatAmt:      invoice.vatAmt || 0,
      total:       invoice.total,
      due:         invoice.due,
      taxPercent:  invoice.taxPercent,
      salesperson: invoice.salespersonName || '',
    },
  });
}

/**
 * Fire when a payment is recorded against an invoice.
 */
export function firePaymentReceived(company, invoice, payment) {
  return fireSensyEvent(company, 'payment_received', {
    invoice: {
      id:            String(invoice._id),
      invoiceNo:     invoice.invoiceNo,
      customer:      invoice.customer,
      mobile:        invoice.mobile || '',
      total:         invoice.total,
      due:           invoice.due,
      paymentStatus: invoice.paymentStatus,
    },
    payment: {
      receiptNo: payment.receiptNo,
      amount:    payment.amount,
      method:    payment.method,
      date:      payment.date,
    },
  });
}

/**
 * Fire when a delivery status is updated on an order.
 */
export function fireDeliveryUpdate(company, order, newStatus, note) {
  return fireSensyEvent(company, 'delivery_update', {
    order: {
      id:         String(order._id),
      orderNo:    order.orderNo,
      customer:   order.customer,
      mobile:     order.mobile || '',
      city:       order.city || '',
      country:    order.country || '',
      grandTotal: order.grandTotal,
    },
    delivery: {
      status:   newStatus,
      previous: order.deliveryStatus || order.status,
      note:     note || '',
    },
  });
}
