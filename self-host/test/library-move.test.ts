import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { DbData, DbRow } from '../../worker/src/lib/database-types';
import type { LibraryMoveDestination, LibraryMoveResult } from '../../worker/src/lib/library-move-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-library-move-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'library-move-test-secret-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies = new Map<string, string>();
  for (const actor of ['owner', 'member', 'guest']) {
    db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
      VALUES(?,?,?,?,1,1,1)`).run(actor, actor, actor, `${actor}@move.test`);
    const response = await auth.request(`http://localhost/${actor}`, undefined, host.bindings);
    cookies.set(actor, response.headers.get('set-cookie')!.split(';')[0]!);
  }
  const request = (actor: string, path: string, method = 'GET', body?: unknown, workspace?: string) =>
    host.fetch(new Request(`http://localhost${path}`, { method, headers: {
      cookie: cookies.get(actor) ?? '', ...(workspace && { 'X-Workspace-Id': workspace }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
  const json = async <T>(actor: string, path: string, method = 'GET', body?: unknown, workspace?: string) => {
    const response = await request(actor, path, method, body, workspace);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const createWorkspace = async (name: string) => (await json<{ workspace: Workspace }>(
    'owner', '/api/workspaces', 'POST', { name },
  )).workspace;
  const workspace = await createWorkspace('Move workspace');
  const alternate = await createWorkspace('Other workspace');
  db.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'member','member',1)").run(workspace.id);
  db.sqlite.prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'member',1)").run(workspace.defaultTeamId!);
  const team = { kind: 'teamspace', teamId: workspace.defaultTeamId! } as const;
  type NewPage = Partial<Pick<Page, 'scope' | 'teamId' | 'parentId' | 'type' | 'wrappedKey'>>;
  const page = (title: string, options?: NewPage, actor = 'owner', space = workspace.id) =>
    json<Page>(actor, '/api/pages', 'POST', { title, ...options }, space);
  const move = (ids: string[], destination: LibraryMoveDestination, actor = 'owner', space = workspace.id) =>
    request(actor, '/api/library/move', 'POST', { ids, destination }, space);
  const moved = (ids: string[], destination: LibraryMoveDestination) =>
    json<LibraryMoveResult>('owner', '/api/library/move', 'POST', { ids, destination }, workspace.id);
  const read = (id: string, actor = 'owner') => json<Page & { content: string }>(actor, `/api/pages/${id}`);
  const addRow = async (id: string, title: string) => {
    const createdAt = new Date().toISOString();
    const row: DbRow = { id: crypto.randomUUID(), cells: { title }, createdAt, updatedAt: createdAt };
    await json<DbData>('owner', `/api/database/${id}/mutate`, 'POST', { type: 'row.add', row }, workspace.id);
    return row.id;
  };
  const addGrant = (id: string, recipient: string, permission = 'view') =>
    json('owner', `/api/pages/${id}/sharing/people`, 'POST', { email: `${recipient}@move.test`, permission }, workspace.id);
  const activity = () =>
    db.sqlite.prepare("SELECT page_id AS pageId FROM workspace_activity WHERE kind='pageMoved' ORDER BY rowid").all().map(({ pageId }) => pageId);
  return { db, workspace, alternate, team, request, json, page, move, moved, read, addRow, addGrant, activity, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('Library bulk move preserves document and database-row identities and atomically changes inherited access', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Original document');
    const child = await f.page('Child document', { parentId: source.id });
    const database = await f.page('Working database', { parentId: source.id, type: 'database' });
    const rowId = await f.addRow(database.id, 'Existing database item');
    const { pageId: rowPageId } = await f.json<{ pageId: string }>('owner', `/api/database/${database.id}/row/${rowId}/page`);
    const peer = await f.page('Peer page');
    const existingTeamRoot = await f.page('Destination', { scope: 'team', teamId: f.team.teamId });
    await f.json('owner', `/api/pages/${child.id}/content`, 'PUT', { content: '# Nested content' });
    await f.json('owner', `/api/pages/${rowPageId}/content`, 'PUT', { content: '# Existing item body' });
    await f.addGrant(child.id, 'guest');
    assert.equal((await f.request('member', `/api/pages/${child.id}`)).status, 403);
    assert.deepEqual(await f.moved([peer.id, child.id, source.id, peer.id], f.team), { movedIds: [peer.id, source.id] });
    assert.deepEqual(f.activity(), [peer.id, source.id]);
    assert.deepEqual(await f.moved([source.id, peer.id], f.team), { movedIds: [] });
    const [movedSource, movedPeer, movedChild, movedDb, movedRow] = await Promise.all(
      [source.id, peer.id, child.id, database.id, rowPageId].map((id) => f.read(id)),
    );
    for (const page of [movedSource, movedPeer, movedChild, movedDb, movedRow])
      assert.deepEqual([page.scope, page.teamId, page.ownerId], ['team', f.team.teamId, 'owner']);
    assert.ok(movedPeer.order > existingTeamRoot.order && movedSource.order > movedPeer.order);
    assert.equal(movedChild.parentId, source.id);
    assert.equal(movedDb.parentId, source.id);
    assert.equal(movedRow.parentId, database.id);
    assert.equal(movedRow.content, '# Existing item body');
    assert.equal((await f.read(child.id, 'member')).content, '# Nested content');
    assert.equal((await f.read(child.id, 'guest')).content, '# Nested content');
    const readDatabase = await f.json<DbData>('member', `/api/database/${database.id}`);
    assert.equal(readDatabase.rows[0]?.pageId, rowPageId);
    assert.equal((await f.move([rowPageId], f.team)).status, 409);
    assert.equal((await f.move([peer.id], { kind: 'page', pageId: rowPageId })).status, 404);
    assert.equal((await f.move([peer.id, source.id], { kind: 'page', pageId: child.id })).status, 409);
    assert.equal((await f.read(peer.id)).parentId, null);
    assert.deepEqual(await f.moved([source.id, peer.id], { kind: 'page', pageId: existingTeamRoot.id }),
      { movedIds: [source.id, peer.id] });
    const newParent = await f.read(source.id);
    assert.equal(newParent.parentId, existingTeamRoot.id);
    assert.equal(newParent.createdAt, source.createdAt);
    assert.equal((await f.read(child.id, 'guest')).parentId, source.id);
  } finally { await f.close(); }
});

test('Library rejects an entire unauthorized move and clears only live page sharing for explicit Private moves', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Owner source');
    const child = await f.page('Owner child', { parentId: source.id });
    const other = await f.page('Other workspace', undefined, 'owner', f.alternate.id);
    const ownMember = await f.page('Member-owned source', undefined, 'member');
    await f.addGrant(source.id, 'member', 'edit');
    await f.addGrant(child.id, 'guest');
    await f.json('owner', `/api/pages/${child.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal((await f.move([ownMember.id, source.id], f.team, 'member')).status, 403);
    assert.equal((await f.read(ownMember.id, 'member')).scope, 'personal');
    assert.equal((await f.move([source.id, other.id], f.team)).status, 404);
    assert.equal((await f.read(source.id)).scope, 'personal');
    assert.deepEqual(f.activity(), []);
    assert.equal((await f.move([source.id], f.team, '')).status, 401);

    assert.deepEqual(await f.moved([source.id], f.team), { movedIds: [source.id] });
    await f.page('Another owner', { scope: 'team', teamId: f.team.teamId, parentId: source.id }, 'member');
    assert.equal((await f.move([source.id], { kind: 'private' })).status, 409);
    assert.equal((await f.read(source.id)).scope, 'team');
    assert.equal((await f.read(child.id, 'guest')).scope, 'team');

    const alreadyPersonal = await f.page('Shared page at personal root');
    const descendant = await f.page('Shared child at personal root', { parentId: alreadyPersonal.id });
    await f.addGrant(alreadyPersonal.id, 'member');
    await f.json('owner', `/api/pages/${descendant.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    const previousOrder = alreadyPersonal.order;
    assert.deepEqual(await f.moved([alreadyPersonal.id], { kind: 'private' }), { movedIds: [alreadyPersonal.id] });
    assert.equal((await f.read(alreadyPersonal.id)).order, previousOrder);
    assert.equal((await f.request('member', `/api/pages/${alreadyPersonal.id}`)).status, 403);
    assert.equal((await f.request('member', `/api/pages/${descendant.id}`)).status, 403);
    assert.deepEqual(await f.moved([alreadyPersonal.id], { kind: 'private' }), { movedIds: [] });

    const privateChild = await f.page('Still shared inside private');
    await f.addGrant(privateChild.id, 'member');
    await f.moved([privateChild.id], { kind: 'page', pageId: alreadyPersonal.id });
    assert.equal((await f.read(privateChild.id, 'member')).parentId, alreadyPersonal.id);
    assert.deepEqual(f.activity(), [source.id, alreadyPersonal.id, privateChild.id]);
  } finally { await f.close(); }
});

test('Library scope changes reject stale ordinary writes and retry lazy row materialization in the new scope', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const creationParent = await f.page('Creation parent');
    const reorderParent = await f.page('Reorder parent');
    const toReorder = await f.page('Page being reordered');
    const database = await f.page('Materialization database', { type: 'database' });
    const row = await f.addRow(database.id, 'Unopened row');
    const interleave = (predicate: (sql: string) => boolean, id: string) => {
      let raced = false;
      f.db.batch = async (statements) => {
        const first = statements[0] as unknown as { sql?: string } | undefined;
        if (!raced && first?.sql && predicate(first.sql)) {
          raced = true;
          assert.deepEqual(await f.moved([id], f.team), { movedIds: [id] });
        }
        return batch(statements);
      };
      return () => { f.db.batch = batch; assert.equal(raced, true); };
    };

    let cleanup = interleave((sql) => sql.includes('AS parent_guard'), creationParent.id);
    assert.equal((await f.request('owner', '/api/pages', 'POST', {
      title: 'Stale creation', parentId: creationParent.id,
    }, f.workspace.id)).status, 409);
    cleanup();
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE parent_id=?').get(creationParent.id)?.n, 0);

    cleanup = interleave((sql) => sql.includes('UPDATE pages_meta SET parent_id'), reorderParent.id);
    assert.equal((await f.request('owner', `/api/pages/${toReorder.id}/reorder`, 'PUT', {
      parentId: reorderParent.id, order: 0,
    }, f.workspace.id)).status, 409);
    cleanup();
    assert.equal((await f.read(toReorder.id)).parentId, null);

    cleanup = interleave((sql) => sql.includes('UPDATE page_content SET content=?,updated_at=?'), database.id);
    const { pageId } = await f.json<{ pageId: string }>('owner', `/api/database/${database.id}/row/${row}/page`);
    cleanup();
    const opened = await f.read(pageId);
    assert.deepEqual([opened.parentId, opened.scope, opened.teamId], [database.id, 'team', f.team.teamId]);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE parent_id=?').get(database.id)?.n, 1);
  } finally { f.db.batch = batch; await f.close(); }
});

test('after a Library move, Trash restores ordinary children to their original scope and retains displaced database rows in Trash', async () => {
  const f = await fixture();
  const originalBatch = f.db.batch.bind(f.db);
  try {
    const parent = await f.page('Former private parent');
    const child = await f.page('Discarded private document', { parentId: parent.id });
    await f.json('owner', `/api/pages/${child.id}/content`, 'PUT', { content: '# Keep this private' });
    await f.json('owner', `/api/pages/${child.id}`, 'DELETE');
    const trashOf = (id: string) => String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(id)?.trash_id);
    const restore = (id: string) => f.request('owner', `/api/trash/${trashOf(id)}/restore`, 'POST', undefined, f.workspace.id);

    // Move the parent between the restore preflight and its atomic write.
    let movedParent = false;
    f.db.batch = async (statements) => {
      if (!movedParent && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes("json('trash_parent_changed')"))) {
        movedParent = true;
        assert.deepEqual(await f.moved([parent.id], f.team), { movedIds: [parent.id] });
      }
      return originalBatch(statements);
    };
    const restored = await restore(child.id);
    assert.equal(restored.status, 200, await restored.clone().text());
    f.db.batch = originalBatch;
    assert.equal(movedParent, true);
    assert.deepEqual(await f.read(child.id).then(({ parentId, scope, content }) => [parentId, scope, content]),
      [null, 'personal', '# Keep this private']);
    assert.equal((await f.request('member', `/api/pages/${child.id}`)).status, 403);

    const database = await f.page('Former private database', { type: 'database' });
    const row = await f.addRow(database.id, 'Discarded item');
    const { pageId } = await f.json<{ pageId: string }>('owner', `/api/database/${database.id}/row/${row}/page`);
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Item content' });
    await f.json('owner', `/api/pages/${pageId}`, 'DELETE');
    const rowTrash = trashOf(pageId);
    await f.moved([database.id], f.team);
    const blocked = await restore(pageId);
    assert.equal(blocked.status, 409);
    assert.equal(trashOf(pageId), rowTrash);
    assert.equal((await f.request('owner', `/api/pages/${pageId}`)).status, 404);
    assert.deepEqual((await f.json<DbData>('owner', `/api/database/${database.id}`)).rows, []);
    await f.moved([database.id], { kind: 'private' });
    const recovered = await restore(pageId);
    assert.equal(recovered.status, 200, await recovered.clone().text());
    const originalRow = await f.read(pageId);
    assert.deepEqual([originalRow.parentId, originalRow.scope, originalRow.content], [database.id, 'personal', '# Item content']);
  } finally { f.db.batch = originalBatch; await f.close(); }
});
