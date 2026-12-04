import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Workspace, Page } from '../../worker/src/types';
import type { WorkspaceContentPermissions, WorkspaceContentRestoreResult, WorkspaceContentResults } from '../../worker/src/lib/workspace-content-types';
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

test('owner content search restores original sharing, supports private recovery, and rejects cross-workspace actions', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'), member = await f.cookie('member'), other = await f.cookie('other');
    const space = await f.create(owner, 'Recovery space');
    const alternate = await f.create(owner, 'Alternate space');
    const admin = `/api/workspaces/${space.id}`;
    const search = `${admin}/content-search`;
    assert.equal((await f.req(owner, `${admin}/invitations`, 'POST', { email: 'member@example.test' })).status, 200);
    const { invitations } = await (await f.req(member, '/api/workspaces')).json() as { invitations: { id: string }[] };
    assert.equal((await f.req(member, `/api/workspace-invitations/${invitations[0]!.id}/accept`, 'POST')).status, 200);

    const archive = async (actor: string, page: Page) => {
      assert.equal((await f.req(actor, `/api/pages/${page.id}`, 'DELETE', undefined, page.workspaceId!)).status, 200);
      return String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(page.id)!.trash_id);
    };
    const deadline = f.db.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE trash_id=?');
    const original = await f.page(owner, space, 'Shared original', true);
    const privateCopy = await f.page(owner, space, 'Shared move to private', true);
    const purge = await f.page(owner, space, 'Selected purge');
    const inaccessible = await f.page(member, space, 'Member private');
    const foreign = await f.page(owner, alternate, 'Shared foreign');
    for (const page of [original, privateCopy]) {
      assert.equal((await f.req(owner, `/api/pages/${page.id}/sharing/people`, 'POST', {
        email: 'other@example.test', permission: 'edit',
      }, space.id)).status, 200);
      assert.equal((await f.req(owner, `/api/pages/${page.id}/content`, 'PUT', { content: `# ${page.title}` }, space.id)).status, 200);
    }
    const [originalId, privateId, purgeId, inaccessibleId, foreignId] = await Promise.all([
      archive(owner, original), archive(owner, privateCopy), archive(owner, purge), archive(member, inaccessible), archive(owner, foreign),
    ]);
    for (const id of [privateId, purgeId, inaccessibleId]) deadline.run(Date.now() - 1000, id);

    const request = (path: string, method = 'GET', body?: unknown, actor = owner) => f.req(actor, search + path, method, body);
    const permissions = async (id: string) => await (await request(`/${id}/permissions`)).json() as WorkspaceContentPermissions;
    const restore = (id: string, destination: string, actor = owner) => request(`/${id}/restore`, 'POST', { destination }, actor);
    const list = async (query: string) => await (await request(query)).json() as WorkspaceContentResults;
    assert.deepEqual((await (await f.req(owner, `${admin}/retention`)).json()), { trashDays: 30, deletedDays: 30 });
    assert.equal((await f.req(member, `${admin}/retention`, 'PUT', { trashDays: 1, deletedDays: 1 })).status, 403);
    assert.equal((await f.req(owner, `${admin}/retention`, 'PUT', { trashDays: 0, deletedDays: 1 })).status, 400);
    assert.equal((await f.req(owner, `${admin}/retention`, 'PUT', { trashDays: 1, deletedDays: 30 })).status, 409);
    assert.equal((await f.req(owner, `${admin}/retention`, 'PUT', { trashDays: 1, deletedDays: 30, confirmationName: 'recovery space' })).status, 409);
    assert.deepEqual((await (await f.req(owner, `${admin}/retention`, 'PUT', { trashDays: 30, deletedDays: 40 })).json()), { trashDays: 30, deletedDays: 40 });
    assert.deepEqual((await list('?status=trash&q=ORIGINAL')).items.map(({ trashId }) => trashId), [originalId]);
    assert.deepEqual(new Set((await list('?status=deleted')).items.map(({ trashId }) => trashId)), new Set([privateId, purgeId, inaccessibleId]));
    for (const actor of [member, other]) {
      assert.equal((await request('', 'GET', undefined, actor)).status, 403);
      assert.equal((await request(`/${originalId}/permissions`, 'GET', undefined, actor)).status, 403);
      assert.equal((await restore(originalId, 'original', actor)).status, 403);
      assert.equal((await request(`/${purgeId}`, 'DELETE', undefined, actor)).status, 403);
    }
    assert.equal((await request(`/${foreignId}/permissions`)).status, 404);
    assert.equal((await restore(foreignId, 'original')).status, 404);
    assert.equal((await request(`/${foreignId}`, 'DELETE')).status, 404);

    const access = await permissions(originalId);
    assert.equal(access.canRestoreOriginal, true);
    assert.equal(access.canRestorePrivate, true);
    assert.deepEqual(Object.fromEntries(access.people.map(({ id, permission }) => [id, permission])), { owner: 'full', other: 'edit' });
    assert.deepEqual(await (await restore(originalId, 'original')).json(), { page: { id: original.id }, canOpen: true });
    assert.equal((await f.req(other, `/api/pages/${original.id}`)).status, 200);

    assert.deepEqual(await (await restore(privateId, 'private')).json(), { page: { id: privateCopy.id }, canOpen: true });
    const privatePage = await (await f.req(owner, `/api/pages/${privateCopy.id}`)).json() as Page & { content: string };
    assert.equal(privatePage.scope, 'personal');
    assert.equal(privatePage.ownerId, 'owner');
    assert.equal(privatePage.content, `# ${privateCopy.title}`);
    assert.equal((await f.req(other, `/api/pages/${privateCopy.id}`)).status, 403);
    assert.equal((await f.req(member, `/api/pages/${privateCopy.id}`)).status, 403);

    assert.equal((await permissions(inaccessibleId)).canRestorePrivate, false);
    assert.equal((await restore(inaccessibleId, 'private')).status, 409);
    const restored = await (await restore(inaccessibleId, 'original')).json() as WorkspaceContentRestoreResult;
    assert.deepEqual(restored, { page: { id: inaccessible.id }, canOpen: false });
    assert.equal((await f.req(owner, `/api/pages/${inaccessible.id}`)).status, 403);
    assert.equal((await f.req(member, `/api/pages/${inaccessible.id}`)).status, 200);

    assert.equal((await request(`/${purgeId}`, 'DELETE')).status, 200);
    assert.equal((await restore(purgeId, 'original')).status, 404);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM trash_content WHERE trash_id=?').get(purgeId), undefined);
    assert.ok(f.db.sqlite.prepare('SELECT 1 FROM trash_meta WHERE trash_id=?').get(foreignId));
    const reduced = await f.req(owner, `${admin}/retention`, 'PUT', { trashDays: 1, deletedDays: 40, confirmationName: space.name });
    assert.equal(reduced.status, 200);
    assert.deepEqual(await reduced.json(), { trashDays: 1, deletedDays: 40 });
  } finally {
    f.close();
  }
});

