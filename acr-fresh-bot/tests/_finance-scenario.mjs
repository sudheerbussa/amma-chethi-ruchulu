// Shared money scenario for the finance summary tests (JSON store + PGlite).
export const DAY = '2026-10-05T06:30:00Z'; // 12:00 IST on 5 Oct 2026

export async function seedMoney({ db, adminMarkPaid, setCreated }) {
  const refs = {};
  let n = 0;
  async function mk(tag, { total, fee, status = 'pending_payment', extra = {}, at = DAY }) {
    const ref = 'FIN2' + tag;
    n += 1;
    await db.createOrder({
      order_ref: ref, phone: '9199990' + String(1000 + n), meal: 'fresh', service_date: '2026-10-06', delivery_slot: '2026-10-06T09',
      items: [], food_paise: total - fee, delivery_fee_paise: fee, total_paise: total, address: 'Unit test address, Guntur',
      status: 'pending_payment', source: 'web', meta: {},
    });
    if (status !== 'pending_payment' || Object.keys(extra).length) await db.updateOrderStatus(ref, status, extra);
    await setCreated(ref, at);
    refs[tag] = ref;
    return ref;
  }
  const pay = (ref, source, method, amount, reference) =>
    db.recordPayment({ order_ref: ref, phone: '9199990000', amount_paise: amount, method, source, reference });

  // A: prepaid online, legacy order (no ledger rows); used 1000 of wallet credit at checkout
  await mk('A', { total: 7500, fee: 2500, status: 'delivered', extra: { paid_via: 'razorpay', razorpay_payment_id: 'pay_A', paid_at: '2026-10-05T07:00:00Z', paid_amount_paise: 7500, payment_method: 'online', cod_due_paise: 0, prepaid_paise: 7500, wallet_paise: 1000 } });
  // B: open COD, kitchen already cooking -> must NOT count as prepaid or collected
  await mk('B', { total: 6000, fee: 1000, status: 'paid', extra: { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 6000, prepaid_paise: 0, cash_confirmed_at: null, cod_collected_paise: null } });
  // C: COD collected by rider (cod_due stays on the order; ledger row present)
  await mk('C', { total: 4000, fee: 500, status: 'delivered', extra: { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 4000, cash_confirmed_at: '2026-10-05T10:00:00Z', cod_collected_paise: 4000, cod_collected_via: 'cash' } });
  await pay(refs.C, 'rider_cash', 'cash', 4000, 'rider-cash');
  // E: pending_payment order settled by admin Mark Paid (UPI)
  await mk('E', { total: 5000, fee: 1000 });
  const mp = await adminMarkPaid(refs.E, { method: 'upi', amount_paise: 5000, reference: 'UTR-E', notify: false, by: 'test' });
  if (!mp.ok) throw new Error('markPaid E failed: ' + JSON.stringify(mp));
  // F: COD with part already paid (legacy): 3000 prepaid + 2000 at the door
  await mk('F', { total: 5000, fee: 500, status: 'preparing', extra: { payment_method: 'cod', paid_via: 'cod_pending', cod_due_paise: 2000, prepaid_paise: 3000 } });
  // G: paid online then cancelled -> money counted, pending refund
  await mk('G', { total: 7500, fee: 2500, status: 'cancelled', extra: { paid_via: 'razorpay', razorpay_payment_id: 'pay_G', paid_at: '2026-10-05T07:00:00Z', paid_amount_paise: 7500 } });
  const rg = await db.createRefund({ order_ref: refs.G, phone: '9199990000', amount_paise: 7500, reason: 'cancelled', source_key: 'cancel' });
  // H: unpaid COD cancelled -> nothing
  await mk('H', { total: 3000, fee: 500, status: 'cancelled', extra: { payment_method: 'cod', cod_due_paise: 3000 } });
  // I: awaiting payment
  await mk('I', { total: 2000, fee: 500 });
  // J: online with ledger rows AND legacy fields (must count once); verify recorded twice (replay)
  await mk('J', { total: 9000, fee: 1000, status: 'delivered', extra: { paid_via: 'razorpay', razorpay_payment_id: 'pay_J', paid_at: '2026-10-05T07:00:00Z', paid_amount_paise: 9000 } });
  await pay(refs.J, 'razorpay_verify', 'razorpay', 9000, 'pay_J');
  await pay(refs.J, 'razorpay_verify', 'razorpay', 9000, 'pay_J');
  await pay(refs.J, 'razorpay_webhook', 'razorpay', 9000, 'pay_J');
  // K: legacy order the admin allowed as COD and marked fully door-collected (prepaid_paise mirrors the total) -> COD collected, not prepaid
  await mk('K', { total: 6000, fee: 500, status: 'delivered', extra: { paid_via: 'admin', payment_method: 'prepaid', cod_due_paise: 0, prepaid_paise: 6000, cod_collected_paise: 6000, cash_confirmed_at: '2026-10-05T09:00:00Z', cod_allowed_by: 'admin' } });
  // refunds: G pending 7500 (above); completed 1000 to wallet and 500 by UPI
  const r2 = await db.createRefund({ order_ref: refs.J, phone: '9199990000', amount_paise: 1000, reason: 'short supply', source_key: 'revise:1' });
  await db.updateRefund(r2.refund.id, { status: 'completed', method: 'wallet', reference: 'WALLET', completed_by: 'test' }, { expectStatus: 'pending' });
  const r3 = await db.createRefund({ order_ref: refs.J, phone: '9199990000', amount_paise: 500, reason: 'short supply', source_key: 'revise:2' });
  await db.updateRefund(r3.refund.id, { status: 'completed', method: 'upi', reference: 'UTR-R', completed_by: 'test' }, { expectStatus: 'pending' });
  const r4 = await db.createRefund({ order_ref: refs.J, phone: '9199990000', amount_paise: 250, reason: 'dismissed one', source_key: 'revise:3' });
  await db.updateRefund(r4.refund.id, { status: 'dismissed' }, { expectStatus: 'pending' });
  return { refs, refundG: rg.refund };
}

