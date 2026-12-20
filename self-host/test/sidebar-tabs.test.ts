import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import type { SidebarChange, SidebarLayout } from '../../worker/src/lib/sidebar-types';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-sidebar-tabs-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'sidebar-pins-test-secret-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const session = async (id: string) =>
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers.get('set-cookie')!.split(';')[0]!;
  const cookies = new Map<string, string>();
  for (const id of ['owner', 'reader', 'outsider']) {
    db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
      VALUES(?,?,?,?,1,1,1)`).run(id, id, id, `${id}@sidebar.test`);
    cookies.set(id, await session(id));
  }
  cookies.set('owner-also', await session('owner'));
  const req = (actor: string, path: string, method = 'GET', body?: unknown, workspaceId?: string) => host.fetch(
    new Request(`http://localhost${path}`, { method, headers: {
      Cookie: cookies.get(actor) ?? '', ...(workspaceId && { 'X-Workspace-Id': workspaceId }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    }, ...(body !== undefined && { body: JSON.stringify(body) }) }),
  );
  const json = async <T>(actor: string, path: string, method = 'GET', body?: unknown, workspaceId?: string) => {
    const response = await req(actor, path, method, body, workspaceId);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const workspace = async (name: string) => (await json<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name })).workspace;
  const alpha = await workspace('Alpha');
  const beta = await workspace('Beta');
  db.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'reader','member',1)").run(alpha.id);
  const sidebar = '/api/sidebar';
  const read = (actor = 'owner', space = alpha.id) => json<SidebarLayout>(actor, sidebar, 'GET', undefined, space);
  const change = (operation: SidebarChange, actor = 'owner', space = alpha.id) => json<SidebarLayout>(actor, sidebar, 'PATCH', operation, space);
  const page = (title: string, type: Page['type'] = 'doc', workspaceId = alpha.id, creationId?: string) =>
    json<Page>('owner', '/api/pages', 'POST', { title, type, creationId }, workspaceId);
  const mutate = (id: string, operation: DbMutation) => json<DbData>('owner', `/api/database/${id}/mutate`, 'POST', operation, alpha.id);
  const source = (id: string) => json<DbData>('owner', `/api/database/${id}`, 'GET', undefined, alpha.id);
  const share = (id: string) => json('owner', `/api/pages/${id}/sharing/people`, 'POST', { email: 'reader@sidebar.test', permission: 'view' });
  const revoke = (id: string) => json('owner', `/api/pages/${id}/sharing/people/reader`, 'DELETE');
  const archive = (id: string, archived: boolean) => json('owner', `/api/pages/${id}/archive`, 'PUT', { archived });
  return { alpha, beta, change, read, req, json, page, mutate, source, share, revoke, archive, db, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('sidebar tabs are personal and durable, and concurrent commands preserve unrelated settings', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.req('', '/api/sidebar')).status, 401);
    assert.equal((await f.req('owner', '/api/sidebar')).status, 400);
    assert.equal((await f.req('outsider', '/api/sidebar', 'GET', undefined, f.alpha.id)).status, 403);
    assert.equal((await f.req('owner', '/api/sidebar', 'PATCH', { type: 'tab.delete', id: 'home' }, f.alpha.id)).status, 400);
    assert.deepEqual(await f.read(), { tabs: [{ id: 'home', pins: [] }] });
    const databases = await Promise.all([f.page('Source A', 'database'), f.page('Source B', 'database')]);
    const [first, second] = databases;
    const [firstData, secondData] = await Promise.all([f.source(first.id), f.source(second.id)]);
    const firstTarget = { kind: 'database', databaseId: first.id, viewId: firstData.defaultViewId } as const;
    const secondTarget = { kind: 'database', databaseId: second.id, viewId: secondData.defaultViewId } as const;
    const addedTabs = await Promise.all(Array.from({ length: 6 }, (_, index) => f.req('owner', '/api/sidebar', 'PATCH', {
      type: 'tab.add', id: `tab-${index}`, name: `Tab ${index}`,
    }, f.alpha.id)));
    assert.equal(addedTabs.filter(({ status }) => status === 200).length, 5);
    assert.equal(addedTabs.filter(({ status }) => status === 409).length, 1);
    const initial = await f.read('owner-also');
    const activeTab = initial.tabs[1]!.id;
    const otherTab = initial.tabs[2]!.id;
    await Promise.all([
      f.change({ type: 'tab.rename', id: activeTab, name: '  Work  ' }),
      f.change({ type: 'pin.add', tabId: activeTab, target: firstTarget }, 'owner-also'),
      f.change({ type: 'pin.add', tabId: activeTab, target: secondTarget }),
    ]);
    const tab = (await f.read('owner-also')).tabs.find(({ id }) => id === activeTab)!;
    assert.equal(tab.name, 'Work');
    assert.equal(tab.pins.length, 2);
    const original = tab.pins.find(({ databaseId }) => databaseId === first.id)!;
    const other = tab.pins.find(({ databaseId }) => databaseId === second.id)!;
    const moved = await f.change({ type: 'tab.move', id: otherTab, beforeId: activeTab });
    assert.deepEqual(moved.tabs.slice(0, 3).map(({ id }) => id), ['home', otherTab, activeTab]);
    await f.change({ type: 'pin.move', tabId: activeTab, pinId: other.id, beforeId: original.id });
    await Promise.all([
      f.change({ type: 'pin.update', tabId: activeTab, pinId: original.id, patch: { label: ' My shortcut ', itemLimit: 15 } }),
      f.change({ type: 'pin.update', tabId: activeTab, pinId: original.id, patch: { hidePageIcon: true } }, 'owner-also'),
    ]);
    const changed = (await f.read()).tabs[2]!.pins;
    assert.deepEqual(changed.map(({ id }) => id), [other.id, original.id]);
    assert.deepEqual(changed[1], { ...original, label: 'My shortcut', itemLimit: 15, hidePageIcon: true });
    assert.equal((await f.req('owner', '/api/sidebar', 'PATCH', {
      type: 'pin.update', tabId: activeTab, pinId: original.id, patch: { itemLimit: 17 },
    }, f.alpha.id)).status, 400);
    assert.deepEqual(await f.read('owner', f.beta.id), { tabs: [{ id: 'home', pins: [] }] });
    assert.deepEqual(await f.read('reader'), { tabs: [{ id: 'home', pins: [] }] });
    await f.change({ type: 'pin.delete', tabId: activeTab, pinId: original.id });
    await f.change({ type: 'tab.delete', id: activeTab });
    const final = await f.read();
    assert.ok(!final.tabs.some(({ id }) => id === activeTab));
    assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM sidebar_layouts WHERE user_id<>'owner'").get()?.count, 0);
  } finally { await f.close(); }
});

