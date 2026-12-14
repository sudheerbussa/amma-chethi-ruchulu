// Item 4.5 shared suite: free delivery above a minimum item value (admin switch + amount).
import assert from 'node:assert/strict';

export function defineFreeDeliveryTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotId, P;
  let seq = 0;
  async function setup() {
    if (slotId) return;
    const slots = await api('GET', '/api/storefront/slots');
    slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
    const m = await api('GET', '/api/storefront/menu');
    P = m.body.items.find((i) => i.active !== false && !i.out_of_stock && i.unit !== 'kg' && !i.sizes_kg?.length);
    assert.ok(slotId && P);
  }
  const phone = () => { seq += 1; return '9192' + String(50000000 + seq * 7919 + (label === 'pg' ? 200000 : 0)).slice(-8); };
  const setRule = (enabled, rupees) => api('PUT', '/admin/api/delivery-settings', { free_delivery_enabled: enabled, ...(rupees != null ? { free_delivery_above_rupees: rupees } : {}) }, auth);
  // admin manual order: items priced by the server; returns saved order
  async function manual(qty, extra = {}) {
    await setup();
    const r = await api('POST', '/admin/api/orders', { phone: phone(), customer_name: 'FreeDel Test', delivery_slot: slotId, delivery_zone: 'z1', address: 'Door 2, Free Street, Guntur', items: [{ code: P.code, qty }], notify_ops: false, ...extra }, auth);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return db.findOrderByRef(r.body.order.order_ref);
  }
  async function web(qty, extra = {}) {
    await setup();
    const r = await api('POST', '/api/storefront/checkout', { phone: phone(), customer_name: 'FreeDel Web', delivery_slot: slotId, address: 'Door 3, Free Street, Guntur', payment: 'cod', items: [{ code: P.code, qty }], ...extra }, { 'X-Forwarded-For': '10.45.' + (label === 'pg' ? 1 : 2) + '.' + (seq % 200) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return db.findOrderByRef(r.body.order_ref);
  }
  // qty whose item total is just below / at a rupee threshold
  const qtyFor = (paise) => Math.ceil(paise / P.price_paise);

  test(label + ': settings — default off, auth, validation, edit, menu shows the rule', async () => {
    await setup();
    const g = await api('GET', '/admin/api/delivery-settings', null, auth);
    assert.equal(g.status, 200);
    assert.equal(Boolean(g.body.settings.free_delivery_enabled), false);
    assert.equal((await api('PUT', '/admin/api/delivery-settings', { free_delivery_enabled: true })).status, 401);
    assert.equal((await setRule(true, 0)).status, 400);
    assert.equal((await setRule(true, 200000)).status, 400);
    const on = await setRule(true, 999);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.settings.free_delivery_enabled, true);
    assert.equal(on.body.settings.free_delivery_above_paise, 99900, 'stored in paise');
    const menu = await api('GET', '/api/storefront/menu');
    assert.deepEqual(menu.body.freeDelivery, { enabled: true, above_paise: 99900 });
    // saving the delivery mode must not wipe the free-delivery setting
    await api('PUT', '/admin/api/delivery-settings', { mode: 'distance', flat_rupees: 40, set_default: true }, auth);
    const g2 = await api('GET', '/admin/api/delivery-settings', null, auth);
    assert.equal(g2.body.settings.free_delivery_enabled, true);
    assert.equal(g2.body.settings.free_delivery_above_paise, 99900);
    const edit = await setRule(true, 1500);
    assert.equal(edit.body.settings.free_delivery_above_paise, 150000);
    await setRule(true, 999);
  });

  test(label + ': threshold boundary and every fee band', async () => {
    await setup();
    await setRule(true, 999);
    const price = P.price_paise;
    // find qty with total >= 99900 and qty-1 below it
    const q = qtyFor(99900);
    const atOrAbove = await manual(q);
    assert.ok(atOrAbove.food_paise >= 99900);
    assert.equal(atOrAbove.delivery_fee_paise, 0);
    assert.equal(atOrAbove.free_delivery, true);
    const below = await manual(q - 1);
    if (below.food_paise < 99900) {
      assert.ok(below.delivery_fee_paise > 0, 'below threshold pays the fee');
      assert.equal(below.free_delivery, false);
    }
    // exact boundary via a threshold equal to an achievable total
    await setRule(true, (price * 20) / 100);
    const exact = await manual(20);
    assert.equal(exact.food_paise, price * 20);
    assert.equal(exact.delivery_fee_paise, 0, 'exactly at the threshold is free');
    const justBelow = await manual(19);
    assert.ok(justBelow.delivery_fee_paise > 0, 'just below pays');
    // each km band
    await setRule(true, 999);
    for (const z of ['z1', 'z2', 'z3']) {
      const big = await manual(q, { delivery_zone: z });
      assert.equal(big.delivery_fee_paise, 0, z + ' free');
      const small = await manual(4, { delivery_zone: z });
      assert.ok(small.food_paise < 99900);
      assert.ok(small.delivery_fee_paise > 0, z + ' charged below threshold');
    }
    // web shop agrees
    const w = await web(q);
    assert.equal(w.delivery_fee_paise, 0);
    const w2 = await web(4);
    assert.ok(w2.delivery_fee_paise > 0);
  });

  test(label + ': switch off → normal fees; server ignores a client-sent fee', async () => {
    await setup();
    const q = qtyFor(99900);
    await setRule(false, 999);
    const off = await manual(q);
    assert.ok(off.delivery_fee_paise > 0, 'switch off charges the fee');
    const menu = await api('GET', '/api/storefront/menu');
    assert.equal(menu.body.freeDelivery.enabled, false);
    const wo = await web(q);
    assert.ok(wo.delivery_fee_paise > 0);
    await setRule(true, 999);
    // client tries to force a fee on a qualifying order, and to force free on a small one
    const forced = await manual(q, { delivery_fee_paise: 5000 });
    assert.equal(forced.delivery_fee_paise, 0, 'qualifying order stays free even if a fee is sent');
    const wf = await web(4, { delivery_fee_paise: 0 });
    assert.ok(wf.delivery_fee_paise > 0, 'small web order cannot make itself free');
  });

  test(label + ': free delivery is kept once placed even if the item total later drops; reports handle 0 fee', async () => {
    await setup();
    await setRule(true, 999);
    const q = qtyFor(99900);
    const o = await manual(q, { payment: 'cod' });
    assert.equal(o.delivery_fee_paise, 0);
    const w = await api('POST', '/admin/api/orders/' + o.order_ref + '/final-weights', { lines: [{ index: 0, weighed_qty: 2 }] }, auth);
    assert.equal(w.status, 200, JSON.stringify(w.body));
    const after = await db.findOrderByRef(o.order_ref);
    assert.equal(after.delivery_fee_paise, 0, 'fee stays 0 after final weights drop the total');
    assert.equal(after.free_delivery, true);
    // raising the threshold later does not change placed orders
    await setRule(true, 5000);
    assert.equal((await db.findOrderByRef(o.order_ref)).delivery_fee_paise, 0);
    await setRule(true, 999);
    const day = String(o.service_date || '').slice(0, 10);
    const dc = await api('GET', '/admin/api/reports/daily-close?date=' + day, null, auth);
    assert.equal(dc.status, 200);
    for (const kind of ['gst-sales', 'orders']) {
      const r = await realFetch(base + '/admin/api/exports/' + kind + '?from=' + day + '&to=' + day, { headers: auth });
      const text = await r.text();
      assert.equal(r.status, 200, kind);
      assert.ok(!/NaN|undefined/.test(text), kind + ' has no NaN');
      if (kind === 'gst-sales') {
        const lines = text.split(/\r?\n/);
        const row = lines.find((l) => l.startsWith(o.order_ref));
        assert.ok(row, 'gst row for the free-delivery order');
        const cols = lines[0].split(',');
        assert.equal(row.split(',')[cols.indexOf('delivery_fee_inr')], '0.00');
      }
    }
  });

  test(label + ': UI ships banner, hint and admin controls', async () => {
    const fs = await import('node:fs');
    const shop = fs.readFileSync(new URL('../public/fresh/index.html', import.meta.url), 'utf8');
    for (const s of ['id="freeDelBanner"', 'more for free delivery', 'freeDeliveryHintHtml']) assert.ok(shop.includes(s), s);
    const admin = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    for (const s of ['id="freeDelEnabled"', 'id="freeDelAbove"', 'saveFreeDelBtn']) assert.ok(admin.includes(s), s);
  });
}
