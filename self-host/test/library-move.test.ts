import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { RowImportSnapshot } from '../../worker/src/db/library-row-import-history';
import { chartValueKey, EMPTY_CHART_GROUP } from '../../worker/src/lib/database-chart';
import type { DatabaseRowMoveResult, DatabaseRowMoveUndoResult } from '../../worker/src/lib/database-row-move-types';
import type { DbData, DbDeletedProperty, DbMutation, DbRow } from '../../worker/src/lib/database-types';
import { MAX_LIBRARY_MOVE_PAGES, type LibraryMoveDestination, type LibraryMoveRequest, type LibraryMoveResult, type LibraryNestedMoveHistoryResult } from '../../worker/src/lib/library-move-types';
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

test('nesting a page under a database row preserves its subtree through undo and redo', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Personal page');
    const child = await f.page('Child', { parentId: source.id });
    const database = await f.page('Team database', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const rowId = await f.addRow(database.id, 'Target');
    const { pageId } = await f.json<{ pageId: string }>('owner', `/api/database/${database.id}/row/${rowId}/page`);
    const { undoId } = await f.json<LibraryMoveResult>('owner', '/api/library/move', 'POST', {
      ids: [source.id], destination: { kind: 'page', pageId }, rowDestination: { databaseId: database.id, rowId },
    }, f.workspace.id);
    assert.ok(undoId);
    assert.equal((await f.read(source.id)).parentId, pageId);
    for (const [direction, expectedVersion] of [['undo', 0], ['redo', 1]] as const) {
      const result: LibraryNestedMoveHistoryResult = await f.json('owner', '/api/library/move/nested-history', 'POST', {
        undoId, direction, expectedVersion, requestId: crypto.randomUUID(),
      }, f.workspace.id);
      assert.deepEqual(result, { movedIds: [source.id], version: expectedVersion + 1 });
      assert.equal((await f.read(source.id)).parentId, direction === 'undo' ? null : pageId);
      const descendant = await f.read(child.id);
      assert.equal(descendant.parentId, source.id);
      assert.equal(descendant.scope, direction === 'undo' ? 'personal' : 'team');
      assert.equal(descendant.order, child.order);
    }
  } finally { await f.close(); }
});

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
    assert.equal((await f.move([ownMember.id, source.id], f.team, 'member')).status, 404);
    assert.equal((await f.read(ownMember.id, 'member')).scope, 'personal');
    assert.deepEqual(f.activity(), []);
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

test('moving documents into a database appends real rows once with the original bodies, direct shares and subtree', async () => {
  const f = await fixture();
  try {
    const parent = await f.page('Original page title', undefined, 'member');
    const child = await f.page('Original child', { parentId: parent.id }, 'member');
    const peer = await f.page('Second document');
    const target = await f.page('Destination database', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const destination = { kind: 'database', databaseId: target.id } as const;
    await f.json('member', `/api/pages/${parent.id}/sharing/people`, 'POST', { email: 'owner@move.test', permission: 'full' });
    await f.json('member', `/api/pages/${parent.id}/sharing/people`, 'POST', { email: 'guest@move.test', permission: 'view' });
    await f.json('member', `/api/pages/${parent.id}/content`, 'PUT', { content: '# Original document body' });
    await f.json('member', `/api/pages/${child.id}/content`, 'PUT', { content: '# Original child body' });
    const createdAt = new Date().toISOString();
    const before = await f.json<DbData>('owner', `/api/database/${target.id}/mutate`, 'POST', {
      type: 'row.add', row: { id: parent.id, cells: { title: 'Already using matching id' }, createdAt, updatedAt: createdAt },
    });
    const result = await f.moved([child.id, parent.id, peer.id, parent.id], destination);
    assert.deepEqual(result.movedIds, [parent.id, peer.id]);
    assert.deepEqual(result.rows?.map(({ pageId }) => pageId), [parent.id, peer.id]);
    assert.notEqual(result.rows?.[0]?.rowId, parent.id);
    const importedId = result.rows?.[0]?.rowId;
    const data = await f.json<DbData>('owner', `/api/database/${target.id}`);
    assert.equal(data.revision, before.revision + 1);
    assert.deepEqual(data.rows.map(({ cells }) => cells.title),
      ['Already using matching id', parent.title, peer.title]);
    assert.deepEqual(data.rows.slice(1).map(({ pageId }) => pageId), [parent.id, peer.id]);
    assert.equal(data.rows[1]?.createdBy, 'member');
    assert.equal(data.rows[1]?.createdAt, new Date(parent.createdAt).toISOString());
    assert.equal(data.rows[1]?.updatedBy, 'owner');
    const original = await f.read(parent.id, 'guest');
    assert.equal(original.createdAt, parent.createdAt);
    assert.equal(original.ownerId, 'member');
    assert.equal(original.parentId, target.id);
    assert.equal(original.content, '# Original document body');
    assert.equal((await f.read(child.id, 'guest')).parentId, parent.id);
    assert.equal((await f.read(child.id, 'guest')).content, '# Original child body');
    assert.equal((await f.request('guest', `/api/database/${target.id}`)).status, 403);
    const canonical = await f.json<{ pageId: string }>('owner', `/api/database/${target.id}/row/${importedId}/page`);
    assert.equal(canonical.pageId, parent.id);
    assert.deepEqual(await f.moved([child.id, parent.id, peer.id], destination), { movedIds: [], rows: result.rows });
    assert.equal((await f.json<DbData>('owner', `/api/database/${target.id}`)).revision, data.revision);
    assert.deepEqual(f.activity(), [parent.id, peer.id]);
    const editor = f.db.sqlite.prepare('SELECT user_id FROM page_last_editors WHERE page_id=?');
    assert.equal(editor.get(parent.id)?.user_id, 'owner');
    assert.equal(editor.get(child.id)?.user_id, 'member');
    assert.equal(editor.get(target.id)?.user_id, 'owner');
    assert.equal(f.db.sqlite.prepare('SELECT user_id FROM page_creators WHERE page_id=?').get(parent.id)?.user_id, 'member');
  } finally { await f.close(); }
});

test('database move rejects unsupported or unauthorized roots atomically and retries competing row writes', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const source = await f.page('Allowed document');
    const wrongType = await f.page('Cannot import this database as a row', { type: 'database' });
    const target = await f.page('Destination database', { type: 'database' });
    const destination = { kind: 'database', databaseId: target.id } as const;
    const hidden = await f.page('Another workspace database', { type: 'database' }, 'owner', f.alternate.id);
    const memberSource = await f.page('Member source', undefined, 'member');
    await f.addGrant(target.id, 'member');
    assert.equal((await f.move([source.id, wrongType.id], destination)).status, 409);
    assert.equal((await f.move([memberSource.id], destination, 'member')).status, 404);
    assert.equal((await f.move([source.id], { kind: 'database', databaseId: hidden.id })).status, 404);
    assert.equal((await f.read(source.id)).parentId, null);
    assert.deepEqual((await f.json<DbData>('owner', `/api/database/${target.id}`)).rows, []);
    assert.deepEqual(f.activity(), []);

    let raced = false;
    f.db.batch = async (statements) => {
      const first = statements[0] as unknown as { sql?: string } | undefined;
      if (!raced && first?.sql?.includes('UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)')) {
        raced = true;
        await f.addRow(target.id, 'Concurrent row');
      }
      return batch(statements);
    };
    const applied = await f.moved([source.id], destination);
    f.db.batch = batch;
    assert.equal(raced, true);
    assert.deepEqual(applied.movedIds, [source.id]);
    const data = await f.json<DbData>('owner', `/api/database/${target.id}`);
    assert.deepEqual(data.rows.map(({ cells }) => cells.title), ['Concurrent row', source.title]);
    assert.equal(data.rows[1]?.pageId, source.id);
    assert.deepEqual(f.activity(), [source.id]);
    assert.equal((await f.move([source.id, memberSource.id], { kind: 'database', databaseId: wrongType.id })).status, 404);
    assert.equal((await f.move([source.id], { kind: 'database', databaseId: wrongType.id })).status, 409);
    assert.equal((await f.read(source.id)).parentId, target.id);
    assert.deepEqual((await f.json<DbData>('owner', `/api/database/${wrongType.id}`)).rows, []);
  } finally { f.db.batch = batch; await f.close(); }
});

test('database move does not broaden a selected destination scope during retry and rolls back every partial write', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const source = await f.page('Private source');
    const target = await f.page('Private destination', { type: 'database' });
    const destination = { kind: 'database', databaseId: target.id } as const;
    const databaseCommit = (statements: Parameters<typeof f.db.batch>[0]) =>
      (statements[0] as unknown as { sql?: string } | undefined)?.sql?.includes(
        'UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)',
      );
    let changedScope = false;
    f.db.batch = async (statements) => {
      if (!changedScope && databaseCommit(statements)) {
        changedScope = true;
        await f.moved([target.id], f.team);
      }
      return batch(statements);
    };
    const displaced = await f.move([source.id], destination);
    f.db.batch = batch;
    assert.equal(changedScope, true);
    assert.equal(displaced.status, 409);
    assert.equal((await displaced.json() as { code: string }).code, 'databaseChanged');
    assert.equal((await f.read(source.id)).parentId, null);
    const original = await f.json<DbData>('owner', `/api/database/${target.id}`);
    assert.deepEqual(original.rows, []);
    assert.deepEqual(f.activity(), [target.id]);

    let rollbacks = 0;
    f.db.batch = async (statements) => {
      if (!databaseCommit(statements)) return batch(statements);
      rollbacks++;
      // The content CAS and activity writes have run when the asserted page update fails.
      const [persist, editActivity, moveActivity, , ...remaining] = statements;
      return batch([persist!, editActivity!, moveActivity!,
        f.db.prepare('UPDATE pages_meta SET updated_at=updated_at WHERE 0'), ...remaining]);
    };
    const aborted = await f.move([source.id], destination);
    f.db.batch = batch;
    assert.equal(aborted.status, 409);
    assert.ok(rollbacks > 0);
    const unchanged = await f.json<DbData>('owner', `/api/database/${target.id}`);
    assert.equal(unchanged.revision, original.revision);
    assert.deepEqual(unchanged.rows, []);
    assert.equal((await f.read(source.id)).parentId, null);
    assert.deepEqual(f.activity(), [target.id]);
    assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_activity WHERE page_id=? AND kind='databaseEdited'")
      .get(target.id)?.count, 0);
  } finally { f.db.batch = batch; await f.close(); }
});

