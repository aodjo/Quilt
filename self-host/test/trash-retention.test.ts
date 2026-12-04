import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { listRecoverableTrash, sweepExpiredTrash } from '../../worker/src/db/trash-retention';
import { SqliteDatabase } from '../src/storage';

const retention = 30 * 24 * 60 * 60 * 1000;
const migrations = resolve('../worker/migrations');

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
    copyFileSync(join(migrations, migration), join(prior, migration));
    db = new SqliteDatabase(path, prior);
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
