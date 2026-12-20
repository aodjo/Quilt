import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { pageArchiveExistsSql, setPageArchive } from '../../worker/src/db/page-archives';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import type { PageArchiveStatus } from '../../worker/src/lib/page-archive-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-page-archives-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const users = ['owner', 'editor', 'viewer'];
  for (const id of users) db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
    VALUES(?,?,?,?,1,1,1)`).run(id, id, id, `${id}@archive.test`);
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'page-archive-testing-secret-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies = new Map<string, string>();
  for (const id of users) cookies.set(id,
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers.get('set-cookie')!.split(';')[0]!);
  const request = (id: string, url: string, method = 'GET', data?: unknown, workspaceId?: string) =>
    host.fetch(new Request(`http://localhost${url}`, { method, headers: {
      cookie: cookies.get(id) ?? '', ...(workspaceId && { 'X-Workspace-Id': workspaceId }),
      ...(data !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(data !== undefined && { body: JSON.stringify(data) }) }));
  const json = async <T>(id: string, url: string, method = 'GET', data?: unknown, workspaceId?: string) => {
    const response = await request(id, url, method, data, workspaceId);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const space = (await json<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name: 'Archive' })).workspace;
  const create = (title: string, props: { parentId?: string; type?: 'database'; creationId?: string } = {}) =>
    json<Page>('owner', '/api/pages', 'POST', { title, ...props }, space.id);
  const share = (id: string, user: string, permission: string) => json('owner', `/api/pages/${id}/sharing/people`, 'POST', {
    email: `${user}@archive.test`, permission,
  });
  const toggle = async (id: string, archived: boolean, actor = 'owner') =>
    (await json<{ archive: PageArchiveStatus | null }>(actor, `/api/pages/${id}/archive`, 'PUT', { archived })).archive;
  const read = async (id: string, actor = 'owner') =>
    (await json<{ archive: PageArchiveStatus | null }>(actor, `/api/pages/${id}/archive`)).archive;
  return { db, space, json, request, create, share, toggle, read, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('page Archive is a permission-scoped inherited marker, preserving document content and existing access', async () => {
  const f = await fixture();
  try {
    const parent = await f.create('Archive parent');
    const child = await f.create('Inherited child', { parentId: parent.id });
    const independent = await f.create('Separate marker', { parentId: parent.id });
    await f.share(parent.id, 'editor', 'edit');
    await f.share(child.id, 'viewer', 'view');
    await f.json('owner', `/api/pages/${parent.id}/content`, 'PUT', { content: '# Original body' });
    const original = f.db.sqlite.prepare('SELECT content,updated_at FROM page_content WHERE page_id=?').get(parent.id);
    const history = await f.json('owner', `/api/history/${parent.id}`);
    const independentArchive = await f.toggle(independent.id, true);

    const marker = await f.toggle(parent.id, true, 'editor');
    assert.ok(marker);
    assert.equal(marker.pageId, parent.id);
    assert.equal(marker.actorName, 'editor');
    assert.equal(marker.canUnarchive, true);
    assert.deepEqual(await f.toggle(parent.id, true), marker);
    assert.deepEqual(await f.read(child.id), { ...marker, inherited: true, canUnarchive: false });
    assert.deepEqual(await f.read(child.id, 'viewer'), {
      pageId: child.id, archivedAt: marker.archivedAt, inherited: true, canUnarchive: false,
    });
    assert.equal((await f.request('viewer', `/api/pages/${child.id}/archive`, 'PUT', { archived: false })).status, 403);
    assert.equal((await f.request('owner', `/api/pages/${child.id}/archive`, 'PUT', { archived: 'no' })).status, 400);
    assert.equal((await f.toggle(child.id, false))?.pageId, parent.id);
    assert.equal((await f.toggle(child.id, true))?.pageId, parent.id);
    assert.equal((await f.json<{ archive: PageArchiveStatus }>('viewer', `/api/pages/${child.id}`)).archive.pageId, child.id);
    assert.equal((await f.request('viewer', `/api/pages/${parent.id}`)).status, 403);
    assert.deepEqual(f.db.sqlite.prepare('SELECT content,updated_at FROM page_content WHERE page_id=?').get(parent.id), original);
    assert.deepEqual(await f.json('owner', `/api/history/${parent.id}`), history);

    assert.equal(await f.toggle(parent.id, false), null);
    assert.equal(await f.read(child.id), null);
    assert.deepEqual(await f.read(independent.id), independentArchive);
    assert.equal(f.db.sqlite.prepare(`SELECT ${pageArchiveExistsSql('p.id')} AS archived FROM pages_meta p WHERE p.id=?`)
      .get(independent.id)?.archived, 1);
    assert.equal((await f.request('viewer', `/api/pages/${child.id}`)).status, 200);
  } finally {
    await f.close();
  }
});

test('Archive survives Trash restoration and cannot follow a reused page ID', async () => {
  const f = await fixture();
  try {
    const creationId = crypto.randomUUID();
    const page = await f.create('Archived generation', { creationId });
    const marker = await f.toggle(page.id, true);
    const trash = async () => {
      await f.json('owner', `/api/pages/${page.id}`, 'DELETE');
      return String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(page.id)!.trash_id);
    };
    const first = await trash();
    assert.equal((await f.request('owner', `/api/pages/${page.id}/archive`)).status, 404);
    await f.json('owner', `/api/trash/${first}/restore`, 'POST');
    assert.deepEqual(await f.read(page.id), marker);

    const original = await trash();
    const replacement = await f.create('Reused ID', { creationId });
    assert.ok(replacement.createdAt > page.createdAt);
    assert.equal(await f.read(replacement.id), null);
    assert.equal(await setPageArchive(f.db.binding(), page, 'owner', true), false);
    assert.equal(await f.read(replacement.id), null);
    const replacementMarker = await f.toggle(replacement.id, true);
    await f.json('owner', `/api/trash/${original}`, 'DELETE');
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM page_archives WHERE page_id=? AND page_created_at=?')
      .get(page.id, page.createdAt), undefined);
    assert.deepEqual(await f.read(replacement.id), replacementMarker);
  } finally {
    await f.close();
  }
});

