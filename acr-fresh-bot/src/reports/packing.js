/**
 * Item 3.3: slot-wise packing / picking sheet.
 * Per delivery date (+ optional hour slot): total quantity to pick per item, and the orders grouped by
 * Guntur locality (Item 3.1 tags; untagged -> "Other/unknown"). Final weights (Item 3.2) win when entered.
 */
import { getDb } from '../db.js';
import { getOrderLines } from '../orders/cart.js';
import { baseDishCode, linePackKg } from './costing.js';
import { GUNTUR_LOCALITIES, localityByName } from '../delivery-zones.js';
import { isIsoDate } from '../db/finance-shared.js';
import { parseSlotId, slotLabel } from '../cutoffs.js';

export const OTHER_LOCALITY = 'Other/unknown';
export const PACKING_STATUSES = ['pending_payment', 'paid', 'preparing', 'out_for_delivery'];
export const DEFAULT_PACKING_STATUSES = ['paid', 'preparing'];

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round3 = (v) => Math.round(Number(v) * 1000) / 1000;
const flat = (o) => ({ ...(o.meta || {}), ...o });

function cleanName(line) {
  return String(line.base_name || line.name || line.code || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/** One line in picking terms: kg for kg packs, pieces otherwise; ordered vs final (weighed) amount. */
export function pickLine(line) {
  const qty = Math.max(0, n(line.qty));
  const kg = linePackKg(line);
  const unit = kg ? 'kg' : 'pc';
  const ordered = kg ? round3(kg * qty) : qty;
  const weighed = line.weighed_qty != null && line.weighed_qty !== '' && Number.isFinite(Number(line.weighed_qty));
  return {
    code: baseDishCode(line),
    name: cleanName(line),
    unit,
    ordered,
    pick: weighed ? round3(Number(line.weighed_qty)) : ordered,
    weighed,
    pack_label: kg ? kg + ' kg' : 'pcs',
    pack_count: qty,
  };
}

export function localityGroupName(order) {
  const raw = String(order.locality || '').trim();
  if (!raw) return OTHER_LOCALITY;
  return localityByName(raw)?.name || raw;
}

function parseStatuses(raw) {
  if (raw == null || raw === '') return DEFAULT_PACKING_STATUSES.slice();
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim()).filter(Boolean);
  const bad = list.find((s) => !PACKING_STATUSES.includes(s));
  if (bad) throw Object.assign(new Error('Unknown status: ' + bad), { status: 400 });
  return list.length ? list : DEFAULT_PACKING_STATUSES.slice();
}

function slotHourOf(order) {
  const p = parseSlotId(order.delivery_slot || order.meta?.delivery_slot);
  return p ? p.hour : null;
}

/**
 * @param {{ date: string, slot?: string|number|null, statuses?: string|string[] }} input slot = hour 0-23, or "all"
 */
export async function buildPackingSheet({ date, slot = 'all', statuses } = {}) {
  if (!isIsoDate(String(date || ''))) throw Object.assign(new Error('date must be YYYY-MM-DD'), { status: 400 });
  const day = String(date).slice(0, 10);
  const list = parseStatuses(statuses);
  let hour = null;
  if (slot != null && slot !== '' && String(slot).toLowerCase() !== 'all') {
    const h = Number(slot);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw Object.assign(new Error('slot must be an hour 0-23 or "all"'), { status: 400 });
    hour = h;
  }
  const all = (await getDb().listOrdersForServiceDate(day, list)).map(flat);

  // Slot chips: every hour that has orders for the day (before slot filtering).
  const slotCounts = new Map();
  for (const o of all) {
    const h = slotHourOf(o);
    const key = h == null ? 'none' : h;
    slotCounts.set(key, (slotCounts.get(key) || 0) + 1);
  }
  const slots = [...slotCounts.entries()]
    .filter(([k]) => k !== 'none')
    .sort((a, b) => a[0] - b[0])
    .map(([h, count]) => ({ hour: h, label: slotLabel(h), orders: count }));
  if (slotCounts.has('none')) slots.push({ hour: null, label: 'No slot', orders: slotCounts.get('none') });

  const orders = all.filter((o) => hour == null || slotHourOf(o) === hour);
  const items = new Map();
  const groups = new Map();
  let weighedOrders = 0;
  for (const o of orders) {
    const lines = (Array.isArray(o.items) && o.items.length ? o.items : getOrderLines(o)).filter((l) => n(l.qty) > 0);
    const outLines = [];
    let anyWeighed = false;
    for (const l of lines) {
      const p = pickLine(l);
      if (p.weighed) anyWeighed = true;
      const key = p.code || p.name;
      if (!items.has(key)) items.set(key, { code: p.code, name: p.name, unit: p.unit, ordered_qty: 0, pick_qty: 0, orders: new Set(), packs: new Map(), weighed_lines: 0, lines: 0 });
      const it = items.get(key);
      it.ordered_qty = round3(it.ordered_qty + p.ordered);
      it.pick_qty = round3(it.pick_qty + p.pick);
      it.orders.add(o.order_ref);
      it.packs.set(p.pack_label, (it.packs.get(p.pack_label) || 0) + p.pack_count);
      it.lines += 1;
      if (p.weighed) it.weighed_lines += 1;
      outLines.push({ code: p.code, name: p.name, unit: p.unit, ordered: p.ordered, pick: p.pick, weighed: p.weighed, pack: p.pack_count + ' × ' + p.pack_label });
    }
    if (anyWeighed) weighedOrders += 1;
    const gname = localityGroupName(o);
    if (!groups.has(gname)) {
      const known = localityByName(gname) || GUNTUR_LOCALITIES.find((l) => l.name === gname) || null;
      groups.set(gname, { locality: gname, known: Boolean(known), zone: known ? known.zone : null, orders: [] });
    }
    const h = slotHourOf(o);
    const codDue = n(o.cod_due_paise) > 0 && !o.cash_confirmed_at ? n(o.cod_due_paise) : 0;
    groups.get(gname).orders.push({
      order_ref: o.order_ref,
      status: o.status,
      slot_hour: h,
      slot_label: h == null ? '' : slotLabel(h),
      customer_name: o.customer_name || '',
      phone: o.phone || '',
      address: String(o.address || '').split('\n')[0],
      total_paise: n(o.total_paise),
      cod_due_paise: codDue,
      weight_adjustment_paise: o.weight_adjusted_at ? n(o.weight_adjustment_paise) : null,
      final_weights: anyWeighed,
      lines: outLines,
    });
  }

  const itemList = [...items.values()]
    .map((it) => ({
      code: it.code, name: it.name, unit: it.unit, ordered_qty: it.ordered_qty, pick_qty: it.pick_qty,
      changed_by_weights: it.weighed_lines > 0 && it.pick_qty !== it.ordered_qty,
      weighed_lines: it.weighed_lines, lines: it.lines, orders: it.orders.size,
      packs: [...it.packs.entries()].map(([label, count]) => ({ label, count })),
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const groupList = [...groups.values()]
    .map((g) => ({ ...g, order_count: g.orders.length, orders: g.orders.sort((a, b) => (a.slot_hour ?? 99) - (b.slot_hour ?? 99) || String(a.order_ref).localeCompare(String(b.order_ref))) }))
    .sort((a, b) => (a.locality === OTHER_LOCALITY) - (b.locality === OTHER_LOCALITY) || a.locality.localeCompare(b.locality));
  return {
    ok: true,
    date: day,
    slot: hour == null ? 'all' : hour,
    slot_label: hour == null ? 'All slots' : slotLabel(hour),
    statuses: list,
    slots,
    totals: { orders: orders.length, items: itemList.length, weighed_orders: weighedOrders, localities: groupList.length },
    items: itemList,
    localities: groupList,
    note: 'Quantities are in kg for kg packs and pieces otherwise. "To pick" uses the weighed amount where final weights were entered, otherwise the ordered amount.',
  };
}
