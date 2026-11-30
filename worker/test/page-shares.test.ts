/**
 * page-shares.test — team members get their own copy of a page key.
 *
 * A team page has one key. Every member needs it wrapped for them, and only a
 * member who already holds it can do the wrapping. These check the SQL that
 * decides who is missing a key and what leaving takes away.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

/** The statement listPagesMissingShare runs, kept in step by the test below. */
const MISSING_SQL = `
  SELECT p.id
  FROM pages_meta p
  LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = ?
  WHERE p.scope = 'team'
    AND p.team_id = ?
    AND p.wrapped_key IS NOT NULL
    AND p.owner_id IS NOT ?
    AND s.page_id IS NULL
`;

const REVOKE_SQL = `
  DELETE FROM page_shares
  WHERE user_id = ?
    AND page_id IN (SELECT id FROM pages_meta WHERE scope = 'team' AND team_id = ?)
`;

let db: DatabaseSync;

/** Two members, one team, and pages in the shapes that matter. */
beforeEach(() => {
  db = migratedDatabase();
  db.exec(`
    INSERT INTO users(id, username, must_change_password, created_at, updated_at) VALUES
      ('owner', 'owner', 0, 1, 1),
      ('member', 'member', 0, 1, 1),
      ('outsider', 'outsider', 0, 1, 1);
    INSERT INTO teams(id, name, owner_id, created_at, updated_at) VALUES ('t1', 'Team', 'owner', 1, 1);
    INSERT INTO team_members(team_id, user_id, joined_at) VALUES ('t1', 'owner', 1), ('t1', 'member', 1);
    INSERT INTO pages_meta(id, title, parent_id, type, icon, cover, scope, owner_id, team_id, sort_order, wrapped_key, created_at, updated_at) VALUES
      ('shared',   'ct', NULL, 'doc', '', '', 'team',     'owner', 't1',  0, 'KEY1', 1, 1),
      ('second',   'ct', NULL, 'doc', '', '', 'team',     'owner', 't1',  1, 'KEY2', 1, 1),
      ('legacy',   'pt', NULL, 'doc', '', '', 'team',     'owner', 't1',  2, NULL,   1, 1),
      ('personal', 'ct', NULL, 'doc', '', '', 'personal', 'owner', NULL,  3, 'KEY3', 1, 1),
      ('mine',     'ct', NULL, 'doc', '', '', 'team',     'member','t1',  4, 'KEY4', 1, 1);
  `);
});

function missingFor(userId: string, teamId = 't1'): string[] {
  return (db.prepare(MISSING_SQL).all(userId, teamId, userId) as Array<{ id: string }>).map(
    (r) => r.id,
  );
}

describe('who is missing a key', () => {
  test('a member with no shares is missing every encrypted team page', () => {
    assert.deepEqual(missingFor('member').sort(), ['second', 'shared']);
  });

  test('a page the member owns is not requested from anyone else', () => {
    // They wrapped it themselves; pages_meta.wrapped_key is already theirs.
    assert.ok(!missingFor('member').includes('mine'));
  });

  test('a page that predates encryption is not requested', () => {
    // wrapped_key IS NULL means plaintext. Asking for a key would produce one
    // that opens nothing.
    assert.ok(!missingFor('member').includes('legacy'));
  });

  test('a personal page of another user is never requested', () => {
    assert.ok(!missingFor('member').includes('personal'));
  });

  test('granting a key removes it from the list', () => {
    db.exec(
      `INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
       VALUES ('shared', 'member', 'WRAPPED', 'owner', 1)`,
    );
    assert.deepEqual(missingFor('member'), ['second']);
  });

  test('the owner is never missing their own pages', () => {
    assert.deepEqual(missingFor('owner'), ['mine']);
  });
});

describe('leaving a team', () => {
  beforeEach(() => {
    db.exec(`
      INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at) VALUES
        ('shared',   'member', 'W1', 'owner', 1),
        ('second',   'member', 'W2', 'owner', 1),
        ('personal', 'member', 'W3', 'owner', 1);
    `);
  });

  test('revokes the team keys and nothing else', () => {
    const removed = db.prepare(REVOKE_SQL).run('member', 't1');
    assert.equal(removed.changes, 2);

    const left = (
      db.prepare('SELECT page_id FROM page_shares WHERE user_id = ?').all('member') as Array<{
        page_id: string;
      }>
    ).map((r) => r.page_id);
    // A page shared with them directly is not a team page and survives.
    assert.deepEqual(left, ['personal']);
  });

  test('does not touch another member', () => {
    db.exec(
      `INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
       VALUES ('shared', 'outsider', 'W4', 'owner', 1)`,
    );
    db.prepare(REVOKE_SQL).run('member', 't1');
    const row = db
      .prepare('SELECT wrapped_key FROM page_shares WHERE page_id = ? AND user_id = ?')
      .get('shared', 'outsider');
    assert.ok(row, "another member's key was revoked");
  });

  test('does not rotate the page key', () => {
    // Revocation is forward-only. Rotating would re-encrypt every note in the
    // team and invalidate every other member at the same time.
    db.prepare(REVOKE_SQL).run('member', 't1');
    const row = db.prepare('SELECT wrapped_key FROM pages_meta WHERE id = ?').get('shared') as {
      wrapped_key: string;
    };
    assert.equal(row.wrapped_key, 'KEY1');
  });
});

describe('share rows', () => {
  test('re-sharing overwrites rather than failing', () => {
    const upsert = `
      INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(page_id, user_id) DO UPDATE SET
        wrapped_key = excluded.wrapped_key,
        shared_by   = excluded.shared_by
    `;
    db.prepare(upsert).run('shared', 'member', 'FIRST', 'owner', 1);
    db.prepare(upsert).run('shared', 'member', 'SECOND', 'member', 2);

    const row = db
      .prepare('SELECT wrapped_key, shared_by FROM page_shares WHERE page_id = ? AND user_id = ?')
      .get('shared', 'member') as { wrapped_key: string; shared_by: string };
    assert.equal(row.wrapped_key, 'SECOND');
    assert.equal(row.shared_by, 'member');
  });

  test('deleting a page takes its shares with it', () => {
    db.exec(
      `INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
       VALUES ('shared', 'member', 'W1', 'owner', 1)`,
    );
    db.exec("DELETE FROM pages_meta WHERE id = 'shared'");
    const rows = db.prepare("SELECT 1 FROM page_shares WHERE page_id = 'shared'").all();
    assert.equal(rows.length, 0, 'orphaned share rows');
  });

  test('deleting a user takes their shares with them', () => {
    db.exec(
      `INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
       VALUES ('shared', 'member', 'W1', 'owner', 1)`,
    );
    db.exec("DELETE FROM users WHERE id = 'member'");
    const rows = db.prepare("SELECT 1 FROM page_shares WHERE user_id = 'member'").all();
    assert.equal(rows.length, 0, 'orphaned share rows');
  });
});

describe('the module and the test agree', () => {
  test('listPagesMissingShare runs the statement asserted above', () => {
    const src = readFileSync(join(ROOT, 'src/db/page-shares.ts'), 'utf8');
    const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
    assert.ok(
      normalize(src).includes(normalize(MISSING_SQL)),
      'page-shares.ts changed its query; update MISSING_SQL',
    );
  });

  test('revokeTeamShares runs the statement asserted above', () => {
    const src = readFileSync(join(ROOT, 'src/db/page-shares.ts'), 'utf8');
    const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
    assert.ok(
      normalize(src).includes(normalize(REVOKE_SQL)),
      'page-shares.ts changed its query; update REVOKE_SQL',
    );
  });
});
