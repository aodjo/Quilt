import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { startSession } from '../../worker/src/lib/session';
import type { WorkspaceContentResults } from '../../worker/src/lib/workspace-content-types';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const messages = JSON.parse(readFileSync(join(root, 'client/src/i18n/locales/ko.json'), 'utf8')) as Record<string, string>;
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const directory = mkdtempSync(join(tmpdir(), 'quilt-content-search-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','워크스페이스 소유자','owner@example.test',1,1,1),
  ('member','member','일반 워크스페이스 멤버','member@example.test',1,1,1),
  ('colleague','colleague','권한 변경 검증 멤버','colleague@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '콘텐츠 검색 검증');
const other = await createWorkspace(database.binding(), 'owner', '분리된 워크스페이스');
const memberOwned = await createWorkspace(database.binding(), 'member', '멤버가 소유한 워크스페이스');
const joinWorkspace = database.sqlite.prepare(`INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)`);
joinWorkspace.run(workspace.id, 'member');
joinWorkspace.run(workspace.id, 'colleague');
joinWorkspace.run(memberOwned.id, 'owner');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'workspace-content-search-browser-fixture-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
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
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 960 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      if (!localStorage.getItem(`quilt.workspace.${id}`)) localStorage.setItem(`quilt.workspace.${id}`, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const [owner, member, colleague] = await Promise.all([signIn('owner'), signIn('member'), signIn('colleague')]);
  const fetch = (path: string, method = 'GET', data?: unknown, context: BrowserContext = owner, workspaceId = workspace.id) =>
    context.request.fetch(`${origin}${path}`, { method, headers: { 'X-Workspace-Id': workspaceId }, ...(data === undefined ? {} : { data }) });
  const request = async <T>(...args: Parameters<typeof fetch>): Promise<T> => {
    const response = await fetch(...args);
    assert.ok(response.ok(), `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const adminPath = `/api/workspaces/${workspace.id}/content-search`;
  const retentionPath = `/api/workspaces/${workspace.id}/retention`;
  const day = 24 * 60 * 60 * 1000;
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner, workspaceId = workspace.id) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context, workspaceId);
  const blocks = (text: string) => JSON.stringify([{
    id: 'content-search-paragraph', type: 'paragraph', props: {}, children: [], content: [{ type: 'text', text, styles: {} }],
  }]);
  const saveBody = (document: Page, text: string, context = owner) =>
    request(`/api/pages/${document.id}/content`, 'PUT', { content: blocks(text) }, context);
  const assertBody = (content: string, text: string) =>
    assert.deepEqual(parseContent(content), parseContent(blocks(text)));
  const deletePage = async (document: Page, context = owner, workspaceId = workspace.id) => {
    await request(`/api/pages/${document.id}`, 'DELETE', undefined, context, workspaceId);
    const archived = database.sqlite.prepare('SELECT trash_id AS id FROM trash_meta WHERE page_id=?').get(document.id) as { id: string } | undefined;
    assert.ok(archived, `Expected a trash entry for ${document.title}`);
    return archived.id;
  };
  const setTrashDeadline = (trashId: string, cutoff: number) => {
    assert.equal(database.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE trash_id=?').run(cutoff, trashId).changes, 1);
  };
  const tracePage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    return page;
  };
  const openSettings = async (page: BrowserPage) => {
    await page.locator('.sidebar .sidebar-header-btn').click();
    await page.locator('.workspace-account-menu').getByRole('button', { name: messages['sidebar.settings'], exact: true }).click();
    await page.locator('.settings-modal').waitFor();
  };

  const team = { scope: 'team' as const, teamId: workspace.defaultTeamId };
  const teamParent = await makePage('원래 팀 상위 페이지', team);
  const original = await makePage('그대로 복원할 팀 문서', { ...team, parentId: teamParent.id });
  const inaccessible = await makePage('소유자에게 비공개인 멤버 문서', {}, member);
  const privateDoc = await makePage('개인으로 복원할 팀 문서', { ...team, parentId: teamParent.id });
  const permanentlyDelete = await makePage('영구 삭제할 선택 문서');
  const otherWorkspaceDoc = await makePage('워크스페이스 외부의 문서', {}, owner, other.id);
  const checkBody = '원래 권한과 함께 복원할 본문';
  const hiddenBody = '관리자 결과에 포함해서는 안 되는 회원 비공개 본문';
  const privateBody = '개인 페이지에서 유지할 본문';
  for (const document of [original, privateDoc]) {
    await request(`/api/pages/${document.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
    assert.ok((await fetch(`/api/pages/${document.id}`, 'GET', undefined, member)).ok(), 'The direct grant must work before deletion');
  }
  await saveBody(original, checkBody);
  await saveBody(privateDoc, privateBody);
  await saveBody(inaccessible, hiddenBody, member);
  const originalTrashId = await deletePage(original);
  const inaccessibleTrashId = await deletePage(inaccessible, member);
  const privateTrashId = await deletePage(privateDoc);
  const purgeTrashId = await deletePage(permanentlyDelete);
  const otherWorkspaceTrashId = await deletePage(otherWorkspaceDoc, owner, other.id);
  setTrashDeadline(inaccessibleTrashId, Date.now() - day);
  setTrashDeadline(privateTrashId, Date.now() - day);

  const liveTeam = await makePage('활성 공유 팀 문서', { ...team, parentId: teamParent.id });
  const livePrivate = await makePage('활성 멤버 개인 문서', {}, member);
  const sealed = await makePage('sealed-active-title-fixture', { wrappedKey: 'sealed-active-key-fixture' }, member);
  const otherActive = await makePage('다른 워크스페이스 활성 문서', {}, owner, other.id);
  const sharingParent = await makePage('멤버 한 명과 공유한 상위 문서');
  const sharingChild = await makePage('상위 문서에서만 공유받는 하위 문서', { parentId: sharingParent.id });
  const workspaceWide = await makePage('워크스페이스 전체가 읽는 문서');
  const unlisted = await makePage('공개 게시 없이 링크로 공유한 문서');
  const published = await makePage('웹에 게시된 공유 문서');
  const liveBody = '팀 문서에서만 열 수 있는 실제 본문';
  const livePrivateBody = 'page-body-only-active-search-regression';
  await saveBody(liveTeam, liveBody);
  await saveBody(livePrivate, livePrivateBody, member);
  await request(`/api/pages/${sealed.id}/content`, 'PUT', { content: 'sealed-active-body-fixture' }, member);
  await request(`/api/pages/${liveTeam.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await request(`/api/pages/${sharingParent.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await request(`/api/pages/${workspaceWide.id}/sharing`, 'PUT', { access: 'workspace', permission: 'view' });
  for (const document of [unlisted, published]) {
    await request(`/api/pages/${document.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
    await request(`/api/pages/${document.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  }
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF4sAAAAASUVORK5CYII=', 'base64');
  const uploaded = await owner.request.post(`${origin}/api/upload`, {
    headers: { 'X-Workspace-Id': workspace.id },
    multipart: { file: { name: 'workspace-content-fixture.png', mimeType: 'image/png', buffer: imageBytes } },
  });
  assert.ok(uploaded.ok(), await uploaded.text());
  const { url: assetPath } = await uploaded.json() as { url: string };
  const publish = (document: Page, content: string) => request<{ publication: { slug: string } }>(
    `/api/hosting/pages/${document.id}/publication`, 'PUT', { title: document.title, content },
  );
  const publication = await publish(published, JSON.stringify([{
    id: 'published-attachment', type: 'image', props: { url: assetPath }, content: [], children: [],
  }]));
  const separatePublicationPage = await makePage('게시 상태를 유지할 별도 페이지');
  const separatePublication = await publish(separatePublicationPage, blocks('다른 공개 본문'));
  assert.equal((await globalThis.fetch(`${origin}${assetPath}`)).status, 200);

  // Date filtering uses Seoul midnight; place the fixture exactly at each
  // lower bound without changing the real creators, editors or content.
  const createdOn = '2025-05-20';
  const editedOn = '2025-08-07';
  const createdAt = Date.parse(`${createdOn}T00:00:00+09:00`);
  const editedAt = Date.parse(`${editedOn}T00:00:00+09:00`);
  database.sqlite.prepare('UPDATE page_creators SET page_created_at=? WHERE page_id=? AND page_created_at=?')
    .run(createdAt, liveTeam.id, liveTeam.createdAt);
  database.sqlite.prepare('UPDATE pages_meta SET created_at=?,updated_at=? WHERE id=?').run(createdAt, editedAt, liveTeam.id);
  database.sqlite.prepare('UPDATE page_content SET updated_at=? WHERE page_id=?').run(editedAt, liveTeam.id);
  database.sqlite.prepare('UPDATE page_last_editors SET edited_at=? WHERE page_id=?').run(editedAt, liveTeam.id);

  stage = 'owner-only Settings and workspace scope';
  const memberPage = await tracePage(member);
  await memberPage.goto(origin);
  await openSettings(memberPage);
  assert.equal(await memberPage.locator('[data-workspace-settings-tab="content-search"], [data-workspace-settings-tab="security"]').count(), 0);
  for (const path of [adminPath, retentionPath]) {
    assert.ok([403, 404].includes((await fetch(path, 'GET', undefined, member)).status()), `Member accessed ${path}`);
    const memberWorkspacePath = path.replace(`/workspaces/${workspace.id}/`, `/workspaces/${memberOwned.id}/`);
    assert.ok((await fetch(memberWorkspacePath, 'GET', undefined, member, memberOwned.id)).ok());
    assert.ok([403, 404].includes((await fetch(memberWorkspacePath, 'GET', undefined, owner, memberOwned.id)).status()));
  }
  assert.equal((await fetch(`${adminPath}/${otherWorkspaceTrashId}/permissions`)).status(), 404);
  assert.equal((await fetch(`${adminPath}/${otherWorkspaceTrashId}`, 'DELETE')).status(), 404);
  for (const [path, method] of [
    [`${adminPath}/manage/active/${livePrivate.id}`, 'GET'],
    [`${adminPath}/manage/active/${livePrivate.id}`, 'PATCH'],
    [`${adminPath}/manage/trash/${originalTrashId}`, 'GET'],
    [`${adminPath}/export?status=active`, 'GET'],
  ]) assert.equal((await fetch(path, method, undefined, member)).status(), 403);
  await memberPage.locator('[data-workspace-settings-tab="people"]').click();
  await memberPage.locator('.workspace-members li').first().waitFor();
  assert.equal(await memberPage.locator('.workspace-directory-tools button, .workspace-members button').count(), 0);
  await memberPage.close();

  const page = await tracePage(owner);
  await page.goto(origin);
  const contentSearch = page.locator('[data-workspace-settings-tab="content-search"]');
  const security = page.locator('[data-workspace-settings-tab="security"]');
  const query = page.locator('input[data-workspace-content-query]');
  const status = page.locator('select[data-workspace-content-status]');
  const row = (id: string) => page.locator(`[data-workspace-content-row="${id}"]`);
  const dialog = (type: string) => page.locator(`dialog[data-workspace-content-dialog="${type}"]`);
  const screenshot = (name: string) => page.screenshot({ path: join(screenshots, `workspace-content-${name}.png`), fullPage: true });
  const action = async (trashId: string, name: string) => {
    const target = row(trashId);
    await target.locator('[data-page-action-menu-trigger]').click();
    await target.locator(`[data-page-action="workspace-${name}"]:visible`).click();
  };
  const confirm = (type: string) => dialog(type).locator('[data-workspace-content-confirm]').click();
  const restore = async (trashId: string, destination: 'original' | 'private', canOpen: boolean) => {
    await action(trashId, `restore-${destination}`);
    const [response] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === `${adminPath}/${trashId}/restore` && response.request().method() === 'POST'),
      confirm(destination),
    ]);
    assert.ok(response.ok(), `Restoring to ${destination} failed: ${await response.text()}`);
    assert.deepEqual(response.request().postDataJSON(), { destination });
    assert.equal((await response.json() as { canOpen: boolean }).canOpen, canOpen);
  };
  const filter = (field: string) => page.locator(`[data-workspace-content-filter="${field}"]`);
  const clearFilters = () => page.locator('[data-workspace-content-filter-clear]').click();
  const waitForSearch = (params: Record<string, string>) => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === adminPath &&
      Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
  });
  const selectFacet = async (field: string, value: string) => {
    const [response] = await Promise.all([
      waitForSearch({ [field]: value }),
      filter(field).selectOption(value),
    ]);
    assert.ok(response.ok(), `Filtering by ${field} failed: ${await response.text()}`);
    return (await response.json() as WorkspaceContentResults).items.map((entry) => entry.pageId);
  };
  const filterDate = async (name: string, value: string, expectedMs: number) => {
    const [response] = await Promise.all([
      waitForSearch({ [name]: String(expectedMs) }),
      filter(name).fill(value),
    ]);
    assert.ok(response.ok(), `Filtering by ${name} failed: ${await response.text()}`);
    return (await response.json() as WorkspaceContentResults).items.map((entry) => entry.pageId);
  };

  stage = 'active default, authorized Open and metadata-only results';
  await openSettings(page);
  const settingSearch = page.locator('.workspace-settings-navigation input');
  await settingSearch.fill(messages['workspace.settings.people']);
  await settingSearch.press('Enter');
  const people = page.locator('.workspace-members li');
  await people.nth(2).waitFor();
  const findMember = page.locator('.workspace-directory-tools input');
  await findMember.fill('COLLEAGUE@');
  assert.equal(await people.count(), 1);
  assert.match(await people.first().innerText(), /colleague@example.test/);
  await page.locator('.workspace-directory-tools button').click();
  await page.locator('.workspace-invite-form input:focus').waitFor();
  await settingSearch.clear();
  await page.locator('[data-workspace-settings-tab="general"]').click();
  assert.equal(await page.locator('.workspace-settings .workspace-form input').inputValue(), workspace.name);
  await page.locator('[data-workspace-settings-tab="teamspaces"]').click();
  const teams = page.locator('.workspace-teams');
  await teams.getByRole('button', { name: messages['workspace.createTeam'] }).click();
  const teamName = teams.locator('.workspace-form input');
  await teamName.fill('디자인 검토');
  await teamName.press('Enter');
  await teams.locator('.workspace-members li').filter({ hasText: 'owner' }).waitFor();
  const review = teams.locator('.workspace-team-row').filter({ hasText: '디자인 검토' });
  await review.getByRole('button', { name: messages['sidebar.renameTitle'] }).click();
  await teamName.fill('디자인 팀');
  await teamName.press('Enter');
  await page.locator('[data-sidebar-library-section="teamspaces"]').filter({ hasText: '디자인 팀' }).waitFor();
  await teams.locator('input[type="search"]').fill('디자인');
  assert.equal(await teams.locator('.workspace-team-row').count(), 1);
  await contentSearch.click();
  await row(liveTeam.id).waitFor();
  assert.equal(await status.inputValue(), 'active');
  await row(livePrivate.id).getByText(livePrivate.title, { exact: true }).waitFor();
  await row(sealed.id).waitFor();
  assert.equal(await row(otherActive.id).count(), 0);
  assert.equal(await row(originalTrashId).count(), 0);
  assert.equal(await row(livePrivate.id).locator('[data-workspace-content-open]').count(), 0);
  assert.equal(await row(sealed.id).locator('[data-workspace-content-open]').count(), 0);
  await row(liveTeam.id).locator('[data-page-action-menu-trigger]').waitFor();
  assert.equal((await fetch(`/api/pages/${livePrivate.id}`)).status(), 403);
  const activeResponse = await fetch(`${adminPath}?status=active`);
  assert.ok(activeResponse.ok());
  const activeText = await activeResponse.text();
  assert.ok(!activeText.includes(livePrivateBody) && !activeText.includes(liveBody));
  assert.doesNotMatch(activeText, /sealed-active-(?:title|key|body)-fixture/);
  const activeItems = (JSON.parse(activeText) as WorkspaceContentResults).items;
  assert.equal(activeItems.find((entry) => entry.pageId === livePrivate.id)?.canOpen, false);
  assert.equal(activeItems.find((entry) => entry.pageId === sealed.id)?.protected, true);
  for (const [document, audience] of [
    [livePrivate, 'private'], [liveTeam, 'internal'], [workspaceWide, 'workspace'],
    [unlisted, 'external'], [published, 'web'],
  ] as const) assert.equal(activeItems.find((entry) => entry.pageId === document.id)?.audience, audience);
  const noBodyMatch = await request<WorkspaceContentResults>(`${adminPath}?status=active&q=${encodeURIComponent(livePrivateBody)}`);
  assert.deepEqual(noBodyMatch.items, []);
  const privateIdMatch = await request<WorkspaceContentResults>(`${adminPath}?status=active&q=${livePrivate.id}`);
  assert.deepEqual(privateIdMatch.items.map((entry) => entry.pageId), [livePrivate.id]);
  const [idSearch] = await Promise.all([waitForSearch({ q: livePrivate.id }), query.fill(livePrivate.id)]);
  assert.ok(idSearch.ok());
  await row(livePrivate.id).waitFor();
  await row(liveTeam.id).waitFor({ state: 'hidden' });
  await query.fill('');
  await row(liveTeam.id).waitFor();
  const readableBodySearch = await fetch(`${adminPath}?status=active&q=${encodeURIComponent(liveBody)}`);
  assert.ok(readableBodySearch.ok());
  const readableBodyMatches = await readableBodySearch.text();
  assert.deepEqual((JSON.parse(readableBodyMatches) as WorkspaceContentResults).items.map((entry) => entry.pageId), [liveTeam.id]);
  assert.ok(!readableBodyMatches.includes(liveBody), 'Body matches must return metadata without a snippet');
  await screenshot('active');

  stage = 'active search facets and Seoul calendar bounds';
  await page.locator('[data-workspace-content-filter-toggle]').click();
  const byCreator = await selectFacet('creatorId', 'member');
  assert.ok(byCreator.includes(livePrivate.id) && !byCreator.includes(liveTeam.id));
  await row(livePrivate.id).waitFor();
  await row(liveTeam.id).waitFor({ state: 'hidden' });
  await clearFilters();
  assert.ok(workspace.defaultTeamId);
  const byTeam = await selectFacet('teamspaceId', workspace.defaultTeamId);
  assert.ok(byTeam.includes(liveTeam.id) && !byTeam.includes(livePrivate.id));
  await row(liveTeam.id).waitFor();
  await row(livePrivate.id).waitFor({ state: 'hidden' });
  await clearFilters();
  const privateEntries = await selectFacet('audience', 'private');
  assert.ok(privateEntries.includes(livePrivate.id) && !privateEntries.includes(liveTeam.id));
  await row(livePrivate.id).waitFor();
  await row(liveTeam.id).waitFor({ state: 'hidden' });
  await clearFilters();
  const sharedEntries = await selectFacet('sharedWithId', 'member');
  assert.ok(sharedEntries.includes(liveTeam.id) && sharedEntries.includes(sharingChild.id));
  assert.ok(!sharedEntries.includes(teamParent.id) && !sharedEntries.includes(workspaceWide.id));
  await row(sharingChild.id).waitFor();
  await row(liveTeam.id).waitFor();
  await row(teamParent.id).waitFor({ state: 'hidden' });
  await clearFilters();

  const createdFrom = await filterDate('createdFrom', createdOn, createdAt);
  assert.ok(createdFrom.includes(liveTeam.id));
  const createdWithin = await filterDate('createdTo', createdOn, createdAt + day);
  assert.deepEqual(createdWithin, [liveTeam.id]);
  await row(liveTeam.id).waitFor();
  await row(livePrivate.id).waitFor({ state: 'hidden' });
  await clearFilters();
  const editedFrom = await filterDate('editedFrom', editedOn, editedAt);
  assert.ok(editedFrom.includes(liveTeam.id));
  const editedWithin = await filterDate('editedTo', editedOn, editedAt + day);
  assert.deepEqual(editedWithin, [liveTeam.id]);
  await row(liveTeam.id).waitFor();
  await row(livePrivate.id).waitFor({ state: 'hidden' });
  await screenshot('active-filters');
  await clearFilters();
  await row(livePrivate.id).waitFor();
  await row(liveTeam.id).locator('[data-workspace-content-open]').click();
  await page.waitForURL((url) => url.pathname === `/${liveTeam.id}`);
  await page.getByText(liveBody, { exact: true }).waitFor();

  stage = 'retained status excludes active and unrelated workspace items';
  await openSettings(page);
  await contentSearch.click();
  await status.selectOption('trash');
  await row(originalTrashId).waitFor();
  await row(purgeTrashId).waitFor();
  assert.equal(await row(otherWorkspaceTrashId).count(), 0);
  assert.equal(await row(privateTrashId).count(), 0);
  assert.equal(await row(liveTeam.id).count(), 0);
  if (!(await filter('creatorId').isVisible())) await page.locator('[data-workspace-content-filter-toggle]').click();
  const archivedByTeam = await selectFacet('teamspaceId', workspace.defaultTeamId);
  assert.deepEqual(archivedByTeam, [original.id]);
  assert.deepEqual(await selectFacet('creatorId', 'owner'), [original.id]);
  assert.deepEqual(await selectFacet('sharedWithId', 'member'), [original.id]);
  await row(originalTrashId).waitFor();
  await row(purgeTrashId).waitFor({ state: 'hidden' });
  await clearFilters();
  await row(purgeTrashId).waitFor();

  stage = 'status, title search and stage-two original permissions';
  await status.selectOption('deleted');
  await row(privateTrashId).waitFor();
  await row(inaccessibleTrashId).waitFor();
  assert.equal(await row(originalTrashId).count(), 0);
  await screenshot('deleted');
  await query.fill('개인으로 복원할');
  await row(inaccessibleTrashId).waitFor({ state: 'hidden' });
  await row(privateTrashId).getByText(privateDoc.title, { exact: true }).waitFor();
  await action(privateTrashId, 'original-permissions');
  const permissions = dialog('permissions');
  await permissions.waitFor();
  await permissions.locator('[data-workspace-content-person="member"]').waitFor();
  assert.ok((await permissions.textContent())?.includes('일반 워크스페이스 멤버'));
  await screenshot('original-permissions');
  await page.keyboard.press('Escape');
  await permissions.waitFor({ state: 'hidden' });

  stage = 'private restoration keeps body, clears inherited path and direct sharing';
  await restore(privateTrashId, 'private', true);
  await page.waitForURL((url) => url.pathname === `/${privateDoc.id}`);
  const recoveredPrivate = await request<Page & { content: string }>(`/api/pages/${privateDoc.id}`);
  assert.equal(recoveredPrivate.scope, 'personal');
  assert.equal(recoveredPrivate.ownerId, 'owner');
  assert.equal(recoveredPrivate.parentId, null);
  assert.equal(recoveredPrivate.teamId, null);
  assertBody(recoveredPrivate.content, privateBody);
  assert.ok([403, 404].includes((await fetch(`/api/pages/${privateDoc.id}`, 'GET', undefined, member)).status()));

  stage = 'original team restoration retains parent and real direct grant';
  await openSettings(page);
  await contentSearch.click();
  await query.fill('');
  await status.selectOption('trash');
  await row(originalTrashId).waitFor();
  await restore(originalTrashId, 'original', true);
  await page.waitForURL((url) => url.pathname === `/${original.id}`);
  const recoveredOriginal = await request<Page & { content: string }>(`/api/pages/${original.id}`, 'GET', undefined, member);
  assert.equal(recoveredOriginal.scope, 'team');
  assert.equal(recoveredOriginal.parentId, teamParent.id);
  assert.equal(recoveredOriginal.teamId, workspace.defaultTeamId);
  assertBody(recoveredOriginal.content, checkBody);

  stage = 'metadata-only access and no new permission after original personal restore';
  await openSettings(page);
  await contentSearch.click();
  await query.fill('');
  await status.selectOption('deleted');
  await row(inaccessibleTrashId).getByText(inaccessible.title, { exact: true }).waitFor();
  assert.equal(await page.getByText(hiddenBody, { exact: true }).count(), 0);
  const metadataOnly = await fetch(`${adminPath}?status=deleted`);
  assert.ok(metadataOnly.ok());
  const metadataText = await metadataOnly.text();
  assert.ok(metadataText.includes(inaccessibleTrashId));
  assert.ok(!metadataText.includes(hiddenBody));
  const startPath = new URL(page.url()).pathname;
  await restore(inaccessibleTrashId, 'original', false);
  await row(inaccessibleTrashId).waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).pathname, startPath);
  assert.ok([403, 404].includes((await fetch(`/api/pages/${inaccessible.id}`)).status()));
  const recoveredPersonal = await request<Page & { content: string }>(`/api/pages/${inaccessible.id}`, 'GET', undefined, member);
  assert.equal(recoveredPersonal.scope, 'personal');
  assert.equal(recoveredPersonal.ownerId, 'member');
  assertBody(recoveredPersonal.content, hiddenBody);
  const restoredCreator = await request<WorkspaceContentResults>(`${adminPath}?status=active&creatorId=member&q=${inaccessible.id}`);
  assert.deepEqual(restoredCreator.items.map(({ pageId, canOpen }) => ({ pageId, canOpen })), [{ pageId: inaccessible.id, canOpen: false }]);

  stage = 'permanent deletion removes only the confirmed archive';
  await status.selectOption('trash');
  await row(purgeTrashId).waitFor();
  await action(purgeTrashId, 'purge');
  const [purged] = await Promise.all([
    page.waitForResponse((response) =>
      new URL(response.url()).pathname === `${adminPath}/${purgeTrashId}` && response.request().method() === 'DELETE'),
    confirm('delete'),
  ]);
  assert.ok(purged.ok(), `Permanent deletion failed: ${await purged.text()}`);
  await row(purgeTrashId).waitFor({ state: 'hidden' });
  const storedTrash = (trashId: string) => database.sqlite.prepare('SELECT 1 AS ok FROM trash_meta WHERE trash_id=?').get(trashId);
  assert.equal(storedTrash(purgeTrashId), undefined);
  assert.ok(storedTrash(otherWorkspaceTrashId));

  stage = 'security settings persist retention and change real eligibility';
  const transition = await makePage('휴지통 보존 기간 단축 시 삭제됨으로 이동');
  const expire = await makePage('삭제된 콘텐츠 보존 기간 단축 시 복원 불가');
  const transitionId = await deletePage(transition);
  const expireId = await deletePage(expire);
  const backdate = database.sqlite.prepare('UPDATE trash_meta SET deleted_at=?, trash_expires_at=NULL WHERE trash_id=?');
  const now = Date.now();
  backdate.run(now - 1.5 * day, transitionId);
  setTrashDeadline(expireId, now - 1.5 * day);
  await security.click();
  const trashDays = page.locator('input[data-workspace-retention-days="trashDays"]');
  const deletedDays = page.locator('input[data-workspace-retention-days="deletedDays"]');
  const save = page.locator('[data-workspace-retention-save]');
  await trashDays.waitFor();
  assert.equal(await trashDays.inputValue(), '30');
  assert.equal(await deletedDays.inputValue(), '30');
  await trashDays.fill('1');
  await deletedDays.fill('1');
  await save.click();
  const policyConfirmation = page.locator('dialog[data-workspace-retention-confirm]');
  await policyConfirmation.waitFor();
  const applyPolicy = policyConfirmation.locator('[data-workspace-retention-apply]');
  const confirmationName = policyConfirmation.locator('[data-workspace-retention-confirmation-name]');
  assert.equal(await applyPolicy.isDisabled(), true);
  await confirmationName.fill(other.name);
  assert.equal(await applyPolicy.isDisabled(), true);
  assert.equal((await fetch(retentionPath, 'PUT', { trashDays: 1, deletedDays: 1, confirmationName: other.name })).status(), 409);
  await confirmationName.fill(workspace.name);
  await screenshot('retention-confirmation');
  const [applied] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === retentionPath && response.request().method() === 'PUT'),
    applyPolicy.click(),
  ]);
  assert.ok(applied.ok(), `Setting retention failed: ${await applied.text()}`);
  assert.deepEqual(applied.request().postDataJSON(), { trashDays: 1, deletedDays: 1, confirmationName: workspace.name });
  assert.deepEqual(await applied.json(), { trashDays: 1, deletedDays: 1 });
  await policyConfirmation.waitFor({ state: 'hidden' });

  await page.reload();
  await openSettings(page);
  await security.click();
  await trashDays.waitFor();
  assert.equal(await trashDays.inputValue(), '1');
  assert.equal(await deletedDays.inputValue(), '1');
  await contentSearch.click();
  await query.fill('');
  await status.selectOption('deleted');
  await row(transitionId).waitFor();
  assert.equal(await row(expireId).count(), 0);
  assert.equal((await fetch(`/api/trash/${transitionId}`)).status(), 404, 'Sidebar Trash cannot open stage-two entries');
  assert.equal((await fetch(`${adminPath}/${expireId}/permissions`)).status(), 404);
  assert.deepEqual(await request(`/api/workspaces/${other.id}/retention`, 'GET', undefined, owner, other.id), { trashDays: 30, deletedDays: 30 });
  await status.selectOption('trash');
  await row(transitionId).waitFor({ state: 'hidden' });
  assert.equal(await row(expireId).count(), 0);
  assert.ok(storedTrash(otherWorkspaceTrashId));

  const manage = dialog('manage');
  const managePath = (entryStatus: 'active' | 'trash', id: string) => `${adminPath}/manage/${entryStatus}/${id}`;
  const managePerson = (id: string) => manage.locator(`[data-workspace-content-manage-person="${id}"]`);
  const changePermissions = async (entryStatus: 'active' | 'trash', id: string, hiddenText?: string) => {
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'GET' &&
        new URL(response.url()).pathname === managePath(entryStatus, id)),
      action(id, 'change-permissions'),
    ]);
    assert.ok(response.ok(), `Opening permissions failed: ${await response.text()}`);
    const metadata = await response.text();
    if (hiddenText) assert.ok(!metadata.includes(hiddenText));
    const value = JSON.parse(metadata) as { generation: unknown };
    assert.ok(value.generation);
    await manage.waitFor();
    return value.generation;
  };
  const changeAcl = async (entryStatus: 'active' | 'trash', id: string, trigger: () => Promise<unknown>) => {
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === managePath(entryStatus, id)),
      trigger(),
    ]);
    assert.ok(response.ok(), `Applying a permissions change failed: ${await response.text()}`);
    return response.request().postDataJSON() as { generation: unknown };
  };
  const grant = async (entryStatus: 'active' | 'trash', id: string, recipient: string, permission: string) => {
    await manage.locator('[data-workspace-content-manage-member]').selectOption(recipient);
    await manage.locator('[data-workspace-content-manage-grant-permission]').selectOption(permission);
    return changeAcl(entryStatus, id, () => manage.locator('[data-workspace-content-manage-grant]').click());
  };
  const dismissPermissions = async () => {
    await manage.getByRole('button', { name: messages['publish.close'], exact: true }).click();
    await manage.waitFor({ state: 'hidden' });
    await page.locator('.settings-modal').waitFor();
  };

  stage = 'active Change permissions separates direct and inherited access without opening the document';
  await status.selectOption('active');
  await row(sharingChild.id).waitFor();
  await changePermissions('active', sharingChild.id);
  const inherited = manage.locator('[data-workspace-content-manage-inherited]')
    .locator('[data-workspace-content-manage-person="member"]');
  await inherited.waitFor();
  assert.equal(await inherited.locator('[data-workspace-content-manage-revoke]').count(), 0);
  await dismissPermissions();
  assert.equal((await request<{ permission: string }>(`/api/pages/${sharingChild.id}`, 'GET', undefined, member)).permission, 'view');

  const privateGeneration = await changePermissions('active', livePrivate.id, livePrivateBody);
  assert.equal((await fetch(`/api/pages/${livePrivate.id}`)).status(), 403);
  assert.equal(await page.getByText(livePrivateBody, { exact: true }).count(), 0);
  assert.equal((await fetch(`/api/pages/${livePrivate.id}`, 'GET', undefined, colleague)).status(), 403);
  const grantPrivate = await grant('active', livePrivate.id, 'colleague', 'comment');
  assert.deepEqual(grantPrivate.generation, privateGeneration);
  const granted = managePerson('colleague');
  await granted.waitFor();
  await screenshot('manage-active');
  const permitted = await request<{ permission: string; content: string }>(`/api/pages/${livePrivate.id}`, 'GET', undefined, colleague);
  assert.equal(permitted.permission, 'comment');
  assertBody(permitted.content, livePrivateBody);
  assert.equal((await fetch(`/api/pages/${livePrivate.id}`)).status(), 403);
  await changeAcl('active', livePrivate.id, () => granted.locator('[data-workspace-content-manage-person-permission]').selectOption('edit'));
  assert.equal((await request<{ permission: string }>(`/api/pages/${livePrivate.id}`, 'GET', undefined, colleague)).permission, 'edit');
  await changeAcl('active', livePrivate.id, () => granted.locator('[data-workspace-content-manage-revoke]').click());
  await granted.waitFor({ state: 'hidden' });
  assert.equal((await fetch(`/api/pages/${livePrivate.id}`, 'GET', undefined, colleague)).status(), 403);
  await page.keyboard.press('Escape');
  await manage.waitFor({ state: 'hidden' });
  await row(livePrivate.id).waitFor();
  assert.equal(await row(livePrivate.id).locator('[data-workspace-content-open]').count(), 0);

  await changePermissions('active', sealed.id, 'sealed-active');
  assert.equal(await manage.locator('[data-workspace-content-manage-member]').isDisabled(), true);
  assert.equal(await manage.locator('[data-workspace-content-manage-access] option[value="link"]').count(), 0);
  await dismissPermissions();

  stage = 'Change permissions in Trash persists to the restored page';
  const managedArchive = await makePage('권한 변경이 필요한 멤버 보관 문서', {}, member);
  const managedBody = '휴지통에서 읽을 수 없는 권한 파일';
  await saveBody(managedArchive, managedBody, member);
  const managedArchiveId = await deletePage(managedArchive, member);
  await status.selectOption('trash');
  await row(managedArchiveId).waitFor();
  const archiveGeneration = await changePermissions('trash', managedArchiveId, managedBody);
  assert.equal(await page.getByText(managedBody, { exact: true }).count(), 0);
  const grantArchive = await grant('trash', managedArchiveId, 'colleague', 'view');
  assert.deepEqual(grantArchive.generation, archiveGeneration);
  await managePerson('colleague').waitFor();
  await dismissPermissions();
  assert.equal((await fetch(`/api/pages/${managedArchive.id}`, 'GET', undefined, colleague)).status(), 404);
  await restore(managedArchiveId, 'original', false);
  await row(managedArchiveId).waitFor({ state: 'hidden' });
  assert.equal((await request<{ permission: string }>(`/api/pages/${managedArchive.id}`, 'GET', undefined, colleague)).permission, 'view');
  assert.equal((await fetch(`/api/pages/${managedArchive.id}`)).status(), 403);

  stage = 'general link change and per-page unpublish remove distinguished scopes';
  await status.selectOption('active');
  await row(unlisted.id).waitFor();
  await changePermissions('active', unlisted.id);
  const general = manage.locator('[data-workspace-content-manage-access]');
  assert.equal(await general.inputValue(), 'link');
  await general.selectOption('restricted');
  await changeAcl('active', unlisted.id, () => manage.locator('[data-workspace-content-manage-save]').click());
  assert.equal((await request<{ general: { access: string } }>(`/api/pages/${unlisted.id}/sharing`)).general.access, 'restricted');
  await dismissPermissions();

  await changePermissions('active', published.id);
  await manage.locator('[data-workspace-content-manage-unpublish]').click();
  await changeAcl('active', published.id, () => manage.locator('[data-workspace-content-manage-confirm-unpublish]').click());
  assert.equal((await globalThis.fetch(`${origin}/api/public/${publication.publication.slug}`)).status, 404);
  assert.equal((await globalThis.fetch(`${origin}${assetPath}`)).status, 404);
  assert.equal((await fetch(assetPath)).status(), 200);
  assert.equal((await globalThis.fetch(`${origin}/api/public/${separatePublication.publication.slug}`)).status, 200);
  assert.equal((await request<{ general: { access: string } }>(`/api/pages/${published.id}/sharing`)).general.access, 'link');
  await dismissPermissions();

  stage = 'scoped CSV cancel and full download across the visible page limit';
  const formulaTitle = '=CSV 검증 수식 제목';
  const csvPages = [await makePage(formulaTitle, {}, member)];
  for (let index = 1; index <= 51; index += 1) {
    csvPages.push(await makePage(`CSV 검증 멤버 문서 ${String(index).padStart(2, '0')}`, {}, member));
  }
  if (!(await filter('creatorId').isVisible())) await page.locator('[data-workspace-content-filter-toggle]').click();
  const newestCsvPage = csvPages.at(-1)!;
  await selectFacet('creatorId', 'member');
  const visibleCsvIds = await selectFacet('audience', 'private');
  assert.equal(visibleCsvIds.length, 50);
  assert.ok(visibleCsvIds.includes(newestCsvPage.id) && !visibleCsvIds.includes(sealed.id));
  await row(newestCsvPage.id).waitFor();
  await page.locator('[data-workspace-content-more]').waitFor();
  assert.equal(await row(sealed.id).count(), 0);

  const exportPath = `${adminPath}/export`;
  const isCsvRequest = (url: URL) => url.pathname === exportPath;
  const exportButton = page.locator('[data-workspace-content-export]');
  const cancelExport = page.locator('[data-workspace-content-cancel-export]');
  const downloaded: string[] = [];
  page.on('download', (result) => downloaded.push(result.suggestedFilename()));
  const reachedServer = deferred();
  const releaseResponse = deferred();
  const responseReleased = deferred();
  await page.route(isCsvRequest, async (route) => {
    try {
      const response = await route.fetch();
      assert.ok(response.ok(), `Preparing a cancellable export failed: ${await response.text()}`);
      reachedServer.resolve();
      await releaseResponse.promise;
      await route.fulfill({ response }).catch(() => undefined);
    } catch (error) {
      reachedServer.reject(error);
    } finally {
      responseReleased.resolve();
    }
  }, { times: 1 });
  try {
    await exportButton.click();
    await cancelExport.waitFor();
    await reachedServer.promise;
    await screenshot('export-cancellable');
    const [cancelled] = await Promise.all([
      page.waitForEvent('requestfailed', { predicate: (request) => isCsvRequest(new URL(request.url())) }),
      cancelExport.click(),
    ]);
    assert.match(cancelled.failure()?.errorText ?? '', /abort/i);
  } finally {
    releaseResponse.resolve();
  }
  await responseReleased.promise;
  await cancelExport.waitFor({ state: 'hidden' });
  assert.deepEqual(downloaded, []);

  const [download, exportRequest] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForRequest((request) => isCsvRequest(new URL(request.url()))),
    exportButton.click(),
  ]);
  const exportUrl = new URL(exportRequest.url());
  assert.equal(exportUrl.searchParams.get('status'), 'active');
  assert.equal(exportUrl.searchParams.get('creatorId'), 'member');
  assert.equal(exportUrl.searchParams.get('audience'), 'private');
  assert.equal(exportUrl.searchParams.has('cursor'), false);
  assert.equal(download.suggestedFilename(), 'workspace-content.csv');
  const csvBytes = readFileSync(await download.path());
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = csvBytes.subarray(3).toString('utf8');
  assert.match(csv, /^페이지 ID,제목,유형,상태,/u);
  const csvRows = csv.trimEnd().split(/\r?\n/);
  for (const document of csvPages) assert.ok(csvRows.some((line) => line.startsWith(`${document.id},`)));
  assert.ok(csvRows.some((line) => line.startsWith(`${sealed.id},`) && line.includes('보호된 콘텐츠')));
  assert.ok(csvRows.some((line) => line.startsWith(`${csvPages[0].id},`) && line.includes(`'${formulaTitle}`)));
  for (const document of [liveTeam, published, otherActive]) assert.ok(!csvRows.some((line) => line.startsWith(`${document.id},`)));
  assert.doesNotMatch(csv, /sealed-active-(?:title|key|body)-fixture/);
  assert.ok(!csv.includes(livePrivateBody) && !csv.includes(managedBody));
  assert.deepEqual(downloaded, ['workspace-content.csv']);

  assert.deepEqual(runtimeErrors, []);
  console.log('Verified: owner-only Content Search, filters, active and Trash permission changes, individual unpublish, scoped CSV, retention and restoration');
} catch (error) {
  console.error('Workspace Content Search failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  const page = browser.contexts().flatMap((context) => context.pages()).at(-1);
  if (page) {
    console.error('Page:', page.url(), await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({ path: join(screenshots, 'workspace-content-search-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
