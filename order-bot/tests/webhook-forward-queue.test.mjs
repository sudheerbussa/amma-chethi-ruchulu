// Item 3.3: Food → Fresh webhook forward retry queue (standalone; local HTTP server + temp dir).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createForwardQueue, sendForward } from '../src/webhook-forward-queue.js';

const silent = { log() {}, error() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fwdq-'));

async function fakeFresh(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const hit = { body: Buffer.concat(chunks), headers: req.headers };
      hits.push(hit);
      const [status, text] = handler(hit, hits.length);
      res.statusCode = status;
      res.end(text || '');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + server.address().port + '/webhook', hits, close: () => new Promise((r) => server.close(r)) };
}

const RAW = Buffer.from('{"object":"whatsapp_business_account","entry":[{"id":"1","note":"ünï bytes  spacing"}]}');

test('healthy Fresh: delivered directly, nothing queued, exact bytes + signature forwarded', async () => {
  const f = await fakeFresh(() => [200, 'ok']);
  const q = createForwardQueue({ dir: tmp(), log: silent });
  const r = await q.forward({ url: f.url, rawBody: RAW, signature: 'sha256=abc' });
  assert.deepEqual(r, { ok: true, queued: false });
  assert.equal(f.hits.length, 1);
  assert.ok(f.hits[0].body.equals(RAW));
  assert.equal(f.hits[0].headers['x-hub-signature-256'], 'sha256=abc');
  assert.deepEqual(q.stats(), { pending: 0, dead: 0, oldestPendingSec: 0 });
  await f.close();
});

test('Fresh down (connection refused): queued durably, survives a new queue instance, delivered once it is back', async () => {
  const dir = tmp();
  const dead = await fakeFresh(() => [200]);
  const url = dead.url;
  await dead.close(); // port now refuses connections
  let t = 1_000_000;
  const q1 = createForwardQueue({ dir, log: silent, now: () => t, random: () => 0.5 });
  const r = await q1.forward({ url, rawBody: RAW, signature: 'sha256=zz' });
  assert.equal(r.queued, true);
  assert.equal(q1.stats().pending, 1);
  assert.ok(fs.readdirSync(path.join(dir, 'pending')).length === 1);
  // "restart": a brand new queue object on the same dir still sees it
  const q2 = createForwardQueue({ dir, log: silent, now: () => t, random: () => 0.5 });
  assert.equal(q2.stats().pending, 1);
  // still down: attempt recorded, backoff pushes it out
  let s = await q2.processDue();
  assert.equal(s.retried, 1);
  const item = JSON.parse(fs.readFileSync(path.join(dir, 'pending', fs.readdirSync(path.join(dir, 'pending'))[0]), 'utf8'));
  assert.equal(item.attempts, 1);
  assert.ok(item.nextAttemptAt > t);
  // not due yet → nothing happens
  s = await q2.processDue();
  assert.deepEqual(s, { delivered: 0, retried: 0, dead: 0 });
  // Fresh comes back on the same port
  const port = Number(new URL(url).port);
  const hits = [];
  const server = http.createServer((req, res) => {
    const c = [];
    req.on('data', (d) => c.push(d));
    req.on('end', () => { hits.push({ body: Buffer.concat(c), headers: req.headers }); res.end('ok'); });
  });
  await new Promise((r2) => server.listen(port, '127.0.0.1', r2));
  t += 10 * 60 * 1000;
  s = await q2.processDue();
  assert.equal(s.delivered, 1);
  assert.equal(q2.stats().pending, 0);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].body.equals(RAW), 'same bytes replayed');
  assert.equal(hits[0].headers['x-hub-signature-256'], 'sha256=zz');
  assert.ok(hits[0].headers['x-forward-id']);
  await new Promise((r2) => server.close(r2));
});

