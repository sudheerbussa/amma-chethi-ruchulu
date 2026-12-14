// Item 3.2 shared suite: optional stock per item + packing-stage final weights.
import assert from 'node:assert/strict';

export function defineStockWeightTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, applyOrderStatus, finalizeOrder, adminMarkPaid, walletBalancePaise, restoreOrderStock, computeMargins } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotId, K, P;
  let seq = 0;
  async function setup() {
    if (slotId) return;
    const slots = await api('GET', '/api/storefront/slots');
    slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
    const m = await api('GET', '/api/storefront/menu');
    K = m.body.items.find((i) => i.active !== false && !i.out_of_stock && i.unit === 'kg' && i.sizes_kg?.includes(0.5));
    P = m.body.items.find((i) => i.active !== false && !i.out_of_stock && i.unit !== 'kg' && !i.sizes_kg?.length);
    assert.ok(slotId && K && P, 'slot + kg item + pc item available');
  }
  const phone = () => { seq += 1; return '96' + String(10000000 + seq * 7919).slice(-8); };
  const kgLine = (qty, pack = 0.5) => ({ code: K.code, pack_kg: pack, qty });
  async function web(items, n) {
    return api('POST', '/api/storefront/checkout', { phone: phone(), customer_name: 'Stock Test', delivery_slot: slotId, address: 'Door 9, Stock Street, Guntur', payment: 'unpaid', items }, { 'X-Forwarded-For': '10.32.' + (label === 'pg' ? 1 : 2) + '.' + n });
  }
  async function manual(items, extra = {}) {
    return api('POST', '/admin/api/orders', { phone: phone(), customer_name: 'Weigh Test', delivery_slot: slotId, delivery_zone: 'z1', address: 'Door 3, Weigh Street, Guntur', items, notify_ops: false, ...extra }, auth);
  }
  const stockOf = async (code) => (await db.getDish(code)).stock_qty;
  const setStock = (code, v) => api('PUT', '/admin/api/dishes/' + code + '/stock', { stock_qty: v }, auth);

  test(label + ': stock — new column is unlimited (null) for every dish after migration', async () => {
    await setup();
    const all = await db.listAllDishes();
    assert.ok(all.length > 5);
    assert.ok(all.every((d) => d.stock_qty == null), 'all dishes unlimited by default');
  });

  test(label + ': stock — admin endpoint validation and auth', async () => {
    await setup();
    assert.equal((await api('PUT', '/admin/api/dishes/' + K.code + '/stock', { stock_qty: 3 })).status, 401);
    assert.equal((await setStock(K.code, -1)).status, 400);
    assert.equal((await setStock(K.code, 'abc')).status, 400);
    assert.equal((await api('PUT', '/admin/api/dishes/' + K.code + '/stock', {}, auth)).status, 400);
    assert.equal((await setStock('NOPE99', 1)).status, 404);
    const ok = await setStock(K.code, '2.5');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.dish.stock_qty, 2.5);
    const blank = await setStock(K.code, '');
    assert.equal(blank.body.dish.stock_qty, null);
  });

  test(label + ': stock — kg packs decrement, sold out hides the item, cancel restores once', async () => {
    await setup();
    await setStock(K.code, 2);
    const a = await web([kgLine(2)], 1); // 1 kg
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(await stockOf(K.code), 1);
    const o = await db.findOrderByRef(a.body.order_ref);
    assert.deepEqual(o.stock_reserved, [{ code: K.code, qty: 1 }]);
    const short = await web([kgLine(3)], 2); // 1.5 kg > 1 kg left
    assert.equal(short.status, 409);
    assert.match(short.body.error, /only 1 kg of .* left/i);
    assert.equal(await stockOf(K.code), 1, 'rejected order reserves nothing');
    const b = await manual([kgLine(1, 1)]);
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(await stockOf(K.code), 0);
    const menu = await api('GET', '/api/storefront/menu');
    const k = menu.body.items.find((i) => i.code === K.code);
    assert.equal(k.out_of_stock, true);
    assert.equal(k.stock_left, 0);
    assert.ok(!(await db.listDishes('fresh')).some((d) => d.code === K.code), 'WhatsApp menu hides sold-out item');
    const sold = await web([kgLine(1)], 3);
    assert.equal(sold.status, 409);
    assert.match(sold.body.error, /sold out/i);
    const c = await applyOrderStatus(a.body.order_ref, 'cancelled', { notifyCustomer: false, notifyOps: false });
    assert.equal(c.ok, true);
    assert.equal(await stockOf(K.code), 1);
    assert.equal(await restoreOrderStock(a.body.order_ref), null, 'second restore is a no-op');
    assert.equal(await stockOf(K.code), 1);
    assert.ok((await db.listDishes('fresh')).some((d) => d.code === K.code), 'back on the menu');
  });

  test(label + ': stock — concurrent orders never oversell', async () => {
    await setup();
    await setStock(K.code, 1);
    const rs = await Promise.all([1, 2, 3, 4].map((i) => web([kgLine(2)], 10 + i)));
    const okN = rs.filter((r) => r.status === 200).length;
    assert.equal(okN, 1, rs.map((r) => r.status).join(','));
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 409));
    assert.equal(await stockOf(K.code), 0);
    await setStock(K.code, null);
  });

  test(label + ': stock — unlimited items are never blocked or changed', async () => {
    await setup();
    assert.equal(await stockOf(P.code) ?? null, null);
    const r = await web([{ code: P.code, qty: 20 }], 20);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await stockOf(P.code) ?? null, null);
    const o = await db.findOrderByRef(r.body.order_ref);
    assert.ok(!o.stock_reserved, 'nothing reserved for unlimited items');
  });

  test(label + ': stock — WhatsApp order says only X left and creates nothing; within stock it reserves', async () => {
    await setup();
    await setStock(P.code, 3);
    const full = await db.getDish(P.code);
    const line = (qty) => ({ code: P.code, name: P.name, qty, unit_price_paise: Number(full.price_paise), category: full.category });
    const before = (await db.listOrders(500)).length;
    await finalizeOrder('919600000771', { state: 'await_delivery', meal: 'fresh', cart: [line(5)], address: 'Door 1, Test', delivery_slot: slotId }, 'z1');
    assert.equal((await db.listOrders(500)).length, before, 'no order created');
    assert.equal(await stockOf(P.code), 3);
    await finalizeOrder('919600000772', { state: 'await_delivery', meal: 'fresh', cart: [line(30)], address: 'Door 2, Test', delivery_slot: slotId }, 'z1');
    assert.equal((await db.listOrders(500)).length, before, 'still nothing');
    await setStock(P.code, 40);
    await finalizeOrder('919600000773', { state: 'await_delivery', meal: 'fresh', cart: [line(30)], address: 'Door 3, Test', delivery_slot: slotId }, 'z1');
    const o = (await db.listOrders(500)).find((x) => x.phone === '919600000773');
    assert.ok(o, 'order created');
    assert.equal(await stockOf(P.code), 10);
    assert.deepEqual(o.stock_reserved, [{ code: P.code, qty: 30 }]);
    await setStock(P.code, null);
  });

  // ---------------- final weights ----------------
  const fw = (ref, lines, h = auth) => api('POST', '/admin/api/orders/' + ref + '/final-weights', { lines }, h);

  test(label + ': final weights — auth, validation and status rules', async () => {
    await setup();
    const r = await manual([kgLine(2)]);
    const ref = r.body.order.order_ref;
    assert.equal((await fw(ref, [{ index: 0, weighed_qty: 1 }], {})).status, 401);
    assert.equal((await api('GET', '/admin/api/orders/' + ref + '/final-weights')).status, 401);
    assert.equal((await fw(ref, [{ index: 5, weighed_qty: 1 }])).status, 400);
    assert.equal((await fw(ref, [{ index: 0, weighed_qty: -1 }])).status, 400);
    assert.equal((await fw(ref, [{ index: 0, weighed_qty: 50 }])).status, 400);
    assert.equal((await fw(ref, [])).status, 400);
    assert.equal((await fw('NOPE-1', [{ index: 0, weighed_qty: 1 }])).status, 404);
    const g = await api('GET', '/admin/api/orders/' + ref + '/final-weights', null, auth);
    assert.equal(g.status, 200);
    assert.equal(g.body.lines[0].unit, 'kg');
    assert.equal(g.body.lines[0].ordered, 1);
    const p = await manual([{ code: P.code, qty: 30 }]);
    assert.equal((await fw(p.body.order.order_ref, [{ index: 0, weighed_qty: 2.5 }])).status, 400, 'pcs must be whole');
    await applyOrderStatus(ref, 'cancelled', { notifyCustomer: false, notifyOps: false });
    assert.equal((await fw(ref, [{ index: 0, weighed_qty: 1 }])).status, 409, 'cancelled orders are locked');
  });

  test(label + ': final weights — unpaid order total moves both ways (re-edit uses the original bill)', async () => {
    await setup();
    const r = await manual([kgLine(2), { code: P.code, qty: 30 }]);
    const o = r.body.order;
    const line0 = o.items[0].line_paise;
    const up = await fw(o.order_ref, [{ index: 0, weighed_qty: 1.2 }]);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.mode, 'unpaid');
    assert.equal(up.body.adjustment_paise, Math.round(line0 * 1.2) - line0);
    assert.equal(up.body.total_paise, o.total_paise + up.body.adjustment_paise);
    const down = await fw(o.order_ref, [{ index: 0, weighed_qty: 0.9 }, { index: 1, weighed_qty: 28 }]);
    const adj = Math.round(line0 * 0.9) - line0 + Math.round(o.items[1].line_paise * 28 / 30) - o.items[1].line_paise;
    assert.equal(down.body.adjustment_paise, adj);
    assert.equal(down.body.total_paise, o.total_paise + adj, 'computed from the original total, not compounded');
    const saved = await db.findOrderByRef(o.order_ref);
    assert.equal(saved.items[0].weighed_qty, 0.9);
    assert.equal(saved.items[0].final_line_paise, Math.round(line0 * 0.9));
    assert.equal(saved.items[1].weighed_qty, 28);
    assert.equal(saved.weight_adjustment_paise, adj);
    assert.equal(saved.weight_adjusted_by, 'superadmin');
    assert.ok(saved.weight_adjusted_at);
  });

  test(label + ': final weights — COD due moves up and down', async () => {
    await setup();
    const r = await manual([kgLine(2)], { payment: 'cod' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = await db.findOrderByRef(r.body.order.order_ref);
    assert.equal(o.status, 'paid');
    const due0 = Number(o.cod_due_paise);
    const t0 = Number(o.total_paise);
    assert.ok(due0 > 0);
    const line0 = o.items[0].line_paise;
    const up = await fw(o.order_ref, [{ index: 0, weighed_qty: 1.25 }]);
    assert.equal(up.body.mode, 'cod');
    const a1 = Math.round(line0 * 1.25) - line0;
    assert.equal(up.body.cod_due_paise, due0 + a1);
    assert.equal((await db.findOrderByRef(o.order_ref)).cod_due_paise, due0 + a1);
    const down = await fw(o.order_ref, [{ index: 0, weighed_qty: 0.8 }]);
    const a2 = Math.round(line0 * 0.8) - line0;
    assert.equal(down.body.cod_due_paise, due0 + a2);
    const after = await db.findOrderByRef(o.order_ref);
    assert.equal(after.cod_due_paise, due0 + a2);
    assert.equal(after.total_paise, t0 + a2);
    assert.equal(after.weight_wallet_credited_paise, 0, 'COD never touches the wallet');
  });

  let prepaidRef;
  test(label + ': final weights — prepaid underweight credits the wallet once; re-edits post only the delta', async () => {
    await setup();
    const r = await manual([kgLine(2)]);
    const ref = r.body.order.order_ref;
    prepaidRef = ref;
    const mp = await adminMarkPaid(ref, { method: 'upi', amount_paise: r.body.order.total_paise, reference: 'UTR-W1', notify: false, by: 'test' });
    assert.equal(mp.ok, true, JSON.stringify(mp));
    const o = await db.findOrderByRef(ref);
    const line0 = o.items[0].line_paise;
    const bal0 = await walletBalancePaise(o.phone);
    const under = (w) => line0 - Math.round(line0 * w);
    const s1 = await fw(ref, [{ index: 0, weighed_qty: 0.8 }]);
    assert.equal(s1.body.mode, 'prepaid');
    assert.equal(s1.body.wallet_delta_paise, under(0.8));
    assert.equal(await walletBalancePaise(o.phone), bal0 + under(0.8));
    const same = await fw(ref, [{ index: 0, weighed_qty: 0.8 }]);
    assert.equal(same.body.wallet_delta_paise, 0, 're-saving the same weights credits nothing');
    assert.equal(await walletBalancePaise(o.phone), bal0 + under(0.8));
    const s2 = await fw(ref, [{ index: 0, weighed_qty: 0.7 }]);
    assert.equal(s2.body.wallet_delta_paise, under(0.7) - under(0.8));
    assert.equal(await walletBalancePaise(o.phone), bal0 + under(0.7));
    const s3 = await fw(ref, [{ index: 0, weighed_qty: 0.9 }]);
    assert.equal(s3.body.wallet_delta_paise, under(0.9) - under(0.7), 'correction posts a negative delta');
    assert.equal(await walletBalancePaise(o.phone), bal0 + under(0.9));
    const after = await db.findOrderByRef(ref);
    assert.equal(after.total_paise, o.total_paise, 'prepaid total is not changed');
    assert.equal(after.weight_wallet_credited_paise, under(0.9));
    const refunds = (await db.listRefundsForOrder(ref)).filter((x) => /weight/i.test(x.reason || ''));
    assert.equal(refunds.length, 2, 'one completed wallet refund per positive credit');
    assert.ok(refunds.every((x) => x.status === 'completed' && x.method === 'wallet'));
    assert.equal(refunds.reduce((s, x) => s + x.amount_paise, 0), under(0.7));
    const s4 = await fw(ref, [{ index: 0, weighed_qty: 1.1 }]);
    assert.equal(s4.body.absorbed_paise, Math.round(line0 * 1.1) - line0);
    assert.equal(s4.body.wallet_delta_paise, -under(0.9), 'overweight takes back the earlier credit, never charges');
    assert.equal(await walletBalancePaise(o.phone), bal0);
    await fw(ref, [{ index: 0, weighed_qty: 0.8 }]);
    assert.equal(await walletBalancePaise(o.phone), bal0 + under(0.8));
  });

  test(label + ': final weights — prepaid overweight is absorbed, never charged', async () => {
    await setup();
    const r = await manual([kgLine(2)]);
    const ref = r.body.order.order_ref;
    await adminMarkPaid(ref, { method: 'upi', amount_paise: r.body.order.total_paise, reference: 'UTR-W2', notify: false, by: 'test' });
    const o = await db.findOrderByRef(ref);
    const bal0 = await walletBalancePaise(o.phone);
    const s = await fw(ref, [{ index: 0, weighed_qty: 1.3 }]);
    const extra = Math.round(o.items[0].line_paise * 1.3) - o.items[0].line_paise;
    assert.equal(s.body.absorbed_paise, extra);
    assert.equal(s.body.wallet_delta_paise, 0);
    const after = await db.findOrderByRef(ref);
    assert.equal(after.total_paise, o.total_paise);
    assert.equal(after.weight_absorbed_paise, extra);
    assert.equal(await walletBalancePaise(o.phone), bal0);
  });

  test(label + ': final weights — margins, daily close, CSV and admin list reflect weights', async () => {
    const o = await db.findOrderByRef(prepaidRef);
    const m = computeMargins([o], await db.listAllDishes());
    assert.equal(m.produce_sales_paise, o.items[0].final_line_paise, 'margin sales use the final line total');
    const kgRow = m.items.find((i) => i.code === K.code);
    assert.equal(kgRow.kg, 0.8);
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const dc = await api('GET', '/admin/api/reports/daily-close?date=' + today, null, auth);
    assert.equal(dc.status, 200);
    assert.ok(dc.body.weights.orders_adjusted >= 3, JSON.stringify(dc.body.weights));
    assert.ok(dc.body.weights.wallet_credited_paise > 0);
    assert.ok(dc.body.weights.absorbed_paise > 0);
    assert.match(dc.body.summary_text, /Final weights: \d+ order/);
    assert.ok(dc.body.refunds.wallet_credited_paise > 0, 'wallet credits also appear in refunds');
    const csv = await realFetch(base + '/admin/api/exports/orders?from=' + today + '&to=' + today, { headers: auth });
    const text = await csv.text();
    assert.match(text.split('\r\n')[0], /weight_adjustment_inr,weight_wallet_credit_inr,weight_absorbed_inr/);
    assert.ok(text.includes(prepaidRef));
    const list = await api('GET', '/admin/api/orders?limit=500', null, auth);
    const row = list.body.orders.find((x) => x.order_ref === prepaidRef);
    assert.ok(row.weight_adjusted_at && Number.isFinite(row.weight_adjustment_paise));
  });

  test(label + ': admin.html ships stock + final-weight UI', async () => {
    const fs = await import('node:fs');
    const admin = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    for (const s of ['data-save-stock', 'data-weights-ref', 'id="weightsModal"', 'orderWeightBadgeHtml', '⚖️ Final weight: ', "'/stock'"]) assert.ok(admin.includes(s), s);
  });
}
