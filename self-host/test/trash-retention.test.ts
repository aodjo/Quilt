import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  getWorkspaceTrashRetention, listRecoverableTrash, MAX_TRASH_RETENTION_DAYS, parseWorkspaceTrashRetention,
  sweepExpiredTrash, trashWindowSql, updateWorkspaceTrashRetention,
} from '../../worker/src/db/trash-retention';
import { SqliteDatabase } from '../src/storage';

const day = 24 * 60 * 60 * 1000;
const migrations = resolve('../worker/migrations');

function createWorkspaces(db: SqliteDatabase) {
  db.sqlite.exec(`
    INSERT INTO users(id,username,name,created_at,updated_at) VALUES
      ('owner','owner','Owner',1,1),('member','member','Member',1,1),('other','other','Other',1,1);
    INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES
      ('first','First','owner',1,1),('second','Second','other',1,1);
    INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES
      ('first','owner','owner',1),('first','member','member',1),('second','other','owner',1);
  `);
}

function archive(db: SqliteDatabase, id: string, deletedAt: number, workspace: string | null, expiresAt: number | null = null) {
  db.sqlite.prepare(`INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at,trash_expires_at)
    VALUES (?,?,?,?,?)`).run(id, id, JSON.stringify({ workspaceId: workspace, ownerId: 'owner', title: id }), deletedAt, expiresAt);
  db.sqlite.prepare("INSERT INTO trash_content(trash_id,type,content,deleted_at) VALUES (?,'doc','[]',?)")
    .run(id, deletedAt);
}

function deadlines(db: SqliteDatabase, id: string) {
  const row = db.sqlite.prepare('SELECT visible_until AS visible, recover_until AS recover FROM trash_meta WHERE trash_id=?')
    .get(id);
  return { visible: Number(row?.visible), recover: Number(row?.recover) };
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-trash-retention-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), migrations);
  createWorkspaces(db);
  return { db, close: () => { db.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('workspace Trash retention defaults, validates integer days, and authorizes settings at write', async () => {
  const f = fixture();
  try {
    const db = f.db.binding();
    assert.deepEqual(await getWorkspaceTrashRetention(db, 'first'), { trashDays: 30, deletedDays: 30 });
    assert.equal(await getWorkspaceTrashRetention(db, 'unknown'), null);
    for (const raw of [null, [], {}, { trashDays: 0, deletedDays: 1 }, { trashDays: 1, deletedDays: 3651 },
      { trashDays: 1.1, deletedDays: 10 }, { trashDays: '1', deletedDays: 10 }, { trashDays: Infinity, deletedDays: 1 }])
      assert.equal(parseWorkspaceTrashRetention(raw), null);
    const policy = { trashDays: 1, deletedDays: MAX_TRASH_RETENTION_DAYS };
    assert.deepEqual(parseWorkspaceTrashRetention(policy), policy);
    assert.equal(await updateWorkspaceTrashRetention(db, 'first', 'member', policy), null);
    assert.equal(await updateWorkspaceTrashRetention(db, 'second', 'owner', policy), null);
    await assert.rejects(updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 0, deletedDays: 1 }), RangeError);
    assert.deepEqual(await updateWorkspaceTrashRetention(db, 'first', 'owner', policy), policy);
    const now = Date.now();
    archive(f.db, 'new-first', now, 'first');
    archive(f.db, 'new-second', now, 'second');
    archive(f.db, 'new-legacy', now, null);
    assert.deepEqual(deadlines(f.db, 'new-first'), { visible: now + day, recover: now + 3651 * day });
    assert.deepEqual(deadlines(f.db, 'new-second'), { visible: now + 30 * day, recover: now + 60 * day });
    assert.deepEqual(deadlines(f.db, 'new-legacy'), { visible: now + 30 * day, recover: now + 60 * day });
  } finally {
    f.close();
  }
});

test('retention reductions require the current workspace name when confirmation is enforced', async () => {
  const f = fixture();
  try {
    const db = f.db.binding();
    const longer = { trashDays: 40, deletedDays: 31 };
    const shorter = { trashDays: 45, deletedDays: 30 };
    assert.deepEqual(await updateWorkspaceTrashRetention(db, 'first', 'owner', longer, { confirmationName: null }), longer);
    assert.equal(await updateWorkspaceTrashRetention(db, 'first', 'member', shorter, { confirmationName: 'First' }), null);
    f.db.sqlite.prepare("UPDATE workspaces SET name='Renamed' WHERE id='first'").run();
    for (const confirmationName of [null, 'First', 'renamed', 'Renamed '])
      assert.equal(await updateWorkspaceTrashRetention(db, 'first', 'owner', shorter, { confirmationName }), null);
    assert.deepEqual(await getWorkspaceTrashRetention(db, 'first'), longer);
    assert.deepEqual(await updateWorkspaceTrashRetention(db, 'first', 'owner', shorter, { confirmationName: 'Renamed' }), shorter);
  } finally {
    f.close();
  }
});

