import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv } from '../../worker/src/types';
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
  await admin.reload();
  const ssoPanel = admin
    .locator('section')
    .filter({ has: admin.getByRole('heading', { name: 'Google 로그인', exact: true }) });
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
  await a.locator('.quilt-editable').first().waitFor();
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
  await management
    .getByRole('textbox', { name: '초대할 이메일', exact: true })
    .fill('member@example.test');
  await management.getByRole('button', { name: '멤버 초대', exact: true }).click();
  await management.getByRole('status').waitFor();
  await management.getByRole('button', { name: '취소', exact: true }).click();
  await b.goto(origin);
  await b.locator('.sidebar-header-btn').click();
  await b.getByRole('button', { name: '참여', exact: true }).click();
  await b.waitForFunction(
    () => document.querySelector('.sidebar-title')?.textContent === '개인 프로젝트',
  );
  assert.equal(
    await b.locator('.sidebar').getByText('프로젝트 개인 문서', { exact: true }).count(),
    0,
  );
  await a.goto(origin);
  await a
    .locator('.sidebar-section')
    .filter({ has: a.getByText('공유 페이지', { exact: true }) })
    .locator('.sidebar-section-add')
    .click();
  await a
    .locator('dialog.page-creation-menu')
    .getByRole('button', { name: '빈 페이지', exact: false })
    .click();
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

  // These sessions are separate from the existing browsers, like two Google
  // callbacks in one browser; other devices must survive browser-wide logout.
  const accountCookies = new Map<string, string>();
  for (const id of ['owner', 'newbie']) {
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
