/**
 * SQLite-backed storage layer for Quilt server.
 *
 * Consolidates app data that was previously spread across JSON files
 * into a single SQLite database file.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DOCS_DIR = path.join(DATA_DIR, 'docs');
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const DB_FILE = path.join(DATA_DIR, 'quilt.db');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

const NAMESPACE_TABLES = {
  users: { table: 'users_data', keyColumn: 'user_id' },
  teams: { table: 'teams_data', keyColumn: 'team_id' },
  invites: { table: 'invites_data', keyColumn: 'invite_id' },
  'ai-config': { table: 'ai_config_data', keyColumn: 'provider' },
  pages: { table: 'pages_meta_data', keyColumn: 'page_id' },
  favorites: { table: 'favorites_data', keyColumn: 'user_id' },
  comments: { table: 'comments_data', keyColumn: 'page_id' },
  'trash-meta': { table: 'trash_meta_data', keyColumn: 'trash_id' },
};

db.exec(`
CREATE TABLE IF NOT EXISTS users_data (
  user_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS teams_data (
  team_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invites_data (
  invite_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_config_data (
  provider TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pages_meta_data (
  page_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS favorites_data (
  user_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comments_data (
  page_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trash_meta_data (
  trash_id TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_content (
  page_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trash_content (
  trash_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS page_history (
  page_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(page_id, filename)
);

CREATE TABLE IF NOT EXISTS migrations (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
`);

const MIGRATION_NAME = 'json_files_to_sqlite_v1';
const HISTORY_MIGRATION_NAME = 'history_files_to_sqlite_v1';
const KV_STORE_MIGRATION_NAME = 'kv_store_to_namespace_tables_v1';

const namespaceStatements = Object.fromEntries(
  Object.entries(NAMESPACE_TABLES).map(([namespace, cfg]) => ([
    namespace,
    {
      selectAll: db.prepare(`SELECT ${cfg.keyColumn} AS id, value FROM ${cfg.table}`),
      clear: db.prepare(`DELETE FROM ${cfg.table}`),
      insert: db.prepare(`INSERT INTO ${cfg.table}(${cfg.keyColumn}, value) VALUES (?, ?)`),
    },
  ]))
);

/**
 * Reads JSON from a file with fallback.
 *
 * @param {string} file
 * @param {any} fallback
 * @return {any}
 */
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

/**
 * Returns true if a table exists.
 *
 * @param {string} tableName
 * @return {boolean}
 */
function hasTable(tableName) {
  const row = db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName);
  return !!row;
}

/**
 * Normalizes namespace payload to an object map.
 *
 * @param {any} value
 * @return {Object<string, any>}
 */
function normalizeNamespaceValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

/**
 * Replaces one namespace table with object-map entries.
 *
 * @param {string} namespace
 * @param {any} value
 * @return {void}
 */
function replaceNamespaceRows(namespace, value) {
  const stmts = namespaceStatements[namespace];
  if (!stmts) {
    throw new Error(`Unsupported namespace: ${namespace}`);
  }

  const normalized = normalizeNamespaceValue(value);
  stmts.clear.run();
  for (const [id, rowValue] of Object.entries(normalized)) {
    const payload = JSON.stringify(rowValue === undefined ? null : rowValue);
    stmts.insert.run(String(id), payload);
  }
}

/**
 * Writes one namespace payload (object-map) into its dedicated table.
 *
 * @param {string} namespace
 * @param {any} value
 * @return {void}
 */
function writeNamespace(namespace, value) {
  const tx = db.transaction((ns, v) => {
    replaceNamespaceRows(ns, v);
  });
  tx(namespace, value);
}

/**
 * Reads one namespace payload from its dedicated table.
 *
 * @param {string} namespace
 * @param {Object} [fallback={}]
 * @return {Object}
 */
function readNamespace(namespace, fallback = {}) {
  const stmts = namespaceStatements[namespace];
  if (!stmts) return fallback;

  const rows = stmts.selectAll.all();
  if (rows.length === 0) return fallback;

  const result = {};
  for (const row of rows) {
    try {
      result[row.id] = JSON.parse(row.value);
    } catch {
      result[row.id] = {};
    }
  }
  return result;
}

