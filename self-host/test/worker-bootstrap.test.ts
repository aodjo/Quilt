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

test('incomplete Google configuration permits setup only before any account or settings exist', async (t) => {
  const { db, get, env } = fixture(t);
  const off = async () => assert.deepEqual(await (await get('sso-status')).json(), { google: false, clientId: '' });
  env.GOOGLE_CLIENT_SECRET = '';
  const incomplete = await (await get('sso-status')).json() as { setup: boolean };
  assert.equal(incomplete.setup, true);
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

test('dashboard Google setup persists an encrypted client and cannot be repeated', async (t) => {
  const { db, env } = fixture(t);
  const bindings = { ...env, ADMIN_EMAIL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' };
  const url = 'https://quilt.example.test/api/auth/';
  const google = { clientId: 'test.apps.googleusercontent.com', clientSecret: crypto.randomUUID() };
  const setup = (clientId: string) => worker.request(url + 'setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ' Owner@Example.test ', mode: 'google', google: { ...google, clientId } }),
  }, bindings);
  assert.equal((await setup('not-a-client')).status, 400);
  assert.equal((await setup(google.clientId)).status, 200);
  assert.equal((await setup(google.clientId)).status, 403);
  assert.deepEqual({ ...db.prepare('SELECT email,email_verified FROM users').get() },
    { email: 'owner@example.test', email_verified: 0 });
  const raw = db.prepare("SELECT value_json FROM app_config WHERE config_key='googleOAuth'").get();
  assert.ok(raw && !String(raw.value_json).includes(google.clientSecret));
  const status = await worker.request(url + 'sso-status', {}, bindings);
  assert.deepEqual(await status.json(), { google: true, clientId: google.clientId });
  const brokenKey = await worker.request(url + 'sso-status', {}, { ...bindings, SESSION_SECRET: crypto.randomUUID() });
  assert.deepEqual(await brokenKey.json(), { google: false, clientId: '' });
});

test('local login setup is single use and passwords never appear on user objects', async (t) => {
  const { db, env } = fixture(t);
  const bindings = { ...env, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' };
  const url = 'https://quilt.example.test/api/auth/';
  const password = crypto.randomUUID();
  const post = (route: string, body: unknown) => worker.request(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, bindings);
  const setup = { mode: 'local', password };
  const status = await worker.request(url + 'sso-status', {}, bindings);
  const info = await status.json() as { adminEmailConfigured: boolean };
  assert.equal(info.adminEmailConfigured, true);
  assert.ok(!JSON.stringify(info).toLowerCase().includes('admin@example.test'));
  assert.equal((await post('setup', { ...setup, email: 'other@example.test' })).status, 400);
  assert.equal((await post('setup', { ...setup, password: 'short' })).status, 400);
  assert.equal((await post('setup', setup)).status, 200);
  assert.equal((await post('setup', setup)).status, 403);
  const credentials = db.prepare('SELECT password_hash FROM local_passwords').get();
  assert.ok(credentials && !String(credentials.password_hash).includes(password));
  const email = 'admin@example.test';
  assert.equal((await post('login', { email, password: 'invalid' })).status, 401);
  const login = await post('login', { email, password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const me = await worker.request(url + 'me', { headers: { cookie } }, bindings);
  const account = await me.json() as { isAdmin: boolean; user: Record<string, unknown> };
  assert.equal(account.isAdmin, true);
  assert.equal(account.user.email, email);
  assert.ok(!JSON.stringify(account).includes('password'));
  db.prepare('UPDATE local_passwords SET attempts=10,window_start=?').run(Date.now());
  assert.equal((await post('login', { email, password })).status, 401);
  db.prepare('UPDATE local_passwords SET window_start=?').run(Date.now() - 16 * 60_000);
  assert.equal((await post('login', { email, password })).status, 200);
});

test('onboarding validates and persists the local administrator without deployment credentials', async (t) => {
  const { db, env } = fixture(t);
  const runtime = { ...env, ADMIN_EMAIL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' };
  const password = crypto.randomUUID();
  const url = 'https://quilt.example.test/api/auth/';
  const setup = (email?: string) => worker.request(url + 'setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'local', password, email }),
  }, runtime);
  const crossOrigin = await worker.request(url + 'setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://other.example.test' },
    body: JSON.stringify({ mode: 'local', password, email: 'owner@example.test' }),
  }, runtime);
  assert.equal(crossOrigin.status, 403);
  for (const email of [undefined, ' ', 'invalid']) assert.equal((await setup(email)).status, 400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get()?.n, 0);
  assert.equal((await setup(' Owner@Example.test ')).status, 200);
  assert.equal((await setup('other@example.test')).status, 403);
  const status = await worker.request(url + 'sso-status', {}, runtime);
  assert.deepEqual(await status.json(), { google: false, clientId: '', local: true });

  // Serve the next requests with fresh bindings after a restart.
  const login = await worker.request(url + 'login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test', password }),
  }, { ...runtime });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const admin = (bindings: typeof runtime) =>
    worker.request(url + 'admin/sso-config', { headers: { cookie } }, bindings);
  assert.equal((await admin(runtime)).status, 200);
  assert.equal(runtime.ADMIN_EMAIL, '');
  assert.equal((await admin({ ...runtime, ADMIN_EMAIL: 'override@example.test' })).status, 403);
});

test('preconfigured Google credentials can be paired with an email at onboarding exactly once', async (t) => {
  const { db, env } = fixture(t);
  const bindings = { ...env, ADMIN_EMAIL: '' };
  const url = 'https://quilt.example.test/api/auth/';
  const status = await worker.request(url + 'sso-status', {}, bindings);
  const info = await status.json() as { adminEmailConfigured: boolean; setupClientId: string };
  assert.equal(info.adminEmailConfigured, false);
  assert.equal(info.setupClientId, env.GOOGLE_CLIENT_ID);
  const setup = (email: string) => worker.request(url + 'setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'google', email }),
  }, bindings);
  const results = await Promise.all(['one@example.test', 'two@example.test'].map(setup));
  assert.equal(results.filter(r => r.ok).length, 1);
  const users = db.prepare('SELECT email,email_verified FROM users').all();
  assert.equal(users.length, 1);
  assert.equal(users[0]?.email_verified, 0);
  const saved = db.prepare("SELECT value_json FROM app_config WHERE config_key='adminEmail'").get();
  assert.equal(saved?.value_json, JSON.stringify(users[0]?.email));
  assert.equal((await worker.request(url + 'google', {}, bindings)).status, 302);
});
