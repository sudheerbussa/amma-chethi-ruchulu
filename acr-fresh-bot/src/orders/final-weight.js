/**
 * Item 3.2: packing-stage final weights.
 * Admin enters the actual weighed qty per line (kg lines; pcs lines optional). Line totals are recalculated at the
 * same unit price. Money rules:
 *  - COD (cash not yet collected) / unpaid: order total and cod_due move up AND down with the weight.
 *  - Prepaid (online / cash already collected), underweight: the difference is auto-credited to the customer's
 *    wallet (kind weight_adjustment, no expiry) and recorded as a completed wallet refund (Item 2.1 ledger).
 *    Re-edits post only the delta against what was already credited.
 *  - Prepaid, overweight: never charged; recorded as weight_absorbed_paise.
 * No customer WhatsApp is sent from here.
 */
import { getDb } from '../db.js';
import { getOrderLines, withLinePaise } from './cart.js';
import { linePackKg } from '../reports/costing.js';
import { referralsConfigured, walletAdjustForWeight } from '../referrals.js';

export const WEIGHABLE_STATUSES = new Set(['pending_payment', 'paid', 'preparing', 'out_for_delivery']);
const WEIGHT_LINE_FIELDS = ['weighed_qty', 'weighed_unit', 'ordered_units', 'original_line_paise', 'final_line_paise'];

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}
function round3(v) {
  return Math.round(Number(v) * 1000) / 1000;
}

/** Ordered amount of a line in its weighing unit (kg for kg packs, pieces otherwise). */
export function lineOrderedUnits(line) {
  const qty = Math.max(0, n(line && line.qty));
  const kg = linePackKg(line);
  return kg ? { unit: 'kg', ordered: round3(kg * qty) } : { unit: 'pc', ordered: qty };
}

export function weightMode(order) {
  const cod =
    (String(order?.payment_method || '') === 'cod' || String(order?.paid_via || '') === 'cod_pending' || n(order?.cod_due_paise) > 0) &&
    !order?.cash_confirmed_at;
  if (cod) return 'cod';
  if (order?.status === 'pending_payment') return 'unpaid';
  return 'prepaid';
}

function stripWeight(line) {
  const out = { ...line };
  for (const k of WEIGHT_LINE_FIELDS) delete out[k];
  return out;
}

function inputMap(raw, count) {
  const map = new Map();
  const put = (idx, v) => {
    const i = Number(idx);
    if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error('Invalid line index ' + idx);
    if (v === null || v === undefined || v === '') return;
    map.set(i, v);
  };
  if (Array.isArray(raw)) for (const r of raw) put(r && r.index, r && (r.weighed_qty ?? r.qty));
  else if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) put(k, v);
  else throw new Error('lines required: [{ index, weighed_qty }]');
  return map;
}

/** Pure: final line totals from original lines + weighed input. Throws on bad input. */
export function computeFinalLines(originalLines, rawInput) {
  const map = inputMap(rawInput, originalLines.length);
  if (!map.size) throw new Error('Enter at least one weighed quantity');
  return originalLines.map((line, index) => {
    const { unit, ordered } = lineOrderedUnits(line);
    const orig = Math.round(line.line_paise != null ? n(line.line_paise) : n(line.unit_price_paise) * n(line.qty));
    let weighed = ordered;
    if (map.has(index)) {
      const w = Number(map.get(index));
      if (!Number.isFinite(w) || w < 0) throw new Error('Weighed qty for line ' + (index + 1) + ' must be 0 or more');
      if (unit === 'pc' && !Number.isInteger(w)) throw new Error('Line ' + (index + 1) + ' is counted in pieces — enter a whole number');
      const cap = Math.max(ordered * 3, ordered + 2);
      if (w > cap || w > 1000) throw new Error('Weighed qty for line ' + (index + 1) + ' looks too high (ordered ' + ordered + ' ' + unit + ')');
      weighed = round3(w);
    }
    const final = ordered > 0 ? Math.round((orig * weighed) / ordered) : orig;
    return { ...line, weighed_qty: weighed, weighed_unit: unit, ordered_units: ordered, original_line_paise: orig, final_line_paise: final };
  });
}

/**
 * Save final weights for an order (re-editable until delivered / cancelled).
 * @param {string} orderRef
 * @param {{ lines: any, by?: string, note?: string }} input
 */
