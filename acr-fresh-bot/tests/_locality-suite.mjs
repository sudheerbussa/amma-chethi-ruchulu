// Item 3.1 shared suite: Guntur ETAs, optional locality list, checkout/WhatsApp tagging, admin listing.
import assert from 'node:assert/strict';

export function defineLocalityTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, finalizeOrder } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotId;
  let item;
  async function setup() {
    if (slotId) return;
    const slots = await api('GET', '/api/storefront/slots');
    slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
    const m = await api('GET', '/api/storefront/menu');
    item = m.body.items.find((i) => i.active !== false && !i.out_of_stock);
    assert.ok(slotId && item, 'open slot + menu item available');
  }
  let seq = 0;
  async function place(extra, address = 'Door 1, Test Street, Guntur') {
    await setup();
    seq += 1;
    const n = 40 + seq;
    const r = await api('POST', '/api/storefront/checkout', {
      phone: '97654321' + String(10 + n), customer_name: 'Loc Test', delivery_slot: slotId, address, payment: 'unpaid',
      items: [item.sizes_kg?.length ? { code: item.code, pack_kg: item.sizes_kg[0], qty: 20 } : { code: item.code, qty: 20 }],
      ...extra,
    }, { 'X-Forwarded-For': '10.1.0.' + n });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    return { res: r.body, order: await db.findOrderByRef(r.body.order_ref) };
  }

  test(label + ': Guntur ETAs default to 30 / 45 / 60 min; hub and fees unchanged', async () => {
    const zones = await import('../src/delivery-zones.js');
    const track = await import('../src/delivery-track.js');
    const settings = await import('../src/delivery-settings.js');
    assert.deepEqual([zones.DEFAULT_ETA_MINUTES.z1, zones.DEFAULT_ETA_MINUTES.z2, zones.DEFAULT_ETA_MINUTES.z3], [30, 45, 60]);
    assert.deepEqual(['z1', 'z2', 'z3'].map((z) => track.etaMinutesForZone(z, {})), [30, 45, 60]);
    const d = settings.defaultDeliverySettings();
    assert.deepEqual([d.eta_minutes_z1, d.eta_minutes_z2, d.eta_minutes_z3], [30, 45, 60]);
    assert.deepEqual(zones.DELIVERY_ZONES.map((z) => z.fee_paise), [2500, 3500, 5000]);
    assert.deepEqual(zones.DELIVERY_ZONES.map((z) => z.max_km), [2, 4, null]);
    // Admin-configured ETAs still win over defaults.
    assert.equal(track.etaMinutesForZone('z2', { eta_minutes_z2: 50 }), 50);
    assert.equal(settings.normalizeDeliverySettings({ eta_minutes_z1: 20 }).eta_minutes_z1, 20);
  });

  test(label + ': GET /api/storefront/menu exposes gunturLocalities and band ETAs', async () => {
    const zones = await import('../src/delivery-zones.js');
    const r = await api('GET', '/api/storefront/menu');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.deliveryZones.map((z) => z.eta_minutes), [30, 45, 60]);
    assert.deepEqual(r.body.deliveryZones.map((z) => z.fee_paise), [2500, 3500, 5000]);
    assert.ok(Array.isArray(r.body.gunturLocalities) && r.body.gunturLocalities.length >= 20);
    assert.deepEqual(r.body.gunturLocalities, zones.publicGunturLocalities());
    for (const l of r.body.gunturLocalities) {
      assert.ok(l.name && ['z1', 'z2', 'z3'].includes(l.zone), JSON.stringify(l));
    }
    const names = r.body.gunturLocalities.map((l) => l.name);
    for (const n of ['Brodipet', 'Arundelpet', 'Lakshmipuram', 'Syamala Nagar', 'Gorantla']) assert.ok(names.includes(n), n);
    assert.equal(r.body.servingArea.max_km, 12);
  });

  test(label + ': admin-set ETAs show up on the storefront menu', async () => {
    const before = await db.getDeliverySettings();
    const up = await api('PUT', '/admin/api/delivery-settings', { ...before, eta_minutes_z1: 20, eta_minutes_z2: 35, eta_minutes_z3: 70 }, auth);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const r = await api('GET', '/api/storefront/menu');
    assert.deepEqual(r.body.deliveryZones.map((z) => z.eta_minutes), [20, 35, 70]);
    const back = await api('PUT', '/admin/api/delivery-settings', { ...before, eta_minutes_z1: 30, eta_minutes_z2: 45, eta_minutes_z3: 60 }, auth);
    assert.equal(back.status, 200);
  });

  test(label + ': checkout with a listed locality saves it and suggests its band when no pin/band is given', async () => {
    const { res, order } = await place({ locality: 'brodipet' });
    assert.equal(res.locality, 'Brodipet');
    assert.equal(order.locality, 'Brodipet');
    assert.equal(order.locality_known, true);
    assert.equal(order.delivery_zone, 'z1');
    assert.equal(order.location_review_needed, true, 'still flagged for review: no pin');
    const far = await place({ locality: 'Gorantla' });
    assert.equal(far.order.delivery_zone, 'z3');
    const picked = await place({ locality: 'Gorantla', delivery_zone: 'z2' });
    assert.equal(picked.order.delivery_zone, 'z2', 'customer-picked band wins over the suggestion');
  });

  test(label + ': checkout with an unlisted / custom / Other locality is accepted as typed', async () => {
    const custom = await place({ locality: '  Sri   Nagar Colony ' }, 'Plot 9, Sri Nagar Colony, Guntur');
    assert.equal(custom.order.locality, 'Sri Nagar Colony');
    assert.equal(custom.order.locality_known, false);
    assert.equal(custom.order.delivery_zone, 'z2');
    const other = await place({ locality: 'Other / not listed' }, 'Plot 10, Somewhere Lane, Guntur');
    assert.ok(!other.order.locality, 'Other with no text stores no locality');
    const long = await place({ locality: 'x'.repeat(300) });
    assert.equal(long.order.locality.length, 60);
    const weird = await place({ locality: { a: 1 } });
    assert.equal(weird.res.ok, true);
  });

  test(label + ': checkout with a blank locality still succeeds (never blocks) and may spot one in the address', async () => {
    const blank = await place({}, 'Door 5, Test Street, Guntur');
    assert.ok(!blank.order.locality);
    assert.equal(blank.order.delivery_zone, 'z2');
    const empty = await place({ locality: '' }, 'Door 5, Test Street, Guntur');
    assert.ok(!empty.order.locality);
    const spotted = await place({ locality: '' }, 'Flat 3, Lakshmipuram main road, Guntur');
    assert.equal(spotted.order.locality, 'Lakshmipuram');
    assert.equal(spotted.order.locality_source, 'detected');
  });

  test(label + ': WhatsApp address text with a known locality is tagged; otherwise nothing changes', async () => {
    await setup();
    const full = (await db.listAllDishes()).find((d) => d.code === item.code);
    const line = { code: item.code, name: item.name, qty: 20, unit_price_paise: Number(full.price_paise) || 5000, category: full.category };
    const session = (phone, address) => ({
      state: 'await_delivery', meal: 'fresh', cart: [{ ...line }], address,
      service_date: null, service_label: null, delivery_slot: slotId,
    });
    const wa = async (phone, address) => {
      await finalizeOrder(phone, session(phone, address), 'z2');
      const o = (await db.listOrders(500)).find((x) => x.phone === phone);
      assert.ok(o, 'WhatsApp order created for ' + phone.slice(-4));
      return o;
    };
    const tagged = await wa('919700000501', 'Door 7, Syamalanagar 2nd lane');
    assert.equal(tagged.locality, 'Syamala Nagar');
    assert.equal(tagged.locality_source, 'detected');
    assert.equal(tagged.source, 'whatsapp');
    const upper = await wa('919700000502', 'FLAT 2, BRINDAVAN GARDENS, NEAR TEMPLE');
    assert.equal(upper.locality, 'Brindavan Gardens');
    const inner = await wa('919700000503', 'H.No 4, Inner Ring Road, Guntur');
    assert.equal(inner.locality, 'Inner Ring Road');
    const none = await wa('919700000504', 'House 9, Some Unknown Colony');
    assert.ok(!none.locality);
    assert.equal(none.delivery_zone, 'z2');
  });

  test(label + ': admin order listing returns locality', async () => {
    const r = await api('GET', '/admin/api/orders?limit=500', null, auth);
    assert.equal(r.status, 200);
    const withLoc = r.body.orders.filter((o) => o.locality);
    assert.ok(withLoc.length >= 5, 'orders with locality: ' + withLoc.length);
    const b = withLoc.find((o) => o.locality === 'Brodipet');
    assert.ok(b && b.locality_known === true && b.locality_source === 'selected');
    const c = withLoc.find((o) => o.locality === 'Sri Nagar Colony');
    assert.ok(c && c.locality_known === false);
    assert.ok(r.body.orders.some((o) => !o.locality), 'orders without locality are still listed');
  });

  test(label + ': admin.html and storefront ship the locality UI', async () => {
    const fs = await import('node:fs');
    const admin = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    assert.match(admin, /orderLocalityTagHtml/);
    assert.match(admin, /o\.address, o\.locality/);
    const shop = fs.readFileSync(new URL('../public/fresh/index.html', import.meta.url), 'utf8');
    assert.match(shop, /id="cLocality"/);
    assert.match(shop, /Select locality \(optional\)/);
    assert.match(shop, /Other \/ not listed/);
    assert.match(shop, /locality: chosenLocality\(\)/);
    assert.match(shop, /data\.gunturLocalities/);
  });
}
