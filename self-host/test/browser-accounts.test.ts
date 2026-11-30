import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, SsoConfig, User, Workspace } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { setSsoConfig } from '../../worker/src/db/config';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

class Cookies {
  values = new Map<string, string>();
  header() {
    return [...this.values].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  accept(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0],
        at = pair.indexOf('='),
        name = pair.slice(0, at),
        value = pair.slice(at + 1);
      if (!value || /max-age=0/i.test(cookie)) this.values.delete(name);
      else this.values.set(name, value);
    }
  }
}
const POLICY: SsoConfig = {
  enabled: true,
  allowedDomains: [],
  allowedEmails: [],
  blockedDomains: [],
  blockedEmails: [],
};
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-browser-accounts-'));
  const db = new SqliteDatabase(':memory:', resolve('../worker/migrations'));
  db.sqlite
    .exec(`INSERT INTO users(id,username,name,email,email_verified,google_sub,created_at,updated_at) VALUES
    ('first','first','First','first@example.test',1,'google-first',1,1),('second','second','Second','second@example.test',1,'google-second',1,1),('stranger','stranger','Stranger','stranger@example.test',1,'google-stranger',1,1);`);
  const first = await createWorkspace(db.binding(), 'first', 'First workspace'),
    second = await createWorkspace(db.binding(), 'second', 'Second workspace');
  const host = createHost(
    db,
    new FileBucket(directory),
    {
      SESSION_SECRET: 'browser-accounts-test-secret-at-least-32-characters',
      ADMIN_EMAIL: 'first@example.test',
      GOOGLE_CLIENT_ID: 'test-client',
      GOOGLE_CLIENT_SECRET: 'test-secret',
    },
    '/nonexistent',
  );
  await setSsoConfig(db.binding(), POLICY);
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const login = async (jar: Cookies, id: string) => {
    const response = await auth.request(
      `http://localhost/${id}`,
      { headers: { cookie: jar.header() } },
      host.bindings,
    );
    jar.accept(response);
    return response;
  };
  const req = async (
    jar: Cookies,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await host.fetch(
      new Request(`http://localhost${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie: jar.header(),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    jar.accept(response);
    return response;
  };
  return {
    db,
    host,
    first,
    second,
    login,
    req,
    close() {
      host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('multiple browser accounts retain independent sessions and only expose their authorized workspace groups', async () => {
  const f = await fixture();
  try {
    const jar = new Cookies();
    await f.login(jar, 'first');
    const firstToken = jar.values.get('connect.sid')!;
    const signed = await f.login(jar, 'second');
    const secondToken = jar.values.get('connect.sid')!;
    for (const cookie of signed.headers.getSetCookie()) {
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=Lax/i);
    }
    const response = await f.req(jar, '/api/auth/accounts'),
      text = await response.text();
    const data = JSON.parse(text) as {
      accounts: Array<{ user: User; active: boolean; workspaces: Workspace[] }>;
      canAddAccount: boolean;
    };
    assert.equal(data.accounts.length, 2);
    assert.equal(data.canAddAccount, true);
    assert.equal(data.accounts.find((a) => a.active)!.user.id, 'second');
    assert.deepEqual(
      data.accounts.find((a) => a.user.id === 'first')!.workspaces.map((w) => w.id),
      [f.first.id],
    );
    assert.deepEqual(
      data.accounts.find((a) => a.user.id === 'second')!.workspaces.map((w) => w.id),
      [f.second.id],
    );
    assert.equal(text.includes(firstToken), false);
    assert.equal(text.includes(secondToken), false);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(
      (await f.req(jar, '/api/auth/accounts/switch', { userId: 'stranger' })).status,
      403,
    );
    assert.equal(
      (await f.req(jar, '/api/auth/accounts/switch', { userId: 'first', workspaceId: f.second.id }))
        .status,
      403,
    );
    assert.equal(
      (
        await f.req(
          jar,
          '/api/auth/accounts/switch',
          { userId: 'first' },
          { Origin: 'https://foreign.test' },
        )
      ).status,
      403,
    );
    assert.equal((await f.req(jar, '/api/auth/admin/overview')).status, 403);
    assert.equal(
      (await f.req(jar, '/api/auth/accounts/switch', { userId: 'first', workspaceId: f.first.id }))
        .status,
      200,
    );
    assert.notEqual(jar.values.get('connect.sid'), firstToken);
    assert.equal((await f.req(jar, '/api/auth/admin/overview')).status, 200);
    const old = new Cookies();
    old.values.set('connect.sid', firstToken);
    assert.deepEqual(await (await f.req(old, '/api/auth/me')).json(), { user: null });
  } finally {
    f.close();
  }
});

test('account logout removes just that browser account; logout-all revokes all remembered cookies but preserves other devices', async () => {
  const f = await fixture();
  try {
    const jar = new Cookies(),
      device = new Cookies();
    await f.login(device, 'first');
    await f.login(jar, 'first');
    await f.login(jar, 'second');
    assert.equal((await f.req(jar, '/api/auth/accounts/logout', { userId: 'first' })).status, 200);
    let list = (await (await f.req(jar, '/api/auth/accounts')).json()) as {
      accounts: Array<{ user: User; active: boolean }>;
    };
    assert.deepEqual(
      list.accounts.map((a) => a.user.id),
      ['second'],
    );
    assert.equal(list.accounts[0].active, true);
    await f.login(jar, 'first');
    assert.equal((await f.req(jar, '/api/auth/accounts/logout', { userId: 'first' })).status, 200);
    assert.equal(
      ((await (await f.req(jar, '/api/auth/me')).json()) as { user: User }).user.id,
      'second',
    );
    await f.login(jar, 'first');
    const stolen = new Cookies();
    for (const [key, value] of jar.values) stolen.values.set(key, value);
    assert.equal((await f.req(jar, '/api/auth/logout-all', {})).status, 200);
    assert.equal(jar.values.has('connect.sid'), false);
    assert.equal(jar.values.has('quilt.accounts'), false);
    list = (await (await f.req(stolen, '/api/auth/accounts')).json()) as typeof list;
    assert.deepEqual(list.accounts, []);
    assert.deepEqual(await (await f.req(jar, '/api/auth/me')).json(), { user: null });
    assert.equal((await f.req(device, '/api/auth/admin/overview')).status, 200);
  } finally {
    f.close();
  }
});

test('forged, expired, blocked and deleted account entries cannot be switched into', async () => {
  const f = await fixture();
  try {
    const jar = new Cookies();
    await f.login(jar, 'first');
    await f.login(jar, 'second');
    await setSsoConfig(f.db.binding(), { ...POLICY, blockedEmails: ['second@example.test'] });
    assert.equal((await f.req(jar, '/api/auth/accounts/switch', { userId: 'second' })).status, 403);
    let data = (await (await f.req(jar, '/api/auth/accounts')).json()) as {
      accounts: Array<{ user: User }>;
    };
    assert.deepEqual(
      data.accounts.map((a) => a.user.id),
      ['first'],
    );
    await setSsoConfig(f.db.binding(), POLICY);
    await f.login(jar, 'second');
    f.db.sqlite
      .prepare("UPDATE sessions SET expires_at=0 WHERE json_extract(sess,'$.userId')='first'")
      .run();
    assert.equal((await f.req(jar, '/api/auth/accounts/switch', { userId: 'first' })).status, 403);
    jar.values.set(
      'quilt.accounts',
      encodeURIComponent(JSON.stringify(['stranger', 'invented.signature'])),
    );
    data = (await (await f.req(jar, '/api/auth/accounts')).json()) as typeof data;
    assert.deepEqual(
      data.accounts.map((a) => a.user.id),
      ['second'],
    );
    assert.equal(
      (await f.req(jar, '/api/auth/accounts/switch', { userId: 'stranger' })).status,
      403,
    );
    f.db.sqlite.prepare("DELETE FROM users WHERE id='second'").run();
    assert.equal((await f.req(jar, '/api/auth/accounts/switch', { userId: 'second' })).status, 403);
  } finally {
    f.close();
  }
});

test('Google account addition is bound to the initiating browser and preserves the previously signed-in account', async () => {
  const f = await fixture();
  const originalFetch = globalThis.fetch;
  try {
    const jar = new Cookies();
    await f.login(jar, 'first');
    const response = await f.req(jar, '/api/auth/google'),
      authorize = new URL(response.headers.get('location')!);
    const state = authorize.searchParams.get('state')!;
    assert.equal(authorize.searchParams.get('prompt'), 'select_account');
    const stranger = new Cookies();
    const rejected = await f.req(
      stranger,
      `/api/auth/google/callback?state=${state}&code=test-code`,
    );
    assert.equal(
      new URL(rejected.headers.get('location')!).searchParams.get('sso_error'),
      'failed',
    );
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://oauth2.googleapis.com/token');
      assert.ok(String(init?.body).includes('code_verifier='));
      const claims = {
        sub: 'google-second',
        email: 'second@example.test',
        email_verified: true,
        aud: 'test-client',
        iss: 'https://accounts.google.com',
        exp: Math.floor(Date.now() / 1000) + 300,
      };
      return Response.json({
        id_token: `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test-signature`,
      });
    };
    const callback = await f.req(jar, `/api/auth/google/callback?state=${state}&code=test-code`);
    assert.equal(callback.status, 302);
    assert.equal(new URL(callback.headers.get('location')!).pathname, '/');
    const accounts = (await (await f.req(jar, '/api/auth/accounts')).json()) as {
      accounts: Array<{ user: User; active: boolean }>;
    };
    assert.deepEqual(accounts.accounts.map((a) => a.user.id).sort(), ['first', 'second']);
    assert.equal(accounts.accounts.find((a) => a.active)!.user.id, 'second');
    const replay = await f.req(jar, `/api/auth/google/callback?state=${state}&code=test-code`);
    assert.equal(new URL(replay.headers.get('location')!).searchParams.get('sso_error'), 'failed');
  } finally {
    globalThis.fetch = originalFetch;
    f.close();
  }
});

test('logout-all also revokes a remembered account hidden by a blocking policy', async () => {
  const f = await fixture();
  try {
    f.host.bindings.ADMIN_EMAIL = 'another-admin@example.test';
    const jar = new Cookies();
    await f.login(jar, 'first');
    const firstToken = jar.values.get('connect.sid')!;
    await f.login(jar, 'second');
    const secondToken = jar.values.get('connect.sid')!;
    await setSsoConfig(f.db.binding(), { ...POLICY, blockedEmails: ['first@example.test'] });
    const visible = (await (await f.req(jar, '/api/auth/accounts')).json()) as {
      accounts: Array<{ user: User }>;
    };
    assert.deepEqual(
      visible.accounts.map((account) => account.user.id),
      ['second'],
    );
    assert.equal((await f.req(jar, '/api/auth/logout-all', {})).status, 200);
    await setSsoConfig(f.db.binding(), POLICY);
    for (const token of [firstToken, secondToken]) {
      const stale = new Cookies();
      stale.values.set('connect.sid', token);
      assert.deepEqual(await (await f.req(stale, '/api/auth/me')).json(), { user: null });
    }
  } finally {
    f.close();
  }
});
