/**
 * Meta webhook signature (X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(raw body, app secret)).
 * Enforced whenever WHATSAPP_APP_SECRET is set; when unset, requests pass (with a one-time startup warning).
 */
import crypto from 'node:crypto';
import { config } from './config.js';

let warnedUnset = false;

export function warnIfWebhookSignatureDisabled() {
  if (config.whatsappAppSecret || warnedUnset) return;
  warnedUnset = true;
  console.warn('[webhook] WHATSAPP_APP_SECRET is not set - X-Hub-Signature-256 is NOT being verified. Set it to enforce.');
}

/** True when the request may proceed. */
export function webhookSignatureValid(req) {
  const secret = config.whatsappAppSecret;
  if (!secret) return true;
  const header = String(req.headers?.['x-hub-signature-256'] || '').trim();
  const raw = req.rawBody;
  if (!raw || !header.toLowerCase().startsWith('sha256=')) return false;
  const given = header.slice(7).toLowerCase();
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Express middleware for POST /webhook. */
export function requireWebhookSignature(req, res, next) {
  if (webhookSignatureValid(req)) {
    next();
    return;
  }
  console.error('[webhook] rejected: missing or invalid X-Hub-Signature-256');
  res.sendStatus(401);
}
