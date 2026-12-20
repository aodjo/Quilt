import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { AppEnv, Page, Workspace } from '../../worker/src/types';
import type { DbData, DbMutation } from '../../worker/src/lib/database-types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { FileBucket, SqliteDatabase } from '../src/storage';

const migrations = resolve('../worker/migrations');
const seedUsers = (db: SqliteDatabase) => db.sqlite.exec(`
  INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('owner','owner','Owner','creator-owner@example.test',1,1,1),
    ('member','member','Member','creator-member@example.test',1,1,1);
`);

function creator(db: SqliteDatabase, id: string, generation?: number) {
  return db.sqlite.prepare(generation === undefined
    ? 'SELECT c.user_id FROM page_creators c JOIN pages_meta p ON p.id=c.page_id AND p.created_at=c.page_created_at WHERE p.id=?'
    : 'SELECT user_id FROM page_creators WHERE page_id=? AND page_created_at=?')
    .get(id, ...(generation === undefined ? [] : [generation]))?.user_id;
}

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-page-creators-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), migrations);
  seedUsers(db);
  const host = createHost(db, new FileBucket(join(directory, 'uploads')), {
    SESSION_SECRET: 'creator-provenance-test-secret-at-least-32-characters',
  }, '/nonexistent');
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies = new Map<string, string>();
  for (const id of ['owner', 'member']) cookies.set(id,
    (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers.get('set-cookie')!.split(';')[0]!);
  const request = (actor: string, path: string, method = 'GET', body?: unknown, workspaceId?: string) =>
    host.fetch(new Request(`http://localhost${path}`, { method, headers: {
      cookie: cookies.get(actor) ?? '',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(workspaceId && { 'X-Workspace-Id': workspaceId }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const submit = async <T>(actor: string, path: string, method: string, body?: unknown, workspaceId?: string) => {
    const response = await request(actor, path, method, body, workspaceId);
    assert.ok(response.ok, await response.clone().text());
    return await response.json() as T;
  };
  const space = (await submit<{ workspace: Workspace }>('owner', '/api/workspaces', 'POST', { name: 'Provenance' })).workspace;
  const trash = async (page: Page) => {
    await submit('owner', `/api/pages/${page.id}`, 'DELETE');
    return String(db.sqlite.prepare("SELECT trash_id FROM trash_meta WHERE page_id=? AND page_meta_json ->> '$.createdAt'=?")
      .get(page.id, page.createdAt)?.trash_id);
  };
  return { db, request, submit, space, trash, async close() {
    await host.rooms.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  } };
}

test('creator follows the generation through Trash and ownership changes, with independent reused IDs', async () => {
  const f = await fixture();
  try {
    const creationId = crypto.randomUUID();
    const original = await f.submit<Page>('owner', '/api/pages', 'POST', { title: 'Original', creationId }, f.space.id);
    assert.equal(creator(f.db, original.id), 'owner');
    const originalTrash = await f.trash(original);
    assert.equal(creator(f.db, original.id, original.createdAt), 'owner');
    await f.submit('owner', `/api/trash/${originalTrash}/restore`, 'POST');
    assert.equal(creator(f.db, original.id), 'owner');
    const oldGeneration = await f.trash(original);

    const replacement = await f.submit<Page>('member', '/api/pages', 'POST', { title: 'New generation', creationId });
    assert.ok(replacement.createdAt > original.createdAt);
    assert.equal(creator(f.db, replacement.id), 'member');
    assert.equal(creator(f.db, original.id, original.createdAt), 'owner');
    await f.submit('owner', `/api/trash/${oldGeneration}`, 'DELETE');
    assert.equal(creator(f.db, original.id, original.createdAt), undefined);
    assert.equal(creator(f.db, replacement.id), 'member');

    const document = await f.submit<Page>('owner', '/api/pages', 'POST', { title: 'Host' }, f.space.id);
    const anchorId = 'creator_anchor';
    await f.submit('owner', `/api/pages/${document.id}/content`, 'PUT', { content: JSON.stringify([
      { id: anchorId, type: 'paragraph', props: {}, content: [], children: [] },
    ]) });
    await f.submit('owner', `/api/pages/${document.id}/sharing/people`, 'POST', {
      email: 'creator-member@example.test', permission: 'edit',
    });
    const databaseId = crypto.randomUUID();
    const insert = { id: databaseId, anchorId, mode: 'page' };
    await f.submit('member', `/api/pages/${document.id}/database-block`, 'POST', insert);
    await f.submit('member', `/api/pages/${document.id}/database-block`, 'POST', insert);
    const inherited = await f.submit<Page>('owner', `/api/pages/${databaseId}`, 'GET');
    assert.equal(inherited.ownerId, 'owner');
    assert.equal(creator(f.db, databaseId), 'member');
    const inheritedTrash = await f.trash(inherited);
    assert.equal(creator(f.db, databaseId, inherited.createdAt), 'member');
    await f.submit('owner', `/api/trash/${inheritedTrash}/restore`, 'POST');
    assert.equal(creator(f.db, databaseId), 'member');

    f.db.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,'member','member',1)")
      .run(f.space.id);
    const privateDoc = await f.submit<Page>('member', '/api/pages', 'POST', { title: 'Member page' }, f.space.id);
    await f.submit('member', `/api/pages/${privateDoc.id}/sharing/people`, 'POST', {
      email: 'creator-owner@example.test', permission: 'full',
    });
    await f.submit('member', `/api/pages/${privateDoc.id}`, 'DELETE');
    const privateTrash = String(f.db.sqlite.prepare('SELECT trash_id FROM trash_meta WHERE page_id=?').get(privateDoc.id)?.trash_id);
    await f.submit('owner', `/api/workspaces/${f.space.id}/content-search/${privateTrash}/restore`, 'POST', { destination: 'private' });
    const recovered = await f.submit<Page>('owner', `/api/pages/${privateDoc.id}`, 'GET');
    assert.equal(recovered.ownerId, 'owner');
    assert.equal(creator(f.db, privateDoc.id), 'member');
  } finally {
    await f.close();
  }
});

test('real database row creators survive deferred page creation and whole database Trash, while copies use the copying actor', async () => {
  const f = await fixture();
  try {
    const database = await f.submit<Page>('owner', '/api/pages', 'POST', { type: 'database', title: 'Rows' }, f.space.id);
    const path = `/api/database/${database.id}`;
    const mutate = (actor: string, action: DbMutation) => f.submit<DbData>(actor, `${path}/mutate`, 'POST', action);
    const open = async (root: string, row: string) => (await f.submit<{ pageId: string }>('owner', `${root}/row/${row}/page`, 'GET')).pageId;
    const pending = (id: string) => f.db.sqlite.prepare(`SELECT user_id FROM database_row_creators
      WHERE database_id=? AND database_created_at=? AND row_id=?`).get(database.id, database.createdAt, id)?.user_id;
    await f.submit('owner', `/api/pages/${database.id}/sharing/people`, 'POST', {
      email: 'creator-member@example.test', permission: 'edit',
    });
    const stamp = new Date().toISOString();
    for (const id of ['materialized', 'lazy', 'trash-direct']) await mutate('member', {
      type: 'row.add', row: { id, cells: { title: id }, createdAt: stamp, updatedAt: stamp },
    });
    await mutate('owner', { type: 'row.update', id: 'materialized', cells: { title: 'Changed by owner' } });
    const pageId = await open(path, 'materialized');
    assert.equal(creator(f.db, pageId), 'member');
    assert.equal(pending('materialized'), undefined);
    await mutate('owner', { type: 'row.delete', id: 'trash-direct' });
    const archived = f.db.sqlite.prepare(`SELECT page_id, page_meta_json ->> '$.createdAt' AS generation
      FROM trash_meta WHERE page_meta_json ->> '$._databaseRow.id'='trash-direct'`).get()!;
    assert.equal(creator(f.db, String(archived.page_id), Number(archived.generation)), 'member');
    assert.equal(pending('trash-direct'), undefined);

    const clone = await f.submit<Page>('owner', `${path}/duplicate`, 'POST', { withContent: true, requestId: crypto.randomUUID() });
    assert.equal(creator(f.db, clone.id), 'owner');
    assert.equal(creator(f.db, await open(`/api/database/${clone.id}`, 'materialized')), 'owner');
    assert.equal(creator(f.db, await open(`/api/database/${clone.id}`, 'lazy')), 'owner');
    const databaseTrash = await f.trash(database);
    assert.equal(pending('lazy'), 'member');
    assert.equal(creator(f.db, database.id, database.createdAt), 'owner');
    await f.submit('owner', `/api/trash/${databaseTrash}/restore`, 'POST');
    assert.equal(creator(f.db, await open(path, 'lazy')), 'member');

    // Older imports could supply row audit properties without recording the creator.
    f.db.sqlite.prepare("UPDATE page_content SET content=json_insert(content,'$.rows[#]',json(?)) WHERE page_id=?")
      .run(JSON.stringify({ id: 'legacy', cells: { title: 'Legacy' }, createdAt: stamp, updatedAt: stamp, createdBy: 'member' }), database.id);
    assert.equal(creator(f.db, await open(path, 'legacy')), undefined);
  } finally {
    await f.close();
  }
});

test('migration only backfills an exact, unambiguous active creation event', () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-page-creators-upgrade-'));
  const prior = join(directory, 'prior');
  mkdirSync(prior);
  for (const file of readdirSync(migrations))
    if (file.endsWith('.sql') && file < '0032') copyFileSync(join(migrations, file), join(prior, file));
  const path = join(directory, 'quilt.sqlite');
  let db: SqliteDatabase | undefined;
  try {
    db = new SqliteDatabase(path, prior);
    seedUsers(db);
    db.sqlite.exec(`INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES ('scope','Scope','owner',1,1);
      INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at) VALUES
      ('verified','Verified','doc','personal','owner','scope',5,9),('wrong-date','Legacy','doc','personal','owner','scope',6,9),
      ('ambiguous','Ambiguous','doc','personal','owner','scope',7,9),('edited-only','Edited','doc','personal','owner','scope',8,9);
      INSERT INTO workspace_activity(id,workspace_id,page_id,kind,actor_id,author_name,created_at,edit_bucket) VALUES
      ('a','scope','verified','pageCreated','member','Member',5,NULL),
      ('b','scope','wrong-date','pageCreated','member','Member',5,NULL),
      ('c','scope','ambiguous','pageCreated','member','Member',7,NULL),
      ('d','scope','ambiguous','pageCreated','owner','Owner',7,NULL),
      ('e','scope','edited-only','pageEdited','owner','Owner',9,1);
      INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES
      ('old-archive','old-archive','{"ownerId":"owner","workspaceId":"scope","createdAt":1}',3);
    `);
    db.close();
    db = undefined;
    db = new SqliteDatabase(path, migrations);
    assert.equal(creator(db, 'verified'), 'member');
    for (const id of ['wrong-date', 'ambiguous', 'edited-only']) assert.equal(creator(db, id), undefined);
    assert.equal(creator(db, 'old-archive', 1), undefined);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS total FROM page_creators').get()?.total, 1);
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