test('pins resolve current readable saved-view metadata, reject unsupported settings, and replace an unavailable slot safely', async () => {
  const f = await fixture();
  try {
    const db = await f.page('Product', 'database');
    const data = await f.source(db.id);
    const view = data.views[0]!;
    const secret = 'Row text must stay out of sidebar API';
    const createdAt = new Date().toISOString();
    const withRow = await f.mutate(db.id, { type: 'row.add', row: {
      id: 'row-secret', cells: { title: secret }, createdAt, updatedAt: createdAt,
    } });
    assert.equal(withRow.rows[0]?.cells.title, secret);
    const pin = (viewId: string, databaseId = db.id, actor = 'reader') =>
      f.req(actor, '/api/sidebar', 'PATCH', { type: 'pin.add', tabId: 'home', target: {
        kind: 'database', databaseId, viewId,
      } }, f.alpha.id);
    await f.json('owner', `/api/pages/${db.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal((await pin(view.id)).status, 404);
    await f.share(db.id);
    const add = await pin(view.id);
    assert.equal(add.status, 200, await add.clone().text());
    assert.match(add.headers.get('cache-control')!, /no-store/);
    const first = (await add.json() as SidebarLayout).tabs[0]!.pins[0]!;
    assert.equal(first.databaseName, 'Product');
    assert.equal(first.name, view.name);
    assert.ok(!JSON.stringify(await f.read('reader')).includes(secret));
    assert.deepEqual((await (await pin(view.id)).json() as SidebarLayout).tabs[0]!.pins, [first]);
    const elsewhere = await f.page('Out of workspace', 'database', f.beta.id);
    assert.equal((await pin(view.id, elsewhere.id, 'owner')).status, 404);
    await f.mutate(db.id, { type: 'view.update', id: view.id, patch: { name: 'New label', groupBy: 'title' } });
    assert.deepEqual((await f.read('reader')).tabs[0]!.pins[0], { ...first, name: 'New label', previewAvailable: false });
    assert.equal((await pin(view.id, db.id, 'owner')).status, 404);
    await f.mutate(db.id, { type: 'view.update', id: view.id, patch: { groupBy: '' } });
    const [viewB, viewC, viewD] = ['view-b', 'view-c', 'view-d'];
    for (const id of [viewB, viewC, viewD]) await f.mutate(db.id, { type: 'view.add', view: { ...view, id } });
    for (const id of [viewB, viewC]) {
      const response = await pin(id);
      assert.equal(response.status, 200, await response.clone().text());
    }
    assert.equal((await pin(viewD)).status, 409);
    await f.archive(db.id, true);
    assert.deepEqual((await f.read('reader')).tabs[0], { id: 'home', pins: [], pinCount: 3 });
    assert.equal((await pin(viewD)).status, 404);
    await f.archive(db.id, false);
    assert.equal((await f.read('reader')).tabs[0]!.pins.length, 3);
    await f.mutate(db.id, { type: 'view.delete', id: viewB });
    assert.equal((await f.read('reader')).tabs[0]!.pinCount, 3);
    const replacement = await pin(viewD);
    assert.equal(replacement.status, 200, await replacement.clone().text());
    const current = (await f.read('reader')).tabs[0]!;
    assert.deepEqual(current.pins.map(({ viewId }) => viewId), [view.id, viewC, viewD]);
    assert.equal(current.pins[0]?.id, first.id);
    assert.equal(current.pinCount, undefined);
    await f.revoke(db.id);
    assert.deepEqual((await f.read('reader')).tabs[0], { id: 'home', pins: [], pinCount: 3 });
  } finally { await f.close(); }
});

test('linked sidebar pins require ordinary source and exact live host-block access', async () => {
  const f = await fixture();
  try {
    const db = await f.page('Source title', 'database');
    const host = await f.page('Destination');
    const initial = await f.source(db.id);
    const id = crypto.randomUUID();
    const view = { ...initial.views[0]!, id, name: 'Linked view' };
    await f.json('owner', `/api/database/${db.id}/linked`, 'POST', { id, pageId: host.id, view }, f.alpha.id);
    await f.share(db.id);
    const add = () => f.req('reader', '/api/sidebar', 'PATCH', {
      type: 'pin.add', tabId: 'home', target: { kind: 'linked', linkId: id },
    }, f.alpha.id);
    assert.equal((await add()).status, 404);
    await f.json('owner', `/api/pages/${host.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal((await add()).status, 404);
    await f.share(host.id);
    const result = await add();
    assert.equal(result.status, 200, await result.clone().text());
    const linked = (await result.json() as SidebarLayout).tabs[0]!.pins[0]!;
    assert.deepEqual(linked, {
      id: linked.id, kind: 'linked', databaseId: db.id, databaseName: db.title,
      viewType: view.type, viewId: id, name: view.name, hostPageId: host.id, blockId: `linked_${id}`,
    });
    const live = await f.json<{ viewRevision: string }>('owner', `/api/database/linked/${id}`);
    await f.json('owner', `/api/database/linked/${id}`, 'PATCH', {
      viewRevision: live.viewRevision, view: { ...view, name: 'Live linked update' },
    });
    assert.equal((await f.read('reader')).tabs[0]!.pins[0]!.name, 'Live linked update');
    await f.revoke(host.id);
    assert.deepEqual((await f.read('reader')).tabs[0], { id: 'home', pins: [], pinCount: 1 });
    await f.share(host.id);
    assert.equal((await f.read('reader')).tabs[0]!.pins[0]!.id, linked.id);
    await f.archive(host.id, true);
    assert.deepEqual((await f.read('reader')).tabs[0]!.pins, []);
    await f.archive(host.id, false);
    f.db.sqlite.prepare("UPDATE page_content SET content='[]' WHERE page_id=?").run(host.id);
    assert.deepEqual((await f.read('reader')).tabs[0]!.pins, []);
    assert.equal((await add()).status, 404);
  } finally { await f.close(); }
});

test('sidebar pins fail closed when a calculated view changes, when archiving races a pin, and when a database ID is reused', async () => {
  const f = await fixture();
  try {
    const source = await f.page('First-generation database', 'database', f.alpha.id, crypto.randomUUID());
    const data = await f.source(source.id);
    const view = data.views[0]!;
    await f.mutate(source.id, { type: 'property.add', property: { id: 'calculated', name: 'Calculated', type: 'formula', formula: '1+2' } });
    const operation = { type: 'pin.add', tabId: 'home', target: { kind: 'database', databaseId: source.id, viewId: view.id } } as const;
    const pin = () => f.req('owner', '/api/sidebar', 'PATCH', operation, f.alpha.id);
    await f.mutate(source.id, { type: 'view.update', id: view.id, patch: {
      sorts: [{ propertyId: 'calculated', direction: 'asc' }],
    } });
    assert.equal((await pin()).status, 404);
    await f.mutate(source.id, { type: 'view.update', id: view.id, patch: {
      sorts: [], filters: [{ id: 'outer', type: 'group', mode: 'and', filters: [
        { id: 'first', propertyId: 'title', operator: 'contains', value: 'Public' },
        { id: 'second', propertyId: 'calculated', operator: 'equals', value: 3 },
      ] }],
    } });
    assert.equal((await pin()).status, 404);
    await f.mutate(source.id, { type: 'view.update', id: view.id, patch: { filters: [] } });

    const prepare = f.db.prepare.bind(f.db);
    let archivedAtWrite = false;
    f.db.prepare = (sql) => {
      if (!archivedAtWrite && sql.includes('INSERT INTO sidebar_layouts')) {
        archivedAtWrite = true;
        f.db.sqlite.prepare('INSERT INTO page_archives(page_id,page_created_at,archived_at,actor_id) VALUES (?,?,?,?)')
          .run(source.id, source.createdAt, Date.now(), 'owner');
      }
      return prepare(sql);
    };
    try {
      assert.equal((await pin()).status, 404);
      assert.equal(archivedAtWrite, true);
      assert.deepEqual(await f.read(), { tabs: [{ id: 'home', pins: [] }] });
    } finally { f.db.prepare = prepare; }

    await f.archive(source.id, false);
    const first = await f.change(operation);
    assert.equal(first.tabs[0]!.pins[0]!.databaseId, source.id);
    await f.json('owner', `/api/pages/${source.id}`, 'DELETE', undefined, f.alpha.id);
    const replacement = await f.page('Second-generation database', 'database', f.alpha.id, source.id);
    assert.equal(replacement.id, source.id);
    assert.notEqual(replacement.createdAt, source.createdAt);
    assert.equal((await f.source(replacement.id)).views[0]?.id, view.id);
    assert.deepEqual((await f.read()).tabs[0], { id: 'home', pins: [], pinCount: 1 });
    const repinned = await f.change(operation);
    assert.equal(repinned.tabs[0]!.pins[0]!.databaseName, replacement.title);
    assert.notEqual(repinned.tabs[0]!.pins[0]!.id, first.tabs[0]!.pins[0]!.id);
  } finally { await f.close(); }
});