export const SCENARIO_RANGE = { from: '2026-10-05', to: '2026-10-05' };

export function expectBase(f, assert) {
  assert.equal(f.orders_total, 10);
  assert.equal(f.orders_delivered, 4);
  assert.equal(f.orders_cancelled, 2);
  assert.equal(f.orders_pending_payment, 1);
  assert.equal(f.orders_active, 3);
  assert.equal(f.prepaid_settled_paise, 32000);
  assert.equal(f.cod_collected_paise, 10000);
  assert.equal(f.cod_pending_paise, 8000);
  assert.equal(f.cod_pending_orders, 2);
  assert.equal(f.total_collected_paise, 42000);
  assert.equal(f.billed_total_paise, 42500);
  assert.equal(f.delivery_fees_paise, 7000);
  assert.equal(f.produce_subtotal_paise, 35500);
  assert.equal(f.wallet_applied_paise, 1000);
  assert.equal(f.refunds_pending_count, 1);
  assert.equal(f.refunds_pending_paise, 7500);
  assert.equal(f.refunds_completed_count, 2);
  assert.equal(f.refunds_completed_paise, 1500);
  assert.equal(f.refunds_completed_wallet_paise, 1000);
  assert.equal(f.refunds_completed_manual_paise, 500);
  assert.equal(f.net_collected_paise, 40500);
}

/** Open COD order B gets its cash confirmed by a rider. */
export async function confirmB(db, ref) {
  await db.updateOrderStatus(ref, 'paid', { cash_confirmed_at: '2026-10-05T11:00:00Z', cod_collected_paise: 6000, cod_original_due_paise: 6000, cod_collected_via: 'cash' });
  await db.recordPayment({ order_ref: ref, phone: '9199990000', amount_paise: 6000, method: 'cash', source: 'rider_cash', reference: 'rider-cash' });
}

export function expectAfterConfirm(f, assert) {
  assert.equal(f.prepaid_settled_paise, 32000);
  assert.equal(f.cod_collected_paise, 16000);
  assert.equal(f.cod_pending_paise, 2000);
  assert.equal(f.cod_pending_orders, 1);
  assert.equal(f.total_collected_paise, 48000);
  assert.equal(f.net_collected_paise, 46500);
}

// Orders for date-range checks: now = 2026-12-14 01:30 IST
export const NOW = new Date('2026-12-13T20:00:00Z');
export const RANGE_ORDERS = {
  T1: '2026-12-13T19:00:00Z', // 14 Dec 00:30 IST  -> today
  T2: '2026-12-13T18:29:00Z', // 13 Dec 23:59 IST  -> yesterday
  T3: '2026-12-07T18:30:00Z', // 8 Dec 00:00 IST   -> first day of 7d
  T4: '2026-12-07T18:29:59Z', // 7 Dec 23:59:59 IST -> this month, not 7d
  T5: '2026-11-20T06:00:00Z', // November
};
export async function seedRangeOrders(db, setCreated) {
  for (const [tag, at] of Object.entries(RANGE_ORDERS)) {
    const ref = 'FIN2R' + tag;
    await db.createOrder({
      order_ref: ref, phone: '9199991' + tag.charCodeAt(1), meal: 'fresh', service_date: '2026-12-20', delivery_slot: '2026-12-20T09',
      items: [], food_paise: 900, delivery_fee_paise: 100, total_paise: 1000, address: 'Unit test address, Guntur',
      status: 'pending_payment', source: 'web', meta: {},
    });
    await db.updateOrderStatus(ref, 'delivered', { paid_via: 'razorpay', razorpay_payment_id: 'pay_' + tag, paid_at: at, paid_amount_paise: 1000 });
    await setCreated(ref, at);
  }
}