test('workspace archive metadata redacts encryption and restore rechecks ownership inside its transaction', async () => {
  const f = fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const owner = await f.cookie('owner'), member = await f.cookie('member');
    const space = await f.create(owner, 'Protected recovery');
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES(?,?,'member',1)").run(space.id, 'member');
    const creation = await f.req(member, '/api/pages', 'POST', {
      title: 'sealed-title-fixture', wrappedKey: 'sealed-key-fixture',
    }, space.id);
    assert.equal(creation.status, 200);
    const page = await creation.json() as Page;
    assert.equal((await f.req(member, `/api/pages/${page.id}/content`, 'PUT', { content: 'sealed-body-fixture' }, space.id)).status, 200);
    assert.equal((await f.req(member, `/api/pages/${page.id}`, 'DELETE', undefined, space.id)).status, 200);
    const base = `/api/workspaces/${space.id}/content-search`;
    const listing = await (await f.req(owner, base)).text();
    assert.doesNotMatch(listing, /sealed-(?:title|key|body)-fixture/);
    const [entry] = (JSON.parse(listing) as WorkspaceContentResults).items;
    assert.equal(entry?.protected, true);
    const item = `${base}/${entry!.trashId}`;
    const noCipherMatch = await (await f.req(owner, `${base}?q=sealed`)).json() as WorkspaceContentResults;
    assert.deepEqual(noCipherMatch.items, []);
    assert.equal((await f.req(owner, `${item}/restore`, 'POST', { destination: 'private' })).status, 409);

    const updateOwnerRole = f.db.sqlite.prepare('UPDATE workspace_members SET role=? WHERE workspace_id=? AND user_id=?');
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('trash_snapshot_unavailable'))) {
        raced = true;
        updateOwnerRole.run('member', space.id, 'owner');
      }
      return batch(statements);
    };
    assert.equal((await f.req(owner, `${item}/restore`, 'POST', { destination: 'original' })).status, 404);
    assert.equal(raced, true);
    f.db.batch = batch;
    updateOwnerRole.run('owner', space.id, 'owner');
    assert.equal((await f.req(owner, `${item}/restore`, 'POST', { destination: 'original' })).status, 200);
    const retained = f.db.sqlite.prepare('SELECT p.wrapped_key,c.content FROM pages_meta p JOIN page_content c ON p.id=c.page_id WHERE p.id=?').get(page.id);
    assert.equal(retained?.wrapped_key, 'sealed-key-fixture');
    assert.equal(retained?.content, 'sealed-body-fixture');
    assert.equal((await f.req(owner, `/api/pages/${page.id}`)).status, 403);
  } finally {
    f.db.batch = batch;
    f.close();
  }
});