test('moving rows out keeps page identities, bodies, discussions, and rejects a stale loss confirmation', async () => {
  const f = await fixture();
  try {
    const db = await f.page('Source rows', { type: 'database' });
    const target = await f.page('Destination page');
    const endpoint = `/api/database/${db.id}`;
    const mutate = (operation: unknown) => f.json<DbData>('owner', endpoint + '/mutate', 'POST', operation);
    const row = await f.addRow(db.id, 'Document row');
    const lazy = await f.addRow(db.id, 'Unopened row');
    const { pageId } = await f.json<{ pageId: string }>('owner', endpoint + `/row/${row}/page`);
    const child = await f.page('Child of row', { parentId: pageId });
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Original body' });
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'Discussion to keep' });
    await mutate({ type: 'property.add', property: { id: 'detail', name: 'Details', type: 'text' } });
    await mutate({ type: 'row.update', id: row, cells: { detail: 'Original value' } });
    const operation = { rowIds: [row, lazy], destination: { kind: 'page', pageId: target.id } };
    const move = (confirmation?: string) => f.request('owner', endpoint + '/rows/move', 'POST',
      { ...operation, confirmation }, f.workspace.id);
    const loss = await move();
    assert.equal(loss.status, 409, await loss.clone().text());
    const warning = await loss.json() as { code: string; properties: string[]; confirmation: string };
    assert.equal(warning.code, 'propertyLoss');
    assert.deepEqual(warning.properties, ['Details']);
    await mutate({ type: 'row.update', id: row, cells: { detail: 'Updated value' } });
    const stale = await move(warning.confirmation);
    assert.equal(stale.status, 409);
    const renewed = await stale.json() as typeof warning;
    assert.notEqual(renewed.confirmation, warning.confirmation);
    const moved = await move(renewed.confirmation);
    assert.equal(moved.status, 200, await moved.clone().text());
    const result = await moved.json() as { movedIds: string[]; rows: { sourceRowId: string; pageId: string; rowId?: string }[] };
    assert.equal(result.movedIds[0], pageId);
    assert.deepEqual(result.rows.map(({ sourceRowId }) => sourceRowId), [row, lazy]);
    assert.equal(result.rows[0]?.rowId, undefined);
    assert.equal((await f.read(pageId)).content, '# Original body');
    assert.equal((await f.read(pageId)).parentId, target.id);
    assert.equal((await f.read(child.id)).parentId, pageId);
    assert.equal((await f.read(result.movedIds[1]!)).parentId, target.id);
    assert.match(JSON.stringify(await f.json('owner', `/api/comments/${pageId}`)), /Discussion to keep/);
    assert.deepEqual((await f.json<DbData>('owner', endpoint)).rows, []);
    assert.deepEqual(await (await move()).json(), result);
  } finally { await f.close(); }
});

test('moving database rows remaps compatible property values, expands unlocked schema, and moves matching comment anchors', async () => {
  const f = await fixture();
  try {
    const old = await f.page('Old database', { type: 'database' });
    const target = await f.page('New database', { type: 'database' });
    const from = `/api/database/${old.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const row = await f.addRow(old.id, 'Moved row');
    const { pageId } = await f.json<{ pageId: string }>('owner', from + `/row/${row}/page`);
    await mutate(from, { type: 'property.add', property: { id: 'old_note', name: 'Common notes', type: 'text' } });
    await mutate(from, { type: 'property.add', property: { id: 'old_choice', name: 'Priority', type: 'select',
      options: [{ id: 'old_high', name: 'High', color: 'red' }] } });
    await mutate(from, { type: 'property.add', property: { id: 'weight', name: 'Weight', type: 'number' } });
    const original = await mutate(from, { type: 'row.update', id: row, cells: {
      old_note: 'Keep note', old_choice: 'old_high', weight: 0,
    } });
    await mutate(to, { type: 'property.add', property: { id: 'new_note', name: 'Common notes', type: 'text' } });
    const before = await mutate(to, { type: 'property.add', property: { id: 'new_choice', name: 'Priority', type: 'select',
      options: [{ id: 'new_high', name: 'High', color: 'red' }] } });
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'Note comment', propertyId: 'old_note' });
    const response = await f.request('owner', from + '/rows/move', 'POST', {
      rowIds: [row], destination: { kind: 'database', databaseId: target.id },
    }, f.workspace.id);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json() as { rows: unknown[] }).rows, [{ sourceRowId: row, pageId, rowId: row }]);
    const transferred = await f.json<DbData>('owner', to);
    assert.equal(transferred.revision, before.revision + 1);
    assert.equal(transferred.rows[0]?.createdAt, original.rows[0]?.createdAt);
    assert.equal(transferred.rows[0]?.createdBy, original.rows[0]?.createdBy);
    assert.equal(transferred.schema.properties.find(({ id }) => id === 'weight')?.name, 'Weight');
    assert.deepEqual(transferred.rows[0]?.cells, { title: 'Moved row', new_note: 'Keep note', new_choice: 'new_high', weight: 0 });
    assert.equal((await f.read(pageId)).parentId, target.id);
    const comments = await f.json<{ comments: { propertyId?: string }[] }>('owner', `/api/comments/${pageId}`);
    assert.equal(comments.comments[0]?.propertyId, 'new_note');
    assert.deepEqual((await f.json<DbData>('owner', from)).rows, []);
  } finally { await f.close(); }
});

test('row transfer rolls back unopened pages if the destination body changes', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const source = await f.page('Source database', { type: 'database' });
    const target = await f.page('Destination database', { type: 'database' });
    const path = `/api/database/${source.id}`;
    const parent = await f.addRow(source.id, 'Parent item');
    const child = await f.addRow(source.id, 'Child item');
    const lazy = await f.addRow(source.id, 'Unopened item');
    const mutate = (operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    await mutate({ type: 'database.subItems', enabled: true });
    await mutate({ type: 'row.reparent', id: child, parentRowId: parent });
    const move = (rowIds: string[]) => f.request('owner', path + '/rows/move', 'POST', {
      rowIds, destination: { kind: 'database', databaseId: target.id },
    }, f.workspace.id);
    let raced = false;
    f.db.batch = async (statements) => {
      const first = statements[0] as unknown as { sql?: string } | undefined;
      if (!raced && first?.sql?.includes('UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)') &&
          first.sql.includes('RETURNING page_id')) {
        raced = true;
        await f.addRow(target.id, 'Concurrent destination edit');
      }
      return batch(statements);
    };
    const failed = await move([lazy]);
    f.db.batch = batch;
    assert.equal(raced, true);
    assert.equal(failed.status, 409);
    assert.equal((await failed.json() as { code: string }).code, 'moveChanged');
    const restoredSource = await f.json<DbData>('owner', path);
    assert.deepEqual(restoredSource.rows.map(({ id }) => id), [parent, child, lazy]);
    assert.equal(restoredSource.rows[2]?.pageId, undefined);
    const targetData = await f.json<DbData>('owner', `/api/database/${target.id}`);
    assert.deepEqual(targetData.rows.map(({ cells }) => cells.title), ['Concurrent destination edit']);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS total FROM pages_meta WHERE parent_id=? OR parent_id=?')
      .get(source.id, target.id)?.total, 0);
    assert.deepEqual(f.activity(), []);
    const retried = await move([lazy]);
    assert.equal(retried.status, 200, await retried.clone().text());
  } finally { f.db.batch = batch; await f.close(); }
});

test('database move carries eligible descendants, remaps a colliding parent ID, and keeps an archived branch at the source', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Source hierarchy', { type: 'database' });
    const target = await f.page('Destination hierarchy', { type: 'database' });
    const from = `/api/database/${source.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const parent = await f.addRow(source.id, 'Parent item');
    const child = await f.addRow(source.id, 'Child item');
    const grandchild = await f.addRow(source.id, 'Grandchild item');
    const archived = await f.addRow(source.id, 'Archived branch');
    const skipped = await f.addRow(source.id, 'Under archived branch');
    await mutate(from, { type: 'database.subItems', enabled: true });
    for (const [id, parentRowId] of [[child, parent], [grandchild, child], [archived, parent], [skipped, archived]])
      await mutate(from, { type: 'row.reparent', id, parentRowId });
    const { pageId } = await f.json<{ pageId: string }>('owner', from + `/row/${child}/page`);
    const archivedPage = await f.json<{ pageId: string }>('owner', from + `/row/${archived}/page`);
    await f.json('owner', `/api/pages/${archivedPage.pageId}/archive`, 'PUT', { archived: true });
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Original child body' });
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'Original child discussion' });
    const createdAt = new Date().toISOString();
    await mutate(to, { type: 'row.add', row: { id: parent, cells: { title: 'Colliding target row' }, createdAt, updatedAt: createdAt } });
    const original = await f.json<DbData>('owner', from);
    await mutate(from, { type: 'view.row.move', id: original.views[0]!.id, rowId: parent, beforeId: archived });
    const request = { rowIds: [parent, child], destination: { kind: 'database', databaseId: target.id } };
    const move = (confirmation?: string) =>
      f.request('owner', from + '/rows/move', 'POST', { ...request, confirmation }, f.workspace.id);
    const first = await move();
    assert.equal(first.status, 409, await first.clone().text());
    const warning = await first.json() as { properties: string[]; structure: object; confirmation: string };
    assert.deepEqual(warning.properties, []);
    assert.deepEqual(warning.structure, { hierarchy: 1, dependencies: 0 });
    assert.equal((await f.read(pageId)).parentId, source.id);
    const response = await move(warning.confirmation);
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json() as { rows: Array<{ sourceRowId: string; rowId: string; pageId: string }> };
    assert.deepEqual(result.rows.map(({ sourceRowId }) => sourceRowId), [parent, child, grandchild]);
    const [firstMoved, secondMoved, thirdMoved] = result.rows;
    assert.notEqual(firstMoved?.rowId, parent);
    assert.equal(secondMoved?.pageId, pageId);
    const reached = await f.json<DbData>('owner', to);
    assert.equal(reached.subItemsEnabled, true);
    assert.equal(reached.rows.find(({ id }) => id === secondMoved?.rowId)?.parentRowId, firstMoved?.rowId);
    assert.equal(reached.rows.find(({ id }) => id === thirdMoved?.rowId)?.parentRowId, secondMoved?.rowId);
    const leftover = await f.json<DbData>('owner', from);
    assert.deepEqual(leftover.rows.map(({ id, parentRowId }) => [id, parentRowId]),
      [[archived, undefined], [skipped, archived]]);
    assert.ok(leftover.views[0]?.rowOrder?.every((id) => id === archived || id === skipped));
    assert.equal((await f.read(pageId)).content, '# Original child body');
    assert.match(JSON.stringify(await f.json('owner', `/api/comments/${pageId}`)), /Original child discussion/);
    assert.deepEqual(await (await move()).json(), result);
  } finally { await f.close(); }
});

