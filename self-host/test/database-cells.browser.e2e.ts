import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Page } from '../../worker/src/types';
import type { DbData, DbMutation, DbProperty, DbRow } from '../../worker/src/lib/database-types';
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
const directory = mkdtempSync(join(tmpdir(), 'quilt-database-cells-'));
const database = new SqliteDatabase(
  join(directory, 'quilt.sqlite'),
  join(root, 'worker/migrations'),
);
database.sqlite.exec(
  "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('viewer','viewer','Viewer','viewer@example.test',1,1,1)",
);
const workspace = await createWorkspace(database.binding(), 'owner', '셀 편집 검증');
database.sqlite
  .prepare(
    "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'viewer','member',1)",
  )
  .run(workspace.id);
database.sqlite
  .prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'viewer',1)")
  .run(workspace.defaultTeamId);
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(
  database,
  new FileBucket(join(directory, 'uploads')),
  { SESSION_SECRET: 'database-cells-browser-fixture-secret-32-chars', PUBLIC_ORIGIN: origin },
  join(root, 'client/dist'),
);
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || undefined,
  headless: true,
});
const errors: string[] = [],
  mutations: DbMutation[] = [];
let stage = 'fixture',
  page: BrowserPage | undefined;
try {
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (context) => {
    await startSession(context, { userId: context.req.param('id'), createdAt: Date.now() });
    return context.text('ok');
  });
  const contexts: BrowserContext[] = [];
  for (const id of ['owner', 'viewer']) {
    const response = await auth.request(`http://localhost/${id}`, undefined, host.bindings);
    const cookie = response.headers.get('set-cookie')!.split(';')[0],
      at = cookie.indexOf('=');
    const context = await browser.newContext({
      locale: 'ko-KR',
      timezoneId: 'America/New_York',
      viewport: { width: 1910, height: 1080 },
    });
    await context.addCookies([
      { name: cookie.slice(0, at), value: decodeURIComponent(cookie.slice(at + 1)), url: origin },
    ]);
    await context.addInitScript(() => {
      localStorage.setItem('quilt.locale', 'ko');
      if (!localStorage.getItem('theme')) localStorage.setItem('theme', 'light');
    });
    contexts.push(context);
  }
  const [owner, viewer] = contexts;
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
  const narrowSchema = await create('한 열 데이터베이스'),
    source = await create('셀 편집 데이터베이스');
  const endpoint = `/api/database/${source.id}`,
    get = () => request<DbData>(owner, endpoint);
  const mutate = (action: DbMutation, id = source.id) =>
    request<DbData>(owner, `/api/database/${id}/mutate`, 'POST', action);
  const now = new Date().toISOString();
  const row = (id: string, title: string, cells: DbRow['cells'] = {}): DbRow => ({
    id,
    cells: { title, ...cells },
    createdAt: now,
    updatedAt: now,
  });
  await mutate({ type: 'row.add', row: row('single', '너비가 고정된 제목') }, narrowSchema.id);
  const properties: DbProperty[] = [
    { id: 'note', name: '메모', type: 'text' },
    { id: 'amount', name: '금액', type: 'number' },
    { id: 'percent', name: '비율', type: 'number', numberFormat: 'percent' },
    {
      id: 'status',
      name: '상태',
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
        { id: 'front', name: '프런트엔드', color: 'purple' },
        { id: 'back', name: '백엔드', color: 'orange' },
      ],
    },
    { id: 'due', name: '마감일', type: 'date' },
    { id: 'checked', name: '확인', type: 'checkbox' },
    { id: 'url', name: '주소', type: 'url' },
    { id: 'double', name: '두 배', type: 'formula', formula: 'prop("금액") * 2' },
    { id: 'created', name: '생성일', type: 'created_time' },
  ];
  for (const property of properties) await mutate({ type: 'property.add', property });
  await mutate({
    type: 'row.add',
    row: row('alpha', '알파', {
      note: '초기 메모',
      amount: 1200,
      percent: 0.15,
      status: 'todo',
      priority: 'low',
      tags: ['front'],
      due: '2026-10-30',
      checked: false,
    }),
  });
  await mutate({
    type: 'row.add',
    row: row('beta', '베타', {
      note: '둘째 메모',
      amount: 20,
      percent: 0.25,
      status: 'doing',
      priority: 'high',
      tags: ['back'],
      due: '2026-11-01',
      checked: true,
    }),
  });
  const current = await owner.newPage();
  page = current;
  current.setDefaultTimeout(15000);
  current.on('pageerror', (error) => errors.push(error.message));
  current.on('request', (req) => {
    if (req.method() === 'POST' && req.url() === `${origin}${endpoint}/mutate`)
      mutations.push(req.postDataJSON() as DbMutation);
  });
  const cell = (id: string, property: string) =>
    current.locator(`.qdb-table tbody tr[data-row-id="${id}"] td[data-property-id="${property}"]`);
  const editor = () => current.locator('.qdb-table .qdb-cell-input');
  const popup = () => current.locator('.qdb-cell-popover:popover-open');
  const open = async (id: string, property: string) => {
    const target = cell(id, property);
    await target.scrollIntoViewIfNeeded();
    await target.locator('.qdb-cell-trigger').click();
  };
  const waitValue = async (id: string, property: string, value: unknown) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (
        JSON.stringify((await get()).rows.find((row) => row.id === id)?.cells[property]) ===
        JSON.stringify(value)
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.fail(`Persisted ${id}.${property} did not become ${JSON.stringify(value)}`);
  };
  const settled = async () => {
    await current.waitForFunction(
      () => document.querySelector('.qdb-page')?.getAttribute('aria-busy') === 'false',
    );
  };
  const focused = async (id: string, property: string) => {
    await current.waitForFunction(
      ({ id, property }) =>
        document.activeElement?.matches(
          `tr[data-row-id="${id}"] td[data-property-id="${property}"]`,
        ),
      { id, property },
    );
  };
  mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
  const screenshot = (name: string) =>
    current.screenshot({
      path: join(root, `.playwright-mcp/database-cells-${name}.png`),
      fullPage: true,
    });

  stage = 'single column geometry';
  await current.goto(`${origin}/${narrowSchema.id}`);
  await current.locator('td[data-property-id="title"]').waitFor();
  const geometry = await current
    .locator('.qdb-table tbody tr[data-row-id="single"]')
    .evaluate((element) =>
      [...element.querySelectorAll('td')].map((cell) => ({
        width: cell.getBoundingClientRect().width,
        className: cell.className,
      })),
    );
  assert.ok(Math.abs(geometry[0].width - 280) < 2, `Title must be 280px, got ${geometry[0].width}`);
  assert.ok(Math.abs(geometry[1].width - 40) < 2, `Actions must be 40px, got ${geometry[1].width}`);
  assert.ok(
    geometry[2].width > 400,
    `Trailing spacer must absorb the content width, got ${geometry[2].width}`,
  );
  assert.equal(
    await current.locator('.qdb-table tbody').locator('input,textarea,select').count(),
    0,
  );
  assert.equal(
    await current.locator('.qdb-table tfoot').count(),
    0,
    'Unconfigured calculations must not create an empty footer row',
  );
  const alignedButtons = async () => {
    const share = await current.locator('.document-share-trigger').evaluate((element) => {
      const rect = element.getBoundingClientRect(),
        style = getComputedStyle(element);
      return {
        right: rect.right,
        height: rect.height,
        color: style.backgroundColor,
        font: style.fontSize,
        radius: style.borderRadius,
        padding: style.paddingInline,
      };
    });
    const add = await current.locator('.qdb-tools .qdb-primary').evaluate((element) => {
      const rect = element.getBoundingClientRect(),
        style = getComputedStyle(element);
      return {
        right: rect.right,
        height: rect.height,
        color: style.backgroundColor,
        font: style.fontSize,
        radius: style.borderRadius,
        padding: style.paddingInline,
      };
    });
    const contentRight = await current
      .locator('.qdb-table-scroll')
      .evaluate((element) => element.getBoundingClientRect().right);
    assert.ok(
      Math.abs(contentRight - add.right) <= 1,
      `Table/add right edges differ: ${contentRight}/${add.right}`,
    );
    assert.deepEqual({ ...share, right: 0 }, { ...add, right: 0 });
  };
  await alignedButtons();
  await screenshot('one-column-light');

  stage = 'page icon add, change, dismiss and remove';
  const addIcon = current.locator('.page-toolbar-btn').filter({ hasText: t('editor.icon.add') });
  await current.locator('.qdb-page-heading').hover();
  await addIcon.click();
  await current.locator('.emoji-picker-search').waitFor();
  assert.equal(await current.locator('.emoji-picker-remove').count(), 0);
  await current.locator('.qdb-search input').click();
  assert.equal(
    await current.locator('.emoji-picker').count(),
    0,
    'Clicking outside must close the icon picker',
  );
  const chooseIcon = async (icon: string, action: () => Promise<unknown>) => {
    const saved = current.waitForResponse(
      (response) =>
        response.url() === `${origin}/api/pages/${narrowSchema.id}` &&
        response.request().method() === 'PUT',
    );
    await action();
    assert.equal((await saved).ok(), true);
    assert.equal((await request<Page>(owner, `/api/pages/${narrowSchema.id}`)).icon || '', icon);
  };
  await addIcon.click();
  await current.locator('.emoji-picker-search').fill('책');
  await chooseIcon('📚', () =>
    current.locator('.emoji-picker').getByRole('button', { name: '📚', exact: true }).click(),
  );
  await current.reload();
  await current.locator('.page-icon-lg').waitFor();
  assert.equal(await current.locator('.page-icon-lg').textContent(), '📚');
  assert.equal(await addIcon.count(), 0);
  await current.locator('.page-icon-lg').click();
  await chooseIcon('📊', () =>
    current.locator('.emoji-picker').getByRole('button', { name: '📊', exact: true }).click(),
  );
  assert.equal(await current.locator('.page-icon-lg').textContent(), '📊');
  await screenshot('page-icon');
  await current.locator('.page-icon-lg').click();
  await chooseIcon('', () =>
    current.getByRole('button', { name: t('emoji.removeIcon'), exact: true }).click(),
  );
  assert.equal(await current.locator('.page-icon-lg').count(), 0);
  await current.reload();
  await current.locator('td[data-property-id="title"]').waitFor();
  assert.equal(await current.locator('.page-icon-lg').count(), 0);
  assert.equal(await addIcon.count(), 1);

  stage = 'title column menu, view settings and adjacent columns';
  const narrowData = () => request<DbData>(owner, `/api/database/${narrowSchema.id}`);
  const titleHeader = () =>
    current
      .locator('.qdb-table .qdb-property-row th')
      .filter({ has: current.locator('.qdb-column-menu') })
      .locator('button')
      .first();
  const titleMenu = current.locator('.qdb-column-menu:popover-open');
  const menuAction = (key: string) => titleMenu.getByRole('button', { name: t(key), exact: true });
  const openTitleMenu = async () => {
    await titleHeader().click();
    await titleMenu.waitFor();
  };
  await openTitleMenu();
  await titleMenu
    .getByRole('textbox', { name: t('dbx.property.name'), exact: true })
    .fill('새 이름');
  await titleMenu
    .getByRole('textbox', { name: t('dbx.property.name'), exact: true })
    .press('Enter');
  await titleMenu.getByRole('switch', { name: t('dbx.header.pageIcons') }).click();
  await settled();
  assert.equal((await narrowData()).schema.properties[0].name, '새 이름');
  assert.equal((await narrowData()).views[0].showPageIcons, false);
  assert.equal(await current.locator('.qdb-cell-page-icon').count(), 0);
  await menuAction('dbx.header.propertyIcon').click();
  await titleMenu.getByRole('button', { name: '📊', exact: true }).click();
  await settled();
  assert.equal((await narrowData()).schema.properties[0].icon, '📊');
  await menuAction('dbx.header.description').click();
  await titleMenu
    .getByRole('textbox', { name: t('dbx.header.description'), exact: true })
    .fill('행의 이름');
  await menuAction('dbx.header.description').click();
  await settled();
  assert.equal((await narrowData()).schema.properties[0].description, '행의 이름');
  await current.keyboard.press('Escape');
  await titleMenu.waitFor({ state: 'hidden' });
  await openTitleMenu();
  await menuAction('dbx.header.wrap').click();
  await settled();
  await openTitleMenu();
  await menuAction('dbx.sorts').hover();
  const sortSide = titleMenu.getByRole('group', { name: t('dbx.sorts'), exact: true });
  await sortSide.waitFor();
  const sortBounds = (await sortSide.boundingBox())!;
  const menuBounds = (await titleMenu.boundingBox())!;
  assert.ok(
    sortBounds.x + sortBounds.width <= menuBounds.x + 2 ||
      sortBounds.x >= menuBounds.x + menuBounds.width - 2,
  );
  await menuAction('dbx.descending').click();
  assert.deepEqual((await narrowData()).views[0].sorts, []);
  await current.getByRole('button', { name: t('dbx.header.saveForEveryone'), exact: true }).click();
  await settled();
  await openTitleMenu();
  await menuAction('dbx.calculate').hover();
  await menuAction('dbx.header.calculate.count').hover();
  await menuAction('dbx.property.aggregate.count').click();
  await settled();
  await openTitleMenu();
  await menuAction('dbx.header.group').click();
  await settled();
  const groupedTable = current.locator('tbody.qdb-table-group');
  assert.equal(await current.locator('.qdb-table thead').count(), 0);
  assert.equal(await groupedTable.locator('tr').first().getAttribute('class'), 'qdb-group-row');
  assert.equal(await groupedTable.locator('tr').nth(1).getAttribute('class'), 'qdb-property-row');
  await current.locator('.qdb-group-row button').click();
  assert.equal(await current.locator('tr[data-row-id="single"]').count(), 0);
  assert.equal(await groupedTable.locator('.qdb-property-row,.qdb-add-row').count(), 0);
  await current.locator('.qdb-group-row button').click();
  await openTitleMenu();
  await menuAction('dbx.filters').click();
  const filterPopup = current.locator('.qdb-quick-filter-popover:popover-open');
  await filterPopup.waitFor();
  assert.equal(await current.locator('dialog.qdb-settings[open]').count(), 0);
  await filterPopup.getByLabel(t('dbx.condition'), { exact: true }).selectOption('starts_with');
  await filterPopup.getByLabel(t('dbx.filterValue'), { exact: true }).fill('일치하지 않는 제목');
  await current.locator('tr[data-row-id="single"]').waitFor({ state: 'hidden' });
  assert.deepEqual((await narrowData()).views[0].filters, []);
  await filterPopup.getByLabel(t('dbx.filterValue'), { exact: true }).press('Enter');
  await current.getByRole('button', { name: t('dbx.header.resetView'), exact: true }).click();
  await current.locator('tr[data-row-id="single"]').waitFor();
  for (const [key, type] of [
    ['dbx.header.insertLeft', 'text'],
    ['dbx.header.insertRight', 'number'],
  ]) {
    await openTitleMenu();
    await menuAction(key).click();
    const picker = current.locator('.qdb-property-type-picker:popover-open');
    await picker.getByRole('button', { name: t(`dbx.property.type.${type}`), exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    await settled();
  }
  const configured = await narrowData();
  const columnNames = configured.views[0].propertyOrder.map(
    (id) => configured.schema.properties.find((property) => property.id === id)?.name,
  );
  assert.deepEqual(columnNames, [
    t('dbx.property.type.text'),
    '새 이름',
    t('dbx.property.type.number'),
  ]);
  assert.deepEqual(configured.views[0].wrappedProperties, ['title']);
  assert.deepEqual(configured.views[0].sorts, [{ propertyId: 'title', direction: 'desc' }]);
  assert.equal(configured.views[0].aggregations?.title, 'count');
  const rightId = configured.views[0].propertyOrder[2];
  await mutate(
    { type: 'view.column.resize', id: configured.views[0].id, propertyId: rightId, width: 600 },
    narrowSchema.id,
  );
  await current.reload();
  await titleHeader().waitFor();
  await openTitleMenu();
  await menuAction('dbx.header.freeze').click();
  await settled();
  const pinnedHeader = current.locator('th.qdb-frozen-column');
  assert.equal(await pinnedHeader.count(), 2);
  const pinnedStart = (await pinnedHeader.first().boundingBox())!.x;
  await current.locator('.qdb-table-scroll').evaluate((element) => {
    element.scrollLeft = 150;
  });
  assert.ok(Math.abs((await pinnedHeader.first().boundingBox())!.x - pinnedStart) < 2);
  await current.reload();
  await pinnedHeader.first().waitFor();
  assert.equal((await narrowData()).views[0].frozenThrough, 'title');
  await openTitleMenu();
  const headerBounds = await titleHeader().boundingBox();
  assert.ok(headerBounds);
  await current.waitForFunction(
    (left) =>
      Math.abs(
        document.querySelector('.qdb-column-menu:popover-open')!.getBoundingClientRect().left -
          left,
      ) < 2,
    headerBounds.x,
  );
  await screenshot('title-column-menu');
  await menuAction('dbx.header.unfreeze').click();
  await settled();
  assert.equal((await narrowData()).views[0].frozenThrough, undefined);
  await openTitleMenu();
  await menuAction('dbx.header.autofill').hover();
  assert.equal(await menuAction('dbx.header.autofillBasic').isEnabled(), false);
  await menuAction('dbx.header.autofillCustom').click();
  const autofillDialog = current.locator('dialog.qdb-title-autofill');
  await autofillDialog.getByText(t('dbx.autofill.noModels'), { exact: false }).waitFor();
  assert.equal(await autofillDialog.locator('button[type="submit"]').isEnabled(), false);
  await autofillDialog
    .getByRole('button', { name: t('dbx.close'), exact: true })
    .first()
    .click();
  await mutate({ type: 'row.add', row: row('autofill', '') }, narrowSchema.id);
  await current.locator('tr[data-row-id="autofill"]').waitFor();
  const blankName = t('dbx.emptyPropertyGroup', { name: '새 이름' });
  const blankGroup = groupedTable.filter({ hasText: blankName });
  assert.equal(await blankGroup.locator('tr[data-row-id="autofill"]').count(), 1);
  assert.equal(await groupedTable.count(), 2);
  await screenshot('title-grouped-table');
  await current.route('**/api/ai/models', (route) =>
    route.fulfill({
      json: {
        providers: [
          {
            provider: 'fixture',
            name: 'Test model provider',
            models: [{ id: 'fixture-model', name: 'Test model' }],
          },
        ],
      },
    }),
  );
  await current.route('**/api/ai/chat', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"type":"token","text":"미리 생성한 제목"}\n\ndata: {"type":"done"}\n\n',
    }),
  );
  try {
    await openTitleMenu();
    await menuAction('dbx.header.autofill').hover();
    await menuAction('dbx.header.autofillCustom').click();
    await autofillDialog
      .getByRole('textbox', { name: t('dbx.autofill.instruction'), exact: true })
      .fill('짧게 작성');
    await autofillDialog
      .getByRole('button', { name: t('dbx.autofill.preview'), exact: true })
      .click();
    await autofillDialog.getByText('미리 생성한 제목', { exact: true }).waitFor();
    assert.equal(
      (await narrowData()).rows.find((row) => row.id === 'autofill')?.cells.title ?? '',
      '',
    );
    await autofillDialog
      .getByRole('button', { name: t('dbx.close'), exact: true })
      .first()
      .click();
  } finally {
    await current.unroute('**/api/ai/models');
    await current.unroute('**/api/ai/chat');
  }
  for (const title of ['먼저 저장한 제목', '뒤늦게 생성한 제목']) {
    await mutate({ type: 'row.fillTitle', id: 'autofill', title }, narrowSchema.id);
  }
  assert.equal(
    (await narrowData()).rows.find((row) => row.id === 'autofill')?.cells.title,
    '먼저 저장한 제목',
  );
  const originalTitle = String(
    (await narrowData()).rows.find((row) => row.id === 'single')?.cells.title,
  );
  const originalGroup = groupedTable.filter({ hasText: originalTitle });
  await originalGroup.locator('.qdb-add-row').click();
  await current.locator('.qdb-cell-input').waitFor();
  assert.equal(await current.locator('.qdb-cell-input').inputValue(), originalTitle);
  await current.keyboard.press('Escape');
  assert.equal(
    (await narrowData()).rows.filter((row) => row.cells.title === originalTitle).length,
    2,
  );
  for (const toggle of await current.locator('.qdb-group-row button').all()) {
    if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click();
  }
  await current.getByRole('button', { name: t('dbx.header.ungroup'), exact: true }).click();
  await settled();
  assert.equal((await narrowData()).views[0].groupBy, undefined);
  assert.equal(await groupedTable.count(), 0);

  stage = 'twelve-column geometry and quiet display cells';
  await current.goto(`${origin}/${source.id}`);
  await cell('alpha', 'title').waitFor();
  assert.equal((await get()).schema.properties.length, 12);
  const widths = await current
    .locator('tr[data-row-id="alpha"] td[data-property-id]')
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().width));
  assert.ok(Math.abs(widths[0] - 280) < 2);
  for (const width of widths.slice(1))
    assert.ok(Math.abs(width - 180) < 2, `Expected 180px column, got ${width}`);
  assert.equal(
    await current
      .locator('.qdb-table-scroll')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
    true,
  );
  assert.equal(
    await current.locator('.qdb-table tbody').locator('input,textarea,select').count(),
    0,
  );
  await screenshot('wide-light');

  stage = 'one editor, draft refresh and IME';
  await open('alpha', 'note');
  assert.equal(await editor().count(), 1);
  await editor().fill('아직 저장하지 않은 한글');
  await mutate({ type: 'row.update', id: 'beta', cells: { amount: 30 } });
  const refreshed = current.waitForResponse(
    (response) =>
      response.url() === `${origin}${endpoint}` && response.request().method() === 'GET',
  );
  await current.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
  assert.equal(await editor().inputValue(), '아직 저장하지 않은 한글');
  assert.equal(await editor().evaluate((element) => document.activeElement === element), true);
  await editor().dispatchEvent('compositionstart');
  await editor().dispatchEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    isComposing: true,
    bubbles: true,
  });
  assert.equal(await editor().count(), 1);
  assert.equal((await get()).rows.find((row) => row.id === 'alpha')!.cells.note, '초기 메모');
  await editor().dispatchEvent('compositionend');
  await editor().press('Enter');
  await waitValue('alpha', 'note', '아직 저장하지 않은 한글');
  await focused('beta', 'note');
  await cell('beta', 'note').press('Enter');
  await editor().fill('탭 저장');
  await editor().press('Tab');
  await waitValue('beta', 'note', '탭 저장');
  await focused('beta', 'amount');
  await cell('beta', 'amount').press('Shift+Tab');
  await focused('beta', 'note');
  await cell('beta', 'note').press('Enter');
  await editor().fill('취소할 값');
  await editor().press('Escape');
  await focused('beta', 'note');
  assert.equal((await get()).rows.find((row) => row.id === 'beta')!.cells.note, '탭 저장');
  await cell('beta', 'note').press('x');
  assert.equal(await editor().inputValue(), 'x');
  await editor().press('Enter');
  await waitValue('beta', 'note', 'x');
  await cell('alpha', 'note').focus();
  await cell('alpha', 'note').evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', '붙여넣기\n두 줄');
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    );
  });
  assert.equal(await editor().inputValue(), '붙여넣기\n두 줄');
  await editor().press('Enter');
  await waitValue('alpha', 'note', '붙여넣기\n두 줄');

  stage = 'IME starts directly on selected cell and defers blurred composition';
  await cell('beta', 'note').focus();
  await cell('beta', 'note').dispatchEvent('keydown', {
    key: 'Process',
    code: 'KeyG',
    keyCode: 229,
    bubbles: true,
  });
  await editor().waitFor();
  await editor().dispatchEvent('compositionstart');
  await editor().fill('선택 셀에서 바로 한글');
  await editor().dispatchEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    keyCode: 229,
    isComposing: true,
    bubbles: true,
  });
  assert.equal(await editor().count(), 1);
  assert.equal((await get()).rows.find((row) => row.id === 'beta')!.cells.note, 'x');
  await editor().dispatchEvent('compositionend');
  await editor().press('Enter');
  await waitValue('beta', 'note', '선택 셀에서 바로 한글');
  await open('beta', 'note');
  await editor().dispatchEvent('compositionstart');
  await editor().fill('포커스 이동 후 조합 저장');
  await current.locator('.qdb-search input').click();
  assert.equal(await editor().count(), 1);
  assert.equal(
    (await get()).rows.find((row) => row.id === 'beta')!.cells.note,
    '선택 셀에서 바로 한글',
    'Blur must defer saving unfinished composition',
  );
  await editor().dispatchEvent('compositionend');
  await waitValue('beta', 'note', '포커스 이동 후 조합 저장');
  await editor().waitFor({ state: 'hidden' });
  assert.equal(
    await current
      .locator('.qdb-search input')
      .evaluate((element) => document.activeElement === element),
    true,
    'Deferred composition commit must preserve the new focus',
  );

  stage = 'number validation and typed values';
  const previous = mutations.length;
  await open('alpha', 'amount');
  await editor().fill('12wat');
  await editor().press('Enter');
  assert.equal(await editor().count(), 1);
  await current.locator('.qdb-cell-error[role="alert"]').waitFor();
  assert.equal(
    mutations
      .slice(previous)
      .filter(
        (action) =>
          action.type === 'row.update' && action.id === 'alpha' && 'amount' in action.cells,
      ).length,
    0,
  );
  await open('beta', 'note');
  await editor().press('Escape');
  await open('alpha', 'amount');
  assert.equal(await editor().inputValue(), '12wat');
  await editor().press('Escape');
  await open('alpha', 'amount');
  await editor().fill('1,234.5');
  await editor().press('Tab');
  await waitValue('alpha', 'amount', 1234.5);
  await cell('alpha', 'percent').press('Enter');
  await editor().fill('25%');
  await editor().press('Enter');
  await waitValue('alpha', 'percent', 0.25);
  assert.ok((await cell('alpha', 'percent').innerText()).includes('25%'));
  await cell('alpha', 'checked').scrollIntoViewIfNeeded();
  await cell('alpha', 'checked').getByRole('checkbox', { name: '확인', exact: true }).click();
  await waitValue('alpha', 'checked', true);
  await open('alpha', 'due');
  await popup().getByLabel('마감일', { exact: true }).fill('2026-11-05');
  await waitValue('alpha', 'due', '2026-11-05');
  await current.keyboard.press('Escape');
  assert.equal(
    await cell('alpha', 'due').locator('.qdb-cell-date-label').innerText(),
    '2026. 11. 5.',
    'Date-only values must not move to the previous day in New York',
  );
  const timestamp = '2026-02-28T23:45:12.123+09:00';
  await mutate({ type: 'row.update', id: 'alpha', cells: { due: timestamp } });
  await current.reload();
  await cell('alpha', 'title').waitFor();
  await open('alpha', 'due');
  await current.keyboard.press('Escape');
  assert.equal(
    (await get()).rows.find((row) => row.id === 'alpha')!.cells.due,
    timestamp,
    'Opening and dismissing date editor must preserve time',
  );
  await open('alpha', 'due');
  await popup().getByLabel('마감일', { exact: true }).fill('2026-03-01');
  await waitValue('alpha', 'due', '2026-03-01T23:45:12.123+09:00');
  assert.equal(
    await popup()
      .getByRole('checkbox', { name: t('dbx.cell.includeTime'), exact: true })
      .isChecked(),
    true,
  );
  assert.equal(
    await popup().getByLabel(t('dbx.cell.time'), { exact: true }).inputValue(),
    '23:45:12',
  );
  await screenshot('date-offset');
  await popup().getByLabel(t('dbx.cell.time'), { exact: true }).fill('10:11:12');
  await waitValue('alpha', 'due', '2026-03-01T10:11:12+09:00');
  await popup()
    .getByRole('checkbox', { name: t('dbx.cell.includeTime'), exact: true })
    .uncheck();
  await waitValue('alpha', 'due', '2026-03-01');
  assert.equal(await popup().locator('input[type="time"]').count(), 0);
  await current.keyboard.press('Escape');
  assert.equal(
    await cell('alpha', 'due').locator('.qdb-cell-date-label').innerText(),
    '2026. 3. 1.',
  );

  stage = 'outside popup click preserves search focus and popup transition';
  await open('alpha', 'priority');
  await current.locator('.qdb-search input').click();
  await popup().waitFor({ state: 'hidden' });
  await current.locator('.qdb-search input').fill('알파');
  await current.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(
    await current
      .locator('.qdb-search input')
      .evaluate((element) => document.activeElement === element),
    true,
  );
  assert.equal(await current.locator('.qdb-search input').inputValue(), '알파');
  await current.locator('.qdb-search input').fill('');
  await cell('beta', 'title').waitFor();
  await open('alpha', 'priority');
  await open('alpha', 'status');
  await current.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(await popup().getAttribute('aria-label'), '상태');
  assert.equal(await popup().count(), 1);
  assert.equal(
    await popup()
      .getByRole('combobox')
      .evaluate((element) => document.activeElement === element),
    true,
    'Closing old popup must not reselect its former cell',
  );
  assert.equal(await cell('alpha', 'status').getAttribute('aria-selected'), 'true');
  await current.keyboard.press('Escape');

  stage = 'searchable anchored select, status and immediate multi-select';
  await open('alpha', 'priority');
  const rect = await popup().boundingBox();
  assert.ok(rect && rect.width <= 340 && rect.width >= 250);
  assert.equal(
    await popup().evaluate((element) => {
      const backdrop = getComputedStyle(element, '::backdrop');
      return (
        backdrop.backgroundColor === 'rgba(0, 0, 0, 0)' ||
        backdrop.backgroundColor === 'transparent'
      );
    }),
    true,
    'Cell popover must not dim the entire page',
  );
  assert.ok(await popup().locator('.qdb-color-red').count());
  await popup().getByRole('combobox').fill('높');
  await popup().getByRole('combobox').press('Enter');
  await waitValue('alpha', 'priority', 'high');
  assert.equal(await popup().count(), 0);
  await focused('alpha', 'priority');
  await open('alpha', 'priority');
  await popup()
    .getByRole('button', { name: t('dbx.cell.clear'), exact: true })
    .click();
  await waitValue('alpha', 'priority', null);
  await open('alpha', 'status');
  await popup().getByRole('combobox').fill('완');
  await popup().getByRole('combobox').press('Enter');
  await waitValue('alpha', 'status', 'done');
  await open('alpha', 'tags');
  await popup().getByRole('option', { name: '백엔드', exact: true }).click();
  await waitValue('alpha', 'tags', ['front', 'back']);
  assert.equal(await popup().count(), 1);
  assert.equal(
    await popup()
      .getByRole('button', { name: t('dbx.cell.done'), exact: true })
      .count(),
    0,
  );
  await popup().getByRole('combobox').fill('프런트');
  await popup().getByRole('combobox').press('Enter');
  await waitValue('alpha', 'tags', ['back']);
  await popup()
    .getByRole('button', { name: t('dbx.cell.clear'), exact: true })
    .click();
  await waitValue('alpha', 'tags', []);
  await current.keyboard.press('Escape');

  stage = 'new option uses atomic schema mutation';
  let release!: () => void,
    started!: () => void,
    held = false;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    began = new Promise<void>((resolve) => {
      started = resolve;
    });
  await current.route(`**${endpoint}/mutate`, async (route) => {
    const action = route.request().postDataJSON() as DbMutation;
    if (!held && action.type === 'property.option.add') {
      held = true;
      started();
      await gate;
    }
    await route.continue();
  });
  try {
    await open('alpha', 'tags');
    await popup().getByRole('combobox').fill('새 태그');
    await popup().locator('.qdb-cell-create').click();
    await began;
    await mutate({
      type: 'property.option.add',
      id: 'tags',
      option: { id: 'concurrent-option', name: '다른 사용자의 태그', color: 'green' },
    });
    release();
    const deadline = Date.now() + 15000;
    let optionId: string | undefined;
    while (Date.now() < deadline) {
      const data = await get();
      optionId = data.schema.properties
        .find((property) => property.id === 'tags')
        ?.options?.find((option) => option.name === '새 태그')?.id;
      if (
        optionId &&
        data.rows.find((row) => row.id === 'alpha')?.cells.tags instanceof Array &&
        (data.rows.find((row) => row.id === 'alpha')!.cells.tags as string[]).includes(optionId)
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.ok(optionId);
    const options = (await get()).schema.properties.find(
      (property) => property.id === 'tags',
    )!.options!;
    assert.ok(options.some((option) => option.id === 'concurrent-option'));
    assert.ok(options.find((option) => option.id === optionId)!.color);
    assert.ok(
      mutations.some(
        (action) => action.type === 'property.option.add' && action.option.name === '새 태그',
      ),
    );
    await current.keyboard.press('Escape');
    assert.ok((await cell('alpha', 'tags').innerText()).includes('새 태그'));
  } finally {
    release?.();
    await current.unroute(`**${endpoint}/mutate`);
  }

  stage = 'bottom new row edits title, toolbar new opens row page';
  const oldIds = new Set((await get()).rows.map((row) => row.id));
  await current.locator('.qdb-add-row').click();
  await editor().waitFor();
  assert.equal(await current.locator('.qdb-row-detail').count(), 0);
  assert.equal(
    await editor().getAttribute('aria-label'),
    (await get()).schema.properties.find((property) => property.type === 'title')!.name,
  );
  await editor().fill('아래에서 추가한 행');
  await editor().press('Enter');
  const created = (await get()).rows.find((row) => !oldIds.has(row.id));
  assert.ok(created);
  await waitValue(created.id, 'title', '아래에서 추가한 행');
  await current.locator('.qdb-tools .qdb-primary').click();
  await current.locator('.qdb-row-detail').waitFor();
  await current
    .locator('.qdb-row-detail')
    .getByRole('button', { name: t('dbx.row.close'), exact: true })
    .click();
  await current.locator('.qdb-row-detail').waitFor({ state: 'hidden' });

  stage = 'column resize pointer, keyboard, concurrent columns and reload';
  await current.locator('.qdb-table-scroll').evaluate((element) => {
    element.scrollLeft = 0;
  });
  const name = (await get()).schema.properties.find((property) => property.id === 'title')!.name;
  const separator = current.getByRole('separator', {
    name: t('dbx.columnWidth', { name }),
    exact: true,
  });
  await separator.hover();
  const box = await separator.boundingBox();
  assert.ok(box);
  await current.mouse.move(box.x + box.width / 2, box.y + 10);
  await current.mouse.down();
  await current.mouse.move(box.x + box.width / 2 + 70, box.y + 10);
  await current.mouse.up();
  await settled();
  const resizedWidth = (await cell('alpha', 'title').boundingBox())!.width;
  assert.ok(
    Math.abs(resizedWidth - 350) < 2,
    `Pointer resize expected350px, got${resizedWidth}; stored${JSON.stringify((await get()).views[0].widths)}; separator${JSON.stringify(box)}`,
  );
  await separator.press('ArrowRight');
  await settled();
  assert.equal((await get()).views[0].widths.title, 360);
  const second = await owner.newPage();
  second.on('pageerror', (error) => errors.push(error.message));
  await second.goto(`${origin}/${source.id}`);
  await second.locator('td[data-property-id="title"]').first().waitFor();
  await Promise.all([
    separator.press('Shift+ArrowRight'),
    second
      .getByRole('separator', { name: t('dbx.columnWidth', { name: '메모' }), exact: true })
      .press('ArrowRight'),
  ]);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const widths = (await get()).views[0].widths;
    if (widths.title === 400 && widths.note === 190) break;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  assert.deepEqual(
    { title: (await get()).views[0].widths.title, note: (await get()).views[0].widths.note },
    { title: 400, note: 190 },
  );
  await second.close();
  await current.reload();
  await cell('alpha', 'title').waitFor();
  assert.ok(Math.abs((await cell('alpha', 'title').boundingBox())!.width - 400) < 2);

  stage = 'schema-specific calculation popup';
  assert.equal(await current.locator('.qdb-table tfoot').count(), 0);
  await current.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  const settings = current.locator('dialog.qdb-settings');
  await settings.getByRole('button', { name: t('dbx.properties'), exact: true }).click();
  const titleCalculation = settings.getByRole('combobox', {
    name: t('dbx.calculateProperty', { name: '제목' }),
    exact: true,
  });
  assert.equal(
    await titleCalculation
      .locator('option')
      .filter({ hasText: t('dbx.property.aggregate.sum') })
      .count(),
    0,
  );
  await titleCalculation.selectOption('count');
  await settings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
  await settled();
  const titleCalculate = current.locator('tfoot td').first().getByRole('button');
  await titleCalculate.hover();
  await titleCalculate.click();
  let summary = current.locator('.qdb-summary-menu:popover-open');
  assert.equal(
    await summary
      .getByRole('menuitemradio', { name: t('dbx.property.aggregate.sum'), exact: true })
      .count(),
    0,
  );
  await summary
    .getByRole('menuitemradio', { name: t('dbx.property.aggregate.count'), exact: true })
    .click();
  await settled();
  assert.equal((await get()).views[0].aggregations?.title, 'count');
  const amountIndex = (await get()).schema.properties.findIndex(
    (property) => property.id === 'amount',
  );
  await current.locator('tfoot td').nth(amountIndex).getByRole('button').click();
  summary = current.locator('.qdb-summary-menu:popover-open');
  await summary
    .getByRole('menuitemradio', { name: t('dbx.property.aggregate.sum'), exact: true })
    .click();
  await settled();
  assert.equal((await get()).views[0].aggregations?.amount, 'sum');

  await titleCalculate.click();
  await current
    .locator('.qdb-summary-menu:popover-open')
    .getByRole('menuitemradio', { name: t('dbx.noCalculation'), exact: true })
    .click();
  await settled();
  await current.locator('tfoot td').nth(amountIndex).getByRole('button').click();
  await current
    .locator('.qdb-summary-menu:popover-open')
    .getByRole('menuitemradio', { name: t('dbx.noCalculation'), exact: true })
    .click();
  await settled();
  assert.equal(
    await current.locator('.qdb-table tfoot').count(),
    0,
    'Removing the final calculation must remove the footer',
  );
  await current.reload();
  await cell('alpha', 'title').waitFor();
  assert.equal(await current.locator('.qdb-table tfoot').count(), 0);

  stage = 'failed mutation survives refresh and retry';
  let failed = false;
  await current.route(`**${endpoint}/mutate`, async (route) => {
    const action = route.request().postDataJSON() as DbMutation;
    if (
      !failed &&
      action.type === 'row.update' &&
      action.id === 'alpha' &&
      'note' in action.cells
    ) {
      failed = true;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'fixture temporary failure' }),
      });
    } else await route.continue();
  });
  await open('alpha', 'note');
  await editor().fill('실패 후 다시 저장할 메모');
  await editor().press('Enter');
  await current.locator('.qdb-error-banner').waitFor();
  assert.notEqual(
    (await get()).rows.find((row) => row.id === 'alpha')!.cells.note,
    '실패 후 다시 저장할 메모',
  );
  const failedRefresh = current.waitForResponse(
    (response) =>
      response.url() === `${origin}${endpoint}` && response.request().method() === 'GET',
  );
  await current.evaluate(() => window.dispatchEvent(new Event('focus')));
  await failedRefresh;
  assert.ok((await cell('alpha', 'note').innerText()).includes('실패 후 다시 저장할 메모'));
  assert.equal(
    await current.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
    true,
  );
  await current.unroute(`**${endpoint}/mutate`);
  await current
    .locator('.qdb-error-banner')
    .getByRole('button', { name: t('dbx.retry'), exact: true })
    .click();
  await waitValue('alpha', 'note', '실패 후 다시 저장할 메모');
  await settled();

  stage = 'read-only cells and API guard';
  await request(owner, `/api/pages/${source.id}/sharing/people`, 'POST', {
    email: 'viewer@example.test',
    permission: 'view',
  });
  const readonly = await viewer.newPage();
  readonly.on('pageerror', (error) => errors.push(error.message));
  await readonly.goto(`${origin}/${source.id}`);
  await readonly.locator('td[data-property-id="title"]').first().waitFor();
  const readonlyTitle = readonly.locator('tr[data-row-id="alpha"] td[data-property-id="title"]');
  await readonlyTitle.click();
  await readonlyTitle.press('Enter');
  await readonlyTitle.press('q');
  assert.equal(
    await readonly
      .locator('.qdb-cell-input,.qdb-cell-popover,.qdb-add-row,.qdb-column-resize,.qdb-row-actions')
      .count(),
    0,
  );
  assert.equal(
    (
      await viewer.request.post(`${origin}${endpoint}/mutate`, {
        headers: { 'X-Workspace-Id': workspace.id },
        data: { type: 'row.update', id: 'alpha', cells: { amount: 999 } },
      })
    ).status(),
    403,
  );
  await readonly.close();

  stage = 'light dark and narrow visual artifacts';
  await current.locator('.qdb-table-scroll').evaluate((element) => {
    element.scrollLeft = 0;
  });
  await screenshot('edited-light');
  await current.evaluate(() => localStorage.setItem('theme', 'dark'));
  await current.reload();
  await cell('alpha', 'title').waitFor();
  await screenshot('edited-dark');
  await open('alpha', 'tags');
  await screenshot('tags-dark');
  await current.keyboard.press('Escape');
  await current.setViewportSize({ width: 390, height: 844 });
  await alignedButtons();
  await open('alpha', 'priority');
  const bounds = await popup().boundingBox();
  assert.ok(
    bounds &&
      bounds.x >= 7 &&
      bounds.x + bounds.width <= 383 &&
      bounds.y >= 7 &&
      bounds.y + bounds.height <= 837,
    `Narrow popover escapes viewport: ${JSON.stringify(bounds)}`,
  );
  await screenshot('picker-narrow');
  await current.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  rmSync(join(root, '.playwright-mcp/database-cells-failure.png'), { force: true });
  console.log(
    'Verified: real SQLite-backed cell editing, canonical typed values, atomic options, fixed widths, keyboard/IME/paste, retry protection, read-only guards, inline creation and calculation popups',
  );
} catch (error) {
  console.error(
    'Database cells browser failure stage:',
    stage,
    '\nBrowser runtime errors:',
    errors,
  );
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-2200));
    try {
      mkdirSync(join(root, '.playwright-mcp'), { recursive: true });
      await page.screenshot({
        path: join(root, '.playwright-mcp/database-cells-failure.png'),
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
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
