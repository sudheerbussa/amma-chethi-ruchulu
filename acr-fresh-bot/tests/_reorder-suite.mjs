// Item 4.2 shared suite: "Reorder last order" (web shop + WhatsApp greeting).
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function defineReorderTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, applyOrderStatus, adminMarkPaid } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotId, K, P, P2;
  let seq = 0;
  async function setup() {
    if (slotId) return;
    const slots = await api('GET', '/api/storefront/slots');
    slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
    const m = await api('GET', '/api/storefront/menu');
    const ok = m.body.items.filter((i) => i.active !== false && !i.out_of_stock);
    K = ok.find((i) => i.unit === 'kg' && i.sizes_kg?.includes(0.5));
    const pcs = ok.filter((i) => i.unit !== 'kg' && !i.sizes_kg?.length);
    P = pcs[0]; P2 = pcs[1];
    assert.ok(slotId && K && P && P2, 'slot + kg item + two pc items');
  }
  const phone = () => { seq += 1; return '94' + String(30000000 + seq * 7919 + (label === 'pg' ? 500000 : 0)).slice(-8); };
  async function order(ph, items, extra = {}) {
    await setup();
    const r = await api('POST', '/api/storefront/checkout', { phone: ph, customer_name: 'Reorder Test', delivery_slot: slotId, address: 'Door 4, Reorder Street, Guntur', payment: 'unpaid', items, ...extra }, { 'X-Forwarded-For': '10.42.' + (label === 'pg' ? 1 : 2) + '.' + (seq % 200) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.order_ref;
  }
  const reorder = (q) => api('GET', '/api/storefront/reorder?' + q);
  const setStock = (code, v) => api('PUT', '/admin/api/dishes/' + code + '/stock', { stock_qty: v }, auth);
  const setActive = (code, v) => api('POST', '/admin/api/dishes/' + code + '/active', { active: v }, auth);

  test(label + ': reorder — unknown phone / new customer gets nothing; validation', async () => {
    await setup();
    const r = await reorder('phone=' + phone());
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.deepEqual(r.body.lines, []);
    assert.equal((await reorder('phone=123')).status, 400);
    assert.equal((await reorder('t=bogus.token')).status, 401);
  });

  test(label + ': reorder — last non-cancelled order, ordered quantities (not final weights), today prices', async () => {
    await setup();
    const ph = phone();
    const ref = await order(ph, [{ code: K.code, pack_kg: 0.5, qty: 2 }, { code: P.code, qty: 4 }]);
    // final weight entered later must not change what is reordered
    const w = await api('POST', '/admin/api/orders/' + ref + '/final-weights', { lines: [{ index: 0, weighed_qty: 0.8 }] }, auth);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const r = await reorder('phone=91' + ph);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.available, true);
    assert.equal(r.body.order_ref, ref);
    const k = r.body.lines.find((l) => l.code === K.code);
    const p = r.body.lines.find((l) => l.code === P.code);
    assert.equal(k.qty, 2);
    assert.equal(k.pack_kg, 0.5);
    assert.equal(k.key, K.code + '@0.5');
    assert.equal(p.qty, 4);
    const dish = await db.getDish(K.code);
    const { packPricePaise } = await import('../src/menu.js');
    assert.equal(k.unit_price_paise, packPricePaise(dish.price_paise, 0.5), 'today price');
    assert.equal(p.unit_price_paise, (await db.getDish(P.code)).price_paise);
    assert.equal(r.body.skipped.length, 0);

    // a newer cancelled order is ignored; the earlier one is used
    const ref2 = await order(ph, [{ code: P2.code, qty: 5 }]);
    await applyOrderStatus(ref2, 'cancelled', { notifyCustomer: false, notifyOps: false });
    const r2 = await reorder('phone=' + ph);
    assert.equal(r2.body.order_ref, ref);
  });

  test(label + ': reorder — skips switched-off / sold-out items and caps at stock left', async () => {
    await setup();
    const ph = phone();
    await order(ph, [{ code: P.code, qty: 5 }, { code: P2.code, qty: 3 }, { code: K.code, pack_kg: 0.5, qty: 4 }]);
    try {
      assert.equal((await setActive(P2.code, false)).status, 200);
      assert.equal((await setStock(P.code, 2)).status, 200);
      assert.equal((await setStock(K.code, 1)).status, 200); // 1 kg left = 2 packs of 0.5 kg
      const r = await reorder('phone=' + ph);
      assert.equal(r.status, 200);
      assert.ok(!r.body.lines.some((l) => l.code === P2.code), 'switched off item skipped');
      assert.equal(r.body.lines.find((l) => l.code === P.code).qty, 2, 'capped at stock left');
      assert.equal(r.body.lines.find((l) => l.code === K.code).qty, 2, 'kg stock converted to packs');
      assert.ok(r.body.skipped.some((s) => /not available/.test(s.reason)));
      assert.equal(r.body.capped.length, 2);
      assert.match(r.body.note, /Not added/);
      assert.match(r.body.note, /Quantity reduced/);
      await setStock(P.code, 0);
      const r2 = await reorder('phone=' + ph);
      assert.ok(!r2.body.lines.some((l) => l.code === P.code), 'sold out skipped');
      assert.ok(r2.body.skipped.some((s) => /sold out/.test(s.reason)));
    } finally {
      await setActive(P2.code, true);
      await setStock(P.code, null);
      await setStock(K.code, null);
    }
  });

  test(label + ': reorder — signed WhatsApp link token identifies the phone; cart stays a normal editable cart', async () => {
    await setup();
    const ph = phone();
    await order(ph, [{ code: P.code, qty: 4 }]);
    const { createStorefrontToken } = await import('../src/storefront/link.js');
    const t = createStorefrontToken('91' + ph);
    const r = await reorder('t=' + encodeURIComponent(t));
    assert.equal(r.status, 200);
    assert.equal(r.body.verified, true);
    assert.equal(r.body.lines[0].qty, 4);
    // reordering creates no order
    const before = (await db.listOrdersForPhone('91' + ph)).length;
    await reorder('phone=' + ph);
    assert.equal((await db.listOrdersForPhone('91' + ph)).length, before);
    // normal checkout with the reordered line plus a new item works (location unknown is fine)
    const ref = await order(ph, [{ code: P.code, qty: 4 }, { code: P2.code, qty: 3 }]);
    assert.ok(ref);
  });

  test(label + ': reorder — web shop and WhatsApp greeting ship the feature', async () => {
    const html = fs.readFileSync(new URL('../public/fresh/index.html', import.meta.url), 'utf8');
    for (const s of ['id="reorderBox"', '/api/storefront/reorder?', 'acr_fresh_phone', 'autoReorderFromLink', 'Reorder last order']) assert.ok(html.includes(s), s);
    const msg = fs.readFileSync(new URL('../src/handlers/message.js', import.meta.url), 'utf8');
    assert.ok(msg.includes("id: 'reorder_last'") && msg.includes('offerReorderGreeting(phone)'));
    const { hasReorderableOrder, buildReorder } = await import('../src/orders/reorder.js');
    assert.equal(await hasReorderableOrder('91' + phone()), false, 'brand-new customer: greeting unchanged');
    const ph = phone();
    await order(ph, [{ code: P.code, qty: 4 }]);
    assert.equal(await hasReorderableOrder('91' + ph), true);
    assert.equal((await buildReorder('91' + ph)).lines.length, 1);
  });
}