test('timeline dependencies detach on database transfer, without changing dates or unrelated source or target links', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Source dependencies', { type: 'database' });
    const target = await f.page('Destination dependencies', { type: 'database' });
    const from = `/api/database/${source.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const first = await f.addRow(source.id, 'First selected');
    const second = await f.addRow(source.id, 'Second selected');
    const third = await f.addRow(source.id, 'Third remains');
    const fourth = await f.addRow(source.id, 'Fourth remains');
    const targetLead = await f.addRow(target.id, 'Target predecessor');
    const targetFollow = await f.addRow(target.id, 'Target successor');
    for (const path of [from, to]) await mutate(path, { type: 'property.add', property: { id: 'date', name: 'Date', type: 'date' } });
    const config = { mode: 'none', avoidWeekends: true, startPropertyId: 'date' };
    await mutate(from, { type: 'database.dependencies', config: { ...config, avoidWeekends: false } });
    await mutate(to, { type: 'database.dependencies', config });
    await mutate(from, { type: 'row.update', id: first, cells: { date: '2026-01-10' } });
    await mutate(from, { type: 'row.update', id: second, cells: { date: '2026-01-13' } });
    for (const [id, predecessorId] of [[second, first], [third, second], [fourth, third]])
      await mutate(from, { type: 'row.dependency', id, predecessorId, enabled: true });
    await mutate(to, { type: 'row.dependency', id: targetFollow, predecessorId: targetLead, enabled: true });
    const request = { rowIds: [first, second], destination: { kind: 'database', databaseId: target.id } };
    const move = (confirmation?: string) =>
      f.request('owner', from + '/rows/move', 'POST', { ...request, confirmation }, f.workspace.id);
    const pending = await move();
    assert.equal(pending.status, 409, await pending.clone().text());
    const warning = await pending.json() as { structure: object; confirmation: string };
    assert.deepEqual(warning.structure, { hierarchy: 0, dependencies: 2 });
    const confirmed = await move(warning.confirmation);
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    const reached = await f.json<DbData>('owner', to);
    assert.deepEqual(reached.dependencies, config);
    assert.deepEqual(reached.rows.find(({ id }) => id === targetFollow)?.dependsOn, [targetLead]);
    assert.deepEqual(reached.rows.slice(-2).map((row) => [row.cells.date, row.dependsOn]),
      [['2026-01-10', undefined], ['2026-01-13', undefined]]);
    const left = await f.json<DbData>('owner', from);
    assert.deepEqual(left.rows.map((row) => [row.id, row.dependsOn]), [[third, undefined], [fourth, [third]]]);
  } finally { await f.close(); }
});

test('moving into a locked hierarchy or an ordinary destination confirms flattening and only ordinary destinations leave descendants behind', async () => {
  const f = await fixture();
  try {
    const database = await f.page('Source', { type: 'database' });
    const locked = await f.page('Locked destination', { type: 'database' });
    const normal = await f.page('Ordinary destination');
    const from = `/api/database/${database.id}`, to = `/api/database/${locked.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const first = await f.addRow(database.id, 'Parent for database');
    const firstChild = await f.addRow(database.id, 'Child for database');
    const second = await f.addRow(database.id, 'Parent for ordinary');
    const secondChild = await f.addRow(database.id, 'Child remains in database');
    await mutate(from, { type: 'database.subItems', enabled: true });
    await mutate(from, { type: 'row.reparent', id: firstChild, parentRowId: first });
    await mutate(from, { type: 'row.reparent', id: secondChild, parentRowId: second });
    await mutate(to, { type: 'database.lock', scope: 'everyone', locked: true });
    const move = (id: string, destination: LibraryMoveDestination, confirmation?: string) =>
      f.request('owner', from + '/rows/move', 'POST', { rowIds: [id], destination, confirmation }, f.workspace.id);
    const expectLoss = async (response: Response) => {
      assert.equal(response.status, 409, await response.clone().text());
      const warning = await response.json() as { structure: object; confirmation: string };
      assert.deepEqual(warning.structure, { hierarchy: 1, dependencies: 0 });
      return warning.confirmation;
    };
    const lockedDestination = { kind: 'database', databaseId: locked.id } as const;
    const flatten = await expectLoss(await move(first, lockedDestination));
    const flattened = await move(first, lockedDestination, flatten);
    assert.equal(flattened.status, 200, await flattened.clone().text());
    const target = await f.json<DbData>('owner', to);
    assert.equal(target.subItemsEnabled, undefined);
    assert.equal(target.rows.length, 2);
    assert.ok(target.rows.every((row) => !row.parentRowId));
    const ordinaryDestination = { kind: 'page', pageId: normal.id } as const;
    const detach = await expectLoss(await move(second, ordinaryDestination));
    const detached = await move(second, ordinaryDestination, detach);
    assert.equal(detached.status, 200, await detached.clone().text());
    const moved = await detached.json() as { movedIds: string[] };
    assert.equal(moved.movedIds.length, 1);
    assert.equal((await f.read(moved.movedIds[0]!)).parentId, normal.id);
    assert.deepEqual((await f.json<DbData>('owner', from)).rows.map(({ id, parentRowId }) => [id, parentRowId]),
      [[secondChild, undefined]]);
  } finally { await f.close(); }
});

test('an implicit sub-item owned by another person stays in its team when its parent moves to a personal database', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Team database', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const target = await f.page('Personal destination', { type: 'database' });
    const from = `/api/database/${source.id}`;
    const parent = await f.addRow(source.id, 'Owner parent');
    const memberPage = await f.page('Member document', undefined, 'member');
    await f.json('member', `/api/pages/${memberPage.id}/sharing/people`, 'POST', {
      email: 'owner@move.test', permission: 'full',
    });
    const imported = await f.moved([memberPage.id], { kind: 'database', databaseId: source.id });
    const child = imported.rows?.[0]?.rowId;
    assert.ok(child);
    await f.json('owner', from + '/mutate', 'POST', { type: 'database.subItems', enabled: true });
    await f.json('owner', from + '/mutate', 'POST', { type: 'row.reparent', id: child, parentRowId: parent });
    const move = (confirmation?: string) => f.request('owner', from + '/rows/move', 'POST', {
      rowIds: [parent], destination: { kind: 'database', databaseId: target.id }, confirmation,
    }, f.workspace.id);
    const pending = await move();
    assert.equal(pending.status, 409, await pending.clone().text());
    const warning = await pending.json() as { structure: object; confirmation: string };
    assert.deepEqual(warning.structure, { hierarchy: 1, dependencies: 0 });
    const moved = await move(warning.confirmation);
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.deepEqual((await moved.json() as { rows: Array<{ sourceRowId: string }> }).rows
      .map(({ sourceRowId }) => sourceRowId), [parent]);
    const left = await f.json<DbData>('owner', from);
    assert.deepEqual(left.rows.map(({ id, pageId, parentRowId }) => [id, pageId, parentRowId]),
      [[child, memberPage.id, undefined]]);
    assert.deepEqual(await f.read(memberPage.id, 'member').then(({ parentId, ownerId, scope }) => [parentId, ownerId, scope]),
      [source.id, 'member', 'team']);
  } finally { await f.close(); }
});

test('row move Undo restores source hierarchy, view order, remapped comment anchors and the original item pages', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Undo source', { type: 'database' });
    const target = await f.page('Undo destination', { type: 'database' });
    const from = `/api/database/${source.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const first = await f.addRow(source.id, 'Before');
    const parent = await f.addRow(source.id, 'Parent');
    const child = await f.addRow(source.id, 'Child');
    const last = await f.addRow(source.id, 'After');
    await mutate(from, { type: 'database.subItems', enabled: true });
    await mutate(from, { type: 'row.reparent', id: child, parentRowId: parent });
    await mutate(from, { type: 'database.dependencies', config: { mode: 'none', avoidWeekends: false } });
    await mutate(from, { type: 'row.dependency', id: last, predecessorId: child, enabled: true });
    await mutate(from, { type: 'property.add', property: { id: 'old_note', name: 'Common note', type: 'text' } });
    await mutate(from, { type: 'property.add', property: { id: 'extra', name: 'Extra', type: 'text' } });
    await mutate(to, { type: 'property.add', property: { id: 'new_note', name: 'Common note', type: 'text' } });
    await mutate(from, { type: 'row.update', id: child, cells: { old_note: 'Original note', extra: 'Transferred field' } });
    const before = await f.json<DbData>('owner', from);
    const targetBefore = await f.json<DbData>('owner', to);
    await f.json('owner', from, 'PUT', { ...before, views: before.views.map((view) => ({ ...view, rowOrder: [child, parent] })) });
    const { pageId } = await f.json<{ pageId: string }>('owner', from + `/row/${child}/page`);
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'Existing property discussion', propertyId: 'old_note' });
    const request = { rowIds: [parent], destination: { kind: 'database', databaseId: target.id } };
    const move = (confirmation?: string) => f.request('owner', from + '/rows/move', 'POST', { ...request, confirmation }, f.workspace.id);
    const warning = await move();
    assert.equal(warning.status, 409, await warning.clone().text());
    const { confirmation } = await warning.json() as { confirmation: string };
    const moved = await move(confirmation);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { undoId, movedIds } = await moved.json() as { undoId: string; movedIds: string[] };
    assert.ok(undoId);
    assert.equal(movedIds[1], pageId);
    assert.deepEqual((await f.json<DbData>('owner', from)).views[0]?.rowOrder, []);
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Body edited after the move' });
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'New target discussion', propertyId: 'new_note' });
    const newSourceRow = await f.addRow(source.id, 'Independent new source row');
    const reverse = () => f.request('owner', from + '/rows/move/undo', 'POST', { undoId }, f.workspace.id);
    const undone = await reverse();
    assert.equal(undone.status, 200, await undone.clone().text());
    const outcome = await undone.json() as { restoredIds: string[]; redoId?: string };
    assert.deepEqual(outcome.restoredIds, [parent, child]);
    assert.ok(outcome.redoId);
    assert.deepEqual(await (await reverse()).json(), outcome);
    const restored = await f.json<DbData>('owner', from);
    assert.deepEqual(restored.rows.map(({ id }) => id), [first, parent, child, last, newSourceRow]);
    assert.deepEqual(restored.views[0]?.rowOrder, [child, parent]);
    assert.equal(restored.rows.find(({ id }) => id === child)?.parentRowId, parent);
    assert.deepEqual(restored.rows.find(({ id }) => id === last)?.dependsOn, [child]);
    assert.equal(restored.rows.find(({ id }) => id === child)?.cells.old_note, 'Original note');
    assert.equal((await f.read(pageId)).content, '# Body edited after the move');
    assert.equal((await f.read(pageId)).parentId, source.id);
    const comments = await f.json<{ comments: Array<{ text: string; propertyId: string }> }>('owner', `/api/comments/${pageId}`);
    assert.deepEqual(Object.fromEntries(comments.comments.map(({ text, propertyId }) => [text, propertyId])),
      { 'Existing property discussion': 'old_note', 'New target discussion': 'new_note' });
    const rolledBack = await f.json<DbData>('owner', to);
    assert.deepEqual(rolledBack.schema, targetBefore.schema);
    assert.equal(rolledBack.subItemsEnabled, undefined);
    assert.deepEqual(rolledBack.rows, []);
    assert.equal(f.db.sqlite.prepare('SELECT snapshot_json FROM database_row_move_undo WHERE id=?').get(undoId)?.snapshot_json, '{}');
  } finally { await f.close(); }
});

test('Undo rejects modified moved cells, then retains destination definitions used by unrelated edits', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Source with notes', { type: 'database' });
    const target = await f.page('Target with new work', { type: 'database' });
    const from = `/api/database/${source.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const row = await f.addRow(source.id, 'Moved item');
    await mutate(from, { type: 'property.add', property: { id: 'note', name: 'Notes', type: 'text' } });
    await mutate(from, { type: 'row.update', id: row, cells: { note: 'Previous note' } });
    const moved = await f.json<{ undoId: string; movedIds: string[]; rows: Array<{ rowId: string }> }>('owner', from + '/rows/move',
      'POST', { rowIds: [row], destination: { kind: 'database', databaseId: target.id } }, f.workspace.id);
    assert.ok(moved.undoId);
    await mutate(to, { type: 'row.update', id: moved.rows[0]!.rowId, cells: { note: 'Changed after moving' } });
    const undo = () => f.request('owner', from + '/rows/move/undo', 'POST', { undoId: moved.undoId }, f.workspace.id);
    const rejected = await undo();
    assert.equal(rejected.status, 409);
    assert.deepEqual((await f.json<DbData>('owner', from)).rows, []);
    const stillMoved = await f.json<DbData>('owner', to);
    assert.equal(stillMoved.rows[0]?.cells.note, 'Changed after moving');
    assert.equal((await f.read(moved.movedIds[0]!)).parentId, target.id);
    await mutate(to, { type: 'row.update', id: moved.rows[0]!.rowId, cells: { note: 'Previous note' } });
    const other = await f.addRow(target.id, 'Independent target row');
    await mutate(to, { type: 'row.update', id: other, cells: { note: 'Retain this destination value' } });
    const undone = await undo();
    assert.equal(undone.status, 200, await undone.clone().text());
    const after = await f.json<DbData>('owner', to);
    assert.ok(after.schema.properties.some(({ id }) => id === 'note'));
    assert.deepEqual(after.rows.map(({ id, cells }) => [id, cells.note]), [[other, 'Retain this destination value']]);
  } finally { await f.close(); }
});

