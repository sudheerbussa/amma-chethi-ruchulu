import { zoneTitle } from '../delivery-zones.js';
import { getDb } from '../db.js';
import { config } from '../config.js';
import { applyOrderStatus, paymentThanksMessage } from '../orders/status.js';
import {
  orderAcceptsOnlinePayment,
  onlinePaymentAmountPaise,
  orderHasOpenCod,
} from '../orders/fulfillment-pay.js';
import { resolveFromRoot } from '../paths.js';
import { sendText } from '../whatsapp.js';
import {
  createRazorpayOrder,
  fetchRazorpayOrder,
  isRazorpayReady,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from '../razorpay.js';

/** Payments ledger row for a captured Razorpay payment. Idempotent (order_ref + payment id / razorpay order id). */
async function recordRazorpayPayment(order, { razorpay_order_id, razorpay_payment_id, amount_paise, source }) {
  try {
    const db = getDb();
    const amount = Math.round(Number(amount_paise) || 0);
    if (typeof db.recordPayment !== 'function' || amount <= 0) return null;
    return await db.recordPayment({
      order_ref: order.order_ref,
      phone: order.phone,
      amount_paise: amount,
      method: 'razorpay',
      source,
      reference: razorpay_payment_id || null,
      razorpay_order_id: razorpay_order_id || null,
      recorded_by: 'razorpay',
    });
  } catch (err) {
    console.error('[payments] ledger record failed', order?.order_ref, err.message || err);
    return null;
  }
}

/** Mark ACR order paid + WhatsApp thanks (idempotent if already paid). */
async function markOrderPaidFromRazorpay(order, { razorpay_order_id, razorpay_payment_id, amount_paise = 0, source = 'razorpay_verify' }) {
  // Captured money is always logged, even if the order can no longer move to paid (refund review).
  await recordRazorpayPayment(order, { razorpay_order_id, razorpay_payment_id, amount_paise, source });
  const onlinePaidExtra = {
    razorpay_order_id,
    razorpay_payment_id,
    paid_via: 'razorpay',
    payment_method: 'online',
    paid_at: new Date().toISOString(),
    cod_due_paise: 0,
    prepaid_paise: Math.max(0, Math.round(Number(order.total_paise) || 0)),
    cash_confirmed_at: new Date().toISOString(),
    cod_collected_paise: orderHasOpenCod(order)
      ? Math.max(0, Math.round(Number(order.cod_due_paise) || 0))
      : null,
    ...(orderHasOpenCod(order)
      ? { cod_original_due_paise: order.cod_original_due_paise ?? Math.round(Number(order.cod_due_paise) || 0), cod_collected_via: 'razorpay' }
      : {}),
    ...(Math.round(Number(amount_paise) || 0) > 0 ? { paid_amount_paise: Math.round(Number(amount_paise)) } : {}),
    ...(razorpay_payment_id ? { payment_reference: razorpay_payment_id } : {}),
  };
  if (
    order.status === 'paid' ||
    order.status === 'preparing' ||
    order.status === 'out_for_delivery' ||
    order.status === 'delivered'
  ) {
    // COD then paid online — clear door-cash due, keep kitchen status.
    if (orderHasOpenCod(order)) {
      const db = getDb();
      const settled = await db.updateOrderStatus(order.order_ref, order.status, onlinePaidExtra);
      if (settled?.phone) {
        try {
          await sendText(settled.phone, paymentThanksMessage(settled));
        } catch (err) {
          console.error('COD→online thank-you failed', err.message || err);
        }
      }
      console.log('Settled COD via Razorpay', order.order_ref, razorpay_payment_id);
      return {
        ok: true,
        already: true,
        settled_cod: true,
        order_ref: order.order_ref,
        status: order.status,
        order: settled,
      };
    }
    return { ok: true, already: true, order_ref: order.order_ref, status: order.status };
  }
  if (order.status !== 'pending_payment') {
    return {
      ok: false,
      error: `Order ${order.order_ref} cannot move to paid from ${order.status}`,
    };
  }
  const result = await applyOrderStatus(order.order_ref, 'paid', {
    notifyCustomer: true,
    extra: onlinePaidExtra,
  });
  if (!result.ok) {
    return { ok: false, error: result.error || 'Could not mark paid' };
  }
  return { ok: true, already: false, order_ref: order.order_ref, status: 'paid' };
}

const PAID_LIKE = new Set(['paid', 'preparing', 'out_for_delivery', 'delivered']);
const MAX_BOUND_RAZORPAY_ORDERS = 10;

/** Amount (paise) recorded for a Razorpay order id on this order, or null when unknown (legacy). */
function recordedRazorpayAmount(order, razorpayOrderId) {
  const map = order?.razorpay_orders;
  if (map && typeof map === 'object' && map[razorpayOrderId] != null) {
    const n = Math.round(Number(map[razorpayOrderId]));
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (order?.razorpay_order_id === razorpayOrderId && order.razorpay_order_amount_paise != null) {
    const n = Math.round(Number(order.razorpay_order_amount_paise));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * Amount the Razorpay order was created for. Uses our own record; for orders bound before amounts were
 * recorded, asks Razorpay and only trusts it if the order notes point back to this exact order_ref.
 */
async function boundRazorpayAmount(order, razorpayOrderId) {
  const known = recordedRazorpayAmount(order, razorpayOrderId);
  if (known != null) return known;
  const remote = await fetchRazorpayOrder(razorpayOrderId);
  if (!remote) return null;
  const noteRef = String(remote.notes?.order_ref || '').trim().toUpperCase();
  if (!noteRef || noteRef !== String(order.order_ref).toUpperCase()) return null;
  const n = Math.round(Number(remote.amount));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Remember every Razorpay order created for an order, with its amount, so retries never orphan an earlier id. */
async function bindRazorpayOrder(orderRef, created) {
  const db = getDb();
  const fresh = await db.findOrderByRef(orderRef);
  if (!fresh) return;
  const prev = fresh.razorpay_orders && typeof fresh.razorpay_orders === 'object' ? { ...fresh.razorpay_orders } : {};
  prev[created.order_id] = created.amount;
  const keys = Object.keys(prev);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_BOUND_RAZORPAY_ORDERS))) delete prev[k];
  await db.updateOrderStatus(fresh.order_ref, fresh.status, {
    razorpay_order_id: created.order_id,
    razorpay_order_amount_paise: created.amount,
    razorpay_orders: prev,
  });
}

function orderBreakdown(order) {
  if (!order) return null;
  const items = Array.isArray(order.items) && order.items.length
    ? order.items.map((i) => ({
        code: i.code,
        name: i.name || i.code,
        qty: i.qty || 1,
        unit_price_paise: i.unit_price_paise || 0,
        line_paise: (i.unit_price_paise || 0) * (i.qty || 1),
      }))
    : order.dish_code
      ? [
          {
            code: order.dish_code,
            name: order.dish_name || order.dish_code,
            qty: order.qty || 1,
            unit_price_paise: order.unit_price_paise || 0,
            line_paise: (order.unit_price_paise || 0) * (order.qty || 1),
          },
        ]
      : [];
  const food_paise =
    order.food_paise != null
      ? order.food_paise
      : items.reduce((s, i) => s + i.line_paise, 0);
  const delivery_fee_paise = order.delivery_fee_paise || 0;
  const discount_paise = Number(order.discount_paise) || 0;
  return {
    order_ref: order.order_ref,
    status: order.status,
    items,
    food_paise,
    delivery_fee_paise,
    discount_paise,
    offers_applied: order.offers_applied || null,
    free_delivery: Boolean(order.free_delivery),
    delivery_zone: order.delivery_zone || null,
    delivery_label:
      delivery_fee_paise === 0
        ? order.free_delivery
          ? 'Free delivery (offer)'
          : 'Free delivery'
        : zoneTitle(order.delivery_zone),
    total_paise: order.total_paise,
    service_label: order.service_label || null,
    meal: order.meal || null,
  };
}

export function mountPayments(app) {
  app.get('/pay/:orderRef', (req, res) => {
    if (!isRazorpayReady()) {
      res.status(503).send('Online payment is not configured yet. Please pay via UPI on WhatsApp.');
      return;
    }
    res.sendFile(resolveFromRoot('public', 'pay.html'));
  });

  /** Public payment summary (no secrets) for pay page bill split */
  app.get('/api/pay-info/:orderRef', async (req, res) => {
    const orderRef = String(req.params.orderRef || '').trim().toUpperCase();
    const order = await getDb().findOrderByRef(orderRef);
    if (!order) {
      res.status(404).json({ error: `Order ${orderRef} not found` });
      return;
    }
    const payable = orderAcceptsOnlinePayment(order);
    const amount_due_paise = payable ? onlinePaymentAmountPaise(order) : 0;
    res.json({
      business_name: config.businessName,
      razorpay: isRazorpayReady(),
      payable,
      amount_due_paise,
      cod_open: orderHasOpenCod(order),
      status: order.status,
      ...orderBreakdown(order),
      // Prefer amount due for the pay button (COD remainder or full total)
      total_paise: payable ? amount_due_paise : order.total_paise,
    });
  });

  /**
   * Create a Razorpay order for an existing payable ACR order.
   * Body: { order_ref }. The amount is always derived server-side from the order; there is no amount-only path.
   */
  app.post('/api/create-order', async (req, res) => {
    const orderRef = String(req.body?.order_ref || req.body?.orderRef || '').trim().toUpperCase();
    if (!orderRef) {
      res.status(400).json({ error: 'order_ref is required' });
      return;
    }
    if (!isRazorpayReady()) {
      res.status(503).json({ error: 'Razorpay not configured' });
      return;
    }

    try {
      const order = await getDb().findOrderByRef(orderRef);
      if (!order) {
        res.status(404).json({ error: 'Order ' + orderRef + ' not found' });
        return;
      }
      if (!orderAcceptsOnlinePayment(order)) {
        if (PAID_LIKE.has(order.status)) {
          res.status(400).json({ error: 'Order ' + orderRef + ' is already paid online (no COD due).' });
          return;
        }
        res.status(400).json({ error: 'Order ' + orderRef + ' cannot be paid (status: ' + order.status + ')' });
        return;
      }

      const amountPaise = onlinePaymentAmountPaise(order);
      if (!amountPaise || amountPaise < 100) {
        res.status(400).json({ error: 'Payment amount too small' });
        return;
      }

      const notes = {
        order_ref: order.order_ref,
        phone: order.phone || '',
        business: config.businessName,
        settle_cod: orderHasOpenCod(order) ? '1' : '0',
      };
      const created = await createRazorpayOrder({ amountPaise, receipt: order.order_ref, notes });
      await bindRazorpayOrder(order.order_ref, created);

      /** Razorpay contact prefill expects 10-digit Indian mobile when possible */
      let customerPhone = notes.phone || null;
      if (customerPhone) {
        const digits = String(customerPhone).replace(/\D/g, '');
        customerPhone = digits.length >= 10 ? digits.slice(-10) : digits;
      }

      res.json({
        order_id: created.order_id,
        amount: created.amount,
        currency: created.currency,
        key_id: config.razorpayKeyId,
        order_ref: order.order_ref,
        business_name: config.businessName,
        breakdown: orderBreakdown(order),
        customer_name: order.customer_name || null,
        customer_phone: customerPhone,
        settle_cod: notes.settle_cod === '1',
      });
    } catch (err) {
      console.error('create-order failed', err);
      const status = err.status || 500;
      res.status(status).json({ error: err.message || 'Failed to create order' });
    }
  });

  /**
   * Verify payment signature and mark the ACR order paid.
   * The Razorpay order must be bound to exactly one ACR order (looked up directly by razorpay_order_id),
   * match order_ref when the client sends it, and have been created for the amount currently due.
   */
  app.post('/api/verify-payment', async (req, res) => {
    if (!isRazorpayReady()) {
      res.status(503).json({ error: 'Razorpay not configured' });
      return;
    }

    const razorpay_order_id = String(req.body?.razorpay_order_id || '').trim();
    const razorpay_payment_id = String(req.body?.razorpay_payment_id || '').trim();
    const razorpay_signature = String(req.body?.razorpay_signature || '').trim();
    const claimedRef = String(req.body?.order_ref || req.body?.orderRef || '').trim().toUpperCase();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      res.status(400).json({
        ok: false,
        error: 'Missing razorpay_order_id, razorpay_payment_id, or razorpay_signature',
      });
      return;
    }

    if (!verifyPaymentSignature({ razorpay_order_id, razorpay_payment_id, razorpay_signature })) {
      res.status(400).json({ ok: false, error: 'Signature mismatch' });
      return;
    }

    try {
      const order = await getDb().findOrderByRazorpayOrderId(razorpay_order_id);
      if (!order) {
        console.error('verify-payment: razorpay order not bound to any order', razorpay_order_id);
        res.status(400).json({ ok: false, error: 'Payment is not linked to any order' });
        return;
      }
      if (claimedRef && claimedRef !== String(order.order_ref).toUpperCase()) {
        console.error('verify-payment: order_ref mismatch', { claimedRef, bound: order.order_ref, razorpay_order_id });
        res.status(400).json({ ok: false, error: 'Payment does not belong to this order' });
        return;
      }

      // Replay after the order is already settled: nothing to change, nothing to re-check.
      const alreadySettled = PAID_LIKE.has(order.status) && !orderHasOpenCod(order);
      let boundAmount = null;
      if (!alreadySettled) {
        boundAmount = await boundRazorpayAmount(order, razorpay_order_id);
        const due = onlinePaymentAmountPaise(order);
        if (boundAmount == null || boundAmount !== due) {
          console.error('verify-payment: amount check failed', {
            order_ref: order.order_ref,
            razorpay_order_id,
            razorpay_payment_id,
            bound_amount_paise: boundAmount,
            due_paise: due,
          });
          res.status(400).json({
            ok: false,
            error: 'Payment amount does not match the order. If you were charged, contact support with your payment id.',
          });
          return;
        }
      }

      const result = await markOrderPaidFromRazorpay(order, {
        razorpay_order_id,
        razorpay_payment_id,
        amount_paise: boundAmount || Number(order.razorpay_order_amount_paise) || Number(order.total_paise) || 0,
        source: 'razorpay_verify',
      });
      if (!result.ok) {
        res.status(400).json({ ok: false, error: result.error });
        return;
      }

      res.json({
        ok: true,
        paid: true,
        already: Boolean(result.already),
        order_ref: result.order_ref,
        status: result.status,
        razorpay_payment_id,
        razorpay_order_id,
      });
    } catch (err) {
      console.error('verify-payment failed', err);
      res.status(500).json({ ok: false, error: 'Verification failed' });
    }
  });

  /**
   * Server-side payment confirm (does not rely on customer browser).
   * Razorpay Dashboard -> Webhooks -> URL: https://fresh.ammachethiruchulu.co.in/api/razorpay-webhook
   * Events: payment.captured and order.paid. Secret -> RAZORPAY_WEBHOOK_SECRET in .env (required in production).
   * payment.authorized is ignored: authorized is not captured money.
   */
  app.post('/api/razorpay-webhook', async (req, res) => {
    if (!isRazorpayReady()) {
      res.status(503).json({ error: 'Razorpay not configured' });
      return;
    }

    if (!config.razorpayWebhookSecret) {
      if (config.isProduction) {
        console.error('Razorpay webhook rejected: RAZORPAY_WEBHOOK_SECRET is not set (fail closed in production)');
        res.status(503).json({ error: 'Webhook secret not configured' });
        return;
      }
      console.warn('RAZORPAY_WEBHOOK_SECRET empty - accepting unverified webhook (non-production only)');
    } else {
      const signature = String(req.headers['x-razorpay-signature'] || '');
      const raw = req.rawBody;
      if (!raw || !verifyWebhookSignature(raw, signature)) {
        console.error('Razorpay webhook signature mismatch');
        res.status(400).json({ error: 'Invalid signature' });
        return;
      }
    }

    const event = String(req.body?.event || '');
    let razorpay_order_id = '';
    let razorpay_payment_id = '';
    let paidPaise = 0;

    if (event === 'payment.captured') {
      const payment = req.body?.payload?.payment?.entity || null;
      if (!payment || (payment.status && payment.status !== 'captured')) {
        res.json({ ok: true, ignored: 'not captured' });
        return;
      }
      razorpay_order_id = String(payment.order_id || '').trim();
      razorpay_payment_id = String(payment.id || '').trim();
      paidPaise = Math.round(Number(payment.amount) || 0);
    } else if (event === 'order.paid') {
      const orderEntity = req.body?.payload?.order?.entity || null;
      if (!orderEntity) {
        res.json({ ok: true, ignored: 'no order entity' });
        return;
      }
      razorpay_order_id = String(orderEntity.id || '').trim();
      razorpay_payment_id = String(req.body?.payload?.payment?.entity?.id || '').trim();
      const amountPaid = Math.round(Number(orderEntity.amount_paid) || 0);
      const amount = Math.round(Number(orderEntity.amount) || 0);
      if (amount <= 0 || amountPaid < amount) {
        res.json({ ok: true, ignored: 'order not fully paid' });
        return;
      }
      paidPaise = amountPaid;
    } else {
      res.json({ ok: true, ignored: event || 'unknown' });
      return;
    }

    if (!razorpay_order_id) {
      res.json({ ok: true, ignored: true, reason: 'no order link' });
      return;
    }

    try {
      const order = await getDb().findOrderByRazorpayOrderId(razorpay_order_id);
      if (!order) {
        console.warn('Razorpay webhook: no local order bound to', razorpay_order_id, event);
        res.json({ ok: true, matched: false });
        return;
      }

      if (orderAcceptsOnlinePayment(order)) {
        const due = onlinePaymentAmountPaise(order);
        if (paidPaise < due) {
          console.error('Razorpay webhook: short payment ignored', {
            event,
            order_ref: order.order_ref,
            razorpay_order_id,
            paid_paise: paidPaise,
            due_paise: due,
          });
          res.json({ ok: true, matched: true, ignored: 'short_paid' });
          return;
        }
        if (paidPaise > due) {
          console.warn('Razorpay webhook: overpayment (manual refund of the difference may be needed)', {
            order_ref: order.order_ref,
            paid_paise: paidPaise,
            due_paise: due,
          });
        }
      }

      const result = await markOrderPaidFromRazorpay(order, {
        razorpay_order_id,
        razorpay_payment_id: razorpay_payment_id || order.razorpay_payment_id || '',
        amount_paise: paidPaise,
        source: 'razorpay_webhook',
      });
      if (!result.ok) {
        console.warn('Razorpay webhook: payment received but order not marked paid - review for refund', {
          order_ref: order.order_ref,
          status: order.status,
          error: result.error,
        });
      }
      console.log('Razorpay webhook processed', { event, order_ref: order.order_ref, result: { ok: result.ok, already: result.already } });
      res.json({ ok: true, matched: true, ...result });
    } catch (err) {
      console.error('Razorpay webhook handler error', err);
      res.status(500).json({ error: 'Webhook handler failed' });
    }
  });
}
