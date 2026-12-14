/**
 * Admin "Mark paid" with mode / amount / reference. Records a payments row and keeps the COD trail.
 */

import { getDb } from '../db.js';
import { applyOrderStatus } from './status.js';

const MANUAL_METHODS = ['upi', 'cash', 'razorpay'];
const SETTLED = new Set(['paid', 'preparing', 'out_for_delivery', 'delivered']);

function hasOpenCod(order) {
  return Number(order?.cod_due_paise) > 0 && !order?.cash_confirmed_at;
}

/**
 * @param {string} ref
 * @param {{ method?: string, amount_paise?: number, reference?: string, notes?: string, notify?: boolean, by?: string }} input
 */
export async function adminMarkPaid(ref, input = {}) {
  const db = getDb();
  const order = await db.findOrderByRef(ref);
  if (!order) return { ok: false, status: 404, error: 'Order ' + ref + ' not found' };

  const openCod = hasOpenCod(order);
  const pending = order.status === 'pending_payment';
  if (!pending && !openCod) {
    if (SETTLED.has(order.status)) return { ok: true, order, skipped: true };
    return { ok: false, status: 400, error: 'Cannot mark ' + order.order_ref + ' paid from ' + order.status };
  }

  const isCodOrder = openCod || order.payment_method === 'cod';
  const m = String(input.method || '').toLowerCase();
  const method = MANUAL_METHODS.includes(m) ? m : isCodOrder ? 'cash' : 'upi';
  const defaultAmount = openCod ? Math.round(Number(order.cod_due_paise)) : Math.round(Number(order.total_paise) || 0);
  let amount = input.amount_paise != null && input.amount_paise !== '' ? Math.round(Number(input.amount_paise)) : defaultAmount;
  if (!Number.isFinite(amount) || amount < 0) return { ok: false, status: 400, error: 'Invalid amount' };
  const reference = String(input.reference || '').trim().slice(0, 120) || null;
  const notes = String(input.notes || '').trim().slice(0, 300) || null;
  const by = String(input.by || 'admin').slice(0, 60);
  const now = new Date().toISOString();

  const extra = {
    paid_via: 'admin',
    paid_method: method,
    payment_reference: reference,
    paid_amount_paise: amount,
    paid_notes: notes,
    paid_recorded_by: by,
    cash_confirmed_at: now,
  };
  const codDue = Math.round(Number(order.cod_due_paise) || 0);
  if (codDue > 0 || order.cod_original_due_paise != null) {
    // Keep the COD trail: what was due at the door and what was actually collected.
    extra.cod_original_due_paise = order.cod_original_due_paise ?? codDue;
    extra.cod_collected_paise = amount;
    extra.cod_collected_via = method;
    extra.cod_due_paise = 0;
  } else {
    extra.cod_due_paise = 0;
  }

  let updated;
  if (pending) {
    if (!isCodOrder) extra.payment_method = 'prepaid';
    const result = await applyOrderStatus(order.order_ref, 'paid', {
      notifyCustomer: input.notify !== false,
      extra,
    });
    if (!result.ok) return { ok: false, status: 400, error: result.error };
    updated = result.order;
  } else {
    updated = await db.updateOrderStatus(order.order_ref, order.status, extra);
  }

  let payment = null;
  if (amount > 0 && typeof db.recordPayment === 'function') {
    try {
      const rec = await db.recordPayment({
        order_ref: order.order_ref,
        phone: order.phone,
        amount_paise: amount,
        method,
        source: 'admin_mark_paid',
        reference,
        recorded_by: by,
        notes,
      });
      payment = rec.payment;
    } catch (err) {
      console.error('[payments] admin mark-paid record failed', order.order_ref, err.message || err);
    }
  }
  return { ok: true, order: updated, payment };
}
