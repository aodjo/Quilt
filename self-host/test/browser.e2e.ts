import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Locator, type Page as BrowserPage } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Comment, Page } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { getSsoConfig, setSsoConfig } from '../../worker/src/db/config';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'quilt-browser-'));
const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
db.sqlite.exec(`
  INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('owner','owner','Owner','owner@example.test',1,1,1), ('member','member','Member','member@example.test',1,1,1),
    ('admin','admin','Administrator','admin@example.test',1,1,1),('newbie','newbie','New User','newbie@example.test',1,1,1);
  INSERT INTO teams(id,name,owner_id,created_at,updated_at) VALUES ('team','Team','owner',1,1);
  INSERT INTO team_members(team_id,user_id,joined_at) VALUES ('team','owner',1),('team','member',1);
  INSERT INTO pages_meta(id,title,type,scope,owner_id,team_id,created_at,updated_at) VALUES ('doc','공동 편집 검증','doc','team','owner','team',1,1);
`);
db.sqlite
  .prepare("UPDATE users SET profile_image=? WHERE id='owner'")
  .run(
    'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#2383e2"/><circle cx="20" cy="20" r="10" fill="white"/></svg>',
      ),
  );
db.sqlite.prepare("INSERT INTO page_content VALUES ('doc','doc',?,1)").run(
  JSON.stringify([
    {
      id: 'first',
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text: '시작', styles: {} }],
      children: [],
    },
  ]),
);
const sharedWorkspace = await createWorkspace(db.binding(), 'owner', '협업 워크스페이스');
await createWorkspace(db.binding(), 'admin', '관리자 워크스페이스');
db.sqlite
  .prepare(
    "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'member','member',1)",
  )
  .run(sharedWorkspace.id);