test('Undo to a database preserves ordinary-page edits, rechecks disclosure and scopes the receipt to the original mover', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Undo source', { type: 'database' });
    const ordinary = await f.page('Ordinary destination');
    const from = `/api/database/${source.id}`;
    await f.addGrant(source.id, 'member', 'edit');
    const row = await f.addRow(source.id, 'Detached page');
    const { pageId } = await f.json<{ pageId: string }>('owner', from + `/row/${row}/page`);
    const move = (id: string, destination: LibraryMoveDestination) =>
      f.json<{ undoId?: string }>('owner', from + '/rows/move', 'POST', { rowIds: [id], destination }, f.workspace.id);
    const detached = await move(row, { kind: 'page', pageId: ordinary.id });
    assert.ok(detached.undoId);
    const undo = (actor = 'owner') => f.request(actor, from + '/rows/move/undo', 'POST', { undoId: detached.undoId }, f.workspace.id);
    assert.equal((await undo('member')).status, 404);
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# New standalone body' });
    await f.json('owner', `/api/pages/${pageId}`, 'PUT', { title: 'New standalone title' });
    await f.addGrant(source.id, 'guest');
    assert.equal((await undo()).status, 409);
    assert.equal((await f.read(pageId)).parentId, ordinary.id);
    assert.equal((await f.request('guest', `/api/pages/${pageId}`)).status, 403);
    await f.json('owner', `/api/pages/${source.id}/sharing/people/guest`, 'DELETE');
    const undone = await undo();
    assert.equal(undone.status, 200, await undone.clone().text());
    const restored = await f.json<DbData>('owner', from);
    assert.equal(restored.rows[0]?.id, row);
    assert.equal(restored.rows[0]?.cells.title, 'New standalone title');
    assert.equal((await f.read(pageId)).content, '# New standalone body');
    const irreversible = await move(row, { kind: 'private' });
    assert.equal(irreversible.undoId, undefined);
  } finally { await f.close(); }
});

test('named redo carries the same hierarchy and stable destination row IDs across alternating undo history', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Redo source', { type: 'database' });
    const target = await f.page('Redo destination', { type: 'database' });
    const from = `/api/database/${source.id}`, to = `/api/database/${target.id}`;
    const mutate = (path: string, operation: unknown) => f.json<DbData>('owner', path + '/mutate', 'POST', operation);
    const parent = await f.addRow(source.id, 'Parent item');
    const child = await f.addRow(source.id, 'Child item');
    await mutate(from, { type: 'database.subItems', enabled: true });
    await mutate(from, { type: 'row.reparent', id: child, parentRowId: parent });
    await mutate(from, { type: 'property.add', property: { id: 'old_note', name: 'Common note', type: 'text' } });
    await mutate(from, { type: 'property.add', property: { id: 'automatic', name: 'Additional field', type: 'number' } });
    await mutate(to, { type: 'property.add', property: { id: 'new_note', name: 'Common note', type: 'text' } });
    await mutate(from, { type: 'row.update', id: child, cells: { old_note: 'Original note', automatic: 42 } });
    const occupiedAt = new Date().toISOString();
    await mutate(to, { type: 'row.add', row: { id: parent, cells: { title: 'Collision already here' },
      createdAt: occupiedAt, updatedAt: occupiedAt } });
    const { pageId } = await f.json<{ pageId: string }>('owner', from + `/row/${child}/page`);
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'Original thread', propertyId: 'old_note' });
    const move = await f.json<{ undoId: string; rows: Array<{ sourceRowId: string; rowId: string; pageId: string }> }>(
      'owner', from + '/rows/move', 'POST', { rowIds: [parent], destination: { kind: 'database', databaseId: target.id } }, f.workspace.id);
    assert.notEqual(move.rows[0]?.rowId, parent);
    const undo = (undoId: string) => f.json<{ restoredIds: string[]; redoId: string }>(
      'owner', from + '/rows/move/undo', 'POST', { undoId }, f.workspace.id);
    const undone = await undo(move.undoId);
    assert.deepEqual(undone.restoredIds, [parent, child]);
    assert.ok(undone.redoId);
    assert.equal((await f.json<DbData>('owner', to)).schema.properties.some(({ id }) => id === 'automatic'), false);
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Edit between undo and redo' });
    await f.json('owner', `/api/comments/${pageId}`, 'POST', { text: 'New source thread', propertyId: 'old_note' });
    const newSource = await f.addRow(source.id, 'Unrelated source edit');
    const newTarget = await f.addRow(target.id, 'Unrelated target edit');
    const redo = () => f.json<typeof move>('owner', from + '/rows/move/redo', 'POST', { redoId: undone.redoId }, f.workspace.id);
    await mutate(from, { type: 'database.subItems', enabled: false });
    assert.equal((await f.request('owner', from + '/rows/move/redo', 'POST',
      { redoId: undone.redoId }, f.workspace.id)).status, 409);
    await mutate(from, { type: 'database.subItems', enabled: true });
    const repeated = await Promise.all([redo(), redo()]);
    const redone = repeated[0]!;
    assert.deepEqual(repeated[1], redone);
    assert.deepEqual(redone.rows, move.rows);
    assert.notEqual(redone.undoId, move.undoId);
    assert.equal((await f.read(pageId)).content, '# Edit between undo and redo');
    const reached = await f.json<DbData>('owner', to);
    assert.deepEqual(reached.rows.slice(0, 2).map(({ id }) => id), [parent, newTarget]);
    assert.equal(reached.subItemsEnabled, true);
    assert.equal(reached.rows.find(({ id }) => id === redone.rows[1]?.rowId)?.parentRowId, redone.rows[0]?.rowId);
    assert.equal(reached.rows.find(({ id }) => id === redone.rows[1]?.rowId)?.cells.automatic, 42);
    const comments = await f.json<{ comments: Array<{ text: string; propertyId: string }> }>('owner', `/api/comments/${pageId}`);
    assert.deepEqual(Object.fromEntries(comments.comments.map(({ text, propertyId }) => [text, propertyId])),
      { 'Original thread': 'new_note', 'New source thread': 'old_note' });
    const again = await undo(redone.undoId);
    assert.deepEqual(again.restoredIds, [parent, child]);
    assert.notEqual(again.redoId, undone.redoId);
    assert.deepEqual((await f.json<DbData>('owner', from)).rows.map(({ id }) => id), [parent, child, newSource]);
    assert.deepEqual((await f.json<DbData>('owner', to)).rows.map(({ id }) => id), [parent, newTarget]);
    assert.equal((await f.read(pageId)).parentId, source.id);
  } finally { await f.close(); }
});

test('redo declines new sub-items, new source cells and affected permissions before repeating a confirmed ordinary detach', async () => {
  const f = await fixture();
  try {
    const source = await f.page('Source restored history', { type: 'database' });
    const destination = await f.page('Destination page');
    const from = `/api/database/${source.id}`;
    const mutate = (operation: unknown) => f.json<DbData>('owner', from + '/mutate', 'POST', operation);
    const row = await f.addRow(source.id, 'Detached original');
    await mutate({ type: 'database.subItems', enabled: true });
    await mutate({ type: 'property.add', property: { id: 'note', name: 'Private note', type: 'text' } });
    await mutate({ type: 'row.update', id: row, cells: { note: 'Old value' } });
    const destinationInfo = { kind: 'page', pageId: destination.id };
    const transfer = (confirmation?: string) =>
      f.request('owner', from + '/rows/move', 'POST', { rowIds: [row], destination: destinationInfo, confirmation }, f.workspace.id);
    const warning = await transfer();
    assert.equal(warning.status, 409);
    const { confirmation } = await warning.json() as { confirmation: string };
    const moved = await transfer(confirmation);
    const { movedIds, undoId } = await moved.json() as { movedIds: string[]; undoId: string };
    const detachedPage = movedIds[0]!;
    const { redoId } = await f.json<{ redoId: string }>('owner', from + '/rows/move/undo', 'POST', { undoId }, f.workspace.id);
    assert.ok(redoId);
    await f.addGrant(source.id, 'member', 'edit');
    const redo = (actor = 'owner') => f.request(actor, from + '/rows/move/redo', 'POST', { redoId }, f.workspace.id);
    assert.equal((await redo('member')).status, 404);
    assert.equal((await redo()).status, 409);
    await f.json('owner', `/api/pages/${source.id}/sharing/people/member`, 'DELETE');

    const child = await f.addRow(source.id, 'Newly attached row');
    await mutate({ type: 'row.reparent', id: child, parentRowId: row });
    assert.equal((await redo()).status, 409);
    assert.equal((await f.read(detachedPage)).parentId, source.id);
    assert.equal((await f.json<DbData>('owner', from)).rows.find(({ id }) => id === child)?.parentRowId, row);
    await mutate({ type: 'row.reparent', id: child, parentRowId: null });
    await mutate({ type: 'row.update', id: row, cells: { note: 'New value after undo' } });
    assert.equal((await redo()).status, 409);
    assert.equal((await f.json<DbData>('owner', from)).rows.find(({ id }) => id === row)?.cells.note, 'New value after undo');
    await mutate({ type: 'row.update', id: row, cells: { note: 'Old value' } });
    await f.json('owner', `/api/pages/${detachedPage}/content`, 'PUT', { content: '# Keep latest body' });
    const repeated = await redo();
    assert.equal(repeated.status, 200, await repeated.clone().text());
    assert.equal((await f.read(detachedPage)).parentId, destination.id);
    assert.equal((await f.read(detachedPage)).content, '# Keep latest body');
    assert.deepEqual((await f.json<DbData>('owner', from)).rows.map(({ id }) => id), [child]);
    assert.equal(f.db.sqlite.prepare('SELECT snapshot_json FROM database_row_move_redo WHERE id=?').get(redoId)?.snapshot_json, '{}');
  } finally { await f.close(); }
});

