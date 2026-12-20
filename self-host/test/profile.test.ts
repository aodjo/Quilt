import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { AppEnv } from '../../worker/src/types';
import { getUserByEmail, getUserByGoogleSub, getUserByUsername } from '../../worker/src/db/users';
import { getSsoConfig } from '../../worker/src/db/config';
import { resolveGoogleAccount } from '../../worker/src/lib/google-oauth';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'quilt-profile-test-'));
  const db = new SqliteDatabase(':memory:', resolve('../worker/migrations'));
  db.sqlite.exec(`
    INSERT INTO users(id,username,name,email,email_verified,google_sub,created_at,updated_at) VALUES
      ('owner','owner','Owner','owner@example.test',1,'owner-sub',1,1),
      ('member','member','Member','member@example.test',1,'member-sub',1,1),
      ('admin','admin','Admin','admin@example.test',1,'admin-sub',1,1);
    INSERT INTO teams(id,name,owner_id,created_at,updated_at) VALUES ('team','Team','owner',1,1);
    INSERT INTO team_members(team_id,user_id,joined_at) VALUES ('team','owner',1),('team','member',1);
    INSERT INTO pages_meta(id,title,type,scope,owner_id,team_id,created_at,updated_at) VALUES
      ('private','Personal','doc','personal','owner',NULL,1,1), ('shared','Team doc','doc','team','owner','team',1,1);
  `);
  const host = createHost(
    db,
    new FileBucket(directory),
    {
      SESSION_SECRET: 'profile-test-secret-with-at-least-32-characters',
      ADMIN_EMAIL: 'admin@example.test',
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
        headers: { cookie: session, 'Content-Type': 'application/json', 'x-app-locale': 'ko' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return {
    db,
    cookie,
    request,
    close() {
      host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('username edits preserve account identity, sessions, Google login, documents, team ownership and access boundaries', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'),
      member = await f.cookie('member');
    assert.equal((await f.request('/api/auth/profile', '', { username: 'anonymous' })).status, 401);
    const response = await f.request('/api/auth/profile', owner, {
      username: ' New.Owner_1 ',
      name: 'Renamed',
      id: 'member',
      email: 'admin@example.test',
      googleSub: 'admin-sub',
      emailVerified: true,
      isAdmin: true,
    });
    assert.equal(response.status, 200);
    const { user } = (await response.json()) as {
      user: { id: string; username: string; email: string };
    };
    assert.deepEqual(
      { id: user.id, username: user.username, email: user.email },
      { id: 'owner', username: 'new.owner_1', email: 'owner@example.test' },
    );
    const me = (await (await f.request('/api/auth/me', owner)).json()) as {
      user: { username: string };
      isAdmin: boolean;
    };
    assert.equal(me.user.username, 'new.owner_1');
    assert.equal(me.isAdmin, false);
    assert.equal((await f.request('/api/pages/private', owner)).status, 200);
    assert.equal((await f.request('/api/pages/shared', owner)).status, 200);
    assert.equal((await f.request('/api/pages/private', member)).status, 403);
    assert.equal((await f.request('/api/auth/admin/overview', owner)).status, 403);
    assert.equal(
      f.db.sqlite.prepare("SELECT owner_id FROM teams WHERE id='team'").get()!.owner_id,
      'owner',
    );
    assert.equal(
      f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM team_members WHERE user_id='owner'").get()!.n,
      1,
    );
    const account = await resolveGoogleAccount(
      {
        sub: 'owner-sub',
        email: 'owner@example.test',
        emailVerified: true,
        name: 'Owner',
        picture: '',
        hd: null,
      },
      await getSsoConfig(f.db.binding()),
      '',
      {
        byGoogleSub: (sub) => getUserByGoogleSub(f.db.binding(), sub),
        byEmail: (email) => getUserByEmail(f.db.binding(), email),
        usernameTaken: async (name) => Boolean(await getUserByUsername(f.db.binding(), name)),
      },
      'admin@example.test',
    );
    assert.equal(account.kind, 'existing');
    if (account.kind === 'existing') {
      assert.equal(account.user.id, 'owner');
      assert.equal(account.user.username, 'new.owner_1');
    }
  } finally {
    f.close();
  }
});

test('username validation and conflicts reject the entire profile edit without changing other fields', async () => {
  const f = fixture();
  try {
    const member = await f.cookie('member');
    for (const username of [
      '',
      '  ',
      'ab',
      'a'.repeat(33),
      'user/name',
      'user name',
      'user@example.test',
      null,
      123,
      {},
    ]) {
      assert.equal(
        (await f.request('/api/auth/profile', member, { username, name: 'Must not change' }))
          .status,
        400,
      );
    }
    for (const username of ['OWNER', 'admin']) {
      assert.equal(
        (await f.request('/api/auth/profile', member, { username, name: 'Must not change' }))
          .status,
        409,
      );
    }
    const row = f.db.sqlite.prepare("SELECT username,name FROM users WHERE id='member'").get()!;
    assert.equal(row.username, 'member');
    assert.equal(row.name, 'Member');
    assert.equal(
      (await f.request('/api/auth/profile', member, { username: 'MEMBER' })).status,
      200,
    );
    assert.equal(
      (await f.request('/api/auth/profile', member, { name: 'Display name only' })).status,
      200,
    );
    assert.equal((await getUserByUsername(f.db.binding(), 'member'))!.name, 'Display name only');
  } finally {
    f.close();
  }
});

test('administrator can rename its own username and retain email-based admin rights', async () => {
  const f = fixture();
  try {
    const admin = await f.cookie('admin');
    assert.equal(
      (await f.request('/api/auth/profile', admin, { username: 'operator' })).status,
      200,
    );
    assert.equal((await f.request('/api/auth/admin/overview', admin)).status, 200);
    const me = (await (await f.request('/api/auth/me', admin)).json()) as {
      user: { username: string };
      isAdmin: boolean;
    };
    assert.equal(me.user.username, 'operator');
    assert.equal(me.isAdmin, true);
  } finally {
    f.close();
  }
});

test('concurrent username claims have one winner and never overwrite the losing account', async () => {
  const f = fixture();
  try {
    const sessions = await Promise.all(['owner', 'member'].map((id) => f.cookie(id)));
    const responses = await Promise.all(
      sessions.map((session) =>
        f.request('/api/auth/profile', session, { username: 'same-id', name: 'Winner' }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    assert.equal(
      f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE username='same-id'").get()!.n,
      1,
    );
    const loserId = responses[0].status === 409 ? 'owner' : 'member';
    const loser = f.db.sqlite.prepare('SELECT username,name FROM users WHERE id=?').get(loserId)!;
    assert.equal(loser.username, loserId);
    assert.equal(loser.name, loserId === 'owner' ? 'Owner' : 'Member');
  } finally {
    f.close();
  }
});

test('admin overview counts invites until the first Google sign-in', async () => {
  const f = fixture();
  try {
    const admin = await f.cookie('admin');
    const pending = async () => {
      const response = await f.request('/api/auth/admin/overview', admin);
      assert.equal(response.status, 200);
      const data = await response.json() as { counts: { pendingInvites: number } };
      return data.counts.pendingInvites;
    };
    f.db.sqlite.exec(`INSERT INTO users(id,username,email,created_at,updated_at)
      VALUES ('invite','invite','invite@example.test',1,1)`);
    assert.equal(await pending(), 1);
    f.db.sqlite.exec("UPDATE users SET google_sub='invite-sub',email_verified=1 WHERE id='invite'");
    assert.equal(await pending(), 0);
  } finally {
    f.close();
  }
});
