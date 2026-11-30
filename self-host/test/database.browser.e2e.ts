import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Page } from '../../worker/src/types';
import type { DbData, DbMutation, DbProperty, DbValue } from '../../worker/src/lib/database-types';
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
  { SESSION_SECRET: 'database-browser-fixture-secret-with-32-characters', PUBLIC_ORIGIN: origin },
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

  stage = 'property add and edit';
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  const propertyDialog = page.locator('dialog.qdb-property-dialog');
  await propertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).fill('설명');
  await propertyDialog.getByLabel(t('dbx.property.typeLabel')).selectOption('text');
  await screenshot('property-light');
  await propertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await propertyDialog.waitFor({ state: 'hidden' });
  await page
    .getByRole('button', { name: t('dbx.editProperty', { name: '설명' }), exact: true })
    .click();
  await propertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).fill('메모');
  await propertyDialog.getByRole('button', { name: t('dbx.property.save'), exact: true }).click();
  await propertyDialog.waitFor({ state: 'hidden' });
  const noteId = (await get()).schema.properties.find((property) => property.name === '메모')!.id;
  assert.ok(noteId);
  assert.equal(
    await alpha().locator('input,textarea,select').count(),
    0,
    'Idle rows must display values rather than a permanently open form',
  );
  console.log('Verified: native property modal creates a persisted property and edits its name');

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
  await page.keyboard.press('Escape');
  await tags.waitFor({ state: 'hidden' });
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
    'Verified: select/status IDs, multi-select IDs, dates and booleans use real persisted typed values',
  );

  stage = 'formula and relation rollup';
  await page.getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await propertyDialog.getByLabel(t('dbx.property.name'), { exact: true }).fill('계산 합계');
  await propertyDialog.getByLabel(t('dbx.property.typeLabel')).selectOption('formula');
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
  await relation.getByRole('option', { name: '디자인', exact: true }).click();
  assert.equal(
    await relation
      .getByRole('option', { name: '디자인', exact: true })
      .getAttribute('aria-selected'),
    'true',
  );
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
  assert.ok(
    (await alpha().locator('td').first().boundingBox())!.width >= 270,
    'Configured title column must retain its 280px width',
  );
  assert.equal(
    await page
      .locator('.qdb-table-scroll')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
    true,
    'Wide schemas must scroll horizontally',
  );
  await page.locator('.qdb-table-scroll').evaluate((element) => {
    element.scrollLeft = 0;
  });
  await screenshot('table-light');
  console.log(
    'Verified: formula syntax validation, computed formula, authorized relation chooser and live sum rollup',
  );

  stage = 'saved layouts';
  const names = {
    board: '업무 보드',
    gallery: '갤러리 보기',
    list: '목록 보기',
    calendar: '일정 보기',
  };
  for (const type of ['board', 'gallery', 'list', 'calendar'] as const) {
    await page.getByRole('button', { name: t('dbx.newView'), exact: true }).click();
    const settings = page.locator('dialog.qdb-settings');
    await settings.getByLabel(t('dbx.viewName'), { exact: true }).fill(names[type]);
    await settings.getByRole('button', { name: t(`dbx.layout.${type}`), exact: true }).click();
    if (type === 'board') await settings.getByLabel(t('dbx.groupBy')).selectOption('status');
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
    if (type === 'calendar') {
      await page.getByRole('button', { name: '알파 프로젝트', exact: true }).waitFor();
      await screenshot('calendar-light');
    }
    await page.reload();
    await page.locator(`.qdb-${type}`).waitFor();
    assert.equal(
      await page.getByRole('tab', { name: names[type], exact: true }).getAttribute('aria-selected'),
      'true',
    );
  }
  assert.equal((await get()).views.length, 5);
  console.log(
    'Verified: table/board/gallery/list/calendar layouts, board grouping, calendar dates and saved view selection survive reload',
  );

  stage = 'persisted filters and sorts';
  await page.getByRole('tab', { name: t('dbx.layout.table'), exact: true }).click();
  await page.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
  const settings = page.locator('dialog.qdb-settings');
  await settings.getByRole('button', { name: t('dbx.filters'), exact: true }).click();
  await settings.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await settings.getByLabel(t('dbx.filterProperty'), { exact: true }).selectOption('title');
  await settings.getByLabel(t('dbx.filterValue'), { exact: true }).fill('알파');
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
  assert.equal(table.filters[0].value, '알파');
  assert.deepEqual(table.sorts, [{ propertyId: 'price', direction: 'desc' }]);
  await mutate({ type: 'view.update', id: table.id, patch: { filters: [] } });
  await page.reload();
  await alpha().waitFor();
  console.log(
    'Verified: UI filter and sort rules persist in the real database and apply after reload',
  );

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
  assert.equal(await anonymous.locator('.qdb-snapshot .qdb-view-tabs button').count(), 5);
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
  for (const type of ['board', 'gallery', 'list', 'calendar'] as const) {
    await anonymous
      .locator('.qdb-view-tabs')
      .getByRole('button', { name: names[type], exact: true })
      .click();
    await anonymous.locator(`.qdb-${type}`).waitFor();
    assert.equal(
      await anonymous
        .locator(
          '.qdb-table input,.qdb-table select,.qdb-cell-choice-trigger,.qdb-row-actions,[contenteditable="true"]',
        )
        .count(),
      0,
    );
    if (type === 'board' || type === 'calendar') await screenshot(`publication-${type}`, anonymous);
  }
  console.log(
    'Verified: anonymous /s publication renders five saved database layouts, real formula and public rollup results; private related rows/labels are removed and editing stays disabled',
  );
  await anonymousContext.close();
  console.log(
    'Verified: view-only members and anonymous link viewers cannot edit cells; API independently rejects member mutations',
  );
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
