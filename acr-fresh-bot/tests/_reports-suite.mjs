// Shared Item 2.4 suite: dish cost + margins, daily close, customer ledger, CSV / GST exports (JSON + PGlite).
import assert from 'node:assert/strict';

function parseCsv(text) {
  const s = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r') { /* skip */ }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return { head, rows: body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))) };
}

export function defineReportsTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, setCreated, adminMarkPaid, issueRiderToken, istDateOf } = ctx;
  const AUTH = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  const TODAY = istDateOf(new Date());
  const OLD = '2026-09-15';
  const P1 = '919876500001';
  const rider = { id: 'RIDER-R24', name: 'Report Rider', phone: '9100000024' };
  const R = {};
  async function call(method, p, body, headers = AUTH) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, body: json || {}, text, headers: res.headers };
  }
  async function mk(tag, { items, fee = 0, status = 'pending_payment', extra = {}, phone = P1, name = 'Test Customer', service_date = TODAY }) {
    const ref = 'R24' + label.slice(0, 1).toUpperCase() + tag;
    const sales = items.reduce((s, i) => s + i.unit_price_paise * i.qty, 0);
    await db.createOrder({
      order_ref: ref, phone, customer_name: name, meal: 'fresh', service_date, delivery_slot: service_date + 'T09',
      items, food_paise: sales, delivery_fee_paise: fee, total_paise: sales + fee, address: 'Unit test address, Guntur',
      status: 'pending_payment', source: 'web', meta: {},
    });
    if (status !== 'pending_payment' || Object.keys(extra).length) await db.updateOrderStatus(ref, status, extra);
    R[tag] = ref;
    return ref;
  }
  const TK = (qty) => ({ code: 'TK1-500', base_code: 'TK1', name: 'Test Tomato (500 g)', base_name: 'Test Tomato', qty, unit_price_paise: 2000, pack_kg: 0.5 });
  const TP = (qty) => ({ code: 'TP1', name: 'Test Bunch', qty, unit_price_paise: 2000 });

  test(label + ': dish purchase cost is validated, persisted and cleared via the admin API', async () => {
    for (const [code, name, price] of [['TK1', 'Test Tomato', 4000], ['TP1', 'Test Bunch', 2000], ['TU1', 'Uncosted Item', 5000], ['TL1', 'Legacy Item', 1000]]) {
      await db.upsertDish({ code, name, category: 'vegetables', meal: 'fresh', price_paise: price, active: true, max_portions: 100 });
    }
    assert.equal((await call('PUT', '/admin/api/dishes/TK1/cost', { cost_rupees: 25 })).body.dish.cost_paise, 2500);
    assert.equal((await call('PUT', '/admin/api/dishes/TP1/cost', { cost_paise: 1200 })).body.dish.cost_paise, 1200);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', { cost_paise: -1 })).status, 400);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', { cost_paise: 12.5 })).status, 400);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', { cost_paise: 'abc' })).status, 400);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', {})).status, 400);
    assert.equal((await call('PUT', '/admin/api/dishes/NOPE9/cost', { cost_paise: 100 })).status, 404);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', { cost_paise: 900 })).body.dish.cost_paise, 900);
    assert.equal((await call('PUT', '/admin/api/dishes/TU1/cost', { cost_paise: null })).body.dish.cost_paise, null);
    assert.equal((await db.getDish('TK1')).cost_paise, 2500);
    assert.equal((await db.getDish('TU1')).cost_paise, null);
    // a normal dish save (price edit) keeps the cost
    const put = await call('PUT', '/admin/api/dishes/TK1', { price_rupees: 40 });
    assert.equal(put.status, 200);
    assert.equal((await db.getDish('TK1')).cost_paise, 2500);
    assert.equal((await call('PUT', '/admin/api/dishes/TK1', { cost_paise: -5 })).status, 400);
  });

  test(label + ': new orders snapshot item cost; later cost edits do not rewrite past margins; old orders fall back', async () => {
    await mk('O1', { items: [TK(2), TP(3), { code: 'TU1', name: 'Uncosted Item', qty: 1, unit_price_paise: 5000 }], fee: 2000, status: 'delivered',
      extra: { paid_via: 'razorpay', payment_method: 'online', razorpay_payment_id: 'pay_R24' + label, paid_at: new Date().toISOString(), paid_amount_paise: 17000 } });
    await db.recordPayment({ order_ref: R.O1, phone: P1, amount_paise: 17000, method: 'razorpay', source: 'razorpay_verify', reference: 'pay_R24' + label, razorpay_order_id: 'order_R24' + label });
    const o1 = await db.findOrderByRef(R.O1);
    assert.deepEqual(o1.items.map((i) => i.cost_paise ?? null), [1250, 1200, null]);
    // TL1 has no cost when ordered (simulates an order placed before costs existed)
    await mk('O2', { items: [{ code: 'TL1', name: 'Legacy Item', qty: 4, unit_price_paise: 1000 }], status: 'paid',
      extra: { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 4000, prepaid_paise: 0, rider_id: rider.id, rider_name: rider.name, rider_phone: rider.phone } });
    assert.equal((await db.findOrderByRef(R.O2)).items[0].cost_paise ?? null, null);
    await call('PUT', '/admin/api/dishes/TL1/cost', { cost_paise: 600 });
    await call('PUT', '/admin/api/dishes/TK1/cost', { cost_paise: 3000 });
    await mk('O1b', { items: [TK(1)], fee: 0 });
    assert.equal((await db.findOrderByRef(R.O1b)).items[0].cost_paise, 1500, 'new order uses the new cost');
    const m = await call('GET', '/admin/api/reports/margins?from=' + TODAY + '&to=' + TODAY);
    assert.equal(m.status, 200);
    // O1: sales 15000, costed 10000, cost 2500+3600; O2 fallback: sales 4000, cost 2400
    assert.equal(m.body.produce_sales_paise, 19000);
    assert.equal(m.body.costed_sales_paise, 14000);
    assert.equal(m.body.cost_paise, 8500);
    assert.equal(m.body.gross_margin_paise, 5500);
    assert.equal(m.body.gross_margin_pct, 39.3);
    assert.deepEqual([m.body.costed_items, m.body.uncosted_items, m.body.snapshot_items, m.body.fallback_items], [3, 1, 2, 1]);
    const tk = m.body.items.find((i) => i.code === 'TK1');
    assert.deepEqual([tk.qty, tk.kg, tk.sales_paise, tk.cost_paise, tk.margin_paise, tk.margin_pct], [2, 1, 4000, 2500, 1500, 37.5]);
    const tu = m.body.items.find((i) => i.code === 'TU1');
    assert.deepEqual([tu.cost_paise, tu.margin_paise, tu.coverage], [null, null, 'none']);
    assert.equal(m.body.items.find((i) => i.code === 'TL1').cost_paise, 2400);
    assert.equal((await call('GET', '/admin/api/reports/margins?from=2026-02-30')).status, 400);
    assert.equal((await call('GET', '/admin/api/reports/margins?from=2020-01-01&to=2026-01-01')).status, 400, 'range too long');
    const swapped = await call('GET', '/admin/api/reports/margins?from=' + TODAY + '&to=2026-09-01');
    assert.equal(swapped.status, 200);
    assert.equal(swapped.body.from, '2026-09-01');
    const dflt = await call('GET', '/admin/api/reports/margins');
    assert.equal(dflt.body.from, TODAY);
  });

  test(label + ': daily close reconciles sales, payments by mode, rider cash, refunds, net collected and cash in hand', async () => {
    // O3: paid online then cancelled -> pending refund
    await mk('O3', { items: [TP(3)], fee: 0, status: 'cancelled', extra: { paid_via: 'razorpay', razorpay_payment_id: 'pay_O3' + label, paid_at: new Date().toISOString(), paid_amount_paise: 6000 } });
    await db.createRefund({ order_ref: R.O3, phone: P1, amount_paise: 6000, reason: 'Order cancelled after payment', source_key: 'cancel' });
    // O4: awaiting payment, nasty name for CSV checks
    await mk('O4', { items: [TP(1)], fee: 500, phone: '919876500004', name: '=HYPERLINK("http://x","y")' });
    // O6: open COD, admin Mark Paid in cash
    await mk('O6', { items: [TP(1)], fee: 1000, status: 'paid', phone: '919876500006', name: 'Rao, "Ravi"', extra: { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 3000, prepaid_paise: 0 } });
    const mp = await adminMarkPaid(R.O6, { notify: false, by: 'test' });
    assert.equal(mp.ok, true, JSON.stringify(mp));
    // O2: rider confirms 35 instead of 40 (mismatch) and hands over 30
    await db.upsertRider({ ...rider, active: true });
    const rc = await call('POST', '/rider/api/jobs/' + R.O2 + '/confirm-cash', { amount_paise: 3500 }, { Authorization: 'Bearer ' + issueRiderToken(rider) });
    assert.equal(rc.status, 200);
    assert.equal(rc.body.mismatch, true);
    assert.equal((await call('POST', '/admin/api/riders/settlements', { rider_id: rider.id, date: TODAY, handed_over_paise: 3000, notes: 'short, =rest tomorrow' })).status, 200);
    // refunds on O1 completed today: cash 10, UPI 5, wallet 7
    for (const [amt, method, key] of [[1000, 'cash', 'r1'], [500, 'upi', 'r2'], [700, 'wallet', 'r3']]) {
      const r = await db.createRefund({ order_ref: R.O1, phone: P1, amount_paise: amt, reason: 'short supply', source_key: key });
      await db.updateRefund(r.refund.id, { status: 'completed', method, reference: 'REF-' + key, completed_by: 'test', completed_at: new Date().toISOString() }, { expectStatus: 'pending' });
    }
    // an old order on another day must not leak into today
    await mk('O5', { items: [TP(1)], fee: 0, status: 'delivered', extra: { paid_via: 'razorpay', razorpay_payment_id: 'pay_O5' + label, paid_at: '2026-09-15T06:00:00Z', paid_amount_paise: 2000 }, service_date: OLD });
    await setCreated(R.O5, '2026-09-15T06:00:00Z');

    const d = await call('GET', '/admin/api/reports/daily-close?date=' + TODAY);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const b = d.body;
    assert.deepEqual(b.orders, { total: 6, delivered: 1, cancelled: 1, active: 2, awaiting_payment: 2 });
    assert.deepEqual(b.sales, { produce_paise: 21000, delivery_fees_paise: 3000, wallet_used_paise: 0, total_order_value_paise: 24000 });
    assert.deepEqual(b.payments.by_mode_paise, { razorpay: 17000, upi: 0, cash: 6500, wallet: 0, other: 0 });
    assert.equal(b.payments.admin_cash_mark_paid_paise, 3000);
    assert.equal(b.payments.rider_cash_ledger_paise, 3500);
    assert.deepEqual([b.payments.prepaid_settled_paise, b.payments.cod_collected_paise, b.payments.cod_pending_paise], [23000, 6500, 0]);
    assert.deepEqual([b.rider_cash.expected_paise, b.rider_cash.confirmed_paise, b.rider_cash.mismatch_count, b.rider_cash.mismatch_diff_paise, b.rider_cash.handed_over_paise, b.rider_cash.pending_paise], [4000, 3500, 1, -500, 3000, 500]);
    assert.deepEqual([b.refunds.pending_today_count, b.refunds.pending_today_paise, b.refunds.refunded_cash_paise, b.refunds.refunded_upi_paise, b.refunds.wallet_credited_paise], [1, 6000, 1000, 500, 700]);
    assert.equal(b.net_collected_paise, 23000 + 6500 - 1500);
    assert.equal(b.net_cash_in_hand_paise, 3000 + 3000 - 1000);
    // margins now include O6 (TP1 x1 snapshot 1200)
    assert.deepEqual([b.margins.produce_sales_paise, b.margins.cost_paise, b.margins.gross_margin_paise], [21000, 9700, 6300]);
    assert.match(b.summary_text, /Daily close/);
    assert.match(b.summary_text, /Net cash in hand/);
    const old = await call('GET', '/admin/api/reports/daily-close?date=' + OLD);
    assert.equal(old.body.orders.total, 1);
    assert.equal(old.body.payments.prepaid_settled_paise, 2000);
    assert.equal(old.body.refunds.refunded_cash_paise, 0);
    assert.equal((await call('GET', '/admin/api/reports/daily-close?date=13-12-2026')).status, 400);
    assert.equal((await call('GET', '/admin/api/reports/daily-close')).body.date, TODAY);
  });

  test(label + ': customer ledger aggregates orders, payments, refunds and wallet for a normalised phone', async () => {
    const l = await call('GET', '/admin/api/customers/9876500001/ledger');
    assert.equal(l.status, 200, JSON.stringify(l.body));
    assert.equal(l.body.phone, P1);
    // O1 delivered paid 170, O1b awaiting, O2 COD collected 35, O3 cancelled (paid 60), O5 old delivered 20
    assert.equal(l.body.totals.total_orders, 5);
    assert.equal(l.body.totals.delivered_orders, 2);
    assert.equal(l.body.totals.cancelled_orders, 1);
    assert.equal(l.body.totals.total_billed_paise, 17000 + 4000 + 2000);
    assert.equal(l.body.totals.total_paid_paise, 17000 + 3500 + 6000 + 2000);
    assert.equal(l.body.totals.unpaid_cod_paise, 0);
    assert.equal(l.body.totals.unpaid_orders_paise, 2000);
    assert.equal(l.body.totals.pending_refunds_paise, 6000);
    assert.equal(l.body.totals.completed_refunds_paise, 2200);
    assert.equal(l.body.wallet.configured, false);
    assert.equal(l.body.totals.wallet_balance_paise, 0);
    const o2 = l.body.orders.find((o) => o.order_ref === R.O2);
    assert.deepEqual([o2.payment_method, o2.payment_status, o2.paid_paise, o2.cash_mismatch], ['cod', 'cod_collected', 3500, true]);
    assert.equal(l.body.orders.find((o) => o.order_ref === R.O3).payment_status, 'cancelled');
    assert.equal(l.body.orders.find((o) => o.order_ref === R.O1b).payment_status, 'unpaid');
    assert.equal(l.body.payments.length, 2);
    assert.equal(l.body.refunds.length, 4);
    assert.equal((await call('GET', '/admin/api/customers/919876500001/ledger')).body.totals.total_orders, 5, '91-prefixed phone works too');
    assert.equal((await call('GET', '/admin/api/customers/9000000999/ledger')).status, 404);
    assert.equal((await call('GET', '/admin/api/customers/abc/ledger')).status, 400);
  });

  test(label + ': CSV exports — headers, values, date filtering, RFC 4180 escaping, formula-injection guard', async () => {
    const q = '?from=' + TODAY + '&to=' + TODAY;
    const ord = await call('GET', '/admin/api/exports/orders' + q);
    assert.equal(ord.status, 200);
    assert.match(ord.headers.get('content-type'), /^text\/csv; charset=utf-8/);
    assert.equal(ord.headers.get('content-disposition'), 'attachment; filename="acr-fresh-orders-' + TODAY + '-to-' + TODAY + '.csv"');
    const oc = parseCsv(ord.text);
    assert.deepEqual(oc.head.slice(0, 17), ['order_ref', 'delivery_date', 'created_at_ist', 'customer_name', 'customer_phone', 'status', 'payment_method', 'payment_status', 'produce_subtotal_inr', 'delivery_fee_inr', 'wallet_used_inr', 'total_inr', 'cod_due_inr', 'cod_collected_inr', 'cash_mismatch', 'cost_inr', 'margin_inr']);
    assert.equal(oc.rows.length, 6);
    const r1 = oc.rows.find((r) => r.order_ref === R.O1);
    assert.deepEqual([r1.produce_subtotal_inr, r1.delivery_fee_inr, r1.total_inr, r1.cost_inr, r1.margin_inr, r1.payment_status, r1.costed_lines, r1.uncosted_lines], ['150.00', '20.00', '170.00', '61.00', '39.00', 'paid', '2', '1']);
    assert.match(r1.created_at_ist, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    const r2 = oc.rows.find((r) => r.order_ref === R.O2);
    assert.deepEqual([r2.cash_mismatch, r2.cod_collected_inr, r2.payment_method, r2.cost_inr], ['yes', '35.00', 'cod', '24.00']);
    const r4 = oc.rows.find((r) => r.order_ref === R.O4);
    assert.equal(r4.customer_name, "'=HYPERLINK(\"http://x\",\"y\")", 'formula neutralised');
    assert.ok(ord.text.includes('"\'=HYPERLINK(""http://x"",""y"")"'), 'quotes doubled inside a quoted cell');
    assert.equal(oc.rows.find((r) => r.order_ref === R.O6).customer_name, 'Rao, "Ravi"');
    assert.ok(!oc.rows.some((r) => r.order_ref === R.O5), 'other days excluded');
    const oldCsv = parseCsv((await call('GET', '/admin/api/exports/orders?from=' + OLD + '&to=' + OLD)).text);
    assert.deepEqual(oldCsv.rows.map((r) => r.order_ref), [R.O5]);

    const gst = parseCsv((await call('GET', '/admin/api/exports/gst-sales' + q)).text);
    assert.deepEqual(gst.head, ['invoice_no', 'invoice_date_ist', 'customer_name', 'customer_phone', 'place_of_supply', 'item_summary', 'exempt_produce_inr', 'delivery_fee_inr', 'delivery_taxable_inr', 'delivery_gst_pct', 'cgst_inr', 'sgst_inr', 'total_invoice_inr', 'payment_status', 'payment_mode', 'weight_credit_note_inr']);
    assert.deepEqual(gst.rows.map((r) => r.invoice_no).sort(), [R.O1, R.O2, R.O6].sort(), 'only confirmed orders are invoices');
    const g1 = gst.rows.find((r) => r.invoice_no === R.O1);
    assert.deepEqual([g1.place_of_supply, g1.exempt_produce_inr, g1.delivery_fee_inr, g1.delivery_gst_pct, g1.cgst_inr, g1.sgst_inr, g1.total_invoice_inr], ['Andhra Pradesh (37) - Guntur', '150.00', '20.00', '0', '0.00', '0.00', '170.00']);
    assert.equal(g1.item_summary, '2x Test Tomato (500 g); 3x Test Bunch; 1x Uncosted Item');
    process.env.DELIVERY_GST_PCT = '18';
    try {
      const g18 = parseCsv((await call('GET', '/admin/api/exports/gst-sales' + q)).text).rows.find((r) => r.invoice_no === R.O1);
      assert.deepEqual([g18.delivery_gst_pct, g18.cgst_inr, g18.sgst_inr, g18.delivery_taxable_inr, g18.total_invoice_inr], ['18', '1.52', '1.53', '16.95', '170.00']);
    } finally {
      delete process.env.DELIVERY_GST_PCT;
    }

    const pay = parseCsv((await call('GET', '/admin/api/exports/payments' + q)).text);
    assert.deepEqual(pay.head.slice(0, 4), ['payment_id', 'created_at_ist', 'order_ref', 'customer_phone']);
    assert.equal(pay.rows.length, 3);
    const rp = pay.rows.find((r) => r.order_ref === R.O2);
    assert.deepEqual([rp.mode, rp.amount_inr], ['cash', '35.00']);
    assert.match(rp.notes, /Cash mismatch/);
    assert.equal(parseCsv((await call('GET', '/admin/api/exports/payments?from=' + OLD + '&to=' + OLD)).text).rows.length, 0);

    const ref = parseCsv((await call('GET', '/admin/api/exports/refunds' + q)).text);
    assert.equal(ref.rows.length, 4);
    assert.deepEqual(ref.rows.filter((r) => r.status === 'completed').map((r) => r.method + ':' + r.amount_inr).sort(), ['cash:10.00', 'upi:5.00', 'wallet:7.00']);

    const st = parseCsv((await call('GET', '/admin/api/exports/settlements' + q)).text);
    assert.deepEqual(st.head, ['settlement_id', 'date', 'rider_name', 'rider_phone', 'expected_inr', 'confirmed_inr', 'handed_over_inr', 'diff_inr', 'notes', 'recorded_at_ist']);
    assert.equal(st.rows.length, 1);
    assert.deepEqual([st.rows[0].rider_name, st.rows[0].expected_inr, st.rows[0].confirmed_inr, st.rows[0].handed_over_inr, st.rows[0].diff_inr, st.rows[0].notes], ['Report Rider', '40.00', '35.00', '30.00', '-5.00', 'short, =rest tomorrow']);
    assert.ok(st.text === undefined || true);

    assert.equal((await call('GET', '/admin/api/exports/bogus' + q)).status, 404);
    assert.equal((await call('GET', '/admin/api/exports/orders?from=2026-1-1')).status, 400);
    assert.equal((await call('GET', '/admin/api/exports/orders?from=2024-01-01&to=2026-01-01')).status, 400);
  });

  test(label + ': every new endpoint needs the admin Bearer token (401 without it and for ?token=)', async () => {
    const paths = ['/admin/api/reports/margins', '/admin/api/reports/daily-close', '/admin/api/customers/9876500001/ledger',
      '/admin/api/exports/orders', '/admin/api/exports/gst-sales', '/admin/api/exports/payments', '/admin/api/exports/refunds', '/admin/api/exports/settlements'];
    for (const p of paths) {
      assert.equal((await call('GET', p, null, {})).status, 401, p);
      assert.equal((await call('GET', p + (p.includes('?') ? '&' : '?') + 'token=' + ADMIN_TOKEN, null, {})).status, 401, p + ' ?token=');
      assert.equal((await call('GET', p, null, { Authorization: 'Bearer nope' })).status, 401, p + ' bad bearer');
    }
    assert.equal((await call('PUT', '/admin/api/dishes/TK1/cost', { cost_paise: 1 }, {})).status, 401);
  });
}
