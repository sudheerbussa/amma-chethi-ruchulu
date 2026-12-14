/**
 * Item 3.2: optional daily stock per item.
 * dishes.stock_qty is in the dish's selling unit (kg for kg items, pcs / bunch / pack otherwise).
 * NULL / blank = unlimited (exactly the old behaviour). A value persists until admin changes it.
 * Orders reserve stock when they are created (meta.stock_reserved) and give it back once if cancelled.
 */
import { getDb } from '../db.js';
import { baseDishCode, linePackKg } from '../reports/costing.js';

export const MAX_STOCK_QTY = 100000;

function round3(v) {
  return Math.round(Number(v) * 1000) / 1000;
}

/** Stock needed per base dish code: kg packs convert using pack size, other lines count units. */
export function stockNeeds(items) {
  const map = new Map();
  for (const line of Array.isArray(items) ? items : []) {
    const qty = Number(line && line.qty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const code = baseDishCode(line);
    if (!code) continue;
    const kg = linePackKg(line);
    map.set(code, round3((map.get(code) || 0) + (kg ? kg * qty : qty)));
  }
  return [...map.entries()].map(([code, qty]) => ({ code, qty }));
}

export function isSoldOut(dish) {
  return Boolean(dish) && dish.stock_qty != null && dish.stock_qty !== '' && Number(dish.stock_qty) <= 0;
}

export function formatStockQty(qty, unit) {
  const q = round3(qty);
  const u = unit === 'kg' ? 'kg' : unit === 'pc' ? 'pcs' : unit || 'units';
  return (Number.isInteger(q) ? String(q) : String(q)) + ' ' + u;
}

/** Friendly customer text for a short line. */
export function stockShortMessage(short, unit) {
  if (!short) return 'Some items just ran out. Please update your cart.';
  const name = short.name || short.code;
  if (!(Number(short.remaining) > 0)) return 'Sorry — ' + name + ' is sold out for today. Please remove it or pick another item.';
  return 'Sorry — only ' + formatStockQty(short.remaining, unit) + ' of ' + name + ' left today. Please reduce the quantity or pick another item.';
}

/**
 * Reserve stock for order items. Unlimited items never block.
 * @returns {Promise<{ ok: true, reserved: Array<{code:string, qty:number}> } | { ok: false, short: object, message: string }>}
 */
export async function reserveOrderStock(items) {
  const db = getDb();
  const needs = stockNeeds(items);
  if (!needs.length || typeof db.reserveDishStock !== 'function') return { ok: true, reserved: [] };
  const res = await db.reserveDishStock(needs);
  if (res && res.ok) return { ok: true, reserved: res.reserved || [] };
  let unit = null;
  try {
    unit = (await db.getDish(res.short.code))?.unit || null;
  } catch {
    /* ignore */
  }
  return { ok: false, short: { ...res.short, unit }, message: stockShortMessage(res.short, unit) };
}

/** Undo a reservation when the order could not be saved. */
export async function releaseReservation(reserved) {
  if (!Array.isArray(reserved) || !reserved.length) return;
  try {
    await getDb().restockDishes(reserved);
  } catch (err) {
    console.error('[stock] release failed', err.message || err);
  }
}

/** Cancellation: put the order's reserved stock back exactly once. */
export async function restoreOrderStock(orderRef) {
  const db = getDb();
  if (typeof db.claimStockRelease !== 'function') return null;
  const list = await db.claimStockRelease(orderRef);
  if (list && list.length) await db.restockDishes(list);
  return list;
}

/** Meta field for createOrder ({} when nothing limited was reserved). */
export function stockMeta(reserved) {
  return Array.isArray(reserved) && reserved.length ? { stock_reserved: reserved } : {};
}

/**
 * Admin input: undefined = not provided, null = unlimited (blank), else number 0..MAX (3 decimals).
 * Throws with a friendly message on bad input.
 */
export function parseStockInput(body = {}) {
  if (!Object.prototype.hasOwnProperty.call(body, 'stock_qty')) return undefined;
  const v = body.stock_qty;
  if (v === null || v === '' || (typeof v === 'string' && !v.trim())) return null;
  const x = Number(v);
  if (!Number.isFinite(x) || x < 0 || x > MAX_STOCK_QTY) throw new Error('stock_qty must be blank (unlimited) or a number from 0 to ' + MAX_STOCK_QTY);
  return round3(x);
}
