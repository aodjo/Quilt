import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { startSession } from '../../worker/src/lib/session';
import type { LibraryResult, LibraryTrashResult } from '../../worker/src/lib/library-types';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-library-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const users = ['owner', 'author', 'reader', 'outsider'];
  for (const id of users) db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
    VALUES(?,?,?,?,1,1,1)`).run(id, id, id, `${id}@library.test`);
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'library-test-session-secret-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const session = async (id: string) =>
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers.get('set-cookie')!.split(';')[0]!;
  const cookies = new Map<string, string>();
  for (const id of users) cookies.set(id, await session(id));
  cookies.set('second-owner-session', await session('owner'));
  const req = (actor: string, url: string, method = 'GET', body?: unknown, workspaceId?: string) =>
    host.fetch(new Request(`http://localhost${url}`, { method, headers: {
      cookie: cookies.get(actor) ?? '', ...(workspaceId && { 'X-Workspace-Id': workspaceId }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
  const json = async <T>(actor: string, url: string, method = 'GET', body?: unknown, workspaceId?: string) => {
    const response = await req(actor, url, method, body, workspaceId);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const workspace = async (name: string) => (await json<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name })).workspace;
  const alpha = await workspace('Alpha');
  const beta = await workspace('Beta');
  for (const user of ['author', 'reader']) db.sqlite.prepare(
    "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)",
  ).run(alpha.id, user);
  const page = (actor: string, space: string, title: string, creationId?: string) =>
    json<Page>(actor, '/api/pages', 'POST', { title, creationId }, space);
  const share = (actor: string, pageId: string, user: string) => json(actor, `/api/pages/${pageId}/sharing/people`, 'POST', {
    email: `${user}@library.test`, permission: 'view',
  });
  const read = (actor = 'owner', space = alpha.id) => json<LibraryResult>(actor, '/api/library', 'GET', undefined, space);
  const visit = (actor: string, id: string, space = alpha.id) => req(actor, `/api/library/visits/${id}`, 'POST', undefined, space);
  return { db, req, json, read, visit, page, share, alpha, beta, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('Library Trash commits selected page trees once, snapshots content and comments, and restores a whole deleted tree', async () => {
  const f = await fixture();
  const workspace = f.alpha.id;
  const create = (title: string, extra: Partial<Page> = {}) => f.json<Page>('owner', '/api/pages', 'POST', { title, ...extra }, workspace);
  try {
    const parent = await create('Bulk parent');
    const child = await create('Bulk child', { parentId: parent.id });
    const database = await create('Bulk database', { type: 'database', parentId: parent.id });
    const independent = await create('Independent removal');
    const body = 'Content to preserve across a bulk deletion';
    await f.json('owner', `/api/pages/${child.id}/content`, 'PUT', { content: body }, workspace);
    await f.json('owner', `/api/comments/${child.id}`, 'POST', { text: 'Saved discussion' }, workspace);
    await f.json('owner', `/api/favorites/${child.id}`, 'PUT', undefined, workspace);
    await f.json('owner', `/api/pages/${child.id}/archive`, 'PUT', { archived: true }, workspace);
    const result = await f.json<LibraryTrashResult>('owner', '/api/library/trash', 'POST',
      { ids: [child.id, independent.id, database.id, parent.id, child.id] }, workspace);
    assert.deepEqual(result.trashedIds, [independent.id, parent.id]);
    assert.equal(result.trashIds.length, 2);
    const snapshots = f.db.sqlite.prepare('SELECT page_id,page_meta_json,comments_json FROM trash_meta ORDER BY page_id').all();
    assert.deepEqual(new Set(snapshots.map(({ page_id }) => page_id)), new Set([independent.id, parent.id, child.id, database.id]));
    const childSnapshot = snapshots.find(({ page_id }) => page_id === child.id)!;
    const parentSnapshot = snapshots.find(({ page_id }) => page_id === parent.id)!;
    assert.equal(JSON.parse(String(childSnapshot.page_meta_json))._pageTreeDeletion,
      JSON.parse(String(parentSnapshot.page_meta_json))._pageTreeDeletion);
    assert.match(String(childSnapshot.comments_json), /Saved discussion/);
    assert.equal((await f.req('owner', `/api/pages/${child.id}`, 'GET', undefined, workspace)).status, 404);
    await f.json('owner', `/api/trash/${result.trashIds[1]}/restore`, 'POST', undefined, workspace);
    const restored = await f.json<Page & { content: string; archive: { pageId: string } | null }>('owner', `/api/pages/${child.id}`, 'GET', undefined, workspace);
    assert.equal(restored.content, body);
    assert.equal(restored.parentId, parent.id);
    assert.equal(restored.createdAt, child.createdAt);
    assert.notEqual(restored.archive, null);
    assert.match(JSON.stringify(await f.json('owner', `/api/comments/${child.id}`, 'GET', undefined, workspace)), /Saved discussion/);
    assert.ok((await f.json<{ favorites: string[] }>('owner', '/api/favorites', 'GET', undefined, workspace)).favorites.includes(child.id));
    assert.equal((await f.req('owner', `/api/pages/${database.id}`, 'GET', undefined, workspace)).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${independent.id}`, 'GET', undefined, workspace)).status, 404);
  } finally {
    await f.close();
  }
});

test('bulk page changes reject the whole selection on read-only or foreign pages and keep editor attribution for icons', async () => {
  const f = await fixture();
  const workspace = f.alpha.id;
  try {
    const first = await f.page('owner', workspace, 'First icon');
    const second = await f.page('owner', workspace, 'Second icon');
    const readOnly = await f.page('author', workspace, 'Read only');
    const foreign = await f.page('owner', f.beta.id, 'Foreign icon');
    await f.share('author', readOnly.id, 'owner');
    for (const denied of [readOnly.id, foreign.id]) {
      assert.equal((await f.req('owner', '/api/library/trash', 'POST', { ids: [first.id, denied] }, workspace)).status, 403);
      assert.equal((await f.req('owner', '/api/library/icons', 'PATCH', { ids: [first.id, denied], icon: '⭐' }, workspace)).status, 403);
    }
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM trash_meta').get()?.n, 0);
    assert.equal(f.db.sqlite.prepare('SELECT icon FROM pages_meta WHERE id=?').get(first.id)?.icon, '');
    const ids = [first.id, second.id];
    assert.deepEqual(new Set((await f.json<{ updatedIds: string[] }>('owner', '/api/library/icons', 'PATCH', { ids, icon: '⭐' }, workspace)).updatedIds), new Set(ids));
    for (const id of ids) {
      const row = f.db.sqlite.prepare('SELECT p.icon,e.user_id FROM pages_meta p JOIN page_last_editors e ON e.page_id=p.id WHERE p.id=?').get(id);
      assert.equal(row?.icon, '⭐');
      assert.equal(row?.user_id, 'owner');
    }
    assert.deepEqual((await f.json<{ updatedIds: string[] }>('owner', '/api/library/icons', 'PATCH', { ids, icon: '⭐' }, workspace)).updatedIds, []);
    assert.equal((await f.req('owner', '/api/library/icons', 'PATCH', { ids, icon: '\n' }, workspace)).status, 400);
  } finally {
    await f.close();
  }
});

test('the deleting editor can undo their own Library Trash operation without gaining general Trash access', async () => {
  const f = await fixture();
  const workspace = f.alpha.id;
  try {
    const page = await f.page('author', workspace, 'Editor undo fixture');
    await f.json('author', `/api/pages/${page.id}/sharing/people`, 'POST', { email: 'reader@library.test', permission: 'edit' }, workspace);
    await f.json('author', `/api/pages/${page.id}/content`, 'PUT', { content: 'Original body' }, workspace);
    const { trashIds } = await f.json<LibraryTrashResult>('reader', '/api/library/trash', 'POST', { ids: [page.id] }, workspace);
    assert.equal(trashIds.length, 1);
    assert.equal((await f.req('reader', `/api/trash/${trashIds[0]}/restore`, 'POST', undefined, workspace)).status, 403);
    assert.deepEqual(await f.json('author', '/api/library/trash/restore', 'POST', { trashIds }, workspace), {
      restoredIds: [], remainingTrashIds: trashIds,
    });
    assert.deepEqual(await f.json('reader', '/api/library/trash/restore', 'POST', { trashIds }, workspace), {
      restoredIds: [page.id], remainingTrashIds: [],
    });
    const restored = await f.json<Page & { content: string; permission: string }>('reader', `/api/pages/${page.id}`, 'GET', undefined, workspace);
    assert.equal(restored.content, 'Original body');
    assert.equal(restored.permission, 'edit');
  } finally {
    await f.close();
  }
});

test('adding favorites and forgetting visits apply to the recorded caller and workspace only', async () => {
  const f = await fixture();
  const workspace = f.alpha.id;
  try {
    const first = await f.page('owner', workspace, 'First favorite');
    const second = await f.page('owner', workspace, 'Second favorite');
    const other = await f.page('owner', f.beta.id, 'Elsewhere');
    await f.visit('owner', first.id);
    await f.visit('owner', second.id);
    await f.visit('owner', other.id, f.beta.id);
    await f.share('owner', first.id, 'reader');
    await f.visit('reader', first.id);
    const ids = [second.id, first.id, second.id, other.id];
    await f.json('owner', '/api/library/favorites', 'POST', { ids }, workspace);
    await f.json('owner', '/api/library/favorites', 'POST', { ids }, workspace);
    assert.deepEqual((await f.json<{favorites: string[]}>('owner', '/api/favorites', 'GET', undefined, workspace)).favorites,
      [second.id, first.id]);
    assert.deepEqual((await f.json<{favorites: string[]}>('reader', '/api/favorites', 'GET', undefined, workspace)).favorites, []);
    await f.json('owner', '/api/library/visits', 'DELETE', { ids }, workspace);
    assert.deepEqual((await f.read()).recent, []);
    assert.equal((await f.read('owner', f.beta.id)).recent[0]?.id, other.id);
    assert.equal((await f.read('reader')).recent[0]?.id, first.id);
    assert.equal((await f.req('owner', `/api/pages/${first.id}`, 'GET', undefined, workspace)).status, 200);
  } finally {
    await f.close();
  }
});

test('Library preferences are private to the selected workspace, persist across sessions and merge simultaneous writes', async () => {
  const f = await fixture();
  const path = '/api/library/preferences';
  try {
    assert.equal((await f.req('', '/api/library', 'GET', undefined, f.alpha.id)).status, 401);
    assert.equal((await f.req('owner', '/api/library')).status, 400);
    assert.equal((await f.req('reader', '/api/library', 'GET', undefined, f.beta.id)).status, 403);
    assert.deepEqual(await f.read(), { preferences: {}, recent: [] });
    const patches = [
      { favoriteLimit: 0, sidebarSections: { teamspaces: false } },
      { sidebarSections: { favorites: false, shared: true } },
      { sidebarSections: { private: false } },
    ];
    for (const response of await Promise.all(patches.map((patch) => f.req('owner', path, 'PATCH', patch, f.alpha.id))))
      assert.equal(response.status, 200, await response.clone().text());
    const preferences = { favoriteLimit: 0, sidebarSections: { teamspaces: false, favorites: false, shared: true, private: false } };
    assert.deepEqual((await f.read('second-owner-session')).preferences, preferences);
    assert.deepEqual((await f.read('reader')).preferences, {});
    assert.deepEqual((await f.read('owner', f.beta.id)).preferences, {});
    for (const invalid of [null, { preferredView: 'private' }, { includeArchived: { favorites: true } },
      { sidebarSections: { recents: false } }, { sidebarSections: { private: 'false' } },
      { favoriteLimit: -1 }, { favoriteLimit: 101 }, { favoriteLimit: 3.5 }, { favoriteLimit: null }])
      assert.equal((await f.req('owner', path, 'PATCH', invalid, f.alpha.id)).status, 400);
    assert.deepEqual((await f.read()).preferences, preferences);
  } finally {
    await f.close();
  }
});

test('Library Recents stores live, discoverable page visits in workspace scope and includes archives', async () => {
  const f = await fixture();
  try {
    const own = await f.page('owner', f.alpha.id, 'Owned archive', crypto.randomUUID());
    const shared = await f.page('author', f.alpha.id, 'Direct grant');
    const linkOnly = await f.page('author', f.alpha.id, 'Link only');
    const elsewhere = await f.page('owner', f.beta.id, 'Other workspace');
    await f.share('author', shared.id, 'reader');
    await f.json('author', `/api/pages/${linkOnly.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal((await f.req('reader', `/api/pages/${linkOnly.id}`)).status, 200);
    assert.equal((await f.visit('reader', linkOnly.id)).status, 404);
    assert.equal((await f.visit('owner', elsewhere.id)).status, 404);
    assert.equal((await f.visit('owner', shared.id)).status, 404);
    assert.equal((await f.visit('reader', shared.id)).status, 200);
    assert.deepEqual((await f.read('reader')).recent.map(({ id }) => id), [shared.id]);
    await f.json('author', `/api/pages/${shared.id}/sharing/people/reader`, 'DELETE');
    assert.deepEqual((await f.read('reader')).recent, []);
    assert.equal((await f.visit('reader', shared.id)).status, 404);

    assert.equal((await f.visit('owner', own.id)).status, 200);
    await f.json('owner', `/api/pages/${own.id}/archive`, 'PUT', { archived: true });
    assert.equal((await f.visit('second-owner-session', own.id)).status, 200);
    assert.deepEqual((await f.read('second-owner-session')).recent.map(({ id }) => id), [own.id]);
    assert.deepEqual((await f.read('owner', f.beta.id)).recent, []);
    assert.equal(f.db.sqlite.prepare('SELECT page_created_at FROM library_visits WHERE user_id=? AND page_id=?')
      .get('owner', own.id)?.page_created_at, own.createdAt);

    await f.json('owner', `/api/pages/${own.id}`, 'DELETE');
    const reused = await f.page('owner', f.alpha.id, 'Reused identity', own.id);
    assert.ok(reused.createdAt > own.createdAt);
    assert.deepEqual((await f.read()).recent, []);
    assert.equal((await f.visit('owner', reused.id)).status, 200);
    assert.equal((await f.read()).recent[0]?.id, reused.id);
  } finally {
    await f.close();
  }
});

test('Library keeps the newest visit when many visits share a timestamp', async () => {
  const f = await fixture();
  try {
    const tied = Date.now() + 60_000;
    const insertPage = f.db.sqlite.prepare(`INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at)
      VALUES(?,?,'doc','personal','owner',?,1,1)`);
    const insertVisit = f.db.sqlite.prepare(`INSERT INTO library_visits(user_id,workspace_id,page_id,page_created_at,visited_at)
      VALUES ('owner',?,?,1,?)`);
    f.db.atomic(() => {
      for (let index = 0; index < 100; index++) {
        const id = `history-${String(index).padStart(3, '0')}`;
        insertPage.run(id, id, f.alpha.id);
        insertVisit.run(f.alpha.id, id, tied);
      }
    });
    const newest = await f.page('owner', f.alpha.id, 'Last visit');
    assert.equal((await f.visit('owner', newest.id)).status, 200);
    const { recent } = await f.read();
    assert.equal(recent.length, 100);
    assert.equal(recent[0]?.id, newest.id);
    assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM library_visits WHERE user_id='owner' AND workspace_id=?")
      .get(f.alpha.id)?.n, 100);
  } finally {
    await f.close();
  }
});

test('bulk Library unfavorite is idempotent, workspace-scoped, and private to the caller', async () => {
  const f = await fixture();
  try {
    const selected = await f.page('owner', f.alpha.id, 'Selected favorite');
    const remaining = await f.page('owner', f.alpha.id, 'Keep this favorite');
    const elsewhere = await f.page('owner', f.beta.id, 'Keep other favorite');
    const hidden = await f.page('author', f.alpha.id, 'Legacy unlisted favorite');
    await f.share('owner', selected.id, 'reader');
    await f.json('author', `/api/pages/${hidden.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    for (const item of [selected, remaining, elsewhere, hidden]) await f.json('owner', `/api/favorites/${item.id}`, 'PUT');
    await f.json('reader', `/api/favorites/${selected.id}`, 'PUT');
    const remove = () => f.json<{ favorites: string[] }>('owner', '/api/library/favorites', 'DELETE', {
      ids: [selected.id, selected.id, elsewhere.id, hidden.id],
    }, f.alpha.id);
    for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await remove(), { favorites: [remaining.id] });
    const hasFavorite = (user: string, id: string) => !!f.db.sqlite.prepare('SELECT 1 FROM favorites WHERE user_id=? AND page_id=?').get(user, id);
    assert.equal(hasFavorite('owner', selected.id), false);
    assert.equal(hasFavorite('owner', elsewhere.id), true);
    assert.equal(hasFavorite('owner', hidden.id), true);
    assert.equal(hasFavorite('reader', selected.id), true);
    assert.equal((await f.req('owner', '/api/library/favorites', 'DELETE', { ids: [] }, f.alpha.id)).status, 400);
  } finally {
    await f.close();
  }
});