export async function applyFinalWeights(orderRef, input = {}) {
  const db = getDb();
  const ref = String(orderRef || '').trim().toUpperCase();
  const order = await db.findOrderByRef(ref);
  if (!order) return { ok: false, status: 404, error: 'Order ' + ref + ' not found' };
  if (!WEIGHABLE_STATUSES.has(order.status)) return { ok: false, status: 409, error: 'Final weights can only be set before delivery (status is ' + order.status + ')' };

  const stash = Array.isArray(order.weight_original_items) ? order.weight_original_items : null;
  const originals = stash || getOrderLines(order).map((l) => withLinePaise(stripWeight(l)));
  if (!originals.length) return { ok: false, status: 400, error: 'Order has no items' };

  let lines;
  try {
    lines = computeFinalLines(originals, input.lines);
  } catch (err) {
    return { ok: false, status: 400, error: err.message };
  }
  const by = String(input.by || 'admin').slice(0, 60);
  const at = new Date().toISOString();
  const origFood = lines.reduce((s, l) => s + l.original_line_paise, 0);
  const finalFood = lines.reduce((s, l) => s + l.final_line_paise, 0);
  const adjustment = finalFood - origFood;
  const mode = weightMode(order);

  const first = !stash;
  const baseTotal = first ? n(order.total_paise) : n(order.weight_original_total_paise);
  const baseFood = first ? n(order.food_paise) : n(order.weight_original_food_paise);
  const baseCod = first ? (order.cod_due_paise != null ? n(order.cod_due_paise) : null) : order.weight_original_cod_due_paise ?? null;
  const prevBilled = n(order.weight_billed_adjustment_paise);
  const prevCredited = n(order.weight_wallet_credited_paise);
  const prevPendingRefund = n(order.weight_refund_pending_paise);
  const seq = n(order.weight_edit_seq) + 1;

  let billed = prevBilled;
  let credited = prevCredited;
  let pendingRefund = prevPendingRefund;
  let absorbed = 0;
  let walletDelta = 0;
  let walletApplied = false;
  let walletNote = null;
  const patch = {};
  const meta = {};

  if (mode === 'cod' || mode === 'unpaid') {
    billed = adjustment;
    patch.total_paise = Math.max(0, baseTotal + adjustment);
    patch.food_paise = Math.max(0, baseFood + adjustment);
    if (mode === 'cod') {
      const prepaid = n(order.prepaid_paise);
      const codBase = baseCod != null ? baseCod : Math.max(0, baseTotal - prepaid);
      meta.cod_due_paise = Math.max(0, codBase + adjustment);
    }
  } else {
    // Prepaid: total stays at what the customer was billed; only the difference vs that bill matters.
    const diff = adjustment - prevBilled;
    const target = diff < 0 ? -diff : 0;
    absorbed = diff > 0 ? diff : 0;
    walletDelta = target - prevCredited - prevPendingRefund;
    if (walletDelta !== 0) {
      const key = ref + '#weight-' + seq + '-' + target;
      if (referralsConfigured()) {
        try {
          const w = await walletAdjustForWeight({ phone: order.phone, delta_paise: walletDelta, order_ref: ref, key, by });
          walletApplied = true;
          credited = prevCredited + walletDelta;
          if (w.applied && walletDelta > 0) {
            const { refund } = await db.createRefund({
              order_ref: ref, phone: order.phone, amount_paise: walletDelta,
              reason: 'Final weight under ordered — wallet credit', source_key: 'weight:' + key, recorded_by: by,
            });
            if (refund && refund.status === 'pending') {
              await db.updateRefund(refund.id, { status: 'completed', method: 'wallet', reference: key, completed_by: by, completed_at: at, notes: 'Auto wallet credit (final weight)' }, { expectStatus: 'pending' });
            }
          }
        } catch (err) {
          walletNote = 'Wallet credit failed: ' + (err.message || err);
          console.error('[weight] wallet adjust failed', ref, err.message || err);
        }
      } else if (walletDelta > 0) {
        // No wallet DB: leave a pending refund for admin to pay out manually.
        await db.createRefund({
          order_ref: ref, phone: order.phone, amount_paise: walletDelta,
          reason: 'Final weight under ordered (wallet not configured)', source_key: 'weight:' + key, recorded_by: by,
        });
        pendingRefund = prevPendingRefund + walletDelta;
        walletNote = 'Wallet not configured — pending refund created';
      } else {
        walletNote = 'Wallet not configured — correction not posted';
      }
    }
  }

  const history = Array.isArray(order.weight_history) ? order.weight_history.slice(-19) : [];
  history.push({ at, by, mode, adjustment_paise: adjustment, wallet_delta_paise: walletApplied ? walletDelta : 0, absorbed_paise: absorbed });
  Object.assign(meta, {
    ...(first ? {
      weight_original_items: originals,
      weight_original_total_paise: baseTotal,
      weight_original_food_paise: baseFood,
      weight_original_cod_due_paise: baseCod,
    } : {}),
    weight_adjustment_paise: adjustment,
    weight_final_food_paise: finalFood,
    weight_billed_adjustment_paise: billed,
    weight_wallet_credited_paise: credited,
    weight_refund_pending_paise: pendingRefund,
    weight_absorbed_paise: absorbed,
    weight_mode: mode,
    weight_edit_seq: seq,
    weight_adjusted_at: at,
    weight_adjusted_by: by,
    weight_note: String(input.note || '').trim().slice(0, 200) || null,
    weight_history: history,
  });

  const saved = await db.patchOrderRevision(ref, { items: lines, ...patch, meta });
  if (!saved) return { ok: false, status: 500, error: 'Could not save final weights' };
  return {
    ok: true,
    order: saved,
    mode,
    adjustment_paise: adjustment,
    total_paise: n(saved.total_paise),
    cod_due_paise: mode === 'cod' ? meta.cod_due_paise : null,
    wallet_delta_paise: walletApplied ? walletDelta : 0,
    wallet_credited_paise: credited,
    refund_pending_paise: pendingRefund,
    absorbed_paise: absorbed,
    note: walletNote,
    lines: lines.map((l, index) => ({ index, code: l.code, name: l.name, unit: l.weighed_unit, ordered: l.ordered_units, weighed: l.weighed_qty, original_line_paise: l.original_line_paise, final_line_paise: l.final_line_paise })),
  };
}
