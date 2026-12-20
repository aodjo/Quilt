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
import { createWorkspace } from '../../worker/src/db/workspaces';
import type { DbData, DbMutation, DbView } from '../../worker/src/lib/database-types';
import type { SidebarLayout } from '../../worker/src/lib/sidebar-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), 'quilt-sidebar-pins-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','고정 보기 소유자','owner@example.test',1,1,1),
  ('member','member','고정 보기 멤버','member@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '고정 보기 첫 워크스페이스');
const other = await createWorkspace(database.binding(), 'owner', '고정 보기 다른 워크스페이스');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
  .run(workspace.id, 'member');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'sidebar-pins-browser-fixture-session-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
const runtimeErrors: string[] = [];
let stage = 'fixture';
let diagnosticPage: BrowserPage | undefined;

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
    await context.addInitScript(({ id, selected }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, selected);
    }, { id, selected: workspace.id });
    return context;
  };
  const [owner, member] = await Promise.all([signIn('owner'), signIn('member')]);
  const fetch = (path: string, method = 'GET', body?: unknown, context = owner, workspaceId = workspace.id) =>
    context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspaceId }, ...(body === undefined ? {} : { data: body }),
    });
  const request = async <T>(...args: Parameters<typeof fetch>): Promise<T> => {
    const response = await fetch(...args);
    assert.ok(response.ok(), `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, type: Page['type'], workspaceId = workspace.id) =>
    request<Page>('/api/pages', 'POST', { title, type, scope: 'personal' }, owner, workspaceId);
  const apiPath = (page: Page) => `/api/database/${page.id}`;
  const mutate = (page: Page, operation: DbMutation, workspaceId = workspace.id) =>
    request<DbData>(`${apiPath(page)}/mutate`, 'POST', operation, owner, workspaceId);
  const screenshot = (page: BrowserPage, name: string) =>
    page.screenshot({ path: join(screenshots, `sidebar-pins-${name}.png`), fullPage: true });
  const tracePage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    diagnosticPage = page;
    return page;
  };

  // Create actual database rows and views using the same persistence path as the editor.
  const source = await makePage('고정 보기 원본 데이터베이스', 'database');
  const outside = await makePage('다른 워크스페이스 데이터베이스', 'database', other.id);
  const linkedHost = await makePage('고정된 연결 보기 문서', 'doc');
  const afterProperty = await mutate(source, {
    type: 'property.add', property: { id: 'rank', name: '순위', type: 'number' },
  });
  const { views: [originalTable] } = await mutate(source, {
    type: 'property.add', property: { id: 'stage', name: '단계', type: 'select', options: [
      { id: 'open', name: '진행', color: 'blue' }, { id: 'closed', name: '종료', color: 'gray' },
    ] },
  });
  assert.ok(afterProperty.schema.properties.some(({ id }) => id === 'rank'));
  const table: DbView = { ...originalTable, name: '고정 선별 표',
    filters: [{ id: 'table-filter', propertyId: 'rank', operator: 'gte', value: 2 }],
    sorts: [{ propertyId: 'rank', direction: 'desc' }] };
  await mutate(source, { type: 'view.update', id: table.id, patch: { name: table.name, filters: table.filters, sorts: table.sorts } });
  const board: DbView = { ...table, id: 'sidebar-board', type: 'board', name: '고정 진행 보드',
    filters: [{ id: 'board-filter', propertyId: 'stage', operator: 'equals', value: 'open' }], sorts: [] };
  const third: DbView = { ...table, id: 'sidebar-list', type: 'list', name: '고정 전체 목록', filters: [], sorts: [] };
  const fourth: DbView = { ...table, id: 'sidebar-gallery', type: 'gallery', name: '고정 카드 갤러리', filters: [], sorts: [] };
  const grouped: DbView = { ...table, id: 'sidebar-grouped', name: '그룹별 보기', groupBy: 'stage' };
  for (const view of [board, third, fourth, grouped]) await mutate(source, { type: 'view.add', view });
  const now = new Date().toISOString();
  const rows = [
    { id: 'low-rank', title: '표에서만 숨는 낮은 순위', rank: 1, stage: 'open' },
    { id: 'middle-rank', title: '가운데 순위 작업', rank: 2, stage: 'open' },
    { id: 'highest-rank', title: '맨 앞 순위 작업', rank: 3, stage: 'closed' },
    ...Array.from({ length: 4 }, (_, index) => ({ id: `extra-${index}`, title: `미리보기 한도 검증 ${index + 1}`, rank: -index - 1, stage: 'closed' })),
  ];
  for (const { id, ...cells } of rows) {
    await mutate(source, { type: 'row.add', row: { id, cells, createdAt: now, updatedAt: now } });
  }
  await request(`/api/pages/${source.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  const linkedView = { ...table, id: crypto.randomUUID(), name: '별도 필터 연결 보기',
    filters: [{ id: 'linked-filter', propertyId: 'rank', operator: 'equals' as const, value: 2 }], sorts: [] };
  const { id: linkId } = await request<{ id: string }>(`${apiPath(source)}/linked`, 'POST', {
    id: linkedView.id, pageId: linkedHost.id, view: linkedView,
  });
  const initialDatabase = await request<DbData>(apiPath(source));

  const page = await tracePage(owner);
  const sidebar = (tab = page) => tab.locator('.sidebar');
  const sidebarPath = '/api/sidebar';
  const readPins = (context = owner, workspaceId = workspace.id) => request<SidebarLayout>(sidebarPath, 'GET', undefined, context, workspaceId);
  const storedTab = async (tabId: string, context = owner) => {
    const tab = (await readPins(context)).tabs.find(({ id }) => id === tabId);
    assert.ok(tab, `Missing sidebar tab ${tabId}`);
    return tab;
  };
  const preference = async (tab: BrowserPage, type: string, trigger: () => Promise<unknown>) => {
    const [response] = await Promise.all([
      tab.waitForResponse((result) => new URL(result.url()).pathname === sidebarPath &&
        result.request().method() === 'PATCH' && result.request().postDataJSON()?.type === type),
      trigger(),
    ]);
    assert.ok(response.ok(), `${type} failed: ${await response.text()}`);
    return { sent: response.request().postDataJSON() as Record<string, unknown>, state: await response.json() as SidebarLayout };
  };
  const tabButton = (id: string, tab = page) => sidebar(tab).locator(`button[data-sidebar-tab="${id}"]`);
  const pin = (view: DbView, tab = page) => sidebar(tab).locator(`[data-sidebar-pin-view="${view.id}"]`);
  const pinRow = (view: DbView, rowId: string, tab = page) => pin(view, tab).locator(`[data-sidebar-pin-row="${rowId}"]`);
  const rowIds = (view: DbView, tab = page) => pin(view, tab).locator('[data-sidebar-pin-row]').evaluateAll((items) =>
    items.map((item) => item.getAttribute('data-sidebar-pin-row')),
  );
  const viewPath = (database: Page, view: DbView) => `/${database.id}?${new URLSearchParams({ view: view.id })}`;
  const openSource = async (database: Page, view: DbView, tab = page) => {
    await tab.goto(`${origin}${viewPath(database, view)}`);
    await tab.getByRole('heading', { level: 1, name: database.title, exact: true }).waitFor();
    await tab.locator(`button[data-view-id="${view.id}"][aria-selected="true"]`).waitFor();
  };
  const pinAction = async (kind: 'add' | 'delete', tab = page) => {
    await tab.locator('.qdb-page .qdb-view-actions-trigger').click();
    const action = tab.locator(`[data-database-sidebar-pin="${kind}"]:visible`);
    await action.waitFor();
    return action;
  };
  const addPin = async (view: DbView, tabId: string, tab = page) => {
    const action = await pinAction('add', tab);
    const { sent } = await preference(tab, 'pin.add', () => action.click());
    assert.deepEqual(sent, { type: 'pin.add', tabId, target: { kind: 'database', databaseId: source.id, viewId: view.id } });
    await pin(view, tab).waitFor();
  };
  const selectTab = async (id: string, tab = page) => {
    const button = tabButton(id, tab);
    if (await button.getAttribute('aria-selected') !== 'true') await button.click();
    await button.and(tab.locator('[aria-selected="true"]')).waitFor();
  };

  stage = 'pin a physical Table and Board from the real view menus';
  await openSource(source, table);
  assert.equal(initialDatabase.rows.length, rows.length);
  await tabButton('home').waitFor();
  await addPin(table, 'home');
  await pinRow(table, 'highest-rank').waitFor();
  assert.deepEqual(await rowIds(table), ['highest-rank', 'middle-rank']);
  const tableLink = pin(table).locator('[data-sidebar-pin-link]');
  assert.equal(await tableLink.getAttribute('href'), viewPath(source, table));
  const toggle = pin(table).locator('[data-sidebar-pin-toggle]');
  await toggle.click();
  await pinRow(table, 'highest-rank').waitFor({ state: 'hidden' });
  await toggle.click();
  await pinRow(table, 'highest-rank').waitFor();
  await openSource(source, board);
  await addPin(board, 'home');
  await pinRow(board, 'low-rank').waitFor();
  assert.deepEqual(new Set(await rowIds(board)), new Set(['middle-rank', 'low-rank']));
  await tableLink.click();
  await page.waitForURL(`${origin}${viewPath(source, table)}`);
  await page.locator(`button[data-view-id="${table.id}"][aria-selected="true"]`).waitFor();
  await pinRow(table, 'middle-rank').click();
  await page.waitForURL((url) => url.pathname === `/${source.id}` && url.searchParams.get('view') === table.id && url.searchParams.get('row') === 'middle-rank');
  await page.locator('.qdb-row-detail').getByText('가운데 순위 작업', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.qdb-row-detail').waitFor({ state: 'hidden' });
  await screenshot(page, 'home-views');

  stage = 'grouped views cannot be pinned';
  await openSource(source, grouped);
  await page.locator('.qdb-page .qdb-view-actions-trigger').click();
  await page.locator('.qdb-view-menu:popover-open').waitFor();
  const groupedPinAction = page.locator('[data-database-sidebar-pin="add"]:visible');
  assert.ok(await groupedPinAction.count() === 0 || await groupedPinAction.isDisabled());
  await page.keyboard.press('Escape');
  await openSource(source, table);

  stage = 'view rename, saved filter and sort changes are reflected by the existing pins';
  const updatedName = '이름을 바꾼 고정 표';
  const updatedTable = await mutate(source, { type: 'view.update', id: table.id, patch: {
    name: updatedName,
    filters: [{ id: 'table-filter', propertyId: 'rank', operator: 'gte', value: 1 }],
    sorts: [{ propertyId: 'rank', direction: 'asc' }],
  } });
  const savedView = updatedTable.views.find(({ id }) => id === table.id)!;
  await page.reload();
  await tableLink.getByText(updatedName, { exact: true }).waitFor();
  await pinRow(table, 'low-rank').waitFor();
  assert.deepEqual(await rowIds(table), ['low-rank', 'middle-rank', 'highest-rank']);
  assert.deepEqual(await tableLink.getAttribute('href'), viewPath(source, savedView));

  stage = 'create a named custom tab and enforce three pins without affecting Home';
  await tabButton('home').click({ button: 'right' });
  const { sent: tabAdd } = await preference(page, 'tab.add', () => sidebar().locator('button[data-sidebar-tab-add]').click());
  const customId = String(tabAdd.id);
  assert.notEqual(customId, 'home');
  const nameInput = page.locator('input[data-sidebar-tab-name]');
  await nameInput.fill('팀 고정 작업');
  const { sent: tabRename } = await preference(page, 'tab.rename', () => page.locator('button[data-sidebar-tab-save]').click());
  assert.deepEqual(tabRename, { type: 'tab.rename', id: customId, name: '팀 고정 작업' });
  await tabButton(customId).getByText('팀 고정 작업', { exact: true }).waitFor();
  assert.equal(await pin(board).count(), 0);
  await addPin(savedView, customId);
  for (const next of [board, third]) {
    await openSource(source, next);
    await addPin(next, customId);
  }
  await pin(third).locator('[data-sidebar-pin-row]').first().waitFor();
  assert.equal((await rowIds(third)).length, 5);
  assert.equal(await pin(third).locator('a.sidebar-pin-more').getAttribute('href'), viewPath(source, third));
  await pin(third).locator('[data-sidebar-pin-settings] button[data-page-action-menu-trigger]').click();
  await pin(third).locator('button[data-page-action="pin-edit"]').click();
  await page.locator('input[data-sidebar-pin-label]').fill('팀 전체 작업');
  await page.locator('select[data-sidebar-pin-item-limit]').selectOption('10');
  const workspaceDialog = await page.locator('dialog.sidebar-settings-dialog:modal').boundingBox();
  const viewport = page.viewportSize()!;
  assert.ok(workspaceDialog &&
    Math.abs(workspaceDialog.x + workspaceDialog.width / 2 - viewport.width / 2) <= 2 &&
    Math.abs(workspaceDialog.y + workspaceDialog.height / 2 - viewport.height / 2) <= 2, JSON.stringify(workspaceDialog));
  await screenshot(page, 'settings');
  const { sent: pinUpdate } = await preference(page, 'pin.update', () => page.locator('button[data-sidebar-pin-save]').click());
  assert.deepEqual(pinUpdate.patch, { label: '팀 전체 작업', itemLimit: 10, hidePageIcon: false });
  await pin(third).locator('[data-sidebar-pin-link]').getByText('팀 전체 작업', { exact: true }).waitFor();
  assert.equal((await rowIds(third)).length, rows.length);
  await openSource(source, fourth);
  assert.equal(await (await pinAction('add')).isDisabled(), true);
  await page.keyboard.press('Escape');
  assert.deepEqual(new Set((await storedTab(customId)).pins.map(({ viewId }) => viewId)), new Set([table.id, board.id, third.id]));
  assert.deepEqual(new Set((await storedTab('home')).pins.map(({ viewId }) => viewId)), new Set([table.id, board.id]));
  await screenshot(page, 'custom-tab');

  stage = 'remove a single pin and retain the real data and view';
  const beforeRemoval = await request<DbData>(apiPath(source));
  const boardPinId = (await storedTab(customId)).pins.find(({ viewId }) => viewId === board.id)?.id;
  assert.ok(boardPinId);
  await pin(board).locator('[data-sidebar-pin-settings] button[data-page-action-menu-trigger]').click();
  const remove = pin(board).locator('button[data-page-action="pin-remove"]');
  const { sent: pinRemove } = await preference(page, 'pin.delete', () => remove.click());
  assert.deepEqual(pinRemove, { type: 'pin.delete', tabId: customId, pinId: boardPinId });
  await pin(board).waitFor({ state: 'hidden' });
  const afterRemoval = await request<DbData>(apiPath(source));
  assert.deepEqual(afterRemoval.views, beforeRemoval.views);
  assert.deepEqual(afterRemoval.rows, beforeRemoval.rows);
  await page.reload();
  await pin(third).waitFor();
  assert.equal(await pin(board).count(), 0);
  const otherOwnerPage = await tracePage(await signIn('owner'));
  await otherOwnerPage.goto(origin);
  await tabButton(customId, otherOwnerPage).waitFor();
  await pin(board, otherOwnerPage).waitFor();
  await tabButton('home', otherOwnerPage).focus();
  await otherOwnerPage.keyboard.press('End');
  await pin(third, otherOwnerPage).waitFor();
  assert.equal(await pin(board, otherOwnerPage).count(), 0);
  diagnosticPage = page;

  stage = 'pin an independent linked view with its own stored filter';
  await page.goto(`${origin}/${linkedHost.id}`);
  const linkedBlock = page.locator('.quilt-linked-database');
  await linkedBlock.waitFor();
  const linkedMenu = linkedBlock.locator('[data-linked-sidebar-pin-menu]');
  await linkedMenu.locator('[data-page-action-menu-trigger]').click();
  const linkedAction = linkedMenu.locator('[data-page-action="sidebar-pin-add"]');
  const { sent: linkedPin } = await preference(page, 'pin.add', () => linkedAction.click());
  assert.deepEqual(linkedPin, { type: 'pin.add', tabId: customId, target: { kind: 'linked', linkId } });
  const linkedProjection = { ...linkedView, id: linkId };
  await pinRow(linkedProjection, 'middle-rank').waitFor();
  assert.deepEqual(await rowIds(linkedProjection), ['middle-rank']);
  const linkedPath = `/${source.id}?${new URLSearchParams({ linkedView: linkId })}`;
  await pin(linkedProjection).locator('[data-sidebar-pin-link]').click();
  await page.waitForURL(`${origin}${linkedPath}`);
  await page.locator('.qdb-table [data-row-id="middle-rank"]').waitFor();
  assert.equal(await page.locator('.qdb-table [data-row-id="highest-rank"]').count(), 0);

  stage = 'viewer pin remains personal and disappears after source access is revoked';
  const memberPage = await tracePage(member);
  await openSource(source, savedView, memberPage);
  await tabButton('home', memberPage).waitFor();
  assert.equal(await tabButton(customId, memberPage).count(), 0);
  assert.equal(await pin(savedView, memberPage).count(), 0);
  await addPin(savedView, 'home', memberPage);
  await pinRow(savedView, 'low-rank', memberPage).waitFor();
  await request(`/api/pages/${source.id}/sharing/people/member`, 'DELETE');
  assert.equal((await fetch(apiPath(source), 'GET', undefined, member)).status(), 403);
  assert.equal((await storedTab('home', member)).pins.length, 0);
  await memberPage.goto(origin);
  await tabButton('home', memberPage).waitFor();
  assert.equal(await pin(savedView, memberPage).count(), 0);
  assert.equal((await storedTab('home')).pins.length, 2);
  diagnosticPage = page;

  stage = 'workspace switching and 390px sidebar drawer preserve expected tab scope';
  const switchWorkspace = async (name: string) => {
    await page.locator('.sidebar-header-btn').click();
    await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
    await page.waitForFunction((title) => document.querySelector('.sidebar-title')?.textContent === title, name);
  };
  await switchWorkspace(other.name);
  await tabButton('home').waitFor();
  assert.equal(await tabButton(customId).count(), 0);
  assert.equal(await pin(table).count(), 0);
  assert.deepEqual((await readPins(owner, other.id)).tabs.map(({ id, pins }) => ({ id, count: pins.length })), [{ id: 'home', count: 0 }]);
  const [otherTable] = (await request<DbData>(apiPath(outside), 'GET', undefined, owner, other.id)).views;
  await openSource(outside, otherTable);
  assert.equal(await pin(table).count(), 0);
  await switchWorkspace(workspace.name);
  await page.goto(origin);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator('[data-workspace-navigation-trigger]:visible').click();
  await selectTab('home');
  await pinRow(savedView, 'low-rank').waitFor();
  const bounds = await sidebar().boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.width > 200 && bounds.x + bounds.width <= 390, JSON.stringify(bounds));
  await screenshot(page, 'mobile');
  await pin(savedView).locator('[data-sidebar-pin-link]').click();
  await page.waitForURL(`${origin}${viewPath(source, savedView)}`);
  await page.locator('[data-workspace-navigation-open]').waitFor({ state: 'detached' });
  assert.deepEqual(runtimeErrors, []);
  console.log('Verified live saved-view pins, per-tab limits, linked views, personal ACL and workspace scope, row navigation, and compact drawer.');
} catch (error) {
  console.error('Sidebar pins browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  if (diagnosticPage) {
    console.error('Page:', diagnosticPage.url(), await diagnosticPage.locator('body').innerText().catch(() => ''));
    await diagnosticPage.screenshot({ path: join(screenshots, 'sidebar-pins-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
