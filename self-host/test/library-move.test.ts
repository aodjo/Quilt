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

test('row transfer rejects logical sub-items and rolls back unopened pages if the destination body changes', async () => {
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
    const protectedSelection = await move([parent, child, lazy]);
    assert.equal(protectedSelection.status, 409);
    assert.equal((await protectedSelection.json() as { code: string }).code, 'rowStructure');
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
