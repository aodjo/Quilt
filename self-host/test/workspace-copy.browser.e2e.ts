import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import type { WorkspaceCopyRequest, WorkspaceCopyResult } from '../../worker/src/lib/workspace-copy-types';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-workspace-copy-browser-'));
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','원본 워크스페이스 소유자','owner@example.test',1,1,1),
  ('target-owner','target-owner','대상 워크스페이스 소유자','target-owner@example.test',1,1,1),
  ('guest','guest','원본 열람 게스트','guest@example.test',1,1,1)`);
const source = await createWorkspace(database.binding(), 'owner', '문서 복사 원본 공간');
const target = await createWorkspace(database.binding(), 'target-owner', '문서 복사 대상 공간');
const foreign = await createWorkspace(database.binding(), 'target-owner', '접근 권한 없는 공간');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
  .run(target.id, 'owner');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'workspace-copy-browser-fixture-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });

type ContentPage = Page & { content: string };
type PageTreeEntry = Page & { children: PageTreeEntry[] };
let stage = 'fixture';
let diagnosticPage: BrowserPage | undefined;
const runtimeErrors: string[] = [];

try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (context) => {
    await startSession(context, { userId: context.req.param('id'), createdAt: Date.now() });
    return context.text('ok');
  });
  const signIn = async (id: string, selected: string) => {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0];
    const separator = pair.indexOf('=');
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, selected }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, selected);
    }, { id, selected });
    return context;
  };
  const [actor, targetActor, guest] = await Promise.all([
    signIn('owner', source.id), signIn('owner', target.id), signIn('guest', source.id),
  ]);
  const fetch = (path: string, method = 'GET', data?: unknown, context = actor, workspaceId = source.id) =>
    context.request.fetch(`${origin}${path}`, { method, headers: { 'X-Workspace-Id': workspaceId }, ...(data === undefined ? {} : { data }) });
  const request = async <T>(...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    assert.ok(response.ok(), `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const pageApi = (id: string) => `/api/pages/${id}`;
  const databaseApi = (id: string) => `/api/database/${id}`;
  const readPage = (id: string, workspaceId = source.id, context = actor) => request<ContentPage>(pageApi(id), 'GET', undefined, context, workspaceId);
  const readDb = (id: string, workspaceId = source.id, context = actor) => request<DbData>(databaseApi(id), 'GET', undefined, context, workspaceId);
  const makePage = (title: string, fields: Partial<Page> = {}, workspaceId = source.id, context = actor) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context, workspaceId);
  const body = (text: string) => JSON.stringify([{
    id: 'workspace-copy-body', type: 'paragraph', props: {}, children: [], content: [{ type: 'text', text, styles: { bold: true } }],
  }]);
  const saveBody = (id: string, text: string, workspaceId = source.id, context = actor) =>
    request(`${pageApi(id)}/content`, 'PUT', { content: body(text) }, context, workspaceId);
  const mutate = (id: string, mutation: DbMutation) => request<DbData>(`${databaseApi(id)}/mutate`, 'POST', mutation);
  const openTestPage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    diagnosticPage = page;
    return page;
  };
  const screenshot = (page: BrowserPage, name: string) => page.screenshot({ path: join(screenshots, `workspace-copy-${name}.png`), fullPage: true });

  const destinationFolder = await makePage('기존 대상 공간 폴더', {}, target.id, targetActor);
  const sourceRoot = await makePage('공간 사이에 복사할 작업 묶음');
  const sourceChild = await makePage('작업 묶음의 하위 문서', { parentId: sourceRoot.id });
  const sourceDatabase = await makePage('작업 묶음의 원본 데이터베이스', { type: 'database', parentId: sourceRoot.id });
  const sourceBody = '원래 워크스페이스에 그대로 보존할 본문';
  const childBody = '대상 공간에서 새 주소로 열리는 하위 문서 본문';
  const rowBody = '복사 뒤에도 독립적으로 열리는 원래 데이터베이스 항목 본문';
  await request(`${pageApi(sourceRoot.id)}/content`, 'PUT', { content: JSON.stringify([
    ...parseContent(body(sourceBody)),
    { id: 'workspace-copy-mention', type: 'paragraph', props: {}, children: [],
      content: [{ type: 'mention', mentionType: 'page', id: sourceChild.id, name: sourceChild.title }] },
  ]) });
  await saveBody(sourceChild.id, childBody);
  const scoreProperty = { id: 'workspace-copy-score', name: '복사할 점수', type: 'number' } as const;
  await mutate(sourceDatabase.id, { type: 'property.add', property: scoreProperty });
  const now = new Date().toISOString();
  const materializedRow = { id: 'workspace-copy-row-materialized', title: '본문이 있는 데이터베이스 항목', score: 27 };
  const lazyRow = { id: 'workspace-copy-row-lazy', title: '열어 보지 않은 항목', score: 0 };
  for (const { id, title, score } of [materializedRow, lazyRow]) {
    await mutate(sourceDatabase.id, { type: 'row.add', row: { id, cells: { title, [scoreProperty.id]: score }, createdAt: now, updatedAt: now } });
  }
  const { pageId: sourceRowPageId } = await request<{ pageId: string }>(`${databaseApi(sourceDatabase.id)}/row/${materializedRow.id}/page`);
  await saveBody(sourceRowPageId, rowBody);
  const sourceDbBefore = await readDb(sourceDatabase.id);
  const sourceView = sourceDbBefore.views.find(({ id }) => id === sourceDbBefore.defaultViewId);
  assert.ok(sourceView);
  const linkId = crypto.randomUUID();
  await request(`${databaseApi(sourceDatabase.id)}/linked`, 'POST', {
    id: linkId, pageId: sourceRoot.id, view: { ...sourceView, id: linkId, name: '작업 묶음의 연결된 표' },
  });
  await request(`${pageApi(sourceRoot.id)}/sharing/people`, 'POST', { email: 'guest@example.test', permission: 'view' });
  const sourceBefore = await Promise.all([readPage(sourceRoot.id), readPage(sourceChild.id), readPage(sourceRowPageId)]);

  const page = await openTestPage(actor);
  const targetWorkspace = page.locator('select[data-library-move-workspace]');
  const moveSearch = page.locator('[data-library-move-search]');
  const confirm = page.locator('button[data-library-bulk-confirm]:visible');
  const copyConfirm = page.locator('button[data-workspace-copy-confirm]:visible');
  const libraryRow = (entry: Page) => page.locator(`[data-library-row="${entry.id}"]`);
  const openTargetWorkspace = async () => {
    await targetWorkspace.waitFor();
    assert.equal(await targetWorkspace.locator(`option[value="${foreign.id}"]`).count(), 0);
    await targetWorkspace.selectOption({ value: target.id });
    assert.equal(await targetWorkspace.inputValue(), target.id);
  };
  const switchToSourceWorkspace = async () => {
    await page.locator('.sidebar-header-btn').click();
    await page.getByRole('dialog').getByRole('button', { name: source.name, exact: true }).click();
    await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, source.name);
  };
  const copyThroughDialog = async (name: string) => {
    await confirm.click();
    await copyConfirm.waitFor();
    await screenshot(page, name);
    const [response] = await Promise.all([
      page.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/library/duplicate' && entry.request().method() === 'POST'),
      copyConfirm.click(),
    ]);
    assert.ok(response.ok(), await response.text());
    await copyConfirm.waitFor({ state: 'hidden' });
    assert.equal(response.request().headers()['x-workspace-id'], source.id);
    const sent = response.request().postDataJSON() as WorkspaceCopyRequest;
    assert.equal(sent.targetWorkspaceId, target.id);
    assert.match(sent.requestId, /^[0-9a-f-]{36}$/);
    return { result: await response.json() as WorkspaceCopyResult, sent };
  };

  stage = 'library copy between workspaces keeps the original library and document tree';
  const sourceLibraryUrl = `${origin}/library/private`;
  await page.goto(sourceLibraryUrl);
  await libraryRow(sourceRoot).waitFor();
  await libraryRow(sourceRoot).locator(`input[data-library-select="${sourceRoot.id}"]`).check();
  await page.locator('[data-library-bulk-move]').click();
  await openTargetWorkspace();
  await moveSearch.fill(destinationFolder.title);
  await page.locator(`[data-library-move-page="${destinationFolder.id}"]`).click();
  await screenshot(page, 'destination');
  const copyRequests: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (path === '/api/library/duplicate' && entry.method() === 'POST') copyRequests.push(path);
  });
  await confirm.click();
  await copyConfirm.waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '취소', exact: true }).click();
  await copyConfirm.waitFor({ state: 'hidden' });
  assert.deepEqual(copyRequests, []);
  const { result: libraryCopy, sent } = await copyThroughDialog('confirmation');
  assert.deepEqual(sent.ids, [sourceRoot.id]);
  assert.deepEqual(sent.destination, { kind: 'page', pageId: destinationFolder.id });
  assert.equal(libraryCopy.copies.length, 1);
  assert.equal(libraryCopy.copies[0].sourceId, sourceRoot.id);
  const copyId = libraryCopy.copies[0].pageId;
  assert.notEqual(copyId, sourceRoot.id);
  await libraryRow(sourceRoot).waitFor();
  assert.equal(page.url(), sourceLibraryUrl);
  await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, source.name);
  await page.locator('[data-workspace-copy-feedback]').filter({ hasText: `${target.name}에 페이지 1개를 복제했습니다.` }).waitFor();
  assert.equal(await page.locator(`[data-library-row="${copyId}"]`).count(), 0);
  assert.deepEqual(await readDb(sourceDatabase.id), sourceDbBefore);
  for (const original of sourceBefore) {
    const saved = await readPage(original.id);
    assert.equal(saved.workspaceId, source.id);
    assert.equal(saved.parentId, original.parentId);
    assert.deepEqual(parseContent(saved.content), parseContent(original.content));
  }

  stage = 'copied document, child database, linked table, and row pages are usable in the target workspace';
  const copied = await readPage(copyId, target.id, targetActor);
  assert.equal(copied.workspaceId, target.id);
  assert.equal(copied.parentId, destinationFolder.id);
  const { tree: { personal: targetPages } } = await request<{ tree: { personal: PageTreeEntry[] } }>('/api/pages', 'GET', undefined, targetActor, target.id);
  const copiedBranch = targetPages.find(({ id }) => id === destinationFolder.id)?.children.find(({ id }) => id === copyId);
  const copiedChild = copiedBranch?.children.find(({ title }) => title === sourceChild.title);
  const copiedDatabase = copiedBranch?.children.find(({ title }) => title === sourceDatabase.title);
  assert.ok(copiedChild && copiedDatabase);
  assert.notEqual(copiedChild.id, sourceChild.id);
  assert.notEqual(copiedDatabase.id, sourceDatabase.id);
  assert.equal(copiedDatabase.type, 'database');
  const copiedBlocks = parseContent(copied.content);
  const copiedMention = copiedBlocks.flatMap(({ content }) => content).find((item) => item.type === 'mention' && item.mentionType === 'page');
  assert.ok(copiedMention?.type === 'mention');
  assert.equal(copiedMention.id, copiedChild.id);
  const copiedLinkId = copiedBlocks.find(({ type }) => type === 'linkedDatabase')?.props.linkedViewId;
  assert.ok(copiedLinkId && copiedLinkId !== linkId);
  assert.equal((await request<{ sourceId: string }>(`/api/database/linked/${copiedLinkId}?hostPageId=${encodeURIComponent(copyId)}`,
    'GET', undefined, targetActor, target.id)).sourceId, copiedDatabase.id);
  const copiedDb = await readDb(copiedDatabase.id, target.id, targetActor);
  assert.equal(copiedDb.rows.length, 2);
  const copiedScore = copiedDb.schema.properties.find(({ name, type }) => name === scoreProperty.name && type === 'number');
  assert.ok(copiedScore);
  const copiedMaterialized = copiedDb.rows.find(({ cells }) => cells.title === materializedRow.title);
  const copiedLazy = copiedDb.rows.find(({ cells }) => cells.title === lazyRow.title);
  assert.ok(copiedMaterialized?.pageId && copiedLazy);
  assert.notEqual(copiedMaterialized.pageId, sourceRowPageId);
  assert.equal(copiedMaterialized.cells[copiedScore.id], 27);
  assert.equal(copiedLazy.cells[copiedScore.id], 0);
  assert.equal((await readPage(copiedMaterialized.pageId, target.id, targetActor)).parentId, copiedDatabase.id);

  const targetPage = await openTestPage(targetActor);
  await targetPage.goto(`${origin}/${copyId}`);
  const copiedDocument = targetPage.locator('.document-page');
  await copiedDocument.getByText(sourceBody, { exact: true }).waitFor();
  const copiedLinked = copiedDocument.locator('.quilt-linked-database .qdb-table');
  await copiedLinked.getByText(materializedRow.title, { exact: true }).waitFor();
  await screenshot(targetPage, 'copied-linked-document');
  await targetPage.goto(`${origin}/${copiedChild.id}`);
  await copiedDocument.getByText(childBody, { exact: true }).waitFor();
  await targetPage.goto(`${origin}/${copiedDatabase.id}`);
  const targetTable = targetPage.locator('.qdb-page .qdb-table');
  await targetTable.getByText(lazyRow.title, { exact: true }).waitFor();
  await targetTable.locator(`tr[data-row-id="${copiedMaterialized.id}"] .qdb-open-row`).click();
  await targetPage.locator('.qdb-row-detail').getByText(rowBody, { exact: true }).waitFor();
  await screenshot(targetPage, 'copied-row');

  stage = 'original guest does not gain access to the copy or a foreign destination';
  assert.equal((await fetch(pageApi(sourceRoot.id), 'GET', undefined, guest)).status(), 200);
  for (const id of [copyId, copiedChild.id, copiedDatabase.id, copiedMaterialized.pageId]) {
    const noAccess = await fetch(pageApi(id), 'GET', undefined, guest, target.id);
    assert.ok([403, 404].includes(noAccess.status()), `${id}: ${noAccess.status()}`);
  }
  assert.ok([403, 404].includes((await fetch('/api/pages', 'GET', undefined, actor, foreign.id)).status()));

  stage = 'Library can copy a document into another workspace database as a new canonical row';
  const rowDestination = await makePage('다른 공간의 행 복사 대상 표', { type: 'database' }, target.id, targetActor);
  const copyRowInto = { kind: 'database', databaseId: rowDestination.id } as const;
  const targetMutation = (change: DbMutation) => request<DbData>(`${databaseApi(rowDestination.id)}/mutate`, 'POST', change, targetActor, target.id);
  const existingTargetScore = { id: 'preexisting-score', name: scoreProperty.name, type: 'number' } as const;
  await targetMutation({ type: 'property.add', property: existingTargetScore });
  await targetMutation({ type: 'row.add', row: {
    id: 'preexisting-copy-target', cells: { title: '대상에 원래 있던 행', 'preexisting-score': 14 }, createdAt: now, updatedAt: now,
  } });
  const rowDestinationBefore = await readDb(rowDestination.id, target.id, targetActor);
  const libraryRowSource = await makePage('라이브러리에서 다른 공간의 행으로 복사할 문서');
  const libraryRowChild = await makePage('행으로 복사될 때 함께 보존되는 하위 문서', { parentId: libraryRowSource.id });
  const libraryRowBody = '다른 공간에서도 원본 그대로 읽는 라이브러리 본문';
  const libraryRowChildBody = '다른 공간의 새 행 아래에서 열리는 하위 본문';
  await saveBody(libraryRowSource.id, libraryRowBody);
  await saveBody(libraryRowChild.id, libraryRowChildBody);
  const originalLibraryRowSource = await readPage(libraryRowSource.id);
  const originalLibraryRowChild = await readPage(libraryRowChild.id);
  diagnosticPage = page;
  await page.goto(sourceLibraryUrl);
  await libraryRow(libraryRowSource).locator(`input[data-library-select="${libraryRowSource.id}"]`).check();
  await page.locator('[data-library-bulk-move]').click();
  const chooseTargetTable = async () => {
    await openTargetWorkspace();
    await moveSearch.fill(rowDestination.title);
    await page.locator(`input[data-library-move-database="${rowDestination.id}"]`).click();
  };
  await chooseTargetTable();
  const copyCountBeforeCancel = copyRequests.length;
  await confirm.click();
  await copyConfirm.waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '취소', exact: true }).click();
  await copyConfirm.waitFor({ state: 'hidden' });
  assert.equal(copyRequests.length, copyCountBeforeCancel);
  assert.deepEqual(await readDb(rowDestination.id, target.id, targetActor), rowDestinationBefore);

  const assertCopiedRow = async (copy: WorkspaceCopyResult, original: ContentPage) => {
    assert.equal(copy.copies.length, 1);
    const { sourceId, pageId, rowId } = copy.copies[0];
    assert.equal(sourceId, original.id);
    assert.notEqual(pageId, original.id);
    const [persisted, canonical, unchanged] = await Promise.all([
      readDb(rowDestination.id, target.id, targetActor), readPage(pageId, target.id, targetActor), readPage(original.id),
    ]);
    const targetRow = persisted.rows.find((entry) => entry.pageId === pageId);
    assert.ok(targetRow);
    assert.equal(rowId, targetRow.id);
    assert.notEqual(targetRow.id, pageId);
    assert.equal(targetRow.cells.title, original.title);
    assert.equal(canonical.workspaceId, target.id);
    assert.equal(canonical.parentId, rowDestination.id);
    assert.deepEqual(parseContent(canonical.content), parseContent(original.content));
    assert.equal(unchanged.parentId, original.parentId);
    assert.deepEqual(parseContent(unchanged.content), parseContent(original.content));
    assert.deepEqual(persisted.rows.find(({ id }) => id === 'preexisting-copy-target'), rowDestinationBefore.rows[0]);
    return { targetRow, canonical };
  };
  const tableCopy = await copyThroughDialog('confirmation-library-table');
  assert.deepEqual(tableCopy.sent.ids, [libraryRowSource.id]);
  assert.deepEqual(tableCopy.sent.destination, copyRowInto);
  const { targetRow: libraryAddedRow, canonical: libraryCanonical } = await assertCopiedRow(tableCopy.result, originalLibraryRowSource);
  assert.deepEqual(libraryAddedRow.cells, { title: libraryRowSource.title });
  assert.equal(page.url(), sourceLibraryUrl);
  await libraryRow(libraryRowSource).waitFor();
  const { tree: { personal: pagesWithCopiedRow } } = await request<{ tree: { personal: PageTreeEntry[] } }>(
    '/api/pages', 'GET', undefined, targetActor, target.id);
  const copiedRowBranch = pagesWithCopiedRow.find(({ id }) => id === rowDestination.id)?.children.find(({ id }) => id === libraryCanonical.id);
  const copiedRowChild = copiedRowBranch?.children.find(({ title }) => title === libraryRowChild.title);
  assert.ok(copiedRowChild && copiedRowChild.id !== libraryRowChild.id);
  assert.deepEqual(parseContent((await readPage(copiedRowChild.id, target.id, targetActor)).content), parseContent(originalLibraryRowChild.content));
  assert.equal((await readPage(libraryRowChild.id)).parentId, libraryRowSource.id);

  diagnosticPage = targetPage;
  await targetPage.goto(`${origin}/${rowDestination.id}`);
  const libraryCopiedRowElement = targetTable.locator(`tr[data-row-id="${libraryAddedRow.id}"]`);
  await libraryCopiedRowElement.getByText(libraryRowSource.title, { exact: true }).waitFor();
  await screenshot(targetPage, 'document-copied-into-table');
  await libraryCopiedRowElement.locator('.qdb-open-row').click();
  await targetPage.locator('.qdb-row-detail').getByText(libraryRowBody, { exact: true }).waitFor();
  await targetPage.goto(`${origin}/${copiedRowChild.id}`);
  await copiedDocument.getByText(libraryRowChildBody, { exact: true }).waitFor();

  stage = 'a document menu can copy directly into another workspace database and open the new row page';
  const documentRowSource = await makePage('문서 메뉴에서 다른 공간의 행으로 복사할 문서');
  const documentRowBody = '대상 표의 행 페이지에서 바로 열린 복사 본문';
  await saveBody(documentRowSource.id, documentRowBody);
  const originalDocumentRowSource = await readPage(documentRowSource.id);
  diagnosticPage = page;
  await page.goto(`${origin}/${documentRowSource.id}`);
  await page.locator('.document-page-menu [data-page-action-menu-trigger]').click();
  await page.locator('.document-page-menu [data-page-action="move"]').click();
  await chooseTargetTable();
  const documentTableCopy = await copyThroughDialog('confirmation-document-table');
  assert.deepEqual(documentTableCopy.sent.ids, [documentRowSource.id]);
  assert.deepEqual(documentTableCopy.sent.destination, copyRowInto);
  const { targetRow: directAddedRow, canonical: documentCanonical } = await assertCopiedRow(documentTableCopy.result, originalDocumentRowSource);
  assert.deepEqual(directAddedRow.cells, { title: documentRowSource.title });
  await page.waitForURL(`${origin}/${documentCanonical.id}`);
  await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, target.name);
  const documentCopy = page.locator('.document-page');
  await documentCopy.getByText(documentRowBody, { exact: true }).waitFor();
  await documentCopy.locator('.qdb-row-property[data-property-id="preexisting-score"]').waitFor();
  await screenshot(page, 'new-row-canonical-page');
  await switchToSourceWorkspace();

  stage = 'a materialized item copies its compatible numeric cell into the target database';
  const originalItem = await readPage(sourceRowPageId);
  await page.goto(`${origin}/${originalItem.id}`);
  await page.locator('.document-page-menu [data-page-action-menu-trigger]').click();
  await page.locator('.document-page-menu [data-page-action="move"]').click();
  await chooseTargetTable();
  const rowTableCopy = await copyThroughDialog('confirmation-item-table');
  assert.deepEqual(rowTableCopy.sent.ids, [originalItem.id]);
  assert.deepEqual(rowTableCopy.sent.destination, copyRowInto);
  const { targetRow: copiedItemRow, canonical: copiedItem } = await assertCopiedRow(rowTableCopy.result, originalItem);
  assert.notEqual(copiedItemRow.id, materializedRow.id);
  assert.deepEqual(copiedItemRow.cells, { title: materializedRow.title, [existingTargetScore.id]: materializedRow.score });
  assert.deepEqual((await readDb(sourceDatabase.id)).rows, sourceDbBefore.rows);
  await page.waitForURL(`${origin}/${copiedItem.id}`);
  await documentCopy.getByText(rowBody, { exact: true }).waitFor();
  await documentCopy.locator(`.qdb-row-property[data-property-id="${existingTargetScore.id}"]`).getByText('27', { exact: true }).waitFor();
  await screenshot(page, 'copied-item-value');
  await switchToSourceWorkspace();

  stage = 'an unopened item copies from the table into a database without creating its source page';
  const logicalSourceUrl = `${origin}/${sourceDatabase.id}`;
  const sourceBeforeLogicalCopies = await readDb(sourceDatabase.id);
  assert.equal(sourceBeforeLogicalCopies.rows.find(({ id }) => id === lazyRow.id)?.pageId, undefined);
  assert.equal(sourceBeforeLogicalCopies.rows.find(({ id }) => id === materializedRow.id)?.pageId, sourceRowPageId);
  const sourceHydrationRequests: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (path.startsWith(`${databaseApi(sourceDatabase.id)}/row/`) && path.endsWith('/page')) {
      sourceHydrationRequests.push(`${entry.method()} ${path}`);
    }
  });
  diagnosticPage = page;
  await page.bringToFront();
  await page.goto(logicalSourceUrl);
  const originalTable = page.locator('.qdb-page .qdb-table');
  const sourceRow = (id: string) => originalTable.locator(`tr[data-row-id="${id}"]`);
  const unopenedSource = sourceRow(lazyRow.id);
  await unopenedSource.getByText(lazyRow.title, { exact: true }).waitFor();
  await unopenedSource.locator(`td[data-property-id="${scoreProperty.id}"]`).click({ button: 'right', position: { x: 6, y: 6 } });
  const unopenedContextAction = unopenedSource.locator(`.qdb-row-menu:popover-open [data-row-move-action="${lazyRow.id}"]`);
  await unopenedContextAction.waitFor();
  await screenshot(page, 'unopened-item-context-menu');
  await unopenedContextAction.click();
  await chooseTargetTable();
  const logicalRowCopy = await copyThroughDialog('confirmation-unopened-item-table');
  assert.deepEqual(logicalRowCopy.sent.ids, [lazyRow.id]);
  assert.equal(logicalRowCopy.sent.sourceDatabaseId, sourceDatabase.id);
  assert.deepEqual(logicalRowCopy.sent.destination, copyRowInto);
  assert.equal(logicalRowCopy.result.copies.length, 1);
  const { sourceId: logicalId, pageId: unopenedCopyPageId, rowId: unopenedCopyRowId } = logicalRowCopy.result.copies[0];
  assert.equal(logicalId, lazyRow.id);
  assert.ok(unopenedCopyRowId);
  assert.notEqual(unopenedCopyRowId, lazyRow.id);
  assert.notEqual(unopenedCopyPageId, sourceRowPageId);
  assert.notEqual(unopenedCopyPageId, unopenedCopyRowId);
  const copiedUnopened = await readPage(unopenedCopyPageId, target.id, targetActor);
  assert.equal(copiedUnopened.parentId, rowDestination.id);
  assert.equal(copiedUnopened.title, lazyRow.title);
  const copiedUnopenedRow = (await readDb(rowDestination.id, target.id, targetActor)).rows.find(({ id }) => id === unopenedCopyRowId);
  assert.ok(copiedUnopenedRow);
  assert.equal(copiedUnopenedRow.pageId, unopenedCopyPageId);
  assert.deepEqual(copiedUnopenedRow.cells, { title: lazyRow.title, [existingTargetScore.id]: 0 });
  await unopenedSource.getByText(lazyRow.title, { exact: true }).waitFor();
  assert.equal(page.url(), logicalSourceUrl);
  assert.deepEqual(sourceHydrationRequests, []);
  assert.deepEqual(await readDb(sourceDatabase.id), sourceBeforeLogicalCopies);

  diagnosticPage = targetPage;
  await targetPage.goto(`${origin}/${rowDestination.id}`);
  const copiedUnopenedElement = targetTable.locator(`tr[data-row-id="${unopenedCopyRowId}"]`);
  await copiedUnopenedElement.getByText(lazyRow.title, { exact: true }).waitFor();
  await copiedUnopenedElement.locator(`td[data-property-id="${existingTargetScore.id}"]`).getByText('0', { exact: true }).waitFor();
  await targetPage.goto(`${origin}/${unopenedCopyPageId}`);
  await copiedDocument.getByText(lazyRow.title, { exact: true }).waitFor();
  await copiedDocument.locator(`.qdb-row-property[data-property-id="${existingTargetScore.id}"]`).getByText('0', { exact: true }).waitFor();
  await screenshot(targetPage, 'copied-unopened-item-value');

  stage = 'mixed opened and unopened items copy from one table selection into target Private';
  diagnosticPage = page;
  await page.bringToFront();
  for (const { id } of [materializedRow, lazyRow]) {
    await sourceRow(id).hover();
    const checkbox = sourceRow(id).locator(`button[data-select-table-row="${id}"]`);
    await checkbox.click();
    assert.equal(await checkbox.getAttribute('aria-checked'), 'true');
  }
  await page.locator('button[data-table-bulk-move]').click();
  await openTargetWorkspace();
  await page.locator('input[data-library-move-private]').click();
  const mixedCopy = await copyThroughDialog('confirmation-mixed-items-private');
  assert.deepEqual(new Set(mixedCopy.sent.ids), new Set([materializedRow.id, lazyRow.id]));
  assert.equal(mixedCopy.sent.sourceDatabaseId, sourceDatabase.id);
  assert.deepEqual(mixedCopy.sent.destination, { kind: 'private' });
  assert.equal(mixedCopy.result.copies.length, 2);
  assert.deepEqual(new Set(mixedCopy.result.copies.map(({ sourceId }) => sourceId)), new Set([materializedRow.id, lazyRow.id]));
  assert.equal(new Set(mixedCopy.result.copies.map(({ pageId }) => pageId)).size, 2);
  for (const original of [materializedRow, lazyRow]) {
    const entry = mixedCopy.result.copies.find(({ sourceId }) => sourceId === original.id);
    assert.ok(entry);
    assert.equal(entry.rowId, undefined);
    assert.notEqual(entry.pageId, sourceRowPageId);
    assert.notEqual(entry.pageId, unopenedCopyPageId);
    const saved = await readPage(entry.pageId, target.id, targetActor);
    assert.equal(saved.workspaceId, target.id);
    assert.equal(saved.title, original.title);
    assert.equal(saved.type, 'doc');
    assert.ok(!saved.parentId);
    diagnosticPage = targetPage;
    await targetPage.goto(`${origin}/${saved.id}`);
    await copiedDocument.getByText(original.title, { exact: true }).waitFor();
    await copiedDocument.locator('.qdb-row-properties').waitFor({ state: 'hidden' });
    if (original.id === materializedRow.id) await copiedDocument.getByText(rowBody, { exact: true }).waitFor();
  }
  for (const original of [materializedRow, lazyRow]) await sourceRow(original.id).getByText(original.title, { exact: true }).waitFor();
  assert.equal(page.url(), logicalSourceUrl);
  assert.deepEqual(sourceHydrationRequests, []);
  assert.deepEqual(await readDb(sourceDatabase.id), sourceBeforeLogicalCopies);

  stage = 'right-click outside a selected cell rectangle keeps the move scoped to one row';
  const rectangleSource = await makePage('범위 선택으로 복사할 원본 표', { type: 'database' });
  const rectangleRows = [
    { id: 'rectangle-row-one', title: '범위에 포함된 첫 행', score: 10 },
    { id: 'rectangle-row-two', title: '범위에 포함된 둘째 행', score: 0 },
    { id: 'rectangle-row-three', title: '범위 밖에 있는 셋째 행', score: 42 },
  ];
  const [firstRectangleRow, secondRectangleRow, outsideRectangleRow] = rectangleRows;
  await mutate(rectangleSource.id, { type: 'property.add', property: scoreProperty });
  const outsideRectangleProperty = { id: 'rectangle-unselected-column', name: '범위에 포함되지 않은 열', type: 'text' } as const;
  await mutate(rectangleSource.id, { type: 'property.add', property: outsideRectangleProperty });
  for (const { id, title, score } of rectangleRows) {
    await mutate(rectangleSource.id, { type: 'row.add', row: {
      id, cells: { title, [scoreProperty.id]: score }, createdAt: now, updatedAt: now,
    } });
  }
  const rectangleBefore = await readDb(rectangleSource.id);
  assert.ok(rectangleBefore.rows.every(({ pageId }) => pageId === undefined));
  const rectangleTargetBefore = await readDb(rowDestination.id, target.id, targetActor);
  const rectangleSourcePath = databaseApi(rectangleSource.id);
  const rectangleSourceUrl = `${origin}/${rectangleSource.id}`;
  const rectangleSourceWrites: string[] = [];
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    const sourceDatabaseRequest = path === rectangleSourcePath || path.startsWith(`${rectangleSourcePath}/`);
    if ((sourceDatabaseRequest && (entry.method() !== 'GET' || path.endsWith('/page'))) || path === '/api/library/move')
      rectangleSourceWrites.push(`${entry.method()} ${path}`);
  });
  diagnosticPage = page;
  await page.bringToFront();
  await page.goto(rectangleSourceUrl);
  const rectangleCell = (id: string, propertyId: string) => sourceRow(id).locator(`td[data-property-id="${propertyId}"]`);
  const selectRectangle = async () => {
    const bottomLeft = rectangleCell(secondRectangleRow.id, 'title');
    await bottomLeft.press('Escape');
    await bottomLeft.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowUp');
    const selection = originalTable.locator('td[data-table-cell-range]');
    await rectangleCell(secondRectangleRow.id, scoreProperty.id).and(selection).waitFor();
    const cells = await selection.evaluateAll((matches) => matches.map((cell) => [cell.closest('tr')?.dataset.rowId, (cell as HTMLElement).dataset.propertyId]));
    assert.deepEqual(cells, [firstRectangleRow.id, secondRectangleRow.id].flatMap((id) => [[id, 'title'], [id, scoreProperty.id]]));
  };
  const verifyRectangleCopy = async (operation: Awaited<ReturnType<typeof copyThroughDialog>>, expected: typeof rectangleRows) => {
    assert.equal(operation.sent.sourceDatabaseId, rectangleSource.id);
    assert.deepEqual(operation.sent.destination, copyRowInto);
    const expectedIds = expected.map(({ id }) => id);
    assert.deepEqual(operation.sent.ids, expectedIds);
    assert.deepEqual(operation.result.copies.map(({ sourceId }) => sourceId), expectedIds);
    const copied = await readDb(rowDestination.id, target.id, targetActor);
    for (const original of expected) {
      const entry = operation.result.copies.find(({ sourceId }) => sourceId === original.id);
      assert.ok(entry?.rowId);
      const targetRow = copied.rows.find(({ id }) => id === entry.rowId);
      assert.ok(targetRow);
      assert.notEqual(targetRow.id, original.id);
      assert.equal(targetRow.pageId, entry.pageId);
      assert.deepEqual(targetRow.cells, { title: original.title, [existingTargetScore.id]: original.score });
      const canonical = await readPage(entry.pageId, target.id, targetActor);
      assert.equal(canonical.parentId, rowDestination.id);
      assert.equal(canonical.title, original.title);
    }
    assert.equal(page.url(), rectangleSourceUrl);
    assert.deepEqual(rectangleSourceWrites, []);
    assert.deepEqual(await readDb(rectangleSource.id), rectangleBefore);
    return copied;
  };

  await selectRectangle();
  await rectangleCell(outsideRectangleRow.id, scoreProperty.id).click({ button: 'right', position: { x: 6, y: 6 } });
  await sourceRow(outsideRectangleRow.id).locator(`.qdb-row-menu:popover-open [data-row-move-action="${outsideRectangleRow.id}"]`).click();
  await chooseTargetTable();
  const outsideRectangleCopy = await copyThroughDialog('confirmation-outside-cell-selection');
  const afterOutside = await verifyRectangleCopy(outsideRectangleCopy, [outsideRectangleRow]);
  assert.equal(afterOutside.rows.length, rectangleTargetBefore.rows.length + 1);
  assert.deepEqual(afterOutside.rows.filter(({ id }) => id !== outsideRectangleCopy.result.copies[0].rowId), rectangleTargetBefore.rows);

  stage = 'right-click Move uses selected rows even when clicked outside the rectangle columns';
  await selectRectangle();
  const outsideColumnCell = rectangleCell(secondRectangleRow.id, outsideRectangleProperty.id);
  assert.equal(await outsideColumnCell.getAttribute('data-table-cell-range'), null);
  await outsideColumnCell.click({ button: 'right', position: { x: 6, y: 6 } });
  const rectangleMove = page.locator('[role="menu"]:popover-open [data-table-context-move]');
  await rectangleMove.waitFor();
  await screenshot(page, 'rectangle-context-menu');
  await rectangleMove.click();
  await chooseTargetTable();
  const insideRectangleCopy = await copyThroughDialog('confirmation-cell-selection');
  const afterRectangle = await verifyRectangleCopy(insideRectangleCopy, [firstRectangleRow, secondRectangleRow]);
  const selectedCopies = new Set(insideRectangleCopy.result.copies.map(({ rowId }) => rowId));
  assert.equal(afterRectangle.rows.length, afterOutside.rows.length + 2);
  assert.deepEqual(afterRectangle.rows.filter(({ id }) => !selectedCopies.has(id)), afterOutside.rows);

  stage = 'cell-selection menu shares the same rows for duplication and Trash';
  const bulkContextMenu = page.locator('[data-table-context-menu]:popover-open');
  const selectedCount = page.locator('[data-bulk-selection-count="2"]');
  const openRectangleMenu = async () => {
    if (await selectedCount.count()) await page.getByRole('button', { name: '선택 해제', exact: true }).click();
    await selectRectangle();
    await outsideColumnCell.click({ button: 'right', position: { x: 6, y: 6 } });
    await bulkContextMenu.waitFor();
    await selectedCount.waitFor();
  };
  await openRectangleMenu();
  await bulkContextMenu.locator('[data-table-context-trash]').click();
  const trashConfirmation = page.getByRole('dialog', { name: '선택한 항목을 휴지통으로 이동' });
  await trashConfirmation.getByText('선택한 2개 항목을 휴지통으로 이동할까요?', { exact: true }).waitFor();
  await trashConfirmation.getByRole('button', { name: '취소', exact: true }).click();
  assert.deepEqual(await readDb(rectangleSource.id), rectangleBefore);

  await openRectangleMenu();
  const [duplicateResponse] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `${rectangleSourcePath}/mutate` &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.type === 'row.bulkDuplicate'),
    bulkContextMenu.locator('[data-table-context-duplicate]').click(),
  ]);
  assert.ok(duplicateResponse.ok(), await duplicateResponse.text());
  const duplicates = duplicateResponse.request().postDataJSON().rows as { id: string; newId: string }[];
  assert.deepEqual(duplicates.map(({ id }) => id), [firstRectangleRow.id, secondRectangleRow.id]);
  const duplicatedDb = await readDb(rectangleSource.id);
  assert.equal(duplicatedDb.rows.length, rectangleBefore.rows.length + 2);
  for (const { id, newId } of duplicates) {
    assert.deepEqual(duplicatedDb.rows.find((row) => row.id === newId)?.cells,
      rectangleBefore.rows.find((row) => row.id === id)?.cells);
  }
  for (const { newId } of duplicates) await sourceRow(newId).locator('[data-select-table-row]').click();
  await rectangleCell(duplicates[0].newId, scoreProperty.id).click({ button: 'right', position: { x: 6, y: 6 } });
  await bulkContextMenu.locator('[data-table-context-trash]').click();
  const [trashResponse] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `${rectangleSourcePath}/mutate` &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.type === 'row.bulkDelete'),
    trashConfirmation.getByRole('button', { name: '휴지통으로 이동', exact: true }).click(),
  ]);
  assert.ok(trashResponse.ok(), await trashResponse.text());
  assert.deepEqual(trashResponse.request().postDataJSON().ids, duplicates.map(({ newId }) => newId));
  assert.deepEqual((await readDb(rectangleSource.id)).rows, rectangleBefore.rows);

  stage = 'page menus open the newly copied document, database, and item in the target workspace';
  const directDocument = await makePage('문서 메뉴에서 직접 복사할 문서');
  const directDatabase = await makePage('데이터베이스 메뉴에서 직접 복사할 표', { type: 'database' });
  const directBody = '직접 복사한 문서 본문';
  await saveBody(directDocument.id, directBody);
  const directItems = [
    { entry: directDocument, name: 'doc', expectedBody: directBody },
    { entry: directDatabase, name: 'database' },
    { entry: await readPage(sourceRowPageId), name: 'row', expectedBody: rowBody },
  ];
  for (const { entry, name, expectedBody } of directItems) {
    diagnosticPage = page;
    const originalUrl = `${origin}/${entry.id}`;
    await page.goto(originalUrl);
    const menu = entry.type === 'database' ? page.locator('.document-topbar') : page.locator('.document-page-menu');
    await menu.locator('[data-page-action-menu-trigger]').click();
    await menu.locator('[data-page-action="move"]').click();
    await openTargetWorkspace();
    const privateDestination = page.locator('input[data-library-move-private]');
    await privateDestination.waitFor();
    if (entry.type === 'database') {
      await moveSearch.fill(rowDestination.title);
      assert.equal(await page.locator(`input[data-library-move-database="${rowDestination.id}"]`).count(), 0);
      await moveSearch.fill('');
    }
    await privateDestination.click();
    const { sent, result } = await copyThroughDialog(`confirmation-${name}`);
    assert.deepEqual(sent.ids, [entry.id]);
    assert.deepEqual(sent.destination, { kind: 'private' });
    assert.equal(result.copies.length, 1);
    assert.equal(result.copies[0].sourceId, entry.id);
    assert.notEqual(result.copies[0].pageId, entry.id);
    const saved = await readPage(result.copies[0].pageId, target.id, targetActor);
    assert.equal(saved.workspaceId, target.id);
    assert.ok(!saved.parentId);
    assert.equal(saved.type, entry.type);
    await page.waitForURL(`${origin}/${saved.id}`);
    await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, target.name);
    assert.equal((await readPage(entry.id)).workspaceId, source.id);
    if (expectedBody) await page.locator('.document-page').getByText(expectedBody, { exact: true }).waitFor();
    else await page.locator('.qdb-page .qdb-table').waitFor();
    if (name === 'row') {
      await page.locator('.document-page .qdb-row-properties').waitFor({ state: 'hidden' });
      assert.equal((await readPage(entry.id)).parentId, sourceDatabase.id);
      assert.deepEqual((await readDb(sourceDatabase.id)).rows, sourceDbBefore.rows);
      await screenshot(page, 'copied-standalone-item');
    } else {
      await switchToSourceWorkspace();
    }
  }

  assert.deepEqual(runtimeErrors, []);
  console.log('Verified cross-workspace copies from page menus, table rows and cell selections, source row isolation, and workspace access.');
} catch (error) {
  console.error('Workspace copy browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  if (diagnosticPage) {
    console.error('Page:', diagnosticPage.url(), await diagnosticPage.locator('body').innerText().catch(() => ''));
    await screenshotFailure(diagnosticPage);
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}

async function screenshotFailure(page: BrowserPage) {
  await page.screenshot({ path: join(screenshots, 'workspace-copy-browser-failure.png'), fullPage: true }).catch(() => {});
}
