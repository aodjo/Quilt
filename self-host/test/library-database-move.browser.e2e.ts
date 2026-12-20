import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type Locator } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { EMPTY_CHART_GROUP } from '../../worker/src/lib/database-chart';
import type { DbData, DbDeletedProperty, DbMutation, DbTimelineScale, DbView } from '../../worker/src/lib/database-types';
import type { LibraryMoveResult, LibraryNestedMoveHistoryRequest, LibraryNestedMoveHistoryResult } from '../../worker/src/lib/library-move-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-library-database-move-browser-'));
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','문서 이동 소유자','owner@example.test',1,1,1),
  ('member','member','문서 이동 멤버','member@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '문서의 데이터베이스 이동 검증');
const otherWorkspace = await createWorkspace(database.binding(), 'owner', '외부 데이터베이스 워크스페이스');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
  .run(workspace.id, 'member');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'library-database-move-browser-fixture-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });

type ContentPage = Page & { content: string; permission?: string };
const runtimeErrors: string[] = [];
let stage = 'fixture';

try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (context) => {
    await startSession(context, { userId: context.req.param('id'), createdAt: Date.now() });
    return context.text('ok');
  });
  const signIn = async (id: string, timezoneId = 'Asia/Seoul') => {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0];
    const separator = pair.indexOf('=');
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId, viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const [owner, member] = await Promise.all([signIn('owner'), signIn('member')]);
  const request = async <T>(path: string, method = 'GET', body?: unknown, context = owner, workspaceId = workspace.id) => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspaceId }, ...(body === undefined ? {} : { data: body }),
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner, workspaceId = workspace.id) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context, workspaceId);
  const pageApi = (id: string) => `/api/pages/${id}`;
  const body = (text: string) => JSON.stringify([{
    id: 'library-database-move-heading', type: 'heading', props: { level: 2 }, children: [],
    content: [{ type: 'text', text: '보존된 문서 구조', styles: {} }],
  }, {
    id: 'library-database-move-text', type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text, styles: { bold: true } }],
  }]);
  const saveBody = (entry: Page, text: string) => request(`${pageApi(entry.id)}/content`, 'PUT', { content: body(text) });
  const readBody = async (entry: Page, text: string) => {
    const current = await request<ContentPage>(pageApi(entry.id));
    assert.equal(current.id, entry.id);
    assert.equal(current.title, entry.title);
    assert.equal(current.createdAt, entry.createdAt);
    assert.deepEqual(parseContent(current.content), parseContent(body(text)));
    return current;
  };

  const source = await makePage('데이터베이스로 옮길 원본 문서');
  const child = await makePage('원본 문서에 남아야 할 하위 문서', { parentId: source.id });
  const directSource = await makePage('페이지 메뉴에서 옮길 문서');
  const target = await makePage('문서를 추가할 데이터베이스', { type: 'database' });
  const readOnlyTarget = await makePage('읽기만 가능한 데이터베이스', { type: 'database' }, member);
  const foreignTarget = await makePage('다른 워크스페이스의 이동 후보 데이터베이스', { type: 'database' }, owner, otherWorkspace.id);
  const sourceBody = '옮긴 뒤에도 같은 주소에서 읽는 원래 본문';
  const childBody = '상위 문서와 같이 이동하는 독립 하위 본문';
  const directSourceBody = '페이지 작업 메뉴를 거쳐도 바뀌지 않는 본문';
  await saveBody(source, sourceBody);
  await saveBody(child, childBody);
  await saveBody(directSource, directSourceBody);
  await request(`${pageApi(readOnlyTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' }, member);
  assert.equal((await request<ContentPage>(pageApi(readOnlyTarget.id))).permission, 'view');

  const databaseApi = `/api/database/${target.id}`;
  const mutate = (operation: DbMutation) => request<DbData>(`${databaseApi}/mutate`, 'POST', operation);
  await mutate({ type: 'property.add', property: { id: 'quantity', name: '기존 숫자 속성', type: 'number' } });
  const now = new Date().toISOString();
  await mutate({ type: 'row.add', row: {
    id: directSource.id, cells: { title: '기존 데이터베이스 항목', quantity: 14 }, createdAt: now, updatedAt: now,
  } });
  const before = await request<DbData>(databaseApi);
  const titleProperty = before.schema.properties.find(({ type }) => type === 'title');
  assert.ok(titleProperty);

  const page = await owner.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  const libraryRow = (record: Page) => page.locator(`[data-library-row="${record.id}"]`);
  const select = (record: Page) => libraryRow(record).locator(`input[data-library-select="${record.id}"]`);
  const search = page.locator('[data-library-move-search]');
  const option = (record: Page) => page.locator(`[data-library-move-database="${record.id}"]`);
  const screenshot = (name: string) => page.screenshot({ path: join(screenshots, `library-database-move-${name}.png`), fullPage: true });
  const applyMove = async (documents: Page[], name?: string) => {
    await search.fill(target.title);
    await option(target).click();
    if (name) await screenshot(name);
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/move' && entry.request().method() === 'POST'),
      page.locator('button[data-library-bulk-confirm]:visible').click(),
    ]);
    assert.ok(response.ok(), await response.text());
    const sent = response.request().postDataJSON() as { ids: string[]; destination: unknown };
    assert.equal(sent.ids.length, documents.length);
    assert.deepEqual(new Set(sent.ids), new Set(documents.map(({ id }) => id)));
    assert.deepEqual(sent.destination, { kind: 'database', databaseId: target.id });
    return response.json() as Promise<LibraryMoveResult>;
  };
  const verifyRow = async (result: LibraryMoveResult, document: Page) => {
    assert.deepEqual(result.movedIds, [document.id]);
    assert.equal(result.rows?.length, 1);
    const record = result.rows?.[0];
    assert.ok(record?.rowId);
    assert.equal(record.pageId, document.id);
    const saved = await request<DbData>(databaseApi);
    const row = saved.rows.find(({ id }) => id === record.rowId);
    assert.ok(row);
    assert.equal(row.pageId, document.id);
    assert.equal(row.cells[titleProperty.id], document.title);
    assert.equal(row.cells.quantity ?? null, null);
    assert.equal((await request<{ pageId: string }>(`${databaseApi}/row/${encodeURIComponent(record.rowId)}/page`)).pageId, document.id);
    return { record, saved };
  };

  stage = 'move a selected parent and child from Library to an editable database';
  await page.goto(`${origin}/library/private`);
  await libraryRow(source).locator(`button[data-library-expand="${source.id}"]`).click();
  await select(source).check();
  await select(child).check();
  await page.locator('button[data-library-bulk-move]').click();
  for (const unavailable of [readOnlyTarget, foreignTarget]) {
    await search.fill(unavailable.title);
    assert.equal(await option(unavailable).count(), 0, `${unavailable.title} is not a valid destination`);
  }
  const { record: moved, saved: after } = await verifyRow(await applyMove([source, child], 'dialog'), source);
  await libraryRow(source).waitFor({ state: 'hidden' });
  await libraryRow(child).waitFor({ state: 'hidden' });
  await libraryRow(target).waitFor();
  assert.equal(after.rows.length, before.rows.length + 1);
  assert.deepEqual(after.rows.filter(({ id }) => id !== moved.rowId), before.rows);
  assert.deepEqual(after.schema, before.schema);
  assert.deepEqual(after.views, before.views);
  assert.equal((await readBody(source, sourceBody)).parentId, target.id);
  assert.equal((await readBody(child, childBody)).parentId, source.id);

  stage = 'original URLs and the database row peek show the same underlying documents';
  await page.goto(`${origin}/${source.id}`);
  await page.getByRole('heading', { name: source.title, exact: true }).waitFor();
  await page.locator('.document-page').getByText(sourceBody, { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/${source.id}`);
  await page.goto(`${origin}/${child.id}`);
  await page.locator('.document-page').getByText(childBody, { exact: true }).waitFor();
  await page.goto(`${origin}/${target.id}`);
  const movedRow = page.locator(`.qdb-table tr[data-row-id="${moved.rowId}"]`);
  await movedRow.getByText(source.title, { exact: true }).waitFor();
  await movedRow.locator('.qdb-open-row').click();
  await page.waitForURL((url) => url.pathname === `/${target.id}` && url.searchParams.get('row') === moved.rowId);
  await page.locator('.qdb-row-detail').getByText(sourceBody, { exact: true }).waitFor();
  await screenshot('row');

  stage = 'the original document action menu can move an independent page into the same database';
  await page.goto(`${origin}/${directSource.id}`);
  const menu = page.locator('.document-page-menu');
  await menu.locator('[data-page-action-menu-trigger]').click();
  await menu.locator('[data-page-action="move"]:visible').click();
  const { record: directlyMoved, saved: finalDb } = await verifyRow(await applyMove([directSource], 'page-menu'), directSource);
  assert.notEqual(directlyMoved.rowId, directSource.id, 'The existing row ID must remain occupied by the original record');
  assert.equal(finalDb.rows.length, after.rows.length + 1);
  assert.deepEqual(finalDb.rows.filter(({ pageId }) => pageId !== directSource.id), after.rows);
  assert.equal((await readBody(directSource, directSourceBody)).parentId, target.id);
  await page.locator('.document-page').getByText(directSourceBody, { exact: true }).waitFor();
  await page.locator('.document-page').getByRole('button', { name: '기존 숫자 속성의 속성 메뉴', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/${directSource.id}`);
  await page.reload();
  await page.locator('.document-page').getByText(directSourceBody, { exact: true }).waitFor();

  stage = 'dragging a sidebar document between rows of a native table';
  const dragged = await makePage('사이드바에서 표 중간으로 옮길 페이지');
  const draggedChild = await makePage('드래그해도 함께 남는 하위 페이지', { parentId: dragged.id });
  const draggedText = '드래그로 위치를 바꾼 뒤에도 같은 주소의 본문';
  await saveBody(dragged, draggedText);
  await saveBody(draggedChild, childBody);
  const nativeOrder = [directlyMoved.rowId, directSource.id, moved.rowId];
  const nativeViewId = finalDb.views[0].id;
  await mutate({ type: 'view.row.order', id: nativeViewId, rowOrder: nativeOrder, expectedSorts: [] });
  const stalePlacement = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [dragged.id], destination: { kind: 'database', databaseId: target.id },
      placement: { viewId: nativeViewId, position: 'before', rowId: 'no-longer-present' } },
  });
  assert.equal(stalePlacement.status(), 409);
  assert.equal((await readBody(dragged, draggedText)).parentId, null);
  await page.goto(`${origin}/${target.id}`);
  const rowAt = (id: string) => page.locator(`.qdb-table tr[data-row-id="${id}"]`);
  const dragDocumentTo = async (document: Page, cell: Locator, position?: 'before' | 'after' | 'upper-third' | 'lower-third', x = 36) => {
    const source = page.locator(`.sidebar .nav-row-link[href="/${document.id}"]`);
    await cell.waitFor();
    const bounds = await cell.boundingBox();
    assert.ok(bounds);
    const offsets = {
      before: 3, after: Math.floor(bounds.height) - 3, 'upper-third': bounds.height / 3, 'lower-third': bounds.height * 2 / 3,
    };
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/move' && entry.request().method() === 'POST'),
      source.dragTo(cell, { targetPosition: { x, y: position ? offsets[position] : bounds.height / 2 } }),
    ]);
    assert.ok(response.ok(), await response.text());
    return response;
  };
  const dragDocument = (document: Page, rowId: string, position: 'before' | 'after') =>
    dragDocumentTo(document, rowAt(rowId).locator('td[data-property-id="title"]'), position);
  const intoNative = await dragDocument(dragged, directSource.id, 'before');
  assert.deepEqual(intoNative.request().postDataJSON(), { ids: [dragged.id],
    destination: { kind: 'database', databaseId: target.id }, placement: { viewId: nativeViewId, position: 'before', rowId: directSource.id } });
  const { record: nativeInserted } = await verifyRow(await intoNative.json() as LibraryMoveResult, dragged);
  await rowAt(nativeInserted.rowId).waitFor();
  const nativeOrderAfter = [nativeOrder[0], nativeInserted.rowId, ...nativeOrder.slice(1)];
  assert.deepEqual((await request<DbData>(databaseApi)).views[0].rowOrder, nativeOrderAfter);
  assert.equal((await readBody(dragged, draggedText)).parentId, target.id);
  assert.equal((await readBody(draggedChild, childBody)).parentId, dragged.id);

  stage = 'dropping a sidebar document into a linked view’s independent row order';
  const linkHost = await makePage('사이드바 드래그의 연결 보기', { type: 'database' });
  const linkedDocument = await makePage('사이드바에서 연결 보기에 넣을 페이지');
  const linkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: linkId, sourceId: target.id });
  const linkApi = `/api/database/linked/${linkId}`;
  const link = await request<{ viewRevision: string; data: DbData }>(linkApi);
  const linkOrder = [...nativeOrderAfter].reverse();
  await request(linkApi, 'PATCH', { viewRevision: link.viewRevision, view: { ...link.data.views[0], rowOrder: linkOrder } });
  await page.goto(`${origin}/${linkHost.id}?view=${linkId}`);
  const intoLink = await dragDocument(linkedDocument, linkOrder[0], 'after');
  assert.deepEqual(intoLink.request().postDataJSON().placement,
    { viewId: linkId, linked: true, position: 'after', rowId: linkOrder[0] });
  const { record: linkedInserted } = await verifyRow(await intoLink.json() as LibraryMoveResult, linkedDocument);
  await rowAt(linkedInserted.rowId).waitFor();
  const linkedOrderAfter = [linkOrder[0], linkedInserted.rowId, ...linkOrder.slice(1)];
  assert.deepEqual((await request<{ data: DbData }>(linkApi)).data.views[0].rowOrder, linkedOrderAfter);
  assert.deepEqual((await request<DbData>(databaseApi)).views[0].rowOrder, nativeOrderAfter);
  await page.reload();
  await rowAt(linkedInserted.rowId).waitFor();
  assert.deepEqual(await page.locator('.qdb-table tr[data-row-id]').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-row-id'))), linkedOrderAfter);
  console.log('Verified sidebar document drops before and after rows, stored native and linked order, page identity, and preserved child documents.');

  stage = 'keyboard navigation follows the displayed linked and native table orders';
  const peekPanel = page.locator('.qdb-row-overlay:not([data-related-row-preview]) .qdb-row-detail');
  const peekHeading = (name: string) => peekPanel.getByRole('heading', { name, exact: true });
  const peekClose = peekPanel.locator('.qdb-row-header > button').first();
  const peekShortcut = await page.evaluate(() => /^Mac/.test(navigator.platform) ? 'Control+Shift+' : 'Control+');
  const linkedHostUrl = page.url();
  const linkedPeekOpener = rowAt(linkedOrderAfter[0]).locator('.qdb-open-row');
  await linkedPeekOpener.click();
  await peekHeading(source.title).waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading(linkedDocument.title).waitFor();
  assert.equal(page.url(), linkedHostUrl);
  assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), 'side');

  await peekHeading(linkedDocument.title).click();
  const editingTitle = peekPanel.locator('textarea.qdb-row-title');
  await editingTitle.waitFor();
  await editingTitle.press(`${peekShortcut}J`);
  assert.equal(await editingTitle.inputValue(), linkedDocument.title);
  await editingTitle.press('Escape');
  await peekClose.focus();
  await page.evaluate(() => Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' }));
  await page.keyboard.press('Control+K');
  await peekHeading(source.title).waitFor();
  assert.equal(page.url(), linkedHostUrl);
  assert.equal(await page.getByRole('dialog').count(), 1);
  await page.keyboard.press('Control+K');
  assert.equal(await peekHeading(source.title).count(), 1);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  assert.equal(await linkedPeekOpener.evaluate((button) => button === document.activeElement), true);

  const unfilteredLink = await request<{ viewRevision: string; data: DbData }>(linkApi);
  const unfilteredLinkView = unfilteredLink.data.views[0];
  const filteredLinkedView = await request<{ viewRevision: string }>(linkApi, 'PATCH', {
    viewRevision: unfilteredLink.viewRevision,
    view: { ...unfilteredLinkView, filters: [{ id: 'keyboard-filter', propertyId: titleProperty.id, operator: 'contains', value: '옮길' }] },
  });
  await page.reload();
  await rowAt(linkedOrderAfter[0]).locator('.qdb-open-row').click();
  await peekHeading(source.title).waitFor();
  assert.equal(await rowAt(linkedInserted.rowId).count(), 0);
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading(dragged.title).waitFor();
  await request(linkApi, 'PATCH', { viewRevision: filteredLinkedView.viewRevision, view: unfilteredLinkView });

  await page.goto(`${origin}/${target.id}?view=${nativeViewId}&row=${nativeOrderAfter[0]}&rowMode=center`);
  await peekHeading(directSource.title).waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading(dragged.title).waitFor();
  const movedPeekUrl = new URL(page.url());
  assert.equal(movedPeekUrl.pathname, `/${target.id}`);
  assert.equal(movedPeekUrl.searchParams.get('view'), nativeViewId);
  assert.equal(movedPeekUrl.searchParams.get('row'), nativeOrderAfter[1]);
  assert.equal(movedPeekUrl.searchParams.get('rowMode'), 'center');
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading(directSource.title).waitFor();
  console.log('Verified previous and next table rows in native and linked peeks, original view context, and no navigation during title editing.');

  stage = 'importing a sidebar document before confirming sort removal';
  const sortedDocument = await makePage('정렬된 표에 떨어뜨릴 문서');
  const tableNestedDocuments = await Promise.all([
    [titleProperty.id, '표의 제목 셀 가운데로 옮길 문서'],
    ['quantity', '표의 속성 셀 가운데로 옮길 문서'],
  ].map(async ([propertyId, name]) => {
    const document = await makePage(name);
    const text = `${name}의 원래 본문`;
    await saveBody(document, text);
    return { propertyId, document, text };
  }));
  const sorts = [{ propertyId: titleProperty.id, direction: 'asc' as const }];
  await mutate({ type: 'view.update', id: nativeViewId, patch: { sorts } });
  await page.goto(`${origin}/${target.id}`);
  const sortedRows = page.locator('.qdb-table tr[data-row-id]');
  await sortedRows.first().waitFor();
  const removeSorts = page.getByRole('dialog', { name: /정렬/ });
  stage = 'nesting sidebar documents through the middle of a sorted table row';
  const beforeTableNesting = await request<DbData>(databaseApi);
  for (const { propertyId, document, text } of tableNestedDocuments) {
    const nestedMove = await dragDocumentTo(document, rowAt(nativeInserted.rowId).locator(`td[data-property-id="${propertyId}"]`));
    assert.deepEqual(nestedMove.request().postDataJSON(), {
      ids: [document.id],
      destination: { kind: 'page', pageId: nativeInserted.pageId },
      rowDestination: { databaseId: target.id, rowId: nativeInserted.rowId },
    });
    assert.equal((await readBody(document, text)).parentId, nativeInserted.pageId);
  }
  const afterTableNesting = await request<DbData>(databaseApi);
  assert.deepEqual(afterTableNesting.views, beforeTableNesting.views);
  assert.deepEqual(afterTableNesting.rows, beforeTableNesting.rows);
  assert.equal(await removeSorts.count(), 0);
  console.log('Verified table cell centers nest original pages without changing rows, order, or sorts.');

  stage = 'importing a sidebar document before confirming sort removal';
  const lastSortedRow = await sortedRows.last().getAttribute('data-row-id');
  assert.ok(lastSortedRow);
  const sortedMove = await dragDocument(sortedDocument, lastSortedRow, 'after');
  const { record: sortedInserted } = await verifyRow(await sortedMove.json() as LibraryMoveResult, sortedDocument);
  await removeSorts.waitFor();
  assert.deepEqual((await request<DbData>(databaseApi)).views[0].sorts, sorts);
  await removeSorts.getByRole('button', { name: '제거', exact: true }).click();
  await removeSorts.waitFor({ state: 'detached' });
  const afterRemovingSorts = (await request<DbData>(databaseApi)).views[0];
  assert.deepEqual(afterRemovingSorts.sorts, []);
  assert.deepEqual(afterRemovingSorts.rowOrder?.slice(-2), [lastSortedRow, sortedInserted.rowId]);
  console.log('Verified the existing sort survives the import until confirmation, then the imported page uses the chosen drop position.');

  stage = 'importing a sidebar document into an empty status group';
  const groupedTarget = await makePage('사이드바 페이지를 그룹으로 받을 표', { type: 'database' });
  const emptyGroupDoc = await makePage('완료 그룹으로 드래그할 문서');
  const populatedGroupDoc = await makePage('진행 중 그룹으로 드래그할 문서');
  const groupedApi = `/api/database/${groupedTarget.id}`;
  const status = {
    id: 'import-status', name: '가져오기 상태', type: 'status' as const,
    options: [{ id: 'drop-ready', name: '시작 전', color: 'gray', statusCategory: 'todo' as const },
      { id: 'drop-active', name: '진행 중', color: 'blue', statusCategory: 'inProgress' as const },
      { id: 'drop-done', name: '완료', color: 'green', statusCategory: 'complete' as const }],
  };
  const groupSettings = { propertyId: status.id, hideEmpty: false };
  const groupedViewId = (await request<DbData>(groupedApi)).views[0].id;
  await request(`${groupedApi}/mutate`, 'POST', { type: 'property.add', property: status });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.update', id: groupedViewId,
    patch: { groupBy: status.id, groupSettings } });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: 'original-active', cells: { title: '진행 중 원래 행', [status.id]: 'drop-active' }, createdAt: now, updatedAt: now,
  } });
  const groupKey = (id: string) => `value:${JSON.stringify(id)}`;
  const completedGroupKey = groupKey('drop-done');
  const wrongGroup = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [emptyGroupDoc.id], destination: { kind: 'database', databaseId: groupedTarget.id },
      placement: { viewId: groupedViewId, position: 'before', rowId: 'original-active',
        group: { propertyId: status.id, key: completedGroupKey } } },
  });
  assert.equal(wrongGroup.status(), 409);
  assert.equal((await request<Page>(pageApi(emptyGroupDoc.id))).parentId, null);
  await page.goto(`${origin}/${groupedTarget.id}`);
  const completedGroup = page.locator(`tbody[data-group-key='${completedGroupKey}']`);
  const emptyGroupMove = await dragDocumentTo(emptyGroupDoc, completedGroup.locator('.qdb-group-row td'));
  const emptyGroupResult = await emptyGroupMove.json() as LibraryMoveResult;
  const emptyImportedRow = emptyGroupResult.rows?.[0];
  assert.ok(emptyImportedRow);
  await completedGroup.locator(`tr[data-row-id="${emptyImportedRow.rowId}"]`).waitFor();
  const groupedData = await request<DbData>(groupedApi);
  assert.equal(groupedData.rows.find(({ id }) => id === emptyImportedRow.rowId)?.cells[status.id], 'drop-done');
  assert.equal(emptyImportedRow.pageId, emptyGroupDoc.id);

  stage = 'dropping a sidebar document before a row in a populated linked status group';
  const groupedLinkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: groupedLinkId, sourceId: groupedTarget.id });
  const groupedLinkApi = `/api/database/linked/${groupedLinkId}`;
  const groupedLink = await request<{ viewRevision: string; data: DbData }>(groupedLinkApi);
  await request(groupedLinkApi, 'PATCH', { viewRevision: groupedLink.viewRevision,
    view: { ...groupedLink.data.views[0], groupBy: status.id, groupSettings } });
  await page.goto(`${origin}/${linkHost.id}?view=${groupedLinkId}`);
  const populatedGroupMove = await dragDocument(populatedGroupDoc, 'original-active', 'before');
  assert.deepEqual(populatedGroupMove.request().postDataJSON().placement, {
    viewId: groupedLinkId, linked: true, position: 'before', rowId: 'original-active',
    group: { propertyId: status.id, key: groupKey('drop-active') },
  });
  const populatedGroupResult = await populatedGroupMove.json() as LibraryMoveResult;
  const linkedGroupRow = populatedGroupResult.rows?.[0];
  assert.ok(linkedGroupRow);
  await page.reload();
  await rowAt(linkedGroupRow.rowId).waitFor();
  const activeGroupRows = page.locator(`tbody[data-group-key='${groupKey('drop-active')}'] tr[data-row-id]`);
  assert.deepEqual(await activeGroupRows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-row-id'))),
    [linkedGroupRow.rowId, 'original-active']);
  const groupedLinkSaved = (await request<{ data: DbData }>(groupedLinkApi)).data;
  assert.equal(groupedLinkSaved.rows.find(({ id }) => id === linkedGroupRow.rowId)?.cells[status.id], 'drop-active');
  assert.deepEqual((await request<DbData>(groupedApi)).views[0].rowOrder, groupedData.views[0].rowOrder);
  console.log('Verified empty and populated status group drops and rollback for an anchor in the wrong group.');

  stage = 'dropping a sidebar document into a linked view grouped by a relation to another database';
  const relationshipTarget = await makePage('관계형 대상 데이터베이스', { type: 'database' }, member);
  const relationshipApi = `/api/database/${relationshipTarget.id}`;
  const relatedRowId = 'relationship-record';
  await request(`${relationshipApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: relatedRowId, cells: { title: '관계형 대상 항목' }, createdAt: now, updatedAt: now,
  } }, member);
  const targetBeforeRelation = await request<DbData>(relationshipApi, 'GET', undefined, member);
  await request(`${pageApi(relationshipTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' }, member);
  const relation = { id: 'import-relation', name: '다른 데이터베이스 연결', type: 'relation', relation: { databaseId: relationshipTarget.id } };
  await request(`${groupedApi}/mutate`, 'POST', { type: 'property.add', property: relation });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.update', id: 'original-active', cells: { [relation.id]: [relatedRowId] } });
  const relationLink = await request<{ viewRevision: string; data: DbData }>(groupedLinkApi);
  await request(groupedLinkApi, 'PATCH', { viewRevision: relationLink.viewRevision,
    view: { ...relationLink.data.views[0], groupBy: relation.id, groupSettings: { propertyId: relation.id, hideEmpty: false } } });
  const relationDocument = await makePage('별도 관계형 그룹에 놓을 문서');
  const staleRelationDocument = await makePage('권한이 사라진 관계형 그룹에 놓을 문서');
  await page.goto(`${origin}/${linkHost.id}?view=${groupedLinkId}`);
  const relationshipGroupKey = groupKey(relatedRowId);
  const relationshipGroup = page.locator(`tbody[data-group-key='${relationshipGroupKey}']`);
  await relationshipGroup.locator('.qdb-group-row').getByText('관계형 대상 항목', { exact: true }).waitFor();
  const relationshipMove = await dragDocument(relationDocument, 'original-active', 'before');
  const relationshipPlacement = { viewId: groupedLinkId, linked: true, position: 'before', rowId: 'original-active',
    group: { propertyId: relation.id, key: relationshipGroupKey } };
  assert.deepEqual(relationshipMove.request().postDataJSON().placement, relationshipPlacement);
  const relationshipResult = await relationshipMove.json() as LibraryMoveResult;
  const relationshipRow = relationshipResult.rows?.[0];
  assert.equal(relationshipRow?.pageId, relationDocument.id);
  assert.ok(relationshipRow);
  await relationshipGroup.locator(`tr[data-row-id="${relationshipRow.rowId}"]`).waitFor();
  assert.deepEqual(await relationshipGroup.locator('tr[data-row-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id'))),
    [relationshipRow.rowId, 'original-active']);
  assert.deepEqual((await request<DbData>(groupedApi)).rows.find(({ id }) => id === relationshipRow.rowId)?.cells[relation.id], [relatedRowId]);
  stage = 'undoing and redoing the linked relation-grouped import with the database keyboard history';
  const receipt = relationshipResult.rowImportHistory;
  assert.ok(receipt);
  const undoImport = async (direction: 'undo' | 'redo') => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/move/row-import-history'
        && entry.request().postDataJSON()?.direction === direction),
      page.keyboard.press(direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z'),
    ]);
    assert.ok(response.ok(), await response.text());
    const transition = await response.json() as LibraryMoveResult;
    assert.deepEqual(transition.rowImportHistory, { id: receipt.id, version: direction === 'undo' ? 1 : 2 });
  };
  const relationSource = page.locator(`.sidebar .nav-row-link[href="/${relationDocument.id}"]`);
  await relationSource.waitFor({ state: 'detached' });
  await undoImport('undo');
  await relationSource.waitFor();
  await rowAt(relationshipRow.rowId).waitFor({ state: 'detached' });
  assert.equal((await request<ContentPage>(pageApi(relationDocument.id))).parentId, null);
  database.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(relationshipTarget.id, 'owner');
  const staleRedo = await owner.request.post(`${origin}/api/library/move/row-import-history`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { id: receipt.id, version: 1, direction: 'redo', requestId: crypto.randomUUID() },
  });
  assert.equal(staleRedo.status(), 409);
  assert.equal((await request<ContentPage>(pageApi(relationDocument.id))).parentId, null);
  await request(`${pageApi(relationshipTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' }, member);
  await undoImport('redo');
  await relationSource.waitFor({ state: 'detached' });
  await page.reload();
  await relationshipGroup.locator(`tr[data-row-id="${relationshipRow.rowId}"]`).waitFor();
  assert.deepEqual(await relationshipGroup.locator('tr[data-row-id]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-row-id'))), [relationshipRow.rowId, 'original-active']);
  assert.equal((await request<ContentPage>(pageApi(relationDocument.id))).parentId, groupedTarget.id);
  const relationshipData = await request<DbData>(groupedApi);
  assert.deepEqual(relationshipData.rows.find(({ id }) => id === relationshipRow.rowId)?.cells[relation.id], [relatedRowId]);
  assert.equal((await request<DbData>(relationshipApi, 'GET', undefined, member)).revision, targetBeforeRelation.revision);

  database.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(relationshipTarget.id, 'owner');
  const revokedRelationMove = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [staleRelationDocument.id], destination: { kind: 'database', databaseId: groupedTarget.id }, placement: relationshipPlacement },
  });
  assert.equal(revokedRelationMove.status(), 409);
  assert.equal((await request<Page>(pageApi(staleRelationDocument.id))).parentId, null);
  assert.equal((await request<DbData>(groupedApi)).revision, relationshipData.revision);

  stage = 'dropping a sidebar document into a self-relation group saves the reciprocal value';
  const selfRelation = { id: 'import-self-relation', name: '같은 데이터베이스 연결', type: 'relation', relation: { databaseId: groupedTarget.id } };
  await request(`${groupedApi}/mutate`, 'POST', { type: 'property.add', property: selfRelation });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.update', id: 'original-active', cells: { [selfRelation.id]: [linkedGroupRow.rowId] } });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.update', id: groupedViewId,
    patch: { groupBy: selfRelation.id, groupSettings: { propertyId: selfRelation.id, hideEmpty: false } } });
  const selfRelationDocument = await makePage('같은 데이터베이스 관계형 그룹에 놓을 문서');
  await page.goto(`${origin}/${groupedTarget.id}`);
  const selfRelationMove = await dragDocument(selfRelationDocument, 'original-active', 'before');
  const selfRelationRow = ((await selfRelationMove.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(selfRelationRow?.pageId, selfRelationDocument.id);
  assert.ok(selfRelationRow);
  const selfRelationData = await request<DbData>(groupedApi);
  assert.deepEqual(selfRelationData.rows.find(({ id }) => id === selfRelationRow.rowId)?.cells[selfRelation.id], [linkedGroupRow.rowId]);
  assert.deepEqual(selfRelationData.rows.find(({ id }) => id === linkedGroupRow.rowId)?.cells[selfRelation.id], [selfRelationRow.rowId]);
  console.log('Verified one-way relation groups, reciprocal self-relation drops, linked view positions and rollback after access changes.');

  stage = 'dropping a sidebar document onto a gallery card nests it and gaps do nothing';
  const galleryTarget = await makePage('갤러리 카드 문서 이동 검증', { type: 'database' });
  const galleryApi = `/api/database/${galleryTarget.id}`;
  const galleryRows = ['gallery-first-card', 'gallery-second-card'];
  await request(`${galleryApi}/mutate`, 'POST', { type: 'property.add', property: status });
  for (const id of galleryRows) {
    await request(`${galleryApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title: id, [status.id]: 'drop-active' }, createdAt: now, updatedAt: now,
    } });
  }
  for (const grouped of [true, false]) {
    const viewId = grouped ? 'grouped-gallery' : 'plain-gallery';
    await request(`${galleryApi}/mutate`, 'POST', { type: 'view.add', view: {
      id: viewId, name: viewId, type: 'gallery', filters: [], sorts: [], rowOrder: galleryRows,
      ...(grouped && { groupBy: status.id, groupSettings: { propertyId: status.id, hideEmpty: true } }),
    } });
    const galleryDocument = await makePage(`갤러리 카드 아래에 둘 문서 ${viewId}`);
    const galleryBody = `카드 아래로 옮겨도 유지되는 문서 본문 ${viewId}`;
    await saveBody(galleryDocument, galleryBody);
    await page.goto(`${origin}/${galleryTarget.id}?view=${viewId}`);
    const gallery = page.locator(grouped ? `.qdb-card-group[data-group-key='${groupKey('drop-active')}'] .qdb-gallery` : '.qdb-gallery');
    const firstCard = gallery.locator(`.qdb-card[data-row-id="${galleryRows[0]}"]`);
    const secondCard = gallery.locator(`.qdb-card[data-row-id="${galleryRows[1]}"]`);
    await secondCard.waitFor();
    const sourceLink = page.locator(`.sidebar .nav-row-link[href="/${galleryDocument.id}"]`);
    await sourceLink.scrollIntoViewIfNeeded();
    const [sourceBox, firstBox, secondBox] = await Promise.all([sourceLink.boundingBox(), firstCard.boundingBox(), secondCard.boundingBox()]);
    assert.ok(sourceBox && firstBox && secondBox);
    const firstRight = firstBox.x + firstBox.width;
    assert.ok(firstRight < secondBox.x && Math.abs(firstBox.y - secondBox.y) <= 1, 'Gallery cards must leave a horizontal gap');
    const sourceX = sourceBox.x + sourceBox.width / 2;
    const sourceY = sourceBox.y + sourceBox.height / 2;
    const hoverY = secondBox.y + 30;
    await page.mouse.move(sourceX, sourceY);
    await page.mouse.down();
    await page.mouse.move(sourceX + 14, sourceY, { steps: 4 });
    await page.mouse.move(secondBox.x + 16, hoverY, { steps: 6 });
    await page.mouse.move(secondBox.x + 17, hoverY);
    await secondCard.and(page.locator('[data-gallery-document-drop]')).waitFor();
    const gapX = (firstRight + secondBox.x) / 2;
    await page.mouse.move(gapX, hoverY, { steps: 4 });
    await page.mouse.move(gapX, hoverY + 1);
    await gallery.locator('[data-gallery-document-drop]').waitFor({ state: 'detached' });
    await page.mouse.up();
    assert.equal((await request<Page>(pageApi(galleryDocument.id))).parentId, null);
    assert.deepEqual((await request<DbData>(galleryApi)).rows.map(({ id }) => id), galleryRows);

    const galleryDrop = await dragDocumentTo(galleryDocument, secondCard);
    const galleryData = await request<DbData>(galleryApi);
    assert.deepEqual(galleryData.rows.map(({ id }) => id), galleryRows);
    const parentId = galleryData.rows.find(({ id }) => id === galleryRows[1])?.pageId;
    assert.ok(parentId);
    assert.deepEqual(galleryDrop.request().postDataJSON(), {
      ids: [galleryDocument.id], destination: { kind: 'page', pageId: parentId },
      rowDestination: { databaseId: galleryTarget.id, rowId: galleryRows[1] },
    });
    assert.equal((await readBody(galleryDocument, galleryBody)).parentId, parentId);
    await secondCard.getByRole('button', { name: galleryRows[1], exact: true }).click();
    const movedLink = page.locator('.qdb-row-child-pages').getByRole('link', { name: galleryDocument.title, exact: true });
    await movedLink.waitFor();
    assert.equal(await movedLink.getAttribute('href'), `/${galleryDocument.id}`);
  }
  console.log('Verified grouped and ungrouped gallery cards nest the original document and horizontal gaps do not create cards.');

  stage = 'dropping a sidebar document into a People group';
  const people = { id: 'import-owner', name: '담당자', type: 'person' as const };
  const ownedDocument = await makePage('담당자 그룹에 놓을 문서');
  const unassignedDocument = await makePage('담당자 없는 그룹에 놓을 문서');
  await request(`${pageApi(groupedTarget.id)}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'property.add', property: people });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.update', id: 'original-active', cells: { [people.id]: ['member'] } });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.update', id: groupedViewId,
    patch: { groupBy: people.id, groupSettings: { propertyId: people.id, hideEmpty: false } } });
  const memberGroupKey = groupKey('member');
  await page.goto(`${origin}/${groupedTarget.id}`);
  const memberGroup = page.locator(`tbody[data-group-key='${memberGroupKey}']`);
  await memberGroup.locator('.qdb-group-row').getByText('문서 이동 멤버', { exact: true }).waitFor();
  const peopleMove = await dragDocument(ownedDocument, 'original-active', 'before');
  assert.deepEqual(peopleMove.request().postDataJSON().placement, { viewId: groupedViewId,
    position: 'before', rowId: 'original-active', group: { propertyId: people.id, key: memberGroupKey } });
  const assignedRow = ((await peopleMove.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(assignedRow?.pageId, ownedDocument.id);
  assert.ok(assignedRow);
  await page.reload();
  await memberGroup.locator(`tr[data-row-id="${assignedRow.rowId}"]`).waitFor();
  assert.deepEqual(await memberGroup.locator('tr[data-row-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id'))),
    [assignedRow.rowId, 'original-active']);
  const peopleData = await request<DbData>(groupedApi);
  assert.deepEqual(peopleData.rows.find(({ id }) => id === assignedRow.rowId)?.cells[people.id], ['member']);
  assert.equal((await request<Page>(pageApi(ownedDocument.id))).parentId, groupedTarget.id);
  assert.equal(database.sqlite.prepare(`SELECT COUNT(*) AS count FROM comment_inbox
    WHERE page_id=? AND kind='personAssigned' AND recipient_id='member'
      AND assignment_row_id=? AND assignment_property_id=?`).get(groupedTarget.id, assignedRow.rowId, people.id)?.count, 1);

  stage = 'dropping into the unassigned group after a member becomes unavailable';
  database.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(groupedTarget.id, 'member');
  database.sqlite.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').run(workspace.id, 'member');
  const expiredPeopleMove = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [unassignedDocument.id], destination: { kind: 'database', databaseId: groupedTarget.id },
      placement: { viewId: groupedViewId, position: 'before', rowId: 'original-active',
        group: { propertyId: people.id, key: memberGroupKey } } },
  });
  assert.equal(expiredPeopleMove.status(), 409);
  assert.equal((await request<Page>(pageApi(unassignedDocument.id))).parentId, null);
  assert.equal((await request<DbData>(groupedApi)).revision, peopleData.revision);
  await page.reload();
  const unassignedGroup = page.locator(`tbody[data-group-key='${EMPTY_CHART_GROUP}']`);
  await unassignedGroup.locator('tr[data-row-id="original-active"]').waitFor();
  const unassignedMove = await dragDocument(unassignedDocument, 'original-active', 'before');
  assert.equal(unassignedMove.request().postDataJSON().placement.group.key, EMPTY_CHART_GROUP);
  const unassignedRow = ((await unassignedMove.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(unassignedRow?.pageId, unassignedDocument.id);
  const unassignedData = await request<DbData>(groupedApi);
  assert.deepEqual(unassignedData.rows.find(({ id }) => id === unassignedRow?.rowId)?.cells[people.id], []);
  console.log('Verified People group assignments, saved positions, assignment notifications, and unassigned drops after membership changes.');

  stage = 'dropping sidebar documents on timeline groups, blank tracks and scheduled bars';
  const timelineDatabase = await makePage('타임라인에서 문서를 옮길 데이터베이스', { type: 'database' });
  const timelineApi = `/api/database/${timelineDatabase.id}`;
  const timelineViewId = 'import-timeline';
  const timelineAnchorId = 'timeline-anchor-row';
  const timelineStart = { id: 'timeline-start', name: '타임라인 시작 날짜', type: 'date' as const };
  const timelineEnd = { id: 'timeline-end', name: '타임라인 종료 날짜', type: 'date' as const };
  const timelineToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date(now));
  for (const property of [status, timelineStart, timelineEnd])
    await request(`${timelineApi}/mutate`, 'POST', { type: 'property.add', property });
  await request(`${timelineApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: timelineAnchorId, cells: { title: '타임라인 날짜가 있는 행', [status.id]: 'drop-active',
      [timelineStart.id]: timelineToday, [timelineEnd.id]: timelineToday }, createdAt: now, updatedAt: now,
  } });
  await request(`${timelineApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: timelineViewId, name: '그룹 타임라인', type: 'timeline', filters: [], sorts: [],
    dateProperty: timelineStart.id, timelineEndProperty: timelineEnd.id, groupBy: status.id, groupSettings,
  } });
  const timelineGroupDoc = await makePage('타임라인 빈 그룹에 놓을 문서');
  const timelineTrackDoc = await makePage('타임라인 빈 트랙에 놓을 문서');
  const timelineBarDoc = await makePage('타임라인 날짜 막대에 놓을 문서');
  const timelineTableAfterDoc = await makePage('타임라인 왼쪽 표 행 아래쪽에 놓을 문서');
  const timelineTableBeforeDoc = await makePage('타임라인 왼쪽 표 행 위에 놓을 문서');
  const timelineBarBody = '날짜 막대에 놓아도 원본 문서 본문이 유지됩니다';
  await saveBody(timelineBarDoc, timelineBarBody);
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  const timelineScale = page.getByRole('combobox', { name: '시간 단위', exact: true });
  assert.equal(await timelineScale.inputValue(), 'month');
  const saveTimelineScale = async (path: string, method: 'POST' | 'PATCH', scale: DbTimelineScale) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === path && entry.request().method() === method),
      timelineScale.selectOption(scale),
    ]);
    assert.ok(response.ok(), await response.text());
    await timelineScale.and(page.locator(':enabled')).waitFor();
  };
  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'week');
  const timelineChart = page.locator('.qdb-timeline-chart');
  const timelineScroll = page.locator('.qdb-timeline-scroll');
  const chartGeometry = () => timelineScroll.evaluate((element) => ({
    left: element.scrollLeft,
    visible: element.clientWidth - (element.querySelector('.qdb-timeline-table')?.clientWidth ?? 0),
  }));
  const timelineTrack = (id: string) => timelineChart.locator(`.qdb-timeline-row[data-row-id="${id}"] .qdb-timeline-track`);
  const bar = timelineTrack(timelineAnchorId).locator('.qdb-timeline-bar');
  await bar.waitFor();
  const emptyTimelineGroup = timelineChart.locator(`.qdb-timeline-group[data-group-key='${groupKey('drop-ready')}']`);
  const groupTimelineResponse = await dragDocumentTo(timelineGroupDoc, emptyTimelineGroup, undefined, (await chartGeometry()).left + 36);
  assert.deepEqual(groupTimelineResponse.request().postDataJSON(), {
    ids: [timelineGroupDoc.id], destination: { kind: 'database', databaseId: timelineDatabase.id },
    placement: { viewId: timelineViewId, position: 'last', group: { propertyId: status.id, key: groupKey('drop-ready') } },
  });
  const timelineGroupRow = ((await groupTimelineResponse.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(timelineGroupRow?.pageId, timelineGroupDoc.id);
  assert.ok(timelineGroupRow);
  await timelineTrack(timelineGroupRow.rowId).getByText('날짜 없음', { exact: true }).waitFor();

  await bar.waitFor();
  const track = timelineTrack(timelineAnchorId);
  const [trackBounds, barBounds] = await Promise.all([track.boundingBox(), bar.boundingBox()]);
  assert.ok(trackBounds && barBounds);
  const blankX = barBounds.x + barBounds.width + 16 < trackBounds.x + trackBounds.width
    ? barBounds.x + barBounds.width - trackBounds.x + 16 : 16;
  const trackTimelineResponse = await dragDocumentTo(timelineTrackDoc, track, undefined, blankX);
  assert.deepEqual(trackTimelineResponse.request().postDataJSON(), {
    ids: [timelineTrackDoc.id], destination: { kind: 'database', databaseId: timelineDatabase.id },
    placement: { viewId: timelineViewId, position: 'after', rowId: timelineAnchorId,
      group: { propertyId: status.id, key: groupKey('drop-active') } },
  });
  const timelineTrackRow = ((await trackTimelineResponse.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(timelineTrackRow?.pageId, timelineTrackDoc.id);
  assert.ok(timelineTrackRow);
  const visibleBar = await bar.boundingBox();
  assert.ok(visibleBar);
  const barTimelineResponse = await dragDocumentTo(timelineBarDoc, bar, undefined, visibleBar.width / 2);
  assert.deepEqual(barTimelineResponse.request().postDataJSON(), {
    ids: [timelineBarDoc.id], destination: { kind: 'database', databaseId: timelineDatabase.id },
    placement: { viewId: timelineViewId, position: 'after', rowId: timelineAnchorId,
      group: { propertyId: status.id, key: groupKey('drop-active') } },
  });
  const timelineBarRow = ((await barTimelineResponse.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(timelineBarRow?.pageId, timelineBarDoc.id);
  assert.ok(timelineBarRow);
  assert.equal((await readBody(timelineBarDoc, timelineBarBody)).parentId, timelineDatabase.id);
  await page.reload();
  await timelineTrack(timelineTrackRow.rowId).getByText('날짜 없음', { exact: true }).waitFor();
  await timelineTrack(timelineBarRow.rowId).getByText('날짜 없음', { exact: true }).waitFor();
  const savedTimeline = await request<DbData>(timelineApi);
  for (const [rowId, assignedStatus] of [
    [timelineGroupRow.rowId, 'drop-ready'], [timelineTrackRow.rowId, 'drop-active'], [timelineBarRow.rowId, 'drop-active'],
  ]) {
    const cells = savedTimeline.rows.find((row) => row.id === rowId)?.cells;
    assert.equal(cells?.[status.id], assignedStatus);
    assert.equal(cells?.[timelineStart.id] ?? null, null);
    assert.equal(cells?.[timelineEnd.id] ?? null, null);
  }
  assert.equal(await bar.getAttribute('data-start'), timelineToday);
  assert.equal(await bar.getAttribute('data-end'), timelineToday);

  stage = 'finding, opening and scheduling undated timeline rows';
  const timelinePicker = page.locator('.qdb-unscheduled-picker');
  const timelineSearch = timelinePicker.getByRole('searchbox', { name: '페이지를 검색하세요' });
  const timelineTrigger = (count: number) => page.getByRole('button', { name: `날짜 없음(${count})`, exact: true });
  await timelineTrigger(3).click();
  await timelinePicker.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('.qdb-timeline .qdb-unscheduled-picker input'));
  assert.equal(await timelinePicker.getByRole('listitem').count(), 3);
  assert.equal(await timelinePicker.getByText('타임라인 날짜가 있는 행', { exact: true }).count(), 0);
  await timelineSearch.fill('날짜 막대');
  assert.equal(await timelinePicker.getByRole('listitem').count(), 1);
  await timelinePicker.getByRole('button', { name: `${timelineBarDoc.title} 열기`, exact: true }).click();
  await page.locator('.qdb-row-detail').getByText(timelineBarBody, { exact: true }).waitFor();
  await timelinePicker.waitFor({ state: 'hidden' });
  const openedTimelineRow = (await request<DbData>(timelineApi)).rows.find(({ id }) => id === timelineBarRow.rowId);
  assert.equal(openedTimelineRow?.cells[timelineStart.id] ?? null, null);

  await page.clock.setFixedTime(new Date('2026-12-07T12:30:00+09:00'));
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  await timelineScroll.evaluate((element) => {
    const table = element.querySelector('.qdb-timeline-table');
    element.style.width = `${(table?.clientWidth ?? 0) + 676}px`;
    return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  const scheduleTimelineRow = async (document: Page, id: string) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${timelineApi}/mutate` &&
        entry.request().postDataJSON()?.type === 'row.update'),
      timelinePicker.getByRole('button', { name: document.title, exact: true }).click(),
    ]);
    assert.ok(response.ok(), await response.text());
    const scheduled = (await request<DbData>(timelineApi)).rows.find((row) => row.id === id);
    assert.ok(scheduled);
    assert.equal(scheduled.pageId, document.id);
    return scheduled.cells;
  };

  assert.equal(await timelineScale.inputValue(), 'week');
  const beforeTimelineAdvance = await chartGeometry();
  await page.getByRole('button', { name: '다음 기간', exact: true }).click();
  const afterTimelineAdvance = await chartGeometry();
  assert.ok(Math.abs(afterTimelineAdvance.left - beforeTimelineAdvance.left - beforeTimelineAdvance.visible / 2) < 2,
    `advance geometry: ${JSON.stringify({ beforeTimelineAdvance, afterTimelineAdvance })}`);
  await page.getByRole('button', { name: '이전 기간', exact: true }).click();
  assert.ok(Math.abs((await chartGeometry()).left - beforeTimelineAdvance.left) < 2);
  await page.getByRole('button', { name: '다음 기간', exact: true }).click();
  await timelineTrigger(3).click();
  await timelineSearch.fill('빈 트랙');
  await timelinePicker.getByRole('listitem').filter({ hasText: timelineTrackDoc.title }).waitFor();
  assert.equal(await timelinePicker.getByRole('listitem').count(), 1);
  const scheduledWeek = await scheduleTimelineRow(timelineTrackDoc, timelineTrackRow.rowId);
  assert.equal(scheduledWeek[status.id], 'drop-active');
  assert.equal(scheduledWeek[timelineStart.id], '2026-12-08');
  assert.equal(scheduledWeek[timelineEnd.id] ?? null, null);
  await timelineTrack(timelineTrackRow.rowId).locator('.qdb-timeline-bar').waitFor();
  await timelineTrigger(2).waitFor();
  await timelinePicker.getByRole('status').getByText('일치하는 페이지가 없습니다', { exact: true }).waitFor();
  await timelineSearch.fill('');
  assert.equal(await timelinePicker.getByRole('listitem').count(), 2);
  await timelineSearch.press('Escape');
  await timelinePicker.waitFor({ state: 'hidden' });

  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'month');
  await page.locator('.qdb-timeline-controls').getByRole('button', { name: '오늘', exact: true }).click();
  await timelineTrigger(2).click();
  const scheduledMonth = await scheduleTimelineRow(timelineGroupDoc, timelineGroupRow.rowId);
  assert.equal(scheduledMonth[status.id], 'drop-ready');
  assert.equal(scheduledMonth[timelineStart.id], '2026-12-02');
  assert.equal(scheduledMonth[timelineEnd.id], '2026-12-06');
  await timelinePicker.waitFor();
  await timelineTrigger(1).waitFor();
  await page.reload();
  await timelineTrigger(1).waitFor();

  const timelineRangeView = 'import-timeline-range';
  await request(`${timelineApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: timelineRangeView, name: '날짜 범위 타임라인', type: 'timeline', filters: [], sorts: [], dateProperty: timelineStart.id,
  } });
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineRangeView}`);
  await page.locator('.qdb-timeline-scroll').evaluate((element) => { element.style.width = '730px'; });
  assert.equal(await timelineScale.inputValue(), 'month');
  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'day');
  await page.locator('.qdb-timeline-controls').getByRole('button', { name: '오늘', exact: true }).click();
  await timelineTrigger(1).click();
  const scheduledDay = await scheduleTimelineRow(timelineBarDoc, timelineBarRow.rowId);
  assert.equal(scheduledDay[timelineStart.id], '2026-12-07T08:45/2026-12-07T11:45');
  assert.equal(scheduledDay[timelineEnd.id] ?? null, null);
  await timelinePicker.getByRole('status').getByText('표시할 항목이 없습니다.', { exact: true }).waitFor();
  await timelineSearch.press('Escape');
  await timelinePicker.waitFor({ state: 'hidden' });
  await timelineTrigger(0).waitFor({ state: 'hidden' });
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified the Timeline no-date picker filters results, opens without changes, and saves date-only and timed ranges for existing rows.');
  console.log('Verified timeline imports on tracks and scheduled bars preserve page identity, adopt the group, and leave dates empty.');

  stage = 'importing sidebar documents on timeline table rows without setting dates';
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  const timelineTableRows = page.locator(`.qdb-timeline-table-row[data-row-id][data-group-key='${groupKey('drop-active')}']`);
  const timelineTableRow = (id: string) => timelineTableRows.and(page.locator(`[data-row-id="${id}"]`));
  const activeTimelineOrder = () => timelineTableRows.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id')));
  const tableRowTitle = timelineTableRow(timelineAnchorId).locator('[data-property-id="title"]');
  const importTimelineTableDoc = async (document: Page, position: 'before' | 'after') => {
    const response = await dragDocumentTo(document, tableRowTitle, position === 'before' ? 'upper-third' : 'lower-third');
    assert.deepEqual(response.request().postDataJSON(), {
      ids: [document.id], destination: { kind: 'database', databaseId: timelineDatabase.id },
      placement: { viewId: timelineViewId, position, rowId: timelineAnchorId,
        group: { propertyId: status.id, key: groupKey('drop-active') } },
    });
    const result = await response.json() as LibraryMoveResult;
    const row = result.rows?.[0];
    assert.ok(row);
    assert.equal(row.pageId, document.id);
    await timelineTableRow(row.rowId).waitFor();
    await timelineTrack(row.rowId).getByText('날짜 없음', { exact: true }).waitFor();
    assert.equal((await request<Page>(pageApi(document.id))).parentId, timelineDatabase.id);
    const cells = (await request<DbData>(timelineApi)).rows.find(({ id }) => id === row.rowId)?.cells;
    assert.equal(cells?.[status.id], 'drop-active');
    assert.equal(cells?.[timelineStart.id] ?? null, null);
    assert.equal(cells?.[timelineEnd.id] ?? null, null);
    return { rowId: row.rowId, receipt: result.rowImportHistory };
  };
  const timelineAfter = await importTimelineTableDoc(timelineTableAfterDoc, 'after');
  const timelineBefore = await importTimelineTableDoc(timelineTableBeforeDoc, 'before');
  const assertTableImportOrder = async () => {
    const order = await activeTimelineOrder();
    const anchor = order.indexOf(timelineAnchorId);
    assert.ok(anchor >= 1);
    assert.deepEqual(order.slice(anchor - 1, anchor + 2), [timelineBefore.rowId, timelineAnchorId, timelineAfter.rowId]);
  };
  await assertTableImportOrder();

  const timelineUndo = timelineBefore.receipt;
  assert.ok(timelineUndo);
  const applyTimelineHistory = async (direction: 'undo' | 'redo', version: number) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/move/row-import-history'
        && entry.request().postDataJSON()?.direction === direction),
      page.keyboard.press(direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z'),
    ]);
    assert.ok(response.ok(), await response.text());
    const result = await response.json() as LibraryMoveResult;
    assert.deepEqual(result.rowImportHistory, { id: timelineUndo.id, version });
  };
  await applyTimelineHistory('undo', 1);
  await timelineTableRow(timelineBefore.rowId).waitFor({ state: 'detached' });
  const timelineSource = page.locator(`.sidebar .nav-row-link[href="/${timelineTableBeforeDoc.id}"]`);
  await timelineSource.waitFor();
  assert.equal((await request<Page>(pageApi(timelineTableBeforeDoc.id))).parentId, null);
  await applyTimelineHistory('redo', 2);
  await timelineSource.waitFor({ state: 'detached' });
  await page.reload();
  await timelineTrack(timelineBefore.rowId).getByText('날짜 없음', { exact: true }).waitFor();
  await assertTableImportOrder();
  console.log('Verified timeline table row imports preserve placement, status and empty dates across undo, redo and reload.');

  stage = 'persisting the timeline zoom independently on native and linked views';
  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'week');
  assert.equal((await request<DbData>(timelineApi)).views.find(({ id }) => id === timelineViewId)?.timelineScale, 'week');
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineRangeView}`);
  assert.equal(await timelineScale.inputValue(), 'day');
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  assert.equal(await timelineScale.inputValue(), 'week');

  const timelineHost = await makePage('연결된 타임라인의 확대 단계 검증', { type: 'database' });
  const timelineLinkId = crypto.randomUUID();
  const timelineLinkApi = `/api/database/linked/${timelineLinkId}`;
  const timelineLinkUrl = `${origin}/${timelineHost.id}?view=${timelineLinkId}`;
  await request(`/api/database/${timelineHost.id}/linked-sources`, 'POST', { id: timelineLinkId, sourceId: timelineDatabase.id });
  const timelineLink = await request<{ data: DbData; viewRevision: string }>(timelineLinkApi);
  await request(timelineLinkApi, 'PATCH', { viewRevision: timelineLink.viewRevision,
    view: { ...timelineLink.data.views[0], type: 'timeline', dateProperty: timelineStart.id } });
  await page.goto(timelineLinkUrl);
  assert.equal(await timelineScale.inputValue(), 'month');
  await saveTimelineScale(timelineLinkApi, 'PATCH', 'quarter');
  assert.equal((await request<{ data: DbData }>(timelineLinkApi)).data.views[0].timelineScale, 'quarter');
  await page.reload();
  assert.equal(await timelineScale.inputValue(), 'quarter');
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  assert.equal(await timelineScale.inputValue(), 'week');
  console.log('Verified new timelines start at Month and zoom persists independently for native and linked timelines.');

  stage = 'keyboard navigation follows timeline table rows and stops at the opened group';
  await timelineTableRow(timelineBefore.rowId).locator('.qdb-timeline-row-title').click();
  await peekHeading(timelineTableBeforeDoc.title).waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading('타임라인 날짜가 있는 행').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'), timelineViewId);
  assert.equal(new URL(page.url()).searchParams.get('row'), timelineAnchorId);
  assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), 'side');
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading(timelineTableBeforeDoc.title).waitFor();
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });

  await bar.click();
  await peekHeading('타임라인 날짜가 있는 행').waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading(timelineTableAfterDoc.title).waitFor();
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading('타임라인 날짜가 있는 행').waitFor();
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });

  const activeOrder = await activeTimelineOrder();
  const allTimelineOrder = await page.locator('.qdb-timeline-table-row[data-row-id]').evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-row-id')));
  assert.ok(activeOrder.length > 1 && allTimelineOrder.length > activeOrder.length);
  const precedingGroup = allTimelineOrder.indexOf(activeOrder[0]) > 0;
  const outerTimelineRow = precedingGroup ? activeOrder[0] : activeOrder.at(-1);
  const innerTimelineRow = precedingGroup ? activeOrder[1] : activeOrder.at(-2);
  assert.ok(outerTimelineRow && innerTimelineRow);
  await timelineTableRow(outerTimelineRow).locator('.qdb-timeline-row-title').click();
  await peekPanel.waitFor();
  await page.keyboard.press(`${peekShortcut}${precedingGroup ? 'K' : 'J'}`);
  assert.equal(new URL(page.url()).searchParams.get('row'), outerTimelineRow);
  await page.keyboard.press(`${peekShortcut}${precedingGroup ? 'J' : 'K'}`);
  await page.waitForURL((url) => url.searchParams.get('row') === innerTimelineRow);

  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  const timelineTableToggle = page.locator('.qdb-timeline-controls').getByRole('button', { name: '항목 목록', exact: true });
  await timelineTableToggle.click();
  await page.locator('.qdb-timeline-table').waitFor({ state: 'hidden' });
  await timelineTrack(timelineAfter.rowId).waitFor({ state: 'hidden' });
  const plottedNextId = activeOrder.slice(activeOrder.indexOf(timelineAnchorId) + 1)
    .find((id) => id === timelineTrackRow.rowId || id === timelineBarRow.rowId);
  assert.ok(plottedNextId);
  await bar.click();
  await peekHeading('타임라인 날짜가 있는 행').waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await page.waitForURL((url) => url.searchParams.get('row') === plottedNextId);
  await peekHeading(plottedNextId === timelineTrackRow.rowId ? timelineTrackDoc.title : timelineBarDoc.title).waitFor();
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading('타임라인 날짜가 있는 행').waitFor();
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  await timelineTableToggle.click();
  await page.locator('.qdb-timeline-table').waitFor();

  await timelineTrigger(2).click();
  await timelinePicker.getByRole('button', { name: `${timelineTableBeforeDoc.title} 열기`, exact: true }).click();
  await peekHeading(timelineTableBeforeDoc.title).waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  assert.equal(new URL(page.url()).searchParams.get('row'), timelineBefore.rowId);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });

  const timelineLinkForKeys = await request<{ data: DbData; viewRevision: string }>(timelineLinkApi);
  await request(timelineLinkApi, 'PATCH', { viewRevision: timelineLinkForKeys.viewRevision,
    view: { ...timelineLinkForKeys.data.views[0], rowOrder: [timelineAfter.rowId, timelineAnchorId, timelineBefore.rowId],
      filters: [{ id: 'timeline-rows-for-keys', propertyId: titleProperty.id, operator: 'contains', value: '타임라인 왼쪽 표 행' }] } });
  await page.goto(timelineLinkUrl);
  const linkedTimelineTable = page.locator('.qdb-timeline-table');
  await linkedTimelineTable.getByRole('button', { name: timelineTableAfterDoc.title, exact: true }).click();
  await peekHeading(timelineTableAfterDoc.title).waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading(timelineTableBeforeDoc.title).waitFor();
  assert.equal(page.url(), timelineLinkUrl);
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading(timelineTableAfterDoc.title).waitFor();
  console.log('Verified native and linked Timeline peeks from tables and plotted bars, group boundaries, filtered rows, and the separate undated picker.');

  stage = 'moving and resizing timed timeline bars in quarter-hour steps';
  const timedBarId = 'timeline-edit-timed-range';
  const dateOnlyBarId = 'timeline-edit-date-only-range';
  const timedRange = (start: string, end: string) => `2026-12-07T${start}:12+09:00/2026-12-07T${end}:12+09:00`;
  for (const [id, date] of [[timedBarId, timedRange('11:30', '12:30')], [dateOnlyBarId, '2026-12-07/2026-12-08']]) {
    await request(`${timelineApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title: id, [timelineStart.id]: date }, createdAt: now, updatedAt: now,
    } });
  }
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineRangeView}`);
  assert.equal(await timelineScale.inputValue(), 'day');
  const timedBar = timelineTrack(timedBarId).locator('.qdb-timeline-bar');
  const trackResize = (id: string, edge: 'start' | 'end') =>
    timelineTrack(id).locator(`.qdb-timeline-resize[data-edge="${edge}"]`);
  const dragTimelineBar = async (target: Locator, dx: number) => {
    await target.scrollIntoViewIfNeeded();
    const bounds = await target.boundingBox();
    assert.ok(bounds);
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 4 });
    await page.mouse.up();
  };
  const saveTimelineBar = async (id: string, value: string, gesture: () => Promise<unknown>) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => {
        if (new URL(entry.url()).pathname !== `${timelineApi}/mutate`) return false;
        const action = entry.request().postDataJSON() as DbMutation | null;
        return action?.type === 'row.update' && action.id === id;
      }),
      gesture(),
    ]);
    assert.ok(response.ok(), await response.text());
    const cells = (await response.json() as DbData).rows.find((row) => row.id === id)?.cells;
    assert.equal(cells?.[timelineStart.id], value);
    const [start, end] = value.split('/');
    await timelineTrack(id).locator(`.qdb-timeline-bar[data-start="${start}"][data-end="${end}"]`).waitFor();
  };
  await saveTimelineBar(timedBarId, timedRange('11:45', '12:45'), () => dragTimelineBar(timedBar, 13));
  await saveTimelineBar(timedBarId, timedRange('11:45', '13:00'), () => dragTimelineBar(trackResize(timedBarId, 'end'), 13));
  await saveTimelineBar(timedBarId, timedRange('11:30', '13:00'), () => trackResize(timedBarId, 'start').press('ArrowLeft'));
  await saveTimelineBar(dateOnlyBarId, '2026-12-07/2026-12-09', () => trackResize(dateOnlyBarId, 'end').press('ArrowRight'));
  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'hours');
  await page.locator('.qdb-timeline-controls').getByRole('button', { name: '오늘', exact: true }).click();
  await saveTimelineBar(timedBarId, timedRange('11:15', '13:00'), () => dragTimelineBar(trackResize(timedBarId, 'start'), -73));
  await page.reload();
  assert.equal(await timedBar.getAttribute('data-start'), '2026-12-07T11:15:12+09:00');
  assert.equal(await timedBar.getAttribute('data-end'), '2026-12-07T13:00:12+09:00');
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified timed bars move and resize by a quarter hour, preserve offset and seconds, and keep date-only keyboard resizing at one day.');

  stage = 'scheduling existing undated timeline rows directly on chart tracks';
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(`${origin}/${timelineDatabase.id}?view=${timelineViewId}`);
  await saveTimelineScale(`${timelineApi}/mutate`, 'POST', 'day');
  const todayTimelineButton = page.locator('.qdb-timeline-controls').getByRole('button', { name: '오늘', exact: true });
  await todayTimelineButton.click();
  const trackPoint = async (track: Locator, offset: number) => track.evaluate((element, delta) => {
    const scroller = element.closest('.qdb-timeline-scroll')!;
    const table = scroller.querySelector('.qdb-timeline-table');
    const scroll = scroller.getBoundingClientRect();
    const row = element.getBoundingClientRect();
    return { x: scroll.left + scroller.clientLeft + (scroller.clientWidth + (table?.clientWidth ?? 0)) / 2 + delta,
      y: row.top + row.height / 2 };
  }, offset);
  const clickTrack = timelineTrack(timelineAfter.rowId);
  const clickPoint = await trackPoint(clickTrack, -20);
  const clickPreview = clickTrack.locator('.qdb-timeline-schedule-preview');
  await page.mouse.move(clickPoint.x, clickPoint.y);
  await clickPreview.waitFor();
  assert.equal(await clickTrack.evaluate((track) => getComputedStyle(track).cursor), 'crosshair');
  await timelineTrigger(2).waitFor();
  const [directSchedule] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${timelineApi}/mutate` &&
      entry.request().postDataJSON()?.type === 'row.update'),
    page.mouse.click(clickPoint.x, clickPoint.y),
  ]);
  assert.ok(directSchedule.ok(), await directSchedule.text());
  const directSaved = await request<DbData>(timelineApi);
  const directRow = directSaved.rows.find(({ id }) => id === timelineAfter.rowId);
  assert.equal(directRow?.pageId, timelineTableAfterDoc.id);
  assert.equal(directRow?.cells[timelineStart.id], '2026-12-07T11:30');
  assert.equal(directRow?.cells[timelineEnd.id], '2026-12-07T14:30');
  await clickTrack.locator('.qdb-timeline-bar').waitFor();
  await timelineTrigger(1).waitFor();

  await page.goto(timelineLinkUrl);
  await saveTimelineScale(timelineLinkApi, 'PATCH', 'day');
  await todayTimelineButton.click();
  const dragTrack = timelineTrack(timelineBefore.rowId);
  const dragPoint = await trackPoint(dragTrack, -32);
  const dragPreview = dragTrack.locator('.qdb-timeline-schedule-preview');
  await page.mouse.move(dragPoint.x, dragPoint.y);
  await dragPreview.waitFor();
  const initialPreview = await dragPreview.boundingBox();
  assert.ok(initialPreview && initialPreview.width > 145 && initialPreview.width < 165);
  await page.mouse.down();
  await page.mouse.move(dragPoint.x + 220, dragPoint.y, { steps: 6 });
  assert.deepEqual(await dragPreview.boundingBox(), initialPreview);
  await timelineTrigger(1).waitFor();
  const [dragSchedule] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${timelineApi}/mutate` &&
      entry.request().postDataJSON()?.type === 'row.update'),
    page.mouse.up(),
  ]);
  assert.ok(dragSchedule.ok(), await dragSchedule.text());
  await dragTrack.locator('.qdb-timeline-bar').waitFor();
  await timelineTrigger(1).waitFor({ state: 'hidden' });
  const dragSaved = await request<DbData>(timelineApi);
  assert.equal(dragSaved.rows.length, directSaved.rows.length);
  const dragRow = dragSaved.rows.find(({ id }) => id === timelineBefore.rowId);
  assert.equal(dragRow?.pageId, timelineTableBeforeDoc.id);
  assert.equal(dragRow?.cells[timelineStart.id], '2026-12-07T11:15/2026-12-07T14:15');
  await page.reload();
  assert.equal(await dragTrack.locator('.qdb-timeline-bar').getAttribute('data-start'), '2026-12-07T11:15');
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified direct timeline scheduling previews, existing page identity, and a fixed range anchored to the press even when the pointer moves.');

  stage = 'dropping sidebar documents at grouped list row edges';
  const listDatabase = await makePage('목록에서 문서를 옮길 데이터베이스', { type: 'database' });
  const listApi = `/api/database/${listDatabase.id}`;
  const groupedListId = 'import-grouped-list';
  const plainListId = 'import-plain-list';
  const listAnchorId = 'list-anchor-row';
  const listLastId = 'list-last-row';
  await request(`${listApi}/mutate`, 'POST', { type: 'property.add', property: status });
  for (const [id, title] of [[listAnchorId, '목록 기준 행'], [listLastId, '목록 마지막 행']]) {
    await request(`${listApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title, [status.id]: 'drop-active' }, createdAt: now, updatedAt: now,
    } });
  }
  await request(`${listApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: groupedListId, name: '그룹 목록', type: 'list', filters: [], sorts: [],
    groupBy: status.id, groupSettings, rowOrder: [listAnchorId, listLastId],
  } });
  await request(`${listApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: plainListId, name: '일반 목록', type: 'list', filters: [], sorts: [],
    rowOrder: [listAnchorId, listLastId],
  } });
  const listBeforeDoc = await makePage('그룹 목록 행 위에 놓을 문서');
  const listAfterDoc = await makePage('그룹 목록 행 아래에 놓을 문서');
  const plainEdgeDoc = await makePage('일반 목록 행 위에 놓을 문서');
  const listNestedDoc = await makePage('목록 행에 넣을 하위 문서');
  const listNestedBody = '목록 행에 넣어도 원래 문서 본문이 남습니다';
  await saveBody(listNestedDoc, listNestedBody);
  const listRowAt = (id: string) => page.locator(`.qdb-list-row[data-row-id="${id}"]`);
  const listOrder = (list: Locator) => list.locator('.qdb-list-row').evaluateAll((entries) =>
    entries.map((entry) => entry.getAttribute('data-row-id')),
  );
  const verifyListPlacement = async (document: Page, viewId: string, edge: 'before' | 'after', grouped: boolean) => {
    const response = await dragDocumentTo(document, listRowAt(listAnchorId), edge);
    assert.deepEqual(response.request().postDataJSON(), { ids: [document.id], destination: { kind: 'database', databaseId: listDatabase.id },
      placement: { viewId, position: edge, rowId: listAnchorId,
        ...(grouped && { group: { propertyId: status.id, key: groupKey('drop-active') } }) } });
    const imported = ((await response.json()) as LibraryMoveResult).rows?.[0];
    assert.equal(imported?.pageId, document.id);
    assert.ok(imported);
    await listRowAt(imported.rowId).waitFor();
    return imported.rowId;
  };
  await page.goto(`${origin}/${listDatabase.id}?view=${groupedListId}`);
  const beforeListRow = await verifyListPlacement(listBeforeDoc, groupedListId, 'before', true);
  const afterListRow = await verifyListPlacement(listAfterDoc, groupedListId, 'after', true);
  const groupedList = page.locator(`.qdb-card-group[data-group-key='${groupKey('drop-active')}'] .qdb-list`);
  await page.reload();
  await listRowAt(afterListRow).waitFor();
  assert.deepEqual(await listOrder(groupedList), [beforeListRow, listAnchorId, afterListRow, listLastId]);
  const savedList = await request<DbData>(listApi);
  for (const id of [beforeListRow, afterListRow])
    assert.equal(savedList.rows.find((row) => row.id === id)?.cells[status.id], 'drop-active');

  stage = 'dropping beside and onto rows in an ungrouped list';
  await page.goto(`${origin}/${listDatabase.id}?view=${plainListId}`);
  const plainListRow = await verifyListPlacement(plainEdgeDoc, plainListId, 'before', false);
  const plainList = page.locator('.qdb-list');
  assert.deepEqual((await listOrder(plainList)).slice(0, 3), [plainListRow, listAnchorId, listLastId]);
  const nestedListMove = await dragDocumentTo(listNestedDoc, listRowAt(listAnchorId));
  const afterListNesting = await request<DbData>(listApi);
  const listParentPageId = afterListNesting.rows.find(({ id }) => id === listAnchorId)?.pageId;
  assert.ok(listParentPageId);
  assert.deepEqual(nestedListMove.request().postDataJSON(), { ids: [listNestedDoc.id],
    destination: { kind: 'page', pageId: listParentPageId },
    rowDestination: { databaseId: listDatabase.id, rowId: listAnchorId } });
  assert.equal((await readBody(listNestedDoc, listNestedBody)).parentId, listParentPageId);
  assert.equal(afterListNesting.rows.length, savedList.rows.length + 1);
  await listRowAt(listAnchorId).getByRole('button', { name: '목록 기준 행', exact: true }).click();
  const nestedListLink = page.locator('.qdb-row-child-pages').getByRole('link', { name: listNestedDoc.title, exact: true });
  await nestedListLink.click();
  await page.waitForURL((url) => url.pathname === `/${listNestedDoc.id}`);
  await page.getByText(listNestedBody, { exact: true }).waitFor();
  console.log('Verified list row edges retain placement and grouping, while center drops nest the original document.');

  stage = 'keyboard navigation follows visible list and gallery items';
  const cardPeekDatabase = await makePage('목록과 갤러리 키보드 탐색', { type: 'database' });
  const cardPeekApi = `/api/database/${cardPeekDatabase.id}`;
  const cardGroup = { id: 'peek-category', name: '이동 그룹', type: 'multi_select' as const, options: [
    { id: 'peek-first-group', name: 'A 그룹', color: 'blue' },
    { id: 'peek-second-group', name: 'B 그룹', color: 'green' },
  ] };
  await request(`${cardPeekApi}/mutate`, 'POST', { type: 'property.add', property: cardGroup });
  const cardRows = [
    { id: 'peek-shared', title: '탐색 공통 항목', categories: ['peek-first-group', 'peek-second-group'] },
    { id: 'peek-hidden', title: '필터로 제외된 항목', categories: ['peek-second-group'] },
    { id: 'peek-first-only', title: '탐색 첫 그룹 항목', categories: ['peek-first-group'] },
    { id: 'peek-second-only', title: '탐색 둘째 그룹 항목', categories: ['peek-second-group'] },
  ];
  for (const { id, title, categories } of cardRows) {
    await request(`${cardPeekApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title, [cardGroup.id]: categories }, createdAt: now, updatedAt: now },
    });
  }
  const [sharedCard, filteredCard, firstGroupCard, secondGroupCard] = cardRows;
  for (const type of ['list', 'gallery'] as const) {
    for (const linked of [false, true]) {
      const grouped = linked === (type === 'list');
      const viewId = linked ? crypto.randomUUID() : `peek-${type}-view`;
      const view = {
        id: viewId, name: `키보드 ${type}`, type, sorts: [], rowOrder: cardRows.map(({ id }) => id),
        filters: [{ id: 'visible-titles', propertyId: titleProperty.id, operator: 'contains', value: '탐색' }],
        ...(grouped && { groupBy: cardGroup.id, groupSettings: { propertyId: cardGroup.id, hideEmpty: true } }),
      };
      if (linked) {
        await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: viewId, sourceId: cardPeekDatabase.id });
        const linkedCardApi = `/api/database/linked/${viewId}`;
        const linkedCardView = await request<{ viewRevision: string; data: DbData }>(linkedCardApi);
        await request(linkedCardApi, 'PATCH', { viewRevision: linkedCardView.viewRevision,
          view: { ...linkedCardView.data.views[0], ...view } });
      } else {
        await request(`${cardPeekApi}/mutate`, 'POST', { type: 'view.add', view });
      }
      await page.goto(`${origin}/${linked ? linkHost.id : cardPeekDatabase.id}?view=${viewId}`);
      const hostUrl = page.url();
      const layout = page.locator(type === 'list' ? '.qdb-list' : '.qdb-gallery');
      const currentLayout = grouped
        ? page.locator(`.qdb-card-group[data-group-key='${groupKey('peek-second-group')}']`).locator(layout)
        : layout;
      const titleButton = currentLayout.getByRole('button', { name: sharedCard.title, exact: true });
      await titleButton.waitFor();
      assert.equal(await layout.locator(`[data-row-id="${filteredCard.id}"]`).count(), 0);
      if (grouped) assert.equal(await layout.getByRole('button', { name: sharedCard.title, exact: true }).count(), 2);
      await titleButton.click();
      await peekHeading(sharedCard.title).waitFor();
      await page.keyboard.press(`${peekShortcut}J`);
      const next = grouped ? secondGroupCard : firstGroupCard;
      await peekHeading(next.title).waitFor();
      assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), type === 'list' ? 'side' : 'center');
      if (linked) assert.equal(page.url(), hostUrl);
      else {
        assert.equal(new URL(page.url()).searchParams.get('row'), next.id);
        assert.equal(new URL(page.url()).searchParams.get('view'), viewId);
      }
      if (grouped) {
        await page.keyboard.press(`${peekShortcut}J`);
        assert.equal(await peekHeading(next.title).count(), 1);
      }
      await page.keyboard.press(`${peekShortcut}K`);
      await peekHeading(sharedCard.title).waitFor();
      await peekClose.click();
      await peekPanel.waitFor({ state: 'hidden' });
    }
  }
  console.log('Verified native and linked list and gallery peek navigation, filtered cards and independent groups.');

  stage = 'assigning a sidebar document to an empty calendar date';
  const calendarDatabase = await makePage('달력 날짜에 문서를 옮길 데이터베이스', { type: 'database' });
  const calendarApi = `/api/database/${calendarDatabase.id}`;
  const calendarViewId = 'import-calendar';
  const previousDateId = 'old-calendar-date';
  const activeDateId = 'calendar-date';
  for (const [id, name] of [[previousDateId, '이전 날짜 속성'], [activeDateId, '달력 날짜 속성']]) {
    await request(`${calendarApi}/mutate`, 'POST', { type: 'property.add', property: { id, name, type: 'date' } });
  }
  await request(`${calendarApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: 'undated-calendar-row', cells: { title: '날짜 없는 항목' }, createdAt: now, updatedAt: now,
  } });
  await request(`${calendarApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: calendarViewId, name: '문서 이동 달력', type: 'calendar', dateProperty: previousDateId, filters: [], sorts: [],
  } });
  const calendarDocument = await makePage('달력의 빈 날짜 칸에 놓을 문서');
  const calendarBody = '달력에 옮겨도 유지되는 원래 문서 본문';
  await saveBody(calendarDocument, calendarBody);
  const calendarEventDocument = await makePage('달력 일정 위에 놓을 문서');
  const calendarEventBody = '기존 일정 위에 놓아도 유지되는 문서 본문';
  await saveBody(calendarEventDocument, calendarEventBody);
  const calendarRangeDocument = await makePage('달력 기간 일정 위에 놓을 문서');
  const calendarRangeBody = '기간 일정 위에 놓아도 유지되는 문서 본문';
  await saveBody(calendarRangeDocument, calendarRangeBody);
  await request(`${calendarApi}/mutate`, 'POST', { type: 'view.update', id: calendarViewId, patch: { dateProperty: activeDateId } });
  const beforeCalendar = await request<DbData>(calendarApi);
  const calendarMovePayload = {
    ids: [calendarDocument.id], destination: { kind: 'database', databaseId: calendarDatabase.id },
  };
  const calendarPlacement = { position: 'calendarDate', viewId: calendarViewId, propertyId: activeDateId };
  const tryCalendarDrop = (propertyId: string, date: string) => owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ...calendarMovePayload, placement: { ...calendarPlacement, propertyId, date } },
  });
  assert.equal((await tryCalendarDrop(previousDateId, '2026-12-17')).status(), 409);
  assert.equal((await tryCalendarDrop(activeDateId, '2026-02-30')).status(), 400);
  assert.equal((await tryCalendarDrop(activeDateId, '2026-12-17T12:00:00Z')).status(), 400);
  assert.equal((await readBody(calendarDocument, calendarBody)).parentId, null);
  assert.equal((await request<DbData>(calendarApi)).revision, beforeCalendar.revision);

  await page.goto(`${origin}/${calendarDatabase.id}?view=${calendarViewId}`);
  const firstCalendarDate = await page.locator('.qdb-calendar-grid [data-calendar-date]').first().getAttribute('data-calendar-date');
  assert.equal(new Date(`${firstCalendarDate}T12:00:00`).getDay(), 0, 'Calendar columns start on Sunday');
  const yearAndMonth = await page.evaluate(() => {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  });
  const calendarDate = `${yearAndMonth}-17`;
  const calendarDay = page.locator(`.qdb-day[data-calendar-date="${calendarDate}"]`);
  const weekForDate = (day: string) => page.locator('.qdb-calendar-week-grid').filter({
    has: page.locator(`.qdb-day[data-calendar-date="${day}"]`),
  });
  const calendarSpanAt = (day: string, rowId: string) =>
    weekForDate(day).locator(`.qdb-calendar-span[data-calendar-span-row="${rowId}"]`);
  const calendarX = async (event: Locator, day: string) => {
    await event.scrollIntoViewIfNeeded();
    const [eventBounds, dayBounds] = await Promise.all([
      event.boundingBox(), page.locator(`.qdb-day[data-calendar-date="${day}"]`).boundingBox(),
    ]);
    assert.ok(eventBounds && dayBounds);
    const x = dayBounds.x + dayBounds.width / 2 - eventBounds.x;
    assert.ok(x > 0 && x < eventBounds.width, `Event must cover ${day}: ${JSON.stringify({ eventBounds, dayBounds })}`);
    return x;
  };
  const undatedCount = page.locator('.qdb-calendar > header').getByRole('button', { name: /^날짜 없음\(/ });
  const countBeforeDrop = await undatedCount.innerText();
  assert.match(countBeforeDrop, /\(1\)$/);
  assert.equal(await calendarDay.locator('[data-row-id]').count(), 0);
  const calendarDrop = await dragDocumentTo(calendarDocument, calendarDay);
  assert.deepEqual(calendarDrop.request().postDataJSON(), {
    ...calendarMovePayload, placement: { ...calendarPlacement, date: calendarDate },
  });
  const calendarRow = ((await calendarDrop.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(calendarRow?.pageId, calendarDocument.id);
  assert.ok(calendarRow);
  const afterCalendar = await request<DbData>(calendarApi);
  const calendarCells = afterCalendar.rows.find(({ id }) => id === calendarRow.rowId)?.cells;
  assert.equal(calendarCells?.[activeDateId], calendarDate);
  assert.equal(calendarCells?.[previousDateId] ?? null, null);
  assert.deepEqual(afterCalendar.views, beforeCalendar.views);
  assert.equal((await readBody(calendarDocument, calendarBody)).parentId, calendarDatabase.id);
  await page.reload();
  await calendarDay.locator(`[data-row-id="${calendarRow.rowId}"]`).waitFor();
  assert.equal(await undatedCount.innerText(), countBeforeDrop);
  console.log('Verified a calendar day drop preserves original page identity and saves only the selected calendar date.');

  stage = 'dropping directly onto a calendar event without accepting occupied cell whitespace';
  await calendarDay.scrollIntoViewIfNeeded();
  const blankDayEvents = await calendarDay.evaluate((day, sourceId) => {
    const bounds = day.getBoundingClientRect();
    const coordinates = { clientX: bounds.left + 12, clientY: bounds.bottom - 8 };
    const hit = document.elementFromPoint(coordinates.clientX, coordinates.clientY);
    if (hit !== day) return null;
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('application/x-quilt-sidebar-document', sourceId);
    return ['dragover', 'drop'].map((type) => day.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer, ...coordinates,
    })));
  }, calendarEventDocument.id);
  assert.deepEqual(blankDayEvents, [true, true], 'Occupied calendar whitespace must ignore a sidebar document drop');
  assert.equal((await readBody(calendarEventDocument, calendarEventBody)).parentId, null);
  assert.equal((await request<DbData>(calendarApi)).revision, afterCalendar.revision);

  const dropOnCalendarEvent = async (document: Page, body: string, date: string) => {
    const day = page.locator(`.qdb-day[data-calendar-date="${date}"]`);
    const event = calendarSpanAt(date, calendarRow.rowId);
    const response = await dragDocumentTo(document, event, undefined, await calendarX(event, date));
    assert.deepEqual(response.request().postDataJSON(), {
      ids: [document.id], destination: { kind: 'database', databaseId: calendarDatabase.id },
      placement: { ...calendarPlacement, date },
    });
    const imported = ((await response.json()) as LibraryMoveResult).rows?.[0];
    assert.equal(imported?.pageId, document.id);
    assert.ok(imported);
    const saved = await request<DbData>(calendarApi);
    const cells = saved.rows.find(({ id }) => id === imported.rowId)?.cells;
    assert.equal(cells?.[activeDateId], date);
    assert.equal(cells?.[previousDateId] ?? null, null);
    assert.equal((await readBody(document, body)).parentId, calendarDatabase.id);
    await page.reload();
    await day.locator(`[data-row-id="${imported.rowId}"]`).waitFor();
    await event.waitFor();
    return saved;
  };
  const afterEventDrop = await dropOnCalendarEvent(calendarEventDocument, calendarEventBody, calendarDate);
  assert.equal(afterEventDrop.rows.length, afterCalendar.rows.length + 1);
  assert.deepEqual(afterEventDrop.rows.find(({ id }) => id === calendarRow.rowId), afterCalendar.rows.find(({ id }) => id === calendarRow.rowId));
  assert.equal((await readBody(calendarDocument, calendarBody)).parentId, calendarDatabase.id);

  stage = 'dropping onto a range event uses the clicked calendar day';
  const rangeDay = `${yearAndMonth}-18`;
  const eventRange = `${calendarDate}/${yearAndMonth}-19`;
  const beforeRangeDrop = await request<DbData>(`${calendarApi}/mutate`, 'POST', {
    type: 'row.update', id: calendarRow.rowId, cells: { [activeDateId]: eventRange },
  });
  await page.reload();
  const afterRangeDrop = await dropOnCalendarEvent(calendarRangeDocument, calendarRangeBody, rangeDay);
  assert.equal(afterRangeDrop.rows.length, beforeRangeDrop.rows.length + 1);
  assert.equal(afterRangeDrop.rows.find(({ id }) => id === calendarRow.rowId)?.cells[activeDateId], eventRange);
  console.log('Verified occupied calendar days accept event drops on the clicked date and preserve existing events.');

  stage = 'searching and scheduling existing undated calendar rows';
  const calendarUndatedOpenId = 'calendar-undated-open';
  const calendarUndatedNextId = 'calendar-undated-next';
  const calendarUndatedDragId = 'calendar-undated-drag';
  for (const [id, title] of [[calendarUndatedOpenId, '열기만 할 페이지'],
    [calendarUndatedNextId, '다음 달에 배치할 일정'], [calendarUndatedDragId, '드래그해 배치할 일정']]) {
    await request(`${calendarApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title, [previousDateId]: calendarDate }, createdAt: now, updatedAt: now },
    });
  }
  const calendarUrl = `${origin}/${calendarDatabase.id}?view=${calendarViewId}`;
  await page.goto(calendarUrl);
  const calendarToolbar = page.locator('.qdb-calendar > header');
  const pickerPanel = page.locator('.qdb-calendar').getByRole('dialog', { name: '날짜 없음', exact: true });
  const pickerSearch = pickerPanel.getByRole('searchbox', { name: /페이지를 검색/ });
  const clickUndated = async (count: number) => {
    await calendarToolbar.getByRole('button', { name: `날짜 없음(${count})`, exact: true }).click();
    await pickerSearch.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.qdb-calendar .qdb-unscheduled-picker input'));
  };
  const calendarValue = async (rowId: string) => (await request<DbData>(calendarApi)).rows.find(({ id }) => id === rowId)?.cells;
  const recordSchedule = async (rowId: string, day: string, interaction: () => Promise<void>, visible = true) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${calendarApi}/mutate` &&
        entry.request().postDataJSON()?.type === 'row.update' && entry.request().postDataJSON()?.id === rowId),
      interaction(),
    ]);
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(response.request().postDataJSON()?.cells, { [activeDateId]: day });
    if (visible) await page.locator(`.qdb-day[data-calendar-date="${day}"] [data-row-id="${rowId}"]`).waitFor();
    assert.equal((await calendarValue(rowId))?.[activeDateId], day);
  };

  await clickUndated(4);
  await pickerSearch.fill('열기만 할');
  await pickerPanel.getByRole('button', { name: '열기만 할 페이지 열기', exact: true }).click();
  await page.locator('.qdb-row-detail').waitFor();
  assert.equal((await calendarValue(calendarUndatedOpenId))?.[activeDateId] ?? null, null);
  await page.goto(calendarUrl);

  const todayDate = await page.locator('.qdb-day.today').getAttribute('data-calendar-date');
  assert.ok(todayDate);
  await clickUndated(4);
  await pickerSearch.fill('없는 항목');
  assert.equal(await pickerPanel.locator('li').count(), 1);
  await recordSchedule('undated-calendar-row', todayDate,
    () => pickerPanel.getByRole('button', { name: '날짜 없는 항목', exact: true }).click());
  await pickerSearch.waitFor();
  await calendarToolbar.getByRole('button', { name: '날짜 없음(3)', exact: true }).click();
  await pickerPanel.waitFor({ state: 'hidden' });

  await calendarToolbar.getByRole('button', { name: '다음 달', exact: true }).click();
  const firstVisibleDay = await page.locator('.qdb-day').first().getAttribute('data-calendar-date');
  assert.ok(firstVisibleDay);
  await clickUndated(3);
  await recordSchedule(calendarUndatedNextId, firstVisibleDay,
    () => pickerPanel.getByRole('button', { name: '다음 달에 배치할 일정', exact: true }).click());
  assert.equal((await calendarValue(calendarUndatedNextId))?.[previousDateId], calendarDate);
  await calendarToolbar.getByRole('button', { name: '날짜 없음(2)', exact: true }).click();

  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  await clickUndated(2);
  await pickerSearch.fill('드래그해');
  const rangeTarget = calendarSpanAt(calendarDate, calendarRow.rowId);
  await recordSchedule(calendarUndatedDragId, calendarDate, async () => pickerPanel.getByRole('button', {
    name: '드래그해 배치할 일정', exact: true,
  }).dragTo(rangeTarget, { targetPosition: { x: await calendarX(rangeTarget, calendarDate), y: 12 } }));
  await calendarToolbar.getByRole('button', { name: '날짜 없음(1)', exact: true }).waitFor();
  await page.reload();
  await calendarDay.locator(`[data-row-id="${calendarUndatedDragId}"]`).waitFor();
  assert.equal((await calendarValue(calendarUndatedDragId))?.[previousDateId], calendarDate);
  stage = 'scheduling an undated row through a linked calendar';
  const calendarLinkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: calendarLinkId, sourceId: calendarDatabase.id });
  const calendarLinkApi = `/api/database/linked/${calendarLinkId}`;
  const calendarLink = await request<{ viewRevision: string; data: DbData }>(calendarLinkApi);
  await request(calendarLinkApi, 'PATCH', { viewRevision: calendarLink.viewRevision,
    view: { ...calendarLink.data.views[0], type: 'calendar', dateProperty: activeDateId } });
  await page.goto(`${origin}/${linkHost.id}?view=${calendarLinkId}`);
  await clickUndated(1);
  await recordSchedule(calendarUndatedOpenId, todayDate,
    () => pickerPanel.getByRole('button', { name: '열기만 할 페이지', exact: true }).click());
  await calendarToolbar.getByRole('button', { name: '날짜 없음(0)', exact: true }).waitFor();
  assert.equal((await calendarValue(calendarUndatedOpenId))?.[previousDateId], calendarDate);
  console.log('Verified searchable undated rows in native and linked calendars open separately or schedule by click or drag.');

  stage = 'selecting Calendar Week in layout settings and preserving date interactions';
  const weekClickRow = 'week-click-undated', weekDragRow = 'week-drag-undated', stillUndatedRow = 'week-still-undated';
  const weekNextMonthRow = 'week-next-month-undated';
  for (const [id, title] of [[weekClickRow, '주간 보기에서 선택할 항목'], [weekDragRow, '주간 보기에서 끌어놓을 항목'],
    [weekNextMonthRow, '다른 달의 주에 배치할 항목'], [stillUndatedRow, '날짜 없이 남겨둘 항목']]) {
    await request(`${calendarApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title, [previousDateId]: calendarDate }, createdAt: now, updatedAt: now },
    });
  }
  const weekSidebarDoc = await makePage('주간 보기의 날짜에 놓을 문서');
  const unitDialog = page.getByRole('dialog', { name: '보기 설정', exact: true });
  const openCalendarLayout = async () => {
    await page.getByRole('button', { name: '보기 설정', exact: true }).click();
    await unitDialog.locator('[data-view-settings-section="layout"]').click();
    return unitDialog;
  };
  const setCalendarDisplayUnit = async (previous: 'month' | 'week', next: 'month' | 'week') => {
    await openCalendarLayout();
    const unit = unitDialog.getByRole('combobox', { name: '캘린더 표시 단위', exact: true });
    assert.equal(await unit.inputValue(), previous);
    const dateProperty = unitDialog.getByRole('combobox', { name: '날짜 속성', exact: true });
    await dateProperty.selectOption(previousDateId);
    await unit.selectOption(next);
    await page.locator(`.qdb-calendar[data-calendar-display-unit="${next}"]`).waitFor();
    await unit.and(page.locator('select:enabled')).waitFor();
    assert.equal(await dateProperty.inputValue(), previousDateId);
    await page.keyboard.press('Escape');
    await unitDialog.waitFor({ state: 'hidden' });
  };
  const visibleWeekDays = () => page.locator('.qdb-calendar-grid .qdb-day').evaluateAll((days) =>
    days.map((day) => day.getAttribute('data-calendar-date')!));
  const weekHeading = calendarToolbar.locator('strong');
  const weekDate = (day: string) => page.locator(`.qdb-day[data-calendar-date="${day}"]`);
  await page.goto(calendarUrl);
  await page.locator('.qdb-calendar[data-calendar-display-unit="month"]').waitFor();
  assert.equal((await visibleWeekDays()).length, 42);
  await setCalendarDisplayUnit('month', 'week');
  const thisWeekDates = await visibleWeekDays();
  assert.equal(thisWeekDates.length, 7);
  assert.ok(thisWeekDates.includes(todayDate));
  assert.equal(new Date(`${thisWeekDates[0]}T00:00:00Z`).getUTCDay(), 0);
  const weekHeadingText = await weekHeading.innerText();
  const nextWeek = calendarToolbar.getByRole('button', { name: '다음 주', exact: true });
  await nextWeek.click();
  const nextWeekDates = await visibleWeekDays();
  assert.equal(Date.parse(nextWeekDates[0]) - Date.parse(thisWeekDates[0]), 7 * 86_400_000);
  if (thisWeekDates[0].slice(0, 7) === nextWeekDates.at(-1)!.slice(0, 7))
    assert.equal(await weekHeading.innerText(), weekHeadingText);
  const previousWeek = calendarToolbar.getByRole('button', { name: '이전 주', exact: true });
  await previousWeek.click();
  assert.deepEqual(await visibleWeekDays(), thisWeekDates);
  await nextWeek.click();
  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  assert.deepEqual(await visibleWeekDays(), thisWeekDates);

  const todayInWeek = new Date(`${todayDate}T00:00:00Z`);
  await (todayInWeek.getUTCDate() <= 24 ? nextWeek : previousWeek).click();
  assert.ok(!(await visibleWeekDays()).includes(todayDate));
  await clickUndated(4);
  await recordSchedule(weekClickRow, todayDate, () =>
    pickerPanel.getByRole('button', { name: '주간 보기에서 선택할 항목', exact: true }).click(), false);
  await calendarToolbar.getByRole('button', { name: '날짜 없음(3)', exact: true }).click();

  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  const weekAnchor = new Date(todayInWeek);
  while (weekAnchor.getUTCMonth() === todayInWeek.getUTCMonth()) {
    await nextWeek.click();
    weekAnchor.setUTCDate(weekAnchor.getUTCDate() + 7);
  }
  const [newMonthWeekStart] = await visibleWeekDays();
  const setWeekends = async (show: boolean) => {
    await openCalendarLayout();
    const weekendToggle = unitDialog.getByRole('switch', { name: '주말 표시', exact: true });
    await weekendToggle.click();
    await page.locator(`.qdb-calendar[data-show-weekends="${show}"]`).waitFor();
    await weekendToggle.and(page.locator('button:enabled')).waitFor();
    await page.keyboard.press('Escape');
    await unitDialog.waitFor({ state: 'hidden' });
  };
  await setWeekends(false);
  assert.equal((await visibleWeekDays()).length, 5);
  assert.ok(!(await visibleWeekDays()).includes(newMonthWeekStart));
  await clickUndated(3);
  await recordSchedule(weekNextMonthRow, newMonthWeekStart, () =>
    pickerPanel.getByRole('button', { name: '다른 달의 주에 배치할 항목', exact: true }).click(), false);
  await calendarToolbar.getByRole('button', { name: '날짜 없음(2)', exact: true }).click();
  await setWeekends(true);
  await weekDate(newMonthWeekStart).locator(`[data-row-id="${weekNextMonthRow}"]`).waitFor();

  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  await nextWeek.click();
  const targetWeekDay = nextWeekDates[2];
  await clickUndated(2);
  await recordSchedule(weekDragRow, targetWeekDay, () => pickerPanel.getByRole('button', {
    name: '주간 보기에서 끌어놓을 항목', exact: true,
  }).dragTo(weekDate(targetWeekDay), { targetPosition: { x: 12, y: 45 } }));
  await calendarToolbar.getByRole('button', { name: '날짜 없음(1)', exact: true }).click();
  const unoccupiedWeekDate = await page.locator('.qdb-calendar-grid .qdb-day').filter({
    hasNot: page.locator('[data-row-id]'),
  }).first().getAttribute('data-calendar-date');
  assert.ok(unoccupiedWeekDate);
  const weekSidebarResponse = await dragDocumentTo(weekSidebarDoc, weekDate(unoccupiedWeekDate), undefined, 16);
  assert.deepEqual(weekSidebarResponse.request().postDataJSON(), {
    ids: [weekSidebarDoc.id], destination: { kind: 'database', databaseId: calendarDatabase.id },
    placement: { ...calendarPlacement, date: unoccupiedWeekDate },
  });
  const weekImport = ((await weekSidebarResponse.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(weekImport?.pageId, weekSidebarDoc.id);
  assert.ok(weekImport);
  assert.equal((await calendarValue(weekImport.rowId))?.[activeDateId], unoccupiedWeekDate);
  assert.equal((await calendarValue(weekDragRow))?.[previousDateId], calendarDate);
  assert.equal((await calendarValue(stillUndatedRow))?.[activeDateId] ?? null, null);
  await page.reload();
  await page.locator('.qdb-calendar[data-calendar-display-unit="week"]').waitFor();
  assert.deepEqual(await visibleWeekDays(), thisWeekDates);
  const savedWeek = (await request<DbData>(calendarApi)).views.find(({ id }) => id === calendarViewId);
  assert.equal(savedWeek?.calendarDisplayUnit, 'week');
  assert.equal(savedWeek?.dateProperty, activeDateId);
  const invalidUnit = await owner.request.post(`${origin}${calendarApi}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'view.update', id: calendarViewId, patch: { calendarDisplayUnit: 'day' } },
  });
  assert.equal(invalidUnit.status(), 400);

  stage = 'saving the linked calendar unit independently';
  await page.goto(`${origin}/${linkHost.id}?view=${calendarLinkId}`);
  await page.locator('.qdb-calendar[data-calendar-display-unit="month"]').waitFor();
  await setCalendarDisplayUnit('month', 'week');
  await page.reload();
  await page.locator('.qdb-calendar[data-calendar-display-unit="week"]').waitFor();
  assert.deepEqual(await visibleWeekDays(), thisWeekDates);
  assert.equal((await request<{ data: DbData }>(calendarLinkApi)).data.views[0]?.calendarDisplayUnit, 'week');
  await setCalendarDisplayUnit('week', 'month');
  const savedLinkedCalendarView = (await request<{ data: DbData }>(calendarLinkApi)).data.views[0];
  assert.equal(savedLinkedCalendarView?.calendarDisplayUnit, 'month');
  assert.equal(savedLinkedCalendarView?.dateProperty, activeDateId);
  assert.equal((await request<DbData>(calendarApi)).views.find(({ id }) => id === calendarViewId)?.calendarDisplayUnit, 'week');
  await page.goto(calendarUrl);
  await setCalendarDisplayUnit('week', 'month');
  assert.equal((await visibleWeekDays()).length, 42);
  console.log('Verified native and linked Calendar display settings, weekly navigation, and dated drops without changing undated rows.');

  stage = 'calendar peek shortcuts follow displayed date occurrences across weeks';
  const peekCalendar = await makePage('캘린더 단축키 탐색', { type: 'database' });
  const peekCalendarApi = `/api/database/${peekCalendar.id}`;
  const peekCalendarDate = { id: 'peek-calendar-date', name: '일정 날짜', type: 'date' as const };
  const peekCalendarViewId = 'calendar-keys-month';
  const peekCalendarUrl = `${origin}/${peekCalendar.id}?view=${peekCalendarViewId}`;
  await request(`${peekCalendarApi}/mutate`, 'POST', { type: 'property.add', property: peekCalendarDate });
  const lastCalendarEvent = { id: 'calendar-keys-next-week', title: '탐색 다음 주' };
  const laterCalendarEvent = { id: 'calendar-keys-late', title: '탐색 늦은 일정' };
  const earlierCalendarEvent = { id: 'calendar-keys-early', title: '탐색 이른 일정' };
  const spanningCalendarEvent = { id: 'calendar-keys-range', title: '탐색 여러 주 일정' };
  const firstCalendarEvent = { id: 'calendar-keys-first', title: '탐색 첫 주' };
  const undatedCalendarEvent = { id: 'calendar-keys-undated', title: '탐색 날짜 없는 일정' };
  const calendarKeyEvents = [
    [lastCalendarEvent, '2026-12-15'],
    [laterCalendarEvent, '2026-12-07T15:00'],
    [earlierCalendarEvent, '2026-12-07T09:00'],
    [spanningCalendarEvent, '2026-12-06/2026-12-14'],
    [firstCalendarEvent, '2026-12-05'],
    [undatedCalendarEvent, null],
    [{ id: 'calendar-keys-filtered', title: '필터에서 제외할 일정' }, '2026-12-07T12:00'],
    [{ id: 'calendar-keys-outside', title: '탐색 먼 일정' }, '2027-01-28'],
  ] as const;
  for (const [{ id, title }, date] of calendarKeyEvents) {
    await request(`${peekCalendarApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title, [peekCalendarDate.id]: date }, createdAt: now, updatedAt: now,
    } });
  }
  const calendarKeysFilter = [{ id: 'calendar-keys-filter', propertyId: titleProperty.id, operator: 'contains', value: '탐색' }];
  await request(`${peekCalendarApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: peekCalendarViewId, name: '탐색 월간', type: 'calendar', dateProperty: peekCalendarDate.id,
    filters: calendarKeysFilter, sorts: [],
  } });
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(peekCalendarUrl);
  const openCalendarKeyEvent = (event: { id: string }, day: string) =>
    calendarSpanAt(day, event.id).locator('button.qdb-calendar-row').click();
  const stepCalendarPeek = async (direction: 'J' | 'K', event: { title: string }) => {
    await page.keyboard.press(`${peekShortcut}${direction}`);
    await peekHeading(event.title).waitFor();
  };
  const calendarPeekOpener = calendarSpanAt('2026-12-13', spanningCalendarEvent.id).locator('button.qdb-calendar-row');
  await calendarPeekOpener.click();
  await peekHeading(spanningCalendarEvent.title).waitFor();
  assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), 'center');
  await stepCalendarPeek('J', earlierCalendarEvent);
  await stepCalendarPeek('J', laterCalendarEvent);
  await stepCalendarPeek('J', spanningCalendarEvent);
  await stepCalendarPeek('K', firstCalendarEvent);
  assert.equal(new URL(page.url()).searchParams.get('view'), peekCalendarViewId);
  await stepCalendarPeek('K', firstCalendarEvent);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  assert.equal(await calendarPeekOpener.evaluate((button) => button === document.activeElement), true);
  await openCalendarKeyEvent(lastCalendarEvent, '2026-12-15');
  await peekHeading(lastCalendarEvent.title).waitFor();
  await stepCalendarPeek('J', lastCalendarEvent);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  await clickUndated(1);
  await pickerPanel.getByRole('button', { name: `${undatedCalendarEvent.title} 열기`, exact: true }).click();
  await peekHeading(undatedCalendarEvent.title).waitFor();
  await stepCalendarPeek('J', undatedCalendarEvent);
  const weeklyCalendarKeysId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: weeklyCalendarKeysId, sourceId: peekCalendar.id });
  const weeklyCalendarKeysApi = `/api/database/linked/${weeklyCalendarKeysId}`;
  const weeklyCalendarKeysLink = await request<{ data: DbData; viewRevision: string }>(weeklyCalendarKeysApi);
  await request(weeklyCalendarKeysApi, 'PATCH', { viewRevision: weeklyCalendarKeysLink.viewRevision,
    view: { ...weeklyCalendarKeysLink.data.views[0], type: 'calendar', calendarDisplayUnit: 'week',
      dateProperty: peekCalendarDate.id, filters: calendarKeysFilter } });
  const weeklyCalendarKeysUrl = `${origin}/${linkHost.id}?view=${weeklyCalendarKeysId}`;
  await page.goto(weeklyCalendarKeysUrl);
  await openCalendarKeyEvent(earlierCalendarEvent, '2026-12-07');
  await peekHeading(earlierCalendarEvent.title).waitFor();
  await stepCalendarPeek('J', laterCalendarEvent);
  await stepCalendarPeek('J', laterCalendarEvent);
  await stepCalendarPeek('K', earlierCalendarEvent);
  await stepCalendarPeek('K', spanningCalendarEvent);
  await stepCalendarPeek('K', spanningCalendarEvent);
  assert.equal(page.url(), weeklyCalendarKeysUrl);
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified Calendar month and linked week peek chronology, repeated range fragments, and the separate undated picker.');

  stage = 'rendering selected Calendar card properties on every weekly segment';
  const freshCalendar = await request<Page>('/api/pages', 'POST', {
    title: '새 캘린더의 기본 표시 속성', type: 'database', databaseView: 'calendar',
  });
  const freshCalendarView = (await request<DbData>(`/api/database/${freshCalendar.id}`)).views[0];
  assert.equal(freshCalendarView?.dateProperty, 'date');
  assert.deepEqual(freshCalendarView?.hiddenProperties, ['date']);
  const cardDb = await makePage('캘린더 카드 속성', { type: 'database' });
  const cardApi = `/api/database/${cardDb.id}`;
  const cardViewId = 'calendar-card-properties';
  const cardRowId = 'calendar-card-property-event';
  const cardTitle = '속성이 표시되는 주간 연결 일정';
  const cardNotes = '카드에 표시할 요약';
  const cardLink = 'https://example.test/calendar-card';
  const cardSecret = '카드에서 숨겨진 값';
  for (const property of [
    { id: 'card-date', name: '일정 날짜', type: 'date' }, status,
    { id: 'card-notes', name: '요약', type: 'text' },
    { id: 'card-link', name: '웹 주소', type: 'url' },
    { id: 'card-hidden', name: '숨김 속성', type: 'text' },
  ]) await request(`${cardApi}/mutate`, 'POST', { type: 'property.add', property });
  await request(`${cardApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: cardViewId, name: '카드 속성 달력', type: 'calendar', dateProperty: 'card-date', filters: [], sorts: [],
  } });
  await request(`${cardApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: cardRowId, createdAt: now, updatedAt: now,
    cells: { title: cardTitle, 'card-date': '2026-12-11/2026-12-14',
      [status.id]: 'drop-active', 'card-notes': cardNotes, 'card-link': cardLink, 'card-hidden': cardSecret },
  } });
  const cardUrl = `${origin}/${cardDb.id}?view=${cardViewId}`;
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(cardUrl);
  const cards = (hostPage = page) => hostPage.locator(`[data-calendar-span-row="${cardRowId}"]`);
  const fieldsOn = (hostPage = page) => cards(hostPage).locator('[data-calendar-property]');
  await cards().first().waitFor();
  assert.equal(await cards().count(), 2);
  assert.equal(await fieldsOn().count(), 0);

  await page.getByRole('button', { name: '보기 설정', exact: true }).click();
  const cardSettings = page.getByRole('dialog', { name: '보기 설정', exact: true });
  await cardSettings.locator('[data-view-settings-section="properties"]').click();
  const propertyToggle = (name: string) => cardSettings.getByRole('checkbox', { name, exact: true });
  for (const property of [status.name, '요약', '웹 주소', '일정 날짜', '숨김 속성'])
    assert.equal(await propertyToggle(property).isChecked(), false);
  for (const property of [status.name, '요약', '웹 주소']) await propertyToggle(property).check();
  await cardSettings.locator('.qdb-property-rule').filter({ has: page.getByRole('checkbox', { name: '요약', exact: true }) })
    .getByRole('button', { name: '위로 이동', exact: true }).click();
  await cardSettings.getByRole('button', { name: '저장', exact: true }).click();
  await cardSettings.waitFor({ state: 'hidden' });
  const assertFields = async (hostPage: typeof page, ids: string[]) => {
    const rendered = cards(hostPage);
    await rendered.nth(1).waitFor();
    assert.equal(await rendered.count(), 2);
    for (const card of await rendered.all()) {
      const fields = card.locator('[data-calendar-property]');
      assert.deepEqual(await fields.evaluateAll((values) => values.map((value) => value.getAttribute('data-calendar-property'))), ids);
      if (ids.includes('card-notes')) await card.getByText(cardNotes, { exact: true }).waitFor();
      if (ids.includes(status.id)) await card.getByText('진행 중', { exact: true }).waitFor();
      assert.equal(await fields.locator('a, button, input, textarea, select').count(), 0);
      assert.equal(await card.getByText(cardSecret, { exact: true }).count(), 0);
      await card.getByRole('button', { name: cardTitle, exact: true }).waitFor();
    }
  };
  const nativeCardFields = ['card-notes', status.id, 'card-link'];
  await assertFields(page, nativeCardFields);
  await page.reload();
  await assertFields(page, nativeCardFields);
  const configured = (await request<DbData>(cardApi)).views.find(({ id }) => id === cardViewId);
  assert.ok(configured);
  assert.deepEqual(configured.hiddenProperties, ['card-date', 'card-hidden']);

  stage = 'using independent Calendar property visibility in a linked and published view';
  const cardLinkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: cardLinkId, sourceId: cardDb.id });
  const cardLinkApi = `/api/database/linked/${cardLinkId}`;
  const copiedCalendar = await request<{ viewRevision: string }>(cardLinkApi);
  await request(cardLinkApi, 'PATCH', { viewRevision: copiedCalendar.viewRevision,
    view: { ...configured, id: cardLinkId, hiddenProperties: [...configured.hiddenProperties, 'card-link'] } });
  await page.goto(`${origin}/${linkHost.id}?view=${cardLinkId}`);
  await assertFields(page, ['card-notes', status.id]);

  const { publication: { slug: cardSlug } } = await request<{ publication: { slug: string } }>(
    `/api/hosting/pages/${cardDb.id}/publication`, 'PUT', { title: '공개 일정', content: '{}' },
  );
  const publicCardContext = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  const publicCardPage = await publicCardContext.newPage();
  await publicCardPage.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await publicCardPage.goto(`${origin}/s/${cardSlug}?view=${cardViewId}`);
  await assertFields(publicCardPage, nativeCardFields);
  await publicCardContext.close();
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified Calendar property toggles, order, weekly continuation values, linked settings, and the published display.');

  stage = 'placing system dates on the reader’s local Calendar day';
  const timedCalendarRow = (await request<DbData>(cardApi)).rows.find(({ id }) => id === cardRowId)!;
  const createdInstant = new Date(timedCalendarRow.createdAt);
  // Either offset crosses midnight with respect to the row’s actual UTC timestamp.
  const systemDateZone = createdInstant.getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
  const systemDateContext = await signIn('owner', systemDateZone);
  try {
    const systemDatePage = await systemDateContext.newPage();
    const systemDayFormat = new Intl.DateTimeFormat('en-CA', {
      timeZone: systemDateZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const systemTimeFormat = new Intl.DateTimeFormat('ko', { timeZone: systemDateZone, timeStyle: 'short' });
    for (const [type, timestamp] of [
      ['created_time', timedCalendarRow.createdAt], ['last_edited_time', timedCalendarRow.updatedAt],
    ] as const) {
      const propertyId = `calendar-${type}`;
      await request(`${cardApi}/mutate`, 'POST', { type: 'property.add', property: { id: propertyId, name: type, type } });
      await request(`${cardApi}/mutate`, 'POST', { type: 'view.add', view: {
        id: propertyId, name: type, type: 'calendar', dateProperty: propertyId, calendarDisplayUnit: 'week', filters: [], sorts: [],
      } });
      const expectedDay = systemDayFormat.format(new Date(timestamp));
      assert.notEqual(expectedDay, timestamp.slice(0, 10));
      await systemDatePage.clock.setFixedTime(new Date(`${expectedDay}T12:00:00${systemDateZone === 'Pacific/Kiritimati' ? '+14:00' : '-12:00'}`));
      await systemDatePage.goto(`${origin}/${cardDb.id}?view=${propertyId}`);
      const systemCard = systemDatePage.locator(`[data-calendar-date="${expectedDay}"] [data-calendar-span-row="${cardRowId}"]`);
      await systemCard.waitFor();
      const systemTime = systemCard.locator('time.qdb-calendar-event-time');
      assert.equal(await systemTime.getAttribute('datetime'), timestamp);
      assert.equal(await systemTime.textContent(), systemTimeFormat.format(new Date(timestamp)));
      assert.equal(await systemCard.locator('[draggable="true"]').count(), 0);
    }
  } finally {
    await systemDateContext.close();
  }
  console.log('Verified Calendar system timestamps use the reader’s date and time across the UTC day boundary.');

  stage = 'dragging an existing event between weekday cells in the native calendar';
  const originalCalendarView = (await request<DbData>(calendarApi)).views.find(({ id }) => id === calendarViewId);
  assert.ok(originalCalendarView);
  const calendarWeekView = { calendarDisplayUnit: 'week', calendarShowWeekends: false } as const;
  await request(`${calendarApi}/mutate`, 'POST', { type: 'view.update', id: calendarViewId, patch: calendarWeekView });
  await page.goto(calendarUrl);
  await page.locator('.qdb-calendar[data-calendar-display-unit="week"][data-show-weekends="false"]').waitFor();
  const weekdays = await visibleWeekDays();
  assert.equal(weekdays.length, 5);
  const [calendarMonday, calendarTuesday, calendarWednesday, calendarThursday, calendarFriday] = weekdays;
  const singleEventId = 'calendar-single-drag', timedEventId = 'calendar-timed-range-drag';
  const timedStartSuffix = 'T09:30:15.500+09:00', timedEndSuffix = 'T18:45:00+09:00';
  const rangeValue = (first: string, last: string) => `${first}${timedStartSuffix}/${last}${timedEndSuffix}`;
  for (const [id, title, date] of [
    [singleEventId, '주간 보기에서 옮기는 기존 일정', calendarThursday],
    [timedEventId, '시간과 기간을 유지하는 기존 일정', rangeValue(calendarMonday, calendarWednesday)],
  ]) {
    await request(`${calendarApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title, [activeDateId]: date, [previousDateId]: calendarDate }, createdAt: now, updatedAt: now },
    });
  }
  const { pageId: eventPageId } = await request<{ pageId: string }>(`${calendarApi}/row/${singleEventId}/page`);
  const eventPage = await request<Page>(pageApi(eventPageId));
  const existingEventBody = '날짜를 바꿔도 남아야 할 원래 일정 본문';
  await saveBody(eventPage, existingEventBody);
  await page.reload();
  const eventButton = (day: string, id: string) =>
    weekDate(day).locator(`[data-row-id="${id}"] .qdb-calendar-row, .qdb-calendar-row[data-row-id="${id}"]`);
  const dragExistingEvent = async (id: string, from: string, to: string) => {
    const event = calendarSpanAt(from, id).locator('.qdb-calendar-row');
    // The number of overlapping events varies by weekday. Drop below the
    // event lanes so an existing range cannot intercept the target.
    const destination = weekDate(to);
    const y = await destination.evaluate(el => el.clientHeight - 6);
    await event.dragTo(destination, {
      sourcePosition: { x: await calendarX(event, from), y: 8 }, targetPosition: { x: 12, y },
    });
  };
  await eventButton(calendarThursday, singleEventId).waitFor();
  assert.equal(await calendarSpanAt(calendarMonday, timedEventId).locator('time').innerText(), '오전 9:30');
  assert.equal(await eventButton(calendarThursday, singleEventId).locator('time').count(), 0);
  const beforeSameDayDrop = await request<DbData>(calendarApi);
  await dragExistingEvent(singleEventId, calendarThursday, calendarThursday);
  assert.equal((await request<DbData>(calendarApi)).revision, beforeSameDayDrop.revision);
  await recordSchedule(singleEventId, calendarWednesday,
    () => dragExistingEvent(singleEventId, calendarThursday, calendarWednesday));
  assert.equal((await calendarValue(singleEventId))?.[previousDateId], calendarDate);
  assert.deepEqual((await request<DbData>(calendarApi)).rows.find(({ id }) => id === singleEventId)?.pageId, eventPageId);
  await readBody(eventPage, existingEventBody);
  await eventButton(calendarThursday, singleEventId).waitFor({ state: 'detached' });

  const restoreRescheduledEvent = async (direction: 'undo' | 'redo', day: string) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${calendarApi}/mutate` &&
        entry.request().postDataJSON()?.type === 'row.history' && entry.request().postDataJSON()?.direction === direction),
      calendarToolbar.getByRole('button', { name: '오늘', exact: true }).press(
        direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z',
      ),
    ]);
    assert.ok(response.ok(), await response.text());
    await eventButton(day, singleEventId).waitFor();
    assert.equal((await calendarValue(singleEventId))?.[activeDateId], day);
  };
  await restoreRescheduledEvent('undo', calendarThursday);
  await restoreRescheduledEvent('redo', calendarWednesday);
  await page.reload();
  await eventButton(calendarWednesday, singleEventId).waitFor();

  stage = 'dragging a timed range from a later displayed day in a linked calendar';
  const originalEventLink = await request<{ viewRevision: string; data: DbData }>(calendarLinkApi);
  await request(calendarLinkApi, 'PATCH', { viewRevision: originalEventLink.viewRevision,
    view: { ...originalEventLink.data.views[0], ...calendarWeekView } });
  await page.goto(`${origin}/${linkHost.id}?view=${calendarLinkId}`);
  const timedRangeSpan = calendarSpanAt(calendarTuesday, timedEventId);
  await timedRangeSpan.waitFor();
  assert.equal(await timedRangeSpan.getAttribute('data-calendar-span-start'), calendarMonday);
  assert.deepEqual(await visibleWeekDays(), weekdays);
  const adjustedRange = rangeValue(calendarWednesday, calendarFriday);
  await recordSchedule(timedEventId, adjustedRange,
    () => dragExistingEvent(timedEventId, calendarTuesday, calendarThursday), false);
  const movedTimedSpan = timedRangeSpan.and(page.locator(`[data-calendar-span-start="${calendarWednesday}"][data-calendar-span-end="${calendarFriday}"]`));
  await movedTimedSpan.waitFor();
  assert.equal(await timedRangeSpan.count(), 1);
  await page.reload();
  await movedTimedSpan.waitFor();
  assert.equal(await movedTimedSpan.locator('time').innerText(), '오전 9:30');
  assert.equal((await calendarValue(timedEventId))?.[previousDateId], calendarDate);
  stage = 'resizing true linked calendar endpoints while keeping their original times';
  const resizeHandle = (title: string, day: string, edge: 'start' | 'end') => page.getByRole('button', {
    name: `${title} ${edge === 'start' ? '시작일' : '종료일'} 조정`, exact: true,
  }).and(page.locator(`.qdb-calendar-resize-handle[data-date="${day}"]`));
  const dragCalendarEdge = async (handle: Locator, day: string) => {
    await handle.locator('xpath=ancestor::*[@data-calendar-resizable][1]').hover();
    const [edge, cell] = await Promise.all([handle.boundingBox(), weekDate(day).boundingBox()]);
    assert.ok(edge && cell);
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2, { steps: 6 });
    const outline = weekDate(day).and(page.locator('[data-calendar-resize-preview]'));
    await outline.waitFor();
    await page.mouse.up();
    await outline.waitFor({ state: 'hidden' });
  };
  const timedTitle = '시간과 기간을 유지하는 기존 일정';
  const linkedStart = resizeHandle(timedTitle, calendarWednesday, 'start');
  const linkedEnd = resizeHandle(timedTitle, calendarFriday, 'end');
  await linkedStart.waitFor();
  await linkedEnd.waitFor();
  assert.equal(await resizeHandle(timedTitle, calendarThursday, 'start').count(), 0);
  assert.equal(await resizeHandle(timedTitle, calendarThursday, 'end').count(), 0);
  await recordSchedule(timedEventId, rangeValue(calendarTuesday, calendarFriday),
    () => dragCalendarEdge(linkedStart, calendarTuesday), false);
  await resizeHandle(timedTitle, calendarTuesday, 'start').waitFor();
  await recordSchedule(timedEventId, rangeValue(calendarTuesday, calendarThursday),
    () => dragCalendarEdge(linkedEnd, calendarThursday), false);
  await resizeHandle(timedTitle, calendarThursday, 'end').waitFor();
  await recordSchedule(timedEventId, rangeValue(calendarTuesday, calendarTuesday),
    () => dragCalendarEdge(resizeHandle(timedTitle, calendarThursday, 'end'), calendarMonday), false);
  const clampedEnd = resizeHandle(timedTitle, calendarTuesday, 'end');
  await clampedEnd.waitFor();
  const beforeRepeatedClamp = (await request<DbData>(calendarApi)).revision;
  await dragCalendarEdge(clampedEnd, calendarMonday);
  assert.equal((await request<DbData>(calendarApi)).revision, beforeRepeatedClamp);
  await page.reload();
  await resizeHandle(timedTitle, calendarTuesday, 'start').waitFor();
  await clampedEnd.waitFor();
  assert.equal((await calendarValue(timedEventId))?.[activeDateId], rangeValue(calendarTuesday, calendarTuesday));
  assert.equal((await calendarValue(timedEventId))?.[previousDateId], calendarDate);

  stage = 'extending a single-date calendar event into a range and undoing it';
  await page.goto(calendarUrl);
  const singleTitle = '주간 보기에서 옮기는 기존 일정';
  await resizeHandle(singleTitle, calendarWednesday, 'start').waitFor();
  const nativeEnd = resizeHandle(singleTitle, calendarWednesday, 'end');
  await recordSchedule(singleEventId, `${calendarWednesday}/${calendarThursday}`,
    () => dragCalendarEdge(nativeEnd, calendarThursday), false);
  await resizeHandle(singleTitle, calendarThursday, 'end').waitFor();
  assert.equal(await nativeEnd.count(), 0);
  assert.equal((await request<DbData>(calendarApi)).rows.find(({ id }) => id === singleEventId)?.pageId, eventPageId);
  await readBody(eventPage, existingEventBody);
  await restoreRescheduledEvent('undo', calendarWednesday);
  await resizeHandle(singleTitle, calendarWednesday, 'end').waitFor();
  await recordSchedule(singleEventId, `${calendarTuesday}/${calendarWednesday}`,
    () => resizeHandle(singleTitle, calendarWednesday, 'start').press('ArrowLeft'), false);
  await resizeHandle(singleTitle, calendarTuesday, 'start').waitFor();
  console.log('Verified actual calendar range endpoints preview and resize independently, preserve timed values and original pages, and support undo and keyboard controls.');

  stage = 'previewing live calendar resize across week boundaries before saving';
  const previewEvent = 'calendar-live-resize';
  const previewTitle = '주 경계를 넘겨 조정하는 일정';
  const firstDate = '2026-12-04';
  const existingEnd = '2026-12-09';
  const widerDate = '2026-12-10';
  const acrossWeekDate = '2026-12-16';
  await request(`${calendarApi}/mutate`, 'POST', { type: 'view.update', id: calendarViewId,
    patch: { calendarDisplayUnit: 'month', calendarShowWeekends: true } });
  await request(`${calendarApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: previewEvent, cells: { title: previewTitle, [activeDateId]: `${firstDate}/${existingEnd}` }, createdAt: now, updatedAt: now,
  } });
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(calendarUrl);
  const previews = page.locator(`[data-calendar-resize-draft][data-calendar-span-row="${previewEvent}"]`);
  const oldPreviewGrip = resizeHandle(previewTitle, existingEnd, 'end');
  const initialFirst = await calendarSpanAt(firstDate, previewEvent).boundingBox();
  const initialLast = await calendarSpanAt(existingEnd, previewEvent).boundingBox();
  assert.ok(initialFirst && initialLast);
  const beginPreview = async () => {
    await oldPreviewGrip.locator('xpath=ancestor::*[@data-calendar-resizable][1]').hover();
    const originalGrip = await oldPreviewGrip.elementHandle();
    const position = await originalGrip.boundingBox();
    assert.ok(position);
    await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2);
    await page.mouse.down();
    return originalGrip;
  };
  const aimResize = async (day: string) => {
    const position = await weekDate(day).boundingBox();
    assert.ok(position);
    await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2, { steps: 6 });
    await weekDate(day).and(page.locator('[data-calendar-resize-preview]')).waitFor();
  };
  const oldBaseline = await request<DbData>(calendarApi);
  const originalGrip = await beginPreview();
  await aimResize(widerDate);
  await previews.filter({ hasText: previewTitle }).first().waitFor();
  const beginningDraft = calendarSpanAt(firstDate, previewEvent).and(previews);
  const widenedDraft = calendarSpanAt(widerDate, previewEvent).and(previews);
  assert.equal(await widenedDraft.getAttribute('data-calendar-span-end'), widerDate);
  assert.equal(await widenedDraft.getByText(previewTitle, { exact: true }).count(), 1);
  const firstDraftBox = await beginningDraft.boundingBox();
  const widenedBox = await widenedDraft.boundingBox();
  const widerCellBox = await weekDate(widerDate).boundingBox();
  assert.ok(firstDraftBox && widenedBox && widerCellBox);
  assert.ok(Math.abs(firstDraftBox.width - initialFirst.width) < 1);
  assert.ok(Math.abs(widenedBox.width - initialLast.width - widerCellBox.width) < 1);

  await aimResize(acrossWeekDate);
  const acrossWeekDraft = calendarSpanAt(acrossWeekDate, previewEvent).and(previews);
  assert.equal(await acrossWeekDraft.getAttribute('data-calendar-span-end'), acrossWeekDate);
  const shortenedDate = '2026-12-05';
  await aimResize(shortenedDate);
  await acrossWeekDraft.waitFor({ state: 'detached' });
  assert.equal(await calendarSpanAt(shortenedDate, previewEvent).and(previews).getAttribute('data-calendar-span-end'), shortenedDate);
  assert.equal(await originalGrip.evaluate((handle) => handle.isConnected && handle.hasAttribute('data-resize-active') &&
    !!handle.closest('[data-calendar-resize-capture]')), true);
  assert.equal((await request<DbData>(calendarApi)).revision, oldBaseline.revision);
  assert.equal((await calendarValue(previewEvent))?.[activeDateId], `${firstDate}/${existingEnd}`);
  await page.keyboard.press('Escape');
  await previews.first().waitFor({ state: 'hidden' });
  await page.mouse.up();
  assert.equal(await oldPreviewGrip.count(), 1);
  assert.equal((await request<DbData>(calendarApi)).revision, oldBaseline.revision);

  await beginPreview();
  await aimResize(acrossWeekDate);
  await recordSchedule(previewEvent, `${firstDate}/${acrossWeekDate}`, () => page.mouse.up(), false);
  await previews.first().waitFor({ state: 'hidden' });
  await resizeHandle(previewTitle, acrossWeekDate, 'end').waitFor();
  await page.reload();
  await resizeHandle(previewTitle, acrossWeekDate, 'end').waitFor();
  assert.equal((await calendarValue(previewEvent))?.[activeDateId], `${firstDate}/${acrossWeekDate}`);
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified live resize redraws weekly fragments, retains capture after a fragment disappears, cancels safely and saves only on release.');

  const currentEventLink = await request<{ viewRevision: string; data: DbData }>(calendarLinkApi);
  await request(calendarLinkApi, 'PATCH', { viewRevision: currentEventLink.viewRevision, view: originalEventLink.data.views[0] });
  await request(`${calendarApi}/mutate`, 'POST', { type: 'view.update', id: calendarViewId, patch: {
    calendarDisplayUnit: originalCalendarView.calendarDisplayUnit ?? 'month',
    calendarShowWeekends: originalCalendarView.calendarShowWeekends !== false,
  } });
  console.log('Verified Calendar event drag preserves row identity, history, timed ranges, and unrelated date properties.');

  stage = 'dropping a sidebar document between cards in a grouped board';
  const boardId = 'import-board';
  const boardAnchorId = 'original-active';
  const boardEarlierId = 'board-first-card';
  const boardBetween = await makePage('보드 카드 사이에 놓을 문서');
  const boardInside = await makePage('보드 카드 안으로 옮길 문서');
  const boardChild = await makePage('카드로 옮긴 문서의 하위 페이지', { parentId: boardInside.id });
  let boardInsideBody = '카드 아래로 옮겨도 유지되는 문서 본문';
  await saveBody(boardInside, boardInsideBody);
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.update', id: boardAnchorId, cells: { [people.id]: ['owner'] } });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: boardEarlierId, cells: { title: '보드의 첫 카드', [status.id]: 'drop-active', [people.id]: ['owner'] }, createdAt: now, updatedAt: now,
  } });
  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: boardId, name: '드래그 검증 보드', type: 'board', filters: [], sorts: [], groupBy: status.id, subGroupBy: people.id,
    rowOrder: [boardEarlierId, boardAnchorId], groupSettings: { propertyId: status.id, hideEmpty: false },
    subGroupSettings: { propertyId: people.id, hideEmpty: false },
  } });
  const boardUrl = `${origin}/${groupedTarget.id}?view=${boardId}`;
  await page.goto(boardUrl);
  const boardColumn = page.locator(`.qdb-board-cell[data-group-key='${groupKey('drop-active')}'][data-subgroup-key='${groupKey('owner')}']`);
  const boardCard = (id: string) => boardColumn.locator(`.qdb-card[data-row-id="${id}"]`);
  const boardOrder = () => boardColumn.locator('.qdb-card[data-row-id]').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-row-id')));
  const dropBeforeBoardAnchor = async (document: Page) => {
    await boardCard(boardAnchorId).waitFor();
    const columnBox = await boardColumn.boundingBox();
    const cardBox = await boardCard(boardAnchorId).boundingBox();
    assert.ok(columnBox && cardBox);
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/move' && entry.request().method() === 'POST'),
      page.locator(`.sidebar .nav-row-link[href="/${document.id}"]`).dragTo(boardColumn, {
        targetPosition: { x: 50, y: cardBox.y - columnBox.y - 4 },
      }),
    ]);
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(response.request().postDataJSON().placement, { viewId: boardId, position: 'before', rowId: boardAnchorId,
      group: { propertyId: status.id, key: groupKey('drop-active') }, subgroup: { propertyId: people.id, key: groupKey('owner') } });
    return response;
  };
  const boardDrop = await dropBeforeBoardAnchor(boardBetween);
  const boardRow = ((await boardDrop.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(boardRow?.pageId, boardBetween.id);
  assert.ok(boardRow);
  await page.reload();
  await boardCard(boardRow.rowId).waitFor();
  assert.deepEqual(await boardOrder(), [boardEarlierId, boardRow.rowId, boardAnchorId]);
  const boardData = await request<DbData>(groupedApi);
  const boardCells = boardData.rows.find(({ id }) => id === boardRow.rowId)?.cells;
  assert.equal(boardCells?.[status.id], 'drop-active');
  assert.deepEqual(boardCells?.[people.id], ['owner']);
  assert.equal(boardData.rows.find(({ id }) => id === boardAnchorId)?.pageId, undefined);

  stage = 'dropping directly onto a board card moves the document under that row page';
  const insideDrop = await dragDocumentTo(boardInside, boardCard(boardAnchorId));
  const afterInsideDrop = await request<DbData>(groupedApi);
  const boardParentPageId = afterInsideDrop.rows.find(({ id }) => id === boardAnchorId)?.pageId;
  assert.ok(boardParentPageId);
  assert.deepEqual(insideDrop.request().postDataJSON(), { ids: [boardInside.id], destination: { kind: 'page', pageId: boardParentPageId },
    rowDestination: { databaseId: groupedTarget.id, rowId: boardAnchorId } });
  assert.equal((await readBody(boardInside, boardInsideBody)).parentId, boardParentPageId);
  assert.equal(afterInsideDrop.rows.length, boardData.rows.length);
  assert.deepEqual(await boardOrder(), [boardEarlierId, boardRow.rowId, boardAnchorId]);
  stage = 'undoing and redoing a nested document move without reverting document edits';
  const { undoId } = await insideDrop.json() as LibraryMoveResult;
  assert.ok(undoId);
  boardInsideBody = '이동 후 수정한 본문도 실행 취소와 다시 실행에 남음';
  await saveBody(boardInside, boardInsideBody);
  const nestedHistoryApi = '/api/library/move/nested-history';
  const nestedHistory = async (direction: 'undo' | 'redo', fromVersion: number) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === nestedHistoryApi && entry.request().method() === 'POST'),
      page.keyboard.press(direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z'),
    ]);
    assert.ok(response.ok(), await response.text());
    const command = response.request().postDataJSON() as LibraryNestedMoveHistoryRequest;
    assert.equal(command.undoId, undoId);
    assert.equal(command.direction, direction);
    assert.equal(command.expectedVersion, fromVersion);
    assert.deepEqual(await response.json(), { movedIds: [boardInside.id], version: fromVersion + 1 });
    return command;
  };
  const undo = await nestedHistory('undo', 0);
  const sidebarDocument = page.locator(`.sidebar .nav-row-link[href="/${boardInside.id}"]`);
  await sidebarDocument.waitFor();
  const restored = await readBody(boardInside, boardInsideBody);
  assert.equal(restored.parentId, boardInside.parentId);
  assert.equal(restored.scope, boardInside.scope);
  assert.equal(restored.order, boardInside.order);
  assert.equal((await request<Page>(pageApi(boardChild.id))).parentId, boardInside.id);

  // A network retry acknowledges the existing transition without moving the page again.
  assert.deepEqual(await request<LibraryNestedMoveHistoryResult>(nestedHistoryApi, 'POST', undo),
    { movedIds: [boardInside.id], version: 1 });
  database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
    .run(workspace.id, 'member');
  try {
    const unrelatedActor = await member.request.post(`${origin}${nestedHistoryApi}`, {
      headers: { 'X-Workspace-Id': workspace.id }, data: { ...undo, direction: 'redo', expectedVersion: 1 },
    });
    assert.equal(unrelatedActor.status(), 404);
  } finally {
    database.sqlite.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').run(workspace.id, 'member');
  }
  const reusedRequest = await owner.request.post(`${origin}${nestedHistoryApi}`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ...undo, direction: 'redo', expectedVersion: 1 },
  });
  assert.equal(reusedRequest.status(), 409);
  const sidebarSibling = await makePage('원래 사이드바 위치에 나중에 들어온 문서');
  database.sqlite.prepare('UPDATE pages_meta SET sort_order=? WHERE id=?').run(boardInside.order + 1, sidebarSibling.id);
  const competingRedo = await owner.request.post(`${origin}${nestedHistoryApi}`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ...undo, direction: 'redo', expectedVersion: 1, requestId: 'competing-redo' },
  });
  assert.equal(competingRedo.status(), 409);
  assert.equal((await readBody(boardInside, boardInsideBody)).parentId, boardInside.parentId);
  await request('/api/library/trash', 'POST', { ids: [sidebarSibling.id] });
  await nestedHistory('redo', 1);
  await sidebarDocument.waitFor({ state: 'hidden' });
  const staleUndo = await owner.request.post(`${origin}${nestedHistoryApi}`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: undo,
  });
  assert.equal(staleUndo.status(), 409);
  await page.reload();
  await boardCard(boardAnchorId).waitFor();
  assert.equal((await readBody(boardInside, boardInsideBody)).parentId, boardParentPageId);
  assert.equal((await request<Page>(pageApi(boardChild.id))).parentId, boardInside.id);
  assert.equal((await request<DbData>(groupedApi)).rows.length, boardData.rows.length);
  const wrongParentCard = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [staleRelationDocument.id], destination: { kind: 'page', pageId: boardParentPageId },
      rowDestination: { databaseId: groupedTarget.id, rowId: boardEarlierId } },
  });
  assert.equal(wrongParentCard.status(), 404);
  assert.equal((await request<Page>(pageApi(staleRelationDocument.id))).parentId, null);
  await boardCard(boardAnchorId).getByRole('button', { name: '진행 중 원래 행', exact: true }).click();
  const nestedLink = page.locator('.qdb-row-child-pages').getByRole('link', { name: boardInside.title, exact: true });
  await nestedLink.waitFor();
  await nestedLink.click();
  await page.waitForURL((url) => url.pathname === `/${boardInside.id}`);
  await page.getByText(boardInsideBody, { exact: true }).waitFor();
  console.log('Verified board gaps assign both groups and save card order, and direct card drops nest the original document.');

  stage = 'importing a sidebar document into a sorted board preserves its manual drop position';
  const sortedBoardDocument = await makePage('가장 먼저 정렬될 문서');
  const sortedNestedDocument = await makePage('정렬된 보드의 카드 아래에 놓을 문서');
  const sortedNestedBody = '정렬된 보드의 카드 아래로 옮겨도 유지되는 문서 본문';
  await saveBody(sortedNestedDocument, sortedNestedBody);
  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.update', id: boardId, patch: { sorts } });
  await page.goto(boardUrl);
  await boardCard(boardAnchorId).waitFor();
  const sortedBeforeDrop = await boardOrder();
  assert.equal(sortedBeforeDrop.at(-1), boardAnchorId);
  const sortedBoardDrop = await dropBeforeBoardAnchor(sortedBoardDocument);
  const sortedBoardRow = ((await sortedBoardDrop.json()) as LibraryMoveResult).rows?.[0];
  assert.equal(sortedBoardRow?.pageId, sortedBoardDocument.id);
  assert.ok(sortedBoardRow);
  await boardCard(sortedBoardRow.rowId).waitFor();
  await removeSorts.waitFor({ state: 'hidden' });
  await page.reload();
  await boardCard(sortedBoardRow.rowId).waitFor();
  assert.deepEqual(await boardOrder(), [sortedBoardRow.rowId, ...sortedBeforeDrop]);
  const afterSortedDrop = await request<DbData>(groupedApi);
  const sortedBoardCells = afterSortedDrop.rows.find(({ id }) => id === sortedBoardRow.rowId)?.cells;
  assert.equal(sortedBoardCells?.[status.id], 'drop-active');
  assert.deepEqual(sortedBoardCells?.[people.id], ['owner']);
  assert.deepEqual(afterSortedDrop.views.find(({ id }) => id === boardId)?.sorts, sorts);

  stage = 'dropping directly onto a sorted board card still nests the document';
  const sortedInsideDrop = await dragDocumentTo(sortedNestedDocument, boardCard(boardAnchorId));
  assert.deepEqual(sortedInsideDrop.request().postDataJSON(), {
    ids: [sortedNestedDocument.id], destination: { kind: 'page', pageId: boardParentPageId },
    rowDestination: { databaseId: groupedTarget.id, rowId: boardAnchorId },
  });
  assert.equal((await readBody(sortedNestedDocument, sortedNestedBody)).parentId, boardParentPageId);
  const afterSortedNesting = await request<DbData>(groupedApi);
  assert.equal(afterSortedNesting.rows.length, afterSortedDrop.rows.length);
  assert.deepEqual(afterSortedNesting.views.find(({ id }) => id === boardId)?.sorts, sorts);

  await request(`${groupedApi}/mutate`, 'POST', { type: 'view.update', id: boardId, patch: { sorts: [] } });
  await page.reload();
  await boardCard(sortedBoardRow.rowId).waitFor();
  assert.deepEqual(await boardOrder(), [boardEarlierId, boardRow.rowId, sortedBoardRow.rowId, boardAnchorId]);
  console.log('Verified sorted board drops keep the sort, restore the selected gap when cleared, and allow direct card nesting.');

  stage = 'board peek keyboard navigation stays in the opened column';
  await boardCard(sortedBoardRow.rowId).getByRole('button', { name: sortedBoardDocument.title, exact: true }).click();
  await peekHeading(sortedBoardDocument.title).waitFor();
  await peekPanel.locator('[data-page-action-menu-trigger]').click();
  const peekActionMenu = peekPanel.locator('[data-page-action-menu]:popover-open');
  await peekActionMenu.waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  assert.equal(new URL(page.url()).searchParams.get('row'), sortedBoardRow.rowId);
  await page.keyboard.press('Escape');
  await peekActionMenu.waitFor({ state: 'hidden' });
  await page.keyboard.press(`${peekShortcut}J`);
  await peekHeading('진행 중 원래 행').waitFor();
  await page.keyboard.press(`${peekShortcut}J`);
  assert.equal(new URL(page.url()).searchParams.get('row'), boardAnchorId);
  await page.keyboard.press(`${peekShortcut}K`);
  await peekHeading(sortedBoardDocument.title).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'), boardId);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  console.log('Verified board peek shortcuts preserve the board and stop at the end of the active column.');

  stage = 'grouped table peek stays within the clicked group';
  await page.goto(`${origin}/${groupedTarget.id}?view=${groupedViewId}`);
  const ownedPeekRows = page.locator(`tbody[data-group-key='${groupKey('owner')}'] tr[data-row-id]`);
  await ownedPeekRows.first().waitFor();
  const groupedPeekRows = await ownedPeekRows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-row-id')));
  const shownGroupedRows = await page.locator('.qdb-table tr[data-row-id]').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-row-id')));
  assert.ok(groupedPeekRows.length > 1 && shownGroupedRows.length > groupedPeekRows.length);
  const priorGroup = shownGroupedRows.indexOf(groupedPeekRows[0]) > 0;
  const edgeRow = priorGroup ? groupedPeekRows[0] : groupedPeekRows.at(-1);
  const innerRow = priorGroup ? groupedPeekRows[1] : groupedPeekRows.at(-2);
  assert.ok(edgeRow && innerRow);
  await rowAt(edgeRow).locator('.qdb-open-row').click();
  await peekPanel.waitFor();
  await page.keyboard.press(`${peekShortcut}${priorGroup ? 'K' : 'J'}`);
  assert.equal(new URL(page.url()).searchParams.get('row'), edgeRow);
  await page.keyboard.press(`${peekShortcut}${priorGroup ? 'J' : 'K'}`);
  await page.waitForURL((url) => url.searchParams.get('row') === innerRow);
  await peekClose.click();
  await peekPanel.waitFor({ state: 'hidden' });
  console.log('Verified the grouped table peek ignores an adjacent row in another visible group.');

  stage = 'opening the original child document from a full-page database row';
  const fullRowPage = await request<Page>(pageApi(boardParentPageId));
  const fullRowBody = '하위 문서와 함께 열리는 데이터베이스 행의 기존 본문';
  const fullRowApi = `${origin}${pageApi(fullRowPage.id)}`;
  const rowHeaders = { 'X-Workspace-Id': workspace.id };
  const currentRow = await owner.request.get(fullRowApi, { headers: rowHeaders });
  assert.ok(currentRow.ok(), await currentRow.text());
  const rowVersion = currentRow.headers().etag;
  assert.ok(rowVersion);
  const rowBodyWrite = await owner.request.put(`${fullRowApi}/content`, {
    headers: { ...rowHeaders, 'If-Match': rowVersion }, data: { content: body(fullRowBody) },
  });
  assert.ok(rowBodyWrite.ok(), await rowBodyWrite.text());
  await page.goto(`${origin}/${fullRowPage.id}`);
  await page.getByText(fullRowBody, { exact: true }).waitFor();
  const fullRowLinks = page.locator('.qdb-row-child-pages');
  const fullRowChild = fullRowLinks.getByRole('link', { name: boardInside.title, exact: true });
  const fullRowSecondChild = fullRowLinks.getByRole('link', { name: sortedNestedDocument.title, exact: true });
  await fullRowSecondChild.waitFor();
  assert.equal(await fullRowSecondChild.getAttribute('href'), `/${sortedNestedDocument.id}`);
  await fullRowChild.click();
  await page.waitForURL((url) => url.pathname === `/${boardInside.id}`);
  await page.getByText(boardInsideBody, { exact: true }).waitFor();
  assert.equal((await readBody(fullRowPage, fullRowBody)).parentId, groupedTarget.id);

  stage = 'anonymous live links preserve row content and omit private child links';
  await request(`${pageApi(fullRowPage.id)}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const rowVisitor = await browser.newPage({ locale: 'ko-KR' });
  rowVisitor.setDefaultTimeout(15000);
  rowVisitor.on('pageerror', (error) => runtimeErrors.push(error.message));
  try {
    await rowVisitor.goto(`${origin}/l/${fullRowPage.id}`);
    await rowVisitor.getByText(fullRowBody, { exact: true }).waitFor();
    assert.equal(await rowVisitor.locator('.qdb-row-child-pages').count(), 0);
    assert.equal(await rowVisitor.getByText(boardInside.title, { exact: true }).count(), 0);
    assert.equal(await rowVisitor.getByText(sortedNestedDocument.title, { exact: true }).count(), 0);
  } finally {
    await rowVisitor.close();
  }
  console.log('Verified full-page rows retain their original body, open moved children, and keep private child links off anonymous live links.');

  stage = 'persisting calendar weekend visibility independently in native and linked views';
  const nativeCalendarUrl = `${origin}/${calendarDatabase.id}?view=${calendarViewId}`;
  const linkedCalendarUrl = `${origin}/${linkHost.id}?view=${calendarLinkId}`;
  const calendarGrid = page.locator('.qdb-calendar-grid');
  const calendarWeekHeader = page.locator('.qdb-calendar-week');
  const calendarDays = (withinMonth = false) =>
    calendarGrid.locator(`.qdb-day${withinMonth ? ':not(.muted)' : ''}`).evaluateAll((cells) =>
      cells.map((cell) => (cell as HTMLElement).dataset.calendarDate!));
  const weekday = (day: string) => new Date(`${day}T12:00:00`).getDay();
  const isWeekend = (day: string) => weekday(day) === 0 || weekday(day) === 6;
  const assertCalendarColumns = async (showWeekends: boolean) => {
    await page.locator(`.qdb-calendar[data-show-weekends="${showWeekends}"] .qdb-calendar-grid`).waitFor();
    const columns = showWeekends ? 7 : 5;
    assert.equal(await calendarWeekHeader.locator('span').count(), columns);
    assert.equal(await calendarGrid.evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length), columns);
    const days = await calendarDays();
    assert.equal(days.length, columns * 6);
    assert.equal(days.some(isWeekend), showWeekends);
    return days;
  };
  await page.goto(nativeCalendarUrl);
  const allMonthDays = await assertCalendarColumns(true);
  const monthDays = await calendarDays(true);
  const fridayIndex = monthDays.findIndex((date, index) => weekday(date) === 5 && index + 3 < monthDays.length);
  assert.ok(fridayIndex >= 0);
  const [friday, saturday, sunday, monday] = monthDays.slice(fridayIndex, fridayIndex + 4);
  const weekendEvent = 'calendar-weekend-only';
  const weekendRange = 'calendar-weekend-range';
  for (const [id, date] of [[weekendEvent, saturday], [weekendRange, rangeValue(friday, monday)]]) {
    await request(`${calendarApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title: id, [activeDateId]: date }, createdAt: now, updatedAt: now,
      },
    });
  }
  await page.reload();
  const eventAt = (date: string, row: string) => calendarGrid.locator(`[data-calendar-date="${date}"] [data-row-id="${row}"]`);
  await eventAt(saturday, weekendEvent).waitFor();
  const weekendSpans = calendarGrid.locator(`.qdb-calendar-span[data-calendar-span-row="${weekendRange}"]`);
  const spanBounds = () => weekendSpans.evaluateAll((spans) => spans.map((span) => {
    const { calendarSpanStart, calendarSpanEnd, rangeStart, rangeEnd } = (span as HTMLElement).dataset;
    return { start: calendarSpanStart, end: calendarSpanEnd, rangeStart, rangeEnd };
  }));
  await calendarSpanAt(sunday, weekendRange).waitFor();
  assert.deepEqual(await spanBounds(), [
    { start: friday, end: saturday, rangeStart: 'true', rangeEnd: 'false' },
    { start: sunday, end: monday, rangeStart: 'false', rangeEnd: 'true' },
  ]);
  assert.equal(await calendarSpanAt(friday, weekendRange).locator('time').innerText(), '오전 9:30');
  assert.equal(await calendarSpanAt(sunday, weekendRange).locator('time').count(), 0);
  for (const [first, last] of [[friday, saturday], [sunday, monday]]) {
    const span = calendarSpanAt(first, weekendRange);
    await calendarX(span, first);
    await calendarX(span, last);
  }
  const [rangeBox, saturdayBox] = await Promise.all([
    calendarSpanAt(saturday, weekendRange).boundingBox(), eventAt(saturday, weekendEvent).boundingBox(),
  ]);
  assert.ok(rangeBox && saturdayBox && rangeBox.y + rangeBox.height <= saturdayBox.y,
    'Overlapping events must be in separate lanes');
  const calendarRowsBeforeToggles = (await request<DbData>(calendarApi)).rows;

  const calendarLayout = await openCalendarLayout();
  const nativeWeekends = calendarLayout.getByRole('switch', { name: '주말 표시', exact: true });
  assert.equal(await nativeWeekends.getAttribute('aria-checked'), 'true');
  const nativeDraftDate = calendarLayout.getByRole('combobox', { name: '날짜 속성', exact: true });
  await nativeDraftDate.selectOption(previousDateId);
  await nativeWeekends.click();
  assert.deepEqual(await assertCalendarColumns(false), allMonthDays.filter((date) => !isWeekend(date)));
  assert.equal(await nativeDraftDate.inputValue(), previousDateId);
  assert.deepEqual((await request<DbData>(calendarApi)).views.find(({ id }) => id === calendarViewId)?.dateProperty, activeDateId);
  assert.equal(await calendarGrid.locator(`[data-row-id="${weekendEvent}"]`).count(), 0);
  await calendarSpanAt(monday, weekendRange).waitFor();
  assert.deepEqual(await spanBounds(), [
    { start: friday, end: friday, rangeStart: 'true', rangeEnd: 'false' },
    { start: monday, end: monday, rangeStart: 'false', rangeEnd: 'true' },
  ]);
  await page.reload();
  await assertCalendarColumns(false);

  await page.goto(linkedCalendarUrl);
  await assertCalendarColumns(true);
  const linkedCalendarLayout = await openCalendarLayout();
  const linkedWeekends = linkedCalendarLayout.getByRole('switch', { name: '주말 표시', exact: true });
  assert.equal(await linkedWeekends.getAttribute('aria-checked'), 'true');
  await linkedWeekends.click();
  await assertCalendarColumns(false);
  assert.equal((await request<{ data: DbData }>(calendarLinkApi)).data.views[0].calendarShowWeekends, false);
  await linkedWeekends.click();
  await assertCalendarColumns(true);
  await eventAt(saturday, weekendEvent).waitFor();
  await page.reload();
  await assertCalendarColumns(true);
  await page.goto(nativeCalendarUrl);
  await assertCalendarColumns(false);
  assert.deepEqual((await request<DbData>(calendarApi)).rows, calendarRowsBeforeToggles);
  console.log('Verified native and linked weekend switches persist immediately and independently without saving drafts or changing event dates.');

  stage = 'scrolling month calendar weeks in both directions without duplicating dates';
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:00+09:00'));
  await page.goto(nativeCalendarUrl);
  const monthScroller = page.locator('.qdb-calendar[data-calendar-display-unit="month"] > .qdb-calendar-scroll');
  const monthHeading = calendarToolbar.locator('strong');
  const monthWeeks = monthScroller.locator('[data-calendar-week]');
  const calendarWindow = () => monthWeeks.evaluateAll((weeks) => weeks.map((week) => (week as HTMLElement).dataset.calendarWeek!));
  const assertContinuousCalendar = async () => {
    const weeks = await calendarWindow();
    for (const [index, week] of weeks.entries()) {
      if (!index) continue;
      const elapsed = Date.parse(week) - Date.parse(weeks[index - 1]);
      assert.equal(elapsed, 7 * 24 * 60 * 60 * 1000, 'Adjacent calendar rows must be one week apart');
    }
    const dates = await calendarDays();
    assert.equal(new Set(dates).size, dates.length, 'Rendered calendar dates must be unique');
    return weeks;
  };
  const wheelCalendar = async (delta: number) => {
    await monthScroller.scrollIntoViewIfNeeded();
    const bounds = await monthScroller.boundingBox();
    assert.ok(bounds);
    await page.mouse.move(bounds.x + bounds.width / 2, Math.min(bounds.y + bounds.height / 2, 780));
    await page.mouse.wheel(0, delta);
  };
  const waitForCalendarHeading = (expected: string) =>
    page.waitForFunction((value) => document.querySelector('.qdb-calendar > header strong')?.textContent === value, expected);
  const waitForExtendedCalendar = () => page.waitForFunction(() =>
    document.querySelectorAll('.qdb-calendar-scroll [data-calendar-week]').length > 6);
  await monthWeeks.first().waitFor();
  const initialCalendarWindow = await assertContinuousCalendar();
  assert.equal(initialCalendarWindow.length, 6);
  await waitForCalendarHeading('2026년 12월');

  await wheelCalendar(-250);
  await waitForExtendedCalendar();
  await waitForCalendarHeading('2026년 11월');
  const backwardCalendarWindow = await assertContinuousCalendar();
  assert.ok(backwardCalendarWindow[0] < initialCalendarWindow[0]);
  assert.equal(backwardCalendarWindow.at(-1), initialCalendarWindow.at(-1));

  await wheelCalendar(1900);
  await page.waitForFunction((last) => Array.from(document.querySelectorAll<HTMLElement>('.qdb-calendar-scroll [data-calendar-week]'))
    .at(-1)?.dataset.calendarWeek! > last, initialCalendarWindow.at(-1)!);
  const forwardCalendarWindow = await assertContinuousCalendar();
  assert.ok(forwardCalendarWindow.at(-1)! > initialCalendarWindow.at(-1)!);
  await wheelCalendar(1900);
  await page.waitForFunction(() => document.querySelector('.qdb-calendar > header strong')?.textContent?.startsWith('2027년'));
  const visibleMonth = (await monthHeading.innerText()).match(/(\d+)년 (\d+)월/);
  assert.ok(visibleMonth);
  const [, visibleYear, visibleMonthIndex] = visibleMonth;
  const monthLabel = (date: Date) => new Intl.DateTimeFormat('ko', { year: 'numeric', month: 'long' }).format(date);
  await calendarToolbar.getByRole('button', { name: '다음 달', exact: true }).click();
  await waitForCalendarHeading(monthLabel(new Date(Number(visibleYear), Number(visibleMonthIndex), 1)));
  assert.equal((await assertContinuousCalendar()).length, 6);
  assert.equal(await monthScroller.evaluate((element) => element.scrollTop), 0);
  await calendarToolbar.getByRole('button', { name: '이전 달', exact: true }).click();
  await waitForCalendarHeading(visibleMonth[0]);
  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  await waitForCalendarHeading('2026년 12월');
  assert.deepEqual(await assertContinuousCalendar(), initialCalendarWindow);

  await page.goto(linkedCalendarUrl);
  await monthWeeks.first().waitFor();
  assert.equal((await assertContinuousCalendar()).length, 6);
  await wheelCalendar(1300);
  await waitForExtendedCalendar();
  assert.ok((await assertContinuousCalendar()).at(-1)! > initialCalendarWindow.at(-1)!);
  await calendarToolbar.getByRole('button', { name: '오늘', exact: true }).click();
  await waitForCalendarHeading('2026년 12월');
  assert.deepEqual(await assertContinuousCalendar(), initialCalendarWindow);
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified native and linked month calendars extend on wheel, keep unique weeks, and recenter with period controls.');

  stage = 'showing localized month labels on the first calendar day in Month and Week';
  await page.clock.setFixedTime(new Date('2026-12-02T12:00:00+09:00'));
  await page.goto(nativeCalendarUrl);
  const firstOfDecember = weekDate('2026-12-01');
  const dayLabel = (date: string) => weekDate(date).locator('header > span');
  const assertFirstDayLabel = async () => {
    await firstOfDecember.waitFor();
    assert.equal(await dayLabel('2026-12-01').innerText(), '12월 1일');
    assert.equal(await dayLabel('2026-12-02').innerText(), '2');
    await firstOfDecember.hover();
    const dateAdd = firstOfDecember.getByRole('button', { name: '2026-12-01에 새 항목', exact: true });
    assert.equal(await dateAdd.evaluate((button) => getComputedStyle(button).pointerEvents), 'auto');
    const [label, button] = await Promise.all([dayLabel('2026-12-01').boundingBox(), dateAdd.boundingBox()]);
    assert.ok(label && button);
    assert.ok(button.x + button.width <= label.x + 0.5, 'Date label must leave room for the add button');
  };
  await assertFirstDayLabel();
  assert.equal(await dayLabel('2027-01-01').innerText(), '1월 1일');

  await setCalendarDisplayUnit('month', 'week');
  const calendarViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 780, height: calendarViewport.height });
  await assertFirstDayLabel();
  await page.setViewportSize(calendarViewport);
  await setCalendarDisplayUnit('week', 'month');
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified localized month-boundary labels and date-add controls in Month and Week.');

  stage = 'restoring the original private subtree from a team database card';
  const privateParent = await makePage('하위 문서의 원래 개인 위치');
  const privateDocument = await makePage('팀 카드로 옮긴 개인 하위 문서', { parentId: privateParent.id });
  const privateChild = await makePage('팀 카드로 함께 옮긴 자손', { parentId: privateDocument.id });
  const teamId = workspace.defaultTeamId!;
  const teamDatabase = await makePage('팀 카드 이동 검증', { type: 'database', scope: 'team', teamId });
  const teamDatabaseApi = `/api/database/${teamDatabase.id}`;
  const teamRowId = 'team-card';
  await request(`${teamDatabaseApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: teamRowId, cells: { title: '팀 카드' }, createdAt: now, updatedAt: now,
  } });
  const { pageId: teamCardPageId } = await request<{ pageId: string }>(`${teamDatabaseApi}/row/${teamRowId}/page`);
  const { undoId: teamMove } = await request<LibraryMoveResult>('/api/library/move', 'POST', {
    ids: [privateDocument.id], destination: { kind: 'page', pageId: teamCardPageId },
    rowDestination: { databaseId: teamDatabase.id, rowId: teamRowId },
  });
  assert.ok(teamMove);
  assert.equal((await request<Page>(pageApi(privateChild.id))).teamId, teamId);
  const teamUndo = { undoId: teamMove, direction: 'undo', expectedVersion: 0, requestId: 'private-subtree-undo' };
  await request(`${pageApi(privateChild.id)}/sharing`, 'PUT', { access: 'workspace', permission: 'view' });
  const changedSharingUndo = await owner.request.post(`${origin}${nestedHistoryApi}`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: teamUndo,
  });
  assert.equal(changedSharingUndo.status(), 409);
  assert.equal((await request<Page>(pageApi(privateDocument.id))).parentId, teamCardPageId);
  database.sqlite.prepare('DELETE FROM page_access_settings WHERE page_id=?').run(privateChild.id);
  assert.deepEqual(await request<LibraryNestedMoveHistoryResult>(nestedHistoryApi, 'POST', teamUndo),
    { movedIds: [privateDocument.id], version: 1 });
  const originalPrivate = await request<Page>(pageApi(privateDocument.id));
  assert.equal(originalPrivate.parentId, privateParent.id);
  assert.equal(originalPrivate.scope, 'personal');
  const originalPrivateChild = await request<Page>(pageApi(privateChild.id));
  assert.equal(originalPrivateChild.parentId, privateDocument.id);
  assert.equal(originalPrivateChild.teamId, null);
  assert.equal(originalPrivateChild.scope, 'personal');
  console.log('Verified nested document history protects scope changes and preserves edits and descendants across undo and redo.');

  stage = 'choosing a typed read-only date formula for Calendar placement';
  const formulaCalendar = await makePage('수식 날짜 기준 달력', { type: 'database' });
  const formulaCalendarApi = `/api/database/${formulaCalendar.id}`;
  const formulaCalendarViewId = 'calendar-date-formula';
  const formulaCalendarRowId = 'calendar-date-formula-row';
  const formulaCalendarPropertyId = 'calculated-date';
  const formulaCalendarTextId = 'date-shaped-text';
  const formulaCalendarDateId = 'source-date';
  const formulaCalendarTitle = '계산된 날짜의 일정';
  const rollupCalendarSource = await makePage('달력의 롤업 날짜 원본', { type: 'database' });
  const rollupCalendarApi = `/api/database/${rollupCalendarSource.id}`;
  const rollupCalendarRowId = 'calendar-rollup-origin';
  const lateRollupCalendarRowId = 'calendar-rollup-later-origin';
  await request(`${rollupCalendarApi}/mutate`, 'POST', {
    type: 'property.add', property: { id: 'rollup-origin-date', name: '연결된 날짜', type: 'date' },
  });
  for (const property of [
    { id: 'rollup-origin-formula', name: '수식 날짜', type: 'formula', formula: 'dateStart(prop("연결된 날짜"))' },
    { id: 'rollup-origin-text', name: '날짜 모양 텍스트', type: 'formula', formula: 'formatDate(dateStart(prop("연결된 날짜")), "YYYY-MM-DD")' },
  ]) await request(`${rollupCalendarApi}/mutate`, 'POST', { type: 'property.add', property });
  for (const [id, value] of [
    [rollupCalendarRowId, '2026-12-03/2026-12-10'], [lateRollupCalendarRowId, '2026-12-17/2026-12-17'],
  ]) {
    await request(`${rollupCalendarApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title: id, 'rollup-origin-date': value }, createdAt: now, updatedAt: now,
    } });
  }
  for (const property of [
    { id: formulaCalendarDateId, name: '기준 날짜', type: 'date' },
    { id: formulaCalendarPropertyId, name: '계산된 날짜', type: 'formula', formula: 'dateAdd(prop("기준 날짜"), 1, "days")' },
    { id: formulaCalendarTextId, name: '날짜 모양 텍스트', type: 'formula', formula: 'formatDate(prop("기준 날짜"), "YYYY-MM-DD")' },
    { id: 'formula-calendar-relation', name: '일정 관계', type: 'relation', relation: { databaseId: rollupCalendarSource.id } },
    ...[['calendar-earliest', '가장 이른 날짜', 'earliest_date'], ['calendar-latest', '가장 늦은 날짜', 'latest_date'],
      ['calendar-list', '날짜 값 목록', 'show_original']].map(([id, name, aggregation]) => ({
      id, name, type: 'rollup', rollup: { relationPropertyId: 'formula-calendar-relation', propertyId: 'rollup-origin-date', aggregation },
    })),
  ]) await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'property.add', property });
  const rangeRollupId = 'calendar-rollup-range-editor';
  const rangeRollupName = '기간 롤업';
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'property.add', property: {
    id: rangeRollupId, name: rangeRollupName, type: 'rollup',
    rollup: { relationPropertyId: 'formula-calendar-relation', propertyId: 'rollup-origin-date', aggregation: 'show_original' },
  } });
  const inputDay = '2026-12-15';
  const formulaDay = '2026-12-16';
  for (const [id, title, date] of [
    [formulaCalendarRowId, formulaCalendarTitle, inputDay],
    ['missing-formula-source', '기준 날짜가 비어 있는 행', null],
    ['excluded-formula-row', '필터 제외 대상', inputDay],
  ]) {
    await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title, [formulaCalendarDateId]: date,
        ...(id === formulaCalendarRowId && { 'formula-calendar-relation': [rollupCalendarRowId, lateRollupCalendarRowId] }) },
      createdAt: now, updatedAt: now,
    } });
  }
  stage = 'configuring a duration rollup only for typed date targets';
  const preRangeTable = (await request<DbData>(formulaCalendarApi)).views.find(({ type }) => type === 'table');
  assert.ok(preRangeTable);
  const durationSort = { propertyId: rangeRollupId, direction: 'desc' } as const;
  const titleSort = { propertyId: 'title', direction: 'asc' } as const;
  const preRangeSorts = [durationSort, titleSort];
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: preRangeTable.id, patch: { sorts: preRangeSorts } });
  const sortLinkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: sortLinkId, sourceId: formulaCalendar.id });
  const sortLinkApi = `/api/database/linked/${sortLinkId}`;
  const preRangeLink = await request<{ viewRevision: string; data: DbData }>(sortLinkApi);
  await request(sortLinkApi, 'PATCH', { viewRevision: preRangeLink.viewRevision,
    view: { ...preRangeLink.data.views[0], sorts: preRangeSorts } });
  await page.goto(`${origin}/${formulaCalendar.id}`);
  const rollupEditor = page.getByRole('dialog', { name: '속성 편집', exact: true });
  const rollupTarget = rollupEditor.getByRole('combobox', { name: '가져올 속성', exact: true });
  const rollupAggregation = rollupEditor.getByRole('combobox', { name: '계산', exact: true });
  const rangeOption = rollupAggregation.locator('option[value="date_range"]');
  const openRollupEditor = async () => {
    await page.getByRole('button', { name: `${rangeRollupName} 속성 편집`, exact: true }).click();
    await page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '속성 편집', exact: true }).click();
    await rollupTarget.and(page.locator('select:enabled')).waitFor();
  };
  await openRollupEditor();
  assert.equal(await rangeOption.textContent(), '기간');
  await rollupAggregation.selectOption('date_range');
  await rollupTarget.selectOption('rollup-origin-formula');
  assert.equal(await rollupAggregation.inputValue(), 'date_range');
  await rollupTarget.selectOption('rollup-origin-text');
  assert.equal(await rangeOption.count(), 0);
  assert.equal(await rollupAggregation.inputValue(), 'show_original');
  await rollupTarget.selectOption('rollup-origin-date');
  await rollupAggregation.selectOption('date_range');
  await rollupEditor.getByRole('button', { name: '저장', exact: true }).click();
  await rollupEditor.waitFor({ state: 'hidden' });
  const configuredRollupData = await request<DbData>(formulaCalendarApi);
  assert.equal(configuredRollupData.schema.properties.find(({ id }) => id === rangeRollupId)?.rollup?.aggregation, 'date_range');
  const rangeTable = configuredRollupData.views.find(({ type }) => type === 'table');
  assert.ok(rangeTable);
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: rangeTable.id,
    patch: { aggregations: { [rangeRollupId]: 'count' } } });
  await page.reload();
  await openRollupEditor();
  assert.equal(await rollupAggregation.inputValue(), 'date_range');
  await page.keyboard.press('Escape');
  await rollupEditor.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: `${rangeRollupName} 계산`, exact: true }).click();
  const rollupFooter = page.getByRole('menu', { name: `${rangeRollupName} 계산`, exact: true });
  await rollupFooter.waitFor();
  assert.equal(await rollupFooter.getByRole('menuitemradio', { name: '기간', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  console.log('Verified Date range rollup configuration accepts typed dates, survives reload, and stays out of footer summaries.');

  stage = 'excluding period rollups from native and linked sort criteria and repairing old sorts';
  assert.deepEqual(rangeTable.sorts, [titleSort]);
  const savedSortLink = await request<{ viewRevision: string; data: DbData }>(sortLinkApi);
  assert.deepEqual(savedSortLink.data.views[0].sorts, [titleSort]);
  const readRawSortLink = () => JSON.parse(String(database.sqlite.prepare(
    'SELECT view_json FROM linked_database_views WHERE id=?',
  ).get(sortLinkId)?.view_json));
  assert.deepEqual(readRawSortLink().sorts, [titleSort]);
  const invalidNativeSort = await owner.request.post(`${origin}${formulaCalendarApi}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'view.update', id: rangeTable.id, patch: { sorts: preRangeSorts } },
  });
  assert.equal(invalidNativeSort.status(), 400);
  const invalidLinkedSort = await owner.request.patch(`${origin}${sortLinkApi}`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { viewRevision: savedSortLink.viewRevision, view: { ...savedSortLink.data.views[0], sorts: preRangeSorts } },
  });
  assert.equal(invalidLinkedSort.status(), 400);

  const assertPeriodSortControls = async () => {
    await page.getByRole('button', { name: `${rangeRollupName} 속성 편집`, exact: true }).click();
    const sortAction = page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '정렬', exact: true });
    await sortAction.waitFor();
    assert.equal(await sortAction.isDisabled(), true);
    await page.keyboard.press('Escape');

    const sortTrigger = page.locator('[data-database-tool="sorts"]');
    const sortPicker = page.locator('[data-database-sort-picker]:popover-open');
    await sortTrigger.click();
    await sortPicker.getByRole('button', { name: '정렬 추가', exact: true }).click();
    for (const id of [formulaCalendarDateId, formulaCalendarPropertyId, formulaCalendarTextId])
      await sortPicker.locator(`[data-picker-property="${id}"]`).waitFor();
    assert.equal(await sortPicker.locator(`[data-picker-property="${rangeRollupId}"]`).count(), 0);
    await sortTrigger.click();
    await sortPicker.waitFor({ state: 'hidden' });

    await page.locator('[data-database-tool="settings"]').click();
    const settings = page.getByRole('dialog', { name: '보기 설정', exact: true });
    await settings.locator('[data-view-settings-section="sorts"]').click();
    const sortProperty = settings.getByRole('combobox', { name: '정렬 속성', exact: true });
    assert.equal(await sortProperty.locator(`option[value="${rangeRollupId}"]`).count(), 0);
    assert.equal(await sortProperty.locator(`option[value="${formulaCalendarPropertyId}"]`).count(), 1);
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
  };
  await assertPeriodSortControls();
  await page.goto(`${origin}/${linkHost.id}?view=${sortLinkId}`);
  await assertPeriodSortControls();
  // Simulate a view written before eligibility validation existed.
  database.sqlite.prepare('UPDATE linked_database_views SET view_json=? WHERE id=?').run(
    JSON.stringify({ ...readRawSortLink(), sorts: preRangeSorts }), sortLinkId,
  );
  assert.deepEqual((await request<{ data: DbData }>(sortLinkApi)).data.views[0].sorts, [titleSort]);
  const rangeProperty = configuredRollupData.schema.properties.find(({ id }) => id === rangeRollupId);
  assert.ok(rangeProperty?.rollup);
  await request(`${formulaCalendarApi}/mutate`, 'POST', {
    type: 'property.update', id: rangeRollupId, patch: { rollup: { ...rangeProperty.rollup, aggregation: 'earliest_date' } },
  });
  assert.deepEqual(readRawSortLink().sorts, [titleSort]);
  await request(`${formulaCalendarApi}/mutate`, 'POST', {
    type: 'property.update', id: rangeRollupId, patch: { rollup: rangeProperty.rollup },
  });
  await request(`${formulaCalendarApi}/mutate`, 'POST', {
    type: 'view.update', id: rangeTable.id, patch: { sorts: preRangeTable.sorts },
  });
  console.log('Verified Date range rollups cannot be sorted, while native, linked and stale saved views keep unrelated criteria.');

  stage = 'choosing a typed read-only date formula for Calendar placement';
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.add', view: {
    id: formulaCalendarViewId, name: '수식 달력', type: 'calendar', dateProperty: formulaCalendarDateId,
    filters: [{ id: 'exclude-row', propertyId: 'title', operator: 'not_contains', value: '필터 제외' }],
  } });
  const formulaCalendarUrl = `${origin}/${formulaCalendar.id}?view=${formulaCalendarViewId}`;
  const formulaCalendarClock = new Date('2026-12-07T12:00:00+09:00');
  await page.clock.setFixedTime(formulaCalendarClock);
  await page.goto(formulaCalendarUrl);
  const formulaSpan = (target = page) => target.locator(`.qdb-calendar-span[data-calendar-span-row="${formulaCalendarRowId}"]`);
  await formulaSpan().waitFor();
  assert.equal(await formulaSpan().getAttribute('data-calendar-span-start'), inputDay);
  const selectFormulaSource = async (id: string) => {
    const formulaLayout = await openCalendarLayout();
    const formulaSource = formulaLayout.getByRole('combobox', { name: '날짜 속성', exact: true });
    for (const allowed of [formulaCalendarPropertyId, 'calendar-earliest', 'calendar-latest', rangeRollupId])
      assert.equal(await formulaSource.locator(`option[value="${allowed}"]`).count(), 1);
    for (const excluded of [formulaCalendarTextId, 'calendar-list'])
      assert.equal(await formulaSource.locator(`option[value="${excluded}"]`).count(), 0);
    await formulaSource.selectOption(id);
    await formulaLayout.getByRole('button', { name: '저장', exact: true }).click();
    await formulaLayout.waitFor({ state: 'hidden' });
  };
  const assertFormulaCalendar = async (target = page, day = formulaDay) => {
    const span = formulaSpan(target);
    await span.waitFor();
    assert.equal(await span.getAttribute('data-calendar-span-start'), day);
    assert.equal(await span.locator('.qdb-calendar-row').getAttribute('draggable'), 'false');
    assert.equal(await span.locator('.qdb-calendar-resize-handle').count(), 0);
    assert.equal(await target.locator('.qdb-calendar .qdb-day > header button, .qdb-calendar .qdb-unscheduled-picker').count(), 0);
    assert.equal(await target.locator('[data-calendar-span-row="excluded-formula-row"]').count(), 0);
  };
  const assertRangeCalendar = async (target = page) => {
    const spans = formulaSpan(target);
    await spans.nth(2).waitFor();
    assert.deepEqual(await spans.evaluateAll((cards) => cards.map((card) => [
      card.getAttribute('data-calendar-span-start'), card.getAttribute('data-calendar-span-end'),
      card.querySelector('time')?.textContent ?? null,
    ])), [
      ['2026-12-03', '2026-12-05', '오전 12:00'],
      ['2026-12-06', '2026-12-12', null],
      ['2026-12-13', '2026-12-17', null],
    ]);
    assert.equal(await spans.locator('[draggable="true"], .qdb-calendar-resize-handle').count(), 0);
    assert.equal(await target.locator('.qdb-calendar .qdb-day > header button, .qdb-calendar .qdb-unscheduled-picker').count(), 0);
  };
  await selectFormulaSource('calendar-earliest');
  await assertFormulaCalendar(page, '2026-12-03');
  await selectFormulaSource('calendar-latest');
  await assertFormulaCalendar(page, '2026-12-17');
  await selectFormulaSource(rangeRollupId);
  await assertRangeCalendar();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await assertRangeCalendar();
  await selectFormulaSource(formulaCalendarPropertyId);
  await assertFormulaCalendar();
  await page.reload();
  await assertFormulaCalendar();
  const formulaView = (await request<DbData>(formulaCalendarApi)).views.find(({ id }) => id === formulaCalendarViewId);
  assert.equal(formulaView?.dateProperty, formulaCalendarPropertyId);
  const formulaDatesDocument = await makePage('수식 날짜 행으로 끌어놓을 수 없는 문서');
  const rejectFormulaDrop = await owner.request.post(`${origin}/api/library/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { ids: [formulaDatesDocument.id], destination: { kind: 'database', databaseId: formulaCalendar.id },
      placement: { position: 'calendarDate', viewId: formulaCalendarViewId, propertyId: formulaCalendarPropertyId, date: formulaDay } },
  });
  assert.equal(rejectFormulaDrop.status(), 409);
  assert.equal((await request<Page>(pageApi(formulaDatesDocument.id))).parentId, null);

  const formulaLinkId = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: formulaLinkId, sourceId: formulaCalendar.id });
  const formulaLinkApi = `/api/database/linked/${formulaLinkId}`;
  const formulaLink = await request<{ viewRevision: string }>(formulaLinkApi);
  await request(formulaLinkApi, 'PATCH', { viewRevision: formulaLink.viewRevision, view: { ...formulaView, id: formulaLinkId } });
  await page.goto(`${origin}/${linkHost.id}?view=${formulaLinkId}`);
  await assertFormulaCalendar();
  const linkedFormula = await request<{ data: DbData; viewRevision: string }>(formulaLinkApi);
  assert.equal(linkedFormula.data.views[0]?.dateProperty, formulaCalendarPropertyId);
  await request(formulaLinkApi, 'PATCH', { viewRevision: linkedFormula.viewRevision,
    view: { ...linkedFormula.data.views[0], dateProperty: rangeRollupId } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await assertRangeCalendar();
  assert.equal((await request<DbData>(formulaCalendarApi)).views.find(({ id }) => id === formulaCalendarViewId)?.dateProperty, formulaCalendarPropertyId);

  const publicRangeViewId = 'calendar-date-range-rollup';
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.add', view: {
    ...formulaView, id: publicRangeViewId, name: '기간 롤업 달력', dateProperty: rangeRollupId,
  } });
  await request(`${pageApi(rollupCalendarSource.id)}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const { publication: { slug: formulaSlug } } = await request<{ publication: { slug: string } }>(
    `/api/hosting/pages/${formulaCalendar.id}/publication`, 'PUT', { title: '공개 계산 달력', content: '{}' },
  );
  const publicFormulaContext = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  const publicFormulaPage = await publicFormulaContext.newPage();
  await publicFormulaPage.clock.setFixedTime(formulaCalendarClock);
  await publicFormulaPage.goto(`${origin}/s/${formulaSlug}?view=${formulaCalendarViewId}`);
  await assertFormulaCalendar(publicFormulaPage);
  await publicFormulaPage.goto(`${origin}/s/${formulaSlug}?view=${publicRangeViewId}`);
  await assertRangeCalendar(publicFormulaPage);
  await publicFormulaContext.close();
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified date formulas and rollups drive read-only Calendar placement, with a multiweek range in native, linked and published views.');

  stage = 'filtering Date range rollups by their calendar week and endpoint';
  const setRollupFilterRelations = (related: string[]) => request(`${formulaCalendarApi}/mutate`, 'POST', {
    type: 'row.update', id: formulaCalendarRowId, cells: { 'formula-calendar-relation': related },
  });
  await setRollupFilterRelations([]);
  const emptyRollupData = await request<DbData>(formulaCalendarApi);
  assert.ok(emptyRollupData.rows.every(({ id }) => emptyRollupData.computed?.[id]?.[rangeRollupId] == null));
  await page.clock.setFixedTime(new Date('2026-12-03T12:00:00+09:00'));
  const rollupFilterUrl = `${origin}/${formulaCalendar.id}?view=${rangeTable.id}`;
  const quickRollupFilter = page.getByRole('dialog', { name: `${rangeRollupName} 필터`, exact: true });
  const quickRollupFilterChip = page.locator('.qdb-quick-filter-chip').filter({ hasText: rangeRollupName });
  const addQuickRollupFilter = async () => {
    await page.getByRole('button', { name: '필터', exact: true }).click();
    await page.getByRole('dialog', { name: '필터 기준', exact: true })
      .getByRole('option', { name: rangeRollupName, exact: true }).click();
    await quickRollupFilter.waitFor();
  };
  const rollupEndpoint = (filter: Locator) => filter.getByRole('combobox', { name: '날짜 옵션', exact: true });
  const assertRollupFilterDefaults = async (filter: Locator) => {
    assert.equal(await filter.getByRole('combobox', { name: '조건', exact: true }).inputValue(), 'is_relative');
    assert.equal(await filter.getByRole('combobox', { name: '날짜 기간', exact: true }).inputValue(), 'this');
    assert.equal(await filter.getByRole('combobox', { name: '날짜 단위', exact: true }).inputValue(), 'week');
    assert.equal(await rollupEndpoint(filter).inputValue(), 'start');
  };
  await page.goto(rollupFilterUrl);
  await addQuickRollupFilter();
  await assertRollupFilterDefaults(quickRollupFilter);
  await quickRollupFilter.getByRole('button', { name: '필터 삭제', exact: true }).click();
  await quickRollupFilter.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: '보기 설정', exact: true }).click();
  const advancedRollupSettings = page.getByRole('dialog', { name: '보기 설정', exact: true });
  await advancedRollupSettings.locator('[data-view-settings-section="filters"]').click();
  await advancedRollupSettings.getByRole('button', { name: '필터 추가', exact: true }).click();
  const advancedRollupRule = advancedRollupSettings.locator('.qdb-filter-rule');
  await advancedRollupRule.getByRole('combobox', { name: '필터 속성', exact: true }).selectOption(rangeRollupId);
  await assertRollupFilterDefaults(advancedRollupRule);
  await page.keyboard.press('Escape');
  await advancedRollupSettings.waitFor({ state: 'hidden' });

  await setRollupFilterRelations([rollupCalendarRowId, lateRollupCalendarRowId]);
  await page.goto(rollupFilterUrl);
  await addQuickRollupFilter();
  await assertRollupFilterDefaults(quickRollupFilter);
  const filteredRangeRow = page.locator(`.qdb-table tr[data-row-id="${formulaCalendarRowId}"]`);
  await filteredRangeRow.waitFor();
  await rollupEndpoint(quickRollupFilter).selectOption('end');
  await filteredRangeRow.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '모두에게 저장', exact: true }).click();
  await page.getByRole('button', { name: '모두에게 저장', exact: true }).waitFor({ state: 'hidden' });
  await page.reload();
  await quickRollupFilterChip.click();
  assert.equal(await rollupEndpoint(quickRollupFilter).inputValue(), 'end');
  assert.equal(await filteredRangeRow.count(), 0);
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: rangeTable.id,
    patch: { filters: rangeTable.filters } });
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified empty and populated Date range rollups default to this week, with Start/End matching and persisted edits.');

  stage = 'choosing default filters for dates, typed formulas and system timestamps';
  const filterTimestamps = [
    { id: 'date-filter-created-time', name: '필터용 생성 일시', type: 'created_time' },
    { id: 'date-filter-edited-time', name: '필터용 최종 편집 일시', type: 'last_edited_time' },
  ] as const;
  for (const property of filterTimestamps)
    await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'property.add', property });
  const openDefaultFilter = async (name: string) => {
    await page.getByRole('button', { name: '필터', exact: true }).click();
    await page.getByRole('dialog', { name: '필터 기준', exact: true }).getByRole('option', { name, exact: true }).click();
    const filter = page.getByRole('dialog', { name: `${name} 필터`, exact: true });
    await filter.waitFor();
    return filter;
  };
  const removeDefaultFilter = async (filter: Locator) => {
    await filter.getByRole('button', { name: '필터 삭제', exact: true }).click();
    await filter.waitFor({ state: 'hidden' });
  };
  const assertTextFormulaFilter = async (filter: Locator) => {
    assert.equal(await filter.getByRole('combobox', { name: '조건', exact: true }).inputValue(), 'contains');
    assert.equal(await filter.getByRole('textbox', { name: '필터 값', exact: true }).inputValue(), '');
    assert.equal(await filter.locator('[data-database-date-filter]').count(), 0);
  };
  const assertBlankTimestampFilter = async (filter: Locator) => {
    assert.equal(await filter.getByRole('combobox', { name: '조건', exact: true }).inputValue(), 'equals');
    assert.equal(await filter.locator('input[type="date"]').inputValue(), '');
    assert.equal(await rollupEndpoint(filter).count(), 0);
  };
  await page.clock.setFixedTime(formulaCalendarClock);
  const populatedFormulaData = await request<DbData>(formulaCalendarApi);
  assert.equal(populatedFormulaData.computed?.[formulaCalendarRowId]?.[formulaCalendarPropertyId], formulaDay);
  assert.equal(populatedFormulaData.computed?.[formulaCalendarRowId]?.[formulaCalendarTextId], inputDay);
  const formulaInputRows = populatedFormulaData.rows.filter(({ cells }) => cells[formulaCalendarDateId] != null);
  const setFormulaInput = (id: string, value: string | null) => request(`${formulaCalendarApi}/mutate`, 'POST', {
    type: 'row.update', id, cells: { [formulaCalendarDateId]: value },
  });
  for (const empty of [false, true]) {
    if (empty) {
      for (const { id } of formulaInputRows) await setFormulaInput(id, null);
      const emptyFormulaData = await request<DbData>(formulaCalendarApi);
      assert.ok(emptyFormulaData.rows.every(({ id }) => emptyFormulaData.computed?.[id]?.[formulaCalendarPropertyId] == null &&
        emptyFormulaData.computed?.[id]?.[formulaCalendarTextId] == null));
    }
    await page.goto(rollupFilterUrl);
    const typedDate = await openDefaultFilter('계산된 날짜');
    await assertRollupFilterDefaults(typedDate);
    await removeDefaultFilter(typedDate);
    const typedText = await openDefaultFilter('날짜 모양 텍스트');
    await assertTextFormulaFilter(typedText);
    await removeDefaultFilter(typedText);
  }
  for (const { id, cells } of formulaInputRows) await setFormulaInput(id, String(cells[formulaCalendarDateId]));
  await page.goto(rollupFilterUrl);
  const ordinaryDate = await openDefaultFilter('기준 날짜');
  await assertRollupFilterDefaults(ordinaryDate);
  await removeDefaultFilter(ordinaryDate);
  for (const { name } of filterTimestamps) {
    const timestamp = await openDefaultFilter(name);
    await assertBlankTimestampFilter(timestamp);
    await removeDefaultFilter(timestamp);
  }

  await page.getByRole('button', { name: '보기 설정', exact: true }).click();
  await advancedRollupSettings.locator('[data-view-settings-section="filters"]').click();
  await advancedRollupSettings.getByRole('button', { name: '필터 추가', exact: true }).click();
  const advancedDateProperty = advancedRollupRule.getByRole('combobox', { name: '필터 속성', exact: true });
  await advancedDateProperty.selectOption(formulaCalendarDateId);
  await assertRollupFilterDefaults(advancedRollupRule);
  await advancedDateProperty.selectOption(formulaCalendarPropertyId);
  await assertRollupFilterDefaults(advancedRollupRule);
  await advancedDateProperty.selectOption(formulaCalendarTextId);
  await assertTextFormulaFilter(advancedRollupRule);
  for (const { id } of filterTimestamps) {
    await advancedDateProperty.selectOption(id);
    await assertBlankTimestampFilter(advancedRollupRule);
  }
  await page.keyboard.press('Escape');
  await advancedRollupSettings.waitFor({ state: 'hidden' });

  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: rangeTable.id, patch: { filters: [{
    id: 'saved-date-equals-today', propertyId: formulaCalendarDateId, operator: 'equals',
    relativeDate: { kind: 'point', unit: 'day', offset: 0 },
  }] } });
  await page.reload();
  await page.locator('.qdb-quick-filter-chip').filter({ hasText: '기준 날짜' }).click();
  const savedDateFilter = page.getByRole('dialog', { name: '기준 날짜 필터', exact: true });
  assert.equal(await savedDateFilter.getByRole('combobox', { name: '조건', exact: true }).inputValue(), 'equals');
  assert.equal(await savedDateFilter.getByRole('combobox', { name: '비교 날짜', exact: true }).inputValue(), 'today');
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: rangeTable.id,
    patch: { filters: rangeTable.filters } });
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified Date and typed date formulas default to this week, text formulas stay textual, both system timestamps start blank, and saved Today filters persist.');

  stage = 'displaying computed rollup ranges as localized durations';
  const daysSourceId = 'duration-days-source';
  const singleSourceId = 'duration-single-source';
  const timedSourceId = 'duration-timed-source';
  const roundedDownSourceId = 'duration-rounded-down-source';
  const daysDurationId = 'all-day-duration';
  const singleDurationId = 'one-date-duration';
  const timedDurationId = 'time-span-duration';
  const roundedDownDurationId = 'time-span-duration-rounded-down';
  for (const [id, value] of [
    [daysSourceId, '2026-12-18/2026-12-20'], [singleSourceId, '2026-12-20'],
    [timedSourceId, '2026-12-07T08:15:00+09:00/2026-12-07T11:45:00+09:00'],
    [roundedDownSourceId, '2026-12-07T08:15:00+0900/2026-12-07T05:30:00Z'],
  ]) {
    await request(`/api/database/${rollupCalendarSource.id}/mutate`, 'POST', { type: 'row.add',
      row: { id, cells: { title: id, 'rollup-origin-date': value }, createdAt: now, updatedAt: now } });
  }
  for (const [id, related] of [
    [daysDurationId, daysSourceId], [singleDurationId, singleSourceId], [timedDurationId, timedSourceId],
    [roundedDownDurationId, roundedDownSourceId],
  ]) {
    await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'row.add',
      row: { id, cells: { title: id, [formulaCalendarDateId]: inputDay, 'formula-calendar-relation': [related] },
        createdAt: now, updatedAt: now } });
  }
  const durationData = await request<DbData>(formulaCalendarApi);
  assert.equal(durationData.computed?.[daysDurationId]?.[rangeRollupId], '2026-12-18/2026-12-20');
  assert.equal(durationData.computed?.[singleDurationId]?.[rangeRollupId], '2026-12-20/2026-12-20');
  const nativeDurationView = durationData.views.find(({ id }) => id === durationData.defaultViewId);
  assert.equal(nativeDurationView?.type, 'table');
  const assertDurationTable = async (target = page) => {
    const durationCell = (id: string) => target.locator(`.qdb-table tr[data-row-id="${id}"] td[data-property-id="${rangeRollupId}"]`);
    assert.equal(await durationCell(daysDurationId).innerText(), '2일');
    assert.equal(await durationCell(singleDurationId).innerText(), '0분');
    assert.equal(await durationCell(timedDurationId).innerText(), '4시간');
    assert.equal(await durationCell(roundedDownDurationId).innerText(), '6시간');
    assert.equal(await durationCell('missing-formula-source').innerText(), '');
  };
  await page.goto(`${origin}/${formulaCalendar.id}?view=${durationData.defaultViewId}`);
  await assertDurationTable();
  const copiedDurationCell = page.locator(`.qdb-table tr[data-row-id="${timedDurationId}"] td[data-property-id="${rangeRollupId}"]`);
  assert.equal(await copiedDurationCell.getAttribute('aria-label'), `${rangeRollupName}: 4시간`);
  await copiedDurationCell.focus();
  assert.equal(await copiedDurationCell.evaluate((cell) => {
    const data = new DataTransfer();
    cell.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
    return data.getData('text/plain');
  }), '4시간');

  const durationCalendarView = durationData.views.find(({ id }) => id === formulaCalendarViewId);
  assert.ok(durationCalendarView);
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.update', id: formulaCalendarViewId,
    patch: { hiddenProperties: durationCalendarView.hiddenProperties.filter((id) => id !== rangeRollupId) } });
  await page.clock.setFixedTime(formulaCalendarClock);
  await page.goto(formulaCalendarUrl);
  const durationCard = page.locator(`[data-calendar-span-row="${daysDurationId}"]`).locator(`[data-calendar-property="${rangeRollupId}"]`);
  assert.equal(await durationCard.innerText(), '2일');
  await page.clock.setFixedTime(new Date(now));

  const currentDurationLink = await request<{ viewRevision: string }>(formulaLinkApi);
  await request(formulaLinkApi, 'PATCH', { viewRevision: currentDurationLink.viewRevision, view: { ...nativeDurationView, id: formulaLinkId } });
  await page.goto(`${origin}/${linkHost.id}?view=${formulaLinkId}`);
  await assertDurationTable();

  await request(`${pageApi(rollupCalendarSource.id)}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const { publication: { slug: durationSlug } } = await request<{ publication: { slug: string } }>(
    `/api/hosting/pages/${formulaCalendar.id}/publication`, 'PUT', { title: '공개 기간 롤업', content: '{}' },
  );
  const publicDurationContext = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  try {
    const publicDurationPage = await publicDurationContext.newPage();
    await publicDurationPage.goto(`${origin}/s/${durationSlug}?view=${durationData.defaultViewId}`);
    await assertDurationTable(publicDurationPage);
  } finally {
    await publicDurationContext.close();
  }
  console.log('Verified native, linked, and published duration cells and Calendar card duration properties.');

  stage = 'grouping Date range rollups by their start in native and linked tables';
  await page.clock.setFixedTime(formulaCalendarClock);
  const relativeRollupToday = page.locator('.qdb-table tbody[data-group-key="relative:today"]');
  const relativeRollupLastWeek = page.locator('.qdb-table tbody[data-group-key="relative:last7Days"]');
  const groupByRollup = async () => {
    await page.getByRole('button', { name: `${rangeRollupName} 속성 편집`, exact: true }).click();
    await page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '그룹화', exact: true }).click();
    await relativeRollupToday.locator(`[data-row-id="${timedDurationId}"]`).waitFor();
    await relativeRollupLastWeek.locator(`[data-row-id="${formulaCalendarRowId}"]`).waitFor();
    assert.equal(await relativeRollupToday.locator('.qdb-group-row button > span').innerText(), '오늘');
    const groupOrder = await page.locator('.qdb-table tbody[data-group-key]').evaluateAll((groups) =>
      groups.map((group) => group.getAttribute('data-group-key')));
    assert.ok(groupOrder.indexOf('relative:last7Days') < groupOrder.indexOf('relative:today'));
  };
  await page.goto(`${origin}/${formulaCalendar.id}?view=${durationData.defaultViewId}`);
  await groupByRollup();
  const groupedDurationView = (await request<DbData>(formulaCalendarApi)).views.find(({ id }) => id === durationData.defaultViewId);
  assert.equal(groupedDurationView?.groupBy, rangeRollupId);
  assert.deepEqual(groupedDurationView?.groupSettings, {
    propertyId: rangeRollupId, mode: 'relative', sort: 'asc', timeZone: 'Asia/Seoul',
  });
  await page.reload();
  await relativeRollupToday.locator(`[data-row-id="${timedDurationId}"]`).waitFor();

  await page.getByRole('button', { name: '보기 설정', exact: true }).click();
  await unitDialog.getByRole('button', { name: '그룹', exact: true }).click();
  const dateBy = unitDialog.getByRole('combobox', { name: '날짜 기준', exact: true });
  await dateBy.waitFor();
  assert.deepEqual(await dateBy.locator('option').allTextContents(), ['상대 날짜', '일', '주', '월', '연도']);
  assert.equal(await unitDialog.getByRole('combobox', { name: '그룹 순서', exact: true })
    .locator('option:checked').innerText(), '오래된 순');
  await dateBy.selectOption('day');
  await unitDialog.getByRole('button', { name: '저장', exact: true }).click();
  await unitDialog.waitFor({ state: 'hidden' });
  const decemberThird = page.locator('.qdb-table tbody[data-group-key="date:day:2026-12-03"]');
  await decemberThird.locator(`[data-row-id="${formulaCalendarRowId}"]`).waitFor();

  await page.goto(`${origin}/${linkHost.id}?view=${formulaLinkId}`);
  await groupByRollup();
  const groupedDurationLink = (await request<{ data: DbData }>(formulaLinkApi)).data.views[0];
  assert.equal(groupedDurationLink.groupBy, rangeRollupId);
  assert.equal(groupedDurationLink.groupSettings?.mode, 'relative');
  await page.reload();
  await relativeRollupToday.locator(`[data-row-id="${timedDurationId}"]`).waitFor();
  assert.equal((await request<DbData>(formulaCalendarApi)).views.find(({ id }) => id === durationData.defaultViewId)?.groupSettings?.mode, 'day');
  const rollupBoardId = 'date-rollup-board';
  await request(`${formulaCalendarApi}/mutate`, 'POST', { type: 'view.add',
    view: { id: rollupBoardId, name: '기간 롤업 보드', type: 'board' } });
  await page.goto(`${origin}/${formulaCalendar.id}?view=${rollupBoardId}`);
  const openBoardGrouping = async () => {
    await page.getByRole('button', { name: '보기 설정', exact: true }).click();
    await unitDialog.getByRole('button', { name: '그룹', exact: true }).click();
  };
  const saveBoardGrouping = async () => {
    await unitDialog.getByRole('button', { name: '저장', exact: true }).click();
    await unitDialog.waitFor({ state: 'hidden' });
  };
  await openBoardGrouping();
  await unitDialog.getByRole('combobox', { name: '그룹 기준 속성', exact: true }).selectOption(rangeRollupId);
  await saveBoardGrouping();
  const boardToday = page.locator('.qdb-board-cell[data-group-key="relative:today"]');
  const timedRollupCard = boardToday.locator(`.qdb-card[data-row-id="${timedDurationId}"]`);
  await timedRollupCard.waitFor();
  const beforeRollupDrag = await request<DbData>(formulaCalendarApi);
  assert.equal(beforeRollupDrag.views.find(({ id }) => id === rollupBoardId)?.groupSettings?.sort, 'asc');
  const boardPast = page.locator('.qdb-board-cell[data-group-key="relative:last7Days"]');
  await timedRollupCard.dragTo(boardPast.locator(`.qdb-card[data-row-id="${formulaCalendarRowId}"]`));
  assert.equal((await request<DbData>(formulaCalendarApi)).revision, beforeRollupDrag.revision);
  const sameGroupCard = boardToday.locator(`.qdb-card[data-row-id="${roundedDownDurationId}"]`);
  const [reorderRollupResponse] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${formulaCalendarApi}/mutate`
      && entry.request().postDataJSON()?.type === 'view.row.move'),
    sameGroupCard.dragTo(timedRollupCard, { targetPosition: { x: 24, y: 2 } }),
  ]);
  assert.ok(reorderRollupResponse.ok(), await reorderRollupResponse.text());
  const rollupBoardOrder = ((await reorderRollupResponse.json()) as DbData).views.find(({ id }) => id === rollupBoardId)?.rowOrder;
  assert.ok(rollupBoardOrder && rollupBoardOrder.indexOf(roundedDownDurationId) < rollupBoardOrder.indexOf(timedDurationId));
  await openBoardGrouping();
  await unitDialog.getByRole('combobox', { name: '날짜 기준', exact: true }).selectOption('week');
  await saveBoardGrouping();
  const decemberWeek = page.locator('.qdb-board-cell[data-group-key="date:week:2026-12-06"]');
  await decemberWeek.locator(`.qdb-card[data-row-id="${timedDurationId}"]`).waitFor();
  assert.match((await decemberWeek.getAttribute('aria-label')) ?? '', /2026년 12월 6일\s*~\s*12일/);
  await page.locator('.qdb-board-cell[aria-label="기간 롤업 없음"]').waitFor();
  await page.clock.setFixedTime(new Date(now));
  console.log('Verified Date range rollups group by the original start in native/linked tables and read-only date groups in Board.');

  stage = 'opening existing relation rows with current permissions and no eager page creation';
  const relationPreviewSource = await makePage('미리보기 관계형 속성', { type: 'database' });
  const relationPreviewTarget = await makePage('미리보기 원본 데이터베이스', { type: 'database' });
  for (const source of [relationPreviewSource, relationPreviewTarget]) {
    await request(`${pageApi(source.id)}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  }
  const relationPreviewSourceApi = `/api/database/${relationPreviewSource.id}`;
  const relationPreviewTargetApi = `/api/database/${relationPreviewTarget.id}`;
  const relationPreviewTitle = '이미 연결된 원래 항목';
  const relationPreviewSourceRowId = 'relation-preview-source-row';
  const relationPreviewTargetRowId = 'relation-preview-target-row';
  await request(`${relationPreviewTargetApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: relationPreviewTargetRowId, cells: { title: relationPreviewTitle }, createdAt: now, updatedAt: now,
  } } satisfies DbMutation);
  await request(`${relationPreviewSourceApi}/mutate`, 'POST', { type: 'property.add', property: {
    id: 'preview-relation', name: '기존 관계형 속성', type: 'relation', relation: { databaseId: relationPreviewTarget.id },
  } } satisfies DbMutation);
  await request(`${relationPreviewSourceApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: relationPreviewSourceRowId, cells: { title: '관계형 값이 있는 항목', 'preview-relation': [relationPreviewTargetRowId] },
    createdAt: now, updatedAt: now,
  } } satisfies DbMutation);
  const { pageId: relationSourcePage } = await request<{ pageId: string }>(
    `${relationPreviewSourceApi}/row/${relationPreviewSourceRowId}/page`,
  );
  const relationSourceBody = '관계형을 열어도 유지되는 원본 문서 본문';
  await request(`${pageApi(relationSourcePage)}/content`, 'PUT', { content: body(relationSourceBody) });
  const relationViewer = await member.newPage();
  relationViewer.setDefaultTimeout(15_000);
  relationViewer.on('pageerror', (error) => runtimeErrors.push(error.message));
  const relationSourcePath = `/${relationPreviewSource.id}?row=${relationPreviewSourceRowId}&rowMode=side`;
  const linkedTitle = relationViewer.getByRole('button', { name: relationPreviewTitle, exact: true });
  const relationPreview = relationViewer.locator('[data-related-row-preview][data-mode="side"] .qdb-row-detail');
  const sourcePeek = relationViewer.locator('.qdb-row-overlay:not([data-related-row-preview]) .qdb-row-detail');
  const expectRelationPreview = async (sourcePath: string, sourceSearch: string, sourceRow?: string) => {
    await relationViewer.waitForURL((url) => url.pathname === sourcePath &&
      url.searchParams.get('relatedDatabase') === relationPreviewTarget.id &&
      url.searchParams.get('relatedRow') === relationPreviewTargetRowId);
    const location = new URL(relationViewer.url());
    const params = new URLSearchParams(location.search);
    params.delete('relatedDatabase');
    params.delete('relatedRow');
    assert.equal(params.toString(), sourceSearch);
    if (sourceRow) assert.equal(location.searchParams.get('row'), sourceRow);
    await relationPreview.getByText(relationPreviewTitle, { exact: true }).waitFor();
    assert.equal((await request<DbData>(relationPreviewTargetApi)).rows[0].pageId, undefined);
  };
  const closeRelationPreview = relationPreview.getByRole('button', { name: '닫기', exact: true });
  await relationViewer.goto(`${origin}${relationSourcePath}`);
  await sourcePeek.evaluate((panel) => { panel.setAttribute('data-source-preview-instance', 'native'); });
  await linkedTitle.click();
  await expectRelationPreview(`/${relationPreviewSource.id}`, relationSourcePath.split('?')[1]!, relationPreviewSourceRowId);
  const relationPreviewUrl = relationViewer.url();
  await sourcePeek.locator('[data-property-id="preview-relation"]').waitFor();
  assert.equal(await sourcePeek.getAttribute('data-source-preview-instance'), 'native');
  await relationViewer.keyboard.press('Escape');
  await relationViewer.waitForURL(`${origin}${relationSourcePath}`);
  await relationPreview.waitFor({ state: 'hidden' });
  assert.equal(await sourcePeek.getAttribute('data-source-preview-instance'), 'native');

  await relationViewer.goto(relationPreviewUrl);
  await relationPreview.getByText(relationPreviewTitle, { exact: true }).waitFor();
  await closeRelationPreview.click();
  await relationViewer.waitForURL(`${origin}${relationSourcePath}`);
  await linkedTitle.waitFor();

  const relationHostedLinkId = crypto.randomUUID();
  await request(`${relationPreviewTargetApi}/linked-sources`, 'POST', {
    id: relationHostedLinkId, sourceId: relationPreviewSource.id,
  });
  const linkedRelationPath = `/${relationPreviewTarget.id}?view=${relationHostedLinkId}`;
  await relationViewer.goto(`${origin}${linkedRelationPath}`);
  await relationViewer.locator(`.qdb-table tr[data-row-id="${relationPreviewSourceRowId}"] .qdb-open-row`).click();
  await sourcePeek.evaluate((panel) => { panel.setAttribute('data-source-preview-instance', 'linked'); });
  await linkedTitle.click();
  await expectRelationPreview(`/${relationPreviewTarget.id}`, `view=${relationHostedLinkId}`);
  assert.equal(await sourcePeek.getAttribute('data-source-preview-instance'), 'linked');
  await closeRelationPreview.click();
  await relationViewer.waitForURL(`${origin}${linkedRelationPath}`);
  assert.equal(await sourcePeek.getAttribute('data-source-preview-instance'), 'linked');

  await relationViewer.goto(`${origin}/${relationSourcePage}`);
  const sourceDocument = relationViewer.locator('.document-page');
  await sourceDocument.getByText(relationSourceBody, { exact: true }).waitFor();
  await linkedTitle.click();
  await expectRelationPreview(`/${relationSourcePage}`, '');
  await sourceDocument.getByText(relationSourceBody, { exact: true }).waitFor();

  const [materializedResponse] = await Promise.all([
    relationViewer.waitForResponse((res) => new URL(res.url()).pathname ===
      `${relationPreviewTargetApi}/row/${relationPreviewTargetRowId}/page`),
    relationPreview.getByRole('button', { name: '전체 페이지로 열기', exact: true }).click(),
  ]);
  assert.ok(materializedResponse.ok(), await materializedResponse.text());
  const { pageId: relationPreviewPageId } = await materializedResponse.json() as { pageId: string };
  await relationViewer.waitForURL((url) => url.pathname === `/${relationPreviewPageId}`);
  assert.equal((await request<DbData>(relationPreviewTargetApi)).rows[0].pageId, relationPreviewPageId);

  await relationViewer.goto(`${origin}${relationSourcePath}`);
  await linkedTitle.waitFor();
  await relationViewer.route(`${origin}${relationPreviewTargetApi}`, async (route) => {
    await request(`${pageApi(relationPreviewTarget.id)}/sharing/people/member`, 'DELETE');
    await route.continue();
  }, { times: 1 });
  const [deniedRelation] = await Promise.all([
    relationViewer.waitForResponse((res) => new URL(res.url()).pathname === relationPreviewTargetApi),
    linkedTitle.click(),
  ]);
  assert.ok([403, 404].includes(deniedRelation.status()), await deniedRelation.text());
  await relationViewer.locator('.qdb-error-banner[role="alert"]').waitFor();
  assert.equal(new URL(relationViewer.url()).pathname, `/${relationPreviewSource.id}`);
  assert.deepEqual((await request<DbData>(relationPreviewSourceApi)).rows[0].cells['preview-relation'], [relationPreviewTargetRowId]);
  await relationViewer.goto(relationPreviewUrl);
  await relationPreview.getByRole('alert').waitFor();
  assert.equal(await relationPreview.getByText(relationPreviewTitle, { exact: true }).count(), 0);
  await linkedTitle.waitFor({ state: 'hidden' });
  await relationViewer.close();
  console.log('Verified related row side previews retain native and linked row or full document backdrops, preserve original IDs, and recheck revoked access.');

  stage = 'choosing system timestamps for both Board grouping axes';
  await openBoardGrouping();
  const groupAxis = unitDialog.locator('[data-group-axis="group"]');
  const subGroupAxis = unitDialog.locator('[data-group-axis="subgroup"]');
  await groupAxis.getByRole('combobox', { name: '그룹 기준 속성', exact: true }).selectOption(filterTimestamps[0].id);
  await subGroupAxis.getByRole('combobox', { name: '하위 그룹 기준 속성', exact: true }).selectOption(filterTimestamps[1].id);
  for (const axis of [groupAxis, subGroupAxis]) {
    const mode = axis.locator('[data-group-field="mode"]');
    assert.equal(await mode.inputValue(), 'relative');
    await mode.selectOption('week');
  }
  await saveBoardGrouping();
  await page.reload({ waitUntil: 'domcontentloaded' });
  const timestampBoardData = await request<DbData>(formulaCalendarApi);
  const timestampBoard = timestampBoardData.views.find(({ id }) => id === rollupBoardId);
  const timestampCard = timestampBoardData.rows.find(({ id }) => id === timedDurationId);
  assert.ok(timestampBoard && timestampCard);
  assert.equal(timestampBoard.groupBy, filterTimestamps[0].id);
  assert.equal(timestampBoard.subGroupBy, filterTimestamps[1].id);
  assert.equal(timestampBoard.groupSettings?.mode, 'week');
  assert.equal(timestampBoard.subGroupSettings?.mode, 'week');
  const sundayKey = (stamp: string, timeZone = 'UTC') => {
    const day = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone })
      .format(new Date(stamp));
    const start = new Date(`${day}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - start.getUTCDay());
    return `date:week:${start.toISOString().slice(0, 10)}`;
  };
  const createdWeek = sundayKey(timestampCard.createdAt, timestampBoard.groupSettings?.timeZone);
  const editedWeek = sundayKey(timestampCard.updatedAt, timestampBoard.subGroupSettings?.timeZone);
  await page.locator(`.qdb-board-cell[data-group-key="${createdWeek}"][data-subgroup-key="${editedWeek}"]`)
    .locator(`.qdb-card[data-row-id="${timedDurationId}"]`).waitFor();
  console.log('Verified persisted Sunday-start Created time groups and Last edited time subgroups in the Board UI.');

  stage = 'creating a calendar event from the date header action';
  await page.goto(nativeCalendarUrl);
  const creationDay = page.locator('.qdb-day[data-calendar-date]:not(.muted)').first();
  const creationDate = await creationDay.getAttribute('data-calendar-date');
  const createEvent = creationDay.getByRole('button', { name: `${creationDate}에 새 항목`, exact: true });
  await page.mouse.move(4, 4);
  assert.equal(await createEvent.evaluate((button) => getComputedStyle(button).opacity), '0');
  await creationDay.hover({ position: { x: 32, y: 15 } });
  assert.equal(await createEvent.evaluate((button) => getComputedStyle(button).opacity), '1');
  const [createdEvent] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${calendarApi}/mutate` &&
      entry.request().postDataJSON()?.type === 'row.add'),
    createEvent.click(),
  ]);
  assert.ok(createdEvent.ok(), await createdEvent.text());
  const createdEventId = createdEvent.request().postDataJSON().row.id;
  assert.equal((await request<DbData>(calendarApi)).rows.find(({ id }) => id === createdEventId)?.cells[activeDateId], creationDate);
  console.log('Verified calendar date actions appear on hover and create a row with the selected date.');

  stage = 'selecting, searching and unlinking relations in the native table';
  const relationPickerSource = await makePage('관계형 선택 검증', { type: 'database' });
  const relationPickerTarget = await makePage('관계형에서 선택할 페이지', { type: 'database' });
  const relationPickerApi = `/api/database/${relationPickerSource.id}`;
  const relationPickerTargetApi = `/api/database/${relationPickerTarget.id}`;
  const relationPickerProperty = { id: 'relation-picker-links', name: '연결 페이지', type: 'relation',
    relation: { databaseId: relationPickerTarget.id } };
  const relationPickerItem = 'relation-picker-item';
  const alphaRelation = { id: 'picker-alpha', title: '연결 알파' };
  const betaRelation = { id: 'picker-beta', title: '연결 베타' };
  for (const entry of [alphaRelation, betaRelation]) {
    await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'row.add', row: {
      id: entry.id, cells: { title: entry.title }, createdAt: now, updatedAt: now,
    } });
  }
  await request(`${relationPickerApi}/mutate`, 'POST', { type: 'property.add', property: relationPickerProperty });
  await request(`${relationPickerApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: relationPickerItem, cells: { title: '관계형을 편집할 항목', [relationPickerProperty.id]: [alphaRelation.id] },
    createdAt: now, updatedAt: now,
  } });
  const relationDialog = page.getByRole('dialog', {
    name: relationPickerProperty.name, exact: true,
  }).and(page.locator('.qdb-cell-popover:popover-open'));
  const relationSearch = relationDialog.getByRole('combobox', { name: '연결된 페이지 검색', exact: true });
  const linkedRelations = relationDialog.getByRole('group', { name: '선택함', exact: true });
  const availableRelation = (title: string) => relationDialog.getByRole('option', { name: title, exact: true });
  const unlinkRelation = (title: string) => linkedRelations.getByRole('button', { name: `${title} 연결 해제`, exact: true });
  const relationPickerRow = page.locator(`.qdb-table tr[data-row-id="${relationPickerItem}"]`);
  const openRelationCell = () => relationPickerRow.getByRole('button', { name: relationPickerProperty.name, exact: true }).click();
  const readRelations = async () => (await request<DbData>(relationPickerApi)).rows.find(({ id }) => id === relationPickerItem)?.cells[relationPickerProperty.id];
  const openSelectedRelation = async (entry: { id: string; title: string }, expected: string[]) => {
    const sourceLocation = new URL(page.url());
    await linkedRelations.getByRole('button', { name: entry.title, exact: true }).click();
    await page.waitForURL((url) => url.pathname === sourceLocation.pathname &&
      url.searchParams.get('view') === sourceLocation.searchParams.get('view') &&
      url.searchParams.get('relatedDatabase') === relationPickerTarget.id &&
      url.searchParams.get('relatedRow') === entry.id);
    const originalPreview = page.locator('[data-related-row-preview][data-mode="side"] .qdb-row-detail');
    await originalPreview.getByRole('heading', { name: entry.title, exact: true }).waitFor();
    await relationPickerRow.waitFor();
    await relationDialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await readRelations(), expected);
  };
  const commitRelations = async (expected: string[], action: () => Promise<void>) => {
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${relationPickerApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update'),
      action(),
    ]);
    assert.ok(saved.ok(), await saved.text());
    assert.deepEqual(await readRelations(), expected);
  };
  await page.goto(`${origin}/${relationPickerSource.id}`);
  await openRelationCell();
  await unlinkRelation(alphaRelation.title).waitFor();
  assert.equal(await availableRelation(alphaRelation.title).count(), 0);
  await relationSearch.fill('베타');
  await availableRelation(betaRelation.title).waitFor();
  await relationSearch.press('ArrowDown');
  assert.equal(await relationSearch.getAttribute('aria-activedescendant'), await availableRelation(betaRelation.title).getAttribute('id'));
  await commitRelations([alphaRelation.id, betaRelation.id], () => relationSearch.press('Enter'));
  await unlinkRelation(betaRelation.title).waitFor();
  await relationSearch.press('Escape');
  await relationDialog.waitFor({ state: 'hidden' });
  await openRelationCell();
  await openSelectedRelation(alphaRelation, [alphaRelation.id, betaRelation.id]);
  await page.goto(`${origin}/${relationPickerSource.id}`);

  stage = 'enforcing a one-page relation limit after changing it in the property editor';
  const relationEditor = page.getByRole('dialog', { name: '속성 편집', exact: true });
  const limitSelect = relationEditor.getByRole('combobox', { name: '제한', exact: true });
  const openRelationEditor = async () => {
    await page.getByRole('button', { name: `${relationPickerProperty.name} 속성 편집`, exact: true }).click();
    await page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '속성 편집', exact: true }).click();
    await limitSelect.waitFor();
  };
  const saveRelationEditor = async () => {
    await relationEditor.getByRole('button', { name: '저장', exact: true }).click();
    await relationEditor.waitFor({ state: 'hidden' });
  };
  const readRelationSettings = async () => (await request<DbData>(relationPickerApi)).schema.properties.find(({ id }) => id === relationPickerProperty.id)?.relation;
  await openRelationEditor();
  assert.equal(await limitSelect.inputValue(), '');
  assert.deepEqual(await limitSelect.locator('option').allTextContents(), ['제한 없음', '1개 페이지']);
  await limitSelect.selectOption('1');
  await saveRelationEditor();
  assert.deepEqual(await readRelationSettings(), { databaseId: relationPickerTarget.id, limit: 1 });
  assert.deepEqual(await readRelations(), [alphaRelation.id, betaRelation.id]);
  await page.reload();
  await openRelationCell();
  await relationDialog.getByRole('listbox', { name: '선택 변경', exact: true }).waitFor();
  await unlinkRelation(alphaRelation.title).waitFor();
  assert.equal(await unlinkRelation(betaRelation.title).count(), 0);
  await availableRelation(betaRelation.title).waitFor();
  await commitRelations([betaRelation.id], () => unlinkRelation(alphaRelation.title).click());
  await unlinkRelation(betaRelation.title).waitFor();
  await commitRelations([alphaRelation.id], () => availableRelation(alphaRelation.title).click());
  await relationDialog.waitFor({ state: 'hidden' });

  stage = 'applying the same relation picker in native row detail and linked table and row detail';
  const openRelationDetailPicker = () => page.locator(`.qdb-row-detail [data-property-id="${relationPickerProperty.id}"]`)
    .getByRole('button', { name: relationPickerProperty.name, exact: true }).click();
  const openRelationDetail = async () => {
    await relationPickerRow.locator('.qdb-open-row').click();
    await openRelationDetailPicker();
  };
  await openRelationDetail();
  await commitRelations([], () => unlinkRelation(alphaRelation.title).click());
  await relationDialog.getByRole('listbox', { name: '페이지 선택', exact: true }).waitFor();
  const relationPickerLink = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: relationPickerLink, sourceId: relationPickerSource.id });
  await page.goto(`${origin}/${linkHost.id}?view=${relationPickerLink}`);
  await openRelationCell();
  await commitRelations([alphaRelation.id], () => availableRelation(alphaRelation.title).click());
  await relationDialog.waitFor({ state: 'hidden' });
  await openRelationDetail();
  await commitRelations([betaRelation.id], () => availableRelation(betaRelation.title).click());
  await relationDialog.waitFor({ state: 'hidden' });
  await openRelationDetailPicker();
  await openSelectedRelation(betaRelation, [betaRelation.id]);
  await page.goto(`${origin}/${relationPickerSource.id}`);
  await openRelationEditor();
  assert.equal(await limitSelect.inputValue(), '1');
  await limitSelect.selectOption('');
  await saveRelationEditor();
  assert.deepEqual(await readRelationSettings(), { databaseId: relationPickerTarget.id });
  assert.deepEqual(await readRelations(), [betaRelation.id]);
  console.log('Verified limits, search, unlinking, replacement and original page previews across native and linked relation pickers.');

  stage = 'choosing target property values to display in a relation';
  const previewStatus = { id: 'relation-display-status', name: '배포 상태', type: 'status', options: [
    { id: 'queued', name: '배포 대기', color: 'gray', statusCategory: 'todo' },
    { id: 'released', name: '배포 완료', color: 'green', statusCategory: 'complete' },
  ] };
  const previewNote = { id: 'relation-display-note', name: '대상 메모', type: 'text' };
  const previewUnused = { id: 'relation-display-unused', name: '추가 메모', type: 'text' };
  for (const property of [previewStatus, previewNote, previewUnused]) {
    await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'property.add', property });
  }
  await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'row.update', id: alphaRelation.id,
    cells: { [previewStatus.id]: 'queued' } });
  await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'row.update', id: betaRelation.id,
    cells: { [previewStatus.id]: 'released', [previewNote.id]: '표시하지 않을 메모 값' } });
  const displayProperties = relationDialog.locator('.qdb-relation-available-heading')
    .getByRole('button', { name: '표시할 속성을 선택하세요.', exact: true });
  const displayStatus = relationDialog.getByRole('checkbox', { name: previewStatus.name, exact: true });
  const relationDisplayCell = relationPickerRow.locator(`td[data-property-id="${relationPickerProperty.id}"]`);
  const saveDisplayStatus = async (checked: boolean) => {
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${relationPickerApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.relationDisplay'),
      displayStatus.click(),
    ]);
    assert.ok(saved.ok(), await saved.text());
    const action = saved.request().postDataJSON();
    assert.deepEqual(action, {
      type: 'property.relationDisplay', id: relationPickerProperty.id, databaseId: relationPickerTarget.id,
      displayPropertyIds: checked ? [previewStatus.id] : [],
      displayPropertyOrder: action.displayPropertyOrder,
    });
    const stored = await readRelationSettings();
    assert.deepEqual(stored?.displayPropertyIds, checked ? [previewStatus.id] : undefined);
    assert.deepEqual(stored?.displayPropertyOrder, action.displayPropertyOrder);
    await displayStatus.and(page.locator(`input:${checked ? 'checked' : 'not(:checked)'}:enabled`)).waitFor();
  };
  await page.reload();
  await openRelationCell();
  await displayProperties.click();
  const targetTitle = (await request<DbData>(relationPickerTargetApi)).schema.properties.find(({ type }) => type === 'title');
  assert.ok(targetTitle);
  const displayTitle = relationDialog.getByRole('checkbox', { name: targetTitle.name, exact: true });
  assert.equal(await displayTitle.isChecked(), true);
  assert.equal(await displayTitle.isDisabled(), true);
  assert.equal(await displayStatus.isChecked(), false);
  await relationDialog.getByRole('checkbox', { name: previewNote.name, exact: true }).waitFor();
  await saveDisplayStatus(true);
  assert.equal(await displayProperties.getAttribute('aria-expanded'), 'true');
  await linkedRelations.getByText('배포 완료', { exact: true }).waitFor();
  await relationDialog.getByRole('option').filter({ hasText: alphaRelation.title }).getByText('배포 대기', { exact: true }).waitFor();
  assert.equal(await relationDialog.getByText('표시하지 않을 메모 값', { exact: true }).count(), 0);
  await relationDialog.getByRole('dialog', { name: '표시할 속성을 선택하세요.', exact: true }).press('Escape');
  await relationSearch.waitFor();
  await page.reload();
  await relationDisplayCell.locator('.qdb-color-green').filter({ hasText: '배포 완료' }).waitFor();
  assert.equal(await relationDisplayCell.getByText('표시하지 않을 메모 값', { exact: true }).count(), 0);

  stage = 'reordering visible and hidden relation properties with the title in the configured position';
  const settings = relationDialog.getByRole('dialog', { name: '표시할 속성을 선택하세요.', exact: true });
  const handle = (name: string) => settings.getByRole('button', { name: `${name} 순서 변경`, exact: true });
  const rowForProperty = (id: string) => settings.locator(`[data-relation-display-property="${id}"]`);
  const settingsOrder = () => settings.locator('[data-relation-display-property]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-relation-display-property')).filter((id) => id !== null));
  const moveDisplay = async (gesture: () => Promise<unknown>, enabled: string[], front: string[]) => {
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${relationPickerApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.relationDisplay'),
      gesture(),
    ]);
    assert.ok(saved.ok(), await saved.text());
    const config = await readRelationSettings();
    assert.deepEqual(config?.displayPropertyIds, enabled);
    assert.deepEqual(config?.displayPropertyOrder?.slice(0, front.length), front);
    await handle(previewStatus.name).and(settings.locator('[aria-disabled="false"]')).waitFor();
    assert.deepEqual((await settingsOrder()).slice(0, front.length), front);
  };
  await openRelationCell();
  await displayProperties.click();
  await handle(previewNote.name).waitFor();
  const beforeHidden = (await settingsOrder()).filter((id) => id !== previewUnused.id);
  const hiddenNoteIndex = beforeHidden.indexOf(previewNote.id);
  const hiddenOrder = [...beforeHidden.slice(0, hiddenNoteIndex), previewUnused.id, ...beforeHidden.slice(hiddenNoteIndex)];
  await moveDisplay(() => handle(previewUnused.name).dragTo(rowForProperty(previewNote.id), { targetPosition: { x: 24, y: 3 } }),
    [previewStatus.id], hiddenOrder);
  await moveDisplay(() => handle(previewNote.name).dragTo(rowForProperty(previewStatus.id), { targetPosition: { x: 24, y: 3 } }),
    [previewNote.id, previewStatus.id], [targetTitle.id, previewNote.id, previewStatus.id]);
  await moveDisplay(() => handle(targetTitle.name).press('ArrowDown'), [previewNote.id, previewStatus.id],
    [previewNote.id, targetTitle.id, previewStatus.id]);
  assert.equal(await displayTitle.isChecked(), true);
  assert.equal(await displayTitle.isDisabled(), true);
  const orderedLabel = async (locator: typeof relationDisplayCell) => {
    const text = await locator.innerText();
    const note = text.indexOf('표시하지 않을 메모 값');
    const title = text.indexOf(betaRelation.title);
    const status = text.indexOf('배포 완료');
    assert.ok(note >= 0 && title > note && status > title, text);
  };
  await orderedLabel(linkedRelations);
  await page.reload();
  await relationDisplayCell.getByText('표시하지 않을 메모 값', { exact: true }).waitFor();
  await orderedLabel(relationDisplayCell);
  await openRelationCell();
  await displayProperties.click();
  await handle(previewNote.name).waitFor();
  await moveDisplay(() => handle(previewNote.name).dragTo(rowForProperty(previewUnused.id), { targetPosition: { x: 24, y: 23 } }),
    [previewStatus.id], [targetTitle.id, previewStatus.id, previewUnused.id, previewNote.id]);
  assert.equal(await settings.getByRole('checkbox', { name: previewNote.name, exact: true }).isChecked(), false);
  console.log('Verified drag changes hidden and visible relation property order, title position and displayed values persist, and keyboard reorder works.');

  stage = 'clearing the same relation display setting from linked row detail';
  await page.goto(`${origin}/${linkHost.id}?view=${relationPickerLink}`);
  await relationDisplayCell.getByText('배포 완료', { exact: true }).waitFor();
  await openRelationDetail();
  await linkedRelations.getByText('배포 완료', { exact: true }).waitFor();
  await displayProperties.click();
  assert.equal(await displayStatus.isChecked(), true);
  await saveDisplayStatus(false);
  await page.goto(`${origin}/${relationPickerSource.id}`);
  await relationDisplayCell.getByText(betaRelation.title, { exact: true }).waitFor();
  assert.equal(await relationDisplayCell.getByText('배포 완료', { exact: true }).count(), 0);
  assert.deepEqual(await readRelations(), [betaRelation.id]);
  console.log('Verified relation display properties persist, update selected and available page labels, and can be cleared from a linked row.');

  stage = 'displaying authorized related pages and people as passive values in the relation picker';
  const previewAssignee = { id: 'relation-display-person', name: '대상 담당자', type: 'person' };
  const previewPeer = { id: 'relation-display-peer', name: '대상 추가 연결', type: 'relation',
    relation: { databaseId: relationPickerTarget.id } };
  for (const property of [previewAssignee, previewPeer]) {
    await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'property.add', property });
  }
  await request(`${relationPickerTargetApi}/mutate`, 'POST', { type: 'row.update', id: betaRelation.id,
    cells: { [previewAssignee.id]: ['owner'], [previewPeer.id]: [alphaRelation.id] } });
  await request(`${relationPickerApi}/mutate`, 'POST', {
    type: 'property.relationDisplay', id: relationPickerProperty.id, databaseId: relationPickerTarget.id,
    displayPropertyIds: [previewAssignee.id, previewPeer.id],
  });
  await page.reload();
  await relationDisplayCell.getByText('문서 이동 소유자', { exact: true }).waitFor();
  await relationDisplayCell.getByText(alphaRelation.title, { exact: true }).waitFor();
  await openRelationCell();
  await linkedRelations.getByText('문서 이동 소유자', { exact: true }).waitFor();
  await linkedRelations.getByText(alphaRelation.title, { exact: true }).waitFor();
  assert.equal(await linkedRelations.locator('.qdb-relation-display-values').getByRole('button').count(), 0);
  console.log('Verified resolved person and relation previews display in cells and the picker without adding actions.');

  stage = 'creating and linking a native relation page while keeping the picker open';
  const relationCreateApi = `${relationPickerApi}/row/${relationPickerItem}/relation/${relationPickerProperty.id}/create`;
  const createOption = (name: string) => relationDialog.getByRole('option', { name: `새 ${name} 페이지 생성`, exact: true });
  const firstCreatedTitle = '선택기에서 만든 첫 연결 페이지';
  const firstSourceUrl = page.url();
  let interruptedRequest: unknown;
  let interruptedRowId: string | undefined;
  await relationSearch.fill(alphaRelation.title);
  await relationDialog.getByRole('option').filter({ has: page.getByText(alphaRelation.title, { exact: true }) }).waitFor();
  await createOption(alphaRelation.title).waitFor();
  await page.route(`**${relationCreateApi}`, async (route) => {
    interruptedRequest = route.request().postDataJSON();
    const saved = await route.fetch();
    assert.ok(saved.ok(), await saved.text());
    interruptedRowId = (await saved.json() as { rowId: string }).rowId;
    await route.abort('failed');
  }, { times: 1 });
  await relationSearch.fill(firstCreatedTitle);
  await createOption(firstCreatedTitle).waitFor();
  await relationSearch.press('Enter');
  await relationDialog.getByRole('alert').waitFor();
  assert.equal(await relationSearch.inputValue(), firstCreatedTitle);
  assert.ok(interruptedRowId);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await linkedRelations.getByText(firstCreatedTitle, { exact: true }).waitFor();

  const commitRelatedPage = async (name: string) => {
    const previousUrl = page.url();
    await relationSearch.fill(name);
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === relationCreateApi && entry.request().method() === 'POST'),
      createOption(name).click(),
    ]);
    assert.ok(saved.ok(), await saved.text());
    const rowId = (await saved.json() as { rowId: string }).rowId;
    await linkedRelations.getByText(name, { exact: true }).waitFor();
    await relationSearch.and(page.locator('input:not([readonly])')).waitFor();
    assert.equal(await relationSearch.inputValue(), '');
    assert.equal(page.url(), previousUrl);
    const targetRows = (await request<DbData>(relationPickerTargetApi)).rows.filter(({ cells }) => cells.title === name);
    assert.deepEqual(targetRows.map(({ id }) => id), [rowId]);
    return { rowId, body: saved.request().postDataJSON() };
  };
  const replayed = await commitRelatedPage(firstCreatedTitle);
  assert.deepEqual(replayed.body, interruptedRequest);
  assert.equal(replayed.rowId, interruptedRowId);
  assert.equal(page.url(), firstSourceUrl);
  assert.deepEqual(await readRelations(), [betaRelation.id, replayed.rowId]);

  stage = 'waiting for a pending relation selection before creating the next page';
  let releaseSelection!: () => void;
  const selectionGate = new Promise<void>((resolve) => { releaseSelection = resolve; });
  await page.route(`**${relationPickerApi}/mutate`, async (route) => {
    await selectionGate;
    await route.continue();
  }, { times: 1 });
  try {
    await relationDialog.getByRole('option').filter({ has: page.getByText(alphaRelation.title, { exact: true }) }).click();
    const queuedTitle = '연결 변경 직후 만든 페이지';
    const [created] = await Promise.all([
      commitRelatedPage(queuedTitle),
      createOption(queuedTitle).and(page.locator('button:disabled')).waitFor().then(releaseSelection),
    ]);
    assert.deepEqual(created.body.expectedSelection, [betaRelation.id, replayed.rowId, alphaRelation.id]);
    assert.deepEqual(await readRelations(), [betaRelation.id, replayed.rowId, alphaRelation.id, created.rowId]);
  } finally {
    releaseSelection();
  }

  stage = 'creating a replacement from a one-page relation in native and linked row detail';
  await request(`${relationPickerApi}/mutate`, 'POST', {
    type: 'property.update', id: relationPickerProperty.id, patch: {
      relation: { databaseId: relationPickerTarget.id, limit: 1 },
    },
  });
  await page.reload();
  await openRelationDetail();
  const nativeDetailCreation = await commitRelatedPage('한 페이지 제한에서 만든 새 연결');
  assert.deepEqual(await readRelations(), [nativeDetailCreation.rowId]);

  const linkedCreateUrl = `${origin}/${linkHost.id}?view=${relationPickerLink}`;
  await page.goto(linkedCreateUrl);
  await openRelationCell();
  const linkedTableCreation = await commitRelatedPage('연결된 표에서 새로 만든 페이지');
  assert.deepEqual(await readRelations(), [linkedTableCreation.rowId]);
  assert.equal(page.url(), linkedCreateUrl);
  await relationSearch.press('Escape');
  await openRelationDetail();
  const linkedDetailCreation = await commitRelatedPage('연결된 항목 상세에서 새로 만든 페이지');
  assert.deepEqual(await readRelations(), [linkedDetailCreation.rowId]);

  stage = 'creating a related page from the full source document and hiding create without target access';
  const relationSourceRow = (await request<DbData>(relationPickerApi)).rows.find(({ id }) => id === relationPickerItem);
  assert.ok(relationSourceRow?.pageId);
  await page.goto(`${origin}/${relationSourceRow.pageId}`);
  await page.locator(`.qdb-row-property[data-property-id="${relationPickerProperty.id}"]`)
    .getByRole('button', { name: relationPickerProperty.name, exact: true }).click();
  const documentCreation = await commitRelatedPage('전체 항목 페이지에서 만든 연결');
  assert.deepEqual(await readRelations(), [documentCreation.rowId]);

  const protectedRelation = { id: 'read-only-relation-target', name: '읽기 전용 대상 연결', type: 'relation',
    relation: { databaseId: readOnlyTarget.id } };
  await request(`${relationPickerApi}/mutate`, 'POST', { type: 'property.add', property: protectedRelation });
  await page.goto(`${origin}/${relationPickerSource.id}`);
  await relationPickerRow.getByRole('button', { name: protectedRelation.name, exact: true }).click();
  const protectedPicker = page.getByRole('dialog', { name: protectedRelation.name, exact: true });
  await protectedPicker.getByRole('combobox').fill('권한 없이 만들 수 없는 페이지');
  assert.equal(await protectedPicker.getByRole('option', { name: /페이지 생성/u }).count(), 0);

  await request(`${pageApi(relationPickerSource.id)}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await request(`${pageApi(relationPickerTarget.id)}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
  const readerPage = await member.newPage();
  await readerPage.goto(`${origin}/${relationPickerSource.id}`);
  const readonlyRelationCell = readerPage.locator(`tr[data-row-id="${relationPickerItem}"] td[data-property-id="${relationPickerProperty.id}"][aria-readonly="true"]`);
  await readonlyRelationCell.getByText('전체 항목 페이지에서 만든 연결', { exact: true }).waitFor();
  assert.equal(await readonlyRelationCell.getByRole('button', { name: relationPickerProperty.name, exact: true }).count(), 0);
  await readerPage.close();
  console.log('Verified atomic relation page creation appends or replaces, stays in place, replays lost responses and respects target access.');

  stage = 'configuring relation operations in local and remote dashboard table widgets';
  const relationDashboard = await makePage('관계형 작업 대시보드', { type: 'database' });
  const remoteDashboardSource = await makePage('대시보드의 외부 보기 원본', { type: 'database' });
  const dashboardRelationTarget = await makePage('대시보드 관계형 대상', { type: 'database' });
  const viewOnlyAuthorId = 'dashboard-target-author';
  database.sqlite.prepare('INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,?,1,1,1)')
    .run(viewOnlyAuthorId, viewOnlyAuthorId, '보기 전용 대상 소유자', 'dashboard-target-author@example.test');
  database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
    .run(workspace.id, viewOnlyAuthorId);
  const viewOnlyAuthor = await signIn(viewOnlyAuthorId);
  const viewOnlyDashboardTarget = await makePage('대시보드의 보기 전용 관계형 대상', { type: 'database' }, viewOnlyAuthor);
  await request(`${pageApi(viewOnlyDashboardTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' }, viewOnlyAuthor);
  const dashboardViewOnlyApi = `/api/database/${viewOnlyDashboardTarget.id}`;
  assert.equal((await request<DbData>(dashboardViewOnlyApi)).permission, 'view');
  const dashboardTargetApi = `/api/database/${dashboardRelationTarget.id}`;
  const dashboardOriginalTarget = { id: 'dashboard-original-target', title: '대시보드에서 열 원본 항목' };
  const dashboardTargetStatus = { id: 'dashboard-target-status', name: '준비 상태', label: '검증 대기' };
  const dashboardTargetReadOnly = { id: 'dashboard-view-only-target', title: '읽기만 가능한 연결 후보' };
  await request(`${dashboardTargetApi}/mutate`, 'POST', { type: 'property.add', property: {
    id: dashboardTargetStatus.id, name: dashboardTargetStatus.name, type: 'status',
    options: [{ id: 'waiting', name: dashboardTargetStatus.label, color: 'blue', statusCategory: 'todo' }],
  } } satisfies DbMutation);
  await request(`${dashboardTargetApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: dashboardOriginalTarget.id, cells: { title: dashboardOriginalTarget.title, [dashboardTargetStatus.id]: 'waiting' },
    createdAt: now, updatedAt: now,
  } } satisfies DbMutation);
  await request(`${dashboardViewOnlyApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: dashboardTargetReadOnly.id, cells: { title: dashboardTargetReadOnly.title }, createdAt: now, updatedAt: now,
  } } satisfies DbMutation, viewOnlyAuthor);
  await viewOnlyAuthor.close();

  const dashboardRelation = { id: 'dashboard-relation', name: '대시보드 관계형', type: 'relation',
    relation: { databaseId: dashboardRelationTarget.id } } as const;
  const dashboardReadOnlyRelation = { id: 'dashboard-read-only-relation', name: '보기 전용 대상 관계형', type: 'relation',
    relation: { databaseId: viewOnlyDashboardTarget.id } } as const;
  const dashboardFixtures = [
    { page: relationDashboard, key: 'dashboard-local-relations', rowId: 'dashboard-local-row', title: '로컬 위젯 원본 행' },
    { page: remoteDashboardSource, key: 'dashboard-remote-relations', rowId: 'dashboard-remote-row', title: '외부 위젯 원본 행' },
  ];
  const widgetTables: DbView[] = [];
  for (const fixture of dashboardFixtures) {
    const widgetApi = `/api/database/${fixture.page.id}`;
    for (const property of [dashboardRelation, dashboardReadOnlyRelation]) {
      await request(`${widgetApi}/mutate`, 'POST', { type: 'property.add', property } satisfies DbMutation);
    }
    await request(`${widgetApi}/mutate`, 'POST', { type: 'row.add', row: {
      id: fixture.rowId, cells: { title: fixture.title, [dashboardRelation.id]: [dashboardOriginalTarget.id] },
      createdAt: now, updatedAt: now,
    } } satisfies DbMutation);
    const source = await request<DbData>(widgetApi);
    const table = source.views.find(({ type }) => type === 'table');
    assert.ok(table);
    assert.equal(source.relationCreatePermissions?.[dashboardRelation.id], true);
    assert.equal(source.relationCreatePermissions?.[dashboardReadOnlyRelation.id], undefined);
    widgetTables.push(table);
  }
  const relationDashboardView = 'dashboard-relation-operations';
  await request(`/api/database/${relationDashboard.id}/mutate`, 'POST', {
    type: 'view.add', view: {
      ...widgetTables[0], id: relationDashboardView, type: 'dashboard', name: '관계형 위젯 보기',
      dashboard: dashboardFixtures.map((fixture, index) => ({ id: `${fixture.key}-layout`, height: 270, widgets: [{
        id: fixture.key, viewId: widgetTables[index].id, width: 100,
        ...(fixture.page.id !== relationDashboard.id && { sourceId: fixture.page.id }),
      }] })),
    },
  } satisfies DbMutation);
  const dashboardRelationUrl = `${origin}/${relationDashboard.id}?view=${relationDashboardView}`;
  await page.goto(dashboardRelationUrl);
  const dashboardRegion = page.getByRole('region', { name: '대시보드', exact: true });
  const widgetFor = (key: string) => dashboardRegion.locator(`[data-dashboard-widget="${key}"]`);
  const dashboardRelationPicker = page.getByRole('dialog', { name: dashboardRelation.name, exact: true });
  const dashboardRelationSearch = dashboardRelationPicker.getByRole('combobox', { name: '연결된 페이지 검색', exact: true });
  const dashboardSelected = dashboardRelationPicker.getByRole('group', { name: '선택함', exact: true });
  const dashboardTargetPreview = page.locator('[data-related-row-preview][data-mode="side"] .qdb-row-detail');
  const dashboardSourcePeek = page.locator('.qdb-row-overlay[data-mode="side"]:not([data-related-row-preview]) .qdb-row-detail');

  const openDashboardRelationPreview = async () => {
    const location = page.url();
    await dashboardSelected.locator('button.qdb-relation-page').filter({ hasText: dashboardOriginalTarget.title }).click();
    await page.waitForURL((url) => url.searchParams.get('relatedDatabase') === dashboardRelationTarget.id &&
      url.searchParams.get('relatedRow') === dashboardOriginalTarget.id);
    const openedUrl = new URL(page.url());
    openedUrl.searchParams.delete('relatedDatabase');
    openedUrl.searchParams.delete('relatedRow');
    assert.equal(openedUrl.href, location);
    await dashboardTargetPreview.getByRole('heading', { name: dashboardOriginalTarget.title, exact: true }).waitFor();
    await dashboardRegion.waitFor();
    assert.equal((await request<DbData>(dashboardTargetApi)).rows.find(({ id }) => id === dashboardOriginalTarget.id)?.pageId, undefined);
    await dashboardTargetPreview.getByRole('button', { name: '닫기', exact: true }).click();
    await page.waitForURL(location);
    await dashboardTargetPreview.waitFor({ state: 'hidden' });
  };

  for (const fixture of dashboardFixtures) {
    stage = `creating and previewing relations in ${fixture.key}`;
    const widget = widgetFor(fixture.key);
    const widgetApi = `/api/database/${fixture.page.id}`;
    const widgetRow = widget.locator(`tr[data-row-id="${fixture.rowId}"]`);
    const widgetRelationCell = widgetRow.locator(`td[data-property-id="${dashboardRelation.id}"]`);
    const openWidgetRelation = () => widgetRelationCell.getByRole('button', { name: dashboardRelation.name, exact: true }).click();
    const addRelatedDashboardPage = async (title: string, expectedSelection: string[]) => {
      const location = page.url();
      await dashboardRelationSearch.fill(title);
      const [saved] = await Promise.all([
        page.waitForResponse((entry) => new URL(entry.url()).pathname ===
          `${widgetApi}/row/${fixture.rowId}/relation/${dashboardRelation.id}/create` && entry.request().method() === 'POST'),
        dashboardRelationPicker.getByRole('option', { name: `새 ${title} 페이지 생성`, exact: true }).click(),
      ]);
      assert.ok(saved.ok(), await saved.text());
      assert.deepEqual(saved.request().postDataJSON().expectedSelection, expectedSelection);
      const { rowId } = await saved.json() as { rowId: string };
      await dashboardSelected.getByText(title, { exact: true }).waitFor();
      await dashboardRelationSearch.and(page.locator('input:not([readonly])')).waitFor();
      assert.equal(page.url(), location);
      assert.deepEqual((await request<DbData>(widgetApi)).rows.find(({ id }) => id === fixture.rowId)?.cells[dashboardRelation.id],
        [...expectedSelection, rowId]);
      assert.equal((await request<DbData>(dashboardTargetApi)).rows.find(({ id }) => id === rowId)?.cells.title, title);
      return rowId;
    };

    await openWidgetRelation();
    const [savedDisplay] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${widgetApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.relationDisplay'),
      (async () => {
        await dashboardRelationPicker.getByRole('button', { name: '표시할 속성을 선택하세요.', exact: true }).click();
        await dashboardRelationPicker.getByRole('checkbox', { name: dashboardTargetStatus.name, exact: true }).click();
      })(),
    ]);
    assert.ok(savedDisplay.ok(), await savedDisplay.text());
    assert.deepEqual((await request<DbData>(widgetApi)).schema.properties.find(({ id }) => id === dashboardRelation.id)
      ?.relation?.displayPropertyIds, [dashboardTargetStatus.id]);
    await dashboardSelected.getByText(dashboardTargetStatus.label, { exact: true }).waitFor();
    await dashboardRelationPicker.getByRole('dialog', { name: '표시할 속성을 선택하세요.', exact: true }).press('Escape');
    await widgetRelationCell.getByText(dashboardTargetStatus.label, { exact: true }).waitFor();
    const tableCreatedId = await addRelatedDashboardPage(`${fixture.title}의 표에서 생성`, [dashboardOriginalTarget.id]);
    assert.equal(page.url(), dashboardRelationUrl);
    await openDashboardRelationPreview();

    await widgetRow.locator('.qdb-open-row').click();
    await dashboardSourcePeek.getByRole('heading', { name: fixture.title, exact: true }).waitFor();
    const rowDashboardUrl = new URL(page.url());
    assert.equal(rowDashboardUrl.pathname, `/${relationDashboard.id}`);
    assert.equal(rowDashboardUrl.searchParams.get('view'), relationDashboardView);
    assert.equal(rowDashboardUrl.searchParams.get('row'), fixture.page.id === relationDashboard.id ? fixture.rowId : null);
    await dashboardSourcePeek.evaluate((panel, key) => { panel.setAttribute('data-dashboard-source-instance', key); }, fixture.key);
    const openDashboardPeekRelation = () => dashboardSourcePeek.locator(`[data-property-id="${dashboardRelation.id}"]`)
      .getByRole('button', { name: dashboardRelation.name, exact: true }).click();
    await openDashboardPeekRelation();
    await addRelatedDashboardPage(`${fixture.title}의 상세에서 생성`, [dashboardOriginalTarget.id, tableCreatedId]);
    assert.equal(await dashboardSourcePeek.getAttribute('data-dashboard-source-instance'), fixture.key);
    await openDashboardRelationPreview();
    assert.equal(await dashboardSourcePeek.getAttribute('data-dashboard-source-instance'), fixture.key);
    await dashboardSourcePeek.getByRole('button', { name: '닫기', exact: true }).click();
    await dashboardSourcePeek.waitFor({ state: 'hidden' });
    await page.waitForURL(dashboardRelationUrl);
  }

  stage = 'using the readable relation target in a dashboard without creation permission';
  const dashboardRemoteRow = widgetFor(dashboardFixtures[1].key).locator(`tr[data-row-id="${dashboardFixtures[1].rowId}"]`);
  await dashboardRemoteRow.getByRole('button', { name: dashboardReadOnlyRelation.name, exact: true }).click();
  const dashboardReadOnlyPicker = page.getByRole('dialog', { name: dashboardReadOnlyRelation.name, exact: true });
  const dashboardReadOnlySearch = dashboardReadOnlyPicker.getByRole('combobox');
  await dashboardReadOnlySearch.fill('읽기 전용 대상에서는 새로 만들 수 없음');
  assert.equal(await dashboardReadOnlyPicker.getByRole('option', { name: /페이지 생성/u }).count(), 0);
  await dashboardReadOnlySearch.fill(dashboardTargetReadOnly.title);
  const [savedReadOnlyLink] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `/api/database/${remoteDashboardSource.id}/mutate` &&
      entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update'),
    dashboardReadOnlyPicker.getByRole('option', { name: dashboardTargetReadOnly.title, exact: true }).click(),
  ]);
  assert.ok(savedReadOnlyLink.ok(), await savedReadOnlyLink.text());
  await dashboardReadOnlyPicker.getByRole('group', { name: '선택함', exact: true })
    .getByText(dashboardTargetReadOnly.title, { exact: true }).waitFor();
  const protectedWidgetData = await request<DbData>(`/api/database/${remoteDashboardSource.id}`);
  assert.deepEqual(protectedWidgetData.rows.find(({ id }) => id === dashboardFixtures[1].rowId)?.cells[dashboardReadOnlyRelation.id],
    [dashboardTargetReadOnly.id]);
  console.log('Verified local and remote dashboard relation creation, display settings, original side previews and target permission gating.');

  stage = 'hiding trashed relationship targets without blocking new links';
  const trashRelationSource = await makePage('휴지통 관계형 검증 원본', { type: 'database' });
  const trashRelationTarget = await makePage('휴지통 관계형 검증 대상', { type: 'database' });
  const trashSourceApi = `/api/database/${trashRelationSource.id}`;
  const trashTargetApi = `/api/database/${trashRelationTarget.id}`;
  const trashProperty = { id: 'trash-relation', name: '대상 페이지 연결', type: 'relation',
    relation: { databaseId: trashRelationTarget.id } } as const;
  const deletedTarget = { id: 'trashed-relation-target', title: '휴지통으로 보내는 대상' };
  const liveTarget = { id: 'live-relation-target', title: '계속 연결할 수 있는 대상' };
  const trashSourceRow = 'trash-relation-source-row';
  for (const row of [deletedTarget, liveTarget]) {
    await request(`${trashTargetApi}/mutate`, 'POST', { type: 'row.add', row: {
      id: row.id, cells: { title: row.title }, createdAt: now, updatedAt: now,
    } } satisfies DbMutation);
  }
  await request(`${trashSourceApi}/mutate`, 'POST', { type: 'property.add', property: trashProperty } satisfies DbMutation);
  await request(`${trashSourceApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: trashSourceRow, cells: { title: '연결을 편집할 원본', [trashProperty.id]: [deletedTarget.id] },
    createdAt: now, updatedAt: now,
  } } satisfies DbMutation);
  await page.goto(`${origin}/${trashRelationSource.id}`);
  const trashCell = page.locator(`tr[data-row-id="${trashSourceRow}"] td[data-property-id="${trashProperty.id}"]`);
  await trashCell.getByText(deletedTarget.title, { exact: true }).waitFor();
  await request(`${trashTargetApi}/mutate`, 'POST', { type: 'row.bulkDelete', ids: [deletedTarget.id] } satisfies DbMutation);
  await page.reload();
  await trashCell.locator('.qdb-cell-empty').waitFor();
  await trashCell.getByRole('button', { name: trashProperty.name, exact: true }).click();
  const trashPicker = page.getByRole('dialog', { name: trashProperty.name, exact: true });
  await trashPicker.getByRole('option', { name: liveTarget.title, exact: true }).waitFor();
  assert.equal(await trashPicker.getByRole('group', { name: '선택함', exact: true }).count(), 0);
  assert.equal(await trashPicker.getByText(deletedTarget.title, { exact: true }).count(), 0);
  let releaseTrashLink!: () => void;
  const allowTrashLink = new Promise<void>((resolve) => { releaseTrashLink = resolve; });
  const trashLinkRoute = `**${trashSourceApi}/mutate`;
  await page.route(trashLinkRoute, async (route) => { await allowTrashLink; await route.continue(); });
  const appendTrashLink = page.waitForResponse((entry) => new URL(entry.url()).pathname === `${trashSourceApi}/mutate` &&
    entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update');
  const selectedAfterTrash = trashPicker.getByRole('group', { name: '선택함', exact: true });
  try {
    await trashPicker.getByRole('option', { name: liveTarget.title, exact: true }).click();
    await selectedAfterTrash.getByText(liveTarget.title, { exact: true }).waitFor();
    assert.equal(await selectedAfterTrash.getByText('접근할 수 없는 페이지', { exact: true }).count(), 0);
  } finally { releaseTrashLink(); }
  const appendToTrashRelation = await appendTrashLink;
  assert.ok(appendToTrashRelation.ok(), await appendToTrashRelation.text());
  await page.unroute(trashLinkRoute);
  const newAfterTrashTitle = '숨긴 관계형을 유지하며 만든 대상';
  await trashPicker.getByRole('combobox').fill(newAfterTrashTitle);
  const [createAfterTrash] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname ===
      `${trashSourceApi}/row/${trashSourceRow}/relation/${trashProperty.id}/create` && entry.request().method() === 'POST'),
    trashPicker.getByRole('option', { name: `새 ${newAfterTrashTitle} 페이지 생성`, exact: true }).click(),
  ]);
  assert.ok(createAfterTrash.ok(), await createAfterTrash.text());
  const { rowId: newestAfterTrash } = await createAfterTrash.json();
  await trashPicker.getByRole('group', { name: '선택함', exact: true }).getByText(newAfterTrashTitle, { exact: true }).waitFor();
  const sourceAfterTrash = await request<DbData>(trashSourceApi);
  assert.deepEqual(sourceAfterTrash.rows[0]?.cells[trashProperty.id], [deletedTarget.id, liveTarget.id, newestAfterTrash]);
  await page.reload();
  await trashCell.getByText(newAfterTrashTitle, { exact: true }).waitFor();
  assert.equal(await trashCell.getByText(deletedTarget.title, { exact: true }).count(), 0);
  console.log('Verified trashed relation targets stay hidden while editing or creating live links in the same picker.');

  stage = 'enabling a named two-way relation and backfilling its existing link';
  const inverseSource = await makePage('양방향을 설정할 데이터베이스', { type: 'database' });
  const inverseTarget = await makePage('반대쪽 관계형 데이터베이스', { type: 'database' });
  const inverseSourceApi = `/api/database/${inverseSource.id}`;
  const inverseTargetApi = `/api/database/${inverseTarget.id}`;
  const inversePropertyId = 'two-way-source-property';
  const inverseSourceRow = 'two-way-source-row';
  const oldInverseTargetRow = 'two-way-first-target-row';
  const newInverseTargetRow = 'two-way-second-target-row';
  const previousPropertyName = '양방향으로 바꿀 관계형';
  const updatedPropertyName = '양방향 원본 속성';
  const inversePropertyName = '대상에서 원본으로 연결';
  for (const [id, title] of [[oldInverseTargetRow, '처음 연결한 대상'], [newInverseTargetRow, '새로 연결할 대상']]) {
    await request(`${inverseTargetApi}/mutate`, 'POST', { type: 'row.add', row: {
      id, cells: { title }, createdAt: now, updatedAt: now,
    } } satisfies DbMutation);
  }
  await request(`${inverseSourceApi}/mutate`, 'POST', { type: 'property.add', property: {
    id: inversePropertyId, name: previousPropertyName, type: 'relation', relation: { databaseId: inverseTarget.id },
  } } satisfies DbMutation);
  await request(`${inverseSourceApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: inverseSourceRow, cells: { title: '반대쪽에서도 보일 행', [inversePropertyId]: [oldInverseTargetRow] },
    createdAt: now, updatedAt: now,
  } } satisfies DbMutation);

  const inverseEditor = page.getByRole('dialog', { name: '속성 편집', exact: true });
  const inverseSwitch = inverseEditor.getByRole('switch', { name: '양방향 관계형', exact: true });
  const inverseNameInput = inverseEditor.getByRole('textbox', { name: '관련 속성 이름', exact: true });
  const openInverseEditor = async (propertyName: string) => {
    await page.getByRole('button', { name: `${propertyName} 속성 편집`, exact: true }).click();
    await page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '속성 편집', exact: true }).click();
    await inverseEditor.waitFor();
  };
  const saveInverseEditor = async (inverseName: string | null) => {
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${inverseSourceApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.relationInverse'),
      inverseEditor.getByRole('button', { name: '저장', exact: true }).click(),
    ]);
    assert.ok(saved.ok(), await saved.text());
    const action = saved.request().postDataJSON();
    assert.equal(action.id, inversePropertyId);
    assert.equal(action.databaseId, inverseTarget.id);
    assert.equal(action.inverseName, inverseName);
    await inverseEditor.waitFor({ state: 'hidden' });
  };
  const readInverseRelation = async () => (await request<DbData>(inverseSourceApi)).schema.properties.find(({ id }) => id === inversePropertyId);
  await page.goto(`${origin}/${inverseSource.id}`);
  await openInverseEditor(previousPropertyName);
  await inverseSwitch.and(page.locator('button:enabled')).waitFor();
  assert.equal(await inverseSwitch.getAttribute('aria-checked'), 'false');
  await inverseSwitch.click();
  assert.equal(await inverseNameInput.inputValue(), inverseSource.title);
  await inverseNameInput.fill(inversePropertyName);
  await inverseEditor.getByRole('textbox', { name: '이름', exact: true }).fill(updatedPropertyName);
  await inverseEditor.getByRole('combobox', { name: '제한', exact: true }).selectOption('1');
  await saveInverseEditor(inversePropertyName);
  const savedInverse = await readInverseRelation();
  assert.ok(savedInverse);
  const reciprocalId = savedInverse.relation?.inversePropertyId;
  assert.ok(reciprocalId);
  assert.equal(savedInverse.name, updatedPropertyName);
  assert.equal(savedInverse.relation?.limit, 1);
  const backfilled = await request<DbData>(inverseTargetApi);
  assert.equal(backfilled.schema.properties.find(({ id }) => id === reciprocalId)?.name, inversePropertyName);
  assert.equal(backfilled.schema.properties.find(({ id }) => id === reciprocalId)?.relation?.inversePropertyId, inversePropertyId);
  assert.deepEqual(backfilled.rows.find(({ id }) => id === oldInverseTargetRow)?.cells[reciprocalId], [inverseSourceRow]);

  stage = 'editing and removing a two-way relation from a linked table';
  const inverseLinkedView = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: inverseLinkedView, sourceId: inverseSource.id });
  await page.goto(`${origin}/${linkHost.id}?view=${inverseLinkedView}`);
  await openInverseEditor(updatedPropertyName);
  await inverseNameInput.waitFor();
  assert.equal(await inverseSwitch.getAttribute('aria-checked'), 'true');
  assert.equal(await inverseNameInput.inputValue(), inversePropertyName);
  const renamedInverse = '이름을 바꾼 반대쪽 속성';
  await inverseNameInput.fill(renamedInverse);
  await saveInverseEditor(renamedInverse);
  assert.equal((await request<DbData>(inverseTargetApi)).schema.properties.find(({ id }) => id === reciprocalId)?.name, renamedInverse);

  const { pageId: trashedInversePage } = await request<{ pageId: string }>(`${inverseTargetApi}/row/${oldInverseTargetRow}/page`);
  await request(`${inverseTargetApi}/mutate`, 'POST', { type: 'row.delete', id: oldInverseTargetRow } satisfies DbMutation);
  const trashedInverse = database.sqlite.prepare('SELECT trash_id AS trashId FROM trash_meta WHERE page_id=?')
    .get(trashedInversePage);
  assert.ok(trashedInverse?.trashId);
  await page.reload();
  const replacementCell = page.locator(`tr[data-row-id="${inverseSourceRow}"] td[data-property-id="${inversePropertyId}"]`);
  await replacementCell.locator('.qdb-cell-empty').waitFor();
  await page.locator(`tr[data-row-id="${inverseSourceRow}"]`).getByRole('button', { name: updatedPropertyName, exact: true }).click();
  const [savedReplacement] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${inverseSourceApi}/mutate` &&
      entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update'),
    page.getByRole('dialog', { name: updatedPropertyName, exact: true }).getByRole('option', { name: '새로 연결할 대상', exact: true }).click(),
  ]);
  assert.ok(savedReplacement.ok(), await savedReplacement.text());
  const restoredInverse = await request<{ page: Page }>(`/api/trash/${trashedInverse.trashId}/restore`, 'POST');
  assert.equal(restoredInverse.page.id, trashedInversePage);
  const movedInverse = await request<DbData>(inverseTargetApi);
  assert.equal(movedInverse.rows.find(({ id }) => id === oldInverseTargetRow)?.pageId, trashedInversePage);
  assert.deepEqual(movedInverse.rows.find(({ id }) => id === oldInverseTargetRow)?.cells[reciprocalId] ?? [], []);
  assert.deepEqual(movedInverse.rows.find(({ id }) => id === newInverseTargetRow)?.cells[reciprocalId], [inverseSourceRow]);
  await page.reload();
  await replacementCell.getByText('새로 연결할 대상', { exact: true }).waitFor();
  assert.equal(await replacementCell.getByText('처음 연결한 대상', { exact: true }).count(), 0);
  console.log('Verified restoring a replaced one-page relation target leaves the old backlink empty and the new link visible.');

  await openInverseEditor(updatedPropertyName);
  await inverseSwitch.and(page.locator('button:enabled')).waitFor();
  await inverseSwitch.click();
  await saveInverseEditor(null);
  assert.equal((await readInverseRelation())?.relation?.inversePropertyId, undefined);
  const disconnected = await request<DbData>(inverseTargetApi);
  assert.deepEqual(disconnected.schema.properties.find(({ id }) => id === reciprocalId)?.relation, { databaseId: inverseSource.id });
  assert.deepEqual(disconnected.rows.find(({ id }) => id === newInverseTargetRow)?.cells[reciprocalId], [inverseSourceRow]);
  assert.deepEqual((await request<DbData>(inverseSourceApi)).rows.find(({ id }) => id === inverseSourceRow)?.cells[inversePropertyId], [newInverseTargetRow]);
  console.log('Verified enabling, renaming, updating and removing a reciprocal relation in native and linked tables.');

  stage = 'adding two-way relations together and preserving an unsaved draft if the target locks';
  const newInverseSourceName = '두 속성을 동시에 만드는 관계형';
  const newInverseTargetName = '새 관계형의 반대쪽 속성';
  await page.goto(`${origin}/${inverseSource.id}`);
  await page.locator('.qdb-table').getByRole('button', { name: '속성 추가', exact: true }).click();
  await page.locator('.qdb-property-type-picker:popover-open').getByRole('button', { name: '관계형', exact: true }).click();
  const newInverseEditor = page.getByRole('dialog', { name: '속성 추가', exact: true }).and(page.locator('.qdb-property-dialog'));
  await newInverseEditor.getByRole('textbox', { name: '속성 이름', exact: true }).fill(newInverseSourceName);
  await newInverseEditor.getByRole('combobox', { name: '연결할 데이터베이스', exact: true }).selectOption(inverseTarget.id);
  const newInverseSwitch = newInverseEditor.getByRole('switch', { name: '관련된 속성 추가하기', exact: true });
  await newInverseSwitch.and(page.locator('button:enabled')).waitFor();
  assert.equal(await newInverseSwitch.getAttribute('aria-checked'), 'false');
  await newInverseSwitch.click();
  const newInverseInput = newInverseEditor.getByRole('textbox', { name: '관계형 속성 이름', exact: true });
  assert.equal(await newInverseInput.inputValue(), '');
  assert.equal(await newInverseInput.getAttribute('placeholder'), `${inverseSource.title}에 다시 관계됨`);
  await newInverseInput.fill(newInverseTargetName);

  const saveNewInverse = async () => {
    const [saved] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${inverseSourceApi}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.add'),
      newInverseEditor.getByRole('button', { name: '관계형 추가', exact: true }).click(),
    ]);
    assert.equal(saved.request().postDataJSON().inverseName, newInverseTargetName);
    return saved;
  };
  const setInverseTargetLock = (locked: boolean) => request(`${inverseTargetApi}/mutate`, 'POST', {
    type: 'database.lock', scope: 'everyone', locked,
  } satisfies DbMutation);
  await setInverseTargetLock(true);
  const rejectedPair = await saveNewInverse();
  assert.equal(rejectedPair.ok(), false);
  await newInverseEditor.getByRole('alert').waitFor();
  assert.equal(await newInverseInput.inputValue(), newInverseTargetName);
  assert.equal((await request<DbData>(inverseSourceApi)).schema.properties.some(({ name }) => name === newInverseSourceName), false);
  assert.equal((await request<DbData>(inverseTargetApi)).schema.properties.some(({ name }) => name === newInverseTargetName), false);
  await setInverseTargetLock(false);
  const newPair = await saveNewInverse();
  assert.ok(newPair.ok(), await newPair.text());
  await newInverseEditor.waitFor({ state: 'hidden' });
  const newForward = (await request<DbData>(inverseSourceApi)).schema.properties.find(({ name }) => name === newInverseSourceName);
  const newBackward = (await request<DbData>(inverseTargetApi)).schema.properties.find(({ name }) => name === newInverseTargetName);
  assert.ok(newForward && newBackward);
  assert.equal(newForward.relation?.inversePropertyId, newBackward.id);
  assert.equal(newBackward.relation?.inversePropertyId, newForward.id);
  console.log('Verified both relation properties save together and a rejected target leaves the editor draft intact.');

  stage = 'adding a two-way relation at a specific linked column position';
  const anchoredSourceName = '연결 보기의 지정 위치에 추가할 속성';
  const anchoredTargetName = '연결 보기에서 추가한 반대 속성';
  const originalNativeOrder = (await request<DbData>(inverseSourceApi)).views.find(({ type }) => type === 'table')?.propertyOrder;
  assert.ok(originalNativeOrder);
  await page.goto(`${origin}/${linkHost.id}?view=${inverseLinkedView}`);
  await page.getByRole('button', { name: `${updatedPropertyName} 속성 편집`, exact: true }).click();
  await page.locator('.qdb-column-menu:popover-open').getByRole('button', { name: '오른쪽에 삽입', exact: true }).click();
  await page.locator('.qdb-property-type-picker:popover-open').getByRole('button', { name: '관계형', exact: true }).click();
  await newInverseEditor.getByRole('textbox', { name: '속성 이름', exact: true }).fill(anchoredSourceName);
  await newInverseEditor.getByRole('combobox', { name: '연결할 데이터베이스', exact: true }).selectOption(inverseTarget.id);
  await newInverseSwitch.click();
  await newInverseInput.fill(anchoredTargetName);
  const inverseLinkedApi = `/api/database/linked/${inverseLinkedView}`;
  const [anchoredSave] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${inverseLinkedApi}/properties` && entry.request().method() === 'POST'),
    newInverseEditor.getByRole('button', { name: '관계형 추가', exact: true }).click(),
  ]);
  assert.ok(anchoredSave.ok(), await anchoredSave.text());
  const anchoredBody = anchoredSave.request().postDataJSON();
  assert.equal(anchoredBody.operation.anchorId, inversePropertyId);
  assert.equal(anchoredBody.operation.side, 'right');
  assert.equal(anchoredBody.operation.inverseName, anchoredTargetName);
  const { propertyId: anchoredId } = await anchoredSave.json() as { propertyId: string };
  await newInverseEditor.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: `${anchoredSourceName} 속성 편집`, exact: true }).waitFor();
  const sourceAfterAnchored = await request<DbData>(inverseSourceApi);
  const anchoredCounterpart = sourceAfterAnchored.schema.properties.find(({ id }) => id === anchoredId)?.relation?.inversePropertyId;
  assert.ok(anchoredCounterpart);
  assert.equal((await request<DbData>(inverseTargetApi)).schema.properties.find(({ id }) => id === anchoredCounterpart)?.name, anchoredTargetName);
  const linkedOrder = (await request<{ data: DbData }>(inverseLinkedApi)).data.views[0].propertyOrder;
  assert.equal(linkedOrder[linkedOrder.indexOf(inversePropertyId) + 1], anchoredId);
  assert.deepEqual(sourceAfterAnchored.views.find(({ type }) => type === 'table')?.propertyOrder, [...originalNativeOrder, anchoredId]);
  console.log('Verified an atomically created reciprocal relation retains its linked column placement and independent source order.');

  stage = 'deleting two-way properties only after both databases authorize the change';
  const pairedRecoverySource = await makePage('양방향 속성 복구 원본', { type: 'database' });
  const pairedRecoveryAuthorId = 'paired-recovery-author';
  database.sqlite.prepare('INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,?,1,1,1)')
    .run(pairedRecoveryAuthorId, pairedRecoveryAuthorId, '복구 검증 대상 소유자', `${pairedRecoveryAuthorId}@example.test`);
  database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
    .run(workspace.id, pairedRecoveryAuthorId);
  const pairedRecoveryAuthor = await signIn(pairedRecoveryAuthorId);
  const pairedRecoveryTarget = await makePage('양방향 속성 복구 대상', { type: 'database' }, pairedRecoveryAuthor);
  const pairedSourceApi = `/api/database/${pairedRecoverySource.id}`;
  const pairedTargetApi = `/api/database/${pairedRecoveryTarget.id}`;
  await request(`${pageApi(pairedRecoveryTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'edit' }, pairedRecoveryAuthor);
  const peerPermission = (permission: 'view' | 'edit') => request(`${pageApi(pairedRecoveryTarget.id)}/sharing/people/owner`,
    'PUT', { permission }, pairedRecoveryAuthor);
  const mutatePair = (api: string, action: DbMutation) => request<DbData>(`${api}/mutate`, 'POST', action);
  const readPropertyArchive = async (api: string) => (await request<{ properties: DbDeletedProperty[] }>(`${api}/deleted-properties`)).properties;
  const pairForward = { id: 'archive-pair-forward', name: '삭제할 양방향 속성', type: 'relation',
    relation: { databaseId: pairedRecoveryTarget.id } } as const;
  const pairReverseName = '함께 복구할 반대쪽 속성';
  const pairSourceRow = 'archive-pair-source-row';
  const pairTargetRow = 'archive-pair-target-row';
  const pairExtraTargetRow = 'archive-pair-extra-target-row';
  const pairedNoteId = 'archive-pair-unrelated-note';
  const initializedPair = await mutatePair(pairedSourceApi, { type: 'property.add', property: pairForward, inverseName: pairReverseName });
  const pairReverseId = initializedPair.schema.properties.find(({ id }) => id === pairForward.id)?.relation?.inversePropertyId;
  assert.ok(pairReverseId);
  await mutatePair(pairedSourceApi, { type: 'property.add', property: { id: pairedNoteId, name: '복구와 독립된 메모', type: 'text' } });
  await mutatePair(pairedTargetApi, { type: 'row.add', row: { id: pairTargetRow,
    cells: { title: '반대쪽 원본 행' }, createdAt: now, updatedAt: now } });
  await mutatePair(pairedTargetApi, { type: 'row.add', row: { id: pairExtraTargetRow,
    cells: { title: '반대쪽 복구 전에 연결할 행' }, createdAt: now, updatedAt: now } });
  await mutatePair(pairedSourceApi, { type: 'row.add', row: { id: pairSourceRow,
    cells: { title: '양방향 원본 행', [pairForward.id]: [pairTargetRow], [pairedNoteId]: '처음 쓴 메모' }, createdAt: now, updatedAt: now } });

  const openPairColumnMenu = async (name: string) => {
    await page.getByRole('button', { name: `${name} 속성 편집`, exact: true }).click();
    return page.locator('.qdb-column-menu:popover-open');
  };
  const pairDeleteResponse = (api: string) => page.waitForResponse((entry) => new URL(entry.url()).pathname === `${api}/mutate` &&
    entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'property.delete');
  const pairColumn = page.locator(`.qdb-table td[data-property-id="${pairForward.id}"]`);
  const pairDeleteDialog = page.getByRole('dialog', { name: '속성 삭제', exact: true });
  const pairDeleteConfirm = pairDeleteDialog.getByRole('button', { name: '삭제', exact: true });
  await peerPermission('view');
  await page.goto(`${origin}/${pairedRecoverySource.id}`);
  await (await openPairColumnMenu(pairForward.name)).getByRole('button', { name: '속성 삭제', exact: true }).click();
  await pairDeleteDialog.getByText('이 속성과 양방향으로 연결된 속성을 함께 삭제합니다. 삭제한 속성에서 각각 복원할 수 있습니다.', { exact: true }).waitFor();
  const [blockedPairDelete] = await Promise.all([pairDeleteResponse(pairedSourceApi), pairDeleteConfirm.click()]);
  assert.equal(blockedPairDelete.status(), 403);
  await pairDeleteDialog.getByRole('alert').waitFor();
  assert.equal(await pairColumn.count(), 1);
  assert.deepEqual(await readPropertyArchive(pairedSourceApi), []);
  assert.equal((await request<DbData>(pairedTargetApi)).schema.properties.some(({ id }) => id === pairReverseId), true);

  await peerPermission('edit');
  let releasePairedDelete!: () => void;
  const confirmPairedDelete = new Promise<void>((resolve) => { releasePairedDelete = resolve; });
  await page.route(`**${pairedSourceApi}/mutate`, async (route) => {
    await confirmPairedDelete;
    await route.continue();
  }, { times: 1 });
  const pairedDelete = pairDeleteResponse(pairedSourceApi);
  try {
    await pairDeleteConfirm.click();
    assert.equal(await pairColumn.count(), 1);
  } finally {
    releasePairedDelete();
  }
  const removedPair = await pairedDelete;
  assert.ok(removedPair.ok(), await removedPair.text());
  await pairDeleteDialog.waitFor({ state: 'hidden' });
  await pairColumn.waitFor({ state: 'hidden' });
  const [forwardArchive] = await readPropertyArchive(pairedSourceApi);
  const [reverseArchive] = await readPropertyArchive(pairedTargetApi);
  assert.equal(forwardArchive.id, pairForward.id);
  assert.equal(reverseArchive.id, pairReverseId);
  assert.notEqual(forwardArchive.deletionId, reverseArchive.deletionId);
  assert.equal((await request<DbData>(pairedTargetApi)).schema.properties.some(({ id }) => id === pairReverseId), false);

  stage = 'restoring only the selected property from the linked database property manager';
  await mutatePair(pairedSourceApi, { type: 'row.update', id: pairSourceRow, cells: { [pairedNoteId]: '삭제 중에 바꾼 메모' } });
  const pairedRecoveryLink = crypto.randomUUID();
  await request(`/api/database/${linkHost.id}/linked-sources`, 'POST', { id: pairedRecoveryLink, sourceId: pairedRecoverySource.id });
  await page.goto(`${origin}/${linkHost.id}?view=${pairedRecoveryLink}`);
  const pairedSettings = page.getByRole('dialog', { name: '보기 설정', exact: true });
  const openPairArchive = async () => {
    await page.getByRole('button', { name: '보기 설정', exact: true }).click();
    await pairedSettings.getByRole('button', { name: '속성 편집', exact: true }).click();
    await pairedSettings.locator('[data-deleted-properties-toggle]').click();
  };
  const pairedArchiveRow = (id: string) => pairedSettings.locator(`[data-deleted-property-id="${id}"]`);
  const restoreArchivedProperty = async (api: string, property: DbDeletedProperty) => {
    const [restored] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${api}/deleted-properties/${property.deletionId}/restore` &&
        entry.request().method() === 'POST'),
      pairedArchiveRow(property.id).locator('[data-restore-deleted-property]').click(),
    ]);
    return restored;
  };
  await openPairArchive();
  await peerPermission('view');
  const restoredProperty = await restoreArchivedProperty(pairedSourceApi, forwardArchive);
  assert.ok(restoredProperty.ok(), await restoredProperty.text());
  const restoreEditor = page.getByRole('dialog', { name: '속성 편집', exact: true });
  await restoreEditor.getByRole('textbox', { name: '이름', exact: true }).waitFor();
  assert.equal(await restoreEditor.getByRole('textbox', { name: '이름', exact: true }).inputValue(), pairForward.name);
  const restoredPairSwitch = restoreEditor.getByRole('switch', { name: '양방향 관계형', exact: true });
  await restoreEditor.getByText('반대쪽 속성이 복원되면 양방향 연결이 다시 동기화됩니다.', { exact: true }).waitFor();
  assert.equal(await restoredPairSwitch.getAttribute('aria-checked'), 'true');
  assert.equal(await restoredPairSwitch.isDisabled(), true);
  await restoreEditor.getByRole('button', { name: '취소', exact: true }).click();
  await pairedArchiveRow(pairForward.id).waitFor({ state: 'hidden' });
  await pairedSettings.locator('header').getByRole('button', { name: '닫기', exact: true }).click();
  await pairColumn.getByText('반대쪽 원본 행', { exact: true }).waitFor();
  const restoredForward = await request<DbData>(pairedSourceApi);
  assert.equal(restoredForward.schema.properties.find(({ id }) => id === pairForward.id)?.relation?.inversePropertyId, pairReverseId);
  assert.deepEqual(restoredForward.rows.find(({ id }) => id === pairSourceRow)?.cells[pairForward.id], [pairTargetRow]);
  assert.equal(restoredForward.rows.find(({ id }) => id === pairSourceRow)?.cells[pairedNoteId], '삭제 중에 바꾼 메모');
  assert.deepEqual(await readPropertyArchive(pairedSourceApi), []);
  assert.equal((await request<DbData>(pairedTargetApi)).schema.properties.some(({ id }) => id === pairReverseId), false);

  await pairColumn.getByRole('button', { name: pairForward.name, exact: true }).click();
  const [pendingInverseEdit] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${pairedSourceApi}/mutate` &&
      entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update'),
    page.getByRole('dialog', { name: pairForward.name, exact: true })
      .getByRole('option', { name: '반대쪽 복구 전에 연결할 행', exact: true }).click(),
  ]);
  assert.ok(pendingInverseEdit.ok(), await pendingInverseEdit.text());
  assert.deepEqual((await request<DbData>(pairedSourceApi)).rows.find(({ id }) => id === pairSourceRow)?.cells[pairForward.id],
    [pairTargetRow, pairExtraTargetRow]);
  await peerPermission('edit');
  assert.deepEqual(await readPropertyArchive(pairedTargetApi), [reverseArchive]);
  await pairedRecoveryAuthor.close();

  stage = 'recovering a self-relation from either separately listed property';
  const selfArchiveDatabase = await makePage('같은 표 안에서 복구할 양방향 관계', { type: 'database' });
  const selfArchiveApi = `/api/database/${selfArchiveDatabase.id}`;
  const forwardSelf = { id: 'archive-self-forward', name: '같은 표의 원본 관계', type: 'relation',
    relation: { databaseId: selfArchiveDatabase.id } } as const;
  const selfPair = await mutatePair(selfArchiveApi, { type: 'property.add', property: forwardSelf, inverseName: '같은 표의 반대 관계' });
  const reverseSelfId = selfPair.schema.properties.find(({ id }) => id === forwardSelf.id)?.relation?.inversePropertyId;
  assert.ok(reverseSelfId);
  const selfArchiveSourceRow = 'archive-self-source-row';
  const selfArchiveTargetRow = 'archive-self-target-row';
  for (const [id, title] of [[selfArchiveSourceRow, '복구 후 링크를 만들 행'], [selfArchiveTargetRow, '복구 후 연결할 행']]) {
    await mutatePair(selfArchiveApi, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  }
  await page.goto(`${origin}/${selfArchiveDatabase.id}`);
  await (await openPairColumnMenu(forwardSelf.name)).getByRole('button', { name: '속성 편집', exact: true }).click();
  await restoreEditor.getByRole('button', { name: '속성 삭제', exact: true }).click();
  const inlinePairConfirmation = restoreEditor.locator('.qdb-property-delete-confirm');
  await inlinePairConfirmation.getByText('이 속성과 양방향으로 연결된 속성을 함께 삭제합니다. 삭제한 속성에서 각각 복원할 수 있습니다.', { exact: true }).waitFor();
  const [selfDeletion] = await Promise.all([
    pairDeleteResponse(selfArchiveApi), inlinePairConfirmation.getByRole('button', { name: '삭제', exact: true }).click(),
  ]);
  assert.ok(selfDeletion.ok(), await selfDeletion.text());
  await restoreEditor.waitFor({ state: 'hidden' });
  const archivedSelf = await readPropertyArchive(selfArchiveApi);
  assert.deepEqual(new Set(archivedSelf.map(({ id }) => id)), new Set([forwardSelf.id, reverseSelfId]));
  const restoreReverseSelf = archivedSelf.find(({ id }) => id === reverseSelfId);
  const restoreForwardSelf = archivedSelf.find(({ id }) => id === forwardSelf.id);
  assert.ok(restoreReverseSelf && restoreForwardSelf);
  await openPairArchive();
  await pairedArchiveRow(forwardSelf.id).waitFor();
  const restoredSelf = await restoreArchivedProperty(selfArchiveApi, restoreReverseSelf);
  assert.ok(restoredSelf.ok(), await restoredSelf.text());
  await restoreEditor.getByText('반대쪽 속성이 복원되면 양방향 연결이 다시 동기화됩니다.', { exact: true }).waitFor();
  await restoreEditor.getByRole('button', { name: '취소', exact: true }).click();
  await pairedArchiveRow(reverseSelfId).waitFor({ state: 'hidden' });
  await pairedArchiveRow(forwardSelf.id).waitFor();
  assert.deepEqual(await readPropertyArchive(selfArchiveApi), [restoreForwardSelf]);
  assert.equal((await request<DbData>(selfArchiveApi)).schema.properties.some(({ id }) => id === forwardSelf.id), false);
  const completedSelf = await restoreArchivedProperty(selfArchiveApi, restoreForwardSelf);
  assert.ok(completedSelf.ok(), await completedSelf.text());
  await restoredPairSwitch.and(page.locator('button:enabled')).waitFor();
  await restoreEditor.getByRole('button', { name: '취소', exact: true }).click();
  await pairedArchiveRow(forwardSelf.id).waitFor({ state: 'hidden' });
  await pairedSettings.locator('header').getByRole('button', { name: '닫기', exact: true }).click();
  await page.locator(`tr[data-row-id="${selfArchiveSourceRow}"]`).getByRole('button', { name: forwardSelf.name, exact: true }).click();
  const [newSelfLink] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${selfArchiveApi}/mutate` &&
      entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.update'),
    page.getByRole('dialog', { name: forwardSelf.name, exact: true }).getByRole('option', { name: '복구 후 연결할 행', exact: true }).click(),
  ]);
  assert.ok(newSelfLink.ok(), await newSelfLink.text());
  const selfAfterRecovery = await request<DbData>(selfArchiveApi);
  assert.equal(selfAfterRecovery.schema.properties.find(({ id }) => id === forwardSelf.id)?.relation?.inversePropertyId, reverseSelfId);
  assert.equal(selfAfterRecovery.schema.properties.find(({ id }) => id === reverseSelfId)?.relation?.inversePropertyId, forwardSelf.id);
  assert.deepEqual(selfAfterRecovery.rows.find(({ id }) => id === selfArchiveTargetRow)?.cells[reverseSelfId], [selfArchiveSourceRow]);
  assert.deepEqual(await readPropertyArchive(selfArchiveApi), []);
  console.log('Verified paired deletion, individual source and self-relation restoration, and synchronous links after restoring both properties.');

  stage = 'purging a dormant inverse updates the visible retained property without a reload';
  await mutatePair(selfArchiveApi, { type: 'property.delete', id: forwardSelf.id });
  const purgeCandidates = await readPropertyArchive(selfArchiveApi);
  const purgeReverse = purgeCandidates.find(({ id }) => id === reverseSelfId);
  const restoreBeforePurge = purgeCandidates.find(({ id }) => id === forwardSelf.id);
  assert.ok(purgeReverse && restoreBeforePurge);
  await page.goto(`${origin}/${selfArchiveDatabase.id}`);
  await openPairArchive();
  const halfRestored = await restoreArchivedProperty(selfArchiveApi, restoreBeforePurge);
  assert.ok(halfRestored.ok(), await halfRestored.text());
  await restoreEditor.getByText('반대쪽 속성이 복원되면 양방향 연결이 다시 동기화됩니다.', { exact: true }).waitFor();
  await restoreEditor.getByRole('button', { name: '취소', exact: true }).click();
  await pairedArchiveRow(reverseSelfId).locator('[data-purge-deleted-property]').click();
  const purgeConfirmation = page.getByRole('dialog', { name: '이 속성을 삭제하시겠습니까?', exact: true });
  const [purgedInverse] = await Promise.all([
    page.waitForResponse((entry) => new URL(entry.url()).pathname === `${selfArchiveApi}/deleted-properties/${purgeReverse.deletionId}` &&
      entry.request().method() === 'DELETE'),
    purgeConfirmation.getByRole('button', { name: '영구 삭제', exact: true }).click(),
  ]);
  assert.ok(purgedInverse.ok(), await purgedInverse.text());
  await pairedArchiveRow(reverseSelfId).waitFor({ state: 'hidden' });
  await pairedSettings.locator('.qdb-schema-properties').getByRole('button', { name: /^같은 표의 원본 관계/ }).click();
  await restoredPairSwitch.and(page.locator('button:enabled')).waitFor();
  assert.equal(await restoredPairSwitch.getAttribute('aria-checked'), 'false');
  assert.deepEqual((await request<DbData>(selfArchiveApi)).rows.find(({ id }) => id === selfArchiveSourceRow)?.cells[forwardSelf.id],
    [selfArchiveTargetRow]);
  console.log('Verified confirmed permanent removal of the fixture inverse refreshes the retained relation as one-way.');

  assert.deepEqual(runtimeErrors, []);

  console.log('Verified database destinations from Library and page actions, canonical row identity, saved document bodies and nested pages.');
} catch (error) {
  console.error('Library database move browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  const page = browser.contexts().flatMap((context) => context.pages()).at(-1);
  if (page) {
    console.error('Page:', page.url(), await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({ path: join(screenshots, 'library-database-move-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
