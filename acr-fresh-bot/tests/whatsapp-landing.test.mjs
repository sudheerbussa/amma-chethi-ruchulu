// GET /whatsapp ad landing page: opens the ACR-FRESH WhatsApp bot.
// No live network, no real DB (JSON store in a temp dir).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-whatsapp-landing-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: '', REFERRAL_DATABASE_URL: '', FOOD_DATABASE_URL: '',
  DATABASE_PATH: path.join(temp, 'orders.json'),
  WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '',
  ADMIN_TOKEN: 'unit-test-admin-password-456', ADMIN_USER: 'superadmin', ADMIN_SESSION_SECRET: '', WHATSAPP_APP_SECRET: '',
  FRESH_WHATSAPP_NUMBER: '', STOREFRONT_WHATSAPP: '', ORDER_WHATSAPP: '',
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
  throw new Error('Network forbidden in tests: ' + url);
};

const { initDb } = await import('../src/db.js');
await initDb();
const { mountStorefront } = await import('../src/storefront/routes.js');
const express = (await import('express')).default;

const app = express();
mountStorefront(app);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
test.after(() => server.close());

const WA = 'https://wa.me/919392044833?text=Hi%20Fresh';

test('GET /whatsapp returns 200 HTML with the WhatsApp bot link and /fresh link', async () => {
  const res = await realFetch(base + '/whatsapp');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /^text\/html;\s*charset=utf-8$/i);
  const html = await res.text();
  assert.ok(html.includes(WA), 'contains ' + WA);
  assert.ok(html.includes('href="/fresh"'), 'links to /fresh');
  assert.ok(html.includes('Order on WhatsApp (+91 93920 44833)'));
  assert.ok(!html.includes('__WA_'), 'template placeholders replaced');
  for (const tag of ['<title>', 'name="description"', 'og:title', 'og:description', 'og:type', 'og:url']) {
    assert.ok(html.includes(tag), 'has ' + tag);
  }
  assert.ok(html.includes('రైతుల నుండి నేరుగా'));
  assert.ok(/setTimeout\([\s\S]*1000\)/.test(html), 'has 1-second auto-open');
  assert.ok(!/tenali|referral|kitchen/i.test(html), 'no disallowed wording');
});

test('GET /whatsapp/ also works and /fresh is unchanged', async () => {
  const a = await realFetch(base + '/whatsapp/');
  assert.equal(a.status, 200);
  assert.ok((await a.text()).includes(WA));
  const f = await realFetch(base + '/fresh');
  assert.equal(f.status, 200);
});

test('auto-open skips crawlers but not Facebook/Instagram in-app browsers', async () => {
  const html = await (await realFetch(base + '/whatsapp')).text();
  const m = html.match(/\/([^/\n]+)\/i\.test\(ua\)/);
  assert.ok(m, 'crawler regex present');
  const re = new RegExp(m[1], 'i');
  for (const ua of ['facebookexternalhit/1.1', 'Facebot', 'meta-externalagent/1.1', 'Twitterbot/1.0', 'WhatsApp/2.23', 'Googlebot/2.1', 'bingbot']) {
    assert.ok(re.test(ua), 'skip ' + ua);
  }
  for (const ua of [
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 [FBAN/FB4A;FBAV/450.0]',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0',
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
  ]) {
    assert.ok(!re.test(ua), 'do not skip ' + ua);
  }
});
