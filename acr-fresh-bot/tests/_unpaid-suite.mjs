// Item 4.3 shared suite: unpaid online orders list + manual payment reminder.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function defineUnpaidTests(test, label, ctx) {
  const { db, base, ADMIN_TOKEN, realFetch, applyOrderStatus, adminMarkPaid } = ctx;
  const auth = { Authorization: 'Bearer ' + ADMIN_TOKEN };
  async function api(method, p, body, headers = {}) {
    const res = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  let slotId, item;
  let seq = 0;
  async function setup() {
    if (slotId) return;
    const slots = await api('GET', '/api/storefront/slots');
    slotId = (slots.body.slots || slots.body.days?.flatMap((d) => d.slots) || [])[0]?.id;
    const m = await api('GET', '/api/storefront/menu');
    item = m.body.items.find((i) => i.active !== false && !i.out_of_stock);
    assert.ok(slotId && item);
  }
  const phone = () => { seq += 1; return '9193' + String(40000000 + seq * 7919 + (label === 'pg' ? 300000 : 0)).slice(-8); };
  async function order(ph, payment) {
    await setup();
    const r = await api('POST', '/api/storefront/checkout', {
      phone: ph, customer_name: 'Unpaid Test', delivery_slot: slotId, address: 'Door 7, Unpaid Street, Guntur', payment,
      items: [item.sizes_kg?.length ? { code: item.code, pack_kg: item.sizes_kg[0], qty: 20 } : { code: item.code, qty: 20 }],
    }, { 'X-Forwarded-For': '10.43.' + (label === 'pg' ? 1 : 2) + '.' + (seq % 200) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.order_ref;
  }
  const inbound = (ph, id) => db.logWaMessage({ phone: ph, direction: 'in', kind: 'text', body: 'hi', wa_message_id: id });
  const list = () => api('GET', '/admin/api/unpaid-orders', null, auth);
  const row = async (ref) => (await list()).body.orders.find((o) => o.order_ref === ref);

  test(label + ': unpaid list — auth, only unpaid non-COD, masked phone, fields', async () => {
    assert.equal((await api('GET', '/admin/api/unpaid-orders')).status, 401);
    assert.equal((await realFetch(base + '/admin/api/unpaid-orders?token=' + ADMIN_TOKEN)).status, 401);
    const pOnline = phone(), pCod = phone(), pPaid = phone(), pCancel = phone();
    const online = await order(pOnline, 'unpaid');
    const cod = await order(pCod, 'cod');
    const paid = await order(pPaid, 'unpaid');
    await adminMarkPaid(paid, { method: 'upi', amount_paise: (await db.findOrderByRef(paid)).total_paise, reference: 'UTR-U1', notify: false, by: 'test' });
    const cancelled = await order(pCancel, 'unpaid');
    await applyOrderStatus(cancelled, 'cancelled', { notifyCustomer: false, notifyOps: false });
    const r = await list();
    assert.equal(r.status, 200);
    const refs = r.body.orders.map((o) => o.order_ref);
    assert.ok(refs.includes(online));
    for (const x of [cod, paid, cancelled]) assert.ok(!refs.includes(x), x + ' must not be listed');
    const o = await row(online);
    assert.equal(o.customer_name, 'Unpaid Test');
    assert.match(o.phone_masked, /•/);
    assert.ok(!JSON.stringify(r.body).includes(pOnline), 'full phone never returned');
    assert.ok(o.total_paise > 0 && o.age_label && o.service_date);
    assert.equal(o.reminder_count, 0);
    assert.equal(o.reminder_sent_at, null);
    assert.equal(o.can_remind, false, 'no inbound message yet → outside window');
    assert.match(o.blocked_reason, /24h window/);
    assert.match(o.pay_url || '', /\/pay\//);
  });

  test(label + ': reminder — confirm required, window rules, records time and count, mocked send only', async () => {
    const { sendPaymentReminder } = await import('../src/orders/payment-reminders.js');
    const ph = phone();
    const ref = await order(ph, 'unpaid');
    // route: confirmation required
    assert.equal((await api('POST', '/admin/api/orders/' + ref + '/payment-reminder', {}, auth)).status, 400);
    assert.equal((await api('POST', '/admin/api/orders/' + ref + '/payment-reminder', { confirm: true })).status, 401);
    // outside window (never messaged): route refuses, nothing recorded
    const out = await api('POST', '/admin/api/orders/' + ref + '/payment-reminder', { confirm: true }, auth);
    assert.equal(out.status, 409);
    assert.equal(out.body.outside_window, true);
    assert.ok(!(await db.findOrderByRef(ref)).reminder_sent_at);

    await inbound(ph, 'wamid.U' + label + ref);
    assert.equal((await row(ref)).can_remind, true);

    const sent = [];
    const mock = async (to, text) => { sent.push({ to, text }); return { dryRun: true }; };
    const r1 = await sendPaymentReminder(ref, { send: mock, by: 'test' });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, ph);
    const total = (await db.findOrderByRef(ref)).total_paise;
    assert.ok(sent[0].text.includes(ref) && sent[0].text.includes('/pay/' + ref) && sent[0].text.includes('₹' + Math.round(total / 100)));
    let saved = await db.findOrderByRef(ref);
    assert.equal(saved.reminder_count, 1);
    assert.ok(saved.reminder_sent_at);
    // double click guard
    const again = await sendPaymentReminder(ref, { send: mock });
    assert.equal(again.status, 409);
    assert.equal(sent.length, 1);
    // later (after 10 min) allowed, count increments
    const r2 = await sendPaymentReminder(ref, { send: mock, now: Date.now() + 11 * 60 * 1000 });
    assert.equal(r2.ok, true);
    assert.equal((await db.findOrderByRef(ref)).reminder_count, 2);
    // 24h after the customer's last message → refused
    const late = await sendPaymentReminder(ref, { send: mock, now: Date.now() + 25 * 3600 * 1000 });
    assert.equal(late.status, 409);
    assert.equal(late.outside_window, true);
    assert.equal(sent.length, 2);
    const listed = await row(ref);
    assert.equal(listed.reminder_count, 2);
    assert.ok(listed.reminder_sent_at);

    // failed send is not recorded
    const ph2 = phone();
    const ref2 = await order(ph2, 'unpaid');
    await inbound(ph2, 'wamid.V' + label + ref2);
    const bad = await sendPaymentReminder(ref2, { send: async () => ({ error: 'x' }) });
    assert.equal(bad.status, 502);
    assert.ok(!(await db.findOrderByRef(ref2)).reminder_sent_at);
  });

  test(label + ': reminder — refuses paid, cancelled, COD and unknown orders', async () => {
    const { sendPaymentReminder } = await import('../src/orders/payment-reminders.js');
    const mock = async () => { throw new Error('must not send'); };
    const cod = await order(phone(), 'cod');
    assert.equal((await sendPaymentReminder(cod, { send: mock })).status, 409);
    const paid = await order(phone(), 'unpaid');
    await adminMarkPaid(paid, { method: 'upi', amount_paise: (await db.findOrderByRef(paid)).total_paise, reference: 'UTR-U2', notify: false, by: 'test' });
    assert.equal((await sendPaymentReminder(paid, { send: mock })).status, 409);
    const c = await order(phone(), 'unpaid');
    await applyOrderStatus(c, 'cancelled', { notifyCustomer: false, notifyOps: false });
    assert.equal((await sendPaymentReminder(c, { send: mock })).status, 409);
    assert.equal((await sendPaymentReminder('NOPE-1', { send: mock })).status, 404);
  });

  test(label + ': no scheduler / auto reminder exists; admin UI ships the panel', async () => {
    const idx = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    assert.ok(!/payment-reminder/i.test(idx), 'no payment reminder job in index.js');
    const html = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    for (const s of ['id="unpaidPanel"', '/admin/api/unpaid-orders', '/payment-reminder', 'Send reminder']) assert.ok(html.includes(s), s);
  });
}
