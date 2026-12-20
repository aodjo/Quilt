import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AppEnv, SsoConfig, User } from '../../worker/src/types';
import { normalizeAccessEntries } from '../../worker/src/lib/access-policy';
import {
  resolveGoogleAccount,
  type GoogleIdentity,
  type AccountLookups,
} from '../../worker/src/lib/google-oauth';
import { getSsoConfig, setSsoConfig } from '../../worker/src/db/config';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

const EMPTY: SsoConfig = {
  enabled: true,
  allowedEmails: [],
  allowedDomains: [],
  blockedEmails: [],
  blockedDomains: [],
};
const identity: GoogleIdentity = {
  sub: 'google-sub',
  email: 'user@example.test',
  emailVerified: true,
  name: 'User',
  picture: '',
  hd: null,
};
const user: User = {
  ...identity,
  id: 'user',
  username: 'user',
  profileImage: '',
  googleSub: identity.sub,
  createdAt: 1,
  updatedAt: 1,
};
const lookups: AccountLookups = {
  byGoogleSub: async () => null,
  byEmail: async () => null,
  usernameTaken: async () => false,
};

test('access entries normalize case and duplicates, and reject malformed or oversized policies', () => {
  assert.deepEqual(normalizeAccessEntries([' User@Example.TEST ', 'user@example.test'], 'email'), [
    'user@example.test',
  ]);
  assert.deepEqual(normalizeAccessEntries(['@EXAMPLE.TEST', 'example.test'], 'domain'), [
    'example.test',
  ]);
  for (const value of [
    ['*'],
    ['https://example.test'],
    ['example.test/path'],
    ['*.example.test'],
    [5],
    Array(501).fill('example.test'),
  ]) {
    assert.throws(() => normalizeAccessEntries(value, 'domain'));
  }
  for (const value of [
    ['user@@example.test'],
    ['@example.test'],
    ['user example.test'],
    ['user@evil.test/'],
    'user@example.test',
  ]) {
    assert.throws(() => normalizeAccessEntries(value, 'email'));
  }
});

test('whitelist grants only verified exact emails or domains; invites still work without a whitelist', async () => {
  assert.deepEqual(await resolveGoogleAccount(identity, EMPTY, '', lookups), {
    kind: 'rejected',
    reason: 'not_provisioned',
  });
  assert.equal(
    (
      await resolveGoogleAccount(
        identity,
        { ...EMPTY, allowedEmails: [identity.email] },
        '',
        lookups,
      )
    ).kind,
    'provision',
  );
  assert.equal(
    (
      await resolveGoogleAccount(
        identity,
        { ...EMPTY, allowedDomains: ['example.test'] },
        '',
        lookups,
      )
    ).kind,
    'provision',
  );
  assert.equal(
    (await resolveGoogleAccount(identity, EMPTY, 'example.test', lookups)).kind,
    'provision',
  );
  for (const email of ['user@sub.example.test', 'user@evilexample.test', 'other@example.test']) {
    assert.equal(
      (
        await resolveGoogleAccount(
          { ...identity, email },
          { ...EMPTY, allowedEmails: [identity.email] },
          '',
          lookups,
        )
      ).kind,
      'rejected',
    );
  }
  assert.equal(
    (
      await resolveGoogleAccount(
        { ...identity, email: 'user@sub.example.test' },
        { ...EMPTY, allowedDomains: ['example.test'] },
        '',
        lookups,
      )
    ).kind,
    'rejected',
  );
  assert.deepEqual(
    await resolveGoogleAccount(
      { ...identity, emailVerified: false },
      { ...EMPTY, allowedEmails: [identity.email] },
      '',
      lookups,
    ),
    { kind: 'rejected', reason: 'no_verified_email' },
  );
  assert.deepEqual(
    await resolveGoogleAccount(identity, EMPTY, '', { ...lookups, byEmail: async () => user }),
    { kind: 'existing', user, link: true },
  );
});

test('blacklist wins over whitelist, existing accounts, invitations and changed Google emails; verified admin stays usable', async () => {
  for (const deny of [{ blockedEmails: [identity.email] }, { blockedDomains: ['example.test'] }]) {
    const config = {
      ...EMPTY,
      allowedEmails: [identity.email],
      allowedDomains: ['example.test'],
      ...deny,
    };
    for (const account of [
      lookups,
      { ...lookups, byGoogleSub: async () => user },
      { ...lookups, byEmail: async () => user },
    ]) {
      assert.deepEqual(await resolveGoogleAccount(identity, config, '', account), {
        kind: 'rejected',
        reason: 'blocked',
      });
    }
    assert.equal(
      (
        await resolveGoogleAccount(
          identity,
          config,
          '',
          { ...lookups, byGoogleSub: async () => user },
          identity.email,
        )
      ).kind,
      'existing',
    );
    assert.equal(
      (await resolveGoogleAccount(identity, config, '', lookups, 'different@example.test')).kind,
      'rejected',
    );
  }
  assert.deepEqual(
    await resolveGoogleAccount(
      { ...identity, email: 'changed@other.test' },
      { ...EMPTY, blockedEmails: [user.email!] },
      '',
      { ...lookups, byGoogleSub: async () => user },
    ),
    { kind: 'rejected', reason: 'blocked' },
  );
});

