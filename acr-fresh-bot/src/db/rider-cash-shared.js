/**
 * Rider cash handover / settlement helpers (Item 2.3), shared by the Postgres and JSON stores.
 *
 * A "day" is the order's delivery day in IST (service_date, else the IST day it was created).
 * Per rider and day:
 *   expected_paise   = COD cash the rider should collect (original COD due of assigned, non-cancelled orders;
 *                      orders settled online instead of by cash are left out)
 *   confirmed_paise  = cash the rider confirmed collecting in the rider app
 *   handed_over_paise= sum of handovers recorded by admin for that rider and day
 *   pending_paise    = confirmed_paise - handed_over_paise (negative = handed over more than confirmed)
 */
import { istDateOf, isIsoDate } from './finance-shared.js';

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? Math.round(x) : 0;
}
function txt(v, max) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

export function normalizeSettlementInput(input = {}) {
  const rider_id = txt(input.rider_id, 80);
  if (!rider_id) throw new Error('rider_id required');
  const date = String(input.service_date || input.date || '').trim();
  if (!isIsoDate(date)) throw new Error('date must be YYYY-MM-DD');
  const raw = input.handed_over_paise;
  const handed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof handed !== 'number' || !Number.isInteger(handed) || handed < 0) {
    throw new Error('handed_over_paise must be a non-negative whole number of paise');
  }
  if (handed > 100000000) throw new Error('handed_over_paise is unreasonably large');
  return {
    rider_id,
    rider_name: txt(input.rider_name, 120),
    rider_phone: txt(input.rider_phone, 20),
    service_date: date,
    expected_paise: n(input.expected_paise),
    confirmed_paise: n(input.confirmed_paise),
    handed_over_paise: handed,
    diff_paise: n(input.diff_paise),
    order_refs: Array.isArray(input.order_refs) ? input.order_refs.map((r) => String(r).slice(0, 40)).slice(0, 500) : [],
    notes: txt(input.notes, 300),
    settled_by: txt(input.settled_by, 60),
  };
}

/** Day an order belongs to for the cash sheet (IST). */
export function orderCashDay(o) {
  const sd = String(o.service_date || '').slice(0, 10);
  return isIsoDate(sd) ? sd : istDateOf(o.created_at);
}

/** One order's cash facts, or null when it is not a rider-cash order. */
export function riderCashFacts(order) {
  const o = { ...(order.meta || {}), ...order };
  const rid = String(o.rider_id || '').trim();
  if (!rid || o.status === 'cancelled') return null;
  if (o.cod_collected_via === 'razorpay') return null;
  const orig = n(o.cod_original_due_paise);
  const due = n(o.cod_due_paise);
  const expected = orig > 0 ? orig : due > 0 ? due : n(o.cash_expected_paise);
  if (expected <= 0) return null;
  const riderConfirmed = Boolean(o.cash_confirmed_at && o.cash_confirmed_by_rider_id);
  const collected = riderConfirmed ? n(o.cod_collected_paise) : 0;
  const diff = riderConfirmed ? collected - expected : 0;
  const flagged = o.cash_mismatch === true || (riderConfirmed && diff !== 0);
  return {
    rider_id: rid,
    rider_name: o.rider_name || null,
    rider_phone: o.rider_phone || null,
    order_ref: o.order_ref,
    status: o.status,
    expected_paise: expected,
    collected_paise: collected,
    rider_confirmed: riderConfirmed,
    mismatch: flagged,
    diff_paise: flagged ? (n(o.cash_diff_paise) || diff) : 0,
  };
}

/** Build the per-rider sheet for a day from that day's orders + settlements. */
export function summarizeRiderCash(date, orders, settlements, riders = []) {
  const byRider = new Map();
  const get = (id, name, phone) => {
    if (!byRider.has(id)) {
      byRider.set(id, {
        rider_id: id, rider_name: name || null, rider_phone: phone || null,
        cod_orders: 0, expected_paise: 0, confirmed_paise: 0, awaiting_confirm_paise: 0,
        mismatch_count: 0, mismatch_paise: 0, mismatch_orders: [], orders: [],
        handed_over_paise: 0, pending_paise: 0, settlements: 0, last_handover_at: null,
      });
    }
    const r = byRider.get(id);
    if (!r.rider_name && name) r.rider_name = name;
    if (!r.rider_phone && phone) r.rider_phone = phone;
    return r;
  };
  const known = new Map((riders || []).map((r) => [String(r.id), r]));
  for (const o of orders || []) {
    const f = riderCashFacts(o);
    if (!f) continue;
    const kr = known.get(f.rider_id);
    const r = get(f.rider_id, f.rider_name || kr?.name, f.rider_phone || kr?.phone);
    r.cod_orders += 1;
    r.expected_paise += f.expected_paise;
    if (f.rider_confirmed) r.confirmed_paise += f.collected_paise;
    else r.awaiting_confirm_paise += f.expected_paise;
    if (f.mismatch) {
      r.mismatch_count += 1;
      r.mismatch_paise += f.diff_paise;
      r.mismatch_orders.push({ order_ref: f.order_ref, expected_paise: f.expected_paise, collected_paise: f.collected_paise, diff_paise: f.diff_paise });
    }
    r.orders.push({ order_ref: f.order_ref, status: f.status, expected_paise: f.expected_paise, collected_paise: f.collected_paise, confirmed: f.rider_confirmed, mismatch: f.mismatch, diff_paise: f.diff_paise });
  }
  for (const s of settlements || []) {
    const kr = known.get(String(s.rider_id));
    const r = get(String(s.rider_id), s.rider_name || kr?.name, s.rider_phone || kr?.phone);
    r.handed_over_paise += n(s.handed_over_paise);
    r.settlements += 1;
    if (!r.last_handover_at || String(s.created_at) > String(r.last_handover_at)) r.last_handover_at = s.created_at;
  }
  const summary = [...byRider.values()].map((r) => ({ ...r, pending_paise: r.confirmed_paise - r.handed_over_paise }));
  summary.sort((a, b) => String(a.rider_name || a.rider_id).localeCompare(String(b.rider_name || b.rider_id)));
  const totals = summary.reduce(
    (t, r) => ({
      riders: t.riders + 1,
      cod_orders: t.cod_orders + r.cod_orders,
      expected_paise: t.expected_paise + r.expected_paise,
      confirmed_paise: t.confirmed_paise + r.confirmed_paise,
      awaiting_confirm_paise: t.awaiting_confirm_paise + r.awaiting_confirm_paise,
      mismatch_count: t.mismatch_count + r.mismatch_count,
      handed_over_paise: t.handed_over_paise + r.handed_over_paise,
      pending_paise: t.pending_paise + r.pending_paise,
    }),
    { riders: 0, cod_orders: 0, expected_paise: 0, confirmed_paise: 0, awaiting_confirm_paise: 0, mismatch_count: 0, handed_over_paise: 0, pending_paise: 0 },
  );
  return { date, summary, totals };
}
