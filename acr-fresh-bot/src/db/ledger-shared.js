/** Shared validation for the payments / refunds ledger (Postgres + JSON stores). */

export const PAYMENT_METHODS = ['razorpay', 'upi', 'cash', 'wallet'];
export const PAYMENT_SOURCES = ['razorpay_verify', 'razorpay_webhook', 'admin_mark_paid', 'rider_cash', 'wallet'];
export const PAYMENT_STATUSES = ['captured', 'recorded'];
export const REFUND_METHODS = ['pending', 'upi', 'cash', 'wallet'];
export const REFUND_STATUSES = ['pending', 'completed', 'dismissed'];

function cleanText(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

export function normalizeRef(ref) {
  return String(ref || '').trim().toUpperCase();
}

export function normalizePaymentInput(input = {}) {
  const order_ref = normalizeRef(input.order_ref);
  if (!order_ref) throw new Error('order_ref required');
  const amount_paise = Math.round(Number(input.amount_paise));
  if (!Number.isFinite(amount_paise) || amount_paise <= 0) throw new Error('amount_paise must be a positive number');
  const method = String(input.method || '').toLowerCase();
  if (!PAYMENT_METHODS.includes(method)) throw new Error('Invalid payment method');
  const source = String(input.source || '').toLowerCase();
  if (!PAYMENT_SOURCES.includes(source)) throw new Error('Invalid payment source');
  const status = PAYMENT_STATUSES.includes(input.status) ? input.status : method === 'razorpay' ? 'captured' : 'recorded';
  return {
    order_ref,
    phone: cleanText(input.phone, 20),
    amount_paise,
    method,
    source,
    reference: cleanText(input.reference, 120),
    razorpay_order_id: cleanText(input.razorpay_order_id, 60),
    status,
    recorded_by: cleanText(input.recorded_by, 60),
    notes: cleanText(input.notes, 300),
  };
}

export function normalizeRefundInput(input = {}) {
  const order_ref = normalizeRef(input.order_ref);
  if (!order_ref) throw new Error('order_ref required');
  const amount_paise = Math.round(Number(input.amount_paise));
  if (!Number.isFinite(amount_paise) || amount_paise <= 0) throw new Error('Refund amount must be positive');
  return {
    order_ref,
    phone: cleanText(input.phone, 20),
    amount_paise,
    reason: cleanText(input.reason, 300),
    source_key: cleanText(input.source_key, 80),
    recorded_by: cleanText(input.recorded_by, 60),
    notes: cleanText(input.notes, 300),
  };
}

/** Allowed refund patch fields (status / method validated). */
export function normalizeRefundPatch(patch = {}) {
  const out = {};
  if (patch.status != null) {
    if (!REFUND_STATUSES.includes(patch.status)) throw new Error('Invalid refund status');
    out.status = patch.status;
  }
  if (patch.method != null) {
    if (!REFUND_METHODS.includes(patch.method)) throw new Error('Invalid refund method');
    out.method = patch.method;
  }
  if (patch.reference !== undefined) out.reference = cleanText(patch.reference, 120);
  if (patch.notes !== undefined) out.notes = cleanText(patch.notes, 300);
  if (patch.completed_by !== undefined) out.completed_by = cleanText(patch.completed_by, 60);
  if (patch.completed_at !== undefined) out.completed_at = patch.completed_at || null;
  return out;
}

export function clampLimit(limit, def = 100, max = 500) {
  const n = Math.round(Number(limit) || def);
  return Math.max(1, Math.min(max, n));
}
