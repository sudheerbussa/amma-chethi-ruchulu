/**
 * Durable retry queue for webhooks that Food forwards to acr-fresh-bot (Item 3.3).
 *
 * Why: Food acks Meta with 200 first and then forwards the exact bytes to Fresh. If Fresh was down or
 * answered with an error the event used to be lost. Now a failed forward is written to disk (one JSON
 * file per event, atomically) and retried with exponential backoff until Fresh accepts it.
 *
 * Idempotency: the original bytes + X-Hub-Signature-256 are replayed unchanged. Fresh already dedupes
 * inbound WhatsApp messages by wa_message_id (unique index), so a replay can never double-process a
 * message; status receipts are idempotent updates. Each replay also carries X-Forward-Id.
 *
 * Layout (dir = WEBHOOK_FORWARD_QUEUE_DIR or <cwd>/data/webhook-forward-queue):
 *   pending/<id>.json   waiting for delivery
 *   dead/<id>.json      gave up (permanent 4xx from Fresh, or too old / too many attempts) — kept for inspection
 * No customer message text is ever logged by this module.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const RETRYABLE_4XX = new Set([408, 409, 425, 429]);

export function defaultQueueDir() {
  return process.env.WEBHOOK_FORWARD_QUEUE_DIR || path.join(process.cwd(), 'data', 'webhook-forward-queue');
}

/** Real network delivery. Returns { ok, status, retryable, error }. Never throws. */
export async function sendForward(item, { timeoutMs = 15000 } = {}) {
  try {
    const res = await fetch(item.url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        ...(item.signature ? { 'X-Hub-Signature-256': String(item.signature) } : {}),
        'X-Forward-Id': item.id,
        'X-Forward-Attempt': String((item.attempts || 0) + 1),
      },
      body: Buffer.from(item.bodyB64, 'base64'),
    });
    await res.text().catch(() => '');
    if (res.ok) return { ok: true, status: res.status, retryable: false };
    const retryable = res.status >= 500 || RETRYABLE_4XX.has(res.status);
    return { ok: false, status: res.status, retryable, error: 'HTTP ' + res.status };
  } catch (err) {
    return { ok: false, status: 0, retryable: true, error: String(err?.cause?.code || err?.name || 'network error').slice(0, 80) };
  }
}