test('policy affects existing visible and hidden cohorts without reopening elapsed windows', async () => {
  const f = fixture();
  try {
    const db = f.db.binding();
    const now = Date.now();
    archive(f.db, 'shorten', now - 3 * day, 'first');
    archive(f.db, 'visible', now - day / 2, 'first');
    archive(f.db, 'already-hidden', now - 34 * day, 'first');
    archive(f.db, 'elapsed-unswept', now - 61 * day, 'first');
    archive(f.db, 'other-workspace', now - 3 * day, 'second');

    const started = Date.now();
    await updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 1, deletedDays: 5 });
    const shortened = deadlines(f.db, 'shorten');
    assert.ok(shortened.visible >= started && shortened.visible <= Date.now());
    assert.equal(shortened.recover, shortened.visible + 5 * day);
    const hidden = deadlines(f.db, 'already-hidden');
    assert.deepEqual(hidden, { visible: now - 4 * day, recover: now + day });
    assert.deepEqual(deadlines(f.db, 'other-workspace'), { visible: now + 27 * day, recover: now + 57 * day });
    assert.deepEqual((await listRecoverableTrash(db, 'first')).map(({ pageId }) => pageId), ['already-hidden', 'shorten']);

    await updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 40, deletedDays: 100 });
    assert.deepEqual(deadlines(f.db, 'shorten'), { visible: shortened.visible, recover: shortened.visible + 100 * day });
    assert.deepEqual(deadlines(f.db, 'already-hidden'), { visible: hidden.visible, recover: hidden.visible + 100 * day });
    assert.deepEqual(deadlines(f.db, 'visible'), { visible: now + 39.5 * day, recover: now + 139.5 * day });
    assert.deepEqual(deadlines(f.db, 'elapsed-unswept'), { visible: now - 31 * day, recover: now - day });

    await updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 40, deletedDays: 1 });
    const retained = f.db.sqlite.prepare(`SELECT trash_id FROM trash_meta t WHERE t.retention_workspace_id='first'
      AND ${trashWindowSql('t.visible_until', 'retained', 't.recover_until')} ORDER BY trash_id`)
      .all().map(({ trash_id }) => trash_id);
    assert.deepEqual(retained, ['shorten', 'visible']);
    await updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 40, deletedDays: 100 });
    assert.equal(deadlines(f.db, 'already-hidden').recover, now - 3 * day);
    assert.equal(await sweepExpiredTrash(db, now), 2);
    assert.equal(f.db.sqlite.prepare("SELECT 1 FROM trash_content WHERE trash_id='already-hidden'").get(), undefined);
    assert.equal(await sweepExpiredTrash(db, now), 0);
  } finally {
    f.close();
  }
});

test('sweep uses each row recovery deadline and caps each run atomically', async () => {
  const f = fixture();
  try {
    const db = f.db.binding();
    await updateWorkspaceTrashRetention(db, 'first', 'owner', { trashDays: 2, deletedDays: 2 });
    const now = Date.now();
    for (let i = 0; i < 52; i++) archive(f.db, `elapsed-${i}`, now - 4 * day, 'first');
    archive(f.db, 'still-held', now - 4 * day + 1, 'first');
    archive(f.db, 'default-window', now - 4 * day, 'second');
    assert.equal(await sweepExpiredTrash(db, now - 1), 0);
    assert.equal(await sweepExpiredTrash(db, now), 50);
    assert.equal(await sweepExpiredTrash(db, now), 2);
    assert.equal(await sweepExpiredTrash(db, now), 0);
    assert.equal(await sweepExpiredTrash(db, now + 1), 1);
    assert.deepEqual(f.db.sqlite.prepare('SELECT trash_id FROM trash_content').all().map(({ trash_id }) => trash_id),
      ['default-window']);
  } finally {
    f.close();
  }
});

