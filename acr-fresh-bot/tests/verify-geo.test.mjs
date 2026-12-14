// Item 3.1: scripts/verify-geo.mjs (hub, bands, fees, ETAs, Guntur localities) runs on every npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scripts/verify-geo.mjs: hub coords, km bands, fees, 30/45/60 ETAs and Guntur localities are consistent', () => {
  const r = spawnSync(process.execPath, ['scripts/verify-geo.mjs'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /All geo checks passed/);
  assert.match(r.stdout, /default ETA z1 = 30 min/);
  assert.match(r.stdout, /locality Brodipet → known zone z1/);
});
