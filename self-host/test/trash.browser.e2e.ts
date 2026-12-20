import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type BrowserContext, type Locator } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import type { DbData } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const messages = JSON.parse(readFileSync(join(root, 'client/src/i18n/locales/ko.json'), 'utf8')) as Record<string, string>;
const t = (key: string) => messages[key] ?? key;
const directory = mkdtempSync(join(tmpdir(), 'quilt-trash-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','소유자','owner@example.test',1,1,1),
  ('editor','editor','공동 작성자','editor@example.test',1,1,1),
  ('guest','guest','게스트','guest@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '휴지통 검증 워크스페이스');
const second = await createWorkspace(database.binding(), 'owner', '휴지통 격리 워크스페이스');
database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'editor','member',1)").run(workspace.id);
database.sqlite.prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,'editor',1)").run(workspace.defaultTeamId);
const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'trash-browser-fixture-session-secret-at-least-32', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
const errors: string[] = [];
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
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1360, height: 960 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, workspaceId }) => {
      localStorage.setItem('quilt.locale', 'ko');
      if (!localStorage.getItem(`quilt.workspace.${id}`)) localStorage.setItem(`quilt.workspace.${id}`, workspaceId);
    }, { id, workspaceId: workspace.id });
    return context;
  };
  const [owner, editor, guest] = await Promise.all([signIn('owner'), signIn('editor'), signIn('guest')]);
  const fetch = (path: string, method = 'GET', data?: unknown, context: BrowserContext = owner, workspaceId = workspace.id) =>
    context.request.fetch(`${origin}${path}`, { method, headers: { 'X-Workspace-Id': workspaceId }, ...(data === undefined ? {} : { data }) });
  const request = async <T>(...args: Parameters<typeof fetch>): Promise<T> => {
    const response = await fetch(...args);
    assert.equal(response.ok(), true, `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const makePage = (title: string, fields: Partial<Page> = {}, workspaceId = workspace.id) => request<Page>('/api/pages', 'POST', {
    title, type: 'doc', scope: 'personal', ...fields,
  }, owner, workspaceId);
  const content = (text: string) => JSON.stringify([{
    id: 'trash-fixture-paragraph', type: 'paragraph', props: {}, children: [], content: [{ type: 'text', text, styles: {} }],
  }]);
  const saveBody = (id: string, text: string, actor = owner) => request(`/api/pages/${id}/content`, 'PUT', { content: content(text) }, actor);

  const personalParent = await makePage('개인 자료 상위 페이지');
  const team = { scope: 'team' as const, teamId: workspace.defaultTeamId };
  const teamParent = await makePage('팀 자료 상위 페이지', team);
  const personalDoc = await makePage('설계 기록 Alpha', { parentId: personalParent.id });
  const teamDoc = await makePage('설계 회의 Beta', { ...team, parentId: teamParent.id });
  const liveDoc = await makePage('공동 편집 기록 Gamma', { ...team, parentId: teamParent.id });
  const docBody = '복원해야 할 개인 문서 본문';
  const teamBody = '공동 작성자가 본문에 남긴 변경 사항';
  const liveBody = '공동 작성자가 실시간 편집기로 저장한 내용';
  await saveBody(personalDoc.id, docBody);
  for (const document of [teamDoc, liveDoc]) {
    await request(`/api/pages/${document.id}/sharing/people`, 'POST', { email: 'editor@example.test', permission: 'edit' });
  }
  await saveBody(teamDoc.id, teamBody, editor);
  stage = 'member saves document content over the collaboration WebSocket';
  const editorPage = await editor.newPage();
  editorPage.setDefaultTimeout(15000);
  editorPage.on('pageerror', (error) => errors.push(error.message));
  await Promise.all([
    editorPage.waitForEvent('websocket', { predicate: (socket) => new URL(socket.url()).pathname === `/api/collaboration/${liveDoc.id}` }),
    editorPage.goto(`${origin}/${liveDoc.id}`),
  ]);
  const savedPresence = editorPage.locator('.document-presence[data-state="saved"]');
  await savedPresence.waitFor();
  await editorPage.locator('.document-page .quilt-editable[contenteditable="true"]').first().click();
  await editorPage.keyboard.insertText(liveBody);
  await editorPage.getByText(liveBody, { exact: true }).waitFor();
  await savedPresence.waitFor();
  const persistedLiveDoc = await request<Page & { content: string }>(`/api/pages/${liveDoc.id}`);
  assert.ok(persistedLiveDoc.content.includes(liveBody));
  await editorPage.close();

  stage = 'member edits a persisted database row';
  const databasePage = await makePage('보관된 진행 작업표', { type: 'database' });
  const databaseApi = `/api/database/${databasePage.id}`;
  const rowTitle = '원본 행과 값';
  const rowValue = '복원할 실제 셀 메모';
  await request(`${databaseApi}/mutate`, 'POST', { type: 'property.add', property: { id: 'notes', type: 'text', name: '메모' } });
  const now = new Date().toISOString();
  await request(`${databaseApi}/mutate`, 'POST', { type: 'row.add', row: {
    id: 'original-row', createdAt: now, updatedAt: now, cells: { title: rowTitle, notes: '공동 작성자가 바꾸기 전 값' },
  } });
  const { pageId: rowPageId } = await request<{ pageId: string }>(`${databaseApi}/row/original-row/page`);
  const rowBody = '저장된 데이터베이스 행 문서 본문';
  await saveBody(rowPageId, rowBody);
  await request(`/api/pages/${databasePage.id}/sharing/people`, 'POST', { email: 'editor@example.test', permission: 'edit' });
  await request(`${databaseApi}/mutate`, 'POST', { type: 'row.update', id: 'original-row', cells: { notes: rowValue } }, editor);
  const sourceDatabase = await request<DbData>(databaseApi);
  assert.equal(sourceDatabase.rows[0]?.updatedBy, 'editor');

  stage = 'owner deletes fixtures with known and legacy authorship';
  const discard = await makePage('영구 삭제 확인 대상');
  await saveBody(discard.id, '이 테스트에서만 영구 삭제하는 본문');
  const unattributed = await makePage('편집자 기록이 없는 예전 문서');
  const otherWorkspace = await makePage('다른 워크스페이스에만 있는 삭제 항목', {}, second.id);
  const clearInitialEditor = database.sqlite.prepare('DELETE FROM page_last_editors WHERE page_id=?');
  for (const legacy of [unattributed, otherWorkspace]) {
    // Simulate content saved before editor attribution was stored.
    assert.equal(clearInitialEditor.run(legacy.id).changes, 1);
  }
  const shared = await makePage('게스트가 접속할 수 있는 문서');
  await request(`/api/pages/${shared.id}/sharing/people`, 'POST', { email: 'guest@example.test', permission: 'view' });
  for (const page of [personalDoc, teamDoc, liveDoc, databasePage, discard, unattributed]) await request(`/api/pages/${page.id}`, 'DELETE');
  await request(`/api/pages/${otherWorkspace.id}`, 'DELETE', undefined, owner, second.id);

  const page = await owner.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  const artifactFolder = join(root, '.playwright-mcp');
  mkdirSync(artifactFolder, { recursive: true });
  const screenshot = (name: string) => page.screenshot({ path: join(artifactFolder, `trash-browser-${name}.png`), fullPage: true });

  const trashUrl = `${origin}/trash`;
  const sidebarTrash = page.locator('.sidebar').getByRole('link', { name: t('sidebar.trash'), exact: true });
  const popup = page.locator('dialog[data-trash-popup][open]');
  const preview = page.locator('[data-trash-preview]');
  const editorFilter = page.locator('[data-trash-filter="editor"]');
  const item = (title: string, scope?: Locator) => (scope ?? page).locator('.trash-item[data-trash-id]').filter({
    has: page.locator('.trash-entry-title').and(page.getByText(title, { exact: true })),
  });
  const itemId = async (title: string) => {
    const id = await item(title).getAttribute('data-trash-id');
    assert.ok(id, `Missing trash entry ID for ${title}`);
    return id;
  };
  const openTrashPopup = async () => {
    await sidebarTrash.click();
    await popup.waitFor();
  };
  const openTrashList = async () => {
    await page.goto(trashUrl);
    await page.locator('.page-title').getByText(t('trash.title'), { exact: true }).waitFor();
  };
  const showAllEditors = async () => {
    await page.locator('.trash-results[aria-busy="false"]').waitFor();
    if (await editorFilter.count()) await editorFilter.selectOption('');
  };
  const openPreview = async (title: string, trashId: string, scope?: Locator) => {
    await item(title, scope).locator('[data-trash-open]').click();
    await page.waitForURL((url) => url.pathname === '/trash' && url.searchParams.get('preview') === trashId);
    await preview.waitFor();
    await popup.waitFor({ state: 'hidden' });
  };
  const restore = async (trashId: string, originalId: string, button: Locator) => {
    const [restored] = await Promise.all([
      page.waitForResponse((entry) => entry.url() === `${origin}/api/trash/${trashId}/restore` && entry.request().method() === 'POST'),
      button.click(),
    ]);
    assert.equal(restored.ok(), true, await restored.text());
    assert.equal((await restored.json() as { page: Page }).page.id, originalId);
    await page.waitForURL(`${origin}/${originalId}`);
  };
  interface ListedTrashItem {
    trashId: string;
    title: string;
    expiresAt: number;
    parentPath?: Array<{ id: string; title: string }>;
    teamspace?: { id: string; name: string };
    lastEditor?: { id: string; name: string };
  }
  const listTrash = (actor = owner, workspaceId = workspace.id) =>
    request<{ items: ListedTrashItem[] }>('/api/trash', 'GET', undefined, actor, workspaceId);
  const archiveSnapshot = (trashId: string) => database.sqlite.prepare(`
    SELECT m.page_id AS pageId, m.deleted_at AS deletedAt, m.trash_expires_at AS overrideAt,
      m.visible_until AS visibleUntil, c.content
    FROM trash_meta m LEFT JOIN trash_content c USING (trash_id) WHERE m.trash_id=?
  `).get(trashId);

  stage = 'sidebar popup, current editor default, search and location filters';
  await page.goto(origin);
  await openTrashPopup();
  assert.equal(new URL(page.url()).pathname, '/');
  await item(personalDoc.title, popup).waitFor();
  const popupEditorFilter = popup.locator('[data-trash-filter="editor"]');
  assert.equal(await popupEditorFilter.inputValue(), 'owner');
  assert.equal(await item(teamDoc.title, popup).count(), 0);
  assert.equal(await item(unattributed.title, popup).count(), 0);
  await popupEditorFilter.selectOption('');
  await item(teamDoc.title, popup).waitFor();
  await item(unattributed.title, popup).waitFor();
  const popupSearch = popup.locator('[data-trash-search]');
  await popupSearch.fill('alpha');
  await item(teamDoc.title, popup).waitFor({ state: 'hidden' });
  await item(personalDoc.title, popup).waitFor();
  assert.equal(await item(databasePage.title, popup).count(), 0);
  await screenshot('search-popup');
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });

  await openTrashList();
  await editorFilter.waitFor();
  assert.equal(await editorFilter.inputValue(), 'owner');
  await showAllEditors();
  const personalTrashId = await itemId(personalDoc.title);
  const teamTrashId = await itemId(teamDoc.title);
  const databaseTrashId = await itemId(databasePage.title);
  const discardTrashId = await itemId(discard.title);
  const { items } = await listTrash();
  const listing = (title: string) => {
    const entry = items.find((item) => item.title === title);
    assert.ok(entry, `Missing Trash metadata for ${title}`);
    return entry;
  };
  const personalEntry = listing(personalDoc.title), teamEntry = listing(teamDoc.title);
  assert.ok(personalEntry.parentPath?.some(({ id, title }) => id === personalParent.id && title === personalParent.title));
  assert.equal(teamEntry.teamspace?.id, workspace.defaultTeamId);
  assert.deepEqual(personalEntry.lastEditor, { id: 'owner', name: '소유자' });
  for (const title of [teamDoc.title, liveDoc.title, databasePage.title, rowTitle]) {
    assert.deepEqual(listing(title).lastEditor, { id: 'editor', name: '공동 작성자' }, title);
  }
  assert.equal(listing(unattributed.title).lastEditor, undefined);
  assert.equal(items.some(({ title }) => title === otherWorkspace.title), false);
  assert.equal(JSON.stringify(items).includes(docBody), false);

  const parentFilter = page.locator('[data-trash-filter="parent"]');
  const teamFilter = page.locator('[data-trash-filter="teamspace"]');
  await parentFilter.selectOption(personalParent.id);
  await item(personalDoc.title).waitFor();
  await item(teamDoc.title).waitFor({ state: 'hidden' });
  assert.equal(await item(databasePage.title).count(), 0);
  await parentFilter.selectOption('');
  await teamFilter.selectOption(workspace.defaultTeamId!);
  await item(teamDoc.title).waitFor();
  await item(personalDoc.title).waitFor({ state: 'hidden' });
  assert.equal(await item(databasePage.title).count(), 0);
  await teamFilter.selectOption('');
  assert.equal(await editorFilter.locator('option[value="editor"]').textContent(), '공동 작성자');
  await editorFilter.selectOption('editor');
  await item(teamDoc.title).waitFor();
  await item(liveDoc.title).waitFor();
  await item(databasePage.title).waitFor();
  await item(rowTitle).waitFor();
  await item(personalDoc.title).waitFor({ state: 'hidden' });
  assert.equal(await item(unattributed.title).count(), 0);
  await screenshot('last-editor-filter');
  await editorFilter.selectOption('');
  await item(unattributed.title).waitFor();
  const fullSearch = page.locator('[data-trash-search]');
  await fullSearch.fill('일치하지 않는 검색어');
  await item(personalDoc.title).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.trash-item').count(), 0);
  await fullSearch.fill('');
  await openPreview(liveDoc.title, listing(liveDoc.title).trashId);
  await preview.getByText(liveBody, { exact: true }).waitFor();
  await preview.locator('.trash-back').click();
  await page.waitForURL((url) => url.pathname === '/trash' && url.searchParams.get('editor') === '' && !url.searchParams.has('preview'));
  await item(unattributed.title).waitFor();
  assert.equal(await editorFilter.inputValue(), '');
  console.log('Verified: Trash remembers the actual HTTP, collaborative and database editors, filters known authors, and retains unattributed entries');

  stage = 'archived document preview and restoring the original live document';
  assert.ok([403, 404].includes((await fetch(`/api/pages/${personalDoc.id}`)).status()));
  const archivedDoc = await request<{ item: ListedTrashItem; preview: { type: string; content?: string } }>(`/api/trash/${personalTrashId}`);
  assert.equal(archivedDoc.item.trashId, personalTrashId);
  assert.equal(archivedDoc.preview.type, 'doc');
  assert.ok(archivedDoc.preview.content);
  assert.deepEqual(parseContent(archivedDoc.preview.content), parseContent(content(docBody)));
  await page.goto(origin);
  await page.locator('.home-welcome').waitFor();
  await openTrashPopup();
  await openPreview(personalDoc.title, personalTrashId, popup);
  await preview.getByText(docBody, { exact: true }).waitFor();
  assert.equal(await preview.locator('[contenteditable="true"]').count(), 0);
  await screenshot('document-preview');
  await restore(personalTrashId, personalDoc.id, page.locator('[data-trash-restore]'));
  await page.locator('.document-page').getByText(docBody, { exact: true }).waitFor();
  await page.locator('.document-page [data-block-id="trash-fixture-paragraph"] [contenteditable="true"]').waitFor();
  const restoredDoc = await request<Page & { content: string }>(`/api/pages/${personalDoc.id}`);
  assert.equal(restoredDoc.parentId, personalParent.id);
  assert.deepEqual(parseContent(restoredDoc.content), parseContent(content(docBody)));

  stage = 'archived database preview and restoring its schema, values and row document';
  assert.ok([403, 404].includes((await fetch(databaseApi)).status()));
  const archivedDb = await request<{ preview: { type: string; data: DbData } }>(`/api/trash/${databaseTrashId}`);
  assert.equal(archivedDb.preview.type, 'database');
  assert.deepEqual(archivedDb.preview.data.rows.map(({ id, cells }) => ({ id, cells })), [{ id: 'original-row', cells: { title: rowTitle, notes: rowValue } }]);
  await openTrashList();
  await showAllEditors();
  await openPreview(databasePage.title, databaseTrashId);
  await preview.getByText(rowTitle, { exact: true }).waitFor();
  await preview.getByText(rowValue, { exact: true }).waitFor();
  assert.equal(await preview.locator('[contenteditable="true"], .qdb-add-row, .qdb-open-row, [data-page-action-menu-trigger]').count(), 0);
  await screenshot('database-preview');
  await restore(databaseTrashId, databasePage.id, page.locator('[data-trash-restore]'));
  await page.locator('.qdb-table').getByText(rowValue, { exact: true }).waitFor();
  const restoredDatabase = await request<DbData>(databaseApi);
  assert.deepEqual(restoredDatabase.rows, sourceDatabase.rows);
  assert.deepEqual(restoredDatabase.schema, sourceDatabase.schema);
  assert.deepEqual(restoredDatabase.views, sourceDatabase.views);
  const restoredRowDoc = await request<Page & { content: string }>(`/api/pages/${rowPageId}`);
  assert.deepEqual(parseContent(restoredRowDoc.content), parseContent(content(rowBody)));
  console.log('Verified: read-only archived document/database previews and original data restored on their live routes');

  stage = 'natural expiry hides both legacy and explicitly expiring items while retaining their snapshots';
  const legacyExpiry = await makePage('기본 보존 기간이 지난 예전 문서');
  const newExpiry = await makePage('별도 보존 기한이 있는 최근 문서');
  const retentionText = '휴지통 표시 기간이 지나도 남는 원래 본문';
  for (const document of [legacyExpiry, newExpiry]) {
    await saveBody(document.id, retentionText);
    await request(`/api/pages/${document.id}`, 'DELETE');
  }
  const unexpired = (await listTrash()).items;
  const findTrashId = (document: Page) => {
    const archived = unexpired.find(({ title }) => title === document.title);
    assert.ok(archived, `Expected a newly archived item for ${document.title}`);
    return archived.trashId;
  };
  const legacyExpiryId = findTrashId(legacyExpiry), newExpiryId = findTrashId(newExpiry);
  const dayMs = 24 * 60 * 60 * 1000;
  const olderDeletion = Date.now() - 59 * dayMs;
  database.sqlite.prepare('UPDATE trash_meta SET deleted_at=?, trash_expires_at=NULL WHERE trash_id=?').run(olderDeletion, legacyExpiryId);
  database.sqlite.prepare('UPDATE trash_content SET deleted_at=? WHERE trash_id=?').run(olderDeletion, legacyExpiryId);
  assert.equal(archiveSnapshot(legacyExpiryId)?.visibleUntil, olderDeletion + 30 * dayMs);

  const setArchiveCutoff = database.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE trash_id=?');
  const shortCutoff = Date.now() + dayMs - 120_000;
  assert.equal(setArchiveCutoff.run(shortCutoff, newExpiryId).changes, 1);
  assert.equal(archiveSnapshot(newExpiryId)?.visibleUntil, shortCutoff);
  await openTrashList();
  await item(newExpiry.title).waitFor();
  assert.equal(await item(legacyExpiry.title).count(), 0);
  assert.equal((await listTrash()).items.find(({ trashId }) => trashId === newExpiryId)?.expiresAt, shortCutoff);
  await openPreview(newExpiry.title, newExpiryId);
  await preview.getByText(retentionText, { exact: true }).waitFor();
  const expirationNotice = preview.locator('time[data-trash-expiration]');
  await expirationNotice.waitFor();
  assert.equal(await expirationNotice.getAttribute('datetime'), new Date(shortCutoff).toISOString());
  assert.match(await expirationNotice.innerText(), /시간|일|휴지통/u);
  await screenshot('expiration-notice');

  const expiredCutoff = Date.now() - 1;
  assert.equal(setArchiveCutoff.run(expiredCutoff, newExpiryId).changes, 1);
  assert.equal(archiveSnapshot(newExpiryId)?.visibleUntil, expiredCutoff);
  await openTrashList();
  await item(discard.title).waitFor();
  assert.equal(await item(legacyExpiry.title).count(), 0);
  assert.equal(await item(newExpiry.title).count(), 0);
  const ordinaryTrashIds = new Set((await listTrash()).items.map(({ trashId }) => trashId));
  for (const [document, trashId] of [[legacyExpiry, legacyExpiryId], [newExpiry, newExpiryId]] as const) {
    assert.equal(ordinaryTrashIds.has(trashId), false);
    const [hidden] = await Promise.all([
      page.waitForResponse((entry) => entry.url() === `${origin}/api/trash/${trashId}` && entry.request().method() === 'GET'),
      page.goto(`${trashUrl}?preview=${trashId}`),
    ]);
    assert.equal(hidden.status(), 404);
    await preview.getByRole('alert').waitFor();
    assert.equal(await preview.locator('[data-trash-restore], [data-trash-delete]').count(), 0);
    assert.equal(await preview.getByText(retentionText, { exact: true }).count(), 0);
    assert.equal((await fetch(`/api/trash/${trashId}/restore`, 'POST')).status(), 404);
    assert.equal((await fetch(`/api/trash/${trashId}`, 'DELETE')).status(), 404);
    const retained = archiveSnapshot(trashId);
    assert.equal(retained?.pageId, document.id);
    assert.ok(typeof retained?.content === 'string');
    assert.deepEqual(parseContent(retained.content), parseContent(content(retentionText)));
  }
  console.log('Verified: both expired items are absent from the ordinary UI and APIs, with their archived content retained internally');

  stage = 'permanent deletion requires confirmation and affects only the selected item';
  await openTrashList();
  await showAllEditors();
  const discardEntry = item(discard.title);
  const siblingSnapshot = archiveSnapshot(teamTrashId);
  assert.ok(siblingSnapshot?.content);
  const purgeUrl = `${origin}/api/trash/${discardTrashId}`;
  const deleteRequests: string[] = [];
  page.on('request', (entry) => { if (entry.method() === 'DELETE' && entry.url() === purgeUrl) deleteRequests.push(entry.url()); });
  const confirm = page.locator('dialog[data-trash-confirm][open]');
  await discardEntry.locator('[data-trash-delete]').click();
  await confirm.waitFor();
  await screenshot('permanent-confirm');
  await confirm.getByRole('button', { name: t('common.cancel'), exact: true }).click();
  await confirm.waitFor({ state: 'hidden' });
  await discardEntry.waitFor();
  assert.deepEqual(deleteRequests, []);
  assert.equal((await fetch(`/api/trash/${discardTrashId}`)).ok(), true);
  assert.ok(archiveSnapshot(discardTrashId)?.content);
  await discardEntry.locator('[data-trash-delete]').click();
  const [purged] = await Promise.all([
    page.waitForResponse((entry) => entry.request().method() === 'DELETE' && entry.url() === purgeUrl),
    confirm.locator('[data-trash-confirm-delete]').click(),
  ]);
  assert.equal(purged.ok(), true, await purged.text());
  await discardEntry.waitFor({ state: 'hidden' });
  assert.equal(deleteRequests.length, 1);
  assert.equal((await fetch(`/api/trash/${discardTrashId}`)).status(), 404);
  assert.equal(archiveSnapshot(discardTrashId), undefined);
  assert.equal(database.sqlite.prepare('SELECT content FROM trash_content WHERE trash_id=?').get(discardTrashId), undefined);
  assert.deepEqual(archiveSnapshot(teamTrashId), siblingSnapshot);
  await item(teamDoc.title).waitFor();
  console.log('Verified: cancel leaves the snapshot intact and confirmed purge deletes only the fixture item');

  stage = 'active workspace and guest access constrain archived content';
  assert.ok([403, 404].includes((await fetch(`/api/trash/${teamTrashId}`, 'GET', undefined, owner, second.id)).status()));
  assert.deepEqual((await listTrash(guest)).items, []);
  assert.ok([403, 404].includes((await fetch(`/api/trash/${teamTrashId}`, 'GET', undefined, guest)).status()));
  const guestPage = await guest.newPage();
  guestPage.on('pageerror', (error) => errors.push(error.message));
  await guestPage.goto(`${origin}/${shared.id}`);
  await guestPage.locator('.document-page').waitFor();
  const [deniedPreview] = await Promise.all([
    guestPage.waitForResponse((entry) => entry.url() === `${origin}/api/trash/${teamTrashId}`),
    guestPage.goto(`${trashUrl}?preview=${teamTrashId}`),
  ]);
  assert.ok([403, 404].includes(deniedPreview.status()));
  assert.equal(await guestPage.getByText(teamBody, { exact: true }).count(), 0);
  assert.equal(await guestPage.locator('[data-trash-restore], [data-trash-delete]').count(), 0);
  await guestPage.close();

  await page.locator('.sidebar .sidebar-header-btn').click();
  await page.locator('.workspace-account-menu').getByRole('button', { name: second.name, exact: true }).click();
  await page.waitForFunction((name) => document.querySelector('.sidebar-title')?.textContent === name, second.name);
  await openTrashList();
  await item(otherWorkspace.title).waitFor();
  assert.equal(await editorFilter.count(), 0);
  assert.equal(await item(teamDoc.title).count(), 0);
  const otherTrashId = await itemId(otherWorkspace.title);
  await page.goto(origin);
  await page.locator('.home-welcome').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-workspace-navigation-trigger]:visible').click();
  await openTrashPopup();
  assert.equal(await page.locator('[data-workspace-navigation-backdrop]').isVisible(), false);
  const mobilePopup = await popup.boundingBox();
  assert.ok(mobilePopup && mobilePopup.x >= 0 && mobilePopup.x + mobilePopup.width <= 391);
  await screenshot('mobile-popup');
  await openPreview(otherWorkspace.title, otherTrashId, popup);
  assert.equal(await page.locator('[data-workspace-navigation-backdrop]').isVisible(), false);
  assert.deepEqual(errors, []);
  console.log('Verified: workspace isolation, guest permissions and mobile Trash navigation');
} catch (error) {
  console.error('Trash browser failure stage:', stage, '\nBrowser runtime errors:', errors);
  const page = browser.contexts().flatMap((context) => context.pages())[0];
  if (page) {
    console.error('Page:', page.url(), await page.locator('body').innerText().catch(() => ''));
    await page.screenshot({ path: join(root, '.playwright-mcp/trash-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