/**
 * Migrates legacy kv_store rows into dedicated namespace tables.
 *
 * @return {void}
 */
function migrateFromKvStore() {
  const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(KV_STORE_MIGRATION_NAME);
  if (applied) return;

  if (!hasTable('kv_store')) {
    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(KV_STORE_MIGRATION_NAME, Date.now());
    return;
  }

  const rows = db.prepare('SELECT namespace, value FROM kv_store').all();
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (!NAMESPACE_TABLES[row.namespace]) continue;
      let parsed = {};
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = {};
      }
      replaceNamespaceRows(row.namespace, parsed);
    }

    db.exec('DROP TABLE IF EXISTS kv_store');
    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(KV_STORE_MIGRATION_NAME, Date.now());
  });
  tx();
}

/**
 * Upserts page content row.
 *
 * @param {string} pageId
 * @param {string} type
 * @param {string} content
 * @return {void}
 */
function setPageContent(pageId, type, content) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO page_content(page_id, type, content, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id) DO UPDATE SET
      type = excluded.type,
      content = excluded.content,
      updated_at = excluded.updated_at
  `).run(pageId, type, content ?? '', now);
}

/**
 * Gets one page content row.
 *
 * @param {string} pageId
 * @return {{ pageId: string, type: string, content: string, updatedAt: number }|null}
 */
function getPageContent(pageId) {
  const row = db.prepare(`
    SELECT page_id AS pageId, type, content, updated_at AS updatedAt
    FROM page_content
    WHERE page_id = ?
  `).get(pageId);
  return row || null;
}

/**
 * Deletes one page content row.
 *
 * @param {string} pageId
 * @return {void}
 */
function removePageContent(pageId) {
  db.prepare('DELETE FROM page_content WHERE page_id = ?').run(pageId);
}

/**
 * Upserts trash content row.
 *
 * @param {string} trashId
 * @param {string} type
 * @param {string} content
 * @param {number} [deletedAt=Date.now()]
 * @return {void}
 */
function setTrashContent(trashId, type, content, deletedAt = Date.now()) {
  db.prepare(`
    INSERT INTO trash_content(trash_id, type, content, deleted_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(trash_id) DO UPDATE SET
      type = excluded.type,
      content = excluded.content,
      deleted_at = excluded.deleted_at
  `).run(trashId, type, content ?? '', deletedAt);
}

/**
 * Gets one trash content row.
 *
 * @param {string} trashId
 * @return {{ trashId: string, type: string, content: string, deletedAt: number }|null}
 */
function getTrashContent(trashId) {
  const row = db.prepare(`
    SELECT trash_id AS trashId, type, content, deleted_at AS deletedAt
    FROM trash_content
    WHERE trash_id = ?
  `).get(trashId);
  return row || null;
}

/**
 * Deletes one trash content row.
 *
 * @param {string} trashId
 * @return {void}
 */
function removeTrashContent(trashId) {
  db.prepare('DELETE FROM trash_content WHERE trash_id = ?').run(trashId);
}

/**
 * Inserts one history version row.
 *
 * @param {string} pageId
 * @param {string} filename
 * @param {string} content
 * @param {number} [createdAt=Date.now()]
 * @return {void}
 */
function addHistoryVersion(pageId, filename, content, createdAt = Date.now()) {
  db.prepare(`
    INSERT INTO page_history(page_id, filename, content, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id, filename) DO UPDATE SET
      content = excluded.content,
      created_at = excluded.created_at
  `).run(pageId, filename, content ?? '', createdAt);
}

/**
 * Lists history versions for a page.
 *
 * @param {string} pageId
 * @return {{ filename: string, createdAt: number }[]}
 */
function listHistoryVersions(pageId) {
  return db.prepare(`
    SELECT filename, created_at AS createdAt
    FROM page_history
    WHERE page_id = ?
    ORDER BY filename DESC
  `).all(pageId);
}

/**
 * Gets one history version row.
 *
 * @param {string} pageId
 * @param {string} filename
 * @return {{ filename: string, content: string, createdAt: number }|null}
 */
function getHistoryVersion(pageId, filename) {
  const row = db.prepare(`
    SELECT filename, content, created_at AS createdAt
    FROM page_history
    WHERE page_id = ? AND filename = ?
  `).get(pageId, filename);
  return row || null;
}

/**
 * Prunes old history versions for a page.
 *
 * @param {string} pageId
 * @param {number} [keepCount=20]
 * @return {void}
 */
function pruneHistoryVersions(pageId, keepCount = 20) {
  const rows = listHistoryVersions(pageId);
  const toDelete = rows.slice(keepCount);
  if (toDelete.length === 0) return;

  const del = db.prepare('DELETE FROM page_history WHERE page_id = ? AND filename = ?');
  const tx = db.transaction((id, list) => {
    for (const row of list) {
      del.run(id, row.filename);
    }
  });
  tx(pageId, toDelete);
}

/**
 * Reads one legacy page content file for migration.
 *
 * @param {string} pageId
 * @return {{ type: string, content: string }|null}
 */
function readDocFileForMigration(pageId) {
  const dbFile = path.join(DOCS_DIR, `${pageId}.db.json`);
  const jsonFile = path.join(DOCS_DIR, `${pageId}.json`);
  const mdFile = path.join(DOCS_DIR, `${pageId}.md`);

  if (fs.existsSync(dbFile)) {
    try {
      return { type: 'database', content: fs.readFileSync(dbFile, 'utf-8') };
    } catch {
      return { type: 'database', content: '' };
    }
  }

  if (fs.existsSync(jsonFile)) {
    try {
      return { type: 'doc', content: fs.readFileSync(jsonFile, 'utf-8') };
    } catch {
      return { type: 'doc', content: '' };
    }
  }

  if (fs.existsSync(mdFile)) {
    try {
      const markdown = fs.readFileSync(mdFile, 'utf-8');
      if (!markdown) return { type: 'doc', content: '' };
      return { type: 'doc', content: JSON.stringify({ format: 'markdown', content: markdown }) };
    } catch {
      return { type: 'doc', content: '' };
    }
  }

  return null;
}

/**
 * Reads one legacy trash content file for migration.
 *
 * @param {string} trashId
 * @return {{ type: string, content: string }|null}
 */
function readTrashFileForMigration(trashId) {
  const dbFile = path.join(TRASH_DIR, `${trashId}.db.json`);
  const jsonFile = path.join(TRASH_DIR, `${trashId}.json`);
  const mdFile = path.join(TRASH_DIR, `${trashId}.md`);

  if (fs.existsSync(dbFile)) {
    try {
      return { type: 'database', content: fs.readFileSync(dbFile, 'utf-8') };
    } catch {
      return { type: 'database', content: '' };
    }
  }

  if (fs.existsSync(jsonFile)) {
    try {
      return { type: 'doc', content: fs.readFileSync(jsonFile, 'utf-8') };
    } catch {
      return { type: 'doc', content: '' };
    }
  }

  if (fs.existsSync(mdFile)) {
    try {
      const markdown = fs.readFileSync(mdFile, 'utf-8');
      if (!markdown) return { type: 'doc', content: '' };
      return { type: 'doc', content: JSON.stringify({ format: 'markdown', content: markdown }) };
    } catch {
      return { type: 'doc', content: '' };
    }
  }

  return null;
}

/**
 * Removes legacy JSON/files after migration.
 *
 * @return {void}
 */
function removeMigratedFiles() {
  const removeIfExists = (p) => {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) fs.unlinkSync(p);
    } catch {}
  };

  const jsonFiles = [
    'users.json',
    'teams.json',
    'invites.json',
    'ai-config.json',
    'pages.json',
    'favorites.json',
    'comments.json',
    'trash-meta.json',
  ].map(name => path.join(DATA_DIR, name));

  for (const file of jsonFiles) {
    removeIfExists(file);
  }

  const cleanDir = (dir, allowedExts) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      if (allowedExts.some(ext => entry.name.endsWith(ext))) {
        removeIfExists(full);
      }
    }
  };

  cleanDir(DOCS_DIR, ['.json', '.md', '.db.json']);
  cleanDir(TRASH_DIR, ['.json', '.md', '.db.json']);
}

/**
 * Migrates legacy JSON/file-based storage into SQLite once.
 *
 * @return {void}
 */
function migrateFromLegacyJson() {
  const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(MIGRATION_NAME);
  if (applied) return;

  const legacyData = {
    users: readJson(path.join(DATA_DIR, 'users.json'), {}),
    teams: readJson(path.join(DATA_DIR, 'teams.json'), {}),
    invites: readJson(path.join(DATA_DIR, 'invites.json'), {}),
    'ai-config': readJson(path.join(DATA_DIR, 'ai-config.json'), {}),
    pages: readJson(path.join(DATA_DIR, 'pages.json'), {}),
    favorites: readJson(path.join(DATA_DIR, 'favorites.json'), {}),
    comments: readJson(path.join(DATA_DIR, 'comments.json'), {}),
    'trash-meta': readJson(path.join(DATA_DIR, 'trash-meta.json'), {}),
  };

  const tx = db.transaction(() => {
    for (const [namespace, value] of Object.entries(legacyData)) {
      writeNamespace(namespace, value);
    }

    for (const pageId of Object.keys(legacyData.pages || {})) {
      const content = readDocFileForMigration(pageId);
      if (content) {
        setPageContent(pageId, content.type, content.content);
      }
    }

    for (const trashId of Object.keys(legacyData['trash-meta'] || {})) {
      const content = readTrashFileForMigration(trashId);
      if (content) {
        const deletedAt = legacyData['trash-meta']?.[trashId]?.deletedAt || Date.now();
        setTrashContent(trashId, content.type, content.content, deletedAt);
      }
    }

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(MIGRATION_NAME, Date.now());
  });

  tx();
  removeMigratedFiles();
}

/**
 * Converts history filename to unix timestamp.
 *
 * @param {string} filename
 * @return {number}
 */
function historyFilenameToTimestamp(filename) {
  const value = filename.replace(/\.md$/i, '');
  const iso = value.replace(
    /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
    '$1:$2:$3.$4Z'
  );
  const ts = Date.parse(iso);
  if (Number.isFinite(ts)) return ts;
  return Date.now();
}

/**
 * Migrates legacy history files into SQLite once.
 *
 * @return {void}
 */
function migrateHistoryFromFiles() {
  const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(HISTORY_MIGRATION_NAME);
  if (applied) return;

  const tx = db.transaction(() => {
    if (fs.existsSync(HISTORY_DIR)) {
      const pageEntries = fs.readdirSync(HISTORY_DIR, { withFileTypes: true });
      for (const pageEntry of pageEntries) {
        if (!pageEntry.isDirectory()) continue;
        const pageId = pageEntry.name;
        const pageDir = path.join(HISTORY_DIR, pageId);
        const files = fs.readdirSync(pageDir, { withFileTypes: true });

        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith('.md')) continue;
          const filePath = path.join(pageDir, file.name);
          const content = fs.readFileSync(filePath, 'utf-8');
          addHistoryVersion(pageId, file.name, content, historyFilenameToTimestamp(file.name));
        }
      }
    }

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(HISTORY_MIGRATION_NAME, Date.now());
  });

  tx();

  if (fs.existsSync(HISTORY_DIR)) {
    fs.rmSync(HISTORY_DIR, { recursive: true, force: true });
  }
}

migrateFromKvStore();
migrateFromLegacyJson();
migrateHistoryFromFiles();

module.exports = {
  db,
  DB_FILE,
  readNamespace,
  writeNamespace,
  getPageContent,
  setPageContent,
  removePageContent,
  getTrashContent,
  setTrashContent,
  removeTrashContent,
  addHistoryVersion,
  listHistoryVersions,
  getHistoryVersion,
  pruneHistoryVersions,
};
