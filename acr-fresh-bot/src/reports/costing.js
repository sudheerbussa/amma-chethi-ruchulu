/**
 * Item 2.4: purchase cost vs selling price.
 * dishes.cost_paise = purchase cost per selling unit (per kg for kg items, per pc / bunch / pack otherwise).
 * New orders snapshot a per-line-unit cost on each item (items[].cost_paise) so later cost edits never
 * rewrite past margins. Older orders without a snapshot fall back to the item's current cost; lines with
 * no cost at all are reported as uncosted (never guessed).
 */
import { getOrderLines } from '../orders/cart.js';

export const MARGIN_STATUSES = ['paid', 'preparing', 'out_for_delivery', 'delivered'];
const PACK_RE = /^([A-Z0-9]+)-(\d+)$/i;

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

export function baseDishCode(line) {
  if (!line) return '';
  if (line.base_code) return String(line.base_code).trim().toUpperCase();
  const c = String(line.code || line.dish_code || '').trim().toUpperCase();
  const m = c.match(PACK_RE);
  return m ? m[1].toUpperCase() : c;
}

export function linePackKg(line) {
  const k = Number(line?.pack_kg);
  if (Number.isFinite(k) && k > 0) return k;
  const m = String(line?.code || '').match(PACK_RE);
  return !line?.base_code && m ? Number(m[2]) / 1000 : null;
}

/** Cost of ONE unit of this line from the dish's cost (scaled by pack size for kg packs). */
export function unitCostFromDish(dishCostPaise, line) {
  const kg = linePackKg(line);
  return Math.round(kg ? dishCostPaise * kg : dishCostPaise);
}

function validCost(v) {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
}

/** Copy current dish costs onto order items that don't already carry a snapshot. */
export function snapshotItemCosts(items, costByCode) {
  if (!Array.isArray(items)) return items;
  return items.map((i) => {
    if (!i || validCost(i.cost_paise) != null) return i;
    const c = costByCode.get(baseDishCode(i));
    if (c == null || !Number.isFinite(Number(c))) return i;
    return { ...i, cost_paise: unitCostFromDish(Number(c), i) };
  });
}

export function costMapFromDishes(dishes) {
  const m = new Map();
  for (const d of dishes || []) m.set(String(d.code).toUpperCase(), { cost: validCost(d.cost_paise), name: d.name || d.code, unit: d.unit || null });
  return m;
}

function orderLines(order) {
  if (Array.isArray(order.items) && order.items.length) return order.items;
  return getOrderLines(order);
}

/** Item 3.2: weighed / ordered ratio for a line with final weights (1 when not weighed). */
export function lineWeightFactor(line) {
  if (line == null || line.weighed_qty == null || line.weighed_qty === '') return 1;
  const qty = Math.max(0, n(line.qty));
  const kg = linePackKg(line);
  const ordered = kg ? kg * qty : qty;
  const w = Number(line.weighed_qty);
  return ordered > 0 && Number.isFinite(w) && w >= 0 ? w / ordered : 1;
}

/** Per-line cost facts. source: 'snapshot' | 'current' | null (uncosted). Final weights win when present. */
export function costLine(line, dishMap) {
  const qty = Math.max(0, n(line.qty));
  const unit = n(line.unit_price_paise ?? line.price_paise);
  const factor = lineWeightFactor(line);
  const listSales = Math.round(line.line_paise != null && Number.isFinite(Number(line.line_paise)) ? Number(line.line_paise) : unit * qty);
  const sales = line.final_line_paise != null && Number.isFinite(Number(line.final_line_paise)) ? Math.round(Number(line.final_line_paise)) : listSales;
  const code = baseDishCode(line);
  let unitCost = validCost(line.cost_paise);
  let source = unitCost != null ? 'snapshot' : null;
  if (unitCost == null) {
    const d = dishMap.get(code);
    if (d && d.cost != null) {
      unitCost = unitCostFromDish(d.cost, line);
      source = 'current';
    }
  }
  const cost = unitCost != null ? Math.round(unitCost * qty * factor) : null;
  return { code, qty, kg: linePackKg(line) ? Math.round(linePackKg(line) * qty * factor * 1000) / 1000 : null, sales, cost, source, weighed: factor !== 1 || line.weighed_qty != null,
    name: String(line.base_name || line.name || code).replace(/\s*\([^)]*\)\s*$/, '').trim() };
}

/** Cost summary for a single order (all lines). */
export function orderCostSummary(order, dishMap) {
  let sales = 0, costedSales = 0, cost = 0, costed = 0, uncosted = 0;
  for (const line of orderLines(order)) {
    const c = costLine(line, dishMap);
    if (!c.qty) continue;
    sales += c.sales;
    if (c.cost != null) { costed += 1; costedSales += c.sales; cost += c.cost; } else uncosted += 1;
  }
  return { sales_paise: sales, costed_sales_paise: costedSales, cost_paise: costed ? cost : null, margin_paise: costed ? costedSales - cost : null, costed_lines: costed, uncosted_lines: uncosted };
}

function pct(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/** Margin report over confirmed (paid / preparing / out for delivery / delivered) orders. */
export function computeMargins(orders, dishes) {
  const dishMap = costMapFromDishes(dishes);
  const items = new Map();
  const t = { orders: 0, produce_sales_paise: 0, costed_sales_paise: 0, cost_paise: 0, costed_items: 0, uncosted_items: 0, snapshot_items: 0, fallback_items: 0 };
  for (const o of orders || []) {
    if (!MARGIN_STATUSES.includes(String(o.status))) continue;
    t.orders += 1;
    for (const line of orderLines(o)) {
      const c = costLine(line, dishMap);
      if (!c.qty) continue;
      const key = c.code || c.name;
      if (!items.has(key)) items.set(key, { code: c.code, name: dishMap.get(c.code)?.name || c.name, qty: 0, kg: null, sales_paise: 0, costed_sales_paise: 0, cost_paise: 0, costed_lines: 0, uncosted_lines: 0 });
      const it = items.get(key);
      it.qty += c.qty;
      if (c.kg) it.kg = Math.round(((it.kg || 0) + c.kg) * 1000) / 1000;
      it.sales_paise += c.sales;
      t.produce_sales_paise += c.sales;
      if (c.cost != null) {
        it.costed_lines += 1; it.costed_sales_paise += c.sales; it.cost_paise += c.cost;
        t.costed_items += 1; t.costed_sales_paise += c.sales; t.cost_paise += c.cost;
        if (c.source === 'snapshot') t.snapshot_items += 1; else t.fallback_items += 1;
      } else {
        it.uncosted_lines += 1; t.uncosted_items += 1;
      }
    }
  }
  const list = [...items.values()].map((it) => {
    const costed = it.costed_lines > 0;
    return {
      ...it,
      cost_paise: costed ? it.cost_paise : null,
      margin_paise: costed ? it.costed_sales_paise - it.cost_paise : null,
      margin_pct: costed ? pct(it.costed_sales_paise - it.cost_paise, it.costed_sales_paise) : null,
      coverage: it.uncosted_lines === 0 ? 'full' : costed ? 'partial' : 'none',
    };
  }).sort((a, b) => b.sales_paise - a.sales_paise || String(a.name).localeCompare(String(b.name)));
  const margin = t.costed_sales_paise - t.cost_paise;
  return {
    ...t,
    uncosted_sales_paise: t.produce_sales_paise - t.costed_sales_paise,
    gross_margin_paise: margin,
    gross_margin_pct: pct(margin, t.costed_sales_paise),
    sales_coverage_pct: pct(t.costed_sales_paise, t.produce_sales_paise),
    items: list,
  };
}
