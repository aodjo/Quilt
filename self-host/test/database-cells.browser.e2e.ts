import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { chromium, type BrowserContext, type Page as BrowserPage } from 'playwright';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import type { AppEnv, Comment, Page } from '../../worker/src/types';
import { DATABASE_COLORS } from '../../worker/src/lib/database-types';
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
  const openDatabaseSearch = async () => {
    const input = current.locator('.qdb-search input');
    const trigger = current.locator('[data-database-tool="search"]');
    if (await trigger.getAttribute('aria-expanded') !== 'true') {
      await trigger.click();
    } else {
      await input.focus();
    }
    await current.waitForFunction(() => document.activeElement?.matches('.qdb-search input'));
    return input;
  };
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
  const pageBounds = await current.locator('.qdb-page').evaluate((element) => {
    const page = element.getBoundingClientRect();
    const heading = element.querySelector('.qdb-page-heading')!.getBoundingClientRect();
    const table = element.querySelector('.qdb-table-scroll')!.getBoundingClientRect();
    const first = element.querySelector('.qdb-property-row th[scope="col"]')!.getBoundingClientRect();
    return {
      width: element.clientWidth,
      available: element.closest('main')!.clientWidth,
      leftGutter: first.left - page.left,
      rightGutter: page.right - table.right,
      headingOffset: heading.left - first.left,
    };
  });
  assert.equal(pageBounds.width, pageBounds.available, 'Database must fill the main pane');
  assert.equal(pageBounds.leftGutter, 96, 'Wide tables must keep the desktop page inset');
  assert.equal(pageBounds.rightGutter, pageBounds.leftGutter);
  assert.equal(pageBounds.headingOffset, 0, 'Heading and table must share the same left edge');
  assert.equal(await current.locator('.qdb-page-heading .page-title').evaluate(el => getComputedStyle(el).fontSize), '32px');
  assert.equal((await current.locator('.qdb-view-tab[aria-selected=true]').boundingBox())!.height, 32);
  assert.equal((await current.locator('.qdb-property-row').boundingBox())!.height, 36);
  assert.equal((await current.locator('.qdb-table tr[data-row-id="single"]').boundingBox())!.height, 37);
  assert.equal(await current.locator('.qdb-add-property').textContent(), t('dbx.addProperty'));
  const geometry = await current
    .locator('.qdb-table tbody tr[data-row-id="single"]')
    .evaluate((element) => ({
      title: element.querySelector('td[data-property-id="title"]')!.getBoundingClientRect().width,
      action: element.querySelector('td.qdb-action-column')!.getBoundingClientRect().width,
      spacer: element.querySelector('td.qdb-table-spacer')!.getBoundingClientRect().width,
    }));
  assert.ok(Math.abs(geometry.title - 280) < 2, `Title must be 280px, got ${geometry.title}`);
  assert.ok(Math.abs(geometry.action - 40) < 2, `Actions must be 40px, got ${geometry.action}`);
  const titleHeaderIcon = current.locator('.qdb-property-row th[scope="col"]').first().locator('.qdb-property-icon');
  const titlePageIcon = cell('single', 'title').locator('.qdb-cell-page-icon');
  const assertTitleIconsAligned = async () => {
    const header = await titleHeaderIcon.boundingBox();
    const item = await titlePageIcon.boundingBox();
    assert.ok(header && item);
    assert.ok(Math.abs(header.x - item.x) < 1, `Title icons differ by ${Math.abs(header.x - item.x)}px`);
  };
  await assertTitleIconsAligned();
  await cell('single', 'title').hover();
  const singleRowCheck = current.locator('button[data-select-table-row="single"]');
  await singleRowCheck.click();
  assert.equal(await singleRowCheck.getAttribute('aria-checked'), 'true');
  await assertTitleIconsAligned();
  await singleRowCheck.click();
  await current.locator('.qdb-page-heading').hover();
  assert.ok(
    geometry.spacer > 400,
    `Trailing spacer must absorb the content width, got ${geometry.spacer}`,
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
        radius: style.borderStartStartRadius,
        padding: style.paddingInline,
      };
    });
    const add = await current.locator('.qdb-tools .qdb-new-split').evaluate((element) => {
      const primary = element.querySelector('.qdb-primary');
      if (!primary) throw new Error('New row button is missing');
      const rect = element.getBoundingClientRect(),
        style = getComputedStyle(primary);
      return {
        right: rect.right,
        height: rect.height,
        color: style.backgroundColor,
        font: style.fontSize,
        radius: style.borderStartStartRadius,
        padding: style.paddingInline,
      };
    });
    const contentRight = await current
      .locator('.qdb-table-scroll')
      .evaluate((element) => element.getBoundingClientRect().right);
    assert.ok(
      Math.abs(contentRight - add.right - 8) <= 1,
      `Table/add right edges differ: ${contentRight}/${add.right}`,
    );
    assert.equal(add.height, share.height);
    assert.equal(add.font, share.font);
    assert.equal(add.radius, share.radius);
    assert.equal(add.color, 'rgb(39, 131, 222)');
    assert.equal(add.padding, current.viewportSize()!.width <= 440 ? '6px' : '8px');
  };
  await alignedButtons();
  await screenshot('one-column-light');
  const desktopSize = current.viewportSize()!;
  await current.setViewportSize({ width: 390, height: 844 });
  await current.locator('.qdb-add-property span').waitFor({ state: 'detached' });
  assert.equal(await current.locator('.qdb-add-property').getAttribute('aria-label'), t('dbx.addProperty'));
  await current.setViewportSize(desktopSize);
  await current.locator('.qdb-add-property span').waitFor();

  stage = 'compact database toolbar and on-demand search';
  const toolsBar = current.locator('.qdb-page .qdb-tools');
  const toolGeometry = await toolsBar.locator('button.qdb-tool-icon:visible, .qdb-new-split').evaluateAll((elements) =>
    elements.map((element) => ({
      center: element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2,
      label: element.getAttribute('aria-label'),
    })),
  );
  assert.equal(toolGeometry.length, 5);
  assert.equal(await toolsBar.getByRole('button', { name: t('dbx.lockDatabase'), exact: true }).count(), 0);
  assert.equal(await toolsBar.locator('[data-row-layout-open]').count(), 0);
  assert.ok(toolGeometry.every(({ center }) => Math.abs(center - toolGeometry[0].center) <= 1));
  assert.ok(toolGeometry.slice(0, -1).every(({ label }) => label));
  const toolbarSettingsTrigger = toolsBar.locator('[data-database-tool="settings"]');
  await toolbarSettingsTrigger.click();
  const toolbarSettings = current.locator('dialog.qdb-settings');
  await toolbarSettings.waitFor();
  const settingsPanelBounds = (await toolbarSettings.boundingBox())!;
  const toolbarBounds = (await toolsBar.boundingBox())!;
  assert.ok(Math.abs(settingsPanelBounds.x + settingsPanelBounds.width - toolbarBounds.x - toolbarBounds.width) <= 1);
  assert.equal(await toolbarSettings.getAttribute('data-view-settings-panel'), 'true');
  await toolbarSettings.getByRole('textbox', { name: t('dbx.viewName'), exact: true }).waitFor();
  await toolbarSettings.getByRole('button', { name: t('dbx.editProperties'), exact: true }).waitFor();
  await toolbarSettings.getByRole('button', { name: t('dbx.lockDatabase'), exact: true }).waitFor();
  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await toolbarSettings.getByRole('button', { name: t('dbx.viewMenu.copyLink'), exact: true }).click();
  await toolbarSettings.getByRole('status').filter({ hasText: t('dbx.viewMenu.copied') }).waitFor();
  assert.match(await current.evaluate(() => navigator.clipboard.readText()), new RegExp(`/${narrowSchema.id}\\?view=`));
  const layoutSection = toolbarSettings.getByRole('button', { name: t('dbx.layout'), exact: true });
  await layoutSection.click();
  await toolbarSettings.getByRole('combobox', { name: t('dbx.openPagesIn'), exact: true }).waitFor();
  await toolbarSettings.locator('[data-view-settings-back]').click();
  await layoutSection.and(current.locator(':focus')).waitFor();
  await toolbarSettings.locator('header').getByRole('button', { name: t('dbx.close'), exact: true }).click();
  await toolbarSettings.waitFor({ state: 'hidden' });
  await toolbarSettingsTrigger.and(current.locator(':focus')).waitFor();

  const sortTrigger = current.locator('[data-database-tool="sorts"]');
  const sortPicker = current.locator('[data-database-sort-picker]:popover-open');
  const sortSearch = sortPicker.getByRole('combobox', { name: t('dbx.header.chooseSortProperty') });
  stage = 'database filter picker, quick value editor, and advanced group';
  const filterTrigger = toolsBar.locator('[data-database-tool="filters"]');
  const filterPicker = current.locator('[data-database-filter-picker]:popover-open');
  const filterInput = filterPicker.getByRole('combobox', { name: t('dbx.header.chooseFilterProperty') });
  await filterTrigger.click();
  await filterInput.waitFor();
  const anchor = (await filterTrigger.boundingBox())!;
  const panel = (await filterPicker.boundingBox())!;
  assert.ok(Math.abs(panel.x - anchor.x) < 2 && Math.abs(panel.y - anchor.y - anchor.height - 6) < 2);
  await filterInput.fill('없는 속성');
  assert.equal(await filterPicker.getByRole('option').count(), 0);
  const filterSchema = () => request<DbData>(owner, `/api/database/${narrowSchema.id}`);
  await filterInput.fill((await filterSchema()).schema.properties.find(({ id }) => id === 'title')!.name);
  assert.equal(await filterPicker.getByRole('option').count(), 1);
  await filterInput.press('Enter');
  await filterPicker.waitFor({ state: 'hidden' });
  const quickFilter = current.locator('.qdb-quick-filter-popover:popover-open');
  const filterValue = quickFilter.getByRole('textbox', { name: t('dbx.filterValue') });
  await filterValue.waitFor();
  assert.equal(await filterValue.evaluate((input) => document.activeElement === input), true);
  await filterValue.fill('일치하지 않는 제목');
  await cell('single', 'title').waitFor({ state: 'hidden' });
  await filterValue.press('Escape');
  await quickFilter.waitFor({ state: 'hidden' });
  await filterTrigger.click();
  assert.equal(await filterTrigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await current.locator('.qdb-quick-filter-chip').count(), 0);
  await cell('single', 'title').waitFor({ state: 'hidden' });
  await filterTrigger.click();
  assert.equal(await filterTrigger.getAttribute('aria-expanded'), 'true');
  await current.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await filterInput.waitFor();
  await filterInput.press('Escape');
  await filterPicker.waitFor({ state: 'hidden' });
  await current.locator('.qdb-quick-filter-chip').click();
  await quickFilter.getByRole('button', { name: t('dbx.removeFilter'), exact: true }).click();
  await cell('single', 'title').waitFor();

  await filterTrigger.click();
  assert.equal(await filterInput.inputValue(), '');
  await filterPicker.getByRole('button', { name: t('dbx.header.addAdvancedFilter') }).click();
  const advanced = current.getByRole('dialog', { name: t('dbx.header.advancedFilter') });
  await advanced.waitFor();
  const advancedValues = advanced.getByRole('textbox', { name: t('dbx.filterValue') });
  assert.equal(await advancedValues.count(), 1);
  await advancedValues.first().fill('일치하지 않는 제목');
  await cell('single', 'title').waitFor({ state: 'hidden' });
  await advanced.getByRole('button', { name: t('dbx.addFilter'), exact: true }).click();
  await advancedValues.nth(1).fill('너비');
  await advanced.getByRole('combobox', { name: t('dbx.match'), exact: true }).selectOption('or');
  await cell('single', 'title').waitFor();
  await advancedValues.nth(1).press('Escape');
  await advanced.waitFor({ state: 'hidden' });
  const saveFilterDraft = async () => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}/api/database/${narrowSchema.id}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'view.update'),
      current.getByRole('button', { name: t('dbx.header.saveForEveryone'), exact: true }).click(),
    ]);
    assert.ok(response.ok(), await response.text());
  };
  assert.deepEqual((await filterSchema()).views[0].filters, []);
  await saveFilterDraft();
  const [group] = (await filterSchema()).views[0].filters;
  assert.ok(group && 'filters' in group);
  assert.equal(group.mode, 'or');
  assert.equal(group.filters.length, 2);
  await current.reload();
  await current.getByRole('button', { name: t('dbx.header.filterRuleCount', { count: '2' }), exact: true }).click();
  await advanced.waitFor();
  await advanced.getByRole('button', { name: t('dbx.filter.removeGroup'), exact: true }).click();
  await advanced.waitFor({ state: 'hidden' });
  await saveFilterDraft();
  assert.deepEqual((await filterSchema()).views[0].filters, []);
  console.log('Verified: anchored filter picker, keyboard property choice, draft isolation, collapsed controls and persisted advanced logic');

  stage = 'database search expands in the toolbar';
  const searchTrigger = toolsBar.locator('[data-database-tool="search"]');
  const searchExpansion = toolsBar.locator('.qdb-search-expansion');
  const searchInput = toolsBar.locator('.qdb-search input');
  assert.equal(await searchInput.isVisible(), false);

  const sampleSearchAnimation = () => toolsBar.evaluate(async (toolbar) => {
    const trigger = toolbar.querySelector<HTMLButtonElement>('[data-database-tool="search"]')!;
    const field = toolbar.querySelector<HTMLElement>('.qdb-search-expansion')!;
    const start = field.getBoundingClientRect().width;
    trigger.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const motion = field.getAnimations().find((animation) =>
      animation instanceof CSSTransition && animation.transitionProperty === 'width');
    const duration = motion?.effect?.getComputedTiming().activeDuration;
    if (!motion || typeof duration !== 'number') throw new Error('Expected a toolbar search width transition');
    motion.pause();
    motion.currentTime = duration / 2;
    const middle = field.getBoundingClientRect().width;
    motion.finish();
    await Promise.allSettled(field.getAnimations().map((animation) => animation.finished));
    return { start, middle, end: field.getBoundingClientRect().width, inert: field.inert };
  });
  const expanding = await sampleSearchAnimation();
  assert.equal(expanding.start, 0);
  assert.ok(expanding.start < expanding.middle && expanding.middle < expanding.end);
  assert.equal(expanding.inert, false);
  const collapsing = await sampleSearchAnimation();
  assert.ok(collapsing.end < collapsing.middle && collapsing.middle < collapsing.start);
  assert.equal(collapsing.end, 0);
  assert.equal(collapsing.inert, true);

  await current.emulateMedia({ reducedMotion: 'reduce' });
  await openDatabaseSearch();
  assert.equal(await searchExpansion.evaluate((field) => field.getAnimations().length), 0);
  assert.equal((await searchExpansion.boundingBox())!.width, expanding.end);
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden' });
  await current.emulateMedia({ reducedMotion: null });

  await openDatabaseSearch();
  await searchExpansion.evaluate(async (field) => {
    await Promise.allSettled(field.getAnimations().map((animation) => animation.finished));
  });
  assert.equal(await searchInput.getAttribute('placeholder'), t('dbx.header.searchPlaceholder'));
  const searchBounds = (await searchInput.boundingBox())!;
  const triggerBounds = (await searchTrigger.boundingBox())!;
  assert.ok(searchBounds.width >= 120 && searchBounds.x >= triggerBounds.x + triggerBounds.width);
  assert.ok(Math.abs(searchBounds.y + searchBounds.height / 2 - triggerBounds.y - triggerBounds.height / 2) <= 1);
  await searchInput.press('Tab');
  await searchInput.waitFor({ state: 'hidden' });
  await (await openDatabaseSearch()).fill('검색 결과 없음');
  await cell('single', 'title').waitFor({ state: 'hidden' });
  const clearSearch = toolsBar.getByRole('button', { name: t('search.clear'), exact: true });
  await searchInput.press('Tab');
  await clearSearch.press('Tab');
  assert.equal(await searchInput.isVisible(), true);
  await searchTrigger.click();
  await searchInput.waitFor({ state: 'hidden' });
  assert.equal(await searchTrigger.getAttribute('data-active'), 'true');
  await cell('single', 'title').waitFor({ state: 'hidden' });
  assert.equal(await (await openDatabaseSearch()).inputValue(), '검색 결과 없음');
  await clearSearch.click();
  await searchInput.waitFor({ state: 'hidden' });
  await cell('single', 'title').waitFor();
  assert.equal(await (await openDatabaseSearch()).inputValue(), '');
  await searchInput.fill('검색 결과 없음');
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden' });
  await cell('single', 'title').waitFor();
  assert.equal(await searchTrigger.getAttribute('data-active'), null);

  stage = 'title-only row preview keeps settings on the title line and body below discussion';
  const previewTheme = await current.locator('html').getAttribute('data-theme');
  await current.evaluate(() => localStorage.setItem('theme', 'dark'));
  await current.reload();
  await current.locator('.qdb-page[data-theme="dark"]').waitFor();
  await toolsBar.screenshot({ path: join(root, '.playwright-mcp', 'database-cells-compact-toolbar-dark.png') });
  await filterTrigger.click();
  await filterInput.waitFor();
  await filterPicker.screenshot({ path: join(root, '.playwright-mcp', 'database-cells-filter-picker-dark.png') });
  await filterInput.press('Escape');
  await sortTrigger.click();
  await sortSearch.waitFor();
  await sortPicker.screenshot({ path: join(root, '.playwright-mcp', 'database-cells-sort-picker-dark.png') });
  await sortSearch.press('Escape');
  await openDatabaseSearch();
  await toolsBar.screenshot({ path: join(root, '.playwright-mcp', 'database-cells-inline-search-dark.png') });
  await searchInput.press('Escape');
  await toolbarSettingsTrigger.click();
  await toolbarSettings.screenshot({ path: join(root, '.playwright-mcp', 'database-cells-view-settings-dark.png') });
  await current.keyboard.press('Escape');
  await current.locator('tr[data-row-id="single"] .qdb-open-row').click();
  const compactPeek = current.locator('.qdb-row-detail');
  const compactSettings = compactPeek.locator('.qdb-row-heading').getByRole('button', { name: t('dbx.row.propertyVisibility'), exact: true });
  await compactSettings.waitFor();
  await compactPeek.locator('.qdb-row-body-status[data-idle]').waitFor({ state: 'attached' });
  await compactPeek.locator('.qdb-row-body .quilt-editable').first().focus();
  await compactPeek.evaluate(async (panel) => {
    await Promise.allSettled(panel.getAnimations().map((animation) => animation.finished));
  });
  const compactLayout = await compactPeek.evaluate((panel) => {
    const heading = panel.querySelector('.qdb-row-heading')!.getBoundingClientRect();
    const settings = panel.querySelector('[data-row-visibility-action]')!.getBoundingClientRect();
    const discussion = panel.querySelector('[data-row-page-discussion]')!.getBoundingClientRect();
    const body = panel.querySelector('.quilt-editable')!.getBoundingClientRect();
    return {
      propertyHeight: panel.querySelector('.qdb-row-properties')!.getBoundingClientRect().height,
      settingsInHeading: settings.top >= heading.top && settings.bottom <= heading.bottom,
      bodyGap: body.top - heading.bottom,
      discussionBeforeBody: discussion.height > 0 && body.top >= discussion.bottom,
    };
  });
  assert.equal(compactLayout.propertyHeight, 0);
  assert.equal(compactLayout.settingsInHeading, true);
  assert.equal(compactLayout.discussionBeforeBody, true);
  assert.ok(compactLayout.bodyGap <= 80, `Title and body are ${compactLayout.bodyGap}px apart`);
  await screenshot('title-only-row-preview-dark');
  await compactSettings.click();
  await compactPeek.getByRole('dialog', { name: t('dbx.row.databasePropertyVisibility'), exact: true }).waitFor();
  await current.keyboard.press('Escape');
  await compactPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
  await compactPeek.waitFor({ state: 'hidden' });
  await current.evaluate((theme) => localStorage.setItem('theme', theme ?? 'light'), previewTheme);
  await current.reload();

  stage = 'linked database creates and opens items using its own saved preview mode';
  const previewSource = await create('미리보기 원본 표');
  const previewEndpoint = `/api/database/${previewSource.id}`;
  await mutate({ type: 'row.add', row: row('linked-peek-existing', '연결 보기의 기존 항목') }, previewSource.id);
  const previewHost = await request<Page>(owner, '/api/pages', 'POST', { title: '연결 보기를 담은 문서', type: 'doc', scope: 'personal' });
  const previewLinkId = crypto.randomUUID();
  const previewData = () => request<DbData>(owner, previewEndpoint);
  const previewDefaultView = (await previewData()).views[0];
  await request(owner, `${previewEndpoint}/linked`, 'POST', {
    id: previewLinkId, pageId: previewHost.id, view: { ...previewDefaultView, id: previewLinkId, name: '독립된 연결 보기' },
  });
  const previewHostUrl = `${origin}/${previewHost.id}`;
  await current.goto(previewHostUrl);
  const previewLink = current.locator(`#linked-${previewLinkId}`);
  const linkedSearch = previewLink.locator('.qdb-search input');
  assert.equal(await linkedSearch.isVisible(), false);
  await previewLink.locator('[data-database-tool="search"]').click();
  await linkedSearch.waitFor();
  await linkedSearch.fill('검색 결과 없음');
  const linkedExistingRow = previewLink.locator('tr[data-row-id="linked-peek-existing"]');
  await linkedExistingRow.waitFor({ state: 'hidden' });
  await linkedSearch.press('Escape');
  await linkedSearch.waitFor({ state: 'hidden' });
  await linkedExistingRow.waitFor();
  await previewLink.locator('[data-database-tool="filters"]').click();
  await filterPicker.locator('[data-picker-property="title"]').click();
  await quickFilter.getByRole('textbox', { name: t('dbx.filterValue') }).fill('일치하지 않는 제목');
  await previewLink.locator('tr[data-row-id="linked-peek-existing"]').waitFor({ state: 'hidden' });
  assert.deepEqual((await previewData()).views[0].filters, []);
  await quickFilter.getByRole('button', { name: t('dbx.removeFilter'), exact: true }).click();
  await previewLink.locator('[data-database-tool="sorts"]').click();
  await sortPicker.locator('[data-picker-property="title"]').click();
  await sortPicker.getByRole('combobox', { name: t('dbx.direction'), exact: true }).selectOption('desc');
  await sortPicker.getByRole('button', { name: t('dbx.header.clearSorts'), exact: true }).click();
  await sortPicker.waitFor({ state: 'hidden' });
  assert.deepEqual((await previewData()).views[0].sorts, previewDefaultView.sorts);
  const previewRow = (id: string) => previewLink.locator(`tr[data-row-id="${id}"]`);
  const linkedPeek = current.locator('.qdb-row-detail');
  const closeLinkedPeek = async () => {
    await linkedPeek.getByRole('button', { name: t('dbx.row.close'), exact: true }).click();
    await linkedPeek.waitFor({ state: 'hidden' });
  };
  await previewRow('linked-peek-existing').locator('.qdb-open-row').click();
  await current.locator('.qdb-row-overlay[data-mode="side"]').waitFor();
  await linkedPeek.getByRole('heading', { name: '연결 보기의 기존 항목', exact: true }).waitFor();
  assert.equal(current.url(), previewHostUrl);
  const linkedBody = linkedPeek.locator('.qdb-row-body .quilt-editable').first();
  await linkedBody.fill('연결된 미리보기에서 직접 저장한 본문');
  await closeLinkedPeek();
  const [{ pageId: previewItemPageId }] = (await previewData()).rows;
  assert.ok(previewItemPageId);
  assert.match((await request<{ content: string }>(owner, `/api/pages/${previewItemPageId}`)).content, /연결된 미리보기에서 직접 저장한 본문/);

  const previewSettings = current.locator('dialog.qdb-settings');
  const previewMode = previewSettings.getByRole('combobox', { name: t('dbx.openPagesIn'), exact: true });
  const setPreviewMode = async (mode: 'side' | 'center' | 'page') => {
    await previewLink.getByRole('button', { name: t('dbx.viewSettings'), exact: true }).click();
    await previewSettings.locator('[data-view-settings-section="layout"]').click();
    await previewMode.selectOption(mode);
    await previewSettings.getByRole('button', { name: t('dbx.save'), exact: true }).click();
    await previewSettings.waitFor({ state: 'hidden' });
  };
  await setPreviewMode('center');
  await current.reload();
  const [createdInCenter] = await Promise.all([
    current.waitForResponse((response) => response.url() === `${origin}${previewEndpoint}/mutate` &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.type === 'row.add'),
    previewLink.locator('.qdb-template-new-row').click(),
  ]);
  assert.ok(createdInCenter.ok(), await createdInCenter.text());
  const addedId = createdInCenter.request().postDataJSON().row.id as string;
  await current.locator('.qdb-row-overlay[data-mode="center"] [role="dialog"][aria-modal="true"]').waitFor();
  await linkedPeek.locator('.qdb-row-body .quilt-editable').first().waitFor();
  assert.equal(current.url(), previewHostUrl);
  assert.ok((await previewData()).rows.find(({ id }) => id === addedId)?.pageId);
  await closeLinkedPeek();

  await setPreviewMode('page');
  await previewRow('linked-peek-existing').locator('.qdb-open-row').click();
  await current.waitForURL(`${origin}/${previewItemPageId}`);
  await current.locator('.document-page').getByText('연결된 미리보기에서 직접 저장한 본문', { exact: true }).waitFor();
  await current.goto(previewHostUrl);
  const [createdFullPage] = await Promise.all([
    current.waitForResponse((response) => response.url() === `${origin}${previewEndpoint}/mutate` &&
      response.request().method() === 'POST' && response.request().postDataJSON()?.type === 'row.add'),
    previewLink.locator('.qdb-template-new-row').click(),
  ]);
  assert.ok(createdFullPage.ok(), await createdFullPage.text());
  const fullPageId = createdFullPage.request().postDataJSON().row.id as string;
  await current.waitForURL((url) => url.pathname !== `/${previewHost.id}`);
  const fullRow = (await previewData()).rows.find(({ id }) => id === fullPageId);
  assert.ok(fullRow?.pageId);
  assert.equal(current.url(), `${origin}/${fullRow.pageId}`);
  assert.equal((await previewData()).views[0].rowOpenMode, previewDefaultView.rowOpenMode);
  await current.goto(`${origin}/${narrowSchema.id}`);

  stage = 'page icon add, change, dismiss and remove';
  const addIcon = current.locator('.page-toolbar-btn').filter({ hasText: t('editor.icon.add') });
  await current.locator('.qdb-page-heading').hover();
  await addIcon.click();
  await current.locator('.emoji-picker-search').waitFor();
  assert.equal(await current.locator('.emoji-picker-remove').count(), 0);
  await openDatabaseSearch();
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
  let titleColumnName = (await narrowData()).schema.properties.find(({ type }) => type === 'title')!.name;
  const titleHeader = () => current.getByRole('button', {
    name: t('dbx.editProperty', { name: titleColumnName }), exact: true,
  }).first();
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
  titleColumnName = '새 이름';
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
  await mutate({ type: 'row.add', row: row('blank-title', '') }, narrowSchema.id);
  await current.locator('tr[data-row-id="blank-title"]').waitFor();
  const blankName = t('dbx.emptyPropertyGroup', { name: '새 이름' });
  const blankGroup = groupedTable.filter({ hasText: blankName });
  assert.equal(await blankGroup.locator('tr[data-row-id="blank-title"]').count(), 1);
  assert.equal(await groupedTable.count(), 2);
  await screenshot('title-grouped-table');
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

  stage = 'ordinary column menu drafts typed view commands and keeps source schema actions separate';
  const columnSource = await create('열 메뉴 검증');
  const columnEndpoint = `/api/database/${columnSource.id}`;
  const columnData = () => request<DbData>(owner, columnEndpoint);
  const points: DbProperty = { id: 'command-points', name: '검증 점수', type: 'number' };
  const progress: DbProperty = {
    id: 'command-progress', name: '검증 단계', type: 'select',
    options: [{ id: 'command-ready', name: '대기', color: 'gray' }, { id: 'command-done', name: '완료', color: 'green' }],
  };
  const extra: DbProperty = { id: 'command-note', name: '검증 메모', type: 'text' };
  for (const property of [points, progress, extra]) {
    await mutate({ type: 'property.add', property }, columnSource.id);
  }
  for (const sample of [
    row('command-low', '다섯 점 미만', { [points.id]: 4, [progress.id]: 'command-ready', [extra.id]: '보존할 값' }),
    row('command-high', '열두 점', { [points.id]: 12, [progress.id]: 'command-done' }),
    row('command-mid', '여덟 점', { [points.id]: 8, [progress.id]: 'command-ready' }),
  ]) await mutate({ type: 'row.add', row: sample }, columnSource.id);
  const columnView = (await columnData()).views[0];
  const originalColumnSorts = [{ propertyId: 'title', direction: 'asc' as const }, { propertyId: progress.id, direction: 'asc' as const }];
  await mutate({ type: 'view.update', id: columnView.id, patch: { sorts: originalColumnSorts } }, columnSource.id);
  const otherColumnView = { ...columnView, id: 'column-menu-other-view', name: '독립된 표' };
  await mutate({ type: 'view.add', view: otherColumnView }, columnSource.id);
  await current.goto(`${origin}/${columnSource.id}?view=${encodeURIComponent(columnView.id)}`);

  const commandHeader = (name: string, page = current) => page.getByRole('button', {
    name: t('dbx.editProperty', { name }), exact: true,
  }).first();
  const commandMenu = (page = current) => page.locator('.qdb-column-menu:popover-open');
  const openCommandMenu = async (name: string, page = current) => {
    await commandHeader(name, page).click();
    await commandMenu(page).waitFor();
  };
  const columnCommand = (key: string, page = current) => commandMenu(page).getByRole('button', { name: t(key), exact: true });
  const commitColumnCommand = async (type: DbMutation['type'], change: () => Promise<void>) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${columnEndpoint}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === type),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    await settled();
    return { data: await response.json() as DbData, action: response.request().postDataJSON() as DbMutation };
  };
  const commandRows = () => current.locator('.qdb-table tbody tr[data-row-id]').evaluateAll((rows) =>
    rows.map((entry) => entry.getAttribute('data-row-id')));
  const shareColumnDraft = () => commitColumnCommand('view.update', () => current.getByRole('button', {
    name: t('dbx.header.saveForEveryone'), exact: true,
  }).click());

  stage = 'anchored sort picker and draft priority';
  await sortTrigger.click();
  await sortPicker.getByRole('button', { name: t('dbx.header.clearSorts'), exact: true }).click();
  await sortPicker.waitFor({ state: 'hidden' });
  await sortTrigger.click();
  await sortSearch.fill(points.name);
  assert.equal(await sortPicker.getByRole('option').count(), 1);
  assert.equal(await sortPicker.getByRole('option').getAttribute('data-picker-property'), points.id);
  const sortAnchor = (await sortTrigger.boundingBox())!;
  const sortMenuBounds = (await sortPicker.boundingBox())!;
  assert.ok(Math.abs(sortMenuBounds.y - sortAnchor.y - sortAnchor.height - 6) < 2);
  await sortSearch.press('Enter');
  const sortDirection = sortPicker.getByRole('combobox', { name: t('dbx.direction'), exact: true }).first();
  assert.equal(await sortDirection.inputValue(), 'asc');
  assert.deepEqual(await commandRows(), ['command-low', 'command-mid', 'command-high']);
  await sortDirection.selectOption('desc');
  assert.deepEqual(await commandRows(), ['command-high', 'command-mid', 'command-low']);
  await sortPicker.getByRole('button', { name: t('dbx.addSort'), exact: true }).click();
  await sortPicker.locator(`[data-picker-property="${progress.id}"]`).click();
  const rules = sortPicker.locator('[data-sort-property]');
  const order = () => rules.evaluateAll((entries) => entries.map((entry) => entry.getAttribute('data-sort-property')));
  const progressHandle = sortPicker.getByRole('button', { name: t('dbx.header.reorderSort', { name: progress.name }), exact: true });
  await progressHandle.press('ArrowUp');
  assert.deepEqual(await order(), [progress.id, points.id]);
  await progressHandle.dragTo(rules.last());
  assert.deepEqual(await order(), [points.id, progress.id]);
  await current.keyboard.press('Escape');
  await sortPicker.waitFor({ state: 'hidden' });
  assert.equal(await sortTrigger.getAttribute('data-active'), 'true');
  assert.deepEqual((await columnData()).views.find(({ id }) => id === columnView.id)?.sorts, originalColumnSorts);
  const sharedSort = await shareColumnDraft();
  assert.deepEqual(sharedSort.data.views.find(({ id }) => id === columnView.id)?.sorts,
    [{ propertyId: points.id, direction: 'desc' }, { propertyId: progress.id, direction: 'asc' }]);
  await current.reload();
  await sortTrigger.click();
  await rules.first().waitFor();
  assert.deepEqual(await order(), [points.id, progress.id]);
  await sortPicker.locator(`[data-sort-property="${progress.id}"]`).getByRole('button', { name: t('dbx.removeSort'), exact: true }).click();
  assert.deepEqual(await order(), [points.id]);
  await current.keyboard.press('Escape');
  await sortPicker.waitFor({ state: 'hidden' });
  await mutate({ type: 'view.update', id: columnView.id, patch: { sorts: originalColumnSorts } }, columnSource.id);
  await current.reload();
  console.log('Verified: anchored sort selection, immediate ordering, keyboard and drag priority, shared persistence, and linked isolation');

  stage = 'ordinary column menu sort and filter';
  await openCommandMenu(points.name);
  assert.equal(await current.locator('dialog.qdb-property-dialog[open]').count(), 0);
  assert.equal(await columnCommand('dbx.header.editColumn').isEnabled(), true);
  await screenshot('ordinary-column-menu');
  await columnCommand('dbx.sorts').hover();
  await commandMenu().getByRole('group', { name: t('dbx.sorts'), exact: true }).waitFor();
  await columnCommand('dbx.descending').click();
  await commandMenu().waitFor({ state: 'hidden' });
  assert.deepEqual(await commandRows(), ['command-high', 'command-mid', 'command-low']);
  assert.deepEqual((await columnData()).views.find(({ id }) => id === columnView.id)?.sorts, originalColumnSorts);
  const savedColumnSort = await shareColumnDraft();
  assert.deepEqual(savedColumnSort.data.views.find(({ id }) => id === columnView.id)?.sorts,
    [{ propertyId: points.id, direction: 'desc' }]);

  await openCommandMenu(points.name);
  await columnCommand('dbx.filters').click();
  const numberQuickFilter = current.locator('.qdb-quick-filter-popover:popover-open');
  await numberQuickFilter.waitFor();
  await numberQuickFilter.getByLabel(t('dbx.condition'), { exact: true }).selectOption('gte');
  const pointOperand = numberQuickFilter.getByRole('spinbutton', { name: t('dbx.filterValue'), exact: true });
  await pointOperand.fill('8');
  await current.locator('.qdb-table tr[data-row-id="command-low"]').waitFor({ state: 'hidden' });
  assert.deepEqual(await commandRows(), ['command-high', 'command-mid']);
  assert.deepEqual((await columnData()).views.find(({ id }) => id === columnView.id)?.filters, []);
  assert.equal(await current.locator('dialog.qdb-settings[open]').count(), 0);
  await screenshot('ordinary-column-number-filter');
  await current.keyboard.press('Escape');
  await numberQuickFilter.waitFor({ state: 'hidden' });
  const savedColumnFilter = await shareColumnDraft();
  const savedPointsFilter = savedColumnFilter.data.views.find(({ id }) => id === columnView.id)?.filters[0];
  assert.ok(savedPointsFilter && !('filters' in savedPointsFilter));
  assert.equal(savedPointsFilter.propertyId, points.id);
  assert.equal(savedPointsFilter.operator, 'gte');
  assert.equal(Number(savedPointsFilter.value), 8);

  await openCommandMenu(points.name);
  const wrappedColumn = await commitColumnCommand('view.update', () => columnCommand('dbx.header.wrap').click());
  assert.deepEqual(wrappedColumn.data.views.find(({ id }) => id === columnView.id)?.wrappedProperties, [points.id]);
  await openCommandMenu(points.name);
  const frozenColumn = await commitColumnCommand('view.update', () => columnCommand('dbx.header.freeze').click());
  assert.equal(frozenColumn.data.views.find(({ id }) => id === columnView.id)?.frozenThrough, points.id);
  assert.equal(await commandHeader(points.name).evaluate((button) => button.closest('th')?.classList.contains('qdb-frozen-column')), true);
  await openCommandMenu(points.name);
  await columnCommand('dbx.calculate').hover();
  await columnCommand('dbx.header.calculate.number').hover();
  const calculatedColumn = await commitColumnCommand('view.update', () => columnCommand('dbx.property.aggregate.sum').click());
  assert.equal(calculatedColumn.data.views.find(({ id }) => id === columnView.id)?.aggregations?.[points.id], 'sum');
  await openCommandMenu(progress.name);
  const groupedColumn = await commitColumnCommand('view.update', () => columnCommand('dbx.header.group').click());
  assert.equal(groupedColumn.data.views.find(({ id }) => id === columnView.id)?.groupBy, progress.id);
  assert.equal(await current.locator('.qdb-table-group tr[data-row-id]').count(), 2);
  await commitColumnCommand('view.update', () => current.getByRole('button', { name: t('dbx.header.ungroup'), exact: true }).click());

  await openCommandMenu(extra.name);
  const hiddenColumn = await commitColumnCommand('view.update', () => columnCommand('dbx.header.hideColumn').click());
  assert.ok(hiddenColumn.data.views.find(({ id }) => id === columnView.id)?.hiddenProperties.includes(extra.id));
  assert.deepEqual(hiddenColumn.data.views.find(({ id }) => id === otherColumnView.id)?.hiddenProperties, []);
  assert.ok(hiddenColumn.data.schema.properties.some(({ id }) => id === extra.id));
  assert.equal(hiddenColumn.data.rows.find(({ id }) => id === 'command-low')?.cells[extra.id], '보존할 값');
  await commandHeader(extra.name).waitFor({ state: 'hidden' });

  await openCommandMenu(points.name);
  await columnCommand('dbx.header.insertRight').click();
  const commandPicker = current.locator('.qdb-property-type-picker:popover-open');
  await commandPicker.getByRole('textbox', { name: t('dbx.property.name'), exact: true }).fill('삽입한 메모');
  const insertedColumn = await commitColumnCommand('property.add', () => commandPicker.getByRole('button', {
    name: t('dbx.property.type.text'), exact: true,
  }).click());
  assert.ok(insertedColumn.action.type === 'property.add');
  assert.equal(insertedColumn.action.property.name, '삽입한 메모');
  assert.deepEqual(insertedColumn.action.placement, { viewId: columnView.id, anchorId: points.id, side: 'right' });
  const insertedOrder = insertedColumn.data.views.find(({ id }) => id === columnView.id)!.propertyOrder;
  assert.equal(insertedOrder[insertedOrder.indexOf(points.id) + 1], insertedColumn.action.property.id);
  await openCommandMenu(points.name);
  const duplicateColumn = await commitColumnCommand('property.duplicate', () => columnCommand('dbx.property.duplicate').click());
  assert.ok(duplicateColumn.action.type === 'property.duplicate');
  assert.equal(duplicateColumn.action.id, points.id);
  assert.equal(duplicateColumn.action.viewId, columnView.id);
  const duplicateColumnId = duplicateColumn.action.newId;
  const copyName = `${points.name} (1)`;
  assert.deepEqual(duplicateColumn.data.schema.properties.find(({ id }) => id === duplicateColumnId), {
    ...points, id: duplicateColumnId, name: copyName,
  });
  assert.ok(duplicateColumn.data.rows.every(({ cells }) => !(duplicateColumnId in cells)));
  await openCommandMenu(copyName);
  await columnCommand('dbx.property.delete').click();
  const confirmColumnDelete = current.getByRole('dialog', { name: t('dbx.property.delete'), exact: true });
  await confirmColumnDelete.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await confirmColumnDelete.waitFor({ state: 'hidden' });
  assert.ok((await columnData()).schema.properties.some(({ id }) => id === duplicateColumnId));
  await openCommandMenu(copyName);
  await columnCommand('dbx.property.delete').click();
  const removedColumn = await commitColumnCommand('property.delete', () => confirmColumnDelete.getByRole('button', {
    name: t('dbx.property.deleteConfirm'), exact: true,
  }).click());
  assert.deepEqual(removedColumn.action, { type: 'property.delete', id: duplicateColumnId });
  const archivedColumn = await request<{ properties: Array<{ id: string }> }>(owner, `${columnEndpoint}/deleted-properties`);
  assert.deepEqual(archivedColumn.properties.map(({ id }) => id), [duplicateColumnId]);
  await current.reload();
  await commandHeader(points.name).waitFor();
  assert.equal(await commandHeader(copyName).count(), 0);
  assert.equal(await commandHeader(extra.name).count(), 0);
  assert.deepEqual(await commandRows(), ['command-high', 'command-mid']);

  stage = 'linked column menus separate view access from source schema access';
  const columnDoc = await request<Page>(owner, '/api/pages', 'POST', { title: '열 메뉴 연결 검증', type: 'doc', scope: 'personal' });
  const linkedColumnId = crypto.randomUUID();
  await request(owner, `${columnEndpoint}/linked`, 'POST', {
    id: linkedColumnId, pageId: columnDoc.id, view: { ...otherColumnView, id: linkedColumnId },
  });
  for (const [pageId, permission] of [[columnSource.id, 'view'], [columnDoc.id, 'edit']] as const) {
    await request(owner, `/api/pages/${pageId}/sharing/people`, 'POST', { email: 'viewer@example.test', permission });
  }
  const columnViewerPage = await viewer.newPage();
  columnViewerPage.setDefaultTimeout(15000);
  columnViewerPage.on('pageerror', (error) => errors.push(error.message));
  await columnViewerPage.goto(`${origin}/${columnDoc.id}`);
  await columnViewerPage.locator('.quilt-linked-database .qdb-table').waitFor();
  await openCommandMenu(progress.name, columnViewerPage);
  for (const schemaAction of ['dbx.header.editColumn', 'dbx.header.insertLeft', 'dbx.header.insertRight', 'dbx.property.duplicate', 'dbx.property.delete']) {
    assert.equal(await columnCommand(schemaAction, columnViewerPage).count(), 0);
  }
  const linkedColumnPath = `/api/database/linked/${linkedColumnId}`;
  const [savedLinkedColumn] = await Promise.all([
    columnViewerPage.waitForResponse((entry) => entry.url() === `${origin}${linkedColumnPath}` && entry.request().method() === 'PATCH'),
    columnCommand('dbx.header.hideColumn', columnViewerPage).click(),
  ]);
  assert.equal(savedLinkedColumn.ok(), true, await savedLinkedColumn.text());
  await commandHeader(progress.name, columnViewerPage).waitFor({ state: 'hidden' });
  assert.deepEqual((await request<{ data: DbData }>(viewer, linkedColumnPath)).data.views[0].hiddenProperties, [progress.id]);
  assert.ok((await columnData()).views.every(({ hiddenProperties }) => !hiddenProperties.includes(progress.id)));
  assert.ok((await columnData()).schema.properties.some(({ id }) => id === progress.id));
  await columnViewerPage.goto(`${origin}/${columnSource.id}`);
  await columnViewerPage.locator('.qdb-table').waitFor();
  assert.equal(await columnViewerPage.getByRole('button', { name: t('dbx.editProperty', { name: progress.name }), exact: true })
    .and(columnViewerPage.locator('button:enabled')).count(), 0);
  await columnViewerPage.close();

  await current.goto(`${origin}/${columnDoc.id}`);
  await current.locator('.quilt-linked-database .qdb-table').waitFor();
  await openCommandMenu(points.name);
  const [linkedDuplicateResponse] = await Promise.all([
    current.waitForResponse((entry) => entry.url() === `${origin}${linkedColumnPath}/properties` && entry.request().method() === 'POST'),
    columnCommand('dbx.property.duplicate').click(),
  ]);
  assert.equal(linkedDuplicateResponse.ok(), true, await linkedDuplicateResponse.text());
  const { propertyId: linkedDuplicateId } = await linkedDuplicateResponse.json() as { propertyId: string };
  const linkedOrder = (await request<{ data: DbData }>(owner, linkedColumnPath)).data.views[0].propertyOrder;
  assert.equal(linkedOrder[linkedOrder.indexOf(points.id) + 1], linkedDuplicateId);
  const afterLinkedDuplicate = await columnData();
  assert.ok(afterLinkedDuplicate.schema.properties.some(({ id }) => id === linkedDuplicateId));
  const mainOrder = afterLinkedDuplicate.views.find(({ id }) => id === columnView.id)!.propertyOrder;
  assert.notEqual(mainOrder[mainOrder.indexOf(points.id) + 1], linkedDuplicateId);
  assert.ok(afterLinkedDuplicate.rows.every(({ cells }) => !(linkedDuplicateId in cells)));

  await current.locator('.quilt-linked-database').getByRole('button', { name: t('dbx.addProperty'), exact: true }).click();
  await commandPicker.getByRole('textbox', { name: t('dbx.property.name'), exact: true }).fill('연결 보기의 확인란');
  const [linkedCreateResponse] = await Promise.all([
    current.waitForResponse((entry) => entry.url() === `${origin}${linkedColumnPath}/properties` && entry.request().method() === 'POST'),
    commandPicker.locator('[data-property-type="checkbox"]').click(),
  ]);
  assert.equal(linkedCreateResponse.ok(), true, await linkedCreateResponse.text());
  const { propertyId: linkedCreatedId } = await linkedCreateResponse.json() as { propertyId: string };
  assert.deepEqual((await columnData()).schema.properties.find(({ id }) => id === linkedCreatedId),
    { id: linkedCreatedId, name: '연결 보기의 확인란', type: 'checkbox' });
  await commandPicker.waitFor({ state: 'hidden' });
  await commandHeader('연결 보기의 확인란').waitFor();
  console.log('Verified: ordinary header menus handle view-only drafts and commands, schema duplication and deletion, and linked destination permissions independently');

  stage = 'selecting table rows by range, filter and grouped occurrence';
  const bulkSource = await create('선택한 항목 일괄 작업 검증');
  const bulkEndpoint = `/api/database/${bulkSource.id}`;
  const readBulkSource = () => request<DbData>(owner, bulkEndpoint);
  const bulkGroupProperty: DbProperty = { id: 'bulk-groups', name: '일괄 분류', type: 'multi_select', options: [
    { id: 'bulk-group-a', name: '분류 A', color: 'blue' }, { id: 'bulk-group-b', name: '분류 B', color: 'orange' },
  ] };
  const bulkStatus: DbProperty = { id: 'bulk-status', name: '일괄 상태', type: 'status', options: [
    { id: 'bulk-waiting', name: '일괄 대기', color: 'gray', statusCategory: 'todo' },
    { id: 'bulk-progress', name: '일괄 진행 중', color: 'blue', statusCategory: 'inProgress' },
    { id: 'bulk-complete', name: '일괄 완료', color: 'green', statusCategory: 'complete' },
  ] };
  const bulkLabels: DbProperty = { id: 'bulk-labels', name: '일괄 태그', type: 'multi_select', options: [
    { id: 'bulk-keep-tag', name: '원래 태그', color: 'green' }, { id: 'bulk-add-tag', name: '추가할 태그', color: 'purple' },
  ] };
  const bulkNote: DbProperty = { id: 'bulk-note', name: '일괄 메모', type: 'text' };
  const bulkVisibleProperty: DbProperty = { id: 'bulk-visible', name: '검증 보기 표시', type: 'checkbox' };
  for (const property of [bulkGroupProperty, bulkStatus, bulkLabels, bulkNote, bulkVisibleProperty]) {
    await mutate({ type: 'property.add', property }, bulkSource.id);
  }
  const bulkRows = [
    row('bulk-both', '두 그룹의 항목', { [bulkGroupProperty.id]: ['bulk-group-a', 'bulk-group-b'],
      [bulkStatus.id]: 'bulk-waiting', [bulkLabels.id]: ['bulk-keep-tag'], [bulkNote.id]: '첫 메모', [bulkVisibleProperty.id]: true }),
    row('bulk-a', '분류 A만 있는 항목', { [bulkGroupProperty.id]: ['bulk-group-a'],
      [bulkStatus.id]: 'bulk-progress', [bulkLabels.id]: ['bulk-add-tag'], [bulkNote.id]: '둘째 메모', [bulkVisibleProperty.id]: true }),
    row('bulk-b', '분류 B만 있는 항목', { [bulkGroupProperty.id]: ['bulk-group-b'],
      [bulkStatus.id]: 'bulk-waiting', [bulkNote.id]: '셋째 메모', [bulkVisibleProperty.id]: true }),
    row('bulk-hidden', '필터 밖에 있는 항목', { [bulkGroupProperty.id]: ['bulk-group-a'],
      [bulkStatus.id]: 'bulk-waiting', [bulkLabels.id]: ['bulk-keep-tag'], [bulkNote.id]: '수정하지 않을 메모', [bulkVisibleProperty.id]: false }),
  ];
  for (const fixture of bulkRows) await mutate({ type: 'row.add', row: fixture }, bulkSource.id);
  const initialBulkView = (await readBulkSource()).views[0];
  const bulkFilters = [{ id: 'bulk-filter', propertyId: bulkVisibleProperty.id, operator: 'is_checked' as const }];
  await mutate({ type: 'view.update', id: initialBulkView.id, patch: { filters: bulkFilters } }, bulkSource.id);
  const bulkGroupView = {
    ...initialBulkView, id: 'bulk-grouped-view', name: '분류별 일괄 작업', filters: bulkFilters,
    groupBy: bulkGroupProperty.id, groupSettings: { propertyId: bulkGroupProperty.id, mode: 'exact' as const, sort: 'asc' as const, hideEmpty: true },
  };
  await mutate({ type: 'view.add', view: bulkGroupView }, bulkSource.id);
  const bulkVisibleIds = bulkRows.slice(0, 3).map(({ id }) => id);
  const bulkUrl = (viewId = initialBulkView.id) => `${origin}/${bulkSource.id}?view=${encodeURIComponent(viewId)}`;
  const selectionToolbar = (tablePage = current) => tablePage.locator('[data-table-bulk-selection]');
  const bulkCount = (tablePage = current) => selectionToolbar(tablePage).locator('[data-bulk-selection-count]');
  const bulkTrashDialog = current.getByRole('dialog', { name: t('dbx.bulk.deleteTitle'), exact: true });
  const bulkRowCheck = (id: string, tablePage = current) => tablePage.locator(`button[data-select-table-row="${id}"]`);
  const bulkSelectAll = (tablePage = current) => tablePage.locator('button[data-select-table-scope="all"]');
  const assertBulkCount = async (count: number, tablePage = current) => {
    if (!count) {
      await selectionToolbar(tablePage).waitFor({ state: 'hidden' });
      return;
    }
    await bulkCount(tablePage).waitFor();
    assert.equal(await bulkCount(tablePage).getAttribute('data-bulk-selection-count'), String(count));
  };

  await current.goto(bulkUrl());
  await current.locator('.qdb-table tr[data-row-id="bulk-both"]').waitFor();
  await assertBulkCount(0);
  assert.equal(await bulkRowCheck('bulk-hidden').count(), 0);
  const initialBulkCell = current.locator('.qdb-table tr[data-row-id="bulk-both"] td[data-property-id="title"]');
  await initialBulkCell.press('Shift+Space');
  await assertBulkCount(1);
  await initialBulkCell.press('Control+/');
  const keyboardBulkEditor = selectionToolbar().getByRole('group', { name: t('dbx.property.edit'), exact: true });
  await keyboardBulkEditor.waitFor();
  await keyboardBulkEditor.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await initialBulkCell.press('Delete');
  await bulkTrashDialog.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await bulkTrashDialog.waitFor({ state: 'hidden' });
  await initialBulkCell.press('Escape');
  await assertBulkCount(0);
  await initialBulkCell.press('Shift+Space');
  await assertBulkCount(1);
  assert.equal(await bulkTrashDialog.count(), 0);
  assert.equal(await keyboardBulkEditor.count(), 0);
  await initialBulkCell.press('Escape');
  await assertBulkCount(0);
  await bulkRowCheck('bulk-both').click();
  await assertBulkCount(1);
  await bulkRowCheck('bulk-b').click({ modifiers: ['Shift'] });
  await assertBulkCount(3);
  for (const id of bulkVisibleIds) assert.equal(await bulkRowCheck(id).getAttribute('aria-checked'), 'true');
  assert.equal(await bulkSelectAll().getAttribute('aria-checked'), 'true');
  await bulkSelectAll().click();
  await assertBulkCount(0);

  await current.getByRole('tab', { name: bulkGroupView.name, exact: true }).click();
  const bulkGroup = (label: string) => current.locator(`tbody.qdb-table-group[aria-label="${label}"]`);
  const groupA = bulkGroup('분류 A');
  const groupB = bulkGroup('분류 B');
  const groupSelection = (group: ReturnType<typeof bulkGroup>) => group.locator('button[data-select-table-scope]');
  await groupA.waitFor();
  await groupB.waitFor();
  assert.equal(await bulkRowCheck('bulk-both').count(), 2);
  await bulkRowCheck('bulk-both').first().click();
  await assertBulkCount(1);
  assert.deepEqual(await bulkRowCheck('bulk-both').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-checked'))), ['true', 'true']);
  await groupSelection(groupA).click();
  await assertBulkCount(2);
  assert.equal(await bulkRowCheck('bulk-b').getAttribute('aria-checked'), 'false');
  await groupSelection(groupB).click();
  await assertBulkCount(3);

  stage = 'bulk property changes update each selected row once';
  const openBulkEditor = async (property: DbProperty, count: number, tablePage = current) => {
    await selectionToolbar(tablePage).locator(`button[data-bulk-property-id="${property.id}"]`).click();
    const panel = selectionToolbar(tablePage).getByRole('region', {
      name: t('dbx.bulk.edit', { name: property.name, count: String(count) }), exact: true,
    });
    await panel.waitFor();
    return panel;
  };
  const commitBulkOperation = async (type: DbMutation['type'], change: () => Promise<void>, tablePage = current) => {
    const [response] = await Promise.all([
      tablePage.waitForResponse((entry) => entry.url() === `${origin}${bulkEndpoint}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === type),
      change(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    return { data: await response.json() as DbData, action: response.request().postDataJSON() as DbMutation };
  };
  const saveBulkEditor = (panel: ReturnType<BrowserPage['locator']>, tablePage = current) =>
    commitBulkOperation('row.bulkUpdate', () => panel.getByRole('button', { name: t('dbx.save'), exact: true }).click(), tablePage);
  const assertBulkUpdate = (action: DbMutation, ids: string[], cells: DbRow['cells'], mode: 'replace' | 'add' | 'remove') => {
    assert.ok(action.type === 'row.bulkUpdate');
    assert.deepEqual(action.ids.toSorted(), ids.toSorted());
    assert.deepEqual(action.cells, cells);
    assert.equal(action.mode, mode);
  };
  const chooseBulkOption = async (property: DbProperty, option: string) => {
    const list = current.getByRole('listbox', { name: property.name, exact: true });
    await list.getByRole('option', { name: option, exact: true }).click();
    if (await list.isVisible()) await current.keyboard.press('Escape');
    await list.waitFor({ state: 'hidden' });
  };
  const writeBulkNote = async (text: string, count: number, tablePage = current) => {
    const panel = await openBulkEditor(bulkNote, count, tablePage);
    const input = panel.getByRole('textbox', { name: bulkNote.name, exact: true });
    await input.fill(text);
    await input.press('Enter');
    return saveBulkEditor(panel, tablePage);
  };

  await screenshot('selected-table-rows');
  const bulkStatusPanel = await openBulkEditor(bulkStatus, 3);
  await bulkStatusPanel.getByText(t('dbx.bulk.mixed'), { exact: true }).waitFor();
  await current.getByRole('listbox', { name: bulkStatus.name, exact: true }).waitFor();
  await screenshot('selected-table-rows-status');
  await chooseBulkOption(bulkStatus, '일괄 완료');
  const changedBulkStatus = await saveBulkEditor(bulkStatusPanel);
  assertBulkUpdate(changedBulkStatus.action, bulkVisibleIds, { [bulkStatus.id]: 'bulk-complete' }, 'replace');
  assert.equal(changedBulkStatus.data.rows.find(({ id }) => id === 'bulk-hidden')?.cells[bulkStatus.id], 'bulk-waiting');
  assert.ok(changedBulkStatus.data.rows.filter(({ id }) => bulkVisibleIds.includes(id)).every(({ cells }) => cells[bulkStatus.id] === 'bulk-complete'));
  await current.locator('tr[data-row-id="bulk-both"] td[data-property-id="bulk-status"]').getByText('일괄 완료', { exact: true }).first().waitFor();
  assert.equal(await current.locator('tr[data-row-id="bulk-both"] td[data-property-id="bulk-status"]').getByText('일괄 완료', { exact: true }).count(), 2);
  await assertBulkCount(3);
  const editedBulkNote = '선택 항목에 같은 메모';
  assertBulkUpdate((await writeBulkNote(editedBulkNote, 3)).action, bulkVisibleIds, { [bulkNote.id]: editedBulkNote }, 'replace');
  await assertBulkCount(3);

  const addBulkLabels = await openBulkEditor(bulkLabels, 3);
  assert.equal(await addBulkLabels.getByRole('button', { name: t('dbx.bulk.add'), exact: true }).getAttribute('aria-pressed'), 'true');
  await chooseBulkOption(bulkLabels, '추가할 태그');
  const bulkLabelsAdded = await saveBulkEditor(addBulkLabels);
  assertBulkUpdate(bulkLabelsAdded.action, bulkVisibleIds, { [bulkLabels.id]: ['bulk-add-tag'] }, 'add');
  assert.deepEqual(bulkLabelsAdded.data.rows.find(({ id }) => id === 'bulk-both')?.cells[bulkLabels.id], ['bulk-keep-tag', 'bulk-add-tag']);
  assert.deepEqual(bulkLabelsAdded.data.rows.find(({ id }) => id === 'bulk-a')?.cells[bulkLabels.id], ['bulk-add-tag']);
  assert.deepEqual(bulkLabelsAdded.data.rows.find(({ id }) => id === 'bulk-b')?.cells[bulkLabels.id], ['bulk-add-tag']);

  const removeBulkLabels = await openBulkEditor(bulkLabels, 3);
  await removeBulkLabels.getByRole('button', { name: t('dbx.bulk.remove'), exact: true }).click();
  await chooseBulkOption(bulkLabels, '추가할 태그');
  const bulkLabelsRemoved = await saveBulkEditor(removeBulkLabels);
  assertBulkUpdate(bulkLabelsRemoved.action, bulkVisibleIds, { [bulkLabels.id]: ['bulk-add-tag'] }, 'remove');
  assert.deepEqual(bulkLabelsRemoved.data.rows.find(({ id }) => id === 'bulk-both')?.cells[bulkLabels.id], ['bulk-keep-tag']);
  assert.ok(bulkLabelsRemoved.data.rows.filter(({ id }) => ['bulk-a', 'bulk-b'].includes(id))
    .every(({ cells }) => (cells[bulkLabels.id] as string[] | undefined)?.includes('bulk-add-tag') !== true));
  assert.deepEqual(bulkLabelsRemoved.data.rows.find(({ id }) => id === 'bulk-hidden')?.cells, bulkRows[3].cells);
  await assertBulkCount(3);

  stage = 'bulk trash confirmation and real row restoration';
  const bulkPageIds = new Map<string, string>();
  for (const id of bulkVisibleIds.slice(0, 2)) {
    const { pageId } = await request<{ pageId: string }>(owner, `${bulkEndpoint}/row/${id}/page`);
    bulkPageIds.set(id, pageId);
  }
  assert.equal((await readBulkSource()).rows.find(({ id }) => id === 'bulk-b')?.pageId, undefined);
  const openBulkTrash = () => selectionToolbar().getByRole('button', { name: t('dbx.deleteRow'), exact: true }).click();
  await openBulkTrash();
  await bulkTrashDialog.getByRole('button', { name: t('dbx.cancel'), exact: true }).click();
  await bulkTrashDialog.waitFor({ state: 'hidden' });
  await assertBulkCount(3);
  assert.equal((await readBulkSource()).rows.length, 4);
  await openBulkTrash();
  await bulkTrashDialog.waitFor();
  const trashDialogOffset = await bulkTrashDialog.evaluate((dialog) => {
    const bounds = dialog.getBoundingClientRect();
    return Math.max(Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2),
      Math.abs(bounds.top + bounds.height / 2 - innerHeight / 2));
  });
  assert.ok(trashDialogOffset <= 2, `Bulk Trash confirmation must be centered, offset ${trashDialogOffset}px`);
  await screenshot('selected-table-rows-trash');
  const trashedBulkRows = await commitBulkOperation('row.bulkDelete', () => bulkTrashDialog.getByRole('button', {
    name: t('dbx.deleteRow'), exact: true,
  }).click());
  assert.ok(trashedBulkRows.action.type === 'row.bulkDelete');
  assert.deepEqual(trashedBulkRows.action.ids.toSorted(), bulkVisibleIds.toSorted());
  assert.deepEqual(trashedBulkRows.data.rows.map(({ id }) => id), ['bulk-hidden']);
  await assertBulkCount(0);
  const openTrashPopup = async () => {
    await current.locator('.sidebar').getByRole('link', { name: t('sidebar.trash'), exact: true }).click();
    const popup = current.locator('dialog[data-trash-popup][open]');
    await popup.waitFor();
    return popup;
  };
  const trashEntry = (popup: ReturnType<typeof current.locator>, title: string) => popup.locator('.trash-item').filter({
    has: current.locator('.trash-entry-title').and(current.getByText(title, { exact: true })),
  });
  for (const original of bulkRows.slice(0, 3)) {
    const trash = await openTrashPopup();
    const entry = trashEntry(trash, String(original.cells.title));
    const [restored] = await Promise.all([
      current.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/trash\/[^/]+\/restore$/.test(response.url())),
      entry.getByRole('button', { name: t('trash.restore'), exact: true }).click(),
    ]);
    assert.equal(restored.ok(), true, await restored.text());
    const restoredPage = (await restored.json() as { page: Page }).page;
    const originalPageId = bulkPageIds.get(original.id);
    if (originalPageId) assert.equal(restoredPage.id, originalPageId);
    assert.ok(restoredPage.id);
    bulkPageIds.set(original.id, restoredPage.id);
    await current.waitForURL(`${origin}/${restoredPage.id}`);
    await trash.waitFor({ state: 'hidden' });
  }
  const restoredBulk = await readBulkSource();
  for (const id of bulkVisibleIds) {
    const fresh = restoredBulk.rows.find((row) => row.id === id);
    assert.equal(fresh?.pageId, bulkPageIds.get(id));
    assert.equal(fresh?.cells[bulkStatus.id], 'bulk-complete');
    assert.equal(fresh?.cells[bulkNote.id], editedBulkNote);
  }

  stage = 'bulk duplication uses stable distinct row ids';
  await current.goto(bulkUrl());
  await bulkRowCheck('bulk-a').click();
  await bulkRowCheck('bulk-b').click();
  await assertBulkCount(2);
  await selectionToolbar().getByRole('button', { name: t('dbx.bulk.more'), exact: true }).click();
  const duplicatedBulk = await commitBulkOperation('row.bulkDuplicate', () => selectionToolbar().getByRole('button', {
    name: t('dbx.duplicate'), exact: true,
  }).click());
  assert.ok(duplicatedBulk.action.type === 'row.bulkDuplicate');
  assert.deepEqual(duplicatedBulk.action.rows.map(({ id }) => id).toSorted(), ['bulk-a', 'bulk-b']);
  const bulkCopyIds = duplicatedBulk.action.rows.map(({ newId }) => newId);
  assert.equal(new Set(bulkCopyIds).size, 2);
  for (const { id, newId } of duplicatedBulk.action.rows) {
    const original = duplicatedBulk.data.rows.find((row) => row.id === id);
    const copy = duplicatedBulk.data.rows.find((row) => row.id === newId);
    assert.ok(original && copy && newId !== id);
    assert.deepEqual(copy.cells, original.cells);
  }
  await assertBulkCount(0);
  await mutate({ type: 'row.bulkDelete', ids: bulkCopyIds }, bulkSource.id);

  stage = 'linked table bulk edits enforce source permission and current view scope';
  const bulkLinkDoc = await request<Page>(owner, '/api/pages', 'POST', { title: '연결된 표 일괄 편집 검증', type: 'doc', scope: 'personal' });
  const bulkLinkId = crypto.randomUUID();
  await request(owner, `${bulkEndpoint}/linked`, 'POST', {
    id: bulkLinkId, pageId: bulkLinkDoc.id,
    view: { ...initialBulkView, id: bulkLinkId, filters: [...bulkFilters, { id: 'bulk-link-name', propertyId: 'title', operator: 'contains', value: '분류' }] },
  });
  await request(owner, `/api/pages/${bulkLinkDoc.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'edit' });
  const grantBulkSource = (permission: 'view' | 'edit') => request(owner, `/api/pages/${bulkSource.id}/sharing/people`, 'POST', {
    email: 'viewer@example.test', permission,
  });
  await grantBulkSource('view');
  const bulkViewer = await viewer.newPage();
  bulkViewer.setDefaultTimeout(15000);
  bulkViewer.on('pageerror', (error) => errors.push(error.message));
  await bulkViewer.goto(`${origin}/${bulkLinkDoc.id}`);
  await bulkViewer.locator('.quilt-linked-database .qdb-table tr[data-row-id="bulk-a"]').waitFor();
  assert.equal(await bulkViewer.locator('[data-select-table-row], [data-select-table-scope]').count(), 0);
  await assertBulkCount(0, bulkViewer);
  await grantBulkSource('edit');
  await bulkViewer.reload();
  await bulkRowCheck('bulk-a', bulkViewer).click();
  await bulkSelectAll(bulkViewer).click();
  await assertBulkCount(2, bulkViewer);
  const linkedBulkNote = '연결된 보기 안의 항목만 수정';
  const savedLinkedBulk = await writeBulkNote(linkedBulkNote, 2, bulkViewer);
  assertBulkUpdate(savedLinkedBulk.action, ['bulk-a', 'bulk-b'], { [bulkNote.id]: linkedBulkNote }, 'replace');
  assert.equal(savedLinkedBulk.data.rows.find(({ id }) => id === 'bulk-both')?.cells[bulkNote.id], editedBulkNote);
  assert.equal(savedLinkedBulk.data.rows.find(({ id }) => id === 'bulk-hidden')?.cells[bulkNote.id], bulkRows[3].cells[bulkNote.id]);
  await assertBulkCount(2, bulkViewer);
  await bulkViewer.close();

  stage = 'select all includes eligible rows beyond the first table batch';
  const bulkBeforeLargeTable = await readBulkSource();
  const additionalBulkRows = Array.from({ length: 101 }, (_, index) =>
    row(`bulk-extra-${index + 1}`, `범위 확인 항목 ${index + 1}`, { [bulkVisibleProperty.id]: true }));
  await request<DbData>(owner, bulkEndpoint, 'PUT', {
    ...bulkBeforeLargeTable,
    rows: [...bulkBeforeLargeTable.rows, ...additionalBulkRows,
      row('bulk-extra-hidden', '범위 밖의 추가 항목', { [bulkVisibleProperty.id]: false })],
  });
  await current.goto(bulkUrl());
  await bulkRowCheck('bulk-both').waitFor();
  const loadedBulkRows = current.locator('.qdb-table tbody tr[data-row-id]');
  assert.equal(await loadedBulkRows.count(), 100);
  assert.equal(await bulkRowCheck('bulk-extra-101').count(), 0);
  await bulkRowCheck('bulk-both').click();
  await bulkSelectAll().click();
  const eligibleBulkCount = bulkVisibleIds.length + additionalBulkRows.length;
  await assertBulkCount(eligibleBulkCount);
  await current.getByRole('button', { name: t('dbx.loadMore', { count: String(eligibleBulkCount - 100) }), exact: true }).click();
  await bulkRowCheck('bulk-extra-101').waitFor();
  assert.equal(await bulkRowCheck('bulk-extra-101').getAttribute('aria-checked'), 'true');
  assert.equal(await bulkRowCheck('bulk-extra-hidden').count(), 0);
  await assertBulkCount(eligibleBulkCount);
  await (await openDatabaseSearch()).fill('범위 확인 항목 101');
  await assertBulkCount(0);
  assert.equal(await loadedBulkRows.count(), 1);
  console.log('Verified: table bulk selection deduplicates grouped rows, applies typed edits and trash or copies, and respects linked permissions and the full filtered scope');

  stage = 'dragging a selected table cell fills only its filtered contiguous targets';
  const fillSource = await create('셀 끌어 채우기 검증');
  const fillEndpoint = `/api/database/${fillSource.id}`;
  const fillData = () => request<DbData>(owner, fillEndpoint);
  const fillAmount: DbProperty = { id: 'fill-amount', name: '채울 금액', type: 'number' };
  const fillMemo: DbProperty = { id: 'fill-memo', name: '채울 메모', type: 'text' };
  const fillStatus: DbProperty = { id: 'fill-status', name: '채울 상태', type: 'status', options: [
    { id: 'fill-todo', name: '채우기 대기', color: 'gray', statusCategory: 'todo' },
    { id: 'fill-done', name: '채우기 완료', color: 'green', statusCategory: 'complete' },
  ] };
  const fillGroups: DbProperty = { ...bulkGroupProperty, id: 'fill-groups', name: '채우기 분류' };
  const fillVisible: DbProperty = { ...bulkVisibleProperty, id: 'fill-visible', name: '채우기 보기 표시' };
  const fillFormula: DbProperty = { id: 'fill-formula', name: '채우기 계산 값', type: 'formula', formula: 'prop("채울 금액") * 2' };
  for (const property of [fillAmount, fillMemo, fillStatus, fillGroups, fillVisible, fillFormula]) {
    await mutate({ type: 'property.add', property }, fillSource.id);
  }
  const fillRows = [
    row('fill-previous', '채우기 앞의 행', { [fillAmount.id]: 73, [fillMemo.id]: '앞 메모', [fillStatus.id]: 'fill-todo', [fillGroups.id]: ['bulk-group-a'], [fillVisible.id]: true }),
    row('fill-zero', '끌어서 채울 원본', { [fillAmount.id]: 0, [fillMemo.id]: '시작 행의 메모', [fillStatus.id]: 'fill-todo', [fillGroups.id]: ['bulk-group-a'], [fillVisible.id]: true }),
    row('fill-hidden', '필터가 숨긴 행', { [fillAmount.id]: 76, [fillMemo.id]: '숨은 메모', [fillStatus.id]: 'fill-todo', [fillGroups.id]: ['bulk-group-a'], [fillVisible.id]: false }),
    row('fill-shared', '두 그룹에 속한 행', { [fillAmount.id]: 80, [fillMemo.id]: '공유 메모', [fillStatus.id]: 'fill-todo', [fillGroups.id]: ['bulk-group-a', 'bulk-group-b'], [fillVisible.id]: true }),
    row('fill-bottom', '아래쪽 원본 행', { [fillAmount.id]: 89, [fillMemo.id]: '아래 메모', [fillStatus.id]: 'fill-done', [fillGroups.id]: ['bulk-group-a'], [fillVisible.id]: true }),
    row('fill-other', '다른 그룹의 행', { [fillAmount.id]: 95, [fillMemo.id]: '다른 메모', [fillStatus.id]: 'fill-todo', [fillGroups.id]: ['bulk-group-b'], [fillVisible.id]: true }),
  ];
  for (const entry of fillRows) await mutate({ type: 'row.add', row: entry }, fillSource.id);
  const initialFillView = (await fillData()).views[0];
  const fillFilters = [{ id: 'fill-filter', propertyId: fillVisible.id, operator: 'is_checked' as const }];
  await mutate({ type: 'view.update', id: initialFillView.id, patch: { filters: fillFilters } }, fillSource.id);
  const groupedFillView = { ...initialFillView, id: 'fill-grouped-view', name: '분류별 채우기', filters: fillFilters,
    groupBy: fillGroups.id, groupSettings: { propertyId: fillGroups.id, mode: 'exact' as const, sort: 'asc' as const, hideEmpty: true } };
  await mutate({ type: 'view.add', view: groupedFillView }, fillSource.id);
  const fillUrl = (viewId = initialFillView.id) => `${origin}/${fillSource.id}?view=${encodeURIComponent(viewId)}`;
  const fillCell = (id: string, property: DbProperty, container = current.locator('.qdb-table')) =>
    container.locator(`tr[data-row-id="${id}"] td[data-property-id="${property.id}"]`);
  const fillHandle = (source: ReturnType<typeof fillCell>) => source.locator('button[data-table-fill-handle]');
  const fillRange = current.locator('td[data-table-fill-range]');
  const fillWrites: DbMutation[] = [];
  current.on('request', (entry) => {
    if (entry.url() === `${origin}${fillEndpoint}/mutate` && entry.method() === 'POST') fillWrites.push(entry.postDataJSON() as DbMutation);
  });
  const startFillDrag = async (start: ReturnType<typeof fillCell>, end: ReturnType<typeof fillCell>) => {
    await start.focus();
    await fillHandle(start).waitFor();
    const from = await fillHandle(start).boundingBox();
    const to = await end.boundingBox();
    assert.ok(from && to);
    await current.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await current.mouse.down();
    await current.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  };
  const finishFill = async (send: () => Promise<void>, ids: string[], cells: DbRow['cells']) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${fillEndpoint}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.bulkUpdate'),
      send(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assertBulkUpdate(response.request().postDataJSON() as DbMutation, ids, cells, 'replace');
    return await response.json() as DbData;
  };

  await current.goto(fillUrl());
  const amountOrigin = fillCell('fill-zero', fillAmount);
  const amountDestination = fillCell('fill-bottom', fillAmount);
  await amountOrigin.waitFor();
  assert.equal(await current.locator('tr[data-row-id="fill-hidden"]').count(), 0);
  const originalTheme = await current.locator('html').getAttribute('data-theme');
  const splitButtonStyle = async (theme: 'light' | 'dark') => {
    await current.evaluate((value) => localStorage.setItem('theme', value), theme);
    await current.reload();
    await current.locator(`.qdb-page[data-theme="${theme}"]`).waitFor();
    const titleCell = current.locator('tr[data-row-id="fill-zero"] td[data-property-id="title"]');
    await titleCell.hover();
    assert.equal(await current.locator('[data-table-fill-handle]:visible').count(), 0);
    const split = current.locator('.qdb-new-split');
    const [create, toggle] = await split.locator(':scope > button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const style = getComputedStyle(button);
        const rect = button.getBoundingClientRect();
        return { background: style.backgroundColor, height: rect.height, top: rect.top, left: rect.left, right: rect.right,
          startRadius: style.borderStartStartRadius, endRadius: style.borderStartEndRadius };
      }));
    assert.ok(create && toggle);
    assert.equal(create.background, toggle.background);
    assert.equal(create.height, toggle.height);
    assert.equal(create.top, toggle.top);
    assert.ok(Math.abs(create.right - toggle.left) < 1);
    assert.equal(create.endRadius, '0px');
    assert.equal(toggle.startRadius, '0px');
    assert.equal(create.startRadius, toggle.endRadius);
    await split.locator('.qdb-template-toggle').click();
    await split.locator('.qdb-template-menu:popover-open').waitFor();
    await current.keyboard.press('Escape');
    await split.locator('.qdb-template-menu').waitFor({ state: 'hidden' });
  };
  await splitButtonStyle('light');
  await splitButtonStyle('dark');
  await amountOrigin.focus();
  await fillHandle(amountOrigin).waitFor();
  await current.locator('.qdb-template-new-row').focus();
  await fillHandle(amountOrigin).waitFor({ state: 'hidden' });
  await screenshot('database-joined-new-control-dark');
  await current.evaluate((value) => localStorage.setItem('theme', value ?? 'light'), originalTheme);
  await current.reload();
  await startFillDrag(amountOrigin, amountDestination);
  await amountDestination.and(fillRange).waitFor();
  await fillCell('fill-shared', fillAmount).and(fillRange).waitFor();
  assert.equal(await fillCell('fill-bottom', fillMemo).and(fillRange).count(), 0);
  assert.deepEqual(fillWrites, []);
  await screenshot('table-cell-fill-range');
  const filledAmounts = await finishFill(() => current.mouse.up(), ['fill-shared', 'fill-bottom'], { [fillAmount.id]: 0 });
  assert.deepEqual(filledAmounts.rows.map(({ cells }) => cells[fillAmount.id]), [73, 0, 76, 0, 0, 95]);
  assert.equal(fillWrites.length, 1);
  await current.reload();
  await amountDestination.getByText('0', { exact: true }).waitFor();

  stage = 'keyboard cell fill copies the original anchor of an upward range';
  const keyboardFill = fillCell('fill-bottom', fillMemo);
  await keyboardFill.focus();
  await current.keyboard.press('Shift+ArrowUp');
  await current.keyboard.press('Shift+ArrowUp');
  await fillCell('fill-zero', fillMemo).and(fillRange).waitFor();
  const filledMemos = await finishFill(() => current.keyboard.press('Control+d'), ['fill-shared', 'fill-zero'], {
    [fillMemo.id]: '아래 메모',
  });
  assert.deepEqual(filledMemos.rows.map(({ cells }) => cells[fillMemo.id]),
    ['앞 메모', '아래 메모', '숨은 메모', '아래 메모', '아래 메모', '다른 메모']);
  assert.equal(fillWrites.length, 2);

  stage = 'group-scoped fill mirrors a row and cancels outside the group or on Escape';
  await current.goto(fillUrl(groupedFillView.id));
  const fillGroupA = current.locator('tbody.qdb-table-group[aria-label="분류 A"]');
  const fillGroupB = current.locator('tbody.qdb-table-group[aria-label="분류 B"]');
  const statusOrigin = fillCell('fill-bottom', fillStatus, fillGroupA);
  const statusTarget = fillCell('fill-zero', fillStatus, fillGroupA);
  await statusOrigin.waitFor();
  const beforeCancelledFill = await fillData();
  await startFillDrag(statusOrigin, statusTarget);
  await statusTarget.and(fillRange).waitFor();
  await current.keyboard.press('Escape');
  await current.mouse.up();
  await statusTarget.and(fillRange).waitFor({ state: 'hidden' });
  await startFillDrag(statusOrigin, fillCell('fill-other', fillStatus, fillGroupB));
  await current.mouse.up();
  assert.equal(fillWrites.length, 2);
  assert.deepEqual(await fillData(), beforeCancelledFill);

  await startFillDrag(statusOrigin, statusTarget);
  await statusTarget.and(fillRange).waitFor();
  await fillCell('fill-shared', fillStatus, fillGroupA).and(fillRange).waitFor();
  assert.equal(await fillCell('fill-shared', fillStatus, fillGroupB).and(fillRange).count(), 0);
  const filledStatuses = await finishFill(() => current.mouse.up(), ['fill-zero', 'fill-shared'], { [fillStatus.id]: 'fill-done' });
  assert.deepEqual(filledStatuses.rows.map(({ cells }) => cells[fillStatus.id]),
    ['fill-todo', 'fill-done', 'fill-todo', 'fill-done', 'fill-done', 'fill-todo']);
  await fillCell('fill-shared', fillStatus, fillGroupA).getByText('채우기 완료', { exact: true }).waitFor();
  await fillCell('fill-shared', fillStatus, fillGroupB).getByText('채우기 완료', { exact: true }).waitFor();
  assert.equal(fillWrites.length, 3);
  const calculatedCell = fillCell('fill-bottom', fillFormula, fillGroupA);
  await calculatedCell.focus();
  assert.equal(await fillHandle(calculatedCell).count(), 0);

  await request(owner, `/api/pages/${fillSource.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'view' });
  const fillViewer = await viewer.newPage();
  fillViewer.setDefaultTimeout(15000);
  fillViewer.on('pageerror', (error) => errors.push(error.message));
  await fillViewer.goto(fillUrl());
  const viewOnlyFillCell = fillCell('fill-zero', fillAmount, fillViewer.locator('.qdb-table'));
  await viewOnlyFillCell.focus();
  await viewOnlyFillCell.hover();
  assert.equal(await viewOnlyFillCell.getAttribute('aria-readonly'), 'true');
  assert.equal(await fillViewer.locator('[data-table-fill-handle]').count(), 0);
  const deniedFill = await fillViewer.request.post(`${origin}${fillEndpoint}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id },
    data: { type: 'row.bulkUpdate', ids: ['fill-other'], cells: { [fillAmount.id]: 0 }, mode: 'replace' },
  });
  assert.equal(deniedFill.status(), 403);
  assert.equal((await fillData()).rows.find(({ id }) => id === 'fill-other')?.cells[fillAmount.id], 95);
  await fillViewer.close();
  console.log('Verified: table fill copies raw values through filtered ranges, mirrors grouped rows, cancels safely, and respects read-only access');

  stage = 'rectangular copy and typed paste preserve different values by row';
  const clipboardSource = await create('표 범위 복사 붙여넣기 검증');
  const clipboardEndpoint = `/api/database/${clipboardSource.id}`;
  const readClipboardDatabase = () => request<DbData>(owner, clipboardEndpoint);
  const clipStatus: DbProperty = { id: 'clip-status', name: '복사 상태', type: 'status', options: [
    { id: 'clip-ready', name: '복사 대기', color: 'gray', statusCategory: 'todo' },
    { id: 'clip-done', name: '복사 완료', color: 'green', statusCategory: 'complete' },
  ] };
  const clipAmount: DbProperty = { id: 'clip-amount', name: '복사 금액', type: 'number' };
  const clipChecked: DbProperty = { id: 'clip-checked', name: '복사 확인', type: 'checkbox' };
  const clipFormula: DbProperty = { id: 'clip-formula', name: '자동 계산 값', type: 'formula', formula: 'prop("복사 금액") * 2' };
  const clipNote: DbProperty = { id: 'clip-note', name: '복사 메모', type: 'text' };
  const clipVisible: DbProperty = { ...bulkVisibleProperty, id: 'clip-visible', name: '복사 대상 표시' };
  const clipGroup: DbProperty = { ...bulkGroupProperty, id: 'clip-group', name: '복사 범위 분류' };
  for (const property of [clipStatus, clipAmount, clipChecked, clipFormula, clipNote, clipVisible, clipGroup]) {
    await mutate({ type: 'property.add', property }, clipboardSource.id);
  }
  const quotedClipboardNote = '원본 "인용"\t메모\n두 줄';
  const pastedCells = (status: string | null, amount: number | null, checked: boolean | null, note: string | null) => ({
    [clipStatus.id]: status, [clipAmount.id]: amount, [clipChecked.id]: checked, [clipNote.id]: note,
  });
  for (const entry of [
    row('clip-source-first', '첫 번째 복사 원본', { ...pastedCells('clip-ready', 0, false, quotedClipboardNote),
      [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a'] }),
    row('clip-source-last', '두 번째 복사 원본', { ...pastedCells('clip-done', 64, true, '다른 원본 값'),
      [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a'] }),
    row('clip-target-first', '첫 번째 붙여넣기 대상', { ...pastedCells('clip-done', 83, true, '이전 첫 값'),
      [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a'] }),
    row('clip-hidden', '붙여넣기에서 제외된 행', { ...pastedCells('clip-ready', 82, false, '이 값은 보존'),
      [clipVisible.id]: false, [clipGroup.id]: ['bulk-group-a'] }),
    row('clip-target-last', '두 번째 붙여넣기 대상', { ...pastedCells('clip-ready', 72, false, '이전 둘째 값'),
      [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a', 'bulk-group-b'] }),
    row('clip-other-group', '별도 그룹의 행', { ...pastedCells('clip-ready', 76, false, '다른 그룹 메모'),
      [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-b'] }),
  ]) await mutate({ type: 'row.add', row: entry }, clipboardSource.id);
  const clipboardDefaultView = (await readClipboardDatabase()).views[0];
  const clipboardFilters = [{ id: 'clip-filter', propertyId: clipVisible.id, operator: 'is_checked' as const }];
  await mutate({ type: 'view.update', id: clipboardDefaultView.id, patch: { filters: clipboardFilters } }, clipboardSource.id);
  const clipboardGroupView = { ...clipboardDefaultView, id: 'clip-grouped-view', name: '분류별 붙여넣기', filters: clipboardFilters,
    groupBy: clipGroup.id, groupSettings: { propertyId: clipGroup.id, mode: 'exact' as const, sort: 'asc' as const, hideEmpty: true } };
  await mutate({ type: 'view.add', view: clipboardGroupView }, clipboardSource.id);
  const clipboardUrl = (viewId = clipboardDefaultView.id) => `${origin}/${clipboardSource.id}?view=${encodeURIComponent(viewId)}`;
  const clipboardCell = (id: string, property: DbProperty, container = current.locator('.qdb-table')) =>
    container.locator(`tr[data-row-id="${id}"] td[data-property-id="${property.id}"]`);
  const selectedClipboardCells = current.locator('td[data-table-cell-range]');
  const chooseRectangle = async (start: ReturnType<typeof clipboardCell>, horizontal: number, vertical: number, tablePage = current) => {
    await start.focus();
    for (let column = 0; column < horizontal; column++) await tablePage.keyboard.press('Shift+ArrowRight');
    for (let row = 0; row < vertical; row++) await tablePage.keyboard.press('Shift+ArrowDown');
  };
  const dispatchClipboard = (start: ReturnType<typeof clipboardCell>, operation: 'copy' | 'cut' | 'paste', payload: Record<string, string> = {}) =>
    start.evaluate((element, { operation, payload }) => {
      const transfer = new DataTransfer();
      for (const [type, data] of Object.entries(payload)) transfer.setData(type, data);
      const event = new ClipboardEvent(operation, { bubbles: true, cancelable: true, clipboardData: transfer });
      element.dispatchEvent(event);
      return { handled: event.defaultPrevented, payload: Object.fromEntries(transfer.types.map((type) => [type, transfer.getData(type)])) };
    }, { operation, payload });
  const clipboardWrites: DbMutation[] = [];
  current.on('request', (entry) => {
    if (entry.url() === `${origin}${clipboardEndpoint}/mutate` && entry.method() === 'POST') clipboardWrites.push(entry.postDataJSON() as DbMutation);
  });
  const commitClipboardOperation = async <T,>(action: () => Promise<T>) => {
    const [response, observed] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}${clipboardEndpoint}/mutate` &&
        entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.paste'),
      action(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    const mutation = response.request().postDataJSON() as DbMutation;
    assert.ok(mutation.type === 'row.paste' && mutation.requestId);
    await settled();
    return { mutation, observed, data: await response.json() as DbData };
  };
  const typedClipboardMime = 'application/x-quilt-database-cells+json';
  const firstClipboardTarget = clipboardCell('clip-target-first', clipStatus);
  const pasteUpdates = (first: DbRow['cells'], last: DbRow['cells']) => [
    { id: 'clip-target-first', cells: first }, { id: 'clip-target-last', cells: last },
  ];
  const pasteInto = async (start: ReturnType<typeof clipboardCell>, payload: Record<string, string>) => {
    await start.focus();
    const saved = await commitClipboardOperation(() => dispatchClipboard(start, 'paste', payload));
    assert.equal(saved.observed.handled, true);
    return saved;
  };

  await current.goto(clipboardUrl());
  const firstClipboardSource = clipboardCell('clip-source-first', clipStatus);
  const lastClipboardSource = clipboardCell('clip-source-last', clipNote);
  await firstClipboardSource.focus();
  await lastClipboardSource.click({ modifiers: ['Shift'], position: { x: 16, y: 12 } });
  assert.equal(await selectedClipboardCells.count(), 10);
  await current.keyboard.press('Escape');
  const dragStart = await firstClipboardSource.boundingBox();
  const dragEnd = await lastClipboardSource.boundingBox();
  assert.ok(dragStart && dragEnd);
  await current.mouse.move(dragStart.x + 16, dragStart.y + 12);
  await current.mouse.down();
  await current.mouse.move(dragEnd.x + 16, dragEnd.y + 12, { steps: 8 });
  await current.mouse.up();
  assert.equal(await selectedClipboardCells.count(), 10);
  await current.keyboard.press('Escape');
  await chooseRectangle(firstClipboardSource, 4, 1);
  await lastClipboardSource.and(selectedClipboardCells).waitFor();
  assert.equal(await selectedClipboardCells.count(), 10);
  await screenshot('table-cell-clipboard-rectangle');
  const copiedRectangle = await dispatchClipboard(firstClipboardSource, 'copy');
  assert.equal(copiedRectangle.handled, true);
  assert.ok(copiedRectangle.payload[typedClipboardMime]);
  assert.ok(copiedRectangle.payload['text/plain'].includes('"원본 ""인용""\t메모\n두 줄"'));
  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await current.bringToFront();
  await current.evaluate(() => navigator.clipboard.writeText('clipboard pending'));
  await current.keyboard.press('ControlOrMeta+C');
  await current.waitForFunction(async (expected) => await navigator.clipboard.readText() === expected,
    copiedRectangle.payload['text/plain']);
  assert.deepEqual(clipboardWrites, []);
  const internallyPasted = await pasteInto(firstClipboardTarget, {
    [typedClipboardMime]: copiedRectangle.payload[typedClipboardMime],
    'text/plain': '복사 완료\t999\tTRUE',
    'text/html': '<table><tr><td>복사 완료</td><td>998</td><td>TRUE</td></tr></table>',
  });
  assert.deepEqual(internallyPasted.mutation.updates, pasteUpdates(
    pastedCells('clip-ready', 0, false, quotedClipboardNote), pastedCells('clip-done', 64, true, '다른 원본 값'),
  ));
  assert.deepEqual(internallyPasted.mutation.append ?? [], []);
  assert.equal(internallyPasted.data.rows.find(({ id }) => id === 'clip-hidden')?.cells[clipNote.id], '이 값은 보존');
  await current.reload();
  await clipboardCell('clip-target-first', clipAmount).getByText('0', { exact: true }).waitFor();
  assert.deepEqual((await readClipboardDatabase()).rows.find(({ id }) => id === 'clip-target-first')?.cells, {
    title: '첫 번째 붙여넣기 대상', ...pastedCells('clip-ready', 0, false, quotedClipboardNote),
    [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a'],
  });

  stage = 'TSV and HTML clipboard formats convert typed values without overwriting computed cells';
  const tsvPaste = await pasteInto(firstClipboardTarget, { 'text/plain':
    '복사 완료\t23.5\tTRUE\t9999\t"외부 ""메모""\n줄"\n복사 대기\t0\tFALSE\t9998\t두 번째 외부 값',
  });
  assert.deepEqual(tsvPaste.mutation.updates, pasteUpdates(
    pastedCells('clip-done', 23.5, true, '외부 "메모"\n줄'), pastedCells('clip-ready', 0, false, '두 번째 외부 값'),
  ));
  await clipboardCell('clip-target-first', clipFormula).getByText('47', { exact: true }).waitFor();
  const htmlPaste = await pasteInto(firstClipboardTarget, {
    'text/html': '<table><tr><td>복사 대기</td><td><b>12</b></td><td>FALSE</td><td>884</td><td><em>HTML 첫 값</em></td></tr>' +
      '<tr><td>복사 완료</td><td>21</td><td>TRUE</td><td>882</td><td>HTML 둘째 값</td></tr></table>',
    'text/plain': '복사 완료\t999\tTRUE\n복사 대기\t999\tFALSE',
  });
  assert.deepEqual(htmlPaste.mutation.updates, pasteUpdates(
    pastedCells('clip-ready', 12, false, 'HTML 첫 값'), pastedCells('clip-done', 21, true, 'HTML 둘째 값'),
  ));
  await clipboardCell('clip-target-last', clipFormula).getByText('42', { exact: true }).waitFor();
  const ordinaryClipboardCell = clipboardCell('clip-source-last', clipNote);
  await ordinaryClipboardCell.press('F2');
  const ordinaryClipboardInput = ordinaryClipboardCell.getByRole('textbox', { name: clipNote.name, exact: true });
  await ordinaryClipboardInput.waitFor();
  const ordinaryClipboardPaste = await dispatchClipboard(ordinaryClipboardInput, 'paste', { 'text/plain': '편집기 안에 붙여넣을 값' });
  assert.equal(ordinaryClipboardPaste.handled, false);
  assert.equal(clipboardWrites.length, 3);
  await ordinaryClipboardInput.press('Escape');
  await ordinaryClipboardInput.waitFor({ state: 'detached' });
  await ordinaryClipboardCell.and(current.locator(':focus')).waitFor();

  stage = 'cut and Delete clear selected values atomically';
  const cutStart = clipboardCell('clip-source-last', clipStatus);
  await ordinaryClipboardCell.press('F2');
  // Focus the next cell before the closing editor's scheduled focus restoration.
  await ordinaryClipboardInput.evaluate((input, nextPropertyId) => {
    const next = input.closest('tr')?.querySelector<HTMLElement>(`td[data-property-id="${nextPropertyId}"]`);
    if (!next) throw new Error('The next cell is missing');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    next.focus();
  }, clipStatus.id);
  await ordinaryClipboardInput.waitFor({ state: 'detached' });
  await current.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await cutStart.evaluate((cell) => cell === document.activeElement), true);
  await chooseRectangle(cutStart, 2, 0);
  await clipboardCell('clip-source-last', clipChecked).and(selectedClipboardCells).waitFor();
  const cutRectangle = await commitClipboardOperation(() => dispatchClipboard(cutStart, 'cut'));
  assert.equal(cutRectangle.observed.handled, true);
  assert.ok(cutRectangle.observed.payload[typedClipboardMime]);
  assert.deepEqual(cutRectangle.mutation.updates, [{ id: 'clip-source-last', cells: {
    [clipStatus.id]: null, [clipAmount.id]: null, [clipChecked.id]: null,
  } }]);
  const clearedCutRow = cutRectangle.data.rows.find(({ id }) => id === 'clip-source-last');
  assert.equal(clearedCutRow?.cells[clipStatus.id], null);
  assert.equal(clearedCutRow?.cells[clipAmount.id], null);
  assert.equal(clearedCutRow?.cells[clipChecked.id], false);
  assert.equal(clearedCutRow?.cells[clipNote.id], '다른 원본 값');
  await chooseRectangle(firstClipboardTarget, 1, 1);
  await clipboardCell('clip-target-last', clipAmount).and(selectedClipboardCells).waitFor();
  const deletedRange = await commitClipboardOperation(() => current.keyboard.press('Delete'));
  assert.deepEqual(deletedRange.mutation.updates, pasteUpdates(
    { [clipStatus.id]: null, [clipAmount.id]: null }, { [clipStatus.id]: null, [clipAmount.id]: null },
  ));
  assert.equal(deletedRange.data.rows.find(({ id }) => id === 'clip-target-first')?.cells[clipNote.id], 'HTML 첫 값');

  stage = 'clipboard ranges stop at a group boundary and can append inside the selected group';
  await current.goto(clipboardUrl(clipboardGroupView.id));
  const clipboardGroupA = current.locator('tbody.qdb-table-group[aria-label="분류 A"]');
  const clipboardGroupB = current.locator('tbody.qdb-table-group[aria-label="분류 B"]');
  const groupClipboardStart = clipboardCell('clip-target-last', clipStatus, clipboardGroupA);
  await chooseRectangle(groupClipboardStart, 1, 1);
  assert.equal(await clipboardGroupB.locator('td[data-table-cell-range]').count(), 0);
  await current.keyboard.press('Escape');
  const scopedAppend = await pasteInto(groupClipboardStart, { 'text/plain':
    '복사 대기\t7\tFALSE\t901\t그룹 마지막 행 수정\n복사 완료\t0\tTRUE\t902\t그룹에 추가한 새 행',
  });
  assert.deepEqual(scopedAppend.mutation.updates, [{ id: 'clip-target-last', cells: pastedCells('clip-ready', 7, false, '그룹 마지막 행 수정') }]);
  assert.equal(scopedAppend.mutation.append?.length, 1);
  const appendedClipboardRow = scopedAppend.mutation.append![0];
  assert.equal(scopedAppend.mutation.viewId, clipboardGroupView.id);
  assert.deepEqual(appendedClipboardRow.cells, {
    ...pastedCells('clip-done', 0, true, '그룹에 추가한 새 행'), [clipVisible.id]: true, [clipGroup.id]: ['bulk-group-a'],
  });
  assert.equal(scopedAppend.data.rows.find(({ id }) => id === 'clip-other-group')?.cells[clipAmount.id], 76);
  assert.equal(scopedAppend.data.rows.find(({ id }) => id === 'clip-hidden')?.cells[clipAmount.id], 82);
  await clipboardCell(appendedClipboardRow.id, clipNote, clipboardGroupA).getByText('그룹에 추가한 새 행', { exact: true }).waitFor();
  assert.equal(await clipboardCell(appendedClipboardRow.id, clipNote, clipboardGroupB).count(), 0);
  assert.equal(clipboardWrites.length, 6);

  stage = 'read-only table clipboard allows copy but cannot cut or paste';
  await request(owner, `/api/pages/${clipboardSource.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'view' });
  const clipboardViewer = await viewer.newPage();
  clipboardViewer.setDefaultTimeout(15000);
  clipboardViewer.on('pageerror', (error) => errors.push(error.message));
  const viewerClipboardWrites: string[] = [];
  clipboardViewer.on('request', (entry) => {
    if (entry.url() === `${origin}${clipboardEndpoint}/mutate` && entry.method() === 'POST') viewerClipboardWrites.push(entry.url());
  });
  await clipboardViewer.goto(clipboardUrl());
  const viewerCopyStart = clipboardCell('clip-source-first', clipStatus, clipboardViewer.locator('.qdb-table'));
  await chooseRectangle(viewerCopyStart, 2, 0, clipboardViewer);
  assert.equal(await viewerCopyStart.getAttribute('aria-readonly'), 'true');
  const viewerCopy = await dispatchClipboard(viewerCopyStart, 'copy');
  assert.equal(viewerCopy.handled, true);
  assert.ok(viewerCopy.payload['text/plain'].includes('복사 대기'));
  const beforeDeniedClipboard = await readClipboardDatabase();
  await dispatchClipboard(viewerCopyStart, 'cut');
  await dispatchClipboard(viewerCopyStart, 'paste', copiedRectangle.payload);
  assert.deepEqual(await readClipboardDatabase(), beforeDeniedClipboard);
  assert.deepEqual(viewerClipboardWrites, []);
  const deniedClipboardPaste = await clipboardViewer.request.post(`${origin}${clipboardEndpoint}/mutate`, {
    headers: { 'X-Workspace-Id': workspace.id }, data: {
      type: 'row.paste', requestId: crypto.randomUUID(), updates: [{ id: 'clip-source-first', cells: { [clipAmount.id]: 512 } }],
    },
  });
  assert.equal(deniedClipboardPaste.status(), 403);

  stage = 'linked clipboard writes to the source only with source edit permission';
  const clipboardHost = await request<Page>(owner, '/api/pages', 'POST', {
    title: '연결 표 범위 붙여넣기 검증', type: 'doc', scope: 'personal',
  });
  const clipboardLinkId = crypto.randomUUID();
  await request(owner, `${clipboardEndpoint}/linked`, 'POST', {
    id: clipboardLinkId, pageId: clipboardHost.id,
    view: { ...clipboardDefaultView, id: clipboardLinkId, filters: clipboardFilters },
  });
  await request(owner, `/api/pages/${clipboardHost.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'edit' });
  const clipboardHostUrl = `${origin}/${clipboardHost.id}`;
  const linkedClipboardGrid = (page: BrowserPage) => page.locator('.quilt-linked-database .qdb-table');
  await current.goto(clipboardHostUrl);
  const linkedClipboardTarget = clipboardCell('clip-target-first', clipStatus, linkedClipboardGrid(current));
  await linkedClipboardTarget.focus();
  const linkedClipboardPayload = { 'text/plain': '복사 완료\t103\n복사 대기\t0' };
  const [linkedClipboardWrite, linkedClipboardPaste] = await Promise.all([
    current.waitForResponse((entry) => entry.url() === `${origin}${clipboardEndpoint}/mutate` &&
      entry.request().method() === 'POST' && entry.request().postDataJSON()?.type === 'row.paste'),
    dispatchClipboard(linkedClipboardTarget, 'paste', linkedClipboardPayload),
  ]);
  assert.equal(linkedClipboardPaste.handled, true);
  assert.equal(linkedClipboardWrite.ok(), true, await linkedClipboardWrite.text());
  const linkedClipboardMutation = linkedClipboardWrite.request().postDataJSON() as DbMutation;
  assert.ok(linkedClipboardMutation.type === 'row.paste' && linkedClipboardMutation.requestId);
  assert.equal(linkedClipboardMutation.viewId, undefined);
  assert.deepEqual(linkedClipboardMutation.updates, pasteUpdates(
    { [clipStatus.id]: 'clip-done', [clipAmount.id]: 103 }, { [clipStatus.id]: 'clip-ready', [clipAmount.id]: 0 },
  ));
  await current.reload();
  await clipboardCell('clip-target-first', clipAmount, linkedClipboardGrid(current)).getByText('103', { exact: true }).waitFor();
  await clipboardViewer.goto(clipboardHostUrl);
  const linkedViewerTarget = clipboardCell('clip-target-first', clipAmount, linkedClipboardGrid(clipboardViewer));
  await linkedViewerTarget.focus();
  assert.equal(await linkedViewerTarget.getAttribute('aria-readonly'), 'true');
  const linkedViewerPaste = await dispatchClipboard(linkedViewerTarget, 'paste', { 'text/plain': '999\tTRUE\n998\tFALSE' });
  assert.equal(linkedViewerPaste.handled, false);
  assert.deepEqual(viewerClipboardWrites, []);
  const linkedClipboardRows = (await readClipboardDatabase()).rows;
  assert.equal(linkedClipboardRows.find(({ id }) => id === 'clip-target-first')?.cells[clipAmount.id], 103);
  assert.equal(linkedClipboardRows.find(({ id }) => id === 'clip-target-last')?.cells[clipAmount.id], 0);
  assert.equal(linkedClipboardRows.find(({ id }) => id === 'clip-hidden')?.cells[clipAmount.id], 82);
  await clipboardViewer.close();
  console.log('Verified: rectangular table copy, cut, Delete and paste preserve typed values, view scope, and linked source permissions');

  stage = 'acknowledged cell edit can undo and redo without overwriting another editor';
  const historySource = await create('표 셀 실행 취소 검증');
  const historyEndpoint = `/api/database/${historySource.id}`;
  const historyMutationUrl = `${origin}${historyEndpoint}/mutate`;
  const historyUrl = `${origin}/${historySource.id}`;
  const historyAmount: DbProperty = { id: 'history-amount', name: '실행 취소 금액', type: 'number' };
  const historyMemo: DbProperty = { id: 'history-memo', name: '실행 취소 메모', type: 'text' };
  for (const property of [historyAmount, historyMemo]) await mutate({ type: 'property.add', property }, historySource.id);
  for (const [id, amount, note] of [['history-first', 10, '첫 메모'], ['history-second', 30, '둘째 메모'], ['history-last', 40, '마지막 메모']] as const)
    await mutate({ type: 'row.add', row: row(id, note, { [historyAmount.id]: amount, [historyMemo.id]: note }) }, historySource.id);
  const grantHistorySource = (permission: 'view' | 'edit') => request(owner, `/api/pages/${historySource.id}/sharing/people`, 'POST', {
    email: 'viewer@example.test', permission,
  });
  await grantHistorySource('edit');
  const historyData = () => request<DbData>(owner, historyEndpoint);
  const historyCell = (id: string, property = historyAmount, tablePage = current) =>
    clipboardCell(id, property, tablePage.locator('.qdb-table'));
  type HistoryCommand = Extract<DbMutation, { type: 'row.history' }>;
  type HistoryMutationType = 'row.update' | 'row.bulkUpdate' | 'row.paste' | 'row.history';
  const committedHistory = async <Type extends HistoryMutationType>(type: Type, change: () => Promise<unknown>, status = 200) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === historyMutationUrl && entry.request().method() === 'POST' &&
        entry.request().postDataJSON()?.type === type),
      change(),
    ]);
    assert.equal(response.status(), status, await response.text());
    return { action: response.request().postDataJSON() as Extract<DbMutation, { type: Type }>, data: await response.json() as DbData };
  };
  const historyAmounts = async () => (await historyData()).rows.map(({ cells }) => cells[historyAmount.id]);
  const trackedHistory = (result: Awaited<ReturnType<typeof committedHistory>>) => {
    const { action } = result;
    assert.ok(action.historyId);
    assert.deepEqual(result.data.rowHistory, { id: action.historyId, state: 'applied', changed: true });
    return action.historyId;
  };
  const historyShortcut = async (historyId: string, direction: HistoryCommand['direction'], target = historyCell('history-first'),
    key = direction === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z', status = 200) => {
    const { action, data } = await committedHistory('row.history', () => target.press(key), status);
    assert.ok(action.requestId);
    assert.deepEqual(action, { type: 'row.history', direction, historyId, requestId: action.requestId });
    if (status === 200) assert.deepEqual(data.rowHistory,
      { id: historyId, state: direction === 'undo' ? 'undone' : 'applied', changed: true });
    return action;
  };
  const historyWrites: string[] = [];
  current.on('request', (entry) => {
    if (entry.url() === historyMutationUrl && entry.method() === 'POST') historyWrites.push(entry.postDataJSON()?.type);
  });
  await current.goto(historyUrl);
  const firstHistoryCell = historyCell('history-first');
  await firstHistoryCell.press('F2');
  const historyInput = firstHistoryCell.getByRole('textbox', { name: historyAmount.name, exact: true });
  await historyInput.fill('20');
  let resumeHistorySave!: () => void;
  const historySavePaused = new Promise<void>((resolve) => { resumeHistorySave = resolve; });
  await current.route(historyMutationUrl, async (route) => {
    await historySavePaused;
    await route.continue();
  });
  const savingHistoryEdit = committedHistory('row.update', () => historyInput.press('Enter'));
  try {
    await firstHistoryCell.getByText('20', { exact: true }).waitFor();
    assert.deepEqual(await historyAmounts(), [10, 30, 40]);
  } finally {
    resumeHistorySave();
  }
  const singleHistoryId = trackedHistory(await savingHistoryEdit);
  await current.unroute(historyMutationUrl);
  await settled();
  assert.deepEqual(await historyAmounts(), [20, 30, 40]);

  const firstHistoryMemo = historyCell('history-first', historyMemo);
  await firstHistoryMemo.press('F2');
  const historyMemoInput = firstHistoryMemo.getByRole('textbox', { name: historyMemo.name, exact: true });
  await historyMemoInput.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(input.value.length, input.value.length));
  await historyMemoInput.pressSequentially('X');
  assert.equal(await historyMemoInput.inputValue(), '첫 메모X');
  await historyMemoInput.press('ControlOrMeta+z');
  assert.equal(await historyMemoInput.inputValue(), '첫 메모');
  assert.deepEqual(historyWrites, ['row.update']);
  await historyMemoInput.press('Escape');

  const writeAsOtherEditor = (id: string, cells: DbRow['cells']) => request<DbData>(viewer, `${historyEndpoint}/mutate`, 'POST', {
    type: 'row.update', id, cells,
  });
  await writeAsOtherEditor('history-first', { [historyMemo.id]: '다른 편집자가 저장한 메모' });
  await historyShortcut(singleHistoryId, 'undo');
  await firstHistoryCell.getByText('10', { exact: true }).waitFor();
  await firstHistoryMemo.getByText('다른 편집자가 저장한 메모', { exact: true }).waitFor();
  await current.locator('[data-database-history-status][data-database-history-direction="undo"]').waitFor();
  await screenshot('table-cell-history-undo');
  await historyShortcut(singleHistoryId, 'redo');
  await firstHistoryCell.getByText('20', { exact: true }).waitFor();
  await historyShortcut(singleHistoryId, 'undo');
  await historyShortcut(singleHistoryId, 'redo', firstHistoryCell, 'Control+y');
  await firstHistoryCell.getByText('20', { exact: true }).waitFor();
  assert.equal((await historyData()).rows[0].cells[historyMemo.id], '다른 편집자가 저장한 메모');

  stage = 'bulk fill and clipboard append undo as a single operation and redo the same row ID';
  const fillFromHistoryLast = async () => {
    await historyCell('history-last').press('Shift+ArrowUp');
    await current.keyboard.press('Shift+ArrowUp');
    return trackedHistory(await committedHistory('row.bulkUpdate', () => current.keyboard.press('ControlOrMeta+d')));
  };
  const bulkHistoryId = await fillFromHistoryLast();
  assert.deepEqual(await historyAmounts(), [40, 40, 40]);
  await historyShortcut(bulkHistoryId, 'undo');
  assert.deepEqual(await historyAmounts(), [20, 30, 40]);
  await historyShortcut(bulkHistoryId, 'redo');
  assert.deepEqual(await historyAmounts(), [40, 40, 40]);
  const lastHistoryCell = historyCell('history-last');
  await lastHistoryCell.press('Escape');
  await lastHistoryCell.focus();
  const historyPaste = await committedHistory('row.paste', () => dispatchClipboard(lastHistoryCell, 'paste', {
    'text/plain': '77\t붙여넣은 메모\n0\t붙여넣어 새로 만든 행',
  }));
  const pasteHistoryId = trackedHistory(historyPaste);
  assert.equal(historyPaste.action.append?.length, 1);
  const pastedHistoryRowId = historyPaste.action.append![0].id;
  await historyCell(pastedHistoryRowId, historyMemo).getByText('붙여넣어 새로 만든 행', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [40, 40, 77, 0]);
  await historyShortcut(pasteHistoryId, 'undo', lastHistoryCell);
  await historyCell(pastedHistoryRowId).waitFor({ state: 'detached' });
  await historyCell('history-last', historyMemo).getByText('마지막 메모', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [40, 40, 40]);
  await historyShortcut(pasteHistoryId, 'redo', lastHistoryCell);
  await current.reload();
  await historyCell(pastedHistoryRowId, historyMemo).getByText('붙여넣어 새로 만든 행', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [40, 40, 77, 0]);
  assert.equal((await historyData()).rows[3].id, pastedHistoryRowId);

  stage = 'newer changes to the same cell reject atomic undo and viewers cannot write history';
  const conflictedBulkHistoryId = await fillFromHistoryLast();
  assert.deepEqual(await historyAmounts(), [77, 77, 77, 0]);
  await writeAsOtherEditor('history-first', { [historyAmount.id]: 560 });
  const deniedHistoryCommand = await historyShortcut(conflictedBulkHistoryId, 'undo', firstHistoryCell, 'ControlOrMeta+z', 409);
  await current.locator('[data-database-history-error][role="alert"]').waitFor();
  assert.deepEqual(await historyAmounts(), [560, 77, 77, 0]);

  await grantHistorySource('view');
  const historyViewer = await viewer.newPage();
  historyViewer.setDefaultTimeout(15000);
  historyViewer.on('pageerror', (error) => errors.push(error.message));
  const viewerHistoryWrites: string[] = [];
  historyViewer.on('request', (entry) => {
    if (entry.url() === historyMutationUrl && entry.method() === 'POST') viewerHistoryWrites.push(entry.postDataJSON()?.type);
  });
  await historyViewer.goto(historyUrl);
  const readOnlyHistoryCell = historyCell('history-first', historyAmount, historyViewer);
  await readOnlyHistoryCell.press('ControlOrMeta+z');
  await readOnlyHistoryCell.press('ControlOrMeta+Shift+z');
  assert.equal(await readOnlyHistoryCell.getAttribute('aria-readonly'), 'true');
  assert.deepEqual(viewerHistoryWrites, []);
  const deniedHistoryResponse = await historyViewer.request.post(historyMutationUrl, {
    headers: { 'X-Workspace-Id': workspace.id }, data: { ...deniedHistoryCommand, requestId: crypto.randomUUID() },
  });
  assert.equal(deniedHistoryResponse.status(), 403);
  await historyViewer.close();

  stage = 'linked database undo and redo persist in the source without editing the host document';
  const historyHost = await request<Page>(owner, '/api/pages', 'POST', { title: '연결 표 실행 취소 검증', type: 'doc', scope: 'personal' });
  const historyLinkId = crypto.randomUUID();
  await request(owner, `${historyEndpoint}/linked`, 'POST', {
    id: historyLinkId, pageId: historyHost.id, view: { ...(await historyData()).views[0], id: historyLinkId },
  });
  const readHistoryHost = () => request<{ content: string }>(owner, `/api/pages/${historyHost.id}`);
  const originalHistoryHostContent = (await readHistoryHost()).content;
  assert.ok(originalHistoryHostContent.includes(historyLinkId));
  await current.goto(`${origin}/${historyHost.id}`);
  const linkedHistoryStart = clipboardCell('history-first', historyAmount, linkedClipboardGrid(current));
  await linkedHistoryStart.focus();
  const linkedHistoryId = trackedHistory(await committedHistory('row.paste', () => dispatchClipboard(linkedHistoryStart, 'paste', {
    'text/plain': '90\t연결 표 첫 메모\n0\t연결 표 둘째 메모',
  })));
  await linkedHistoryStart.getByText('90', { exact: true }).waitFor();
  await historyShortcut(linkedHistoryId, 'undo', linkedHistoryStart);
  await linkedHistoryStart.getByText('560', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [560, 77, 77, 0]);
  await historyShortcut(linkedHistoryId, 'redo', linkedHistoryStart);
  await linkedHistoryStart.getByText('90', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [90, 0, 77, 0]);
  assert.equal(new URL(current.url()).pathname, `/${historyHost.id}`);
  assert.equal((await readHistoryHost()).content, originalHistoryHostContent);
  console.log('Verified: database cell undo and redo preserve native input, typed bulk edits, appended row IDs, linked source scope, and concurrent edits');

  stage = 'database page actions offer a separate keyboard menu and copy the canonical page link';
  const pageActionTrigger = (tablePage = current) => tablePage.locator('button[data-page-action-menu-trigger]');
  const databasePageActionMenu = current.locator('[data-page-action-menu]:popover-open');
  const databasePageAction = (action: string, tablePage = current) => tablePage.locator(`[data-page-action="${action}"]`);
  const linked = current.locator('.quilt-linked-database');
  await linked.locator('[data-linked-sidebar-pin-menu] [data-page-action-menu-trigger]').waitFor();
  assert.equal(await linked.locator('[data-page-action="copy-link"], [data-page-action="export"]').count(), 0);
  const pageActionView = { ...(await historyData()).views[0], id: 'page-action-view', name: '페이지 메뉴 검증 보기' };
  await mutate({ type: 'view.add', view: pageActionView }, historySource.id);
  const pageActionUrl = `${historyUrl}?view=${pageActionView.id}`;
  await current.goto(pageActionUrl);
  const copyPageAction = databasePageAction('copy-link');
  const openDatabasePageActions = async () => {
    await pageActionTrigger().click();
    await copyPageAction.waitFor();
  };
  await pageActionTrigger().press('Enter');
  await copyPageAction.waitFor();
  assert.equal(await current.locator('.qdb-toolbar [data-page-action-menu-trigger]').count(), 0);
  const menuFocus = () => current.evaluate(() => document.activeElement?.getAttribute('data-page-action'));
  await current.keyboard.press('Home');
  const firstPageAction = await menuFocus();
  assert.ok(firstPageAction);
  await current.keyboard.press('End');
  const lastPageAction = await menuFocus();
  assert.ok(lastPageAction && lastPageAction !== firstPageAction);
  await current.keyboard.press('Home');
  assert.equal(await menuFocus(), firstPageAction);
  await current.keyboard.press('ArrowDown');
  assert.notEqual(await menuFocus(), firstPageAction);
  await current.keyboard.press('Escape');
  await copyPageAction.waitFor({ state: 'hidden' });
  await pageActionTrigger().and(current.locator(':focus')).waitFor();
  await pageActionTrigger().press('ArrowUp');
  await copyPageAction.waitFor();
  assert.equal(await menuFocus(), lastPageAction);
  await current.mouse.click(500, 610);
  await copyPageAction.waitFor({ state: 'hidden' });

  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await current.bringToFront();
  await openDatabasePageActions();
  await current.evaluate(() => navigator.clipboard.writeText('page clipboard pending'));
  await copyPageAction.click();
  await current.waitForFunction(async (url) => await navigator.clipboard.readText() === url, historyUrl);
  assert.equal(current.url(), pageActionUrl);
  await copyPageAction.waitFor({ state: 'hidden' });

  await current.setViewportSize({ width: 390, height: 844 });
  await openDatabasePageActions();
  const compactMenuFits = await databasePageActionMenu.evaluate((menu) => {
    const bounds = menu.getBoundingClientRect();
    return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  });
  assert.equal(compactMenuFits, true);
  await screenshot('database-page-actions-compact');
  await current.keyboard.press('Escape');
  await copyPageAction.waitFor({ state: 'hidden' });
  await current.setViewportSize({ width: 1910, height: 1080 });

  stage = 'page-action favorites persist and menu undo shares keyboard history';
  const favorites = () => request<{ favorites: string[] }>(owner, '/api/favorites');
  const sidebarFavorite = current.locator('.sidebar-section')
    .filter({ has: current.getByText(t('sidebar.favorites'), { exact: true }) })
    .locator(`a[href="/${historySource.id}"]`);
  const togglePageFavorite = async () => {
    await openDatabasePageActions();
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === `${origin}/api/favorites/${historySource.id}` && entry.request().method() === 'PUT'),
      databasePageAction('favorite').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    await copyPageAction.waitFor({ state: 'hidden' });
  };
  assert.equal((await favorites()).favorites.includes(historySource.id), false);
  await togglePageFavorite();
  assert.equal((await favorites()).favorites.includes(historySource.id), true);
  await sidebarFavorite.waitFor();
  await current.reload();
  await sidebarFavorite.waitFor();
  await togglePageFavorite();
  await sidebarFavorite.waitFor({ state: 'hidden' });
  assert.equal((await favorites()).favorites.includes(historySource.id), false);

  const editPageActionCell = async (value: number) => {
    await firstHistoryCell.press('F2');
    await historyInput.fill(String(value));
    const tracked = trackedHistory(await committedHistory('row.update', () => historyInput.press('Enter')));
    await firstHistoryCell.getByText(String(value), { exact: true }).waitFor();
    return tracked;
  };
  const menuUndoId = await editPageActionCell(92);
  await firstHistoryCell.focus();
  await openDatabasePageActions();
  await screenshot('database-page-actions');
  const pageMenuUndo = await committedHistory('row.history', () => databasePageAction('undo').click());
  assert.equal(pageMenuUndo.action.direction, 'undo');
  assert.equal(pageMenuUndo.action.historyId, menuUndoId);
  assert.deepEqual(pageMenuUndo.data.rowHistory, { id: menuUndoId, state: 'undone', changed: true });
  await firstHistoryCell.getByText('90', { exact: true }).waitFor();
  await firstHistoryCell.and(current.locator(':focus')).waitFor();
  const pageMenuRedo = await committedHistory('row.history', () => current.keyboard.press('ControlOrMeta+Shift+z'));
  assert.equal(pageMenuRedo.action.direction, 'redo');
  assert.equal(pageMenuRedo.action.historyId, menuUndoId);
  await firstHistoryCell.getByText('92', { exact: true }).waitFor();
  assert.deepEqual(await historyAmounts(), [92, 0, 77, 0]);

  stage = 'page actions preserve editable cells under structure lock and open page history';
  const setPageActionLock = async (locked: boolean) => {
    await openDatabasePageActions();
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === historyMutationUrl && entry.request().method() === 'POST' &&
        entry.request().postDataJSON()?.type === 'database.lock'),
      databasePageAction('lock-database').click(),
    ]);
    assert.equal(response.ok(), true, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { type: 'database.lock', scope: 'everyone', locked });
    await copyPageAction.waitFor({ state: 'hidden' });
  };
  await setPageActionLock(true);
  await current.getByRole('button', { name: t('dbx.addProperty'), exact: true }).waitFor({ state: 'hidden' });
  assert.ok((await historyData()).structureLock);
  await editPageActionCell(94);
  assert.deepEqual(await historyAmounts(), [94, 0, 77, 0]);
  await setPageActionLock(false);
  await current.getByRole('button', { name: t('dbx.addProperty'), exact: true }).waitFor();
  assert.equal((await historyData()).structureLock, undefined);

  await openDatabasePageActions();
  const [pageHistoryResponse] = await Promise.all([
    current.waitForResponse((entry) => new URL(entry.url()).pathname === `/api/history/${historySource.id}` && entry.request().method() === 'GET'),
    databasePageAction('history').click(),
  ]);
  assert.equal(pageHistoryResponse.ok(), true, await pageHistoryResponse.text());
  const databasePageHistory = current.locator('dialog.document-history-dialog[open]');
  await databasePageHistory.getByRole('heading', { name: t('history.title'), exact: true }).waitFor();
  await databasePageHistory.getByRole('button', { name: t('history.close'), exact: true }).click();
  await databasePageHistory.waitFor({ state: 'hidden' });
  assert.equal(current.url(), pageActionUrl);

  stage = 'a view-only database page offers personal utilities without edit actions';
  const pageActionViewer = await viewer.newPage();
  pageActionViewer.setDefaultTimeout(15000);
  pageActionViewer.on('pageerror', (error) => errors.push(error.message));
  await pageActionViewer.goto(pageActionUrl);
  await pageActionTrigger(pageActionViewer).click();
  await databasePageAction('copy-link', pageActionViewer).waitFor();
  await databasePageAction('favorite', pageActionViewer).waitFor();
  for (const action of ['undo', 'lock-database', 'history', 'move', 'trash', 'duplicate', 'duplicate-with-content', 'duplicate-without-content'])
    assert.equal(await databasePageAction(action, pageActionViewer).count(), 0);
  await pageActionViewer.keyboard.press('Escape');
  const deniedPageLock = await pageActionViewer.request.post(historyMutationUrl, {
    headers: { 'X-Workspace-Id': workspace.id }, data: { type: 'database.lock', scope: 'everyone', locked: true },
  });
  assert.equal(deniedPageLock.status(), 403);
  await grantHistorySource('edit');
  await pageActionViewer.reload();
  await pageActionTrigger(pageActionViewer).click();
  await databasePageAction('history', pageActionViewer).waitFor();
  assert.equal(await databasePageAction('move', pageActionViewer).count(), 0);
  await grantHistorySource('view');
  await request(owner, `/api/pages/${historyHost.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'view' });
  await pageActionViewer.goto(`${origin}/${historyHost.id}`);
  const viewerLinkedActionCell = clipboardCell('history-first', historyAmount, linkedClipboardGrid(pageActionViewer));
  await viewerLinkedActionCell.waitFor();
  assert.equal(await viewerLinkedActionCell.getAttribute('aria-readonly'), 'true');
  const viewerLinked = pageActionViewer.locator('.quilt-linked-database');
  await viewerLinked.locator('[data-linked-sidebar-pin-menu] [data-page-action-menu-trigger]').waitFor();
  assert.equal(await viewerLinked.locator('[data-row-move-action], [data-table-bulk-move], [data-page-action="export"]').count(), 0);
  await pageActionViewer.close();

  stage = 'database page duplication copies the configured views with or without row content';
  const { pageId: preservedHistoryRowId } = await request<{ pageId: string }>(owner, `${historyEndpoint}/row/history-first/page`);
  const materializedHistoryBody = '데이터베이스에서 복제할 실제 행 문서 본문';
  await request(owner, `/api/pages/${preservedHistoryRowId}/content`, 'PUT', { content: materializedHistoryBody });
  const sourceBeforeDuplicate = await historyData();
  const duplicateDatabaseUrl = `${origin}${historyEndpoint}/duplicate`;
  const databaseDuplicateRequests: Array<{ withContent: boolean; requestId: string }> = [];
  current.on('request', (entry) => {
    if (entry.url() === duplicateDatabaseUrl && entry.method() === 'POST') databaseDuplicateRequests.push(entry.postDataJSON());
  });
  const duplicateDatabaseDialog = current.locator('dialog[data-database-page-action-dialog="duplicate"][open]');
  const openPageDuplicate = async () => {
    await openDatabasePageActions();
    await databasePageAction('duplicate').click();
    await duplicateDatabaseDialog.waitFor();
  };
  await openPageDuplicate();
  await current.keyboard.press('Escape');
  await duplicateDatabaseDialog.waitFor({ state: 'hidden' });
  assert.equal(databaseDuplicateRequests.length, 0);
  const duplicateDatabase = async (withContent: boolean) => {
    await openPageDuplicate();
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === duplicateDatabaseUrl && entry.request().method() === 'POST'),
      duplicateDatabaseDialog.locator(`[data-page-action="duplicate-${withContent ? 'with' : 'without'}-content"]`).click(),
    ]);
    assert.equal(response.status(), 201, await response.text());
    const copiedPage = await response.json() as Page;
    assert.notEqual(copiedPage.id, historySource.id);
    assert.equal(copiedPage.type, 'database');
    assert.equal(copiedPage.workspaceId, historySource.workspaceId);
    await current.waitForURL(`${origin}/${copiedPage.id}`);
    await current.locator('.qdb-table').waitFor();
    const copy = await request<DbData>(owner, `/api/database/${copiedPage.id}`);
    assert.deepEqual(copy.schema, sourceBeforeDuplicate.schema);
    assert.deepEqual(copy.views, sourceBeforeDuplicate.views);
    return { page: copiedPage, data: copy };
  };
  const copiedDatabase = await duplicateDatabase(true);
  assert.deepEqual(copiedDatabase.data.rows.map(({ id, cells }) => ({ id, cells })),
    sourceBeforeDuplicate.rows.map(({ id, cells }) => ({ id, cells })));
  const copiedRowPageId = copiedDatabase.data.rows.find(({ id }) => id === 'history-first')?.pageId;
  assert.ok(copiedRowPageId && copiedRowPageId !== preservedHistoryRowId);
  const copiedRowDocument = await request<Page & { content: string }>(owner, `/api/pages/${copiedRowPageId}`);
  assert.equal(copiedRowDocument.parentId, copiedDatabase.page.id);
  assert.equal(copiedRowDocument.content, materializedHistoryBody);
  assert.equal(copiedDatabase.data.rows.find(({ id }) => id === 'history-second')?.pageId, undefined);
  await current.goto(pageActionUrl);
  const schemaOnlyDatabase = await duplicateDatabase(false);
  assert.notEqual(schemaOnlyDatabase.page.id, copiedDatabase.page.id);
  assert.deepEqual(schemaOnlyDatabase.data.rows, []);
  assert.deepEqual(databaseDuplicateRequests.map(({ withContent }) => withContent), [true, false]);
  assert.ok(databaseDuplicateRequests.every(({ requestId }) => requestId));
  assert.notEqual(databaseDuplicateRequests[0].requestId, databaseDuplicateRequests[1].requestId);
  assert.deepEqual((await historyData()).rows, sourceBeforeDuplicate.rows);
  await current.goto(pageActionUrl);

  stage = 'database Move to finds an eligible destination and preserves the live page, view, and rows';
  const createMoveDocument = (actor: BrowserContext, title: string, parentId: string | null = null) =>
    request<Page>(actor, '/api/pages', 'POST', { title, type: 'doc', scope: 'personal', parentId });
  const moveParent = await createMoveDocument(owner, '이동 경로 상위 문서');
  const moveDestination = await createMoveDocument(owner, '자료 보관 작업실', moveParent.id);
  const unavailableMoveDestination = await createMoveDocument(viewer, '다른 사용자의 비공개 목적지');
  const beforePageMove = await historyData();
  const moveRequestUrl = `${origin}${historyEndpoint}/move`;
  const moveWrites: Array<string | null> = [];
  current.on('request', (entry) => {
    if (entry.url() === moveRequestUrl && entry.method() === 'POST') moveWrites.push(entry.postDataJSON().parentId);
  });
  const moveDatabaseDialog = current.locator('dialog[data-database-move-dialog][open]');
  const moveSearch = moveDatabaseDialog.locator('input[data-database-move-search]');
  const moveOption = (id: string) => moveDatabaseDialog.locator(`[role="option"][data-database-move-destination="${id}"]`);
  const openDatabaseMove = async () => {
    await openDatabasePageActions();
    await databasePageAction('move').click();
    await moveSearch.and(current.locator(':focus')).waitFor();
  };
  const assertCenteredPageDialog = async (modal: ReturnType<BrowserPage['locator']>) => {
    const fitsViewport = await modal.evaluate((dialog) => {
      const bounds = dialog.getBoundingClientRect();
      return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight &&
        Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2) < 8 &&
        Math.abs(bounds.top + bounds.height / 2 - innerHeight / 2) < 8;
    });
    assert.equal(fitsViewport, true, 'Page dialog should be centered inside the viewport');
  };
  const readMovedDatabasePage = () => request<Page>(owner, `/api/pages/${historySource.id}`);
  const moveDatabase = async (parentId: string | null, confirm: () => Promise<void>) => {
    const [response] = await Promise.all([
      current.waitForResponse((entry) => entry.url() === moveRequestUrl && entry.request().method() === 'POST'),
      confirm(),
    ]);
    assert.equal(response.status(), 200, await response.text());
    assert.deepEqual(response.request().postDataJSON(), { parentId });
    const movedPage = await response.json() as Page;
    assert.equal(movedPage.id, historySource.id);
    assert.equal(movedPage.workspaceId, historySource.workspaceId);
    assert.equal(movedPage.parentId, parentId);
    await moveDatabaseDialog.waitFor({ state: 'hidden' });
    assert.equal(current.url(), pageActionUrl);
    assert.equal((await readMovedDatabasePage()).parentId, parentId);
  };
  const pageMoveBreadcrumb = current.locator('.document-topbar-breadcrumb');
  const personalPageTree = current.locator('.sidebar-section')
    .filter({ has: current.getByText(t('sidebar.personalPages'), { exact: true }) }).locator(':scope > ul');
  const sourcePageLink = `a.nav-row-link[href="/${historySource.id}"]`;
  const sourceAtRoot = personalPageTree.locator(`:scope > li > .nav-row > ${sourcePageLink}`);
  const sourceInDestination = personalPageTree.locator(`li:has(> .nav-row > a.nav-row-link[href="/${moveDestination.id}"])`)
    .locator(`:scope > ul > li > .nav-row > ${sourcePageLink}`);

  await openDatabaseMove();
  await moveOption(moveDestination.id).waitFor();
  for (const id of [historySource.id, preservedHistoryRowId, copiedDatabase.page.id, unavailableMoveDestination.id, 'root'])
    assert.equal(await moveOption(id).count(), 0);
  await moveSearch.fill(unavailableMoveDestination.title);
  await moveDatabaseDialog.getByRole('status').getByText(t('search.noResults'), { exact: true }).waitFor();
  assert.equal(await moveDatabaseDialog.getByRole('option').count(), 0);
  await current.keyboard.press('Escape');
  await moveDatabaseDialog.waitFor({ state: 'hidden' });
  await pageActionTrigger().and(current.locator(':focus')).waitFor();
  assert.equal(moveWrites.length, 0);
  assert.equal((await readMovedDatabasePage()).parentId, null);

  await openDatabaseMove();
  await moveSearch.fill('보관 작업실');
  const selectedDestination = moveOption(moveDestination.id);
  await selectedDestination.waitFor();
  await moveOption(moveParent.id).waitFor({ state: 'hidden' });
  await moveSearch.press('ArrowDown');
  assert.equal(await selectedDestination.getAttribute('aria-selected'), 'true');
  await assertCenteredPageDialog(moveDatabaseDialog);
  await screenshot('database-page-move-destination');
  await moveDatabase(moveDestination.id, () => moveSearch.press('Enter'));
  await pageMoveBreadcrumb.locator(`a[href="/${moveDestination.id}"]`).waitFor();
  assert.deepEqual(await pageMoveBreadcrumb.locator('a.bc-link').evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
    [`/${moveParent.id}`, `/${moveDestination.id}`]);
  await sourceInDestination.waitFor();
  assert.equal(await sourceAtRoot.count(), 0);
  await current.reload();
  await firstHistoryCell.getByText('94', { exact: true }).waitFor();
  await current.getByRole('tab', { name: pageActionView.name, exact: true }).and(current.locator('[aria-selected="true"]')).waitFor();
  await sourceInDestination.waitFor();
  const afterPageMove = await historyData();
  assert.deepEqual(afterPageMove.rows, beforePageMove.rows);
  assert.deepEqual(afterPageMove.views, beforePageMove.views);
  const movedRowDocument = await request<Page & { content: string }>(owner, `/api/pages/${preservedHistoryRowId}`);
  assert.equal(movedRowDocument.parentId, historySource.id);
  assert.equal(movedRowDocument.content, materializedHistoryBody);

  await openDatabaseMove();
  await moveOption('root').waitFor();
  assert.equal(await moveOption(moveDestination.id).count(), 0);
  await moveDatabase(null, () => moveOption('root').click());
  await sourceAtRoot.waitFor();
  await pageMoveBreadcrumb.locator(`a[href="/${moveDestination.id}"]`).waitFor({ state: 'hidden' });
  assert.equal(await sourceInDestination.count(), 0);
  const restoredMoveData = await historyData();
  assert.deepEqual(restoredMoveData.rows, beforePageMove.rows);
  assert.deepEqual(restoredMoveData.views, beforePageMove.views);

  await current.setViewportSize({ width: 390, height: 844 });
  await openDatabaseMove();
  await moveOption(moveDestination.id).waitFor();
  await assertCenteredPageDialog(moveDatabaseDialog);
  await screenshot('database-page-move-compact');
  await moveSearch.press('Escape');
  await moveDatabaseDialog.waitFor({ state: 'hidden' });
  await current.setViewportSize({ width: 1910, height: 1080 });
  assert.deepEqual(moveWrites, [moveDestination.id, null]);
  console.log('Verified: searchable database Move to changes the breadcrumb and sidebar while keeping the page URL, rows, and saved views intact');

  stage = 'database Markdown and CSV export respects the current and default views';
  const exportText: DbProperty = { id: 'export-text', name: '내보내기 기록', type: 'text' };
  const materializedExportText = '첫 "인용", 기록\n다음 줄';
  const lazyExportText = '한글, 메모';
  const defaultOnlyRowTitle = '기본 보기에만 있는 항목';
  const defaultOnlyBody = '기본 보기에서만 내보낼 실제 행 문서 본문';
  await mutate({ type: 'property.add', property: exportText }, historySource.id);
  await mutate({ type: 'row.update', id: 'history-first', cells: { [exportText.id]: materializedExportText } }, historySource.id);
  await mutate({ type: 'row.update', id: 'history-last', cells: { [exportText.id]: lazyExportText } }, historySource.id);
  await mutate({ type: 'row.update', id: pastedHistoryRowId, cells: { title: defaultOnlyRowTitle } }, historySource.id);
  const { pageId: defaultOnlyPageId } = await request<{ pageId: string }>(owner, `${historyEndpoint}/row/history-second/page`);
  await request(owner, `/api/pages/${defaultOnlyPageId}/content`, 'PUT', { content: JSON.stringify([{
    id: 'export-body-paragraph', type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text: defaultOnlyBody, styles: { bold: true } }],
  }]) });
  await mutate({ type: 'view.update', id: pageActionView.id, patch: {
    filters: [{ id: 'export-view-filter', propertyId: historyAmount.id, operator: 'gte', value: 77 }],
    sorts: [{ propertyId: historyAmount.id, direction: 'asc' }],
    hiddenProperties: [historyAmount.id],
    propertyOrder: ['title', exportText.id, historyMemo.id, historyAmount.id],
  } }, historySource.id);
  const sourceBeforeExport = await historyData();
  await current.reload();
  await clipboardCell('history-last', exportText).getByText(lazyExportText, { exact: true }).waitFor();
  assert.deepEqual(await current.locator('.qdb-table tr[data-row-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-row-id'))),
    ['history-last', 'history-first']);

  const readExportZip = (path: string) => {
    const zip = readFileSync(path);
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(end >= 0, 'ZIP end of central directory is missing');
    let offset = zip.readUInt32LE(end + 16);
    const entries = new Map<string, Buffer>();
    for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
      assert.equal(zip.readUInt32LE(offset), 0x02014b50);
      const method = zip.readUInt16LE(offset + 10);
      const nameLength = zip.readUInt16LE(offset + 28);
      const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
      const entryOffset = zip.readUInt32LE(offset + 42);
      assert.equal(zip.readUInt32LE(entryOffset), 0x04034b50);
      const start = entryOffset + 30 + zip.readUInt16LE(entryOffset + 26) + zip.readUInt16LE(entryOffset + 28);
      const data = zip.subarray(start, start + zip.readUInt32LE(offset + 20));
      assert.ok(method === 0 || method === 8);
      const contents = method === 0 ? data : inflateRawSync(data);
      assert.equal(contents.length, zip.readUInt32LE(offset + 24));
      assert.equal(entries.has(name), false, `Duplicate ZIP entry ${name}`);
      entries.set(name, contents);
      offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    }
    return entries;
  };
  const csvRows = (bytes: Buffer | undefined) => {
    assert.ok(bytes);
    assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf');
    const text = bytes.toString('utf8', 3);
    const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|$)/gy;
    const rows: string[][] = [];
    let row: string[] = [];
    while (field.lastIndex < text.length) {
      const match = field.exec(text);
      assert.ok(match, 'Invalid CSV value');
      row.push(match[1]?.replaceAll('""', '"') ?? match[2]);
      if (match[3] !== ',') {
        rows.push(row);
        row = [];
      }
    }
    assert.deepEqual(row, []);
    return rows;
  };
  const exportDialogFor = (tablePage = current) => tablePage.locator('dialog[data-database-export-dialog][open]');
  const databaseExportDialog = exportDialogFor();
  const databaseExportFormat = databaseExportDialog.locator('select[data-database-export-format]');
  const databaseExportContent = databaseExportDialog.locator('select[data-database-export-content]');
  const databaseExportScope = databaseExportDialog.locator('select[data-database-export-scope]');
  const exportComments = databaseExportDialog.locator('input[data-database-export-comments]');
  const exportSubpages = databaseExportDialog.locator('input[data-database-export-subpages]');
  const exportFolders = databaseExportDialog.locator('input[data-database-export-folders]');
  const openDatabaseExport = async (tablePage = current) => {
    await pageActionTrigger(tablePage).click();
    await databasePageAction('export', tablePage).click();
    const dialog = exportDialogFor(tablePage);
    await dialog.waitFor();
    await assertCenteredPageDialog(dialog);
  };
  const downloadExportFile = async (filename: string, tablePage = current) => {
    const dialog = exportDialogFor(tablePage);
    const [download] = await Promise.all([
      tablePage.waitForEvent('download'),
      dialog.locator('button[data-database-export-confirm]').click(),
    ]);
    assert.equal(await download.failure(), null);
    assert.equal(download.suggestedFilename(), filename);
    const path = await download.path();
    assert.ok(path);
    await dialog.waitFor({ state: 'hidden' });
    return path;
  };
  const downloadDatabaseExport = async (tablePage = current) =>
    readExportZip(await downloadExportFile(`${historySource.title}.zip`, tablePage));
  const exportCsvName = `${historySource.title}.csv`;
  const expectedCurrentCsv = [
    ['제목', exportText.name, historyMemo.name],
    ['마지막 메모', lazyExportText, '붙여넣은 메모'],
    ['첫 메모', materializedExportText, '연결 표 첫 메모'],
  ];
  await openDatabaseExport();
  assert.equal(await databaseExportFormat.inputValue(), 'markdown');
  assert.equal(await exportComments.isVisible(), false);
  assert.equal(await databaseExportScope.inputValue(), 'current');
  assert.equal(await exportSubpages.isChecked(), false);
  assert.equal(await exportFolders.isEnabled(), false);
  await screenshot('database-export-current-view');
  const currentCsvArchive = await downloadDatabaseExport();
  assert.deepEqual([...currentCsvArchive.keys()], [exportCsvName]);
  assert.deepEqual(csvRows(currentCsvArchive.get(exportCsvName)), expectedCurrentCsv);

  await openDatabaseExport();
  await exportSubpages.check();
  await exportFolders.check();
  const currentWithPages = await downloadDatabaseExport();
  const currentMarkdownFirst = `${historySource.title}/첫 메모.md`;
  const currentMarkdownLast = `${historySource.title}/마지막 메모.md`;
  assert.deepEqual([...currentWithPages.keys()].sort(), [exportCsvName, currentMarkdownFirst, currentMarkdownLast].sort());
  assert.deepEqual(csvRows(currentWithPages.get(exportCsvName)), expectedCurrentCsv);
  assert.ok(currentWithPages.get(currentMarkdownFirst)?.toString('utf8').includes(materializedHistoryBody));
  const lazyRowMarkdown = currentWithPages.get(currentMarkdownLast)?.toString('utf8') ?? '';
  assert.match(lazyRowMarkdown, /^# 마지막 메모\n/);
  assert.ok(lazyRowMarkdown.includes(`${exportText.name}: ${lazyExportText}`));
  for (const excluded of [historyAmount.name, materializedHistoryBody, defaultOnlyBody])
    assert.equal(lazyRowMarkdown.includes(excluded), false);

  await openDatabaseExport();
  await databaseExportScope.selectOption('default');
  await exportSubpages.check();
  await exportFolders.uncheck();
  const defaultWithPages = await downloadDatabaseExport();
  assert.deepEqual([...defaultWithPages.keys()].sort(),
    [exportCsvName, '첫 메모.md', '둘째 메모.md', '마지막 메모.md', `${defaultOnlyRowTitle}.md`].sort());
  assert.deepEqual(csvRows(defaultWithPages.get(exportCsvName)), [
    ['제목', historyAmount.name, historyMemo.name, exportText.name],
    ['첫 메모', '94', '연결 표 첫 메모', materializedExportText],
    ['둘째 메모', '0', '연결 표 둘째 메모', ''],
    ['마지막 메모', '77', '붙여넣은 메모', lazyExportText],
    [defaultOnlyRowTitle, '0', '붙여넣어 새로 만든 행', ''],
  ]);
  assert.ok(defaultWithPages.get('둘째 메모.md')?.toString('utf8').includes(`**${defaultOnlyBody}**`));
  assert.deepEqual((await historyData()).rows, sourceBeforeExport.rows);

  const exportReader = await viewer.newPage();
  exportReader.setDefaultTimeout(15000);
  exportReader.on('pageerror', (error) => errors.push(error.message));
  await exportReader.goto(pageActionUrl);
  assert.equal(await historyCell('history-last', historyMemo, exportReader).getAttribute('aria-readonly'), 'true');
  await openDatabaseExport(exportReader);
  const viewOnlyArchive = await downloadDatabaseExport(exportReader);
  assert.deepEqual([...viewOnlyArchive.keys()], [exportCsvName]);
  assert.deepEqual(csvRows(viewOnlyArchive.get(exportCsvName)), expectedCurrentCsv);
  await exportReader.close();

  await current.setViewportSize({ width: 390, height: 844 });
  await openDatabaseExport();
  await databaseExportFormat.waitFor();
  assert.deepEqual(await databaseExportFormat.locator('option').evaluateAll((options) =>
    options.map((option) => (option as HTMLOptionElement).value).sort()), ['html', 'markdown', 'pdf']);
  await databaseExportFormat.selectOption('html');
  assert.equal(await databaseExportContent.isVisible(), false);
  assert.equal(await exportComments.isVisible(), false);
  assert.equal(await databaseExportScope.isVisible(), false);
  assert.equal(await exportFolders.isVisible(), false);
  await exportSubpages.waitFor();
  await screenshot('database-export-compact');
  await current.keyboard.press('Escape');
  await databaseExportDialog.waitFor({ state: 'hidden' });
  await current.setViewportSize({ width: 1910, height: 1080 });
  console.log('Verified: actual ZIP downloads contain scoped RFC 4180 CSV and the correct materialized and lazy row Markdown');

  stage = 'database HTML export opens offline with scoped rows and relative Korean archive links';
  const htmlLiteral = '<em data-export-literal="cell">태그 그대로</em> & "확인"';
  const nestedHtmlLiteral = '<i data-export-literal="body">문서 태그 그대로</i>';
  const nestedHtmlBody = '오프라인 HTML에 포함할 실제 하위 페이지 본문';
  const htmlAttachment: DbProperty = { id: 'export-html-file', name: '내보내기 첨부', type: 'file' };
  const externalHtmlFile = 'https://example.invalid/linked-image.png';
  const wrappedPdfLink = 'https://example.invalid/long-document';
  const sameLabelPdfLinks = ['https://example.invalid/first-link', 'https://example.invalid/second-link'];
  const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const imageUpload = await owner.request.post(`${origin}/api/upload`, {
    headers: { 'X-Workspace-Id': workspace.id },
    multipart: { file: { name: '한글 첨부.png', mimeType: 'image/png', buffer: fixturePng } },
  });
  assert.equal(imageUpload.ok(), true, await imageUpload.text());
  const { url: uploadedHtmlFile } = await imageUpload.json() as { url: string };
  assert.match(uploadedHtmlFile, /^\/uploads\/[\w-]+\.png$/);
  const nestedHtmlPage = await createMoveDocument(owner, '한글 하위 문서', preservedHistoryRowId);
  const nestedHtmlContent = JSON.stringify([{
    id: 'html-export-child-paragraph', type: 'paragraph', props: {}, children: [],
    content: [
      { type: 'text', text: nestedHtmlBody, styles: { bold: true } },
      { type: 'text', text: ` ${nestedHtmlLiteral} `, styles: {} },
      { type: 'text', text: '일반 링크', styles: { link: 'https://example.invalid/guide' } },
      { type: 'text', text: ' 일반 링크와 다른 텍스트', styles: {} },
      { type: 'text', text: '지원하지 않는 링크', styles: { link: '/help' } },
    ],
  }, {
    id: 'pdf-export-child-wrapped-link', type: 'paragraph', props: {}, children: [],
    content: [
      { type: 'text', text: `링크시작 ${'PDF로 내보낼 긴 한글 링크 '.repeat(12)}링크끝`, styles: { link: wrappedPdfLink } },
    ],
  }, {
    id: 'pdf-export-child-same-link-labels', type: 'paragraph', props: {}, children: [],
    content: [
      { type: 'text', text: ' 같은 이름 ', styles: {} },
      { type: 'text', text: '같은 이름', styles: { link: sameLabelPdfLinks[0] } },
      { type: 'text', text: ' 다음 ', styles: {} },
      { type: 'text', text: '같은 이름', styles: { link: sameLabelPdfLinks[1] } },
    ],
  }]);
  await request(owner, `/api/pages/${nestedHtmlPage.id}/content`, 'PUT', { content: nestedHtmlContent });
  const nestedHtmlDatabase = await request<Page>(owner, '/api/pages', 'POST', {
    title: '한글 하위 데이터베이스', type: 'database', scope: 'personal', parentId: nestedHtmlPage.id,
  });
  const nestedHtmlRowTitle = '하위 표의 실제 항목';
  const nestedHtmlData = await mutate({ type: 'row.add', row: row('export-nested-row', nestedHtmlRowTitle) }, nestedHtmlDatabase.id);
  const nestedHtmlLinkedId = crypto.randomUUID();
  await request(owner, `/api/database/${nestedHtmlDatabase.id}/linked`, 'POST', {
    id: nestedHtmlLinkedId, pageId: nestedHtmlPage.id, view: { ...nestedHtmlData.views[0], id: nestedHtmlLinkedId },
  });
  await mutate({ type: 'property.add', property: htmlAttachment }, historySource.id);
  await mutate({ type: 'row.update', id: 'history-first', cells: {
    [exportText.id]: htmlLiteral, [htmlAttachment.id]: [uploadedHtmlFile, externalHtmlFile],
  } }, historySource.id);
  const sourceBeforeHtmlExport = await historyData();
  await current.reload();
  await clipboardCell('history-first', exportText).getByText(htmlLiteral, { exact: true }).waitFor();
  await openDatabaseExport();
  assert.equal(await databaseExportFormat.inputValue(), 'html');
  assert.equal(await databaseExportScope.inputValue(), 'current');
  assert.equal(await databaseExportContent.inputValue(), 'everything');
  await exportSubpages.check();
  await exportFolders.check();
  await screenshot('database-export-html');
  const htmlArchive = await downloadDatabaseExport();
  const htmlIndex = `${historySource.title}.html`;
  const htmlFirst = `${historySource.title}/첫 메모.html`;
  const htmlLast = `${historySource.title}/마지막 메모.html`;
  const htmlNested = `${historySource.title}/첫 메모/${nestedHtmlPage.title}.html`;
  const htmlNestedDatabase = `${historySource.title}/첫 메모/${nestedHtmlPage.title}/${nestedHtmlDatabase.title}.html`;
  const htmlNestedRow = `${historySource.title}/첫 메모/${nestedHtmlPage.title}/${nestedHtmlDatabase.title}/${nestedHtmlRowTitle}.html`;
  const htmlAssetFiles = [...htmlArchive.keys()].filter((name) => name.startsWith('assets/'));
  assert.equal(htmlAssetFiles.length, 1);
  const htmlPng = htmlAssetFiles[0];
  assert.match(htmlPng, /^assets\/.+\.png$/);
  assert.deepEqual(htmlArchive.get(htmlPng), fixturePng);
  const expectedHtmlPaths = [htmlIndex, htmlFirst, htmlLast, htmlNested, htmlNestedDatabase, htmlNestedRow];
  assert.deepEqual([...htmlArchive.keys()].sort(), [...expectedHtmlPaths, htmlPng].sort());

  await openDatabaseExport();
  await databaseExportContent.selectOption('no_files');
  await exportSubpages.check();
  await exportFolders.check();
  const htmlWithoutFiles = await downloadDatabaseExport();
  assert.deepEqual([...htmlWithoutFiles.keys()].sort(), expectedHtmlPaths.sort());
  assert.deepEqual((await historyData()).rows, sourceBeforeHtmlExport.rows);

  const extractExportArchive = (entries: ReadonlyMap<string, Buffer>) => {
    const extractedDirectory = mkdtempSync(join(directory, 'offline-database-export-'));
    for (const [name, bytes] of entries) {
      const path = resolve(extractedDirectory, name);
      assert.ok(path.startsWith(`${extractedDirectory}${sep}`));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    return (path: string) => pathToFileURL(join(extractedDirectory, path)).href;
  };
  const archiveUrl = extractExportArchive(htmlArchive);
  const offlineArchive = await browser.newContext({ offline: true, locale: 'ko-KR' });
  const offlineRequests: string[] = [];
  await offlineArchive.route(/^https?:\/\//i, (route) => route.abort('internetdisconnected'));
  offlineArchive.on('request', (entry) => {
    if (/^https?:/i.test(entry.url())) offlineRequests.push(entry.url());
  });
  const offlinePage = await offlineArchive.newPage();
  offlinePage.setDefaultTimeout(15000);
  offlinePage.on('pageerror', (error) => errors.push(error.message));
  const followArchiveLink = async (link: ReturnType<BrowserPage['locator']>, path: string, urlForPath = archiveUrl) => {
    const href = await link.getAttribute('href');
    assert.ok(href && !/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href));
    const url = urlForPath(path);
    assert.equal(new URL(href, offlinePage.url()).href, url);
    await Promise.all([offlinePage.waitForURL(url), link.click()]);
  };
  await offlinePage.goto(archiveUrl(htmlIndex));
  assert.equal(new URL(offlinePage.url()).protocol, 'file:');
  const archiveTable = offlinePage.getByRole('table');
  assert.deepEqual(await archiveTable.getByRole('columnheader').allTextContents(), [...expectedCurrentCsv[0], htmlAttachment.name]);
  assert.deepEqual(await archiveTable.locator('tbody tr').evaluateAll((rows) =>
    rows.map((row) => Array.from(row.querySelectorAll('td,th'), (cell) => cell.textContent?.trim()).slice(0, 3))), [
    expectedCurrentCsv[1], ['첫 메모', htmlLiteral, '연결 표 첫 메모'],
  ]);
  assert.equal(await archiveTable.locator('[data-export-literal]').count(), 0);
  assert.equal(await archiveTable.locator(`a[href="${externalHtmlFile}"]`).count(), 1);
  await offlinePage.screenshot({ path: join(root, '.playwright-mcp/database-cells-export-html-offline.png'), fullPage: true });
  await followArchiveLink(archiveTable.locator('a[href^="assets/"]'), htmlPng);
  assert.deepEqual(await offlinePage.locator('img').evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  }), [1, 1]);
  await offlinePage.goBack();
  await followArchiveLink(archiveTable.getByRole('link', { name: '마지막 메모', exact: true }), htmlLast);
  await offlinePage.getByRole('heading', { name: '마지막 메모', exact: true }).waitFor();
  await offlinePage.goBack();
  await followArchiveLink(archiveTable.getByRole('link', { name: '첫 메모', exact: true }), htmlFirst);
  await offlinePage.getByText(materializedHistoryBody, { exact: true }).waitFor();
  await followArchiveLink(offlinePage.getByRole('link', { name: nestedHtmlPage.title, exact: true }), htmlNested);
  await offlinePage.locator('strong').getByText(nestedHtmlBody, { exact: true }).waitFor();
  await offlinePage.getByText(nestedHtmlLiteral, { exact: false }).waitFor();
  assert.equal(await offlinePage.locator('[data-export-literal]').count(), 0);
  assert.equal(await offlinePage.getByRole('link', { name: '일반 링크', exact: true }).getAttribute('href'), 'https://example.invalid/guide');
  assert.equal(await offlinePage.getByRole('link', { name: '지원하지 않는 링크', exact: true }).count(), 0);
  await offlinePage.getByText('지원하지 않는 링크', { exact: false }).waitFor();
  await offlinePage.getByRole('table').getByText(nestedHtmlRowTitle, { exact: true }).waitFor();
  await followArchiveLink(offlinePage.getByRole('link', { name: nestedHtmlDatabase.title, exact: true }), htmlNestedDatabase);
  await followArchiveLink(offlinePage.getByRole('table').getByRole('link', { name: nestedHtmlRowTitle, exact: true }), htmlNestedRow);
  await followArchiveLink(offlinePage.getByRole('navigation').getByRole('link', { name: nestedHtmlDatabase.title, exact: true }), htmlNestedDatabase);
  assert.deepEqual(offlineRequests, []);
  console.log('Verified: downloaded HTML archive opens offline with scoped, escaped cells and navigable relative links to Korean row and nested documents');

  stage = 'optional exported HTML comments preserve context without exporting hidden or filtered discussions';
  const exportCommentBlockId = 'html-export-row-comment-anchor';
  const commentedRowContent = JSON.stringify([{
    id: exportCommentBlockId, type: 'paragraph', props: {}, children: [],
    content: [{ type: 'text', text: materializedHistoryBody, styles: {} }],
  }]);
  await request(owner, `/api/pages/${preservedHistoryRowId}/content`, 'PUT', { content: commentedRowContent });
  const postExportComment = async (actor: BrowserContext, pageId: string,
    text: string, anchor: { blockId?: string; parentId?: string; propertyId?: string } = {}) =>
    (await request<{ comment: Comment }>(actor, `/api/comments/${pageId}`, 'POST', { text, ...anchor })).comment;
  const archivePageDiscussion = await postExportComment(owner, historySource.id, '<em data-export-comment-literal="true">데이터베이스 댓글 원문</em> & 검토');
  const archiveBlockDiscussion = await postExportComment(owner, preservedHistoryRowId, '행의 원래 문단을 가리키는 검토 댓글', { blockId: exportCommentBlockId });
  await request(owner, `/api/pages/${historySource.id}/sharing/people`, 'POST', { email: 'viewer@example.test', permission: 'comment' });
  const archiveBlockReply = await postExportComment(viewer, preservedHistoryRowId, '다른 사용자가 남긴 문단 댓글의 답글', { parentId: archiveBlockDiscussion.id });
  await grantHistorySource('view');
  const resolvedArchiveThread = await request<{ comment: Comment }>(owner,
    `/api/comments/${preservedHistoryRowId}/${archiveBlockDiscussion.id}/resolve`, 'PUT');
  assert.equal(resolvedArchiveThread.comment.resolved, true);
  const visibleArchiveProperty = await postExportComment(owner, preservedHistoryRowId, '표시된 속성에 남긴 공개 범위의 댓글', { propertyId: historyMemo.id });
  const visibleArchiveAttachment = await postExportComment(owner, preservedHistoryRowId, '첨부 파일을 제외해도 남아야 할 댓글', { propertyId: htmlAttachment.id });
  const hiddenArchiveProperty = await postExportComment(owner, preservedHistoryRowId, '숨긴 숫자 속성에만 남긴 댓글', { propertyId: historyAmount.id });
  const hiddenArchiveReply = await postExportComment(owner, preservedHistoryRowId, '숨긴 속성에 달린 답글', { parentId: hiddenArchiveProperty.id });
  const filteredArchiveDiscussion = await postExportComment(owner, defaultOnlyPageId, '현재 보기에서 빠진 항목의 댓글');
  const privateDiscussionSource = await create('연결된 비공개 댓글 원본');
  const privateDiscussionData = await mutate({ type: 'row.add', row: row('private-export-comment-row', '연결된 비공개 항목') }, privateDiscussionSource.id);
  const { pageId: privateDiscussionPageId } = await request<{ pageId: string }>(owner,
    `/api/database/${privateDiscussionSource.id}/row/private-export-comment-row/page`);
  const privateArchiveDiscussion = await postExportComment(owner, privateDiscussionPageId, '연결된 비공개 원본에만 남긴 댓글');
  const privateDiscussionLinkId = crypto.randomUUID();
  await request(owner, `/api/database/${privateDiscussionSource.id}/linked`, 'POST', {
    id: privateDiscussionLinkId, pageId: nestedHtmlPage.id,
    view: { ...privateDiscussionData.views[0], id: privateDiscussionLinkId },
  });
  const privateDiscussionDenied = await viewer.request.get(`${origin}/api/comments/${privateDiscussionPageId}`, {
    headers: { 'X-Workspace-Id': workspace.id },
  });
  assert.ok([403, 404].includes(privateDiscussionDenied.status()));
  const noArchiveComments = [hiddenArchiveProperty.text, hiddenArchiveReply.text, filteredArchiveDiscussion.text, privateArchiveDiscussion.text];
  const readExportDiscussionState = () => Promise.all([
    request<{ comments: Comment[] }>(owner, `/api/comments/${historySource.id}?readState=1`),
    request<{ comments: Comment[] }>(owner, `/api/comments/${preservedHistoryRowId}?readState=1`),
    request<{ comments: Comment[] }>(viewer, `/api/comments/${preservedHistoryRowId}?readState=1`),
    request<{ items: Array<{ commentId?: string | null; read: boolean }> }>(owner, '/api/inbox?status=active'),
  ]);
  const discussionStateBeforeExport = await readExportDiscussionState();
  assert.ok(discussionStateBeforeExport[3].items.some(({ commentId, read }) => commentId === archiveBlockReply.id && !read));
  const plainCommentReads: string[] = [], commentWrites: string[] = [];
  current.on('request', (entry) => {
    const { pathname, search } = new URL(entry.url());
    if (!pathname.startsWith('/api/comments/')) return;
    if (entry.method() !== 'GET') commentWrites.push(pathname);
    else if (!search) plainCommentReads.push(pathname);
  });
  const configureCommentExport = async () => {
    await openDatabaseExport();
    assert.equal(await databaseExportFormat.inputValue(), 'html');
    assert.equal(await exportComments.isChecked(), false);
    await exportSubpages.check();
    await exportFolders.check();
    await databaseExportContent.selectOption('no_files');
  };
  await configureCommentExport();
  const htmlCommentsOff = await downloadDatabaseExport();
  assert.equal(plainCommentReads.length, 0);
  assert.ok([...htmlCommentsOff.values()].every((bytes) => !bytes.toString('utf8').includes('data-export-comments')));

  await configureCommentExport();
  await exportComments.check();
  await screenshot('database-export-html-comments');
  const htmlCommentsOn = await downloadDatabaseExport();
  assert.deepEqual([...htmlCommentsOn.keys()].sort(), [...htmlCommentsOff.keys()].sort());
  assert.ok(plainCommentReads.includes(`/api/comments/${historySource.id}`));
  assert.ok(plainCommentReads.includes(`/api/comments/${preservedHistoryRowId}`));
  assert.equal(plainCommentReads.includes(`/api/comments/${defaultOnlyPageId}`), false);
  assert.equal(plainCommentReads.includes(`/api/comments/${privateDiscussionPageId}`), false);
  for (const bytes of htmlCommentsOn.values())
    for (const excluded of noArchiveComments) assert.equal(bytes.toString('utf8').includes(excluded), false);

  const archiveCommentsUrl = extractExportArchive(htmlCommentsOn);
  await offlinePage.goto(archiveCommentsUrl(htmlIndex));
  const pageExportComments = offlinePage.locator('[data-export-comments] [data-export-comment-group="page"]');
  await pageExportComments.getByText(archivePageDiscussion.text, { exact: true }).waitFor();
  assert.equal(await pageExportComments.locator('[data-export-comment-literal]').count(), 0);
  await followArchiveLink(archiveTable.getByRole('link', { name: '첫 메모', exact: true }), htmlFirst, archiveCommentsUrl);
  const rowExportComments = offlinePage.locator('[data-export-comments]');
  const resolvedBlockArchive = rowExportComments.locator('[data-export-comment-group="inline-resolved"]');
  await resolvedBlockArchive.getByText(archiveBlockDiscussion.text, { exact: true }).waitFor();
  await resolvedBlockArchive.getByText(archiveBlockReply.text, { exact: true }).waitFor();
  assert.equal(await resolvedBlockArchive.locator('[data-export-comment-thread]').count(), 1);
  assert.equal(await resolvedBlockArchive.locator('[data-export-comment-message]').count(), 2);
  const visiblePropertyArchive = rowExportComments.locator('[data-export-comment-group="inline"]');
  await visiblePropertyArchive.getByText(visibleArchiveProperty.text, { exact: true }).waitFor();
  await visiblePropertyArchive.getByText(historyMemo.name, { exact: true }).waitFor();
  await visiblePropertyArchive.getByText(visibleArchiveAttachment.text, { exact: true }).waitFor();
  await visiblePropertyArchive.getByText(htmlAttachment.name, { exact: true }).waitFor();
  const archiveBlockLink = resolvedBlockArchive.locator(`a[href="#${exportCommentBlockId}"]`);
  await Promise.all([offlinePage.waitForURL(`${archiveCommentsUrl(htmlFirst)}#${exportCommentBlockId}`), archiveBlockLink.click()]);
  assert.equal(await offlinePage.locator(':target').textContent(), materializedHistoryBody);
  await offlinePage.screenshot({ path: join(root, '.playwright-mcp/database-cells-export-html-comments-offline.png'), fullPage: true });
  assert.deepEqual(offlineRequests, []);
  await offlineArchive.close();
  assert.deepEqual(commentWrites, []);
  assert.deepEqual(await readExportDiscussionState(), discussionStateBeforeExport);
  console.log('Verified: HTML comment export is opt-in, keeps resolved threads and replies with block navigation, and preserves permissions and read state');

  stage = 'database PDF export downloads searchable multipage A4 and Letter documents';
  const pdfSource = await create('한글 PDF 검증');
  const pdfEndpoint = `/api/database/${pdfSource.id}`;
  const pdfMemo: DbProperty = { id: 'pdf-memo', name: '검증 메모', type: 'text' };
  const pdfHidden: DbProperty = { id: 'pdf-hidden', name: '숨긴 열', type: 'text' };
  const pdfAttachment: DbProperty = { id: 'pdf-file', name: '첨부 파일', type: 'file' };
  for (const property of [pdfMemo, pdfHidden, pdfAttachment]) await mutate({ type: 'property.add', property }, pdfSource.id);
  const pdfHiddenValue = '숨긴 열 값의 출력 검증';
  const pdfRows = Array.from({ length: 76 }, (_, index) => {
    const number = String(index + 1).padStart(3, '0');
    return row(`pdf-${number}`, `${index < 3 ? '기본행' : '현재행'} ${number}`, {
      [pdfMemo.id]: `한글 메모 ${number}`,
      ...(index === 75 ? { [pdfHidden.id]: pdfHiddenValue, [pdfAttachment.id]: [uploadedHtmlFile, externalHtmlFile] } : {}),
    });
  });
  const pdfData = await request<DbData>(owner, pdfEndpoint);
  await request<DbData>(owner, pdfEndpoint, 'PUT', { ...pdfData, rows: pdfRows });
  const pdfCurrentView = { ...pdfData.views[0], id: 'pdf-current-view', name: 'PDF 현재 보기',
    filters: [{ id: 'pdf-current-filter', propertyId: 'title', operator: 'contains' as const, value: '현재행' }],
    sorts: [{ propertyId: 'title', direction: 'desc' as const }], hiddenProperties: [pdfHidden.id],
  };
  await mutate({ type: 'view.add', view: pdfCurrentView }, pdfSource.id);
  await current.goto(`${origin}/${pdfSource.id}?view=${pdfCurrentView.id}`);
  await clipboardCell('pdf-076', pdfMemo).getByText('한글 메모 076', { exact: true }).waitFor();
  assert.equal(await current.locator('.qdb-table tr[data-row-id]').count(), 73);
  assert.equal(await current.locator(`.qdb-table td[data-property-id="${pdfHidden.id}"]`).count(), 0);

  const pdfPageSize = databaseExportDialog.locator('select[data-database-export-page-size]');
  const pdfScale = databaseExportDialog.locator('input[data-database-export-scale]');
  const downloadPdf = async () => {
    const path = await downloadExportFile(`${pdfSource.title}.pdf`);
    assert.equal(readFileSync(path).subarray(0, 5).toString('ascii'), '%PDF-');
    return path;
  };
  await openDatabaseExport();
  await databaseExportFormat.selectOption('pdf');
  assert.equal(await pdfPageSize.inputValue(), 'a4');
  assert.equal(await pdfScale.inputValue(), '100');
  assert.equal(await databaseExportScope.inputValue(), 'current');
  assert.equal(await databaseExportContent.inputValue(), 'everything');
  await exportSubpages.waitFor();
  assert.equal(await exportSubpages.isChecked(), false);
  assert.equal(await exportFolders.isEnabled(), false);
  assert.equal(await exportComments.isVisible(), false);
  await pdfScale.fill('200');
  assert.equal(await databaseExportDialog.locator('[data-database-export-confirm]').isEnabled(), false);
  await pdfScale.fill('100');
  await screenshot('database-export-pdf-settings');
  const currentPdf = await downloadPdf();

  await openDatabaseExport();
  assert.equal(await databaseExportFormat.inputValue(), 'pdf');
  await databaseExportScope.selectOption('default');
  await pdfPageSize.selectOption('letter');
  await databaseExportContent.selectOption('no_files');
  const defaultPdf = await downloadPdf();

  const poppler = (program: 'pdfimages' | 'pdfinfo' | 'pdftotext' | 'pdftoppm', args: string[]) => {
    const result = spawnSync(program, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const currentPdfInfo = poppler('pdfinfo', [currentPdf]);
  const currentPdfText = poppler('pdftotext', ['-layout', '-enc', 'UTF-8', currentPdf, '-']);
  if (currentPdfInfo !== undefined && currentPdfText !== undefined) {
    const verifyPrintedPages = (info: string, text: string, dimensions: [number, number]) => {
      const pageCount = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
      assert.ok(pageCount >= 2, `Expected a multipage export (pdfinfo reports ${pageCount})`);
      const size = /^Page size:\s+([\d.]+) x ([\d.]+) pts/m.exec(info);
      assert.ok(size, 'Exported paper dimensions missing from PDF metadata');
      assert.ok(Math.abs(Number(size[1]) - dimensions[0]) < 0.5 && Math.abs(Number(size[2]) - dimensions[1]) < 0.5);
      const pages = text.split('\f').map((page) => page.replace(/\s+/gu, ' ').trim()).filter(Boolean);
      assert.equal(pages.length, pageCount);
      for (const page of pages) {
        assert.ok(page.includes(pdfSource.title), 'Expected Korean database title on every page');
        assert.ok(page.includes('제목') && page.includes(pdfMemo.name), 'Expected the table header on every page');
      }
      return pages.join(' ');
    };
    const scopedText = verifyPrintedPages(currentPdfInfo, currentPdfText, [595.28, 841.89]);
    assert.deepEqual(scopedText.match(/현재행 \d{3}/g), pdfRows.slice(3).reverse().map(({ cells }) => cells.title));
    assert.ok(scopedText.includes('한글 메모 076') && scopedText.includes('한글 메모 004'));
    for (const excluded of ['기본행 001', pdfHidden.name, pdfHiddenValue]) assert.equal(scopedText.includes(excluded), false);
    const currentPdfLinks = poppler('pdfinfo', ['-url', currentPdf]);
    assert.ok(currentPdfLinks !== undefined);
    assert.ok(currentPdfLinks.includes(new URL(uploadedHtmlFile, origin).href));
    assert.ok(currentPdfLinks.includes(externalHtmlFile));
    const firstPdfPageBoxes = poppler('pdftotext', ['-f', '1', '-l', '1', '-bbox-layout', currentPdf, '-']);
    assert.ok(firstPdfPageBoxes);
    const rightmostColumnStart = Number(/<word xMin="([\d.]+)"[^>]*>\/uploads\//u.exec(firstPdfPageBoxes)?.[1]);
    assert.ok(rightmostColumnStart > 0, 'Expected the linked upload to appear in the rightmost column');
    const fileColumnLines = [...firstPdfPageBoxes.matchAll(/<line xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)"/gu)]
      .filter(([, left, top]) => Number(left) >= rightmostColumnStart && Number(top) < 790);
    assert.ok(fileColumnLines.length >= 3, 'Expected the file column header and wrapped link text');
    for (const [, , , right] of fileColumnLines) {
      assert.ok(Number(right) <= 557.78, `File column text exceeds the printable cell interior at ${right}pt`);
    }

    const defaultPdfInfo = poppler('pdfinfo', [defaultPdf]);
    const defaultPdfText = poppler('pdftotext', ['-layout', '-enc', 'UTF-8', defaultPdf, '-']);
    assert.ok(defaultPdfInfo && defaultPdfText);
    const basicText = verifyPrintedPages(defaultPdfInfo, defaultPdfText, [612, 792]);
    assert.deepEqual(basicText.match(/(?:기본행|현재행) \d{3}/g), pdfRows.map(({ cells }) => cells.title));
    assert.ok(basicText.includes(pdfHidden.name) && basicText.includes(pdfHiddenValue));
    assert.equal(basicText.includes(uploadedHtmlFile.split('/').at(-1)!), false);
    const defaultPdfLinks = poppler('pdfinfo', ['-url', defaultPdf]);
    assert.ok(defaultPdfLinks !== undefined);
    assert.equal(defaultPdfLinks.includes(new URL(uploadedHtmlFile, origin).href), false);
    assert.equal(defaultPdfLinks.includes(externalHtmlFile), false);
    console.log('Verified: Poppler PDF dimensions, repeated table headers, searchable Korean, saved view scope, and file links inside the column');
  } else {
    console.log('Poppler unavailable in this environment: checked the actual browser PDF downloads and their file signatures');
  }
  const pdfArtifact = join(root, '.playwright-mcp/database-cells-database-export-a4.pdf');
  writeFileSync(pdfArtifact, readFileSync(currentPdf));
  poppler('pdftoppm', ['-png', '-scale-to', '1150', pdfArtifact, join(root, '.playwright-mcp/database-cells-database-export-pdf')]);

  await current.setViewportSize({ width: 390, height: 844 });
  await openDatabaseExport();
  assert.equal(await databaseExportFormat.inputValue(), 'pdf');
  await pdfPageSize.waitFor();
  assert.equal(await pdfPageSize.inputValue(), 'letter');
  assert.equal(await pdfScale.isVisible(), false);
  assert.equal(await databaseExportScope.isVisible(), false);
  assert.equal(await databaseExportContent.isVisible(), false);
  await exportSubpages.waitFor();
  assert.equal(await exportSubpages.isChecked(), false);
  assert.equal(await exportFolders.isVisible(), false);
  await screenshot('database-export-pdf-compact');
  await current.keyboard.press('Escape');
  await databaseExportDialog.waitFor({ state: 'hidden' });
  await current.setViewportSize({ width: 1910, height: 1080 });
  await current.goto(pageActionUrl);

  stage = 'database PDF archive contains only visible rows and their accessible nested pages';
  await clipboardCell('history-first', exportText).getByText(htmlLiteral, { exact: true }).waitFor();
  const pdfArchiveRoot = `${historySource.title}.pdf`;
  const pdfArchiveFirst = `${historySource.title}/첫 메모.pdf`;
  const pdfArchiveLast = `${historySource.title}/마지막 메모.pdf`;
  const pdfArchiveNested = `${historySource.title}/첫 메모/${nestedHtmlPage.title}.pdf`;
  const pdfArchiveNestedDb = `${historySource.title}/첫 메모/${nestedHtmlPage.title}/${nestedHtmlDatabase.title}.pdf`;
  const pdfArchiveNestedRow = `${historySource.title}/첫 메모/${nestedHtmlPage.title}/${nestedHtmlDatabase.title}/${nestedHtmlRowTitle}.pdf`;
  const pdfArchiveDocuments = new Map([
    [pdfArchiveRoot, [historySource.title, exportText.name, '첫 메모', '마지막 메모', '태그 그대로']],
    [pdfArchiveFirst, ['첫 메모', materializedHistoryBody, nestedHtmlPage.title]],
    [pdfArchiveLast, ['마지막 메모', lazyExportText]],
    [pdfArchiveNested, [nestedHtmlPage.title, nestedHtmlBody, nestedHtmlDatabase.title, nestedHtmlRowTitle]],
    [pdfArchiveNestedDb, [nestedHtmlDatabase.title, nestedHtmlRowTitle]],
    [pdfArchiveNestedRow, [nestedHtmlRowTitle]],
  ]);
  await openDatabaseExport();
  assert.equal(await databaseExportFormat.inputValue(), 'pdf');
  assert.equal(await databaseExportScope.inputValue(), 'current');
  assert.equal(await databaseExportContent.inputValue(), 'everything');
  assert.equal(await exportSubpages.isChecked(), false);
  await pdfPageSize.selectOption('a4');
  await exportSubpages.check();
  await exportFolders.check();
  await screenshot('database-export-pdf-archive-settings');
  const pdfArchiveDownload = await downloadExportFile(`${historySource.title}.zip`);
  const pdfArchive = readExportZip(pdfArchiveDownload);
  const pdfArchiveAsset = `assets/${uploadedHtmlFile.split('/').at(-1)!}`;
  assert.deepEqual([...pdfArchive.keys()].sort(), [...pdfArchiveDocuments.keys(), pdfArchiveAsset].sort());
  assert.deepEqual(pdfArchive.get(pdfArchiveAsset), fixturePng);
  const pdfArchiveUrl = extractExportArchive(pdfArchive);
  const extractPdfText = (name: string, archivePath = pdfArchiveUrl) =>
    poppler('pdftotext', ['-layout', '-enc', 'UTF-8', fileURLToPath(archivePath(name)), '-'])
    ?.replace(/\s+/gu, ' ').trim();
  for (const [name, phrases] of pdfArchiveDocuments) {
    assert.equal(pdfArchive.get(name)?.subarray(0, 5).toString('ascii'), '%PDF-', name);
    const content = extractPdfText(name);
    if (content === undefined) continue;
    for (const phrase of phrases) assert.ok(content.includes(phrase), `${name} PDF does not contain ${phrase}`);
    for (const excluded of [historyAmount.name, defaultOnlyRowTitle, defaultOnlyBody]) {
      assert.equal(content.includes(excluded), false, `${name} PDF contains ${excluded} outside the saved view`);
    }
  }
  const archiveRootLinks = poppler('pdfinfo', ['-url', fileURLToPath(pdfArchiveUrl(pdfArchiveRoot))]);
  if (archiveRootLinks !== undefined) {
    assert.ok(archiveRootLinks.includes(new URL(uploadedHtmlFile, origin).href));
    assert.ok(archiveRootLinks.includes(externalHtmlFile));
  }
  const archivedRowImages = poppler('pdfimages', ['-list', fileURLToPath(pdfArchiveUrl(pdfArchiveFirst))]);
  if (archivedRowImages !== undefined) assert.match(archivedRowImages, /^\s+1\s+0\s+image\s+1\s+1\s/mu);
  const nestedPdfLinks = poppler('pdfinfo', ['-url', fileURLToPath(pdfArchiveUrl(pdfArchiveNested))]);
  if (nestedPdfLinks !== undefined) {
    const targetUrls = nestedPdfLinks.split('\n').map((line) => line.trim().split(/\s+/u).at(-1));
    const nestedLines = poppler('pdftotext', ['-layout', fileURLToPath(pdfArchiveUrl(pdfArchiveNested)), '-'])?.split('\n');
    assert.ok(nestedLines);
    const firstWrapped = nestedLines.findIndex((line) => line.includes('링크시작'));
    const lastWrapped = nestedLines.findIndex((line) => line.includes('링크끝'));
    assert.ok(firstWrapped >= 0 && lastWrapped > firstWrapped, 'Expected an actual multiline inline link');
    assert.equal(targetUrls.filter((url) => url === wrappedPdfLink).length, lastWrapped - firstWrapped + 1,
      'Every rendered line of an inline link should retain its target');
    for (const url of sameLabelPdfLinks) assert.equal(targetUrls.filter((target) => target === url).length, 1);
  }
  writeFileSync(join(root, '.playwright-mcp/database-cells-database-export-pdf-archive.zip'), readFileSync(pdfArchiveDownload));
  for (const [name, capture] of [[pdfArchiveRoot, 'root'], [pdfArchiveFirst, 'row'], [pdfArchiveNested, 'nested']]) {
    poppler('pdftoppm', ['-png', '-singlefile', '-scale-to', '1150', fileURLToPath(pdfArchiveUrl(name)),
      join(root, `.playwright-mcp/database-cells-database-export-pdf-archive-${capture}`)]);
  }

  const privatePdfSource = await create('비공개 참조 데이터베이스');
  const privatePdfRow = '권한 없는 참조 데이터';
  const privatePdfData = await mutate({ type: 'row.add', row: row('private-pdf-row', privatePdfRow) }, privatePdfSource.id);
  const privatePdfLink = crypto.randomUUID();
  await request(owner, `/api/database/${privatePdfSource.id}/linked`, 'POST', {
    id: privatePdfLink, pageId: nestedHtmlPage.id, view: { ...privatePdfData.views[0], id: privatePdfLink },
  });
  const privatePdfLinkUrl = `${origin}/api/database/linked/${privatePdfLink}?hostPageId=${nestedHtmlPage.id}`;
  const deniedPdfLink = await viewer.request.get(privatePdfLinkUrl, { headers: { 'X-Workspace-Id': workspace.id } });
  assert.ok([403, 404].includes(deniedPdfLink.status()));
  const pdfArchiveReader = await viewer.newPage();
  pdfArchiveReader.setDefaultTimeout(15000);
  pdfArchiveReader.on('pageerror', (error) => errors.push(error.message));
  await pdfArchiveReader.goto(pageActionUrl);
  await clipboardCell('history-first', exportText, pdfArchiveReader.locator('.qdb-table')).getByText(htmlLiteral, { exact: true }).waitFor();
  await openDatabaseExport(pdfArchiveReader);
  const readerExportDialog = exportDialogFor(pdfArchiveReader);
  await readerExportDialog.locator('[data-database-export-format]').selectOption('pdf');
  await readerExportDialog.locator('[data-database-export-content]').selectOption('no_files');
  await readerExportDialog.locator('[data-database-export-subpages]').check();
  await readerExportDialog.locator('[data-database-export-folders]').uncheck();
  const flatPdfArchive = await downloadDatabaseExport(pdfArchiveReader);
  const flatPdfPaths = [...pdfArchiveDocuments.keys()].map((name) => name.split('/').at(-1)!);
  assert.deepEqual([...flatPdfArchive.keys()].sort(), flatPdfPaths.sort());
  const flatArchivePath = extractExportArchive(flatPdfArchive);
  const noFilesRowImages = poppler('pdfimages', ['-list', fileURLToPath(flatArchivePath('첫 메모.pdf'))]);
  if (noFilesRowImages !== undefined) assert.doesNotMatch(noFilesRowImages, /^\s+\d+\s+\d+\s+image\s/mu);
  const flatPdfNestedText = extractPdfText(`${nestedHtmlPage.title}.pdf`, flatArchivePath);
  if (flatPdfNestedText !== undefined) {
    assert.ok(flatPdfNestedText.includes(nestedHtmlBody));
    assert.equal(flatPdfNestedText.includes(privatePdfSource.title), false);
    assert.equal(flatPdfNestedText.includes(privatePdfRow), false);
    const flatRootLinks = poppler('pdfinfo', ['-url', fileURLToPath(flatArchivePath(pdfArchiveRoot))]);
    assert.ok(flatRootLinks !== undefined);
    assert.equal(flatRootLinks.includes(uploadedHtmlFile), false);
    assert.equal(flatRootLinks.includes(externalHtmlFile), false);
  }
  await pdfArchiveReader.close();
  console.log('Verified: PDF archive includes searchable scoped rows, nested documents and databases, and respects folder, file and access controls');

  stage = 'page action Trash waits for confirmation and restores the database with its original rows';
  const beforePageTrash = await historyData();
  assert.equal(beforePageTrash.rows[0].pageId, preservedHistoryRowId);
  const historySourcePagePath = `/api/pages/${historySource.id}`;
  const pageTrashRequests: string[] = [];
  current.on('request', (entry) => {
    if (entry.url() === `${origin}${historySourcePagePath}` && entry.method() === 'DELETE') pageTrashRequests.push(entry.url());
  });
  const pageTrashDialog = current.locator('dialog[data-database-page-action-dialog="trash"][open]');
  const openPageTrash = async () => {
    await openDatabasePageActions();
    await databasePageAction('trash').click();
    await pageTrashDialog.waitFor();
  };
  await openPageTrash();
  await pageTrashDialog.getByRole('button', { name: t('common.cancel'), exact: true }).click();
  await pageTrashDialog.waitFor({ state: 'hidden' });
  assert.equal(pageTrashRequests.length, 0);
  assert.deepEqual((await historyData()).rows, beforePageTrash.rows);
  await openPageTrash();
  const [trashedDatabasePage] = await Promise.all([
    current.waitForResponse((entry) => entry.url() === `${origin}${historySourcePagePath}` && entry.request().method() === 'DELETE'),
    pageTrashDialog.locator('button[data-confirm-page-trash]').click(),
  ]);
  assert.equal(trashedDatabasePage.ok(), true, await trashedDatabasePage.text());
  assert.equal(pageTrashRequests.length, 1);
  await pageTrashDialog.waitFor({ state: 'hidden' });
  await current.waitForURL(`${origin}/`);
  const trash = await openTrashPopup();
  const trashedPage = trashEntry(trash, historySource.title);
  const [restoredDatabasePage] = await Promise.all([
    current.waitForResponse((entry) => entry.request().method() === 'POST' && /\/api\/trash\/[^/]+\/restore$/.test(entry.url())),
    trashedPage.getByRole('button', { name: t('trash.restore'), exact: true }).click(),
  ]);
  assert.equal(restoredDatabasePage.ok(), true, await restoredDatabasePage.text());
  assert.equal((await restoredDatabasePage.json() as { page: Page }).page.id, historySource.id);
  await current.waitForURL(`${origin}/${historySource.id}`);
  await current.goto(pageActionUrl);
  await clipboardCell('history-last', exportText).getByText(lazyExportText, { exact: true }).waitFor();
  const restoredDatabaseData = await historyData();
  assert.deepEqual(restoredDatabaseData.rows, beforePageTrash.rows);
  assert.deepEqual(restoredDatabaseData.schema, beforePageTrash.schema);
  assert.deepEqual(restoredDatabaseData.views, beforePageTrash.views);
  const restoredRowDocument = await request<Page & { content: string }>(owner, `/api/pages/${preservedHistoryRowId}`);
  assert.equal(restoredRowDocument.id, preservedHistoryRowId);
  assert.equal(restoredRowDocument.content, commentedRowContent);
  console.log('Verified: database page menu keyboard, canonical link, Favorites, shared undo, structure lock, history, permissions, narrow layout, both duplication modes, and reversible Trash');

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
  await openDatabaseSearch();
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
  await open('alpha', 'due');
  const endDate = popup().getByLabel(t('dbx.cell.endDate'), { exact: true });
  await endDate.fill('2026-02-27');
  await popup().getByText(t('dbx.cell.invalidDateRange'), { exact: true }).waitFor();
  assert.equal((await get()).rows.find((row) => row.id === 'alpha')?.cells.due, '2026-03-01');
  await endDate.fill('2026-03-05');
  await waitValue('alpha', 'due', '2026-03-01/2026-03-05');
  await current.keyboard.press('Escape');
  await current.reload();
  await open('alpha', 'due');
  assert.equal(await endDate.inputValue(), '2026-03-05');
  await endDate.fill('');
  await waitValue('alpha', 'due', '2026-03-01');
  await current.keyboard.press('Escape');

  stage = 'outside popup click preserves search focus and popup transition';
  await open('alpha', 'priority');
  await openDatabaseSearch();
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
  const tagSearch = popup().getByRole('combobox');
  await tagSearch.fill('프런트');
  await tagSearch.press('Enter');
  assert.equal(await popup().getByRole('option', { name: '프런트엔드', exact: true }).getAttribute('aria-selected'), 'true');
  await popup().getByRole('button', { name: t('dbx.cell.removeOption', { name: '프런트엔드' }), exact: true }).click();
  await waitValue('alpha', 'tags', ['back']);
  await tagSearch.fill('');
  await tagSearch.press('Backspace');
  await waitValue('alpha', 'tags', []);
  await popup().getByRole('option', { name: '백엔드', exact: true }).click();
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
    const creation = mutations.find((action) => action.type === 'property.option.add' && action.option.name === '새 태그');
    assert.ok(creation?.type === 'property.option.add');
    assert.ok(DATABASE_COLORS.some((color) => color === creation.option.color));
    assert.equal(options.find((option) => option.id === optionId)?.color, creation.option.color);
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
  await settings.getByRole('button', { name: t('dbx.viewPanel.propertyVisibility'), exact: true }).click();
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
  const calculate = (name: string) => current.locator('tfoot').getByRole('button', {
    name: t('dbx.calculateProperty', { name }), exact: true,
  });
  const titleCalculate = calculate('제목');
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
  const amountCalculate = calculate('금액');
  await amountCalculate.click();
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
  await amountCalculate.click();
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