test('workspace content search pages tied archive timestamps and treats wildcard input literally', async () => {
  const f = fixture();
  try {
    const session = await f.cookie('owner');
    const space = await f.create(session, 'Search pages');
    const deletedAt = Date.now();
    const statement = f.db.sqlite.prepare('INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES (?,?,?,?)');
    for (let index = 0; index < 53; index++) {
      const id = `archive-${String(index).padStart(2, '0')}`;
      const title = index === 52 ? 'Archive 100% complete' : `Archive ${index}`;
      statement.run(id, id, JSON.stringify({ id, title, workspaceId: space.id }), deletedAt);
    }
    const endpoint = `/api/workspaces/${space.id}/content-search`;
    const list = async (params: URLSearchParams) => {
      const response = await f.req(session, `${endpoint}?${params}`);
      assert.equal(response.status, 200);
      return await response.json() as WorkspaceContentResults;
    };
    const first = await list(new URLSearchParams({ q: 'Archive' }));
    assert.equal(first.items.length, 50);
    assert.ok(first.nextCursor);
    const next = await list(new URLSearchParams({ q: 'Archive', cursor: first.nextCursor }));
    assert.equal(next.items.length, 3);
    assert.equal(next.nextCursor, null);
    assert.equal(new Set([...first.items, ...next.items].map(({ trashId }) => trashId)).size, 53);
    assert.deepEqual((await list(new URLSearchParams({ q: '100%' }))).items.map(({ title }) => title), ['Archive 100% complete']);
    assert.equal((await f.req(session, `${endpoint}?cursor=invalid`)).status, 400);
  } finally {
    f.close();
  }
});

