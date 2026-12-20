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
import type { DbData, DbMutation, DbProperty } from '../../worker/src/lib/database-types';
import type { DatabaseRowMovePropertyLoss, DatabaseRowMoveRequest, DatabaseRowMoveResult, DatabaseRowMoveUndoResult } from '../../worker/src/lib/database-row-move-types';
import type { LibraryMoveDestination } from '../../worker/src/lib/library-move-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-database-row-move-browser-'));
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','항목 이동 소유자','owner@example.test',1,1,1),
  ('member','member','항목 이동 조회자','member@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '데이터베이스 항목 이동 검증');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
  .run(workspace.id, 'member');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'database-row-move-browser-fixture-secret', PUBLIC_ORIGIN: origin,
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
  const signIn = async (id: string) => {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0];
    const separator = pair.indexOf('=');
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const [owner, member] = await Promise.all([signIn('owner'), signIn('member')]);
  const request = async <T>(path: string, method = 'GET', data?: unknown, context = owner) => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspace.id }, ...(data === undefined ? {} : { data }),
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context);
  const pageApi = (id: string) => `/api/pages/${id}`;
  const databaseApi = (page: Page) => `/api/database/${page.id}`;
  const readDb = (page: Page) => request<DbData>(databaseApi(page));
  const mutate = (page: Page, operation: DbMutation) => request<DbData>(`${databaseApi(page)}/mutate`, 'POST', operation);
  const body = (text: string) => JSON.stringify([{
    id: 'database-row-move-heading', type: 'heading', props: { level: 2 }, children: [],
    content: [{ type: 'text', text: '항목에서 유지되는 구조', styles: {} }],
  }, {
    id: 'database-row-move-body', type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text, styles: { bold: true } }],
  }]);
  const saveBody = (id: string, text: string) => request(`${pageApi(id)}/content`, 'PUT', { content: body(text) });
  const readBody = async (id: string, text: string) => {
    const entry = await request<ContentPage>(pageApi(id));
    assert.equal(entry.id, id);
    assert.deepEqual(parseContent(entry.content), parseContent(body(text)));
    return entry;
  };

  const source = await makePage('원본 항목 데이터베이스', { type: 'database' });
  const target = await makePage('도착 항목 데이터베이스', { type: 'database' });
  const folder = await makePage('일반 문서의 상위 페이지');
  const readOnlyTarget = await makePage('조회 전용 대상 데이터베이스', { type: 'database' }, member);
  await request(`${pageApi(readOnlyTarget.id)}/sharing/people`, 'POST', { email: 'owner@example.test', permission: 'view' }, member);
  assert.equal((await request<ContentPage>(pageApi(readOnlyTarget.id))).permission, 'view');
  await mutate(source, { type: 'property.add', property: { id: 'source-points', name: '예상 점수', type: 'number' } });
  await mutate(target, { type: 'property.add', property: { id: 'target-points', name: '예상 점수', type: 'number' } });
  await mutate(source, { type: 'property.add', property: { id: 'source-state', name: '업무 단계', type: 'select', options: [
    { id: 'source-in-progress', name: '진행 중', color: 'blue' },
  ] } });
  await mutate(target, { type: 'property.add', property: { id: 'target-state', name: '업무 단계', type: 'select', options: [
    { id: 'target-in-progress', name: '진행 중', color: 'blue' },
  ] } });
  await mutate(target, { type: 'property.add', property: { id: 'target-notes', name: '대상 전용 메모', type: 'text' } });

  const itemTitle = '주소를 간직한 원래 항목';
  const itemBody = '데이터베이스와 일반 문서를 오가도 보존되는 본문';
  const childBody = '원래 항목 아래에 그대로 남는 하위 페이지 내용';
  const sourceRowId = 'canonical-move-source';
  const now = new Date().toISOString();
  await mutate(source, { type: 'row.add', row: { id: sourceRowId,
    cells: { title: itemTitle, 'source-points': 37, 'source-state': 'source-in-progress' }, createdAt: now, updatedAt: now } });
  await mutate(source, { type: 'row.add', row: { id: 'unselected-source', cells: { title: '원본에 남을 행' }, createdAt: now, updatedAt: now } });
  await mutate(target, { type: 'row.add', row: { id: sourceRowId, cells: { title: '대상에 원래 있던 행', 'target-points': 5 },
    createdAt: now, updatedAt: now } });
  const { pageId } = await request<{ pageId: string }>(`${databaseApi(source)}/row/${sourceRowId}/page`);
  await saveBody(pageId, itemBody);
  const child = await makePage('항목에 딸린 일반 문서', { parentId: pageId });
  await saveBody(child.id, childBody);
  const original = await readBody(pageId, itemBody);
  const sourceBefore = await readDb(source);
  const targetBefore = await readDb(target);

  const page = await owner.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  const search = page.locator('[data-library-move-search]');
  const confirm = page.locator('button[data-library-bulk-confirm]:visible');
  const undoButton = page.locator('[data-database-row-moved] button[data-database-row-move-undo]');
  const row = (id: string, browserPage = page) => browserPage.locator(`.qdb-table tr[data-row-id="${id}"]`);
  const screenshot = (name: string, browserPage = page) => browserPage.screenshot({ path: join(screenshots, `database-row-move-${name}.png`), fullPage: true });
  const openMove = async (menu: Locator) => {
    await menu.locator('[data-page-action-menu-trigger]').click();
    await menu.locator('[data-page-action="move"]:visible').click();
    await search.waitFor();
  };
  const applyMove = async (database: Page, rowIds: string[], destination: LibraryMoveDestination, confirmation?: string) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${databaseApi(database)}/rows/move` && entry.request().method() === 'POST'),
      confirm.click(),
    ]);
    const sent = response.request().postDataJSON() as DatabaseRowMoveRequest;
    assert.equal(sent.rowIds.length, rowIds.length);
    assert.deepEqual(new Set(sent.rowIds), new Set(rowIds));
    assert.deepEqual(sent.destination, destination);
    assert.equal(sent.confirmation, confirmation);
    return response;
  };
  const undoMove = async (database: Page, receipt: DatabaseRowMoveResult) => {
    const { undoId } = receipt;
    assert.ok(undoId, 'Successful reversible moves must return an Undo receipt');
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${databaseApi(database)}/rows/move/undo` && entry.request().method() === 'POST'),
      undoButton.click(),
    ]);
    assert.deepEqual(response.request().postDataJSON(), { undoId });
    assert.ok(response.ok(), await response.text());
    const result = await response.json() as DatabaseRowMoveUndoResult;
    const { restoredIds } = result;
    assert.deepEqual(new Set(restoredIds), new Set(receipt.rows.map(({ sourceRowId }) => sourceRowId)));
    assert.equal(restoredIds.length, receipt.rows.length);
    await page.locator('[data-database-row-moved]').waitFor({ state: 'hidden' });
    await page.locator('.qdb-row-move-announcement[aria-live="polite"]')
      .filter({ hasText: `항목 ${restoredIds.length}개를 원래 데이터베이스로 돌려놓았습니다.` }).waitFor({ state: 'attached' });
    return result;
  };

  stage = 'existing database row moves from its side peek into a second database';
  await page.goto(`${origin}/${source.id}`);
  await row(sourceRowId).locator('.qdb-open-row').click();
  const peek = page.locator('.qdb-row-detail');
  await peek.getByText(itemBody, { exact: true }).waitFor();
  await openMove(peek.locator('.qdb-row-header'));
  await search.fill(readOnlyTarget.title);
  assert.equal(await page.locator(`[data-library-move-database="${readOnlyTarget.id}"]`).count(), 0);
  await search.fill(target.title);
  await page.locator(`[data-library-move-database="${target.id}"]`).click();
  await screenshot('database-picker');
  const moved = await applyMove(source, [sourceRowId], { kind: 'database', databaseId: target.id });
  assert.ok(moved.ok(), await moved.text());
  const into = await moved.json() as DatabaseRowMoveResult;
  assert.deepEqual(into.movedIds, [pageId]);
  assert.equal(into.rows.length, 1);
  const targetRowId = into.rows[0].rowId;
  assert.ok(targetRowId);
  assert.deepEqual(into.rows[0], { sourceRowId, pageId, rowId: targetRowId });
  assert.notEqual(targetRowId, sourceRowId);
  await confirm.waitFor({ state: 'hidden' });

  const sourceAfter = await readDb(source);
  const targetAfter = await readDb(target);
  assert.deepEqual(sourceAfter.rows, sourceBefore.rows.filter(({ id }) => id !== sourceRowId));
  assert.deepEqual(targetAfter.rows.filter(({ id }) => id !== targetRowId), targetBefore.rows);
  assert.deepEqual(targetAfter.schema, targetBefore.schema);
  assert.deepEqual(targetAfter.views, targetBefore.views);
  const targetRow = targetAfter.rows.find(({ id }) => id === targetRowId);
  assert.ok(targetRow);
  assert.equal(targetRow.pageId, pageId);
  assert.deepEqual(targetRow.cells, { title: itemTitle, 'target-points': 37, 'target-state': 'target-in-progress' });
  assert.equal((await request<{ pageId: string }>(`${databaseApi(target)}/row/${encodeURIComponent(targetRowId)}/page`)).pageId, pageId);
  const afterDatabaseMove = await readBody(pageId, itemBody);
  assert.equal(afterDatabaseMove.parentId, target.id);
  assert.equal(afterDatabaseMove.title, original.title);
  assert.equal(afterDatabaseMove.createdAt, original.createdAt);
  assert.equal((await readBody(child.id, childBody)).parentId, pageId);

  stage = 'original full-page URL now displays the destination database properties';
  await page.waitForURL(`${origin}/${pageId}`);
  await peek.waitFor({ state: 'hidden' });
  const document = page.locator('.document-page');
  await document.getByText(itemBody, { exact: true }).waitFor();
  await document.locator('.qdb-row-property[data-property-id="target-points"]').getByText('37', { exact: true }).waitFor();
  await document.locator('.qdb-row-property[data-property-id="target-state"]').getByText('진행 중', { exact: true }).waitFor();
  assert.equal(await document.locator('.qdb-row-property[data-property-id="source-points"]').count(), 0);
  assert.equal(new URL(page.url()).pathname, `/${pageId}`);
  await screenshot('canonical-item');

  stage = 'move to an ordinary page prompts before losing populated database properties';
  await openMove(page.locator('.document-page-menu'));
  await search.fill(folder.title);
  await page.locator(`[data-library-move-page="${folder.id}"]`).click();
  const destination = { kind: 'page', pageId: folder.id } as const;
  const uncertain = await applyMove(target, [targetRowId], destination);
  assert.equal(uncertain.status(), 409, await uncertain.text());
  const warning = await uncertain.json() as DatabaseRowMovePropertyLoss;
  assert.equal(warning.code, 'propertyLoss');
  assert.deepEqual(new Set(warning.properties), new Set(['예상 점수', '업무 단계']));
  assert.ok(typeof warning.confirmation === 'string' && warning.confirmation.length > 0);
  assert.deepEqual((await readDb(target)).rows, targetAfter.rows);
  assert.equal((await readBody(pageId, itemBody)).parentId, target.id);
  const confirmationNotice = page.locator('[data-row-move-confirmation]');
  await confirmationNotice.waitFor();
  assert.match(await confirmationNotice.innerText(), /예상 점수/);
  assert.match(await confirmationNotice.innerText(), /업무 단계/);
  await screenshot('property-loss');

  const detached = await applyMove(target, [targetRowId], destination, warning.confirmation);
  assert.ok(detached.ok(), await detached.text());
  const out = await detached.json() as DatabaseRowMoveResult;
  assert.deepEqual(out.movedIds, [pageId]);
  assert.deepEqual(out.rows, [{ sourceRowId: targetRowId, pageId }]);
  await confirm.waitFor({ state: 'hidden' });
  await undoButton.focus();
  const final = await readBody(pageId, itemBody);
  assert.equal(final.parentId, folder.id);
  assert.equal(final.title, original.title);
  assert.equal(final.createdAt, original.createdAt);
  assert.equal((await readBody(child.id, childBody)).parentId, pageId);
  assert.deepEqual((await readDb(target)).rows, targetBefore.rows);
  await document.getByText(itemBody, { exact: true }).waitFor();
  await document.locator('.qdb-row-properties').waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).pathname, `/${pageId}`);
  await screenshot('ordinary-page');

  stage = 'Undo on the open ordinary page restores its database properties without changing its address';
  const ordinaryPageUrl = page.url();
  await undoMove(target, out);
  await document.locator('.qdb-row-property[data-property-id="target-points"]').getByText('37', { exact: true }).waitFor();
  await document.locator('.qdb-row-property[data-property-id="target-state"]').getByText('진행 중', { exact: true }).waitFor();
  await document.getByText(itemBody, { exact: true }).waitFor();
  assert.equal(page.url(), ordinaryPageUrl);
  assert.equal((await readBody(pageId, itemBody)).parentId, target.id);
  assert.equal((await readBody(child.id, childBody)).parentId, pageId);
  const undoneOrdinaryRow = (await readDb(target)).rows.find(({ id }) => id === targetRowId);
  assert.equal(undoneOrdinaryRow?.pageId, pageId);
  assert.deepEqual(undoneOrdinaryRow.cells, targetRow.cells);
  await screenshot('ordinary-page-undo');

  await page.goto(`${origin}/${child.id}`);
  await page.locator('.document-page').getByText(childBody, { exact: true }).waitFor();

  stage = 'table selection moves and materializes two unopened rows while keeping the source view open';
  const bulkSource = await makePage('일괄 항목 원본 데이터베이스', { type: 'database' });
  const bulkTarget = await makePage('일괄 항목 대상 데이터베이스', { type: 'database' });
  const bulkRows = [
    { id: 'bulk-first-unopened', title: '일괄 이동할 첫 새 항목' },
    { id: 'bulk-second-unopened', title: '일괄 이동할 둘째 새 항목' },
  ];
  const untouched = { id: 'bulk-untouched', title: '일괄 이동에서 제외한 행' };
  for (const { id, title } of [...bulkRows, untouched]) {
    await mutate(bulkSource, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  }
  const bulkBefore = await readDb(bulkSource);
  assert.ok(bulkBefore.rows.every(({ pageId: canonical }) => !canonical));
  await page.goto(`${origin}/${bulkSource.id}`);
  await row(untouched.id).waitFor();
  const sourceUrl = page.url();
  for (const { id } of bulkRows) {
    await row(id).hover();
    const checkbox = row(id).locator(`button[data-select-table-row="${id}"]`);
    await checkbox.click();
    assert.equal(await checkbox.getAttribute('aria-checked'), 'true');
  }
  await page.locator('button[data-table-bulk-move]').click();
  await search.fill(bulkTarget.title);
  await page.locator(`[data-library-move-database="${bulkTarget.id}"]`).click();
  await screenshot('bulk-picker');
  const bulkResponse = await applyMove(bulkSource, bulkRows.map(({ id }) => id), { kind: 'database', databaseId: bulkTarget.id });
  assert.ok(bulkResponse.ok(), await bulkResponse.text());
  const batch = await bulkResponse.json() as DatabaseRowMoveResult;
  assert.equal(batch.rows.length, bulkRows.length);
  assert.deepEqual(new Set(batch.movedIds), new Set(batch.rows.map(({ pageId: canonical }) => canonical)));
  await confirm.waitFor({ state: 'hidden' });
  for (const { id } of bulkRows) await row(id).waitFor({ state: 'hidden' });
  await row(untouched.id).getByText(untouched.title, { exact: true }).waitFor();
  assert.equal(page.url(), sourceUrl);
  assert.deepEqual((await readDb(bulkSource)).rows, bulkBefore.rows.filter(({ id }) => id === untouched.id));
  const bulkDb = await readDb(bulkTarget);
  assert.equal(bulkDb.rows.length, 2);
  const destinationPage = await owner.newPage();
  destinationPage.setDefaultTimeout(15_000);
  destinationPage.on('pageerror', (error) => runtimeErrors.push(error.message));
  await destinationPage.goto(`${origin}/${bulkTarget.id}`);
  for (const { id, title } of bulkRows) {
    const result = batch.rows.find(({ sourceRowId: movedId }) => movedId === id);
    assert.ok(result?.rowId);
    const canonical = await request<Page>(pageApi(result.pageId));
    assert.equal(canonical.title, title);
    assert.equal(canonical.parentId, bulkTarget.id);
    assert.ok(bulkDb.rows.some(({ id: saved, pageId: page }) => saved === result.rowId && page === canonical.id));
    await destinationPage.locator(`.qdb-table tr[data-row-id="${result.rowId}"]`).getByText(title, { exact: true }).waitFor();
  }
  await destinationPage.close();
  assert.equal(page.url(), sourceUrl);

  stage = 'an open full page adopts a destination schema with a lower numeric revision';
  const reused = batch.rows.find(({ sourceRowId: id }) => id === bulkRows[0].id);
  assert.ok(reused?.rowId);
  const lowerTarget = await makePage('저장 개정이 낮은 대상 데이터베이스', { type: 'database' });
  await mutate(lowerTarget, { type: 'property.add', property: { id: 'lower-marker', name: '새 대상에서만 보이는 속성', type: 'text' } });
  for (const suffix of ['one', 'two', 'three']) {
    await mutate(bulkTarget, { type: 'property.add', property: { id: `old-${suffix}`, name: `기존 데이터베이스 속성 ${suffix}`, type: 'text' } });
  }
  const highRevision = (await readDb(bulkTarget)).revision;
  const reusedUrl = `${origin}/${reused.pageId}`;
  await page.goto(reusedUrl);
  const oldProperty = document.locator('.qdb-row-property[data-property-id="old-one"]');
  const newProperty = document.locator('.qdb-row-property[data-property-id="lower-marker"]');
  await oldProperty.waitFor();
  await openMove(page.locator('.document-page-menu'));
  await search.fill(lowerTarget.title);
  await page.locator(`[data-library-move-database="${lowerTarget.id}"]`).click();
  const lowering = await applyMove(bulkTarget, [reused.rowId], { kind: 'database', databaseId: lowerTarget.id });
  assert.ok(lowering.ok(), await lowering.text());
  await newProperty.waitFor();
  await oldProperty.waitFor({ state: 'hidden' });
  assert.equal(page.url(), reusedUrl);
  const lowerDb = await readDb(lowerTarget);
  assert.ok(lowerDb.revision < highRevision, `${lowerDb.revision} must be below ${highRevision}`);
  assert.equal(lowerDb.rows[0]?.pageId, reused.pageId);
  await screenshot('lower-revision');

  stage = 'row action in a linked view moves the source item and keeps its host document open';
  const linkedHost = await makePage('연결된 보기 호스트 문서');
  const linkedHostBody = '연결된 보기 옆에 유지할 호스트 본문';
  await saveBody(linkedHost.id, linkedHostBody);
  const linkedRowId = 'linked-row-move-source';
  const linkedRowTitle = '연결된 표에서 이동할 항목';
  const linkedRowBody = '연결된 표를 통해 옮겨도 보존되는 항목 본문';
  await mutate(source, { type: 'row.add', row: { id: linkedRowId,
    cells: { title: linkedRowTitle, 'source-points': 11 }, createdAt: now, updatedAt: now } });
  const { pageId: linkedRowPageId } = await request<{ pageId: string }>(`${databaseApi(source)}/row/${linkedRowId}/page`);
  await saveBody(linkedRowPageId, linkedRowBody);
  const linkedSourceBefore = await readDb(source);
  const linkedTargetBefore = await readDb(target);
  const sourceView = linkedSourceBefore.views.find(({ id }) => id === linkedSourceBefore.defaultViewId);
  assert.ok(sourceView);
  const linkId = crypto.randomUUID();
  await request(`${databaseApi(source)}/linked`, 'POST', {
    id: linkId, pageId: linkedHost.id, view: { ...sourceView, id: linkId, name: '이동을 실행할 연결된 보기' },
  });
  const linkedHostBefore = await request<ContentPage>(pageApi(linkedHost.id));
  const linkedHostUrl = `${origin}/${linkedHost.id}`;
  await page.goto(linkedHostUrl);
  const linkedTable = document.locator('.quilt-linked-database .qdb-table');
  const linkedRow = linkedTable.locator(`tr[data-row-id="${linkedRowId}"]`);
  const untouchedLinkedRow = linkedTable.locator('tr[data-row-id="unselected-source"]');
  await linkedRow.getByText(linkedRowTitle, { exact: true }).waitFor();
  await linkedRow.hover();
  await linkedRow.locator('button.qdb-row-actions').click();
  await linkedRow.locator(`[data-row-move-action="${linkedRowId}"]`).click();
  await search.fill(target.title);
  await page.locator(`[data-library-move-database="${target.id}"]`).click();
  await screenshot('linked-view-picker');
  const linkedMove = await applyMove(source, [linkedRowId], { kind: 'database', databaseId: target.id });
  assert.ok(linkedMove.ok(), await linkedMove.text());
  const linkedResult = await linkedMove.json() as DatabaseRowMoveResult;
  assert.deepEqual(linkedResult.movedIds, [linkedRowPageId]);
  assert.deepEqual(linkedResult.rows, [{ sourceRowId: linkedRowId, rowId: linkedRowId, pageId: linkedRowPageId }]);
  await confirm.waitFor({ state: 'hidden' });
  await undoButton.focus();
  await linkedRow.waitFor({ state: 'hidden' });
  await untouchedLinkedRow.getByText('원본에 남을 행', { exact: true }).waitFor();
  await document.getByText(linkedHostBody, { exact: true }).waitFor();
  assert.equal(page.url(), linkedHostUrl);
  assert.deepEqual((await readDb(source)).rows, linkedSourceBefore.rows.filter(({ id }) => id !== linkedRowId));
  const linkedTargetAfter = await readDb(target);
  assert.deepEqual(linkedTargetAfter.rows.filter(({ id }) => id !== linkedRowId), linkedTargetBefore.rows);
  assert.deepEqual(linkedTargetAfter.rows.find(({ id }) => id === linkedRowId)?.cells, {
    title: linkedRowTitle, 'target-points': 11,
  });
  assert.equal((await readBody(linkedRowPageId, linkedRowBody)).parentId, target.id);
  assert.deepEqual(parseContent((await request<ContentPage>(pageApi(linkedHost.id))).content), parseContent(linkedHostBefore.content));

  stage = 'a linked database row can be restored in the same host document';
  await undoMove(source, linkedResult);
  await linkedRow.getByText(linkedRowTitle, { exact: true }).waitFor();
  await document.getByText(linkedHostBody, { exact: true }).waitFor();
  assert.equal(page.url(), linkedHostUrl);
  assert.deepEqual((await readDb(target)).rows, linkedTargetBefore.rows);
  assert.equal((await readBody(linkedRowPageId, linkedRowBody)).parentId, source.id);
  await page.reload();
  await untouchedLinkedRow.waitFor();
  await linkedRow.getByText(linkedRowTitle, { exact: true }).waitFor();

  stage = 'a database sub-item branch retains its hierarchy and documents after confirmed dependency loss';
  const branchSource = await makePage('하위 항목 이동 원본', { type: 'database' });
  const branchTarget = await makePage('하위 항목 이동 대상', { type: 'database' });
  await mutate(branchSource, { type: 'database.subItems', enabled: true });
  for (const database of [branchSource, branchTarget]) {
    await mutate(database, { type: 'database.dependencies', config: { mode: 'none', avoidWeekends: false } });
  }
  await mutate(branchSource, { type: 'property.add', property: { id: 'original-branch-score', name: '분기 점수', type: 'number' } });
  await mutate(branchTarget, { type: 'property.add', property: { id: 'destination-branch-score', name: '분기 점수', type: 'number' } });
  const branchParent = { id: 'move-branch-parent', title: '함께 옮길 상위 항목' };
  const branchChild = { id: 'move-branch-child', title: '함께 옮길 하위 항목' };
  const branchGrandchild = { id: 'move-branch-grandchild', title: '함께 옮길 세 번째 단계' };
  const branchPeer = { id: 'move-branch-peer', title: '원본에 남은 독립 항목' };
  const otherSourceRow = { id: 'move-branch-unrelated', title: '원본에 남은 다른 항목' };
  for (const { id, title } of [branchPeer, branchParent, otherSourceRow, branchChild, branchGrandchild]) {
    await mutate(branchSource, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  }
  await mutate(branchSource, { type: 'row.update', id: branchGrandchild.id, cells: { 'original-branch-score': 46 } });
  const branchRows = [branchParent, branchChild, branchGrandchild];
  await mutate(branchSource, { type: 'row.reparent', id: branchChild.id, parentRowId: branchParent.id });
  await mutate(branchSource, { type: 'row.reparent', id: branchGrandchild.id, parentRowId: branchChild.id });
  await mutate(branchSource, { type: 'row.dependency', id: branchGrandchild.id, predecessorId: branchChild.id, enabled: true });
  await mutate(branchSource, { type: 'row.dependency', id: branchParent.id, predecessorId: branchPeer.id, enabled: true });
  await mutate(branchSource, { type: 'row.dependency', id: otherSourceRow.id, predecessorId: branchPeer.id, enabled: true });
  const collisionTitle = '대상에서 기존 ID를 사용하는 독립 항목';
  await mutate(branchTarget, { type: 'row.add', row: { id: branchChild.id, cells: { title: collisionTitle }, createdAt: now, updatedAt: now } });
  const otherTargetRow = 'branch-target-unrelated';
  await mutate(branchTarget, { type: 'row.add', row: { id: otherTargetRow, cells: { title: '이동 전에 대상에 있던 후속 항목' }, createdAt: now, updatedAt: now } });
  await mutate(branchTarget, { type: 'row.dependency', id: otherTargetRow, predecessorId: branchChild.id, enabled: true });
  const branchBody = '두 단계 아래에서 원래 주소로 계속 열리는 본문';
  const { pageId: branchGrandchildPageId } = await request<{ pageId: string }>(`${databaseApi(branchSource)}/row/${branchGrandchild.id}/page`);
  await saveBody(branchGrandchildPageId, branchBody);
  const branchBefore = await readDb(branchSource);
  const branchTargetBefore = await readDb(branchTarget);
  const collisionBefore = branchTargetBefore.rows[0];
  assert.equal(branchTargetBefore.subItemsEnabled, undefined);
  const branchSourceUrl = `${origin}/${branchSource.id}`;
  await page.goto(branchSourceUrl);
  const expandRow = async (id: string, browserPage = page) => {
    const toggle = row(id, browserPage).locator('button.qdb-subitem-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  };
  await expandRow(branchParent.id);
  await expandRow(branchChild.id);
  await row(branchGrandchild.id).getByText(branchGrandchild.title, { exact: true }).waitFor();
  assert.equal(await row(branchChild.id).getAttribute('data-subitem-depth'), '1');
  assert.equal(await row(branchGrandchild.id).getAttribute('data-subitem-depth'), '2');
  await row(branchParent.id).hover();
  await row(branchParent.id).locator('button.qdb-row-actions').click();
  await row(branchParent.id).locator(`[data-row-move-action="${branchParent.id}"]`).click();
  await search.fill(branchTarget.title);
  await page.locator(`[data-library-move-database="${branchTarget.id}"]`).click();
  const branchDestination = { kind: 'database', databaseId: branchTarget.id } as const;
  const pendingBranchMove = await applyMove(branchSource, [branchParent.id], branchDestination);
  assert.equal(pendingBranchMove.status(), 409, await pendingBranchMove.text());
  const detachedDependency = await pendingBranchMove.json() as DatabaseRowMovePropertyLoss;
  assert.equal(detachedDependency.code, 'propertyLoss');
  assert.deepEqual(detachedDependency.properties, []);
  assert.deepEqual(detachedDependency.structure, { hierarchy: 0, dependencies: 2 });
  assert.ok(typeof detachedDependency.confirmation === 'string' && detachedDependency.confirmation.length > 0);
  assert.deepEqual((await readDb(branchSource)).rows, branchBefore.rows);
  assert.deepEqual((await readDb(branchTarget)).rows, branchTargetBefore.rows);
  assert.equal((await readBody(branchGrandchildPageId, branchBody)).parentId, branchSource.id);
  await confirmationNotice.waitFor();
  assert.match(await confirmationNotice.innerText(), /선후 관계 2개가 끊깁니다/);
  await screenshot('branch-dependency-confirmation');

  const branchMove = await applyMove(branchSource, [branchParent.id], branchDestination, detachedDependency.confirmation);
  assert.ok(branchMove.ok(), await branchMove.text());
  const branchResult = await branchMove.json() as DatabaseRowMoveResult;
  await confirm.waitFor({ state: 'hidden' });
  await undoButton.focus();
  const branchUndoFocusedAt = await page.evaluate(() => performance.now());
  await row(branchParent.id).waitFor({ state: 'hidden' });
  await row(branchPeer.id).getByText(branchPeer.title, { exact: true }).waitFor();
  assert.equal(page.url(), branchSourceUrl);
  const movingBranchIds = new Set(branchRows.map(({ id }) => id));
  assert.deepEqual((await readDb(branchSource)).rows, branchBefore.rows.filter(({ id }) => !movingBranchIds.has(id)));

  const branchAfter = await readDb(branchTarget);
  const placement = (title: string) => branchAfter.rows.find(({ cells }) => cells.title === title);
  const parentAfter = placement(branchParent.title);
  const childAfter = placement(branchChild.title);
  const grandchildAfter = placement(branchGrandchild.title);
  assert.ok(parentAfter && childAfter && grandchildAfter);
  assert.equal(branchAfter.rows.length, branchRows.length + branchTargetBefore.rows.length);
  assert.equal(branchAfter.subItemsEnabled, true);
  assert.deepEqual(branchAfter.dependencies, branchTargetBefore.dependencies);
  assert.deepEqual(branchAfter.rows.filter(({ id }) => id === branchChild.id || id === otherTargetRow), branchTargetBefore.rows);
  assert.notEqual(childAfter.id, branchChild.id);
  assert.equal(parentAfter.parentRowId, undefined);
  assert.deepEqual(parentAfter.dependsOn ?? [], []);
  assert.equal(childAfter.parentRowId, parentAfter.id);
  assert.equal(grandchildAfter.parentRowId, childAfter.id);
  assert.deepEqual(grandchildAfter.dependsOn ?? [], []);
  assert.equal(grandchildAfter.pageId, branchGrandchildPageId);
  assert.equal(grandchildAfter.cells['destination-branch-score'], 46);
  assert.equal((await readBody(branchGrandchildPageId, branchBody)).parentId, branchTarget.id);
  assert.ok(parentAfter.pageId && childAfter.pageId);
  assert.deepEqual(new Set(branchResult.movedIds), new Set([parentAfter.pageId, childAfter.pageId, branchGrandchildPageId]));
  assert.deepEqual(new Map(branchResult.rows.map(({ sourceRowId, rowId, pageId }) => [sourceRowId, { rowId, pageId }])), new Map([
    [branchParent.id, { rowId: parentAfter.id, pageId: parentAfter.pageId }],
    [branchChild.id, { rowId: childAfter.id, pageId: childAfter.pageId }],
    [branchGrandchild.id, { rowId: grandchildAfter.id, pageId: branchGrandchildPageId }],
  ]));

  const branchDestinationPage = await owner.newPage();
  branchDestinationPage.setDefaultTimeout(15_000);
  branchDestinationPage.on('pageerror', (error) => runtimeErrors.push(error.message));
  await branchDestinationPage.goto(`${origin}/${branchTarget.id}`);
  await expandRow(parentAfter.id, branchDestinationPage);
  await expandRow(childAfter.id, branchDestinationPage);
  await row(grandchildAfter.id, branchDestinationPage).getByText(branchGrandchild.title, { exact: true }).waitFor();
  assert.equal(await row(childAfter.id, branchDestinationPage).getAttribute('data-subitem-depth'), '1');
  assert.equal(await row(grandchildAfter.id, branchDestinationPage).getAttribute('data-subitem-depth'), '2');
  await row(collisionBefore.id, branchDestinationPage).getByText(collisionTitle, { exact: true }).waitFor();
  await screenshot('moved-branch', branchDestinationPage);
  await row(grandchildAfter.id, branchDestinationPage).locator('.qdb-open-row').click();
  const movedPeek = branchDestinationPage.locator('.qdb-row-detail');
  await movedPeek.getByText(branchBody, { exact: true }).waitFor();
  const remainingDependencyLinks = movedPeek.locator('.qdb-row-dependencies');
  await remainingDependencyLinks.waitFor();
  assert.equal(await remainingDependencyLinks.getByRole('button', { name: branchChild.title, exact: true }).count(), 0);
  const branchUrl = `${origin}/${branchGrandchildPageId}`;
  await branchDestinationPage.goto(branchUrl);
  const branchDocument = branchDestinationPage.locator('.document-page');
  await branchDocument.getByText(branchBody, { exact: true }).waitFor();
  assert.equal(branchDestinationPage.url(), branchUrl);

  stage = 'Undo restores the full branch, original order, fields, and dependencies while preserving unrelated additions';
  const sourceAddedId = 'branch-added-after-move-source';
  const targetAddedId = 'branch-added-after-move-target';
  const [laterSource, laterTarget] = await Promise.all([
    mutate(branchSource, { type: 'row.add', row: { id: sourceAddedId, cells: { title: '이동 후 원본에 새로 작성한 항목' }, createdAt: now, updatedAt: now } }),
    mutate(branchTarget, { type: 'row.add', row: { id: targetAddedId, cells: { title: '이동 후 대상에 새로 작성한 항목' }, createdAt: now, updatedAt: now } }),
  ]);
  await page.bringToFront();
  await page.waitForFunction((focusedAt) => performance.now() - focusedAt > 5_200, branchUndoFocusedAt);
  await undoButton.waitFor();
  await screenshot('branch-undo-action');
  await undoMove(branchSource, branchResult);
  const [restoredSource, restoredTarget] = await Promise.all([readDb(branchSource), readDb(branchTarget)]);
  const logicalRows = (rows: DbData['rows']) => rows.map(({ id, cells, parentRowId, dependsOn }) => ({ id, cells, parentRowId, dependsOn: dependsOn ?? [] }));
  assert.deepEqual(logicalRows(restoredSource.rows.filter(({ id }) => id !== sourceAddedId)), logicalRows(branchBefore.rows));
  assert.deepEqual(restoredSource.rows.find(({ id }) => id === sourceAddedId), laterSource.rows.find(({ id }) => id === sourceAddedId));
  assert.deepEqual(restoredTarget.rows.filter(({ id }) => id !== targetAddedId), branchTargetBefore.rows);
  assert.deepEqual(restoredTarget.rows.find(({ id }) => id === targetAddedId), laterTarget.rows.find(({ id }) => id === targetAddedId));
  assert.equal(restoredTarget.subItemsEnabled, laterTarget.subItemsEnabled);
  assert.equal(restoredSource.rows.find(({ id }) => id === branchGrandchild.id)?.pageId, branchGrandchildPageId);
  assert.equal((await readBody(branchGrandchildPageId, branchBody)).parentId, branchSource.id);
  assert.equal(page.url(), branchSourceUrl);
  await expandRow(branchParent.id);
  await expandRow(branchChild.id);
  await row(branchGrandchild.id).locator('td[data-property-id="original-branch-score"]').getByText('46', { exact: true }).waitFor();
  assert.equal(await row(branchGrandchild.id).getAttribute('data-subitem-depth'), '2');
  await screenshot('restored-branch');
  await branchDestinationPage.reload();
  await branchDocument.getByText(branchBody, { exact: true }).waitFor();
  await branchDocument.locator('.qdb-row-property[data-property-id="original-branch-score"]').getByText('46', { exact: true }).waitFor();
  assert.equal(branchDestinationPage.url(), branchUrl);
  await branchDestinationPage.close();

  stage = 'database keyboard history interleaves row moves and cell edits after the toast closes';
  const keyboardSource = await makePage('키보드 실행 취소 원본', { type: 'database' });
  const keyboardTarget = await makePage('키보드 다시 실행 대상', { type: 'database' });
  const keyboardMovedId = 'keyboard-row-moved';
  const keyboardSurvivorId = 'keyboard-row-survivor';
  const keyboardMovedTitle = '키보드로 오가는 항목';
  const keyboardOriginalText = '기존 메모';
  const keyboardEditedText = '이동한 뒤 저장한 메모';
  const keyboardBody = '실행 취소와 다시 실행 후 유지할 본문';
  const keyboardProperty = { id: 'keyboard-notes', type: 'text', name: '키보드 메모' } as const;
  await mutate(keyboardSource, { type: 'property.add', property: keyboardProperty });
  await mutate(keyboardSource, { type: 'row.add', row: { id: keyboardMovedId, cells: { title: keyboardMovedTitle }, createdAt: now, updatedAt: now } });
  await mutate(keyboardSource, { type: 'row.add', row: { id: keyboardSurvivorId,
    cells: { title: '이동하지 않는 항목', [keyboardProperty.id]: keyboardOriginalText }, createdAt: now, updatedAt: now } });
  const { pageId: keyboardPageId } = await request<{ pageId: string }>(`${databaseApi(keyboardSource)}/row/${keyboardMovedId}/page`);
  await saveBody(keyboardPageId, keyboardBody);
  const keyboardUrl = `${origin}/${keyboardSource.id}`;
  await page.goto(keyboardUrl);
  await row(keyboardMovedId).hover();
  await row(keyboardMovedId).locator('button.qdb-row-actions').click();
  await row(keyboardMovedId).locator(`[data-row-move-action="${keyboardMovedId}"]`).click();
  await search.fill(keyboardTarget.title);
  await page.locator(`[data-library-move-database="${keyboardTarget.id}"]`).click();
  const keyboardMove = await applyMove(keyboardSource, [keyboardMovedId], { kind: 'database', databaseId: keyboardTarget.id });
  assert.ok(keyboardMove.ok(), await keyboardMove.text());
  const keyboardResult = await keyboardMove.json() as DatabaseRowMoveResult;
  assert.ok(keyboardResult.undoId);
  assert.deepEqual(keyboardResult.movedIds, [keyboardPageId]);
  assert.deepEqual(keyboardResult.rows.map(({ sourceRowId, pageId }) => ({ sourceRowId, pageId })), [{ sourceRowId: keyboardMovedId, pageId: keyboardPageId }]);
  await row(keyboardMovedId).waitFor({ state: 'hidden' });
  const movedToast = page.locator('[data-database-row-moved]');
  await movedToast.getByRole('button', { name: '닫기', exact: true }).click();
  await movedToast.waitFor({ state: 'hidden' });

  const keyboardCell = row(keyboardSurvivorId).locator(`td[data-property-id="${keyboardProperty.id}"]`);
  const keyboardEditor = keyboardCell.getByRole('textbox', { name: keyboardProperty.name, exact: true });
  const keyboardEndpoint = databaseApi(keyboardSource);
  const keyboardWrites: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (path.startsWith(`${keyboardEndpoint}/`) && entry.method() === 'POST') keyboardWrites.push(path);
  });
  const keyboardReady = () => page.locator('section[data-database-history-surface][aria-busy="false"]').waitFor();
  const keyboardWrite = async (path: string, action: () => Promise<void>, type?: string) => {
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${keyboardEndpoint}/${path}` && entry.request().method() === 'POST' &&
        (!type || entry.request().postDataJSON()?.type === type)),
      action(),
    ]);
    assert.ok(response.ok(), await response.text());
    return response;
  };
  const assertKeyboardPlacement = async (parent: Page, survivorText: string) => {
    const [sourceData, targetData, rowDocument] = await Promise.all([
      readDb(keyboardSource), readDb(keyboardTarget), readBody(keyboardPageId, keyboardBody),
    ]);
    assert.equal(rowDocument.parentId, parent.id);
    const survivor = sourceData.rows.find(({ id }) => id === keyboardSurvivorId);
    assert.equal(survivor?.cells[keyboardProperty.id], survivorText);
    if (parent.id === keyboardSource.id) {
      assert.deepEqual(sourceData.rows.map(({ id }) => id), [keyboardMovedId, keyboardSurvivorId]);
      assert.equal(sourceData.rows[0].pageId, keyboardPageId);
      assert.equal(targetData.rows.length, 0);
      await row(keyboardMovedId).getByText(keyboardMovedTitle, { exact: true }).waitFor();
    } else {
      assert.deepEqual(sourceData.rows.map(({ id }) => id), [keyboardSurvivorId]);
      assert.equal(targetData.rows.length, 1);
      assert.equal(targetData.rows[0].pageId, keyboardPageId);
      assert.equal(targetData.rows[0].cells.title, keyboardMovedTitle);
      await row(keyboardMovedId).waitFor({ state: 'hidden' });
    }
    await keyboardCell.getByText(survivorText, { exact: true }).waitFor();
    assert.equal(page.url(), keyboardUrl);
    await keyboardReady();
  };
  await assertKeyboardPlacement(keyboardTarget, keyboardOriginalText);

  await keyboardCell.press('F2');
  await keyboardEditor.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(input.value.length, input.value.length));
  await keyboardEditor.pressSequentially('X');
  assert.equal(await keyboardEditor.inputValue(), `${keyboardOriginalText}X`);
  await keyboardEditor.press('ControlOrMeta+z');
  assert.equal(await keyboardEditor.inputValue(), keyboardOriginalText);
  await keyboardEditor.press('Escape');
  await keyboardEditor.waitFor({ state: 'hidden' });
  assert.deepEqual(keyboardWrites, []);
  await assertKeyboardPlacement(keyboardTarget, keyboardOriginalText);

  await keyboardCell.press('F2');
  await keyboardEditor.fill(keyboardEditedText);
  const keyboardEdit = await keyboardWrite('mutate', () => keyboardEditor.press('Enter'), 'row.update');
  const cellHistoryId = keyboardEdit.request().postDataJSON().historyId as string;
  assert.ok(cellHistoryId);
  await assertKeyboardPlacement(keyboardTarget, keyboardEditedText);

  const keyboardHistory = async (direction: 'undo' | 'redo') => {
    const response = await keyboardWrite('mutate', () => keyboardCell.press(direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z'), 'row.history');
    const { requestId } = response.request().postDataJSON();
    assert.ok(requestId);
    assert.deepEqual(response.request().postDataJSON(), { type: 'row.history', historyId: cellHistoryId, direction, requestId });
  };
  const keyboardUndoRow = async (undoId: string) => {
    const response = await keyboardWrite('rows/move/undo', () => keyboardCell.press('ControlOrMeta+z'));
    assert.deepEqual(response.request().postDataJSON(), { undoId });
    const result = await response.json() as DatabaseRowMoveUndoResult;
    assert.deepEqual(result.restoredIds, [keyboardMovedId]);
    assert.ok(result.redoId);
    return result.redoId;
  };
  await keyboardHistory('undo');
  await assertKeyboardPlacement(keyboardTarget, keyboardOriginalText);
  const redoId = await keyboardUndoRow(keyboardResult.undoId);
  await assertKeyboardPlacement(keyboardSource, keyboardOriginalText);
  await screenshot('keyboard-move-undo');

  const keyboardRedo = await keyboardWrite('rows/move/redo', () => keyboardCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(keyboardRedo.request().postDataJSON(), { redoId });
  const repeatedMove = await keyboardRedo.json() as DatabaseRowMoveResult;
  assert.deepEqual(repeatedMove.movedIds, [keyboardPageId]);
  assert.ok(repeatedMove.undoId);
  await assertKeyboardPlacement(keyboardTarget, keyboardOriginalText);
  await keyboardHistory('redo');
  await assertKeyboardPlacement(keyboardTarget, keyboardEditedText);
  await keyboardHistory('undo');
  await assertKeyboardPlacement(keyboardTarget, keyboardOriginalText);
  await keyboardUndoRow(repeatedMove.undoId);
  await assertKeyboardPlacement(keyboardSource, keyboardOriginalText);
  await page.goto(`${origin}/${keyboardPageId}`);
  await document.getByText(keyboardBody, { exact: true }).waitFor();

  stage = 'dragging selected rows onto a sidebar database without opening the destination picker';
  const sidebarSource = await makePage('사이드바 드래그 원본', { type: 'database' });
  const sidebarTarget = await makePage('사이드바 드래그 데이터베이스', { type: 'database' });
  const sidebarFolder = await makePage('사이드바 드래그 문서');
  const sidebarFirst = 'sidebar-first', sidebarSecond = 'sidebar-second', sidebarDoc = 'sidebar-doc';
  const sidebarExisting = 'sidebar-existing', sidebarExistingLast = 'sidebar-existing-last';
  const sidebarProperty = { id: 'sidebar-note', name: '이동 메모', type: 'text' } as const;
  await mutate(sidebarSource, { type: 'property.add', property: sidebarProperty });
  await mutate(sidebarTarget, { type: 'property.add', property: sidebarProperty });
  for (const [id, title] of [[sidebarFirst, '먼저 선택'], [sidebarSecond, '다음 선택'], [sidebarDoc, '문서로 이동']]) {
    await mutate(sidebarSource, { type: 'row.add', row: { id, cells: { title, [sidebarProperty.id]: '이동할 값' },
      createdAt: now, updatedAt: now } });
  }
  for (const id of [sidebarExisting, sidebarExistingLast]) {
    await mutate(sidebarTarget, { type: 'row.add', row: { id, cells: { title: id }, createdAt: now, updatedAt: now } });
  }
  const targetViewId = (await readDb(sidebarTarget)).views[0].id;
  await mutate(sidebarTarget, { type: 'view.row.order', id: targetViewId, rowOrder: [sidebarExistingLast, sidebarExisting], expectedSorts: [] });
  const firstSidebarPage = await request<{ pageId: string }>(`${databaseApi(sidebarSource)}/row/${sidebarFirst}/page`);
  const sidebarDocPage = await request<{ pageId: string }>(`${databaseApi(sidebarSource)}/row/${sidebarDoc}/page`);
  await saveBody(firstSidebarPage.pageId, '드래그 후에도 같은 페이지의 본문');
  await saveBody(sidebarDocPage.pageId, '문서로 이동한 뒤에도 같은 본문');
  const dragToSidebar = async (rowId: string, destination: Page, from = sidebarSource, edge?: 'before' | 'after') => {
    const nav = page.locator(`.sidebar .nav-row-link[href="/${destination.id}"]`);
    await row(rowId).hover();
    const handle = row(rowId).locator('[data-table-row-action-trigger]');
    const target = edge ? nav.locator('xpath=..') : nav;
    const bounds = await target.boundingBox();
    assert.ok(bounds);
    return (await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === `${databaseApi(from)}/rows/move`),
      handle.dragTo(target, edge ? { targetPosition: { x: Math.round(bounds.width / 2), y: edge === 'before' ? 2 : Math.floor(bounds.height) - 2 } } : {}),
    ]))[0];
  };
  await page.goto(`${origin}/${sidebarSource.id}`);
  await row(sidebarFirst).locator('[data-select-table-row]').check();
  await row(sidebarSecond).locator('[data-select-table-row]').check();
  const sidebarBatch = await dragToSidebar(sidebarFirst, sidebarTarget);
  assert.ok(sidebarBatch.ok(), await sidebarBatch.text());
  assert.deepEqual(sidebarBatch.request().postDataJSON(), {
    rowIds: [sidebarFirst, sidebarSecond], destination: { kind: 'database', databaseId: sidebarTarget.id }, insertAtStart: true,
  });
  const sidebarMoved = await sidebarBatch.json() as DatabaseRowMoveResult;
  await row(sidebarFirst).waitFor({ state: 'detached' });
  assert.equal(await search.count(), 0);
  assert.equal(sidebarMoved.rows[0].pageId, firstSidebarPage.pageId);
  assert.equal((await readBody(firstSidebarPage.pageId, '드래그 후에도 같은 페이지의 본문')).parentId, sidebarTarget.id);
  const assertSidebarTargetOrder = async () => {
    const incoming = await readDb(sidebarTarget);
    assert.deepEqual(incoming.rows.map(({ id }) => id), [sidebarSecond, sidebarFirst, sidebarExisting, sidebarExistingLast]);
    assert.deepEqual(incoming.views[0].rowOrder, [sidebarSecond, sidebarFirst, sidebarExistingLast, sidebarExisting]);
    assert.equal(incoming.rows[0].cells[sidebarProperty.id], '이동할 값');
  };
  await assertSidebarTargetOrder();
  const sidebarUndo = await request<DatabaseRowMoveUndoResult>(`${databaseApi(sidebarSource)}/rows/move/undo`,
    'POST', { undoId: sidebarMoved.undoId });
  assert.ok(sidebarUndo.redoId);
  assert.deepEqual((await readDb(sidebarTarget)).views[0].rowOrder, [sidebarExistingLast, sidebarExisting]);
  await request<DatabaseRowMoveResult>(`${databaseApi(sidebarSource)}/rows/move/redo`, 'POST', { redoId: sidebarUndo.redoId });
  await assertSidebarTargetOrder();

  stage = 'confirming property loss before dropping a row onto a sidebar document';
  await page.reload();
  const sidebarWarning = await dragToSidebar(sidebarDoc, sidebarFolder);
  assert.equal(sidebarWarning.status(), 409);
  const sidebarLoss = await sidebarWarning.json() as DatabaseRowMovePropertyLoss;
  assert.deepEqual(sidebarLoss.properties, [sidebarProperty.name]);
  await page.locator('[data-row-move-confirmation]').waitFor();
  assert.match(await page.locator('[data-row-move-confirmation]').innerText(), /이동 메모/);
  assert.equal(await search.count(), 0);
  assert.equal((await request<Page>(pageApi(sidebarDocPage.pageId))).parentId, sidebarSource.id);
  const sidebarDocMove = await applyMove(sidebarSource, [sidebarDoc], { kind: 'page', pageId: sidebarFolder.id }, sidebarLoss.confirmation);
  assert.ok(sidebarDocMove.ok(), await sidebarDocMove.text());
  assert.equal((await readBody(sidebarDocPage.pageId, '문서로 이동한 뒤에도 같은 본문')).parentId, sidebarFolder.id);
  await row(sidebarDoc).waitFor({ state: 'detached' });
  console.log('Verified sidebar database drops, batch ordering with Undo/Redo, and document drops with a direct loss confirmation.');

  stage = 'dropping rows above and below a nested sidebar page';
  const edgeSource = await makePage('사이드바 경계 드래그 원본', { type: 'database' });
  const edgeParent = await makePage('사이드바 경계 상위 문서');
  const edgeAnchor = await makePage('사이드바 경계 기준 문서', { parentId: edgeParent.id });
  const edgeNeighbor = await makePage('사이드바 경계 다음 문서', { parentId: edgeParent.id });
  for (const [id, title] of [['edge-before', '위에 놓을 행'], ['edge-after', '아래에 놓을 행'], ['edge-root', '최상위에 놓을 행']]) {
    await mutate(edgeSource, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  }
  const abovePageId = (await request<{ pageId: string }>(`${databaseApi(edgeSource)}/row/edge-before/page`)).pageId;
  await saveBody(abovePageId, '사이드바 경계 이동 후에도 남는 본문');
  const wrongParent = await owner.request.post(`${origin}${databaseApi(edgeSource)}/rows/move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { rowIds: ['edge-before'], destination: { kind: 'page', pageId: sidebarFolder.id },
      sibling: { pageId: edgeAnchor.id, position: 'before' } },
  });
  assert.equal(wrongParent.status(), 404);
  assert.equal((await request<Page>(pageApi(abovePageId))).parentId, edgeSource.id);
  await page.goto(`${origin}/${edgeSource.id}`);
  const sidebarParentRow = page.locator('.sidebar .nav-row').filter({ has: page.locator(`.nav-row-link[href="/${edgeParent.id}"]`) });
  await sidebarParentRow.locator('button.sidebar-toggle[aria-expanded="false"]').click();
  const verifyEdgeMove = async (id: string, anchorPage: Page, position: 'before' | 'after', destination: LibraryMoveDestination) => {
    const response = await dragToSidebar(id, anchorPage, edgeSource, position);
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(response.request().postDataJSON(), {
      rowIds: [id], destination, sibling: { pageId: anchorPage.id, position },
    });
    const result = await response.json() as DatabaseRowMoveResult;
    assert.ok(result.undoId);
    await row(id).waitFor({ state: 'detached' });
    return result;
  };
  const nestedSidebarDestination = { kind: 'page', pageId: edgeParent.id } as const;
  const aboveEdge = await verifyEdgeMove('edge-before', edgeAnchor, 'before', nestedSidebarDestination);
  assert.deepEqual(aboveEdge.movedIds, [abovePageId]);
  const belowEdge = await verifyEdgeMove('edge-after', edgeAnchor, 'after', nestedSidebarDestination);
  const belowPageId = belowEdge.movedIds[0];
  const checkNestedOrder = async () => {
    const ids = [abovePageId, edgeAnchor.id, belowPageId, edgeNeighbor.id];
    const siblings = await Promise.all(ids.map((id) => request<Page>(pageApi(id))));
    assert.ok(siblings.every(({ parentId }) => parentId === edgeParent.id));
    assert.deepEqual(siblings.toSorted((a, b) => a.order - b.order).map(({ id }) => id), ids);
  };
  await checkNestedOrder();
  assert.equal((await readBody(abovePageId, '사이드바 경계 이동 후에도 남는 본문')).parentId, edgeParent.id);

  stage = 'moving a row beside its own database and restoring it with Undo and Redo';
  const topEdge = await verifyEdgeMove('edge-root', edgeSource, 'before', { kind: 'private' });
  const rootDocument = await request<Page>(pageApi(topEdge.movedIds[0]));
  assert.equal(rootDocument.parentId, null);
  assert.ok(rootDocument.order < (await request<Page>(pageApi(edgeSource.id))).order);
  const topUndo = await request<DatabaseRowMoveUndoResult>(`${databaseApi(edgeSource)}/rows/move/undo`, 'POST', { undoId: topEdge.undoId });
  assert.ok(topUndo.redoId);
  assert.equal((await request<Page>(pageApi(rootDocument.id))).parentId, edgeSource.id);
  await request<DatabaseRowMoveResult>(`${databaseApi(edgeSource)}/rows/move/redo`, 'POST', { redoId: topUndo.redoId });
  const rootAgain = await request<Page>(pageApi(rootDocument.id));
  assert.equal(rootAgain.parentId, null);
  assert.ok(rootAgain.order < (await request<Page>(pageApi(edgeSource.id))).order);
  await checkNestedOrder();

  stage = 'rejecting sidebar move Redo after the anchor changes parents';
  const beforeAnchorMove = await request<Page>(pageApi(edgeAnchor.id));
  const undoBelow = await request<DatabaseRowMoveUndoResult>(`${databaseApi(edgeSource)}/rows/move/undo`, 'POST', { undoId: belowEdge.undoId });
  assert.ok(undoBelow.redoId);
  await request(`${pageApi(edgeAnchor.id)}/reorder`, 'PUT', { parentId: sidebarFolder.id, order: 0 });
  const staleRedo = await owner.request.post(`${origin}${databaseApi(edgeSource)}/rows/move/redo`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: { redoId: undoBelow.redoId },
  });
  assert.equal(staleRedo.status(), 409);
  assert.equal((await request<Page>(pageApi(belowPageId))).parentId, edgeSource.id);
  await request(`${pageApi(edgeAnchor.id)}/reorder`, 'PUT', { parentId: edgeParent.id, order: beforeAnchorMove.order });
  await request<DatabaseRowMoveResult>(`${databaseApi(edgeSource)}/rows/move/redo`, 'POST', { redoId: undoBelow.redoId });
  await checkNestedOrder();
  console.log('Verified sibling sidebar drops, placement beside the source database, Undo/Redo, and rejection when the anchor changes parents.');

  stage = 'moving a two-way relation row to a database with a matching relation';
  const relationSource = await makePage('양방향 이동 원본', { type: 'database' });
  const relationTarget = await makePage('양방향 이동 대상', { type: 'database' });
  const relationPeer = await makePage('양방향 이동 관계 대상', { type: 'database' });
  const pair = async (database: Page, name: string) => {
    const configured = await mutate(database, { type: 'property.add', inverseName: name, property: {
      id: 'paired', name: '연결 항목', type: 'relation', relation: { databaseId: relationPeer.id },
    } });
    const opposite = configured.schema.properties.find(({ id }) => id === 'paired')?.relation?.inversePropertyId;
    assert.ok(opposite);
    return opposite;
  };
  const sourceInverse = await pair(relationSource, '원본에 있던 연결');
  const targetInverse = await pair(relationTarget, '대상으로 옮긴 연결');
  await mutate(relationPeer, { type: 'row.add', row: {
    id: 'relation-peer', cells: { title: '연결된 원래 페이지' }, createdAt: now, updatedAt: now,
  } });
  await mutate(relationSource, { type: 'row.add', row: {
    id: 'paired-move-row', cells: { title: '양방향으로 옮길 항목', paired: ['relation-peer'] }, createdAt: now, updatedAt: now,
  } });
  const { pageId: relationPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/paired-move-row/page`);
  await saveBody(relationPageId, '양방향 링크와 함께 보존되는 본문');
  await page.goto(`${origin}/${relationSource.id}`);
  await row('paired-move-row').locator('.qdb-open-row').click();
  await openMove(peek.locator('.qdb-row-header'));
  await search.fill(relationTarget.title);
  await page.locator(`[data-library-move-database="${relationTarget.id}"]`).click();
  const pairedMove = await applyMove(relationSource, ['paired-move-row'], { kind: 'database', databaseId: relationTarget.id });
  assert.ok(pairedMove.ok(), await pairedMove.text());
  const pairedReceipt = await pairedMove.json() as DatabaseRowMoveResult;
  assert.deepEqual(pairedReceipt.movedIds, [relationPageId]);
  const movedRelationId = pairedReceipt.rows[0]?.rowId;
  assert.ok(movedRelationId);
  assert.deepEqual((await readDb(relationPeer)).rows[0]?.cells, {
    title: '연결된 원래 페이지', [sourceInverse]: [], [targetInverse]: [movedRelationId],
  });
  assert.equal((await readBody(relationPageId, '양방향 링크와 함께 보존되는 본문')).parentId, relationTarget.id);
  await undoMove(relationSource, pairedReceipt);
  assert.deepEqual((await readDb(relationPeer)).rows[0]?.cells, { title: '연결된 원래 페이지', [sourceInverse]: ['paired-move-row'] });
  assert.equal((await readBody(relationPageId, '양방향 링크와 함께 보존되는 본문')).parentId, relationSource.id);
  console.log('Verified menu-driven two-way relation row move and Undo preserve the original page and both backlinks.');

  stage = 'moving a row into an owned secondary source and undoing a move out of it';
  const ownedHost = await makePage('보조 데이터 소스가 있는 데이터베이스', { type: 'database' });
  const ownedOrigin = await makePage('보조 데이터 소스로 옮기는 원본', { type: 'database' });
  const ownedId = crypto.randomUUID();
  await request(`${databaseApi(ownedHost)}/owned-sources`, 'POST', { id: ownedId });
  const ownedDestination = await request<Page>(pageApi(ownedId));
  const ownedLink = `/api/database/linked/${ownedId}?hostPageId=${ownedHost.id}`;
  const priority = { id: 'owned-priority', name: '정렬값', type: 'number' } as const;
  for (const database of [ownedOrigin, ownedDestination])
    await mutate(database, { type: 'property.add', property: priority });
  for (const [id, title, value] of [['owned-existing', '보조 보기 기존 항목', 10], ['owned-filtered', '숨길 기존 항목', 0]] as const)
    await mutate(ownedDestination, { type: 'row.add', row: { id, cells: { title, [priority.id]: value }, createdAt: now, updatedAt: now } });
  const initialOwnedView = await request<{ viewRevision: string; data: DbData }>(ownedLink);
  const configuredOwnedView = await request<{ viewRevision: string }>(ownedLink, 'PATCH', {
    viewRevision: initialOwnedView.viewRevision, view: { ...initialOwnedView.data.views[0],
      filters: [{ id: 'owned-title-filter', propertyId: 'title', operator: 'contains', value: '보조 보기' }],
      sorts: [{ propertyId: priority.id, direction: 'asc' }] },
  });
  const ownedRowId = 'owned-destination-moving-row';
  await mutate(ownedOrigin, { type: 'row.add', row: { id: ownedRowId,
    cells: { title: '보조 보기로 옮기는 항목', [priority.id]: 1 }, createdAt: now, updatedAt: now } });
  const ownedMovingPage = await request<{ pageId: string }>(`${databaseApi(ownedOrigin)}/row/${ownedRowId}/page`);
  const ownedBody = '보조 데이터 소스로 옮겨도 원래 본문을 유지';
  await saveBody(ownedMovingPage.pageId, ownedBody);
  const hostBefore = await readDb(ownedHost);

  await page.goto(`${origin}/${ownedOrigin.id}`);
  await row(ownedRowId).hover();
  await row(ownedRowId).locator('button.qdb-row-actions').click();
  await row(ownedRowId).locator(`[data-row-move-action="${ownedRowId}"]`).click();
  await search.fill(ownedHost.title);
  await page.locator(`[data-library-move-database="${ownedId}"]`).click();
  const selectedOwned = await applyMove(ownedOrigin, [ownedRowId], { kind: 'database', databaseId: ownedId });
  assert.ok(selectedOwned.ok(), await selectedOwned.text());
  const toOwned = await selectedOwned.json() as DatabaseRowMoveResult;
  assert.deepEqual(toOwned.rows, [{ sourceRowId: ownedRowId, rowId: ownedRowId, pageId: ownedMovingPage.pageId }]);
  assert.equal((await readBody(ownedMovingPage.pageId, ownedBody)).parentId, ownedId);
  assert.deepEqual(await readDb(ownedHost), hostBefore);
  const returned = await undoMove(ownedOrigin, toOwned);
  assert.ok(returned.redoId);
  assert.equal((await readBody(ownedMovingPage.pageId, ownedBody)).parentId, ownedOrigin.id);
  await request(`${databaseApi(ownedOrigin)}/rows/move/redo`, 'POST', { redoId: returned.redoId });

  await page.goto(`${origin}/${ownedHost.id}?view=${ownedId}`);
  await row(ownedRowId).waitFor();
  assert.deepEqual(await page.locator('.qdb-table tr[data-row-id]').evaluateAll((entries) => entries.map((row) => row.getAttribute('data-row-id'))),
    [ownedRowId, 'owned-existing']);
  await row(ownedRowId).hover();
  await row(ownedRowId).locator('button.qdb-row-actions').click();
  await row(ownedRowId).locator(`[data-row-move-action="${ownedRowId}"]`).click();
  await search.fill(ownedOrigin.title);
  await page.locator(`[data-library-move-database="${ownedOrigin.id}"]`).click();
  const movedOut = await applyMove(ownedDestination, [ownedRowId], { kind: 'database', databaseId: ownedOrigin.id });
  assert.ok(movedOut.ok(), await movedOut.text());
  const fromOwned = await movedOut.json() as DatabaseRowMoveResult;
  await row(ownedRowId).waitFor({ state: 'detached' });
  await undoMove(ownedDestination, fromOwned);
  await row(ownedRowId).waitFor();
  assert.equal((await readBody(ownedMovingPage.pageId, ownedBody)).parentId, ownedId);
  assert.equal((await request<{ viewRevision: string }>(ownedLink)).viewRevision, configuredOwnedView.viewRevision);
  assert.deepEqual(await readDb(ownedHost), hostBefore);
  console.log('Verified the Move picker targets the owned data source and Undo restores it with the host view’s filter and sort.');

  stage = 'moving an inline table row at a second source edge with keyboard Undo and Redo';
  const inlineHost = await makePage('서로 다른 인라인 표의 행 이동 검증');
  const inlineMovingId = 'paired-move-row';
  const inlineSourceNeighbor = 'inline-cross-source-neighbor';
  const inlineAnchor = 'inline-cross-target-anchor';
  const inlineTail = 'inline-cross-target-tail';
  const inlineBody = '양방향 링크와 함께 보존되는 본문';
  for (const [db, id, title] of [
    [relationSource, inlineSourceNeighbor, '양방향 원본에 남을 항목'],
    [relationTarget, inlineAnchor, '받는 표 기준 항목'],
    [relationTarget, inlineTail, '보호된 받는 표 항목'],
  ] as const) await mutate(db, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });

  const createInlineTable = async (host: Page, database: Page, name: string, changes: Partial<DbData['views'][number]> = {}) => {
    const { views, defaultViewId } = await readDb(database);
    const view = views.find(({ id }) => id === defaultViewId);
    assert.ok(view);
    const id = crypto.randomUUID();
    await request(`${databaseApi(database)}/linked`, 'POST', {
      id, pageId: host.id, view: { ...view, ...changes, id, name },
    });
    return id;
  };
  const senderLink = await createInlineTable(inlineHost, relationSource, '필터와 정렬이 있는 원본 표', {
    filters: [{ id: 'inline-source-visible', propertyId: 'title', operator: 'contains', value: '양방향' }],
    sorts: [{ propertyId: 'title', direction: 'asc' }],
  });
  const receiverLink = await createInlineTable(inlineHost, relationTarget, '행을 받는 표', { rowOrder: [inlineAnchor, inlineTail] });
  const protectedLink = await createInlineTable(inlineHost, relationTarget, '필터와 정렬이 있는 받는 표', {
    filters: [{ id: 'inline-target-protected', propertyId: 'title', operator: 'starts_with', value: '보호된' }],
    sorts: [{ propertyId: 'title', direction: 'desc' }],
  });
  const inlineView = async (id: string) => (await request<{ data: DbData }>(`/api/database/linked/${id}`)).data.views[0];
  const [senderView, receiverView, protectedView] = await Promise.all([senderLink, receiverLink, protectedLink].map(inlineView));
  const [originNativeViews, receiverNativeViews] = await Promise.all([relationSource, relationTarget].map(async (db) => (await readDb(db)).views));
  const inlinePath = `${origin}/${inlineHost.id}`;
  await page.goto(inlinePath);
  const inlineTable = (link: string) => page.locator(`#linked-${link}`);
  const localRow = (link: string, id: string) => inlineTable(link).locator(`tr[data-row-id="${id}"]`);
  const inlineHandle = localRow(senderLink, inlineMovingId).locator('[data-table-row-action-trigger]');
  const edgeOf = async (link: string, id: string) => {
    const receiver = localRow(link, id);
    await receiver.scrollIntoViewIfNeeded();
    const bounds = await receiver.boundingBox();
    assert.ok(bounds);
    return { receiver, targetPosition: { x: 70, y: Math.floor(bounds.height) - 2 } };
  };
  const transferApi = `${databaseApi(relationSource)}/rows/move`;
  const transfers: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (entry.method() === 'POST' && /^\/api\/database\/[^/]+\/rows\/move(?:\/(?:undo|redo))?$/.test(path)) transfers.push(path);
  });
  const uidRows = (link: string) => inlineTable(link).locator('tr[data-row-id]').evaluateAll((rows) =>
    rows.map((entry) => entry.getAttribute('data-row-id')));

  const protectedEdge = await edgeOf(protectedLink, inlineTail);
  await inlineHandle.dragTo(protectedEdge.receiver, { targetPosition: protectedEdge.targetPosition });
  assert.equal(await localRow(senderLink, inlineMovingId).count(), 1);
  assert.deepEqual(transfers, []);

  const validEdge = await edgeOf(receiverLink, inlineAnchor);
  const transfer = async (path: string, action: () => Promise<void>) => {
    const [reply] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === path && entry.request().method() === 'POST'), action(),
    ]);
    assert.ok(reply.ok(), await reply.text());
    return reply;
  };
  const dropped = await transfer(transferApi, () => inlineHandle.dragTo(validEdge.receiver, { targetPosition: validEdge.targetPosition }));
  assert.deepEqual(dropped.request().postDataJSON(), {
    rowIds: [inlineMovingId], destination: { kind: 'database', databaseId: relationTarget.id },
    placement: { viewId: receiverLink, linked: true, rowId: inlineAnchor, position: 'after' },
  });
  const droppedRow = await dropped.json() as DatabaseRowMoveResult;
  assert.deepEqual(droppedRow.rows, [{ sourceRowId: inlineMovingId, rowId: inlineMovingId, pageId: relationPageId }]);
  assert.ok(droppedRow.undoId);

  const verifyInlineHistory = async (moved: boolean) => {
    await localRow(moved ? receiverLink : senderLink, inlineMovingId).waitFor();
    await localRow(moved ? senderLink : receiverLink, inlineMovingId).waitFor({ state: 'detached' });
    assert.equal(page.url(), inlinePath);
    assert.deepEqual(await uidRows(receiverLink), moved ? [inlineAnchor, inlineMovingId, inlineTail] : [inlineAnchor, inlineTail]);
    assert.deepEqual(await uidRows(protectedLink), [inlineTail]);
    const [origin, receiver, peer, savedSender, savedReceiver, savedProtected, movedPage] = await Promise.all([
      readDb(relationSource), readDb(relationTarget), readDb(relationPeer), inlineView(senderLink),
      inlineView(receiverLink), inlineView(protectedLink), readBody(relationPageId, inlineBody),
    ]);
    const present = (moved ? receiver : origin).rows.find(({ id }) => id === inlineMovingId);
    assert.equal(present?.pageId, relationPageId);
    assert.equal([...origin.rows, ...receiver.rows].filter(({ pageId }) => pageId === relationPageId).length, 1);
    assert.deepEqual(present?.cells.paired, ['relation-peer']);
    assert.equal(movedPage.parentId, moved ? relationTarget.id : relationSource.id);
    assert.deepEqual(peer.rows[0]?.cells[sourceInverse] ?? [], moved ? [] : [inlineMovingId]);
    assert.deepEqual(peer.rows[0]?.cells[targetInverse] ?? [], moved ? [inlineMovingId] : []);
    assert.deepEqual(origin.views, originNativeViews);
    assert.deepEqual(receiver.views, receiverNativeViews);
    assert.deepEqual(savedSender, senderView);
    assert.deepEqual(savedProtected, protectedView);
    assert.deepEqual(savedReceiver, { ...receiverView, rowOrder: moved ? [inlineAnchor, inlineMovingId, inlineTail] : [inlineAnchor, inlineTail] });
  };
  await verifyInlineHistory(true);
  const historyCell = localRow(senderLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const undone = await transfer(`${transferApi}/undo`, () => historyCell.press('ControlOrMeta+z'));
  assert.deepEqual(undone.request().postDataJSON(), { undoId: droppedRow.undoId });
  const inlineUndo = await undone.json() as DatabaseRowMoveUndoResult;
  assert.deepEqual(inlineUndo.restoredIds, [inlineMovingId]);
  assert.ok(inlineUndo.redoId);
  await verifyInlineHistory(false);
  const redone = await transfer(`${transferApi}/redo`, () => historyCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(redone.request().postDataJSON(), { redoId: inlineUndo.redoId });
  await verifyInlineHistory(true);
  await page.reload();
  await verifyInlineHistory(true);
  assert.deepEqual(transfers, [transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
  console.log('Verified cross-source inline row edge placement, independent views, canonical body and backlinks, and one keyboard Undo/Redo request each.');

  stage = 'dropping a row on the New Page button of a genuinely empty linked table';
  const emptyHost = await makePage('빈 인라인 표로 옮기는 문서');
  const emptyTarget = await makePage('행이 없는 받는 데이터 소스', { type: 'database' });
  const emptyMovingId = 'inline-empty-target-row';
  const emptyMovingTitle = '빈 표로 옮길 원래 항목';
  const emptyMovingBody = '빈 표로 옮겨도 그대로 읽을 원래 본문';
  await mutate(relationSource, { type: 'row.add', row: {
    id: emptyMovingId, cells: { title: emptyMovingTitle }, createdAt: now, updatedAt: now,
  } });
  const { pageId: emptyMovingPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${emptyMovingId}/page`);
  await saveBody(emptyMovingPageId, emptyMovingBody);
  const emptySenderLink = await createInlineTable(emptyHost, relationSource, '빈 표로 옮길 원본 보기');
  const emptyReceiverLink = await createInlineTable(emptyHost, emptyTarget, '행 없는 받는 보기');
  const emptyHostUrl = `${origin}/${emptyHost.id}`;
  await page.goto(emptyHostUrl);
  const emptyAddButton = inlineTable(emptyReceiverLink).locator('tr.qdb-new-row button.qdb-add-row');
  await emptyAddButton.waitFor();
  assert.equal(await emptyAddButton.evaluate((button) => button.getBoundingClientRect().height), 5 * 37);
  assert.deepEqual((await readDb(emptyTarget)).rows, []);
  assert.deepEqual(await uidRows(emptyReceiverLink), []);
  const transferCount = transfers.length;
  const emptyGrip = localRow(emptySenderLink, emptyMovingId).locator('[data-table-row-action-trigger]');
  const dropIntoEmpty = await transfer(transferApi, () => emptyGrip.dragTo(emptyAddButton));
  assert.deepEqual(dropIntoEmpty.request().postDataJSON(), {
    rowIds: [emptyMovingId], destination: { kind: 'database', databaseId: emptyTarget.id },
    placement: { viewId: emptyReceiverLink, linked: true, position: 'last' },
  });
  const emptyReceipt = await dropIntoEmpty.json() as DatabaseRowMoveResult;
  assert.deepEqual(emptyReceipt.rows, [{ sourceRowId: emptyMovingId, rowId: emptyMovingId, pageId: emptyMovingPageId }]);
  assert.ok(emptyReceipt.undoId);

  const verifyEmptyTarget = async (moved: boolean) => {
    const [present, absent] = moved ? [emptyReceiverLink, emptySenderLink] : [emptySenderLink, emptyReceiverLink];
    await localRow(present, emptyMovingId).getByText(emptyMovingTitle, { exact: true }).waitFor();
    await localRow(absent, emptyMovingId).waitFor({ state: 'detached' });
    assert.equal(page.url(), emptyHostUrl);
    assert.deepEqual(await uidRows(emptyReceiverLink), moved ? [emptyMovingId] : []);
    assert.deepEqual((await readDb(emptyTarget)).rows.map(({ id, pageId }) => ({ id, pageId })),
      moved ? [{ id: emptyMovingId, pageId: emptyMovingPageId }] : []);
    assert.equal((await readBody(emptyMovingPageId, emptyMovingBody)).parentId, moved ? emptyTarget.id : relationSource.id);
  };
  await verifyEmptyTarget(true);
  const emptyHistoryCell = localRow(emptySenderLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const undoIntoEmpty = await transfer(`${transferApi}/undo`, () => emptyHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(undoIntoEmpty.request().postDataJSON(), { undoId: emptyReceipt.undoId });
  const emptyUndo = await undoIntoEmpty.json() as DatabaseRowMoveUndoResult;
  assert.ok(emptyUndo.redoId);
  await verifyEmptyTarget(false);
  const redoIntoEmpty = await transfer(`${transferApi}/redo`, () => emptyHistoryCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(redoIntoEmpty.request().postDataJSON(), { redoId: emptyUndo.redoId });
  await verifyEmptyTarget(true);
  await page.reload();
  await verifyEmptyTarget(true);
  assert.deepEqual(transfers.slice(transferCount), [transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
  console.log('Verified the empty linked table add-row drop, preserved page identity and body, and keyboard Undo/Redo.');

  stage = 'dropping a row into an empty table with sorting and no filters';
  const emptySortedTarget = await makePage('정렬만 적용한 빈 데이터 소스', { type: 'database' });
  const emptySortedRowId = 'inline-empty-sorted-row';
  const emptySortedTitle = '정렬된 빈 표로 옮길 항목';
  const emptySortedSorts = [{ propertyId: 'title', direction: 'asc' as const }];
  await mutate(relationSource, { type: 'row.add', row: {
    id: emptySortedRowId, cells: { title: emptySortedTitle }, createdAt: now, updatedAt: now,
  } });
  const { pageId: emptySortedPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${emptySortedRowId}/page`);
  await saveBody(emptySortedPageId, emptyMovingBody);
  const emptySortedLink = await createInlineTable(emptyHost, emptySortedTarget, '정렬된 빈 보기', { sorts: emptySortedSorts });
  await page.reload();
  const emptySortedGrip = localRow(emptySenderLink, emptySortedRowId).locator('[data-table-row-action-trigger]');
  const emptySortedAdd = inlineTable(emptySortedLink).locator('tr.qdb-new-row .qdb-add-row');
  await emptySortedAdd.waitFor();
  const verifyEmptySortedMove = async (sorts: DbData['views'][number]['sorts']) => {
    await localRow(emptySortedLink, emptySortedRowId).getByText(emptySortedTitle, { exact: true }).waitFor();
    await localRow(emptySenderLink, emptySortedRowId).waitFor({ state: 'detached' });
    const saved = await inlineView(emptySortedLink);
    assert.deepEqual(saved.sorts, sorts);
    assert.deepEqual(saved.filters, []);
    assert.deepEqual(saved.rowOrder, [emptySortedRowId]);
    assert.equal((await readBody(emptySortedPageId, emptyMovingBody)).parentId, emptySortedTarget.id);
  };
  const emptySortedPrompt = page.getByRole('dialog', { name: '정렬을 제거하시겠습니까?' });
  const sortedDropIntoEmpty = await transfer(transferApi, () => emptySortedGrip.dragTo(emptySortedAdd));
  assert.deepEqual(sortedDropIntoEmpty.request().postDataJSON().placement, {
    viewId: emptySortedLink, linked: true, position: 'last',
  });
  const emptySortedReceipt = await sortedDropIntoEmpty.json() as DatabaseRowMoveResult;
  assert.deepEqual(emptySortedReceipt.rows, [{ sourceRowId: emptySortedRowId, rowId: emptySortedRowId, pageId: emptySortedPageId }]);
  await emptySortedPrompt.waitFor();
  await verifyEmptySortedMove(emptySortedSorts);
  await emptySortedPrompt.getByRole('button', { name: '제거하지 않음', exact: true }).click();
  await emptySortedPrompt.waitFor({ state: 'hidden' });
  await verifyEmptySortedMove(emptySortedSorts);
  const emptySortedUndo = await transfer(`${transferApi}/undo`, () => emptyHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(emptySortedUndo.request().postDataJSON(), { undoId: emptySortedReceipt.undoId });
  await emptySortedAdd.waitFor();
  assert.deepEqual((await readDb(emptySortedTarget)).rows, []);
  await transfer(transferApi, () => emptySortedGrip.dragTo(emptySortedAdd));
  await emptySortedPrompt.getByRole('button', { name: '제거', exact: true }).click();
  await emptySortedPrompt.waitFor({ state: 'hidden' });
  await page.reload();
  await verifyEmptySortedMove([]);
  console.log('Verified drops into a sorted empty table without filters preserve row identity under both sort choices.');

  stage = 'dropping a row into an empty Status group in a sorted table';
  const emptyGroupedHost = await makePage('정렬된 빈 상태 그룹이 있는 문서');
  const emptyGroupedTarget = await makePage('정렬된 빈 상태 그룹 데이터 소스', { type: 'database' });
  const emptyGroupProperty = 'empty-sorted-group-phase';
  const completeOption = 'empty-group-done';
  await mutate(emptyGroupedTarget, { type: 'property.add', property: {
    id: emptyGroupProperty, name: '작업 단계', type: 'status', options: [
      { id: 'empty-group-todo', name: '시작 전', color: 'gray', statusCategory: 'todo' },
      { id: completeOption, name: '완료', color: 'green', statusCategory: 'complete' },
    ],
  } });
  const emptyGroupedFrom = await createInlineTable(emptyGroupedHost, emptySortedTarget, '빈 상태 그룹으로 옮길 원본 보기');
  const groupSettingsPatch = {
    groupBy: emptyGroupProperty, groupSettings: { propertyId: emptyGroupProperty, mode: 'exact' as const, hideEmpty: true },
    sorts: emptySortedSorts,
  };
  const groupedNativeId = (await readDb(emptyGroupedTarget)).defaultViewId;
  await mutate(emptyGroupedTarget, { type: 'view.update', id: groupedNativeId, patch: groupSettingsPatch });
  const emptyGroupedLink = await createInlineTable(emptyGroupedHost, emptyGroupedTarget, '정렬된 빈 상태 그룹 보기', groupSettingsPatch);
  const groupPanel = page.getByRole('dialog', { name: '보기 설정' });
  await page.goto(`${origin}/${emptyGroupedTarget.id}`);
  await page.getByRole('button', { name: '그룹 편집하기', exact: true }).click();
  await groupPanel.getByRole('heading', { name: '그룹화', exact: true }).waitFor();
  assert.ok(await groupPanel.getByLabel('빈 그룹 숨기기', { exact: true }).isChecked());
  await page.keyboard.press('Escape');
  await groupPanel.waitFor({ state: 'hidden' });
  await page.goto(`${origin}/${emptyGroupedHost.id}`);
  const emptyGroupView = inlineTable(emptyGroupedLink);
  const editGroups = emptyGroupView.getByRole('button', { name: '그룹 편집하기', exact: true });
  await editGroups.waitFor();
  assert.equal(await emptyGroupView.locator('thead').count(), 0);
  const checkEmptyActions = async (scope: typeof emptyGroupView) => {
    const actions = scope.locator('.qdb-table-empty-actions');
    const bounds = await actions.evaluate((element) => {
      const [edit, add] = Array.from(element.children, (child) => child.getBoundingClientRect());
      const area = element.parentElement!.getBoundingClientRect();
      return [area.height, edit.height, add.height, add.left - edit.right,
        Math.round((edit.left + add.right - area.left - area.right) / 2)];
    });
    assert.deepEqual(bounds, [72, 28, 28, 12, 0]);
  };
  await checkEmptyActions(emptyGroupView);
  assert.equal(await emptyGroupView.locator('tbody[data-group-key]').count(), 0);
  await editGroups.click();
  await groupPanel.getByRole('heading', { name: '그룹화', exact: true }).waitFor();
  assert.equal(await groupPanel.evaluate((panel) => panel.getBoundingClientRect().width), 290);
  const groupOptions = groupPanel.locator('.qdb-group-setting-list > li');
  const optionOrder = () => groupOptions.evaluateAll((items) => items.map((item) => item.getAttribute('data-group-key')));
  const originalOrder = await optionOrder();
  assert.equal(originalOrder.length, 2);
  await groupOptions.first().locator('.qdb-group-grip').dragTo(groupOptions.last());
  await groupPanel.locator('fieldset:not([disabled])').waitFor();
  assert.deepEqual(await optionOrder(), originalOrder.reverse());
  await groupPanel.getByLabel('빈 그룹 숨기기', { exact: true }).uncheck();
  await editGroups.waitFor({ state: 'hidden' });
  assert.ok(await groupPanel.isVisible());
  await groupPanel.getByRole('button', { name: '닫기', exact: true }).click();
  await groupPanel.waitFor({ state: 'hidden' });
  await editGroups.waitFor({ state: 'hidden' });
  assert.equal((await inlineView(emptyGroupedLink)).groupSettings?.hideEmpty, false);
  assert.equal((await readDb(emptyGroupedTarget)).views.find(({ id }) => id === groupedNativeId)?.groupSettings?.hideEmpty, true);
  await page.reload();
  const completeGroupKey = `value:${JSON.stringify(completeOption)}`;
  const completeGroup = inlineTable(emptyGroupedLink).locator(`tbody[data-group-key='${completeGroupKey}']`);
  const completeGroupAdd = completeGroup.locator('tr.qdb-new-row .qdb-add-row');
  const groupedGripInEmptyTable = localRow(emptyGroupedFrom, emptySortedRowId).locator('[data-table-row-action-trigger]');
  await completeGroupAdd.waitFor();
  const emptyGroupedTransfer = await transfer(`${databaseApi(emptySortedTarget)}/rows/move`, () =>
    groupedGripInEmptyTable.dragTo(completeGroupAdd));
  assert.deepEqual(emptyGroupedTransfer.request().postDataJSON().placement, {
    viewId: emptyGroupedLink, linked: true, position: 'last',
    group: { propertyId: emptyGroupProperty, key: completeGroupKey },
  });
  const completedRow = completeGroup.locator(`tr[data-row-id="${emptySortedRowId}"]`);
  await emptySortedPrompt.waitFor();
  await completedRow.getByText(emptySortedTitle, { exact: true }).waitFor();
  await completedRow.getByText('완료', { exact: true }).waitFor();
  await emptySortedPrompt.getByRole('button', { name: '제거하지 않음', exact: true }).click();
  await emptySortedPrompt.waitFor({ state: 'hidden' });
  await page.reload();
  await completedRow.getByText('완료', { exact: true }).waitFor();
  assert.deepEqual((await inlineView(emptyGroupedLink)).sorts, emptySortedSorts);
  assert.equal((await readBody(emptySortedPageId, emptyMovingBody)).parentId, emptyGroupedTarget.id);
  console.log('Verified a drop into an empty sorted Status group assigns the selected status before the sort prompt.');

  stage = 'moving a row into a sorted linked table before deciding whether to clear its sort';
  const sortedInlineHost = await makePage('정렬된 인라인 표로 옮기는 문서');
  const sortedInlineTarget = await makePage('정렬만 적용한 받는 데이터 소스', { type: 'database' });
  const sortedIncomingId = 'inline-sorted-incoming';
  const sortedSecondId = 'inline-sorted-second';
  const sortedAnchorId = 'inline-sorted-anchor';
  const sortedTailId = 'inline-sorted-tail';
  const sortedIncomingTitle = 'A 들어오는 항목';
  const sortedIncomingBody = '정렬된 표로 옮겨도 유지되는 본문';
  const sortedSecondBody = '정렬 제거 뒤에도 유지되는 본문';
  for (const [database, id, title] of [
    [relationSource, sortedIncomingId, sortedIncomingTitle],
    [relationSource, sortedSecondId, 'B 이어서 들어오는 항목'],
    [sortedInlineTarget, sortedAnchorId, 'M 기준 항목'],
    [sortedInlineTarget, sortedTailId, 'Z 마지막 항목'],
  ] as const) await mutate(database, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  const { pageId: sortedIncomingPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${sortedIncomingId}/page`);
  await saveBody(sortedIncomingPageId, sortedIncomingBody);
  const { pageId: sortedSecondPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${sortedSecondId}/page`);
  await saveBody(sortedSecondPageId, sortedSecondBody);
  const sortedSourceLink = await createInlineTable(sortedInlineHost, relationSource, '정렬 표로 옮기는 원본');
  const inlineSorts = [{ propertyId: 'title', direction: 'asc' as const }];
  const sortedReceiverLink = await createInlineTable(sortedInlineHost, sortedInlineTarget, '정렬만 적용한 받는 보기', {
    sorts: inlineSorts, rowOrder: [sortedTailId, sortedAnchorId],
  });
  const sortedInlineUrl = `${origin}/${sortedInlineHost.id}`;
  await page.goto(sortedInlineUrl);
  await localRow(sortedReceiverLink, sortedAnchorId).waitFor();
  assert.deepEqual(await uidRows(sortedReceiverLink), [sortedAnchorId, sortedTailId]);
  const sortedTransferCount = transfers.length;
  const sortedPrompt = page.getByRole('dialog', { name: '정렬을 제거하시겠습니까?', exact: true });
  const dropOnSortedAnchor = async (rowId: string, pageId: string) => {
    const grip = localRow(sortedSourceLink, rowId).locator('[data-table-row-action-trigger]');
    const { receiver, targetPosition } = await edgeOf(sortedReceiverLink, sortedAnchorId);
    const response = await transfer(transferApi, () => grip.dragTo(receiver, { targetPosition }));
    assert.deepEqual(response.request().postDataJSON(), {
      rowIds: [rowId], destination: { kind: 'database', databaseId: sortedInlineTarget.id },
      placement: { viewId: sortedReceiverLink, linked: true, rowId: sortedAnchorId, position: 'after' },
    });
    const receipt = await response.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: rowId, rowId, pageId }]);
    await sortedPrompt.waitFor();
  };
  await dropOnSortedAnchor(sortedIncomingId, sortedIncomingPageId);
  const verifyKeptSort = async () => {
    await localRow(sortedReceiverLink, sortedIncomingId).waitFor();
    await localRow(sortedSourceLink, sortedIncomingId).waitFor({ state: 'detached' });
    assert.deepEqual(await uidRows(sortedReceiverLink), [sortedIncomingId, sortedAnchorId, sortedTailId]);
    assert.deepEqual((await inlineView(sortedReceiverLink)).sorts, inlineSorts);
    assert.equal((await readBody(sortedIncomingPageId, sortedIncomingBody)).parentId, sortedInlineTarget.id);
    assert.equal(page.url(), sortedInlineUrl);
  };
  await verifyKeptSort();
  await sortedPrompt.getByRole('button', { name: '제거하지 않음', exact: true }).click();
  await sortedPrompt.waitFor({ state: 'hidden' });
  await page.reload();
  await verifyKeptSort();
  assert.deepEqual(transfers.slice(sortedTransferCount), [transferApi]);

  await dropOnSortedAnchor(sortedSecondId, sortedSecondPageId);
  await localRow(sortedReceiverLink, sortedSecondId).waitFor();
  assert.deepEqual(await uidRows(sortedReceiverLink), [sortedIncomingId, sortedSecondId, sortedAnchorId, sortedTailId]);
  assert.deepEqual((await inlineView(sortedReceiverLink)).sorts, inlineSorts);
  await sortedPrompt.getByRole('button', { name: '제거', exact: true }).click();
  await sortedPrompt.waitFor({ state: 'hidden' });
  const sortedReceiverRows = [sortedIncomingId, sortedAnchorId, sortedSecondId, sortedTailId];
  await page.waitForFunction(({ id, rows }) => {
    const actual = [...globalThis.document.querySelectorAll(`#linked-${id} tr[data-row-id]`)]
      .map((entry) => entry.getAttribute('data-row-id'));
    return actual.join(',') === rows.join(',');
  }, { id: sortedReceiverLink, rows: sortedReceiverRows });
  const savedManualReceiver = await inlineView(sortedReceiverLink);
  assert.deepEqual(savedManualReceiver.sorts, []);
  assert.deepEqual(savedManualReceiver.rowOrder, sortedReceiverRows);
  assert.equal((await readBody(sortedSecondPageId, sortedSecondBody)).parentId, sortedInlineTarget.id);
  await page.reload();
  await localRow(sortedReceiverLink, sortedSecondId).waitFor();
  assert.deepEqual(await uidRows(sortedReceiverLink), sortedReceiverRows);
  assert.equal(page.url(), sortedInlineUrl);
  assert.deepEqual(transfers.slice(sortedTransferCount), [transferApi, transferApi]);
  console.log('Verified cross-source drops precede sort confirmation, keeping sort preserves visible order, and removing it moves only the dropped row within the visibly sorted stationary rows.');

  stage = 'moving into a linked Title-filtered table while keeping or removing its sort';
  const titleNeedle = 'receiver';
  const combinedHost = await makePage('정렬과 이름 필터로 항목을 받는 인라인 표 문서');
  const combinedReceiver = await makePage('정렬과 이름 필터가 있는 데이터 소스', { type: 'database' });
  const combinedAnchor = 'inline-combined-anchor';
  const combinedTail = 'inline-combined-tail';
  const combinedHidden = 'inline-combined-hidden';
  for (const [id, title] of [
    [combinedAnchor, `M ${titleNeedle} 기준 항목`],
    [combinedTail, `Z ${titleNeedle} 마지막 항목`],
    [combinedHidden, 'P 이름 필터로 숨겨진 기존 항목'],
  ]) await mutate(combinedReceiver, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  const prepareCombinedRow = async (id: string, title: string) => {
    const body = `${title}에서 보존할 본문`;
    await mutate(relationSource, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
    const { pageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${id}/page`);
    await saveBody(pageId, body);
    return { id, title, adaptedTitle: title + titleNeedle, body, pageId };
  };
  const combinedKept = await prepareCombinedRow('inline-combined-keep', 'A 정렬을 유지할 항목');
  const combinedManual = await prepareCombinedRow('inline-combined-remove', 'B 정렬을 제거할 항목');
  const combinedSenderLink = await createInlineTable(combinedHost, relationSource, '정렬과 이름 필터로 옮길 원본 표');
  const combinedFilters = [{ id: 'inline-combined-title', propertyId: 'title', operator: 'contains' as const, value: titleNeedle }];
  const combinedReceiverLink = await createInlineTable(combinedHost, combinedReceiver, '정렬과 이름 필터가 적용된 받는 표', {
    filters: combinedFilters, sorts: inlineSorts, rowOrder: [combinedTail, combinedHidden, combinedAnchor],
  });
  const combinedUrl = `${origin}/${combinedHost.id}`;
  const hiddenBefore = (await readDb(combinedReceiver)).rows.find(({ id }) => id === combinedHidden);
  assert.ok(hiddenBefore);
  await page.goto(combinedUrl);
  await localRow(combinedReceiverLink, combinedAnchor).waitFor();
  assert.deepEqual(await uidRows(combinedReceiverLink), [combinedAnchor, combinedTail]);
  const combinedOffset = transfers.length;
  const dropCombinedRow = async (incoming: typeof combinedKept) => {
    const { receiver, targetPosition } = await edgeOf(combinedReceiverLink, combinedAnchor);
    const handle = localRow(combinedSenderLink, incoming.id).locator('[data-table-row-action-trigger]');
    const response = await transfer(transferApi, () => handle.dragTo(receiver, { targetPosition }));
    assert.deepEqual(response.request().postDataJSON(), {
      rowIds: [incoming.id], destination: { kind: 'database', databaseId: combinedReceiver.id },
      placement: { viewId: combinedReceiverLink, linked: true, rowId: combinedAnchor, position: 'after', titleContains: titleNeedle },
    });
    const receipt = await response.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: incoming.id, rowId: incoming.id, pageId: incoming.pageId }]);
    assert.ok(receipt.undoId);
    await sortedPrompt.waitFor();
    return receipt;
  };
  const verifyCombinedRow = async (incoming: typeof combinedKept, moved: boolean, order: string[], sorted = true) => {
    const title = moved ? incoming.adaptedTitle : incoming.title;
    await localRow(moved ? combinedReceiverLink : combinedSenderLink, incoming.id).getByText(title, { exact: true }).waitFor();
    await localRow(moved ? combinedSenderLink : combinedReceiverLink, incoming.id).waitFor({ state: 'detached' });
    assert.deepEqual(await uidRows(combinedReceiverLink), order);
    const [originData, receiverData, view, documentPage] = await Promise.all([
      readDb(relationSource), readDb(combinedReceiver), inlineView(combinedReceiverLink), readBody(incoming.pageId, incoming.body),
    ]);
    const row = (moved ? receiverData : originData).rows.find(({ id }) => id === incoming.id);
    assert.equal(row?.pageId, incoming.pageId);
    assert.equal(row?.cells.title, title);
    assert.equal(documentPage.title, title);
    assert.equal(documentPage.parentId, moved ? combinedReceiver.id : relationSource.id);
    assert.equal([...originData.rows, ...receiverData.rows].filter(({ pageId }) => pageId === incoming.pageId).length, 1);
    assert.deepEqual(receiverData.rows.find(({ id }) => id === combinedHidden), hiddenBefore);
    assert.deepEqual(view.filters, combinedFilters);
    assert.deepEqual(view.sorts, sorted ? inlineSorts : []);
    assert.equal(view.rowOrder?.filter((id) => id === combinedHidden).length, 1);
    if (!sorted) assert.deepEqual(view.rowOrder?.filter((id) => id !== combinedHidden), order);
    assert.equal(page.url(), combinedUrl);
  };

  const combinedReceipt = await dropCombinedRow(combinedKept);
  const combinedSortedOrder = [combinedKept.id, combinedAnchor, combinedTail];
  await verifyCombinedRow(combinedKept, true, combinedSortedOrder);
  await sortedPrompt.getByRole('button', { name: '제거하지 않음', exact: true }).click();
  await sortedPrompt.waitFor({ state: 'hidden' });
  const combinedHistoryCell = localRow(combinedSenderLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const combinedUndo = await transfer(`${transferApi}/undo`, () => combinedHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(combinedUndo.request().postDataJSON(), { undoId: combinedReceipt.undoId });
  const combinedUndone = await combinedUndo.json() as DatabaseRowMoveUndoResult;
  assert.ok(combinedUndone.redoId);
  await verifyCombinedRow(combinedKept, false, [combinedAnchor, combinedTail]);
  const combinedRedo = await transfer(`${transferApi}/redo`, () => combinedHistoryCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(combinedRedo.request().postDataJSON(), { redoId: combinedUndone.redoId });
  await verifyCombinedRow(combinedKept, true, combinedSortedOrder);
  await page.reload();
  await verifyCombinedRow(combinedKept, true, combinedSortedOrder);

  await dropCombinedRow(combinedManual);
  await verifyCombinedRow(combinedManual, true, [combinedKept.id, combinedManual.id, combinedAnchor, combinedTail]);
  await sortedPrompt.getByRole('button', { name: '제거', exact: true }).click();
  await sortedPrompt.waitFor({ state: 'hidden' });
  const combinedManualOrder = [combinedKept.id, combinedAnchor, combinedManual.id, combinedTail];
  await page.waitForFunction(({ id, rows }) => {
    const actual = [...globalThis.document.querySelectorAll(`#linked-${id} tr[data-row-id]`)]
      .map((entry) => entry.getAttribute('data-row-id'));
    return actual.join(',') === rows.join(',');
  }, { id: combinedReceiverLink, rows: combinedManualOrder });
  await verifyCombinedRow(combinedManual, true, combinedManualOrder, false);
  await page.reload();
  await verifyCombinedRow(combinedManual, true, combinedManualOrder, false);
  assert.deepEqual(transfers.slice(combinedOffset), [transferApi, `${transferApi}/undo`, `${transferApi}/redo`, transferApi]);
  console.log('Verified the Title filter applies before sort confirmation and survives either sort choice with the original row and body.');

  stage = 'moving matching and nonmatching titles into an inline Title contains filter';
  const filteredInlineHost = await makePage('이름 필터가 있는 인라인 표 이동');
  const filteredInlineTarget = await makePage('이름 필터로 받는 데이터 소스', { type: 'database' });
  const matchingTitleRow = { id: 'inline-filter-matching', title: 'receiver가 포함된 원래 항목', body: '원래 제목과 함께 유지되는 본문' };
  const nonmatchingTitleRow = { id: 'inline-filter-nonmatching', title: '필터와 다른 원래 항목', body: '제목이 바뀌어도 유지되는 본문' };
  const adaptedTitle = `${nonmatchingTitleRow.title}${titleNeedle}`;
  const filterAnchorId = 'inline-filter-anchor';
  const filterTailId = 'inline-filter-tail';
  const filterHiddenId = 'inline-filter-hidden';
  const prepareFilteredRow = async ({ id, title, body }: typeof matchingTitleRow) => {
    await mutate(relationSource, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
    const { pageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${id}/page`);
    await saveBody(pageId, body);
    return { id, title, body, pageId };
  };
  const matching = await prepareFilteredRow(matchingTitleRow);
  const nonmatching = await prepareFilteredRow(nonmatchingTitleRow);
  for (const [id, title] of [
    [filterAnchorId, 'receiver 기준 항목'], [filterTailId, 'receiver 마지막 항목'], [filterHiddenId, '필터로 숨겨진 기존 항목'],
  ]) await mutate(filteredInlineTarget, { type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } });
  const filteredSourceLink = await createInlineTable(filteredInlineHost, relationSource, '제목 필터 이동 원본 보기');
  const titleContainsFilter = [{ id: 'inline-target-title-contains', propertyId: 'title', operator: 'contains', value: titleNeedle }] as const;
  const filteredReceiverLink = await createInlineTable(filteredInlineHost, filteredInlineTarget, '제목에 receiver가 포함된 보기', {
    filters: [...titleContainsFilter], rowOrder: [filterAnchorId, filterTailId, filterHiddenId],
  });
  const filteredHostUrl = `${origin}/${filteredInlineHost.id}`;
  await page.goto(filteredHostUrl);
  await localRow(filteredReceiverLink, filterAnchorId).waitFor();
  assert.deepEqual(await uidRows(filteredReceiverLink), [filterAnchorId, filterTailId]);
  const titleFilterTransferCount = transfers.length;

  const dropOnFilteredAnchor = async (record: typeof matching, anchorId: string) => {
    const grip = localRow(filteredSourceLink, record.id).locator('[data-table-row-action-trigger]');
    const { receiver, targetPosition } = await edgeOf(filteredReceiverLink, anchorId);
    const response = await transfer(transferApi, () => grip.dragTo(receiver, { targetPosition }));
    assert.deepEqual(response.request().postDataJSON(), {
      rowIds: [record.id], destination: { kind: 'database', databaseId: filteredInlineTarget.id },
      placement: { viewId: filteredReceiverLink, linked: true, rowId: anchorId, position: 'after', titleContains: titleNeedle },
    });
    const receipt = await response.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: record.id, rowId: record.id, pageId: record.pageId }]);
    return receipt;
  };
  const verifyFilteredMove = async (nonmatchingMoved: boolean) => {
    const destinationOrder = [filterAnchorId, matching.id, ...(nonmatchingMoved ? [nonmatching.id] : []), filterTailId];
    const nonmatchingTitle = nonmatchingMoved ? adaptedTitle : nonmatching.title;
    const nonmatchingParent = nonmatchingMoved ? filteredInlineTarget : relationSource;
    await localRow(filteredReceiverLink, matching.id).getByText(matching.title, { exact: true }).waitFor();
    await localRow(nonmatchingMoved ? filteredReceiverLink : filteredSourceLink, nonmatching.id)
      .getByText(nonmatchingTitle, { exact: true }).waitFor();
    await localRow(nonmatchingMoved ? filteredSourceLink : filteredReceiverLink, nonmatching.id).waitFor({ state: 'detached' });
    assert.deepEqual(await uidRows(filteredReceiverLink), destinationOrder);
    const [receiverView, sourceData, destinationData, matchingPage, nonmatchingPage] = await Promise.all([
      inlineView(filteredReceiverLink), readDb(relationSource), readDb(filteredInlineTarget),
      readBody(matching.pageId, matching.body), readBody(nonmatching.pageId, nonmatching.body),
    ]);
    assert.deepEqual(receiverView.filters, titleContainsFilter);
    assert.deepEqual(receiverView.rowOrder, [...destinationOrder, filterHiddenId]);
    assert.equal(matchingPage.title, matching.title);
    assert.equal(matchingPage.parentId, filteredInlineTarget.id);
    assert.equal(nonmatchingPage.title, nonmatchingTitle);
    assert.equal(nonmatchingPage.parentId, nonmatchingParent.id);
    for (const [record, title, table] of [
      [matching, matching.title, destinationData],
      [nonmatching, nonmatchingTitle, nonmatchingMoved ? destinationData : sourceData],
    ] as const) {
      assert.deepEqual(table.rows.filter(({ pageId }) => pageId === record.pageId).map(({ id, cells }) => [id, cells.title]),
        [[record.id, title]]);
      assert.equal([...sourceData.rows, ...destinationData.rows].filter(({ pageId }) => pageId === record.pageId).length, 1);
    }
    assert.equal(page.url(), filteredHostUrl);
  };
  await dropOnFilteredAnchor(matching, filterAnchorId);
  await verifyFilteredMove(false);
  const filteredReceipt = await dropOnFilteredAnchor(nonmatching, matching.id);
  assert.ok(filteredReceipt.undoId);
  await verifyFilteredMove(true);
  const titleHistoryCell = localRow(filteredSourceLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const titleUndoResponse = await transfer(`${transferApi}/undo`, () => titleHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(titleUndoResponse.request().postDataJSON(), { undoId: filteredReceipt.undoId });
  const titleUndo = await titleUndoResponse.json() as DatabaseRowMoveUndoResult;
  assert.ok(titleUndo.redoId);
  await verifyFilteredMove(false);
  const titleRedoResponse = await transfer(`${transferApi}/redo`, () => titleHistoryCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(titleRedoResponse.request().postDataJSON(), { redoId: titleUndo.redoId });
  await verifyFilteredMove(true);
  await page.reload();
  await verifyFilteredMove(true);
  assert.deepEqual(transfers.slice(titleFilterTransferCount), [transferApi, transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
  console.log('Verified inline Title contains transfers preserve matching titles, append the exact needle when needed, and rewind titles, placement, and identity with Undo/Redo.');

  stage = 'moving a row into a Status-grouped inline table without adopting the hovered group';
  const groupedInlineHost = await makePage('상태 그룹으로 옮기는 인라인 표 문서');
  const groupedInlineTarget = await makePage('상태 그룹을 가진 받는 데이터 소스', { type: 'database' });
  const groupedInverse = await pair(groupedInlineTarget, '상태 그룹 이동 뒤 연결');
  const groupedStatus = (id: string) => ({
    id, name: '이동 상태', type: 'status', options: [
      { id: `${id}-ready`, name: '시작 전', color: 'gray', statusCategory: 'todo' },
      { id: `${id}-active`, name: '진행 중', color: 'blue', statusCategory: 'inProgress' },
      { id: `${id}-done`, name: '완료', color: 'green', statusCategory: 'complete' },
    ],
  } satisfies DbProperty);
  const groupedSourceStatus = groupedStatus('grouped-source-status');
  const groupedTargetStatus = groupedStatus('grouped-target-status');
  const [originalStatus] = groupedSourceStatus.options;
  const [retainedStatus, hoveredStatus] = groupedTargetStatus.options;
  await mutate(relationSource, { type: 'property.add', property: groupedSourceStatus });
  await mutate(groupedInlineTarget, { type: 'property.add', property: groupedTargetStatus });
  const groupedMovingId = 'inline-grouped-moving';
  const groupedMovingTitle = '시작 전 상태를 유지하는 항목';
  const groupedMovingBody = '상태 그룹 사이에서 옮겨도 유지되는 본문';
  const groupedReadyId = 'inline-grouped-ready';
  const groupedAnchorId = 'inline-grouped-anchor';
  const groupedTailId = 'inline-grouped-tail';
  await mutate(relationSource, { type: 'row.add', row: {
    id: groupedMovingId, cells: { title: groupedMovingTitle, [groupedSourceStatus.id]: originalStatus.id, paired: ['relation-peer'] },
    createdAt: now, updatedAt: now,
  } });
  for (const [id, title, option] of [
    [groupedReadyId, '시작 전 기존 행', retainedStatus],
    [groupedAnchorId, '진행 중 기준 행', hoveredStatus],
    [groupedTailId, '진행 중 다음 행', hoveredStatus],
  ] as const) await mutate(groupedInlineTarget, { type: 'row.add', row: {
    id, cells: { title, [groupedTargetStatus.id]: option.id }, createdAt: now, updatedAt: now,
  } });
  const { pageId: groupedMovingPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${groupedMovingId}/page`);
  await saveBody(groupedMovingPageId, groupedMovingBody);
  const groupedSenderLink = await createInlineTable(groupedInlineHost, relationSource, '원래 상태가 있는 표');
  const groupedReceiverLink = await createInlineTable(groupedInlineHost, groupedInlineTarget, '상태 그룹으로 받는 표', {
    groupBy: groupedTargetStatus.id, groupSettings: { propertyId: groupedTargetStatus.id, mode: 'exact', hideEmpty: false },
    rowOrder: [groupedReadyId, groupedAnchorId, groupedTailId],
  });
  const groupedSavedView = await inlineView(groupedReceiverLink);
  const groupedInlineUrl = `${origin}/${groupedInlineHost.id}`;
  const bucketKey = (optionId: string) => `value:${JSON.stringify(optionId)}`;
  const targetBucket = (optionId: string) => inlineTable(groupedReceiverLink).locator(`tbody[data-group-key='${bucketKey(optionId)}']`);
  const bucketRowIds = (optionId: string) => targetBucket(optionId).locator('tr[data-row-id]').evaluateAll((rows) =>
    rows.map((entry) => entry.getAttribute('data-row-id')));
  await page.goto(groupedInlineUrl);
  await targetBucket(hoveredStatus.id).locator(`tr[data-row-id="${groupedAnchorId}"]`).waitFor();
  const groupedTransferCount = transfers.length;
  const groupedGrip = localRow(groupedSenderLink, groupedMovingId).locator('[data-table-row-action-trigger]');
  const groupedEdge = await edgeOf(groupedReceiverLink, groupedAnchorId);
  const groupedDrop = await transfer(transferApi, () => groupedGrip.dragTo(groupedEdge.receiver, { targetPosition: groupedEdge.targetPosition }));
  assert.deepEqual(groupedDrop.request().postDataJSON(), {
    rowIds: [groupedMovingId], destination: { kind: 'database', databaseId: groupedInlineTarget.id },
    placement: { viewId: groupedReceiverLink, linked: true, rowId: groupedAnchorId, position: 'after',
      group: { propertyId: groupedTargetStatus.id, key: bucketKey(hoveredStatus.id) } },
  });
  const groupedReceipt = await groupedDrop.json() as DatabaseRowMoveResult;
  assert.deepEqual(groupedReceipt.rows, [{ sourceRowId: groupedMovingId, rowId: groupedMovingId, pageId: groupedMovingPageId }]);
  assert.ok(groupedReceipt.undoId);

  const verifyGroupedMove = async (moved: boolean) => {
    await localRow(moved ? groupedReceiverLink : groupedSenderLink, groupedMovingId).getByText(groupedMovingTitle, { exact: true }).waitFor();
    await localRow(moved ? groupedSenderLink : groupedReceiverLink, groupedMovingId).waitFor({ state: 'detached' });
    assert.deepEqual(await bucketRowIds(hoveredStatus.id), [groupedAnchorId, groupedTailId]);
    assert.deepEqual(new Set(await bucketRowIds(retainedStatus.id)), new Set(moved ? [groupedReadyId, groupedMovingId] : [groupedReadyId]));
    const [rowData, receiverView, peer, rowPage] = await Promise.all([
      readDb(moved ? groupedInlineTarget : relationSource), inlineView(groupedReceiverLink), readDb(relationPeer),
      readBody(groupedMovingPageId, groupedMovingBody),
    ]);
    const transferred = rowData.rows.find(({ id }) => id === groupedMovingId);
    assert.equal(transferred?.pageId, groupedMovingPageId);
    assert.equal(transferred?.cells[moved ? groupedTargetStatus.id : groupedSourceStatus.id], moved ? retainedStatus.id : originalStatus.id);
    assert.deepEqual(transferred?.cells.paired, ['relation-peer']);
    assert.equal(rowPage.parentId, moved ? groupedInlineTarget.id : relationSource.id);
    assert.deepEqual(peer.rows[0]?.cells[sourceInverse] ?? [], moved ? [] : [groupedMovingId]);
    assert.deepEqual(peer.rows[0]?.cells[groupedInverse] ?? [], moved ? [groupedMovingId] : []);
    assert.equal(receiverView.groupBy, groupedSavedView.groupBy);
    assert.deepEqual(receiverView.groupSettings, groupedSavedView.groupSettings);
    assert.equal(page.url(), groupedInlineUrl);
  };
  await verifyGroupedMove(true);
  const groupHistoryCell = localRow(groupedSenderLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const groupUndoResponse = await transfer(`${transferApi}/undo`, () => groupHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(groupUndoResponse.request().postDataJSON(), { undoId: groupedReceipt.undoId });
  const groupUndo = await groupUndoResponse.json() as DatabaseRowMoveUndoResult;
  assert.ok(groupUndo.redoId);
  await verifyGroupedMove(false);
  const groupRedoResponse = await transfer(`${transferApi}/redo`, () => groupHistoryCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(groupRedoResponse.request().postDataJSON(), { redoId: groupUndo.redoId });
  await verifyGroupedMove(true);
  await page.reload();
  await verifyGroupedMove(true);
  assert.deepEqual(transfers.slice(groupedTransferCount), [transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
  console.log('Verified a cross-source Status-group edge preserves the moved row status, identity, body and backlinks through Undo/Redo and reload.');

  stage = 'moving an inline row beneath an anchor in a different Select group';
  const selectInlineHost = await makePage('선택 그룹으로 옮기는 인라인 표 문서');
  const selectInlineTarget = await makePage('선택 그룹을 가진 받는 데이터 소스', { type: 'database' });
  const groupedSelect = (id: string) => ({
    id, name: '이동 분류', type: 'select', options: [
      { id: `${id}-blue`, name: 'Quilt Blue', color: 'blue' },
      { id: `${id}-green`, name: 'Quilt Green', color: 'green' },
    ],
  } satisfies DbProperty);
  const sourceSelectBase = groupedSelect('inline-source-select');
  const sourceOrange = { id: 'inline-source-select-orange', name: 'Quilt Orange', color: 'orange' as const };
  const sourceSelect = { ...sourceSelectBase, options: [...sourceSelectBase.options, sourceOrange] };
  const receiverSelectBase = groupedSelect('inline-target-select');
  const receiverViolet = { id: 'inline-target-select-violet', name: 'Quilt Violet', color: 'purple' as const };
  const receiverTeal = { id: 'inline-target-select-teal', name: 'Quilt Teal', color: 'green' as const };
  const receiverSelect = { ...receiverSelectBase, options: [...receiverSelectBase.options, receiverViolet, receiverTeal] };
  const [receiverBlue, receiverGreen] = receiverSelectBase.options;
  const retainedMemoProperty = { id: 'inline-select-memo', name: '유지할 메모', type: 'text' } satisfies DbProperty;
  const retainedMemo = '선택 값과 별도로 보존할 속성';
  await mutate(relationSource, { type: 'property.add', property: sourceSelect });
  await mutate(selectInlineTarget, { type: 'property.add', property: receiverSelect });
  for (const database of [relationSource, selectInlineTarget]) await mutate(database, {
    type: 'property.add', property: retainedMemoProperty,
  });
  const selectedMovingId = 'inline-select-moving';
  const selectedMovingTitle = '선택 그룹으로 옮길 원래 항목';
  const selectedMovingBody = '선택 값이 바뀌어도 그대로 유지되는 본문';
  const blueSentinel = 'inline-select-blue-sentinel';
  const greenAnchor = 'inline-select-green-anchor';
  const greenTail = 'inline-select-green-tail';
  await mutate(relationSource, { type: 'row.add', row: {
    id: selectedMovingId, cells: { title: selectedMovingTitle, [sourceSelect.id]: sourceOrange.id, [retainedMemoProperty.id]: retainedMemo },
    createdAt: now, updatedAt: now,
  } });
  for (const [id, title, value] of [
    [blueSentinel, '파란색 기존 행', receiverBlue.id],
    [greenAnchor, '초록색 기준 행', receiverGreen.id],
    [greenTail, '초록색 다음 행', receiverGreen.id],
  ]) await mutate(selectInlineTarget, { type: 'row.add', row: {
    id, cells: { title, [receiverSelect.id]: value }, createdAt: now, updatedAt: now,
  } });
  const { pageId: selectedMovingPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${selectedMovingId}/page`);
  await saveBody(selectedMovingPageId, selectedMovingBody);
  const selectSenderLink = await createInlineTable(selectInlineHost, relationSource, '원래 선택 값이 있는 표');
  const selectReceiverLink = await createInlineTable(selectInlineHost, selectInlineTarget, '선택 그룹으로 받는 표', {
    groupBy: receiverSelect.id, groupSettings: { propertyId: receiverSelect.id, mode: 'exact', hideEmpty: false },
    rowOrder: [blueSentinel, greenAnchor, greenTail],
  });
  const selectView = await inlineView(selectReceiverLink);
  const selectHostUrl = `${origin}/${selectInlineHost.id}`;
  const selectBucket = (optionId: string) => inlineTable(selectReceiverLink).locator(`tbody[data-group-key='${bucketKey(optionId)}']`);
  const selectBucketRows = (optionId: string) => selectBucket(optionId).locator('tr[data-row-id]').evaluateAll((rows) =>
    rows.map((entry) => entry.getAttribute('data-row-id')));
  await page.goto(selectHostUrl);
  await selectBucket(receiverGreen.id).locator(`tr[data-row-id="${greenAnchor}"]`).waitFor();
  const selectTransferCount = transfers.length;
  const selectGrip = localRow(selectSenderLink, selectedMovingId).locator('[data-table-row-action-trigger]');
  const selectEdge = await edgeOf(selectReceiverLink, greenAnchor);
  const selectDrop = await transfer(transferApi, () => selectGrip.dragTo(selectEdge.receiver, { targetPosition: selectEdge.targetPosition }));
  assert.deepEqual(selectDrop.request().postDataJSON(), {
    rowIds: [selectedMovingId], destination: { kind: 'database', databaseId: selectInlineTarget.id },
    placement: { viewId: selectReceiverLink, linked: true, rowId: greenAnchor, position: 'after',
      group: { propertyId: receiverSelect.id, key: bucketKey(receiverGreen.id) } },
  });
  const selectReceipt = await selectDrop.json() as DatabaseRowMoveResult;
  assert.deepEqual(selectReceipt.rows, [{ sourceRowId: selectedMovingId, rowId: selectedMovingId, pageId: selectedMovingPageId }]);
  assert.ok(selectReceipt.undoId);

  const verifySelectTransfer = async (moved: boolean) => {
    await localRow(moved ? selectReceiverLink : selectSenderLink, selectedMovingId).getByText(selectedMovingTitle, { exact: true }).waitFor();
    await localRow(moved ? selectSenderLink : selectReceiverLink, selectedMovingId).waitFor({ state: 'detached' });
    assert.deepEqual(await selectBucketRows(receiverBlue.id), [blueSentinel]);
    const expectedGreen = moved ? [greenAnchor, selectedMovingId, greenTail] : [greenAnchor, greenTail];
    assert.deepEqual(await selectBucketRows(receiverGreen.id), expectedGreen);
    const [originData, receiverData, savedView, movedPage] = await Promise.all([
      readDb(relationSource), readDb(selectInlineTarget), inlineView(selectReceiverLink), readBody(selectedMovingPageId, selectedMovingBody),
    ]);
    const selected = (moved ? receiverData : originData).rows.find(({ id }) => id === selectedMovingId);
    assert.equal(selected?.pageId, selectedMovingPageId);
    assert.equal(selected?.cells[moved ? receiverSelect.id : sourceSelect.id], moved ? receiverGreen.id : sourceOrange.id);
    assert.equal(selected?.cells[retainedMemoProperty.id], retainedMemo);
    assert.equal([...originData.rows, ...receiverData.rows].filter(({ pageId }) => pageId === selectedMovingPageId).length, 1);
    assert.equal(movedPage.parentId, moved ? selectInlineTarget.id : relationSource.id);
    assert.equal(movedPage.title, selectedMovingTitle);
    assert.deepEqual(savedView, { ...selectView, rowOrder: [blueSentinel, ...expectedGreen] });
    assert.equal(page.url(), selectHostUrl);
  };
  await verifySelectTransfer(true);
  assert.equal(await page.getByRole('dialog').count(), 0);
  const selectHistoryCell = localRow(selectSenderLink, inlineSourceNeighbor).locator('td[data-property-id="title"]');
  const selectUndoResponse = await transfer(`${transferApi}/undo`, () => selectHistoryCell.press('ControlOrMeta+z'));
  assert.deepEqual(selectUndoResponse.request().postDataJSON(), { undoId: selectReceipt.undoId });
  const selectUndo = await selectUndoResponse.json() as DatabaseRowMoveUndoResult;
  assert.ok(selectUndo.redoId);
  await verifySelectTransfer(false);
  const selectRedoResponse = await transfer(`${transferApi}/redo`, () => selectHistoryCell.press('ControlOrMeta+Shift+z'));
  assert.deepEqual(selectRedoResponse.request().postDataJSON(), { redoId: selectUndo.redoId });
  await verifySelectTransfer(true);
  await page.reload();
  await verifySelectTransfer(true);
  assert.deepEqual(transfers.slice(selectTransferCount), [transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
  console.log('Verified a cross-source Select-group edge adopts the receiver option at the chosen position and restores the original option on Undo.');

  // Keep both linked tables in view so Playwright does not scroll the drag handle offscreen before mouse-down.
  await page.setViewportSize({ width: 1440, height: 1320 });
  for (const { option, position, initialCount } of [
    { option: receiverViolet, position: 'first', initialCount: 0 },
    { option: receiverTeal, position: 'last', initialCount: 0 },
    { option: receiverViolet, position: 'first', initialCount: 1 },
    { option: receiverTeal, position: 'last', initialCount: 1 },
  ] as const) {
    const surface = position === 'first' ? 'heading' : 'add-row button';
    const collapsed = position === 'first' && initialCount > 0;
    const groupState = collapsed ? 'occupied and collapsed' : initialCount ? 'occupied' : 'blank';
    stage = `dropping an inline row on the Select group ${surface} (${groupState})`;
    const groupedRowId = `inline-group-surface-moving-${option.id}-${initialCount}`;
    const groupedRowTitle = `${option.name} 그룹으로 옮길 ${initialCount + 1}번째 항목`;
    const groupedRowBody = `${option.name} 그룹으로 옮겨도 그대로 읽을 ${initialCount + 1}번째 본문`;
    await mutate(relationSource, { type: 'row.add', row: {
      id: groupedRowId, cells: { title: groupedRowTitle, [retainedMemoProperty.id]: retainedMemo }, createdAt: now, updatedAt: now,
    } });
    const { pageId: groupedRowPageId } = await request<{ pageId: string }>(`${databaseApi(relationSource)}/row/${groupedRowId}/page`);
    await saveBody(groupedRowPageId, groupedRowBody);
    await page.reload();
    const bucket = selectBucket(option.id);
    const heading = bucket.locator('tr.qdb-group-row > td > button');
    await heading.waitFor();
    assert.equal(await heading.getAttribute('aria-expanded'), 'true');
    const initialBucketOrder = await selectBucketRows(option.id);
    assert.equal(initialBucketOrder.length, initialCount);
    if (collapsed) {
      await heading.click();
      assert.equal(await heading.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(await selectBucketRows(option.id), []);
    }
    const expectedBucketOrder = position === 'first' ? [groupedRowId, ...initialBucketOrder] : [...initialBucketOrder, groupedRowId];
    const bucketIds = new Set(expectedBucketOrder);
    const originalView = await inlineView(selectReceiverLink);
    assert.ok(originalView.rowOrder?.length);
    const groupTransferCount: number = transfers.length;
    const handle = localRow(selectSenderLink, groupedRowId).locator('[data-table-row-action-trigger]');
    const receiver = position === 'first' ? heading : bucket.locator('tr.qdb-new-row .qdb-add-row');
    const drop = await transfer(transferApi, () => handle.dragTo(receiver));
    assert.deepEqual(drop.request().postDataJSON(), {
      rowIds: [groupedRowId], destination: { kind: 'database', databaseId: selectInlineTarget.id },
      placement: { viewId: selectReceiverLink, linked: true, position,
        group: { propertyId: receiverSelect.id, key: bucketKey(option.id) } },
    });
    const receipt = await drop.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: groupedRowId, rowId: groupedRowId, pageId: groupedRowPageId }]);
    assert.ok(receipt.undoId);
    if (collapsed) {
      await localRow(selectSenderLink, groupedRowId).waitFor({ state: 'detached' });
      assert.equal(await heading.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(await selectBucketRows(option.id), []);
      await heading.click();
    }

    const verifyGroupTransfer = async (moved: boolean) => {
      await localRow(moved ? selectReceiverLink : selectSenderLink, groupedRowId).getByText(groupedRowTitle, { exact: true }).waitFor();
      await localRow(moved ? selectSenderLink : selectReceiverLink, groupedRowId).waitFor({ state: 'detached' });
      const expected = moved ? expectedBucketOrder : initialBucketOrder;
      assert.deepEqual(await selectBucketRows(option.id), expected);
      assert.deepEqual(await selectBucketRows(receiverBlue.id), [blueSentinel]);
      assert.deepEqual(await selectBucketRows(receiverGreen.id), [greenAnchor, selectedMovingId, greenTail]);
      const [originData, receiverData, savedView, rowPage] = await Promise.all([
        readDb(relationSource), readDb(selectInlineTarget), inlineView(selectReceiverLink), readBody(groupedRowPageId, groupedRowBody),
      ]);
      const selected = (moved ? receiverData : originData).rows.find(({ id }) => id === groupedRowId);
      assert.equal(selected?.pageId, groupedRowPageId);
      assert.equal(selected?.cells[moved ? receiverSelect.id : sourceSelect.id] ?? null, moved ? option.id : null);
      assert.equal(selected?.cells[retainedMemoProperty.id], retainedMemo);
      assert.equal([...originData.rows, ...receiverData.rows].filter(({ pageId }) => pageId === groupedRowPageId).length, 1);
      assert.equal(rowPage.parentId, moved ? selectInlineTarget.id : relationSource.id);
      assert.equal(rowPage.title, groupedRowTitle);
      assert.deepEqual(savedView.rowOrder?.filter((id) => bucketIds.has(id)), expected);
      assert.deepEqual({ ...savedView, rowOrder: savedView.rowOrder?.filter((id) => id !== groupedRowId) }, originalView);
      assert.equal(page.url(), selectHostUrl);
    };
    await verifyGroupTransfer(true);
    assert.equal(await page.getByRole('dialog').count(), 0);
    const undo = await transfer(`${transferApi}/undo`, () => selectHistoryCell.press('ControlOrMeta+z'));
    const undone = await undo.json() as DatabaseRowMoveUndoResult;
    assert.deepEqual(undo.request().postDataJSON(), { undoId: receipt.undoId });
    assert.ok(undone.redoId);
    await verifyGroupTransfer(false);
    const redo = await transfer(`${transferApi}/redo`, () => selectHistoryCell.press('ControlOrMeta+Shift+z'));
    assert.deepEqual(redo.request().postDataJSON(), { redoId: undone.redoId });
    await verifyGroupTransfer(true);
    await page.reload();
    await verifyGroupTransfer(true);
    assert.deepEqual(transfers.slice(groupTransferCount), [transferApi, `${transferApi}/undo`, `${transferApi}/redo`]);
    console.log(`Verified cross-source Select group ${surface} placement (${groupState}) and Undo restoration.`);
  }

  stage = 'preparing linked tables with several concrete options in one Status category';
  const categoryHost = await makePage('상태 카테고리로 옮기는 인라인 표 문서');
  const categorySource = await makePage('카테고리 이동을 보내는 데이터 소스', { type: 'database' });
  const categoryReceiver = await makePage('카테고리 이동을 받는 데이터 소스', { type: 'database' });
  const categoryStatus = (id: string) => {
    const base = groupedStatus(id);
    const [ready, active, done] = base.options;
    // The first Complete option deliberately differs from both stationary rows' options.
    return { ...base, options: [ready, active,
      { id: `${id}-archived`, name: '기록 완료', color: 'purple', statusCategory: 'complete' },
      { id: `${id}-accepted`, name: '검토 승인', color: 'green', statusCategory: 'complete' }, done,
    ] } satisfies DbProperty;
  };
  const categorySourceStatus = categoryStatus('category-source-status');
  const categoryReceiverStatus = categoryStatus('category-receiver-status');
  const [sourceReady, , , sourceAccepted] = categorySourceStatus.options;
  const [receiverReady, , receiverPreferred, receiverAccepted, receiverDone] = categoryReceiverStatus.options;
  await mutate(categorySource, { type: 'property.add', property: categorySourceStatus });
  await mutate(categoryReceiver, { type: 'property.add', property: categoryReceiverStatus });
  const categorySourceNeighbor = 'category-source-neighbor';
  const categoryReadyRow = 'category-receiver-ready';
  const categoryFirstRow = 'category-receiver-first';
  const categoryLastRow = 'category-receiver-last';
  const categoryInitialOrder = [categoryReadyRow, categoryFirstRow, categoryLastRow];
  for (const [database, propertyId, id, optionId, title] of [
    [categorySource, categorySourceStatus.id, categorySourceNeighbor, sourceReady.id, '원본에 남아 있는 항목'],
    [categoryReceiver, categoryReceiverStatus.id, categoryReadyRow, receiverReady.id, '다른 카테고리의 기존 항목'],
    [categoryReceiver, categoryReceiverStatus.id, categoryFirstRow, receiverDone.id, '완료 카테고리 첫 항목'],
    [categoryReceiver, categoryReceiverStatus.id, categoryLastRow, receiverAccepted.id, '완료 카테고리 마지막 항목'],
  ] as const) await mutate(database, { type: 'row.add', row: {
    id, cells: { title, [propertyId]: optionId }, createdAt: now, updatedAt: now,
  } });
  const categorySenderLink = await createInlineTable(categoryHost, categorySource, '카테고리 이동 원본 표');
  const categoryReceiverLink = await createInlineTable(categoryHost, categoryReceiver, '상태 카테고리로 그룹화한 표', {
    groupBy: categoryReceiverStatus.id,
    groupSettings: { propertyId: categoryReceiverStatus.id, mode: 'statusCategory', hideEmpty: false },
    rowOrder: categoryInitialOrder,
  });
  const categoryUrl = `${origin}/${categoryHost.id}`;
  const categoryMoveApi = `${databaseApi(categorySource)}/rows/move`;
  const completeCategoryKey = 'statusCategory:complete';
  const categoryBucket = (key: string) => inlineTable(categoryReceiverLink).locator(`tbody[data-group-key='${key}']`);
  const categoryRowIds = (key: string) => categoryBucket(key).locator('tr[data-row-id]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-row-id')));
  const categoryHistoryCell = localRow(categorySenderLink, categorySourceNeighbor).locator('td[data-property-id="title"]');
  await page.goto(categoryUrl);

  for (const [position, original, assigned, selector] of [
    ['first', sourceAccepted, receiverAccepted, 'tr.qdb-group-row button'],
    ['last', sourceReady, receiverPreferred, 'tr.qdb-new-row .qdb-add-row'],
  ] as const) {
    stage = `dropping a row ${position} in the complete Status category`;
    const rowId = `status-category-${position}-transfer`;
    const title = `${original.name} 상태에서 완료 카테고리로 옮길 항목`;
    const body = `${title}의 보존할 원래 본문`;
    await mutate(categorySource, { type: 'row.add', row: {
      id: rowId, cells: { title, [categorySourceStatus.id]: original.id }, createdAt: now, updatedAt: now,
    } });
    const { pageId } = await request<{ pageId: string }>(`${databaseApi(categorySource)}/row/${rowId}/page`);
    await saveBody(pageId, body);
    await page.reload();
    await localRow(categoryReceiverLink, categoryLastRow).waitFor();
    const before = await categoryRowIds(completeCategoryKey);
    assert.equal(before[0], position === 'first' ? categoryFirstRow : 'status-category-first-transfer');
    assert.equal(before.at(-1), categoryLastRow);
    const after = position === 'first' ? [rowId, ...before] : [...before, rowId];
    const completeRowIds = new Set(after);
    const savedBefore = await inlineView(categoryReceiverLink);
    const transferOffset: number = transfers.length;
    const response = await transfer(categoryMoveApi, () => localRow(categorySenderLink, rowId)
      .locator('[data-table-row-action-trigger]').dragTo(categoryBucket(completeCategoryKey).locator(selector)));
    assert.deepEqual(response.request().postDataJSON(), {
      rowIds: [rowId], destination: { kind: 'database', databaseId: categoryReceiver.id },
      placement: { viewId: categoryReceiverLink, linked: true, position,
        group: { propertyId: categoryReceiverStatus.id, key: completeCategoryKey } },
    });
    const receipt = await response.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: rowId, rowId, pageId }]);
    assert.ok(receipt.undoId);

    const verifyCategoryTransfer = async (moved: boolean) => {
      await localRow(moved ? categoryReceiverLink : categorySenderLink, rowId).getByText(title, { exact: true }).waitFor();
      await localRow(moved ? categorySenderLink : categoryReceiverLink, rowId).waitFor({ state: 'detached' });
      assert.deepEqual(await categoryRowIds(completeCategoryKey), moved ? after : before);
      assert.deepEqual(await categoryRowIds('statusCategory:todo'), [categoryReadyRow]);
      const [sourceData, receiverData, savedView, rowPage] = await Promise.all([
        readDb(categorySource), readDb(categoryReceiver), inlineView(categoryReceiverLink), readBody(pageId, body),
      ]);
      const row = (moved ? receiverData : sourceData).rows.find(({ id }) => id === rowId);
      assert.equal(row?.pageId, pageId);
      assert.equal(row?.cells[moved ? categoryReceiverStatus.id : categorySourceStatus.id], moved ? assigned.id : original.id);
      assert.equal([...sourceData.rows, ...receiverData.rows].filter((entry) => entry.pageId === pageId).length, 1);
      assert.equal(rowPage.title, title);
      assert.equal(rowPage.parentId, moved ? categoryReceiver.id : categorySource.id);
      assert.deepEqual(savedView.rowOrder?.filter((id) => completeRowIds.has(id)), moved ? after : before);
      assert.deepEqual({ ...savedView, rowOrder: savedView.rowOrder?.filter((id) => id !== rowId) }, savedBefore);
      assert.equal(page.url(), categoryUrl);
    };
    await verifyCategoryTransfer(true);
    const undoResponse = await transfer(`${categoryMoveApi}/undo`, () => categoryHistoryCell.press('ControlOrMeta+z'));
    assert.deepEqual(undoResponse.request().postDataJSON(), { undoId: receipt.undoId });
    const undo = await undoResponse.json() as DatabaseRowMoveUndoResult;
    assert.ok(undo.redoId);
    await verifyCategoryTransfer(false);
    const redo = await transfer(`${categoryMoveApi}/redo`, () => categoryHistoryCell.press('ControlOrMeta+Shift+z'));
    assert.deepEqual(redo.request().postDataJSON(), { redoId: undo.redoId });
    await verifyCategoryTransfer(true);
    await page.reload();
    await verifyCategoryTransfer(true);
    assert.deepEqual(transfers.slice(transferOffset), [categoryMoveApi, `${categoryMoveApi}/undo`, `${categoryMoveApi}/redo`]);
    console.log(position === 'first'
      ? 'Verified a Status category heading preserves the incoming concrete status and places the row first.'
      : 'Verified a Status category add-row drop assigns its first configured option and appends the row, with Undo restoring the original.');
  }

  stage = 'preparing linked tables with saved Status filters';
  const statusFilterSource = await makePage('완료 상태 필터 이동 원본', { type: 'database' });
  const statusFilterReceiver = await makePage('완료 상태 필터 이동 대상', { type: 'database' });
  const donorStatus = categoryStatus('status-filter-source');
  const receiverBaseStatus = categoryStatus('status-filter-receiver');
  const [donorTodo, , , donorAccepted, donorDone] = donorStatus.options;
  const [receiverTodo, receiverActive, receiverArchived, filterAccepted, filterDone] = receiverBaseStatus.options;
  const receiverStatus = { ...receiverBaseStatus, options: [receiverTodo, receiverActive, filterAccepted, receiverArchived, filterDone] };
  await mutate(statusFilterSource, { type: 'property.add', property: donorStatus });
  await mutate(statusFilterReceiver, { type: 'property.add', property: receiverStatus });
  const statusFilterNeighbor = 'status-filter-neighbor';
  const statusFilterAnchor = 'status-filter-anchor';
  const statusFilterTail = 'status-filter-tail';
  const statusFilterAccepted = 'status-filter-accepted';
  const statusFilterHidden = 'status-filter-hidden';
  for (const [database, propertyId, id, status, title] of [
    [statusFilterSource, donorStatus.id, statusFilterNeighbor, donorTodo.id, '원본에 남는 상태 필터 항목'],
    [statusFilterReceiver, receiverStatus.id, statusFilterAnchor, filterDone.id, '완료 상태 기준 항목'],
    [statusFilterReceiver, receiverStatus.id, statusFilterTail, filterDone.id, '완료 상태 마지막 항목'],
    [statusFilterReceiver, receiverStatus.id, statusFilterAccepted, filterAccepted.id, '검토 승인 상태 기존 항목'],
    [statusFilterReceiver, receiverStatus.id, statusFilterHidden, receiverTodo.id, '완료 카테고리 밖의 항목'],
  ] as const) await mutate(database, { type: 'row.add', row: {
    id, cells: { title, [propertyId]: status }, createdAt: now, updatedAt: now,
  } });
  const statusFilterApi = `${databaseApi(statusFilterSource)}/rows/move`;
  let statusFilterOrder = [statusFilterAnchor, statusFilterTail, statusFilterAccepted, statusFilterHidden];
  for (const { name, targets, visibleOptions, anchorId, cases } of [
    {
      name: 'option', targets: [{ type: 'option', value: filterDone.id }],
      visibleOptions: [filterDone.id], anchorId: statusFilterAnchor,
      cases: [[donorDone, filterDone], [donorAccepted, filterDone], [donorTodo, filterDone]],
    },
    {
      name: 'category', targets: [{ type: 'category', value: 'complete' }],
      visibleOptions: [filterAccepted.id, receiverArchived.id, filterDone.id], anchorId: statusFilterAnchor,
      cases: [[donorDone, filterDone], [donorTodo, filterAccepted]],
    },
    {
      name: 'archived-first', targets: [{ type: 'option', value: receiverArchived.id }, { type: 'option', value: filterAccepted.id }],
      visibleOptions: [receiverArchived.id, filterAccepted.id], anchorId: statusFilterAccepted,
      cases: [[donorTodo, receiverArchived], [donorAccepted, filterAccepted]],
    },
    {
      name: 'accepted-first', targets: [{ type: 'option', value: filterAccepted.id }, { type: 'option', value: receiverArchived.id }],
      visibleOptions: [receiverArchived.id, filterAccepted.id], anchorId: statusFilterAccepted,
      cases: [[donorTodo, filterAccepted]],
    },
    {
      name: 'category-and-option', targets: [{ type: 'category', value: 'complete' }, { type: 'option', value: receiverActive.id }],
      visibleOptions: [filterAccepted.id, receiverArchived.id, filterDone.id, receiverActive.id], anchorId: statusFilterAnchor,
      cases: [[donorTodo, filterAccepted], [donorDone, filterDone]],
    },
  ] as const) {
    const statusFilterHost = await makePage(`${name} 완료 필터로 항목을 옮기는 문서`);
    const statusSenderLink = await createInlineTable(statusFilterHost, statusFilterSource, '상태 필터 원본 표');
    const statusFilter = { propertyId: receiverStatus.id, targets: [...targets] };
    const statusFilters = [{ id: `status-filter-${name}`, propertyId: receiverStatus.id,
      operator: 'equals' as const, statusTargets: statusFilter.targets }];
    const initialFilters = name === 'accepted-first'
      ? statusFilters.map((filter) => ({ ...filter, statusTargets: [...filter.statusTargets].reverse() })) : statusFilters;
    const statusReceiverLink = await createInlineTable(statusFilterHost, statusFilterReceiver, '완료 상태만 표시하는 표', {
      filters: initialFilters, rowOrder: statusFilterOrder,
    });
    const statusFilterUrl = `${origin}/${statusFilterHost.id}`;
    const statusFilterHistoryCell = localRow(statusSenderLink, statusFilterNeighbor).locator('td[data-property-id="title"]');
    await page.goto(statusFilterUrl);
    if (name === 'accepted-first') {
      stage = 'changing the first saved Status filter target in the linked-view picker';
      const table = inlineTable(statusReceiverLink);
      await table.locator('.qdb-quick-filter-chip').click();
      await table.locator('[data-status-filter-trigger]').click();
      const archiveFilter = table.locator(`[data-status-filter-popover]:popover-open input[data-status-filter-target="option:${receiverArchived.id}"]`);
      await archiveFilter.uncheck();
      await archiveFilter.check();
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      const save = table.getByRole('button', { name: '모두에게 저장', exact: true });
      await save.click();
      await save.waitFor({ state: 'hidden' });
      assert.deepEqual((await inlineView(statusReceiverLink)).filters, statusFilters);
    }
    const visible = new Set<string>(visibleOptions);
    const visibleRowIds = new Set((await readDb(statusFilterReceiver)).rows
      .filter(({ cells }) => visible.has(String(cells[receiverStatus.id]))).map(({ id }) => id));

    for (const [original, expectedStatus] of cases) {
      stage = `moving the ${original.name} row into the ${name} Status filter`;
      const rowId = `${name}-${original.id}-moving`;
      const title = `${original.name} 상태의 원래 항목`;
      const body = `${title}에서 계속 보존할 본문`;
      await mutate(statusFilterSource, { type: 'row.add', row: {
        id: rowId, cells: { title, [donorStatus.id]: original.id }, createdAt: now, updatedAt: now,
      } });
      const { pageId } = await request<{ pageId: string }>(`${databaseApi(statusFilterSource)}/row/${rowId}/page`);
      await saveBody(pageId, body);
      await page.reload();
      const { receiver, targetPosition } = await edgeOf(statusReceiverLink, anchorId);
      assert.deepEqual(await uidRows(statusReceiverLink), statusFilterOrder.filter((id) => visibleRowIds.has(id)));
      const after = [...statusFilterOrder];
      const anchorIndex = after.indexOf(anchorId);
      assert.notEqual(anchorIndex, -1);
      after.splice(anchorIndex + 1, 0, rowId);
      visibleRowIds.add(rowId);
      const requestOffset: number = transfers.length;
      const handle = localRow(statusSenderLink, rowId).locator('[data-table-row-action-trigger]');
      const drop = await transfer(statusFilterApi, () => handle.dragTo(receiver, { targetPosition }));
      assert.deepEqual(drop.request().postDataJSON(), {
        rowIds: [rowId], destination: { kind: 'database', databaseId: statusFilterReceiver.id },
        placement: { viewId: statusReceiverLink, linked: true, rowId: anchorId, position: 'after', statusFilter },
      });
      const receipt = await drop.json() as DatabaseRowMoveResult;
      assert.deepEqual(receipt.rows, [{ sourceRowId: rowId, rowId, pageId }]);
      assert.ok(receipt.undoId);

      const verifyStatusFilterMove = async (moved: boolean) => {
        await localRow(moved ? statusReceiverLink : statusSenderLink, rowId).getByText(title, { exact: true }).waitFor();
        await localRow(moved ? statusSenderLink : statusReceiverLink, rowId).waitFor({ state: 'detached' });
        const expectedOrder = moved ? after : statusFilterOrder;
        assert.deepEqual(await uidRows(statusReceiverLink), expectedOrder.filter((id) => visibleRowIds.has(id)));
        const [sourceData, receiverData, savedView, rowPage] = await Promise.all([
          readDb(statusFilterSource), readDb(statusFilterReceiver), inlineView(statusReceiverLink), readBody(pageId, body),
        ]);
        const row = (moved ? receiverData : sourceData).rows.find(({ id }) => id === rowId);
        assert.equal(row?.pageId, pageId);
        assert.equal(row?.cells[moved ? receiverStatus.id : donorStatus.id], moved ? expectedStatus.id : original.id);
        assert.equal(receiverData.rows.find(({ id }) => id === statusFilterAccepted)?.cells[receiverStatus.id], filterAccepted.id);
        assert.equal(receiverData.rows.find(({ id }) => id === statusFilterHidden)?.cells[receiverStatus.id], receiverTodo.id);
        assert.equal([...sourceData.rows, ...receiverData.rows].filter((entry) => entry.pageId === pageId).length, 1);
        assert.equal(rowPage.title, title);
        assert.equal(rowPage.parentId, moved ? statusFilterReceiver.id : statusFilterSource.id);
        assert.deepEqual(savedView.filters, statusFilters);
        assert.deepEqual(savedView.rowOrder, expectedOrder);
        assert.equal(page.url(), statusFilterUrl);
      };
      await verifyStatusFilterMove(true);
      const undoResponse = await transfer(`${statusFilterApi}/undo`, () => statusFilterHistoryCell.press('ControlOrMeta+z'));
      assert.deepEqual(undoResponse.request().postDataJSON(), { undoId: receipt.undoId });
      const undo = await undoResponse.json() as DatabaseRowMoveUndoResult;
      assert.ok(undo.redoId);
      await verifyStatusFilterMove(false);
      const redo = await transfer(`${statusFilterApi}/redo`, () => statusFilterHistoryCell.press('ControlOrMeta+Shift+z'));
      assert.deepEqual(redo.request().postDataJSON(), { redoId: undo.redoId });
      await verifyStatusFilterMove(true);
      await page.reload();
      await verifyStatusFilterMove(true);
      statusFilterOrder = after;
      assert.deepEqual(transfers.slice(requestOffset), [statusFilterApi, `${statusFilterApi}/undo`, `${statusFilterApi}/redo`]);
    }
    console.log(`Verified saved Status filter row moves (${name}), including Undo/Redo and reload.`);
  }
  console.log('Verified Status-filtered row transfers preserve matches and adopt the first saved target when needed.');

  stage = 'removing the title sort after dropping a row into a saved Status filter';
  const sortedStatusHost = await makePage('상태 필터와 제목 정렬이 적용된 인라인 표 문서');
  const sortedStatusReceiver = await makePage('상태 필터와 제목 정렬이 있는 데이터 소스', { type: 'database' });
  const sortedStatusMovingId = 'inline-combined-status-moving';
  const sortedStatusAnchor = 'inline-combined-status-anchor';
  const sortedStatusTail = 'inline-combined-status-tail';
  const sortedStatusHidden = 'inline-combined-status-hidden';
  const sortedStatusTitle = 'A 처음에 정렬되는 이동 항목';
  const sortedStatusBody = '상태가 바뀌고 제목 정렬을 제거해도 보존하는 본문';
  await mutate(sortedStatusReceiver, { type: 'property.add', property: receiverStatus });
  for (const [id, title, option] of [
    [sortedStatusAnchor, 'M 완료 상태 기준 항목', filterDone],
    [sortedStatusTail, 'Z 검토 승인 상태 항목', filterAccepted],
    [sortedStatusHidden, 'P 시작 전으로 숨겨진 항목', receiverTodo],
  ] as const) await mutate(sortedStatusReceiver, { type: 'row.add', row: {
    id, cells: { title, [receiverStatus.id]: option.id }, createdAt: now, updatedAt: now,
  } });
  await mutate(statusFilterSource, { type: 'row.add', row: {
    id: sortedStatusMovingId, cells: { title: sortedStatusTitle, [donorStatus.id]: donorTodo.id }, createdAt: now, updatedAt: now,
  } });
  const { pageId: sortedStatusPageId } = await request<{ pageId: string }>(`${databaseApi(statusFilterSource)}/row/${sortedStatusMovingId}/page`);
  await saveBody(sortedStatusPageId, sortedStatusBody);
  const sortedStatusSenderLink = await createInlineTable(sortedStatusHost, statusFilterSource, '원래 상태가 있는 원본 표');
  const sortedStatusFilter = { propertyId: receiverStatus.id, targets: [
    { type: 'option' as const, value: filterDone.id }, { type: 'option' as const, value: filterAccepted.id },
  ] };
  const sortedStatusFilters = [{ id: 'inline-combined-status-filter', propertyId: receiverStatus.id,
    operator: 'equals' as const, statusTargets: sortedStatusFilter.targets }];
  const sortedStatusReceiverLink = await createInlineTable(sortedStatusHost, sortedStatusReceiver, '상태로 거르고 제목으로 정렬한 표', {
    filters: sortedStatusFilters, sorts: inlineSorts, rowOrder: [sortedStatusTail, sortedStatusHidden, sortedStatusAnchor],
  });
  const sortedStatusHiddenBefore = (await readDb(sortedStatusReceiver)).rows.find(({ id }) => id === sortedStatusHidden);
  await page.goto(`${origin}/${sortedStatusHost.id}`);
  const statusEdge = await edgeOf(sortedStatusReceiverLink, sortedStatusAnchor);
  const statusHandle = localRow(sortedStatusSenderLink, sortedStatusMovingId).locator('[data-table-row-action-trigger]');
  const statusDropOffset = transfers.length;
  const statusDrop = await transfer(statusFilterApi, () => statusHandle.dragTo(statusEdge.receiver, { targetPosition: statusEdge.targetPosition }));
  assert.deepEqual(statusDrop.request().postDataJSON(), {
    rowIds: [sortedStatusMovingId], destination: { kind: 'database', databaseId: sortedStatusReceiver.id },
    placement: { viewId: sortedStatusReceiverLink, linked: true, rowId: sortedStatusAnchor, position: 'after', statusFilter: sortedStatusFilter },
  });
  const statusReceipt = await statusDrop.json() as DatabaseRowMoveResult;
  assert.deepEqual(statusReceipt.rows, [{ sourceRowId: sortedStatusMovingId, rowId: sortedStatusMovingId, pageId: sortedStatusPageId }]);
  await sortedPrompt.waitFor();

  const verifySortedStatusMove = async (keepSort: boolean) => {
    const order = keepSort ? [sortedStatusMovingId, sortedStatusAnchor, sortedStatusTail] : [sortedStatusAnchor, sortedStatusMovingId, sortedStatusTail];
    const table = inlineTable(sortedStatusReceiverLink);
    await table.locator('tr[data-row-id]').nth(keepSort ? 0 : 1).getByText(sortedStatusTitle, { exact: true }).waitFor();
    assert.deepEqual(await uidRows(sortedStatusReceiverLink), order);
    const [target, view, documentPage] = await Promise.all([
      readDb(sortedStatusReceiver), inlineView(sortedStatusReceiverLink), readBody(sortedStatusPageId, sortedStatusBody),
    ]);
    const row = target.rows.find(({ id }) => id === sortedStatusMovingId);
    assert.equal(row?.pageId, sortedStatusPageId);
    assert.equal(row?.cells[receiverStatus.id], filterDone.id);
    assert.equal(documentPage.title, sortedStatusTitle);
    assert.equal(documentPage.parentId, sortedStatusReceiver.id);
    assert.deepEqual(target.rows.find(({ id }) => id === sortedStatusHidden), sortedStatusHiddenBefore);
    assert.deepEqual(view.filters, sortedStatusFilters);
    assert.deepEqual(view.sorts, keepSort ? inlineSorts : []);
    if (!keepSort) assert.deepEqual(view.rowOrder, [...order, sortedStatusHidden]);
  };
  await verifySortedStatusMove(true);
  await sortedPrompt.getByRole('button', { name: '제거', exact: true }).click();
  await sortedPrompt.waitFor({ state: 'hidden' });
  await verifySortedStatusMove(false);
  await page.reload();
  await verifySortedStatusMove(false);
  assert.deepEqual(transfers.slice(statusDropOffset), [statusFilterApi]);
  console.log('Verified a sorted Status-filtered table assigns the first saved status before its sort prompt and keeps that status after Remove.');

  const emptyStatusFilter = { propertyId: receiverStatus.id, targets: [{ type: 'option' as const, value: filterDone.id }] };
  const emptyStatusTitle = '빈 완료 필터로 옮길 원래 항목';
  const emptyNameTitle = '빈 이름 필터로 옮길 원래 항목';
  const emptyFilterCases = [
    {
      name: 'Status',
      filter: { id: 'empty-status-filter-done', propertyId: receiverStatus.id, operator: 'equals' as const, statusTargets: emptyStatusFilter.targets },
      placementFilter: { statusFilter: emptyStatusFilter },
      originalCells: { title: emptyStatusTitle, [donorStatus.id]: donorTodo.id },
      movedCells: { title: emptyStatusTitle, [receiverStatus.id]: filterDone.id },
      hiddenTitles: ['검토 승인으로 숨겨진 기존 항목'],
    },
    {
      name: 'Title',
      filter: { id: 'empty-title-filter-contains', propertyId: 'title', operator: 'contains' as const, value: titleNeedle },
      placementFilter: { titleContains: titleNeedle },
      originalCells: { title: emptyNameTitle },
      movedCells: { title: emptyNameTitle + titleNeedle },
      hiddenTitles: ['이름 필터에서 숨겨진 첫 항목', '이름 필터에서 숨겨진 다음 항목'],
    },
  ];
  for (const { name, filter, placementFilter, originalCells, movedCells, hiddenTitles, sorted } of
    emptyFilterCases.flatMap((test) => [{ ...test, sorted: false }, { ...test, sorted: true }])) {
    stage = `dropping an inline row on New Page in an empty ${sorted ? 'sorted ' : ''}${name}-filtered view`;
    const host = await makePage(`${name} 필터로 비어 보이는 표가 있는 문서`);
    const receiver = await makePage(`${name} 필터에서 숨겨진 행이 있는 데이터 소스`, { type: 'database' });
    await mutate(receiver, { type: 'property.add', property: receiverStatus });
    const caseId = `empty-${name}-${sorted ? 'sorted' : 'manual'}`;
    const hiddenRowIds = hiddenTitles.map((_, index) => `${caseId}-hidden-${index}`);
    const hiddenOrder = sorted ? hiddenRowIds.toReversed() : hiddenRowIds;
    const movingId = `${caseId}-moving`;
    const body = `${originalCells.title}에서 그대로 보존되는 본문`;
    for (const [index, title] of hiddenTitles.entries()) await mutate(receiver, { type: 'row.add', row: {
      id: hiddenRowIds[index], cells: { title, [receiverStatus.id]: filterAccepted.id }, createdAt: now, updatedAt: now,
    } });
    await mutate(statusFilterSource, { type: 'row.add', row: {
      id: movingId, cells: originalCells, createdAt: now, updatedAt: now,
    } });
    const { pageId } = await request<{ pageId: string }>(`${databaseApi(statusFilterSource)}/row/${movingId}/page`);
    await saveBody(pageId, body);
    const senderLink = await createInlineTable(host, statusFilterSource, '빈 필터 보기로 옮길 원본 표');
    const receiverLink = await createInlineTable(host, receiver, '필터로 비어 있는 보기', {
      filters: [filter], rowOrder: hiddenOrder,
      ...(sorted && { sorts: inlineSorts }),
    });
    const url = `${origin}/${host.id}`;
    const originalView = await inlineView(receiverLink);
    const hiddenRows = (await readDb(receiver)).rows;
    assert.deepEqual(hiddenRows.map(({ id }) => id), hiddenRowIds);
    await page.goto(url);
    const add = inlineTable(receiverLink).locator('tr.qdb-new-row button.qdb-add-row');
    await add.waitFor();
    assert.deepEqual(await uidRows(receiverLink), []);
    const transferCount: number = transfers.length;
    const handle = localRow(senderLink, movingId).locator('[data-table-row-action-trigger]');
    const drop = await transfer(statusFilterApi, () => handle.dragTo(add));
    assert.deepEqual(drop.request().postDataJSON(), {
      rowIds: [movingId], destination: { kind: 'database', databaseId: receiver.id },
      placement: { viewId: receiverLink, linked: true, position: 'last', ...placementFilter },
    });
    const receipt = await drop.json() as DatabaseRowMoveResult;
    assert.deepEqual(receipt.rows, [{ sourceRowId: movingId, rowId: movingId, pageId }]);
    assert.ok(receipt.undoId);

    let removedSort = false;
    const verifyTransfer = async (moved: boolean) => {
      const expected = moved ? movedCells : originalCells;
      await localRow(moved ? receiverLink : senderLink, movingId).getByText(expected.title, { exact: true }).waitFor();
      await localRow(moved ? senderLink : receiverLink, movingId).waitFor({ state: 'detached' });
      assert.deepEqual(await uidRows(receiverLink), moved ? [movingId] : []);
      const [source, destination, savedView, canonicalPage] = await Promise.all([
        readDb(statusFilterSource), readDb(receiver), inlineView(receiverLink), readBody(pageId, body),
      ]);
      const row = (moved ? destination : source).rows.find(({ id }) => id === movingId);
      assert.equal(row?.pageId, pageId);
      for (const [propertyId, value] of Object.entries(expected)) assert.equal(row?.cells[propertyId], value);
      assert.equal([...source.rows, ...destination.rows].filter((entry) => entry.pageId === pageId).length, 1);
      assert.deepEqual(destination.rows.filter(({ id }) => id !== movingId), hiddenRows);
      assert.deepEqual(savedView, {
        ...originalView, sorts: removedSort ? [] : originalView.sorts,
        rowOrder: moved ? [...hiddenOrder, movingId] : hiddenOrder,
      });
      assert.equal(canonicalPage.title, expected.title);
      assert.equal(canonicalPage.parentId, moved ? receiver.id : statusFilterSource.id);
      assert.equal(page.url(), url);
    };
    await verifyTransfer(true);
    if (sorted) {
      await sortedPrompt.waitFor();
      removedSort = name === 'Title';
      const sortSaved = removedSort ? page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/database/linked/${receiverLink}/row-move`) : undefined;
      await sortedPrompt.getByRole('button', { name: removedSort ? '제거' : '제거하지 않음', exact: true }).click();
      if (sortSaved) assert.ok((await sortSaved).ok());
      await sortedPrompt.waitFor({ state: 'hidden' });
      await verifyTransfer(true);
    }
    if (removedSort) {
      await page.reload();
      await verifyTransfer(true);
      assert.deepEqual(transfers.slice(transferCount), [statusFilterApi]);
      console.log('Verified clearing the sort after a drop into an empty Title-filtered table saves the move and keeps hidden row order.');
      continue;
    }
    const historyCell = localRow(senderLink, statusFilterNeighbor).locator('td[data-property-id="title"]');
    const undoResponse = await transfer(`${statusFilterApi}/undo`, () => historyCell.press('ControlOrMeta+z'));
    assert.deepEqual(undoResponse.request().postDataJSON(), { undoId: receipt.undoId });
    const undo = await undoResponse.json() as DatabaseRowMoveUndoResult;
    assert.ok(undo.redoId);
    await verifyTransfer(false);
    const redo = await transfer(`${statusFilterApi}/redo`, () => historyCell.press('ControlOrMeta+Shift+z'));
    assert.deepEqual(redo.request().postDataJSON(), { redoId: undo.redoId });
    await verifyTransfer(true);
    await page.reload();
    await verifyTransfer(true);
    assert.deepEqual(transfers.slice(transferCount), [statusFilterApi, `${statusFilterApi}/undo`, `${statusFilterApi}/redo`]);
    console.log(`Verified New Page drops into an empty ${sorted ? 'sorted ' : ''}${name}-filtered view preserve hidden rows and restore the original values on Undo.`);
  }

  stage = 'editing filters and creating a matching row in empty sorted tables';
  const emptyFilteredDatabase = await makePage('빈 정렬 표', { type: 'database' });
  const emptyFilteredHost = await makePage('빈 정렬 표가 있는 문서');
  const emptyFilteredView = (await readDb(emptyFilteredDatabase)).views[0]!;
  await mutate(emptyFilteredDatabase, { type: 'property.add', property: {
    id: 'filter-note', type: 'text', name: '검증 메모',
  } });
  const emptyFilteredSettings = {
    filters: [{ id: 'empty-sorted-title', propertyId: 'title', operator: 'contains' as const, value: '필터 기본 제목' }],
    sorts: [{ propertyId: 'title', direction: 'asc' as const }],
  };
  await mutate(emptyFilteredDatabase, { type: 'view.update', id: emptyFilteredView.id, patch: emptyFilteredSettings });
  const emptyFilteredLink = await createInlineTable(emptyFilteredHost, emptyFilteredDatabase, '빈 정렬 연결 보기', emptyFilteredSettings);
  for (const linked of [false, true]) {
    await page.goto(`${origin}/${linked ? emptyFilteredHost.id : emptyFilteredDatabase.id}`);
    const table = linked ? inlineTable(emptyFilteredLink) : page;
    const empty = table.locator('.qdb-table-empty');
    await empty.waitFor();
    await checkEmptyActions(empty);
    await empty.getByRole('button', { name: '필터 편집하기', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '보기 설정' });
    await editor.getByRole('heading', { name: '필터', exact: true }).waitFor();
    assert.equal(await editor.evaluate((panel) => panel.getBoundingClientRect().width), 290);
    const chip = editor.getByRole('button', { name: /값을 포함하는 데이터 필터 기본 제목/ });
    await chip.click();
    const input = editor.getByPlaceholder('값 입력').filter({ visible: true });
    await input.waitFor();
    assert.equal(await input.inputValue(), '필터 기본 제목');
    assert.equal(await editor.getByRole('menuitem').count(), 0);
    await editor.getByRole('button', { name: '입력 값 지우기' }).click();
    await table.locator('.qdb-blank-table').waitFor();
    await input.fill('임시 검색');
    await empty.waitFor();
    await input.press('Escape');
    await input.waitFor({ state: 'hidden' });
    await editor.getByRole('button', { name: '필터 추가', exact: true }).click();
    const picker = editor.getByRole('combobox', { name: '필터 기준' });
    await picker.waitFor();
    assert.equal(await editor.locator('[data-picker-property="title"]').count(), 0);
    await editor.getByRole('button', { name: '뒤로', exact: true }).click();
    await editor.getByRole('button', { name: /임시 검색/ }).click();
    await editor.getByRole('button', { name: '추가 작업' }).click();
    await editor.getByRole('menuitem', { name: '필터 제거' }).click();
    await table.locator('.qdb-blank-table').waitFor();
    await editor.getByRole('button', { name: '필터 추가', exact: true }).click();
    await editor.locator('[data-picker-property="title"]').click();
    await input.fill('새 조건');
    await input.press('Escape');
    await editor.getByRole('button', { name: '필터 추가', exact: true }).click();
    await picker.press('Escape');
    await editor.getByRole('button', { name: /새 조건/ }).waitFor();
    assert.equal(await input.count(), 0);
    await editor.getByRole('button', { name: '필터 추가', exact: true }).click();
    await picker.fill('검증 메모');
    await picker.press('Enter');
    await input.fill('두 번째 조건');
    await input.press('Escape');
    const grips = editor.getByRole('button', { name: '필터 순서 변경' });
    const panelChips = editor.locator('.qdb-quick-filter-chip');
    await grips.last().press('ArrowUp');
    assert.match(await panelChips.first().innerText(), /두 번째 조건/);
    await grips.first().dragTo(panelChips.last());
    assert.match(await panelChips.first().innerText(), /새 조건/);
    await panelChips.first().click();
    await editor.getByRole('button', { name: '추가 작업' }).click();
    await editor.getByRole('menuitem', { name: '고급 필터에 추가' }).click();
    const advanced = editor.getByRole('dialog', { name: '고급 필터' });
    assert.equal(await advanced.getByLabel('필터 값', { exact: true }).inputValue(), '새 조건');
    await advanced.getByRole('button', { name: '필터 그룹 제거' }).click();
    assert.match(await panelChips.innerText(), /두 번째 조건/);
    await editor.getByRole('button', { name: '닫기', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    await table.getByRole('button', { name: '초기화', exact: true }).click();
    await empty.waitFor();
  }
  const emptyFilteredTable = inlineTable(emptyFilteredLink);
  await emptyFilteredTable.locator('.qdb-table-empty').getByRole('button', { name: '새 페이지', exact: true }).click();
  const seededRow = emptyFilteredTable.locator('tr[data-row-id]');
  const titleInput = seededRow.locator('td[data-property-id="title"] :is(input, textarea)');
  await titleInput.waitFor();
  assert.equal(await titleInput.inputValue(), '필터 기본 제목');
  await page.reload();
  await seededRow.getByText('필터 기본 제목', { exact: true }).waitFor();
  assert.deepEqual((await readDb(emptyFilteredDatabase)).rows.map(({ cells }) => cells), [{ title: '필터 기본 제목' }]);
  assert.equal(await emptyFilteredTable.locator('.qdb-table-empty').count(), 0);
  console.log('Verified filter clearing, property search, keyboard and drag reorder, advanced conversion and reset in standalone and linked views.');

  stage = 'saving a changed filter in a linked view without overwriting the source';
  await page.goto(`${origin}/${emptyFilteredDatabase.id}`);
  await mutate(emptyFilteredDatabase, { type: 'row.add', row: {
    id: 'second-filter-title', cells: { title: '두 번째 제목' }, createdAt: now, updatedAt: now,
  } });
  await page.goto(`${origin}/${emptyFilteredHost.id}`);
  await emptyFilteredTable.locator('.qdb-quick-filter-chip').click();
  const linkedInput = emptyFilteredTable.getByLabel('필터 값', { exact: true }).filter({ visible: true });
  await linkedInput.fill('일치하지 않음');
  await linkedInput.press('Escape');
  await emptyFilteredTable.getByRole('button', { name: '필터 편집하기', exact: true }).click();
  const linkedPanel = page.getByRole('dialog', { name: '보기 설정' });
  await linkedPanel.getByRole('button', { name: /일치하지 않음/ }).click();
  const linkedValue = linkedPanel.getByPlaceholder('값 입력');
  await linkedValue.fill('두 번째 제목');
  await linkedValue.press('Escape');
  await linkedPanel.getByRole('button', { name: '닫기', exact: true }).click();
  await seededRow.getByText('두 번째 제목', { exact: true }).waitFor();
  const saveFilters = emptyFilteredTable.getByRole('button', { name: '모두에게 저장', exact: true });
  await saveFilters.click();
  await saveFilters.waitFor({ state: 'hidden' });
  await page.reload();
  await seededRow.getByText('두 번째 제목', { exact: true }).waitFor();
  assert.equal(await seededRow.count(), 1);
  assert.deepEqual((await readDb(emptyFilteredDatabase)).views[0].filters, emptyFilteredSettings.filters);
  console.log('Verified linked filter persistence across reload and preservation of the source filter.');

  assert.deepEqual(runtimeErrors, []);
  console.log('Verified database row moves, Undo preserving concurrent additions, and keyboard Undo/Redo interleaving row moves and cell edits.');
} catch (error) {
  console.error('Database row move browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  const page = browser.contexts().flatMap((context) => context.pages()).at(-1);
  if (page) {
    console.error('Page:', page.url(), await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({ path: join(screenshots, 'database-row-move-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
