import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Comment, Page, Workspace, TrashPreview } from '../../worker/src/types';
import type {
  DbButtonSettings, DbConditionalColorOperation, DbConditionalColorRule, DbDashboardFilter, DbDashboardRow, DbData, DbDeletedProperty, DbFilter, DbFilterExpression,
  DbFormSharing, DbLinkedPropertyOperation, DbMutation, DbRowPageOptions, DbRowPropertyPlacement,
  DbRelationCreateRequest, DbRowLayoutTabOperation, DbRowPropertyModuleOperation, DbRowPropertySectionOperation, DbTemplate, DbValue, DbView,
} from '../../worker/src/lib/database-types';
import {
  DATABASE_ROW_LAYOUT_FIELDS, MAX_DATABASE_ROW_LAYOUT_TABS, MAX_ROW_PINNED_PROPERTIES,
} from '../../worker/src/lib/database-types';
import { databaseRowsByArchive, visibleRows } from '../../client/src/lib/databaseView';
import { subItemViewRows } from '../../client/src/lib/databaseSubItems';
import { normalizeDatabase, applyDatabaseMutation, databaseRowPropertyOrder } from '../../worker/src/lib/database';
import { chartValueKey } from '../../worker/src/lib/database-chart';
import { discardExpiredFormUploads } from '../../worker/src/db/database-form-files';
import { prunePageAnalytics } from '../../worker/src/db/page-analytics';
import type { PageAnalytics } from '../../worker/src/lib/page-analytics-types';
import { sendPendingFormEmails } from '../../worker/src/lib/database-form-email';
import { canCommentOnProperty, supportsPropertyComments } from '../../worker/src/lib/database-property-comments';
import type { DbTemplateRepeat } from '../../worker/src/lib/database-recurrence';
import type { DatabaseSourceView } from '../../worker/src/lib/database-linked';
import { runDueDatabaseTemplates } from '../../worker/src/routes/databases';
import { restoreExpiredTrash, restoreFromTrash, DatabaseRowRestoreConflict } from '../../worker/src/db/trash';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';
import { captureDocument, initializeDocument, Y } from '../../worker/shared/document';

const templateBody = (value: string) => JSON.stringify([{
  id: 'heading',
  type: 'heading',
  props: { level: 2 },
  content: [
    { type: 'text', text: value, styles: { bold: true, link: '#check' } },
    { type: 'text', text: 'External guide', styles: { link: 'https://example.test/guide' } },
    { type: 'text', text: 'Local attachment', styles: { link: '/uploads/brief.pdf' } },
  ],
  children: [{
    id: 'check',
    type: 'checkListItem',
    props: { checked: true },
    content: [{ type: 'text', text: 'Checklist', styles: {} }],
    children: [],
  }],
}]);

async function fixture(mail: Pick<AppEnv['Bindings'], 'FORM_EMAIL_FROM' | 'RESEND_API_KEY'> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-databases-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(
    "INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1,1),('member','member','Member','member@example.test',1,1,1),('other','other','Other','other@example.test',1,1,1)",
  );
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'database-tests-secret-at-least-32-characters', ...mail },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies: Record<string, string> = {};
  for (const user of ['owner', 'member', 'other'])
    cookies[user] = (
      await auth.request(`http://localhost/${user}`, undefined, host.bindings)
    ).headers
      .get('set-cookie')!
      .split(';')[0];
  const req = (
    user: string,
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          cookie: cookies[user] ?? '',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const workspace = (
    (await (await req('owner', '/api/workspaces', 'POST', { name: 'Databases' })).json()) as {
      workspace: Workspace;
    }
  ).workspace;
  const create = async (title: string, type = 'database', space = workspace.id) =>
    (await (
      await req('owner', '/api/pages', 'POST', { title, type }, { 'X-Workspace-Id': space })
    ).json()) as Page;
  const page = await create('Projects');
  const endpoint = `/api/database/${page.id}`;
  const get = async (user = 'owner') => {
    const response = await req(user, endpoint);
    assert.equal(response.status, 200);
    return (await response.json()) as DbData;
  };
  const mutate = async (action: DbMutation, user = 'owner') => {
    const response = await req(user, endpoint + '/mutate', 'POST', action);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()) as DbData;
  };
  const addRow = (id: string, title = id, cells: Record<string, string | number> = {}) =>
    mutate({
      type: 'row.add',
      row: {
        id,
        cells: { title, ...cells },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
  return {
    db,
    host,
    cookies,
    req,
    workspace,
    create,
    page,
    endpoint,
    get,
    mutate,
    addRow,
    async close() {
      await host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('workspace forms expose questions only and accept idempotent, validated responses without database access', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    await f.mutate({ type: 'property.add', property: { id: 'internal', name: 'Private notes', type: 'text' } });
    await f.mutate({ type: 'property.add', property: { id: 'score', name: 'Score', type: 'number' } });
    await f.addRow('existing', 'Hidden response', { internal: 'Private value' });
    const [table] = (await f.get()).views;
    const settings = { title: 'Intake', questions: [
      { propertyId: 'score', required: true as const },
      { propertyId: 'title', label: 'Subject', required: true as const },
    ] };
    await f.mutate({ type: 'view.add', view: { ...table, id: 'intake', name: 'Intake', type: 'form', form: settings } });
    const formPath = `${f.endpoint}/forms/intake`;
    assert.equal((await f.req('member', formPath)).status, 404);
    const detail = { id: 'detail', type: 'text' as const, name: 'Detail' };
    const orphan = { type: 'view.update', id: 'intake', patch: { form: settings }, formProperties: [detail] };
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', orphan)).status, 400);
    assert.equal((await f.get()).schema.properties.some(({ id }) => id === detail.id), false);
    const withDetail = { ...settings, questions: [...settings.questions, { propertyId: detail.id }] };
    const changed = await f.mutate({ type: 'view.update', id: 'intake', patch: { form: withDetail }, formProperties: [detail] });
    assert.equal(changed.schema.properties.find(({ id }) => id === detail.id)?.name, detail.name);
    assert.deepEqual(changed.views.find(({ id }) => id === 'intake')?.form?.questions,
      [...settings.questions, { propertyId: detail.id, longAnswer: false }]);
    await f.mutate({ type: 'view.update', id: 'intake', patch: { form: { ...settings, workspaceResponses: true } } });
    assert.equal((await f.req('member', f.endpoint)).status, 403);
    assert.equal((await f.req('other', formPath)).status, 404);
    assert.equal((await f.req('anonymous', formPath)).status, 401);
    const form = await f.req('member', formPath);
    assert.equal(form.status, 200);
    assert.deepEqual(await form.json(), { title: 'Intake', responseIdentity: { kind: 'named', name: 'Member' }, questions: [
      { propertyId: 'score', label: 'Score', type: 'number', required: true },
      { propertyId: 'title', label: 'Subject', type: 'title', required: true },
    ] });
    const submissionId = crypto.randomUUID();
    const post = (answers: object) => f.req('member', formPath, 'POST', { submissionId, answers });
    assert.equal((await post({ score: 0 })).status, 400);
    assert.equal((await post({ score: 0, title: '  ' })).status, 400);
    assert.equal((await post({ score: '0', title: 'Response' })).status, 400);
    assert.equal((await post({ score: 0, title: 'Response', internal: 'No' })).status, 400);
    const answers = { title: 'Response', score: 0 };
    const results = await Promise.all([post(answers), post(answers)]);
    for (const result of results) assert.deepEqual(await result.json(), { success: true });
    const rows = (await f.get()).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1].cells, answers);
    assert.equal(rows[1].createdBy, 'member');
    await f.mutate({ type: 'view.duplicate', id: 'intake', newId: 'copy' });
    const copyPath = `${f.endpoint}/forms/copy`;
    assert.equal((await f.req('member', copyPath)).status, 200);
    assert.equal((await f.req('other', copyPath)).status, 404);
    const archive = await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: true });
    assert.equal(archive.status, 200);
    assert.equal((await f.req('member', formPath)).status, 404);
    assert.equal((await post(answers)).status, 404);
    await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: false });
    await f.mutate({ type: 'view.update', id: 'intake', patch: { form: settings } });
    assert.equal((await post(answers)).status, 404);
    assert.equal((await f.req('member', copyPath)).status, 200);
  } finally { await f.close(); }
});

test('workspace anonymity omits author metadata and rejects a changed identity before committing', async (context) => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const [table] = (await f.get()).views;
    const questions = [{ propertyId: 'title', required: true as const }];
    await f.mutate({ type: 'view.add', view: { ...table, id: 'anonymous-intake', type: 'form', form: { questions } } });
    const formPath = `${f.endpoint}/forms/anonymous-intake`;
    const sharingPath = `${formPath}/sharing`;
    const share = (workspaceAnonymous: boolean, audience = 'workspace') =>
      f.req('owner', sharingPath, 'PUT', { audience, workspaceAnonymous });
    assert.equal((await f.req('member', sharingPath, 'PUT', { audience: 'workspace', workspaceAnonymous: true })).status, 403);
    assert.equal((await f.req('owner', sharingPath, 'PUT', { audience: 'workspace', workspaceAnonymous: 'true' })).status, 400);
    assert.deepEqual(await (await share(true)).json(), { audience: 'workspace', canChange: true, workspaceAnonymous: true });
    assert.equal((await f.req('anonymous', formPath)).status, 401);
    assert.equal((await f.req('member', f.endpoint)).status, 403);
    assert.deepEqual((await (await f.req('member', formPath)).json() as { responseIdentity: unknown }).responseIdentity,
      { kind: 'anonymous' });
    const snapshotEditor = () => f.db.sqlite.prepare('SELECT user_id,edited_at FROM page_last_editors WHERE page_id=?').get(f.page.id);
    assert.equal(snapshotEditor()?.user_id, 'owner');
    const first = { submissionId: crypto.randomUUID(), answers: { title: 'Anonymous workspace response' }, expectedAnonymous: true };
    const success = await f.req('member', formPath, 'POST', first);
    assert.equal(success.status, 200, await success.clone().text());
    const [row] = (await f.get()).rows;
    assert.equal(row.cells.title, first.answers.title);
    assert.equal(row.createdBy, undefined);
    assert.equal(row.updatedBy, undefined);
    assert.equal(snapshotEditor(), undefined);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM workspace_activity WHERE page_id=? AND actor_id=?').get(f.page.id, 'member'), undefined);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_row_creators WHERE database_id=? AND row_id=?').get(f.page.id, row.id), undefined);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_row_last_editors WHERE database_id=? AND row_id=?').get(f.page.id, row.id), undefined);

    // Change the setting after the response reads it and right before the compare-and-swap.
    const batch = f.db.batch.bind(f.db);
    let raced = false;
    const batchMock = context.mock.method(f.db, 'batch', (statements: Parameters<typeof batch>[0]) => {
      if (!raced) {
        raced = true;
        f.db.sqlite.prepare('UPDATE database_form_sharing SET workspace_anonymous=0 WHERE database_id=?').run(f.page.id);
      }
      return batch(statements);
    });
    const second = { ...first, submissionId: crypto.randomUUID(), answers: { title: 'Review before attribution' } };
    const changed = await f.req('member', formPath, 'POST', second);
    batchMock.mock.restore();
    assert.equal(raced, true);
    assert.equal(changed.status, 409);
    assert.equal((await changed.json() as { code: string }).code, 'form_identity_changed');
    assert.deepEqual((await f.get()).rows.map(({ id }) => id), [row.id]);
    assert.equal((await f.req('member', formPath, 'POST', first)).status, 200, 'a replay must leave original attribution intact');
    assert.deepEqual((await (await f.req('member', formPath)).json() as { responseIdentity: unknown }).responseIdentity,
      { kind: 'named', name: 'Member' });
    assert.equal((await f.req('member', formPath, 'POST', { ...second, expectedAnonymous: false })).status, 200);
    assert.deepEqual((await f.get()).rows.map(({ createdBy }) => createdBy), [undefined, 'member']);
    await share(true);
    assert.equal((await f.req('owner', sharingPath, 'PUT', { audience: 'closed' })).status, 200);
    assert.equal((await f.req('owner', sharingPath, 'PUT', { audience: 'workspace' })).status, 200);
    assert.deepEqual((await (await f.req('member', formPath)).json() as { responseIdentity: unknown }).responseIdentity,
      { kind: 'anonymous' });
  } finally { await f.close(); }
});

test('form submission roles grant only the submitted page and allow only its captured answers', async () => {
  const f = await fixture();
  try {
    for (const user of ['member', 'other'])
      f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)").run(f.workspace.id, user);
    await f.mutate({ type: 'property.add', property: { id: 'details', type: 'text', name: 'Details' } });
    await f.mutate({ type: 'property.add', property: { id: 'internal', type: 'text', name: 'Internal' } });
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'survey', type: 'form', form: {
      questions: [{ propertyId: 'title' }, { propertyId: 'details' }], workspaceResponses: true,
    } } });
    const path = `${f.endpoint}/forms/survey`;
    const share = async (submissionAccess: string, workspaceAnonymous = false) => {
      const response = await f.req('owner', `${path}/sharing`, 'PUT', { audience: 'workspace', workspaceAnonymous, submissionAccess });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const post = (body: object) => f.req('member', path, 'POST', body);
    const submit = async (title: string) => {
      const body = { submissionId: crypto.randomUUID(), answers: { title, details: 'Original answer' } };
      const response = await post(body);
      assert.equal(response.status, 200, await response.clone().text());
      return { body, result: await response.json() as { success: boolean; responsePageId?: string } };
    };
    const none = await submit('No grant');
    assert.deepEqual(none.result, { success: true });
    const pages: Record<string, string> = {};
    for (const role of ['view', 'comment', 'edit', 'full'] as const) {
      await share(role);
      const { body, result } = await submit(`Response: ${role}`);
      assert.ok(result.responsePageId);
      pages[role] = result.responsePageId;
      assert.deepEqual(await (await post(body)).json(), result);
      const url = `/api/pages/${result.responsePageId}`;
      assert.equal((await (await f.req('member', url)).json() as { permission: string }).permission, role);
      assert.equal((await f.req('other', url)).status, 403);
      const scoped = `/api/database/submission-pages/${result.responsePageId}`;
      assert.equal((await f.req('other', scoped)).status, 404);
      const page = await (await f.req('member', scoped)).json();
      assert.deepEqual(page, { canEdit: role === 'edit' || role === 'full', cells: { details: 'Original answer' },
        questions: [{ propertyId: 'details', type: 'text', label: 'Details' }] });
    }
    assert.equal((await f.req('member', f.endpoint)).status, 403);
    assert.equal((await f.req('member', `/api/comments/${pages.view}`, 'POST', { text: 'Read-only comment' })).status, 403);
    assert.equal((await f.req('member', `/api/comments/${pages.comment}`, 'POST', { text: 'My page comment' })).status, 200);
    const editPath = `/api/database/submission-pages/${pages.edit}`;
    const changed = { changes: { details: { before: 'Original answer', after: 'Updated answer' } } };
    assert.equal((await f.req('member', `/api/database/submission-pages/${pages.comment}`, 'PUT', changed)).status, 403);
    assert.equal((await f.req('member', editPath, 'PUT', { changes: { internal: { before: null, after: 'Injected' } } })).status, 400);
    assert.equal((await f.req('member', editPath, 'PUT', changed)).status, 200);
    const updated = (await f.get()).rows.find(({ pageId }) => pageId === pages.edit)!;
    assert.equal(updated.cells.details, 'Updated answer');
    assert.equal((await f.req('member', editPath, 'PUT', { changes: { details: { before: 'Original answer', after: 'Stale' } } })).status, 409);
    await f.mutate({ type: 'row.update', id: updated.id, cells: { internal: 'Private review notes' } });
    assert.ok(!(await (await f.req('member', editPath)).text()).includes('Private review notes'));
    const invite = { email: 'other@example.test', permission: 'view' };
    assert.equal((await f.req('member', `/api/pages/${pages.edit}/sharing/people`, 'POST', invite)).status, 403);
    assert.equal((await f.req('member', `/api/pages/${pages.full}/sharing/people`, 'POST', invite)).status, 200);
    assert.equal((await f.req('other', `/api/database/submission-pages/${pages.full}`)).status, 200);
    assert.equal((await f.req('other', f.endpoint)).status, 403);
    assert.equal((await f.req('other', `/api/database/submission-pages/${pages.view}`)).status, 404);
    await share('full', true);
    assert.deepEqual((await submit('Anonymous has no page')).result, { success: true });
    const existingResponses = (await f.get()).rows;
    const afterDeletion = await f.mutate({ type: 'view.delete', id: 'survey' });
    assert.deepEqual(afterDeletion.rows, existingResponses);
    assert.equal((await f.req('member', path)).status, 404);
    assert.equal((await post({ submissionId: crypto.randomUUID(), answers: { title: 'After deletion' } })).status, 404);
    assert.equal((await f.req('member', editPath)).status, 200);
  } finally { await f.close(); }
});

test('moving a form response carries its answer scope through the destination, undo and redo', async () => {
  const f = await fixture();
  try {
    for (const user of ['member', 'other'])
      f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)").run(f.workspace.id, user);
    for (const [id, name] of [['answer', 'Answer'], ['optional', 'Optional'], ['privateNote', 'Private note']])
      await f.mutate({ type: 'property.add', property: { id, type: 'text', name } });
    const destination = await f.create('Private destination');
    const destinationPath = `/api/database/${destination.id}`;
    const targetField = await f.req('owner', destinationPath + '/mutate', 'POST', {
      type: 'property.add', property: { id: 'mappedAnswer', type: 'text', name: 'Answer' },
    });
    assert.equal(targetField.status, 200, await targetField.clone().text());
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'survey', type: 'form', form: {
      questions: [{ propertyId: 'title' }, { propertyId: 'answer' }, { propertyId: 'optional' }], workspaceResponses: true,
    } } });
    const form = `${f.endpoint}/forms/survey`;
    assert.equal((await f.req('owner', form + '/sharing', 'PUT',
      { audience: 'workspace', submissionAccess: 'edit' })).status, 200);
    const sent = await f.req('member', form, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'My response', answer: 'Submitted answer' },
    });
    assert.equal(sent.status, 200, await sent.clone().text());
    const { responsePageId } = await sent.json() as { responsePageId: string };
    assert.ok(responsePageId);
    const row = (await f.get()).rows.find(({ pageId }) => pageId === responsePageId)!;
    await f.mutate({ type: 'row.update', id: row.id, cells: { privateNote: 'Owner review' } });
    const responsePath = `/api/database/submission-pages/${responsePageId}`;
    const expectScope = async (properties: Record<string, DbValue>, labels: string[]) => {
      const response = await f.req('member', responsePath);
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { canEdit: true, cells: properties,
        questions: Object.keys(properties).map((propertyId, index) => ({ propertyId, type: 'text', label: labels[index] })) });
      assert.equal((await f.req('other', responsePath)).status, 404);
    };
    const move = async (body: object, action = '') => {
      const response = await f.req('owner', f.endpoint + '/rows/move' + action, 'POST', body, { 'X-Workspace-Id': f.workspace.id });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { undoId?: string; redoId?: string; movedIds?: string[] };
    };
    await expectScope({ answer: 'Submitted answer', optional: null }, ['Answer', 'Optional']);
    const moved = await move({ rowIds: [row.id], destination: { kind: 'database', databaseId: destination.id } });
    assert.deepEqual(moved.movedIds, [responsePageId]);
    assert.ok(moved.undoId);
    await expectScope({ mappedAnswer: 'Submitted answer' }, ['Answer']);
    assert.equal((await f.req('member', destinationPath)).status, 403);
    assert.equal((await f.req('member', f.endpoint)).status, 403);
    const denied = await f.req('member', responsePath, 'PUT', { changes: { privateNote: { before: 'Owner review', after: 'Changed' } } });
    assert.equal(denied.status, 400);
    const { redoId } = await move({ undoId: moved.undoId }, '/undo');
    assert.ok(redoId);
    await expectScope({ answer: 'Submitted answer', optional: null }, ['Answer', 'Optional']);
    const redone = await move({ redoId }, '/redo');
    assert.deepEqual(redone.movedIds, [responsePageId]);
    await expectScope({ mappedAnswer: 'Submitted answer' }, ['Answer']);
    const edited = await f.req('member', responsePath, 'PUT', {
      changes: { mappedAnswer: { before: 'Submitted answer', after: 'Edited in destination' } },
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const destinationData = await (await f.req('owner', destinationPath)).json() as DbData;
    assert.deepEqual(destinationData.rows.map(({ pageId, cells }) => [pageId, cells.mappedAnswer, cells.privateNote]),
      [[responsePageId, 'Edited in destination', 'Owner review']]);
  } finally { await f.close(); }
});

test('form icons and covers are stored per view and uploaded images follow form access', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const [table] = (await f.get()).views;
    const coverColor = '#d8e8ee';
    const form = { questions: [{ propertyId: 'title' }], workspaceResponses: true as const };
    await f.mutate({ type: 'view.add', view: { ...table, id: 'styled', type: 'form', form } });
    await f.mutate({ type: 'view.add', view: { ...table, id: 'plain', type: 'form', form } });
    const formPath = `${f.endpoint}/forms/styled`;
    const edit = (appearance: object) => f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.update', id: 'styled', patch: { form: { ...form, ...appearance } },
    });
    const getForm = async (actor: string, path: string) => {
      const response = await f.req(actor, path);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { icon?: string; cover?: string };
    };
    assert.equal((await edit({ icon: '🎯', cover: coverColor })).status, 200);
    const themed = await getForm('member', formPath);
    assert.equal(themed.icon, '🎯');
    assert.equal(themed.cover, coverColor);
    const plain = await getForm('member', `${f.endpoint}/forms/plain`);
    assert.equal(plain.icon, undefined);
    assert.equal(plain.cover, undefined);
    const page = await (await f.req('owner', `/api/pages/${f.page.id}`)).json() as Page;
    assert.equal(page.icon, f.page.icon);
    assert.equal(page.cover, f.page.cover);
    assert.equal((await edit({ cover: 'url(https://example.test/track)' })).status, 400);
    assert.equal((await edit({ icon: 'image:javascript:alert(1)' })).status, 400);
    assert.equal((await edit({ cover: 'image:101:https://example.test/a.png' })).status, 400);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
    const upload = async (actor: string) => {
      const body = new FormData();
      body.append('file', new File([new Uint8Array(bytes)], 'decoration.png', { type: 'image/png' }));
      const response = await f.host.fetch(new Request('http://localhost/api/upload', { method: 'POST', body,
        headers: { cookie: f.cookies[actor], 'X-Workspace-Id': f.workspace.id } }));
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { url: string }).url;
    };
    const url = await upload('owner');
    const otherUpload = await upload('member');
    assert.equal((await edit({ cover: `image:0:${otherUpload}` })).status, 403);
    const updated = await edit({ icon: `image:${url}`, cover: `image:0:${url}` });
    assert.equal(updated.status, 200, await updated.clone().text());
    const key = url.split('/').at(-1)!;
    const imageForm = await getForm('member', formPath);
    assert.equal(imageForm.icon, `image:${formPath}/appearance/icon/${key}`);
    assert.equal(imageForm.cover, `image:0:${formPath}/appearance/cover/${key}`);
    assert.equal((await f.req('anonymous', `${formPath}/appearance/cover/${key}`)).status, 401);
    assert.deepEqual(Buffer.from(await (await f.req('member', `${formPath}/appearance/cover/${key}`)).arrayBuffer()), bytes);
    const share = async (audience: 'public' | 'closed') => {
      const response = await f.req('owner', `${formPath}/sharing`, 'PUT', { audience });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { publicToken?: string };
    };
    const publicPath = `/api/form-responses/${(await share('public')).publicToken}`;
    const publicForm = await getForm('anonymous', publicPath);
    assert.equal(publicForm.cover, `image:0:${publicPath}/appearance/cover/${key}`);
    const publicCover = await f.req('anonymous', `${publicPath}/appearance/cover/${key}`);
    assert.equal(publicCover.headers.get('cache-control'), 'no-store');
    assert.equal(publicCover.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await publicCover.arrayBuffer()), bytes);
    assert.equal((await f.req('anonymous', url)).status, 404);
    assert.equal((await f.req('anonymous', `${publicPath}/appearance/cover/${otherUpload.split('/').at(-1)}`)).status, 404);
    const duplicate = await f.mutate({ type: 'view.duplicate', id: 'styled', newId: 'styled-copy' });
    assert.equal(duplicate.views.find(({ id }) => id === 'styled-copy')?.form?.cover, `image:0:${url}`);
    const copyPath = `${f.endpoint}/forms/styled-copy`;
    assert.equal((await getForm('member', copyPath)).cover, `image:0:${copyPath}/appearance/cover/${key}`);
    assert.equal((await f.req('anonymous', `${copyPath}/appearance/cover/${key}`)).status, 401);
    assert.equal((await edit({ icon: `image:${url}` })).status, 200);
    assert.equal((await f.req('anonymous', `${publicPath}/appearance/cover/${key}`)).status, 404);
    assert.equal((await f.req('anonymous', `${publicPath}/appearance/icon/${key}`)).status, 200);
    await share('closed');
    assert.equal((await f.req('anonymous', `${publicPath}/appearance/icon/${key}`)).status, 404);
  } finally { await f.close(); }
});

test('changing a form question type keeps its property and restores earlier answers by type', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', null)).status, 400);
    const options = [{ id: 'option2', name: 'Option 2', color: 'blue' as const },
      { id: 'other', name: 'Other', color: 'gray' as const }];
    await f.mutate({ type: 'property.add', property: { id: 'choice', name: 'Choice', type: 'multi_select', options } });
    await f.mutate({ type: 'property.add', property: { id: 'details', name: 'Details', type: 'text' } });
    const [table] = (await f.get()).views;
    const survey = { ...table, id: 'survey', type: 'form' as const, form: { workspaceResponses: true as const, questions: [
      { propertyId: 'title' }, { propertyId: 'choice', maxChoices: 1 },
      { propertyId: 'details', showWhen: { propertyId: 'choice', optionId: 'option2' } },
    ] } };
    await f.mutate({ type: 'view.add', view: survey });
    await f.mutate({ type: 'view.add', view: { ...survey, id: 'second-form' } });
    const path = `${f.endpoint}/forms/survey`;
    const submit = (title: string, value: DbValue) => f.req('owner', path, 'POST', { submissionId: crypto.randomUUID(),
      answers: { title, choice: value } });
    assert.equal((await submit('First', ['option2'])).status, 200);
    assert.equal((await submit('Second', ['other'])).status, 200);
    const switchType = async (before: 'multi_select' | 'text' | 'number', after: 'multi_select' | 'text' | 'number') => {
      const view = (await f.get()).views.find(({ id }) => id === 'survey')!;
      const change = { type: 'view.update' as const, id: 'survey', patch: { form: view.form },
        formPropertyEdits: [{ id: 'choice', type: before, typeAfter: after }] };
      return await f.mutate(change);
    };
    const changedToText = await switchType('multi_select', 'text');
    assert.equal(changedToText.schema.properties.find(({ id }) => id === 'choice')?.type, 'text');
    assert.deepEqual(changedToText.rows.map(({ cells }) => cells.choice), ['Option 2', 'Other']);
    for (const formView of changedToText.views.filter(({ type }) => type === 'form')) {
      assert.deepEqual(formView.form?.questions.map(({ propertyId }) => propertyId), ['title', 'choice', 'details']);
      assert.ok(formView.form?.questions.every(({ showWhen, maxChoices }) => !showWhen && maxChoices === undefined));
    }
    const numberData = await switchType('text', 'number');
    assert.deepEqual(numberData.rows.map(({ cells }) => cells.choice ?? null), [2, null]);
    assert.equal((await submit('Third', 17)).status, 200);
    const textAgain = await switchType('number', 'text');
    assert.deepEqual(textAgain.rows.map(({ cells }) => cells.choice), ['Option 2', 'Other', '17']);
    const choiceAgain = await switchType('text', 'multi_select');
    assert.deepEqual(choiceAgain.rows.slice(0, 2).map(({ cells }) => cells.choice), [['option2'], ['other']]);
    const choiceProperty = choiceAgain.schema.properties.find(({ id }) => id === 'choice');
    assert.deepEqual(choiceProperty?.options?.slice(0, 2), options);
    assert.equal(choiceProperty?.options?.find(({ id }) => id === (choiceAgain.rows[2].cells.choice as string[])[0])?.name, '17');
    const replay = await switchType('text', 'multi_select');
    assert.deepEqual(replay.rows, choiceAgain.rows);
    const invalid = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.update', id: 'survey', patch: { form: survey.form },
      formPropertyEdits: [{ id: 'title', type: 'title', typeAfter: 'text' }],
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual((await f.get()).rows, choiceAgain.rows);
    const historyCount = () => f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM database_form_property_history WHERE page_id=? AND property_id=?')
      .get(f.page.id, 'choice')!.n;
    assert.ok(Number(historyCount()) > 0);
    await f.mutate({ type: 'property.delete', id: 'choice' });
    assert.ok(Number(historyCount()) > 0);
    const archivePath = `${f.endpoint}/deleted-properties`;
    const { properties } = await (await f.req('owner', archivePath)).json() as { properties: DbDeletedProperty[] };
    const deletion = properties.find(({ id }) => id === 'choice')!;
    assert.equal((await f.req('owner', `${archivePath}/${deletion.deletionId}`, 'DELETE')).status, 200);
    assert.equal(historyCount(), 0);
  } finally { await f.close(); }
});

test('form attachments are staged for one response and downloaded through row or database permissions', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    await f.mutate({ type: 'property.add', property: { id: 'document', name: 'Document', type: 'file' } });
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'attachments', type: 'form', form: {
      questions: [{ propertyId: 'title' }, { propertyId: 'document', required: true }],
    } } });
    const workspaceForm = f.endpoint + '/forms/attachments';
    const share = async (audience: 'public' | 'workspace') => {
      const response = await f.req('owner', workspaceForm + '/sharing', 'PUT', {
        audience, ...(audience === 'workspace' && { submissionAccess: 'view' }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { publicToken?: string };
    };
    const { publicToken } = await share('public');
    const publicForm = `/api/form-responses/${publicToken}`;
    const bytes = new TextEncoder().encode('Example document');
    const rawUpload = (path: string, user?: string, data: Uint8Array = bytes) =>
      f.host.fetch(new Request(`http://localhost${path}`, {
        method: 'POST', headers: { 'X-Form-Filename': encodeURIComponent('견적서.txt'),
          ...(user && { cookie: f.cookies[user] }) }, body: data.slice().buffer,
      }));
    const upload = (path: string, submission: string, user?: string, propertyId = 'document', data?: Uint8Array) =>
      rawUpload(`${path}/files/${submission}/${propertyId}`, user, data);
    const id = crypto.randomUUID();
    assert.equal((await upload(publicForm, id, undefined, 'title')).status, 404);
    assert.equal((await upload(publicForm, id, undefined, 'document', new Uint8Array(5 * 1024 * 1024 + 1))).status, 413);
    const staged = await upload(publicForm, id);
    assert.equal(staged.status, 200, await staged.clone().text());
    const { url } = await staged.json() as { url: string };
    assert.equal((await f.req('owner', url)).status, 404);
    const orphan = await (await upload(publicForm, crypto.randomUUID())).json() as { url: string };
    const submit = (path: string, user: string, submissionId: string, urls?: string[]) =>
      f.req(user, path, 'POST', { submissionId, answers: { title: 'Shared file', ...(urls && { document: urls }) } });
    assert.equal((await submit(publicForm, 'anonymous', id)).status, 400);
    assert.equal((await submit(publicForm, 'anonymous', crypto.randomUUID(), [url])).status, 409);
    const results = await Promise.all([submit(publicForm, 'anonymous', id, [url]), submit(publicForm, 'anonymous', id, [url])]);
    for (const result of results) assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await f.get()).rows.length, 1);
    const file = await f.req('owner', url);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('Content-Disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('견적서.txt')}`);
    assert.equal(await file.text(), 'Example document');
    assert.equal((await f.req('anonymous', url)).status, 404);
    assert.equal((await f.req('member', url)).status, 404);
    await share('workspace');
    const memberId = crypto.randomUUID();
    const memberFile = await upload(workspaceForm, memberId, 'member');
    assert.equal(memberFile.status, 200, await memberFile.clone().text());
    const { url: memberUrl } = await memberFile.json() as { url: string };
    const submitted = await submit(workspaceForm, 'member', memberId, [memberUrl]);
    assert.equal(submitted.status, 200, await submitted.clone().text());
    const { responsePageId } = await submitted.json() as { responsePageId: string };
    const scoped = await f.req('member', `/api/database/submission-pages/${responsePageId}`);
    assert.equal(scoped.status, 200);
    assert.equal((await f.req('member', f.endpoint)).status, 403);
    assert.equal((await f.req('member', memberUrl)).status, 200);
    assert.equal((await f.req('other', memberUrl)).status, 404);
    const row = (await f.get()).rows.find(({ pageId }) => pageId === responsePageId)!;
    const target = await f.create('Moved attachments');
    const moved = await f.req('owner', f.endpoint + '/rows/move', 'POST', {
      rowIds: [row.id], destination: { kind: 'database', databaseId: target.id },
    }, { 'X-Workspace-Id': f.workspace.id });
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.equal((await f.req('member', memberUrl)).status, 200);
    assert.equal((await f.req('other', memberUrl)).status, 404);
    const responseEndpoint = `/api/database/submission-pages/${responsePageId}`;
    const editUpload = responseEndpoint + '/files/document';
    assert.equal((await rawUpload(editUpload, 'member')).status, 403);
    assert.equal((await rawUpload(editUpload, 'other')).status, 404);
    const grantEdit = async (user: string) => {
      const grant = await f.req('owner', `/api/pages/${responsePageId}/sharing/people`, 'POST', {
        email: `${user}@example.test`, permission: 'edit',
      });
      assert.equal(grant.status, 200, await grant.clone().text());
    };
    await grantEdit('member');
    await grantEdit('other');
    assert.equal((await rawUpload(responseEndpoint + '/files/title', 'member')).status, 404);
    const addedFile = await rawUpload(editUpload, 'member', new TextEncoder().encode('Added file'));
    assert.equal(addedFile.status, 200, await addedFile.clone().text());
    const { url: addedUrl } = await addedFile.json() as { url: string };
    const alternateFile = await rawUpload(editUpload, 'other', new TextEncoder().encode('Replacement file'));
    assert.equal(alternateFile.status, 200, await alternateFile.clone().text());
    const { url: replacementUrl } = await alternateFile.json() as { url: string };
    const edit = (actor: string, before: string[], after: string[]) => f.req(actor, responseEndpoint, 'PUT', {
      changes: { document: { before, after } },
    });
    assert.equal((await f.req('owner', addedUrl)).status, 404);
    assert.equal((await edit('member', [memberUrl], [memberUrl, replacementUrl])).status, 409);
    const addition = await Promise.all([
      edit('member', [memberUrl], [memberUrl, addedUrl]),
      edit('member', [memberUrl], [memberUrl, addedUrl]),
    ]);
    for (const result of addition) assert.equal(result.status, 200, await result.clone().text());
    assert.equal(await (await f.req('member', addedUrl)).text(), 'Added file');
    assert.equal((await f.req('member', memberUrl)).status, 200);
    assert.equal((await edit('other', [memberUrl], [replacementUrl])).status, 409);
    const replacement = await edit('other', [memberUrl, addedUrl], [replacementUrl]);
    assert.equal(replacement.status, 200, await replacement.clone().text());
    assert.equal(await (await f.req('member', replacementUrl)).text(), 'Replacement file');
    assert.equal((await f.req('owner', addedUrl)).status, 404);
    await discardExpiredFormUploads(f.host.bindings.DB, f.host.bindings.BUCKET, Date.now() + 31 * 60_000);
    assert.equal(await f.host.bindings.BUCKET.get(orphan.url.slice(9)), null);
    assert.equal((await f.req('owner', url)).status, 200);
    assert.equal((await f.req('member', replacementUrl)).status, 200);
  } finally { await f.close(); }
});

test('people questions enforce member selection and disappear from public forms', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    await f.mutate({ type: 'property.add', property: { id: 'contact', name: 'Contact', type: 'person' } });
    const [table] = (await f.get()).views;
    const view = { ...table, id: 'contacts', type: 'form' as const, form: { questions: [
      { propertyId: 'title' }, { propertyId: 'contact', label: 'Contact person', maxChoices: 1, required: true as const },
    ] } };
    await f.mutate({ type: 'view.add', view });
    const form = `${f.endpoint}/forms/contacts`;
    const people = form + '/people';
    const member = { id: 'member', name: 'Member' };
    const owner = { id: 'owner', name: 'Owner' };
    const setSharing = async (audience: 'workspace' | 'public') => {
      const response = await f.req('owner', form + '/sharing', 'PUT', { audience, submissionAccess: 'edit' });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { publicToken?: string; publicExcludedQuestions: string[] };
    };
    assert.equal((await f.req('owner', people)).status, 404);
    assert.deepEqual(await (await f.req('owner', people + '?preview=true&q=Mem')).json(), [member]);
    assert.deepEqual((await setSharing('workspace')).publicExcludedQuestions, ['Contact person']);
    assert.equal((await f.req('', people)).status, 401);
    assert.equal((await f.req('other', people)).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'other@example.test', permission: 'view',
    })).status, 200);
    assert.equal((await f.req('other', people + '?preview=true')).status, 403);
    assert.deepEqual(await (await f.req('other', people)).json(), [{ id: 'other', name: 'Other' }]);
    const roster = await f.req('member', people);
    assert.equal(roster.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await roster.json(), [member, owner]);
    assert.deepEqual(await (await f.req('member', people + '?q=oWne')).json(), [owner]);
    const submit = (actor: string, path: string, contact?: string[]) => f.req(actor, path, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'A response', ...(contact && { contact }) },
    });
    for (const selection of [undefined, ['member', 'owner'], ['other'], ['unknown']])
      assert.equal((await submit('member', form, selection)).status, 400);
    assert.equal((await submit('other', form, ['owner'])).status, 400);
    const submitted = await submit('member', form, ['owner']);
    assert.equal(submitted.status, 200, await submitted.clone().text());
    const { responsePageId } = await submitted.json() as { responsePageId: string };
    assert.ok(responsePageId);
    const responsePath = `/api/database/submission-pages/${responsePageId}`;
    assert.equal((await f.req('other', responsePath + '/people')).status, 403);
    const scoped = await (await f.req('member', responsePath)).json() as { people: unknown; cells: Record<string, unknown> };
    assert.deepEqual(scoped.people, [owner]);
    assert.deepEqual(scoped.cells.contact, ['owner']);
    assert.deepEqual(await (await f.req('member', responsePath + '/people?q=mem')).json(), [member]);
    const update = (after: string[]) => f.req('member', responsePath, 'PUT', { changes: { contact: { before: ['owner'], after } } });
    assert.equal((await update(['other'])).status, 400);
    const edited = await update(['member']);
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.deepEqual((await edited.json() as { people: unknown }).people, [member]);
    assert.equal((await update(['owner'])).status, 409);

    const shared = await setSharing('public');
    assert.ok(shared.publicToken);
    assert.deepEqual(shared.publicExcludedQuestions, ['Contact person']);
    const publicPath = `/api/form-responses/${shared.publicToken}`;
    const publicForm = await (await f.req('', publicPath)).json() as { questions: Array<{ propertyId: string }> };
    assert.deepEqual(publicForm.questions.map(({ propertyId }) => propertyId), ['title']);
    assert.equal((await f.req('', publicPath + '/people')).status, 401);
    assert.equal((await f.req('member', publicPath + '/people')).status, 404);
    assert.equal((await f.req('member', people)).status, 404);
    assert.equal((await submit('', publicPath, ['owner'])).status, 400);
    assert.equal((await submit('', publicPath)).status, 200);
    const saved = await f.get();
    assert.equal(saved.views.find(({ id }) => id === view.id)?.form?.questions[1].maxChoices, 1);
    assert.deepEqual(saved.rows.map(({ cells }) => cells.contact), [['member'], undefined]);
  } finally { await f.close(); }
});

test('place questions store validated coordinates and only active public forms can search places', async (context) => {
  const f = await fixture();
  try {
    const lookups: URL[] = [];
    context.mock.method(globalThis, 'fetch', async (input: URL | string) => {
      const url = new URL(input);
      lookups.push(url);
      return Response.json({ features: [
        { geometry: { type: 'Point', coordinates: [2.2945, 48.8584] }, properties: { name: 'Eiffel Tower', city: 'Paris', country: 'France' } },
        { geometry: { type: 'Point', coordinates: [190, 50] }, properties: { name: 'Invalid' } },
      ] });
    });
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'property.add', property: { id: 'visit', name: 'Visit', type: 'place' } });
    await f.mutate({ type: 'view.add', view: { ...table, id: 'visit-form', type: 'form', form: {
      questions: [{ propertyId: 'title' }, { propertyId: 'visit', required: true }], workspaceResponses: true,
    } } });
    const workspacePath = `${f.endpoint}/forms/visit-form`;
    const publication = await f.req('owner', `${workspacePath}/sharing`, 'PUT', { audience: 'public' });
    assert.equal(publication.status, 200);
    const { publicToken } = await publication.json() as DbFormSharing;
    const target = `/api/form-responses/${publicToken}`;
    assert.equal((await f.req('anonymous', '/api/places?q=Eiffel')).status, 401);
    assert.equal((await f.req('anonymous', '/api/form-responses/missing/places?q=Eiffel')).status, 404);
    assert.equal((await f.req('anonymous', `${target}/places?lat=99&lon=2`)).status, 400);
    assert.equal(lookups.length, 0);
    const location = ['Eiffel Tower', 'Paris, France', 48.8584, 2.2945];
    const response = await f.req('anonymous', `${target}/places?${new URLSearchParams({ q: '에펠탑', lang: 'ko' })}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), [location]);
    assert.equal(lookups[0].host, 'photon.komoot.io');
    assert.equal(lookups[0].searchParams.get('q'), '에펠탑');
    assert.equal(lookups[0].searchParams.has('lang'), false);
    const reverse = await f.req('owner', '/api/places?lat=48.8584&lon=2.2945&lang=en');
    assert.equal(reverse.status, 200);
    assert.equal(lookups[1].pathname, '/reverse');
    assert.equal(lookups[1].searchParams.get('lang'), 'en');

    const respond = (visit: unknown) => f.req('anonymous', target, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'Trip', visit },
    });
    for (const invalid of [null, 'Paris', ['Paris', '', 91, 2], ['Paris', '', null, null]])
      assert.equal((await respond(invalid)).status, 400);
    const submitted = await respond(location);
    assert.equal(submitted.status, 200, await submitted.clone().text());
    assert.deepEqual((await f.get()).rows[0].cells.visit, location);
    assert.equal((await f.req('owner', `${workspacePath}/sharing`, 'PUT', { audience: 'closed' })).status, 200);
    assert.equal((await f.req('anonymous', `${target}/places?q=Eiffel`)).status, 404);
    assert.equal(lookups.length, 2);
  } finally { await f.close(); }
});

test('form relation answers only use readable, live rows from the configured target', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const target = await f.create('Related projects');
    const targetPath = `/api/database/${target.id}`;
    const targetSharing = `/api/pages/${target.id}/sharing`;
    const setTargetVisibility = async (access: 'link' | 'restricted') => {
      assert.equal((await f.req('owner', targetSharing, 'PUT', { access, permission: 'view' })).status, 200);
    };
    const stamp = new Date().toISOString();
    for (const [id, title] of [['alpha', 'Alpha project'], ['beta', 'Beta project'], ['hidden', 'Archived project']]) {
      const created = await f.req('owner', `${targetPath}/mutate`, 'POST', {
        type: 'row.add', row: { id, cells: { title }, createdAt: stamp, updatedAt: stamp },
      });
      assert.equal(created.status, 200, await created.clone().text());
    }
    const openRow = async (id: string) => {
      const result = await f.req('owner', `${targetPath}/row/${id}/page`);
      assert.equal(result.status, 200);
      return (await result.json() as { pageId: string }).pageId;
    };
    await openRow('alpha');
    const archived = await openRow('hidden');
    assert.equal((await f.req('owner', `/api/pages/${archived}/archive`, 'PUT', { archived: true })).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'project', name: 'Related project', type: 'relation',
      relation: { databaseId: target.id } } });
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'relations', type: 'form', form: { questions: [
      { propertyId: 'title' }, { propertyId: 'project', required: true, maxChoices: 1 },
    ] } } });
    const form = `${f.endpoint}/forms/relations`;
    const pickPath = `${form}/relations/project`;
    const openForm = async (audience: 'workspace' | 'public') => {
      const opened = await f.req('owner', `${form}/sharing`, 'PUT', { audience, submissionAccess: 'edit' });
      assert.equal(opened.status, 200, await opened.clone().text());
      return await opened.json() as { publicToken?: string; publicExcludedQuestions?: string[]; publicRelationQuestions?: string[] };
    };
    await openForm('workspace');
    const alpha = { id: 'alpha', name: 'Alpha project' };
    assert.deepEqual(await (await f.req('owner', `${pickPath}?preview=true&q=AlPhA`)).json(), [alpha]);
    assert.deepEqual(await (await f.req('member', pickPath)).json(), []);
    const submit = (actor: string, path: string, project?: string[]) => f.req(actor, path, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'Request', ...(project && { project }) },
    });
    assert.equal((await submit('member', form, ['alpha'])).status, 400);
    assert.equal((await f.req('owner', `${targetSharing}/people`, 'POST', { email: 'member@example.test', permission: 'view' })).status, 200);
    const allowed = await f.req('member', pickPath);
    assert.equal(allowed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await allowed.json(), [alpha, { id: 'beta', name: 'Beta project' }]);
    for (const invalid of [undefined, ['unknown'], ['hidden'], ['alpha', 'beta']])
      assert.equal((await submit('member', form, invalid)).status, 400);
    const response = await submit('member', form, ['alpha']);
    assert.equal(response.status, 200, await response.clone().text());
    const { responsePageId } = await response.json() as { responsePageId: string };
    const receipt = `/api/database/submission-pages/${responsePageId}`;
    assert.deepEqual((await (await f.req('member', receipt)).json() as { relatedPages: unknown }).relatedPages, { project: [alpha] });
    assert.deepEqual(await (await f.req('member', `${receipt}/relations/project?q=beta`)).json(), [{ id: 'beta', name: 'Beta project' }]);
    const edit = await f.req('member', receipt, 'PUT', { changes: { project: { before: ['alpha'], after: ['beta'] } } });
    assert.equal(edit.status, 200, await edit.clone().text());
    assert.deepEqual((await edit.json() as { cells: Record<string, unknown> }).cells.project, ['beta']);

    const shared = await openForm('public');
    assert.ok(shared.publicToken);
    assert.deepEqual(shared.publicExcludedQuestions, ['Related project']);
    const publicPath = `/api/form-responses/${shared.publicToken}`;
    const publicQuestions = async () => (
      (await (await f.req('', publicPath)).json()) as { questions: Array<{ propertyId: string }> }
    ).questions.map(({ propertyId }) => propertyId);
    const publicPickPath = `${publicPath}/relations/project`;
    assert.deepEqual(await publicQuestions(), ['title']);
    assert.equal((await f.req('owner', publicPickPath)).status, 404);
    assert.equal((await submit('', publicPath, ['alpha'])).status, 400);
    assert.equal((await submit('', publicPath)).status, 200);
    await setTargetVisibility('link');
    assert.deepEqual((await openForm('public')).publicRelationQuestions, ['project']);
    assert.deepEqual(await publicQuestions(), ['title', 'project']);
    assert.deepEqual(await (await f.req('', publicPickPath + '?q=alpha')).json(), [alpha]);
    assert.equal((await submit('', publicPath)).status, 400);
    assert.equal((await submit('', publicPath, ['hidden'])).status, 400);
    const publicAnswer = await submit('', publicPath, ['alpha']);
    assert.equal(publicAnswer.status, 200, await publicAnswer.clone().text());
    await setTargetVisibility('restricted');
    assert.deepEqual(await publicQuestions(), ['title']);
    assert.equal((await f.req('', publicPickPath)).status, 404);
    assert.equal((await submit('', publicPath, ['alpha'])).status, 400);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.project), [['beta'], undefined, ['alpha']]);

    const publicationPath = `/api/hosting/pages/${target.id}/publication`;
    const publish = async () => {
      const published = await f.req('owner', publicationPath, 'PUT', { title: target.title, content: '{}' });
      assert.equal(published.status, 200, await published.clone().text());
      return (await published.json() as { publication: { slug: string; updatedAt: number } }).publication;
    };
    const original = await publish();
    assert.deepEqual((await openForm('public')).publicRelationQuestions, ['project']);
    assert.deepEqual(await publicQuestions(), ['title', 'project']);
    assert.equal((await f.req('', targetPath)).status, 401);
    const updateTarget = async (body: object) => {
      const result = await f.req('owner', `${targetPath}/mutate`, 'POST', body);
      assert.equal(result.status, 200, await result.clone().text());
    };
    await updateTarget({ type: 'row.update', id: 'alpha', cells: { title: 'Renamed project' } });
    await updateTarget({ type: 'row.add', row: { id: 'unpublished', cells: { title: 'Unpublished project' },
      createdAt: stamp, updatedAt: stamp } });
    assert.deepEqual(await (await f.req('', publicPickPath)).json(), [alpha, { id: 'beta', name: 'Beta project' }]);
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Renamed`)).json(), []);
    assert.equal((await submit('', publicPath, ['unpublished'])).status, 400);
    const siteAnswer = await submit('', publicPath, ['alpha']);
    assert.equal(siteAnswer.status, 200, await siteAnswer.clone().text());

    await setTargetVisibility('link');
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Renamed`)).json(), [{ id: 'alpha', name: 'Renamed project' }]);
    await setTargetVisibility('restricted');
    const republished = await publish();
    assert.equal(republished.slug, original.slug);
    assert.ok(republished.updatedAt > original.updatedAt);
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Renamed`)).json(), [{ id: 'alpha', name: 'Renamed project' }]);
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Unpublished`)).json(), [{ id: 'unpublished', name: 'Unpublished project' }]);
    await updateTarget({ type: 'row.delete', id: 'beta' });
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Beta`)).json(), []);
    assert.equal((await submit('', publicPath, ['beta'])).status, 400);
    const recreatedAt = new Date(Date.parse(stamp) + 1000).toISOString();
    await updateTarget({ type: 'row.add', row: { id: 'beta', cells: { title: 'Replacement project' },
      createdAt: recreatedAt, updatedAt: recreatedAt } });
    assert.deepEqual(await (await f.req('', `${publicPickPath}?q=Beta`)).json(), []);
    assert.equal((await submit('', publicPath, ['beta'])).status, 400);

    assert.equal((await f.req('owner', publicationPath, 'DELETE')).status, 200);
    assert.deepEqual(await publicQuestions(), ['title']);
    assert.equal((await f.req('', publicPickPath)).status, 404);
    assert.equal((await submit('', publicPath, ['alpha'])).status, 400);
    assert.deepEqual((await f.get()).rows.slice(-2).map(({ cells }) => cells.project), [['alpha'], ['alpha']]);
  } finally { await f.close(); }
});

test('form submissions synchronize reciprocal links without taking over a one-page back-link', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const target = await f.create('Reciprocal form targets');
    const targetPath = `/api/database/${target.id}`;
    const stamp = new Date().toISOString();
    const changeTarget = async (action: DbMutation) => {
      const result = await f.req('owner', `${targetPath}/mutate`, 'POST', action);
      assert.equal(result.status, 200, await result.clone().text());
    };
    for (const id of ['alpha', 'beta', 'gamma']) await changeTarget({
      type: 'row.add', row: { id, cells: { title: id }, createdAt: stamp, updatedAt: stamp },
    });
    const share = await f.req('owner', `/api/pages/${target.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal(share.status, 200, await share.clone().text());
    assert.equal((await f.req('owner', `/api/pages/${target.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    const paired = await f.mutate({ type: 'property.add', property: { id: 'project', type: 'relation', name: 'Project',
      relation: { databaseId: target.id } }, inverseName: 'Responses' });
    const inverse = paired.schema.properties.find(({ id }) => id === 'project')?.relation?.inversePropertyId;
    assert.ok(inverse);
    const readTarget = async () => await (await f.req('owner', targetPath)).json() as DbData;
    const responseLinks = async (id: string) => (await readTarget()).rows.find((row) => row.id === id)?.cells[inverse];
    await f.mutate({ type: 'view.add', view: { ...paired.views[0], id: 'paired-form', type: 'form',
      form: { questions: [{ propertyId: 'title' }, { propertyId: 'project', required: true }] } } });
    const form = `${f.endpoint}/forms/paired-form`;
    const shareForm = (audience: 'workspace' | 'public') =>
      f.req('owner', `${form}/sharing`, 'PUT', { audience, submissionAccess: 'edit' });
    const submit = (actor: string, path: string, project: string, submissionId = crypto.randomUUID()) =>
      f.req(actor, path, 'POST', { submissionId, answers: { title: project, project: [project] } });
    assert.equal((await shareForm('workspace')).status, 200);
    assert.equal((await f.req('member', `${targetPath}/mutate`, 'POST', {
      type: 'row.update', id: 'alpha', cells: { title: 'Direct modification' },
    })).status, 403);
    const named = await submit('member', form, 'alpha');
    assert.equal(named.status, 200, await named.clone().text());
    const { responsePageId } = await named.json() as { responsePageId: string };
    const namedRow = (await f.get()).rows.find(({ pageId }) => pageId === responsePageId);
    assert.ok(namedRow);
    assert.deepEqual(await responseLinks('alpha'), [namedRow.id]);

    const edited = await f.req('member', `/api/database/submission-pages/${responsePageId}`, 'PUT', {
      changes: { project: { before: ['alpha'], after: ['beta'] } },
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.deepEqual(await responseLinks('alpha') ?? [], []);
    assert.deepEqual(await responseLinks('beta'), [namedRow.id]);

    const opened = await shareForm('public');
    assert.equal(opened.status, 200, await opened.clone().text());
    const { publicToken } = await opened.json() as { publicToken: string };
    const publicPath = `/api/form-responses/${publicToken}`;
    const publicResponse = await submit('', publicPath, 'alpha');
    assert.equal(publicResponse.status, 200, await publicResponse.clone().text());
    const anonymous = (await f.get()).rows.find(({ cells }) => cells.title === 'alpha' &&
      Array.isArray(cells.project) && cells.project[0] === 'alpha');
    assert.ok(anonymous);
    assert.equal(anonymous.createdBy, undefined);
    assert.deepEqual(await responseLinks('alpha'), [anonymous.id]);

    await changeTarget({ type: 'property.update', id: inverse, patch: {
      relation: { databaseId: f.page.id, limit: 1 },
    } });
    const occupied = await submit('', publicPath, 'beta');
    assert.equal(occupied.status, 409, await occupied.clone().text());
    assert.deepEqual(await responseLinks('beta'), [namedRow.id]);
    assert.equal((await f.get()).rows.length, 2);

    const retryId = crypto.randomUUID();
    f.db.sqlite.exec(`CREATE TEMP TRIGGER reject_form_inverse BEFORE UPDATE ON page_content
      WHEN OLD.page_id='${target.id}' BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const rejected = await submit('', publicPath, 'gamma', retryId);
      assert.equal(rejected.status, 409, await rejected.clone().text());
      assert.equal((await f.get()).rows.length, 2);
      assert.deepEqual(await responseLinks('gamma') ?? [], []);
    } finally { f.db.sqlite.exec('DROP TRIGGER reject_form_inverse'); }
    const retried = await submit('', publicPath, 'gamma', retryId);
    assert.equal(retried.status, 200, await retried.clone().text());
    const gammaResponse = (await f.get()).rows.find(({ cells }) => cells.title === 'gamma');
    assert.ok(gammaResponse);
    assert.deepEqual(await responseLinks('gamma'), [gammaResponse.id]);
  } finally { await f.close(); }
});

test('map views create a location once and remember only a valid place property', async () => {
  const f = await fixture();
  try {
    await f.addRow('old-row', 'Unmapped row');
    const before = await f.get();
    const [table] = before.views;
    const map: DbMutation = { type: 'view.add', view: { ...table, id: 'map-view', type: 'map', name: 'Destinations' }, mapPlaceName: '위치' };
    const created = await f.mutate(map);
    const [first] = created.schema.properties.filter(({ type }) => type === 'place');
    assert.equal(first.name, '위치');
    assert.deepEqual(created.rows, before.rows);
    assert.equal((await f.mutate(map)).revision, created.revision);
    await f.mutate({ type: 'property.add', property: { id: 'alternative', type: 'place', name: 'Alternative' } });
    const change = (mapBy: string) => f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.update', id: 'map-view', patch: { mapBy },
    });
    assert.equal((await change(table.propertyOrder[0])).status, 400);
    assert.equal((await change('alternative')).status, 200);
    assert.equal((await f.get()).views.find(({ id }) => id === 'map-view')?.mapBy, 'alternative');
    const linkHost = await f.create('Linked map host', 'doc');
    const link = crypto.randomUUID();
    const linked = await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id: link, pageId: linkHost.id, view: { ...map.view, id: link, mapBy: 'alternative' },
    });
    assert.equal(linked.status, 200, await linked.clone().text());
    const readLink = async () => (await (await f.req('owner', `/api/database/linked/${link}`)).json() as { data: DbData }).data;
    assert.equal((await readLink()).views[0].mapBy, 'alternative');
    await f.mutate({ type: 'property.delete', id: 'alternative' });
    assert.equal((await f.get()).views.find(({ id }) => id === 'map-view')?.mapBy, undefined);
    assert.equal((await readLink()).views[0].mapBy, undefined);
    assert.equal((await f.get()).schema.properties.filter(({ type }) => type === 'place').length, 1);

    const host = await f.create('Map command', 'doc');
    const anchorId = 'map-anchor';
    const documentPath = `/api/pages/${host.id}`;
    assert.equal((await f.req('owner', `${documentPath}/content`, 'PUT', {
      content: JSON.stringify([{ id: anchorId, type: 'paragraph', props: {}, content: [], children: [] }]),
    })).status, 200);
    const mapId = crypto.randomUUID();
    const insert = await f.req('owner', `${documentPath}/database-block`, 'POST', { id: mapId, anchorId, mode: 'map' }, { 'X-App-Locale': 'ko' });
    assert.equal(insert.status, 200, await insert.clone().text());
    const source = await f.req('owner', `/api/database/${mapId}`);
    const data = await source.json() as DbData;
    assert.equal(data.views[0].type, 'map');
    assert.equal(data.views[0].mapBy, 'location');
    assert.equal(data.schema.properties.find(({ id }) => id === 'location')?.type, 'place');
  } finally { await f.close(); }
});

test('conditional form questions validate, store, and share only the selected branches', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const option = (id: string) => ({ id, name: id, color: 'default' as const });
    await f.mutate({ type: 'property.add', property: { id: 'topic', name: 'Topic', type: 'multi_select', options: ['a', 'b'].map(option) } });
    await f.mutate({ type: 'property.add', property: { id: 'more', name: 'More', type: 'select', options: ['yes', 'no'].map(option) } });
    for (const id of ['details', 'cost']) await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    const [table] = (await f.get()).views;
    const questions = [
      { propertyId: 'title' },
      { propertyId: 'topic', required: true as const },
      { propertyId: 'cost', required: true as const, showWhen: { propertyId: 'topic', optionId: 'b' } },
      { propertyId: 'more', required: true as const, showWhen: { propertyId: 'topic', optionId: 'a' } },
      { propertyId: 'details', required: true as const, showWhen: { propertyId: 'more', optionId: 'yes' } },
    ];
    const form = { questions, workspaceResponses: true as const };
    const added = await f.mutate({ type: 'view.add', view: { ...table, id: 'conditional', type: 'form', form } });
    assert.deepEqual(added.views.find(({ id }) => id === 'conditional')?.form?.questions.map(({ propertyId }) => propertyId),
      ['title', 'topic', 'more', 'details', 'cost']);
    const url = f.endpoint + '/forms/conditional';
    const sharing = await f.req('owner', url + '/sharing', 'PUT', { audience: 'workspace', submissionAccess: 'edit' });
    assert.equal(sharing.status, 200);
    const post = (answers: object) => f.req('member', url, 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'Request', ...answers },
    });
    assert.equal((await post({ topic: ['a'] })).status, 400);
    assert.equal((await post({ topic: ['a', 'b'], more: 'no' })).status, 400);
    assert.equal((await post({ topic: ['a'], more: 'yes' })).status, 400);
    const observed = await post({ topic: ['b'], cost: '100', more: 'yes', details: 'Hidden answer' });
    assert.equal(observed.status, 200, await observed.clone().text());
    const { responsePageId } = await observed.json() as { responsePageId: string };
    const scoped = await (await f.req('member', `/api/database/submission-pages/${responsePageId}`)).json() as { cells: object };
    assert.deepEqual(scoped.cells, { topic: ['b'], cost: '100' });
    const both = await post({ topic: ['a', 'b'], more: 'yes', details: 'Visible nested answer', cost: '200' });
    assert.equal(both.status, 200, await both.clone().text());
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells), [
      { title: 'Request', topic: ['b'], cost: '100' },
      { title: 'Request', topic: ['a', 'b'], more: 'yes', details: 'Visible nested answer', cost: '200' },
    ]);
    const update = (nextQuestions: object[]) => f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'view.update', id: 'conditional', patch: { form: { ...form, questions: nextQuestions } },
    });
    assert.equal((await update(questions.map((question) => question.propertyId === 'topic'
      ? { ...question, showWhen: { propertyId: 'more', optionId: 'yes' } } : question))).status, 400);
    assert.equal((await update(questions.map((question) => question.propertyId === 'cost'
      ? { ...question, showWhen: { propertyId: 'topic', optionId: 'absent' } } : question))).status, 400);
    const changed = await f.mutate({ type: 'property.update', id: 'topic', patch: { options: [option('b')] } });
    assert.deepEqual(changed.views.find(({ id }) => id === 'conditional')?.form?.questions.map(({ propertyId }) => propertyId),
      ['title', 'topic', 'cost']);
    assert.equal(changed.rows[1].cells.details, 'Visible nested answer');
  } finally { await f.close(); }
});

test('new text questions use single-line answers and configured or older multiline questions retain line breaks', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'notes', type: 'text', name: 'Notes' } });
    const [table] = (await f.get()).views;
    const form = { questions: [{ propertyId: 'notes', required: true as const }], workspaceResponses: true as const };
    const add = await f.mutate({ type: 'view.add', view: { ...table, id: 'intake', type: 'form', form } });
    const url = f.endpoint + '/forms/intake';
    const post = (notes: string) => f.req('owner', url, 'POST', { submissionId: crypto.randomUUID(), answers: { notes } });
    const config = (longAnswer: unknown) => f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'view.update', id: 'intake', patch: { form: { ...form, questions: [{ ...form.questions[0], longAnswer }] } },
    });
    assert.equal((await config('yes')).status, 400);
    const responseSchema = async () => await (await f.req('owner', url)).json() as { questions: Array<{ longAnswer?: boolean }> };
    assert.equal((await responseSchema()).questions[0].longAnswer, false);
    assert.equal((await post('\n\r')).status, 400);
    assert.equal((await post('Part one\r\nPart two\nPart three')).status, 200);
    assert.equal((await config(true)).status, 200);
    assert.equal((await responseSchema()).questions[0].longAnswer, true);
    assert.equal((await post('Long one\nLong two')).status, 200);
    const position = add.views.findIndex(({ id }) => id === 'intake');
    f.db.sqlite.prepare('UPDATE page_content SET content=json_remove(content,?) WHERE page_id=?')
      .run(`$.views[${position}].form.questions[0].longAnswer`, f.page.id);
    assert.equal((await responseSchema()).questions[0].longAnswer, undefined);
    assert.equal((await post('Legacy one\nLegacy two')).status, 200);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.notes),
      ['Part one Part two Part three', 'Long one\nLong two', 'Legacy one\nLegacy two']);
  } finally { await f.close(); }
});

test('choice questions persist display and description and enforce cardinality only on new form responses', async () => {
  const f = await fixture();
  try {
    const options = ['red', 'green', 'blue'].map((id) => ({ id, name: id, color: 'default' as const }));
    await f.mutate({ type: 'property.add', property: { id: 'tags', name: 'Tags', type: 'multi_select', options } });
    const allTags = options.map(({ id }) => id);
    const stamp = new Date().toISOString();
    await f.mutate({ type: 'row.add', row: { id: 'before-form', cells: { title: 'Existing', tags: allTags },
      createdAt: stamp, updatedAt: stamp } });
    const [table] = (await f.get()).views;
    const question = { propertyId: 'tags', required: true as const, description: 'Pick a color.',
      choiceDisplay: 'dropdown' as const, maxChoices: 1 };
    const form = { title: 'Choices', questions: [question], workspaceResponses: true as const };
    await f.mutate({ type: 'view.add', view: { ...table, id: 'form', type: 'form', form } });
    const formPath = `${f.endpoint}/forms/form`;
    const schema = await f.req('owner', formPath);
    assert.equal(schema.status, 200);
    assert.deepEqual(await schema.json(), { title: 'Choices', responseIdentity: { kind: 'named', name: 'Owner' }, questions: [{ ...question, label: 'Tags',
      type: 'multi_select', options }] });
    const submissionId = crypto.randomUUID();
    const send = (tags: string[]) => f.req('owner', formPath, 'POST', { submissionId, answers: { tags } });
    assert.equal((await send([])).status, 400);
    assert.equal((await send(['red', 'green'])).status, 400);
    assert.equal((await send(['stale-option-id'])).status, 400);
    assert.equal((await send(['green'])).status, 200);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.tags), [allTags, ['green']]);
    const update = (questions: object[]) => f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.update', id: 'form', patch: { form: { ...form, questions } },
    });
    assert.equal((await update([{ ...question, maxChoices: 0 }])).status, 400);
    assert.equal((await update([{ ...question, choiceDisplay: 'other' }])).status, 400);
    const duplicated = await f.mutate({ type: 'view.duplicate', id: 'form', newId: 'form-copy' });
    assert.deepEqual(duplicated.views.find(({ id }) => id === 'form-copy')?.form?.questions, [question]);
    const converted = await f.mutate({ type: 'property.update', id: 'tags', patch: { type: 'text' } });
    assert.deepEqual(converted.views.find(({ id }) => id === 'form')?.form?.questions,
      [{ propertyId: 'tags', required: true, description: 'Pick a color.' }]);
  } finally { await f.close(); }
});

test('form email copies follow committed submissions, current permissions, and recipient preferences', async () => {
  const f = await fixture({ FORM_EMAIL_FROM: 'Quilt <forms@example.test>', RESEND_API_KEY: 'test-only' });
  try {
    await f.mutate({ type: 'property.add', property: { id: 'color', name: 'Color', type: 'multi_select',
      options: [{ id: 'violet_internal_id', name: 'Violet', color: 'purple' }] } });
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'feedback', type: 'form', form: {
      title: 'Feedback', questions: [{ propertyId: 'title', label: 'Comment' }, { propertyId: 'color' }],
    } } });
    for (const [user, permission] of [['member', 'edit'], ['other', 'view']]) {
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
        email: `${user}@example.test`, permission,
      })).status, 200);
    }
    const shared = await f.req('owner', `${f.endpoint}/forms/feedback/sharing`, 'PUT', { audience: 'public' });
    assert.equal(shared.status, 200, await shared.clone().text());
    const { publicToken } = await shared.json() as { publicToken: string };
    const preference = `${f.endpoint}/forms/feedback/email-copy`;
    const subscribe = (user: string, enabled = true) => f.req(user, preference, 'PUT', { enabled, recipient: 'ignored@example.test' });
    assert.equal((await subscribe('anonymous')).status, 401);
    assert.equal((await subscribe('other')).status, 403);
    assert.deepEqual(await (await f.req('owner', preference)).json(), { enabled: false, mailConfigured: true, emailVerified: true });
    f.db.sqlite.prepare("UPDATE users SET email_verified=0 WHERE id='member'").run();
    assert.equal((await subscribe('member')).status, 409);
    f.db.sqlite.prepare("UPDATE users SET email_verified=1 WHERE id='member'").run();
    for (const user of ['owner', 'member']) {
      const subscription = await subscribe(user);
      assert.equal(subscription.status, 200, await subscription.clone().text());
      assert.deepEqual(await subscription.json(), { enabled: true, mailConfigured: true, emailVerified: true });
    }
    const post = (submissionId: string, title: string, color = ['violet_internal_id']) =>
      f.req('anonymous', `/api/form-responses/${publicToken}`, 'POST', { submissionId, answers: { title, color } });
    const firstId = crypto.randomUUID();
    assert.equal((await post(crypto.randomUUID(), 'Invalid color', ['invalid'])).status, 400);
    const saved = await Promise.all([post(firstId, 'One response'), post(firstId, 'One response')]);
    assert.ok(saved.every(({ status }) => status === 200));
    assert.equal((await f.get()).rows.length, 1);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM database_form_email_outbox').get()?.count, 2);
    f.db.sqlite.prepare("DELETE FROM page_permissions WHERE page_id=? AND user_id='member'").run(f.page.id);
    const deliveries: Array<{ key: string | null; body: object }> = [];
    let fail = true;
    const transport = async (url: string, options: RequestInit) => {
      assert.equal(url, 'https://api.resend.com/emails');
      const headers = new Headers(options.headers);
      assert.equal(headers.get('Authorization'), 'Bearer test-only');
      deliveries.push({ key: headers.get('Idempotency-Key'), body: JSON.parse(String(options.body)) });
      if (fail) throw new Error('Connection timed out after sending request');
      return Response.json({ id: 'accepted-copy' });
    };
    const now = Date.now();
    await Promise.all([sendPendingFormEmails(f.host.bindings, now, transport), sendPendingFormEmails(f.host.bindings, now, transport)]);
    assert.equal(deliveries.length, 1);
    assert.deepEqual(deliveries[0].body, {
      from: 'Quilt <forms@example.test>', to: ['owner@example.test'], subject: 'Quilt · Feedback',
      text: 'Feedback\n\nComment\nOne response\n\nColor\nViolet',
    });
    fail = false;
    await sendPendingFormEmails(f.host.bindings, now + 30_000, transport);
    assert.equal(deliveries.length, 1);
    await sendPendingFormEmails(f.host.bindings, now + 120_000, transport);
    assert.equal(deliveries.length, 2);
    assert.match(deliveries[0].key ?? '', /^quilt-form\//);
    assert.deepEqual(deliveries[1], deliveries[0]);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM database_form_email_outbox').get()?.count, 0);
    assert.equal((await post(crypto.randomUUID(), 'Queued before opting out')).status, 200);
    assert.equal((await subscribe('owner', false)).status, 200);
    assert.equal((await subscribe('owner')).status, 200);
    await sendPendingFormEmails(f.host.bindings, now + 120_000, transport);
    assert.equal(deliveries.length, 2);
    await f.mutate({ type: 'view.delete', id: 'feedback' });
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM database_form_email_subscriptions').get()?.count, 0);
  } finally { await f.close(); }
});

test('a form can create and edit choice properties atomically without changing existing answer IDs', async () => {
  const f = await fixture();
  try {
    const [table] = (await f.get()).views;
    const start = { title: 'Intake', questions: [{ propertyId: 'title' }], workspaceResponses: true as const };
    await f.mutate({ type: 'view.add', view: { ...table, id: 'intake', type: 'form', form: start } });
    const form = { ...start, questions: [...start.questions, { propertyId: 'topic' }] };
    const alpha = { id: 'alpha', name: 'Design', color: 'default' as const };
    const beta = { id: 'beta', name: 'Operations', color: 'blue' as const };
    const topic = { id: 'topic', type: 'multi_select' as const, name: 'Topic', options: [alpha, beta] };
    const create = { type: 'view.update' as const, id: 'intake', patch: { form }, formProperties: [topic] };
    const failure = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      ...create, formProperties: [{ ...topic, options: [alpha, { ...beta, name: alpha.name }] }],
    });
    assert.equal(failure.status, 400);
    assert.deepEqual((await f.get()).views.find(({ id }) => id === 'intake')?.form, start);
    assert.equal((await f.get()).schema.properties.some(({ id }) => id === topic.id), false);
    const created = await f.mutate(create);
    assert.deepEqual(created.schema.properties.find(({ id }) => id === topic.id), topic);
    const responsePath = `${f.endpoint}/forms/intake`;
    const sent = await f.req('owner', responsePath, 'POST', { submissionId: crypto.randomUUID(), answers: { topic: [alpha.id] } });
    assert.equal(sent.status, 200);
    const choices = [{ ...alpha, name: 'Product design' }, beta, { id: 'gamma', name: 'Engineering', color: 'gray' as const }];
    const patch = { type: 'view.update' as const, id: 'intake', patch: { form: { ...form, questions: [
      { propertyId: 'title', label: 'Your name', syncPropertyName: false as const }, { propertyId: 'topic' },
    ] } }, formPropertyEdits: [{ id: topic.id, type: topic.type, name: { before: topic.name, after: 'Which topics?' },
      options: { before: topic.options, after: choices } }] };
    const edited = await f.mutate(patch);
    assert.equal(edited.schema.properties.find(({ id }) => id === 'title')?.name,
      created.schema.properties.find(({ type }) => type === 'title')?.name);
    assert.deepEqual(edited.schema.properties.find(({ id }) => id === topic.id), { ...topic, name: 'Which topics?', options: choices });
    assert.deepEqual(edited.rows[0]?.cells.topic, [alpha.id]);
    await f.mutate(patch);
    const schema = await (await f.req('owner', responsePath)).json() as { questions: Array<{ label: string; options?: unknown }> };
    assert.equal(schema.questions[0]?.label, 'Your name');
    assert.equal(Object.hasOwn(schema.questions[0]!, 'syncPropertyName'), false);
    assert.equal(schema.questions[1]?.label, 'Which topics?');
    assert.deepEqual(schema.questions[1]?.options, choices);
    const stale = await f.req('owner', `${f.endpoint}/mutate`, 'POST', { ...patch, formPropertyEdits: [{ id: topic.id, type: topic.type,
      name: { before: topic.name, after: 'Stale title' } }] });
    assert.equal(stale.status, 409);
    assert.equal((await f.get()).schema.properties.find(({ id }) => id === topic.id)?.name, 'Which topics?');
  } finally { await f.close(); }
});

test('public form links accept anonymous responses, revoke independently of database contents, and are controlled by full access', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'internal', name: 'Internal notes', type: 'text' } });
    await f.addRow('existing', 'Private database row', { internal: 'Internal value' });
    const [table] = (await f.get()).views;
    const view = { ...table, id: 'intake', type: 'form' as const, form: {
      title: 'Public intake', questions: [{ propertyId: 'title', label: 'Subject', required: true as const }],
    } };
    await f.mutate({ type: 'view.add', view });
    for (const [user, permission] of [['member', 'edit'], ['other', 'view']]) {
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
        email: `${user}@example.test`, permission,
      })).status, 200);
    }
    const sharingPath = `${f.endpoint}/forms/intake/sharing`;
    assert.equal((await f.req('member', sharingPath, 'PUT', { audience: 'public' })).status, 403);
    assert.equal((await f.req('member', `${f.endpoint}/mutate`, 'POST', { type: 'view.update', id: 'intake',
      patch: { form: { ...view.form, workspaceResponses: true } } })).status, 403);
    const share = async (audience: string) => {
      const result = await f.req('owner', sharingPath, 'PUT', { audience });
      assert.equal(result.status, 200, await result.clone().text());
      return await result.json() as { audience: string; publicToken?: string };
    };
    await share('workspace');
    assert.equal((await f.req('other', `${f.endpoint}/forms/intake`)).status, 200, 'database viewers can respond as guests');
    assert.equal((await f.req('anonymous', `${f.endpoint}/forms/intake`)).status, 401);
    const shared = await share('public');
    assert.ok(shared.publicToken);
    assert.equal((await share('public')).publicToken, shared.publicToken);
    assert.deepEqual(await (await f.req('other', sharingPath)).json(), { ...shared, canChange: false });
    const publicPath = `/api/form-responses/${shared.publicToken}`;
    const response = await f.req('anonymous', publicPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { title: 'Public intake', responseIdentity: { kind: 'anonymous' }, questions: [
      { propertyId: 'title', label: 'Subject', type: 'title', required: true },
    ] });
    const submitScreen = { buttonText: 'Send feedback', buttonColor: 'purple' as const,
      confirmationTitle: 'Thanks for your feedback', confirmationBody: 'Your response was saved.\nWe will review it.' };
    const setSubmitScreen = (input: unknown) => f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.update', id: 'intake', patch: { form: { ...view.form, submitScreen: input } },
    });
    assert.equal((await setSubmitScreen({ buttonColor: 'transparent' })).status, 400);
    assert.equal((await setSubmitScreen({ confirmationBody: 'a'.repeat(4001) })).status, 400);
    const savedScreen = await setSubmitScreen({ ...submitScreen, buttonText: '  Send feedback  ' });
    assert.equal(savedScreen.status, 200, await savedScreen.clone().text());
    const readSubmitScreen = async () => (await (await f.req('anonymous', publicPath)).json() as { submitScreen?: unknown }).submitScreen;
    assert.deepEqual(await readSubmitScreen(), submitScreen);
    const duplicate = await f.mutate({ type: 'view.duplicate', id: 'intake', newId: 'intake-copy' });
    assert.deepEqual(duplicate.views.find(({ id }) => id === 'intake-copy')?.form?.submitScreen, submitScreen);
    assert.equal((await setSubmitScreen({ buttonColor: 'default', buttonText: '  ', confirmationBody: '' })).status, 200);
    assert.equal(await readSubmitScreen(), undefined);
    assert.equal((await f.req('anonymous', f.endpoint)).status, 401);
    assert.equal((await f.req('owner', `${f.endpoint}/forms/intake`)).status, 404);
    const submissionId = crypto.randomUUID();
    const body = { submissionId, answers: { title: 'Anonymous response' } };
    assert.equal((await f.req('anonymous', publicPath, 'POST', { ...body, answers: { title: 'Response', internal: 'Injected' } })).status, 400);
    const submitted = await Promise.all(['owner', 'anonymous'].map((user) => f.req(user, publicPath, 'POST', body)));
    for (const result of submitted) assert.deepEqual(await result.json(), { success: true });
    const rows = (await f.get()).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1].cells, body.answers);
    assert.equal(rows[1].createdBy, undefined);
    assert.equal(rows[1].updatedBy, undefined);
    f.db.sqlite.prepare('UPDATE database_form_sharing SET response_count=999 WHERE public_token=?').run(shared.publicToken);
    const limited = await f.req('anonymous', publicPath, 'POST', { ...body, submissionId: crypto.randomUUID() });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await f.req('anonymous', publicPath, 'POST', body)).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: true })).status, 200);
    assert.equal((await f.req('anonymous', publicPath)).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: false })).status, 200);
    await share('closed');
    assert.equal((await f.req('anonymous', publicPath, 'POST', body)).status, 404);
    const reopened = `/api/form-responses/${(await share('public')).publicToken}`;
    assert.notEqual(reopened, publicPath);
    await f.mutate({ type: 'view.delete', id: 'intake' });
    await f.mutate({ type: 'view.add', view });
    assert.equal((await f.req('anonymous', reopened)).status, 404);
    assert.equal((await f.get()).rows.length, 2);
  } finally { await f.close(); }
});

test('duplicated form views keep workspace sharing preferences and use independent form links', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'other','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    await f.addRow('before-copy', 'Existing response');
    const [table] = (await f.get()).views;
    const form = { title: 'Intake', description: 'Questions', workspaceResponses: true as const,
      questions: [{ propertyId: 'title', required: true as const }], submitScreen: { buttonText: 'Send' } };
    await f.mutate({ type: 'view.add', view: { ...table, id: 'intake', type: 'form', name: 'Intake builder', form } });
    await f.mutate({ type: 'view.add', view: { ...table, id: 'after', name: 'After' } });
    const path = (id: string) => `${f.endpoint}/forms/${id}`;
    const settings = async (id: string) => {
      const response = await f.req('owner', `${path(id)}/sharing`);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<DbFormSharing>;
    };
    const share = async (id: string, input: object) => {
      const result = await f.req('owner', `${path(id)}/sharing`, 'PUT', input);
      assert.equal(result.status, 200, await result.clone().text());
      return result.json() as Promise<DbFormSharing>;
    };
    const copy = (id: string, actor = 'owner') => f.req(actor, `${f.endpoint}/mutate`, 'POST', {
      type: 'view.duplicate', id: 'intake', newId: id,
    });
    assert.equal((await copy('blocked', 'member')).status, 403);
    const defaultCopy = await copy('default-copy');
    assert.equal(defaultCopy.status, 200, await defaultCopy.clone().text());
    const copied = await defaultCopy.json() as DbData;
    assert.deepEqual(copied.views.map(({ id }) => id), [table.id, 'intake', 'after', 'default-copy']);
    assert.equal(copied.views.at(-1)?.name, 'Intake builder (1)');
    assert.deepEqual(copied.views.at(-1)?.form, form);
    assert.deepEqual(copied.rows.map(({ id }) => id), ['before-copy']);
    assert.equal((await settings('default-copy')).audience, 'workspace');

    await share('intake', { audience: 'workspace', workspaceAnonymous: true, submissionAccess: 'edit' });
    assert.equal((await copy('anonymous-copy')).status, 200);
    assert.deepEqual(await settings('anonymous-copy'), await settings('intake'));
    await share('anonymous-copy', { audience: 'workspace', workspaceAnonymous: false });
    assert.equal((await copy('anonymous-copy')).status, 200, 'retry does not restore earlier sharing settings');
    assert.equal((await settings('anonymous-copy')).workspaceAnonymous, undefined);
    assert.equal((await settings('anonymous-copy')).submissionAccess, 'edit');
    assert.equal((await settings('intake')).workspaceAnonymous, true);

    await share('intake', { audience: 'closed', workspaceAnonymous: false });
    assert.equal((await copy('closed-copy')).status, 200);
    assert.equal((await settings('closed-copy')).audience, 'closed');
    assert.equal((await f.req('other', path('closed-copy'))).status, 404);

    const publicSource = await share('intake', { audience: 'public' });
    assert.ok(publicSource.publicToken);
    assert.equal((await copy('public-source-copy')).status, 200);
    const copySharing = await settings('public-source-copy');
    assert.equal(copySharing.audience, 'workspace');
    assert.equal(copySharing.publicToken, undefined);
    assert.equal(copySharing.submissionAccess, 'edit');
    assert.equal((await f.req('anonymous', `/api/form-responses/${publicSource.publicToken}`)).status, 200);
    const answer = await f.req('other', path('public-source-copy'), 'POST', {
      submissionId: crypto.randomUUID(), answers: { title: 'From the copied form' },
    });
    assert.equal(answer.status, 200, await answer.clone().text());
    const { responsePageId } = await answer.json() as { responsePageId: string };
    assert.equal((await f.req('other', `/api/database/submission-pages/${responsePageId}`)).status, 200);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.title), ['Existing response', 'From the copied form']);
  } finally { await f.close(); }
});

test('database buttons create template pages atomically with source edits and deduplicate retries', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'done', name: 'Done', type: 'checkbox' } });
    await f.addRow('first');
    const target = await f.create('Button destination');
    const targetEndpoint = `/api/database/${target.id}`;
    const template = { id: 'review-template', name: 'Review', cells: {}, content: templateBody('Template body') };
    assert.equal((await f.req('owner', targetEndpoint + '/mutate', 'POST', {
      type: 'template.add', template,
    })).status, 200);
    const settings = {
      create: {
        databaseId: target.id, templateId: template.id,
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'Created from button' } as const],
      },
      edits: [{ propertyId: 'done', propertyType: 'checkbox', value: true } as const],
      notify: { recipients: { kind: 'people' as const, userIds: ['member'] }, message: 'Review created' },
      open: { kind: 'created', mode: 'page' } as const,
    };
    await f.mutate({ type: 'property.add', property: { id: 'launch', name: 'Add item', type: 'button', button: settings } });
    const press = { type: 'row.runButton', id: 'first', propertyId: 'launch', expected: settings,
      requestId: crypto.randomUUID() } as const;
    const noticeCount = () => f.db.sqlite.prepare(`SELECT count(*) AS count FROM comment_inbox
      WHERE kind='buttonNotification' AND button_request_id=?`).get(press.requestId)?.count;
    f.db.sqlite.exec(`CREATE TEMP TRIGGER force_button_target_conflict BEFORE UPDATE ON page_content
      WHEN OLD.page_id='${target.id}' BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const conflicted = await f.req('owner', f.endpoint + '/mutate', 'POST', press);
      assert.equal(conflicted.status, 409, await conflicted.clone().text());
      assert.equal((await f.get()).rows[0].cells.done, undefined);
      const unchanged = await (await f.req('owner', targetEndpoint)).json() as DbData;
      assert.equal(unchanged.rows.length, 0);
      assert.equal(noticeCount(), 0);
    } finally {
      f.db.sqlite.exec('DROP TRIGGER force_button_target_conflict');
    }
    const [first, retry] = await Promise.all([f.mutate(press), f.mutate(press)]);
    assert.equal(first.rows[0].cells.done, true);
    const added = first.buttonCreatedItem;
    assert.ok(added);
    assert.deepEqual(retry.buttonCreatedItem, added);
    assert.equal(noticeCount(), 1);
    assert.equal(added.databaseId, target.id);
    const saved = await (await f.req('owner', targetEndpoint)).json() as DbData;
    assert.deepEqual(saved.rows.map(({ id, pageId, cells }) => [id, pageId, cells.title]),
      [[added.rowId, added.pageId, 'Created from button']]);
    const savedPage = await f.req('owner', `/api/pages/${added.pageId}`);
    assert.equal(savedPage.status, 200);
    assert.match((await savedPage.json() as { content: string }).content, /Template body/);
    const next = await f.mutate({ ...press, requestId: crypto.randomUUID() });
    assert.notEqual(next.buttonCreatedItem?.pageId, added.pageId);

    const here = { create: { databaseId: null, templateId: null } };
    await f.mutate({ type: 'property.add', property: { id: 'here', name: 'Add here', type: 'button', button: here } });
    const selfRun = await f.mutate({
      type: 'row.runButton', id: 'first', propertyId: 'here', expected: here, requestId: crypto.randomUUID(),
    });
    assert.equal(selfRun.buttonCreatedItem?.databaseId, f.page.id);
    assert.equal(selfRun.rows.length, 2);
    assert.ok(selfRun.rows[1].pageId);
  } finally {
    await f.close();
  }
});

test('database button notifications reach eligible fixed or row recipients once per press', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    for (const user of ['member', 'other'])
      f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)").run(f.workspace.id, user);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    await f.mutate({
      type: 'property.add', property: { id: 'assignee', type: 'person', name: 'Assignee', personNotifications: 'none' },
    });
    await f.addRow('task');
    await f.mutate({ type: 'row.update', id: 'task', cells: { assignee: ['member', 'other'] } });
    const fixed = { notify: {
      recipients: { kind: 'people' as const, userIds: ['member', 'other'] },
      message: 'Please review',
    } };
    const dynamic = { notify: {
      recipients: { kind: 'property' as const, propertyId: 'assignee' },
      message: 'A row for you',
    } };
    await f.mutate({
      type: 'property.add', property: { id: 'send', name: 'Send', type: 'button', button: fixed },
    });
    await f.mutate({
      type: 'property.add', property: { id: 'sendToRow', name: 'Notify assignees', type: 'button', button: dynamic },
    });
    const press = {
      type: 'row.runButton', id: 'task', propertyId: 'send', expected: fixed, requestId: crypto.randomUUID(),
    } as const;
    const prior = await f.get();
    const [first, duplicate] = await Promise.all([f.mutate(press), f.mutate(press)]);
    assert.equal(first.revision, prior.revision);
    assert.deepEqual(first.rows, prior.rows);
    assert.equal(duplicate.buttonCreatedItem, undefined);
    const { items: fixedItems } = await (await f.req('member', '/api/inbox?status=unread', 'GET', undefined, headers)).json() as {
      items: Array<{ id: string; kind: string; pageId: string; rowId?: string; text: string | null; authorName: string }>;
    };
    const notices = fixedItems.filter(({ kind }) => kind === 'buttonNotification');
    assert.deepEqual(notices.map(({ rowId, pageId, text, authorName }) => [rowId, pageId, text, authorName]),
      [['task', f.page.id, 'Please review', 'Owner']]);
    const read = await f.req('member', `/api/inbox/${notices[0].id}`, 'PATCH', { read: true }, headers);
    assert.equal(read.status, 200, await read.text());
    const dynamicPress = { ...press, propertyId: 'sendToRow', expected: dynamic, requestId: crypto.randomUUID() };
    await f.mutate(dynamicPress);
    const unread = async (user: string) => {
      const result = await f.req(user, '/api/inbox?status=unread', 'GET', undefined, headers);
      assert.equal(result.status, 200, await result.clone().text());
      return (await result.json() as { items: typeof fixedItems }).items.filter(({ kind }) => kind === 'buttonNotification');
    };
    assert.deepEqual((await unread('member')).map(({ text }) => text), ['A row for you']);
    assert.deepEqual(await unread('other'), []);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) AS count FROM comment_inbox WHERE kind='buttonNotification'").get()?.count, 2);

    await f.mutate({ type: 'row.add', row: { ...prior.rows[0], id: 'unassigned', cells: { title: 'Unassigned' } } });
    await f.mutate({ ...dynamicPress, id: 'unassigned', requestId: crypto.randomUUID() });
    assert.equal((await unread('member')).length, 1);
    await f.mutate({ type: 'row.delete', id: 'task' });
    assert.deepEqual(await unread('member'), []);
  } finally {
    await f.close();
  }
});

test('button notifications resolve the current authenticated runner and deduplicate a fixed recipient', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const sharing = `/api/pages/${f.page.id}/sharing/people`;
    const shared = await f.req('owner', sharing, 'POST', { email: 'member@example.test', permission: 'edit' }, headers);
    assert.equal(shared.status, 200, await shared.text());
    assert.equal(f.db.sqlite.prepare('SELECT user_id FROM workspace_members WHERE workspace_id=? AND user_id=?')
      .get(f.workspace.id, 'member'), undefined);
    await f.addRow('task');
    const own: DbButtonSettings = {
      notify: { recipients: { kind: 'people', userIds: [], includeActor: true }, message: 'For this runner' },
    };
    const mixed: DbButtonSettings = {
      notify: { recipients: { kind: 'people', userIds: ['owner'], includeActor: true }, message: 'For the runner and owner' },
    };
    await f.mutate({ type: 'property.add', property: { id: 'own', name: 'Notify runner', type: 'button', button: own } });
    await f.mutate({ type: 'property.add', property: { id: 'mixed', name: 'Notify both', type: 'button', button: mixed } });
    const items = async (user: string) => {
      const response = await f.req(user, '/api/inbox?status=unread', 'GET', undefined, headers);
      assert.equal(response.status, 200, await response.clone().text());
      const inbox = await response.json() as { items: Array<{ kind: string; text: string; authorName: string; rowId: string }> };
      return inbox.items.filter(({ kind }) => kind === 'buttonNotification');
    };

    const guestPress = { type: 'row.runButton', id: 'task', propertyId: 'own', expected: own, requestId: crypto.randomUUID() } as const;
    await f.mutate(guestPress, 'member');
    assert.deepEqual((await items('member')).map(({ text, authorName, rowId }) => [text, authorName, rowId]), [
      ['For this runner', 'Member', 'task'],
    ]);
    assert.deepEqual(await items('owner'), []);

    const ownerPress = { ...guestPress, propertyId: 'mixed', expected: mixed, requestId: crypto.randomUUID() };
    await Promise.all([f.mutate(ownerPress), f.mutate(ownerPress)]);
    assert.deepEqual((await items('owner')).map(({ text, authorName }) => [text, authorName]), [
      ['For the runner and owner', 'Owner'],
    ]);
    assert.equal((await items('member')).length, 1);

    await f.mutate({ ...ownerPress, requestId: crypto.randomUUID() }, 'member');
    assert.equal((await items('owner')).filter(({ authorName }) => authorName === 'Member').length, 1);
    assert.equal((await items('member')).filter(({ text }) => text === 'For the runner and owner').length, 1);

    const countNotices = () => f.db.sqlite.prepare("SELECT count(*) AS count FROM comment_inbox WHERE kind='buttonNotification'").get()?.count;
    const countBefore = countNotices();
    f.db.sqlite.prepare('UPDATE pages_meta SET workspace_id=NULL WHERE id=?').run(f.page.id);
    await f.mutate({ ...guestPress, requestId: crypto.randomUUID() });
    assert.equal(countNotices(), countBefore);
  } finally {
    await f.close();
  }
});

test('button people edits add and remove the actual runner without changing another row or another assignee', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const share = await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    }, headers);
    assert.equal(share.status, 200, await share.text());
    await f.mutate({ type: 'property.add', property: { id: 'people', name: 'Assignees', type: 'person' } });
    await f.mutate({ type: 'property.add', property: { id: 'ready', name: 'Ready', type: 'checkbox' } });
    await f.addRow('task');
    await f.addRow('other');
    await f.mutate({ type: 'row.bulkUpdate', ids: ['task', 'other'], cells: { people: ['owner'], ready: false } });

    const usePeople = async (mode: 'replace' | 'add' | 'remove', userIds: string[], includeActor: boolean) => {
      const button: DbButtonSettings = { edits: [
        { propertyId: 'people', propertyType: 'person', people: { mode, userIds, includeActor } },
        { propertyId: 'ready', propertyType: 'checkbox', value: true },
      ] };
      await f.mutate({ type: 'property.update', id: 'button', patch: { button } });
      return button;
    };
    await f.mutate({ type: 'property.add', property: { id: 'button', name: 'Edit people', type: 'button' } });
    const press = (expected: DbButtonSettings, requestId = crypto.randomUUID()) => f.mutate({
      type: 'row.runButton', id: 'task', propertyId: 'button', expected, requestId,
    }, 'member');
    const values = async () => (await f.get()).rows.map(({ cells }) => [cells.people, cells.ready]);
    const add = await usePeople('add', [], true);
    const requestId = crypto.randomUUID();
    await press(add, requestId);
    await press(add, requestId);
    await press(add);
    assert.deepEqual(await values(), [[['owner', 'member'], true], [['owner'], false]]);
    await press(await usePeople('remove', [], true));
    assert.deepEqual(await values(), [[['owner'], true], [['owner'], false]]);
    await press(await usePeople('replace', ['owner', 'member'], true));
    assert.deepEqual(await values(), [[['owner', 'member'], true], [['owner'], false]]);
    await press(await usePeople('replace', [], false));
    assert.deepEqual(await values(), [[[], true], [['owner'], false]]);
  } finally {
    await f.close();
  }
});

test('button people modes apply to each selected page and preserve the created page template', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)").run(f.workspace.id, 'member');
    await f.mutate({ type: 'property.add', property: { id: 'people', name: 'Assignees', type: 'person' } });
    await f.addRow('task');
    await f.addRow('other');
    await f.mutate({ type: 'row.update', id: 'task', cells: { people: ['member'] } });
    await f.mutate({ type: 'template.add', template: {
      id: 'template', name: 'From template', cells: { people: ['member'] }, content: templateBody('Preserved template body'),
    } });
    const button: DbButtonSettings = {
      editPages: [{ databaseId: null, selection: { kind: 'all' }, edits: [
        { propertyId: 'people', propertyType: 'person', people: { mode: 'add', userIds: [], includeActor: true } },
      ] }],
      create: { databaseId: null, templateId: 'template', edits: [
        { propertyId: 'people', propertyType: 'person', people: { mode: 'add', userIds: [], includeActor: true } },
      ] },
    };
    await f.mutate({ type: 'property.add', property: { id: 'button', name: 'Edit pages', type: 'button', button } });
    const result = await f.mutate({ type: 'row.runButton', id: 'task', propertyId: 'button', expected: button, requestId: crypto.randomUUID() });
    assert.ok(result.buttonCreatedItem?.pageId);
    const created = await f.req('owner', `/api/pages/${result.buttonCreatedItem.pageId}`);
    assert.equal(created.status, 200);
    assert.match((await created.json() as { content: string }).content, /Preserved template body/);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.people), [
      ['member', 'owner'], ['owner'], ['member', 'owner'],
    ]);
  } finally {
    await f.close();
  }
});

test('button list modes preserve existing tags and relations, including formula results and legacy replacement', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Linked tasks');
    for (const id of ['old-link', 'new-link']) {
      const response = await f.req('owner', `/api/database/${target.id}/mutate`, 'POST', {
        type: 'row.add', row: { id, cells: { title: id }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      });
      assert.equal(response.status, 200, await response.text());
    }
    await f.mutate({ type: 'property.add', property: { id: 'labels', name: 'Tags', type: 'multi_select', options: [
      { id: 'keep', name: 'Existing', color: 'gray' }, { id: 'change', name: 'New', color: 'blue' },
    ] } });
    await f.mutate({ type: 'property.add', property: { id: 'links', name: 'Links', type: 'relation', relation: { databaseId: target.id } } });
    await f.addRow('task');
    await f.mutate({ type: 'row.update', id: 'task', cells: { labels: ['keep'], links: ['old-link'] } });
    await f.mutate({ type: 'property.add', property: { id: 'button', name: 'Edit lists', type: 'button' } });

    const button = (mode?: 'add' | 'remove', linkedRow = 'new-link'): DbButtonSettings => ({ edits: [
      { propertyId: 'labels', propertyType: 'multi_select', formula: '["New"]', mode },
      { propertyId: 'links', propertyType: 'relation', value: [linkedRow], mode },
    ] });
    const configure = (settings: DbButtonSettings) => f.mutate({ type: 'property.update', id: 'button', patch: { button: settings } });
    const action = (expected: DbButtonSettings) => ({
      type: 'row.runButton', id: 'task', propertyId: 'button', expected, requestId: crypto.randomUUID(),
    } as const);
    const check = async (labels: string[], links: string[]) => {
      const { cells } = (await f.get()).rows[0];
      assert.deepEqual(cells.labels, labels);
      assert.deepEqual(cells.links, links);
    };

    const add = button('add');
    await configure(add);
    const first = action(add);
    await f.mutate(first);
    await f.mutate(first);
    await f.mutate(action(add));
    await check(['keep', 'change'], ['old-link', 'new-link']);

    const remove = button('remove');
    await configure(remove);
    await f.mutate(action(remove));
    await check(['keep'], ['old-link']);

    const invalid = button('add', 'missing-link');
    await configure(invalid);
    const rejected = await f.req('owner', `${f.endpoint}/mutate`, 'POST', action(invalid));
    assert.equal(rejected.status, 400);
    await check(['keep'], ['old-link']);

    const legacy = button();
    await configure(legacy);
    await f.mutate(action(legacy));
    await check(['change'], ['new-link']);
  } finally {
    await f.close();
  }
});

test('database button page edits apply matching and all-page actions atomically across destinations', async () => {
  const f = await fixture();
  try {
    const reviews = await f.create('Reviews');
    const queue = await f.create('Queue');
    const endpoint = (page: Page) => `/api/database/${page.id}`;
    const mutate = async (database: Page, action: DbMutation) => {
      const response = await f.req('owner', endpoint(database) + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const read = async (database: Page) => await (await f.req('owner', endpoint(database))).json() as DbData;
    const stamp = '2026-12-06T00:00:00.000Z';
    const row = (id: string, cells: Record<string, DbValue> = {}) => ({
      id, cells: { title: id, ...cells }, createdAt: stamp, updatedAt: stamp,
    });
    for (const database of [f.page, reviews, queue])
      await mutate(database, { type: 'property.add', property: { id: 'done', name: 'Done', type: 'checkbox' } });
    await mutate(reviews, { type: 'property.add', property: { id: 'priority', name: 'Priority', type: 'number' } });
    await mutate(f.page, { type: 'row.add', row: row('launch') });
    for (const entry of [
      row('review-urgent', { priority: 0 }), row('review-high', { priority: 10 }),
      row('review-other', { priority: 0 }), row('review-archive', { priority: 10 }),
    ]) await mutate(reviews, { type: 'row.add', row: entry });
    for (const id of ['first', 'second']) await mutate(queue, { type: 'row.add', row: row(id) });
    const rowPage = async (id: string) => {
      const response = await f.req('owner', `${endpoint(reviews)}/row/${id}/page`);
      assert.equal(response.status, 200);
      return (await response.json() as { pageId: string }).pageId;
    };
    await rowPage('review-high');
    assert.equal((await f.req('owner', `/api/pages/${await rowPage('review-archive')}/archive`, 'PUT',
      { archived: true })).status, 200);
    const edits = [{ propertyId: 'done', propertyType: 'checkbox', value: true }] as const;
    const settings: DbButtonSettings = {
      edits: [...edits],
      editPages: [
        {
          databaseId: reviews.id,
          selection: { kind: 'filtered', mode: 'and', propertyTypes: { title: 'title', priority: 'number' }, filters: [
            { id: 'choices', type: 'group', mode: 'or', filters: [
              { id: 'name', propertyId: 'title', operator: 'contains', value: 'urgent' },
              { id: 'score', propertyId: 'priority', operator: 'gte', value: 10 },
            ] },
          ] },
          edits: [...edits],
        },
        { databaseId: queue.id, selection: { kind: 'all' }, edits: [...edits] },
      ],
      create: { databaseId: reviews.id, templateId: null,
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'New urgent item' }] },
    };
    await mutate(f.page, { type: 'property.add', property: { id: 'action', name: 'Apply', type: 'button', button: settings } });
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    const press = {
      type: 'row.runButton', id: 'launch', propertyId: 'action', requestId: crypto.randomUUID(), expected: settings,
    } as const;
    const blocked = await f.req('member', endpoint(f.page) + '/mutate', 'POST', press);
    assert.equal(blocked.status, 403, await blocked.clone().text());
    assert.equal((await f.get()).rows[0].cells.done, undefined);
    f.db.sqlite.exec(`CREATE TEMP TRIGGER force_edit_pages_conflict BEFORE UPDATE ON page_content
      WHEN OLD.page_id='${queue.id}' BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const conflicted = await f.req('owner', endpoint(f.page) + '/mutate', 'POST', press);
      assert.equal(conflicted.status, 409, await conflicted.clone().text());
      assert.equal((await f.get()).rows[0].cells.done, undefined);
      assert.deepEqual((await read(reviews)).rows.map(({ cells }) => cells.done), [undefined, undefined, undefined, undefined]);
    } finally {
      f.db.sqlite.exec('DROP TRIGGER force_edit_pages_conflict');
    }
    const [first, duplicate] = await Promise.all([f.mutate(press), f.mutate(press)]);
    assert.equal(first.rows[0].cells.done, true);
    assert.ok(first.buttonCreatedItem?.pageId);
    assert.deepEqual(duplicate.buttonCreatedItem, first.buttonCreatedItem);
    const allReviews = await read(reviews);
    assert.deepEqual(allReviews.rows.map(({ cells }) => [cells.title, cells.done]), [
      ['review-urgent', true], ['review-high', true], ['review-other', undefined], ['review-archive', undefined],
      ['New urgent item', undefined],
    ]);
    assert.deepEqual((await read(queue)).rows.map(({ cells }) => cells.done), [true, true]);
    await mutate(reviews, { type: 'row.add', row: row('another-urgent') });
    await f.mutate(press);
    assert.equal((await read(reviews)).rows.find(({ id }) => id === 'another-urgent')?.cells.done, undefined);

    await mutate(reviews, { type: 'property.update', id: 'priority', patch: { type: 'text' } });
    const stale = await f.req('owner', endpoint(f.page) + '/mutate', 'POST', { ...press, requestId: crypto.randomUUID() });
    assert.equal(stale.status, 400, await stale.clone().text());
    assert.match(await stale.text(), /filter property/);
    assert.equal((await read(reviews)).rows.length, 6);
  } finally {
    await f.close();
  }
});

test('reordered database button steps apply edits to newly created pages and pause at confirmation', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Ordered actions');
    const endpoint = `/api/database/${target.id}`;
    const readTarget = async () => await (await f.req('owner', endpoint)).json() as DbData;
    await f.mutate({ type: 'property.add', property: { id: 'started', name: 'Started', type: 'checkbox' } });
    await f.addRow('launch', 'Launch');
    assert.equal((await f.req('owner', endpoint + '/mutate', 'POST', {
      type: 'property.add', property: { id: 'done', name: 'Done', type: 'checkbox' },
    })).status, 200);
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'started', propertyType: 'checkbox', value: true }],
      create: { databaseId: target.id, templateId: null,
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'Initial title' }] },
      editPages: [{ databaseId: target.id, selection: { kind: 'all' },
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'Edited after creating' }] }],
      confirm: { message: 'Continue?', accept: 'Continue', cancel: 'Cancel' },
      order: ['create', 'editPages:0', 'confirm', 'editRow'],
      open: { kind: 'created', mode: 'page' },
    };
    await f.mutate({ type: 'property.add', property: { id: 'sequence', name: 'Run sequence', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'launch', propertyId: 'sequence', requestId: crypto.randomUUID(), expected: settings } as const;
    for (const phase of ['afterConfirmation', undefined] as const) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', { ...run, phase });
      assert.equal(response.status, 409);
    }
    const before = { ...run, phase: 'beforeConfirmation' as const };
    const [first, retried] = await Promise.all([f.mutate(before), f.mutate(before)]);
    assert.ok(first.buttonCreatedItem);
    assert.deepEqual(retried.buttonCreatedItem, first.buttonCreatedItem);
    assert.equal(first.buttonOpened, undefined);
    assert.equal(first.rows[0].cells.started, undefined);
    const created = first.buttonCreatedItem;
    const afterEarly = await readTarget();
    assert.deepEqual(afterEarly.rows.map(({ id, pageId, cells }) => [id, pageId, cells.title]),
      [[created.rowId, created.pageId, 'Edited after creating']]);
    const createdPage = await f.req('owner', `/api/pages/${created.pageId}`);
    assert.equal((await createdPage.json() as Page).title, 'Edited after creating');

    const after = { ...run, phase: 'afterConfirmation' as const };
    const [continued, repeated] = await Promise.all([f.mutate(after), f.mutate(after)]);
    assert.equal(continued.rows[0].cells.started, true);
    assert.deepEqual(continued.buttonCreatedItem, created);
    assert.deepEqual(repeated.buttonCreatedItem, created);
    assert.deepEqual(continued.buttonOpened, settings.open);
    assert.deepEqual(repeated.buttonOpened, settings.open);
    assert.equal((await readTarget()).rows.length, 1);
    assert.deepEqual((await f.get()).schema.properties.find(({ id }) => id === 'sequence')?.button?.order, [...settings.order!, 'open']);
  } finally {
    await f.close();
  }
});

test('repeated button row edits see earlier changes and stop at a confirmation boundary', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'quantity', name: 'Quantity', type: 'number' } });
    await f.addRow('trigger', 'Original', { quantity: 5 });
    await f.addRow('other', 'Other', { quantity: 3 });
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'quantity', propertyType: 'number', formula: 'propId("quantity") + 2' }],
      rowEdits: [
        { id: 'double', edits: [{ propertyId: 'quantity', propertyType: 'number', formula: 'propId("quantity") * 2' }] },
        { id: 'increment', edits: [{ propertyId: 'quantity', propertyType: 'number', formula: 'propId("quantity") + 1' }] },
      ],
      confirm: { message: [{ type: 'property', propertyId: 'quantity' }], accept: 'Continue', cancel: 'Stop' },
      order: ['editRow', 'confirm', 'editRow:double', 'editRow:increment'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'edit', name: 'Edit', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'trigger', propertyId: 'edit', requestId: crypto.randomUUID(), expected: settings } as const;
    const quantities = async () => (await f.get()).rows.map(({ cells }) => cells.quantity);
    const before = await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.equal(before.buttonConfirmationMessage, '7');
    assert.deepEqual(await quantities(), [7, 3]);
    await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.deepEqual(await quantities(), [7, 3]);
    const resume = { ...run, phase: 'afterConfirmation' } as const;
    await Promise.all([f.mutate(resume), f.mutate(resume)]);
    assert.deepEqual(await quantities(), [15, 3]);

    const invalid: DbButtonSettings = {
      ...settings, rowEdits: [{ id: 'double', edits: [{ propertyId: 'missing', propertyType: 'number', value: 1 }] }],
      order: ['editRow', 'confirm', 'editRow:double'],
    };
    const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'edit', patch: { button: invalid },
    });
    assert.equal(rejected.status, 400);
  } finally {
    await f.close();
  }
});

test('button navigation resolves page variables in their phase and preserves the target on retries', async () => {
  const f = await fixture();
  try {
    await f.addRow('source', 'Source');
    const settings: DbButtonSettings = {
      create: { databaseId: null, templateId: null },
      variables: [[{ id: 'item', name: 'Created task', page: { kind: 'created' } }]],
      confirm: { message: 'Open?', accept: 'Open', cancel: 'Cancel' },
      open: { kind: 'variable', variableId: 'item', mode: 'center' },
      order: ['create', 'variables:0', 'confirm', 'open'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'navigate', name: 'Navigate', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'source', propertyId: 'navigate', expected: settings,
      requestId: crypto.randomUUID() } as const;
    const before = await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.equal(before.buttonOpened, undefined);
    assert.ok(before.buttonCreatedItem?.pageId);
    const finish = { ...run, phase: 'afterConfirmation' } as const;
    for (const result of await Promise.all([f.mutate(finish), f.mutate(finish)])) {
      assert.deepEqual(result.buttonOpened, { kind: 'created', mode: 'center' });
      assert.deepEqual(result.buttonCreatedItem, before.buttonCreatedItem);
      assert.equal(result.rows.length, 2);
    }

    for (const button of [
      { ...settings, order: ['variables:0', 'create', 'confirm', 'open'] },
      { ...settings, order: ['create', 'open', 'variables:0', 'confirm'] },
      { ...settings, variables: [[{ id: 'item', name: 'Text address', formula: '"https://example.test/"' }]] },
    ]) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', {
        type: 'property.update', id: 'navigate', patch: { button },
      });
      assert.equal(response.status, 400);
    }

    const document = await f.create('Open this page', 'doc');
    const early: DbButtonSettings = {
      variables: [[{ id: 'doc', name: 'Document', page: { kind: 'page', pageId: document.id } }]],
      open: { kind: 'variable', variableId: 'doc', mode: 'side' },
      confirm: settings.confirm,
      order: ['variables:0', 'open', 'confirm', 'editRow'],
      edits: [{ propertyId: 'title', propertyType: 'title', value: 'Confirmed' }],
    };
    await f.mutate({ type: 'property.update', id: 'navigate', patch: { button: early } });
    const earlyRun = { ...run, expected: early, requestId: crypto.randomUUID() };
    const openFirst = { ...earlyRun, phase: 'beforeConfirmation' } as const;
    for (const result of await Promise.all([f.mutate(openFirst), f.mutate(openFirst)])) {
      assert.deepEqual(result.buttonOpened, { kind: 'page', pageId: document.id, mode: 'side' });
      assert.equal(result.rows[0].cells.title, 'Source');
    }
    const confirmed = await f.mutate({ ...earlyRun, phase: 'afterConfirmation' });
    assert.equal(confirmed.buttonOpened, undefined);
    assert.equal(confirmed.rows[0].cells.title, 'Confirmed');
  } finally {
    await f.close();
  }
});

test('ordered button openings retain the first URL, select the last page and respect confirmation', async () => {
  const f = await fixture();
  try {
    const document = await f.create('Intermediate', 'doc');
    await f.addRow('trigger', 'Source');
    const url = 'https://example.test/guide';
    const settings: DbButtonSettings = {
      open: { kind: 'url', url },
      openPages: [
        { id: 'document', target: { kind: 'page', pageId: document.id } },
        { id: 'row', target: { kind: 'row', mode: 'center' } },
      ],
    };
    await f.mutate({ type: 'property.add', property: { id: 'links', name: 'Open links', type: 'button', button: settings } });
    const press = { type: 'row.runButton', id: 'trigger', propertyId: 'links', expected: settings, requestId: crypto.randomUUID() } as const;
    for (const result of await Promise.all([f.mutate(press), f.mutate(press)])) {
      assert.deepEqual(result.buttonOpened, { kind: 'row', mode: 'center' });
      assert.equal(result.buttonOpenedUrl, url);
    }
    const tooLate: DbButtonSettings = { ...settings, order: ['openPage:document', 'open', 'openPage:row'] };
    const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'links', patch: { button: tooLate },
    });
    assert.equal(rejected.status, 400);

    const split: DbButtonSettings = {
      open: { kind: 'row', mode: 'side' },
      openPages: [{ id: 'website', target: { kind: 'url', url } }],
      confirm: { message: 'Continue?', accept: 'Continue', cancel: 'Cancel' },
      order: ['openPage:website', 'confirm', 'open'],
    };
    await f.mutate({ type: 'property.update', id: 'links', patch: { button: split } });
    const phased = { ...press, expected: split, requestId: crypto.randomUUID() };
    const before = await f.mutate({ ...phased, phase: 'beforeConfirmation' });
    assert.deepEqual(before.buttonOpened, { kind: 'url', url });
    assert.equal(before.buttonOpenedUrl, undefined);
    const after = await f.mutate({ ...phased, phase: 'afterConfirmation' });
    assert.deepEqual(after.buttonOpened, { kind: 'row', mode: 'side' });
    assert.equal(after.buttonOpenedUrl, undefined);
  } finally {
    await f.close();
  }
});

test('button page creation steps keep independent destinations and references across confirmation', async () => {
  const f = await fixture();
  try {
    const firstTarget = await f.create('First destination');
    const otherTarget = await f.create('Follow-up destination');
    await f.addRow('trigger', 'Trigger');
    const settings: DbButtonSettings = {
      create: { databaseId: firstTarget.id, templateId: null,
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'Main task' }] },
      createPages: [{ id: 'follow-up', databaseId: otherTarget.id, templateId: null,
        edits: [{ propertyId: 'title', propertyType: 'title', value: 'Follow-up task' }] }],
      variables: [[{ id: 'created-page', name: 'Follow-up page', page: { kind: 'created', creationId: 'follow-up' } }]],
      confirm: { message: 'Continue?', accept: 'Continue', cancel: 'Cancel' },
      open: { kind: 'variable', variableId: 'created-page', mode: 'center' },
      order: ['createPage:follow-up', 'variables:0', 'confirm', 'create', 'open'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'launch', name: 'Create two pages', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'trigger', propertyId: 'launch', expected: settings, requestId: crypto.randomUUID() } as const;
    const before = await f.mutate({ ...run, phase: 'beforeConfirmation' });
    const followUp = before.buttonCreatedItems?.['follow-up'];
    assert.ok(followUp);
    assert.equal(followUp.databaseId, otherTarget.id);
    assert.equal(before.buttonCreatedItem, undefined);
    assert.equal(before.buttonOpened, undefined);
    const finish = { ...run, phase: 'afterConfirmation' } as const;
    for (const result of await Promise.all([f.mutate(finish), f.mutate(finish)])) {
      assert.equal(result.buttonCreatedItem?.databaseId, firstTarget.id);
      assert.deepEqual(result.buttonCreatedItems, { 'follow-up': followUp });
      assert.deepEqual(result.buttonOpened, { kind: 'created', creationId: 'follow-up', mode: 'center' });
    }
    const read = async (id: string) => (await (await f.req('owner', `/api/database/${id}`)).json()) as DbData;
    assert.deepEqual((await read(firstTarget.id)).rows.map(({ cells }) => cells.title), ['Main task']);
    assert.deepEqual((await read(otherTarget.id)).rows.map(({ pageId, cells }) => [pageId, cells.title]),
      [[followUp.pageId, 'Follow-up task']]);

    const premature = { ...settings, variables: undefined, open: { kind: 'created', creationId: 'follow-up', mode: 'page' },
      order: ['open', 'createPage:follow-up', 'confirm', 'create'] };
    const invalid = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'launch', patch: { button: premature },
    });
    assert.equal(invalid.status, 400);

    const unavailable: DbButtonSettings = {
      create: settings.create,
      createPages: [{ id: 'unavailable', databaseId: 'missing-target' }],
    };
    await f.mutate({ type: 'property.update', id: 'launch', patch: { button: unavailable } });
    const failed = await f.req('owner', f.endpoint + '/mutate', 'POST',
      { ...run, expected: unavailable, requestId: crypto.randomUUID() });
    assert.equal(failed.status, 404);
    assert.equal((await read(firstTarget.id)).rows.length, 1);
    assert.equal((await read(otherTarget.id)).rows.length, 1);
  } finally {
    await f.close();
  }
});

test('page icon buttons materialize and edit only the pressed row in the configured phase', async () => {
  const f = await fixture();
  try {
    await f.addRow('pressed', 'Icon target');
    await f.addRow('other', 'Other row');
    const settings: DbButtonSettings = {
      pageIcon: '⭐',
      confirm: { message: 'Change icon?', accept: 'Yes', cancel: 'Cancel' },
      order: ['confirm', 'pageIcon'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'icon-button', name: 'Set icon', type: 'button', button: settings } });
    const press = (expected: DbButtonSettings) => ({
      type: 'row.runButton', id: 'pressed', propertyId: 'icon-button', requestId: crypto.randomUUID(), expected,
    }) as const;
    const original = press(settings);
    const [result, duplicate] = await Promise.all([f.mutate(original), f.mutate(original)]);
    const pageId = result.rows[0].pageId;
    assert.ok(pageId);
    assert.equal(duplicate.rows[0].pageId, pageId);
    assert.equal(result.rows[1].pageId, undefined);
    assert.deepEqual(result.rowIcons, { pressed: '⭐' });
    const readPage = async () => (await (await f.req('owner', `/api/pages/${pageId}`)).json()) as Page;
    assert.equal((await readPage()).icon, '⭐');
    assert.equal(f.db.sqlite.prepare('SELECT user_id FROM page_last_editors WHERE page_id=?').get(pageId)?.user_id, 'owner');

    const empty = { ...settings, pageIcon: '' };
    await f.mutate({ type: 'property.update', id: 'icon-button', patch: { button: empty } });
    assert.deepEqual((await f.mutate(press(empty))).rowIcons, { pressed: '⭐' });

    const staged: DbButtonSettings = {
      pageIcon: '📌',
      confirm: settings.confirm,
      edits: [{ propertyId: 'title', propertyType: 'title', value: 'Confirmed' }],
      order: ['pageIcon', 'confirm', 'editRow'],
    };
    await f.mutate({ type: 'property.update', id: 'icon-button', patch: { button: staged } });
    const run = press(staged);
    const early = await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.deepEqual(early.rowIcons, { pressed: '📌' });
    assert.equal((await readPage()).title, 'Icon target');
    const confirmed = await f.mutate({ ...run, phase: 'afterConfirmation' });
    assert.deepEqual(confirmed.rowIcons, { pressed: '📌' });
    assert.equal((await readPage()).title, 'Confirmed');

    f.db.sqlite.prepare("UPDATE pages_meta SET icon='🚀' WHERE id=?").run(pageId);
    await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.equal((await readPage()).icon, '🚀');
  } finally {
    await f.close();
  }
});

test('confirmation resolves mentions and formulas at its step and preserves the message on retry', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'quantity', name: 'Quantity', type: 'number' } });
    await f.addRow('trigger', 'Original', { quantity: 4 });
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'title', propertyType: 'title', value: 'Ready' }],
      variables: [[{ id: 'amount', name: 'Amount', formula: 'propId("quantity") * 2' }]],
      confirm: { message: [{ type: 'context', value: 'row' }, { type: 'text', text: ' / ' },
        { type: 'variable', variableId: 'amount' }, { type: 'text', text: ' / ' },
        { type: 'formula', source: 'format(variable("amount") + propId("quantity"))' }],
        accept: 'Create', cancel: 'Cancel' },
      create: { databaseId: null, templateId: null, edits: [
        { propertyId: 'title', propertyType: 'title', formula: 'format(variable("amount"))' },
      ] },
      order: ['editRow', 'variables:0', 'confirm', 'create'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'confirm', name: 'Confirm', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'trigger', propertyId: 'confirm', requestId: crypto.randomUUID(), expected: settings } as const;
    const before = { ...run, phase: 'beforeConfirmation' } as const;
    const prepared = await f.mutate(before);
    assert.equal(prepared.buttonConfirmationMessage, 'Ready / 8 / 12');
    assert.equal(prepared.rows.length, 1);
    await f.mutate({ type: 'row.update', id: 'trigger', cells: { quantity: 12, title: 'Updated' } });
    assert.equal((await f.mutate(before)).buttonConfirmationMessage, 'Ready / 8 / 12');
    const effects = await f.mutate({ ...run, phase: 'afterConfirmation' });
    assert.equal(effects.buttonConfirmationMessage, undefined);
    assert.deepEqual(effects.rows.map(({ cells }) => cells.title), ['Updated', '8']);
    assert.equal(f.db.sqlite.prepare('SELECT confirmation_json FROM database_button_runs WHERE request_id=?')
      .get(`${run.requestId}:beforeConfirmation`)?.confirmation_json, null);

    const first: DbButtonSettings = { confirm: {
      message: [{ type: 'property', propertyId: 'title' }, { type: 'formula', source: 'format(propId("quantity"))' }],
      accept: 'OK', cancel: 'Cancel',
    } };
    await f.mutate({ type: 'property.update', id: 'confirm', patch: { button: first } });
    const standalone = { ...run, expected: first, requestId: crypto.randomUUID() };
    for (const phase of [undefined, 'afterConfirmation']) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', { ...standalone, phase });
      assert.equal(response.status, 409);
    }
    assert.equal((await f.mutate({ ...standalone, phase: 'beforeConfirmation' })).buttonConfirmationMessage, 'Updated12');
    assert.equal((await f.mutate({ ...standalone, phase: 'afterConfirmation' })).rows.length, 2);

    const invalid = { ...settings, order: ['confirm', 'editRow', 'variables:0', 'create'] };
    const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'confirm', patch: { button: invalid },
    });
    assert.equal(rejected.status, 400);
  } finally {
    await f.close();
  }
});

test('multiple button confirmations gate each segment and preserve variables and atomic retries', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'quantity', name: 'Quantity', type: 'number' } });
    await f.addRow('trigger', 'Original', { quantity: 4 });
    const settings: DbButtonSettings = {
      confirm: { message: 'Continue to the edit?', accept: 'Edit', cancel: 'Stop' },
      confirmations: [{ id: 'second', message: [{ type: 'property', propertyId: 'title' },
        { type: 'text', text: ' / ' }, { type: 'variable', variableId: 'amount' }], accept: 'Create', cancel: 'Stop here' }],
      variables: [[{ id: 'amount', name: 'Amount', formula: 'propId("quantity") * 2' }]],
      edits: [{ propertyId: 'title', propertyType: 'title', value: 'Ready' }],
      create: { databaseId: null, edits: [{ propertyId: 'title', propertyType: 'title', formula: 'format(variable("amount"))' }] },
      order: ['variables:0', 'confirm', 'editRow', 'confirm:second', 'create'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'confirm', name: 'Confirm', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'trigger', propertyId: 'confirm', requestId: crypto.randomUUID(), expected: settings } as const;
    const blocked = async (phase: string | undefined) => {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', { ...run, phase });
      assert.equal(response.status, 409, await response.clone().text());
    };
    await blocked(undefined);
    await blocked('afterConfirmation');
    await blocked('confirmation:1');
    await blocked('confirmation:2');
    assert.equal((await f.mutate({ ...run, phase: 'confirmation:0' })).rows[0].cells.title, 'Original');
    await blocked('confirmation:2');
    await f.mutate({ type: 'row.update', id: 'trigger', cells: { quantity: 12 } });
    const middle = { ...run, phase: 'confirmation:1' } as const;
    const prepared = await Promise.all([f.mutate(middle), f.mutate(middle)]);
    for (const result of prepared) {
      assert.equal(result.buttonConfirmationMessage, 'Ready / 8');
      assert.deepEqual(result.rows.map(({ cells }) => cells.title), ['Ready']);
    }
    const finish = { ...run, phase: 'confirmation:2' } as const;
    const completed = await Promise.all([f.mutate(finish), f.mutate(finish)]);
    assert.ok(completed[0].buttonCreatedItem?.pageId);
    assert.deepEqual(completed[0].buttonCreatedItem, completed[1].buttonCreatedItem);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.title), ['Ready', '8']);
  } finally {
    await f.close();
  }
});

test('database button notifications use the row values at the configured step', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    await f.addRow('task', 'Original');
    const settings: DbButtonSettings = {
      order: ['notify', 'editRow'],
      edits: [{ propertyId: 'title', propertyType: 'title', value: 'Changed' }],
      notify: { recipients: { kind: 'people', userIds: ['member'] }, message: [{ type: 'context', value: 'row' }] },
    };
    await f.mutate({ type: 'property.add', property: { id: 'action', name: 'Send then change', type: 'button', button: settings } });
    const result = await f.mutate({
      type: 'row.runButton', id: 'task', propertyId: 'action', requestId: crypto.randomUUID(), expected: settings,
    });
    assert.equal(result.rows[0].cells.title, 'Changed');
    const response = await f.req('member', '/api/inbox?status=unread', 'GET', undefined, headers);
    const { items } = await response.json() as { items: Array<{ kind: string; text: string }> };
    assert.deepEqual(items.filter(({ kind }) => kind === 'buttonNotification').map(({ text }) => text), ['Original']);
  } finally {
    await f.close();
  }
});

test('button edit formulas read the trigger row at each step and validate the target value', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'quantity', name: 'Quantity', type: 'number' } });
    await f.addRow('source', 'Original', { quantity: 4 });
    const destination = await f.create('Formula results');
    const target = `/api/database/${destination.id}`;
    const mutateTarget = async (action: DbMutation) => {
      const response = await f.req('owner', target + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await mutateTarget({ type: 'property.add', property: { id: 'total', name: 'Total', type: 'number' } });
    await mutateTarget({ type: 'property.add', property: { id: 'tag', name: 'Tag', type: 'select',
      options: [{ id: 'queued', name: 'Queued', color: 'blue' }] } });
    const now = '2026-12-07T00:00:00.000Z';
    await mutateTarget({ type: 'row.add', row: { id: 'first', cells: { title: 'Existing', total: 0 },
      createdAt: now, updatedAt: now } });
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'quantity', propertyType: 'number', formula: 'propId("quantity") + 1' }],
      editPages: [{ databaseId: destination.id, selection: { kind: 'all' },
        edits: [{ propertyId: 'total', propertyType: 'number', formula: 'propId("quantity") * 2' }] }],
      create: { databaseId: destination.id, templateId: null, edits: [
        { propertyId: 'title', propertyType: 'title', formula: 'prop("Name") + " copy"' },
        { propertyId: 'total', propertyType: 'number', formula: 'propId("quantity") * 3' },
        { propertyId: 'tag', propertyType: 'select', formula: '"Queued"' },
      ] },
    };
    const data = await f.get();
    const sourceTitle = data.schema.properties.find(({ type }) => type === 'title')!;
    await f.mutate({ type: 'property.update', id: sourceTitle.id, patch: { name: 'Name' } });
    await f.mutate({ type: 'property.add', property: { id: 'apply', name: 'Apply formula', type: 'button', button: settings } });
    await f.mutate({ type: 'property.update', id: 'quantity', patch: { name: 'Renamed quantity' } });
    const run = { type: 'row.runButton', id: 'source', propertyId: 'apply', expected: settings,
      requestId: crypto.randomUUID() } as const;
    const applied = await f.mutate(run);
    assert.equal(applied.rows[0].cells.quantity, 5);
    const after = await (await f.req('owner', target)).json() as DbData;
    assert.deepEqual(after.rows.map(({ cells }) => [cells.title, cells.total, cells.tag]),
      [['Existing', 10, undefined], ['Original copy', 15, 'queued']]);
    assert.ok(applied.buttonCreatedItem?.pageId);
    await f.mutate(run);
    assert.equal((await f.get()).rows[0].cells.quantity, 5);

    const mismatched: DbButtonSettings = { edits: [{ propertyId: 'quantity', propertyType: 'number', formula: '"text"' }] };
    const refused = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'apply', patch: { button: mismatched },
    });
    assert.equal(refused.status, 400);
    const invalidAtRuntime: DbButtonSettings = { ...settings, create: { ...settings.create!, edits: [
      { propertyId: 'total', propertyType: 'number', formula: 'if(propId("quantity") > 0, "text", 3)' },
    ] } };
    await f.mutate({ type: 'property.update', id: 'apply', patch: { button: invalidAtRuntime } });
    const failed = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      ...run, expected: invalidAtRuntime, requestId: crypto.randomUUID(),
    });
    assert.equal(failed.status, 400, await failed.clone().text());
    assert.match(await failed.text(), /incompatible with Total/);
    assert.equal((await f.get()).rows[0].cells.quantity, 5);
    const unchanged = await (await f.req('owner', target)).json() as DbData;
    assert.deepEqual(unchanged.rows.map(({ cells }) => [cells.title, cells.total]), [['Existing', 10], ['Original copy', 15]]);

    const formulaOnly: DbButtonSettings = {
      edits: [{ propertyId: 'quantity', propertyType: 'number', formula: 'propId("quantity") + 1' }],
    };
    await f.mutate({ type: 'property.update', id: 'apply', patch: { button: formulaOnly } });
    const edit = { ...run, expected: formulaOnly, requestId: crypto.randomUUID() };
    const [first, retry] = await Promise.all([f.mutate(edit), f.mutate(edit)]);
    assert.equal(first.rows[0].cells.quantity, 6);
    assert.equal(retry.rows[0].cells.quantity, 6);
  } finally {
    await f.close();
  }
});

test('button edit formulas retry if a related rollup source changes before commit', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const related = await f.create('Related formula input');
    const path = `/api/database/${related.id}/mutate`;
    const changeRelated = async (action: DbMutation) => {
      const response = await f.req('owner', path, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await changeRelated({ type: 'property.add', property: { id: 'amount', type: 'number', name: 'Amount' } });
    const instant = new Date().toISOString();
    await changeRelated({ type: 'row.add', row: {
      id: 'value', cells: { title: 'Balance', amount: 3 }, createdAt: instant, updatedAt: instant,
    } });
    await f.mutate({ type: 'property.add', property: { id: 'relation', type: 'relation', name: 'Related',
      relation: { databaseId: related.id } } });
    await f.mutate({ type: 'property.add', property: { id: 'rollup', type: 'rollup', name: 'Rolled up',
      rollup: { relationPropertyId: 'relation', propertyId: 'amount', aggregation: 'sum' } } });
    await f.mutate({ type: 'property.add', property: { id: 'result', type: 'number', name: 'Result' } });
    await f.addRow('trigger');
    await f.mutate({ type: 'row.update', id: 'trigger', cells: { relation: ['value'] } });
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'result', propertyType: 'number', formula: 'propId("rollup")' }],
    };
    await f.mutate({ type: 'property.add', property: { id: 'snapshot', name: 'Calculate', type: 'button', button: settings } });
    let changed = false;
    f.db.batch = async (statements) => {
      if (!changed && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('INSERT INTO database_button_runs'))) {
        changed = true;
        await changeRelated({ type: 'row.update', id: 'value', cells: { amount: 7 } });
      }
      return batch(statements);
    };
    await f.mutate({ type: 'row.runButton', id: 'trigger', propertyId: 'snapshot', expected: settings, requestId: crypto.randomUUID() });
    assert.equal(changed, true);
    assert.equal((await f.get()).rows[0].cells.result, 7);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('button variable groups capture typed values and reuse them after confirmation', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' } });
    await f.addRow('source', 'Source row', { amount: 4 });
    const settings: DbButtonSettings = {
      variables: [
        [
          { id: 'base', name: 'Initial amount', formula: 'propId("amount") * 2' },
          { id: 'prefix', name: 'Prefix', formula: '"Result "' },
        ],
        [{ id: 'next', name: 'Final amount', formula: 'variable("base") + propId("amount")' }],
      ],
      confirm: { message: 'Continue?', accept: 'Yes', cancel: 'Cancel' },
      notify: { recipients: { kind: 'people', userIds: ['member'] }, message: [
        { type: 'variable', variableId: 'prefix' }, { type: 'variable', variableId: 'base' },
        { type: 'formula', source: '" / " + format(variable("Final amount"))' },
      ] },
      create: { databaseId: null, templateId: null, edits: [
        { propertyId: 'title', propertyType: 'title', formula: 'variable("prefix") + format(variable("next"))' },
        { propertyId: 'amount', propertyType: 'number', formula: 'variable("next")' },
      ] },
      order: ['variables:0', 'confirm', 'variables:1', 'notify', 'create'],
    };
    await f.mutate({ type: 'property.add', property: { id: 'run', name: 'Compute', type: 'button', button: settings } });
    const run = { type: 'row.runButton', id: 'source', propertyId: 'run', expected: settings,
      requestId: crypto.randomUUID() } as const;
    const previous = await f.mutate({ ...run, phase: 'beforeConfirmation' });
    assert.equal(previous.rows.length, 1);
    const receipt = f.db.sqlite.prepare('SELECT variables_json AS variables FROM database_button_runs WHERE request_id=?');
    const retained = receipt.get(`${run.requestId}:beforeConfirmation`)?.variables;
    assert.deepEqual(JSON.parse(String(retained)), {
      base: { value: 8, dependencies: [] }, prefix: { value: 'Result ', dependencies: [] },
    });
    await f.mutate({ type: 'row.update', id: 'source', cells: { amount: 14 } });
    await f.mutate({ ...run, phase: 'beforeConfirmation' });
    const continued = { ...run, phase: 'afterConfirmation' } as const;
    const executions = await Promise.all([f.mutate(continued), f.mutate(continued)]);
    assert.deepEqual(executions[0].buttonCreatedItem, executions[1].buttonCreatedItem);
    assert.deepEqual(executions[0].rows.map(({ cells }) => [cells.title, cells.amount]), [['Source row', 14], ['Result 22', 22]]);
    assert.equal(receipt.get(`${run.requestId}:beforeConfirmation`)?.variables, null);
    const inbox = await f.req('member', '/api/inbox?status=unread', 'GET', undefined, headers);
    const { items } = await inbox.json() as { items: Array<{ kind: string; text: string }> };
    assert.deepEqual(items.filter(({ kind }) => kind === 'buttonNotification').map(({ text }) => text), ['Result 8 / 22']);

    const unavailable: DbButtonSettings[] = [
      { ...settings, order: ['variables:0', 'notify', 'confirm', 'variables:1', 'create'] },
      { ...settings, variables: [[{ id: 'base', name: 'Base', formula: 'variable("prefix")' },
        { id: 'prefix', name: 'Prefix', formula: '"text"' }],
      [{ id: 'next', name: 'Final amount', formula: '6' }]] },
    ];
    for (const invalid of unavailable) {
      const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', {
        type: 'property.update', id: 'run', patch: { button: invalid },
      });
      assert.equal(rejected.status, 400);
      assert.match(await rejected.text(), /earlier action/);
    }
    const normalFormula = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.add', property: { id: 'unscoped', name: 'Unscoped', type: 'formula', formula: 'variable("base")' },
    });
    assert.equal(normalFormula.status, 400);
  } finally {
    await f.close();
  }
});

test('button notifications and cached confirmations require access to related calculation data', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const related = await f.create('Private amounts');
    for (const user of ['member', 'other']) {
      f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)").run(f.workspace.id, user);
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
        email: `${user}@example.test`, permission: user === 'member' ? 'edit' : 'view',
      }, headers)).status, 200);
    }
    const relatedSharing = `/api/pages/${related.id}/sharing/people`;
    assert.equal((await f.req('owner', relatedSharing, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    const instant = new Date().toISOString();
    const target = `/api/database/${related.id}/mutate`;
    assert.equal((await f.req('owner', target, 'POST', {
      type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' },
    })).status, 200);
    assert.equal((await f.req('owner', target, 'POST', {
      type: 'row.add', row: { id: 'total', cells: { title: 'Private total', amount: 13 },
        createdAt: instant, updatedAt: instant },
    })).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'relation', name: 'Related', type: 'relation', relation: { databaseId: related.id } } });
    await f.mutate({ type: 'property.add', property: { id: 'rollup', name: 'Private total', type: 'rollup',
      rollup: { relationPropertyId: 'relation', propertyId: 'amount', aggregation: 'sum' } } });
    await f.addRow('trigger');
    await f.mutate({ type: 'row.update', id: 'trigger', cells: { relation: ['total'] } });
    const settings: DbButtonSettings = {
      variables: [
        [{ id: 'hidden', name: 'Subtotal', formula: 'propId("rollup")' }],
        [{ id: 'final', name: 'Confirmed total', formula: 'variable("hidden") * 2' }],
      ],
      notify: { recipients: { kind: 'people', userIds: ['member', 'other'] }, message: [
        { type: 'formula', source: '"Total " + format(variable("final"))' },
      ] },
    };
    await f.mutate({ type: 'property.add', property: { id: 'notify', name: 'Share result', type: 'button', button: settings } });
    await f.mutate({ type: 'row.runButton', id: 'trigger', propertyId: 'notify', expected: settings, requestId: crypto.randomUUID() });
    const inbox = async (user: string) => {
      const response = await f.req(user, '/api/inbox?status=unread', 'GET', undefined, headers);
      assert.equal(response.status, 200);
      const { items } = await response.json() as { items: Array<{ kind: string; text: string }> };
      return items.filter(({ kind }) => kind === 'buttonNotification').map(({ text }) => text);
    };
    assert.deepEqual(await inbox('member'), ['Total 26']);
    assert.deepEqual(await inbox('other'), []);
    const confirmation: DbButtonSettings = {
      confirm: { message: [{ type: 'formula', source: '"Review " + format(propId("rollup"))' }],
        accept: 'Review', cancel: 'Cancel' },
    };
    await f.mutate({ type: 'property.add', property: { id: 'prompt', name: 'Review result', type: 'button', button: confirmation } });
    const press = { type: 'row.runButton', id: 'trigger', propertyId: 'prompt', requestId: crypto.randomUUID(),
      phase: 'beforeConfirmation', expected: confirmation } as const;
    assert.equal((await f.mutate(press, 'member')).buttonConfirmationMessage, 'Review 13');
    assert.equal((await f.req('owner', relatedSharing + '/member', 'DELETE', undefined, headers)).status, 200);
    assert.deepEqual(await inbox('member'), []);
    const retry = await f.req('member', f.endpoint + '/mutate', 'POST', press);
    assert.equal(retry.status, 403);
    assert.doesNotMatch(await retry.text(), /Review 13/);
  } finally {
    await f.close();
  }
});

test('database button messages resolve mentions and formulas from the committed trigger row', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'units', name: 'Units', type: 'number' } });
    await f.mutate({ type: 'property.add', property: {
      id: 'status', name: 'Status', type: 'select', options: [{ id: 'ready', name: 'Ready', color: 'green' }],
    } });
    await f.mutate({ type: 'property.add', property: {
      id: 'people', name: 'Assignees', type: 'person', personNotifications: 'none',
    } });
    await f.addRow('product', 'Gadget', { units: 12, status: 'ready' });
    await f.mutate({ type: 'row.update', id: 'product', cells: { people: ['member'] } });
    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'units', propertyType: 'number', value: 15 }],
      notify: {
        recipients: { kind: 'property', propertyId: 'people' },
        message: [
          { type: 'context', value: 'row' }, { type: 'text', text: ' is ' },
          { type: 'property', propertyId: 'status' }, { type: 'text', text: ' for ' },
          { type: 'property', propertyId: 'people' }, { type: 'text', text: ' at ' },
          { type: 'formula', source: 'prop("Units") * 2' }, { type: 'text', text: ' units. By ' },
          { type: 'context', value: 'actor' },
        ],
      },
    };
    await f.mutate({ type: 'property.add', property: { id: 'send', name: 'Send', type: 'button', button: settings } });
    await f.mutate({ type: 'property.update', id: 'status', patch: { name: 'Renamed status' } });
    const press = {
      type: 'row.runButton', id: 'product', propertyId: 'send', expected: settings, requestId: crypto.randomUUID(),
    } as const;
    const data = await f.mutate(press);
    assert.equal(data.rows[0].cells.units, 15);
    const inbox = await f.req('member', '/api/inbox?status=unread', 'GET', undefined, headers);
    assert.equal(inbox.status, 200);
    const { items } = await inbox.json() as { items: Array<{ kind: string; text: string }> };
    assert.deepEqual(items.filter(({ kind }) => kind === 'buttonNotification').map(({ text }) => text),
      ['Gadget is Ready for Member at 30 units. By Owner']);

    const invalid: DbButtonSettings = {
      ...settings,
      edits: [{ propertyId: 'units', propertyType: 'number', value: 99 }],
      notify: { ...settings.notify!, message: [{ type: 'formula', source: 'prop("Units") / 0' }] },
    };
    await f.mutate({ type: 'property.update', id: 'send', patch: { button: invalid } });
    const failed = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      ...press, expected: invalid, requestId: crypto.randomUUID(),
    });
    assert.equal(failed.status, 400, await failed.clone().text());
    assert.match(await failed.text(), /divide by zero/);
    assert.equal((await f.get()).rows[0].cells.units, 15);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) AS count FROM comment_inbox WHERE kind='buttonNotification'").get()?.count, 1);
  } finally {
    await f.close();
  }
});

test('database buttons open only valid destinations and check access before applying edits', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Destination', 'doc');
    await f.addRow('first');
    await f.mutate({ type: 'property.add', property: { id: 'done', name: 'Done', type: 'checkbox' } });
    const settings = {
      open: { kind: 'page', pageId: target.id } as const,
      edits: [{ propertyId: 'done', propertyType: 'checkbox', value: true } as const],
    };
    await f.mutate({ type: 'property.add', property: { id: 'launch', name: 'Open', type: 'button', button: settings } });
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    const press = { type: 'row.runButton', id: 'first', propertyId: 'launch', expected: settings } as const;
    const inaccessible = await f.req('member', f.endpoint + '/mutate', 'POST', press);
    assert.equal(inaccessible.status, 404);
    assert.equal((await f.get()).rows[0].cells.done, undefined);
    assert.equal((await f.mutate(press)).rows[0].cells.done, true);

    const invalid = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'launch', patch: { button: { open: { kind: 'url', url: 'javascript:alert(1)' } } },
    });
    assert.equal(invalid.status, 400);
    const web = await f.mutate({
      type: 'property.update', id: 'launch', patch: { button: { open: { kind: 'url', url: 'https://example.com' } } },
    });
    const saved = web.schema.properties.find(({ id }) => id === 'launch')?.button;
    assert.deepEqual(saved, { open: { kind: 'url', url: 'https://example.com/' } });
    assert.ok(saved);
    assert.equal((await f.mutate({ ...press, expected: saved })).revision, web.revision);
  } finally {
    await f.close();
  }
});

test('database buttons atomically edit the pressed row using the current configuration and permissions', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'done', name: 'Done', type: 'checkbox' } });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.addRow('first');
    await f.addRow('second');
    const edits = [
      { propertyId: 'done', propertyType: 'checkbox', value: true },
      { propertyId: 'note', propertyType: 'text', value: 'Checked' },
    ] as const;
    const settings = { label: 'Complete', edits: [...edits] };
    await f.mutate({ type: 'property.add', property: { id: 'button', name: 'Action', type: 'button', button: settings } });
    const press = { type: 'row.runButton', id: 'first', propertyId: 'button', expected: settings } as const;
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    const viewer = await f.get('member');
    assert.deepEqual(viewer.schema.properties.find(({ id }) => id === 'button')?.button, { label: 'Complete' });
    const denied = await f.req('member', f.endpoint + '/mutate', 'POST', press);
    assert.equal(denied.status, 403);
    const changed = await f.mutate(press);
    assert.deepEqual(changed.rows[0].cells, { title: 'first', done: true, note: 'Checked' });
    assert.equal(changed.rows[1].cells.done, undefined);
    assert.equal(changed.rows[1].cells.note, undefined);
    assert.equal((await f.mutate(press)).revision, changed.revision);
    const stale = { ...press, id: 'second', expected: { ...settings, label: 'Old name' } };
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', stale)).status, 400);
    await f.mutate({ type: 'property.delete', id: 'note' });
    const broken = await f.req('owner', f.endpoint + '/mutate', 'POST', { ...press, id: 'second' });
    assert.equal(broken.status, 400);
    assert.equal((await f.get()).rows[1].cells.done, undefined);
  } finally {
    await f.close();
  }
});

test('short database IDs open one readable row using the current workspace and prefix', async () => {
  const f = await fixture();
  try {
    const workspaceHeader = { 'X-Workspace-Id': f.workspace.id };
    const open = (value: string, user = 'owner', headers: Record<string, string> = workspaceHeader) =>
      f.req(user, `/api/database/unique-id/${encodeURIComponent(value)}/open`, 'POST', undefined, headers);
    await f.mutate({
      type: 'property.add',
      property: { id: 'code', name: 'ID', type: 'unique_id', uniqueIdPrefix: 'OPS-QA' },
    });
    await f.addRow('first', 'Ticket');
    const [initial, concurrent] = await Promise.all([open('ops-qa-1'), open('OPS-QA-1')]);
    assert.equal(initial.status, 200, await initial.clone().text());
    assert.equal(concurrent.status, 200, await concurrent.clone().text());
    const opened = await initial.json() as { pageId: string };
    assert.deepEqual(await concurrent.json(), opened);
    assert.equal((await f.get()).rows[0].pageId, opened.pageId);
    assert.deepEqual(await (await f.req('owner', f.endpoint + '/row/first/page')).json(), opened);
    assert.equal((await open('OPS-QA-01')).status, 404);
    assert.equal((await open('OPS-QA-9007199254740992')).status, 404);
    assert.equal((await open('OPS-QA-1', 'member', {})).status, 404);

    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    assert.equal((await open('OPS-QA-1', 'member', {})).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    assert.deepEqual(await (await open('OPS-QA-1', 'member')).json(), opened);

    const seedOther = async (database: Page, uniqueIdPrefix = 'OPS-QA') => {
      const endpoint = `/api/database/${database.id}/mutate`;
      assert.equal((await f.req('owner', endpoint, 'POST', {
        type: 'property.add',
        property: { id: 'duplicate', name: 'ID', type: 'unique_id', uniqueIdPrefix },
      })).status, 200);
      assert.equal((await f.req('owner', endpoint, 'POST', {
        type: 'row.add', row: { id: 'duplicate', cells: { title: 'Another ticket' } },
      })).status, 200);
    };
    const { workspace: otherWorkspace } = await (
      await f.req('owner', '/api/workspaces', 'POST', { name: 'Another workspace' })
    ).json() as { workspace: Workspace };
    await seedOther(await f.create('Other workspace duplicate', 'database', otherWorkspace.id));
    assert.deepEqual(await (await open('OPS-QA-1')).json(), opened);
    const remote = await f.create('Other workspace', 'database', otherWorkspace.id);
    await seedOther(remote, 'REMOTE');
    const remoteOpened = await open('REMOTE-1');
    assert.equal(remoteOpened.status, 200, await remoteOpened.clone().text());
    assert.deepEqual(await remoteOpened.json(),
      await (await f.req('owner', `/api/database/${remote.id}/row/duplicate/page`)).json());
    assert.equal((await open('REMOTE-1', 'member')).status, 404);

    await seedOther(await f.create('Private duplicate'));
    const ambiguous = await open('OPS-QA-1');
    assert.equal(ambiguous.status, 409);
    assert.equal((await ambiguous.json() as { code: string }).code, 'ambiguous_database_id');
    assert.deepEqual(await (await open('OPS-QA-1', 'member')).json(), opened);

    await f.mutate({ type: 'property.update', id: 'code', patch: { uniqueIdPrefix: 'TICKET' } });
    assert.equal((await open('OPS-QA-1', 'member')).status, 404);
    assert.deepEqual(await (await open('TICKET-1', 'member')).json(), opened);
    await f.mutate({ type: 'row.delete', id: 'first' });
    assert.equal((await open('TICKET-1')).status, 404);
  } finally {
    await f.close();
  }
});

test('date filter and conditional color predicates are validated, persist together, and freeze with the publisher clock', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'due', name: 'Due', type: 'date' } });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const relative: DbFilter = {
      id: 'date_window', propertyId: 'due', operator: 'is_relative', dateEndpoint: 'end',
      relativeDate: { kind: 'window', direction: 'future', count: 1, unit: 'week' },
    };
    const point: DbFilter = {
      id: 'date_point', propertyId: 'due', operator: 'on_or_after',
      relativeDate: { kind: 'point', offset: -1, unit: 'month' },
    };
    const range: DbFilter = { id: 'date_range', propertyId: 'due', operator: 'is_between', dateRange: { end: '2026-12-31' } };
    const color: DbConditionalColorRule = { color: 'blue', applyTo: 'row', condition: point };
    const update = (filters: DbFilter[]) =>
      f.req('owner', f.endpoint + '/mutate', 'POST', { type: 'view.update', id: 'default', patch: { filters } });
    await f.mutate({ type: 'view.update', id: 'default', patch: { filters: [relative, range], conditionalColors: [color] } });
    const data = await f.get();
    assert.deepEqual(data.views[0].filters, [relative, range]);
    assert.deepEqual(data.views[0].conditionalColors, [color]);
    for (const stale of [
      { ...relative, propertyId: 'note' },
      { ...relative, operator: 'after' },
      { ...relative, value: '2026-12-01' },
      { ...relative, relativeDate: { kind: 'window', direction: 'future', count: 0, unit: 'day' } },
      { ...range, dateRange: {} },
      { ...range, dateRange: { start: '2026-12-31', end: '2026-12-01' } },
    ] as DbFilter[]) {
      assert.equal((await update([stale])).status, 400, JSON.stringify(stale));
    }
    assert.deepEqual((await f.get()).views[0].filters, [relative, range]);

    const shared = await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    });
    assert.equal(shared.status, 200);
    const published = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT',
      { title: f.page.title, content: '{}' }, { 'X-Quilt-Time-Zone': 'Asia/Seoul', 'X-Quilt-Week-Starts-On': '0' });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const publicRead = await f.req('', `/api/public/${slug}`);
    const snapshot = JSON.parse((await publicRead.json() as { content: string }).content) as DbData;
    assert.deepEqual(snapshot.views[0].filters, [relative, range]);
    assert.deepEqual(snapshot.views[0].conditionalColors, [color]);
    assert.equal(snapshot.dateFilterSnapshot?.timeZone, 'Asia/Seoul');
    assert.equal(snapshot.dateFilterSnapshot?.weekStartsOn, 0);
    assert.ok(Number.isFinite(Date.parse(snapshot.dateFilterSnapshot?.now ?? '')));
    assert.equal((await f.get()).dateFilterSnapshot, undefined);

    const changed = await f.mutate({ type: 'property.update', id: 'due', patch: { type: 'text' } });
    assert.deepEqual(changed.views[0].filters, []);
    assert.equal(changed.views[0].conditionalColors, undefined);
  } finally {
    await f.close();
  }
});

test('conditional color operations persist ordered per-view rules and protect concurrent changes', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'flag', name: 'Flag', type: 'checkbox' } });
    await f.mutate({ type: 'property.add', property: { id: 'state', name: 'State', type: 'status', options: [
      { id: 'ready', name: 'Ready', color: 'green', statusCategory: 'complete' },
    ] } });
    await f.mutate({ type: 'property.add', property: { id: 'url', name: 'Link', type: 'url' } });
    await f.addRow('a', 'Highlighted row', { state: 'ready' });
    const draft: DbConditionalColorRule = {
      condition: { id: 'draft', propertyId: 'flag', operator: 'equals' }, color: 'yellow', applyTo: 'row',
    };
    const automatic: DbConditionalColorRule = {
      condition: { id: 'auto', propertyId: 'state', operator: 'equals', statusTargets: [
        { type: 'category', value: 'complete' }, { type: 'option', value: 'ready' },
      ] },
      color: 'property', applyTo: 'property',
    };
    const none: DbConditionalColorRule = {
      condition: { id: 'none', propertyId: 'title', operator: 'contains', value: 'highlight' },
      color: 'default', applyTo: 'row',
    };
    const action = (operation: DbConditionalColorOperation, viewId = 'default'): DbMutation =>
      ({ type: 'view.conditionalColor', id: viewId, operation });
    const mutate = (operation: DbConditionalColorOperation, viewId = 'default') => f.mutate(action(operation, viewId));
    const post = (operation: DbConditionalColorOperation, viewId = 'default') =>
      f.req('owner', f.endpoint + '/mutate', 'POST', action(operation, viewId));
    const added = await mutate({ type: 'add', rule: draft });
    assert.deepEqual(added.views[0].conditionalColors, [draft]);
    assert.equal((await mutate({ type: 'add', rule: draft })).revision, added.revision);
    assert.equal((await post({ type: 'add', rule: { ...draft, color: 'orange' } })).status, 409);
    await Promise.all([
      mutate({ type: 'add', rule: automatic }),
      mutate({ type: 'add', rule: none }),
    ]);
    await Promise.all([
      mutate({ type: 'update', id: 'draft', patch: { condition: { operator: 'equals', value: false } } }),
      mutate({ type: 'update', id: 'none', patch: { color: 'red' } }),
    ]);
    await mutate({ type: 'move', id: 'none', beforeId: 'draft' });
    await mutate({ type: 'move', id: 'auto', beforeId: null });
    const current = await f.get();
    assert.deepEqual(current.views[0].conditionalColors?.map(({ condition }) => condition.id), ['none', 'draft', 'auto']);
    assert.equal(current.views[0].conditionalColors?.[0].color, 'red');
    assert.equal(current.views[0].conditionalColors?.[1].condition.value, false);
    assert.equal((await post({ type: 'move', id: 'auto', beforeId: 'missing' })).status, 409);
    assert.equal((await post({ type: 'update', id: 'missing', patch: { color: 'red' } })).status, 409);
    assert.equal((await mutate({ type: 'remove', id: 'missing' })).revision, current.revision);
    assert.equal((await post({ type: 'add', rule: {
      ...automatic, condition: { id: 'empty', propertyId: 'state', operator: 'is_empty' },
    } })).status, 400);
    assert.equal((await post({ type: 'add', rule: {
      ...none, condition: { id: 'unavailable', propertyId: 'url', operator: 'is_not_empty' },
    } })).status, 400);

    await f.mutate({ type: 'view.duplicate', id: 'default', newId: 'copy' });
    await f.mutate({ type: 'view.update', id: 'copy', patch: { type: 'gallery' } });
    assert.equal((await f.get()).views[1].conditionalColors?.[2].applyTo, 'row');
    assert.equal((await post({ type: 'add', rule: {
      ...automatic, condition: { ...automatic.condition, id: 'gallery_cell' },
    } }, 'copy')).status, 400);
    await f.mutate({ type: 'view.update', id: 'copy', patch: { type: 'chart' } });
    assert.equal((await f.get()).views[1].conditionalColors, undefined);
    assert.equal((await post({ type: 'add', rule: none }, 'copy')).status, 400);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await post({ type: 'remove', id: 'none' })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const oldClient = await f.get();
    const viewWithoutColors = oldClient.views.map(({ conditionalColors: _conditionalColors, ...other }) => other);
    const replaced = await f.req('owner', f.endpoint, 'PUT', { ...oldClient, views: viewWithoutColors });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.equal((await f.get()).views[0].conditionalColors?.length, 3);
    await f.mutate({ type: 'property.update', id: 'state', patch: { options: [] } });
    assert.deepEqual((await f.get()).views[0].conditionalColors?.map(({ condition }) => condition.id), ['none', 'draft']);
    await f.mutate({ type: 'property.update', id: 'flag', patch: { type: 'text' } });
    assert.deepEqual((await f.get()).views[0].conditionalColors?.map(({ condition }) => condition.id), ['none']);
    await mutate({ type: 'remove', id: 'none' });
    assert.equal((await f.get()).views[0].conditionalColors, undefined);
  } finally {
    await f.close();
  }
});

test('linked and published conditional colors retain approved relation operands without leaking private identities', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Public related');
    const restricted = await f.create('Restricted related');
    const doc = await f.create('Linked conditional view', 'doc');
    const setLink = (pageId: string) => f.req('owner', `/api/pages/${pageId}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    for (const page of [f.page, target])
      assert.equal((await setLink(page.id)).status, 200);
    const stamp = new Date().toISOString();
    for (const [page, row] of [[target, 'approved_row'], [restricted, 'restricted_secret_identity']] as const) {
      const added = await f.req('owner', `/api/database/${page.id}/mutate`, 'POST', {
        type: 'row.add', row: { id: row, cells: { title: row }, createdAt: stamp, updatedAt: stamp },
      });
      assert.equal(added.status, 200, await added.clone().text());
    }
    await f.mutate({ type: 'property.add', property: { id: 'person', name: 'Person', type: 'person' } });
    await f.mutate({ type: 'property.add', property: { id: 'label', name: 'Label', type: 'text' } });
    for (const [id, databaseId] of [['approved', target.id], ['private', restricted.id]])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'relation', relation: { databaseId } } });
    const rules: DbConditionalColorRule[] = [
      { condition: { id: 'assignee', propertyId: 'person', operator: 'equals', value: 'owner' }, applyTo: 'row', color: 'yellow' },
      { condition: { id: 'private', propertyId: 'private', operator: 'equals', value: 'restricted_secret_identity' }, applyTo: 'row', color: 'red' },
      { condition: { id: 'public', propertyId: 'approved', operator: 'equals', value: 'approved_row' }, applyTo: 'row', color: 'blue' },
      { condition: { id: 'stale', propertyId: 'approved', operator: 'equals', value: 'stale_secret_identity' }, applyTo: 'row', color: 'purple' },
      { condition: { id: 'safe', propertyId: 'label', operator: 'is_not_empty' }, applyTo: 'row', color: 'green' },
    ];
    await f.mutate({ type: 'view.update', id: 'default', patch: { conditionalColors: rules } });
    const conditionalIds = (data: DbData) => data.views[0].conditionalColors?.map(({ condition }) => condition.id) ?? [];
    assert.deepEqual(conditionalIds(await f.get()), ['assignee', 'private', 'public', 'safe']);
    const raw = await f.req('', `/api/link-pages/${f.page.id}`);
    assert.equal(raw.status, 200);
    assert.deepEqual(conditionalIds(JSON.parse((await raw.json() as { content: string }).content)), ['safe']);
    const publish = async (page: Page, content: string) => {
      const written = await f.req('owner', `/api/hosting/pages/${page.id}/publication`, 'PUT', { title: page.title, content });
      assert.equal(written.status, 200, await written.clone().text());
      const { publication } = await written.json() as { publication: { slug: string } };
      const response = await f.req('', `/api/public/${publication.slug}`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { content: string }).content;
    };
    const publicData = await publish(f.page, '{}');
    assert.deepEqual(conditionalIds(JSON.parse(publicData)), ['public', 'safe']);
    assert.ok(!publicData.includes('restricted_secret_identity') && !publicData.includes('stale_secret_identity'));

    const linkId = crypto.randomUUID();
    const linked = await f.req('owner', f.endpoint + '/linked', 'POST', {
      id: linkId, pageId: doc.id, view: { ...(await f.get()).views[0], id: linkId, conditionalColors: rules },
    });
    assert.equal(linked.status, 200, await linked.clone().text());
    await f.req('owner', `/api/pages/${doc.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    });
    const linkUrl = `/api/database/linked/${linkId}`;
    const loadLinked = async (actor: string) => {
      const response = await f.req(actor, linkUrl);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { data: DbData; viewRevision: string };
    };
    const memberView = await loadLinked('member');
    assert.deepEqual(conditionalIds(memberView.data), ['public', 'safe']);
    assert.equal((await f.req('member', `${linkUrl}?hostPageId=${doc.id}`)).status, 200);
    assert.equal((await f.req('owner', `${linkUrl}?hostPageId=${f.page.id}`)).status, 404);
    const patch = (colorOperation: DbConditionalColorOperation, viewRevision: string) =>
      f.req('member', linkUrl, 'PATCH', { viewRevision, colorOperation });
    const updated = await patch({ type: 'update', id: 'safe', patch: { color: 'orange' } }, memberView.viewRevision);
    assert.equal(updated.status, 200, await updated.clone().text());
    const latestRevision = (await updated.json() as { viewRevision: string }).viewRevision;
    assert.notEqual(latestRevision, memberView.viewRevision);
    assert.equal((await patch({ type: 'update', id: 'safe', patch: { color: 'pink' } }, memberView.viewRevision)).status, 409);
    assert.equal((await patch({ type: 'remove', id: 'private' }, latestRevision)).status, 409);
    const settings = await f.req('member', linkUrl, 'PATCH', {
      viewRevision: latestRevision, view: { ...memberView.data.views[0], name: 'Renamed', conditionalColors: [
        { ...rules[2] }, { ...rules[4], color: 'orange' },
      ] },
    });
    assert.equal(settings.status, 200, await settings.clone().text());
    assert.deepEqual(conditionalIds((await loadLinked('owner')).data), ['assignee', 'private', 'public', 'safe']);
    const currentContent = await f.req('owner', `/api/pages/${doc.id}`);
    const publishedDoc = await publish(doc, (await currentContent.json() as { content: string }).content);
    const embed = JSON.parse(publishedDoc).find(({ type }: { type: string }) => type === 'linkedDatabase');
    assert.deepEqual(conditionalIds(JSON.parse(embed.props.linkedSnapshot)), ['public', 'safe']);
    assert.ok(!publishedDoc.includes('restricted_secret_identity') && !publishedDoc.includes('stale_secret_identity'));
    await f.mutate({ type: 'property.update', id: 'label', patch: { type: 'number' } });
    assert.deepEqual(conditionalIds((await loadLinked('owner')).data), ['assignee', 'private', 'public']);
    const savedLinked = f.db.sqlite.prepare('SELECT view_json FROM linked_database_views WHERE id=?').get(linkId)!;
    assert.ok(!JSON.parse(String(savedLinked.view_json)).conditionalColors.some(
      ({ condition }: DbConditionalColorRule) => condition.id === 'safe',
    ));
  } finally {
    await f.close();
  }
});

test('inserting adjacent to a frozen source column preserves the visible frozen column count', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'frozen', name: 'Frozen', type: 'text' } });
    await f.mutate({ type: 'view.update', id: 'default', patch: { frozenThrough: 'frozen', widths: { frozen: 240 } } });
    const after = await f.mutate({
      type: 'property.add', property: { id: 'inserted', name: 'Inserted', type: 'text' },
      placement: { viewId: 'default', anchorId: 'frozen', side: 'left' },
    });
    assert.deepEqual(after.views[0].propertyOrder, ['title', 'inserted', 'frozen']);
    assert.equal(after.views[0].frozenThrough, 'inserted');
    assert.deepEqual(after.views[0].widths, { frozen: 240 });
  } finally {
    await f.close();
  }
});

test('property duplication copies schema and column placement without copying stored cells or template defaults', async () => {
  const f = await fixture();
  try {
    const source = {
      id: 'state', name: 'Phase (3)  ', type: 'status', icon: '◆', description: 'Project stage',
      options: [
        { id: 'ready', name: 'Ready', color: 'gray', statusCategory: 'todo' },
        { id: 'case', name: 'ready', color: 'blue', statusCategory: 'inProgress' },
        { id: 'done', name: 'Done', color: 'green', statusCategory: 'complete' },
      ],
    } as const;
    await f.mutate({ type: 'property.add', property: { ...source, options: [...source.options] } });
    await f.mutate({ type: 'property.add', property: { id: 'other', name: 'Phase (4)', type: 'text' } });
    await f.addRow('filled', 'Filled', { state: 'done' });
    await f.addRow('empty', 'Empty');
    await f.mutate({ type: 'template.add', template: {
      id: 'fixture', name: 'Template', content: '', cells: { state: 'ready' },
    } });
    const current = await f.mutate({ type: 'view.update', id: 'default', patch: {
      propertyOrder: ['title', 'state', 'other'], widths: { state: 240 }, hiddenProperties: ['state'],
      frozenThrough: 'state', statusDisplay: { state: 'checkbox' },
      filters: [{ id: 'keep-filter', propertyId: 'state', operator: 'equals', value: 'done' }],
      sorts: [{ propertyId: 'state', direction: 'desc' }],
    } });
    await f.mutate({ type: 'view.add', view: {
      ...current.views[0], id: 'second', name: 'Other view',
      propertyOrder: ['title', 'other', 'state'], widths: { state: 370 }, frozenThrough: undefined,
    } });
    const action: DbMutation = { type: 'property.duplicate', id: 'state', newId: 'clone', viewId: 'default' };
    const after = await f.mutate(action);
    const copy = after.schema.properties.find(({ id }) => id === 'clone')!;
    assert.deepEqual(copy, { ...source, id: 'clone', name: 'Phase (4)', options: [source.options[0], source.options[2]] });
    assert.deepEqual(after.schema.properties.find(({ id }) => id === 'state'), source);
    assert.equal(after.rows.find(({ id }) => id === 'filled')?.cells.state, 'done');
    assert.ok(after.rows.every(({ cells }) => !Object.hasOwn(cells, 'clone')));
    assert.deepEqual(after.templates?.[0].cells, { state: 'ready' });
    const [first, second] = after.views;
    assert.deepEqual(first.propertyOrder, ['title', 'state', 'clone', 'other']);
    assert.equal(first.widths.clone, 240);
    assert.equal(first.frozenThrough, 'clone');
    assert.deepEqual(first.hiddenProperties, ['state']);
    assert.deepEqual(first.statusDisplay, { state: 'checkbox' });
    assert.deepEqual(first.filters, current.views[0].filters);
    assert.deepEqual(first.sorts, current.views[0].sorts);
    assert.deepEqual(second.propertyOrder, ['title', 'other', 'state', 'clone']);
    assert.deepEqual(second.widths, { state: 370 });
    assert.equal((await f.mutate(action)).revision, after.revision);
    await f.mutate({ type: 'property.update', id: 'clone', patch: {
      options: [{ id: 'ready', name: 'New name on clone', color: 'gray', statusCategory: 'todo' }, source.options[2]],
    } });
    assert.equal((await f.get()).schema.properties.find(({ id }) => id === 'state')?.options?.[0].name, 'Ready');
  } finally {
    await f.close();
  }
});

test('row-layout property duplication copies schema and group placement without reviving an archived ID', async () => {
  const f = await fixture();
  try {
    const source = { id: 'score', name: '(3)', type: 'number', numberFormat: 'percent' } as const;
    await f.mutate({ type: 'property.add', property: source });
    await f.mutate({ type: 'property.add', property: { id: 'target', name: 'Reserved', type: 'text' } });
    await f.mutate({ type: 'property.add', property: { id: 'tail', name: 'Tail', type: 'text' } });
    await f.mutate({ type: 'property.add', property: { id: 'formula', name: 'Formula (01)', type: 'formula', formula: '1 + 2' } });
    await f.mutate({ type: 'database.rowProperty.section', operation: { type: 'add', id: 'main', name: 'Main' } });
    await f.mutate({ type: 'database.rowProperty.section', operation: { type: 'add', id: 'other', name: 'Other' } });
    await f.mutate({ type: 'database.rowProperty.section', operation: { type: 'assign', propertyId: 'tail', sectionId: 'other' } });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'score', visibility: 'hide' });
    await f.mutate({ type: 'database.rowProperty.pin', propertyId: 'score', pinned: true });
    await f.mutate({ type: 'property.delete', id: 'target' });
    const duplicate = (id: string, newId: string, actor = 'owner') =>
      f.req(actor, f.endpoint + '/mutate', 'POST', { type: 'property.duplicate', id, newId });
    assert.equal((await duplicate('score', 'target')).status, 409);
    const archive = await f.req('owner', f.endpoint + '/deleted-properties');
    assert.equal((await archive.json() as { properties: DbDeletedProperty[] }).properties[0].id, 'target');
    assert.equal((await duplicate('title', 'clone_title')).status, 400);
    assert.equal((await duplicate('score', 'score')).status, 400);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await duplicate('score', 'clone')).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    });
    assert.equal((await duplicate('score', 'clone', 'member')).status, 403);
    const related = await f.create('Related');
    await f.mutate({ type: 'property.add', property: { id: 'relation', name: 'Relation', type: 'relation', relation: { databaseId: related.id } } });
    assert.equal((await duplicate('relation', 'clone_relation')).status, 400);
    const response = await duplicate('score', 'clone');
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json() as DbData;
    assert.deepEqual(data.schema.properties.find(({ id }) => id === 'clone'), { ...source, id: 'clone', name: '(4)' });
    assert.deepEqual(data.rowPropertyOrder?.slice(0, 2), ['score', 'clone']);
    assert.deepEqual(data.rowPropertySections?.[0].propertyIds, ['score', 'clone', 'formula']);
    assert.deepEqual(data.rowPropertyVisibility, { score: 'hide' });
    assert.deepEqual(data.rowPinnedProperties, ['score']);
    assert.equal(data.views[0].propertyOrder.at(-1), 'clone');
    assert.equal(data.views[0].widths.clone, undefined);
    const formula = await f.mutate({ type: 'property.duplicate', id: 'formula', newId: 'clone_formula' });
    assert.deepEqual(formula.schema.properties.find(({ id }) => id === 'clone_formula'), {
      id: 'clone_formula', type: 'formula', name: 'Formula (01) (1)', formula: '1 + 2',
    });
  } finally {
    await f.close();
  }
});

test('property duplication respects the independent timeline column layout and the name length limit', async () => {
  const f = await fixture();
  try {
    const name = '나'.repeat(195) + '😀AB수';
    await f.mutate({ type: 'property.add', property: { id: 'long', name, type: 'text' } });
    const base = (await f.get()).views[0];
    await f.mutate({ type: 'view.add', view: {
      ...base, id: 'timeline_view', name: 'Timeline view', type: 'timeline',
      timelineColumns: [
        { propertyId: 'long', visible: false, width: 276, aggregation: 'count_empty' },
        { propertyId: 'title', visible: true, width: 168 },
      ],
    } });
    const copy = await f.mutate({ type: 'property.duplicate', id: 'long', newId: 'long_copy', viewId: 'timeline_view' });
    assert.deepEqual(copy.views[1].timelineColumns, [
      { propertyId: 'long', visible: false, width: 276, aggregation: 'count_empty' },
      { propertyId: 'long_copy', visible: true, width: 276 },
      { propertyId: 'title', visible: true, width: 168 },
    ]);
    assert.equal(copy.schema.properties.find(({ id }) => id === 'long_copy')?.name, '나'.repeat(195) + ' (1)');
  } finally {
    await f.close();
  }
});

test('deleted database properties restore owned settings, exact cells and both row-trash restore orders', async () => {
  const f = await fixture();
  try {
    const endpoint = f.endpoint + '/deleted-properties';
    const requestList = async (actor = 'owner') => {
      const response = await f.req(actor, endpoint);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return (await response.json() as { properties: DbDeletedProperty[] }).properties;
    };
    const restore = (id: string) => f.req('owner', `${endpoint}/${id}/restore`, 'POST');
    const sharing = `/api/pages/${f.page.id}/sharing`;
    const secrets = { row: 'original long row text', trash: 'private row only in Trash' };
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Private note', type: 'text', description: 'Saved description' } });
    await f.mutate({ type: 'property.add', property: { id: 'other', name: 'Keep', type: 'text' } });
    await f.mutate({ type: 'view.update', id: 'default', patch: {
      propertyOrder: ['title', 'note', 'other'], widths: { note: 312 }, wrappedProperties: ['note'],
      filters: [{ id: 'old-filter', propertyId: 'note', operator: 'contains', value: 'old' }],
    } });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'note', visibility: 'hideIfEmpty' });
    await f.addRow('stay', 'Stay', { note: secrets.row, other: 'keep me' });
    await f.addRow('restore_early', 'Restore early', { note: 'restore row first' });
    await f.addRow('restore_late', 'Restore late', { note: secrets.trash });
    await f.mutate({ type: 'template.add', template: { id: 'keep_template', name: 'Keep', content: '', cells: { note: 'saved template' } } });
    await f.mutate({ type: 'template.add', template: { id: 'replace_template', name: 'Old', content: '', cells: { note: 'must not leak' } } });
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', { type: 'property.delete', id: 'title' })).status, 400);
    const deleted = await f.mutate({ type: 'property.delete', id: 'note' });
    assert.ok(deleted.rows.every(({ cells }) => !Object.hasOwn(cells, 'note')));
    assert.ok(deleted.templates?.every(({ cells }) => !Object.hasOwn(cells, 'note')));
    assert.equal(deleted.views[0].filters.length, 0);
    const [entry] = await requestList();
    assert.deepEqual(Object.keys(entry).sort(), ['deletedAt', 'deletionId', 'id', 'name', 'type']);
    assert.equal(entry.id, 'note');
    assert.equal(entry.name, 'Private note');
    assert.equal(entry.type, 'text');
    const publicRead = await f.req('owner', `/api/pages/${f.page.id}`);
    assert.ok(!(await publicRead.text()).includes(secrets.row));

    await f.req('owner', sharing + '/people', 'POST', { email: 'member@example.test', permission: 'view' });
    assert.equal((await f.req('member', endpoint)).status, 403);
    assert.equal((await f.req('owner', sharing, 'PUT', { access: 'link', permission: 'edit' })).status, 200);
    assert.equal((await f.req('other', f.endpoint)).status, 200);
    assert.equal((await f.req('other', endpoint)).status, 403);
    assert.equal((await f.req('other', `${endpoint}/${entry.deletionId}/restore`, 'POST')).status, 403);
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.add', property: { id: 'note', name: 'A different field', type: 'number' },
    })).status, 409);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await restore(entry.deletionId)).status, 409);
    assert.equal((await f.req('owner', `${endpoint}/${entry.deletionId}`, 'DELETE')).status, 409);
    assert.equal((await requestList()).length, 1);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    await f.mutate({ type: 'row.delete', id: 'restore_early' });
    await f.mutate({ type: 'row.delete', id: 'restore_late' });
    const trashId = (rowId: string) => f.db.sqlite.prepare(
      "SELECT trash_id FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'=?",
    ).get(rowId)!.trash_id;
    assert.equal((await f.req('owner', `/api/trash/${trashId('restore_early')}/restore`, 'POST')).status, 200);
    await f.addRow('new', 'Added after deletion');
    await f.mutate({ type: 'template.delete', id: 'replace_template' });
    const archived = f.db.sqlite.prepare(
      "SELECT archive_json FROM database_deleted_properties WHERE deletion_id=?",
    ).get(entry.deletionId)!;
    const archive = JSON.parse(String(archived.archive_json));
    assert.ok(Array.isArray(archive.rows) && Array.isArray(archive.templates));
    await f.mutate({ type: 'template.add', template: { id: 'replace_template', name: 'New', content: '', cells: { other: 'fresh' } } });
    await f.mutate({ type: 'view.update', id: 'default', patch: {
      name: 'Changed while archived', filters: [{ id: 'new-filter', propertyId: 'other', operator: 'is_not_empty' }],
    } });
    const response = await restore(entry.deletionId);
    assert.equal(response.status, 200, await response.clone().text());
    const restored = await response.json() as DbData;
    assert.deepEqual(restored.schema.properties.map(({ id }) => id), ['title', 'note', 'other']);
    assert.equal(restored.schema.properties[1].description, 'Saved description');
    assert.equal(restored.rows.find(({ id }) => id === 'stay')?.cells.note, secrets.row);
    assert.equal(restored.rows.find(({ id }) => id === 'restore_early')?.cells.note, 'restore row first');
    assert.equal(restored.rows.find(({ id }) => id === 'new')?.cells.note, undefined);
    assert.deepEqual(restored.templates?.map(({ cells }) => cells.note), ['saved template', undefined]);
    assert.equal(restored.views[0].name, 'Changed while archived');
    assert.deepEqual(restored.views[0].filters.map(({ id }) => id), ['new-filter']);
    assert.equal(restored.views[0].widths.note, 312);
    assert.ok(restored.views[0].wrappedProperties?.includes('note'));
    assert.equal(restored.rowPropertyVisibility?.note, 'hideIfEmpty');
    assert.deepEqual(await requestList(), []);
    assert.equal((await restore(entry.deletionId)).status, 404);
    assert.equal((await f.req('owner', `/api/trash/${trashId('restore_late')}/restore`, 'POST')).status, 200);
    assert.equal((await f.get()).rows.find(({ id }) => id === 'restore_late')?.cells.note, secrets.trash);
  } finally {
    await f.close();
  }
});

test('whole replacements archive omitted properties, snapshot purge is atomic, and database trash retains the archive', async () => {
  const f = await fixture();
  try {
    const endpoint = f.endpoint + '/deleted-properties';
    const archive = async () => (await (await f.req('owner', endpoint)).json() as { properties: DbDeletedProperty[] }).properties;
    for (const id of ['first', 'second', 'later'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'number' } });
    await f.addRow('row', 'One', { first: 0, second: 2, later: 3 });
    const old = await f.get();
    const replacement = {
      ...old,
      schema: { properties: old.schema.properties.filter(({ id }) => !['first', 'second'].includes(id)) },
      rows: old.rows.map((row) => ({ ...row, cells: { title: row.cells.title, later: row.cells.later } })),
      views: old.views.map((view) => ({
        ...view, propertyOrder: view.propertyOrder.filter((id) => !['first', 'second'].includes(id)),
      })),
    };
    const replaced = await f.req('owner', f.endpoint, 'PUT', replacement, { 'If-Match': `"db-${old.revision}"` });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    const selected = await archive();
    assert.deepEqual(selected.map(({ id }) => id).sort(), ['first', 'second']);
    await f.mutate({ type: 'property.delete', id: 'later' });
    const purge = (deletionIds: string[]) => f.req('owner', endpoint, 'DELETE', { deletionIds });
    assert.equal((await purge([selected[0].deletionId, crypto.randomUUID()])).status, 409);
    assert.equal((await archive()).length, 3);
    const restored = await f.req('owner', `${endpoint}/${selected.find(({ id }) => id === 'first')!.deletionId}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal((await restored.json() as DbData).rows[0].cells.first, 0);
    const second = selected.find(({ id }) => id === 'second')!;
    assert.deepEqual(await (await purge([second.deletionId])).json(), { success: true });
    const [later] = await archive();
    assert.equal(later.id, 'later');
    assert.equal((await f.req('owner', `${endpoint}/${second.deletionId}`, 'DELETE')).status, 404);

    const unrelated = await f.create('Unrelated database');
    assert.equal((await f.req('owner', `/api/database/${unrelated.id}/deleted-properties/${later.deletionId}/restore`, 'POST')).status, 404);
    const trashDb = async () => {
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
      return f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id)!.trash_id;
    };
    const firstTrash = await trashDb();
    assert.equal((await f.req('owner', endpoint)).status, 404);
    assert.equal((await f.req('owner', `/api/trash/${firstTrash}/restore`, 'POST')).status, 200);
    assert.deepEqual(await archive(), [later]);
    const secondTrash = await trashDb();
    assert.equal((await f.req('owner', `/api/trash/${secondTrash}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_deleted_properties WHERE page_id=?').get(f.page.id), undefined);
  } finally {
    await f.close();
  }
});

test('a new database using a trashed page identifier cannot read or restore its older property archive', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    const create = (actor: string, title: string) => f.req(actor, '/api/pages', 'POST', {
      creationId: id, type: 'database', title,
    });
    const endpoint = `/api/database/${id}`;
    const archived = endpoint + '/deleted-properties';
    const mutate = (actor: string, action: DbMutation) => f.req(actor, endpoint + '/mutate', 'POST', action);
    const list = async (actor: string) =>
      (await (await f.req(actor, archived)).json() as { properties: DbDeletedProperty[] }).properties;
    const original = await (await create('owner', 'Original database')).json() as Page;
    assert.equal(original.id, id);
    const add = { type: 'property.add', property: { id: 'same_id', name: 'Private field', type: 'text' } } as const;
    const deleteField = { type: 'property.delete', id: 'same_id' } as const;
    assert.equal((await mutate('owner', add)).status, 200);
    assert.equal((await mutate('owner', deleteField)).status, 200);
    const [old] = await list('owner');
    assert.equal((await f.req('owner', `/api/pages/${id}`, 'DELETE')).status, 200);
    const trashId = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(id)!.trash_id;
    const replacement = await (await create('other', 'Replacement database')).json() as Page;
    assert.equal(replacement.id, id);
    assert.ok(replacement.createdAt > original.createdAt);
    assert.deepEqual(await list('other'), []);
    assert.equal((await f.req('other', `${archived}/${old.deletionId}/restore`, 'POST')).status, 404);
    assert.equal((await mutate('other', { ...add, property: { ...add.property, name: 'New field' } })).status, 200);
    assert.equal((await mutate('other', deleteField)).status, 200);
    const [current] = await list('other');
    assert.equal(current.name, 'New field');
    assert.equal((await f.req('owner', `/api/trash/${trashId}`, 'DELETE')).status, 200);
    assert.deepEqual(await list('other'), [current]);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_deleted_properties WHERE deletion_id=?').get(old.deletionId), undefined);
  } finally {
    await f.close();
  }
});

test('whole-database replacement preserves silent Person fields and delivers a committed new assignment once', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    }, headers)).status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'assignee', type: 'person', name: 'Assignee' } });
    await f.mutate({ type: 'property.add', property: { id: 'quiet', type: 'person', name: 'Quiet', personNotifications: 'none' } });
    await f.addRow('task', 'Project task');
    const current = await f.get();
    const replacement = {
      ...current,
      schema: { ...current.schema, properties: current.schema.properties.map(({ personNotifications, ...property }) => property) },
      rows: current.rows.map((row) => ({ ...row, cells: { ...row.cells, assignee: ['member'], quiet: ['member'] } })),
    };
    f.db.batch = async (statements) => {
      const results = await batch(statements);
      const first = statements[0] as unknown as { sql: string } | undefined;
      if (first?.sql.includes("UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='database'"))
        results[0]!.meta.changes += 2;
      return results;
    };
    const saved = await f.req('owner', f.endpoint, 'PUT', replacement, { ...headers, 'If-Match': `"db-${current.revision}"` });
    assert.equal(saved.status, 200, await saved.text());
    const stored = await f.get();
    assert.equal(stored.revision, current.revision + 1);
    assert.equal(stored.schema.properties.find(({ id }) => id === 'quiet')?.personNotifications, 'none');
    f.db.batch = batch;
    await f.mutate({ type: 'property.update', id: 'quiet', patch: { personNotifications: 'users' } });
    const inbox = await f.req('member', '/api/inbox?kind=mention', 'GET', undefined, headers);
    assert.equal(inbox.status, 200);
    const { items } = await inbox.json() as { items: Array<{ rowId: string; propertyId: string }> };
    assert.deepEqual(items.map(({ rowId, propertyId }) => [rowId, propertyId]), [['task', 'assignee']]);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('view copies preserve the saved definition and view order is shared without changing the default', async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    const id = initial.defaultViewId;
    const original = await f.mutate({
      type: 'view.update',
      id,
      patch: {
        name: 'Plans',
        filters: [{ id: 'plan_title', propertyId: 'title', operator: 'contains', value: 'Plan' }],
        sorts: [{ propertyId: 'title', direction: 'desc' }],
        groupBy: 'title',
        widths: { title: 420 },
        rowOpenMode: 'center',
      },
    });
    const copy: DbMutation = { type: 'view.duplicate', id, newId: 'plan_copy', name: 'Copy of Plans' };
    await Promise.all([f.mutate(copy), f.mutate(copy)]);
    const copied = await f.get();
    assert.equal(copied.revision, original.revision + 1);
    assert.deepEqual(copied.views, [
      original.views[0],
      { ...original.views[0], id: 'plan_copy', name: 'Copy of Plans' },
    ]);

    const moved = await f.mutate({ type: 'view.move', id: 'plan_copy', beforeId: id });
    assert.deepEqual(moved.views.map((view) => view.id), ['plan_copy', id]);
    assert.equal(moved.defaultViewId, id);
    const repeated = await f.mutate({ type: 'view.move', id: 'plan_copy', beforeId: id });
    assert.equal(repeated.revision, moved.revision);
    const index = await f.req('owner', `${f.endpoint}/views`);
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), {
      views: moved.views.map(({ id, name, type }) => ({ id, name, type })),
      defaultViewId: id,
    });
    const hiddenIndex = await f.req('other', `${f.endpoint}/views`);
    assert.equal(hiddenIndex.status, 403);

    await f.mutate({ type: 'view.update', id: 'plan_copy', patch: { name: 'Secondary plan' } });
    assert.equal((await f.get()).views.find((view) => view.id === id)?.name, 'Plans');
    const invalid = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.move', id: 'plan_copy', beforeId: 'missing',
    });
    assert.equal(invalid.status, 400);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const lockedCopy = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'view.duplicate', id, newId: 'locked_copy',
    });
    assert.equal(lockedCopy.status, 409);
  } finally {
    await f.close();
  }
});

test('repeating database templates atomically create one independent row and resume after a missed run', async () => {
  const f = await fixture();
  try {
    const template = {
      id: 'repeat-plan', name: 'Planning', cells: { title: 'Weekly plan' },
      content: templateBody('Prepare the schedule'),
    };
    await f.mutate({ type: 'template.add', template });
    const url = `${f.endpoint}/templates/${template.id}/repeat`;
    const startDate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const settings = { frequency: 'daily', interval: 1, startDate, time: '09:30', timeZone: 'UTC' };
    const occurrence = Date.parse(`${startDate}T09:30:00Z`);
    assert.equal((await f.req('other', url)).status, 403);
    assert.equal((await f.req('owner', url, 'PUT', { settings: { ...settings, interval: 0 } })).status, 400);
    const save = async () => {
      const response = await f.req('owner', url, 'PUT', { settings });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { repeat: DbTemplateRepeat };
    };
    assert.deepEqual(await save(), { repeat: { settings, nextRunAt: occurrence } });
    assert.deepEqual(await save(), { repeat: { settings, nextRunAt: occurrence } });
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence - 1), 0);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', url, 'PUT', { settings: null })).status, 409);
    const result = await Promise.all([
      runDueDatabaseTemplates(f.host.bindings, occurrence),
      runDueDatabaseTemplates(f.host.bindings, occurrence),
    ]);
    assert.deepEqual(result.sort(), [0, 1]);
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence), 0);

    const afterFirst = await f.get();
    assert.equal(afterFirst.rows.length, 1);
    const first = afterFirst.rows[0]!;
    assert.equal(first.createdBy, 'owner');
    assert.equal(first.cells.title, 'Weekly plan');
    assert.ok(first.pageId);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM page_last_editors WHERE page_id IN (?,?)')
      .get(f.page.id, first.pageId), undefined);
    const readBody = (id: string) => JSON.parse((f.db.sqlite.prepare(
      'SELECT content FROM page_content WHERE page_id=?',
    ).get(id) as { content: string }).content);
    const firstContent = readBody(first.pageId);
    assert.equal(firstContent[0].content[0].text, 'Prepare the schedule');
    assert.equal(firstContent[0].content[0].styles.link, `#${firstContent[0].children[0].id}`);

    const lateRun = occurrence + 7 * 86_400_000 + 60_000;
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, lateRun), 1);
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, lateRun), 0);
    const afterDowntime = await f.get();
    assert.equal(afterDowntime.rows.length, 2);
    assert.ok(afterDowntime.rows[1]?.pageId);
    assert.notEqual(first.pageId, afterDowntime.rows[1].pageId);
    assert.notEqual(firstContent[0].id, readBody(afterDowntime.rows[1].pageId)[0].id);
    assert.deepEqual(await (await f.req('owner', url)).json(), {
      repeat: { settings, nextRunAt: occurrence + 8 * 86_400_000 },
    });

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    assert.deepEqual(await (await f.req('owner', url, 'PUT', { settings: null })).json(), { repeat: null });
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence + 8 * 86_400_000), 0);
  } finally {
    await f.close();
  }
});

test('a recurring template commits the occurrence and its reciprocal link together', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Recurring relation targets');
    const targetPath = `/api/database/${target.id}`;
    const stamp = new Date().toISOString();
    const added = await f.req('owner', `${targetPath}/mutate`, 'POST', { type: 'row.add',
      row: { id: 'folder', cells: { title: 'Folder' }, createdAt: stamp, updatedAt: stamp },
    });
    assert.equal(added.status, 200, await added.clone().text());
    const paired = await f.mutate({ type: 'property.add', property: { id: 'folder', name: 'Folder', type: 'relation',
      relation: { databaseId: target.id } }, inverseName: 'Scheduled items' });
    const inverse = paired.schema.properties.find(({ id }) => id === 'folder')?.relation?.inversePropertyId;
    assert.ok(inverse);
    const template = { id: 'linked-repeat', name: 'Linked repeat', cells: { title: 'Scheduled entry', folder: ['folder'] },
      content: templateBody('Scheduled document') };
    await f.mutate({ type: 'template.add', template });
    const startDate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const settings = { frequency: 'daily', interval: 1, startDate, time: '09:30', timeZone: 'UTC' };
    const occurrence = Date.parse(`${startDate}T09:30:00Z`);
    const repeatPath = `${f.endpoint}/templates/${template.id}/repeat`;
    assert.equal((await f.req('owner', repeatPath, 'PUT', { settings })).status, 200);
    const links = async () => ((await (await f.req('owner', targetPath)).json()) as DbData).rows[0]?.cells[inverse];
    f.db.sqlite.exec(`CREATE TEMP TRIGGER fail_repeat_inverse BEFORE UPDATE ON page_content
      WHEN OLD.page_id='${target.id}' BEGIN SELECT RAISE(IGNORE); END`);
    try {
      assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence), 0);
      assert.deepEqual((await f.get()).rows, []);
      assert.equal(await links(), undefined);
      assert.deepEqual(await (await f.req('owner', repeatPath)).json(), { repeat: { settings, nextRunAt: occurrence } });
    } finally { f.db.sqlite.exec('DROP TRIGGER fail_repeat_inverse'); }

    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence), 1);
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence), 0);
    const [created] = (await f.get()).rows;
    assert.ok(created.pageId);
    assert.deepEqual(created.cells.folder, ['folder']);
    assert.deepEqual(await links(), [created.id]);
    const content = f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(created.pageId) as { content: string };
    assert.equal(JSON.parse(content.content)[0].content[0].text, 'Scheduled document');
  } finally { await f.close(); }
});

test('repeating database templates stop at permission revocation or source template deletion', async () => {
  const f = await fixture();
  try {
    for (const id of ['editor-repeat', 'deleted-repeat'])
      await f.mutate({ type: 'template.add', template: { id, name: id, cells: {}, content: '' } });
    const startDate = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const settings = { frequency: 'daily', interval: 1, startDate, time: '09:30', timeZone: 'UTC' };
    const occurrence = Date.parse(`${startDate}T09:30:00Z`);
    const editorUrl = `${f.endpoint}/templates/editor-repeat/repeat`;
    const deletedUrl = `${f.endpoint}/templates/deleted-repeat/repeat`;
    f.db.sqlite.prepare(
      "INSERT INTO page_permissions(page_id,user_id,permission,created_at) VALUES (?,?,'edit',1)",
    ).run(f.page.id, 'member');
    assert.equal((await f.req('member', editorUrl, 'PUT', { settings })).status, 200);
    assert.equal((await f.req('owner', deletedUrl, 'PUT', { settings })).status, 200);
    await f.mutate({ type: 'template.delete', id: 'deleted-repeat' });
    assert.equal(
      (f.db.sqlite.prepare('SELECT count(*) AS count FROM database_template_repeats').get() as { count: number }).count, 1,
    );
    f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?')
      .run(f.page.id, 'member');
    assert.equal(await runDueDatabaseTemplates(f.host.bindings, occurrence), 0);
    assert.deepEqual(await (await f.req('owner', editorUrl)).json(), { repeat: null });
    assert.equal((await f.get()).rows.length, 0);
  } finally {
    await f.close();
  }
});

test('legacy database normalization preserves option labels and stable IDs; malformed writes and document type confusion are rejected', async () => {
  const f = await fixture();
  try {
    const legacy = {
      title: 'Old body title',
      schema: {
        properties: [
          { id: 'title', name: 'Name', type: 'title' },
          { id: 'state', name: 'State', type: 'select', options: ['Todo', 'Done'] },
        ],
      },
      rows: [
        {
          id: 'legacy',
          cells: { title: 'Existing', state: 'Done' },
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ],
    };
    const original = JSON.stringify(legacy);
    f.db.sqlite
      .prepare('UPDATE page_content SET content=? WHERE page_id=?')
      .run(original, f.page.id);
    const data = await f.get();
    assert.equal(data.title, 'Projects');
    assert.equal(data.views[0]?.type, 'table');
    const done = data.schema.properties
      .find((property) => property.id === 'state')!
      .options!.find((option) => option.name === 'Done')!;
    assert.equal(data.rows[0]?.cells.state, done.id);
    assert.equal(normalizeDatabase(legacy).schema.properties[1]?.options?.[1]?.id, done.id);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
        .content,
      original,
    );
    for (const invalid of [
      {},
      [],
      { schema: { properties: [] }, rows: [] },
      { ...legacy, rows: [{ id: 'bad', cells: { unknown: 'bad' } }] },
    ]) {
      assert.equal((await f.req('owner', f.endpoint, 'PUT', invalid)).status, 400);
      assert.equal(
        f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
          .content,
        original,
      );
    }
    const malformed = await f.host.fetch(
      new Request(`http://localhost${f.endpoint}`, {
        method: 'PUT',
        headers: { cookie: f.cookies.owner!, 'Content-Type': 'application/json' },
        body: '{broken',
      }),
    );
    assert.equal(malformed.status, 400);
    const doc = await f.create('Ordinary', 'doc');
    assert.equal((await f.req('owner', `/api/database/${doc.id}`, 'PUT', data)).status, 404);
    f.db.sqlite
      .prepare('UPDATE pages_meta SET wrapped_key=? WHERE id=?')
      .run('encrypted', f.page.id);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', data)).status, 409);
  } finally {
    await f.close();
  }
});

test('advanced view filters validate a bounded expression tree and apply through publication', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'cost', name: 'Cost', type: 'number' } });
    await f.addRow('alpha', 'Alpha', { cost: 100 });
    await f.addRow('beta_pass', 'Beta fits', { cost: 75 });
    await f.addRow('beta_low', 'Beta low', { cost: 30 });
    await f.addRow('beta_high', 'Beta high', { cost: 120 });
    await f.addRow('other_match', 'Gamma', { cost: 75 });
    const id = (await f.get()).defaultViewId;
    const filters: DbFilterExpression[] = [
      { type: 'group', mode: 'or', id: 'either', filters: [
        { id: 'alpha_name', propertyId: 'title', operator: 'contains', value: 'Alpha' },
        { type: 'group', mode: 'and', id: 'beta_range', filters: [
          { id: 'beta_name', propertyId: 'title', operator: 'contains', value: 'Beta' },
          { id: 'min_cost', propertyId: 'cost', operator: 'gte', value: 60 },
        ] },
      ] },
      { id: 'max_cost', propertyId: 'cost', operator: 'lt', value: 101 },
    ];
    const saved = await f.mutate({ type: 'view.update', id, patch: { filters } });
    const view = saved.views[0];
    assert.deepEqual(view.filters, filters);
    assert.deepEqual(visibleRows(saved, view).map((row) => row.id), ['alpha', 'beta_pass']);
    assert.deepEqual(visibleRows(saved, view, 'fits').map((row) => row.id), ['beta_pass']);

    const condition = { id: 'terminal', propertyId: 'title', operator: 'contains', value: 'Alpha' };
    const group = (id: string, filters: unknown[], mode = 'and') => ({ type: 'group', id, mode, filters });
    for (const invalid of [
      [group('first', [group('second', [group('third', [condition])])])],
      [group('wrong_mode', [condition], 'xor')],
      [group('duplicate_group', [{ ...condition, id: 'duplicate_group' }])],
      [group('unknown_property', [{ ...condition, propertyId: 'missing' }])],
      Array.from({ length: 51 }, (_, index) => ({ ...condition, id: `filter_${index}` })),
    ]) {
      const response = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
        type: 'view.update', id, patch: { filters: invalid },
      });
      assert.equal(response.status, 400);
    }
    assert.equal((await f.get()).revision, saved.revision);

    const publication = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
      title: 'Public filtered view', content: '{}',
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const publicResponse = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
    const frozen = JSON.parse((await publicResponse.json() as { content: string }).content) as DbData;
    assert.deepEqual(visibleRows(frozen, frozen.views[0]).map((row) => row.id), ['alpha', 'beta_pass']);

    const empty = await f.mutate({
      type: 'view.update', id,
      patch: { filters: [...filters, { type: 'group', id: 'empty', mode: 'and', filters: [] }] },
    });
    assert.deepEqual(empty.views[0].filters, filters);
    const pruned = await f.mutate({ type: 'property.delete', id: 'cost' });
    assert.deepEqual(visibleRows(pruned, pruned.views[0]).map((row) => row.id),
      ['alpha', 'beta_pass', 'beta_low', 'beta_high']);
  } finally {
    await f.close();
  }
});

test('database row page property settings preserve rows, concurrent visibility, and linked snapshots', async () => {
  const f = await fixture();
  try {
    for (const id of ['note', 'details'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    const original = await f.addRow('working', 'Working', { note: 'Existing note', details: 'Existing details' });
    const change = (propertyId: string, visibility: 'show' | 'hideIfEmpty' | 'hide'): DbMutation => ({
      type: 'database.propertyVisibility', propertyId, visibility,
    });
    const target = `/api/pages/${f.page.id}/sharing/people`;
    assert.equal((await f.req('owner', target, 'POST', { email: 'member@example.test', permission: 'edit' })).status, 200);
    assert.equal((await f.req('owner', target, 'POST', { email: 'other@example.test', permission: 'view' })).status, 200);
    assert.equal((await f.req('other', f.endpoint + '/mutate', 'POST', change('note', 'hide'))).status, 403);
    await Promise.all([
      f.mutate(change('note', 'hide'), 'member'),
      f.mutate(change('details', 'hideIfEmpty')),
    ]);
    const expected = { note: 'hide', details: 'hideIfEmpty' };
    const configured = await f.get();
    assert.deepEqual(configured.rowPropertyVisibility, expected);
    assert.deepEqual(configured.rows, original.rows);
    assert.deepEqual(configured.views, original.views);
    assert.deepEqual((await f.get('other')).rowPropertyVisibility, expected);
    assert.equal((await f.mutate(change('note', 'hide'))).revision, configured.revision);
    for (const invalid of [change('title', 'hide'), change('missing', 'hide'), {
      type: 'database.propertyVisibility', propertyId: 'note', visibility: 'sometimes',
    }]) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', invalid);
      assert.equal(response.status, 400, await response.clone().text());
    }
    assert.equal((await f.get()).revision, configured.revision);
    const previousClient = await f.req('owner', f.endpoint, 'PUT', { ...configured, rowPropertyVisibility: undefined });
    assert.equal(previousClient.status, 200, await previousClient.clone().text());
    assert.deepEqual((await f.get()).rowPropertyVisibility, expected);
    const invalidReplacement = await f.req('owner', f.endpoint, 'PUT', {
      ...await f.get(), rowPropertyVisibility: { title: 'hide' },
    });
    assert.equal(invalidReplacement.status, 400);
    const ordered = await f.mutate({
      type: 'database.rowProperty.move', propertyId: 'note', targetId: 'details', position: 'after',
    });
    assert.deepEqual(ordered.rowPropertyOrder, ['details', 'note']);
    assert.deepEqual(ordered.rowPropertyVisibility, expected);
    for (const propertyId of ['note', 'details'])
      await f.mutate({ type: 'database.rowProperty.pin', propertyId, pinned: true });
    const sectioned = await f.mutate({
      type: 'database.rowProperty.section', operation: { type: 'add', id: 'shared', name: 'Shared layout' },
    });
    const sections = [{ id: 'shared', name: 'Shared layout', propertyIds: ['details', 'note'] }];
    assert.deepEqual(sectioned.rowPropertySections, sections);
    await f.mutate({ type: 'database.rowProperty.placement', placement: 'details' });
    const pageOptions = { fullWidth: true, hidePropertyIcons: true };
    await f.mutate({ type: 'database.rowPage.options', patch: pageOptions });
    await f.mutate({ type: 'row.pageWidth', id: 'working', rowFullWidth: false });
    const modules = [{ propertyId: 'note', area: 'main' }];
    await f.mutate({
      type: 'database.rowProperty.module', operation: { type: 'set', propertyId: 'note', area: 'main' },
    });

    const destination = await f.create('Linked row page presentation', 'doc');
    const linkId = crypto.randomUUID();
    const link = await f.req('owner', f.endpoint + '/linked', 'POST', {
      id: linkId, pageId: destination.id, view: { ...configured.views[0], id: linkId },
    });
    assert.equal(link.status, 200, await link.clone().text());
    const linked = await (await f.req('owner', `/api/database/linked/${linkId}`)).json() as { data: DbData };
    assert.deepEqual(linked.data.rowPropertyVisibility, expected);
    assert.deepEqual(linked.data.rowPropertyOrder, ['details', 'note']);
    assert.deepEqual(linked.data.rowPinnedProperties, ['details']);
    assert.deepEqual(linked.data.rowPropertySections, sections);
    assert.equal(linked.data.rowPropertyPlacement, 'details');
    assert.deepEqual(linked.data.rowPageOptions, pageOptions);
    assert.equal(linked.data.rows[0].pageFullWidth, false);
    assert.deepEqual(linked.data.rowPropertyModules, modules);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const visitor = await f.req('', `/api/link-pages/${f.page.id}`);
    assert.equal(visitor.status, 200);
    const publicData = JSON.parse((await visitor.json() as { content: string }).content) as DbData;
    assert.deepEqual(publicData.rowPropertyVisibility, expected);
    assert.deepEqual(publicData.rowPropertyOrder, ['details', 'note']);
    assert.deepEqual(publicData.rowPinnedProperties, ['details']);
    assert.deepEqual(publicData.rowPropertySections, sections);
    assert.equal(publicData.rowPropertyPlacement, 'details');
    assert.deepEqual(publicData.rowPageOptions, pageOptions);
    assert.equal(publicData.rows[0].pageFullWidth, false);
    assert.deepEqual(publicData.rowPropertyModules, modules);
    const { content } = await (await f.req('owner', `/api/pages/${destination.id}`)).json() as { content: string };
    const publication = await f.req('owner', `/api/hosting/pages/${destination.id}/publication`, 'PUT', {
      title: destination.title, content,
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const response = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
    const payload = await response.json() as { content: string };
    const blocks = JSON.parse(payload.content) as { type: string; props: { linkedSnapshot: string } }[];
    const snapshot = JSON.parse(blocks.find(({ type }) => type === 'linkedDatabase')!.props.linkedSnapshot) as DbData;
    assert.deepEqual(snapshot.rowPropertyVisibility, expected);
    assert.deepEqual(snapshot.rowPropertyOrder, ['details', 'note']);
    assert.deepEqual(snapshot.rowPinnedProperties, ['details']);
    assert.deepEqual(snapshot.rowPropertySections, sections);
    assert.equal(snapshot.rowPropertyPlacement, 'details');
    assert.deepEqual(snapshot.rowPageOptions, pageOptions);
    assert.equal(snapshot.rows[0].pageFullWidth, false);
    assert.deepEqual(snapshot.rowPropertyModules, modules);
    assert.equal(snapshot.rows[0].cells.note, 'Existing note');

    const removed = await f.mutate({ type: 'property.delete', id: 'note' });
    assert.deepEqual(removed.rowPropertyVisibility, { details: 'hideIfEmpty' });
    assert.deepEqual(removed.rowPropertyOrder, ['details']);
    assert.deepEqual(removed.rowPinnedProperties, ['details']);
    assert.equal(removed.rowPropertyModules, undefined);
    assert.deepEqual(removed.rowPropertySections, [{ ...sections[0], propertyIds: ['details'] }]);
    assert.equal((await f.mutate(change('details', 'show'))).rowPropertyVisibility, undefined);
  } finally {
    await f.close();
  }
});

test('row page property moves keep an independent order and replay against current schema', async () => {
  const f = await fixture();
  try {
    for (const id of ['alpha', 'beta', 'gamma', 'delta'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'beta', visibility: 'hide' });
    const original = await f.addRow('working', 'Working', { alpha: 'A', beta: 'B' });
    assert.equal(original.rowPropertyOrder, undefined);
    assert.deepEqual(databaseRowPropertyOrder(original), ['alpha', 'beta', 'gamma', 'delta']);
    const move = (propertyId: string, targetId: string, position: 'before' | 'after'): DbMutation => ({
      type: 'database.rowProperty.move', propertyId, targetId, position,
    });
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    const first = move('alpha', 'beta', 'after');
    const second = move('delta', 'gamma', 'before');
    await Promise.all([f.mutate(first), f.mutate(second, 'member')]);
    const configured = await f.get();
    assert.deepEqual(configured.rowPropertyOrder, ['beta', 'alpha', 'delta', 'gamma']);
    assert.deepEqual(configured.rows, original.rows);
    assert.deepEqual(configured.views, original.views);
    assert.deepEqual(configured.schema, original.schema);
    assert.deepEqual(configured.rowPropertyVisibility, { beta: 'hide' });
    assert.equal((await f.mutate(first)).revision, configured.revision);
    assert.equal((await f.mutate(move('gamma', 'gamma', 'after'))).revision, configured.revision);
    for (const invalid of [
      move('alpha', 'title', 'after'), move('title', 'alpha', 'before'), move('missing', 'alpha', 'before'),
      { ...first, position: 'invalid' },
    ]) assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);

    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', move('alpha', 'beta', 'before'))).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPropertyOrder: [] })).status, 409);
    assert.deepEqual((await f.get()).rowPropertyOrder, configured.rowPropertyOrder);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const added = await f.mutate({ type: 'property.add', property: { id: 'new', type: 'text', name: 'New' } });
    assert.deepEqual(added.rowPropertyOrder, ['beta', 'alpha', 'delta', 'gamma', 'new']);
    const removed = await f.mutate({ type: 'property.delete', id: 'alpha' });
    assert.deepEqual(removed.rowPropertyOrder, ['beta', 'delta', 'gamma', 'new']);
    const schema = await f.mutate({ type: 'property.reorder', ids: ['title', 'new', 'gamma', 'delta', 'beta'] });
    assert.deepEqual(schema.schema.properties.map(({ id }) => id), ['title', 'new', 'gamma', 'delta', 'beta']);
    assert.deepEqual(schema.rowPropertyOrder, removed.rowPropertyOrder);

    const legacyPut = await f.req('owner', f.endpoint, 'PUT', { ...schema, rowPropertyOrder: undefined });
    assert.equal(legacyPut.status, 200, await legacyPut.clone().text());
    const retained = await f.get();
    assert.deepEqual(retained.rowPropertyOrder, schema.rowPropertyOrder);
    for (const invalid of [{}, ['title'], ['missing'], ['gamma', 'gamma']]) {
      const response = await f.req('owner', f.endpoint, 'PUT', { ...retained, rowPropertyOrder: invalid });
      assert.equal(response.status, 400, await response.clone().text());
    }
    const reset = await f.req('owner', f.endpoint, 'PUT', { ...retained, rowPropertyOrder: [] });
    assert.equal(reset.status, 200, await reset.clone().text());
    const final = await f.get();
    assert.equal(final.rowPropertyOrder, undefined);
    assert.deepEqual(databaseRowPropertyOrder(final), ['new', 'gamma', 'delta', 'beta']);
    assert.deepEqual(final.rowPropertyVisibility, { beta: 'hide' });
  } finally {
    await f.close();
  }
});

test('pinned row properties have a separate order and enforce the header limit atomically', async () => {
  const f = await fixture();
  try {
    const ids = Array.from({ length: MAX_ROW_PINNED_PROPERTIES + 1 }, (_, index) => `field_${index}`);
    const [first, second, third] = ids;
    for (const id of ids) await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: first, visibility: 'hide' });
    await f.mutate({ type: 'database.rowProperty.move', propertyId: third, targetId: first, position: 'before' });
    const original = await f.addRow('working', 'Working', { [first]: 'A', [second]: 'B' });
    assert.equal(original.rowPinnedProperties, undefined);
    const pin = (propertyId: string, pinned = true): DbMutation => ({
      type: 'database.rowProperty.pin', propertyId, pinned,
    });
    const move = (propertyId: string, targetId: string): DbMutation => ({
      type: 'database.rowProperty.move', propertyId, targetId, position: 'before', scope: 'pinned',
    });
    assert.equal((await f.mutate(pin(first, false))).revision, original.revision);
    await f.mutate(pin(first));
    const pinned = await f.mutate(pin(second));
    assert.deepEqual(pinned.rowPinnedProperties, [first, second]);
    assert.deepEqual(pinned.rowPropertyVisibility, original.rowPropertyVisibility);
    assert.deepEqual(pinned.rowPropertyOrder, original.rowPropertyOrder);
    assert.deepEqual(pinned.rows, original.rows);
    assert.deepEqual(pinned.views, original.views);
    assert.deepEqual(pinned.schema, original.schema);
    assert.equal((await f.mutate(pin(first))).revision, pinned.revision);
    const reordered = await f.mutate(move(second, first));
    assert.deepEqual(reordered.rowPinnedProperties, [second, first]);
    assert.deepEqual(reordered.rowPropertyOrder, original.rowPropertyOrder);
    assert.equal((await f.mutate(move(second, first))).revision, reordered.revision);
    const movedMain = await f.mutate({
      type: 'database.rowProperty.move', propertyId: second, targetId: third, position: 'before',
    });
    assert.deepEqual(movedMain.rowPinnedProperties, reordered.rowPinnedProperties);
    for (const invalid of [
      pin('title'), pin('missing'), { ...pin(first), pinned: 'true' },
      move(first, third), move(third, third), { ...move(second, first), scope: 'unknown' },
    ]) assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);

    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'other@example.test', permission: 'view',
    })).status, 200);
    assert.deepEqual((await f.get('other')).rowPinnedProperties, reordered.rowPinnedProperties);
    assert.equal((await f.req('other', f.endpoint + '/mutate', 'POST', pin(third))).status, 403);
    for (const id of ids.slice(2, -2)) await f.mutate(pin(id));
    const contenders = await Promise.all(ids.slice(-2).map((id, index) =>
      f.req(index ? 'member' : 'owner', f.endpoint + '/mutate', 'POST', pin(id)),
    ));
    assert.deepEqual(contenders.map(({ status }) => status).sort(), [200, 400]);
    const full = await f.get();
    assert.equal(full.rowPinnedProperties?.length, MAX_ROW_PINNED_PROPERTIES);
    assert.deepEqual(full.rowPinnedProperties?.slice(0, 2), [second, first]);
    assert.equal((await f.mutate(pin(first))).revision, full.revision);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...full, rowPinnedProperties: ids })).status, 400);

    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    for (const action of [pin(first, false), move(first, second)])
      assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', action)).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPinnedProperties: [] })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const removed = await f.mutate({ type: 'property.delete', id: second });
    assert.deepEqual(removed.rowPinnedProperties, full.rowPinnedProperties?.filter((id) => id !== second));
    const unpinned = await f.mutate(pin(first, false));
    assert.deepEqual(unpinned.rowPinnedProperties, removed.rowPinnedProperties?.filter((id) => id !== first));
    const legacyPut = await f.req('owner', f.endpoint, 'PUT', { ...unpinned, rowPinnedProperties: undefined });
    assert.equal(legacyPut.status, 200, await legacyPut.clone().text());
    const retained = await f.get();
    assert.deepEqual(retained.rowPinnedProperties, unpinned.rowPinnedProperties);
    for (const invalid of [{}, ['title'], ['missing'], [third, third]]) {
      const response = await f.req('owner', f.endpoint, 'PUT', { ...retained, rowPinnedProperties: invalid });
      assert.equal(response.status, 400, await response.clone().text());
    }
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...retained, rowPinnedProperties: [] })).status, 200);
    const reset = await f.get();
    assert.equal(reset.rowPinnedProperties, undefined);
    assert.deepEqual(reset.rowPropertyVisibility, { [first]: 'hide' });
    assert.deepEqual(reset.rowPropertyOrder, retained.rowPropertyOrder);
  } finally {
    await f.close();
  }
});

test('row property sections order members and preserve the flat layout until the last section is removed', async () => {
  const f = await fixture();
  try {
    for (const id of ['alpha', 'beta', 'gamma', 'delta'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'alpha', visibility: 'hide' });
    await f.mutate({ type: 'database.rowProperty.pin', propertyId: 'beta', pinned: true });
    await f.mutate({ type: 'database.rowProperty.move', propertyId: 'gamma', targetId: 'alpha', position: 'before' });
    const flat = await f.addRow('working', 'Working', { alpha: 'A', beta: 'B' });
    const moveProperty = (propertyId: string, targetId: string, position: 'before' | 'after'): DbMutation => ({
      type: 'database.rowProperty.move', scope: 'section', propertyId, targetId, position,
    });
    const noSection = await f.req('owner', f.endpoint + '/mutate', 'POST', moveProperty('alpha', 'beta', 'after'));
    assert.equal(noSection.status, 400);
    const action = (operation: DbRowPropertySectionOperation): DbMutation => ({
      type: 'database.rowProperty.section', operation,
    });
    const add = action({ type: 'add', id: 'main', name: ' Main ' });
    const main = await f.mutate(add);
    assert.deepEqual(main.rowPropertySections, [
      { id: 'main', name: 'Main', propertyIds: ['gamma', 'alpha', 'beta', 'delta'] },
    ]);
    assert.equal((await f.mutate(add)).revision, main.revision);
    const added = await f.mutate(action({ type: 'add', id: 'extras', name: 'Extras' }));
    assert.deepEqual(added.rowPropertySections?.at(-1), { id: 'extras', name: 'Extras', propertyIds: [] });
    await f.mutate(action({ type: 'assign', propertyId: 'beta', sectionId: 'extras' }));
    const assigned = await f.mutate(action({ type: 'assign', propertyId: 'delta', sectionId: 'extras' }));
    assert.equal((await f.mutate(action({ type: 'assign', propertyId: 'delta', sectionId: 'extras' }))).revision,
      assigned.revision);
    assert.deepEqual(assigned.rowPinnedProperties, ['beta']);
    await f.mutate({
      type: 'database.rowProperty.move', scope: 'section', propertyId: 'delta', targetId: 'beta', position: 'before',
    });
    await f.mutate(action({ type: 'rename', id: 'extras', name: 'Side' }));
    const reordered = await f.mutate(action({ type: 'move', id: 'extras', targetId: 'main', position: 'before' }));
    assert.deepEqual(reordered.rowPropertySections, [
      { id: 'extras', name: 'Side', propertyIds: ['delta', 'beta'] },
      { id: 'main', name: 'Main', propertyIds: ['gamma', 'alpha'] },
    ]);
    assert.deepEqual(reordered.rowPropertyOrder, flat.rowPropertyOrder);
    assert.deepEqual(reordered.rowPropertyVisibility, flat.rowPropertyVisibility);
    assert.deepEqual(reordered.rows, flat.rows);
    assert.deepEqual(reordered.views, flat.views);
    const cross = moveProperty('alpha', 'beta', 'before');
    const crossed = await f.mutate(cross);
    assert.deepEqual(crossed.rowPropertySections, [
      { id: 'extras', name: 'Side', propertyIds: ['delta', 'alpha', 'beta'] },
      { id: 'main', name: 'Main', propertyIds: ['gamma'] },
    ]);
    assert.deepEqual(crossed.rowPinnedProperties, reordered.rowPinnedProperties);
    assert.deepEqual(crossed.rowPropertyOrder, reordered.rowPropertyOrder);
    assert.equal((await f.mutate(cross)).revision, crossed.revision);
    const restoredOrder = await f.mutate(moveProperty('alpha', 'gamma', 'after'));
    assert.deepEqual(restoredOrder.rowPropertySections, reordered.rowPropertySections);
    for (const invalid of [
      action({ type: 'add', id: 'main', name: 'Different' }),
      action({ type: 'rename', id: 'main', name: '   ' }),
      action({ type: 'rename', id: 'main', name: 'a'.repeat(101) }),
      action({ type: 'assign', propertyId: 'title', sectionId: 'main' }),
      action({ type: 'assign', propertyId: 'alpha', sectionId: 'missing' }),
      { type: 'database.rowProperty.section', operation: { type: 'assign', propertyId: 'alpha', sectionId: null } },
      moveProperty('alpha', 'missing', 'after'),
      moveProperty('alpha', 'title', 'after'),
    ]) assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
    for (const invalid of [
      {},
      [{ id: 'same', name: 'One', propertyIds: [] }, { id: 'same', name: 'Two', propertyIds: [] }],
      [{ id: 'a', name: 'One', propertyIds: ['beta'] }, { id: 'b', name: 'Two', propertyIds: ['beta'] }],
      [{ id: 'a', name: 'One', propertyIds: ['title'] }],
    ]) {
      const replacement = await f.req('owner', f.endpoint, 'PUT', { ...restoredOrder, rowPropertySections: invalid });
      assert.equal(replacement.status, 400, await replacement.clone().text());
    }
    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', action({
      type: 'rename', id: 'main', name: 'Locked',
    }))).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPropertySections: [] })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });

    const newProperty = await f.mutate({ type: 'property.add', property: { id: 'late', name: 'Late', type: 'text' } });
    assert.deepEqual(newProperty.rowPropertySections?.at(-1)?.propertyIds, ['gamma', 'alpha', 'late']);
    const priorClient = await f.req('owner', f.endpoint, 'PUT', { ...newProperty, rowPropertySections: undefined });
    assert.equal(priorClient.status, 200);
    assert.deepEqual((await f.get()).rowPropertySections, newProperty.rowPropertySections);
    const deletedFirst = await f.mutate(action({ type: 'delete', id: 'extras' }));
    assert.deepEqual(deletedFirst.rowPropertySections?.[0].propertyIds, ['delta', 'beta', 'gamma', 'alpha', 'late']);
    await f.mutate(action({ type: 'add', id: 'later', name: 'Later' }));
    await f.mutate(action({ type: 'assign', propertyId: 'alpha', sectionId: 'later' }));
    const deletedLater = await f.mutate(action({ type: 'delete', id: 'later' }));
    const priorSectionOrder = ['delta', 'beta', 'gamma', 'late', 'alpha'];
    assert.deepEqual(deletedLater.rowPropertySections?.[0].propertyIds, priorSectionOrder);
    assert.equal((await f.mutate(action({ type: 'delete', id: 'later' }))).revision, deletedLater.revision);
    const reset = await f.req('owner', f.endpoint, 'PUT', { ...deletedLater, rowPropertySections: [] });
    assert.equal(reset.status, 200);
    const resetLayout = await f.get();
    assert.equal(resetLayout.rowPropertySections, undefined);
    assert.deepEqual(resetLayout.rowPropertyOrder, deletedLater.rowPropertyOrder);
    const restored = await f.req('owner', f.endpoint, 'PUT', {
      ...resetLayout, rowPropertySections: deletedLater.rowPropertySections,
    });
    assert.equal(restored.status, 200);
    const flattened = await f.mutate(action({ type: 'delete', id: 'main' }));
    assert.equal(flattened.rowPropertySections, undefined);
    assert.deepEqual(flattened.rowPropertyOrder, priorSectionOrder);
    assert.deepEqual(flattened.rowPinnedProperties, ['beta']);
    assert.deepEqual(flattened.rowPropertyVisibility, { alpha: 'hide' });
  } finally {
    await f.close();
  }
});

test('row property placement is sparse, locked with the layout, and independent of property storage', async () => {
  const f = await fixture();
  try {
    for (const id of ['note', 'details'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    await f.mutate({ type: 'database.rowProperty.pin', propertyId: 'note', pinned: true });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'details', visibility: 'hideIfEmpty' });
    await f.mutate({ type: 'database.rowProperty.move', propertyId: 'details', targetId: 'note', position: 'before' });
    await f.mutate({
      type: 'database.rowProperty.section',
      operation: { type: 'add', id: 'summary', name: 'Summary' },
    });
    const before = await f.addRow('work', 'Work', { note: 'Note', details: 'Details' });
    const place = (placement: DbRowPropertyPlacement): DbMutation => ({
      type: 'database.rowProperty.placement', placement,
    });
    assert.equal(before.rowPropertyPlacement, undefined);
    assert.equal((await f.mutate(place('main'))).revision, before.revision);
    const moved = await f.mutate(place('details'));
    assert.deepEqual(moved, { ...before, revision: before.revision + 1, rowPropertyPlacement: 'details' });
    assert.equal((await f.mutate(place('details'))).revision, moved.revision);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'other@example.test', permission: 'view',
    })).status, 200);
    assert.equal((await f.get('other')).rowPropertyPlacement, 'details');
    assert.equal((await f.req('other', f.endpoint + '/mutate', 'POST', place('main'))).status, 403);
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'database.rowProperty.placement', placement: 'sidebar',
    })).status, 400);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...moved, rowPropertyPlacement: null })).status, 400);
    const legacy = await f.req('owner', f.endpoint, 'PUT', { ...moved, rowPropertyPlacement: undefined });
    assert.equal(legacy.status, 200);
    assert.equal((await f.get()).rowPropertyPlacement, 'details');
    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', place('main'))).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPropertyPlacement: 'main' })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });

    assert.equal((await f.mutate(place('main'))).rowPropertyPlacement, undefined);
    const restored = await f.mutate(place('details'));
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...restored, rowPropertyPlacement: 'main' })).status, 200);
    const main = await f.get();
    assert.deepEqual(main, { ...before, revision: main.revision });
  } finally {
    await f.close();
  }
});

test('row page defaults merge concurrently while per-row width remains editable under lock', async () => {
  const f = await fixture();
  try {
    const original = await f.addRow('work', 'Work');
    await f.addRow('other', 'Other');
    const options = (patch: DbRowPageOptions): DbMutation => ({ type: 'database.rowPage.options', patch });
    const width = (rowFullWidth: boolean | null): DbMutation => ({ type: 'row.pageWidth', id: 'work', rowFullWidth });
    for (const [email, permission] of [['member@example.test', 'edit'], ['other@example.test', 'view']]) {
      const response = await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email, permission });
      assert.equal(response.status, 200);
    }
    assert.equal(original.rowPageOptions, undefined);
    assert.equal(original.rows[0].pageFullWidth, undefined);
    await Promise.all([
      f.mutate(options({ fullWidth: true })),
      f.mutate(options({ hidePropertyIcons: true }), 'member'),
      f.mutate(options({ pageDiscussions: false })),
      f.mutate(options({ inlineComments: 'minimal' }), 'member'),
    ]);
    const defaults = await f.get();
    const expected = { fullWidth: true, hidePropertyIcons: true, pageDiscussions: false, inlineComments: 'minimal' };
    assert.deepEqual(defaults.rowPageOptions, expected);
    assert.deepEqual(defaults.schema, original.schema);
    assert.deepEqual(defaults.views, original.views);
    assert.deepEqual(defaults.rows[0], original.rows[0]);
    assert.equal((await f.mutate(options({ fullWidth: true }))).revision, defaults.revision);
    const mutatePath = f.endpoint + '/mutate';
    for (const action of [options({ fullWidth: false }), options({ pageDiscussions: true }), width(false)])
      assert.equal((await f.req('other', mutatePath, 'POST', action)).status, 403);
    assert.deepEqual((await f.get('other')).rowPageOptions, expected);
    for (const invalid of [
      { type: 'database.rowPage.options', patch: { arbitrary: true } },
      { type: 'database.rowPage.options', patch: { fullWidth: 'true' } },
      { type: 'database.rowPage.options', patch: { pageDiscussions: 'false' } },
      { type: 'database.rowPage.options', patch: { inlineComments: 'off' } },
      { type: 'database.rowPage.options', patch: [] },
      { type: 'row.pageWidth', id: 'work', rowFullWidth: 'false' },
      { type: 'row.pageWidth', id: 'missing', rowFullWidth: true },
    ]) assert.equal((await f.req('owner', mutatePath, 'POST', invalid)).status, 400);
    assert.equal((await f.get()).revision, defaults.revision);
    const fullOptionsInvalid = await f.req('owner', f.endpoint, 'PUT', { ...defaults, rowPageOptions: { unsupported: true } });
    assert.equal(fullOptionsInvalid.status, 400);
    const fullRowInvalid = await f.req('owner', f.endpoint, 'PUT', {
      ...defaults, rows: defaults.rows.map((row) => ({ ...row, pageFullWidth: 1 })),
    });
    assert.equal(fullRowInvalid.status, 400);

    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('member', mutatePath, 'POST', options({ fullWidth: false }))).status, 409);
    assert.equal((await f.req('member', mutatePath, 'POST', options({ inlineComments: 'default' }))).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPageOptions: {} })).status, 409);
    const narrowed = await f.mutate(width(false), 'member');
    assert.deepEqual(narrowed.rows[0], { ...original.rows[0], pageFullWidth: false });
    assert.equal(narrowed.rows[1].pageFullWidth, undefined);
    assert.equal((await f.mutate(width(false), 'member')).revision, narrowed.revision);
    const priorClient = await f.req('member', f.endpoint, 'PUT', {
      ...narrowed,
      rowPageOptions: undefined,
      rows: narrowed.rows.map((row) => ({ ...row, pageFullWidth: undefined })),
    });
    assert.equal(priorClient.status, 200, await priorClient.clone().text());
    const preserved = await f.get();
    assert.deepEqual(preserved.rowPageOptions, expected);
    assert.equal(preserved.rows[0].pageFullWidth, false);
    const duplicated = await f.mutate({ type: 'row.duplicate', id: 'work', newId: 'copy' }, 'member');
    assert.equal(duplicated.rows.find(({ id }) => id === 'copy')?.pageFullWidth, false);
    const resetOnPut = await f.req('member', f.endpoint, 'PUT', {
      ...duplicated,
      rows: duplicated.rows.map((row) => row.id === 'work' ? { ...row, pageFullWidth: null } : row),
    });
    assert.equal(resetOnPut.status, 200);
    assert.equal((await f.get()).rows[0].pageFullWidth, undefined);
    assert.equal((await f.mutate(width(true), 'member')).rows[0].pageFullWidth, true);
    assert.equal((await f.mutate(width(null), 'member')).rows[0].pageFullWidth, undefined);
    assert.deepEqual((await f.get()).rowPageOptions, expected);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    assert.deepEqual((await f.mutate(options({ fullWidth: false, hidePropertyIcons: false }))).rowPageOptions,
      { pageDiscussions: false, inlineComments: 'minimal' });
    assert.equal((await f.mutate(options({ pageDiscussions: true, inlineComments: 'default' }))).rowPageOptions, undefined);
  } finally {
    await f.close();
  }
});

test('standalone row property modules use independent area order and replace heading pins atomically', async () => {
  const f = await fixture();
  try {
    for (const id of ['note', 'summary', 'info'])
      await f.mutate({ type: 'property.add', property: { id, type: 'text', name: id } });
    const related = await f.create('Related');
    await f.mutate({
      type: 'property.add',
      property: { id: 'related', name: 'Related', type: 'relation', relation: { databaseId: related.id } },
    });
    await f.mutate({ type: 'database.rowProperty.pin', propertyId: 'note', pinned: true });
    await f.mutate({ type: 'database.propertyVisibility', propertyId: 'note', visibility: 'hide' });
    await f.mutate({ type: 'database.rowProperty.move', propertyId: 'summary', targetId: 'note', position: 'before' });
    await f.mutate({
      type: 'database.rowProperty.section', operation: { type: 'add', id: 'section', name: 'Section' },
    });
    const original = await f.addRow('work', 'Work', { note: 'Keep note', summary: 'Keep summary' });
    const module = (operation: DbRowPropertyModuleOperation): DbMutation => ({
      type: 'database.rowProperty.module', operation,
    });
    const set = (propertyId: string, area: 'main' | 'details' | null) => module({ type: 'set', propertyId, area });
    const move = (propertyId: string, targetId: string) => module({ type: 'move', propertyId, targetId, position: 'before' });
    const promoted = await f.mutate(set('note', 'main'));
    assert.equal(promoted.rowPinnedProperties, undefined);
    assert.deepEqual(promoted.rowPropertyModules, [{ propertyId: 'note', area: 'main' }]);
    await f.mutate(set('info', 'details'));
    await f.mutate(set('summary', 'main'));
    const interleaved = await f.mutate(set('related', 'details'));
    assert.equal((await f.mutate(move('note', 'summary'))).revision, interleaved.revision);
    const reordered = await f.mutate(move('summary', 'note'));
    assert.deepEqual(reordered.rowPropertyModules, [
      { propertyId: 'summary', area: 'main' }, { propertyId: 'info', area: 'details' },
      { propertyId: 'note', area: 'main' }, { propertyId: 'related', area: 'details' },
    ]);
    const relocated = await f.mutate(set('note', 'details'));
    assert.deepEqual(relocated.rowPropertyModules?.filter(({ area }) => area === 'details').map(({ propertyId }) => propertyId),
      ['info', 'related', 'note']);
    assert.equal((await f.mutate(set('note', 'details'))).revision, relocated.revision);
    const pinned = await f.mutate({ type: 'database.rowProperty.pin', propertyId: 'note', pinned: true });
    assert.deepEqual(pinned.rowPinnedProperties, ['note']);
    assert.ok(pinned.rowPropertyModules?.every(({ propertyId }) => propertyId !== 'note'));
    assert.deepEqual(pinned.rowPropertyVisibility, original.rowPropertyVisibility);
    assert.deepEqual(pinned.rowPropertyOrder, original.rowPropertyOrder);
    assert.deepEqual(pinned.rowPropertySections, original.rowPropertySections);
    assert.deepEqual(pinned.rows, original.rows);
    assert.deepEqual(pinned.views, original.views);
    assert.deepEqual(pinned.schema, original.schema);
    const demoted = await f.mutate(set('info', null));
    assert.ok(demoted.rowPropertyModules?.every(({ propertyId }) => propertyId !== 'info'));
    assert.deepEqual(demoted.rowPropertySections, original.rowPropertySections);
    assert.equal((await f.mutate(set('info', null))).revision, demoted.revision);
    for (const invalid of [
      set('title', 'main'), set('missing', 'details'), move('summary', 'related'),
      { type: 'database.rowProperty.module', operation: { type: 'set', propertyId: 'summary', area: 'elsewhere' } },
    ]) assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
    for (const invalid of [
      {}, [{ propertyId: 'title', area: 'main' }], [{ propertyId: 'missing', area: 'details' }],
      [{ propertyId: 'note', area: 'main' }, { propertyId: 'note', area: 'details' }],
      [{ propertyId: 'note', area: 'main' }],
    ]) assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...demoted, rowPropertyModules: invalid })).status, 400);

    const locked = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', set('summary', null))).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...locked, rowPropertyModules: [] })).status, 409);
    const editable = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...editable, rowPropertyModules: undefined })).status, 200);
    const retained = await f.get();
    assert.deepEqual(retained.rowPropertyModules, editable.rowPropertyModules);
    const overridden = await f.req('owner', f.endpoint, 'PUT', {
      ...retained, rowPinnedProperties: undefined,
      rowPropertyModules: [...retained.rowPropertyModules!, { propertyId: 'note', area: 'details' }],
    });
    assert.equal(overridden.status, 200);
    const modulesOnly = await f.get();
    assert.equal(modulesOnly.rowPinnedProperties, undefined);
    assert.ok(modulesOnly.rowPropertyModules?.some(({ propertyId }) => propertyId === 'note'));
    const pinsOverride = await f.req('owner', f.endpoint, 'PUT', {
      ...modulesOnly, rowPinnedProperties: ['note'], rowPropertyModules: undefined,
    });
    assert.equal(pinsOverride.status, 200);
    const restoredPins = await f.get();
    assert.deepEqual(restoredPins.rowPinnedProperties, ['note']);
    assert.ok(restoredPins.rowPropertyModules?.every(({ propertyId }) => propertyId !== 'note'));
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { ...restoredPins, rowPropertyModules: [] })).status, 200);
    assert.equal((await f.get()).rowPropertyModules, undefined);
  } finally {
    await f.close();
  }
});

test('resetting the row layout clears database presentation atomically and preserves item widths and content', async () => {
  const f = await fixture();
  try {
    for (const id of ['note', 'details'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'text' } });
    await f.addRow('work', 'Work', { note: 'Keep note', details: 'Keep details' });
    await f.addRow('wide', 'Wide');
    const tab = { id: 'layout-tab', name: 'Projects', sourceId: f.page.id, viewId: (await f.get()).defaultViewId };
    const setup: DbMutation[] = [
      { type: 'row.pageWidth', id: 'work', rowFullWidth: false },
      { type: 'row.pageWidth', id: 'wide', rowFullWidth: true },
      { type: 'template.add', template: { id: 'plan', name: 'Plan', cells: { note: 'Template note' }, content: '' } },
      { type: 'template.default', id: 'plan' },
      { type: 'database.propertyVisibility', propertyId: 'note', visibility: 'hide' },
      { type: 'database.rowProperty.move', propertyId: 'details', targetId: 'note', position: 'before' },
      { type: 'database.rowProperty.pin', propertyId: 'note', pinned: true },
      { type: 'database.rowProperty.section', operation: { type: 'add', id: 'custom', name: 'Custom' } },
      { type: 'database.rowProperty.placement', placement: 'details' },
      { type: 'database.rowProperty.module', operation: { type: 'set', propertyId: 'details', area: 'main' } },
      { type: 'database.rowPage.options', patch: { fullWidth: true, hidePropertyIcons: true, pageDiscussions: false, inlineComments: 'minimal' } },
      { type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } },
      { type: 'database.rowLayout.tabs', operation: { type: 'add', tab } },
    ];
    for (const action of setup) await f.mutate(action);
    const configured = await f.get();
    const layout = {
      rowPropertyVisibility: { note: 'hide' },
      rowPropertyOrder: ['details', 'note'],
      rowPinnedProperties: ['note'],
      rowPropertySections: [{ id: 'custom', name: 'Custom', propertyIds: ['details', 'note'] }],
      rowPropertyPlacement: 'details',
      rowPropertyModules: [{ propertyId: 'details', area: 'main' }],
      rowPageOptions: { fullWidth: true, hidePropertyIcons: true, pageDiscussions: false, inlineComments: 'minimal' },
      rowLayoutTabs: { enabled: true, tabs: [tab] },
    } satisfies Required<Pick<DbData, (typeof DATABASE_ROW_LAYOUT_FIELDS)[number]>>;
    const assertLayout = (data: DbData) => {
      for (const field of DATABASE_ROW_LAYOUT_FIELDS) assert.deepEqual(data[field], layout[field]);
    };
    const assertDefault = (data: DbData) => {
      for (const field of DATABASE_ROW_LAYOUT_FIELDS) assert.equal(Object.hasOwn(data, field), false);
      assert.equal(data.rows[0].pageFullWidth, false);
      assert.equal(data.rows.find(({ id }) => id === 'wide')?.pageFullWidth, true);
      assert.equal(data.rows[0].cells.note, 'Keep note');
    };
    assertLayout(configured);
    const legacy = { ...configured };
    for (const field of DATABASE_ROW_LAYOUT_FIELDS) delete legacy[field];
    assert.equal((await f.req('owner', f.endpoint, 'PUT', legacy)).status, 200);
    assertLayout(await f.get());

    const target = await f.create('Linked row layout', 'doc');
    const linkedId = crypto.randomUUID();
    const linked = await f.req('owner', f.endpoint + '/linked', 'POST', {
      id: linkedId, pageId: target.id, view: { ...configured.views[0], id: linkedId },
    });
    assert.equal(linked.status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const publish = async () => {
      const response = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
        title: 'Row layout snapshot', content: '{}',
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { publication: { slug: string } }).publication.slug;
    };
    const readPublication = async (slug: string) => {
      const response = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
      assert.equal(response.status, 200);
      return JSON.parse((await response.json() as { content: string }).content) as DbData;
    };
    const originalSlug = await publish();
    assertLayout(await readPublication(originalSlug));

    const reset: DbMutation = { type: 'database.rowLayout.reset' };
    assert.equal((await f.req('other', f.endpoint + '/mutate', 'POST', reset)).status, 403);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', reset)).status, 409);
    const beforeReset = await f.mutate({ type: 'database.lock', scope: 'personal', locked: false });
    const cleared = await f.mutate(reset);
    const expected = { ...beforeReset, revision: beforeReset.revision + 1 };
    for (const field of DATABASE_ROW_LAYOUT_FIELDS) delete expected[field];
    assert.deepEqual(cleared, expected);
    assertDefault(cleared);
    assert.equal((await f.mutate(reset)).revision, cleared.revision);
    const updatedLinked = await f.req('owner', `/api/database/linked/${linkedId}`);
    assert.equal(updatedLinked.status, 200);
    assertDefault((await updatedLinked.json() as { data: DbData }).data);
    const publicLink = await f.req('', `/api/link-pages/${f.page.id}`);
    assert.equal(publicLink.status, 200);
    assertDefault(JSON.parse((await publicLink.json() as { content: string }).content) as DbData);
    assertLayout(await readPublication(originalSlug));
    assertDefault(await readPublication(await publish()));
  } finally {
    await f.close();
  }
});

test('item page tabs persist independently and enforce database and saved view access on writes and reads', async () => {
  const f = await fixture();
  try {
    const tabsAction = (operation: DbRowLayoutTabOperation): DbMutation => ({ type: 'database.rowLayout.tabs', operation });
    const tabs = (operation: DbRowLayoutTabOperation, actor = 'owner') => f.mutate(tabsAction(operation), actor);
    const request = (operation: unknown, actor = 'owner') =>
      f.req(actor, `${f.endpoint}/mutate`, 'POST', { type: 'database.rowLayout.tabs', operation });
    const source = await f.create('Private source');
    const sourceEndpoint = `/api/database/${source.id}`;
    const original = (await (await f.req('owner', sourceEndpoint)).json()) as DbData;
    const sourceMutation = await f.req('owner', `${sourceEndpoint}/mutate`, 'POST', {
      type: 'view.duplicate', id: original.defaultViewId, newId: 'filtered', name: 'Filtered',
    });
    assert.equal(sourceMutation.status, 200);
    const local = { id: 'local', name: 'Projects', sourceId: f.page.id, viewId: (await f.get()).defaultViewId };
    const remote = { id: 'remote', name: '  Private tab title  ', sourceId: source.id, viewId: 'filtered' };
    const savedRemote = { ...remote, name: remote.name.trim() };
    const enabled = await tabs({ type: 'mode', tabbed: true });
    assert.deepEqual(enabled.rowLayoutTabs, { enabled: true, tabs: [] });
    assert.equal((await request({ type: 'mode', tabbed: 'true' })).status, 400);
    const share = async (id: string, permission: 'view' | 'edit') => {
      const response = await f.req('owner', `/api/pages/${id}/sharing/people`, 'POST', {
        email: 'member@example.test', permission,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await share(f.page.id, 'edit');
    assert.equal((await request({ type: 'add', tab: remote }, 'member')).status, 403);
    const otherWorkspace = await f.req('owner', '/api/workspaces', 'POST', { name: 'Other workspace' });
    assert.equal(otherWorkspace.status, 201);
    const { workspace } = await otherWorkspace.json() as { workspace: Workspace };
    const outside = await f.create('Outside source', 'database', workspace.id);
    assert.equal((await request({ type: 'add', tab: { ...local, sourceId: outside.id } })).status, 403);
    assert.equal((await request({ type: 'add', tab: { ...remote, viewId: 'missing' } })).status, 400);
    assert.equal((await request({ type: 'add', tab: { ...remote, name: ' '.repeat(5) } })).status, 400);
    assert.equal((await request({ type: 'add', tab: { ...remote, name: 'x'.repeat(101) } })).status, 400);
    await tabs({ type: 'add', tab: local });
    const added = await tabs({ type: 'add', tab: remote });
    assert.deepEqual(added.rowLayoutTabs, { enabled: true, tabs: [local, savedRemote] });
    assert.equal((await tabs({ type: 'add', tab: remote })).revision, added.revision);
    assert.equal((await request({ type: 'add', tab: { ...remote, name: 'Duplicate ID' } })).status, 400);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...added, rowLayoutTabs: { enabled: true, tabs: [local, local] },
    })).status, 400);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...added, rowLayoutTabs: { enabled: true, tabs: Array.from(
        { length: MAX_DATABASE_ROW_LAYOUT_TABS + 1 }, (_, index) => ({ ...local, id: `tab${index}` }),
      ) },
    })).status, 400);
    const moved = await tabs({ type: 'move', id: remote.id, targetId: local.id, position: 'before' });
    assert.deepEqual(moved.rowLayoutTabs?.tabs, [savedRemote, local]);
    assert.equal((await tabs({ type: 'move', id: remote.id, targetId: local.id, position: 'before' })).revision, moved.revision);
    await tabs({ type: 'rename', id: local.id, name: 'Local view' });
    const disabled = await tabs({ type: 'mode', tabbed: false });
    assert.deepEqual(disabled.rowLayoutTabs, { enabled: false, tabs: [savedRemote, { ...local, name: 'Local view' }] });
    assert.deepEqual((await tabs({ type: 'mode', tabbed: true })).rowLayoutTabs?.tabs, disabled.rowLayoutTabs?.tabs);
    assert.deepEqual((await f.get('member')).rowLayoutTabs, { enabled: true, tabs: [{ ...local, name: 'Local view' }] });

    await share(source.id, 'view');
    const shared = await f.get('member');
    assert.deepEqual(shared.rowLayoutTabs?.tabs, disabled.rowLayoutTabs?.tabs);
    await f.db.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').bind(source.id, 'member').run();
    const viewer = await f.get('member');
    assert.ok(!JSON.stringify(viewer).includes(savedRemote.name));
    assert.ok(!JSON.stringify(viewer.rowLayoutTabs).includes(source.id));
    assert.equal((await f.req('member', f.endpoint, 'PUT', viewer)).status, 200);
    assert.deepEqual((await f.get()).rowLayoutTabs?.tabs, disabled.rowLayoutTabs?.tabs);
    await tabs({ type: 'rename', id: local.id, name: 'Renamed local tab' }, 'member');
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await request({ type: 'mode', tabbed: false })).status, 409);
    const lockedProjection = await f.get('member');
    assert.equal((await f.req('member', f.endpoint, 'PUT', lockedProjection)).status, 200);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });

    const publication = async () => {
      const published = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
        title: 'Tabs', content: '{}',
      });
      assert.equal(published.status, 200);
      const { publication: { slug } } = await published.json() as { publication: { slug: string } };
      const response = await f.req('', `/api/public/${slug}`);
      assert.equal(response.status, 200);
      return JSON.parse((await response.json() as { content: string }).content) as DbData;
    };
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.deepEqual((await publication()).rowLayoutTabs?.tabs?.map(({ id }) => id), [local.id]);
    await f.req('owner', `/api/pages/${source.id}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.deepEqual((await publication()).rowLayoutTabs?.tabs?.map(({ id }) => id), [remote.id, local.id]);
    const link = await f.req('', `/api/link-pages/${f.page.id}`);
    assert.equal(link.status, 200);
    assert.deepEqual(JSON.parse((await link.json() as { content: string }).content).rowLayoutTabs, { enabled: true, tabs: [] });

    const deleted = await f.req('owner', `${sourceEndpoint}/mutate`, 'POST', { type: 'view.delete', id: remote.viewId });
    assert.equal(deleted.status, 200);
    assert.deepEqual((await f.get()).rowLayoutTabs?.tabs.map(({ id }) => id), [local.id]);
    await f.addRow('after-view-deletion');
    await tabs({ type: 'delete', id: local.id });
    assert.deepEqual((await f.get()).rowLayoutTabs, { enabled: true, tabs: [] });
    const empty = await tabs({ type: 'delete', id: remote.id });
    assert.equal((await tabs({ type: 'delete', id: remote.id })).revision, empty.revision);
    assert.equal((await tabs({ type: 'mode', tabbed: false })).rowLayoutTabs, undefined);
  } finally {
    await f.close();
  }
});

test('live link row tabs return only the configured public saved view and revoke access immediately', async () => {
  const f = await fixture();
  try {
    const source = await f.create('External source');
    const privateRelation = await f.create('Private related source');
    const sourceEndpoint = `/api/database/${source.id}`;
    const tabsEndpoint = `/api/link-pages/${f.page.id}/database-tabs`;
    const readTab = (tab: string, actor = '') => f.req(actor, `${tabsEndpoint}/${tab}`);
    const readTabs = (actor = '') => f.req(actor, tabsEndpoint);
    const readLayout = async (actor = '') => {
      const result = await readTabs(actor);
      assert.equal(result.status, 200, await result.clone().text());
      assert.equal(result.headers.get('Cache-Control'), 'no-store');
      return (await result.json() as Pick<DbData, 'rowLayoutTabs'>).rowLayoutTabs;
    };
    const share = async (id: string, access: 'restricted' | 'link', permission = 'view') => {
      const result = await f.req('owner', `/api/pages/${id}/sharing`, 'PUT', { access, permission });
      assert.equal(result.status, 200, await result.clone().text());
    };
    const change = async (id: string, action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const addRow = (id: string, databaseId: string, cells: Record<string, string | string[]>) => {
      const now = new Date().toISOString();
      return change(databaseId, { type: 'row.add', row: { id, cells, createdAt: now, updatedAt: now } });
    };
    const initial = await change(source.id, {
      type: 'property.add', property: { id: 'relation', name: 'Private relationship', type: 'relation', relation: { databaseId: privateRelation.id } },
    });
    await change(source.id, { type: 'view.duplicate', id: initial.defaultViewId, newId: 'filtered', name: 'Filtered view' });
    await change(source.id, { type: 'view.update', id: 'filtered', patch: {
      filters: [{ id: 'match', propertyId: 'title', operator: 'contains', value: 'Included' }],
    } });
    await addRow('private-related-row', privateRelation.id, { title: 'Private row label' });
    await addRow('matching', source.id, { title: 'Included row', relation: ['private-related-row'] });
    await addRow('not-matching', source.id, { title: 'Excluded row' });
    await f.addRow('host-row', 'Standalone item');
    const materialized = await f.req('owner', `${f.endpoint}/row/host-row/page`);
    assert.equal(materialized.status, 200);
    const { pageId: rowPageId } = await materialized.json() as { pageId: string };
    await share(rowPageId, 'link');
    const readRowLink = async () => {
      const response = await f.req('', `/api/link-pages/${rowPageId}`);
      assert.equal(response.status, 200);
      return await response.json() as { databaseId?: string };
    };
    assert.equal((await readRowLink()).databaseId, undefined);
    const host = await f.mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } });
    const remote = { id: 'remote', name: 'Live source tab', sourceId: source.id, viewId: 'filtered' };
    const same = { id: 'same', name: 'Host table', sourceId: f.page.id, viewId: host.defaultViewId };
    for (const tab of [remote, same])
      await f.mutate({ type: 'database.rowLayout.tabs', operation: { type: 'add', tab } });

    assert.equal((await readTabs()).status, 404);
    assert.equal((await readTab(same.id, 'owner')).status, 404);
    await share(f.page.id, 'link');
    assert.equal((await readRowLink()).databaseId, f.page.id);
    assert.deepEqual(await readLayout(), { enabled: true, tabs: [same] });
    assert.deepEqual(await readLayout('owner'), { enabled: true, tabs: [same] });
    assert.equal((await readTab(remote.id)).status, 404);
    assert.equal((await readTab(remote.id, 'owner')).status, 404);
    const local = await readTab(same.id);
    assert.equal(local.status, 200);
    assert.equal((await local.json() as { sourceId: string }).sourceId, f.page.id);

    await share(source.id, 'link', 'edit');
    assert.deepEqual(await readLayout(), { enabled: true, tabs: [remote, same] });
    assert.equal((await readTab(initial.defaultViewId)).status, 404);
    const arbitraryArguments = await f.req('', `${tabsEndpoint}/${remote.id}?view=${initial.defaultViewId}&sourceId=${privateRelation.id}`);
    assert.equal(arbitraryArguments.status, 200);
    assert.equal(arbitraryArguments.headers.get('Cache-Control'), 'no-store');
    const text = await arbitraryArguments.text();
    const { data, sourceId } = JSON.parse(text) as { data: DbData; sourceId: string };
    assert.equal(sourceId, source.id);
    assert.equal(data.permission, 'view');
    assert.equal(data.defaultViewId, 'filtered');
    assert.deepEqual(data.views.map(({ id }) => id), ['filtered']);
    assert.deepEqual(data.rows.map(({ id }) => id), ['matching']);
    assert.deepEqual(data.views[0].filters, [{ id: 'match', propertyId: 'title', operator: 'contains', value: 'Included' }]);
    assert.equal(data.rowLayoutTabs, undefined);
    for (const privateValue of [privateRelation.id, 'private-related-row', 'Private row label', 'Excluded row']) {
      assert.equal(text.includes(privateValue), false);
    }
    assert.equal((await f.req('', sourceEndpoint)).status, 401);

    await change(source.id, { type: 'row.update', id: 'not-matching', cells: { title: 'Included later' } });
    const updated = await readTab(remote.id);
    assert.equal(updated.status, 200);
    assert.deepEqual((await updated.json() as { data: DbData }).data.rows.map(({ id }) => id), ['matching', 'not-matching']);
    await share(source.id, 'restricted');
    assert.deepEqual(await readLayout(), { enabled: true, tabs: [same] });
    const revokedSource = await readTab(remote.id);
    assert.equal(revokedSource.status, 404);
    assert.equal(revokedSource.headers.get('Cache-Control'), 'no-store');
    assert.equal((await readTab(remote.id, 'owner')).status, 404);
    await share(source.id, 'link');
    await change(source.id, { type: 'view.delete', id: remote.viewId });
    assert.deepEqual(await readLayout(), { enabled: true, tabs: [same] });
    assert.equal((await readTab(remote.id)).status, 404);

    await f.mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: false } });
    assert.equal(await readLayout(), undefined);
    assert.equal((await readTab(same.id)).status, 404);
    await f.mutate({ type: 'database.rowLayout.tabs', operation: { type: 'mode', tabbed: true } });
    await share(f.page.id, 'restricted');
    const revokedHost = await readTabs();
    assert.equal(revokedHost.status, 404);
    assert.equal(revokedHost.headers.get('Cache-Control'), 'no-store');
    assert.equal((await readTab(same.id)).status, 404);
    assert.equal((await readRowLink()).databaseId, undefined);
  } finally {
    await f.close();
  }
});

test('contextual row tabs scope saved views to direct relations on real host rows in live and frozen reads', async () => {
  const f = await fixture();
  try {
    const source = await f.create('Related work');
    const other = await f.create('Other source');
    const sourcePath = `/api/database/${source.id}`;
    const tabsPath = `/api/link-pages/${f.page.id}/database-tabs`;
    const setSource = async (action: DbMutation) => {
      const response = await f.req('owner', `${sourcePath}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    for (const [id, target] of [['connection', f.page], ['other-connection', other]] as const)
      await setSource({ type: 'property.add', property: { id, name: id, type: 'relation', relation: { databaseId: target.id } } });
    const relationList = async (actor: string, hostId = f.page.id) => {
      const response = await f.req(actor, `${sourcePath}/views?relatedTo=${hostId}`);
      assert.equal(response.status, 200);
      return (await response.json() as { relations: Array<{ id: string; name: string }> }).relations;
    };
    await f.req('owner', `/api/pages/${source.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
    assert.deepEqual(await relationList('member'), []);
    assert.deepEqual(await relationList('owner'), [{ id: 'connection', name: 'connection' }]);
    assert.deepEqual(await relationList('owner', other.id), [{ id: 'other-connection', name: 'other-connection' }]);

    for (const id of ['row-a', 'row-b', 'row-empty']) await f.addRow(id);
    const prepared = await setSource({ type: 'database.subItems', enabled: true });
    await setSource({ type: 'view.duplicate', id: prepared.defaultViewId, newId: 'work', name: 'Selected work' });
    await setSource({ type: 'view.update', id: 'work', patch: {
      subItemsDisplay: 'nested', subItemsFilter: 'parents',
      filters: [{ id: 'title', propertyId: 'title', operator: 'starts_with', value: 'Included' }],
    } });
    const addSource = (id: string, title: string, connection: string[]) => {
      const now = new Date().toISOString();
      return setSource({ type: 'row.add', row: { id, cells: { title, connection }, createdAt: now, updatedAt: now } });
    };
    await addSource('both-parent', 'Included shared parent', ['row-a', 'row-b']);
    await addSource('related-child', 'Nested row a', ['row-a']);
    await addSource('only-b-parent', 'Included row b', ['row-b']);
    await addSource('outside-context-child', 'Child of the other context', ['row-a']);
    await addSource('not-passed', 'Excluded by the view', ['row-a']);
    await addSource('unrelated', 'Included but unrelated', []);
    await setSource({ type: 'row.reparent', id: 'related-child', parentRowId: 'both-parent' });
    await setSource({ type: 'row.reparent', id: 'outside-context-child', parentRowId: 'only-b-parent' });

    const action = (operation: DbRowLayoutTabOperation): DbMutation => ({ type: 'database.rowLayout.tabs', operation });
    const request = (operation: DbRowLayoutTabOperation) => f.req('owner', `${f.endpoint}/mutate`, 'POST', action(operation));
    await f.mutate(action({ type: 'mode', tabbed: true }));
    const tab = { id: 'work', name: 'Related work', sourceId: source.id, viewId: 'work', relationPropertyId: 'connection' };
    assert.equal((await request({ type: 'add', tab: { ...tab, relationPropertyId: 'other-connection' } })).status, 400);
    const configured = await f.mutate(action({ type: 'add', tab }));
    assert.deepEqual(configured.rowLayoutTabs, { enabled: true, tabs: [tab] });
    assert.equal((await f.mutate(action({ type: 'relation', id: tab.id, propertyId: 'connection' }))).revision, configured.revision);
    assert.equal((await request({ type: 'relation', id: tab.id, propertyId: 'title' })).status, 400);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...configured, rowLayoutTabs: { enabled: true, tabs: [{ ...tab, relationPropertyId: 'other-connection' }] },
    })).status, 400);

    const setSharing = async (id: string, access: 'link' | 'restricted') => {
      const response = await f.req('owner', `/api/pages/${id}/sharing`, 'PUT', { access, permission: 'view' });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await setSharing(source.id, 'link');
    const publish = async () => {
      const response = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
        title: 'Context snapshot', content: '{}',
      });
      assert.equal(response.status, 200, await response.clone().text());
      const { publication } = await response.json() as { publication: { slug: string } };
      return publication.slug;
    };
    const snapshot = async (slug: string) => {
      const response = await f.req('', `/api/public/${slug}`);
      assert.equal(response.status, 200);
      const { content } = await response.json() as { content: string };
      return { content, data: JSON.parse(content) as DbData };
    };
    const slug = await publish();
    const frozen = await snapshot(slug);
    const layout = frozen.data.publishedRowLayout;
    assert.ok(layout);
    assert.deepEqual(layout.rowScopes, { work: { 'row-a': ['both-parent', 'related-child'], 'row-b': ['both-parent', 'only-b-parent'] } });
    assert.deepEqual(layout.views.work.rows.map(({ id }) => id), ['both-parent', 'related-child', 'only-b-parent']);
    assert.ok(layout.views.work.rows.every((row) => row.cells.connection === undefined));
    for (const omitted of ['Child of the other context', 'Excluded by the view', 'Included but unrelated'])
      assert.equal(frozen.content.includes(omitted), false, omitted);

    await setSharing(f.page.id, 'link');
    assert.deepEqual(await relationList('member'), [{ id: 'connection', name: 'connection' }]);
    const read = (suffix = '') => f.req('', `${tabsPath}/${tab.id}${suffix}`);
    assert.equal((await read()).status, 404);
    assert.equal((await read('?row=outside-context-child')).status, 404);
    const ids = async (rowId: string) => {
      const response = await read(`?row=${rowId}`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { data: DbData }).data.rows.map(({ id }) => id);
    };
    assert.deepEqual(await ids('row-a'), ['both-parent', 'related-child']);
    assert.deepEqual(await ids('row-b'), ['both-parent', 'only-b-parent']);
    assert.deepEqual(await ids('row-empty'), []);

    await setSource({ type: 'property.delete', id: 'connection' });
    const removedConnection = (await (await f.req(
      'owner', `/api/database/${source.id}/deleted-properties`,
    )).json() as { properties: DbDeletedProperty[] }).properties.find(({ id }) => id === 'connection');
    assert.ok(removedConnection);
    assert.equal((await f.req(
      'owner', `/api/database/${source.id}/deleted-properties/${removedConnection.deletionId}`, 'DELETE',
    )).status, 200);
    await setSource({ type: 'property.add', property: {
      id: 'connection', name: 'Repointed relation', type: 'relation', relation: { databaseId: other.id },
    } });
    assert.deepEqual(await relationList('owner'), []);
    assert.equal((await read('?row=row-a')).status, 404);
    assert.deepEqual((await (await f.req('', tabsPath)).json() as Pick<DbData, 'rowLayoutTabs'>).rowLayoutTabs,
      { enabled: true, tabs: [] });
    assert.deepEqual((await f.get('member')).rowLayoutTabs, { enabled: true, tabs: [] });
    assert.deepEqual((await f.get()).rowLayoutTabs?.tabs, [tab]);
    assert.equal((await snapshot(slug)).content, frozen.content);
    assert.equal(await publish(), slug);
    assert.deepEqual((await snapshot(slug)).data.rowLayoutTabs, { enabled: true, tabs: [] });
    const repaired = await f.mutate(action({ type: 'relation', id: tab.id, propertyId: null }));
    assert.equal(repaired.rowLayoutTabs?.tabs[0].relationPropertyId, undefined);
    assert.equal((await read()).status, 200);
  } finally {
    await f.close();
  }
});

test('database structure lock preserves row edits and scopes personal overrides to each editor', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'status', name: 'Status', type: 'select', options: [
        { id: 'open', name: 'Open', color: 'blue' },
        { id: 'closed', name: 'Closed', color: 'gray' },
      ] },
    });
    await f.addRow('existing', 'Existing', { status: 'open' });
    for (const [email, permission] of [
      ['member@example.test', 'edit'],
      ['other@example.test', 'view'],
    ]) {
      const shared = await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
        email, permission,
      });
      assert.equal(shared.status, 200, await shared.clone().text());
    }

    const mutatePath = `${f.endpoint}/mutate`;
    const lock = (scope: 'everyone' | 'personal', locked: boolean, user = 'owner') =>
      f.mutate({ type: 'database.lock', scope, locked }, user);
    const locked = await lock('everyone', true);
    assert.deepEqual(locked.structureLock, {});
    const updateView: DbMutation = { type: 'view.update', id: locked.defaultViewId, patch: { name: 'Renamed view' } };
    const changeVisibility: DbMutation = {
      type: 'database.propertyVisibility', propertyId: 'status', visibility: 'hideIfEmpty',
    };
    for (const action of [
      updateView,
      changeVisibility,
      { type: 'property.add', property: { id: 'cost', name: 'Cost', type: 'number' } },
      { type: 'property.option.add', id: 'status', option: { id: 'new', name: 'New', color: 'green' } },
      { type: 'property.option.color', id: 'status', optionId: 'open', color: 'purple' },
    ]) {
      const blocked = await f.req('member', mutatePath, 'POST', action);
      assert.equal(blocked.status, 409, await blocked.clone().text());
    }
    const replacement = {
      ...locked,
      structureLock: undefined,
      views: [{ ...locked.views[0], name: 'Bulk rename' }, ...locked.views.slice(1)],
    };
    assert.equal((await f.req('owner', f.endpoint, 'PUT', replacement)).status, 409);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...locked, rowPropertyVisibility: { status: 'hide' },
    })).status, 409);
    assert.equal((await f.get()).revision, locked.revision);
    assert.equal((await f.req('other', mutatePath, 'POST', {
      type: 'database.lock', scope: 'personal', locked: false,
    })).status, 403);

    const edited = await f.mutate({ type: 'row.update', id: 'existing', cells: { status: 'closed' } }, 'member');
    assert.equal(edited.rows[0].cells.status, 'closed');
    const created = await f.req('member', `${f.endpoint}/row`, 'POST', { cells: { title: 'Added while locked' } });
    assert.equal(created.status, 200, await created.clone().text());
    const memberData = await f.get('member');
    assert.deepEqual(memberData.structureLock, {});
    assert.equal(memberData.rows.length, 2);
    const replaceCells = await f.req('member', f.endpoint, 'PUT', {
      ...memberData,
      structureLock: undefined,
      rows: memberData.rows.map((row) => row.id === 'existing'
        ? { ...row, cells: { ...row.cells, status: 'open' } }
        : row),
    });
    assert.equal(replaceCells.status, 200, await replaceCells.clone().text());
    const stillLocked = await f.get('member');
    assert.deepEqual(stillLocked.structureLock, {});
    assert.equal(stillLocked.rows[0].cells.status, 'open');

    const override = await lock('personal', false);
    assert.deepEqual(override.structureLock, { unlockedFor: ['owner'] });
    assert.deepEqual((await f.get('member')).structureLock, {});
    assert.deepEqual((await f.get('other')).structureLock, {});
    assert.equal((await f.req('member', mutatePath, 'POST', updateView)).status, 409);
    assert.equal((await f.mutate(updateView)).views[0].name, 'Renamed view');
    assert.deepEqual((await f.mutate(changeVisibility)).rowPropertyVisibility, { status: 'hideIfEmpty' });

    const memberOverride = await lock('personal', false, 'member');
    assert.deepEqual(memberOverride.structureLock, { unlockedFor: ['member'] });
    assert.deepEqual((await f.get()).structureLock, { unlockedFor: ['owner'] });
    assert.deepEqual((await f.get('other')).structureLock, {});
    const replaced = await f.req('owner', f.endpoint, 'PUT', {
      ...memberOverride,
      structureLock: undefined,
      views: [{ ...memberOverride.views[0], name: 'Editor bulk rename' }, ...memberOverride.views.slice(1)],
    });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.equal((await f.get()).views[0].name, 'Editor bulk rename');
    assert.deepEqual((await f.get()).structureLock, { unlockedFor: ['owner'] });
    assert.deepEqual((await f.get('member')).structureLock, { unlockedFor: ['member'] });

    const page = await f.req('other', `/api/pages/${f.page.id}`);
    assert.equal(page.status, 200);
    const pageContent = JSON.parse((await page.json() as { content: string }).content) as DbData;
    assert.equal(pageContent.structureLock?.unlockedFor, undefined);

    const publication = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
      title: 'Published locked database', content: '{}',
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const publicResponse = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
    assert.equal(publicResponse.status, 200);
    const snapshot = JSON.parse((await publicResponse.json() as { content: string }).content) as DbData;
    assert.equal(snapshot.structureLock?.unlockedFor, undefined);
    assert.deepEqual(snapshot.rows.map((row) => row.cells.title), ['Existing', 'Added while locked']);

    assert.deepEqual((await lock('personal', true)).structureLock, {});
    assert.equal((await f.req('owner', mutatePath, 'POST', updateView)).status, 409);
    assert.deepEqual((await f.get('member')).structureLock, { unlockedFor: ['member'] });
    assert.equal((await lock('everyone', false, 'member')).structureLock, undefined);
    assert.equal((await f.get()).structureLock, undefined);
    assert.equal((await f.mutate(updateView, 'member')).views[0].name, 'Renamed view');
  } finally {
    await f.close();
  }
});

test('database templates configure defaults and atomically materialize independent documents', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: {
      id: 'status', name: 'Status', type: 'select', options: [
        { id: 'planned', name: 'Planned', color: 'blue' },
        { id: 'active', name: 'Active', color: 'green' },
      ],
    } });
    const first: DbTemplate = {
      id: 'brief',
      name: 'Release brief',
      cells: { status: 'planned' },
      content: templateBody('Original plan'),
    };
    const second: DbTemplate = {
      id: 'followup',
      name: 'Follow-up',
      cells: { title: '' },
      content: templateBody('Follow-up body'),
    };
    await f.mutate({ type: 'template.add', template: first });
    await f.mutate({ type: 'template.add', template: second });
    const copied = await f.mutate({
      type: 'template.duplicate', id: first.id, newId: 'brief-copy', name: 'Brief copy',
    });
    assert.deepEqual(copied.templates?.[1], { ...first, id: 'brief-copy', name: 'Brief copy' });
    const primary = copied.defaultViewId;
    await f.mutate({ type: 'view.add', view: {
      ...copied.views[0], id: 'followup-view', name: 'Follow-ups',
    } });
    await f.mutate({ type: 'template.default', id: first.id });
    await f.mutate({ type: 'template.default', id: second.id, viewId: 'followup-view' });
    await f.mutate({ type: 'template.default', id: null, viewId: primary });

    const row = (id: string, options: Partial<Extract<DbMutation, { type: 'row.add' }>> = {}) => ({
      type: 'row.add' as const,
      row: {
        id, cells: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      },
      ...options,
    });
    assert.equal((await f.mutate(row('blank', { viewId: primary }))).rows[0].pageId, undefined);
    const viewSpecific = (await f.mutate(row('view-specific', { viewId: 'followup-view' })))
      .rows.find((entry) => entry.id === 'view-specific')!;
    assert.equal(viewSpecific.cells.title, null);
    const childBody = (pageId: string) =>
      String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content);
    const assertCopy = (pageId: string, expected: string) => {
      const body = JSON.parse(childBody(pageId));
      const checkId = body[0].children[0].id;
      const headingId = body[0].id;
      assert.notEqual(headingId, 'heading');
      assert.notEqual(checkId, 'check');
      assert.equal(body[0].content[0].styles.link, `#${checkId}`);
      body[0].id = 'heading';
      body[0].children[0].id = 'check';
      body[0].content[0].styles.link = '#check';
      assert.deepEqual(body, JSON.parse(expected));
      return [headingId, checkId];
    };
    assertCopy(viewSpecific.pageId!, second.content);
    await f.mutate({ type: 'template.default', id: null, viewId: primary, inherit: true });
    const inherited = row('inherited', { viewId: primary });
    const [one, retry] = await Promise.all([f.mutate(inherited), f.mutate(inherited)]);
    const created = one.rows.find((entry) => entry.id === 'inherited')!;
    assert.equal(retry.rows.find((entry) => entry.id === 'inherited')!.pageId, created.pageId);
    assert.equal(one.revision, retry.revision);
    assert.deepEqual(created.cells, { title: 'Release brief', status: 'planned' });
    assert.equal(created.templateRequestHash, undefined);
    const explicit = row('explicit', { templateId: first.id, viewId: 'followup-view' });
    explicit.row.cells = { title: 'Not the default', status: 'active' };
    const another = (await f.mutate(explicit)).rows.find((entry) => entry.id === 'explicit')!;
    assert.notEqual(another.pageId, created.pageId);
    assert.deepEqual(another.cells, explicit.row.cells);
    assert.notDeepEqual(assertCopy(created.pageId!, first.content), assertCopy(another.pageId!, first.content));

    await f.mutate({ type: 'template.update', id: first.id, patch: { content: templateBody('Revised plan') } });
    await f.mutate({ type: 'row.update', id: 'inherited', cells: { title: 'Edited instance' } });
    const revised = await f.mutate(row('revised'));
    assertCopy(revised.rows.find((entry) => entry.id === 'revised')!.pageId!, templateBody('Revised plan'));
    assertCopy(created.pageId!, first.content);
    await f.mutate({ type: 'template.delete', id: first.id });
    assert.equal((await f.get()).defaultTemplateId, undefined);
    const replayAfterDeletion = await f.mutate(inherited);
    assert.equal(replayAfterDeletion.rows.find((entry) => entry.id === 'inherited')?.cells.title, 'Edited instance');
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      ...inherited, templateId: second.id,
    })).status, 409);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'template.delete', id: second.id,
    })).status, 409);
    const lockedCreate = await f.req('owner', `${f.endpoint}/row`, 'POST', {
      templateId: second.id, cells: { title: '' },
    });
    assert.equal(lockedCreate.status, 200, await lockedCreate.clone().text());
    const lockedRow = (await lockedCreate.json() as { row: DbData['rows'][number] }).row;
    assert.equal(lockedRow.cells.title, null);
    assert.equal(lockedRow.templateRequestHash, undefined);
    assertCopy(lockedRow.pageId!, second.content);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const reduced = await f.mutate({ type: 'property.delete', id: 'status' });
    assert.deepEqual(reduced.templates?.find((entry) => entry.id === 'brief-copy')?.cells, {});
    assert.equal(reduced.rows.filter((entry) => entry.id === 'inherited').length, 1);
  } finally {
    await f.close();
  }
});

test('database template drafts are absent from read-only, link, history, and publication responses', async () => {
  const f = await fixture();
  try {
    const secret = 'Private template body';
    const template = { id: 'private-draft', name: 'Private draft', cells: {}, content: templateBody(secret) };
    await f.mutate({ type: 'template.add', template });
    const configured = await f.mutate({
      type: 'template.default', id: template.id, viewId: (await f.get()).defaultViewId,
    });
    const invalidMath = JSON.parse(template.content);
    invalidMath[0].type = 'mathBlock';
    invalidMath[0].props.latex = { not: 'a string' };
    const invalidLink = JSON.parse(template.content);
    invalidLink[0].content[0].styles.link = 'urn:quilt:unsupported';
    for (const content of ['{"not":"blocks"}', JSON.stringify(invalidMath), JSON.stringify(invalidLink)]) {
      const invalid = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
        type: 'template.update', id: template.id, patch: { content },
      });
      assert.equal(invalid.status, 400);
    }
    assert.equal((await f.get()).templates?.[0].content, template.content);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const assertRedacted = (data: DbData) => {
      assert.equal(data.templates, undefined);
      assert.equal(data.defaultTemplateId, undefined);
      assert(data.views.every((view) => view.defaultTemplateId === undefined));
      assert(!JSON.stringify(data).includes(secret));
    };
    assertRedacted(await f.get('member'));
    const direct = await f.req('member', `/api/pages/${f.page.id}`);
    assertRedacted(JSON.parse((await direct.json() as { content: string }).content));
    const sharedLink = await f.req('other', `/api/link-pages/${f.page.id}`);
    assert.equal(sharedLink.status, 200, await sharedLink.clone().text());
    assertRedacted(JSON.parse((await sharedLink.json() as { content: string }).content));

    const destination = await f.create('Linked draft', 'doc');
    await f.req('owner', `/api/pages/${destination.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    });
    const linkId = crypto.randomUUID();
    const link = await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id: linkId, pageId: destination.id, view: { ...configured.views[0], id: linkId },
    });
    assert.equal(link.status, 200, await link.clone().text());
    const live = await f.req('member', `/api/database/linked/${linkId}`);
    assert.equal(live.status, 200, await live.clone().text());
    const linked = await live.json() as { data: DbData; viewRevision: string };
    assertRedacted(linked.data);
    const localEdit = await f.req('member', `/api/database/linked/${linkId}`, 'PATCH', {
      viewRevision: linked.viewRevision,
      view: { ...linked.data.views[0], name: 'Local view', defaultTemplateId: 'nonexistent-template' },
    });
    assert.equal(localEdit.status, 200, await localEdit.clone().text());
    const ownerView = (await (await f.req('owner', `/api/database/linked/${linkId}`)).json() as {
      data: DbData;
    }).data.views[0];
    assert.equal(ownerView.name, 'Local view');
    assert.equal(ownerView.defaultTemplateId, template.id);

    const sourcePublication = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
      title: 'Public database', content: '{}',
    });
    assert.equal(sourcePublication.status, 200, await sourcePublication.clone().text());
    const { publication } = await sourcePublication.json() as { publication: { slug: string } };
    const published = await f.host.fetch(new Request(`http://localhost/api/public/${publication.slug}`));
    assert.equal(published.status, 200);
    assertRedacted(JSON.parse((await published.json() as { content: string }).content));

    const current = await f.get();
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...current,
      templates: undefined,
      views: current.views.map((view) => ({ ...view, defaultTemplateId: undefined })),
    })).status, 200);
    assert.deepEqual((await f.get()).templates, [template]);
    await f.mutate({ type: 'template.delete', id: template.id });
    const snapshot = f.db.sqlite.prepare(
      'SELECT filename FROM page_history WHERE page_id=? AND content LIKE ? ORDER BY created_at DESC',
    ).get(f.page.id, `%${secret}%`)!;
    assert.ok(snapshot.filename);
    const historyPath = `/api/history/${f.page.id}/version/${snapshot.filename}`;
    assert.equal((await f.req('member', historyPath)).status, 403);
    const history = await f.req('owner', historyPath);
    assert.equal(history.status, 200);
    assertRedacted(JSON.parse((await history.json() as { content: string }).content));
  } finally {
    await f.close();
  }
});

test('moving a full-page database preserves its records, direct sharing, and linked views', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Destination', 'doc');
    const linkHost = await f.create('Linked view host', 'doc');
    const differentDb = await f.create('Other database');
    await f.addRow('entry', 'Entry');
    const { pageId: rowPage } = await (await f.req('owner', `${f.endpoint}/row/entry/page`)).json() as { pageId: string };
    const body = templateBody('Body stays');
    assert.equal((await f.req('owner', `/api/pages/${rowPage}/content`, 'PUT', { content: body })).status, 200);
    const stamp = new Date().toISOString();
    assert.equal((await f.req('owner', `/api/database/${differentDb.id}/mutate`, 'POST', {
      type: 'row.add', row: { id: 'other_entry', cells: { title: 'Other row' }, createdAt: stamp, updatedAt: stamp },
    })).status, 200);
    const { pageId: otherRowPage } = await (await f.req('owner', `/api/database/${differentDb.id}/row/other_entry/page`)).json() as { pageId: string };
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    const data = await f.get();
    const link = crypto.randomUUID();
    assert.equal((await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id: link, pageId: linkHost.id, view: { ...data.views[0], id: link, name: 'Retained view' },
    })).status, 200);
    const before = f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)?.content;
    const move = (parentId: string | null, user = 'owner') =>
      f.req(user, `${f.endpoint}/move`, 'POST', { parentId }, user === 'owner' ? { 'X-Workspace-Id': f.workspace.id } : {});
    assert.equal((await move(differentDb.id)).status, 400);
    assert.equal((await move(rowPage)).status, 400);
    assert.equal((await move(null, 'member')).status, 403);
    for (const parent of [target.id, otherRowPage, null]) {
      const response = await move(parent);
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json() as Page;
      assert.equal(result.id, f.page.id);
      assert.equal(result.parentId, parent);
      assert.equal(result.workspaceId, f.workspace.id);
      assert.equal(result.ownerId, f.page.ownerId);
    }
    assert.equal((await f.get()).revision, data.revision);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)?.content, before);
    assert.equal((await f.get('member')).permission, 'view');
    const row = await (await f.req('owner', `/api/pages/${rowPage}`)).json() as Page & { content: string };
    assert.equal(row.parentId, f.page.id);
    assert.equal(row.content, body);
    assert.equal((await f.req('owner', `/api/database/linked/${link}`)).status, 200);
    const again = await (await move(null)).json() as Page;
    assert.equal(again.parentId, null);
  } finally {
    await f.close();
  }
});

test('full database Move distinguishes slash-inserted inline databases from full-page linked blocks', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Destination', 'doc');
    for (const mode of ['inline', 'page']) {
      const host = await f.create(`Host ${mode}`, 'doc');
      const id = crypto.randomUUID(), anchorId = 'database_anchor';
      const content = JSON.stringify([{ id: anchorId, type: 'paragraph', props: {}, content: [], children: [] }]);
      assert.equal((await f.req('owner', `/api/pages/${host.id}/content`, 'PUT', { content })).status, 200);
      const created = await f.req('owner', `/api/pages/${host.id}/database-block`, 'POST', { id, anchorId, mode });
      assert.equal(created.status, 200, await created.clone().text());
      const response = await f.req('owner', `/api/database/${id}/move`, 'POST', { parentId: target.id }, { 'X-App-Locale': 'ko' });
      if (mode === 'inline') {
        assert.equal(response.status, 409, await response.clone().text());
        assert.match((await response.json() as { error: string }).error, /인라인/);
        assert.equal(f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(id)?.parent_id, host.id);
      } else {
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal((await response.json() as Page).parentId, target.id);
        const path = `/api/database/linked/${id}`;
        const readLink = async () => {
          const response = await f.req('owner', path);
          assert.equal(response.status, 200);
          return await response.json() as { openSourcePage?: boolean; data: DbData; viewRevision: string };
        };
        assert.equal((await readLink()).openSourcePage, true);
        assert.equal((await f.req('owner', `/api/database/${id}/move`, 'POST', { parentId: null })).status, 200);
        const original = await readLink();
        assert.equal(original.openSourcePage, true);
        const edited = await f.req('owner', path, 'PATCH', {
          view: { ...original.data.views[0], name: 'Custom' }, viewRevision: original.viewRevision,
        });
        assert.equal(edited.status, 200, await edited.clone().text());
        assert.ok(!(await readLink()).openSourcePage);
      }
    }
  } finally {
    await f.close();
  }
});

test('database Move enforces both parent permissions while same-parent ordering still accepts an editor', async () => {
  const f = await fixture();
  try {
    const oldParent = await f.create('Old parent', 'doc');
    const target = await f.create('New parent', 'doc');
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const make = async (title: string, type: 'doc' | 'database') => await (await f.req('owner', '/api/pages', 'POST', {
      title, type, parentId: oldParent.id,
    }, headers)).json() as Page;
    const first = await make('First', 'doc');
    const source = await make('Moved DB', 'database');
    const last = await make('Last', 'doc');
    const grant = async (page: Page, permission: 'view' | 'edit' | 'full', created = true) => {
      const path = `/api/pages/${page.id}/sharing/people`;
      const r = created ? await f.req('owner', path, 'POST', { email: 'member@example.test', permission })
        : await f.req('owner', `${path}/member`, 'PUT', { permission });
      assert.equal(r.status, 200, await r.clone().text());
    };
    const move = (parentId: string | null) => f.req('member', `/api/database/${source.id}/move`, 'POST', { parentId });
    const reorder = (parentId: string, order: number) =>
      f.req('member', `/api/pages/${source.id}/reorder`, 'PUT', { parentId, order });
    await grant(oldParent, 'view');
    await grant(target, 'edit');
    await grant(source, 'full');
    assert.equal((await move(target.id)).status, 403);
    await grant(oldParent, 'edit', false);
    await grant(target, 'view', false);
    assert.equal((await move(target.id)).status, 403);
    await grant(target, 'edit', false);
    await grant(source, 'edit', false);
    assert.equal((await move(oldParent.id)).status, 403);
    assert.equal((await reorder(target.id, 0)).status, 403);
    assert.equal((await reorder(oldParent.id, 0)).status, 200);
    assert.deepEqual(f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE parent_id=? ORDER BY sort_order')
      .all(oldParent.id).map(({ id }) => id), [source.id, first.id, last.id]);
    await grant(source, 'full', false);
    assert.equal((await move(null)).status, 403);
    const moved = await move(target.id);
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.equal((await moved.json() as Page).parentId, target.id);
    assert.equal(f.db.sqlite.prepare('SELECT permission FROM page_permissions WHERE page_id=? AND user_id=?')
      .get(source.id, 'member')?.permission, 'full');
  } finally {
    await f.close();
  }
});

test('full database and ordinary document moves both reject inverse-edge races at commit', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Potential parent', 'doc');
    await f.addRow('entry', 'Row');
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/entry/page`)).json() as { pageId: string };
    const parentOf = (id: string) => f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(id)?.parent_id;
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('database_move_conflict'))) {
        raced = true;
        f.db.sqlite.prepare('UPDATE pages_meta SET parent_id=? WHERE id=?').run(pageId, target.id);
      }
      return batch(statements);
    };
    const conflict = await f.req('owner', `${f.endpoint}/move`, 'POST', { parentId: target.id });
    assert.equal(conflict.status, 409, await conflict.clone().text());
    assert.equal(raced, true);
    assert.equal(parentOf(f.page.id), null);
    assert.equal(parentOf(target.id), pageId);
    f.db.sqlite.prepare('UPDATE pages_meta SET parent_id=NULL WHERE id=?').run(target.id);

    raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('WITH RECURSIVE ancestors(id,parent_id)'))) {
        raced = true;
        f.db.sqlite.prepare('UPDATE pages_meta SET parent_id=? WHERE id=?').run(target.id, f.page.id);
      }
      return batch(statements);
    };
    const legacy = await f.req('owner', `/api/pages/${target.id}/reorder`, 'PUT', { parentId: pageId, order: 0 });
    assert.equal(legacy.status, 409, await legacy.clone().text());
    assert.equal(raced, true);
    assert.equal(parentOf(target.id), null);
    assert.equal(parentOf(f.page.id), target.id);
    assert.equal(parentOf(pageId), f.page.id);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('relation picker creation atomically creates one real target row and replaces or appends links', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Target');
    const targetPath = '/api/database/' + target.id;
    const stamps = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const seeded = await f.req('owner', targetPath + '/mutate', 'POST', {
      type: 'row.add', row: { id: 'prior', cells: { title: 'Prior target' }, ...stamps },
    });
    assert.equal(seeded.status, 200, await seeded.clone().text());
    await f.addRow('source');
    for (const [id, limit] of [['one', 1], ['many', undefined]] as const) {
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'relation',
        relation: { databaseId: target.id, limit } } });
    }
    const before = await f.mutate({ type: 'row.update', id: 'source', cells: { one: ['prior'], many: ['prior'] } });
    assert.deepEqual(before.relationCreatePermissions, { one: true, many: true });
    const endpoint = f.endpoint + '/row/source/relation/';
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const request = { title: '  New related page  ', requestId: crypto.randomUUID(),
      expectedTargetId: target.id, expectedSelection: ['prior'] };
    const add = (property: string, body = request, actor = 'owner') =>
      f.req(actor, endpoint + property + '/create', 'POST', body, headers);
    const responses = await Promise.all([add('one'), add('one')]);
    for (const response of responses) assert.equal(response.status, 200, await response.clone().text());
    const result = await responses[0]!.json() as { data: DbData; rowId: string };
    const repeated = await responses[1]!.json() as typeof result;
    assert.equal(repeated.rowId, result.rowId);
    assert.equal(result.data.revision, before.revision + 1);
    assert.equal(repeated.data.revision, result.data.revision);
    assert.deepEqual(result.data.rows[0]?.cells.one, [result.rowId]);
    assert.equal(result.data.relationOptions?.one.find(({ id }) => id === result.rowId)?.title, 'New related page');
    const readTarget = async () => (await (await f.req('owner', targetPath)).json()) as DbData;
    const createdTarget = await readTarget();
    assert.deepEqual(createdTarget.rows.map(({ id, cells, pageId }) => [id, cells.title, pageId]),
      [['prior', 'Prior target', undefined], [result.rowId, 'New related page', undefined]]);
    assert.equal((await add('one', { ...request, title: 'Another title' })).status, 409);
    assert.equal((await add('one', { ...request, requestId: crypto.randomUUID() })).status, 409);
    assert.equal((await add('one', { ...request, expectedTargetId: f.page.id, requestId: crypto.randomUUID() })).status, 409);
    assert.equal((await add('one', { ...request, title: '   ', requestId: crypto.randomUUID() })).status, 400);
    assert.equal((await readTarget()).revision, createdTarget.revision);

    const unlinked = await f.mutate({ type: 'row.update', id: 'source', cells: { one: ['prior'] } });
    const retry = await add('one');
    assert.equal(retry.status, 200);
    const replay = await retry.json() as typeof result;
    assert.equal(replay.rowId, result.rowId);
    assert.equal(replay.data.revision, unlinked.revision);
    assert.deepEqual(replay.data.rows[0]?.cells.one, ['prior']);
    assert.equal((await readTarget()).rows.length, 2);

    const append = await add('many', { ...request, title: 'Additional page', requestId: crypto.randomUUID() });
    assert.equal(append.status, 200, await append.clone().text());
    const added = await append.json() as typeof result;
    assert.deepEqual(added.data.rows[0]?.cells.many, ['prior', added.rowId]);
    assert.equal((await readTarget()).rows.length, 3);
    const opened = await f.req('owner', targetPath + '/row/' + result.rowId + '/page');
    assert.equal(opened.status, 200, await opened.clone().text());
    const { pageId } = await opened.json() as { pageId: string };
    assert.equal((await readTarget()).rows.find(({ id }) => id === result.rowId)?.pageId, pageId);

    const self = await f.mutate({ type: 'property.add', property: { id: 'self', name: 'Self', type: 'relation',
      relation: { databaseId: f.page.id, limit: 1 } } });
    const local = await add('self', { ...request, title: 'Same database', requestId: crypto.randomUUID(),
      expectedTargetId: f.page.id, expectedSelection: [] });
    assert.equal(local.status, 200, await local.clone().text());
    const both = await local.json() as typeof result;
    assert.equal(both.data.revision, self.revision + 1);
    assert.deepEqual(both.data.rows[0]?.cells.self, [both.rowId]);
    assert.equal(both.data.rows[1]?.cells.title, 'Same database');
  } finally {
    await f.close();
  }
});

test('relation picker creation and sequenced buttons commit both sides of reciprocal links', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Reciprocal targets');
    const targetPath = `/api/database/${target.id}`;
    const stamp = new Date().toISOString();
    const targetAdded = await f.req('owner', `${targetPath}/mutate`, 'POST', {
      type: 'row.add', row: { id: 'prior', cells: { title: 'Prior' }, createdAt: stamp, updatedAt: stamp },
    });
    assert.equal(targetAdded.status, 200, await targetAdded.clone().text());
    await f.addRow('reciprocal-trigger');
    await f.mutate({ type: 'property.add', property: { id: 'paired', type: 'relation', name: 'Paired',
      relation: { databaseId: target.id, limit: 1 } } });
    const paired = await f.mutate({ type: 'property.relationInverse', id: 'paired', databaseId: target.id, inverseName: 'From source' });
    const inverse = paired.schema.properties.find(({ id }) => id === 'paired')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.mutate({ type: 'row.update', id: 'reciprocal-trigger', cells: { paired: ['prior'] } });
    const targetData = async () => await (await f.req('owner', targetPath)).json() as DbData;
    const readBack = async (id: string) => (await targetData()).rows.find((row) => row.id === id)?.cells[inverse] ?? [];
    assert.deepEqual(await readBack('prior'), ['reciprocal-trigger']);

    const createPath = `${f.endpoint}/row/reciprocal-trigger/relation/paired/create`;
    const request = { title: 'Created together', requestId: crypto.randomUUID(), expectedTargetId: target.id, expectedSelection: ['prior'] };
    const response = await f.req('owner', createPath, 'POST', request, { 'X-Workspace-Id': f.workspace.id });
    assert.equal(response.status, 200, await response.clone().text());
    const { rowId, data } = await response.json() as { rowId: string; data: DbData };
    assert.deepEqual(data.rows[0]?.cells.paired, [rowId]);
    assert.deepEqual(await readBack('prior'), []);
    assert.deepEqual(await readBack(rowId), ['reciprocal-trigger']);

    const settings: DbButtonSettings = {
      edits: [{ propertyId: 'paired', propertyType: 'relation', value: ['prior'] }],
      editPages: [{ databaseId: target.id, selection: {
        kind: 'filtered', mode: 'and', propertyTypes: { [inverse]: 'relation' },
        filters: [{ id: 'inverse-filter', propertyId: inverse, operator: 'contains', value: 'reciprocal-trigger' }],
      }, edits: [{ propertyId: 'title', propertyType: 'title', value: 'Matched re-linked prior' }] }],
      order: ['editRow', 'editPages:0', 'confirm'],
      confirm: { message: 'Continue?', accept: 'Continue', cancel: 'Cancel' },
    };
    await f.mutate({ type: 'property.add', property: { id: 'paired-action', name: 'Replace link', type: 'button', button: settings } });
    const action = { type: 'row.runButton', id: 'reciprocal-trigger', propertyId: 'paired-action',
      requestId: crypto.randomUUID(), phase: 'beforeConfirmation', expected: settings } as const;
    const run = await f.mutate(action);
    assert.deepEqual(run.rows[0]?.cells.paired, ['prior']);
    assert.deepEqual(await readBack('prior'), ['reciprocal-trigger']);
    assert.deepEqual(await readBack(rowId), []);
    assert.deepEqual((await targetData()).rows.map(({ id, cells }) => [id, cells.title]),
      [['prior', 'Matched re-linked prior'], [rowId, 'Created together']]);
    const revision = (await targetData()).revision;
    await f.mutate(action);
    assert.equal((await targetData()).revision, revision);

    const other = await f.create('One-way import source');
    const otherPath = `/api/database/${other.id}`;
    const seed = async (mutation: DbMutation) => {
      const result = await f.req('owner', `${otherPath}/mutate`, 'POST', mutation);
      assert.equal(result.status, 200, await result.clone().text());
    };
    await seed({ type: 'property.add', property: { id: 'paired', type: 'relation', name: 'Paired', relation: { databaseId: target.id } } });
    await seed({ type: 'row.add', row: { id: 'forward-only', cells: { title: 'Forward only', paired: ['prior'] }, createdAt: stamp, updatedAt: stamp } });
    await seed({ type: 'row.add', row: { id: 'no-relation', cells: { title: 'No relation' }, createdAt: stamp, updatedAt: stamp } });
    const transfer = (rowId: string) => f.req('owner', `${otherPath}/rows/move`, 'POST', {
      rowIds: [rowId], destination: { kind: 'database', databaseId: f.page.id },
    }, { 'X-Workspace-Id': f.workspace.id });
    const guarded = await transfer('forward-only');
    assert.equal(guarded.status, 409, await guarded.clone().text());
    assert.equal((await guarded.json() as { code: string }).code, 'reciprocalRelation');
    assert.equal((await f.get()).rows.some(({ id }) => id === 'forward-only'), false);
    assert.deepEqual(await readBack('prior'), ['reciprocal-trigger']);
    const permitted = await transfer('no-relation');
    assert.equal(permitted.status, 200, await permitted.clone().text());
  } finally {
    await f.close();
  }
});

test('cross-database row move transfers matching reciprocal values and replays exact peer links', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Row destination');
    const first = await f.create('First external peer');
    const second = await f.create('Second external peer');
    const endpoint = (page: Page) => `/api/database/${page.id}`;
    const read = async (page: Page) => await (await f.req('owner', endpoint(page))).json() as DbData;
    const save = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', endpoint(page) + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const stamp = new Date().toISOString();
    const add = (page: Page, id: string, cells: Record<string, DbValue> = {}) => save(page, { type: 'row.add', row: {
      id, cells: { title: id, ...cells }, createdAt: stamp, updatedAt: stamp,
    } });
    const pair = async (page: Page, peer: Page, id: string, inverseName: string, name: string) => {
      const data = await save(page, { type: 'property.add', inverseName, property: {
        id, name, type: 'relation', relation: { databaseId: peer.id },
      } });
      const inverse = data.schema.properties.find((field) => field.id === id)?.relation?.inversePropertyId;
      assert.ok(inverse);
      return inverse;
    };
    const firstBefore = await pair(f.page, first, 'first', 'Project rows', 'First link');
    const firstAfter = await pair(destination, first, 'mapped-first', 'Destination rows', 'First link');
    const secondBefore = await pair(f.page, second, 'second', 'Project rows', 'Second link');
    const secondAfter = await pair(destination, second, 'second', 'Destination rows', 'Second link');
    await add(first, 'peer-one');
    const peerPage = await f.req('owner', `${endpoint(first)}/row/peer-one/page`);
    assert.equal(peerPage.status, 200, await peerPage.clone().text());
    await add(second, 'peer-two');
    await add(destination, 'moving');
    await add(destination, 'retained');
    await add(f.page, 'moving', { first: ['peer-one'], second: ['peer-two'] });
    const rendered = await f.req('owner', f.endpoint + '/row/moving/page');
    assert.equal(rendered.status, 200, await rendered.clone().text());
    const { pageId } = await rendered.json() as { pageId: string };
    const content = templateBody('A moved page keeps its original document body');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body, headers);
    const args = { rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id } };
    const cap = (limit?: 1) => save(first, { type: 'property.update', id: firstAfter, patch: {
      relation: { databaseId: destination.id, limit },
    } });
    await cap(1);
    const editUnrelatedLink = (selected: string[]) => save(destination, { type: 'row.update', id: 'retained', cells: { 'mapped-first': selected } });
    await editUnrelatedLink(['peer-one']);
    const blocked = await move(args);
    assert.equal(blocked.status, 409, await blocked.clone().text());
    assert.equal((await blocked.json() as { code: string }).code, 'reciprocalRelation');
    assert.deepEqual((await read(first)).rows[0]?.cells[firstBefore], ['moving']);
    assert.deepEqual((await read(first)).rows[0]?.cells[firstAfter], ['retained']);
    assert.equal((await read(destination)).rows.some((row) => row.pageId === pageId), false);
    await editUnrelatedLink([]);
    await cap();
    const moved = await move(args);
    assert.equal(moved.status, 200, await moved.clone().text());
    const result = await moved.json() as { movedIds: string[]; rows: { sourceRowId: string; rowId: string; pageId: string }[]; undoId?: string };
    assert.ok(result.undoId);
    assert.deepEqual(result.movedIds, [pageId]);
    const movedId = result.rows[0]?.rowId;
    assert.ok(movedId && movedId !== 'moving');
    assert.equal((await f.get()).rows.find((row) => row.id === 'moving'), undefined);
    assert.deepEqual((await read(destination)).rows.find((row) => row.id === movedId)?.cells,
      { title: 'moving', 'mapped-first': ['peer-one'], second: ['peer-two'] });
    const peerValues = async () => {
      const [one, two] = await Promise.all([read(first), read(second)]);
      return [one.rows[0]?.cells[firstBefore], one.rows[0]?.cells[firstAfter],
        two.rows[0]?.cells[secondBefore], two.rows[0]?.cells[secondAfter]];
    };
    assert.deepEqual(await peerValues(), [[], [movedId], [], [movedId]]);
    await editUnrelatedLink(['peer-one']);
    const rejectedUndo = await move({ undoId: result.undoId }, '/undo');
    assert.equal(rejectedUndo.status, 409, await rejectedUndo.clone().text());
    assert.deepEqual(await peerValues(), [[], [movedId, 'retained'], [], [movedId]]);
    assert.equal((await read(destination)).rows.some((row) => row.pageId === pageId), true);
    await editUnrelatedLink([]);
    await save(first, { type: 'row.update', id: 'peer-one', cells: { title: 'Independent peer title edit' } });
    const undone = await move({ undoId: result.undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId?: string };
    assert.ok(redoId);
    assert.deepEqual(await peerValues(), [['moving'], [], ['moving'], undefined]);
    assert.equal((await f.get()).rows[0]?.pageId, pageId);
    assert.equal((await read(first)).rows[0]?.cells.title, 'Independent peer title edit');
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual(await peerValues(), [[], [movedId], [], [movedId]]);
    assert.equal((await read(destination)).rows.find((row) => row.id === movedId)?.pageId, pageId);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, content);
  } finally {
    await f.close();
  }
});

test('cross-database reciprocal row move rolls back if an external peer changes before commit', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const destination = await f.create('Move destination');
    const peer = await f.create('Move peer');
    const save = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${page.id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    for (const source of [f.page, destination]) await save(source, { type: 'property.add', inverseName: `From ${source.title}`,
      property: { id: 'paired', name: 'Paired', type: 'relation', relation: { databaseId: peer.id } },
    });
    const stamp = new Date().toISOString();
    await save(peer, { type: 'row.add', row: { id: 'peer', cells: { title: 'Peer' }, createdAt: stamp, updatedAt: stamp } });
    await f.addRow('moving');
    await f.mutate({ type: 'row.update', id: 'moving', cells: { paired: ['peer'] } });
    const before = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content;
    const original = before(f.page.id), target = before(destination.id);
    const pageCount = () => f.db.sqlite.prepare('SELECT count(*) AS total FROM pages_meta WHERE parent_id IN (?,?)').get(f.page.id, destination.id)?.total;
    const count = pageCount();
    const transfer = (id: string) => f.req('owner', f.endpoint + '/rows/move', 'POST', {
      rowIds: [id], destination: { kind: 'database', databaseId: destination.id },
    }, { 'X-Workspace-Id': f.workspace.id });
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_row_move_reciprocal_changed'))) {
        raced = true;
        f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content,'$.rows[0].cells.title',?) WHERE page_id=?`)
          .run('A concurrent peer edit', peer.id);
      }
      return batch(statements);
    };
    const rejected = await transfer('moving');
    assert.equal(rejected.status, 409, await rejected.clone().text());
    assert.equal(raced, true);
    assert.equal(before(f.page.id), original);
    assert.equal(before(destination.id), target);
    assert.equal(pageCount(), count);
    f.db.batch = batch;
    assert.equal((await transfer('moving')).status, 200);
    const related = await (await f.req('owner', `/api/database/${peer.id}`)).json() as DbData;
    assert.equal(related.rows[0]?.cells.title, 'A concurrent peer edit');

    await f.mutate({ type: 'property.add', inverseName: 'Self mirror', property: {
      id: 'self-paired', name: 'Self paired', type: 'relation', relation: { databaseId: f.page.id },
    } });
    await save(destination, { type: 'property.add', inverseName: 'Destination mirror', property: {
      id: 'self-paired', name: 'Self paired', type: 'relation', relation: { databaseId: f.page.id },
    } });
    await f.addRow('not-moving');
    await f.addRow('self-moving');
    await f.mutate({ type: 'row.update', id: 'self-moving', cells: { 'self-paired': ['not-moving'] } });
    const localSnapshot = before(f.page.id);
    const unsupported = await transfer('self-moving');
    assert.equal(unsupported.status, 409, await unsupported.clone().text());
    assert.equal((await unsupported.json() as { code: string }).code, 'reciprocalRelation');
    assert.equal(before(f.page.id), localSnapshot);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('a table-edge row move and its history keep the exact named anchor', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Another table');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stamp = new Date().toISOString();
    const add = (id: string, createdAt = stamp) => save({ type: 'row.add', row: {
      id, cells: { title: id }, createdAt, updatedAt: createdAt,
    } });
    for (const id of ['leading', 'anchor', 'trailing']) await add(id);
    await f.addRow('moving');
    const nativeView = (await read()).views[0]!;
    const sorts = [{ propertyId: 'title', direction: 'asc' }] as const;
    await save({ type: 'view.add', view: { ...nativeView, id: 'sorted', sorts: [...sorts] } });
    await save({ type: 'view.add', view: { ...nativeView, id: 'filtered',
      filters: [{ id: 'title-set', propertyId: 'title', operator: 'is_not_empty' }] } });
    const placement = { viewId: 'sorted', rowId: 'anchor', position: 'before' };
    const args = { rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id }, placement };
    const transfer = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const filtered = await transfer({ ...args, placement: { ...placement, viewId: 'filtered' } });
    assert.equal(filtered.status, 404, await filtered.clone().text());
    const malformed = await transfer({ ...args, insertAtStart: true });
    assert.equal(malformed.status, 400, await malformed.clone().text());
    assert.deepEqual((await f.get()).rows.map(({ id }) => id), ['moving']);

    const moved = await transfer(args);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: Array<{ rowId: string; pageId: string }>; undoId: string };
    assert.ok(arrival && undoId);
    const ids = async () => (await read()).rows.map(({ id }) => id);
    const sorted = async () => (await read()).views.find(({ id }) => id === 'sorted')!;
    const afterMove = await read();
    const movedOrder = afterMove.views.find(({ id }) => id === 'sorted')?.rowOrder;
    assert.deepEqual(await ids(), ['leading', arrival.rowId, 'anchor', 'trailing']);
    assert.deepEqual(movedOrder, await ids());
    assert.deepEqual((await sorted()).sorts, sorts);
    assert.equal((await read()).views[0]?.rowOrder, undefined);
    await add('unrelated');
    const beforeStaleClear = await read();
    const staleClear = await f.req('owner', endpoint + '/mutate', 'POST', {
      type: 'view.row.order', id: 'sorted', rowOrder: movedOrder, expectedSorts: sorts, expectedRevision: afterMove.revision,
    });
    assert.equal(staleClear.status, 409, await staleClear.clone().text());
    assert.deepEqual(await read(), beforeStaleClear);
    const undone = await transfer({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.deepEqual(await ids(), ['leading', 'anchor', 'trailing', 'unrelated']);
    assert.equal((await sorted()).rowOrder, undefined);
    assert.deepEqual((await sorted()).sorts, sorts);
    assert.equal((await f.get()).rows[0]?.pageId, arrival.pageId);
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);

    const redone = await transfer({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    const { rows: [replayed], undoId: replayUndoId } = await redone.json() as {
      rows: Array<{ rowId: string; pageId: string }>; undoId: string;
    };
    assert.deepEqual(replayed, arrival);
    assert.deepEqual((await sorted()).rowOrder, ['leading', arrival.rowId, 'anchor', 'trailing', 'unrelated']);
    assert.deepEqual((await sorted()).sorts, sorts);
    const replayUndone = await transfer({ undoId: replayUndoId }, '/undo');
    assert.equal(replayUndone.status, 200, await replayUndone.clone().text());
    const { redoId: staleRedoId } = await replayUndone.json() as { redoId: string };

    await save({ type: 'row.delete', id: 'anchor' });
    await add('anchor', '2020-01-02T00:00:00.000Z');
    const stale = await transfer({ redoId: staleRedoId }, '/redo');
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.deepEqual(await ids(), ['leading', 'trailing', 'unrelated', 'anchor']);
    assert.equal((await f.get()).rows[0]?.pageId, arrival.pageId);
  } finally {
    await f.close();
  }
});

test('linked table-edge moves roll back when the linked view changes before its order is written', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const destination = await f.create('Linked destination');
    const endpoint = `/api/database/${destination.id}`;
    const data = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const body = (page: Page) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(page.id)?.content;
    const stamp = new Date().toISOString();
    for (const id of ['anchor', 'retained']) {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', { type: 'row.add', row: {
        id, cells: { title: id }, createdAt: stamp, updatedAt: stamp,
      } });
      assert.equal(response.status, 200, await response.clone().text());
    }
    const anchor = await f.req('owner', endpoint + '/row/anchor/page');
    assert.equal(anchor.status, 200, await anchor.clone().text());
    const viewId = crypto.randomUUID();
    const linkedPath = `/api/database/linked/${viewId}`;
    const attached = await f.req('owner', `${f.endpoint}/linked-sources`, 'POST', { id: viewId, sourceId: destination.id });
    assert.equal(attached.status, 200, await attached.clone().text());
    const sorts = [{ propertyId: 'title', direction: 'desc' }];
    const linkedSnapshot = await (await f.req('owner', linkedPath)).json() as { data: DbData; viewRevision: string };
    const configure = await f.req('owner', linkedPath, 'PATCH', {
      viewRevision: linkedSnapshot.viewRevision, view: { ...linkedSnapshot.data.views[0]!, sorts },
    });
    assert.equal(configure.status, 200, await configure.clone().text());
    await f.addRow('moving');
    const transfer = () => f.req('owner', f.endpoint + '/rows/move', 'POST', {
      rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id },
      placement: { viewId, linked: true, rowId: 'anchor', position: 'after' },
    }, { 'X-Workspace-Id': f.workspace.id });
    const original = [body(f.page), body(destination)];
    let changed = false;
    f.db.batch = async (statements) => {
      if (!changed && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('row_view_placement_changed'))) {
        changed = true;
        f.db.sqlite.prepare("UPDATE linked_database_views SET view_json=json_set(view_json,'$.name','Concurrent name') WHERE id=?")
          .run(viewId);
      }
      return batch(statements);
    };
    const raced = await transfer();
    assert.equal(raced.status, 409, await raced.clone().text());
    assert.equal(changed, true);
    assert.deepEqual([body(f.page), body(destination)], original);

    f.db.batch = batch;
    f.db.sqlite.exec(`CREATE TEMP TRIGGER prevent_test_link_order BEFORE UPDATE OF view_json ON linked_database_views
      WHEN NEW.view_json -> '$.rowOrder' IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`);
    const blockedWrite = await transfer();
    f.db.sqlite.exec('DROP TRIGGER prevent_test_link_order');
    assert.equal(blockedWrite.status, 409, await blockedWrite.clone().text());
    assert.deepEqual([body(f.page), body(destination)], original);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM pages_meta WHERE parent_id=?').get(f.page.id)?.count, 0);

    const moved = await transfer();
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: Array<{ rowId: string }>; undoId: string };
    assert.ok(arrival && undoId);
    const linked = async () => {
      const response = await f.req('owner', linkedPath);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { data: DbData }).data.views[0]!;
    };
    assert.equal((await linked()).name, 'Concurrent name');
    assert.deepEqual((await linked()).rowOrder, ['anchor', arrival.rowId, 'retained']);
    assert.deepEqual((await linked()).sorts, sorts);
    assert.deepEqual((await data()).rows.map(({ id }) => id), ['anchor', 'retained', arrival.rowId]);
    assert.equal((await data()).views[0]?.rowOrder, undefined);
    const undone = await f.req('owner', f.endpoint + '/rows/move/undo', 'POST', { undoId },
      { 'X-Workspace-Id': f.workspace.id });
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.equal((await linked()).rowOrder, undefined);
    assert.equal((await linked()).name, 'Concurrent name');
    assert.deepEqual((await linked()).sorts, sorts);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('an empty sorted table drop is atomic against its first concurrent row', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Empty native table');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const transfer = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body, headers);
    await f.addRow('empty-first');
    await f.addRow('empty-second');
    const view = (await read()).views[0]!;
    const sorts = [{ propertyId: 'title', direction: 'asc' as const }];
    await save({ type: 'view.update', id: view.id, patch: { sorts } });
    const args = {
      rowIds: ['empty-first', 'empty-second'], destination: { kind: 'database', databaseId: target.id },
      placement: { viewId: view.id, position: 'last' },
    };
    const stamp = new Date().toISOString();
    const concurrent = { id: 'concurrent', cells: { title: 'Concurrent first item' }, createdAt: stamp, updatedAt: stamp };
    let intercepted = false;
    f.db.batch = async (statements) => {
      if (!intercepted && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('UPDATE page_content SET content'))) {
        intercepted = true;
        f.db.sqlite.prepare("UPDATE page_content SET content=json_set(content,'$.rows',json(?)) WHERE page_id=?")
          .run(JSON.stringify([concurrent]), target.id);
      }
      return batch(statements);
    };
    const raced = await transfer(args);
    assert.equal(raced.status, 409, await raced.clone().text());
    assert.equal(intercepted, true);
    assert.deepEqual((await f.get()).rows.map(({ id, pageId }) => [id, pageId]), [
      ['empty-first', undefined], ['empty-second', undefined],
    ]);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['concurrent']);
    f.db.batch = batch;
    const stale = await transfer(args);
    assert.equal(stale.status, 404, await stale.clone().text());
    await save({ type: 'row.delete', id: 'concurrent' });
    const response = await transfer(args);
    assert.equal(response.status, 200, await response.clone().text());
    const moved = await response.json() as { rows: Array<{ rowId: string; pageId: string }>; undoId: string };
    assert.ok(moved.undoId);
    const ids = moved.rows.map(({ rowId }) => rowId);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ids);
    assert.deepEqual((await read()).views[0]?.rowOrder, ids);
    assert.deepEqual((await read()).views[0]?.sorts, sorts);
    const retried = await transfer(args);
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.deepEqual(await retried.json(), moved);
    await save({ type: 'row.add', row: { ...concurrent, id: 'independent' } });
    const undone = await transfer({ undoId: moved.undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['independent']);
    assert.deepEqual((await read()).views[0]?.sorts, sorts);
    const { redoId } = await undone.json() as { redoId: string };
    const staleRedo = await transfer({ redoId }, '/redo');
    assert.equal(staleRedo.status, 409, await staleRedo.clone().text());
    assert.deepEqual((await f.get()).rows.map(({ pageId }) => pageId), moved.rows.map(({ pageId }) => pageId));
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('the first row in an empty linked table has independent order across Undo and Redo', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Empty linked source');
    const host = await f.create('Linked view container');
    const endpoint = `/api/database/${target.id}`;
    const viewId = crypto.randomUUID();
    const attached = await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id: viewId, sourceId: target.id });
    assert.equal(attached.status, 200, await attached.clone().text());
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const linked = async () => {
      const response = await f.req('owner', `/api/database/linked/${viewId}`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { data: DbData }).data.views[0]!;
    };
    await f.addRow('linked-empty');
    const materialize = await f.req('owner', f.endpoint + '/row/linked-empty/page');
    assert.equal(materialize.status, 200, await materialize.clone().text());
    const { pageId } = await materialize.json() as { pageId: string };
    const content = templateBody('The existing document moved into the empty linked table');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const transfer = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body, headers);
    const args = {
      rowIds: ['linked-empty'], destination: { kind: 'database', databaseId: target.id },
      placement: { viewId, linked: true, position: 'last' },
    };
    assert.equal((await linked()).rowOrder, undefined);
    const moved = await transfer(args);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: Array<{ rowId: string; pageId: string }>; undoId: string };
    assert.ok(arrival && undoId);
    assert.equal(arrival.pageId, pageId);
    assert.deepEqual((await linked()).rowOrder, [arrival.rowId]);
    assert.equal((await read()).views[0]?.rowOrder, undefined);

    const undone = await transfer({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.equal((await linked()).rowOrder, undefined);
    assert.deepEqual((await read()).rows, []);
    assert.equal((await f.get()).rows[0]?.pageId, pageId);
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);
    const redone = await transfer({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual((await read()).rows.map(({ id, pageId }) => [id, pageId]), [[arrival.rowId, pageId]]);
    assert.deepEqual((await linked()).rowOrder, [arrival.rowId]);
    assert.equal((await read()).views[0]?.rowOrder, undefined);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, content);
  } finally {
    await f.close();
  }
});

test('a title-filtered table transfer updates both title records and replays the exact change', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Native title-filtered table');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'anchor', cells: { title: 'AnchorTag' }, createdAt: stamp, updatedAt: stamp } });
    const viewId = (await read()).views[0]!.id;
    const applyFilter = (value: string, operator: DbFilter['operator'] = 'contains') => save({
      type: 'view.update', id: viewId, patch: { filters: [{ id: 'drop-title', propertyId: 'title', operator, value }] },
    });
    await f.addRow('existing-page', 'Draft');
    await f.addRow('lazy-page', 'Pending');
    await f.addRow('complete', 'Already Tag');
    const page = await f.req('owner', f.endpoint + '/row/existing-page/page');
    assert.equal(page.status, 200, await page.clone().text());
    const { pageId } = await page.json() as { pageId: string };
    const originalContent = templateBody('The body stays on this page');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: originalContent })).status, 200);
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const args = {
      rowIds: ['existing-page', 'lazy-page', 'complete'],
      destination: { kind: 'database', databaseId: target.id },
      placement: { viewId, rowId: 'anchor', position: 'after', titleContains: 'Tag' },
    };
    await applyFilter('AnchorTag', 'equals');
    assert.equal((await move(args)).status, 404);
    await applyFilter('Anchor');
    assert.equal((await move(args)).status, 404);
    assert.deepEqual((await f.get()).rows.map((row) => row.cells.title), ['Draft', 'Pending', 'Already Tag']);
    await applyFilter('Tag');
    const transferred = await move(args);
    assert.equal(transferred.status, 200, await transferred.clone().text());
    const { rows, undoId } = await transferred.json() as {
      rows: Array<{ sourceRowId: string; rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(undoId);
    assert.equal(rows[0]?.pageId, pageId);
    const metadata = () => rows.map(({ pageId }) =>
      f.db.sqlite.prepare('SELECT title,parent_id FROM pages_meta WHERE id=?').get(pageId));
    assert.deepEqual(metadata().map((row) => row?.title), ['DraftTag', 'PendingTag', 'Already Tag']);
    assert.deepEqual((await read()).rows.map((row) => row.cells.title), ['AnchorTag', 'DraftTag', 'PendingTag', 'Already Tag']);
    const rename = (title: string) => save({ type: 'row.update', id: rows[0]!.rowId, cells: { title } });
    await rename('Manually revised Tag');
    assert.equal((await move({ undoId }, '/undo')).status, 409);
    assert.equal(metadata()[0]?.title, 'Manually revised Tag');
    assert.deepEqual((await f.get()).rows, []);
    await rename('DraftTag');
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);
    assert.deepEqual(metadata().map((row) => [row?.title, row?.parent_id]), [
      ['Draft', f.page.id], ['Pending', f.page.id], ['Already Tag', f.page.id],
    ]);
    assert.deepEqual((await f.get()).rows.map((row) => row.cells.title), ['Draft', 'Pending', 'Already Tag']);
    await applyFilter('Anchor');
    assert.equal((await move({ redoId }, '/redo')).status, 409);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['anchor']);
    await applyFilter('Tag');
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual(metadata().map((row) => row?.title), ['DraftTag', 'PendingTag', 'Already Tag']);
    assert.deepEqual((await read()).views[0]?.rowOrder, ['anchor', ...rows.map(({ rowId }) => rowId)]);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, originalContent);
  } finally {
    await f.close();
  }
});

test('an exact Status filter on a table adopts its option and guards move history', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Status-filtered table');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const phases = (prefix: string): DbMutation => ({ type: 'property.add', property: {
      id: `${prefix}-phase`, type: 'status', name: 'Phase', options: [
        { id: `${prefix}-done`, name: 'Done', color: 'green', statusCategory: 'complete' },
        { id: `${prefix}-reviewed`, name: 'Reviewed', color: 'green', statusCategory: 'complete' },
        { id: `${prefix}-queued`, name: 'Queued', color: 'gray', statusCategory: 'todo' },
      ],
    } });
    await f.mutate(phases('source'));
    await save(phases('target'));
    const note: DbMutation = { type: 'property.add', property: { id: 'note', type: 'text', name: 'Note' } };
    await f.mutate(note);
    await save(note);
    const rowsToMove = ['matching', 'same-category', 'other-category'];
    const originalStatuses = ['source-done', 'source-reviewed', 'source-queued'];
    for (const [index, id] of rowsToMove.entries()) {
      await f.addRow(id, id, { 'source-phase': originalStatuses[index]!, note: `Note for ${id}` });
    }
    const page = await f.req('owner', f.endpoint + '/row/same-category/page');
    assert.equal(page.status, 200, await page.clone().text());
    const { pageId } = await page.json() as { pageId: string };
    const content = templateBody('The Status transfer keeps this original body');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    const stamp = new Date().toISOString();
    for (const [id, phase] of [['hidden-peer', 'target-reviewed'], ['anchor', 'target-done']] as const) {
      await save({ type: 'row.add', row: { id, cells: { title: id, 'target-phase': phase }, createdAt: stamp, updatedAt: stamp } });
    }
    const viewId = (await read()).views[0]!.id;
    const schemaFilter = (value: string, operator: 'equals' | 'not_equals' = 'equals'): DbFilter => ({
      id: 'drop-status', propertyId: 'target-phase', operator, statusTargets: [{ type: 'option', value }],
    });
    const applyFilter = (filter: DbFilter) => save({ type: 'view.update', id: viewId, patch: { filters: [filter] } });
    const done = schemaFilter('target-done');
    const reviewed = schemaFilter('target-reviewed');
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const placement = { viewId, rowId: 'anchor', position: 'after', statusFilter: {
      propertyId: done.propertyId, targets: done.statusTargets!,
    } };
    const request = { rowIds: rowsToMove, destination: { kind: 'database', databaseId: destination.id }, placement };
    const hiddenEdge = { ...request, placement: { ...placement, rowId: 'hidden-peer' } };
    await applyFilter(schemaFilter('target-done', 'not_equals'));
    assert.equal((await move(hiddenEdge)).status, 404);
    await applyFilter(reviewed);
    assert.equal((await move(hiddenEdge)).status, 404);
    await applyFilter(done);
    assert.equal((await move(hiddenEdge)).status, 404);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells['source-phase']), originalStatuses);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['hidden-peer', 'anchor']);

    const response = await move(request);
    assert.equal(response.status, 200, await response.clone().text());
    const { rows, undoId } = await response.json() as {
      rows: Array<{ sourceRowId: string; rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(undoId);
    assert.deepEqual(rows.map(({ sourceRowId }) => sourceRowId), rowsToMove);
    assert.equal(rows[1]?.pageId, pageId);
    const assertDestination = async () => {
      const data = await read();
      const view = data.views[0]!;
      assert.deepEqual(view.filters, [done]);
      assert.deepEqual(visibleRows(data, view).map(({ id }) => id), ['anchor', ...rows.map(({ rowId }) => rowId)]);
      assert.deepEqual(data.rows.map(({ cells }) => cells['target-phase']),
        ['target-reviewed', 'target-done', 'target-done', 'target-done', 'target-done']);
      assert.deepEqual(data.rows.slice(2).map(({ cells }) => cells.note), rowsToMove.map((id) => `Note for ${id}`));
      assert.equal(f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(pageId)?.parent_id, destination.id);
      assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, content);
    };
    await assertDestination();
    const updatePhase = (value: string) => save({ type: 'row.update', id: rows[1]!.rowId, cells: { 'target-phase': value } });
    await updatePhase('target-reviewed');
    const independent = await read();
    assert.equal((await move({ undoId }, '/undo')).status, 409);
    assert.deepEqual(await read(), independent);
    assert.deepEqual((await f.get()).rows, []);
    await updatePhase('target-done');
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);
    const restored = (await f.get()).rows;
    assert.deepEqual(restored.map(({ cells }) => cells['source-phase']), originalStatuses);
    assert.deepEqual(restored.map(({ pageId }) => pageId), rows.map(({ pageId }) => pageId));
    await applyFilter(reviewed);
    assert.equal((await move({ redoId }, '/redo')).status, 409);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['hidden-peer', 'anchor']);
    assert.deepEqual((await f.get()).rows, restored);
    await applyFilter(done);
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual((await redone.json() as { rows: typeof rows }).rows, rows);
    await assertDestination();
  } finally {
    await f.close();
  }
});

test('Status category filter redo retains its adopted option only while it still matches', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Status category filter');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const queued = { id: 'queued', name: 'Queued', color: 'gray', statusCategory: 'todo' } as const;
    const done = { id: 'done', name: 'Done', color: 'green', statusCategory: 'complete' } as const;
    const approved = { id: 'approved', name: 'Approved', color: 'green', statusCategory: 'complete' } as const;
    const phase = { id: 'phase', name: 'Phase', type: 'status' } as const;
    await f.mutate({ type: 'property.add', property: { ...phase, options: [queued] } });
    await save({ type: 'property.add', property: { ...phase, options: [queued, done, approved] } });
    await f.addRow('moving', 'Moving', { phase: queued.id });
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'anchor', cells: { title: 'Anchor', phase: approved.id },
      createdAt: stamp, updatedAt: stamp } });
    const viewId = (await read()).views[0]!.id;
    const targetFilter = { propertyId: phase.id, targets: [{ type: 'category', value: 'complete' }] } as const;
    await save({ type: 'view.update', id: viewId, patch: { filters: [{ id: 'category', propertyId: phase.id,
      operator: 'equals', statusTargets: [...targetFilter.targets] }] } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const undo = async (undoId: string) => {
      const result = await move({ undoId }, '/undo');
      assert.equal(result.status, 200, await result.clone().text());
      return (await result.json() as { redoId: string }).redoId;
    };
    const moved = await move({
      rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id },
      placement: { viewId, rowId: 'anchor', position: 'after', statusFilter: targetFilter },
    });
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: { rowId: string; pageId: string }[]; undoId: string };
    assert.ok(arrival && undoId);
    const movedRow = async () => (await read()).rows.find(({ id }) => id === arrival.rowId);
    assert.equal((await movedRow())?.cells.phase, done.id);

    const redoId = await undo(undoId);
    await save({ type: 'property.update', id: phase.id, patch: { options: [queued, approved, done] } });
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.equal((await movedRow())?.pageId, arrival.pageId);
    assert.equal((await movedRow())?.cells.phase, done.id);

    const nextRedoId = await undo((await redone.json() as { undoId: string }).undoId);
    await save({ type: 'property.update', id: phase.id,
      patch: { options: [queued, approved, { ...done, statusCategory: 'inProgress' }] } });
    assert.equal((await move({ redoId: nextRedoId }, '/redo')).status, 409);
    assert.deepEqual((await read()).rows.map(({ id }) => id), ['anchor']);
    const restored = (await f.get()).rows[0];
    assert.equal(restored?.pageId, arrival.pageId);
    assert.equal(restored?.cells.phase, queued.id);
  } finally {
    await f.close();
  }
});

test('multiple exact Status options use saved selection order and reject changed descriptors', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Multiple Status options');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const queued = { id: 'queued', name: 'Queued', color: 'gray', statusCategory: 'todo' } as const;
    const done = { id: 'done', name: 'Done', color: 'green', statusCategory: 'complete' } as const;
    const reviewed = { id: 'reviewed', name: 'Reviewed', color: 'green', statusCategory: 'complete' } as const;
    const approved = { id: 'approved', name: 'Approved', color: 'green', statusCategory: 'complete' } as const;
    const phase = { id: 'phase', name: 'Phase', type: 'status', options: [queued, done, reviewed, approved] } as const;
    const property = { ...phase, options: [...phase.options] };
    await f.mutate({ type: 'property.add', property });
    await save({ type: 'property.add', property });
    const rowIds = ['needs-filter-option', 'matches-second-option'];
    await f.addRow(rowIds[0]!, 'Needs an option', { phase: queued.id });
    await f.addRow(rowIds[1]!, 'Already matches', { phase: done.id });
    const page = await f.req('owner', f.endpoint + '/row/' + rowIds[0] + '/page');
    assert.equal(page.status, 200, await page.clone().text());
    const { pageId } = await page.json() as { pageId: string };
    const content = templateBody('The original body stays on this filtered row');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);

    const stamp = new Date().toISOString();
    for (const option of [done, reviewed]) {
      const title = `anchor-${option.id}`;
      await save({ type: 'row.add', row: {
        id: title, cells: { title, phase: option.id }, createdAt: stamp, updatedAt: stamp,
      } });
    }
    const viewId = (await read()).views[0]!.id;
    const statusFilter = (...ids: string[]) => ({
      propertyId: phase.id, targets: ids.map((value) => ({ type: 'option' as const, value })),
    });
    const reviewedFirst = statusFilter(reviewed.id, done.id);
    const doneFirst = statusFilter(done.id, reviewed.id);
    const changedSecond = statusFilter(reviewed.id, approved.id);
    const applyFilter = (filter: typeof reviewedFirst) => save({ type: 'view.update', id: viewId, patch: {
      filters: [{ id: 'many-options', propertyId: filter.propertyId, operator: 'equals', statusTargets: filter.targets }],
    } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const request = (filter: typeof reviewedFirst, rowId = 'anchor-done') => ({
      rowIds, destination: { kind: 'database', databaseId: destination.id },
      placement: { viewId, rowId, position: 'after', statusFilter: filter },
    });
    const pageParents = () => f.db.sqlite.prepare(
      'SELECT id,parent_id FROM pages_meta WHERE parent_id IN (?,?) ORDER BY id',
    ).all(f.page.id, destination.id);
    const snapshots = async () => [(await f.get()).rows, await read(), pageParents()];
    const assertRejected = async (body: unknown, status: number, suffix = '') => {
      const before = await snapshots();
      const result = await move(body, suffix);
      assert.equal(result.status, status, await result.clone().text());
      assert.deepEqual(await snapshots(), before);
    };

    await applyFilter(reviewedFirst);
    await assertRejected(request(changedSecond, 'anchor-reviewed'), 404);
    await assertRejected(request(doneFirst, 'anchor-reviewed'), 404);
    await applyFilter(changedSecond);
    await assertRejected(request(reviewedFirst, 'anchor-reviewed'), 404);
    await applyFilter(reviewedFirst);

    const moved = await move(request(reviewedFirst));
    assert.equal(moved.status, 200, await moved.clone().text());
    const receipt = await moved.json() as {
      rows: Array<{ sourceRowId: string; rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(receipt.undoId);
    assert.equal(receipt.rows[0]?.pageId, pageId);
    const assertPlacement = async (filter: typeof reviewedFirst, expected: string[]) => {
      const data = await read();
      const placedIds = receipt.rows.map(({ rowId }) => rowId);
      assert.deepEqual(data.views[0]?.filters[0], {
        id: 'many-options', propertyId: phase.id, operator: 'equals', statusTargets: filter.targets,
      });
      assert.deepEqual(data.views[0]?.rowOrder, ['anchor-done', ...placedIds, 'anchor-reviewed']);
      assert.deepEqual(placedIds.map((id) => data.rows.find((row) => row.id === id)?.cells.phase), expected);
      assert.equal(f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(pageId)?.parent_id, destination.id);
      assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, content);
    };
    const undo = async (undoId: string) => {
      const response = await move({ undoId }, '/undo');
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.phase), [queued.id, done.id]);
      return (await response.json() as { redoId: string }).redoId;
    };
    await assertPlacement(reviewedFirst, [reviewed.id, done.id]);
    const redoId = await undo(receipt.undoId);
    await applyFilter(doneFirst);
    await assertRejected({ redoId }, 409, '/redo');
    await applyFilter(reviewedFirst);
    await save({ type: 'property.update', id: phase.id, patch: { options: [reviewed, done, queued, approved] } });
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    const replay = await redone.json() as typeof receipt;
    assert.deepEqual(replay.rows, receipt.rows);
    await assertPlacement(reviewedFirst, [reviewed.id, done.id]);
    await undo(replay.undoId);

    await applyFilter(doneFirst);
    const reorderedMove = await move(request(doneFirst));
    assert.equal(reorderedMove.status, 200, await reorderedMove.clone().text());
    assert.deepEqual((await reorderedMove.json() as typeof receipt).rows, receipt.rows);
    await assertPlacement(doneFirst, [done.id, done.id]);
  } finally {
    await f.close();
  }
});

test('an empty sorted Status-filtered view ignores archived matches and rechecks active matches on redo', async () => {
  const f = await fixture();
  try {
    const destination = await f.create('Empty Status filter');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const queued = { id: 'queued', name: 'Queued', color: 'gray', statusCategory: 'todo' } as const;
    const done = { id: 'done', name: 'Done', color: 'green', statusCategory: 'complete' } as const;
    const phase = { id: 'phase', name: 'Phase', type: 'status' } as const;
    await f.mutate({ type: 'property.add', property: { ...phase, options: [queued] } });
    await save({ type: 'property.add', property: { ...phase, options: [queued, done] } });
    await f.addRow('moving', 'Moving', { phase: queued.id });
    const stamp = new Date().toISOString();
    const add = (id: string, value: string) => save({
      type: 'row.add', row: { id, cells: { title: id, phase: value }, createdAt: stamp, updatedAt: stamp },
    });
    await add('hidden-first', queued.id);
    await add('archived-match', done.id);
    await add('hidden-last', queued.id);
    const viewId = (await read()).views[0]!.id;
    const initialOrder = ['hidden-last', 'archived-match', 'hidden-first'];
    await save({ type: 'view.row.order', id: viewId, rowOrder: initialOrder, expectedSorts: [] });
    const filter: DbFilter = { id: 'done-filter', propertyId: phase.id, operator: 'equals',
      statusTargets: [{ type: 'option', value: done.id }] };
    const sorts = [{ propertyId: 'title', direction: 'asc' as const }];
    await save({ type: 'view.update', id: viewId, patch: { filters: [filter], sorts } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const request = { rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id },
      placement: { viewId, position: 'last', statusFilter: { propertyId: phase.id, targets: filter.statusTargets! } } };
    const archive = async (id: string) => {
      const rowPage = await f.req('owner', endpoint + '/row/' + id + '/page');
      assert.equal(rowPage.status, 200, await rowPage.clone().text());
      const { pageId } = await rowPage.json() as { pageId: string };
      const archived = await f.req('owner', `/api/pages/${pageId}/archive`, 'PUT', { archived: true });
      assert.equal(archived.status, 200, await archived.clone().text());
    };
    assert.equal((await move(request)).status, 404);
    assert.equal((await f.get()).rows[0]?.cells.phase, queued.id);
    await archive('archived-match');
    assert.deepEqual((await read()).archivedRowIds, ['archived-match']);

    const moved = await move(request);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: { rowId: string; pageId: string }[]; undoId: string };
    assert.ok(arrival && undoId);
    assert.deepEqual((await read()).views[0]?.rowOrder, [...initialOrder, arrival.rowId]);
    await add('new-match', done.id);
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);
    const restored = (await f.get()).rows[0];
    assert.equal(restored?.cells.phase, queued.id);
    assert.equal(restored?.pageId, arrival.pageId);
    assert.equal((await read()).rows.find(({ id }) => id === 'new-match')?.cells.phase, done.id);

    await archive('new-match');
    const phaseOfHiddenPeer = (value: string) => save({ type: 'row.update', id: 'hidden-first', cells: { phase: value } });
    await phaseOfHiddenPeer(done.id);
    assert.equal((await move({ redoId }, '/redo')).status, 409);
    assert.deepEqual((await f.get()).rows[0], restored);
    await phaseOfHiddenPeer(queued.id);
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    const latest = await read();
    assert.deepEqual(latest.rows.map(({ id, cells }) => [id, cells.phase]), [
      ['hidden-first', queued.id], ['archived-match', done.id], ['hidden-last', queued.id],
      ['new-match', done.id], [arrival.rowId, done.id],
    ]);
    assert.deepEqual(latest.views[0]?.rowOrder, [...initialOrder, 'new-match', arrival.rowId]);
    assert.deepEqual(latest.views[0]?.sorts, sorts);
    assert.deepEqual(visibleRows({ ...latest, rows: databaseRowsByArchive(latest) }, latest.views[0]!)
      .map(({ id, pageId }) => [id, pageId]), [[arrival.rowId, arrival.pageId]]);
  } finally {
    await f.close();
  }
});

test('an empty Title-filtered view rechecks canonical peer titles on move and redo', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const destination = await f.create('Empty Title filter');
    const endpoint = `/api/database/${destination.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const raw = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content as string;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'peer', cells: { title: 'Hidden peer' }, createdAt: stamp, updatedAt: stamp } });
    const viewId = (await read()).views[0]!.id;
    await save({ type: 'view.update', id: viewId, patch: { filters: [
      { id: 'title-filter', propertyId: 'title', operator: 'contains', value: 'Needle' },
    ] } });
    await f.addRow('moving', 'Draft');
    const peer = await f.req('owner', endpoint + '/row/peer/page');
    assert.equal(peer.status, 200, await peer.clone().text());
    const { pageId: peerId } = await peer.json() as { pageId: string };
    const renamePeer = async (title: string) => {
      const response = await f.req('owner', `/api/pages/${peerId}`, 'PUT', { title });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const request = { rowIds: ['moving'], destination: { kind: 'database', databaseId: destination.id },
      placement: { viewId, position: 'last', titleContains: 'Needle' } };
    await renamePeer('Visible Needle');
    assert.equal((JSON.parse(raw(destination.id)) as DbData).rows[0]?.cells.title, 'Hidden peer');
    assert.equal((await read()).rows[0]?.cells.title, 'Visible Needle');
    assert.equal((await move(request)).status, 404);
    await renamePeer('Hidden peer');
    const originalRaw = [raw(f.page.id), raw(destination.id)];
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => {
        const { sql } = statement as unknown as { sql: string };
        return sql.includes('row_view_placement_changed') && sql.includes('json_array(id,created_at,title)');
      })) {
        raced = true;
        f.db.sqlite.prepare('UPDATE pages_meta SET title=? WHERE id=?').run('Concurrent Needle', peerId);
      }
      return batch(statements);
    };
    assert.equal((await move(request)).status, 409);
    f.db.batch = batch;
    assert.ok(raced);
    assert.deepEqual([raw(f.page.id), raw(destination.id)], originalRaw);
    assert.equal((await read()).rows[0]?.cells.title, 'Concurrent Needle');

    await renamePeer('Hidden peer');
    const moved = await move(request);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: { rowId: string; pageId: string }[]; undoId: string };
    assert.ok(arrival && undoId);
    assert.deepEqual((await read()).rows.map(({ cells }) => cells.title), ['Hidden peer', 'DraftNeedle']);
    await renamePeer('Independent Needle');
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId: string };
    assert.ok(redoId);
    const restored = (await f.get()).rows[0];
    assert.equal(restored?.pageId, arrival.pageId);
    assert.equal(restored?.cells.title, 'Draft');
    assert.equal((await move({ redoId }, '/redo')).status, 409);
    assert.equal((await read()).rows[0]?.cells.title, 'Independent Needle');
    await renamePeer('Hidden again');
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual((await read()).rows.map(({ pageId, cells }) => [pageId, cells.title]),
      [[peerId, 'Hidden again'], [arrival.pageId, 'DraftNeedle']]);
    assert.deepEqual((await read()).views[0]?.rowOrder, ['peer', arrival.rowId]);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('filtered row transfers roll back when an authoritative page title changes during the move', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Filtered move race');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const viewId = (await read()).views[0]!.id;
    const stamp = new Date().toISOString();
    for (const action of [
      { type: 'row.add', row: { id: 'anchor', cells: { title: 'Current scope' }, createdAt: stamp, updatedAt: stamp } },
      { type: 'view.update', id: viewId, patch: { filters: [{ id: 'title-real', propertyId: 'title', operator: 'contains', value: 'scope' }] } },
    ]) {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    }
    await f.addRow('concurrent-source-title', 'Current scope');
    const materialized = await f.req('owner', f.endpoint + '/row/concurrent-source-title/page');
    assert.equal(materialized.status, 200, await materialized.clone().text());
    const { pageId } = await materialized.json() as { pageId: string };
    const content = (id: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content;
    const original = [content(f.page.id), content(target.id)];
    const transfer = () => f.req('owner', f.endpoint + '/rows/move', 'POST', {
      rowIds: ['concurrent-source-title'], destination: { kind: 'database', databaseId: target.id },
      placement: { viewId, rowId: 'anchor', position: 'after', titleContains: 'scope' },
    }, { 'X-Workspace-Id': f.workspace.id });
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('row_move_title_changed'))) {
        raced = true;
        f.db.sqlite.prepare('UPDATE pages_meta SET title=? WHERE id=?').run('Renamed independently', pageId);
      }
      return batch(statements);
    };
    const rejected = await transfer();
    assert.equal(rejected.status, 409, await rejected.clone().text());
    assert.equal(raced, true);
    assert.deepEqual([content(f.page.id), content(target.id)], original);
    const pageMetadata = () => ({ ...f.db.sqlite.prepare('SELECT title,parent_id FROM pages_meta WHERE id=?').get(pageId) });
    assert.deepEqual(pageMetadata(), { title: 'Renamed independently', parent_id: f.page.id });
    f.db.batch = batch;
    const moved = await transfer();
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.deepEqual(pageMetadata(), { title: 'Renamed independentlyscope', parent_id: target.id });
    assert.equal((await read()).rows.at(-1)?.cells.title, 'Renamed independentlyscope');
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('Status-grouped table edges keep the mapped status and require a current group anchor', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Grouped transfer receiver');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const status = (id: string, prefix: string): DbMutation => ({
      type: 'property.add', property: { id, name: 'Workflow', type: 'status', options: [
        { id: `${prefix}-ready`, name: 'Ready', color: 'gray', statusCategory: 'todo' },
        { id: `${prefix}-active`, name: 'Active', color: 'blue', statusCategory: 'inProgress' },
        { id: `${prefix}-done`, name: 'Done', color: 'green', statusCategory: 'complete' },
      ] },
    });
    await f.mutate(status('source-status', 'source'));
    await save(status('target-status', 'target'));
    await f.addRow('moving-outside-group', 'Preserves Ready', { 'source-status': 'source-ready' });
    await f.addRow('moving-within-group', 'Inserted before Ready anchor', { 'source-status': 'source-ready' });
    const materialized = await f.req('owner', f.endpoint + '/row/moving-outside-group/page');
    assert.equal(materialized.status, 200, await materialized.clone().text());
    const { pageId } = await materialized.json() as { pageId: string };
    const stamp = new Date().toISOString();
    const add = (id: string, option: string) => save({ type: 'row.add', row: {
      id, cells: { title: id, 'target-status': option }, createdAt: stamp, updatedAt: stamp,
    } });
    await add('ready-first', 'target-ready');
    await add('progress-anchor', 'target-active');
    await add('ready-last', 'target-ready');
    const viewId = (await read()).views[0]!.id;
    await save({ type: 'view.update', id: viewId, patch: {
      groupBy: 'target-status', groupSettings: { propertyId: 'target-status', mode: 'exact' },
    } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const placement = { viewId, rowId: 'progress-anchor', position: 'after',
      group: { propertyId: 'target-status', key: chartValueKey('target-active') } };
    const args = { rowIds: ['moving-outside-group'], destination: { kind: 'database', databaseId: target.id }, placement };
    const wrongGroup = await move({ ...args, placement: {
      ...placement, group: { ...placement.group, key: chartValueKey('target-ready') },
    } });
    assert.equal(wrongGroup.status, 404, await wrongGroup.clone().text());
    const result = await move(args);
    assert.equal(result.status, 200, await result.clone().text());
    const { rows: [arrival], undoId } = await result.json() as {
      rows: Array<{ rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(arrival && undoId);
    assert.equal(arrival.pageId, pageId);
    const orderedReadyRows = async () => {
      const data = await read();
      return (data.views[0]?.rowOrder ?? []).filter((id) =>
        data.rows.some((row) => row.id === id && row.cells['target-status'] === 'target-ready'));
    };
    assert.deepEqual(await orderedReadyRows(), ['ready-first', arrival.rowId, 'ready-last']);
    assert.deepEqual((await read()).views[0]?.rowOrder, ['ready-first', 'progress-anchor', arrival.rowId, 'ready-last']);
    const sameBucket = await move({ ...args, rowIds: ['moving-within-group'], placement: {
      ...placement, rowId: 'ready-first', position: 'before',
      group: { ...placement.group, key: chartValueKey('target-ready') },
    } });
    assert.equal(sameBucket.status, 200, await sameBucket.clone().text());
    const { rows: [within] } = await sameBucket.json() as { rows: Array<{ rowId: string }> };
    assert.ok(within);
    assert.deepEqual(await orderedReadyRows(), [within.rowId, 'ready-first', arrival.rowId, 'ready-last']);
    const changeAnchor = (status: string) => save({
      type: 'row.update', id: 'progress-anchor', cells: { 'target-status': status },
    });
    await changeAnchor('target-ready');
    const rejected = await move({ undoId }, '/undo');
    assert.equal(rejected.status, 409, await rejected.clone().text());
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.pageId, pageId);
    await changeAnchor('target-active');
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.deepEqual((await f.get()).rows.map((row) => [row.pageId, row.cells['source-status']]), [[pageId, 'source-ready']]);
    const { redoId } = await undone.json() as { redoId: string };
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual(await orderedReadyRows(), [within.rowId, 'ready-first', arrival.rowId, 'ready-last']);
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.pageId, pageId);
  } finally {
    await f.close();
  }
});

test('Select-group drops assign the target option without discarding unrelated property warnings', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Select assignment receiver');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const select = (id: string, option: { id: string; name: string; color: 'orange' | 'green' }): DbMutation => ({
      type: 'property.add', property: { id, name: 'Choice', type: 'select', options: [option] },
    });
    // The duplicate display name should not hide the second property's loss.
    for (const propertyId of ['group-choice', 'independent-choice']) {
      await f.mutate(select(propertyId, { id: 'source-orange', name: 'Orange', color: 'orange' }));
      await save(select(propertyId, { id: 'target-green', name: 'Green', color: 'green' }));
    }
    await f.addRow('just-choice', 'Group option only', { 'group-choice': 'source-orange' });
    await f.addRow('two-choices', 'An independent choice as well', {
      'group-choice': 'source-orange', 'independent-choice': 'source-orange',
    });
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: {
      id: 'green-anchor', cells: { title: 'Green anchor', 'group-choice': 'target-green' }, createdAt: stamp, updatedAt: stamp,
    } });
    const viewId = (await read()).views[0]!.id;
    await save({ type: 'view.update', id: viewId, patch: { groupBy: 'group-choice' } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const args = {
      rowIds: ['just-choice'], destination: { kind: 'database', databaseId: target.id },
      placement: {
        viewId, rowId: 'green-anchor', position: 'after', group: { propertyId: 'group-choice', key: chartValueKey('target-green') },
      },
    };
    const moved = await move(args);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { rows: [arrival], undoId } = await moved.json() as { rows: Array<{ rowId: string; pageId: string }>; undoId: string };
    assert.ok(arrival && undoId);
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.cells['group-choice'], 'target-green');
    const other = await move({ ...args, rowIds: ['two-choices'] });
    assert.equal(other.status, 409, await other.clone().text());
    const loss = await other.json() as { code: string; properties: string[] };
    assert.equal(loss.code, 'propertyLoss');
    assert.deepEqual(loss.properties, ['Choice']);
    assert.deepEqual((await f.get()).rows.map(({ id }) => id), ['two-choices']);
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const restored = (await f.get()).rows.find(({ id }) => id === 'just-choice');
    assert.equal(restored?.cells['group-choice'], 'source-orange');
    assert.equal(restored?.pageId, arrival.pageId);
    const { redoId } = await undone.json() as { redoId: string };
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual((await read()).views[0]?.rowOrder, ['green-anchor', arrival.rowId]);
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.cells['group-choice'], 'target-green');
  } finally {
    await f.close();
  }
});

test('Status group headings and add rows assign the target status and honor group-relative order', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Grouped boundary destination');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await f.mutate({ type: 'property.add', property: { id: 'source-phase', name: 'Phase', type: 'status', options: [
      { id: 'source-queued', name: 'Source queued', color: 'gray', statusCategory: 'todo' },
    ] } });
    await save({ type: 'property.add', property: { id: 'target-phase', name: 'Phase', type: 'status', options: [
      { id: 'target-queued', name: 'Target queued', color: 'gray', statusCategory: 'todo' },
      { id: 'target-done', name: 'Done', color: 'green', statusCategory: 'complete' },
      { id: 'target-review', name: 'Review', color: 'blue', statusCategory: 'inProgress' },
    ] } });
    for (const id of ['first-in-empty', 'group-tail', 'group-heading']) {
      await f.addRow(id, id, { 'source-phase': 'source-queued' });
    }
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'existing-queued', cells: { title: 'Queued', 'target-phase': 'target-queued' },
      createdAt: stamp, updatedAt: stamp } });
    const viewId = (await read()).views[0]!.id;
    const configure = (hideEmpty: boolean, hidden?: string[]) => save({ type: 'view.update', id: viewId, patch: {
      groupBy: 'target-phase', groupSettings: { propertyId: 'target-phase', mode: 'exact', hideEmpty, hidden },
    } });
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const group = { propertyId: 'target-phase', key: chartValueKey('target-done') };
    const transfer = (row: string, position: 'first' | 'last') => move({
      rowIds: [row], destination: { kind: 'database', databaseId: target.id }, placement: { viewId, position, group },
    });
    await configure(true);
    assert.equal((await transfer('first-in-empty', 'first')).status, 404);
    await configure(false, [group.key]);
    assert.equal((await transfer('first-in-empty', 'first')).status, 404);
    await configure(false);
    const first = await transfer('first-in-empty', 'first');
    assert.equal(first.status, 200, await first.clone().text());
    const { rows: [arrival], undoId } = await first.json() as {
      rows: Array<{ rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(arrival && undoId);
    const order = async () => (await read()).views[0]?.rowOrder;
    assert.deepEqual(await order(), [arrival.rowId, 'existing-queued']);
    await configure(true);
    const last = await transfer('group-tail', 'last');
    assert.equal(last.status, 200, await last.clone().text());
    const head = await transfer('group-heading', 'first');
    assert.equal(head.status, 200, await head.clone().text());
    assert.deepEqual(await order(), ['group-heading', arrival.rowId, 'group-tail', 'existing-queued']);
    assert.deepEqual((await read()).rows.map((row) => [row.id, row.cells['target-phase']]), [
      ['group-heading', 'target-done'], [arrival.rowId, 'target-done'], ['group-tail', 'target-done'], ['existing-queued', 'target-queued'],
    ]);
    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    assert.deepEqual(await order(), ['group-heading', 'group-tail', 'existing-queued']);
    const restored = (await f.get()).rows[0];
    assert.equal(restored?.pageId, arrival.pageId);
    assert.equal(restored?.cells['source-phase'], 'source-queued');
    const { redoId } = await undone.json() as { redoId: string };
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual(await order(), [arrival.rowId, 'group-heading', 'group-tail', 'existing-queued']);
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.pageId, arrival.pageId);

    const sorts = [{ propertyId: 'title', direction: 'asc' as const }];
    await configure(false);
    await save({ type: 'view.update', id: viewId, patch: { sorts } });
    await f.addRow('sorted-empty-group', 'Sorted group arrival', { 'source-phase': 'source-queued' });
    await f.addRow('sorted-stale-group', 'Stale group arrival', { 'source-phase': 'source-queued' });
    const emptySortGroup = { propertyId: 'target-phase', key: chartValueKey('target-review') };
    const placeSorted = (rowId: string, position: 'first' | 'last') => move({
      rowIds: [rowId], destination: { kind: 'database', databaseId: target.id }, placement: { viewId, position, group: emptySortGroup },
    });
    assert.equal((await placeSorted('sorted-empty-group', 'first')).status, 404);
    const sortedArrival = await placeSorted('sorted-empty-group', 'last');
    assert.equal(sortedArrival.status, 200, await sortedArrival.clone().text());
    const sortedReceipt = await sortedArrival.json() as { undoId: string };
    assert.equal((await read()).rows.find(({ id }) => id === 'sorted-empty-group')?.cells['target-phase'], 'target-review');
    assert.deepEqual((await read()).views[0]?.sorts, sorts);
    assert.equal((await placeSorted('sorted-stale-group', 'last')).status, 404);
    const sortedUndo = await move({ undoId: sortedReceipt.undoId }, '/undo');
    assert.equal(sortedUndo.status, 200, await sortedUndo.clone().text());
    assert.equal((await f.get()).rows.find(({ id }) => id === 'sorted-empty-group')?.cells['source-phase'], 'source-queued');
    const { redoId: sortedRedoId } = await sortedUndo.json() as { redoId: string };
    const sortedRedo = await move({ redoId: sortedRedoId }, '/redo');
    assert.equal(sortedRedo.status, 200, await sortedRedo.clone().text());
    assert.equal((await read()).rows.find(({ id }) => id === 'sorted-empty-group')?.cells['target-phase'], 'target-review');
  } finally {
    await f.close();
  }
});

test('Status category drops preserve mapped member statuses and replay the adopted option', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Status category destination');
    const endpoint = `/api/database/${target.id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as DbData;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await f.mutate({ type: 'property.add', property: { id: 'source-phase', name: 'Phase', type: 'status', options: [
      { id: 'source-queued', name: 'Source queued', color: 'gray', statusCategory: 'todo' },
      { id: 'source-verified', name: 'Verified', color: 'green', statusCategory: 'complete' },
    ] } });
    const done = { id: 'target-done', name: 'Done', color: 'green', statusCategory: 'complete' } as const;
    const verified = { id: 'target-verified', name: 'Verified', color: 'green', statusCategory: 'complete' } as const;
    const approved = { id: 'target-approved', name: 'Approved', color: 'green', statusCategory: 'complete' } as const;
    const accepted = { id: 'target-accepted', name: 'Accepted', color: 'green', statusCategory: 'complete' } as const;
    const waiting = { id: 'target-waiting', name: 'Waiting', color: 'gray', statusCategory: 'todo' } as const;
    const review = { id: 'target-review', name: 'Under review', color: 'blue', statusCategory: 'inProgress' } as const;
    const working = { id: 'target-working', name: 'Working', color: 'blue', statusCategory: 'inProgress' } as const;
    await save({ type: 'property.add', property: {
      id: 'target-phase', name: 'Phase', type: 'status', statusDefaultOptionId: verified.id,
      options: [done, verified, approved, accepted, waiting, review, working],
    } });
    for (const rowId of ['heading-incoming', 'tail-incoming', 'edge-incoming', 'empty-incoming']) {
      await f.addRow(rowId, rowId, { 'source-phase': 'source-queued' });
    }
    for (const rowId of ['already-verified', 'verified-edge']) {
      await f.addRow(rowId, rowId, { 'source-phase': 'source-verified' });
    }
    const stamp = new Date().toISOString();
    const existing = [['approved-anchor', approved.id], ['waiting-anchor', waiting.id], ['verified-anchor', verified.id]] as const;
    for (const [id, status] of existing) {
      await save({ type: 'row.add', row: { id, cells: { title: id, 'target-phase': status },
        createdAt: stamp, updatedAt: stamp } });
    }
    const viewId = (await read()).views[0]!.id;
    const group = { propertyId: 'target-phase', key: 'statusCategory:complete' };
    const configure = (hidden?: string[]) => save({ type: 'view.update', id: viewId, patch: {
      groupBy: group.propertyId, groupSettings: { propertyId: group.propertyId, mode: 'statusCategory', hideEmpty: false, hidden },
    } });
    const setOrder = (rowOrder: string[]) => save({ type: 'view.row.order', id: viewId, rowOrder, expectedSorts: [] });
    await configure([group.key]);
    await setOrder(['verified-anchor', 'approved-anchor', 'waiting-anchor']);
    const move = (body: unknown, suffix = '') => f.req('owner', f.endpoint + '/rows/move' + suffix, 'POST', body,
      { 'X-Workspace-Id': f.workspace.id });
    const transfer = (rowId: string, position: 'first' | 'last' | 'after', anchor?: string, groupKey = group.key) => move({
      rowIds: [rowId], destination: { kind: 'database', databaseId: target.id },
      placement: { viewId, position, rowId: anchor, group: { ...group, key: groupKey } },
    });
    assert.equal((await transfer('heading-incoming', 'first')).status, 404);
    await configure();
    assert.equal((await transfer('edge-incoming', 'after', 'verified-anchor', 'statusCategory:todo')).status, 404);

    const heading = await transfer('heading-incoming', 'first');
    assert.equal(heading.status, 200, await heading.clone().text());
    const { rows: [arrival], undoId } = await heading.json() as {
      rows: Array<{ rowId: string; pageId: string }>; undoId: string;
    };
    assert.ok(arrival && undoId);
    const order = async () => (await read()).views[0]?.rowOrder;
    const status = async (rowId: string) => (await read()).rows.find(({ id }) => id === rowId)?.cells[group.propertyId];
    assert.deepEqual(await order(), [arrival.rowId, 'verified-anchor', 'approved-anchor', 'waiting-anchor']);
    assert.equal(await status(arrival.rowId), done.id);

    const tail = await transfer('tail-incoming', 'last');
    assert.equal(tail.status, 200, await tail.clone().text());
    assert.equal(await status('tail-incoming'), done.id);
    const edge = await transfer('edge-incoming', 'after', 'verified-anchor');
    assert.equal(edge.status, 200, await edge.clone().text());
    assert.equal(await status('edge-incoming'), done.id);
    const alreadyVerified = await transfer('already-verified', 'first');
    assert.equal(alreadyVerified.status, 200, await alreadyVerified.clone().text());
    assert.equal(await status('already-verified'), verified.id);
    const verifiedEdge = await transfer('verified-edge', 'after', 'approved-anchor');
    assert.equal(verifiedEdge.status, 200, await verifiedEdge.clone().text());
    assert.equal(await status('verified-edge'), verified.id);
    assert.deepEqual(await order(), ['already-verified', arrival.rowId, 'verified-anchor', 'edge-incoming', 'approved-anchor',
      'verified-edge', 'tail-incoming', 'waiting-anchor']);

    const undone = await move({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId: string };
    const restored = (await f.get()).rows.find(({ id }) => id === 'heading-incoming');
    assert.equal(restored?.pageId, arrival.pageId);
    assert.equal(restored?.cells['source-phase'], 'source-queued');
    await save({ type: 'property.update', id: group.propertyId,
      patch: { options: [accepted, verified, approved, done, waiting, review, working] } });
    const newOrder = ['approved-anchor', 'already-verified', 'verified-anchor', 'edge-incoming', 'verified-edge',
      'tail-incoming', 'waiting-anchor'];
    await setOrder(newOrder);
    const redone = await move({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual(await order(), [arrival.rowId, ...newOrder]);
    assert.equal(await status(arrival.rowId), done.id);
    assert.equal((await read()).rows.find(({ id }) => id === arrival.rowId)?.pageId, arrival.pageId);
    const empty = await transfer('empty-incoming', 'first', undefined, 'statusCategory:inProgress');
    assert.equal(empty.status, 200, await empty.clone().text());
    assert.equal(await status('empty-incoming'), review.id);
  } finally {
    await f.close();
  }
});

test('relation picker creation checks both ACLs and rolls back stale targets or revoked access', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Shared target');
    const content = (id: string) => String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content);
    const grant = async (id: string, permission: 'view' | 'edit') => {
      const response = await f.req('owner', '/api/pages/' + id + '/sharing/people', 'POST',
        { email: 'member@example.test', permission });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await f.addRow('source');
    await f.mutate({ type: 'property.add', property: { id: 'related', name: 'Related', type: 'relation',
      relation: { databaseId: target.id } } });
    await grant(f.page.id, 'edit');
    await grant(target.id, 'view');
    const beforeSource = content(f.page.id);
    const beforeTarget = content(target.id);
    const endpoint = f.endpoint + '/row/source/relation/related/create';
    const request: DbRelationCreateRequest = {
      title: 'No phantom page', requestId: crypto.randomUUID(), expectedTargetId: target.id, expectedSelection: [],
    };
    const add = (body = request) => f.req('member', endpoint, 'POST', body, { 'X-Workspace-Id': f.workspace.id });
    const { workspace: alternateWorkspace } = await (await f.req('owner', '/api/workspaces', 'POST',
      { name: 'Different active workspace' })).json() as { workspace: Workspace };
    assert.equal((await f.req('owner', endpoint, 'POST', request, { 'X-Workspace-Id': alternateWorkspace.id })).status, 403);
    assert.equal((await f.get('member')).relationCreatePermissions?.related, undefined);
    assert.equal((await add()).status, 403);
    assert.equal(content(f.page.id), beforeSource);
    assert.equal(content(target.id), beforeTarget);
    await grant(target.id, 'edit');
    assert.equal((await f.get('member')).relationCreatePermissions?.related, true);

    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('INSERT INTO database_relation_creates'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(target.id, 'member');
      }
      return batch(statements);
    };
    assert.equal((await add()).status, 403);
    assert.equal(raced, true);
    assert.equal(content(f.page.id), beforeSource);
    assert.equal(content(target.id), beforeTarget);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS n FROM database_relation_creates').get()?.n, 0);
    f.db.batch = batch;
    await grant(target.id, 'edit');

    raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('INSERT INTO database_relation_creates'))) {
        raced = true;
        f.db.sqlite.prepare('INSERT INTO page_archives(page_id,page_created_at,archived_at,actor_id) VALUES(?,?,?,?)')
          .run(target.id, target.createdAt, Date.now(), 'owner');
      }
      return batch(statements);
    };
    assert.equal((await add()).status, 403);
    assert.equal(raced, true);
    assert.equal(content(f.page.id), beforeSource);
    assert.equal(content(target.id), beforeTarget);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS n FROM database_relation_creates').get()?.n, 0);
    f.db.sqlite.prepare('DELETE FROM page_archives WHERE page_id=?').run(target.id);

    raced = false;
    let rolledBack = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('INSERT INTO database_relation_creates'))) {
        raced = true;
        f.db.sqlite.prepare("UPDATE page_content SET content=json_set(content,'$.revision',19) WHERE page_id=?").run(target.id);
        try {
          return await batch(statements);
        } catch (error) {
          rolledBack = true;
          assert.equal(content(f.page.id), beforeSource);
          throw error;
        }
      }
      return batch(statements);
    };
    const created = await add();
    assert.equal(created.status, 200, await created.clone().text());
    assert.equal(raced && rolledBack, true);
    const { rowId } = await created.json() as { rowId: string };
    assert.deepEqual(JSON.parse(content(target.id)).rows.map(({ id }: { id: string }) => id), [rowId]);
    assert.equal(JSON.parse(content(target.id)).revision, 20);
    const targetAfter = content(target.id);
    const unauthorizedReplay = await f.req('owner', endpoint, 'POST', request);
    assert.equal(unauthorizedReplay.status, 409);
    assert.equal(content(target.id), targetAfter);
    f.db.batch = batch;

    const row = await f.req('owner', f.endpoint + '/row/source/page');
    const { pageId } = await row.json() as { pageId: string };
    assert.equal((await f.req('owner', '/api/pages/' + pageId + '/archive', 'PUT', { archived: true })).status, 200);
    const onArchivedRow = await add({ ...request, requestId: crypto.randomUUID(), expectedSelection: [rowId] });
    assert.equal(onArchivedRow.status, 409);
    assert.equal(content(target.id), targetAfter);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('missing relation rows are hidden for authorized reads and preserved until their target is restored', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Related targets');
    const targetPath = '/api/database/' + target.id;
    const trashRowId = 'missing-target-row-unique';
    const stamps = { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    for (const [id, title] of [[trashRowId, 'Trashed related title'], ['still_live', 'Still linked'], ['appendable', 'Other live target']]) {
      const added = await f.req('owner', targetPath + '/mutate', 'POST', {
        type: 'row.add', row: { id, ...stamps, cells: { title } },
      });
      assert.equal(added.status, 200, await added.clone().text());
    }
    await f.mutate({ type: 'property.add', property: {
      id: 'related', name: 'Related', type: 'relation', relation: { databaseId: target.id },
    } });
    await f.addRow('source');
    await f.addRow('second');
    const before = await f.mutate({ type: 'row.update', id: 'source', cells: { related: [trashRowId, 'still_live'] } });
    const physical = await f.req('owner', targetPath + '/row/' + trashRowId + '/page');
    assert.equal(physical.status, 200, await physical.clone().text());
    const { pageId } = await physical.json() as { pageId: string };
    const moveToTrash = await f.req('owner', targetPath + '/mutate', 'POST', { type: 'row.delete', id: trashRowId });
    assert.equal(moveToTrash.status, 200, await moveToTrash.clone().text());

    const hidden = (data: DbData) => data.schema.properties.find(({ id }) => id === 'related')?.relation?.hiddenRowIds;
    const selection = (data: DbData) => data.rows.find(({ id }) => id === 'source')?.cells.related;
    const trashed = await f.get();
    assert.equal(trashed.revision, before.revision);
    assert.deepEqual(hidden(trashed), [trashRowId]);
    assert.deepEqual(selection(trashed), [trashRowId, 'still_live']);
    assert.ok(!trashed.relationOptions?.related.some(({ id, title }) => id === trashRowId || title === 'Trashed related title'));
    const raw = () => String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)?.content);
    assert.ok(!raw().includes('hiddenRowIds'));

    const host = await f.create('Linked host');
    const linkId = crypto.randomUUID();
    assert.equal((await f.req('owner', '/api/database/' + host.id + '/linked-sources', 'POST', {
      id: linkId, sourceId: f.page.id,
    })).status, 200);
    const linked = await f.req('owner', '/api/database/linked/' + linkId);
    assert.equal(linked.status, 200);
    assert.deepEqual(hidden((await linked.json() as { data: DbData }).data), [trashRowId]);

    const deniedTarget = await f.req('owner', '/api/pages/' + f.page.id + '/sharing/people', 'POST',
      { email: 'member@example.test', permission: 'view' });
    assert.equal(deniedTarget.status, 200);
    const unavailable = await f.get('member');
    assert.equal(unavailable.relationOptions?.related, undefined);
    assert.equal(hidden(unavailable), undefined);

    const appended = await f.mutate({ type: 'row.update', id: 'source', cells: { related: [trashRowId, 'still_live', 'appendable'] } });
    assert.deepEqual(selection(appended), [trashRowId, 'still_live', 'appendable']);
    const badWrites: DbMutation[] = [
      { type: 'row.update', id: 'second', cells: { related: [trashRowId] } },
      { type: 'row.update', id: 'source', cells: { related: [trashRowId, 'arbitrary_unavailable_id'] } },
    ];
    for (const action of badWrites) {
      const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', action);
      assert.equal(rejected.status, 400, await rejected.clone().text());
      assert.match(await rejected.text(), /Related row not found/);
    }
    assert.equal((await f.get()).revision, appended.revision);
    const create = await f.req('owner', f.endpoint + '/row/source/relation/related/create', 'POST', {
      title: 'Created beside the hidden target', requestId: crypto.randomUUID(),
      expectedTargetId: target.id, expectedSelection: [trashRowId, 'still_live', 'appendable'],
    });
    assert.equal(create.status, 200, await create.clone().text());
    const newTarget = await create.json() as { data: DbData; rowId: string };
    assert.deepEqual(hidden(newTarget.data), [trashRowId]);
    assert.deepEqual(selection(newTarget.data), [trashRowId, 'still_live', 'appendable', newTarget.rowId]);

    const shared = await f.req('owner', '/api/pages/' + target.id + '/sharing', 'PUT', { access: 'link', permission: 'view' });
    assert.equal(shared.status, 200, await shared.clone().text());
    const published = await f.req('owner', '/api/hosting/pages/' + f.page.id + '/publication', 'PUT', { title: 'Relation snapshot', content: '{}' });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const { content } = await (await f.req('', '/api/public/' + slug)).json() as { content: string };
    const publicData = JSON.parse(content) as DbData;
    assert.equal(hidden(publicData), undefined);
    assert.deepEqual(selection(publicData), ['still_live', 'appendable', newTarget.rowId]);
    assert.ok(!content.includes(trashRowId));

    const deleted = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(pageId);
    assert.ok(deleted?.trash_id);
    const restored = await f.req('owner', '/api/trash/' + String(deleted.trash_id) + '/restore', 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    const live = await f.get();
    assert.equal(hidden(live), undefined);
    assert.equal(live.revision, newTarget.data.revision);
    assert.deepEqual(selection(live), [trashRowId, 'still_live', 'appendable', newTarget.rowId]);
    assert.equal(live.relationOptions?.related.find(({ id }) => id === trashRowId)?.title, 'Trashed related title');

    // Missing-row visibility is computed from the target, never stored from another client's snapshot.
    const fake = { ...live, schema: { properties: live.schema.properties.map((property) => !property.relation
      ? property : { ...property, relation: { ...property.relation, hiddenRowIds: ['still_live'] } }) } };
    const put = await f.req('owner', f.endpoint, 'PUT', fake);
    assert.equal(put.status, 200, await put.clone().text());
    assert.equal(hidden(await f.get()), undefined);
    assert.ok(!raw().includes('hiddenRowIds'));
  } finally {
    await f.close();
  }
});

test('two-way relations backfill and synchronize both views of a link atomically', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Reciprocal target');
    const targetPath = `/api/database/${target.id}`;
    const saveTarget = async (action: DbMutation) => {
      const response = await f.req('owner', targetPath + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const getTarget = async () => await (await f.req('owner', targetPath)).json() as DbData;
    const value = (data: DbData, rowId: string, id: string) => data.rows.find(({ id: row }) => row === rowId)?.cells[id] ?? [];
    const sourceRelation = (data: DbData) => data.schema.properties.find(({ id }) => id === 'outgoing')?.relation;
    const relation: DbMutation = { type: 'property.add', property: {
      id: 'outgoing', name: 'Related cards', type: 'relation', relation: { databaseId: target.id },
    } };
    const stamp = new Date().toISOString();
    await saveTarget({ type: 'row.add', row: { id: 'target', cells: { title: 'Original target' }, createdAt: stamp, updatedAt: stamp } });
    await f.mutate(relation);
    await f.addRow('one');
    await f.addRow('two');
    await f.mutate({ type: 'row.update', id: 'one', cells: { outgoing: ['target'] } });
    const configure: DbMutation = { type: 'property.relationInverse', id: 'outgoing', databaseId: target.id, inverseName: 'Incoming' };
    const linked = await f.mutate(configure);
    const inverseId = sourceRelation(linked)?.inversePropertyId;
    assert.ok(inverseId);
    assert.equal((await f.mutate(configure)).revision, linked.revision);
    const opposite = (await getTarget()).schema.properties.find(({ id }) => id === inverseId);
    assert.deepEqual(opposite?.relation, { databaseId: f.page.id, inversePropertyId: 'outgoing' });
    assert.equal(opposite?.name, 'Incoming');
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['one']);

    await saveTarget({ type: 'property.update', id: inverseId, patch: { relation: { databaseId: f.page.id, limit: 1 } } });
    const historyId = crypto.randomUUID();
    const replaced = await f.mutate({ type: 'row.update', id: 'two', cells: { outgoing: ['target'] }, historyId });
    assert.deepEqual(value(replaced, 'one', 'outgoing'), []);
    assert.deepEqual(value(replaced, 'two', 'outgoing'), ['target']);
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['two']);
    const undone = await f.mutate({ type: 'row.history', historyId, requestId: crypto.randomUUID(), direction: 'undo' });
    assert.deepEqual(value(undone, 'one', 'outgoing'), ['target']);
    assert.deepEqual(value(undone, 'two', 'outgoing'), []);
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['one']);
    await f.mutate({ type: 'row.history', historyId, requestId: crypto.randomUUID(), direction: 'redo' });
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['two']);

    await saveTarget({ type: 'row.update', id: 'target', cells: { [inverseId]: ['one'] } });
    const relinked = await f.get();
    assert.deepEqual(value(relinked, 'one', 'outgoing'), ['target']);
    assert.deepEqual(value(relinked, 'two', 'outgoing'), []);
    const renamed = await f.mutate({ ...configure, inverseName: 'Renamed inverse', patch: {
      name: 'Renamed source', relation: { databaseId: target.id, limit: 1 },
    } });
    assert.equal(renamed.schema.properties.find(({ id }) => id === 'outgoing')?.name, 'Renamed source');
    assert.equal(sourceRelation(renamed)?.limit, 1);
    assert.equal((await getTarget()).schema.properties.find(({ id }) => id === inverseId)?.name, 'Renamed inverse');

    const replacement = await f.req('owner', f.endpoint, 'PUT', {
      ...renamed, rows: renamed.rows.map((row) => row.id === 'one' ? { ...row, cells: { ...row.cells, outgoing: [] } } : row),
    });
    assert.equal(replacement.status, 200, await replacement.clone().text());
    assert.deepEqual(value(await getTarget(), 'target', inverseId), []);
    await f.mutate({ type: 'row.update', id: 'one', cells: { outgoing: ['target'] } });
    const unlinkHistory = crypto.randomUUID();
    await f.mutate({ type: 'row.update', id: 'one', cells: { outgoing: [] }, historyId: unlinkHistory });
    await saveTarget({ type: 'row.update', id: 'target', cells: { [inverseId]: ['two'] } });
    const staleUndo = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'row.history', historyId: unlinkHistory, requestId: crypto.randomUUID(), direction: 'undo',
    });
    assert.equal(staleUndo.status, 409, await staleUndo.clone().text());
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['two']);
    assert.deepEqual(value(await f.get(), 'two', 'outgoing'), ['target']);
    const injected = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.update', id: 'outgoing', patch: { relation: { databaseId: target.id, inversePropertyId: 'unpaired' } },
    });
    assert.equal(injected.status, 409, await injected.clone().text());
    const snapshot = await f.get();
    const deletion = await f.req('owner', f.endpoint, 'PUT', {
      ...snapshot, schema: { properties: snapshot.schema.properties.filter(({ id }) => id !== 'outgoing') },
      rows: snapshot.rows.map(({ cells: { outgoing: _outgoing, ...cells }, ...row }) => ({ ...row, cells })),
      views: snapshot.views.map((view) => ({ ...view, propertyOrder: view.propertyOrder.filter((id) => id !== 'outgoing') })),
    });
    assert.equal(deletion.status, 409, await deletion.clone().text());

    const detached = await f.mutate({ ...configure, inverseName: null });
    assert.equal(sourceRelation(detached)?.inversePropertyId, undefined);
    assert.equal((await getTarget()).schema.properties.find(({ id }) => id === inverseId)?.relation?.inversePropertyId, undefined);
    assert.deepEqual(value(detached, 'two', 'outgoing'), ['target']);
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['two']);
    await f.mutate({ type: 'row.update', id: 'two', cells: { outgoing: [] } });
    assert.deepEqual(value(await getTarget(), 'target', inverseId), ['two']);
  } finally {
    await f.close();
  }
});

test('two-way relation creation supports self relations and verifies edit access at commit', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const addSelf: DbMutation = { type: 'property.add', inverseName: 'Self inverse', property: {
      id: 'self', name: 'Self link', type: 'relation', relation: { databaseId: f.page.id },
    } };
    const self = await f.mutate(addSelf);
    const selfInverse = self.schema.properties.find(({ id }) => id === 'self')?.relation?.inversePropertyId;
    assert.ok(selfInverse);
    assert.equal(self.schema.properties.find(({ id }) => id === selfInverse)?.relation?.inversePropertyId, 'self');
    assert.equal((await f.mutate(addSelf)).revision, self.revision);
    await f.addRow('source');
    const loop = await f.mutate({ type: 'row.update', id: 'source', cells: { self: ['source'] } });
    assert.deepEqual(loop.rows[0]?.cells[selfInverse], ['source']);
    const unlinked = await f.mutate({ type: 'row.update', id: 'source', cells: { [selfInverse]: [] } });
    assert.deepEqual(unlinked.rows[0]?.cells.self, []);

    const target = await f.create('Restricted target');
    const targetPath = `/api/database/${target.id}`;
    const grant = async (pageId: string, permission: 'edit' | 'view') => {
      const shared = await f.req('owner', `/api/pages/${pageId}/sharing/people`, 'POST', { email: 'member@example.test', permission });
      assert.equal(shared.status, 200, await shared.clone().text());
    };
    await grant(f.page.id, 'edit');
    await grant(target.id, 'view');
    const request: DbMutation = { type: 'property.add', inverseName: 'Inverse', property: {
      id: 'cross', name: 'Cross link', type: 'relation', relation: { databaseId: target.id },
    } };
    const add = () => f.req('member', f.endpoint + '/mutate', 'POST', request);
    assert.equal((await add()).status, 403);
    await grant(target.id, 'edit');
    const content = (pageId: string) => f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content;
    const sourceBefore = content(f.page.id), targetBefore = content(target.id);
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_reciprocal_conflict'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(target.id, 'member');
      }
      return batch(statements);
    };
    assert.equal((await add()).status, 403);
    assert.equal(raced, true);
    assert.equal(content(f.page.id), sourceBefore);
    assert.equal(content(target.id), targetBefore);
    f.db.batch = batch;
    const allowed = await f.mutate(request);
    assert.ok(allowed.schema.properties.find(({ id }) => id === 'cross')?.relation?.inversePropertyId);
    const denied = await f.get('member');
    assert.equal(denied.schema.properties.find(({ id }) => id === 'cross')?.relation?.inversePropertyId, undefined);

    await grant(target.id, 'view');
    const stamp = new Date().toISOString();
    assert.equal((await f.req('owner', targetPath + '/mutate', 'POST', { type: 'row.add', row: {
      id: 'target', cells: { title: 'Target' }, createdAt: stamp, updatedAt: stamp,
    } })).status, 200);
    const beforeFailedUpdate = content(f.page.id);
    const blocked = await f.req('member', f.endpoint + '/mutate', 'POST', {
      type: 'row.update', id: 'source', cells: { cross: ['target'] },
    });
    assert.equal(blocked.status, 403);
    assert.equal(content(f.page.id), beforeFailedUpdate);

    const published = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
      title: 'Public reciprocal metadata', content: '{}',
    });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const snapshot = await (await f.req('', `/api/public/${slug}`)).json() as { content: string };
    assert.ok(!snapshot.content.includes('inversePropertyId'));
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('two-way relation creation commits anchored linked table placement with both schemas', async () => {
  const f = await fixture();
  try {
    const host = await f.create('Linked host', 'doc');
    const target = await f.create('Two-way target');
    const source = await f.mutate({ type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' } });
    const id = crypto.randomUUID();
    const linked = await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id, pageId: host.id, view: { ...source.views[0], id },
    });
    assert.equal(linked.status, 200, await linked.clone().text());
    const endpoint = `/api/database/linked/${id}`;
    const read = async () => await (await f.req('owner', endpoint)).json() as { data: DbData; viewRevision: string };
    const targetSchema = async () => (await (await f.req('owner', `/api/database/${target.id}`)).json() as DbData).schema;
    const operation: DbLinkedPropertyOperation = {
      type: 'property.add', anchorId: 'amount', side: 'left', inverseName: 'Mirror',
      property: { id: 'linked_pair', name: 'Two-way link', type: 'relation', relation: { databaseId: target.id } },
    };
    const save = (viewRevision: string) => f.req('owner', `${endpoint}/properties`, 'POST', { viewRevision, operation });
    const initial = await read();
    assert.equal((await save('stale')).status, 409);
    assert.equal((await targetSchema()).properties.some(({ name }) => name === 'Mirror'), false);
    const insertion = await save(initial.viewRevision);
    assert.equal(insertion.status, 200, await insertion.clone().text());
    const inserted = await read();
    assert.deepEqual(inserted.data.views[0]?.propertyOrder, ['title', 'linked_pair', 'amount']);
    assert.deepEqual((await f.get()).views[0]?.propertyOrder, ['title', 'amount', 'linked_pair']);
    const inverseId = inserted.data.schema.properties.find(({ id }) => id === 'linked_pair')?.relation?.inversePropertyId;
    assert.ok(inverseId);
    assert.equal((await targetSchema()).properties.find(({ id }) => id === inverseId)?.relation?.inversePropertyId, 'linked_pair');
    const replay = await save(initial.viewRevision);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal((await read()).data.revision, inserted.data.revision);
    assert.equal((await targetSchema()).properties.filter(({ name }) => name === 'Mirror').length, 1);
  } finally {
    await f.close();
  }
});

test('deleting either field archives both and individually restored self relation fields recouple', async () => {
  const f = await fixture();
  try {
    const pair = await f.mutate({ type: 'property.add', inverseName: 'Incoming', property: {
      id: 'outgoing', name: 'Outgoing', type: 'relation', relation: { databaseId: f.page.id, limit: 1 },
    } });
    const inverseId = pair.schema.properties.find(({ id }) => id === 'outgoing')?.relation?.inversePropertyId;
    assert.ok(inverseId);
    await f.mutate({ type: 'property.update', id: inverseId, patch: { relation: { databaseId: f.page.id, limit: 1 } } });
    await f.addRow('one');
    await f.addRow('two');
    const before = await f.mutate({ type: 'row.update', id: 'one', cells: { outgoing: ['two'] } });
    const archives = `${f.endpoint}/deleted-properties`;
    const list = async () => (await (await f.req('owner', archives)).json() as { properties: DbDeletedProperty[] }).properties;
    const response = await f.req('owner', f.endpoint + '/mutate', 'POST', { type: 'property.delete', id: inverseId });
    assert.equal(response.status, 200, await response.clone().text());
    const deleted = await response.json() as DbData & { deletedProperty: Pick<DbDeletedProperty, 'id' | 'deletionId'> };
    assert.equal(deleted.revision, before.revision + 1);
    assert.equal(deleted.deletedProperty.id, inverseId);
    assert.deepEqual(deleted.schema.properties.map(({ id }) => id), ['title']);
    assert.deepEqual(deleted.rows.map(({ cells }) => cells), [{ title: 'one' }, { title: 'two' }]);
    const records = await list();
    assert.equal(records.find(({ id }) => id === inverseId)?.deletionId, deleted.deletedProperty.deletionId);
    const outgoing = records.find(({ id }) => id === 'outgoing');
    assert.ok(outgoing);
    assert.deepEqual(new Set(records.map(({ id }) => id)), new Set(['outgoing', inverseId]));
    const restore = await f.req('owner', `${archives}/${outgoing.deletionId}/restore`, 'POST');
    assert.equal(restore.status, 200, await restore.clone().text());
    const partiallyRestored = await restore.json() as DbData;
    assert.equal(partiallyRestored.revision, deleted.revision + 1);
    assert.deepEqual(partiallyRestored.schema.properties.map(({ id }) => id), ['title', 'outgoing']);
    const property = partiallyRestored.schema.properties.find(({ id }) => id === 'outgoing');
    assert.equal(property?.relation?.inversePropertyId, inverseId);
    assert.equal(property?.relation?.inverseArchiveId, undefined);
    assert.deepEqual(partiallyRestored.rows[0]?.cells.outgoing, ['two']);
    assert.deepEqual((await list()).map(({ id }) => id), [inverseId]);
    await f.mutate({ type: 'row.update', id: 'one', cells: { outgoing: ['one'] } });
    await f.mutate({ type: 'row.update', id: 'two', cells: { outgoing: ['one'] } });
    const conflict = await f.req('owner', `${archives}/${deleted.deletedProperty.deletionId}/restore`, 'POST');
    assert.equal(conflict.status, 409, await conflict.clone().text());
    assert.deepEqual((await list()).map(({ id }) => id), [inverseId]);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.outgoing), [['one'], ['one']]);
    await f.mutate({ type: 'row.update', id: 'two', cells: { outgoing: [] } });
    const second = await f.req('owner', `${archives}/${deleted.deletedProperty.deletionId}/restore`, 'POST');
    assert.equal(second.status, 200, await second.clone().text());
    const restored = await second.json() as DbData;
    assert.deepEqual(restored.schema, before.schema);
    assert.deepEqual(restored.rows[0]?.cells, { title: 'one', outgoing: ['one'], [inverseId]: ['one'] });
    assert.deepEqual(restored.rows[1]?.cells, { title: 'two', outgoing: [], [inverseId]: [] });
    await f.mutate({ type: 'row.update', id: 'two', cells: { outgoing: ['two'] } });
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells[inverseId]), [['one'], ['two']]);
    assert.deepEqual(await list(), []);
    assert.equal((await f.req('owner', `${archives}/${outgoing.deletionId}/restore`, 'POST')).status, 404);
  } finally {
    await f.close();
  }
});

test('restoring an inverse property reconciles the back-links of rows still in Trash', async () => {
  const f = await fixture();
  try {
    const paired = await f.mutate({ type: 'property.add', inverseName: 'Reverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: f.page.id },
    } });
    const inverse = paired.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('one');
    await f.addRow('two');
    await f.addRow('three');
    await f.addRow('four');
    await f.addRow('five');
    await f.mutate({ type: 'row.update', id: 'one', cells: { forward: ['two', 'three', 'four'] } });
    await f.mutate({ type: 'row.bulkDelete', ids: ['three', 'four'] });
    await f.mutate({ type: 'property.delete', id: 'forward' });
    const endpoint = f.endpoint + '/deleted-properties';
    const { properties: archived } = await (await f.req('owner', endpoint)).json() as { properties: DbDeletedProperty[] };
    const restore = async (propertyId: string) => {
      const record = archived.find(({ id }) => id === propertyId);
      assert.ok(record);
      const response = await f.req('owner', `${endpoint}/${record.deletionId}/restore`, 'POST');
      assert.equal(response.status, 200, await response.clone().text());
    };
    await restore('forward');
    await f.mutate({ type: 'row.update', id: 'one', cells: { forward: ['two', 'three', 'four', 'five'] } });
    await f.mutate({ type: 'row.bulkDelete', ids: ['two', 'five'] });
    await f.mutate({ type: 'row.update', id: 'one', cells: { forward: ['three', 'five'] } });
    await restore(inverse);
    for (const id of ['two', 'three', 'four', 'five']) {
      const trash = f.db.sqlite.prepare(`SELECT trash_id FROM trash_meta WHERE
        page_meta_json ->> '$._databaseId'=? AND page_meta_json ->> '$._databaseRow.id'=?`).get(f.page.id, id);
      assert.ok(trash?.trash_id);
      const restored = await f.req('owner', `/api/trash/${String(trash.trash_id)}/restore`, 'POST');
      assert.equal(restored.status, 200, await restored.clone().text());
    }
    const data = await f.get();
    const cells = (id: string) => data.rows.find((row) => row.id === id)?.cells;
    assert.deepEqual(cells('one')?.forward, ['three', 'five']);
    assert.deepEqual(cells('two')?.[inverse] ?? [], []);
    assert.deepEqual(cells('three')?.[inverse], ['one']);
    assert.deepEqual(cells('four')?.[inverse] ?? [], []);
    assert.deepEqual(cells('five')?.[inverse], ['one']);
  } finally {
    await f.close();
  }
});

test('restoring a trashed row uses its active same-database backlinks and preserves its original body', async () => {
  const f = await fixture();
  try {
    const setup = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: f.page.id },
    } });
    const inverse = setup.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('remove');
    await f.addRow('trashed');
    await f.addRow('retain');
    await f.mutate({ type: 'row.update', id: 'remove', cells: { forward: ['trashed'] } });
    await f.mutate({ type: 'row.update', id: 'trashed', cells: { forward: ['retain', 'trashed'] } });
    const page = await f.req('owner', f.endpoint + '/row/trashed/page');
    assert.equal(page.status, 200, await page.clone().text());
    const { pageId } = await page.json() as { pageId: string };
    const body = templateBody('Original body after two-way relation trash');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: body })).status, 200);
    await f.mutate({ type: 'row.delete', id: 'trashed' });
    await f.mutate({ type: 'row.update', id: 'remove', cells: { forward: [] } });
    const trash = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(pageId);
    assert.ok(trash?.trash_id);
    const restore = await f.req('owner', `/api/trash/${String(trash.trash_id)}/restore`, 'POST');
    assert.equal(restore.status, 200, await restore.clone().text());
    const data = await f.get();
    const row = data.rows.find(({ id }) => id === 'trashed');
    assert.equal(row?.pageId, pageId);
    assert.deepEqual(row?.cells.forward, ['retain', 'trashed']);
    assert.deepEqual(row?.cells[inverse], ['trashed']);
    assert.deepEqual(data.rows.find(({ id }) => id === 'retain')?.cells[inverse], ['trashed']);
    assert.deepEqual(data.rows.find(({ id }) => id === 'remove')?.cells.forward, []);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, body);
  } finally {
    await f.close();
  }
});

test('row Trash restore preserves links to other trashed rows and rechecks changed external peers atomically', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const peer = await f.create('External restore peer');
    const endpoint = `/api/database/${peer.id}`;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const stamp = new Date().toISOString();
    for (const id of ['keep', 'clear']) await save({ type: 'row.add', row: {
      id, cells: { title: id }, createdAt: stamp, updatedAt: stamp,
    } });
    const pair = await f.mutate({ type: 'property.add', inverseName: 'External back-link', property: {
      id: 'related', name: 'Related', type: 'relation', relation: { databaseId: peer.id },
    } });
    const inverse = pair.schema.properties.find(({ id }) => id === 'related')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { related: ['keep', 'clear'] } });
    await f.mutate({ type: 'row.delete', id: 'source' });
    await save({ type: 'row.delete', id: 'keep' });
    const deleted = (id: string) => f.db.sqlite.prepare(`SELECT trash_id,page_id FROM trash_meta
      WHERE page_meta_json ->> '$._databaseRow.id'=?`).get(id);
    const source = deleted('source'), keep = deleted('keep');
    assert.ok(source?.trash_id && keep?.trash_id);
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_row_restore_peer_changed'))) {
        raced = true;
        f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content, ?, json('[]')) WHERE page_id=?`)
          .run(`$.rows[0].cells."${inverse}"`, peer.id);
      }
      return batch(statements);
    };
    const restored = await f.req('owner', `/api/trash/${String(source.trash_id)}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal(raced, true);
    f.db.batch = batch;
    const sourceRow = (await f.get()).rows.find(({ id }) => id === 'source');
    assert.equal(sourceRow?.pageId, source.page_id);
    assert.deepEqual(sourceRow?.cells.related, ['keep']);
    const restorePeer = await f.req('owner', `/api/trash/${String(keep.trash_id)}/restore`, 'POST');
    assert.equal(restorePeer.status, 200, await restorePeer.clone().text());
    const data = await (await f.req('owner', endpoint)).json() as DbData;
    assert.deepEqual(data.rows.find(({ id }) => id === 'clear')?.cells[inverse], []);
    assert.deepEqual(data.rows.find(({ id }) => id === 'keep')?.cells[inverse], ['source']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('reconstructing a newly paired Trash backlink requires readable peer access through commit', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const created = await f.req('member', '/api/pages', 'POST', { title: 'Private reciprocal peer', type: 'database' },
      { 'X-Workspace-Id': f.workspace.id });
    assert.equal(created.status, 200, await created.clone().text());
    const peer = await created.json() as Page;
    const endpoint = `/api/database/${peer.id}`;
    const grant = async (permission: 'view' | 'edit') => {
      const response = await f.req('member', `/api/pages/${peer.id}/sharing/people`, 'POST', {
        email: 'owner@example.test', permission,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await grant('edit');
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    await f.addRow('former');
    await save({ type: 'property.add', property: { id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: f.page.id } } });
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'incoming', cells: { title: 'Incoming', forward: ['former'] }, createdAt: stamp, updatedAt: stamp } });
    await f.mutate({ type: 'row.delete', id: 'former' });
    const pair = await save({ type: 'property.relationInverse', id: 'forward', databaseId: f.page.id, inverseName: 'Backlink' });
    const inverse = pair.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    const trashed = f.db.sqlite.prepare(`SELECT trash_id FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'='former'`).get();
    assert.ok(trashed?.trash_id);
    const restore = () => f.req('owner', `/api/trash/${String(trashed.trash_id)}/restore`, 'POST');
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_row_restore_peer_changed'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(peer.id, 'owner');
      }
      return batch(statements);
    };
    const denied = await restore();
    assert.equal(denied.status, 409, await denied.clone().text());
    assert.equal(raced, true);
    assert.equal((await f.get()).rows.length, 0);
    assert.ok(f.db.sqlite.prepare('SELECT 1 FROM trash_meta WHERE trash_id=?').get(trashed.trash_id));
    f.db.batch = batch;
    await grant('view');
    const restored = await restore();
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual((await f.get()).rows[0]?.cells[inverse], ['incoming']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('restoring a row deleted while its inverse was dormant mirrors the saved link without displacing a one-page selection', async () => {
  const f = await fixture();
  try {
    const peer = await f.create('Previously dormant inverse');
    const endpoint = `/api/database/${peer.id}`;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'related', cells: { title: 'Related' }, createdAt: stamp, updatedAt: stamp } });
    const pair = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: peer.id },
    } });
    const inverse = pair.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await save({ type: 'property.update', id: inverse, patch: { relation: { databaseId: f.page.id, limit: 1 } } });
    await f.addRow('source');
    await f.addRow('another');
    await f.mutate({ type: 'property.delete', id: 'forward' });
    const restoreProperty = async (url: string, propertyId: string) => {
      const archive = url + '/deleted-properties';
      const { properties } = await (await f.req('owner', archive)).json() as { properties: DbDeletedProperty[] };
      const record = properties.find(({ id }) => id === propertyId);
      assert.ok(record);
      const response = await f.req('owner', `${archive}/${record.deletionId}/restore`, 'POST');
      assert.equal(response.status, 200, await response.clone().text());
    };
    await restoreProperty(f.endpoint, 'forward');
    await f.mutate({ type: 'row.update', id: 'source', cells: { forward: ['related'] } });
    await f.mutate({ type: 'row.delete', id: 'source' });
    await f.mutate({ type: 'row.update', id: 'another', cells: { forward: ['related'] } });
    await restoreProperty(endpoint, inverse);
    const trashed = f.db.sqlite.prepare(`SELECT trash_id,page_id FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'='source'`).get();
    assert.ok(trashed?.trash_id);
    const restore = () => f.req('owner', `/api/trash/${String(trashed.trash_id)}/restore`, 'POST');
    const rejected = await restore();
    assert.equal(rejected.status, 409, await rejected.clone().text());
    const readPeer = async () => await (await f.req('owner', endpoint)).json() as DbData;
    assert.deepEqual((await readPeer()).rows[0]?.cells[inverse], ['another']);
    assert.equal((await f.get()).rows.find(({ id }) => id === 'source'), undefined);
    await f.mutate({ type: 'row.update', id: 'another', cells: { forward: [] } });
    const restored = await restore();
    assert.equal(restored.status, 200, await restored.clone().text());
    const data = await f.get();
    assert.equal(data.rows.find(({ id }) => id === 'source')?.pageId, trashed.page_id);
    assert.deepEqual(data.rows.find(({ id }) => id === 'source')?.cells.forward, ['related']);
    assert.deepEqual((await readPeer()).rows[0]?.cells[inverse], ['source']);
  } finally {
    await f.close();
  }
});

test('purging a dormant same-database inverse detaches its live field and preserves historical forward values', async () => {
  const f = await fixture();
  try {
    const pair = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: f.page.id, limit: 1 },
    } });
    const inverse = pair.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.addRow('live');
    await f.addRow('target');
    await f.addRow('historical', 'Historical', { note: 'Keep this snapshot field' });
    await f.mutate({ type: 'row.update', id: 'live', cells: { forward: ['target'] } });
    await f.mutate({ type: 'property.delete', id: 'forward' });
    const archive = f.endpoint + '/deleted-properties';
    const { properties } = await (await f.req('owner', archive)).json() as { properties: DbDeletedProperty[] };
    const forward = properties.find(({ id }) => id === 'forward'), opposite = properties.find(({ id }) => id === inverse);
    assert.ok(forward && opposite);
    const restored = await f.req('owner', `${archive}/${forward.deletionId}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    await f.mutate({ type: 'row.update', id: 'historical', cells: { forward: ['target'] } });
    await f.mutate({ type: 'row.delete', id: 'historical' });
    const trash = f.db.sqlite.prepare(`SELECT trash_id,page_id FROM trash_meta
      WHERE page_meta_json ->> '$._databaseRow.id'='historical'`).get();
    assert.ok(trash?.trash_id);
    const before = await f.get();
    const purge = await f.req('owner', `${archive}/${opposite.deletionId}`, 'DELETE');
    assert.equal(purge.status, 200, await purge.clone().text());
    const { success, data } = await purge.json() as { success: boolean; data: DbData };
    assert.equal(success, true);
    assert.equal(data.revision, before.revision + 1);
    assert.deepEqual(data.schema.properties.find(({ id }) => id === 'forward')?.relation, { databaseId: f.page.id, limit: 1 });
    assert.deepEqual(data.rows, before.rows);
    const raw = f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)?.content;
    assert.ok(!String(raw).includes('inverseArchiveId'));
    assert.equal((await f.req('owner', `${archive}/${opposite.deletionId}/restore`, 'POST')).status, 404);
    const ordinary = await f.req('owner', `/api/trash/${String(trash.trash_id)}/restore`, 'POST');
    assert.equal(ordinary.status, 200, await ordinary.clone().text());
    const row = (await f.get()).rows.find(({ id }) => id === 'historical');
    assert.equal(row?.pageId, trash.page_id);
    assert.deepEqual(row?.cells, { title: 'Historical', note: 'Keep this snapshot field', forward: ['target'] });
    await f.mutate({ type: 'row.update', id: 'live', cells: { forward: ['historical'] } });
    await f.mutate({ type: 'property.add', property: { id: inverse, name: 'Reused as text', type: 'text' } });
    const final = await f.get();
    assert.deepEqual(final.rows.find(({ id }) => id === 'live')?.cells.forward, ['historical']);
    assert.equal(final.rows.find(({ id }) => id === 'historical')?.cells[inverse], undefined);
  } finally {
    await f.close();
  }
});

test('bulk reciprocal property purge rolls back every archive when live peer edit permission changes', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Purge archive holder');
    const archive = `/api/database/${target.id}/deleted-properties`;
    const save = async (action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${target.id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const grant = async (page: Page, permission: 'view' | 'edit') => {
      const response = await f.req('owner', `/api/pages/${page.id}/sharing/people`, 'POST', {
        email: 'member@example.test', permission,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stamp = new Date().toISOString();
    await save({ type: 'row.add', row: { id: 'target', cells: { title: 'Target' }, createdAt: stamp, updatedAt: stamp } });
    await save({ type: 'property.add', property: { id: 'ordinary', name: 'Ordinary', type: 'text' } });
    await save({ type: 'property.delete', id: 'ordinary' });
    const pair = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: target.id },
    } });
    const inverse = pair.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { forward: ['target'] } });
    await f.mutate({ type: 'property.delete', id: 'forward' });
    const restored = (await (await f.req('owner', f.endpoint + '/deleted-properties')).json() as { properties: DbDeletedProperty[] }).properties[0];
    assert.ok(restored);
    assert.equal((await f.req('owner', `${f.endpoint}/deleted-properties/${restored.deletionId}/restore`, 'POST')).status, 200);
    const list = async () => (await (await f.req('owner', archive)).json() as { properties: DbDeletedProperty[] }).properties;
    const records = await list();
    assert.deepEqual(new Set(records.map(({ id }) => id)), new Set([inverse, 'ordinary']));
    const deletionIds = records.map(({ deletionId }) => deletionId);
    const purge = () => f.req('member', archive, 'DELETE', { deletionIds });
    await grant(f.page, 'edit');
    await grant(target, 'edit');
    const before = await f.get();
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_property_purge_peer_changed'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(f.page.id, 'member');
      }
      return batch(statements);
    };
    const denied = await purge();
    assert.equal(denied.status, 403, await denied.clone().text());
    assert.equal(raced, true);
    f.db.batch = batch;
    assert.deepEqual(await list(), records);
    assert.deepEqual(await f.get(), before);
    await grant(f.page, 'view');
    assert.equal((await purge()).status, 403);
    assert.deepEqual(await list(), records);
    await grant(f.page, 'edit');
    const success = await purge();
    assert.equal(success.status, 200, await success.clone().text());
    assert.deepEqual(await success.json(), { success: true });
    assert.deepEqual(await list(), []);
    const after = await f.get();
    assert.deepEqual(after.schema.properties.find(({ id }) => id === 'forward')?.relation, { databaseId: target.id });
    assert.deepEqual(after.rows, before.rows);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('purging a reciprocal archive retries a simultaneous first restore and never detaches a reused companion ID', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const peer = await f.create('Concurrent restore target');
    const external = await f.create('Retargeted relation target');
    const root = f.endpoint + '/deleted-properties', counterpart = `/api/database/${peer.id}/deleted-properties`;
    const lookup = async (endpoint: string, propertyId: string) => {
      const { properties } = await (await f.req('owner', endpoint)).json() as { properties: DbDeletedProperty[] };
      const record = properties.find(({ id }) => id === propertyId);
      assert.ok(record);
      return `${endpoint}/${record.deletionId}`;
    };
    const pair = async () => {
      const paired = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
        id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: peer.id },
      } });
      const inverse = paired.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
      assert.ok(inverse);
      await f.mutate({ type: 'property.delete', id: 'forward' });
      return { inverse, source: await lookup(root, 'forward'), target: await lookup(counterpart, inverse) };
    };
    const first = await pair();
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_property_purge_peer_changed'))) {
        raced = true;
        const restored = await f.req('owner', `${first.target}/restore`, 'POST');
        assert.equal(restored.status, 200, await restored.clone().text());
      }
      return batch(statements);
    };
    const purge = await f.req('owner', first.source, 'DELETE');
    assert.equal(purge.status, 200, await purge.clone().text());
    assert.equal(raced, true);
    f.db.batch = batch;
    const readPeer = async () => await (await f.req('owner', `/api/database/${peer.id}`)).json() as DbData;
    assert.deepEqual((await readPeer()).schema.properties.find(({ id }) => id === first.inverse)?.relation, { databaseId: f.page.id });
    const second = await pair();
    assert.equal((await f.req('owner', second.target, 'DELETE')).status, 200);
    const reused = await f.req('owner', `/api/database/${peer.id}/mutate`, 'POST', { type: 'property.add', property: {
      id: second.inverse, name: 'Retargeted', type: 'relation', relation: { databaseId: external.id },
    } });
    assert.equal(reused.status, 200, await reused.clone().text());
    const peerBefore = await readPeer();
    assert.equal((await f.req('owner', second.source, 'DELETE')).status, 200);
    assert.deepEqual(await readPeer(), peerBefore);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('cross-database paired archive and restore roll back on permission drift and retry a peer content change safely', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Archive peer');
    const targetEndpoint = `/api/database/${target.id}`;
    const stamp = new Date().toISOString();
    assert.equal((await f.req('owner', targetEndpoint + '/mutate', 'POST', { type: 'row.add', row: {
      id: 'peer', cells: { title: 'Peer title' }, createdAt: stamp, updatedAt: stamp,
    } })).status, 200);
    const configured = await f.mutate({ type: 'property.add', inverseName: 'Incoming', property: {
      id: 'paired', name: 'Outgoing', type: 'relation', relation: { databaseId: target.id },
    } });
    const inverseId = configured.schema.properties.find(({ id }) => id === 'paired')?.relation?.inversePropertyId;
    assert.ok(inverseId);
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { paired: ['peer'] } });
    const grant = async (id: string) => {
      const response = await f.req('owner', `/api/pages/${id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await grant(f.page.id);
    await grant(target.id);
    const snapshots = () => [f.page.id, target.id].map((id) =>
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content);
    const list = async (endpoint: string) => (await (await f.req('owner', endpoint + '/deleted-properties')).json() as { properties: DbDeletedProperty[] }).properties;
    const action = { type: 'property.delete', id: 'paired' };
    const deletes = (actor: string) => f.req(actor, f.endpoint + '/mutate', 'POST', action);
    let raced = false;
    const intercept = (effect: () => void) => {
      raced = false;
      f.db.batch = async (statements) => {
        if (!raced && statements.some((statement) =>
          (statement as unknown as { sql: string }).sql.includes('database_reciprocal_conflict'))) {
          raced = true;
          effect();
        }
        return batch(statements);
      };
    };
    const revokePeer = () => f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(target.id, 'member');
    const before = snapshots();
    intercept(revokePeer);
    assert.equal((await deletes('member')).status, 403);
    assert.equal(raced, true);
    assert.deepEqual(snapshots(), before);
    assert.deepEqual(await list(f.endpoint), []);
    assert.deepEqual(await list(targetEndpoint), []);
    f.db.batch = batch;
    const deleted = await deletes('owner');
    assert.equal(deleted.status, 200, await deleted.clone().text());
    const sourceArchives = await list(f.endpoint), targetArchives = await list(targetEndpoint);
    assert.deepEqual(sourceArchives.map(({ id }) => id), ['paired']);
    assert.deepEqual(targetArchives.map(({ id }) => id), [inverseId]);
    const restore = (actor: string, endpoint = f.endpoint, deletionId = sourceArchives[0]!.deletionId) =>
      f.req(actor, `${endpoint}/deleted-properties/${deletionId}/restore`, 'POST');
    const memberTargetView = await f.req('owner', `/api/pages/${target.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    });
    assert.equal(memberTargetView.status, 200, await memberTargetView.clone().text());
    const first = await restore('member');
    assert.equal(first.status, 200, await first.clone().text());
    const partiallyRestored = await first.json() as DbData;
    assert.deepEqual(partiallyRestored.rows[0]?.cells.paired, ['peer']);
    assert.deepEqual(await list(f.endpoint), []);
    assert.deepEqual(await list(targetEndpoint), targetArchives);
    await grant(target.id);
    const archived = snapshots();
    intercept(() => f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(f.page.id, 'member'));
    assert.equal((await restore('member', targetEndpoint, targetArchives[0]!.deletionId)).status, 403);
    assert.equal(raced, true);
    assert.deepEqual(snapshots(), archived);
    assert.deepEqual(await list(f.endpoint), []);
    assert.deepEqual(await list(targetEndpoint), targetArchives);

    intercept(() => f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content,
      '$.revision', CAST(content ->> 'revision' AS INTEGER)+1, '$.rows[0].cells.title', ?) WHERE page_id=?`).run('Concurrent title', f.page.id));
    const restored = await restore('owner', targetEndpoint, targetArchives[0]!.deletionId);
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal(raced, true);
    f.db.batch = batch;
    const source = await f.get();
    const peer = await restored.json() as DbData;
    assert.deepEqual(source.rows[0]?.cells, { title: 'Concurrent title', paired: ['peer'] });
    assert.deepEqual(peer.rows[0]?.cells, { title: 'Peer title', [inverseId]: ['source'] });
    assert.equal(source.schema.properties.find(({ id }) => id === 'paired')?.relation?.inversePropertyId, inverseId);
    assert.equal(peer.schema.properties.find(({ id }) => id === inverseId)?.relation?.inversePropertyId, 'paired');
    assert.deepEqual(await list(f.endpoint), []);
    assert.deepEqual(await list(targetEndpoint), []);

    assert.equal((await deletes('owner')).status, 200);
    const [againSource] = await list(f.endpoint), [againTarget] = await list(targetEndpoint);
    raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('JOIN database_deleted_properties deleted ON'))) {
        raced = true;
        const earlier = await restore('owner', targetEndpoint, againTarget!.deletionId);
        assert.equal(earlier.status, 200, await earlier.clone().text());
      }
      return batch(statements);
    };
    const concurrent = await restore('owner', f.endpoint, againSource!.deletionId);
    assert.equal(concurrent.status, 200, await concurrent.clone().text());
    assert.equal(raced, true);
    f.db.batch = batch;
    await f.mutate({ type: 'row.update', id: 'source', cells: { paired: [] } });
    const finalTarget = await (await f.req('owner', targetEndpoint)).json() as DbData;
    assert.deepEqual(finalTarget.rows[0]?.cells[inverseId], []);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('relation previews round-trip in configured order and expose only readable live target values', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Related properties');
    const endpoint = '/api/database/' + target.id;
    const mutateTarget = async (action: DbMutation) => {
      const response = await f.req('owner', endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const status = { id: 'state', name: 'Status', type: 'status' as const, options: [
      { id: 'ready', name: 'Ready', color: 'green' as const },
      { id: 'started', name: 'Started', color: 'blue' as const },
    ] };
    await mutateTarget({ type: 'property.add', property: status });
    await mutateTarget({ type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' } });
    await mutateTarget({ type: 'property.add', property: {
      id: 'calculated', name: 'Calculated', type: 'formula', formula: 'prop("Amount") * 2',
    } });
    await mutateTarget({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const stamp = new Date().toISOString();
    for (const id of ['live', 'archived']) {
      await mutateTarget({ type: 'row.add', row: { id,
        cells: { title: id, state: 'ready', amount: 8, note: 'Unselected target preview text' },
        createdAt: stamp, updatedAt: stamp } });
    }
    const archived = await f.req('owner', endpoint + '/row/archived/page');
    assert.equal(archived.status, 200);
    const { pageId } = await archived.json() as { pageId: string };
    assert.equal((await f.req('owner', '/api/pages/' + pageId + '/archive', 'PUT', { archived: true })).status, 200);
    await f.mutate({ type: 'property.add', property: {
      id: 'related', name: 'Related', type: 'relation',
      relation: { databaseId: target.id, limit: 1, displayPropertyIds: ['calculated', 'state', 'amount'] },
    } });
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { related: ['live'] } });
    const configured = await f.get();
    const option = configured.relationOptions!.related.find(({ id }) => id === 'live');
    assert.deepEqual(option?.displayValues?.map(({ property, value }) => [property.id, value]),
      [['calculated', 16], ['state', 'ready'], ['amount', 8]]);
    assert.deepEqual(option?.displayValues?.[1]?.property.options, [{ id: 'ready', name: 'Ready', color: 'green' }]);
    assert.equal(configured.relationOptions!.related.find(({ id }) => id === 'archived')?.displayValues, undefined);
    assert.ok(!JSON.stringify(configured.relationOptions).includes('Unselected target preview text'));

    const revise = (displayPropertyIds: string[]): DbMutation => ({ type: 'property.relationDisplay', id: 'related',
      databaseId: target.id, displayPropertyIds });
    for (const ids of [['state', 'state'], ['title'], ['missing']]) {
      const invalid = await f.req('owner', f.endpoint + '/mutate', 'POST', revise(ids));
      assert.equal(invalid.status, 400, await invalid.clone().text());
    }
    assert.equal((await f.get()).revision, configured.revision);
    await f.mutate({ type: 'property.update', id: 'related', patch: { relation: { databaseId: target.id } } });
    const revised = await f.mutate(revise(['amount', 'state']));
    assert.equal(revised.schema.properties.find(({ id }) => id === 'related')?.relation?.limit, undefined);
    const renamed = await f.mutate({ type: 'property.update', id: 'related', patch: {
      name: 'Related items', relation: { databaseId: target.id, limit: 1 },
    } });
    assert.deepEqual(renamed.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, ['amount', 'state']);
    await mutateTarget({ type: 'property.delete', id: 'state' });
    const repairedResponse = await f.get();
    assert.deepEqual(repairedResponse.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, ['amount']);
    assert.deepEqual(repairedResponse.relationOptions?.related[0]?.displayValues?.map(({ property }) => property.id), ['amount']);

    await f.req('owner', '/api/pages/' + f.page.id + '/sharing/people', 'POST', { email: 'member@example.test', permission: 'edit' });
    const denied = await f.get('member');
    assert.equal(denied.relationOptions?.related, undefined);
    assert.equal(denied.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, undefined);
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', revise(['note']))).status, 403);
    await f.req('owner', '/api/pages/' + target.id + '/sharing/people', 'POST', { email: 'member@example.test', permission: 'view' });
    assert.equal((await f.get('member')).relationOptions?.related[0]?.displayValues?.[0]?.value, 8);

    await f.mutate(revise([]));
    const cleared = await f.get();
    assert.equal(cleared.schema.properties.find(({ id }) => id === 'related')?.relation?.displayPropertyIds, undefined);
    assert.equal(cleared.relationOptions?.related[0]?.displayValues, undefined);
    await f.mutate({ type: 'row.update', id: 'source', cells: { related: [] } });
    const redirected = await f.mutate({ type: 'property.update', id: 'related', patch: { relation: { databaseId: f.page.id } } });
    const stale = await f.req('owner', f.endpoint + '/mutate', 'POST', revise(['amount']));
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.equal((await f.get()).revision, redirected.revision);
  } finally {
    await f.close();
  }
});

test('relation display orders preserve a movable title and hidden fields for authorized editors', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Ordered relation preview');
    const saveTarget = async (action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${target.id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    for (const [id, type] of [
      ['score', 'number'], ['memo', 'text'], ['hidden_first', 'text'], ['hidden_second', 'text'], ['file_excluded', 'file'],
    ] as const) await saveTarget({ type: 'property.add', property: { id, name: id, type } });
    const stamp = new Date().toISOString();
    for (const [id, memo] of [['filled', 'Preview note'], ['empty', '']]) {
      await saveTarget({ type: 'row.add', row: {
        id, cells: { title: id, score: 0, memo }, createdAt: stamp, updatedAt: stamp,
      } });
    }
    await f.mutate({ type: 'property.add', property: {
      id: 'related', type: 'relation', name: 'Related', relation: { databaseId: target.id },
    } });
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { related: ['filled'] } });
    const relation = (data: DbData) => data.schema.properties.find(({ id }) => id === 'related')?.relation;
    const revise = (displayPropertyIds: string[], displayPropertyOrder?: string[]): DbMutation => ({
      type: 'property.relationDisplay', id: 'related', databaseId: target.id, displayPropertyIds,
      ...(displayPropertyOrder !== undefined && { displayPropertyOrder }),
    });
    const preview = (data: DbData, key = 'filled') => {
      const option = data.relationOptions?.related.find(({ id }) => id === key);
      return [option?.displayValues?.map(({ property, value }) => [property.id, value]), option?.titleIndex];
    };

    for (const order of [['title', 'title'], ['title', 'missing'], ['title', 'file_excluded']]) {
      const rejected = await f.req('owner', f.endpoint + '/mutate', 'POST', revise([], order));
      assert.equal(rejected.status, 400, await rejected.clone().text());
    }
    const order = ['score', 'memo', 'title', 'hidden_second', 'hidden_first'];
    const ordered = await f.mutate(revise(['memo', 'score'], order));
    assert.deepEqual(relation(ordered), {
      databaseId: target.id, displayPropertyIds: ['score', 'memo'], displayPropertyOrder: order,
    });
    assert.deepEqual(preview(ordered), [[['score', 0], ['memo', 'Preview note']], 2]);
    assert.deepEqual(preview(ordered, 'empty'), [[['score', 0]], 1]);

    const share = (id: string, name: string, permission: 'view' | 'edit') =>
      f.req('owner', `/api/pages/${id}/sharing/people`, 'POST', { email: `${name}@example.test`, permission });
    assert.equal((await share(f.page.id, 'member', 'edit')).status, 200);
    const moved = ['score', 'title', 'memo', 'hidden_first', 'hidden_second'];
    const reordered = revise(['memo', 'score'], moved);
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', reordered)).status, 403);
    assert.equal(relation(await f.get('member'))?.displayPropertyOrder, undefined);
    assert.equal((await share(target.id, 'member', 'view')).status, 200);
    const savedByEditor = await f.mutate(reordered, 'member');
    assert.deepEqual(relation(savedByEditor)?.displayPropertyOrder, moved);
    assert.deepEqual(preview(savedByEditor), [[['score', 0], ['memo', 'Preview note']], 1]);

    for (const id of [f.page.id, target.id]) assert.equal((await share(id, 'other', 'view')).status, 200);
    const reader = await f.get('other');
    assert.equal(relation(reader)?.displayPropertyOrder, undefined);
    assert.deepEqual(preview(reader), [[['score', 0], ['memo', 'Preview note']], 1]);
    const rawPreview = await f.req('other', `/api/pages/${f.page.id}`);
    assert.equal(rawPreview.status, 200);
    const { content } = await rawPreview.json() as { content: string };
    assert.equal(relation(JSON.parse(content) as DbData)?.displayPropertyOrder, undefined);

    const oldClient = await f.mutate(revise(['memo']));
    assert.deepEqual(relation(oldClient)?.displayPropertyOrder, moved);
    assert.deepEqual(preview(oldClient), [[['memo', 'Preview note']], undefined]);
    await f.mutate({ type: 'property.update', id: 'related', patch: { relation: { databaseId: target.id } } });
    await saveTarget({ type: 'property.delete', id: 'hidden_second' });
    await saveTarget({ type: 'property.add', property: { id: 'new_hidden', name: 'New hidden', type: 'text' } });
    assert.deepEqual(relation(await f.get())?.displayPropertyOrder, ['score', 'title', 'memo', 'hidden_first', 'new_hidden']);
  } finally {
    await f.close();
  }
});

test('authenticated relation previews only return accessible people and nested related rows', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Project owner and linked detail');
    const nested = await f.create('Protected detail');
    const mutate = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', '/api/database/' + page.id + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const grant = async (page: Page, user: string, permission: 'view' | 'edit') => {
      const response = await f.req('owner', '/api/pages/' + page.id + '/sharing/people', 'POST',
        { email: user + '@example.test', permission });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await grant(target, 'other', 'view');
    const stamp = new Date().toISOString();
    await mutate(nested, { type: 'row.add', row: { id: 'detail', cells: { title: 'Protected detail title' }, createdAt: stamp, updatedAt: stamp } });
    await mutate(nested, { type: 'row.add', row: { id: 'hidden_detail', cells: { title: 'Archived detail title' }, createdAt: stamp, updatedAt: stamp } });
    const materialized = await f.req('owner', '/api/database/' + nested.id + '/row/hidden_detail/page');
    assert.equal(materialized.status, 200);
    const { pageId } = await materialized.json() as { pageId: string };
    assert.equal((await f.req('owner', '/api/pages/' + pageId + '/archive', 'PUT', { archived: true })).status, 200);
    await mutate(target, { type: 'property.add', property: { id: 'assigned', name: 'Assigned', type: 'person' } });
    await mutate(target, { type: 'property.add', property: {
      id: 'inner', name: 'Nested relation', type: 'relation', relation: { databaseId: nested.id },
    } });
    await mutate(target, { type: 'row.add', row: { id: 'project',
      cells: { title: 'Project', assigned: ['owner', 'other'], inner: ['detail', 'hidden_detail'] }, createdAt: stamp, updatedAt: stamp } });
    await f.mutate({ type: 'property.add', property: { id: 'related', name: 'Related', type: 'relation',
      relation: { databaseId: target.id, displayPropertyIds: ['assigned', 'inner'] } } });

    const ownerPreview = (await f.get()).relationOptions?.related[0]?.displayValues;
    assert.deepEqual(ownerPreview?.map(({ property, value, choices }) => [property.id, value, choices]), [
      ['assigned', ['owner'], [{ id: 'owner', title: 'Owner' }]],
      ['inner', ['detail'], [{ id: 'detail', title: 'Protected detail title' }]],
    ]);
    await grant(f.page, 'member', 'edit');
    await grant(target, 'member', 'view');
    const excluded = await f.get('member');
    const unreadable = excluded.relationOptions?.related[0];
    assert.equal(unreadable?.title, 'Project');
    assert.equal(unreadable?.displayValues, undefined);
    const excludedValue = JSON.stringify(unreadable);
    for (const secret of ['Protected detail title', 'Archived detail title', 'owner', 'other', 'hidden_detail'])
      assert.ok(!excludedValue.includes(secret), secret);

    await grant(nested, 'member', 'view');
    assert.deepEqual((await f.get('member')).relationOptions?.related[0]?.displayValues?.map(({ property, value, choices }) =>
      [property.id, value, choices]), [['inner', ['detail'], [{ id: 'detail', title: 'Protected detail title' }]]]);
    f.db.sqlite.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?').run(nested.id, 'member');
    assert.equal((await f.get('member')).relationOptions?.related[0]?.displayValues, undefined);
  } finally {
    await f.close();
  }
});

test('one-page relations preserve old links and reject new over-limit edits atomically', async () => {
  const f = await fixture();
  try {
    const relation = { databaseId: f.page.id };
    for (const rowId of ['first', 'second', 'beta', 'gamma', 'delta']) await f.addRow(rowId);
    await f.mutate({ type: 'property.add', property: { id: 'related', type: 'relation', name: 'Related', relation } });
    await f.mutate({ type: 'row.update', id: 'first', cells: { related: ['beta', 'gamma', 'delta'] } });
    const host = await f.create('Linked database');
    const linkId = crypto.randomUUID();
    assert.equal((await f.req('owner', '/api/database/' + host.id + '/linked-sources', 'POST', {
      id: linkId, sourceId: f.page.id,
    })).status, 200);
    const limited = { ...relation, limit: 1 } as const;
    await f.mutate({ type: 'property.update', id: 'related', patch: { relation: limited } });
    const getRelation = (data: DbData) => data.schema.properties.find(({ id }) => id === 'related')?.relation;
    const getLinks = (data: DbData, key: string) => data.rows.find(({ id }) => id === key)?.cells.related;
    const saved = await f.get();
    assert.deepEqual(getRelation(saved), limited);
    assert.deepEqual(getLinks(saved, 'first'), ['beta', 'gamma', 'delta']);
    const linkedResponse = await f.req('owner', '/api/database/linked/' + linkId);
    assert.equal(linkedResponse.status, 200);
    assert.deepEqual(getRelation((await linkedResponse.json() as { data: DbData }).data), limited);

    const narrowed = await f.mutate({ type: 'row.update', id: 'first', cells: { related: ['beta', 'gamma'] } });
    assert.deepEqual(getLinks(narrowed, 'first'), ['beta', 'gamma']);
    const reject = async (action: DbMutation) => {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', action);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /limited to one page/);
    };
    await reject({ type: 'row.update', id: 'first', cells: { related: ['beta', 'delta'] } });
    await reject({ type: 'row.update', id: 'first', cells: { related: ['gamma', 'beta'] } });
    await reject({ type: 'row.bulkUpdate', ids: ['second', 'first'], cells: { related: ['delta'] }, mode: 'add' });
    await reject({ type: 'row.paste', viewId: 'default', requestId: crypto.randomUUID(),
      updates: [{ id: 'second', cells: { related: ['beta'] } }],
      append: [{ id: 'invalid', cells: { related: ['beta', 'gamma'] } }],
    });
    const row = { id: 'invalid', cells: { related: ['beta', 'gamma'] }, createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString() };
    await reject({ type: 'row.add', row });
    const rejected = await f.get();
    assert.equal(rejected.revision, narrowed.revision);
    assert.deepEqual(rejected.rows, narrowed.rows);
    const put = await f.req('owner', f.endpoint, 'PUT', { ...rejected, rows: [...rejected.rows, row] });
    assert.equal(put.status, 400, await put.clone().text());
    assert.equal((await f.get()).revision, narrowed.revision);

    const historyId = crypto.randomUUID();
    const replaced = await f.mutate({ type: 'row.update', id: 'first', cells: { related: ['delta'] }, historyId });
    assert.deepEqual(getLinks(replaced, 'first'), ['delta']);
    const staleUndo = await f.req('owner', f.endpoint + '/mutate', 'POST',
      { type: 'row.history', historyId, direction: 'undo', requestId: crypto.randomUUID() });
    assert.equal(staleUndo.status, 409, await staleUndo.clone().text());
    assert.equal((await f.get()).revision, replaced.revision);
    const singleReplacement = await f.mutate({ type: 'row.update', id: 'first', cells: { related: ['beta'] } });
    assert.deepEqual(getLinks(singleReplacement, 'first'), ['beta']);
    const malformed = await f.req('owner', f.endpoint + '/mutate', 'POST',
      { type: 'property.update', id: 'related', patch: { relation: { ...relation, limit: 2 } } });
    assert.equal(malformed.status, 400);
    assert.match(await malformed.text(), /Invalid relation limit/);
    await f.mutate({ type: 'property.update', id: 'related', patch: { relation } });
    const uncapped = await f.mutate({ type: 'row.update', id: 'first', cells: { related: ['beta', 'gamma'] } });
    assert.deepEqual(getRelation(uncapped), relation);
    assert.deepEqual(getLinks(uncapped, 'first'), ['beta', 'gamma']);
  } finally {
    await f.close();
  }
});

test('duplicating a database preserves only reciprocal pairs inside the copied graph', async () => {
  const f = await fixture();
  try {
    const outside = await f.create('External related database');
    const ownedId = crypto.randomUUID();
    const owned = await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: ownedId });
    assert.equal(owned.status, 201, await owned.clone().text());
    const mutate = async (id: string, action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stamp = new Date().toISOString();
    for (const [id, rowIds] of [[f.page.id, ['first', 'second']], [outside.id, ['external']], [ownedId, ['owned']]] as const) {
      for (const rowId of rowIds) await mutate(id, {
        type: 'row.add', row: { id: rowId, cells: { title: rowId }, createdAt: stamp, updatedAt: stamp },
      });
    }

    const connect = async (from: string, fromProperty: string, fromRow: string, to: string, toRow: string) => {
      await mutate(from, { type: 'property.add', property: {
        id: fromProperty, name: fromProperty, type: 'relation', relation: { databaseId: to },
      } });
      await mutate(from, { type: 'row.update', id: fromRow, cells: { [fromProperty]: [toRow] } });
    };
    const seedInverse = (databaseId: string, propertyId: string, peerId: string) => {
      const stored = f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(databaseId)!;
      const data = JSON.parse(String(stored.content)) as DbData;
      data.schema.properties.find(({ id }) => id === propertyId)!.relation!.inversePropertyId = peerId;
      f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(JSON.stringify(data), databaseId);
    };
    const reciprocal = async (
      left: string, leftProperty: string, leftRow: string, right: string, rightProperty: string, rightRow: string,
    ) => {
      await connect(left, leftProperty, leftRow, right, rightRow);
      await connect(right, rightProperty, rightRow, left, leftRow);
      seedInverse(left, leftProperty, rightProperty);
      seedInverse(right, rightProperty, leftProperty);
    };
    await reciprocal(f.page.id, 'self_out', 'first', f.page.id, 'self_in', 'second');
    await reciprocal(f.page.id, 'owned_out', 'first', ownedId, 'owned_in', 'owned');
    await reciprocal(f.page.id, 'external_out', 'first', outside.id, 'external_in', 'external');

    const read = async (id: string) => {
      const response = await f.req('owner', `/api/database/${id}`);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const relation = (data: DbData, id: string) => data.schema.properties.find((property) => property.id === id)?.relation;
    const peerBefore = await read(outside.id);
    assert.equal(relation(peerBefore, 'external_in')?.inversePropertyId, 'external_out');
    const response = await f.req('owner', `${f.endpoint}/duplicate`, 'POST', {
      withContent: true, requestId: crypto.randomUUID(),
    });
    assert.equal(response.status, 201, await response.clone().text());
    const copy = await response.json() as Page;
    const draft = await read(copy.id);
    const ownedCopyId = relation(draft, 'owned_out')?.databaseId;
    assert.ok(ownedCopyId && ownedCopyId !== ownedId);
    assert.deepEqual(relation(draft, 'self_out'), { databaseId: copy.id, inversePropertyId: 'self_in' });
    assert.deepEqual(relation(draft, 'self_in'), { databaseId: copy.id, inversePropertyId: 'self_out' });
    assert.deepEqual(relation(draft, 'owned_out'), { databaseId: ownedCopyId, inversePropertyId: 'owned_in' });
    const ownedCopy = await read(ownedCopyId);
    assert.deepEqual(relation(ownedCopy, 'owned_in'), { databaseId: copy.id, inversePropertyId: 'owned_out' });
    assert.deepEqual(draft.rows[0]?.cells.owned_out, ['owned']);
    assert.deepEqual(ownedCopy.rows[0]?.cells.owned_in, ['first']);
    assert.deepEqual(relation(draft, 'external_out'), { databaseId: outside.id });
    assert.deepEqual(draft.rows[0]?.cells.external_out, ['external']);
    await mutate(copy.id, { type: 'row.update', id: 'first', cells: { external_out: [] } });
    assert.deepEqual((await read(outside.id)).rows, peerBefore.rows);
    assert.deepEqual(relation(await read(outside.id), 'external_in'), relation(peerBefore, 'external_in'));
  } finally {
    await f.close();
  }
});

test('duplicate database persists both content modes and remaps self relations and document identities', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'state', type: 'select', name: 'Status', options: [
      { id: 'ready', name: 'Ready', color: 'green' }, { id: 'later', name: 'Later', color: 'gray' },
    ] } });
    await f.mutate({ type: 'property.add', property: {
      id: 'related', type: 'relation', name: 'Peer',
      relation: { databaseId: f.page.id, limit: 1, displayPropertyIds: ['state'], displayPropertyOrder: ['state', 'title'] },
    } });
    await f.mutate({ type: 'property.add', property: { id: 'archive_me', type: 'text', name: 'Old property' } });
    await f.mutate({ type: 'database.subItems', enabled: true });
    await f.addRow('parent', 'Parent', { state: 'ready', archive_me: 'Old value' });
    await f.addRow('child', 'Child', { state: 'later' });
    await f.mutate({ type: 'row.reparent', id: 'child', parentRowId: 'parent' });
    await f.mutate({ type: 'row.update', id: 'parent', cells: { related: ['child'] } });
    await f.mutate({ type: 'template.add', template: {
      id: 'starter', name: 'Starter template', cells: { state: 'ready', related: ['child'] }, content: templateBody('Template'),
    } });
    await f.mutate({ type: 'template.default', id: 'starter' });
    const current = await f.mutate({ type: 'view.update', id: 'default', patch: {
      name: 'Ready rows', widths: { state: 200 }, groupBy: 'state',
      filters: [{ id: 'ready_only', propertyId: 'state', operator: 'equals', value: 'ready' }],
      sorts: [{ propertyId: 'title', direction: 'asc' }], rowOrder: ['child', 'parent'],
    } });
    await f.mutate({ type: 'view.add', view: {
      ...current.views[0], id: 'other', name: 'All items', filters: [], sorts: [], groupBy: undefined,
    } });
    await f.mutate({ type: 'property.delete', id: 'archive_me' });
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const rowPage = await f.req('owner', `${f.endpoint}/row/parent/page`);
    assert.equal(rowPage.status, 200);
    const { pageId } = await rowPage.json() as { pageId: string };
    const content = templateBody('Source row body');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${pageId}`, 'PUT', { icon: '📌' })).status, 200);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', { access: 'link', permission: 'edit' });
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'other','member',1)").run(f.workspace.id);
    const source = await f.get();
    const api = `${f.endpoint}/duplicate`;
    const duplicate = (withContent: boolean, requestId: string, actor = 'owner') =>
      f.req(actor, api, 'POST', { withContent, requestId });
    assert.equal((await duplicate(true, 'reader', 'member')).status, 403);
    assert.equal((await duplicate(false, 'link_editor', 'other')).status, 403);

    const copies = await Promise.all([duplicate(true, 'same_request'), duplicate(true, 'same_request')]);
    for (const response of copies) assert.equal(response.status, 201, await response.clone().text());
    const [page, retry] = await Promise.all(copies.map((response) => response.json())) as Page[];
    assert.equal(page.id, retry.id);
    assert.notEqual(page.id, f.page.id);
    assert.equal(page.parentId, f.page.parentId);
    assert.equal(page.workspaceId, f.page.workspaceId);
    assert.equal(page.ownerId, 'owner');
    assert.notEqual(page.title, f.page.title);
    const clonePath = `/api/database/${page.id}`;
    assert.equal((await f.req('member', clonePath)).status, 403);
    assert.equal((await f.req('other', clonePath)).status, 403);
    assert.equal((await duplicate(false, 'same_request')).status, 409);
    const full = await (await f.req('owner', clonePath)).json() as DbData;
    assert.equal(full.revision, 0);
    assert.equal(full.defaultViewId, source.defaultViewId);
    assert.deepEqual(full.views, source.views);
    assert.equal(full.structureLock, undefined);
    assert.deepEqual(full.templates, source.templates);
    assert.equal(full.defaultTemplateId, 'starter');
    assert.deepEqual(full.rows.map(({ id, parentRowId, cells }) => [id, parentRowId, cells]),
      source.rows.map(({ id, parentRowId, cells }) => [id, parentRowId, cells]));
    assert.deepEqual(full.schema.properties.find(({ id }) => id === 'related')?.relation,
      { databaseId: page.id, limit: 1, displayPropertyIds: ['state'], displayPropertyOrder: ['state', 'title', 'related'] });
    assert.equal(full.relationOptions?.related.some(({ id, title }) => id === 'child' && title === 'Child'), true);
    assert.equal(visibleRows(full, full.views[0]).map(({ id }) => id).join(','), 'parent');
    assert.ok(full.rows[0].pageId && full.rows[0].pageId !== pageId);
    assert.equal(full.rows[1].pageId, undefined);
    const body = await (await f.req('owner', `/api/pages/${full.rows[0].pageId}`)).json() as { content: string; icon: string };
    assert.equal(body.content, content);
    assert.equal(body.icon, '📌');
    for (const table of ['page_history', 'database_deleted_properties', 'database_template_repeats'])
      assert.equal(f.db.sqlite.prepare(`SELECT count(*) AS count FROM ${table} WHERE page_id=?`).get(page.id)?.count, 0);

    const without = await duplicate(false, 'schema_only');
    assert.equal(without.status, 201, await without.clone().text());
    const emptyPage = await without.json() as Page;
    const empty = await (await f.req('owner', `/api/database/${emptyPage.id}`)).json() as DbData;
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(empty.views.map(({ rowOrder, ...view }) => view), full.views.map(({ rowOrder, ...view }) => view));
    assert.equal(empty.schema.properties.find(({ id }) => id === 'related')?.relation?.databaseId, emptyPage.id);
    assert.deepEqual(empty.templates?.[0].cells, { state: 'ready', related: [] });
    assert.equal(empty.defaultTemplateId, 'starter');
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM pages_meta WHERE parent_id=?').get(emptyPage.id)?.count, 0);
    assert.equal((await f.req('owner', `/api/pages/${emptyPage.id}`, 'DELETE')).status, 200);
    assert.equal((await duplicate(false, 'schema_only')).status, 409);
    assert.ok((await f.get()).rows[0].pageId === pageId);
  } finally {
    await f.close();
  }
});

test('duplicating a database copies its owned sources and saves independent views of linked sources', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const childId = crypto.randomUUID(), externalView = crypto.randomUUID(), extraView = crypto.randomUUID();
    const sourcePath = `/api/database/${childId}`;
    const external = await f.create('Shared research');
    assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: childId })).status, 201);
    assert.equal((await f.req('owner', `/api/pages/${childId}`, 'PUT', { title: 'Research notes' })).status, 200);
    assert.equal((await f.req('owner', `${f.endpoint}/linked-sources`, 'POST', { id: extraView, sourceId: childId, viewId: childId })).status, 200);
    assert.equal((await f.req('owner', `${f.endpoint}/linked-sources`, 'POST', { id: externalView, sourceId: external.id })).status, 200);
    await f.mutate({ type: 'property.add', property: {
      id: 'notes', type: 'relation', name: 'Notes', relation: { databaseId: childId },
    } });
    const mutateSource = (action: DbMutation, id: string = childId) => f.req('owner', `/api/database/${id}/mutate`, 'POST', action);
    assert.equal((await mutateSource({ type: 'property.add', property: {
      id: 'project', type: 'relation', name: 'Project', relation: { databaseId: f.page.id },
    } })).status, 200);
    const saveRow = (id: string, title: string, databaseId: string) => {
      const now = new Date().toISOString();
      return mutateSource({ type: 'row.add', row: { id, cells: { title }, createdAt: now, updatedAt: now } }, databaseId);
    };
    assert.equal((await saveRow('note', 'Original note', childId)).status, 200);
    assert.equal((await saveRow('shared', 'Shared source row', external.id)).status, 200);
    await f.addRow('project', 'Original project');
    await f.mutate({ type: 'row.update', id: 'project', cells: { notes: ['note'] } });
    assert.equal((await mutateSource({ type: 'row.update', id: 'note', cells: { project: ['project'] } })).status, 200);
    const { pageId } = await (await f.req('owner', `${sourcePath}/row/note/page`)).json() as { pageId: string };
    const content = templateBody('The note body');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    const editable = `/api/database/linked/${externalView}`;
    const existing = await (await f.req('owner', editable)).json() as { data: DbData; viewRevision: string };
    assert.equal((await f.req('owner', editable, 'PATCH', {
      viewRevision: existing.viewRevision, view: { ...existing.data.views[0], name: 'Shared filtered view',
        filters: [{ id: 'defined', propertyId: 'title', operator: 'is_not_empty' }] },
    })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission: 'view' })).status, 200);
    const duplicate = (withContent: boolean) => f.req('owner', `${f.endpoint}/duplicate`, 'POST', { withContent, requestId: crypto.randomUUID() });
    const readDatabase = async (id: string) => (await (await f.req('owner', `/api/database/${id}`)).json()) as DbData;
    let changedDuringCopy = false;
    f.db.batch = async (statements) => {
      if (!changedDuringCopy && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('duplicate_view_changed'))) {
        changedDuringCopy = true;
        f.db.sqlite.prepare("UPDATE linked_database_views SET view_json=json_set(view_json,'$.name',?) WHERE id=?")
          .run('Renamed during duplication', externalView);
      }
      return batch(statements);
    };
    for (const withContent of [true, false]) {
      const response = await duplicate(withContent);
      assert.equal(response.status, 201, await response.clone().text());
      const copy = await response.json() as Page;
      const path = `/api/database/${copy.id}`;
      const { views } = await (await f.req('owner', `${path}/linked-sources`)).json() as { views: DatabaseSourceView[] };
      assert.equal(views.length, 3);
      const clonedSource = views[0]!.sourceId!;
      assert.ok(clonedSource && clonedSource !== childId);
      assert.deepEqual(views.map(({ sourceId, owned }) => [sourceId, owned ?? false]),
        [[clonedSource, true], [clonedSource, true], [external.id, false]]);
      assert.equal(views[0]?.sourceTitle, 'Research notes');
      assert.equal(views[2]?.view?.name, 'Renamed during duplication');
      const originalViewIds = new Set<string>([childId, extraView, externalView]);
      assert.equal(views.some(({ id }) => originalViewIds.has(id)), false);
      assert.equal((await f.req('member', `/api/database/${clonedSource}`)).status, 403);
      assert.equal((await f.req('owner', `/api/pages/${copy.id}/sharing/people`, 'POST',
        { email: 'member@example.test', permission: 'view' })).status, 200);
      assert.equal((await f.req('member', `/api/database/${clonedSource}`)).status, 200);
      assert.equal((await f.req('member', `/api/database/linked/${views[2]!.id}`)).status, 403);
      const [rootData, childData] = await Promise.all([readDatabase(copy.id), readDatabase(clonedSource)]);
      assert.equal(rootData.schema.properties.find(({ id }) => id === 'notes')?.relation?.databaseId, clonedSource);
      assert.equal(childData.schema.properties.find(({ id }) => id === 'project')?.relation?.databaseId, copy.id);
      assert.equal(rootData.rows.length, Number(withContent));
      assert.equal(childData.rows.length, Number(withContent));
      const shared = await (await f.req('owner', `/api/database/linked/${views[2]!.id}`)).json() as { data: DbData };
      assert.equal(shared.data.rows[0]?.cells.title, 'Shared source row');
      assert.equal(shared.data.views[0]?.filters[0]?.id, 'defined');
      if (withContent) {
        assert.equal(f.db.sqlite.prepare("SELECT count(*) AS count FROM pages_meta WHERE title='Projects (1)'").get()?.count, 1);
        assert.deepEqual(rootData.rows[0]?.cells.notes, ['note']);
        assert.deepEqual(childData.rows[0]?.cells.project, ['project']);
        const rowPageId = childData.rows[0]?.pageId;
        assert.ok(rowPageId && rowPageId !== pageId);
        const page = await (await f.req('owner', `/api/pages/${rowPageId}`)).json() as { content: string };
        assert.equal(page.content, content);
        assert.equal((await mutateSource({ type: 'row.update', id: 'note', cells: { title: 'Changed only in copy' } }, clonedSource)).status, 200);
        assert.equal((await readDatabase(clonedSource)).rows[0]?.cells.title, 'Changed only in copy');
      }
    }
    assert.equal((await readDatabase(childId)).rows[0]?.cells.title, 'Original note');
    assert.equal((await readDatabase(f.page.id)).rows[0]?.cells.title, 'Original project');
    assert.equal(changedDuringCopy, true);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('duplicate database checks the parent and rejects missing embedded view references without committing a partial page', async () => {
  const f = await fixture();
  try {
    const parent = await f.create('Parent', 'doc');
    const headers = { 'X-Workspace-Id': f.workspace.id };
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const source = await (await f.req('owner', '/api/pages', 'POST', {
      title: 'Nested source', type: 'database', parentId: parent.id,
    }, headers)).json() as Page;
    assert.equal(source.parentId, parent.id);
    const api = `/api/database/${source.id}`;
    const duplicate = (withContent: boolean, requestId: string, actor = 'owner') =>
      f.req(actor, `${api}/duplicate`, 'POST', { withContent, requestId }, headers);
    assert.equal((await f.req('owner', `/api/pages/${source.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    assert.equal((await duplicate(false, 'denied_parent', 'member')).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${parent.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    const asEditor = await duplicate(false, 'allowed_parent', 'member');
    assert.equal(asEditor.status, 201, await asEditor.clone().text());
    const copied = await asEditor.json() as Page;
    assert.equal(copied.parentId, parent.id);
    assert.equal(copied.ownerId, parent.ownerId);
    assert.equal((await f.req('owner', `${api}/mutate`, 'POST', {
      type: 'property.add', property: { id: 'private_relation', type: 'relation', name: 'Private', relation: { databaseId: f.page.id } },
    } satisfies DbMutation)).status, 200);
    assert.equal((await duplicate(false, 'inaccessible_relation', 'member')).status, 403);

    const now = new Date().toISOString();
    assert.equal((await f.req('owner', `${api}/mutate`, 'POST', {
      type: 'row.add', row: { id: 'row', cells: { title: 'Row' }, createdAt: now, updatedAt: now },
    })).status, 200);
    const { pageId } = await (await f.req('owner', `${api}/row/row/page`)).json() as { pageId: string };
    const allowedView = (await f.get()).views[0];
    const linkId = crypto.randomUUID();
    assert.equal((await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id: linkId, pageId, view: { ...allowedView, id: linkId },
    })).status, 200);
    f.db.sqlite.prepare('DELETE FROM linked_database_views WHERE id=?').run(linkId);
    const count = () => f.db.sqlite.prepare('SELECT count(*) AS count FROM pages_meta WHERE parent_id=?').get(parent.id)?.count;
    const before = count();
    assert.equal((await duplicate(true, 'embedded')).status, 409);
    assert.equal(count(), before);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_duplicate_requests WHERE source_id=? AND request_id=?')
      .get(source.id, 'embedded'), undefined);
    const without = await duplicate(false, 'embedded');
    assert.equal(without.status, 201, await without.clone().text());
    assert.equal(count(), Number(before) + 1);
  } finally {
    await f.close();
  }
});

test('duplicating a database copies nested row documents and keeps inline database layouts empty', async () => {
  const f = await fixture();
  try {
    const headers = { 'X-Workspace-Id': f.workspace.id };
    await f.addRow('row', 'Parent row');
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/row/page`)).json() as { pageId: string };
    const create = async (title: string, parentId: string) => {
      const response = await f.req('owner', '/api/pages', 'POST', { title, parentId }, headers);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<Page>;
    };
    const child = await create('Subpage', pageId);
    const deeper = await create('Another level', child.id);
    const childBody = templateBody('Subpage content');
    const deepBody = templateBody('Deeper content');
    assert.equal((await f.req('owner', `/api/pages/${child.id}/content`, 'PUT', { content: childBody }, headers)).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${deeper.id}/content`, 'PUT', { content: deepBody }, headers)).status, 200);
    const rowBody = JSON.stringify([
      { id: 'child', type: 'paragraph', props: {}, children: [], content: [{ type: 'mention', mentionType: 'page', id: child.id, name: 'Subpage' }] },
      { id: 'nested-table', type: 'paragraph', props: {}, children: [], content: [] },
    ]);
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: rowBody }, headers)).status, 200);
    const databaseId = crypto.randomUUID();
    const embedded = await f.req('owner', `/api/pages/${pageId}/database-block`, 'POST',
      { id: databaseId, anchorId: 'nested-table', mode: 'inline' }, headers);
    assert.equal(embedded.status, 200, await embedded.clone().text());
    const databasePath = `/api/database/${databaseId}`;
    const now = new Date().toISOString();
    assert.equal((await f.req('owner', databasePath + '/mutate', 'POST',
      { type: 'property.add', property: { id: 'inner', type: 'text', name: 'Inner notes' } }, headers)).status, 200);
    assert.equal((await f.req('owner', databasePath + '/mutate', 'POST',
      { type: 'row.add', row: { id: 'inner', cells: { title: 'Nested row' }, createdAt: now, updatedAt: now } }, headers)).status, 200);
    const externalView = crypto.randomUUID(), external = await f.create('Shared reference');
    const externalData = await (await f.req('owner', `/api/database/${external.id}`, 'GET', undefined, headers)).json() as DbData;
    assert.equal((await f.req('owner', `/api/database/${external.id}/linked`, 'POST',
      { id: externalView, pageId, view: { ...externalData.views[0], id: externalView } }, headers)).status, 200);
    const duplicate = (withContent: boolean) => f.req('owner', `${f.endpoint}/duplicate`, 'POST',
      { withContent, requestId: crypto.randomUUID() }, headers);
    const result = await duplicate(true);
    assert.equal(result.status, 201, await result.clone().text());
    const copy = await result.json() as Page;
    const getDatabase = async (id: string) => (await (await f.req('owner', `/api/database/${id}`, 'GET', undefined, headers)).json()) as DbData;
    const getPage = async (id: string) => (await (await f.req('owner', `/api/pages/${id}`, 'GET', undefined, headers)).json()) as Page & { content: string };
    const rowCopyId = (await getDatabase(copy.id)).rows[0]?.pageId;
    assert.ok(rowCopyId && rowCopyId !== pageId);
    const rowCopy = await getPage(rowCopyId);
    const blocks = JSON.parse(rowCopy.content) as { type: string; props: { linkedViewId?: string }; content: Array<{ id: string }> }[];
    const childCopyId = blocks.find(({ content }) => content[0]?.id)?.content[0]?.id;
    assert.ok(childCopyId && childCopyId !== child.id);
    const childCopy = await getPage(childCopyId);
    assert.equal(childCopy.parentId, rowCopyId);
    assert.equal(childCopy.content, childBody);
    const deeperCopy = f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE parent_id=?').get(childCopyId)?.id;
    assert.equal(typeof deeperCopy, 'string');
    assert.equal((await getPage(String(deeperCopy))).content, deepBody);
    const copiedLinks = blocks.flatMap(({ props }) => props.linkedViewId ? [props.linkedViewId] : []);
    assert.equal(copiedLinks.length, 2);
    assert.notEqual(copiedLinks[0], databaseId);
    assert.notEqual(copiedLinks[1], externalView);
    const embeddedResponse = await f.req('owner', `/api/database/linked/${copiedLinks[0]}`, 'GET', undefined, headers);
    assert.equal(embeddedResponse.status, 200);
    const copiedEmbedded = await embeddedResponse.json() as { sourceId: string; data: DbData };
    assert.notEqual(copiedEmbedded.sourceId, databaseId);
    assert.deepEqual(copiedEmbedded.data.rows, []);
    assert.equal(copiedEmbedded.data.schema.properties.some(({ id }) => id === 'inner'), true);
    assert.equal((await getPage(copiedEmbedded.sourceId)).parentId, rowCopyId);
    assert.equal((await getDatabase(databaseId)).rows[0]?.cells.title, 'Nested row');
    const linked = await (await f.req('owner', `/api/database/linked/${copiedLinks[1]}`, 'GET', undefined, headers)).json() as { sourceId: string };
    assert.equal(linked.sourceId, external.id);
    const withoutContent = await duplicate(false);
    assert.equal(withoutContent.status, 201, await withoutContent.clone().text());
    assert.deepEqual((await getDatabase((await withoutContent.json() as Page).id)).rows, []);
  } finally { await f.close(); }
});

test('linked table property operations update the source schema and only the targeted linked placement', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Linked tables', 'doc');
    await f.mutate({ type: 'property.add', property: { id: 'state', name: 'State', type: 'select', options: [
      { id: 'ready', name: 'Ready', color: 'green' },
    ] } });
    await f.mutate({ type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' } });
    await f.addRow('filled', 'Filled', { state: 'ready', amount: 9 });
    await f.mutate({ type: 'template.add', template: {
      id: 'fixture', name: 'Template', content: '', cells: { state: 'ready' },
    } });
    const source = await f.mutate({ type: 'view.update', id: 'default', patch: {
      propertyOrder: ['title', 'amount', 'state'], widths: { state: 111 }, frozenThrough: 'state',
    } });
    const linkedId = crypto.randomUUID(), secondId = crypto.randomUUID();
    for (const view of [
      { ...source.views[0], id: linkedId, propertyOrder: ['title', 'state', 'amount'], widths: { state: 333, amount: 414 } },
      { ...source.views[0], id: secondId, widths: { state: 222 } },
    ]) {
      const response = await f.req('owner', `${f.endpoint}/linked`, 'POST', { id: view.id, pageId: target.id, view });
      assert.equal(response.status, 200, await response.clone().text());
    }
    const endpoint = `/api/database/linked/${linkedId}`;
    const linked = async (id = linkedId) => {
      const response = await f.req('owner', `/api/database/linked/${id}`);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { data: DbData; viewRevision: string };
    };
    const submit = (viewRevision: string, operation: DbLinkedPropertyOperation) =>
      f.req('owner', `${endpoint}/properties`, 'POST', { viewRevision, operation });
    const initial = await linked();
    const duplicate: DbLinkedPropertyOperation = { type: 'property.duplicate', id: 'state', newId: 'state_copy' };
    const duplicated = await submit(initial.viewRevision, duplicate);
    assert.equal(duplicated.status, 200, await duplicated.clone().text());
    const duplicateResult = await duplicated.json() as { propertyId: string; revision: number; viewRevision: string };
    assert.equal(duplicateResult.propertyId, 'state_copy');
    const [afterDuplicate] = (await linked()).data.views;
    assert.deepEqual(afterDuplicate.propertyOrder, ['title', 'state', 'state_copy', 'amount']);
    assert.equal(afterDuplicate.widths.state_copy, 333);
    assert.equal(afterDuplicate.frozenThrough, 'state_copy');

    const insert: DbLinkedPropertyOperation = {
      type: 'property.add', property: { id: 'inserted', name: 'Inserted', type: 'text' }, anchorId: 'state', side: 'left',
    };
    const inserted = await submit(duplicateResult.viewRevision, insert);
    assert.equal(inserted.status, 200, await inserted.clone().text());
    const afterInsert = await linked();
    assert.deepEqual(afterInsert.data.views[0].propertyOrder, ['title', 'inserted', 'state', 'state_copy', 'amount']);
    assert.equal(afterInsert.data.views[0].widths.inserted, undefined);
    assert.equal(afterInsert.data.views[0].frozenThrough, 'state');
    const replay = await submit(initial.viewRevision, duplicate);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.deepEqual(await replay.json(), {
      propertyId: 'state_copy', revision: afterInsert.data.revision, viewRevision: afterInsert.viewRevision,
    });

    const append: DbLinkedPropertyOperation = { type: 'property.add', property: { id: 'appended', name: 'Appended', type: 'text' } };
    assert.equal((await submit(initial.viewRevision, append)).status, 409);
    assert.equal((await f.get()).schema.properties.some(({ id }) => id === 'appended'), false);
    const appended = await submit(afterInsert.viewRevision, append);
    assert.equal(appended.status, 200, await appended.clone().text());
    assert.equal((await linked()).data.views[0].propertyOrder.at(-1), 'appended');
    const result = await f.get();
    assert.deepEqual(result.views[0].propertyOrder, ['title', 'amount', 'state', 'state_copy', 'inserted', 'appended']);
    assert.deepEqual(result.views[0].widths, { state: 111 });
    assert.equal(result.views[0].frozenThrough, 'state');
    const [otherView] = (await linked(secondId)).data.views;
    assert.deepEqual(otherView.propertyOrder, result.views[0].propertyOrder);
    assert.deepEqual(otherView.widths, { state: 222 });
    assert.deepEqual(result.schema.properties.find(({ id }) => id === 'state_copy'), {
      id: 'state_copy', name: 'State (1)', type: 'select', options: [{ id: 'ready', name: 'Ready', color: 'green' }],
    });
    assert.deepEqual(result.rows[0].cells, { title: 'Filled', state: 'ready', amount: 9 });
    assert.deepEqual(result.templates?.[0].cells, { state: 'ready' });

    await f.mutate({ type: 'property.delete', id: 'inserted' });
    const latest = await linked();
    assert.equal((await submit(latest.viewRevision, insert)).status, 409);
    assert.equal((await f.get()).schema.properties.some(({ id }) => id === 'inserted'), false);
    assert.equal((await linked()).viewRevision, latest.viewRevision);
  } finally {
    await f.close();
  }
});

test('linked property edits require both grants, honor the structure lock, and reject concurrent placement safely', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Linked table', 'doc');
    const source = await f.get();
    const id = crypto.randomUUID();
    const created = await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id, pageId: target.id, view: { ...source.views[0], id },
    });
    assert.equal(created.status, 200, await created.clone().text());
    const linked = `/api/database/linked/${id}`;
    const { viewRevision } = await (await f.req('owner', linked)).json() as { viewRevision: string };
    const operation: DbLinkedPropertyOperation = {
      type: 'property.add', property: { id: 'linked_column', name: 'Linked column', type: 'text' }, anchorId: 'title', side: 'right',
    };
    const submit = (actor: string, revision = viewRevision) => f.req(actor, `${linked}/properties`, 'POST', {
      viewRevision: revision, operation,
    });
    const grant = async (page: Page, permission: 'edit' | 'view', create = false) => {
      const people = `/api/pages/${page.id}/sharing/people`;
      const response = create
        ? await f.req('owner', people, 'POST', { email: 'member@example.test', permission })
        : await f.req('owner', `${people}/member`, 'PUT', { permission });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await grant(f.page, 'view', true);
    await grant(target, 'edit', true);
    assert.equal((await submit('member')).status, 403);
    await grant(f.page, 'edit');
    await grant(target, 'view');
    assert.equal((await submit('member')).status, 403);
    await grant(target, 'edit');
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await submit('member')).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    for (const page of [f.page, target]) {
      const shared = await f.req('owner', `/api/pages/${page.id}/sharing`, 'PUT', { access: 'link', permission: 'edit' });
      assert.equal(shared.status, 200, await shared.clone().text());
    }
    assert.equal((await f.req('other', linked)).status, 200);
    assert.equal((await submit('other')).status, 403);

    const before = await f.get();
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced) {
        raced = true;
        f.db.sqlite.prepare("UPDATE linked_database_views SET view_json=json_set(view_json,'$.name','Concurrent rename') WHERE id=?").run(id);
      }
      return batch(statements);
    };
    assert.equal((await submit('member')).status, 409);
    assert.equal(raced, true);
    f.db.batch = batch;
    assert.equal((await f.get()).revision, before.revision);
    assert.equal((await f.get()).schema.properties.some(({ id: propertyId }) => propertyId === 'linked_column'), false);
    const after = await (await f.req('member', linked)).json() as { data: DbData; viewRevision: string };
    assert.equal(after.data.views[0].name, 'Concurrent rename');
    assert.notEqual(after.viewRevision, viewRevision);
    const saved = await submit('member', after.viewRevision);
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal((await f.get()).schema.properties.at(-1)?.id, 'linked_column');
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('linked chart views append once and require access to both live pages', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Target', 'doc');
    await f.addRow('linked_row', 'Linked row');
    const initial = await f.get();
    const id = crypto.randomUUID();
    const view = { ...initial.views[0], id, name: 'Chart rows', chartSlices: [
      { category: { propertyId: 'title', keys: ['value:"Linked row"'] } },
    ] };
    const endpoint = `${f.endpoint}/linked`;
    const request = { id, pageId: target.id, view };
    for (const response of await Promise.all([
      f.req('owner', endpoint, 'POST', request),
      f.req('owner', endpoint, 'POST', request),
    ])) assert.equal(response.status, 200, await response.clone().text());
    const stored = (await (await f.req('owner', `/api/pages/${target.id}`)).json()) as { content: string };
    const blocks = JSON.parse(stored.content);
    assert.equal(blocks.filter((block: { type: string }) => block.type === 'linkedDatabase').length, 1);
    assert.deepEqual(blocks[0].props.linkedViewId, id);
    assert.equal(stored.content.includes('Linked row'), false);
    assert.deepEqual((await f.get()).views, initial.views);
    assert.equal((await f.req('owner', endpoint, 'POST', { ...request, view: { ...view, name: 'Conflict' } })).status, 409);
    assert.equal((await f.req('owner', endpoint, 'POST', { ...request, pageId: f.page.id })).status, 403);

    const live = `/api/database/linked/${id}`;
    await f.req('owner', `/api/pages/${target.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
    assert.equal((await f.req('member', live)).status, 403);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email: 'other@example.test', permission: 'view' });
    assert.equal((await f.req('other', live)).status, 404);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'view' });
    const resolved = await f.req('member', live);
    assert.equal(resolved.status, 200);
    const result = await resolved.json() as {
      sourceId: string; data: DbData; viewRevision: string; canConfigure: boolean;
    };
    assert.equal(result.sourceId, f.page.id);
    assert.equal(result.data.permission, 'view');
    assert.equal(result.canConfigure, true);
    assert.equal(result.data.views[0].id, id);
    assert.deepEqual(result.data.views[0].chartSlices, view.chartSlices);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const sorted = { ...result.data.views[0], sorts: [{ propertyId: 'title', direction: 'desc' as const }] };
    const updated = await f.req('member', live, 'PATCH', { view: sorted, viewRevision: result.viewRevision });
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.deepEqual((await f.get()).views[0].sorts, initial.views[0].sorts);
    assert.deepEqual((await f.get()).structureLock, {});
    const replay = await f.req('member', live, 'PATCH', { view: sorted, viewRevision: result.viewRevision });
    assert.equal(replay.status, 200);
    const conflict = await f.req('member', live, 'PATCH', {
      view: { ...sorted, name: 'Stale name' },
      viewRevision: result.viewRevision,
    });
    assert.equal(conflict.status, 409);
    await f.req('owner', `/api/pages/${target.id}/sharing/people`, 'POST', { email: 'other@example.test', permission: 'view' });
    const viewer = await (await f.req('other', live)).json() as { canConfigure: boolean; viewRevision: string };
    assert.equal(viewer.canConfigure, false);
    assert.equal((await f.req('other', live, 'PATCH', {
      view: { ...sorted, name: 'Forbidden' },
      viewRevision: viewer.viewRevision,
    })).status, 403);

    const secondId = crypto.randomUUID();
    const second = { id: secondId, pageId: target.id, view: { ...view, id: secondId } };
    assert.equal((await f.req('member', endpoint, 'POST', second)).status, 200);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people/member`, 'DELETE');
    assert.equal((await f.req('member', live)).status, 403);

    const publish = async () => {
      const published = await f.req('owner', `/api/hosting/pages/${target.id}/publication`, 'PUT', {
        title: target.title, content: stored.content,
      });
      assert.equal(published.status, 200, await published.clone().text());
      const { publication } = await published.json() as { publication: { slug: string } };
      const response = await f.host.fetch(new Request(`http://localhost/api/public/${publication.slug}`));
      return await response.json() as { content: string };
    };
    const privateSource = await publish();
    assert.equal(privateSource.content.includes(id), false);
    assert.equal(privateSource.content.includes('Linked row'), false);
    await f.addRow('nonmatching', 'Excluded row');
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const publicSource = await publish();
    assert.equal(publicSource.content.includes(id), false);
    const snapshot = JSON.parse(JSON.parse(publicSource.content)[0].props.linkedSnapshot) as DbData;
    assert.deepEqual(snapshot.rows.map((row) => row.id), ['linked_row']);

    const legacy = await f.create('Legacy', 'doc');
    const legacyContent = '# Headline\n\nSaved markdown';
    await f.req('owner', `/api/pages/${legacy.id}/content`, 'PUT', { content: legacyContent });
    const inEditorId = crypto.randomUUID();
    const inEditor = { id: inEditorId, pageId: legacy.id, view: { ...initial.views[0], id: inEditorId }, insertInEditor: true };
    assert.equal((await f.req('owner', endpoint, 'POST', inEditor)).status, 200);
    assert.equal((await f.req('owner', endpoint, 'POST', inEditor)).status, 200);
    assert.equal((await f.req('owner', `/api/database/linked/${inEditorId}`)).status, 404);
    const draft = await (await f.req('owner', `/api/pages/${legacy.id}`)).json() as { content: string };
    assert.equal(draft.content, legacyContent);
    f.host.bindings.APPEND_LINKED_DATABASE_VIEW = undefined;
    const edgeId = crypto.randomUUID();
    const edge = await f.req('owner', endpoint, 'POST', {
      id: edgeId, pageId: legacy.id, view: { ...view, id: edgeId },
    });
    assert.equal(edge.status, 200, await edge.clone().text());
    const edgeContent = (await (await f.req('owner', `/api/pages/${legacy.id}`)).json()) as { content: string };
    assert.deepEqual(JSON.parse(edgeContent.content).map((block: { type: string }) => block.type),
      ['heading', 'paragraph', 'paragraph', 'linkedDatabase', 'paragraph']);
    assert.match(edgeContent.content, /Headline/);
    assert.match(edgeContent.content, /Saved markdown/);
  } finally {
    await f.close();
  }
});

test('granular mutations merge concurrent rows/cells, reject stale replacement and preserve view/schema invariants', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'cost', name: 'Cost', type: 'number' },
    });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await Promise.all([f.addRow('a'), f.addRow('b')]);
    await Promise.all([
      f.mutate({ type: 'row.update', id: 'a', cells: { cost: 12 } }),
      f.mutate({ type: 'row.update', id: 'a', cells: { note: 'parallel' } }),
    ]);
    const data = await f.get();
    const a = data.rows.find((row) => row.id === 'a')!;
    assert.equal(a.cells.cost, 12);
    assert.equal(a.cells.note, 'parallel');
    assert.equal(data.rows.length, 2);
    await f.mutate({ type: 'row.update', id: 'b', cells: { note: 'newer' } });
    assert.equal((await f.req('owner', f.endpoint, 'PUT', data)).status, 409);
    assert.equal((await f.get()).rows.find((row) => row.id === 'b')!.cells.note, 'newer');
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.delete',
          id: 'title',
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'row.update',
          id: 'a',
          cells: { cost: 'NaN' },
        })
      ).status,
      400,
    );
    const board = {
      id: 'board',
      name: 'Board',
      type: 'board' as const,
      filters: [{ id: 'positive', propertyId: 'cost', operator: 'gt' as const, value: 0 }],
      filterMode: 'and' as const,
      sorts: [{ propertyId: 'cost', direction: 'desc' as const }],
      hiddenProperties: ['note'],
      propertyOrder: ['title', 'cost', 'note'],
      widths: { title: 300 },
      groupBy: 'note',
    };
    await f.mutate({ type: 'view.add', view: board });
    assert.deepEqual(
      (await f.get()).views.find((view) => view.id === 'board'),
      board,
    );
    const before = (await f.get()).revision;
    await f.addRow('retry', 'retry');
    const once = (await f.get()).revision;
    await f.addRow('retry', 'retry');
    assert.equal((await f.get()).revision, once);
    assert.equal(once, before + 1);
    assert.ok(
      Number(
        f.db.sqlite
          .prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?')
          .get(f.page.id)!.n,
      ) > 0,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT dirty FROM page_search_text WHERE page_id=?').get(f.page.id)!
        .dirty,
      1,
    );
  } finally {
    await f.close();
  }
});

test('formulas and relation rollups use only accessible databases in the same workspace', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Private related');
    const targetEndpoint = `/api/database/${target.id}/mutate`;
    const remoteMutation = async (action: DbMutation) => {
      const response = await f.req('owner', targetEndpoint, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await remoteMutation({
      type: 'property.add',
      property: { id: 'amount', name: 'Amount', type: 'number' },
    });
    await remoteMutation({
      type: 'row.add',
      row: {
        id: 'remote',
        cells: { title: 'Secret target label', amount: 21 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    await f.mutate({
      type: 'property.add',
      property: { id: 'cost', name: 'Cost', type: 'number' },
    });
    await f.mutate({
      type: 'property.add',
      property: { id: 'double', name: 'Double', type: 'formula', formula: 'prop("Cost") * 2' },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'related',
        name: 'Related',
        type: 'relation',
        relation: { databaseId: target.id },
      },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        rollup: { relationPropertyId: 'related', propertyId: 'amount', aggregation: 'sum' },
      },
    });
    await f.addRow('local', 'Local', { cost: 3 });
    const result = await f.mutate({
      type: 'row.update',
      id: 'local',
      cells: { related: ['remote'] },
    });
    assert.equal(result.computed?.local?.double, 6);
    assert.equal(result.computed?.local?.total, 21);
    assert.equal(result.relationOptions?.related?.[0]?.title, 'Secret target label');
    await f.mutate({
      type: 'property.add',
      property: { id: 'relationMetric', name: 'Relation metric', type: 'formula', formula: 'prop("Total") + 1' },
    });
    const chartScope = { propertyId: 'relationMetric', keys: ['value:22'] };
    await f.mutate({ type: 'view.update', id: result.defaultViewId, patch: {
      type: 'chart',
      chart: { categoryProperty: 'relationMetric', hiddenCategories: chartScope },
    } });
    await f.mutate({ type: 'view.add', view: {
      ...result.views[0],
      id: 'drilldown',
      name: 'Chart rows',
      chartSlices: [{ category: chartScope }],
    } });
    assert.deepEqual((await f.get()).views[0].chart?.hiddenCategories, chartScope);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'row.update',
          id: 'local',
          cells: { related: ['missing'] },
        })
      ).status,
      400,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    const member = await f.get('member');
    assert.equal(member.relationOptions?.related, undefined);
    assert.equal(JSON.stringify(member).includes('Secret target label'), false);
    assert.equal(JSON.stringify(member).includes('"total":21'), false);
    assert.deepEqual(member.views[0].chart?.hiddenCategories?.keys, []);
    assert.deepEqual(member.views.find((view) => view.id === 'drilldown')?.chartSlices?.[0]?.category?.keys, []);
    const memberPage = await (await f.req('member', `/api/pages/${f.page.id}`)).json() as { content: string };
    assert.doesNotMatch(memberPage.content, /value:22/);
    const spaceB = (
      (await (await f.req('owner', '/api/workspaces', 'POST', { name: 'Other space' })).json()) as {
        workspace: Workspace;
      }
    ).workspace;
    const other = await f.create('Cross workspace', 'database', spaceB.id);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.add',
          property: {
            id: 'forbidden',
            name: 'Forbidden',
            type: 'relation',
            relation: { databaseId: other.id },
          },
        })
      ).status,
      403,
    );
  } finally {
    await f.close();
  }
});

test('nested relation rollups resolve an ACL-scoped graph and revoke transitive values immediately', async () => {
  const f = await fixture();
  try {
    const middle = await f.create('Middle'),
      leaf = await f.create('Private leaf');
    const mutate = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', `/api/database/${page.id}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    const row = (id: string, cells: Record<string, string | number | string[]>) => ({
      id,
      cells,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await mutate(leaf, {
      type: 'property.add',
      property: { id: 'amount', name: 'Amount', type: 'number' },
    });
    await mutate(leaf, {
      type: 'row.add',
      row: row('leaf_row', { title: 'TRANSITIVE PRIVATE LABEL', amount: 9876543.123 }),
    });
    await mutate(middle, {
      type: 'property.add',
      property: {
        id: 'leaf_link',
        name: 'Leaf',
        type: 'relation',
        relation: { databaseId: leaf.id },
      },
    });
    await mutate(middle, {
      type: 'property.add',
      property: {
        id: 'leaf_sum',
        name: 'Leaf sum',
        type: 'rollup',
        rollup: { relationPropertyId: 'leaf_link', propertyId: 'amount', aggregation: 'sum' },
      },
    });
    await mutate(middle, {
      type: 'row.add',
      row: row('middle_row', { title: 'Middle visible', leaf_link: ['leaf_row'] }),
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'middle_link',
        name: 'Middle',
        type: 'relation',
        relation: { databaseId: middle.id },
      },
    });
    await f.mutate({
      type: 'property.add',
      property: {
        id: 'nested_sum',
        name: 'Nested sum',
        type: 'rollup',
        rollup: { relationPropertyId: 'middle_link', propertyId: 'leaf_sum', aggregation: 'sum' },
      },
    });
    await f.addRow('graph_source', 'Source');
    await f.mutate({
      type: 'row.update',
      id: 'graph_source',
      cells: { middle_link: ['middle_row'] },
    });
    assert.equal((await f.get()).computed?.graph_source?.nested_sum, 9876543.123);
    for (const page of [f.page, middle])
      assert.equal(
        (
          await f.req('owner', `/api/pages/${page.id}/sharing/people`, 'POST', {
            email: 'member@example.test',
            permission: 'view',
          })
        ).status,
        200,
      );
    const hidden = await f.get('member');
    assert.equal(hidden.computed?.graph_source?.nested_sum, null);
    assert.ok(hidden.errors?.graph_source?.nested_sum);
    assert.equal(JSON.stringify(hidden).includes('9876543.123'), false);
    assert.equal(JSON.stringify(hidden).includes('TRANSITIVE PRIVATE LABEL'), false);
    assert.equal(
      (
        await f.req('owner', `/api/pages/${leaf.id}/sharing/people`, 'POST', {
          email: 'member@example.test',
          permission: 'view',
        })
      ).status,
      200,
    );
    assert.equal((await f.get('member')).computed?.graph_source?.nested_sum, 9876543.123);
    await f.req('owner', `/api/pages/${leaf.id}/sharing/people/member`, 'DELETE');
    assert.equal((await f.get('member')).computed?.graph_source?.nested_sum, null);
    // A harmless back edge must neither duplicate the root nor loop forever.
    await mutate(leaf, {
      type: 'property.add',
      property: { id: 'back', name: 'Back', type: 'relation', relation: { databaseId: f.page.id } },
    });
    assert.equal((await f.get()).computed?.graph_source?.nested_sum, 9876543.123);
  } finally {
    await f.close();
  }
});

test('lost-response retries acknowledge identical adds and absent deletes without accepting conflicting definitions', async () => {
  const f = await fixture();
  try {
    const property = { id: 'retry_property', name: 'Retry property', type: 'text' as const };
    const added = await f.mutate({ type: 'property.add', property });
    const retried = await f.mutate({ type: 'property.add', property });
    assert.equal(retried.revision, added.revision);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'property.add',
          property: { ...property, name: 'Conflicting' },
        })
      ).status,
      400,
    );
    const view = {
      id: 'retry_view',
      name: 'Retry view',
      type: 'table' as const,
      filters: [],
      filterMode: 'and' as const,
      sorts: [],
      hiddenProperties: [],
      propertyOrder: ['title', 'retry_property'],
      widths: {},
    };
    const viewAdded = await f.mutate({ type: 'view.add', view });
    assert.equal((await f.mutate({ type: 'view.add', view })).revision, viewAdded.revision);
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          type: 'view.add',
          view: { ...view, name: 'Conflicting' },
        })
      ).status,
      400,
    );
    const viewRemoved = await f.mutate({ type: 'view.delete', id: view.id });
    assert.equal(
      (await f.mutate({ type: 'view.delete', id: view.id })).revision,
      viewRemoved.revision,
    );
    const propertyRemoved = await f.mutate({ type: 'property.delete', id: property.id });
    assert.equal(
      (await f.mutate({ type: 'property.delete', id: property.id })).revision,
      propertyRemoved.revision,
    );
    await f.addRow('retry_delete', 'Delete once');
    const rowRemoved = await f.mutate({ type: 'row.delete', id: 'retry_delete' });
    const trashCount = f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM trash_meta').get()!.n;
    assert.equal(
      (await f.mutate({ type: 'row.delete', id: 'retry_delete' })).revision,
      rowRemoved.revision,
    );
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM trash_meta').get()!.n, trashCount);
  } finally {
    await f.close();
  }
});

test('granular option additions merge concurrent edits and retain option identities across retries and name collisions', async () => {
  const f = await fixture();
  try {
    for (const type of ['select', 'status', 'multi_select'] as const)
      await f.mutate({
        type: 'property.add',
        property: { id: type, name: type, type, options: [] },
      });
    await f.addRow('selected', 'Selected');
    const first = { id: 'first', name: 'First', color: 'blue' as const },
      second = { id: 'second', name: 'Second', color: 'green' as const };
    const before = (await f.get()).revision;
    await Promise.all(
      [first, second].map((option) =>
        f.mutate({ type: 'property.option.add', id: 'select', option }),
      ),
    );
    const merged = await f.get();
    assert.equal(merged.revision, before + 2);
    assert.deepEqual(
      merged.schema.properties
        .find((prop) => prop.id === 'select')!
        .options!.map((option) => option.id)
        .sort(),
      ['first', 'second'],
    );
    await f.mutate({ type: 'row.update', id: 'selected', cells: { select: first.id } });
    const selected = await f.get(),
      history = f.db.sqlite
        .prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?')
        .get(f.page.id)!.n;
    assert.equal(
      (await f.mutate({ type: 'property.option.add', id: 'select', option: first })).revision,
      selected.revision,
    );
    const collision = await f.mutate({
      type: 'property.option.add',
      id: 'select',
      option: { ...first, id: 'other_first', color: 'red' },
    });
    assert.equal(collision.revision, selected.revision);
    assert.deepEqual(
      collision.schema.properties
        .find((prop) => prop.id === 'select')!
        .options!.find((option) => option.name === first.name),
      first,
    );
    assert.equal(collision.rows.find((row) => row.id === 'selected')!.cells.select, first.id);
    assert.equal(
      f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM page_history WHERE page_id=?').get(f.page.id)!
        .n,
      history,
    );
    for (const type of ['status', 'multi_select'] as const) {
      const replies = await Promise.all(
        ['a', 'b'].map((id) =>
          f.mutate({
            type: 'property.option.add',
            id: type,
            option: { id, name: 'Same name', color: 'gray' },
          }),
        ),
      );
      const options = (await f.get()).schema.properties.find((prop) => prop.id === type)!.options!;
      assert.equal(options.length, 1);
      assert.ok(
        replies.every(
          (data) =>
            data.schema.properties.find((prop) => prop.id === type)!.options![0]!.id ===
            options[0]!.id,
        ),
      );
      const value = type === 'multi_select' ? [options[0]!.id] : options[0]!.id;
      assert.equal(
        (await f.mutate({ type: 'row.update', id: 'selected', cells: { [type]: value } })).rows
          .find((row) => row.id === 'selected')!
          .cells[type]?.toString(),
        value.toString(),
      );
    }
  } finally {
    await f.close();
  }
});

test('option mutation enforces editor access, strict definitions and the option limit without partial writes', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'tags', name: 'Tags', type: 'select', options: [] },
    });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const option = { id: 'valid', name: 'Valid', color: 'blue' as const },
      action = { type: 'property.option.add' as const, id: 'tags', option };
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'view',
    });
    for (const user of ['member', 'other'])
      assert.equal((await f.req(user, f.endpoint + '/mutate', 'POST', action)).status, 403);
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    await f.mutate(action, 'member');
    const stored = f.db.sqlite
      .prepare('SELECT content FROM page_content WHERE page_id=?')
      .get(f.page.id)!.content;
    for (const invalid of [
      { ...action, id: 'missing' },
      { ...action, id: 'title' },
      { ...action, id: 'note' },
      { ...action, option: null },
      { ...action, option: 'legacy' },
      { ...action, option: { ...option, id: '__proto__' } },
      { ...action, option: { ...option, name: ' ' } },
      { ...action, option: { ...option, name: 'x'.repeat(201) } },
      { ...action, option: { ...option, color: 'invalid' } },
      { ...action, option: { ...option, color: null } },
      { ...action, option: { id: 'new', name: 'Missing color' } },
      { ...action, option: { ...option, name: 'Conflicting ID' } },
      { ...action, option: { ...option, color: 'red' } },
    ]) {
      assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
      assert.equal(
        f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(f.page.id)!
          .content,
        stored,
      );
    }
    const options = Array.from({ length: 200 }, (_, index) => ({
      id: `option_${index}`,
      name: `Option ${index}`,
      color: 'gray' as const,
    }));
    await f.mutate({ type: 'property.update', id: 'tags', patch: { options } });
    const full = await f.get();
    assert.equal(
      (
        await f.req('owner', f.endpoint + '/mutate', 'POST', {
          ...action,
          option: { ...option, id: 'overflow' },
        })
      ).status,
      400,
    );
    assert.equal((await f.get()).revision, full.revision);
    assert.equal((await f.mutate({ ...action, option: options[0]! })).revision, full.revision);
    assert.equal(
      (await f.mutate({ ...action, option: { ...options[0]!, id: 'duplicate_name' } })).revision,
      full.revision,
    );
    // Downgrades take effect on the same granular endpoint before it writes.
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'comment',
    });
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', action)).status, 403);
  } finally {
    await f.close();
  }
});

test('granular column resizing merges concurrent columns, retries idempotently and rejects invalid targets or widths', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    const initial = await f.get(),
      viewId = initial.defaultViewId;
    await Promise.all([
      f.mutate({ type: 'view.column.resize', id: viewId, propertyId: 'title', width: 320 }),
      f.mutate({ type: 'view.column.resize', id: viewId, propertyId: 'note', width: 245.5 }),
    ]);
    const resized = await f.get();
    assert.equal(resized.revision, initial.revision + 2);
    assert.deepEqual(resized.views.find((view) => view.id === viewId)!.widths, {
      title: 320,
      note: 245.5,
    });
    const action = {
      type: 'view.column.resize' as const,
      id: viewId,
      propertyId: 'title',
      width: 320,
    };
    assert.equal((await f.mutate(action)).revision, resized.revision);
    for (const invalid of [
      { ...action, id: 'missing' },
      { ...action, propertyId: 'missing' },
      { ...action, propertyId: '__proto__' },
      ...[null, '320', 59, 1601].map((width) => ({ ...action, width })),
    ])
      assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', invalid)).status, 400);
    for (const width of [NaN, Infinity, -Infinity])
      assert.throws(() => applyDatabaseMutation(resized, { ...action, width }));
    assert.equal((await f.get()).revision, resized.revision);
    await f.mutate({ ...action, width: 60 });
    assert.equal(
      (await f.mutate({ ...action, width: 1600 })).views.find((view) => view.id === viewId)!.widths
        .title,
      1600,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'view',
    });
    assert.equal((await f.req('member', f.endpoint + '/mutate', 'POST', action)).status, 403);
  } finally {
    await f.close();
  }
});

test('timeline ordering and column operations are view-local, atomic and validated', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'price', type: 'number', name: 'Price' } });
    await f.addRow('first', 'First', { price: 25 });
    await f.addRow('second', 'Second', { price: 50 });
    const initial = await f.get();
    const id = 'timeline';
    await f.mutate({
      type: 'view.add',
      view: {
        ...initial.views[0]!,
        id,
        name: 'Timeline',
        type: 'timeline',
        timelineColumns: [
          { propertyId: 'title', visible: true },
          { propertyId: 'price', visible: true },
        ],
      },
    });
    const move = { type: 'view.row.move', id, rowId: 'second', beforeId: 'first' } as const;
    const calculate = {
      type: 'view.timeline.column.aggregate', id, propertyId: 'price', aggregation: 'sum',
    } as const;
    await Promise.all([f.mutate(move), f.mutate(calculate)]);
    const getTimeline = (data: DbData) => data.views.find((entry) => entry.id === id)!;
    const saved = await f.get();
    assert.deepEqual(saved.rows.map((row) => row.id), ['first', 'second']);
    assert.deepEqual(getTimeline(saved).rowOrder, ['second', 'first']);
    assert.equal(getTimeline(saved).timelineColumns?.[1]?.aggregation, 'sum');
    assert.equal((await f.mutate(move)).revision, saved.revision);
    await f.mutate({ type: 'view.update', id, patch: { sorts: [{ propertyId: 'price', direction: 'asc' }] } });
    const sorted = await f.get();
    assert.equal((await f.req('owner', f.endpoint + '/mutate', 'POST', move)).status, 400);
    assert.equal((await f.get()).revision, sorted.revision);
    await f.mutate({ type: 'row.delete', id: 'second' });
    await f.mutate({ type: 'property.delete', id: 'price' });
    const cleaned = getTimeline(await f.get());
    assert.deepEqual(cleaned.rowOrder, ['first']);
    assert.deepEqual(cleaned.timelineColumns, [{ propertyId: 'title', visible: true }]);
  } finally {
    await f.close();
  }
});

test('chart settings merge per field and reject invalid axis properties and calculations', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'amount', name: 'Amount', type: 'number' } });
    await f.mutate({ type: 'property.add', property: { id: 'date', name: 'Date', type: 'date' } });
    await f.mutate({ type: 'property.add', property: { id: 'file', name: 'Files', type: 'file' } });
    const initial = await f.get(), id = initial.defaultViewId;
    await f.mutate({
      type: 'view.update',
      id,
      patch: { type: 'chart', chart: {
        kind: 'line', valueProperty: 'amount', categoryProperty: 'date', aggregation: 'sum',
      } },
    });
    await Promise.all([
      f.mutate({ type: 'view.update', id, patch: { chart: { dateBucket: 'week' } } }),
      f.mutate({ type: 'view.update', id, patch: { chart: { showGrid: false, height: 'large', smoothLine: true } } }),
    ]);
    const saved = await f.get();
    assert.deepEqual(saved.views[0]?.chart, {
      kind: 'line', aggregation: 'sum', dateBucket: 'week',
      showGrid: false, categoryProperty: 'date', valueProperty: 'amount',
      height: 'large', smoothLine: true,
    });
    for (const chart of [
      { kind: 'scatter' },
      { height: 'auto' },
      { donutLabels: 'frequency' },
      { gradientArea: 'yes' },
      { categoryProperty: 'file' },
      { seriesProperty: 'amount' },
      { valueProperty: 'date', aggregation: 'sum' },
    ]) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', {
        type: 'view.update', id, patch: { chart },
      });
      assert.equal(response.status, 400);
    }
    assert.equal((await f.get()).revision, saved.revision);
    await f.mutate({ type: 'property.delete', id: 'amount' });
    const updated = (await f.get()).views[0]?.chart;
    assert.equal(updated?.valueProperty, undefined);
    assert.equal(updated?.aggregation, undefined);
    assert.equal(updated?.categoryProperty, 'date');
  } finally {
    await f.close();
  }
});

test('chart group visibility merges concurrent keys and validates axis changes and saved row constraints', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add',
      property: { id: 'stage', name: 'Stage', type: 'status', options: [
        { id: 'active', name: 'Active', color: 'blue' },
        { id: 'done', name: 'Done', color: 'green' },
      ] },
    });
    const current = await f.get();
    const original = current.views[0];
    const id = original.id;
    await f.mutate({ type: 'view.update', id, patch: { type: 'chart', chart: { categoryProperty: 'stage' } } });
    const toggle = (key: string, hidden: boolean): DbMutation => ({
      type: 'view.chart.group.visibility', id, axis: 'category', propertyId: 'stage', key, hidden,
    });
    await Promise.all([
      f.mutate(toggle('value:"active"', true)),
      f.mutate(toggle('value:"done"', true)),
      f.mutate({ type: 'view.update', id, patch: { chart: { height: 'large' } } }),
    ]);
    const saved = await f.get();
    assert.deepEqual(saved.views[0].chart?.hiddenCategories, {
      propertyId: 'stage',
      keys: ['value:"active"', 'value:"done"'],
    });
    assert.equal(saved.views[0].chart?.height, 'large');
    assert.equal((await f.mutate(toggle('value:"done"', true))).revision, saved.revision);
    const reveal = await f.mutate(toggle('value:"done"', false));
    assert.deepEqual(reveal.views[0].chart?.hiddenCategories?.keys, ['value:"active"']);
    const invalid = await f.req('owner', f.endpoint + '/mutate', 'POST', toggle('value:[]', true));
    assert.equal(invalid.status, 400);
    await f.mutate({
      type: 'view.update', id, patch: { chart: { categoryProperty: 'title' } },
    });
    const stale = await f.req('owner', f.endpoint + '/mutate', 'POST', toggle('value:"done"', true));
    assert.equal(stale.status, 400);
    const drilldown: DbMutation = { type: 'view.add', view: {
      ...original, id: 'drilldown', name: 'Chart rows', type: 'table',
      chartSlices: [{
        category: { propertyId: 'stage', keys: ['value:"done"'] },
      }],
    } };
    const created = await f.mutate(drilldown);
    assert.equal((await f.mutate(drilldown)).revision, created.revision);
    await f.mutate({ type: 'property.delete', id: 'stage' });
    const final = await f.get();
    assert.equal(final.views[0].chart?.hiddenCategories, undefined);
    assert.deepEqual(final.views.find((view) => view.id === 'drilldown')?.chartSlices, [{ empty: true }]);
  } finally {
    await f.close();
  }
});

test('new sub-item settings default to parents in native and linked views and preserve explicit choices', async () => {
  const f = await fixture();
  try {
    const initial = (await f.get()).views[0]!;
    await f.mutate({ type: 'view.add', view: { ...initial, id: 'explicit-all', subItemsFilter: 'all' } });
    await f.mutate({ type: 'view.add', view: { ...initial, id: 'existing-flat', subItemsDisplay: 'flat' } });
    const host = await f.create('Linked host');
    const doc = await f.create('Linked document', 'doc');
    const hosted = async (viewId?: string) => {
      const id = crypto.randomUUID();
      const response = await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id, sourceId: f.page.id, viewId });
      assert.equal(response.status, 200, await response.clone().text());
      return id;
    };
    const documentView = async () => {
      const id = crypto.randomUUID();
      const response = await f.req('owner', `${f.endpoint}/linked`, 'POST', { id, pageId: doc.id, view: { ...initial, id } });
      assert.equal(response.status, 200, await response.clone().text());
      return id;
    };
    const linked = async (id: string) => {
      const response = await f.req('owner', `/api/database/linked/${id}`);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { data: DbData; viewRevision: string };
    };
    const unsetHost = await hosted(), explicitHost = await hosted(), unsetDoc = await documentView();
    const explicit = await linked(explicitHost);
    const changed = await f.req('owner', `/api/database/linked/${explicitHost}`, 'PATCH', {
      viewRevision: explicit.viewRevision, view: { ...explicit.data.views[0], subItemsFilter: 'children' },
    });
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.equal((await linked(unsetHost)).data.views[0]?.subItemsFilter, undefined);

    const enabled = await f.mutate({ type: 'view.update', id: initial.id, patch: {}, subItemsEnabled: true });
    assert.equal(enabled.views.find(({ id }) => id === initial.id)?.subItemsFilter, 'parents');
    assert.equal(enabled.views.find(({ id }) => id === 'explicit-all')?.subItemsFilter, 'all');
    const existingFlat = enabled.views.find(({ id }) => id === 'existing-flat');
    assert.equal(existingFlat?.subItemsDisplay, 'flat');
    assert.equal(existingFlat?.subItemsFilter, 'parents');
    assert.equal((await linked(unsetHost)).data.views[0]?.subItemsFilter, 'parents');
    assert.equal((await linked(unsetDoc)).data.views[0]?.subItemsFilter, 'parents');
    assert.equal((await linked(explicitHost)).data.views[0]?.subItemsFilter, 'children');

    const add = { type: 'view.add', view: { ...initial, id: 'fresh-table' } } as const;
    const added = await f.mutate(add);
    assert.equal(added.views.find(({ id }) => id === 'fresh-table')?.subItemsFilter, 'parents');
    assert.equal((await f.mutate(add)).revision, added.revision);
    const duplicate = await f.mutate({ type: 'view.duplicate', id: 'explicit-all', newId: 'all-copy' });
    assert.equal(duplicate.views.find(({ id }) => id === 'all-copy')?.subItemsFilter, 'all');
    assert.equal((await linked(await hosted())).data.views[0]?.subItemsFilter, 'parents');
    assert.equal((await linked(await documentView())).data.views[0]?.subItemsFilter, 'parents');
    assert.equal((await linked(await hosted(explicitHost))).data.views[0]?.subItemsFilter, 'children');
    const copied = await f.req('owner', `/api/database/linked/${unsetHost}/copy-view`, 'POST', {
      sourceViewId: 'explicit-all', viewRevision: (await linked(unsetHost)).viewRevision,
    });
    assert.equal(copied.status, 200, await copied.clone().text());
    assert.equal((await linked(unsetHost)).data.views[0]?.subItemsFilter, 'all');
  } finally {
    await f.close();
  }
});

test('sub-items persist and validate their hierarchy, duplicate row documents, and trash a subtree atomically', async () => {
  const f = await fixture();
  try {
    await f.addRow('parent', 'Parent');
    await f.addRow('unrelated', 'Unrelated');
    const attach = (id: string, parentRowId: string | null) => ({
      type: 'row.reparent', id, parentRowId,
    }) as const;
    const rejected = (action: DbMutation) =>
      f.req('owner', f.endpoint + '/mutate', 'POST', action);
    assert.equal((await rejected(attach('unrelated', 'parent'))).status, 400);
    const { defaultViewId } = await f.get();
    const enabled = await f.mutate({
      type: 'view.update',
      id: defaultViewId,
      patch: { subItemsDisplay: 'nested', subItemsFilter: 'children' },
      subItemsEnabled: true,
    });
    assert.equal(enabled.subItemsEnabled, true);
    assert.equal(enabled.views[0]?.subItemsDisplay, 'nested');
    assert.equal(enabled.views[0]?.subItemsFilter, 'children');
    const childResponse = await f.req('owner', f.endpoint + '/row', 'POST', {
      cells: { title: 'Child' }, parentRowId: 'parent',
    });
    assert.equal(childResponse.status, 200, await childResponse.clone().text());
    const { row: child } = await childResponse.json() as { row: DbData['rows'][number] };
    assert.equal(child.parentRowId, 'parent');
    await f.addRow('grandchild', 'Grandchild');
    const nested = await f.mutate(attach('grandchild', child.id));
    assert.equal((await rejected(attach('parent', 'grandchild'))).status, 400);
    assert.equal((await rejected(attach(child.id, child.id))).status, 400);
    assert.equal((await rejected(attach(child.id, 'missing'))).status, 400);
    assert.equal(
      (await f.req('owner', f.endpoint, 'PUT', {
        ...nested,
        rows: nested.rows.map((row) => row.id === 'grandchild' ? { ...row, parentRowId: 'missing' } : row),
      })).status,
      400,
    );
    assert.equal((await f.get()).revision, nested.revision);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await rejected({ type: 'database.subItems', enabled: false })).status, 409);
    assert.equal((await rejected({
      type: 'view.update', id: defaultViewId, patch: {}, subItemsEnabled: false,
    })).status, 409);
    const locked = await f.get();
    assert.equal((await f.req('owner', f.endpoint, 'PUT', {
      ...locked, subItemsEnabled: false,
    })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });

    const materialize = async (rowId: string) => {
      const response = await f.req('owner', `${f.endpoint}/row/${rowId}/page`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { pageId: string }).pageId;
    };
    const originalPages = new Map<string, { pageId: string; body: string }>();
    for (const rowId of ['parent', 'grandchild', child.id]) {
      const pageId = await materialize(rowId);
      const body = JSON.stringify([{
        id: 'text', type: 'paragraph', props: {}, children: [],
        content: [{ type: 'text', text: `Body of ${rowId}`, styles: {} }],
      }]);
      assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: body })).status, 200);
      originalPages.set(rowId, { pageId, body });
    }

    const duplicate = { type: 'row.duplicate', id: 'parent', newId: 'parent_copy' } as const;
    const [copy, replay] = await Promise.all([f.mutate(duplicate), f.mutate(duplicate)]);
    assert.equal(copy.revision, replay.revision);
    assert.equal(copy.rows.length, 7);
    const copiedParent = copy.rows.find((row) => row.id === 'parent_copy')!;
    const copiedChild = copy.rows.find((row) => row.parentRowId === copiedParent.id)!;
    const copiedGrandchild = copy.rows.find((row) => row.parentRowId === copiedChild.id)!;
    for (const [originalId, duplicate] of [
      ['parent', copiedParent], [child.id, copiedChild], ['grandchild', copiedGrandchild],
    ] as const) {
      const original = originalPages.get(originalId)!;
      assert.ok(duplicate.pageId && duplicate.pageId !== original.pageId);
      assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(duplicate.pageId)?.content, original.body);
    }

    const afterDelete = await f.mutate({ type: 'row.delete', id: copiedParent.id });
    assert.deepEqual(afterDelete.rows.map((row) => row.id), ['parent', 'unrelated', child.id, 'grandchild']);
    for (const row of [copiedParent, copiedChild, copiedGrandchild]) {
      assert.equal((await f.req('owner', `/api/pages/${row.pageId}`)).status, 404);
      assert.ok(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(row.pageId!));
    }
    const trashId = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(copiedChild.pageId!)?.trash_id as string;
    await restoreFromTrash(f.db.binding(), trashId);
    assert.equal((await f.get()).rows.find((row) => row.id === copiedChild.id)?.parentRowId, undefined);

    const disabled = await f.mutate({ type: 'database.subItems', enabled: false });
    assert.equal(disabled.subItemsEnabled, undefined);
    assert.equal(disabled.rows.find((row) => row.id === child.id)?.parentRowId, 'parent');
    assert.equal((await rejected(attach(child.id, null))).status, 400);
    const disabledDeletion = await f.mutate({ type: 'row.delete', id: 'parent' });
    assert.equal(disabledDeletion.rows.find((row) => row.id === child.id)?.parentRowId, undefined);
    assert.equal(disabledDeletion.rows.find((row) => row.id === 'grandchild')?.parentRowId, child.id);
  } finally {
    await f.close();
  }
});

test('bulk row updates replace, add, and remove atomically under the structure lock', async () => {
  const f = await fixture();
  try {
    const related = await f.create('Related');
    await f.mutate({ type: 'property.add', property: { id: 'tags', name: 'Tags', type: 'multi_select', options: [
      { id: 'red', name: 'Red', color: 'red' }, { id: 'blue', name: 'Blue', color: 'blue' },
      { id: 'yellow', name: 'Yellow', color: 'yellow' },
    ] } });
    await f.mutate({ type: 'property.add', property: { id: 'score', name: 'Score', type: 'number' } });
    await f.mutate({ type: 'property.add', property: {
      id: 'relation', name: 'Related', type: 'relation', relation: { databaseId: related.id },
    } });
    const now = new Date().toISOString();
    for (const [id, tags] of [['first', ['yellow']], ['second', ['red', 'blue']], ['third', ['red']]] as const)
      await f.mutate({ type: 'row.add', row: { id, cells: { title: id, tags: [...tags], score: 1 }, createdAt: now, updatedAt: now } });
    const initial = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const ids = ['first', 'second'];
    const update = (cells: Record<string, DbValue>, mode?: 'add' | 'remove'): DbMutation => ({ type: 'row.bulkUpdate', ids, cells, mode });
    const reject = (action: DbMutation, user = 'owner') => f.req(user, `${f.endpoint}/mutate`, 'POST', action);
    const add = update({ tags: ['blue'] }, 'add');
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    assert.equal((await reject(add, 'member')).status, 403);
    for (const invalid of [
      { type: 'row.bulkUpdate', ids: ['first', 'missing'], cells: { score: 2 } },
      { type: 'row.bulkUpdate', ids: ['first', 'first'], cells: { score: 2 } },
      { type: 'row.bulkUpdate', ids: [], cells: { score: 2 } },
      update({ score: 2, relation: ['missing_related_row'] }),
      update({ score: 2 }, 'add'),
      update({ tags: ['invalid'] }, 'remove'),
    ] satisfies DbMutation[]) assert.equal((await reject(invalid)).status, 400);
    assert.equal((await f.get()).revision, initial.revision);
    const added = await f.mutate(add);
    assert.equal(added.revision, initial.revision + 1);
    assert.deepEqual(added.rows.map(({ cells }) => cells.tags), [['yellow', 'blue'], ['red', 'blue'], ['red']]);
    assert.equal((await f.mutate(add)).revision, added.revision);
    const remove = update({ tags: ['blue'] }, 'remove');
    const removed = await f.mutate(remove);
    assert.deepEqual(removed.rows.map(({ cells }) => cells.tags), [['yellow'], ['red'], ['red']]);
    assert.equal((await f.mutate(remove)).revision, removed.revision);
    const replaced = await f.mutate(update({ tags: [], score: 0 }));
    assert.deepEqual(replaced.rows.map(({ cells }) => cells), [
      { title: 'first', tags: [], score: 0 }, { title: 'second', tags: [], score: 0 },
      { title: 'third', tags: ['red'], score: 1 },
    ]);
  } finally {
    await f.close();
  }
});

test('bulk row duplication copies selected subtrees once and links copies to their materialized documents', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'database.subItems', enabled: true });
    await f.addRow('parent', 'Parent');
    await f.addRow('child', 'Child');
    await f.addRow('peer', 'Peer');
    await f.mutate({ type: 'row.reparent', id: 'child', parentRowId: 'parent' });
    const originalBodies = new Map<string, string>();
    for (const id of ['parent', 'child', 'peer']) {
      const opened = await f.req('owner', `${f.endpoint}/row/${id}/page`);
      assert.equal(opened.status, 200, await opened.clone().text());
      const { pageId } = await opened.json() as { pageId: string };
      const content = templateBody(`${id} body`);
      assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
      originalBodies.set(`${id}_copy`, content);
    }
    const before = await f.get();
    const duplicate: DbMutation = { type: 'row.bulkDuplicate', rows: [
      { id: 'child', newId: 'child_copy' }, { id: 'parent', newId: 'parent_copy' }, { id: 'peer', newId: 'peer_copy' },
    ] };
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'row.bulkDuplicate', rows: [{ id: 'missing', newId: 'bad_copy' }, ...duplicate.rows],
    })).status, 400);
    assert.equal((await f.get()).revision, before.revision);
    const [after, replay] = await Promise.all([f.mutate(duplicate), f.mutate(duplicate)]);
    assert.equal(after.revision, before.revision + 1);
    assert.equal(replay.revision, after.revision);
    assert.deepEqual(after.rows.map(({ id }) => id), ['parent', 'parent_copy', 'child_copy', 'child', 'peer', 'peer_copy']);
    assert.equal(after.rows.find(({ id }) => id === 'child_copy')?.parentRowId, 'parent_copy');
    for (const [id, content] of originalBodies) {
      const copy = after.rows.find((row) => row.id === id)!;
      const original = before.rows.find((row) => row.id === id.replace('_copy', ''))!;
      assert.ok(copy.pageId && copy.pageId !== original.pageId);
      assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(copy.pageId)?.content, content);
    }
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'row.bulkDuplicate', rows: [{ id: 'child', newId: 'child_copy' }, { id: 'peer', newId: 'uncommitted' }],
    })).status, 400);
    assert.equal((await f.get()).rows.some(({ id }) => id === 'uncommitted'), false);
    const removed = await f.mutate({ type: 'row.bulkDelete', ids: ['child_copy', 'parent_copy', 'peer_copy'] });
    assert.deepEqual(removed.rows.map(({ id }) => id), ['parent', 'child', 'peer']);
    const retry = await f.mutate({ type: 'row.bulkDelete', ids: ['peer_copy', 'parent_copy', 'child_copy'] });
    assert.equal(retry.revision, removed.revision);
    for (const id of originalBodies.keys()) {
      const copy = after.rows.find((row) => row.id === id)!;
      assert.ok(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(copy.pageId!));
    }
  } finally {
    await f.close();
  }
});

test('bulk Trash makes unopened rows and sub-items recoverable with a scoped retry receipt', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'database.subItems', enabled: true });
    await f.mutate({ type: 'property.add', property: { id: 'score', name: 'Score', type: 'number' } });
    for (const [id, score] of [['parent', 0], ['child', 2], ['peer', 5]] as const)
      await f.addRow(id, id, { score });
    const initial = await f.mutate({ type: 'row.reparent', id: 'child', parentRowId: 'parent' });
    assert.ok(initial.rows.every(({ pageId }) => pageId === undefined));
    const sharing = `/api/pages/${f.page.id}/sharing/people`;
    for (const [email, permission] of [['member@example.test', 'edit'], ['other@example.test', 'view']])
      assert.equal((await f.req('owner', sharing, 'POST', { email, permission })).status, 200);
    const operation: DbMutation = { type: 'row.bulkDelete', ids: ['parent', 'peer'] };
    assert.equal((await f.req('other', `${f.endpoint}/mutate`, 'POST', operation)).status, 403);
    assert.equal((await f.get()).revision, initial.revision);
    const deleted = await f.mutate(operation, 'member');
    assert.deepEqual(deleted.rows, []);
    assert.equal(deleted.revision, initial.revision + 1);
    assert.equal((await f.mutate({ ...operation, ids: ['peer', 'parent'] }, 'member')).revision, deleted.revision);
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', operation)).status, 409);

    const trash = f.db.sqlite.prepare(`SELECT trash_meta.trash_id, page_id,
      json_extract(page_meta_json,'$._databaseRow.id') AS row_id,
      json_extract(page_meta_json,'$._databaseRow.pageId') AS row_page_id, content
      FROM trash_meta JOIN trash_content ON trash_meta.trash_id=trash_content.trash_id
      WHERE page_meta_json ->> '_databaseId'=?`).all(f.page.id);
    assert.deepEqual(trash.map(({ row_id }) => row_id).sort(), ['child', 'parent', 'peer']);
    assert.ok(trash.every(({ page_id, row_page_id, content }) => page_id === row_page_id && content === ''));
    for (const id of ['parent', 'child']) {
      const archived = trash.find(({ row_id }) => row_id === id)!;
      assert.equal((await f.req('owner', `/api/trash/${archived.trash_id}/restore`, 'POST')).status, 200);
      const restored = (await f.get()).rows.find((row) => row.id === id)!;
      assert.equal(restored.pageId, archived.page_id);
      assert.equal(restored.cells.score, id === 'parent' ? 0 : 2);
      assert.equal(restored.parentRowId, id === 'child' ? 'parent' : undefined);
    }
  } finally {
    await f.close();
  }
});

test('bulk row mutations handle more than 100 materialized or lazy rows in one generation', async () => {
  const f = await fixture();
  try {
    const materialized = Array.from({ length: 110 }, (_, index) => `materialized_${index}`);
    const lazy = Array.from({ length: 110 }, (_, index) => `lazy_${index}`);
    const ids = [...materialized, ...lazy];
    for (const id of ids) await f.addRow(id, id);
    for (const id of materialized) assert.equal((await f.req('owner', `${f.endpoint}/row/${id}/page`)).status, 200);
    const initial = await f.get();
    const after = await f.mutate({ type: 'row.bulkUpdate', ids, cells: { title: 'Bulk title' } });
    assert.equal(after.revision, initial.revision + 1);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM pages_meta WHERE parent_id=? AND title=?')
      .get(f.page.id, 'Bulk title')?.count, materialized.length);
    const bad = await f.req('owner', `${f.endpoint}/mutate`, 'POST', { type: 'row.bulkDelete', ids: [...ids, 'missing'] });
    assert.equal(bad.status, 409);
    assert.equal((await f.get()).rows.length, ids.length);
    const deleted = await f.mutate({ type: 'row.bulkDelete', ids });
    assert.equal(deleted.revision, initial.revision + 2);
    assert.deepEqual(deleted.rows, []);
    const archived = f.db.sqlite.prepare("SELECT trash_id FROM trash_meta WHERE page_meta_json ->> '_databaseId'=?")
      .all(f.page.id);
    assert.equal(archived.length, ids.length);
    assert.equal((await f.mutate({ type: 'row.bulkDelete', ids })).revision, deleted.revision);
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', { type: 'row.bulkDelete', ids: [ids[0]] })).status, 409);
    assert.equal((await f.req('owner', `/api/trash/${archived[0].trash_id}/restore`, 'POST')).status, 200);
    assert.equal((await f.get()).rows[0]?.cells.title, 'Bulk title');
  } finally {
    await f.close();
  }
});

test('table paste and cut atomically apply heterogeneous typed cells and append seeded blank pages', async () => {
  const f = await fixture();
  try {
    const related = await f.create('Related');
    for (const property of [
      { id: 'score', name: 'Score', type: 'number' }, { id: 'done', name: 'Done', type: 'checkbox' },
      { id: 'state', name: 'State', type: 'status', options: [{ id: 'active', name: 'Active', color: 'green' }] },
      { id: 'labels', name: 'Labels', type: 'multi_select', options: [{ id: 'warm', name: 'Warm', color: 'orange' }] },
      { id: 'relation', name: 'Related', type: 'relation', relation: { databaseId: related.id } },
      { id: 'formula', name: 'Calculated', type: 'formula', formula: '1' },
    ] satisfies Extract<DbMutation, { type: 'property.add' }>['property'][])
      await f.mutate({ type: 'property.add', property });
    await f.addRow('alpha', 'Alpha', { score: 1 });
    await f.addRow('beta', 'Beta', { score: 2 });
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/alpha/page`)).json() as { pageId: string };
    await f.mutate({ type: 'template.add', template: {
      id: 'fixture', name: 'Default template', cells: { score: 99 }, content: templateBody('Default body'),
    } });
    await f.mutate({ type: 'template.default', id: 'fixture' });
    const before = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const sharing = `/api/pages/${f.page.id}/sharing/people`;
    for (const [email, permission] of [['member@example.test', 'edit'], ['other@example.test', 'view']])
      assert.equal((await f.req('owner', sharing, 'POST', { email, permission })).status, 200);
    const operation: Extract<DbMutation, { type: 'row.paste' }> = {
      type: 'row.paste', requestId: 'paste_fixture', viewId: 'default', updates: [
        { id: 'alpha', cells: { title: 'Pasted alpha', score: 7, done: false, state: 'active' } },
        { id: 'beta', cells: { score: 0, done: true, labels: ['warm'] } },
      ], append: [{ id: 'added_first', cells: { title: 'First', state: 'active' } }, { id: 'added_second', cells: {} }],
    };
    const send = (action: DbMutation, user = 'member') => f.req(user, `${f.endpoint}/mutate`, 'POST', action);
    assert.equal((await send(operation, 'other')).status, 403);
    assert.equal((await send({ ...operation, viewId: 'missing' })).status, 400);
    assert.equal((await send({ ...operation, updates: [...operation.updates, { id: 'missing', cells: {} }] })).status, 400);
    assert.equal((await send({ ...operation, append: [...operation.append!, { id: 'alpha', cells: {} }] })).status, 400);
    assert.equal((await send({ ...operation, append: [...operation.append!, { id: 'blank', cells: { formula: null } }] })).status, 400);
    assert.equal((await send({ ...operation, append: [{ id: 'added_first', cells: { relation: ['nonexistent'] } }] })).status, 403);
    assert.equal((await f.get()).revision, before.revision);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM database_paste_receipts').get()?.count, 0);

    const [applied, replay] = await Promise.all([f.mutate(operation, 'member'), f.mutate(operation, 'member')]);
    assert.equal(applied.revision, before.revision + 1);
    assert.equal(replay.revision, applied.revision);
    assert.deepEqual(applied.rows.map(({ id, cells }) => ({ id, cells })), [
      { id: 'alpha', cells: { title: 'Pasted alpha', score: 7, done: false, state: 'active' } },
      { id: 'beta', cells: { title: 'Beta', score: 0, done: true, labels: ['warm'] } },
      { id: 'added_first', cells: { title: 'First', state: 'active' } },
      { id: 'added_second', cells: {} },
    ]);
    assert.equal(applied.rows[2].pageId, undefined);
    assert.equal(applied.rows[3].pageId, undefined);
    assert.equal(f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(pageId)?.title, 'Pasted alpha');
    const cut = await f.mutate({ type: 'row.paste', requestId: 'cut_fixture', updates: [
      { id: 'alpha', cells: { score: null, state: null } }, { id: 'beta', cells: { done: null, labels: null } },
    ] }, 'member');
    assert.deepEqual(cut.rows[0].cells, { title: 'Pasted alpha', score: null, done: false, state: null });
    assert.deepEqual(cut.rows[1].cells, { title: 'Beta', score: 0, done: false, labels: [] });
    assert.equal((await send(operation, 'owner')).status, 409);
    assert.equal((await send({ ...operation, append: [...operation.append!].reverse() })).status, 409);
    const canonicalReplay = await f.mutate({ ...operation, updates: [
      { id: 'beta', cells: { labels: ['warm'], done: true, score: 0 } },
      { id: 'alpha', cells: { state: 'active', done: false, score: 7, title: 'Pasted alpha' } },
    ] }, 'member');
    assert.equal(canonicalReplay.revision, cut.revision);
    assert.deepEqual(canonicalReplay.rows[0].cells, cut.rows[0].cells);
  } finally {
    await f.close();
  }
});

test('table paste receipts cover no-ops and survive row and database trash until permanent removal', async () => {
  const f = await fixture();
  try {
    const initial = await f.addRow('target', 'Before');
    const noOp: DbMutation = {
      type: 'row.paste', requestId: 'already_same', updates: [{ id: 'target', cells: { title: 'Before' } }],
    };
    const apply: DbMutation = { ...noOp, requestId: 'paste_and_append', append: [{ id: 'removed_append', cells: {} }] };
    assert.equal((await f.mutate(noOp)).revision, initial.revision);
    await f.mutate(apply);
    const edited = await f.mutate({ type: 'row.update', id: 'target', cells: { title: 'Later edit' } });
    assert.equal((await f.mutate(noOp)).revision, edited.revision);
    assert.equal((await f.get()).rows[0].cells.title, 'Later edit');
    const deleted = await f.mutate({ type: 'row.delete', id: 'removed_append' });
    const appendedTrash = f.db.sqlite.prepare("SELECT trash_id FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'=?")
      .get('removed_append')!.trash_id;
    assert.equal((await f.req('owner', `/api/trash/${appendedTrash}`, 'DELETE')).status, 200);
    assert.equal((await f.mutate(apply)).revision, deleted.revision);
    assert.deepEqual((await f.get()).rows.map(({ id, cells }) => ({ id, cells })), [{ id: 'target', cells: { title: 'Later edit' } }]);
    const trashDb = async () => {
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
      return f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id)!.trash_id;
    };
    const receipts = () => f.db.sqlite.prepare('SELECT count(*) AS count FROM database_paste_receipts WHERE page_id=?')
      .get(f.page.id)?.count;
    const firstTrash = await trashDb();
    assert.equal(receipts(), 2);
    assert.equal((await f.req('owner', `/api/trash/${firstTrash}/restore`, 'POST')).status, 200);
    assert.equal((await f.mutate(apply)).revision, deleted.revision);
    assert.equal((await f.get()).rows[0].cells.title, 'Later edit');
    const finalTrash = await trashDb();
    assert.equal((await f.req('owner', `/api/trash/${finalTrash}`, 'DELETE')).status, 200);
    assert.equal(receipts(), 0);
  } finally {
    await f.close();
  }
});

test('table paste request identifiers stay isolated when a trashed database ID is reused', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    const create = async (actor: string, title: string) => {
      const response = await f.req(actor, '/api/pages', 'POST', { type: 'database', title, creationId: id });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as Page;
    };
    const paste = async (actor: string, title: string) => {
      const response = await f.req(actor, `/api/database/${id}/mutate`, 'POST', {
        type: 'row.paste', requestId: 'same_request', updates: [], append: [{ id: 'same_row', cells: { title } }],
      } satisfies DbMutation);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const original = await create('owner', 'Original');
    await paste('owner', 'Original row');
    assert.equal((await f.req('owner', `/api/pages/${id}`, 'DELETE')).status, 200);
    const trash = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(id)!;
    const replacement = await create('other', 'Replacement');
    assert.notEqual(replacement.createdAt, original.createdAt);
    assert.equal((await paste('other', 'Replacement row')).rows[0].cells.title, 'Replacement row');
    assert.equal((await f.req('owner', `/api/trash/${trash.trash_id}`, 'DELETE')).status, 200);
    const receipts = f.db.sqlite.prepare('SELECT page_created_at FROM database_paste_receipts WHERE page_id=?').all(id);
    assert.deepEqual(receipts.map(({ page_created_at }) => page_created_at), [replacement.createdAt]);
    assert.equal((await paste('other', 'Replacement row')).rows.length, 1);
  } finally {
    await f.close();
  }
});

test('table paste updates a large materialized range and appends in the same revision', async () => {
  const f = await fixture();
  try {
    const ids = Array.from({ length: 105 }, (_, index) => `existing_${index}`);
    for (const id of ids) await f.addRow(id, id);
    const pages = new Map<string, string>();
    for (const id of ids) {
      const response = await f.req('owner', `${f.endpoint}/row/${id}/page`);
      assert.equal(response.status, 200);
      pages.set(id, (await response.json() as { pageId: string }).pageId);
    }
    const before = await f.get();
    const after = await f.mutate({ type: 'row.paste', requestId: 'large_range',
      updates: ids.map((id, index) => ({ id, cells: { title: `Updated ${index}` } })),
      append: ids.map((_, index) => ({ id: `appended_${index}`, cells: { title: `Added ${index}` } })),
    });
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.rows.length, 210);
    for (const [index, id] of ids.entries()) {
      assert.equal(f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(pages.get(id)!)?.title, `Updated ${index}`);
      assert.equal(after.rows[ids.length + index].id, `appended_${index}`);
    }
  } finally {
    await f.close();
  }
});

test('row cell history undoes and redoes sequential commands while keeping unrelated edits', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'value', name: 'Value', type: 'number' } });
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.addRow('row', 'Original');
    const initial = await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const send = (action: DbMutation, actor = 'owner') => f.req(actor, `${f.endpoint}/mutate`, 'POST', action);
    for (const [email, permission] of [['member@example.test', 'edit'], ['other@example.test', 'view']])
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email, permission })).status, 200);
    const first: DbMutation = { type: 'row.update', id: 'row', historyId: 'first', cells: { value: 0 } };
    const second: DbMutation = { type: 'row.bulkUpdate', ids: ['row'], historyId: 'second', cells: { value: 9 } };
    const [one, replay] = await Promise.all([f.mutate(first), f.mutate(first)]);
    assert.equal(one.revision, initial.revision + 1);
    assert.equal(replay.revision, one.revision);
    assert.deepEqual(one.rowHistory, { id: 'first', state: 'applied', changed: true });
    assert.deepEqual(replay.rowHistory, one.rowHistory);
    assert.equal((await send({ ...first, cells: { value: 1 } })).status, 409);
    await f.mutate(second);
    await f.mutate({ type: 'row.update', id: 'row', cells: { note: 'Unrelated edit' } }, 'member');
    const reverse = (historyId: string, direction: 'undo' | 'redo', requestId: string): DbMutation => ({
      type: 'row.history', historyId, direction, requestId,
    });
    const undoSecond = reverse('second', 'undo', 'undo_second');
    assert.equal((await send(undoSecond, 'other')).status, 403);
    assert.equal((await send(undoSecond, 'member')).status, 404);
    const previousEdit = await f.mutate(undoSecond);
    assert.deepEqual(previousEdit.rows[0].cells, { title: 'Original', value: 0, note: 'Unrelated edit' });
    assert.deepEqual(previousEdit.rowHistory, { id: 'second', state: 'undone', changed: true });
    assert.equal((await f.mutate(undoSecond)).revision, previousEdit.revision);
    assert.equal((await send(reverse('first', 'undo', 'undo_second'))).status, 409);
    const original = await f.mutate(reverse('first', 'undo', 'undo_first'));
    assert.deepEqual(original.rows[0].cells, { title: 'Original', note: 'Unrelated edit' });
    const redoFirst = await f.mutate(reverse('first', 'redo', 'redo_first'));
    assert.equal(redoFirst.rows[0].cells.value, 0);
    const redoSecond = await f.mutate(reverse('second', 'redo', 'redo_second'));
    assert.deepEqual(redoSecond.rows[0].cells, { title: 'Original', value: 9, note: 'Unrelated edit' });
    assert.equal((await f.mutate(undoSecond)).revision, redoSecond.revision);
    assert.equal((await f.mutate(undoSecond)).rowHistory?.state, 'applied');
    const noop = await f.mutate({ ...second, historyId: 'unchanged' });
    assert.equal(noop.revision, redoSecond.revision);
    assert.deepEqual(noop.rowHistory, { id: 'unchanged', state: 'applied', changed: false });
    const otherValue = await f.mutate({ type: 'row.update', id: 'row', cells: { value: 3 } }, 'member');
    assert.equal((await send(reverse('second', 'undo', 'conflicting_undo'))).status, 409);
    assert.equal((await f.get()).revision, otherValue.revision);
    assert.equal((await f.get()).rows[0].cells.value, 3);
    assert.equal((await f.get()).rowHistory, undefined);
    assert.equal((await f.mutate({ ...second, historyId: 'unchanged' })).rows[0].cells.value, 3);
  } finally {
    await f.close();
  }
});

test('row cell history reverses pasted appends without Trash and protects subsequently opened or edited rows', async () => {
  const f = await fixture();
  try {
    await f.addRow('existing', 'Before');
    const paste: Extract<DbMutation, { type: 'row.paste' }> = {
      type: 'row.paste', requestId: 'paste_original', historyId: 'paste_history',
      updates: [{ id: 'existing', cells: { title: 'After' } }],
      append: [{ id: 'one', cells: { title: 'One' } }, { id: 'two', cells: { title: 'Two' } }],
    };
    const reverse = (historyId: string, direction: 'undo' | 'redo', requestId: string): DbMutation => ({
      type: 'row.history', historyId, direction, requestId,
    });
    const [initial, repeat] = await Promise.all([f.mutate(paste), f.mutate(paste)]);
    assert.deepEqual(initial.rowHistory, { id: 'paste_history', state: 'applied', changed: true });
    assert.deepEqual(repeat.rowHistory, initial.rowHistory);
    assert.equal(repeat.revision, initial.revision);
    await f.addRow('later', 'Later');
    const undone = await f.mutate(reverse('paste_history', 'undo', 'paste_undo'));
    assert.deepEqual(undone.rows.map(({ id, cells }) => [id, cells.title]), [['existing', 'Before'], ['later', 'Later']]);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM trash_meta').get()?.count, 0);
    assert.equal((await f.mutate(paste)).rowHistory?.state, 'undone');
    const redone = await f.mutate(reverse('paste_history', 'redo', 'paste_redo'));
    assert.deepEqual(redone.rows.map(({ id, cells }) => [id, cells.title]), [
      ['existing', 'After'], ['one', 'One'], ['two', 'Two'], ['later', 'Later'],
    ]);
    assert.equal((await f.req('owner', `${f.endpoint}/row/one/page`)).status, 200);
    const opened = await f.get();
    const reject = (action: DbMutation) => f.req('owner', `${f.endpoint}/mutate`, 'POST', action);
    assert.equal((await reject(reverse('paste_history', 'undo', 'opened_undo'))).status, 409);
    assert.deepEqual((await f.get()).rows, opened.rows);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM trash_meta').get()?.count, 0);

    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    await f.mutate({ type: 'row.paste', historyId: 'another_paste', requestId: 'another_request',
      updates: [], append: [{ id: 'untitled', cells: { title: 'Untitled' } }],
    });
    await f.mutate({ type: 'row.update', id: 'untitled', cells: { title: 'Another edit' } }, 'member');
    await f.mutate({ type: 'row.update', id: 'untitled', cells: { title: 'Untitled' } }, 'member');
    assert.equal((await reject(reverse('another_paste', 'undo', 'other_edited'))).status, 409);
    assert.ok((await f.get()).rows.some(({ id }) => id === 'untitled'));
  } finally {
    await f.close();
  }
});

test('row cell history records dependency shifts and rejects changed or missing target values atomically', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'date', name: 'Date', type: 'date' } });
    await f.addRow('lead', 'Lead', { date: '2026-12-01' });
    await f.addRow('follow', 'Follow', { date: '2026-12-03' });
    await f.mutate({ type: 'database.dependencies', config: { mode: 'preserve', avoidWeekends: false, startPropertyId: 'date' } });
    const before = await f.mutate({ type: 'row.dependency', id: 'follow', predecessorId: 'lead', enabled: true });
    const edited = await f.mutate({ type: 'row.update', id: 'lead', cells: { date: '2026-12-02' }, historyId: 'reschedule' });
    assert.deepEqual(edited.rows.map(({ cells }) => cells.date), ['2026-12-02', '2026-12-04']);
    const undone = await f.mutate({ type: 'row.history', historyId: 'reschedule', requestId: 'undo_schedule', direction: 'undo' });
    assert.deepEqual(undone.rows.map(({ cells }) => cells), before.rows.map(({ cells }) => cells));
    const redone = await f.mutate({ type: 'row.history', historyId: 'reschedule', requestId: 'redo_schedule', direction: 'redo' });
    assert.deepEqual(redone.rows.map(({ cells }) => cells), edited.rows.map(({ cells }) => cells));
    await f.mutate({ type: 'row.update', id: 'follow', cells: { date: '2026-12-07' } });
    const undo: DbMutation = { type: 'row.history', historyId: 'reschedule', requestId: 'blocked_schedule', direction: 'undo' };
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', undo)).status, 409);
    assert.deepEqual((await f.get()).rows.map(({ cells }) => cells.date), ['2026-12-02', '2026-12-07']);
    await f.mutate({ type: 'row.delete', id: 'follow' });
    assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', undo)).status, 409);
  } finally {
    await f.close();
  }
});

test('row cell history stores large Unicode changes in chunks and follows the database through Trash', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'text', name: 'Text', type: 'text' } });
    const ids = Array.from({ length: 8 }, (_, index) => `text_${index}`);
    const before = '기록😀'.repeat(2800), after = '변경🙂'.repeat(4300);
    for (const id of ids) await f.addRow(id, id, { text: before });
    const action: DbMutation = { type: 'row.bulkUpdate', ids, cells: { text: after }, historyId: 'big_history' };
    await f.mutate(action);
    const count = (table: 'history' | 'chunks' | 'requests') =>
      f.db.sqlite.prepare(`SELECT count(*) AS count FROM database_row_edit_${table}`).get()?.count as number;
    assert.ok(count('chunks') > 1);
    const trash = async () => {
      assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
      return f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id)!.trash_id;
    };
    const trashed = await trash();
    assert.equal(count('history'), 1);
    assert.equal((await f.req('owner', `/api/trash/${trashed}/restore`, 'POST')).status, 200);
    const undone = await f.mutate({ type: 'row.history', historyId: 'big_history', requestId: 'large_undo', direction: 'undo' });
    assert.ok(undone.rows.every(({ cells }) => cells.text === before));
    const redone = await f.mutate({ type: 'row.history', historyId: 'big_history', requestId: 'large_redo', direction: 'redo' });
    assert.ok(redone.rows.every(({ cells }) => cells.text === after));
    assert.equal(count('requests'), 2);
    const finalTrash = await trash();
    assert.equal((await f.req('owner', `/api/trash/${finalTrash}`, 'DELETE')).status, 200);
    for (const table of ['history', 'chunks', 'requests'] as const) assert.equal(count(table), 0);
  } finally {
    await f.close();
  }
});

test('dependencies cascade through dated tasks, with competing blockers and atomic validation', async () => {
  const f = await fixture();
  try {
    for (const id of ['starts', 'finishes'])
      await f.mutate({ type: 'property.add', property: { id, name: id, type: 'date' } });
    for (const [id, starts, finishes] of [
      ['design', '2026-03-02', '2026-03-03'],
      ['build', '2026-03-05', '2026-03-06'],
      ['ship', '2026-03-09', '2026-03-10'],
      ['signoff', '2026-03-06', '2026-03-08'],
    ])
      await f.addRow(id, id, { starts, finishes });
    const { views } = await f.get();
    const dependencies = {
      mode: 'preserve',
      avoidWeekends: false,
      startPropertyId: 'starts',
      endPropertyId: 'finishes',
    } as const;
    const configured = await f.mutate({
      type: 'view.update', id: views[0].id, patch: { name: 'Project plan' }, dependencies,
    });
    assert.equal(configured.views[0].name, 'Project plan');
    assert.deepEqual(configured.dependencies, dependencies);
    const link = (id: string, predecessorId: string): DbMutation =>
      ({ type: 'row.dependency', id, predecessorId, enabled: true });
    await f.mutate(link('build', 'design'));
    await f.mutate(link('ship', 'build'));
    const linked = await f.mutate(link('ship', 'signoff'));
    const replayed = await f.mutate(link('ship', 'signoff'));
    assert.equal(replayed.revision, linked.revision);

    for (const invalid of [link('design', 'ship'), link('design', 'design'), link('design', 'missing')])
      assert.equal((await f.req('owner', `${f.endpoint}/mutate`, 'POST', invalid)).status, 400);
    assert.equal((await f.get()).revision, linked.revision);
    const schedule = (data: DbData, id: string) => {
      const { starts, finishes } = data.rows.find((row) => row.id === id)!.cells;
      return [starts, finishes];
    };
    const later = await f.mutate({
      type: 'row.update', id: 'design',
      cells: { starts: '2026-03-05', finishes: '2026-03-06' },
    });
    assert.deepEqual(schedule(later, 'build'), ['2026-03-08', '2026-03-09']);
    assert.deepEqual(schedule(later, 'ship'), ['2026-03-12', '2026-03-13']);
    const earlier = await f.mutate({
      type: 'row.update', id: 'design',
      cells: { starts: '2026-02-27', finishes: '2026-02-28' },
    });
    assert.deepEqual(schedule(earlier, 'build'), ['2026-03-02', '2026-03-03']);
    assert.deepEqual(schedule(earlier, 'ship'), ['2026-03-09', '2026-03-10']);

    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    const cannotDisable = await f.req('owner', `${f.endpoint}/mutate`, 'POST', {
      type: 'database.dependencies', config: null,
    });
    assert.equal(cannotDisable.status, 409);
    await f.mutate({ ...link('ship', 'build'), enabled: false } as DbMutation);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const disabled = await f.mutate({ type: 'database.dependencies', config: null });
    assert.equal(disabled.dependencies, undefined);
    assert.deepEqual(disabled.rows.find((row) => row.id === 'ship')?.dependsOn, ['signoff']);
    assert.equal(
      (await f.req('owner', `${f.endpoint}/mutate`, 'POST', link('ship', 'design'))).status, 400,
    );
    const removed = await f.mutate({ type: 'row.delete', id: 'signoff' });
    assert.equal(removed.rows.find((row) => row.id === 'ship')?.dependsOn, undefined);
    await f.mutate({ type: 'database.dependencies', config: dependencies });
    const propertyRemoved = await f.mutate({ type: 'property.delete', id: 'finishes' });
    assert.deepEqual(propertyRemoved.dependencies, {
      mode: 'preserve', avoidWeekends: false, startPropertyId: 'starts',
    });
  } finally {
    await f.close();
  }
});

test('overlap scheduling preserves date ranges, avoids weekend endpoints, and can be disabled', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'dates', name: 'Schedule', type: 'date' } });
    const config = { mode: 'overlap', avoidWeekends: true, startPropertyId: 'dates' } as const;
    await f.mutate({ type: 'database.dependencies', config });
    await f.addRow('first', 'Friday task', { dates: '2026-03-05/2026-03-06' });
    await f.addRow('next', 'Overlapping task', { dates: '2026-03-06/2026-03-07' });
    const linked = await f.mutate({
      type: 'row.dependency', id: 'next', predecessorId: 'first', enabled: true,
    });
    const value = (data: DbData, id: string) => data.rows.find((row) => row.id === id)?.cells.dates;
    assert.equal(value(linked, 'next'), '2026-03-09/2026-03-10');
    const movedEarlier = await f.mutate({
      type: 'row.update', id: 'first', cells: { dates: '2026-03-02/2026-03-03' },
    });
    assert.equal(value(movedEarlier, 'next'), '2026-03-09/2026-03-10');

    await f.addRow('timed_first', 'Timed task', {
      dates: '2026-03-04T08:00+09:00/2026-03-04T10:00+09:00',
    });
    await f.addRow('timed_next', 'Timed successor', {
      dates: '2026-03-04T10:00+09:00/2026-03-04T11:30+09:00',
    });
    const touching = await f.mutate({
      type: 'row.dependency', id: 'timed_next', predecessorId: 'timed_first', enabled: true,
    });
    assert.equal(value(touching, 'timed_next'), '2026-03-04T10:00+09:00/2026-03-04T11:30+09:00');
    const timedShift = await f.mutate({
      type: 'row.update', id: 'timed_first',
      cells: { dates: '2026-03-04T08:00+09:00/2026-03-04T12:15+09:00' },
    });
    assert.equal(value(timedShift, 'timed_next'), '2026-03-04T12:15+09:00/2026-03-04T13:45+09:00');
    await f.mutate({ type: 'database.dependencies', config: { ...config, mode: 'none' } });
    const noShift = await f.mutate({
      type: 'row.update', id: 'timed_first',
      cells: { dates: '2026-03-04T08:00+09:00/2026-03-04T14:00+09:00' },
    });
    assert.equal(value(noShift, 'timed_next'), value(timedShift, 'timed_next'));
  } finally {
    await f.close();
  }
});

test('status categories persist through API option changes without changing logical row selections', async () => {
  const f = await fixture();
  try {
    const data = await f.mutate({
      type: 'property.add', property: { id: 'progress', type: 'status', name: 'Progress' },
    });
    const option = { id: 'published', name: 'Published', color: 'gray', statusCategory: 'complete' } as const;
    await f.mutate({ type: 'property.option.add', id: 'progress', option });
    await f.addRow('published', 'Published row', { progress: option.id });
    const view = data.views[0].id;
    await f.mutate({
      type: 'view.update', id: view, patch: {
        groupBy: 'progress',
        groupSettings: { propertyId: 'progress', mode: 'statusCategory', hidden: ['statusCategory:todo'] },
      },
    });
    const saved = await f.get();
    const property = saved.schema.properties.find(({ id }) => id === 'progress')!;
    await f.mutate({
      type: 'property.update', id: property.id,
      patch: { options: property.options?.map((entry) =>
        entry.id === option.id ? { ...entry, statusCategory: 'inProgress' } : entry) },
    });
    const updated = await f.get();
    assert.equal(updated.rows[0].cells.progress, option.id);
    assert.equal(updated.schema.properties.find(({ id }) => id === property.id)
      ?.options?.find(({ id }) => id === option.id)?.statusCategory, 'inProgress');
    assert.deepEqual(updated.views[0].groupSettings, {
      propertyId: 'progress', mode: 'statusCategory', hidden: ['statusCategory:todo'],
    });
    const invalid = await f.req('owner', f.endpoint + '/mutate', 'POST', {
      type: 'property.option.add', id: 'progress', option: { ...option, statusCategory: 'other' },
    });
    assert.equal(invalid.status, 400);
    assert.equal((await f.get()).revision, updated.revision);
  } finally {
    await f.close();
  }
});

test('checkbox status display is view-scoped, validated, and repaired in linked and published views', async () => {
  const f = await fixture();
  try {
    for (const id of ['progress', 'review'])
      await f.mutate({ type: 'property.add', property: { id, type: 'status', name: id } });
    const initial = await f.addRow('working', 'Working', { progress: 'status_in_progress' });
    const id = initial.defaultViewId;
    const statusDisplay = { progress: 'checkbox', review: 'checkbox' } as const;
    const saved = await f.mutate({ type: 'view.update', id, patch: { statusDisplay } });
    assert.deepEqual(saved.views[0].statusDisplay, statusDisplay);
    assert.equal(saved.rows[0].cells.progress, 'status_in_progress');
    const copy = await f.mutate({ type: 'view.duplicate', id, newId: 'copy' });
    assert.deepEqual(copy.views.find(({ id }) => id === 'copy')?.statusDisplay, statusDisplay);
    const reset = await f.mutate({ type: 'view.update', id: 'copy', patch: { statusDisplay: {} } });
    assert.equal(reset.views.find(({ id }) => id === 'copy')?.statusDisplay, undefined);
    assert.deepEqual((await f.get()).views[0].statusDisplay, statusDisplay);
    for (const invalid of [
      null, [], 'checkbox', { title: 'checkbox' }, { missing: 'checkbox' },
      { progress: 'label' }, { progress: true },
    ]) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', {
        type: 'view.update', id, patch: { statusDisplay: invalid },
      });
      assert.equal(response.status, 400, await response.clone().text());
    }
    assert.equal((await f.get()).revision, reset.revision);

    const destination = await f.create('Status display copy', 'doc');
    const linkId = crypto.randomUUID();
    const link = await f.req('owner', f.endpoint + '/linked', 'POST', {
      id: linkId, pageId: destination.id, view: { ...saved.views[0], id: linkId },
    });
    assert.equal(link.status, 200, await link.clone().text());
    const endpoint = `/api/database/linked/${linkId}`;
    const linked = (await (await f.req('owner', endpoint)).json()) as { data: DbData; viewRevision: string };
    assert.deepEqual(linked.data.views[0].statusDisplay, statusDisplay);
    const rejected = await f.req('owner', endpoint, 'PATCH', {
      viewRevision: linked.viewRevision, view: { ...linked.data.views[0], statusDisplay: { title: 'checkbox' } },
    });
    assert.equal(rejected.status, 400);

    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const { content } = await (await f.req('owner', `/api/pages/${destination.id}`)).json() as { content: string };
    const publication = await f.req('owner', `/api/hosting/pages/${destination.id}/publication`, 'PUT', {
      title: destination.title, content,
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const response = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
    const published = await response.json() as { content: string };
    const blocks = JSON.parse(published.content) as { type: string; props: { linkedSnapshot: string } }[];
    const snapshot = JSON.parse(blocks.find(({ type }) => type === 'linkedDatabase')!.props.linkedSnapshot) as DbData;
    assert.deepEqual(snapshot.views[0].statusDisplay, statusDisplay);
    assert.equal(snapshot.rows[0].cells.progress, 'status_in_progress');

    const retyped = await f.mutate({ type: 'property.update', id: 'progress', patch: { type: 'select' } });
    assert.deepEqual(retyped.views[0].statusDisplay, { review: 'checkbox' });
    const repaired = await (await f.req('owner', endpoint)).json() as { data: DbData };
    assert.deepEqual(repaired.data.views[0].statusDisplay, { review: 'checkbox' });
    const removed = await f.mutate({ type: 'property.delete', id: 'review' });
    assert.equal(removed.views[0].statusDisplay, undefined);
    const pruned = await (await f.req('owner', endpoint)).json() as { data: DbData };
    assert.equal(pruned.data.views[0].statusDisplay, undefined);
  } finally {
    await f.close();
  }
});

test('status filters match mixed targets and keep stale exclusions closed in linked publication', async () => {
  const f = await fixture();
  try {
    const initial = await f.mutate({
      type: 'property.add',
      property: { id: 'progress', type: 'status', name: 'Progress', options: [
        { id: 'queued', name: 'Queued', color: 'gray', statusCategory: 'todo' },
        { id: 'ongoing', name: 'Ongoing', color: 'blue', statusCategory: 'inProgress' },
        { id: 'review', name: 'Review', color: 'orange', statusCategory: 'todo' },
        { id: 'shipped', name: 'Shipped', color: 'green', statusCategory: 'complete' },
        { id: 'custom', name: 'Custom', color: 'orange', statusCategory: 'todo' },
      ] },
    });
    for (const [id, progress] of [
      ['planning', 'queued'], ['working', 'ongoing'], ['reviewing', 'review'],
      ['completed', 'shipped'], ['reclassified', 'custom'],
    ]) await f.addRow(id, id, { progress });
    await f.addRow('manual', 'Manual include');
    await f.addRow('blank', 'Blank');
    const positives: DbFilter = {
      id: 'mixed', propertyId: 'progress', operator: 'equals',
      statusTargets: [{ type: 'category', value: 'inProgress' }, { type: 'option', value: 'review' }],
    };
    const negatives: DbFilter = {
      id: 'excluded', propertyId: 'progress', operator: 'not_equals',
      statusTargets: [{ type: 'category', value: 'complete' }, { type: 'option', value: 'review' }],
    };
    const nest = (filter: DbFilter): DbFilterExpression[] => [{
      id: 'either', type: 'group', mode: 'or', filters: [
        filter, { id: 'include', propertyId: 'title', operator: 'equals', value: 'Manual include' },
      ],
    }];
    const viewId = initial.defaultViewId;
    const saved = await f.mutate({ type: 'view.update', id: viewId, patch: { filters: nest(positives) } });
    assert.deepEqual(saved.views[0].filters, nest(positives));
    assert.deepEqual(visibleRows(saved, saved.views[0]).map(({ id }) => id), ['working', 'reviewing', 'manual']);
    const legacy = {
      ...saved.views[0], filters: [{ id: 'legacy', propertyId: 'progress', operator: 'equals', value: 'Review' }] as DbFilter[],
    };
    assert.deepEqual(visibleRows(saved, legacy).map(({ id }) => id), ['reviewing']);
    for (const malformed of [
      { ...positives, operator: 'contains' },
      { ...positives, propertyId: 'title' },
      { ...positives, propertyId: 'missing' },
      { ...positives, statusTargets: [] },
      { ...positives, statusTargets: [{ type: 'category', value: 'other' }] },
      { ...positives, statusTargets: [{ type: 'option', value: 'missing' }] },
      { ...positives, statusTargets: [{ type: 'option', value: 'review' }, { type: 'option', value: 'review' }] },
      { ...positives, value: 'review' },
    ]) {
      const response = await f.req('owner', f.endpoint + '/mutate', 'POST', {
        type: 'view.update', id: viewId,
        patch: { filters: [{ id: 'either', type: 'group', mode: 'or', filters: [malformed] }] },
      });
      assert.equal(response.status, 400, await response.clone().text());
    }
    assert.equal((await f.get()).revision, saved.revision);

    const destination = await f.create('Status filtered copies', 'doc');
    const createLinked = async (name: string, filters: DbFilterExpression[]) => {
      const id = crypto.randomUUID();
      const response = await f.req('owner', f.endpoint + '/linked', 'POST', {
        id, pageId: destination.id, view: { ...saved.views[0], id, name, filters },
      });
      assert.equal(response.status, 200, await response.clone().text());
      return `/api/database/linked/${id}`;
    };
    await createLinked('Included status', nest(positives));
    const negativeLink = await createLinked('Excluded status', [negatives]);
    const readLinked = async (endpoint: string) => {
      const response = await f.req('owner', endpoint);
      assert.equal(response.status, 200);
      return (await response.json()) as { data: DbData; viewRevision: string };
    };
    const negative = await readLinked(negativeLink);
    assert.deepEqual(visibleRows(negative.data, negative.data.views[0]).map(({ id }) => id),
      ['planning', 'working', 'reclassified', 'manual', 'blank']);
    const status = saved.schema.properties.find(({ id }) => id === 'progress')!;
    const changed = await f.mutate({
      type: 'property.update', id: status.id, patch: {
        options: status.options?.filter(({ id }) => id !== 'review').map((option) =>
          option.id === 'custom' ? { ...option, statusCategory: 'inProgress' } : option,
        ),
      },
    });
    assert.deepEqual(visibleRows(changed, changed.views[0]).map(({ id }) => id), ['working', 'reclassified', 'manual']);
    const stale = await readLinked(negativeLink);
    assert.deepEqual(stale.data.views[0].filters, [negatives]);
    assert.deepEqual(visibleRows(stale.data, stale.data.views[0]), []);
    const staleUpdate = await f.req('owner', negativeLink, 'PATCH', {
      viewRevision: stale.viewRevision, view: { ...stale.data.views[0], name: 'Still excluded' },
    });
    assert.equal(staleUpdate.status, 200, await staleUpdate.clone().text());
    assert.equal((await readLinked(negativeLink)).data.views[0].name, 'Still excluded');

    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const { content } = await (await f.req('owner', `/api/pages/${destination.id}`)).json() as { content: string };
    const publication = await f.req('owner', `/api/hosting/pages/${destination.id}/publication`, 'PUT', {
      title: destination.title, content,
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const publicResponse = await f.host.fetch(new Request(`http://localhost/api/public/${slug}`));
    const published = (await publicResponse.json()) as { content: string };
    const snapshots = (JSON.parse(published.content) as { type: string; props: { linkedSnapshot: string } }[])
      .filter((block) => block.type === 'linkedDatabase')
      .map((block) => JSON.parse(block.props.linkedSnapshot) as DbData);
    assert.deepEqual(snapshots.map(({ rows }) => rows.map(({ id }) => id)), [
      ['working', 'reclassified', 'manual'], [],
    ]);

    const retyped = await f.mutate({ type: 'property.update', id: 'progress', patch: { type: 'select' } });
    assert.deepEqual(retyped.views[0].filters, nest(positives));
    assert.deepEqual(visibleRows(retyped, retyped.views[0]).map(({ id }) => id), ['manual']);
    const retypedLink = await readLinked(negativeLink);
    assert.deepEqual(visibleRows(retypedLink.data, retypedLink.data.views[0]), []);
    const removed = await f.mutate({ type: 'property.delete', id: 'progress' });
    assert.deepEqual(removed.views[0].filters, nest(positives));
    assert.deepEqual(visibleRows(removed, removed.views[0]).map(({ id }) => id), ['manual']);
    const renamed = await f.mutate({ type: 'view.update', id: viewId, patch: { name: 'Renamed' } });
    assert.deepEqual(renamed.views[0].filters, nest(positives));
  } finally {
    await f.close();
  }
});

test('person group settings resolve names only within the viewer workspace access', async () => {
  const f = await fixture();
  try {
    await f.mutate({
      type: 'property.add', property: { id: 'person', type: 'person', name: 'Person' },
    });
    await f.mutate({
      type: 'row.add',
      row: {
        id: 'assigned', cells: { title: 'Work', person: ['owner'] },
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
    });
    const data = await f.get();
    const hidden = [chartValueKey('owner')];
    const saved = await f.mutate({
      type: 'view.update', id: data.defaultViewId,
      patch: { groupBy: 'person', groupSettings: { propertyId: 'person', hidden: ['list:["owner"]'] } },
    });
    assert.deepEqual(saved.views[0].groupSettings?.hidden, hidden);
    assert.deepEqual(saved.relationOptions?.person, [{ id: 'owner', title: 'Owner' }]);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'other@example.test', permission: 'view',
    })).status, 200);
    const shared = await f.get('other');
    assert.deepEqual(shared.views[0].groupSettings?.hidden, []);
    assert.deepEqual(shared.relationOptions?.person, [{ id: 'other', title: 'Other' }]);
    assert.deepEqual((await f.get()).views[0].groupSettings?.hidden, hidden);
  } finally {
    await f.close();
  }
});

test('published linked sub-items and dependencies only contain allowed rows', async () => {
  const f = await fixture();
  try {
    const target = await f.create('Published sub-items', 'doc');
    await f.addRow('parent', 'Parent');
    await f.addRow('child', 'Child');
    await f.addRow('unrelated', 'Filtered out');
    await f.mutate({ type: 'database.subItems', enabled: true });
    await f.mutate({ type: 'row.reparent', id: 'child', parentRowId: 'parent' });
    await f.mutate({ type: 'database.dependencies', config: { mode: 'none', avoidWeekends: false } });
    const data = await f.mutate({
      type: 'row.dependency', id: 'child', predecessorId: 'parent', enabled: true,
    });
    for (const [selection, value] of [['parents', 'Parent'], ['children', 'Child']] as const) {
      const id = crypto.randomUUID();
      const result = await f.req('owner', `${f.endpoint}/linked`, 'POST', {
        id, pageId: target.id, view: {
          ...data.views[0], id, name: selection, type: selection === 'parents' ? 'table' : 'timeline',
          filters: [{ id: 'title_filter', propertyId: 'title', operator: 'equals', value }],
          groupBy: 'title',
          groupSettings: {
            propertyId: 'title', order: ['Parent', 'Child', 'Filtered out'].map(chartValueKey),
          },
          subItemsDisplay: 'nested',
          subItemsFilter: selection,
        },
      });
      assert.equal(result.status, 200, await result.clone().text());
      if (selection === 'children') {
        const endpoint = `/api/database/linked/${id}`;
        const linked = await f.req('owner', endpoint);
        assert.equal(linked.status, 200);
        const { data, viewRevision } = await linked.json() as { data: DbData; viewRevision: string };
        const view = data.views[0];
        assert.equal(view.type, 'timeline');
        assert.deepEqual(view.groupSettings?.order, ['Parent', 'Child', 'Filtered out'].map(chartValueKey));
        const updated = await f.req('owner', endpoint, 'PATCH', {
          viewRevision,
          view: { ...view, groupSettings: { ...view.groupSettings, hideEmpty: true } },
        });
        assert.equal(updated.status, 200, await updated.clone().text());
      }
    }
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const { content } = await (await f.req('owner', `/api/pages/${target.id}`)).json() as { content: string };
    const publish = await f.req('owner', `/api/hosting/pages/${target.id}/publication`, 'PUT', {
      title: target.title, content,
    });
    assert.equal(publish.status, 200, await publish.clone().text());
    const { publication } = await publish.json() as { publication: { slug: string } };
    const response = await f.host.fetch(new Request(`http://localhost/api/public/${publication.slug}`));
    const published = await response.json() as { content: string };
    assert.equal(published.content.includes('Filtered out'), false);
    const links = (JSON.parse(published.content) as { type: string; props: { linkedSnapshot: string } }[])
      .filter((block) => block.type === 'linkedDatabase')
      .map((block) => normalizeDatabase(JSON.parse(block.props.linkedSnapshot)));
    assert.equal(links.length, 2);
    const [parents, children] = links;
    assert.deepEqual(parents.views[0].groupSettings?.order, ['Parent', 'Child'].map(chartValueKey));
    assert.deepEqual(children.views[0].groupSettings?.order, [chartValueKey('Child')]);
    assert.equal(children.views[0].groupSettings?.hideEmpty, true);
    assert.equal(parents.subItemsEnabled, true);
    assert.deepEqual(parents.rows.find((row) => row.id === 'child')?.dependsOn, ['parent']);
    assert.equal(children.rows.find((row) => row.id === 'child')?.dependsOn, undefined);
    assert.deepEqual(subItemViewRows(parents, parents.views[0]).map(({ id, parentRowId }) => ({ id, parentRowId })), [
      { id: 'parent', parentRowId: undefined }, { id: 'child', parentRowId: 'parent' },
    ]);
    assert.deepEqual(subItemViewRows(children, children.views[0]).map(({ id, parentRowId }) => ({ id, parentRowId })), [
      { id: 'child', parentRowId: undefined },
    ]);
  } finally {
    await f.close();
  }
});

test('item discussions preserve root block anchors through permissions and trash without publishing comments', async () => {
  const f = await fixture();
  try {
    for (const id of ['discussed', 'other-row']) await f.addRow(id);
    const open = async (id: string) => {
      const response = await f.req('owner', `${f.endpoint}/row/${id}/page`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { pageId: string }).pageId;
    };
    const pageId = await open('discussed');
    const otherPage = await open('other-row');
    const beforeSelection = 'Published row body. ';
    const quote = 'Picked 🙂\ufffc';
    const blocks = [{
      id: 'body-anchor', type: 'paragraph' as const, props: {}, children: [],
      content: [
        { type: 'text' as const, text: `${beforeSelection}Picked 🙂`, styles: {} },
        { type: 'mention' as const, mentionType: 'user' as const, id: 'member', name: 'Member' },
        { type: 'text' as const, text: ' after.', styles: {} },
      ],
    }, {
      id: 'next-block', type: 'paragraph' as const, props: {}, children: [],
      content: [{ type: 'text' as const, text: '두 번째 블록.', styles: {} }],
    }];
    const body = JSON.stringify(blocks);
    const doc = new Y.Doc();
    initializeDocument(doc, blocks);
    const leaf = captureDocument(doc).leaves.get('body-anchor')!.text;
    const encode = (index: number) =>
      Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(leaf, index))).toString('base64');
    const start = beforeSelection.length;
    const end = start + quote.length;
    const range = { blockId: 'body-anchor', start, end, quote, prefix: beforeSelection, suffix: ' after.',
      relativeStart: encode(start), relativeEnd: encode(end) };
    doc.destroy();
    const textAnchor = { ranges: [range, { blockId: 'next-block', start: 0, end: 4, quote: '두 번째' }] };
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: body })).status, 200);
    for (const [email, permission] of [['member@example.test', 'comment'], ['other@example.test', 'view']]) {
      const response = await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', { email, permission });
      assert.equal(response.status, 200);
    }
    const path = `/api/comments/${pageId}`;
    const anchoredText = 'Internal anchored review';
    const anchored = { text: anchoredText, blockId: 'body-anchor' };
    const selected = { ...anchored, text: 'Internal selected-text review', textAnchor };
    assert.equal((await f.req('other', path, 'POST', anchored)).status, 403);
    assert.equal((await f.req('other', path, 'POST', selected)).status, 403);
    for (const blockId of [123, '', 'a'.repeat(129), 'two blocks', 'with#hash'])
      assert.equal((await f.req('member', path, 'POST', { text: 'Invalid anchor', blockId })).status, 400);
    assert.equal((await f.req('owner', `/api/comments/${f.page.id}`, 'POST', anchored)).status, 400);
    assert.equal((await f.req('owner', `/api/comments/${f.page.id}`, 'POST', selected)).status, 400);
    for (const invalid of [
      { text: selected.text, textAnchor },
      { ...selected, blockId: 'next-block' },
      { ...selected, textAnchor: { ranges: [] } },
      { ...selected, textAnchor: { ranges: [range, range] } },
      { ...selected, textAnchor: { ranges: [range, ...Array.from({ length: 32 }, (_, index) => ({
        blockId: `block-${index}`, start: 0, end: 1, quote: 'x',
      }))] } },
      { ...selected, textAnchor: { ranges: [{ ...range, start: -1 }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, end: start }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, end: end + 0.5 }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, quote: 'too short' }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, prefix: '가'.repeat(33) }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, suffix: 12 }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, relativeEnd: undefined }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, relativeEnd: 'not valid base64' }] } },
      { ...selected, textAnchor: { ranges: [{ ...range, relativeEnd: 'A'.repeat(260) }] } },
      { ...selected, textAnchor: { ranges: [range, { blockId: 'next-block', start: 0, end: 12_000, quote: 'x'.repeat(12_000) }] } },
    ]) assert.equal((await f.req('member', path, 'POST', invalid)).status, 400);
    const comment = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const root = await comment(await f.req('member', path, 'POST', anchored));
    assert.equal(root.parentId, null);
    assert.equal(root.blockId, 'body-anchor');
    assert.equal(Object.hasOwn(root, 'textAnchor'), false);
    const general = await comment(await f.req('owner', path, 'POST', { text: 'General discussion', blockId: null }));
    assert.equal(Object.hasOwn(general, 'blockId'), false);
    assert.equal((await f.req('member', path, 'POST', { ...anchored, parentId: root.id })).status, 400);
    assert.equal((await f.req('owner', `/api/comments/${otherPage}`, 'POST', { text: 'Wrong page', parentId: root.id })).status, 404);
    const reply = await comment(await f.req('owner', path, 'POST', { text: 'Internal anchored reply', parentId: root.id }));
    assert.equal(reply.parentId, root.id);
    assert.equal(Object.hasOwn(reply, 'blockId'), false);
    assert.equal((await f.req('member', path, 'POST', { ...selected, parentId: root.id })).status, 400);
    const selection = await comment(await f.req('member', path, 'POST', selected));
    assert.deepEqual(selection.textAnchor, textAnchor);
    assert.deepEqual((await comment(await f.req('member', `${path}/${selection.id}/resolve`, 'PUT'))).textAnchor, textAnchor);
    assert.equal((await f.req('other', `${path}/${root.id}/resolve`, 'PUT')).status, 403);
    assert.equal((await comment(await f.req('member', `${path}/${root.id}/react`, 'PUT', { emoji: '👍' }))).blockId, 'body-anchor');
    const resolved = await comment(await f.req('member', `${path}/${root.id}/resolve`, 'PUT'));
    assert.equal(resolved.blockId, 'body-anchor');
    assert.equal(resolved.resolved, true);

    const list = async (id: string, user = 'owner') => {
      const response = await f.req(user, `/api/comments/${id}`);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return (await response.json() as { comments: Comment[] }).comments;
    };
    assert.deepEqual((await list(pageId, 'other')).map(({ id, parentId, blockId }) => ({ id, parentId, blockId })), [
      { id: root.id, parentId: null, blockId: 'body-anchor' },
      { id: general.id, parentId: null, blockId: undefined },
      { id: reply.id, parentId: root.id, blockId: undefined },
      { id: selection.id, parentId: null, blockId: 'body-anchor' },
    ]);
    const duplicated = await f.mutate({ type: 'row.duplicate', id: 'discussed', newId: 'copy' });
    const copiedPage = duplicated.rows.find(({ id }) => id === 'copy')?.pageId;
    assert.ok(copiedPage);
    assert.deepEqual(await list(copiedPage), []);

    const shared = await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', { access: 'link', permission: 'comment' });
    assert.equal(shared.status, 200);
    const visit = await f.req('', `/api/link-pages/${f.page.id}`);
    assert.equal(visit.status, 200);
    const cookie = visit.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await f.req('', path, 'POST', anchored, { cookie, 'X-Link-Page-Id': f.page.id })).status, 401);
    const visitorComment = await comment(await f.req('', path, 'POST', {
      ...selected, text: 'Anonymous anchored comment',
    }, { cookie, 'X-Link-Page-Id': pageId }));
    assert.equal(visitorComment.blockId, 'body-anchor');
    assert.deepEqual(visitorComment.textAnchor, textAnchor);

    const publication = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', { title: 'Published row', content: '{}' });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const published = await f.req('', `/api/public/${slug}`);
    const { content } = await published.json() as { content: string };
    assert.ok(content.includes('Published row body'));
    for (const privateValue of [root.id, selection.id, 'textAnchor', anchoredText, reply.text, general.text, visitorComment.text])
      assert.equal(content.includes(privateValue), false);

    await f.mutate({ type: 'row.delete', id: 'discussed' });
    assert.equal((await f.req('owner', path)).status, 404);
    const restore = async (id: string) => {
      const deleted = await f.db.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').bind(id).first<{ trash_id: string }>();
      assert.ok(deleted);
      const response = await f.req('owner', `/api/trash/${deleted.trash_id}/restore`, 'POST');
      assert.equal(response.status, 200, await response.clone().text());
    };
    await restore(pageId);
    const restored = new Map((await list(pageId)).map((entry) => [entry.id, entry]));
    assert.equal(restored.get(root.id)?.blockId, 'body-anchor');
    assert.equal(restored.get(root.id)?.resolved, true);
    assert.equal(restored.get(root.id)?.reactions[0]?.emoji, '👍');
    assert.equal(restored.get(reply.id)?.parentId, root.id);
    assert.equal(restored.get(reply.id)?.blockId, undefined);
    assert.equal(restored.get(visitorComment.id)?.blockId, 'body-anchor');
    assert.deepEqual(restored.get(visitorComment.id)?.textAnchor, textAnchor);
    assert.deepEqual(restored.get(selection.id)?.textAnchor, textAnchor);

    const regular = await f.create('Regular document', 'doc');
    await f.req('owner', `/api/pages/${regular.id}/content`, 'PUT', { content: body });
    const regularRoot = await comment(await f.req('owner', `/api/comments/${regular.id}`, 'POST', selected));
    assert.equal((await f.req('owner', `/api/pages/${regular.id}`, 'DELETE')).status, 200);
    await restore(regular.id);
    assert.deepEqual(await list(regular.id), [regularRoot]);

    const encrypted = await f.create('Encrypted document', 'doc');
    assert.equal((await f.req('owner', `/api/pages/${encrypted.id}`, 'PUT', { wrappedKey: 'wrapped-page-key' })).status, 200);
    const encryptedPath = `/api/comments/${encrypted.id}`;
    assert.equal((await f.req('owner', encryptedPath, 'POST', selected)).status, 400);
    const encryptedThread = await comment(await f.req('owner', encryptedPath, 'POST', anchored));
    const encryptedGeneral = await comment(await f.req('owner', encryptedPath, 'POST', { text: 'Page discussion' }));
    const encryptedReply = await comment(await f.req('owner', encryptedPath, 'POST', { text: 'Reply', parentId: encryptedThread.id }));
    assert.deepEqual(await list(encrypted.id), [encryptedThread, encryptedGeneral, encryptedReply]);
  } finally {
    await f.close();
  }
});

test('property comments are scoped to assigned row properties and expose only unresolved thread counts', async () => {
  const f = await fixture();
  try {
    const source = await f.create('Related database');
    for (const property of [
      { id: 'note', name: 'Note', type: 'text' as const },
      { id: 'blank', name: 'Blank', type: 'text' as const },
      { id: 'zero', name: 'Zero', type: 'number' as const },
      { id: 'checked', name: 'Checked', type: 'checkbox' as const },
      { id: 'empty-list', name: 'No files', type: 'file' as const },
      { id: 'computed', name: 'Computed', type: 'formula' as const, formula: '123' },
      { id: 'created', name: 'Created', type: 'created_time' as const },
      { id: 'author', name: 'Author', type: 'created_by' as const },
      { id: 'edited', name: 'Edited', type: 'last_edited_time' as const },
      { id: 'editor', name: 'Editor', type: 'last_edited_by' as const },
      { id: 'relation', name: 'Relation', type: 'relation' as const, relation: { databaseId: source.id } },
      { id: 'rollup', name: 'Rollup', type: 'rollup' as const, rollup: {
        relationPropertyId: 'relation', propertyId: 'title', aggregation: 'count' as const,
      } },
    ]) await f.mutate({ type: 'property.add', property });
    const stamp = new Date().toISOString();
    const data = await f.mutate({ type: 'row.add', row: {
      id: 'commented', createdAt: stamp, updatedAt: stamp,
      cells: { title: 'Property thread row', note: 'Assigned note', blank: '   ', zero: 0, checked: false, 'empty-list': [] },
    } });
    const row = data.rows[0];
    const checkbox = data.schema.properties.find(({ id }) => id === 'checked')!;
    assert.equal(supportsPropertyComments(checkbox, 'table'), false);
    assert.equal(canCommentOnProperty(row, checkbox, 'table'), false);
    assert.equal(canCommentOnProperty(row, checkbox), true);
    assert.equal(canCommentOnProperty(row, data.schema.properties.find(({ id }) => id === 'zero')!, 'table'), true);

    const opening = await f.req('owner', `${f.endpoint}/row/${row.id}/page`);
    assert.equal(opening.status, 200);
    const { pageId } = await opening.json() as { pageId: string };
    const path = `/api/comments/${pageId}`;
    const summaryPath = `${f.endpoint}/property-comments`;
    const plainDoc = await f.create('Unrelated document', 'doc');
    const shareUser = async (id: string, user: string, permission: 'view' | 'comment') => {
      const response = await f.req('owner', `/api/pages/${id}/sharing/people`, 'POST', {
        email: `${user}@example.test`, permission,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    assert.equal((await f.req('owner', `/api/comments/${plainDoc.id}`, 'POST', { text: 'Invalid', propertyId: 'note' })).status, 400);
    await shareUser(pageId, 'member', 'comment');
    assert.equal((await f.req('member', path, 'POST', { text: 'Private parent', propertyId: 'note' })).status, 400);
    assert.equal((await f.req('member', summaryPath)).status, 403);
    assert.equal((await f.req('member', `${summaryPath}?scope=page`)).status, 403);
    await shareUser(f.page.id, 'member', 'comment');
    await shareUser(f.page.id, 'other', 'view');
    assert.equal((await f.req('other', path, 'POST', { text: 'Forbidden', propertyId: 'note' })).status, 403);
    for (const propertyId of ['title', 'blank', 'empty-list', 'computed', 'created', 'author', 'edited', 'editor', 'rollup', 'not-a-property']) {
      assert.equal((await f.req('member', path, 'POST', { text: 'Invalid property', propertyId })).status, 400, propertyId);
    }
    assert.equal((await f.req('member', path, 'POST', { text: 'Mixed anchors', propertyId: 'note', blockId: 'body' })).status, 400);
    assert.equal((await f.req('member', path, 'POST', { text: 'Mixed selection', propertyId: 'note', blockId: 'body', textAnchor: {
      ranges: [{ blockId: 'body', start: 0, end: 1, quote: 'a' }],
    } })).status, 400);
    const comment = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const note = await comment(await f.req('member', path, 'POST', { text: 'Internal property thread', propertyId: 'note' }));
    assert.equal(note.propertyId, 'note');
    assert.equal(note.blockId, undefined);
    const zero = await comment(await f.req('member', path, 'POST', { text: 'Internal zero discussion', propertyId: 'zero' }));
    const unchecked = await comment(await f.req('member', path, 'POST', { text: 'Internal false discussion', propertyId: 'checked' }));
    assert.equal((await f.req('member', path, 'POST', { text: 'Invalid reply', propertyId: 'note', parentId: note.id })).status, 400);
    const reply = await comment(await f.req('member', path, 'POST', { text: 'Internal property reply', parentId: note.id }));
    assert.equal(reply.propertyId, undefined);
    const list = async () => {
      const response = await f.req('other', path);
      assert.equal(response.status, 200);
      return (await response.json() as { comments: Comment[] }).comments;
    };
    assert.deepEqual(await list(), [note, zero, unchecked, reply]);
    const summary = async (response = f.req('other', summaryPath)) => {
      const result = await response;
      assert.equal(result.status, 200, await result.clone().text());
      assert.equal(result.headers.get('Cache-Control'), 'no-store');
      return result.json();
    };
    const expected = { items: ['checked', 'note', 'zero'].map((propertyId) => ({ rowId: 'commented', propertyId, count: 1 })) };
    assert.deepEqual(await summary(), expected);
    assert.equal((await f.req('member', `${path}/${note.id}/resolve`, 'PUT')).status, 200);
    assert.deepEqual(await summary(), { items: expected.items.filter(({ propertyId }) => propertyId !== 'note') });
    assert.equal((await f.req('member', `${path}/${note.id}/resolve`, 'PUT')).status, 200);
    const prepare = f.db.prepare.bind(f.db), batch = f.db.batch.bind(f.db);
    const guardedWrites = new WeakSet<ReturnType<typeof prepare>>();
    let cleared = false;
    f.db.prepare = (sql) => {
      const statement = prepare(sql);
      if (!sql.includes('INSERT INTO comments(') || !sql.includes('JOIN pages_meta row_page')) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: unknown[]) => {
        const bound = bind(...values);
        guardedWrites.add(bound);
        return bound;
      };
      return statement;
    };
    f.db.batch = async (statements) => {
      if (!cleared && statements.some((statement) => guardedWrites.has(statement))) {
        cleared = true;
        await f.mutate({ type: 'row.update', id: row.id, cells: { note: null } });
      }
      return batch(statements);
    };
    try {
      assert.equal((await f.req('member', path, 'POST', { text: 'Racing root', propertyId: 'note' })).status, 409);
      assert.equal(cleared, true);
    } finally {
      f.db.prepare = prepare;
      f.db.batch = batch;
    }
    assert.equal((await f.req('member', path, 'POST', { text: 'Empty note root', propertyId: 'note' })).status, 400);
    assert.equal((await f.req('member', path, 'POST', { text: 'Reply after clearing', parentId: note.id })).status, 200);
    assert.deepEqual(await summary(), expected);

    const share = await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', { access: 'link', permission: 'comment' });
    assert.equal(share.status, 200);
    const visit = await f.req('', `/api/link-pages/${f.page.id}`);
    const cookie = visit.headers.get('set-cookie')!.split(';')[0];
    const headers = { cookie, 'X-Link-Page-Id': f.page.id };
    assert.deepEqual(await summary(f.req('', summaryPath, 'GET', undefined, headers)), expected);
    assert.equal((await f.req('', summaryPath, 'GET', undefined, { ...headers, 'X-Link-Page-Id': pageId })).status, 401);
    const visitor = await comment(await f.req('', path, 'POST', { text: 'Internal scoped property comment', propertyId: 'zero' }, {
      ...headers, 'X-Link-Page-Id': pageId,
    }));
    assert.equal(visitor.propertyId, 'zero');
    const withVisitor = { items: expected.items.map((item) => item.propertyId === 'zero' ? { ...item, count: 2 } : item) };
    assert.deepEqual(await summary(), withVisitor);

    const scopeSummary = (scope: 'page' | 'all') => summary(f.req('other', `${summaryPath}?scope=${scope}`));
    assert.deepEqual(await scopeSummary('page'), { items: [], rows: [] });
    const pageThread = await comment(await f.req('member', path, 'POST', { text: 'Internal page discussion' }));
    const resolvedPageThread = await comment(await f.req('member', path, 'POST', { text: 'Resolved page discussion' }));
    const pageReply = await comment(await f.req('member', path, 'POST', { text: 'Internal page reply', parentId: pageThread.id }));
    const nestedPageReply = await comment(await f.req('member', path, 'POST', { text: 'Internal nested reply', parentId: pageReply.id }));
    const resolvedPageReply = await comment(await f.req('member', path, 'POST', { text: 'Resolved page reply', parentId: resolvedPageThread.id }));
    const deletedPageReply = await comment(await f.req('member', path, 'POST', { text: 'Deleted page reply', parentId: pageThread.id }));
    const blockThread = await comment(await f.req('member', path, 'POST', { text: 'Internal block discussion', blockId: 'body' }));
    const selectedThread = await comment(await f.req('member', path, 'POST', {
      text: 'Internal selected discussion', blockId: 'body', textAnchor: { ranges: [{ blockId: 'body', start: 0, end: 1, quote: 'P' }] },
    }));
    const toggle = (commentId: string) => f.req('member', `${path}/${commentId}/resolve`, 'PUT');
    assert.equal((await toggle(resolvedPageThread.id)).status, 200);
    assert.deepEqual(await scopeSummary('page'), { items: [], rows: [{ rowId: 'commented', count: 4 }] });
    assert.equal((await f.req('member', `${path}/${deletedPageReply.id}`, 'DELETE')).status, 200);
    const pageCounts = [{ rowId: 'commented', count: 3 }];
    assert.deepEqual(await scopeSummary('page'), { items: [], rows: pageCounts });
    assert.deepEqual(await scopeSummary('all'), { ...withVisitor, rows: pageCounts });
    assert.deepEqual(await summary(), withVisitor);
    assert.equal((await toggle(pageThread.id)).status, 200);
    assert.deepEqual(await scopeSummary('all'), { ...withVisitor, rows: [] });
    assert.equal((await toggle(pageThread.id)).status, 200);
    assert.deepEqual(await summary(f.req('', `${summaryPath}?scope=page`, 'GET', undefined, headers)), { items: [], rows: pageCounts });
    assert.deepEqual(await summary(f.req('', `${summaryPath}?scope=all`, 'GET', undefined, headers)), { ...withVisitor, rows: pageCounts });
    assert.equal((await f.req('', `${summaryPath}?scope=all`, 'GET', undefined, { ...headers, 'X-Link-Page-Id': pageId })).status, 401);
    assert.equal((await f.req('other', `${summaryPath}?scope=invalid`)).status, 400);

    const editedNote = await comment(await f.req('member', `${path}/${note.id}`, 'PATCH', {
      text: 'Edited internal property thread', expectedText: note.text,
    }));
    assert.ok(editedNote.editedAt !== undefined && editedNote.editedAt >= note.createdAt);
    assert.deepEqual(editedNote, { ...note, text: 'Edited internal property thread', editedAt: editedNote.editedAt });
    assert.deepEqual(await summary(), withVisitor);
    const publishing = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', { title: 'Public database', content: '{}' });
    assert.equal(publishing.status, 200, await publishing.clone().text());
    const { publication: { slug } } = await publishing.json() as { publication: { slug: string } };
    const { content } = await (await f.req('', `/api/public/${slug}`)).json() as { content: string };
    assert.ok(content.includes('Property thread row'));
    for (const anchor of [editedNote, zero, reply, visitor, pageThread, pageReply, nestedPageReply, resolvedPageReply, blockThread, selectedThread]) {
      assert.equal(content.includes(anchor.id), false);
      assert.equal(content.includes(anchor.text), false);
    }

    await f.mutate({ type: 'row.delete', id: row.id });
    assert.deepEqual(await summary(), { items: [] });
    assert.deepEqual(await scopeSummary('all'), { items: [], rows: [] });
    const deleted = await f.db.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').bind(pageId).first<{ trash_id: string }>();
    assert.ok(deleted);
    assert.equal((await f.req('owner', `/api/trash/${deleted.trash_id}/restore`, 'POST')).status, 200);
    assert.deepEqual((await list()).find(({ id }) => id === note.id), editedNote);
    assert.deepEqual(await summary(), withVisitor);
    assert.deepEqual(await scopeSummary('all'), { ...withVisitor, rows: pageCounts });
    await f.mutate({ type: 'property.delete', id: 'note' });
    assert.deepEqual(await summary(), { items: withVisitor.items.filter(({ propertyId }) => propertyId !== 'note') });
    assert.equal((await f.req('member', path, 'POST', { text: 'Reply after deletion', parentId: note.id })).status, 200);
  } finally {
    await f.close();
  }
});

test('page analytics records unique visits, respects both privacy preferences and follows the exact page generation', async () => {
  const f = await fixture();
  try {
    await f.addRow('analytics-row', 'Post');
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/analytics-row/page`)).json() as { pageId: string };
    const path = `/api/pages/${pageId}`;
    const account = '/api/preferences/page-views';
    const analytics = `${path}/analytics`;
    const hints = { 'X-Quilt-Time-Zone': 'Asia/Seoul' };
    const stats = async (days = 28) => {
      const response = await f.req('owner', `${analytics}?days=${days}`, 'GET', undefined, hints);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as PageAnalytics;
    };
    const visit = async (actor: string, eventId = crypto.randomUUID()) => {
      const response = await f.req(actor, `${path}/views`, 'POST', { eventId });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { recorded: boolean }).recorded;
    };
    const share = (permission: 'view' | 'edit') => f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission });
    assert.equal((await f.req('owner', `${path}?feedReactions=true`)).status, 200);
    assert.equal((await stats()).views, 0);
    assert.equal((await f.req('other', analytics)).status, 403);
    assert.equal((await f.req('', `${path}/views`, 'POST', { eventId: crypto.randomUUID() })).status, 401);
    assert.equal((await f.req('owner', `${analytics}?days=180`)).status, 400);
    assert.equal((await f.req('owner', `${path}/views`, 'POST', { eventId: '..' })).status, 400);
    assert.equal((await share('view')).status, 200);
    assert.equal((await f.req('member', analytics)).status, 403);
    const id = crypto.randomUUID();
    assert.deepEqual((await Promise.all([visit('owner', id), visit('owner', id)])).sort(), [false, true]);
    assert.equal(await visit('owner'), true);
    const anonymous = await stats(7);
    assert.deepEqual([anonymous.views, anonymous.uniqueViewers, anonymous.days.length, anonymous.viewers], [2, 1, 7, []]);
    assert.equal(anonymous.days.reduce((total, day) => total + day.views, 0), 2);
    const dateInSeoul = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', dateStyle: 'short' }).format(new Date());
    assert.equal(anonymous.days.at(-1)!.date, dateInSeoul);
    assert.equal((await f.req('member', `${path}/view-preferences`, 'PUT', { mode: 'record' })).status, 200);
    assert.equal(await visit('member'), true);
    const shared = await stats(90);
    assert.deepEqual([shared.views, shared.uniqueViewers, shared.days.length], [3, 2, 90]);
    assert.deepEqual(shared.viewers.map(({ id, name }) => [id, name]), [['member', 'Member']]);
    assert.equal((await f.req('member', account, 'PUT', { mode: 'off' })).status, 200);
    assert.equal(await visit('member'), false);
    assert.equal((await f.req('member', account, 'PUT', { mode: 'record' })).status, 200);
    assert.equal((await f.req('member', `${path}/view-preferences`, 'PUT', { mode: 'off' })).status, 200);
    assert.equal(await visit('member'), false);
    assert.equal((await share('edit')).status, 200);
    assert.equal((await f.req('member', analytics)).status, 200);
    assert.equal((await stats()).views, 3);
    assert.equal((await f.req('owner', account, 'PUT', { mode: 'record' })).status, 200);
    assert.equal(await visit('owner'), true);
    const mixed = await stats();
    assert.deepEqual([mixed.views, mixed.uniqueViewers], [4, 2]);
    await f.mutate({ type: 'row.delete', id: 'analytics-row' });
    assert.equal((await f.req('owner', analytics)).status, 404);
    const deleted = await f.db.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').bind(pageId)
      .first<{ trash_id: string }>();
    assert.ok(deleted);
    assert.equal((await f.req('owner', `/api/trash/${deleted.trash_id}/restore`, 'POST')).status, 200);
    assert.equal((await stats()).views, 4);
    assert.equal(await visit('member'), false);
    const nextYear = Date.now() + 366 * 86_400_000;
    await prunePageAnalytics(f.db.binding(), nextYear);
    assert.equal((await stats()).views, 0);
  } finally {
    await f.close();
  }
});

test('only a workspace owner can pause page analytics across all delivery surfaces', async () => {
  const f = await fixture();
  try {
    f.db.sqlite.prepare("INSERT INTO workspace_members VALUES (?,'member','member',1)").run(f.workspace.id);
    const other = await (await f.req('owner', '/api/workspaces', 'POST', { name: 'Separate workspace' })).json() as { workspace: Workspace };
    const page = await f.create('Workspace analytics', 'doc');
    const separate = await f.create('Independent analytics', 'doc', other.workspace.id);
    const path = `/api/pages/${page.id}`;
    const policy = `/api/workspaces/${f.workspace.id}/page-analytics`;
    const live = `/api/link-pages/${page.id}`;
    const stats = async (pagePath = path) => {
      const response = await f.req('owner', `${pagePath}/analytics`);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as PageAnalytics;
    };
    const visit = (target: string, user: string, headers?: Record<string, string>) =>
      f.req(user, `${target}/views`, 'POST', { eventId: crypto.randomUUID() }, headers);
    await f.req('owner', `${path}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    await f.req('owner', `${path}/sharing/people`, 'POST', { email: 'member@example.test', permission: 'edit' });
    const published = await f.req('owner', `/api/hosting/pages/${page.id}/publication`, 'PUT',
      { title: page.title, content: templateBody('Workspace public body') });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const publicSite = `/api/public/${slug}`;

    assert.deepEqual(await (await f.req('owner', policy)).json(), { enabled: true });
    assert.equal((await f.req('member', policy)).status, 403);
    assert.equal((await f.req('member', policy, 'PUT', { enabled: false })).status, 403);
    assert.equal((await f.req('owner', policy, 'PUT', { enabled: 0 })).status, 400);
    assert.deepEqual(await (await visit(path, 'owner')).json(), { recorded: true });
    assert.equal((await f.req('member', `${path}/analytics`)).status, 200);
    assert.equal((await stats()).views, 1);
    assert.deepEqual(await (await f.req('owner', policy, 'PUT', { enabled: false })).json(), { enabled: false });
    assert.deepEqual(await (await f.req('owner', policy)).json(), { enabled: false });
    const scopeHeader = { 'X-Workspace-Id': other.workspace.id };
    assert.equal((await f.req('owner', `${path}/analytics`, 'GET', undefined, scopeHeader)).status, 403);
    assert.equal((await f.req('member', `${path}/analytics`)).status, 403);
    assert.deepEqual(await (await f.req('owner', `${path}/view-preferences`)).json(),
      { accountMode: 'anonymous', pageMode: 'default', workspaceEnabled: false });
    for (const [target, actor] of [[path, 'owner'], [live, ''], [publicSite, '']] as const) {
      const stillReadable = await f.req(actor, target);
      assert.equal(stillReadable.status, 200);
      const suppressed = await visit(target, actor, actor ? scopeHeader : undefined);
      assert.equal(suppressed.status, 200);
      assert.deepEqual(await suppressed.json(), { recorded: false });
      assert.equal(suppressed.headers.has('Set-Cookie'), false);
    }
    assert.deepEqual(await (await visit(`/api/pages/${separate.id}`, 'owner')).json(), { recorded: true });
    assert.equal((await stats(`/api/pages/${separate.id}`)).views, 1);
    assert.deepEqual(await (await f.req('owner', policy, 'PUT', { enabled: true })).json(), { enabled: true });
    assert.equal((await stats()).views, 1);
    assert.deepEqual(await (await visit(publicSite, '')).json(), { recorded: true });
    const resumed = await stats();
    assert.deepEqual([resumed.views, resumed.uniqueViewers], [2, 2]);
  } finally {
    await f.close();
  }
});

test('anonymous public visits use a page-scoped browser key and only count while access is current', async () => {
  const f = await fixture();
  try {
    const page = await f.create('Public analytics', 'doc');
    const path = `/api/pages/${page.id}`;
    const live = `/api/link-pages/${page.id}`;
    const publishedPath = `/api/hosting/pages/${page.id}/publication`;
    const linked = await f.req('owner', `${path}/sharing`, 'PUT', { access: 'link', permission: 'view' });
    assert.equal(linked.status, 200);
    const published = await f.req('owner', publishedPath, 'PUT', { title: page.title, content: templateBody('Public body') });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const site = `/api/public/${slug}`;
    const stats = async () => {
      const response = await f.req('owner', `${path}/analytics`);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as PageAnalytics;
    };
    const summary = async () => {
      const { views, uniqueViewers, viewers } = await stats();
      return { views, uniqueViewers, names: viewers.map(({ id }) => id) };
    };
    const visit = (url: string, options: { actor?: string; eventId?: string; headers?: Record<string, string> } = {}) =>
      f.req(options.actor ?? '', `${url}/views`, 'POST', { eventId: options.eventId ?? crypto.randomUUID() }, options.headers);
    for (const url of [site, live]) {
      const preview = await f.req('', url);
      assert.equal(preview.status, 200);
      assert.doesNotMatch(preview.headers.get('Set-Cookie') ?? '', /quilt\.public-view/);
      assert.equal((await visit(url, { headers: { Origin: 'https://example.test' } })).status, 403);
      assert.equal((await visit(url, { eventId: 'malformed' })).status, 400);
      const optedOut = await visit(url, { headers: { 'Sec-GPC': '1' } });
      assert.deepEqual(await optedOut.json(), { recorded: false });
      assert.equal(optedOut.headers.has('Set-Cookie'), false);
    }
    assert.deepEqual(await summary(), { views: 0, uniqueViewers: 0, names: [] });
    const eventId = crypto.randomUUID();
    const first = await visit(site, { eventId });
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual(await first.json(), { recorded: true });
    const cookieHeader = first.headers.get('Set-Cookie')!;
    assert.match(cookieHeader, /^quilt\.public-view=.*HttpOnly/i);
    const cookie = cookieHeader.split(';')[0]!;
    assert.deepEqual(await (await visit(site, { headers: { cookie }, eventId })).json(), { recorded: false });
    assert.deepEqual(await (await visit(live, { headers: { cookie } })).json(), { recorded: true });
    assert.deepEqual(await summary(), { views: 2, uniqueViewers: 1, names: [] });
    assert.deepEqual(await (await visit(site)).json(), { recorded: true });
    assert.deepEqual(await (await visit(site)).json(), { recorded: true });
    assert.deepEqual(await summary(), { views: 4, uniqueViewers: 3, names: [] });
    assert.equal((await f.req('owner', '/api/preferences/page-views', 'PUT', { mode: 'record' })).status, 200);
    assert.deepEqual(await (await visit(path, { actor: 'owner' })).json(), { recorded: true });
    const signedIn = await visit(site, { actor: 'owner' });
    assert.deepEqual(await signedIn.json(), { recorded: true });
    assert.equal(signedIn.headers.has('Set-Cookie'), false);
    assert.deepEqual(await summary(), { views: 6, uniqueViewers: 4, names: ['owner'] });
    assert.equal((await f.req('owner', `${path}/view-preferences`, 'PUT', { mode: 'off' })).status, 200);
    for (const url of [site, live]) {
      assert.deepEqual(await (await visit(url, { actor: 'owner' })).json(), { recorded: false });
    }
    assert.equal((await f.req('owner', publishedPath, 'DELETE')).status, 200);
    assert.equal((await visit(site, { headers: { cookie } })).status, 404);
    assert.equal((await f.req('owner', `${path}/sharing`, 'PUT', { access: 'restricted', permission: 'view' })).status, 200);
    assert.equal((await visit(live, { headers: { cookie } })).status, 404);
    assert.deepEqual(await summary(), { views: 6, uniqueViewers: 4, names: ['owner'] });
  } finally {
    await f.close();
  }
});

test('a published database records visits only for row pages included in its frozen publication', async () => {
  const f = await fixture();
  try {
    const createRow = async (rowId: string) => {
      await f.addRow(rowId);
      const result = await f.req('owner', `${f.endpoint}/row/${rowId}/page`);
      assert.equal(result.status, 200, await result.clone().text());
      const { pageId } = await result.json() as { pageId: string };
      assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: templateBody(rowId) })).status, 200);
      return pageId;
    };
    const visible = await createRow('published-post');
    const restricted = await createRow('private-post');
    assert.equal((await f.req('owner', `/api/pages/${visible}/sharing`, 'PUT', {
      access: 'link', permission: 'view',
    })).status, 200);
    const published = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', { title: 'News', content: '{}' });
    assert.equal(published.status, 200, await published.clone().text());
    const { publication: { slug } } = await published.json() as { publication: { slug: string } };
    const publishedApi = `/api/public/${slug}`;
    const visitRow = (id: string) => f.req('', `${publishedApi}/rows/${id}/views`, 'POST', { eventId: crypto.randomUUID() });
    const count = async (id: string) => (await (await f.req('owner', `/api/pages/${id}/analytics`)).json() as PageAnalytics).views;
    assert.equal(await count(visible), 0);
    assert.equal((await visitRow('private-post')).status, 404);
    assert.equal((await visitRow(visible)).status, 404);
    const visit = await visitRow('published-post');
    assert.equal(visit.status, 200, await visit.clone().text());
    assert.deepEqual(await visit.json(), { recorded: true });
    assert.equal(await count(visible), 1);
    assert.equal(await count(restricted), 0);
    assert.equal(await count(f.page.id), 0);
    assert.equal((await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'DELETE')).status, 200);
    assert.equal((await visitRow('published-post')).status, 404);
    assert.equal(await count(visible), 1);
  } finally {
    await f.close();
  }
});

test('database-hosted linked views retain source permissions and keep their settings on the host', async () => {
  const f = await fixture();
  try {
    const source = await f.create('Linked tasks');
    const sourcePath = `/api/database/${source.id}`;
    const linksPath = `${f.endpoint}/linked-sources`;
    const id = crypto.randomUUID();
    const linkPath = `/api/database/linked/${id}`;
    const record = { id, sourceId: source.id };
    const sourceShare = `/api/pages/${source.id}/sharing/people`;
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    assert.equal((await f.req('member', linksPath, 'POST', record)).status, 403);
    const attached = await f.req('owner', linksPath, 'POST', record);
    assert.equal(attached.status, 200, await attached.clone().text());
    assert.deepEqual(await attached.json(), { id });
    assert.equal((await f.req('owner', linksPath, 'POST', record)).status, 200);
    assert.equal((await f.req('owner', linksPath, 'POST', { id: crypto.randomUUID(), sourceId: f.page.id })).status, 400);
    assert.deepEqual(await (await f.req('member', linksPath)).json(), { views: [{ id }] });
    assert.equal((await f.req('member', linkPath)).status, 403);
    assert.equal((await f.req('owner', sourceShare, 'POST', { email: 'member@example.test', permission: 'view' })).status, 200);
    const linked = await f.req('member', linkPath);
    assert.equal(linked.status, 200, await linked.clone().text());
    const { data, viewRevision, canConfigure } = await linked.json() as { data: DbData; viewRevision: string; canConfigure: boolean };
    assert.equal(data.permission, 'view');
    assert.equal(canConfigure, true);
    assert.equal((await f.req('member', linkPath, 'PATCH', { viewRevision, view: {
      ...data.views[0], name: 'Local linked settings', filters: [{ id: 'host-only', propertyId: 'title', operator: 'is_not_empty' }],
    } })).status, 200);
    const original = await (await f.req('owner', sourcePath)).json() as DbData;
    assert.deepEqual(original.views[0].filters, []);
    assert.equal((await f.get()).views.length, 1);
    const duplicateId = crypto.randomUUID();
    const duplicate = await f.req('owner', linksPath, 'POST', { id: duplicateId, sourceId: source.id, viewId: id });
    assert.equal(duplicate.status, 200, await duplicate.clone().text());
    const ownerList = await (await f.req('owner', linksPath)).json() as { views: Array<{ view: { name: string } }> };
    assert.deepEqual(ownerList.views.map(({ view }) => view.name), ['Local linked settings', 'Local linked settings (1)']);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('owner', `${linksPath}/${id}?source=1`, 'DELETE')).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    assert.equal((await f.req('owner', `${linksPath}/${id}?source=1`, 'DELETE')).status, 200);
    assert.deepEqual(await (await f.req('owner', linksPath)).json(), { views: [] });
    assert.equal((await f.req('owner', linkPath)).status, 404);
    assert.equal((await f.req('owner', `/api/database/linked/${duplicateId}`)).status, 404);
    assert.equal((await f.req('member', sourcePath)).status, 200);
  } finally { await f.close(); }
});

test('owned data sources keep their rows and inherit the containing database permissions after restore', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID(), extraView = crypto.randomUUID();
    const sourcePath = `/api/database/${id}`, ownedPath = `${f.endpoint}/owned-sources`, linksPath = `${f.endpoint}/linked-sources`;
    const share = `/api/pages/${f.page.id}/sharing/people`;
    assert.equal((await f.req('owner', share, 'POST', { email: 'member@example.test', permission: 'edit' })).status, 200);
    assert.equal((await f.req('other', ownedPath, 'POST', { id })).status, 403);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await f.req('member', ownedPath, 'POST', { id })).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const created = await Promise.all([f.req('member', ownedPath, 'POST', { id }), f.req('member', ownedPath, 'POST', { id })]);
    assert.deepEqual(created.map(({ status }) => status).sort(), [200, 201], (await Promise.all(created.map((r) => r.clone().text()))).join('\n'));
    for (const response of created) assert.deepEqual(await response.json(), { id, sourceId: id });
    assert.equal((await f.req('owner', ownedPath, 'POST', { id })).status, 409);
    assert.equal((await f.req('member', `${sourcePath}/owned-sources`, 'POST', { id: extraView })).status, 409);
    assert.equal((await f.req('member', sourcePath)).status, 200);
    assert.equal((await f.req('other', sourcePath)).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${id}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 403);
    assert.equal((await f.req('owner', `/api/hosting/pages/${id}/publication`, 'PUT', { title: 'Public', content: '{}' })).status, 404);
    const { views } = await (await f.req('member', linksPath)).json() as { views: DatabaseSourceView[] };
    assert.deepEqual(views.map((view) => [view.sourceId, view.owned, view.view?.type]), [[id, true, 'table']]);
    const now = new Date().toISOString();
    const addRow: DbMutation = { type: 'row.add', row: { id: 'secondary', cells: { title: 'Independent row' }, createdAt: now, updatedAt: now } };
    const added = await f.req('member', `${sourcePath}/mutate`, 'POST', addRow);
    assert.equal(added.status, 200, await added.clone().text());
    assert.equal((await f.get()).rows.length, 0);
    const linked = await (await f.req('member', `/api/database/linked/${id}`)).json() as { data: DbData };
    assert.equal(linked.data.rows[0]?.cells.title, 'Independent row');
    assert.equal((await f.req('owner', `${linksPath}/${id}?source=1`, 'DELETE')).status, 409);
    assert.equal((await f.req('owner', `${linksPath}/${id}`, 'DELETE')).status, 409);
    assert.equal((await f.req('owner', linksPath, 'POST', { id: extraView, sourceId: id, viewId: id })).status, 200);
    const unrelatedHost = await f.create('Other database');
    const externalView = crypto.randomUUID();
    assert.equal((await f.req('owner', `/api/database/${unrelatedHost.id}/linked-sources`, 'POST',
      { id: externalView, sourceId: id })).status, 200);
    const deleteSource = (views: number, actor = 'owner') => f.req(actor, `${ownedPath}/${id}?views=${views}`, 'DELETE');
    assert.equal((await f.req('owner', `/api/database/${unrelatedHost.id}/owned-sources/${id}?views=2`, 'DELETE')).status, 404);
    assert.equal((await deleteSource(1)).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: true });
    assert.equal((await deleteSource(2)).status, 409);
    assert.equal((await f.req('owner', `/api/pages/${id}`, 'DELETE')).status, 409);
    await f.mutate({ type: 'database.lock', scope: 'everyone', locked: false });
    const opened = await f.req('member', `${sourcePath}/row/secondary/page`);
    assert.equal(opened.status, 200, await opened.clone().text());
    const { pageId: rowPageId } = await opened.json() as { pageId: string };
    assert.equal((await f.req('member', `/api/pages/${rowPageId}/content`, 'PUT', { content: 'Source row notes' })).status, 200);
    assert.equal((await f.req('owner', share, 'POST', { email: 'other@example.test', permission: 'view' })).status, 200);
    assert.equal((await deleteSource(2, 'other')).status, 403);
    assert.equal((await f.req('owner', `${share}/member`, 'DELETE')).status, 200);
    assert.equal((await f.req('member', sourcePath)).status, 403);
    const trashed = await deleteSource(2);
    assert.equal(trashed.status, 200, await trashed.clone().text());
    const { trashId } = await trashed.json() as { trashId: string };
    assert.deepEqual(await (await f.req('owner', linksPath)).json(), { views: [] });
    assert.equal((await f.req('owner', sourcePath)).status, 404);
    assert.equal((await f.req('owner', `/api/database/linked/${externalView}`)).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${rowPageId}`)).status, 404);
    const restored = await f.req('owner', `/api/trash/${trashId}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    const { sourceView } = await restored.json() as { sourceView: { databaseId: string; viewId: string } };
    assert.deepEqual(sourceView, { databaseId: f.page.id, viewId: id });
    const restoredSource = await (await f.req('owner', sourcePath)).json() as DbData;
    assert.equal(restoredSource.rows[0]?.cells.title, 'Independent row');
    assert.equal(restoredSource.rows[0]?.pageId, rowPageId);
    const restoredPage = await f.req('owner', `/api/pages/${rowPageId}`);
    assert.equal(restoredPage.status, 200);
    assert.equal((await restoredPage.json() as { content: string }).content, 'Source row notes');
    assert.equal((await f.req('owner', `/api/database/linked/${id}`)).status, 200);
    assert.equal((await f.req('owner', `/api/database/linked/${extraView}`)).status, 200);
    assert.equal((await f.req('owner', `/api/database/linked/${externalView}`)).status, 200);
    assert.equal((await f.req('member', sourcePath)).status, 403);
    for (let index = 2; index < 30; index++) {
      const view = await f.req('owner', linksPath, 'POST', { id: crypto.randomUUID(), sourceId: id, viewId: id });
      assert.equal(view.status, 200, await view.clone().text());
    }
    const replacementId = crypto.randomUUID();
    assert.equal((await f.req('owner', ownedPath, 'POST', { id: replacementId })).status, 409);
    const destructive = await deleteSource(30);
    assert.equal(destructive.status, 200, await destructive.clone().text());
    const { trashId: permanentId } = await destructive.json() as { trashId: string };
    assert.equal((await f.req('owner', ownedPath, 'POST', { id: replacementId })).status, 201);
    assert.equal((await f.req('owner', `/api/trash/${permanentId}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM database_owned_sources WHERE source_id=?').get(id), undefined);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM linked_database_views WHERE source_id=?').get(id)?.count, 0);
  } finally { await f.close(); }
});

test('the primary data source can be trashed and restored without changing its containing database ID', async () => {
  const f = await fixture();
  try {
    const ownedId = crypto.randomUUID(), externalLinkId = crypto.randomUUID();
    const links = `${f.endpoint}/linked-sources`, owned = `${f.endpoint}/owned-sources`;
    const trashPrimary = (count = 1) => f.req('owner', `${owned}/${f.page.id}?views=${count}`, 'DELETE');
    assert.equal((await trashPrimary()).status, 409);
    assert.equal((await f.req('owner', owned, 'POST', { id: ownedId })).status, 201);
    const host = await f.create('Other database linking the original source');
    assert.equal((await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id: externalLinkId, sourceId: f.page.id })).status, 200);
    await f.addRow('legacy-row', 'Primary row');
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/legacy-row/page`)).json() as { pageId: string };
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: 'Primary row notes' })).status, 200);
    const stamp = new Date().toISOString();
    assert.equal((await f.req('owner', `/api/database/${ownedId}/mutate`, 'POST',
      { type: 'row.add', row: { id: 'remain', cells: { title: 'Remaining row' }, createdAt: stamp, updatedAt: stamp } })).status, 200);
    const shared = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', { title: 'Public database', content: '{}' });
    assert.equal(shared.status, 200);
    const { publication: { slug } } = await shared.json() as { publication: { slug: string } };
    assert.equal((await trashPrimary(2)).status, 409);
    const response = await trashPrimary();
    assert.equal(response.status, 200, await response.clone().text());
    const { trashId } = await response.json() as { trashId: string };
    const remaining = await (await f.req('owner', links)).json() as { primaryRetired: boolean; views: DatabaseSourceView[] };
    assert.equal(remaining.primaryRetired, true);
    assert.deepEqual(remaining.views.map(({ id, owned }) => [id, owned]), [[ownedId, true]]);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`)).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${pageId}`)).status, 404);
    assert.equal((await f.req('owner', `/api/database/linked/${externalLinkId}`)).status, 404);
    assert.equal((await f.req('', `/api/public/${slug}`)).status, 404);
    assert.equal((await f.req('owner', `/api/history/${f.page.id}`)).status, 404);
    assert.equal((await f.req('owner', `${owned}/${ownedId}?views=1`, 'DELETE')).status, 409);
    const deniedMove = await f.req('owner', `${owned}/${ownedId}/move`, 'POST', {
      id: crypto.randomUUID(), destinationId: host.id, moveViews: true, viewCount: 1,
    });
    assert.equal(deniedMove.status, 409);
    const preserved = await (await f.req('owner', `/api/database/${ownedId}`)).json() as DbData;
    assert.equal(preserved.rows[0]?.cells.title, 'Remaining row');
    const copied = await f.req('owner', `${f.endpoint}/duplicate`, 'POST', { withContent: true, requestId: 'retired-primary-copy' });
    assert.equal(copied.status, 201, await copied.clone().text());
    const { id: copiedHost } = await copied.json() as Page;
    assert.equal((await (await f.req('owner', `/api/database/${copiedHost}/linked-sources`)).json() as { primaryRetired: boolean }).primaryRetired, true);
    const restored = await f.req('owner', `/api/trash/${trashId}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual((await restored.json() as { sourceView: unknown }).sourceView, { databaseId: f.page.id, viewId: 'default' });
    assert.deepEqual((await f.get()).rows.map(({ pageId, cells }) => [pageId, cells.title]), [[pageId, 'Primary row']]);
    assert.equal((await (await f.req('owner', `/api/pages/${pageId}`)).json() as { content: string }).content, 'Primary row notes');
    assert.equal((await f.req('owner', `/api/database/linked/${externalLinkId}`)).status, 200);
    const trashAgain = await trashPrimary();
    assert.equal(trashAgain.status, 200, await trashAgain.clone().text());
    const { trashId: purgedId } = await trashAgain.json() as { trashId: string };
    assert.equal((await f.req('owner', `/api/trash/${purgedId}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM trash_meta WHERE page_id=?').get(pageId), undefined);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`)).status, 200);
  } finally { await f.close(); }
});

test('manual board card moves save grouping and order together in native and linked views', async () => {
  const f = await fixture();
  try {
    await f.mutate({ type: 'property.add', property: { id: 'state', name: 'State', type: 'select', options: [
      { id: 'ready', name: 'Ready', color: 'gray' }, { id: 'working', name: 'Working', color: 'blue' },
    ] } });
    await f.mutate({ type: 'property.add', property: { id: 'lane', name: 'Lane', type: 'select', options: [
      { id: 'regular', name: 'Regular', color: 'gray' }, { id: 'urgent', name: 'Urgent', color: 'red' },
    ] } });
    await f.addRow('moved', 'Move me', { state: 'ready', lane: 'regular' });
    await f.addRow('first', 'First card', { state: 'working', lane: 'urgent' });
    await f.addRow('last', 'Last card', { state: 'working', lane: 'urgent' });
    const [table] = (await f.get()).views;
    const originalOrder = ['moved', 'first', 'last'];
    const placedOrder = ['first', 'moved', 'last'];
    const board = await f.mutate({ type: 'view.add', view: { ...table!, id: 'board', type: 'board', name: 'Board',
      rowOrder: originalOrder, groupBy: 'state', subGroupBy: 'lane' } });
    const readBoard = (data: DbData) => data.views.find(({ id }) => id === 'board');
    const check = (data: DbData, rowOrder: string[], state: string, lane: string) => {
      assert.deepEqual(readBoard(data)?.rowOrder, rowOrder);
      assert.deepEqual(data.rows.find(({ id }) => id === 'moved')?.cells, { title: 'Move me', state, lane });
    };
    const action = { type: 'view.row.boardMove', id: 'board', rowId: 'moved', beforeId: 'last',
      cells: { state: 'working', lane: 'urgent' }, expectedRevision: board.revision, historyId: 'native_board_move' } as const;
    const write = (move: DbMutation) => f.req('owner', f.endpoint + '/mutate', 'POST', move);
    const history = (historyId: string, direction: 'undo' | 'redo') =>
      f.mutate({ type: 'row.history', historyId, direction, requestId: historyId + '_' + direction });

    assert.equal((await write({ ...action, cells: { title: 'Unexpected edit' } })).status, 400);
    check(await f.get(), originalOrder, 'ready', 'regular');
    const moved = await f.mutate(action);
    check(moved, placedOrder, 'working', 'urgent');
    assert.equal(moved.rowHistory?.changed, true);
    assert.equal((await write({ ...action, historyId: 'stale_board_move' })).status, 409);
    check(await history(action.historyId, 'undo'), originalOrder, 'ready', 'regular');
    check(await history(action.historyId, 'redo'), placedOrder, 'working', 'urgent');
    const sorted = await f.mutate({ type: 'view.update', id: 'board', patch: { sorts: [{ propertyId: 'title', direction: 'asc' }] } });
    assert.equal((await write({ ...action, expectedRevision: sorted.revision, historyId: 'sorted_board_move' })).status, 400);
    check(await f.get(), placedOrder, 'working', 'urgent');
    await f.mutate({ type: 'view.update', id: 'board', patch: { sorts: [] } });

    const host = await f.create('Linked board destination'), linkId = crypto.randomUUID();
    const linked = `/api/database/linked/${linkId}`;
    const link = await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id: linkId, sourceId: f.page.id });
    assert.equal(link.status, 200, await link.clone().text());
    const getLinked = async () => {
      const response = await f.req('owner', linked);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as { data: DbData; viewRevision: string };
    };
    const copy = await f.req('owner', linked + '/copy-view', 'POST', { sourceViewId: 'board', viewRevision: (await getLinked()).viewRevision });
    assert.equal(copy.status, 200, await copy.clone().text());
    const before = await getLinked();
    assert.equal(before.data.views[0]?.type, 'board');
    const linkedAction = { ...action, id: linkId, beforeId: 'first', cells: { state: 'ready', lane: 'regular' },
      expectedRevision: before.data.revision, historyId: 'linked_board_move' };
    const result = await f.req('owner', linked + '/row-move', 'POST', { action: linkedAction, viewRevision: before.viewRevision });
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await result.json() as { rowHistory?: { changed: boolean } }).rowHistory?.changed, true);
    check(await f.get(), placedOrder, 'ready', 'regular');
    assert.deepEqual((await getLinked()).data.views[0]?.rowOrder, originalOrder);
    check(await history(linkedAction.historyId, 'undo'), placedOrder, 'working', 'urgent');
    assert.deepEqual((await getLinked()).data.views[0]?.rowOrder, before.data.views[0]?.rowOrder);
    check(await history(linkedAction.historyId, 'redo'), placedOrder, 'ready', 'regular');
    assert.deepEqual((await getLinked()).data.views[0]?.rowOrder, originalOrder);
  } finally { await f.close(); }
});

test('a linked table can copy an original saved view while retaining its own settings and permission checks', async () => {
  const f = await fixture();
  try {
    const host = await f.create('Link destination'), other = await f.create('Unrelated database');
    const linkId = crypto.randomUUID();
    const linked = `/api/database/linked/${linkId}`;
    const [base] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...base!, id: 'saved', type: 'list', name: 'Saved list',
      filters: [{ id: 'saved-filter', propertyId: 'title', operator: 'contains', value: 'keep' }],
      sorts: [{ propertyId: 'title', direction: 'desc' }] } });
    await f.mutate({ type: 'view.add', view: { ...base!, id: 'survey', type: 'form', form: { questions: [{ propertyId: 'title' }] } } });
    assert.equal((await f.req('owner', `/api/database/${other.id}/mutate`, 'POST', {
      type: 'view.add', view: { ...base!, id: 'other-only', type: 'list', name: 'Unrelated list' },
    })).status, 200);
    assert.equal((await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id: linkId, sourceId: f.page.id })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${host.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission: 'edit' })).status, 200);
    assert.equal((await f.req('member', `${linked}/copy-views`)).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission: 'view' })).status, 200);
    const list = await f.req('member', `${linked}/copy-views`);
    assert.equal(list.status, 200, await list.clone().text());
    const { views, viewRevision } = await list.json() as { views: Pick<DbView, 'id' | 'name' | 'type'>[]; viewRevision: string };
    assert.deepEqual(views.map(({ id }) => id), ['default', 'saved']);
    const copy = (sourceViewId: string, revision = viewRevision) =>
      f.req('member', `${linked}/copy-view`, 'POST', { sourceViewId, viewRevision: revision });
    assert.equal((await copy('other-only')).status, 404);
    assert.equal((await copy('survey')).status, 404);
    assert.equal((await copy('saved', 'stale')).status, 409);
    const result = await copy('saved');
    assert.equal(result.status, 200, await result.clone().text());
    assert.deepEqual(await (await copy('saved')).json(), await result.json());
    await f.mutate({ type: 'view.update', id: 'saved', patch: { name: 'Renamed at source', filters: [] } });
    const { data } = await (await f.req('member', linked)).json() as { data: DbData };
    assert.equal(data.views[0]?.id, linkId);
    assert.equal(data.views[0]?.name, 'Saved list');
    assert.equal(data.views[0]?.type, 'list');
    assert.equal(data.views[0]?.filters[0]?.id, 'saved-filter');
    assert.deepEqual(data.views[0]?.sorts, [{ propertyId: 'title', direction: 'desc' }]);
  } finally { await f.close(); }
});

test('a saved document table connects one source in place and can copy its view', async () => {
  const f = await fixture();
  try {
    const document = await f.create('Linked document', 'doc'), anchorId = 'database-placeholder';
    const other = await f.create('Other candidate');
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table!, id: 'seed', name: 'Document source view',
      filters: [{ id: 'source-filter', propertyId: 'title', operator: 'is_not_empty' }],
    } });
    const connect = (source: string, id: string) => f.req('owner', `/api/database/${source}/linked`, 'POST', {
      id, pageId: document.id, anchorId, view: { ...table, id },
    });
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    const notYetSaved = await connect(f.page.id, first);
    assert.equal(notYetSaved.status, 409);
    assert.equal((await notYetSaved.json() as { code: string }).code, 'database-block-pending');
    assert.equal((await f.req('owner', `/api/pages/${document.id}/content`, 'PUT', {
      content: JSON.stringify([
        { id: 'before-link', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Before', styles: {} }], children: [] },
        { id: anchorId, type: 'linkedDatabase', props: {}, content: [], children: [] },
        { id: 'after-link', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'After', styles: {} }], children: [] },
      ]),
    })).status, 200);
    const attempts = await Promise.all([connect(f.page.id, first), connect(other.id, second)]);
    const index = attempts.findIndex((response) => response.status === 200);
    assert.notEqual(index, -1, await Promise.all(attempts.map((response) => response.clone().text())).then(JSON.stringify));
    assert.equal(attempts[1 - index]?.status, 409);
    const won = index === 0 ? first : second;
    const currentSource = index === 0 ? f.page.id : other.id;
    assert.equal((await connect(currentSource, won)).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT count(*) AS count FROM linked_database_views WHERE page_id=?').get(document.id)?.count, 1);
    const saved = await (await f.req('owner', `/api/pages/${document.id}`)).json() as { content: string };
    assert.deepEqual(JSON.parse(saved.content).map(({ id, props }: { id: string; props: { linkedViewId?: string } }) => [id, props.linkedViewId]),
      [['before-link', undefined], [anchorId, won], ['after-link', undefined]]);

    const copiedDoc = await f.create('Copy into document without a room', 'doc');
    delete f.host.bindings.APPEND_LINKED_DATABASE_VIEW;
    assert.equal((await f.req('owner', `/api/pages/${copiedDoc.id}/content`, 'PUT', {
      content: JSON.stringify([{ id: anchorId, type: 'linkedDatabase', props: {}, content: [], children: [] }]),
    })).status, 200);
    const freshId = crypto.randomUUID();
    assert.equal((await f.req('owner', `${f.endpoint}/linked`, 'POST', {
      id: freshId, pageId: copiedDoc.id, anchorId, view: { ...table, id: freshId },
    })).status, 200);
    const linked = `/api/database/linked/${freshId}`;
    const { viewRevision } = await (await f.req('owner', `${linked}/copy-views`)).json() as { viewRevision: string };
    const copied = await f.req('owner', `${linked}/copy-view`, 'POST', { viewRevision, sourceViewId: 'seed' });
    assert.equal(copied.status, 200, await copied.clone().text());
    const { data } = await (await f.req('owner', linked)).json() as { data: DbData };
    assert.equal(data.views[0]?.name, 'Document source view');
    assert.equal(data.views[0]?.filters[0]?.id, 'source-filter');
  } finally { await f.close(); }
});

test('a linked secondary source offers the views saved in its containing database', async () => {
  const f = await fixture();
  try {
    const source = crypto.randomUUID(), originView = crypto.randomUUID(), linkId = crypto.randomUUID();
    const host = await f.create('Link destination');
    assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: source })).status, 201);
    assert.equal((await f.req('owner', `${f.endpoint}/linked-sources`, 'POST', {
      id: originView, sourceId: source, viewId: source,
    })).status, 200);
    const original = `/api/database/linked/${originView}`;
    const originalSettings = await (await f.req('owner', original)).json() as { data: DbData; viewRevision: string };
    assert.equal((await f.req('owner', original, 'PATCH', { viewRevision: originalSettings.viewRevision,
      view: { ...originalSettings.data.views[0], name: 'Host saved view' },
    })).status, 200);
    assert.equal((await f.req('owner', `/api/database/${host.id}/linked-sources`, 'POST', { id: linkId, sourceId: source })).status, 200);
    const linked = `/api/database/linked/${linkId}`;
    const { views, viewRevision } = await (await f.req('owner', `${linked}/copy-views`)).json() as {
      views: Pick<DbView, 'id' | 'name'>[]; viewRevision: string;
    };
    assert.deepEqual(views.map(({ id }) => id), [source, originView]);
    assert.equal(views[1]?.name, 'Host saved view');
    const copied = await f.req('owner', `${linked}/copy-view`, 'POST', { sourceViewId: originView, viewRevision });
    assert.equal(copied.status, 200, await copied.clone().text());
    const { data } = await (await f.req('owner', linked)).json() as { data: DbData };
    assert.equal(data.views[0]?.name, 'Host saved view');
    assert.equal(data.views[0]?.id, linkId);
  } finally { await f.close(); }
});

test('data source moves retain view choices, row identities, and destination permissions', async () => {
  const f = await fixture();
  try {
    const sourceId = crypto.randomUUID();
    const origin = `${f.endpoint}/owned-sources`, sourcePath = `/api/database/${sourceId}`;
    const targetCreated = await f.req('owner', '/api/pages', 'POST', {
      title: 'Receiving database', type: 'database', scope: 'team', teamId: f.workspace.defaultTeamId,
    }, { 'X-Workspace-Id': f.workspace.id });
    assert.equal(targetCreated.status, 200, await targetCreated.clone().text());
    const target = await targetCreated.json() as Page, targetPath = `/api/database/${target.id}`;
    const document = await f.create('Receiving page', 'doc');
    const move = (host: string, destinationId: string, moveViews: boolean, viewCount = 1, id = crypto.randomUUID(), actor = 'owner') =>
      f.req(actor, `${host}/owned-sources/${sourceId}/move`, 'POST', { id, destinationId, moveViews, viewCount });
    assert.equal((await f.req('owner', origin, 'POST', { id: sourceId })).status, 201);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission: 'edit' })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${target.id}/sharing/people`, 'POST',
      { email: 'other@example.test', permission: 'view' })).status, 200);
    const now = new Date().toISOString();
    assert.equal((await f.req('owner', `${sourcePath}/mutate`, 'POST', {
      type: 'row.add', row: { id: 'entry', cells: { title: 'Canonical row' }, createdAt: now, updatedAt: now },
    })).status, 200);
    const { pageId: rowId } = await (await f.req('owner', `${sourcePath}/row/entry/page`)).json() as { pageId: string };
    const existing = `/api/database/linked/${sourceId}`;
    const { data, viewRevision } = await (await f.req('owner', existing)).json() as { data: DbData; viewRevision: string };
    assert.equal((await f.req('owner', existing, 'PATCH', { viewRevision, view: {
      ...data.views[0], name: 'Saved on original', filters: [{ id: 'original-filter', propertyId: 'title', operator: 'is_not_empty' }],
    } })).status, 200);
    assert.equal((await move(f.endpoint, target.id, false, 1, crypto.randomUUID(), 'member')).status, 403);
    assert.equal((await move(f.endpoint, target.id, false, 2)).status, 409);
    assert.equal((await move(f.endpoint, rowId, false)).status, 409);
    assert.equal((await f.req('owner', `${sourcePath}/move`, 'POST', { parentId: document.id })).status, 409);
    assert.equal((await f.req('owner', `${targetPath}/mutate`, 'POST', { type: 'database.lock', scope: 'everyone', locked: true })).status, 200);
    assert.equal((await move(f.endpoint, target.id, false)).status, 409);
    assert.equal((await f.req('owner', `${targetPath}/mutate`, 'POST', { type: 'database.lock', scope: 'everyone', locked: false })).status, 200);
    const arrivalId = crypto.randomUUID();
    const transfers = await Promise.all([move(f.endpoint, target.id, false, 1, arrivalId), move(f.endpoint, target.id, false, 1, arrivalId)]);
    for (const transfer of transfers) {
      assert.equal(transfer.status, 200, await transfer.clone().text());
      assert.deepEqual(await transfer.json(), { databaseId: target.id, viewId: arrivalId });
    }
    const list = async (path: string) => (await (await f.req('owner', `${path}/linked-sources`)).json() as { views: DatabaseSourceView[] }).views;
    assert.deepEqual((await list(f.endpoint)).map(({ id, owned }) => [id, owned ?? false]), [[sourceId, false]]);
    assert.deepEqual((await list(targetPath)).map(({ id, owned }) => [id, owned ?? false]), [[arrivalId, true]]);
    assert.equal((await f.req('member', existing)).status, 403);
    assert.equal((await f.req('member', `/api/pages/${rowId}`)).status, 403);
    assert.equal((await f.req('other', `/api/database/linked/${arrivalId}`)).status, 200);
    assert.equal((await (await f.req('owner', `/api/pages/${rowId}`)).json() as Page).teamId, f.workspace.defaultTeamId);
    const arrivedLink = `/api/database/linked/${arrivalId}`;
    const arrival = await (await f.req('owner', arrivedLink)).json() as { data: DbData; viewRevision: string };
    assert.equal(arrival.data.rows[0]?.pageId, rowId);
    assert.deepEqual(arrival.data.views[0]?.filters, []);
    assert.equal((await f.req('owner', arrivedLink, 'PATCH', { viewRevision: arrival.viewRevision, view: {
      ...arrival.data.views[0], name: 'View that follows the source',
    } })).status, 200);
    const transferToPage = await move(targetPath, document.id, true);
    assert.equal(transferToPage.status, 200, await transferToPage.clone().text());
    assert.deepEqual(await transferToPage.json(), { databaseId: sourceId, viewId: arrivalId });
    assert.deepEqual(await list(targetPath), []);
    assert.equal((await f.req('other', sourcePath)).status, 403);
    const movedDb = await (await f.req('owner', sourcePath)).json() as DbData;
    assert.equal(movedDb.views.find(({ id }) => id === arrivalId)?.name, 'View that follows the source');
    assert.equal(movedDb.rows[0]?.pageId, rowId);
    assert.equal((await (await f.req('owner', `/api/pages/${rowId}`)).json() as Page).scope, 'personal');
    const targetDoc = await (await f.req('owner', `/api/pages/${document.id}`)).json() as { content: string };
    assert.ok(JSON.parse(targetDoc.content).some((block: { content: Array<{ type: string; id: string }> }) =>
      block.content.some((part) => part.type === 'mention' && part.id === sourceId)));
    const oldLink = await (await f.req('owner', existing)).json() as { data: DbData };
    assert.equal(oldLink.data.views[0]?.name, 'Saved on original');
  } finally { await f.close(); }
});

test('moving views to a database keeps their IDs and leaving them behind creates a fresh page view', async () => {
  const f = await fixture();
  try {
    const sourceId = crypto.randomUUID(), viewId = crypto.randomUUID();
    const database = await f.create('Database destination'), page = await f.create('Page destination', 'doc');
    const targetPath = `/api/database/${database.id}`;
    const linkedPath = `/api/database/linked/${viewId}`;
    assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: sourceId })).status, 201);
    assert.equal((await f.req('owner', `${f.endpoint}/linked-sources`, 'POST', { id: viewId, sourceId, viewId: sourceId })).status, 200);
    const snapshot = await (await f.req('owner', linkedPath)).json() as { data: DbData; viewRevision: string };
    assert.equal((await f.req('owner', linkedPath, 'PATCH', { viewRevision: snapshot.viewRevision, view: {
      ...snapshot.data.views[0], name: 'Saved layout', filters: [{ id: 'saved-filter', propertyId: 'title', operator: 'is_not_empty' }],
    } })).status, 200);
    const moved = await f.req('owner', `${f.endpoint}/owned-sources/${sourceId}/move`, 'POST',
      { id: crypto.randomUUID(), moveViews: true, viewCount: 2, destinationId: database.id });
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.deepEqual(await (await f.req('owner', `${f.endpoint}/linked-sources`)).json(), { views: [] });
    assert.equal((await f.req('owner', `${linkedPath}?hostPageId=${f.page.id}`)).status, 404);
    const movedView = await f.req('owner', `${linkedPath}?hostPageId=${database.id}`);
    assert.equal(movedView.status, 200);
    const movedData = (await movedView.json() as { data: DbData }).data;
    assert.equal(movedData.views[0]?.name, 'Saved layout');
    assert.equal(movedData.views[0]?.filters[0]?.id, 'saved-filter');
    const promotedId = crypto.randomUUID();
    const promoted = await f.req('owner', `${targetPath}/owned-sources/${sourceId}/move`, 'POST',
      { id: promotedId, moveViews: false, viewCount: 2, destinationId: page.id });
    assert.equal(promoted.status, 200, await promoted.clone().text());
    const local = await (await f.req('owner', `/api/database/${sourceId}`)).json() as DbData;
    assert.equal(local.defaultViewId, promotedId);
    assert.deepEqual(local.views.find(({ id }) => id === promotedId)?.filters, []);
    const retained = await (await f.req('owner', `${targetPath}/linked-sources`)).json() as { views: DatabaseSourceView[] };
    assert.deepEqual(retained.views.map(({ id, owned }) => [id, owned ?? false]), [[sourceId, false], [viewId, false]]);
  } finally { await f.close(); }
});

test('moving a primary source alone leaves the host and reconnects its views and relations to the same rows', async () => {
  const f = await fixture();
  try {
    const survivor = crypto.randomUUID(), externalLink = crypto.randomUUID();
    const destination = await f.create('Receiving document', 'doc');
    const external = await f.create('External database');
    const externalPath = `/api/database/${external.id}`;
    const movePath = `${f.endpoint}/owned-sources/${f.page.id}/move`;
    const move = (id = crypto.randomUUID(), destinationId = destination.id) =>
      f.req('owner', movePath, 'POST', { id, destinationId, moveViews: false, viewCount: 1 });
    assert.equal((await move()).status, 409);
    assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: survivor })).status, 201);
    await f.mutate({ type: 'property.add', property: {
      id: 'own', name: 'Self relation', type: 'relation', relation: { databaseId: f.page.id },
    } });
    await f.mutate({ type: 'view.update', id: 'default', patch: { name: 'Existing table' } });
    await f.addRow('original', f.page.id);
    const { pageId: rowId } = await (await f.req('owner', `${f.endpoint}/row/original/page`)).json() as { pageId: string };
    assert.equal((await move(crypto.randomUUID(), rowId)).status, 409);
    assert.equal((await f.req('owner', `${externalPath}/mutate`, 'POST', { type: 'property.add', property: {
      id: 'external', name: 'Project', type: 'relation', relation: { databaseId: f.page.id },
    } })).status, 200);
    assert.equal((await f.req('owner', `${externalPath}/linked-sources`, 'POST', { id: externalLink, sourceId: f.page.id })).status, 200);

    const token = crypto.randomUUID();
    const moved = await move(token);
    assert.equal(moved.status, 200, await moved.clone().text());
    const { databaseId: source, viewId } = await moved.json() as { databaseId: string; viewId: string };
    assert.notEqual(source, f.page.id);
    assert.deepEqual(await (await move(token)).json(), { databaseId: source, viewId });
    assert.ok((await f.get()).primaryRetired);
    const { views } = await (await f.req('owner', `${f.endpoint}/linked-sources`)).json() as { views: DatabaseSourceView[] };
    assert.deepEqual(views.map(({ sourceId, owned }) => [sourceId, !!owned]), [[survivor, true], [source, false]]);
    const { data: originalLink } = await (await f.req('owner', `/api/database/linked/${views[1]!.id}`)).json() as { data: DbData };
    assert.equal(originalLink.views[0]?.name, 'Existing table');
    assert.equal(originalLink.rows[0]?.pageId, rowId);
    assert.equal(originalLink.rows[0]?.cells.title, f.page.id);
    assert.equal(originalLink.schema.properties.find(({ id }) => id === 'own')?.relation?.databaseId, source);
    const sourcePage = await (await f.req('owner', `/api/database/${source}`)).json() as DbData;
    assert.equal(sourcePage.defaultViewId, viewId);
    assert.deepEqual(sourcePage.retainedSourceViewIds, ['default']);
    const rowPage = await (await f.req('owner', `/api/pages/${rowId}`)).json() as Page;
    assert.equal(rowPage.parentId, source);
    const doc = await (await f.req('owner', `/api/pages/${destination.id}`)).json() as { content: string };
    assert.ok(doc.content.includes(source));
    const survivingExternalLink = await (await f.req('owner', `/api/database/linked/${externalLink}`)).json() as {
      sourceId: string; previousSourceId: string;
    };
    assert.equal(survivingExternalLink.sourceId, source);
    assert.equal(survivingExternalLink.previousSourceId, f.page.id);
    const related = await (await f.req('owner', externalPath)).json() as DbData;
    assert.equal(related.schema.properties.find(({ id }) => id === 'external')?.relation?.databaseId, source);
    assert.equal(related.relationOptions?.external?.[0]?.id, 'original');
  } finally { await f.close(); }
});

test('moving a primary source with its views to a database preserves configurations and uses its permissions', async () => {
  const f = await fixture();
  try {
    const survivor = crypto.randomUUID();
    const destination = await f.create('Receiving database');
    const destinationPath = `/api/database/${destination.id}`;
    assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: survivor })).status, 201);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST',
      { email: 'member@example.test', permission: 'view' })).status, 200);
    await f.addRow('only-original', 'Moving row');
    const { pageId: rowId } = await (await f.req('owner', `${f.endpoint}/row/only-original/page`)).json() as { pageId: string };
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table!, id: 'board', name: 'Saved board', type: 'board' } });
    await f.mutate({ type: 'view.add', view: { ...table!, id: 'survey', name: 'Saved form', type: 'form',
      form: { title: 'Published survey', questions: [{ propertyId: 'title' }] } } });
    const sharing = await f.req('owner', `${f.endpoint}/forms/survey/sharing`, 'PUT', { audience: 'public' });
    assert.equal(sharing.status, 200, await sharing.clone().text());
    const { publicToken } = await sharing.json() as DbFormSharing;
    assert.ok(publicToken);
    const moved = await f.req('owner', `${f.endpoint}/owned-sources/${f.page.id}/move`, 'POST', {
      id: crypto.randomUUID(), destinationId: destination.id, moveViews: true, viewCount: 3,
    });
    assert.equal(moved.status, 200, await moved.clone().text());
    const { viewId, databaseId } = await moved.json() as { viewId: string; databaseId: string };
    assert.equal(databaseId, destination.id);
    const { views } = await (await f.req('owner', `${destinationPath}/linked-sources`)).json() as { views: DatabaseSourceView[] };
    assert.deepEqual(views.map(({ owned, view }) => [owned, view?.type]), [[true, 'table'], [true, 'board'], [true, 'form']]);
    assert.equal(views[0]?.id, viewId);
    assert.equal(views[1]?.view?.name, 'Saved board');
    const linkedForm = await (await f.req('owner', `/api/database/linked/${views[2]!.id}`)).json() as {
      sourceViewId: string; data: DbData;
    };
    assert.equal(linkedForm.sourceViewId, 'survey');
    assert.deepEqual(linkedForm.data.rows, []);
    const publicForm = await f.req('', `/api/form-responses/${publicToken}`);
    assert.equal(publicForm.status, 200, await publicForm.clone().text());
    assert.equal((await publicForm.json() as { title: string }).title, 'Published survey');
    assert.equal((await f.req('member', `/api/pages/${rowId}`)).status, 403);
    assert.equal((await f.req('member', `/api/database/linked/${viewId}`)).status, 403);
    const origin = await (await f.req('owner', `${f.endpoint}/linked-sources`)).json() as {
      primaryRetired: boolean; views: DatabaseSourceView[];
    };
    assert.ok(origin.primaryRetired);
    assert.deepEqual(origin.views.map(({ id, owned }) => ({ id, owned })), [{ id: survivor, owned: true }]);
  } finally { await f.close(); }
});

test('dashboard layouts persist saved view references with access checks and redact external widgets from public snapshots', async () => {
  const f = await fixture();
  try {
    const source = await f.create('Widget source');
    const other = await f.req('owner', '/api/workspaces', 'POST', { name: 'Other workspace' });
    const { workspace } = await other.json() as { workspace: Workspace };
    const outside = await f.create('Outside source', 'database', workspace.id);
    const [table] = (await f.get()).views;
    await f.mutate({ type: 'view.add', view: { ...table, id: 'overview', name: 'Overview', type: 'dashboard' } });
    const local = { id: 'local-widget', viewId: table.id, width: 60 };
    const external = { id: 'external-widget', sourceId: source.id, viewId: 'default', width: 40 };
    const layout: DbDashboardRow[] = [{ id: 'main-row', height: 360, widgets: [local, external] }];
    const save = (dashboard: DbDashboardRow[], expectedDashboard?: DbDashboardRow[]): DbMutation => ({
      type: 'view.update', id: 'overview', patch: { dashboard }, expectedDashboard,
    });
    const stored = (data: DbData) => data.views.find(({ id }) => id === 'overview')?.dashboard;
    assert.deepEqual(stored(await f.mutate(save(layout, []))), layout);
    assert.deepEqual(stored(await f.mutate(save(layout, []))), layout);
    const perform = (action: DbMutation, user = 'owner') => f.req(user, `${f.endpoint}/mutate`, 'POST', action);
    const stale = await perform(save([{ ...layout[0], height: 380 }], []));
    assert.equal(stale.status, 400);
    assert.match(await stale.text(), /dashboard layout has changed/i);
    assert.equal((await perform(save([{ ...layout[0], widgets: [{ ...local, viewId: 'overview' }] }]))).status, 403);
    assert.equal((await perform(save([{ ...layout[0], widgets: [{ ...external, sourceId: outside.id }] }]))).status, 403);
    assert.equal((await perform(save([{ ...layout[0], widgets: Array.from({ length: 5 }, (_, index) =>
      ({ ...local, id: `widget-${index}` })) }]))).status, 400);
    assert.deepEqual(stored(await f.get()), layout);
    const titleName = (await f.get()).schema.properties.find(({ type }) => type === 'title')!.name;
    const sharedFilter: DbDashboardFilter = { scope: 'shared', propertyName: titleName, propertyType: 'title',
      condition: { id: 'title-present', propertyId: 'shared', operator: 'is_not_empty' } };
    const outsideFilter: DbDashboardFilter = { scope: 'source', sourceId: source.id, propertyName: titleName, propertyType: 'title',
      condition: { id: 'source-title', propertyId: 'title', operator: 'contains', value: 'internal' } };
    const updateFilters = (dashboardFilters: DbDashboardFilter[], expectedDashboardFilters?: DbDashboardFilter[]): DbMutation => ({
      type: 'view.update', id: 'overview', patch: { dashboardFilters }, expectedDashboardFilters,
    });
    const savedFilters = [sharedFilter, outsideFilter];
    const savedDashboard = await f.mutate(updateFilters(savedFilters, []));
    assert.deepEqual(savedDashboard.views.find(({ id }) => id === 'overview')?.dashboardFilters, savedFilters);
    assert.deepEqual(stored(savedDashboard), layout);
    assert.equal((await perform(updateFilters([sharedFilter], []))).status, 400);
    assert.equal((await perform(updateFilters([{ ...outsideFilter, sourceId: outside.id }], savedFilters))).status, 400);
    assert.equal((await perform(updateFilters([{ ...outsideFilter, condition: { ...outsideFilter.condition, propertyId: 'missing' } }], savedFilters))).status, 403);
    const share = await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    });
    assert.equal(share.status, 200, await share.clone().text());
    assert.equal((await perform(save([]), 'member')).status, 403);
    assert.equal((await f.req('member', `/api/database/${source.id}`)).ok, false);

    const publication = await f.req('owner', `/api/hosting/pages/${f.page.id}/publication`, 'PUT', {
      title: 'Public overview', content: '{}',
    });
    assert.equal(publication.status, 200, await publication.clone().text());
    const { publication: { slug } } = await publication.json() as { publication: { slug: string } };
    const published = await f.req('', `/api/public/${slug}`);
    const { content } = await published.json() as { content: string };
    const publicDashboard = JSON.parse(content) as DbData;
    assert.deepEqual(stored(publicDashboard), [{ ...layout[0], widgets: [local] }]);
    assert.deepEqual(publicDashboard.views.find(({ id }) => id === 'overview')?.dashboardFilters, [sharedFilter]);
    assert.equal(content.includes(source.id), false);
  } finally {
    await f.close();
  }
});

test('sharing widget view preferences preserves unrelated edits and rejects stale replacements', async () => {
  const f = await fixture();
  try {
    const [view] = (await f.get()).views;
    const filters: DbFilter[] = [{ id: 'first', propertyId: 'title', operator: 'contains', value: 'Confirmed' }];
    const save: DbMutation = { type: 'view.update', id: view.id, patch: { filters }, expectedViewPreferences: { filters: [] } };
    const renamed = await f.mutate({ type: 'view.update', id: view.id, patch: { name: 'Latest name',
      sorts: [{ propertyId: 'title', direction: 'desc' }] } });
    assert.equal(renamed.views[0].name, 'Latest name');
    const shared = await f.mutate(save);
    assert.equal(shared.views[0].name, 'Latest name');
    assert.deepEqual(shared.views[0].sorts, renamed.views[0].sorts);
    assert.deepEqual(shared.views[0].filters, filters);
    assert.deepEqual((await f.mutate(save)).views[0].filters, filters);
    const conflict = await f.req('owner', `${f.endpoint}/mutate`, 'POST', { ...save, patch: { filters: [
      { ...filters[0], value: 'Outdated version' },
    ] } });
    assert.equal(conflict.status, 400);
    assert.match(await conflict.text(), /saved view has changed/i);
    assert.deepEqual((await f.get()).views[0].filters, filters);
  } finally { await f.close(); }
});

test('inline dashboard creation stores a named source view once and publishes its current local widgets', async () => {
  const f = await fixture();
  try {
    const document = await f.create('Dashboard document', 'doc');
    const documentPath = `/api/pages/${document.id}`;
    const id = crypto.randomUUID(), anchorId = 'dashboard_anchor';
    const content = JSON.stringify([{ id: anchorId, type: 'paragraph', props: {}, content: [], children: [] }]);
    assert.equal((await f.req('owner', `${documentPath}/content`, 'PUT', { content })).status, 200);
    const insert = (dashboardName?: string) => f.req('owner', `${documentPath}/database-block`, 'POST', {
      id, anchorId, mode: 'dashboard', dashboardName,
    });
    assert.equal((await insert()).status, 400);
    assert.equal((await insert('a'.repeat(101))).status, 400);
    assert.equal((await f.req('owner', `/api/database/${id}`)).status, 404);
    const created = await insert('  Delivery dashboard  ');
    assert.equal(created.status, 200, await created.clone().text());
    assert.deepEqual(await created.json(), { sourceId: id, linkId: id, blockId: `linked_${id}` });
    assert.equal((await insert('Delivery dashboard')).status, 200);
    assert.equal((await insert('Other name')).status, 409);
    const source = `/api/database/${id}`;
    const initial = await (await f.req('owner', source)).json() as DbData;
    assert.deepEqual(initial.views.map(({ id, type, name }) => [id, type, name]).slice(0, 1),
      [['default', 'dashboard', 'Delivery dashboard']]);
    assert.equal(initial.views[1].type, 'table');
    const dashboard: DbDashboardRow[] = [{ id: 'widget-row', height: 360, widgets: [
      { id: 'verify-local', viewId: 'table', width: 25 },
      { id: 'verify-private', viewId: 'default', sourceId: f.page.id, width: 25 },
    ] }];
    const saved = await f.req('owner', `${source}/mutate`, 'POST', {
      type: 'view.update', id: 'default', patch: { name: 'Latest dashboard title', dashboard }, expectedDashboard: [],
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const linked = await (await f.req('owner', `/api/database/linked/${id}`)).json() as { data: DbData; canConfigure: boolean };
    assert.equal(linked.canConfigure, false);
    assert.equal(linked.data.views[0].type, 'dashboard');
    assert.equal((await f.req('owner', `/api/pages/${id}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    const storedDocument = await (await f.req('owner', documentPath)).json() as { content: string };
    const publish = await f.req('owner', `/api/hosting/pages/${document.id}/publication`, 'PUT', {
      title: document.title, content: storedDocument.content,
    });
    assert.equal(publish.status, 200, await publish.clone().text());
    const { publication: { slug } } = await publish.json() as { publication: { slug: string } };
    const published = await (await f.req('', `/api/public/${slug}`)).json() as { content: string };
    const publishedBlocks = JSON.parse(published.content) as { type: string; props: { linkedSnapshot: string } }[];
    const snapshot = JSON.parse(publishedBlocks.find(({ type }) => type === 'linkedDatabase')!.props.linkedSnapshot) as DbData;
    assert.equal(snapshot.views[0].name, 'Latest dashboard title');
    assert.deepEqual(snapshot.views[0].dashboard?.[0].widgets, dashboard[0].widgets.slice(0, 1));
    assert.equal(snapshot.views[1].id, 'table');
    assert.equal(published.content.includes(f.page.id), false);
  } finally {
    await f.close();
  }
});

test('feed reactions are idempotent per viewer, respect page roles and follow the row through Trash', async () => {
  const f = await fixture();
  try {
    await f.addRow('feed-post', 'Post');
    const { pageId } = await (await f.req('owner', `${f.endpoint}/row/feed-post/page`)).json() as { pageId: string };
    const path = `/api/pages/${pageId}`;
    const read = async (actor: string) => {
      const response = await f.req(actor, `${path}?feedReactions=true`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { feedReactions: { emoji: string; count: number; reacted: boolean }[] }).feedReactions;
    };
    const react = (actor: string, emoji: string, active: boolean) =>
      f.req(actor, `${path}/feed-reactions`, 'PUT', { emoji, active });
    const share = (permission: 'view' | 'comment') => f.req('owner', `/api/pages/${f.page.id}/sharing/people`,
      'POST', { email: 'member@example.test', permission });
    const emoji = '👍';
    assert.deepEqual(await read('owner'), []);
    assert.equal((await react('owner', 'not an emoji', true)).status, 400);
    assert.equal((await react('owner', '👍😀', true)).status, 400);
    assert.equal((await react('other', emoji, true)).status, 403);
    assert.equal((await f.req('other', `${path}?feedReactions=true`)).status, 403);
    const repeated = await Promise.all([react('owner', emoji, true), react('owner', emoji, true)]);
    for (const response of repeated) assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await read('owner'), [{ emoji, count: 1, reacted: true }]);
    assert.equal((await share('view')).status, 200);
    assert.deepEqual(await read('member'), [{ emoji, count: 1, reacted: false }]);
    assert.equal((await react('member', emoji, true)).status, 403);
    assert.equal((await share('comment')).status, 200);
    assert.equal((await react('member', emoji, true)).status, 200);
    assert.deepEqual(await read('owner'), [{ emoji, count: 2, reacted: true }]);
    assert.equal((await react('owner', emoji, false)).status, 200);
    assert.equal((await react('owner', emoji, false)).status, 200);
    assert.deepEqual(await read('owner'), [{ emoji, count: 1, reacted: false }]);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: true })).status, 200);
    assert.equal((await react('member', emoji, false)).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/archive`, 'PUT', { archived: false })).status, 200);
    await f.mutate({ type: 'row.delete', id: 'feed-post' });
    assert.equal((await f.req('owner', `${path}?feedReactions=true`)).status, 404);
    const trashed = await f.db.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?')
      .bind(pageId).first<{ trash_id: string }>();
    assert.ok(trashed);
    assert.equal((await f.req('owner', `/api/trash/${trashed.trash_id}/restore`, 'POST')).status, 200);
    assert.deepEqual(await read('member'), [{ emoji, count: 1, reacted: true }]);
    assert.deepEqual(await read('owner'), [{ emoji, count: 1, reacted: false }]);
  } finally {
    await f.close();
  }
});

test('row pages materialize once, inherit database permissions, retain renamed titles and move their content safely to trash', async () => {
  const f = await fixture();
  try {
    await f.addRow('task', 'Task');
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    const edited = f.db.sqlite
      .prepare('SELECT updated_at FROM pages_meta WHERE id=?')
      .get(f.page.id)!.updated_at;
    const open = async (user = 'member') => {
      const response = await f.req(user, f.endpoint + '/row/task/page');
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { pageId: string };
    };
    const [one, two] = await Promise.all([open(), open()]);
    assert.equal(one.pageId, two.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM pages_meta WHERE parent_id=?').get(f.page.id)!
        .n,
      1,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT owner_id FROM pages_meta WHERE id=?').get(one.pageId)!.owner_id,
      'owner',
    );
    assert.equal(
      f.db.sqlite
        .prepare('SELECT general_access FROM page_access_settings WHERE page_id=?')
        .get(one.pageId)!.general_access,
      'restricted',
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT updated_at FROM pages_meta WHERE id=?').get(f.page.id)!
        .updated_at,
      edited,
    );
    const content = JSON.stringify([
      {
        id: 'row-body',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Body survives row deletion', styles: {} }],
        children: [],
      },
    ]);
    assert.equal(
      (await f.req('member', `/api/pages/${one.pageId}/content`, 'PUT', { content })).status,
      200,
    );
    assert.equal(
      (await f.req('member', `/api/pages/${one.pageId}`, 'PUT', { title: 'Renamed detail' }))
        .status,
      200,
    );
    assert.equal((await f.get()).rows[0]?.cells.title, 'Renamed detail');
    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.mutate({ type: 'row.update', id: 'task', cells: { note: 'unrelated' } });
    assert.equal(
      f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(one.pageId)!.title,
      'Renamed detail',
    );
    await f.mutate({ type: 'row.update', id: 'task', cells: { title: 'Cell rename' } });
    assert.equal(
      f.db.sqlite.prepare('SELECT title FROM pages_meta WHERE id=?').get(one.pageId)!.title,
      'Cell rename',
    );
    const duplicate = await f.mutate({ type: 'row.duplicate', id: 'task', newId: 'task_copy' });
    const copied = duplicate.rows.find((row) => row.id === 'task_copy')!;
    assert.ok(copied.pageId && copied.pageId !== one.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(copied.pageId)!
        .content,
      content,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT owner_id FROM pages_meta WHERE id=?').get(copied.pageId)!
        .owner_id,
      'owner',
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing/people/member`, 'DELETE');
    assert.equal((await f.req('member', `/api/pages/${one.pageId}`)).status, 403);
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link',
      permission: 'view',
    });
    assert.equal((await f.req('', `/api/link-pages/${one.pageId}`)).status, 200);
    const visit = await f.req('', `/api/link-pages/${f.page.id}`);
    const visitorCookie = visit.headers.get('set-cookie')!.split(';')[0]!;
    const visitorHeaders = { cookie: visitorCookie, 'X-Link-Page-Id': f.page.id };
    assert.equal(
      (await f.req('', f.endpoint + '/row/task/page', 'GET', undefined, visitorHeaders)).status,
      200,
    );
    assert.equal(
      (
        await f.req(
          '',
          f.endpoint + '/mutate',
          'POST',
          { type: 'row.update', id: 'task', cells: { note: 'forbidden' } },
          visitorHeaders,
        )
      ).status,
      403,
    );
    await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link',
      permission: 'edit',
    });
    assert.equal(
      (
        await f.req(
          '',
          f.endpoint + '/mutate',
          'POST',
          { type: 'row.update', id: 'task', cells: { note: 'anonymous edit' } },
          visitorHeaders,
        )
      ).status,
      200,
    );
    assert.equal(
      (await f.req('', '/api/workspaces', 'GET', undefined, visitorHeaders)).status,
      401,
    );
    await f.mutate({ type: 'row.delete', id: 'task' });
    assert.equal(
      f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE id=?').get(one.pageId),
      undefined,
    );
    const snapshot = f.db.sqlite
      .prepare('SELECT trash_id,page_meta_json FROM trash_meta WHERE page_id=?')
      .get(one.pageId)!;
    const deletedRow = JSON.parse(String(snapshot.page_meta_json));
    assert.equal(deletedRow._databaseId, f.page.id);
    assert.equal(deletedRow._databaseRow.cells.note, 'anonymous edit');
    const deletionHistory = f.db.sqlite
      .prepare(
        'SELECT content FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 1',
      )
      .get(f.page.id)!;
    assert.ok(
      JSON.parse(String(deletionHistory.content)).rows.some(
        (row: { id: string }) => row.id === 'task',
      ),
    );
    assert.equal(
      f.db.sqlite
        .prepare('SELECT content FROM trash_content WHERE trash_id=?')
        .get(snapshot.trash_id)!.content,
      content,
    );
    assert.equal(
      (await f.req('owner', `/api/trash/${snapshot.trash_id}/restore`, 'POST')).status,
      200,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(one.pageId)!
        .content,
      content,
    );
    assert.equal(
      (await f.get()).rows.find((row) => row.id === 'task')?.cells.note,
      'anonymous edit',
    );
    assert.equal((await f.get()).rows.find((row) => row.id === 'task')?.pageId, one.pageId);
    await f.addRow('unopened', 'Never opened', { note: 'cells survive without opening' });
    await f.mutate({ type: 'row.delete', id: 'unopened' });
    const unopened = f.db.sqlite
      .prepare(
        "SELECT trash_id,page_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id')='unopened'",
      )
      .get()!;
    assert.ok(unopened);
    assert.equal(
      (await f.req('owner', `/api/trash/${unopened.trash_id}/restore`, 'POST')).status,
      200,
    );
    assert.equal(
      (await f.get()).rows.find((row) => row.id === 'unopened')?.cells.note,
      'cells survive without opening',
    );
    await f.mutate({ type: 'row.delete', id: 'unopened' });
    const conflicting = f.db.sqlite
      .prepare(
        "SELECT trash_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id')='unopened'",
      )
      .get()!;
    await f.mutate({ type: 'property.delete', id: 'note' });
    await assert.rejects(
      restoreFromTrash(f.db.binding(), String(conflicting.trash_id)),
      DatabaseRowRestoreConflict,
    );
    assert.ok(
      f.db.sqlite.prepare('SELECT 1 FROM trash_meta WHERE trash_id=?').get(conflicting.trash_id),
    );
  } finally {
    await f.close();
  }
});

test('restoring a full database restores its co-deleted row bodies and descendants without restoring earlier deleted rows', async () => {
  const f = await fixture();
  try {
    for (const id of ['with_body', 'lazy', 'earlier']) await f.addRow(id, id);
    const open = async (id: string) => {
      const response = await f.req('owner', `${f.endpoint}/row/${id}/page`);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { pageId: string }).pageId;
    };
    const row = await open('with_body'), earlier = await open('earlier');
    const child = await (await f.req('owner', '/api/pages', 'POST', { title: 'Child page', parentId: row }, {
      'X-Workspace-Id': f.workspace.id,
    })).json() as Page;
    assert.equal(child.parentId, row);
    const rowBody = templateBody('Original row text'), childBody = templateBody('Original nested text');
    for (const [pageId, content] of [[row, rowBody], [child.id, childBody]])
      assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content })).status, 200);
    const comments = await f.req('owner', `/api/comments/${row}`, 'POST', { text: 'Original discussion' });
    assert.equal(comments.status, 200, await comments.clone().text());
    assert.equal((await f.req('owner', `/api/pages/${row}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'view',
    })).status, 200);
    await f.mutate({ type: 'row.delete', id: 'earlier' });
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    const root = f.db.sqlite.prepare('SELECT trash_id,deleted_at FROM trash_meta WHERE page_id=?').get(f.page.id)!;
    // An unrelated deletion can have the same timestamp. Its row-type marker
    // and different tree receipt must keep it outside the restore.
    f.db.sqlite.prepare('UPDATE trash_meta SET deleted_at=? WHERE page_id=?').run(root.deleted_at, earlier);
    assert.equal((await f.req('owner', `/api/trash/${root.trash_id}/restore`, 'POST')).status, 200);
    const data = await f.get();
    assert.deepEqual(data.rows.map(({ id, pageId }) => [id, pageId]), [['with_body', row], ['lazy', undefined]]);
    assert.equal((await f.req('owner', `/api/pages/${earlier}`)).status, 404);
    assert.ok(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(earlier));
    for (const [pageId, parentId, content] of [[row, f.page.id, rowBody], [child.id, row, childBody]]) {
      const restored = await f.req('owner', `/api/pages/${pageId}`);
      assert.equal(restored.status, 200, await restored.clone().text());
      const page = await restored.json() as Page & { content: string };
      assert.equal(page.parentId, parentId);
      assert.equal(page.content, content);
      assert.equal(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(pageId), undefined);
    }
    assert.equal((await f.req('member', `/api/pages/${row}`)).status, 200);
    assert.equal((await f.req('other', `/api/pages/${row}`)).status, 403);
    assert.equal(f.db.sqlite.prepare('SELECT text FROM comments WHERE page_id=?').get(row)?.text, 'Original discussion');
  } finally {
    await f.close();
  }
});

for (const primary of [false, true]) test(`restoring a ${primary ? 'retired primary source' : 'whole database'} reconciles a reused external peer row ID`, async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const peer = await f.create('External linked rows');
    const peerApi = `/api/database/${peer.id}`;
    const savePeer = async (action: DbMutation) => {
      const response = await f.req('owner', peerApi + '/mutate', 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const stamp = new Date().toISOString();
    const addPeer = (id: string, title = id) => savePeer({ type: 'row.add', row: {
      id, cells: { title }, createdAt: stamp, updatedAt: stamp,
    } });
    for (const id of ['reuse', 'keep', 'also-trashed']) await addPeer(id);
    const paired = await f.mutate({ type: 'property.add', inverseName: 'Backlink', property: {
      id: 'linked', name: 'Linked', type: 'relation', relation: { databaseId: peer.id },
    } });
    const inverse = paired.schema.properties.find(({ id }) => id === 'linked')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('source');
    await f.mutate({ type: 'row.update', id: 'source', cells: { linked: ['keep', 'reuse', 'also-trashed'] } });
    const opening = await f.req('owner', f.endpoint + '/row/source/page');
    assert.equal(opening.status, 200);
    const { pageId } = await opening.json() as { pageId: string };
    const body = templateBody('External link reconciliation keeps the database row body');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: body })).status, 200);
    if (primary) {
      assert.equal((await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: crypto.randomUUID() })).status, 201);
      const removed = await f.req('owner', `${f.endpoint}/owned-sources/${f.page.id}?views=1`, 'DELETE');
      assert.equal(removed.status, 200, await removed.clone().text());
    } else assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    const removed = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id);
    assert.ok(removed?.trash_id);
    await savePeer({ type: 'row.bulkDelete', ids: ['reuse', 'also-trashed'] });
    let raced = false;
    if (primary) await addPeer('reuse', 'A distinct row reusing the old logical ID');
    else f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_tree_restore_peer_changed'))) {
        raced = true;
        await addPeer('reuse', 'A distinct row reusing the old logical ID');
      }
      return batch(statements);
    };
    const restored = await f.req('owner', `/api/trash/${String(removed.trash_id)}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    if (!primary) assert.equal(raced, true);
    f.db.batch = batch;
    const data = await f.get();
    const row = data.rows.find(({ id }) => id === 'source');
    assert.equal(row?.pageId, pageId);
    assert.deepEqual(row?.cells.linked, ['keep', 'also-trashed']);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, body);
    const peerData = await (await f.req('owner', peerApi)).json() as DbData;
    assert.equal(peerData.rows.find(({ id }) => id === 'reuse')?.cells[inverse], undefined);
    assert.deepEqual(peerData.rows.find(({ id }) => id === 'keep')?.cells[inverse], ['source']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('restoring a whole database detaches a dormant field whose opposite archive was purged', async () => {
  const f = await fixture();
  try {
    const peer = await f.create('Counterpart archive holder');
    const peerApi = `/api/database/${peer.id}`;
    const stamp = new Date().toISOString();
    const added = await f.req('owner', peerApi + '/mutate', 'POST', { type: 'row.add', row: {
      id: 'target', cells: { title: 'Target' }, createdAt: stamp, updatedAt: stamp,
    } });
    assert.equal(added.status, 200);
    const paired = await f.mutate({ type: 'property.add', inverseName: 'Inverse', property: {
      id: 'forward', name: 'Forward', type: 'relation', relation: { databaseId: peer.id, limit: 1 },
    } });
    const inverse = paired.schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('active');
    await f.addRow('older');
    await f.mutate({ type: 'row.bulkUpdate', ids: ['active', 'older'], cells: { forward: ['target'] } });
    await f.mutate({ type: 'property.delete', id: 'forward' });
    const archived = async (api: string) => (await (await f.req('owner', api + '/deleted-properties')).json() as {
      properties: DbDeletedProperty[];
    }).properties[0]!;
    const forward = await archived(f.endpoint), opposite = await archived(peerApi);
    const half = await f.req('owner', `${f.endpoint}/deleted-properties/${forward.deletionId}/restore`, 'POST');
    assert.equal(half.status, 200, await half.clone().text());
    await f.mutate({ type: 'row.delete', id: 'older' });
    const oldRow = f.db.sqlite.prepare(`SELECT trash_id FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'='older'`).get();
    assert.ok(oldRow?.trash_id);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    const rootTrash = () => f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id);
    const firstRoot = rootTrash();
    assert.ok(firstRoot?.trash_id);
    const stillDormant = await f.req('owner', `/api/trash/${String(firstRoot.trash_id)}/restore`, 'POST');
    assert.equal(stillDormant.status, 200, await stillDormant.clone().text());
    assert.equal((await f.get()).schema.properties.find(({ id }) => id === 'forward')?.relation?.inversePropertyId, inverse);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    const root = rootTrash();
    assert.ok(root?.trash_id);
    const purge = await f.req('owner', `${peerApi}/deleted-properties/${opposite.deletionId}`, 'DELETE');
    assert.equal(purge.status, 200, await purge.clone().text());
    const restored = await f.req('owner', `/api/trash/${String(root.trash_id)}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    const data = await f.get();
    assert.deepEqual(data.schema.properties.find(({ id }) => id === 'forward')?.relation, { databaseId: peer.id, limit: 1 });
    assert.deepEqual(data.rows.map(({ id, cells }) => [id, cells.forward]), [['active', ['target']]]);
    const restoreRow = await f.req('owner', `/api/trash/${String(oldRow.trash_id)}/restore`, 'POST');
    assert.equal(restoreRow.status, 200, await restoreRow.clone().text());
    assert.deepEqual((await f.get()).rows.find(({ id }) => id === 'older')?.cells.forward, ['target']);
  } finally {
    await f.close();
  }
});

test('whole database Trash restores reciprocal pairs captured together with their owned source', async () => {
  const f = await fixture();
  try {
    const peerId = crypto.randomUUID(), peerApi = `/api/database/${peerId}`;
    const created = await f.req('owner', `${f.endpoint}/owned-sources`, 'POST', { id: peerId });
    assert.equal(created.status, 201, await created.clone().text());
    const stamp = new Date().toISOString();
    const added = await f.req('owner', peerApi + '/mutate', 'POST', { type: 'row.add', row: {
      id: 'owned', cells: { title: 'Owned' }, createdAt: stamp, updatedAt: stamp,
    } });
    assert.equal(added.status, 200, await added.clone().text());
    const paired = await f.mutate({ type: 'property.add', inverseName: 'Host backlink', property: {
      id: 'linked', name: 'Linked', type: 'relation', relation: { databaseId: peerId },
    } });
    const inverse = paired.schema.properties.find(({ id }) => id === 'linked')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('host');
    const source = await f.mutate({ type: 'row.update', id: 'host', cells: { linked: ['owned'] } });
    const peer = await (await f.req('owner', peerApi)).json() as DbData;
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    const trash = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id);
    assert.ok(trash?.trash_id);
    const restored = await f.req('owner', `/api/trash/${String(trash.trash_id)}/restore`, 'POST');
    assert.equal(restored.status, 200, await restored.clone().text());
    const restoredHost = await f.get();
    const restoredPeer = await (await f.req('owner', peerApi)).json() as DbData;
    assert.equal(restoredHost.revision, source.revision);
    assert.equal(restoredPeer.revision, peer.revision);
    assert.deepEqual(restoredHost.rows[0]?.cells.linked, ['owned']);
    assert.deepEqual(restoredPeer.rows[0]?.cells[inverse], ['host']);
  } finally {
    await f.close();
  }
});

test('legacy full database Trash restores direct row documents and rolls back when a snapshot is concurrently purged', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    await f.addRow('retained', 'Retained', {});
    await f.addRow('purged', 'Purged body', {});
    const pages = await Promise.all(['retained', 'purged'].map(async (id) =>
      (await (await f.req('owner', `${f.endpoint}/row/${id}/page`)).json() as { pageId: string }).pageId));
    const content = templateBody('Preserved legacy body');
    assert.equal((await f.req('owner', `/api/pages/${pages[0]}/content`, 'PUT', { content })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);
    for (const id of [f.page.id, ...pages]) f.db.sqlite.prepare(
      "UPDATE trash_meta SET page_meta_json=json_remove(page_meta_json,'$._pageTreeDeletion') WHERE page_id=?",
    ).run(id);
    const root = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id)!;
    const purged = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(pages[1])!;
    const restore = () => f.req('owner', `/api/trash/${root.trash_id}/restore`, 'POST');
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('database_tree_restore_conflict'))) {
        raced = true;
        f.db.sqlite.prepare('DELETE FROM trash_meta WHERE trash_id=?').run(purged.trash_id);
      }
      return batch(statements);
    };
    assert.equal((await restore()).status, 409);
    assert.equal(raced, true);
    f.db.batch = batch;
    assert.equal((await f.req('owner', f.endpoint)).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${pages[0]}`)).status, 404);
    assert.equal((await restore()).status, 200);
    assert.deepEqual((await f.get()).rows.map(({ id, pageId, cells }) => [id, pageId, cells.title]), [
      ['retained', pages[0], 'Retained'], ['purged', undefined, 'Purged body'],
    ]);
    assert.equal((await (await f.req('owner', `/api/pages/${pages[0]}`)).json() as { content: string }).content, content);
    assert.equal((await f.req('owner', `/api/pages/${pages[1]}`)).status, 404);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('recovering an expired database restores retained row bodies and keeps cells for rows past recovery', async () => {
  const f = await fixture();
  try {
    const rowIds = ['retained', 'past-recovery'] as const;
    await f.addRow(rowIds[0], 'Retained row');
    await f.addRow(rowIds[1], 'Cells survive');
    const pages = await Promise.all(rowIds.map(async (id) =>
      (await (await f.req('owner', `${f.endpoint}/row/${id}/page`)).json() as { pageId: string }).pageId));
    const content = templateBody('Retained row body');
    assert.equal((await f.req('owner', `/api/pages/${pages[0]}/content`, 'PUT', { content })).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}`, 'DELETE')).status, 200);

    const archives = f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?');
    const deadline = f.db.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE page_id=?');
    const root = String(archives.get(f.page.id)!.trash_id);
    const now = Date.now();
    deadline.run(now - 1, f.page.id);
    deadline.run(now - 1, pages[0]);
    deadline.run(now - 30 * 24 * 60 * 60 * 1000, pages[1]);

    assert.equal((await f.req('owner', `/api/trash/${root}/restore`, 'POST')).status, 404);
    assert.equal((await restoreExpiredTrash(f.db.binding(), root))?.id, f.page.id);
    assert.deepEqual((await f.get()).rows.map(({ id, pageId, cells }) => [id, pageId, cells.title]), [
      [rowIds[0], pages[0], 'Retained row'], [rowIds[1], undefined, 'Cells survive'],
    ]);
    assert.equal((await (await f.req('owner', `/api/pages/${pages[0]}`)).json() as { content: string }).content, content);
    assert.equal((await f.req('owner', `/api/pages/${pages[1]}`)).status, 404);
  } finally {
    await f.close();
  }
});

test('generic row page deletion removes the database row atomically and rejects orphaning moves', async () => {
  const f = await fixture();
  try {
    await f.addRow('generic', 'Generic row');
    const opened = (await (await f.req('owner', f.endpoint + '/row/generic/page')).json()) as {
      pageId: string;
    };
    const body = JSON.stringify([
      {
        id: 'generic_body',
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: 'Generic trash retains body', styles: {} }],
        children: [],
      },
    ]);
    assert.equal(
      (await f.req('owner', `/api/pages/${opened.pageId}/content`, 'PUT', { content: body }))
        .status,
      200,
    );
    const ordinary = await f.create('Ordinary doc', 'doc');
    assert.equal(
      (
        await f.req('owner', `/api/pages/${opened.pageId}/reorder`, 'PUT', {
          parentId: ordinary.id,
          order: 0,
        })
      ).status,
      409,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(opened.pageId)!
        .parent_id,
      f.page.id,
    );
    await f.req('owner', `/api/pages/${opened.pageId}/sharing/people`, 'POST', {
      email: 'member@example.test',
      permission: 'edit',
    });
    assert.equal((await f.req('member', `/api/pages/${opened.pageId}`)).status, 200);
    assert.equal((await f.req('member', `/api/pages/${opened.pageId}`, 'DELETE')).status, 403);
    assert.equal((await f.req('owner', `/api/pages/${opened.pageId}`, 'DELETE')).status, 200);
    assert.equal(
      (await f.get()).rows.some((row) => row.id === 'generic'),
      false,
    );
    assert.equal(
      f.db.sqlite.prepare('SELECT id FROM pages_meta WHERE id=?').get(opened.pageId),
      undefined,
    );
    const item = f.db.sqlite
      .prepare('SELECT trash_id FROM trash_meta WHERE page_id=?')
      .get(opened.pageId)!;
    assert.equal((await f.req('owner', `/api/trash/${item.trash_id}/restore`, 'POST')).status, 200);
    assert.equal((await f.get()).rows.find((row) => row.id === 'generic')?.pageId, opened.pageId);
    assert.equal(
      f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(opened.pageId)!
        .content,
      body,
    );
    assert.equal((await f.req('owner', `/api/pages/${ordinary.id}`, 'DELETE')).status, 200);
  } finally {
    await f.close();
  }
});

test('concurrent trash restores merge row snapshots without losing either row', async () => {
  const f = await fixture();
  try {
    await f.addRow('restore_a', 'A');
    await f.addRow('restore_b', 'B');
    await f.mutate({ type: 'row.delete', id: 'restore_a' });
    await f.mutate({ type: 'row.delete', id: 'restore_b' });
    const items = f.db.sqlite
      .prepare(
        "SELECT trash_id FROM trash_meta WHERE json_extract(page_meta_json,'$._databaseRow.id') IN('restore_a','restore_b')",
      )
      .all();
    assert.equal(items.length, 2);
    const results = await Promise.all(
      items.map((item) => f.req('owner', `/api/trash/${item.trash_id}/restore`, 'POST')),
    );
    assert.deepEqual(
      results.map((result) => result.status),
      [200, 200],
    );
    assert.deepEqual((await f.get()).rows.map((row) => row.id).sort(), ['restore_a', 'restore_b']);
  } finally {
    await f.close();
  }
});

test('pure replay rejects computed-cell writes and retains legacy option identity across renames', () => {
  const data = normalizeDatabase({
    title: 'Legacy',
    schema: {
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'state', name: 'State', type: 'select', options: ['Todo'] },
      ],
    },
    rows: [{ id: 'a', cells: { title: 'A', state: 'Todo' } }],
  });
  const emojis = normalizeDatabase({
    title: 'Emoji',
    schema: {
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'emoji', name: 'Emoji', type: 'select', options: ['😀', '😁'] },
      ],
    },
    rows: [],
  });
  assert.notEqual(
    emojis.schema.properties[1]!.options![0]!.id,
    emojis.schema.properties[1]!.options![1]!.id,
  );
  const option = data.schema.properties[1]!.options![0]!;
  const updated = applyDatabaseMutation(data, {
    type: 'property.update',
    id: 'state',
    patch: { options: [{ ...option, name: 'In progress' }] },
  });
  assert.equal(updated.rows[0]?.cells.state, option.id);
  const formula = applyDatabaseMutation(updated, {
    type: 'property.add',
    property: { id: 'calculated', name: 'Calculated', type: 'formula', formula: '1+2' },
  });
  assert.throws(() =>
    applyDatabaseMutation(formula, { type: 'row.update', id: 'a', cells: { calculated: 3 } }),
  );
});

test('database Trash preview uses its frozen default view and omits live relation data and row pages', async () => {
  const f = await fixture();
  try {
    const related = await f.create('Live related database');
    const storedAt = new Date().toISOString();
    const target = await f.req('owner', `/api/database/${related.id}/mutate`, 'POST', {
      type: 'row.add', row: { id: 'private-row', cells: { title: 'Private live related title' }, createdAt: storedAt, updatedAt: storedAt },
    });
    assert.equal(target.status, 200);
    await f.mutate({ type: 'property.add', property: { id: 'relation', name: 'External relationship', type: 'relation', relation: { databaseId: related.id } } });
    await f.mutate({ type: 'property.add', property: { id: 'people', name: 'Private people', type: 'person' } });
    await f.mutate({ type: 'row.add', row: { id: 'visible', cells: {
      title: 'Included archived row', relation: ['private-row'], people: ['owner'],
    }, createdAt: storedAt, updatedAt: storedAt } });
    await f.addRow('filtered', 'Filtered archived row');
    const { defaultViewId } = await f.get();
    await f.mutate({ type: 'view.update', id: defaultViewId, patch: {
      filters: [{ id: 'keep', propertyId: 'title', operator: 'contains', value: 'Included' }],
    } });
    const child = await f.req('owner', f.endpoint + '/row/visible/page');
    assert.equal(child.status, 200);
    const { pageId } = await child.json() as { pageId: string };
    assert.ok(pageId);
    assert.equal((await f.req('owner', '/api/pages/' + f.page.id, 'DELETE')).status, 200);
    const id = String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(f.page.id)!.trash_id);
    const response = await f.req('owner', '/api/trash/' + id, 'GET', undefined, { 'X-Workspace-Id': f.workspace.id });
    assert.equal(response.status, 200);
    const { item, preview } = await response.json() as TrashPreview;
    assert.equal(item.title, f.page.title);
    assert.equal(preview.type, 'database');
    assert.equal(preview.data.permission, 'view');
    assert.deepEqual(preview.data.views.map(({ id }) => id), [defaultViewId]);
    assert.deepEqual(preview.data.rows.map((row) => row.cells), [{ title: 'Included archived row' }]);
    assert.equal(preview.data.rows[0]?.pageId, undefined);
    assert.equal(preview.data.schema.properties.find((property) => property.id === 'relation')?.relation, undefined);
    const raw = JSON.stringify(preview.data);
    assert.ok(!raw.includes(pageId) && !raw.includes(related.id) && !raw.includes('Private live related title') &&
      !raw.includes('Filtered archived row') && !raw.includes('private-row'));
    assert.equal((await f.req('owner', '/api/pages/' + f.page.id)).status, 404);
    assert.equal((await f.req('owner', '/api/pages/' + pageId)).status, 404);
  } finally {
    f.close();
  }
});

test('database editor provenance follows real row writes through materialization and Trash', async () => {
  const f = await fixture();
  const pageEditor = (id: string) => f.db.sqlite.prepare(
    'SELECT user_id AS actor, edited_at AS stamp FROM page_last_editors WHERE page_id=?',
  ).get(id);
  const lazyEditor = (id: string) => f.db.sqlite.prepare(
    'SELECT user_id AS actor, edited_at AS stamp FROM database_row_last_editors WHERE database_id=? AND row_id=?',
  ).get(f.page.id, id);
  try {
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing/people`, 'POST', {
      email: 'member@example.test', permission: 'edit',
    })).status, 200);
    await f.addRow('open-later', 'Untouched');
    await f.addRow('trash-lazy', 'Untouched');
    const edit = { type: 'row.update', id: 'open-later', cells: { title: 'Changed by member' }, historyId: 'edit-a' } as const;
    await f.mutate(edit, 'member');
    await f.mutate({ type: 'row.update', id: 'trash-lazy', cells: { title: 'Changed by member' } }, 'member');
    const writer = lazyEditor('open-later');
    assert.equal(writer?.actor, 'member');
    assert.equal(pageEditor(f.page.id)?.actor, 'member');

    const replacement = await f.get();
    replacement.rows.find(({ id }) => id === 'open-later')!.updatedBy = 'other';
    assert.equal((await f.req('owner', f.endpoint, 'PUT', replacement)).status, 200);
    assert.deepEqual(lazyEditor('open-later'), writer);
    assert.equal(pageEditor(f.page.id)?.actor, 'member');
    assert.equal((await f.req('owner', f.endpoint, 'PUT', replacement)).status, 409);

    const materialize = await f.req('owner', f.endpoint + '/row/open-later/page');
    assert.equal(materialize.status, 200);
    const { pageId } = await materialize.json() as { pageId: string };
    assert.deepEqual(pageEditor(pageId), writer);
    assert.equal(lazyEditor('open-later'), undefined);
    assert.equal(pageEditor(f.page.id)?.actor, 'member');

    await f.mutate({ type: 'row.pageWidth', id: 'open-later', rowFullWidth: true });
    assert.equal(pageEditor(pageId)?.actor, 'owner');
    await f.mutate(edit, 'member');
    assert.equal(pageEditor(pageId)?.actor, 'owner');
    await f.mutate({ type: 'row.history', historyId: 'edit-a', direction: 'undo', requestId: 'undo-a' }, 'member');
    await f.mutate({ type: 'row.history', historyId: 'edit-a', direction: 'redo', requestId: 'redo-a' }, 'member');
    assert.equal(pageEditor(pageId)?.actor, 'member');
    assert.equal((await f.req('owner', `/api/pages/${pageId}`)).status, 200);
    const lastByRow = { 'open-later': pageEditor(pageId), 'trash-lazy': lazyEditor('trash-lazy') };

    await f.mutate({ type: 'row.bulkDelete', ids: ['open-later', 'trash-lazy'] });
    assert.equal(pageEditor(f.page.id)?.actor, 'owner');
    const archived = f.db.sqlite.prepare(`SELECT page_meta_json AS metadata FROM trash_meta
      WHERE page_meta_json ->> '_databaseId'=? AND page_meta_json ->> '$._databaseRow.id' IS NOT NULL`).all(f.page.id);
    assert.equal(archived.length, 2);
    for (const { metadata } of archived) {
      const item = JSON.parse(String(metadata)) as {
        _lastEditorId: string; _lastEditorAt: number; _databaseRow: { id: keyof typeof lastByRow };
      };
      assert.equal(item._lastEditorId, 'member');
      assert.equal(item._lastEditorAt, lastByRow[item._databaseRow.id]?.stamp);
      assert.equal(lazyEditor(item._databaseRow.id), undefined);
    }

    await f.mutate({ type: 'property.add', property: { id: 'note', name: 'Note', type: 'text' } });
    await f.addRow('guest-open');
    await f.addRow('guest-lazy');
    const guestRow = await (await f.req('owner', f.endpoint + '/row/guest-open/page')).json() as { pageId: string };
    assert.equal(pageEditor(guestRow.pageId)?.actor, 'owner');
    assert.equal(lazyEditor('guest-lazy')?.actor, 'owner');
    assert.equal((await f.req('owner', `/api/pages/${f.page.id}/sharing`, 'PUT', {
      access: 'link', permission: 'edit',
    })).status, 200);
    const visit = await f.req('', '/api/link-pages/' + f.page.id);
    const cookie = visit.headers.get('set-cookie')?.split(';')[0] ?? '';
    const response = await f.req('', f.endpoint + '/mutate', 'POST', {
      type: 'row.bulkUpdate', ids: ['guest-open', 'guest-lazy'], cells: { note: 'Guest edit' },
    }, { cookie, 'X-Link-Page-Id': f.page.id });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(pageEditor(f.page.id), undefined);
    assert.equal(pageEditor(guestRow.pageId), undefined);
    assert.equal(lazyEditor('guest-lazy'), undefined);
  } finally {
    await f.close();
  }
});

test('saving a linked view configuration records only its destination editor', async () => {
  const f = await fixture();
  const pageEditor = (id: string) => f.db.sqlite.prepare(
    'SELECT user_id AS actor, edited_at AS stamp FROM page_last_editors WHERE page_id=?',
  ).get(id);
  try {
    const host = await f.create('Linked view host', 'doc');
    for (const [id, permission] of [[f.page.id, 'view'], [host.id, 'edit']]) {
      assert.equal((await f.req('owner', `/api/pages/${id}/sharing/people`, 'POST', {
        email: 'member@example.test', permission,
      })).status, 200);
    }
    await f.addRow('initial');
    const sourceEditor = pageEditor(f.page.id);
    const id = crypto.randomUUID();
    const link = `/api/database/linked/${id}`;
    const view = { ...(await f.get()).views[0]!, id };
    assert.equal((await f.req('owner', f.endpoint + '/linked', 'POST', { id, pageId: host.id, view })).status, 200);
    const initial = await (await f.req('member', link)).json() as { viewRevision: string };
    const updated = { view: { ...view, name: 'Member saved view' }, viewRevision: initial.viewRevision };
    const save = await f.req('member', link, 'PATCH', updated);
    assert.equal(save.status, 200, await save.clone().text());
    const destinationEditor = pageEditor(host.id);
    assert.equal(destinationEditor?.actor, 'member');
    assert.deepEqual(pageEditor(f.page.id), sourceEditor);

    assert.equal((await f.req('owner', link, 'PATCH', updated)).status, 200);
    assert.deepEqual(pageEditor(host.id), destinationEditor);
    assert.equal((await f.req('owner', link, 'PATCH', {
      ...updated, view: { ...view, name: 'Lost stale edit' },
    })).status, 409);
    assert.deepEqual(pageEditor(host.id), destinationEditor);
  } finally {
    await f.close();
  }
});

test('whole database Trash preserves trusted lazy row attribution without reviving stale rows or former users', async () => {
  const f = await fixture();
  try {
    await f.addRow('attributed', 'Lazy row with editor');
    await f.addRow('deleted-user-row', 'Lazy row by deleted account');
    await f.addRow('materialized', 'Already materialized row');
    const materialized = await f.req('owner', f.endpoint + '/row/materialized/page');
    assert.ok(materialized.ok, await materialized.clone().text());
    const editedAt = Date.now();
    const trust = f.db.sqlite.prepare('INSERT OR REPLACE INTO database_row_last_editors(database_id,row_id,user_id,edited_at) VALUES(?,?,?,?)');
    trust.run(f.page.id, 'attributed', 'owner', editedAt);
    trust.run(f.page.id, 'deleted-user-row', 'other', editedAt);
    trust.run(f.page.id, 'materialized', 'member', editedAt);
    trust.run(f.page.id, 'stale-row', 'member', editedAt);
    assert.equal((await f.req('owner', '/api/pages/' + f.page.id, 'DELETE')).status, 200);
    const archived = f.db.sqlite.prepare('SELECT trash_id,page_meta_json FROM trash_meta WHERE page_id=?').get(f.page.id)!;
    assert.deepEqual(JSON.parse(String(archived.page_meta_json))._databaseRowEditors, [
      ['attributed', 'owner', editedAt], ['deleted-user-row', 'other', editedAt],
    ]);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM database_row_last_editors WHERE database_id=?').get(f.page.id)?.count, 0);
    const path = '/api/trash/' + archived.trash_id;
    const view = await f.req('owner', path);
    assert.equal(view.status, 200);
    const body = await view.text();
    assert.doesNotMatch(body, /_databaseRowEditors|lastEditorId|stale-row/);
    f.db.sqlite.prepare("DELETE FROM users WHERE id='other'").run();
    const restore = await f.req('owner', path + '/restore', 'POST');
    assert.equal(restore.status, 200, await restore.clone().text());
    const live = f.db.sqlite.prepare('SELECT row_id,user_id,edited_at FROM database_row_last_editors WHERE database_id=?').all(f.page.id);
    assert.deepEqual(live.map((entry) => ({ ...entry })), [{ row_id: 'attributed', user_id: 'owner', edited_at: editedAt }]);
  } finally {
    f.close();
  }
});

test('row transfer remaps a complete self-relation pair and restores both ends through undo and redo', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Compatible destination');
    const incompatible = await f.create('Incompatible destination');
    const endpoint = (page: Page) => `/api/database/${page.id}`;
    const edit = async (page: Page, action: DbMutation) => {
      const response = await f.req('owner', `${endpoint(page)}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json() as DbData;
    };
    const createPair = async (page: Page, id: string, inverseName = 'Dependents') => {
      const result = await edit(page, { type: 'property.add', inverseName, property: {
        id, name: 'Prerequisites', type: 'relation', relation: { databaseId: page.id },
      } });
      const inverse = result.schema.properties.find((property) => property.id === id)?.relation?.inversePropertyId;
      assert.ok(inverse && inverse !== id);
      return inverse;
    };
    const sourceProperty = 'source-forward';
    const targetProperty = 'target-forward';
    const sourceInverse = await createPair(f.page, sourceProperty);
    const targetInverse = await createPair(target, targetProperty);
    await createPair(incompatible, 'other-forward', 'Different inverse');
    const stamp = new Date().toISOString();
    const add = (page: Page, id: string, title: string) => edit(page, { type: 'row.add',
      row: { id, cells: { title }, createdAt: stamp, updatedAt: stamp } });
    await add(f.page, 'alpha', 'Moving alpha');
    await add(f.page, 'beta', 'Moving beta');
    await add(f.page, 'source-spare', 'Unrelated source');
    await add(target, 'alpha', 'Existing destination collision');
    await add(target, 'target-spare', 'Unrelated destination');
    await edit(f.page, { type: 'row.update', id: 'alpha', cells: { [sourceProperty]: ['beta'] } });
    await edit(target, { type: 'row.update', id: 'alpha', cells: { [targetProperty]: ['target-spare'] } });
    const alphaPage = await f.req('owner', `${f.endpoint}/row/alpha/page`);
    assert.equal(alphaPage.status, 200);
    const { pageId } = await alphaPage.json() as { pageId: string };
    const originalBody = templateBody('Existing content follows the alpha page');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: originalBody })).status, 200);

    const headers = { 'X-Workspace-Id': f.workspace.id };
    const command = (body: unknown, suffix = '') => f.req('owner', `${f.endpoint}/rows/move${suffix}`, 'POST', body, headers);
    const request = (rowIds: string[], databaseId = target.id) => ({ rowIds, destination: { kind: 'database', databaseId } });
    const raw = (id: string) => String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content);
    const content = (page: Page) => JSON.parse(raw(page.id)) as DbData;
    const localLinks = (page: Page, rowId: string, propertyId: string) => content(page).rows.find(({ id }) => id === rowId)?.cells[propertyId];
    const pageCount = () => f.db.sqlite.prepare('SELECT count(*) AS total FROM pages_meta WHERE parent_id IN (?,?)')
      .get(f.page.id, target.id)?.total;
    await edit(f.page, { type: 'row.update', id: 'alpha', cells: { [sourceProperty]: ['beta', 'source-spare'] } });
    await edit(target, { type: 'property.update', id: targetProperty, patch: { relation: { databaseId: target.id, limit: 1 } } });
    const capped = [raw(f.page.id), raw(target.id), pageCount()];
    const limited = await command(request(['alpha', 'beta', 'source-spare']));
    assert.equal(limited.status, 409, await limited.clone().text());
    assert.equal((await limited.json() as { code: string }).code, 'reciprocalRelation');
    assert.deepEqual([raw(f.page.id), raw(target.id), pageCount()], capped);
    await edit(f.page, { type: 'row.update', id: 'alpha', cells: { [sourceProperty]: ['beta'] } });
    await edit(target, { type: 'property.update', id: targetProperty, patch: { relation: { databaseId: target.id } } });
    const before = [raw(f.page.id), raw(target.id), raw(incompatible.id), pageCount()];
    for (const invalid of [request(['alpha']), request(['alpha', 'beta'], incompatible.id)]) {
      const rejected = await command(invalid);
      assert.equal(rejected.status, 409, await rejected.clone().text());
      assert.equal((await rejected.json() as { code: string }).code, 'reciprocalRelation');
      assert.deepEqual([raw(f.page.id), raw(target.id), raw(incompatible.id), pageCount()], before);
    }
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('library_row_target_changed'))) {
        raced = true;
        f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content,'$.rows[0].cells.title',?) WHERE page_id=?`)
          .run('Concurrent destination edit', target.id);
      }
      return batch(statements);
    };
    const blocked = await command(request(['alpha', 'beta']));
    f.db.batch = batch;
    assert.equal(blocked.status, 409, await blocked.clone().text());
    assert.ok(raced);
    assert.equal(raw(f.page.id), before[0]);
    assert.equal(pageCount(), before[3]);
    assert.equal(content(target).rows[0]?.cells.title, 'Concurrent destination edit');

    const response = await command(request(['alpha', 'beta']));
    assert.equal(response.status, 200, await response.clone().text());
    const moved = await response.json() as { undoId?: string; rows: Array<{ sourceRowId: string; rowId: string; pageId: string }> };
    const [alpha, beta] = moved.rows;
    assert.ok(moved.undoId && alpha && beta);
    assert.deepEqual([alpha.sourceRowId, alpha.pageId, beta.sourceRowId], ['alpha', pageId, 'beta']);
    assert.notEqual(alpha.rowId, 'alpha');
    assert.deepEqual(content(f.page).rows.map(({ id }) => id), ['source-spare']);
    assert.deepEqual(localLinks(target, alpha.rowId, targetProperty), [beta.rowId]);
    assert.deepEqual(localLinks(target, beta.rowId, targetInverse), [alpha.rowId]);
    assert.deepEqual(localLinks(target, 'alpha', targetProperty), ['target-spare']);
    assert.deepEqual(localLinks(target, 'target-spare', targetInverse), ['alpha']);

    const undo = { undoId: moved.undoId };
    const beforePairDrift = raw(target.id);
    const stale = content(target);
    for (const property of stale.schema.properties) {
      if ((property.id === targetProperty || property.id === targetInverse) && property.relation)
        property.relation.inverseArchiveId = 'archived-pair';
    }
    const writeTarget = (content: string) => f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(content, target.id);
    writeTarget(JSON.stringify(stale));
    const duringPairDrift = [raw(f.page.id), raw(target.id)];
    assert.equal((await command(undo, '/undo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], duringPairDrift);
    writeTarget(beforePairDrift);

    await add(f.page, 'alpha', 'New source collision');
    const duringUndoCollision = [raw(f.page.id), raw(target.id)];
    assert.equal((await command(undo, '/undo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], duringUndoCollision);
    await edit(f.page, { type: 'row.delete', id: 'alpha' });
    const undone = await command(undo, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId?: string };
    assert.ok(redoId);
    assert.deepEqual(localLinks(f.page, 'alpha', sourceProperty), ['beta']);
    assert.deepEqual(localLinks(f.page, 'beta', sourceInverse), ['alpha']);
    assert.equal(content(f.page).rows.find(({ id }) => id === 'alpha')?.pageId, pageId);
    assert.deepEqual(content(target).rows.map(({ id }) => id), ['alpha', 'target-spare']);

    await add(target, alpha.rowId, 'New redo collision');
    const duringRedoCollision = [raw(f.page.id), raw(target.id)];
    assert.equal((await command({ redoId }, '/redo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], duringRedoCollision);
    await edit(target, { type: 'row.delete', id: alpha.rowId });
    const redone = await command({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.deepEqual((await redone.json() as { rows: typeof moved.rows }).rows, moved.rows);
    assert.deepEqual(localLinks(target, alpha.rowId, targetProperty), [beta.rowId]);
    assert.deepEqual(localLinks(target, beta.rowId, targetInverse), [alpha.rowId]);
    assert.equal(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(pageId)?.content, originalBody);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('confirmed row moves into a plain folder clean and replay external reciprocal links atomically', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const peer = await f.create('External peer');
    const folder = await f.create('Ordinary folder', 'doc');
    const peerApi = `/api/database/${peer.id}`;
    const stamp = new Date().toISOString();
    const peerRow = await f.req('owner', `${peerApi}/mutate`, 'POST', { type: 'row.add', row: {
      id: 'peer-row', cells: { title: 'Outside row' }, createdAt: stamp, updatedAt: stamp,
    } });
    assert.equal(peerRow.status, 200, await peerRow.clone().text());
    assert.equal((await f.req('owner', `${peerApi}/row/peer-row/page`)).status, 200);
    const data = await f.mutate({ type: 'property.add', inverseName: 'Linked inward', property: {
      id: 'outgoing', name: 'External', type: 'relation', relation: { databaseId: peer.id },
    } });
    const inverse = data.schema.properties.find(({ id }) => id === 'outgoing')?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.addRow('retained');
    await f.addRow('departing');
    for (const id of ['retained', 'departing'])
      await f.mutate({ type: 'row.update', id, cells: { outgoing: ['peer-row'] } });
    const pageResponse = await f.req('owner', f.endpoint + '/row/departing/page');
    assert.equal(pageResponse.status, 200);
    const { pageId } = await pageResponse.json() as { pageId: string };
    const original = templateBody('Document body before standalone move');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: original })).status, 200);

    const raw = (id: string) => String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content);
    const backlink = () => (JSON.parse(raw(peer.id)) as DbData).rows[0]?.cells[inverse];
    const location = () => f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(pageId)?.parent_id;
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const send = (body: unknown, suffix = '') => f.req('owner', `${f.endpoint}/rows/move${suffix}`, 'POST', body, headers);
    const confirmedRequest = async (rowIds: string[]) => {
      const request = { rowIds, destination: { kind: 'page', pageId: folder.id } };
      const proposed = await send(request);
      assert.equal(proposed.status, 409, await proposed.clone().text());
      const response = await proposed.json() as { code: string; confirmation?: string };
      assert.equal(response.code, 'propertyLoss');
      assert.ok(response.confirmation);
      return { ...request, confirmation: response.confirmation };
    };
    assert.deepEqual(backlink(), ['retained', 'departing']);
    const move = await confirmedRequest(['departing']);
    const before = raw(f.page.id);
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('database_row_move_reciprocal_changed'))) {
        raced = true;
        f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content,'$.rows[0].cells.title','Concurrent peer edit') WHERE page_id=?`)
          .run(peer.id);
      }
      return batch(statements);
    };
    const conflicted = await send(move);
    f.db.batch = batch;
    assert.equal(conflicted.status, 409, await conflicted.clone().text());
    assert.ok(raced);
    assert.equal(raw(f.page.id), before);
    assert.equal(location(), f.page.id);
    assert.deepEqual(backlink(), ['retained', 'departing']);

    const response = await send(move);
    assert.equal(response.status, 200, await response.clone().text());
    const moved = await response.json() as { movedIds: string[]; undoId?: string };
    assert.deepEqual(moved.movedIds, [pageId]);
    const undoId = moved.undoId;
    assert.ok(undoId);
    assert.equal(location(), folder.id);
    assert.equal(raw(pageId), original);
    assert.deepEqual(backlink(), ['retained']);
    const edited = templateBody('Document edited as a standalone page');
    assert.equal((await f.req('owner', `/api/pages/${pageId}/content`, 'PUT', { content: edited })).status, 200);

    const saved = String(f.db.sqlite.prepare('SELECT snapshot_json FROM database_row_move_undo WHERE id=?').get(undoId)?.snapshot_json);
    const legacy = JSON.parse(saved) as { reciprocal?: unknown };
    assert.ok(Array.isArray(legacy.reciprocal) && legacy.reciprocal.length === 1);
    delete legacy.reciprocal;
    const writeUndo = (snapshot: string) => f.db.sqlite.prepare('UPDATE database_row_move_undo SET snapshot_json=? WHERE id=?')
      .run(snapshot, undoId);
    writeUndo(JSON.stringify(legacy));
    const beforeLegacy = [raw(f.page.id), raw(peer.id), location()];
    assert.equal((await send({ undoId }, '/undo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(peer.id), location()], beforeLegacy);
    writeUndo(saved);

    const undone = await send({ undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId?: string };
    assert.ok(redoId);
    assert.equal(location(), f.page.id);
    assert.equal(raw(pageId), edited);
    assert.deepEqual((await f.get()).rows.find(({ id }) => id === 'departing')?.cells.outgoing, ['peer-row']);
    assert.deepEqual(backlink(), ['retained', 'departing']);
    const redone = await send({ redoId }, '/redo');
    assert.equal(redone.status, 200, await redone.clone().text());
    assert.equal(location(), folder.id);
    assert.equal(raw(pageId), edited);
    assert.deepEqual(backlink(), ['retained']);

    const local = await f.mutate({ type: 'property.add', inverseName: 'Local inverse', property: {
      id: 'local', name: 'Local pair', type: 'relation', relation: { databaseId: f.page.id },
    } });
    const localInverse = local.schema.properties.find(({ id }) => id === 'local')?.relation?.inversePropertyId;
    assert.ok(localInverse);
    await f.addRow('local-one');
    await f.addRow('local-two');
    await f.mutate({ type: 'row.update', id: 'local-one', cells: { local: ['local-two'] } });
    const partial = await confirmedRequest(['local-one']);
    const split = raw(f.page.id);
    const refused = await send(partial);
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal((await refused.json() as { code: string }).code, 'reciprocalRelation');
    assert.equal(raw(f.page.id), split);
    const localMove = await send(await confirmedRequest(['local-one', 'local-two']));
    assert.equal(localMove.status, 200, await localMove.clone().text());
    const localReceipt = await localMove.json() as { undoId?: string };
    assert.ok(localReceipt.undoId);
    assert.equal((await send({ undoId: localReceipt.undoId }, '/undo')).status, 200);
    const restored = await f.get();
    assert.deepEqual(restored.rows.find(({ id }) => id === 'local-one')?.cells.local, ['local-two']);
    assert.deepEqual(restored.rows.find(({ id }) => id === 'local-two')?.cells[localInverse], ['local-one']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});

test('confirmed direct reciprocal transfers detach only retained destination backlinks and replay without displacement', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const target = await f.create('Direct reciprocal destination');
    const sourceApi = f.endpoint;
    const targetApi = `/api/database/${target.id}`;
    const headers = { 'X-Workspace-Id': f.workspace.id };
    const forward = 'direct';
    const configured = await f.mutate({ type: 'property.add', inverseName: 'References from source', property: {
      id: forward, name: 'Direct relation', type: 'relation', relation: { databaseId: target.id, limit: 1 },
    } });
    const inverse = configured.schema.properties.find(({ id }) => id === forward)?.relation?.inversePropertyId;
    assert.ok(inverse);
    await f.mutate({ type: 'property.add', property: { id: inverse, name: 'Original source row', type: 'relation',
      relation: { databaseId: f.page.id } } });
    const editTarget = async (action: DbMutation) => {
      const response = await f.req('owner', `${targetApi}/mutate`, 'POST', action);
      assert.equal(response.status, 200, await response.clone().text());
    };
    await editTarget({ type: 'property.add', property: { id: forward, name: 'Direct relation', type: 'relation',
      relation: { databaseId: target.id } } });
    const stamp = new Date().toISOString();
    const addTarget = (id: string, title: string) => editTarget({ type: 'row.add', row: { id, cells: { title }, createdAt: stamp, updatedAt: stamp } });
    await addTarget('moving', 'Retained destination row with a colliding ID');
    const retainedReply = await f.req('owner', `${targetApi}/row/moving/page`);
    assert.equal(retainedReply.status, 200);
    const { pageId: retainedPageId } = await retainedReply.json() as { pageId: string };
    await f.addRow('keep');
    await f.addRow('moving');
    await f.mutate({ type: 'row.update', id: 'keep', cells: { [forward]: ['moving'] } });
    await f.mutate({ type: 'row.update', id: 'moving', cells: { [forward]: ['moving'], [inverse]: ['keep'] } });
    const originalReply = await f.req('owner', `${sourceApi}/row/moving/page`);
    assert.equal(originalReply.status, 200);
    const { pageId: originalPageId } = await originalReply.json() as { pageId: string };
    const body = templateBody('This original page stays intact');
    assert.equal((await f.req('owner', `/api/pages/${originalPageId}/content`, 'PUT', { content: body })).status, 200);

    const raw = (id: string) => String(f.db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content);
    const rows = (id: string) => (JSON.parse(raw(id)) as DbData).rows;
    const backlinks = () => rows(target.id).find(({ id }) => id === 'moving')?.cells[inverse];
    const parent = (pageId: string) => f.db.sqlite.prepare('SELECT parent_id FROM pages_meta WHERE id=?').get(pageId)?.parent_id;
    const send = (api: string, request: unknown, suffix = '') => f.req('owner', `${api}/rows/move${suffix}`, 'POST', request, headers);
    const confirm = async (api: string, databaseId: string, losses: string[], rowId = 'moving') => {
      const move = { rowIds: [rowId], destination: { kind: 'database', databaseId } };
      const proposed = await send(api, move);
      assert.equal(proposed.status, 409, await proposed.clone().text());
      const result = await proposed.json() as { code: string; confirmation?: string; properties: string[] };
      assert.equal(result.code, 'propertyLoss');
      assert.deepEqual(result.properties, losses);
      assert.ok(result.confirmation);
      return { ...move, confirmation: result.confirmation };
    };
    const lossNames = ['Direct relation', 'Original source row'];
    const writeTarget = (data: string) => f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(data, target.id);
    const originalTarget = raw(target.id);
    const stale = JSON.parse(originalTarget) as DbData;
    stale.schema.properties.find(({ id }) => id === inverse)!.relation!.inversePropertyId = 'wrong-source-property';
    writeTarget(JSON.stringify(stale));
    const staleState = [raw(f.page.id), raw(target.id)];
    assert.equal((await send(sourceApi, await confirm(sourceApi, target.id, lossNames))).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], staleState);
    writeTarget(originalTarget);

    const originalSource = raw(f.page.id);
    const orphan = JSON.parse(originalSource) as DbData;
    delete orphan.rows.find(({ id }) => id === 'moving')!.cells[forward];
    const writeSource = (data: string) => f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run(data, f.page.id);
    writeSource(JSON.stringify(orphan));
    const orphanState = [raw(f.page.id), raw(target.id)];
    assert.equal((await send(sourceApi, await confirm(sourceApi, target.id, ['Original source row']))).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], orphanState);
    writeSource(originalSource);

    const request = await confirm(sourceApi, target.id, lossNames);
    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) =>
        (statement as unknown as { sql: string }).sql.includes('library_row_target_changed'))) {
        raced = true;
        f.db.sqlite.prepare(`UPDATE page_content SET content=json_set(content,'$.rows[0].cells.title','Race before CAS') WHERE page_id=?`)
          .run(target.id);
      }
      return batch(statements);
    };
    assert.equal((await send(sourceApi, request)).status, 409);
    f.db.batch = batch;
    assert.ok(raced);
    assert.equal(raw(f.page.id), originalSource);
    assert.deepEqual(backlinks(), ['keep', 'moving']);
    assert.equal(parent(originalPageId), f.page.id);
    assert.equal(parent(retainedPageId), target.id);

    const response = await send(sourceApi, await confirm(sourceApi, target.id, lossNames));
    assert.equal(response.status, 200, await response.clone().text());
    const moved = await response.json() as { rows: Array<{ rowId: string; pageId: string }>; undoId?: string };
    const movedId = moved.rows[0]?.rowId;
    assert.ok(movedId && moved.undoId);
    assert.notEqual(movedId, 'moving');
    assert.equal(moved.rows[0]?.pageId, originalPageId);
    assert.equal(rows(target.id).find(({ id }) => id === movedId)?.cells[forward], undefined);
    assert.equal(rows(target.id).find(({ id }) => id === movedId)?.cells[inverse], undefined);
    assert.deepEqual(backlinks(), ['keep']);
    assert.equal(raw(originalPageId), body);
    const undone = await send(sourceApi, { undoId: moved.undoId }, '/undo');
    assert.equal(undone.status, 200, await undone.clone().text());
    const { redoId } = await undone.json() as { redoId?: string };
    assert.ok(redoId);
    assert.equal(parent(originalPageId), f.page.id);
    const restored = rows(f.page.id).find(({ id }) => id === 'moving');
    assert.deepEqual(restored?.cells[forward], ['moving']);
    assert.deepEqual(restored?.cells[inverse], ['keep']);
    assert.deepEqual(backlinks(), ['keep', 'moving']);
    assert.equal((await send(sourceApi, { redoId }, '/redo')).status, 200);
    assert.deepEqual(backlinks(), ['keep']);
    assert.equal(parent(originalPageId), target.id);
    assert.equal(raw(originalPageId), body);

    const reverse = await send(targetApi, await confirm(targetApi, f.page.id, ['References from source']));
    assert.equal(reverse.status, 200, await reverse.clone().text());
    const reverseMove = await reverse.json() as { undoId?: string };
    assert.ok(reverseMove.undoId);
    assert.equal(parent(retainedPageId), f.page.id);
    assert.deepEqual(rows(f.page.id).find(({ id }) => id === 'keep')?.cells[forward], []);
    await addTarget('new-peer', 'New one-page target');
    await f.mutate({ type: 'row.update', id: 'keep', cells: { [forward]: ['new-peer'] } });
    const occupied = [raw(f.page.id), raw(target.id)];
    assert.equal((await send(targetApi, { undoId: reverseMove.undoId }, '/undo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], occupied);
    await f.mutate({ type: 'row.update', id: 'keep', cells: { [forward]: [] } });
    assert.equal((await send(targetApi, { undoId: reverseMove.undoId }, '/undo')).status, 200);
    assert.equal(parent(retainedPageId), target.id);
    assert.equal(parent(originalPageId), target.id);
    assert.deepEqual(backlinks(), ['keep']);
    assert.deepEqual(rows(f.page.id).find(({ id }) => id === 'keep')?.cells[forward], ['moving']);

    const sourceLimit = (limit?: 1) => f.mutate({ type: 'property.update', id: forward,
      patch: { relation: { databaseId: target.id, limit } } });
    await sourceLimit();
    await f.mutate({ type: 'row.update', id: 'keep', cells: { [forward]: ['moving', 'new-peer'] } });
    const multiple = await send(sourceApi, await confirm(sourceApi, target.id, ['Direct relation'], 'keep'));
    assert.equal(multiple.status, 200, await multiple.clone().text());
    const multipleMove = await multiple.json() as { undoId?: string };
    assert.ok(multipleMove.undoId);
    await sourceLimit(1);
    const capped = [raw(f.page.id), raw(target.id)];
    assert.equal((await send(sourceApi, { undoId: multipleMove.undoId }, '/undo')).status, 409);
    assert.deepEqual([raw(f.page.id), raw(target.id)], capped);
    await sourceLimit();
    assert.equal((await send(sourceApi, { undoId: multipleMove.undoId }, '/undo')).status, 200);
    assert.deepEqual(rows(f.page.id).find(({ id }) => id === 'keep')?.cells[forward], ['moving', 'new-peer']);
  } finally {
    f.db.batch = batch;
    await f.close();
  }
});