test('active workspace content search applies metadata filters and matches only readable plaintext bodies', async () => {
  const f = fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const owner = await f.cookie('owner'), member = await f.cookie('member');
    const workspace = await f.create(owner, 'Active inventory');
    const outside = await f.create(owner, 'Outside inventory');
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES(?,?,'member',1)").run(workspace.id, 'member');
    f.db.sqlite.prepare('INSERT INTO team_members(team_id,user_id,joined_at) VALUES(?,?,1)').run(workspace.defaultTeamId, 'member');
    const parent = await f.page(owner, workspace, 'Active team parent', true);
    const hidden = await f.page(member, workspace, 'Discoverable private title');
    const foreign = await f.page(owner, outside, 'Foreign title');
    const childResponse = await f.req(member, '/api/pages', 'POST', {
      title: 'Active delegated child', parentId: parent.id, scope: 'team', teamId: workspace.defaultTeamId,
    }, workspace.id);
    assert.equal(childResponse.status, 200);
    const child = await childResponse.json() as Page;
    assert.equal((await f.req(owner, `/api/pages/${parent.id}/sharing/people`, 'POST', { email: 'other@example.test', permission: 'view' })).status, 200);
    assert.equal((await f.req(member, `/api/pages/${child.id}/content`, 'PUT', { content: '# Readable searchable phrase' })).status, 200);
    assert.equal((await f.req(member, `/api/pages/${hidden.id}/content`, 'PUT', { content: '# Private confidential phrase' })).status, 200);

    const endpoint = `/api/workspaces/${workspace.id}/content-search`;
    const read = async (params: Record<string, string> = {}) => {
      const response = await f.req(owner, `${endpoint}?${new URLSearchParams({ status: 'active', ...params })}`);
      const text = await response.text();
      assert.equal(response.status, 200, text);
      assert.doesNotMatch(text, /Readable searchable phrase|Private confidential phrase/);
      return (JSON.parse(text) as WorkspaceContentResults).items;
    };
    const all = await read();
    assert.equal(all.find((item) => item.pageId === child.id)?.canOpen, true);
    assert.equal(all.find((item) => item.pageId === hidden.id)?.canOpen, false);
    assert.equal(all.find((item) => item.pageId === child.id)?.creatorName, 'Member');
    assert.equal(all.find((item) => item.pageId === child.id)?.lastEditorName, 'Member');
    assert.equal(all.find((item) => item.pageId === child.id)?.audience, 'external');
    assert.equal(all.find((item) => item.pageId === hidden.id)?.audience, 'private');
    assert.ok(!all.some((item) => item.pageId === foreign.id));
    assert.deepEqual((await read({ q: 'searchable phrase' })).map(({ pageId }) => pageId), [child.id]);
    assert.deepEqual(await read({ q: 'confidential phrase' }), []);
    assert.deepEqual((await read({ q: hidden.id })).map(({ pageId }) => pageId), [hidden.id]);
    assert.equal((await f.req(owner, `/api/pages/${hidden.id}`)).status, 403);
    assert.equal(f.db.sqlite.prepare('SELECT dirty FROM page_search_text WHERE page_id=?').get(hidden.id)?.dirty, 1);

    const editedAt = all.find(({ pageId }) => pageId === child.id)!.editedAt;
    const filters = { teamspaceId: workspace.defaultTeamId!, creatorId: 'member', sharedWithId: 'other', audience: 'external',
      createdFrom: String(child.createdAt), createdTo: String(child.createdAt + 1), editedFrom: String(editedAt), editedTo: String(editedAt + 1) };
    assert.deepEqual((await read(filters)).map(({ pageId }) => pageId), [child.id]);
    assert.deepEqual(await read({ ...filters, editedFrom: String(editedAt + 1), editedTo: String(editedAt + 2) }), []);
    const facets = await (await f.req(owner, `${endpoint}/facets`)).json() as { teamspaces: { id: string }[]; creators: { id: string }[]; people: { id: string }[] };
    assert.deepEqual(facets.teamspaces.map(({ id }) => id), [workspace.defaultTeamId]);
    assert.deepEqual(new Set(facets.creators.map(({ id }) => id)), new Set(['owner', 'member']));
    assert.deepEqual(new Set(facets.people.map(({ id }) => id)), new Set(['owner', 'member', 'other']));
    assert.equal((await f.req(member, `${endpoint}/facets`)).status, 403);
    assert.equal((await f.req(owner, `${endpoint}?status=active&createdFrom=2&createdTo=1`)).status, 400);
    assert.equal((await f.req(owner, `${endpoint}?status=active&audience=invalid`)).status, 400);

    assert.equal((await f.req(member, `/api/pages/${hidden.id}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' })).status, 200);
    assert.deepEqual((await read({ q: 'confidential phrase' })).map(({ pageId }) => pageId), [hidden.id]);
    assert.equal((await f.req(member, `/api/pages/${hidden.id}/sharing/people/owner`, 'DELETE')).status, 200);
    assert.deepEqual(await read({ q: 'confidential phrase' }), [], 'Revoking access excludes a previously indexed body');

    const changeBody = f.db.sqlite.prepare('UPDATE page_content SET content=?,updated_at=updated_at+1 WHERE page_id=?');
    changeBody.run('# Concurrent superseded text', child.id);
    let changed = false;
    f.db.batch = async (statements) => {
      if (!changed && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('AND search_generation=?'))) {
        changeBody.run('# Concurrent current text', child.id);
        changed = true;
      }
      return batch(statements);
    };
    assert.deepEqual(await read({ q: 'superseded text' }), []);
    assert.equal(changed, true);
    f.db.batch = batch;
    assert.deepEqual((await read({ q: 'current text' })).map(({ pageId }) => pageId), [child.id]);
  } finally {
    f.db.batch = batch;
    f.close();
  }
});

test('content search exports the complete filtered metadata inventory with safe CSV text', async () => {
  const f = fixture();
  try {
    const owner = await f.cookie('owner'), member = await f.cookie('member');
    const space = await f.create(owner, 'Export inventory');
    const other = await f.create(owner, 'Foreign inventory');
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES(?,?,'member',1)").run(space.id, 'member');
    const end = `/api/workspaces/${space.id}/content-search/export`;
    assert.equal((await f.req(member, end)).status, 403);
    assert.equal((await f.req(owner, `${end}?status=active&audience=invalid`)).status, 400);

    const archived = f.db.sqlite.prepare('INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES(?,?,?,?)');
    const archiveAt = Date.now() - 3_000;
    for (let index = 0; index < 205; index++) {
      const id = `csv-${String(index).padStart(3, '0')}`;
      archived.run(id, id, JSON.stringify({ id, title: `Export corpus ${index}`, workspaceId: space.id }), archiveAt);
    }
    archived.run('unmatched', 'unmatched', JSON.stringify({ title: 'Different title', workspaceId: space.id }), archiveAt);
    archived.run('foreign', 'foreign', JSON.stringify({ title: 'Export corpus foreign', workspaceId: other.id }), archiveAt);
    const response = await f.req(owner, `${end}?status=trash&q=Export%20corpus&cursor=ignored&lang=en`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="workspace-content.csv"');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const exported = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual([...exported.slice(0, 3)], [239, 187, 191]);
    const [headers, ...lines] = new TextDecoder().decode(exported).trimEnd().split('\r\n');
    assert.match(headers!, /^Page ID,Title,Type,Status,/);
    assert.equal(lines.length, 205);
    assert.match(lines[0]!, /^csv-204,Export corpus 204,Page,In Trash,/);
    assert.match(lines.at(-1)!, /^csv-000,Export corpus 0,Page,In Trash,/);
    assert.equal(new Set(lines.map((line) => line.split(',')[0])).size, 205);

    const parent = await f.page(owner, space, 'Parent for access labels');
    const suspiciousTitle = '=2+2, "Quoted"\nWrapped';
    const childResponse = await f.req(owner, '/api/pages', 'POST', { title: suspiciousTitle, parentId: parent.id }, space.id);
    assert.equal(childResponse.status, 200);
    const child = await childResponse.json() as Page;
    assert.equal((await f.req(owner, `/api/pages/${parent.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' })).status, 200);
    assert.equal((await f.req(owner, `/api/pages/${child.id}/content`, 'PUT', { content: 'body-only export proof needle' })).status, 200);
    const sealed = await f.req(member, '/api/pages', 'POST', { title: 'opaque-title', wrappedKey: 'opaque-key' }, space.id);
    assert.equal(sealed.status, 200);
    const sealedPage = await sealed.json() as Page;

    const csv = await (await f.req(owner, `${end}?status=active&lang=en`)).text();
    assert.ok(csv.includes(`${child.id},"'=2+2, ""Quoted""\nWrapped",Page,Active`));
    assert.match(csv, /Member \(Can view\)/);
    assert.ok(csv.includes(`${sealedPage.id},Protected content,Page,Active`));
    assert.doesNotMatch(csv, /opaque-(?:title|key)|body-only export proof needle/);
    const bodyFiltered = await (await f.req(owner, `${end}?status=active&lang=en&q=proof%20needle`)).text();
    assert.ok(bodyFiltered.includes(child.id));
    assert.ok(!bodyFiltered.includes(sealedPage.id));
    assert.doesNotMatch(bodyFiltered, /body-only export proof needle/);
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
