// Admin auth hardening + WhatsApp webhook signature. No live network, no real DB (JSON store in a temp dir).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-auth-test-'));
const ADMIN_TOKEN = 'unit-test-admin-password-123';
const APP_SECRET = 'unit-test-meta-app-secret';
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN, ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
});
globalThis.fetch = async (...a) => { throw new Error('Network forbidden in tests: ' + a[0]); };

const { initDb } = await import('../src/db.js');
await initDb();
const { config } = await import('../src/config.js');
const auth = await import('../src/admin-auth.js');
const { mountAdmin } = await import('../src/admin/routes.js');
const { requireWebhookSignature } = await import('../src/webhook-signature.js');
const express = (await import('express')).default;

const app = express();
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
mountAdmin(app);
app.get('/orders', auth.adminAuth, (_req, res) => res.json([])); // same guard index.js uses for GET /orders
let webhookHits = 0;
app.post('/webhook', requireWebhookSignature, (_req, res) => { webhookHits++; res.sendStatus(200); });
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

function call(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method,
      headers: { ...(raw !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => { let json = {}; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, headers: res.headers, body: json, text: data }); });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}
let ipSeq = 0;
const freshIp = () => '198.51.100.' + (++ipSeq);
const login = (password, ip = freshIp(), username = 'superadmin') =>
  call('POST', '/admin/api/login', { headers: { 'X-Forwarded-For': ip }, body: { username, password } });
const bearer = (t) => ({ Authorization: 'Bearer ' + t });

test.beforeEach(() => auth.resetLoginRateLimitForTests());

test('login returns a signed, expiring session token - never the raw ADMIN_TOKEN', async () => {
  const r = await login(ADMIN_TOKEN);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.notEqual(r.body.token, ADMIN_TOKEN);
  assert.ok(!r.text.includes(ADMIN_TOKEN), 'response must not contain the admin password');
  assert.match(r.body.token, /^v1\.[\w-]+\.[\w-]+$/);
  const payload = auth.verifySessionToken(r.body.token);
  assert.equal(payload.u, 'superadmin');
  const days = (payload.exp - payload.iat) / 86400000;
  assert.equal(days, 14);
  assert.ok(r.body.expires_at);
});

test('login: wrong password / wrong username rejected', async () => {
  assert.equal((await login('nope')).status, 401);
  assert.equal((await login(ADMIN_TOKEN, freshIp(), 'someone')).status, 401);
});

test('Bearer session token and Bearer ADMIN_TOKEN are accepted on admin routes and GET /orders', async () => {
  const { body } = await login(ADMIN_TOKEN);
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer(body.token) })).status, 200);
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer(ADMIN_TOKEN) })).status, 200);
  assert.equal((await call('GET', '/orders', { headers: bearer(body.token) })).status, 200);
  assert.equal((await call('GET', '/admin/api/overview')).status, 401);
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer('wrong') })).status, 401);
});

test('?token= in the URL is rejected everywhere (admin routes and /orders)', async () => {
  const { body } = await login(ADMIN_TOKEN);
  for (const t of [ADMIN_TOKEN, body.token]) {
    assert.equal((await call('GET', '/admin/api/overview?token=' + encodeURIComponent(t))).status, 401);
    assert.equal((await call('GET', '/orders?token=' + encodeURIComponent(t))).status, 401);
    assert.equal((await call('GET', '/admin/api/customers/export.csv?token=' + encodeURIComponent(t))).status, 401);
  }
});

test('expired, tampered and foreign-secret session tokens are rejected', async () => {
  const old = auth.issueSessionToken('superadmin', Date.now() - 15 * 86400000).token;
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer(old) })).status, 401);
  const good = auth.issueSessionToken('superadmin').token;
  const [v, p, s] = good.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'superadmin', iat: 1, exp: Date.now() + 1e10 })).toString('base64url');
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer([v, forged, s].join('.')) })).status, 401);
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer([v, p, s.slice(0, -2) + 'AA'].join('.')) })).status, 401);
  // rotating the signing secret invalidates outstanding sessions
  assert.equal((await call('GET', '/admin/api/overview', { headers: bearer(good) })).status, 200);
  config.adminSessionSecret = 'rotated-secret';
  try { assert.equal((await call('GET', '/admin/api/overview', { headers: bearer(good) })).status, 401); }
  finally { config.adminSessionSecret = ''; }
});

test('login is rate limited per IP: 10 failures then 429, other IPs unaffected, success clears the counter', async () => {
  const ip = freshIp();
  for (let i = 0; i < 10; i++) assert.equal((await login('bad-' + i, ip)).status, 401);
  const blocked = await login(ADMIN_TOKEN, ip); // even the right password is refused while limited
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.equal((await login(ADMIN_TOKEN, freshIp())).status, 200);
  const ip2 = freshIp();
  for (let i = 0; i < 9; i++) await login('bad', ip2);
  assert.equal((await login(ADMIN_TOKEN, ip2)).status, 200); // success clears
  for (let i = 0; i < 9; i++) assert.equal((await login('bad', ip2)).status, 401);
  assert.equal((await login('bad', ip2)).status, 401); // 10th failure after reset still answered
  assert.equal((await login('bad', ip2)).status, 429);
});

const sign = (secret, raw) => 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
const hook = (headers = {}, body = payload) => call('POST', '/webhook', { headers, body });

test('webhook: passes through when WHATSAPP_APP_SECRET is unset', async () => {
  config.whatsappAppSecret = '';
  assert.equal((await hook()).status, 200);
});

test('webhook: with WHATSAPP_APP_SECRET set, missing/bad/tampered signatures get 401 and valid gets 200', async () => {
  config.whatsappAppSecret = APP_SECRET;
  try {
    const before = webhookHits;
    assert.equal((await hook()).status, 401);
    assert.equal((await hook({ 'X-Hub-Signature-256': 'sha256=' + 'a'.repeat(64) })).status, 401);
    assert.equal((await hook({ 'X-Hub-Signature-256': sign('wrong-secret', payload) })).status, 401);
    assert.equal((await hook({ 'X-Hub-Signature-256': sign(APP_SECRET, payload) }, payload + ' ')).status, 401); // body changed
    assert.equal((await hook({ 'X-Hub-Signature-256': 'garbage' })).status, 401);
    assert.equal(webhookHits, before, 'rejected requests must not reach the handler');
    assert.equal((await hook({ 'X-Hub-Signature-256': sign(APP_SECRET, payload) })).status, 200);
    assert.equal(webhookHits, before + 1);
  } finally { config.whatsappAppSecret = ''; }
});

test('source guards: index.js protects /webhook and /orders; admin UI never puts tokens in URLs', () => {
  const idx = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(idx, /app\.post\('\/webhook', requireWebhookSignature,/);
  assert.match(idx, /app\.get\('\/orders', adminAuth,/);
  for (const f of ['../src/admin/routes.js', '../src/index.js', '../src/riders/routes.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /req\.query\.token|req\.body\?\.token/, f + ' must not read ?token=');
  }
  const html = fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8').replace(/acr_hub_token|acr_rider_token/g, '');
  assert.doesNotMatch(html, /[?&]token=/);
  assert.doesNotMatch(html, /token:\s*token\(\)/);
});

test.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });
