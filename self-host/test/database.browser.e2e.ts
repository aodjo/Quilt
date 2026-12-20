import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Locator, type Page as BrowserPage, type Request as BrowserRequest } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import worker from '../../worker/src/index';
import type { AppEnv, Comment, CommentTextRange, Page } from '../../worker/src/types';
import type { DbData, DbFilter, DbMutation, DbProperty, DbRow, DbValue } from '../../worker/src/lib/database-types';
import type { DbTemplateRepeat } from '../../worker/src/lib/database-recurrence';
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
    (value, [name, replacement]) => value.replaceAll(`{${name}}`, replacement),
    messages[key] ?? key,
  );
const directory = mkdtempSync(join(tmpdir(), 'quilt-database-browser-'));
const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
db.sqlite.exec(
  "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1)",
);
const workspace = await createWorkspace(db.binding(), 'owner', '데이터베이스 검증');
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
  { SESSION_SECRET: 'database-browser-fixture-secret-with-32-characters', PUBLIC_ORIGIN: origin,
    FORM_EMAIL_FROM: 'Quilt <forms@example.test>', RESEND_API_KEY: 'browser-fixture-no-delivery' },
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
  for (const id of ['owner', 'member']) {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const pair = response.headers.get('set-cookie')!.split(';')[0],
      at = pair.indexOf('=');
    const context = await browser.newContext({
      locale: 'ko-KR',
      timezoneId: 'Asia/Seoul',
      viewport: { width: 1440, height: 1000 },
    });
    await context.addCookies([
      { name: pair.slice(0, at), value: decodeURIComponent(pair.slice(at + 1)), url: origin },
    ]);
    await context.addInitScript(() => {
      localStorage.setItem('quilt.locale', 'ko');
      if (!localStorage.getItem('theme')) localStorage.setItem('theme', 'light');
    });
    contexts.push(context);
  }
  const [owner, member] = contexts;
  const request = async <T>(
    context: BrowserContext,
    path: string,
    method = 'GET',
    data?: unknown,
  ): Promise<T> => {
    const response = await context.request.fetch(`${origin}${path}`, {
      method,
      headers: { 'X-Workspace-Id': workspace.id },
      ...(data === undefined ? {} : { data }),
    });
    assert.equal(
      response.ok(),
      true,
      `${method} ${path}: ${response.status()} ${await response.text()}`,
    );
    return (await response.json()) as T;
  };
  const create = (title: string) =>
    request<Page>(owner, '/api/pages', 'POST', { title, type: 'database', scope: 'personal' });
  const target = await create('예산'),
    source = await create('프로젝트');
  const endpoint = `/api/database/${source.id}`;
  const get = () => request<DbData>(owner, endpoint);
  const mutate = (action: DbMutation, id = source.id) =>
    request<DbData>(owner, `/api/database/${id}/mutate`, 'POST', action);
  const trackedRowUpdate = (action: DbMutation) => {
    assert.ok(action.type === 'row.update' && action.historyId);
    const { historyId, ...update } = action;
    return update;
  };
  const now = new Date().toISOString(),
    today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  const due = `${today.slice(0, 7)}-15`;
  const row = (id: string, title: string, cells: Record<string, DbValue> = {}) => ({
    id,
    cells: { title, ...cells },
    createdAt: now,
    updatedAt: now,
  });
  await mutate(
    { type: 'property.add', property: { id: 'cost', name: '비용', type: 'number' } },
    target.id,
  );
  await mutate({ type: 'row.add', row: row('budget-infra', '인프라', { cost: 50 }) }, target.id);
  await mutate({ type: 'row.add', row: row('budget-design', '디자인', { cost: 80 }) }, target.id);
  const properties: DbProperty[] = [
    { id: 'price', name: '금액', type: 'number' },
    { id: 'qty', name: '수량', type: 'number' },
    {
      id: 'status',
      name: '진행 상태',
      type: 'status',
      options: [
        { id: 'todo', name: '시작 전', color: 'gray' },
        { id: 'doing', name: '진행 중', color: 'blue' },
        { id: 'done', name: '완료', color: 'green' },
      ],
    },
    {
      id: 'priority',
      name: '우선순위',
      type: 'select',
      options: [
        { id: 'low', name: '낮음', color: 'gray' },
        { id: 'high', name: '높음', color: 'red' },
      ],
    },
    {
      id: 'tags',
      name: '태그',
      type: 'multi_select',
      options: [
        { id: 'frontend', name: '프런트엔드', color: 'purple' },
        { id: 'backend', name: '백엔드', color: 'orange' },
      ],
    },
    { id: 'checked', name: '검토 완료', type: 'checkbox' },
    { id: 'due', name: '마감일', type: 'date' },
    { id: 'related', name: '연관 예산', type: 'relation', relation: { databaseId: target.id } },
    {
      id: 'budgetSum',
      name: '예산 합계',
      type: 'rollup',
      rollup: { relationPropertyId: 'related', propertyId: 'cost', aggregation: 'sum' },
    },
  ];
  for (const property of properties) await mutate({ type: 'property.add', property });
  await mutate({
    type: 'row.add',
    row: row('alpha', '알파 프로젝트', {
      price: 100,
      qty: 2,
      status: 'todo',
      priority: 'low',
      tags: ['frontend'],
      checked: false,
      due,
      related: ['budget-infra'],
    }),
  });
  await mutate({
    type: 'row.add',
    row: row('beta', '베타 프로젝트', {
      price: 50,
      qty: 3,
      status: 'doing',
      priority: 'high',
      tags: ['backend'],
      checked: true,
      due: `${today.slice(0, 7)}-16`,
      related: ['budget-design'],
    }),
  });
  const page = await owner.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/${source.id}`);
  await page.locator('.qdb-table tbody tr[data-row-id="alpha"]').waitFor();
  const alpha = () => page.locator('.qdb-table tbody tr[data-row-id="alpha"]');
  const cell = (id: string) => alpha().locator(`td[data-property-id="${id}"]`);
  const activate = async (id: string) => {
    await cell(id).locator('.qdb-cell-trigger').click();
  };
  const saveSettled = async () => {
    await page.waitForFunction(
      () => document.querySelector('.qdb-page')?.getAttribute('aria-busy') === 'false',
    );
  };
  const poll = async (check: (data: DbData) => boolean, description: string) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (check(await get())) return;
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    assert.fail(description);
  };
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  const screenshot = (name: string, current: BrowserPage = page) =>
    current.screenshot({
      path: join(root, `.playwright-mcp/database-${name}.png`),
      fullPage: true,
    });
  const openColumnMenu = async (current: BrowserPage, name: string) => {
    await current.getByRole('button', { name: t('dbx.editProperty', { name }), exact: true }).first().click();
    const menu = current.locator('.qdb-column-menu:popover-open');
    await menu.waitFor();
    return menu;
  };
  const openColumnPropertyEditor = async (current: BrowserPage, name: string) => {
    const menu = await openColumnMenu(current, name);
    await menu.getByRole('button', { name: t('dbx.header.editColumn'), exact: true }).click();
  };

  stage = 'database page opens resolved discussion permalinks without changing the selected view';
  const databaseCommentsPath = `/api/comments/${source.id}`;
  const databaseDiscussion = (await request<{ comment: Comment }>(owner, databaseCommentsPath, 'POST', {
    text: '데이터베이스 전체에 남긴 댓글입니다.',
  })).comment;
  const databaseReply = (await request<{ comment: Comment }>(owner, databaseCommentsPath, 'POST', {
    text: '알림에서 바로 열 수 있는 데이터베이스 답글입니다.', parentId: databaseDiscussion.id,
  })).comment;
  await request(owner, `${databaseCommentsPath}/${databaseDiscussion.id}/resolve`, 'PUT');
  const databaseCommentPage = await owner.newPage();
  databaseCommentPage.setDefaultTimeout(15000);
  databaseCommentPage.on('pageerror', (error) => errors.push(error.message));
  const databaseDefaultView = (await get()).defaultViewId;
  const databaseDiscussionUrl = `${origin}/${source.id}?view=${encodeURIComponent(databaseDefaultView)}`;
  await databaseCommentPage.goto(`${databaseDiscussionUrl}&comment=${databaseReply.id}#discussion`);
  const databaseCommentPanel = databaseCommentPage.locator('.thread-sidebar.open');
  const databaseReplyTarget = databaseCommentPanel.locator(`[data-comment-message="${databaseReply.id}"][data-comment-link-target="true"]`);
  await databaseReplyTarget.getByText(databaseReply.text, { exact: true }).waitFor();
  assert.equal(await databaseCommentPanel.locator('[data-comment-status]').inputValue(), 'resolved');
  await screenshot('page-discussion-permalink', databaseCommentPage);
  await databaseCommentPanel.getByRole('button', { name: t('comments.close'), exact: true }).click();
  await databaseCommentPage.waitForURL(`${databaseDiscussionUrl}#discussion`);
  await databaseCommentPage.getByRole('button', { name: t('editor.comments'), exact: true }).click();
  await databaseCommentPanel.waitFor();
  await databaseCommentPage.close();
  console.log('Verified: a full-page database shows its own resolved discussions and opens the exact reply permalink');

  stage = 'property add and edit';
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  const propertyDialog = page.locator('dialog.qdb-property-dialog');
  const addPropertyPicker = page.locator('.qdb-property-type-picker:popover-open');
  const newPropertyName = addPropertyPicker.getByRole('textbox', { name: t('dbx.property.name'), exact: true });
  await newPropertyName.waitFor();
  assert.equal(await newPropertyName.evaluate((input) => input === document.activeElement), true);
  const expectedPickerTypes = [
    ['text', 'text-align-start'], ['number', 'hash'],
    ['select', 'circle-chevron-down'], ['multi_select', 'list'],
    ['status', 'loader'], ['date', 'calendar-days'],
    ['person', 'users-round'], ['file', 'paperclip'],
    ['checkbox', 'square-check'], ['url', 'link-2'],
    ['phone_number', 'phone'], ['email', 'at-sign'],
    ['relation', 'arrow-up-right'], ['rollup', 'layers'],
    ['formula', 'sigma'], ['button', 'mouse-pointer-click'],
    ['unique_id', 'list-ordered'], ['place', 'map-pin'],
    ['created_time', 'calendar-clock'], ['last_edited_time', 'history'],
    ['created_by', 'user-round-plus'], ['last_edited_by', 'user-round-pen'],
  ] as const;
  const pickerOptions = addPropertyPicker.locator('button[data-property-type]:enabled');
  assert.deepEqual(
    await pickerOptions.evaluateAll((options) => options.map((option) => option.getAttribute('data-property-type'))),
    expectedPickerTypes.map(([type]) => type),
  );
  const pickerTypeIcons = addPropertyPicker.locator('[data-property-type] .qdb-property-type-icon > svg');
  const iconShapes = await pickerTypeIcons.evaluateAll((icons) => icons.map((icon) => icon.innerHTML));
  assert.equal(new Set(iconShapes).size, expectedPickerTypes.length, 'Each property type should have a distinct icon');
  for (const [type, icon] of expectedPickerTypes) {
    const option = addPropertyPicker.getByRole('button', { name: t(`dbx.property.type.${type}`), exact: true });
    assert.equal(await option.getAttribute('data-property-type'), type);
    assert.equal(await option.locator(`svg.lucide-${icon}[aria-hidden="true"]`).count(), 1, type);
  }
  await newPropertyName.fill('설명');
  const textType = addPropertyPicker.locator('[data-property-type="text"]');
  const numberType = addPropertyPicker.locator('[data-property-type="number"]');
  const [textRect, numberRect] = await Promise.all([textType.boundingBox(), numberType.boundingBox()]);
  assert.ok(textRect && numberRect && Math.abs(textRect.y - numberRect.y) <= 1 && numberRect.x > textRect.x);
  await addPropertyPicker.getByRole('button', { name: t('dbx.header.propertyIcon'), exact: true }).click();
  await addPropertyPicker.locator('.emoji-picker-search').fill('핀');
  await addPropertyPicker.getByRole('button', { name: '📌', exact: true }).click();
  await addPropertyPicker.screenshot({ path: join(root, '.playwright-mcp/database-property-picker-light.png') });
  await addPropertyPicker.getByRole('button', { name: t('dbx.header.searchTypes'), exact: true }).click();
  const typeSearch = addPropertyPicker.getByRole('searchbox', { name: t('dbx.header.searchTypes'), exact: true });
  for (const query of ['장소', 'place']) {
    await typeSearch.fill(query);
    assert.equal(await pickerOptions.count(), 1);
    const place = addPropertyPicker.getByRole('button', { name: '장소', exact: true });
    assert.equal(await place.getAttribute('data-property-type'), 'place');
    await typeSearch.press('ArrowDown');
    assert.equal(await place.evaluate((option) => option === document.activeElement), true);
    await typeSearch.focus();
  }
  await typeSearch.fill(t('dbx.property.type.text'));
  assert.equal(await pickerOptions.count(), 1);
  assert.equal(await newPropertyName.inputValue(), '설명');
  await typeSearch.press('Enter');
  await addPropertyPicker.waitFor({ state: 'hidden' });
  assert.equal((await get()).schema.properties.find(({ name }) => name === '설명')?.icon, '📌');
  await page.evaluate(() => localStorage.setItem('theme', 'dark'));
  await page.reload();
  await page.locator('.qdb-page[data-theme="dark"]').waitFor();
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await newPropertyName.waitFor();
  const darkIcon = await pickerTypeIcons.first().evaluate((icon) => {
    const { width, height, color } = getComputedStyle(icon);
    return { width, height, color, containerColor: getComputedStyle(icon.parentElement!).color };
  });
  assert.deepEqual([darkIcon.width, darkIcon.height], ['16px', '16px']);
  assert.equal(darkIcon.color, darkIcon.containerColor);
  await addPropertyPicker.screenshot({ path: join(root, '.playwright-mcp/database-property-picker-dark.png') });
  await page.keyboard.press('Escape');
  await addPropertyPicker.waitFor({ state: 'hidden' });
  await page.evaluate(() => localStorage.setItem('theme', 'light'));
  await page.reload();
  await openColumnPropertyEditor(page, '설명');
  await propertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).fill('메모');
  await propertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await propertyDialog.waitFor({ state: 'hidden' });
  const noteId = (await get()).schema.properties.find((property) => property.name === '메모')!.id;
  assert.ok(noteId);
  assert.equal((await get()).schema.properties.find(({ id }) => id === noteId)?.icon, '📌');
  assert.equal(
    await alpha().locator('input,textarea,select').count(),
    0,
    'Idle rows must display values rather than a permanently open form',
  );
  console.log('Verified: anchored property picker renders distinct property icons in light and dark modes, searches types, and persists the chosen name and icon');

  stage = 'unique ID numbers and editable prefix';
  const idSource = await create('Quilt Project Deliveries');
  const idEndpoint = `/api/database/${idSource.id}`;
  await mutate({ type: 'row.add', row: row('item-first', '첫 번째 항목') }, idSource.id);
  await mutate({ type: 'row.add', row: row('item-second', '두 번째 항목') }, idSource.id);
  const idPage = await owner.newPage();
  idPage.on('pageerror', (error) => errors.push(error.message));
  await idPage.addInitScript({
    content: `Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (value) => {
        const { dataset } = document.documentElement;
        if (dataset.rejectIdCopy) throw new DOMException('Clipboard blocked', 'NotAllowedError');
        dataset.copiedId = value;
      },
    });`,
  });
  const clipboardId = () => idPage.evaluate(() => document.documentElement.dataset.copiedId);
  await idPage.goto(`${origin}/${idSource.id}`);
  assert.equal(await idPage.evaluate(() => Object.hasOwn(navigator.clipboard, 'writeText')), true);
  const openIdPicker = () => idPage.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  const idPicker = idPage.locator('.qdb-property-type-picker:popover-open');
  const idType = idPicker.locator('[data-property-type="unique_id"]');
  await openIdPicker();
  await idType.click();
  await idPicker.waitFor({ state: 'hidden' });
  const idData = await request<DbData>(owner, idEndpoint);
  const idProperty = idData.schema.properties.find(({ type }) => type === 'unique_id');
  assert.ok(idProperty);
  const idCell = (rowId: string) => idPage.locator(`tr[data-row-id="${rowId}"] [data-property-id="${idProperty.id}"]`);
  await idCell('item-first').getByText('1', { exact: true }).waitFor();
  await idCell('item-second').getByText('2', { exact: true }).waitFor();
  await idCell('item-first').dblclick();
  assert.equal(await idCell('item-first').getByRole('textbox').count(), 0);
  await openIdPicker();
  assert.equal(await idType.isDisabled(), true);
  await idPage.keyboard.press('Escape');
  await idPicker.waitFor({ state: 'hidden' });
  await openColumnPropertyEditor(idPage, idProperty.name);
  const idEditor = idPage.locator('dialog.qdb-property-dialog');
  const prefixField = idEditor.getByRole('textbox', { name: t('dbx.property.idPrefix'), exact: false });
  const saveIdProperty = idEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  await idEditor.getByRole('button', { name: t('dbx.property.useSuggestedIdPrefix'), exact: true }).click();
  assert.equal(await prefixField.inputValue(), 'QPD');
  assert.equal(await prefixField.evaluate((element) => element === document.activeElement), true);
  const suggestedIdData = await request<DbData>(owner, idEndpoint);
  assert.equal(suggestedIdData.schema.properties.find(({ id }) => id === idProperty.id)?.uniqueIdPrefix ?? '', '');
  await prefixField.fill('QA!');
  assert.equal(await saveIdProperty.isDisabled(), true);
  await prefixField.fill('qa');
  await saveIdProperty.click();
  await idEditor.waitFor({ state: 'hidden' });
  await idCell('item-first').getByText('QA-1', { exact: true }).waitFor();
  await idCell('item-second').getByText('QA-2', { exact: true }).waitFor();
  await idPage.mouse.move(0, 0);
  const idCopy = idCell('item-first').getByRole('button', { name: t('dbx.cell.copyId'), exact: true });
  assert.equal(await idCopy.evaluate((button) => getComputedStyle(button).opacity), '0');
  await idCell('item-first').focus();
  await idCell('item-first').hover();
  assert.equal(await idCopy.evaluate((button) => getComputedStyle(button).opacity), '1');
  await idCopy.click();
  await idCell('item-first').getByText(t('dbx.cell.idCopied'), { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await clipboardId(), 'QA-1');
  assert.equal(await idCell('item-first').evaluate((cell) => cell === document.activeElement), true);
  const otherIdCopy = idCell('item-second').getByRole('button', { name: t('dbx.cell.copyId'), exact: true });
  await otherIdCopy.press('Enter');
  assert.equal(await clipboardId(), 'QA-2');
  await idPage.goto(`${origin}/qa-1`);
  const openedIdRow = await request<{ pageId: string }>(owner, `${idEndpoint}/row/item-first/page`);
  await idPage.waitForURL(`${origin}/${openedIdRow.pageId}`);
  await idPage.getByRole('heading', { name: '첫 번째 항목', exact: true }).waitFor();
  const detailId = idPage.locator('.document-page .qdb-id-value').filter({ hasText: 'QA-1' });
  await detailId.hover();
  await detailId.getByRole('button', { name: t('dbx.cell.copyId'), exact: true }).click();
  await detailId.getByText(t('dbx.cell.idCopied'), { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await clipboardId(), 'QA-1');
  await idPage.goto(`${origin}/QA-9999`);
  await idPage.getByText(t('app.pageNotFound'), { exact: true }).waitFor();
  const signedOut = await browser.newContext({ locale: 'ko-KR' });
  try {
    const link = await signedOut.newPage();
    await link.goto(`${origin}/QA-1`);
    await link.waitForURL((url) => url.pathname === '/login' && url.searchParams.get('redirect') === '/QA-1');
  } finally {
    await signedOut.close();
  }
  const remoteWorkspace = await createWorkspace(db.binding(), 'owner', '다른 작업 공간');
  const remoteDatabaseResponse = await owner.request.post(`${origin}/api/pages`, {
    headers: { 'X-Workspace-Id': remoteWorkspace.id },
    data: { title: '원격 식별 번호 확인', type: 'database', scope: 'personal' },
  });
  assert.equal(remoteDatabaseResponse.status(), 200);
  const remoteDatabase = await remoteDatabaseResponse.json() as Page;
  await mutate({ type: 'property.add', property: { id: 'code', name: 'ID', type: 'unique_id', uniqueIdPrefix: 'REMOTE' } }, remoteDatabase.id);
  await mutate({ type: 'row.add', row: row('remote', '다른 작업 공간 항목') }, remoteDatabase.id);
  const workspaceCheck = await browser.newContext({ locale: 'ko-KR' });
  try {
    await workspaceCheck.addCookies(await owner.cookies());
    await workspaceCheck.addInitScript((id) => localStorage.setItem('quilt.workspace.owner', id), workspace.id);
    const remotePage = await workspaceCheck.newPage();
    await remotePage.goto(`${origin}/REMOTE-1`);
    await remotePage.getByRole('heading', { name: '다른 작업 공간 항목', exact: true }).waitFor();
    assert.equal(await remotePage.evaluate(() => localStorage.getItem('quilt.workspace.owner')), remoteWorkspace.id);
  } finally {
    await workspaceCheck.close();
  }
  await mutate({ type: 'row.delete', id: 'item-second' }, idSource.id);
  await mutate({ type: 'row.add', row: row('item-third', '세 번째 항목') }, idSource.id);
  await idPage.goto(`${origin}/${idSource.id}`);
  await idCell('item-third').getByText('QA-3', { exact: true }).waitFor();
  assert.equal(await idCell('item-second').count(), 0);
  await openColumnPropertyEditor(idPage, idProperty.name);
  await prefixField.fill('ticket');
  await saveIdProperty.click();
  const prefixReview = idEditor.getByRole('group', { name: t('dbx.property.confirmIdPrefix'), exact: true });
  await prefixReview.waitFor();
  const cancelPrefix = prefixReview.getByRole('button', { name: t('dbx.property.cancel'), exact: true });
  assert.equal(await cancelPrefix.evaluate((element) => element === document.activeElement), true);
  await cancelPrefix.click();
  await prefixReview.waitFor({ state: 'hidden' });
  assert.equal(await saveIdProperty.evaluate((element) => element === document.activeElement), true);
  assert.equal(await prefixField.inputValue(), 'ticket');
  const cancelledPrefix = await request<DbData>(owner, idEndpoint);
  assert.equal(cancelledPrefix.schema.properties.find(({ id }) => id === idProperty.id)?.uniqueIdPrefix, 'QA');
  await saveIdProperty.click();
  const applyPrefix = prefixReview.getByRole('button', { name: t('dbx.property.applyIdPrefix'), exact: true });
  await applyPrefix.click();
  await idEditor.waitFor({ state: 'hidden' });
  await idCell('item-first').getByText('TICKET-1', { exact: true }).waitFor();
  await idCell('item-third').getByText('TICKET-3', { exact: true }).waitFor();
  await idPage.goto(`${origin}/QA-1`);
  await idPage.getByText(t('app.pageNotFound'), { exact: true }).waitFor();
  await idPage.goto(`${origin}/TICKET-1`);
  await idPage.waitForURL(`${origin}/${openedIdRow.pageId}`);
  await idPage.goto(`${origin}/${idSource.id}`);
  await openColumnPropertyEditor(idPage, idProperty.name);
  await prefixField.fill('');
  await saveIdProperty.click();
  await applyPrefix.click();
  await idEditor.waitFor({ state: 'hidden' });
  await idCell('item-first').getByText('1', { exact: true }).waitFor();
  await idCell('item-first').hover();
  await idCopy.click();
  assert.equal(await clipboardId(), '1');
  await idPage.evaluate(() => { document.documentElement.dataset.rejectIdCopy = 'true'; });
  await idCopy.click();
  await idCell('item-first').getByText(t('dbx.cell.idCopyFailed'), { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await clipboardId(), '1');
  await idPage.close();
  console.log('Verified: ID copy works in tables and item pages, and ID links and prefix changes preserve row numbers.');

  stage = 'button action configuration, cancellation, and row update';
  const actionDb = await create('버튼 동작 확인');
  await mutate({ type: 'property.add', property: { id: 'done', name: '검토 완료', type: 'checkbox' } }, actionDb.id);
  await mutate({ type: 'row.add', row: row('action-first', '첫 작업', { done: false }) }, actionDb.id);
  await mutate({ type: 'row.add', row: row('action-second', '두 번째 작업', { done: false }) }, actionDb.id);
  const actionPage = await owner.newPage();
  actionPage.on('pageerror', (error) => errors.push(error.message));
  await actionPage.goto(`${origin}/${actionDb.id}`);
  await actionPage.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await actionPage.locator('.qdb-property-type-picker:popover-open [data-property-type="button"]').click();
  const firstAction = actionPage.locator('tr[data-row-id="action-first"]');
  const defaultAction = firstAction.getByRole('button', { name: t('dbx.property.type.button'), exact: true });
  await defaultAction.waitFor();
  assert.equal(await defaultAction.isDisabled(), true);
  await openColumnPropertyEditor(actionPage, t('dbx.property.type.button'));
  const actionEditor = actionPage.locator('.qdb-property-dialog');
  await actionEditor.getByRole('textbox', { name: t('dbx.button.label'), exact: true }).fill('검토 처리');
  await actionEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('done');
  await actionEditor.getByRole('checkbox', { name: '검토 완료', exact: true }).click();
  await actionEditor.getByRole('checkbox', { name: t('dbx.button.requireConfirmation'), exact: true }).check();
  await actionEditor.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('검토를 완료할까요?');
  await actionEditor.getByRole('textbox', { name: t('dbx.button.confirm.accept'), exact: true }).fill('완료 처리');
  await actionEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await actionEditor.waitFor({ state: 'hidden' });
  const runAction = firstAction.getByRole('button', { name: '검토 처리', exact: true });
  const confirmAction = actionPage.getByRole('dialog', { name: '검토를 완료할까요?', exact: true });
  await runAction.click();
  await confirmAction.getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
  await confirmAction.waitFor({ state: 'hidden' });
  const editedCell = firstAction.getByRole('checkbox', { name: '검토 완료', exact: true });
  assert.equal(await editedCell.getAttribute('aria-checked'), 'false');
  await runAction.press('Enter');
  await confirmAction.getByRole('button', { name: '완료 처리', exact: true }).press('Enter');
  await confirmAction.waitFor({ state: 'hidden' });
  assert.equal(await editedCell.getAttribute('aria-checked'), 'true');
  assert.equal(await actionPage.locator('tr[data-row-id="action-second"]')
    .getByRole('checkbox', { name: '검토 완료', exact: true }).getAttribute('aria-checked'), 'false');
  const buttonData = await request<DbData>(owner, `/api/database/${actionDb.id}`);
  assert.equal(buttonData.rows.find(({ id }) => id === 'action-first')?.cells.done, true);
  const actionDocument = await request<{ pageId: string }>(owner, `/api/database/${actionDb.id}/row/action-second/page`);
  await actionPage.goto(`${origin}/${actionDocument.pageId}`);
  const documentAction = actionPage.locator('.document-page').getByRole('button', { name: '검토 처리', exact: true });
  await documentAction.click();
  await confirmAction.getByRole('button', { name: '완료 처리', exact: true }).click();
  await confirmAction.waitFor({ state: 'hidden' });
  const updatedActionDb = await request<DbData>(owner, `/api/database/${actionDb.id}`);
  assert.equal(updatedActionDb.rows.find(({ id }) => id === 'action-second')?.cells.done, true);
  console.log('Verified: an unset button is disabled, and confirmation and cancellation control edits to the pressed row.');

  stage = 'button opens row previews, an existing page, and a URL';
  await actionPage.goto(`${origin}/${actionDb.id}`);
  await actionPage.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await actionPage.locator('.qdb-property-type-picker:popover-open [data-property-type="button"]').click();
  const openProperty = `${t('dbx.property.type.button')} 2`;
  await openColumnPropertyEditor(actionPage, openProperty);
  await actionEditor.getByRole('textbox', { name: t('dbx.button.label'), exact: true }).fill('열기 실행');
  const openTarget = actionEditor.getByRole('combobox', { name: t('dbx.button.open'), exact: true });
  await openTarget.selectOption('row');
  const openingMode = actionEditor.getByRole('combobox', { name: t('dbx.button.open.mode'), exact: true });
  assert.equal(await openingMode.inputValue(), 'center');
  const saveOpen = () => actionEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  const openButton = firstAction.getByRole('button', { name: '열기 실행', exact: true });
  await openButton.click();
  await actionPage.locator('.qdb-row-overlay[data-mode="center"] .qdb-row-detail').waitFor();
  await actionPage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await actionPage.locator('.qdb-row-overlay').waitFor({ state: 'hidden' });

  await openColumnPropertyEditor(actionPage, openProperty);
  await openingMode.selectOption('side');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  await actionPage.locator('.qdb-row-overlay[data-mode="side"] .qdb-row-detail').waitFor();
  await actionPage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await actionPage.locator('.qdb-row-overlay').waitFor({ state: 'hidden' });

  await openColumnPropertyEditor(actionPage, openProperty);
  await openingMode.selectOption('page');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  const openedFirst = await request<{ pageId: string }>(owner, `/api/database/${actionDb.id}/row/action-first/page`);
  await actionPage.waitForURL(`${origin}/${openedFirst.pageId}`);
  await actionPage.getByRole('heading', { name: '첫 작업', exact: true }).waitFor();

  await actionPage.goto(`${origin}/${actionDb.id}`);
  await openColumnPropertyEditor(actionPage, openProperty);
  await openTarget.selectOption('page');
  await actionEditor.getByRole('combobox', { name: t('dbx.button.open.destination'), exact: true })
    .selectOption(actionDocument.pageId);
  await openingMode.selectOption('page');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  await actionPage.waitForURL(`${origin}/${actionDocument.pageId}`);

  stage = 'database button opens an editable standalone document preview';
  const standaloneDocument = await request<Page>(owner, '/api/pages', 'POST', {
    title: '미리보기 대상 문서', type: 'doc', scope: 'personal',
  });
  const standaloneUrl = `${origin}/${standaloneDocument.id}`;
  const sourceUrl = `${origin}/${actionDb.id}`;
  await actionPage.goto(sourceUrl);
  await openColumnPropertyEditor(actionPage, openProperty);
  await actionEditor.getByRole('combobox', { name: t('dbx.button.open.destination'), exact: true })
    .selectOption(standaloneDocument.id);
  await openingMode.selectOption('center');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  const documentPeek = actionPage.getByRole('dialog', { name: '미리보기 대상 문서', exact: true });
  await documentPeek.getByRole('heading', { name: '미리보기 대상 문서', exact: true }).waitFor();
  assert.equal(await documentPeek.getAttribute('aria-modal'), 'true');
  assert.equal(new URL(actionPage.url()).pathname, new URL(sourceUrl).pathname);
  const editablePreview = documentPeek.locator('.quilt-editable[contenteditable="true"]').first();
  await editablePreview.click();
  const previewBodyText = '중앙 보기에서 저장한 문서 본문';
  await actionPage.keyboard.insertText(previewBodyText);
  await documentPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await documentPeek.waitFor({ state: 'hidden' });
  await actionPage.waitForURL(sourceUrl);
  const savedDocument = await request<Page & { content: string }>(owner, `/api/pages/${standaloneDocument.id}`);
  assert.ok(savedDocument.content.includes(previewBodyText));

  await openColumnPropertyEditor(actionPage, openProperty);
  await openingMode.selectOption('side');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  await documentPeek.getByText(previewBodyText, { exact: true }).waitFor();
  assert.equal(await documentPeek.getAttribute('aria-modal'), 'false');
  await firstAction.waitFor();
  assert.equal(new URL(actionPage.url()).pathname, new URL(sourceUrl).pathname);
  await documentPeek.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await actionPage.waitForURL(standaloneUrl);
  await actionPage.getByText(previewBodyText, { exact: true }).waitFor();
  await actionPage.goBack();
  await actionPage.waitForURL(sourceUrl);
  await documentPeek.waitFor({ state: 'hidden' });

  const actionSharing = `/api/pages/${actionDb.id}/sharing/people`;
  const documentSharing = `/api/pages/${standaloneDocument.id}/sharing/people`;
  await request(owner, actionSharing, 'POST', { email: 'member@example.test', permission: 'edit' });
  await request(owner, documentSharing, 'POST', { email: 'member@example.test', permission: 'view' });
  const readerPage = await member.newPage();
  readerPage.setDefaultTimeout(15000);
  readerPage.on('pageerror', (error) => errors.push(error.message));
  await readerPage.goto(sourceUrl);
  await readerPage.locator('tr[data-row-id="action-first"]')
    .getByRole('button', { name: '열기 실행', exact: true }).click();
  const readOnlyPeek = readerPage.getByRole('dialog', { name: '미리보기 대상 문서', exact: true });
  await readOnlyPeek.getByText(previewBodyText, { exact: true }).waitFor();
  assert.equal(await readOnlyPeek.locator('.quilt-editable[contenteditable="true"]').count(), 0);
  await readerPage.close();
  await request(owner, `${actionSharing}/member`, 'DELETE');
  await request(owner, `${documentSharing}/member`, 'DELETE');
  console.log('Verified: standalone documents save in preview, expand and return to the source table, and respect the target document’s permissions.');

  await actionPage.goto(`${origin}/${actionDb.id}`);
  await openColumnPropertyEditor(actionPage, openProperty);
  await openTarget.selectOption('url');
  const address = actionEditor.getByRole('textbox', { name: t('dbx.button.open.address'), exact: true });
  await address.fill('javascript:alert(1)');
  assert.equal(await actionEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).isDisabled(), true);
  await address.fill(`${origin}/healthz?button=1`);
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  const [buttonTab] = await Promise.all([actionPage.waitForEvent('popup'), openButton.click()]);
  await buttonTab.waitForURL(`${origin}/healthz?button=1`);
  assert.equal(await buttonTab.evaluate(() => window.opener), null);
  await buttonTab.close();
  console.log('Verified: database buttons open row previews, full row pages, selected pages and web addresses.');

  stage = 'button creates a real item from a destination template';
  const createTarget = await create('버튼 생성 대상');
  await mutate({ type: 'template.add', template: {
    id: 'button-template', name: '검토 서식', cells: {},
    content: JSON.stringify([{ id: 'paragraph', type: 'paragraph', props: {},
      content: [{ type: 'text', text: '버튼으로 복제된 템플릿 본문', styles: {} }], children: [] }]),
  } }, createTarget.id);
  await actionPage.goto(`${origin}/${actionDb.id}`);
  await openColumnPropertyEditor(actionPage, openProperty);
  await actionEditor.getByRole('checkbox', { name: t('dbx.button.create.enabled'), exact: true }).check();
  await actionEditor.getByRole('combobox', { name: t('dbx.button.create.database'), exact: true }).selectOption(createTarget.id);
  const templatePicker = actionEditor.getByRole('combobox', { name: t('dbx.button.create.template'), exact: true });
  await templatePicker.selectOption('template:button-template');
  await actionEditor.getByRole('combobox', { name: t('dbx.button.create.preset'), exact: true }).selectOption('title');
  const newTitleEdit = actionEditor.locator('.qdb-button-edit .qdb-cell-trigger');
  await newTitleEdit.click();
  const newTitle = actionEditor.locator('.qdb-button-edit .qdb-cell-input');
  await newTitle.fill('버튼으로 추가한 항목');
  await newTitle.press('Enter');
  await openTarget.selectOption('created');
  await openingMode.selectOption('page');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openButton.click();
  await actionPage.getByRole('heading', { name: '버튼으로 추가한 항목', exact: true }).waitFor();
  await actionPage.getByText('버튼으로 복제된 템플릿 본문', { exact: true }).waitFor();
  const createdFromButton = await request<DbData>(owner, `/api/database/${createTarget.id}`);
  assert.equal(createdFromButton.rows.length, 1);
  assert.ok(createdFromButton.rows[0].pageId);
  await actionPage.waitForURL(`${origin}/${createdFromButton.rows[0].pageId}`);
  console.log('Verified: a database button creates and opens a real item with the chosen template and initial values.');

  stage = 'one button creates multiple pages and opens the selected creation result';
  const firstCreation = await create('첫 추가 대상');
  const secondCreation = await create('두 번째 추가 대상');
  await actionPage.goto(`${origin}/${actionDb.id}`);
  await openColumnPropertyEditor(actionPage, openProperty);
  const setCreationTitle = async (editor: Locator, title: string) => {
    await editor.getByRole('combobox', { name: t('dbx.button.create.preset'), exact: true }).selectOption('title');
    await editor.locator('.qdb-button-edit .qdb-cell-trigger').click();
    const titleEditor = editor.locator('.qdb-button-edit .qdb-cell-input');
    await titleEditor.fill(title);
    await titleEditor.press('Enter');
  };
  await actionEditor.getByRole('combobox', { name: t('dbx.button.create.database'), exact: true }).selectOption(firstCreation.id);
  await setCreationTitle(actionEditor, '첫 작업');
  await actionEditor.getByRole('button', { name: t('dbx.button.create.add'), exact: true }).click();
  const additionalCreation = actionEditor.locator('fieldset').filter({
    has: actionPage.getByRole('button', { name: t('dbx.button.create.remove'), exact: true }),
  }).last();
  await additionalCreation.getByRole('combobox', { name: t('dbx.button.create.database'), exact: true }).selectOption(secondCreation.id);
  await setCreationTitle(additionalCreation, '후속 작업');
  await openTarget.selectOption({ label: t('dbx.button.create.openStep', { step: '2' }) });
  await openingMode.selectOption('page');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await actionPage.reload({ waitUntil: 'domcontentloaded' });
  await openButton.click();
  await actionPage.getByRole('heading', { name: '후속 작업', exact: true }).waitFor();
  const [firstCreated, secondCreated] = await Promise.all([firstCreation, secondCreation].map(({ id }) =>
    request<DbData>(owner, `/api/database/${id}`)));
  assert.deepEqual(firstCreated.rows.map(({ cells }) => cells.title), ['첫 작업']);
  assert.deepEqual(secondCreated.rows.map(({ cells }) => cells.title), ['후속 작업']);
  assert.ok(secondCreated.rows[0].pageId);
  await actionPage.waitForURL(`${origin}/${secondCreated.rows[0].pageId}`);
  console.log('Verified: one button creates independent titled pages in two databases and opens the selected second result after reload.');

  stage = 'multiple openings keep one URL and display the last page preview';
  const multiOpenName = '연속 열기';
  await mutate({ type: 'property.add', property: { id: 'multi-open', name: multiOpenName, type: 'button' } }, actionDb.id);
  const actionOrigin = `${origin}/${actionDb.id}`;
  await actionPage.goto(actionOrigin);
  await openColumnPropertyEditor(actionPage, multiOpenName);
  await openTarget.selectOption('url');
  const multiAddress = `${origin}/healthz?multi-open=1`;
  await actionEditor.getByRole('textbox', { name: t('dbx.button.open.address'), exact: true }).fill(multiAddress);
  await actionEditor.getByRole('button', { name: t('dbx.button.open.add'), exact: true }).click();
  const extraOpening = actionEditor.locator('fieldset').filter({
    has: actionPage.getByRole('button', { name: t('dbx.button.open.remove'), exact: true }),
  }).last();
  const extraTarget = extraOpening.getByRole('combobox', { name: t('dbx.button.open'), exact: true });
  assert.equal(await extraTarget.locator('option[value="url"]').count(), 0);
  assert.equal(await extraTarget.inputValue(), 'row');
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  const openMultiple = firstAction.getByRole('button', { name: multiOpenName, exact: true });
  const [multiTab] = await Promise.all([actionPage.waitForEvent('popup'), openMultiple.click()]);
  await multiTab.waitForURL(multiAddress);
  const lastPreview = actionPage.locator('.qdb-row-overlay[data-mode="center"] .qdb-row-detail');
  await lastPreview.getByRole('heading', { name: '첫 작업', exact: true }).waitFor();
  await multiTab.close();
  await actionPage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await lastPreview.waitFor({ state: 'hidden' });

  await openColumnPropertyEditor(actionPage, multiOpenName);
  await openTarget.first().selectOption('page');
  await actionEditor.getByRole('combobox', { name: t('dbx.button.open.destination'), exact: true }).selectOption(actionDocument.pageId);
  await saveOpen();
  await actionEditor.waitFor({ state: 'hidden' });
  await openMultiple.click();
  await lastPreview.getByRole('heading', { name: '첫 작업', exact: true }).waitFor();
  assert.equal(new URL(actionPage.url()).pathname, new URL(actionOrigin).pathname);
  assert.equal(await actionPage.locator('.qdb-row-overlay').count(), 1);
  await actionPage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await lastPreview.waitFor({ state: 'hidden' });
  assert.equal(new URL(actionPage.url()).searchParams.has('row'), false);
  await actionPage.close();
  console.log('Verified: the first opening can launch a URL while the last internal opening controls the only active preview.');

  stage = 'button edits existing pages in a second database';
  const bulkButtonSource = await create('페이지 편집 버튼');
  const bulkButtonTarget = await create('버튼 편집 대상');
  await mutate({ type: 'property.add', property: { id: 'change', name: '선별 편집', type: 'button' } }, bulkButtonSource.id);
  await mutate({ type: 'row.add', row: row('activate-edit', '편집 실행') }, bulkButtonSource.id);
  await mutate({ type: 'property.add', property: { id: 'done', name: '검토 완료', type: 'checkbox' } }, bulkButtonTarget.id);
  await mutate({ type: 'row.add', row: row('edit-match', '대상 검토', { done: false }) }, bulkButtonTarget.id);
  await mutate({ type: 'row.add', row: row('edit-skip', '별도 검토', { done: false }) }, bulkButtonTarget.id);
  const bulkButtonPage = await owner.newPage();
  bulkButtonPage.on('pageerror', (error) => errors.push(error.message));
  await bulkButtonPage.goto(`${origin}/${bulkButtonSource.id}`);
  await openColumnPropertyEditor(bulkButtonPage, '선별 편집');
  const bulkEditor = bulkButtonPage.locator('.qdb-property-dialog');
  await bulkEditor.getByRole('button', { name: t('dbx.button.editPages.add'), exact: true }).click();
  await bulkEditor.getByRole('combobox', { name: t('dbx.button.editPages.database'), exact: true }).selectOption(bulkButtonTarget.id);
  await bulkEditor.getByRole('combobox', { name: t('dbx.button.editPages.selection'), exact: true }).selectOption('filtered');
  await bulkEditor.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await bulkEditor.getByRole('combobox', { name: t('dbx.condition'), exact: true }).selectOption('contains');
  await bulkEditor.getByRole('combobox', { name: t('dbx.button.editPages.property'), exact: true }).selectOption('done');
  await bulkEditor.getByRole('checkbox', { name: '검토 완료', exact: true }).click();
  const bulkSave = bulkEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  assert.equal(await bulkSave.isDisabled(), true);
  await bulkEditor.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('대상');
  await bulkSave.click();
  await bulkEditor.waitFor({ state: 'hidden' });
  await bulkButtonPage.reload({ waitUntil: 'domcontentloaded' });
  const [bulkEditResponse] = await Promise.all([
    bulkButtonPage.waitForResponse((response) => response.url().endsWith(`/api/database/${bulkButtonSource.id}/mutate`) &&
      response.request().method() === 'POST'),
    bulkButtonPage.getByRole('button', { name: '선별 편집', exact: true })
      .and(bulkButtonPage.locator('[data-database-button]')).click(),
  ]);
  assert.equal(bulkEditResponse.ok(), true, await bulkEditResponse.text());
  const changedTarget = await request<DbData>(owner, `/api/database/${bulkButtonTarget.id}`);
  assert.deepEqual(changedTarget.rows.map(({ id, cells }) => [id, cells.done]), [
    ['edit-match', true], ['edit-skip', false],
  ]);
  console.log('Verified: a saved database button uses its target filter after reload and edits only matching existing rows.');

  stage = 'database button action order and cancellation at an intermediate confirmation';
  await mutate({ type: 'row.update', id: 'edit-match', cells: { done: false } }, bulkButtonTarget.id);
  await mutate({ type: 'property.add', property: { id: 'started', name: '시작됨', type: 'checkbox' } }, bulkButtonSource.id);
  await bulkButtonPage.reload({ waitUntil: 'domcontentloaded' });
  await openColumnPropertyEditor(bulkButtonPage, '선별 편집');
  await bulkEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('started');
  await bulkEditor.getByRole('checkbox', { name: '시작됨', exact: true }).click();
  await bulkEditor.getByRole('checkbox', { name: t('dbx.button.requireConfirmation'), exact: true }).check();
  await bulkEditor.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('계속 편집할까요?');
  const order = bulkEditor.locator('[data-button-step]');
  const readOrder = () => order.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-button-step')));
  assert.deepEqual(await readOrder(), ['confirm', 'editRow', 'editPages:0']);
  await bulkEditor.locator('[data-button-step="confirm"] [draggable="true"]')
    .dragTo(bulkEditor.locator('[data-button-step="editPages:0"]'));
  assert.deepEqual(await readOrder(), ['editRow', 'editPages:0', 'confirm']);
  await bulkEditor.getByRole('button', {
    name: t('dbx.button.order.up', { name: t('dbx.button.order.confirm') }), exact: true,
  }).click();
  assert.deepEqual(await readOrder(), ['editRow', 'confirm', 'editPages:0']);
  await bulkSave.click();
  await bulkEditor.waitFor({ state: 'hidden' });
  await bulkButtonPage.reload({ waitUntil: 'domcontentloaded' });
  const orderedButton = bulkButtonPage.getByRole('button', { name: '선별 편집', exact: true })
    .and(bulkButtonPage.locator('[data-database-button]'));
  const intermediateConfirmation = bulkButtonPage.getByRole('dialog', { name: '계속 편집할까요?', exact: true });
  const targetDone = async () => (await request<DbData>(owner, `/api/database/${bulkButtonTarget.id}`))
    .rows.find(({ id }) => id === 'edit-match')?.cells.done;
  await orderedButton.click();
  await intermediateConfirmation.waitFor();
  assert.equal((await request<DbData>(owner, `/api/database/${bulkButtonSource.id}`)).rows[0].cells.started, true);
  assert.equal(await targetDone(), false);
  await intermediateConfirmation.getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
  await intermediateConfirmation.waitFor({ state: 'hidden' });
  assert.equal(await targetDone(), false);
  await orderedButton.click();
  await intermediateConfirmation.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await intermediateConfirmation.waitFor({ state: 'hidden' });
  assert.equal(await targetDone(), true);
  await mutate({ type: 'row.update', id: 'edit-match', cells: { done: false } }, bulkButtonTarget.id);
  await mutate({ type: 'row.update', id: 'activate-edit', cells: { started: false } }, bulkButtonSource.id);
  const orderedSource = await request<DbData>(owner, `/api/database/${bulkButtonSource.id}`);
  await mutate({ type: 'view.update', id: orderedSource.defaultViewId, patch: {
    filters: [{ id: 'not-started', propertyId: 'started', operator: 'is_unchecked' }],
  } }, bulkButtonSource.id);
  await bulkButtonPage.reload({ waitUntil: 'domcontentloaded' });
  await orderedButton.click();
  await intermediateConfirmation.waitFor();
  await orderedButton.waitFor({ state: 'hidden' });
  assert.equal(await targetDone(), false);
  await intermediateConfirmation.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await intermediateConfirmation.waitFor({ state: 'hidden' });
  assert.equal(await targetDone(), true);
  await bulkButtonPage.close();
  console.log('Verified: button step order survives reload, cancellation stops later actions, and confirmation survives a filtered-out trigger row.');

  stage = 'button confirmation sequence follows navigation and can cancel at its second step';
  const multiConfirmDb = await create('단계별 확인 버튼');
  const reviewDocument = await request<Page>(owner, '/api/pages', 'POST', { title: '검토 문서', type: 'doc', scope: 'personal' });
  await mutate({ type: 'property.add', property: { id: 'approved', name: '승인됨', type: 'checkbox' } }, multiConfirmDb.id);
  await mutate({ type: 'row.add', row: row('request', '검토 요청', { approved: false }) }, multiConfirmDb.id);
  await mutate({ type: 'property.add', property: { id: 'review', name: '검토 실행', type: 'button', button: {
    confirm: { message: '검토 문서를 열까요?', accept: '문서 열기', cancel: '취소' },
    open: { kind: 'page', pageId: reviewDocument.id, mode: 'side' },
    edits: [{ propertyId: 'approved', propertyType: 'checkbox', value: true }],
    order: ['confirm', 'open', 'editRow'],
  } } }, multiConfirmDb.id);
  const reviewPage = await owner.newPage();
  reviewPage.setDefaultTimeout(15000);
  reviewPage.on('pageerror', (error) => errors.push(error.message));
  await reviewPage.goto(`${origin}/${multiConfirmDb.id}`);
  await openColumnPropertyEditor(reviewPage, '검토 실행');
  const reviewEditor = reviewPage.getByRole('dialog', { name: t('dbx.property.edit'), exact: true });
  await reviewEditor.getByRole('button', { name: t('dbx.button.confirm.add'), exact: true }).click();
  const secondStepName = t('dbx.button.confirm.step', { number: '2' });
  const reviewStep = reviewEditor.getByRole('group', { name: secondStepName, exact: true });
  await reviewStep.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('검토 요청을 승인할까요?');
  await reviewStep.getByRole('textbox', { name: t('dbx.button.confirm.accept'), exact: true }).fill('승인');
  await reviewStep.getByRole('textbox', { name: t('dbx.button.confirm.cancel'), exact: true }).fill('승인 취소');
  await reviewEditor.getByRole('button', { name: t('dbx.button.order.up', { name: secondStepName }), exact: true }).click();
  await reviewEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await reviewEditor.waitFor({ state: 'hidden' });
  await reviewPage.reload({ waitUntil: 'domcontentloaded' });

  const runReview = reviewPage.locator('[data-database-button]').getByText('검토 실행', { exact: true });
  const firstReview = reviewPage.getByRole('dialog', { name: '검토 문서를 열까요?', exact: true });
  const secondReview = reviewPage.getByRole('dialog', { name: '검토 요청을 승인할까요?', exact: true });
  const reviewPeek = reviewPage.getByRole('dialog', { name: '검토 문서', exact: true });
  const approved = async () => (await request<DbData>(owner, `/api/database/${multiConfirmDb.id}`)).rows[0].cells.approved;
  await runReview.click();
  await firstReview.waitFor();
  assert.equal(await secondReview.isVisible(), false);
  assert.equal(new URL(reviewPage.url()).searchParams.has('peekPage'), false);
  await firstReview.getByRole('button', { name: '문서 열기', exact: true }).click();
  await secondReview.waitFor();
  assert.equal(new URL(reviewPage.url()).searchParams.get('peekPage'), reviewDocument.id);
  assert.equal(await approved(), false);
  await secondReview.getByRole('button', { name: '승인 취소', exact: true }).click();
  await secondReview.waitFor({ state: 'hidden' });
  await reviewPeek.waitFor();
  assert.equal(await approved(), false);
  await reviewPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await reviewPeek.waitFor({ state: 'hidden' });

  await runReview.click();
  await firstReview.getByRole('button', { name: '문서 열기', exact: true }).click();
  await secondReview.getByRole('button', { name: '승인', exact: true }).click();
  await secondReview.waitFor({ state: 'hidden' });
  await reviewPeek.waitFor();
  assert.equal(await approved(), true);
  await reviewPage.close();
  console.log('Verified: two confirmation steps save and run in order, follow a side preview, and prevent later changes when canceled.');

  stage = 'repeated edits of the same row property before and after confirmation';
  const repeatEditDb = await create('행 편집 반복');
  await mutate({ type: 'property.add', property: { id: 'checked', name: '검토됨', type: 'checkbox' } }, repeatEditDb.id);
  await mutate({ type: 'row.add', row: row('repeat-trigger', '검토 요청', { checked: false }) }, repeatEditDb.id);
  await mutate({ type: 'row.add', row: row('other', '다른 요청', { checked: true }) }, repeatEditDb.id);
  await mutate({ type: 'property.add', property: { id: 'repeat', name: '검토 순서', type: 'button', button: {
    edits: [{ propertyId: 'checked', propertyType: 'checkbox', value: true }],
    confirm: { message: '검토 표시를 해제할까요?', accept: '해제', cancel: '그대로 두기' },
    order: ['editRow', 'confirm'],
  } } }, repeatEditDb.id);
  const repeatEditPage = await owner.newPage();
  repeatEditPage.setDefaultTimeout(15000);
  repeatEditPage.on('pageerror', (error) => errors.push(error.message));
  await repeatEditPage.goto(`${origin}/${repeatEditDb.id}`);
  await openColumnPropertyEditor(repeatEditPage, '검토 순서');
  const repeatEditor = repeatEditPage.getByRole('dialog', { name: t('dbx.property.edit'), exact: true });
  const saveRepeatEdit = repeatEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  await repeatEditor.getByRole('button', { name: t('dbx.button.editRow.duplicate'), exact: true }).click();
  const secondEditName = t('dbx.button.editRow.step', { number: '2' });
  const secondEdit = repeatEditor.getByRole('group', { name: secondEditName, exact: true });
  const checkValue = secondEdit.getByRole('checkbox', { name: '검토됨', exact: true });
  assert.equal(await checkValue.isChecked(), true);
  await checkValue.click();
  await repeatEditor.getByRole('button', { name: t('dbx.button.order.down', { name: secondEditName }), exact: true }).click();
  await repeatEditor.getByRole('button', { name: t('dbx.button.editRow.add'), exact: true }).click();
  const blankEdit = repeatEditor.getByRole('group', { name: t('dbx.button.editRow.step', { number: '3' }), exact: true });
  assert.equal(await saveRepeatEdit.isDisabled(), true);
  await blankEdit.getByRole('button', { name: t('dbx.button.editRow.remove'), exact: true }).click();
  await saveRepeatEdit.click();
  await repeatEditor.waitFor({ state: 'hidden' });
  await repeatEditPage.reload({ waitUntil: 'domcontentloaded' });

  const runRepeatEdit = repeatEditPage.locator('tr[data-row-id="repeat-trigger"] [data-database-button]');
  const repeatConfirm = repeatEditPage.getByRole('dialog', { name: '검토 표시를 해제할까요?', exact: true });
  const repeatValues = async () => (await request<DbData>(owner, `/api/database/${repeatEditDb.id}`))
    .rows.map(({ cells }) => cells.checked);
  await runRepeatEdit.click();
  await repeatConfirm.waitFor();
  assert.deepEqual(await repeatValues(), [true, true]);
  await repeatConfirm.getByRole('button', { name: '그대로 두기', exact: true }).click();
  await repeatConfirm.waitFor({ state: 'hidden' });
  assert.deepEqual(await repeatValues(), [true, true]);
  await runRepeatEdit.click();
  await repeatConfirm.getByRole('button', { name: '해제', exact: true }).click();
  await repeatConfirm.waitFor({ state: 'hidden' });
  assert.deepEqual(await repeatValues(), [false, true]);
  await repeatEditPage.close();
  console.log('Verified: one button duplicates and reorders edits of the same property, commits the first edit before confirmation, and only runs the second after acceptance.');

  stage = 'button actions insert immediately before and after a selected step';
  const insertActionDb = await create('작업 삽입');
  await mutate({ type: 'property.add', property: { id: 'done', name: '처리됨', type: 'checkbox' } }, insertActionDb.id);
  await mutate({ type: 'row.add', row: row('task', '작업 순서 검토', { done: false }) }, insertActionDb.id);
  await mutate({ type: 'property.add', property: { id: 'insert', name: '작업 순서 실행', type: 'button', button: {
    confirm: { message: '기준 작업 확인', accept: '계속', cancel: '중단' },
  } } }, insertActionDb.id);
  const insertionPage = await owner.newPage();
  insertionPage.setDefaultTimeout(15000);
  insertionPage.on('pageerror', (error) => errors.push(error.message));
  await insertionPage.goto(`${origin}/${insertActionDb.id}`);
  await openColumnPropertyEditor(insertionPage, '작업 순서 실행');
  const insertionEditor = insertionPage.getByRole('dialog', { name: t('dbx.property.edit'), exact: true });
  const confirmLabel = t('dbx.button.order.confirm');
  const referenceMenu = insertionEditor.locator('[data-button-step="confirm"]').getByRole('button', {
    name: t('dbx.button.order.actions', { name: confirmLabel }), exact: true,
  });
  const actionChooser = insertionPage.getByRole('dialog', { name: t('dbx.button.order.chooseAction'), exact: true });
  const searchActions = actionChooser.getByRole('searchbox', { name: t('dbx.button.order.searchActions'), exact: true });
  const showPosition = async (position: 'addBefore' | 'addAfter') => {
    await referenceMenu.click();
    await insertionEditor.getByRole('button', { name: t(`dbx.button.order.${position}`), exact: true }).click();
    await searchActions.waitFor();
  };
  await showPosition('addBefore');
  await searchActions.fill('존재하지 않는 작업');
  await actionChooser.getByText(t('dbx.button.order.noActions'), { exact: true }).waitFor();
  await searchActions.press('Escape');
  await insertionEditor.getByRole('button', { name: t('dbx.button.order.addBefore'), exact: true }).press('Escape');
  assert.equal(await referenceMenu.evaluate((element) => document.activeElement === element), true);
  assert.equal(await insertionEditor.isVisible(), true);

  await showPosition('addBefore');
  await searchActions.fill(confirmLabel);
  await searchActions.press('Enter');
  const firstInserted = insertionEditor.locator('[data-button-step-settings^="confirm:"]').first()
    .getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true });
  assert.equal(await firstInserted.evaluate((element) => document.activeElement === element), true);
  await firstInserted.fill('위에 넣은 확인');

  await showPosition('addAfter');
  await actionChooser.getByRole('button', { name: t('dbx.button.editProperty'), exact: true }).click();
  const insertedEdit = insertionEditor.locator('[data-button-step-settings^="editRow:"]');
  await insertedEdit.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('done');
  await insertedEdit.getByRole('checkbox', { name: '처리됨', exact: true }).click();

  await showPosition('addAfter');
  await actionChooser.getByRole('button', { name: confirmLabel, exact: true }).click();
  await insertionEditor.locator('[data-button-step-settings^="confirm:"]').last()
    .getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('아래에 넣은 확인');
  const displayedSteps = await insertionEditor.locator('[data-button-step]').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-button-step')));
  assert.deepEqual(displayedSteps.map((step) => step?.split(':')[0]), ['confirm', 'confirm', 'confirm', 'editRow']);
  assert.equal(displayedSteps[1], 'confirm');
  await insertionEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await insertionEditor.waitFor({ state: 'hidden' });
  const savedInsert = () => request<DbData>(owner, `/api/database/${insertActionDb.id}`);
  assert.deepEqual((await savedInsert()).schema.properties.find(({ id }) => id === 'insert')?.button?.order, displayedSteps);
  await insertionPage.reload({ waitUntil: 'domcontentloaded' });
  await insertionPage.locator('[data-database-button]').click();
  await insertionPage.getByRole('dialog', { name: '위에 넣은 확인', exact: true })
    .getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await insertionPage.getByRole('dialog', { name: '기준 작업 확인', exact: true })
    .getByRole('button', { name: '계속', exact: true }).click();
  const finalInserted = insertionPage.getByRole('dialog', { name: '아래에 넣은 확인', exact: true });
  await finalInserted.waitFor();
  assert.equal((await savedInsert()).rows[0].cells.done, false);
  await finalInserted.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await finalInserted.waitFor({ state: 'hidden' });
  assert.equal((await savedInsert()).rows[0].cells.done, true);
  console.log('Verified: contextual step insertion saves exact positions, focuses the new editor, and runs the saved sequence.');

  stage = 'duplicating and deleting button steps preserves neighboring execution order';
  await mutate({ type: 'row.update', id: 'task', cells: { done: false } }, insertActionDb.id);
  await openColumnPropertyEditor(insertionPage, '작업 순서 실행');
  await referenceMenu.click();
  await insertionEditor.getByRole('button', { name: t('dbx.button.order.duplicate'), exact: true }).click();
  const editedSteps = insertionEditor.locator('[data-button-step]');
  const copiedStep = await editedSteps.nth(2).getAttribute('data-button-step');
  assert.ok(copiedStep?.startsWith('confirm:'));
  assert.notEqual(copiedStep, displayedSteps[2]);
  const copiedFields = insertionEditor.locator(`[data-button-step-settings="${copiedStep}"]`);
  const copiedText = copiedFields.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true });
  assert.equal(await copiedText.inputValue(), '기준 작업 확인');
  assert.equal(await copiedText.evaluate((element) => document.activeElement === element), true);
  assert.equal(await copiedFields.getByRole('textbox', { name: t('dbx.button.confirm.accept'), exact: true }).inputValue(), '계속');
  await copiedText.fill('복제한 확인');
  await editedSteps.nth(3).locator('[data-button-step-menu]').click();
  await insertionEditor.getByRole('button', { name: t('dbx.button.order.remove'), exact: true }).click();
  const stepsAfterDelete = [displayedSteps[0], 'confirm', copiedStep, displayedSteps[3]];
  assert.deepEqual(await editedSteps.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-button-step'))), stepsAfterDelete);
  assert.equal(await editedSteps.nth(3).locator('[data-button-step-menu]').evaluate((element) => document.activeElement === element), true);
  await insertionEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await insertionEditor.waitFor({ state: 'hidden' });
  assert.deepEqual((await savedInsert()).schema.properties.find(({ id }) => id === 'insert')?.button?.order, stepsAfterDelete);
  await insertionPage.reload({ waitUntil: 'domcontentloaded' });
  await insertionPage.locator('[data-database-button]').click();
  await insertionPage.getByRole('dialog', { name: '위에 넣은 확인', exact: true })
    .getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await insertionPage.getByRole('dialog', { name: '기준 작업 확인', exact: true })
    .getByRole('button', { name: '계속', exact: true }).click();
  const copiedConfirmation = insertionPage.getByRole('dialog', { name: '복제한 확인', exact: true });
  await copiedConfirmation.getByRole('button', { name: '계속', exact: true }).click();
  await copiedConfirmation.waitFor({ state: 'hidden' });
  assert.equal(await finalInserted.isVisible(), false);
  assert.equal((await savedInsert()).rows[0].cells.done, true);
  await insertionPage.close();
  console.log('Verified: action copies inherit settings next to the original, can be edited independently, and run without deleted steps after reload.');

  stage = 'button adds and removes the current runner from a People property';
  const peopleDb = await create('실행자 담당자 편집');
  await mutate({ type: 'property.add', property: { id: 'assignees', name: '담당자', type: 'person', personNotifications: 'none' } }, peopleDb.id);
  await mutate({ type: 'property.add', property: { id: 'assign', name: '내 담당자 편집', type: 'button' } }, peopleDb.id);
  await mutate({ type: 'row.add', row: { ...row('task', '검토할 작업'), cells: { title: '검토할 작업', assignees: ['owner'] } } }, peopleDb.id);
  await request(owner, `/api/pages/${peopleDb.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
  const peopleConfig = await owner.newPage();
  peopleConfig.setDefaultTimeout(15000);
  peopleConfig.on('pageerror', (error) => errors.push(error.message));
  await peopleConfig.goto(`${origin}/${peopleDb.id}`);
  const peopleEditor = peopleConfig.getByRole('dialog', { name: t('dbx.property.edit'), exact: true });
  const peopleMode = peopleEditor.getByRole('combobox', { name: t('dbx.button.people.mode'), exact: true });
  const selectActor = peopleEditor.getByRole('checkbox', { name: t('dbx.button.notify.includeActor'), exact: true });
  const savePeople = peopleEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  await openColumnPropertyEditor(peopleConfig, '내 담당자 편집');
  await peopleEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('assignees');
  await peopleMode.selectOption('add');
  assert.equal(await savePeople.isDisabled(), true);
  await selectActor.check();
  await savePeople.click();
  await peopleEditor.waitFor({ state: 'hidden' });

  const peopleRunner = await member.newPage();
  peopleRunner.setDefaultTimeout(15000);
  peopleRunner.on('pageerror', (error) => errors.push(error.message));
  await peopleRunner.goto(`${origin}/${peopleDb.id}`);
  const pressPeople = async () => {
    const [response] = await Promise.all([
      peopleRunner.waitForResponse((entry) => entry.url() === `${origin}/api/database/${peopleDb.id}/mutate` &&
        entry.request().method() === 'POST' && (entry.request().postDataJSON() as DbMutation).type === 'row.runButton'),
      peopleRunner.locator('tr[data-row-id="task"] [data-database-button]').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return (await response.json() as DbData).rows[0].cells.assignees;
  };
  assert.deepEqual(await pressPeople(), ['owner', 'member']);
  const assignees = peopleRunner.locator('tr[data-row-id="task"] td[data-property-id="assignees"]');
  await assignees.getByText('Member', { exact: true }).waitFor();
  assert.deepEqual(await pressPeople(), ['owner', 'member']);

  await openColumnPropertyEditor(peopleConfig, '내 담당자 편집');
  assert.equal(await selectActor.isChecked(), true);
  await peopleMode.selectOption('remove');
  await savePeople.click();
  await peopleEditor.waitFor({ state: 'hidden' });
  await peopleRunner.reload({ waitUntil: 'domcontentloaded' });
  assert.deepEqual(await pressPeople(), ['owner']);
  await assignees.getByText('Member', { exact: true }).waitFor({ state: 'hidden' });
  await assignees.getByText('Owner', { exact: true }).waitFor();
  await peopleRunner.close();
  await peopleConfig.close();
  console.log('Verified: real button presses add the runner once and remove only that person while preserving the previous assignee.');

  stage = 'button adds and removes tags and relations without replacing existing values';
  const linkDb = await create('연결할 페이지');
  await mutate({ type: 'row.add', row: row('original-link', '기존 연결') }, linkDb.id);
  await mutate({ type: 'row.add', row: row('added-link', '새 연결') }, linkDb.id);
  const listEditDb = await create('태그와 연결 편집');
  await mutate({ type: 'property.add', property: { id: 'tags', name: '작업 태그', type: 'multi_select', options: [
    { id: 'original-tag', name: '기존 태그', color: 'gray' }, { id: 'added-tag', name: '새 태그', color: 'blue' },
  ] } }, listEditDb.id);
  await mutate({ type: 'property.add', property: { id: 'links', name: '관련 작업', type: 'relation', relation: { databaseId: linkDb.id } } }, listEditDb.id);
  await mutate({ type: 'property.add', property: { id: 'list-button', name: '목록 편집 실행', type: 'button' } }, listEditDb.id);
  await mutate({ type: 'row.add', row: row('task', '목록 테스트 행', { tags: ['original-tag'], links: ['original-link'] }) }, listEditDb.id);

  const listEditPage = await owner.newPage();
  listEditPage.setDefaultTimeout(15000);
  listEditPage.on('pageerror', (error) => errors.push(error.message));
  await listEditPage.goto(`${origin}/${listEditDb.id}`);
  const listEditEditor = listEditPage.getByRole('dialog', { name: t('dbx.property.edit'), exact: true });
  const listEditSave = listEditEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  await openColumnPropertyEditor(listEditPage, '목록 편집 실행');
  const listMode = (name: string) => listEditEditor.getByRole('combobox', { name: t('dbx.button.list.mode', { name }), exact: true });
  for (const [id, name, option] of [ ['tags', '작업 태그', '새 태그'], ['links', '관련 작업', '새 연결'] ]) {
    await listEditEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption(id);
    await listMode(name).selectOption('add');
    assert.equal(await listEditSave.isDisabled(), true);
    await listEditEditor.getByRole('button', { name, exact: true }).click();
    const picker = listEditPage.getByRole('dialog', { name, exact: true });
    await picker.getByRole('option', { name: option, exact: true }).click();
    const searchLabel = id === 'links' ? 'dbx.cell.relationSearch' : 'dbx.cell.searchChoices';
    await picker.getByRole('combobox', { name: t(searchLabel), exact: true }).press('Escape');
    await picker.waitFor({ state: 'hidden' });
  }
  await listEditSave.click();
  await listEditEditor.waitFor({ state: 'hidden' });
  const pressListEdit = async () => {
    const [response] = await Promise.all([
      listEditPage.waitForResponse((entry) => entry.url() === `${origin}/api/database/${listEditDb.id}/mutate` &&
        entry.request().method() === 'POST' && (entry.request().postDataJSON() as DbMutation).type === 'row.runButton'),
      listEditPage.locator('tr[data-row-id="task"] [data-database-button]').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    const { cells } = (await response.json() as DbData).rows[0];
    return [cells.tags, cells.links];
  };
  await listEditPage.reload({ waitUntil: 'domcontentloaded' });
  assert.deepEqual(await pressListEdit(), [['original-tag', 'added-tag'], ['original-link', 'added-link']]);
  assert.deepEqual(await pressListEdit(), [['original-tag', 'added-tag'], ['original-link', 'added-link']]);
  await openColumnPropertyEditor(listEditPage, '목록 편집 실행');
  await listMode('작업 태그').selectOption('remove');
  await listMode('관련 작업').selectOption('remove');
  await listEditSave.click();
  await listEditEditor.waitFor({ state: 'hidden' });
  assert.deepEqual(await pressListEdit(), [['original-tag'], ['original-link']]);
  await listEditPage.close();
  console.log('Verified: button list settings persist and add or remove only the selected tags and relations.');

  stage = 'database button formulas for edited and created property values';
  const valueSource = await create('수식 버튼 원본');
  const valueTarget = await create('수식 버튼 대상');
  await mutate({ type: 'property.add', property: { id: 'quantity', name: '수량', type: 'number' } }, valueSource.id);
  await mutate({ type: 'property.add', property: { id: 'run-formula', name: '수식 실행', type: 'button' } }, valueSource.id);
  await mutate({ type: 'row.add', row: row('formula-trigger', '수식 기준 행', { quantity: 4 }) }, valueSource.id);
  await mutate({ type: 'property.add', property: { id: 'total', name: '합계', type: 'number' } }, valueTarget.id);
  await mutate({ type: 'row.add', row: row('formula-existing', '기존 항목', { total: 0 }) }, valueTarget.id);
  const valuePage = await owner.newPage();
  valuePage.on('pageerror', (error) => errors.push(error.message));
  await valuePage.goto(`${origin}/${valueSource.id}`);
  await openColumnPropertyEditor(valuePage, '수식 실행');
  const valueEditor = valuePage.locator('.qdb-property-dialog');
  const valueSave = valueEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  const setFormula = async (name: string) => {
    await valueEditor.getByRole('button', { name: t('dbx.button.formula.use', { name }), exact: true }).click();
    return valueEditor.getByRole('textbox', { name: t('dbx.button.formula.editor', { name }), exact: true });
  };
  await valueEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('quantity');
  const quantityFormula = await setFormula('수량');
  await quantityFormula.fill('"숫자가 아닌 값"');
  assert.equal(await valueSave.isDisabled(), true);
  await valueEditor.getByText(t('dbx.button.formula.invalidResult', { type: t('dbx.property.type.number') }), { exact: true }).waitFor();
  await quantityFormula.fill('');
  await valueEditor.getByRole('combobox', { name: t('dbx.button.formula.insertProperty'), exact: true }).selectOption('quantity');
  assert.equal(await quantityFormula.inputValue(), 'propId("quantity")');
  await quantityFormula.fill('propId("quantity") + 1');
  await valueEditor.getByRole('button', { name: t('dbx.button.editPages.add'), exact: true }).click();
  await valueEditor.getByRole('combobox', { name: t('dbx.button.editPages.database'), exact: true }).selectOption(valueTarget.id);
  await valueEditor.getByRole('combobox', { name: t('dbx.button.editPages.property'), exact: true }).selectOption('total');
  await (await setFormula('합계')).fill('propId("quantity") * 2');
  await valueEditor.getByRole('checkbox', { name: t('dbx.button.create.enabled'), exact: true }).check();
  await valueEditor.getByRole('combobox', { name: t('dbx.button.create.database'), exact: true }).selectOption(valueTarget.id);
  await valueEditor.getByRole('combobox', { name: t('dbx.button.create.preset'), exact: true }).selectOption('title');
  const valueTargetData = await request<DbData>(owner, `/api/database/${valueTarget.id}`);
  await (await setFormula(valueTargetData.schema.properties.find(({ id }) => id === 'title')!.name))
    .fill('"생성 " + format(propId("quantity"))');
  await valueSave.click();
  await valueEditor.waitFor({ state: 'hidden' });
  await mutate({ type: 'row.update', id: 'formula-trigger', cells: { quantity: 6 } }, valueSource.id);
  await valuePage.reload({ waitUntil: 'domcontentloaded' });
  const [formulaResponse] = await Promise.all([
    valuePage.waitForResponse((response) => response.url().endsWith(`/api/database/${valueSource.id}/mutate`) &&
      response.request().method() === 'POST'),
    valuePage.getByRole('button', { name: '수식 실행', exact: true }).and(valuePage.locator('[data-database-button]')).click(),
  ]);
  assert.equal(formulaResponse.ok(), true, await formulaResponse.text());
  const calculatedSource = await formulaResponse.json() as DbData;
  assert.equal(calculatedSource.rows[0].cells.quantity, 7);
  const calculatedTarget = await request<DbData>(owner, `/api/database/${valueTarget.id}`);
  assert.deepEqual(calculatedTarget.rows.map(({ cells }) => [cells.title, cells.total]), [['기존 항목', 14], ['생성 7', undefined]]);
  await valuePage.close();
  console.log('Verified: formula inputs validate return types, insert stable trigger properties, and persist calculated values across destinations.');

  stage = 'button variables in edits and notifications after confirmation';
  const variableDatabase = await create('변수 버튼 확인');
  await request(owner, `/api/pages/${variableDatabase.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'view',
  });
  await mutate({ type: 'property.add', property: { id: 'quantity', name: '수량', type: 'number' } }, variableDatabase.id);
  await mutate({ type: 'property.add', property: { id: 'result', name: '결과', type: 'number' } }, variableDatabase.id);
  await mutate({ type: 'property.add', property: { id: 'calculate', name: '변수 실행', type: 'button' } }, variableDatabase.id);
  await mutate({ type: 'row.add', row: row('variable-row', '변수 대상', { quantity: 4 }) }, variableDatabase.id);
  const variablePage = await owner.newPage();
  variablePage.on('pageerror', (error) => errors.push(error.message));
  await variablePage.goto(`${origin}/${variableDatabase.id}`);
  await openColumnPropertyEditor(variablePage, '변수 실행');
  const variableEditor = variablePage.locator('.qdb-property-dialog');
  await variableEditor.getByRole('button', { name: t('dbx.button.variable.define'), exact: true }).click();
  await variableEditor.getByRole('textbox', { name: t('dbx.button.variable.name'), exact: true }).fill('금액 고정');
  await variableEditor.getByRole('textbox', { name: t('dbx.button.variable.formula', { name: '금액 고정' }), exact: true })
    .fill('propId("quantity") * 2');
  await variableEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('result');
  await variableEditor.getByRole('button', { name: t('dbx.button.formula.use', { name: '결과' }), exact: true }).click();
  await variableEditor.locator('.qdb-button-edit-formula').last()
    .getByRole('combobox', { name: t('dbx.button.formula.insertProperty'), exact: true }).selectOption({ label: '금액 고정' });
  await variableEditor.getByRole('checkbox', { name: t('dbx.button.notify.enabled'), exact: true }).check();
  await variableEditor.getByRole('combobox', { name: t('dbx.button.notify.addPerson'), exact: true }).selectOption('member');
  const variableMessage = variableEditor.locator('.qdb-button-message');
  await variableMessage.getByRole('textbox', { name: t('dbx.button.notify.message'), exact: true }).fill('계산값 ');
  await variableMessage.getByRole('button', { name: t('dbx.button.notify.mention'), exact: true }).click();
  await variableMessage.getByRole('combobox', { name: t('dbx.button.notify.chooseMention'), exact: true })
    .selectOption({ label: '금액 고정' });
  await variableMessage.getByRole('textbox', { name: t('dbx.button.notify.moreText'), exact: true }).fill(' / ');
  await variableMessage.getByRole('button', { name: t('dbx.property.formula'), exact: true }).click();
  const notificationFormula = variableMessage.getByRole('textbox', { name: t('dbx.property.formula'), exact: true });
  await variableMessage.getByRole('combobox', { name: t('dbx.button.variable.insert'), exact: true }).selectOption({ label: '금액 고정' });
  const reference = await notificationFormula.inputValue();
  assert.match(reference, /^variable\("/);
  await notificationFormula.fill(`format(${reference} * 2)`);
  await variableEditor.getByRole('checkbox', { name: t('dbx.button.requireConfirmation'), exact: true }).check();
  await variableEditor.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('변수를 적용할까요?');
  const variableSave = variableEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
  const definitionStep = variableEditor.locator('[data-button-step="variables:0"]');
  const definitionLabel = t('dbx.button.variable.orderLabel', { names: '금액 고정' });
  await definitionStep.getByRole('button', { name: t('dbx.button.order.down', { name: definitionLabel }), exact: true }).click();
  assert.equal(await variableSave.isDisabled(), true);
  const raiseDefinition = definitionStep.getByRole('button', {
    name: t('dbx.button.order.up', { name: definitionLabel }), exact: true,
  });
  await raiseDefinition.click();
  await raiseDefinition.click();
  await variableSave.click();
  await variableEditor.waitFor({ state: 'hidden' });
  await variablePage.reload({ waitUntil: 'domcontentloaded' });
  await variablePage.getByRole('button', { name: '변수 실행', exact: true }).and(variablePage.locator('[data-database-button]')).click();
  const variableConfirmation = variablePage.getByRole('dialog', { name: '변수를 적용할까요?', exact: true });
  await variableConfirmation.waitFor();
  await mutate({ type: 'row.update', id: 'variable-row', cells: { quantity: 9 } }, variableDatabase.id);
  await variableConfirmation.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await variableConfirmation.waitFor({ state: 'hidden' });
  const variableResult = await request<DbData>(owner, `/api/database/${variableDatabase.id}`);
  assert.deepEqual([variableResult.rows[0].cells.quantity, variableResult.rows[0].cells.result], [9, 8]);
  const variableInbox = await member.newPage();
  variableInbox.on('pageerror', (error) => errors.push(error.message));
  await variableInbox.goto(`${origin}/inbox`);
  await variableInbox.locator('[data-inbox-item-kind="buttonNotification"]').getByText('계산값 8 / 16', { exact: true }).waitFor();
  await request(owner, `/api/pages/${variableDatabase.id}/sharing/people/member`, 'DELETE');
  await variableInbox.close();
  console.log('Verified: variable scopes update with step order, and a captured value survives confirmation for both edits and inbox mentions.');

  stage = 'opening a page variable and a URL before confirmation';
  await mutate({ type: 'property.add', property: { id: 'open-variable', name: '페이지 열기 실행', type: 'button' } }, variableDatabase.id);
  await variablePage.reload({ waitUntil: 'domcontentloaded' });
  await openColumnPropertyEditor(variablePage, '페이지 열기 실행');
  await variableEditor.getByRole('button', { name: t('dbx.button.variable.define'), exact: true }).click();
  await variableEditor.getByRole('textbox', { name: t('dbx.button.variable.name'), exact: true }).fill('현재 페이지');
  await variableEditor.getByRole('combobox', { name: t('dbx.button.variable.valueKind'), exact: true }).selectOption('page');
  const variableOpenTarget = variableEditor.getByRole('combobox', { name: t('dbx.button.open'), exact: true });
  await variableOpenTarget.selectOption('variable');
  const selectedVariable = variableEditor.getByRole('combobox', { name: t('dbx.button.open.variableTarget'), exact: true });
  assert.equal(await selectedVariable.locator('option:checked').textContent(), '현재 페이지');
  const openStep = variableEditor.locator('[data-button-step="open"]');
  const moveOpenUp = openStep.getByRole('button', {
    name: t('dbx.button.order.up', { name: t('dbx.button.open') }), exact: true,
  });
  await moveOpenUp.click();
  assert.equal(await variableSave.isDisabled(), true);
  await openStep.getByRole('button', {
    name: t('dbx.button.order.down', { name: t('dbx.button.open') }), exact: true,
  }).click();
  await variableSave.click();
  await variableEditor.waitFor({ state: 'hidden' });
  const openVariable = variablePage.getByRole('button', { name: '페이지 열기 실행', exact: true })
    .and(variablePage.locator('[data-database-button]'));
  await openVariable.click();
  const rowPreview = variablePage.locator('.qdb-row-overlay[data-mode="center"] .qdb-row-detail');
  await rowPreview.waitFor();
  await rowPreview.getByRole('heading', { name: '변수 대상', exact: true }).waitFor();
  await variablePage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await rowPreview.waitFor({ state: 'hidden' });

  await openColumnPropertyEditor(variablePage, '페이지 열기 실행');
  await variableOpenTarget.selectOption('url');
  const earlyAddress = `${origin}/healthz?step=before-confirmation`;
  await variableEditor.getByRole('textbox', { name: t('dbx.button.open.address'), exact: true }).fill(earlyAddress);
  await variableEditor.getByRole('checkbox', { name: t('dbx.button.requireConfirmation'), exact: true }).check();
  await variableEditor.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('주소를 연 뒤 계속할까요?');
  await moveOpenUp.click();
  await moveOpenUp.click();
  assert.equal(await moveOpenUp.isDisabled(), true);
  await variableSave.click();
  await variableEditor.waitFor({ state: 'hidden' });
  const [earlyTab] = await Promise.all([variablePage.waitForEvent('popup'), openVariable.click()]);
  await earlyTab.waitForURL(earlyAddress);
  const afterOpen = variablePage.getByRole('dialog', { name: '주소를 연 뒤 계속할까요?', exact: true });
  await afterOpen.waitFor();
  await earlyTab.close();
  await afterOpen.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await afterOpen.waitFor({ state: 'hidden' });
  console.log('Verified: a page variable opens the trigger row, and a URL can open before confirmation.');

  stage = 'confirmation follows button navigation but not unrelated history changes';
  const navigationMessage = '페이지를 열었습니다. 결과도 바꿀까요?';
  const configureNavigation = async (mode: 'center' | 'page') => {
    await mutate({ type: 'property.update', id: 'open-variable', patch: { button: {
      open: { kind: 'row', mode },
      confirm: { message: navigationMessage, accept: '결과 바꾸기', cancel: '그대로 두기' },
      edits: [{ propertyId: 'result', propertyType: 'number', value: 11 }],
      order: ['open', 'confirm', 'editRow'],
    } } }, variableDatabase.id);
    await variablePage.reload({ waitUntil: 'domcontentloaded' });
  };
  const navigationConfirm = variablePage.getByRole('dialog', { name: navigationMessage, exact: true });
  const readNavigationValue = async () =>
    (await request<DbData>(owner, `/api/database/${variableDatabase.id}`)).rows[0].cells.result;
  await configureNavigation('center');
  await openVariable.click();
  await rowPreview.getByRole('heading', { name: '변수 대상', exact: true }).waitFor();
  await navigationConfirm.getByRole('button', { name: '그대로 두기', exact: true }).click();
  await navigationConfirm.waitFor({ state: 'hidden' });
  assert.equal(await rowPreview.isVisible(), true);
  assert.equal(await readNavigationValue(), 8);
  await variablePage.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await rowPreview.waitFor({ state: 'hidden' });

  await configureNavigation('page');
  const sourceDatabaseUrl = variablePage.url();
  const { pageId: navigationRowPage } = await request<{ pageId: string }>(owner,
    `/api/database/${variableDatabase.id}/row/variable-row/page`);
  const rowPageUrl = `${origin}/${navigationRowPage}`;
  await openVariable.click();
  await variablePage.waitForURL(rowPageUrl);
  await navigationConfirm.waitFor();
  await variablePage.goBack();
  await variablePage.waitForURL(sourceDatabaseUrl);
  await navigationConfirm.waitFor({ state: 'hidden' });
  await variablePage.goForward();
  await variablePage.waitForURL(rowPageUrl);
  assert.equal(await navigationConfirm.isVisible(), false);
  assert.equal(await readNavigationValue(), 8);
  await variablePage.goBack();
  await variablePage.waitForURL(sourceDatabaseUrl);
  await openVariable.click();
  await variablePage.waitForURL(rowPageUrl);
  await navigationConfirm.getByRole('button', { name: '결과 바꾸기', exact: true }).click();
  await navigationConfirm.waitFor({ state: 'hidden' });
  assert.equal(await readNavigationValue(), 11);
  console.log('Verified: confirmation survives button-driven preview and full-page navigation, supports cancellation and continuation, and is discarded on unrelated navigation.');

  stage = 'page icon button updates the pressed row, including an unopened item';
  const iconButtons = await create('페이지 아이콘 버튼 검증');
  const iconButtonName = '아이콘 실행';
  await mutate({ type: 'property.add', property: { id: 'set-page-icon', name: iconButtonName, type: 'button' } }, iconButtons.id);
  await mutate({ type: 'row.add', row: row('icon-pressed', '아이콘 적용') }, iconButtons.id);
  await mutate({ type: 'row.add', row: row('icon-other', '다른 항목') }, iconButtons.id);
  await variablePage.goto(`${origin}/${iconButtons.id}`);
  const iconEditor = variablePage.locator('.qdb-property-dialog');
  const openIconEditor = () => openColumnPropertyEditor(variablePage, iconButtonName);
  const saveIconEditor = async () => {
    await iconEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
    await iconEditor.waitFor({ state: 'hidden' });
  };
  await openIconEditor();
  await iconEditor.getByRole('checkbox', { name: t('dbx.button.icon.action'), exact: true }).check();
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.add'), exact: true }).click();
  await iconEditor.getByRole('combobox', { name: t('dbx.button.icon.color'), exact: true }).selectOption('blue');
  await iconEditor.getByRole('textbox', { name: t('dbx.button.icon.search'), exact: true }).fill('별');
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.glyph.star'), exact: true }).click();
  await saveIconEditor();
  const iconTrigger = variablePage.getByRole('button', { name: iconButtonName, exact: true })
    .and(variablePage.locator('[data-database-button]'));
  const pressedIconRow = variablePage.locator('tr[data-row-id="icon-pressed"]');
  await pressedIconRow.locator(iconTrigger).click();
  await pressedIconRow.locator('.qdb-cell-page-icon [data-page-glyph="star"]').waitFor();
  assert.equal(await variablePage.locator('tr[data-row-id="icon-other"] [data-page-glyph]').count(), 0);
  const iconResponse = await request<DbData>(owner, `/api/database/${iconButtons.id}`);
  assert.deepEqual(iconResponse.rowIcons, { 'icon-pressed': 'quilt-icon:star:blue' });
  const iconRowPage = iconResponse.rows.find(({ id }) => id === 'icon-pressed')?.pageId;
  assert.ok(iconRowPage);
  assert.equal(iconResponse.rows.find(({ id }) => id === 'icon-other')?.pageId, undefined);

  await openIconEditor();
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.change'), exact: true }).click();
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.emoji'), exact: true }).click();
  await iconEditor.getByRole('button', { name: '⭐', exact: true }).click();
  await saveIconEditor();
  await variablePage.goto(`${origin}/${iconRowPage}`);
  const visiblePageIcon = variablePage.locator('.page-icon-lg');
  await visiblePageIcon.locator('[data-page-glyph="star"]').waitFor();
  await iconTrigger.click();
  await visiblePageIcon.getByText('⭐', { exact: true }).waitFor();

  await variablePage.goto(`${origin}/${iconButtons.id}`);
  await openIconEditor();
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.change'), exact: true }).click();
  await iconEditor.getByRole('button', { name: t('dbx.button.icon.clearSelection'), exact: true }).click();
  await saveIconEditor();
  const blankIconRun = variablePage.waitForResponse((response) =>
    response.url() === `${origin}/api/database/${iconButtons.id}/mutate` &&
    response.request().method() === 'POST' && response.request().postDataJSON().type === 'row.runButton');
  await pressedIconRow.locator(iconTrigger).click();
  const blankIconResponse = await blankIconRun;
  assert.equal(blankIconResponse.ok(), true);
  assert.deepEqual(((await blankIconResponse.json()) as DbData).rowIcons, { 'icon-pressed': '⭐' });
  console.log('Verified: button icon selection stores a colored glyph or emoji on the pressed page, updates the open item, and preserves its icon with a blank selection.');

  stage = 'confirmation messages show the current row and calculated values';
  const promptDatabase = await create('계산 확인 검증');
  await mutate({ type: 'property.add', property: { id: 'count', name: '수량', type: 'number' } }, promptDatabase.id);
  await mutate({ type: 'property.add', property: { id: 'done', name: '검토 완료', type: 'checkbox' } }, promptDatabase.id);
  await mutate({ type: 'property.add', property: { id: 'action', name: '검토 실행', type: 'button' } }, promptDatabase.id);
  await mutate({ type: 'row.add', row: row('prompt-row', '검토 항목', { count: 21 }) }, promptDatabase.id);
  await variablePage.goto(`${origin}/${promptDatabase.id}`);
  await openColumnPropertyEditor(variablePage, '검토 실행');
  const promptEditor = variablePage.locator('.qdb-property-dialog');
  await promptEditor.getByRole('combobox', { name: t('dbx.button.editProperty'), exact: true }).selectOption('done');
  await promptEditor.getByRole('checkbox', { name: '검토 완료', exact: true }).check();
  await promptEditor.getByRole('checkbox', { name: t('dbx.button.requireConfirmation'), exact: true }).check();
  const promptMessage = promptEditor.locator('.qdb-button-message');
  await promptMessage.getByRole('textbox', { name: t('dbx.button.confirm.message'), exact: true }).fill('행: ');
  await promptMessage.getByRole('button', { name: t('dbx.button.notify.mention'), exact: true }).click();
  await promptMessage.getByRole('combobox', { name: t('dbx.button.notify.chooseMention'), exact: true }).selectOption('property:title');
  await promptMessage.getByRole('textbox', { name: t('dbx.button.notify.moreText'), exact: true }).fill(' / 계산 결과: ');
  await promptMessage.getByRole('button', { name: t('dbx.property.formula'), exact: true }).click();
  await promptMessage.getByRole('combobox', { name: t('dbx.button.formula.insertProperty'), exact: true }).selectOption('count');
  const promptFormula = promptMessage.getByRole('textbox', { name: t('dbx.property.formula'), exact: true });
  const countReference = await promptFormula.inputValue();
  assert.equal(countReference, 'propId("count")');
  await promptFormula.fill(`${countReference} * 2`);
  await promptEditor.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await promptEditor.waitFor({ state: 'hidden' });
  await variablePage.reload({ waitUntil: 'domcontentloaded' });
  const promptTrigger = variablePage.getByRole('button', { name: '검토 실행', exact: true }).and(variablePage.locator('[data-database-button]'));
  await promptTrigger.click();
  const firstPrompt = variablePage.getByRole('dialog', { name: '행: 검토 항목 / 계산 결과: 42', exact: true });
  await firstPrompt.getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
  await firstPrompt.waitFor({ state: 'hidden' });
  const getPromptRow = async () => (await request<DbData>(owner, `/api/database/${promptDatabase.id}`)).rows[0];
  assert.equal((await getPromptRow()).cells.done, undefined);
  await mutate({ type: 'row.update', id: 'prompt-row', cells: { count: 5 } }, promptDatabase.id);
  await promptTrigger.click();
  const refreshedPrompt = variablePage.getByRole('dialog', { name: '행: 검토 항목 / 계산 결과: 10', exact: true });
  await refreshedPrompt.getByRole('button', { name: t('dbx.button.run'), exact: true }).click();
  await refreshedPrompt.waitFor({ state: 'hidden' });
  assert.equal((await getPromptRow()).cells.done, true);
  await variablePage.close();
  console.log('Verified: confirmation prompts calculate mentions and formulas on each press, cancellation leaves values alone, and acceptance runs the configured edit.');

  stage = 'delayed mutation and cell draft';
  let release!: () => void,
    started!: () => void,
    held = false;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    firstRequest = new Promise<void>((resolve) => {
      started = resolve;
    });
  await page.route(`**${endpoint}/mutate`, async (route) => {
    const action = route.request().postDataJSON() as DbMutation;
    if (!held && action.type === 'row.update' && action.id === 'alpha' && noteId in action.cells) {
      held = true;
      started();
      await gate;
    }
    await route.continue();
  });
  const note = alpha().getByRole('textbox', { name: '메모', exact: true });
  await activate(noteId);
  await note.fill('첫 저장');
  await note.press('Tab');
  await firstRequest;
  await activate(noteId);
  await note.fill('입력 중인 최종 메모');
  const refreshedWhileTyping = page.waitForResponse(
    (response) =>
      response.url() === `${origin}${endpoint}` && response.request().method() === 'GET',
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshedWhileTyping;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(await note.inputValue(), '입력 중인 최종 메모');
  assert.equal(await note.evaluate((element) => document.activeElement === element), true);
  await note.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  assert.equal(await note.inputValue(), '입력 중인 최종 메모');
  await note.press('Tab');
  release();
  await poll(
    (data) => data.rows.find((row) => row.id === 'alpha')?.cells[noteId] === '입력 중인 최종 메모',
    'Latest local cell draft was not persisted',
  );
  await saveSettled();
  await page.unroute(`**${endpoint}/mutate`);
  await page.reload();
  await cell(noteId).getByText('입력 중인 최종 메모', { exact: true }).waitFor();
  assert.equal(await cell(noteId).innerText(), '입력 중인 최종 메모');
  assert.equal(await note.count(), 0, 'Reloaded cells must return to display mode');
  console.log(
    'Verified: active cell draft survives a delayed mutation and concurrent refresh, then persists after blur and reload',
  );

  stage = 'typed cell controls';
  for (const [id, name, option] of [
    ['status', '진행 상태', '완료'],
    ['priority', '우선순위', '높음'],
  ] as const) {
    await activate(id);
    const picker = page.getByRole('dialog', { name, exact: true });
    await picker
      .getByRole('combobox', { name: t('dbx.cell.searchChoices'), exact: true })
      .fill(option);
    await picker.getByRole('option', { name: option, exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
  }
  await alpha().getByRole('checkbox', { name: '검토 완료', exact: true }).check();
  await activate('tags');
  const tags = page.getByRole('dialog', { name: '태그', exact: true });
  await tags.getByRole('option', { name: '백엔드', exact: true }).click();
  assert.equal(
    await tags.getByRole('option', { name: '백엔드', exact: true }).getAttribute('aria-selected'),
    'true',
  );
  await poll(
    (data) =>
      JSON.stringify(data.rows.find((row) => row.id === 'alpha')!.cells.tags) ===
      '["frontend","backend"]',
    'Multi-select must save immediately while its picker stays open',
  );
  const backTag = tags.getByRole('option', { name: '백엔드', exact: true });
  await backTag.click();
  assert.equal(await backTag.getAttribute('aria-selected'), 'true');
  const removeBackTag = tags.getByRole('button', { name: t('dbx.cell.removeOption', { name: '백엔드' }), exact: true });
  await removeBackTag.click();
  assert.equal(await backTag.getAttribute('aria-selected'), 'false');
  await poll((data) => JSON.stringify(data.rows.find(({ id }) => id === 'alpha')?.cells.tags) === '["frontend"]',
    'Removing a token should leave the other tag selected');
  await backTag.click();
  await removeBackTag.waitFor();
  const tagSearch = tags.getByRole('combobox');
  const tagColors = tags.getByRole('group', { name: t('dbx.cell.optionColors'), exact: true });
  await tagSearch.fill('백엔드');
  await tagSearch.press('Alt+Enter');
  await tagColors.getByRole('button', { name: t('dbx.property.color.orange'), exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await tagSearch.waitFor();
  assert.equal(await tagSearch.inputValue(), '백엔드');
  await tags.getByTitle(t('dbx.cell.changeOptionColor', { name: '백엔드' }), { exact: true }).click();
  const defaultSwatch = tagColors.getByRole('button', { name: t('dbx.property.color.default'), exact: true });
  const graySwatch = tagColors.getByRole('button', { name: t('dbx.property.color.gray'), exact: true });
  const swatchFill = (button: typeof defaultSwatch) =>
    button.locator('.qdb-cell-option-swatch').evaluate((swatch) => getComputedStyle(swatch).backgroundColor);
  assert.notEqual(await swatchFill(defaultSwatch), await swatchFill(graySwatch));
  await defaultSwatch.click();
  await tagColors.waitFor({ state: 'hidden' });
  await tags.getByRole('option', { name: '백엔드', exact: true }).locator('.qdb-color-default').waitFor();
  await poll((data) => {
    const tag = data.schema.properties.find(({ id }) => id === 'tags')?.options?.find(({ id }) => id === 'backend');
    return tag?.color === 'default' &&
      JSON.stringify(data.rows.find(({ id }) => id === 'alpha')?.cells.tags) === '["frontend","backend"]';
  }, 'Recoloring must preserve both selected tags');
  await page.keyboard.press('Escape');
  await tags.waitFor({ state: 'hidden' });
  await page.reload();
  const backendChips = page.locator('.qdb-table [data-property-id="tags"] .qdb-color-default').filter({ hasText: '백엔드' });
  await backendChips.first().waitFor();
  assert.equal(await backendChips.count(), 2);
  await openColumnPropertyEditor(page, '태그');
  const optionColor = (id: string) => propertyDialog.locator(`[data-option-id="${id}"] select`);
  assert.equal(await optionColor('backend').inputValue(), 'default');
  await optionColor('frontend').selectOption('gray');
  await propertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await propertyDialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await get()).schema.properties.find(({ id }) => id === 'tags')?.options?.map(({ color }) => color),
    ['gray', 'default']);
  const changedDue = `${today.slice(0, 7)}-17`;
  await activate('due');
  const date = page.getByRole('dialog', { name: '마감일', exact: true });
  await date.getByLabel('마감일', { exact: true }).fill(changedDue);
  await page.keyboard.press('Escape');
  await date.waitFor({ state: 'hidden' });
  await poll((data) => {
    const cells = data.rows.find((row) => row.id === 'alpha')!.cells;
    return (
      cells.status === 'done' &&
      cells.priority === 'high' &&
      cells.checked === true &&
      cells.due === changedDue &&
      JSON.stringify(cells.tags) === '["frontend","backend"]'
    );
  }, 'Typed controls did not persist canonical values');
  assert.ok(
    (await alpha().getByRole('button', { name: '태그', exact: true }).innerText()).includes(
      '프런트엔드',
    ),
  );
  console.log(
    'Verified: typed cells persist, selected tags remain selected on repeat click, tokens remove individually, and option colors survive reload across rows',
  );

  stage = 'formula and relation rollup';
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await newPropertyName.fill('계산 합계');
  await addPropertyPicker.locator('[data-property-type="formula"]').click();
  assert.equal(await propertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).inputValue(), '계산 합계');
  assert.equal(await propertyDialog.getByLabel(t('dbx.property.typeLabel')).inputValue(), 'formula');
  await propertyDialog.locator('textarea.qdb-property-formula').fill('prop("금액") *');
  assert.equal(
    await propertyDialog
      .getByRole('button', { name: t('dbx.property.save'), exact: true })
      .isDisabled(),
    true,
  );
  await propertyDialog.locator('textarea.qdb-property-formula').fill('prop("금액") * prop("수량")');
  await propertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await propertyDialog.waitFor({ state: 'hidden' });
  const formulaId = (await get()).schema.properties.find(
    (property) => property.name === '계산 합계',
  )!.id;
  await poll(
    (data) => data.computed?.alpha?.[formulaId] === 200,
    'Formula result was not computed',
  );
  await activate('related');
  const relation = page.getByRole('dialog', { name: '연관 예산', exact: true });
  const designOption = relation.getByRole('option', { name: '디자인', exact: true });
  await designOption.click();
  const selectedRelations = relation.getByRole('group', { name: t('dbx.cell.relationSelected'), exact: true });
  await selectedRelations.getByRole('button', { name: '디자인', exact: true }).waitFor();
  assert.equal(await designOption.count(), 0);
  await poll(
    (data) => data.computed?.alpha?.budgetSum === 130,
    'Related row picker did not update rollup',
  );
  await page.keyboard.press('Escape');
  await relation.waitFor({ state: 'hidden' });
  const schema = (await get()).schema.properties;
  await page.waitForFunction(
    () =>
      document.querySelector('tr[data-row-id="alpha"] td[data-property-id="budgetSum"]')
        ?.textContent === '130',
  );
  assert.equal(await cell(formulaId).innerText(), '200');

  stage = 'table column width and horizontal scrolling';
  const titleWidth = await cell('title').evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(
    Math.abs(titleWidth - 280) <= 1,
    `Title column must retain its 280px width, measured ${titleWidth}px`,
  );
  const tableViewport = page.locator('.qdb-table-scroll');
  const horizontalScroll = await tableViewport.evaluate((element) => {
    const available = element.scrollWidth - element.clientWidth;
    element.scrollLeft = available;
    return element.scrollLeft;
  });
  assert.ok(horizontalScroll > 0, 'Wide schemas must scroll horizontally');
  const formulaVisible = await cell(formulaId).evaluate((element) => {
    const viewport = element.closest('.qdb-table-scroll')!.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return bounds.left >= viewport.left && bounds.right <= viewport.right + 1;
  });
  assert.ok(formulaVisible, 'Horizontal scrolling must reveal the full rightmost property');
  await tableViewport.evaluate((element) => { element.scrollLeft = 0; });
  await screenshot('table-light');
  console.log(
    'Verified: formula syntax validation, computed formula, authorized relation chooser, live sum rollup, and table width and scrolling',
  );

  stage = 'saved layouts';
  const names = {
    board: '업무 보드',
    gallery: '갤러리 보기',
    list: '목록 보기',
    calendar: '일정 보기',
    timeline: '타임라인 보기',
    chart: '차트 보기',
  };
  for (const type of ['board', 'gallery', 'list', 'calendar', 'timeline', 'chart'] as const) {
    await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
    const settings = page.locator('dialog.qdb-settings');
    await settings.getByRole('button', { name: t(`dbx.layout.${type}`), exact: true }).click();
    await settings.getByLabel(t('dbx.viewName'), { exact: true }).fill(names[type]);
    if (type === 'board') {
      await settings.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
      await settings.getByRole('button', { name: t('dbx.group.settings'), exact: true }).click();
      await settings.getByLabel(t('dbx.group.property'), { exact: true }).selectOption('status');
    }
    if (type === 'calendar') await settings.getByLabel(t('dbx.dateProperty')).selectOption('due');
    await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
    await page.locator(`.qdb-${type}`).waitFor();
    if (type === 'board') {
      assert.ok(
        (await page.getByRole('region', { name: '완료', exact: true }).innerText()).includes(
          '알파 프로젝트',
        ),
      );
      await screenshot('board-light');
    }
    if (type === 'gallery') {
      const gallery = (await get()).views.find((entry) => entry.name === names.gallery);
      assert.ok(gallery);
      assert.equal(gallery.groupBy ?? '', '');
      assert.equal(gallery.groupSettings ?? null, null);
    }
    if (type === 'calendar') {
      await page.getByRole('button', { name: '알파 프로젝트', exact: true }).waitFor();
      await screenshot('calendar-light');
    }
    if (type === 'timeline' || type === 'chart') {
      const derived = (await get()).views.find((entry) => entry.name === names[type]);
      assert.ok(derived && !derived.hiddenProperties.includes('price'));
    }
    await page.reload();
    await page.locator(`.qdb-${type}`).waitFor();
    assert.equal(
      await page.getByRole('tab', { name: names[type], exact: true }).getAttribute('aria-selected'),
      'true',
    );
  }
  assert.equal((await get()).views.length, 7);
  console.log(
    'Verified: table, board, gallery, list, calendar, timeline and chart layouts survive reload',
  );

  stage = 'database view actions and deep links';
  const managedName = '보기 탐색 검증';
  const managedSource = await create(managedName);
  const managedEndpoint = `/api/database/${managedSource.id}`;
  const getManaged = () => request<DbData>(owner, managedEndpoint);
  const managedDefault = (await getManaged()).views[0];
  await mutate(
    { type: 'property.add', property: { id: 'sequence', name: '순서', type: 'number' } },
    managedSource.id,
  );
  const managedView = {
    ...(await getManaged()).views[0],
    id: 'view-navigation',
    type: 'list' as const,
    name: '선별된 작업',
    filters: [{ id: 'selection-filter', propertyId: 'sequence', operator: 'gte' as const, value: 2 }],
    sorts: [{ propertyId: 'sequence', direction: 'desc' as const }],
    rowOpenMode: 'center' as const,
  };
  await mutate({ type: 'view.add', view: managedView }, managedSource.id);
  for (const [index, title] of ['낮은 우선순위', '일반 작업', '먼저 처리할 작업'].entries())
    await mutate(
      { type: 'row.add', row: row(`managed-${index}`, title, { sequence: index + 1 }) },
      managedSource.id,
    );
  const managedPage = await owner.newPage();
  managedPage.setDefaultTimeout(15000);
  managedPage.on('pageerror', (error) => errors.push(error.message));
  await managedPage.goto(`${origin}/${managedSource.id}`);
  const managedTab = (name: string) => managedPage.getByRole('tab', { name, exact: true });
  const activeManagedTab = (name: string) =>
    managedTab(name).and(managedPage.locator('[aria-selected="true"]'));
  const managedMenu = managedPage.locator('.qdb-view-menu');
  const managedMenuItem = (key: string) =>
    managedMenu.getByRole('menuitem', { name: t(`dbx.viewMenu.${key}`), exact: true });
  const openManagedMenu = async (name: string) => {
    await managedPage
      .getByRole('button', { name: t('dbx.viewMenu.actions', { name }), exact: true })
      .click();
    await managedMenu.waitFor();
  };
  const managedAction = async (type: DbMutation['type'], action: () => Promise<void>) => {
    const saved = managedPage.waitForResponse(
      (response) =>
        response.url() === `${origin}${managedEndpoint}/mutate` &&
        response.request().method() === 'POST' &&
        (response.request().postDataJSON() as DbMutation).type === type,
    );
    await action();
    const response = await saved;
    assert.equal(response.ok(), true, await response.text());
    return (await response.json()) as DbData;
  };
  await managedTab(managedView.name).click({ button: 'right' });
  await managedMenu.waitFor();
  await managedMenuItem('copyLink').waitFor();
  await managedPage.keyboard.press('Escape');
  await managedMenu.waitFor({ state: 'hidden' });
  await managedTab(managedView.name).click();
  await activeManagedTab(managedView.name).waitFor();
  await managedTab(managedView.name).click();
  await managedMenu.waitFor();
  await managedMenuItem('rename').click();
  const renamed = '검토 작업 목록';
  const renameDialog = managedPage.getByRole('dialog', {
    name: t('dbx.viewMenu.rename'),
    exact: true,
  });
  await renameDialog.getByRole('textbox', { name: t('dbx.viewName'), exact: true }).fill(renamed);
  const afterRename = await managedAction('view.update', () =>
    renameDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
  );
  const renamedView = afterRename.views.find(({ id }) => id === managedView.id)!;
  assert.equal(renamedView.name, renamed);
  await activeManagedTab(renamed).waitFor();
  await openManagedMenu(renamed);
  const afterDuplicate = await managedAction('view.duplicate', () =>
    managedMenuItem('duplicate').click(),
  );
  const copyView = afterDuplicate.views.find(
    ({ id }) => id !== managedDefault.id && id !== managedView.id,
  );
  assert.ok(copyView);
  assert.deepEqual(copyView, { ...renamedView, id: copyView.id, name: copyView.name });
  await activeManagedTab(copyView.name).waitFor();
  assert.deepEqual(await managedPage.locator('.qdb-list .qdb-list-title').allTextContents(), [
    '먼저 처리할 작업',
    '일반 작업',
  ]);
  const beforeMove = afterDuplicate.views.map(({ id }) => id);
  const copyIndex = beforeMove.indexOf(copyView.id);
  assert.ok(copyIndex > 0);
  await openManagedMenu(copyView.name);
  const afterMove = await managedAction('view.move', () => managedMenuItem('moveLeft').click());
  const movedOrder = [...beforeMove];
  movedOrder.splice(copyIndex, 1);
  movedOrder.splice(copyIndex - 1, 0, copyView.id);
  assert.deepEqual(afterMove.views.map(({ id }) => id), movedOrder);
  await managedPage.reload();
  await activeManagedTab(copyView.name).waitFor();
  assert.deepEqual(
    await managedPage.locator('.qdb-view-tabs').getByRole('tab').allTextContents(),
    movedOrder.map((id) =>
      id === managedDefault.id ? t('dbx.layout.table') : afterMove.views.find((view) => view.id === id)!.name,
    ),
  );

  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await openManagedMenu(copyView.name);
  await screenshot('view-actions', managedPage);
  await managedMenuItem('copyLink').click();
  const expectedViewLink = `${origin}/${managedSource.id}?view=${encodeURIComponent(copyView.id)}`;
  await managedPage.waitForFunction(
    async (link) => (await navigator.clipboard.readText()) === link,
    expectedViewLink,
  );
  await managedTab(t('dbx.layout.table')).click();
  await activeManagedTab(t('dbx.layout.table')).waitFor();
  await managedPage.goto(expectedViewLink);
  await activeManagedTab(copyView.name).waitFor();
  await managedPage.locator('.qdb-list').waitFor();

  stage = 'database view navigation from sidebar';
  const managedSidebarRow = managedPage.locator('.nav-row').filter({
    has: managedPage.getByRole('link', { name: managedName, exact: true }),
  });
  const managedSidebarToggle = managedSidebarRow.locator('button.sidebar-toggle');
  const managedDatabaseLink = managedSidebarRow.locator('.nav-row-link');
  assert.equal(await managedSidebarToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await managedDatabaseLink.getAttribute('aria-current'), 'page');
  await managedSidebarToggle.click();
  const managedSidebarViews = managedSidebarRow
    .locator('xpath=..')
    .locator('.sidebar-database-views .sidebar-database-view');
  const sidebarView = (name: string) =>
    managedSidebarViews.and(managedPage.getByRole('link', { name, exact: true }));
  const currentSidebarView = managedSidebarViews.and(managedPage.locator('[aria-current="step"]'));
  await sidebarView(copyView.name).waitFor();
  await sidebarView(copyView.name).and(currentSidebarView).waitFor();
  assert.equal(await managedDatabaseLink.getAttribute('aria-current'), 'page');
  await sidebarView(renamed).click();
  await managedPage.waitForURL((url) => url.searchParams.get('view') === managedView.id);
  await activeManagedTab(renamed).waitFor();
  await sidebarView(renamed).and(currentSidebarView).waitFor();
  assert.equal(await currentSidebarView.count(), 1);
  await managedDatabaseLink.click();
  await managedPage.waitForURL(`${origin}/${managedSource.id}`);
  await activeManagedTab(renamed).waitFor();
  await managedDatabaseLink.and(managedPage.locator('[aria-current="page"]')).waitFor();
  await sidebarView(renamed).and(currentSidebarView).waitFor();
  await managedSidebarToggle.click();
  await currentSidebarView.waitFor({ state: 'hidden' });
  assert.equal(await managedDatabaseLink.getAttribute('aria-current'), 'page');
  await managedSidebarToggle.click();
  await sidebarView(renamed).and(currentSidebarView).waitFor();
  await sidebarView(renamed).click();
  await managedPage.waitForURL((url) => url.searchParams.get('view') === managedView.id);
  await screenshot('view-sidebar', managedPage);
  const defaultManagedViewId = (await getManaged()).defaultViewId;
  await managedPage.goto(`${origin}/${managedSource.id}?view=missing-view`);
  await currentSidebarView.and(managedPage.locator(`[href="/${managedSource.id}?view=${defaultManagedViewId}"]`)).waitFor();
  assert.equal(await managedDatabaseLink.getAttribute('aria-current'), 'page');
  const sidebarLinkedHost = await request<Page>(owner, '/api/pages', 'POST', {
    title: '연결 보기 사이드바 확인', type: 'doc', scope: 'personal',
  });
  const sidebarLinkedId = crypto.randomUUID();
  await request(owner, `${managedEndpoint}/linked`, 'POST', {
    id: sidebarLinkedId, pageId: sidebarLinkedHost.id, view: { ...copyView, id: sidebarLinkedId },
  });
  await managedPage.goto(`${origin}/${managedSource.id}?linkedView=${sidebarLinkedId}`);
  await managedPage.locator('.qdb-page .qdb-list').waitFor();
  await sidebarView(copyView.name).waitFor();
  assert.equal(await currentSidebarView.count(), 0);
  assert.equal(await managedDatabaseLink.getAttribute('aria-current'), 'page');
  await managedPage.goto(`${origin}/${managedSource.id}?view=${managedView.id}`);
  await activeManagedTab(renamed).waitFor();

  stage = 'personal view tab display and read-only view menu';
  await openManagedMenu(renamed);
  await managedMenu
    .getByRole('menuitemradio', { name: t('dbx.viewMenu.displayIcon'), exact: true })
    .click();
  await managedPage.locator('.qdb-view-tabs[data-display="icon"]').waitFor();
  await managedPage.reload();
  await managedPage.locator('.qdb-view-tabs[data-display="icon"]').waitFor();
  await activeManagedTab(renamed).waitFor();
  await request(owner, `/api/pages/${managedSource.id}/sharing/people`, 'POST', {
    email: 'member@example.test',
    permission: 'view',
  });
  const managedReader = await member.newPage();
  managedReader.on('pageerror', (error) => errors.push(error.message));
  await managedReader.goto(expectedViewLink);
  await managedReader.locator('.qdb-view-tabs[data-display="both"]').waitFor();
  await managedReader
    .getByRole('button', { name: t('dbx.viewMenu.actions', { name: copyView.name }), exact: true })
    .click();
  const readerMenu = managedReader.locator('.qdb-view-menu');
  await readerMenu
    .getByRole('menuitem', { name: t('dbx.viewMenu.copyLink'), exact: true })
    .waitFor();
  for (const action of ['rename', 'duplicate', 'delete', 'moveLeft', 'moveRight'])
    assert.equal(
      await readerMenu
        .getByRole('menuitem', { name: t(`dbx.viewMenu.${action}`), exact: true })
        .count(),
      0,
    );
  const deniedViewMove = await member.request.post(`${origin}${managedEndpoint}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'view.move', id: copyView.id, beforeId: null },
  });
  assert.equal(deniedViewMove.status(), 403);
  await managedReader.close();

  stage = 'database view actions while structure is locked';
  await mutate({ type: 'database.lock', scope: 'everyone', locked: true }, managedSource.id);
  await managedPage.reload();
  await activeManagedTab(renamed).waitFor();
  await openManagedMenu(renamed);
  await managedMenuItem('copyLink').waitFor();
  for (const action of ['rename', 'duplicate', 'delete', 'moveLeft', 'moveRight'])
    assert.equal(await managedMenuItem(action).count(), 0);
  await mutate({ type: 'database.lock', scope: 'everyone', locked: false }, managedSource.id);
  await managedPage.reload();

  stage = 'database view deletion and published view link';
  const managedPublication = await request<{ publication: { slug: string } }>(
    owner,
    `/api/hosting/pages/${managedSource.id}/publication`,
    'PUT',
    { title: managedName, content: JSON.stringify(await getManaged()) },
  );
  await managedTab(copyView.name).click();
  await activeManagedTab(copyView.name).waitFor();
  await openManagedMenu(copyView.name);
  await managedMenuItem('delete').click();
  const deleteDialog = managedPage.getByRole('dialog', {
    name: t('dbx.viewMenu.delete'),
    exact: true,
  });
  const afterDelete = await managedAction('view.delete', () =>
    deleteDialog.getByRole('button', { name: t('dbx.viewMenu.confirmDelete'), exact: true }).click(),
  );
  assert.deepEqual(afterDelete.views.map(({ id }) => id), movedOrder.filter((id) => id !== copyView.id));
  await managedPage.goto(expectedViewLink);
  await managedPage.locator('.qdb-view-tabs [aria-selected="true"]').waitFor();
  assert.equal(await managedTab(copyView.name).count(), 0);
  const managedPublicContext = await browser.newContext({ locale: 'ko-KR' });
  const managedPublic = await managedPublicContext.newPage();
  managedPublic.on('pageerror', (error) => errors.push(error.message));
  await managedPublic.goto(
    `${origin}/s/${managedPublication.publication.slug}?view=${encodeURIComponent(copyView.id)}`,
  );
  await managedPublic.locator('.qdb-snapshot .qdb-list').waitFor();
  assert.deepEqual(await managedPublic.locator('.qdb-list .qdb-list-title').allTextContents(), [
    '먼저 처리할 작업',
    '일반 작업',
  ]);
  await managedPublicContext.close();
  await managedPage.close();
  console.log('Verified: database view actions, preserved duplicate settings, ordering, clipboard and sidebar links, personal display, locked and read-only actions, deletion fallback, and published view links');

  stage = 'persisted filters and sorts';
  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  const settings = page.locator('dialog.qdb-settings');
  await settings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await settings.getByLabel(t('dbx.filterProperty'), { exact: true }).selectOption('title');
  await settings.getByLabel(t('dbx.filterValue'), { exact: true }).fill('알파');
  await settings.locator('[data-view-settings-back]').click();
  await settings.getByRole('button', { name: t('dbx.sorts'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.addSort'), exact: true }).click();
  await settings.getByLabel(t('dbx.sortProperty'), { exact: true }).selectOption('price');
  await settings.getByLabel(t('dbx.direction'), { exact: true }).selectOption('desc');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  await page.reload();
  await alpha().waitFor();
  assert.equal(await page.locator('.qdb-table tbody tr[data-row-id]').count(), 1);
  const table = (await get()).views.find((view) => view.type === 'table')!;
  assert.deepEqual(table.filters, [{ id: table.filters[0].id, propertyId: 'title', operator: 'contains', value: '알파' }]);
  assert.deepEqual(table.sorts, [{ propertyId: 'price', direction: 'desc' }]);
  console.log('Verified: UI filter and sort rules persist in the real database and apply after reload');

  stage = 'nested AND and OR filters';
  await mutate({ type: 'row.add', row: row('filter-match', '베타 조건 일치', { price: 75 }) });
  await mutate({ type: 'row.add', row: row('filter-over', '베타 가격 초과', { price: 150 }) });
  await mutate({ type: 'row.add', row: row('filter-other', '감마 미일치', { price: 70 }) });
  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  const rootFilters = settings.locator('.qdb-filter-root');
  await rootFilters.getByRole('button', { name: t('dbx.filter.wrapGroup'), exact: true }).click();
  const outer = rootFilters.locator(':scope > .qdb-filter-group');
  await outer.getByLabel(t('dbx.match'), { exact: true }).selectOption('or');
  await outer.getByRole('button', { name: t('dbx.filter.addGroup'), exact: true }).click();
  const inner = outer.locator(':scope > .qdb-filter-group');
  assert.equal(await inner.getByRole('button', { name: t('dbx.filter.addGroup'), exact: true }).count(), 0);
  const filterRule = async (group: typeof rootFilters, propertyId: string, operator: string, value: string) => {
    await group.locator(':scope > .qdb-filter-actions').getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
    const rule = group.locator(':scope > .qdb-filter-rule').last();
    await rule.getByLabel(t('dbx.filterProperty'), { exact: true }).selectOption(propertyId);
    await rule.getByLabel(t('dbx.condition'), { exact: true }).selectOption(operator);
    await rule.getByLabel(t('dbx.filterValue'), { exact: true }).fill(value);
  };
  await filterRule(inner, 'title', 'contains', '베타');
  await filterRule(inner, 'price', 'gte', '60');
  await filterRule(rootFilters, 'price', 'lt', '101');
  await screenshot('advanced-filter');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  await page.reload();
  await alpha().waitFor();
  const filtered = page.locator('.qdb-table tbody tr[data-row-id]');
  assert.deepEqual(await filtered.evaluateAll((rows) => rows.map((entry) => entry.getAttribute('data-row-id'))),
    ['alpha', 'filter-match']);
  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await inner.waitFor();
  assert.equal(await outer.locator(':scope > .qdb-filter-mode select').inputValue(), 'or');
  assert.equal(await inner.getByLabel(t('dbx.match'), { exact: true }).inputValue(), 'and');
  await settings.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await mutate({ type: 'view.update', id: table.id, patch: { filters: [] } });
  for (const id of ['filter-match', 'filter-over', 'filter-other'])
    await mutate({ type: 'row.delete', id });
  await page.reload();
  await alpha().waitFor();
  console.log('Verified: nested AND/OR groups and conditions apply and survive database reload');

  stage = 'board groups and subgroups';
  const groupSource = await create('그룹 구성 검증');
  const groupEndpoint = `/api/database/${groupSource.id}`;
  const groupStatus = {
    ready: 'A 대기',
    working: 'B 진행 중',
    archived: 'C 보관',
    unused: 'D 미사용 상태',
  };
  const groupPriority = {
    normal: 'A 보통',
    urgent: 'B 긴급',
    archivedOnly: 'C 보관 전용',
    unused: 'D 미사용 우선순위',
  };
  const groupProperties: DbProperty[] = [
    {
      id: 'status',
      name: '진행 상태',
      type: 'status',
      options: [
        { id: 'ready', name: groupStatus.ready, color: 'gray' },
        { id: 'working', name: groupStatus.working, color: 'blue' },
        { id: 'archived', name: groupStatus.archived, color: 'green' },
        { id: 'unused', name: groupStatus.unused, color: 'purple' },
      ],
    },
    {
      id: 'priority',
      name: '우선순위',
      type: 'select',
      options: [
        { id: 'normal', name: groupPriority.normal, color: 'gray' },
        { id: 'urgent', name: groupPriority.urgent, color: 'red' },
        { id: 'archived-only', name: groupPriority.archivedOnly, color: 'green' },
        { id: 'unused', name: groupPriority.unused, color: 'purple' },
      ],
    },
  ];
  for (const property of groupProperties) {
    await mutate({ type: 'property.add', property }, groupSource.id);
  }
  for (const entry of [
    row('group-move', '이동할 카드', { status: 'ready', priority: 'normal' }),
    row('group-keep', '대기 중인 카드', { status: 'ready', priority: 'normal' }),
    row('group-work', '진행 중인 카드', { status: 'working', priority: 'urgent' }),
    row('group-hidden', '보관된 카드', { status: 'archived', priority: 'normal' }),
    row('group-hidden-only', '별도 보관된 카드', { status: 'archived', priority: 'archived-only' }),
  ]) {
    await mutate({ type: 'row.add', row: entry }, groupSource.id);
  }
  const [groupTableView] = (await request<DbData>(owner, groupEndpoint)).views;
  const groupBoardView = {
    ...groupTableView,
    id: 'group-matrix',
    name: '상태와 우선순위',
    type: 'board' as const,
  };
  await mutate({ type: 'view.add', view: groupBoardView }, groupSource.id);
  const groupPage = await owner.newPage();
  groupPage.setDefaultTimeout(15000);
  groupPage.on('pageerror', (error) => errors.push(error.message));
  await groupPage.goto(`${origin}/${groupSource.id}?view=${groupBoardView.id}`);
  const groupSettingsDialog = groupPage.locator('dialog.qdb-settings');
  const groupAxis = (axis: 'group' | 'subgroup') =>
    groupSettingsDialog.locator(`[data-group-axis="${axis}"]`);
  const groupField = (key: string) =>
    groupSettingsDialog.getByLabel(t(`dbx.group.${key}`), { exact: true });
  const groupSettingsButton = (axis: 'group' | 'subgroup', key: string, name: string) =>
    groupAxis(axis).getByRole('button', { name: t(`dbx.group.${key}`, { name }), exact: true });
  const openGroupSettings = async () => {
    await groupPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await groupSettingsDialog
      .getByRole('button', { name: t('dbx.group.settings'), exact: true })
      .click();
  };
  const saveGroupSettings = async () => {
    await groupSettingsDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await groupSettingsDialog.waitFor({ state: 'hidden' });
  };
  await openGroupSettings();
  await groupField('property').selectOption('status');
  await groupField('subProperty').selectOption('priority');
  await groupField('sort').selectOption('manual');
  await groupSettingsButton('group', 'moveUp', groupStatus.working).click();
  await groupSettingsButton('group', 'toggleVisibility', groupStatus.archived).click();
  await groupField('hideEmpty').check();
  await groupField('subSort').selectOption('desc');
  await groupField('subHideEmpty').check();
  await screenshot('board-group-settings', groupPage);
  await saveGroupSettings();

  const persistedGroupView = (await request<DbData>(owner, groupEndpoint)).views.find(
    ({ id }) => id === groupBoardView.id,
  );
  assert.equal(persistedGroupView?.groupBy, 'status');
  assert.equal(persistedGroupView?.subGroupBy, 'priority');
  assert.equal(persistedGroupView?.groupSettings?.sort, 'manual');
  assert.equal(persistedGroupView?.groupSettings?.hideEmpty, true);
  assert.ok(persistedGroupView?.groupSettings?.order?.length);
  assert.equal(persistedGroupView?.groupSettings?.hidden?.length, 1);
  assert.equal(persistedGroupView?.subGroupSettings?.sort, 'desc');
  assert.equal(persistedGroupView?.subGroupSettings?.hideEmpty, true);
  await groupPage.reload();
  const boardLane = (priority: string) =>
    groupPage.locator(`.qdb-board-swimlane[aria-label="${priority}"]`);
  const boardCell = (priority: string, status: string) =>
    boardLane(priority).locator(`.qdb-board-column[aria-label="${status}"]`);
  const groupCard = (priority: string, status: string, name: string) =>
    boardCell(priority, status).locator('.qdb-card').filter({
      has: groupPage.getByRole('button', { name, exact: true }),
    });
  await groupCard(groupPriority.urgent, groupStatus.working, '진행 중인 카드').waitFor();
  await groupCard(groupPriority.normal, groupStatus.ready, '이동할 카드').waitFor();
  const groupLabels = (selector: string) =>
    groupPage
      .locator(selector)
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
  assert.deepEqual(await groupLabels('.qdb-board-swimlane'), [
    groupPriority.urgent,
    groupPriority.normal,
  ]);
  assert.equal(
    await boardLane(groupPriority.normal).locator(':scope > header small').innerText(),
    '2',
  );
  assert.deepEqual(
    await boardLane(groupPriority.normal)
      .locator('.qdb-board-column')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))),
    [groupStatus.working, groupStatus.ready],
  );
  assert.equal(await groupPage.getByRole('button', { name: '보관된 카드', exact: true }).count(), 0);
  await screenshot('board-subgroups', groupPage);

  stage = 'creating and moving cards across board axes';
  const groupAction = async (
    type: DbMutation['type'],
    change: () => Promise<void>,
    current = groupPage,
    editEndpoint = groupEndpoint,
  ) => {
    const [response] = await Promise.all([
      current.waitForResponse(
        (entry) =>
          entry.url() === `${origin}${editEndpoint}/mutate` &&
          entry.request().method() === 'POST' &&
          (entry.request().postDataJSON() as DbMutation).type === type,
      ),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return {
      data: (await response.json()) as DbData,
      action: response.request().postDataJSON() as DbMutation,
    };
  };
  const groupOrigin = groupCard(groupPriority.normal, groupStatus.ready, '이동할 카드');
  const groupDestination = boardCell(groupPriority.urgent, groupStatus.working);
  const targetCard = groupCard(groupPriority.urgent, groupStatus.working, '진행 중인 카드');
  const columnRect = await groupDestination.boundingBox();
  const cardRect = await targetCard.boundingBox();
  assert.ok(columnRect && cardRect);
  const movedCard = await groupAction('view.row.boardMove', () => groupOrigin.dragTo(groupDestination, {
    targetPosition: { x: 50, y: cardRect.y - columnRect.y - 4 },
  }));
  assert.equal(movedCard.action.type, 'view.row.boardMove');
  const { historyId: boardMoveHistory, expectedRevision, ...boardMove } = movedCard.action;
  assert.equal(typeof boardMoveHistory, 'string');
  assert.equal(typeof expectedRevision, 'number');
  assert.deepEqual(boardMove, {
    type: 'view.row.boardMove',
    id: groupBoardView.id,
    rowId: 'group-move',
    beforeId: 'group-work',
    cells: { status: 'working', priority: 'urgent' },
  });
  assert.deepEqual(movedCard.data.rows.find(({ id }) => id === 'group-move')?.cells, {
    title: '이동할 카드',
    status: 'working',
    priority: 'urgent',
  });
  await groupPage.reload();
  await groupCard(groupPriority.urgent, groupStatus.working, '이동할 카드').waitFor();
  assert.deepEqual(await groupDestination.locator('.qdb-card').evaluateAll((cards) =>
    cards.map((card) => card.getAttribute('data-row-id'))), ['group-move', 'group-work']);
  assert.equal(await groupOrigin.count(), 0);
  const beforeGroupCreation = new Set(movedCard.data.rows.map(({ id }) => id));
  const createdCard = await groupAction('row.add', () =>
    boardCell(groupPriority.normal, groupStatus.ready)
      .getByRole('button', {
        name: t('dbx.board.addInSubGroup', {
          group: groupStatus.ready,
          subgroup: groupPriority.normal,
        }),
        exact: true,
      })
      .click(),
  );
  const newGroupedRow = createdCard.data.rows.find(({ id }) => !beforeGroupCreation.has(id));
  assert.equal(newGroupedRow?.cells.status, 'ready');
  assert.equal(newGroupedRow?.cells.priority, 'normal');
  const groupRowDetail = groupPage.locator('.qdb-row-detail');
  await groupRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await groupRowDetail.waitFor({ state: 'hidden' });

  stage = 'table group order and visibility';
  await groupPage.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  await openGroupSettings();
  await groupField('property').selectOption('status');
  await groupField('sort').selectOption('desc');
  await groupField('hideEmpty').check();
  await groupSettingsButton('group', 'toggleVisibility', groupStatus.archived).click();
  await saveGroupSettings();
  await groupPage.reload();
  const tableWorking = groupPage.locator(`.qdb-table-group[aria-label="${groupStatus.working}"]`);
  await tableWorking.locator('tr[data-row-id="group-move"]').waitFor();
  assert.deepEqual(await groupLabels('.qdb-table-group'), [groupStatus.working, groupStatus.ready]);
  assert.equal(await groupPage.locator('.qdb-table tr[data-row-id="group-hidden"]').count(), 0);
  await screenshot('table-group-controls', groupPage);

  stage = 'gallery and list group controls';
  const groupViewConfig = async (type: 'gallery' | 'list' | 'timeline') => {
    const view = {
      ...groupTableView,
      id: `group-${type}`,
      name: names[type],
      type,
      ...(type === 'timeline' && { dateProperty: 'groupDue', timelineTableVisible: true }),
    };
    await mutate({ type: 'view.add', view }, groupSource.id);
    await groupPage.goto(`${origin}/${groupSource.id}?view=${view.id}`);
    return view;
  };
  const configureStatusGroups = async (sort: 'asc' | 'manual', hideEmpty: boolean) => {
    await openGroupSettings();
    await groupField('property').selectOption('status');
    await groupField('sort').selectOption(sort);
    if (sort === 'manual') await groupSettingsButton('group', 'moveUp', groupStatus.working).click();
    await groupField('hideEmpty').setChecked(hideEmpty);
    await groupSettingsButton('group', 'toggleVisibility', groupStatus.archived).click();
    await saveGroupSettings();
    await groupPage.reload();
  };
  const cardGroupSelector = '.qdb-card-group[data-group-key]';
  const cardGroup = (status: string) =>
    groupPage.locator(`${cardGroupSelector}[aria-label="${status}"]`);
  const groupedGallery = await groupViewConfig('gallery');
  await configureStatusGroups('manual', false);
  const galleryWorking = cardGroup(groupStatus.working);
  const workingCard = galleryWorking.locator('.qdb-card[data-row-id="group-work"]');
  await workingCard.waitFor();
  assert.deepEqual(await groupLabels(cardGroupSelector), [
    groupStatus.working,
    groupStatus.ready,
    groupStatus.unused,
    t('dbx.emptyPropertyGroup', { name: '진행 상태' }),
  ]);
  assert.equal(await cardGroup(groupStatus.archived).count(), 0);
  assert.equal(await cardGroup(groupStatus.unused).locator('.qdb-card').count(), 0);
  const galleryGroupToggle = galleryWorking.locator('.qdb-card-group-toggle');
  await galleryGroupToggle.click();
  assert.equal(await galleryGroupToggle.getAttribute('aria-expanded'), 'false');
  await workingCard.waitFor({ state: 'hidden' });
  await galleryGroupToggle.click();
  await workingCard.waitFor();
  const galleryCreated = await groupAction('row.add', () =>
    cardGroup(groupStatus.ready).locator('.qdb-card-group-add').click(),
  );
  assert.equal(galleryCreated.action.type, 'row.add');
  assert.equal(galleryCreated.action.row.cells.status, 'ready');
  const createdGalleryId = galleryCreated.action.row.id;
  assert.equal(
    galleryCreated.data.rows.find(({ id }) => id === createdGalleryId)?.cells.status,
    'ready',
  );
  await groupRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await groupRowDetail.waitFor({ state: 'hidden' });
  await cardGroup(groupStatus.ready).locator(`.qdb-card[data-row-id="${createdGalleryId}"]`).waitFor();
  await screenshot('gallery-group-controls', groupPage);

  await groupViewConfig('list');
  await configureStatusGroups('asc', true);
  const listReady = cardGroup(groupStatus.ready);
  await listReady.locator(`.qdb-list-row[data-row-id="${createdGalleryId}"]`).waitFor();
  assert.deepEqual(await groupLabels(cardGroupSelector), [groupStatus.ready, groupStatus.working]);
  assert.equal(await groupPage.locator('.qdb-list-row[data-row-id^="group-hidden"]').count(), 0);
  const readyListToggle = listReady.locator('.qdb-card-group-toggle');
  await readyListToggle.click();
  await listReady.locator('.qdb-list-row').first().waitFor({ state: 'hidden' });
  assert.equal(await cardGroup(groupStatus.working).locator('.qdb-list-row').count(), 2);
  await readyListToggle.click();
  await listReady.locator('.qdb-list-row[data-row-id="group-keep"]').waitFor();
  await screenshot('list-group-controls', groupPage);

  stage = 'timeline group alignment and collapse';
  await mutate(
    { type: 'property.add', property: { id: 'groupDue', name: '검증 일정', type: 'date' } },
    groupSource.id,
  );
  for (const id of ['group-keep', 'group-work', 'group-move', 'group-hidden']) {
    await mutate({ type: 'row.update', id, cells: { groupDue: today } }, groupSource.id);
  }
  await groupViewConfig('timeline');
  await configureStatusGroups('asc', true);
  const groupedTimeline = groupPage.locator('.qdb-timeline');
  const groupedTimelineTable = groupedTimeline.locator('.qdb-timeline-table');
  const groupedTimelineChart = groupedTimeline.locator('.qdb-timeline-chart');
  const groupTrackRow = (id: string) =>
    groupedTimelineChart.locator(`.qdb-timeline-row[data-row-id="${id}"]`);
  const groupKeepTimelineRow = groupTrackRow('group-keep');
  const groupWorkTimelineRow = groupTrackRow('group-work');
  const keepDateBar = groupKeepTimelineRow.locator('.qdb-timeline-bar');
  await keepDateBar.waitFor();
  assert.equal(await keepDateBar.getAttribute('data-start'), today);
  const timelineTableIds = await groupedTimelineTable
    .locator('.qdb-timeline-table-row[data-row-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-row-id')));
  const timelineTrackIds = await groupedTimelineChart
    .locator('.qdb-timeline-row[data-row-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-row-id')));
  assert.deepEqual(timelineTableIds, timelineTrackIds);
  assert.ok(newGroupedRow);
  assert.deepEqual([...timelineTrackIds].sort(), [
    'group-keep',
    'group-move',
    'group-work',
    newGroupedRow.id,
    createdGalleryId,
  ].sort());
  const groupKeepTimelineTableRow = groupedTimelineTable.locator('[data-row-id="group-keep"]');
  const timelineGroupHeaders = '.qdb-timeline-group[data-group-key]';
  const timelineTableHeaders = groupedTimelineTable.locator(timelineGroupHeaders);
  const timelineTrackHeaders = groupedTimelineChart.locator(timelineGroupHeaders);
  assert.equal(await timelineTableHeaders.count(), 2);
  assert.equal(await timelineTrackHeaders.count(), 2);
  await timelineTableHeaders.nth(0).getByText(groupStatus.ready, { exact: true }).waitFor();
  await timelineTableHeaders.nth(1).getByText(groupStatus.working, { exact: true }).waitFor();
  const groupReadyTimelineToggle = timelineTableHeaders.locator('.qdb-timeline-group-toggle').first();
  const readyTableHeaderBox = await timelineTableHeaders.first().boundingBox();
  const readyChartHeaderBox = await timelineTrackHeaders.first().boundingBox();
  const keepTableBox = await groupKeepTimelineTableRow.boundingBox();
  const keepTrackBox = await groupKeepTimelineRow.boundingBox();
  assert.ok(readyTableHeaderBox && readyChartHeaderBox);
  assert.ok(keepTableBox && keepTrackBox);
  assert.ok(Math.abs(readyTableHeaderBox.y - readyChartHeaderBox.y) < 1, 'Timeline headers misaligned');
  assert.ok(Math.abs(keepTableBox.y - keepTrackBox.y) < 1, 'Timeline rows misaligned');
  await groupReadyTimelineToggle.click();
  await groupKeepTimelineTableRow.waitFor({ state: 'hidden' });
  await groupKeepTimelineRow.waitFor({ state: 'hidden' });
  assert.equal(await groupReadyTimelineToggle.getAttribute('aria-expanded'), 'false');
  await groupWorkTimelineRow.locator('.qdb-timeline-bar').waitFor();
  await groupReadyTimelineToggle.click();
  await keepDateBar.waitFor();
  await screenshot('timeline-group-controls', groupPage);

  stage = 'moving a dated timeline row into an empty group';
  await openGroupSettings();
  await groupField('hideEmpty').uncheck();
  await saveGroupSettings();
  const unusedTimelineHeader = timelineTableHeaders.filter({ hasText: groupStatus.unused });
  await unusedTimelineHeader.waitFor();
  assert.equal(await unusedTimelineHeader.locator('small').innerText(), '0');
  const unusedTimelineGroupKey = await unusedTimelineHeader.getAttribute('data-group-key');
  assert.ok(unusedTimelineGroupKey);
  const movedTimelineRow = await groupAction('row.update', () =>
    groupKeepTimelineTableRow
      .locator('.qdb-timeline-grip[draggable="true"]')
      .dragTo(unusedTimelineHeader),
  );
  assert.deepEqual(trackedRowUpdate(movedTimelineRow.action), {
    type: 'row.update',
    id: 'group-keep',
    cells: { status: 'unused' },
  });
  const movedTimelineCells = movedTimelineRow.data.rows.find(({ id }) => id === 'group-keep')?.cells;
  assert.equal(movedTimelineCells?.status, 'unused');
  assert.equal(movedTimelineCells?.groupDue, today);
  await groupPage.reload();
  await keepDateBar.waitFor();
  assert.equal(
    await groupKeepTimelineTableRow.getAttribute('data-group-key'),
    unusedTimelineGroupKey,
  );
  assert.equal(await groupKeepTimelineRow.getAttribute('data-group-key'), unusedTimelineGroupKey);
  assert.equal(await keepDateBar.getAttribute('data-start'), today);

  stage = 'moving a timeline bar across chart-only groups';
  await groupedTimeline.getByRole('button', { name: t('dbx.timeline.rows'), exact: true }).click();
  await groupedTimelineTable.waitFor({ state: 'hidden' });
  const readyChartHeader = timelineTrackHeaders.filter({ hasText: groupStatus.ready });
  await keepDateBar.scrollIntoViewIfNeeded();
  const timelineBarBox = await keepDateBar.boundingBox();
  const chartDropBox = await readyChartHeader.boundingBox();
  assert.ok(timelineBarBox && chartDropBox);
  const barX = timelineBarBox.x + timelineBarBox.width / 2;
  const barY = timelineBarBox.y + timelineBarBox.height / 2;
  const dropY = chartDropBox.y + chartDropBox.height / 2;
  const chartMoveRequests: DbMutation[] = [];
  const recordChartMoveRequest = (request: BrowserRequest) => {
    if (request.url() === `${origin}${groupEndpoint}/mutate` && request.method() === 'POST')
      chartMoveRequests.push(request.postDataJSON() as DbMutation);
  };
  groupPage.on('request', recordChartMoveRequest);
  const movedTimelineBar = await groupAction('row.update', async () => {
    await groupPage.mouse.move(barX, barY);
    await groupPage.mouse.down();
    await groupPage.mouse.move(barX, dropY, { steps: 8 });
    await groupPage.mouse.up();
  });
  const chartMove = { type: 'row.update', id: 'group-keep', cells: { status: 'ready' } };
  assert.deepEqual(trackedRowUpdate(movedTimelineBar.action), chartMove);
  const movedBarCells = movedTimelineBar.data.rows.find(({ id }) => id === 'group-keep')?.cells;
  assert.equal(movedBarCells?.status, 'ready');
  assert.equal(movedBarCells?.groupDue, today);
  await groupPage.reload();
  await keepDateBar.waitFor();
  assert.equal(
    await groupKeepTimelineRow.getAttribute('data-group-key'),
    await readyChartHeader.getAttribute('data-group-key'),
  );
  assert.equal(await keepDateBar.getAttribute('data-start'), today);
  groupPage.off('request', recordChartMoveRequest);
  assert.deepEqual(chartMoveRequests.map(trackedRowUpdate), [chartMove]);
  await screenshot('timeline-chart-only-group-controls', groupPage);

  stage = 'published gallery group controls';
  const groupedPublication = await request<{ publication: { slug: string } }>(
    owner,
    `/api/hosting/pages/${groupSource.id}/publication`,
    'PUT',
    {
      title: '공개 그룹 검증',
      content: JSON.stringify(await request<DbData>(owner, groupEndpoint)),
    },
  );
  const groupReader = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  await groupReader.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  const publishedGroupsPage = await groupReader.newPage();
  publishedGroupsPage.on('pageerror', (error) => errors.push(error.message));
  await publishedGroupsPage.goto(`${origin}/s/${groupedPublication.publication.slug}`);
  await publishedGroupsPage.locator('.qdb-view-tabs').getByRole('button', {
    name: groupedGallery.name,
    exact: true,
  }).click();
  const publishedGroup = publishedGroupsPage.locator(
    `${cardGroupSelector}[aria-label="${groupStatus.working}"]`,
  );
  await publishedGroup.locator('.qdb-card[data-row-id="group-work"]').waitFor();
  assert.equal(await publishedGroupsPage.locator('.qdb-card[data-row-id^="group-hidden"]').count(), 0);
  assert.equal(await publishedGroupsPage.locator('.qdb-card-group-add').count(), 0);
  await groupReader.close();

  console.log(
    'Verified: persisted grouping across table, board, gallery, list, and timeline; cross-group moves, prefilled creation, folding, and read-only publication',
  );

  stage = 'number range grouping boundaries and natural order';
  const modeProperties: DbProperty[] = [
    { id: 'modeNumber', name: '그룹 점수', type: 'number' },
    { id: 'modeDate', name: '그룹 날짜', type: 'date' },
    { id: 'modeText', name: '그룹 분류', type: 'text' },
  ];
  for (const property of modeProperties) {
    await mutate({ type: 'property.add', property }, groupSource.id);
  }
  const modeRows = [
    ['mode-below', -1, '1999-12-31', 'alpha'],
    ['mode-min', 0, '2000-01-01', 'Apple'],
    ['mode-fraction', 1.5, '2000-01-15', 'banana'],
    ['mode-edge', 2, '2000-01-31', 'Berry'],
    ['mode-upper-fraction', 3.5, '2000-02-01', 'coconut'],
    ['mode-final', 10, '2000-02-03', 'Cherry'],
    ['mode-final-fraction', 11.5, '2000-02-19', 'Cinnamon'],
    ['mode-max', 12, '2000-02-29', 'Date'],
    ['mode-above', 12.5, '2000-03-01', 'dragonfruit'],
  ] as const;
  for (const [id, modeNumber, modeDate, modeText] of modeRows) {
    await mutate({
      type: 'row.add',
      row: row(id, `점수 ${modeNumber}`, { modeNumber, modeDate, modeText }),
    }, groupSource.id);
  }
  const punctuationGroupingText = '! symbols';
  await mutate({
    type: 'row.add',
    row: row('group-punctuation', '기호로 시작하는 분류', { modeText: punctuationGroupingText }),
  }, groupSource.id);
  const groupModeField = (field: 'mode' | 'range-min' | 'range-max' | 'range-step') =>
    groupAxis('group').locator(`[data-group-field="${field}"]`);
  const groupModeRows = (selector: string) => groupPage.locator(selector).evaluateAll((groups) =>
    groups.map((group) => Array.from(
      group.querySelectorAll<HTMLElement>('[data-row-id^="mode-"]'),
      (entry) => entry.dataset.rowId!,
    ).sort()).filter((rows) => rows.length),
  );
  const groupModeView = async (id: string) =>
    (await request<DbData>(owner, groupEndpoint)).views.find((entry) => entry.id === id);
  await groupPage.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  await openGroupSettings();
  await groupField('property').selectOption('modeNumber');
  assert.equal(await groupModeField('mode').inputValue(), 'exact');
  await groupModeField('mode').selectOption('numberRange');
  await groupModeField('range-min').fill('0');
  await groupModeField('range-max').fill('12');
  await groupModeField('range-step').fill('0');
  assert.equal(await groupModeField('range-step').getAttribute('aria-invalid'), 'true');
  assert.equal(
    await groupSettingsDialog.getByRole('button', { name: t('dbx.save'), exact: true }).isDisabled(),
    true,
  );
  await groupModeField('range-step').fill('2');
  await groupField('sort').selectOption('asc');
  await saveGroupSettings();
  await groupPage.reload();
  await groupPage.locator('.qdb-table-group tr[data-row-id="mode-min"]').waitFor();
  const expectedRangeRows = [
    ['mode-fraction', 'mode-min'],
    ['mode-edge', 'mode-upper-fraction'],
    ['mode-final', 'mode-final-fraction'],
  ];
  const numberGroups = await groupModeRows('.qdb-table-group');
  assert.equal(numberGroups.length, 4);
  assert.deepEqual(numberGroups.find((rows) => rows.includes('mode-above')), [
    'mode-above', 'mode-below', 'mode-max',
  ]);
  const outsideRangeGroup = groupPage.locator('.qdb-table-group').filter({
    has: groupPage.locator('[data-row-id="mode-above"]'),
  });
  assert.equal(await outsideRangeGroup.locator('.qdb-add-row').count(), 0);
  assert.deepEqual(numberGroups.filter((rows) => !rows.includes('mode-above')), expectedRangeRows);
  const rangeView = await groupModeView(groupTableView.id);
  assert.equal(rangeView?.groupBy, 'modeNumber');
  assert.equal(rangeView?.groupSettings?.mode, 'numberRange');
  assert.deepEqual(rangeView?.groupSettings?.range, { min: 0, max: 12, step: 2 });
  await screenshot('number-range-groups', groupPage);
  await openGroupSettings();
  assert.equal(await groupModeField('mode').inputValue(), 'numberRange');
  assert.equal(await groupModeField('range-min').inputValue(), '0');
  assert.equal(await groupModeField('range-max').inputValue(), '12');
  assert.equal(await groupModeField('range-step').inputValue(), '2');
  await groupField('sort').selectOption('desc');
  await saveGroupSettings();
  await groupPage.reload();
  await groupPage.locator('.qdb-table-group tr[data-row-id="mode-min"]').waitFor();
  const descendingRanges = await groupModeRows('.qdb-table-group');
  assert.deepEqual(
    descendingRanges.filter((rows) => !rows.includes('mode-above')),
    [...expectedRangeRows].reverse(),
  );

  stage = 'monthly gallery date grouping and prefilled creation';
  await groupPage.getByRole('tab', { name: names.gallery, exact: true }).click();
  await openGroupSettings();
  await groupField('property').selectOption('modeDate');
  assert.equal(await groupModeField('mode').inputValue(), 'relative');
  await saveGroupSettings();
  const relativeDates = await groupModeView(groupedGallery.id);
  assert.equal(relativeDates?.groupSettings?.mode, 'relative');
  assert.equal(relativeDates?.groupSettings?.timeZone, 'Asia/Seoul');
  await openGroupSettings();
  await groupModeField('mode').selectOption('month');
  await groupField('sort').selectOption('asc');
  await saveGroupSettings();
  await groupPage.reload();
  const januaryCards = groupPage.locator(cardGroupSelector).filter({
    has: groupPage.locator('[data-row-id="mode-min"]'),
  });
  await januaryCards.waitFor();
  assert.deepEqual(await groupModeRows(cardGroupSelector), [
    ['mode-below'],
    ['mode-edge', 'mode-fraction', 'mode-min'],
    ['mode-final', 'mode-final-fraction', 'mode-max', 'mode-upper-fraction'],
    ['mode-above'],
  ]);
  const dateView = await groupModeView(groupedGallery.id);
  assert.equal(dateView?.groupBy, 'modeDate');
  assert.equal(dateView?.groupSettings?.mode, 'month');
  await screenshot('monthly-date-groups', groupPage);
  const dateGroupCreation = await groupAction('row.add', () =>
    januaryCards.locator('.qdb-card-group-add').click(),
  );
  assert.equal(dateGroupCreation.action.type, 'row.add');
  assert.equal(dateGroupCreation.action.row.cells.modeDate, '2000-01-01');
  const dateGroupRowId = dateGroupCreation.action.row.id;
  assert.equal(
    dateGroupCreation.data.rows.find(({ id }) => id === dateGroupRowId)?.cells.modeDate,
    '2000-01-01',
  );
  await groupRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await groupRowDetail.waitFor({ state: 'hidden' });
  await januaryCards.locator(`[data-row-id="${dateGroupRowId}"]`).waitFor();

  stage = 'list text exact and first letter grouping';
  await groupPage.getByRole('tab', { name: names.list, exact: true }).click();
  await openGroupSettings();
  await groupField('property').selectOption('modeText');
  assert.equal(await groupModeField('mode').inputValue(), 'exact');
  await saveGroupSettings();
  await groupPage.locator('.qdb-list-row[data-row-id="mode-below"]').waitFor();
  await cardGroup(punctuationGroupingText).locator('[data-row-id="group-punctuation"]').waitFor();
  const exactTextGroups = await groupModeRows(cardGroupSelector);
  assert.equal(exactTextGroups.length, modeRows.length);
  assert.ok(exactTextGroups.every((rows) => rows.length === 1));
  await openGroupSettings();
  await groupModeField('mode').selectOption('initial');
  await saveGroupSettings();
  await groupPage.reload();
  await groupPage.locator('.qdb-list-row[data-row-id="mode-below"]').waitFor();
  assert.deepEqual(await groupModeRows(cardGroupSelector), [
    ['mode-below', 'mode-min'],
    ['mode-edge', 'mode-fraction'],
    ['mode-final', 'mode-final-fraction', 'mode-upper-fraction'],
    ['mode-above', 'mode-max'],
  ]);
  const otherInitialGroup = cardGroup(t('dbx.group.bucket.otherInitial'));
  await otherInitialGroup.locator('[data-row-id="group-punctuation"]').waitFor();
  assert.equal(await otherInitialGroup.locator('.qdb-card-group-add').count(), 0);
  assert.equal(await cardGroup('A').locator('.qdb-card-group-add').count(), 0);
  const textView = (await request<DbData>(owner, groupEndpoint)).views.find(
    ({ name }) => name === names.list,
  );
  assert.equal(textView?.groupSettings?.mode, 'initial');
  await screenshot('first-letter-groups', groupPage);
  console.log('Verified: persisted natural number ranges, date grouping and date seeding, and text initials');

  stage = 'grouped table multiple tag memberships and shared edits';
  const groupTags = { a: 'A 리서치', b: 'B 검토', c: 'C 완료' };
  const tagGroupProperty: DbProperty = {
    id: 'multiGroupingTag',
    name: '문서 분류 태그',
    type: 'multi_select',
    options: [
      { id: 'tag-a', name: groupTags.a, color: 'blue' },
      { id: 'tag-b', name: groupTags.b, color: 'yellow' },
      { id: 'tag-c', name: groupTags.c, color: 'green' },
    ],
  };
  await mutate({ type: 'property.add', property: tagGroupProperty }, groupSource.id);
  const multiRowId = 'multi-dual';
  for (const entry of [
    row(multiRowId, '공유 문서', { multiGroupingTag: ['tag-a', 'tag-b'], groupDue: today }),
    row('multi-a-only', '리서치 문서', { multiGroupingTag: ['tag-a'], groupDue: today }),
    row('multi-b-only', '검토 문서', { multiGroupingTag: ['tag-b'], groupDue: today }),
    row('multi-c-only', '완료 문서', { multiGroupingTag: ['tag-c'], groupDue: today }),
  ]) {
    await mutate({ type: 'row.add', row: entry }, groupSource.id);
  }
  const configureTagGroups = async (name: string) => {
    await groupPage.getByRole('tab', { name, exact: true }).click();
    await openGroupSettings();
    await groupField('property').selectOption(tagGroupProperty.id);
    await groupField('sort').selectOption('asc');
    await groupField('hideEmpty').check();
    await groupSettingsButton('group', 'toggleVisibility', t('dbx.emptyPropertyGroup', {
      name: tagGroupProperty.name,
    })).click();
    await saveGroupSettings();
  };
  const multiRowEdits: DbMutation[] = [];
  const trackedMultiRows = new Set([multiRowId]);
  const recordMultiRowEdit = (request: BrowserRequest) => {
    if (request.url() !== `${origin}${groupEndpoint}/mutate` || request.method() !== 'POST') return;
    const action = request.postDataJSON() as DbMutation;
    if (action.type === 'row.update' && trackedMultiRows.has(action.id)) multiRowEdits.push(action);
  };
  groupPage.on('request', recordMultiRowEdit);
  await configureTagGroups(t('dbx.layout.table'));
  await groupPage.reload();
  const tagTable = (tag: string) => groupPage.locator(`.qdb-table-group[aria-label="${tag}"]`);
  const tagTitle = (tag: string, id = multiRowId) =>
    tagTable(tag).locator(`tr[data-row-id="${id}"] td[data-property-id="title"]`);
  const sharedTitleA = tagTitle(groupTags.a);
  const sharedTitleB = tagTitle(groupTags.b);
  await sharedTitleA.waitFor();
  await sharedTitleB.waitFor();
  assert.equal(await groupPage.locator(`.qdb-table tr[data-row-id="${multiRowId}"]`).count(), 2);
  const focusedGridCell = groupPage.locator('[role="gridcell"]:focus');
  await sharedTitleA.focus();
  await sharedTitleA.and(focusedGridCell).waitFor();
  await groupPage.keyboard.press('ArrowDown');
  await tagTitle(groupTags.a, 'multi-a-only').and(focusedGridCell).waitFor();
  await groupPage.keyboard.press('ArrowDown');
  await sharedTitleB.and(focusedGridCell).waitFor();
  assert.equal(await sharedTitleA.getAttribute('aria-selected'), 'false');
  assert.equal(await sharedTitleB.getAttribute('aria-selected'), 'true');
  await groupPage.keyboard.press('F2');
  const sharedTitleEditor = sharedTitleB.getByRole('textbox');
  const editedMultiTitle = '분류를 공유하는 문서';
  await sharedTitleEditor.fill(editedMultiTitle);
  assert.equal(await sharedTitleA.getByRole('textbox').count(), 0);
  const sharedTitleMutation = await groupAction('row.update', () => sharedTitleEditor.press('Tab'));
  const sharedTitleChange = { type: 'row.update', id: multiRowId, cells: { title: editedMultiTitle } };
  assert.deepEqual(trackedRowUpdate(sharedTitleMutation.action), sharedTitleChange);
  await sharedTitleA.getByText(editedMultiTitle, { exact: true }).waitFor();
  await sharedTitleB.getByText(editedMultiTitle, { exact: true }).waitFor();
  const tagTableToggleA = tagTable(groupTags.a).locator('.qdb-group-row button');
  await tagTableToggleA.click();
  await sharedTitleA.waitFor({ state: 'hidden' });
  await sharedTitleB.getByText(editedMultiTitle, { exact: true }).waitFor();
  await tagTableToggleA.click();
  await sharedTitleA.getByText(editedMultiTitle, { exact: true }).waitFor();
  await groupPage.reload();
  await sharedTitleA.getByText(editedMultiTitle, { exact: true }).waitFor();
  await sharedTitleB.getByText(editedMultiTitle, { exact: true }).waitFor();
  assert.deepEqual(multiRowEdits.map(trackedRowUpdate), [sharedTitleChange]);
  await screenshot('table-multi-value-groups', groupPage);

  stage = 'gallery and list show individual tag memberships';
  await configureTagGroups(names.gallery);
  const sharedTagCard = (tag: string) => cardGroup(tag).locator(`.qdb-card[data-row-id="${multiRowId}"]`);
  await sharedTagCard(groupTags.a).waitFor();
  await sharedTagCard(groupTags.b).waitFor();
  assert.equal(await sharedTagCard(groupTags.c).count(), 0);
  const galleryTagCreation = await groupAction('row.add', () =>
    cardGroup(groupTags.b).locator('.qdb-card-group-add').click(),
  );
  assert.equal(galleryTagCreation.action.type, 'row.add');
  assert.deepEqual(galleryTagCreation.action.row.cells.multiGroupingTag, ['tag-b']);
  const galleryTagRowId = galleryTagCreation.action.row.id;
  assert.deepEqual(
    galleryTagCreation.data.rows.find(({ id }) => id === galleryTagRowId)?.cells.multiGroupingTag,
    ['tag-b'],
  );
  await groupRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await groupRowDetail.waitFor({ state: 'hidden' });
  await cardGroup(groupTags.b).locator(`[data-row-id="${galleryTagRowId}"]`).waitFor();
  assert.equal(await cardGroup(groupTags.a).locator(`[data-row-id="${galleryTagRowId}"]`).count(), 0);
  trackedMultiRows.add(galleryTagRowId);
  const galleryTagMutation = await groupAction('row.update', () => cardGroup(groupTags.b)
    .locator(`.qdb-card[draggable="true"][data-row-id="${galleryTagRowId}"]`)
    .dragTo(cardGroup(groupTags.c), { targetPosition: { x: 18, y: 13 } }));
  const galleryTagChange = {
    type: 'row.update', id: galleryTagRowId, cells: { multiGroupingTag: ['tag-c'] },
  };
  assert.deepEqual(trackedRowUpdate(galleryTagMutation.action), galleryTagChange);
  assert.deepEqual(
    galleryTagMutation.data.rows.find(({ id }) => id === multiRowId)?.cells.multiGroupingTag,
    ['tag-a', 'tag-b'],
  );
  await cardGroup(groupTags.c).locator(`[data-row-id="${galleryTagRowId}"]`).waitFor();
  assert.equal(await cardGroup(groupTags.b).locator(`[data-row-id="${galleryTagRowId}"]`).count(), 0);
  await screenshot('gallery-multi-value-groups', groupPage);

  await configureTagGroups(names.list);
  const sharedTagListRow = (tag: string) =>
    cardGroup(tag).locator(`.qdb-list-row[data-row-id="${multiRowId}"]`);
  await sharedTagListRow(groupTags.a).waitFor();
  await sharedTagListRow(groupTags.b).waitFor();
  assert.equal(await sharedTagListRow(groupTags.c).count(), 0);
  await screenshot('list-multi-value-groups', groupPage);

  stage = 'timeline tag placements align and drag updates one membership';
  await configureTagGroups(names.timeline);
  const timelineTagRowToggle = groupedTimeline.getByRole('button', {
    name: t('dbx.timeline.rows'), exact: true,
  });
  await timelineTagRowToggle.waitFor();
  if (!(await groupedTimelineTable.isVisible())) await timelineTagRowToggle.click();
  await groupedTimelineTable.waitFor();
  const tagTimeHeader = (tag: string) => timelineTableHeaders.filter({ hasText: tag });
  const timelineTagKeys = new Map<string, string>();
  for (const tag of [groupTags.a, groupTags.b, groupTags.c]) {
    const key = await tagTimeHeader(tag).getAttribute('data-group-key');
    assert.ok(key);
    timelineTagKeys.set(tag, key);
  }
  const tagTimePlacement = (tag: string) =>
    `[data-row-id="${multiRowId}"][data-group-key=${JSON.stringify(timelineTagKeys.get(tag))}]`;
  const tagTimeTableRow = (tag: string) => groupedTimelineTable.locator(
    `.qdb-timeline-table-row${tagTimePlacement(tag)}`,
  );
  const tagTimeTrackRow = (tag: string) => groupedTimelineChart.locator(
    `.qdb-timeline-row${tagTimePlacement(tag)}`,
  );
  const timelineTagPlacementIds = new Set<string>();
  for (const tag of [groupTags.a, groupTags.b]) {
    const tableRow = tagTimeTableRow(tag);
    const trackRow = tagTimeTrackRow(tag);
    const dateBar = trackRow.locator('.qdb-timeline-bar');
    await dateBar.waitFor();
    const placement = await tableRow.getAttribute('data-placement-id');
    assert.ok(placement);
    assert.equal(await trackRow.getAttribute('data-placement-id'), placement);
    timelineTagPlacementIds.add(placement);
    assert.equal(await dateBar.getAttribute('data-start'), today);
    const tableBox = await tableRow.boundingBox();
    const trackBox = await trackRow.boundingBox();
    assert.ok(tableBox && trackBox);
    assert.ok(Math.abs(tableBox.y - trackBox.y) < 1, `Timeline tag placement ${tag} misaligned`);
  }
  assert.equal(timelineTagPlacementIds.size, 2);
  const timelineTagToggleA = tagTimeHeader(groupTags.a).locator('.qdb-timeline-group-toggle');
  await timelineTagToggleA.click();
  await tagTimeTrackRow(groupTags.a).waitFor({ state: 'hidden' });
  await tagTimeTrackRow(groupTags.b).locator('.qdb-timeline-bar').waitFor();
  await timelineTagToggleA.click();
  await tagTimeTrackRow(groupTags.a).locator('.qdb-timeline-bar').waitFor();
  await screenshot('timeline-multi-value-groups', groupPage);

  const timelineTagMutation = await groupAction('row.update', () =>
    tagTimeTableRow(groupTags.a)
      .locator('.qdb-timeline-grip[draggable="true"]')
      .dragTo(tagTimeHeader(groupTags.c)),
  );
  const timelineTagChange = {
    type: 'row.update', id: multiRowId, cells: { multiGroupingTag: ['tag-b', 'tag-c'] },
  };
  assert.deepEqual(trackedRowUpdate(timelineTagMutation.action), timelineTagChange);
  const movedTagCells = timelineTagMutation.data.rows.find(({ id }) => id === multiRowId)?.cells;
  assert.equal(movedTagCells?.groupDue, today);
  assert.deepEqual(movedTagCells?.multiGroupingTag, ['tag-b', 'tag-c']);
  await groupPage.reload();
  assert.equal(await tagTimeTableRow(groupTags.b).getAttribute('data-row-id'), multiRowId);
  assert.equal(await tagTimeTableRow(groupTags.c).getAttribute('data-row-id'), multiRowId);
  assert.equal(await tagTimeTrackRow(groupTags.b).locator('.qdb-timeline-bar').getAttribute('data-start'), today);
  assert.equal(await tagTimeTrackRow(groupTags.c).locator('.qdb-timeline-bar').getAttribute('data-start'), today);
  assert.equal(await tagTimeTableRow(groupTags.a).count(), 0);
  assert.equal(await tagTimeTrackRow(groupTags.a).count(), 0);
  groupPage.off('request', recordMultiRowEdit);
  assert.deepEqual(multiRowEdits.map(trackedRowUpdate), [sharedTitleChange, galleryTagChange, timelineTagChange]);
  await groupPage.close();
  console.log('Verified: individual tag placements, shared table edits, prefilled cards, and isolated timeline membership moves');

  stage = 'default status follows changes for existing unset and newly created rows';
  const defaultStatusSource = await create('기본 상태 검증');
  const defaultStatusEndpoint = `/api/database/${defaultStatusSource.id}`;
  const defaultStatusGet = () => request<DbData>(owner, defaultStatusEndpoint);
  for (const entry of [row('implicit-status', '상태 미지정'), row('explicit-status', '상태 직접 지정')])
    await mutate({ type: 'row.add', row: entry }, defaultStatusSource.id);
  const defaultStatusPage = await owner.newPage();
  defaultStatusPage.setDefaultTimeout(15000);
  defaultStatusPage.on('pageerror', (error) => errors.push(error.message));
  await defaultStatusPage.goto(`${origin}/${defaultStatusSource.id}`);
  await defaultStatusPage.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  const defaultStatusTypePicker = defaultStatusPage.locator('.qdb-property-type-picker:popover-open');
  const statusName = t('dbx.property.type.status');
  await defaultStatusTypePicker.locator('[data-property-type="status"]').click();
  await defaultStatusTypePicker.waitFor({ state: 'hidden' });
  const defaultStatusProperty = (await defaultStatusGet()).schema.properties.find(({ type }) => type === 'status')!;
  const [initialStatus, activeStatus, doneStatus] = defaultStatusProperty.options!;
  assert.equal(defaultStatusProperty.statusDefaultOptionId, initialStatus.id);
  const defaultStatusCell = (id: string) => defaultStatusPage.locator(
    `tr[data-row-id="${id}"] [data-property-id="${defaultStatusProperty.id}"]`,
  );
  await defaultStatusCell('implicit-status').getByText(initialStatus.name, { exact: true }).waitFor();
  await defaultStatusCell('explicit-status').locator('.qdb-cell-trigger').click();
  const defaultStatusChoices = defaultStatusPage.getByRole('dialog', { name: statusName, exact: true });
  await defaultStatusChoices.getByRole('option', { name: activeStatus.name, exact: true }).click();
  await defaultStatusChoices.waitFor({ state: 'hidden' });
  await mutate({ type: 'property.add', property: {
    id: 'status-copy', name: '기본 상태 수식', type: 'formula', formula: `prop("${statusName}")`,
  } }, defaultStatusSource.id);
  await defaultStatusPage.reload();

  const defaultStatusEditor = defaultStatusPage.locator('dialog.qdb-property-dialog');
  const defaultReview = defaultStatusEditor.getByRole('group', {
    name: t('dbx.property.status.confirmDefault'), exact: true,
  });
  const saveStatusDefault = async (choice: string, verifyCancel = false) => {
    await openColumnPropertyEditor(defaultStatusPage, statusName);
    await defaultStatusEditor.getByRole('combobox', { name: t('dbx.property.status.default'), exact: true }).selectOption(choice);
    const save = defaultStatusEditor.getByRole('button', { name: t('dbx.property.save'), exact: true });
    await save.click();
    await defaultReview.waitFor();
    if (verifyCancel) {
      await defaultReview.getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
      await defaultReview.waitFor({ state: 'hidden' });
      assert.equal((await defaultStatusGet()).schema.properties.find(({ id }) =>
        id === defaultStatusProperty.id)?.statusDefaultOptionId, initialStatus.id);
      await save.click();
    }
    await groupAction('property.update', () => defaultReview.getByRole('button', {
      name: t('dbx.property.status.applyDefault'), exact: true,
    }).click(), defaultStatusPage, defaultStatusEndpoint);
    await defaultStatusEditor.waitFor({ state: 'hidden' });
  };
  await saveStatusDefault(doneStatus.id, true);
  await defaultStatusCell('implicit-status').getByText(doneStatus.name, { exact: true }).waitFor();
  await defaultStatusCell('explicit-status').getByText(activeStatus.name, { exact: true }).waitFor();
  const addedWithDefault = await groupAction('row.add', () => defaultStatusPage.locator('.qdb-add-row').click(),
    defaultStatusPage, defaultStatusEndpoint);
  assert.equal(addedWithDefault.action.type, 'row.add');
  const newDefaultRowId = addedWithDefault.action.row.id;
  await defaultStatusCell(newDefaultRowId).getByText(doneStatus.name, { exact: true }).waitFor();
  const defaultSnapshot = await defaultStatusGet();
  assert.equal(defaultSnapshot.computed?.['implicit-status']?.['status-copy'], doneStatus.name);
  assert.equal(defaultSnapshot.computed?.['explicit-status']?.['status-copy'], activeStatus.name);
  assert.ok(defaultSnapshot.rows.find(({ id }) => id === newDefaultRowId)?.cells[defaultStatusProperty.id] == null);
  await defaultStatusPage.reload();
  await defaultStatusCell(newDefaultRowId).getByText(doneStatus.name, { exact: true }).waitFor();

  const defaultStatusView = defaultSnapshot.views[0];
  await mutate({ type: 'view.update', id: defaultStatusView.id, patch: { filters: [{
    id: 'filter-effective-status', propertyId: defaultStatusProperty.id, operator: 'equals',
    statusTargets: [{ type: 'option', value: doneStatus.id }],
  }] } }, defaultStatusSource.id);
  await defaultStatusPage.reload();
  await defaultStatusCell('implicit-status').getByText(doneStatus.name, { exact: true }).waitFor();
  await defaultStatusCell(newDefaultRowId).getByText(doneStatus.name, { exact: true }).waitFor();
  assert.equal(await defaultStatusCell('explicit-status').count(), 0);
  await mutate({ type: 'view.update', id: defaultStatusView.id, patch: { filters: [] } }, defaultStatusSource.id);
  await defaultStatusPage.reload();

  await defaultStatusCell(newDefaultRowId).locator('.qdb-cell-trigger').click();
  await defaultStatusChoices.getByRole('option', { name: activeStatus.name, exact: true }).click();
  await defaultStatusChoices.waitFor({ state: 'hidden' });
  await defaultStatusCell(newDefaultRowId).locator('.qdb-cell-trigger').click();
  await defaultStatusChoices.getByRole('button', { name: t('dbx.cell.resetStatusToDefault'), exact: true }).click();
  await defaultStatusChoices.waitFor({ state: 'hidden' });
  await defaultStatusCell(newDefaultRowId).getByText(doneStatus.name, { exact: true }).waitFor();
  await saveStatusDefault('');
  await defaultStatusCell('implicit-status').locator('.qdb-cell-empty').waitFor();
  await defaultStatusCell(newDefaultRowId).locator('.qdb-cell-empty').waitFor();
  await defaultStatusCell('explicit-status').getByText(activeStatus.name, { exact: true }).waitFor();

  await saveStatusDefault(doneStatus.id);
  await openColumnPropertyEditor(defaultStatusPage, statusName);
  const statusOptionRow = (id: string) => defaultStatusEditor.locator(`[data-option-id="${id}"]`);
  const removeStatusOption = (option: typeof doneStatus) => statusOptionRow(option.id).getByRole('button', {
    name: t('dbx.property.status.removeNamedOption', { name: option.name }), exact: true,
  });
  const storedOptions = async () => (await defaultStatusGet()).schema.properties.find(({ id }) =>
    id === defaultStatusProperty.id)?.options?.map(({ id }) => id);
  await removeStatusOption(doneStatus).click();
  const protectedStatus = defaultStatusEditor.getByRole('alert');
  assert.equal(await protectedStatus.textContent(), t('dbx.property.status.defaultProtected'));
  await defaultStatusEditor.getByRole('button', { name: t('dbx.property.status.dismissProtected'), exact: true }).click();
  await removeStatusOption(doneStatus).and(defaultStatusPage.locator(':focus')).waitFor();
  const optionIdsBeforeRemoval = [initialStatus.id, activeStatus.id, doneStatus.id];
  assert.deepEqual(await storedOptions(), optionIdsBeforeRemoval);

  const removeReview = defaultStatusEditor.getByRole('group', {
    name: t('dbx.property.status.confirmRemove'), exact: true,
  });
  await removeStatusOption(activeStatus).click();
  assert.equal(await removeReview.getByRole('status').textContent(),
    t('dbx.property.status.removeOption', { name: activeStatus.name }));
  await defaultStatusPage.keyboard.press('Escape');
  await removeStatusOption(activeStatus).and(defaultStatusPage.locator(':focus')).waitFor();
  assert.deepEqual(await storedOptions(), optionIdsBeforeRemoval);
  await removeStatusOption(activeStatus).click();
  await removeReview.getByRole('button', { name: t('dbx.property.deleteConfirm'), exact: true }).click();
  await statusOptionRow(activeStatus.id).waitFor({ state: 'detached' });
  assert.deepEqual(await storedOptions(), optionIdsBeforeRemoval);
  await groupAction('property.update', () => defaultStatusEditor.getByRole('button', {
    name: t('dbx.property.save'), exact: true,
  }).click(), defaultStatusPage, defaultStatusEndpoint);
  await defaultStatusEditor.waitFor({ state: 'hidden' });
  await defaultStatusPage.reload();
  await defaultStatusCell('explicit-status').getByText(doneStatus.name, { exact: true }).waitFor();
  assert.deepEqual(await storedOptions(), [initialStatus.id, doneStatus.id]);
  assert.equal((await defaultStatusGet()).computed?.['explicit-status']?.['status-copy'], doneStatus.name);
  await saveStatusDefault(initialStatus.id);
  await defaultStatusCell('explicit-status').getByText(initialStatus.name, { exact: true }).waitFor();
  console.log('Verified: defaults follow schema changes, deleting the default is blocked, and removed statuses fall back to the default');

  stage = 'status cell search offers the property editor instead of implicitly creating a status';
  const statusEditAction = defaultStatusChoices.getByRole('option', { name: t('dbx.property.edit'), exact: true });
  const statusSearchField = defaultStatusChoices.getByRole('combobox');
  const customStatusName = '승인 대기 중';
  const originalStatusRows = (await defaultStatusGet()).rows;
  await defaultStatusCell('explicit-status').locator('.qdb-cell-trigger').click();
  await statusSearchField.fill(customStatusName);
  assert.deepEqual(await defaultStatusChoices.getByRole('option').allTextContents(), [t('dbx.property.edit')]);
  assert.equal(await defaultStatusChoices.locator('.qdb-cell-current-status').textContent(), initialStatus.name);
  assert.deepEqual(await storedOptions(), [initialStatus.id, doneStatus.id]);
  await screenshot('status-unmatched-search', defaultStatusPage);
  await statusSearchField.press('Enter');
  await defaultStatusChoices.waitFor({ state: 'hidden' });
  await defaultStatusEditor.waitFor();

  const inProgressStatusOptions = defaultStatusEditor.locator('[data-status-category="inProgress"]');
  await inProgressStatusOptions.locator('[data-add-status-option="inProgress"]').click();
  await inProgressStatusOptions.getByRole('textbox').fill(customStatusName);
  const savedCustomStatus = await groupAction('property.update', () => defaultStatusEditor.getByRole('button', {
    name: t('dbx.property.save'), exact: true,
  }).click(), defaultStatusPage, defaultStatusEndpoint);
  assert.deepEqual(savedCustomStatus.data.rows, originalStatusRows);
  const configuredStatus = savedCustomStatus.data.schema.properties.find(({ id }) => id === defaultStatusProperty.id)
    ?.options?.find(({ name }) => name === customStatusName);
  assert.ok(configuredStatus);
  assert.equal(configuredStatus.statusCategory, 'inProgress');
  await defaultStatusEditor.waitFor({ state: 'hidden' });
  await defaultStatusCell('explicit-status').and(defaultStatusPage.locator(':focus')).waitFor();
  await defaultStatusCell('explicit-status').locator('.qdb-cell-trigger').click();
  await statusSearchField.fill('승인');
  assert.deepEqual(await defaultStatusChoices.getByRole('option').allTextContents(), [customStatusName, t('dbx.property.edit')]);
  await defaultStatusChoices.getByRole('option', { name: customStatusName, exact: true }).click();
  await defaultStatusCell('explicit-status').getByText(customStatusName, { exact: true }).waitFor();

  const statusRowDetails = defaultStatusPage.locator('.qdb-row-detail');
  const rowStatusField = defaultStatusPage.locator(`.qdb-row-property[data-property-id="${defaultStatusProperty.id}"] .qdb-cell-trigger`);
  await defaultStatusPage.locator('tr[data-row-id="explicit-status"] .qdb-open-row').click();
  await statusRowDetails.waitFor();
  await rowStatusField.click();
  await statusEditAction.click();
  await defaultStatusEditor.waitFor();
  await defaultStatusPage.keyboard.press('Escape');
  await defaultStatusEditor.waitFor({ state: 'hidden' });
  await rowStatusField.and(defaultStatusPage.locator(':focus')).waitFor();
  await statusRowDetails.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await statusRowDetails.waitFor({ state: 'hidden' });
  await rowStatusField.click();
  await statusEditAction.click();
  await defaultStatusEditor.waitFor();
  await inProgressStatusOptions.getByRole('textbox').fill('승인 검토 중');
  await groupAction('property.update', () => defaultStatusEditor.getByRole('button', {
    name: t('dbx.property.save'), exact: true,
  }).click(), defaultStatusPage, defaultStatusEndpoint);
  await defaultStatusEditor.waitFor({ state: 'hidden' });
  await rowStatusField.getByText('승인 검토 중', { exact: true }).waitFor();
  assert.equal((await defaultStatusGet()).computed?.['explicit-status']?.['status-copy'], '승인 검토 중');
  assert.equal((await defaultStatusGet()).rows.find(({ id }) => id === 'explicit-status')?.cells[defaultStatusProperty.id],
    configuredStatus.id);

  stage = 'status, select, and tag formulas evaluate using the visible names';
  for (const property of [
    { id: 'choice-priority', name: '검증 우선순위', type: 'select', options: [{ id: 'critical', name: '긴급', color: 'red' }] },
    { id: 'choice-tags', name: '검증 태그', type: 'multi_select', options: [{ id: 'review', name: '검토', color: 'blue' }] },
    { id: 'choice-comparison', name: '옵션 비교 수식', type: 'formula',
      formula: `if(prop("${statusName}") == "승인 검토 중" and prop("검증 우선순위") == "긴급" and prop("검증 태그").includes("검토"), "일치", "불일치")` },
  ] satisfies DbProperty[]) await mutate({ type: 'property.add', property }, defaultStatusSource.id);
  await mutate({ type: 'row.update', id: 'explicit-status', cells: {
    'choice-priority': 'critical', 'choice-tags': ['review'],
  } }, defaultStatusSource.id);
  await defaultStatusPage.goto(`${origin}/${defaultStatusSource.id}`);
  const formulaCell = (rowId: string, propertyId = 'choice-comparison') =>
    defaultStatusPage.locator(`tr[data-row-id="${rowId}"] [data-property-id="${propertyId}"]`);
  await formulaCell('explicit-status').getByText('일치', { exact: true }).waitFor();
  await formulaCell('implicit-status').getByText('불일치', { exact: true }).waitFor();
  await formulaCell('explicit-status', 'status-copy').getByText('승인 검토 중', { exact: true }).waitFor();
  console.log('Verified: formulas compare choice names, display renamed statuses, and keep stored choice IDs');

  await mutate({ type: 'database.lock', scope: 'everyone', locked: true }, defaultStatusSource.id);
  await defaultStatusPage.goto(`${origin}/${defaultStatusSource.id}`);
  await defaultStatusCell('explicit-status').locator('.qdb-cell-trigger').click();
  await statusSearchField.fill('등록되지 않은 상태');
  assert.equal(await defaultStatusChoices.getByRole('option').count(), 0);
  await defaultStatusPage.close();
  console.log('Verified: status search opens explicit editing from table cells, peeks and full pages; locked settings stay unavailable');

  stage = 'status categories in the property and cell editors';
  const statusSource = await create('상태 범주 검증');
  const statusEndpoint = `/api/database/${statusSource.id}`;
  const statusGet = () => request<DbData>(owner, statusEndpoint);
  const workflowStatus: DbProperty = {
    id: 'workflowStatus',
    name: '작업 단계',
    type: 'status',
    options: [
      { id: 'wf-queue', name: '기획 대기', color: 'gray', statusCategory: 'todo' },
      { id: 'wf-backlog', name: '장기 보류', color: 'gray', statusCategory: 'todo' },
      { id: 'wf-develop', name: '개발 진행', color: 'blue', statusCategory: 'inProgress' },
      { id: 'wf-finish', name: '작업 종료', color: 'green', statusCategory: 'complete' },
    ],
  };
  await mutate({ type: 'property.add', property: workflowStatus }, statusSource.id);
  for (const entry of [
    row('wf-move-row', '개발팀에 넘길 작업', { workflowStatus: 'wf-queue' }),
    row('wf-develop-row', '개발이 시작된 작업', { workflowStatus: 'wf-develop' }),
    row('wf-review-row', '검토에 보낼 작업', { workflowStatus: 'wf-develop' }),
    row('wf-finish-row', '완료한 작업', { workflowStatus: 'wf-finish' }),
  ]) {
    await mutate({ type: 'row.add', row: entry }, statusSource.id);
  }
  const statusPage = await owner.newPage();
  statusPage.setDefaultTimeout(15000);
  statusPage.on('pageerror', (error) => errors.push(error.message));
  await statusPage.goto(`${origin}/${statusSource.id}`);
  const statusAction = (type: DbMutation['type'], change: () => Promise<void>) =>
    groupAction(type, change, statusPage, statusEndpoint);
  const statusPropertyDialog = statusPage.locator('dialog.qdb-property-dialog');
  const openStatusProperty = () => openColumnPropertyEditor(statusPage, workflowStatus.name);
  const saveStatusProperty = async () => {
    const saved = await statusAction('property.update', () =>
      statusPropertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click(),
    );
    await statusPropertyDialog.waitFor({ state: 'hidden' });
    return saved.data.schema.properties.find(({ id }) => id === workflowStatus.id)?.options ?? [];
  };
  const progressOptions = statusPropertyDialog.locator(
    '.qdb-property-status-category[data-status-category="inProgress"]',
  );
  const pendingStatusName = '검토 예정';
  const reviewStatusName = '외부 검토 중';
  await openStatusProperty();
  await progressOptions.locator('button[data-add-status-option="inProgress"]').click();
  await progressOptions.locator('.qdb-property-option-row').last().getByRole('textbox').fill(pendingStatusName);
  const addedStatusOptions = await saveStatusProperty();
  const reviewStatus = addedStatusOptions.find(({ name }) => name === pendingStatusName);
  assert.ok(reviewStatus);
  assert.equal(reviewStatus.statusCategory, 'inProgress');
  await openStatusProperty();
  const reviewStatusOption = progressOptions.locator(`[data-option-id="${reviewStatus.id}"]`);
  await reviewStatusOption.getByRole('textbox').fill(reviewStatusName);
  await reviewStatusOption.locator('[data-status-option-move="up"]').click();
  await screenshot('property-status-categories', statusPage);
  const savedStatusOptions = await saveStatusProperty();
  assert.deepEqual(
    savedStatusOptions.filter(({ statusCategory }) => statusCategory === 'inProgress')
      .map(({ id, name }) => [id, name]),
    [[reviewStatus.id, reviewStatusName], ['wf-develop', '개발 진행']],
  );
  const legacyStatusOptions = (await get()).schema.properties.find(({ id }) => id === 'status')?.options;
  assert.deepEqual(legacyStatusOptions?.map(({ id, statusCategory }) => [id, statusCategory]), [
    ['todo', 'todo'], ['doing', 'inProgress'], ['done', 'complete'],
  ]);

  const statusReviewCell = statusPage.locator('tr[data-row-id="wf-review-row"] [data-property-id="workflowStatus"]');
  await statusReviewCell.locator('.qdb-cell-trigger').click();
  const statusPicker = statusPage.getByRole('dialog', { name: workflowStatus.name, exact: true });
  const statusPickerGroups = statusPicker.locator('.qdb-cell-status-options[data-status-category]');
  const statusCategories = ['todo', 'inProgress', 'complete'] as const;
  const categoryLabels = statusCategories.map((category) => t(`dbx.statusCategory.${category}`));
  await statusPickerGroups.first().waitFor();
  assert.deepEqual(
    await statusPickerGroups.evaluateAll((groups) => groups.map((group) => group.getAttribute('aria-label'))),
    categoryLabels,
  );
  const pickerProgressGroup = statusPicker.getByRole('group', { name: categoryLabels[1], exact: true });
  assert.deepEqual(await pickerProgressGroup.getByRole('option').allTextContents(), [
    reviewStatusName, '개발 진행',
  ]);
  await screenshot('status-picker-categories', statusPage);
  const statusSearch = statusPicker.getByRole('combobox');
  const selectedStatus = pickerProgressGroup.getByRole('option', { name: '개발 진행', exact: true });
  const optionColors = statusPicker.getByRole('group', { name: t('dbx.cell.optionColors'), exact: true });
  const color = (name: string) => optionColors.getByRole('button', { name: t(`dbx.property.color.${name}`), exact: true });
  await statusPage.evaluate(() => localStorage.setItem('theme', 'dark'));
  await statusPage.reload();
  await statusPage.locator('.qdb-page[data-theme="dark"]').waitFor();
  await statusReviewCell.locator('.qdb-cell-trigger').click();
  await statusSearch.fill('개발');
  assert.equal(await selectedStatus.getAttribute('aria-selected'), 'true');
  await selectedStatus.click();
  await color('blue').and(statusPage.locator(':focus')).waitFor();
  assert.equal(await color('blue').getAttribute('aria-pressed'), 'true');
  await statusPage.keyboard.press('Escape');
  await statusSearch.and(statusPage.locator(':focus')).waitFor();
  assert.equal(await statusSearch.inputValue(), '개발');
  await statusSearch.press('Enter');
  await color('blue').and(statusPage.locator(':focus')).waitFor();
  await statusPage.keyboard.press('ArrowDown');
  await color('purple').and(statusPage.locator(':focus')).waitFor();
  const [pickerBounds, lastColorBounds] = await Promise.all([statusPicker.boundingBox(), color('red').boundingBox()]);
  assert.ok(pickerBounds && lastColorBounds && lastColorBounds.y + lastColorBounds.height <= pickerBounds.y + pickerBounds.height);
  await screenshot('status-picker-option-colors', statusPage);
  const beforeColor = await statusGet();
  const recolored = await statusAction('property.option.color', () => statusPage.keyboard.press('Enter'));
  assert.deepEqual(recolored.action, {
    type: 'property.option.color', id: workflowStatus.id, optionId: 'wf-develop', color: 'purple',
  });
  assert.deepEqual(recolored.data.rows, beforeColor.rows);
  assert.deepEqual(
    recolored.data.schema.properties.find(({ id }) => id === workflowStatus.id)?.options,
    savedStatusOptions.map((option) => option.id === 'wf-develop' ? { ...option, color: 'purple' } : option),
  );
  await optionColors.waitFor({ state: 'hidden' });
  await statusSearch.and(statusPage.locator(':focus')).waitFor();
  await selectedStatus.locator('.qdb-color-purple').waitFor();
  await statusPage.reload();
  await statusPage.locator('[data-property-id="workflowStatus"] .qdb-color-purple').first().waitFor();
  assert.equal(await statusPage.locator('[data-property-id="workflowStatus"] .qdb-color-purple').count(), 2);
  await statusReviewCell.locator('.qdb-cell-trigger').click();
  const pickedStatus = await statusAction('row.update', () =>
    pickerProgressGroup.getByRole('option', { name: reviewStatusName, exact: true }).click(),
  );
  assert.deepEqual(trackedRowUpdate(pickedStatus.action), {
    type: 'row.update', id: 'wf-review-row', cells: { workflowStatus: reviewStatus.id },
  });
  await statusPicker.waitFor({ state: 'hidden' });
  await statusPage.evaluate(() => localStorage.setItem('theme', 'light'));
  await statusPage.reload();
  await statusReviewCell.getByText(reviewStatusName, { exact: true }).waitFor();
  console.log('Verified: selecting an existing status again opens its color choices, preserves rows and categories, and saves for every matching cell');

  stage = 'board category and exact status groups';
  const [statusTableView] = (await statusGet()).views;
  const statusBoardId = 'status-category-board';
  await mutate({
    type: 'view.add',
    view: {
      ...statusTableView, id: statusBoardId, name: '상태 범주 보드', type: 'board', groupBy: workflowStatus.id,
    },
  }, statusSource.id);
  await statusPage.goto(`${origin}/${statusSource.id}?view=${statusBoardId}`);
  const statusViewSettings = statusPage.locator('dialog.qdb-settings');
  const statusGroupMode = statusViewSettings.locator('[data-group-axis="group"] [data-group-field="mode"]');
  const saveBoardStatusMode = async (mode: 'statusCategory' | 'exact') => {
    await statusPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await statusViewSettings.getByRole('button', { name: t('dbx.group.settings'), exact: true }).click();
    await statusGroupMode.selectOption(mode);
    await statusViewSettings.getByLabel(t('dbx.group.hideEmpty'), { exact: true }).check();
    await statusViewSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await statusViewSettings.waitFor({ state: 'hidden' });
    await statusPage.reload();
  };
  const workflowColumns = statusPage.locator('.qdb-board-column');
  const workflowColumn = (name: string) => statusPage.locator(`.qdb-board-column[aria-label="${name}"]`);
  const workflowCard = (column: string, id: string) =>
    workflowColumn(column).locator(`.qdb-card[data-row-id="${id}"]`);
  const workflowColumnLabels = () => workflowColumns.evaluateAll(
    (columns) => columns.map((column) => column.getAttribute('aria-label')),
  );
  await saveBoardStatusMode('statusCategory');
  await workflowCard(categoryLabels[1], 'wf-review-row').waitFor();
  await workflowCard(categoryLabels[1], 'wf-develop-row').waitFor();
  assert.deepEqual(await workflowColumnLabels(), categoryLabels);
  assert.deepEqual(
    await workflowColumns.evaluateAll((columns) => columns.map((column) => column.getAttribute('data-group-key'))),
    statusCategories.map((category) => `statusCategory:${category}`),
  );
  assert.equal((await statusGet()).views.find(({ id }) => id === statusBoardId)?.groupSettings?.mode, 'statusCategory');
  await screenshot('board-status-categories', statusPage);
  const workflowDropRequests: DbMutation[] = [];
  const recordWorkflowDrop = (request: BrowserRequest) => {
    if (request.url() === `${origin}${statusEndpoint}/mutate` && request.method() === 'POST')
      workflowDropRequests.push(request.postDataJSON() as DbMutation);
  };
  statusPage.on('request', recordWorkflowDrop);
  const workflowDestination = workflowColumn(categoryLabels[1]);
  const workflowTarget = workflowCard(categoryLabels[1], 'wf-review-row');
  const destinationBounds = await workflowDestination.boundingBox();
  const targetBounds = await workflowTarget.boundingBox();
  assert.ok(destinationBounds && targetBounds);
  const movedWorkflowCard = await statusAction('view.row.boardMove', () =>
    workflowCard(categoryLabels[0], 'wf-move-row').dragTo(workflowDestination, {
      targetPosition: { x: 50, y: targetBounds.y - destinationBounds.y - 4 },
    }),
  );
  assert.equal(movedWorkflowCard.action.type, 'view.row.boardMove');
  const { expectedRevision: statusBoardRevision, historyId: statusBoardHistory, ...workflowDrop } = movedWorkflowCard.action;
  assert.equal(typeof statusBoardRevision, 'number');
  assert.equal(typeof statusBoardHistory, 'string');
  assert.deepEqual(workflowDrop, { type: 'view.row.boardMove', id: statusBoardId,
    rowId: 'wf-move-row', beforeId: 'wf-review-row', cells: { workflowStatus: reviewStatus.id } });
  assert.equal(
    movedWorkflowCard.data.rows.find(({ id }) => id === 'wf-move-row')?.cells.workflowStatus,
    reviewStatus.id,
  );
  await workflowCard(categoryLabels[1], 'wf-move-row').waitFor();
  statusPage.off('request', recordWorkflowDrop);
  assert.deepEqual(workflowDropRequests, [movedWorkflowCard.action]);

  await saveBoardStatusMode('exact');
  await workflowCard(reviewStatusName, 'wf-move-row').waitFor();
  await workflowCard('개발 진행', 'wf-develop-row').waitFor();
  await workflowCard(reviewStatusName, 'wf-review-row').waitFor();
  assert.deepEqual(await workflowColumnLabels(), [reviewStatusName, '개발 진행', '작업 종료']);
  assert.equal((await statusGet()).views.find(({ id }) => id === statusBoardId)?.groupSettings?.mode, 'exact');
  await screenshot('board-status-exact-groups', statusPage);

  stage = 'fast-add status property gets categorized defaults';
  await statusPage.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  const statusTitleName = (await statusGet()).schema.properties.find(({ type }) => type === 'title')!.name;
  const statusTitleMenu = await openColumnMenu(statusPage, statusTitleName);
  await statusTitleMenu.getByRole('button', {
    name: t('dbx.header.insertRight'), exact: true,
  }).click();
  const quickStatusPicker = statusPage.locator('.qdb-property-type-picker:popover-open');
  const quickStatus = await statusAction('property.add', () => quickStatusPicker.getByRole('button', {
    name: t('dbx.property.type.status'), exact: true,
  }).click());
  assert.equal(quickStatus.action.type, 'property.add');
  const quickStatusId = quickStatus.action.property.id;
  const quickStatusOptions = quickStatus.data.schema.properties.find(({ id }) => id === quickStatusId)?.options;
  assert.deepEqual(quickStatusOptions?.map(({ name, statusCategory }) => [name, statusCategory]), [
    [t('dbx.property.status.todo'), 'todo'],
    [t('dbx.property.status.doing'), 'inProgress'],
    [t('dbx.property.status.done'), 'complete'],
  ]);
  console.log('Verified: status category editing and ordering, picker grouping, category card moves, and exact grouping');

  stage = 'status filters match categories or exact options';
  await mutate({
    type: 'row.add', row: row('wf-pending-row', '기획을 기다리는 작업', { workflowStatus: 'wf-queue' }),
  }, statusSource.id);
  await mutate({
    type: 'row.add', row: row('wf-backlog-row', '다음 분기의 작업', { workflowStatus: 'wf-backlog' }),
  }, statusSource.id);
  await mutate({ type: 'row.add', row: row('wf-empty-row', '상태 미지정 작업') }, statusSource.id);
  await statusPage.reload();
  const openWorkflowFilters = async () => {
    await statusPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await statusViewSettings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  };
  const statusRule = statusViewSettings.locator('.qdb-filter-root > .qdb-filter-rule');
  const statusFilterOperator = statusRule.getByLabel(t('dbx.condition'), { exact: true });
  const statusFilterTrigger = statusRule.locator('[data-status-filter-trigger]');
  const statusFilterPopover = statusRule.locator('[data-status-filter-popover]');
  const statusTargetCheckbox = (key: string) =>
    statusFilterPopover.locator(`input[data-status-filter-target="${key}"]`);
  const updateWorkflowTargets = async (changes: Array<[key: string, selected: boolean]>) => {
    await statusFilterTrigger.click();
    await statusFilterPopover.waitFor();
    for (const [key, selected] of changes) await statusTargetCheckbox(key).setChecked(selected);
    await statusFilterTrigger.click();
    await statusFilterPopover.waitFor({ state: 'hidden' });
  };
  const saveWorkflowFilter = async (
    operator: DbFilter['operator'],
    statusTargets: NonNullable<DbFilter['statusTargets']>,
  ) => {
    const saved = await statusAction('view.update', () =>
      statusViewSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
    );
    await statusViewSettings.waitFor({ state: 'hidden' });
    const [filter] = saved.data.views.find(({ id }) => id === statusTableView.id)?.filters ?? [];
    assert.ok(filter && 'propertyId' in filter);
    assert.equal(filter.propertyId, workflowStatus.id);
    assert.equal(filter.operator, operator);
    assert.deepEqual(filter.statusTargets, statusTargets);
    assert.equal(filter.value, undefined);
    await statusPage.reload();
  };
  const matchingWorkflowRows = (current = statusPage) =>
    current.locator('.qdb-table tbody tr[data-row-id]');
  const assertWorkflowRows = async (ids: string[], current = statusPage) => {
    const rows = matchingWorkflowRows(current);
    await rows.first().waitFor();
    assert.deepEqual(await rows.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-row-id')).sort()), [...ids].sort());
  };
  const progressTarget = { type: 'category', value: 'inProgress' } as const;
  const reviewTarget = { type: 'option', value: reviewStatus.id } as const;
  const pendingTarget = { type: 'option', value: 'wf-queue' } as const;
  const progressFilterKey = 'category:inProgress';
  const reviewFilterKey = `option:${reviewStatus.id}`;
  const pendingFilterKey = 'option:wf-queue';
  await openWorkflowFilters();
  await statusViewSettings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await statusRule.getByLabel(t('dbx.filterProperty'), { exact: true }).selectOption(workflowStatus.id);
  await statusFilterOperator.selectOption('equals');
  await statusFilterTrigger.click();
  await statusFilterPopover.waitFor();
  await statusFilterPopover.getByText(t('dbx.filter.statusCategories'), { exact: true }).waitFor();
  await statusFilterPopover.getByText(t('dbx.filter.statusOptions'), { exact: true }).waitFor();
  await statusTargetCheckbox(progressFilterKey).check();
  await screenshot('status-category-filter-settings', statusPage);
  await statusFilterTrigger.click();
  await statusFilterPopover.waitFor({ state: 'hidden' });
  await statusFilterTrigger.getByText(categoryLabels[1], { exact: true }).waitFor();
  await saveWorkflowFilter('equals', [progressTarget]);
  const progressRows = ['wf-develop-row', 'wf-move-row', 'wf-review-row'];
  await assertWorkflowRows(progressRows);
  await screenshot('status-category-filter-results', statusPage);

  stage = 'published status category filter keeps its meaning';
  const statusPublication = await request<{ publication: { slug: string } }>(
    owner,
    `/api/hosting/pages/${statusSource.id}/publication`,
    'PUT',
    { title: '공개 상태 필터 검증', content: JSON.stringify(await statusGet()) },
  );
  const statusReader = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  const publishedStatusPage = await statusReader.newPage();
  publishedStatusPage.on('pageerror', (error) => errors.push(error.message));
  await publishedStatusPage.goto(
    `${origin}/s/${statusPublication.publication.slug}?view=${encodeURIComponent(statusTableView.id)}`,
  );
  await assertWorkflowRows(progressRows, publishedStatusPage);
  await statusReader.close();

  stage = 'exact and mixed status filters retain their typed targets';
  await openWorkflowFilters();
  await statusFilterTrigger.getByText(categoryLabels[1], { exact: true }).waitFor();
  await updateWorkflowTargets([[progressFilterKey, false], [reviewFilterKey, true]]);
  await statusFilterTrigger.getByText(reviewStatusName, { exact: true }).waitFor();
  await saveWorkflowFilter('equals', [reviewTarget]);
  await assertWorkflowRows(['wf-move-row', 'wf-review-row']);

  await openWorkflowFilters();
  await statusFilterTrigger.click();
  await statusFilterPopover.waitFor();
  const progressCheckbox = statusTargetCheckbox(progressFilterKey);
  const developCheckbox = statusTargetCheckbox('option:wf-develop');
  assert.equal(await progressCheckbox.evaluate((input: HTMLInputElement) => input.indeterminate), true);
  await statusTargetCheckbox(pendingFilterKey).check();
  await progressCheckbox.check();
  assert.equal(await developCheckbox.isChecked(), true);
  await developCheckbox.uncheck();
  assert.equal(await progressCheckbox.evaluate((input: HTMLInputElement) => input.indeterminate), true);
  assert.equal(await statusTargetCheckbox(reviewFilterKey).isChecked(), true);
  assert.equal(await statusTargetCheckbox(pendingFilterKey).isChecked(), true);
  await developCheckbox.check();
  assert.equal(await progressCheckbox.isChecked(), true);
  await statusFilterTrigger.click();
  await statusFilterPopover.waitFor({ state: 'hidden' });
  await saveWorkflowFilter('equals', [progressTarget, pendingTarget]);
  await assertWorkflowRows([...progressRows, 'wf-pending-row']);

  stage = 'negative status filters include blanks and respond to category reassignment';
  await openWorkflowFilters();
  await statusFilterOperator.selectOption('not_equals');
  await saveWorkflowFilter('not_equals', [progressTarget, pendingTarget]);
  await assertWorkflowRows(['wf-backlog-row', 'wf-empty-row', 'wf-finish-row']);

  await openStatusProperty();
  await statusPropertyDialog.locator('[data-option-id="wf-develop"] [data-status-category-picker]')
    .selectOption('complete');
  const rebucketedStatusOptions = await saveStatusProperty();
  assert.equal(rebucketedStatusOptions.find(({ id }) => id === 'wf-develop')?.statusCategory, 'complete');
  await statusPage.reload();
  await assertWorkflowRows(['wf-backlog-row', 'wf-develop-row', 'wf-empty-row', 'wf-finish-row']);
  const reassignedWorkflowData = await statusGet();
  assert.equal(reassignedWorkflowData.rows.find(({ id }) => id === 'wf-develop-row')?.cells.workflowStatus, 'wf-develop');
  const [unchangedStatusFilter] = reassignedWorkflowData.views.find(({ id }) => id === statusTableView.id)?.filters ?? [];
  assert.ok(unchangedStatusFilter && 'propertyId' in unchangedStatusFilter);
  assert.deepEqual(unchangedStatusFilter.statusTargets, [progressTarget, pendingTarget]);

  stage = 'positive status filter prefills a new row';
  await openWorkflowFilters();
  await statusFilterOperator.selectOption('equals');
  await updateWorkflowTargets([[pendingFilterKey, false]]);
  await saveWorkflowFilter('equals', [progressTarget]);
  await assertWorkflowRows(['wf-move-row', 'wf-review-row']);
  const filteredStatusRow = await statusAction('row.add', () => statusPage.locator('.qdb-table .qdb-add-row').click());
  assert.equal(filteredStatusRow.action.type, 'row.add');
  const filteredStatusRowId = filteredStatusRow.action.row.id;
  assert.equal(
    filteredStatusRow.data.rows.find(({ id }) => id === filteredStatusRowId)?.cells.workflowStatus,
    reviewStatus.id,
  );
  await statusPage.reload();
  await assertWorkflowRows(['wf-move-row', 'wf-review-row', filteredStatusRowId]);
  await statusPage.locator(`tr[data-row-id="${filteredStatusRowId}"] [data-property-id="${workflowStatus.id}"]`)
    .getByText(reviewStatusName, { exact: true }).waitFor();
  console.log('Verified: status filter category/option targets, publication, metadata changes, and prefilled rows');

  stage = 'status checkbox display is saved per view and per property';
  const checkboxView = { ...statusTableView, id: 'status-checkbox-view', name: '상태 체크박스 표', filters: [] };
  await mutate({ type: 'view.add', view: checkboxView }, statusSource.id);
  await statusPage.goto(`${origin}/${statusSource.id}?view=${checkboxView.id}`);
  const openStatusDisplaySettings = async () => {
    await statusPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await statusViewSettings.getByRole('button', { name: t('dbx.viewPanel.propertyVisibility'), exact: true }).click();
  };
  const statusDisplaySelect = statusViewSettings.getByLabel(
    t('dbx.statusDisplay.label', { name: workflowStatus.name }), { exact: true },
  );
  const saveStatusDisplaySettings = async () => {
    const saved = await statusAction('view.update', () =>
      statusViewSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
    );
    await statusViewSettings.waitFor({ state: 'hidden' });
    const savedView = saved.data.views.find(({ id }) => id === checkboxView.id);
    assert.ok(savedView);
    return savedView.statusDisplay;
  };
  await openStatusDisplaySettings();
  assert.equal(await statusDisplaySelect.inputValue(), 'label');
  assert.deepEqual(await statusDisplaySelect.locator('option').allTextContents(), [
    t('dbx.statusDisplay.optionLabel'), t('dbx.statusDisplay.checkbox'),
  ]);
  await statusDisplaySelect.selectOption('checkbox');
  await screenshot('status-checkbox-view-settings', statusPage);
  assert.deepEqual(await saveStatusDisplaySettings(), { [workflowStatus.id]: 'checkbox' });
  await statusPage.reload();
  const workflowStatusCheckbox = (id: string, current = statusPage) => current
    .locator(`tr[data-row-id="${id}"] [data-property-id="${workflowStatus.id}"]`)
    .getByRole('checkbox');
  const waitStatusChecked = async (
    id: string,
    checked: 'false' | 'mixed' | 'true',
    current = statusPage,
  ) => workflowStatusCheckbox(id, current).and(current.locator(`[aria-checked="${checked}"]`)).waitFor();
  await waitStatusChecked('wf-pending-row', 'false');
  await waitStatusChecked('wf-empty-row', 'false');
  await waitStatusChecked('wf-review-row', 'mixed');
  await waitStatusChecked('wf-finish-row', 'true');

  stage = 'status checkbox mouse and keyboard actions keep canonical options';
  const currentWorkflowOptions = (await statusGet()).schema.properties.find(
    ({ id }) => id === workflowStatus.id,
  )?.options ?? [];
  const firstCompleteStatus = currentWorkflowOptions.find(({ statusCategory }) => statusCategory === 'complete');
  const firstTodoStatus = currentWorkflowOptions.find(({ statusCategory }) => statusCategory === 'todo');
  assert.ok(firstCompleteStatus && firstTodoStatus);
  const reviewStatusCheckbox = workflowStatusCheckbox('wf-review-row');
  const changeCheckboxStatus = async (optionId: string, trigger: () => Promise<void>) => {
    const saved = await statusAction('row.update', trigger);
    assert.deepEqual(trackedRowUpdate(saved.action), {
      type: 'row.update', id: 'wf-review-row', cells: { workflowStatus: optionId },
    });
    assert.equal(saved.data.rows.find(({ id }) => id === 'wf-review-row')?.cells.workflowStatus, optionId);
  };
  await changeCheckboxStatus(firstCompleteStatus.id, () => reviewStatusCheckbox.click());
  await waitStatusChecked('wf-review-row', 'true');
  await changeCheckboxStatus(firstTodoStatus.id, () => reviewStatusCheckbox.press('Space'));
  await waitStatusChecked('wf-review-row', 'false');
  await reviewStatusCheckbox.click({ modifiers: ['Alt'] });
  await statusPicker.waitFor();
  assert.equal(await reviewStatusCheckbox.getAttribute('aria-checked'), 'false');
  await changeCheckboxStatus(reviewStatus.id, () => statusPicker.getByRole('option', {
    name: reviewStatusName, exact: true,
  }).click());
  await statusPicker.waitFor({ state: 'hidden' });
  await waitStatusChecked('wf-review-row', 'mixed');
  await statusReviewCell.press('F2');
  await statusPicker.waitFor();
  await statusPage.keyboard.press('Escape');
  await statusPicker.waitFor({ state: 'hidden' });
  await statusPage.reload();
  await waitStatusChecked('wf-review-row', 'mixed');
  await screenshot('status-checkbox-view', statusPage);

  stage = 'status display stays isolated and snapshots render read-only checkboxes';
  const checkboxPublication = await request<{ publication: { slug: string } }>(
    owner,
    `/api/hosting/pages/${statusSource.id}/publication`,
    'PUT',
    { title: '공개 상태 체크박스 검증', content: JSON.stringify(await statusGet()) },
  );
  await statusPage.getByRole('tab', { name: statusTableView.name, exact: true }).click();
  await statusReviewCell.getByText(reviewStatusName, { exact: true }).waitFor();
  assert.equal(await workflowStatusCheckbox('wf-review-row').count(), 0);
  assert.equal((await statusGet()).views.find(({ id }) => id === statusTableView.id)?.statusDisplay, undefined);

  await statusPage.getByRole('tab', { name: checkboxView.name, exact: true }).click();
  await openStatusDisplaySettings();
  assert.equal(await statusDisplaySelect.inputValue(), 'checkbox');
  await statusDisplaySelect.selectOption('label');
  assert.equal(await saveStatusDisplaySettings(), undefined);
  await statusPage.reload();
  await statusReviewCell.getByText(reviewStatusName, { exact: true }).waitFor();
  assert.equal(await workflowStatusCheckbox('wf-review-row').count(), 0);

  const checkboxReader = await browser.newContext({ locale: 'ko-KR' });
  const publicCheckboxPage = await checkboxReader.newPage();
  publicCheckboxPage.on('pageerror', (error) => errors.push(error.message));
  await publicCheckboxPage.goto(`${origin}/s/${checkboxPublication.publication.slug}?view=${checkboxView.id}`);
  await waitStatusChecked('wf-review-row', 'mixed', publicCheckboxPage);
  await waitStatusChecked('wf-finish-row', 'true', publicCheckboxPage);
  assert.equal(await workflowStatusCheckbox('wf-review-row', publicCheckboxPage).getAttribute('aria-readonly'), 'true');
  assert.equal(await workflowStatusCheckbox('wf-review-row', publicCheckboxPage).evaluate(
    (checkbox) => checkbox instanceof HTMLButtonElement && !checkbox.disabled,
  ), false);
  await checkboxReader.close();
  await statusPage.close();
  console.log('Verified: per-view status checkbox display, canonical toggles and picker, isolation, and read-only snapshot');

  stage = 'database-wide row property visibility in side peek';
  const visibilitySource = await create('행 속성 표시 검증');
  const visibilityEndpoint = `/api/database/${visibilitySource.id}`;
  const visibilityGet = () => request<DbData>(owner, visibilityEndpoint);
  const visibilityProperties: DbProperty[] = [
    { id: 'details', name: '작업 내역', type: 'text' },
    { id: 'internalNote', name: '내부 기록', type: 'text' },
    { id: 'budget', name: '예산', type: 'number' },
    { id: 'confirmed', name: '확인 여부', type: 'checkbox' },
  ];
  for (const property of visibilityProperties) {
    await mutate({ type: 'property.add', property }, visibilitySource.id);
  }
  await mutate({
    type: 'row.add',
    row: row('visibility-filled', '채워진 속성 행', {
      details: '업무가 시작됨', internalNote: '채워진 내부 기록', budget: 0, confirmed: false,
    }),
  }, visibilitySource.id);
  await mutate({
    type: 'row.add',
    row: row('visibility-empty', '빈 속성 행', { internalNote: '처음 내부 기록', confirmed: true }),
  }, visibilitySource.id);
  const visibilityPage = await owner.newPage();
  visibilityPage.setDefaultTimeout(15000);
  visibilityPage.on('pageerror', (error) => errors.push(error.message));
  const visibilityAction = (type: DbMutation['type'], change: () => Promise<void>) =>
    groupAction(type, change, visibilityPage, visibilityEndpoint);
  const visibilityRow = (id: string, current = visibilityPage) =>
    current.locator(`.qdb-table tr[data-row-id="${id}"]`);
  const rowPropertyField = (id: string, current = visibilityPage) =>
    current.locator(`.qdb-row-properties .qdb-row-property[data-property-id="${id}"]`);
  const displayedRowPropertyOrder = (current = visibilityPage) => current
    .locator('.qdb-row-properties .qdb-row-property:not([hidden])')
    .evaluateAll((fields) => fields.map((field) => field.getAttribute('data-property-id')));
  const rowVisibilitySettingsButton = (current = visibilityPage) =>
    current.locator('button[data-row-visibility-action]');
  const hiddenPropertiesToggle = (current = visibilityPage) =>
    current.locator('button[data-row-hidden-properties]');
  const visibilityDetail = visibilityPage.locator('.qdb-row-detail');
  const closeVisibilityRow = async (current = visibilityPage) => {
    const detail = current.locator('.qdb-row-detail');
    await detail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
    await detail.waitFor({ state: 'hidden' });
  };
  const showVisibilityRow = async (id: string, current = visibilityPage) => {
    const openRowId = new URL(current.url()).searchParams.get('row');
    if (openRowId && openRowId !== id) await closeVisibilityRow(current);
    if (openRowId !== id) await visibilityRow(id, current).locator('.qdb-open-row').click();
    await current.locator('.qdb-row-detail').waitFor();
    await current.locator('.qdb-row-properties').waitFor();
  };
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-filled');
  assert.equal(await visibilityDetail.getAttribute('aria-modal'), 'false');
  await rowPropertyField('internalNote').getByText('채워진 내부 기록', { exact: true }).waitFor();
  const visibilityPopover = visibilityPage.locator('[data-row-visibility-popover]');
  const setPropertyVisibility = async (propertyId: string, visibility: 'hideIfEmpty' | 'hide') => {
    if (!(await visibilityPopover.isVisible())) await rowVisibilitySettingsButton().click();
    await visibilityPopover.waitFor();
    const saved = await visibilityAction('database.propertyVisibility', async () => {
      await visibilityPopover.locator(`select[data-row-property-visibility="${propertyId}"]`)
        .selectOption(visibility);
    });
    assert.deepEqual(saved.action, { type: 'database.propertyVisibility', propertyId, visibility });
    assert.equal(saved.data.rowPropertyVisibility?.[propertyId], visibility);
  };
  await setPropertyVisibility('details', 'hideIfEmpty');
  await setPropertyVisibility('budget', 'hideIfEmpty');
  await setPropertyVisibility('confirmed', 'hideIfEmpty');
  await setPropertyVisibility('internalNote', 'hide');
  if (!(await visibilityPopover.isVisible())) await rowVisibilitySettingsButton().click();
  await visibilityPopover.waitFor();
  await screenshot('row-property-visibility-settings', visibilityPage);
  await rowVisibilitySettingsButton().click();
  await visibilityPopover.waitFor({ state: 'hidden' });

  stage = 'database-wide row property ordering by drag and keyboard';
  await rowPropertyField('budget').hover();
  const draggedRowProperty = await visibilityAction('database.rowProperty.move', () => rowPropertyField('budget')
    .locator('button[data-row-property-drag-handle="budget"][draggable="true"]')
    .dragTo(rowPropertyField('details'), { targetPosition: { x: 18, y: 5 } }));
  assert.deepEqual(draggedRowProperty.action, {
    type: 'database.rowProperty.move', propertyId: 'budget', targetId: 'details', position: 'before',
  });
  assert.deepEqual(draggedRowProperty.data.rowPropertyOrder, ['budget', 'details', 'internalNote', 'confirmed']);
  await rowVisibilitySettingsButton().click();
  await visibilityPopover.waitFor();
  const propertyOrderSettingsRows = visibilityPopover.locator('[data-row-visibility-property]');
  const propertyOrderSettingsRow = (id: string) =>
    visibilityPopover.locator(`[data-row-visibility-property="${id}"]`);
  await propertyOrderSettingsRows.first().and(propertyOrderSettingsRow('budget')).waitFor();
  const keyboardReorderedRowProperty = await visibilityAction('database.rowProperty.move', () =>
    propertyOrderSettingsRow('details')
      .locator('button[data-row-property-move="down"]:enabled:not([aria-disabled="true"])').press('Enter'),
  );
  assert.deepEqual(keyboardReorderedRowProperty.action, {
    type: 'database.rowProperty.move', propertyId: 'details', targetId: 'internalNote', position: 'after',
  });
  const expectedRowPropertyOrder = ['budget', 'internalNote', 'details', 'confirmed'];
  assert.deepEqual(keyboardReorderedRowProperty.data.rowPropertyOrder, expectedRowPropertyOrder);
  await propertyOrderSettingsRows.nth(1).and(propertyOrderSettingsRow('internalNote')).waitFor();
  assert.deepEqual(await propertyOrderSettingsRows.evaluateAll(
    (fields) => fields.map((field) => field.getAttribute('data-row-visibility-property')),
  ), expectedRowPropertyOrder);
  await screenshot('row-property-order-settings', visibilityPage);
  await rowVisibilitySettingsButton().click();
  await visibilityPopover.waitFor({ state: 'hidden' });
  assert.deepEqual(await displayedRowPropertyOrder(), ['budget', 'details']);
  await rowPropertyField('details').getByText('업무가 시작됨', { exact: true }).waitFor();
  await rowPropertyField('budget').getByText('0', { exact: true }).waitFor();
  await rowPropertyField('confirmed').waitFor({ state: 'hidden' });
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowPropertyField('internalNote').waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), expectedRowPropertyOrder);
  await screenshot('row-property-order', visibilityPage);
  await closeVisibilityRow();
  await visibilityRow('visibility-filled').locator('[data-property-id="internalNote"]')
    .getByText('채워진 내부 기록', { exact: true }).waitFor();
  assert.equal(await visibilityRow('visibility-empty').locator('[data-property-id="details"]').count(), 1);
  assert.deepEqual(await visibilityRow('visibility-filled').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);

  stage = 'hidden row properties expand and remain editable';
  await showVisibilityRow('visibility-empty');
  await rowPropertyField('confirmed').waitFor();
  await rowPropertyField('details').waitFor({ state: 'hidden' });
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  assert.equal(await hiddenPropertiesToggle().getAttribute('aria-expanded'), 'false');
  await screenshot('row-property-visibility', visibilityPage);
  await hiddenPropertiesToggle().click();
  assert.equal(await hiddenPropertiesToggle().getAttribute('aria-expanded'), 'true');
  await rowPropertyField('internalNote').getByText('처음 내부 기록', { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), expectedRowPropertyOrder);
  const editRevealedProperty = async (propertyId: string, name: string, value: string) => {
    const field = rowPropertyField(propertyId);
    await field.locator('.qdb-cell-trigger').click();
    const input = field.getByRole('textbox', { name, exact: true });
    await input.fill(value);
    const saved = await visibilityAction('row.update', () => input.press('Enter'));
    assert.deepEqual(trackedRowUpdate(saved.action), { type: 'row.update', id: 'visibility-empty', cells: { [propertyId]: value } });
    await field.getByText(value, { exact: true }).waitFor();
  };
  await editRevealedProperty('internalNote', '내부 기록', '숨겨진 상태에서 수정함');
  await editRevealedProperty('details', '작업 내역', '이제 채워진 내역');
  await hiddenPropertiesToggle().click();
  await rowPropertyField('details').getByText('이제 채워진 내역', { exact: true }).waitFor();
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  await closeVisibilityRow();
  await visibilityPage.reload();
  const persistedRowVisibility = await visibilityGet();
  assert.deepEqual(persistedRowVisibility.rowPropertyVisibility, {
    details: 'hideIfEmpty', budget: 'hideIfEmpty', confirmed: 'hideIfEmpty', internalNote: 'hide',
  });
  assert.deepEqual(persistedRowVisibility.rowPropertyOrder, expectedRowPropertyOrder);
  const visibilityFullPageId = persistedRowVisibility.rows.find(({ id }) => id === 'visibility-empty')?.pageId;
  assert.ok(visibilityFullPageId);

  stage = 'database sidebar distinguishes untitled pages and saved views without showing row pages';
  const rowPageMetadata = await request<Page>(owner, `/api/pages/${visibilityFullPageId}`);
  assert.equal(rowPageMetadata.type, 'doc');
  assert.equal(rowPageMetadata.parentId, visibilitySource.id);
  assert.equal(persistedRowVisibility.views.length, 1);
  const untitledSidebarDatabase = await request<Page>(owner, '/api/pages', 'POST', {
    title: '', type: 'database', scope: 'personal', databaseView: 'board',
  });
  const untitledSidebarDocument = await request<Page>(owner, '/api/pages', 'POST', {
    title: '', type: 'doc', scope: 'personal',
  });
  assert.equal(untitledSidebarDatabase.title, '');
  assert.equal(untitledSidebarDocument.title, '');
  const untitledVisibilityRow = await mutate({
    type: 'row.update', id: 'visibility-empty', cells: { title: '' },
  }, visibilitySource.id);
  assert.equal(untitledVisibilityRow.rows.find(({ id }) => id === 'visibility-empty')?.pageId, visibilityFullPageId);
  const previousSidebarTheme = await visibilityPage.evaluate(() => {
    const previous = localStorage.getItem('theme');
    localStorage.setItem('theme', 'dark');
    return previous;
  });
  await visibilityPage.reload();
  const sidebarPageRow = (id: string) => visibilityPage.locator('.sidebar .nav-row').filter({
    has: visibilityPage.locator(`.nav-row-link[href="/${id}"]`),
  });
  const untitledDatabaseLink = sidebarPageRow(untitledSidebarDatabase.id).locator('.nav-row-link');
  await untitledDatabaseLink.and(visibilityPage.getByRole('link', { name: '제목 없는 데이터베이스', exact: true })).waitFor();
  const independentBoard = await owner.newPage();
  independentBoard.on('pageerror', (error) => errors.push(error.message));
  await independentBoard.goto(`${origin}/${untitledSidebarDatabase.id}`);
  await independentBoard.locator('.qdb-board').waitFor();
  const independentLink = independentBoard.locator(`.sidebar .nav-row-link[href="/${untitledSidebarDatabase.id}"]`);
  assert.equal(await independentLink.getAttribute('aria-current'), 'page');
  assert.equal(await independentLink.locator('xpath=..').locator('.sidebar-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await independentBoard.locator(`.sidebar-database-view[href^="/${untitledSidebarDatabase.id}?"]`).count(), 0);
  await screenshot('sidebar-independent-board-dark', independentBoard);
  await independentBoard.close();
  const untitledDocumentLink = sidebarPageRow(untitledSidebarDocument.id).locator('.nav-row-link');
  await untitledDocumentLink.and(visibilityPage.getByRole('link', { name: t('common.untitled'), exact: true })).waitFor();
  const visibilitySidebarRow = sidebarPageRow(visibilitySource.id);
  await visibilitySidebarRow.locator('.nav-row-link').and(
    visibilityPage.getByRole('link', { name: visibilitySource.title, exact: true }),
  ).waitFor();
  const visibilitySidebarToggle = visibilitySidebarRow.locator('button.sidebar-toggle');
  if ((await visibilitySidebarToggle.getAttribute('aria-expanded')) !== 'true')
    await visibilitySidebarToggle.click();
  const visibilitySidebarBranch = visibilitySidebarRow.locator('xpath=..').locator(':scope > ul');
  const savedTableLabel = t('dbx.layout.table');
  const materializedSidebarRow = visibilityPage.locator(`.sidebar a[href="/${visibilityFullPageId}"]`);
  const savedTableLink = visibilitySidebarBranch.getByRole('link', { name: savedTableLabel, exact: true });
  await savedTableLink.waitFor();
  assert.deepEqual(await visibilitySidebarBranch.getByRole('link').allTextContents(), [savedTableLabel]);
  assert.equal(await materializedSidebarRow.count(), 0);
  const savedTablePath = `/${visibilitySource.id}?view=${encodeURIComponent(persistedRowVisibility.defaultViewId)}`;
  assert.equal(await savedTableLink.getAttribute('href'), savedTablePath);
  await savedTableLink.click();
  await visibilityPage.waitForURL(`${origin}${savedTablePath}`);
  await visibilityRow('visibility-empty').locator('td[data-property-id="title"]').locator('.qdb-cell-untitled')
    .and(visibilityPage.getByText(t('common.untitled'), { exact: true })).waitFor();
  await screenshot('database-sidebar-single-view-dark', visibilityPage);
  await showVisibilityRow('visibility-empty');
  assert.equal(await materializedSidebarRow.count(), 0);
  await closeVisibilityRow();
  await mutate({
    type: 'row.update', id: 'visibility-empty', cells: { title: rowPageMetadata.title },
  }, visibilitySource.id);
  const sidebarGalleryName = '속성 갤러리';
  await mutate({
    type: 'view.add',
    view: {
      ...persistedRowVisibility.views[0],
      id: 'visibility-sidebar-gallery',
      name: sidebarGalleryName,
      type: 'gallery',
    },
  }, visibilitySource.id);
  await visibilityPage.reload();
  await visibilitySidebarBranch.getByRole('link', { name: sidebarGalleryName, exact: true }).waitFor();
  assert.deepEqual(await visibilitySidebarBranch.getByRole('link').allTextContents(), [
    savedTableLabel, sidebarGalleryName,
  ]);
  assert.equal(await materializedSidebarRow.count(), 0);
  await visibilityRow('visibility-empty').waitFor();
  await screenshot('database-sidebar-views-only-dark', visibilityPage);
  await visibilityPage.evaluate((previous) => {
    if (previous === null) localStorage.removeItem('theme');
    else localStorage.setItem('theme', previous);
  }, previousSidebarTheme);
  await visibilityPage.reload();
  console.log('Verified: the database sidebar uses a dedicated untitled database title, preserves saved views, and keeps an untitled row only in the table');

  await showVisibilityRow('visibility-empty');
  await rowPropertyField('details').getByText('이제 채워진 내역', { exact: true }).waitFor();
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });

  stage = 'full row pages share visibility with previews';
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  await visibilityPage.locator('.document-page .qdb-row-properties').waitFor();
  await rowPropertyField('details').getByText('이제 채워진 내역', { exact: true }).waitFor();
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  assert.deepEqual(await displayedRowPropertyOrder(), ['details', 'confirmed']);
  await hiddenPropertiesToggle().click();
  await rowPropertyField('internalNote').getByText('숨겨진 상태에서 수정함', { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), expectedRowPropertyOrder);
  await screenshot('row-property-visibility-revealed', visibilityPage);

  stage = 'locked and view-only row readers can reveal properties';
  await mutate({ type: 'database.lock', scope: 'everyone', locked: true }, visibilitySource.id);
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty');
  assert.equal(await rowVisibilitySettingsButton().count(), 0);
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowPropertyField('internalNote').getByText('숨겨진 상태에서 수정함', { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), expectedRowPropertyOrder);
  assert.equal(await visibilityPage.locator('button[data-row-property-drag-handle]').count(), 0);
  const blockedVisibility = await owner.request.post(`${origin}${visibilityEndpoint}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'database.propertyVisibility', propertyId: 'internalNote', visibility: 'show' },
  });
  assert.equal(blockedVisibility.status(), 409);
  const blockedRowPropertyOrder = await owner.request.post(`${origin}${visibilityEndpoint}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'database.rowProperty.move', propertyId: 'internalNote', targetId: 'budget', position: 'before' },
  });
  assert.equal(blockedRowPropertyOrder.status(), 409);
  await mutate({ type: 'database.lock', scope: 'everyone', locked: false }, visibilitySource.id);
  await request(owner, `/api/pages/${visibilitySource.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'view',
  });
  const readVisibilityPage = await member.newPage();
  readVisibilityPage.setDefaultTimeout(15000);
  readVisibilityPage.on('pageerror', (error) => errors.push(error.message));
  await readVisibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty', readVisibilityPage);
  assert.equal(await rowVisibilitySettingsButton(readVisibilityPage).count(), 0);
  await rowPropertyField('internalNote', readVisibilityPage).waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle(readVisibilityPage).click();
  const readonlyHiddenField = rowPropertyField('internalNote', readVisibilityPage);
  await readonlyHiddenField.getByText('숨겨진 상태에서 수정함', { exact: true }).waitFor();
  assert.equal(await readonlyHiddenField.locator('.qdb-cell-trigger').count(), 0);
  assert.equal(await readVisibilityPage.locator('button[data-row-property-drag-handle]').count(), 0);
  assert.deepEqual(await displayedRowPropertyOrder(readVisibilityPage), expectedRowPropertyOrder);
  assert.deepEqual((await visibilityGet()).rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  console.log('Verified: persisted row property visibility and order, writing by drag and keyboard, full row pages, and read-only access');

  stage = 'row header pins override hidden and empty visibility';
  await visibilityPage.reload();
  await showVisibilityRow('visibility-empty');
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  const pinnedHeader = (current = visibilityPage) => current.locator('[data-row-pinned-properties]');
  const pinnedProperty = (id: string, current = visibilityPage) =>
    pinnedHeader(current).locator(`.qdb-row-property[data-row-pinned-property="${id}"]`);
  const displayedPins = (current = visibilityPage) => pinnedHeader(current).locator('[data-row-pinned-property]')
    .evaluateAll((fields) => fields.map((field) => field.getAttribute('data-row-pinned-property')));
  const pinOccurrences = (id: string) => visibilityPage.locator('.qdb-row-properties').locator(
    `.qdb-row-property[data-property-id="${id}"], .qdb-row-property[data-row-pinned-property="${id}"]`,
  );
  const setRowPin = async (propertyId: string, pinned: boolean) => {
    if (!(await visibilityPopover.isVisible())) await rowVisibilitySettingsButton().click();
    await visibilityPopover.waitFor();
    const toggle = visibilityPopover.locator(`button[data-row-property-pin="${propertyId}"]`);
    assert.equal(await toggle.getAttribute('aria-pressed'), String(!pinned));
    const saved = await visibilityAction('database.rowProperty.pin', () => toggle.click());
    assert.deepEqual(saved.action, { type: 'database.rowProperty.pin', propertyId, pinned });
    await toggle.and(visibilityPage.locator(`[aria-pressed="${pinned}"]`)).waitFor();
    return saved.data;
  };
  const closeRowPropertySettings = async () => {
    await visibilityPage.keyboard.press('Escape');
    await visibilityPopover.waitFor({ state: 'hidden' });
  };
  assert.deepEqual((await setRowPin('budget', true)).rowPinnedProperties, ['budget']);
  const savedRowPins = await setRowPin('internalNote', true);
  assert.deepEqual(savedRowPins.rowPinnedProperties, ['budget', 'internalNote']);
  assert.deepEqual(savedRowPins.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  const pinnedSettings = visibilityPopover.locator('[data-row-pinned-settings]');
  const pinnedSettingsRows = pinnedSettings.locator('[data-row-visibility-property]');
  const pinnedNoteSetting = pinnedSettings.locator('[data-row-visibility-property="internalNote"]');
  const pinnedNoteUp = pinnedNoteSetting.locator('button[data-row-property-move="up"]:enabled:not([aria-disabled="true"])');
  const reorderedPins = await visibilityAction('database.rowProperty.move', () => pinnedNoteUp.press('Enter'));
  assert.deepEqual(reorderedPins.action, {
    type: 'database.rowProperty.move', propertyId: 'internalNote', targetId: 'budget', position: 'before', scope: 'pinned',
  });
  const expectedPins = ['internalNote', 'budget'];
  assert.deepEqual(reorderedPins.data.rowPinnedProperties, expectedPins);
  assert.deepEqual(reorderedPins.data.rowPropertyOrder, expectedRowPropertyOrder);
  await pinnedSettingsRows.first().and(pinnedNoteSetting).waitFor();
  await screenshot('row-pinned-property-settings', visibilityPage);
  await rowVisibilitySettingsButton().click();
  await visibilityPopover.waitFor({ state: 'hidden' });
  await pinnedProperty('budget').waitFor();
  assert.equal((await visibilityGet()).rows.find(({ id }) => id === 'visibility-empty')?.cells.budget ?? null, null);
  assert.deepEqual(await displayedPins(), expectedPins);
  assert.equal(await hiddenPropertiesToggle().count(), 0);
  for (const propertyId of expectedPins) assert.equal(await pinOccurrences(propertyId).count(), 1);

  await pinnedProperty('internalNote').locator('.qdb-cell-trigger').click();
  const pinnedNoteInput = pinnedProperty('internalNote').getByRole('textbox', { name: '내부 기록', exact: true });
  const updatedPinnedNote = '고정된 곳에서 수정한 기록';
  await pinnedNoteInput.fill(updatedPinnedNote);
  const savedPinnedNote = await visibilityAction('row.update', () => pinnedNoteInput.press('Enter'));
  assert.deepEqual(trackedRowUpdate(savedPinnedNote.action), {
    type: 'row.update', id: 'visibility-empty', cells: { internalNote: updatedPinnedNote },
  });
  await pinnedProperty('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  await screenshot('row-pinned-property-header', visibilityPage);

  stage = 'pinned row properties can scroll in a narrow header';
  assert.deepEqual((await setRowPin('confirmed', true)).rowPinnedProperties, [...expectedPins, 'confirmed']);
  await closeRowPropertySettings();
  const widePinnedViewport = visibilityPage.viewportSize();
  assert.ok(widePinnedViewport);
  await visibilityPage.setViewportSize({ width: 360, height: 840 });
  const nextPinnedProperties = pinnedHeader().locator('button[data-row-pinned-scroll="next"]');
  await nextPinnedProperties.waitFor();
  const pinnedViewportSelector = '[data-row-pinned-properties] .qdb-row-pinned-viewport';
  const pinnedOverflow = await visibilityPage.locator(pinnedViewportSelector).evaluate(
    ({ scrollLeft, scrollWidth, clientWidth }) => ({ scrollLeft, scrollWidth, clientWidth }),
  );
  assert.ok(pinnedOverflow.scrollWidth > pinnedOverflow.clientWidth);
  await nextPinnedProperties.click();
  await visibilityPage.waitForFunction(
    ({ selector, scrollLeft }) => (document.querySelector(selector)?.scrollLeft ?? 0) > scrollLeft,
    { selector: pinnedViewportSelector, scrollLeft: pinnedOverflow.scrollLeft },
  );
  await screenshot('row-pinned-property-narrow', visibilityPage);
  await visibilityPage.setViewportSize(widePinnedViewport);
  assert.deepEqual((await setRowPin('confirmed', false)).rowPinnedProperties, expectedPins);
  await closeRowPropertySettings();

  stage = 'row pins persist across rows, full pages, and read-only viewers';
  await closeVisibilityRow();
  assert.deepEqual(await visibilityRow('visibility-empty').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);
  await visibilityRow('visibility-empty').locator('[data-property-id="internalNote"]')
    .getByText(updatedPinnedNote, { exact: true }).waitFor();
  await visibilityPage.reload();
  await showVisibilityRow('visibility-filled');
  await pinnedProperty('budget').getByText('0', { exact: true }).waitFor();
  await pinnedProperty('internalNote').getByText('채워진 내부 기록', { exact: true }).waitFor();
  assert.deepEqual(await displayedPins(), expectedPins);
  await hiddenPropertiesToggle().click();
  await rowPropertyField('confirmed').waitFor();
  for (const propertyId of expectedPins) assert.equal(await pinOccurrences(propertyId).count(), 1);
  await closeVisibilityRow();
  await showVisibilityRow('visibility-empty');
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  const fullPagePins = visibilityPage.locator('.document-page [data-row-pinned-properties] [data-row-pinned-property]');
  await fullPagePins.filter({ hasText: updatedPinnedNote }).waitFor();
  assert.deepEqual(await fullPagePins.evaluateAll((fields) => fields.map((field) => field.getAttribute('data-row-pinned-property'))), expectedPins);

  await readVisibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty', readVisibilityPage);
  await pinnedProperty('internalNote', readVisibilityPage).getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.deepEqual(await displayedPins(readVisibilityPage), expectedPins);
  assert.equal(await rowVisibilitySettingsButton(readVisibilityPage).count(), 0);
  assert.equal(await pinnedProperty('internalNote', readVisibilityPage).locator('.qdb-cell-trigger').count(), 0);

  stage = 'unpinning restores row property visibility';
  assert.deepEqual((await setRowPin('internalNote', false)).rowPinnedProperties, ['budget']);
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  const clearedPins = await setRowPin('budget', false);
  assert.deepEqual(clearedPins.rowPinnedProperties ?? [], []);
  assert.deepEqual(clearedPins.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  assert.deepEqual(clearedPins.rowPropertyOrder, expectedRowPropertyOrder);
  await closeRowPropertySettings();
  await pinnedHeader().waitFor({ state: 'hidden' });
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowPropertyField('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), expectedRowPropertyOrder);
  console.log('Verified: pinned row headers, editing and ordering, narrow overflow, read-only access, and restoring visibility');

  stage = 'database row sections absorb and move properties in settings';
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty');
  const openRowSectionSettings = async () => {
    if (!(await visibilityPopover.isVisible())) await rowVisibilitySettingsButton().click();
    await visibilityPopover.waitFor();
  };
  const sectionSettings = (id: string) => visibilityPopover.locator(`[data-row-section-setting="${id}"]`);
  const addRowSection = async (name: string) => {
    await openRowSectionSettings();
    const input = visibilityPopover.locator('[data-row-section-new-name]');
    await input.fill(name);
    const saved = await visibilityAction('database.rowProperty.section', () => input.press('Enter'));
    assert.equal(saved.action.type, 'database.rowProperty.section');
    assert.equal(saved.action.operation.type, 'add');
    assert.equal(saved.action.operation.name, name);
    const id = saved.action.operation.id;
    await sectionSettings(id).waitFor();
    return { id, data: saved.data };
  };
  type RowSectionOperation = Extract<DbMutation, { type: 'database.rowProperty.section' }>['operation'];
  const saveRowSection = async (operation: RowSectionOperation, change: () => Promise<void>) => {
    const saved = await visibilityAction('database.rowProperty.section', change);
    assert.deepEqual(saved.action, { type: 'database.rowProperty.section', operation });
    return saved.data;
  };
  const assignRowSection = (propertyId: string, sectionId: string) => saveRowSection(
    { type: 'assign', propertyId, sectionId },
    async () => {
      await visibilityPopover.locator(`select[data-row-property-section-select="${propertyId}"]`)
        .selectOption(sectionId);
    },
  );
  const removeRowSection = (id: string) => saveRowSection(
    { type: 'delete', id },
    () => sectionSettings(id).locator(`button[data-row-section-delete="${id}"]`).click(),
  );
  const workingSection = await addRowSection('작업 정보');
  const workingSectionId = workingSection.id;
  assert.deepEqual(workingSection.data.rowPropertySections, [
    { id: workingSectionId, name: '작업 정보', propertyIds: expectedRowPropertyOrder },
  ]);
  const reviewSection = await addRowSection('검토 정보');
  const reviewSectionId = reviewSection.id;
  assert.deepEqual(reviewSection.data.rowPropertySections?.[1], {
    id: reviewSectionId, name: '검토 정보', propertyIds: [],
  });
  await assignRowSection('internalNote', reviewSectionId);
  await closeRowPropertySettings();
  await hiddenPropertiesToggle().click();
  const sectionDropTarget = visibilityPage.locator(
    `section[data-row-property-section="${reviewSectionId}"] [data-property-id="internalNote"]`,
  );
  await sectionDropTarget.waitFor();
  const sectionDropBox = await sectionDropTarget.boundingBox();
  assert.ok(sectionDropBox);
  await rowPropertyField('confirmed').hover();
  const crossSectionMove = await visibilityAction('database.rowProperty.move', () => rowPropertyField('confirmed')
    .locator('button[data-row-property-drag-handle="confirmed"][draggable="true"]')
    .dragTo(sectionDropTarget, { targetPosition: { x: 18, y: sectionDropBox.height - 5 } }));
  assert.deepEqual(crossSectionMove.action, {
    type: 'database.rowProperty.move', propertyId: 'confirmed', targetId: 'internalNote', position: 'after', scope: 'section',
  });
  assert.deepEqual(crossSectionMove.data.rowPropertySections, [
    { id: workingSectionId, name: '작업 정보', propertyIds: ['budget', 'details'] },
    { id: reviewSectionId, name: '검토 정보', propertyIds: ['internalNote', 'confirmed'] },
  ]);
  await hiddenPropertiesToggle().click();
  await openRowSectionSettings();
  const workingSectionName = '진행 정보';
  const renameWorkingSection = sectionSettings(workingSectionId).locator(`[data-row-section-name="${workingSectionId}"]`);
  await renameWorkingSection.fill(workingSectionName);
  const renamedWorkingSection = await saveRowSection(
    { type: 'rename', id: workingSectionId, name: workingSectionName },
    () => renameWorkingSection.press('Enter'),
  );
  assert.equal(renamedWorkingSection.rowPropertySections?.[0].name, workingSectionName);
  const movedReviewSection = await saveRowSection(
    { type: 'move', id: reviewSectionId, targetId: workingSectionId, position: 'before' },
    () => sectionSettings(reviewSectionId).locator('button[data-row-section-move="up"]:enabled:not([aria-disabled="true"])')
      .press('Enter'),
  );
  assert.deepEqual(movedReviewSection.rowPropertySections?.map(({ id }) => id), [reviewSectionId, workingSectionId]);
  await visibilityPopover.locator('[data-row-section-setting]').first().and(sectionSettings(reviewSectionId)).waitFor();
  await screenshot('row-property-section-settings', visibilityPage);
  await closeRowPropertySettings();

  stage = 'row sections show and reorder hidden members inline';
  const rowSection = (id: string, current = visibilityPage) =>
    current.locator(`.qdb-row-properties section[data-row-property-section="${id}"]`);
  const sectionToggle = (id: string, current = visibilityPage) =>
    rowSection(id, current).locator(`button[data-row-section-toggle="${id}"]`);
  const shownSectionFields = (id: string, current = visibilityPage) => rowSection(id, current)
    .locator('.qdb-row-property:not([hidden])')
    .evaluateAll((fields) => fields.map((field) => field.getAttribute('data-property-id')));
  const shownSectionIds = (current = visibilityPage) => current
    .locator('.qdb-row-properties section[data-row-property-section]')
    .evaluateAll((sections) => sections.map((section) => section.getAttribute('data-row-property-section')));
  await sectionToggle(workingSectionId).waitFor();
  assert.equal(await sectionToggle(workingSectionId).innerText(), workingSectionName);
  assert.deepEqual(await shownSectionIds(), [reviewSectionId, workingSectionId]);
  assert.deepEqual(await shownSectionFields(reviewSectionId), ['confirmed']);
  assert.deepEqual(await shownSectionFields(workingSectionId), ['details']);
  await hiddenPropertiesToggle().click();
  await rowSection(reviewSectionId).getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.deepEqual(await shownSectionFields(reviewSectionId), ['internalNote', 'confirmed']);
  assert.deepEqual(await shownSectionFields(workingSectionId), ['budget', 'details']);
  const orderedReviewFields = await visibilityAction('database.rowProperty.move', () =>
    rowSection(reviewSectionId).locator('button[data-row-property-drag-handle="confirmed"]').press('Alt+ArrowUp'),
  );
  assert.deepEqual(orderedReviewFields.action, {
    type: 'database.rowProperty.move', propertyId: 'confirmed', targetId: 'internalNote', position: 'before', scope: 'section',
  });
  const sectionLayout = [
    { id: reviewSectionId, name: '검토 정보', propertyIds: ['confirmed', 'internalNote'] },
    { id: workingSectionId, name: workingSectionName, propertyIds: ['budget', 'details'] },
  ];
  assert.deepEqual(orderedReviewFields.data.rowPropertySections, sectionLayout);
  assert.deepEqual(orderedReviewFields.data.rowPropertyOrder, expectedRowPropertyOrder);
  await rowSection(reviewSectionId).locator('.qdb-row-property').first().and(rowPropertyField('confirmed')).waitFor();
  await screenshot('row-property-sections', visibilityPage);
  await hiddenPropertiesToggle().click();

  stage = 'pinned fields retain dormant section membership';
  const sectionPin = await setRowPin('internalNote', true);
  assert.deepEqual(sectionPin.rowPropertySections, sectionLayout);
  await closeRowPropertySettings();
  await pinnedProperty('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.equal(await rowSection(reviewSectionId).locator('[data-property-id="internalNote"]').count(), 0);
  const sectionUnpin = await setRowPin('internalNote', false);
  assert.deepEqual(sectionUnpin.rowPropertySections, sectionLayout);
  await closeRowPropertySettings();
  await rowPropertyField('internalNote').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowSection(reviewSectionId).getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.deepEqual(await shownSectionFields(reviewSectionId), ['confirmed', 'internalNote']);
  await hiddenPropertiesToggle().click();

  stage = 'section collapse persists locally across rows and reload';
  await sectionToggle(workingSectionId).click();
  assert.equal(await sectionToggle(workingSectionId).getAttribute('aria-expanded'), 'false');
  await rowPropertyField('details').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowSection(reviewSectionId).getByText(updatedPinnedNote, { exact: true }).waitFor();
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await visibilityPage.reload();
  await showVisibilityRow('visibility-filled');
  assert.equal(await sectionToggle(workingSectionId).getAttribute('aria-expanded'), 'false');
  await rowPropertyField('details').waitFor({ state: 'hidden' });
  assert.deepEqual((await visibilityGet()).rowPropertySections, sectionLayout);
  await sectionToggle(workingSectionId).click();
  await rowSection(workingSectionId).getByText('업무가 시작됨', { exact: true }).waitFor();
  assert.deepEqual(await shownSectionFields(workingSectionId), ['budget', 'details']);
  await closeVisibilityRow();
  assert.deepEqual(await visibilityRow('visibility-filled').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);

  stage = 'full and view-only row pages share section settings';
  await showVisibilityRow('visibility-empty');
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  const fullPageSections = visibilityPage.locator('.document-page .qdb-row-properties section[data-row-property-section]');
  await fullPageSections.and(rowSection(workingSectionId)).getByText('이제 채워진 내역', { exact: true }).waitFor();
  assert.deepEqual(await fullPageSections.evaluateAll((sections) =>
    sections.map((section) => section.getAttribute('data-row-property-section'))), [reviewSectionId, workingSectionId]);
  await readVisibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty', readVisibilityPage);
  await rowSection(workingSectionId, readVisibilityPage).getByText('이제 채워진 내역', { exact: true }).waitFor();
  assert.deepEqual(await shownSectionIds(readVisibilityPage), [reviewSectionId, workingSectionId]);
  assert.equal(await rowVisibilitySettingsButton(readVisibilityPage).count(), 0);
  await sectionToggle(workingSectionId, readVisibilityPage).click();
  await rowPropertyField('details', readVisibilityPage).waitFor({ state: 'hidden' });
  await sectionToggle(workingSectionId, readVisibilityPage).click();
  await hiddenPropertiesToggle(readVisibilityPage).click();
  await rowSection(reviewSectionId, readVisibilityPage).getByText(updatedPinnedNote, { exact: true }).waitFor();

  stage = 'row properties move to Details while pins and body stay in the main page';
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty');
  assert.deepEqual((await setRowPin('internalNote', true)).rowPinnedProperties, ['internalNote']);
  await closeRowPropertySettings();
  const layoutBodyText = '본문과 고정 속성은 행 페이지에서 보여요';
  const rowPeekBody = visibilityDetail.locator('.qdb-row-body');
  await rowPeekBody.locator('.quilt-editable').first().click();
  await visibilityPage.keyboard.insertText(layoutBodyText);
  await visibilityPage.waitForFunction(
    (saved) => document.querySelector('.qdb-row-body-status')?.textContent === saved,
    t('dbx.row.saved'),
  );
  const rowDetailsToggle = (current = visibilityPage) => current.locator('button[data-row-details-toggle]');
  const rowDetailsPanel = (current = visibilityPage) => current.locator('aside[data-row-details-panel]');
  const openRowDetails = async (current = visibilityPage) => {
    await rowDetailsToggle(current).waitFor();
    assert.equal(await rowDetailsToggle(current).getAttribute('aria-expanded'), 'false');
    await rowDetailsToggle(current).click();
    await rowDetailsPanel(current).waitFor();
    assert.equal(await rowDetailsToggle(current).getAttribute('aria-expanded'), 'true');
  };
  const closeRowDetails = async () => {
    await rowDetailsPanel().locator('button[data-row-details-close]').click();
    await rowDetailsPanel().waitFor({ state: 'hidden' });
    assert.equal(await rowDetailsToggle().getAttribute('aria-expanded'), 'false');
  };
  const rowPlacementSelect = visibilityPopover.locator('select[data-row-property-placement]');
  const saveRowPlacement = async (placement: 'main' | 'details') => {
    await openRowSectionSettings();
    const saved = await visibilityAction('database.rowProperty.placement', async () => {
      await rowPlacementSelect.selectOption(placement);
    });
    assert.deepEqual(saved.action, { type: 'database.rowProperty.placement', placement });
    if (await visibilityPopover.isVisible()) await closeRowPropertySettings();
    return saved.data;
  };
  const detailsPlacement = await saveRowPlacement('details');
  assert.equal(detailsPlacement.rowPropertyPlacement, 'details');
  assert.deepEqual(detailsPlacement.rowPropertySections, sectionLayout);
  assert.deepEqual(detailsPlacement.rowPinnedProperties, ['internalNote']);
  assert.deepEqual(detailsPlacement.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  await rowDetailsToggle().waitFor();
  if (await rowDetailsPanel().isVisible()) await closeRowDetails();
  await rowPropertyField('details').waitFor({ state: 'hidden' });
  await pinnedProperty('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  await rowPeekBody.getByText(layoutBodyText, { exact: true }).waitFor();
  await openRowDetails();
  assert.equal(await rowDetailsPanel().locator('[data-row-pinned-properties], .qdb-row-body').count(), 0);
  await rowPeekBody.getByText(layoutBodyText, { exact: true }).waitFor();
  const detailsProperty = rowDetailsPanel().locator('.qdb-row-property[data-property-id="details"]');
  await detailsProperty.getByText('이제 채워진 내역', { exact: true }).waitFor();
  assert.deepEqual(await rowDetailsPanel().locator('section[data-row-property-section]').evaluateAll(
    (sections) => sections.map((section) => section.getAttribute('data-row-property-section')),
  ), [reviewSectionId, workingSectionId]);
  await rowPropertyField('budget').waitFor({ state: 'hidden' });
  await rowDetailsPanel().locator('button[data-row-hidden-properties]').click();
  await rowSection(workingSectionId).locator('[data-property-id="budget"]').waitFor();
  await detailsProperty.locator('.qdb-cell-trigger').click();
  const detailsPlacementInput = detailsProperty.getByRole('textbox', { name: '작업 내역', exact: true });
  const updatedDetailsPlacementValue = '상세 패널에서 수정한 내역';
  await detailsPlacementInput.fill(updatedDetailsPlacementValue);
  const savedDetailsPlacementValue = await visibilityAction('row.update', () => detailsPlacementInput.press('Enter'));
  assert.deepEqual(trackedRowUpdate(savedDetailsPlacementValue.action), {
    type: 'row.update', id: 'visibility-empty', cells: { details: updatedDetailsPlacementValue },
  });
  await detailsProperty.getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  await screenshot('row-properties-details-peek', visibilityPage);
  await visibilityPage.keyboard.press('Escape');
  await rowDetailsPanel().waitFor({ state: 'hidden' });
  assert.equal(await visibilityDetail.isVisible(), true);
  assert.equal(await rowDetailsToggle().getAttribute('aria-expanded'), 'false');
  await closeVisibilityRow();
  assert.deepEqual(await visibilityRow('visibility-empty').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);

  stage = 'Details placement persists on other rows and full pages';
  await visibilityPage.reload();
  assert.equal((await visibilityGet()).rowPropertyPlacement, 'details');
  await showVisibilityRow('visibility-filled');
  await pinnedProperty('internalNote').getByText('채워진 내부 기록', { exact: true }).waitFor();
  await openRowDetails();
  await rowDetailsPanel().getByText('업무가 시작됨', { exact: true }).waitFor();
  await rowDetailsPanel().getByText('0', { exact: true }).waitFor();
  await openRowSectionSettings();
  assert.equal(await rowPlacementSelect.inputValue(), 'details');
  await closeRowPropertySettings();
  await closeRowDetails();
  await closeVisibilityRow();

  await showVisibilityRow('visibility-empty');
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  await visibilityPage.locator('.document-page').getByText(layoutBodyText, { exact: true }).waitFor();
  await pinnedProperty('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  await openRowDetails();
  await rowDetailsPanel().getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  await screenshot('row-properties-details-page', visibilityPage);

  stage = 'narrow row page details respect the sidebar drawer';
  const desktopDetailsViewport = visibilityPage.viewportSize();
  assert.ok(desktopDetailsViewport);
  await visibilityPage.setViewportSize({ width: 360, height: 840 });
  const narrowDetailsNavigation = visibilityPage.getByRole('button', { name: t('dbx.navigation'), exact: true });
  await narrowDetailsNavigation.waitFor();
  assert.equal(await narrowDetailsNavigation.getAttribute('aria-expanded'), 'false');
  await visibilityPage.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? Infinity) <= 1,
  );
  await narrowDetailsNavigation.click();
  await visibilityPage.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().left ?? -Infinity) >= 0,
  );
  assert.equal(await narrowDetailsNavigation.getAttribute('aria-expanded'), 'true');
  await visibilityPage.getByRole('button', { name: t('dbx.closeNavigation'), exact: true })
    .click({ position: { x: 334, y: 100 } });
  assert.equal(await narrowDetailsNavigation.getAttribute('aria-expanded'), 'false');
  await visibilityPage.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? Infinity) <= 1,
  );
  await rowDetailsPanel().getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  assert.ok(await rowDetailsPanel().evaluate((panel) => {
    const { left, right, width } = panel.getBoundingClientRect();
    return width >= 280 && left >= -1 && right <= window.innerWidth + 1;
  }));
  await screenshot('row-properties-details-narrow', visibilityPage);
  await visibilityPage.setViewportSize(desktopDetailsViewport);

  stage = 'view-only Details open and returning to main retains fields';
  await readVisibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await showVisibilityRow('visibility-empty', readVisibilityPage);
  await pinnedProperty('internalNote', readVisibilityPage).getByText(updatedPinnedNote, { exact: true }).waitFor();
  await openRowDetails(readVisibilityPage);
  await rowDetailsPanel(readVisibilityPage).getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  assert.equal(await rowVisibilitySettingsButton(readVisibilityPage).count(), 0);
  assert.equal(await rowDetailsPanel(readVisibilityPage).locator('.qdb-cell-trigger').count(), 0);

  const mainPlacement = await saveRowPlacement('main');
  assert.equal(mainPlacement.rowPropertyPlacement, undefined);
  assert.deepEqual(mainPlacement.rowPropertySections, sectionLayout);
  assert.deepEqual(mainPlacement.rowPinnedProperties, ['internalNote']);
  assert.deepEqual(mainPlacement.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  await rowDetailsToggle().waitFor({ state: 'hidden' });
  await rowDetailsPanel().waitFor({ state: 'hidden' });
  await rowSection(workingSectionId).getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  await visibilityPage.locator('.document-page').getByText(layoutBodyText, { exact: true }).waitFor();
  await pinnedProperty('internalNote').getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.deepEqual((await setRowPin('internalNote', false)).rowPinnedProperties ?? [], []);
  await closeRowPropertySettings();
  console.log('Verified: Details placement, pins and body, real property edits, reload and other rows, full/narrow pages, and read-only access');

  stage = 'row page width and icons follow database Page settings';
  const widthSiblingPageId = (await visibilityGet()).rows.find(({ id }) => id === 'visibility-filled')?.pageId;
  assert.ok(widthSiblingPageId);
  assert.deepEqual((await setRowPin('internalNote', true)).rowPinnedProperties, ['internalNote']);
  await closeRowPropertySettings();
  const rowPageSettingsButton = (current = visibilityPage) => current.locator('button[data-row-page-settings-action]');
  const openRowPageSettings = async () => {
    if (!(await visibilityPopover.isVisible())) await rowPageSettingsButton().click();
    await visibilityPopover.waitFor();
  };
  const rowPageWidthSelect = visibilityPopover.locator('[data-row-page-width]');
  const databaseWidthToggle = visibilityPopover.locator('[data-row-page-full-width-default]');
  const propertyIconsToggle = visibilityPopover.locator('[data-row-page-property-icons]');
  const saveRowPageOption = async (option: 'fullWidth' | 'hidePropertyIcons', value: boolean) => {
    await openRowPageSettings();
    const saved = await visibilityAction('database.rowPage.options', () => option === 'fullWidth'
      ? databaseWidthToggle.setChecked(value)
      : propertyIconsToggle.setChecked(!value));
    assert.equal(saved.action.type, 'database.rowPage.options');
    assert.equal(saved.action.patch[option], value);
    await closeRowPropertySettings();
    return saved.data.rowPageOptions;
  };
  const savePageWidthOverride = async (choice: 'standard' | 'inherit', expected: boolean | null) => {
    await openRowPageSettings();
    const saved = await visibilityAction('row.pageWidth', async () => {
      await rowPageWidthSelect.selectOption(choice);
    });
    assert.deepEqual(saved.action, { type: 'row.pageWidth', id: 'visibility-empty', rowFullWidth: expected });
    assert.equal(saved.data.rows.find(({ id }) => id === 'visibility-empty')?.pageFullWidth, expected ?? undefined);
    await closeRowPropertySettings();
  };
  const rowArticleSelector = '.document-page > .page';
  const rowArticleWidth = (current = visibilityPage) => current.locator(rowArticleSelector)
    .evaluate((article) => article.getBoundingClientRect().width);
  const waitForRowArticleWidth = (min: number, max: number, current = visibilityPage) =>
    current.waitForFunction(({ selector, min, max }) => {
      const width = document.querySelector(selector)?.getBoundingClientRect().width ?? 0;
      return width >= min && width <= max;
    }, { selector: rowArticleSelector, min, max });
  const regularPagePropertyIcon = () => rowPropertyField('details').locator('[data-row-property-icon="details"]');
  const pinnedPagePropertyIcon = () => pinnedProperty('internalNote').locator('[data-row-property-icon="internalNote"]');
  await regularPagePropertyIcon().waitFor();
  await pinnedPagePropertyIcon().waitFor();
  const standardRowArticleWidth = await rowArticleWidth();
  await screenshot('row-page-standard-width-icons', visibilityPage);
  assert.deepEqual(await saveRowPageOption('fullWidth', true), { fullWidth: true });
  await waitForRowArticleWidth(standardRowArticleWidth + 120, desktopDetailsViewport.width);
  const fullRowArticleWidth = await rowArticleWidth();
  assert.deepEqual(await saveRowPageOption('hidePropertyIcons', true), { fullWidth: true, hidePropertyIcons: true });
  await regularPagePropertyIcon().waitFor({ state: 'detached' });
  await pinnedPagePropertyIcon().waitFor({ state: 'detached' });
  await screenshot('row-page-full-width-no-icons', visibilityPage);

  stage = 'row page icon preference includes regular Details and pinned properties';
  assert.equal((await saveRowPlacement('details')).rowPropertyPlacement, 'details');
  await openRowDetails();
  await rowDetailsPanel().getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  assert.equal(await rowDetailsPanel().locator('[data-row-property-icon="details"]').count(), 0);
  assert.equal(await pinnedPagePropertyIcon().count(), 0);
  assert.deepEqual(await saveRowPageOption('hidePropertyIcons', false), { fullWidth: true });
  await rowDetailsPanel().locator('[data-row-property-icon="details"]').waitFor();
  await pinnedPagePropertyIcon().waitFor();
  await closeRowDetails();
  assert.equal((await saveRowPlacement('main')).rowPropertyPlacement, undefined);
  await rowDetailsToggle().waitFor({ state: 'hidden' });
  await waitForRowArticleWidth(fullRowArticleWidth - 2, fullRowArticleWidth + 2);

  await visibilityPage.setViewportSize({ width: 360, height: 840 });
  await visibilityPage.getByRole('button', { name: t('dbx.navigation'), exact: true }).waitFor();
  await visibilityPage.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? Infinity) <= 1,
  );
  await waitForRowArticleWidth(330, 361);
  assert.ok(await visibilityPage.locator(rowArticleSelector).evaluate((article) => {
    const { left, right } = article.getBoundingClientRect();
    return left >= -1 && right <= window.innerWidth + 1;
  }));
  await screenshot('row-page-full-width-narrow', visibilityPage);
  await visibilityPage.setViewportSize(desktopDetailsViewport);

  stage = 'row-specific standard width overrides the inherited wider page';
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await visibilityRow('visibility-empty').waitFor();
  assert.deepEqual(await visibilityRow('visibility-empty').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);
  await showVisibilityRow('visibility-empty');
  const peekFrameWidth = (await visibilityDetail.boundingBox())?.width;
  assert.ok(peekFrameWidth);
  const peekGutter = () => visibilityDetail.locator('.qdb-row-scroll').evaluate(
    (scroll) => parseFloat(getComputedStyle(scroll).paddingInlineStart),
  );
  assert.equal(await peekGutter(), 24);
  await savePageWidthOverride('standard', false);
  assert.ok(await peekGutter() > 24);
  assert.ok(Math.abs(((await visibilityDetail.boundingBox())?.width ?? 0) - peekFrameWidth) < 2);
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  await waitForRowArticleWidth(standardRowArticleWidth - 2, standardRowArticleWidth + 2);
  await visibilityPage.goto(`${origin}/${widthSiblingPageId}`);
  await rowSection(workingSectionId).getByText('업무가 시작됨', { exact: true }).waitFor();
  await waitForRowArticleWidth(fullRowArticleWidth - 2, fullRowArticleWidth + 2);
  assert.equal((await visibilityGet()).rows.find(({ id }) => id === 'visibility-filled')?.pageFullWidth, undefined);
  await visibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await waitForRowArticleWidth(standardRowArticleWidth - 2, standardRowArticleWidth + 2);
  await openRowPageSettings();
  assert.equal(await rowPageWidthSelect.inputValue(), 'standard');
  await closeRowPropertySettings();
  await savePageWidthOverride('inherit', null);
  await waitForRowArticleWidth(fullRowArticleWidth - 2, fullRowArticleWidth + 2);

  stage = 'Page settings distinguish item editing from layout configuration';
  await mutate({ type: 'database.lock', scope: 'everyone', locked: true }, visibilitySource.id);
  await visibilityPage.reload();
  await openRowPageSettings();
  assert.equal(await rowPageWidthSelect.isEnabled(), true);
  assert.equal(await databaseWidthToggle.count(), 0);
  assert.equal(await propertyIconsToggle.count(), 0);
  assert.equal(await rowVisibilitySettingsButton().count(), 0);
  await closeRowPropertySettings();
  await savePageWidthOverride('standard', false);
  await waitForRowArticleWidth(standardRowArticleWidth - 2, standardRowArticleWidth + 2);
  await savePageWidthOverride('inherit', null);
  await waitForRowArticleWidth(fullRowArticleWidth - 2, fullRowArticleWidth + 2);
  await mutate({ type: 'database.lock', scope: 'everyone', locked: false }, visibilitySource.id);
  await visibilityPage.reload();

  await readVisibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await pinnedProperty('internalNote', readVisibilityPage).getByText(updatedPinnedNote, { exact: true }).waitFor();
  await waitForRowArticleWidth(fullRowArticleWidth - 2, fullRowArticleWidth + 2, readVisibilityPage);
  assert.equal(await rowPageSettingsButton(readVisibilityPage).count(), 0);
  assert.deepEqual(await saveRowPageOption('fullWidth', false), undefined);
  await waitForRowArticleWidth(standardRowArticleWidth - 2, standardRowArticleWidth + 2);
  assert.deepEqual((await setRowPin('internalNote', false)).rowPinnedProperties ?? [], []);
  await closeRowPropertySettings();
  console.log('Verified: row page width defaults and overrides, actual full/standard geometry, property icons, and permissions');

  stage = 'standalone row property modules use Main and Details independently of sections';
  const rowModuleSelect = (id: string) => visibilityPopover.locator(`select[data-row-property-module-placement="${id}"]`);
  type RowModuleArea = 'main' | 'details';
  const rowModule = (id: string, area: RowModuleArea, current = visibilityPage) =>
    current.locator(`[data-row-property-module="${id}"][data-row-property-module-area="${area}"]`);
  const shownModules = (area: RowModuleArea, current = visibilityPage) => current
    .locator(`[data-row-property-module][data-row-property-module-area="${area}"]`)
    .evaluateAll((modules) => modules.map((module) => module.getAttribute('data-row-property-module')));
  const setRowModule = async (propertyId: string, area: RowModuleArea | null) => {
    await openRowPageSettings();
    const choice = area ?? 'group';
    const saved = await visibilityAction('database.rowProperty.module', async () => {
      await rowModuleSelect(propertyId).selectOption(choice);
    });
    assert.deepEqual(saved.action, { type: 'database.rowProperty.module', operation: { type: 'set', propertyId, area } });
    assert.equal(await rowModuleSelect(propertyId).inputValue(), choice);
    return saved.data;
  };
  assert.deepEqual((await setRowModule('details', 'main')).rowPropertyModules, [{ propertyId: 'details', area: 'main' }]);
  await setRowModule('budget', 'main');
  const initialModules = await setRowModule('internalNote', 'details');
  assert.deepEqual(initialModules.rowPropertyModules, [
    { propertyId: 'details', area: 'main' }, { propertyId: 'budget', area: 'main' },
    { propertyId: 'internalNote', area: 'details' },
  ]);
  assert.equal(initialModules.rowPropertyPlacement, undefined);
  assert.deepEqual(initialModules.rowPropertySections, sectionLayout);
  assert.deepEqual(initialModules.rowPropertyOrder, expectedRowPropertyOrder);
  assert.deepEqual(initialModules.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  const budgetModuleUp = visibilityPopover.locator('button[data-row-property-module-move-up="budget"]');
  const movedModule = await visibilityAction('database.rowProperty.module', () => budgetModuleUp.press('Enter'));
  assert.deepEqual(movedModule.action, {
    type: 'database.rowProperty.module',
    operation: { type: 'move', propertyId: 'budget', targetId: 'details', position: 'before' },
  });
  assert.deepEqual(movedModule.data.rowPropertyModules?.filter(({ area }) => area === 'main').map(({ propertyId }) => propertyId),
    ['budget', 'details']);
  await screenshot('row-property-modules-settings', visibilityPage);
  await closeRowPropertySettings();
  await rowModule('budget', 'main').waitFor();
  await rowModule('details', 'main').getByText(updatedDetailsPlacementValue, { exact: true }).waitFor();
  assert.deepEqual(await shownModules('main'), ['budget', 'details']);
  assert.deepEqual(await shownSectionFields(reviewSectionId), ['confirmed']);
  await rowDetailsToggle().waitFor();
  if (await rowDetailsPanel().isVisible()) await closeRowDetails();
  await openRowDetails();
  await rowModule('internalNote', 'details').getByText(updatedPinnedNote, { exact: true }).waitFor();
  assert.equal(await rowDetailsPanel().locator('[data-row-property-section]').count(), 0);
  await visibilityPage.locator('.document-page').getByText(layoutBodyText, { exact: true }).waitFor();

  const editModuleText = async (propertyId: string, area: RowModuleArea, name: string, value: string) => {
    const module = rowModule(propertyId, area);
    await module.locator('.qdb-cell-trigger').click();
    const input = module.getByRole('textbox', { name, exact: true });
    await input.fill(value);
    const saved = await visibilityAction('row.update', () => input.press('Enter'));
    assert.deepEqual(trackedRowUpdate(saved.action), { type: 'row.update', id: 'visibility-empty', cells: { [propertyId]: value } });
    await module.getByText(value, { exact: true }).waitFor();
  };
  const updatedStandaloneDetails = '본문 속성 모듈에서 수정한 내역';
  const updatedStandaloneNote = '세부 정보 속성 모듈에서 수정한 기록';
  await editModuleText('details', 'main', '작업 내역', updatedStandaloneDetails);
  await editModuleText('internalNote', 'details', '내부 기록', updatedStandaloneNote);
  const noteModule = rowModule('internalNote', 'details');
  await noteModule.locator('.qdb-cell-trigger').focus();
  const undoStandalone = await visibilityAction('row.history', () => visibilityPage.keyboard.press('ControlOrMeta+z'));
  assert.ok(undoStandalone.action.type === 'row.history' && undoStandalone.action.direction === 'undo');
  await noteModule.getByText(updatedPinnedNote, { exact: true }).waitFor();
  const redoStandalone = await visibilityAction('row.history', () => visibilityPage.keyboard.press('ControlOrMeta+Shift+z'));
  assert.ok(redoStandalone.action.type === 'row.history' && redoStandalone.action.direction === 'redo');
  await noteModule.getByText(updatedStandaloneNote, { exact: true }).waitFor();
  const relocatedModule = await setRowModule('budget', 'details');
  assert.deepEqual(relocatedModule.rowPropertyModules, [
    { propertyId: 'details', area: 'main' }, { propertyId: 'internalNote', area: 'details' },
    { propertyId: 'budget', area: 'details' },
  ]);
  await closeRowPropertySettings();
  await rowModule('budget', 'main').waitFor({ state: 'detached' });
  await rowModule('budget', 'details').waitFor();
  assert.deepEqual(await shownModules('details'), ['internalNote', 'budget']);
  await screenshot('row-property-modules-main-details', visibilityPage);

  stage = 'standalone modules persist across views, rows and permissions';
  await visibilityPage.reload();
  await rowModule('details', 'main').getByText(updatedStandaloneDetails, { exact: true }).waitFor();
  await openRowDetails();
  await rowModule('internalNote', 'details').getByText(updatedStandaloneNote, { exact: true }).waitFor();
  assert.deepEqual((await visibilityGet()).rowPropertyModules, relocatedModule.rowPropertyModules);
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await visibilityRow('visibility-empty').getByText(updatedStandaloneDetails, { exact: true }).waitFor();
  assert.deepEqual(await visibilityRow('visibility-empty').locator('td[data-property-id]').evaluateAll(
    (cells) => cells.map((cell) => cell.getAttribute('data-property-id')),
  ), ['title', ...visibilityProperties.map(({ id }) => id)]);
  await showVisibilityRow('visibility-filled');
  await rowModule('details', 'main').getByText('업무가 시작됨', { exact: true }).waitFor();
  await openRowDetails();
  await rowModule('internalNote', 'details').getByText('채워진 내부 기록', { exact: true }).waitFor();
  await rowModule('budget', 'details').getByText('0', { exact: true }).waitFor();
  await hiddenPropertiesToggle().click();
  await rowSection(reviewSectionId).locator('[data-property-id="confirmed"]').waitFor();
  for (const propertyId of ['details', 'internalNote', 'budget']) {
    assert.equal(await visibilityDetail.locator(`.qdb-row-property[data-property-id="${propertyId}"]`).count(), 1);
    assert.equal(await visibilityDetail.locator(`[data-row-property-section] [data-property-id="${propertyId}"]`).count(), 0);
  }
  await readVisibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await rowModule('details', 'main', readVisibilityPage).getByText(updatedStandaloneDetails, { exact: true }).waitFor();
  await openRowDetails(readVisibilityPage);
  await rowModule('internalNote', 'details', readVisibilityPage).getByText(updatedStandaloneNote, { exact: true }).waitFor();
  assert.equal(await rowPageSettingsButton(readVisibilityPage).count(), 0);
  assert.equal(await readVisibilityPage.locator('[data-row-property-module] .qdb-cell-trigger').count(), 0);

  stage = 'clearing standalone placement restores original sections and visibility';
  await visibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await rowModule('details', 'main').getByText(updatedStandaloneDetails, { exact: true }).waitFor();
  const pinnedModule = await setRowPin('budget', true);
  assert.deepEqual(pinnedModule.rowPinnedProperties, ['budget']);
  assert.deepEqual(pinnedModule.rowPropertyModules, relocatedModule.rowPropertyModules?.filter(({ propertyId }) => propertyId !== 'budget'));
  await closeRowPropertySettings();
  await pinnedProperty('budget').waitFor();
  assert.equal(await rowModule('budget', 'details').count(), 0);
  const unpinnedModule = await setRowModule('budget', 'details');
  assert.deepEqual(unpinnedModule.rowPinnedProperties ?? [], []);
  assert.deepEqual(unpinnedModule.rowPropertyModules, relocatedModule.rowPropertyModules);
  await pinnedProperty('budget').waitFor({ state: 'detached' });
  await setRowModule('details', null);
  await setRowModule('budget', null);
  const returnedModules = await setRowModule('internalNote', null);
  assert.deepEqual(returnedModules.rowPropertyModules ?? [], []);
  assert.deepEqual(returnedModules.rowPropertySections, sectionLayout);
  assert.deepEqual(returnedModules.rowPropertyOrder, expectedRowPropertyOrder);
  assert.deepEqual(returnedModules.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  await closeRowPropertySettings();
  await rowDetailsToggle().waitFor({ state: 'hidden' });
  await rowSection(workingSectionId).getByText(updatedStandaloneDetails, { exact: true }).waitFor();
  await rowSection(workingSectionId).locator('[data-property-id="budget"]').waitFor({ state: 'hidden' });
  await rowSection(reviewSectionId).locator('[data-property-id="internalNote"]').waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle().click();
  await rowSection(workingSectionId).locator('[data-property-id="budget"]').waitFor();
  await rowSection(reviewSectionId).getByText(updatedStandaloneNote, { exact: true }).waitFor();
  await hiddenPropertiesToggle().click();
  console.log('Verified: standalone modules in Main and Details, property edits, reordering, pin replacement, and restored sections');

  stage = 'section deletion merges properties and restores the final flat order';
  await openRowSectionSettings();
  const firstSectionDeletion = await removeRowSection(reviewSectionId);
  assert.deepEqual(firstSectionDeletion.rowPropertySections, [
    { id: workingSectionId, name: workingSectionName, propertyIds: ['confirmed', 'internalNote', 'budget', 'details'] },
  ]);
  const temporarySection = await addRowSection('임시 정보');
  await assignRowSection('budget', temporarySection.id);
  const laterSectionDeletion = await removeRowSection(temporarySection.id);
  const restoredFlatOrder = ['confirmed', 'internalNote', 'details', 'budget'];
  assert.deepEqual(laterSectionDeletion.rowPropertySections, [
    { id: workingSectionId, name: workingSectionName, propertyIds: restoredFlatOrder },
  ]);
  const finalSectionDeletion = await removeRowSection(workingSectionId);
  assert.deepEqual(finalSectionDeletion.rowPropertySections ?? [], []);
  assert.deepEqual(finalSectionDeletion.rowPropertyOrder, restoredFlatOrder);
  assert.deepEqual(finalSectionDeletion.rowPropertyVisibility, persistedRowVisibility.rowPropertyVisibility);
  await closeRowPropertySettings();
  await rowSection(workingSectionId).waitFor({ state: 'hidden' });
  assert.deepEqual(await displayedRowPropertyOrder(), ['confirmed', 'details']);
  await hiddenPropertiesToggle().click();
  await rowPropertyField('internalNote').getByText(updatedStandaloneNote, { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), restoredFlatOrder);
  console.log('Verified: row section assignment and ordering, local collapse, pin membership, full-page/read-only access, and deletion');

  stage = 'item layout can be configured from an empty database';
  const emptyLayoutSource = await create('빈 데이터베이스의 항목 레이아웃');
  const emptyLayoutEndpoint = `/api/database/${emptyLayoutSource.id}`;
  const emptyLayoutGet = () => request<DbData>(owner, emptyLayoutEndpoint);
  await mutate({
    type: 'property.add',
    property: { id: 'layoutMemo', name: '레이아웃 메모', type: 'text' },
  }, emptyLayoutSource.id);
  const emptyLayoutPage = await owner.newPage();
  emptyLayoutPage.setDefaultTimeout(15000);
  emptyLayoutPage.on('pageerror', (error) => errors.push(error.message));
  const layoutViewSettings = (current = visibilityPage) => current.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  const layoutOpener = (current = visibilityPage) => layoutViewSettings(current).locator('button[data-row-layout-open]');
  const layoutDialog = (current = visibilityPage) => current.getByRole('dialog', { name: '항목 레이아웃', exact: true })
    .and(current.locator('dialog[data-row-layout-dialog]'));
  const layoutSettings = (current = visibilityPage) => layoutDialog(current).locator('[data-row-layout-settings-only]');
  const openDatabaseLayout = async (current = visibilityPage) => {
    assert.equal(await current.locator('.qdb-tools [data-row-layout-open]').count(), 0);
    await current.locator('.qdb-tools [data-database-tool="settings"]').click();
    await layoutViewSettings(current).locator('[data-view-settings-section="layout"]').click();
    await layoutOpener(current).and(current.getByRole('button', { name: '항목 레이아웃', exact: true })).click();
    await layoutSettings(current).waitFor();
  };
  const layoutReset = (current = visibilityPage) => layoutSettings(current).locator('button[data-row-reset-layout]');
  const closeDatabaseLayout = async (current = visibilityPage) => {
    await current.keyboard.press('Escape');
    await layoutDialog(current).waitFor({ state: 'hidden' });
    await layoutOpener(current).and(current.locator(':focus')).waitFor();
    await layoutViewSettings(current).getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
    await layoutViewSettings(current).waitFor({ state: 'hidden' });
  };
  await emptyLayoutPage.goto(`${origin}/${emptyLayoutSource.id}`);
  const emptyLayoutAddRow = emptyLayoutPage.locator('.qdb-table .qdb-add-row');
  await emptyLayoutAddRow.waitFor();
  await openDatabaseLayout(emptyLayoutPage);
  assert.deepEqual((await emptyLayoutGet()).rows, []);
  assert.equal(await layoutSettings(emptyLayoutPage).locator('[data-row-page-width], .qdb-cell-trigger').count(), 0);
  assert.equal(await layoutReset(emptyLayoutPage).count(), 0);
  const emptyLayoutWidth = layoutSettings(emptyLayoutPage).locator('[data-row-page-full-width-default]');
  const emptyLayoutIcons = layoutSettings(emptyLayoutPage).locator('[data-row-page-property-icons]');
  const configuredEmptyWidth = await groupAction('database.rowPage.options', () => emptyLayoutWidth.check(),
    emptyLayoutPage, emptyLayoutEndpoint);
  assert.deepEqual(configuredEmptyWidth.action, { type: 'database.rowPage.options', patch: { fullWidth: true } });
  const configuredEmptyIcons = await groupAction('database.rowPage.options', () => emptyLayoutIcons.uncheck(),
    emptyLayoutPage, emptyLayoutEndpoint);
  assert.deepEqual(configuredEmptyIcons.action, { type: 'database.rowPage.options', patch: { hidePropertyIcons: true } });
  assert.deepEqual(configuredEmptyIcons.data.rowPageOptions, { fullWidth: true, hidePropertyIcons: true });
  assert.deepEqual(configuredEmptyIcons.data.rows, []);
  const emptyLayoutMemoVisibility = layoutSettings(emptyLayoutPage).locator('[data-row-property-visibility="layoutMemo"]');
  const configuredEmptyVisibility = await groupAction('database.propertyVisibility', async () => {
    await emptyLayoutMemoVisibility.selectOption('hideIfEmpty');
  }, emptyLayoutPage, emptyLayoutEndpoint);
  assert.deepEqual(configuredEmptyVisibility.data.rowPropertyVisibility, { layoutMemo: 'hideIfEmpty' });
  assert.deepEqual(configuredEmptyVisibility.data.rows, []);
  await screenshot('row-layout-empty-database', emptyLayoutPage);
  await closeDatabaseLayout(emptyLayoutPage);
  await emptyLayoutPage.reload();
  await openDatabaseLayout(emptyLayoutPage);
  assert.equal(await emptyLayoutWidth.isChecked(), true);
  assert.equal(await emptyLayoutIcons.isChecked(), false);
  assert.equal(await emptyLayoutMemoVisibility.inputValue(), 'hideIfEmpty');
  await layoutReset(emptyLayoutPage).waitFor();
  assert.deepEqual((await emptyLayoutGet()).rows, []);
  await closeDatabaseLayout(emptyLayoutPage);
  const firstLayoutRow = await groupAction('row.add', () => emptyLayoutAddRow.click(), emptyLayoutPage, emptyLayoutEndpoint);
  assert.equal(firstLayoutRow.action.type, 'row.add');
  assert.equal(firstLayoutRow.data.rows.length, 1);
  assert.equal(firstLayoutRow.data.rows[0]?.pageFullWidth, undefined);
  const emptyLayoutRowDetail = emptyLayoutPage.locator('.qdb-row-detail');
  if (!(await emptyLayoutRowDetail.isVisible())) await showVisibilityRow(firstLayoutRow.action.row.id, emptyLayoutPage);
  await emptyLayoutRowDetail.locator('[data-row-full-width]').waitFor();
  await rowPropertyField('layoutMemo', emptyLayoutPage).waitFor({ state: 'hidden' });
  await hiddenPropertiesToggle(emptyLayoutPage).click();
  await rowPropertyField('layoutMemo', emptyLayoutPage).waitFor();
  assert.equal(await emptyLayoutRowDetail.locator('[data-row-property-icon="layoutMemo"]').count(), 0);
  await emptyLayoutPage.close();
  console.log('Verified: direct item layout stays row-free, persists through reload, and applies to the first real row');

  stage = 'item layout reset is explicit, atomic, and preserves existing rows';
  const resetLayoutFields = [
    'rowPropertyVisibility', 'rowPropertyOrder', 'rowPinnedProperties', 'rowPropertySections',
    'rowPropertyPlacement', 'rowPropertyModules', 'rowPageOptions', 'rowLayoutTabs',
  ] as const satisfies readonly (keyof DbData)[];
  const resetSectionId = 'layout-reset-section';
  for (const action of [
    { type: 'database.rowProperty.section', operation: { type: 'add', id: resetSectionId, name: '초기화할 그룹' } },
    { type: 'database.rowProperty.pin', propertyId: 'confirmed', pinned: true },
    { type: 'database.rowProperty.placement', placement: 'details' },
    { type: 'database.rowProperty.module', operation: { type: 'set', propertyId: 'internalNote', area: 'main' } },
    { type: 'database.rowPage.options', patch: { fullWidth: true, hidePropertyIcons: true } },
    { type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } },
    { type: 'row.pageWidth', id: 'visibility-empty', rowFullWidth: true },
  ] satisfies DbMutation[]) {
    await mutate(action, visibilitySource.id);
  }
  await mutate({ type: 'database.lock', scope: 'everyone', locked: true }, visibilitySource.id);
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await visibilityRow('visibility-empty').waitFor();
  await visibilityPage.locator('.qdb-tools [data-database-tool="settings"]').click();
  await layoutViewSettings().locator('[data-database-lock-status]').waitFor();
  assert.equal(await layoutViewSettings().locator('[data-view-settings-section="layout"]').count(), 0);
  await layoutViewSettings().getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await mutate({ type: 'database.lock', scope: 'everyone', locked: false }, visibilitySource.id);
  await readVisibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await visibilityRow('visibility-empty', readVisibilityPage).waitFor();
  await readVisibilityPage.locator('.qdb-tools [data-database-tool="settings"]').click();
  await layoutViewSettings(readVisibilityPage).locator('[data-view-settings-section="layout"]').click();
  assert.equal(await layoutOpener(readVisibilityPage).count(), 0);
  await layoutViewSettings(readVisibilityPage).getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await visibilityPage.reload();

  const beforeLayoutReset = await visibilityGet();
  for (const field of resetLayoutFields) assert.ok(beforeLayoutReset[field], `Configured fixture must have ${field}`);
  let layoutResetRequests = 0;
  visibilityPage.on('request', (request) => {
    if (request.url() === `${origin}${visibilityEndpoint}/mutate` && request.method() === 'POST' &&
        (request.postDataJSON() as DbMutation).type === 'database.rowLayout.reset') layoutResetRequests += 1;
  });
  await openDatabaseLayout();
  assert.equal(await layoutSettings().locator('[data-row-page-width]').count(), 0);
  await layoutReset().click();
  const confirmLayoutReset = layoutSettings().locator('button[data-row-reset-layout-confirm]');
  const cancelLayoutReset = layoutSettings().locator('button[data-row-reset-layout-cancel]');
  await confirmLayoutReset.scrollIntoViewIfNeeded();
  await screenshot('row-layout-reset-confirmation', visibilityPage);
  await visibilityPage.keyboard.press('Escape');
  await confirmLayoutReset.waitFor({ state: 'hidden' });
  await layoutReset().and(visibilityPage.locator(':focus')).waitFor();
  await layoutReset().click();
  await cancelLayoutReset.click();
  await confirmLayoutReset.waitFor({ state: 'hidden' });
  assert.equal(layoutResetRequests, 0);
  assert.deepEqual(await visibilityGet(), beforeLayoutReset);
  await layoutReset().click();
  const resetLayout = await visibilityAction('database.rowLayout.reset', () => confirmLayoutReset.click());
  assert.deepEqual(resetLayout.action, { type: 'database.rowLayout.reset' });
  assert.equal(layoutResetRequests, 1);
  assert.equal(resetLayout.data.revision, beforeLayoutReset.revision + 1);
  for (const field of resetLayoutFields) assert.equal(resetLayout.data[field], undefined, field);
  assert.deepEqual(resetLayout.data.schema, beforeLayoutReset.schema);
  assert.deepEqual(resetLayout.data.views, beforeLayoutReset.views);
  assert.deepEqual(resetLayout.data.rows, beforeLayoutReset.rows);
  assert.equal(resetLayout.data.rows.find(({ id }) => id === 'visibility-empty')?.pageFullWidth, true);
  await layoutReset().waitFor({ state: 'hidden' });
  await closeDatabaseLayout();
  await visibilityPage.reload();
  await openDatabaseLayout();
  assert.equal(await layoutSettings().locator('[data-row-page-full-width-default]').isChecked(), false);
  assert.equal(await layoutSettings().locator('[data-row-page-property-icons]').isChecked(), true);
  assert.equal(await layoutSettings().locator('[data-row-property-placement]').inputValue(), 'main');
  assert.equal(await layoutReset().count(), 0);
  await closeDatabaseLayout();
  await visibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await rowPropertyField('internalNote').getByText(updatedStandaloneNote, { exact: true }).waitFor();
  await visibilityPage.locator('[data-row-full-width]').waitFor();
  await visibilityPage.locator('.document-page').getByText(layoutBodyText, { exact: true }).waitFor();
  assert.deepEqual(await displayedRowPropertyOrder(), visibilityProperties.map(({ id }) => id));
  assert.equal(await rowDetailsToggle().count(), 0);
  assert.equal(await hiddenPropertiesToggle().count(), 0);
  assert.equal(await rowPropertyField('internalNote').locator('[data-row-property-icon]').count(), 1);
  console.log('Verified: cancel leaves layout untouched, reset is atomic, and row values, body and per-item width survive');

  stage = 'shared item-page tabs link to a real filtered database view';
  const tabSource = await create('항목 탭에 연결할 자료');
  const tabSourceData = await request<DbData>(owner, `/api/database/${tabSource.id}`);
  const tabSourceViewId = 'row-tab-filtered-view';
  for (const entry of [
    row('row-tab-visible', '탭에서 확인할 업무'),
    row('row-tab-excluded', '필터로 숨긴 업무'),
    row('row-tab-always-excluded', '연결 후에도 필터로 숨긴 업무'),
  ]) {
    await mutate({ type: 'row.add', row: entry }, tabSource.id);
  }
  await mutate({
    type: 'view.add',
    view: {
      ...tabSourceData.views[0], id: tabSourceViewId, name: '탭 전용 필터 보기',
      filters: [{ id: 'row-tab-filter', propertyId: 'title', operator: 'starts_with', value: '탭에서' }],
    },
  }, tabSource.id);
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await openDatabaseLayout();
  const pinForItemTabs = await visibilityAction('database.rowProperty.pin', () =>
    layoutSettings().locator('button[data-row-property-pin="internalNote"]').click());
  assert.deepEqual(pinForItemTabs.data.rowPinnedProperties, ['internalNote']);
  const rowTabSettings = layoutDialog().locator('[data-row-tab-settings]');
  const rowTabsMode = rowTabSettings.locator('[data-row-tabs-mode]');
  assert.equal(await rowTabsMode.isChecked(), false);
  const enabledRowTabs = await visibilityAction('database.rowLayout.tabs', () => rowTabsMode.check());
  assert.deepEqual(enabledRowTabs.action, { type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } });
  assert.deepEqual(enabledRowTabs.data.rowLayoutTabs, { enabled: true, tabs: [] });
  await rowTabSettings.locator('button[data-row-tab-add]').click();
  await rowTabSettings.locator('select[data-row-tab-source]').selectOption(tabSource.id);
  const sourceViewChoice = rowTabSettings.locator('select[data-row-tab-view]');
  await sourceViewChoice.locator(`option[value="${tabSourceViewId}"]`).waitFor({ state: 'attached' });
  await sourceViewChoice.selectOption(tabSourceViewId);
  const customRowTabName = '연결된 업무';
  await rowTabSettings.locator('input[data-row-tab-name]').fill(customRowTabName);
  const addedRowTab = await visibilityAction('database.rowLayout.tabs', () =>
    rowTabSettings.locator('button[data-row-tab-save]').click());
  assert.equal(addedRowTab.action.type, 'database.rowLayout.tabs');
  assert.equal(addedRowTab.action.operation.type, 'add');
  const expectedRowTab = { id: addedRowTab.action.operation.tab.id, name: customRowTabName, sourceId: tabSource.id, viewId: tabSourceViewId };
  assert.deepEqual(addedRowTab.action.operation.tab, expectedRowTab);
  assert.deepEqual(addedRowTab.data.rowLayoutTabs, { enabled: true, tabs: [expectedRowTab] });
  assert.deepEqual(addedRowTab.data.rows, resetLayout.data.rows);
  await rowTabSettings.locator(`[data-row-tab-setting="${expectedRowTab.id}"]`).waitFor();
  await screenshot('row-layout-tab-settings', visibilityPage);
  await closeDatabaseLayout();

  const rowLayoutTabs = (current = visibilityPage) => current.locator('[data-row-layout-tabs]');
  const rowLayoutTab = (name: string, current = visibilityPage) => rowLayoutTabs(current)
    .getByRole('tab', { name, exact: true });
  const contentTab = (current = visibilityPage) => rowLayoutTab(t('dbx.row.tabs.content'), current);
  const linkedRowTab = (current = visibilityPage) => rowLayoutTab(customRowTabName, current);
  const linkedRowTabEntries = (current = visibilityPage) => rowLayoutTabs(current)
    .locator('.qdb-table tbody tr[data-row-id]');
  const markPinnedHeading = async (marker: string) => {
    await pinnedHeader().waitFor();
    assert.ok(await pinnedHeader().evaluate((header) => {
      const tabList = document.querySelector('[data-row-layout-tabs] [role="tablist"]');
      return !!tabList && !header.closest('[role="tabpanel"]') &&
        !!(header.compareDocumentPosition(tabList) & Node.DOCUMENT_POSITION_FOLLOWING);
    }));
    await pinnedHeader().evaluate((header, value) => { header.setAttribute('data-e2e-pin-heading', value); }, marker);
  };
  const samePinnedHeading = (marker: string) =>
    pinnedHeader().and(visibilityPage.locator(`[data-e2e-pin-heading="${marker}"]`)).waitFor();
  const editPinnedNoteInTab = async (value: string) => {
    const note = pinnedProperty('internalNote');
    await note.locator('.qdb-cell-trigger').click();
    const input = note.getByRole('textbox', { name: '내부 기록', exact: true });
    await input.fill(value);
    const saved = await visibilityAction('row.update', () => input.press('Enter'));
    const update = trackedRowUpdate(saved.action);
    assert.deepEqual(update, { type: 'row.update', id: 'visibility-empty', cells: { internalNote: value } });
    await note.getByText(value, { exact: true }).waitFor();
    await linkedRowTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  };
  await showVisibilityRow('visibility-empty');
  await contentTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  await pinnedProperty('internalNote').getByText(updatedStandaloneNote, { exact: true }).waitFor();
  await markPinnedHeading('peek');
  await visibilityDetail.locator('[data-row-full-width]').waitFor();
  const tabContentBody = visibilityDetail.locator('.qdb-row-body');
  await tabContentBody.getByText(layoutBodyText, { exact: true }).waitFor();
  const contentEditor = tabContentBody.locator('.quilt-editable').first();
  await contentEditor.evaluate((element) => { element.setAttribute('data-e2e-tab-editor', 'retained'); });
  await contentEditor.click();
  await contentEditor.press('End');
  const tabDraftText = '탭 전환 뒤에도 유지되는 본문';
  await visibilityPage.keyboard.insertText(` ${tabDraftText}`);
  await contentTab().press('ArrowRight');
  await linkedRowTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  await linkedRowTab().and(visibilityPage.locator(':focus')).waitFor();
  await linkedRowTabEntries().filter({ hasText: '탭에서 확인할 업무' }).waitFor();
  assert.deepEqual(await linkedRowTabEntries().evaluateAll((rows) => rows.map((entry) => entry.getAttribute('data-row-id'))),
    ['row-tab-visible']);
  await samePinnedHeading('peek');
  const savedPeekTabPin = '연결 탭에서 편집한 고정 기록';
  await editPinnedNoteInTab(savedPeekTabPin);
  await samePinnedHeading('peek');
  await screenshot('row-layout-linked-tab-peek', visibilityPage);
  await linkedRowTab().press('Home');
  await samePinnedHeading('peek');
  await tabContentBody.getByText(tabDraftText).waitFor();
  await tabContentBody.locator('[data-e2e-tab-editor="retained"]').waitFor();
  await visibilityPage.waitForFunction(
    (saved) => document.querySelector('.qdb-row-body-status')?.textContent === saved,
    t('dbx.row.saved'),
  );
  await visibilityDetail.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await visibilityPage.waitForURL(`${origin}/${visibilityFullPageId}`);
  await contentTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  await visibilityPage.locator('.document-page').getByText(tabDraftText).waitFor();
  await pinnedProperty('internalNote').getByText(savedPeekTabPin, { exact: true }).waitFor();
  await markPinnedHeading('full');
  await linkedRowTab().click();
  await linkedRowTabEntries().filter({ hasText: '탭에서 확인할 업무' }).waitFor();
  await samePinnedHeading('full');
  const savedFullTabPin = '전체 페이지 연결 탭에서 편집한 고정 기록';
  await editPinnedNoteInTab(savedFullTabPin);
  await samePinnedHeading('full');
  await screenshot('row-layout-linked-tab-full-page', visibilityPage);
  await contentTab().click();
  await samePinnedHeading('full');

  stage = 'linked item-page tabs render live data without leaking private sources';
  await mutate({ type: 'row.update', id: 'row-tab-excluded', cells: { title: '탭에서 새로 일치하는 업무' } }, tabSource.id);
  await visibilityPage.reload();
  await contentTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  await linkedRowTab().click();
  await linkedRowTabEntries().filter({ hasText: '탭에서 새로 일치하는 업무' }).waitFor();
  assert.equal(await linkedRowTabEntries().count(), 2);
  await pinnedProperty('internalNote').getByText(savedFullTabPin, { exact: true }).waitFor();
  assert.deepEqual((await visibilityGet()).rowLayoutTabs, { enabled: true, tabs: [expectedRowTab] });
  await readVisibilityPage.goto(`${origin}/${visibilityFullPageId}`);
  await readVisibilityPage.locator('.document-page').getByText(tabDraftText).waitFor();
  assert.equal(await linkedRowTab(readVisibilityPage).count(), 0);
  const projectedRowTabLayout = await request<DbData>(member, visibilityEndpoint);
  assert.deepEqual(projectedRowTabLayout.rowLayoutTabs?.tabs ?? [], []);

  await request(owner, `/api/pages/${tabSource.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'view',
  });
  await readVisibilityPage.reload();
  await linkedRowTab(readVisibilityPage).click();
  await linkedRowTabEntries(readVisibilityPage).filter({ hasText: '탭에서 새로 일치하는 업무' }).waitFor();
  assert.equal(await linkedRowTabEntries(readVisibilityPage).count(), 2);
  assert.equal(await rowLayoutTabs(readVisibilityPage).locator('.qdb-table .qdb-cell-trigger').count(), 0);
  assert.equal(await rowPageSettingsButton(readVisibilityPage).count(), 0);
  await pinnedProperty('internalNote', readVisibilityPage).getByText(savedFullTabPin, { exact: true }).waitFor();
  assert.equal(await pinnedProperty('internalNote', readVisibilityPage).locator('.qdb-cell-trigger').count(), 0);

  stage = 'anonymous item-page tabs disappear when their source link is revoked';
  const tabHostLink = `${origin}/l/${visibilitySource.id}`;
  const tabLinkIndex = `${origin}/api/link-pages/${visibilitySource.id}/database-tabs`;
  const tabLinkDetails = `${tabLinkIndex}/${expectedRowTab.id}`;
  await request(owner, `/api/pages/${visibilitySource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const linkedItemGuestContext = await browser.newContext({ locale: 'ko-KR' });
  const linkedItemGuest = await linkedItemGuestContext.newPage();
  linkedItemGuest.setDefaultTimeout(15000);
  linkedItemGuest.on('pageerror', (error) => errors.push(error.message));
  const openLinkedGuestItem = async () => {
    await linkedItemGuest.goto(tabHostLink);
    await showVisibilityRow('visibility-empty', linkedItemGuest);
    await pinnedProperty('internalNote', linkedItemGuest).getByText(savedFullTabPin, { exact: true }).waitFor();
  };
  const assertPrivateGuestTab = async () => {
    const index = await linkedItemGuestContext.request.get(tabLinkIndex);
    assert.equal(index.ok(), true, await index.text());
    const responseText = await index.text();
    const deniedTab = await linkedItemGuestContext.request.get(tabLinkDetails);
    assert.equal(deniedTab.status(), 404);
    const deniedText = await deniedTab.text();
    for (const privateValue of [tabSource.id, tabSourceViewId, customRowTabName]) {
      assert.equal(responseText.includes(privateValue), false);
      assert.equal(deniedText.includes(privateValue), false);
    }
    assert.equal(await linkedRowTab(linkedItemGuest).count(), 0);
  };
  await openLinkedGuestItem();
  await assertPrivateGuestTab();
  await request(owner, `/api/pages/${tabSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  await openLinkedGuestItem();
  await linkedRowTab(linkedItemGuest).click();
  const guestTabGrid = linkedItemGuest.locator('[data-public-row-layout-view] .qdb-table');
  await guestTabGrid.getByText('탭에서 새로 일치하는 업무', { exact: true }).waitFor();
  assert.equal(await guestTabGrid.locator('tbody tr[data-row-id]').count(), 2);
  assert.equal(await guestTabGrid.locator('.qdb-cell-trigger, .qdb-add-row').count(), 0);
  assert.equal(await pinnedProperty('internalNote', linkedItemGuest).locator('.qdb-cell-trigger').count(), 0);
  const guestTabView = await linkedItemGuestContext.request.get(tabLinkDetails);
  assert.equal(guestTabView.ok(), true, await guestTabView.text());
  const guestTabData = (await guestTabView.json()) as { sourceId: string; data: DbData };
  assert.equal(guestTabData.sourceId, tabSource.id);
  assert.equal(guestTabData.data.permission, 'view');
  assert.deepEqual(guestTabData.data.views.map(({ id }) => id), [tabSourceViewId]);
  await screenshot('row-layout-linked-tab-anonymous', linkedItemGuest);

  stage = 'direct row share links show the same read-only tabs and react to revocation';
  const directLinkedGuest = await linkedItemGuestContext.newPage();
  directLinkedGuest.setDefaultTimeout(15000);
  directLinkedGuest.on('pageerror', (error) => errors.push(error.message));
  const directRowShareUrl = `${origin}/l/${visibilityFullPageId}`;
  await directLinkedGuest.goto(directRowShareUrl);
  await contentTab(directLinkedGuest).and(directLinkedGuest.locator('[aria-selected="true"]')).waitFor();
  await directLinkedGuest.locator('.link-page-document').getByText(tabDraftText).waitFor();
  await pinnedProperty('internalNote', directLinkedGuest).getByText(savedFullTabPin, { exact: true }).waitFor();
  await linkedRowTab(directLinkedGuest).click();
  const directGuestGrid = directLinkedGuest.locator('[data-public-row-layout-view] .qdb-table');
  await directGuestGrid.getByText('탭에서 새로 일치하는 업무', { exact: true }).waitFor();
  assert.equal(await directGuestGrid.locator('tbody tr[data-row-id]').count(), 2);
  assert.equal(await directGuestGrid.locator('.qdb-cell-trigger, .qdb-add-row').count(), 0);
  assert.equal(await pinnedProperty('internalNote', directLinkedGuest).locator('.qdb-cell-trigger').count(), 0);
  await pinnedProperty('internalNote', directLinkedGuest).getByText(savedFullTabPin, { exact: true }).waitFor();
  await screenshot('row-layout-linked-tab-direct-share', directLinkedGuest);

  await directLinkedGuest.bringToFront();
  await request(owner, `/api/pages/${tabSource.id}/sharing`, 'PUT', { access: 'restricted', permission: 'view' });
  await linkedRowTab(directLinkedGuest).waitFor({ state: 'hidden' });
  await directGuestGrid.waitFor({ state: 'hidden' });
  assert.equal(directLinkedGuest.url(), directRowShareUrl);
  await contentTab(directLinkedGuest).and(directLinkedGuest.locator('[aria-selected="true"]')).waitFor();
  await directLinkedGuest.locator('.link-page-document').getByText(tabDraftText).waitFor();
  await linkedItemGuest.bringToFront();
  await linkedRowTab(linkedItemGuest).waitFor({ state: 'hidden' });
  await guestTabGrid.waitFor({ state: 'hidden' });
  await pinnedProperty('internalNote', linkedItemGuest).getByText(savedFullTabPin, { exact: true }).waitFor();
  await assertPrivateGuestTab();
  await linkedItemGuestContext.close();

  await visibilityPage.goto(`${origin}/${widthSiblingPageId}`);
  await contentTab().and(visibilityPage.locator('[aria-selected="true"]')).waitFor();
  await rowPropertyField('details').getByText('업무가 시작됨', { exact: true }).waitFor();
  await pinnedProperty('internalNote').getByText('채워진 내부 기록', { exact: true }).waitFor();
  await linkedRowTab().click();
  await linkedRowTabEntries().filter({ hasText: '탭에서 새로 일치하는 업무' }).waitFor();
  await visibilityPage.goto(`${origin}/${visibilitySource.id}`);
  await openDatabaseLayout();
  assert.equal(await rowTabsMode.isChecked(), true);
  const disabledRowTabs = await visibilityAction('database.rowLayout.tabs', () => rowTabsMode.uncheck());
  assert.deepEqual(disabledRowTabs.data.rowLayoutTabs, { enabled: false, tabs: [expectedRowTab] });
  await closeDatabaseLayout();
  await showVisibilityRow('visibility-empty');
  await tabContentBody.getByText(tabDraftText).waitFor();
  assert.equal(await rowLayoutTabs().count(), 0);
  await pinnedProperty('internalNote').getByText(savedFullTabPin, { exact: true }).waitFor();
  await readVisibilityPage.close();
  await visibilityPage.close();
  console.log('Verified: shared item tabs retain the editor and editable heading pins, render live saved-view rows, and protect private and revoked sources');

  stage = 'published database rows open a frozen peek, body, pins and saved views';
  const privateTabSource = await create('발행하면 안 되는 원본');
  const privateTabSourceData = await request<DbData>(owner, `/api/database/${privateTabSource.id}`);
  const privateTabRowText = '발행하면 안 되는 연결 데이터';
  await mutate({ type: 'row.add', row: row('unpublished-linked-row', privateTabRowText) }, privateTabSource.id);
  const privateTab = {
    id: 'private-frozen-tab',
    name: '발행하면 안 되는 연결 탭',
    sourceId: privateTabSource.id,
    viewId: privateTabSourceData.defaultViewId,
  };
  await mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } }, visibilitySource.id);
  await mutate({ type: 'database.rowLayout.tabs', operation: { type: 'add', tab: privateTab } }, visibilitySource.id);
  await mutate({
    type: 'view.update', id: resetLayout.data.defaultViewId, patch: { rowOpenMode: 'page' },
  }, visibilitySource.id);
  await request(owner, `/api/pages/${tabSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  await request(owner, `/api/pages/${visibilitySource.id}/sharing`, 'PUT', { access: 'restricted', permission: 'view' });
  await request(owner, `/api/pages/${visibilityFullPageId}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const nestedFrozenView = (await request<DbData>(owner, `/api/database/${tabSource.id}`))
    .views.find(({ id }) => id === tabSourceViewId);
  assert.ok(nestedFrozenView);
  const nestedFrozenViewId = crypto.randomUUID();
  await request(owner, `/api/database/${tabSource.id}/linked`, 'POST', {
    id: nestedFrozenViewId, pageId: visibilityFullPageId, view: { ...nestedFrozenView, id: nestedFrozenViewId },
  });
  const writeFrozenFixtureBody = async (pageId: string, text: string) => {
    const pageUrl = `${origin}/api/pages/${pageId}`;
    const headers = { 'X-Workspace-Id': workspace.id };
    const current = await owner.request.get(pageUrl, { headers });
    assert.equal(current.ok(), true, await current.text());
    const etag = current.headers().etag;
    assert.ok(etag);
    const response = await owner.request.put(`${pageUrl}/content`, {
      headers: { ...headers, 'If-Match': etag },
      data: {
        content: JSON.stringify([{
          id: 'row-frozen-text', type: 'paragraph', props: {}, children: [],
          content: [{ type: 'text', text, styles: {} }],
        }]),
      },
    });
    assert.equal(response.ok(), true, await response.text());
  };
  const privateFrozenBody = '제한된 행의 비공개 본문';
  await writeFrozenFixtureBody(widthSiblingPageId, privateFrozenBody);
  const frozenItemPublicationEndpoint = `/api/hosting/pages/${visibilitySource.id}/publication`;
  const publishItemLayout = async () =>
    request<{ publication: { slug: string } }>(owner, frozenItemPublicationEndpoint, 'PUT', {
      title: '공개 데이터베이스의 항목 레이아웃',
      content: JSON.stringify(await visibilityGet()),
    });
  const frozenItemSlug = (await publishItemLayout()).publication.slug;
  const frozenItemsContext = await browser.newContext({ locale: 'ko-KR' });
  const frozenItemsPage = await frozenItemsContext.newPage();
  frozenItemsPage.setDefaultTimeout(15000);
  frozenItemsPage.on('pageerror', (error) => errors.push(error.message));
  const frozenItemPublicUrl = `${origin}/s/${frozenItemSlug}`;
  const frozenItemRawUrl = `${origin}/api/public/${frozenItemSlug}`;
  const readFrozenItemPublication = async () => {
    const response = await frozenItemsContext.request.get(frozenItemRawUrl);
    assert.equal(response.ok(), true, await response.text());
    return ((await response.json()) as { content: string }).content;
  };
  const frozenItemContent = await readFrozenItemPublication();
  const frozenItemData = JSON.parse(frozenItemContent) as DbData;
  assert.deepEqual(frozenItemData.rowLayoutTabs?.tabs.map(({ id, name }) => ({ id, name })),
    [{ id: expectedRowTab.id, name: customRowTabName }]);
  assert.deepEqual(Object.keys(frozenItemData.publishedRowLayout?.views ?? {}), [expectedRowTab.id]);
  assert.deepEqual(frozenItemData.publishedRowLayout?.views[expectedRowTab.id]?.views.map(({ id }) => id), [tabSourceViewId]);
  assert.deepEqual(frozenItemData.publishedRowLayout?.views[expectedRowTab.id]?.rows.map(({ id }) => id),
    ['row-tab-visible', 'row-tab-excluded']);
  assert.ok(frozenItemData.publishedRowLayout?.bodies?.['visibility-empty']?.includes(tabDraftText));
  assert.equal(frozenItemData.publishedRowLayout?.bodies?.['visibility-filled'], undefined);
  for (const privateText of [privateTab.id, privateTab.name, privateTab.sourceId, privateTabRowText, privateFrozenBody]) {
    assert.equal(frozenItemContent.includes(privateText), false);
  }
  const liveRequestsFromPublication: string[] = [];
  frozenItemsPage.on('request', (entry) => {
    const url = new URL(entry.url());
    if (url.origin === origin && /^\/(?:l\/|api\/(?:link-pages|database|pages)\/)/.test(url.pathname))
      liveRequestsFromPublication.push(url.pathname);
  });
  const frozenItemPeek = frozenItemsPage.locator('.qdb-row-detail');
  const frozenItemBody = frozenItemPeek.locator('[data-published-row-body]');
  const frozenBodyGrid = frozenItemBody.locator('.qdb-snapshot .qdb-table');
  const frozenViewGrid = frozenItemPeek.locator('[data-published-row-layout-view] .qdb-table');
  const openFrozenHostRow = async (id: string) => {
    await frozenItemsPage.goto(frozenItemPublicUrl);
    await frozenItemsPage.locator(`.qdb-snapshot .qdb-table tr[data-row-id="${id}"] .qdb-open-row`).click();
    await frozenItemPeek.waitFor();
    const location = new URL(frozenItemsPage.url());
    assert.equal(location.pathname, `/s/${frozenItemSlug}`);
    assert.equal(location.searchParams.get('row'), id);
  };
  await openFrozenHostRow('visibility-empty');
  await contentTab(frozenItemsPage).and(frozenItemsPage.locator('[aria-selected="true"]')).waitFor();
  await frozenItemBody.getByText(tabDraftText).waitFor();
  await frozenBodyGrid.getByText('탭에서 새로 일치하는 업무', { exact: true }).waitFor();
  assert.equal(await frozenBodyGrid.locator('tbody tr[data-row-id]').count(), 2);
  await pinnedProperty('internalNote', frozenItemsPage).getByText(savedFullTabPin, { exact: true }).waitFor();
  assert.equal(await frozenItemPeek.locator('[contenteditable="true"], .qdb-cell-trigger, [data-row-page-settings-action]').count(), 0);
  assert.equal(await rowLayoutTab(privateTab.name, frozenItemsPage).count(), 0);
  await screenshot('row-layout-published-frozen-body', frozenItemsPage);
  await linkedRowTab(frozenItemsPage).click();
  await frozenViewGrid.getByText('탭에서 새로 일치하는 업무', { exact: true }).waitFor();
  assert.deepEqual(await frozenViewGrid.locator('tbody tr[data-row-id]').evaluateAll(
    (rows) => rows.map((entry) => entry.getAttribute('data-row-id')),
  ), ['row-tab-visible', 'row-tab-excluded']);
  assert.equal(await frozenViewGrid.locator('.qdb-cell-trigger, .qdb-add-row').count(), 0);
  await pinnedProperty('internalNote', frozenItemsPage).getByText(savedFullTabPin, { exact: true }).waitFor();
  await screenshot('row-layout-published-frozen-tab', frozenItemsPage);
  await openFrozenHostRow('visibility-filled');
  await pinnedProperty('internalNote', frozenItemsPage).getByText('채워진 내부 기록', { exact: true }).waitFor();
  assert.equal(await frozenItemBody.count(), 0);

  stage = 'publication stays frozen across source changes and refreshes only on republish';
  const newLiveLinkedTitle = '탭에서 발행 뒤 바뀐 업무';
  const newLivePinnedNote = '발행 뒤 편집한 고정 기록';
  const newLiveRowBody = '발행 뒤 편집한 행 본문';
  await mutate({ type: 'row.update', id: 'row-tab-visible', cells: { title: newLiveLinkedTitle } }, tabSource.id);
  await mutate({ type: 'row.update', id: 'visibility-empty', cells: { internalNote: newLivePinnedNote } }, visibilitySource.id);
  await writeFrozenFixtureBody(visibilityFullPageId, newLiveRowBody);
  await request(owner, `/api/pages/${tabSource.id}/sharing`, 'PUT', { access: 'restricted', permission: 'view' });
  assert.equal(await readFrozenItemPublication(), frozenItemContent);
  await openFrozenHostRow('visibility-empty');
  await frozenItemBody.getByText(tabDraftText).waitFor();
  await frozenBodyGrid.getByText('탭에서 확인할 업무', { exact: true }).waitFor();
  await pinnedProperty('internalNote', frozenItemsPage).getByText(savedFullTabPin, { exact: true }).waitFor();
  await linkedRowTab(frozenItemsPage).click();
  await frozenViewGrid.getByText('탭에서 확인할 업무', { exact: true }).waitFor();
  assert.equal(await frozenViewGrid.getByText(newLiveLinkedTitle, { exact: true }).count(), 0);
  assert.equal((await publishItemLayout()).publication.slug, frozenItemSlug);
  const republishedItemContent = await readFrozenItemPublication();
  const republishedItemData = JSON.parse(republishedItemContent) as DbData;
  assert.deepEqual(republishedItemData.rowLayoutTabs?.tabs ?? [], []);
  assert.deepEqual(Object.keys(republishedItemData.publishedRowLayout?.views ?? {}), []);
  for (const unpublishedViewText of [
    tabSource.id, tabSourceViewId, expectedRowTab.id, customRowTabName, privateTab.name, newLiveLinkedTitle, privateFrozenBody,
  ]) {
    assert.equal(republishedItemContent.includes(unpublishedViewText), false);
  }
  await openFrozenHostRow('visibility-empty');
  await frozenItemBody.getByText(newLiveRowBody, { exact: true }).waitFor();
  await pinnedProperty('internalNote', frozenItemsPage).getByText(newLivePinnedNote, { exact: true }).waitFor();
  assert.equal(await linkedRowTab(frozenItemsPage).count(), 0);
  assert.equal(await rowLayoutTab(privateTab.name, frozenItemsPage).count(), 0);
  assert.deepEqual(liveRequestsFromPublication, []);
  await request(owner, frozenItemPublicationEndpoint, 'DELETE');
  assert.equal((await frozenItemsContext.request.get(frozenItemRawUrl)).status(), 404);
  await frozenItemsPage.goto(frozenItemPublicUrl);
  await frozenItemsPage.getByRole('heading', { name: t('publish.unavailable'), exact: true }).waitFor();
  await frozenItemsContext.close();
  console.log('Verified: anonymous publication opens frozen item peeks, protects private bodies and sources, and updates only when republished');

  stage = 'contextual item tabs combine the current row relation with saved view filters';
  const contextualTabSource = await create('항목별 연결 업무 원본');
  const contextualTabEndpoint = `/api/database/${contextualTabSource.id}`;
  const contextualRowRelation = 'context-host-reference';
  const unrelatedContextRelation = 'context-unrelated-reference';
  await mutate({
    type: 'property.add',
    property: {
      id: contextualRowRelation, name: '상위 항목', type: 'relation', relation: { databaseId: visibilitySource.id },
    },
  }, contextualTabSource.id);
  await mutate({
    type: 'property.add',
    property: {
      id: unrelatedContextRelation, name: '다른 데이터베이스 참조', type: 'relation', relation: { databaseId: target.id },
    },
  }, contextualTabSource.id);
  const emptyContextHostId = 'context-host-no-visible-matches';
  await mutate({ type: 'row.add', row: row(emptyContextHostId, '연결 보기 결과가 없는 항목') }, visibilitySource.id);
  const emptyContextHostPage = await request<{ pageId: string }>(owner, `${visibilityEndpoint}/row/${emptyContextHostId}/page`);
  const contextualRelations = (targets: string[]) => ({ [contextualRowRelation]: targets });
  for (const entry of [
    row('context-first', '첫 항목의 진행 업무', contextualRelations(['visibility-empty'])),
    row('context-second', '두 번째 항목의 진행 업무', contextualRelations(['visibility-filled'])),
    row('context-shared', '두 항목에 연결된 공동 업무', contextualRelations(['visibility-empty', 'visibility-filled'])),
    row('context-filtered-first', '첫 항목의 마감 업무', contextualRelations(['visibility-empty'])),
    row('context-filtered-empty', '빈 결과 항목의 마감 업무', contextualRelations([emptyContextHostId])),
    row('context-unlinked', '연결이 없는 다른 진행 업무'),
  ]) {
    await mutate({ type: 'row.add', row: entry }, contextualTabSource.id);
  }
  const contextualSourceData = await request<DbData>(owner, contextualTabEndpoint);
  const contextualSavedViewId = 'context-open-items';
  await mutate({
    type: 'view.add',
    view: {
      ...contextualSourceData.views[0], id: contextualSavedViewId, name: '마감 제외 보기',
      filters: [{ id: 'context-open-filter', propertyId: 'title', operator: 'not_contains', value: '마감' }],
    },
  }, contextualTabSource.id);
  const contextualOwnerPage = await owner.newPage();
  contextualOwnerPage.setDefaultTimeout(15000);
  contextualOwnerPage.on('pageerror', (error) => errors.push(error.message));
  await contextualOwnerPage.goto(`${origin}/${visibilitySource.id}`);
  await openDatabaseLayout(contextualOwnerPage);
  const contextualTabSettings = layoutDialog(contextualOwnerPage).locator('[data-row-tab-settings]');
  await contextualTabSettings.locator('button[data-row-tab-add]').click();
  await contextualTabSettings.locator('select[data-row-tab-source]').selectOption(contextualTabSource.id);
  const contextualViewChoice = contextualTabSettings.locator('select[data-row-tab-view]');
  await contextualViewChoice.locator(`option[value="${contextualSavedViewId}"]`).waitFor({ state: 'attached' });
  await contextualViewChoice.selectOption(contextualSavedViewId);
  const contextualRelationChoice = contextualTabSettings.locator('select[data-row-tab-relation]');
  await contextualRelationChoice.locator(`option[value="${contextualRowRelation}"]`).waitFor({ state: 'attached' });
  assert.equal(await contextualRelationChoice.inputValue(), '');
  assert.equal(await contextualRelationChoice.locator(`option[value="${unrelatedContextRelation}"]`).count(), 0);
  await contextualRelationChoice.selectOption(contextualRowRelation);
  const contextualTabName = '이 항목의 진행 업무';
  await contextualTabSettings.locator('input[data-row-tab-name]').fill(contextualTabName);
  const contextualTabWrite = await groupAction('database.rowLayout.tabs', () =>
    contextualTabSettings.locator('button[data-row-tab-save]').click(), contextualOwnerPage, visibilityEndpoint);
  assert.equal(contextualTabWrite.action.type, 'database.rowLayout.tabs');
  assert.equal(contextualTabWrite.action.operation.type, 'add');
  const contextualTabId = contextualTabWrite.action.operation.tab.id;
  assert.deepEqual(contextualTabWrite.action.operation.tab, {
    id: contextualTabId, name: contextualTabName, sourceId: contextualTabSource.id, viewId: contextualSavedViewId,
    relationPropertyId: contextualRowRelation,
  });
  assert.equal(contextualTabWrite.data.rowLayoutTabs?.tabs.find(({ id }) => id === contextualTabId)?.relationPropertyId,
    contextualRowRelation);
  await contextualTabSettings.locator(`[data-row-tab-setting="${contextualTabId}"]`).waitFor();
  await screenshot('row-layout-contextual-tab-settings', contextualOwnerPage);
  await closeDatabaseLayout(contextualOwnerPage);

  const contextualTab = (current: BrowserPage) => rowLayoutTab(contextualTabName, current);
  const contextualGrid = (current: BrowserPage) => rowLayoutTabs(current).locator('[role="tabpanel"]:visible .qdb-table');
  const assertContextualRows = async (current: BrowserPage, ids: string[]) => {
    const table = contextualGrid(current);
    await table.waitFor();
    assert.deepEqual(new Set(await table.locator('tbody tr[data-row-id]').evaluateAll(
      (rows) => rows.map((entry) => entry.getAttribute('data-row-id')),
    )), new Set(ids));
  };
  const openContextOwnerRow = async (pageId: string) => {
    await contextualOwnerPage.goto(`${origin}/${pageId}`);
    await contentTab(contextualOwnerPage).and(contextualOwnerPage.locator('[aria-selected="true"]')).waitFor();
    await contextualTab(contextualOwnerPage).click();
  };
  await openContextOwnerRow(visibilityFullPageId);
  await assertContextualRows(contextualOwnerPage, ['context-first', 'context-shared']);
  await screenshot('row-layout-contextual-tab-first-item', contextualOwnerPage);
  await openContextOwnerRow(widthSiblingPageId);
  await assertContextualRows(contextualOwnerPage, ['context-second', 'context-shared']);
  await openContextOwnerRow(emptyContextHostPage.pageId);
  await assertContextualRows(contextualOwnerPage, []);
  await openContextOwnerRow(visibilityFullPageId);
  const createdContextRow = await groupAction('row.add', () =>
    contextualGrid(contextualOwnerPage).locator('.qdb-add-row').click(), contextualOwnerPage, contextualTabEndpoint);
  assert.equal(createdContextRow.action.type, 'row.add');
  const createdContextRowId = createdContextRow.action.row.id;
  assert.deepEqual(createdContextRow.action.row.cells[contextualRowRelation], ['visibility-empty']);
  assert.deepEqual(createdContextRow.data.rows.find(({ id }) => id === createdContextRowId)?.cells[contextualRowRelation],
    ['visibility-empty']);
  await openContextOwnerRow(visibilityFullPageId);
  await assertContextualRows(contextualOwnerPage, ['context-first', 'context-shared', createdContextRowId]);
  await contextualOwnerPage.close();
  console.log('Verified: context-filtered item tabs distinguish host rows, keep saved filters, and create a real prelinked item');

  stage = 'contextual shared and published tabs preserve per-row scopes';
  const contextualMemberPage = await member.newPage();
  contextualMemberPage.setDefaultTimeout(15000);
  await contextualMemberPage.goto(`${origin}/${visibilityFullPageId}`);
  await pinnedProperty('internalNote', contextualMemberPage).getByText(newLivePinnedNote, { exact: true }).waitFor();
  assert.equal(await contextualTab(contextualMemberPage).count(), 0);
  await contextualMemberPage.close();
  await request(owner, `/api/pages/${visibilitySource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  await request(owner, `/api/pages/${contextualTabSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const contextualGuestContext = await browser.newContext({ locale: 'ko-KR' });
  const contextualGuestPage = await contextualGuestContext.newPage();
  contextualGuestPage.setDefaultTimeout(15000);
  contextualGuestPage.on('pageerror', (error) => errors.push(error.message));
  const openContextGuestRow = async (route: string, rowId: string) => {
    await contextualGuestPage.goto(`${origin}${route}?row=${rowId}`);
    await contextualTab(contextualGuestPage).click();
  };
  const linkContextEndpoint = `${origin}/api/link-pages/${visibilitySource.id}/database-tabs/${contextualTabId}`;
  assert.equal((await contextualGuestContext.request.get(linkContextEndpoint)).status(), 404);
  assert.equal((await contextualGuestContext.request.get(`${linkContextEndpoint}?row=context-first`)).status(), 404);
  await openContextGuestRow(`/l/${visibilitySource.id}`, 'visibility-filled');
  await assertContextualRows(contextualGuestPage, ['context-second', 'context-shared']);
  assert.equal(await contextualGrid(contextualGuestPage).locator('.qdb-add-row, .qdb-cell-trigger').count(), 0);
  await openContextGuestRow(`/l/${visibilitySource.id}`, emptyContextHostId);
  await assertContextualRows(contextualGuestPage, []);

  const scopedPublicationSlug = (await publishItemLayout()).publication.slug;
  const scopedPublicationResponse = await contextualGuestContext.request.get(`${origin}/api/public/${scopedPublicationSlug}`);
  assert.equal(scopedPublicationResponse.ok(), true, await scopedPublicationResponse.text());
  const scopedPublication = JSON.parse(((await scopedPublicationResponse.json()) as { content: string }).content) as DbData;
  const contextualScopes = scopedPublication.publishedRowLayout?.rowScopes?.[contextualTabId];
  assert.deepEqual(new Set(contextualScopes?.['visibility-empty']), new Set(['context-first', 'context-shared', createdContextRowId]));
  assert.deepEqual(new Set(contextualScopes?.['visibility-filled']), new Set(['context-second', 'context-shared']));
  assert.deepEqual(contextualScopes?.[emptyContextHostId] ?? [], []);
  assert.deepEqual(new Set(scopedPublication.publishedRowLayout?.views[contextualTabId]?.rows.map(({ id }) => id)),
    new Set(['context-first', 'context-second', 'context-shared', createdContextRowId]));
  await openContextGuestRow(`/s/${scopedPublicationSlug}`, 'visibility-empty');
  await assertContextualRows(contextualGuestPage, ['context-first', 'context-shared', createdContextRowId]);
  await contextualGuestPage.locator('.qdb-row-detail').evaluate(async (peek) => {
    await Promise.allSettled(peek.getAnimations().map((animation) => animation.finished));
  });
  await screenshot('row-layout-published-contextual-tab', contextualGuestPage);
  await openContextGuestRow(`/s/${scopedPublicationSlug}`, 'visibility-filled');
  await assertContextualRows(contextualGuestPage, ['context-second', 'context-shared']);
  await openContextGuestRow(`/s/${scopedPublicationSlug}`, emptyContextHostId);
  await assertContextualRows(contextualGuestPage, []);
  await mutate({ type: 'row.update', id: 'context-first', cells: contextualRelations(['visibility-filled']) }, contextualTabSource.id);
  await openContextGuestRow(`/l/${visibilitySource.id}`, 'visibility-empty');
  await assertContextualRows(contextualGuestPage, ['context-shared', createdContextRowId]);
  await openContextGuestRow(`/s/${scopedPublicationSlug}`, 'visibility-empty');
  await assertContextualRows(contextualGuestPage, ['context-first', 'context-shared', createdContextRowId]);
  await request(owner, frozenItemPublicationEndpoint, 'DELETE');
  await contextualGuestContext.close();
  console.log('Verified: contextual item tabs respect private sources and per-row results on shared and frozen publication URLs');

  stage = 'row discussions and block threads persist on the real row page';
  const discussionSource = await create('항목 페이지 토론 검증');
  const discussionEndpoint = `/api/database/${discussionSource.id}`;
  const discussionRowId = 'discussion-target';
  const discussionPeerId = 'discussion-peer';
  const blockAnchorId = 'discussion-anchor';
  const otherDiscussionBlockId = 'discussion-other';
  const anchoredBodyText = '이 문단에만 달리는 댓글을 확인합니다.';
  for (const entry of [row(discussionRowId, '토론할 항목'), row(discussionPeerId, '별도의 항목')]) {
    await mutate({ type: 'row.add', row: entry }, discussionSource.id);
  }
  const prepareDiscussionRow = async (id: string, bodyText: string) => {
    const { pageId } = await request<{ pageId: string }>(owner, `${discussionEndpoint}/row/${id}/page`);
    await request(owner, `/api/pages/${pageId}/content`, 'PUT', {
      content: JSON.stringify([
        { id: blockAnchorId, text: bodyText },
        { id: otherDiscussionBlockId, text: '댓글이 없는 별도 문단입니다.' },
      ].map(({ id: blockId, text }) => ({
        id: blockId, type: 'paragraph', props: {}, children: [],
        content: [{ type: 'text', text, styles: {} }],
      }))),
    });
    return pageId;
  };
  const discussionRowPageId = await prepareDiscussionRow(discussionRowId, anchoredBodyText);
  const discussionPeerPageId = await prepareDiscussionRow(discussionPeerId, '같은 블록 식별자를 쓰는 다른 항목입니다.');
  const discussionCommentEndpoint = `/api/comments/${discussionRowPageId}`;
  await request(owner, `/api/pages/${discussionSource.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'view',
  });
  const discussionPage = await owner.newPage();
  discussionPage.setDefaultTimeout(15000);
  discussionPage.on('pageerror', (error) => errors.push(error.message));
  const discussionHostUrl = `${origin}/${discussionSource.id}`;
  const discussionFullRowUrl = `${origin}/${discussionRowPageId}`;
  const discussionPeek = discussionPage.locator('.qdb-row-detail');
  const pageDiscussion = (current = discussionPage) => current.locator('[data-row-page-discussion]');
  const commentSheet = (current = discussionPage) => current.locator('[data-row-comment-sheet]');
  const blockComments = (id = blockAnchorId, current = discussionPage) =>
    current.locator(`[data-row-block-comments="${id}"]`);
  const blockCommentMarker = (id = blockAnchorId, current = discussionPage) =>
    blockComments(id, current).locator('button[data-row-block-comment]');
  const blockCommentPreview = (id = blockAnchorId, current = discussionPage) =>
    blockComments(id, current).locator('[data-row-block-comment-preview]');
  const discussionBlock = (id = blockAnchorId, current = discussionPage) =>
    current.locator(`[data-block-id="${id}"]`);
  const openDiscussionPeek = async (id = discussionRowId) => {
    await discussionPage.goto(discussionHostUrl);
    await discussionPage.locator(`.qdb-table tr[data-row-id="${id}"] .qdb-open-row`).click();
    await discussionPeek.waitFor();
    await discussionBlock().waitFor();
  };
  const closeDiscussionSheet = async (current = discussionPage) => {
    await commentSheet(current).locator('.thread-sidebar-close').click();
    await commentSheet(current).waitFor({ state: 'hidden' });
  };
  const postCommentInRow = async (
    text: string,
    expectedBlockId: string | null,
    current = discussionPage,
    pageId = discussionRowPageId,
  ) => {
    const commentUrl = `${origin}/api/comments/${pageId}`;
    await commentSheet(current).locator('textarea.thread-input-field').fill(text);
    const [saved] = await Promise.all([
      current.waitForResponse((response) => response.url() === commentUrl &&
        response.request().method() === 'POST'),
      commentSheet(current).locator('button.thread-input-send').click(),
    ]);
    assert.equal(saved.ok(), true, await saved.text());
    const sent = saved.request().postDataJSON() as Pick<Comment, 'text' | 'blockId' | 'textAnchor'>;
    assert.equal(sent.text, text);
    assert.equal(sent.blockId ?? null, expectedBlockId);
    const { comment } = (await saved.json()) as { comment: Comment };
    assert.equal(comment.pageId, pageId);
    assert.equal(comment.blockId ?? null, expectedBlockId);
    assert.deepEqual(comment.textAnchor, sent.textAnchor);
    await commentSheet(current).getByText(text, { exact: true }).waitFor();
    return comment;
  };
  const discussionRootText = '데이터베이스 항목 전체에 대한 토론입니다.';
  const discussionAnchorText = '첫 문단의 근거를 보완해주세요.';
  const secondDiscussionAnchorText = '같은 문단에 검토 의견을 추가합니다.';
  await openDiscussionPeek();
  assert.equal(await discussionPeek.getAttribute('aria-modal'), 'false');
  await pageDiscussion().locator('[data-row-discussion-open]').click();
  const discussionRoot = await postCommentInRow(discussionRootText, null);
  await closeDiscussionSheet();
  await pageDiscussion().getByText(discussionRootText).waitFor();
  await discussionBlock().hover();
  assert.equal(await blockComments().evaluate((marker) => marker.closest('[data-block-id]')?.getAttribute('data-block-id')),
    blockAnchorId);
  await blockCommentMarker().click();
  const anchoredComment = await postCommentInRow(discussionAnchorText, blockAnchorId);
  assert.equal(await commentSheet().getByText(discussionRootText, { exact: true }).count(), 0);
  await closeDiscussionSheet();
  await blockCommentPreview().getByText(discussionAnchorText, { exact: true }).waitFor();
  await blockCommentPreview().getByText(anchoredComment.authorName, { exact: true }).waitFor();
  await screenshot('row-discussion-default-block-marker', discussionPage);
  await blockCommentMarker().click();
  const secondAnchoredComment = await postCommentInRow(secondDiscussionAnchorText, blockAnchorId);
  await closeDiscussionSheet();
  assert.equal(await blockCommentMarker().count(), 1);
  assert.equal(await blockCommentPreview(otherDiscussionBlockId).count(), 0);
  const persistedDiscussion = (await request<{ comments: Comment[] }>(owner, discussionCommentEndpoint)).comments;
  assert.deepEqual(new Set(persistedDiscussion.map(({ id }) => id)),
    new Set([discussionRoot.id, anchoredComment.id, secondAnchoredComment.id]));
  assert.deepEqual(await request<{ comments: Comment[] }>(owner, `/api/comments/${discussionPeerPageId}`), { comments: [] });
  await openDiscussionPeek(discussionPeerId);
  assert.equal(await blockCommentPreview().count(), 0);

  stage = 'row discussion layout settings apply to centered and full-page items';
  const discussionData = await request<DbData>(owner, discussionEndpoint);
  await mutate({ type: 'view.update', id: discussionData.defaultViewId, patch: { rowOpenMode: 'center' } }, discussionSource.id);
  await openDiscussionPeek();
  assert.equal(await discussionPeek.getAttribute('aria-modal'), 'true');
  await pageDiscussion().locator('[data-row-discussion-open]').click();
  await commentSheet().getByText(discussionRootText, { exact: true }).waitFor();
  await closeDiscussionSheet();
  await blockCommentPreview().waitFor();
  await discussionPeek.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  await discussionPage.waitForURL(discussionFullRowUrl);
  await pageDiscussion().waitFor();
  await blockCommentPreview().waitFor();
  await discussionPage.goto(discussionHostUrl);
  await openDatabaseLayout(discussionPage);
  const pageDiscussionToggle = layoutSettings(discussionPage).locator('[data-row-page-discussions]');
  const inlineCommentChoice = layoutSettings(discussionPage).locator('select[data-row-inline-comments]');
  assert.equal(await pageDiscussionToggle.isChecked(), true);
  assert.equal(await inlineCommentChoice.inputValue(), 'default');
  const hideDiscussion = await groupAction('database.rowPage.options', () => pageDiscussionToggle.uncheck(),
    discussionPage, discussionEndpoint);
  assert.deepEqual(hideDiscussion.action, { type: 'database.rowPage.options', patch: { pageDiscussions: false } });
  const minimalDiscussion = await groupAction('database.rowPage.options', async () => {
    await inlineCommentChoice.selectOption('minimal');
  }, discussionPage, discussionEndpoint);
  assert.deepEqual(minimalDiscussion.action, { type: 'database.rowPage.options', patch: { inlineComments: 'minimal' } });
  assert.deepEqual(minimalDiscussion.data.rowPageOptions, { pageDiscussions: false, inlineComments: 'minimal' });
  await closeDatabaseLayout(discussionPage);
  await discussionPage.goto(discussionFullRowUrl);
  await blockCommentMarker().waitFor();
  assert.equal(await pageDiscussion().count(), 0);
  assert.equal(await blockCommentPreview().count(), 0);
  assert.equal((await blockCommentMarker().innerText()).trim(), '2');
  await screenshot('row-discussion-minimal-block-marker', discussionPage);
  await blockCommentMarker().click();
  await commentSheet().getByText(discussionAnchorText, { exact: true }).waitFor();
  await commentSheet().getByText(secondDiscussionAnchorText, { exact: true }).waitFor();
  assert.equal(await commentSheet().getByText(discussionRootText, { exact: true }).count(), 0);
  await closeDiscussionSheet();
  const restoredDiscussionOptions = await mutate({
    type: 'database.rowPage.options', patch: { pageDiscussions: true, inlineComments: 'default' },
  }, discussionSource.id);
  assert.equal(restoredDiscussionOptions.rowPageOptions, undefined);
  assert.equal((await request<{ comments: Comment[] }>(owner, discussionCommentEndpoint)).comments.length, 3);

  stage = 'row discussion permissions and frozen publication omission';
  const discussionReaderPage = await member.newPage();
  discussionReaderPage.setDefaultTimeout(15000);
  discussionReaderPage.on('pageerror', (error) => errors.push(error.message));
  await discussionReaderPage.goto(discussionFullRowUrl);
  await pageDiscussion(discussionReaderPage).locator('[data-row-discussion-open]').click();
  await commentSheet(discussionReaderPage).getByText(discussionRootText, { exact: true }).waitFor();
  assert.equal(await commentSheet(discussionReaderPage).locator('.thread-input-field, .thread-input-send').count(), 0);
  await closeDiscussionSheet(discussionReaderPage);
  await blockCommentMarker(blockAnchorId, discussionReaderPage).click();
  await commentSheet(discussionReaderPage).getByText(discussionAnchorText, { exact: true }).waitFor();
  assert.equal(await commentSheet(discussionReaderPage).locator('.thread-input-field, .thread-input-send').count(), 0);
  assert.equal((await member.request.post(`${origin}${discussionCommentEndpoint}`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: { text: '읽기 권한의 차단된 댓글', blockId: blockAnchorId },
  })).status(), 403);
  await request(owner, `/api/pages/${discussionSource.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'comment',
  });
  await discussionReaderPage.reload();
  await blockCommentMarker(blockAnchorId, discussionReaderPage).click();
  const commenterText = '댓글 권한으로 남긴 블록 의견입니다.';
  const memberComment = await postCommentInRow(commenterText, blockAnchorId, discussionReaderPage);
  assert.equal(memberComment.authorId, 'member');
  const commenterBody = discussionReaderPage.locator('.document-page .document-readonly');
  await commenterBody.getByText(anchoredBodyText, { exact: true }).waitFor();
  assert.equal(await commenterBody.locator('[contenteditable="true"]').count(), 0);
  await discussionReaderPage.close();
  await discussionPage.close();

  await request(owner, `/api/pages/${discussionSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const discussionPublicationEndpoint = `/api/hosting/pages/${discussionSource.id}/publication`;
  const discussionPublication = await request<{ publication: { slug: string } }>(owner, discussionPublicationEndpoint, 'PUT', {
    title: '읽기 전용 공개 항목', content: JSON.stringify(await request<DbData>(owner, discussionEndpoint)),
  });
  const discussionPublicContext = await browser.newContext({ locale: 'ko-KR' });
  const discussionPublicPage = await discussionPublicContext.newPage();
  discussionPublicPage.setDefaultTimeout(15000);
  discussionPublicPage.on('pageerror', (error) => errors.push(error.message));
  const publishedCommentsRequests: string[] = [];
  discussionPublicPage.on('request', (entry) => {
    if (entry.url().startsWith(`${origin}/api/comments/`)) publishedCommentsRequests.push(entry.url());
  });
  const discussionSlug = discussionPublication.publication.slug;
  const publicDiscussionResponse = await discussionPublicContext.request.get(`${origin}/api/public/${discussionSlug}`);
  assert.equal(publicDiscussionResponse.ok(), true, await publicDiscussionResponse.text());
  const publicationWithDiscussion = (await publicDiscussionResponse.json()) as { content: string };
  assert.ok(publicationWithDiscussion.content.includes(anchoredBodyText));
  for (const comment of [discussionRootText, discussionAnchorText, secondDiscussionAnchorText, commenterText]) {
    assert.equal(publicationWithDiscussion.content.includes(comment), false);
  }
  await discussionPublicPage.goto(`${origin}/s/${discussionSlug}`);
  await discussionPublicPage.locator(`.qdb-table tr[data-row-id="${discussionRowId}"] .qdb-open-row`).click();
  await discussionPublicPage.locator('[data-published-row-body]').getByText(anchoredBodyText, { exact: true }).waitFor();
  assert.equal(await pageDiscussion(discussionPublicPage).count(), 0);
  assert.equal(await blockCommentMarker(blockAnchorId, discussionPublicPage).count(), 0);
  assert.deepEqual(publishedCommentsRequests, []);
  await request(owner, discussionPublicationEndpoint, 'DELETE');
  await discussionPublicContext.close();
  console.log('Verified: row page and anchored comments persist across layouts, minimal markers keep threads, viewers cannot write, and publications omit comments');

  stage = 'native text selection posts exact inline comment ranges through toolbar and shortcut';
  const textDiscussionRowId = 'discussion-text-range';
  const selectedRangeQuote = '핵심 구문';
  const lastRangeQuote = '마지막 문구입니다.';
  const nextRangeQuote = '댓글이 없는 별도';
  const firstRangeBlockText = `시작 문장. ${selectedRangeQuote}을 검토한 뒤 ${lastRangeQuote}`;
  await mutate({ type: 'row.add', row: row(textDiscussionRowId, '텍스트 범위 토론 항목') }, discussionSource.id);
  const textDiscussionPageId = await prepareDiscussionRow(textDiscussionRowId, firstRangeBlockText);
  const textDiscussionUrl = `${origin}/${textDiscussionPageId}`;
  const textDiscussionComments = `/api/comments/${textDiscussionPageId}`;
  const textCommentPage = await owner.newPage();
  textCommentPage.setDefaultTimeout(15000);
  textCommentPage.on('pageerror', (error) => errors.push(error.message));
  const textCommentShortcut = process.platform === 'darwin' ? 'Meta+Shift+M' : 'Control+Shift+M';
  const textCommentAction = (current = textCommentPage) => current.locator('[data-row-text-comment-action]');
  const editableRangeBlock = (current = textCommentPage, blockId = blockAnchorId) =>
    discussionBlock(blockId, current).locator('.quilt-editable');
  const waitForEditedDiscussionText = (expected: string) => textCommentPage.waitForFunction(
    ({ blockId, text }) => document.querySelector(`[data-block-id="${CSS.escape(blockId)}"] .quilt-editable`)
      ?.textContent?.replaceAll('\u00a0', ' ') === text,
    { blockId: blockAnchorId, text: expected },
  );
  type ExactCommentRange = Pick<CommentTextRange, 'blockId' | 'start' | 'end' | 'quote'>;
  const selectedQuoteStart = firstRangeBlockText.indexOf(selectedRangeQuote);
  const selectedQuoteEnd = selectedQuoteStart + selectedRangeQuote.length;
  const toolbarAnchor: ExactCommentRange = {
    blockId: blockAnchorId, start: selectedQuoteStart, end: selectedQuoteEnd, quote: selectedRangeQuote,
  };
  const tailAnchor: ExactCommentRange = {
    blockId: blockAnchorId, start: firstRangeBlockText.indexOf(lastRangeQuote), end: firstRangeBlockText.length, quote: lastRangeQuote,
  };
  const nextBlockAnchor: ExactCommentRange = {
    blockId: otherDiscussionBlockId, start: 0, end: nextRangeQuote.length, quote: nextRangeQuote,
  };
  const textCaretPoint = (blockId: string, offset: number, end: boolean) =>
    editableRangeBlock(textCommentPage, blockId).evaluate((editable, point) => {
      const node = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT).nextNode();
      if (!node || !node.textContent) throw new Error('Editable text missing');
      const glyph = document.createRange();
      const position = point.end ? point.offset - 1 : point.offset;
      glyph.setStart(node, position);
      glyph.setEnd(node, position + 1);
      const bounds = glyph.getBoundingClientRect();
      return { x: bounds.x + bounds.width * (point.end ? 0.8 : 0.2), y: bounds.y + bounds.height / 2 };
    }, { offset, end });
  const dragDiscussionText = async (from: ExactCommentRange, to = from) => {
    // The initial sync can replace the row body after it first becomes visible.
    await textCommentPage.locator('.document-presence[data-state="saved"]').waitFor({ state: 'attached' });
    const surface = editableRangeBlock(textCommentPage, from.blockId);
    await surface.scrollIntoViewIfNeeded();
    await surface.evaluate(async editable => {
      const animations = editable.closest('.main')?.getAnimations() ?? [];
      await Promise.allSettled(animations.map(animation => animation.finished));
      await document.fonts.ready;
    });
    const [start, end] = await Promise.all([
      textCaretPoint(from.blockId, from.start, false), textCaretPoint(to.blockId, to.end, true),
    ]);
    await textCommentPage.mouse.move(start.x, start.y);
    await textCommentPage.mouse.down();
    await textCommentPage.mouse.move(end.x, end.y, { steps: 16 });
    await textCommentPage.mouse.up();
    return textCommentPage.evaluate(() => window.getSelection()?.toString() ?? '');
  };
  const selectNativeRange = (
    current: BrowserPage,
    startPoint: { blockId: string; offset: number },
    endPoint = startPoint,
  ) => current.evaluate(({ startPoint, endPoint }) => {
    const [from, to] = [startPoint, endPoint].map(({ blockId, offset }) => {
      const editable = document.querySelector(`[data-block-id="${CSS.escape(blockId)}"] .quilt-editable`);
      if (!editable) throw new Error(`Editor block missing: ${blockId}`);
      const walker = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT);
      let remaining = offset;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const size = node.textContent?.length ?? 0;
        if (remaining <= size) return { node, offset: remaining };
        remaining -= size;
      }
      throw new Error(`No native selection position at ${blockId}:${offset}`);
    });
    const selection = window.getSelection();
    if (!selection) throw new Error('Browser selection unavailable');
    selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
    return selection.toString();
  }, { startPoint, endPoint });
  const waitForCommentHighlights = (current: BrowserPage, ranges: ExactCommentRange[], name = 'quilt-comment-text') =>
    current.waitForFunction(({ expected, name: highlightName }) => {
      const highlights = (CSS as unknown as { highlights?: { get(name: string): Iterable<Range> | undefined } }).highlights;
      const actual = Array.from(highlights?.get(highlightName) ?? []).map((range) => {
        const node = range.startContainer;
        const block = (node instanceof Element ? node : node.parentElement)?.closest('[data-block-id]');
        const editable = block?.querySelector('.quilt-editable');
        if (!block || !editable?.contains(node)) return null;
        const prior = document.createRange();
        prior.selectNodeContents(editable);
        prior.setEnd(node, range.startOffset);
        const start = prior.toString().length;
        const quote = range.toString();
        return { blockId: block.getAttribute('data-block-id'), start, end: start + quote.length, quote };
      });
      return actual.length === expected.length && expected.every((range) => actual.some((entry) =>
        entry?.blockId === range.blockId && entry.start === range.start && entry.end === range.end && entry.quote === range.quote));
    }, { expected: ranges, name });
  const waitForFocusedCommentDraft = async (ranges: ExactCommentRange[]) => {
    await commentSheet(textCommentPage).locator('textarea.thread-input-field').and(textCommentPage.locator(':focus')).waitFor();
    await waitForCommentHighlights(textCommentPage, ranges, 'quilt-comment-draft');
  };
  const waitForDraftHighlightToClear = () =>
    textCommentPage.waitForFunction(() => !CSS.highlights.has('quilt-comment-draft'));
  const assertLiveTextAnchor = (comment: Comment, expected: ExactCommentRange[]) => {
    const ranges = comment.textAnchor?.ranges;
    assert.ok(ranges);
    assert.deepEqual(ranges.map(({ blockId, start, end, quote }) => ({ blockId, start, end, quote })), expected);
    for (const range of ranges) {
      assert.ok(range.relativeStart && Buffer.from(range.relativeStart, 'base64').length > 0);
      assert.ok(range.relativeEnd && Buffer.from(range.relativeEnd, 'base64').length > 0);
    }
  };
  await textCommentPage.goto(textDiscussionUrl);
  await editableRangeBlock().waitFor();
  assert.equal(await dragDiscussionText(toolbarAnchor), selectedRangeQuote);
  await textCommentAction().click();
  await waitForFocusedCommentDraft([toolbarAnchor]);
  await screenshot('row-discussion-text-range-draft', textCommentPage);
  const toolbarTextComment = '선택한 구문의 근거를 확인해주세요.';
  const savedToolbarTextComment = await postCommentInRow(toolbarTextComment, blockAnchorId, textCommentPage, textDiscussionPageId);
  assertLiveTextAnchor(savedToolbarTextComment, [toolbarAnchor]);
  await closeDiscussionSheet(textCommentPage);
  await waitForDraftHighlightToClear();
  await waitForCommentHighlights(textCommentPage, [toolbarAnchor]);
  assert.equal(await discussionBlock(blockAnchorId, textCommentPage).getAttribute('data-row-text-comment-count'), '1');

  const keyboardSelection = await dragDiscussionText(tailAnchor, nextBlockAnchor);
  assert.ok(keyboardSelection.includes(lastRangeQuote) && keyboardSelection.includes(nextRangeQuote), keyboardSelection);
  await textCommentPage.keyboard.press(textCommentShortcut);
  await waitForFocusedCommentDraft([tailAnchor, nextBlockAnchor]);
  const keyboardTextComment = '두 문단에 걸친 표현을 함께 검토합니다.';
  const savedKeyboardTextComment = await postCommentInRow(keyboardTextComment, blockAnchorId, textCommentPage, textDiscussionPageId);
  assertLiveTextAnchor(savedKeyboardTextComment, [tailAnchor, nextBlockAnchor]);
  await closeDiscussionSheet(textCommentPage);
  await waitForDraftHighlightToClear();
  const getRangeComments = async () => (await request<{ comments: Comment[] }>(owner, textDiscussionComments)).comments;
  const originalRangeComments = await getRangeComments();
  assert.deepEqual(originalRangeComments.find(({ id }) => id === savedToolbarTextComment.id)?.textAnchor,
    savedToolbarTextComment.textAnchor);
  assert.deepEqual(originalRangeComments.find(({ id }) => id === savedKeyboardTextComment.id)?.textAnchor,
    savedKeyboardTextComment.textAnchor);
  await textCommentPage.reload();
  await waitForCommentHighlights(textCommentPage, [toolbarAnchor, tailAnchor, nextBlockAnchor]);
  assert.equal(await discussionBlock(blockAnchorId, textCommentPage).getAttribute('data-row-text-comment-count'), '2');
  assert.equal(await discussionBlock(otherDiscussionBlockId, textCommentPage).getAttribute('data-row-text-comment-count'), '1');
  await screenshot('row-discussion-text-ranges-highlighted', textCommentPage);

  stage = 'a row comment jump opens the hidden content tab';
  await mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } }, discussionSource.id);
  await mutate({ type: 'database.rowLayout.tabs', operation: { type: 'add', tab: expectedRowTab } }, discussionSource.id);
  await textCommentPage.reload();
  await linkedRowTab(textCommentPage).click();
  await editableRangeBlock().waitFor({ state: 'hidden' });
  await textCommentPage.getByRole('button', { name: t('editor.comments'), exact: true }).click();
  await textCommentPage.locator(`[data-comment-location="${savedToolbarTextComment.id}"]`).click();
  await editableRangeBlock().waitFor();
  assert.equal(await contentTab(textCommentPage).getAttribute('aria-selected'), 'true');
  await waitForCommentHighlights(textCommentPage, [toolbarAnchor], 'quilt-comment-jump');
  await mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: false } }, discussionSource.id);
  await textCommentPage.reload();
  console.log('Verified: jumping from the row comments panel restores the hidden content tab and marks the exact phrase');

  stage = 'live collaborative edits move inline anchors and replacement does not mark another quote';
  const textEditPeer = await owner.newPage();
  textEditPeer.setDefaultTimeout(15000);
  textEditPeer.on('pageerror', (error) => errors.push(error.message));
  await textEditPeer.goto(textDiscussionUrl);
  await editableRangeBlock(textEditPeer).focus();
  await selectNativeRange(textEditPeer, { blockId: blockAnchorId, offset: 0 });
  const insertedDuplicate = `${selectedRangeQuote}을 언급한 새 문장. `;
  await textEditPeer.keyboard.insertText(insertedDuplicate);
  await waitForEditedDiscussionText(insertedDuplicate + firstRangeBlockText);
  const afterPrepend = (range: ExactCommentRange): ExactCommentRange => ({
    ...range, start: range.start + insertedDuplicate.length, end: range.end + insertedDuplicate.length,
  });
  await waitForCommentHighlights(textCommentPage, [afterPrepend(toolbarAnchor), afterPrepend(tailAnchor), nextBlockAnchor]);
  await textCommentPage.reload();
  await waitForCommentHighlights(textCommentPage, [afterPrepend(toolbarAnchor), afterPrepend(tailAnchor), nextBlockAnchor]);
  await editableRangeBlock(textEditPeer).focus();
  const originalQuoteLocation = afterPrepend(toolbarAnchor);
  assert.equal(await selectNativeRange(
    textEditPeer, { blockId: blockAnchorId, offset: originalQuoteLocation.start },
    { blockId: blockAnchorId, offset: originalQuoteLocation.end },
  ), selectedRangeQuote);
  const replacementQuote = '다른 문구';
  assert.equal(replacementQuote.length, selectedRangeQuote.length);
  await textEditPeer.keyboard.insertText(replacementQuote);
  await waitForEditedDiscussionText(insertedDuplicate + firstRangeBlockText.replace(selectedRangeQuote, replacementQuote));
  await waitForCommentHighlights(textCommentPage, [afterPrepend(tailAnchor), nextBlockAnchor]);
  assert.equal(await discussionBlock(blockAnchorId, textCommentPage).getAttribute('data-row-text-comment-count'), '1');
  assert.deepEqual(await getRangeComments(), originalRangeComments);
  await textEditPeer.close();
  await textCommentPage.close();

  stage = 'view-only users cannot create inline comments from selected text';
  await request(owner, `/api/pages/${discussionSource.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  const textCommentReader = await member.newPage();
  textCommentReader.setDefaultTimeout(15000);
  textCommentReader.on('pageerror', (error) => errors.push(error.message));
  await textCommentReader.goto(textDiscussionUrl);
  const readOnlyRangeText = textCommentReader.locator('.document-page .document-readonly').getByText(replacementQuote);
  await readOnlyRangeText.waitFor();
  await readOnlyRangeText.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await textCommentReader.keyboard.press(textCommentShortcut);
  assert.equal(await commentSheet(textCommentReader).count(), 0);
  assert.equal(await textCommentAction(textCommentReader).count(), 0);
  assert.equal((await member.request.post(`${origin}${textDiscussionComments}`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { text: '읽기 전용 텍스트 댓글', blockId: blockAnchorId, textAnchor: savedToolbarTextComment.textAnchor },
  })).status(), 403);
  await textCommentReader.close();
  console.log('Verified: inline text comments persist exact live anchors, move with collaborative edits, reject stale matches, and honor view-only permissions');

  stage = 'table cell comments materialize their row and stay attached when its value changes';
  const propertyCommentSource = await create('속성 댓글 검증');
  const propertyCommentEndpoint = `/api/database/${propertyCommentSource.id}`;
  const propertyCommentUrl = `${origin}/${propertyCommentSource.id}`;
  const propertyCommentRowId = 'property-comment-row';
  const propertyCommentValue = '검토가 필요한 기록';
  const updatedPropertyCommentValue = '검토 후 수정한 기록';
  const propertyCommentDefinitions: DbProperty[] = [
    { id: 'note', name: '검토 메모', type: 'text' },
    { id: 'secondNote', name: '별도 메모', type: 'text' },
    { id: 'blankNote', name: '빈 메모', type: 'text' },
    { id: 'reviewed', name: '검토 여부', type: 'checkbox' },
    { id: 'computed', name: '수식 결과', type: 'formula', formula: '1 + 1' },
    { id: 'relation', name: '예산 참조', type: 'relation', relation: { databaseId: target.id } },
    {
      id: 'derivedBudget', name: '예산 합계', type: 'rollup',
      rollup: { relationPropertyId: 'relation', propertyId: 'cost', aggregation: 'sum' },
    },
  ];
  for (const property of propertyCommentDefinitions) {
    await mutate({ type: 'property.add', property }, propertyCommentSource.id);
  }
  const propertyCommentData = await mutate({
    type: 'row.add',
    row: row(propertyCommentRowId, '속성 댓글을 달 항목', {
      note: propertyCommentValue, secondNote: '분리된 값', blankNote: '', reviewed: false, relation: ['budget-infra'],
    }),
  }, propertyCommentSource.id);
  assert.equal(propertyCommentData.rows[0]?.pageId, undefined);
  const setPropertyCommentPermission = (permission: 'view' | 'comment') => request(
    owner, `/api/pages/${propertyCommentSource.id}/sharing/people`, 'POST', { email: 'member@example.test', permission },
  );
  await setPropertyCommentPermission('view');
  const newCommentBrowserPage = async (context: BrowserContext) => {
    const current = await context.newPage();
    current.setDefaultTimeout(15000);
    current.on('pageerror', (error) => errors.push(error.message));
    return current;
  };
  const propertyCommentOwner = await newCommentBrowserPage(owner);
  const propertyCommentCell = (id: string, current = propertyCommentOwner) =>
    current.locator(`.qdb-table tr[data-row-id="${propertyCommentRowId}"] td[data-property-id="${id}"]`);
  const tablePropertyComment = (id: string, current = propertyCommentOwner) =>
    propertyCommentCell(id, current).locator('button[data-table-property-comment]');
  const rowPropertyComment = (id: string, current = propertyCommentOwner) =>
    current.locator(`.qdb-row-property[data-property-id="${id}"] button[data-row-property-comment="${id}"]`);
  const propertySheet = (current = propertyCommentOwner) =>
    commentSheet(current).and(current.locator('[data-property-comment-sheet]'));
  await propertyCommentOwner.goto(propertyCommentUrl);
  await propertyCommentCell('note').getByText(propertyCommentValue, { exact: true }).waitFor();
  for (const id of ['title', 'blankNote', 'reviewed', 'computed', 'derivedBudget']) {
    await propertyCommentCell(id).hover();
    assert.equal(await tablePropertyComment(id).count(), 0, id);
  }
  assert.equal((await request<DbData>(owner, propertyCommentEndpoint)).rows[0]?.pageId, undefined);
  await propertyCommentCell('note').hover();
  const [propertyRowMaterialized] = await Promise.all([
    propertyCommentOwner.waitForResponse((entry) =>
      entry.url() === `${origin}${propertyCommentEndpoint}/row/${propertyCommentRowId}/page` &&
      entry.request().method() === 'GET'),
    tablePropertyComment('note').click(),
  ]);
  assert.equal(propertyRowMaterialized.ok(), true, await propertyRowMaterialized.text());
  const { pageId: propertyCommentRowPageId } = (await propertyRowMaterialized.json()) as { pageId: string };
  assert.equal((await request<DbData>(owner, propertyCommentEndpoint)).rows[0]?.pageId, propertyCommentRowPageId);
  const propertyCommentsPath = `/api/comments/${propertyCommentRowPageId}`;
  const propertyRowUrl = `${origin}/${propertyCommentRowPageId}`;
  const capturePropertyComment = async (current: BrowserPage, submit: () => Promise<void>, data: object) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${propertyCommentsPath}` && entry.request().method() === 'POST'),
      submit(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), data);
    const { comment } = (await response.json()) as { comment: Comment };
    assert.equal(comment.pageId, propertyCommentRowPageId);
    return comment;
  };
  const postPropertyComment = async (text: string, propertyId: string, current = propertyCommentOwner) => {
    assert.equal(await propertySheet(current).getAttribute('data-property-comment-sheet'), propertyId);
    await propertySheet(current).locator('textarea.thread-input-field').fill(text);
    const comment = await capturePropertyComment(current, () =>
      propertySheet(current).locator('button.thread-input-send').click(), { text, propertyId, parentId: null });
    assert.equal(comment.propertyId, propertyId);
    assert.equal(comment.blockId, undefined);
    await propertySheet(current).getByText(text, { exact: true }).waitFor();
    return comment;
  };
  const tablePropertyRootText = '이 속성의 검토 의견입니다.';
  const propertyRoot = await postPropertyComment(tablePropertyRootText, 'note');
  await closeDiscussionSheet(propertyCommentOwner);
  await tablePropertyComment('note').and(propertyCommentOwner.locator('[data-table-property-comment-count="1"]')).waitFor();
  await propertyCommentCell('note').locator('.qdb-cell-trigger').click();
  const editablePropertyComment = propertyCommentCell('note').getByRole('textbox', { name: '검토 메모', exact: true });
  await editablePropertyComment.fill(updatedPropertyCommentValue);
  const editedPropertyComment = await groupAction('row.update', () => editablePropertyComment.press('Enter'),
    propertyCommentOwner, propertyCommentEndpoint);
  assert.deepEqual(trackedRowUpdate(editedPropertyComment.action), {
    type: 'row.update', id: propertyCommentRowId, cells: { note: updatedPropertyCommentValue },
  });
  await propertyCommentCell('note').getByText(updatedPropertyCommentValue, { exact: true }).waitFor();
  await tablePropertyComment('note').click();
  await propertySheet().locator(`[data-comment-thread="${propertyRoot.id}"]`).waitFor();
  await screenshot('property-comment-table', propertyCommentOwner);
  await closeDiscussionSheet(propertyCommentOwner);

  stage = 'row page property comments share replies and isolate all anchors';
  const propertyRowBody = '속성 댓글과 별개의 본문입니다.';
  const propertyBlockId = 'property-comment-body-block';
  await request(owner, `/api/pages/${propertyCommentRowPageId}/content`, 'PUT', {
    content: JSON.stringify([{
      id: propertyBlockId, type: 'paragraph', props: {}, children: [],
      content: [{ type: 'text', text: propertyRowBody, styles: {} }],
    }]),
  });
  const pageOnlyCommentText = '항목 전체에 대한 별도 댓글입니다.';
  const bodyOnlyCommentText = '본문 블록에만 표시하는 댓글입니다.';
  const separatePropertyText = '다른 속성에만 표시하는 댓글입니다.';
  const checkboxPropertyText = '체크되지 않은 속성의 검토 의견입니다.';
  await request(owner, propertyCommentsPath, 'POST', { text: pageOnlyCommentText });
  await request(owner, propertyCommentsPath, 'POST', { text: bodyOnlyCommentText, blockId: propertyBlockId });
  await propertyCommentOwner.goto(propertyRowUrl);
  await propertyCommentOwner.getByText(propertyRowBody, { exact: true }).waitFor();
  const propertyField = (id: string) => propertyCommentOwner.locator(`.qdb-row-property[data-property-id="${id}"]`);
  for (const id of ['blankNote', 'computed', 'derivedBudget']) {
    await propertyField(id).hover();
    assert.equal(await rowPropertyComment(id).count(), 0, id);
  }
  for (const [id, text] of [['secondNote', separatePropertyText], ['reviewed', checkboxPropertyText]]) {
    await propertyField(id).hover();
    await rowPropertyComment(id).click();
    await postPropertyComment(text, id);
    assert.equal(await propertySheet().getByText(tablePropertyRootText, { exact: true }).count(), 0);
    await closeDiscussionSheet(propertyCommentOwner);
  }
  await rowPropertyComment('note').click();
  const knownPropertyThread = (current = propertyCommentOwner) => propertySheet(current).locator(`[data-comment-thread="${propertyRoot.id}"]`);
  const propertyReplyText = '행 페이지에서 같은 스레드에 답글을 달았습니다.';
  await knownPropertyThread().getByText(tablePropertyRootText, { exact: true }).waitFor();
  await knownPropertyThread().locator('.thread-msg').first().hover();
  await knownPropertyThread().getByRole('button', { name: '답글', exact: true }).first().click();
  await knownPropertyThread().locator('textarea.thread-reply-field').fill(propertyReplyText);
  const propertyReply = await capturePropertyComment(propertyCommentOwner, () =>
    knownPropertyThread().locator('button.thread-reply-send').click(), { text: propertyReplyText, parentId: propertyRoot.id });
  assert.equal(propertyReply.parentId, propertyRoot.id);
  assert.equal(propertyReply.propertyId, undefined);
  await knownPropertyThread().getByText(propertyReplyText, { exact: true }).waitFor();
  for (const excluded of [pageOnlyCommentText, bodyOnlyCommentText, separatePropertyText, checkboxPropertyText]) {
    assert.equal(await propertySheet().getByText(excluded, { exact: true }).count(), 0);
  }
  await screenshot('property-comment-row', propertyCommentOwner);
  await closeDiscussionSheet(propertyCommentOwner);
  await propertyCommentOwner.mouse.move(395, 80);
  await rowPropertyComment('note').and(propertyCommentOwner.locator('[data-property-comment-count="1"]')).waitFor();
  await screenshot('property-comment-row-markers', propertyCommentOwner);
  await pageDiscussion(propertyCommentOwner).locator('[data-row-discussion-open]').click();
  await commentSheet(propertyCommentOwner).getByText(pageOnlyCommentText, { exact: true }).waitFor();
  assert.equal(await commentSheet(propertyCommentOwner).getByText(tablePropertyRootText, { exact: true }).count(), 0);
  await closeDiscussionSheet(propertyCommentOwner);
  await blockCommentMarker(propertyBlockId, propertyCommentOwner).click();
  await commentSheet(propertyCommentOwner).getByText(bodyOnlyCommentText, { exact: true }).waitFor();
  assert.equal(await commentSheet(propertyCommentOwner).getByText(tablePropertyRootText, { exact: true }).count(), 0);
  await closeDiscussionSheet(propertyCommentOwner);

  await propertyCommentOwner.getByRole('button', { name: t('editor.comments'), exact: true }).click();
  const propertyHeaderPanel = propertyCommentOwner.locator('.thread-sidebar.open');
  await propertyHeaderPanel.locator(`[data-comment-location="${propertyRoot.id}"]`).click();
  await propertyField('note').and(propertyCommentOwner.locator('[data-row-property-comment-jump]')).waitFor();
  await propertyHeaderPanel.locator('.thread-sidebar-close').click();
  await propertyHeaderPanel.waitFor({ state: 'hidden' });

  await mutate({ type: 'row.update', id: propertyCommentRowId, cells: { note: '' } }, propertyCommentSource.id);
  await propertyCommentOwner.goto(propertyCommentUrl);
  await tablePropertyComment('note').click();
  await knownPropertyThread().getByText(tablePropertyRootText, { exact: true }).waitFor();
  assert.equal(await propertySheet().locator('textarea.thread-input-field').count(), 0);
  await knownPropertyThread().locator('.thread-msg').first().hover();
  assert.equal(await knownPropertyThread().getByRole('button', { name: '답글', exact: true }).count(), 1);
  await closeDiscussionSheet(propertyCommentOwner);
  await mutate({ type: 'row.update', id: propertyCommentRowId, cells: { note: updatedPropertyCommentValue } }, propertyCommentSource.id);

  stage = 'property comments respect view, comment, and published permissions';
  const propertyCommentReader = await newCommentBrowserPage(member);
  await propertyCommentReader.goto(propertyCommentUrl);
  await tablePropertyComment('note', propertyCommentReader).click();
  await knownPropertyThread(propertyCommentReader).getByText(tablePropertyRootText, { exact: true }).waitFor();
  await knownPropertyThread(propertyCommentReader).locator('button.thread-reply-toggle').click();
  await knownPropertyThread(propertyCommentReader).getByText(propertyReplyText, { exact: true }).waitFor();
  assert.equal(await propertySheet(propertyCommentReader).locator('textarea').count(), 0);
  assert.equal(await tablePropertyComment('reviewed', propertyCommentReader).count(), 0);
  await closeDiscussionSheet(propertyCommentReader);
  assert.equal((await member.request.post(`${origin}${propertyCommentsPath}`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: { text: '읽기 권한의 차단된 댓글', propertyId: 'note' },
  })).status(), 403);
  await setPropertyCommentPermission('comment');
  await propertyCommentReader.goto(propertyRowUrl);
  await rowPropertyComment('note', propertyCommentReader).click();
  const memberPropertyText = '댓글 권한으로 같은 속성에 남긴 의견입니다.';
  const memberPropertyRoot = await postPropertyComment(memberPropertyText, 'note', propertyCommentReader);
  assert.equal(memberPropertyRoot.authorId, 'member');
  assert.equal(await propertyCommentReader.locator('.qdb-row-property .qdb-cell-trigger').count(), 0);
  await propertyCommentReader.close();
  const rawPropertyComments = (await request<{ comments: Comment[] }>(owner, propertyCommentsPath)).comments;
  assert.deepEqual(new Set(rawPropertyComments.filter(({ propertyId }) => propertyId === 'note').map(({ id }) => id)),
    new Set([propertyRoot.id, memberPropertyRoot.id]));
  assert.equal(rawPropertyComments.find(({ id }) => id === propertyReply.id)?.parentId, propertyRoot.id);
  const { items: propertyCommentCounts } = await request<{ items: { rowId: string; propertyId: string; count: number }[] }>(
    owner, `${propertyCommentEndpoint}/property-comments`,
  );
  assert.equal(propertyCommentCounts.find(({ rowId, propertyId }) => rowId === propertyCommentRowId && propertyId === 'note')?.count, 2);

  const propertyPublicationPath = `/api/hosting/pages/${propertyCommentSource.id}/publication`;
  const propertyPublication = await request<{ publication: { slug: string } }>(owner, propertyPublicationPath, 'PUT', {
    title: '공개 속성 댓글 검증', content: JSON.stringify(await request<DbData>(owner, propertyCommentEndpoint)),
  });
  const propertyPublicationContext = await browser.newContext({ locale: 'ko-KR' });
  const propertyPublicationPage = await newCommentBrowserPage(propertyPublicationContext);
  const privateCommentRequests: string[] = [];
  propertyPublicationPage.on('request', (entry) => {
    if (entry.url().startsWith(`${origin}/api/comments/`) || new URL(entry.url()).pathname.endsWith('/property-comments'))
      privateCommentRequests.push(entry.url());
  });
  const propertyPublicationSlug = propertyPublication.publication.slug;
  const propertyPublicationResponse = await propertyPublicationContext.request.get(`${origin}/api/public/${propertyPublicationSlug}`);
  assert.equal(propertyPublicationResponse.ok(), true, await propertyPublicationResponse.text());
  const propertyPublicationContent = ((await propertyPublicationResponse.json()) as { content: string }).content;
  for (const text of [tablePropertyRootText, propertyReplyText, memberPropertyText, separatePropertyText, checkboxPropertyText]) {
    assert.equal(propertyPublicationContent.includes(text), false);
  }
  await propertyPublicationPage.goto(`${origin}/s/${propertyPublicationSlug}`);
  await propertyCommentCell('note', propertyPublicationPage).getByText(updatedPropertyCommentValue, { exact: true }).waitFor();
  await propertyCommentCell('title', propertyPublicationPage).locator('.qdb-open-row').click();
  await propertyPublicationPage.locator('.qdb-row-detail').waitFor();
  assert.equal(await propertyPublicationPage.locator('[data-table-property-comment], [data-row-property-comment], [data-property-comment-sheet]').count(), 0);
  assert.deepEqual(privateCommentRequests, []);
  await request(owner, propertyPublicationPath, 'DELETE');
  await propertyPublicationContext.close();
  await propertyCommentOwner.close();
  console.log('Verified: table and row property comments share a real thread across edits, isolate properties and anchors, and follow viewer and snapshot permissions');

  stage = 'quick table discussion materializes only its row and opens the same page thread';
  const quickDiscussionSource = await create('보기에서 항목 댓글 검증');
  const quickDiscussionEndpoint = `/api/database/${quickDiscussionSource.id}`;
  const quickDiscussionUrl = `${origin}/${quickDiscussionSource.id}`;
  const quickDiscussionId = 'quick-discussion-main';
  const quickUncommentedId = 'quick-discussion-peer';
  const quickDiscussionProperties: DbProperty[] = [
    { id: 'quickNote', name: '검토 기록', type: 'text' },
    {
      id: 'quickStatus', name: '상태', type: 'status',
      options: [{ id: 'active', name: '검토 중', color: 'blue' }],
    },
    { id: 'quickDate', name: '일정', type: 'date' },
  ];
  for (const property of quickDiscussionProperties)
    await mutate({ type: 'property.add', property }, quickDiscussionSource.id);
  for (const [id, title] of [[quickDiscussionId, '댓글을 열 항목'], [quickUncommentedId, '댓글이 없는 항목']]) {
    await mutate({ type: 'row.add', row: row(id, title, {
      quickNote: '검토할 값', quickStatus: 'active', quickDate: today,
    }) }, quickDiscussionSource.id);
  }
  const getQuickDiscussion = () => request<DbData>(owner, quickDiscussionEndpoint);
  const quickDefaultView = (await getQuickDiscussion()).views[0];
  const quickTableUrl = `${quickDiscussionUrl}?view=${quickDefaultView.id}`;
  const quickDiscussionViews = ['list', 'board', 'gallery', 'calendar', 'timeline'] as const;
  for (const type of quickDiscussionViews) {
    await mutate({ type: 'view.add', view: {
      ...quickDefaultView, id: `quick-${type}`, name: t(`dbx.layout.${type}`), type,
      ...(type === 'board' && { groupBy: 'quickStatus' }),
      ...((type === 'calendar' || type === 'timeline') && { dateProperty: 'quickDate' }),
      ...(type === 'timeline' && { timelineTableVisible: true }),
    } }, quickDiscussionSource.id);
  }
  const shareQuickDiscussion = (permission: 'view' | 'comment') => request(
    owner, `/api/pages/${quickDiscussionSource.id}/sharing/people`, 'POST', { email: 'member@example.test', permission },
  );
  await shareQuickDiscussion('view');
  const quickOwnerPage = await newCommentBrowserPage(owner);
  const quickTableRow = (id: string, current = quickOwnerPage) => current.locator(`.qdb-table tr[data-row-id="${id}"]`);
  const quickMarker = (id = quickDiscussionId, current = quickOwnerPage) =>
    current.locator(`button[data-row-discussion-marker="${id}"]`);
  const quickMenuCommand = (id: string, current = quickOwnerPage) =>
    current.locator(`[role="menuitem"][data-row-discussion-action="${id}"]`);
  const quickSheet = (current = quickOwnerPage) => current.locator('[data-row-discussion-sheet]');
  const closeQuickSheet = async (current = quickOwnerPage) => {
    await quickSheet(current).locator('.thread-sidebar-close').click();
    await quickSheet(current).waitFor({ state: 'hidden' });
  };
  const openQuickTableMenu = async (id: string, current = quickOwnerPage) => {
    await quickTableRow(id, current).hover();
    await quickTableRow(id, current).getByRole('button', { name: t('dbx.rowActions'), exact: true }).click();
  };
  const postQuickComment = async (current: BrowserPage, pageId: string, text: string) => {
    await quickSheet(current).locator('textarea.thread-input-field').fill(text);
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}/api/comments/${pageId}` && entry.request().method() === 'POST'),
      quickSheet(current).locator('button.thread-input-send').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { text, parentId: null });
    const { comment } = (await response.json()) as { comment: Comment };
    assert.equal(comment.pageId, pageId);
    assert.equal(comment.parentId, null);
    assert.equal(comment.propertyId ?? comment.blockId ?? comment.textAnchor, undefined);
    await quickSheet(current).getByText(text, { exact: true }).waitFor();
    return comment;
  };
  await quickOwnerPage.goto(quickTableUrl);
  await quickTableRow(quickDiscussionId).waitFor();
  assert.equal(await quickMarker().count(), 0);
  assert.ok((await getQuickDiscussion()).rows.every(({ pageId }) => !pageId));
  await openQuickTableMenu(quickDiscussionId);
  const [quickMaterialized] = await Promise.all([
    quickOwnerPage.waitForResponse((entry) =>
      entry.url() === `${origin}${quickDiscussionEndpoint}/row/${quickDiscussionId}/page` && entry.request().method() === 'GET'),
    quickMenuCommand(quickDiscussionId).click(),
  ]);
  assert.equal(quickMaterialized.ok(), true, await quickMaterialized.text());
  const { pageId: quickRowPage } = (await quickMaterialized.json()) as { pageId: string };
  const quickRowComments = `/api/comments/${quickRowPage}`;
  const quickRoot = await postQuickComment(quickOwnerPage, quickRowPage, '보기에서 바로 작성한 항목 댓글입니다.');
  await closeQuickSheet();
  await quickMarker().waitFor();
  assert.equal((await quickMarker().innerText()).trim(), '1');
  const actualQuickRows = (await getQuickDiscussion()).rows;
  assert.equal(actualQuickRows.find(({ id }) => id === quickDiscussionId)?.pageId, quickRowPage);
  assert.equal(actualQuickRows.find(({ id }) => id === quickUncommentedId)?.pageId, undefined);
  const quickBodyText = '항목 댓글과 본문 댓글을 각각 확인합니다.';
  const quickBlockId = 'quick-discussion-block';
  const quickReplyText = '항목 댓글에 이어서 남기는 답글입니다.';
  const quickBodyCommentText = '항목 표시 개수에 포함되지 않는 본문 댓글입니다.';
  const quickPropertyCommentText = '항목 표시 개수에 포함되지 않는 속성 댓글입니다.';
  await request(owner, `/api/pages/${quickRowPage}/content`, 'PUT', {
    content: JSON.stringify([{
      id: quickBlockId, type: 'paragraph', props: {}, children: [],
      content: [{ type: 'text', text: quickBodyText, styles: {} }],
    }]),
  });
  await request(owner, quickRowComments, 'POST', { text: quickReplyText, parentId: quickRoot.id });
  await request(owner, quickRowComments, 'POST', { text: quickBodyCommentText, blockId: quickBlockId });
  await request(owner, quickRowComments, 'POST', { text: quickPropertyCommentText, propertyId: 'quickNote' });
  const quickSummary = (scope: 'page' | 'all') => request<{
    items: { rowId: string; propertyId: string; count: number }[]; rows: { rowId: string; count: number }[];
  }>(owner, `${quickDiscussionEndpoint}/property-comments?scope=${scope}`);
  assert.deepEqual(await quickSummary('page'), { items: [], rows: [{ rowId: quickDiscussionId, count: 2 }] });
  assert.deepEqual(await quickSummary('all'), {
    items: [{ rowId: quickDiscussionId, propertyId: 'quickNote', count: 1 }],
    rows: [{ rowId: quickDiscussionId, count: 2 }],
  });

  stage = 'quick discussion reply mute persists across the table and row detail';
  const setQuickReplyMute = async (sheet: ReturnType<typeof quickSheet>, muted: boolean) => {
    const message = sheet.locator(`[data-comment-message="${quickRoot.id}"]`);
    await message.hover();
    await message.getByRole('button', { name: t('comments.tooltip.more'), exact: true }).click();
    const command = message.locator(muted ? '[data-comment-mute]' : '[data-comment-unmute]');
    const [response] = await Promise.all([
      quickOwnerPage.waitForResponse((entry) =>
        entry.url() === `${origin}${quickRowComments}/${quickRoot.id}/mute` && entry.request().method() === 'PUT'),
      command.click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { muted });
    assert.deepEqual(await response.json(), { success: true, muted });
  };
  await quickMarker().click();
  await setQuickReplyMute(quickSheet(), true);
  await closeQuickSheet();
  await quickMarker().getByText('2', { exact: true }).waitFor();
  assert.deepEqual((await quickSummary('page')).rows, [{ rowId: quickDiscussionId, count: 2 }]);

  await quickTableRow(quickDiscussionId).locator('.qdb-open-row').click();
  await pageDiscussion(quickOwnerPage).locator('[data-row-discussion-open]').click();
  await commentSheet(quickOwnerPage).locator(`[data-comment-thread="${quickRoot.id}"]`).waitFor();
  for (const text of [quickBodyCommentText, quickPropertyCommentText])
    assert.equal(await commentSheet(quickOwnerPage).getByText(text, { exact: true }).count(), 0);
  await setQuickReplyMute(commentSheet(quickOwnerPage), false);
  await closeDiscussionSheet(quickOwnerPage);

  stage = 'quick discussion markers show the same root in six layouts and update after resolution';
  const quickLayoutRow = {
    list: '.qdb-list-row', board: '.qdb-board .qdb-card', gallery: '.qdb-gallery .qdb-card',
    calendar: '.qdb-calendar-card', timeline: '.qdb-timeline-table-row',
  };
  for (const type of quickDiscussionViews) {
    await quickOwnerPage.goto(`${quickDiscussionUrl}?view=quick-${type}`);
    const discussionLayoutRow = quickOwnerPage.locator(`${quickLayoutRow[type]}[data-row-id="${quickDiscussionId}"]`);
    const sameLayoutMarker = discussionLayoutRow.locator(quickMarker());
    await sameLayoutMarker.waitFor();
    assert.equal((await sameLayoutMarker.innerText()).trim(), '2');
    if (type === 'board' || type === 'gallery') {
      assert.equal(await sameLayoutMarker.evaluate((marker) => !!marker.closest('.qdb-card-discussion')), true);
    }
    assert.equal(await quickMarker(quickUncommentedId).count(), 0);
    await sameLayoutMarker.click();
    const sameThread = quickSheet().locator(`[data-comment-thread="${quickRoot.id}"]`);
    await sameThread.waitFor();
    assert.equal(await quickSheet().locator('[data-comment-thread]').count(), 1);
    if (type === 'board') await screenshot('quick-item-discussion-board', quickOwnerPage);
    await closeQuickSheet();
    if (type === 'board') {
      await discussionLayoutRow.click({ button: 'right', position: { x: 7, y: 3 } });
      await quickMenuCommand(quickDiscussionId).and(quickOwnerPage.locator('[role="menu"]:popover-open button')).click();
      await sameThread.waitFor();
      await closeQuickSheet();
    }
  }
  await quickOwnerPage.goto(quickTableUrl);
  await quickMarker().click();
  const quickThread = quickSheet().locator(`[data-comment-thread="${quickRoot.id}"]`);
  const toggleQuickResolution = async (resolved: boolean) => {
    await quickThread.locator('.thread-msg').first().hover();
    const [response] = await Promise.all([
      quickOwnerPage.waitForResponse((entry) =>
        entry.url() === `${origin}${quickRowComments}/${quickRoot.id}/resolve` && entry.request().method() === 'PUT'),
      quickThread.locator('button[data-comment-resolve]').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.equal(((await response.json()) as { comment: Comment }).comment.resolved, resolved);
  };
  await toggleQuickResolution(true);
  await quickThread.locator('.thread-resolved-badge').waitFor();
  await quickMarker().waitFor({ state: 'hidden' });
  assert.deepEqual((await quickSummary('page')).rows, []);
  await toggleQuickResolution(false);
  await quickThread.locator('.thread-resolved-badge').waitFor({ state: 'hidden' });
  await closeQuickSheet();
  await quickMarker().waitFor();
  assert.equal((await quickMarker().innerText()).trim(), '2');
  await screenshot('quick-item-discussion-table-markers', quickOwnerPage);

  stage = 'quick discussion has viewer and commenter affordances and is absent from publications';
  const quickReaderPage = await newCommentBrowserPage(member);
  await quickReaderPage.goto(quickTableUrl);
  await quickMarker(quickDiscussionId, quickReaderPage).click();
  await quickSheet(quickReaderPage).getByText(quickRoot.text, { exact: true }).waitFor();
  assert.equal(await quickSheet(quickReaderPage).locator('textarea').count(), 0);
  await closeQuickSheet(quickReaderPage);
  await quickTableRow(quickUncommentedId, quickReaderPage).hover();
  assert.equal(await quickMarker(quickUncommentedId, quickReaderPage).count(), 0);
  assert.equal(await quickTableRow(quickUncommentedId, quickReaderPage).locator('.qdb-row-actions').count(), 0);
  await shareQuickDiscussion('comment');
  await quickReaderPage.reload();
  await openQuickTableMenu(quickUncommentedId, quickReaderPage);
  const quickReadOnlyMenu = quickReaderPage.locator('[role="menu"]:popover-open');
  assert.equal(await quickReadOnlyMenu.getByRole('menuitem').count(), 1);
  await quickMenuCommand(quickUncommentedId, quickReaderPage).click();
  await quickSheet(quickReaderPage).waitFor();
  const quickPeerPageId = (await getQuickDiscussion()).rows.find(({ id }) => id === quickUncommentedId)?.pageId;
  assert.ok(quickPeerPageId);
  const quickPeerComment = await postQuickComment(quickReaderPage, quickPeerPageId, '댓글 권한으로 작성한 항목 댓글입니다.');
  assert.equal(quickPeerComment.authorId, 'member');
  assert.equal(await quickReaderPage.locator('.qdb-table .qdb-cell-trigger').count(), 0);

  stage = 'database row reactions reach the comment author and open the exact row permalink';
  await quickOwnerPage.bringToFront();
  await quickOwnerPage.goto(quickTableUrl);
  await quickMarker(quickUncommentedId).click();
  const peerMessage = quickSheet().locator(`[data-comment-message="${quickPeerComment.id}"]`);
  await peerMessage.hover();
  await peerMessage.getByRole('button', { name: t('comments.tooltip.addEmoji'), exact: true }).click();
  const peerEmoji = quickSheet().locator('.emoji-picker');
  await peerEmoji.locator('.emoji-picker-search').fill('👍');
  const [rowReaction] = await Promise.all([
    quickOwnerPage.waitForResponse((response) => response.request().method() === 'PUT' &&
      response.url() === `${origin}/api/comments/${quickPeerPageId}/${quickPeerComment.id}/react`),
    peerEmoji.getByRole('button', { name: '👍', exact: true }).click(),
  ]);
  assert.equal(rowReaction.ok(), true, await rowReaction.text());
  await closeQuickSheet();
  const { items: rowReactionItems } = await request<{
    items: Array<{ id: string; pageId: string; commentId: string; kind: string; emoji?: string }>;
  }>(member, '/api/inbox?kind=discussion');
  const rowReactionNotice = rowReactionItems.find((item) =>
    item.kind === 'reaction' && item.pageId === quickPeerPageId && item.commentId === quickPeerComment.id);
  assert.equal(rowReactionNotice?.emoji, '👍');
  assert.ok(rowReactionNotice);
  await quickReaderPage.bringToFront();
  await quickReaderPage.goto(`${origin}/inbox?status=active&kind=discussion`);
  const rowReactionInbox = quickReaderPage.locator(`[data-inbox-item="${rowReactionNotice.id}"]`);
  await rowReactionInbox.getByText(quickPeerComment.text, { exact: true }).waitFor();
  await rowReactionInbox.locator('[data-inbox-open]').click();
  await quickReaderPage.waitForURL(`${origin}/${quickPeerPageId}?comment=${quickPeerComment.id}`);
  await quickReaderPage.locator(`.thread-sidebar.open [data-comment-message="${quickPeerComment.id}"][data-comment-link-target="true"]`).waitFor();
  await quickReaderPage.close();
  console.log('Verified: reacting in the database row sheet notifies the comment author and opens its exact row comment from Inbox');

  await request(owner, `/api/pages/${quickDiscussionSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const quickPublicationPath = `/api/hosting/pages/${quickDiscussionSource.id}/publication`;
  const { publication: quickPublication } = await request<{ publication: { slug: string } }>(owner, quickPublicationPath, 'PUT', {
    title: '공개 항목 댓글 검증', content: JSON.stringify(await getQuickDiscussion()),
  });
  const quickPublicContext = await browser.newContext({ locale: 'ko-KR' });
  const quickPublicPage = await newCommentBrowserPage(quickPublicContext);
  const quickPrivateRequests: string[] = [];
  quickPublicPage.on('request', (entry) => {
    if (entry.url().startsWith(`${origin}/api/comments/`) || new URL(entry.url()).pathname.endsWith('/property-comments'))
      quickPrivateRequests.push(entry.url());
  });
  const quickSnapshot = await request<{ content: string }>(quickPublicContext, `/api/public/${quickPublication.slug}`);
  assert.ok(quickSnapshot.content.includes(quickBodyText));
  for (const text of [quickRoot.text, quickPeerComment.text, quickReplyText, quickBodyCommentText, quickPropertyCommentText])
    assert.equal(quickSnapshot.content.includes(text), false);
  await quickPublicPage.goto(`${origin}/s/${quickPublication.slug}`);
  await quickTableRow(quickDiscussionId, quickPublicPage).locator('.qdb-open-row').click();
  await quickPublicPage.locator('[data-published-row-body]').getByText(quickBodyText, { exact: true }).waitFor();
  assert.equal(await quickPublicPage.locator('[data-row-discussion-marker], [data-row-discussion-action], [data-row-discussion-sheet]').count(), 0);
  assert.deepEqual(quickPrivateRequests, []);
  await request(owner, quickPublicationPath, 'DELETE');
  await quickPublicContext.close();
  await quickOwnerPage.close();
  console.log('Verified: six database layouts open the same quick item discussion and update counts after resolution, with viewer/commenter permissions and no published data');

  stage = 'database Person assignment notifications, notification settings and current recipient access';
  const assignmentSource = await create('담당자 지정 알림 검증');
  const assignmentEndpoint = `/api/database/${assignmentSource.id}`;
  const assignmentRowId = 'task-assignment-row';
  const assignmentRowTitle = '실제 담당자를 정할 작업';
  const assigneeProperty: DbProperty = { id: 'assignee', name: '담당자', type: 'person' };
  const quietPersonProperty: DbProperty = { id: 'quietPerson', name: '알림 없는 검토자', type: 'person' };
  for (const property of [assigneeProperty, quietPersonProperty])
    await mutate({ type: 'property.add', property }, assignmentSource.id);
  const blankAssignment = await mutate({ type: 'row.add', row: row(assignmentRowId, assignmentRowTitle) }, assignmentSource.id);
  assert.equal(blankAssignment.rows.find(({ id }) => id === assignmentRowId)?.pageId, undefined);
  const assignmentSharing = `/api/pages/${assignmentSource.id}/sharing/people`;
  await request(owner, assignmentSharing, 'POST', { email: 'member@example.test', permission: 'view' });

  type AssignmentNotice = {
    id: string;
    kind: string;
    pageId: string;
    rowId?: string;
    propertyId?: string;
    rowTitle?: string;
    propertyName?: string;
    authorName: string;
    rootId: string | null;
    commentId: string | null;
    read: boolean;
  };
  const assignmentInbox = (context = member, kind = 'mention') =>
    request<{ items: AssignmentNotice[]; unreadCount: number }>(context, `/api/inbox?status=active&kind=${kind}`);
  const personNotices = (listing: Awaited<ReturnType<typeof assignmentInbox>>) =>
    listing.items.filter(({ kind, pageId }) => kind === 'personAssigned' && pageId === assignmentSource.id);
  const beforePersonAssignment = await assignmentInbox();
  assert.deepEqual(personNotices(beforePersonAssignment), []);
  const assignmentOwnerPage = await newCommentBrowserPage(owner);
  await assignmentOwnerPage.goto(`${origin}/${assignmentSource.id}`);
  const assignmentPersonCell = (property: DbProperty) => assignmentOwnerPage.locator(
    `.qdb-table tr[data-row-id="${assignmentRowId}"] td[data-property-id="${property.id}"]`,
  );
  const assignmentChange = (type: DbMutation['type'], perform: () => Promise<void>) =>
    groupAction(type, perform, assignmentOwnerPage, assignmentEndpoint);
  const selectPerson = async (property: DbProperty, name: string, expected: string[]) => {
    await assignmentPersonCell(property).locator('.qdb-cell-trigger').click();
    const picker = assignmentOwnerPage.getByRole('listbox', { name: property.name, exact: true });
    const result = await assignmentChange('row.update', () => picker.getByRole('option', { name, exact: true }).click());
    assert.deepEqual(trackedRowUpdate(result.action), { type: 'row.update', id: assignmentRowId, cells: { [property.id]: expected } });
    assert.deepEqual(result.data.rows.find(({ id }) => id === assignmentRowId)?.cells[property.id], expected);
    await assignmentOwnerPage.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
  };
  await selectPerson(assigneeProperty, 'Member', ['member']);
  const afterPersonAssignment = await assignmentInbox();
  const [personNotice] = personNotices(afterPersonAssignment);
  assert.equal(personNotices(afterPersonAssignment).length, 1);
  assert.equal(personNotice.rowId, assignmentRowId);
  assert.equal(personNotice.propertyId, assigneeProperty.id);
  assert.equal(personNotice.rowTitle, assignmentRowTitle);
  assert.equal(personNotice.propertyName, assigneeProperty.name);
  assert.equal(personNotice.authorName, 'Owner');
  assert.equal(personNotice.rootId, null);
  assert.equal(personNotice.commentId, null);
  assert.equal(personNotice.read, false);
  assert.equal(afterPersonAssignment.unreadCount, beforePersonAssignment.unreadCount + 1);
  await mutate({ type: 'row.update', id: assignmentRowId, cells: { [assigneeProperty.id]: ['member'] } }, assignmentSource.id);
  await selectPerson(assigneeProperty, 'Owner', ['member', 'owner']);
  assert.deepEqual(personNotices(await assignmentInbox()), [personNotice]);
  assert.deepEqual(personNotices(await assignmentInbox(owner)), []);
  assert.deepEqual(personNotices(await assignmentInbox(member, 'discussion')), []);
  assert.deepEqual(personNotices(await assignmentInbox(member, 'access')), []);

  await openColumnPropertyEditor(assignmentOwnerPage, quietPersonProperty.name);
  const assignmentPropertyDialog = assignmentOwnerPage.locator('dialog.qdb-property-dialog');
  const personNotifications = assignmentPropertyDialog.locator('select[data-person-notifications]');
  assert.equal(await personNotifications.inputValue(), 'users');
  await personNotifications.selectOption('none');
  await screenshot('person-assignment-notifications-none', assignmentOwnerPage);
  const quietPropertySaved = await assignmentChange('property.update', () =>
    assignmentPropertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click(),
  );
  await assignmentPropertyDialog.waitFor({ state: 'hidden' });
  assert.equal(quietPropertySaved.data.schema.properties.find(({ id }) => id === quietPersonProperty.id)?.personNotifications,
    'none');
  await selectPerson(quietPersonProperty, 'Member', ['member']);
  assert.deepEqual(personNotices(await assignmentInbox()), [personNotice]);

  const personInboxPage = await newCommentBrowserPage(member);
  const mentionsUrl = `${origin}/inbox?status=active&kind=mention`;
  await personInboxPage.goto(mentionsUrl);
  const personInboxRow = personInboxPage.locator(`[data-inbox-item="${personNotice.id}"][data-inbox-item-kind="personAssigned"]`);
  await personInboxRow.waitFor();
  assert.equal(await personInboxRow.getAttribute('data-inbox-read'), 'false');
  assert.equal(await personInboxRow.locator('[data-inbox-assignment-row]').innerText(), assignmentRowTitle);
  assert.equal(await personInboxRow.locator('[data-inbox-assignment-property]').innerText(), assigneeProperty.name);
  const assignedItemLink = personInboxRow.locator('[data-inbox-open]');
  const assignedItemPath = `/${assignmentSource.id}?row=${encodeURIComponent(assignmentRowId)}`;
  assert.equal(await assignedItemLink.getAttribute('href'), assignedItemPath);
  await screenshot('person-assignment-inbox', personInboxPage);
  const [openedAssignedItem] = await Promise.all([
    personInboxPage.waitForResponse((entry) =>
      entry.url() === `${origin}/api/inbox/${personNotice.id}` && entry.request().method() === 'PATCH'),
    assignedItemLink.click(),
  ]);
  assert.equal(openedAssignedItem.ok(), true, await openedAssignedItem.text());
  assert.deepEqual(openedAssignedItem.request().postDataJSON(), { read: true });
  await personInboxPage.waitForURL(`${origin}${assignedItemPath}`);
  await personInboxPage.locator('.qdb-row-detail').getByText(assignmentRowTitle, { exact: true }).waitFor();
  assert.deepEqual(personNotices(await assignmentInbox()), [{ ...personNotice, read: true }]);

  await selectPerson(assigneeProperty, 'Member', ['owner']);
  assert.deepEqual(personNotices(await assignmentInbox()), [{ ...personNotice, read: true }]);
  await selectPerson(assigneeProperty, 'Member', ['owner', 'member']);
  const repeatedAssignment = personNotices(await assignmentInbox());
  assert.equal(repeatedAssignment.length, 2);
  assert.equal(repeatedAssignment.find(({ id }) => id === personNotice.id)?.read, true);
  assert.equal(repeatedAssignment.find(({ id }) => id !== personNotice.id)?.read, false);
  await request(owner, `${assignmentSharing}/member`, 'DELETE');
  assert.deepEqual(personNotices(await assignmentInbox()), []);
  await personInboxPage.goto(mentionsUrl);
  await personInboxPage.locator('[data-inbox-page]').waitFor();
  assert.equal(await personInboxPage.locator('[data-inbox-item-kind="personAssigned"]').count(), 0);
  await personInboxPage.close();
  await assignmentOwnerPage.close();
  console.log('Verified: Person assignment sends one eligible mention, opens and reads the exact row, honors disabled fields, and hides notices after access revocation');

  stage = 'button notifications in a second account';
  const notifyDb = await create('버튼 알림 확인');
  const notifyEndpoint = `/api/database/${notifyDb.id}`;
  const notifySharing = `/api/pages/${notifyDb.id}/sharing/people`;
  await request(owner, notifySharing, 'POST', { email: 'member@example.test', permission: 'view' });
  await mutate({ type: 'property.add', property: {
    id: 'notify-assignee', name: '담당자', type: 'person', personNotifications: 'none',
  } }, notifyDb.id);
  await mutate({ type: 'property.add', property: {
    id: 'notify-action', name: '검토 알림', type: 'button',
  } }, notifyDb.id);
  await mutate({ type: 'property.add', property: {
    id: 'notify-price', name: '금액', type: 'number',
  } }, notifyDb.id);
  await mutate({ type: 'row.add', row: row('notify-row', '검토할 항목', {
    'notify-assignee': ['member'], 'notify-price': 12,
  }) }, notifyDb.id);
  const notifyOwner = await newCommentBrowserPage(owner);
  await notifyOwner.goto(`${origin}/${notifyDb.id}`);
  const configureNotice = async (recipient: 'people' | 'property' | 'actor', message: string) => {
    await openColumnPropertyEditor(notifyOwner, '검토 알림');
    const editor = notifyOwner.locator('.qdb-property-dialog');
    const save = editor.getByRole('button', { name: t('dbx.property.save'), exact: true });
    const enabled = editor.getByRole('checkbox', { name: t('dbx.button.notify.enabled'), exact: true });
    if (await enabled.isChecked()) await enabled.uncheck();
    await enabled.check();
    await editor.getByRole('combobox', { name: t('dbx.button.notify.recipients'), exact: true })
      .selectOption(recipient === 'actor' ? 'people' : recipient);
    if (recipient === 'people')
      await editor.getByRole('combobox', { name: t('dbx.button.notify.addPerson'), exact: true }).selectOption('member');
    else if (recipient === 'actor')
      await editor.getByRole('checkbox', { name: t('dbx.button.notify.includeActor'), exact: true }).check();
    else
      await editor.getByRole('combobox', { name: t('dbx.button.notify.property'), exact: true }).selectOption('notify-assignee');
    if (recipient === 'people') assert.equal(await save.isDisabled(), true);
    const messageInput = editor.getByRole('textbox', { name: t('dbx.button.notify.message'), exact: true });
    await messageInput.fill(message);
    if (recipient === 'property') {
      await messageInput.press('End');
      await messageInput.press('@');
      await editor.getByRole('combobox', { name: t('dbx.button.notify.chooseMention'), exact: true })
        .selectOption('property:title');
      await editor.getByRole('textbox', { name: t('dbx.button.notify.moreText'), exact: true }).fill(' · 계산 금액 ');
      await editor.getByRole('button', { name: t('dbx.property.formula'), exact: true }).click();
      const expression = editor.getByRole('textbox', { name: t('dbx.property.formula'), exact: true });
      await expression.fill('prop(');
      assert.equal(await save.isDisabled(), true);
      await expression.fill('prop("금액") * 2');
    }
    await save.click();
    await editor.waitFor({ state: 'hidden' });
    await notifyOwner.reload({ waitUntil: 'domcontentloaded' });
  };
  const sendNotice = async (recipient: 'people' | 'property', message: string) => {
    await configureNotice(recipient, message);
    await groupAction('row.runButton',
      () => notifyOwner.getByRole('button', { name: '검토 알림', exact: true }).and(notifyOwner.locator('[data-database-button]')).click(),
      notifyOwner, notifyEndpoint);
  };
  await sendNotice('people', '선택한 멤버에게 검토를 요청합니다.');
  await sendNotice('property', '검토 대상 ');
  const noticeInbox = await newCommentBrowserPage(member);
  await noticeInbox.goto(`${origin}/inbox`);
  const buttonNotices = noticeInbox.locator('[data-inbox-item-kind="buttonNotification"]');
  await buttonNotices.getByText('선택한 멤버에게 검토를 요청합니다.', { exact: true }).waitFor();
  const rowNotice = buttonNotices.filter({ hasText: '검토 대상 검토할 항목 · 계산 금액 24' });
  await rowNotice.waitFor();
  assert.equal(await buttonNotices.count(), 2);
  const noticeLink = rowNotice.locator('[data-inbox-open]');
  const referencedRowPath = `/${notifyDb.id}?row=notify-row`;
  assert.equal(await noticeLink.getAttribute('href'), referencedRowPath);
  await noticeLink.click();
  await noticeInbox.waitForURL(`${origin}${referencedRowPath}`);
  await noticeInbox.locator('.qdb-row-detail').getByText('검토할 항목', { exact: true }).waitFor();
  await noticeInbox.close();
  console.log('Verified: button recipients get plain or evaluated messages after reload, and open the triggering row.');

  stage = 'button click notifies the current runner and immediately updates their inbox badge';
  const dynamicMessage = '이 버튼을 누른 계정에만 도착하는 알림입니다.';
  await configureNotice('actor', dynamicMessage);
  await request(owner, notifySharing, 'POST', { email: 'member@example.test', permission: 'edit' });
  const clicker = await newCommentBrowserPage(member);
  const { unreadCount: unreadBefore } = await request<{ unreadCount: number }>(member, '/api/inbox?summary=1');
  await clicker.goto(`${origin}/${notifyDb.id}`);
  const inboxBadge = (count: number) => clicker.locator(
    `[data-inbox-nav][aria-description=${JSON.stringify(t('inbox.unreadCount', { count: String(count) }))}]`,
  );
  if (unreadBefore) await inboxBadge(unreadBefore).waitFor();
  await groupAction('row.runButton', () => clicker.locator('[data-database-button]').click(), clicker, notifyEndpoint);
  await inboxBadge(unreadBefore + 1).waitFor({ timeout: 5000 });
  await clicker.goto(`${origin}/inbox`);
  const clickedNotice = clicker.locator('[data-inbox-item-kind="buttonNotification"]')
    .filter({ has: clicker.getByText(dynamicMessage, { exact: true }) });
  await clickedNotice.waitFor();
  assert.equal(await clickedNotice.count(), 1);
  assert.equal(await clickedNotice.locator('[data-inbox-open]').getAttribute('href'), referencedRowPath);
  const ownerInbox = await request<{ items: Array<{ text?: string }> }>(owner, '/api/inbox?status=unread');
  assert.equal(ownerInbox.items.some(({ text }) => text === dynamicMessage), false);
  await request(owner, `${notifySharing}/member`, 'DELETE');
  await clicker.close();
  await notifyOwner.close();
  console.log('Verified: the runner, independently of the button author, gets the notification and an immediate badge update.');

  stage = 'database property deletion and recovery';
  const recoveryDatabase = await create('삭제된 속성 복구 검증');
  const recoveryEndpoint = `/api/database/${recoveryDatabase.id}`;
  const recoveryArchive = `${recoveryEndpoint}/deleted-properties`;
  const recoveryUrl = `${origin}/${recoveryDatabase.id}`;
  const recoverableProperty: DbProperty = { id: 'recoverable-amount', name: '복구할 금액', type: 'number' };
  const preservedProperty: DbProperty = { id: 'preserved-note', name: '별도 기록', type: 'text' };
  for (const property of [recoverableProperty, preservedProperty])
    await mutate({ type: 'property.add', property }, recoveryDatabase.id);
  const recoveryFirstRow = row('recover-zero', '금액이 0인 항목', {
    [recoverableProperty.id]: 0, [preservedProperty.id]: '처음 저장한 내용',
  });
  const recoverySecondRow = row('recover-nonzero', '금액이 양수인 항목', {
    [recoverableProperty.id]: 135, [preservedProperty.id]: '함께 유지되는 내용',
  });
  for (const entry of [recoveryFirstRow, recoverySecondRow])
    await mutate({ type: 'row.add', row: entry }, recoveryDatabase.id);
  const deletedProperties = async () => (await request<{
    properties: Array<Pick<DbProperty, 'id' | 'name' | 'type'> & { deletionId: string; deletedAt: string | number }>;
  }>(owner, recoveryArchive)).properties;
  assert.deepEqual(await deletedProperties(), []);
  const recoveryPage = await newCommentBrowserPage(owner);
  await recoveryPage.goto(recoveryUrl);
  const activeRecoveryProperty = recoveryPage.getByRole('button', {
    name: t('dbx.editProperty', { name: recoverableProperty.name }), exact: true,
  });
  const recoveryCell = (rowId: string) => recoveryPage.locator(
    `.qdb-table tr[data-row-id="${rowId}"] td[data-property-id="${recoverableProperty.id}"]`,
  );
  const recoveryPropertyDialog = recoveryPage.locator('dialog.qdb-property-dialog');
  const recoverySettings = recoveryPage.locator('dialog.qdb-settings');
  const openPropertyManagement = async () => {
    await recoveryPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await recoverySettings.getByRole('button', { name: t('dbx.editProperties'), exact: true }).click();
  };
  const closeRecoverySettings = async () => {
    if (await recoverySettings.isVisible()) {
      await recoverySettings.locator('header').getByRole('button', { name: t('dbx.close'), exact: true }).click();
      await recoverySettings.waitFor({ state: 'hidden' });
    }
  };

  stage = 'ordered property name search in database settings';
  await openPropertyManagement();
  const propertySearch = recoverySettings.getByRole('searchbox', { name: t('dbx.searchProperties') });
  const managedProperties = recoverySettings.getByRole('list', { name: t('dbx.editProperties') });
  const searchResult = managedProperties.getByRole('button').filter({ hasText: recoverableProperty.name });
  const otherSearchResult = managedProperties.getByRole('button').filter({ hasText: preservedProperty.name });
  const addManagedProperty = managedProperties.getByRole('button', { name: t('dbx.addProperty'), exact: true });
  await propertySearch.fill('복액');
  await searchResult.waitFor();
  assert.equal(await searchResult.isEnabled(), true);
  assert.equal(await managedProperties.getByRole('button').count(), 2);
  await searchResult.click();
  await recoveryPropertyDialog.waitFor();
  assert.equal(await recoveryPropertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).inputValue(), recoverableProperty.name);
  await recoveryPropertyDialog.locator('footer').getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
  await recoveryPropertyDialog.waitFor({ state: 'hidden' });

  await propertySearch.fill('액복');
  const noSearchResult = managedProperties.getByRole('status');
  await noSearchResult.waitFor();
  assert.equal(await noSearchResult.textContent(), t('dbx.noMatchingProperties'));
  assert.equal(await managedProperties.getByRole('button').count(), 1);
  assert.equal(await addManagedProperty.isEnabled(), true);
  await propertySearch.clear();
  await Promise.all([searchResult.waitFor(), otherSearchResult.waitFor()]);
  assert.equal(await noSearchResult.count(), 0);
  await closeRecoverySettings();
  console.log('Verified: database property search matches Korean property names in order and leaves property creation available');

  stage = 'database property deletion and recovery';
  const removeRecoveryProperty = async () => {
    await openColumnPropertyEditor(recoveryPage, recoverableProperty.name);
    await recoveryPropertyDialog.getByRole('button', { name: t('dbx.property.delete'), exact: true }).click();
    const deletePrompt = recoveryPropertyDialog.locator('.qdb-property-delete-confirm');
    const removed = await groupAction('property.delete', () => deletePrompt.getByRole('button', {
      name: t('dbx.property.deleteConfirm'), exact: true,
    }).click(), recoveryPage, recoveryEndpoint);
    assert.deepEqual(removed.action, { type: 'property.delete', id: recoverableProperty.id });
    await recoveryPropertyDialog.waitFor({ state: 'hidden' });
    await activeRecoveryProperty.waitFor({ state: 'hidden' });
    assert.equal(await recoveryCell(recoveryFirstRow.id).count(), 0);
    assert.equal(removed.data.schema.properties.some(({ id }) => id === recoverableProperty.id), false);
    assert.ok(removed.data.rows.every(({ cells }) => !(recoverableProperty.id in cells)));
  };
  await recoveryCell(recoveryFirstRow.id).getByText('0', { exact: true }).waitFor();
  await recoveryCell(recoverySecondRow.id).getByText('135', { exact: true }).waitFor();
  await removeRecoveryProperty();
  const [firstArchive] = await deletedProperties();
  assert.ok(firstArchive?.deletionId && firstArchive.deletedAt);
  assert.equal(firstArchive.id, recoverableProperty.id);
  assert.equal(firstArchive.name, recoverableProperty.name);
  assert.equal(firstArchive.type, recoverableProperty.type);
  assert.equal('cells' in firstArchive, false);
  await mutate({ type: 'row.update', id: recoveryFirstRow.id, cells: {
    [preservedProperty.id]: '속성이 삭제된 동안 저장한 수정',
  } }, recoveryDatabase.id);
  const addedAfterArchive = row('recover-new', '속성 삭제 후 만든 항목');
  await mutate({ type: 'row.add', row: addedAfterArchive }, recoveryDatabase.id);
  const recoveryHeaders = { 'X-Workspace-Id': workspace.id };
  const recoveryRecord = (deletionId: string) => `${recoveryArchive}/${encodeURIComponent(deletionId)}`;
  const wrongArchive = `/api/database/${target.id}/deleted-properties`;
  assert.equal((await owner.request.post(`${origin}${wrongArchive}/${encodeURIComponent(firstArchive.deletionId)}/restore`, {
    headers: recoveryHeaders,
  })).status(), 404);
  assert.deepEqual((await request<{ properties: unknown[] }>(owner, wrongArchive)).properties, []);

  await request(owner, `/api/pages/${recoveryDatabase.id}/sharing/people`, 'POST', {
    email: 'member@example.test', permission: 'view',
  });
  const recoveryViewer = await newCommentBrowserPage(member);
  await recoveryViewer.goto(recoveryUrl);
  await recoveryViewer.locator('.qdb-table').waitFor();
  const viewerSettings = recoveryViewer.getByRole('button', { name: t('dbx.viewSettings'), exact: true });
  if (await viewerSettings.isVisible()) await viewerSettings.click();
  assert.equal(await recoveryViewer.getByRole('button', { name: '속성 편집', exact: true }).count(), 0);
  assert.equal(await recoveryViewer.locator('[data-deleted-properties-toggle], [data-deleted-property-id]').count(), 0);
  const readOnlyArchiveCalls = await Promise.all([
    member.request.get(`${origin}${recoveryArchive}`, { headers: recoveryHeaders }),
    member.request.post(`${origin}${recoveryRecord(firstArchive.deletionId)}/restore`, { headers: recoveryHeaders }),
    member.request.delete(`${origin}${recoveryRecord(firstArchive.deletionId)}`, { headers: recoveryHeaders }),
  ]);
  assert.deepEqual(readOnlyArchiveCalls.map((response) => response.status()), [403, 403, 403]);
  await recoveryViewer.close();

  const recoveryToggle = recoverySettings.locator('[data-deleted-properties-toggle]');
  const archivedRecoveryRow = recoverySettings.locator('[data-deleted-property-id]').filter({ hasText: recoverableProperty.name });
  const openRecoveryArchive = async () => {
    await openPropertyManagement();
    if (await recoveryToggle.getAttribute('aria-expanded') !== 'true') await recoveryToggle.click();
    await archivedRecoveryRow.waitFor();
  };
  await recoveryPage.reload();
  await recoveryPage.locator('.qdb-table').waitFor();
  assert.equal(await recoveryCell(recoveryFirstRow.id).count(), 0);
  await openRecoveryArchive();
  assert.deepEqual(await deletedProperties(), [firstArchive]);
  await screenshot('deleted-property-archive', recoveryPage);
  const [restoredProperty] = await Promise.all([
    recoveryPage.waitForResponse((entry) => entry.request().method() === 'POST' &&
      entry.url() === `${origin}${recoveryRecord(firstArchive.deletionId)}/restore`),
    archivedRecoveryRow.locator('[data-restore-deleted-property]').click(),
  ]);
  assert.equal(restoredProperty.ok(), true, await restoredProperty.text());
  const recoveredData = await restoredProperty.json() as DbData;
  const restoredConfig = recoveredData.schema.properties.find(({ id }) => id === recoverableProperty.id);
  assert.ok(restoredConfig);
  assert.equal(restoredConfig.name, recoverableProperty.name);
  assert.equal(restoredConfig.type, recoverableProperty.type);
  assert.equal(recoveredData.rows.find(({ id }) => id === recoveryFirstRow.id)?.cells[recoverableProperty.id], 0);
  assert.equal(recoveredData.rows.find(({ id }) => id === recoverySecondRow.id)?.cells[recoverableProperty.id], 135);
  assert.equal(recoveredData.rows.find(({ id }) => id === recoveryFirstRow.id)?.cells[preservedProperty.id],
    '속성이 삭제된 동안 저장한 수정');
  const recoveredNewRow = recoveredData.rows.find(({ id }) => id === addedAfterArchive.id);
  assert.ok(recoveredNewRow);
  assert.equal(recoverableProperty.id in recoveredNewRow.cells, false);
  await recoveryPropertyDialog.waitFor();
  assert.equal(await recoveryPropertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).inputValue(), recoverableProperty.name);
  await recoveryPropertyDialog.locator('footer').getByRole('button', { name: t('dbx.property.cancel'), exact: true }).click();
  await recoveryPropertyDialog.waitFor({ state: 'hidden' });
  await closeRecoverySettings();
  await recoveryCell(recoveryFirstRow.id).getByText('0', { exact: true }).waitFor();
  await recoveryCell(recoverySecondRow.id).getByText('135', { exact: true }).waitFor();
  assert.deepEqual(await deletedProperties(), []);

  await removeRecoveryProperty();
  const [secondArchive] = await deletedProperties();
  assert.ok(secondArchive && secondArchive.id === recoverableProperty.id);
  assert.notEqual(secondArchive.deletionId, firstArchive.deletionId);
  await openRecoveryArchive();
  const purgePromptName = '이 속성을 삭제하시겠습니까?';
  const purgePrompt = recoveryPage.getByRole('dialog', { name: purgePromptName, exact: true })
    .or(recoveryPage.getByRole('alertdialog', { name: purgePromptName, exact: true }));
  const startPurge = () => archivedRecoveryRow.locator('[data-purge-deleted-property]').click();
  await startPurge();
  await purgePrompt.waitFor();
  await screenshot('deleted-property-permanent-confirmation', recoveryPage);
  await purgePrompt.getByRole('button', { name: '취소', exact: true }).click();
  await purgePrompt.waitFor({ state: 'hidden' });
  assert.deepEqual(await deletedProperties(), [secondArchive]);
  await startPurge();
  const [purgedProperty] = await Promise.all([
    recoveryPage.waitForResponse((entry) => entry.request().method() === 'DELETE' &&
      entry.url() === `${origin}${recoveryRecord(secondArchive.deletionId)}`),
    purgePrompt.getByRole('button', { name: '영구 삭제', exact: true }).click(),
  ]);
  assert.equal(purgedProperty.ok(), true, await purgedProperty.text());
  assert.deepEqual(await purgedProperty.json(), { success: true });
  await purgePrompt.waitFor({ state: 'hidden' });
  await archivedRecoveryRow.waitFor({ state: 'hidden' });
  assert.equal((await owner.request.post(`${origin}${recoveryRecord(secondArchive.deletionId)}/restore`, {
    headers: recoveryHeaders,
  })).status(), 404);
  await recoveryPage.reload();
  await recoveryPage.locator('.qdb-table').waitFor();
  assert.equal(await recoveryCell(recoveryFirstRow.id).count(), 0);
  await openPropertyManagement();
  assert.equal(await archivedRecoveryRow.count(), 0);
  assert.deepEqual(await deletedProperties(), []);

  stage = 'bulk permanent deletion of archived database properties';
  await mutate({ type: 'property.add', property: recoverableProperty }, recoveryDatabase.id);
  for (const { id } of [recoverableProperty, preservedProperty]) {
    await mutate({ type: 'property.delete', id }, recoveryDatabase.id);
  }
  const bulkArchive = await deletedProperties();
  assert.deepEqual(new Set(bulkArchive.map(({ id }) => id)), new Set([recoverableProperty.id, preservedProperty.id]));
  await recoveryPage.reload();
  await recoveryPage.locator('.qdb-table').waitFor();
  await openRecoveryArchive();
  const bulkAction = recoverySettings.getByRole('button', { name: t('dbx.deletedProperties.purgeAll'), exact: true });
  const bulkPrompt = recoveryPage.getByRole('dialog', { name: t('dbx.deletedProperties.purgeAllTitle'), exact: true });
  await bulkAction.click();
  await bulkPrompt.waitFor();
  const [bulkPurge] = await Promise.all([
    recoveryPage.waitForResponse((entry) => entry.request().method() === 'DELETE' &&
      entry.url() === `${origin}${recoveryArchive}`),
    bulkPrompt.getByRole('button', { name: t('dbx.deletedProperties.confirmPurge'), exact: true }).click(),
  ]);
  assert.equal(bulkPurge.ok(), true, await bulkPurge.text());
  assert.deepEqual(await bulkPurge.json(), { success: true });
  const { deletionIds } = bulkPurge.request().postDataJSON() as { deletionIds: string[] };
  assert.deepEqual(deletionIds.toSorted(), bulkArchive.map(({ deletionId }) => deletionId).toSorted());
  await bulkPrompt.waitFor({ state: 'hidden' });
  await recoveryToggle.waitFor({ state: 'hidden' });
  assert.deepEqual(await deletedProperties(), []);
  await recoveryPage.close();
  console.log('Verified: deleted properties recover original IDs and values, preserve later edits, and require confirmation for single and bulk permanent deletion with current access');

  stage = 'database property duplication from table and row';
  const duplicationDatabase = await create('속성 복제 검증');
  const duplicationEndpoint = `/api/database/${duplicationDatabase.id}`;
  const duplicationPage = await newCommentBrowserPage(owner);
  const duplicationUrl = `${origin}/${duplicationDatabase.id}`;
  const duplicateSourceProperty: DbProperty = {
    id: 'duplication-source', name: '작업 상태', type: 'select',
    options: [{ id: 'scheduled', name: '예정됨', color: 'blue' }, { id: 'started', name: '시작됨', color: 'green' }],
  };
  const duplicateRelationProperty: DbProperty = {
    id: 'duplication-relation', name: '연결 대상', type: 'relation', relation: { databaseId: target.id },
  };
  for (const property of [duplicateSourceProperty, duplicateRelationProperty]) {
    await mutate({ type: 'property.add', property }, duplicationDatabase.id);
  }
  const duplicateFixtureRow = row('duplicate-property-row', '속성을 복제할 항목', { [duplicateSourceProperty.id]: 'scheduled' });
  const duplicateFixture = await mutate({ type: 'row.add', row: duplicateFixtureRow }, duplicationDatabase.id);
  const duplicationView = duplicateFixture.views[0];
  await mutate({ type: 'view.column.resize', id: duplicationView.id, propertyId: duplicateSourceProperty.id, width: 237 }, duplicationDatabase.id);
  const duplicationOtherView = {
    ...duplicationView, id: 'other-duplication-table', name: '영향받지 않는 표',
    hiddenProperties: [duplicateSourceProperty.id], widths: { [duplicateSourceProperty.id]: 201 },
  };
  await mutate({ type: 'view.add', view: duplicationOtherView }, duplicationDatabase.id);
  const duplicateSectionId = 'duplicated-property-section';
  await mutate({
    type: 'database.rowProperty.section', operation: { type: 'add', id: duplicateSectionId, name: '작업 속성' },
  }, duplicationDatabase.id);

  await duplicationPage.goto(`${duplicationUrl}?view=${encodeURIComponent(duplicationView.id)}`);
  const duplicationTable = duplicationPage.locator('.qdb-table');
  const duplicateColumnEdit = (name: string) => duplicationTable.getByRole('button', {
    name: t('dbx.editProperty', { name }), exact: true,
  });
  const duplicationEditor = duplicationPage.locator('dialog.qdb-property-dialog');
  const duplicationAction = duplicationEditor.getByRole('button', { name: t('dbx.property.duplicate'), exact: true });
  const closeDuplicationEditor = () => duplicationEditor.locator('footer').getByRole('button', {
    name: t('dbx.property.cancel'), exact: true,
  }).click();
  await openColumnPropertyEditor(duplicationPage, duplicateRelationProperty.name);
  await duplicationEditor.waitFor();
  assert.equal(await duplicationAction.count(), 0);
  await closeDuplicationEditor();

  const duplicateTitleProperty = duplicateFixture.schema.properties.find(({ type }) => type === 'title');
  assert.ok(duplicateTitleProperty);
  const duplicateViewSettings = duplicationPage.locator('dialog.qdb-settings');
  await duplicationPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await duplicateViewSettings.getByRole('button', { name: t('dbx.editProperties'), exact: true }).click();
  await duplicateViewSettings.getByRole('list', { name: t('dbx.editProperties') }).getByRole('button')
    .filter({ hasText: duplicateTitleProperty.name }).click();
  await duplicationEditor.waitFor();
  assert.equal(await duplicationAction.count(), 0);
  await closeDuplicationEditor();
  await duplicateViewSettings.locator('header').getByRole('button', { name: t('dbx.close'), exact: true }).click();

  await openColumnPropertyEditor(duplicationPage, duplicateSourceProperty.name);
  await duplicationAction.waitFor();
  await screenshot('property-duplicate-editor', duplicationPage);
  const tableDuplicate = await groupAction('property.duplicate', () => duplicationAction.click(), duplicationPage, duplicationEndpoint);
  assert.ok(tableDuplicate.action.type === 'property.duplicate');
  const tableDuplicateId = tableDuplicate.action.newId;
  assert.deepEqual(tableDuplicate.action, {
    type: 'property.duplicate', id: duplicateSourceProperty.id, newId: tableDuplicateId, viewId: duplicationView.id,
  });
  assert.notEqual(tableDuplicateId, duplicateSourceProperty.id);
  const tableDuplicateName = `${duplicateSourceProperty.name} (1)`;
  const tableCopiedProperty = tableDuplicate.data.schema.properties.find(({ id }) => id === tableDuplicateId);
  assert.deepEqual(tableCopiedProperty, { ...duplicateSourceProperty, id: tableDuplicateId, name: tableDuplicateName });
  assert.deepEqual(tableDuplicate.data.rows[0]?.cells, duplicateFixtureRow.cells);
  const copiedView = tableDuplicate.data.views.find(({ id }) => id === duplicationView.id);
  const unaffectedView = tableDuplicate.data.views.find(({ id }) => id === duplicationOtherView.id);
  assert.ok(copiedView && unaffectedView);
  assert.equal(copiedView.propertyOrder[copiedView.propertyOrder.indexOf(duplicateSourceProperty.id) + 1], tableDuplicateId);
  assert.equal(copiedView.widths[tableDuplicateId], 237);
  assert.equal(copiedView.hiddenProperties.includes(tableDuplicateId), false);
  assert.deepEqual(unaffectedView.hiddenProperties, duplicationOtherView.hiddenProperties);
  assert.deepEqual(unaffectedView.widths, duplicationOtherView.widths);
  await duplicationEditor.waitFor({ state: 'hidden' });
  await duplicateColumnEdit(tableDuplicateName).waitFor();
  const nextColumnLabel = await duplicateColumnEdit(duplicateSourceProperty.name).evaluate((button) =>
    button.closest('th')?.nextElementSibling?.querySelector('button')?.getAttribute('aria-label'));
  assert.equal(nextColumnLabel, t('dbx.editProperty', { name: tableDuplicateName }));
  const duplicateWidth = duplicationTable.getByRole('separator', { name: t('dbx.columnWidth', { name: tableDuplicateName }) });
  assert.equal(await duplicateWidth.getAttribute('aria-valuenow'), '237');

  const duplicateTableRow = duplicationTable.locator(`tr[data-row-id="${duplicateFixtureRow.id}"]`);
  await duplicateTableRow.locator('.qdb-open-row').click();
  const duplicateRowSection = duplicationPage.locator(`[data-row-property-section="${duplicateSectionId}"]`);
  const duplicateRowProperty = (id: string) => duplicateRowSection.locator(`.qdb-row-property[data-property-id="${id}"]`);
  const rowDuplicateTrigger = duplicateRowProperty(tableDuplicateId).getByRole('button', {
    name: t('dbx.row.propertyActions', { name: tableDuplicateName }), exact: true,
  });
  await duplicateRowProperty(duplicateRelationProperty.id).waitFor();
  assert.equal(await duplicateRowProperty(duplicateRelationProperty.id).locator('button.qdb-row-property-name').count(), 0);
  await rowDuplicateTrigger.click();
  const rowDuplicateMenu = duplicationPage.locator('.qdb-row-property-menu:popover-open');
  const rowDuplicateAction = rowDuplicateMenu.getByRole('button', { name: t('dbx.property.duplicate'), exact: true });
  await rowDuplicateAction.waitFor();
  await duplicationPage.keyboard.press('Escape');
  await rowDuplicateMenu.waitFor({ state: 'hidden' });
  await duplicationPage.locator('.qdb-row-detail').waitFor();
  await rowDuplicateTrigger.click();
  await rowDuplicateAction.waitFor();
  await duplicationPage.waitForFunction((propertyId) => {
    const property = document.querySelector(`.qdb-row-property[data-property-id="${CSS.escape(propertyId)}"]`);
    const trigger = property?.querySelector('button.qdb-row-property-name');
    const menu = property?.querySelector('.qdb-row-property-menu:popover-open');
    if (!trigger || !menu) return false;
    const anchor = trigger.getBoundingClientRect();
    const popup = menu.getBoundingClientRect();
    const overlapsHorizontally = popup.right >= anchor.left && popup.left <= anchor.right;
    const verticalGap = Math.min(Math.abs(popup.top - anchor.bottom), Math.abs(anchor.top - popup.bottom));
    return overlapsHorizontally && verticalGap <= 12;
  }, tableDuplicateId);
  await screenshot('property-duplicate-row-menu', duplicationPage);
  const rowDuplicate = await groupAction('property.duplicate', () => rowDuplicateAction.click(), duplicationPage, duplicationEndpoint);
  assert.ok(rowDuplicate.action.type === 'property.duplicate');
  const rowDuplicateId = rowDuplicate.action.newId;
  assert.deepEqual(rowDuplicate.action, { type: 'property.duplicate', id: tableDuplicateId, newId: rowDuplicateId });
  assert.notEqual(rowDuplicateId, tableDuplicateId);
  const rowDuplicateName = `${duplicateSourceProperty.name} (2)`;
  assert.deepEqual(rowDuplicate.data.schema.properties.find(({ id }) => id === rowDuplicateId), {
    ...duplicateSourceProperty, id: rowDuplicateId, name: rowDuplicateName,
  });
  assert.deepEqual(rowDuplicate.data.rows[0]?.cells, duplicateFixtureRow.cells);
  const copiedSection = rowDuplicate.data.rowPropertySections?.find(({ id }) => id === duplicateSectionId);
  assert.deepEqual(copiedSection?.propertyIds, [duplicateSourceProperty.id, tableDuplicateId, rowDuplicateId, duplicateRelationProperty.id]);
  await rowDuplicateMenu.waitFor({ state: 'hidden' });
  assert.equal(await rowDuplicateTrigger.evaluate((button) => document.activeElement === button), true);
  await duplicateRowProperty(rowDuplicateId).waitFor();
  await duplicationPage.reload();
  await duplicateRowProperty(rowDuplicateId).getByRole('button', {
    name: t('dbx.row.propertyActions', { name: rowDuplicateName }), exact: true,
  }).waitFor();
  await duplicateTableRow.locator(`td[data-property-id="${duplicateSourceProperty.id}"]`).getByText('예정됨', { exact: true }).waitFor();
  for (const id of [tableDuplicateId, rowDuplicateId]) {
    const cell = duplicateTableRow.locator(`td[data-property-id="${id}"]`);
    await cell.waitFor();
    assert.equal(await cell.getByText('예정됨', { exact: true }).count(), 0);
  }
  await duplicationPage.close();
  console.log('Verified: duplicating table and item properties preserves configuration, placement and original values without copying row values');

  stage = 'conditional color settings, priority and persisted table cells';
  const colorTitle = '조건부 색상 검증';
  const colorDatabase = await create(colorTitle);
  const colorEndpoint = `/api/database/${colorDatabase.id}`;
  const colorProperties: DbProperty[] = [
    { id: 'color-flag', name: '색상 제외', type: 'checkbox' },
    { id: 'color-tags', name: '색상 태그', type: 'multi_select', options: [
      { id: 'color-red', name: '빨간 태그', color: 'red' },
      { id: 'color-green', name: '초록 태그', color: 'green' },
    ] },
    { id: 'color-score', name: '색상 점수', type: 'number' },
    { id: 'color-date', name: '색상 날짜', type: 'date' },
  ];
  for (const property of colorProperties) await mutate({ type: 'property.add', property }, colorDatabase.id);
  const colorRows = [
    row('color-high', '점수가 높은 항목', {
      'color-flag': false, 'color-tags': ['color-green', 'color-red'], 'color-score': 15, 'color-date': `${today}T09:00:00+09:00`,
    }),
    row('color-dated', '날짜 조건에 맞는 항목', {
      'color-tags': ['color-red'], 'color-score': 2, 'color-date': `${today}T11:00:00+09:00`,
    }),
    row('color-neutral', '색상 없는 항목', { 'color-score': 0 }),
    row('color-blocked', '색상에서 제외할 항목', { 'color-flag': true, 'color-score': 20 }),
  ];
  for (const entry of colorRows) await mutate({ type: 'row.add', row: entry }, colorDatabase.id);
  const colorData = () => request<DbData>(owner, colorEndpoint);
  const baseColorView = (await colorData()).views[0];
  await mutate({ type: 'view.update', id: baseColorView.id, patch: {
    frozenThrough: 'title', dateProperty: 'color-date',
  } }, colorDatabase.id);
  const colorPage = await newCommentBrowserPage(owner);
  const colorUrl = `${origin}/${colorDatabase.id}`;
  await colorPage.goto(colorUrl);
  const colorSettings = colorPage.locator('dialog.qdb-settings');
  const openColorSettings = async () => {
    await colorPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await colorSettings.getByRole('button', { name: t('dbx.color.settings'), exact: true }).click();
  };
  const closeColorSettings = async () => {
    await colorSettings.locator('header').getByRole('button', { name: t('dbx.close'), exact: true }).click();
    await colorSettings.waitFor({ state: 'hidden' });
  };
  const colorAction = async (operation: 'add' | 'update' | 'remove' | 'move', change: () => Promise<void>) => {
    const saved = await groupAction('view.conditionalColor', change, colorPage, colorEndpoint);
    assert.ok(saved.action.type === 'view.conditionalColor');
    assert.equal(saved.action.id, baseColorView.id);
    assert.equal(saved.action.operation.type, operation);
    return saved;
  };
  const colorRuleFields = colorSettings.locator('[data-conditional-color-rule]');
  const addColorRule = async (propertyId: string) => {
    const key = await colorRuleFields.count() ? 'dbx.color.addAnother' : 'dbx.color.add';
    await colorSettings.getByRole('button', { name: t(key), exact: true }).click();
    await colorAction('add', async () => {
      await colorSettings.getByRole('combobox', { name: t('dbx.color.chooseProperty'), exact: true }).selectOption(propertyId);
    });
    return colorRuleFields.last();
  };
  const changeColorRule = async (rule: ReturnType<typeof colorRuleFields.last>, color: string) => {
    const picker = rule.getByRole('combobox', { name: t('dbx.color.pageBackground'), exact: true });
    if (await picker.inputValue() === color) return;
    await colorAction('update', async () => { await picker.selectOption(color); });
  };
  const configureColorCondition = async (rule: ReturnType<typeof colorRuleFields.last>, operator: string, value?: string) => {
    await colorAction('update', async () => {
      await rule.getByRole('combobox', { name: t('dbx.condition'), exact: true }).selectOption(operator);
    });
    if (value !== undefined) {
      const input = rule.getByLabel(t('dbx.filterValue'), { exact: true });
      await input.fill(value);
      await colorAction('update', () => input.press('Enter'));
    }
  };
  const storedColorRules = async () => {
    const rules = (await colorData()).views.find(({ id }) => id === baseColorView.id)?.conditionalColors;
    assert.ok(rules);
    return rules;
  };
  const colorCell = (rowId: string, propertyId: string, current = colorPage) => current.locator(
    `.qdb-table tr[data-row-id="${rowId}"] td[data-property-id="${propertyId}"]`,
  );
  const assertColor = async (cell: ReturnType<typeof colorCell>, color?: string, scope?: string) => {
    await cell.waitFor();
    assert.equal(await cell.getAttribute('data-conditional-color'), color ?? null);
    if (scope) assert.equal(await cell.getAttribute('data-conditional-color-scope'), scope);
  };

  await openColorSettings();
  const defaultColorRule = await addColorRule('color-flag');
  await changeColorRule(defaultColorRule, 'default');
  const tagColorRule = await addColorRule('color-tags');
  await colorAction('update', async () => {
    await tagColorRule.getByRole('combobox', { name: t('dbx.color.applyTo'), exact: true }).selectOption('property');
  });
  await changeColorRule(tagColorRule, 'property');
  const scoreColorRule = await addColorRule('color-score');
  await configureColorCondition(scoreColorRule, 'gte', '10');
  await changeColorRule(scoreColorRule, 'blue');
  const dateColorRule = await addColorRule('color-date');
  await configureColorCondition(dateColorRule, 'equals', today);
  await changeColorRule(dateColorRule, 'orange');
  const unusedColorRule = await addColorRule('title');
  await colorAction('remove', () => unusedColorRule.getByRole('button', { name: t('dbx.color.remove'), exact: true }).click());
  await screenshot('conditional-color-settings', colorPage);
  const initialColors = await storedColorRules();
  await closeColorSettings();
  assert.deepEqual(initialColors.map(({ condition, color, applyTo }) => ({
    field: condition.propertyId, operator: condition.operator, color, applyTo,
  })), [
    { field: 'color-flag', operator: 'equals', color: 'default', applyTo: 'row' },
    { field: 'color-tags', operator: 'is_not_empty', color: 'property', applyTo: 'property' },
    { field: 'color-score', operator: 'gte', color: 'blue', applyTo: 'row' },
    { field: 'color-date', operator: 'equals', color: 'orange', applyTo: 'row' },
  ]);
  await assertColor(colorCell('color-high', 'color-tags'), 'green', 'property');
  await assertColor(colorCell('color-high', 'title'), 'blue', 'row');
  await assertColor(colorCell('color-dated', 'color-tags'), 'red', 'property');
  await assertColor(colorCell('color-dated', 'title'), 'orange', 'row');
  await assertColor(colorCell('color-neutral', 'title'));
  await assertColor(colorCell('color-blocked', 'title'), 'blue', 'row');
  assert.equal(await colorCell('color-high', 'title').evaluate((cell) => cell.classList.contains('qdb-frozen-column')), true);
  const background = (cell: ReturnType<typeof colorCell>) => cell.evaluate((element) => getComputedStyle(element).backgroundColor);
  assert.notEqual(await background(colorCell('color-high', 'title')), await background(colorCell('color-neutral', 'title')));
  await screenshot('conditional-color-table', colorPage);
  await mutate({ type: 'property.option.color', id: 'color-tags', optionId: 'color-green', color: 'default' }, colorDatabase.id);
  await colorPage.reload();
  await colorCell('color-high', 'color-tags').locator('.qdb-color-default').waitFor();
  await assertColor(colorCell('color-high', 'color-tags'));
  await assertColor(colorCell('color-high', 'title'), 'blue', 'row');
  await mutate({ type: 'property.option.color', id: 'color-tags', optionId: 'color-green', color: 'green' }, colorDatabase.id);
  await colorPage.reload();
  await assertColor(colorCell('color-high', 'color-tags'), 'green', 'property');

  await openColorSettings();
  await configureColorCondition(colorRuleFields.nth(0), 'is_checked');
  const scoreRuleGrip = colorRuleFields.nth(2).locator('.qdb-conditional-color-grip[draggable="true"]');
  await colorAction('move', () => scoreRuleGrip.dragTo(colorRuleFields.nth(1)));
  await closeColorSettings();
  const reorderedColors = await storedColorRules();
  assert.deepEqual(reorderedColors.map(({ condition }) => condition.id), [0, 2, 1, 3].map((index) => initialColors[index].condition.id));
  await colorPage.reload();
  await assertColor(colorCell('color-high', 'color-tags'), 'blue', 'row');
  await assertColor(colorCell('color-dated', 'color-tags'), 'red', 'property');
  await assertColor(colorCell('color-blocked', 'title'));
  const neutralScore = colorCell('color-neutral', 'color-score');
  const neutralTitle = colorCell('color-neutral', 'title');
  for (const score of [12, 0]) {
    await neutralScore.focus();
    await neutralScore.press('F2');
    const input = neutralScore.getByRole('textbox', { name: '색상 점수', exact: true });
    await input.fill(String(score));
    const updated = await groupAction('row.update', () => input.press('Enter'), colorPage, colorEndpoint);
    assert.deepEqual(trackedRowUpdate(updated.action), { type: 'row.update', id: 'color-neutral', cells: { 'color-score': score } });
    await neutralTitle.and(colorPage.locator(score ? '[data-conditional-color="blue"]' : ':not([data-conditional-color])')).waitFor();
  }
  const lightTint = await background(colorCell('color-high', 'title'));
  await colorPage.evaluate(() => localStorage.setItem('theme', 'dark'));
  await colorPage.setViewportSize({ width: 390, height: 844 });
  await colorPage.reload();
  await colorPage.locator('.qdb-page[data-theme="dark"]').waitFor();
  await assertColor(colorCell('color-high', 'title'), 'blue', 'row');
  assert.notEqual(await background(colorCell('color-high', 'title')), lightTint);
  assert.notEqual(await background(colorCell('color-high', 'title')), await background(colorCell('color-neutral', 'title')));
  await screenshot('conditional-color-narrow-dark', colorPage);
  await colorPage.evaluate(() => localStorage.setItem('theme', 'light'));
  await colorPage.setViewportSize({ width: 1440, height: 1000 });

  stage = 'conditional colors for cards, calendar, timeline and read-only linked data';
  const colorLayoutSelectors = {
    board: '.qdb-card[data-row-id="color-high"]',
    gallery: '.qdb-card[data-row-id="color-high"]',
    list: '.qdb-list-row[data-row-id="color-high"]',
    calendar: '.qdb-calendar :is(.qdb-calendar-card, .qdb-calendar-row)[data-row-id="color-high"]',
    timeline: '.qdb-timeline-row[data-row-id="color-high"] .qdb-timeline-bar',
  };
  for (const layout of ['board', 'gallery', 'list', 'calendar', 'timeline'] as const) {
    const view = {
      ...baseColorView, id: `conditional-color-${layout}`, name: `색상 ${layout}`, type: layout,
      dateProperty: 'color-date', conditionalColors: [reorderedColors[1]],
      ...(layout === 'timeline' && { timelineTableVisible: true }),
    };
    assert.deepEqual((await mutate({ type: 'view.add', view }, colorDatabase.id)).views.find(({ id }) => id === view.id)?.conditionalColors,
      view.conditionalColors);
    await colorPage.goto(`${colorUrl}?view=${encodeURIComponent(view.id)}`);
    const colored = colorPage.locator(colorLayoutSelectors[layout]).first();
    await assertColor(colored, 'blue');
    assert.notEqual(await background(colored), 'rgba(0, 0, 0, 0)');
    if (layout === 'timeline') {
      await assertColor(colorPage.locator('.qdb-timeline-table-row[data-row-id="color-high"] [data-property-id="title"]').first(), 'blue');
      await screenshot('conditional-color-timeline', colorPage);
    }
  }
  const colorHost = await request<Page>(owner, '/api/pages', 'POST', { title: '색상 연결 문서', type: 'doc', scope: 'personal' });
  const colorLinkedViewId = crypto.randomUUID();
  await request(owner, `${colorEndpoint}/linked`, 'POST', {
    id: colorLinkedViewId, pageId: colorHost.id,
    view: { ...baseColorView, id: colorLinkedViewId, conditionalColors: reorderedColors },
  });
  await colorPage.goto(`${origin}/${colorHost.id}`);
  const linkedColorTitle = colorPage.locator('.quilt-linked-database .qdb-table tr[data-row-id="color-high"] td[data-property-id="title"]');
  await assertColor(linkedColorTitle, 'blue', 'row');
  const colorPublication = await request<{ publication: { slug: string } }>(owner, `/api/hosting/pages/${colorDatabase.id}/publication`, 'PUT', {
    title: colorTitle, content: JSON.stringify(await colorData()),
  });
  const colorReader = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
  const publishedColorPage = await newCommentBrowserPage(colorReader);
  await publishedColorPage.goto(`${origin}/s/${colorPublication.publication.slug}`);
  await assertColor(colorCell('color-high', 'title', publishedColorPage), 'blue', 'row');
  await assertColor(colorCell('color-dated', 'color-tags', publishedColorPage), 'red', 'property');
  assert.equal(await colorCell('color-high', 'title', publishedColorPage).getAttribute('aria-readonly'), 'true');
  await colorReader.close();
  await colorPage.close();
  console.log('Verified: ordered conditional colors persist, respond to cell edits, and render in six supported layouts, dark narrow tables, linked documents, and publications');

  stage = 'relative date filters use inclusive Seoul calendar bounds';
  const relativeDateTitle = '상대 날짜 검증';
  const relativeDateSource = await create(relativeDateTitle);
  const relativeDateEndpoint = `/api/database/${relativeDateSource.id}`;
  const relativeDateUrl = `${origin}/${relativeDateSource.id}`;
  const dateFilterProperty: DbProperty = { id: 'relative-date', name: '기준 날짜', type: 'date' };
  await mutate({ type: 'property.add', property: dateFilterProperty }, relativeDateSource.id);
  const relativeDateRows = [
    ['date-old', '이전 범위보다 오래된 항목', '2026-04-15T23:59:59.999+09:00'],
    ['date-past', '어제 시작 경계', '2026-04-16T00:00:00+09:00'],
    ['date-current', '오늘 종일 항목', '2026-04-17'],
    ['date-late', '오늘 종료 경계', '2026-04-17T23:59:59.999+09:00'],
    ['date-crossing', '자정을 넘는 날짜 범위', '2026-04-17T23:50:00+09:00/2026-04-18T00:10:00+09:00'],
    ['date-next', '내일 종료 경계', '2026-04-18T23:59:59.999+09:00'],
    ['date-future', '다음 범위 이후 항목', '2026-04-19T00:00:00+09:00'],
    ['date-empty', '날짜 없는 항목', null],
  ] as const;
  for (const [id, name, date] of relativeDateRows) {
    await mutate({ type: 'row.add', row: row(id, name, date ? { [dateFilterProperty.id]: date } : {}) }, relativeDateSource.id);
  }
  const getRelativeDates = () => request<DbData>(owner, relativeDateEndpoint);
  const relativeFilterView = (await getRelativeDates()).views[0];
  const relativeColorView = { ...relativeFilterView, id: 'relative-date-color-view', name: '상대 날짜 색상' };
  await mutate({ type: 'view.add', view: relativeColorView }, relativeDateSource.id);

  const relativeContext = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 1000 } });
  await relativeContext.addCookies(await owner.cookies(origin));
  await relativeContext.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  const relativeFilterPage = await newCommentBrowserPage(relativeContext);
  const seoulMidnight = Date.parse('2026-04-17T15:00:00Z');
  await relativeFilterPage.clock.install({ time: seoulMidnight - 5000 });
  await relativeFilterPage.clock.pauseAt(seoulMidnight - 500);
  await relativeFilterPage.goto(`${relativeDateUrl}?view=${encodeURIComponent(relativeFilterView.id)}`);
  const relativeFilterSettings = relativeFilterPage.locator('dialog.qdb-settings');
  const openRelativeDateSettings = async (current: BrowserPage, tab: 'filters' | 'color.settings') => {
    await current.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    const dialog = current.locator('dialog.qdb-settings');
    await dialog.getByRole('button', { name: t(`dbx.${tab}`), exact: true }).click();
    return dialog;
  };
  const relativeFilterRule = relativeFilterSettings.locator('.qdb-filter-rule');
  const dateSettingsIn = (rule: ReturnType<BrowserPage['locator']>) => rule.locator('[data-database-date-filter]');
  const dateOption = (rule: ReturnType<BrowserPage['locator']>, option: string) => dateSettingsIn(rule).getByRole('combobox', {
    name: t(`dbx.dateFilter.${option}`), exact: true,
  });
  const dateFilterOperator = relativeFilterRule.getByRole('combobox', { name: t('dbx.condition'), exact: true });
  const selectRelativeDays = async (direction: 'past' | 'this' | 'next', endpoint: 'start' | 'end' = 'start') => {
    await dateFilterOperator.selectOption('is_relative');
    await dateOption(relativeFilterRule, 'direction').selectOption(direction);
    await dateOption(relativeFilterRule, 'unit').selectOption('day');
    if (direction !== 'this') {
      const count = dateSettingsIn(relativeFilterRule).getByRole('spinbutton', { name: t('dbx.dateFilter.count'), exact: true });
      await count.fill('1');
    }
    await dateOption(relativeFilterRule, 'endpoint').selectOption(endpoint);
  };
  const saveRelativeFilter = async () => {
    const changed = await groupAction('view.update', () => relativeFilterSettings.getByRole('button', {
      name: t('dbx.save'), exact: true,
    }).click(), relativeFilterPage, relativeDateEndpoint);
    await relativeFilterSettings.waitFor({ state: 'hidden' });
    const filter = changed.data.views.find(({ id }) => id === relativeFilterView.id)?.filters[0];
    assert.ok(filter && !('filters' in filter));
    return filter;
  };
  const assertRelativeRows = async (current: BrowserPage, expected: readonly string[], selector = '.qdb-table') => {
    await current.locator(selector).waitFor();
    const rendered = current.locator(`${selector} tbody tr[data-row-id]`);
    if (expected.length) await rendered.first().waitFor();
    assert.deepEqual(await rendered.evaluateAll((rows) => rows.map((entry) => entry.getAttribute('data-row-id'))), expected);
  };
  const relativePastIds = ['date-past', 'date-current', 'date-late', 'date-crossing'];
  await openRelativeDateSettings(relativeFilterPage, 'filters');
  await relativeFilterSettings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await relativeFilterRule.getByRole('combobox', { name: t('dbx.filterProperty'), exact: true }).selectOption(dateFilterProperty.id);
  await selectRelativeDays('past');
  assert.deepEqual((await saveRelativeFilter()).relativeDate, { kind: 'window', unit: 'day', direction: 'past', count: 1 });
  await assertRelativeRows(relativeFilterPage, relativePastIds);
  await relativeFilterPage.reload();
  await assertRelativeRows(relativeFilterPage, relativePastIds);

  await openRelativeDateSettings(relativeFilterPage, 'filters');
  assert.equal(await dateOption(relativeFilterRule, 'direction').inputValue(), 'past');
  await selectRelativeDays('next');
  await screenshot('relative-date-filter', relativeFilterPage);
  assert.deepEqual((await saveRelativeFilter()).relativeDate, { kind: 'window', unit: 'day', direction: 'future', count: 1 });
  await assertRelativeRows(relativeFilterPage, ['date-current', 'date-late', 'date-crossing', 'date-next']);

  await openRelativeDateSettings(relativeFilterPage, 'filters');
  await dateFilterOperator.selectOption('is_between');
  const absoluteDates = { start: '2026-04-16', end: '2026-04-17' };
  await dateSettingsIn(relativeFilterRule).getByLabel(t('dbx.dateFilter.start'), { exact: true }).fill(absoluteDates.start);
  await dateSettingsIn(relativeFilterRule).getByLabel(t('dbx.dateFilter.end'), { exact: true }).fill(absoluteDates.end);
  assert.deepEqual((await saveRelativeFilter()).dateRange, absoluteDates);
  await assertRelativeRows(relativeFilterPage, relativePastIds);

  await openRelativeDateSettings(relativeFilterPage, 'filters');
  await selectRelativeDays('this', 'end');
  const endDateFilter = await saveRelativeFilter();
  assert.deepEqual(endDateFilter.relativeDate, { kind: 'current', unit: 'day' });
  assert.equal(endDateFilter.dateEndpoint, 'end');
  await assertRelativeRows(relativeFilterPage, ['date-current', 'date-late']);
  await openRelativeDateSettings(relativeFilterPage, 'filters');
  await selectRelativeDays('this');
  const startDateFilter = await saveRelativeFilter();
  assert.notEqual(startDateFilter.dateEndpoint, 'end');
  await assertRelativeRows(relativeFilterPage, ['date-current', 'date-late', 'date-crossing']);

  stage = 'relative date colors and filters advance at midnight without navigation';
  const relativeColorPage = await newCommentBrowserPage(relativeContext);
  await relativeColorPage.goto(`${relativeDateUrl}?view=${encodeURIComponent(relativeColorView.id)}`);
  const relativeColorSettings = await openRelativeDateSettings(relativeColorPage, 'color.settings');
  const relativeColorRule = relativeColorSettings.locator('[data-conditional-color-rule]');
  const saveRelativeColor = (change: () => Promise<void>) => groupAction('view.conditionalColor', change, relativeColorPage, relativeDateEndpoint);
  await relativeColorSettings.getByRole('button', { name: t('dbx.color.add'), exact: true }).click();
  await saveRelativeColor(async () => {
    await relativeColorSettings.getByRole('combobox', { name: t('dbx.color.chooseProperty'), exact: true }).selectOption(dateFilterProperty.id);
  });
  await saveRelativeColor(async () => {
    await relativeColorRule.getByRole('combobox', { name: t('dbx.condition'), exact: true }).selectOption('equals');
  });
  const relativeColorPoint = dateOption(relativeColorRule, 'point');
  if (await relativeColorPoint.inputValue() !== 'today') {
    await saveRelativeColor(async () => { await relativeColorPoint.selectOption('today'); });
  }
  const savedRelativeColor = await saveRelativeColor(async () => { await dateOption(relativeColorRule, 'endpoint').selectOption('end'); });
  const relativeColor = savedRelativeColor.data.views.find(({ id }) => id === relativeColorView.id)?.conditionalColors?.[0];
  assert.ok(relativeColor);
  assert.deepEqual(relativeColor.condition.relativeDate, { kind: 'point', unit: 'day', offset: 0 });
  assert.equal(relativeColor.condition.dateEndpoint, 'end');
  await screenshot('relative-date-conditional-color', relativeColorPage);
  await relativeColorSettings.locator('header').getByRole('button', { name: t('dbx.close'), exact: true }).click();
  const dateTintCells = (current: BrowserPage) => current.locator('.qdb-table td[data-property-id="title"][data-conditional-color]');
  const tintedDates = (current: BrowserPage) => dateTintCells(current).evaluateAll((cells) => cells.map((cell) => cell.closest('[data-row-id]')?.getAttribute('data-row-id')));
  assert.deepEqual(await tintedDates(relativeColorPage), ['date-current', 'date-late']);
  let relativeNavigations = 0;
  for (const current of [relativeFilterPage, relativeColorPage]) {
    current.on('framenavigated', (frame) => { if (frame === current.mainFrame()) relativeNavigations++; });
  }
  await relativeColorPage.clock.runFor(2500);
  await relativeFilterPage.locator('.qdb-table tr[data-row-id="date-next"]').waitFor();
  await relativeColorPage.locator('.qdb-table tr[data-row-id="date-crossing"] td[data-property-id="title"][data-conditional-color]').waitFor();
  assert.equal(relativeNavigations, 0);
  await assertRelativeRows(relativeFilterPage, ['date-next']);
  assert.deepEqual(await tintedDates(relativeColorPage), ['date-crossing', 'date-next']);
  await screenshot('relative-date-midnight', relativeColorPage);

  stage = 'relative date rules stay live in linked views and freeze when published';
  const relativeHost = await request<Page>(owner, '/api/pages', 'POST', { title: '상대 날짜 연결 문서', type: 'doc', scope: 'personal' });
  const relativeLinkedId = crypto.randomUUID();
  const persistedRelativeDates = await getRelativeDates();
  const activeRelativeView = persistedRelativeDates.views.find(({ id }) => id === relativeFilterView.id);
  assert.ok(activeRelativeView);
  await request(owner, `${relativeDateEndpoint}/linked`, 'POST', {
    id: relativeLinkedId, pageId: relativeHost.id, view: { ...activeRelativeView, id: relativeLinkedId },
  });
  await relativeFilterPage.goto(`${origin}/${relativeHost.id}`);
  await assertRelativeRows(relativeFilterPage, ['date-next'], '.quilt-linked-database .qdb-table');
  await request(owner, `/api/pages/${relativeDateSource.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });

  const publicRelativeTitle = '공개 상대 날짜 검증';
  const publicRelativeSource = await create(publicRelativeTitle);
  const publicRelativeEndpoint = `/api/database/${publicRelativeSource.id}`;
  const publicSchema = await mutate({ type: 'property.add', property: dateFilterProperty }, publicRelativeSource.id);
  await mutate({ type: 'view.update', id: publicSchema.views[0].id, patch: { filters: [startDateFilter] } }, publicRelativeSource.id);
  const publicColorView = { ...relativeColorView, conditionalColors: [relativeColor] };
  await mutate({ type: 'view.add', view: publicColorView }, publicRelativeSource.id);
  const seoulDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', dateStyle: 'short' });
  const todayAtUtcMidnight = Date.parse(`${seoulDate.format(new Date())}T00:00:00Z`);
  const calendarDay = 86_400_000;
  for (const offset of [-1, 0, 1]) {
    const date = new Date(todayAtUtcMidnight + calendarDay * offset).toISOString().slice(0, 10);
    await mutate({ type: 'row.add', row: row(`published-date-${date}`, date, {
      [dateFilterProperty.id]: date,
    }) }, publicRelativeSource.id);
  }
  const relativePublicationResponse = await owner.request.put(`${origin}/api/hosting/pages/${publicRelativeSource.id}/publication`, {
    headers: { 'X-Workspace-Id': workspace.id, 'X-Quilt-Time-Zone': 'Asia/Seoul' },
    data: { title: publicRelativeTitle, content: JSON.stringify(await request<DbData>(owner, publicRelativeEndpoint)) },
  });
  assert.equal(relativePublicationResponse.ok(), true, await relativePublicationResponse.text());
  const { publication: relativePublication } = await relativePublicationResponse.json() as { publication: { slug: string } };
  const { content: publicRelativeContent } = await request<{ content: string }>(owner, `/api/public/${relativePublication.slug}`);
  const frozenDate = (JSON.parse(publicRelativeContent) as DbData).dateFilterSnapshot;
  assert.ok(frozenDate && frozenDate.timeZone === 'Asia/Seoul');
  const frozenRowId = `published-date-${seoulDate.format(new Date(frozenDate.now))}`;

  for (const { timeZone, expectedLive } of [
    { timeZone: 'Asia/Seoul', expectedLive: ['date-next'] },
    { timeZone: 'UTC', expectedLive: ['date-current', 'date-late', 'date-crossing'] },
  ]) {
    const viewer = await browser.newContext({ locale: 'ko-KR', timezoneId: timeZone });
    const viewerPage = await newCommentBrowserPage(viewer);
    await viewerPage.clock.setFixedTime(seoulMidnight + 2000);
    await viewerPage.goto(`${origin}/l/${relativeDateSource.id}?view=${encodeURIComponent(relativeFilterView.id)}`);
    await assertRelativeRows(viewerPage, expectedLive);
    await viewerPage.clock.setFixedTime(Date.parse(frozenDate.now) + 7 * calendarDay);
    await viewerPage.goto(`${origin}/s/${relativePublication.slug}`);
    await assertRelativeRows(viewerPage, [frozenRowId]);
    await viewerPage.goto(`${origin}/s/${relativePublication.slug}?view=${encodeURIComponent(publicColorView.id)}`);
    await dateTintCells(viewerPage).first().waitFor();
    assert.deepEqual(await tintedDates(viewerPage), [frozenRowId]);
    await viewer.close();
  }
  await relativeContext.close();
  console.log('Verified: relative date filters and colors use calendar bounds and range endpoints, roll over live at Seoul midnight, and freeze using the publisher clock');

  stage = 'database structure lock and personal override';
  const lockSource = await create('구조 잠금 검증');
  const lockEndpoint = `/api/database/${lockSource.id}`;
  await mutate(
    {
      type: 'property.add',
      property: { id: 'complete', name: '완료 여부', type: 'checkbox' },
    },
    lockSource.id,
  );
  await mutate(
    { type: 'row.add', row: row('lock-row', '기존 항목', { complete: false }) },
    lockSource.id,
  );
  await request(owner, `/api/pages/${lockSource.id}/sharing/people`, 'POST', {
    email: 'member@example.test',
    permission: 'edit',
  });
  const lockPage = await owner.newPage(),
    lockMemberPage = await member.newPage();
  for (const [current, context] of [[lockPage, owner], [lockMemberPage, member]] as const) {
    current.setDefaultTimeout(15000);
    current.on('pageerror', (error) => errors.push(error.message));
    await current.goto(`${origin}/${lockSource.id}`);
    await current.locator('.qdb-table tr[data-row-id="lock-row"]').waitFor();
    assert.equal((await request<DbData>(context, lockEndpoint)).structureLock, undefined);
  }
  const lockSettings = (current: BrowserPage) => current.locator('dialog[data-view-settings-panel]');
  const lockOption = (current: BrowserPage, name: string) =>
    lockSettings(current).getByRole('button', { name: t(name), exact: true });
  const openLockSettings = async (current: BrowserPage) => {
    await current.locator('.qdb-tools [data-database-tool="settings"]').click();
    await lockSettings(current).waitFor();
  };
  const closeLockSettings = async (current: BrowserPage) => {
    await lockOption(current, 'dbx.close').click();
    await lockSettings(current).waitFor({ state: 'hidden' });
  };
  const lockRowCheckbox = (current: BrowserPage) =>
    current
      .locator('.qdb-table tr[data-row-id="lock-row"]')
      .getByRole('checkbox', { name: '완료 여부', exact: true });
  const waitForDatabaseAction = (type: DbMutation['type']) =>
    lockPage.waitForResponse(
      (response) =>
        response.url() === `${origin}${lockEndpoint}/mutate` &&
        response.request().method() === 'POST' &&
        (response.request().postDataJSON() as DbMutation).type === type,
    );
  const verifiedLockAction = async (button: ReturnType<typeof lockOption>) => {
    const saved = waitForDatabaseAction('database.lock');
    await button.click();
    const response = await saved;
    assert.equal(response.ok(), true, await response.text());
    await lockSettings(lockPage).waitFor({ state: 'hidden' });
  };
  const assertStructureLocked = async (current: BrowserPage) => {
    await openLockSettings(current);
    await lockSettings(current).locator('[data-database-lock-status]').waitFor();
    assert.equal(await lockSettings(current).locator('[data-view-settings-section]').count(), 0);
    await closeLockSettings(current);
    for (const name of ['dbx.newView', 'dbx.addProperty'])
      assert.equal(await current.getByRole('button', { name: t(name), exact: true }).count(), 0);
    const propertyTrigger = current.getByRole('button', {
      name: t('dbx.editProperty', { name: '완료 여부' }),
      exact: true,
    });
    assert.equal(await propertyTrigger.and(current.locator('button:enabled')).count(), 0);
  };
  assert.equal(await lockPage.locator('.qdb-tools').getByRole('button', { name: t('dbx.lockDatabase'), exact: true }).count(), 0);
  await openLockSettings(lockPage);
  await verifiedLockAction(lockOption(lockPage, 'dbx.lockDatabase'));
  await Promise.all([lockPage.reload(), lockMemberPage.reload()]);
  await Promise.all([assertStructureLocked(lockPage), assertStructureLocked(lockMemberPage)]);
  const cellSave = waitForDatabaseAction('row.update');
  await lockRowCheckbox(lockPage).check();
  assert.equal((await cellSave).ok(), true);
  const rowSave = waitForDatabaseAction('row.add');
  await lockPage.locator('.qdb-table .qdb-add-row').click();
  assert.equal((await rowSave).ok(), true);
  const lockedData = await request<DbData>(owner, lockEndpoint);
  assert.ok(lockedData.structureLock);
  assert.equal(lockedData.rows.find((entry) => entry.id === 'lock-row')?.cells.complete, true);
  assert.equal(lockedData.rows.length, 2);

  await lockPage.reload();
  await openLockSettings(lockPage);
  await lockOption(lockPage, 'dbx.unlockForMe').waitFor();
  await screenshot('structure-lock', lockPage);
  await verifiedLockAction(lockOption(lockPage, 'dbx.unlockForMe'));
  await lockPage.reload();
  await lockPage.getByRole('button', { name: t('dbx.addProperty'), exact: true }).waitFor();
  await lockMemberPage.reload();
  await assertStructureLocked(lockMemberPage);
  assert.equal(
    (await request<DbData>(member, lockEndpoint)).structureLock?.unlockedFor?.includes('owner') ??
      false,
    false,
  );
  await openLockSettings(lockPage);
  await verifiedLockAction(lockOption(lockPage, 'dbx.relockDatabase'));
  await assertStructureLocked(lockPage);
  await openLockSettings(lockPage);
  await verifiedLockAction(lockOption(lockPage, 'dbx.unlockForEveryone'));
  await Promise.all([lockPage.reload(), lockMemberPage.reload()]);
  for (const current of [lockPage, lockMemberPage]) {
    await current.getByRole('button', { name: t('dbx.newView'), exact: true }).waitFor();
    await current.getByRole('button', { name: t('dbx.addProperty'), exact: true }).waitFor();
    const checkbox = lockRowCheckbox(current);
    await checkbox.waitFor();
    assert.equal(await checkbox.isChecked(), true);
    await openLockSettings(current);
    await lockOption(current, 'dbx.lockDatabase').waitFor();
    await closeLockSettings(current);
  }
  await Promise.all([lockPage.close(), lockMemberPage.close()]);
  console.log('Verified: locked database structure persists while rows remain editable, with personal and global unlock');

  stage = 'sub-items creation, nesting, and layout';
  const subItemsSource = await create('하위 항목 검증');
  const subItemsEndpoint = `/api/database/${subItemsSource.id}`;
  await mutate({ type: 'row.add', row: row('subitem-parent', '상위 작업') }, subItemsSource.id);
  await mutate({ type: 'row.add', row: row('subitem-peer', '이동할 작업') }, subItemsSource.id);
  const subItemsPage = await owner.newPage();
  subItemsPage.setDefaultTimeout(15000);
  subItemsPage.on('pageerror', (error) => errors.push(error.message));
  await subItemsPage.goto(`${origin}/${subItemsSource.id}`);
  const subItemsRow = (id: string) =>
    subItemsPage.locator(`.qdb-table tbody tr[data-row-id="${id}"]`);
  const subItemsToggle = (id: string) => subItemsRow(id).locator('button.qdb-subitem-toggle');
  const subItemsSettings = subItemsPage.locator('dialog.qdb-settings');
  const openSubItemsSettings = async () => {
    await subItemsPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await subItemsSettings
      .getByRole('button', { name: t('dbx.subItems.settings'), exact: true })
      .click();
  };
  const saveSubItemsSettings = async () => {
    await subItemsSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await subItemsSettings.waitFor({ state: 'hidden' });
  };
  const subItemsAction = async (type: DbMutation['type'], change: () => Promise<void>) => {
    const [response] = await Promise.all([
      subItemsPage.waitForResponse(
        (entry) =>
          entry.url() === `${origin}${subItemsEndpoint}/mutate` &&
          entry.request().method() === 'POST' &&
          (entry.request().postDataJSON() as DbMutation).type === type,
      ),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return (await response.json()) as DbData;
  };
  const chooseSubItemsAction = async (id: string, key: string) => {
    await subItemsRow(id).getByRole('button', { name: t('dbx.rowActions'), exact: true }).click();
    await subItemsPage.getByRole('menuitem', { name: t(key), exact: true }).click();
  };
  await subItemsRow('subitem-parent').waitFor();
  await openSubItemsSettings();
  await subItemsSettings.getByLabel(t('dbx.subItems.enable'), { exact: true }).check();
  assert.equal(await subItemsSettings.getByLabel(t('dbx.subItems.filter'), { exact: true }).inputValue(), 'parents');
  await saveSubItemsSettings();
  assert.equal((await request<DbData>(owner, subItemsEndpoint)).subItemsEnabled, true);

  stage = 'adding and editing a sub-item';
  const afterSubItemsAdd = await subItemsAction('row.add', () =>
    chooseSubItemsAction('subitem-parent', 'dbx.subItems.add'),
  );
  const subItemsChild = afterSubItemsAdd.rows.find(
    (entry) => entry.parentRowId === 'subitem-parent',
  );
  assert.ok(subItemsChild, 'Adding a sub-item must persist the parent relationship');
  const subItemsDetail = subItemsPage.locator('.qdb-row-detail');
  await subItemsDetail.locator('h1.qdb-row-title').click();
  const subItemsTitle = subItemsDetail.locator('.qdb-row-title-input');
  await subItemsTitle.fill('새 하위 작업');
  const afterSubItemsTitle = await subItemsAction('row.update', () => subItemsTitle.press('Enter'));
  assert.equal(
    afterSubItemsTitle.rows.find((entry) => entry.id === subItemsChild.id)?.cells.title,
    '새 하위 작업',
  );
  await subItemsDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await subItemsDetail.waitFor({ state: 'hidden' });

  const reparentSubItem = async (id: string, parentId: string) => {
    await chooseSubItemsAction(id, 'dbx.subItems.setParent');
    const picker = subItemsPage.getByRole('dialog', {
      name: t('dbx.subItems.setParent'),
      exact: true,
    });
    await picker.getByLabel(t('dbx.subItems.parent'), { exact: true }).selectOption(parentId);
    const result = await subItemsAction('row.reparent', () =>
      picker.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
    );
    await picker.waitFor({ state: 'hidden' });
    assert.equal(
      result.rows.find((entry) => entry.id === id)?.parentRowId,
      parentId || undefined,
    );
  };
  stage = 'moving and collapsing a nested branch';
  await reparentSubItem('subitem-peer', subItemsChild.id);
  const expandSubItem = async (id: string) => {
    const toggle = subItemsToggle(id);
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  };
  await expandSubItem('subitem-parent');
  await expandSubItem(subItemsChild.id);
  const subItemsPeer = subItemsRow('subitem-peer');
  await subItemsPeer.waitFor();
  assert.equal(await subItemsRow(subItemsChild.id).getAttribute('data-subitem-depth'), '1');
  assert.equal(await subItemsPeer.getAttribute('data-subitem-depth'), '2');
  await screenshot('subitems-nested', subItemsPage);
  await subItemsToggle('subitem-parent').click();
  await subItemsPeer.waitFor({ state: 'hidden' });
  await subItemsRow(subItemsChild.id).waitFor({ state: 'hidden' });

  stage = 'flat sub-items layout and filtering';
  await openSubItemsSettings();
  const subItemsDisplay = subItemsSettings.getByLabel(t('dbx.subItems.display'), { exact: true });
  await subItemsDisplay.selectOption('flat');
  await subItemsSettings.getByLabel(t('dbx.subItems.filter'), { exact: true }).selectOption('all');
  await saveSubItemsSettings();
  await subItemsPage.reload();
  await subItemsPeer.waitFor();
  assert.equal(await subItemsToggle('subitem-parent').count(), 0);
  assert.equal(await subItemsPeer.getAttribute('data-subitem-depth'), null);
  const flattenedSubItems = await request<DbData>(owner, subItemsEndpoint);
  assert.equal(
    flattenedSubItems.views.find((entry) => entry.id === flattenedSubItems.defaultViewId)
      ?.subItemsDisplay,
    'flat',
  );
  assert.equal(
    flattenedSubItems.rows.find((entry) => entry.id === 'subitem-peer')?.parentRowId,
    subItemsChild.id,
  );
  await openSubItemsSettings();
  await subItemsSettings
    .getByLabel(t('dbx.subItems.filter'), { exact: true })
    .selectOption('children');
  await saveSubItemsSettings();
  await subItemsRow('subitem-parent').waitFor({ state: 'hidden' });
  await subItemsPeer.waitFor();
  await reparentSubItem('subitem-peer', '');
  await subItemsPeer.waitFor({ state: 'hidden' });

  stage = 'sub-items on board cards';
  await subItemsPage.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await subItemsSettings.getByRole('button', { name: t('dbx.layout.board'), exact: true }).click();
  await subItemsSettings.getByLabel(t('dbx.viewName'), { exact: true }).fill('하위 항목 보드');
  await subItemsSettings.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await subItemsSettings
    .getByRole('button', { name: t('dbx.subItems.settings'), exact: true })
    .click();
  await subItemsDisplay.selectOption('cards');
  await saveSubItemsSettings();
  const subItemsBoard = subItemsPage.locator('.qdb-board');
  const boardParent = subItemsBoard.locator('.qdb-card').filter({
    has: subItemsPage.getByRole('button', { name: '상위 작업', exact: true }),
  });
  const boardChild = boardParent.locator('.qdb-card-subitems').getByRole('button', {
    name: '새 하위 작업',
    exact: true,
  });
  await boardChild.waitFor();
  const boardChildCard = subItemsBoard.locator('.qdb-card-heading').getByRole('button', {
    name: '새 하위 작업',
    exact: true,
  });
  assert.equal(await boardChildCard.count(), 0);
  await screenshot('subitems-board', subItemsPage);
  await boardChild.click();
  await subItemsDetail.getByRole('heading', { name: '새 하위 작업', exact: true }).waitFor();
  await subItemsDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await subItemsDetail.waitFor({ state: 'hidden' });
  await openSubItemsSettings();
  await subItemsDisplay.selectOption('flat');
  await saveSubItemsSettings();
  await boardChildCard.waitFor();
  assert.equal(await boardChild.count(), 0);
  await subItemsPage.close();
  console.log('Verified: UI adds, nests, collapses, flattens, filters, and moves persisted sub-items');

  stage = 'row document editing and editor overlays';
  const open = alpha().locator('.qdb-open-row');
  await open.click();
  const detail = page.locator('.qdb-row-detail');
  await detail.waitFor();
  await detail.evaluate(async (element) => {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
  assert.equal(
    await detail.evaluate((element) => getComputedStyle(element).transform),
    'none',
    'Opening must release the transform so editor popups keep their viewport coordinates',
  );
  assert.ok(
    Math.abs(
      (await detail.boundingBox())!.x +
        (await detail.boundingBox())!.width -
        (await page.viewportSize())!.width,
    ) < 1,
  );
  const editor = detail.locator('.quilt-editable').first();
  await editor.waitFor();
  await editor.click();
  await page.keyboard.insertText('데이터베이스 행의 실제 본문');
  await page.waitForFunction(
    (saved) => document.querySelector('.qdb-row-body-status')?.textContent === saved,
    t('dbx.row.saved'),
  );
  const materialized = (await get()).rows.find((row) => row.id === 'alpha')!.pageId;
  assert.ok(materialized);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await page.waitForFunction(
    () =>
      !document
        .querySelector('.qdb-row-body')
        ?.textContent?.includes('데이터베이스 행의 실제 본문'),
  );
  await editor.click();
  await page.keyboard.insertText('본문 저장 및 복원 확인');
  await page.keyboard.press('Enter');
  const secondBlock = detail.locator('.quilt-editable').nth(1);
  await secondBlock.waitFor();
  await secondBlock.click();
  await page.keyboard.insertText('/');
  const slash = page.getByRole('dialog', { name: '블록 명령', exact: true });
  await slash.waitFor();
  const above = await slash.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(
      document.elementFromPoint(rect.left + Math.min(30, rect.width / 2), rect.top + 30),
    );
  });
  assert.equal(above, true, 'Slash menu must paint above row detail panel');
  await screenshot('row-slash-light');
  await page.keyboard.press('Escape');
  assert.equal(await detail.isVisible(), true, 'Closing slash menu must keep the row panel open');
  await page.keyboard.press('Backspace');
  await page.waitForFunction(
    (saved) => document.querySelector('.qdb-row-body-status')?.textContent === saved,
    t('dbx.row.saved'),
  );
  await screenshot('row-light');
  const exitMotion = await detail.evaluate(async (element, label) => {
    const button = element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    button.click();
    await Promise.resolve();
    const animation = element.getAnimations()[0];
    if (!animation) return null;
    animation.pause();
    animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
    const snapshot = {
      connected: element.isConnected,
      x: element.getBoundingClientRect().x,
      width: element.getBoundingClientRect().width,
    };
    animation.finish();
    return snapshot;
  }, t('dbx.row.close'));
  assert.ok(exitMotion, 'Closing must animate before unmounting');
  assert.equal(exitMotion.connected, true);
  assert.ok(
    exitMotion.x > page.viewportSize()!.width - exitMotion.width &&
      exitMotion.x < page.viewportSize()!.width,
    'The closing panel must move right through the viewport',
  );
  await detail.waitFor({ state: 'hidden' });
  assert.equal(await open.evaluate((element) => document.activeElement === element), true);
  await page.reload();
  await alpha().locator('.qdb-open-row').click();
  await editor.waitFor();
  await detail.getByText('본문 저장 및 복원 확인', { exact: true }).waitFor();
  await detail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await detail.waitFor({ state: 'hidden' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await alpha().locator('.qdb-open-row').click();
  await detail.waitFor();
  assert.equal(
    await detail.evaluate((element) => element.getAnimations().length),
    0,
    'Reduced motion must skip sliding',
  );
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  console.log(
    'Verified: row opens an actual persisted child document; real editor typing, undo, slash-menu layering and focus restoration work',
  );

  stage = 'view-specific row opening modes';
  await open.click();
  await detail.getByRole('heading', { name: '알파 프로젝트', exact: true }).waitFor();
  assert.equal(await detail.getAttribute('aria-modal'), 'false');
  await page.locator('tr[data-row-id="beta"] .qdb-open-row').click();
  await detail.getByRole('heading', { name: '베타 프로젝트', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });

  await page.getByRole('tab', { name: names.gallery, exact: true }).click();
  await page.locator('.qdb-gallery').getByRole('button', { name: '알파 프로젝트', exact: true }).click();
  await detail.waitFor();
  assert.equal(await detail.getAttribute('aria-modal'), 'true');
  assert.equal(await page.locator('.app-layout').getAttribute('inert'), '');
  await detail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await detail.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.app-layout').getAttribute('inert'), null);

  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  const setRowOpenMode = async (mode: string) => {
    await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await settings.locator('[data-view-settings-section="layout"]').click();
    await settings.getByLabel(t('dbx.openPagesIn'), { exact: true }).selectOption(mode);
    await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
  };
  await setRowOpenMode('page');
  const persistedViews = (await get()).views;
  assert.equal(persistedViews.find((view) => view.id === table.id)?.rowOpenMode, 'page');
  assert.equal(persistedViews.find((view) => view.type === 'gallery')?.rowOpenMode, undefined);
  await page.reload();
  await open.click();
  await page.waitForURL(`${origin}/${materialized}`);
  await page.getByText('본문 저장 및 복원 확인', { exact: true }).waitFor();
  const rowProperties = page.locator('.document-page .qdb-row-properties');
  const fullPageQuantity = rowProperties.getByRole('button', { name: '수량', exact: true });
  for (const quantity of [4, 2]) {
    await fullPageQuantity.click();
    const input = rowProperties.getByRole('textbox', { name: '수량', exact: true });
    await input.fill(String(quantity));
    await input.press('Enter');
    await poll(
      (data) => data.rows.find((entry) => entry.id === 'alpha')?.cells.qty === quantity,
      'Full row page property edit must persist to the database',
    );
    await fullPageQuantity.getByText(String(quantity), { exact: true }).waitFor();
  }
  await page.goBack();
  await page.waitForURL((url) => url.pathname === `/${source.id}`);
  await page
    .getByRole('tab', { name: t('dbx.layout.table'), exact: true })
    .and(page.locator('[aria-selected="true"]'))
    .waitFor();
  await setRowOpenMode('');
  assert.equal((await get()).views.find((view) => view.id === table.id)?.rowOpenMode, undefined);
  console.log('Verified: interactive side preview, modal gallery preview and saved full-page row mode');

  stage = 'timeline date ranges and separate date properties';
  const end = `${due.slice(0, 7)}-19`;
  await mutate({ type: 'property.add', property: { id: 'timelineEnd', name: '종료일', type: 'date' } });
  await mutate({ type: 'row.update', id: 'alpha', cells: { due: `${due}/${end}`, timelineEnd: end } });
  await mutate({ type: 'row.update', id: 'beta', cells: { due: null } });
  await page.reload();
  await page.getByRole('tab', { name: names.timeline, exact: true }).click();
  const timeline = page.locator('.qdb-timeline');
  const timelineAlpha = timeline.locator('[data-row-id="alpha"]');
  const chooseScale = timeline.getByLabel(t('dbx.timeline.scale'), { exact: true });
  await chooseScale.waitFor();
  assert.equal(await chooseScale.locator('option').count(), 8);
  const revealAlpha = async () => {
    const jump = timelineAlpha.getByRole('button', {
      name: t('dbx.timeline.jump', { title: '알파 프로젝트' }),
      exact: true,
    });
    await timelineAlpha.locator('.qdb-timeline-bar,.qdb-timeline-jump').waitFor();
    if (await jump.isVisible()) await jump.click();
    const bar = timelineAlpha.locator('.qdb-timeline-bar');
    await bar.waitFor();
    return bar;
  };
  const showAlpha = async () => {
    const bar = await revealAlpha();
    assert.equal(await bar.getAttribute('data-start'), due);
    assert.equal(await bar.getAttribute('data-end'), end);
    return bar;
  };
  await chooseScale.selectOption('month');
  await showAlpha();
  const resizeEnd = timelineAlpha.locator('.qdb-timeline-resize[data-edge="end"]');
  await resizeEnd.press('ArrowRight');
  const laterEnd = `${due.slice(0, 7)}-20`;
  await poll(
    (data) => data.rows.find((entry) => entry.id === 'alpha')?.cells.due === `${due}/${laterEnd}`,
    'Timeline resize must save the date range',
  );
  await resizeEnd.press('ArrowLeft');
  await poll(
    (data) => data.rows.find((entry) => entry.id === 'alpha')?.cells.due === `${due}/${end}`,
    'Timeline resize must update the original date range',
  );
  await timeline.locator('[data-row-id="beta"] .qdb-timeline-no-date').waitFor();
  const rowList = timeline.getByRole('button', { name: t('dbx.timeline.rows'), exact: true });
  await rowList.click();
  assert.equal(await timeline.locator('[data-row-id="beta"]').count(), 0);
  await poll(
    (data) => data.views.find((entry) => entry.type === 'timeline')?.timelineTableVisible === false,
    'Timeline table visibility must persist',
  );
  await page.reload();
  await rowList.waitFor();
  assert.equal(await rowList.getAttribute('aria-pressed'), 'false');
  await rowList.click();
  await chooseScale.selectOption('month');
  await poll((data) => {
    const view = data.views.find((entry) => entry.type === 'timeline');
    return view?.timelineTableVisible === true && (view.timelineScale ?? 'month') === 'month';
  }, 'Timeline table and month scale must settle before measuring the visible period');
  const periodLabel = timeline.locator('.qdb-timeline-controls strong');
  const timelineToday = timeline.getByRole('button', { name: t('dbx.today'), exact: true });
  const timelineNext = timeline.getByRole('button', { name: t('dbx.timeline.next'), exact: true });
  const changeTimelinePeriod = async (control: Locator) => {
    const initial = await periodLabel.textContent();
    await control.click();
    await page.waitForFunction((period) => {
      const current = document.querySelector('.qdb-timeline-controls strong')?.textContent;
      return !!current && current !== period;
    }, initial);
    return periodLabel.textContent();
  };
  // Pan away first so Today publishes a new measured heading before it is recorded.
  await changeTimelinePeriod(timelineNext);
  const currentPeriod = await changeTimelinePeriod(timelineToday);
  await changeTimelinePeriod(timelineNext);
  await timelineToday.click();
  await page.waitForFunction((period) => document.querySelector('.qdb-timeline-controls strong')?.textContent === period,
    currentPeriod);
  await showAlpha();

  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await settings.locator('[data-view-settings-section="layout"]').click();
  await settings.getByLabel(t('dbx.timeline.endProperty'), { exact: true }).selectOption('timelineEnd');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  await mutate({ type: 'row.update', id: 'alpha', cells: { due } });
  await page.reload();
  assert.equal((await get()).views.find((view) => view.type === 'timeline')?.timelineEndProperty, 'timelineEnd');
  await chooseScale.selectOption('month');
  const bar = await showAlpha();
  const rectangle = (await bar.boundingBox())!;
  const dayWidth = (await timeline.locator('.qdb-timeline-axis span').first().boundingBox())!.width;
  const x = rectangle.x + rectangle.width / 2;
  const y = rectangle.y + rectangle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dayWidth, y, { steps: 5 });
  await page.mouse.up();
  await poll(
    (data) => {
      const cells = data.rows.find((entry) => entry.id === 'alpha')?.cells;
      return cells?.due === `${due.slice(0, 7)}-16` && cells.timelineEnd === laterEnd;
    },
    'Moving a timeline bar must save both separate dates together',
  );
  assert.equal(await detail.count(), 0, 'Dragging a timeline bar must not open its page');
  await bar.click();
  await detail.getByText('본문 저장 및 복원 확인', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });

  stage = 'timeline table columns and row order';
  const timelineView = (data: DbData) => data.views.find((entry) => entry.type === 'timeline')!;
  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await settings.locator('[data-view-settings-section="layout"]').click();
  await settings.getByLabel(t('dbx.timeline.loadLimit'), { exact: true }).selectOption('10');
  await settings.locator('[data-view-settings-back]').click();
  await settings.getByRole('button', { name: t('dbx.timeline.tableColumns'), exact: true }).click();
  await settings.getByRole('checkbox', { name: '금액', exact: true }).check();
  await settings.getByRole('checkbox', { name: '진행 상태', exact: true }).check();
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  assert.equal(timelineView(await get()).timelineLoadLimit, 10);
  const timelineTable = timeline.locator('.qdb-timeline-table');
  const headers = () => timelineTable.getByRole('columnheader').allTextContents();
  assert.deepEqual(await headers(), ['제목', '금액', '진행 상태']);
  await timelineTable.getByRole('columnheader', { name: '금액', exact: true }).dragTo(
    timelineTable.getByRole('columnheader', { name: '진행 상태', exact: true }),
    { targetPosition: { x: 140, y: 16 } },
  );
  await poll((data) =>
    timelineView(data).timelineColumns?.filter((column) => column.visible).map((entry) => entry.propertyId).join() === 'title,status,price',
    'Dragging a timeline column must save its order',
  );
  const timelinePrice = timelineTable.locator('[data-row-id="alpha"] [data-property-id="price"]');
  for (const price of [101, 100]) {
    await timelinePrice.getByRole('button', { name: '금액', exact: true }).click();
    const input = timelinePrice.getByRole('textbox', { name: '금액', exact: true });
    await input.fill(String(price));
    await input.press('Enter');
    await poll((data) => data.rows.find((row) => row.id === 'alpha')?.cells.price === price,
      'Timeline table edits must write through to the database');
  }
  await timelineTable.getByRole('button', {
    name: t('dbx.calculateProperty', { name: '금액' }), exact: true,
  }).click();
  await timelineTable.getByRole('menuitemradio', { name: t('dbx.property.aggregate.sum'), exact: true }).click();
  await timelineTable.getByText('150', { exact: true }).waitFor();
  await poll(
    (data) => timelineView(data).timelineColumns?.find((entry) => entry.propertyId === 'price')?.aggregation === 'sum',
    'Timeline table calculation must persist',
  );

  const expectedDatabaseOrder = (await get()).rows.map((row) => row.id);
  const timelineIds = () => timeline.locator('.qdb-timeline-chart .qdb-timeline-row')
    .evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-row-id')));
  await timelineTable.getByRole('button', {
    name: t('dbx.timeline.reorderRow', { title: '베타 프로젝트' }), exact: true,
  }).press('ArrowUp');
  await poll((data) => timelineView(data).rowOrder?.join() === 'beta,alpha', 'Timeline row order must persist');
  assert.deepEqual(await timelineIds(), ['beta', 'alpha']);
  await (await revealAlpha()).scrollIntoViewIfNeeded();
  const alphaBox = (await bar.boundingBox())!;
  const betaBox = (await timeline.locator('.qdb-timeline-chart [data-row-id="beta"]').boundingBox())!;
  await page.mouse.move(alphaBox.x + alphaBox.width / 2, alphaBox.y + alphaBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(alphaBox.x + alphaBox.width / 2, betaBox.y + 5, { steps: 6 });
  await page.mouse.up();
  await poll((data) => timelineView(data).rowOrder?.join() === 'alpha,beta', 'Dragging a bar vertically must persist its row order');
  assert.equal((await get()).rows.find((row) => row.id === 'alpha')?.cells.timelineEnd, laterEnd);
  assert.deepEqual((await get()).rows.map((row) => row.id), expectedDatabaseOrder);
  await page.reload();
  await timelineTable.getByRole('columnheader', { name: '금액', exact: true }).waitFor();
  assert.deepEqual(await headers(), ['제목', '진행 상태', '금액']);
  assert.deepEqual(await timelineIds(), ['alpha', 'beta']);
  await timelineTable.getByText('150', { exact: true }).waitFor();
  await chooseScale.selectOption('month');
  await revealAlpha();
  await screenshot('timeline');
  const extraRows = Array.from({ length: 9 }, (_, index) => `timeline-extra-${index}`);
  for (const id of extraRows) await mutate({ type: 'row.add', row: row(id, id) });
  await page.reload();
  await timeline.getByRole('button', { name: t('dbx.loadMore', { count: '1' }), exact: true }).waitFor();
  assert.equal((await timelineIds()).length, 10);
  await timeline.getByRole('button', { name: t('dbx.loadMore', { count: '1' }), exact: true }).click();
  assert.equal((await timelineIds()).length, 11);
  for (const id of extraRows) await mutate({ type: 'row.delete', id });
  await page.reload();
  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  console.log('Verified: timeline date ranges, saved table columns and calculations, cell edits and row ordering');

  stage = 'timeline dependency settings and linking';
  const dependencySource = await create('작업 선후 관계 검증');
  const dependencyEndpoint = `/api/database/${dependencySource.id}`;
  const dependencyDate = (day: number) => `${due.slice(0, 7)}-${String(day).padStart(2, '0')}`;
  for (const [id, name] of [['start', '시작일'], ['finish', '종료일']]) {
    await mutate({ type: 'property.add', property: { id, name, type: 'date' } }, dependencySource.id);
  }
  await mutate({
    type: 'row.add',
    row: row('predecessor', '자료 준비', { start: dependencyDate(11), finish: dependencyDate(12) }),
  }, dependencySource.id);
  await mutate({
    type: 'row.add',
    row: row('successor', '검토 및 승인', { start: dependencyDate(15), finish: dependencyDate(16) }),
  }, dependencySource.id);
  await mutate({
    type: 'view.add',
    view: {
      ...((await request<DbData>(owner, dependencyEndpoint)).views[0]),
      id: 'dependency-timeline',
      name: '일정과 선후 관계',
      type: 'timeline',
      dateProperty: 'start',
      timelineEndProperty: 'finish',
    },
  }, dependencySource.id);
  const dependencyPage = await owner.newPage();
  dependencyPage.setDefaultTimeout(15000);
  dependencyPage.on('pageerror', (error) => errors.push(error.message));
  await dependencyPage.goto(`${origin}/${dependencySource.id}`);
  await dependencyPage.getByRole('tab', { name: '일정과 선후 관계', exact: true }).click();
  const dependencyTimeline = dependencyPage.locator('.qdb-timeline');
  const dependencyScale = dependencyTimeline.getByLabel(t('dbx.timeline.scale'), { exact: true });
  const dependencyRow = (id: string) =>
    dependencyTimeline.locator(`.qdb-timeline-chart .qdb-timeline-row[data-row-id="${id}"]`);
  const predecessorBar = dependencyRow('predecessor').locator('.qdb-timeline-bar');
  const successorBar = dependencyRow('successor').locator('.qdb-timeline-bar');
  const handle = dependencyTimeline.locator('.qdb-dependency-handle[data-row-id="predecessor"]');
  const edge = dependencyTimeline.locator(
    '.qdb-dependency-edge[data-predecessor-id="predecessor"][data-successor-id="successor"]',
  );
  const removeDependency = dependencyTimeline.locator(
    '.qdb-dependency-remove[data-predecessor-id="predecessor"][data-successor-id="successor"]',
  );
  const dependencyAction = async (type: DbMutation['type'], change: () => Promise<void>) => {
    const [response] = await Promise.all([
      dependencyPage.waitForResponse((entry) =>
        entry.url() === `${origin}${dependencyEndpoint}/mutate` &&
        entry.request().method() === 'POST' &&
        (entry.request().postDataJSON() as DbMutation).type === type,
      ),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return (await response.json()) as DbData;
  };
  await dependencyScale.selectOption('month');
  await predecessorBar.waitFor();
  await successorBar.waitFor();
  await dependencyPage.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  const dependencySettings = dependencyPage.locator('dialog.qdb-settings');
  await dependencySettings.getByRole('button', { name: t('dbx.dependencies.settings'), exact: true }).click();
  await dependencySettings.getByRole('checkbox', { name: t('dbx.dependencies.enable'), exact: true }).check();
  await dependencySettings.getByLabel(t('dbx.dependencies.mode'), { exact: true }).selectOption('preserve');
  await dependencySettings.getByRole('checkbox', { name: t('dbx.dependencies.avoidWeekends'), exact: true }).uncheck();
  await dependencySettings.getByLabel(t('dbx.dependencies.start'), { exact: true }).selectOption('start');
  await dependencySettings.getByLabel(t('dbx.dependencies.end'), { exact: true }).selectOption('finish');
  await dependencySettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await dependencySettings.waitFor({ state: 'hidden' });
  assert.deepEqual((await request<DbData>(owner, dependencyEndpoint)).dependencies, {
    mode: 'preserve', avoidWeekends: false, startPropertyId: 'start', endPropertyId: 'finish',
  });

  const mouseDrag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await dependencyPage.mouse.move(from.x, from.y);
    await dependencyPage.mouse.down();
    await dependencyPage.mouse.move(to.x, to.y, { steps: 8 });
    await dependencyPage.mouse.up();
  };
  const center = (rect: { x: number; y: number; width: number; height: number }) => ({
    x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
  });
  await successorBar.scrollIntoViewIfNeeded();
  await predecessorBar.hover();
  await handle.waitFor();
  const linkedDependency = await dependencyAction('row.dependency', async () =>
    mouseDrag(center((await handle.boundingBox())!), center((await successorBar.boundingBox())!)),
  );
  assert.deepEqual(linkedDependency.rows.find((entry) => entry.id === 'successor')?.dependsOn, ['predecessor']);
  await edge.waitFor();
  await dependencyPage.reload();
  await dependencyScale.selectOption('month');
  await edge.waitFor();

  stage = 'timeline dependency date propagation';
  const shifted = await dependencyAction('row.update', async () => {
    const from = center((await predecessorBar.boundingBox())!);
    const dayWidth = (await dependencyTimeline.locator('.qdb-timeline-axis span').first().boundingBox())!.width;
    await mouseDrag(from, { x: from.x + dayWidth * 3, y: from.y });
  });
  assert.deepEqual(shifted.rows.find((entry) => entry.id === 'predecessor')?.cells, {
    title: '자료 준비', start: dependencyDate(14), finish: dependencyDate(15),
  });
  assert.deepEqual(shifted.rows.find((entry) => entry.id === 'successor')?.cells, {
    title: '검토 및 승인', start: dependencyDate(18), finish: dependencyDate(19),
  });
  await dependencyRow('successor')
    .locator(`.qdb-timeline-bar[data-start="${dependencyDate(18)}"]`)
    .waitFor();
  await screenshot('timeline-dependencies', dependencyPage);

  stage = 'timeline dependency removal and keyboard linking';
  const unlink = async () => {
    const unlinked = await dependencyAction('row.dependency', () => removeDependency.press('Enter'));
    assert.deepEqual(unlinked.rows.find((entry) => entry.id === 'successor')?.dependsOn ?? [], []);
    await edge.waitFor({ state: 'hidden' });
  };
  await unlink();
  const keyboardLinked = await dependencyAction('row.dependency', async () => {
    await handle.press('Enter');
    await successorBar.press('Enter');
  });
  assert.deepEqual(keyboardLinked.rows.find((entry) => entry.id === 'successor')?.dependsOn, ['predecessor']);
  await edge.waitFor();
  await unlink();

  stage = 'timeline dependency actions in row detail';
  await successorBar.click();
  const dependencyDetail = dependencyPage.locator('.qdb-row-detail');
  const dependencyLinks = dependencyDetail.getByRole('region', {
    name: t('dbx.dependencies.settings'),
    exact: true,
  });
  await dependencyLinks.getByRole('combobox', {
    name: t('dbx.dependencies.choosePredecessor'),
    exact: true,
  }).selectOption('predecessor');
  const detailLinked = await dependencyAction('row.dependency', () =>
    dependencyLinks.getByRole('button', { name: t('dbx.dependencies.addLink'), exact: true }).click(),
  );
  assert.deepEqual(detailLinked.rows.find((entry) => entry.id === 'successor')?.dependsOn, ['predecessor']);
  await dependencyLinks.getByRole('button', { name: '자료 준비', exact: true }).waitFor();
  await dependencyDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await dependencyDetail.waitFor({ state: 'hidden' });
  await edge.waitFor();
  await unlink();
  await dependencyPage.close();
  console.log('Verified: timeline dependency settings, pointer and keyboard connections, date propagation, row details and reload');

  stage = 'database template authoring';
  const templateSource = await create('회의 템플릿 검증');
  const templateEndpoint = `/api/database/${templateSource.id}`;
  const templateCheckboxName = '검토 필요';
  const templateStateName = '회의 상태';
  const templateName = '정기 회의 템플릿';
  const templateTitle = '정기 회의 안건';
  const templateAgenda = '회의 안건과 진행 순서';
  const templateNotes = '후속 작업 기록';
  const templateCopyEdit = '첫 번째 회의의 실제 논의';
  await mutate(
    {
      type: 'property.add',
      property: { id: 'needs_review', name: templateCheckboxName, type: 'checkbox' },
    },
    templateSource.id,
  );
  await mutate(
    {
      type: 'property.add',
      property: {
        id: 'meeting_state',
        name: templateStateName,
        type: 'select',
        options: [{ id: 'planned', name: '예정', color: 'blue' }],
      },
    },
    templateSource.id,
  );
  const templateData = await request<DbData>(owner, templateEndpoint);
  const templateTable = templateData.views[0];
  const templateTitleProperty = templateData.schema.properties.find(({ type }) => type === 'title');
  assert.ok(templateTitleProperty);
  await mutate(
    {
      type: 'view.add',
      view: { ...templateTable, id: 'other-template-view', name: '별도 회의 보기' },
    },
    templateSource.id,
  );
  const templatePage = await owner.newPage();
  templatePage.setDefaultTimeout(15000);
  templatePage.on('pageerror', (error) => errors.push(error.message));
  await templatePage.goto(`${origin}/${templateSource.id}`);
  await templatePage.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).waitFor();
  const templateToolbar = templatePage.locator('.qdb-tools');
  const templateMenu = templatePage.locator('.qdb-template-menu');
  const templateEditor = templatePage.locator('.qdb-template-editor[role="dialog"]');
  const templateNameInput = templateEditor.getByLabel(t('dbx.templates.name'), { exact: true });
  const templateBody = templateEditor.getByRole('region', {
    name: t('dbx.templates.body'),
    exact: true,
  });
  const templateDetail = templatePage.locator('.qdb-row-detail');
  const templateRowBody = templateDetail.getByRole('region', {
    name: t('dbx.row.body'),
    exact: true,
  });
  const openTemplateMenu = async () => {
    if (!(await templateMenu.isVisible()))
      await templateToolbar
        .getByRole('button', { name: t('dbx.templates.menu'), exact: true })
        .click();
    await templateMenu.waitFor();
  };
  const templateMenuButton = (name: string) =>
    templateMenu.getByRole('button', { name, exact: true });
  const templateAction = async (type: DbMutation['type'], change: () => Promise<void>) => {
    const [response] = await Promise.all([
      templatePage.waitForResponse(
        (entry) =>
          entry.url() === `${origin}${templateEndpoint}/mutate` &&
          entry.request().method() === 'POST' &&
          (entry.request().postDataJSON() as DbMutation).type === type,
      ),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return (await response.json()) as DbData;
  };
  const openTemplateActions = async (name: string) => {
    await openTemplateMenu();
    await templateMenuButton(t('dbx.templates.actions', { name })).click();
  };
  const defaultScope = templatePage.locator('dialog.qdb-template-scope:modal');
  const scopeButton = (label: string) => defaultScope.getByRole('button', { name: t(label), exact: true });
  const openDefaultScope = async (name: string) => {
    await openTemplateActions(name);
    await templateMenuButton(t('dbx.templates.setDefault')).click();
    await defaultScope.waitFor();
  };
  const primaryNew = templateToolbar.getByRole('button', { name: t('dbx.templates.createPage'), exact: true });
  const toggleTemplates = templateToolbar.getByRole('button', { name: t('dbx.templates.menu'), exact: true });
  const templateViewport = templatePage.viewportSize()!;
  await primaryNew.locator('.qdb-template-new-label').waitFor();
  await templatePage.setViewportSize({ width: 390, height: 800 });
  await primaryNew.locator('.qdb-template-new-icon').waitFor();
  assert.equal(await primaryNew.locator('.qdb-template-new-label').isVisible(), false);
  await templatePage.setViewportSize(templateViewport);
  await openTemplateMenu();
  assert.equal(await templateMenuButton(t('dbx.templates.empty')).count(), 0);
  await templateMenu.getByText(t('dbx.templates.emptyNote'), { exact: true }).waitFor();
  assert.equal((await request<DbData>(owner, templateEndpoint)).rows.length, 0);
  await templateMenuButton(t('dbx.templates.new')).click();
  await templateEditor.waitFor();
  await templateNameInput.fill(templateName);
  await templateEditor.getByLabel(templateTitleProperty.name, { exact: true }).fill(templateTitle);
  await templateEditor.getByRole('checkbox', { name: templateCheckboxName, exact: true }).check();
  await templateEditor.getByRole('button', { name: templateStateName, exact: true }).click();
  const templateStatePicker = templatePage.getByRole('dialog', {
    name: templateStateName,
    exact: true,
  });
  await templateStatePicker.getByRole('option', { name: '예정', exact: true }).click();
  await templateStatePicker.waitFor({ state: 'hidden' });
  const firstTemplateBlock = templateBody.locator('.quilt-editable').first();
  await firstTemplateBlock.click();
  await templatePage.keyboard.insertText('/');
  const templateSlash = templatePage.getByRole('dialog', {
    name: t('slash.commands'),
    exact: true,
  });
  await templateSlash.getByRole('option', { name: t('block.heading2'), exact: true }).click();
  await templateSlash.waitFor({ state: 'hidden' });
  await templatePage.waitForFunction(() =>
    document.activeElement?.matches('.qdb-template-editor .quilt-heading-2'),
  );
  await templatePage.keyboard.insertText(templateAgenda);
  await templateBody.locator('.quilt-heading-2').press('Enter');
  const secondTemplateBlock = templateBody.locator('.quilt-editable').nth(1);
  await secondTemplateBlock.click();
  await templatePage.keyboard.insertText(templateNotes);
  await screenshot('template-editor', templatePage);
  const withTemplate = await templateAction('template.add', () =>
    templateEditor.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
  );
  await templateEditor.waitFor({ state: 'hidden' });
  const savedTemplate = withTemplate.templates?.find(({ name }) => name === templateName);
  assert.ok(savedTemplate);
  assert.equal(savedTemplate.cells[templateTitleProperty.id], templateTitle);
  assert.equal(savedTemplate.cells.needs_review, true);
  assert.equal(savedTemplate.cells.meeting_state, 'planned');
  assert.ok(
    savedTemplate.content.includes(templateAgenda) && savedTemplate.content.includes(templateNotes),
  );

  stage = 'creating an independent row from a database template';
  const existingTemplateRows = new Set<string>();
  const createTemplateRow = async (change: () => Promise<void>) => {
    const result = await templateAction('row.add', change);
    const added = result.rows.filter(({ id }) => !existingTemplateRows.has(id));
    assert.equal(added.length, 1);
    existingTemplateRows.add(added[0].id);
    await templateDetail.waitFor();
    return added[0];
  };
  const inspectTemplateCopy = async (entry: DbData['rows'][number]) => {
    assert.ok(entry.pageId, 'A template must create a real document together with the row');
    assert.equal(entry.cells[templateTitleProperty.id], templateTitle);
    assert.equal(entry.cells.needs_review, true);
    assert.equal(entry.cells.meeting_state, 'planned');
    await templateDetail.getByRole('heading', { name: templateTitle, exact: true }).waitFor();
    await templateRowBody.locator('.quilt-heading-2').filter({ hasText: templateAgenda }).waitFor();
    await templateRowBody.getByText(templateNotes, { exact: true }).waitFor();
  };
  const closeTemplateRow = async () => {
    await templateDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
    await templateDetail.waitFor({ state: 'hidden' });
  };
  const inspectBlankTemplateRow = async (entry: DbData['rows'][number]) => {
    assert.equal(entry.cells[templateTitleProperty.id] || '', '');
    assert.equal(!!entry.cells.needs_review, false);
    await templateRowBody.locator('.quilt-editable').first().waitFor();
    assert.equal(await templateRowBody.getByText(templateAgenda, { exact: true }).count(), 0);
  };
  const clickPrimaryNew = () => primaryNew.click();
  await openTemplateMenu();
  const firstTemplateCopy = await createTemplateRow(() => templateMenuButton(templateName).click());
  await inspectTemplateCopy(firstTemplateCopy);
  const editableCopyBody = templateRowBody.locator('.quilt-editable').first();
  await editableCopyBody.click();
  await editableCopyBody.press('End');
  await templatePage.keyboard.insertText(` ${templateCopyEdit}`);
  await templatePage.waitForFunction(
    (label) => document.querySelector('.qdb-row-body-status')?.textContent === label,
    t('dbx.row.saved'),
  );
  await closeTemplateRow();
  const firstCopyContent = await request<{ content: string }>(
    owner,
    `/api/pages/${firstTemplateCopy.pageId}`,
  );
  assert.ok(firstCopyContent.content.includes(templateCopyEdit));

  stage = 'database template defaults per view and database';
  await openDefaultScope(templateName);
  await scopeButton('dbx.cancel').and(templatePage.locator(':focus')).waitFor();
  await templatePage.keyboard.press('Escape');
  await defaultScope.waitFor({ state: 'hidden' });
  await toggleTemplates.and(templatePage.locator(':focus')).waitFor();
  assert.equal((await request<DbData>(owner, templateEndpoint)).views[0].defaultTemplateId, undefined);
  await openDefaultScope(templateName);
  const viewDefault = await templateAction('template.default', () =>
    scopeButton('dbx.templates.setDefaultView').click(),
  );
  assert.equal(
    viewDefault.views.find(({ id }) => id === templateTable.id)?.defaultTemplateId,
    savedTemplate.id,
  );
  await templatePage.reload();
  const viewDefaultCopy = await createTemplateRow(clickPrimaryNew);
  assert.notEqual(viewDefaultCopy.pageId, firstTemplateCopy.pageId);
  await inspectTemplateCopy(viewDefaultCopy);
  assert.equal(await templateRowBody.getByText(templateCopyEdit, { exact: false }).count(), 0);
  await closeTemplateRow();
  await templatePage.getByRole('tab', { name: '별도 회의 보기', exact: true }).click();
  const otherViewBlank = await createTemplateRow(clickPrimaryNew);
  await inspectBlankTemplateRow(otherViewBlank);
  await closeTemplateRow();
  await openDefaultScope(templateName);
  const scopeBounds = await defaultScope.boundingBox();
  assert.ok(scopeBounds && Math.abs(scopeBounds.x + scopeBounds.width / 2 - templateViewport.width / 2) <= 2 &&
    Math.abs(scopeBounds.y + scopeBounds.height / 2 - templateViewport.height / 2) <= 2);
  await screenshot('template-default-scope', templatePage);
  const databaseDefault = await templateAction('template.default', () =>
    scopeButton('dbx.templates.setDefaultDatabase').click(),
  );
  assert.equal(databaseDefault.defaultTemplateId, savedTemplate.id);
  await templatePage.reload();
  const databaseDefaultCopy = await createTemplateRow(clickPrimaryNew);
  await inspectTemplateCopy(databaseDefaultCopy);
  await closeTemplateRow();
  await openTemplateMenu();
  await screenshot('template-menu', templatePage);
  const explicitBlank = await createTemplateRow(() =>
    templateMenuButton(t('dbx.templates.empty')).click(),
  );
  await inspectBlankTemplateRow(explicitBlank);
  await closeTemplateRow();
  await openDefaultScope(t('dbx.templates.empty'));
  const blankDefault = await templateAction('template.default', () =>
    scopeButton('dbx.templates.setDefaultView').click(),
  );
  assert.equal(
    blankDefault.views.find(({ id }) => id === 'other-template-view')?.defaultTemplateId,
    null,
  );
  await templatePage.reload();
  const viewOverrideBlank = await createTemplateRow(clickPrimaryNew);
  await inspectBlankTemplateRow(viewOverrideBlank);
  await closeTemplateRow();
  await openDefaultScope(t('dbx.templates.empty'));
  const inheritedDefault = await templateAction('template.default', () =>
    scopeButton('dbx.templates.inheritDefault').click(),
  );
  assert.equal(
    inheritedDefault.views.find(({ id }) => id === 'other-template-view')?.defaultTemplateId,
    undefined,
  );
  assert.equal(inheritedDefault.defaultTemplateId, savedTemplate.id);
  await openDefaultScope(t('dbx.templates.empty'));
  const clearedDatabase = await templateAction('template.default', () => scopeButton('dbx.templates.setDefaultDatabase').click());
  assert.equal(clearedDatabase.defaultTemplateId, undefined);
  assert.equal(clearedDatabase.views.find(({ id }) => id === templateTable.id)?.defaultTemplateId, savedTemplate.id);
  await openDefaultScope(templateName);
  await templateAction('template.default', () => scopeButton('dbx.templates.setDefaultDatabase').click());

  stage = 'duplicate, edit, and delete a database template';
  await openTemplateActions(templateName);
  const duplicatedTemplates = await templateAction('template.duplicate', () =>
    templateMenuButton(t('dbx.templates.duplicate')).click(),
  );
  const duplicatedTemplate = duplicatedTemplates.templates?.find(
    ({ id }) => id !== savedTemplate.id,
  );
  assert.ok(duplicatedTemplate);
  assert.deepEqual(duplicatedTemplate.cells, savedTemplate.cells);
  assert.equal(duplicatedTemplate.content, savedTemplate.content);
  await openTemplateActions(duplicatedTemplate.name);
  await templateMenuButton(t('dbx.templates.edit')).click();
  await templateEditor.waitFor();
  await templateBody.getByText(templateAgenda, { exact: true }).waitFor();
  const editedTemplateName = '검토 옵션을 바꾼 사본';
  const linkedTemplateTitle = '연결 보기 회의 안건';
  await templateNameInput.fill(editedTemplateName);
  await templateEditor
    .getByLabel(templateTitleProperty.name, { exact: true })
    .fill(linkedTemplateTitle);
  await templateEditor.getByRole('checkbox', { name: templateCheckboxName, exact: true }).uncheck();
  const editedTemplates = await templateAction('template.update', () =>
    templateEditor.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
  );
  await templateEditor.waitFor({ state: 'hidden' });
  assert.equal(
    editedTemplates.templates?.find(({ id }) => id === duplicatedTemplate.id)?.cells.needs_review,
    false,
  );
  assert.equal(
    editedTemplates.templates?.find(({ id }) => id === savedTemplate.id)?.cells.needs_review,
    true,
  );

  stage = 'independent linked-view template default';
  const templateDestination = await request<Page>(owner, '/api/pages', 'POST', {
    title: '연결된 회의 템플릿',
    type: 'doc',
    scope: 'personal',
  });
  const templateLinkId = crypto.randomUUID();
  await request(owner, `${templateEndpoint}/linked`, 'POST', {
    id: templateLinkId,
    pageId: templateDestination.id,
    view: { ...templateTable, id: templateLinkId, name: '회의 연결 보기' },
  });
  await templatePage.goto(`${origin}/${templateDestination.id}`);
  const templateLinkedView = templatePage.locator(`#linked-${templateLinkId}`);
  const templateLinkedSettings = templatePage.locator('dialog.qdb-settings');
  await templateLinkedView
    .getByRole('button', { name: t('dbx.viewSettings'), exact: true })
    .click();
  await templateLinkedSettings.locator('[data-view-settings-section="layout"]').click();
  const templateLinkedDefault = templateLinkedSettings.getByRole('combobox', {
    name: t('dbx.templates.defaultForView'),
    exact: true,
  });
  await templateLinkedDefault.selectOption(`template:${duplicatedTemplate.id}`);
  await templateLinkedSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await templateLinkedSettings.waitFor({ state: 'hidden' });
  await templatePage.reload();
  await templateLinkedView
    .getByRole('button', { name: t('dbx.viewSettings'), exact: true })
    .click();
  await templateLinkedSettings.locator('[data-view-settings-section="layout"]').click();
  assert.equal(await templateLinkedDefault.inputValue(), `template:${duplicatedTemplate.id}`);
  await templateLinkedSettings.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await templateLinkedSettings.waitFor({ state: 'hidden' });
  const linkedTemplateCopy = await createTemplateRow(() =>
    templateLinkedView
      .locator('.quilt-linked-toolbar')
      .getByRole('button', { name: t('dbx.templates.createPage'), exact: true })
      .click(),
  );
  assert.equal(linkedTemplateCopy.cells[templateTitleProperty.id], linkedTemplateTitle);
  assert.equal(linkedTemplateCopy.cells.needs_review, false);
  assert.equal(linkedTemplateCopy.cells.meeting_state, 'planned');
  assert.ok(linkedTemplateCopy.pageId);
  assert.equal(templatePage.url(), `${origin}/${templateDestination.id}`);
  await templateRowBody.locator('.quilt-heading-2').filter({ hasText: templateAgenda }).waitFor();
  const linkedTemplateContent = await request<{ content: string }>(
    owner,
    `/api/pages/${linkedTemplateCopy.pageId}`,
  );
  assert.ok(linkedTemplateContent.content.includes(templateAgenda));
  const sourceTemplateSettings = await request<DbData>(owner, templateEndpoint);
  assert.equal(sourceTemplateSettings.defaultTemplateId, savedTemplate.id);
  assert.equal(
    sourceTemplateSettings.views.find(({ id }) => id === templateTable.id)?.defaultTemplateId,
    savedTemplate.id,
  );
  await closeTemplateRow();
  await templatePage.goto(`${origin}/${templateSource.id}`);

  stage = 'delete a database template without removing copies';
  await openTemplateActions(editedTemplateName);
  await templateMenuButton(t('dbx.templates.delete')).click();
  const deletedTemplate = await templateAction('template.delete', () =>
    templateMenuButton(t('dbx.templates.confirmDelete')).click(),
  );
  assert.deepEqual(
    deletedTemplate.templates?.map(({ id }) => id),
    [savedTemplate.id],
  );
  assert.equal(deletedTemplate.rows.length, existingTemplateRows.size);
  console.log(
    'Verified: rich database templates, independent materialized rows, source and linked-view defaults, explicit blank rows, and template lifecycle',
  );

  stage = 'repeating template schedule and scheduled Worker event';
  const repeatEndpoint = `${templateEndpoint}/templates/${savedTemplate.id}/repeat`;
  const repeatDialog = templatePage.locator('dialog.qdb-template-repeat-dialog');
  const repeatLabel = (name: string) =>
    repeatDialog.getByLabel(t(`dbx.templates.repeat.${name}`), { exact: true });
  const openRepeat = async () => {
    await openTemplateActions(templateName);
    await templateMenuButton(t('dbx.templates.repeat.title')).click();
    await repeatDialog.waitFor();
  };
  const firstRunAt = Math.ceil((Date.now() + 120_000) / 60_000) * 60_000;
  const firstRunInSeoul = new Date(firstRunAt + 9 * 60 * 60_000).toISOString();
  await openRepeat();
  await repeatLabel('frequency').selectOption('daily');
  await repeatLabel('interval').fill('1');
  await repeatLabel('startDate').fill(firstRunInSeoul.slice(0, 10));
  await repeatLabel('time').fill(firstRunInSeoul.slice(11, 16));
  await repeatLabel('timeZone').fill('Asia/Seoul');
  await repeatDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await repeatDialog.waitFor({ state: 'hidden' });
  const { repeat } = await request<{ repeat: DbTemplateRepeat | null }>(owner, repeatEndpoint);
  assert.ok(repeat);
  assert.equal(repeat.nextRunAt, firstRunAt);
  await templatePage.reload();
  await openRepeat();
  assert.equal(await repeatLabel('timeZone').inputValue(), 'Asia/Seoul');
  await repeatDialog.locator('output').waitFor();
  await screenshot('template-repeat', templatePage);
  await templatePage.goto(`${origin}/healthz`);
  const run = (scheduledTime: number) =>
    worker.scheduled({ scheduledTime, cron: '* * * * *', noRetry() {} }, host.bindings);
  await run(firstRunAt - 1);
  assert.equal((await request<DbData>(owner, templateEndpoint)).rows.length, deletedTemplate.rows.length);
  await Promise.all([run(firstRunAt), run(firstRunAt)]);
  const generated = (await request<DbData>(owner, templateEndpoint)).rows.filter(
    (entry) => !existingTemplateRows.has(entry.id),
  );
  assert.equal(generated.length, 1);
  assert.equal(generated[0].cells[templateTitleProperty.id], templateTitle);
  assert.equal(generated[0].cells.needs_review, true);
  assert.ok(generated[0].pageId);
  const scheduledPage = await request<{ content: string }>(owner, `/api/pages/${generated[0].pageId}`);
  assert.ok(scheduledPage.content.includes(templateAgenda));
  const nextRepeat = (await request<{ repeat: DbTemplateRepeat }>(owner, repeatEndpoint)).repeat;
  assert.equal(nextRepeat.nextRunAt, firstRunAt + 24 * 60 * 60_000);
  await templatePage.goto(`${origin}/${templateSource.id}`);
  await openRepeat();
  await repeatDialog
    .getByRole('button', { name: t('dbx.templates.repeat.stop'), exact: true })
    .click();
  await repeatDialog.waitFor({ state: 'hidden' });
  assert.equal((await request<{ repeat: DbTemplateRepeat | null }>(owner, repeatEndpoint)).repeat, null);
  await run(nextRepeat.nextRunAt);
  assert.equal((await request<DbData>(owner, templateEndpoint)).rows.length, deletedTemplate.rows.length + 1);
  await templatePage.close();
  console.log('Verified: a template scheduled in Seoul time creates one real page without an open database tab, then stops when disabled');

  stage = 'database charts and drilldowns';
  await page.getByRole('tab', { name: names.chart, exact: true }).click();
  const chart = page.locator('.qdb-chart');
  const chartSettings = async (fields: Record<string, string>, toggles: Record<string, boolean> = {}) => {
    await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await settings.locator('[data-view-settings-section="layout"]').click();
    for (const [key, value] of Object.entries(fields))
      await settings.getByLabel(t(`dbx.chart.${key}`), { exact: true }).selectOption(value);
    for (const [key, value] of Object.entries(toggles))
      await settings.getByRole('checkbox', { name: t(`dbx.chart.${key}`), exact: true }).setChecked(value);
    await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await settings.waitFor({ state: 'hidden' });
  };
  const showChartData = async () => {
    const details = chart.locator('.qdb-chart-data');
    await details.waitFor();
    if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
    return details;
  };
  const chartValue = (category: string, value: string) =>
    chart.locator(`tr[data-chart-category="${category}"]`).getByRole('button', { name: value, exact: true });

  await chartSettings({ category: 'status', value: 'price', aggregation: 'sum' });
  await showChartData();
  await chartValue('완료', '100').waitFor();
  await chartValue('진행 중', '50').waitFor();
  const canvasPoint = await chart.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, width, height);
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const index = (y * width + x) * 4;
        if (data[index] === 0 && data[index + 1] === 160 && data[index + 2] === 135 && data[index + 3] === 255)
          return { x: x * canvas.clientWidth / width + 1, y: y * canvas.clientHeight / height + 1 };
      }
    }
    return null;
  });
  assert.ok(canvasPoint, 'Chart must paint a real bar for the doing group');
  await chart.locator('canvas').click({ position: canvasPoint });
  const drilldown = chart.getByRole('dialog', { name: t('dbx.chart.drilldown'), exact: true });
  await drilldown.getByRole('button', { name: '베타 프로젝트', exact: true }).click();
  await detail.getByRole('heading', { name: '베타 프로젝트', exact: true }).waitFor();
  assert.equal(await detail.locator('.qdb-row-properties .qdb-cell-trigger').count(), 0);
  await page.keyboard.press('Escape');
  await detail.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.qdb-tools .qdb-primary').count(), 0);

  await chartSettings({ kind: 'horizontal', category: 'title', series: 'status' });
  assert.equal(await chart.getAttribute('data-chart-kind'), 'horizontal');
  await showChartData();
  await chartValue('알파 프로젝트', '100').waitFor();
  const doneLegend = chart.locator('.qdb-chart-legend').getByRole('button', { name: '완료', exact: true });
  await doneLegend.click();
  assert.equal(await chartValue('알파 프로젝트', '100').count(), 0);
  await doneLegend.click();
  await chartValue('알파 프로젝트', '100').waitFor();
  stage = 'persistent chart group visibility';
  const groupButton = chart.getByRole('button', { name: t('dbx.chart.manageGroups'), exact: true });
  const groupDialog = page.getByRole('dialog', { name: t('dbx.chart.manageGroups'), exact: true });
  const changeGroup = async (name: string, visible: boolean) => {
    const response = page.waitForResponse((entry) =>
      entry.url().endsWith(`${endpoint}/mutate`) &&
      entry.request().postDataJSON()?.type === 'view.chart.group.visibility',
    );
    await groupDialog.getByRole('checkbox', { name, exact: true }).setChecked(visible);
    assert.equal((await response).ok(), true);
  };
  await groupButton.click();
  await changeGroup('베타 프로젝트', false);
  await changeGroup('진행 중', false);
  await page.keyboard.press('Escape');
  await showChartData();
  await chartValue('알파 프로젝트', '100').waitFor();
  assert.equal(await chart.locator('tr[data-chart-category="베타 프로젝트"]').count(), 0);
  await page.reload();
  await groupButton.click();
  assert.equal(await groupDialog.getByRole('checkbox', { name: '베타 프로젝트', exact: true }).isChecked(), false);
  assert.equal(await groupDialog.getByRole('checkbox', { name: '진행 중', exact: true }).isChecked(), false);
  await changeGroup('베타 프로젝트', true);
  await changeGroup('진행 중', true);
  await page.keyboard.press('Escape');
  await groupDialog.waitFor({ state: 'hidden' });

  await chartSettings(
    { kind: 'line', category: 'status', series: '', height: 'large', gridDirection: 'both' },
    { cumulative: true, smoothLine: true, gradientArea: true, showCategoryName: true, showValueName: true },
  );
  await showChartData();
  await chartValue('완료', '150').click();
  assert.equal(await drilldown.getByRole('button', { name: /프로젝트$/ }).count(), 2);
  await page.keyboard.press('Escape');
  await drilldown.waitFor({ state: 'hidden' });
  stage = 'chart image preview and exports';
  await page.reload();
  await chart.locator('canvas').waitFor();
  assert.equal(await chart.locator('canvas').evaluate((el) => el.clientHeight), 475);
  const saveImage = chart.getByRole('button', { name: t('dbx.chart.export'), exact: true });
  await saveImage.click();
  const imageDialog = page.getByRole('dialog', { name: t('dbx.chart.export'), exact: true });
  await imageDialog.getByLabel(t('dbx.chart.export.background')).selectOption('transparent');
  const previewImage = imageDialog.getByRole('img', { name: t('dbx.chart.export.preview') });
  await previewImage.evaluate(async (image: HTMLImageElement) => image.decode());
  const dialogBounds = (await imageDialog.boundingBox())!;
  assert.ok(Math.abs(dialogBounds.x + dialogBounds.width / 2 - 720) <= 2);
  assert.ok(Math.abs(dialogBounds.y + dialogBounds.height / 2 - 500) <= 2);
  await screenshot('chart-export');
  const exportAs = async (key: 'svg' | 'png') => {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      imageDialog.getByRole('button', { name: t(`dbx.chart.export.${key}`), exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), `${names.chart}.${key}`);
    return readFileSync((await download.path())!);
  };
  const svg = (await exportAs('svg')).toString();
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<linearGradient/);
  assert.match(svg, /<path d="M [^"]+ C /);
  assert.match(svg, />진행 상태<\/text>/);
  assert.match(svg, />합계 · 금액<\/text>/);
  assert.doesNotMatch(svg, /<image|<rect/);
  const png = await exportAs('png');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 1920);
  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await imageDialog.getByRole('button', { name: t('dbx.chart.export.copy'), exact: true }).click();
  await imageDialog.getByRole('status').filter({ hasText: t('dbx.chart.export.copied') }).waitFor();
  const copied = await page.evaluate(async () => {
    const [write] = await navigator.clipboard.read();
    const image = await createImageBitmap(await write.getType('image/png'));
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    return { width: image.width, cornerAlpha: pixels[3], painted: pixels.some((value, index) => index % 4 === 3 && value > 0) };
  });
  assert.deepEqual(copied, { width: 1920, cornerAlpha: 0, painted: true });
  await page.keyboard.press('Escape');
  await imageDialog.waitFor({ state: 'hidden' });
  assert.equal(await saveImage.evaluate((button) => button === document.activeElement), true);
  console.log('Verified: persistent chart styling, image preview, vector SVG, transparent PNG and clipboard');

  stage = 'number and donut charts';
  await chartSettings({ kind: 'number' });
  const metric = chart.locator('.qdb-chart-metric');
  assert.equal(await metric.innerText(), '150');
  await page.locator('[data-database-tool="search"]').click();
  await page.locator('.qdb-search input').fill('알파');
  await chart.getByRole('button', { name: '100', exact: true }).waitFor();
  await page.reload();
  await chart.getByRole('button', { name: '150', exact: true }).waitFor();
  await chartSettings(
    { kind: 'donut', donutLabels: 'percentage', height: 'medium', palette: 'violet' },
    { showDonutTotal: false, colorByValue: true },
  );
  assert.equal(await chart.getAttribute('data-chart-kind'), 'donut');
  await chart.locator('canvas').waitFor();
  await showChartData();
  await chartValue('완료', '100').waitFor();
  await screenshot('chart');
  stage = 'chart drilldown saved as a live table';
  await chartValue('완료', '100').click();
  await drilldown.getByRole('columnheader', { name: '금액', exact: true }).waitFor();
  await drilldown.getByRole('row').filter({ hasText: '알파 프로젝트' }).getByText('100', { exact: true }).waitFor();
  assert.equal(await drilldown.getByRole('button', { name: '베타 프로젝트', exact: true }).count(), 0);
  await screenshot('chart-drilldown');
  await drilldown.getByRole('button', { name: t('dbx.chart.saveRows'), exact: true }).click();
  const savedTable = page.getByRole('tab', { name: t('dbx.chart.drilldownTable'), exact: true });
  await drilldown.waitFor({ state: 'hidden' });
  await savedTable.waitFor();
  assert.equal(await savedTable.getAttribute('aria-selected'), 'true');
  await alpha().waitFor();
  assert.equal(await page.locator('.qdb-table tbody tr[data-row-id="beta"]').count(), 0);
  const savedView = (await get()).views.find((entry) => entry.name === t('dbx.chart.drilldownTable'))!;
  assert.deepEqual(savedView.chartSlices, [{
    category: { propertyId: 'status', keys: ['value:"done"'] },
    measure: { propertyId: 'price', aggregation: 'sum' },
  }]);
  await mutate({ type: 'row.add', row: row('chart-match', '새 완료 항목', { status: 'done', price: 20 }) });
  await mutate({ type: 'row.add', row: row('chart-no-value', '값이 없는 완료 항목', { status: 'done' }) });
  await page.reload();
  await page.locator('tr[data-row-id="chart-match"]').waitFor();
  assert.equal(await page.locator('tr[data-row-id="chart-no-value"]').count(), 0);
  await mutate({ type: 'row.delete', id: 'chart-match' });
  await mutate({ type: 'row.delete', id: 'chart-no-value' });
  await page.locator('[data-database-tool="settings"]').click();
  await settings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await settings.getByText(t('dbx.chart.savedFilter'), { exact: true }).waitFor();
  await settings.getByRole('button', { name: t('dbx.chart.clearSavedFilter'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  assert.equal((await get()).views.find((entry) => entry.id === savedView.id)?.chartSlices?.length, 1);

  stage = 'chart drilldown linked into a document with a connected editor';
  const destination = await request<Page>(owner, '/api/pages', 'POST', {
    title: '연결된 주간 보고서', type: 'doc', scope: 'personal',
  });
  const peer = await owner.newPage();
  peer.on('pageerror', (error) => errors.push(error.message));
  await peer.goto(`${origin}/${destination.id}`);
  const peerBody = peer.locator('.quilt-editable[contenteditable="true"]').first();
  await peerBody.waitFor();
  assert.equal(await peer.locator('.page-starter').count(), 0);
  await peerBody.fill('연결하기 전에 작성한 본문');

  await page.reload();
  await page.getByRole('tab', { name: names.chart, exact: true }).click();
  await showChartData();
  await chartValue('완료', '100').click();
  await drilldown.getByRole('button', { name: t('dbx.link.saveToPage'), exact: true }).click();
  await drilldown.getByRole('searchbox', { name: t('dbx.link.searchPages'), exact: true }).fill('주간 보고서');
  await drilldown.getByRole('button', { name: destination.title, exact: true }).click();
  await page.waitForURL((url) => url.pathname === `/${destination.id}` && url.hash.startsWith('#linked-'));
  const linked = page.locator('.quilt-linked-database');
  const linkedPrice = linked.locator('tr[data-row-id="alpha"] td[data-property-id="price"]');
  await linkedPrice.getByText('100', { exact: true }).waitFor();
  assert.equal(await linked.locator('tr[data-row-id="beta"]').count(), 0);
  await page.locator('.quilt-editable').filter({ hasText: '연결하기 전에 작성한 본문' }).waitFor();
  await peer.locator('.quilt-linked-database').waitFor();
  await peerBody.fill('연결한 뒤에도 본문을 계속 편집');
  await page.locator('.quilt-editable').filter({ hasText: '연결한 뒤에도 본문을 계속 편집' }).waitFor();
  assert.equal((await get()).views.length, 8);

  await mutate({ type: 'row.add', row: row('linked-new', '연결된 보기의 새 행', { status: 'done', price: 10 }) });
  await linked.locator('tr[data-row-id="linked-new"]').waitFor();
  const mutation = page.waitForResponse((response) => response.url().endsWith(`${endpoint}/mutate`) &&
    response.request().postDataJSON()?.type === 'row.update');
  await linkedPrice.click();
  const linkedInput = linkedPrice.getByRole('textbox', { name: '금액', exact: true });
  await linkedInput.fill('107');
  await linkedInput.press('Enter');
  assert.equal((await mutation).status(), 200);
  assert.equal((await get()).rows.find((entry) => entry.id === 'alpha')?.cells.price, 107);
  await page.reload();
  await linkedPrice.getByText('107', { exact: true }).waitFor();
  await screenshot('linked-chart-rows');
  stage = 'linked chart rows in a published document';
  await request(owner, `/api/pages/${source.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const destinationDocument = await request<{ content: string }>(owner, `/api/pages/${destination.id}`);
  const destinationPublication = await request<{ publication: { slug: string } }>(owner,
    `/api/hosting/pages/${destination.id}/publication`, 'PUT', {
      title: destination.title, content: destinationDocument.content,
    });
  const docGuests = await browser.newContext({ locale: 'ko-KR' });
  const publishedDoc = await docGuests.newPage();
  await publishedDoc.goto(`${origin}/s/${destinationPublication.publication.slug}`);
  const frozenPrice = publishedDoc.locator('.qdb-snapshot tr[data-row-id="alpha"] td[data-property-id="price"]');
  await frozenPrice.getByText('107', { exact: true }).waitFor();
  assert.equal(await publishedDoc.locator('tr[data-row-id="beta"], .qdb-cell-trigger').count(), 0);
  await mutate({ type: 'row.update', id: 'alpha', cells: { price: 100 } });
  await mutate({ type: 'row.delete', id: 'linked-new' });
  await request(owner, `/api/pages/${source.id}/sharing`, 'PUT', { access: 'restricted', permission: 'view' });
  await publishedDoc.reload();
  await frozenPrice.getByText('107', { exact: true }).waitFor();
  await docGuests.close();
  await peer.close();

  stage = 'slash insertion and independent linked view filters and sorts';
  const documentBlocks = page.locator('.quilt-editable[contenteditable="true"]');
  await documentBlocks.nth(1).press('Enter');
  await documentBlocks.nth(2).fill('연결 보기 다음 본문');
  assert.equal((await documentBlocks.nth(1).innerText()).trim(), '');
  await documentBlocks.nth(1).press('/');
  const slashMenu = page.locator('.quilt-slash-menu');
  await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('linked');
  await slashMenu.getByRole('option', { name: t('dbx.link.insert'), exact: true }).click();
  const linkedPicker = page.getByRole('dialog', { name: t('dbx.link.insert'), exact: true });
  await linkedPicker.getByRole('searchbox', { name: t('dbx.link.searchDatabases') }).fill('예산');
  await linkedPicker.getByRole('button', { name: '예산', exact: true }).click();
  await linkedPicker.getByRole('button', {
    name: t('dbx.layout.table'), exact: true,
  }).click();
  await linkedPicker.waitFor({ state: 'hidden' });
  const linkedBudget = page.locator('.quilt-linked-database').filter({
    has: page.locator(`a[href="/${target.id}"]`),
  });
  const budgetRows = linkedBudget.locator('tr[data-row-id]');
  await budgetRows.first().waitFor();
  assert.deepEqual(await budgetRows.evaluateAll((rows) => rows.map((el) => el.getAttribute('data-row-id'))),
    ['budget-infra', 'budget-design']);
  assert.equal(await linkedBudget.evaluate((element) => {
    const nextText = Array.from(document.querySelectorAll('.quilt-editable'))
      .find((block) => block.textContent === '연결 보기 다음 본문');
    return !!nextText && Boolean(element.compareDocumentPosition(nextText) & Node.DOCUMENT_POSITION_FOLLOWING);
  }), true);
  const showBudgetSettings = async (tab: 'filters' | 'sorts') => {
    await linkedBudget.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await settings.getByRole('button', { name: t(`dbx.${tab}`), exact: true }).click();
  };
  await showBudgetSettings('filters');
  await settings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await settings.getByRole('combobox', { name: t('dbx.filterProperty'), exact: true }).selectOption('cost');
  await settings.getByRole('combobox', { name: t('dbx.condition'), exact: true }).selectOption('gt');
  await settings.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('49');
  await settings.locator('[data-view-settings-back]').click();
  await settings.getByRole('button', { name: t('dbx.sorts'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.addSort'), exact: true }).click();
  await settings.getByRole('combobox', { name: t('dbx.sortProperty'), exact: true }).selectOption('cost');
  await settings.getByRole('combobox', { name: t('dbx.direction'), exact: true }).selectOption('desc');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  await page.reload();
  await budgetRows.first().waitFor();
  assert.deepEqual(await budgetRows.evaluateAll((rows) => rows.map((el) => el.getAttribute('data-row-id'))),
    ['budget-design', 'budget-infra']);
  await showBudgetSettings('filters');
  await settings.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('70');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  assert.equal(await budgetRows.count(), 1);
  assert.equal(await budgetRows.first().getAttribute('data-row-id'), 'budget-design');
  const originalBudget = await request<DbData>(owner, `/api/database/${target.id}`);
  assert.deepEqual(originalBudget.views[0].filters, []);
  assert.deepEqual(originalBudget.views[0].sorts, []);
  await screenshot('linked-database-settings');

  stage = 'slash commands create new inline and full-page databases at the persisted text anchor';
  const slashCreatedDoc = await request<Page>(owner, '/api/pages', 'POST', {
    title: '문서 안에서 데이터베이스 만들기', type: 'doc', scope: 'personal',
  });
  const slashParentPath = `/${slashCreatedDoc.id}`;
  const slashParentApi = `/api/pages${slashParentPath}`;
  const slashDatabaseApi = `${slashParentApi}/database-block`;
  type SlashDocumentBlock = {
    id: string;
    type: string;
    props: { linkedViewId?: string; linkedDisplay?: string };
    content: Array<{ text: string }>;
    children: SlashDocumentBlock[];
  };
  const surroundingSlashBlocks = [
    ['inline-before', '인라인 표 앞에 남기는 문단'],
    ['inline-anchor', ''],
    ['inline-after', '인라인 표 다음에 남기는 문단'],
    ['full-before', '전체 페이지 링크 앞에 남기는 문단'],
    ['full-anchor', ''],
    ['full-after', '전체 페이지 링크 다음에 남기는 문단'],
  ] as const;
  await request(owner, `${slashParentApi}/content`, 'PUT', {
    content: JSON.stringify(surroundingSlashBlocks.map(([id, text]) => ({
      id, type: 'paragraph', props: {}, children: [],
      content: text ? [{ type: 'text', text, styles: {} }] : [],
    }))),
  });
  const slashAuthor = await newCommentBrowserPage(owner);
  const slashPeer = await newCommentBrowserPage(owner);
  await Promise.all([slashAuthor.goto(`${origin}${slashParentPath}`), slashPeer.goto(`${origin}${slashParentPath}`)]);
  const slashEditable = (anchorId: string) => slashAuthor.locator(`[data-block-id="${anchorId}"] .quilt-editable[contenteditable="true"]`);
  await slashEditable('inline-anchor').waitFor();
  await slashPeer.getByText('인라인 표 앞에 남기는 문단', { exact: true }).waitFor();
  assert.equal(await slashAuthor.locator('[data-sidebar-new-database], .page-starter, .quilt-linked-picker').count(), 0);
  type InsertedDatabase = { sourceId: string; linkId: string; blockId: string };
  const insertSlashDatabase = async (anchorId: string, mode: 'inline' | 'page', label: string) => {
    await slashAuthor.bringToFront();
    const textAnchor = slashEditable(anchorId);
    assert.equal((await textAnchor.innerText()).trim(), '');
    await textAnchor.press('/');
    await slashAuthor.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('database');
    const slashOptions = slashAuthor.locator('.quilt-slash-menu');
    await slashOptions.getByRole('option', { name: '데이터베이스 - 인라인', exact: true }).waitFor();
    await slashOptions.getByRole('option', { name: '데이터베이스 - 전체 페이지', exact: true }).waitFor();
    const [created] = await Promise.all([
      slashAuthor.waitForResponse((entry) => entry.url() === `${origin}${slashDatabaseApi}` && entry.request().method() === 'POST'),
      slashOptions.getByRole('option', { name: label, exact: true }).click(),
    ]);
    assert.equal(created.ok(), true, await created.text());
    const action = created.request().postDataJSON() as { id: string; anchorId: string; mode: string };
    assert.deepEqual(action, { id: action.id, anchorId, mode });
    assert.match(action.id, /^[\da-f-]{36}$/);
    const database = await created.json() as InsertedDatabase;
    assert.deepEqual(database, { sourceId: action.id, linkId: action.id, blockId: `linked_${action.id}` });
    await slashOptions.waitFor({ state: 'hidden' });
    assert.equal(await slashAuthor.locator('.quilt-linked-picker').count(), 0);
    const child = await request<Page>(owner, `/api/pages/${database.sourceId}`);
    assert.equal(child.type, 'database');
    assert.equal(child.parentId, slashCreatedDoc.id);
    assert.equal(child.workspaceId, workspace.id);
    assert.equal(child.scope, slashCreatedDoc.scope);
    const data = await request<DbData>(owner, `/api/database/${database.sourceId}`);
    assert.equal(data.views.find(({ id }) => id === data.defaultViewId)?.type, 'table');
    assert.deepEqual(data.rows, []);
    return { database, data };
  };
  const readSlashParent = async () => {
    const parent = await request<Page & { content: string }>(owner, slashParentApi);
    assert.equal(parent.type, 'doc');
    assert.equal(parent.workspaceId, workspace.id);
    return JSON.parse(parent.content) as SlashDocumentBlock[];
  };
  const assertSlashPlacement = (
    blocks: SlashDocumentBlock[], database: InsertedDatabase, mode: 'inline' | 'page',
    anchorPrefix = mode === 'inline' ? 'inline' : 'full',
  ) => {
    const index = blocks.findIndex(({ id }) => id === database.blockId);
    assert.ok(index > 0);
    assert.equal(blocks[index - 1].id, `${anchorPrefix}-before`);
    assert.equal(blocks[index + 1]?.id, `${anchorPrefix}-after`);
    assert.ok(!blocks.some(({ id }) => id === `${anchorPrefix}-anchor`));
    assert.equal(blocks[index].type, 'linkedDatabase');
    assert.equal(blocks[index].props.linkedViewId, database.linkId);
    assert.equal(blocks[index].props.linkedDisplay, mode === 'page' ? 'page' : undefined);
    for (const [id, text] of surroundingSlashBlocks.filter(([, text]) => text))
      assert.equal(blocks.find((block) => block.id === id)?.content.map((entry) => entry.text).join(''), text);
  };

  const { database: newInline, data: inlineData } = await insertSlashDatabase('inline-anchor', 'inline', '데이터베이스 - 인라인');
  assert.equal(new URL(slashAuthor.url()).pathname, slashParentPath);
  const inlineBlock = (current = slashAuthor) => current.locator(`[data-block-id="${newInline.blockId}"] .quilt-linked-database`);
  await inlineBlock().locator('.qdb-table').waitFor();
  await inlineBlock(slashPeer).locator('.qdb-table').waitFor();
  assertSlashPlacement(await readSlashParent(), newInline, 'inline');
  const inlineMutationApi = `/api/database/${newInline.sourceId}`;
  const inlineAdd = await groupAction('row.add', () => inlineBlock().locator('.qdb-new-row button').click(), slashAuthor, inlineMutationApi);
  assert.equal(inlineAdd.action.type, 'row.add');
  const inlineNewRowId = inlineAdd.action.row.id;
  const titleProperty = inlineData.schema.properties.find(({ type }) => type === 'title');
  assert.ok(titleProperty);
  const inlineTitleCell = inlineBlock().locator(`tr[data-row-id="${inlineNewRowId}"] td[data-property-id="${titleProperty.id}"]`);
  await inlineTitleCell.waitFor();
  const inlineTitleInput = inlineTitleCell.getByRole('textbox', { name: titleProperty.name, exact: true });
  if (!(await inlineTitleInput.isVisible())) await inlineTitleCell.click();
  const inlineSavedText = '인라인 데이터베이스에서 바로 작성한 항목';
  const inlineEdit = await groupAction('row.update', async () => {
    await inlineTitleInput.fill(inlineSavedText);
    await inlineTitleInput.press('Enter');
  }, slashAuthor, inlineMutationApi);
  assert.equal(inlineEdit.data.rows.find(({ id }) => id === inlineNewRowId)?.cells[titleProperty.id], inlineSavedText);
  await slashAuthor.reload();
  await inlineTitleCell.getByText(inlineSavedText, { exact: true }).waitFor();
  await screenshot('slash-new-inline-database', slashAuthor);

  const { database: newFullPage } = await insertSlashDatabase('full-anchor', 'page', '데이터베이스 - 전체 페이지');
  const fullDatabaseDisplayPath = `/${newFullPage.sourceId}?linkedView=${encodeURIComponent(newFullPage.linkId)}`;
  const sourcePath = `/${newFullPage.sourceId}`;
  const assertFullDatabase = async () => {
    await slashAuthor.waitForURL(`${origin}${sourcePath}`);
    const database = slashAuthor.locator('.qdb-page[data-database-history-surface]');
    await database.locator(':scope > .qdb-table-scroll .qdb-table').waitFor();
    await database.locator('.qdb-view-tab[aria-selected="true"]').waitFor();
    assert.equal(await database.locator('.quilt-linked-database').count(), 0);
    assert.equal(await database.locator('.qdb-page-heading .page-title').count(), 1);
  };
  await assertFullDatabase();
  assert.equal(await slashAuthor.locator('.document-page').count(), 0);
  const parentContent = await readSlashParent();
  assertSlashPlacement(parentContent, newInline, 'inline');
  assertSlashPlacement(parentContent, newFullPage, 'page');
  const fullPageReference = (current = slashAuthor, path = fullDatabaseDisplayPath) =>
    current.locator(`[data-block-id="${newFullPage.blockId}"]`).locator(
      `a[data-database-page-link][href="${path}"], [data-database-page-link] a[href="${path}"]`,
    );
  await fullPageReference(slashPeer, sourcePath).waitFor();
  await slashAuthor.goto(`${origin}${slashParentPath}`);
  await fullPageReference(slashAuthor, sourcePath).waitFor();
  assert.equal(await slashAuthor.locator(`[data-block-id="${newFullPage.blockId}"] .qdb-table`).count(), 0);
  await inlineTitleCell.getByText(inlineSavedText, { exact: true }).waitFor();
  await screenshot('slash-full-page-database-link', slashAuthor);
  await fullPageReference(slashAuthor, sourcePath).click();
  await assertFullDatabase();
  await slashAuthor.reload();
  await assertFullDatabase();
  await slashAuthor.goto(`${origin}${fullDatabaseDisplayPath}`);
  await assertFullDatabase();
  console.log('Verified: slash database commands create in-place inline tables and open a real linked child, preserving neighboring text and live parent peers');

  stage = 'block handle changes the display of an existing database without moving or recreating it';
  const displaySourceApi = `/api/database/${newFullPage.sourceId}`;
  const displayLinkApi = `/api/database/linked/${newFullPage.linkId}`;
  const savedDisplayViewName = '전환 후에도 유지되는 보기';
  const displayRows = [
    row('display-alpha', 'Alpha 유지 항목'),
    row('display-zulu', 'Zulu 유지 항목'),
  ];
  for (const entry of displayRows) await mutate({ type: 'row.add', row: entry }, newFullPage.sourceId);
  const readDisplayView = () => request<{ sourceId: string; data: DbData; viewRevision: string }>(owner, displayLinkApi);
  const initialDisplayView = await readDisplayView();
  const displayTitleProperty = initialDisplayView.data.schema.properties.find(({ type }) => type === 'title');
  assert.ok(displayTitleProperty);
  await request(owner, displayLinkApi, 'PATCH', {
    view: { ...initialDisplayView.data.views[0], name: savedDisplayViewName,
      sorts: [{ propertyId: displayTitleProperty.id, direction: 'desc' }] },
    viewRevision: initialDisplayView.viewRevision,
  });
  const configuredDisplayView = await readDisplayView();
  const configuredSource = await request<DbData>(owner, displaySourceApi);
  const childIds = () => db.sqlite.prepare('SELECT id FROM pages_meta WHERE parent_id=? ORDER BY id')
    .all(slashCreatedDoc.id).map(({ id }) => id);
  const originalChildIds = childIds();
  const originalParentBlocks = await readSlashParent();
  const sameDisplayBlock = (current = slashAuthor) => current.locator(`[data-block-id="${newFullPage.blockId}"]`);
  const convertedTable = (current = slashAuthor) => sameDisplayBlock(current).locator('.quilt-linked-database');
  const chooseBlockDisplay = async (name: string) => {
    await slashAuthor.bringToFront();
    await sameDisplayBlock().hover({ position: { x: 12, y: 12 } });
    await sameDisplayBlock().locator('.quilt-drag-handle.visible').click();
    const contextMenu = slashAuthor.locator('.quilt-context-menu');
    await contextMenu.getByRole('button', { name, exact: true }).click();
    await contextMenu.waitFor({ state: 'hidden' });
    assert.equal(new URL(slashAuthor.url()).pathname, slashParentPath);
  };
  const assertConvertedTable = async (current = slashAuthor) => {
    const table = convertedTable(current);
    await table.getByText(savedDisplayViewName, { exact: true }).waitFor();
    await table.locator('tr[data-row-id="display-alpha"]').getByText('Alpha 유지 항목', { exact: true }).waitFor();
    await table.locator('tr[data-row-id="display-zulu"]').getByText('Zulu 유지 항목', { exact: true }).waitFor();
    assert.deepEqual(await table.locator('tr[data-row-id]').evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-row-id'))),
      ['display-zulu', 'display-alpha']);
    assert.equal(await table.getByRole('link', { name: t('dbx.link.openSource'), exact: true }).getAttribute('href'),
      `/${newFullPage.sourceId}`);
    await fullPageReference(current).waitFor({ state: 'hidden' });
  };
  const assertUnchangedDatabase = async (display: 'inline' | 'page') => {
    const savedBlocks = await readSlashParent();
    assertSlashPlacement(savedBlocks, newInline, 'inline');
    assertSlashPlacement(savedBlocks, newFullPage, display, 'full');
    assert.deepEqual(savedBlocks.map(({ id }) => id), originalParentBlocks.map(({ id }) => id));
    assert.deepEqual(childIds(), originalChildIds);
    const linked = await readDisplayView();
    assert.equal(linked.sourceId, newFullPage.sourceId);
    assert.equal(linked.viewRevision, configuredDisplayView.viewRevision);
    assert.deepEqual(linked.data.views, configuredDisplayView.data.views);
    const sourceData = await request<DbData>(owner, displaySourceApi);
    assert.deepEqual(sourceData.rows, configuredSource.rows);
    assert.deepEqual(sourceData.views, configuredSource.views);
  };

  await slashAuthor.goto(`${origin}${slashParentPath}`);
  await fullPageReference().waitFor();
  await chooseBlockDisplay('인라인 데이터베이스로 전환');
  await assertConvertedTable();
  await assertConvertedTable(slashPeer);
  await assertUnchangedDatabase('inline');
  await slashAuthor.reload();
  await assertConvertedTable();
  await slashAuthor.locator('.document-presence[data-state="saved"]').waitFor();
  await screenshot('block-display-converted-inline', slashAuthor);
  await chooseBlockDisplay('페이지로 전환');
  await fullPageReference().waitFor();
  await fullPageReference(slashPeer).waitFor();
  assert.equal(await convertedTable().count(), 0);
  assert.equal(await convertedTable(slashPeer).count(), 0);
  await assertUnchangedDatabase('page');
  await slashAuthor.reload();
  await fullPageReference().waitFor();
  await slashAuthor.locator('.document-presence[data-state="saved"]').waitFor();
  await screenshot('block-display-converted-page', slashAuthor);
  await fullPageReference().click();
  await slashAuthor.waitForURL(`${origin}${fullDatabaseDisplayPath}`);
  const fullDisplay = slashAuthor.locator('.qdb-page');
  await fullDisplay.getByText(savedDisplayViewName, { exact: true }).waitFor();
  await fullDisplay.locator('tr[data-row-id="display-alpha"]').getByText('Alpha 유지 항목', { exact: true }).waitFor();
  await fullDisplay.locator('tr[data-row-id="display-zulu"]').getByText('Zulu 유지 항목', { exact: true }).waitFor();
  assert.deepEqual(await fullDisplay.locator('tr[data-row-id]').evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-row-id'))),
    ['display-zulu', 'display-alpha']);
  const linkedPageViewport = slashAuthor.viewportSize();
  assert.ok(linkedPageViewport);
  await slashAuthor.setViewportSize({ width: 390, height: 844 });
  const linkedPageNavigation = slashAuthor.getByRole('button', { name: t('dbx.navigation'), exact: true });
  const waitForLinkedSidebar = (open: boolean) => slashAuthor.waitForFunction((expectedOpen) => {
    const bounds = document.querySelector('.sidebar')?.getBoundingClientRect();
    return !!bounds && (expectedOpen ? bounds.left >= 0 : bounds.right <= 1);
  }, open);
  await waitForLinkedSidebar(false);
  assert.ok((await fullDisplay.boundingBox())!.width >= 380);
  assert.equal(await linkedPageNavigation.getAttribute('aria-expanded'), 'false');
  await linkedPageNavigation.click();
  await waitForLinkedSidebar(true);
  assert.equal(await linkedPageNavigation.getAttribute('aria-expanded'), 'true');
  await slashAuthor.keyboard.press('Escape');
  await waitForLinkedSidebar(false);
  assert.equal(await linkedPageNavigation.getAttribute('aria-expanded'), 'false');
  await screenshot('block-display-linked-page-narrow', slashAuthor);
  await slashAuthor.setViewportSize(linkedPageViewport);
  await slashAuthor.goto(`${origin}${slashParentPath}`);
  await fullPageReference().waitFor();
  await assertUnchangedDatabase('page');
  await Promise.all([slashAuthor.close(), slashPeer.close()]);
  console.log('Verified: block handle changes existing database display both ways, retaining linked view, rows, document order, live peers and reload');

  await page.goto(`${origin}/${source.id}`);
  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  console.log('Verified: all five chart types, durable group visibility, real drilldown cells and a saved live table');
  console.log('Verified: chart rows can be linked in another document while it is edited, including live source rows and cell changes');
  console.log('Verified: a slash command copies an existing view into the document and saves its own persisted filter and sort');

  stage = 'dark and narrow screenshots';
  await page.evaluate(() => localStorage.setItem('theme', 'dark'));
  await page.reload();
  await alpha().waitFor();
  await screenshot('table-dark');
  await page.getByRole('tab', { name: names.board, exact: true }).click();
  await screenshot('board-dark');
  await page.getByRole('tab', { name: names.calendar, exact: true }).click();
  await screenshot('calendar-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? Infinity) <= 1,
  );
  assert.ok(
    (await page.locator('.qdb-page').boundingBox())!.width >= 380,
    'Narrow database should use the full viewport',
  );
  const navigation = page.getByRole('button', { name: t('dbx.navigation'), exact: true });
  const topbar = await page.locator('.document-topbar').evaluate((element) => ({
    x: element.getBoundingClientRect().x,
    width: element.getBoundingClientRect().width,
    justifyContent: getComputedStyle(element).justifyContent,
    breadcrumbDisplay: getComputedStyle(element.querySelector('.document-topbar-breadcrumb')!)
      .display,
    navigationX: element.querySelector('.qdb-mobile-nav')!.getBoundingClientRect().x,
  }));
  assert.ok(topbar.navigationX <= 20, 'Mobile navigation button must stay at the left edge');
  console.log('Verified: narrow topbar bounds', topbar);
  await navigation.click();
  await page.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().left ?? -Infinity) >= 0,
  );
  assert.equal(await navigation.getAttribute('aria-expanded'), 'true');
  await screenshot('navigation-narrow');
  await page
    .getByRole('button', { name: t('dbx.closeNavigation'), exact: true })
    .click({ position: { x: 370, y: 100 } });
  await page.waitForFunction(
    () => (document.querySelector('.sidebar')?.getBoundingClientRect().right ?? Infinity) <= 1,
  );
  assert.equal(await navigation.getAttribute('aria-expanded'), 'false');
  await screenshot('calendar-narrow');
  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  await screenshot('table-narrow');
  await page.setViewportSize({ width: 1440, height: 1000 });

  stage = 'member and anonymous read-only guards';
  await request(owner, `/api/pages/${source.id}/sharing/people`, 'POST', {
    email: 'member@example.test',
    permission: 'view',
  });
  const viewer = await member.newPage();
  viewer.on('pageerror', (error) => errors.push(error.message));
  await viewer.goto(`${origin}/${source.id}`);
  await viewer.locator('.qdb-table tbody tr').first().waitFor();
  assert.equal(
    await viewer.locator('.qdb-table input,.qdb-table select,.qdb-row-actions').count(),
    0,
  );
  assert.equal(
    await viewer.getByRole('button', { name: t('dbx.addProperty'), exact: true }).count(),
    0,
  );
  assert.equal(
    (
      await member.request.post(`${origin}${endpoint}/mutate`, {
        headers: { 'X-Workspace-Id': workspace.id },
        data: { type: 'row.update', id: 'alpha', cells: { price: 999 } },
      })
    ).status(),
    403,
  );
  await viewer.locator('tr[data-row-id="alpha"] .qdb-open-row').click();
  await viewer
    .locator('.qdb-row-body')
    .getByText('본문 저장 및 복원 확인', { exact: true })
    .waitFor();
  assert.equal(await viewer.locator('.qdb-row-body [contenteditable="true"]').count(), 0);
  await screenshot('member-readonly', viewer);
  await viewer.goto(`${origin}/${materialized}`);
  const readOnlyProperties = viewer.locator('.document-page .qdb-row-properties');
  await readOnlyProperties.getByText('수량', { exact: true }).waitFor();
  assert.equal(await readOnlyProperties.locator('.qdb-cell-trigger').count(), 0);
  await request(owner, `/api/pages/${source.id}/sharing`, 'PUT', {
    access: 'link',
    permission: 'view',
  });
  const anonymousContext = await browser.newContext({ locale: 'ko-KR' }),
    anonymous = await anonymousContext.newPage();
  anonymous.on('pageerror', (error) => errors.push(error.message));
  await anonymous.goto(`${origin}/l/${source.id}`);
  await anonymous.locator('.qdb-table tbody tr').first().waitFor();
  assert.equal(
    await anonymous.locator('.qdb-table input,.qdb-table select,.qdb-row-actions').count(),
    0,
  );
  assert.equal(await anonymous.locator('.qdb-cell-choice-trigger').count(), 0);
  await screenshot('link-readonly', anonymous);
  stage = 'published database snapshot';
  const publishCurrent = async () => {
    const current = await get();
    return request<{ publication: { slug: string } }>(
      owner,
      `/api/hosting/pages/${source.id}/publication`,
      'PUT',
      { title: '공개 프로젝트', content: JSON.stringify(current) },
    );
  };
  const published = await publishCurrent(),
    slug = published.publication.slug;
  const publicationResponse = await anonymousContext.request.get(`${origin}/api/public/${slug}`);
  assert.equal(publicationResponse.ok(), true);
  const privatePublication = (await publicationResponse.json()) as {
    type: string;
    content: string;
  };
  assert.equal(privatePublication.type, 'database');
  const privateData = JSON.parse(privatePublication.content) as DbData;
  assert.equal(privateData.computed?.alpha?.[formulaId], 200);
  assert.notEqual(privateData.computed?.alpha?.budgetSum, 130);
  for (const hidden of ['인프라', '디자인', 'budget-infra', 'budget-design'])
    assert.equal(
      privatePublication.content.includes(hidden),
      false,
      `Private relation leaked: ${hidden}`,
    );
  await anonymous.goto(`${origin}/s/${slug}`);
  await anonymous.locator('.qdb-snapshot .qdb-table tbody tr').first().waitFor();
  assert.equal(await anonymous.locator('.qdb-snapshot .qdb-view-tabs button').count(), 8);
  const publishedAlpha = () => anonymous.locator('tr[data-row-id="alpha"]');
  assert.equal(
    await publishedAlpha()
      .locator('td')
      .nth(schema.findIndex((property) => property.id === formulaId))
      .innerText(),
    '200',
  );
  assert.equal((await anonymous.locator('.qdb-snapshot').innerText()).includes('인프라'), false);
  assert.equal(
    await anonymous
      .locator('.qdb-table input,.qdb-table select,.qdb-cell-choice-trigger,.qdb-row-actions')
      .count(),
    0,
  );
  await screenshot('publication-private-table', anonymous);
  await request(owner, `/api/pages/${target.id}/sharing`, 'PUT', {
    access: 'link',
    permission: 'view',
  });
  assert.equal((await publishCurrent()).publication.slug, slug);
  await anonymous.reload();
  await publishedAlpha().waitFor();
  assert.equal(
    await publishedAlpha()
      .locator('td')
      .nth(schema.findIndex((property) => property.id === 'budgetSum'))
      .innerText(),
    '130',
  );
  assert.ok((await publishedAlpha().innerText()).includes('인프라'));
  assert.ok((await publishedAlpha().innerText()).includes('디자인'));
  for (const type of ['board', 'gallery', 'list', 'calendar', 'timeline', 'chart'] as const) {
    await anonymous
      .locator('.qdb-view-tabs')
      .getByRole('button', { name: names[type], exact: true })
      .click();
    await anonymous.locator(`.qdb-${type}`).waitFor();
    assert.equal(
      await anonymous
        .locator(
          '.qdb-table input,.qdb-table select,.qdb-cell-choice-trigger,.qdb-row-actions,.qdb-timeline-resize,[contenteditable="true"]',
        )
        .count(),
      0,
    );
    if (type === 'board' || type === 'calendar') await screenshot(`publication-${type}`, anonymous);
  }
  assert.equal(await anonymous.getByRole('button', { name: t('dbx.chart.manageGroups'), exact: true }).count(), 0);
  await anonymous.locator('.qdb-chart-data summary').click();
  await anonymous.locator('tr[data-chart-category="완료"] button').click();
  const publishedDrilldown = anonymous.getByRole('dialog', { name: t('dbx.chart.drilldown'), exact: true });
  await publishedDrilldown.getByRole('row').filter({ hasText: '알파 프로젝트' }).waitFor();
  assert.equal(await publishedDrilldown.getByRole('button', { name: t('dbx.chart.saveRows'), exact: true }).count(), 0);
  await anonymous.keyboard.press('Escape');
  await anonymous.locator('.qdb-view-tabs')
    .getByRole('button', { name: t('dbx.chart.drilldownTable'), exact: true }).click();
  await publishedAlpha().waitFor();
  assert.equal(await anonymous.locator('tr[data-row-id="beta"]').count(), 0);
  console.log(
    'Verified: anonymous /s publication renders all seven layouts and saved chart rows; private related values are removed and editing stays disabled',
  );
  await anonymousContext.close();
  console.log(
    'Verified: view-only members and anonymous link viewers cannot edit cells; API independently rejects member mutations',
  );

  stage = 'database edit access request';
  const editAccessDatabase = await create('편집 권한 요청 데이터베이스');
  const editAccessPermissions = `/api/pages/${editAccessDatabase.id}/sharing/people`;
  const editAccessMutation = `/api/database/${editAccessDatabase.id}/mutate`;
  await request(owner, editAccessPermissions, 'POST', { email: 'member@example.test', permission: 'view' });
  await viewer.goto(`${origin}/${editAccessDatabase.id}`);
  await viewer.locator('.qdb-table').waitFor();
  const addApprovedRow = viewer.locator('.qdb-table .qdb-add-row');
  assert.equal(await addApprovedRow.count(), 0);
  await viewer.getByRole('button', { name: t('publish.share'), exact: true }).click();
  await viewer.locator('[data-edit-access-toggle]').click();
  const editAccessRequest = `${origin}/api/pages/${editAccessDatabase.id}/access-request?intent=edit`;
  const [submittedAccess] = await Promise.all([
    viewer.waitForResponse((response) => response.url() === editAccessRequest && response.request().method() === 'POST'),
    viewer.locator('[data-edit-access-submit]').click(),
  ]);
  assert.equal(submittedAccess.ok(), true, await submittedAccess.text());
  const { requestId } = await submittedAccess.json() as { requestId: string };
  assert.ok(requestId);
  await viewer.locator('[data-edit-access-status="pending"]').waitFor();
  assert.equal(await addApprovedRow.count(), 0);
  await request(owner, `/api/access-requests/${requestId}`, 'PATCH', { decision: 'approve' });
  await viewer.locator('[data-edit-access-status="accessible"]').waitFor();
  await viewer.keyboard.press('Escape');
  const [createdRow] = await Promise.all([
    viewer.waitForResponse((response) => response.url() === `${origin}${editAccessMutation}` &&
      response.request().method() === 'POST' && response.request().postDataJSON().type === 'row.add'),
    addApprovedRow.click(),
  ]);
  assert.equal(createdRow.ok(), true, await createdRow.text());
  const savedDatabase = await request<DbData>(owner, `/api/database/${editAccessDatabase.id}`);
  assert.equal(savedDatabase.rows.length, 1);
  console.log('Verified: database Share requests an approved edit role and enables an actual persisted row without reload');

  stage = 'database form builder and private response collection';
  const intake = await create('폼 검증');
  const intakeEndpoint = `/api/database/${intake.id}`;
  await mutate({ type: 'property.add', property: { id: 'score', name: '평점', type: 'number' } }, intake.id);
  await mutate({ type: 'property.add', property: { id: 'area', name: '관심 분야', type: 'multi_select', options: [
    { id: 'client', name: '클라이언트', color: 'default' }, { id: 'server', name: '서버', color: 'default' },
    { id: 'deployment', name: '배포', color: 'default' },
  ] } }, intake.id);
  await mutate({ type: 'property.add', property: { id: 'reviewState', name: '검토 상태', type: 'status' } }, intake.id);
  await page.goto(`${origin}/${intake.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  const formSettings = page.locator('dialog.qdb-settings');
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByText(t('dbx.form.chooseInitialQuestions'), { exact: true }).waitFor();
  await formSettings.getByRole('button', { name: t('dbx.form.generateQuestions', { count: '2' }), exact: true }).click();
  const formEditor = page.locator('.qdb-form-editor');
  await formEditor.getByLabel(t('dbx.form.questionLabel'), { exact: true }).first().waitFor();
  assert.equal(await formEditor.getByLabel(t('dbx.form.questionLabel'), { exact: true }).count(), 3);
  assert.equal(await formEditor.getByText('검토 상태', { exact: true }).count(), 0);
  await formEditor.getByLabel(t('dbx.form.title'), { exact: true }).fill('워크스페이스 설문');
  await formEditor.getByLabel(t('dbx.form.questionLabel'), { exact: true }).first().fill('요청 제목');
  await formEditor.getByLabel(t('dbx.form.required'), { exact: true }).first().check();
  const choiceSettings = formEditor.locator('.qdb-form-question-card').filter({ hasText: '관심 분야' });
  await choiceSettings.getByRole('textbox', { name: t('dbx.form.optionName', { count: '2' }), exact: true }).fill('백엔드');
  await choiceSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await choiceSettings.getByLabel(t('dbx.form.questionDescription'), { exact: true }).fill('개발하고 싶은 영역을 선택해 주세요.');
  const maxFormChoices = choiceSettings.getByRole('spinbutton', { name: t('dbx.form.choiceLimit'), exact: true });
  await maxFormChoices.fill('2');
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await formEditor.getByRole('heading', { name: '워크스페이스 설문' }).waitFor();
  assert.equal(await formEditor.getByRole('button', { name: t('dbx.form.submit'), exact: true }).isDisabled(), true);
  const previewChoices = formEditor.getByRole('group', { name: '관심 분야' });
  await previewChoices.getByRole('checkbox', { name: '클라이언트', exact: true }).check();
  await previewChoices.getByRole('checkbox', { name: '백엔드', exact: true }).check();
  assert.equal(await previewChoices.getByRole('checkbox', { name: '배포', exact: true }).isDisabled(), true);
  await previewChoices.getByRole('checkbox', { name: '클라이언트', exact: true }).uncheck();
  assert.equal(await previewChoices.getByRole('checkbox', { name: '배포', exact: true }).isEnabled(), true);
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await choiceSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  const displayFormChoices = choiceSettings.getByLabel(t('dbx.form.choiceDisplay'), { exact: true });
  await displayFormChoices.selectOption('dropdown');
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await previewChoices.locator('summary').click();
  const nestedChoice = previewChoices.getByRole('checkbox', { name: '백엔드', exact: true });
  await nestedChoice.check();
  await nestedChoice.press('Escape');
  assert.equal(await previewChoices.locator('details').getAttribute('open'), null);
  assert.equal(await previewChoices.locator('summary').innerText(), '백엔드');
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await choiceSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await displayFormChoices.selectOption('list');
  await maxFormChoices.fill('1');
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  const firstRadio = previewChoices.getByRole('radio', { name: '클라이언트', exact: true });
  await firstRadio.check();
  await previewChoices.getByRole('radio', { name: '백엔드', exact: true }).check();
  assert.equal(await firstRadio.isChecked(), false);
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await choiceSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await displayFormChoices.selectOption('dropdown');
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await formEditor.getByLabel(t('dbx.form.newQuestionName'), { exact: true }).fill('요청 상세');
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  const detailsPreview = formEditor.getByRole('textbox', { name: '요청 상세', exact: true });
  assert.equal(await detailsPreview.evaluate((element) => element.tagName), 'INPUT');
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  const detailsSettings = formEditor.locator('.qdb-form-question-card').filter({ hasText: '요청 상세' });
  await detailsSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await detailsSettings.getByRole('checkbox', { name: t('dbx.form.longAnswer'), exact: true }).check();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  assert.equal(await detailsPreview.evaluate((element) => element.tagName), 'TEXTAREA');
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await detailsSettings.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await detailsSettings.getByRole('button', { name: t('dbx.form.duplicateQuestion'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  assert.deepEqual(await detailsPreview.evaluateAll((elements) => elements.map(({ tagName }) => tagName)), ['TEXTAREA', 'TEXTAREA']);
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await formEditor.getByLabel(t('dbx.form.newQuestionName'), { exact: true }).fill('자료 종류');
  await formEditor.getByRole('combobox', { name: t('dbx.form.newQuestionType'), exact: true }).selectOption('multi_select');
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  const materialQuestion = formEditor.locator('.qdb-form-question-card').filter({ hasText: '자료 종류' });
  for (const [index, label] of ['문서', '실습'].entries()) {
    await materialQuestion.getByRole('button', { name: t('dbx.form.addOption'), exact: true }).click();
    await materialQuestion.getByRole('textbox', { name: t('dbx.form.optionName', { count: String(index + 1) }), exact: true }).fill(label);
  }
  await materialQuestion.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await materialQuestion.getByLabel(t('dbx.form.syncPropertyName'), { exact: true }).uncheck();
  await materialQuestion.getByLabel(t('dbx.form.questionLabel'), { exact: true }).fill('선호하는 자료');
  await materialQuestion.getByRole('button', { name: t('dbx.form.duplicateQuestion'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  const shareDialog = page.getByRole('dialog', { name: t('dbx.form.share'), exact: true });
  const audience = shareDialog.getByLabel(t('dbx.form.audience'), { exact: true });
  const updateFormSharing = async (change: () => Promise<unknown>) => {
    const [saved] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/sharing') && response.request().method() === 'PUT'),
      change(),
    ]);
    assert.equal(saved.ok(), true, await saved.text());
    await shareDialog.and(page.locator('[aria-busy="false"]')).waitFor();
  };
  const formLink = shareDialog.getByRole('link', { name: t('dbx.form.open'), exact: true });
  await formLink.waitFor();
  const responsePath = await formLink.getAttribute('href');
  assert.ok(responsePath?.startsWith(`/forms/${intake.id}/`));
  assert.equal((await member.request.get(`${origin}${intakeEndpoint}`)).status(), 403);
  await viewer.goto(`${origin}${responsePath}`);
  await viewer.getByRole('heading', { name: '워크스페이스 설문' }).waitFor();
  await viewer.getByText(t('dbx.form.namedResponse', { name: 'Member' }), { exact: true }).waitFor();
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  assert.equal(await viewer.locator('input:invalid').count(), 1);
  await viewer.getByRole('textbox', { name: '요청 제목' }).fill('응답 한 건');
  await viewer.getByRole('spinbutton', { name: '평점' }).fill('0');
  await viewer.getByRole('combobox', { name: '관심 분야', exact: true }).selectOption('server');
  await viewer.getByText('개발하고 싶은 영역을 선택해 주세요.', { exact: true }).waitFor();
  const detailResponses = viewer.getByRole('textbox', { name: '요청 상세', exact: true });
  await detailResponses.first().fill('신규 속성으로 저장\n두 번째 줄');
  await detailResponses.last().fill('복제 질문의 답변\n다음 줄');
  const materialResponses = viewer.getByRole('group', { name: '선호하는 자료', exact: true });
  await materialResponses.first().getByRole('checkbox', { name: '실습', exact: true }).check();
  await materialResponses.last().getByRole('checkbox', { name: '문서', exact: true }).check();
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted')).waitFor();
  const submitted = await request<DbData>(owner, intakeEndpoint);
  assert.equal(submitted.rows.length, 1);
  const detailProperty = submitted.schema.properties.find(({ name }) => name === '요청 상세');
  const clonedDetails = submitted.schema.properties.find(({ name }) => name === '요청 상세 (1)');
  const materialProperty = submitted.schema.properties.find(({ name }) => name === '자료 종류');
  const clonedMaterials = submitted.schema.properties.find(({ name }) => name === '자료 종류 (1)');
  const labOption = materialProperty?.options?.find(({ name }) => name === '실습');
  const clonedDocument = clonedMaterials?.options?.find(({ name }) => name === '문서');
  assert.ok(detailProperty && clonedDetails);
  assert.ok(materialProperty && labOption && clonedMaterials && clonedDocument);
  assert.ok(!materialProperty.options?.some(({ id }) => id === clonedDocument.id));
  assert.equal(submitted.schema.properties.find(({ id }) => id === 'title')?.name, '요청 제목');
  assert.equal(submitted.schema.properties.find(({ id }) => id === 'area')?.options?.find(({ id }) => id === 'server')?.name, '백엔드');
  assert.deepEqual(submitted.rows[0].cells, { title: '응답 한 건', score: 0, area: ['server'],
    [detailProperty.id]: '신규 속성으로 저장\n두 번째 줄', [clonedDetails.id]: '복제 질문의 답변\n다음 줄',
    [materialProperty.id]: [labOption.id], [clonedMaterials.id]: [clonedDocument.id] });
  await page.reload();
  await formEditor.getByLabel(t('dbx.form.title'), { exact: true }).waitFor();
  assert.equal(await formEditor.getByLabel(t('dbx.form.title'), { exact: true }).inputValue(), '워크스페이스 설문');
  assert.equal(await materialQuestion.first().getByLabel(t('dbx.form.questionLabel'), { exact: true }).inputValue(), '선호하는 자료');
  console.log('Verified: form question formats, preview, independent copies of text and choice questions, and persisted responses');

  stage = 'workspace form anonymity and identity changes';
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  const anonymousToggle = shareDialog.getByRole('switch', { name: t('dbx.form.anonymousResponses'), exact: true });
  await anonymousToggle.waitFor();
  const sharingUrl = `**${intakeEndpoint}/forms/*/sharing`;
  const sharingError = '공유 설정을 저장하지 못했습니다.';
  await page.route(sharingUrl, (route) => route.fulfill({ status: 409, json: { error: sharingError } }), { times: 1 });
  await anonymousToggle.check();
  await shareDialog.getByRole('alert').getByText(sharingError, { exact: true }).waitFor();
  assert.equal(await anonymousToggle.isChecked(), false);
  assert.equal(await formLink.getAttribute('href'), responsePath);

  let releaseSharing!: () => void;
  const sharingReleased = new Promise<void>((resolve) => { releaseSharing = resolve; });
  await page.route(sharingUrl, async (route) => {
    await sharingReleased;
    await route.continue();
  }, { times: 1 });
  try {
    await anonymousToggle.check();
    await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
    await shareDialog.waitFor({ state: 'hidden' });
    await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
    await shareDialog.getByRole('status').getByText(t('common.loading'), { exact: true }).waitFor();
  } finally {
    releaseSharing();
  }
  await anonymousToggle.and(shareDialog.getByRole('switch', { checked: true })).waitFor();
  await page.reload();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await anonymousToggle.and(shareDialog.getByRole('switch', { checked: true })).waitFor();
  await formLink.waitFor();
  assert.equal(await formLink.getAttribute('href'), responsePath);
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await formEditor.getByText(t('dbx.form.anonymous'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();

  await viewer.reload();
  await viewer.getByText(t('dbx.form.anonymous'), { exact: true }).waitFor();
  await viewer.getByRole('textbox', { name: '요청 제목' }).fill('팀 내부 익명 응답');
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted')).waitFor();
  const afterWorkspaceAnonymous = await request<DbData>(owner, intakeEndpoint);
  assert.equal(afterWorkspaceAnonymous.rows[1].cells.title, '팀 내부 익명 응답');
  assert.equal(afterWorkspaceAnonymous.rows[1].createdBy, undefined);
  assert.equal(afterWorkspaceAnonymous.rows[1].updatedBy, undefined);

  await viewer.getByRole('button', { name: t('dbx.form.submitAnother'), exact: true }).click();
  const retainedAnswer = viewer.getByRole('textbox', { name: '요청 제목' });
  await retainedAnswer.fill('표시 설정 확인 뒤 제출');
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await updateFormSharing(() => anonymousToggle.uncheck());
  await formLink.waitFor();
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('alert').getByText(t('dbx.form.identityChanged'), { exact: true }).waitFor();
  await viewer.getByText(t('dbx.form.namedResponse', { name: 'Member' }), { exact: true }).waitFor();
  assert.equal(await retainedAnswer.inputValue(), '표시 설정 확인 뒤 제출');
  assert.equal((await request<DbData>(owner, intakeEndpoint)).rows.length, 2);
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted')).waitFor();
  const afterIdentityConfirmation = await request<DbData>(owner, intakeEndpoint);
  assert.equal(afterIdentityConfirmation.rows[2].createdBy, 'member');
  console.log('Verified: signed-in forms may save anonymous rows; changing attribution prompts explicit resubmission and retains the answer');

  stage = 'anonymous public form sharing and revocation';
  await updateFormSharing(() => audience.selectOption('public'));
  await formLink.waitFor();
  const publicResponsePath = await formLink.getAttribute('href');
  assert.match(publicResponsePath ?? '', /^\/forms\/[0-9a-f-]+$/);
  assert.ok(!publicResponsePath?.includes(intake.id));
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  const formSettingsTrigger = formEditor.getByRole('button', { name: t('dbx.form.settings'), exact: true });
  const formSettingsPanel = page.getByRole('dialog', { name: t('dbx.form.settings'), exact: true });
  const submitSettings = formEditor.getByRole('group', { name: t('dbx.form.submitScreen'), exact: true });
  const openSubmitSettings = async () => {
    await formSettingsTrigger.click();
    await formSettingsPanel.getByRole('button', { name: t('dbx.form.submitScreen'), exact: true }).click();
    await submitSettings.waitFor();
  };
  await formSettingsTrigger.click();
  const formViewName = formSettingsPanel.getByRole('textbox', { name: t('dbx.form.viewName'), exact: true });
  await formViewName.fill('설문 작성 보기');
  await formViewName.press('Tab');
  await page.locator('.qdb-view-tabs').getByRole('tab', { name: '설문 작성 보기', exact: true }).waitFor();
  assert.equal(await formEditor.getByLabel(t('dbx.form.title'), { exact: true }).inputValue(), '워크스페이스 설문');
  await formSettingsPanel.getByRole('button', { name: t('dbx.form.submitScreen'), exact: true }).click();
  const emailCopy = submitSettings.getByRole('checkbox', { name: t('dbx.form.emailCopy'), exact: true });
  await emailCopy.click();
  await submitSettings.getByRole('checkbox', { name: t('dbx.form.emailCopy'), checked: true }).waitFor();
  const customSubmit = '의견 보내기';
  const confirmationTitle = '의견을 받았습니다';
  const confirmationBody = '응답해 주셔서 감사합니다.\n다음 회의에서 검토할게요.';
  await submitSettings.getByLabel(t('dbx.form.submitButtonText'), { exact: true }).fill(customSubmit);
  await submitSettings.getByRole('combobox', { name: t('dbx.form.submitButtonColor'), exact: true }).selectOption('purple');
  await submitSettings.getByLabel(t('dbx.form.confirmationTitle'), { exact: true }).fill(confirmationTitle);
  await submitSettings.getByLabel(t('dbx.form.confirmationBody'), { exact: true }).fill(confirmationBody);
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  const previewSubmit = formEditor.getByRole('button', { name: customSubmit, exact: true });
  assert.equal(await previewSubmit.isDisabled(), true);
  assert.equal(await previewSubmit.getAttribute('data-color'), 'purple');
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await openSubmitSettings();
  await submitSettings.getByRole('checkbox', { name: t('dbx.form.emailCopy'), checked: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  const formVisitor = await browser.newPage({ locale: 'ko-KR' });
  await formVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await formVisitor.goto(`${origin}${publicResponsePath}`);
  await formVisitor.getByRole('heading', { name: '워크스페이스 설문', exact: true }).waitFor();
  await formVisitor.getByText(t('dbx.form.anonymous'), { exact: true }).waitFor();
  await formVisitor.getByRole('textbox', { name: '요청 제목' }).fill('외부 사용자의 응답');
  const publicSubmit = formVisitor.getByRole('button', { name: customSubmit, exact: true });
  assert.equal(await publicSubmit.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgb(115, 71, 157)');
  await publicSubmit.click();
  const confirmation = formVisitor.getByRole('status');
  await confirmation.getByRole('heading', { name: confirmationTitle, exact: true }).waitFor();
  assert.equal(await confirmation.locator('p').textContent(), confirmationBody);
  const afterPublic = await request<DbData>(owner, intakeEndpoint);
  assert.equal(afterPublic.views.find(({ type }) => type === 'form')?.name, '설문 작성 보기');
  assert.equal(afterPublic.rows.length, 4);
  assert.equal(afterPublic.rows[3].cells.title, '외부 사용자의 응답');
  assert.equal(afterPublic.rows[3].createdBy, undefined);
  const queuedCopies = db.sqlite.prepare('SELECT recipient,body FROM database_form_email_outbox').all();
  assert.deepEqual(queuedCopies.map(({ recipient }) => recipient), ['owner@example.test']);
  assert.ok(String(queuedCopies[0].body).includes('외부 사용자의 응답'));
  await openSubmitSettings();
  await emailCopy.click();
  await submitSettings.getByRole('checkbox', { name: t('dbx.form.emailCopy'), checked: false }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await updateFormSharing(() => audience.selectOption('closed'));
  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await shareDialog.getByRole('button', { name: t('dbx.form.copyLink'), exact: true }).click();
  await shareDialog.getByText(t('dbx.form.copied'), { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${origin}${responsePath}`);
  await formVisitor.reload();
  await formVisitor.getByRole('alert').getByText(t('dbx.form.unavailable')).waitFor();
  console.log('Verified: public form links use the saved submit label, color and confirmation, accept anonymous responses, and close independently');

  stage = 'confirm deletion of a form view while keeping submitted rows';
  await updateFormSharing(() => audience.selectOption('public'));
  const deletionResponsePath = await formLink.getAttribute('href');
  assert.ok(deletionResponsePath && deletionResponsePath !== publicResponsePath);
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await formVisitor.goto(`${origin}${deletionResponsePath}`);
  await formVisitor.getByRole('textbox', { name: '요청 제목', exact: true }).waitFor();
  const intakeView = afterPublic.views.find(({ type }) => type === 'form')!;
  const intakeFormTab = page.locator('.qdb-view-tabs').getByRole('tab', { name: intakeView.name, exact: true });
  const intakeViewMenu = page.locator('.qdb-view-menu');
  stage = 'duplicating a public form creates a workspace form with a separate link';
  await intakeFormTab.click();
  await intakeViewMenu.getByRole('menuitem', { name: t('dbx.viewMenu.duplicate'), exact: true }).click();
  const copiedFormTab = page.locator('.qdb-view-tabs').getByRole('tab', { name: `${intakeView.name} (1)`, exact: true });
  await copiedFormTab.and(page.locator('[aria-selected="true"]')).waitFor();
  await formSettingsPanel.waitFor();
  assert.equal(await formViewName.inputValue(), `${intakeView.name} (1)`);
  await formSettingsPanel.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  assert.equal(await formSettingsPanel.isVisible(), false);
  assert.equal(await formEditor.getByLabel(t('dbx.form.title'), { exact: true }).inputValue(), '워크스페이스 설문');
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await formLink.waitFor();
  assert.equal(await audience.inputValue(), 'workspace');
  const copyResponsePath = await formLink.getAttribute('href');
  assert.ok(copyResponsePath?.startsWith(`/forms/${intake.id}/`) && copyResponsePath !== responsePath);
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  assert.deepEqual((await request<DbData>(owner, intakeEndpoint)).rows, afterPublic.rows);
  await intakeFormTab.click();
  await copiedFormTab.click();
  await copiedFormTab.and(page.locator('[aria-selected="true"]')).waitFor();
  assert.equal(await formSettingsPanel.isVisible(), false);
  await intakeFormTab.click();
  await intakeFormTab.and(page.locator('[aria-selected="true"]')).waitFor();
  console.log('Verified: form duplication opens settings, retains the form content, and creates a separate workspace link without copying responses');

  stage = 'confirm deletion of a form view while keeping submitted rows';
  const formDeleteDialog = page.getByRole('dialog', {
    name: t('dbx.form.deleteViewTitle', { name: intakeView.name }), exact: true,
  });
  const deleteFormDescription = formDeleteDialog.getByText(t('dbx.form.deleteViewDescription'), { exact: true });
  await intakeFormTab.click();
  await intakeViewMenu.getByRole('menuitem', { name: t('dbx.viewMenu.delete'), exact: true }).click();
  await deleteFormDescription.waitFor();
  await formDeleteDialog.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await intakeFormTab.waitFor();
  await formVisitor.reload();
  await formVisitor.getByRole('textbox', { name: '요청 제목', exact: true }).waitFor();

  await intakeFormTab.click();
  await intakeViewMenu.getByRole('menuitem', { name: t('dbx.viewMenu.edit'), exact: true }).click();
  const intakeViewSettings = page.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  await intakeViewSettings.getByRole('button', { name: t('dbx.deleteView'), exact: true }).click();
  await deleteFormDescription.waitFor();
  await formDeleteDialog.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await intakeViewSettings.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await formSettingsTrigger.click();
  await formSettingsPanel.getByRole('button', { name: t('dbx.form.deleteViewConfirm'), exact: true }).click();
  await deleteFormDescription.waitFor();
  await formDeleteDialog.getByRole('button', { name: t('dbx.form.deleteViewConfirm'), exact: true }).click();
  await formDeleteDialog.waitFor({ state: 'detached' });
  await intakeFormTab.waitFor({ state: 'detached' });
  await page.locator('.qdb-page').getByText('외부 사용자의 응답', { exact: true }).waitFor();
  const afterFormDeletion = await request<DbData>(owner, intakeEndpoint);
  assert.deepEqual(afterFormDeletion.rows, afterPublic.rows);
  assert.ok(!afterFormDeletion.views.some(({ id }) => id === intakeView.id));
  await formVisitor.reload();
  await formVisitor.getByRole('alert').getByText(t('dbx.form.unavailable')).waitFor();
  await formVisitor.close();
  console.log('Verified: form deletion explains response retention, supports cancellation, and retires the link when confirmed');

  stage = 'submission pages have independent read and edit access';
  const submissionsDb = await create('제출물 사용 권한');
  const submissionsEndpoint = `/api/database/${submissionsDb.id}`;
  await mutate({ type: 'property.add', property: { id: 'answer', name: '자기 답변', type: 'text' } }, submissionsDb.id);
  await mutate({ type: 'property.add', property: { id: 'attachment', name: '첨부 파일', type: 'file' } }, submissionsDb.id);
  await page.goto(`${origin}/${submissionsDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.form.generateQuestions', { count: '2' }), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  const submissionAccess = shareDialog.getByRole('combobox', { name: t('dbx.form.submissionAccess'), exact: true });
  await submissionAccess.waitFor();
  const permissionLabels = await submissionAccess.getByRole('option').allTextContents();
  assert.deepEqual(permissionLabels, ['none', 'view', 'comment', 'edit', 'full'].map((role) => t(`dbx.form.submissionAccess.${role}`)));
  const submissionPage = viewer.getByRole('region', { name: t('dbx.form.submissionAnswers'), exact: true });
  const ownResponse = viewer.getByRole('link', { name: t('dbx.form.viewSubmission'), exact: true });
  for (const role of ['view', 'edit'] as const) {
    await updateFormSharing(() => submissionAccess.selectOption(role));
    if (role === 'view') {
      await updateFormSharing(() => anonymousToggle.check());
      assert.equal(await submissionAccess.isDisabled(), true);
      assert.equal(await submissionAccess.inputValue(), 'none');
      await updateFormSharing(() => anonymousToggle.uncheck());
      assert.equal(await submissionAccess.inputValue(), role);
    }
    const href = await formLink.getAttribute('href');
    await viewer.goto(`${origin}${href}`);
    const title = `제출물 ${role}`;
    await viewer.getByRole('textbox', { name: '제목', exact: true }).fill(title);
    await viewer.getByRole('textbox', { name: '자기 답변', exact: true }).fill('처음 보낸 답변');
    await viewer.locator('input[type=file]').setInputFiles({
      name: '처음 파일.txt', mimeType: 'text/plain', buffer: Buffer.from('Original submission attachment'),
    });
    await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
    await ownResponse.click();
    await submissionPage.waitFor();
    await submissionPage.getByRole('link', { name: '처음 파일.txt', exact: true }).waitFor();
    if (role === 'view') {
      await submissionPage.getByText('처음 보낸 답변', { exact: true }).waitFor();
      assert.equal(await submissionPage.getByRole('textbox').count(), 0);
      assert.equal(await submissionPage.locator('input[type=file]').count(), 0);
    } else {
      await submissionPage.getByRole('textbox', { name: '자기 답변', exact: true }).fill('수정한 답변');
      await submissionPage.getByRole('button', { name: t('dbx.form.removeAttachment', { name: '처음 파일.txt' }), exact: true }).click();
      await submissionPage.locator('input[type=file]').setInputFiles({
        name: '교체한 파일.txt', mimeType: 'text/plain', buffer: Buffer.from('Edited submission attachment'),
      });
      const [saved] = await Promise.all([
        viewer.waitForResponse((response) => response.url().includes('/database/submission-pages/') && response.request().method() === 'PUT'),
        submissionPage.getByRole('button', { name: t('dbx.save'), exact: true }).click(),
      ]);
      assert.equal(saved.ok(), true, await saved.text());
      await viewer.reload();
      assert.equal(await submissionPage.getByRole('textbox', { name: '자기 답변', exact: true }).inputValue(), '수정한 답변');
      const editedFile = submissionPage.getByRole('link', { name: '교체한 파일.txt', exact: true });
      const editedFileUrl = await editedFile.getAttribute('href');
      assert.ok(editedFileUrl);
      assert.equal(await (await member.request.get(`${origin}${editedFileUrl}`)).text(), 'Edited submission attachment');
      assert.equal(await submissionPage.getByRole('link', { name: '처음 파일.txt', exact: true }).count(), 0);
      const actual = await request<DbData>(owner, submissionsEndpoint);
      const row = actual.rows.find(({ cells }) => cells.title === title);
      assert.ok(row);
      assert.equal(row.cells.answer, '수정한 답변');
      const destination = await create('이동한 제출물');
      await mutate({ type: 'property.add', property: { id: 'moved-answer', name: '자기 답변', type: 'text' } }, destination.id);
      await request(owner, submissionsEndpoint + '/rows/move', 'POST', {
        rowIds: [row.id], destination: { kind: 'database', databaseId: destination.id },
      });
      await viewer.reload();
      await submissionPage.getByRole('textbox', { name: '자기 답변', exact: true }).waitFor();
      assert.equal(await submissionPage.getByRole('textbox', { name: '자기 답변', exact: true }).inputValue(), '수정한 답변');
      assert.equal(await editedFile.getAttribute('href'), editedFileUrl);
      assert.equal(await (await member.request.get(`${origin}${editedFileUrl}`)).text(), 'Edited submission attachment');
      assert.equal((await member.request.get(`${origin}/api/database/${destination.id}`)).status(), 403);
    }
    assert.equal((await member.request.get(`${origin}${submissionsEndpoint}`)).status(), 403);
  }
  console.log('Verified: scoped submission links distinguish read-only files from editable attachments and preserve them after a database move');

  stage = 'conditional follow-up questions in the editor, preview, and response link';
  const conditionalDb = await create('질문 분기');
  await mutate({ type: 'property.add', property: { id: 'topic', name: '요청 유형', type: 'multi_select',
    options: [{ id: 'design', name: '디자인', color: 'default' }, { id: 'other', name: '기타', color: 'default' }] } }, conditionalDb.id);
  await mutate({ type: 'property.add', property: { id: 'detail', name: '시안 설명', type: 'text' } }, conditionalDb.id);
  await page.goto(`${origin}/${conditionalDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.form.generateQuestions', { count: '2' }), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.addCondition', { option: '디자인' }), exact: true }).click();
  const designBranch = formEditor.getByRole('group', { name: t('dbx.form.conditionGroup', { option: '디자인' }), exact: true });
  await designBranch.getByRole('combobox', { name: t('dbx.form.selectFollowUp'), exact: true }).selectOption('detail');
  await designBranch.getByRole('checkbox', { name: t('dbx.form.required'), exact: true }).check();
  await designBranch.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await designBranch.getByRole('textbox', { name: t('dbx.form.newQuestionName'), exact: true }).fill('추가 참고');
  await designBranch.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  const previewDetail = formEditor.getByRole('textbox', { name: '시안 설명', exact: true });
  assert.equal(await previewDetail.count(), 0);
  await formEditor.getByRole('checkbox', { name: '디자인', exact: true }).check();
  await previewDetail.waitFor();
  await formEditor.getByRole('textbox', { name: '추가 참고', exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await formLink.waitFor();
  await viewer.goto(`${origin}${await formLink.getAttribute('href')}`);
  const detailResponse = viewer.getByRole('textbox', { name: '시안 설명', exact: true });
  await viewer.getByRole('checkbox', { name: '디자인', exact: true }).check();
  assert.equal(await detailResponse.getAttribute('required'), '');
  await detailResponse.fill('선택에서 제외될 답변');
  await viewer.getByRole('checkbox', { name: '기타', exact: true }).check();
  await viewer.getByRole('checkbox', { name: '디자인', exact: true }).uncheck();
  await detailResponse.waitFor({ state: 'detached' });
  await viewer.getByRole('textbox', { name: '제목', exact: true }).fill('기타 요청');
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted')).waitFor();
  const savedConditional = await request<DbData>(owner, `/api/database/${conditionalDb.id}`);
  assert.deepEqual(savedConditional.rows.map(({ cells }) => cells), [{ title: '기타 요청', topic: ['other'] }]);
  console.log('Verified: authored and existing follow-up questions, conditional preview, and omission of hidden answers');

  stage = 'public form attachments save bytes and remain private to authorized readers';
  const fileDb = await create('첨부 양식');
  await page.goto(`${origin}/${fileDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  await formEditor.getByLabel(t('dbx.form.newQuestionName'), { exact: true }).fill('첨부 자료');
  await formEditor.getByRole('combobox', { name: t('dbx.form.newQuestionType'), exact: true }).selectOption('file');
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  const attachmentQuestion = formEditor.locator('.qdb-form-question-card').filter({ hasText: '첨부 자료' });
  await attachmentQuestion.getByRole('checkbox', { name: t('dbx.form.required'), exact: true }).check();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await updateFormSharing(() => audience.selectOption('public'));
  await formLink.waitFor();
  const attachmentVisitor = await browser.newPage({ locale: 'ko-KR' });
  await attachmentVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await attachmentVisitor.goto(`${origin}${await formLink.getAttribute('href')}`);
  const submitAttachment = attachmentVisitor.getByRole('button', { name: t('dbx.form.submit'), exact: true });
  await submitAttachment.click();
  await attachmentVisitor.getByRole('alert').waitFor();
  await attachmentVisitor.locator('input[type=file]').setInputFiles([
    { name: '견적서.txt', mimeType: 'text/plain', buffer: Buffer.from('First document') },
    { name: '참고.txt', mimeType: 'text/plain', buffer: Buffer.from('Second document') },
    { name: '빼기.txt', mimeType: 'text/plain', buffer: Buffer.from('Not submitted') },
  ]);
  await attachmentVisitor.getByRole('button', { name: t('dbx.form.removeAttachment', { name: '빼기.txt' }), exact: true }).click();
  await submitAttachment.click();
  await attachmentVisitor.getByRole('status').getByText(t('dbx.form.submitted')).waitFor();
  const savedFiles = await request<DbData>(owner, `/api/database/${fileDb.id}`);
  const fileProperty = savedFiles.schema.properties.find(({ type }) => type === 'file')!;
  const uploadedUrls = savedFiles.rows[0]?.cells[fileProperty.id] as string[];
  assert.equal(uploadedUrls.length, 2);
  for (const [index, expected] of ['First document', 'Second document'].entries()) {
    const stored = await owner.request.get(`${origin}${uploadedUrls[index]}`);
    assert.equal(await stored.text(), expected);
    assert.equal((await attachmentVisitor.request.get(`${origin}${uploadedUrls[index]}`)).status(), 404);
  }
  await attachmentVisitor.close();
  console.log('Verified: anonymous file selection, removal, persisted attachment bytes, and protected downloads');

  stage = 'workspace form people search and public question exclusion';
  const peopleFormDb = await create('담당자 양식');
  await page.goto(`${origin}/${peopleFormDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await formEditor.getByLabel(t('dbx.form.questionLabel'), { exact: true }).first().fill('요청 이름');
  const createPersonQuestion = formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true });
  await createPersonQuestion.click();
  await formEditor.getByLabel(t('dbx.form.newQuestionName'), { exact: true }).fill('응답 담당자');
  await formEditor.getByRole('combobox', { name: t('dbx.form.newQuestionType'), exact: true }).selectOption('person');
  await createPersonQuestion.click();
  const personQuestion = formEditor.locator('.qdb-form-question-card').filter({ hasText: '응답 담당자' });
  await personQuestion.getByRole('checkbox', { name: t('dbx.form.required'), exact: true }).check();
  await personQuestion.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await personQuestion.getByRole('spinbutton', { name: t('dbx.form.choiceLimit'), exact: true }).fill('1');
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await formLink.waitFor();
  await viewer.goto(`${origin}${await formLink.getAttribute('href')}`);
  await viewer.getByRole('textbox', { name: '요청 이름', exact: true }).fill('담당자 배정');
  await viewer.getByText(t('dbx.form.chooseUpTo', { count: '1' }), { exact: true }).waitFor();
  await viewer.locator('[data-form-reference="person"] summary').click();
  const peopleSearch = viewer.getByRole('textbox', { name: t('dbx.form.searchPeople'), exact: true });
  await peopleSearch.fill('OwN');
  await viewer.getByRole('checkbox', { name: 'Owner', exact: true }).check();
  assert.equal(await viewer.getByRole('checkbox', { name: 'Member', exact: true }).count(), 0);
  await peopleSearch.fill('Member');
  await viewer.getByRole('checkbox', { name: 'Member', exact: true }).check();
  await peopleSearch.press('Escape');
  await viewer.getByRole('button', { name: t('dbx.form.removeReference', { name: 'Member' }), exact: true }).waitFor();
  assert.equal(await viewer.getByRole('button', { name: t('dbx.form.removeReference', { name: 'Owner' }), exact: true }).count(), 0);
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  const peopleData = await request<DbData>(owner, `/api/database/${peopleFormDb.id}`);
  const personProperty = peopleData.schema.properties.find(({ type }) => type === 'person')!;
  assert.deepEqual(peopleData.rows[0].cells[personProperty.id], ['member']);
  await audience.selectOption('public');
  const exclusion = shareDialog.getByRole('alert');
  await exclusion.getByText(t('dbx.form.publicExcluded'), { exact: true }).waitFor();
  await exclusion.getByText('응답 담당자', { exact: true }).waitFor();
  await exclusion.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  assert.equal(await audience.inputValue(), 'workspace');
  await audience.selectOption('public');
  await updateFormSharing(() => exclusion.getByRole('button', { name: t('dbx.form.confirmPublic'), exact: true }).click());
  await formLink.and(page.locator(`a[href^="/forms/"]:not([href*="${peopleFormDb.id}"])`)).waitFor();
  const publicPeoplePath = await formLink.getAttribute('href');
  assert.match(publicPeoplePath ?? '', /^\/forms\/[0-9a-f-]+$/);
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await personQuestion.getByText(t('dbx.form.publicPersonHidden'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await formEditor.getByRole('textbox', { name: '요청 이름', exact: true }).waitFor();
  assert.equal(await formEditor.getByText('응답 담당자', { exact: true }).count(), 0);
  const noPeopleVisitor = await browser.newPage({ locale: 'ko-KR' });
  await noPeopleVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await noPeopleVisitor.goto(`${origin}${publicPeoplePath}`);
  await noPeopleVisitor.getByRole('textbox', { name: '요청 이름', exact: true }).fill('외부 응답');
  assert.equal(await noPeopleVisitor.getByText('응답 담당자', { exact: true }).count(), 0);
  await noPeopleVisitor.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await noPeopleVisitor.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  await noPeopleVisitor.close();
  console.log('Verified: people search and single selection, disclosure confirmation, public preview, and anonymous submission');

  stage = 'start an existing database form with only its title question';
  const blankFormDb = await create('기존 속성으로 폼 만들기');
  const blankFormEndpoint = `/api/database/${blankFormDb.id}`;
  await mutate({ type: 'property.add', property: { id: 'notes', name: '기존 메모', type: 'text' } }, blankFormDb.id);
  await mutate({ type: 'property.add', property: { id: 'workflow', name: '기존 상태', type: 'status' } }, blankFormDb.id);
  const blankFormSeedDate = new Date().toISOString();
  const beforeBlankForm = await mutate({ type: 'row.add', row: { id: 'existing', cells: { title: '보관할 행', notes: '기존 답변' },
    createdAt: blankFormSeedDate, updatedAt: blankFormSeedDate } }, blankFormDb.id);
  await page.goto(`${origin}/${blankFormDb.id}`);
  async function showInitialQuestionChoices() {
    await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
    await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
    await formSettings.getByRole('button', { name: t('dbx.form.generateOneQuestion'), exact: true }).waitFor();
  }
  await showInitialQuestionChoices();
  await formSettings.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  const afterCancel = await request<DbData>(owner, blankFormEndpoint);
  assert.deepEqual(afterCancel.views, beforeBlankForm.views);
  await showInitialQuestionChoices();
  await formSettings.getByRole('button', { name: t('dbx.form.startFromScratch'), exact: true }).click();
  const blankQuestions = formEditor.getByLabel(t('dbx.form.questionLabel'), { exact: true });
  await blankQuestions.first().waitFor();
  assert.equal(await blankQuestions.count(), 1);
  const createdBlankForm = await request<DbData>(owner, blankFormEndpoint);
  const blankForm = createdBlankForm.views.find(({ type }) => type === 'form')!;
  assert.deepEqual(blankForm.form, { questions: [{ propertyId: 'title' }], workspaceResponses: true });
  assert.deepEqual(createdBlankForm.schema.properties, beforeBlankForm.schema.properties);
  assert.deepEqual(createdBlankForm.rows, beforeBlankForm.rows);
  const blankFormResponse = await request<{ questions: { propertyId: string }[] }>(owner, `${blankFormEndpoint}/forms/${blankForm.id}`);
  assert.deepEqual(blankFormResponse.questions.map(({ propertyId }) => propertyId), ['title']);
  const addExistingQuestion = formEditor.getByRole('combobox', { name: t('dbx.form.addQuestion'), exact: true });
  assert.equal(await addExistingQuestion.locator('option[value="workflow"]').count(), 0);
  const openQuestionTypes = async () => {
    await formSettingsTrigger.click();
    await formSettingsPanel.getByRole('button', { name: t('dbx.form.newQuestionAction'), exact: true }).click();
  };
  await openQuestionTypes();
  const questionTypes = page.getByRole('dialog', { name: t('dbx.form.questionTypes'), exact: true });
  const existingQuestionChoices = questionTypes.getByRole('group', { name: t('dbx.form.existingProperties'), exact: true });
  assert.equal(await existingQuestionChoices.getByRole('button', { name: '기존 상태', exact: true }).count(), 0);
  await existingQuestionChoices.getByRole('button', { name: '기존 메모', exact: true }).click();
  await openQuestionTypes();
  await questionTypes.getByRole('button', { name: t('dbx.property.type.number'), exact: true }).click();
  const questionNameDraft = formEditor.getByRole('textbox', { name: t('dbx.form.newQuestionName'), exact: true });
  await questionNameDraft.waitFor();
  assert.equal(await questionNameDraft.evaluate((input) => input === document.activeElement), true);
  assert.equal(await formEditor.getByRole('combobox', { name: t('dbx.form.newQuestionType'), exact: true }).inputValue(), 'number');
  await formEditor.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  const afterAddingExisting = await request<DbData>(owner, blankFormEndpoint);
  assert.deepEqual(afterAddingExisting.views.find(({ id }) => id === blankForm.id)?.form?.questions.map(({ propertyId }) => propertyId),
    ['title', 'notes']);
  assert.deepEqual(afterAddingExisting.schema.properties, beforeBlankForm.schema.properties);
  console.log('Verified: supported question count, cancelled view creation, title-only initialization, and later linking to an existing property');

  stage = 'place questions search, choose and persist coordinates in a public form';
  const placeFormDb = await create('장소 설문');
  const placeEndpoint = `/api/database/${placeFormDb.id}`;
  await page.goto(`${origin}/${placeFormDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await openQuestionTypes();
  await questionTypes.getByRole('button', { name: t('dbx.property.type.place'), exact: true }).click();
  await formEditor.getByRole('textbox', { name: t('dbx.form.newQuestionName'), exact: true }).fill('방문할 장소');
  await formEditor.getByRole('button', { name: t('dbx.form.createQuestion'), exact: true }).click();
  const placeQuestion = formEditor.locator('.qdb-form-question-card').filter({ hasText: '방문할 장소' });
  await placeQuestion.getByRole('checkbox', { name: t('dbx.form.required'), exact: true }).check();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await updateFormSharing(() => audience.selectOption('public'));
  const placePath = await formLink.getAttribute('href');
  const placeVisitor = await browser.newPage({ locale: 'ko-KR' });
  placeVisitor.setDefaultTimeout(8000);
  await placeVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await placeVisitor.route('https://www.openstreetmap.org/export/embed.html?*', (route) => route.fulfill({
    contentType: 'text/html', body: '<p>Map preview fixture</p>',
  }));
  await placeVisitor.route('**/api/form-responses/*/places?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.has('q')) {
      assert.equal(query.get('q'), 'Eiffel Tower');
      return route.fulfill({ json: [['에펠탑', 'Paris, France', 48.8584, 2.2945]] });
    }
    assert.equal(query.get('lat'), '37.5668');
    assert.equal(query.get('lon'), '126.9784');
    return route.fulfill({ json: [['서울특별시청', '서울', 37.5667, 126.9783]] });
  });
  await placeVisitor.goto(`${origin}${placePath}`);
  await placeVisitor.getByRole('textbox', { name: '제목', exact: true }).fill('파리 방문');
  const submitPlace = placeVisitor.getByRole('button', { name: t('dbx.form.submit'), exact: true });
  await submitPlace.click();
  await placeVisitor.getByRole('alert').getByText(t('dbx.form.requiredMissing', { question: '방문할 장소' })).waitFor();
  await placeVisitor.context().grantPermissions(['geolocation'], { origin });
  await placeVisitor.context().setGeolocation({ latitude: 37.5668, longitude: 126.9784 });
  await placeVisitor.getByRole('button', { name: t('dbx.place.current'), exact: true }).click();
  await placeVisitor.getByText('서울특별시청', { exact: true }).waitFor();
  await placeVisitor.getByRole('button', { name: t('dbx.place.change'), exact: true }).click();
  await placeVisitor.getByRole('searchbox', { name: t('dbx.place.search'), exact: true }).fill('Eiffel Tower');
  await placeVisitor.getByRole('button', { name: /에펠탑.*Paris/ }).click();
  const mapLink = await placeVisitor.getByRole('link', { name: t('dbx.place.map'), exact: true }).getAttribute('href');
  assert.equal(new URL(mapLink!).searchParams.get('mlat'), '48.8584');
  await placeVisitor.getByRole('button', { name: t('dbx.place.preview'), exact: true }).click();
  const mapFrame = placeVisitor.locator('iframe.qdb-place-map');
  assert.equal(new URL((await mapFrame.getAttribute('src'))!).searchParams.get('marker'), '48.8584,2.2945');
  await mapFrame.contentFrame().getByText('Map preview fixture').waitFor();
  await placeVisitor.getByRole('button', { name: t('dbx.place.rename'), exact: true }).click();
  const placeName = placeVisitor.getByRole('textbox', { name: t('dbx.place.rename'), exact: true });
  await placeName.fill('파리 에펠탑');
  await placeName.press('Enter');
  await submitPlace.click();
  await placeVisitor.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  const savedPlaces = await request<DbData>(owner, placeEndpoint);
  const placeProperty = savedPlaces.schema.properties.find(({ type }) => type === 'place')!;
  assert.deepEqual(savedPlaces.rows[0].cells[placeProperty.id], ['파리 에펠탑', 'Paris, France', 48.8584, 2.2945]);
  await page.goto(`${origin}/${placeFormDb.id}?view=${savedPlaces.defaultViewId}`);
  await page.locator('.qdb-place-cell').getByText('파리 에펠탑', { exact: true }).waitFor();
  await placeVisitor.close();
  console.log('Verified: public place search, required selection, map coordinates, editing the label and persisted table values');

  stage = 'map views create locations, show filtered pins, and open their pages';
  const mappedDatabase = await create('여행 경로');
  const mappedPath = `/api/database/${mappedDatabase.id}`;
  await page.route('https://tile.openstreetmap.org/**', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQLjgARAwQCgAgrgUNrMDB8wAAAABJRU5ErkJggg==', 'base64',
  ) }));
  await page.goto(`${origin}/${mappedDatabase.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.map'), exact: true }).click();
  assert.equal(await formSettings.getByRole('combobox', { name: t('dbx.map.by'), exact: true }).isDisabled(), true);
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  const mapCanvas = page.locator('.qdb-map-canvas');
  await mapCanvas.waitFor();
  const emptyMap = await request<DbData>(owner, mappedPath);
  const mapView = emptyMap.views.find(({ type }) => type === 'map')!;
  const firstPlace = emptyMap.schema.properties.find(({ type }) => type === 'place')!;
  assert.equal(firstPlace.name, '위치');
  await mutate({ type: 'property.add', property: { id: 'destination', name: '도착지', type: 'place' } }, mappedDatabase.id);
  const mapStamp = new Date().toISOString();
  for (const [id, cells] of [
    ['empty-map-row', { title: '미정인 일정' }],
    ['france', { title: '파리 일정', [firstPlace.id]: ['에펠탑', 'Paris', 48.8584, 2.2945], destination: ['서울특별시청', '서울', 37.5668, 126.9784] }],
    ['korea', { title: '서울 일정', [firstPlace.id]: ['서울역', '서울', 37.5559, 126.9722] }],
  ] as Array<[string, DbRow['cells']]>) {
    await mutate({ type: 'row.add', row: { id, cells, createdAt: mapStamp, updatedAt: mapStamp } }, mappedDatabase.id);
  }
  await page.goto(`${origin}/${mappedDatabase.id}?view=${mapView.id}`);
  const mapRegion = page.getByRole('region', { name: t('dbx.layout.map'), exact: true });
  const noLocation = mapRegion.getByText(t('dbx.map.unplaced', { count: '1' }), { exact: true });
  await noLocation.click();
  await mapRegion.getByRole('searchbox', { name: t('dbx.map.searchRows'), exact: true }).fill('미정');
  await mapRegion.getByRole('button', { name: '미정인 일정', exact: true }).waitFor();
  await noLocation.click();
  await mapRegion.getByRole('button', { name: '파리 일정', exact: true }).click();
  const mapRowDetail = page.getByRole('dialog', { name: t('dbx.row.detail'), exact: true });
  await mapRowDetail.waitFor();
  assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), 'center');
  await mapRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await mapRowDetail.waitFor({ state: 'hidden' });
  const mapTab = page.locator('.qdb-view-tabs').getByRole('tab', { name: t('dbx.layout.map'), exact: true });
  await mapTab.click();
  await page.locator('.qdb-view-menu').getByRole('menuitem', { name: t('dbx.viewMenu.edit'), exact: true }).click();
  const mapSettings = page.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  await mapSettings.getByRole('combobox', { name: t('dbx.map.by'), exact: true }).selectOption('destination');
  await mapSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await mapRegion.getByText(t('dbx.map.unplaced', { count: '2' }), { exact: true }).waitFor();
  assert.equal(await mapRegion.getByRole('button', { name: '서울 일정', exact: true }).count(), 0);
  assert.equal((await request<DbData>(owner, mappedPath)).views.find(({ id }) => id === mapView.id)?.mapBy, 'destination');
  await mutate({ type: 'view.update', id: mapView.id, patch: {
    filters: [{ id: 'only-unplaced', propertyId: 'title', operator: 'equals', value: '미정인 일정' }],
  } }, mappedDatabase.id);
  await page.reload();
  await noLocation.waitFor();
  assert.equal(await mapRegion.getByRole('button', { name: '파리 일정', exact: true }).count(), 0);
  await mutate({ type: 'view.update', id: mapView.id, patch: { filters: [] } }, mappedDatabase.id);
  await page.reload();
  await mapRegion.getByRole('button', { name: '파리 일정', exact: true }).waitFor();
  await page.route('**/api/places?*', (route) => route.fulfill({ json: [] }));
  await mapRegion.getByRole('button', { name: t('dbx.map.addPin'), exact: true }).click();
  await mapCanvas.click({ position: { x: 90, y: 120 } });
  await mapRowDetail.waitFor();
  const pinnedRows = (await request<DbData>(owner, mappedPath)).rows;
  const pinned = pinnedRows.find(({ id }) => !['empty-map-row', 'france', 'korea'].includes(id));
  assert.ok(Array.isArray(pinned?.cells.destination) && typeof pinned.cells.destination[2] === 'number');
  await mapRowDetail.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  console.log('Verified: map location creation, unmapped rows, marker opening, alternate place property and pin placement');

  stage = 'inserting a map with the slash command';
  const mapDoc = await request<Page>(owner, '/api/pages', 'POST', { title: '지도를 넣을 문서', type: 'doc', scope: 'personal' });
  const mapAnchor = 'map-command-anchor';
  await request(owner, `/api/pages/${mapDoc.id}/content`, 'PUT', { content: JSON.stringify([
    { id: mapAnchor, type: 'paragraph', props: {}, content: [], children: [] },
  ]) });
  await page.goto(`${origin}/${mapDoc.id}`);
  const slashAnchor = page.locator(`[data-block-id="${mapAnchor}"] .quilt-editable[contenteditable=true]`);
  await slashAnchor.click();
  await slashAnchor.press('/');
  await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('지도');
  const [insertedMap] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${mapDoc.id}/database-block`) && response.request().method() === 'POST'),
    page.locator('.quilt-slash-menu').getByRole('option', { name: t('dbx.create.map'), exact: true }).click(),
  ]);
  assert.equal(insertedMap.ok(), true, await insertedMap.text());
  const { sourceId: inlineMapId } = await insertedMap.json() as { sourceId: string };
  assert.equal(new URL(page.url()).pathname, `/${mapDoc.id}`);
  await mapCanvas.waitFor();
  const linkedMapData = await request<DbData>(owner, `/api/database/${inlineMapId}`);
  assert.equal(linkedMapData.views[0].type, 'map');
  assert.equal(linkedMapData.views[0].mapBy, 'location');
  console.log('Verified: slash command inserts a linked map with its own place property');

  stage = 'database feed cards, layout settings, and inline page discussions';
  const feedDb = await create('개발 소식');
  const feedApi = `/api/database/${feedDb.id}`;
  const feedBody = '페이지를 열지 않아도 읽을 수 있는 소식입니다.';
  const feedComment = '피드 카드에서 남긴 댓글';
  const feedStamp = new Date().toISOString();
  await mutate({ type: 'property.add', property: { id: 'team', name: '게시 팀', type: 'text' } }, feedDb.id);
  for (let at = 1; at <= 11; at++) {
    await mutate({ type: 'row.add', row: { id: `post-${at}`, cells: { title: `소식 ${at}`, team: '제품 팀' },
      createdAt: feedStamp, updatedAt: feedStamp } }, feedDb.id);
  }
  const { pageId: feedEntry } = await request<{ pageId: string }>(owner, `${feedApi}/row/post-1/page`);
  await request(owner, `/api/pages/${feedEntry}/content`, 'PUT', { content: JSON.stringify([
    { id: 'feed-content', type: 'paragraph', props: {}, children: [],
      content: [{ type: 'text', text: feedBody, styles: {} }] },
  ]) });
  await request(owner, `/api/comments/${feedEntry}`, 'POST', { text: '본문 블록에만 표시할 댓글', blockId: 'feed-content' });
  await page.goto(`${origin}/${feedDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.feed'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  const feedRegion = page.getByRole('region', { name: t('dbx.layout.feed'), exact: true });
  const feedCards = feedRegion.getByRole('article');
  const firstPost = feedRegion.locator('[data-row-id="post-1"]');
  await firstPost.getByText(feedBody, { exact: true }).waitFor();
  await firstPost.locator('.qdb-feed-byline strong').waitFor();
  const feedPostStats = () => request<{ views: number; uniqueViewers: number }>(owner, `/api/pages/${feedEntry}/analytics`);
  assert.equal((await feedPostStats()).views, 0);
  assert.equal(await feedCards.count(), 10);
  await feedRegion.getByRole('button', { name: t('dbx.feed.loadMore'), exact: true }).click();
  assert.equal(await feedCards.count(), 11);
  assert.equal(await firstPost.getByText('게시 팀', { exact: true }).count(), 0);
  assert.equal(await firstPost.getByText('본문 블록에만 표시할 댓글', { exact: true }).count(), 0);
  await firstPost.getByPlaceholder(t('comments.newCommentPlaceholder')).fill(feedComment);
  await firstPost.getByRole('button', { name: t('comments.send'), exact: true }).click();
  await firstPost.getByText(feedComment, { exact: true }).waitFor();
  const chooseFeedReaction = async (post: Locator) => {
    await post.getByRole('button', { name: t('dbx.feed.addReaction'), exact: true }).click();
    const picker = post.getByRole('dialog', { name: t('dbx.feed.addReaction'), exact: true });
    await picker.getByPlaceholder(t('emoji.searchPlaceholder')).fill('👍');
    await picker.getByRole('button', { name: '👍', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
  };
  await chooseFeedReaction(firstPost);
  const ownerPill = firstPost.getByRole('button', { name: '👍 1', exact: true, pressed: true });
  await ownerPill.waitFor();
  await page.reload();
  await ownerPill.waitFor();
  const feedTab = page.locator('.qdb-view-tabs').getByRole('tab', { name: t('dbx.layout.feed'), exact: true });
  await feedTab.click();
  await page.locator('.qdb-view-menu').getByRole('menuitem', { name: t('dbx.viewMenu.edit'), exact: true }).click();
  const feedSettings = page.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  await feedSettings.getByRole('combobox', { name: t('dbx.feed.initialLoad'), exact: true }).selectOption('25');
  await feedSettings.getByRole('checkbox', { name: t('dbx.feed.showAuthor'), exact: true }).uncheck();
  await feedSettings.getByRole('checkbox', { name: t('dbx.feed.wrapProperties'), exact: true }).check();
  await feedSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  const feedView = (await request<DbData>(owner, feedApi)).views.find(({ type }) => type === 'feed')!;
  assert.equal(feedView.feedLoadLimit, 25);
  assert.equal(feedView.feedShowAuthor, false);
  assert.equal(feedView.feedWrapProperties, true);
  await mutate({ type: 'view.update', id: feedView.id, patch: { hiddenProperties: [] } }, feedDb.id);
  const feedPath = `${origin}/${feedDb.id}?view=${feedView.id}`;
  await page.goto(feedPath);
  await firstPost.getByText('제품 팀', { exact: true }).waitFor();
  assert.equal(await feedCards.count(), 11);
  assert.equal(await firstPost.locator('.qdb-feed-byline strong').count(), 0);
  assert.equal(await firstPost.getAttribute('data-wrap-properties'), 'true');
  await firstPost.getByText(feedComment, { exact: true }).waitFor();
  await page.bringToFront();
  const [recordedFeedOpen] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${feedEntry}/views`) && response.request().method() === 'POST'),
    firstPost.getByRole('button', { name: '소식 1', exact: true }).click(),
  ]);
  assert.deepEqual(await recordedFeedOpen.json(), { recorded: true });
  const feedPeek = page.getByRole('dialog', { name: t('dbx.row.detail'), exact: true });
  await feedPeek.getByText(feedBody, { exact: true }).waitFor();
  assert.equal(await page.locator('.qdb-row-overlay').getAttribute('data-mode'), 'center');
  await feedPeek.locator('[data-row-page-discussion] p').filter({ hasText: feedComment }).waitFor();
  const openFeedPostAnalytics = async () => {
    await feedPeek.getByRole('button', { name: t('page.actions.label'), exact: true }).click();
    await page.getByRole('menuitem', { name: t('page.analytics.title'), exact: true }).click();
  };
  await openFeedPostAnalytics();
  const postAnalytics = page.getByRole('dialog', { name: t('page.analytics.title'), exact: true });
  await postAnalytics.locator('[data-page-analytics-views]').waitFor();
  assert.equal(await postAnalytics.locator('[data-page-analytics-views]').innerText(), '1');
  assert.equal(await postAnalytics.locator('[data-page-analytics-unique]').innerText(), '1');
  await postAnalytics.getByRole('combobox', { name: t('page.analytics.period'), exact: true }).selectOption('7');
  await postAnalytics.getByRole('group', { name: t('page.analytics.dailyViews'), exact: true }).waitFor();
  assert.equal(await postAnalytics.getByRole('group', { name: t('page.analytics.dailyViews'), exact: true }).getByRole('button').count(), 7);
  const [postOptOut] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${feedEntry}/view-preferences`) && response.request().method() === 'PUT'),
    postAnalytics.getByRole('combobox', { name: t('page.analytics.myViewHistory'), exact: true }).selectOption('off'),
  ]);
  assert.equal(postOptOut.ok(), true, await postOptOut.text());
  await postAnalytics.getByRole('button', { name: t('publish.close'), exact: true }).click();
  await postAnalytics.waitFor({ state: 'hidden' });
  await feedPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await feedPeek.waitFor({ state: 'hidden' });
  const [privateFeedOpen] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${feedEntry}/views`) && response.request().method() === 'POST'),
    firstPost.getByRole('button', { name: '소식 1', exact: true }).click(),
  ]);
  assert.deepEqual(await privateFeedOpen.json(), { recorded: false });
  assert.equal((await feedPostStats()).views, 1);
  await feedPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  console.log('Verified: feed previews do not increment post analytics, opening a page does, and its privacy control persists');
  const secondPost = feedRegion.locator('[data-row-id="post-2"]');
  await secondPost.getByRole('button', { name: t('comments.newCommentPlaceholder'), exact: true }).click();
  await secondPost.getByPlaceholder(t('comments.newCommentPlaceholder')).fill('페이지를 처음 만든 댓글');
  await secondPost.getByRole('button', { name: t('comments.send'), exact: true }).click();
  await secondPost.getByText('페이지를 처음 만든 댓글', { exact: true }).waitFor();
  assert.ok((await request<DbData>(owner, feedApi)).rows.find(({ id }) => id === 'post-2')?.pageId);
  const shareFeed = (permission: 'view' | 'comment') => request(
    owner, `/api/pages/${feedDb.id}/sharing/people`, 'POST', { email: 'member@example.test', permission },
  );
  await shareFeed('view');
  await viewer.goto(feedPath);
  const viewerPost = viewer.locator('.qdb-feed [data-row-id="post-1"]');
  await viewerPost.getByText(feedComment, { exact: true }).waitFor();
  assert.equal(await viewerPost.getByPlaceholder(t('comments.newCommentPlaceholder')).count(), 0);
  await viewerPost.getByText('👍 1', { exact: true }).waitFor();
  assert.equal(await viewerPost.getByRole('button', { name: t('dbx.feed.addReaction'), exact: true }).count(), 0);
  await shareFeed('comment');
  await viewer.reload();
  await viewerPost.getByPlaceholder(t('comments.newCommentPlaceholder')).fill('댓글 권한으로 추가한 의견');
  await viewerPost.getByRole('button', { name: t('comments.send'), exact: true }).click();
  await viewerPost.getByText('댓글 권한으로 추가한 의견', { exact: true }).waitFor();
  await chooseFeedReaction(viewerPost);
  const memberPill = viewerPost.getByRole('button', { name: '👍 2', exact: true, pressed: true });
  await memberPill.click();
  await viewerPost.getByRole('button', { name: '👍 1', exact: true, pressed: false }).waitFor();
  const lazyPost = feedRegion.locator('[data-row-id="post-3"]');
  await chooseFeedReaction(lazyPost);
  await lazyPost.getByRole('button', { name: '👍 1', exact: true, pressed: true }).waitFor();
  assert.ok((await request<DbData>(owner, feedApi)).rows.find(({ id }) => id === 'post-3')?.pageId);
  console.log('Verified: feed post reactions add and remove across reloads and reader roles');
  console.log('Verified: feed layout, page body, page discussion on existing and legacy rows, and reader permissions');

  stage = 'inserting a feed with the slash command';
  const feedDoc = await request<Page>(owner, '/api/pages', 'POST', { title: '피드를 넣을 문서', type: 'doc', scope: 'personal' });
  const feedAnchor = 'feed-command-anchor';
  await request(owner, `/api/pages/${feedDoc.id}/content`, 'PUT', { content: JSON.stringify([
    { id: feedAnchor, type: 'paragraph', props: {}, content: [], children: [] },
  ]) });
  await page.goto(`${origin}/${feedDoc.id}`);
  const feedSlash = page.locator(`[data-block-id="${feedAnchor}"] .quilt-editable[contenteditable=true]`);
  await feedSlash.click();
  await feedSlash.press('/');
  await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('피드');
  const [insertedFeed] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${feedDoc.id}/database-block`) && response.request().method() === 'POST'),
    page.locator('.quilt-slash-menu').getByRole('option', { name: t('dbx.create.feed'), exact: true }).click(),
  ]);
  assert.equal(insertedFeed.ok(), true, await insertedFeed.text());
  const { sourceId: inlineFeedId } = await insertedFeed.json() as { sourceId: string };
  await feedRegion.waitFor();
  await page.reload();
  await feedRegion.waitFor();
  assert.equal((await request<DbData>(owner, `/api/database/${inlineFeedId}`)).views[0].type, 'feed');
  assert.equal(new URL(page.url()).pathname, `/${feedDoc.id}`);
  console.log('Verified: slash command inserts a persistent linked feed in the document');

  stage = 'account view history preferences and full-page analytics';
  await page.getByRole('button', { name: t('workspace.switcher'), exact: true }).click();
  await page.locator('.workspace-menu-actions').getByRole('button', { name: t('sidebar.settings'), exact: true }).click();
  const accountSettings = page.getByRole('dialog', { name: t('settings.title'), exact: true });
  const reviewPreference = accountSettings.getByRole('combobox', { name: t('page.analytics.myViewHistory'), exact: true });
  const [savedAccountAnalytics] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/preferences/page-views') && response.request().method() === 'PUT'),
    reviewPreference.selectOption('record'),
  ]);
  assert.deepEqual(await savedAccountAnalytics.json(), { mode: 'record' });
  await accountSettings.getByRole('button', { name: t('publish.close'), exact: true }).click();
  const analyticDoc = await request<Page>(owner, '/api/pages', 'POST', { title: '조회수 집계 문서', type: 'doc', scope: 'personal' });
  const [documentOpen] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`/pages/${analyticDoc.id}/views`) && response.request().method() === 'POST'),
    page.goto(`${origin}/${analyticDoc.id}`),
  ]);
  assert.deepEqual(await documentOpen.json(), { recorded: true });
  await page.getByRole('button', { name: t('page.actions.label'), exact: true }).click();
  await page.getByRole('menuitem', { name: t('page.analytics.title'), exact: true }).click();
  await postAnalytics.locator('[data-page-analytics-views]').waitFor();
  assert.equal(await postAnalytics.locator('[data-page-analytics-views]').innerText(), '1');
  assert.ok((await request<{ viewers: { id: string }[] }>(owner, `/api/pages/${analyticDoc.id}/analytics`))
    .viewers.some(({ id }) => id === 'owner'));
  await postAnalytics.getByRole('button', { name: t('publish.close'), exact: true }).click();
  await request(owner, '/api/preferences/page-views', 'PUT', { mode: 'anonymous' });
  console.log('Verified: the saved account privacy setting applies to the next full-page visit');

  stage = 'analytics from anonymous public sites and live links';
  const publicDoc = await request<Page>(owner, '/api/pages', 'POST', {
    title: '공개 조회수 검증 문서', type: 'doc', scope: 'personal',
  });
  const publicBody = '공개 문서 본문입니다.';
  const publicDocumentContent = JSON.stringify([{ id: 'public-analytics-content', type: 'paragraph',
    props: {}, children: [], content: [{ type: 'text', text: publicBody, styles: {} }] }]);
  await request(owner, `/api/pages/${publicDoc.id}/content`, 'PUT', { content: publicDocumentContent });
  await request(owner, `/api/pages/${publicDoc.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const docPublication = `/api/hosting/pages/${publicDoc.id}/publication`;
  const { publication: { slug: publicDocSlug } } = await request<{ publication: { slug: string } }>(
    owner, docPublication, 'PUT', { title: publicDoc.title, content: publicDocumentContent },
  );
  const anonymousViews = await browser.newContext({ locale: 'ko-KR' });
  const publicVisitor = await anonymousViews.newPage();
  publicVisitor.setDefaultTimeout(6000);
  publicVisitor.on('pageerror', (error) => errors.push(error.message));
  const liveVisit = async (url: string, endpoint: string) => {
    const [response] = await Promise.all([
      publicVisitor.waitForResponse((response) =>
        new URL(response.url()).pathname === endpoint && response.request().method() === 'POST'),
      publicVisitor.goto(`${origin}${url}`),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(await response.json(), { recorded: true });
  };
  await liveVisit(`/s/${publicDocSlug}`, `/api/public/${publicDocSlug}/views`);
  await publicVisitor.getByText(publicBody, { exact: true }).waitFor();
  assert.equal((await anonymousViews.cookies(`${origin}/api/`)).some(({ name, httpOnly }) =>
    name === 'quilt.public-view' && httpOnly), true);
  await liveVisit(`/l/${publicDoc.id}`, `/api/link-pages/${publicDoc.id}/views`);
  await publicVisitor.getByText(publicBody, { exact: true }).waitFor();
  const publicReadout = () => request<{ views: number; uniqueViewers: number; viewers: unknown[] }>(
    owner, `/api/pages/${publicDoc.id}/analytics`,
  );
  const bothSurfaces = await publicReadout();
  assert.deepEqual([bothSurfaces.views, bothSurfaces.uniqueViewers, bothSurfaces.viewers], [2, 1, []]);
  await anonymousViews.clearCookies({ name: 'quilt.public-view' });
  await liveVisit(`/s/${publicDocSlug}`, `/api/public/${publicDocSlug}/views`);
  const withoutCookie = await publicReadout();
  assert.deepEqual([withoutCookie.views, withoutCookie.uniqueViewers, withoutCookie.viewers], [3, 2, []]);
  await request(owner, docPublication, 'DELETE');
  await publicVisitor.reload();
  await publicVisitor.getByRole('heading', { name: t('publish.unavailable'), exact: true }).waitFor();
  assert.equal((await publicReadout()).views, 3);
  console.log('Verified: public site and live-link opens use the same anonymous visitor, and unpublishing closes the counter');

  stage = 'analytics for visible rows of a published database';
  await request(owner, `/api/pages/${feedEntry}/sharing`, 'PUT', { access: 'link', permission: 'view' });
  const publicFeedApi = `/api/hosting/pages/${feedDb.id}/publication`;
  const { publication: { slug: publicFeedSlug } } = await request<{ publication: { slug: string } }>(
    owner, publicFeedApi, 'PUT', { title: '공개 피드', content: '{}' },
  );
  await liveVisit(`/s/${publicFeedSlug}?view=${feedView.id}`, `/api/public/${publicFeedSlug}/views`);
  const publishedFeed = publicVisitor.getByRole('region', { name: t('dbx.layout.feed'), exact: true });
  await publishedFeed.getByText(feedBody, { exact: true }).waitFor();
  assert.equal((await feedPostStats()).views, 1);
  const [publishedRowVisit] = await Promise.all([
    publicVisitor.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/public/${publicFeedSlug}/rows/post-1/views` && response.request().method() === 'POST'),
    publishedFeed.getByRole('button', { name: '소식 1', exact: true }).click(),
  ]);
  assert.deepEqual(await publishedRowVisit.json(), { recorded: true });
  const publishedPeek = publicVisitor.getByRole('dialog', { name: t('dbx.row.detail'), exact: true });
  await publishedPeek.getByText(feedBody, { exact: true }).waitFor();
  assert.equal((await feedPostStats()).views, 2);
  const publicFeedStats = await request<{ views: number }>(owner, `/api/pages/${feedDb.id}/analytics`);
  assert.ok(publicFeedStats.views >= 1);
  const privateRowId = (await request<DbData>(owner, feedApi)).rows.find(({ id }) => id === 'post-2')?.pageId;
  assert.ok(privateRowId);
  const privateStats = await request<{ views: number }>(owner, `/api/pages/${privateRowId}/analytics`);
  await publishedPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await publishedFeed.getByRole('button', { name: '소식 2', exact: true }).click();
  await publishedPeek.waitFor();
  assert.equal((await request<{ views: number }>(owner, `/api/pages/${privateRowId}/analytics`)).views, privateStats.views);
  await request(owner, publicFeedApi, 'DELETE');
  await anonymousViews.close();
  await page.bringToFront();
  console.log('Verified: embedded previews do not count; opening a published feed row counts only when its page body was included');

  stage = 'workspace-wide page analytics setting from General settings';
  await page.getByRole('button', { name: t('page.actions.label'), exact: true }).click();
  await page.getByRole('menuitem', { name: t('page.analytics.title'), exact: true }).click();
  const existingWorkspaceViews = postAnalytics.locator('[data-page-analytics-views]');
  await existingWorkspaceViews.waitFor();
  const historyBeforePause = await existingWorkspaceViews.innerText();
  const policyPage = await owner.newPage();
  policyPage.setDefaultTimeout(6000);
  policyPage.on('pageerror', (error) => errors.push(error.message));
  await policyPage.goto(`${origin}/${feedDoc.id}`);
  const policyPath = `/api/workspaces/${workspace.id}/page-analytics`;
  const general = policyPage.getByRole('dialog', { name: t('settings.title'), exact: true });
  const openPolicy = async () => {
    await policyPage.getByRole('button', { name: t('workspace.switcher'), exact: true }).click();
    await policyPage.locator('.workspace-menu-actions').getByRole('button', { name: t('sidebar.settings'), exact: true }).click();
    await general.getByRole('button', { name: t('workspace.settings.general'), exact: true }).click();
  };
  await openPolicy();
  const policySwitch = general.getByRole('switch', { name: t('workspace.analytics.label'), exact: true });
  await policySwitch.waitFor();
  assert.equal(await policySwitch.getAttribute('aria-checked'), 'true');
  const changeWorkspaceAnalytics = async (enabled: boolean) => {
    await policyPage.bringToFront();
    const [changed] = await Promise.all([
      policyPage.waitForResponse((response) =>
        new URL(response.url()).pathname === policyPath && response.request().method() === 'PUT'),
      policySwitch.click(),
    ]);
    assert.deepEqual(await changed.json(), { enabled });
  };
  await changeWorkspaceAnalytics(false);
  await page.bringToFront();
  await postAnalytics.getByText(t('page.analytics.workspaceOff'), { exact: true }).waitFor();
  assert.equal(await existingWorkspaceViews.count(), 0);
  await policyPage.bringToFront();
  await general.getByRole('button', { name: t('publish.close'), exact: true }).click();
  const [workspaceOptedOutVisit] = await Promise.all([
    policyPage.waitForResponse((response) =>
      response.url().endsWith(`/api/pages/${analyticDoc.id}/views`) && response.request().method() === 'POST'),
    policyPage.goto(`${origin}/${analyticDoc.id}`),
  ]);
  assert.deepEqual(await workspaceOptedOutVisit.json(), { recorded: false });
  await openPolicy();
  await policySwitch.waitFor();
  assert.equal(await policySwitch.getAttribute('aria-checked'), 'false');
  await changeWorkspaceAnalytics(true);
  await page.bringToFront();
  await existingWorkspaceViews.waitFor();
  assert.equal(await existingWorkspaceViews.innerText(), historyBeforePause);
  await postAnalytics.getByRole('button', { name: t('publish.close'), exact: true }).click();
  await policyPage.close();
  console.log('Verified: an owner can pause and resume workspace analytics from General settings; existing reports hide and return');

  stage = 'dashboard editor and permission-aware saved view widgets';
  const dashboardDb = await create('업무 대시보드');
  const dashboardSource = await create('위젯 데이터베이스');
  const dashboardDate = new Date().toISOString();
  for (const [source, title] of [[dashboardDb, '로컬 위젯 항목'], [dashboardSource, '외부 위젯 항목']] as const) {
    const [table] = (await request<DbData>(owner, `/api/database/${source.id}`)).views;
    await mutate({ type: 'view.add', view: { ...table, id: 'widget-list', type: 'list', name: '위젯 목록', rowOpenMode: 'side' } }, source.id);
    await mutate({ type: 'row.add', row: { id: 'widget-entry', cells: { title },
      createdAt: dashboardDate, updatedAt: dashboardDate } }, source.id);
  }
  await page.goto(`${origin}/${dashboardDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.dashboard'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  const dashboard = page.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  const picker = dashboard.locator('form.qdb-dashboard-picker');
  await dashboard.getByRole('button', { name: t('dbx.dashboard.addRow'), exact: true }).click();
  await picker.getByRole('combobox', { name: t('dbx.dashboard.widgetView'), exact: true }).selectOption('widget-list');
  await picker.getByRole('button', { name: t('dbx.dashboard.addWidget'), exact: true }).click();
  await dashboard.getByRole('button', { name: t('dbx.dashboard.addWidget'), exact: true }).click();
  await picker.getByRole('combobox', { name: t('dbx.dashboard.source'), exact: true }).selectOption(dashboardSource.id);
  await picker.getByRole('combobox', { name: t('dbx.dashboard.widgetView'), exact: true }).selectOption('widget-list');
  await picker.getByRole('button', { name: t('dbx.dashboard.addWidget'), exact: true }).click();
  const dashboardWidgets = dashboard.locator('[data-dashboard-widget]');
  await dashboardWidgets.nth(1).getByRole('button', { name: '위젯 목록', exact: true }).click();
  await dashboardWidgets.nth(1).getByRole('button', { name: t('dbx.dashboard.moveLeft'), exact: true }).click();
  await dashboardWidgets.first().getByRole('button', { name: '위젯 목록', exact: true }).click();
  await dashboardWidgets.first().getByRole('spinbutton', { name: t('dbx.dashboard.width'), exact: true }).fill('65');
  await page.keyboard.press('Escape');
  await dashboard.getByRole('spinbutton', { name: t('dbx.dashboard.height'), exact: true }).fill('420');
  await dashboard.getByRole('button', { name: t('dbx.dashboard.done'), exact: true }).click();
  await dashboard.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).waitFor();
  const dashboardData = await request<DbData>(owner, `/api/database/${dashboardDb.id}`);
  const dashboardView = dashboardData.views.find(({ type }) => type === 'dashboard')!;
  assert.equal(dashboardView.dashboard?.[0]?.height, 420);
  assert.equal(dashboardView.dashboard?.[0]?.widgets[0]?.sourceId, dashboardSource.id);
  assert.equal(dashboardView.dashboard?.[0]?.widgets[0]?.width, 65);
  await page.reload();
  const remoteRow = dashboardWidgets.first().getByRole('button', { name: '외부 위젯 항목', exact: true });
  await remoteRow.click();
  const widgetPeek = page.getByRole('dialog', { name: t('dbx.row.detail'), exact: true });
  await widgetPeek.waitFor();
  assert.equal(new URL(page.url()).pathname, `/${dashboardDb.id}`);
  assert.equal(await widgetPeek.locator('..').getAttribute('data-mode'), 'side');
  await widgetPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await widgetPeek.waitFor({ state: 'detached' });
  await dashboardWidgets.last().getByRole('button', { name: '로컬 위젯 항목', exact: true }).click();
  await widgetPeek.waitFor();
  await widgetPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await request(owner, `/api/pages/${dashboardDb.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await viewer.goto(`${origin}/${dashboardDb.id}?view=${dashboardView.id}`);
  const viewerDashboard = viewer.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  await viewerDashboard.getByRole('button', { name: '로컬 위젯 항목', exact: true }).waitFor();
  await viewerDashboard.locator('[data-dashboard-widget]').first().locator('.qdb-dashboard-widget-content')
    .getByText(t('dbx.dashboard.unavailable'), { exact: true }).waitFor();
  assert.equal(await viewerDashboard.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).count(), 0);
  assert.equal(await viewerDashboard.getByText('외부 위젯 항목', { exact: true }).count(), 0);
  console.log('Verified: dashboard editing, saved layout and widget access in Chromium');

  stage = 'dashboard widget dragging and divider resizing';
  const layoutDashboard = await create('배치를 바꿀 대시보드');
  const [layoutTable] = (await request<DbData>(owner, `/api/database/${layoutDashboard.id}`)).views;
  const layoutWidgets = (names: string[]) => names.map((id) => ({ id, viewId: layoutTable.id, width: 25 }));
  await mutate({ type: 'view.add', view: { ...layoutTable, id: 'drag-dashboard', name: '위젯 배치', type: 'dashboard',
    dashboard: [{ id: 'drag-row-1', height: 270, widgets: layoutWidgets(['drag-left', 'drag-right']) },
      { id: 'drag-row-2', height: 240, widgets: layoutWidgets(['drag-a', 'drag-b', 'drag-c', 'drag-d']) }],
  } }, layoutDashboard.id);
  const layoutDashboardUrl = `${origin}/${layoutDashboard.id}?view=drag-dashboard`;
  await page.goto(layoutDashboardUrl);
  const layoutRegion = page.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  await layoutRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).click();
  const firstDashboardLayoutRow = layoutRegion.locator('[data-dashboard-row="drag-row-1"]');
  const secondLayoutRow = layoutRegion.locator('[data-dashboard-row="drag-row-2"]');
  const layoutWidget = (id: string) => layoutRegion.locator(`[data-dashboard-widget="${id}"]`);
  const pointerBox = async (locator: Locator) => {
    await locator.waitFor();
    const rect = await locator.boundingBox();
    assert.ok(rect);
    return rect;
  };
  const resizeBy = async (locator: Locator, x: number, y: number) => {
    const rect = await pointerBox(locator);
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width / 2 + x, rect.y + rect.height / 2 + y, { steps: 8 });
    await page.mouse.up();
  };
  const widthsBefore = await pointerBox(layoutWidget('drag-left'));
  const columnDivider = firstDashboardLayoutRow.getByRole('separator', { name: t('dbx.dashboard.resizeWidgets'), exact: true });
  await resizeBy(columnDivider, 75, 0);
  const adjustedWeight = Number(await columnDivider.getAttribute('aria-valuenow'));
  assert.ok(adjustedWeight > 25);
  assert.ok((await pointerBox(layoutWidget('drag-left'))).width > widthsBefore.width + 50);
  await columnDivider.press('ArrowLeft');
  assert.equal(Number(await columnDivider.getAttribute('aria-valuenow')), adjustedWeight - 2);
  const firstRowDivider = firstDashboardLayoutRow.getByRole('separator', { name: t('dbx.dashboard.resizeRow', { count: '1' }), exact: true });
  await resizeBy(firstRowDivider, 0, 65);
  assert.equal(await firstRowDivider.getAttribute('aria-valuenow'), '335');
  assert.equal((await pointerBox(layoutWidget('drag-left'))).height, 335);
  const dragWidgetTo = async (source: string, target: Locator, x: number, confirmTarget?: Locator) => {
    const grip = layoutWidget(source).getByRole('button', { name: t('dbx.dashboard.dragWidget'), exact: true });
    const from = await pointerBox(grip), to = await pointerBox(target);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    try {
      await page.mouse.move(to.x + to.width * x, to.y + Math.min(90, to.height / 2), { steps: 12 });
      if (confirmTarget) await confirmTarget.waitFor();
    } finally { await page.mouse.up(); }
  };
  const rowOrder = (row: Locator) => row.locator('[data-dashboard-widget]').evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-dashboard-widget')));
  await dragWidgetTo('drag-right', layoutWidget('drag-left'), 0.15,
    firstDashboardLayoutRow.locator('[data-dashboard-slot="drag-left"][data-insert="before"]'));
  assert.deepEqual(await rowOrder(firstDashboardLayoutRow), ['drag-right', 'drag-left']);
  await dragWidgetTo('drag-left', layoutWidget('drag-a'), 0.2);
  assert.deepEqual(await rowOrder(secondLayoutRow), ['drag-a', 'drag-b', 'drag-c', 'drag-d']);
  await layoutWidget('drag-d').click({ button: 'right' });
  await layoutWidget('drag-d').getByRole('button', { name: t('dbx.dashboard.removeWidget'), exact: true }).click();
  await dragWidgetTo('drag-left', layoutWidget('drag-a'), 0.2,
    secondLayoutRow.locator('[data-dashboard-slot="drag-a"][data-insert="before"]'));
  assert.deepEqual(await rowOrder(firstDashboardLayoutRow), ['drag-right']);
  assert.deepEqual(await rowOrder(secondLayoutRow), ['drag-left', 'drag-a', 'drag-b', 'drag-c']);
  const betweenRows = secondLayoutRow.locator('[data-dashboard-drop-before="drag-row-2"]');
  await dragWidgetTo('drag-b', betweenRows, 0.5, betweenRows.locator('xpath=self::*[@data-drop-active="true"]'));
  const insertedRow = layoutRegion.locator('[data-dashboard-row]').nth(1);
  assert.deepEqual(await rowOrder(insertedRow), ['drag-b']);
  await layoutRegion.getByRole('button', { name: t('dbx.dashboard.done'), exact: true }).click();
  await layoutRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).waitFor();
  const savedDragView = (await request<DbData>(owner, `/api/database/${layoutDashboard.id}`)).views.find(({ id }) => id === 'drag-dashboard');
  assert.deepEqual(savedDragView?.dashboard?.map(({ widgets }) => widgets.map(({ id }) => id)),
    [['drag-right'], ['drag-b'], ['drag-left', 'drag-a', 'drag-c']]);
  assert.equal(savedDragView?.dashboard?.[0].height, 335);
  assert.equal(savedDragView?.dashboard?.[2].widgets[0].width, adjustedWeight - 2);
  await page.reload();
  await layoutWidget('drag-b').waitFor();
  assert.equal(await layoutRegion.locator('[data-dashboard-resize]').count(), 0);
  assert.deepEqual(await rowOrder(insertedRow), ['drag-b']);
  await layoutRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).click();
  const cancelDividerRect = await pointerBox(firstRowDivider);
  await page.mouse.move(cancelDividerRect.x + cancelDividerRect.width / 2, cancelDividerRect.y + cancelDividerRect.height / 2);
  await page.mouse.down();
  await page.mouse.move(cancelDividerRect.x + cancelDividerRect.width / 2, cancelDividerRect.y + cancelDividerRect.height / 2 + 35, { steps: 8 });
  assert.equal(await firstRowDivider.getAttribute('aria-valuenow'), '370');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await firstRowDivider.getAttribute('aria-valuenow'), '335');
  await resizeBy(firstRowDivider, 0, 35);
  assert.equal(await firstRowDivider.getAttribute('aria-valuenow'), '370');
  await layoutRegion.getByRole('button', { name: t('common.cancel'), exact: true }).click();
  assert.equal((await pointerBox(layoutWidget('drag-right'))).height, 335);

  const dashboardTouchContext = await browser.newContext({
    storageState: await owner.storageState(), locale: 'ko-KR', hasTouch: true, viewport: { width: 620, height: 1100 },
  });
  try {
    const touchPage = await dashboardTouchContext.newPage();
    await touchPage.goto(layoutDashboardUrl);
    const touchRegion = touchPage.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
    await touchRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).click();
    assert.equal(await touchRegion.getByRole('separator', { name: t('dbx.dashboard.resizeWidgets'), exact: true }).count(), 0);
    const touch = await dashboardTouchContext.newCDPSession(touchPage);
    const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }, beforeRelease?: () => Promise<void>) => {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      try {
        for (let step = 1; step <= 8; step++) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
          { x: from.x + (to.x - from.x) * step / 8, y: from.y + (to.y - from.y) * step / 8 },
        ] });
        await beforeRelease?.();
      } finally { await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
    };
    const touchRowDivider = touchRegion.getByRole('separator', { name: t('dbx.dashboard.resizeRow', { count: '1' }), exact: true });
    const dividerRect = await pointerBox(touchRowDivider);
    const origin = { x: dividerRect.x + dividerRect.width / 2, y: dividerRect.y + dividerRect.height / 2 };
    await swipe(origin, { ...origin, y: origin.y + 32 });
    assert.equal(await touchRowDivider.getAttribute('aria-valuenow'), '367');
    const movingGrip = await pointerBox(touchRegion.locator('[data-dashboard-widget="drag-b"]')
      .getByRole('button', { name: t('dbx.dashboard.dragWidget'), exact: true }));
    const touchTarget = touchRegion.locator('[data-dashboard-slot="drag-right"]');
    const targetRect = await pointerBox(touchTarget);
    await swipe({ x: movingGrip.x + movingGrip.width / 2, y: movingGrip.y + movingGrip.height / 2 },
      { x: targetRect.x + targetRect.width / 2, y: targetRect.y + targetRect.height * 0.75 },
      () => touchTarget.locator('xpath=self::*[@data-insert="after"]').waitFor());
    assert.deepEqual(await rowOrder(touchRegion.locator('[data-dashboard-row="drag-row-1"]')), ['drag-right', 'drag-b']);
  } finally { await dashboardTouchContext.close(); }
  console.log('Verified: widget dragging within and across rows, inserting a row, both resize axes, keyboard and touch, save and cancel');

  stage = 'dashboard filters across sources and widget visibility';
  const filterDashboard = await create('전체 필터 대시보드');
  const filterDashboardSource = await create('외부 프로젝트 소스');
  const dashboardFilterDate = new Date().toISOString();
  for (const [source, prefix, propertyId] of [[filterDashboard, '로컬', 'phase-local'],
    [filterDashboardSource, '외부', 'phase-external']] as const) {
    const [table] = (await request<DbData>(owner, `/api/database/${source.id}`)).views;
    await mutate({ type: 'property.add', property: { id: propertyId, type: 'status', name: '진행 상태', options: [
      { id: `${propertyId}-ready`, name: '검토 중', color: 'blue', statusCategory: 'inProgress' },
      { id: `${propertyId}-done`, name: '출시 완료', color: 'green', statusCategory: 'complete' },
    ] } }, source.id);
    for (const [suffix, name, option] of [['ready', '진행', 'ready'], ['done', '완료', 'done'], ['other', '제외', 'done']]) {
      await mutate({ type: 'row.add', row: { id: `${propertyId}-${suffix}`,
        cells: { title: `${prefix} ${name}`, [propertyId]: `${propertyId}-${option}` },
        createdAt: dashboardFilterDate, updatedAt: dashboardFilterDate } }, source.id);
    }
    await mutate({ type: 'view.add', view: { ...table, type: 'list', id: 'filtered-list', name: `${prefix} 목록`,
      filterMode: 'or', filters: ['완료', '진행'].map((title, i) => ({ id: `item-${i}`, propertyId: 'title',
        operator: 'equals', value: `${prefix} ${title}` })) } }, source.id);
    if (source.id === filterDashboardSource.id) await mutate({ type: 'view.add', view: {
      ...table, type: 'list', id: 'hidden-status', name: '상태를 숨긴 보기', hiddenProperties: [propertyId],
    } }, source.id);
  }
  const [dashboardTable] = (await request<DbData>(owner, `/api/database/${filterDashboard.id}`)).views;
  await mutate({ type: 'view.add', view: { ...dashboardTable, id: 'shared-filter-dashboard', type: 'dashboard', name: '함께 보기',
    dashboard: [{ id: 'filter-widgets', height: 360, widgets: [
      { id: 'filter-local', viewId: 'filtered-list', width: 25 },
      { id: 'filter-external', sourceId: filterDashboardSource.id, viewId: 'filtered-list', width: 25 },
      { id: 'filter-hidden', sourceId: filterDashboardSource.id, viewId: 'hidden-status', width: 25 },
    ] }] } }, filterDashboard.id);
  const filterDashboardUrl = `${origin}/${filterDashboard.id}?view=shared-filter-dashboard`;
  await page.goto(filterDashboardUrl);
  const filteredDashboard = page.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  const localFilterWidget = filteredDashboard.locator('[data-dashboard-widget="filter-local"]');
  const remoteFilterWidget = filteredDashboard.locator('[data-dashboard-widget="filter-external"]');
  const hiddenFilterWidget = filteredDashboard.locator('[data-dashboard-widget="filter-hidden"]');
  await remoteFilterWidget.getByRole('button', { name: '외부 진행', exact: true }).waitFor();
  await filteredDashboard.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  const dashboardFilterPicker = filteredDashboard.getByRole('dialog', { name: t('dbx.header.chooseFilterProperty'), exact: true });
  await dashboardFilterPicker.getByRole('button', { name: t('dbx.dashboard.filterMultiple'), exact: true }).click();
  const sharedFilterSearch = dashboardFilterPicker.getByRole('combobox', { name: t('dbx.header.chooseFilterProperty'), exact: true });
  await sharedFilterSearch.fill('진행 상태');
  assert.match(await sharedFilterSearch.getAttribute('aria-activedescendant') ?? '', /^\S+$/);
  await sharedFilterSearch.press('Enter');
  const filterCondition = filteredDashboard.getByRole('dialog', { name: t('dbx.header.filterFor', { name: '진행 상태' }), exact: true });
  await filterCondition.getByRole('button', { name: t('dbx.filterValue'), exact: true }).click();
  const statusFilterValues = filteredDashboard.getByRole('dialog', { name: t('dbx.filterValue'), exact: true });
  await statusFilterValues.getByRole('checkbox', { name: '출시 완료', exact: true }).check();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await localFilterWidget.getByRole('button', { name: '로컬 진행', exact: true }).waitFor({ state: 'hidden' });
  await remoteFilterWidget.getByRole('button', { name: '외부 진행', exact: true }).waitFor({ state: 'hidden' });
  await hiddenFilterWidget.getByRole('button', { name: '외부 진행', exact: true }).waitFor();
  await localFilterWidget.getByRole('button', { name: '로컬 완료', exact: true }).waitFor();
  await remoteFilterWidget.getByRole('button', { name: '외부 완료', exact: true }).waitFor();
  assert.equal(await localFilterWidget.getByRole('button', { name: '로컬 제외', exact: true }).count(), 0);
  const globalFilterView = async () => (await request<DbData>(owner, `/api/database/${filterDashboard.id}`))
    .views.find(({ id }) => id === 'shared-filter-dashboard')!;
  assert.equal((await globalFilterView()).dashboardFilters, undefined);
  await page.reload();
  await localFilterWidget.getByRole('button', { name: '로컬 완료', exact: true }).waitFor();
  assert.equal(await localFilterWidget.getByRole('button', { name: '로컬 진행', exact: true }).count(), 0);
  await filteredDashboard.getByRole('button', { name: t('dbx.header.saveForEveryone'), exact: true }).click();
  await filteredDashboard.getByRole('button', { name: t('dbx.header.saveForEveryone'), exact: true }).waitFor({ state: 'hidden' });
  const storedDashboardFilter = (await globalFilterView()).dashboardFilters?.[0];
  assert.equal(storedDashboardFilter?.scope, 'shared');
  assert.deepEqual(storedDashboardFilter?.condition.statusTargets, [{ type: 'option', value: '출시 완료' }]);
  for (const database of [filterDashboard, filterDashboardSource])
    await request(owner, `/api/pages/${database.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await viewer.goto(filterDashboardUrl);
  const memberRemoteWidget = viewer.locator('[data-dashboard-widget="filter-external"]');
  await memberRemoteWidget.getByRole('button', { name: '외부 완료', exact: true }).waitFor();
  assert.equal(await memberRemoteWidget.getByRole('button', { name: '외부 진행', exact: true }).count(), 0);
  await filteredDashboard.getByRole('button', { name: /진행 상태.*출시 완료/ }).click();
  await filterCondition.getByRole('button', { name: t('dbx.removeFilter'), exact: true }).click();
  await filteredDashboard.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await dashboardFilterPicker.getByRole('group', { name: filterDashboardSource.title, exact: true })
    .getByRole('button', { name: '진행 상태', exact: true }).click();
  await filterCondition.getByRole('button', { name: t('dbx.filterValue'), exact: true }).click();
  await statusFilterValues.getByRole('checkbox', { name: '검토 중', exact: true }).check();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await remoteFilterWidget.getByRole('button', { name: '외부 완료', exact: true }).waitFor({ state: 'hidden' });
  await remoteFilterWidget.getByRole('button', { name: '외부 진행', exact: true }).waitFor();
  await hiddenFilterWidget.getByRole('button', { name: '외부 완료', exact: true }).waitFor();
  await localFilterWidget.getByRole('button', { name: '로컬 완료', exact: true }).waitFor();
  await localFilterWidget.getByRole('button', { name: '로컬 진행', exact: true }).waitFor();
  await filteredDashboard.getByRole('button', { name: t('dbx.header.resetView'), exact: true }).click();
  await remoteFilterWidget.getByRole('button', { name: '외부 완료', exact: true }).waitFor();
  await remoteFilterWidget.getByRole('button', { name: '외부 진행', exact: true }).waitFor({ state: 'hidden' });
  console.log('Verified: dashboard filters map options across sources, preserve existing OR logic, skip hidden properties and save separately');

  stage = 'creating widget views and sharing source view settings';
  const widgetSettingsHost = await create('위젯 보기 편집');
  const widgetSettingsSource = await create('위젯 설정 원본');
  const settingsStamp = new Date().toISOString();
  const widgetViewData = (sourceId: string) => request<DbData>(owner, `/api/database/${sourceId}`);
  const [widgetSettingsBase] = (await widgetViewData(widgetSettingsHost.id)).views;
  await mutate({ type: 'view.add', view: { ...widgetSettingsBase, id: 'configurable-dashboard', name: '설정 확인', type: 'dashboard' } }, widgetSettingsHost.id);
  await mutate({ type: 'property.add', property: { id: 'widget-region', name: '지역', type: 'select', options: [
    { id: 'east', name: '동부 지역', color: 'blue' }, { id: 'west', name: '서부 지역', color: 'green' },
  ] } }, widgetSettingsSource.id);
  for (const title of ['동부 A', '동부 B', '서부 A']) await mutate({ type: 'row.add', row: {
    id: crypto.randomUUID(), cells: { title, 'widget-region': title.startsWith('동부') ? 'east' : 'west' },
    createdAt: settingsStamp, updatedAt: settingsStamp,
  } }, widgetSettingsSource.id);
  const widgetSettingsUrl = `${origin}/${widgetSettingsHost.id}?view=configurable-dashboard`;
  await page.goto(widgetSettingsUrl);
  const settingsDashboard = page.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  const widgetSettingsPicker = settingsDashboard.locator('form.qdb-dashboard-picker');
  const addWidgetView = widgetSettingsPicker.getByRole('button', { name: t('dbx.dashboard.createWidgetView'), exact: true });
  const newWidgetSettings = page.getByRole('dialog', { name: t('dbx.newView'), exact: true });
  await settingsDashboard.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).click();
  await settingsDashboard.getByRole('button', { name: t('dbx.dashboard.addRow'), exact: true }).click();
  await addWidgetView.click();
  await newWidgetSettings.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  assert.equal((await widgetViewData(widgetSettingsHost.id)).views.length, 2);
  const createWidgetList = async (name: string) => {
    await addWidgetView.click();
    await newWidgetSettings.getByRole('textbox', { name: t('dbx.viewName'), exact: true }).fill(name);
    await newWidgetSettings.getByRole('button', { name: t('dbx.layout.list'), exact: true }).click();
    assert.equal(await newWidgetSettings.getByRole('button', { name: t('dbx.layout.dashboard'), exact: true }).count(), 0);
    assert.equal(await newWidgetSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).count(), 0);
    await newWidgetSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await newWidgetSettings.waitFor({ state: 'detached' });
  };
  const widgetLocalViewName = '대시보드 로컬 목록', widgetRemoteViewName = '대시보드 원격 목록';
  await createWidgetList(widgetLocalViewName);
  const localNewWidgetView = (await widgetViewData(widgetSettingsHost.id)).views.find(({ name }) => name === widgetLocalViewName);
  assert.equal(localNewWidgetView?.type, 'list');
  assert.deepEqual((await widgetViewData(widgetSettingsHost.id)).views.find(({ id }) => id === 'configurable-dashboard')?.dashboard, []);
  await settingsDashboard.getByRole('button', { name: t('dbx.dashboard.addWidget'), exact: true }).click();
  await widgetSettingsPicker.getByRole('combobox', { name: t('dbx.dashboard.source'), exact: true }).selectOption(widgetSettingsSource.id);
  await createWidgetList(widgetRemoteViewName);
  const remoteNewWidgetView = (await widgetViewData(widgetSettingsSource.id)).views.find(({ name }) => name === widgetRemoteViewName);
  assert.equal(remoteNewWidgetView?.type, 'list');
  const remoteSettingsWidgets = settingsDashboard.locator('[data-dashboard-widget]').filter({
    has: page.getByRole('button', { name: widgetRemoteViewName, exact: true }),
  });
  const openWidgetMenu = async (widget: Locator, name: string, action: string) => {
    await widget.getByRole('button', { name, exact: true }).click();
    await widget.getByRole('dialog', { name: t('dbx.dashboard.widgetActions', { name }), exact: true })
      .getByRole('button', { name: action, exact: true }).click();
  };
  await openWidgetMenu(remoteSettingsWidgets.first(), widgetRemoteViewName, t('dbx.duplicate'));
  await settingsDashboard.getByRole('button', { name: t('dbx.dashboard.done'), exact: true }).click();
  await settingsDashboard.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).waitFor();
  const widgetSettingsDialog = page.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  await openWidgetMenu(remoteSettingsWidgets.first(), widgetRemoteViewName, t('dbx.viewSettings'));
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await widgetSettingsDialog.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('동부');
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await widgetSettingsDialog.waitFor({ state: 'detached' });
  assert.equal((await widgetViewData(widgetSettingsSource.id)).views.find(({ id }) => id === remoteNewWidgetView?.id)?.filters.length, 1);
  for (const widget of [remoteSettingsWidgets.first(), remoteSettingsWidgets.last()]) {
    await widget.getByRole('button', { name: '동부 B', exact: true }).waitFor();
    assert.equal(await widget.getByRole('button', { name: '서부 A', exact: true }).count(), 0);
  }
  await openWidgetMenu(remoteSettingsWidgets.first(), widgetRemoteViewName, t('dbx.sorts'));
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.addSort'), exact: true }).click();
  await widgetSettingsDialog.getByRole('combobox', { name: t('dbx.direction'), exact: true }).selectOption('desc');
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.apply'), exact: true }).click();
  await page.reload();
  await remoteSettingsWidgets.last().getByRole('button', { name: '동부 A', exact: true }).waitFor();
  assert.equal(await remoteSettingsWidgets.first().locator('.qdb-list-title').first().innerText(), '동부 B');
  assert.equal(await remoteSettingsWidgets.last().locator('.qdb-list-title').first().innerText(), '동부 A');
  assert.deepEqual((await widgetViewData(widgetSettingsSource.id)).views.find(({ id }) => id === remoteNewWidgetView?.id)?.sorts, []);
  const sharedWidgetSort = page.waitForResponse((response) => response.url().endsWith(`/database/${widgetSettingsSource.id}/mutate`) &&
    response.request().method() === 'POST');
  await openWidgetMenu(remoteSettingsWidgets.first(), widgetRemoteViewName, t('dbx.header.saveForEveryone'));
  assert.ok((await sharedWidgetSort).ok());
  await remoteSettingsWidgets.last().locator('.qdb-list-title').first()
    .and(page.getByRole('button', { name: '동부 B', exact: true })).waitFor();
  assert.deepEqual((await widgetViewData(widgetSettingsSource.id)).views.find(({ id }) => id === remoteNewWidgetView?.id)?.sorts,
    [{ propertyId: 'title', direction: 'desc' }]);
  for (const source of [widgetSettingsHost, widgetSettingsSource]) await request(owner, `/api/pages/${source.id}/sharing/people`, 'POST',
    { email: 'member@example.test', permission: 'view' });
  await viewer.goto(widgetSettingsUrl);
  const memberWidget = viewer.locator('[data-dashboard-widget]').filter({
    has: viewer.getByRole('button', { name: widgetRemoteViewName, exact: true }),
  }).first();
  await memberWidget.getByRole('button', { name: widgetRemoteViewName, exact: true }).click();
  const memberWidgetMenu = memberWidget.getByRole('dialog', { name: t('dbx.dashboard.widgetActions', { name: widgetRemoteViewName }), exact: true });
  assert.equal(await memberWidgetMenu.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).count(), 0);
  await memberWidgetMenu.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  const memberWidgetSettings = viewer.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  await memberWidgetSettings.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('동부 A');
  await memberWidgetSettings.getByRole('button', { name: t('dbx.apply'), exact: true }).click();
  await memberWidget.getByRole('button', { name: '동부 B', exact: true }).waitFor({ state: 'hidden' });
  await memberWidget.getByRole('button', { name: '동부 A', exact: true }).waitFor();
  await openWidgetMenu(remoteSettingsWidgets.first(), widgetRemoteViewName, t('dbx.viewSettings'));
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.layout.board'), exact: true }).click();
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.group.settings'), exact: true }).click();
  await widgetSettingsDialog.getByRole('combobox', { name: t('dbx.group.property'), exact: true }).selectOption('widget-region');
  await widgetSettingsDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await widgetSettingsDialog.waitFor({ state: 'detached' });
  await remoteSettingsWidgets.last().locator('.qdb-board').waitFor();
  const updatedWidgetBoard = (await widgetViewData(widgetSettingsSource.id)).views.find(({ id }) => id === remoteNewWidgetView?.id);
  assert.equal(updatedWidgetBoard?.type, 'board');
  assert.equal(updatedWidgetBoard?.groupBy, 'widget-region');
  assert.deepEqual(updatedWidgetBoard?.sorts, [{ propertyId: 'title', direction: 'desc' }]);
  assert.equal(updatedWidgetBoard?.filters.length, 1);
  console.log('Verified: local and external widget views, source filter/layout/group editing, personal preferences, shared settings, and read-only access');

  stage = 'inserting and editing an inline dashboard with the slash command';
  const dashboardDoc = await request<Page>(owner, '/api/pages', 'POST', {
    title: '대시보드를 넣을 문서', type: 'doc', scope: 'personal',
  });
  const dashboardAnchor = 'dashboard-command-anchor';
  const dashboardDocApi = `/api/pages/${dashboardDoc.id}`;
  await request(owner, `${dashboardDocApi}/content`, 'PUT', { content: JSON.stringify([
    { id: dashboardAnchor, type: 'paragraph', props: {}, content: [], children: [] },
  ]) });
  await page.goto(`${origin}/${dashboardDoc.id}`);
  const dashboardParagraph = page.locator(`[data-block-id="${dashboardAnchor}"] .quilt-editable[contenteditable=true]`);
  const insertDashboard = async () => {
    await dashboardParagraph.click();
    await dashboardParagraph.press('/');
    await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('dash');
    await page.locator('.quilt-slash-menu').getByRole('option', { name: t('dbx.create.dashboard'), exact: true }).click();
  };
  await insertDashboard();
  const naming = page.locator('.modal-box').filter({ hasText: t('dbx.create.dashboard') });
  await naming.getByRole('button', { name: t('common.cancel'), exact: true }).click();
  const beforeDashboard = await request<Page & { content: string }>(owner, dashboardDocApi);
  assert.equal(JSON.parse(beforeDashboard.content)[0].id, dashboardAnchor);
  await insertDashboard();
  const inlineName = '팀 진행 현황';
  await naming.getByPlaceholder(t('dbx.viewName'), { exact: true }).fill(inlineName);
  const [inlineCreation] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith(`${dashboardDocApi}/database-block`) && response.request().method() === 'POST'),
    naming.getByRole('button', { name: t('common.confirm'), exact: true }).click(),
  ]);
  assert.equal(inlineCreation.ok(), true, await inlineCreation.text());
  const { sourceId: inlineDashboardId } = await inlineCreation.json() as { sourceId: string };
  const inlineDashboard = page.locator('.quilt-inline-dashboard');
  assert.equal(new URL(page.url()).pathname, `/${dashboardDoc.id}`);
  await inlineDashboard.getByRole('tab', { name: inlineName, exact: true, selected: true }).waitFor();
  const inlineRegion = inlineDashboard.getByRole('region', { name: t('dbx.layout.dashboard'), exact: true });
  await inlineRegion.getByRole('button', { name: t('dbx.dashboard.addRow'), exact: true }).click();
  await inlineRegion.locator('form.qdb-dashboard-picker').getByRole('button', { name: t('dbx.dashboard.addWidget'), exact: true }).click();
  await inlineRegion.getByRole('button', { name: t('dbx.dashboard.done'), exact: true }).click();
  await inlineRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).waitFor();
  const inlineDashboardData = await request<DbData>(owner, `/api/database/${inlineDashboardId}`);
  assert.equal(inlineDashboardData.views[0].name, inlineName);
  assert.equal(inlineDashboardData.views[0].dashboard?.[0].widgets[0].viewId, 'table');
  await page.reload();
  await inlineRegion.locator('[data-dashboard-widget]').waitFor();
  await inlineRegion.getByRole('button', { name: t('dbx.dashboard.edit'), exact: true }).waitFor();
  await inlineDashboard.getByRole('link', { name: t('dbx.row.openPage'), exact: true }).click();
  await page.waitForURL(`${origin}/${inlineDashboardId}`);
  await page.getByRole('tab', { name: inlineName, selected: true, exact: true }).waitFor();
  console.log('Verified: /dash cancellation, named insertion, immediate editing, reload, and full-page navigation');

  stage = 'linked data sources in database tabs';
  const sourcesHost = await create('여러 업무 소스');
  const tasksSource = await create('연결할 업무 목록');
  const tasksSourceApi = `/api/database/${tasksSource.id}`;
  const sourceStamp = new Date().toISOString();
  await mutate({ type: 'property.add', property: { id: 'source-note', name: '원본 소스 메모', type: 'text' } }, tasksSource.id);
  for (const [id, title] of [['source-visible', '보일 업무'], ['source-hidden', '숨길 업무']]) await mutate({
    type: 'row.add', row: { id, cells: { title, 'source-note': '공유된 메모' }, createdAt: sourceStamp, updatedAt: sourceStamp },
  }, tasksSource.id);
  const tasksSourceData = await request<DbData>(owner, tasksSourceApi);
  await mutate({ type: 'view.add', view: { ...tasksSourceData.views[0], id: 'saved-source-table', name: '원본에서 거른 보기',
    filters: [{ id: 'keep-visible', propertyId: 'title', operator: 'contains', value: '보일 업무' }],
  } }, tasksSource.id);
  await page.goto(`${origin}/${sourcesHost.id}`);
  const hostTabs = page.locator('.qdb-view-tabs');
  const hostSettings = page.getByRole('dialog', { name: t('dbx.viewSettings'), exact: true });
  const manageSources = async (toolbar: Locator) => {
    await toolbar.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await hostSettings.getByRole('button', { name: t('dbx.dataSources.manage'), exact: true }).click();
  };
  await manageSources(page.locator('.qdb-page > .qdb-toolbar'));
  const sourceManager = page.getByRole('dialog', { name: t('dbx.dataSources.manage'), exact: true });
  await sourceManager.getByRole('region', { name: t('dbx.dataSources.original'), exact: true }).getByText(sourcesHost.title, { exact: true }).waitFor();
  await sourceManager.getByRole('button', { name: t('dbx.dataSources.link'), exact: true }).click();
  const sourceSearch = page.getByRole('dialog', { name: t('dbx.dataSources.link'), exact: true });
  await sourceSearch.getByRole('searchbox', { name: t('dbx.link.searchDatabases'), exact: true }).fill(tasksSource.title);
  await sourceSearch.getByRole('button', { name: tasksSource.title, exact: true }).click();
  await sourceSearch.waitFor({ state: 'detached' });
  const linkedSourceViewChoice = page.getByRole('dialog', { name: t('dbx.dataSources.chooseView'), exact: true });
  await linkedSourceViewChoice.getByRole('button', { name: t('dbx.dataSources.newTableView'), exact: true }).click();
  const linkedTable = page.locator('.quilt-database-source-view');
  await linkedTable.getByRole('link', { name: t('dbx.link.openSource'), exact: true }).waitFor();
  const noteCell = linkedTable.locator('[data-row-id="source-visible"] [data-property-id="source-note"]');
  await noteCell.getByText('공유된 메모', { exact: true }).waitFor();
  const anchoredViewId = new URL(page.url()).searchParams.get('view');
  assert.ok(anchoredViewId && anchoredViewId !== 'default');
  assert.equal(new URL(page.url()).pathname, `/${sourcesHost.id}`);
  assert.equal(await hostTabs.getByRole('tab').count(), 2);
  await hostTabs.getByRole('tab', { selected: false }).click();
  await linkedTable.waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-property-id="source-note"]').count(), 0);
  await hostTabs.getByRole('tab', { selected: false }).click();
  await linkedTable.locator('[data-row-id="source-hidden"]').waitFor();
  await noteCell.dblclick();
  const sourceNoteEditor = noteCell.getByRole('textbox');
  await sourceNoteEditor.fill('연결 보기에서 수정한 메모');
  await sourceNoteEditor.press('Enter');
  await noteCell.getByText('연결 보기에서 수정한 메모', { exact: true }).waitFor();
  const sourceData = () => request<DbData>(owner, tasksSourceApi);
  assert.equal((await sourceData()).rows.find(({ id }) => id === 'source-visible')?.cells['source-note'], '연결 보기에서 수정한 메모');
  await linkedTable.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  await hostSettings.getByRole('textbox', { name: t('dbx.viewName'), exact: true }).fill('업무 연결 보기');
  await hostSettings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await hostSettings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await hostSettings.getByRole('textbox', { name: t('dbx.filterValue'), exact: true }).fill('보일 업무');
  await hostSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await linkedTable.locator('[data-row-id="source-hidden"]').waitFor({ state: 'detached' });
  await hostTabs.getByRole('tab', { name: '업무 연결 보기', selected: true }).waitFor();
  assert.deepEqual((await sourceData()).views[0].filters, []);
  await page.reload();
  await hostTabs.getByRole('tab', { name: '업무 연결 보기', selected: true }).waitFor();
  await noteCell.getByText('연결 보기에서 수정한 메모', { exact: true }).waitFor();
  assert.equal(await linkedTable.locator('[data-row-id="source-hidden"]').count(), 0);
  await request(owner, `/api/pages/${sourcesHost.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await viewer.goto(`${origin}/${sourcesHost.id}?view=${anchoredViewId}`);
  await viewer.locator('.qdb-view-tabs').getByRole('tab', { selected: true }).waitFor();
  assert.equal(await viewer.getByRole('tab', { name: '업무 연결 보기', exact: true }).count(), 0);
  await request(owner, `/api/pages/${tasksSource.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await viewer.reload();
  await viewer.getByRole('tab', { name: '업무 연결 보기', selected: true }).waitFor();
  await viewer.getByText('연결 보기에서 수정한 메모', { exact: true }).waitFor();
  await manageSources(linkedTable);
  await sourceManager.getByRole('button', { name: t('dbx.dataSources.unlink', { name: tasksSource.title }), exact: true }).click();
  await sourceManager.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await linkedTable.waitFor({ state: 'detached' });
  assert.equal(await hostTabs.getByRole('tab').count(), 1);
  assert.equal((await sourceData()).rows.length, 2);
  console.log('Verified: linking an existing source adds an independent tab, synchronizes row edits, and respects source access');

  stage = 'row actions use the left handle instead of the add-property column';
  await page.goto(`${origin}/${tasksSource.id}`);
  const rowWithHandle = page.locator('tr[data-row-id="source-visible"]');
  const rowNameCell = rowWithHandle.locator('td[data-property-id="title"]');
  await rowNameCell.hover();
  const tableRowHandle = rowWithHandle.getByRole('button', { name: t('dbx.rowActions'), exact: true });
  assert.equal(await rowWithHandle.locator('.qdb-action-column button').count(), 0);
  const handleBox = await tableRowHandle.boundingBox();
  const nameBox = await rowNameCell.boundingBox();
  assert.ok(handleBox && nameBox && handleBox.x + handleBox.width <= nameBox.x + 1);
  await tableRowHandle.click();
  const duplicateAction = page.getByRole('menuitem', { name: t('dbx.duplicate'), exact: true });
  await duplicateAction.waitFor();
  await page.keyboard.press('Escape');
  await rowNameCell.click({ button: 'right' });
  await duplicateAction.waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).waitFor();
  console.log('Verified: row actions open from the left handle and right-click, while the add-property column has no row button');

  stage = 'reordering table rows and confirming removal of a saved sort';
  const tableRowIds = (table: Locator) => table.locator('tr[data-row-id]').evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-row-id')),
  );
  const dragTableRowBefore = async (table: Locator, from: string, before: string) => {
    const dragSource = table.locator(`tr[data-row-id="${from}"]`);
    await dragSource.hover();
    await dragSource.getByRole('button', { name: t('dbx.rowActions'), exact: true })
      .dragTo(table.locator(`tr[data-row-id="${before}"] [data-property-id="title"]`), { targetPosition: { x: 30, y: 3 } });
  };
  const mainTable = page.locator('.qdb-page > .qdb-table-scroll .qdb-table');
  const tableHistory = async (table: Locator, sourceApi: string, direction: 'undo' | 'redo') => {
    await table.locator('td[data-property-id="title"]').first().focus();
    const transition = page.waitForResponse((response) => {
      if (!response.url().endsWith(`${sourceApi}/mutate`)) return false;
      const action = response.request().postDataJSON();
      return action?.type === 'row.history' && action.direction === direction;
    });
    await page.keyboard.press(direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z');
    assert.equal((await transition).status(), 200);
    await page.locator(`[data-database-history-status][data-database-history-direction="${direction}"]`).waitFor();
  };
  const dragPreview = page.locator('.qdb-table-row-drag-preview');
  const startTableRowDrag = async (table: Locator, from: string) => {
    const dragSource = table.locator(`tr[data-row-id="${from}"]`);
    await dragSource.hover();
    const handle = await dragSource.getByRole('button', { name: t('dbx.rowActions'), exact: true }).boundingBox();
    assert.ok(handle);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 14, handle.y + handle.height / 2, { steps: 4 });
    await dragPreview.waitFor();
  };
  const dropTableRowAtEdge = async (table: Locator, from: string, edge: 'first' | 'last', inPageSpace = false) => {
    const target = table.locator(edge === 'first' ? '.qdb-property-row' : '.qdb-new-row:not(.qdb-new-subitem-row)').first();
    await startTableRowDrag(table, from);
    const bounds = await target.boundingBox();
    assert.ok(bounds);
    const y = inPageSpace ? await target.evaluate((row, edge) => {
      const rect = row.closest('table')!.getBoundingClientRect();
      return edge === 'first' ? rect.top - 28 : rect.bottom + 44;
    }, edge) : bounds.y + bounds.height / 2;
    await page.mouse.move(bounds.x + 42, y, { steps: 6 });
    await page.mouse.move(bounds.x + 43, y);
    const line = target.and(page.locator(`[data-table-row-insert="${edge === 'first' ? 'after' : 'before'}"]`));
    await line.waitFor();
    await page.mouse.up();
    await line.waitFor({ state: 'detached' });
  };
  stage = 'showing row contents beneath the pointer and cancelling without a move';
  await startTableRowDrag(mainTable, 'source-hidden');
  const previewRow = dragPreview.locator('[data-table-drag-preview-row="source-hidden"]');
  await previewRow.locator('[data-property-id="title"]').getByText('숨길 업무', { exact: true }).waitFor();
  await previewRow.locator('[data-property-id="source-note"]').getByText('공유된 메모', { exact: true }).waitFor();
  const initialPreviewPosition = await dragPreview.boundingBox();
  assert.ok(initialPreviewPosition);
  const beforeTitle = await mainTable.locator('tr[data-row-id="source-visible"] [data-property-id="title"]').boundingBox();
  assert.ok(beforeTitle);
  await page.mouse.move(beforeTitle.x + 30, beforeTitle.y + 3, { steps: 6 });
  await page.mouse.move(beforeTitle.x + 31, beforeTitle.y + 3);
  const movedPreviewPosition = await dragPreview.boundingBox();
  assert.ok(movedPreviewPosition && movedPreviewPosition.x > initialPreviewPosition.x &&
    movedPreviewPosition.y < initialPreviewPosition.y);
  assert.deepEqual(await tableRowIds(mainTable), ['source-visible', 'source-hidden']);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await dragPreview.waitFor({ state: 'detached' });
  assert.deepEqual(await tableRowIds(mainTable), ['source-visible', 'source-hidden']);

  stage = 'dropping the table row and confirming removal of a saved sort';
  const manualMove = page.waitForResponse((response) => response.url().endsWith(`${tasksSourceApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'view.row.move');
  await dragTableRowBefore(mainTable, 'source-hidden', 'source-visible');
  assert.equal((await manualMove).status(), 200);
  await dragPreview.waitFor({ state: 'detached' });
  console.log('Verified: table row titles and property values follow the pointer, with cleanup after cancellation and drop');
  await tableHistory(mainTable, tasksSourceApi, 'undo');
  assert.deepEqual(await tableRowIds(mainTable), ['source-visible', 'source-hidden']);
  await tableHistory(mainTable, tasksSourceApi, 'redo');
  await page.reload();
  await mainTable.locator('tr[data-row-id="source-hidden"]').first().waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['source-hidden', 'source-visible']);

  stage = 'reordering rows from blank page space above and below the table';
  const moveToEdge = async (from: string, edge: 'first' | 'last', inPageSpace: boolean) => {
    const saved = page.waitForResponse((response) => response.url().endsWith(`${tasksSourceApi}/mutate`) &&
      response.request().postDataJSON()?.type === 'view.row.move');
    await dropTableRowAtEdge(mainTable, from, edge, inPageSpace);
    const response = await saved;
    assert.equal(response.status(), 200);
    assert.equal(response.request().postDataJSON().rowId, from);
    assert.equal(response.request().postDataJSON().beforeId, edge === 'first' ? 'source-visible' : null);
  };
  await moveToEdge('source-hidden', 'last', false);
  await moveToEdge('source-hidden', 'first', false);
  await moveToEdge('source-hidden', 'last', true);
  await mainTable.locator('tr[data-row-id]').first().and(page.locator('tr[data-row-id="source-visible"]')).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['source-visible', 'source-hidden']);
  await moveToEdge('source-hidden', 'first', true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await mainTable.locator('tr[data-row-id="source-hidden"]').waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['source-hidden', 'source-visible']);
  console.log('Verified: drops in the page space beneath or above the table append or prepend rows and both persist');

  stage = 'confirming removal of a saved sort when reordering onto the table header';
  const tableSort = [{ propertyId: 'title', direction: 'asc' as const }];
  await mutate({ type: 'view.update', id: 'default', patch: { sorts: tableSort } }, tasksSource.id);
  await page.reload();
  await mainTable.locator('tr[data-row-id="source-hidden"]').first().waitFor();
  const [sortHead, sortTail] = await tableRowIds(mainTable);
  assert.ok(sortHead && sortTail);
  const removeSortDialog = page.getByRole('dialog', { name: t('dbx.table.removeSorts'), exact: true });
  await dropTableRowAtEdge(mainTable, sortTail, 'first');
  await removeSortDialog.getByRole('button', { name: t('dbx.table.keepSorts'), exact: true }).click();
  assert.deepEqual(await tableRowIds(mainTable), [sortHead, sortTail]);
  assert.deepEqual((await sourceData()).views[0]?.sorts, tableSort);
  await dropTableRowAtEdge(mainTable, sortTail, 'first', true);
  await removeSortDialog.getByRole('button', { name: t('dbx.table.removeSortsConfirm'), exact: true }).click();
  await removeSortDialog.waitFor({ state: 'detached' });
  await tableHistory(mainTable, tasksSourceApi, 'undo');
  assert.deepEqual(await tableRowIds(mainTable), [sortHead, sortTail]);
  assert.deepEqual((await sourceData()).views[0]?.sorts, tableSort);
  await tableHistory(mainTable, tasksSourceApi, 'redo');
  await page.reload();
  await mainTable.locator('tr[data-row-id="source-hidden"]').first().waitFor();
  assert.deepEqual(await tableRowIds(mainTable), [sortTail, sortHead]);
  assert.deepEqual((await sourceData()).views[0]?.sorts, []);

  const reorderLinkedHost = await create('연결 보기 행 순서');
  const reorderLinkedId = crypto.randomUUID();
  await request(owner, `/api/database/${reorderLinkedHost.id}/linked-sources`, 'POST', { id: reorderLinkedId, sourceId: tasksSource.id });
  await page.goto(`${origin}/${reorderLinkedHost.id}?view=${reorderLinkedId}`);
  await linkedTable.locator('tr[data-row-id="source-hidden"]').first().waitFor();
  const underlyingOrder = (await sourceData()).views[0]?.rowOrder;
  const linkedOrderSave = page.waitForResponse((response) => response.url().endsWith(`/api/database/linked/${reorderLinkedId}/row-move`) &&
    response.request().method() === 'POST');
  await dropTableRowAtEdge(linkedTable, 'source-hidden', 'first', true);
  assert.equal((await linkedOrderSave).status(), 200);
  await tableHistory(linkedTable, tasksSourceApi, 'undo');
  assert.deepEqual(await tableRowIds(linkedTable), ['source-visible', 'source-hidden']);
  await tableHistory(linkedTable, tasksSourceApi, 'redo');
  await page.reload();
  await linkedTable.locator('tr[data-row-id="source-hidden"]').first().waitFor();
  assert.deepEqual(await tableRowIds(linkedTable), ['source-hidden', 'source-visible']);
  assert.deepEqual((await sourceData()).views[0]?.rowOrder, underlyingOrder);
  const linkedOrderApi = `/api/database/linked/${reorderLinkedId}`;
  const linkedReorderView = async () => request<{ data: DbData; viewRevision: string }>(owner, linkedOrderApi);
  const linkedManualView = await linkedReorderView();
  await request(owner, linkedOrderApi, 'PATCH', {
    view: { ...linkedManualView.data.views[0], sorts: tableSort }, viewRevision: linkedManualView.viewRevision,
  });
  await page.reload();
  await dragTableRowBefore(linkedTable, sortTail, sortHead);
  await removeSortDialog.getByRole('button', { name: t('dbx.table.removeSortsConfirm'), exact: true }).click();
  await removeSortDialog.waitFor({ state: 'detached' });
  await tableHistory(linkedTable, tasksSourceApi, 'undo');
  assert.deepEqual((await linkedReorderView()).data.views[0]?.sorts, tableSort);
  await tableHistory(linkedTable, tasksSourceApi, 'redo');
  assert.deepEqual((await linkedReorderView()).data.views[0]?.sorts, []);
  assert.deepEqual((await sourceData()).views[0]?.sorts, []);
  console.log('Verified: table order undo and redo restore the position, restore removed sorts, and keep linked history local to the view');

  stage = 'reordering the standalone linked table from the page margin';
  await page.goto(`${origin}/${tasksSource.id}?linkedView=${reorderLinkedId}`);
  const standaloneTable = page.locator('.qdb-page > .quilt-linked-database .qdb-table');
  await standaloneTable.locator('tr[data-row-id]').first().waitFor();
  const [firstLinkedRow, lastLinkedRow] = await tableRowIds(standaloneTable);
  assert.ok(firstLinkedRow && lastLinkedRow);
  const standaloneOrderSave = page.waitForResponse((response) => response.url().endsWith(`${linkedOrderApi}/row-move`) &&
    response.request().method() === 'POST');
  await dropTableRowAtEdge(standaloneTable, firstLinkedRow, 'last', true);
  assert.equal((await standaloneOrderSave).status(), 200);
  await page.reload();
  await standaloneTable.locator('tr[data-row-id]').first().waitFor();
  assert.deepEqual(await tableRowIds(standaloneTable), [lastLinkedRow, firstLinkedRow]);
  assert.deepEqual((await sourceData()).views[0]?.rowOrder, underlyingOrder);

  stage = 'moving grouped table rows without clearing the sort or manual order';
  const groupMoveSource = await create('상태 그룹 이동 원본');
  const groupMoveApi = `/api/database/${groupMoveSource.id}`;
  const groupMovePropertyId = 'handoff';
  await mutate({ type: 'property.add', property: {
    id: groupMovePropertyId, name: '이동 상태', type: 'status', options: [
      { id: 'ready', name: '이동 대기', color: 'gray', statusCategory: 'todo' },
      { id: 'working', name: '이동 작업 중', color: 'blue', statusCategory: 'inProgress' },
      { id: 'completed', name: '이동 완료', color: 'green', statusCategory: 'complete' },
    ],
  } }, groupMoveSource.id);
  const groupMoveStamp = new Date().toISOString();
  const originalGroupOrder = ['group-move-alpha', 'group-move-bravo'];
  for (const [id, title, state] of [
    [originalGroupOrder[0], 'Alpha', 'ready'], [originalGroupOrder[1], 'Bravo', 'working'],
  ]) await mutate({ type: 'row.add', row: {
    id, cells: { title, [groupMovePropertyId]: state }, createdAt: groupMoveStamp, updatedAt: groupMoveStamp,
  } }, groupMoveSource.id);
  await mutate({ type: 'view.update', id: 'default', patch: {
    groupBy: groupMovePropertyId, groupSettings: { propertyId: groupMovePropertyId, hideEmpty: false },
    sorts: tableSort, rowOrder: originalGroupOrder,
  } }, groupMoveSource.id);
  const completedTableGroup = (table: Locator) => table.locator('tbody[data-group-key]').filter({
    has: page.locator('.qdb-group-row').getByText('이동 완료', { exact: true }),
  });
  const groupMoveHandle = (table: Locator, id: string) =>
    table.locator(`tr[data-row-id="${id}"]`).getByRole('button', { name: t('dbx.rowActions'), exact: true });
  const waitForGroupedRowUpdate = () => page.waitForResponse((response) => response.url().endsWith(`${groupMoveApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'row.update');
  await page.goto(`${origin}/${groupMoveSource.id}`);
  const alphaTableHandle = groupMoveHandle(mainTable, originalGroupOrder[0]);
  await mainTable.locator(`tr[data-row-id="${originalGroupOrder[0]}"]`).hover();
  const emptyGroupUpdate = waitForGroupedRowUpdate();
  await alphaTableHandle.dragTo(completedTableGroup(mainTable).getByRole('button', { name: t('dbx.tableNewPage'), exact: true }));
  assert.equal((await emptyGroupUpdate).status(), 200);
  await completedTableGroup(mainTable).locator(`tr[data-row-id="${originalGroupOrder[0]}"]`).waitFor();
  assert.equal(await removeSortDialog.count(), 0);
  await page.reload();
  await completedTableGroup(mainTable).locator(`tr[data-row-id="${originalGroupOrder[0]}"]`).waitFor();
  const groupedSourceState = async () => request<DbData>(owner, groupMoveApi);
  assert.deepEqual((await groupedSourceState()).views[0]?.sorts, tableSort);
  assert.deepEqual((await groupedSourceState()).views[0]?.rowOrder, originalGroupOrder);
  assert.equal((await groupedSourceState()).rows.find(({ id }) => id === originalGroupOrder[0])?.cells[groupMovePropertyId], 'completed');

  const groupMoveLinkHost = await create('상태 그룹 이동 연결 보기');
  const groupMoveLinkId = crypto.randomUUID();
  const groupMoveLinkApi = `/api/database/linked/${groupMoveLinkId}`;
  await request(owner, `/api/database/${groupMoveLinkHost.id}/linked-sources`, 'POST', {
    id: groupMoveLinkId, sourceId: groupMoveSource.id,
  });
  const groupCopyOptions = await request<{ viewRevision: string }>(owner, `${groupMoveLinkApi}/copy-views`);
  await request(owner, `${groupMoveLinkApi}/copy-view`, 'POST', { sourceViewId: 'default', viewRevision: groupCopyOptions.viewRevision });
  await page.goto(`${origin}/${groupMoveLinkHost.id}?view=${groupMoveLinkId}`);
  const linkedGroupUpdate = waitForGroupedRowUpdate();
  await dragTableRowBefore(linkedTable, originalGroupOrder[1], originalGroupOrder[0]);
  assert.equal((await linkedGroupUpdate).status(), 200);
  await completedTableGroup(linkedTable).locator(`tr[data-row-id="${originalGroupOrder[1]}"]`).waitFor();
  assert.equal(await removeSortDialog.count(), 0);
  assert.deepEqual(await tableRowIds(completedTableGroup(linkedTable)), originalGroupOrder);
  const linkedGroupState = await request<{ data: DbData }>(owner, groupMoveLinkApi);
  assert.deepEqual(linkedGroupState.data.views[0]?.sorts, tableSort);
  assert.deepEqual(linkedGroupState.data.views[0]?.rowOrder, originalGroupOrder);
  assert.equal((await groupedSourceState()).rows.find(({ id }) => id === originalGroupOrder[1])?.cells[groupMovePropertyId], 'completed');
  console.log('Verified: dropping rows into empty and populated groups saves their status without editing the view order or sorts');

  stage = 'dragging selected rows together across and within table groups';
  const [moveAlpha, moveBravo] = originalGroupOrder;
  const moveCharlie = 'group-move-charlie';
  const moveDelta = 'group-move-delta';
  for (const [id, title] of [[moveCharlie, 'Charlie'], [moveDelta, 'Delta']]) {
    await mutate({ type: 'row.add', row: {
      id, cells: { title, [groupMovePropertyId]: 'working' }, createdAt: groupMoveStamp, updatedAt: groupMoveStamp,
    } }, groupMoveSource.id);
  }
  const groupRowSelection = (table: Locator, id: string) => table.locator(`tr[data-row-id="${id}"]`).getByRole('checkbox');
  await page.reload();
  await groupRowSelection(linkedTable, moveAlpha).check();
  await groupRowSelection(linkedTable, moveBravo).check();
  const groupBulkUpdate = page.waitForResponse((response) => response.url().endsWith(`${groupMoveApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'row.paste');
  await dragTableRowBefore(linkedTable, moveBravo, moveCharlie);
  assert.equal((await groupBulkUpdate).status(), 200);
  const workingTableGroup = (table: Locator) => table.locator('tbody[data-group-key]').filter({
    has: page.locator('.qdb-group-row').getByText('이동 작업 중', { exact: true }),
  });
  await groupRowSelection(workingTableGroup(linkedTable), moveBravo).waitFor();
  await page.waitForFunction(() => ['group-move-alpha', 'group-move-bravo'].every((id) =>
    document.querySelector(`tr[data-row-id="${id}"]`)?.getAttribute('aria-selected') === 'true'));
  assert.deepEqual(await tableRowIds(workingTableGroup(linkedTable)), [moveAlpha, moveBravo, moveCharlie, moveDelta]);
  assert.equal(await removeSortDialog.count(), 0);
  const afterBulkMove = await request<{ data: DbData }>(owner, groupMoveLinkApi);
  assert.deepEqual(afterBulkMove.data.views[0]?.sorts, tableSort);
  assert.deepEqual(afterBulkMove.data.views[0]?.rowOrder, originalGroupOrder);

  await page.goto(`${origin}/${groupMoveSource.id}`);
  await groupRowSelection(mainTable, moveDelta).check();
  await groupRowSelection(mainTable, moveBravo).check();
  await dragTableRowBefore(mainTable, moveDelta, moveAlpha);
  await removeSortDialog.getByRole('button', { name: t('dbx.table.removeSortsConfirm'), exact: true }).click();
  await removeSortDialog.waitFor({ state: 'detached' });
  await page.reload();
  await workingTableGroup(mainTable).locator(`tr[data-row-id="${moveDelta}"]`).waitFor();
  assert.deepEqual(await tableRowIds(workingTableGroup(mainTable)), [moveBravo, moveDelta, moveAlpha, moveCharlie]);
  assert.deepEqual((await groupedSourceState()).views[0]?.sorts, []);
  await groupRowSelection(mainTable, moveCharlie).check();
  await groupRowSelection(mainTable, moveAlpha).check();
  await startTableRowDrag(mainTable, moveCharlie);
  assert.deepEqual(await dragPreview.locator('[data-table-drag-preview-row]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-table-drag-preview-row'))), [moveAlpha, moveCharlie]);
  await page.keyboard.down('Escape');
  await dragPreview.waitFor({ state: 'detached' });
  await page.mouse.up();
  await page.keyboard.up('Escape');
  await groupRowSelection(mainTable, moveAlpha).and(page.locator('[aria-checked="false"]')).waitFor();
  assert.equal(await groupRowSelection(mainTable, moveCharlie).getAttribute('aria-checked'), 'false');
  assert.deepEqual(await tableRowIds(workingTableGroup(mainTable)), [moveBravo, moveDelta, moveAlpha, moveCharlie]);
  await groupRowSelection(mainTable, moveAlpha).check();
  await groupRowSelection(mainTable, moveCharlie).check();

  stage = 'releasing a table row drag beside the table retains the selection and order';
  await startTableRowDrag(mainTable, moveBravo);
  const tableBounds = await mainTable.boundingBox();
  assert.ok(tableBounds && tableBounds.x > 24);
  const sideY = tableBounds.y + tableBounds.height / 2;
  await page.mouse.move(tableBounds.x - 24, sideY, { steps: 6 });
  await page.mouse.move(tableBounds.x - 23, sideY);
  await page.mouse.up();
  await dragPreview.waitFor({ state: 'detached' });
  assert.deepEqual(await tableRowIds(workingTableGroup(mainTable)), [moveBravo, moveDelta, moveAlpha, moveCharlie]);
  assert.equal(await groupRowSelection(mainTable, moveAlpha).getAttribute('aria-checked'), 'true');
  assert.equal(await groupRowSelection(mainTable, moveCharlie).getAttribute('aria-checked'), 'true');

  stage = 'dragging only the selected rows from an unselected table handle';
  await startTableRowDrag(mainTable, moveBravo);
  assert.deepEqual(await dragPreview.locator('[data-table-drag-preview-row]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-table-drag-preview-row'))), [moveAlpha, moveCharlie]);
  assert.equal(await groupRowSelection(mainTable, moveBravo).getAttribute('aria-checked'), 'false');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await dragPreview.waitFor({ state: 'detached' });
  await groupRowSelection(mainTable, moveAlpha).and(page.locator('[aria-checked="false"]')).waitFor();
  await groupRowSelection(mainTable, moveAlpha).check();
  await groupRowSelection(mainTable, moveCharlie).check();
  const multiTableOrder = page.waitForResponse((response) => response.url().endsWith(`${groupMoveApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'view.row.move');
  await dropTableRowAtEdge(workingTableGroup(mainTable), moveBravo, 'first');
  const multiOrderResponse = await multiTableOrder;
  assert.equal(multiOrderResponse.status(), 200);
  assert.deepEqual(multiOrderResponse.request().postDataJSON().rowIds, [moveAlpha, moveCharlie]);
  assert.equal(await groupRowSelection(mainTable, moveBravo).getAttribute('aria-checked'), 'false');
  assert.equal(await groupRowSelection(mainTable, moveAlpha).getAttribute('aria-checked'), 'true');
  assert.equal(await groupRowSelection(mainTable, moveCharlie).getAttribute('aria-checked'), 'true');
  await page.reload();
  await workingTableGroup(mainTable).locator(`tr[data-row-id="${moveDelta}"]`).waitFor();
  assert.deepEqual(await tableRowIds(workingTableGroup(mainTable)), [moveAlpha, moveCharlie, moveBravo, moveDelta]);
  assert.deepEqual((await request<{ data: DbData }>(owner, groupMoveLinkApi)).data.views[0]?.sorts, tableSort);
  console.log('Verified: selected row drags retain selection on reclassification and keep relative row order after reordering');

  stage = 'reordering selected rows that originate in different table groups';
  const moveAlphaToReady = () => mutate({ type: 'row.update', id: moveAlpha, cells: { [groupMovePropertyId]: 'ready' } }, groupMoveSource.id);
  await moveAlphaToReady();
  await page.reload();
  await groupRowSelection(mainTable, moveAlpha).check();
  await groupRowSelection(mainTable, moveDelta).check();
  const nativeMixedMove = page.waitForResponse((response) => response.url().endsWith(`${groupMoveApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'view.row.groupMove');
  await dragTableRowBefore(mainTable, moveDelta, moveCharlie);
  assert.equal((await nativeMixedMove).status(), 200);
  const sourceMixedOrder = [moveAlpha, moveDelta, moveCharlie, moveBravo];
  await page.reload();
  await groupRowSelection(workingTableGroup(mainTable), moveAlpha).waitFor();
  assert.deepEqual(await tableRowIds(workingTableGroup(mainTable)), sourceMixedOrder);

  stage = 'reclassifying a mixed row selection without clearing a linked sort';
  await moveAlphaToReady();
  await page.goto(`${origin}/${groupMoveLinkHost.id}?view=${groupMoveLinkId}`);
  await groupRowSelection(linkedTable, moveAlpha).check();
  await groupRowSelection(linkedTable, moveBravo).check();
  const sortedMixedUpdate = page.waitForResponse((response) => response.url().endsWith(`${groupMoveApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'row.paste');
  await dragTableRowBefore(linkedTable, moveBravo, moveCharlie);
  assert.equal((await sortedMixedUpdate).status(), 200);
  await groupRowSelection(workingTableGroup(linkedTable), moveAlpha).waitFor();
  assert.equal(await removeSortDialog.count(), 0);
  assert.deepEqual(await tableRowIds(workingTableGroup(linkedTable)), [moveAlpha, moveBravo, moveCharlie, moveDelta]);
  const sortedMixedView = await request<{ data: DbData; viewRevision: string }>(owner, groupMoveLinkApi);
  assert.deepEqual(sortedMixedView.data.views[0]?.sorts, tableSort);
  assert.deepEqual(sortedMixedView.data.views[0]?.rowOrder, originalGroupOrder);

  stage = 'committing linked mixed row moves without modifying the source view order';
  const linkedManualOrder = [moveCharlie, moveBravo, moveAlpha, moveDelta];
  await request(owner, groupMoveLinkApi, 'PATCH', {
    viewRevision: sortedMixedView.viewRevision,
    view: { ...sortedMixedView.data.views[0], sorts: [], rowOrder: linkedManualOrder },
  });
  const sourceMixedRevision = (await moveAlphaToReady()).revision;
  const staleMixedMove = await owner.request.post(`${origin}${groupMoveLinkApi}/row-group-move`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { viewRevision: sortedMixedView.viewRevision, action: {
      type: 'view.row.groupMove', id: groupMoveLinkId, rowIds: [moveAlpha, moveBravo], beforeId: moveCharlie,
      propertyId: groupMovePropertyId, updates: [{ id: moveAlpha, value: 'working' }], expectedRevision: sourceMixedRevision,
    } },
  });
  assert.equal(staleMixedMove.status(), 409);
  assert.equal((await groupedSourceState()).rows.find(({ id }) => id === moveAlpha)?.cells[groupMovePropertyId], 'ready');
  assert.deepEqual((await request<{ data: DbData }>(owner, groupMoveLinkApi)).data.views[0]?.rowOrder, linkedManualOrder);

  await page.reload();
  await groupRowSelection(linkedTable, moveAlpha).check();
  await groupRowSelection(linkedTable, moveBravo).check();
  const linkedMixedMove = page.waitForResponse((response) => response.url().endsWith(`${groupMoveLinkApi}/row-move`));
  await dragTableRowBefore(linkedTable, moveAlpha, moveCharlie);
  assert.equal((await linkedMixedMove).status(), 200);
  await tableHistory(linkedTable, groupMoveApi, 'undo');
  assert.deepEqual(await tableRowIds(workingTableGroup(linkedTable)), linkedManualOrder);
  assert.equal((await groupedSourceState()).rows.find(({ id }) => id === moveAlpha)?.cells[groupMovePropertyId], 'working');
  await tableHistory(linkedTable, groupMoveApi, 'redo');
  await page.reload();
  await groupRowSelection(workingTableGroup(linkedTable), moveAlpha).waitFor();
  assert.deepEqual(await tableRowIds(workingTableGroup(linkedTable)), [moveAlpha, moveBravo, moveCharlie, moveDelta]);
  assert.deepEqual((await groupedSourceState()).views[0]?.rowOrder, sourceMixedOrder);
  console.log('Verified: mixed table row drags commit group and order together in native and linked views, preserve sorting, and reject stale linked moves');

  stage = 'moving table branches between the root and expanded sub-item rows';
  const dragSubItems = await create('하위 항목 드래그 검증');
  const dragSubItemsApi = `/api/database/${dragSubItems.id}`;
  const getDragSubItems = () => request<DbData>(owner, dragSubItemsApi);
  await mutate({ type: 'database.subItems', enabled: true }, dragSubItems.id);
  assert.equal((await getDragSubItems()).views[0]?.subItemsFilter, 'parents');
  for (const [id, title, parentRowId] of [
    ['drag-parent-a', 'Alpha'], ['drag-parent-b', 'Bravo'], ['drag-branch', 'Charlie'], ['drag-descendant', 'Delta', 'drag-branch'],
  ]) await mutate({ type: 'row.add', row: {
    id, cells: { title }, createdAt: groupMoveStamp, updatedAt: groupMoveStamp, ...(parentRowId && { parentRowId }),
  } }, dragSubItems.id);
  const subItemDropRow = (table: Locator, id: string) => table.locator(`tr[data-add-subitem-for="${id}"]`);
  const openSubItemDropRow = async (table: Locator, id: string) => {
    const toggle = table.locator(`tr[data-row-id="${id}"] button.qdb-subitem-toggle`);
    await toggle.waitFor();
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await subItemDropRow(table, id).waitFor();
  };
  const dragToSubItemDropRow = async (table: Locator, id: string, parentId: string) => {
    await table.locator(`tr[data-row-id="${id}"]`).hover();
    await groupMoveHandle(table, id).dragTo(subItemDropRow(table, parentId).getByRole('button'));
  };
  const waitForNativeParentMove = () => page.waitForResponse((response) => response.url().endsWith(`${dragSubItemsApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'view.row.parentMove');
  const branchRow = (table: Locator) => table.locator('tr[data-row-id="drag-branch"]');
  const descendantRow = (table: Locator) => table.locator('tr[data-row-id="drag-descendant"]');
  await page.goto(`${origin}/${dragSubItems.id}`);
  await branchRow(mainTable).waitFor();
  assert.equal(await branchRow(mainTable).locator('.qdb-subitem-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await descendantRow(mainTable).count(), 0);
  await page.getByRole('button', { name: t('dbx.header.openSearch'), exact: true }).click();
  const subItemSearch = page.getByRole('searchbox', { name: t('dbx.searchRows'), exact: true });
  await subItemSearch.fill('Delta');
  await descendantRow(mainTable).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-branch', 'drag-descendant']);
  await subItemSearch.fill('');
  await descendantRow(mainTable).waitFor({ state: 'hidden' });
  await openSubItemDropRow(mainTable, 'drag-branch');
  await openSubItemDropRow(mainTable, 'drag-parent-a');
  const nesting = waitForNativeParentMove();
  await dragToSubItemDropRow(mainTable, 'drag-branch', 'drag-parent-a');
  assert.equal((await nesting).status(), 200);
  const orderAfterNesting = (await getDragSubItems()).views[0]?.rowOrder;
  await tableHistory(mainTable, dragSubItemsApi, 'undo');
  assert.equal(await branchRow(mainTable).getAttribute('data-subitem-depth'), '0');
  assert.equal(await descendantRow(mainTable).getAttribute('data-subitem-depth'), '1');
  assert.deepEqual((await getDragSubItems()).views[0]?.rowOrder, orderAfterNesting);
  await tableHistory(mainTable, dragSubItemsApi, 'redo');
  assert.equal(await branchRow(mainTable).getAttribute('data-subitem-depth'), '1');
  const beforeNoOp = (await getDragSubItems()).revision;
  const samePosition = waitForNativeParentMove();
  await dragToSubItemDropRow(mainTable, 'drag-branch', 'drag-parent-a');
  const unchanged = (await (await samePosition).json()) as DbData;
  assert.equal(unchanged.revision, beforeNoOp);
  assert.equal(unchanged.rowHistory?.changed, false);
  await page.reload();
  await mainTable.locator('tr[data-row-id="drag-parent-a"]').waitFor();
  assert.equal(await branchRow(mainTable).count(), 0);
  await openSubItemDropRow(mainTable, 'drag-parent-a');
  assert.equal(await descendantRow(mainTable).count(), 0);
  await openSubItemDropRow(mainTable, 'drag-branch');
  await descendantRow(mainTable).waitFor();
  assert.equal(await branchRow(mainTable).getAttribute('data-subitem-depth'), '1');
  assert.equal(await descendantRow(mainTable).getAttribute('data-subitem-depth'), '2');
  const promoting = waitForNativeParentMove();
  await dragTableRowBefore(mainTable, 'drag-branch', 'drag-parent-b');
  const promotingResponse = await promoting;
  assert.equal(promotingResponse.status(), 200);
  const promotionHistoryId = ((await promotingResponse.json()) as DbData).rowHistory?.id;
  assert.ok(promotionHistoryId);
  await mutate({ type: 'row.reparent', id: 'drag-parent-a', parentRowId: 'drag-descendant' }, dragSubItems.id);
  const cyclicUndo = await owner.request.post(`${origin}${dragSubItemsApi}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'row.history', direction: 'undo', historyId: promotionHistoryId, requestId: crypto.randomUUID() },
  });
  assert.equal(cyclicUndo.status(), 409);
  const afterConflict = await getDragSubItems();
  assert.equal(afterConflict.rows.find(({ id }) => id === 'drag-branch')?.parentRowId, undefined);
  assert.equal(afterConflict.rows.find(({ id }) => id === 'drag-parent-a')?.parentRowId, 'drag-descendant');
  await mutate({ type: 'row.reparent', id: 'drag-parent-a', parentRowId: null }, dragSubItems.id);
  await tableHistory(mainTable, dragSubItemsApi, 'undo');
  assert.equal(await branchRow(mainTable).getAttribute('data-subitem-depth'), '1');
  await tableHistory(mainTable, dragSubItemsApi, 'redo');
  await page.reload();
  await openSubItemDropRow(mainTable, 'drag-branch');
  await descendantRow(mainTable).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-a', 'drag-branch', 'drag-descendant', 'drag-parent-b']);
  assert.equal(await branchRow(mainTable).getAttribute('data-subitem-depth'), '0');

  stage = 'nesting table rows without clearing a linked sort or moving the source view order';
  const dragSubItemsHost = await create('하위 항목 드래그 연결 보기');
  const dragSubItemsLink = crypto.randomUUID();
  const dragSubItemsLinkApi = `/api/database/linked/${dragSubItemsLink}`;
  await request(owner, `/api/database/${dragSubItemsHost.id}/linked-sources`, 'POST', {
    id: dragSubItemsLink, sourceId: dragSubItems.id,
  });
  const linkedDragView = await request<{ data: DbData; viewRevision: string }>(owner, dragSubItemsLinkApi);
  await request(owner, dragSubItemsLinkApi, 'PATCH', {
    view: { ...linkedDragView.data.views[0], sorts: tableSort }, viewRevision: linkedDragView.viewRevision,
  });
  const dragSourceOrder = (await getDragSubItems()).views[0]?.rowOrder;
  await page.goto(`${origin}/${dragSubItemsHost.id}?view=${dragSubItemsLink}`);
  await openSubItemDropRow(linkedTable, 'drag-branch');
  await openSubItemDropRow(linkedTable, 'drag-parent-b');
  const linkedNesting = page.waitForResponse((response) => response.url().endsWith(`${dragSubItemsLinkApi}/row-move`));
  await dragToSubItemDropRow(linkedTable, 'drag-branch', 'drag-parent-b');
  assert.equal((await linkedNesting).status(), 200);
  await mutate({ type: 'row.update', id: 'drag-descendant', cells: { title: 'Delta revised' } }, dragSubItems.id);
  await tableHistory(linkedTable, dragSubItemsApi, 'undo');
  assert.equal(await branchRow(linkedTable).getAttribute('data-subitem-depth'), '0');
  assert.equal(await descendantRow(linkedTable).getAttribute('data-subitem-depth'), '1');
  assert.ok((await descendantRow(linkedTable).textContent())?.includes('Delta revised'));
  const linkedUndo = await request<{ data: DbData }>(owner, dragSubItemsLinkApi);
  assert.deepEqual(linkedUndo.data.views[0]?.sorts, tableSort);
  await tableHistory(linkedTable, dragSubItemsApi, 'redo');
  await page.reload();
  await openSubItemDropRow(linkedTable, 'drag-parent-b');
  await openSubItemDropRow(linkedTable, 'drag-branch');
  await descendantRow(linkedTable).waitFor();
  assert.equal(await branchRow(linkedTable).getAttribute('data-subitem-depth'), '1');
  assert.equal(await descendantRow(linkedTable).getAttribute('data-subitem-depth'), '2');
  assert.equal(await removeSortDialog.count(), 0);
  const linkedAfterNesting = await request<{ data: DbData }>(owner, dragSubItemsLinkApi);
  assert.deepEqual(linkedAfterNesting.data.views[0]?.sorts, tableSort);
  assert.deepEqual((await getDragSubItems()).views[0]?.rowOrder, dragSourceOrder);
  const forbiddenNesting = await owner.request.post(`${origin}${dragSubItemsApi}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'view.row.parentMove', id: 'default', rowIds: ['drag-parent-b'], beforeId: null,
      parentRowId: 'drag-descendant', expectedRevision: (await getDragSubItems()).revision },
  });
  assert.equal(forbiddenNesting.status(), 400);
  await openSubItemDropRow(linkedTable, 'drag-parent-a');
  const addedFromSlot = page.waitForResponse((response) => response.url().endsWith(`${dragSubItemsApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'row.add');
  await subItemDropRow(linkedTable, 'drag-parent-a').getByRole('button').click();
  assert.equal((await addedFromSlot).status(), 200);
  assert.ok((await getDragSubItems()).rows.some(({ parentRowId }) => parentRowId === 'drag-parent-a'));
  console.log('Verified: nesting and promoting preserve branches, undo and redo restore the parent, cyclic undo is rejected, and linked sorts are preserved');

  stage = 'reordering rows across parent boundaries in a flat table';
  await mutate({ type: 'view.update', id: 'default', patch: { subItemsDisplay: 'flat', subItemsFilter: 'all' } }, dragSubItems.id);
  await page.goto(`${origin}/${dragSubItems.id}`);
  await descendantRow(mainTable).waitFor();
  const beforeFlatDrag = await tableRowIds(mainTable);
  assert.equal(await descendantRow(mainTable).getAttribute('data-subitem-depth'), null);
  const flatOrderSave = page.waitForResponse((response) => response.url().endsWith(`${dragSubItemsApi}/mutate`) &&
    response.request().postDataJSON()?.type === 'view.row.move');
  await dragTableRowBefore(mainTable, 'drag-descendant', 'drag-parent-a');
  assert.equal((await flatOrderSave).status(), 200);
  await tableHistory(mainTable, dragSubItemsApi, 'undo');
  assert.deepEqual(await tableRowIds(mainTable), beforeFlatDrag);
  await tableHistory(mainTable, dragSubItemsApi, 'redo');
  await page.reload();
  await descendantRow(mainTable).waitFor();
  assert.equal((await tableRowIds(mainTable))[0], 'drag-descendant');
  const flatSourceData = await getDragSubItems();
  assert.equal(flatSourceData.rows.find(({ id }) => id === 'drag-descendant')?.parentRowId, 'drag-branch');

  stage = 'showing direct child counts for flat views that include only parents';
  await mutate({ type: 'view.update', id: 'default', patch: { subItemsFilter: 'parents' } }, dragSubItems.id);
  await page.reload();
  const flatParentB = mainTable.locator('tr[data-row-id="drag-parent-b"]');
  await flatParentB.waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-a', 'drag-parent-b']);
  assert.equal(await flatParentB.locator('.qdb-cell-subitem-count').innerText(), '1');
  assert.equal(await mainTable.locator('tr[data-row-id="drag-parent-a"] .qdb-cell-subitem-count').innerText(), '1');

  stage = 'moving a selection across parents in an independently sorted flat linked view';
  const flatLink = await request<{ data: DbData; viewRevision: string }>(owner, dragSubItemsLinkApi);
  await request(owner, dragSubItemsLinkApi, 'PATCH', {
    view: { ...flatLink.data.views[0], subItemsDisplay: 'flat', subItemsFilter: 'all' }, viewRevision: flatLink.viewRevision,
  });
  await page.goto(`${origin}/${dragSubItemsHost.id}?view=${dragSubItemsLink}`);
  await groupRowSelection(linkedTable, 'drag-branch').check();
  await groupRowSelection(linkedTable, 'drag-descendant').check();
  await dragTableRowBefore(linkedTable, 'drag-descendant', 'drag-parent-a');
  await removeSortDialog.getByRole('button', { name: t('dbx.table.removeSortsConfirm'), exact: true }).click();
  await removeSortDialog.waitFor({ state: 'detached' });
  await page.reload();
  await descendantRow(linkedTable).waitFor();
  assert.deepEqual((await tableRowIds(linkedTable)).slice(0, 3), ['drag-branch', 'drag-descendant', 'drag-parent-a']);
  const afterFlatLinkedDrag = await getDragSubItems();
  assert.equal(afterFlatLinkedDrag.rows.find(({ id }) => id === 'drag-branch')?.parentRowId, 'drag-parent-b');
  assert.equal(afterFlatLinkedDrag.rows.find(({ id }) => id === 'drag-descendant')?.parentRowId, 'drag-branch');
  assert.deepEqual(afterFlatLinkedDrag.views[0]?.rowOrder, flatSourceData.views[0]?.rowOrder);
  console.log('Verified: flat table reordering leaves hierarchy intact, linked order is independent, and parents-only counts exclude grandchildren');

  stage = 'showing ancestor paths for nested table filter matches';
  const branchFilter = (value: string) => [{ id: 'branch-title-filter', propertyId: 'title', operator: 'contains' as const, value }];
  const setNestedFilter = (filter: 'all' | 'parents' | 'children', value: string) =>
    mutate({ type: 'view.update', id: 'default', patch: { subItemsDisplay: 'nested', subItemsFilter: filter, filters: branchFilter(value) } }, dragSubItems.id);
  await setNestedFilter('all', 'Delta revised');
  await page.goto(`${origin}/${dragSubItems.id}`);
  await descendantRow(mainTable).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-b', 'drag-branch', 'drag-descendant']);
  assert.equal(await descendantRow(mainTable).getAttribute('data-subitem-depth'), '2');
  const filterRootToggle = mainTable.locator('tr[data-row-id="drag-parent-b"] .qdb-subitem-toggle');
  await filterRootToggle.click();
  await descendantRow(mainTable).waitFor({ state: 'hidden' });
  await page.locator('.qdb-quick-filter-chip').filter({ hasText: 'Delta revised' }).click();
  const branchFilterInput = page.locator('.qdb-quick-filter-popover:popover-open').getByRole('textbox', { name: t('dbx.filterValue') });
  await branchFilterInput.fill('Charlie');
  await branchFilterInput.press('Enter');
  await branchRow(mainTable).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-b', 'drag-branch']);
  assert.equal(await filterRootToggle.getAttribute('aria-expanded'), 'true');

  stage = 'applying nested parent-only and child-only filters';
  await setNestedFilter('all', 'Bravo');
  await page.reload();
  await mainTable.locator('tr[data-row-id="drag-parent-b"]').waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-b']);
  await setNestedFilter('parents', 'Bravo');
  await page.reload();
  await mainTable.locator('tr[data-row-id="drag-parent-b"]').waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-b']);
  await openSubItemDropRow(mainTable, 'drag-parent-b');
  await openSubItemDropRow(mainTable, 'drag-branch');
  await descendantRow(mainTable).waitFor();
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-b', 'drag-branch', 'drag-descendant']);
  await setNestedFilter('children', 'Bravo');
  await page.reload();
  await mainTable.waitFor();
  assert.deepEqual(await tableRowIds(mainTable), []);

  const branchGroupProperty = 'branch-group';
  await mutate({ type: 'property.add', property: {
    id: branchGroupProperty, name: '작업 분류', type: 'select', options: [
      { id: 'parent-group', name: '상위 행 그룹', color: 'blue' },
      { id: 'child-group', name: '하위 행 그룹', color: 'green' },
    ],
  } }, dragSubItems.id);
  await mutate({ type: 'row.update', id: 'drag-parent-b', cells: { [branchGroupProperty]: 'parent-group' } }, dragSubItems.id);
  await mutate({ type: 'row.update', id: 'drag-descendant', cells: { [branchGroupProperty]: 'child-group' } }, dragSubItems.id);
  const linkedFilterView = await request<{ data: DbData; viewRevision: string }>(owner, dragSubItemsLinkApi);
  await request(owner, dragSubItemsLinkApi, 'PATCH', {
    view: { ...linkedFilterView.data.views[0], subItemsDisplay: 'nested', subItemsFilter: 'children', filters: branchFilter('Delta revised'),
      groupBy: branchGroupProperty, groupSettings: { propertyId: branchGroupProperty, hideEmpty: true } },
    viewRevision: linkedFilterView.viewRevision,
  });
  await page.goto(`${origin}/${dragSubItemsHost.id}?view=${dragSubItemsLink}`);
  await descendantRow(linkedTable).waitFor();
  assert.deepEqual(await tableRowIds(linkedTable), ['drag-parent-b', 'drag-branch', 'drag-descendant']);
  assert.deepEqual(await tableRowIds(linkedTable.getByRole('rowgroup', { name: '상위 행 그룹', exact: true })),
    ['drag-parent-b', 'drag-branch', 'drag-descendant']);
  assert.equal(await descendantRow(linkedTable).getAttribute('data-subitem-depth'), '2');
  console.log('Verified: nested filter matches retain their ancestor path in native and linked views, and changing the filter reopens the matching branch');

  stage = 'starting a new table with the default sub-item settings';
  await mutate({ type: 'view.update', id: 'default', patch: { subItemsFilter: 'children', subItemsDisplay: 'flat', filters: [] } }, dragSubItems.id);
  await page.goto(`${origin}/${dragSubItems.id}`);
  await descendantRow(mainTable).waitFor();
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  const freshSubItemSettings = page.locator('dialog.qdb-settings');
  await freshSubItemSettings.getByRole('button', { name: t('dbx.layout.table'), exact: true }).click();
  await freshSubItemSettings.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  const freshSubItemViewName = '새 하위 항목 기본 보기';
  await freshSubItemSettings.getByLabel(t('dbx.viewName'), { exact: true }).fill(freshSubItemViewName);
  await freshSubItemSettings.getByRole('button', { name: t('dbx.subItems.settings'), exact: true }).click();
  assert.equal(await freshSubItemSettings.getByLabel(t('dbx.subItems.display'), { exact: true }).inputValue(), 'nested');
  assert.equal(await freshSubItemSettings.getByLabel(t('dbx.subItems.filter'), { exact: true }).inputValue(), 'parents');
  await freshSubItemSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await freshSubItemSettings.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: freshSubItemViewName, exact: true }).waitFor();
  const savedSubItemViews = (await getDragSubItems()).views;
  assert.equal(savedSubItemViews.find(({ name }) => name === freshSubItemViewName)?.subItemsFilter, 'parents');
  assert.equal(savedSubItemViews.find(({ id }) => id === 'default')?.subItemsFilter, 'children');
  assert.deepEqual(await tableRowIds(mainTable), ['drag-parent-a', 'drag-parent-b']);
  console.log('Verified: a fresh table uses the sub-item defaults even when created from a flat, children-only view');
  await page.goto(`${origin}/${sourcesHost.id}`);

  stage = 'choosing and dismissing a view when connecting an existing source';
  for (const copySavedView of [true, false]) {
    const host = await create(copySavedView ? '원본 보기를 복제할 데이터베이스' : '보기 선택을 닫을 데이터베이스');
    await page.goto(`${origin}/${host.id}`);
    await manageSources(page.locator('.qdb-page > .qdb-toolbar'));
    await sourceManager.getByRole('button', { name: t('dbx.dataSources.link'), exact: true }).click();
    await sourceSearch.getByRole('searchbox').fill(tasksSource.title);
    await sourceSearch.getByRole('button', { name: tasksSource.title, exact: true }).click();
    const savedViewButton = linkedSourceViewChoice.getByRole('button', { name: '원본에서 거른 보기', exact: true });
    await savedViewButton.waitFor();
    assert.equal(await hostTabs.getByRole('tab').count(), 2);
    if (copySavedView) await savedViewButton.click();
    else await page.keyboard.press('Escape');
    await linkedSourceViewChoice.waitFor({ state: 'detached' });
    await page.reload();
    await linkedTable.locator('[data-row-id="source-visible"]').waitFor();
    assert.equal(await hostTabs.getByRole('tab', { name: '원본에서 거른 보기', exact: true }).count(), copySavedView ? 1 : 0);
    assert.equal(await linkedTable.locator('[data-row-id="source-hidden"]').count(), copySavedView ? 0 : 1);
  }
  await page.goto(`${origin}/${sourcesHost.id}`);
  console.log('Verified: linking copies the chosen saved view or retains the new table when the choice is dismissed');

  stage = 'leaving and reconnecting placeholder tables in documents';
  for (const choice of ['copy', 'escape', 'blank'] as const) {
    const doc = await request<Page>(owner, '/api/pages', 'POST', { title: `문서 인라인 연결 ${choice}`, type: 'doc' });
    await page.goto(`${origin}/${doc.id}`);
    const editor = page.locator('.quilt-editor');
    await editor.locator('.quilt-editable[contenteditable=true]').first().press('/');
    await page.getByRole('combobox', { name: t('slash.search'), exact: true }).fill('linked');
    await page.getByRole('option', { name: t('dbx.link.insert'), exact: true }).click();
    const documentPicker = page.getByRole('dialog', { name: t('dbx.link.insert'), exact: true });
    const placeholder = editor.getByRole('button', { name: t('dbx.link.connectSource'), exact: true });
    await documentPicker.waitFor();
    if (choice === 'blank') {
      await documentPicker.getByRole('button', { name: t('dbx.dataSources.empty'), exact: true }).click();
      const emptyTable = editor.locator('.quilt-linked-database').getByRole('grid', { name: t('dbx.layout.table'), exact: true });
      await emptyTable.waitFor();
      assert.equal(await placeholder.count(), 0);
      await page.reload();
      await emptyTable.waitFor();
      continue;
    }
    if (choice === 'copy') {
      await page.keyboard.press('Escape');
      await placeholder.waitFor();
      await page.waitForFunction(async (id) => {
        const res = await fetch(`/api/pages/${id}`);
        if (!res.ok) return false;
        const { content } = await res.json() as { content: string };
        return JSON.parse(content).some((block: { type: string; props: { linkedViewId?: string } }) =>
          block.type === 'linkedDatabase' && !block.props.linkedViewId);
      }, doc.id);
      await page.reload();
      await placeholder.click();
    }
    await documentPicker.getByRole('searchbox', { name: t('dbx.link.searchDatabases'), exact: true }).fill(tasksSource.title);
    await documentPicker.getByRole('button', { name: tasksSource.title, exact: true }).click();
    const template = documentPicker.getByRole('button', { name: '원본에서 거른 보기', exact: true });
    await template.waitFor();
    if (choice === 'copy') await template.click();
    else await page.keyboard.press('Escape');
    await documentPicker.waitFor({ state: 'hidden' });
    const connected = editor.locator('.quilt-linked-database');
    await connected.locator('[data-row-id="source-visible"]').waitFor();
    assert.equal(await placeholder.count(), 0);
    if (choice === 'copy') await connected.locator('[data-row-id="source-hidden"]').waitFor({ state: 'detached' });
    await page.reload();
    await connected.locator('[data-row-id="source-visible"]').waitFor();
    assert.equal(await connected.locator('[data-row-id="source-hidden"]').count(), choice === 'copy' ? 0 : 1);
  }
  await page.goto(`${origin}/${sourcesHost.id}`);
  console.log('Verified: inline tables survive cancellation, reconnect in place, copy a source view, or create an empty database');

  stage = 'creating owned data sources';
  await manageSources(page.locator('.qdb-page > .qdb-toolbar'));
  await sourceManager.getByRole('button', { name: t('dbx.dataSources.add'), exact: true }).click();
  const addSourceDialog = page.getByRole('dialog', { name: t('dbx.dataSources.add'), exact: true });
  await addSourceDialog.getByRole('button', { name: t('dbx.dataSources.empty'), exact: true }).click();
  await addSourceDialog.waitFor({ state: 'detached' });
  await linkedTable.getByText('새 데이터 소스', { exact: true }).waitFor();
  const ownedViewId = new URL(page.url()).searchParams.get('view');
  assert.ok(ownedViewId && ownedViewId !== anchoredViewId);
  assert.equal(await hostTabs.getByRole('tab').count(), 2);
  assert.equal(await linkedTable.getByRole('link', { name: t('dbx.link.openSource'), exact: true }).count(), 0);
  await linkedTable.getByRole('button', { name: t('dbx.tableNewPage'), exact: true }).click();
  const ownedRowTitle = linkedTable.locator('tbody tr[data-row-id] td[data-property-id="title"]');
  const ownedTitleEditor = ownedRowTitle.getByRole('textbox');
  await ownedTitleEditor.fill('두 번째 소스에만 있는 행');
  await ownedTitleEditor.press('Enter');
  await ownedRowTitle.getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  await hostTabs.getByRole('tab', { selected: false }).click();
  await linkedTable.waitFor({ state: 'detached' });
  assert.equal(await page.getByText('두 번째 소스에만 있는 행', { exact: true }).count(), 0);
  await hostTabs.getByRole('tab', { selected: false }).click();
  await manageSources(linkedTable);
  const originalSources = sourceManager.getByRole('region', { name: t('dbx.dataSources.original'), exact: true });
  await originalSources.getByRole('button', { name: t('dbx.dataSources.actions', { name: '새 데이터 소스' }), exact: true }).click();
  await page.getByRole('menuitem', { name: t('dbx.dataSources.rename'), exact: true }).click();
  const renameSourceDialog = page.getByRole('dialog', { name: t('dbx.dataSources.rename'), exact: true });
  await renameSourceDialog.getByRole('textbox', { name: t('dbx.dataSources.name'), exact: true }).fill('계획 소스');
  await renameSourceDialog.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await originalSources.getByText('계획 소스', { exact: true }).waitFor();
  assert.equal(await sourceManager.getByRole('region', { name: t('dbx.dataSources.linked'), exact: true })
    .getByText('계획 소스', { exact: true }).count(), 0);
  await sourceManager.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await page.reload();
  await linkedTable.getByText('계획 소스', { exact: true }).waitFor();
  await ownedRowTitle.getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  await viewer.goto(`${origin}/${sourcesHost.id}?view=${ownedViewId}`);
  await viewer.locator('.quilt-database-source-view').getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  assert.equal(await viewer.locator('.quilt-database-source-view').getByRole('button', { name: t('dbx.tableNewPage'), exact: true }).count(), 0);
  console.log('Verified: creating, renaming, and reloading an owned source preserves its own rows and inherited read access');

  stage = 'trashing and restoring an owned data source';
  await manageSources(linkedTable);
  const openSourceTrash = async () => {
    await originalSources.getByRole('button', { name: t('dbx.dataSources.actions', { name: '계획 소스' }), exact: true }).click();
    await page.getByRole('menuitem', { name: t('page.actions.trash'), exact: true }).click();
    return page.getByRole('dialog', { name: t('dbx.dataSources.trashTitle', { name: '계획 소스' }), exact: true });
  };
  const sourceTrashDialog = await openSourceTrash();
  await sourceTrashDialog.getByText(t('dbx.dataSources.trashMessage', { count: '1' }), { exact: true }).waitFor();
  await sourceTrashDialog.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await originalSources.getByText('계획 소스', { exact: true }).waitFor();
  await openSourceTrash();
  await sourceTrashDialog.getByRole('button', { name: t('dbx.dataSources.trashConfirm'), exact: true }).click();
  await sourceManager.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await linkedTable.waitFor({ state: 'detached' });
  assert.equal(await hostTabs.getByRole('tab').count(), 1);
  await page.goto(`${origin}/trash?q=${encodeURIComponent('계획 소스')}`);
  const sourceTrashEntry = page.locator('[data-trash-id]').filter({ hasText: '계획 소스' });
  await sourceTrashEntry.locator('[data-trash-restore]').click();
  await page.waitForURL(`${origin}/${sourcesHost.id}?view=${ownedViewId}`);
  await ownedRowTitle.getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  console.log('Verified: moving an owned source to Trash confirms the view count and restore reopens its saved view and rows');

  stage = 'moving a data source to a database and to a live document';
  const moveDatabase = await create('소스를 받을 데이터베이스');
  const moveDocument = await request<Page>(owner, '/api/pages', 'POST', { title: '소스를 받을 문서', type: 'doc' });
  const liveMoveDoc = await owner.newPage();
  liveMoveDoc.on('pageerror', (error) => errors.push(error.message));
  await liveMoveDoc.goto(`${origin}/${moveDocument.id}`);
  await liveMoveDoc.locator('.quilt-editable[contenteditable=true]').first().waitFor();
  await page.reload();
  const selectSourceDestination = async (title: string) => {
    await manageSources(linkedTable);
    await originalSources.getByRole('button', { name: t('dbx.dataSources.actions', { name: '계획 소스' }), exact: true }).click();
    await page.getByRole('menuitem', { name: t('dbx.dataSources.move'), exact: true }).click();
    const picker = page.getByRole('dialog', { name: t('dbx.dataSources.move'), exact: true });
    await picker.getByRole('searchbox', { name: t('dbx.dataSources.moveSearch'), exact: true }).fill(title);
    await picker.getByRole('button', { name: title, exact: true }).click();
    return page.getByRole('dialog', { name: t('dbx.dataSources.moveTitle', { name: '계획 소스' }), exact: true });
  };
  const moveToDatabase = await selectSourceDestination(moveDatabase.title);
  await moveToDatabase.getByRole('button', { name: t('dbx.dataSources.moveOnly'), exact: true }).click();
  await sourceManager.getByRole('region', { name: t('dbx.dataSources.linked'), exact: true })
    .getByText('계획 소스', { exact: true }).waitFor();
  await sourceManager.getByRole('link', { name: t('dbx.dataSources.openMoved'), exact: true }).click();
  assert.equal(new URL(page.url()).pathname, `/${moveDatabase.id}`);
  await ownedRowTitle.getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  const moveToDocument = await selectSourceDestination(moveDocument.title);
  await moveToDocument.getByRole('button', { name: t('dbx.dataSources.moveBoth', { count: '1' }), exact: true }).click();
  await sourceManager.getByRole('link', { name: t('dbx.dataSources.openMoved'), exact: true }).click();
  assert.equal(new URL(page.url()).pathname, `/${ownedViewId}`);
  await page.locator('td[data-property-id="title"]').getByText('두 번째 소스에만 있는 행', { exact: true }).waitFor();
  await liveMoveDoc.locator(`[data-mention-id="${ownedViewId}"]`).waitFor();
  await liveMoveDoc.close();
  console.log('Verified: move destination selection, retained linked views, moved saved views, and live document insertion');

  stage = 'duplicating a database with multiple data sources';
  const cloneHost = await create('복제할 여러 소스');
  const cloneNotesId = crypto.randomUUID();
  await request(owner, `/api/database/${cloneHost.id}/owned-sources`, 'POST', { id: cloneNotesId });
  const cloneStamp = new Date().toISOString();
  await mutate({ type: 'row.add', row: { id: 'original-project', cells: { title: '복제 원본 프로젝트' },
    createdAt: cloneStamp, updatedAt: cloneStamp } }, cloneHost.id);
  await mutate({ type: 'row.add', row: { id: 'original-note', cells: { title: '복제 원본 메모' },
    createdAt: cloneStamp, updatedAt: cloneStamp } }, cloneNotesId);
  const { pageId: originalNotePage } = await request<{ pageId: string }>(owner, `/api/database/${cloneNotesId}/row/original-note/page`);
  const noteChild = await request<Page>(owner, '/api/pages', 'POST', { title: '행 안의 하위 문서', parentId: originalNotePage });
  await request(owner, `/api/pages/${noteChild.id}/content`, 'PUT', { content: '하위 문서의 독립된 본문' });
  const noteBlockId = 'nested-copy-inline-anchor', originalInlineId = crypto.randomUUID();
  await request(owner, `/api/pages/${originalNotePage}/content`, 'PUT', { content: JSON.stringify([
    { id: 'nested-copy-page-link', type: 'paragraph', props: {}, children: [],
      content: [{ type: 'mention', mentionType: 'page', id: noteChild.id, name: noteChild.title }] },
    { id: noteBlockId, type: 'paragraph', props: {}, children: [], content: [] },
  ]) });
  await request(owner, `/api/pages/${originalNotePage}/database-block`, 'POST', { id: originalInlineId, anchorId: noteBlockId, mode: 'inline' });
  await mutate({ type: 'row.add', row: { id: 'original-inline-entry', cells: { title: '중첩 표의 원본 행' },
    createdAt: cloneStamp, updatedAt: cloneStamp } }, originalInlineId);
  const duplicateFromPageMenu = async (withContent: boolean) => {
    await page.goto(`${origin}/${cloneHost.id}`);
    await page.locator('.database-page-menu').getByRole('button', { name: t('page.actions.label'), exact: true }).click();
    await page.getByRole('menuitem', { name: t('page.actions.duplicate'), exact: true }).click();
    const duplicateDialog = page.getByRole('dialog', { name: t('page.actions.duplicate'), exact: true });
    await duplicateDialog.getByRole('button', {
      name: t(withContent ? 'page.actions.duplicateWithContent' : 'page.actions.duplicateWithoutContent'), exact: true,
    }).click();
    await page.waitForURL((url) => url.pathname !== `/${cloneHost.id}`);
    await hostTabs.getByRole('tab').nth(1).waitFor();
    return new URL(page.url()).pathname;
  };
  const clonePath = await duplicateFromPageMenu(true);
  await page.getByText('복제 원본 프로젝트', { exact: true }).waitFor();
  await hostTabs.getByRole('tab', { selected: false }).click();
  const copiedNote = linkedTable.locator('tr[data-row-id="original-note"] td[data-property-id="title"]');
  await copiedNote.getByText('복제 원본 메모', { exact: true }).waitFor();
  await copiedNote.dblclick();
  const copiedNoteEditor = copiedNote.getByRole('textbox');
  await copiedNoteEditor.fill('복제본에서 수정한 메모');
  await copiedNoteEditor.press('Enter');
  await copiedNote.getByText('복제본에서 수정한 메모', { exact: true }).waitFor();
  assert.equal((await request<DbData>(owner, `/api/database/${cloneNotesId}`)).rows[0]?.cells.title, '복제 원본 메모');
  await page.reload();
  await copiedNote.getByText('복제본에서 수정한 메모', { exact: true }).waitFor();
  await copiedNote.hover();
  await copiedNote.locator('.qdb-open-row').click();
  await page.getByRole('button', { name: t('dbx.row.openPage'), exact: true }).click();
  const copiedMention = page.locator('a.quilt-child-link[data-mention-id]').filter({ hasText: noteChild.title });
  await copiedMention.waitFor();
  const copiedChildId = await copiedMention.getAttribute('data-mention-id');
  assert.ok(copiedChildId && copiedChildId !== noteChild.id);
  const copiedNestedTable = page.locator('.document-page .quilt-linked-database .qdb-table');
  await copiedNestedTable.getByRole('button', { name: t('dbx.tableNewPage'), exact: true }).waitFor();
  assert.equal(await copiedNestedTable.locator('tr[data-row-id]').count(), 0);
  await page.goto(`${origin}/${copiedChildId}`);
  await page.locator('.document-page').getByText('하위 문서의 독립된 본문', { exact: true }).waitFor();
  const emptyClonePath = await duplicateFromPageMenu(false);
  assert.notEqual(emptyClonePath, clonePath);
  assert.equal(await page.locator('.qdb-table tr[data-row-id]').count(), 0);
  await hostTabs.getByRole('tab', { selected: false }).click();
  await linkedTable.getByRole('button', { name: t('dbx.tableNewPage'), exact: true }).waitFor();
  assert.equal(await linkedTable.locator('tr[data-row-id]').count(), 0);
  console.log('Verified: duplicate modes keep source tabs and recreate rows, child pages, and empty nested database layouts');

  stage = 'trashing the primary source in place';
  const primaryTrashHost = await create('기본 소스 휴지통 검증');
  const survivingSource = crypto.randomUUID();
  await request(owner, `/api/database/${primaryTrashHost.id}/owned-sources`, 'POST', { id: survivingSource });
  await mutate({ type: 'row.add', row: { id: 'primary-entry', cells: { title: '사라졌다 돌아올 기본 행' },
    createdAt: cloneStamp, updatedAt: cloneStamp } }, primaryTrashHost.id);
  await mutate({ type: 'row.add', row: { id: 'survives-primary-trash', cells: { title: '남아 있는 두 번째 소스의 행' },
    createdAt: cloneStamp, updatedAt: cloneStamp } }, survivingSource);
  await page.goto(`${origin}/${primaryTrashHost.id}`);
  await page.getByText('사라졌다 돌아올 기본 행', { exact: true }).waitFor();
  await manageSources(page.locator('.qdb-page > .qdb-toolbar'));
  await originalSources.getByRole('button', { name: t('dbx.dataSources.actions', { name: primaryTrashHost.title }), exact: true }).click();
  await page.getByRole('menuitem', { name: t('page.actions.trash'), exact: true }).click();
  const primaryConfirmation = page.getByRole('dialog', {
    name: t('dbx.dataSources.trashTitle', { name: primaryTrashHost.title }), exact: true,
  });
  await primaryConfirmation.getByRole('button', { name: t('dbx.dataSources.trashConfirm'), exact: true }).click();
  await sourceManager.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await linkedTable.getByText('남아 있는 두 번째 소스의 행', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/${primaryTrashHost.id}`);
  assert.equal(await hostTabs.getByRole('tab').count(), 1);
  await page.reload();
  await linkedTable.getByText('남아 있는 두 번째 소스의 행', { exact: true }).waitFor();
  assert.equal(await page.getByText('사라졌다 돌아올 기본 행', { exact: true }).count(), 0);
  await page.goto(`${origin}/trash?q=${encodeURIComponent(primaryTrashHost.title)}`);
  await page.locator('[data-trash-id]').filter({ hasText: primaryTrashHost.title }).locator('[data-trash-restore]').click();
  await page.waitForURL(`${origin}/${primaryTrashHost.id}?view=default`);
  await page.getByText('사라졌다 돌아올 기본 행', { exact: true }).waitFor();
  await hostTabs.getByRole('tab').nth(1).waitFor();
  console.log('Verified: trash and restore the primary source while keeping the database URL and its remaining source');

  stage = 'moving a primary source with and without its original view';
  for (const moveViews of [false, true]) {
    const label = moveViews ? '보기 포함' : '소스만';
    const host = await create(`기본 소스 이동 원본 ${label}`);
    const receiver = await request<Page>(owner, '/api/pages', 'POST', { title: `기본 소스 이동 목적지 ${label}`, type: 'doc' });
    const remainingId = crypto.randomUUID();
    await request(owner, `/api/database/${host.id}/owned-sources`, 'POST', { id: remainingId });
    await mutate({ type: 'view.update', id: 'default', patch: { name: '구성해 둔 기본 테이블' } }, host.id);
    const originalTitle = `옮겨질 기본 소스 행 ${label}`, remainingTitle = `원본에 남는 소스 행 ${label}`;
    await mutate({ type: 'row.add', row: { id: 'primary-move-row', cells: { title: originalTitle },
      createdAt: cloneStamp, updatedAt: cloneStamp } }, host.id);
    await mutate({ type: 'row.add', row: { id: 'primary-move-survivor', cells: { title: remainingTitle },
      createdAt: cloneStamp, updatedAt: cloneStamp } }, remainingId);
    const before = await request<{ pageId: string }>(owner, `/api/database/${host.id}/row/primary-move-row/page`);
    const externalLinkId = crypto.randomUUID();
    const linkDocument = await request<Page>(owner, '/api/pages', 'POST', { title: `기존 연결 보기 ${label}`, type: 'doc' });
    const hostData = await request<DbData>(owner, `/api/database/${host.id}`);
    await request(owner, `/api/database/${host.id}/linked`, 'POST', {
      id: externalLinkId, pageId: linkDocument.id, view: { ...hostData.views[0], id: externalLinkId },
    });
    await page.goto(`${origin}/${host.id}?view=default`);
    await page.getByText(originalTitle, { exact: true }).waitFor();
    await manageSources(page.locator('.qdb-page > .qdb-toolbar'));
    await originalSources.getByRole('button', { name: t('dbx.dataSources.actions', { name: host.title }), exact: true }).click();
    await page.getByRole('menuitem', { name: t('dbx.dataSources.move'), exact: true }).click();
    const picker = page.getByRole('dialog', { name: t('dbx.dataSources.move'), exact: true });
    await picker.getByRole('searchbox', { name: t('dbx.dataSources.moveSearch'), exact: true }).fill(receiver.title);
    await picker.getByRole('button', { name: receiver.title, exact: true }).click();
    const confirmation = page.getByRole('dialog', { name: t('dbx.dataSources.moveTitle', { name: host.title }), exact: true });
    const action = moveViews ? t('dbx.dataSources.moveBoth', { count: '1' }) : t('dbx.dataSources.moveOnly');
    await confirmation.getByRole('button', { name: action, exact: true }).click();
    await sourceManager.getByRole('link', { name: t('dbx.dataSources.openMoved'), exact: true }).click();
    const movedId = new URL(page.url()).pathname.slice(1);
    assert.notEqual(movedId, host.id);
    await page.getByText(originalTitle, { exact: true }).waitFor();
    assert.equal(await hostTabs.getByRole('tab').count(), 1);
    assert.equal(await hostTabs.getByRole('tab', { name: '구성해 둔 기본 테이블', exact: true }).count(), moveViews ? 1 : 0);
    const after = await request<{ pageId: string }>(owner, `/api/database/${movedId}/row/primary-move-row/page`);
    assert.equal(after.pageId, before.pageId);
    await page.goto(`${origin}/${host.id}?view=default`);
    await page.getByText(moveViews ? remainingTitle : originalTitle, { exact: true }).waitFor();
    assert.equal(await hostTabs.getByRole('tab').count(), moveViews ? 1 : 2);
    await page.goto(`${origin}/${host.id}?linkedView=${externalLinkId}`);
    await page.getByText(originalTitle, { exact: true }).waitFor();
  }
  console.log('Verified: moving the primary source retains row page IDs and places the saved view according to the chosen option');

  stage = 'related pages in workspace forms and publicly accessible databases';
  const relationFormTarget = await create('연결할 프로젝트');
  const relationFormDb = await create('프로젝트 연결 양식');
  const relationFormEndpoint = `/api/database/${relationFormDb.id}`;
  const relationSeedDate = new Date().toISOString();
  for (const [id, title] of [['alpha', '알파 프로젝트'], ['beta', '베타 프로젝트']]) {
    await mutate({ type: 'row.add', row: { id, cells: { title }, createdAt: relationSeedDate, updatedAt: relationSeedDate } }, relationFormTarget.id);
  }
  const relationTargetSharing = `/api/pages/${relationFormTarget.id}/sharing`;
  await request(owner, `${relationTargetSharing}/people`, 'POST', { email: 'member@example.test', permission: 'view' });
  await mutate({ type: 'property.add', property: { id: 'project', name: '연결 프로젝트', type: 'relation',
    relation: { databaseId: relationFormTarget.id } } }, relationFormDb.id);
  await page.goto(`${origin}/${relationFormDb.id}`);
  await showInitialQuestionChoices();
  await formSettings.getByRole('button', { name: t('dbx.form.generateOneQuestion'), exact: true }).click();
  const relationQuestion = formEditor.locator('.qdb-form-question-card').filter({ hasText: '연결 프로젝트' });
  await relationQuestion.getByRole('checkbox', { name: t('dbx.form.required'), exact: true }).check();
  await relationQuestion.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  await relationQuestion.getByRole('spinbutton', { name: t('dbx.form.choiceLimit'), exact: true }).fill('1');
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await formLink.waitFor();
  await viewer.goto(`${origin}${await formLink.getAttribute('href')}`);
  await viewer.getByRole('textbox', { name: '제목', exact: true }).fill('내부 연결 요청');
  const relationPicker = '[data-form-reference="relation"] summary';
  await viewer.locator(relationPicker).click();
  const relationSearch = viewer.getByRole('textbox', { name: t('dbx.form.searchRelatedPages'), exact: true });
  await relationSearch.fill('알파');
  await viewer.getByRole('checkbox', { name: '알파 프로젝트', exact: true }).check();
  assert.equal(await viewer.getByRole('checkbox', { name: '베타 프로젝트', exact: true }).count(), 0);
  await relationSearch.fill('베타');
  await viewer.getByRole('checkbox', { name: '베타 프로젝트', exact: true }).check();
  await relationSearch.press('Escape');
  await viewer.getByRole('button', { name: t('dbx.form.removeReference', { name: '베타 프로젝트' }), exact: true }).waitFor();
  assert.equal(await viewer.getByRole('button', { name: t('dbx.form.removeReference', { name: '알파 프로젝트' }), exact: true }).count(), 0);
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();

  await audience.selectOption('public');
  await shareDialog.getByRole('alert').getByText('연결 프로젝트', { exact: true }).waitFor();
  await updateFormSharing(() => shareDialog.getByRole('button', { name: t('dbx.form.confirmPublic'), exact: true }).click());
  await formLink.and(page.locator(`a[href^="/forms/"]:not([href*="${relationFormDb.id}"])`)).waitFor();
  const publicRelationPath = await formLink.getAttribute('href');
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await relationQuestion.getByText(t('dbx.form.publicRelationHidden'), { exact: true }).waitFor();
  const relationVisitor = await browser.newPage({ locale: 'ko-KR' });
  await relationVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await relationVisitor.goto(`${origin}${publicRelationPath}`);
  await relationVisitor.getByRole('textbox', { name: '제목', exact: true }).waitFor();
  assert.equal(await relationVisitor.locator(relationPicker).count(), 0);
  await request(owner, relationTargetSharing, 'PUT', { access: 'link', permission: 'view' });
  await relationVisitor.reload();
  await relationVisitor.getByRole('textbox', { name: '제목', exact: true }).fill('공개 연결 요청');
  await relationVisitor.locator(relationPicker).click();
  await relationVisitor.getByRole('checkbox', { name: '알파 프로젝트', exact: true }).check();
  await relationVisitor.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await relationVisitor.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  assert.deepEqual((await request<DbData>(owner, relationFormEndpoint)).rows.map(({ cells }) => cells.project), [['beta'], ['alpha']]);
  await request(owner, relationTargetSharing, 'PUT', { access: 'restricted', permission: 'view' });
  await relationVisitor.reload();
  await relationVisitor.getByRole('textbox', { name: '제목', exact: true }).waitFor();
  assert.equal(await relationVisitor.locator(relationPicker).count(), 0);

  const relationPublication = `/api/hosting/pages/${relationFormTarget.id}/publication`;
  await request(owner, relationPublication, 'PUT', { title: '연결할 프로젝트', content: '{}' });
  await mutate({ type: 'row.update', id: 'alpha', cells: { title: '아직 게시하지 않은 이름' } }, relationFormTarget.id);
  await relationVisitor.reload();
  await relationVisitor.getByRole('textbox', { name: '제목', exact: true }).fill('사이트 게시 연결 요청');
  await relationVisitor.locator(relationPicker).click();
  await relationVisitor.getByRole('checkbox', { name: '알파 프로젝트', exact: true }).check();
  assert.equal(await relationVisitor.getByRole('checkbox', { name: '아직 게시하지 않은 이름', exact: true }).count(), 0);
  await relationVisitor.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await relationVisitor.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  assert.deepEqual((await request<DbData>(owner, relationFormEndpoint)).rows.map(({ cells }) => cells.project), [['beta'], ['alpha'], ['alpha']]);
  await request(owner, relationPublication, 'DELETE');
  await relationVisitor.reload();
  await relationVisitor.getByRole('textbox', { name: '제목', exact: true }).waitFor();
  assert.equal(await relationVisitor.locator(relationPicker).count(), 0);
  await relationVisitor.close();
  console.log('Verified: relation search, selection limit, public exclusions, public relation answers, and revocation');

  stage = 'form-specific icons, cover placement, and public image access';
  const appearanceDb = await create('양식 꾸미기');
  await page.goto(`${origin}/${appearanceDb.id}`);
  await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.layout.form'), exact: true }).click();
  await formSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  const appearance = formEditor.locator('.qdb-form-appearance');
  const iconPicker = appearance.locator('.qdb-button-icon-picker');
  await appearance.getByRole('button', { name: t('dbx.form.addIcon'), exact: true }).click();
  await iconPicker.getByRole('button', { name: t('dbx.button.icon.glyph.star'), exact: true }).click();
  await appearance.locator('[data-form-icon] [data-page-glyph="star"]').waitFor();
  const artwork = { name: 'form-artwork.png', mimeType: 'image/png', buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQLjgARAwQCgAgrgUNrMDB8wAAAABJRU5ErkJggg==', 'base64',
  ) };
  await appearance.getByRole('button', { name: t('dbx.form.changeIcon'), exact: true }).click();
  await iconPicker.getByRole('button', { name: t('coverPicker.tab.image'), exact: true }).click();
  await iconPicker.getByLabel(t('dbx.form.uploadIcon'), { exact: true }).setInputFiles(artwork);
  await appearance.locator('[data-form-icon] img').waitFor();
  await appearance.getByRole('button', { name: t('dbx.form.addCover'), exact: true }).click();
  const appearanceCoverPicker = appearance.locator('.cover-picker');
  await appearanceCoverPicker.getByRole('button', { name: t('coverPicker.tab.image'), exact: true }).click();
  await appearanceCoverPicker.locator('input[type="file"]').setInputFiles(artwork);
  await appearance.getByRole('button', { name: t('editor.cover.reposition'), exact: true }).click();
  const positionControl = appearance.getByRole('slider', { name: t('dbx.form.coverPosition'), exact: true });
  await positionControl.press('Home');
  await appearance.getByRole('button', { name: t('editor.cover.save'), exact: true }).click();
  const coverArtwork = '[data-form-cover] img';
  const iconArtwork = '[data-form-icon] img';
  assert.equal(await appearance.locator(coverArtwork).evaluate((element) => getComputedStyle(element).objectPosition), '50% 0%');
  await formEditor.getByRole('button', { name: t('dbx.form.preview'), exact: true }).click();
  await formEditor.locator(`.qdb-form-response ${coverArtwork}`).waitFor();
  await formEditor.locator(`.qdb-form-response ${iconArtwork}`).waitFor();
  await formEditor.getByRole('button', { name: t('dbx.form.editor'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  await page.reload();
  await appearance.locator(iconArtwork).waitFor();
  assert.equal(await appearance.locator(coverArtwork).evaluate((element) => getComputedStyle(element).objectPosition), '50% 0%');
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await updateFormSharing(() => audience.selectOption('public'));
  await formLink.and(page.locator(`a[href^="/forms/"]:not([href*="${appearanceDb.id}"])`)).waitFor();
  const publicAppearancePath = await formLink.getAttribute('href');
  const appearanceVisitor = await browser.newPage({ locale: 'ko-KR', viewport: { width: 390, height: 800 } });
  appearanceVisitor.setDefaultTimeout(5000);
  await appearanceVisitor.addInitScript(() => localStorage.setItem('quilt.locale', 'ko'));
  await appearanceVisitor.goto(`${origin}${publicAppearancePath}`);
  for (const imageSelector of [coverArtwork, iconArtwork]) {
    const image = appearanceVisitor.locator(imageSelector);
    await image.waitFor();
    await appearanceVisitor.waitForFunction((selector) => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 2,
      imageSelector);
    assert.match(await image.getAttribute('src') ?? '', /\/api\/form-responses\/[^/]+\/appearance\/(icon|cover)\//);
  }
  assert.equal(await appearanceVisitor.locator(coverArtwork).evaluate((element) => getComputedStyle(element).objectPosition), '50% 0%');
  const oldCoverSrc = await appearanceVisitor.locator(coverArtwork).getAttribute('src');
  await shareDialog.getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await appearance.getByRole('button', { name: t('dbx.form.changeIcon'), exact: true }).click();
  await iconPicker.getByRole('button', { name: t('dbx.button.icon.clearSelection'), exact: true }).click();
  await appearance.getByRole('button', { name: t('editor.cover.change'), exact: true }).click();
  await appearanceCoverPicker.getByRole('button', { name: t('coverPicker.remove'), exact: true }).click();
  await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
  await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
  assert.equal((await appearanceVisitor.request.get(`${origin}${oldCoverSrc}`)).status(), 404);
  await appearanceVisitor.reload();
  await appearanceVisitor.getByRole('heading', { name: '양식 꾸미기', exact: true }).waitFor();
  assert.equal(await appearanceVisitor.locator('[data-form-cover], [data-form-icon]').count(), 0);
  await appearanceVisitor.close();
  console.log('Verified: form icons, cover upload and positioning, reload, public rendering on mobile, and removal');

  stage = 'form question type changes and previous answers';
  const questionTypeDb = await create('질문 유형 전환');
  const questionTypeEndpoint = `/api/database/${questionTypeDb.id}`;
  await mutate({ type: 'property.add', property: { id: 'choice', name: '요청 분류', type: 'multi_select', options: [
    { id: 'option2', name: '옵션 2', color: 'blue' }, { id: 'other', name: '기타', color: 'gray' },
  ] } }, questionTypeDb.id);
  const typeTestStamp = new Date().toISOString();
  await mutate({ type: 'row.add', row: { id: 'prior-answer', cells: { title: '유형 변경 전 응답', choice: ['option2'] },
    createdAt: typeTestStamp, updatedAt: typeTestStamp } }, questionTypeDb.id);
  await page.goto(`${origin}/${questionTypeDb.id}`);
  await showInitialQuestionChoices();
  await formSettings.getByRole('button', { name: t('dbx.form.generateOneQuestion'), exact: true }).click();
  const questionTypeCard = formEditor.locator('.qdb-form-question-card').filter({ hasText: '요청 분류' });
  await questionTypeCard.getByText(t('dbx.form.questionSettings'), { exact: true }).click();
  const pickerForType = questionTypeCard.getByRole('combobox', { name: t('dbx.form.questionType'), exact: true });
  const saveQuestionType = async (type: string) => {
    await pickerForType.selectOption(type);
    await formEditor.getByRole('button', { name: t('dbx.form.save'), exact: true }).click();
    await formEditor.getByRole('status').getByText(t('dbx.form.saved'), { exact: true }).waitFor();
    return await request<DbData>(owner, questionTypeEndpoint);
  };
  const asText = await saveQuestionType('text');
  assert.equal(asText.rows[0].cells.choice, '옵션 2');
  assert.equal(asText.schema.properties.find(({ id }) => id === 'choice')?.type, 'text');
  const asNumber = await saveQuestionType('number');
  assert.equal(asNumber.rows[0].cells.choice, 2);
  const restoredText = await saveQuestionType('text');
  assert.equal(restoredText.rows[0].cells.choice, '옵션 2');
  await formEditor.getByRole('button', { name: t('dbx.form.share'), exact: true }).click();
  await formLink.waitFor();
  await viewer.goto(`${origin}${await formLink.getAttribute('href')}`);
  await viewer.getByRole('textbox', { name: '제목', exact: true }).fill('유형 변경 후 응답');
  await viewer.getByRole('textbox', { name: '요청 분류', exact: true }).fill('새 텍스트 응답');
  await viewer.getByRole('button', { name: t('dbx.form.submit'), exact: true }).click();
  await viewer.getByRole('status').getByText(t('dbx.form.submitted'), { exact: true }).waitFor();
  assert.deepEqual((await request<DbData>(owner, questionTypeEndpoint)).rows.map(({ cells }) => cells.choice),
    ['옵션 2', '새 텍스트 응답']);
  console.log('Verified: type changes from the form builder preserve the property, restore earlier answers, and accept the new input type');

  assert.deepEqual(errors, []);
  rmSync(join(root, '.playwright-mcp/database-failure.png'), { force: true });
  console.log('Verified: database browser smoke completed without browser runtime errors');
} catch (error) {
  console.error('Database browser failure stage:', stage);
  console.error('Browser runtime errors:', errors);
  for (const context of browser.contexts())
    for (const page of context.pages()) {
      console.error('Page:', page.url(), (await page.locator('body').innerText()).slice(-3500));
      try {
        mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
        await page.screenshot({
          path: join(root, '.playwright-mcp/database-failure.png'),
          fullPage: true,
        });
      } catch {
        /* Preserve original error. */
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
