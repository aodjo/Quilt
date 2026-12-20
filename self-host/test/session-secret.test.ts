import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveSessionSecret } from '../src/session-secret';

function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), 'quilt-secret-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  return { data, key: join(data, '.session-secret'), db: join(data, 'quilt.sqlite') };
}

test('first boot creates a private installation key and subsequent boots reuse it', (t) => {
  const { data, key, db } = fixture(t);
  const initial = resolveSessionSecret(data, '');
  assert.match(initial, /^[a-f0-9]{64}$/);
  assert.equal(statSync(key).mode & 0o777, 0o600);
  writeFileSync(db, '');
  assert.equal(resolveSessionSecret(data), initial);
  assert.notEqual(resolveSessionSecret(fixture(t).data), initial);
});

test('an operator key takes priority without being copied to disk or replacing a generated key', (t) => {
  const { data, key } = fixture(t);
  const configured = crypto.randomUUID();
  assert.throws(() => resolveSessionSecret(data, 'short'), /SESSION_SECRET/);
  assert.equal(resolveSessionSecret(data, configured), configured);
  assert.equal(existsSync(key), false);
  const saved = resolveSessionSecret(data);
  assert.equal(resolveSessionSecret(data, configured), configured);
  assert.equal(resolveSessionSecret(data), saved);
});

test('an existing database with a missing or damaged key requires recovery', (t) => {
  const { data, key, db } = fixture(t);
  writeFileSync(db, 'existing database');
  assert.throws(() => resolveSessionSecret(data), /Restore SESSION_SECRET/);
  assert.equal(existsSync(key), false);
  writeFileSync(key, 'truncated');
  assert.throws(() => resolveSessionSecret(data), /Invalid .session-secret/);
  assert.equal(readFileSync(key, 'utf8'), 'truncated');
  const original = crypto.randomUUID();
  assert.equal(resolveSessionSecret(data, original), original);
});