test('database-row import history restores the original sidebar position and isolates stale, foreign and replayed writes', async () => {
  const f = await fixture();
  try {
    const folder = await f.page('Folder');
    await f.page('Before', { parentId: folder.id });
    const original = await f.page('Original', { parentId: folder.id });
    await f.page('After', { parentId: folder.id });
    const nested = await f.page('Child', { parentId: original.id });
    const database = await f.page('Target', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const databaseApi = `/api/database/${database.id}`;
    const oldRow = await f.addRow(database.id, 'Existing row');
    await f.json<DbData>('owner', `${databaseApi}/mutate`, 'POST', {
      type: 'property.add', property: { id: 'reference-number', name: 'Reference number', type: 'unique_id' },
    }, f.workspace.id);
    const originalDb = await f.json<DbData>('owner', databaseApi);
    const move = await f.json<LibraryMoveResult>('owner', '/api/library/move', 'POST', {
      ids: [original.id], destination: { kind: 'database', databaseId: database.id },
      placement: { viewId: originalDb.views[0]?.id, position: 'before', rowId: oldRow },
    }, f.workspace.id);
    const receipt = move.rowImportHistory;
    const moved = move.rows?.[0];
    assert.ok(receipt && moved);
    assert.equal(receipt.version, 0);
    assert.equal((await f.read(nested.id)).scope, 'team');

    await f.json('owner', `/api/pages/${original.id}/content`, 'PUT', { content: '# Edits to the original body' });
    await f.json('owner', `${databaseApi}/mutate`, 'POST', { type: 'row.update', id: oldRow, cells: { title: 'Unrelated edit' } }, f.workspace.id);
    const historyApi = '/api/library/move/row-import-history';
    const undo = { ...receipt, direction: 'undo', requestId: 'undo-original' };
    assert.equal((await f.request('member', historyApi, 'POST', undo, f.workspace.id)).status, 404);
    assert.equal((await f.request('owner', historyApi, 'POST', undo, f.alternate.id)).status, 404);

    const references = await f.page('Reference database', { type: 'database' });
    const referenceRow = await f.addRow(references.id, 'Referring row');
    const referenceMutation = `/api/database/${references.id}/mutate`;
    await f.json<DbData>('owner', referenceMutation, 'POST', {
      type: 'property.add', property: { id: 'ref', name: 'Link', type: 'relation', relation: { databaseId: database.id } },
    }, f.workspace.id);
    const setReference = (values: string[]) => f.json<DbData>('owner', referenceMutation, 'POST', {
      type: 'row.update', id: referenceRow, cells: { ref: values },
    }, f.workspace.id);
    await setReference([moved.rowId]);
    assert.equal((await f.request('owner', historyApi, 'POST', undo, f.workspace.id)).status, 409);
    assert.equal((await f.read(original.id)).parentId, database.id);
    await setReference([]);

    const replies = await Promise.all([
      f.request('owner', historyApi, 'POST', undo, f.workspace.id),
      f.request('owner', historyApi, 'POST', { ...undo, requestId: 'concurrent-undo' }, f.workspace.id),
    ]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
    const succeeded = replies[0]?.ok ? undo : { ...undo, requestId: 'concurrent-undo' };
    const applied = await replies.find(({ ok }) => ok)!.json() as LibraryMoveResult;
    assert.deepEqual(await f.json('owner', historyApi, 'POST', succeeded, f.workspace.id), applied);
    assert.deepEqual(applied.rowImportHistory, { id: receipt.id, version: 1 });
    const restored = await f.read(original.id);
    assert.deepEqual([restored.id, restored.parentId, restored.order, restored.scope, restored.content],
      [original.id, folder.id, original.order, 'personal', '# Edits to the original body']);
    assert.deepEqual([(await f.read(nested.id)).parentId, (await f.read(nested.id)).scope], [original.id, 'personal']);
    const undone = await f.json<DbData>('owner', databaseApi);
    assert.deepEqual(undone.rows.map(({ id, cells }) => [id, cells.title]), [[oldRow, 'Unrelated edit']]);
    assert.deepEqual(undone.views[0]?.rowOrder, originalDb.views[0]?.rowOrder);

    const redo = { ...applied.rowImportHistory, direction: 'redo', requestId: 'redo-original' };
    const redone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', redo, f.workspace.id);
    assert.deepEqual(redone.rows, [moved]);
    assert.equal((await f.read(original.id)).parentId, database.id);
    const recreated = await f.json<DbData>('owner', databaseApi);
    assert.deepEqual(recreated.views[0]?.rowOrder, [moved.rowId, oldRow]);
    assert.equal(recreated.rows.find(({ id }) => id === oldRow)?.cells.title, 'Unrelated edit');
    assert.equal(recreated.rows.find(({ id }) => id === moved.rowId)?.uniqueNumber, 2);
    assert.equal((await f.request('owner', historyApi, 'POST', succeeded, f.workspace.id)).status, 409);

    await f.addGrant(original.id, 'guest');
    assert.equal((await f.request('owner', historyApi, 'POST', {
      ...redone.rowImportHistory, direction: 'undo', requestId: 'drifted-undo',
    }, f.workspace.id)).status, 409);
    assert.equal((await f.read(original.id)).parentId, database.id);
    assert.equal((await f.json<DbData>('owner', databaseApi)).revision, recreated.revision);
  } finally { await f.close(); }
});

test('grouped row import updates the explicit reciprocal property through undo and redo', async () => {
  const f = await fixture();
  try {
    const folder = await f.page('Source folder');
    const original = await f.page('Original document', { parentId: folder.id });
    const rejected = await f.page('Another document', { parentId: folder.id });
    await f.json('owner', `/api/pages/${original.id}/content`, 'PUT', { content: '# Existing body' });
    const database = await f.page('Grouped database', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const databaseApi = `/api/database/${database.id}`;
    const readDatabase = () => f.json<DbData>('owner', databaseApi);
    const mutate = (action: DbMutation) => f.json<DbData>('owner', `${databaseApi}/mutate`, 'POST', action, f.workspace.id);
    const related = await f.addRow(database.id, 'Related group row');
    const anchor = await f.addRow(database.id, 'Existing group member');
    const forward = 'outgoing';
    const inverse = 'incoming';
    for (const [id, name] of [[forward, 'Outgoing'], [inverse, 'Incoming']] as const) {
      await mutate({ type: 'property.add', property: { id, name, type: 'relation', relation: { databaseId: database.id } } });
    }
    await mutate({ type: 'row.update', id: anchor, cells: { [forward]: [related] } });
    await mutate({ type: 'row.update', id: related, cells: { [inverse]: [anchor] } });
    const viewId = (await readDatabase()).views[0]!.id;
    await mutate({ type: 'view.update', id: viewId,
      patch: { groupBy: forward, groupSettings: { propertyId: forward, hideEmpty: false } } });

    const raw = () => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(database.id)?.content as string;
    const setPair = (limit?: 1, incomingPeer = forward) => {
      const current = JSON.parse(raw()) as DbData;
      current.schema.properties.find(({ id }) => id === forward)!.relation = { databaseId: database.id, inversePropertyId: inverse };
      current.schema.properties.find(({ id }) => id === inverse)!.relation = {
        databaseId: database.id, inversePropertyId: incomingPeer, ...(limit && { limit }),
      };
      f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(JSON.stringify(current), database.id);
    };
    setPair();
    const moveRequest = (pageId: string): LibraryMoveRequest => ({ ids: [pageId],
      destination: { kind: 'database', databaseId: database.id },
      placement: { viewId, position: 'before', rowId: anchor, group: { propertyId: forward, key: `value:${JSON.stringify(related)}` } },
    });
    const moveApi = '/api/library/move';
    const moved = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', moveRequest(original.id), f.workspace.id);
    const row = moved.rows?.[0];
    assert.ok(row && moved.rowImportHistory);
    assert.equal(row.pageId, original.id);
    const assertLinks = async (imported: boolean) => {
      const data = await readDatabase();
      const target = data.rows.find(({ id }) => id === related)!;
      assert.equal(target.cells[forward], undefined);
      assert.deepEqual(target.cells[inverse], imported ? [anchor, row.rowId] : [anchor]);
      const importedRow = data.rows.find(({ id }) => id === row.rowId);
      assert.deepEqual(importedRow?.cells[forward], imported ? [related] : undefined);
      assert.equal(importedRow?.cells[inverse], undefined);
      assert.equal((await f.read(original.id)).parentId, imported ? database.id : folder.id);
      assert.equal((await f.read(original.id)).content, '# Existing body');
    };
    await assertLinks(true);

    const historyApi = `${moveApi}/row-import-history`;
    const undo = { ...moved.rowImportHistory, direction: 'undo', requestId: 'undo-grouped-import' };
    setPair(undefined, inverse);
    const mismatchedPair = raw();
    assert.equal((await f.request('owner', historyApi, 'POST', undo, f.workspace.id)).status, 409);
    assert.equal((await f.request('owner', moveApi, 'POST', moveRequest(rejected.id), f.workspace.id)).status, 409);
    assert.equal(raw(), mismatchedPair);
    await assertLinks(true);

    setPair();
    const undone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', undo, f.workspace.id);
    assert.deepEqual(undone.rowImportHistory, { id: moved.rowImportHistory.id, version: 1 });
    await assertLinks(false);
    const redo = { ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-grouped-import' };
    setPair(1);
    const occupied = raw();
    assert.equal((await f.request('owner', historyApi, 'POST', redo, f.workspace.id)).status, 409);
    assert.equal((await f.request('owner', moveApi, 'POST', moveRequest(rejected.id), f.workspace.id)).status, 409);
    assert.equal(raw(), occupied);
    assert.equal((await f.read(rejected.id)).parentId, folder.id);
    await assertLinks(false);

    setPair();
    const redone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', redo, f.workspace.id);
    assert.deepEqual(redone.rows, [row]);
    assert.deepEqual(redone.rowImportHistory, { id: moved.rowImportHistory.id, version: 2 });
    await assertLinks(true);
  } finally { await f.close(); }
});

test('external two-way relation groups preserve legacy undo and reject redo without a peer receipt', async () => {
  const f = await fixture();
  try {
    const database = await f.page('Grouped database', { type: 'database' });
    const peer = await f.page('Related database', { type: 'database' });
    const legacy = await f.page('Previously imported document');
    const empty = await f.page('Document for the empty group');
    const independent = await f.page('Document for an ordinary move');
    const databaseApi = `/api/database/${database.id}`;
    const anchor = await f.addRow(database.id, 'Existing member');
    const related = await f.addRow(peer.id, 'Related row');
    const forward = 'outgoing';
    const mutate = (action: DbMutation) => f.json<DbData>('owner', `${databaseApi}/mutate`, 'POST', action, f.workspace.id);
    await mutate({ type: 'property.add', property: { id: forward, name: 'Outgoing', type: 'relation', relation: { databaseId: peer.id } } });
    const configured = await mutate({ type: 'row.update', id: anchor, cells: { [forward]: [related] } });
    const viewId = configured.views[0]!.id;
    await mutate({ type: 'view.update', id: viewId,
      patch: { groupBy: forward, groupSettings: { propertyId: forward, hideEmpty: false } } });
    const destination = { kind: 'database', databaseId: database.id } as const;
    const moveRequest = (pageId: string): LibraryMoveRequest => ({ ids: [pageId], destination,
      placement: { viewId, position: 'before', rowId: anchor, group: { propertyId: forward, key: chartValueKey(related) } },
    });
    const moveApi = '/api/library/move';
    const historyApi = `${moveApi}/row-import-history`;
    const moved = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', moveRequest(legacy.id), f.workspace.id);
    const receipt = moved.rowImportHistory;
    const legacyRowId = moved.rows?.[0]?.rowId;
    assert.ok(receipt && legacyRowId);

    const paired = await mutate({ type: 'property.relationInverse', id: forward, databaseId: peer.id, inverseName: 'Incoming' });
    const relation = paired.schema.properties.find(({ id }) => id === forward)?.relation;
    assert.ok(relation?.inversePropertyId);
    const rawDatabase = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content as string;
    const peerData = JSON.parse(rawDatabase(peer.id)) as DbData;
    const peerRow = peerData.rows.find(({ id }) => id === related)!;
    assert.deepEqual(new Set(peerRow.cells[relation.inversePropertyId] as string[]), new Set([anchor, legacyRowId]));
    // Reproduce a pre-guard paired import receipt and its missing external backlink.
    peerRow.cells[relation.inversePropertyId] = [anchor];
    f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(JSON.stringify(peerData), peer.id);
    const saved = f.db.sqlite.prepare('SELECT snapshot_json FROM library_row_import_history WHERE id=?').get(receipt.id);
    const snapshot = JSON.parse(saved?.snapshot_json as string) as RowImportSnapshot;
    snapshot.properties = [[forward, JSON.stringify(['relation', relation, null])]];
    f.db.sqlite.prepare('UPDATE library_row_import_history SET snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot), receipt.id);

    const beforePeer = rawDatabase(peer.id);

    const undone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', {
      ...receipt, direction: 'undo', requestId: 'undo-pre-guard-import',
    }, f.workspace.id);
    assert.equal((await f.read(legacy.id)).parentId, null);
    const beforeRedo = rawDatabase(database.id);
    const rejectedRedo = await f.request('owner', historyApi, 'POST', {
      ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-pre-guard-import',
    }, f.workspace.id);
    assert.equal(rejectedRedo.status, 409);
    assert.equal((await rejectedRedo.json() as { code: string }).code, 'reciprocalImportUnavailable');
    assert.equal(rawDatabase(database.id), beforeRedo);
    assert.equal(rawDatabase(peer.id), beforePeer);
    assert.equal((await f.read(legacy.id)).parentId, null);

    const emptyMove = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', { ids: [empty.id], destination,
      placement: { viewId, position: 'last', group: { propertyId: forward, key: EMPTY_CHART_GROUP } },
    } satisfies LibraryMoveRequest, f.workspace.id);
    assert.ok(emptyMove.rowImportHistory);
    const emptyUndo = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', {
      ...emptyMove.rowImportHistory, direction: 'undo', requestId: 'undo-empty-external-group-import',
    }, f.workspace.id);
    await f.json('owner', historyApi, 'POST', {
      ...emptyUndo.rowImportHistory, direction: 'redo', requestId: 'redo-empty-external-group-import',
    }, f.workspace.id);
    await f.moved([independent.id], destination);
    assert.equal((await f.read(empty.id)).parentId, database.id);
    assert.equal((await f.read(independent.id)).parentId, database.id);
    const final = JSON.parse(rawDatabase(database.id)) as DbData;
    assert.deepEqual(final.rows.find(({ pageId }) => pageId === empty.id)?.cells[forward], []);
    assert.equal(final.rows.find(({ pageId }) => pageId === independent.id)?.cells[forward], undefined);
    assert.equal(rawDatabase(peer.id), beforePeer);
  } finally { await f.close(); }
});