test('database transport projects direct archived rows, including a row opened lazily', async () => {
  const f = await fixture();
  try {
    const database = await f.create('Archive rows', { type: 'database' });
    const url = `/api/database/${database.id}`;
    const get = () => f.json<DbData>('owner', url);
    const mutate = (action: DbMutation) => f.json<DbData>('owner', `${url}/mutate`, 'POST', action);
    const now = new Date().toISOString();
    for (const id of ['archivable', 'ordinary']) await mutate({ type: 'row.add',
      row: { id, cells: { title: id }, createdAt: now, updatedAt: now },
    });
    const { pageId } = await f.json<{ pageId: string }>('owner', `${url}/row/archivable/page`);
    await f.toggle(database.id, true);
    assert.equal((await get()).archivedRowIds, undefined);
    assert.equal((await f.read(pageId))?.inherited, true);
    await f.toggle(database.id, false);
    await f.toggle(pageId, true);
    assert.equal((await f.read(pageId))?.inherited, undefined);
    const withArchive = await get();
    assert.deepEqual(withArchive.archivedRowIds, ['archivable']);
    assert.deepEqual(withArchive.rows.map(({ id }) => id), ['archivable', 'ordinary']);
    assert.equal((await f.request('owner', `/api/pages/${pageId}`)).status, 200);
    await f.json('owner', url, 'PUT', { ...withArchive, archivedRowIds: ['ordinary'] });
    assert.deepEqual((await get()).archivedRowIds, ['archivable']);
    await f.toggle(pageId, false);
    assert.equal((await get()).archivedRowIds, undefined);
  } finally {
    await f.close();
  }
});
