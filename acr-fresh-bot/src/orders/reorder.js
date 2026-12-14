/**
 * Item 4.2: "Reorder last order" — shared by the web shop and WhatsApp.
 * Takes the customer's last NON-cancelled order and rebuilds its lines at TODAY's menu prices,
 * using the quantities the customer ORDERED (final/packed weights never leak in).
 * Lines that are switched off, sold out, removed or whose pack size is gone are skipped and listed.
 * Limited stock (Item 3.2) caps quantities. Nothing is reserved or ordered here: the cart stays editable.
 */
import { getDb } from '../db.js';
import { getOrderLines } from './cart.js';
import { baseDishCode, linePackKg } from '../reports/costing.js';
import { dishHasKgPacks, formatKgPack, packPricePaise } from '../menu.js';
import { isSoldOut } from './stock.js';

export const MAX_LINE_QTY_REORDER = 30;

const round3 = (v) => Math.round(Number(v) * 1000) / 1000;
const fmt = (v) => String(round3(v));

export function normalizePhone(raw) {
  let p = String(raw || '').replace(/\D/g, '');
  if (p.length === 10) p = '91' + p;
  return p;
}

/** Latest order that was not cancelled (newest first). */
export async function findLastReorderableOrder(phone) {
  const p = normalizePhone(phone);
  if (p.length < 12) return null;
  const orders = await getDb().listOrdersForPhone(p, { limit: 50 });
  return (orders || []).find((o) => o && o.status !== 'cancelled' && getOrderLines(o).length) || null;
}

function stockLeft(dish) {
  if (!dish || dish.stock_qty == null || dish.stock_qty === '') return null;
  const n = Number(dish.stock_qty);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

/**
 * @returns {Promise<{ available: boolean, order_ref: string|null, service_date: string|null,
 *   lines: Array<object>, skipped: Array<{name:string, reason:string}>, capped: Array<object>, note: string }>}
 */
export async function buildReorder(phone) {
  const db = getDb();
  const last = await findLastReorderableOrder(phone);
  const empty = { available: false, order_ref: null, service_date: null, lines: [], skipped: [], capped: [], note: '' };
  if (!last) return empty;

  const lines = [];
  const skipped = [];
  const capped = [];
  const usedKg = new Map(); // base code -> stock already taken by earlier lines of this reorder

  for (const line of getOrderLines(last)) {
    const base = baseDishCode(line);
    const packKg = linePackKg(line);
    const label = String(line.base_name || line.name || base || 'Item');
    let dish = null;
    try {
      dish = base ? await db.getDish(base) : null;
    } catch {
      dish = null;
    }
    const name = dish ? String(dish.name_te || dish.name || label) : label;
    const packLabel = packKg ? ' (' + formatKgPack(packKg) + ')' : '';
    if (!dish || dish.emergency || !['vegetables', 'fruits'].includes(dish.category)) {
      skipped.push({ name: label + packLabel, reason: 'no longer on the menu' });
      continue;
    }
    if (dish.active === false) {
      skipped.push({ name: name + packLabel, reason: 'not available right now' });
      continue;
    }
    if (isSoldOut(dish)) {
      skipped.push({ name: name + packLabel, reason: 'sold out today' });
      continue;
    }
    const hasPacks = dishHasKgPacks(dish);
    if (packKg && (!hasPacks || !(dish.sizes_kg || []).some((s) => Number(s) === Number(packKg)))) {
      skipped.push({ name: name + packLabel, reason: 'this pack size is no longer offered' });
      continue;
    }
    if (!packKg && hasPacks) {
      skipped.push({ name: name, reason: 'please pick a pack size from the menu' });
      continue;
    }

    const ordered = Math.max(1, Math.round(Number(line.qty) || 1)); // ORDERED qty — never the weighed qty
    let qty = Math.min(ordered, MAX_LINE_QTY_REORDER);
    const left = stockLeft(dish);
    if (left != null) {
      const per = packKg ? Number(packKg) : 1;
      const remaining = Math.max(0, left - (usedKg.get(base) || 0));
      const maxQty = Math.floor(round3(remaining / per) + 1e-9);
      if (maxQty < 1) {
        skipped.push({ name: name + packLabel, reason: 'only ' + fmt(remaining) + (dish.unit === 'kg' ? ' kg' : '') + ' left today' });
        continue;
      }
      if (qty > maxQty) {
        capped.push({ name: name + packLabel, ordered: qty, qty: maxQty });
        qty = maxQty;
      }
      usedKg.set(base, round3((usedKg.get(base) || 0) + qty * per));
    }
    const unitPrice = packKg ? packPricePaise(dish.price_paise, packKg) : Number(dish.price_paise) || 0;
    lines.push({
      code: dish.code,
      base_code: dish.code,
      ...(packKg ? { pack_kg: Number(packKg) } : {}),
      key: packKg ? dish.code + '@' + Number(packKg) : dish.code,
      name: (dish.name || name) + packLabel,
      name_te: dish.name_te || null,
      qty,
      ordered_qty: ordered,
      unit_price_paise: unitPrice,
      line_paise: unitPrice * qty,
    });
  }

  const parts = [];
  if (skipped.length) parts.push('Not added: ' + skipped.map((s) => s.name + ' (' + s.reason + ')').join(', ') + '.');
  if (capped.length) parts.push('Quantity reduced to stock left: ' + capped.map((c) => c.name + ' ' + c.ordered + ' → ' + c.qty).join(', ') + '.');
  return {
    available: true,
    order_ref: last.order_ref || null,
    service_date: last.service_date || null,
    lines,
    skipped,
    capped,
    note: parts.join(' '),
    total_paise: lines.reduce((s, l) => s + l.line_paise, 0),
  };
}

/** True when the phone has at least one non-cancelled order (used to decide whether to offer reorder). */
export async function hasReorderableOrder(phone) {
  try {
    return Boolean(await findLastReorderableOrder(phone));
  } catch {
    return false;
  }
}
