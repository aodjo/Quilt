import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium, type BrowserContext, type Locator, type Page as BrowserPage } from 'playwright';
import { parseContent } from '../../client/src/lib/editor/serialization';
import { createWorkspace } from '../../worker/src/db/workspaces';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import type { LibraryMoveResult } from '../../worker/src/lib/library-move-types';
import type { LibraryTrashResult } from '../../worker/src/lib/library-types';
import type { TrashListItem, TrashPreview } from '../../worker/src/lib/trash-types';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page } from '../../worker/src/types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const screenshots = join(root, '.playwright-mcp');
mkdirSync(screenshots, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), 'quilt-library-bulk-browser-'));
const database = new SqliteDatabase(join(directory, 'quilt.sqlite'), join(root, 'worker/migrations'));
database.sqlite.exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
  ('owner','owner','일괄 작업 소유자','owner@example.test',1,1,1),
  ('member','member','일괄 작업 멤버','member@example.test',1,1,1),
  ('viewer','viewer','일괄 작업 읽기 권한','viewer@example.test',1,1,1)`);
const workspace = await createWorkspace(database.binding(), 'owner', '라이브러리 일괄 작업 검증');
const otherWorkspace = await createWorkspace(database.binding(), 'owner', '라이브러리 별도 영역');
const addMember = database.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)");
addMember.run(workspace.id, 'member');
addMember.run(workspace.id, 'viewer');
assert.ok(workspace.defaultTeamId);
const addTeamMember = database.sqlite.prepare('INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,?,1)');
addTeamMember.run(workspace.defaultTeamId, 'member');
addTeamMember.run(workspace.defaultTeamId, 'viewer');

const server = createServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const host = createHost(database, new FileBucket(join(directory, 'uploads')), {
  SESSION_SECRET: 'library-bulk-browser-fixture-session-secret', PUBLIC_ORIGIN: origin,
}, join(root, 'client/dist'));
server.on('request', getRequestListener(host.fetch));
host.rooms.attach(server, origin);
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });

const runtimeErrors: string[] = [];
let stage = 'fixture';
let diagnosticPage: BrowserPage | undefined;
type ContentPage = Page & { content: string; permission?: string };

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
    const context = await browser.newContext({ locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 1440, height: 900 } });
    await context.addCookies([{ name: pair.slice(0, separator), value: decodeURIComponent(pair.slice(separator + 1)), url: origin }]);
    await context.addInitScript(({ id, selected }) => {
      localStorage.setItem('quilt.locale', 'ko');
      const key = `quilt.workspace.${id}`;
      if (!localStorage.getItem(key)) localStorage.setItem(key, selected);
    }, { id, selected: workspace.id });
    return context;
  };
  const [owner, member, viewer] = await Promise.all([signIn('owner'), signIn('member'), signIn('viewer')]);
  const fetch = (path: string, method = 'GET', body?: unknown, context = owner, workspaceId = workspace.id) =>
    context.request.fetch(`${origin}${path}`, {
      method, headers: { 'X-Workspace-Id': workspaceId }, ...(body === undefined ? {} : { data: body }),
    });
  const request = async <T>(...args: Parameters<typeof fetch>): Promise<T> => {
    const response = await fetch(...args);
    assert.ok(response.ok(), `${args[1] ?? 'GET'} ${args[0]}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  const pageApi = (id: string) => `/api/pages/${id}`;
  const makePage = (title: string, fields: Partial<Page> = {}, context = owner, workspaceId = workspace.id) =>
    request<Page>('/api/pages', 'POST', { title, type: 'doc', scope: 'personal', ...fields }, context, workspaceId);
  const body = (text: string) => JSON.stringify([{
    id: 'library-bulk-body', type: 'paragraph', props: {}, children: [], content: [{ type: 'text', text, styles: {} }],
  }]);
  const saveBody = (id: string, text: string, context = owner) =>
    request(`${pageApi(id)}/content`, 'PUT', { content: body(text) }, context);
  const verifyBody = async (id: string, expected: string, context = owner) => {
    const entry = await request<ContentPage>(pageApi(id), 'GET', undefined, context);
    assert.deepEqual(parseContent(entry.content), parseContent(body(expected)));
    return entry;
  };
  const share = (entry: Page, email: string, permission = 'view', context = owner) =>
    request(`${pageApi(entry.id)}/sharing/people`, 'POST', { email, permission }, context);
  const screenshot = (page: BrowserPage, name: string) =>
    page.screenshot({ path: join(screenshots, `library-bulk-${name}.png`), fullPage: true });
  const tracePage = async (context: BrowserContext) => {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    diagnosticPage = page;
    return page;
  };

  const teamFolder = await makePage('일괄 이동 대상 팀 폴더', { scope: 'team', teamId: workspace.defaultTeamId });
  const moveDoc = await makePage('이동 선택 문서');
  const moveChild = await makePage('원본과 함께 이동하는 하위 문서', { parentId: moveDoc.id });
  const moveDb = await makePage('이동 선택 데이터베이스', { type: 'database' });
  const keepDoc = await makePage('선택하지 않은 개인 문서');
  const moveBody = '이동 전후 이어지는 원본 문서 본문';
  const childBody = '폴더 안에 남아 있는 하위 문서 본문';
  const databaseRowBody = '보존된 데이터베이스 항목의 원래 본문';
  await saveBody(moveDoc.id, moveBody);
  await saveBody(moveChild.id, childBody);
  await share(moveChild, 'viewer@example.test');
  const dbApi = `/api/database/${moveDb.id}`;
  const now = new Date().toISOString();
  const updateDatabase = (change: DbMutation) => request<DbData>(`${dbApi}/mutate`, 'POST', change);
  await updateDatabase({ type: 'property.add', property: { id: 'amount', name: '보존 금액', type: 'number' } });
  const rowId = 'library-bulk-original-row';
  await updateDatabase({ type: 'row.add', row: { id: rowId, cells: { title: '그대로 이동하는 항목', amount: 27 }, createdAt: now, updatedAt: now } });
  const { pageId: rowPageId } = await request<{ pageId: string }>(`${dbApi}/row/${rowId}/page`);
  await saveBody(rowPageId, databaseRowBody);
  const originalDb = await request<DbData>(dbApi);

  const trashParent = await makePage('휴지통 선택 상위 문서');
  const trashChild = await makePage('휴지통 선택 겹친 하위 문서', { parentId: trashParent.id });
  const trashOther = await makePage('휴지통 선택 독립 문서');
  const sharedEditorDoc = await makePage('공유 편집자가 휴지통에서 되살릴 문서');
  const trashParentBody = '휴지통 미리보기와 복원에 살아 있는 상위 본문';
  const trashChildBody = '상위 항목과 함께 한 번만 보관되는 하위 본문';
  const trashOtherBody = '독립 항목으로 보관되고 복원되는 본문';
  const sharedEditorBody = '공유 편집자의 휴지통 작업 후에도 유지되는 본문';
  await saveBody(trashParent.id, trashParentBody);
  await saveBody(trashChild.id, trashChildBody);
  await saveBody(trashOther.id, trashOtherBody);
  await saveBody(sharedEditorDoc.id, sharedEditorBody);
  await share(trashChild, 'viewer@example.test');
  await share(sharedEditorDoc, 'member@example.test', 'edit');

  const viewerOwned = await makePage('읽기 권한 사용자 자신의 문서', {}, viewer);
  const protectedSelection = await makePage('소유자가 읽기만 공유한 문서');
  await share(protectedSelection, 'viewer@example.test');
  const otherPage = await makePage('다른 워크스페이스의 이동 후보', {}, owner, otherWorkspace.id);

  const page = await tracePage(owner);
  const view = (id: 'private' | 'recents' | 'teamspaces' | 'shared', tab = page) => tab.locator(`a[data-library-view="${id}"]`);
  const row = (entry: Page, tab = page) => tab.locator(`[data-library-row="${entry.id}"]`);
  const select = (entry: Page, tab = page) => row(entry, tab).locator(`input[data-library-select="${entry.id}"]`);
  const expand = (entry: Page, tab = page) => row(entry, tab).locator(`button[data-library-expand="${entry.id}"]`);
  const openView = async (id: 'private' | 'recents' | 'teamspaces' | 'shared', tab = page) => {
    await view(id, tab).click();
    await tab.waitForURL(`${origin}/library/${id}`);
  };
  const moveButton = (tab = page) => tab.locator('button[data-library-bulk-move]');
  const trashButton = (tab = page) => tab.locator('button[data-library-bulk-trash]');
  const iconButton = page.locator('button[data-library-bulk-icon]');
  const confirm = page.locator('button[data-library-bulk-confirm]:visible');
  const bulkPath = (kind: 'move' | 'trash' | 'icons') => `/api/library/${kind}`;
  const waitForAction = async <T>(kind: 'move' | 'trash' | 'icons', trigger: () => Promise<unknown>, tab = page) => {
    const [response] = await Promise.all([
      tab.waitForResponse((entry) => new URL(entry.url()).pathname === bulkPath(kind) &&
        entry.request().method() === (kind === 'icons' ? 'PATCH' : 'POST')),
      trigger(),
    ]);
    assert.ok(response.ok(), `${kind}: ${await response.text()}`);
    return { body: await response.json() as T, sent: response.request().postDataJSON() as Record<string, unknown> };
  };
  const libraryRestorePath = '/api/library/trash/restore';
  const restoreInLibrary = async (tab: BrowserPage, ids: string[], restoredIds: string[]) => {
    const [response] = await Promise.all([
      tab.waitForResponse((event) => new URL(event.url()).pathname === libraryRestorePath && event.request().method() === 'POST'),
      tab.locator('button[data-library-bulk-restore]').click(),
    ]);
    assert.ok(response.ok(), await response.text());
    assert.deepEqual(response.request().postDataJSON(), { trashIds: ids });
    assert.deepEqual(await response.json(), { restoredIds, remainingTrashIds: [] });
  };

  stage = 'move selected private document and database into a teamspace folder';
  assert.ok([403, 404].includes((await fetch(pageApi(moveDoc.id), 'GET', undefined, member)).status()));
  assert.ok([403, 404].includes((await fetch(dbApi, 'GET', undefined, member)).status()));
  await page.goto(`${origin}/library/private`);
  await row(moveDoc).waitFor();
  await row(moveDb).waitFor();
  await row(keepDoc).waitFor();
  await select(moveDoc).check();
  await select(moveDb).check();
  await moveButton().click();
  const searchDestination = page.locator('[data-library-move-search]');
  await searchDestination.fill(otherPage.title);
  assert.equal(await page.locator(`[data-library-move-page="${otherPage.id}"]`).count(), 0);
  await searchDestination.fill(moveChild.title);
  assert.equal(await page.locator(`[data-library-move-page="${moveChild.id}"]`).count(), 0);
  await searchDestination.fill(teamFolder.title);
  const destination = page.locator(`[data-library-move-page="${teamFolder.id}"]`);
  await destination.click();
  const dialogBounds = await page.locator('dialog.library-action-dialog:modal').boundingBox();
  const viewport = page.viewportSize()!;
  assert.ok(dialogBounds &&
    Math.abs(dialogBounds.x + dialogBounds.width / 2 - viewport.width / 2) <= 2 &&
    Math.abs(dialogBounds.y + dialogBounds.height / 2 - viewport.height / 2) <= 2, JSON.stringify(dialogBounds));
  await screenshot(page, 'move');
  await page.setViewportSize({ width: 390, height: 700 });
  const compactBounds = await page.locator('dialog.library-action-dialog:modal').boundingBox();
  assert.ok(compactBounds && compactBounds.x >= 0 && compactBounds.x + compactBounds.width <= 390 &&
    compactBounds.y >= 0 && compactBounds.y + compactBounds.height <= 700, JSON.stringify(compactBounds));
  await confirm.waitFor();
  await screenshot(page, 'compact');
  await page.setViewportSize(viewport);
  const moved = await waitForAction<LibraryMoveResult>('move', () => confirm.click());
  assert.deepEqual(moved.sent.destination, { kind: 'page', pageId: teamFolder.id });
  assert.deepEqual(new Set(moved.sent.ids as string[]), new Set([moveDoc.id, moveDb.id]));
  assert.deepEqual(new Set(moved.body.movedIds), new Set([moveDoc.id, moveDb.id]));
  await row(moveDoc).waitFor({ state: 'hidden' });
  await row(moveDb).waitFor({ state: 'hidden' });
  await row(keepDoc).waitFor();
  assert.equal((await request<Page>(pageApi(keepDoc.id))).scope, 'personal');
  assert.equal((await request<Page>(pageApi(otherPage.id), 'GET', undefined, owner, otherWorkspace.id)).scope, 'personal');

  const movedRoot = await verifyBody(moveDoc.id, moveBody, member);
  const movedDescendant = await verifyBody(moveChild.id, childBody, member);
  const movedItem = await verifyBody(rowPageId, databaseRowBody, member);
  const movedSource = await request<ContentPage>(pageApi(moveDb.id), 'GET', undefined, member);
  for (const entry of [movedRoot, movedDescendant, movedItem, movedSource]) {
    assert.equal(entry.teamId, workspace.defaultTeamId);
    assert.equal(entry.scope, 'team');
    assert.equal(entry.workspaceId, workspace.id);
  }
  assert.equal(movedRoot.parentId, teamFolder.id);
  assert.equal(movedSource.parentId, teamFolder.id);
  assert.equal(movedDescendant.parentId, moveDoc.id);
  assert.equal(movedItem.parentId, moveDb.id);
  const childSharing = await request<{ people: Array<{ id: string; permission: string }> }>(`${pageApi(moveChild.id)}/sharing`);
  assert.equal(childSharing.people.find(({ id }) => id === 'viewer')?.permission, 'view');
  const visibleDb = await request<DbData>(dbApi, 'GET', undefined, member);
  assert.deepEqual(visibleDb.schema, originalDb.schema);
  assert.deepEqual(visibleDb.views, originalDb.views);
  assert.deepEqual(visibleDb.rows, originalDb.rows);
  await openView('teamspaces');
  await page.locator(`button[data-library-teamspace="${workspace.defaultTeamId}"]`).click();
  await expand(teamFolder).click();
  await row(moveDoc).waitFor();
  await row(moveDb).waitFor();
  await expand(moveDoc).click();
  await row(moveChild).waitFor();

  stage = 'database selection requests confirmation before Trash';
  await select(moveDb).check();
  await trashButton().click();
  await confirm.waitFor();
  assert.equal((await request<Page>(pageApi(moveDb.id))).parentId, teamFolder.id);
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'hidden' });
  await row(moveDb).waitFor();

  stage = 'Private root warns about losing shares and removes old team and direct access while preserving the body';
  if (await select(moveDb).isChecked()) await select(moveDb).uncheck();
  await select(moveDoc).check();
  await moveButton().click();
  await page.locator('input[data-library-move-private]').click();
  await page.locator('dialog.library-action-dialog .library-action-detail').getByText(/공유.*해제/).waitFor();
  await screenshot(page, 'move-private');
  const privateMove = await waitForAction<LibraryMoveResult>('move', () => confirm.click());
  assert.deepEqual(privateMove.sent, { ids: [moveDoc.id], destination: { kind: 'private' } });
  assert.deepEqual(privateMove.body.movedIds, [moveDoc.id]);
  await row(moveDoc).waitFor({ state: 'hidden' });
  await row(moveDb).waitFor();
  const privateRoot = await verifyBody(moveDoc.id, moveBody);
  const privateChild = await verifyBody(moveChild.id, childBody);
  assert.equal(privateRoot.parentId, null);
  assert.equal(privateRoot.scope, 'personal');
  assert.equal(privateRoot.teamId, null);
  assert.equal(privateChild.parentId, moveDoc.id);
  assert.equal(privateChild.scope, 'personal');
  assert.ok([403, 404].includes((await fetch(pageApi(moveDoc.id), 'GET', undefined, member)).status()));
  assert.ok([403, 404].includes((await fetch(pageApi(moveChild.id), 'GET', undefined, viewer)).status()));

  stage = 'apply a shared icon to exactly the selected pages';
  await openView('private');
  await select(keepDoc).check();
  await select(protectedSelection).check();
  await iconButton.click();
  const emoji = '📌';
  const icon = await waitForAction<{ updatedIds: string[] }>('icons', () =>
    page.locator('.emoji-picker').getByRole('button', { name: emoji, exact: true }).click(),
  );
  assert.deepEqual(new Set(icon.sent.ids as string[]), new Set([keepDoc.id, protectedSelection.id]));
  assert.equal(icon.sent.icon, emoji);
  assert.deepEqual(new Set(icon.body.updatedIds), new Set([keepDoc.id, protectedSelection.id]));
  assert.equal((await request<Page>(pageApi(keepDoc.id))).icon, emoji);
  assert.equal((await request<Page>(pageApi(protectedSelection.id))).icon, emoji);
  assert.equal((await request<Page>(pageApi(trashParent.id))).icon, trashParent.icon);
  await row(keepDoc).getByText(emoji, { exact: true }).waitFor();
  for (const entry of [keepDoc, protectedSelection]) {
    if (await select(entry).isChecked()) await select(entry).uncheck();
  }

  stage = 'document Trash normalizes selected overlaps and creates one retained copy of each page';
  await expand(trashParent).click();
  await select(trashParent).check();
  await select(trashChild).check();
  await select(trashOther).check();
  const closePriorMessage = page.locator('.library-bulk-status button.library-dialog-close');
  if (await closePriorMessage.isVisible()) await closePriorMessage.click();
  await screenshot(page, 'trash-selection');
  const trashed = await waitForAction<LibraryTrashResult>('trash', () => trashButton().click());
  assert.deepEqual(new Set(trashed.sent.ids as string[]), new Set([trashParent.id, trashChild.id, trashOther.id]));
  assert.deepEqual(new Set(trashed.body.trashedIds), new Set([trashParent.id, trashOther.id]));
  assert.equal(trashed.body.trashedIds.length, 2);
  assert.equal(trashed.body.trashIds.length, 2);
  await row(trashParent).waitFor({ state: 'hidden' });
  await row(trashOther).waitFor({ state: 'hidden' });
  await row(keepDoc).waitFor();
  await page.locator('button[data-library-bulk-restore]').waitFor();
  await screenshot(page, 'trash-restore');
  assert.ok([403, 404].includes((await fetch(pageApi(trashChild.id), 'GET', undefined, viewer)).status()));
  const snapshots = database.sqlite.prepare('SELECT page_id AS id, count(*) AS count FROM trash_meta WHERE page_id IN (?,?,?) GROUP BY page_id')
    .all(trashParent.id, trashChild.id, trashOther.id);
  assert.deepEqual(new Map(snapshots.map(({ id, count }) => [id, count])), new Map([trashParent, trashChild, trashOther].map(({ id }) => [id, 1])));

  stage = 'standard Trash preview and restore recover original IDs, nesting and sharing';
  const listing = (await request<{ items: TrashListItem[] }>('/api/trash')).items;
  const archiveOf = (entry: Page) => {
    const id = listing.find(({ title }) => title === entry.title)?.trashId;
    assert.ok(id, `Missing archive for ${entry.title}`);
    return id;
  };
  const parentTrashId = archiveOf(trashParent);
  const otherTrashId = archiveOf(trashOther);
  assert.equal(trashed.body.trashIds[trashed.body.trashedIds.indexOf(trashParent.id)], parentTrashId);
  assert.equal(trashed.body.trashIds[trashed.body.trashedIds.indexOf(trashOther.id)], otherTrashId);
  const archivedParent = await request<TrashPreview>(`/api/trash/${parentTrashId}`);
  assert.equal(archivedParent.preview.type, 'doc');
  assert.deepEqual(parseContent(archivedParent.preview.content), parseContent(body(trashParentBody)));
  assert.ok([403, 404].includes((await fetch(`/api/trash/${parentTrashId}/restore`, 'POST', undefined, viewer)).status()));
  const restore = async (entry: Page, trashId: string, text: string) => {
    await page.goto(`${origin}/trash?preview=${encodeURIComponent(trashId)}`);
    const preview = page.locator('[data-trash-preview]');
    await preview.getByText(text, { exact: true }).waitFor();
    assert.equal(await preview.locator('[contenteditable="true"]').count(), 0);
    const [response] = await Promise.all([
      page.waitForResponse((result) => new URL(result.url()).pathname === `/api/trash/${trashId}/restore` && result.request().method() === 'POST'),
      page.locator('[data-trash-restore]').click(),
    ]);
    assert.ok(response.ok(), await response.text());
    assert.equal((await response.json() as { page: Page }).page.id, entry.id);
    await page.waitForURL(`${origin}/${entry.id}`);
    await page.locator('.document-page').getByText(text, { exact: true }).waitFor();
  };
  await restore(trashParent, parentTrashId, trashParentBody);
  const restoredChild = await verifyBody(trashChild.id, trashChildBody, viewer);
  assert.equal(restoredChild.parentId, trashParent.id);
  assert.equal(restoredChild.permission, 'view');
  await restore(trashOther, otherTrashId, trashOtherBody);

  stage = 'Library Restore action recovers a newly trashed document in place';
  await page.goto(`${origin}/library/private`);
  await select(trashOther).check();
  const undoTrash = await waitForAction<LibraryTrashResult>('trash', () => trashButton().click());
  assert.deepEqual(undoTrash.body.trashedIds, [trashOther.id]);
  await restoreInLibrary(page, undoTrash.body.trashIds, [trashOther.id]);
  await row(trashOther).waitFor();
  assert.equal(new URL(page.url()).pathname, '/library/private');
  await verifyBody(trashOther.id, trashOtherBody);

  stage = 'a shared editor can undo their own bulk Trash while a different actor cannot';
  const editorPage = await tracePage(member);
  await editorPage.goto(`${origin}/library/shared`);
  await row(sharedEditorDoc, editorPage).waitFor();
  await select(sharedEditorDoc, editorPage).check();
  const editorTrash = await waitForAction<LibraryTrashResult>('trash', () => trashButton(editorPage).click(), editorPage);
  assert.deepEqual(editorTrash.body.trashedIds, [sharedEditorDoc.id]);
  await row(sharedEditorDoc, editorPage).waitFor({ state: 'hidden' });
  const deniedUndo = await fetch(libraryRestorePath, 'POST', { trashIds: editorTrash.body.trashIds }, viewer);
  assert.equal(deniedUndo.status(), 200, await deniedUndo.text());
  assert.deepEqual(await deniedUndo.json(), { restoredIds: [], remainingTrashIds: editorTrash.body.trashIds });
  assert.ok([403, 404].includes((await fetch(`/api/trash/${editorTrash.body.trashIds[0]}/restore`, 'POST', undefined, member)).status()));
  await restoreInLibrary(editorPage, editorTrash.body.trashIds, [sharedEditorDoc.id]);
  await row(sharedEditorDoc, editorPage).waitFor();
  assert.equal((await verifyBody(sharedEditorDoc.id, sharedEditorBody, member)).permission, 'edit');
  assert.equal((await verifyBody(sharedEditorDoc.id, sharedEditorBody)).ownerId, 'owner');

  stage = 'a read-only selection is ineligible and mixed-permission batches never apply partially';
  const viewerPage = await tracePage(viewer);
  for (const entry of [viewerOwned, protectedSelection]) {
    const [visited] = await Promise.all([
      viewerPage.waitForResponse((event) => new URL(event.url()).pathname === `/api/library/visits/${entry.id}` && event.request().method() === 'POST'),
      viewerPage.goto(`${origin}/${entry.id}`),
    ]);
    assert.ok(visited.ok(), await visited.text());
  }
  await viewerPage.locator('a[data-library-nav]').click();
  await openView('recents', viewerPage);
  await row(viewerOwned, viewerPage).waitFor();
  await row(protectedSelection, viewerPage).waitFor();
  await select(viewerOwned, viewerPage).check();
  assert.equal(await moveButton(viewerPage).isEnabled(), true);
  assert.equal(await trashButton(viewerPage).isEnabled(), true);
  const viewerCheck = select(protectedSelection, viewerPage);
  const recentIds = [viewerOwned.id];
  if (await viewerCheck.count() && await viewerCheck.isEnabled()) {
    await viewerCheck.check();
    recentIds.push(protectedSelection.id);
    assert.ok(await moveButton(viewerPage).count() === 0 || await moveButton(viewerPage).isDisabled());
    assert.ok(await trashButton(viewerPage).count() === 0 || await trashButton(viewerPage).isDisabled());
  }
  const mixedIds = [viewerOwned.id, protectedSelection.id];
  const invalidMove = await fetch(bulkPath('move'), 'POST', { ids: mixedIds, destination: { kind: 'teamspace', teamId: workspace.defaultTeamId } }, viewer);
  const invalidTrash = await fetch(bulkPath('trash'), 'POST', { ids: mixedIds }, viewer);
  const invalidIcon = await fetch(bulkPath('icons'), 'PATCH', { ids: mixedIds, icon: '⭐' }, viewer);
  for (const response of [invalidMove, invalidTrash, invalidIcon]) assert.ok([403, 404].includes(response.status()), await response.text());
  const unchanged = await request<Page>(pageApi(viewerOwned.id), 'GET', undefined, viewer);
  assert.equal(unchanged.scope, 'personal');
  assert.equal(unchanged.parentId, null);
  assert.equal(unchanged.icon, viewerOwned.icon);
  assert.equal((await request<Page>(pageApi(protectedSelection.id))).icon, emoji);

  stage = 'removing selected recent visits leaves the actual pages and access intact';
  const moreActions = viewerPage.locator('[data-library-bulk-toolbar] [data-page-action-menu-trigger]');
  await moreActions.click();
  const [forgotten] = await Promise.all([
    viewerPage.waitForResponse((event) => new URL(event.url()).pathname === '/api/library/visits' && event.request().method() === 'DELETE'),
    viewerPage.locator('[data-page-action="library-forget"]:visible').click(),
  ]);
  assert.ok(forgotten.ok(), await forgotten.text());
  assert.deepEqual(new Set(forgotten.request().postDataJSON().ids as string[]), new Set(recentIds));
  await row(viewerOwned, viewerPage).waitFor({ state: 'hidden' });
  assert.equal((await request<Page>(pageApi(viewerOwned.id), 'GET', undefined, viewer)).id, viewerOwned.id);
  assert.equal((await request<ContentPage>(pageApi(protectedSelection.id), 'GET', undefined, viewer)).permission, 'view');

  stage = 'compact selection and Restore controls stay actionable at the bottom of a long Library';
  diagnosticPage = page;
  for (let index = 1; index <= 20; index++) await makePage(`스크롤 검증 문서 ${index}`);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto(`${origin}/library/private`);
  const main = page.locator('.main');
  const lastRow = page.locator('[data-library-row]').last();
  const lastId = await lastRow.getAttribute('data-library-row');
  assert.ok(lastId);
  await lastRow.locator('input[data-library-select]').check();

  const assertSticky = async (control: Locator) => {
    const scrollTop = await main.evaluate((surface) => {
      surface.scrollTop = surface.scrollHeight;
      return surface.scrollTop;
    });
    assert.ok(scrollTop > 400, `Expected a deep Library scroll, got ${scrollTop}px`);
    const filterBounds = await page.locator('.library-controls').boundingBox();
    assert.ok(filterBounds && filterBounds.y + filterBounds.height < 0, JSON.stringify(filterBounds));
    const bounds = await control.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 390 && bounds.y + bounds.height <= 700,
      JSON.stringify(bounds));
    assert.equal(await control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), true);
  };
  await assertSticky(trashButton());
  await screenshot(page, 'sticky-actions');
  const deepTrash = await waitForAction<LibraryTrashResult>('trash', () => trashButton().click());
  assert.deepEqual(deepTrash.body.trashedIds, [lastId]);
  await page.locator(`[data-library-row="${lastId}"]`).waitFor({ state: 'hidden' });
  await page.locator('[data-library-row]').first().waitFor();
  await assertSticky(page.locator('button[data-library-bulk-restore]'));
  await screenshot(page, 'sticky-restore');
  await restoreInLibrary(page, deepTrash.body.trashIds, [lastId]);
  await page.locator(`[data-library-row="${lastId}"]`).waitFor();
  assert.deepEqual(runtimeErrors, []);
  console.log('Verified Library bulk Move, scoped icon updates, immediate document Trash, restore of overlapping selections, batch permission guards, and sticky compact actions.');
} catch (error) {
  console.error('Library bulk browser failure stage:', stage, '\nBrowser runtime errors:', runtimeErrors);
  if (diagnosticPage) {
    console.error('Page:', diagnosticPage.url(), await diagnosticPage.locator('body').innerText().catch(() => ''));
    await diagnosticPage.screenshot({ path: join(screenshots, 'library-bulk-browser-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await host.rooms.close();
  await new Promise<void>((done) => server.close(() => done()));
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
