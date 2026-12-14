// Item 3.3 shared suite: packing sheet, labelled cutoffs (behaviour unchanged), WhatsApp message-id dedupe.
import assert from 'node:assert/strict';

export function definePackingTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, adminMarkPaid, applyOrderStatus } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotA, slotB, K, P, date;
  let seq = 0;
  async function setup() {
    if (slotA) return;
    const slots = await api('GET', '/api/storefront/slots');
    const all = slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [];
    for (const a of all) {
      const b = all.find((x) => x.id.slice(0, 10) === a.id.slice(0, 10) && x.id !== a.id);
      if (b) { slotA = a.id; slotB = b.id; break; }
    }
    assert.ok(slotA && slotB, 'two slots on one day');
    date = slotA.slice(0, 10);
    const m = await api('GET', '/api/storefront/menu');
    K = m.body.items.find((i) => i.active !== false && !i.out_of_stock && i.unit === 'kg' && i.sizes_kg?.includes(0.5));
    P = m.body.items.find((i) => i.active !== false && !i.out_of_stock && i.unit !== 'kg' && !i.sizes_kg?.length);
    assert.ok(K && P);
  }
  const hourOf = (id) => Number(id.slice(11, 13));
  async function place(slot, items, extra = {}) {
    await setup();
    seq += 1;
    const r = await api('POST', '/api/storefront/checkout', {
      phone: '95' + String(20000000 + seq * 7919).slice(-8), customer_name: 'Pack Test ' + seq, delivery_slot: slot,
      address: 'Door ' + seq + ', Pack Street, Guntur', payment: 'unpaid', items, ...extra,
    }, { 'X-Forwarded-For': '10.33.' + (label === 'pg' ? 1 : 2) + '.' + seq });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.order_ref;
  }
  const paid = async (ref) => {
    const o = await db.findOrderByRef(ref);
    await adminMarkPaid(ref, { method: 'upi', amount_paise: o.total_paise, reference: 'UTR-P' + ref, notify: false, by: 'test' });
  };
  const sheet = (q) => api('GET', '/admin/api/packing-sheet?' + q, null, auth);

  test(label + ': packing sheet — auth and validation', async () => {
    await setup();
    assert.equal((await api('GET', '/admin/api/packing-sheet?date=' + date)).status, 401);
    assert.equal((await realFetch(base + '/admin/api/packing-sheet?date=' + date + '&token=' + ADMIN_TOKEN)).status, 401);
    assert.equal((await sheet('date=nope')).status, 400);
    assert.equal((await sheet('date=' + date + '&slot=99')).status, 400);
    assert.equal((await sheet('date=' + date + '&slot=abc')).status, 400);
    assert.equal((await sheet('date=' + date + '&statuses=bogus')).status, 400);
    const empty = await sheet('date=2031-01-01');
    assert.equal(empty.status, 200);
    assert.equal(empty.body.totals.orders, 0);
    assert.deepEqual(empty.body.items, []);
  });

  test(label + ': packing sheet — totals per item and slot, locality grouping, final weights, status filter', async () => {
    await setup();
    const before = (await sheet('date=' + date + '&statuses=paid,preparing,pending_payment')).body;
    const baseK = before.items.find((i) => i.code === K.code)?.pick_qty || 0;
    const baseP = before.items.find((i) => i.code === P.code)?.pick_qty || 0;
    const a1 = await place(slotA, [{ code: K.code, pack_kg: 0.5, qty: 2 }, { code: P.code, qty: 3 }], { locality: 'Brodipet' });
    const a2 = await place(slotA, [{ code: K.code, pack_kg: 0.5, qty: 4 }], { locality: 'Brodipet' });
    const b1 = await place(slotB, [{ code: P.code, qty: 5 }], { locality: 'Lakshmipuram' });
    const a3 = await place(slotA, [{ code: P.code, qty: 3 }], {});
    const unpaid = await place(slotB, [{ code: P.code, qty: 7 }], { locality: 'Brodipet' });
    for (const r of [a1, a2, b1, a3]) await paid(r);

    const all = (await sheet('date=' + date)).body;
    const refsOf = (s) => s.localities.flatMap((g) => g.orders.map((o) => o.order_ref));
    assert.ok(!refsOf(all).includes(unpaid));
    for (const r of [a1, a2, b1, a3]) assert.ok(refsOf(all).includes(r), r);
    const pickK = all.items.find((i) => i.code === K.code);
    assert.equal(Math.round((pickK.pick_qty - baseK) * 1000) / 1000, 3, 'kg total = 6 packs x 0.5');
    assert.equal(pickK.unit, 'kg');
    assert.equal(all.items.find((i) => i.code === P.code).pick_qty - baseP, 11);
    assert.ok(all.slots.some((s) => s.hour === hourOf(slotA)) && all.slots.some((s) => s.hour === hourOf(slotB)));

    const sa = (await sheet('date=' + date + '&slot=' + hourOf(slotA))).body;
    assert.ok(refsOf(sa).includes(a1) && refsOf(sa).includes(a3) && !refsOf(sa).includes(b1));
    const sb = (await sheet('date=' + date + '&slot=' + hourOf(slotB))).body;
    assert.ok(refsOf(sb).includes(b1) && !refsOf(sb).includes(a1));
    assert.equal(sb.slot, hourOf(slotB));

    const names = sa.localities.map((g) => g.locality);
    assert.ok(names.includes('Brodipet'));
    assert.equal(names[names.length - 1], 'Other/unknown');
    const brod = sa.localities.find((g) => g.locality === 'Brodipet');
    assert.deepEqual(brod.orders.map((o) => o.order_ref).filter((r) => [a1, a2].includes(r)).sort(), [a1, a2].sort());
    assert.ok(sa.localities.find((g) => g.locality === 'Other/unknown').orders.some((o) => o.order_ref === a3));
    assert.ok(all.localities.find((g) => g.locality === 'Lakshmipuram').orders.some((o) => o.order_ref === b1));

    const withUnpaid = (await sheet('date=' + date + '&statuses=paid,pending_payment')).body;
    assert.ok(refsOf(withUnpaid).includes(unpaid));

    const w = await api('POST', '/admin/api/orders/' + a1 + '/final-weights', { lines: [{ index: 0, weighed_qty: 0.8 }, { index: 1, weighed_qty: 3 }] }, auth);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const after = (await sheet('date=' + date + '&slot=' + hourOf(slotA))).body;
    const ak = after.items.find((i) => i.code === K.code);
    assert.equal(Math.round((ak.pick_qty - baseK) * 1000) / 1000, 2.8, 'a1 picks 0.8 kg instead of 1 kg');
    assert.equal(Math.round((ak.ordered_qty - baseK) * 1000) / 1000, 3);
    assert.equal(ak.changed_by_weights, true);
    assert.ok(after.totals.weighed_orders >= 1);
    const o1 = after.localities.find((g) => g.locality === 'Brodipet').orders.find((o) => o.order_ref === a1);
    assert.equal(o1.final_weights, true);
    assert.equal(o1.lines[0].weighed, true);
    assert.equal(o1.lines[0].pick, 0.8);
    assert.equal(o1.lines[0].ordered, 1);

    await applyOrderStatus(a2, 'cancelled', { notifyCustomer: false, notifyOps: false });
    const gone = (await sheet('date=' + date + '&statuses=paid,preparing,out_for_delivery,pending_payment')).body;
    assert.ok(!refsOf(gone).includes(a2));
  });

  test(label + ': cutoffs — two separate, labelled rules; behaviour unchanged', async () => {
    const info = await import('../src/cutoff-info.js');
    const { config } = await import('../src/config.js');
    const { getSlotCloseHour } = await import('../src/ops-settings.js');
    const s = info.cutoffSummary();
    assert.equal(s.order_cutoff.key, 'order_cutoff');
    assert.equal(s.order_cutoff.time, '23:30');
    assert.match(s.order_cutoff.display, /11:30\s*PM/i);
    assert.equal(s.order_cutoff.enforced, true);
    assert.equal(s.slot_selection_cutoff.key, 'slot_selection_cutoff');
    assert.equal(s.slot_selection_cutoff.time, '20:00');
    assert.match(s.slot_selection_cutoff.display, /8(:00)?\s*PM/i);
    assert.equal(s.slot_selection_cutoff.enforced, false);
    assert.notEqual(s.order_cutoff.time, s.slot_selection_cutoff.time);
    assert.equal(config.orderCutoffMinutes, 23 * 60 + 30);
    assert.equal(getSlotCloseHour(), 20);
    // /health lives in index.js (not mounted in this harness): it spreads cutoffSummary() and keeps the legacy keys.
    const fs = await import('node:fs');
    const idx = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.ok(idx.includes("import { cutoffSummary } from './cutoff-info.js'") && idx.includes('...(() => { try { return cutoffSummary(); }'));
    assert.ok(idx.includes('lunchCutoff') && idx.includes('dinnerCutoff'), 'legacy keys kept');
    const ops = await api('GET', '/admin/api/ops-settings', null, auth);
    assert.equal(ops.status, 200);
    assert.equal(ops.body.cutoffs.order_cutoff.time, '23:30');
    assert.equal(ops.body.cutoffs.slot_selection_cutoff.time, '20:00');
    assert.equal(ops.body.settings.slot_close_hour, 20, 'stored setting unchanged');
  });

  test(label + ': admin.html ships the packing sheet and cutoff labels', async () => {
    const fs = await import('node:fs');
    const admin = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    for (const s of ['id="packSheetPanel"', '/admin/api/packing-sheet', 'Slot selection cutoff', 'id="opsCutoffNote"', 'Other/unknown'.length ? 'printPack' : '']) assert.ok(admin.includes(s), s);
  });

  test(label + ': WhatsApp inbound — same message id is logged once (retry-safe)', async () => {
    const id = 'wamid.TEST' + label + Date.now();
    const first = await db.logWaMessage({ phone: '9100000001', direction: 'in', kind: 'text', body: 'hi', wa_message_id: id });
    const second = await db.logWaMessage({ phone: '9100000001', direction: 'in', kind: 'text', body: 'hi', wa_message_id: id });
    assert.ok(!first._duplicate);
    assert.equal(second._duplicate, true);
    const { logInbound } = await import('../src/whatsapp.js');
    const a = await logInbound({ id: id + 'b', from: '9100000002', kind: 'text', text: 'x' });
    const b = await logInbound({ id: id + 'b', from: '9100000002', kind: 'text', text: 'x' });
    assert.equal(a, false, 'first delivery is processed');
    assert.equal(b, true, 'retried delivery of the same message id is flagged duplicate');
  });
}
