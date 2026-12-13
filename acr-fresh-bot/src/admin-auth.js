/**
 * Admin authentication: signed session tokens, constant-time checks, login rate limiting.
 * Shared (identical) in acr-fresh-bot and order-bot so a session issued by one app works on the other
 * (the admin hub hands the token between domains; both apps use the same ADMIN_TOKEN).
 *
 * Accepted credentials, via the Authorization: Bearer header ONLY (never the query string):
 *   - a signed session token from POST /admin/api/login (HMAC-SHA256, expires)
 *   - the raw ADMIN_TOKEN (server-to-server scripts, sister-app sync)
 */
import crypto from 'node:crypto';
import { config } from './config.js';

export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 10;

const TOKEN_PREFIX = 'v1';

/** Constant-time string compare (hashes first so length differences leak nothing). */
export function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function signingKey() {
  const secret = config.adminSessionSecret || config.adminToken || '';
  // Domain-separated key derived from ADMIN_SESSION_SECRET || ADMIN_TOKEN (never used raw).
  return crypto.createHmac('sha256', 'acr-admin-session-v1').update(secret).digest();
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function issueSessionToken(username, now = Date.now()) {
  const payload = b64u(JSON.stringify({ u: String(username || ''), iat: now, exp: now + SESSION_TTL_MS }));
  const body = TOKEN_PREFIX + '.' + payload;
  const sig = crypto.createHmac('sha256', signingKey()).update(body).digest();
  return { token: body + '.' + b64u(sig), expires_at: new Date(now + SESSION_TTL_MS).toISOString() };
}

/** Returns the payload when the token is validly signed and unexpired, else null. */
export function verifySessionToken(token, now = Date.now()) {
  if (!config.adminToken && !config.adminSessionSecret) return null;
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const expected = crypto.createHmac('sha256', signingKey()).update(parts[0] + '.' + parts[1]).digest();
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload || !Number.isFinite(payload.exp) || payload.exp <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Bearer token from the Authorization header. The query string is deliberately never read. */
export function bearerToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers?.authorization || '').trim());
  return m ? m[1].trim() : '';
}

export function isAdminRequest(req) {
  const token = bearerToken(req);
  if (!token) return false;
  if (config.adminToken && safeEqual(token, config.adminToken)) return true;
  return verifySessionToken(token) !== null;
}

export function adminAuth(req, res, next) {
  if (!isAdminRequest(req)) {
    res.status(401).json({ error: 'Unauthorized \u2014 login required' });
    return;
  }
  next();
}

/** Real client IP: X-Forwarded-For is trusted only when the hop is our own reverse proxy (loopback). */
export function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '');
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (loopback) {
    const parts = String(req.headers?.['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return remote || 'unknown';
}

const failures = new Map(); // ip -> [timestamps of failed logins]

function recentFailures(ip, now) {
  const list = (failures.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length) failures.set(ip, list);
  else failures.delete(ip);
  return list;
}

export function loginBlockedFor(ip, now = Date.now()) {
  const list = recentFailures(ip, now);
  if (list.length < LOGIN_MAX_FAILURES) return 0;
  return Math.max(1, Math.ceil((list[0] + LOGIN_WINDOW_MS - now) / 1000));
}

export function recordLoginFailure(ip, now = Date.now()) {
  const list = recentFailures(ip, now);
  list.push(now);
  failures.set(ip, list);
  if (failures.size > 5000) {
    for (const k of failures.keys()) recentFailures(k, now);
  }
}

export function clearLoginFailures(ip) {
  failures.delete(ip);
}

export function resetLoginRateLimitForTests() {
  failures.clear();
}

/** POST /admin/api/login handler: username + password (ADMIN_USER / ADMIN_TOKEN), returns a signed session token. */
export function adminLoginHandler(req, res) {
  const ip = clientIp(req);
  const wait = loginBlockedFor(ip);
  if (wait > 0) {
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: 'Too many failed attempts. Try again in ' + Math.ceil(wait / 60) + ' min.' });
    return;
  }
  if (!config.adminToken) {
    res.status(503).json({ error: 'Admin login not configured (ADMIN_TOKEN)' });
    return;
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  // Evaluate both so timing does not reveal which field was wrong.
  const userOk = safeEqual(username, config.adminUser);
  const passOk = safeEqual(password, config.adminToken);
  if (!(userOk && passOk)) {
    recordLoginFailure(ip);
    res.status(401).json({ error: 'Invalid username or password' });
    return;
  }
  clearLoginFailures(ip);
  const { token, expires_at } = issueSessionToken(config.adminUser);
  res.json({ ok: true, username: config.adminUser, token, expires_at, business: config.businessName });
}
