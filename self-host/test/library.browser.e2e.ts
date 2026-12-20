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
import type { LibraryResult } from '../../worker/src/lib/library-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), 'quilt-library-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','라이브러리 소유자','owner@example.test',1,1,1),
  ('member','member','라이브러리 멤버','member@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '라이브러리 검증 워크스페이스');
const other = await createWorkspace(database.binding(), 'owner', '별도의 라이브러리 워크스페이스');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)")
  .run(workspace.id, 'member');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'library-browser-fixture-session-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
const runtimeErrors: string[] = [];
let stage = 'fixture';
let diagnosticPage: BrowserPage | undefined;
type LibraryView = 'teamspaces' | 'recents' | 'favorites' | 'shared' | 'private';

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
    await context.addInitScript(({ id, selected }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const workspaceKey = `quilt.workspace.${id}`;
      if (!localStorage.getItem(workspaceKey)) localStorage.setItem(workspaceKey, selected);
    }, { id, selected: workspace.id });
    return context;
  };
  const [owner, member] = await Promise.all([signIn('owner'), signIn('member')]);
  const request = async <T>(path: string, method = 'GET', body?: unknown, context = owner, workspaceId = workspace.id): Promise<T> => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspaceId }, ...(body === undefined ? {} : { data: body }),
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner, workspaceId = workspace.id) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context, workspaceId);
  const archive = (entry: Page, context = owner) => request(`/api/pages/${entry.id}/archive`, 'PUT', { archived: true }, context);
  const share = (entry: Page, email: string, context = owner) =>
    request(`/api/pages/${entry.id}/sharing/people`, 'POST', { email, permission: 'view' }, context);
  const favorite = (entry: Page) => request<{ favorites: string[] }>(`/api/favorites/${entry.id}`, 'PUT');
  const screenshot = (page: BrowserPage, name: string) => page.screenshot({ path: join(screenshots, `library-${name}.png`), fullPage: true });
  const tracePage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    diagnosticPage = page;
    return page;
  };

  const privateNote = await makePage('라이브러리 비공개 기록');
  const workingDatabase = await makePage('라이브러리 업무 데이터베이스', { type: 'database' });
  const favoriteNote = await makePage('라이브러리 즐겨찾기 문서');
  const teamNote = await makePage('라이브러리 팀스페이스 문서', { scope: 'team', teamId: workspace.defaultTeamId });
  const sharedNote = await makePage('라이브러리 공유받은 문서', {}, member);
  const continuedShare = await makePage('공유를 유지할 라이브러리 문서', {}, member);
  const foreignPrivate = await makePage('멤버만 보는 비공개 기록', {}, member);
  const otherNote = await makePage('다른 워크스페이스의 비공개 기록', {}, owner, other.id);
  const deleted = await makePage('라이브러리에 나오지 않는 휴지통 문서');
  const archivedParent = await makePage('라이브러리 상위 보관 문서');
  const archivedChild = await makePage('상위에서 보관된 라이브러리 하위 문서', { parentId: archivedParent.id });
  const archivedDatabase = await makePage('별도로 보관한 데이터베이스', { type: 'database' });
  const addedFavorites: Page[] = [];
  for (let index = 1; index <= 11; index++) {
    addedFavorites.push(await makePage(`즐겨찾기 한도 검증 문서 ${String(index).padStart(2, '0')}`));
  }
  await share(sharedNote, 'owner@example.test', member);
  await share(continuedShare, 'owner@example.test', member);
  await share(privateNote, 'member@example.test');
  assert.ok((await favorite(favoriteNote)).favorites.includes(favoriteNote.id));
  assert.ok((await favorite(archivedDatabase)).favorites.includes(archivedDatabase.id));
  for (const document of addedFavorites) await favorite(document);
  await archive(archivedParent);
  await archive(archivedDatabase);
  await request(`/api/pages/${deleted.id}`, 'DELETE');

  const page = await tracePage(owner);
  const library = page.locator('[data-library]');
  const nav = (tab = page) => tab.locator('a[data-library-nav]');
  const view = (kind: LibraryView, tab = page) => tab.locator(`a[data-library-view="${kind}"]`);
  const row = (entry: Page, tab = page) => tab.locator(`[data-library-row="${entry.id}"]`);
  const archivedRow = (entry: Page, tab = page) => row(entry, tab).and(tab.locator('[data-library-archived]'));
  const link = (entry: Page, tab = page) => row(entry, tab).locator(`a[href="/${entry.id}"]`);
  const expand = (entry: Page) => row(entry).locator(`button[data-library-expand="${entry.id}"]`);
  const teamGroup = (tab = page) => tab.locator(`button[data-library-teamspace="${workspace.defaultTeamId}"]`);
  const query = page.locator('input[data-library-query]');
  const settings = page.locator('button[data-library-settings]');
  const includeArchived = page.locator('input[data-library-include-archived]');
  const openView = async (kind: LibraryView, tab = page) => {
    assert.equal(await view(kind, tab).getAttribute('href'), `/library/${kind}`);
    await view(kind, tab).click();
    await tab.waitForURL((url) => url.pathname === `/library/${kind}`);
    // A row can exist in both views while React is committing the route.
    await tab.locator(`a[data-library-view="${kind}"][aria-current="page"]`).waitFor();
  };

  stage = 'sidebar link, Teamspaces, Private and Shared with live content ACL';
  await page.goto(origin);
  await nav().click();
  await library.waitFor();
  assert.match(new URL(page.url()).pathname, /^\/library(?:\/[^/]+)?$/);
  await openView('teamspaces');
  await teamGroup().waitFor();
  assert.equal(await row(teamNote).count(), 0);
  await teamGroup().focus();
  await page.keyboard.press('Enter');
  await row(teamNote).waitFor();
  assert.equal(await row(otherNote).count(), 0);
  await openView('private');
  await row(favoriteNote).waitFor();
  await link(workingDatabase).waitFor();
  assert.equal(await row(foreignPrivate).count(), 0);
  assert.equal(await row(otherNote).count(), 0);
  assert.equal(await row(deleted).count(), 0);
  await openView('shared');
  await row(sharedNote).waitFor();
  assert.equal(await row(foreignPrivate).count(), 0);
  await screenshot(page, 'shared');
  const memberPage = await tracePage(member);
  await memberPage.goto(`${origin}/library/shared`);
  await row(privateNote, memberPage).waitFor();
  assert.equal(await row(favoriteNote, memberPage).count(), 0);
  assert.equal(await row(otherNote, memberPage).count(), 0);
  diagnosticPage = page;

  stage = 'actual page visits, Recents and Favorites';
  await openView('private');
  await link(workingDatabase).focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(`${origin}/${workingDatabase.id}`);
  await page.getByRole('heading', { level: 1, name: workingDatabase.title, exact: true }).waitFor();
  await nav().click();
  await openView('favorites');
  await row(favoriteNote).waitFor();
  assert.equal(await row(archivedDatabase).count(), 0);
  await link(favoriteNote).click();
  await page.waitForURL(`${origin}/${favoriteNote.id}`);
  await page.getByRole('heading', { level: 1, name: favoriteNote.title, exact: true }).waitFor();
  await nav().click();
  await openView('recents');
  await row(favoriteNote).waitFor();
  await row(workingDatabase).waitFor();
  const recentRows = await library.locator('[data-library-row]').evaluateAll((rows) =>
    rows.map((entry) => entry.getAttribute('data-library-row')),
  );
  assert.ok(recentRows.indexOf(favoriteNote.id) < recentRows.indexOf(workingDatabase.id));

  stage = 'real filter, archived entries and inherited page navigation';
  await openView('private');
  assert.equal(await row(archivedParent).count(), 0);
  assert.equal(await row(archivedChild).count(), 0);
  assert.equal(await row(archivedDatabase).count(), 0);
  await settings.click();
  assert.equal(await includeArchived.isChecked(), false);
  await includeArchived.check();
  await archivedRow(archivedParent).waitFor();
  assert.equal(await row(archivedChild).count(), 0);
  await expand(archivedParent).click();
  await archivedRow(archivedChild).waitFor();
  await archivedRow(archivedDatabase).waitFor();
  assert.equal(await row(deleted).count(), 0);
  await openView('favorites');
  await row(favoriteNote).waitFor();
  assert.equal(await row(archivedDatabase).count(), 0, 'Private archive toggle does not change Favorites');
  await openView('private');
  await archivedRow(archivedParent).waitFor();
  if (await row(archivedChild).isVisible()) await expand(archivedParent).click();
  await query.fill(archivedChild.title);
  await row(archivedParent).waitFor({ state: 'hidden' });
  await row(archivedChild).waitFor();
  assert.equal(await row(archivedDatabase).count(), 0);
  await query.fill('일치하는 페이지 없는 검색어');
  await row(archivedChild).waitFor({ state: 'hidden' });
  await query.fill('');
  await row(archivedDatabase).waitFor();
  if (!(await row(archivedChild).isVisible())) await expand(archivedParent).click();
  await screenshot(page, 'archived');
  await link(archivedChild).click();
  await page.waitForURL(`${origin}/${archivedChild.id}`);
  await page.locator('[data-page-archive-banner="inherited"]').waitFor();
  assert.equal(await page.locator('[data-page-unarchive]').count(), 0);
  await nav().click();
  await openView('recents');
  await archivedRow(archivedChild).waitFor();
  await settings.click();
  assert.equal(await includeArchived.count(), 0, 'Recents always includes archived visits');
  await page.keyboard.press('Escape');
  await openView('private');
  await page.reload();
  await row(favoriteNote).waitFor();
  assert.equal(await row(archivedParent).count(), 0);
  assert.equal(await row(archivedDatabase).count(), 0);
  assert.equal(await row(archivedChild).count(), 0, 'Private archive inclusion resets on reload');
  await page.goto(origin);
  await nav().click();
  await row(favoriteNote).waitFor();
  assert.equal(await view('private').getAttribute('aria-current'), 'page');

  stage = 'library changes are reflected after refresh and saved visits reach a fresh device';
  const recent = await request<LibraryResult>('/api/library');
  assert.ok(recent.recent.some(({ id }) => id === workingDatabase.id));
  assert.ok(recent.recent.some(({ id }) => id === archivedChild.id));
  const freshPage = await tracePage(await signIn('owner'));
  await freshPage.goto(`${origin}/library`);
  await teamGroup(freshPage).waitFor();
  assert.notEqual(await view('private', freshPage).getAttribute('aria-current'), 'page');
  await openView('recents', freshPage);
  await row(workingDatabase, freshPage).waitFor();
  await archivedRow(archivedChild, freshPage).waitFor();
  diagnosticPage = page;
  await openView('shared');
  await row(sharedNote).waitFor();
  await request(`/api/pages/${sharedNote.id}/sharing/people/owner`, 'DELETE', undefined, member);
  await page.reload();
  await row(continuedShare).waitFor();
  assert.equal(await row(sharedNote).count(), 0);

  stage = 'sidebar preferences persist in a fresh browser and selected Favorites are removed atomically';
  await openView('private');
  await row(workingDatabase).waitFor();
  const privateSidebarLink = (tab = page) => tab.locator(`.sidebar a[href="/${workingDatabase.id}"]`);
  const sidebarFavorites = (tab = page) => tab.locator('.sidebar .sidebar-section')
    .filter({ has: tab.getByText('즐겨찾기', { exact: true }) }).locator('ul > li');
  await privateSidebarLink().waitFor();
  await sidebarFavorites().first().waitFor();
  const total = await sidebarFavorites().count();
  assert.ok(total >= 12, `Expected favorites fixture to exceed the sidebar limit, got ${total}`);
  const preferencesPath = '/api/library/preferences';
  const updatePreference = async (trigger: () => Promise<unknown>) => {
    const [response] = await Promise.all([
      page.waitForResponse((result) => new URL(result.url()).pathname === preferencesPath && result.request().method() === 'PATCH'),
      trigger(),
    ]);
    assert.ok(response.ok(), await response.text());
    return response.request().postDataJSON() as Record<string, unknown>;
  };
  await settings.click();
  const hidePrivate = page.locator('input[data-library-sidebar-section="private"]');
  const limitInput = page.locator('select[data-library-favorite-limit]');
  const limits = await limitInput.locator('option').evaluateAll((options) =>
    options.map((option) => Number((option as HTMLOptionElement).value)),
  );
  const limit = limits.find((value) => value > 0 && value < total);
  assert.ok(limit, `Sidebar limit options ${limits.join(', ')} do not exercise a cap below ${total}`);
  assert.equal(await hidePrivate.isChecked(), true);
  const visibilityPatch = await updatePreference(() => hidePrivate.click());
  assert.deepEqual(visibilityPatch.sidebarSections, { private: false });
  if (!(await limitInput.isVisible())) await settings.click();
  const limitPatch = await updatePreference(() => limitInput.selectOption(String(limit)));
  assert.equal(limitPatch.favoriteLimit, limit);
  await privateSidebarLink().waitFor({ state: 'hidden' });
  await row(workingDatabase).waitFor();
  await freshPage.reload();
  await freshPage.locator('[data-library]').waitFor();
  await freshPage.waitForFunction(({ id, count }) => {
    const sidebar = document.querySelector('.sidebar');
    const favorites = Array.from(sidebar?.querySelectorAll('.sidebar-section') ?? [])
      .find((section) => section.querySelector('.sidebar-section-title')?.textContent === '즐겨찾기');
    return favorites?.querySelectorAll('ul > li').length === count && !sidebar?.querySelector(`a[href="/${id}"]`);
  }, { id: workingDatabase.id, count: limit });
  const savedPreferences = (await request<LibraryResult>('/api/library')).preferences;
  assert.equal(savedPreferences.favoriteLimit, limit);
  assert.equal(savedPreferences.sidebarSections?.private, false);
  if (await hidePrivate.isVisible()) await page.keyboard.press('Escape');
  await openView('favorites');
  const removedFavorites = addedFavorites.slice(-2);
  for (const entry of removedFavorites) {
    await row(entry).waitFor();
    await row(entry).hover();
    await row(entry).locator(`input[data-library-select="${entry.id}"]`).check();
  }
  const [removed] = await Promise.all([
    page.waitForResponse((result) => new URL(result.url()).pathname === '/api/library/favorites' && result.request().method() === 'DELETE'),
    page.locator('[data-library-remove-favorites]').click(),
  ]);
  assert.ok(removed.ok(), await removed.text());
  assert.deepEqual(new Set((removed.request().postDataJSON() as { ids: string[] }).ids), new Set(removedFavorites.map(({ id }) => id)));
  for (const entry of removedFavorites) await row(entry).waitFor({ state: 'hidden' });
  assert.ok((await request<{ favorites: string[] }>('/api/favorites')).favorites.includes(favoriteNote.id));

  stage = 'workspace switch scopes navigation and Library queries';
  await page.locator('.sidebar-header-btn').click();
  await page.getByRole('dialog').getByRole('button', { name: other.name, exact: true }).click();
  await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, other.name);
  await nav().click();
  await openView('private');
  await row(otherNote).waitFor();
  assert.equal(await row(favoriteNote).count(), 0);
  assert.equal(await row(archivedParent).count(), 0);
  const otherLibrary = await request<LibraryResult>('/api/library', 'GET', undefined, owner, other.id);
  assert.notEqual(otherLibrary.preferences.sidebarSections?.private, false);
  assert.ok(otherLibrary.recent.every(({ id }) => id !== favoriteNote.id && id !== workingDatabase.id));
  await page.locator('.sidebar-header-btn').click();
  await page.getByRole('dialog').getByRole('button', { name: workspace.name, exact: true }).click();
  await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, workspace.name);

  stage = 'compact Library via the workspace drawer, row links and responsive layout';
  await page.goto(origin);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator('[data-workspace-navigation-trigger]:visible').click();
  await nav().click();
  await library.waitFor();
  await openView('private');
  await row(favoriteNote).waitFor();
  assert.equal(await page.locator('[data-workspace-navigation-open]').count(), 0);
  const bounds = await library.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.width >= 330 && bounds.x + bounds.width <= 390, JSON.stringify(bounds));
  assert.equal(await library.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
  for (const tab of await library.locator('[data-library-view]').all()) {
    const rectangle = await tab.boundingBox();
    assert.ok(rectangle && rectangle.x >= 0 && rectangle.x + rectangle.width <= 390, JSON.stringify(rectangle));
  }
  await screenshot(page, 'compact');
  await link(favoriteNote).click();
  await page.waitForURL(`${origin}/${favoriteNote.id}`);
  assert.deepEqual(runtimeErrors, []);
  console.log('Verified Library scopes, nested archives, live visibility, saved visits and sidebar preferences, bulk favorites, workspace switching and compact navigation.');
} catch (error) {
  console.error('Library browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  if (diagnosticPage) {
    console.error('Page:', diagnosticPage.url(), await diagnosticPage.locator('body').innerText().catch(() => ''));
    await diagnosticPage.screenshot({ path: join(screenshots, 'library-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
