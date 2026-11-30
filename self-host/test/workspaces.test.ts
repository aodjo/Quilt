import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Workspace, Page } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-workspaces-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite
    .exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1),('other','other','Other','other@example.test',1,1,1);`);
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    {
      SESSION_SECRET: 'workspace-test-secret-with-at-least-32-characters',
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
  const req = (
    session: string,
    path: string,
    method = 'GET',
    body?: unknown,
    workspaceId?: string,
  ) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          cookie: session,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const create = async (session: string, name: string) => {
    const response = await req(session, '/api/workspaces', 'POST', { name, ownerId: 'other' });
    assert.equal(response.status, 201);
    return ((await response.json()) as { workspace: Workspace }).workspace;
  };
  const page = async (session: string, workspace: Workspace, title: string, shared = false) => {
    const response = await req(
      session,
      '/api/pages',
      'POST',
      {
        title,
        scope: shared ? 'team' : 'personal',
        teamId: shared ? workspace.defaultTeamId : null,
      },
      workspace.id,
    );
    assert.equal(response.status, 200);
    return (await response.json()) as Page;
  };
  return {
    directory,
    db,
    host,
    cookie,
    req,
    create,
    page,
    close() {
      host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('ordinary users create their own workspaces; names, ownership and membership are enforced', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'),
      other = await f.cookie('other');
    assert.equal((await f.req('', '/api/workspaces', 'POST', { name: 'Anonymous' })).status, 401);
    for (const name of ['', '  ', 'x'.repeat(81), 42, null])
      assert.equal((await f.req(owner, '/api/workspaces', 'POST', { name })).status, 400);
    const a = await f.create(owner, 'A'),
      b = await f.create(owner, 'B'),
      c = await f.create(other, 'C');
    assert.equal(a.ownerId, 'owner');
    assert.equal(a.role, 'owner');
    assert.ok(a.defaultTeamId);
    const list = (await (await f.req(owner, '/api/workspaces')).json()) as {
      workspaces: Workspace[];
    };
    assert.deepEqual(list.workspaces.map((w) => w.id).sort(), [a.id, b.id].sort());
    assert.equal((await f.req(other, `/api/workspaces/${a.id}`)).status, 403);
    assert.equal(
      (await f.req(other, `/api/workspaces/${a.id}`, 'PUT', { name: 'Stolen' })).status,
      403,
    );
    assert.equal((await f.req(other, '/api/pages', 'GET', undefined, a.id)).status, 403);
    assert.equal(
      (await f.req(owner, `/api/workspaces/${a.id}`, 'PUT', { name: 'Renamed' })).status,
      200,
    );
    assert.equal((await f.req(owner, `/api/workspaces/${a.id}/leave`, 'POST')).status, 400);
    assert.equal((await f.req(owner, `/api/teams/${a.defaultTeamId}`, 'DELETE')).status, 400);
    assert.notEqual(a.id, c.id);
  } finally {
    f.close();
  }
});

test('workspace selection isolates pages, favourites, search and trash; cross-workspace parenting is refused', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'),
      other = await f.cookie('other'),
      a = await f.create(owner, 'A'),
      b = await f.create(owner, 'B');
    const pa = await f.page(owner, a, 'needle A'),
      pb = await f.page(owner, b, 'needle B');
    assert.equal(pa.workspaceId, a.id);
    assert.equal(pb.workspaceId, b.id);
    await f.req(owner, `/api/favorites/${pa.id}`, 'PUT');
    await f.req(owner, `/api/favorites/${pb.id}`, 'PUT');
    for (const [workspace, page] of [
      [a, pa],
      [b, pb],
    ] as const) {
      const tree = (await (
        await f.req(owner, '/api/pages', 'GET', undefined, workspace.id)
      ).json()) as { tree: { personal: Page[] }; favorites: string[] };
      assert.deepEqual(
        tree.tree.personal.map((p) => p.id),
        [page.id],
      );
      assert.deepEqual(tree.favorites, [page.id]);
      const search = (await (
        await f.req(owner, '/api/search?q=needle', 'GET', undefined, workspace.id)
      ).json()) as { results: Array<{ id: string }> };
      assert.deepEqual(
        search.results.map((p) => p.id),
        [page.id],
      );
    }
    assert.equal((await f.req(other, `/api/pages/${pa.id}`)).status, 403);
    assert.equal((await f.req(owner, '/api/pages', 'POST', { parentId: pa.id }, b.id)).status, 400);
    assert.equal(
      (
        await f.req(
          owner,
          `/api/pages/${pb.id}/reorder`,
          'PUT',
          { parentId: pa.id, order: 0 },
          b.id,
        )
      ).status,
      400,
    );
    await f.req(owner, `/api/pages/${pa.id}`, 'DELETE');
    await f.req(owner, `/api/pages/${pb.id}`, 'DELETE');
    const trashA = (await (await f.req(owner, '/api/trash', 'GET', undefined, a.id)).json()) as {
      items: Array<{ title: string }>;
    };
    assert.deepEqual(
      trashA.items.map((p) => p.title),
      ['needle A'],
    );
    await f.req(owner, '/api/trash', 'DELETE', undefined, a.id);
    const trashB = (await (await f.req(owner, '/api/trash', 'GET', undefined, b.id)).json()) as {
      items: Array<{ trashId: string }>;
    };
    assert.equal(trashB.items.length, 1);
    assert.equal(
      (await f.req(owner, `/api/trash/${trashB.items[0].trashId}/restore`, 'POST', undefined, b.id))
        .status,
      200,
    );
    assert.equal(
      ((await (await f.req(owner, `/api/pages/${pb.id}`)).json()) as Page).workspaceId,
      b.id,
    );
  } finally {
    f.close();
  }
});

test('email invitations join only their recipient, survive username changes, and removal revokes every workspace access path', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'),
      member = await f.cookie('member'),
      other = await f.cookie('other'),
      a = await f.create(owner, 'Shared');
    const shared = await f.page(owner, a, 'Shared needle', true),
      personal = await f.page(owner, a, 'Private needle');
    assert.equal(
      (
        await f.req(owner, `/api/workspaces/${a.id}/invitations`, 'POST', {
          email: 'member@example.test',
        })
      ).status,
      200,
    );
    const pending = (await (await f.req(member, '/api/workspaces')).json()) as {
      invitations: Array<{ id: string }>;
    };
    assert.equal(pending.invitations.length, 1);
    const inviteId = pending.invitations[0].id;
    assert.equal(
      (await f.req(other, `/api/workspace-invitations/${inviteId}/accept`, 'POST')).status,
      403,
    );
    await f.req(member, '/api/auth/profile', 'PUT', { username: 'new-member' });
    assert.equal(
      (await f.req(member, `/api/workspace-invitations/${inviteId}/accept`, 'POST')).status,
      200,
    );
    assert.equal((await f.req(member, `/api/pages/${shared.id}`)).status, 200);
    assert.equal((await f.req(member, `/api/pages/${personal.id}`)).status, 403);
    assert.equal(
      (await f.req(member, `/api/workspaces/${a.id}`, 'PUT', { name: 'Not owner' })).status,
      403,
    );
    assert.equal(
      (
        await f.req(member, `/api/workspaces/${a.id}/invitations`, 'POST', {
          email: 'other@example.test',
        })
      ).status,
      403,
    );
    assert.equal(
      (await f.req(owner, `/api/workspaces/${a.id}/members/member`, 'DELETE')).status,
      200,
    );
    assert.equal((await f.req(member, `/api/pages/${shared.id}`)).status, 403);
    assert.equal(
      (await f.req(member, `/api/pages/${shared.id}/content`, 'PUT', { content: 'denied' })).status,
      403,
    );
    assert.equal((await f.req(member, `/api/teams/${a.defaultTeamId}`)).status, 403);
    const search = (await (await f.req(member, '/api/search?q=needle')).json()) as {
      results: unknown[];
    };
    assert.deepEqual(search.results, []);
    assert.equal((await f.req(member, '/api/pages', 'GET', undefined, a.id)).status, 403);
    // Even a stale team-membership row cannot override workspace removal.
    f.db.sqlite
      .prepare('INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,?,1)')
      .run(a.defaultTeamId, 'member');
    assert.equal((await f.req(member, `/api/pages/${shared.id}`)).status, 403);
    assert.equal(
      (await f.req(member, `/api/workspace-invitations/${inviteId}/accept`, 'POST')).status,
      404,
    );
  } finally {
    f.close();
  }
});

test('workspace attachments are private, follow page permissions, and are published and revoked with their snapshot', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'),
      member = await f.cookie('member'),
      other = await f.cookie('other'),
      a = await f.create(owner, 'A'),
      b = await f.create(owner, 'B');
    await f.req(owner, `/api/workspaces/${a.id}/invitations`, 'POST', {
      email: 'member@example.test',
    });
    const pending = (await (await f.req(member, '/api/workspaces')).json()) as {
      invitations: Array<{ id: string }>;
    };
    await f.req(member, `/api/workspace-invitations/${pending.invitations[0].id}/accept`, 'POST');
    const form = new FormData();
    form.append(
      'file',
      new File([new Uint8Array([137, 80, 78, 71])], 'cover.png', { type: 'image/png' }),
    );
    const uploaded = await f.host.fetch(
      new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: { cookie: owner, 'X-Workspace-Id': a.id },
        body: form,
      }),
    );
    assert.equal(uploaded.status, 200);
    const { url } = (await uploaded.json()) as { url: string };
    assert.equal((await f.req('', url)).status, 404);
    assert.equal((await f.req(other, url)).status, 404);
    assert.equal((await f.req(member, url)).status, 404);
    assert.equal((await f.req(owner, url)).status, 200);
    const shared = await f.page(owner, a, 'Shared', true);
    await f.req(owner, `/api/pages/${shared.id}`, 'PUT', { cover: url });
    assert.equal((await f.req(member, url)).status, 200);
    const content = JSON.stringify([
      {
        id: 'link',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: url, styles: {} }],
        children: [],
      },
    ]);
    const otherPage = await f.page(owner, b, 'Other');
    assert.equal(
      (
        await f.req(owner, `/api/hosting/pages/${otherPage.id}/publication`, 'PUT', {
          title: 'No cross-space asset',
          content,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await f.req(owner, `/api/hosting/pages/${shared.id}/publication`, 'PUT', {
          title: 'Published',
          content,
        })
      ).status,
      200,
    );
    const publicFile = await f.req('', url);
    assert.equal(publicFile.status, 200);
    assert.equal(publicFile.headers.get('cache-control'), 'no-store');
    await f.req(owner, `/api/hosting/pages/${shared.id}/publication`, 'DELETE');
    assert.equal((await f.req('', url)).status, 404);
    await f.req(owner, `/api/workspaces/${a.id}/members/member`, 'DELETE');
    assert.equal((await f.req(member, url)).status, 404);
  } finally {
    f.close();
  }
});

test('workspace migration preserves existing private pages, teams, contents, IDs and trash snapshots', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-workspace-migrate-')),
    old = join(directory, 'old');
  mkdirSync(old);
  const migrations = resolve('../worker/migrations');
  for (const name of readdirSync(migrations).filter(
    (name) => name.endsWith('.sql') && name < '0005',
  ))
    copyFileSync(join(migrations, name), join(old, name));
  let db = new SqliteDatabase(join(directory, 'db.sqlite'), old);
  try {
    db.sqlite
      .exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('u','user','User','u@example.test',1,1,1),('m','member','Member','m@example.test',1,1,1);
      INSERT INTO teams(id,name,owner_id,created_at,updated_at) VALUES ('old-team','Old team','u',1,1);
      INSERT INTO team_members(team_id,user_id,joined_at) VALUES ('old-team','u',1),('old-team','m',1);
      INSERT INTO pages_meta(id,title,type,scope,owner_id,team_id,created_at,updated_at) VALUES ('old-private','Private','doc','personal','u',NULL,1,1),('old-shared','Shared','doc','team','u','old-team',1,1);
      INSERT INTO page_content(page_id,type,content,updated_at) VALUES ('old-private','doc','keep private',1),('old-shared','doc','keep shared',1);
      INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES ('trash','removed','{"id":"removed","scope":"personal","ownerId":"u"}',1);`);
    db.close();
    db = new SqliteDatabase(join(directory, 'db.sqlite'), migrations);
    assert.equal(
      db.sqlite.prepare("SELECT workspace_id FROM pages_meta WHERE id='old-private'").get()!
        .workspace_id,
      'w_user_u',
    );
    assert.equal(
      db.sqlite.prepare("SELECT workspace_id FROM pages_meta WHERE id='old-shared'").get()!
        .workspace_id,
      'w_team_old-team',
    );
    assert.equal(
      db.sqlite.prepare("SELECT content FROM page_content WHERE page_id='old-private'").get()!
        .content,
      'keep private',
    );
    assert.equal(
      db.sqlite
        .prepare("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id='w_team_old-team'")
        .get()!.n,
      2,
    );
    assert.equal(
      JSON.parse(
        db.sqlite.prepare("SELECT page_meta_json FROM trash_meta WHERE trash_id='trash'").get()!
          .page_meta_json as string,
      ).workspaceId,
      'w_user_u',
    );
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta').get()!.n, 2);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
