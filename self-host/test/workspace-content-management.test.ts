import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import {
  mutateWorkspaceContentManagement, readWorkspaceContentManagement, WorkspaceContentManagementConflict,
} from '../../worker/src/db/workspace-content-management';
import { startSession } from '../../worker/src/lib/session';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import type { WorkspaceContentManagementDetail, WorkspaceContentResults } from '../../worker/src/lib/workspace-content-types';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-workspace-content-management-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  const users = ['owner', 'author', 'member', 'guest'];
  for (const id of users) db.sqlite.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
    VALUES(?,?,?,?,1,1,1)`).run(id, id, id, `${id}@workspace-content.test`);
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'workspace-content-manage-test-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies = new Map<string, string>();
  for (const id of users) cookies.set(id,
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers.get('set-cookie')!.split(';')[0]!);
  const req = (id: string, url: string, method = 'GET', data?: unknown, workspaceId?: string) =>
    host.fetch(new Request(`http://localhost${url}`, { method, headers: {
      cookie: cookies.get(id) ?? '', ...(workspaceId && { 'X-Workspace-Id': workspaceId }),
      ...(data !== undefined && !(data instanceof FormData) && { 'Content-Type': 'application/json' }),
    }, ...(data !== undefined && { body: data instanceof FormData ? data : JSON.stringify(data) }) }));
  const json = async <T>(id: string, url: string, method = 'GET', data?: unknown, workspaceId?: string) => {
    const response = await req(id, url, method, data, workspaceId);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const space = (await json<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name: 'Manage' })).workspace;
  for (const id of ['author', 'member']) db.sqlite.prepare(
    "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',1)",
  ).run(space.id, id);
  const actor = { workspaceId: space.id, actorId: 'owner' };
  const create = (title: string, input: Partial<Page> = {}) => json<Page>('author', '/api/pages', 'POST', { title, ...input }, space.id);
  const share = (id: string, user: string, permission: string) => json('author', `/api/pages/${id}/sharing/people`, 'POST', {
    email: `${user}@workspace-content.test`, permission,
  });
  return { db, req, json, space, actor, create, share, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

const conflict = (reason: string) => (error: unknown) =>
  error instanceof WorkspaceContentManagementConflict && error.reason === reason;

test('owner content search and CSV filter live archives independently from Trash and continue to check body access', async () => {
  const f = await fixture();
  try {
    const parent = await f.create('Archive searchable parent');
    const child = await f.create('Archive inherited child', { parentId: parent.id });
    const live = await f.create('Archive active record');
    const deleted = await f.create('Archive trash record');
    await f.json('author', `/api/pages/${child.id}/content`, 'PUT', { content: '# Private unique body' });
    await f.json('author', `/api/pages/${parent.id}/archive`, 'PUT', { archived: true });
    await f.json('author', `/api/pages/${deleted.id}`, 'DELETE');
    const path = `/api/workspaces/${f.space.id}/content-search`;
    const search = (params: Record<string, string>) => f.json<WorkspaceContentResults>('owner', `${path}?${new URLSearchParams(params)}`);
    assert.deepEqual(new Set((await search({ q: 'Archive', status: 'active' })).items.map(({ pageId }) => pageId)),
      new Set([parent.id, child.id, live.id]));
    assert.deepEqual((await search({ q: 'Archive', status: 'active', contentStatus: 'active' })).items.map(({ pageId }) => pageId), [live.id]);
    const archived = (await search({ q: 'Archive', status: 'active', contentStatus: 'archived' })).items;
    assert.deepEqual(new Set(archived.map(({ pageId }) => pageId)), new Set([parent.id, child.id]));
    assert.ok(archived.every((item) => item.status === 'active' && item.archived && !item.canOpen));
    assert.deepEqual((await search({ q: 'Archive', status: 'trash', contentStatus: 'all' })).items.map(({ pageId }) => pageId), [deleted.id]);
    assert.deepEqual((await search({ q: 'Private unique body', status: 'active', contentStatus: 'archived' })).items, []);
    await f.share(child.id, 'owner', 'view');
    assert.deepEqual((await search({ q: 'Private unique body', status: 'active', contentStatus: 'archived' })).items.map(({ pageId }) => pageId), [child.id]);
    const response = await f.req('owner', `${path}/export?status=active&contentStatus=archived`);
    assert.ok(response.ok);
    const csv = await response.text();
    assert.match(csv, /Archive inherited child,페이지,보관됨/);
    assert.doesNotMatch(csv, /Archive active record|Archive trash record|Private unique body/);
    assert.equal((await f.req('member', `${path}?status=active&contentStatus=archived`)).status, 403);
    assert.equal((await f.req('owner', `${path}?status=active&contentStatus=unsupported`)).status, 400);
  } finally {
    await f.close();
  }
});

test('workspace-owner sharing management edits only direct access and never needs document access', async () => {
  const f = await fixture();
  try {
    const db = f.db.binding();
    const parent = await f.create('Original parent');
    const child = await f.create('Managed page', { parentId: parent.id });
    const pagePath = `/api/pages/${child.id}`;
    const management = `/api/workspaces/${f.space.id}/content-search/manage/active/${child.id}`;
    const body = '# Private authored content';
    await f.json('author', `${pagePath}/content`, 'PUT', { content: body });
    await f.share(parent.id, 'guest', 'view');
    assert.equal((await f.req('owner', pagePath)).status, 403);

    const detail = await f.json<WorkspaceContentManagementDetail>('owner', management);
    assert.ok(detail);
    assert.equal(detail.parentTitle, parent.title);
    assert.equal(detail.ownerId, 'author');
    assert.deepEqual(detail.people.find(({ id }) => id === 'guest'), { id: 'guest', name: 'guest', permission: 'view', inherited: true });
    assert.deepEqual(detail.members.map(({ id }) => id).sort(), ['author', 'member', 'owner']);
    assert.doesNotMatch(JSON.stringify(detail), /Private authored content|@workspace-content\.test/);
    assert.equal((await f.req('author', management)).status, 403);
    assert.equal((await f.req('member', management, 'PATCH', { generation: detail.generation,
      kind: 'general', access: 'link', permission: 'view' })).status, 403);
    assert.equal(await readWorkspaceContentManagement(db, { ...f.actor, actorId: 'author' }, 'active', child.id), null);
    assert.equal(await readWorkspaceContentManagement(db, { ...f.actor, workspaceId: 'other' }, 'active', child.id), null);

    const apply = (change: Parameters<typeof mutateWorkspaceContentManagement>[4], generation = child.createdAt) =>
      mutateWorkspaceContentManagement(db, f.actor, 'active', child.id, change, generation);
    await assert.rejects(apply({ kind: 'grant', userId: 'author', permission: 'view' }), conflict('ownerImmutable'));
    await assert.rejects(apply({ kind: 'grant', userId: 'guest', permission: 'edit' }), conflict('invalidRecipient'));
    await assert.rejects(apply({ kind: 'grant', userId: 'member', permission: 'view' }, child.createdAt - 1), conflict('stale'));
    assert.equal((await f.req('member', pagePath)).status, 403);

    assert.equal((await apply({ kind: 'revoke', userId: 'guest' }))?.people.find(({ id }) => id === 'guest')?.inherited, true);
    const added = await f.json<WorkspaceContentManagementDetail>('owner', management, 'PATCH', {
      generation: detail.generation, kind: 'grant', userId: 'member', permission: 'view',
    });
    assert.equal(added?.people.find(({ id }) => id === 'member')?.permission, 'view');
    assert.equal((await f.json<Page & { content: string }>('member', pagePath)).content, body);
    assert.equal((await f.req('owner', pagePath)).status, 403);
    const activity = () => f.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM workspace_activity
      WHERE page_id=? AND kind='pageSharingChanged' AND actor_id='owner'`).get(child.id)?.n;
    const beforeNoop = activity();
    assert.equal(beforeNoop, 1);
    await apply({ kind: 'grant', userId: 'member', permission: 'view' });
    assert.equal(activity(), beforeNoop);

    await f.share(child.id, 'guest', 'comment');
    const updated = await apply({ kind: 'grant', userId: 'guest', permission: 'edit' });
    assert.deepEqual(updated?.people.find(({ id }) => id === 'guest'),
      { id: 'guest', name: 'guest', permission: 'edit', inheritedPermission: 'view' });
    const revoked = await apply({ kind: 'revoke', userId: 'guest' });
    assert.equal(revoked?.people.find(({ id }) => id === 'guest')?.permission, 'view');
    assert.equal(revoked?.people.find(({ id }) => id === 'guest')?.inherited, true);
    await apply({ kind: 'revoke', userId: 'member' });
    assert.equal((await f.req('member', pagePath)).status, 403);
    assert.equal(f.db.sqlite.prepare('SELECT permission FROM page_permissions WHERE page_id=? AND user_id=?')
      .get(parent.id, 'guest')?.permission, 'view');
  } finally {
    await f.close();
  }
});

test('protected and archived pages enforce visibility, current workspace ownership and unambiguous generation', async () => {
  const f = await fixture();
  try {
    const db = f.db.binding();
    const sealed = await f.create('Protected title');
    await f.share(sealed.id, 'member', 'comment');
    f.db.sqlite.prepare('UPDATE pages_meta SET wrapped_key=? WHERE id=?').run('opaque-vault-wrapper', sealed.id);
    const sealedDetail = await readWorkspaceContentManagement(db, f.actor, 'active', sealed.id);
    assert.equal(sealedDetail?.protected, true);
    assert.equal(sealedDetail?.title, '');
    await assert.rejects(mutateWorkspaceContentManagement(db, f.actor, 'active', sealed.id,
      { kind: 'general', access: 'link', permission: 'view' }, sealed.createdAt), conflict('protected'));
    await assert.rejects(mutateWorkspaceContentManagement(db, f.actor, 'active', sealed.id,
      { kind: 'grant', userId: 'member', permission: 'edit' }, sealed.createdAt), conflict('protected'));
    const safe = await mutateWorkspaceContentManagement(db, f.actor, 'active', sealed.id,
      { kind: 'revoke', userId: 'member' }, sealed.createdAt);
    assert.equal(safe?.people.some(({ id }) => id === 'member'), false);

    const ordinary = await f.json<Page>('author', '/api/pages', 'POST', {
      title: 'Archived content', creationId: crypto.randomUUID(),
    }, f.space.id);
    await f.json('author', `/api/pages/${ordinary.id}`, 'DELETE');
    const trashId = String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(ordinary.id)!.trash_id);
    const management = `/api/workspaces/${f.space.id}/content-search/manage/trash/${trashId}`;
    const mutate = () => mutateWorkspaceContentManagement(db, f.actor, 'trash', trashId,
      { kind: 'general', access: 'workspace', permission: 'view' }, ordinary.createdAt);
    const archived = await readWorkspaceContentManagement(db, f.actor, 'trash', trashId);
    assert.equal(archived?.pageId, ordinary.id);
    assert.equal(await readWorkspaceContentManagement(db, f.actor, 'active', ordinary.id), null);
    assert.equal((await f.json<WorkspaceContentManagementDetail>('owner', management, 'PATCH', {
      generation: archived?.generation, kind: 'general', access: 'workspace', permission: 'view',
    })).generalAccess, 'workspace');
    assert.equal((await f.req('member', `/api/pages/${ordinary.id}`)).status, 404);

    f.db.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE trash_id=?').run(Date.now() - 1000, trashId);
    assert.equal(await readWorkspaceContentManagement(db, f.actor, 'trash', trashId), null);
    assert.equal(await mutate(), null);
    f.db.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=NULL WHERE trash_id=?').run(trashId);

    const batch = f.db.batch.bind(f.db);
    f.db.batch = (statements) => {
      f.db.batch = batch;
      f.db.sqlite.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id='owner'").run(f.space.id);
      return batch(statements);
    };
    assert.equal(await mutateWorkspaceContentManagement(db, f.actor, 'trash', trashId,
      { kind: 'general', access: 'restricted', permission: 'view' }, ordinary.createdAt), null);
    assert.equal(f.db.sqlite.prepare('SELECT general_access FROM page_access_settings WHERE page_id=?').get(ordinary.id)?.general_access,
      'workspace');
    f.db.sqlite.prepare("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND user_id='owner'").run(f.space.id);

    const replacement = await f.json<Page>('author', '/api/pages', 'POST', { title: 'Replacement', creationId: ordinary.id }, f.space.id);
    assert.notEqual(replacement.createdAt, ordinary.createdAt);
    assert.equal(await readWorkspaceContentManagement(db, f.actor, 'trash', trashId), null);
    assert.equal(await readWorkspaceContentManagement(db, f.actor, 'active', ordinary.id), null);
    assert.equal(await mutate(), null);
  } finally {
    await f.close();
  }
});

test('unpublish removes the actual site snapshot and its asset grants in one authorized operation', async () => {
  const f = await fixture();
  try {
    const page = await f.create('Site source');
    const path = `/api/pages/${page.id}`;
    const form = new FormData();
    form.set('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bHasAAAAASUVORK5CYII=', 'base64')],
      { type: 'image/png' }), 'pixel.png');
    const uploaded = await f.json<{ url: string }>('author', '/api/upload', 'POST', form, f.space.id);
    const content = JSON.stringify([{ id: 'attachment', type: 'image', props: { url: uploaded.url }, content: [], children: [] }]);
    await f.json('author', `${path}/content`, 'PUT', { content });
    const published = await f.json<{ publication: { slug: string } }>('author', `/api/hosting/pages/${page.id}/publication`,
      'PUT', { title: 'Site title', content });
    const publicPage = `/api/public/${published.publication.slug}`;
    assert.equal((await f.req('', publicPage)).status, 200);
    assert.equal((await f.req('', uploaded.url)).status, 200);

    const db = f.db.binding();
    const detail = await readWorkspaceContentManagement(db, f.actor, 'active', page.id);
    assert.equal(detail?.published, true);
    const outcome = await f.json<WorkspaceContentManagementDetail>('owner',
      `/api/workspaces/${f.space.id}/content-search/manage/active/${page.id}`, 'PATCH', {
        kind: 'unpublish', generation: page.createdAt,
      });
    assert.equal(outcome?.published, false);
    assert.equal((await f.req('', publicPage)).status, 404);
    assert.equal((await f.req('', uploaded.url)).status, 404);
    assert.equal((await f.req('author', uploaded.url)).status, 200);
    assert.equal((await f.req('owner', path)).status, 403);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM public_asset_grants WHERE page_id=?').get(page.id), undefined);
  } finally {
    await f.close();
  }
});
