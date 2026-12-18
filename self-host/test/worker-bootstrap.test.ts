import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import worker from '../../worker/src/index';
import { SqliteDatabase, FileBucket } from '../src/storage';

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'quilt-worker-login-'));
  const db = new SqliteDatabase(join(dir, 'quilt.sqlite'), resolve('../worker/migrations'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = {
    DB: db.binding(),
    BUCKET: new FileBucket(join(dir, 'uploads')).binding(),
    SESSION_SECRET: 'worker-bootstrap-test-secret-with-32-characters',
    ADMIN_EMAIL: ' Admin@Example.test ',
    GOOGLE_CLIENT_ID: 'test-client',
    GOOGLE_CLIENT_SECRET: 'test-only',
  };
  const get = (path: string) => worker.request('https://quilt.example.test/api/auth/' + path, {}, env);
  return { db: db.sqlite, env, get };
}

test('concurrent first Worker login requests invite exactly one unverified administrator', async (t) => {
  const { db, get } = fixture(t);
  const [start, status] = await Promise.all([get('google'), get('sso-status')]);
  assert.equal(start.status, 302);
  assert.deepEqual(await status.json(), { google: true, clientId: 'test-client' });
  const users = db.prepare('SELECT email,email_verified,google_sub FROM users').all();
  assert.equal(users.length, 1);
  assert.deepEqual({ ...users[0] }, { email: 'admin@example.test', email_verified: 0, google_sub: null });
  db.exec(`UPDATE app_config SET value_json='{"enabled":false}' WHERE config_key='sso'`);
  assert.equal((await get('google')).status, 400);
  assert.deepEqual(await (await get('sso-status')).json(), { google: false, clientId: '' });
});

test('incomplete configuration, existing users and explicit SSO settings prevent initialization', async (t) => {
  const { db, get, env } = fixture(t);
  const off = async () => assert.deepEqual(await (await get('sso-status')).json(), { google: false, clientId: '' });
  env.GOOGLE_CLIENT_SECRET = '';
  await off();
  env.GOOGLE_CLIENT_SECRET = 'test-only';
  db.exec(`INSERT INTO app_config VALUES ('sso','{}',1)`);
  await off();
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get()?.n, 0);
  db.exec(`DELETE FROM app_config WHERE config_key='sso';
    INSERT INTO users(id,username,created_at,updated_at) VALUES ('u','existing',1,1)`);
  await off();
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get()?.n, 1);
  assert.equal(db.prepare("SELECT 1 FROM app_config WHERE config_key='sso'").get(), undefined);
});
