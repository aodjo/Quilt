import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Page } from '../../worker/src/types';
import type { DbData } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import { createWorkspace } from '../../worker/src/db/workspaces';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const messages = JSON.parse(
  readFileSync(join(root, 'client/src/i18n/locales/ko.json'), 'utf8'),
) as Record<string, string>;
const t = (key: string, values: Record<string, string> = {}) =>
  Object.entries(values).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, value),
    messages[key] ?? key,
  );
const directory = mkdtempSync(join(tmpdir(), 'quilt-page-creation-browser-'));
const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
db.sqlite.exec(
  "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1),('guest','guest','Guest','guest@example.test',1,1,1)",
);
const workspace = await createWorkspace(db.binding(), 'owner', '첫 번째 워크스페이스');
const second = await createWorkspace(db.binding(), 'owner', '두 번째 워크스페이스');
db.sqlite
  .prepare(
    "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'member','member',1)",
  )
  .run(workspace.id);
db.sqlite
  .prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'member',1)")
  .run(workspace.defaultTeamId);
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(
  db,
  new FileBucket(join(directory, 'uploads')),
  { SESSION_SECRET: 'page-creation-browser-fixture-secret-at-least-32', PUBLIC_ORIGIN: origin },
  join(root, 'client/dist'),
);
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || undefined,
  headless: true,
});
const errors: string[] = [];
let stage = 'fixture';
try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const contexts: BrowserContext[] = [];
  for (const id of ['owner', 'member', 'guest']) {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings),
      pair = response.headers.get('set-cookie')!.split(';')[0],
      at = pair.indexOf('=');
    const context = await browser.newContext({
      locale: 'ko-KR',
      timezoneId: 'Asia/Seoul',
      viewport: { width: 1360, height: 960 },
    });
    await context.addCookies([
      { name: pair.slice(0, at), value: decodeURIComponent(pair.slice(at + 1)), url: origin },
    ]);
    await context.addInitScript(
      ({ user, workspaceId }) => {
        localStorage.setItem('quilt.locale', 'ko');
        if (!localStorage.getItem('theme')) localStorage.setItem('theme', 'light');
        if (!localStorage.getItem(`quilt.workspace.${user}`))
          localStorage.setItem(`quilt.workspace.${user}`, workspaceId);
      },
      { user: id, workspaceId: workspace.id },
    );
    contexts.push(context);
  }
  const [owner, member, guest] = contexts;
  const req = async <T>(
    path: string,
    method = 'GET',
    data?: unknown,
    context = owner,
    workspaceId = workspace.id,
  ): Promise<T> => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method,
      headers: { 'X-Workspace-Id': workspaceId },
      ...(data === undefined ? {} : { data }),
    });
    assert.equal(
      response.ok(),
      true,
      `${method} ${path}: ${response.status()} ${await response.text()}`,
    );
    return (await response.json()) as T;
  };
  const create = (title: string, scope = 'personal', teamId?: string) =>
    req<Page>('/api/pages', 'POST', {
      title,
      type: 'doc',
      scope,
      teamId,
      creationId: crypto.randomUUID(),
    });
  const personalParent = await create('개인 상위 페이지'),
    teamParent = await create('팀 상위 페이지', 'team', workspace.defaultTeamId!),
    readonlyParent = await create('읽기 전용 페이지');
  for (const email of ['member@example.test', 'guest@example.test'])
    await req(`/api/pages/${readonlyParent.id}/sharing/people`, 'POST', {
      email,
      permission: 'view',
    });
  const count = () => Number(db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta').get()!.n);
  const metadata = (id: string) =>
    db.sqlite.prepare('SELECT * FROM pages_meta WHERE id=?').get(id)!;
  const content = (id: string) =>
    db.sqlite.prepare('SELECT * FROM page_content WHERE page_id=?').get(id)!;
  const assertPage = (
    page: Page,
    expected: {
      type: string;
      parentId?: string | null;
      scope?: string;
      teamId?: string | null;
      workspaceId?: string;
    },
  ) => {
    const record = metadata(page.id);
    assert.equal(record.type, expected.type);
    assert.equal(record.parent_id, expected.parentId ?? null);
    assert.equal(record.scope, expected.scope ?? 'personal');
    assert.equal(record.team_id, expected.teamId ?? null);
    assert.equal(record.workspace_id, expected.workspaceId ?? workspace.id);
    assert.equal(content(page.id).type, expected.type);
    assert.equal(
      Number(
        db.sqlite.prepare('SELECT COUNT(*) AS n FROM page_content WHERE page_id=?').get(page.id)!.n,
      ),
      1,
    );
  };
  const page = await owner.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  const home = async () => {
    await page.goto(origin);
    await page.locator('.home-welcome').waitFor();
  };
  const menu = page.locator('dialog.page-creation-menu');
  const sidebarCreate = page.locator('.sidebar-new-page');
  const newPageButton = sidebarCreate.getByRole('button', { name: t('sidebar.newPage'), exact: true });
  const homeDatabase = page
    .locator('.home-actions')
    .getByRole('button', { name: t('creation.newDatabase'), exact: true });
  const assertSingleSidebarCreateAction = async () => {
    await newPageButton.waitFor();
    assert.equal(await sidebarCreate.locator('button').count(), 1);
    assert.equal(await page.locator('.sidebar').getByRole('button', {
      name: t('creation.newDatabase'),
      exact: true,
      includeHidden: true,
    }).count(), 0);
    assert.equal(await page.locator('[data-sidebar-new-database]').count(), 0);
  };
  const documentBody = page.locator('.document-page .quilt-editable[contenteditable="true"]').first();
  const assertNoDocumentCreationOptions = async () => {
    const document = page.locator('.document-page');
    assert.equal(await document.locator('.page-starter').count(), 0);
    for (const name of ['빈 페이지', '데이터베이스'])
      assert.equal(await document.getByRole('button', { name, exact: true }).count(), 0);
  };
  const createdBy = async (action: () => Promise<unknown>, type: 'doc' | 'database') => {
    const before = count(),
      response = page.waitForResponse(
        (response) =>
          response.url() === `${origin}/api/pages` && response.request().method() === 'POST',
      );
    await action();
    const saved = await response;
    assert.equal(saved.status(), 200);
    const created = (await saved.json()) as Page;
    assert.equal(saved.request().postDataJSON().type, type);
    await page.waitForURL(`${origin}/${created.id}`);
    await (type === 'database' ? page.locator('.qdb-table') : documentBody).waitFor();
    if (type === 'doc') await assertNoDocumentCreationOptions();
    assert.equal(await menu.count(), 0);
    assert.equal(count(), before + 1, 'One activation must create exactly one page');
    return created;
  };
  const addNested = (parent: Page) =>
    page.locator(`.nav-row:has(a[href="/${parent.id}"]) .nav-row-add`).click();
  const chooseWorkspace = async (name: string) => {
    await page.locator('.sidebar-header-btn').click();
    await page.locator('.workspace-account-menu').getByRole('button', { name, exact: true }).click();
    await page.waitForFunction((expected) => document.querySelector('.sidebar-title')?.textContent === expected, name);
  };
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  const screenshot = (name: string) =>
    page.screenshot({
      path: join(root, `.playwright-mcp/page-creation-${name}.png`),
      fullPage: true,
    });

  stage = 'only the new-page action is available in the sidebar toolbar';
  await home();
  await assertSingleSidebarCreateAction();
  await homeDatabase.waitFor();
  assert.equal(await menu.count(), 0);
  await screenshot('sidebar-actions-light');
  const personalAdd = page.getByRole('button', {
    name: t('creation.addTo', { location: t('sidebar.personalPages') }),
    exact: true,
  });

  stage = 'direct personal and empty-section page creation';
  const personalDoc = await createdBy(() => personalAdd.click(), 'doc');
  assertPage(personalDoc, { type: 'doc' });
  await chooseWorkspace(second.name);
  const emptyPersonalSection = page.locator('.sidebar-section').filter({
    has: page.getByText(t('sidebar.personalPages'), { exact: true }),
  });
  const emptyDoc = await createdBy(() => emptyPersonalSection.locator(':scope > button.sidebar-empty-add').click(), 'doc');
  assertPage(emptyDoc, { type: 'doc', workspaceId: second.id });
  await chooseWorkspace(workspace.name);
  await page.locator('.home-welcome').waitFor();

  stage = 'explicit database creation and team section document permissions';
  const privateDb = await createdBy(() => homeDatabase.click(), 'database');
  assertPage(privateDb, { type: 'database' });
  const initial = await req<DbData>(`/api/database/${privateDb.id}`);
  assert.equal(initial.views[0].type, 'table');
  assert.equal(initial.rows.length, 0);
  assert.ok(initial.schema.properties.some((property) => property.type === 'title'));
  await home();
  const teamName = String(
    db.sqlite.prepare('SELECT name FROM teams WHERE id=?').get(workspace.defaultTeamId)!.name,
  );
  const teamAdd = page.getByRole('button', { name: t('creation.addTo', { location: teamName }), exact: true });
  await teamAdd.waitFor();
  const beforeDenied = count();
  db.sqlite
    .prepare("DELETE FROM team_members WHERE team_id=? AND user_id='owner'")
    .run(workspace.defaultTeamId);
  const [deniedTeamDoc] = await Promise.all([
    page.waitForResponse((response) => response.url() === `${origin}/api/pages` && response.request().method() === 'POST'),
    teamAdd.click(),
  ]);
  assert.equal(deniedTeamDoc.status(), 403);
  assert.equal(deniedTeamDoc.request().postDataJSON().type, 'doc');
  const sidebarCreationError = page.locator('.sidebar-creation-error[role="alert"]');
  await sidebarCreationError.waitFor();
  assert.equal(count(), beforeDenied);
  assert.equal(await menu.count(), 0);
  db.sqlite
    .prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'owner',1)")
    .run(workspace.defaultTeamId);
  const teamDoc = await createdBy(() =>
    sidebarCreationError.getByRole('button', { name: t('creation.retry'), exact: true }).click(), 'doc');
  assertPage(teamDoc, { type: 'doc', scope: 'team', teamId: workspace.defaultTeamId });
  const teamDb = await req<Page>('/api/pages', 'POST', {
    type: 'database', scope: 'team', teamId: workspace.defaultTeamId, creationId: crypto.randomUUID(),
  });
  assertPage(teamDb, { type: 'database', scope: 'team', teamId: workspace.defaultTeamId });
  await page.goto(`${origin}/${teamDb.id}`);
  await page.locator('.qdb-table').waitFor();
  assert.equal(await page.locator(`.sidebar a[href="/${teamDb.id}"]`).count(), 1);
  console.log(
    'Verified: sidebar section and empty-state actions create documents directly in the correct scope, and Home creates an initialized database',
  );

  stage = 'database parent creates a real row';
  await home();
  const beforeRow = count();
  const materializedRow = page.waitForResponse(
    (response) =>
      response.url().startsWith(`${origin}/api/database/${privateDb.id}/row/`) &&
      response.url().endsWith('/page'),
  );
  await addNested(privateDb);
  const rowPageResponse = await materializedRow;
  assert.equal(rowPageResponse.status(), 200);
  const rowPageId = ((await rowPageResponse.json()) as { pageId: string }).pageId;
  await page.waitForURL(`${origin}/${rowPageId}`);
  await documentBody.waitFor();
  await assertNoDocumentCreationOptions();
  assert.equal(await menu.count(), 0);
  const rowData = await req<DbData>(`/api/database/${privateDb.id}`);
  assert.equal(rowData.rows.length, 1);
  assert.equal(rowData.rows[0].pageId, rowPageId);
  assert.equal(count(), beforeRow + 1);
  assertPage(await req<Page>(`/api/pages/${rowPageId}`), { type: 'doc', parentId: privateDb.id });
  await home();
  const rowConversion = await owner.request.post(`${origin}/api/pages/${rowPageId}/database`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { view: 'table' },
  });
  assert.equal(rowConversion.status(), 409);
  assert.match(((await rowConversion.json()) as { error: string }).error, /row pages/);
  console.log(
    'Verified: database-parent add creates one real database row and its matching child document with the normal editor',
  );

  stage = 'nested creation and same-page API conversion';
  await home();
  const nestedDoc = await createdBy(() => addNested(personalParent), 'doc');
  assertPage(nestedDoc, { type: 'doc', parentId: personalParent.id });
  await req(`/api/pages/${nestedDoc.id}`, 'PUT', {
    title: '이름을 유지할 하위 페이지',
    icon: '📚',
    cover: 'linear-gradient(90deg,red,blue)',
  });
  await page.reload();
  await documentBody.waitFor();
  await assertNoDocumentCreationOptions();
  await home();
  const beforeConvert = count();
  await req(`/api/pages/${nestedDoc.id}/database`, 'POST', { view: 'board' });
  await page.goto(`${origin}/${nestedDoc.id}`);
  await page.locator('.qdb-board').waitFor();
  assert.equal(new URL(page.url()).pathname, `/${nestedDoc.id}`);
  assert.equal(count(), beforeConvert);
  assertPage(nestedDoc, { type: 'database', parentId: personalParent.id });
  assert.equal(metadata(nestedDoc.id).title, '이름을 유지할 하위 페이지');
  assert.equal(metadata(nestedDoc.id).icon, '📚');
  assert.equal(metadata(nestedDoc.id).cover, 'linear-gradient(90deg,red,blue)');
  assert.equal((await req<DbData>(`/api/database/${nestedDoc.id}`)).views[0].type, 'board');
  await page.reload();
  await page.locator('.qdb-board').waitFor();
  await home();
  const nestedTeam = await createdBy(() => addNested(teamParent), 'doc');
  assertPage(nestedTeam, {
    type: 'doc',
    parentId: teamParent.id,
    scope: 'team',
    teamId: workspace.defaultTeamId,
  });
  console.log(
    'Verified: nested creation preserves parent/team/workspace; the API converts the same named page to Board without a duplicate',
  );

  stage = 'home and fast-page creation plus writing';
  await home();
  const homeDoc = await createdBy(
    () =>
      page
        .locator('.home-actions')
        .getByRole('button', { name: t('app.newPage'), exact: true })
        .click(),
    'doc',
  );
  assertPage(homeDoc, { type: 'doc' });
  stage = 'API conversion rejects a real connected editor and succeeds after close';
  await req(`/api/pages/${homeDoc.id}/sharing/people`, 'POST', {
    email: 'member@example.test',
    permission: 'edit',
  });
  const peer = await member.newPage();
  peer.on('pageerror', (error) => errors.push(error.message));
  await peer.goto(`${origin}/${homeDoc.id}`);
  await peer.locator('.quilt-editable').first().waitFor();
  await page.waitForFunction(
    () => document.querySelector('.document-presence[data-count="2"]') !== null,
  );
  await home();
  await peer.locator('.document-presence[data-count="1"]').waitFor();
  const rejectedConversion = await owner.request.post(`${origin}/api/pages/${homeDoc.id}/database`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { view: 'table' },
  });
  assert.equal(rejectedConversion.status(), 409);
  assert.match(((await rejectedConversion.json()) as { error: string }).error, /Other editors are still connected/);
  assert.equal(metadata(homeDoc.id).type, 'doc');
  await peer.close();
  const beforeRetryConversion = count();
  await req(`/api/pages/${homeDoc.id}/database`, 'POST', { view: 'table' });
  await page.goto(`${origin}/${homeDoc.id}`);
  await page.locator('.qdb-table').waitFor();
  assert.equal(count(), beforeRetryConversion);
  assert.equal(new URL(page.url()).pathname, `/${homeDoc.id}`);
  assertPage(homeDoc, { type: 'database' });
  console.log(
    'Verified: the API rejects conversion with a real connected peer and converts the same page after the peer closes',
  );

  stage = 'fast-page writing';
  await home();
  const fastDoc = await createdBy(() => newPageButton.click(), 'doc');
  assertPage(fastDoc, { type: 'doc' });
  assert.equal((await documentBody.innerText()).trim(), '');
  await screenshot('blank-document-light');
  await page.getByRole('button', { name: t('sidebar.darkMode'), exact: true }).click();
  await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  await screenshot('blank-document-dark');
  await page.getByRole('button', { name: t('sidebar.lightMode'), exact: true }).click();
  await documentBody.click();
  await page.keyboard.insertText('작성한 내용은 데이터베이스로 바꾸면 안 됩니다');
  await page.getByText('작성한 내용은 데이터베이스로 바꾸면 안 됩니다', { exact: true }).waitFor();
  await page.waitForFunction(
    () => document.querySelector('.document-presence[data-state="saved"]') !== null,
  );
  await home();
  const unsafe = await owner.request.post(`${origin}/api/pages/${fastDoc.id}/database`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { view: 'table' },
  });
  assert.equal(unsafe.status(), 409);
  assert.match(((await unsafe.json()) as { error: string }).error, /empty document/);
  assert.equal(metadata(fastDoc.id).type, 'doc');
  await page.goto(`${origin}/${fastDoc.id}`);
  await page.getByText('작성한 내용은 데이터베이스로 바꾸면 안 됩니다', { exact: true }).waitFor();
  await assertNoDocumentCreationOptions();
  console.log(
    'Verified: a blank document opens directly in the editor with no duplicate creation controls, and real typed content survives reload',
  );

  stage = 'existing-child conversion protection';
  const protectedParent = await create('하위 문서가 있는 페이지');
  const protectedChild = await req<Page>('/api/pages', 'POST', {
    title: '유지할 하위 문서',
    type: 'doc',
    parentId: protectedParent.id,
    creationId: crypto.randomUUID(),
  });
  const beforeProtected = count();
  const protectedResponse = await owner.request.post(
    `${origin}/api/pages/${protectedParent.id}/database`,
    { headers: { 'X-Workspace-Id': workspace.id }, data: { view: 'table' } },
  );
  assert.equal(protectedResponse.status(), 409);
  assert.equal(count(), beforeProtected);
  assertPage(protectedParent, { type: 'doc' });
  assertPage(protectedChild, { type: 'doc', parentId: protectedParent.id });
  console.log(
    'Verified: conversion rejects existing child pages without hiding, moving or deleting them',
  );

  stage = 'initial layouts via real API';
  for (const view of ['table', 'board', 'gallery', 'list', 'calendar', 'timeline', 'chart'] as const) {
    const before = count(),
      created = await req<Page>('/api/pages', 'POST', {
        title: `초기 ${view}`,
        type: 'database',
        databaseView: view,
        creationId: crypto.randomUUID(),
      });
    assert.equal(count(), before + 1);
    assertPage(created, { type: 'database' });
    const data = await req<DbData>(`/api/database/${created.id}`);
    assert.equal(data.views.find((item) => item.id === data.defaultViewId)?.type, view);
  }

  stage = 'lost response retry and duplicate activation';
  await home();
  const beforeLost = count(),
    creationIds: string[] = [];
  let failed = false;
  await page.route(`${origin}/api/pages`, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    creationIds.push(String(route.request().postDataJSON().creationId));
    if (!failed) {
      failed = true;
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: '저장 후 응답을 받지 못했습니다' }),
      });
      return;
    }
    await route.continue();
  });
  await homeDatabase.evaluate((element) => {
    (element as HTMLButtonElement).click();
    (element as HTMLButtonElement).click();
  });
  await page.locator('.home-actions [role="alert"]').waitFor();
  assert.equal(count(), beforeLost + 1);
  assert.equal(creationIds.length, 1);
  const retried = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/pages` && response.request().method() === 'POST',
  );
  await page
    .locator('.home-actions')
    .getByRole('button', { name: t('creation.retry'), exact: true })
    .click();
  assert.equal((await retried).status(), 200);
  await page.locator('.qdb-table').waitFor();
  assert.equal(count(), beforeLost + 1);
  assert.equal(creationIds.length, 2);
  assert.equal(creationIds[0], creationIds[1]);
  assert.match(creationIds[0], /^[\da-f-]{36}$/);
  await page.unroute(`${origin}/api/pages`);
  console.log(
    'Verified: real committed creation survives a lost response; retry reuses creationId and double activation creates no duplicate',
  );

  stage = 'workspace switch during delayed creation';
  await home();
  let release!: () => void, committed!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    reached = new Promise<void>((resolve) => {
      committed = resolve;
    });
  let delayedId = '';
  await page.route(`${origin}/api/pages`, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    delayedId = ((await response.json()) as Page).id;
    committed();
    await gate;
    await route.fulfill({ response });
  });
  await homeDatabase.click();
  await reached;
  await page.locator('.sidebar-header-btn').click();
  await page
    .locator('.workspace-account-menu')
    .getByRole('button', { name: second.name, exact: true })
    .click();
  await page.waitForFunction(
    (name) => document.querySelector('.sidebar-title')?.textContent === name,
    second.name,
  );
  const delivered = page.waitForResponse(
    (response) =>
      response.url() === `${origin}/api/pages` && response.request().method() === 'POST',
  );
  release();
  await delivered;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(metadata(delayedId).workspace_id, workspace.id);
  assert.equal(await page.locator('.sidebar-title').innerText(), second.name);
  await page.unroute(`${origin}/api/pages`);
  await page.locator('.sidebar-header-btn').click();
  await page
    .locator('.workspace-account-menu')
    .getByRole('button', { name: workspace.name, exact: true })
    .click();
  await page.waitForFunction(
    (name) => document.querySelector('.sidebar-title')?.textContent === name,
    workspace.name,
  );
  console.log(
    'Verified: delayed creation stays in its captured workspace and cannot navigate a user away after switching workspaces',
  );

  stage = 'read-only and guest guards';
  const reader = await member.newPage();
  reader.on('pageerror', (error) => errors.push(error.message));
  await reader.goto(`${origin}/${readonlyParent.id}`);
  await reader.locator('.document-page').waitFor();
  assert.equal(await reader.locator('.page-starter,.quilt-editable').count(), 0);
  assert.equal(
    await reader.locator(`.nav-row:has(a[href="/${readonlyParent.id}"]) .nav-row-add`).count(),
    0,
  );
  assert.equal(
    (
      await member.request.post(`${origin}/api/pages/${readonlyParent.id}/database`, {
        headers: { 'X-Workspace-Id': workspace.id },
        data: { view: 'table' },
      })
    ).status(),
    403,
  );
  const visitor = await guest.newPage();
  visitor.on('pageerror', (error) => errors.push(error.message));
  await visitor.goto(`${origin}/${readonlyParent.id}`);
  await visitor.locator('.document-page').waitFor();
  assert.equal(
    await visitor
      .locator('.sidebar-new-page,.sidebar-section-add,.page-starter,.quilt-editable')
      .count(),
    0,
  );
  await visitor.goto(origin);
  await visitor.locator('.home-welcome').waitFor();
  assert.equal(await visitor.locator('.home-action-btn').count(), 0);
  assert.equal(
    (
      await guest.request.post(`${origin}/api/pages`, {
        headers: { 'X-Workspace-Id': workspace.id },
        data: { type: 'database', creationId: crypto.randomUUID() },
      })
    ).status(),
    403,
  );
  console.log(
    'Verified: read-only pages cannot edit or create children, guests have no workspace creation controls, and APIs enforce the same permissions',
  );

  stage = 'guests need full database access to export';
  const guestShare = `/api/pages/${privateDb.id}/sharing/people`;
  await req(guestShare, 'POST', { email: 'guest@example.test', permission: 'view' });
  await visitor.goto(`${origin}/${privateDb.id}`);
  const guestDatabaseMenu = visitor.locator('.database-page-menu');
  const guestMenuTrigger = guestDatabaseMenu.locator('[data-page-action-menu-trigger]');
  const guestExport = guestDatabaseMenu.locator('[data-page-action="export"]');
  await guestMenuTrigger.click();
  await guestDatabaseMenu.getByRole('menu').waitFor();
  assert.equal(await guestExport.count(), 0);

  await req(`${guestShare}/guest`, 'PUT', { permission: 'full' });
  await visitor.reload();
  await guestMenuTrigger.click();
  await guestExport.click();
  const [guestDownload] = await Promise.all([
    visitor.waitForEvent('download'),
    visitor.locator('[data-database-export-confirm]').click(),
  ]);
  assert.match(guestDownload.suggestedFilename(), /\.zip$/);
  assert.equal(readFileSync(await guestDownload.path()).subarray(0, 4).toString('hex'), '504b0304');
  console.log('Verified: guests can download a database export after receiving full access');

  stage = 'sidebar actions dark and narrow screenshots';
  await home();
  await page.evaluate(() => localStorage.setItem('theme', 'dark'));
  await page.reload();
  await assertSingleSidebarCreateAction();
  await screenshot('sidebar-actions-dark');
  stage = 'sidebar toolbar remains visible when its page list scrolls';
  await page.setViewportSize({ width: 1360, height: 408 });
  const workspaceButton = page.locator('.sidebar-header-btn');
  const beforeScroll = (await workspaceButton.boundingBox())!;
  const actionPosition = (await newPageButton.boundingBox())!;
  assert.ok(beforeScroll.y >= 8);
  const sidebarList = page.locator('.sidebar-nav');
  await sidebarList.hover();
  await page.mouse.wheel(0, 360);
  await page.waitForFunction(() => (document.querySelector('.sidebar-nav')?.scrollTop ?? 0) > 0);
  assert.deepEqual(await workspaceButton.boundingBox(), beforeScroll);
  assert.deepEqual(await newPageButton.boundingBox(), actionPosition);
  assert.equal(await page.locator('.sidebar').evaluate((element) => element.scrollTop), 0);
  await page.locator('.sidebar').screenshot({
    path: join(root, '.playwright-mcp/sidebar-toolbar-dark.png'),
  });
  const keyboardDoc = await createdBy(() => newPageButton.press('Enter'), 'doc');
  assertPage(keyboardDoc, { type: 'doc' });
  console.log('Verified: the workspace switcher and New page stay fixed while the list scrolls, and Enter opens a blank document directly');

  stage = 'sidebar actions narrow screenshot';
  await home();
  await page.setViewportSize({ width: 390, height: 844 });
  await assertSingleSidebarCreateAction();
  const narrowActionPosition = (await newPageButton.boundingBox())!;
  assert.ok(narrowActionPosition.x >= 0 && narrowActionPosition.x + narrowActionPosition.width <= 390);
  await screenshot('sidebar-actions-narrow');
  const compactDoc = await createdBy(() => newPageButton.press('Space'), 'doc');
  assertPage(compactDoc, { type: 'doc' });
  assert.deepEqual(errors, []);
  rmSync(join(root, '.playwright-mcp/page-creation-failure.png'), { force: true });
  console.log(
    'Verified: page/database creation browser smoke passed with no browser runtime errors',
  );
} catch (error) {
  console.error('Page creation browser failure stage:', stage);
  console.error('Browser runtime errors:', errors);
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      console.error('Page:', page.url(), (await page.locator('body').innerText()).slice(-3000));
      try {
        mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
        await page.screenshot({
          path: join(root, '.playwright-mcp/page-creation-failure.png'),
          fullPage: true,
        });
      } catch {
        /* Keep original failure. */
      }
    }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(directory, { recursive: true, force: true });
}
