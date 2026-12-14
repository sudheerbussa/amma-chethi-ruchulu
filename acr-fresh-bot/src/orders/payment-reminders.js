/**
 * Item 4.3: unpaid online (non-COD) orders list + MANUAL "Send reminder".
 * No scheduler, no automatic reminders, no automatic cancellation (Vinod: mostly COD in Guntur).
 */
import { getDb } from '../db.js';
import { publicPayUrl } from '../razorpay.js';
import { slotLabel, parseSlotId } from '../cutoffs.js';

export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const MIN_GAP_MS = 10 * 60 * 1000; // guard against double clicks

const flat = (o) => ({ ...(o && o.meta && typeof o.meta === 'object' ? o.meta : {}), ...o });

export function isCodOrder(o) {
  const x = flat(o);
  return String(x.payment_method || '') === 'cod' || String(x.paid_via || '') === 'cod_pending' || Number(x.cod_due_paise) > 0;
}

/** Unpaid, non-COD, not cancelled (pending_payment only). */
export function isUnpaidOnline(o) {
  return Boolean(o) && o.status === 'pending_payment' && !isCodOrder(o);
}

export function maskPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length < 6) return '•••';
  return '+' + d.slice(0, 2) + ' ••••• •' + d.slice(-3);
}

function ageLabel(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  if (h < 48) return h + ' h ' + (m % 60) + ' min';
  return Math.floor(h / 24) + ' days';
}

async function lastInboundAt(db, phone) {
  if (typeof db.listMessagesForPhone !== 'function') return null;
  try {
    const rows = await db.listMessagesForPhone(phone, 500);
    const ins = (rows || []).filter((m) => m.direction === 'in').map((m) => new Date(m.created_at).getTime()).filter(Number.isFinite);
    return ins.length ? Math.max(...ins) : null;
  } catch {
    return null;
  }
}

function slotText(o) {
  const p = parseSlotId(o.delivery_slot);
  const date = o.service_date || (p ? p.isoDate : null) || '';
  let label = '';
  try { label = p ? slotLabel(p.hour) : ''; } catch { label = ''; }
  return { date, slot: label || (p ? String(p.hour) + ':00' : o.delivery_slot || '') };
}

export async function listUnpaidOnlineOrders({ now = Date.now() } = {}) {
  const db = getDb();
  const all = await db.listOrders(5000);
  const rows = [];
  for (const raw of all || []) {
    const o = flat(raw);
    if (!isUnpaidOnline(o)) continue;
    const created = new Date(o.created_at).getTime();
    const lastIn = await lastInboundAt(db, o.phone);
    const inWindow = lastIn != null && now - lastIn < WINDOW_MS;
    const count = Number(o.reminder_count) || 0;
    const lastSent = o.reminder_sent_at || null;
    const recent = lastSent && now - new Date(lastSent).getTime() < MIN_GAP_MS;
    let blocked = null;
    if (!inWindow) blocked = lastIn == null ? 'Customer never messaged us on WhatsApp — outside 24h window, call the customer' : 'Outside 24h window — call the customer';
    else if (recent) blocked = 'A reminder was sent less than 10 minutes ago';
    const s = slotText(o);
    rows.push({
      order_ref: o.order_ref,
      customer_name: o.customer_name || '',
      phone_masked: maskPhone(o.phone),
      total_paise: Number(o.total_paise) || 0,
      created_at: o.created_at,
      age_minutes: Number.isFinite(created) ? Math.max(0, Math.round((now - created) / 60000)) : null,
      age_label: Number.isFinite(created) ? ageLabel(now - created) : '',
      service_date: s.date,
      slot_label: s.slot,
      reminder_sent_at: lastSent,
      reminder_count: count,
      last_inbound_at: lastIn ? new Date(lastIn).toISOString() : null,
      in_window: inWindow,
      can_remind: !blocked,
      blocked_reason: blocked,
      pay_url: publicPayUrl(o.order_ref),
    });
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return rows;
}

export function reminderText(o, payUrl) {
  const total = '₹' + ((Number(o.total_paise) || 0) / 100).toFixed(0);
  return (
    'Hi' + (o.customer_name ? ' ' + String(o.customer_name).split(' ')[0] : '') + ', your ACR Fresh order ' + o.order_ref +
    ' (' + total + ') is not paid yet.\n\nPay here: ' + payUrl +
    '\n\nIf you already paid, please ignore this message. Reply here if you need help.'
  );
}

/** Send ONE reminder. opts.send is injected (whatsapp sendText) so tests can mock it. */
export async function sendPaymentReminder(orderRef, opts = {}) {
  const { send, by = null, now = Date.now() } = opts;
  const db = getDb();
  const ref = String(orderRef || '').trim().toUpperCase();
  const found = await db.findOrderByRef(ref);
  if (!found) return { ok: false, status: 404, error: 'Order not found' };
  const o = flat(found);
  if (o.status === 'cancelled') return { ok: false, status: 409, error: 'Order is cancelled' };
  if (o.status !== 'pending_payment') return { ok: false, status: 409, error: 'Order is already paid' };
  if (isCodOrder(o)) return { ok: false, status: 409, error: 'COD orders do not need a payment reminder' };
  const payUrl = publicPayUrl(o.order_ref);
  if (!payUrl) return { ok: false, status: 500, error: 'Payment link unavailable' };
  const lastIn = await lastInboundAt(db, o.phone);
  if (lastIn == null || now - lastIn >= WINDOW_MS) {
    return { ok: false, status: 409, error: 'Outside 24h window — call the customer', outside_window: true };
  }
  if (o.reminder_sent_at && now - new Date(o.reminder_sent_at).getTime() < MIN_GAP_MS) {
    return { ok: false, status: 409, error: 'A reminder was sent less than 10 minutes ago' };
  }
  const result = await send(o.phone, reminderText(o, payUrl));
  if (result && result.error) return { ok: false, status: 502, error: 'WhatsApp send failed' };
  const sentAt = new Date(now).toISOString();
  const count = (Number(o.reminder_count) || 0) + 1;
  await db.patchOrderRevision(o.order_ref, { meta: { reminder_sent_at: sentAt, reminder_count: count, reminder_sent_by: by || null } });
  return { ok: true, order_ref: o.order_ref, reminder_sent_at: sentAt, reminder_count: count, pay_url: payUrl };
}
