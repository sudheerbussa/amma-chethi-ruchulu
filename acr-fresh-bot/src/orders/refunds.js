/**
 * Refund tracking — manual UPI / cash or ACR wallet credit. No Razorpay API refunds.
 * Pending refunds are created automatically when a paid order is cancelled or a
 * prepaid order's bill is revised down; admin completes or dismisses them.
 */

import { getDb } from '../db.js';
import { walletCreditForRefund } from '../referrals.js';

function sum(rows, pick = (r) => r.amount_paise) {
  return rows.reduce((s, r) => s + (Math.round(Number(pick(r))) || 0), 0);
}

/**
 * Money actually received for an order (excludes wallet credit, which is given back separately).
 * Uses the payments ledger; falls back to order fields for orders paid before the ledger existed.
 */
export function collectedPaise(order, payments = []) {
  const ledger = sum((payments || []).filter((p) => p.method !== 'wallet'));
  if (ledger > 0) return ledger;
  if (!order) return 0;
  const total = Math.max(0, Math.round(Number(order.total_paise) || 0));
  const paidAmount = Math.round(Number(order.paid_amount_paise) || 0);
  const isCod =
    order.payment_method === 'cod' ||
    order.paid_via === 'cod_pending' ||
    Number(order.cod_due_paise) > 0 ||
    Number(order.cod_original_due_paise) > 0;
  if (order.paid_via === 'razorpay' && (order.razorpay_payment_id || order.paid_at)) {
    return paidAmount || total;
  }
  if (isCod) {
    const prepaid = Math.max(0, Math.round(Number(order.prepaid_paise) || 0));
    const cash = order.cash_confirmed_at ? Math.max(0, Math.round(Number(order.cod_collected_paise) || 0)) : 0;
    return prepaid + cash;
  }
  if (order.paid_at && ['admin', 'whatsapp_paid'].includes(order.paid_via)) {
    return paidAmount || total;
  }
  return 0;
}

async function openRefundTotal(db, ref) {
  const rows = await db.listRefundsForOrder(ref);
  return sum(rows.filter((r) => r.status !== 'dismissed'));
}

/** Cancel of a paid order → one pending refund for what was collected (idempotent, never for ₹0 COD). */
export async function autoRefundOnCancel(order) {
  const db = getDb();
  if (!order?.order_ref || typeof db.createRefund !== 'function') return null;
  const payments = await db.listPaymentsForOrder(order.order_ref);
  const collected = collectedPaise(order, payments);
  if (collected <= 0) return null;
  const amount = collected - (await openRefundTotal(db, order.order_ref));
  if (amount <= 0) return null;
  const res = await db.createRefund({
    order_ref: order.order_ref,
    phone: order.phone,
    amount_paise: amount,
    reason: 'Order cancelled after payment',
    source_key: 'cancel',
    recorded_by: 'system',
  });
  return res.duplicate ? null : res.refund;
}

/** Revised bill (short supply) on a prepaid order → pending refund for the difference. */
export async function autoRefundOnRevision(order, refundPaise, key) {
  const db = getDb();
  const amount = Math.round(Number(refundPaise) || 0);
  if (!order?.order_ref || amount <= 0 || typeof db.createRefund !== 'function') return null;
  const res = await db.createRefund({
    order_ref: order.order_ref,
    phone: order.phone,
    amount_paise: amount,
    reason: 'Short supply — revised bill',
    source_key: 'revise:' + String(key || Date.now()),
    recorded_by: 'system',
  });
  return res.duplicate ? null : res.refund;
}

export async function createManualRefund({ order_ref, amount_paise, reason, by }) {
  const db = getDb();
  const order = await db.findOrderByRef(order_ref);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  const amount = Math.round(Number(amount_paise));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, status: 400, error: 'Refund amount must be positive' };
  const res = await db.createRefund({
    order_ref: order.order_ref,
    phone: order.phone,
    amount_paise: amount,
    reason: reason || 'Manual refund',
    recorded_by: by || 'admin',
  });
  return { ok: true, refund: res.refund };
}

const COMPLETE_METHODS = ['upi', 'cash', 'wallet'];

/** Complete a pending refund. Wallet → credits ACR wallet (usable at checkout). Never completes twice. */
export async function completeRefund(id, { method, reference, notes, by } = {}) {
  const db = getDb();
  const refund = await db.getRefund(id);
  if (!refund) return { ok: false, status: 404, error: 'Refund not found' };
  if (refund.status !== 'pending') {
    return { ok: false, status: 409, error: 'Refund is already ' + refund.status };
  }
  const m = String(method || '').toLowerCase();
  if (!COMPLETE_METHODS.includes(m)) return { ok: false, status: 400, error: 'method must be upi, cash or wallet' };
  let wallet = null;
  if (m === 'wallet') {
    let phone = refund.phone;
    if (!phone) phone = (await db.findOrderByRef(refund.order_ref))?.phone;
    try {
      wallet = await walletCreditForRefund({
        phone,
        amount_paise: refund.amount_paise,
        order_ref: refund.order_ref,
        refund_id: refund.id,
        by: by || 'admin',
      });
    } catch (err) {
      return { ok: false, status: 400, error: err.message || 'Wallet credit failed' };
    }
  }
  const updated = await db.updateRefund(
    refund.id,
    {
      status: 'completed',
      method: m,
      reference: reference || (wallet?.ledger_id ? 'wallet-ledger-' + wallet.ledger_id : null),
      notes: notes ?? refund.notes ?? null,
      completed_at: new Date().toISOString(),
      completed_by: by || 'admin',
    },
    { expectStatus: 'pending' },
  );
  if (!updated) return { ok: false, status: 409, error: 'Refund was already processed' };
  return { ok: true, refund: updated, wallet };
}

export async function dismissRefund(id, { reason, by } = {}) {
  const db = getDb();
  const refund = await db.getRefund(id);
  if (!refund) return { ok: false, status: 404, error: 'Refund not found' };
  if (refund.status !== 'pending') {
    return { ok: false, status: 409, error: 'Refund is already ' + refund.status };
  }
  const updated = await db.updateRefund(
    refund.id,
    {
      status: 'dismissed',
      notes: reason ? 'Dismissed: ' + String(reason) : 'Dismissed',
      completed_at: new Date().toISOString(),
      completed_by: by || 'admin',
    },
    { expectStatus: 'pending' },
  );
  if (!updated) return { ok: false, status: 409, error: 'Refund was already processed' };
  return { ok: true, refund: updated };
}