test('relation group imports accept individually restored fields while their companions stay archived', async () => {
  const f = await fixture();
  try {
    for (const self of [true, false]) {
      const source = await f.page('Source database', { type: 'database' });
      const peer = self ? source : await f.page('Peer database', { type: 'database' });
      const anchor = await f.addRow(source.id, 'Existing member');
      const related = await f.addRow(peer.id, 'Related row');
      const document = await f.page('Document to import');
      const sourceApi = `/api/database/${source.id}`;
      const peerApi = `/api/database/${peer.id}`;
      const mutate = (action: DbMutation) => f.json<DbData>('owner', `${sourceApi}/mutate`, 'POST', action, f.workspace.id);
      const pair = await mutate({ type: 'property.add', property: {
        id: 'outgoing', name: 'Outgoing', type: 'relation', relation: { databaseId: peer.id },
      }, inverseName: 'Incoming' });
      const inverseId = pair.schema.properties.find(({ id }) => id === 'outgoing')?.relation?.inversePropertyId;
      assert.ok(inverseId);
      await mutate({ type: 'row.update', id: anchor, cells: { outgoing: [related] } });
      await mutate({ type: 'property.delete', id: 'outgoing' });
      const restore = async (api: string, propertyId: string) => {
        const { properties } = await f.json<{ properties: DbDeletedProperty[] }>('owner', `${api}/deleted-properties`);
        const archived = properties.find(({ id }) => id === propertyId);
        assert.ok(archived);
        await f.json('owner', `${api}/deleted-properties/${archived.deletionId}/restore`, 'POST', undefined, f.workspace.id);
      };
      await restore(sourceApi, 'outgoing');
      const viewId = pair.views[0]!.id;
      await mutate({ type: 'view.update', id: viewId, patch: { groupBy: 'outgoing' } });
      const moveApi = '/api/library/move';
      const imported = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', {
        ids: [document.id], destination: { kind: 'database', databaseId: source.id },
        placement: { viewId, position: 'before', rowId: anchor,
          group: { propertyId: 'outgoing', key: chartValueKey(related) } },
      } satisfies LibraryMoveRequest, f.workspace.id);
      assert.ok(imported.rowImportHistory && imported.rows?.[0]);
      const rowId = imported.rows[0].rowId;
      const history = `${moveApi}/row-import-history`;
      const undone = await f.json<LibraryMoveResult>('owner', history, 'POST', {
        ...imported.rowImportHistory, direction: 'undo', requestId: 'undo-dormant-relation-import',
      }, f.workspace.id);
      assert.equal((await f.read(document.id)).parentId, null);
      await f.json('owner', history, 'POST', {
        ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-dormant-relation-import',
      }, f.workspace.id);
      const read = (api: string) => f.json<DbData>('owner', api, 'GET', undefined, f.workspace.id);
      assert.deepEqual((await read(sourceApi)).rows.find(({ id }) => id === rowId)?.cells.outgoing, [related]);
      assert.equal((await read(peerApi)).rows.find(({ id }) => id === related)?.cells[inverseId], undefined);
      await restore(peerApi, inverseId);
      assert.deepEqual(new Set((await read(peerApi)).rows.find(({ id }) => id === related)?.cells[inverseId] as string[]),
        new Set([anchor, rowId]));
      assert.equal((await f.read(document.id)).parentId, source.id);
    }
  } finally { await f.close(); }
});

