import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import type { WorkspaceCopyRequest, WorkspaceCopyResult } from '../../worker/src/lib/workspace-copy-types';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-workspace-copy-'));
  const uploadDirectory = join(directory, 'uploads');
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const host = createHost(db, new FileBucket(uploadDirectory), {
    SESSION_SECRET: 'workspace-copy-test-session-secret-more-than-32',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:user', async (c) => {
    await startSession(c, { userId: c.req.param('user'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies = new Map<string, string>();
  for (const user of ['owner', 'reader']) {
    db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
      VALUES (?,?,?,?,1,1,1)`).run(user, user, user, `${user}@copy.test`);
    const response = await auth.request(`http://localhost/${user}`, undefined, host.bindings);
    cookies.set(user, response.headers.get('set-cookie')!.split(';')[0]!);
  }
  const headers = (actor: string, workspace?: string) => ({
    Cookie: cookies.get(actor) ?? '', ...(workspace && { 'X-Workspace-Id': workspace }),
  });
  const req = (actor: string, path: string, method = 'GET', body?: unknown, workspace?: string) =>
    host.fetch(new Request(`http://localhost${path}`, { method, headers: {
      ...headers(actor, workspace), ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(body !== undefined && { body: JSON.stringify(body) }) }));
  const json = async <T>(actor: string, path: string, method = 'GET', body?: unknown, workspace?: string) => {
    const response = await req(actor, path, method, body, workspace);
    assert.ok(response.ok, await response.clone().text());
    return response.json() as Promise<T>;
  };
  const workspace = (name: string) => json<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name })
    .then(({ workspace }) => workspace);
  const source = await workspace('Original workspace');
  const target = await workspace('Destination workspace');
  const page = (title: string, options: Partial<Page> = {}, workspaceId = source.id) =>
    json<Page>('owner', '/api/pages', 'POST', { title, ...options }, workspaceId);
  const upload = async (bytes: Uint8Array<ArrayBuffer>) => {
    const form = new FormData();
    form.append('file', new File([bytes], 'image.png', { type: 'image/png' }));
    const response = await host.fetch(new Request('http://localhost/api/upload', { method: 'POST', headers: headers('owner', source.id), body: form }));
    assert.ok(response.ok, await response.clone().text());
    return (await response.json() as { url: string }).url;
  };
  const copy = (body: WorkspaceCopyRequest, actor = 'owner') => req(actor, '/api/library/duplicate', 'POST', body, source.id);
  const readPage = (id: string, workspace: string) => json<Page & { content: string }>('owner', `/api/pages/${id}`, 'GET', undefined, workspace);
  return { db, source, target, req, json, copy, page, upload, uploadDirectory, readPage, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('workspace duplication copies a real nested database and its saved attachments, without sharing or mutating the original', async () => {
  const f = await fixture();
  try {
    const root = await f.page('Original book');
    const dbPage = await f.page('Nested database', { parentId: root.id, type: 'database' });
    const endpoint = `/api/database/${dbPage.id}`;
    const createdAt = new Date().toISOString();
    for (const id of ['materialized', 'lazy']) await f.json('owner', endpoint + '/mutate', 'POST', {
      type: 'row.add', row: { id, cells: { title: id }, createdAt, updatedAt: createdAt },
    }, f.source.id);
    const originalLink = crypto.randomUUID();
    const originalViews = await f.json<DbData>('owner', endpoint, 'GET', undefined, f.source.id);
    await f.json('owner', endpoint + '/linked', 'POST', {
      id: originalLink, pageId: root.id, view: { ...originalViews.views[0], id: originalLink, name: 'Saved linked view' },
    }, f.source.id);
    const { pageId: originalRow } = await f.json<{ pageId: string }>('owner', endpoint + '/row/materialized/page');
    const nested = await f.page('Nested below the row', { parentId: originalRow });
    await f.json('owner', `/api/pages/${nested.id}/content`, 'PUT', { content: 'Original nested document' });
    await f.json('owner', `/api/pages/${root.id}/sharing/people`, 'POST', { email: 'reader@copy.test', permission: 'view' });
    await f.json('owner', `/api/comments/${originalRow}`, 'POST', { text: 'Original discussion only' });

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const originalUrl = await f.upload(bytes);
    const body = JSON.stringify([
      { id: 'image', type: 'urlEmbed', props: { url: originalUrl }, content: [], children: [] },
      { id: 'text', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Real row body', styles: {} }], children: [] },
    ]);
    await f.json('owner', `/api/pages/${originalRow}/content`, 'PUT', { content: body });
    const destination = await f.page('Target parent', { scope: 'team', teamId: f.target.defaultTeamId }, f.target.id);
    const request: WorkspaceCopyRequest = { ids: [dbPage.id, root.id], targetWorkspaceId: f.target.id,
      destination: { kind: 'page', pageId: destination.id }, requestId: crypto.randomUUID() };
    const copied = await Promise.all([f.copy(request), f.copy(request)]);
    for (const response of copied) assert.equal(response.status, 200, await response.clone().text());
    const [first, retry] = await Promise.all(copied.map((response) => response.json() as Promise<WorkspaceCopyResult>));
    assert.deepEqual(first, retry);
    assert.equal(first.copies.length, 1);
    assert.equal(first.copies[0]!.sourceId, root.id);
    const newRoot = first.copies[0]!.pageId;
    assert.notEqual(newRoot, root.id);
    const newDatabase = f.db.sqlite.prepare("SELECT id FROM pages_meta WHERE parent_id=? AND type='database'").get(newRoot)?.id;
    assert.ok(newDatabase);
    const newLinkId = f.db.sqlite.prepare('SELECT id FROM linked_database_views WHERE page_id=? AND source_id=?')
      .get(newRoot, newDatabase)?.id;
    assert.ok(newLinkId && newLinkId !== originalLink);
    assert.match((await f.readPage(newRoot, f.target.id)).content, new RegExp(String(newLinkId)));
    const linked = await f.json<{ sourceId: string; data: DbData }>('owner', `/api/database/linked/${newLinkId}`, 'GET', undefined, f.target.id);
    assert.equal(linked.sourceId, newDatabase);
    assert.equal(linked.data.views[0]?.name, 'Saved linked view');
    const clone = await f.json<DbData>('owner', `/api/database/${newDatabase}`, 'GET', undefined, f.target.id);
    assert.deepEqual(clone.rows.map(({ cells }) => cells.title), ['materialized', 'lazy']);
    assert.notEqual(clone.rows[0]?.id, 'materialized');
    assert.equal(clone.rows[1]?.pageId, undefined);
    const newRow = clone.rows[0]!.pageId!;
    assert.notEqual(newRow, originalRow);
    const newRowPage = await f.readPage(newRow, f.target.id);
    assert.match(newRowPage.content, /Real row body/);
    const freshUrl = /\/uploads\/[A-Za-z0-9_-]+\.png/.exec(newRowPage.content)?.[0];
    assert.ok(freshUrl && freshUrl !== originalUrl);
    const asset = await f.req('owner', freshUrl);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await asset.arrayBuffer()), bytes);
    assert.equal((await f.req('', freshUrl)).status, 404);
    assert.equal((await f.req('reader', freshUrl)).status, 404);
    assert.equal((await f.req('reader', `/api/pages/${root.id}`)).status, 200);
    assert.equal((await f.req('reader', `/api/pages/${newRoot}`)).status, 403);
    const freshNested = f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE parent_id=?').get(newRow)?.id;
    assert.match((await f.readPage(String(freshNested), f.target.id)).content, /Original nested document/);
    assert.equal((await f.readPage(newRoot, f.target.id)).parentId, destination.id);
    assert.equal((await f.readPage(originalRow, f.source.id)).content, body);
    assert.deepEqual((await f.json<{ comments: unknown[] }>('owner', `/api/comments/${newRow}`)).comments, []);
    assert.equal(f.db.sqlite.prepare('SELECT workspace_id FROM uploaded_assets WHERE asset_key=?').get(freshUrl.slice(9))?.workspace_id,
      f.target.id);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM uploaded_assets WHERE workspace_id=?').get(f.target.id)?.count, 1);
  } finally { await f.close(); }
});

test('workspace duplication rechecks source bodies atomically and discards staged bytes after a conflict', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const root = await f.page('Diverging source');
    const originalUrl = await f.upload(new Uint8Array([137, 80, 78, 71]));
    const originalBody = JSON.stringify([{ id: 'asset', type: 'urlEmbed', props: { url: originalUrl },
      content: [], children: [] }]);
    await f.json('owner', `/api/pages/${root.id}/content`, 'PUT', { content: originalBody });
    const input: WorkspaceCopyRequest = { ids: [root.id], targetWorkspaceId: f.target.id,
      destination: { kind: 'private' }, requestId: crypto.randomUUID() };
    let changed = false;
    f.db.batch = async (statements) => {
      if (!changed && (statements[0] as unknown as { sql: string } | undefined)?.sql.includes('INSERT INTO workspace_copy_requests')) {
        changed = true;
        f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run('New durable source', root.id);
      }
      return batch(statements);
    };
    const conflict = await f.copy(input);
    f.db.batch = batch;
    assert.equal(changed, true, await conflict.clone().text());
    assert.equal(conflict.status, 409);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM uploaded_assets WHERE workspace_id=?').get(f.target.id)?.count, 0);
    assert.deepEqual(readdirSync(f.uploadDirectory), [originalUrl.slice(9)]);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_copy_requests').get()?.count, 0);
    const completed = await f.copy(input);
    assert.equal(completed.status, 200, await completed.clone().text());
    const { copies } = await completed.json() as WorkspaceCopyResult;
    assert.match((await f.readPage(copies[0]!.pageId, f.target.id)).content, /New durable source/);
    assert.equal((await f.copy({ ...input, destination: { kind: 'teamspace', teamId: f.target.defaultTeamId! } })).status, 409);
  } finally { f.db.batch = batch; await f.close(); }
});


test('a full-access guest cannot duplicate another workspace’s document into a workspace they own', async () => {
  const f = await fixture();
  try {
    const page = await f.page('Shared with full access');
    await f.json('owner', `/api/pages/${page.id}/sharing/people`, 'POST', { email: 'reader@copy.test', permission: 'full' });
    const { workspace } = await f.json<{ workspace: Workspace }>('reader', '/api/workspaces', 'POST', { name: 'Guest owned' });
    assert.equal((await f.req('reader', `/api/pages/${page.id}`, 'GET', undefined, f.source.id)).status, 200);
    const result = await f.copy({ ids: [page.id], targetWorkspaceId: workspace.id,
      destination: { kind: 'private' }, requestId: crypto.randomUUID() }, 'reader');
    assert.equal(result.status, 403, await result.clone().text());
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_copy_requests').get()?.count, 0);
  } finally { await f.close(); }
});

test('workspace duplication into a database merges concurrent copies and preserves materialized row content and portable cells', async () => {
  const f = await fixture();
  try {
    const document = await f.page('Ordinary page');
    const databaseChild = await f.page('Database nested in ordinary page', { parentId: document.id, type: 'database' });
    const original = await f.page('Source database', { type: 'database' });
    const destination = await f.page('Destination database', { type: 'database' }, f.target.id);
    const sourcePath = `/api/database/${original.id}`;
    const targetPath = `/api/database/${destination.id}`;
    const mutate = (path: string, workspaceId: string, mutation: DbMutation) =>
      f.json<DbData>('owner', `${path}/mutate`, 'POST', mutation, workspaceId);
    const readTarget = () => f.json<DbData>('owner', targetPath, 'GET', undefined, f.target.id);
    for (const [path, workspaceId, prefix] of [[sourcePath, f.source.id, 'old'], [targetPath, f.target.id, 'new']] as const) {
      await mutate(path, workspaceId, { type: 'property.add', property: { id: `${prefix}Number`, type: 'number', name: 'Estimate' } });
      await mutate(path, workspaceId, { type: 'property.add', property: { id: `${prefix}File`, type: 'file', name: 'Evidence' } });
      await mutate(path, workspaceId, { type: 'property.add', property: { id: `${prefix}State`, type: 'select', name: 'Phase',
        options: [{ id: `${prefix}Ready`, name: 'Ready', color: 'blue' }] } });
    }
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const upload = await f.upload(bytes);
    const stamp = new Date().toISOString();
    const sourceCells = { title: 'Source item', oldNumber: 0, oldFile: [upload], oldState: 'oldReady' };
    await mutate(sourcePath, f.source.id, { type: 'row.add', row: { id: 'source', cells: sourceCells, createdAt: stamp, updatedAt: stamp } });
    const initial = await mutate(targetPath, f.target.id, { type: 'row.add', row: { id: 'existing', cells: { title: 'Existing target item' },
      createdAt: stamp, updatedAt: stamp } });
    const { pageId: rowPage } = await f.json<{ pageId: string }>('owner', `${sourcePath}/row/source/page`);
    await f.json('owner', `/api/pages/${rowPage}/content`, 'PUT', { content: 'Source item body' }, f.source.id);
    const leaf = await f.page('Document below item', { parentId: rowPage });
    await f.json('owner', `/api/pages/${leaf.id}/content`, 'PUT', { content: 'Source item child body' }, f.source.id);
    const request = (ids: string[]): WorkspaceCopyRequest => ({ ids, targetWorkspaceId: f.target.id,
      destination: { kind: 'database', databaseId: destination.id }, requestId: crypto.randomUUID() });
    const rowRequest = request([rowPage]);
    const documentRequest = request([document.id]);
    async function submit(input: WorkspaceCopyRequest) {
      const response = await f.copy(input);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as WorkspaceCopyResult).copies[0]!;
    }
    const [row, doc, retry] = await Promise.all([submit(rowRequest), submit(documentRequest), submit(rowRequest)]);
    assert.deepEqual(row, retry);
    for (const copy of [row, doc]) {
      assert.ok(copy.rowId && copy.rowId !== copy.pageId && copy.pageId !== copy.sourceId);
      assert.equal((await f.readPage(copy.pageId, f.target.id)).parentId, destination.id);
      const canonical = await f.json<{ pageId: string }>('owner', `${targetPath}/row/${copy.rowId}/page`, 'GET', undefined, f.target.id);
      assert.equal(canonical.pageId, copy.pageId);
    }
    const target = await readTarget();
    assert.equal(target.revision, initial.revision! + 2);
    assert.deepEqual(new Set(target.rows.map(({ id }) => id)), new Set(['existing', row.rowId, doc.rowId]));
    assert.deepEqual(target.rows.find(({ id }) => id === doc.rowId)?.cells, { title: 'Ordinary page' });
    const copiedCells = target.rows.find(({ id }) => id === row.rowId)?.cells;
    assert.equal(copiedCells?.title, 'Source item');
    assert.equal(copiedCells?.newNumber, 0);
    assert.equal(copiedCells?.newState, 'newReady');
    assert.ok(Array.isArray(copiedCells?.newFile));
    const file = String(copiedCells.newFile[0]);
    assert.match(file, /^\/uploads\//);
    assert.notEqual(file, upload);
    assert.deepEqual(new Uint8Array(await (await f.req('owner', file)).arrayBuffer()), bytes);
    assert.equal((await f.req('', file)).status, 404);
    assert.equal((await f.req('reader', file)).status, 404);
    assert.match((await f.readPage(row.pageId, f.target.id)).content, /Source item body/);
    const copiedChild = f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE parent_id=?').get(row.pageId)?.id;
    assert.ok(copiedChild && copiedChild !== leaf.id);
    assert.match((await f.readPage(String(copiedChild), f.target.id)).content, /Source item child body/);
    assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM pages_meta WHERE parent_id=? AND type='database'").get(doc.pageId)?.count, 1);
    const source = await f.json<DbData>('owner', sourcePath, 'GET', undefined, f.source.id);
    assert.deepEqual(source.rows[0]?.cells, sourceCells);
    assert.equal(source.rows[0]?.pageId, rowPage);
    assert.equal((await f.readPage(rowPage, f.source.id)).content, 'Source item body');
    assert.equal((await f.copy(request([document.id, databaseChild.id]))).status, 404);
    assert.equal((await readTarget()).revision, target.revision);
  } finally { await f.close(); }
});

test('workspace duplication into a database rolls back if a materialized source item changes during the copy', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const original = await f.page('Changing database', { type: 'database' });
    const destination = await f.page('Untouched destination', { type: 'database' }, f.target.id);
    const sourcePath = `/api/database/${original.id}`;
    const targetPath = `/api/database/${destination.id}`;
    const stamp = new Date().toISOString();
    await f.json('owner', `${sourcePath}/mutate`, 'POST', {
      type: 'property.add', property: { id: 'estimate', type: 'number', name: 'Estimate' },
    }, f.source.id);
    await f.json('owner', `${sourcePath}/mutate`, 'POST', { type: 'row.add', row: {
      id: 'source', cells: { title: 'Changing item', estimate: 1 }, createdAt: stamp, updatedAt: stamp,
    } }, f.source.id);
    const { pageId } = await f.json<{ pageId: string }>('owner', `${sourcePath}/row/source/page`);
    const initial = await f.json<DbData>('owner', targetPath, 'GET', undefined, f.target.id);
    const input: WorkspaceCopyRequest = { ids: [pageId], targetWorkspaceId: f.target.id,
      destination: { kind: 'database', databaseId: destination.id }, requestId: crypto.randomUUID() };
    let changed = false;
    f.db.batch = async (statements) => {
      if (!changed && (statements[0] as unknown as { sql: string } | undefined)?.sql.includes('INSERT INTO workspace_copy_requests')) {
        changed = true;
        await f.json('owner', `${sourcePath}/mutate`, 'POST', { type: 'row.update', id: 'source', cells: { estimate: 2 } }, f.source.id);
      }
      return batch(statements);
    };
    const conflict = await f.copy(input);
    assert.equal(changed, true);
    assert.equal(conflict.status, 409, await conflict.clone().text());
    assert.deepEqual(await f.json<DbData>('owner', targetPath, 'GET', undefined, f.target.id), initial);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM pages_meta WHERE parent_id=?').get(destination.id)?.count, 0);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM workspace_copy_requests').get()?.count, 0);
    assert.equal((await f.copy(input)).status, 200);
  } finally { f.db.batch = batch; await f.close(); }
});