test('5xx is retried with growing backoff, then delivered; no duplicate deliveries after success', async () => {
  let t = 5_000_000;
  const f = await fakeFresh((_h, n) => (n <= 3 ? [503, 'busy'] : [200, 'ok']));
  const q = createForwardQueue({ dir: tmp(), log: silent, now: () => t, random: () => 0.5, baseDelayMs: 1000, maxDelayMs: 60000 });
  assert.equal((await q.forward({ url: f.url, rawBody: RAW })).queued, true); // hit 1 (503)
  const delays = [];
  for (let i = 0; i < 2; i++) {
    t += 120000;
    await q.processDue(); // hits 2,3 (503)
    const dir = path.join(q.dir, 'pending');
    const it = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
    delays.push(it.nextAttemptAt - t);
  }
  assert.ok(delays[1] > delays[0], 'backoff grows: ' + delays.join(','));
  t += 120000;
  assert.equal((await q.processDue()).delivered, 1); // hit 4 (200)
  t += 120000;
  assert.deepEqual(await q.processDue(), { delivered: 0, retried: 0, dead: 0 });
  assert.equal(f.hits.length, 4, 'nothing re-sent after success');
  await f.close();
});

test('order is kept: new events queue behind an existing backlog', async () => {
  let t = 9_000_000;
  const seen = [];
  let up = false;
  const f = await fakeFresh((h) => { if (!up) return [500]; seen.push(h.body.toString()); return [200]; });
  const q = createForwardQueue({ dir: tmp(), log: silent, now: () => t });
  await q.forward({ url: f.url, rawBody: Buffer.from('{"n":1}') });
  t += 1;
  const second = await q.forward({ url: f.url, rawBody: Buffer.from('{"n":2}') });
  assert.equal(second.queued, true);
  assert.equal(f.hits.length, 1, 'second event did not jump the queue');
  up = true;
  t += 10 * 60 * 1000;
  const s = await q.processDue();
  assert.equal(s.delivered, 2);
  assert.deepEqual(seen, ['{"n":1}', '{"n":2}']);
  await f.close();
});

test('permanent 4xx goes to dead/ (not retried forever); 429 is retried', async () => {
  const f = await fakeFresh(() => [401, 'bad signature']);
  const q = createForwardQueue({ dir: tmp(), log: silent });
  const r = await q.forward({ url: f.url, rawBody: RAW });
  assert.equal(r.dead, true);
  assert.equal(q.stats().pending, 0);
  assert.equal(q.stats().dead, 1);
  await f.close();
  const f2 = await fakeFresh(() => [429]);
  const q2 = createForwardQueue({ dir: tmp(), log: silent });
  assert.equal((await q2.forward({ url: f2.url, rawBody: RAW })).queued, true);
  await f2.close();
});

test('too old or too many attempts are dead-lettered; corrupt file cannot block the queue', async () => {
  let t = 100;
  const q = createForwardQueue({ dir: tmp(), log: silent, send: async () => ({ ok: false, status: 0, retryable: true, error: 'x' }), now: () => t, maxAgeMs: 1000, maxAttempts: 2, random: () => 0.5, baseDelayMs: 1 });
  q.enqueue({ url: 'http://127.0.0.1:1/x', rawBody: RAW });
  fs.writeFileSync(path.join(q.dir, 'pending', 'junk.json'), '{not json');
  t += 5; await q.processDue();
  t += 5; const s = await q.processDue();
  assert.equal(s.dead, 1, 'max attempts reached');
  assert.equal(q.stats().pending, 0);
  q.enqueue({ url: 'http://127.0.0.1:1/x', rawBody: RAW });
  t += 5000;
  assert.equal((await q.processDue()).dead, 1, 'too old');
  assert.ok(fs.readdirSync(path.join(q.dir, 'dead')).length >= 3);
});

test('sendForward classifies results and never throws', async () => {
  const f = await fakeFresh((_h, n) => [n === 1 ? 200 : n === 2 ? 404 : 502]);
  const base = { url: f.url, bodyB64: RAW.toString('base64'), id: 'x', attempts: 0 };
  assert.equal((await sendForward(base)).ok, true);
  assert.deepEqual(await sendForward(base).then((r) => [r.ok, r.retryable]), [false, false]);
  assert.deepEqual(await sendForward(base).then((r) => [r.ok, r.retryable]), [false, true]);
  await f.close();
  const down = await sendForward({ ...base, url: 'http://127.0.0.1:1/x' }, { timeoutMs: 2000 });
  assert.deepEqual([down.ok, down.retryable], [false, true]);
});