db.sqlite.prepare("UPDATE teams SET workspace_id=? WHERE id='team'").run(sharedWorkspace.id);
db.sqlite.prepare("UPDATE pages_meta SET workspace_id=? WHERE id='doc'").run(sharedWorkspace.id);
for (const [id, title, content, type, updated] of [
  [
    'search-alpha',
    '스타일검색어 Alpha',
    JSON.stringify([
      {
        id: 'search-run',
        type: 'paragraph',
        props: {},
        content: [
          { type: 'text', text: '스타일', styles: {} },
          { type: 'text', text: '검색어 본문', styles: { bold: true } },
        ],
        children: [],
      },
    ]),
    'doc',
    1,
  ],
  [
    'search-beta',
    '다른 문서 Beta',
    JSON.stringify([
      {
        id: 'search-other',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: '스타일검색어 공통 기록', styles: {} }],
        children: [],
      },
    ]),
    'doc',
    Date.now(),
  ],
  [
    'search-db',
    '검색 데이터베이스',
    JSON.stringify({
      title: '검색 데이터베이스',
      schema: { properties: [{ id: 'title', name: '이름', type: 'title' }] },
      rows: [{ id: 'row', cells: { title: '스타일검색어 데이터' } }],
    }),
    'database',
    Date.now(),
  ],
] as const) {
  db.sqlite
    .prepare(
      "INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at) VALUES (?,?,?,'personal','owner',?,?,?)",
    )
    .run(id, title, type, sharedWorkspace.id, updated, updated);
  db.sqlite.prepare('INSERT INTO page_content VALUES (?,?,?,?)').run(id, type, content, updated);
}
db.sqlite
  .prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'member',1)")
  .run(sharedWorkspace.defaultTeamId);
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(
  db,
  new FileBucket(join(directory, 'uploads')),
  {
    SESSION_SECRET: 'browser-test-secret-with-at-least-32-characters',
    PUBLIC_ORIGIN: origin,
    ADMIN_EMAIL: 'admin@example.test',
  },
  join(root, 'client/dist'),
);
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || undefined,
  headless: true,
});
const errors: string[] = [];
const responses: Array<{ url: string; status: number; body: string }> = [];
try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const contexts = await Promise.all(
    ['owner', 'member', 'admin', 'newbie'].map(async (id) => {
      const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
      const pair = response.headers.get('set-cookie')!.split(';')[0],
        at = pair.indexOf('=');
      const context = await browser.newContext({
        locale: 'ko-KR',
        viewport: { width: 1280, height: 900 },
      });
      await context.addCookies([
        { name: pair.slice(0, at), value: decodeURIComponent(pair.slice(at + 1)), url: origin },
      ]);
      return context;
    }),
  );
  const admin = await contexts[2].newPage();
  admin.on('pageerror', (error) => errors.push(error.message));
  await admin.goto(origin);
  await admin.locator('.home-welcome').waitFor();
  assert.equal(await admin.locator('.admin-dashboard-page').count(), 0);
  assert.equal((await admin.locator('.home-welcome').innerText()).includes('접근 권한은'), false);
  await admin.locator('.sidebar-header-btn').click();
  await admin.getByRole('button', { name: '설정', exact: true }).click();
  const settings = admin.locator('.settings-modal');
  await settings.getByRole('textbox', { name: '아이디', exact: true }).fill('owner');
  await settings.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await settings
    .getByRole('alert')
    .getByText('이미 사용 중인 아이디입니다.', { exact: true })
    .waitFor();
  await settings.getByRole('textbox', { name: '아이디', exact: true }).fill('Renamed.Admin');
  await settings.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await settings
    .getByRole('status')
    .getByText('프로필이 저장되었습니다.', { exact: true })
    .waitFor();
  assert.equal(
    await settings.getByRole('textbox', { name: '아이디', exact: true }).inputValue(),
    'renamed.admin',
  );
  await admin.keyboard.press('Escape');
  await admin.reload();
  await admin.locator('.sidebar-header-btn').click();
  await admin.getByRole('button', { name: '설정', exact: true }).click();
  await admin.waitForFunction(
    () =>
      (document.getElementById('profile-username') as HTMLInputElement | null)?.value ===
      'renamed.admin',
  );
  assert.equal(
    await settings.getByRole('textbox', { name: '아이디', exact: true }).inputValue(),
    'renamed.admin',
  );
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  await settings
    .locator('.settings-profile-row')
    .screenshot({ path: join(root, '.playwright-mcp/editable-username.png') });
  await admin.keyboard.press('Escape');
  console.log(
    'Verified: settings allows username edits, shows duplicate errors, and preserves the new username after reload',
  );
  await admin
    .locator('.home-actions')
    .getByRole('button', { name: '+ 새 페이지', exact: true })
    .click();
  const adminEditor = admin.locator('.quilt-editable').first();
  await adminEditor.waitFor();
  const adminDocument = new URL(admin.url()).pathname;
  await adminEditor.click();
  await admin.keyboard.insertText('관리자도 문서를 작성합니다');
  await admin.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="1"]') !== null,
  );
  await admin.reload();
  await admin.getByText('관리자도 문서를 작성합니다', { exact: true }).waitFor();
  const titleEndpoint = `${origin}/api/pages${adminDocument}`;
  await contexts[2].request.put(titleEndpoint, {
    data: { title: '편집할때도줄바꿈을유지하는긴제목'.repeat(4) },
  });
  await admin.reload();
  await admin.locator('h1.page-title').waitFor();
  const wrappedTitle = await admin.locator('h1.page-title').boundingBox();
  assert.ok(wrappedTitle && wrappedTitle.height > 48);
  let releaseTitleSave!: () => void;
  let titleSaveStarted!: () => void;
  const titleSaveGate = new Promise<void>((resolve) => {
    releaseTitleSave = resolve;
  });
  const firstTitleSave = new Promise<void>((resolve) => {
    titleSaveStarted = resolve;
  });
  await admin.route(titleEndpoint, async (route) => {
    if (route.request().method() === 'PUT') {
      titleSaveStarted();
      await titleSaveGate;
    }
    await route.continue();
  });
  await admin.locator('h1.page-title').click();
  const titleInput = admin.locator('textarea.page-title-input');
  const editingTitle = await titleInput.boundingBox();
  assert.ok(
    editingTitle && wrappedTitle && Math.abs(editingTitle.height - wrappedTitle.height) < 2,
  );
  await titleInput.screenshot({ path: join(root, '.playwright-mcp/title-editing-wrap.png') });
  await admin.setViewportSize({ width: 768, height: 900 });
  await admin.waitForFunction((height) => {
    const input = document.querySelector('textarea.page-title-input') as HTMLTextAreaElement;
    return input.clientHeight > height && input.clientHeight >= input.scrollHeight;
  }, editingTitle.height);
  const narrowTitle = await titleInput.boundingBox();
  assert.ok(narrowTitle && narrowTitle.height > editingTitle.height);
  await admin.setViewportSize({ width: 1280, height: 900 });
  await titleInput.fill('실시간 첫 제목');
  await firstTitleSave;
  assert.equal(await admin.title(), '실시간 첫 제목');
  assert.equal(
    await admin.locator(`.sidebar a[href="${adminDocument}"]`).innerText(),
    '실시간 첫 제목',
  );
  await titleInput.fill('실시간 최종 제목');
  const refreshedWhileSaving = admin.waitForResponse(
    (response) => response.url().endsWith('/api/pages') && response.request().method() === 'GET',
  );
  await admin.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshedWhileSaving;
  assert.equal(await titleInput.inputValue(), '실시간 최종 제목');
  assert.equal(await admin.title(), '실시간 최종 제목');
  assert.equal(
    await admin.locator(`.sidebar a[href="${adminDocument}"]`).innerText(),
    '실시간 최종 제목',
  );
  assert.equal(await titleInput.evaluate((input) => document.activeElement === input), true);
  const latestTitleSaved = admin.waitForResponse(
    (response) =>
      response.url() === titleEndpoint &&
      response.request().method() === 'PUT' &&
      response.request().postDataJSON().title === '실시간 최종 제목',
  );
  releaseTitleSave();
  assert.equal((await latestTitleSaved).status(), 200);
  await admin.unroute(titleEndpoint);
  await titleInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  assert.equal(await titleInput.count(), 1);
  await admin.reload();
  await admin.getByRole('heading', { name: '실시간 최종 제목', exact: true }).waitFor();
  assert.equal(
    await admin.locator(`.sidebar a[href="${adminDocument}"]`).innerText(),
    '실시간 최종 제목',
  );
  console.log(
    'Verified: title typing updates sidebar and browser title before save/Enter, coalesces delayed saves, survives a concurrent refresh and persists after reload; IME Enter keeps editing',
  );
  await admin.goto(`${origin}/admin`);
  await admin.getByRole('heading', { name: 'Admin Dashboard', exact: true }).waitFor();
  const adminSearch = admin.getByRole('searchbox');
  await adminSearch.fill('member@example.test');
  assert.equal(await admin.locator('.admin-table tbody tr').count(), 1);
  await admin.getByRole('link', { name: '로그인 방식', exact: true }).click();
  await admin.reload();
  const ssoPanel = admin
    .locator('section')
    .filter({ has: admin.getByRole('heading', { name: '로그인 방식', exact: true }) });
  await ssoPanel.getByLabel('클라이언트 ID', { exact: true }).fill('browser-test.apps.googleusercontent.com');
  await ssoPanel.getByLabel('클라이언트 보안 비밀번호', { exact: true }).fill('browser-test-secret');
  await admin
    .getByRole('textbox', { name: '화이트리스트', exact: true })
    .fill('New@EXAMPLE.TEST\n@company.test');
  await admin
    .getByRole('textbox', { name: '블랙리스트', exact: true })
    .fill('blocked@other.test\n@denied.test');
  const savedPolicy = admin.waitForResponse(
    (response) =>
      response.url().endsWith('/api/auth/admin/sso-config') &&
      response.request().method() === 'PUT',
  );
  await ssoPanel.getByRole('button', { name: '저장', exact: true }).click();
  assert.equal((await savedPolicy).status(), 200);
  await admin.reload();
  await admin.getByRole('textbox', { name: '화이트리스트', exact: true }).waitFor();
  assert.equal(await ssoPanel.getByLabel('클라이언트 ID', { exact: true }).inputValue(), 'browser-test.apps.googleusercontent.com');
  assert.equal(await ssoPanel.getByLabel('클라이언트 보안 비밀번호', { exact: true }).inputValue(), '');
  assert.equal(
    await admin.getByRole('textbox', { name: '화이트리스트', exact: true }).inputValue(),
    'new@example.test\n@company.test',
  );
  assert.equal(
    await admin.getByRole('textbox', { name: '블랙리스트', exact: true }).inputValue(),
    'blocked@other.test\n@denied.test',
  );
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  await ssoPanel.screenshot({ path: join(root, '.playwright-mcp/admin-access-lists.png') });
  console.log(
    'Verified: admin edits and saves whitelist and blacklist; normalized policy survives browser reload',
  );
  await admin.getByRole('button', { name: '사이트로 돌아가기', exact: true }).click();
  await admin.waitForURL(`${origin}/`);
  await admin.locator('.home-welcome').waitFor();
  await admin.goto(`${origin}${adminDocument}`);
  await admin.getByText('관리자도 문서를 작성합니다', { exact: true }).waitFor();
  console.log(
    'Verified: administrator can create, edit and reload documents; only /admin opens the dashboard and its return button opens the workspace',
  );

  const visitor = await contexts[1].newPage();
  visitor.on('pageerror', (error) => errors.push(error.message));
  const adminRequests: string[] = [];
  visitor.on('request', (request) => {
    if (request.url().includes('/api/auth/admin/')) adminRequests.push(request.url());
  });
  await visitor.goto(`${origin}/admin`);
  await visitor.waitForURL(`${origin}/`);
  await visitor.locator('.home-welcome').waitFor();
  assert.equal(await visitor.locator('.admin-dashboard-page').count(), 0);
  assert.deepEqual(adminRequests, []);
  assert.equal((await contexts[1].request.get(`${origin}/api/auth/admin/overview`)).status(), 403);
  await visitor.close();
  const anonymousContext = await browser.newContext(),
    anonymous = await anonymousContext.newPage();
  await anonymous.goto(`${origin}/admin`);
  await anonymous.waitForURL(`${origin}/login`);
  assert.equal(
    (await anonymousContext.request.get(`${origin}/api/auth/admin/overview`)).status(),
    401,
  );
  await anonymousContext.close();
  console.log(
    'Verified: ordinary users cannot open the dashboard; signed-out visitors go to login; admin API still rejects both',
  );

  const a = await contexts[0].newPage(),
    b = await contexts[1].newPage();
  a.on('response', async (response) => {
    if (response.url().includes('/publication'))
      responses.push({
        url: response.url(),
        status: response.status(),
        body: await response.text(),
      });
  });
  for (const page of [a, b]) page.on('pageerror', (error) => errors.push(error.message));
  await a.goto(`${origin}/doc`);
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="1"]') !== null,
  );
  await b.goto(`${origin}/doc`);
  const ea = a.locator('.quilt-editable').first(),
    eb = b.locator('.quilt-editable').first();
  await ea.waitFor();
  await eb.waitFor();
  await ea.click();
  await a.keyboard.press('End');
  await a.keyboard.insertText(' 소유자');
  await b.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('소유자'),
  );
  await eb.click();
  await b.keyboard.press('End');
  await Promise.all([a.keyboard.insertText(' A'), b.keyboard.insertText(' B')]);
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes(' B'),
  );
  await b.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes(' A'),
  );
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: two authenticated browsers merge simultaneous input');

  await contexts[0].setOffline(true);
  await ea.click();
  await a.keyboard.press('End');
  await a.keyboard.insertText(' 오프라인');
  await eb.click();
  await b.keyboard.press('End');
  await b.keyboard.insertText(' 온라인');
  await contexts[0].setOffline(false);
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('온라인'),
  );
  await b.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('오프라인'),
  );
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: offline and remote changes merge after reconnect');

  await ea.click();
  await a.keyboard.press('End');
  await ea.dispatchEvent('compositionstart', { data: '' });
  await a.keyboard.insertText(' 한글');
  await eb.click();
  await b.keyboard.press('End');
  await b.keyboard.insertText(' 원격');
  await b.waitForTimeout(100);
  assert.equal((await ea.innerText()).includes('원격'), false);
  await ea.dispatchEvent('compositionend', { data: '한글' });
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('원격'),
  );
  await b.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('한글'),
  );
  assert.equal(await ea.innerText(), await eb.innerText());
  console.log('Verified: composition event sequence preserves local Korean text and remote text');

  await ea.click();
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  const second = a.locator('.quilt-editable').nth(1);
  await second.waitFor();
  await second.click();
  await a.keyboard.insertText('두 번째 블록');
  await b.waitForFunction(() =>
    [...document.querySelectorAll('.quilt-editable')].some((el) =>
      el.textContent?.includes('두 번째 블록'),
    ),
  );
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="2"]') !== null,
  );
  await a.keyboard.press('Control+k');
  const search = a.getByRole('dialog', { name: '워크스페이스 검색', exact: true });
  const searchInput = search.getByRole('combobox', { name: '워크스페이스 검색', exact: true });
  const searchOptions = search
    .getByRole('listbox', { name: '검색 결과', exact: true })
    .getByRole('option');
  await search.getByRole('group', { name: '최근 방문한 페이지', exact: true }).waitFor();
  await searchInput.fill('스타일검색어');
  await searchOptions.nth(2).waitFor();
  assert.ok((await searchOptions.first().innerText()).includes('스타일검색어 Alpha'));
  assert.ok((await search.locator('mark').count()) > 0);
  await search.getByRole('checkbox', { name: '제목만', exact: true }).check();
  await a.waitForFunction(() => document.querySelectorAll('.search-result-item').length === 1);
  await search.getByRole('checkbox', { name: '제목만', exact: true }).uncheck();
  await search.getByRole('combobox', { name: '콘텐츠 유형', exact: true }).selectOption('database');
  await searchOptions.filter({ hasText: '검색 데이터베이스' }).waitFor();
  assert.equal(await searchOptions.count(), 1);
  await search.getByRole('combobox', { name: '콘텐츠 유형', exact: true }).selectOption('all');
  await search.getByRole('combobox', { name: '최종 편집일', exact: true }).selectOption('7');
  await a.waitForFunction(() => document.querySelectorAll('.search-result-item').length === 2);
  assert.equal(await searchOptions.filter({ hasText: '스타일검색어 Alpha' }).count(), 0);
  await search.getByRole('button', { name: '초기화', exact: true }).click();
  await searchOptions.nth(2).waitFor();
  await searchInput.focus();
  await searchInput.dispatchEvent('compositionstart', { data: '' });
  await searchInput.press('Enter');
  assert.equal(await search.count(), 1);
  assert.equal(new URL(a.url()).pathname, '/doc');
  await searchInput.dispatchEvent('compositionend', { data: '스타일검색어' });
  await searchOptions.nth(2).waitFor();
  await searchInput.press('ArrowDown');
  assert.equal(await searchOptions.nth(1).getAttribute('aria-selected'), 'true');
  await search.screenshot({ path: join(root, '.playwright-mcp/workspace-search-light.png') });
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await search.screenshot({ path: join(root, '.playwright-mcp/workspace-search-dark.png') });
  await a.setViewportSize({ width: 390, height: 700 });
  const searchBounds = await search.boundingBox();
  assert.ok(
    searchBounds &&
      searchBounds.x >= 0 &&
      searchBounds.y >= 0 &&
      searchBounds.x + searchBounds.width <= 390 &&
      searchBounds.y + searchBounds.height <= 700,
  );
  await search.screenshot({ path: join(root, '.playwright-mcp/workspace-search-narrow.png') });
  await a.setViewportSize({ width: 1280, height: 900 });
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  let releaseOldSearch!: () => void, oldSearchStarted!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOldSearch = resolve;
  });
  const oldStarted = new Promise<void>((resolve) => {
    oldSearchStarted = resolve;
  });
  await a.route('**/api/search?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') === 'Alpha') {
      const response = await route.fetch();
      oldSearchStarted();
      await oldGate;
      try {
        await route.fulfill({ response });
      } catch {
        /* The superseded browser request was aborted. */
      }
    } else await route.continue();
  });
  await searchInput.fill('Alpha');
  await oldStarted;
  await searchInput.fill('Beta');
  await searchInput.press('Enter');
  assert.equal(new URL(a.url()).pathname, '/doc');
  await searchOptions.filter({ hasText: '다른 문서 Beta' }).waitFor();
  releaseOldSearch();
  await a.waitForFunction(
    () => document.querySelector('.search-result-name')?.textContent === '다른 문서 Beta',
  );
  assert.equal(await searchOptions.count(), 1);
  await a.unroute('**/api/search?**');
  let failSearch = true;
  await a.route('**/api/search?**', async (route) => {
    if (failSearch) {
      failSearch = false;
      await route.abort('failed');
    } else await route.continue();
  });
  await searchInput.fill('Alpha');
  await search.getByRole('alert').waitFor();
  await search.getByRole('button', { name: '다시 시도', exact: true }).click();
  await searchOptions.filter({ hasText: '스타일검색어 Alpha' }).waitFor();
  await a.unroute('**/api/search?**');
  await searchInput.fill('결과없는검색어xyz');
  await search.getByText('결과 없음', { exact: true }).waitFor();
  await searchInput.press('ArrowDown');
  await searchInput.press('ArrowUp');
  await searchInput.press('Enter');
  assert.equal(new URL(a.url()).pathname, '/doc');
  await searchInput.fill('Alpha');
  await searchOptions.filter({ hasText: '스타일검색어 Alpha' }).waitFor();
  await searchInput.press('Enter');
  await a.waitForURL(`${origin}/search-alpha`);
  // The previous editor can remain visible while the new route loads.
  await a.locator('.quilt-editable').filter({ hasText: '스타일검색어 본문' }).waitFor();
  await a.goto(`${origin}/doc`);
  await ea.waitFor();
  await ea.click();
  await a.keyboard.press('Control+k');
  await search
    .getByRole('group', { name: '최근 방문한 페이지', exact: true })
    .getByRole('option')
    .filter({ hasText: '스타일검색어 Alpha' })
    .waitFor();
  await a.keyboard.press('Escape');
  await a.waitForFunction(() => document.activeElement?.getAttribute('contenteditable') === 'true');
  assert.equal(await search.count(), 0);
  console.log(
    'Verified: real workspace search matches styled content, title/type/date filters, recent visits, keyboard/IME, cancellation/stale responses, retry, empty states, focus and compact layouts',
  );
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="2"]') !== null,
  );
  const historyTrigger = a.getByRole('button', { name: '파일 히스토리', exact: true });
  await a.waitForFunction(() =>
    /\d+초 전 편집/.test(document.querySelector('.document-edited-time')?.textContent ?? ''),
  );
  await historyTrigger.click();
  const history = a.getByRole('dialog', { name: '파일 히스토리', exact: true });
  await history.getByRole('article').getByText('두 번째 블록', { exact: true }).waitFor();
  const historyVersions = history.getByRole('navigation', { name: '저장된 버전', exact: true });
  await historyVersions.getByRole('button').nth(1).waitFor();
  await historyVersions.getByRole('button').nth(1).click();
  await history.getByRole('article').getByText('시작', { exact: true }).waitFor();
  assert.equal(await history.locator('[contenteditable]').count(), 0);
  assert.ok((await ea.innerText()).includes('한글'));
  await history.screenshot({ path: join(root, '.playwright-mcp/document-history.png') });
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await history.screenshot({ path: join(root, '.playwright-mcp/document-history-dark.png') });
  await a.setViewportSize({ width: 390, height: 700 });
  const historyBounds = await history.boundingBox();
  assert.ok(
    historyBounds &&
      historyBounds.x >= 0 &&
      historyBounds.y >= 0 &&
      historyBounds.x + historyBounds.width <= 390 &&
      historyBounds.y + historyBounds.height <= 700,
  );
  await history.screenshot({ path: join(root, '.playwright-mcp/document-history-narrow.png') });
  await a.setViewportSize({ width: 1280, height: 900 });
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await a.keyboard.press('Escape');
  assert.equal(await history.count(), 0);
  await a.waitForFunction(() => document.activeElement?.classList.contains('document-edited-time'));
  assert.equal(await historyTrigger.evaluate((button) => document.activeElement === button), true);
  console.log(
    'Verified: saved edit time opens real current/historical previews, keeps the document unchanged, and returns focus on Escape',
  );
  const presence = a.locator('.document-presence');
  for (const theme of ['light', 'dark']) {
    await a.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    const backgrounds = await presence
      .locator('.document-presence-avatar')
      .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
    assert.ok(
      backgrounds.every((color) => color.startsWith('rgb(')),
      `Opaque avatar backgrounds in ${theme}: ${backgrounds.join(',')}`,
    );
    await presence.screenshot({ path: join(root, `.playwright-mcp/opaque-presence-${theme}.png`) });
  }
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });

  await second.click();
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  const commandBlock = a.locator('.quilt-editable').nth(2);
  await commandBlock.waitFor();
  await commandBlock.click();
  await a.keyboard.type('/');
  const commands = a.getByRole('dialog', { name: '블록 명령', exact: true }),
    query = a.getByRole('combobox', { name: '검색어를 입력하세요', exact: true });
  await query.waitFor();
  await commands.getByRole('group', { name: '추천', exact: true }).waitFor();
  await commands.getByRole('group', { name: '기본 블록', exact: true }).waitFor();
  const commandRect = await commands.boundingBox();
  assert.ok(commandRect && commandRect.width >= 320 && commandRect.width <= 326);
  await a.screenshot({ path: join(root, '.playwright-mcp/notion-slash-menu-light.png') });
  await query.pressSequentially('heading 1');
  assert.equal(await query.inputValue(), 'heading 1');
  assert.equal(await commands.getByRole('option').count(), 1);
  assert.equal(await commandBlock.innerText(), '');
  assert.equal(
    (await b.locator('.quilt-editable').allTextContents()).join('').includes('heading 1'),
    false,
  );
  const storedSearch = (await (
    await contexts[0].request.get(`${origin}/api/pages/doc`)
  ).json()) as { content: string };
  assert.equal(storedSearch.content.includes('heading 1'), false);
  await query.dispatchEvent('compositionstart', { data: '' });
  await query.fill('제목2');
  await query.press('Enter');
  assert.equal(await commands.count(), 1);
  await query.dispatchEvent('compositionend', { data: '제목2' });
  await query.press('Enter');
  await a.locator('[data-type="heading"][data-level="2"] .quilt-editable').waitFor();
  await a.locator('[data-type="heading"][data-level="2"] .quilt-editable').click();
  await a.keyboard.insertText('슬래시 메뉴 검증');
  await b.getByText('슬래시 메뉴 검증', { exact: true }).waitFor();
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"]') !== null,
  );
  await a.reload();
  await a
    .locator('[data-type="heading"][data-level="2"]')
    .getByText('슬래시 메뉴 검증', { exact: true })
    .waitFor();
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.type('/');
  await query.waitFor();
  await query.fill('없는명령어xyz');
  await commands.getByText('검색 결과가 없습니다.', { exact: true }).waitFor();
  await query.press('ArrowDown');
  await query.press('ArrowUp');
  await query.press('Enter');
  assert.equal(await commands.count(), 1);
  await query.press('Escape');
  await a.getByText('/없는명령어xyz', { exact: true }).waitFor();
  await a.waitForFunction(() => document.activeElement?.getAttribute('contenteditable') === 'true');
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.type('/');
  await query.waitFor();
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await a.screenshot({ path: join(root, '.playwright-mcp/notion-slash-menu-dark.png') });
  await commands.locator('.quilt-slash-list').evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  const menuBounds = await commands.boundingBox(),
    footerBounds = await commands
      .getByRole('button', { name: '메뉴 닫기', exact: true })
      .boundingBox();
  assert.ok(
    menuBounds &&
      footerBounds &&
      footerBounds.y >= menuBounds.y &&
      footerBounds.y + footerBounds.height <= menuBounds.y + menuBounds.height,
  );
  await commands.getByRole('button', { name: '메뉴 닫기', exact: true }).click();
  assert.equal(await commands.count(), 0);
  await a.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await a.setViewportSize({ width: 390, height: 320 });
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.type('/');
  await query.waitFor();
  const compactBounds = await commands.boundingBox();
  assert.ok(
    compactBounds &&
      compactBounds.x >= 0 &&
      compactBounds.y >= 0 &&
      compactBounds.x + compactBounds.width <= 390 &&
      compactBounds.y + compactBounds.height <= 320,
  );
  await a.screenshot({ path: join(root, '.playwright-mcp/notion-slash-menu-small.png') });
  await query.press('Backspace');
  assert.equal(await commands.count(), 0);
  assert.equal(await a.locator('.quilt-editable').last().innerText(), '');
  await a.setViewportSize({ width: 1280, height: 900 });
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.insertText('/');
  await query.waitFor();
  await query.press('Backspace');
  assert.equal(await a.locator('.quilt-editable').last().innerText(), '');
  await a.locator('.quilt-editable').last().click();
  await a.keyboard.type('/');
  await query.waitFor();
  await query.fill('h2');
  await query.dispatchEvent('compositionstart', { data: '' });
  const remoteBlock = b.locator('.quilt-editable').last();
  await remoteBlock.waitFor();
  await remoteBlock.click();
  await b.keyboard.insertText('원격 본문');
  await a.waitForFunction(() =>
    [...document.querySelectorAll('.quilt-editable')].some((node) =>
      node.textContent?.includes('원격 본문'),
    ),
  );
  await query.dispatchEvent('compositionend', { data: 'h2' });
  await query.press('Escape');
  await a.getByText('원격 본문/h2', { exact: true }).waitFor();
  console.log(
    'Verified: grouped slash menu, query isolation, spaces, IME Enter, block persistence, empty results, Escape/focus, sticky footer, viewport bounds and remote-text preservation; opaque avatars in both themes',
  );
  await a.getByRole('button', { name: '참여자 2명', exact: true }).click();
  const participants = a.getByRole('dialog', { name: '참여자', exact: true });
  await participants.getByText('Member', { exact: true }).waitFor();
  assert.ok((await participants.innerText()).includes('Owner'));
  await participants.screenshot({ path: join(root, '.playwright-mcp/document-participants.png') });
  await a.keyboard.press('Escape');
  await a.getByRole('button', { name: '공유', exact: true }).click();
  const sharing = a.getByRole('dialog', { name: '공유', exact: true });
  assert.equal(
    await sharing.getByRole('textbox', { name: '페이지 링크', exact: true }).inputValue(),
    `${origin}/doc`,
  );
  await sharing.screenshot({ path: join(root, '.playwright-mcp/document-share.png') });
  await contexts[0].grantPermissions(['clipboard-read', 'clipboard-write']);
  await sharing.getByRole('button', { name: '링크 복사', exact: true }).click();
  await sharing.getByRole('button', { name: '복사됨', exact: true }).waitFor();
  assert.equal(await a.evaluate(() => navigator.clipboard.readText()), `${origin}/doc`);
  await sharing.getByRole('tab', { name: '공유', exact: true }).focus();
  await a.keyboard.press('ArrowRight');
  assert.equal(
    await sharing.getByRole('tab', { name: '게시', exact: true }).getAttribute('aria-selected'),
    'true',
  );
  await a.getByRole('button', { name: '게시', exact: true }).click();
  const link = a.getByRole('textbox', { name: '공개 링크' });
  await link.waitFor();
  const url = await link.inputValue();
  await sharing.screenshot({ path: join(root, '.playwright-mcp/document-publish.png') });
  await a.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await sharing.screenshot({ path: join(root, '.playwright-mcp/document-publish-dark.png') });
  await a.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  const publicContext = await browser.newContext({ locale: 'ko-KR' }),
    publicPage = await publicContext.newPage();
  publicPage.on('pageerror', (error) => errors.push(error.message));
  await publicPage.goto(url);
  await publicPage.getByText('두 번째 블록', { exact: true }).waitFor();
  assert.equal(await publicPage.locator('[contenteditable]').count(), 0);
  assert.ok((await publicPage.locator('article').innerText()).includes('한글'));
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  await publicPage.screenshot({
    path: join(root, '.playwright-mcp/self-host-public.png'),
    fullPage: true,
  });
  await a.getByRole('button', { name: '공개 중단', exact: true }).click();
  await a.getByRole('button', { name: '게시', exact: true }).waitFor();
  await publicPage.reload();
  await publicPage.getByText('공개되지 않았거나 공유가 중단된 페이지입니다.').waitFor();
  console.log('Verified: anonymous published page and immediate unpublishing');
  await sharing.getByRole('button', { name: '닫기', exact: true }).click();
  await a.setViewportSize({ width: 390, height: 560 });
  await a.getByRole('button', { name: '공유', exact: true }).click();
  const mobileShare = await sharing.boundingBox();
  assert.ok(
    mobileShare &&
      mobileShare.x >= 0 &&
      mobileShare.x + mobileShare.width <= 390 &&
      mobileShare.y + mobileShare.height <= 560,
  );
  await a.keyboard.press('Escape');
  assert.equal(
    await a
      .getByRole('button', { name: '공유', exact: true })
      .evaluate((button) => button === document.activeElement),
    true,
  );
  await a.setViewportSize({ width: 1280, height: 900 });
  await a.screenshot({ path: join(root, '.playwright-mcp/self-host-editor.png'), fullPage: true });
  await b.reload();
  await b.getByText('두 번째 블록', { exact: true }).waitFor();
  await a.goto(origin);
  await a.locator('.home-welcome').waitFor();
  assert.equal(await a.locator('.note-glyph').count(), 0);
  await a.locator('.sidebar-header-btn').click();
  await a
    .locator('.workspace-account-menu')
    .getByRole('button', { name: '새 워크스페이스 만들기', exact: true })
    .click();
  const creation = a.locator('form.workspace-form');
  await creation
    .getByRole('textbox', { name: '워크스페이스 이름', exact: true })
    .fill('개인 프로젝트');
  await creation.getByRole('button', { name: '새 워크스페이스 만들기', exact: true }).click();
  await a.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트',
  );
  await a
    .locator('.home-actions')
    .getByRole('button', { name: '+ 새 페이지', exact: true })
    .click();
  await a.locator('h1.page-title').waitFor();
  const privateDocument = new URL(a.url()).pathname;
  await a.locator('h1.page-title').click();
  await a.locator('textarea.page-title').fill('프로젝트 개인 문서');
  await a.keyboard.press('Enter');
  await a.locator('.quilt-editable').first().click();
  await a.keyboard.insertText('이 공간의 개인 문서');
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="1"]') !== null,
  );
  await a.getByRole('button', { name: '공유', exact: true }).click();
  const pageSharing = a.getByRole('dialog', { name: '공유', exact: true });
  await pageSharing
    .getByRole('textbox', { name: '초대할 이메일', exact: true })
    .fill('member@example.test');
  await pageSharing.getByRole('combobox', { name: '초대 권한', exact: true }).selectOption('view');
  await pageSharing.getByRole('button', { name: '초대', exact: true }).click();
  const memberPermission = pageSharing.getByRole('combobox', {
    name: 'member@example.test의 권한',
    exact: true,
  });
  await memberPermission.waitFor();
  assert.equal(await memberPermission.inputValue(), 'view');
  await pageSharing.screenshot({
    path: join(root, '.playwright-mcp/page-sharing-permissions.png'),
  });
  await b.goto(`${origin}${privateDocument}`);
  await b.reload();
  await b.locator('.document-readonly').getByText('이 공간의 개인 문서', { exact: true }).waitFor();
  assert.equal(await b.locator('[contenteditable=true]').count(), 0);
  assert.equal(
    await b.locator('.sidebar').getByText('공유받은 페이지', { exact: true }).count(),
    1,
  );
  await memberPermission.selectOption('comment');
  await b.getByRole('button', { name: '댓글', exact: true }).click();
  const commentBox = b.locator('.thread-input-field');
  await commentBox.waitFor();
  await commentBox.fill('페이지 게스트의 댓글');
  await commentBox.press('Enter');
  await b.getByText('페이지 게스트의 댓글', { exact: true }).waitFor();
  assert.equal(await b.locator('[contenteditable=true]').count(), 0);
  await memberPermission.selectOption('edit');
  const guestEditor = b.locator('.quilt-editable').first();
  await guestEditor.waitFor();
  await guestEditor.click();
  await b.keyboard.press('End');
  await b.keyboard.insertText(' 게스트 편집');
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('게스트 편집'),
  );
  await memberPermission.selectOption('remove');
  await b.waitForURL(`${origin}/`);
  assert.equal(
    (await contexts[1].request.get(`${origin}/api/pages${privateDocument}`)).status(),
    403,
  );
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스', exact: true })
    .selectOption('workspace');
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스 권한', exact: true })
    .selectOption('view');
  await a.waitForFunction(
    () =>
      (
        document.querySelector('[aria-label="일반 액세스 권한"]') as unknown as {
          value: string;
        } | null
      )?.value === 'view',
  );
  assert.equal(
    await pageSharing.getByRole('combobox', { name: '일반 액세스 권한', exact: true }).inputValue(),
    'view',
  );
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스', exact: true })
    .selectOption('restricted');
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스', exact: true })
    .selectOption('link');
  await a.waitForFunction(() =>
    (
      document.querySelector('.document-share-label input') as unknown as { value: string } | null
    )?.value.includes('/l/'),
  );
  assert.equal(
    await pageSharing.getByRole('tab', { name: '공유', exact: true }).getAttribute('aria-selected'),
    'true',
  );
  assert.equal(
    await pageSharing.getByRole('combobox', { name: '일반 액세스', exact: true }).inputValue(),
    'link',
  );
  assert.equal(
    await pageSharing.getByRole('combobox', { name: '일반 액세스 권한', exact: true }).inputValue(),
    'view',
  );
  await pageSharing
    .getByText('링크가 있는 누구나 이 페이지를 볼 수 있습니다.', { exact: true })
    .waitFor();
  const accessLink = await pageSharing
    .getByRole('textbox', { name: '페이지 링크', exact: true })
    .inputValue();
  const linkMetadata = (await (
    await contexts[0].request.get(`${origin}/api/pages${privateDocument}`)
  ).json()) as { workspaceId: string };
  const publicationBefore = (await (
    await contexts[0].request.get(`${origin}/api/hosting/pages${privateDocument}/publication`)
  ).json()) as { publication: unknown };
  assert.equal(publicationBefore.publication, null);
  await pageSharing.screenshot({ path: join(root, '.playwright-mcp/link-access-sharing.png') });
  const linkContext = await browser.newContext({
      locale: 'ko-KR',
      viewport: { width: 1000, height: 800 },
    }),
    linkVisitor = await linkContext.newPage();
  linkVisitor.on('pageerror', (error) => errors.push(error.message));
  await linkVisitor.goto(accessLink);
  await linkVisitor
    .locator('.document-readonly')
    .getByText('이 공간의 개인 문서 게스트 편집', { exact: true })
    .waitFor();
  assert.equal(await linkVisitor.locator('[contenteditable=true]').count(), 0);
  await b.goto(accessLink);
  await b.locator('.document-readonly').waitFor();
  assert.equal(await b.locator('[contenteditable=true]').count(), 0);
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스 권한', exact: true })
    .selectOption('comment');
  await pageSharing
    .getByText('링크가 있는 누구나 이 페이지에 댓글을 달 수 있습니다.', { exact: true })
    .waitFor();
  await b.getByRole('button', { name: '댓글', exact: true }).click();
  await b.locator('.thread-input-field').waitFor();
  await b.locator('.thread-input-field').fill('링크 사용자의 댓글');
  await b.locator('.thread-input-field').press('Enter');
  await b.getByText('링크 사용자의 댓글', { exact: true }).waitFor();
  await linkVisitor.getByRole('button', { name: '댓글', exact: true }).click();
  await linkVisitor.locator('.thread-input-field').waitFor();
  await linkVisitor.locator('.thread-input-field').fill('로그인 없이 남긴 댓글');
  await linkVisitor.locator('.thread-input-field').press('Enter');
  await linkVisitor.getByText('로그인 없이 남긴 댓글', { exact: true }).waitFor();
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스 권한', exact: true })
    .selectOption('edit');
  await pageSharing
    .getByText('링크가 있는 누구나 이 페이지를 편집할 수 있습니다.', { exact: true })
    .waitFor();
  const linkEditor = b.locator('.quilt-editable').first();
  await linkEditor.waitFor();
  await linkEditor.click();
  await b.keyboard.press('End');
  await b.keyboard.insertText(' 링크 편집');
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('링크 편집'),
  );
  await linkVisitor.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('링크 편집'),
  );
  const anonymousEditor = linkVisitor.locator('.quilt-editable').first();
  await anonymousEditor.click();
  await linkVisitor.keyboard.press('End');
  await linkVisitor.keyboard.insertText(' 비로그인 편집');
  await a.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('비로그인 편집'),
  );
  await linkVisitor.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"]') !== null,
  );
  await linkVisitor.reload();
  await linkVisitor.waitForFunction(() =>
    document.querySelector('.quilt-editable')?.textContent?.includes('비로그인 편집'),
  );
  assert.equal(
    ((await (await linkContext.request.get(`${origin}/api/auth/me`)).json()) as { user: unknown })
      .user,
    null,
  );
  assert.equal((await linkContext.request.get(`${origin}/api/pages`)).status(), 401);
  await linkVisitor.screenshot({
    path: join(root, '.playwright-mcp/anonymous-link-editing.png'),
    fullPage: true,
  });
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스 권한', exact: true })
    .selectOption('view');
  await linkVisitor.locator('.document-readonly').waitFor();
  assert.equal(await linkVisitor.locator('[contenteditable=true]').count(), 0);
  assert.equal(
    (
      await contexts[1].request.get(`${origin}/api/workspaces/${linkMetadata.workspaceId}`)
    ).status(),
    403,
  );
  await linkVisitor.screenshot({
    path: join(root, '.playwright-mcp/link-access-visitor.png'),
    fullPage: true,
  });
  await pageSharing
    .getByRole('combobox', { name: '일반 액세스', exact: true })
    .selectOption('restricted');
  await linkVisitor
    .getByText('이 링크로 접근할 수 없거나 공유가 중단된 페이지입니다.', { exact: true })
    .waitFor();
  await b
    .getByText('이 링크로 접근할 수 없거나 공유가 중단된 페이지입니다.', { exact: true })
    .waitFor();
  await linkContext.close();
  await b.goto(origin);
  await b.locator('.home-welcome').waitFor();
  await a.keyboard.press('Escape');
  console.log(
    'Verified: page guest invitation, view/comment/edit levels, live permission changes, revocation and general access controls',
  );
  console.log(
    'Verified: link permissions allow anonymous comments/edits, persist after reload, downgrade to read-only and revoke access without creating an account',
  );

  const requestOrdinaryDoc = async <T>(path: string, method = 'GET', data?: unknown): Promise<T> => {
    const response = await contexts[0].request.fetch(`${origin}${path}`, {
      method,
      headers: { 'X-Workspace-Id': sharedWorkspace.id },
      ...(data === undefined ? {} : { data }),
    });
    assert.equal(response.ok(), true, `${method} ${path}: ${await response.text()}`);
    return (await response.json()) as T;
  };

  const restoreDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '파일 히스토리 복원 검증', type: 'doc', scope: 'personal',
  });
  const restoreUrl = `${origin}/${restoreDoc.id}`;
  const restoreDocApi = `/api/pages/${restoreDoc.id}`;
  const restoreHistoryApi = `/api/history/${restoreDoc.id}`;
  const archivedHeading = '이전 버전의 제목';
  const archivedParagraph = '복원할 이전 마크다운 본문입니다.';
  const archivedDocument = `# ${archivedHeading}\n\n${archivedParagraph}`;
  const beforeRestoreText = '이 버전이 복원 직전 문서입니다.';
  await requestOrdinaryDoc(`${restoreDocApi}/content`, 'PUT', { content: archivedDocument });
  await requestOrdinaryDoc(`${restoreDocApi}/content`, 'PUT', { content: JSON.stringify([{
    id: 'history-latest', type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text: beforeRestoreText, styles: {} }],
  }]) });
  await requestOrdinaryDoc(`${restoreDocApi}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
  type RestoreHistory = { contentUpdatedAt: number; versions: Array<{ filename: string; date: string }> };
  const readRestoreHistory = () => requestOrdinaryDoc<RestoreHistory>(restoreHistoryApi);
  const [legacyVersion] = (await readRestoreHistory()).versions;
  assert.ok(legacyVersion);
  const restoreVersionContent = (filename: string) =>
    requestOrdinaryDoc<{ content: string }>(`${restoreHistoryApi}/version/${encodeURIComponent(filename)}`);
  assert.equal((await restoreVersionContent(legacyVersion.filename)).content, archivedDocument);

  const restoreAuthor = await contexts[0].newPage(), restorePeer = await contexts[1].newPage();
  for (const current of [restoreAuthor, restorePeer]) {
    current.setDefaultTimeout(15000);
    current.on('pageerror', (error) => errors.push(error.message));
    await current.goto(restoreUrl);
    await current.locator('.quilt-editable').first().waitFor();
    await current.locator('.document-page').getByText(beforeRestoreText, { exact: true }).waitFor();
  }
  const peerEdit = ' 협업 브라우저에서 마지막으로 작성했습니다.';
  const firstPeerRevision = beforeRestoreText + peerEdit;
  const peerSurface = restorePeer.locator('.quilt-editable').first();
  const appendPeerText = async (text: string, expected: string) => {
    await restorePeer.bringToFront();
    await peerSurface.click();
    await peerSurface.evaluate((surface) => {
      const end = document.createRange();
      end.selectNodeContents(surface);
      end.collapse(false);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(end);
    });
    await restorePeer.keyboard.insertText(text);
    await restorePeer.locator('.document-presence[data-state="saved"][data-count="2"]').waitFor();
    await restoreAuthor.locator('.document-page').getByText(expected, { exact: true }).waitFor();
    // A peer can render the Yjs update before the history revision is committed.
    await restoreAuthor.waitForFunction(async ({ path, workspaceId, text }) => {
      const response = await fetch(path, { headers: { 'X-Workspace-Id': workspaceId } });
      return response.ok && (await response.json() as { content: string }).content.includes(text);
    }, { path: restoreDocApi, workspaceId: sharedWorkspace.id, text: expected }, { polling: 100 });
  };
  await appendPeerText(peerEdit, firstPeerRevision);

  await restoreAuthor.bringToFront();
  const restoreHistoryTrigger = restoreAuthor.getByRole('button', { name: '파일 히스토리', exact: true });
  const restoreDialog = restoreAuthor.getByRole('dialog', { name: '파일 히스토리', exact: true });
  const restorePreview = restoreDialog.getByRole('article');
  await restoreHistoryTrigger.click();
  await restoreDialog.locator('[data-history-show-changes]').uncheck();
  await restorePreview.getByText(firstPeerRevision, { exact: true }).waitFor();
  const savedVersion = (date: string) => restoreDialog.getByRole('navigation', { name: '저장된 버전' })
    .getByRole('button').filter({ has: restoreAuthor.locator(`time[datetime="${date}"]`) });
  await savedVersion(legacyVersion.date).click();
  await restorePreview.getByRole('heading', { name: archivedHeading, exact: true }).waitFor();
  await restorePreview.getByText(archivedParagraph, { exact: true }).waitFor();
  const beforeUiRestore = await readRestoreHistory();
  const restoreButton = restoreDialog.locator('[data-history-restore]');
  const confirmRestore = restoreDialog.locator('[data-history-restore-confirm]');
  await restoreButton.click();
  await confirmRestore.waitFor();
  await restoreDialog.screenshot({ path: join(root, '.playwright-mcp/document-history-restore-confirmation.png') });
  await restoreDialog.locator('[data-history-restore-cancel]').click();
  await confirmRestore.waitFor({ state: 'hidden' });
  await restoreAuthor.waitForFunction(() => document.activeElement?.hasAttribute('data-history-restore'));
  assert.equal((await readRestoreHistory()).contentUpdatedAt, beforeUiRestore.contentUpdatedAt);
  await restorePeer.locator('.document-page').getByText(firstPeerRevision, { exact: true }).waitFor();

  const restoreRequestPath = `${origin}${restoreHistoryApi}/version/${encodeURIComponent(legacyVersion.filename)}/restore`;
  const waitForRestoreRequest = () => restoreAuthor.waitForResponse((entry) =>
    entry.request().method() === 'POST' && entry.url() === restoreRequestPath);
  await restoreButton.click();
  await confirmRestore.waitFor();
  const waitForRefreshedHistory = () => restoreAuthor.waitForResponse(async (entry) =>
    entry.ok() && entry.request().method() === 'GET' && entry.url() === `${origin}${restoreHistoryApi}` &&
    (await entry.json() as RestoreHistory).contentUpdatedAt > beforeUiRestore.contentUpdatedAt);
  const competingEdit = ' 복원 확인 중에도 이어서 저장했습니다.';
  const retainedText = firstPeerRevision + competingEdit;
  await appendPeerText(competingEdit, retainedText);
  await restoreAuthor.bringToFront();
  const [staleRestore, refreshedHistory] = await Promise.all([
    waitForRestoreRequest(), waitForRefreshedHistory(), confirmRestore.click(),
  ]);
  assert.equal(staleRestore.status(), 409);
  assert.deepEqual(staleRestore.request().postDataJSON(), { contentUpdatedAt: beforeUiRestore.contentUpdatedAt });
  await confirmRestore.waitFor({ state: 'hidden' });
  await restoreDialog.getByRole('alert').filter({ hasText: '버전을 검토하는 동안 페이지가 변경되었습니다.' }).waitFor();
  await restorePeer.locator('.document-page').getByText(retainedText, { exact: true }).waitFor();
  const beforeFreshRestore = await refreshedHistory.json() as RestoreHistory;
  await restoreDialog.getByRole('navigation', { name: '저장된 버전' }).getByRole('button').first().click();
  await restorePreview.getByText(retainedText, { exact: true }).waitFor();
  await savedVersion(legacyVersion.date).click();
  await restoreButton.click();
  const [restoration] = await Promise.all([
    waitForRestoreRequest(),
    confirmRestore.click(),
  ]);
  assert.equal(restoration.ok(), true, await restoration.text());
  assert.deepEqual(restoration.request().postDataJSON(), { contentUpdatedAt: beforeFreshRestore.contentUpdatedAt });
  const restored = await restoration.json() as { restored: boolean; updatedAt: number };
  assert.equal(restored.restored, true);
  for (const current of [restoreAuthor, restorePeer]) {
    await current.locator('.document-page').getByText(archivedHeading, { exact: true }).waitFor();
    await current.locator('.document-page').getByText(archivedParagraph, { exact: true }).waitFor();
    assert.equal(current.url(), restoreUrl);
  }
  const afterUiRestore = await readRestoreHistory();
  assert.equal(afterUiRestore.contentUpdatedAt, restored.updatedAt);
  const retainedVersion = afterUiRestore.versions.find(({ filename }) =>
    !beforeFreshRestore.versions.some((version) => version.filename === filename));
  assert.ok(retainedVersion);
  assert.ok((await restoreVersionContent(retainedVersion.filename)).content.includes(retainedText));
  await restoreDialog.getByRole('status').filter({ hasText: '버전을 복원했습니다.' }).waitFor();
  await savedVersion(retainedVersion.date).click();
  await restorePreview.getByText(retainedText, { exact: true }).waitFor();
  await restoreDialog.screenshot({ path: join(root, '.playwright-mcp/document-history-restore-prior-version.png') });
  await restoreAuthor.keyboard.press('Escape');
  await restoreDialog.waitFor({ state: 'hidden' });
  await restorePeer.reload();
  await restorePeer.locator('.document-page').getByText(archivedParagraph, { exact: true }).waitFor();
  await requestOrdinaryDoc(`${restoreDocApi}/sharing/people/member`, 'PUT', { permission: 'view' });
  await restorePeer.locator('.document-readonly').getByText(archivedParagraph, { exact: true }).waitFor();
  assert.equal(await restorePeer.getByRole('button', { name: '파일 히스토리', exact: true }).count(), 0);
  await Promise.all([restoreAuthor.close(), restorePeer.close()]);
  console.log('Verified: history restore rejects a concurrent edit, applies a real Markdown snapshot to both open editors on retry, and keeps the immediate prior revision');

  const historyChangesDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '파일 히스토리 변경 내용 검증', type: 'doc', scope: 'personal',
  });
  const changesApi = `/api/history/${historyChangesDoc.id}`;
  type HistoryTestBlock = {
    id: string;
    type: 'paragraph' | 'numberedListItem';
    props: Record<string, never>;
    children: HistoryTestBlock[];
    content: Array<{ type: 'text'; text: string; styles: Record<string, never> }>;
  };
  const historyBlock = (id: string, text: string, children: HistoryTestBlock[] = []): HistoryTestBlock => ({
    id, type: 'paragraph', props: {}, children, content: [{ type: 'text', text, styles: {} }],
  });
  const removedHistoryBlock = '이전 버전에서 사라진 항목';
  const addedHistoryBlock = '중간 버전에 새로 추가한 블록';
  const addedNestedBlock = '중간 버전에서 추가된 하위 항목';
  const movedHistoryBlock = '내용이 그대로인 이동 블록';
  const newerHistoryBlock = '다음 저장 버전에만 있는 변경 항목';
  const liveHistoryBlock = '현재 문서에만 있는 본문';
  const unchangedHistoryBlock = historyBlock('history-stable', '비교해도 변경되지 않는 항목');
  const movedHistoryItem = historyBlock('history-move', movedHistoryBlock);
  const removedNumberedBlock: HistoryTestBlock = {
    ...historyBlock('history-numbered-remove', '삭제된 번호 항목'), type: 'numberedListItem',
  };
  const retainedNumberedBlock: HistoryTestBlock = {
    ...historyBlock('history-numbered-keep', '번호가 다시 매겨지는 항목'), type: 'numberedListItem',
  };
  const middleRevision = (color: string, review: string) => [
    historyBlock('history-intro', `배포 색상 ${color} 안내`), movedHistoryItem, unchangedHistoryBlock,
    historyBlock('history-parent', '하위 변경의 부모 블록', [
      historyBlock('history-nested-edit', `하위 검토 상태 ${review} 표시`),
      historyBlock('history-nested-add', addedNestedBlock),
    ]),
    historyBlock('history-added', addedHistoryBlock), retainedNumberedBlock,
  ];
  const oldestHistoryContent = JSON.stringify([
    historyBlock('history-intro', '배포 색상 blue 안내'), unchangedHistoryBlock,
    historyBlock('history-removed', removedHistoryBlock),
    historyBlock('history-parent', '하위 변경의 부모 블록', [historyBlock('history-nested-edit', '하위 검토 상태 draft 표시')]),
    movedHistoryItem, removedNumberedBlock, retainedNumberedBlock,
  ]);
  const middleHistoryContent = JSON.stringify(middleRevision('pink', 'sync'));
  const newerHistoryContent = JSON.stringify([...middleRevision('gold', 'approved'), historyBlock('history-next', newerHistoryBlock)]);
  const liveHistoryContent = JSON.stringify([
    ...middleRevision('cyan', 'approved'), historyBlock('history-next', newerHistoryBlock), historyBlock('history-live', liveHistoryBlock),
  ]);
  for (const content of [oldestHistoryContent, middleHistoryContent, newerHistoryContent, liveHistoryContent])
    await requestOrdinaryDoc(`/api/pages/${historyChangesDoc.id}/content`, 'PUT', { content });
  const originalChangesHistory = await requestOrdinaryDoc<RestoreHistory>(changesApi);
  const changeVersions = await Promise.all(originalChangesHistory.versions.map(async (version) => ({
    ...version,
    content: (await requestOrdinaryDoc<{ content: string }>(`${changesApi}/version/${encodeURIComponent(version.filename)}`)).content,
  })));
  const [newerChangesVersion, middleChangesVersion, oldestChangesVersion] = changeVersions;
  assert.equal(newerChangesVersion.content, newerHistoryContent);
  assert.equal(middleChangesVersion.content, middleHistoryContent);
  assert.equal(oldestChangesVersion.content, oldestHistoryContent);

  const changesPage = await contexts[0].newPage();
  changesPage.setDefaultTimeout(15000);
  changesPage.on('pageerror', (error) => errors.push(error.message));
  await changesPage.goto(`${origin}/${historyChangesDoc.id}`);
  await changesPage.locator('.document-page').getByText(liveHistoryBlock, { exact: true }).waitFor();
  await changesPage.getByRole('button', { name: '파일 히스토리', exact: true }).click();
  const changesDialog = changesPage.getByRole('dialog', { name: '파일 히스토리', exact: true });
  const changesPreview = changesDialog.getByRole('article');
  const showChanges = changesDialog.locator('[data-history-show-changes]');
  const markedChange = (kind: 'added' | 'removed' | 'edited' | 'moved', text: string) =>
    changesPreview.locator(`[data-history-change="${kind}"]`).filter({ hasText: text });
  const inlineChange = (element: 'ins' | 'del', text: string) =>
    changesPreview.locator(`${element}[data-history-inline]`).filter({ hasText: text });
  const selectChangesVersion = (version: { date: string }) =>
    changesDialog.getByRole('navigation', { name: '저장된 버전' }).getByRole('button')
      .filter({ has: changesPage.locator(`time[datetime="${version.date}"]`) }).click();
  await markedChange('added', liveHistoryBlock).waitFor();
  await inlineChange('del', 'gold').waitFor();
  await inlineChange('ins', 'cyan').waitFor();
  assert.equal(await inlineChange('del', 'pink').count(), 0);
  const historyDateLabels = await changesDialog.getByRole('navigation', { name: '저장된 버전' }).locator('time').allTextContents();
  assert.equal(historyDateLabels.length, changeVersions.length);
  assert.equal(new Set(historyDateLabels).size, historyDateLabels.length);
  await selectChangesVersion(middleChangesVersion);
  await inlineChange('ins', 'pink').waitFor();
  await inlineChange('del', 'blue').waitFor();
  await markedChange('edited', '배포 색상').waitFor();
  await markedChange('removed', removedHistoryBlock).waitFor();
  await markedChange('added', addedHistoryBlock).waitFor();
  await inlineChange('ins', 'sync').waitFor();
  await inlineChange('del', 'draft').waitFor();
  await markedChange('added', addedNestedBlock).and(
    changesPreview.locator('[data-block-id="history-parent"] [data-block-id="history-nested-add"]'),
  ).waitFor();
  await markedChange('moved', movedHistoryBlock).waitFor();
  const removedOrdinal = changesPreview.locator('[data-block-id="history-numbered-remove"][data-history-change="removed"] .published-list-item > span');
  const keptOrdinal = changesPreview.locator('[data-block-id="history-numbered-keep"] .published-list-item > span');
  assert.equal(await removedOrdinal.innerText(), '1.');
  assert.equal(await keptOrdinal.innerText(), '1.');
  assert.equal(await showChanges.isChecked(), true);
  assert.equal(await changesPreview.locator('[data-block-id="history-stable"][data-history-change]').count(), 0);
  assert.equal(await changesPreview.getByText(newerHistoryBlock, { exact: true }).count(), 0);
  assert.equal(await changesPreview.locator('[contenteditable]').count(), 0);
  await changesDialog.screenshot({ path: join(root, '.playwright-mcp/document-history-change-highlights.png') });
  const nextHighlight = changesPreview.getByRole('button', { name: '다음 변경 사항', exact: true });
  const previousHighlight = changesPreview.getByRole('button', { name: '이전 변경 사항', exact: true });
  const currentHighlight = changesPreview.locator('[data-history-change][aria-current="true"]');
  assert.equal(await previousHighlight.isEnabled(), false);
  await nextHighlight.click();
  const firstHighlightId = await currentHighlight.getAttribute('data-block-id');
  assert.ok(firstHighlightId);
  const firstHighlight = currentHighlight.and(changesPreview.locator(`[data-block-id="${firstHighlightId}"]`));
  await nextHighlight.click();
  await firstHighlight.waitFor({ state: 'hidden' });
  await currentHighlight.waitFor();
  await previousHighlight.click();
  await firstHighlight.waitFor();

  await showChanges.uncheck();
  await changesPreview.getByText('배포 색상 pink 안내', { exact: true }).waitFor();
  assert.equal(await changesPreview.locator('[data-history-change], [data-history-inline]').count(), 0);
  assert.equal(await changesPreview.getByText(removedHistoryBlock, { exact: true }).count(), 0);
  await showChanges.check();
  await inlineChange('del', 'blue').waitFor();
  await changesDialog.locator('[data-history-restore]').click();
  await changesDialog.locator('[data-history-restore-confirm]').waitFor();
  assert.equal(await changesDialog.locator('.document-history-preview :is([data-history-change], [data-history-inline])').count(), 0);
  await changesDialog.locator('[data-history-restore-cancel]').click();
  await inlineChange('ins', 'pink').waitFor();
  await selectChangesVersion(newerChangesVersion);
  await inlineChange('del', 'pink').waitFor();
  await inlineChange('ins', 'gold').waitFor();
  await markedChange('added', newerHistoryBlock).waitFor();
  assert.equal(await inlineChange('del', 'blue').count(), 0);
  assert.equal(await markedChange('added', addedHistoryBlock).count(), 0);
  await selectChangesVersion(oldestChangesVersion);
  await changesPreview.getByText('배포 색상 blue 안내', { exact: true }).waitFor();
  assert.equal(await changesPreview.locator('[data-history-change], [data-history-inline]').count(), 0);
  await changesPage.keyboard.press('Escape');
  await changesDialog.waitFor({ state: 'hidden' });
  await changesPage.locator('.document-page').getByText(liveHistoryBlock, { exact: true }).waitFor();
  assert.deepEqual(await requestOrdinaryDoc(changesApi), originalChangesHistory);
  await changesPage.close();
  console.log('Verified: history highlights exact inline and nested changes, added, removed, and moved blocks against the previous saved version');

  const ordinaryTitle = '독립 문서 텍스트 댓글';
  const ordinaryDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', { title: ordinaryTitle, type: 'doc', scope: 'personal' });
  assert.equal(ordinaryDoc.type, 'doc');
  assert.equal(ordinaryDoc.parentId, null);
  const ordinaryDocPath = `/api/pages/${ordinaryDoc.id}`;
  const ordinaryCommentsPath = `/api/comments/${ordinaryDoc.id}`;
  const ordinaryUrl = `${origin}/${ordinaryDoc.id}`;
  const ordinaryLink = `${origin}/l/${ordinaryDoc.id}`;
  const ordinaryTextBlockId = 'ordinary-comment-range';
  const farCommentBlockId = 'ordinary-comment-jump-range';
  const blockCommentJumpId = 'ordinary-comment-jump-block';
  const ordinaryQuotes = {
    toolbar: '작성자 선택 범위', keyboard: '단축키 선택 범위', member: '멤버 선택 범위',
    signedLink: '로그인 링크 범위', anonymous: '익명 링크 범위',
  };
  const ordinaryBody = `문서 본문. ${Object.values(ordinaryQuotes).join(', ')}.`;
  const farCommentQuote = '아래쪽 문단의 인용 구절';
  const farCommentBody = `다음은 ${farCommentQuote}을 테스트합니다.`;
  const ordinaryContent = JSON.stringify([
    { id: ordinaryTextBlockId, text: ordinaryBody },
    ...Array.from({ length: 36 }, (_, index) => ({ id: `ordinary-spacer-${index}`, text: `문서 중간 내용 ${index + 1}` })),
    { id: farCommentBlockId, text: farCommentBody },
    { id: blockCommentJumpId, text: '블록 전체에 대한 별도의 위치입니다.' },
    ...Array.from({ length: 16 }, (_, index) => ({ id: `ordinary-trailing-${index}`, text: `문서 끝 내용 ${index + 1}` })),
  ].map(({ id, text }) => ({
    id, type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text, styles: {} }],
  })));
  await requestOrdinaryDoc(`${ordinaryDocPath}/content`, 'PUT', { content: ordinaryContent });
  const setOrdinaryMemberPermission = (permission: 'comment' | 'view') => requestOrdinaryDoc(
    `${ordinaryDocPath}/sharing/people`, 'POST', { email: 'member@example.test', permission },
  );
  const setOrdinaryLink = (access: 'link' | 'restricted', permission: 'comment' | 'view') =>
    requestOrdinaryDoc(`${ordinaryDocPath}/sharing`, 'PUT', { access, permission });
  const ordinaryAuthorPage = await contexts[0].newPage();
  const ordinaryMemberPage = await contexts[1].newPage();
  const ordinarySignedLinkPage = await contexts[3].newPage();
  const ordinaryGuestContext = await browser.newContext({ locale: 'ko-KR' });
  const ordinaryGuestPage = await ordinaryGuestContext.newPage();
  for (const current of [ordinaryAuthorPage, ordinaryMemberPage, ordinarySignedLinkPage, ordinaryGuestPage]) {
    current.setDefaultTimeout(15000);
    current.on('pageerror', (error) => errors.push(error.message));
  }
  const ordinaryTextAction = (current: BrowserPage) => current.locator('[data-row-text-comment-action]');
  const ordinarySheet = (current: BrowserPage) => current.locator('[data-row-comment-sheet]');
  const ordinaryBodySurface = (current: BrowserPage, blockId = ordinaryTextBlockId) => current
    .locator(`[data-block-id="${blockId}"] :is(.quilt-editable,[data-row-comment-text-surface])`);
  const ordinaryShortcut = process.platform === 'darwin' ? 'Meta+Shift+M' : 'Control+Shift+M';
  const selectOrdinaryQuote = async (current: BrowserPage, quote: string, blockId = ordinaryTextBlockId) => {
    const surface = ordinaryBodySurface(current, blockId);
    await surface.scrollIntoViewIfNeeded();
    const [from, to] = await surface.evaluate(async (editable, selected) => {
      const animations = editable.closest('.main')?.getAnimations() ?? [];
      await Promise.allSettled(animations.map((animation) => animation.finished));
      await document.fonts.ready;
      const node = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT).nextNode();
      const index = node?.textContent?.indexOf(selected) ?? -1;
      if (!node || index < 0) throw new Error('Comment fixture quote missing');
      // Aim inside the outer quarters of the two glyphs. A collapsed caret
      // on the exact boundary can round into adjacent punctuation in Chromium.
      return [index, index + selected.length - 1].map((offset, end) => {
        const glyph = document.createRange();
        glyph.setStart(node, offset);
        glyph.setEnd(node, offset + 1);
        const { x, y, width, height } = glyph.getBoundingClientRect();
        return { x: x + width * (end ? 0.8 : 0.2), y: y + height / 2 };
      });
    }, quote);
    await current.mouse.move(from.x, from.y);
    await current.mouse.down();
    await current.mouse.move(to.x, to.y, { steps: 14 });
    await current.mouse.up();
    assert.equal(await current.evaluate(() => window.getSelection()?.toString()), quote);
  };
  const openOrdinaryCommentPanel = async (current: BrowserPage) => {
    await current.getByRole('button', { name: '댓글', exact: true }).click();
    const sidebar = current.locator('.thread-sidebar.open');
    await sidebar.waitFor();
    assert.equal(await ordinarySheet(current).count(), 0);
    return sidebar;
  };
  const postOrdinaryComment = async (
    current: BrowserPage,
    panel: Locator,
    text: string,
    quote?: string,
    blockId = quote ? ordinaryTextBlockId : undefined,
    sourceText = ordinaryBody,
  ) => {
    await panel.locator('textarea.thread-input-field').fill(text);
    const [saved] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${ordinaryCommentsPath}` && entry.request().method() === 'POST'),
      panel.locator('button.thread-input-send').click(),
    ]);
    assert.equal(saved.ok(), true, await saved.text());
    const { comment } = (await saved.json()) as { comment: Comment };
    assert.equal(comment.pageId, ordinaryDoc.id);
    assert.equal(comment.parentId, null);
    assert.equal(comment.text, text);
    assert.equal(comment.blockId, blockId);
    if (quote) {
      const anchor = comment.textAnchor?.ranges;
      const start = sourceText.indexOf(quote);
      assert.deepEqual(anchor?.map(({ blockId: anchoredBlock, start: from, end, quote: savedQuote }) =>
        ({ blockId: anchoredBlock, start: from, end, quote: savedQuote })),
      [{ blockId, start, end: start + quote.length, quote }]);
      const sent = saved.request().postDataJSON() as { textAnchor: Comment['textAnchor'] };
      assert.deepEqual(comment.textAnchor, sent.textAnchor);
    } else {
      assert.equal(comment.textAnchor, undefined);
    }
    await panel.getByText(text, { exact: true }).waitFor();
    await panel.locator('.thread-sidebar-close').click();
    await panel.waitFor({ state: 'hidden' });
    return comment;
  };

  await ordinaryAuthorPage.goto(ordinaryUrl);
  await ordinaryBodySurface(ordinaryAuthorPage).waitFor();
  const ordinaryPageThread = '독립 문서 전체 댓글입니다.';
  const ordinaryToolbarThread = '도구 모음에서 만든 문장 댓글입니다.';
  const ordinaryKeyboardThread = '단축키에서 만든 문장 댓글입니다.';
  const ordinaryRootComment = await postOrdinaryComment(
    ordinaryAuthorPage, await openOrdinaryCommentPanel(ordinaryAuthorPage), ordinaryPageThread,
  );
  await selectOrdinaryQuote(ordinaryAuthorPage, ordinaryQuotes.toolbar);
  await ordinaryTextAction(ordinaryAuthorPage).click();
  const ordinaryToolbarComment = await postOrdinaryComment(
    ordinaryAuthorPage, ordinarySheet(ordinaryAuthorPage), ordinaryToolbarThread, ordinaryQuotes.toolbar,
  );
  assert.ok(ordinaryToolbarComment.textAnchor?.ranges[0]?.relativeStart);
  assert.ok(ordinaryToolbarComment.textAnchor?.ranges[0]?.relativeEnd);
  await selectOrdinaryQuote(ordinaryAuthorPage, ordinaryQuotes.keyboard);
  await ordinaryAuthorPage.keyboard.press(ordinaryShortcut);
  const ordinaryKeyComment = await postOrdinaryComment(
    ordinaryAuthorPage, ordinarySheet(ordinaryAuthorPage), ordinaryKeyboardThread, ordinaryQuotes.keyboard,
  );
  assert.ok(ordinaryKeyComment.textAnchor?.ranges[0]?.relativeStart);
  assert.ok(ordinaryKeyComment.textAnchor?.ranges[0]?.relativeEnd);

  await setOrdinaryMemberPermission('comment');
  await ordinaryMemberPage.goto(ordinaryUrl);
  await ordinaryMemberPage.locator('.document-readonly').waitFor();
  const ordinaryMemberThread = '댓글 권한으로 선택해서 남긴 의견입니다.';
  await selectOrdinaryQuote(ordinaryMemberPage, ordinaryQuotes.member);
  await ordinaryTextAction(ordinaryMemberPage).click();
  const ordinaryMemberComment = await postOrdinaryComment(
    ordinaryMemberPage, ordinarySheet(ordinaryMemberPage), ordinaryMemberThread, ordinaryQuotes.member,
  );
  assert.equal(ordinaryMemberComment.authorId, 'member');
  assert.equal(await ordinaryMemberPage.locator('[contenteditable="true"]').count(), 0);
  const ordinaryMemberReplyText = '상단 페이지 댓글에 남긴 멤버의 답글입니다.';
  const ordinaryMemberReply = await contexts[1].request.post(`${origin}${ordinaryCommentsPath}`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id },
    data: { text: ordinaryMemberReplyText, parentId: ordinaryRootComment.id },
  });
  assert.equal(ordinaryMemberReply.ok(), true, await ordinaryMemberReply.text());
  const { comment: memberReply } = (await ordinaryMemberReply.json()) as { comment: Comment };
  assert.equal(memberReply.parentId, ordinaryRootComment.id);
  assert.equal(memberReply.authorId, ordinaryMemberComment.authorId);
  await setOrdinaryMemberPermission('view');
  await ordinaryMemberPage.reload();
  await ordinaryMemberPage.locator('.document-readonly').waitFor();
  await selectOrdinaryQuote(ordinaryMemberPage, ordinaryQuotes.member);
  await ordinaryMemberPage.keyboard.press(ordinaryShortcut);
  assert.equal(await ordinaryTextAction(ordinaryMemberPage).count(), 0);
  assert.equal(await ordinarySheet(ordinaryMemberPage).count(), 0);
  assert.equal((await contexts[1].request.post(`${origin}${ordinaryCommentsPath}`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id },
    data: { text: '일반 문서 보기 권한으로 차단된 의견', blockId: ordinaryTextBlockId, textAnchor: ordinaryMemberComment.textAnchor },
  })).status(), 403);
  await ordinaryMemberPage.close();

  await setOrdinaryLink('link', 'comment');
  await ordinarySignedLinkPage.goto(ordinaryLink);
  await ordinarySignedLinkPage.locator('.document-readonly').waitFor();
  await ordinarySignedLinkPage.locator('.link-page-header .document-presence[data-state="saved"]').waitFor();
  const ordinarySignedLinkThread = '로그인 계정이 공유 링크에서 남긴 범위 댓글입니다.';
  await selectOrdinaryQuote(ordinarySignedLinkPage, ordinaryQuotes.signedLink);
  await ordinarySignedLinkPage.keyboard.press(ordinaryShortcut);
  const ordinarySignedLinkComment = await postOrdinaryComment(
    ordinarySignedLinkPage, ordinarySheet(ordinarySignedLinkPage), ordinarySignedLinkThread, ordinaryQuotes.signedLink,
  );
  assert.equal(ordinarySignedLinkComment.authorId, 'newbie');
  assert.equal(await ordinarySignedLinkPage.locator('[contenteditable="true"]').count(), 0);

  await ordinaryGuestPage.goto(ordinaryLink);
  await ordinaryGuestPage.locator('.document-readonly').waitFor();
  await ordinaryGuestPage.locator('.link-page-header .document-presence[data-state="saved"]').waitFor();
  const ordinaryAnonymousThread = '익명 방문자가 공유 링크에서 남긴 범위 댓글입니다.';
  await selectOrdinaryQuote(ordinaryGuestPage, ordinaryQuotes.anonymous);
  await ordinaryTextAction(ordinaryGuestPage).click();
  const ordinaryGuestComment = await postOrdinaryComment(
    ordinaryGuestPage, ordinarySheet(ordinaryGuestPage), ordinaryAnonymousThread, ordinaryQuotes.anonymous,
  );
  const ordinaryVisitor = (await (await ordinaryGuestContext.request.get(`${origin}/api/link-pages/${ordinaryDoc.id}`)).json()) as {
    visitor: { id: string };
  };
  assert.equal(ordinaryGuestComment.authorId, ordinaryVisitor.visitor.id);
  assert.equal(((await (await ordinaryGuestContext.request.get(`${origin}/api/auth/me`)).json()) as { user: unknown }).user, null);
  assert.equal((await ordinaryGuestContext.request.get(`${origin}/api/pages`)).status(), 401);
  const ordinaryHeaderThreads = [
    ordinaryPageThread, ordinaryToolbarThread, ordinaryKeyboardThread,
    ordinaryMemberThread, ordinarySignedLinkThread, ordinaryAnonymousThread,
  ];
  await ordinaryAuthorPage.bringToFront();
  const ownerHeaderComments = await openOrdinaryCommentPanel(ordinaryAuthorPage);
  for (const text of ordinaryHeaderThreads) await ownerHeaderComments.getByText(text, { exact: true }).waitFor();
  await ownerHeaderComments.evaluate(async (panel) => {
    const main = document.querySelector('.main');
    await Promise.allSettled([...panel.getAnimations(), ...(main?.getAnimations() ?? [])].map((animation) => animation.finished));
  });
  await ordinaryAuthorPage.waitForFunction(() => {
    const panel = document.querySelector('.thread-sidebar.open')?.getBoundingClientRect();
    return !!panel && Math.abs(panel.right - window.innerWidth) < 2 && panel.left < window.innerWidth - 200;
  });
  await ordinaryAuthorPage.locator(`[data-block-id="${ordinaryTextBlockId}"][data-row-text-comment-count="5"]`).waitFor();
  await ordinaryAuthorPage.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-text-comments.png'), fullPage: true });
  await ownerHeaderComments.locator('.thread-sidebar-close').click();

  const farCommentText = '하단 문단의 특정 구절로 이동합니다.';
  const blockOnlyCommentText = '선택한 텍스트 없이 블록에 달은 댓글입니다.';
  await selectOrdinaryQuote(ordinaryAuthorPage, farCommentQuote, farCommentBlockId);
  await ordinaryTextAction(ordinaryAuthorPage).click();
  const farComment = await postOrdinaryComment(
    ordinaryAuthorPage, ordinarySheet(ordinaryAuthorPage), farCommentText, farCommentQuote, farCommentBlockId, farCommentBody,
  );
  assert.ok(farComment.textAnchor?.ranges[0]?.relativeStart);
  assert.ok(farComment.textAnchor?.ranges[0]?.relativeEnd);
  const ordinaryFarBlock = ordinaryAuthorPage.locator(`[data-block-id="${farCommentBlockId}"]`);
  const blockOnlyMarker = ordinaryAuthorPage.locator(`[data-row-block-comments="${blockCommentJumpId}"] [data-row-block-comment]`);
  await blockOnlyMarker.scrollIntoViewIfNeeded();
  await blockOnlyMarker.click();
  const blockOnlyComment = await postOrdinaryComment(
    ordinaryAuthorPage, ordinarySheet(ordinaryAuthorPage), blockOnlyCommentText, undefined, blockCommentJumpId,
  );
  const farSurface = ordinaryBodySurface(ordinaryAuthorPage, farCommentBlockId);
  await farSurface.focus();
  await farSurface.evaluate((surface) => {
    const firstText = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT).nextNode();
    if (!firstText) throw new Error('Missing far paragraph text');
    const selection = window.getSelection();
    selection?.setBaseAndExtent(firstText, 0, firstText, 0);
  });
  const farPrefix = `앞에 새로 쓴 ${farCommentQuote}. `;
  await ordinaryAuthorPage.keyboard.insertText(farPrefix);
  await ordinaryFarBlock.getByText(farPrefix + farCommentBody, { exact: true }).waitFor();
  await ordinaryAuthorPage.locator('.document-presence[data-state="saved"]').waitFor();
  const movedAnchorStart = farPrefix.length + farCommentBody.indexOf(farCommentQuote);
  const waitForFarCommentRange = (current: BrowserPage, name: string, start: number) =>
    current.waitForFunction(({ id, name: key, quote, start: expected }) => {
      const highlights = CSS.highlights.get(key);
      return !!highlights && [...highlights].some((range) => {
        const startNode = range.startContainer;
        const element = startNode instanceof Element ? startNode : startNode.parentElement;
        const block = element?.closest(`[data-block-id="${CSS.escape(id)}"]`);
        const surface = block?.querySelector('.quilt-editable,[data-row-comment-text-surface]');
        if (!surface?.contains(startNode) || range.toString() !== quote) return false;
        const before = document.createRange();
        before.selectNodeContents(surface);
        before.setEnd(startNode, range.startOffset);
        return before.toString().length === expected;
      });
    }, { id: farCommentBlockId, name, quote: farCommentQuote, start });
  const commentPanelThread = (panel: Locator, id: string) => panel.locator(`[data-comment-thread="${id}"]`);
  const commentPanelLocation = (panel: Locator, id: string) => panel.locator(`button[data-comment-location="${id}"]`);
  const jumpToFarThread = async (current: BrowserPage, panel: Locator) => {
    const target = current.locator(`[data-block-id="${farCommentBlockId}"]`);
    await current.locator('.main').evaluate((main) => { main.scrollTop = 0; });
    assert.ok(await target.evaluate((block) => block.getBoundingClientRect().top > window.innerHeight));
    await commentPanelLocation(panel, farComment.id).click();
    await target.and(current.locator('[data-row-comment-jump="text"]')).waitFor();
    await waitForFarCommentRange(current, 'quilt-comment-jump', movedAnchorStart);
    await current.waitForFunction((quote) => {
      const range = [...(CSS.highlights.get('quilt-comment-jump') ?? [])].find(
        (entry): entry is Range => entry instanceof Range && entry.toString() === quote,
      );
      const line = range?.getClientRects()[0];
      const viewport = document.querySelector('.main')?.getBoundingClientRect();
      return !!line && !!viewport &&
        Math.abs(line.top + line.height / 2 - (viewport.top + viewport.height / 2)) < 36;
    }, farCommentQuote);
  };
  await ordinaryAuthorPage.emulateMedia({ reducedMotion: 'reduce' });
  const jumpCommentPanel = await openOrdinaryCommentPanel(ordinaryAuthorPage);
  await jumpToFarThread(ordinaryAuthorPage, jumpCommentPanel);
  await ordinaryAuthorPage.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-comment-jump.png'), fullPage: true });
  await commentPanelLocation(jumpCommentPanel, blockOnlyComment.id).click();
  await ordinaryAuthorPage.locator(`[data-block-id="${blockCommentJumpId}"][data-row-comment-jump="block"]`).waitFor();
  await ordinaryAuthorPage.waitForFunction(() => !CSS.highlights.has('quilt-comment-jump'));
  await ordinaryAuthorPage.waitForFunction((id) => {
    const block = document.querySelector(`[data-block-id="${CSS.escape(id)}"]`)?.getBoundingClientRect();
    return !!block && block.top >= 0 && block.bottom <= window.innerHeight;
  }, blockCommentJumpId);

  const ordinaryCommentStatus = jumpCommentPanel.locator('select[data-comment-status]');
  const ordinaryCommentAuthor = jumpCommentPanel.locator('summary[data-comment-author]');
  const authorFilterOption = (authorId: string) => jumpCommentPanel.locator(`input[data-comment-author-id="${authorId}"]`);
  assert.equal(await ordinaryCommentStatus.inputValue(), 'open');
  await ordinaryCommentAuthor.click();
  await authorFilterOption(ordinaryMemberComment.authorId).check();
  await commentPanelThread(jumpCommentPanel, ordinaryMemberComment.id).waitFor();
  await commentPanelThread(jumpCommentPanel, ordinaryRootComment.id).waitFor();
  assert.equal(await commentPanelThread(jumpCommentPanel, farComment.id).count(), 0);
  assert.equal(await commentPanelThread(jumpCommentPanel, ordinarySignedLinkComment.id).count(), 0);
  assert.equal(await commentPanelThread(jumpCommentPanel, ordinaryGuestComment.id).count(), 0);
  await authorFilterOption(ordinarySignedLinkComment.authorId).check();
  await commentPanelThread(jumpCommentPanel, ordinarySignedLinkComment.id).waitFor();
  assert.equal(await commentPanelThread(jumpCommentPanel, ordinaryMemberComment.id).count(), 1);
  await jumpCommentPanel.locator('button[data-comment-clear-author]').click();
  if (await ordinaryCommentAuthor.evaluate((summary) => summary.parentElement?.matches('details[open]'))) {
    await ordinaryCommentAuthor.click();
  }
  await commentPanelThread(jumpCommentPanel, farComment.id).waitFor();
  const setFarCommentResolved = async (resolved: boolean) => {
    const thread = commentPanelThread(jumpCommentPanel, farComment.id);
    await thread.locator('.thread-msg').first().hover();
    const [saved] = await Promise.all([
      ordinaryAuthorPage.waitForResponse((entry) =>
        entry.url() === `${origin}${ordinaryCommentsPath}/${farComment.id}/resolve` && entry.request().method() === 'PUT'),
      thread.locator('button[data-comment-resolve]').click(),
    ]);
    assert.equal(saved.ok(), true, await saved.text());
    const { comment } = (await saved.json()) as { comment: Comment };
    assert.equal(comment.resolved, resolved);
    assert.deepEqual(comment.textAnchor, farComment.textAnchor);
  };
  await setFarCommentResolved(true);
  await commentPanelThread(jumpCommentPanel, farComment.id).waitFor({ state: 'hidden' });
  await ordinaryFarBlock.and(ordinaryAuthorPage.locator('[data-row-text-comment-count]')).waitFor({ state: 'hidden' });
  await ordinaryCommentStatus.selectOption('resolved');
  await commentPanelThread(jumpCommentPanel, farComment.id).waitFor();
  assert.equal(await commentPanelThread(jumpCommentPanel, ordinaryMemberComment.id).count(), 0);
  await ordinaryCommentStatus.selectOption('all');
  await commentPanelThread(jumpCommentPanel, farComment.id).waitFor();
  await commentPanelThread(jumpCommentPanel, ordinaryMemberComment.id).waitFor();
  await setFarCommentResolved(false);
  await ordinaryCommentStatus.selectOption('open');
  await commentPanelThread(jumpCommentPanel, farComment.id).waitFor();
  await waitForFarCommentRange(ordinaryAuthorPage, 'quilt-comment-text', movedAnchorStart);
  assert.equal(await ordinaryFarBlock.getAttribute('data-row-text-comment-count'), '1');
  const firstPanelThread = (panel: Locator) => panel.locator('[data-comment-thread]').first();
  assert.notEqual(await firstPanelThread(jumpCommentPanel).getAttribute('data-comment-thread'), ordinaryRootComment.id);
  await jumpCommentPanel.locator('.thread-sidebar-close').click();
  await jumpCommentPanel.waitFor({ state: 'hidden' });

  const closedPanelReplyText = '댓글 패널이 닫혀 있을 때 추가한 새 답글입니다.';
  const closedPanelReply = await contexts[1].request.post(`${origin}${ordinaryCommentsPath}`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id },
    data: { text: closedPanelReplyText, parentId: ordinaryRootComment.id },
  });
  assert.equal(closedPanelReply.ok(), true, await closedPanelReply.text());
  const reopenedCommentPanel = await openOrdinaryCommentPanel(ordinaryAuthorPage);
  await firstPanelThread(reopenedCommentPanel).and(commentPanelThread(reopenedCommentPanel, ordinaryRootComment.id)).waitFor();
  const activePanelReplyText = '댓글 패널이 열려 있을 때 추가한 답글입니다.';
  const replyTarget = commentPanelThread(reopenedCommentPanel, farComment.id);
  await replyTarget.locator('.thread-msg').first().hover();
  await replyTarget.getByRole('button', { name: '답글', exact: true }).first().click();
  await replyTarget.locator('textarea.thread-reply-field').fill(activePanelReplyText);
  const [activePanelReply] = await Promise.all([
    ordinaryAuthorPage.waitForResponse((entry) => entry.url() === `${origin}${ordinaryCommentsPath}` && entry.request().method() === 'POST'),
    replyTarget.locator('button.thread-reply-send').click(),
  ]);
  assert.equal(activePanelReply.ok(), true, await activePanelReply.text());
  const { comment: authorReply } = (await activePanelReply.json()) as { comment: Comment };
  assert.equal(authorReply.parentId, farComment.id);
  await replyTarget.getByText(activePanelReplyText, { exact: true }).waitFor();
  assert.equal(await firstPanelThread(reopenedCommentPanel).getAttribute('data-comment-thread'), ordinaryRootComment.id);
  await reopenedCommentPanel.locator('.thread-sidebar-close').click();
  await reopenedCommentPanel.waitFor({ state: 'hidden' });
  const refreshedCommentPanel = await openOrdinaryCommentPanel(ordinaryAuthorPage);
  await firstPanelThread(refreshedCommentPanel).and(commentPanelThread(refreshedCommentPanel, farComment.id)).waitFor();
  await refreshedCommentPanel.locator('.thread-sidebar-close').click();

  const commentMessage = (panel: Locator, id: string) => panel.locator(`[data-comment-message="${id}"]`);
  const openCommentMessageMenu = async (message: Locator) => {
    await message.hover();
    await message.getByRole('button', { name: '추가 작업', exact: true }).click();
  };
  const getCommentForEdit = async (current: Comment) => {
    const { comment } = await requestOrdinaryDoc<{ comment: Comment }>(
      `${ordinaryCommentsPath}/${current.id}/react`, 'PUT', { emoji: '👍' },
    );
    assert.ok(comment.reactions.some(({ emoji, userId }) => emoji === '👍' && userId === 'owner'));
    return comment;
  };
  const rootBeforeEdit = await getCommentForEdit(farComment);
  const replyBeforeEdit = await getCommentForEdit(authorReply);
  const editedRootText = '하단 문단에 달았던 댓글을 수정했습니다.';
  const editedReplyText = '같은 항목의 답글도 수정했습니다.';
  await ordinaryAuthorPage.bringToFront();
  const editingPanel = await openOrdinaryCommentPanel(ordinaryAuthorPage);
  const editThread = commentPanelThread(editingPanel, farComment.id);
  const openOwnCommentEdit = async (before: Comment) => {
    const message = commentMessage(editingPanel, before.id);
    await openCommentMessageMenu(message);
    await message.locator('button[data-comment-edit]').click();
    const editInput = message.locator('[data-comment-edit-input]');
    assert.equal(await editInput.inputValue(), before.text);
    return editInput;
  };
  const saveOwnCommentEdit = async (before: Comment, text: string) => {
    const message = commentMessage(editingPanel, before.id);
    const [response] = await Promise.all([
      ordinaryAuthorPage.waitForResponse((entry) =>
        entry.url() === `${origin}${ordinaryCommentsPath}/${before.id}` && entry.request().method() === 'PATCH'),
      message.locator('button[data-comment-edit-save]').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { text, expectedText: before.text });
    const { comment } = (await response.json()) as { comment: Comment };
    assert.equal(comment.id, before.id);
    assert.equal(comment.authorId, before.authorId);
    assert.equal(comment.parentId, before.parentId);
    assert.equal(comment.createdAt, before.createdAt);
    assert.equal(comment.blockId, before.blockId);
    assert.deepEqual(comment.textAnchor, before.textAnchor);
    assert.deepEqual(comment.reactions, before.reactions);
    assert.equal(comment.text, text);
    assert.ok((comment.editedAt ?? 0) >= comment.createdAt);
    await message.getByText(text, { exact: true }).waitFor();
    await message.locator('[data-comment-edited]').waitFor();
    assert.equal(await message.locator('.thread-reaction').filter({ hasText: '👍' }).count(), 1);
    return comment;
  };
  await (await openOwnCommentEdit(rootBeforeEdit)).fill(editedRootText);
  const firstRootEdit = await saveOwnCommentEdit(rootBeforeEdit, editedRootText);
  const conflictingRootEdit = await openOwnCommentEdit(firstRootEdit);
  const retainedRootDraft = '다른 탭에서 수정하는 동안 입력한 초안입니다.';
  await conflictingRootEdit.fill(retainedRootDraft);
  const newerRootText = '다른 탭이 먼저 저장한 댓글입니다.';
  const { comment: newerRoot } = await requestOrdinaryDoc<{ comment: Comment }>(
    `${ordinaryCommentsPath}/${firstRootEdit.id}`, 'PATCH', { expectedText: firstRootEdit.text, text: newerRootText },
  );
  const conflictedMessage = commentMessage(editingPanel, firstRootEdit.id);
  const editConflict = conflictedMessage.locator('.thread-edit-conflict');
  await editConflict.getByText(newerRootText, { exact: true }).waitFor();
  assert.equal(await conflictingRootEdit.inputValue(), retainedRootDraft);
  assert.equal(await conflictedMessage.locator('button[data-comment-edit-save]').isDisabled(), true);
  await ordinaryAuthorPage.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-comment-edit-conflict.png'), fullPage: true });
  await editConflict.getByRole('button', { name: '내 초안 계속 편집', exact: true }).click();
  await editConflict.waitFor({ state: 'hidden' });
  assert.equal(await conflictingRootEdit.inputValue(), retainedRootDraft);
  await conflictingRootEdit.fill(editedRootText);
  const updatedRootComment = await saveOwnCommentEdit(newerRoot, editedRootText);
  await editThread.locator('button.thread-reply-toggle').click();
  await (await openOwnCommentEdit(replyBeforeEdit)).fill(editedReplyText);
  const updatedReplyComment = await saveOwnCommentEdit(replyBeforeEdit, editedReplyText);
  await waitForFarCommentRange(ordinaryAuthorPage, 'quilt-comment-text', movedAnchorStart);
  const memberReplyThread = commentPanelThread(editingPanel, ordinaryRootComment.id);
  await memberReplyThread.locator('button.thread-reply-toggle').click();
  const memberMessage = commentMessage(memberReplyThread, memberReply.id);
  await openCommentMessageMenu(memberMessage);
  assert.equal(await memberMessage.locator('[data-comment-edit]').count(), 0);
  await memberMessage.getByRole('button', { name: '추가 작업', exact: true }).click();
  const cannotEditForeignComment = await contexts[0].request.patch(`${origin}${ordinaryCommentsPath}/${memberReply.id}`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id },
    data: { text: '작성자가 아닌 페이지 소유자의 수정', expectedText: memberReply.text },
  });
  assert.equal(cannotEditForeignComment.status(), 403);
  const staleCommentEdit = await contexts[0].request.patch(`${origin}${ordinaryCommentsPath}/${farComment.id}`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id },
    data: { text: '이전 본문으로 수정 시도', expectedText: rootBeforeEdit.text },
  });
  assert.equal(staleCommentEdit.status(), 409);

  const copyCommentLink = async (current: BrowserPage, panel: Locator, id: string, path: string) => {
    await current.bringToFront();
    const message = commentMessage(panel, id);
    await openCommentMessageMenu(message);
    await message.locator('button[data-comment-permalink]').click();
    const expected = `${origin}${path}?comment=${id}`;
    await current.waitForFunction(async (target) => await navigator.clipboard.readText() === target, expected);
    return current.evaluate(() => navigator.clipboard.readText());
  };
  const expectedCommentLinkTarget = async (current: BrowserPage, commentId: string, threadId: string) => {
    const panel = current.locator('.thread-sidebar.open');
    const target = commentMessage(commentPanelThread(panel, threadId), commentId);
    await target.and(current.locator('[data-comment-link-target]')).waitFor();
    await current.waitForFunction((id) => {
      const message = document.querySelector(`[data-comment-message="${CSS.escape(id)}"]`);
      const active = document.activeElement;
      return message && active && (message === active || message.contains(active));
    }, commentId);
    return { panel, target };
  };
  const copiedPrivateRootLink = await copyCommentLink(
    ordinaryAuthorPage, editingPanel, updatedRootComment.id, `/${ordinaryDoc.id}`,
  );
  const copiedPrivateReplyLink = await copyCommentLink(
    ordinaryAuthorPage, editingPanel, updatedReplyComment.id, `/${ordinaryDoc.id}`,
  );
  await editingPanel.locator('.thread-sidebar-close').click();

  await ordinaryGuestPage.bringToFront();
  const guestHeaderComments = await openOrdinaryCommentPanel(ordinaryGuestPage);
  await guestHeaderComments.getByText(ordinaryPageThread, { exact: true }).waitFor();
  await guestHeaderComments.getByText(ordinaryAnonymousThread, { exact: true }).waitFor();
  await guestHeaderComments.locator('.thread-input-field').waitFor();
  const guestOwnComment = commentMessage(guestHeaderComments, ordinaryGuestComment.id);
  await openCommentMessageMenu(guestOwnComment);
  await guestOwnComment.locator('[data-comment-permalink]').waitFor();
  assert.equal(await guestOwnComment.locator('[data-comment-mute], [data-comment-unmute]').count(), 0);
  assert.equal((await ordinaryGuestContext.request.put(`${origin}${ordinaryCommentsPath}/${ordinaryGuestComment.id}/mute`, {
    headers: { 'X-Link-Page-Id': ordinaryDoc.id }, data: { muted: true },
  })).status(), 401);
  await guestOwnComment.getByRole('button', { name: '추가 작업', exact: true }).click();
  await ordinaryGuestContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await commentPanelThread(guestHeaderComments, updatedRootComment.id).locator('button.thread-reply-toggle').click();
  const copiedPublicCommentLink = await copyCommentLink(
    ordinaryGuestPage, guestHeaderComments, updatedReplyComment.id, `/l/${ordinaryDoc.id}`,
  );
  await setOrdinaryLink('link', 'view');
  await guestHeaderComments.locator('.thread-input-field').waitFor({ state: 'hidden' });
  await guestHeaderComments.locator('.thread-sidebar-close').click();
  await selectOrdinaryQuote(ordinaryGuestPage, ordinaryQuotes.anonymous);
  await ordinaryGuestPage.keyboard.press(ordinaryShortcut);
  assert.equal(await ordinaryTextAction(ordinaryGuestPage).count(), 0);
  assert.equal(await ordinarySheet(ordinaryGuestPage).count(), 0);
  assert.equal((await ordinaryGuestContext.request.post(`${origin}${ordinaryCommentsPath}`, {
    headers: { 'X-Link-Page-Id': ordinaryDoc.id },
    data: { text: '권한 변경 후 차단된 익명 의견', blockId: ordinaryTextBlockId, textAnchor: ordinaryGuestComment.textAnchor },
  })).status(), 403);

  const permalinkViewer = await contexts[1].newPage();
  permalinkViewer.setDefaultTimeout(15000);
  permalinkViewer.on('pageerror', (error) => errors.push(error.message));
  await permalinkViewer.emulateMedia({ reducedMotion: 'reduce' });
  await permalinkViewer.goto(copiedPrivateRootLink);
  await permalinkViewer.locator('.document-readonly').waitFor();
  const { target: linkedRootTarget } = await expectedCommentLinkTarget(permalinkViewer, updatedRootComment.id, updatedRootComment.id);
  await linkedRootTarget.getByText(editedRootText, { exact: true }).waitFor();
  await waitForFarCommentRange(permalinkViewer, 'quilt-comment-jump', movedAnchorStart);
  await permalinkViewer.goto(copiedPrivateReplyLink);
  const { panel: permalinkViewerPanel, target: linkedPrivateReply } = await expectedCommentLinkTarget(
    permalinkViewer, updatedReplyComment.id, updatedRootComment.id,
  );
  await linkedPrivateReply.getByText(editedReplyText, { exact: true }).waitFor();
  await linkedPrivateReply.locator('[data-comment-edited]').waitFor();
  const linkedPrivateRoot = commentMessage(permalinkViewerPanel, updatedRootComment.id);
  await linkedPrivateRoot.getByText(editedRootText, { exact: true }).waitFor();
  await linkedPrivateRoot.locator('[data-comment-edited]').waitFor();
  assert.equal(await permalinkViewerPanel.locator('textarea, [data-comment-edit]').count(), 0);
  await permalinkViewerPanel.evaluate(async (panel) => {
    const main = document.querySelector('.main');
    await Promise.allSettled([...panel.getAnimations(), ...(main?.getAnimations() ?? [])].map((animation) => animation.finished));
  });
  await permalinkViewer.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-comment-permalink.png'), fullPage: true });
  await permalinkViewer.reload();
  await expectedCommentLinkTarget(permalinkViewer, updatedReplyComment.id, updatedRootComment.id);
  await permalinkViewerPanel.locator('.thread-sidebar-close').click();
  await permalinkViewer.waitForURL(ordinaryUrl);
  await permalinkViewer.close();

  const ordinaryJumpReader = await contexts[1].newPage();
  ordinaryJumpReader.setDefaultTimeout(15000);
  ordinaryJumpReader.on('pageerror', (error) => errors.push(error.message));
  await ordinaryJumpReader.emulateMedia({ reducedMotion: 'reduce' });
  await ordinaryJumpReader.goto(ordinaryUrl);
  await ordinaryJumpReader.locator('.document-readonly').waitFor();
  const readonlyJumpPanel = await openOrdinaryCommentPanel(ordinaryJumpReader);
  assert.equal(await readonlyJumpPanel.locator('.thread-input-field').count(), 0);
  await jumpToFarThread(ordinaryJumpReader, readonlyJumpPanel);
  await ordinaryJumpReader.close();
  console.log('Verified: comments panel filters authors and status, scrolls to exact current text and block locations for editors and viewers, and resolve/reopen refreshes inline highlights');

  await ordinaryGuestPage.goto(copiedPublicCommentLink);
  const { panel: linkedPublicPanel, target: linkedPublicReply } = await expectedCommentLinkTarget(
    ordinaryGuestPage, updatedReplyComment.id, updatedRootComment.id,
  );
  await linkedPublicReply.getByText(editedReplyText, { exact: true }).waitFor();
  assert.equal(await linkedPublicPanel.locator('textarea, [data-comment-edit]').count(), 0);
  await setOrdinaryLink('restricted', 'view');
  for (const current of [ordinaryGuestPage, ordinarySignedLinkPage]) {
    await current.getByText('이 링크로 접근할 수 없거나 공유가 중단된 페이지입니다.', { exact: true }).waitFor();
  }
  await linkedPublicPanel.waitFor({ state: 'hidden' });
  assert.equal(await ordinaryGuestPage.locator('[data-comment-link-target]').count(), 0);
  console.log('Verified: authors edit roots and replies in place without altering anchors or reactions, and private/public clipboard links reopen the exact reply and honor link revocation');
  await ordinarySignedLinkPage.close();
  await ordinaryAuthorPage.close();

  const ordinaryPublishPath = `/api/hosting/pages/${ordinaryDoc.id}/publication`;
  const ordinaryPublication = await requestOrdinaryDoc<{ publication: { slug: string } }>(ordinaryPublishPath, 'PUT', {
    title: ordinaryTitle, content: ordinaryContent,
  });
  const ordinaryPublishedSlug = ordinaryPublication.publication.slug;
  const ordinaryPublished = await ordinaryGuestContext.request.get(`${origin}/api/public/${ordinaryPublishedSlug}`);
  assert.equal(ordinaryPublished.ok(), true, await ordinaryPublished.text());
  const { content: ordinaryPublishedContent } = (await ordinaryPublished.json()) as { content: string };
  assert.ok(ordinaryPublishedContent.includes(ordinaryBody));
  for (const text of [
    ...ordinaryHeaderThreads, ordinaryMemberReplyText, farCommentText, blockOnlyCommentText, closedPanelReplyText, activePanelReplyText,
    editedRootText, editedReplyText,
  ]) {
    assert.equal(ordinaryPublishedContent.includes(text), false);
  }
  const ordinaryPublishedCommentRequests: string[] = [];
  ordinaryGuestPage.on('request', (entry) => {
    if (entry.url().startsWith(`${origin}/api/comments/`)) ordinaryPublishedCommentRequests.push(entry.url());
  });
  await ordinaryGuestPage.goto(`${origin}/s/${ordinaryPublishedSlug}`);
  await ordinaryGuestPage.getByText(ordinaryBody, { exact: true }).waitFor();
  assert.equal(await ordinaryGuestPage.locator('[data-row-block-comment], [data-row-comment-sheet]').count(), 0);
  assert.deepEqual(ordinaryPublishedCommentRequests, []);
  await requestOrdinaryDoc(ordinaryPublishPath, 'DELETE');
  await ordinaryGuestContext.close();
  console.log('Verified: ordinary document text comments from owner, member and scoped link visitors; combined header threads; live link downgrade and revocation; public snapshot omission');

  const receiptDocTitle = '댓글 읽음 상태 검증';
  const receiptDocBody = '댓글을 확인하는 사용자의 읽음 상태를 검증합니다.';
  const receiptBlockId = 'read-receipt-anchor';
  const receiptDocContent = JSON.stringify([{
    id: receiptBlockId, type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text: receiptDocBody, styles: {} }],
  }]);
  const receiptDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: receiptDocTitle, type: 'doc', scope: 'personal',
  });
  const receiptPagePath = `/api/pages/${receiptDoc.id}`;
  const receiptCommentsPath = `/api/comments/${receiptDoc.id}`;
  const receiptDocUrl = `${origin}/${receiptDoc.id}`;
  await requestOrdinaryDoc(`${receiptPagePath}/content`, 'PUT', { content: receiptDocContent });
  for (const email of ['member@example.test', 'admin@example.test']) {
    await requestOrdinaryDoc(`${receiptPagePath}/sharing/people`, 'POST', { email, permission: 'view' });
  }
  const addReceiptComment = async (data: { text: string; parentId?: string; blockId?: string }) =>
    (await requestOrdinaryDoc<{ comment: Comment }>(receiptCommentsPath, 'POST', data)).comment;
  const receiptThread = await addReceiptComment({ text: '직접 읽음으로 표시할 댓글' });
  const firstReceiptReply = await addReceiptComment({ text: '먼저 확인할 답글', parentId: receiptThread.id });
  const receiptResolved = await addReceiptComment({ text: '이미 해결된 읽지 않은 댓글' });
  const resolvedReceiptData = await requestOrdinaryDoc<{ comment: Comment }>(`${receiptCommentsPath}/${receiptResolved.id}/resolve`, 'PUT');
  assert.ok(resolvedReceiptData.comment.resolved);
  const receiptReaderState = async (context: BrowserContext) => {
    const response = await context.request.get(`${origin}${receiptCommentsPath}?readState=1`, {
      headers: { 'X-Workspace-Id': sharedWorkspace.id },
    });
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as {
      comments: Comment[];
      notificationMode: 'replies' | 'all';
    };
  };
  const receiptMessages = async (context: BrowserContext) => (await receiptReaderState(context)).comments;
  const receiptMessageUnread = (messages: Comment[], entry: Comment) => {
    const saved = messages.find(({ id }) => id === entry.id);
    assert.ok(saved);
    return saved.unread;
  };
  assert.ok((await receiptMessages(contexts[0])).every(({ unread }) => unread === false));
  const receiptIndicator = (current: BrowserPage) => current.locator('[data-comment-unread-indicator]');
  const receiptStatus = (panel: Locator) => panel.locator('select[data-comment-status]');
  const receiptNotificationMode = (panel: Locator) => panel.locator('select[data-comment-notification-mode]');
  const unreadReceiptThread = (panel: Locator, id: string) =>
    panel.locator(`[data-comment-thread="${id}"][data-comment-unread="true"]`);
  const createReceiptReaderPage = async (context: BrowserContext) => {
    const current = await context.newPage();
    current.setDefaultTimeout(15000);
    current.on('pageerror', (error) => errors.push(error.message));
    return current;
  };
  const waitForReceipt = async (current: BrowserPage, root: Comment, action: () => Promise<void>, affectedIds: string[]) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${receiptCommentsPath}/${root.id}/read` &&
        entry.request().method() === 'PUT'),
      action(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    const { commentIds } = response.request().postDataJSON() as { commentIds: string[] };
    assert.deepEqual(commentIds.toSorted(), affectedIds.toSorted());
    assert.deepEqual(await response.json(), { success: true });
  };
  const receiptViewer = await createReceiptReaderPage(contexts[1]);
  const commentReadRequests: string[] = [];
  const receiptWrites: string[] = [];
  receiptViewer.on('request', (entry) => {
    const url = new URL(entry.url());
    if (url.pathname === receiptCommentsPath && url.searchParams.get('readState') === '1')
      commentReadRequests.push(entry.url());
    if (entry.method() === 'PUT' && url.pathname.startsWith(`${receiptCommentsPath}/`) && url.pathname.endsWith('/read'))
      receiptWrites.push(entry.url());
  });
  await receiptViewer.goto(receiptDocUrl);
  await receiptViewer.locator('.document-readonly').waitFor();
  await receiptViewer.bringToFront();
  const receiptViewerPanel = await openOrdinaryCommentPanel(receiptViewer);
  await commentPanelThread(receiptViewerPanel, receiptThread.id).waitFor();
  assert.ok(commentReadRequests.length > 0);
  assert.equal(await receiptIndicator(receiptViewer).count(), 0);
  assert.equal(await receiptNotificationMode(receiptViewerPanel).inputValue(), 'replies');
  const defaultReceiptState = await receiptReaderState(contexts[1]);
  assert.equal(defaultReceiptState.notificationMode, 'replies');
  for (const entry of [receiptThread, firstReceiptReply, receiptResolved])
    assert.equal(receiptMessageUnread(defaultReceiptState.comments, entry), false);
  assert.equal(await receiptViewerPanel.locator('.thread-input-field').count(), 0);
  const unfollowedReceiptMessage = commentMessage(receiptViewerPanel, receiptThread.id);
  await openCommentMessageMenu(unfollowedReceiptMessage);
  await unfollowedReceiptMessage.locator('[data-comment-permalink]').waitFor();
  assert.equal(await unfollowedReceiptMessage.locator('[data-comment-mute], [data-comment-unmute]').count(), 0);
  await unfollowedReceiptMessage.getByRole('button', { name: '추가 작업', exact: true }).click();
  await receiptStatus(receiptViewerPanel).selectOption('unread');
  const receiptLocation = await addReceiptComment({ text: '@member 위치 이동으로 확인할 댓글', blockId: receiptBlockId });
  await unreadReceiptThread(receiptViewerPanel, receiptLocation.id).waitFor();
  await receiptIndicator(receiptViewer).waitFor();
  assert.equal(await commentPanelThread(receiptViewerPanel, receiptThread.id).count(), 0);
  const [receiptPreferenceSaved] = await Promise.all([
    receiptViewer.waitForResponse((entry) => entry.url() === `${origin}${receiptCommentsPath}/preferences` && entry.request().method() === 'PUT'),
    receiptNotificationMode(receiptViewerPanel).selectOption('all'),
  ]);
  assert.equal(receiptPreferenceSaved.ok(), true, await receiptPreferenceSaved.text());
  assert.deepEqual(receiptPreferenceSaved.request().postDataJSON(), { mode: 'all' });
  assert.deepEqual(await receiptPreferenceSaved.json(), { success: true, notificationMode: 'all' });
  await unreadReceiptThread(receiptViewerPanel, receiptThread.id).waitFor();
  await unreadReceiptThread(receiptViewerPanel, receiptLocation.id).waitFor();
  assert.equal(await commentPanelThread(receiptViewerPanel, receiptResolved.id).count(), 0);
  assert.deepEqual(receiptWrites, []);
  const initialReceiptState = await receiptReaderState(contexts[1]);
  assert.equal(initialReceiptState.notificationMode, 'all');
  for (const entry of [receiptThread, firstReceiptReply, receiptLocation, receiptResolved])
    assert.equal(receiptMessageUnread(initialReceiptState.comments, entry), true);
  const markReceiptThread = commentPanelThread(receiptViewerPanel, receiptThread.id);
  await markReceiptThread.locator('.thread-msg').first().hover();
  await waitForReceipt(receiptViewer, receiptThread, () =>
    markReceiptThread.locator('button[data-comment-mark-read]').click(), [receiptThread.id, firstReceiptReply.id]);
  await unreadReceiptThread(receiptViewerPanel, receiptThread.id).waitFor({ state: 'hidden' });
  await unreadReceiptThread(receiptViewerPanel, receiptLocation.id).waitFor();
  await waitForReceipt(receiptViewer, receiptLocation, () =>
    commentPanelLocation(receiptViewerPanel, receiptLocation.id).click(), [receiptLocation.id]);
  await unreadReceiptThread(receiptViewerPanel, receiptLocation.id).waitFor({ state: 'hidden' });
  await receiptIndicator(receiptViewer).waitFor({ state: 'hidden' });
  await receiptStatus(receiptViewerPanel).selectOption('read');
  await commentPanelThread(receiptViewerPanel, receiptThread.id).waitFor();
  await commentPanelThread(receiptViewerPanel, receiptLocation.id).waitFor();
  await receiptStatus(receiptViewerPanel).selectOption('resolved');
  await commentPanelThread(receiptViewerPanel, receiptResolved.id).waitFor();
  await receiptStatus(receiptViewerPanel).selectOption('readAndResolved');
  await commentPanelThread(receiptViewerPanel, receiptResolved.id).waitFor();
  await commentPanelThread(receiptViewerPanel, receiptThread.id).waitFor();
  await receiptStatus(receiptViewerPanel).selectOption('unreadAndResolved');
  await commentPanelThread(receiptViewerPanel, receiptResolved.id).waitFor();
  assert.equal(await commentPanelThread(receiptViewerPanel, receiptThread.id).count(), 0);
  const markedReceiptState = await receiptMessages(contexts[1]);
  for (const entry of [receiptThread, firstReceiptReply, receiptLocation])
    assert.equal(receiptMessageUnread(markedReceiptState, entry), false);
  assert.equal(receiptMessageUnread(markedReceiptState, receiptResolved), true);
  await receiptViewer.reload();
  await receiptViewer.locator('.document-readonly').waitFor();
  const reloadedReceiptViewerPanel = await openOrdinaryCommentPanel(receiptViewer);
  await receiptStatus(reloadedReceiptViewerPanel).selectOption('read');
  await commentPanelThread(reloadedReceiptViewerPanel, receiptThread.id).waitFor();
  assert.equal(await receiptNotificationMode(reloadedReceiptViewerPanel).inputValue(), 'all');
  assert.equal(await receiptIndicator(receiptViewer).count(), 0);
  await receiptViewer.close();

  const otherDefaultReceiptState = await receiptReaderState(contexts[2]);
  assert.equal(otherDefaultReceiptState.notificationMode, 'replies');
  assert.equal(receiptMessageUnread(otherDefaultReceiptState.comments, receiptThread), false);
  const otherReceiptPreference = await contexts[2].request.put(`${origin}${receiptCommentsPath}/preferences`, {
    headers: { 'X-Workspace-Id': sharedWorkspace.id }, data: { mode: 'all' },
  });
  assert.equal(otherReceiptPreference.ok(), true, await otherReceiptPreference.text());
  const otherReceiptActor = await createReceiptReaderPage(contexts[2]);
  await otherReceiptActor.goto(receiptDocUrl);
  await receiptIndicator(otherReceiptActor).waitFor();
  const otherReceiptPanel = await openOrdinaryCommentPanel(otherReceiptActor);
  await receiptStatus(otherReceiptPanel).selectOption('unread');
  await unreadReceiptThread(otherReceiptPanel, receiptThread.id).waitFor();
  await unreadReceiptThread(otherReceiptPanel, receiptLocation.id).waitFor();
  const otherReceiptState = await receiptMessages(contexts[2]);
  for (const entry of [receiptThread, firstReceiptReply, receiptLocation])
    assert.equal(receiptMessageUnread(otherReceiptState, entry), true);
  await otherReceiptActor.close();

  const sameReaderSession = await auth.request('http://localhost/member', undefined, host.bindings);
  const sameReaderCookie = sameReaderSession.headers.get('set-cookie')!.split(';')[0];
  const sameReaderCookieSplit = sameReaderCookie.indexOf('=');
  const secondReceiptContext = await browser.newContext({ locale: 'ko-KR', viewport: { width: 1280, height: 900 } });
  await secondReceiptContext.addCookies([{
    name: sameReaderCookie.slice(0, sameReaderCookieSplit),
    value: decodeURIComponent(sameReaderCookie.slice(sameReaderCookieSplit + 1)),
    url: origin,
  }]);
  const secondReceiptViewer = await createReceiptReaderPage(secondReceiptContext);
  await secondReceiptViewer.goto(receiptDocUrl);
  await secondReceiptViewer.locator('.document-readonly').waitFor();
  await secondReceiptViewer.bringToFront();
  const secondReceiptPanel = await openOrdinaryCommentPanel(secondReceiptViewer);
  await receiptStatus(secondReceiptPanel).selectOption('read');
  await commentPanelThread(secondReceiptPanel, receiptThread.id).waitFor();
  await commentPanelThread(secondReceiptPanel, receiptLocation.id).waitFor();
  assert.equal(await receiptNotificationMode(secondReceiptPanel).inputValue(), 'all');
  assert.equal(await receiptIndicator(secondReceiptViewer).count(), 0);
  await receiptStatus(secondReceiptPanel).selectOption('unread');
  const newReceiptReply = await addReceiptComment({ text: '읽음 뒤에 도착한 새 답글', parentId: receiptThread.id });
  await unreadReceiptThread(secondReceiptPanel, receiptThread.id).waitFor();
  await receiptIndicator(secondReceiptViewer).waitFor();
  const newReceiptState = await receiptMessages(secondReceiptContext);
  assert.equal(receiptMessageUnread(newReceiptState, receiptThread), false);
  assert.equal(receiptMessageUnread(newReceiptState, firstReceiptReply), false);
  assert.equal(receiptMessageUnread(newReceiptState, newReceiptReply), true);
  await secondReceiptPanel.evaluate(async (panel) => {
    const main = document.querySelector('.main');
    await Promise.allSettled([...panel.getAnimations(), ...(main?.getAnimations() ?? [])].map((animation) => animation.finished));
  });
  await secondReceiptViewer.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-comment-unread.png'), fullPage: true });
  await receiptStatus(secondReceiptPanel).selectOption('all');
  const expandedReceiptThread = commentPanelThread(secondReceiptPanel, receiptThread.id);
  await waitForReceipt(secondReceiptViewer, receiptThread, () =>
    expandedReceiptThread.locator('button.thread-reply-toggle').first().click(), [newReceiptReply.id]);
  await expandedReceiptThread.getByText(newReceiptReply.text, { exact: true }).waitFor();
  await expandedReceiptThread.locator('[data-comment-new-replies]').waitFor();
  await receiptIndicator(secondReceiptViewer).waitFor({ state: 'hidden' });
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), newReceiptReply), false);

  await expandedReceiptThread.locator('.thread-msg').first().hover();
  const [manualUnreadResponse] = await Promise.all([
    secondReceiptViewer.waitForResponse((entry) => entry.url() === `${origin}${receiptCommentsPath}/${receiptThread.id}/read` &&
      entry.request().method() === 'DELETE'),
    expandedReceiptThread.locator('button[data-comment-mark-unread]').click(),
  ]);
  assert.equal(manualUnreadResponse.ok(), true, await manualUnreadResponse.text());
  assert.deepEqual(await manualUnreadResponse.json(), { success: true });
  await unreadReceiptThread(secondReceiptPanel, receiptThread.id).waitFor();
  await receiptIndicator(secondReceiptViewer).waitFor();
  assert.equal(receiptMessageUnread(await receiptMessages(contexts[1]), receiptThread), true);
  assert.equal(receiptMessageUnread(await receiptMessages(contexts[0]), receiptThread), false);
  await waitForReceipt(secondReceiptViewer, receiptThread, () =>
    expandedReceiptThread.locator('button[data-comment-mark-read]').click(), [receiptThread.id]);
  await receiptIndicator(secondReceiptViewer).waitFor({ state: 'hidden' });
  assert.equal(receiptMessageUnread(await receiptMessages(contexts[1]), receiptThread), false);
  assert.equal(receiptMessageUnread(await receiptMessages(contexts[2]), receiptThread), true);

  const receiptThreadMuted = async (context: BrowserContext) =>
    (await receiptMessages(context)).find(({ id }) => id === receiptThread.id)?.muted;
  const changeReceiptMute = async (message: Locator, muted: boolean) => {
    await openCommentMessageMenu(message);
    const action = message.locator(muted ? '[data-comment-mute]' : '[data-comment-unmute]');
    const [response] = await Promise.all([
      secondReceiptViewer.waitForResponse((entry) =>
        entry.url() === `${origin}${receiptCommentsPath}/${receiptThread.id}/mute` && entry.request().method() === 'PUT'),
      action.click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { muted });
    assert.deepEqual(await response.json(), { success: true, muted });
    assert.equal(await receiptThreadMuted(secondReceiptContext), muted);
  };
  await changeReceiptMute(commentMessage(secondReceiptPanel, receiptThread.id), true);
  const mutedReceiptReply = await addReceiptComment({ text: '알림을 끈 스레드에서 도착한 일반 답글', parentId: receiptThread.id });
  await expandedReceiptThread.getByText(mutedReceiptReply.text, { exact: true }).waitFor();
  await unreadReceiptThread(secondReceiptPanel, receiptThread.id).waitFor();
  await receiptIndicator(secondReceiptViewer).waitFor({ state: 'hidden' });
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), mutedReceiptReply), true);
  assert.equal(receiptMessageUnread(await receiptMessages(contexts[2]), mutedReceiptReply), true);
  assert.equal(await receiptThreadMuted(contexts[2]), false);
  assert.equal(await receiptThreadMuted(contexts[1]), true);
  assert.equal((await receiptMessages(contexts[1])).find(({ id }) => id === mutedReceiptReply.id)?.muted, undefined);
  const otherActorMutedPage = await createReceiptReaderPage(contexts[2]);
  await otherActorMutedPage.goto(receiptDocUrl);
  await receiptIndicator(otherActorMutedPage).waitFor();
  const otherActorMutedPanel = await openOrdinaryCommentPanel(otherActorMutedPage);
  await unreadReceiptThread(otherActorMutedPanel, receiptThread.id).waitFor();
  await otherActorMutedPage.close();

  await secondReceiptViewer.reload();
  await secondReceiptViewer.bringToFront();
  const restoredMutePanel = await openOrdinaryCommentPanel(secondReceiptViewer);
  assert.equal((await receiptReaderState(secondReceiptContext)).notificationMode, 'all');
  await receiptNotificationMode(restoredMutePanel).locator('option[value="all"]:checked').waitFor({ state: 'attached' });
  const restoredMuteThread = commentPanelThread(restoredMutePanel, receiptThread.id);
  await restoredMuteThread.locator('button.thread-reply-toggle').click();
  const mutedReplyMessage = commentMessage(restoredMuteThread, mutedReceiptReply.id);
  await mutedReplyMessage.getByText(mutedReceiptReply.text, { exact: true }).waitFor();
  const pendingMutedReply = await addReceiptComment({ text: '알림을 다시 켜기 직전에 도착한 일반 답글', parentId: receiptThread.id });
  await restoredMuteThread.getByText(pendingMutedReply.text, { exact: true }).waitFor();
  await unreadReceiptThread(restoredMutePanel, receiptThread.id).waitFor();
  assert.equal(await receiptIndicator(secondReceiptViewer).count(), 0);
  // A reply menu changes the root thread's mute setting.
  await changeReceiptMute(mutedReplyMessage, false);
  await receiptIndicator(secondReceiptViewer).waitFor();
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), pendingMutedReply), true);

  await changeReceiptMute(commentMessage(restoredMutePanel, receiptThread.id), true);
  await receiptIndicator(secondReceiptViewer).waitFor({ state: 'hidden' });
  const similarMentionReply = await addReceiptComment({ text: '다른 이름인 @membership 을 언급한 답글', parentId: receiptThread.id });
  await restoredMuteThread.getByText(similarMentionReply.text, { exact: true }).waitFor();
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), similarMentionReply), true);
  assert.equal(await receiptThreadMuted(secondReceiptContext), true);
  assert.equal(await receiptIndicator(secondReceiptViewer).count(), 0);
  const exactMentionReply = await addReceiptComment({ text: '이제 @member 에게 다시 알림을 보내는 답글', parentId: receiptThread.id });
  await restoredMuteThread.getByText(exactMentionReply.text, { exact: true }).waitFor();
  await unreadReceiptThread(restoredMutePanel, receiptThread.id).waitFor();
  await receiptIndicator(secondReceiptViewer).waitFor();
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), exactMentionReply), true);
  assert.equal(await receiptThreadMuted(secondReceiptContext), false);

  await requestOrdinaryDoc(`${receiptPagePath}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'comment' });
  await secondReceiptViewer.reload();
  const muteCommenterPanel = await openOrdinaryCommentPanel(secondReceiptViewer);
  await muteCommenterPanel.locator('.thread-input-field').waitFor();
  const muteCommenterThread = commentPanelThread(muteCommenterPanel, receiptThread.id);
  const muteCommenterRoot = commentMessage(muteCommenterThread, receiptThread.id);
  await changeReceiptMute(muteCommenterRoot, true);
  await openCommentMessageMenu(muteCommenterRoot);
  await muteCommenterRoot.locator('[data-comment-unmute]').waitFor();
  await secondReceiptViewer.screenshot({ path: join(root, '.playwright-mcp/ordinary-document-comment-thread-muted.png'), fullPage: true });
  await muteCommenterRoot.getByRole('button', { name: '추가 작업', exact: true }).click();
  await muteCommenterRoot.hover();
  await muteCommenterRoot.getByRole('button', { name: '답글', exact: true }).click();
  const ownMutedReplyText = '답글을 남기면서 같은 스레드의 알림을 다시 받습니다.';
  await muteCommenterThread.locator('textarea.thread-reply-field').fill(ownMutedReplyText);
  const [ownMutedReplyResponse] = await Promise.all([
    secondReceiptViewer.waitForResponse((entry) =>
      entry.url() === `${origin}${receiptCommentsPath}` && entry.request().method() === 'POST'),
    muteCommenterThread.locator('button.thread-reply-send').click(),
  ]);
  assert.equal(ownMutedReplyResponse.ok(), true, await ownMutedReplyResponse.text());
  const { comment: ownMutedReply } = (await ownMutedReplyResponse.json()) as { comment: Comment };
  assert.equal(ownMutedReply.parentId, receiptThread.id);
  assert.equal(ownMutedReply.authorId, 'member');
  assert.equal(await receiptThreadMuted(secondReceiptContext), false);
  assert.equal(receiptMessageUnread(await receiptMessages(secondReceiptContext), ownMutedReply), false);
  await muteCommenterThread.getByText(ownMutedReplyText, { exact: true }).waitFor();
  await openCommentMessageMenu(muteCommenterRoot);
  await muteCommenterRoot.locator('[data-comment-mute]').waitFor();
  await requestOrdinaryDoc(`${receiptPagePath}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  console.log('Verified: per-thread mute is private and durable, hides only the page indicator, and resumes from the reply menu, exact mentions, and participation');

  const receiptPublication = `/api/hosting/pages/${receiptDoc.id}/publication`;
  const receiptPublicSlug = (await requestOrdinaryDoc<{ publication: { slug: string } }>(receiptPublication, 'PUT', {
    title: receiptDocTitle, content: receiptDocContent,
  })).publication.slug;
  const publishedReceiptContext = await browser.newContext({ locale: 'ko-KR' });
  const publishedReceiptPage = await createReceiptReaderPage(publishedReceiptContext);
  const publishedReceiptRequests: string[] = [];
  publishedReceiptPage.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (path.startsWith('/api/comments/') || path === '/api/inbox') publishedReceiptRequests.push(entry.url());
  });
  await publishedReceiptPage.goto(`${origin}/s/${receiptPublicSlug}`);
  await publishedReceiptPage.getByText(receiptDocBody, { exact: true }).waitFor();
  assert.equal(await receiptIndicator(publishedReceiptPage).count(), 0);
  assert.deepEqual(publishedReceiptRequests, []);
  await requestOrdinaryDoc(receiptPublication, 'DELETE');
  await publishedReceiptContext.close();
  await secondReceiptContext.close();
  console.log('Verified: comment receipts persist per actor across browser sessions, viewer actions update only those threads, new replies revive unread state, and publication never fetches it');

  type InboxStatus = 'active' | 'unread' | 'archived';
  type InboxKind = 'all' | 'discussion' | 'mention' | 'access';
  type InboxNotice = {
    id: string;
    pageId: string;
    pageTitle: string;
    rootId: string | null;
    commentId: string | null;
    authorName: string;
    text: string | null;
    read: boolean;
    archived: boolean;
    kind: 'mention' | 'reply' | 'comment' | 'reaction' | 'pageShare' | 'pageAccessRequest' | 'pageEditAccessGranted';
    emoji?: string;
    requestId?: string;
    requestStatus?: 'pending' | 'approved' | 'declined';
    requestedPermission?: 'edit';
  };
  type InboxListing = { items: InboxNotice[]; unreadCount: number; nextCursor: string | null; asOf: string | null };
  const inboxWorkspaceHeaders = { 'X-Workspace-Id': sharedWorkspace.id };
  const readInbox = async (context: BrowserContext, status: InboxStatus = 'active', workspaceId = sharedWorkspace.id, kind: InboxKind = 'all') => {
    const response = await context.request.get(`${origin}/api/inbox?status=${status}&kind=${kind}`, {
      headers: { 'X-Workspace-Id': workspaceId },
    });
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as InboxListing;
  };
  const inboxEntry = (inbox: InboxListing, comment: Comment) => inbox.items.find(({ commentId }) => commentId === comment.id);
  const isDiscussionNotice = ({ kind }: InboxNotice) => kind === 'comment' || kind === 'reply' || kind === 'reaction';
  const workspaceInboxDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '받은 알림 댓글 검증', type: 'doc', scope: 'personal',
  });
  const inboxDocPath = `/api/pages/${workspaceInboxDoc.id}`;
  const inboxCommentsPath = `/api/comments/${workspaceInboxDoc.id}`;
  await requestOrdinaryDoc(`${inboxDocPath}/content`, 'PUT', { content: receiptDocContent });
  await requestOrdinaryDoc(`${inboxDocPath}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'comment' });
  const addInboxComment = async (text: string, parentId?: string) =>
    (await requestOrdinaryDoc<{ comment: Comment }>(inboxCommentsPath, 'POST', { text, parentId })).comment;
  const defaultInboxRoot = await addInboxComment('답글 및 멘션 상태에서는 알림이 없는 댓글');
  assert.equal(inboxEntry(await readInbox(contexts[1]), defaultInboxRoot), undefined);
  const participationInboxResponse = await contexts[1].request.post(`${origin}${inboxCommentsPath}`, {
    headers: inboxWorkspaceHeaders, data: { text: '받은 알림 테스트에 참여합니다.', parentId: defaultInboxRoot.id },
  });
  assert.equal(participationInboxResponse.ok(), true, await participationInboxResponse.text());
  const { comment: participationInboxReply } = await participationInboxResponse.json() as { comment: Comment };
  assert.equal(inboxEntry(await readInbox(contexts[0]), participationInboxReply)?.kind, 'reply');
  assert.equal(inboxEntry(await readInbox(contexts[1]), participationInboxReply), undefined);
  const followedInboxReply = await addInboxComment('참여한 스레드에 도착한 새 답글', defaultInboxRoot.id);
  assert.equal(inboxEntry(await readInbox(contexts[1]), followedInboxReply)?.kind, 'reply');
  const directInboxMention = await addInboxComment('참여하지 않은 스레드에서 @member 에게 남긴 메시지');
  assert.equal(inboxEntry(await readInbox(contexts[1]), directInboxMention)?.kind, 'mention');

  const inboxPage = await createReceiptReaderPage(contexts[1]);
  await inboxPage.emulateMedia({ reducedMotion: 'reduce' });
  await inboxPage.goto(`${origin}/${workspaceInboxDoc.id}`);
  await inboxPage.locator('.document-readonly').waitFor();
  await inboxPage.bringToFront();
  const inboxCommentPanel = await openOrdinaryCommentPanel(inboxPage);
  assert.equal(await receiptNotificationMode(inboxCommentPanel).inputValue(), 'replies');
  const [inboxPreferenceSaved] = await Promise.all([
    inboxPage.waitForResponse((entry) => entry.url() === `${origin}${inboxCommentsPath}/preferences` && entry.request().method() === 'PUT'),
    receiptNotificationMode(inboxCommentPanel).selectOption('all'),
  ]);
  assert.equal(inboxPreferenceSaved.ok(), true, await inboxPreferenceSaved.text());
  const mutedInboxRoot = await addInboxComment('모든 댓글 설정에서 받은 알림의 새 스레드');
  assert.equal(inboxEntry(await readInbox(contexts[1]), mutedInboxRoot)?.kind, 'comment');
  assert.equal(inboxEntry(await readInbox(contexts[1]), defaultInboxRoot), undefined);
  const inboxMuteMessage = commentMessage(inboxCommentPanel, mutedInboxRoot.id);
  await openCommentMessageMenu(inboxMuteMessage);
  const [inboxMuted] = await Promise.all([
    inboxPage.waitForResponse((entry) =>
      entry.url() === `${origin}${inboxCommentsPath}/${mutedInboxRoot.id}/mute` && entry.request().method() === 'PUT'),
    inboxMuteMessage.locator('[data-comment-mute]').click(),
  ]);
  assert.equal(inboxMuted.ok(), true, await inboxMuted.text());
  const ignoredInboxReply = await addInboxComment('알림을 끈 동안 도착한 답글', mutedInboxRoot.id);
  assert.equal(inboxEntry(await readInbox(contexts[1]), ignoredInboxReply), undefined);
  const mentionInboxReply = await addInboxComment('알림을 다시 켜는 @member 멘션 답글', mutedInboxRoot.id);
  const resumedInboxReply = await addInboxComment('멘션 이후 다시 전달되는 일반 답글', mutedInboxRoot.id);
  const pendingInbox = await readInbox(contexts[1]);
  assert.ok(inboxEntry(pendingInbox, resumedInboxReply));
  const replyNotice = inboxEntry(pendingInbox, mentionInboxReply);
  assert.ok(replyNotice);
  assert.equal(replyNotice.pageId, workspaceInboxDoc.id);
  assert.equal(replyNotice.pageTitle, workspaceInboxDoc.title);
  assert.equal(replyNotice.rootId, mutedInboxRoot.id);
  assert.equal(replyNotice.kind, 'mention');
  assert.equal(replyNotice.text, mentionInboxReply.text);
  assert.equal(replyNotice.read, false);
  assert.equal(replyNotice.archived, false);

  const inboxNav = (current = inboxPage) => current.locator('[data-inbox-nav]');
  const inboxFilter = (status: InboxStatus | 'workspace', current = inboxPage) => current.locator(`[data-inbox-filter="${status}"]`);
  const inboxRow = (id: string, current = inboxPage) => current.locator(`[data-inbox-item="${id}"]`);
  const inboxDockToggle = (current = inboxPage) => current.locator('button[data-inbox-dock-toggle]');
  const dockedInbox = (current = inboxPage) => current.locator('[data-inbox-docked]');
  const waitForInboxBadge = (count: number, current = inboxPage) => current.waitForFunction((expected) => {
    const badge = document.querySelector('[data-inbox-unread-count]');
    return expected === 0 ? !badge : badge?.textContent?.trim() === (expected > 99 ? '99+' : String(expected));
  }, count);
  await inboxCommentPanel.locator('.thread-sidebar-close').click();
  await inboxPage.reload();
  await waitForInboxBadge(pendingInbox.unreadCount);
  await inboxNav().click();
  await inboxPage.waitForURL(`${origin}/inbox`);
  const replyInboxRow = inboxRow(replyNotice.id);
  await replyInboxRow.waitFor();
  assert.equal(await replyInboxRow.getAttribute('data-inbox-read'), 'false');
  assert.deepEqual(await replyInboxRow.evaluate((row) => ({
    pageId: row.closest('[data-inbox-page-group]')?.getAttribute('data-inbox-page-group'),
    rootId: row.closest('[data-inbox-thread]')?.getAttribute('data-inbox-thread'),
  })), { pageId: workspaceInboxDoc.id, rootId: mutedInboxRoot.id });
  const replyInboxLink = replyInboxRow.locator('[data-inbox-open]');
  const expectedInboxLink = `/${workspaceInboxDoc.id}?comment=${mentionInboxReply.id}`;
  assert.equal(await replyInboxLink.getAttribute('href'), expectedInboxLink);
  await inboxPage.screenshot({ path: join(root, '.playwright-mcp/workspace-comment-inbox.png'), fullPage: true });
  const waitForInboxPatch = (action: () => Promise<void>, current = inboxPage) => Promise.all([
    current.waitForResponse((entry) => entry.url() === `${origin}/api/inbox/${replyNotice.id}` && entry.request().method() === 'PATCH'),
    action(),
  ]);
  const [clickedInboxReply] = await waitForInboxPatch(() => replyInboxLink.click());
  assert.equal(clickedInboxReply.ok(), true, await clickedInboxReply.text());
  assert.deepEqual(clickedInboxReply.request().postDataJSON(), { read: true });
  await inboxPage.waitForURL(`${origin}${expectedInboxLink}`);
  const { target: inboxReplyTarget } = await expectedCommentLinkTarget(inboxPage, mentionInboxReply.id, mutedInboxRoot.id);
  await inboxReplyTarget.getByText(mentionInboxReply.text, { exact: true }).waitFor();
  assert.equal(inboxEntry(await readInbox(contexts[1]), mentionInboxReply)?.read, true);
  await inboxNav().click();
  await replyInboxRow.waitFor();
  assert.equal(await replyInboxRow.getAttribute('data-inbox-read'), 'true');
  const setInboxStatus = async (action: 'read' | 'unread' | 'archive' | 'restore', payload: { read?: boolean; archived?: boolean }) => {
    await replyInboxRow.hover();
    const [response] = await waitForInboxPatch(() => replyInboxRow.locator(`[data-inbox-action="${action}"]`).click());
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), payload);
  };
  await setInboxStatus('unread', { read: false });
  await inboxFilter('unread').click();
  await replyInboxRow.waitFor();
  assert.equal(await replyInboxRow.getAttribute('data-inbox-read'), 'false');
  await setInboxStatus('read', { read: true });
  await replyInboxRow.waitFor({ state: 'hidden' });
  assert.equal(inboxEntry(await readInbox(contexts[1], 'unread'), mentionInboxReply), undefined);
  await inboxFilter('active').click();
  await replyInboxRow.waitFor();
  await setInboxStatus('unread', { read: false });
  await replyInboxRow.and(inboxPage.locator('[data-inbox-read="false"]')).waitFor();
  const beforeArchiveCount = (await readInbox(contexts[1])).unreadCount;
  await setInboxStatus('archive', { archived: true });
  await replyInboxRow.waitFor({ state: 'hidden' });
  const afterArchive = await readInbox(contexts[1]);
  assert.equal(inboxEntry(afterArchive, mentionInboxReply), undefined);
  assert.equal(afterArchive.unreadCount, beforeArchiveCount - 1);
  await inboxFilter('archived').click();
  await replyInboxRow.waitFor();
  const archivedReply = inboxEntry(await readInbox(contexts[1], 'archived'), mentionInboxReply);
  assert.equal(archivedReply?.archived, true);
  assert.equal(archivedReply?.read, false);
  await setInboxStatus('restore', { archived: false });
  await replyInboxRow.waitFor({ state: 'hidden' });
  await inboxFilter('active').click();
  await replyInboxRow.waitFor();
  const afterRestore = await readInbox(contexts[1]);
  assert.equal(inboxEntry(afterRestore, mentionInboxReply)?.archived, false);
  assert.equal(afterRestore.unreadCount, beforeArchiveCount);

  const revokedInboxDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '권한이 바뀌는 알림 문서', type: 'doc', scope: 'personal',
  });
  await requestOrdinaryDoc(`/api/pages/${revokedInboxDoc.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  const { comment: revokedInboxComment } = await requestOrdinaryDoc<{ comment: Comment }>(
    `/api/comments/${revokedInboxDoc.id}`, 'POST', { text: '권한을 잃기 전에 받은 @member 알림' },
  );
  const revokedInboxNotice = inboxEntry(await readInbox(contexts[1]), revokedInboxComment);
  assert.ok(revokedInboxNotice);
  await inboxPage.reload();
  await inboxRow(revokedInboxNotice.id).waitFor();
  await requestOrdinaryDoc(`/api/pages/${revokedInboxDoc.id}/sharing/people/member`, 'DELETE');
  assert.equal(inboxEntry(await readInbox(contexts[1]), revokedInboxComment), undefined);
  assert.equal((await contexts[1].request.patch(`${origin}/api/inbox/${revokedInboxNotice.id}`, {
    headers: inboxWorkspaceHeaders, data: { read: true },
  })).status(), 404);
  await inboxPage.reload();
  await replyInboxRow.waitFor();
  assert.equal(await inboxRow(revokedInboxNotice.id).count(), 0);

  const inboxKind = (current = inboxPage) => current.locator('select[data-inbox-kind]');
  const waitForActiveInboxList = (current: BrowserPage, kind: InboxKind, workspaceId = sharedWorkspace.id) =>
    current.waitForResponse((entry) => {
      const url = new URL(entry.url());
      return url.pathname === '/api/inbox' && entry.request().method() === 'GET'
        && (url.searchParams.get('status') ?? 'active') === 'active'
        && (url.searchParams.get('kind') ?? 'all') === kind && url.searchParams.get('summary') !== '1'
        && entry.request().headers()['x-workspace-id'] === workspaceId;
    });
  const inboxListFromResponse = async (response: Awaited<ReturnType<typeof waitForActiveInboxList>>) => {
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as InboxListing;
  };
  const chooseInboxKind = async (kind: InboxKind, current = inboxPage, workspaceId = sharedWorkspace.id) => {
    const [response] = await Promise.all([waitForActiveInboxList(current, kind, workspaceId), inboxKind(current).selectOption(kind)]);
    return inboxListFromResponse(response);
  };
  const applyInboxBulk = async (
    current: BrowserPage,
    action: 'markAllRead' | 'archiveRead' | 'archiveAll',
    kind: InboxKind,
    snapshot: InboxListing,
    workspaceId = sharedWorkspace.id,
  ) => {
    assert.ok(snapshot.asOf);
    await current.locator('[data-inbox-bulk-menu]').click();
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}/api/inbox` && entry.request().method() === 'PATCH'),
      current.locator(`[data-inbox-bulk-action="${action}"]`).click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.equal(response.request().headers()['x-workspace-id'], workspaceId);
    const patch = response.request().postDataJSON() as { action: string; kind?: InboxKind; status?: InboxStatus; asOf: string };
    assert.equal(patch.action, action);
    assert.equal(patch.kind ?? 'all', kind);
    assert.equal(patch.status ?? 'active', 'active');
    assert.equal(patch.asOf, snapshot.asOf);
    const result = await response.json() as { success: boolean; updated: number };
    assert.equal(result.success, true);
    assert.ok(result.updated > 0);
  };

  const beforeFiltering = await readInbox(contexts[1]);
  const existingDiscussion = inboxEntry(beforeFiltering, resumedInboxReply);
  assert.ok(existingDiscussion);
  const discussionInboxRow = inboxRow(existingDiscussion.id);
  await discussionInboxRow.waitFor();
  const workspaceInboxGroup = inboxPage.locator(`[data-inbox-page-group="${workspaceInboxDoc.id}"]`);
  const inboxGroupCollapse = workspaceInboxGroup.locator('[data-inbox-page-collapse]');
  await inboxGroupCollapse.click();
  await replyInboxRow.waitFor({ state: 'hidden' });
  await discussionInboxRow.waitFor({ state: 'hidden' });
  await waitForInboxBadge(beforeFiltering.unreadCount);
  await inboxGroupCollapse.click();
  await replyInboxRow.waitFor();
  await discussionInboxRow.waitFor();

  const inboxPageNotificationPath = `${origin}${inboxCommentsPath}/preferences`;
  const inboxGroupOptions = workspaceInboxGroup.locator('[data-inbox-page-notifications]');
  const inboxGroupMode = workspaceInboxGroup.locator('.inbox-page-options-panel select');
  const [currentInboxGroupMode] = await Promise.all([
    inboxPage.waitForResponse((entry) => entry.url() === inboxPageNotificationPath && entry.request().method() === 'GET'),
    inboxGroupOptions.click(),
  ]);
  assert.equal(currentInboxGroupMode.ok(), true, await currentInboxGroupMode.text());
  assert.deepEqual(await currentInboxGroupMode.json(), { notificationMode: 'all' });
  assert.equal(await inboxGroupMode.inputValue(), 'all');
  const selectInboxGroupMode = async (mode: 'all' | 'replies') => {
    const [response] = await Promise.all([
      inboxPage.waitForResponse((entry) => entry.url() === inboxPageNotificationPath && entry.request().method() === 'PUT'),
      inboxGroupMode.selectOption(mode),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { mode });
    assert.deepEqual(await response.json(), { success: true, notificationMode: mode });
  };
  await selectInboxGroupMode('replies');
  const silentInboxRoot = await addInboxComment('받은편지함에서 답글 및 멘션으로 변경한 뒤 작성한 댓글');
  const afterInboxPreference = await readInbox(contexts[1]);
  assert.equal(inboxEntry(afterInboxPreference, silentInboxRoot), undefined);
  assert.equal(afterInboxPreference.unreadCount, beforeFiltering.unreadCount);
  await selectInboxGroupMode('all');
  await inboxGroupOptions.click();

  const filteredMentions = await chooseInboxKind('mention');
  await replyInboxRow.waitFor();
  await discussionInboxRow.waitFor({ state: 'hidden' });
  assert.ok(filteredMentions.items.every(({ kind }) => kind === 'mention'));
  assert.equal(filteredMentions.unreadCount, beforeFiltering.unreadCount);
  await waitForInboxBadge(beforeFiltering.unreadCount);
  const replyWhileShowingMentions = await addInboxComment('멘션만 표시하는 동안 도착한 일반 답글', mutedInboxRoot.id);
  const allWithArrivedReply = await readInbox(contexts[1]);
  const arrivedDiscussion = inboxEntry(allWithArrivedReply, replyWhileShowingMentions);
  assert.ok(arrivedDiscussion);
  assert.equal(arrivedDiscussion.kind, 'reply');
  assert.equal(allWithArrivedReply.unreadCount, beforeFiltering.unreadCount + 1);
  await inboxPage.reload();
  assert.equal(await inboxKind().inputValue(), 'mention');
  await replyInboxRow.waitFor();
  assert.equal(await inboxRow(arrivedDiscussion.id).count(), 0);
  await waitForInboxBadge(allWithArrivedReply.unreadCount);
  await inboxPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-mention-filter.png'), fullPage: true });

  const filteredDiscussions = await chooseInboxKind('discussion');
  await inboxRow(arrivedDiscussion.id).waitFor();
  await replyInboxRow.waitFor({ state: 'hidden' });
  assert.ok(filteredDiscussions.items.every(isDiscussionNotice));
  assert.equal(filteredDiscussions.unreadCount, allWithArrivedReply.unreadCount);
  await applyInboxBulk(inboxPage, 'markAllRead', 'discussion', filteredDiscussions);
  const afterDiscussionRead = await readInbox(contexts[1]);
  assert.ok(afterDiscussionRead.items.filter(isDiscussionNotice).every(({ read }) => read));
  assert.equal(inboxEntry(afterDiscussionRead, mentionInboxReply)?.read, false);
  await waitForInboxBadge(afterDiscussionRead.unreadCount);
  const allInboxForRead = await chooseInboxKind('all');
  await replyInboxRow.waitFor();
  await applyInboxBulk(inboxPage, 'markAllRead', 'all', allInboxForRead);
  await waitForInboxBadge(0);
  const allReadInbox = await readInbox(contexts[1]);
  assert.equal(allReadInbox.unreadCount, 0);
  assert.ok(allReadInbox.items.every(({ read }) => read));

  const unreadBeforeArchiving = await addInboxComment('이미 읽은 알림을 보관할 때 남아야 할 새 답글', mutedInboxRoot.id);
  const [archiveReadListing] = await Promise.all([waitForActiveInboxList(inboxPage, 'all'), inboxPage.reload()]);
  const archiveReadSnapshot = await inboxListFromResponse(archiveReadListing);
  const preservedNotice = inboxEntry(archiveReadSnapshot, unreadBeforeArchiving);
  assert.ok(preservedNotice && !preservedNotice.read);
  const preservedInboxRow = inboxRow(preservedNotice.id);
  await preservedInboxRow.waitFor();
  await applyInboxBulk(inboxPage, 'archiveRead', 'all', archiveReadSnapshot);
  await replyInboxRow.waitFor({ state: 'hidden' });
  await preservedInboxRow.waitFor();
  await waitForInboxBadge(1);
  const afterArchiveRead = await readInbox(contexts[1]);
  assert.deepEqual(afterArchiveRead.items.map(({ id }) => id), [preservedNotice.id]);
  assert.equal(inboxEntry(await readInbox(contexts[1], 'archived'), mentionInboxReply)?.archived, true);

  const [archiveAllListing] = await Promise.all([waitForActiveInboxList(inboxPage, 'all'), inboxPage.reload()]);
  const archiveAllSnapshot = await inboxListFromResponse(archiveAllListing);
  await preservedInboxRow.waitFor();
  await applyInboxBulk(inboxPage, 'archiveAll', 'all', archiveAllSnapshot);
  await preservedInboxRow.waitFor({ state: 'hidden' });
  await waitForInboxBadge(0);
  assert.deepEqual((await readInbox(contexts[1])).items, []);
  await inboxFilter('archived').click();
  await preservedInboxRow.waitFor();
  await replyInboxRow.waitFor();
  assert.equal(await preservedInboxRow.getAttribute('data-inbox-read'), 'false');
  await setInboxStatus('restore', { archived: false });
  await replyInboxRow.waitFor({ state: 'hidden' });
  await inboxFilter('active').click();
  await replyInboxRow.waitFor();
  assert.equal(inboxEntry(await readInbox(contexts[1]), mentionInboxReply)?.read, true);
  console.log('Verified: Inbox lists eligible discussion events with exact reply links, per-event read and archive state, and current page permissions');
  console.log('Verified: Inbox groups can fold, type filters preserve delivery and the global count, and scoped bulk actions and restore preserve read status');

  await setInboxStatus('unread', { read: false });
  const dockViewport = { width: 1500, height: 900 };
  const dockContext = await browser.newContext({ locale: 'ko-KR', viewport: dockViewport });
  await dockContext.addCookies(await contexts[1].cookies());
  const dockPage = await createReceiptReaderPage(dockContext);
  const inboxUnderlyingDoc = `${origin}/doc`;
  await dockPage.goto(inboxUnderlyingDoc);
  await dockPage.locator('.quilt-editable').first().waitFor();
  await inboxNav(dockPage).click();
  await dockPage.waitForURL(`${origin}/inbox`);
  assert.equal(await inboxDockToggle(dockPage).getAttribute('aria-pressed'), 'false');
  await inboxDockToggle(dockPage).click();
  await dockPage.waitForURL(inboxUnderlyingDoc);
  await dockedInbox(dockPage).waitFor();
  await dockPage.locator('.quilt-editable').first().waitFor();
  assert.equal(await inboxDockToggle(dockPage).getAttribute('aria-pressed'), 'true');
  await inboxNav(dockPage).click();
  await dockedInbox(dockPage).waitFor({ state: 'hidden' });
  await inboxNav(dockPage).click();
  await dockPage.waitForFunction(() => document.activeElement?.hasAttribute('data-inbox-docked'));
  assert.equal(dockPage.url(), inboxUnderlyingDoc);
  const dockReply = dockedInbox(dockPage).locator(`[data-inbox-item="${replyNotice.id}"]`);
  await dockReply.and(dockPage.locator('[data-inbox-read="false"]')).waitFor();
  const [clickedDockedReply] = await waitForInboxPatch(() => dockReply.locator('[data-inbox-open]').click(), dockPage);
  assert.equal(clickedDockedReply.ok(), true, await clickedDockedReply.text());
  assert.deepEqual(clickedDockedReply.request().postDataJSON(), { read: true });
  const dockedReplyUrl = `${origin}${expectedInboxLink}`;
  await dockPage.waitForURL(dockedReplyUrl);
  const { target: dockedReplyTarget } = await expectedCommentLinkTarget(dockPage, mentionInboxReply.id, mutedInboxRoot.id);
  await dockedReplyTarget.getByText(mentionInboxReply.text, { exact: true }).waitFor();
  await dockReply.and(dockPage.locator('[data-inbox-read="true"]')).waitFor();
  assert.equal(inboxEntry(await readInbox(contexts[1]), mentionInboxReply)?.read, true);
  await chooseInboxKind('discussion', dockPage);
  await dockReply.waitFor({ state: 'hidden' });
  assert.equal(dockPage.url(), dockedReplyUrl);
  await chooseInboxKind('all', dockPage);
  await dockReply.waitFor();
  await inboxFilter('unread', dockPage).click();
  await dockReply.waitFor({ state: 'hidden' });
  await inboxFilter('active', dockPage).click();
  await dockReply.waitFor();
  assert.equal(dockPage.url(), dockedReplyUrl);
  await chooseInboxKind('mention', dockPage);
  await dockPage.reload();
  await dockReply.waitFor();
  assert.equal(await inboxKind(dockPage).inputValue(), 'mention');
  await expectedCommentLinkTarget(dockPage, mentionInboxReply.id, mutedInboxRoot.id);
  await dockPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-docked.png'), fullPage: true });

  await dockedInbox(dockPage).locator('[data-inbox-pane-close]').click();
  await dockedInbox(dockPage).waitFor({ state: 'hidden' });
  assert.equal(dockPage.url(), dockedReplyUrl);
  await inboxNav(dockPage).click();
  await dockReply.waitFor();
  assert.equal(await inboxDockToggle(dockPage).getAttribute('aria-pressed'), 'true');

  await dockPage.setViewportSize({ width: 850, height: dockViewport.height });
  await dockedInbox(dockPage).waitFor({ state: 'hidden' });
  assert.equal(dockPage.url(), dockedReplyUrl);
  await inboxNav(dockPage).click();
  await dockPage.waitForURL(`${origin}/inbox`);
  await inboxRow(replyNotice.id, dockPage).waitFor();
  assert.equal(await inboxDockToggle(dockPage).count(), 0);
  await dockPage.setViewportSize(dockViewport);
  await dockPage.goBack();
  await dockPage.waitForURL(dockedReplyUrl);
  await dockReply.waitFor();
  await chooseInboxKind('all', dockPage);
  await inboxDockToggle(dockPage).click();
  await dockedInbox(dockPage).waitFor({ state: 'hidden' });
  const peekInbox = dockPage.locator('[data-inbox-peek]');
  await peekInbox.waitFor();
  assert.equal(await inboxDockToggle(dockPage).getAttribute('aria-pressed'), 'false');
  await peekInbox.locator(`[data-inbox-item="${replyNotice.id}"]`).waitFor();
  await dockPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-peek.png'), fullPage: true });
  await dockPage.mouse.click(dockViewport.width - 40, 600);
  await peekInbox.waitFor({ state: 'hidden' });
  assert.equal(dockPage.url(), dockedReplyUrl);
  await dockPage.reload();
  await expectedCommentLinkTarget(dockPage, mentionInboxReply.id, mutedInboxRoot.id);
  assert.equal(await dockedInbox(dockPage).count(), 0);
  await inboxNav(dockPage).click();
  await peekInbox.waitFor();
  await inboxNav(dockPage).click();
  await peekInbox.waitFor({ state: 'hidden' });
  assert.equal(dockPage.url(), dockedReplyUrl);

  const activityPage = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '팀에서 함께 확인하는 작업 기록', type: 'doc', scope: 'team', teamId: 'team',
  });
  const activityUrl = `${origin}/${activityPage.id}`;
  const activityBody = '공동 팀 문서에 브라우저에서 저장한 변경입니다.';
  const activityWriter = await createReceiptReaderPage(contexts[0]);
  await activityWriter.goto(activityUrl);
  await activityWriter.locator('.document-presence[data-state="saved"]').waitFor();
  await activityWriter.locator('.quilt-editable').first().click();
  await activityWriter.keyboard.insertText(activityBody);
  await activityWriter.getByText(activityBody, { exact: true }).waitFor();
  await activityWriter.locator('.document-presence[data-state="saved"]').waitFor();
  const { comment: activityComment } = await requestOrdinaryDoc<{ comment: Comment }>(
    `/api/comments/${activityPage.id}`, 'POST', { text: '특정 사람에게 알리지 않은 팀 문서 댓글입니다.' },
  );
  const { comment: revokedWorkspaceComment } = await requestOrdinaryDoc<{ comment: Comment }>(
    `/api/comments/${revokedInboxDoc.id}`, 'POST', { text: '공유 철회 뒤 비공개 페이지에 남긴 댓글입니다.' },
  );
  await activityWriter.close();

  const otherActivityWorkspace = linkMetadata.workspaceId;
  assert.ok(otherActivityWorkspace && otherActivityWorkspace !== sharedWorkspace.id);
  const otherActivityResponse = await contexts[0].request.post(`${origin}/api/pages`, {
    headers: { 'X-Workspace-Id': otherActivityWorkspace },
    data: { title: '다른 워크스페이스의 활동 기록', type: 'doc', scope: 'personal' },
  });
  assert.equal(otherActivityResponse.ok(), true, await otherActivityResponse.text());
  const otherActivityPage = await otherActivityResponse.json() as Page;
  const workspaceUpdatesPath = '/api/inbox/workspace-updates';
  type WorkspaceUpdate = {
    id: string;
    pageId: string;
    pageTitle: string;
    kind: 'pageCreated' | 'pageEdited' | 'databaseEdited' | 'commentPosted' | 'pageMoved' | 'pageSharingChanged';
    authorName: string;
    commentId?: string;
    rootId?: string;
  };
  type WorkspaceUpdates = { items: WorkspaceUpdate[]; nextCursor: string | null; unreadCount: number };
  const readWorkspaceUpdates = async (context: BrowserContext, workspaceId = sharedWorkspace.id) => {
    const response = await context.request.get(`${origin}${workspaceUpdatesPath}`, { headers: { 'X-Workspace-Id': workspaceId } });
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as WorkspaceUpdates;
  };
  const ownerPrimaryActivity = await readWorkspaceUpdates(contexts[0]);
  assert.ok(ownerPrimaryActivity.items.some(({ commentId }) => commentId === revokedWorkspaceComment.id));
  assert.equal(ownerPrimaryActivity.items.some(({ pageId }) => pageId === otherActivityPage.id), false);
  const ownerOtherActivity = await readWorkspaceUpdates(contexts[0], otherActivityWorkspace);
  assert.ok(ownerOtherActivity.items.some(({ pageId, kind }) => pageId === otherActivityPage.id && kind === 'pageCreated'));
  assert.equal(ownerOtherActivity.items.some(({ pageId }) => pageId === activityPage.id), false);
  const personalBeforeActivity = await readInbox(contexts[1]);
  assert.equal(personalBeforeActivity.items.some(({ pageId }) => pageId === activityPage.id), false);

  await dockPage.goto(`${origin}/inbox`);
  const [activityFeedResponse] = await Promise.all([
    dockPage.waitForResponse((entry) => new URL(entry.url()).pathname === workspaceUpdatesPath &&
      entry.request().method() === 'GET' && entry.request().headers()['x-workspace-id'] === sharedWorkspace.id),
    inboxFilter('workspace', dockPage).click(),
  ]);
  assert.equal(activityFeedResponse.ok(), true, await activityFeedResponse.text());
  await dockPage.waitForURL((url) => url.pathname === '/inbox' && url.searchParams.get('status') === 'workspace');
  assert.equal(new URL(dockPage.url()).searchParams.has('kind'), false);
  const memberActivity = await activityFeedResponse.json() as WorkspaceUpdates;
  assert.equal(memberActivity.unreadCount, personalBeforeActivity.unreadCount);
  assert.ok(memberActivity.items.every(({ pageId }) => pageId !== revokedInboxDoc.id && pageId !== otherActivityPage.id));
  const pageEditActivity = memberActivity.items.find(({ pageId, kind }) => pageId === activityPage.id && kind === 'pageEdited');
  const pageCommentActivity = memberActivity.items.find(({ commentId }) => commentId === activityComment.id);
  assert.ok(pageEditActivity && pageCommentActivity);
  assert.equal(pageEditActivity.pageTitle, activityPage.title);
  assert.equal(pageEditActivity.authorName, 'Owner');
  assert.equal(pageCommentActivity.kind, 'commentPosted');
  assert.equal(pageCommentActivity.authorName, pageEditActivity.authorName);
  assert.equal(pageCommentActivity.rootId, activityComment.id);
  assert.equal('read' in pageEditActivity, false);
  assert.equal('text' in pageCommentActivity, false);
  const workspaceUpdate = (update: WorkspaceUpdate) => dockPage.locator(`[data-workspace-update="${update.id}"]`);
  await workspaceUpdate(pageEditActivity).waitFor();
  const activityOpen = workspaceUpdate(pageEditActivity).locator('[data-workspace-update-open]');
  assert.equal(await activityOpen.getAttribute('href'), `/${activityPage.id}`);
  const commentActivityOpen = workspaceUpdate(pageCommentActivity).locator('[data-workspace-update-open]');
  assert.equal(await commentActivityOpen.getAttribute('href'), `/${activityPage.id}?comment=${activityComment.id}`);
  await commentActivityOpen.getByText(pageEditActivity.authorName, { exact: true }).waitFor();
  assert.equal(await inboxKind(dockPage).count(), 0);
  assert.equal(await dockPage.locator('[data-inbox-bulk-menu], [data-inbox-action]').count(), 0);
  await waitForInboxBadge(personalBeforeActivity.unreadCount, dockPage);
  await dockPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-activity.png'), fullPage: true });
  await activityOpen.click();
  await dockPage.waitForURL(activityUrl);
  await dockPage.getByText(activityBody, { exact: true }).waitFor();
  await inboxNav(dockPage).click();
  await peekInbox.waitFor();
  await workspaceUpdate(pageEditActivity).waitFor();
  await inboxDockToggle(dockPage).click();
  await dockedInbox(dockPage).waitFor();
  await dockPage.reload();
  await workspaceUpdate(pageEditActivity).waitFor();
  assert.equal(dockPage.url(), activityUrl);
  await inboxFilter('active', dockPage).click();
  await inboxKind(dockPage).waitFor();
  await dockPage.locator('[data-inbox-bulk-menu]').waitFor();
  assert.equal(dockPage.url(), activityUrl);
  await waitForInboxBadge(personalBeforeActivity.unreadCount, dockPage);
  assert.deepEqual(await readInbox(contexts[1]), personalBeforeActivity);
  await dockContext.close();
  await inboxPage.reload();
  await replyInboxRow.waitFor();
  console.log('Verified: docked Inbox keeps document and exact comment routes open through real reads, filters, reload and narrow fallback');
  console.log('Verified: workspace activity shows real team edits and comments without personal delivery, scopes ACL and workspace, and preserves dock and personal receipts');

  const beforeReactionInbox = await readInbox(contexts[1]);
  const reactionNoticeForReply = (listing: InboxListing) =>
    listing.items.find(({ commentId, kind, emoji }) =>
      commentId === participationInboxReply.id && kind === 'reaction' && emoji === '👍');
  assert.equal(reactionNoticeForReply(beforeReactionInbox), undefined);
  const inboxReactionThreadMutePath = `${origin}${inboxCommentsPath}/${defaultInboxRoot.id}/mute`;
  const mutedReactionThread = await contexts[1].request.put(inboxReactionThreadMutePath, {
    headers: inboxWorkspaceHeaders, data: { muted: true },
  });
  assert.equal(mutedReactionThread.ok(), true, await mutedReactionThread.text());
  assert.deepEqual(await mutedReactionThread.json(), { success: true, muted: true });
  const reactionWriterPage = await createReceiptReaderPage(contexts[0]);
  await reactionWriterPage.goto(`${origin}/${workspaceInboxDoc.id}`);
  await reactionWriterPage.bringToFront();
  const reactionWriterPanel = await openOrdinaryCommentPanel(reactionWriterPage);
  const reactionThread = commentPanelThread(reactionWriterPanel, defaultInboxRoot.id);
  await reactionThread.locator('button.thread-reply-toggle').click();
  const reactableReply = commentMessage(reactionThread, participationInboxReply.id);
  await reactableReply.getByText(participationInboxReply.text, { exact: true }).waitFor();
  const replyReaction = reactableReply.locator('button.thread-reaction').filter({ hasText: '👍' });
  const chooseReplyReaction = async () => {
    await reactableReply.hover();
    await reactableReply.getByRole('button', { name: '이모지 추가', exact: true }).click();
    const emojiPicker = reactionWriterPage.locator('.emoji-picker');
    await emojiPicker.locator('.emoji-picker-search').fill('👍');
    await emojiPicker.getByRole('button', { name: '👍', exact: true }).click();
  };
  const changeReplyReaction = async (action: () => Promise<void>, added: boolean) => {
    const [response] = await Promise.all([
      reactionWriterPage.waitForResponse((entry) =>
        entry.url() === `${origin}${inboxCommentsPath}/${participationInboxReply.id}/react` && entry.request().method() === 'PUT'),
      action(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { emoji: '👍' });
    const { comment } = await response.json() as { comment: Comment };
    assert.equal(comment.id, participationInboxReply.id);
    assert.equal(comment.reactions.some(({ emoji, userId }) => emoji === '👍' && userId === 'owner'), added);
  };
  await changeReplyReaction(chooseReplyReaction, true);
  await replyReaction.waitFor();
  const memberReactionInbox = await readInbox(contexts[1]);
  const firstReactionNotice = reactionNoticeForReply(memberReactionInbox);
  assert.ok(firstReactionNotice);
  assert.equal(firstReactionNotice.pageId, workspaceInboxDoc.id);
  assert.equal(firstReactionNotice.rootId, defaultInboxRoot.id);
  assert.equal(firstReactionNotice.text, participationInboxReply.text);
  assert.equal(firstReactionNotice.read, false);
  assert.equal(memberReactionInbox.unreadCount, beforeReactionInbox.unreadCount + 1);
  assert.equal(reactionNoticeForReply(await readInbox(contexts[0])), undefined);

  await inboxPage.bringToFront();
  const mentionInboxWithReaction = await chooseInboxKind('mention');
  await replyInboxRow.waitFor();
  assert.equal(reactionNoticeForReply(mentionInboxWithReaction), undefined);
  assert.equal(await inboxRow(firstReactionNotice.id).count(), 0);
  assert.equal(mentionInboxWithReaction.unreadCount, memberReactionInbox.unreadCount);
  await waitForInboxBadge(memberReactionInbox.unreadCount);
  const discussionInboxWithReaction = await chooseInboxKind('discussion');
  assert.equal(reactionNoticeForReply(discussionInboxWithReaction)?.id, firstReactionNotice.id);
  assert.equal(discussionInboxWithReaction.unreadCount, memberReactionInbox.unreadCount);
  const reactionInboxRow = inboxRow(firstReactionNotice.id);
  await reactionInboxRow.waitFor();
  assert.equal(await reactionInboxRow.getAttribute('data-inbox-item-kind'), 'reaction');
  assert.equal(await reactionInboxRow.locator('[data-inbox-reaction-emoji]').innerText(), '👍');
  assert.equal(await reactionInboxRow.locator('[data-inbox-item-text]').innerText(), participationInboxReply.text);
  const reactionInboxLink = reactionInboxRow.locator('[data-inbox-open]');
  const reactionTargetPath = `/${workspaceInboxDoc.id}?comment=${participationInboxReply.id}`;
  assert.equal(await reactionInboxLink.getAttribute('href'), reactionTargetPath);
  await inboxPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-reaction.png'), fullPage: true });
  const [openedReactionNotice] = await Promise.all([
    inboxPage.waitForResponse((entry) =>
      entry.url() === `${origin}/api/inbox/${firstReactionNotice.id}` && entry.request().method() === 'PATCH'),
    reactionInboxLink.click(),
  ]);
  assert.equal(openedReactionNotice.ok(), true, await openedReactionNotice.text());
  assert.deepEqual(openedReactionNotice.request().postDataJSON(), { read: true });
  await inboxPage.waitForURL(`${origin}${reactionTargetPath}`);
  const { target: reactionNoticeTarget } = await expectedCommentLinkTarget(inboxPage, participationInboxReply.id, defaultInboxRoot.id);
  await reactionNoticeTarget.getByText(participationInboxReply.text, { exact: true }).waitFor();
  assert.equal(reactionNoticeForReply(await readInbox(contexts[1]))?.read, true);

  await reactionWriterPage.bringToFront();
  await changeReplyReaction(() => replyReaction.click(), false);
  await replyReaction.waitFor({ state: 'hidden' });
  const afterReactionUndo = await readInbox(contexts[1]);
  assert.equal(reactionNoticeForReply(afterReactionUndo), undefined);
  assert.equal(afterReactionUndo.unreadCount, beforeReactionInbox.unreadCount);
  await inboxPage.bringToFront();
  const [reactionInboxAfterUndo] = await Promise.all([
    waitForActiveInboxList(inboxPage, 'discussion'),
    inboxNav().click(),
  ]);
  assert.equal(reactionNoticeForReply(await inboxListFromResponse(reactionInboxAfterUndo)), undefined);
  await reactionInboxRow.waitFor({ state: 'hidden' });

  await reactionWriterPage.bringToFront();
  await changeReplyReaction(chooseReplyReaction, true);
  const afterReactionReadd = await readInbox(contexts[1]);
  const replacementReaction = reactionNoticeForReply(afterReactionReadd);
  assert.ok(replacementReaction);
  assert.notEqual(replacementReaction.id, firstReactionNotice.id);
  assert.equal(replacementReaction.read, false);
  assert.equal(afterReactionReadd.unreadCount, beforeReactionInbox.unreadCount + 1);
  assert.equal(reactionNoticeForReply(await readInbox(contexts[0])), undefined);
  await reactionWriterPage.close();
  await inboxPage.bringToFront();
  await inboxPage.reload();
  await inboxRow(replacementReaction.id).waitFor();
  await waitForInboxBadge(afterReactionReadd.unreadCount);
  const restoredReactionThread = await contexts[1].request.put(inboxReactionThreadMutePath, {
    headers: inboxWorkspaceHeaders, data: { muted: false },
  });
  assert.equal(restoredReactionThread.ok(), true, await restoredReactionThread.text());
  await chooseInboxKind('all');
  console.log('Verified: emoji picker reactions notify the exact reply author, appear in Discussion, and retract or renew with the reaction');

  const accessNoticeDoc = await requestOrdinaryDoc<Page>('/api/pages', 'POST', {
    title: '접근 권한 알림 검증', type: 'doc', scope: 'personal',
  });
  const accessNoticeBody = '접근 권한 알림에서 열어야 할 페이지의 본문입니다.';
  await requestOrdinaryDoc(`/api/pages/${accessNoticeDoc.id}/content`, 'PUT', {
    content: JSON.stringify([{
      id: 'access-notice-body', type: 'paragraph', props: {}, children: [],
      content: [{ type: 'text', text: accessNoticeBody, styles: {} }],
    }]),
  });
  const accessNotices = (listing: InboxListing) => listing.items.filter(({ kind, pageId }) =>
    kind === 'pageShare' && pageId === accessNoticeDoc.id);
  const beforeAccessNotice = await readInbox(contexts[1]);
  assert.deepEqual(accessNotices(beforeAccessNotice), []);
  const accessOwnerPage = await createReceiptReaderPage(contexts[0]);
  const accessPagePath = `/${accessNoticeDoc.id}`;
  const accessGrantEndpoint = `${origin}/api/pages/${accessNoticeDoc.id}/sharing/people`;
  await accessOwnerPage.goto(`${origin}${accessPagePath}`);
  await accessOwnerPage.getByText(accessNoticeBody, { exact: true }).waitFor();
  await accessOwnerPage.getByRole('button', { name: '공유', exact: true }).click();
  const accessShareDialog = accessOwnerPage.getByRole('dialog', { name: '공유', exact: true });
  const accessMemberPermission = accessShareDialog.getByRole('combobox', {
    name: 'member@example.test의 권한', exact: true,
  });
  const shareAccessDocWithMember = async (message?: string) => {
    await accessOwnerPage.bringToFront();
    await accessShareDialog.getByRole('textbox', { name: '초대할 이메일', exact: true }).fill('member@example.test');
    await accessShareDialog.getByRole('combobox', { name: '초대 권한', exact: true }).selectOption('view');
    if (message) await accessShareDialog.locator('textarea[data-page-invite-message]').fill(message);
    const [response] = await Promise.all([
      accessOwnerPage.waitForResponse((entry) => entry.url() === accessGrantEndpoint && entry.request().method() === 'POST'),
      accessShareDialog.getByRole('button', { name: '초대', exact: true }).click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    const grant = response.request().postDataJSON() as { email: string; permission: string; message?: string };
    assert.equal(grant.email, 'member@example.test');
    assert.equal(grant.permission, 'view');
    assert.equal(grant.message ?? '', message ?? '');
    await accessMemberPermission.locator('option[value="view"]:checked').waitFor({ state: 'attached' });
  };
  const sharedAccessMessage = '검토하면서 필요한 내용이 있으면 알려주세요.';
  await shareAccessDocWithMember(sharedAccessMessage);
  const afterAccessGrant = await readInbox(contexts[1]);
  const [firstAccessNotice] = accessNotices(afterAccessGrant);
  assert.equal(accessNotices(afterAccessGrant).length, 1);
  assert.ok(firstAccessNotice);
  assert.equal(firstAccessNotice.pageTitle, accessNoticeDoc.title);
  assert.equal(firstAccessNotice.authorName, 'Owner');
  assert.equal(firstAccessNotice.rootId, null);
  assert.equal(firstAccessNotice.commentId, null);
  assert.equal(firstAccessNotice.text, sharedAccessMessage);
  assert.equal(firstAccessNotice.read, false);
  assert.equal(afterAccessGrant.unreadCount, beforeAccessNotice.unreadCount + 1);
  assert.deepEqual(accessNotices(await readInbox(contexts[0])), []);

  await inboxPage.bringToFront();
  const accessFiltered = await chooseInboxKind('access');
  assert.ok(accessFiltered.items.every(({ kind }) => kind === 'pageShare'));
  assert.equal(accessNotices(accessFiltered)[0]?.id, firstAccessNotice.id);
  assert.equal(accessFiltered.unreadCount, afterAccessGrant.unreadCount);
  await waitForInboxBadge(afterAccessGrant.unreadCount);
  const firstAccessRow = inboxRow(firstAccessNotice.id);
  await firstAccessRow.waitFor();
  assert.equal(await firstAccessRow.getAttribute('data-inbox-item-kind'), 'pageShare');
  assert.equal(await firstAccessRow.locator('[data-inbox-item-kind-label]').innerText(), '나에게 페이지를 공유함');
  assert.equal(await firstAccessRow.locator('[data-inbox-share-note]').innerText(), sharedAccessMessage);
  assert.equal(await firstAccessRow.locator('[data-inbox-item-text]').count(), 0);
  const accessOnlyGroup = inboxPage.locator(`[data-inbox-page-group="${accessNoticeDoc.id}"]`);
  assert.equal(await accessOnlyGroup.locator('[data-inbox-page-notifications]').count(), 0);
  const grantedPageLink = firstAccessRow.locator('[data-inbox-open]');
  assert.equal(await grantedPageLink.getAttribute('href'), accessPagePath);
  await inboxPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-page-share.png'), fullPage: true });
  const [openedAccessNotice] = await Promise.all([
    inboxPage.waitForResponse((entry) =>
      entry.url() === `${origin}/api/inbox/${firstAccessNotice.id}` && entry.request().method() === 'PATCH'),
    grantedPageLink.click(),
  ]);
  assert.equal(openedAccessNotice.ok(), true, await openedAccessNotice.text());
  assert.deepEqual(openedAccessNotice.request().postDataJSON(), { read: true });
  await inboxPage.waitForURL(`${origin}${accessPagePath}`);
  await inboxPage.locator('.document-readonly').getByText(accessNoticeBody, { exact: true }).waitFor();
  assert.equal(await inboxPage.locator('[data-comment-link-target]').count(), 0);
  assert.equal(accessNotices(await readInbox(contexts[1]))[0]?.read, true);

  await accessOwnerPage.bringToFront();
  const [updatedAccessGrant] = await Promise.all([
    accessOwnerPage.waitForResponse((entry) => entry.url() === `${accessGrantEndpoint}/member` && entry.request().method() === 'PUT'),
    accessMemberPermission.selectOption('comment'),
  ]);
  assert.equal(updatedAccessGrant.ok(), true, await updatedAccessGrant.text());
  assert.deepEqual(updatedAccessGrant.request().postDataJSON(), { permission: 'comment' });
  const keptAccessNotices = accessNotices(await readInbox(contexts[1]));
  assert.deepEqual(keptAccessNotices.map(({ id, text, read }) => ({ id, text, read })), [
    { id: firstAccessNotice.id, text: sharedAccessMessage, read: true },
  ]);
  await inboxPage.bringToFront();
  await inboxPage.getByRole('button', { name: '댓글', exact: true }).click();
  await inboxPage.locator('.thread-sidebar.open .thread-input-field').waitFor();
  await inboxNav().click();
  await firstAccessRow.waitFor();

  await accessOwnerPage.bringToFront();
  const [revokedAccessGrant] = await Promise.all([
    accessOwnerPage.waitForResponse((entry) => entry.url() === `${accessGrantEndpoint}/member` && entry.request().method() === 'DELETE'),
    accessMemberPermission.selectOption('remove'),
  ]);
  assert.equal(revokedAccessGrant.ok(), true, await revokedAccessGrant.text());
  await accessMemberPermission.waitFor({ state: 'hidden' });
  assert.equal((await contexts[1].request.get(`${origin}/api/pages/${accessNoticeDoc.id}`, {
    headers: inboxWorkspaceHeaders,
  })).status(), 403);
  assert.equal((await contexts[1].request.patch(`${origin}/api/inbox/${firstAccessNotice.id}`, {
    headers: inboxWorkspaceHeaders, data: { read: false },
  })).status(), 404);
  await inboxPage.bringToFront();
  const [accessInboxAfterRevoke] = await Promise.all([waitForActiveInboxList(inboxPage, 'access'), inboxPage.reload()]);
  const revokedAccessInbox = await inboxListFromResponse(accessInboxAfterRevoke);
  assert.deepEqual(accessNotices(revokedAccessInbox), []);
  await firstAccessRow.waitFor({ state: 'hidden' });

  await shareAccessDocWithMember();
  const regrantedAccessInbox = await readInbox(contexts[1]);
  const [regrantedAccessNotice] = accessNotices(regrantedAccessInbox);
  assert.equal(accessNotices(regrantedAccessInbox).length, 1);
  assert.ok(regrantedAccessNotice);
  assert.notEqual(regrantedAccessNotice.id, firstAccessNotice.id);
  assert.equal(regrantedAccessNotice.read, false);
  assert.equal(regrantedAccessNotice.text, null);
  assert.equal(regrantedAccessInbox.unreadCount, revokedAccessInbox.unreadCount + 1);
  assert.deepEqual(accessNotices(await readInbox(contexts[0])), []);
  await accessOwnerPage.close();
  await inboxPage.bringToFront();
  await inboxPage.reload();
  const regrantedAccessRow = inboxRow(regrantedAccessNotice.id);
  await regrantedAccessRow.waitFor();
  assert.equal(await regrantedAccessRow.locator('[data-inbox-share-note], [data-inbox-item-text]').count(), 0);
  await waitForInboxBadge(regrantedAccessInbox.unreadCount);
  await chooseInboxKind('all');
  await inboxPage.close();
  console.log('Verified: actual page sharing creates an Access notice with its note, opens the exact page, preserves identity on role change, and renews only after revocation');

  const requestTargetWorkspace = linkMetadata.workspaceId;
  assert.ok(requestTargetWorkspace && requestTargetWorkspace !== sharedWorkspace.id);
  const targetWorkspaceHeaders = { 'X-Workspace-Id': requestTargetWorkspace };
  const requestAsAccessManager = async <T>(path: string, method: string, data?: unknown) => {
    const response = await contexts[0].request.fetch(`${origin}${path}`, {
      method, headers: targetWorkspaceHeaders, ...(data === undefined ? {} : { data }),
    });
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as T;
  };
  const createPrivateAccessRequestDoc = async (title: string, body: string) => {
    const page = await requestAsAccessManager<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal' });
    const path = `/api/pages/${page.id}`;
    await requestAsAccessManager(`${path}/content`, 'PUT', {
      content: JSON.stringify([{
        id: 'access-request-private-body', type: 'paragraph', props: {}, children: [],
        content: [{ type: 'text', text: body, styles: {} }],
      }]),
    });
    return { ...page, body, path, url: `${origin}/${page.id}`, requestPath: `${origin}${path}/access-request` };
  };
  const requestedPrivateDoc = await createPrivateAccessRequestDoc(
    '접근을 요청하는 비공개 문서', '승인을 받은 뒤에만 열 수 있는 실제 비공개 본문입니다.',
  );
  const requesterPage = await createReceiptReaderPage(contexts[1]);
  await requesterPage.goto(`${origin}/doc`);
  await requesterPage.waitForFunction(() => document.querySelector('.sidebar-title')?.textContent === '협업 워크스페이스');
  assert.equal((await contexts[1].request.get(`${origin}/api/workspaces/${requestTargetWorkspace}`)).status(), 403);
  const requesterStatus = (status: 'available' | 'pending' | 'declined') =>
    requesterPage.locator(`[data-access-request-status="${status}"]`);
  const confirmPrivateAccessDenied = async (doc: Awaited<ReturnType<typeof createPrivateAccessRequestDoc>>) => {
    assert.equal((await contexts[1].request.get(`${origin}${doc.path}`)).status(), 403);
    assert.equal(await requesterPage.getByText(doc.body, { exact: true }).count(), 0);
  };
  const submitPageAccessRequest = async (doc: Awaited<ReturnType<typeof createPrivateAccessRequestDoc>>, message?: string) => {
    await requesterPage.goto(doc.url);
    await requesterPage.locator('[data-page-access-request]').waitFor();
    await requesterStatus('available').waitFor();
    await confirmPrivateAccessDenied(doc);
    if (message) await requesterPage.locator('[data-access-request-message]').fill(message);
    const [response] = await Promise.all([
      requesterPage.waitForResponse((entry) => entry.url() === doc.requestPath && entry.request().method() === 'POST'),
      requesterPage.locator('[data-access-request-submit]').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    const sentRequest = response.request().postDataJSON() as { message?: string } | null;
    assert.equal(sentRequest?.message ?? '', message ?? '');
    const saved = await response.json() as { status: string; requestId: string };
    assert.equal(saved.status, 'pending');
    assert.ok(saved.requestId);
    await requesterStatus('pending').waitFor();
    await confirmPrivateAccessDenied(doc);
    return saved;
  };
  const inboxAccessRequests = (inbox: InboxListing, pageId: string) =>
    inbox.items.filter(({ kind, pageId: source }) => kind === 'pageAccessRequest' && source === pageId);
  const readManagerInbox = () => readInbox(contexts[0], 'active', requestTargetWorkspace);
  const ownerInboxBeforeRequest = await readManagerInbox();
  const originalRequestMessage = '협업에 필요한 내용을 확인하고 싶습니다.';
  const pendingPageRequest = await submitPageAccessRequest(requestedPrivateDoc, originalRequestMessage);
  await requesterPage.screenshot({ path: join(root, '.playwright-mcp/page-access-request-pending.png'), fullPage: true });
  await requesterPage.reload();
  await requesterStatus('pending').waitFor();
  await confirmPrivateAccessDenied(requestedPrivateDoc);
  const repeatedPageRequest = await contexts[1].request.post(requestedPrivateDoc.requestPath, {
    headers: inboxWorkspaceHeaders,
    data: { message: '이미 접수된 요청에 새 알림을 만들지 않는 메시지' },
  });
  assert.equal(repeatedPageRequest.ok(), true, await repeatedPageRequest.text());
  assert.deepEqual(await repeatedPageRequest.json(), pendingPageRequest);
  const ownerInboxAfterRequest = await readManagerInbox();
  const [firstRequestNotice] = inboxAccessRequests(ownerInboxAfterRequest, requestedPrivateDoc.id);
  assert.equal(inboxAccessRequests(ownerInboxAfterRequest, requestedPrivateDoc.id).length, 1);
  assert.ok(firstRequestNotice);
  assert.equal(firstRequestNotice.requestId, pendingPageRequest.requestId);
  assert.equal(firstRequestNotice.requestStatus, 'pending');
  assert.equal(firstRequestNotice.text, originalRequestMessage);
  assert.equal(firstRequestNotice.commentId, null);
  assert.equal(firstRequestNotice.rootId, null);
  assert.equal(firstRequestNotice.read, false);
  assert.equal(ownerInboxAfterRequest.unreadCount, ownerInboxBeforeRequest.unreadCount + 1);
  assert.deepEqual(inboxAccessRequests(await readInbox(contexts[1]), requestedPrivateDoc.id), []);
  assert.equal((await contexts[1].request.patch(`${origin}/api/access-requests/${pendingPageRequest.requestId}`, {
    headers: inboxWorkspaceHeaders, data: { decision: 'approve', permission: 'view' },
  })).status(), 404);
  await confirmPrivateAccessDenied(requestedPrivateDoc);

  const accessManagerPage = await createReceiptReaderPage(contexts[0]);
  await accessManagerPage.goto(requestedPrivateDoc.url);
  await accessManagerPage.getByText(requestedPrivateDoc.body, { exact: true }).waitFor();
  await inboxNav(accessManagerPage).click();
  await chooseInboxKind('access', accessManagerPage, requestTargetWorkspace);
  const firstRequestRow = inboxRow(firstRequestNotice.id, accessManagerPage);
  await firstRequestRow.locator('[data-inbox-request-status="pending"]').waitFor();
  assert.equal(await firstRequestRow.getAttribute('data-inbox-item-kind'), 'pageAccessRequest');
  assert.equal(await firstRequestRow.locator('[data-inbox-access-request-note]').innerText(), originalRequestMessage);
  assert.equal(await firstRequestRow.locator('select[data-inbox-request-role]').inputValue(), 'view');
  await waitForInboxBadge(ownerInboxAfterRequest.unreadCount, accessManagerPage);
  await accessManagerPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-access-request.png'), fullPage: true });
  const decidePageAccessRequest = async (row: Locator, id: string, decision: 'approve' | 'decline', permission: 'view' | 'edit' = 'view') => {
    const [response] = await Promise.all([
      accessManagerPage.waitForResponse((entry) =>
        entry.url() === `${origin}/api/access-requests/${id}` && entry.request().method() === 'PATCH'),
      row.locator(`[data-inbox-request-${decision}]`).click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.equal(response.request().headers()['x-workspace-id'], requestTargetWorkspace);
    assert.deepEqual(response.request().postDataJSON(), decision === 'approve' ? { decision, permission } : { decision });
    const status = decision === 'approve' ? 'approved' : 'declined';
    assert.deepEqual(await response.json(), { success: true, status });
    await row.locator(`[data-inbox-request-status="${status}"]`).waitFor();
  };
  await decidePageAccessRequest(firstRequestRow, pendingPageRequest.requestId, 'approve');
  const approvedPageAccess = await contexts[1].request.get(`${origin}${requestedPrivateDoc.path}`, { headers: targetWorkspaceHeaders });
  assert.equal(approvedPageAccess.ok(), true, await approvedPageAccess.text());
  const grantedPage = await approvedPageAccess.json() as { permission: string; content: string };
  assert.equal(grantedPage.permission, 'view');
  assert.ok(grantedPage.content.includes(requestedPrivateDoc.body));
  assert.equal(inboxAccessRequests(await readManagerInbox(), requestedPrivateDoc.id)[0]?.requestStatus, 'approved');

  await requesterPage.bringToFront();
  await requesterPage.locator('.document-readonly').getByText(requestedPrivateDoc.body, { exact: true }).waitFor();
  assert.equal(requesterPage.url(), requestedPrivateDoc.url);
  await requesterPage.waitForFunction(() => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트');
  await inboxNav(requesterPage).click();
  const accessGrantInbox = await chooseInboxKind('access', requesterPage, requestTargetWorkspace);
  const grantedNotices = accessGrantInbox.items.filter(({ kind, pageId }) => kind === 'pageShare' && pageId === requestedPrivateDoc.id);
  assert.equal(grantedNotices.length, 1);
  const grantedRequestRow = inboxRow(grantedNotices[0].id, requesterPage);
  const grantedRequestLink = grantedRequestRow.locator('[data-inbox-open]');
  assert.equal(await grantedRequestLink.getAttribute('href'), `/${requestedPrivateDoc.id}`);
  const [openedRequestGrant] = await Promise.all([
    requesterPage.waitForResponse((entry) =>
      entry.url() === `${origin}/api/inbox/${grantedNotices[0].id}` && entry.request().method() === 'PATCH'),
    grantedRequestLink.click(),
  ]);
  assert.equal(openedRequestGrant.ok(), true, await openedRequestGrant.text());
  assert.deepEqual(openedRequestGrant.request().postDataJSON(), { read: true });
  await requesterPage.waitForURL(requestedPrivateDoc.url);
  await requesterPage.locator('.document-readonly').getByText(requestedPrivateDoc.body, { exact: true }).waitFor();

  const editRequestDoc = await createPrivateAccessRequestDoc(
    '편집 권한을 요청하는 문서', '댓글 권한으로 먼저 열 수 있는 별도 문서입니다.',
  );
  await requestAsAccessManager(`${editRequestDoc.path}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'comment',
  });
  const editDocInboxItems = async () => (await readInbox(contexts[1], 'active', requestTargetWorkspace, 'access')).items
    .filter(({ pageId }) => pageId === editRequestDoc.id);
  const originalEditDocItems = await editDocInboxItems();
  assert.deepEqual(originalEditDocItems.map(({ kind }) => kind), ['pageShare']);
  const readRequesterPage = async (path: string) => {
    const response = await contexts[1].request.get(`${origin}${path}`, { headers: targetWorkspaceHeaders });
    assert.equal(response.ok(), true, await response.text());
    return await response.json() as { permission: string; content: string };
  };
  await requesterPage.goto(editRequestDoc.url);
  await requesterPage.locator('.document-readonly').getByText(editRequestDoc.body, { exact: true }).waitFor();
  const writableBody = requesterPage.locator('.quilt-editable[contenteditable="true"]').first();
  assert.equal(await writableBody.count(), 0);
  assert.equal((await readRequesterPage(editRequestDoc.path)).permission, 'comment');
  await requesterPage.locator('.document-presence[data-state="saved"]').waitFor();
  assert.equal((await contexts[1].request.put(`${origin}${editRequestDoc.path}/content`, {
    headers: targetWorkspaceHeaders, data: { content: '[]' },
  })).status(), 404);
  const editRequestUrl = `${editRequestDoc.requestPath}?intent=edit`;
  const editShare = requesterPage.getByRole('dialog', { name: '공유', exact: true });
  const editStatus = (status: string) => editShare.locator(`[data-edit-access-status="${status}"]`);
  const openEditShare = async () => {
    await requesterPage.getByRole('button', { name: '공유', exact: true }).click();
    await editShare.locator('[data-edit-access-request]').waitFor();
  };
  await openEditShare();
  await editShare.locator('[data-edit-access-toggle]').click();
  const [editRequestResponse] = await Promise.all([
    requesterPage.waitForResponse((entry) => entry.url() === editRequestUrl && entry.request().method() === 'POST'),
    editShare.locator('[data-edit-access-submit]').click(),
  ]);
  assert.equal(editRequestResponse.ok(), true, await editRequestResponse.text());
  const editRequest = await editRequestResponse.json() as { status: string; requestId: string };
  assert.equal(editRequest.status, 'pending');
  assert.ok(editRequest.requestId);
  await editStatus('pending').waitFor();
  await requesterPage.screenshot({ path: join(root, '.playwright-mcp/page-edit-access-request-pending.png'), fullPage: true });
  await requesterPage.reload();
  await openEditShare();
  await editStatus('pending').waitFor();
  const duplicateEditRequest = await contexts[1].request.post(editRequestUrl, { headers: targetWorkspaceHeaders, data: {} });
  assert.equal(duplicateEditRequest.ok(), true, await duplicateEditRequest.text());
  assert.deepEqual(await duplicateEditRequest.json(), editRequest);
  const stillCommentOnly = await readRequesterPage(editRequestDoc.path);
  assert.equal(stillCommentOnly.permission, 'comment');
  assert.ok(stillCommentOnly.content.includes(editRequestDoc.body));
  assert.equal(await writableBody.count(), 0);

  await accessManagerPage.reload();
  const editRequests = inboxAccessRequests(await readManagerInbox(), editRequestDoc.id);
  assert.equal(editRequests.length, 1);
  const [editNotice] = editRequests;
  assert.equal(editNotice.requestId, editRequest.requestId);
  assert.equal(editNotice.requestedPermission, 'edit');
  assert.equal(editNotice.requestStatus, 'pending');
  const editRequestRow = inboxRow(editNotice.id, accessManagerPage);
  await editRequestRow.locator('[data-inbox-requested-permission="edit"]').waitFor();
  assert.equal(await editRequestRow.locator('[data-inbox-request-role]').count(), 0);
  await accessManagerPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-edit-access-request.png'), fullPage: true });
  await decidePageAccessRequest(editRequestRow, editRequest.requestId, 'approve', 'edit');

  await requesterPage.bringToFront();
  await writableBody.waitFor();
  assert.equal(requesterPage.url(), editRequestDoc.url);
  assert.equal((await readRequesterPage(editRequestDoc.path)).permission, 'edit');
  assert.equal((await readRequesterPage(requestedPrivateDoc.path)).permission, 'view');
  await editStatus('accessible').waitFor();
  await editShare.locator('.document-share-close').click();
  const approvedEdit = ' 승인 뒤 브라우저에서 저장한 편집입니다.';
  const waitForApprovedEdit = () => requesterPage.waitForFunction((expected) =>
    document.querySelector('.quilt-editable[contenteditable="true"]')?.textContent === expected,
  editRequestDoc.body + approvedEdit);
  await writableBody.click();
  await writableBody.evaluate((surface) => {
    const selection = window.getSelection();
    if (!selection) throw new Error('The editable document has no selection');
    const tail = document.createRange();
    tail.selectNodeContents(surface);
    tail.collapse(false);
    selection.removeAllRanges();
    selection.addRange(tail);
  });
  await requesterPage.keyboard.insertText(approvedEdit);
  await waitForApprovedEdit();
  await requesterPage.locator('.document-presence[data-state="saved"]').waitFor();
  await requesterPage.reload();
  await waitForApprovedEdit();
  const savedEdit = await requestAsAccessManager<{ content: string }>(editRequestDoc.path, 'GET');
  assert.ok(savedEdit.content.includes(approvedEdit.trim()));
  const upgradedEditDocItems = await editDocInboxItems();
  assert.deepEqual(upgradedEditDocItems.filter(({ kind }) => kind === 'pageShare'), originalEditDocItems);
  const editGrantNotices = upgradedEditDocItems.filter(({ kind }) => kind === 'pageEditAccessGranted');
  assert.equal(editGrantNotices.length, 1);
  const [editGrantNotice] = editGrantNotices;
  assert.equal(editGrantNotice.authorName, 'Owner');
  assert.equal(editGrantNotice.read, false);
  assert.equal(editGrantNotice.commentId, null);
  assert.equal(editGrantNotice.rootId, null);
  assert.equal(editGrantNotice.text, null);
  await inboxNav(requesterPage).click();
  const editGrantedRow = inboxRow(editGrantNotice.id, requesterPage);
  await editGrantedRow.waitFor();
  assert.equal(await editGrantedRow.getAttribute('data-inbox-item-kind'), 'pageEditAccessGranted');
  assert.equal(await editGrantedRow.locator('[data-inbox-item-kind-label]').innerText(), '편집 권한 요청을 승인함');
  assert.equal(await editGrantedRow.locator('[data-inbox-open]').getAttribute('href'), `/${editRequestDoc.id}`);
  await requesterPage.screenshot({ path: join(root, '.playwright-mcp/workspace-inbox-edit-access-granted.png'), fullPage: true });
  await requestAsAccessManager(`${editRequestDoc.path}/sharing/people/member`, 'DELETE');
  console.log('Verified: Share requests exact Edit from Comment, preserves other pages, and activates persistent editing in the already open document');

  const declinedPrivateDoc = await createPrivateAccessRequestDoc(
    '승인되지 않은 비공개 문서', '거절된 요청으로 열 수 없는 두 번째 비공개 본문입니다.',
  );
  const secondPageRequest = await submitPageAccessRequest(declinedPrivateDoc);
  assert.equal((await contexts[1].request.patch(`${origin}/api/access-requests/${secondPageRequest.requestId}`, {
    headers: targetWorkspaceHeaders, data: { decision: 'approve', permission: 'view' },
  })).status(), 404);
  await accessManagerPage.reload();
  const secondRequestNotices = inboxAccessRequests(await readManagerInbox(), declinedPrivateDoc.id);
  assert.equal(secondRequestNotices.length, 1);
  const secondRequestNotice = secondRequestNotices[0];
  assert.equal(secondRequestNotice.requestId, secondPageRequest.requestId);
  assert.equal(secondRequestNotice.text, null);
  const secondRequestRow = inboxRow(secondRequestNotice.id, accessManagerPage);
  await secondRequestRow.locator('[data-inbox-request-status="pending"]').waitFor();
  assert.equal(await secondRequestRow.locator('[data-inbox-access-request-note]').count(), 0);
  await decidePageAccessRequest(secondRequestRow, secondPageRequest.requestId, 'decline');
  await requesterPage.reload();
  await requesterStatus('declined').waitFor();
  await confirmPrivateAccessDenied(declinedPrivateDoc);
  assert.equal((await readInbox(contexts[1], 'active', requestTargetWorkspace)).items.some(({ kind, pageId }) =>
    kind === 'pageShare' && pageId === declinedPrivateDoc.id), false);
  await inboxNav(requesterPage).click();
  await chooseInboxKind('all', requesterPage, requestTargetWorkspace);
  await chooseInboxKind('all', accessManagerPage, requestTargetWorkspace);
  await requestAsAccessManager(`${requestedPrivateDoc.path}/sharing/people/member`, 'DELETE');
  await requesterPage.goto(`${origin}/doc`);
  await requesterPage.waitForFunction(() => document.querySelector('.sidebar-title')?.textContent === '협업 워크스페이스');
  assert.equal((await contexts[1].request.get(`${origin}/api/workspaces/${requestTargetWorkspace}`)).status(), 403);
  await requesterPage.close();
  await accessManagerPage.close();
  console.log('Verified: access requests preserve private content, dedupe pending requests, and allow only the approved role after owner action');

  await a.goto(`${origin}/doc`);
  await a.getByText('두 번째 블록', { exact: true }).waitFor();
  assert.equal(await a.locator('.sidebar-title').innerText(), '협업 워크스페이스');
  assert.equal(
    await a.locator('.sidebar').getByText('프로젝트 개인 문서', { exact: true }).count(),
    0,
  );
  await a.locator('.sidebar-header-btn').click();
  await a.getByRole('button', { name: '개인 프로젝트', exact: true }).click();
  await a.reload();
  await a.locator('.home-welcome').waitFor();
  assert.equal(await a.locator('.sidebar-title').innerText(), '개인 프로젝트');
  await a.locator('.sidebar-header-btn').click();
  await a
    .locator('.workspace-account-menu')
    .getByRole('button', { name: '멤버 초대', exact: true })
    .click();
  const management = a.locator('.workspace-settings');
  await management.locator('.workspace-invite-form input:focus').waitFor();
  assert.equal(await management.locator('.workspace-form, .workspace-directory-tools').count(), 0);
  await management
    .getByRole('textbox', { name: '초대할 이메일', exact: true })
    .fill('member@example.test');
  await management.getByRole('button', { name: '멤버 초대', exact: true }).click();
  await management.getByRole('status').waitFor();
  await management.getByRole('button', { name: '취소', exact: true }).click();
  await b.goto(origin);
  await inboxNav(b).click();
  await b.waitForURL(`${origin}/inbox`);
  await inboxKind(b).selectOption('mention');
  await b.waitForURL((url) => url.searchParams.get('kind') === 'mention');
  await inboxFilter('unread', b).click();
  await b.waitForURL((url) => url.searchParams.get('status') === 'unread' && url.searchParams.get('kind') === 'mention');
  await inboxDockToggle(b).click();
  await dockedInbox(b).waitFor();
  await b.locator('.sidebar-header-btn').click();
  await b.getByRole('button', { name: '참여', exact: true }).click();
  await b.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트',
  );
  await dockedInbox(b).waitFor({ state: 'hidden' });
  assert.equal(
    await b.locator('.sidebar').getByText('프로젝트 개인 문서', { exact: true }).count(),
    0,
  );
  const [otherWorkspaceInboxResponse] = await Promise.all([
    b.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/inbox'
      && new URL(entry.url()).searchParams.get('status') === 'active'),
    inboxNav(b).click(),
  ]);
  assert.equal(otherWorkspaceInboxResponse.ok(), true, await otherWorkspaceInboxResponse.text());
  const activeInboxWorkspace = otherWorkspaceInboxResponse.request().headers()['x-workspace-id'];
  assert.ok(activeInboxWorkspace && activeInboxWorkspace !== sharedWorkspace.id);
  const otherWorkspaceInbox = await otherWorkspaceInboxResponse.json() as InboxListing;
  await inboxKind(b).locator('option[value="all"]:checked').waitFor({ state: 'attached' });
  assert.equal(await inboxFilter('active', b).getAttribute('aria-current'), 'page');
  assert.equal(inboxEntry(otherWorkspaceInbox, mentionInboxReply), undefined);
  assert.equal(await inboxRow(replyNotice.id, b).count(), 0);
  assert.deepEqual(accessNotices(otherWorkspaceInbox), []);
  assert.equal(await inboxRow(regrantedAccessNotice.id, b).count(), 0);
  assert.equal(inboxEntry(await readInbox(contexts[1]), mentionInboxReply)?.id, replyNotice.id);
  assert.equal(accessNotices(await readInbox(contexts[1]))[0]?.id, regrantedAccessNotice.id);
  assert.equal((await contexts[1].request.patch(`${origin}/api/inbox/${replyNotice.id}`, {
    headers: { 'X-Workspace-Id': activeInboxWorkspace }, data: { archived: true },
  })).status(), 404);
  await a.goto(origin);
  await a
    .locator('.sidebar-section')
    .filter({ has: a.getByText('공유 페이지', { exact: true }) })
    .locator('.sidebar-section-add')
    .click();
  await a.waitForURL((url) => url.pathname !== '/');
  assert.equal(await a.locator('dialog.page-creation-menu').count(), 0);
  await a.locator('h1.page-title').click();
  await a.locator('textarea.page-title').fill('프로젝트 공유 문서');
  await a.keyboard.press('Enter');
  const sharedDocument = new URL(a.url()).pathname;
  await a.locator('.quilt-editable').first().click();
  await a.keyboard.insertText('워크스페이스 멤버와 공동 편집');
  await a.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"][data-count="1"]') !== null,
  );
  await b.reload();
  await b.locator('.sidebar').getByText('프로젝트 공유 문서', { exact: true }).click();
  await b.getByText('워크스페이스 멤버와 공동 편집', { exact: true }).waitFor();
  const otherWorkspaceMentionResponse = await contexts[0].request.post(`${origin}/api/comments${sharedDocument}`, {
    headers: { 'X-Workspace-Id': activeInboxWorkspace }, data: { text: '개인 프로젝트에서 @member 에게 남긴 알림' },
  });
  assert.equal(otherWorkspaceMentionResponse.ok(), true, await otherWorkspaceMentionResponse.text());
  const { comment: otherWorkspaceMention } = await otherWorkspaceMentionResponse.json() as { comment: Comment };
  const [otherBulkListing] = await Promise.all([waitForActiveInboxList(b, 'all', activeInboxWorkspace), inboxNav(b).click()]);
  const otherBulkSnapshot = await inboxListFromResponse(otherBulkListing);
  const otherBulkNotice = inboxEntry(otherBulkSnapshot, otherWorkspaceMention);
  assert.ok(otherBulkNotice);
  await inboxRow(otherBulkNotice.id, b).waitFor();
  await applyInboxBulk(b, 'archiveAll', 'all', otherBulkSnapshot, activeInboxWorkspace);
  await inboxRow(otherBulkNotice.id, b).waitFor({ state: 'hidden' });
  assert.equal(inboxEntry(await readInbox(contexts[1], 'archived', activeInboxWorkspace), otherWorkspaceMention)?.archived, true);
  const stillInSharedWorkspace = inboxEntry(await readInbox(contexts[1]), mentionInboxReply);
  assert.equal(stillInSharedWorkspace?.id, replyNotice.id);
  assert.equal(stillInSharedWorkspace?.archived, false);
  await a.goto(origin);
  await a.locator('.sidebar-header-btn').click();
  await a.getByRole('button', { name: '설정', exact: true }).click();
  await a
    .locator('.settings-modal')
    .getByRole('button', { name: '워크스페이스 설정', exact: true })
    .click();
  a.once('dialog', (dialog) => void dialog.accept());
  await management
    .locator('.workspace-members li')
    .filter({ hasText: 'member@example.test' })
    .getByRole('button', { name: '제외', exact: true })
    .click();
  await a.waitForFunction(
    () =>
      ![...document.querySelectorAll('.workspace-members li')].some((row) =>
        row.textContent?.includes('member@example.test'),
      ),
  );
  assert.equal(
    (
      await contexts[1].request.get(`${origin}${sharedDocument.replace(/^\//, '/api/pages/')}`)
    ).status(),
    403,
  );
  await b.reload();
  await b.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '협업 워크스페이스',
  );
  await b.goto(`${origin}/doc`);
  await dockedInbox(b).waitFor();
  await inboxDockToggle(b).click();
  await dockedInbox(b).waitFor({ state: 'hidden' });
  await b.goto(`${origin}/inbox`);
  await inboxKind(b).locator('option[value="mention"]:checked').waitFor({ state: 'attached' });
  assert.equal(await inboxFilter('unread', b).getAttribute('aria-current'), 'page');
  await inboxKind(b).selectOption('all');
  await b.waitForURL((url) => url.searchParams.get('kind') === 'all');
  await inboxFilter('active', b).click();
  await management.getByRole('button', { name: '취소', exact: true }).click();
  console.log(
    'Verified: ordinary user creates and switches workspaces, selections persist, document links switch to their workspace, invitations join shared pages and removal revokes access',
  );

  const newbie = await contexts[3].newPage();
  newbie.on('pageerror', (error) => errors.push(error.message));
  await newbie.goto(origin);
  await newbie
    .getByRole('textbox', { name: '워크스페이스 이름', exact: true })
    .fill('새 사용자의 워크스페이스');
  await newbie.getByRole('button', { name: '새 워크스페이스 만들기', exact: true }).click();
  await newbie.locator('.home-welcome').waitFor();
  assert.equal(await newbie.locator('.sidebar-title').innerText(), '새 사용자의 워크스페이스');
  assert.equal(
    (
      await contexts[3].request.get(`${origin}${privateDocument.replace(/^\//, '/api/pages/')}`)
    ).status(),
    403,
  );
  assert.equal(await newbie.locator('.note-glyph').count(), 0);
  await newbie.screenshot({
    path: join(root, '.playwright-mcp/workspace-home.png'),
    fullPage: true,
  });
  await newbie.reload();
  await newbie.locator('.home-welcome').waitFor();
  assert.equal(await newbie.locator('.sidebar-title').innerText(), '새 사용자의 워크스페이스');
  console.log(
    'Verified: first-time user creates a workspace without admin privileges; homepage illustration is removed',
  );

  // These sessions are separate from the existing browsers, like several Google
  // callbacks in one browser; other devices must survive browser-wide logout.
  const accountCookies = new Map<string, string>();
  for (const id of ['owner', 'member', 'newbie']) {
    const cookie = [...accountCookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const signed = await auth.request(
      `http://localhost/${id}`,
      { headers: { cookie } },
      host.bindings,
    );
    for (const set of signed.headers.getSetCookie()) {
      const pair = set.split(';')[0],
        at = pair.indexOf('=');
      accountCookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }
  host.bindings.GOOGLE_CLIENT_ID = 'ui-test-client';
  host.bindings.GOOGLE_CLIENT_SECRET = 'ui-test-secret';
  await setSsoConfig(db.binding(), { ...(await getSsoConfig(db.binding())), enabled: true });
  const multi = await browser.newContext({
    locale: 'ko-KR',
    colorScheme: 'dark',
    viewport: { width: 1280, height: 900 },
  });
  await multi.addCookies(
    [...accountCookies].map(([name, value]) => ({
      name,
      value,
      url: origin,
      httpOnly: true,
      sameSite: 'Lax' as const,
    })),
  );
  const accountPage = await multi.newPage(),
    otherTab = await multi.newPage();
  for (const page of [accountPage, otherTab])
    page.on('pageerror', (error) => errors.push(error.message));
  await Promise.all([accountPage.goto(origin), otherTab.goto(origin)]);
  await accountPage.locator('.home-welcome').waitFor();
  await otherTab.locator('.home-welcome').waitFor();
  await accountPage.locator('.sidebar-header-btn').click();
  const accountMenu = accountPage.getByRole('dialog', { name: '워크스페이스 전환', exact: true });
  await accountMenu.getByRole('region', { name: 'owner@example.test', exact: true }).waitFor();
  await accountMenu.getByRole('region', { name: 'newbie@example.test', exact: true }).waitFor();
  assert.equal(await accountMenu.locator('.workspace-account-row[aria-pressed="true"]').count(), 1);
  assert.equal(
    await accountMenu
      .getByRole('link', { name: '계정 추가하기', exact: true })
      .getAttribute('href'),
    '/api/auth/google',
  );
  const rect = await accountMenu.boundingBox();
  assert.ok(rect && rect.x + rect.width > 248 && rect.width >= 280 && rect.width <= 320);
  assert.equal(await accountPage.evaluate(() => document.cookie.includes('quilt.accounts')), false);
  await accountMenu.screenshot({
    path: join(root, '.playwright-mcp/workspace-account-menu-dark.png'),
  });
  await accountPage.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await accountMenu.screenshot({
    path: join(root, '.playwright-mcp/workspace-account-menu-light.png'),
  });
  await accountPage.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await accountPage.keyboard.press('Escape');
  await accountPage.setViewportSize({ width: 390, height: 560 });
  await accountPage.locator('[data-workspace-navigation-trigger]:visible').click();
  await accountPage.locator('.sidebar-header-btn').click();
  const smallRect = await accountMenu.boundingBox();
  assert.ok(
    smallRect &&
      smallRect.x >= 0 &&
      smallRect.x + smallRect.width <= 390 &&
      smallRect.y + smallRect.height <= 560,
  );
  await accountMenu.screenshot({
    path: join(root, '.playwright-mcp/workspace-account-menu-small.png'),
  });
  await accountPage.keyboard.press('Escape');
  await accountPage.setViewportSize({ width: 1280, height: 900 });
  await accountPage.locator('.sidebar-header-btn').click();
  await accountMenu.getByRole('button', { name: '개인 프로젝트', exact: true }).click();
  await accountPage.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트',
  );
  await otherTab.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트',
  );
  const active = (await (await multi.request.get(`${origin}/api/auth/me`)).json()) as {
    user: { id: string };
  };
  assert.equal(active.user.id, 'owner');
  const choosePrimaryAs = async (email: string) => {
    await accountPage.locator('.sidebar-header-btn').click();
    await accountMenu.getByRole('region', { name: email, exact: true })
      .getByRole('button', { name: '협업 워크스페이스', exact: true }).click();
    await accountPage.waitForFunction(() => document.querySelector('.sidebar-title')?.textContent === '협업 워크스페이스');
    await accountPage.locator('.home-welcome').waitFor();
  };
  await choosePrimaryAs('owner@example.test');
  await inboxNav(accountPage).click();
  await inboxDockToggle(accountPage).click();
  await dockedInbox(accountPage).waitFor();
  await choosePrimaryAs('member@example.test');
  await accountPage.getByText('👋 안녕하세요, member님', { exact: true }).waitFor();
  await dockedInbox(accountPage).waitFor({ state: 'hidden' });
  await choosePrimaryAs('owner@example.test');
  await accountPage.getByText('👋 안녕하세요, owner님', { exact: true }).waitFor();
  await dockedInbox(accountPage).waitFor();
  await inboxDockToggle(accountPage).click();
  await dockedInbox(accountPage).waitFor({ state: 'hidden' });
  await accountPage.locator('.sidebar-header-btn').click();
  await accountMenu.getByRole('button', { name: '개인 프로젝트', exact: true }).click();
  await accountPage.waitForFunction(() => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트');
  console.log('Verified: Inbox dock preference is isolated between accounts sharing the same workspace');
  await accountPage.locator('.sidebar-header-btn').click();
  await accountMenu
    .getByRole('button', { name: 'newbie@example.test 계정 옵션', exact: true })
    .click();
  await accountMenu.getByRole('button', { name: '이 계정에서 로그아웃', exact: true }).click();
  await accountPage.locator('.home-welcome').waitFor();
  await accountPage.locator('.sidebar-header-btn').click();
  await accountMenu.getByRole('region', { name: 'owner@example.test', exact: true }).waitFor();
  assert.equal(
    await accountMenu.getByRole('region', { name: 'newbie@example.test', exact: true }).count(),
    0,
  );
  await accountMenu.getByRole('button', { name: '모든 계정에서 로그아웃', exact: true }).click();
  await accountPage.waitForURL(`${origin}/login`);
  await otherTab.waitForURL(`${origin}/login`);
  const loggedOut = (await (await multi.request.get(`${origin}/api/auth/accounts`)).json()) as {
    accounts: unknown[];
  };
  assert.deepEqual(loggedOut.accounts, []);
  assert.equal((await contexts[0].request.get(`${origin}/api/pages/doc`)).status(), 200);
  await multi.close();
  console.log(
    'Verified: reference-style menu groups real accounts, switches to the chosen account/workspace across tabs, logs out one account or all browser accounts, and keeps other devices signed in',
  );
  assert.deepEqual(errors, []);
  console.log('Verified: reload restores persisted collaboration state; no browser runtime errors');
} catch (error) {
  console.error('Browser runtime errors:', errors);
  console.error('Publication responses:', responses);
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      console.error('Page:', page.url(), (await page.locator('body').innerText()).slice(-1500));
    }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