test('external reciprocal group import writes multiple peers atomically and replays only its own links', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const database = await f.page('Grouped source', { type: 'database', scope: 'team', teamId: f.team.teamId });
    const firstPeer = await f.page('Primary relation target', { type: 'database' });
    const secondPeer = await f.page('Secondary relation target', { type: 'database' });
    const document = await f.page('Original document', undefined, 'member');
    await f.json('member', `/api/pages/${document.id}/content`, 'PUT', { content: '# Keep the original body' });
    const anchor = await f.addRow(database.id, 'Existing member of both groups');
    const unrelated = await f.addRow(database.id, 'Unrelated relation member');
    const primary = await f.addRow(firstPeer.id, 'Primary group row');
    const secondary = await f.addRow(secondPeer.id, 'Secondary group row');
    await f.json('owner', `/api/database/${secondPeer.id}/row/${secondary}/page`);
    const mutate = (id: string, action: DbMutation) =>
      f.json<DbData>('owner', `/api/database/${id}/mutate`, 'POST', action, f.workspace.id);
    const pair = async (id: string, targetId: string, name: string) => {
      const data = await mutate(database.id, { type: 'property.add', property: {
        id, name, type: 'relation', relation: { databaseId: targetId },
      }, inverseName: `From ${name}` });
      const inverse = data.schema.properties.find((property) => property.id === id)?.relation?.inversePropertyId;
      assert.ok(inverse);
      return inverse;
    };
    const firstProperty = 'primary-rel';
    const secondProperty = 'secondary-rel';
    const firstInverse = await pair(firstProperty, firstPeer.id, 'Primary');
    const secondInverse = await pair(secondProperty, secondPeer.id, 'Secondary');
    await mutate(database.id, { type: 'row.update', id: anchor, cells: { [firstProperty]: [primary], [secondProperty]: [secondary] } });
    const viewId = 'paired-board';
    await mutate(database.id, { type: 'view.add', view: {
      id: viewId, name: 'Paired Board', type: 'board', groupBy: firstProperty, subGroupBy: secondProperty,
      filters: [], filterMode: 'and', sorts: [], propertyOrder: ['title', firstProperty, secondProperty], hiddenProperties: [], widths: {},
    } });
    for (const page of [database, firstPeer, secondPeer]) await f.addGrant(page.id, 'member', 'edit');

    const peerContent = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content as string;
    const targetLinks = (databaseId: string, rowId: string, propertyId: string) => (JSON.parse(peerContent(databaseId)) as DbData)
      .rows.find(({ id }) => id === rowId)?.cells[propertyId];
    const state = () => [database, firstPeer, secondPeer].map(({ id }) => peerContent(id));
    const moveApi = '/api/library/move';
    const historyApi = `${moveApi}/row-import-history`;
    const placement: LibraryMoveRequest = { ids: [document.id], destination: { kind: 'database', databaseId: database.id },
      placement: { viewId, position: 'before', rowId: anchor,
        group: { propertyId: firstProperty, key: chartValueKey(primary) },
        subgroup: { propertyId: secondProperty, key: chartValueKey(secondary) } },
    };
    const beforeImport = state();
    let racedPermission = false;
    f.db.batch = async (statements) => {
      const first = statements[0] as unknown as { sql?: string } | undefined;
      if (!racedPermission && first?.sql?.includes('SELECT 1 FROM database_move_plan plan')) {
        racedPermission = true;
        f.db.sqlite.prepare("UPDATE page_permissions SET permission='view' WHERE page_id=? AND user_id='member'").run(secondPeer.id);
      }
      return batch(statements);
    };
    const forbidden = await f.request('member', moveApi, 'POST', placement, f.workspace.id);
    f.db.batch = batch;
    assert.ok(racedPermission, await forbidden.clone().text());
    assert.equal(forbidden.status, 403);
    assert.deepEqual(state(), beforeImport);
    assert.equal((await f.read(document.id, 'member')).parentId, null);
    await f.addGrant(secondPeer.id, 'member', 'edit');

    const moved = await f.json<LibraryMoveResult>('member', moveApi, 'POST', placement, f.workspace.id);
    const receipt = moved.rowImportHistory;
    const imported = moved.rows?.[0];
    assert.ok(receipt && imported);
    assert.equal(imported.pageId, document.id);
    const importedState = JSON.parse(peerContent(database.id)) as DbData;
    assert.deepEqual(importedState.rows.find(({ id }) => id === imported.rowId)?.cells, {
      title: document.title, [firstProperty]: [primary], [secondProperty]: [secondary],
    });
    assert.deepEqual(targetLinks(firstPeer.id, primary, firstInverse), [anchor, imported.rowId]);
    assert.deepEqual(targetLinks(secondPeer.id, secondary, secondInverse), [anchor, imported.rowId]);
    assert.equal((await f.read(document.id, 'member')).parentId, database.id);
    await mutate(database.id, { type: 'row.update', id: unrelated, cells: { [firstProperty]: [primary] } });

    const other = await f.page('Unrelated incoming reference', { type: 'database' });
    const otherRow = await f.addRow(other.id, 'Unrelated external row');
    await mutate(other.id, { type: 'property.add', property: { id: 'reference', type: 'relation', name: 'Reference',
      relation: { databaseId: database.id } } });
    await mutate(other.id, { type: 'row.update', id: otherRow, cells: { reference: [imported.rowId] } });
    const undo = { ...receipt, direction: 'undo', requestId: 'undo-external-reciprocal-import' };
    const beforeBlockedUndo = state();
    assert.equal((await f.request('member', historyApi, 'POST', undo, f.workspace.id)).status, 409);
    assert.deepEqual(state(), beforeBlockedUndo);
    assert.equal((await f.read(document.id, 'member')).parentId, database.id);
    await mutate(other.id, { type: 'row.update', id: otherRow, cells: { reference: [] } });

    const undone = await f.json<LibraryMoveResult>('member', historyApi, 'POST', undo, f.workspace.id);
    assert.deepEqual(targetLinks(firstPeer.id, primary, firstInverse), [anchor, unrelated]);
    assert.deepEqual(targetLinks(secondPeer.id, secondary, secondInverse), [anchor]);
    assert.equal((await f.read(document.id, 'member')).parentId, null);
    await f.json('member', `/api/pages/${document.id}/content`, 'PUT', { content: '# Edited after restoring the document' });
    const redo = { ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-external-reciprocal-import' };

    const rawSecond = peerContent(secondPeer.id);
    const staleSecond = JSON.parse(rawSecond) as DbData;
    staleSecond.rows.find(({ id }) => id === secondary)!.createdAt = '2040-01-01T00:00:00.000Z';
    const writeSecond = (content: string) => f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(content, secondPeer.id);
    writeSecond(JSON.stringify(staleSecond));
    const beforeStaleRedo = state();
    assert.equal((await f.request('member', historyApi, 'POST', redo, f.workspace.id)).status, 409);
    assert.deepEqual(state(), beforeStaleRedo);
    writeSecond(rawSecond);

    await mutate(secondPeer.id, { type: 'property.update', id: secondInverse, patch: { relation: { databaseId: database.id, limit: 1 } } });
    const beforeLimitedRedo = state();
    assert.equal((await f.request('member', historyApi, 'POST', redo, f.workspace.id)).status, 409);
    assert.deepEqual(state(), beforeLimitedRedo);
    assert.equal((await f.read(document.id, 'member')).parentId, null);
    await mutate(secondPeer.id, { type: 'property.update', id: secondInverse, patch: { relation: { databaseId: database.id } } });

    const redone = await f.json<LibraryMoveResult>('member', historyApi, 'POST', redo, f.workspace.id);
    assert.deepEqual(redone.rows, [imported]);
    assert.deepEqual(targetLinks(firstPeer.id, primary, firstInverse), [anchor, unrelated, imported.rowId]);
    assert.deepEqual(targetLinks(secondPeer.id, secondary, secondInverse), [anchor, imported.rowId]);
    const committed = state();
    assert.deepEqual(await f.json('member', historyApi, 'POST', redo, f.workspace.id), redone);
    assert.deepEqual(state(), committed);
    const final = await f.read(document.id, 'member');
    assert.deepEqual([final.id, final.parentId, final.content], [document.id, database.id, '# Edited after restoring the document']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('bulk reciprocal group import restores documents from separate folders with one receipt', async () => {
  const f = await fixture();
  try {
    const teamScope = { scope: 'team', teamId: f.team.teamId } as const;
    const database = await f.page('Destination board', { ...teamScope, type: 'database' });
    const peer = await f.page('External related database', { type: 'database' });
    const personalFolder = await f.page('Private origin');
    const teamFolder = await f.page('Team origin', teamScope);
    await f.page('First sibling', { parentId: personalFolder.id });
    const privateDoc = await f.page('Private document', { parentId: personalFolder.id });
    const teamDoc = await f.page('Team document', { parentId: teamFolder.id, ...teamScope });
    const child = await f.page('Nested document', { parentId: privateDoc.id });
    await f.json('owner', `/api/pages/${teamDoc.id}/content`, 'PUT', { content: '# Team body' });
    const anchor = await f.addRow(database.id, 'Existing member of both groups');
    const unrelated = await f.addRow(database.id, 'Unrelated member');
    const localGroup = await f.addRow(database.id, 'Local group');
    const externalGroup = await f.addRow(peer.id, 'External group');
    const mutate = (id: string, action: DbMutation) =>
      f.json<DbData>('owner', `/api/database/${id}/mutate`, 'POST', action, f.workspace.id);
    const externalProperty = 'external';
    const localProperty = 'local';
    const addPair = async (id: string, name: string, relatedId: string) => {
      const data = await mutate(database.id, { type: 'property.add', property: {
        id, name, type: 'relation', relation: { databaseId: relatedId },
      }, inverseName: `${name} backlinks` });
      const inverse = data.schema.properties.find((property) => property.id === id)?.relation?.inversePropertyId;
      assert.ok(inverse);
      return inverse;
    };
    const externalInverse = await addPair(externalProperty, 'External', peer.id);
    const localInverse = await addPair(localProperty, 'Local', database.id);
    await mutate(database.id, { type: 'row.update', id: anchor, cells: { [externalProperty]: [externalGroup], [localProperty]: [localGroup] } });
    const viewId = 'bulk-paired-board';
    await mutate(database.id, { type: 'view.add', view: { id: viewId, name: 'Paired Board', type: 'board',
      groupBy: externalProperty, subGroupBy: localProperty, filterMode: 'and', filters: [], sorts: [],
      propertyOrder: ['title', externalProperty, localProperty], hiddenProperties: [], widths: {} } });

    const readRaw = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content as string;
    const data = (id: string) => JSON.parse(readRaw(id)) as DbData;
    const links = () => [data(peer.id).rows.find(({ id }) => id === externalGroup)?.cells[externalInverse],
      data(database.id).rows.find(({ id }) => id === localGroup)?.cells[localInverse]];
    const scope = async (id: string) => {
      const page = await f.read(id);
      return [page.parentId, page.scope, page.teamId, page.order];
    };
    const originals = await Promise.all([scope(teamDoc.id), scope(privateDoc.id), scope(child.id)]);
    const request: LibraryMoveRequest = { ids: [teamDoc.id, privateDoc.id], destination: { kind: 'database', databaseId: database.id },
      placement: { viewId, position: 'before', rowId: anchor,
        group: { propertyId: externalProperty, key: chartValueKey(externalGroup) },
        subgroup: { propertyId: localProperty, key: chartValueKey(localGroup) } },
    };
    const moveApi = '/api/library/move';
    const historyApi = `${moveApi}/row-import-history`;
    await mutate(peer.id, { type: 'property.update', id: externalInverse, patch: { relation: { databaseId: database.id, limit: 1 } } });
    const limited = [readRaw(database.id), readRaw(peer.id)];
    assert.equal((await f.request('owner', moveApi, 'POST', request, f.workspace.id)).status, 409);
    assert.deepEqual([readRaw(database.id), readRaw(peer.id)], limited);
    assert.deepEqual(await Promise.all([scope(teamDoc.id), scope(privateDoc.id), scope(child.id)]), originals);
    await mutate(peer.id, { type: 'property.update', id: externalInverse, patch: { relation: { databaseId: database.id } } });

    const imported = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', request, f.workspace.id);
    assert.ok(imported.rows && imported.rowImportHistory);
    assert.deepEqual(imported.rows.map(({ pageId }) => pageId), request.ids);
    const rowIds = imported.rows.map(({ rowId }) => rowId);
    const assertOrder = (imported: boolean) => assert.deepEqual(data(database.id).views.find(({ id }) => id === viewId)?.rowOrder,
      imported ? [...rowIds, anchor, unrelated, localGroup] : undefined);
    assertOrder(true);
    assert.deepEqual(links(), [[anchor, ...rowIds], [anchor, ...rowIds]]);
    for (const page of [teamDoc, privateDoc]) assert.equal((await f.read(page.id)).parentId, database.id);
    assert.equal((await f.read(child.id)).scope, 'team');
    await mutate(database.id, { type: 'row.update', id: unrelated, cells: { [externalProperty]: [externalGroup], [localProperty]: [localGroup] } });

    const undo = { ...imported.rowImportHistory, direction: 'undo', requestId: 'undo-bulk-reciprocal-group-import' };
    await f.addGrant(personalFolder.id, 'guest');
    const changedImpact = [readRaw(database.id), readRaw(peer.id)];
    assert.equal((await f.request('owner', historyApi, 'POST', undo, f.workspace.id)).status, 409);
    assert.deepEqual([readRaw(database.id), readRaw(peer.id)], changedImpact);
    for (const page of [teamDoc, privateDoc]) assert.equal((await f.read(page.id)).parentId, database.id);
    await f.json('owner', `/api/pages/${personalFolder.id}/sharing/people/guest`, 'DELETE');

    const undone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', undo, f.workspace.id);
    assert.deepEqual(undone.movedIds, request.ids);
    assertOrder(false);
    assert.deepEqual(links(), [[anchor, unrelated], [anchor, unrelated]]);
    assert.deepEqual(await Promise.all([scope(teamDoc.id), scope(privateDoc.id), scope(child.id)]), originals);
    await f.json('owner', `/api/pages/${privateDoc.id}/content`, 'PUT', { content: '# Edited before redo' });

    const redo = { ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-bulk-reciprocal-group-import' };
    const redone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', redo, f.workspace.id);
    assert.deepEqual(redone.rows, imported.rows);
    assertOrder(true);
    assert.deepEqual(links(), [[anchor, unrelated, ...rowIds], [anchor, unrelated, ...rowIds]]);
    assert.equal((await f.read(teamDoc.id)).content, '# Team body');
    assert.equal((await f.read(privateDoc.id)).content, '# Edited before redo');
    assert.deepEqual(await f.json('owner', historyApi, 'POST', redo, f.workspace.id), redone);
  } finally { await f.close(); }
});

test('maximum reciprocal import batches origin checks and excludes a previously imported document from history', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const database = await f.page('Bulk database', { type: 'database' });
    const peer = await f.page('External database', { type: 'database' });
    const anchor = await f.addRow(database.id, 'Existing group member');
    const related = await f.addRow(peer.id, 'External group row');
    const mutate = (action: DbMutation) => f.json<DbData>('owner', `/api/database/${database.id}/mutate`, 'POST', action, f.workspace.id);
    await mutate({ type: 'property.add', property: { id: 'ref', name: 'Reference', type: 'relation', relation: { databaseId: peer.id } },
      inverseName: 'Backlinks' });
    const data = await mutate({ type: 'row.update', id: anchor, cells: { ref: [related] } });
    const viewId = data.views[0]!.id;
    await mutate({ type: 'view.update', id: viewId, patch: { groupBy: 'ref', groupSettings: { propertyId: 'ref', hideEmpty: false } } });

    const destination = { kind: 'database', databaseId: database.id } as const;
    const existing = await f.page('Already imported');
    const prior = (await f.moved([existing.id], destination)).rows?.[0];
    assert.ok(prior);
    const origins: Array<{ pageId: string; parentId: string }> = [];
    for (let index = 1; index < MAX_LIBRARY_MOVE_PAGES; index++) {
      const folder = await f.page(`Origin ${index}`);
      const document = await f.page(`Document ${index}`, { parentId: folder.id });
      origins.push({ pageId: document.id, parentId: folder.id });
    }
    const freshIds = origins.map(({ pageId }) => pageId);
    const moveApi = '/api/library/move';
    const request: LibraryMoveRequest = { ids: [existing.id, ...freshIds], destination,
      placement: { viewId, position: 'before', rowId: anchor, group: { propertyId: 'ref', key: chartValueKey(related) } },
    };
    const moved = await f.json<LibraryMoveResult>('owner', moveApi, 'POST', request, f.workspace.id);
    assert.ok(moved.rows && moved.rowImportHistory);
    assert.deepEqual(moved.movedIds, freshIds);
    assert.deepEqual(moved.rows[0], prior);
    assert.deepEqual(await f.json<LibraryMoveResult>('owner', moveApi, 'POST', request, f.workspace.id), { movedIds: [], rows: moved.rows });

    const preflightSizes: number[] = [];
    f.db.batch = async (statements) => {
      const first = statements[0] as unknown as { sql?: string } | undefined;
      if (first?.sql?.includes('SELECT destination.parent_id AS id,destination.scope,destination.team_id AS teamId'))
        preflightSizes.push(statements.length);
      return batch(statements);
    };
    const historyApi = `${moveApi}/row-import-history`;
    const undone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', {
      ...moved.rowImportHistory, direction: 'undo', requestId: 'undo-maximum-reciprocal-import',
    }, f.workspace.id);
    assert.deepEqual(undone.movedIds, freshIds);
    assert.equal((await f.read(existing.id)).parentId, database.id);
    for (const { pageId, parentId } of origins) assert.equal((await f.read(pageId)).parentId, parentId);
    const redone = await f.json<LibraryMoveResult>('owner', historyApi, 'POST', {
      ...undone.rowImportHistory, direction: 'redo', requestId: 'redo-maximum-reciprocal-import',
    }, f.workspace.id);
    assert.deepEqual(redone.rows, moved.rows.slice(1));
    assert.deepEqual(preflightSizes, [freshIds.length, 1]);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('row moves use a live owned data source directly and can restore a row into it', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const source = await f.page('From regular database', { type: 'database' });
    const host = await f.page('Host with a secondary source', { type: 'database' });
    const ownedId = crypto.randomUUID();
    await f.json('owner', `/api/database/${host.id}/owned-sources`, 'POST', { id: ownedId }, f.workspace.id);
    const folder = await f.page('Plain folder');
    const unregistered = await f.page('Unregistered database child', { type: 'database' });
    f.db.sqlite.prepare('UPDATE pages_meta SET parent_id=? WHERE id=?').run(host.id, unregistered.id);
    type DestinationPage = Page & { rowMoveDestination?: 'ownedSource' | 'retiredPrimary'; children: DestinationPage[] };
    const list = () => f.json<{ tree: { personal: DestinationPage[] } }>('owner', '/api/pages', 'GET', undefined, f.workspace.id);
    const hostEntry = (await list()).tree.personal.find(({ id }) => id === host.id)!;
    assert.equal(hostEntry.children.find(({ id }) => id === ownedId)?.rowMoveDestination, 'ownedSource');
    assert.equal(hostEntry.children.find(({ id }) => id === unregistered.id)?.rowMoveDestination, undefined);

    const originalRowId = await f.addRow(source.id, 'Original row');
    const { pageId } = await f.json<{ pageId: string }>('owner', `/api/database/${source.id}/row/${originalRowId}/page`);
    await f.json('owner', `/api/pages/${pageId}/content`, 'PUT', { content: '# Original document' });
    const route = (databaseId: string) => `/api/database/${databaseId}/rows/move`;
    const sourceMove = (destination: LibraryMoveDestination) => f.request('owner', route(source.id), 'POST', {
      rowIds: [originalRowId], destination,
    }, f.workspace.id);
    const destination = { kind: 'database', databaseId: ownedId } as const;
    assert.equal((await sourceMove({ kind: 'page', pageId: ownedId })).status, 404);
    assert.equal((await sourceMove({ kind: 'database', databaseId: unregistered.id })).status, 404);
    f.db.sqlite.prepare('INSERT INTO database_retired_primary_sources(host_id,host_created_at) VALUES (?,?)').run(host.id, host.createdAt);
    assert.equal((await list()).tree.personal.find(({ id }) => id === host.id)?.rowMoveDestination, 'retiredPrimary');
    assert.equal((await sourceMove({ kind: 'database', databaseId: host.id })).status, 404);

    const viewerSource = await f.page('Viewer-owned rows', { type: 'database' }, 'member');
    const now = new Date().toISOString();
    const viewerRowId = 'viewer-owned-source-row';
    await f.json('member', `/api/database/${viewerSource.id}/mutate`, 'POST', { type: 'row.add', row: {
      id: viewerRowId, cells: { title: 'Read-only destination test' }, createdAt: now, updatedAt: now,
    } }, f.workspace.id);
    await f.addGrant(host.id, 'member', 'view');
    const forbidden = await f.request('member', route(viewerSource.id), 'POST', { rowIds: [viewerRowId], destination }, f.workspace.id);
    assert.equal(forbidden.status, 404);

    const rawDb = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content;
    const before = [rawDb(source.id), rawDb(ownedId), rawDb(host.id)];
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('library_row_placement_changed'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM database_owned_sources WHERE source_id=?').run(ownedId);
      }
      return batch(statements);
    };
    const changed = await sourceMove(destination);
    f.db.batch = batch;
    assert.equal(changed.status, 409, await changed.clone().text());
    assert.ok(raced);
    assert.deepEqual([rawDb(source.id), rawDb(ownedId), rawDb(host.id)], before);
    assert.equal((await f.read(pageId)).parentId, source.id);
    f.db.sqlite.prepare('INSERT INTO database_owned_sources(source_id,host_id) VALUES (?,?)').run(ownedId, host.id);

    const moved = await sourceMove(destination);
    assert.ok(moved.ok, await moved.clone().text());
    const receipt = await moved.json() as DatabaseRowMoveResult;
    assert.ok(receipt.undoId);
    assert.deepEqual(receipt.rows, [{ sourceRowId: originalRowId, pageId, rowId: originalRowId }]);
    assert.equal((await f.read(pageId)).parentId, ownedId);
    assert.equal(rawDb(host.id), before[2]);
    const undone = await f.json<DatabaseRowMoveUndoResult>('owner', `${route(source.id)}/undo`, 'POST', { undoId: receipt.undoId }, f.workspace.id);
    assert.ok(undone.redoId);
    assert.equal((await f.read(pageId)).parentId, source.id);
    await f.json('owner', `${route(source.id)}/redo`, 'POST', { redoId: undone.redoId }, f.workspace.id);

    const toFolder = await f.json<DatabaseRowMoveResult>('owner', route(ownedId), 'POST', {
      rowIds: [originalRowId], destination: { kind: 'page', pageId: folder.id },
    }, f.workspace.id);
    assert.ok(toFolder.undoId);
    assert.equal((await f.read(pageId)).parentId, folder.id);
    await f.json('owner', `${route(ownedId)}/undo`, 'POST', { undoId: toFolder.undoId }, f.workspace.id);
    const restored = await f.read(pageId);
    assert.deepEqual([restored.id, restored.parentId, restored.content], [pageId, ownedId, '# Original document']);
    assert.equal(rawDb(host.id), before[2]);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});
