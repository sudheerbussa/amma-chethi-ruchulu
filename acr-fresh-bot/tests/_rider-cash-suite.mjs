// Shared rider-cash suite (Item 2.3), run against the JSON store and PGlite Postgres.
import assert from 'node:assert/strict';

export function defineRiderCashTests(test, label, { db, base, ADMIN_TOKEN, realFetch, issueRiderToken }) {
  const DAY = '2026-11-10';
  const AUTH = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  const rider = { A: { id: 'RIDER-A', name: 'Test Rider A', phone: '9100000001' }, B: { id: 'RIDER-B', name: 'Test Rider B', phone: '9100000002' } };
  const tok = (r) => 'Bearer ' + issueRiderToken(r);
  async function call(method, p, body, headers = AUTH) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let seq = 0;
  const orders = {};
  async function mkCod(tag, due, r, { service_date = DAY, status = 'paid', extra = {} } = {}) {
    const ref = 'RC' + label.slice(0, 2).toUpperCase() + String(++seq).padStart(3, '0');
    await db.createOrder({
      order_ref: ref, phone: '9199993' + String(1000 + seq), meal: 'fresh', service_date, delivery_slot: service_date + 'T09',
      items: [], food_paise: due, delivery_fee_paise: 0, total_paise: due, address: 'Unit test address, Guntur',
      status: 'pending_payment', source: 'web', meta: {},
    });
    await db.updateOrderStatus(ref, status, { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: due, prepaid_paise: 0, rider_id: r.id, rider_name: r.name, rider_phone: r.phone, ...extra });
    orders[tag] = ref;
    return ref;
  }
  const confirm = (ref, r, body) => call('POST', '/rider/api/jobs/' + ref + '/confirm-cash', body || {}, { Authorization: tok(r) });
  const getO = async (ref) => { const o = await db.findOrderByRef(ref); return { ...(o.meta || {}), ...o }; };

  test(label + ': exact cash confirmation is not a mismatch', async () => {
    await db.upsertRider({ ...rider.A, active: true });
    await db.upsertRider({ ...rider.B, active: true });
    const ref = await mkCod('exact', 30000, rider.A);
    const r = await confirm(ref, rider.A);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.mismatch, r.body.expected_paise, r.body.collected_paise, r.body.diff_paise], [false, 30000, 30000, 0]);
    const o = await getO(ref);
    assert.deepEqual([o.cash_mismatch, o.cash_expected_paise, o.cash_diff_paise, o.cod_collected_paise], [false, 30000, 0, 30000]);
    const pays = await db.listPaymentsForOrder(ref);
    assert.equal(pays.length, 1);
    assert.equal(pays[0].amount_paise, 30000);
    assert.equal(pays[0].notes, null);
  });

  test(label + ': short and over cash are flagged, never blocked, and noted on the payment', async () => {
    const shortRef = await mkCod('short', 50000, rider.A);
    const s = await confirm(shortRef, rider.A, { amount_rupees: 450 });
    assert.equal(s.status, 200);
    assert.deepEqual([s.body.mismatch, s.body.expected_paise, s.body.collected_paise, s.body.diff_paise], [true, 50000, 45000, -5000]);
    const so = await getO(shortRef);
    assert.deepEqual([so.cash_mismatch, so.cash_expected_paise, so.cash_diff_paise], [true, 50000, -5000]);
    const sp = (await db.listPaymentsForOrder(shortRef))[0];
    assert.equal(sp.amount_paise, 45000);
    assert.match(sp.notes, /Cash mismatch/);
    assert.match(sp.notes, /short/);

    const overRef = await mkCod('over', 20000, rider.A);
    const o = await confirm(overRef, rider.A, { amount_paise: 22500, note: 'customer rounded up' });
    assert.equal(o.status, 200);
    assert.deepEqual([o.body.mismatch, o.body.diff_paise], [true, 2500]);
    const oo = await getO(overRef);
    assert.equal(oo.cash_mismatch, true);
    assert.equal(oo.cash_rider_note, 'customer rounded up');
    const op = (await db.listPaymentsForOrder(overRef))[0];
    assert.match(op.notes, /over/);
    assert.match(op.notes, /customer rounded up/);

    const zeroRef = await mkCod('zero', 10000, rider.A, { status: 'preparing' });
    assert.equal((await confirm(zeroRef, rider.A, { amount_paise: 0 })).body.diff_paise, -10000, 'zero cash is flagged, not rejected');
    await db.updateOrderStatus(zeroRef, 'cancelled', {});
    orders.zero = null;
  });

  test(label + ': a second confirmation keeps the first and does not duplicate the ledger row', async () => {
    const r = await confirm(orders.short, rider.A, { amount_paise: 50000 });
    assert.equal(r.status, 200);
    assert.equal(r.body.already, true);
    assert.equal(r.body.mismatch, true);
    assert.equal(r.body.collected_paise, 45000);
    assert.equal((await db.listPaymentsForOrder(orders.short)).length, 1);
    assert.equal((await getO(orders.short)).cod_collected_paise, 45000);
  });

  test(label + ': daily summary aggregates expected, confirmed, mismatches, handed over and pending', async () => {
    await mkCod('open', 10000, rider.A); // not confirmed yet
    const bRef = await mkCod('b1', 12000, rider.B);
    assert.equal((await confirm(bRef, rider.B)).status, 200);
    await mkCod('otherDay', 99000, rider.A, { service_date: '2026-11-11' });
    const r = await call('GET', '/admin/api/riders/settlements?date=' + DAY);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.date, DAY);
    const a = r.body.summary.find((x) => x.rider_id === 'RIDER-A');
    const b = r.body.summary.find((x) => x.rider_id === 'RIDER-B');
    // A: exact 30000 + short 50000(45000) + over 20000(22500) + cancelled zero ignored + open 10000
    assert.deepEqual([a.cod_orders, a.expected_paise, a.confirmed_paise, a.awaiting_confirm_paise], [4, 110000, 97500, 10000]);
    assert.deepEqual([a.mismatch_count, a.mismatch_paise], [2, -2500]);
    assert.deepEqual(a.mismatch_orders.map((m) => m.order_ref).sort(), [orders.over, orders.short].sort());
    assert.deepEqual([a.handed_over_paise, a.pending_paise], [0, 97500]);
    assert.deepEqual([b.cod_orders, b.expected_paise, b.confirmed_paise, b.mismatch_count, b.pending_paise], [1, 12000, 12000, 0, 12000]);
    assert.equal(a.rider_name, 'Test Rider A');
    assert.equal(r.body.totals.expected_paise, 122000);
    assert.equal(r.body.totals.confirmed_paise, 109500);
    assert.equal(r.body.totals.mismatch_count, 2);
    const other = await call('GET', '/admin/api/riders/settlements?date=2026-11-11');
    assert.equal(other.body.summary.find((x) => x.rider_id === 'RIDER-A').expected_paise, 99000);
    assert.equal(other.body.summary.find((x) => x.rider_id === 'RIDER-B'), undefined);
    const dflt = await call('GET', '/admin/api/riders/settlements');
    assert.equal(dflt.status, 200);
    assert.match(dflt.body.date, /^\d{4}-\d{2}-\d{2}$/);
  });

  test(label + ': recording a partial then full handover reduces pending cleanly', async () => {
    const p1 = await call('POST', '/admin/api/riders/settlements', { rider_id: 'RIDER-A', date: DAY, handed_over_paise: 50000, notes: 'first part' });
    assert.equal(p1.status, 200, JSON.stringify(p1.body));
    assert.equal(p1.body.settlement.handed_over_paise, 50000);
    assert.equal(p1.body.settlement.confirmed_paise, 97500);
    assert.equal(p1.body.settlement.expected_paise, 110000);
    assert.equal(p1.body.settlement.diff_paise, -47500);
    assert.equal(p1.body.settlement.notes, 'first part');
    assert.ok(p1.body.settlement.order_refs.includes(orders.short));
    let a = p1.body.summary.find((x) => x.rider_id === 'RIDER-A');
    assert.deepEqual([a.handed_over_paise, a.pending_paise], [50000, 47500]);
    const p2 = await call('POST', '/admin/api/riders/settlements', { rider_id: 'RIDER-A', date: DAY, handed_over_paise: 47500 });
    assert.equal(p2.body.settlement.diff_paise, 0);
    a = p2.body.summary.find((x) => x.rider_id === 'RIDER-A');
    assert.deepEqual([a.handed_over_paise, a.pending_paise, a.settlements], [97500, 0, 2]);
    const get = await call('GET', '/admin/api/riders/settlements?date=' + DAY);
    assert.equal(get.body.settlements.length, 2);
    assert.ok(get.body.recent.length >= 2);
    assert.equal(get.body.totals.pending_paise, 12000); // only rider B left
    assert.equal((await db.listRiderSettlements({ date: DAY, rider_id: 'RIDER-A' })).length, 2);
  });

  test(label + ': handover validation (negative, fractional, unknown rider, bad date)', async () => {
    const post = (b) => call('POST', '/admin/api/riders/settlements', b);
    assert.equal((await post({ rider_id: 'RIDER-B', date: DAY, handed_over_paise: -1 })).status, 400);
    assert.equal((await post({ rider_id: 'RIDER-B', date: DAY, handed_over_paise: 10.5 })).status, 400);
    assert.equal((await post({ rider_id: 'RIDER-B', date: DAY, handed_over_paise: 'abc' })).status, 400);
    assert.equal((await post({ rider_id: 'RIDER-B', date: DAY })).status, 400);
    assert.equal((await post({ rider_id: 'RIDER-B', date: '2026-13-45', handed_over_paise: 100 })).status, 400);
    assert.equal((await post({ date: DAY, handed_over_paise: 100 })).status, 400);
    assert.equal((await post({ rider_id: 'NOPE', date: DAY, handed_over_paise: 100 })).status, 404);
    assert.equal((await call('GET', '/admin/api/riders/settlements?date=nope')).status, 400);
    const zero = await post({ rider_id: 'RIDER-B', date: DAY, handed_over_paise: 0, notes: 'nothing yet' });
    assert.equal(zero.status, 200);
    assert.equal(zero.body.settlement.handed_over_paise, 0);
    const b = zero.body.summary.find((x) => x.rider_id === 'RIDER-B');
    assert.equal(b.pending_paise, 12000);
    const over = await post({ rider_id: 'RIDER-B', date: DAY, handed_over_paise: 13000 });
    assert.equal(over.body.settlement.diff_paise, 1000);
    assert.equal(over.body.summary.find((x) => x.rider_id === 'RIDER-B').pending_paise, -1000);
  });

  test(label + ': settlement endpoints need admin auth (401 without token, 401 for ?token=)', async () => {
    assert.equal((await call('GET', '/admin/api/riders/settlements?date=' + DAY, null, {})).status, 401);
    assert.equal((await call('GET', '/admin/api/riders/settlements?date=' + DAY + '&token=' + ADMIN_TOKEN, null, {})).status, 401);
    assert.equal((await call('POST', '/admin/api/riders/settlements', { rider_id: 'RIDER-A', date: DAY, handed_over_paise: 1 }, {})).status, 401);
    assert.equal((await call('GET', '/admin/api/riders/settlements?date=' + DAY, null, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await call('GET', '/admin/api/riders/settlements?date=' + DAY, null, { Authorization: tok(rider.A) })).status, 401, 'rider token is not an admin token');
  });
}
