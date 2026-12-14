/**
 * Dashboard money summary — shared helpers (Item 2.2).
 *
 * All figures are in paise. Dates are IST calendar days (Asia/Kolkata).
 * Order-based figures (sales, prepaid, COD, delivery fees, counts) are bucketed by the order's
 * created_at day; refunds are bucketed by the refund's created_at day.
 *
 * Per-order money rules (the Postgres SQL in pg-store.js mirrors these exactly):
 *   - Orders that have payments-ledger rows (excluding wallet) use the ledger:
 *       online (razorpay verify/webhook)           -> prepaid
 *       admin Mark Paid on a COD order             -> COD collected
 *       admin Mark Paid on a non-COD order         -> prepaid
 *       rider cash confirmation                    -> COD collected
 *   - Older orders (no ledger rows) use the order fields, with exclusive branches so nothing counts twice:
 *       paid online via Razorpay                   -> prepaid (paid_amount or total)
 *       COD order (incl. fully door-collected)     -> prepaid_paise (part paid earlier) + cod_collected_paise once cash is confirmed
 *       admin / whatsapp_paid with paid_at         -> prepaid
 *   - COD "pending" = cod_due_paise > 0, cash not confirmed, order not cancelled.
 *   - Wallet credit used at checkout already lowers the bill, so it is reported separately and never added to collected money.
 */

export const FIN_CONFIRMED_STATUSES = ['paid', 'preparing', 'out_for_delivery', 'delivered'];
export const FIN_ACTIVE_STATUSES = ['paid', 'preparing', 'out_for_delivery'];
export const RANGE_KEYS = ['today', 'yesterday', '7d', 'month', 'all', 'custom'];

const IST = 'Asia/Kolkata';
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' });

/** IST calendar day (YYYY-MM-DD) of a timestamp, or null. */
export function istDateOf(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return fmt.format(d);
}

export function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Turn ?range= / ?from= & ?to= into inclusive IST bounds.
 * { range, from, to, label } — from/to are null for all-time. Throws {status:400} on bad input.
 */
export function resolveRange({ range, from, to } = {}, now = new Date()) {
  const today = istDateOf(now);
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (from || to) {
    if ((from && !isIsoDate(String(from))) || (to && !isIsoDate(String(to)))) throw bad('from/to must be YYYY-MM-DD');
    let f = from ? String(from) : null;
    let t = to ? String(to) : null;
    if (f && t && f > t) [f, t] = [t, f];
    return { range: 'custom', from: f, to: t, label: (f || 'start') + ' to ' + (t || 'today'), today };
  }
  const key = String(range || 'today').toLowerCase();
  if (!RANGE_KEYS.includes(key) || key === 'custom') throw bad('range must be today, yesterday, 7d, month or all');
  if (key === 'all') return { range: 'all', from: null, to: null, label: 'All time', today };
  if (key === 'today') return { range: key, from: today, to: today, label: 'Today', today };
  if (key === 'yesterday') {
    const y = addDays(today, -1);
    return { range: key, from: y, to: y, label: 'Yesterday', today };
  }
  if (key === '7d') return { range: key, from: addDays(today, -6), to: today, label: 'Last 7 days', today };
  return { range: 'month', from: today.slice(0, 8) + '01', to: today, label: 'This month', today };
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? Math.round(x) : 0;
}

function sumWhere(rows, pick) {
  let s = 0;
  for (const r of rows) if (pick(r)) s += n(r.amount_paise);
  return s;
}

/**
 * Money buckets for ONE order (JSON store; Postgres mirrors this in SQL).
 * order may carry fields at top level and/or under meta (the JSON store does both).
 */