export function createForwardQueue({
  dir = defaultQueueDir(),
  send = sendForward,
  now = () => Date.now(),
  log = console,
  baseDelayMs = 5000,
  maxDelayMs = 5 * 60 * 1000,
  maxAgeMs = 24 * 60 * 60 * 1000,
  maxAttempts = 60,
  random = Math.random,
} = {}) {
  const pendingDir = path.join(dir, 'pending');
  const deadDir = path.join(dir, 'dead');
  let timer = null;
  let running = false;

  function ensure() {
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.mkdirSync(deadDir, { recursive: true });
  }

  function writeAtomic(file, data) {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function listPending() {
    ensure();
    const out = [];
    for (const name of fs.readdirSync(pendingDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const item = JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8'));
        if (item && item.id && item.bodyB64 && item.url) out.push(item);
      } catch {
        // half-written / corrupt file: move aside so it cannot block the queue
        try {
          fs.renameSync(path.join(pendingDir, name), path.join(deadDir, name + '.corrupt'));
        } catch {
          /* ignore */
        }
      }
    }
    out.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)));
    return out;
  }

  const fileOf = (id, d = pendingDir) => path.join(d, id + '.json');

  function backoff(attempts) {
    const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempts - 1));
    return Math.round(exp * (0.8 + random() * 0.4));
  }

  function enqueue({ url, rawBody, body, signature, reason }) {
    ensure();
    const bytes = rawBody && rawBody.length ? Buffer.from(rawBody) : Buffer.from(JSON.stringify(body ?? {}));
    const t = now();
    const id = String(t).padStart(14, '0') + '-' + crypto.randomBytes(5).toString('hex');
    const item = {
      id, url: String(url), signature: signature ? String(signature) : null, bodyB64: bytes.toString('base64'),
      createdAt: t, attempts: 0, nextAttemptAt: t, lastError: reason ? String(reason).slice(0, 120) : null,
    };
    writeAtomic(fileOf(id), item);
    log.log('Webhook forward queued', id, item.lastError || '');
    return item;
  }

  function toDead(item, why) {
    try {
      writeAtomic(fileOf(item.id, deadDir), { ...item, deadAt: now(), deadReason: why });
      fs.rmSync(fileOf(item.id), { force: true });
    } catch (err) {
      log.error('Webhook forward dead-letter failed', item.id, err?.message || err);
    }
    log.error('Webhook forward given up', item.id, why);
  }

  /** One delivery pass over due items, oldest first. Returns counts. */
  async function processDue() {
    if (running) return { skipped: true };
    running = true;
    const stats = { delivered: 0, retried: 0, dead: 0 };
    try {
      for (const item of listPending()) {
        const t = now();
        if (item.nextAttemptAt > t) continue;
        if (t - item.createdAt > maxAgeMs) {
          toDead(item, 'too old');
          stats.dead++;
          continue;
        }
        const r = await send(item);
        if (r.ok) {
          fs.rmSync(fileOf(item.id), { force: true });
          log.log('Webhook forward delivered from queue', item.id, 'attempts', item.attempts + 1);
          stats.delivered++;
          continue;
        }
        if (!r.retryable) {
          toDead(item, 'permanent ' + (r.error || r.status));
          stats.dead++;
          continue;
        }
        const attempts = item.attempts + 1;
        if (attempts >= maxAttempts) {
          toDead(item, 'max attempts');
          stats.dead++;
          continue;
        }
        writeAtomic(fileOf(item.id), { ...item, attempts, lastError: r.error || null, lastStatus: r.status || 0, nextAttemptAt: now() + backoff(attempts) });
        stats.retried++;
        // Fresh unreachable: stop the pass so we keep order and do not hammer it.
        if (!r.status) break;
      }
    } finally {
      running = false;
    }
    return stats;
  }

  /**
   * Deliver now, queue on failure. If older events are still waiting we queue behind them (keeps order).
   * Resolves { ok, queued, dead }.
   */
  async function forward({ url, rawBody, body, signature }) {
    if (!String(url || '').trim()) return { ok: false, queued: false, noTarget: true };
    let hasBacklog = false;
    try {
      ensure();
      hasBacklog = fs.readdirSync(pendingDir).some((n) => n.endsWith('.json'));
    } catch {
      hasBacklog = false;
    }
    if (!hasBacklog) {
      const bytes = rawBody && rawBody.length ? Buffer.from(rawBody) : Buffer.from(JSON.stringify(body ?? {}));
      const probe = { id: 'direct', url: String(url), signature, bodyB64: bytes.toString('base64'), attempts: 0 };
      const r = await send(probe);
      if (r.ok) return { ok: true, queued: false };
      if (!r.retryable) {
        const item = enqueue({ url, rawBody: bytes, signature, reason: 'permanent ' + (r.error || r.status) });
        toDead(item, 'permanent ' + (r.error || r.status));
        return { ok: false, queued: false, dead: true };
      }
      enqueue({ url, rawBody: bytes, signature, reason: r.error });
      return { ok: false, queued: true };
    }
    enqueue({ url, rawBody, body, signature, reason: 'behind backlog' });
    return { ok: false, queued: true };
  }

  function stats() {
    try {
      const pending = listPending();
      let dead = 0;
      try {
        dead = fs.readdirSync(deadDir).filter((n) => n.endsWith('.json')).length;
      } catch {
        /* none */
      }
      return {
        pending: pending.length,
        dead,
        oldestPendingSec: pending.length ? Math.max(0, Math.round((now() - pending[0].createdAt) / 1000)) : 0,
      };
    } catch {
      return { pending: -1, dead: -1, oldestPendingSec: 0 };
    }
  }

  function start(intervalMs = 5000) {
    if (timer) return;
    timer = setInterval(() => {
      processDue().catch((err) => log.error('Webhook forward worker error', err?.message || err));
    }, intervalMs);
    timer.unref?.();
    processDue().catch(() => {});
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { forward, enqueue, processDue, stats, start, stop, dir };
}

let shared = null;
export function getForwardQueue() {
  if (!shared) shared = createForwardQueue();
  return shared;
}