function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'quilt-access-test-'));
  const db = new SqliteDatabase(':memory:', resolve('../worker/migrations'));
  db.sqlite
    .exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('admin','admin','Admin','admin@example.test',1,1,1), ('member','member','Member','member@example.test',1,1,1);`);
  const host = createHost(
    db,
    new FileBucket(directory),
    {
      SESSION_SECRET: 'access-policy-test-secret-at-least-32-characters',
      ADMIN_EMAIL: 'admin@example.test',
      SSO_ALLOWED_DOMAINS: 'initial.test',
    },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookie = async (id: string) =>
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers
      .get('set-cookie')!
      .split(';')[0];
  const request = (path: string, session = '', body?: unknown) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method: body === undefined ? 'GET' : 'PUT',
        headers: { cookie: session, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return {
    db,
    host,
    cookie,
    request,
    close() {
      host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('only admin can manage persistent access lists; invalid edits preserve policy and environment defaults can be removed', async () => {
  const f = fixture(),
    endpoint = '/api/auth/admin/sso-config';
  try {
    const admin = await f.cookie('admin'),
      member = await f.cookie('member');
    assert.equal((await f.request(endpoint)).status, 401);
    assert.equal((await f.request(endpoint, member)).status, 403);
    assert.equal((await f.request(endpoint, member, EMPTY)).status, 403);
    assert.deepEqual(
      ((await (await f.request(endpoint, admin)).json()) as { config: SsoConfig }).config
        .allowedDomains,
      ['initial.test'],
    );
    const policy = {
      ...EMPTY,
      allowedEmails: [' NEW@EXAMPLE.TEST ', 'new@example.test'],
      allowedDomains: ['@COMPANY.TEST'],
      blockedEmails: ['bad@other.test'],
      blockedDomains: ['denied.test'],
    };
    const saved = await f.request(endpoint, admin, policy);
    assert.equal(saved.status, 200);
    const config = ((await saved.json()) as { config: SsoConfig }).config;
    assert.deepEqual(config.allowedEmails, ['new@example.test']);
    assert.deepEqual(config.allowedDomains, ['company.test']);
    assert.deepEqual(await getSsoConfig(f.db.binding(), 'initial.test'), config);
    assert.equal(
      (await f.request(endpoint, admin, { blockedDomains: ['*.invalid.test'] })).status,
      400,
    );
    assert.deepEqual(await getSsoConfig(f.db.binding()), config);
    assert.equal((await f.request(endpoint, admin, { enabled: false })).status, 200);
    assert.deepEqual((await getSsoConfig(f.db.binding())).blockedEmails, ['bad@other.test']);
  } finally {
    f.close();
  }
});

test('saving blacklist revokes all existing sessions; old cookies stay revoked after unblocking; admin cannot lock itself out', async () => {
  const f = fixture(),
    endpoint = '/api/auth/admin/sso-config';
  try {
    const admin = await f.cookie('admin'),
      member = await f.cookie('member'),
      otherDevice = await f.cookie('member');
    assert.equal((await f.request('/api/pages', member)).status, 200);
    assert.equal(
      (await f.request(endpoint, admin, { ...EMPTY, blockedDomains: ['example.test'] })).status,
      200,
    );
    assert.equal((await f.request('/api/pages', member)).status, 401);
    assert.equal((await f.request('/api/pages', otherDevice)).status, 401);
    assert.deepEqual(await (await f.request('/api/auth/me', member)).json(), { user: null });
    assert.equal((await f.request(endpoint, admin)).status, 200);
    assert.equal((await f.request(endpoint, admin, EMPTY)).status, 200);
    assert.equal((await f.request('/api/pages', member)).status, 401);
    const restored = await f.cookie('member');
    assert.equal((await f.request('/api/pages', restored)).status, 200);
    // Also enforce a policy written outside the admin route on each request.
    await setSsoConfig(f.db.binding(), { ...EMPTY, blockedEmails: ['member@example.test'] });
    assert.equal((await f.request('/api/auth/profile', restored, { name: 'Bypass' })).status, 401);
    const another = await f.cookie('member');
    assert.equal((await f.request('/api/pages', another)).status, 401);
  } finally {
    f.close();
  }
});