export function moneyForOrder(order, payments = []) {
  const o = { ...(order.meta || {}), ...order };
  const total = n(o.total_paise);
  const status = String(o.status || '');
  const codDue = n(o.cod_due_paise);
  const codOrig = n(o.cod_original_due_paise);
  const paidVia = String(o.paid_via || '');
  const codIsh =
    o.payment_method === 'cod' || paidVia === 'cod_pending' || codDue > 0 || codOrig > 0 || Boolean(o.cod_collected_via) ||
    n(o.cod_collected_paise) > 0;
  const cashConfirmed = Boolean(o.cash_confirmed_at);
  const codOpen = codDue > 0 && !cashConfirmed && status !== 'cancelled';

  const rows = (payments || []).filter((p) => p.method !== 'wallet');
  const ledger = sumWhere(rows, () => true);
  let prepaid = 0;
  let codCollected = 0;
  if (ledger > 0) {
    const online = sumWhere(rows, (p) => p.source === 'razorpay_verify' || p.source === 'razorpay_webhook');
    const rider = sumWhere(rows, (p) => p.source === 'rider_cash');
    const admin = sumWhere(rows, (p) => p.source === 'admin_mark_paid');
    const other = ledger - online - rider - admin;
    prepaid = online + other + (codIsh ? 0 : admin);
    codCollected = rider + (codIsh ? admin : 0);
  } else {
    const onlineLegacy = paidVia === 'razorpay' && Boolean(o.razorpay_payment_id || o.paid_at);
    if (onlineLegacy) {
      prepaid = n(o.paid_amount_paise) > 0 ? n(o.paid_amount_paise) : total;
    } else if (codIsh) {
      // prepaid_paise is only meaningful as 'paid earlier' while some COD is/was due; a fully collected door-cash order stores total there.
      const doorCashOnly = codDue <= 0 && cashConfirmed && n(o.cod_collected_paise) > 0;
      prepaid = status === 'pending_payment' || doorCashOnly ? 0 : n(o.prepaid_paise);
      codCollected = cashConfirmed ? n(o.cod_collected_paise) : 0;
    } else if (o.paid_at && (paidVia === 'admin' || paidVia === 'whatsapp_paid')) {
      prepaid = n(o.paid_amount_paise) > 0 ? n(o.paid_amount_paise) : total;
    }
  }
  const confirmed = FIN_CONFIRMED_STATUSES.includes(status);
  const fee = Math.max(0, n(o.delivery_fee_paise));
  return {
    status,
    prepaid: Math.max(0, prepaid),
    cod_collected: Math.max(0, codCollected),
    cod_pending: codOpen ? codDue : 0,
    billed: confirmed ? total : 0,
    delivery_fee: confirmed ? Math.min(fee, total) : 0,
    wallet_applied: status !== 'cancelled' && confirmed ? Math.max(0, n(o.wallet_paise)) : 0,
  };
}

export function emptyFinance() {
  return {
    orders_total: 0, orders_delivered: 0, orders_cancelled: 0, orders_pending_payment: 0, orders_active: 0,
    prepaid_settled_paise: 0, cod_collected_paise: 0, cod_pending_paise: 0, cod_pending_orders: 0,
    total_collected_paise: 0,
    billed_total_paise: 0, produce_subtotal_paise: 0, delivery_fees_paise: 0, wallet_applied_paise: 0,
    refunds_pending_count: 0, refunds_pending_paise: 0, refunds_completed_count: 0, refunds_completed_paise: 0,
    refunds_completed_wallet_paise: 0, refunds_completed_manual_paise: 0,
    net_collected_paise: 0,
  };
}

/** Fold per-order buckets + refund rows into the final finance object (JSON store). */
export function foldFinance(orderMoney, refunds) {
  const f = emptyFinance();
  for (const m of orderMoney) {
    f.orders_total += 1;
    if (m.status === 'delivered') f.orders_delivered += 1;
    if (m.status === 'cancelled') f.orders_cancelled += 1;
    if (m.status === 'pending_payment') f.orders_pending_payment += 1;
    if (FIN_ACTIVE_STATUSES.includes(m.status)) f.orders_active += 1;
    f.prepaid_settled_paise += m.prepaid;
    f.cod_collected_paise += m.cod_collected;
    f.cod_pending_paise += m.cod_pending;
    if (m.cod_pending > 0) f.cod_pending_orders += 1;
    f.billed_total_paise += m.billed;
    f.delivery_fees_paise += m.delivery_fee;
    f.wallet_applied_paise += m.wallet_applied;
  }
  f.produce_subtotal_paise = f.billed_total_paise - f.delivery_fees_paise;
  for (const r of refunds) {
    const amt = n(r.amount_paise);
    if (r.status === 'pending') { f.refunds_pending_count += 1; f.refunds_pending_paise += amt; }
    if (r.status === 'completed') {
      f.refunds_completed_count += 1;
      f.refunds_completed_paise += amt;
      if (r.method === 'wallet') f.refunds_completed_wallet_paise += amt;
      else f.refunds_completed_manual_paise += amt;
    }
  }
  f.total_collected_paise = f.prepaid_settled_paise + f.cod_collected_paise;
  f.net_collected_paise = f.total_collected_paise - f.refunds_completed_paise;
  return f;
}
