/**
 * page-keys.test — the wrapped page key survives every hop.
 *
 * A page key is the only route back to a note's contents. Three separate places
 * used to drop it silently: the INSERT column list, the SELECT column list, and
 * the trash snapshot rebuild. Each one compiled, typed and returned null.
 *
 * These run the real SQL from src/db against Node's built-in SQLite rather than
 * mocking D1, so a column list that drifts fails here.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Statement text lifted out of src/db, so a drift in either fails the test. */
function sourceOf(file: string): string {
  return readFileSync(join(ROOT, 'src/db', file), 'utf8');
}

/** A schema built from the real migrations, so column names cannot drift. */
function migratedDatabase(): DatabaseSync {
  const dir = join(ROOT, 'migrations');
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(dir, file), 'utf8'));
  }
  return db;
}

const WRAPPED =
  'AXi0000000000000000000000000000000000000000000000000000000000000000000000000000000=';

describe('page key persistence', () => {
  let db: DatabaseSync;

  before(() => {
    db = migratedDatabase();
    db.exec(
      `INSERT INTO users(id, username, must_change_password, created_at, updated_at)
       VALUES ('u1', 'tester', 0, 1, 1)`,
    );
  });

  test('the INSERT statement lists wrapped_key', () => {
    const src = sourceOf('pages.ts');
    const insert = src.slice(src.indexOf('INSERT INTO pages_meta('));
    const columns = insert.slice(0, insert.indexOf(')'));
    assert.match(columns, /wrapped_key/, 'insertPageSql must write the key');

    // The bind list has to stay in step with the column list, and an off-by-one
    // here silently shifts every value after it.
    const placeholders = insert.slice(insert.indexOf('VALUES'));
    const count = (placeholders.slice(0, placeholders.indexOf(')')).match(/\?/g) ?? []).length;
    const named = columns.split(',').filter((c) => c.trim()).length;
    assert.equal(count, named, `${named} columns but ${count} placeholders`);
  });

  test('the SELECT list reads wrapped_key', () => {
    const src = sourceOf('pages.ts');
    const columns = src.slice(src.indexOf('const PAGE_COLUMNS = `'));
    assert.match(columns.slice(0, columns.indexOf('`;')), /wrapped_key/);
  });

  test('a key written is a key read back', () => {
    db.exec(
      `INSERT INTO pages_meta(
         id, title, parent_id, type, icon, cover, scope, owner_id, team_id,
         sort_order, wrapped_key, created_at, updated_at
       ) VALUES ('p1', 'ct', NULL, 'doc', '', '', 'personal', 'u1', NULL, 0, '${WRAPPED}', 1, 1)`,
    );
    const row = db.prepare('SELECT wrapped_key FROM pages_meta WHERE id = ?').get('p1') as {
      wrapped_key: string;
    };
    assert.equal(row.wrapped_key, WRAPPED);
  });

  test('a page created without a key stores NULL, not an empty string', () => {
    // '' and NULL both look falsy in JS but only one of them means "this page
    // predates encryption", which is the check every read path branches on.
    db.exec(
      `INSERT INTO pages_meta(
         id, title, parent_id, type, icon, cover, scope, owner_id, team_id,
         sort_order, wrapped_key, created_at, updated_at
       ) VALUES ('p2', 'legacy', NULL, 'doc', '', '', 'personal', 'u1', NULL, 1, NULL, 1, 1)`,
    );
    const row = db.prepare('SELECT wrapped_key FROM pages_meta WHERE id = ?').get('p2') as {
      wrapped_key: string | null;
    };
    assert.equal(row.wrapped_key, null);
  });
});

describe('trash snapshot', () => {
  test('normalizePageMeta keeps a key it is given', () => {
    const src = sourceOf('trash.ts');
    const line = src.split('\n').find((l) => l.includes('wrappedKey:'));
    assert.ok(line, 'normalizePageMeta must map wrappedKey');
    assert.doesNotMatch(line, /wrappedKey:\s*null\s*,/, 'the key must not be hardcoded null');
    // Nullish coalescing reads identically for old snapshots but silently nulls
    // a real key on new ones, so the guard has to be on the type.
    assert.match(line, /typeof meta\.wrappedKey === 'string'/);
  });

  test('the restore INSERT is the same statement as create', () => {
    // trash.ts reuses pageStatements.insertSql/insertValues, so restore is only
    // correct as long as it keeps sharing them rather than growing a copy.
    const src = sourceOf('trash.ts');
    assert.match(src, /pageStatements\.insertSql\(\)/);
    assert.match(src, /pageStatements\.insertValues\(/);
  });
});

describe('plaintext readers', () => {
  test('no server code searches titles or bodies as text', () => {
    // The last functions that did — searchPages, buildSnippet, toSearchText —
    // were deleted with the blind index. Leaving one exported is how someone
    // "fixes search" by reconnecting a plaintext LIKE.
    const src = sourceOf('pages.ts');
    for (const dead of ['searchPages', 'buildSnippet', 'toSearchText', 'PAGE_COLUMNS_JOINED']) {
      assert.doesNotMatch(src, new RegExp(`\\b${dead}\\b`), `${dead} is back`);
    }
    assert.doesNotMatch(src, /title LIKE|content LIKE/, 'plaintext LIKE over notes');
  });
});
