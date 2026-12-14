/**
 * Item 2.4 reports: item margins, daily close reconciliation, customer ledger, CSV / GST exports.
 * Dates are IST calendar days. Orders / payments are bucketed by their IST created day; rider cash by
 * delivery day (rider sheet); refunds by created day (pending) and completed day (money paid back).
 */
import { getDb } from '../db.js';
import { config } from '../config.js';
import { isIsoDate, istDateOf, moneyForOrder, FIN_CONFIRMED_STATUSES } from '../db/finance-shared.js';
import { computeMargins, costMapFromDishes, orderCostSummary } from './costing.js';
import { getOrderLines } from '../orders/cart.js';
import { inr, toCsv } from './csv.js';
import { adminWallet, normalizePhone, referralsConfigured } from '../referrals.js';

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const MAX_RANGE_DAYS = 400;

export function todayIst() {
  return istDateOf(new Date());
}

export function resolveDay(date) {
  if (date == null || date === '') return todayIst();
  const d = String(date);
  if (!isIsoDate(d)) throw bad('date must be YYYY-MM-DD');
  return d;
}

export function resolveDateRange({ from, to } = {}) {
  const today = todayIst();
  const f = from == null || from === '' ? null : String(from);
  const t = to == null || to === '' ? null : String(to);
  if ((f && !isIsoDate(f)) || (t && !isIsoDate(t))) throw bad('from/to must be YYYY-MM-DD');
  let a = f || t || today;
  let b = t || f || today;
  if (a > b) [a, b] = [b, a];
  const days = (Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000 + 1;
  if (days > MAX_RANGE_DAYS) throw bad('range too long (max ' + MAX_RANGE_DAYS + ' days)');
  return { from: a, to: b };
}

const stampFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function istStamp(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(stampFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day + ' ' + (p.hour === '24' ? '00' : p.hour) + ':' + p.minute;
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? Math.round(x) : 0;
}
const flat = (o) => ({ ...(o.meta || {}), ...o });
function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

/** Payment method label for an order. */
export function orderPaymentMethod(order) {
  const o = flat(order);
  if (o.payment_method === 'cod' || o.paid_via === 'cod_pending' || n(o.cod_due_paise) > 0) return 'cod';
  if (o.paid_via === 'razorpay' || o.payment_method === 'online') return 'online';
  if (o.payment_method) return String(o.payment_method);
  if (o.paid_via === 'admin' || o.paid_via === 'whatsapp_paid') return 'manual';
  return '';
}

/** Where the money stands for an order: unpaid | cod_pending | cod_collected | paid | cancelled | unrecorded. */
export function orderPaymentStatus(order, money) {
  const s = String(order.status || '');
  if (s === 'cancelled') return 'cancelled';
  if (s === 'pending_payment') return 'unpaid';
  if (money.cod_pending > 0) return 'cod_pending';
  if (money.cod_collected > 0) return 'cod_collected';
  if (money.prepaid > 0) return 'paid';
  return 'unrecorded';
}

function itemSummary(order) {
  const lines = Array.isArray(order.items) && order.items.length ? order.items : getOrderLines(order);
  return lines.filter((l) => Number(l.qty) > 0).map((l) => Number(l.qty) + 'x ' + String(l.name || l.base_name || l.code || '').trim()).join('; ');
}

// ---------------- Margins ----------------
export async function buildMarginReport({ from, to }) {
  const db = getDb();
  const [orders, dishes] = await Promise.all([db.listOrdersInRange({ from, to }), db.listAllDishes()]);
  const m = computeMargins(orders, dishes);
  return { ok: true, from, to, basis: 'Orders paid / preparing / out for delivery / delivered, by IST order date. Sales are item list prices x qty (before order-level discounts); lines with final weights use the weighed amount and weighed cost.', ...m };
}

// ---------------- Daily close ----------------
export async function buildDailyClose(date) {
  const db = getDb();
  const [fin, orders, dishes, pays, rider, refunds, allPending] = await Promise.all([
    db.getFinancialSummary({ from: date, to: date }),
    db.listOrdersInRange({ from: date, to: date }),
    db.listAllDishes(),
    db.listPaymentsInRange({ from: date, to: date }),
    db.getRiderCashSummary({ date }),
    db.listRefundsInRange({ from: date, to: date }),
    db.listRefunds({ status: 'pending', limit: 500 }),
  ]);
  const margins = computeMargins(orders, dishes);
  const modes = { razorpay: 0, upi: 0, cash: 0, wallet: 0, other: 0 };
  const modeCounts = { razorpay: 0, upi: 0, cash: 0, wallet: 0, other: 0 };
  let adminCash = 0;
  let riderCashLedger = 0;
  for (const p of pays) {
    const k = Object.prototype.hasOwnProperty.call(modes, p.method) ? p.method : 'other';
    modes[k] += n(p.amount_paise);
    modeCounts[k] += 1;
    if (p.method === 'cash' && p.source === 'admin_mark_paid') adminCash += n(p.amount_paise);
    if (p.source === 'rider_cash') riderCashLedger += n(p.amount_paise);
  }
  const createdToday = refunds.filter((r) => istDateOf(r.created_at) === date);
  const doneToday = refunds.filter((r) => r.status === 'completed' && r.completed_at && istDateOf(r.completed_at) === date);
  const refunded = { upi: 0, cash: 0, wallet: 0 };
  for (const r of doneToday) {
    const k = r.method === 'wallet' ? 'wallet' : r.method === 'cash' ? 'cash' : 'upi';
    refunded[k] += n(r.amount_paise);
  }
  const pendingToday = createdToday.filter((r) => r.status === 'pending');
  const mismatchDiff = (rider.summary || []).reduce((s, r) => s + n(r.mismatch_paise), 0);
  const moneyRefunded = refunded.upi + refunded.cash;
  const weights = { orders_adjusted: 0, net_adjustment_paise: 0, billed_adjustment_paise: 0, wallet_credited_paise: 0, refund_pending_paise: 0, absorbed_paise: 0 };
  for (const o of orders) {
    const f = flat(o);
    if (f.weight_adjusted_at == null || String(f.status) === 'cancelled') continue;
    weights.orders_adjusted += 1;
    weights.net_adjustment_paise += n(f.weight_adjustment_paise);
    weights.billed_adjustment_paise += n(f.weight_billed_adjustment_paise);
    weights.wallet_credited_paise += n(f.weight_wallet_credited_paise);
    weights.refund_pending_paise += n(f.weight_refund_pending_paise);
    weights.absorbed_paise += n(f.weight_absorbed_paise);
  }
  const out = {
    ok: true,
    date,
    orders: { total: fin.orders_total, delivered: fin.orders_delivered, cancelled: fin.orders_cancelled, active: fin.orders_active, awaiting_payment: fin.orders_pending_payment },
    sales: {
      produce_paise: fin.produce_subtotal_paise,
      delivery_fees_paise: fin.delivery_fees_paise,
      wallet_used_paise: fin.wallet_applied_paise,
      total_order_value_paise: fin.billed_total_paise,
    },
    payments: {
      by_mode_paise: modes,
      by_mode_count: modeCounts,
      ledger_total_paise: Object.values(modes).reduce((a, b) => a + b, 0),
      admin_cash_mark_paid_paise: adminCash,
      rider_cash_ledger_paise: riderCashLedger,
      prepaid_settled_paise: fin.prepaid_settled_paise,
      cod_collected_paise: fin.cod_collected_paise,
      cod_pending_paise: fin.cod_pending_paise,
      cod_pending_orders: fin.cod_pending_orders,
    },
    rider_cash: { ...rider.totals, mismatch_diff_paise: mismatchDiff },
    weights,
    refunds: {
      raised_today_count: createdToday.length,
      pending_today_count: pendingToday.length,
      pending_today_paise: pendingToday.reduce((s, r) => s + n(r.amount_paise), 0),
      pending_all_count: allPending.length,
      pending_all_paise: allPending.reduce((s, r) => s + n(r.amount_paise), 0),
      refunded_upi_paise: refunded.upi,
      refunded_cash_paise: refunded.cash,
      wallet_credited_paise: refunded.wallet,
      completed_today_count: doneToday.length,
    },
    net_collected_paise: fin.prepaid_settled_paise + fin.cod_collected_paise - moneyRefunded,
    net_cash_in_hand_paise: n(rider.totals.handed_over_paise) + adminCash - refunded.cash,
    margins: {
      produce_sales_paise: margins.produce_sales_paise,
      costed_sales_paise: margins.costed_sales_paise,
      cost_paise: margins.cost_paise,
      gross_margin_paise: margins.gross_margin_paise,
      gross_margin_pct: margins.gross_margin_pct,
      costed_items: margins.costed_items,
      uncosted_items: margins.uncosted_items,
      sales_coverage_pct: margins.sales_coverage_pct,
      items: margins.items,
    },
    basis: 'Orders, sales, prepaid and COD by IST order date; payments by IST payment date; rider cash by delivery day; refunds pending by raised date and refunded by completed date.',
  };
  out.summary_text = dailyCloseText(out);
  return out;
}

const rs = (p) => '₹' + (Math.round(Number(p) || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
export function dailyCloseText(d) {
  const L = [];
  L.push('ACR Fresh — Daily close ' + d.date + ' (IST)');
  L.push('Orders: ' + d.orders.total + ' (delivered ' + d.orders.delivered + ', active ' + d.orders.active + ', cancelled ' + d.orders.cancelled + ')');
  L.push('Produce sales: ' + rs(d.sales.produce_paise) + ' | Delivery fees: ' + rs(d.sales.delivery_fees_paise) + ' | Wallet used: ' + rs(d.sales.wallet_used_paise));
  L.push('Total order value: ' + rs(d.sales.total_order_value_paise));
  const m = d.payments.by_mode_paise;
  L.push('Payments in: Razorpay ' + rs(m.razorpay) + ', UPI ' + rs(m.upi) + ', Cash ' + rs(m.cash) + (m.other ? ', Other ' + rs(m.other) : ''));
  L.push('Prepaid settled: ' + rs(d.payments.prepaid_settled_paise) + ' | COD collected: ' + rs(d.payments.cod_collected_paise) + ' | COD pending: ' + rs(d.payments.cod_pending_paise) + ' (' + d.payments.cod_pending_orders + ')');
  const r = d.rider_cash;
  L.push('Rider cash: expected ' + rs(r.expected_paise) + ', confirmed ' + rs(r.confirmed_paise) + ', handed over ' + rs(r.handed_over_paise) + ', pending ' + rs(r.pending_paise) + (r.mismatch_count ? ', mismatches ' + r.mismatch_count + ' (' + rs(r.mismatch_diff_paise) + ')' : ''));
  const f = d.refunds;
  L.push('Refunds: pending ' + rs(f.pending_today_paise) + ' (' + f.pending_today_count + ' raised today), refunded UPI ' + rs(f.refunded_upi_paise) + ', cash ' + rs(f.refunded_cash_paise) + ', wallet credited ' + rs(f.wallet_credited_paise));
  const w = d.weights;
  if (w && w.orders_adjusted) L.push('Final weights: ' + w.orders_adjusted + ' order(s), net ' + (w.net_adjustment_paise < 0 ? '-' : '+') + rs(Math.abs(w.net_adjustment_paise)) + ' | COD/unpaid bills moved ' + (w.billed_adjustment_paise < 0 ? '-' : '+') + rs(Math.abs(w.billed_adjustment_paise)) + ' | wallet credited ' + rs(w.wallet_credited_paise) + ' | absorbed (overweight, prepaid) ' + rs(w.absorbed_paise));
  L.push('Net collected: ' + rs(d.net_collected_paise) + ' | Net cash in hand: ' + rs(d.net_cash_in_hand_paise));
  const g = d.margins;
  L.push('Gross margin: ' + (g.costed_items ? rs(g.gross_margin_paise) + (g.gross_margin_pct != null ? ' (' + g.gross_margin_pct + '%)' : '') + ' on ' + rs(g.costed_sales_paise) + ' costed sales; ' + g.uncosted_items + ' item line(s) without cost' : 'no item costs set'));
  return L.join('\n');
}

// ---------------- Customer ledger ----------------
export async function buildCustomerLedger(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (phone.length < 10 || phone.length > 15) throw bad('Invalid phone number');
  const db = getDb();
  const [customer, orders] = await Promise.all([db.getCustomer(phone), db.listOrdersForPhone(phone)]);
  if (!customer && !orders.length) return null;
  const refs = orders.map((o) => o.order_ref);
  const [payments, refunds] = await Promise.all([db.listPaymentsForOrders(refs), db.listRefundsForOrders(refs)]);
  const payBy = groupBy(payments, 'order_ref');
  let wallet = { configured: false, balance_paise: 0, entries: [] };
  if (referralsConfigured()) {
    try {
      const w = await adminWallet(phone);
      wallet = {
        configured: Boolean(w.configured),
        balance_paise: n(w.balance_paise),
        entries: (w.entries || []).map((e) => ({
          id: e.id, kind: e.kind, delta_paise: n(e.delta_paise), order_ref: e.order_ref || null, note: e.note || null,
          created_at: e.created_at ? new Date(e.created_at).toISOString() : null,
          expires_at: e.expires_at ? new Date(e.expires_at).toISOString() : null,
        })),
      };
    } catch (err) {
      wallet = { configured: true, error: 'Wallet unavailable', balance_paise: 0, entries: [] };
    }
  }
  const totals = { total_orders: orders.length, delivered_orders: 0, cancelled_orders: 0, total_billed_paise: 0, total_paid_paise: 0, unpaid_cod_paise: 0, unpaid_orders_paise: 0, pending_refunds_paise: 0, pending_refunds_count: 0, completed_refunds_paise: 0, wallet_balance_paise: wallet.balance_paise };
  const rows = orders.map((o) => {
    const f = flat(o);
    const money = moneyForOrder(o, payBy.get(String(o.order_ref).toUpperCase()) || []);
    const status = orderPaymentStatus(f, money);
    const paid = money.prepaid + money.cod_collected;
    if (f.status === 'delivered') totals.delivered_orders += 1;
    if (f.status === 'cancelled') totals.cancelled_orders += 1;
    if (FIN_CONFIRMED_STATUSES.includes(f.status)) totals.total_billed_paise += n(f.total_paise);
    totals.total_paid_paise += paid;
    totals.unpaid_cod_paise += money.cod_pending;
    if (f.status === 'pending_payment') totals.unpaid_orders_paise += n(f.total_paise);
    return {
      order_ref: f.order_ref, created_at: f.created_at, delivery_date: f.service_date || null, status: f.status,
      payment_method: orderPaymentMethod(f), payment_status: status, total_paise: n(f.total_paise),
      cod_due_paise: money.cod_pending, paid_paise: paid, wallet_used_paise: n(f.wallet_paise), cash_mismatch: f.cash_mismatch === true,
    };
  });
  for (const r of refunds) {
    if (r.status === 'pending') { totals.pending_refunds_paise += n(r.amount_paise); totals.pending_refunds_count += 1; }
    if (r.status === 'completed') totals.completed_refunds_paise += n(r.amount_paise);
  }
  return {
    ok: true,
    phone,
    customer: customer ? { name: customer.name || null, order_count: customer.order_count, last_order_at: customer.last_order_at, created_at: customer.created_at, default_zone: customer.default_zone || null } : null,
    totals,
    wallet,
    orders: rows,
    payments: payments.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
    refunds: refunds.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
  };
}

// ---------------- CSV exports ----------------
export const EXPORT_KINDS = ['orders', 'gst-sales', 'payments', 'refunds', 'settlements'];
export const PLACE_OF_SUPPLY = 'Andhra Pradesh (37) - Guntur';

export function deliveryGstPct() {
  const raw = config.deliveryGstPct ?? process.env.DELIVERY_GST_PCT;
  const x = Number(raw);
  return Number.isFinite(x) && x > 0 && x <= 28 ? x : 0;
}

const ORDER_HEADERS = ['order_ref', 'delivery_date', 'created_at_ist', 'customer_name', 'customer_phone', 'status', 'payment_method', 'payment_status', 'produce_subtotal_inr', 'delivery_fee_inr', 'wallet_used_inr', 'total_inr', 'cod_due_inr', 'cod_collected_inr', 'cash_mismatch', 'cost_inr', 'margin_inr', 'costed_lines', 'uncosted_lines', 'weight_adjustment_inr', 'weight_wallet_credit_inr', 'weight_absorbed_inr'];
const GST_HEADERS = ['invoice_no', 'invoice_date_ist', 'customer_name', 'customer_phone', 'place_of_supply', 'item_summary', 'exempt_produce_inr', 'delivery_fee_inr', 'delivery_taxable_inr', 'delivery_gst_pct', 'cgst_inr', 'sgst_inr', 'total_invoice_inr', 'payment_status', 'payment_mode', 'weight_credit_note_inr'];
const PAY_HEADERS = ['payment_id', 'created_at_ist', 'order_ref', 'customer_phone', 'mode', 'source', 'status', 'amount_inr', 'reference', 'notes'];
const REFUND_HEADERS = ['refund_id', 'created_at_ist', 'order_ref', 'customer_phone', 'status', 'method', 'amount_inr', 'reference', 'reason', 'completed_at_ist'];
const SETTLE_HEADERS = ['settlement_id', 'date', 'rider_name', 'rider_phone', 'expected_inr', 'confirmed_inr', 'handed_over_inr', 'diff_inr', 'notes', 'recorded_at_ist'];

export async function buildExport(kind, { from, to }) {
  const db = getDb();
  let headers;
  let rows = [];
  if (kind === 'orders' || kind === 'gst-sales') {
    const orders = await db.listOrdersInRange({ from, to });
    const payBy = groupBy(await db.listPaymentsForOrders(orders.map((o) => o.order_ref)), 'order_ref');
    if (kind === 'orders') {
      const dishMap = costMapFromDishes(await db.listAllDishes());
      headers = ORDER_HEADERS;
      rows = orders.map((o) => {
        const f = flat(o);
        const money = moneyForOrder(o, payBy.get(String(o.order_ref).toUpperCase()) || []);
        const total = n(f.total_paise);
        const fee = Math.min(total, Math.max(0, n(f.delivery_fee_paise)));
        const c = orderCostSummary(o, dishMap);
        const isCod = orderPaymentMethod(f) === 'cod';
        return {
          order_ref: f.order_ref, delivery_date: f.service_date || '', created_at_ist: istStamp(f.created_at),
          customer_name: f.customer_name || '', customer_phone: f.phone || '', status: f.status,
          payment_method: orderPaymentMethod(f), payment_status: orderPaymentStatus(f, money),
          produce_subtotal_inr: inr(total - fee), delivery_fee_inr: inr(fee), wallet_used_inr: inr(n(f.wallet_paise)), total_inr: inr(total),
          cod_due_inr: inr(money.cod_pending), cod_collected_inr: inr(money.cod_collected),
          cash_mismatch: isCod && f.cash_confirmed_at ? (f.cash_mismatch === true ? 'yes' : 'no') : '',
          cost_inr: inr(c.cost_paise), margin_inr: inr(c.margin_paise), costed_lines: c.costed_lines, uncosted_lines: c.uncosted_lines,
          weight_adjustment_inr: f.weight_adjusted_at ? inr(n(f.weight_adjustment_paise)) : '', weight_wallet_credit_inr: f.weight_adjusted_at ? inr(n(f.weight_wallet_credited_paise)) : '', weight_absorbed_inr: f.weight_adjusted_at ? inr(n(f.weight_absorbed_paise)) : '',
        };
      });
    } else {
      const pct = deliveryGstPct();
      headers = GST_HEADERS;
      rows = orders.filter((o) => FIN_CONFIRMED_STATUSES.includes(String(o.status))).map((o) => {
        const f = flat(o);
        const money = moneyForOrder(o, payBy.get(String(o.order_ref).toUpperCase()) || []);
        const total = n(f.total_paise);
        const fee = Math.min(total, Math.max(0, n(f.delivery_fee_paise)));
        // Delivery fee is treated as GST-inclusive when a rate is configured; 0% (default) never shows GST.
        const gst = pct > 0 ? Math.round((fee * pct) / (100 + pct)) : 0;
        const cgst = Math.floor(gst / 2);
        return {
          invoice_no: f.order_ref, invoice_date_ist: istDateOf(f.created_at) || '', customer_name: f.customer_name || '', customer_phone: f.phone || '',
          place_of_supply: PLACE_OF_SUPPLY, item_summary: itemSummary(f), exempt_produce_inr: inr(total - fee),
          delivery_fee_inr: inr(fee), delivery_taxable_inr: inr(fee - gst), delivery_gst_pct: String(pct),
          cgst_inr: inr(cgst), sgst_inr: inr(gst - cgst), total_invoice_inr: inr(total),
          payment_status: orderPaymentStatus(f, money), payment_mode: orderPaymentMethod(f),
          weight_credit_note_inr: n(f.weight_wallet_credited_paise) + n(f.weight_refund_pending_paise) > 0 ? inr(n(f.weight_wallet_credited_paise) + n(f.weight_refund_pending_paise)) : '',
        };
      });
    }
  } else if (kind === 'payments') {
    headers = PAY_HEADERS;
    rows = (await db.listPaymentsInRange({ from, to })).map((p) => ({
      payment_id: p.id, created_at_ist: istStamp(p.created_at), order_ref: p.order_ref, customer_phone: p.phone || '', mode: p.method, source: p.source,
      status: p.status, amount_inr: inr(p.amount_paise), reference: p.reference || '', notes: p.notes || '',
    }));
  } else if (kind === 'refunds') {
    headers = REFUND_HEADERS;
    rows = (await db.listRefundsInRange({ from, to })).map((r) => ({
      refund_id: r.id, created_at_ist: istStamp(r.created_at), order_ref: r.order_ref, customer_phone: r.phone || '', status: r.status, method: r.method,
      amount_inr: inr(r.amount_paise), reference: r.reference || '', reason: r.reason || '', completed_at_ist: istStamp(r.completed_at),
    }));
  } else if (kind === 'settlements') {
    headers = SETTLE_HEADERS;
    rows = (await db.listRiderSettlementsInRange({ from, to })).map((s) => ({
      settlement_id: s.id, date: s.service_date, rider_name: s.rider_name || s.rider_id, rider_phone: s.rider_phone || '',
      expected_inr: inr(s.expected_paise), confirmed_inr: inr(s.confirmed_paise), handed_over_inr: inr(s.handed_over_paise), diff_inr: inr(s.diff_paise),
      notes: s.notes || '', recorded_at_ist: istStamp(s.created_at),
    }));
  } else {
    throw Object.assign(new Error('Unknown export kind'), { status: 404 });
  }
  return { filename: 'acr-fresh-' + kind + '-' + from + '-to-' + to + '.csv', csv: toCsv(headers, rows), rows: rows.length };
}