test('upgrade preserves the grace deadline from 0030 before applying a custom policy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-trash-retention-upgrade-'));
  const installed = join(directory, 'installed');
  mkdirSync(installed);
  for (const file of readdirSync(migrations))
    if (file.endsWith('.sql') && file < '0031') copyFileSync(join(migrations, file), join(installed, file));
  const path = join(directory, 'quilt.sqlite');
  const old = new SqliteDatabase(path, installed);
  const now = Date.now();
  try {
    createWorkspaces(old);
    archive(old, 'grandfathered', now - 100 * day, 'first', now + 25 * day);
  } finally {
    old.close();
  }
  const upgraded = new SqliteDatabase(path, migrations);
  try {
    assert.deepEqual(deadlines(upgraded, 'grandfathered'), { visible: now + 25 * day, recover: now + 55 * day });
    await updateWorkspaceTrashRetention(upgraded.binding(), 'first', 'owner', { trashDays: 10, deletedDays: 20 });
    assert.deepEqual(deadlines(upgraded, 'grandfathered'), { visible: now + 5 * day, recover: now + 25 * day });
  } finally {
    upgraded.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const retention = 30 * day;

function archived(db: SqliteDatabase, id: string, pageId: string, at: number, workspaceId = 'scope') {
  db.sqlite.prepare('INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES(?,?,?,?)')
    .run(id, pageId, JSON.stringify({ id: pageId, title: id, workspaceId }), at);
  db.sqlite.prepare("INSERT INTO trash_content(trash_id,type,content,deleted_at) VALUES(?,'doc','archived body',?)")
    .run(id, at);
}

test('rolling out Trash retention gives old items a full grace period and keeps their original deletion date', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-trash-migration-'));
  const prior = join(directory, 'migrations');
  const path = join(directory, 'quilt.sqlite');
  mkdirSync(prior);
  const migration = '0030_trash_retention.sql';
  for (const name of readdirSync(migrations).filter((name) => name.endsWith('.sql') && name < migration))
    copyFileSync(join(migrations, name), join(prior, name));
  let db: SqliteDatabase | undefined = new SqliteDatabase(path, prior);
  try {
    const longAgo = Date.now() - retention * 3;
    archived(db, 'before-policy', 'page', longAgo);
    db.close();
    db = undefined;

    const earliestDeadline = Date.now() + retention - 1000;
    db = new SqliteDatabase(path, migrations);
    const row = db.sqlite.prepare('SELECT deleted_at,visible_until FROM trash_meta WHERE trash_id=?').get('before-policy')!;
    assert.equal(row.deleted_at, longAgo);
    assert.ok(Number(row.visible_until) >= earliestDeadline);
    assert.ok(Number(row.visible_until) <= Date.now() + retention);
    assert.equal(await sweepExpiredTrash(db.binding()), 0);
    assert.ok(db.sqlite.prepare('SELECT 1 FROM trash_content WHERE trash_id=?').get('before-policy'));
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Trash sweep respects the second 30-day deadline, preserved grants, and bounded batches', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-trash-sweep-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), migrations);
  try {
    const now = Date.now();
    const body = (id: string) => db.sqlite.prepare('SELECT content FROM trash_content WHERE trash_id=?').get(id)?.content;
    const grants = () => db.sqlite.prepare('SELECT general_access FROM page_access_settings WHERE page_id=?').get('same-id')?.general_access;
    archived(db, 'purge-at-cutoff', 'same-id', now - retention * 2);
    archived(db, 'still-recoverable', 'same-id', now - retention * 2 + 60_000);
    archived(db, 'still-visible', 'visible', now - retention + 60_000);
    archived(db, 'other-scope', 'other-page', now - retention * 2 + 60_000, 'unrelated');
    db.sqlite.prepare("INSERT INTO page_access_settings VALUES('same-id','restricted','view')").run();

    const recoverable = await listRecoverableTrash(db.binding(), 'scope');
    assert.deepEqual(recoverable.map(({ trashId, recoverUntil }) => [trashId, recoverUntil]), [
      ['still-recoverable', now + 60_000],
    ]);
    assert.equal(await sweepExpiredTrash(db.binding(), now - 1), 0);
    assert.equal(await sweepExpiredTrash(db.binding(), now), 1);
    assert.equal(body('purge-at-cutoff'), undefined);
    assert.equal(body('still-recoverable'), 'archived body');
    assert.equal(grants(), 'restricted');

    assert.equal(await sweepExpiredTrash(db.binding(), now + 60_000), 2);
    assert.equal(body('still-recoverable'), undefined);
    assert.equal(body('still-visible'), 'archived body');
    assert.equal(grants(), undefined);

    for (let index = 0; index < 51; index++)
      archived(db, `batch-${index}`, `entry-${index}`, now - retention * 3);
    assert.equal(await sweepExpiredTrash(db.binding(), now), 50);
    assert.equal(await sweepExpiredTrash(db.binding(), now), 1);
    assert.equal(await sweepExpiredTrash(db.binding(), now), 0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
