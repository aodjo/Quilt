import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type BrowserContext, type Locator, type Page as BrowserPage } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import type { DbData } from '../../worker/src/lib/database-types';
import type { PageArchiveStatus } from '../../worker/src/lib/page-archive-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const messages = JSON.parse(readFileSync(join(root, 'client/src/i18n/locales/ko.json'), 'utf8')) as Record<string, string>;
const directory = mkdtempSync(join(tmpdir(), 'quilt-page-archive-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','보관 검증 소유자','owner@example.test',1,1,1),
  ('editor','editor','보관 공동 편집자','editor@example.test',1,1,1),
  ('viewer','viewer','읽기 전용 멤버','viewer@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '페이지 보관 검증');
const joinWorkspace = database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)");
joinWorkspace.run(workspace.id, 'editor');
joinWorkspace.run(workspace.id, 'viewer');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'page-archive-browser-fixture-session-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
const runtimeErrors: string[] = [];
let stage = 'fixture';
let diagnosticPage: BrowserPage | undefined;
interface ArchiveResponse { archive: PageArchiveStatus | null }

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
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 960 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      localStorage.setItem(`quilt.workspace.${id}`, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const [owner, editor, viewer] = await Promise.all([signIn('owner'), signIn('editor'), signIn('viewer')]);
  const fetch = (path: string, method = 'GET', data?: unknown, context = owner) =>
    context.request.fetch(`${origin}${path}`, { method, headers: { 'X-Workspace-Id': workspace.id }, ...(data === undefined ? {} : { data }) });
  const request = async <T>(...args: Parameters<typeof fetch>): Promise<T> => {
    const response = await fetch(...args);
    assert.ok(response.ok(), `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields });
  const blocks = (text: string) => JSON.stringify([{
    id: 'archive-fixture-paragraph', type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text, styles: {} }],
  }]);
  const saveBody = (document: Page | { id: string }, text: string) =>
    request(`/api/pages/${document.id}/content`, 'PUT', { content: blocks(text) });
  const share = (document: Page, email: string, permission: 'edit' | 'view') =>
    request(`/api/pages/${document.id}/sharing/people`, 'POST', { email, permission });
  const archivePath = (id: string) => `/api/pages/${id}/archive`;
  const state = (id: string, context = owner) => request<ArchiveResponse>(archivePath(id), 'GET', undefined, context);
  const tracePage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    diagnosticPage = page;
    return page;
  };
  const screenshot = (page: BrowserPage, name: string) =>
    page.screenshot({ path: join(screenshots, `page-archive-${name}.png`), fullPage: true });
  const banner = (page: BrowserPage) => page.locator('[data-page-archive-banner]');
  const menuAction = async (menu: Locator, name: string) => {
    await menu.locator('[data-page-action-menu-trigger]').click();
    await menu.locator(`[data-page-action="${name}"]:visible`).click();
  };
  const changeArchive = async (page: BrowserPage, id: string, archived: boolean, trigger: () => Promise<unknown>) => {
    const [response] = await Promise.all([
      page.waitForResponse((result) => new URL(result.url()).pathname === archivePath(id) && result.request().method() === 'PUT'),
      trigger(),
    ]);
    assert.ok(response.ok(), `Changing archive state failed: ${await response.text()}`);
    assert.deepEqual(response.request().postDataJSON(), { archived });
    return response.json() as Promise<ArchiveResponse>;
  };

  const parent = await makePage('보관 검증 상위 문서');
  const child = await makePage('보관 검증 하위 문서', { parentId: parent.id });
  const independentlyArchived = await makePage('별도로 보관한 하위 문서', { parentId: parent.id });
  const current = await makePage('보관 검증 현재 문서');
  const parentBody = '보관 전후 그대로 이어지는 문서 본문';
  const childBody = '상위 보관 중에도 열리는 하위 본문';
  const separateBody = '부모 보관 해제와 별도의 하위 내용';
  await saveBody(parent, parentBody);
  await saveBody(child, childBody);
  await saveBody(independentlyArchived, separateBody);
  await share(parent, 'editor@example.test', 'edit');
  await share(child, 'viewer@example.test', 'view');
  await share(current, 'editor@example.test', 'view');
  await request(`/api/pages/${child.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const { publication } = await request<{ publication: { slug: string } }>(`/api/hosting/pages/${child.id}/publication`, 'PUT', {
    title: child.title, content: blocks(childBody),
  });

  stage = 'ordinary editor archives a page, sidebar hides it, and old page link remains';
  const page = await tracePage(editor);
  await page.goto(`${origin}/${independentlyArchived.id}`);
  const documentActions = page.locator('.document-page-menu');
  await page.getByText(separateBody, { exact: true }).waitFor();
  const separateArchive = await changeArchive(page, independentlyArchived.id, true, () => menuAction(documentActions, 'archive'));
  assert.equal(separateArchive.archive?.pageId, independentlyArchived.id);
  await banner(page).waitFor();
  await page.goto(`${origin}/${parent.id}`);
  const parentInSidebar = page.locator('.sidebar').getByText(parent.title, { exact: true });
  await parentInSidebar.waitFor();
  const archived = await changeArchive(page, parent.id, true, () => menuAction(documentActions, 'archive'));
  assert.equal(archived.archive?.pageId, parent.id);
  assert.equal(archived.archive?.actorName, '보관 공동 편집자');
  assert.equal(archived.archive?.canUnarchive, true);
  await banner(page).getByText(/보관 공동 편집자/).waitFor();
  await page.getByText(parentBody, { exact: true }).waitFor();
  await parentInSidebar.waitFor({ state: 'hidden' });
  await page.reload();
  await banner(page).waitFor();
  assert.equal(await parentInSidebar.count(), 0);
  assert.equal(new URL(page.url()).pathname, `/${parent.id}`);
  const [mainBounds, bannerBounds, topbarBounds, bodyBounds] = await Promise.all([
    page.locator('.main').boundingBox(),
    banner(page).boundingBox(),
    page.locator('.document-topbar').boundingBox(),
    page.getByText(parentBody, { exact: true }).boundingBox(),
  ]);
  assert.ok(mainBounds && bannerBounds && topbarBounds && bodyBounds);
  assert.ok(bannerBounds.height > 0 && bannerBounds.height <= 100);
  assert.ok(bannerBounds.width >= mainBounds.width - 2);
  assert.ok(bannerBounds.y + 1 >= topbarBounds.y + topbarBounds.height);
  assert.ok(bodyBounds.y >= bannerBounds.y + bannerBounds.height);
  await screenshot(page, 'direct');

  stage = 'ancestor archive inherits, masks inaccessible parent, and leaves existing shares';
  await page.goto(`${origin}/${child.id}`);
  await banner(page).locator(`a[href="/${parent.id}"]`).waitFor();
  assert.equal(await banner(page).locator('[data-page-unarchive]').count(), 0);
  assert.equal((await state(child.id, editor)).archive?.pageId, parent.id);
  assert.equal((await state(independentlyArchived.id)).archive?.pageId, independentlyArchived.id);
  const indirect = await request<ArchiveResponse>(archivePath(child.id), 'PUT', { archived: false }, editor);
  assert.equal(indirect.archive?.inherited, true);
  assert.equal((await state(parent.id)).archive?.pageId, parent.id);
  await screenshot(page, 'inherited');

  const viewerPage = await tracePage(viewer);
  await viewerPage.goto(`${origin}/${child.id}`);
  await viewerPage.getByText(childBody, { exact: true }).waitFor();
  await banner(viewerPage).waitFor();
  assert.equal(await banner(viewerPage).locator('[data-page-unarchive]').count(), 0);
  assert.equal(await banner(viewerPage).getByText(parent.title, { exact: true }).count(), 0);
  assert.equal(await banner(viewerPage).locator(`a[href="/${parent.id}"]`).count(), 0);
  const masked = (await state(child.id, viewer)).archive;
  assert.equal(masked?.inherited, true);
  assert.equal(masked?.pageId, child.id);
  assert.equal(masked?.actorName, undefined);
  assert.equal((await fetch(archivePath(child.id), 'PUT', { archived: true }, viewer)).status(), 403);
  assert.equal((await fetch(`/api/pages/${parent.id}`, 'GET', undefined, viewer)).status(), 403);
  await viewerPage.close();
  diagnosticPage = page;

  const linkResponse = await globalThis.fetch(`${origin}/api/link-pages/${child.id}`);
  const linkedBody = await linkResponse.text();
  assert.ok(linkResponse.ok, linkedBody);
  assert.ok(linkedBody.includes(childBody));
  const frozen = await globalThis.fetch(`${origin}/api/public/${publication.slug}`);
  const frozenBody = await frozen.text();
  assert.ok(frozen.ok, frozenBody);
  assert.ok(frozenBody.includes(childBody));
  const ordinaryTrash = await request<{ items: { pageId: string }[] }>('/api/trash');
  assert.ok(!ordinaryTrash.items.some(({ pageId }) => [parent.id, child.id, independentlyArchived.id].includes(pageId)));

  stage = 'ordinary Search defaults active and archive modifiers are exact';
  await page.locator('.sidebar').getByRole('button', { name: messages['sidebar.search'], exact: false }).click();
  const search = page.locator('.search-dialog');
  const searchStatus = search.locator('select[data-search-content-status]');
  await searchStatus.waitFor();
  assert.equal(await searchStatus.inputValue(), 'active');
  await search.locator('.search-input').fill('보관 검증');
  const result = (id: string) => search.locator(`a[href="/${id}"]`);
  const archivedResult = (id: string) => search.locator(`a[href="/${id}"][data-search-archived]`);
  await result(current.id).waitFor();
  assert.equal(await result(parent.id).count(), 0);
  assert.equal(await result(child.id).count(), 0);
  await searchStatus.selectOption('archived');
  await archivedResult(parent.id).waitFor();
  await archivedResult(child.id).waitFor();
  assert.equal(await result(current.id).count(), 0);
  await searchStatus.selectOption('active');
  await result(parent.id).waitFor({ state: 'hidden' });
  await result(child.id).waitFor({ state: 'hidden' });
  await searchStatus.selectOption('all');
  await result(parent.id).waitFor();
  await screenshot(page, 'search');
  await page.keyboard.press('Escape');
  await search.waitFor({ state: 'hidden' });

  stage = 'owner Content Search keeps archive independent of Trash status';
  const ownerPage = await tracePage(owner);
  await ownerPage.goto(origin);
  await ownerPage.locator('.sidebar .sidebar-header-btn').click();
  await ownerPage.locator('.workspace-account-menu').getByRole('button', { name: messages['sidebar.settings'], exact: true }).click();
  await ownerPage.locator('[data-workspace-settings-tab="content-search"]').click();
  const contentStatus = ownerPage.locator('select[data-workspace-content-status]');
  const contentRow = (id: string) => ownerPage.locator(`[data-workspace-content-row="${id}"]`);
  assert.equal(await contentStatus.inputValue(), 'active');
  await ownerPage.locator('[data-workspace-content-filter-toggle]').click();
  const archiveStatus = ownerPage.locator('select[data-workspace-content-archive-status]');
  await archiveStatus.selectOption('active');
  await contentRow(current.id).waitFor();
  await contentRow(parent.id).waitFor({ state: 'hidden' });
  await archiveStatus.selectOption('archived');
  await ownerPage.locator(`[data-workspace-content-row="${parent.id}"][data-workspace-content-archived]`).waitFor();
  await ownerPage.locator(`[data-workspace-content-row="${child.id}"][data-workspace-content-archived]`).waitFor();
  assert.equal(await contentRow(current.id).count(), 0);
  await archiveStatus.selectOption('all');
  await contentRow(current.id).waitFor();
  await contentRow(parent.id).waitFor();
  await screenshot(ownerPage, 'content-search');
  await contentStatus.selectOption('trash');
  await contentRow(parent.id).waitFor({ state: 'hidden' });

  stage = 'unarchive the ancestor without clearing a separately archived child';
  await page.goto(`${origin}/${parent.id}`);
  await banner(page).waitFor();
  const unarchived = await changeArchive(page, parent.id, false, () => banner(page).locator('[data-page-unarchive]').click());
  assert.equal(unarchived.archive, null);
  await banner(page).waitFor({ state: 'hidden' });
  await parentInSidebar.waitFor();
  assert.equal((await state(child.id, viewer)).archive, null);
  assert.equal((await state(independentlyArchived.id)).archive?.pageId, independentlyArchived.id);
  const restoredParent = await request<Page & { content: string; permission: string }>(`/api/pages/${parent.id}`, 'GET', undefined, editor);
  assert.equal(restoredParent.id, parent.id);
  assert.equal(restoredParent.permission, 'edit');
  assert.deepEqual(parseContent(restoredParent.content), parseContent(blocks(parentBody)));

  stage = 'archived row retains cells and its own item page';
  const source = await makePage('보관 검증 데이터베이스', { type: 'database' });
  const sourceApi = `/api/database/${source.id}`;
  const rowArchivedId = 'archive-row';
  const rowActiveId = 'current-row';
  const retainedChildId = 'archive-active-child';
  const now = new Date().toISOString();
  await request(`${sourceApi}/mutate`, 'POST', { type: 'database.subItems', enabled: true });
  for (const [id, title] of [
    [rowArchivedId, '독립 보관 행'],
    [rowActiveId, '계속 보이는 행'],
    [retainedChildId, '보관한 행의 활성 하위 항목'],
  ]) {
    await request(`${sourceApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now },
    });
  }
  await request(`${sourceApi}/mutate`, 'POST', { type: 'row.reparent', id: rowArchivedId, parentRowId: rowActiveId });
  await request(`${sourceApi}/mutate`, 'POST', { type: 'row.reparent', id: retainedChildId, parentRowId: rowArchivedId });
  const [table] = (await request<DbData>(sourceApi)).views;
  const board = { ...table, id: 'archive-board', name: '보관 확인 보드', type: 'board',
    subItemsFilter: 'all', subItemsDisplay: 'cards' };
  await request(`${sourceApi}/mutate`, 'POST', { type: 'view.add', view: board });
  const { pageId: rowArchivedPageId } = await request<{ pageId: string }>(`${sourceApi}/row/${rowArchivedId}/page`);
  const { pageId: rowActivePageId } = await request<{ pageId: string }>(`${sourceApi}/row/${rowActiveId}/page`);
  const rowBody = '보관한 행에 남아 있는 원래 항목 본문';
  await saveBody({ id: rowArchivedPageId }, rowBody);
  const beforeDatabase = await request<DbData>(sourceApi);
  const tableUrl = `${origin}/${source.id}?view=${table.id}`;
  await ownerPage.goto(tableUrl);
  const databaseMenu = ownerPage.locator('.database-page-menu');
  const row = (id: string) => ownerPage.locator(`.qdb-table tr[data-row-id="${id}"]`);
  const archiveView = ownerPage.locator('[data-database-archive-mode]');
  const viewArchivedRows = async () => {
    await ownerPage.getByRole('button', { name: messages['dbx.viewSettings'], exact: true }).click();
    await ownerPage.locator('[data-database-view-archived]').click();
    await archiveView.waitFor();
  };
  const expandRowParent = async () => {
    await row(rowActiveId).waitFor();
    if (!(await row(rowArchivedId).isVisible())) await row(rowActiveId).locator('.qdb-subitem-toggle').click();
  };
  await expandRowParent();
  await row(rowArchivedId).locator('.qdb-row-actions').click();
  await changeArchive(ownerPage, rowArchivedPageId, true, () => row(rowArchivedId).locator(`[data-row-archive-action="${rowArchivedId}"]`).click());
  const archivedRows = await request<DbData>(sourceApi);
  assert.deepEqual(archivedRows.archivedRowIds, [rowArchivedId]);
  assert.deepEqual(archivedRows.rows, beforeDatabase.rows);
  await row(rowArchivedId).waitFor({ state: 'hidden' });
  await row(rowActiveId).waitFor();
  await viewArchivedRows();
  await row(rowArchivedId).waitFor();
  assert.equal(await row(rowActiveId).count(), 0);
  await screenshot(ownerPage, 'database-archived-rows');
  await ownerPage.locator('[data-database-exit-archive]').click();
  await archiveView.waitFor({ state: 'hidden' });
  await row(rowActiveId).waitFor();

  stage = 'Board keeps active descendants and can find an archived sub-item without its parent';
  await ownerPage.goto(`${origin}/${source.id}?view=${board.id}`);
  const card = (id: string) => ownerPage.locator(`.qdb-board .qdb-card[data-row-id="${id}"]`);
  await card(rowActiveId).waitFor();
  await card(retainedChildId).waitFor();
  assert.equal(await card(rowArchivedId).count(), 0);
  await viewArchivedRows();
  await card(rowArchivedId).waitFor();
  assert.equal(await card(rowActiveId).count(), 0);
  assert.equal(await card(retainedChildId).count(), 0);
  await screenshot(ownerPage, 'board-archived-subitem');

  stage = 'a structure-locked database exposes archived rows through its page menu';
  await request(`${sourceApi}/mutate`, 'POST', { type: 'database.lock', scope: 'everyone', locked: true });
  await ownerPage.goto(tableUrl);
  await row(rowActiveId).waitFor();
  await ownerPage.locator('.qdb-tools [data-database-tool="settings"]').click();
  const lockedSettings = ownerPage.locator('dialog[data-view-settings-panel]');
  await lockedSettings.locator('[data-database-lock-status]').waitFor();
  assert.equal(await lockedSettings.locator('[data-view-settings-section="layout"]').count(), 0);
  await ownerPage.keyboard.press('Escape');
  await lockedSettings.waitFor({ state: 'hidden' });
  await menuAction(databaseMenu, 'view-archived');
  await archiveView.waitFor();
  await row(rowArchivedId).waitFor();
  assert.equal(await row(rowActiveId).count(), 0);
  await request(`${sourceApi}/mutate`, 'POST', { type: 'database.lock', scope: 'everyone', locked: false });
  await ownerPage.goto(tableUrl);

  stage = 'database page archive keeps normal rows and item document access';
  await changeArchive(ownerPage, source.id, true, () => menuAction(databaseMenu, 'archive'));
  await banner(ownerPage).waitFor();
  await row(rowActiveId).waitFor();
  assert.equal(await row(rowArchivedId).count(), 0);
  await screenshot(ownerPage, 'database');
  assert.equal((await state(rowActivePageId)).archive?.pageId, source.id);
  assert.equal((await state(rowActivePageId)).archive?.inherited, true);
  assert.deepEqual((await request<DbData>(sourceApi)).archivedRowIds, [rowArchivedId]);
  await changeArchive(ownerPage, source.id, false, () => banner(ownerPage).locator('[data-page-unarchive]').click());
  await banner(ownerPage).waitFor({ state: 'hidden' });
  await row(rowActiveId).waitFor();
  assert.equal((await state(rowActivePageId)).archive, null);
  assert.equal((await state(rowArchivedPageId)).archive?.pageId, rowArchivedPageId);

  await viewArchivedRows();
  await row(rowArchivedId).locator('.qdb-open-row').click();
  const item = ownerPage.locator('.qdb-row-detail');
  await item.locator('[data-page-archive-banner="direct"]').waitFor();
  await item.getByText(rowBody, { exact: true }).waitFor();
  await changeArchive(ownerPage, rowArchivedPageId, false, () => item.locator('[data-page-unarchive]').click());
  await item.locator('[data-page-archive-banner]').waitFor({ state: 'hidden' });
  await ownerPage.goto(tableUrl);
  await expandRowParent();
  await row(rowArchivedId).waitFor();
  await row(rowActiveId).waitFor();
  const afterDatabase = await request<DbData>(sourceApi);
  assert.deepEqual(afterDatabase.rows, beforeDatabase.rows);
  assert.deepEqual(afterDatabase.views, beforeDatabase.views);
  assert.deepEqual(runtimeErrors, []);
  console.log('Verified: ordinary and database archive, inherited permissions, Search/Content Search, retained links and original row contents');
} catch (error) {
  console.error('Page archive browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  const page = diagnosticPage;
  if (page) {
    console.error('Page:', page.url(), await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({ path: join(screenshots, 'page-archive-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
