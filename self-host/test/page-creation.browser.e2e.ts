import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Page } from '../../worker/src/types';
import type { DbData } from '../../worker/src/lib/database-types';
import type { Block, BlockProps, InlineContent } from '../../client/src/lib/editor/block-types';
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

function readExportZip(path: string) {
  const zip = readFileSync(path);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'Expected a ZIP archive');
  const entries = new Map<string, Buffer>();
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    assert.equal(zip.readUInt32LE(offset), 0x02014b50);
    const method = zip.readUInt16LE(offset + 10);
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    const record = zip.readUInt32LE(offset + 42);
    assert.equal(zip.readUInt32LE(record), 0x04034b50);
    const start = record + 30 + zip.readUInt16LE(record + 26) + zip.readUInt16LE(record + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(offset + 20));
    assert.ok(method === 0 || method === 8);
    const bytes = method === 0 ? data : inflateRawSync(data);
    assert.equal(bytes.length, zip.readUInt32LE(offset + 24));
    assert.equal(entries.has(name), false, `Duplicate archive path: ${name}`);
    entries.set(name, bytes);
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return entries;
}

function poppler(program: 'pdfinfo' | 'pdftotext' | 'pdftoppm' | 'pdfimages', args: string[]) {
  const result = spawnSync(program, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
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

  stage = 'slash form insertion creates an inline builder and a response view';
  const formDocument = await create('폼을 넣을 문서');
  const formAnchors = [
    { id: 'preserved-paragraph', type: 'paragraph', props: {}, content: [{ type: 'text', text: '유지할 문장', styles: {} }], children: [] },
    { id: 'form-anchor', type: 'paragraph', props: {}, content: [], children: [] },
  ];
  await req(`/api/pages/${formDocument.id}/content`, 'PUT', { content: JSON.stringify(formAnchors) });
  await page.goto(`${origin}/${formDocument.id}`);
  const formAnchor = page.locator('[data-block-id="form-anchor"] .quilt-editable[contenteditable=true]');
  await formAnchor.click();
  await formAnchor.press('/');
  await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('폼');
  const blockEndpoint = `${origin}/api/pages/${formDocument.id}/database-block`;
  const [insertedForm] = await Promise.all([
    page.waitForResponse((response) => response.url() === blockEndpoint && response.request().method() === 'POST'),
    page.locator('.quilt-slash-menu').getByRole('option', { name: t('dbx.create.form'), exact: true }).click(),
  ]);
  assert.equal(insertedForm.ok(), true, await insertedForm.text());
  const { sourceId: formSourceId } = await insertedForm.json() as { sourceId: string };
  const inlineForm = page.locator('.quilt-inline-form');
  await inlineForm.getByRole('tab', { name: '양식 작성기', exact: true }).waitFor();
  await inlineForm.getByRole('tab', { name: '응답', exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/${formDocument.id}`);
  await page.getByText('유지할 문장', { exact: true }).waitFor();
  assert.equal(await inlineForm.getByLabel(t('dbx.form.questionLabel'), { exact: true }).count(), 2);
  const formSource = await req<Page>(`/api/pages/${formSourceId}`);
  assert.equal(formSource.parentId, formDocument.id);
  const savedForm = await req<DbData>(`/api/database/${formSourceId}`);
  assert.equal(savedForm.rows.length, 0);
  const formBuilder = inlineForm.locator('.qdb-form-editor');
  await formBuilder.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  const shareForm = page.getByRole('dialog', { name: t('dbx.form.share'), exact: true });
  const respond = shareForm.getByRole('link', { name: t('dbx.form.open'), exact: true });
  await respond.waitFor();
  const formRespondent = await member.newPage();
  formRespondent.on('pageerror', (error) => errors.push(error.message));
  await formRespondent.goto(`${origin}${await respond.getAttribute('href')}`);
  await formRespondent.getByRole('textbox', { name: '질문 1', exact: true }).fill('새 폼에 제출한 내용');
  await formRespondent.getByRole('radio', { name: '옵션 2', exact: true }).check();
  await formRespondent.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await formRespondent.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  await formRespondent.close();
  await page.reload();
  await inlineForm.getByRole('tab', { name: '응답', exact: true }).click();
  await inlineForm.getByText('응답자', { exact: true }).waitFor();
  const responseRow = inlineForm.locator('[data-row-id]').filter({ hasText: '새 폼에 제출한 내용' });
  await responseRow.getByText('Member', { exact: true }).waitFor();
  await responseRow.getByText('옵션 2', { exact: true }).waitFor();
  assert.equal((await req<DbData>(`/api/database/${formSourceId}`)).rows[0]?.createdBy, 'member');
  console.log('Verified: /폼 creates an inline form, keeps surrounding document content, and records a workspace respondent in its response table');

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

  stage = 'document page menu exports authored content and its accessible descendants';
  const exportDoc = await create('한글 내보내기 문서');
  const exportChild = await req<Page>('/api/pages', 'POST', {
    title: '한글 참고 문서', type: 'doc', scope: 'personal', parentId: exportDoc.id,
  });
  const exportDatabase = await req<Page>('/api/pages', 'POST', {
    title: '한글 하위 작업표', type: 'database', scope: 'personal', parentId: exportDoc.id,
  });
  const documentHeading = '문서 내보내기 제목';
  const documentParagraph = '문서 본문을 한글로 확인합니다.';
  const documentLiteral = '<em data-export-fixture="true">태그를 그대로 표시</em>';
  const documentList = '목록 내용이 유지됩니다.';
  const documentCode = 'const 값 = 3;';
  const childBody = '참고 문서에 저장한 본문';
  const rowBody = '작업표 행에만 있는 문서 본문';
  const documentComment = '문서의 내보내기 선택 댓글';
  const includedRow = '본문이 있는 한글 행';
  const lazyRow = '문서 열기 전 한글 행';
  const uploadedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const upload = await owner.request.post(`${origin}/api/upload`, {
    headers: { 'X-Workspace-Id': workspace.id },
    multipart: { file: { name: '원본.png', mimeType: 'image/png', buffer: uploadedPng } },
  });
  assert.equal(upload.ok(), true, await upload.text());
  const { url: assetUrl } = await upload.json() as { url: string };
  const assetName = assetUrl.split('/').at(-1)!;
  assert.match(assetUrl, /^\/uploads\/[\w-]+\.png$/);
  const segment = (text: string, styles: Extract<InlineContent, { type: 'text' }>['styles'] = {}): InlineContent =>
    ({ type: 'text', text, styles });
  const block = (id: string, type: Block['type'], content: InlineContent[], props: BlockProps = {}): Block =>
    ({ id, type, props, content, children: [] });
  const saveBody = (id: string, blocks: Block[]) =>
    req(`/api/pages/${id}/content`, 'PUT', { content: JSON.stringify(blocks) });
  await saveBody(exportDoc.id, [
    block('export-heading', 'heading', [segment(documentHeading)], { level: 2 }),
    block('export-body', 'paragraph', [segment(documentParagraph, { bold: true }), segment(` ${documentLiteral}`)]),
    block('export-list', 'bulletListItem', [segment(documentList)]),
    block('export-code', 'codeBlock', [segment(documentCode)], { language: 'javascript' }),
    block('export-png', 'urlEmbed', [], { url: assetUrl }),
  ]);
  await saveBody(exportChild.id, [block('export-child-body', 'paragraph', [segment(childBody)])]);
  const dbApi = `/api/database/${exportDatabase.id}`;
  const now = new Date().toISOString();
  for (const [id, title] of [['populated-row', includedRow], ['lazy-row', lazyRow]]) {
    await req(`${dbApi}/mutate`, 'POST', {
      type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now },
    });
  }
  const { pageId: exportedRowPageId } = await req<{ pageId: string }>(`${dbApi}/row/populated-row/page`);
  await saveBody(exportedRowPageId, [block('export-row-body', 'paragraph', [segment(rowBody)])]);
  const exportLink = crypto.randomUUID();
  const exportData = await req<DbData>(dbApi);
  await req(`${dbApi}/linked`, 'POST', {
    id: exportLink, pageId: exportDoc.id, view: { ...exportData.views[0], id: exportLink,
      filters: [{ id: 'inline-filter', propertyId: 'title', operator: 'equals', value: includedRow }] },
  });
  const privateLinkedSource = await req<Page>('/api/pages', 'POST', { title: '내보내기 비공개 원본', type: 'database', scope: 'personal' });
  const privateSourceApi = `/api/database/${privateLinkedSource.id}`;
  const privateLink = crypto.randomUUID();
  const privateData = await req<DbData>(privateSourceApi);
  await req(`${privateSourceApi}/linked`, 'POST', {
    id: privateLink, pageId: exportDoc.id, view: { ...privateData.views[0], id: privateLink },
  });
  await req(`/api/comments/${exportDoc.id}`, 'POST', { text: documentComment });
  for (const email of ['member@example.test', 'guest@example.test'])
    await req(`/api/pages/${exportDoc.id}/sharing/people`, 'POST', { email, permission: 'view' });
  const linkedAccess = await member.request.get(`${origin}/api/database/linked/${privateLink}?hostPageId=${exportDoc.id}`, {
    headers: { 'X-Workspace-Id': workspace.id },
  });
  assert.ok([403, 404].includes(linkedAccess.status()));

  const exportDocUrl = `${origin}/${exportDoc.id}`;
  const documentActions = (tab: BrowserPage) => tab.locator('.document-page-menu');
  const documentExport = (tab: BrowserPage) => documentActions(tab).locator('[data-page-action="export"]');
  const openDocumentExport = async (tab: BrowserPage = page) => {
    await documentActions(tab).locator('[data-page-action-menu-trigger]').click();
    await documentExport(tab).click();
    const dialog = tab.locator('dialog[data-page-export-kind="document"][open]');
    await dialog.waitFor();
    return dialog;
  };
  const downloadDocument = async (extension: 'pdf' | 'zip', tab: BrowserPage = page) => {
    const [download] = await Promise.all([
      tab.waitForEvent('download'), tab.locator('[data-database-export-confirm]').click(),
    ]);
    assert.equal(await download.failure(), null);
    assert.equal(download.suggestedFilename(), `${exportDoc.title}.${extension}`);
    await tab.locator('dialog[data-page-export-kind="document"]').waitFor({ state: 'hidden' });
    return download.path();
  };
  const enableDescendants = async (dialog: Awaited<ReturnType<typeof openDocumentExport>>) => {
    await dialog.locator('[data-database-export-subpages]').check();
    await dialog.locator('[data-database-export-folders]').check();
  };
  const archiveText = (entries: ReadonlyMap<string, Buffer>, name: string) => {
    const bytes = entries.get(name);
    assert.ok(bytes, `Missing archive entry: ${name}`);
    return bytes.toString('utf8');
  };
  const extractArchive = (entries: ReadonlyMap<string, Buffer>) => {
    const extracted = mkdtempSync(join(directory, 'document-export-'));
    for (const [name, bytes] of entries) {
      const path = resolve(extracted, name);
      assert.ok(path.startsWith(`${extracted}${sep}`));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    return (name: string) => join(extracted, name);
  };

  const inspectedUploadUrls: string[] = [];
  page.on('request', (entry) => {
    const requestUrl = new URL(entry.url());
    if (requestUrl.pathname === '/api/og' && requestUrl.searchParams.get('url') === assetUrl) inspectedUploadUrls.push(entry.url());
  });
  await page.goto(exportDocUrl);
  await page.getByText(documentHeading, { exact: true }).waitFor();
  const authoredImage = page.locator(`[data-block-id="export-png"] img[src="${assetUrl}"]`);
  assert.deepEqual(await authoredImage.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }), [1, 1]);
  assert.deepEqual(inspectedUploadUrls, []);
  let exportDialog = await openDocumentExport();
  assert.equal(await exportDialog.locator('[data-database-export-format]').inputValue(), 'markdown');
  await exportDialog.locator('[data-database-export-scope]').waitFor();
  assert.equal(await exportDialog.locator('[data-database-export-scope]').inputValue(), 'current');
  await exportDialog.locator('[data-database-export-content]').selectOption('no_files');
  await enableDescendants(exportDialog);
  const markdown = readExportZip(await downloadDocument('zip'));
  const markdownRoot = archiveText(markdown, `${exportDoc.title}.md`);
  for (const text of [documentHeading, documentParagraph, documentList, documentCode]) assert.ok(markdownRoot.includes(text));
  assert.ok(archiveText(markdown, `${exportDoc.title}/${exportChild.title}.md`).includes(childBody));
  const childDatabaseCsv = archiveText(markdown, `${exportDoc.title}/${exportDatabase.title}.csv`);
  assert.ok(childDatabaseCsv.includes(includedRow) && childDatabaseCsv.includes(lazyRow));
  assert.ok(archiveText(markdown, `${exportDoc.title}/${exportDatabase.title}/${includedRow}.md`).includes(rowBody));
  assert.equal(markdownRoot.includes(documentComment), false);
  assert.equal(markdownRoot.includes(assetUrl), false);
  assert.equal(markdown.has(`assets/${assetName}`), false);

  exportDialog = await openDocumentExport();
  await exportDialog.locator('[data-database-export-format]').selectOption('pdf');
  assert.equal(await exportDialog.locator('[data-database-export-subpages]').isChecked(), false);
  const directDocumentPdf = await downloadDocument('pdf');
  assert.equal(readFileSync(directDocumentPdf).subarray(0, 5).toString('ascii'), '%PDF-');
  const directContent = poppler('pdftotext', ['-layout', '-enc', 'UTF-8', directDocumentPdf, '-']);
  if (directContent !== undefined) {
    for (const text of [exportDoc.title, documentHeading, documentParagraph, documentList, documentCode, includedRow, privateLinkedSource.title])
      assert.ok(directContent.includes(text), `Missing direct PDF text: ${text}`);
    for (const text of [childBody, rowBody, lazyRow, documentComment]) assert.equal(directContent.includes(text), false);
  }
  const directImages = poppler('pdfimages', ['-list', directDocumentPdf]);
  if (directImages !== undefined) assert.match(directImages, /^\s+1\s+0\s+image\s+1\s+1\s/mu);

  exportDialog = await openDocumentExport();
  assert.equal(await exportDialog.locator('[data-database-export-format]').inputValue(), 'pdf');
  await enableDescendants(exportDialog);
  await screenshot('document-export-pdf');
  const pdfArchivePath = await downloadDocument('zip');
  const pdf = readExportZip(pdfArchivePath);
  const pdfFiles = new Map([
    [`${exportDoc.title}.pdf`, documentHeading],
    [`${exportDoc.title}/${exportChild.title}.pdf`, childBody],
    [`${exportDoc.title}/${exportDatabase.title}.pdf`, includedRow],
    [`${exportDoc.title}/${exportDatabase.title}/${includedRow}.pdf`, rowBody],
    [`${exportDoc.title}/${exportDatabase.title}/${lazyRow}.pdf`, lazyRow],
  ]);
  const pdfAsset = `assets/${assetName}`;
  assert.deepEqual([...pdf.keys()].sort(), [...pdfFiles.keys(), pdfAsset].sort());
  assert.deepEqual(pdf.get(pdfAsset), uploadedPng);
  const pdfFile = extractArchive(pdf);
  for (const [name, expected] of pdfFiles) {
    assert.equal(pdf.get(name)?.subarray(0, 5).toString('ascii'), '%PDF-', name);
    const text = poppler('pdftotext', ['-layout', '-enc', 'UTF-8', pdfFile(name), '-']);
    if (text !== undefined) assert.ok(text.includes(expected), `Missing text in ${name}: ${expected}`);
  }
  writeFileSync(join(root, '.playwright-mcp/page-creation-document-export-pdf.zip'), readFileSync(pdfArchivePath));
  poppler('pdftoppm', ['-png', '-singlefile', '-scale-to', '1150', pdfFile(`${exportDoc.title}.pdf`),
    join(root, '.playwright-mcp/page-creation-document-export-pdf-root')]);

  exportDialog = await openDocumentExport();
  await exportDialog.locator('[data-database-export-format]').selectOption('html');
  assert.equal(await exportDialog.locator('[data-database-export-comments]').isChecked(), false);
  const htmlRootName = `${exportDoc.title}.html`;
  const withoutComments = readExportZip(await downloadDocument('zip'));
  const currentHtmlRoot = archiveText(withoutComments, htmlRootName);
  assert.ok(currentHtmlRoot.includes(includedRow));
  assert.equal(currentHtmlRoot.includes(lazyRow), false);
  assert.equal(currentHtmlRoot.includes(documentComment), false);
  assert.equal(withoutComments.has(`${exportDoc.title}/${exportChild.title}.html`), false);
  exportDialog = await openDocumentExport();
  await enableDescendants(exportDialog);
  await exportDialog.locator('[data-database-export-comments]').check();
  const html = readExportZip(await downloadDocument('zip'));
  assert.deepEqual(html.get(pdfAsset), uploadedPng);
  assert.ok(archiveText(html, htmlRootName).includes(documentComment));
  assert.ok(archiveText(html, `${exportDoc.title}/${exportDatabase.title}.html`).includes(includedRow));
  assert.ok(archiveText(html, `${exportDoc.title}/${exportDatabase.title}/${includedRow}.html`).includes(rowBody));
  const htmlFile = extractArchive(html);
  const offline = await browser.newContext({ offline: true });
  await offline.route(/^https?:\/\//i, (route) => route.abort('internetdisconnected'));
  const archivedPage = await offline.newPage();
  await archivedPage.goto(pathToFileURL(htmlFile(htmlRootName)).href);
  await archivedPage.getByRole('heading', { name: documentHeading, exact: true }).waitFor();
  await archivedPage.locator('strong').getByText(documentParagraph, { exact: true }).waitFor();
  await archivedPage.locator('li').getByText(documentList, { exact: true }).waitFor();
  await archivedPage.locator('pre').getByText(documentCode, { exact: true }).waitFor();
  await archivedPage.getByText(documentLiteral, { exact: false }).waitFor();
  assert.equal(await archivedPage.locator('[data-export-fixture]').count(), 0);
  assert.equal(await archivedPage.getByText(documentComment, { exact: true }).count(), 1);
  const archivedChild = archivedPage.getByRole('link', { name: exportChild.title, exact: true });
  await archivedChild.click();
  await archivedPage.getByText(childBody, { exact: true }).waitFor();
  assert.equal(archivedPage.url(), pathToFileURL(htmlFile(`${exportDoc.title}/${exportChild.title}.html`)).href);
  await offline.close();

  stage = 'document export allows read-only workspace members but restricts guests';
  await reader.goto(exportDocUrl);
  await reader.getByText(documentHeading, { exact: true }).waitFor();
  assert.equal(await reader.locator('.quilt-editable[contenteditable="true"]').count(), 0);
  const readerExport = await openDocumentExport(reader);
  await readerExport.locator('[data-database-export-format]').selectOption('html');
  await readerExport.locator('[data-database-export-scope]').selectOption('default');
  await readerExport.locator('[data-database-export-content]').selectOption('no_files');
  const readOnlyArchive = readExportZip(await downloadDocument('zip', reader));
  const readOnlyRoot = archiveText(readOnlyArchive, htmlRootName);
  assert.ok(readOnlyRoot.includes(documentHeading) && readOnlyRoot.includes(includedRow) && readOnlyRoot.includes(lazyRow));
  assert.equal(readOnlyRoot.includes(privateLinkedSource.title), false);
  assert.equal(readOnlyArchive.has(pdfAsset), false);
  await visitor.goto(exportDocUrl);
  await visitor.getByText(documentHeading, { exact: true }).waitFor();
  assert.equal(await visitor.locator('.quilt-editable[contenteditable="true"]').count(), 0);
  await documentActions(visitor).locator('[data-page-action-menu-trigger]').click();
  await documentActions(visitor).getByRole('menu').waitFor();
  await documentActions(visitor).locator('[data-page-action="page-analytics"]').waitFor();
  assert.equal(await documentExport(visitor).count(), 0);
  assert.equal(await visitor.locator('dialog[data-page-export-kind="document"][open]').count(), 0);
  await req(`/api/pages/${exportDoc.id}/sharing/people/guest`, 'PUT', { permission: 'full' });
  await visitor.reload();
  await openDocumentExport(visitor);
  await visitor.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  const compactExport = await openDocumentExport();
  await compactExport.locator('[data-database-export-format]').selectOption('markdown');
  await compactExport.locator('[data-database-export-content]').waitFor();
  await compactExport.locator('[data-database-export-subpages]').waitFor();
  assert.equal(await compactExport.locator('[data-database-export-folders]').isVisible(), false);
  await screenshot('document-export-compact');
  await page.keyboard.press('Escape');
  await compactExport.waitFor({ state: 'hidden' });
  console.log('Verified: ordinary page export downloads original content, nested Korean PDFs, Markdown and CSV, offline HTML and opt-in comments with correct access');

  stage = 'mobile workspace navigation gives ordinary pages the viewport and keeps focus in an overlay';
  const mobileNavigation = page.locator('[data-workspace-navigation-trigger]:visible');
  const workspaceSidebar = page.locator('#quilt-workspace-navigation');
  const workspaceMain = page.locator('.app-layout > main');
  const navigationBackdrop = page.locator('[data-workspace-navigation-backdrop]');
  const navigationClose = workspaceSidebar.locator('[data-workspace-navigation-close]');
  const assertMobileNavigation = async (open: boolean) => {
    await page.waitForFunction(({ open }) => {
      const sidebar = document.getElementById('quilt-workspace-navigation');
      const main = document.querySelector('.app-layout > main');
      if (!sidebar || !main || sidebar.hasAttribute('inert') !== !open || main.hasAttribute('inert') !== open) return false;
      const bounds = sidebar.getBoundingClientRect();
      const visible = getComputedStyle(sidebar).visibility === 'visible';
      return open ? visible && Math.abs(bounds.left) < 1 && bounds.right > 100 : !visible || bounds.right <= 1;
    }, { open });
    await (open ? navigationBackdrop : mobileNavigation).waitFor();
    assert.equal(await mobileNavigation.getAttribute('aria-expanded'), String(open));
    assert.equal(await navigationBackdrop.isVisible(), open);
  };
  const checkMobileWidth = async () => {
    const bounds = await workspaceMain.boundingBox();
    assert.ok(bounds && Math.abs(bounds.x) < 1 && bounds.width >= 389, `Expected the 390px viewport, got ${JSON.stringify(bounds)}`);
  };
  const openMobileNavigation = async () => {
    await mobileNavigation.click();
    await assertMobileNavigation(true);
  };
  const waitForNavigationFocus = () => page.locator('[data-workspace-navigation-trigger]:visible:focus').waitFor();
  await assertMobileNavigation(false);
  await checkMobileWidth();
  await screenshot('document-sidebar-closed');
  await openMobileNavigation();
  await checkMobileWidth();
  await workspaceSidebar.locator('[data-workspace-navigation-close]:focus').waitFor();
  await screenshot('document-sidebar-drawer');
  const workspaceMenu = page.locator('.workspace-account-menu');
  await workspaceSidebar.locator('.sidebar-header-btn').click();
  await workspaceMenu.waitFor();
  await page.keyboard.press('Escape');
  await workspaceMenu.waitFor({ state: 'hidden' });
  await assertMobileNavigation(true);
  await page.keyboard.press('Escape');
  await assertMobileNavigation(false);
  await waitForNavigationFocus();

  await openMobileNavigation();
  const backdropBounds = await navigationBackdrop.boundingBox();
  const openSidebarBounds = await workspaceSidebar.boundingBox();
  assert.ok(backdropBounds && openSidebarBounds && openSidebarBounds.x + openSidebarBounds.width < 375);
  await page.mouse.click(375, backdropBounds.y + backdropBounds.height / 2);
  await assertMobileNavigation(false);
  await waitForNavigationFocus();

  await openMobileNavigation();
  await workspaceSidebar.locator(`a[href="/${personalParent.id}"]`).click();
  await page.waitForURL(`${origin}/${personalParent.id}`);
  await documentBody.waitFor();
  await assertMobileNavigation(false);
  await checkMobileWidth();

  stage = 'mobile workspace routes share the same sidebar and the full content width';
  await page.goto(`${origin}/${crypto.randomUUID()}`);
  await workspaceMain.getByText(t('app.pageNotFound'), { exact: true }).waitFor();
  await assertMobileNavigation(false);
  await openMobileNavigation();
  await workspaceSidebar.locator('a.sidebar-home-link').click();
  await page.waitForURL(`${origin}/`);
  await workspaceMain.locator('.home-welcome').waitFor();
  await assertMobileNavigation(false);
  for (const [path, contentSelector] of [
    [`/${exportDatabase.id}`, '.qdb-table'],
    [`/${exportDatabase.id}?linkedView=${exportLink}`, '.qdb-table'],
    ['/inbox', '[data-inbox-page]'],
    ['/trash', '.page-title'],
    ['/', '.home-welcome'],
  ]) {
    await page.goto(`${origin}${path}`);
    await workspaceMain.locator(contentSelector).waitFor();
    await assertMobileNavigation(false);
    await checkMobileWidth();
    await openMobileNavigation();
    await navigationClose.click();
    await assertMobileNavigation(false);
  }

  await openMobileNavigation();
  await page.setViewportSize({ width: 1360, height: 960 });
  await mobileNavigation.waitFor({ state: 'hidden' });
  await navigationBackdrop.waitFor({ state: 'hidden' });
  const desktopSidebar = await workspaceSidebar.boundingBox(), desktopMain = await workspaceMain.boundingBox();
  assert.ok(desktopSidebar && desktopMain && Math.abs(desktopSidebar.x) < 1 && desktopSidebar.width > 200);
  assert.ok(Math.abs(desktopMain.x - (desktopSidebar.x + desktopSidebar.width)) < 1);
  assert.equal(await workspaceSidebar.getAttribute('inert'), null);
  assert.equal(await workspaceMain.getAttribute('inert'), null);
  await page.setViewportSize({ width: 390, height: 844 });
  await assertMobileNavigation(false);
  await page.setViewportSize({ width: 1360, height: 960 });

  stage = 'anonymous published pages never show workspace navigation';
  const publicContent = (await req<Page & { content: string }>(`/api/pages/${exportChild.id}`)).content;
  const publicationPath = `/api/hosting/pages/${exportChild.id}/publication`;
  const { publication } = await req<{ publication: { slug: string } }>(publicationPath, 'PUT', {
    title: exportChild.title, content: publicContent,
  });
  const anonymous = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const publicPage = await anonymous.newPage();
  publicPage.on('pageerror', (error) => errors.push(error.message));
  await publicPage.goto(`${origin}/s/${publication.slug}`);
  await publicPage.getByText(childBody, { exact: true }).waitFor();
  assert.equal(await publicPage.locator('.sidebar, [data-workspace-navigation-trigger]').count(), 0);
  await anonymous.close();
  await req(publicationPath, 'DELETE');
  console.log('Verified: compact workspace sidebar overlays content, restores focus, closes on navigation, and stays off anonymous pages');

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
  assert.ok(beforeScroll.y > 350 && beforeScroll.y + beforeScroll.height <= 408);
  await workspaceButton.click();
  const switcherBounds = (await workspaceMenu.boundingBox())!;
  assert.equal(switcherBounds.width, 300);
  assert.ok(switcherBounds.y >= 8 && switcherBounds.y + switcherBounds.height <= beforeScroll.y);
  await page.keyboard.press('ArrowDown');
  assert.ok(await workspaceMenu.locator('.workspace-menu-actions button').nth(1).evaluate(button => button === document.activeElement));
  await page.keyboard.press('Escape');
  await workspaceButton.and(page.locator(':focus')).waitFor();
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
  await assertMobileNavigation(false);
  await openMobileNavigation();
  await assertSingleSidebarCreateAction();
  const narrowActionPosition = (await newPageButton.boundingBox())!;
  assert.ok(narrowActionPosition.x >= 0 && narrowActionPosition.x + narrowActionPosition.width <= 390);
  await screenshot('sidebar-actions-narrow');
  const compactDoc = await createdBy(() => newPageButton.press('Space'), 'doc');
  assertPage(compactDoc, { type: 'doc' });
  await assertMobileNavigation(false);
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
