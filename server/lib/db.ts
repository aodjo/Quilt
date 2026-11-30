/**
 * SQLite-backed storage layer for Quilt server.
 *
 * Consolidates app data that was previously spread across JSON files
 * into a single SQLite database file.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

/**
 * Root directory holding quilt.db and the legacy import folders.
 *
 * QUILT_DATA_DIR overrides the location so a test run (or a deployment with a
 * mounted volume) can point the server at a throwaway database. Unset - the
 * normal case - it resolves to the historical <server>/data path, so existing
 * installs are unaffected.
 */
const DATA_DIR = process.env.QUILT_DATA_DIR
  ? path.resolve(process.env.QUILT_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const DOCS_DIR = path.join(DATA_DIR, 'docs');
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const DB_FILE = path.join(DATA_DIR, 'quilt.db');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * True when quilt.db already existed before this process opened it.
 *
 * A brand-new file means the canonical schema block below is the only thing
 * that ever created these tables, which lets the legacy rebuild migrations
 * short-circuit instead of replacing that schema with an older copy.
 */
const DB_EXISTED_BEFORE_OPEN = fs.existsSync(DB_FILE);

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

const MIGRATION_NAME = 'json_files_to_sqlite_v1';
const HISTORY_MIGRATION_NAME = 'history_files_to_sqlite_v1';
const RELATIONAL_MIGRATION_NAME = 'namespace_tables_to_relational_v1';
const RELATIONAL_FK_MIGRATION_NAME = 'relational_fk_constraints_v1';
const USERNAME_UNIQUE_MIGRATION_NAME = 'users_username_unique_index_v1';

/** Trash snapshot columns that hold the records an FK cascade would destroy. */
const TRASH_SNAPSHOT_COLUMNS = [
  'comments_json',
  'reactions_json',
  'favorites_json',
  'history_json',
];

/** Tables whose foreign keys the relational FK migration is responsible for. */
const RELATIONAL_FK_TABLES = [
  'teams',
  'team_members',
  'invites',
  'pages_meta',
  'favorites',
  'comments',
  'comment_reactions',
  'trash_content',
  'page_content',
  'page_history',
];

/** Maximum number of bound parameters per generated DELETE statement. */
const DELETE_CHUNK_SIZE = 500;

const LEGACY_NAMESPACE_TABLES = {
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
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  name TEXT DEFAULT '',
  profile_image TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_teams_owner_id ON teams(owner_id);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(team_id, user_id),
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team_members(user_id);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  team_id TEXT,
  username TEXT NOT NULL,
  invited_by TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(invited_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_invites_team_id ON invites(team_id);
CREATE INDEX IF NOT EXISTS idx_invites_username ON invites(username);

CREATE TABLE IF NOT EXISTS ai_provider_keys (
  provider TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_config (
  config_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pages_meta (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL,
  icon TEXT DEFAULT '',
  cover TEXT DEFAULT '',
  scope TEXT,
  owner_id TEXT,
  team_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(parent_id) REFERENCES pages_meta(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pages_meta_parent_id ON pages_meta(parent_id);
CREATE INDEX IF NOT EXISTS idx_pages_meta_owner_id ON pages_meta(owner_id);
CREATE INDEX IF NOT EXISTS idx_pages_meta_team_id ON pages_meta(team_id);

CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, page_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_favorites_page_id ON favorites(page_id);

CREATE TABLE IF NOT EXISTS comments (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  text TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  parent_id TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id, parent_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS idx_comments_page_id ON comments(page_id);
CREATE INDEX IF NOT EXISTS idx_comments_parent_id ON comments(parent_id);

CREATE TABLE IF NOT EXISTS comment_reactions (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id, emoji, user_id),
  FOREIGN KEY(page_id, comment_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS trash_meta (
  trash_id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  page_meta_json TEXT NOT NULL,
  comments_json TEXT NOT NULL DEFAULT '[]',
  reactions_json TEXT NOT NULL DEFAULT '[]',
  favorites_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  deleted_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trash_meta_page_id ON trash_meta(page_id);

CREATE TABLE IF NOT EXISTS page_content (
  page_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS trash_content (
  trash_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  FOREIGN KEY(trash_id) REFERENCES trash_meta(trash_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS page_history (
  page_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(page_id, filename),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS migrations (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
`);

// ── Eager Schema Upgrades ──

/**
 * Returns true when a table already has a column.
 *
 * @param {string} tableName
 * @param {string} columnName
 * @return {boolean}
 */
function hasColumn(tableName: string, columnName: string) {
  const rows = db.pragma(`table_info(${tableName})`);
  return Array.isArray(rows) && rows.some((row) => row.name === columnName);
}

/**
 * Adds the trash snapshot columns to databases created before they existed.
 *
 * The prepared statements below reference these columns, so this cannot live in
 * the migration ledger at the bottom of the file - it has to run first.
 *
 * @return {void}
 */
function ensureTrashSnapshotColumns() {
  for (const column of TRASH_SNAPSHOT_COLUMNS) {
    if (hasColumn('trash_meta', column)) continue;
    db.exec(`ALTER TABLE trash_meta ADD COLUMN ${column} TEXT NOT NULL DEFAULT '[]'`);
  }
}

ensureTrashSnapshotColumns();

const usersStatements = {
  selectAll: db.prepare(`
    SELECT
      id,
      username,
      password_hash AS passwordHash,
      must_change_password AS mustChangePassword,
      name,
      profile_image AS profileImage,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM users
    ORDER BY created_at ASC, id ASC
  `),
  clear: db.prepare('DELETE FROM users'),
  insert: db.prepare(`
    INSERT INTO users(
      id, username, password_hash, must_change_password, name, profile_image, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      username = excluded.username,
      password_hash = excluded.password_hash,
      must_change_password = excluded.must_change_password,
      name = excluded.name,
      profile_image = excluded.profile_image,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `),
};

const teamsStatements = {
  selectTeams: db.prepare(`
    SELECT
      id,
      name,
      owner_id AS ownerId,
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM teams
    ORDER BY created_at ASC, id ASC
  `),
  selectMembers: db.prepare(`
    SELECT
      team_id AS teamId,
      user_id AS userId
    FROM team_members
    ORDER BY team_id ASC, position ASC, joined_at ASC
  `),
  clearMembers: db.prepare('DELETE FROM team_members'),
  clearTeams: db.prepare('DELETE FROM teams'),
  insertTeam: db.prepare(`
    INSERT INTO teams(id, name, owner_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      owner_id = excluded.owner_id,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `),
  insertMember: db.prepare(`
    INSERT INTO team_members(team_id, user_id, position, joined_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(team_id, user_id) DO UPDATE SET
      position = excluded.position,
      joined_at = excluded.joined_at
  `),
};

const invitesStatements = {
  selectAll: db.prepare(`
    SELECT
      id,
      team_id AS teamId,
      username,
      invited_by AS invitedBy,
      status,
      created_at AS createdAt
    FROM invites
    ORDER BY created_at ASC, id ASC
  `),
  clear: db.prepare('DELETE FROM invites'),
  insert: db.prepare(`
    INSERT INTO invites(id, team_id, username, invited_by, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      team_id = excluded.team_id,
      username = excluded.username,
      invited_by = excluded.invited_by,
      status = excluded.status,
      created_at = excluded.created_at
  `),
};

const aiConfigStatements = {
  selectAll: db.prepare(`
    SELECT provider, api_key AS key
    FROM ai_provider_keys
    ORDER BY provider ASC
  `),
  clear: db.prepare('DELETE FROM ai_provider_keys'),
  insert: db.prepare(`
    INSERT INTO ai_provider_keys(provider, api_key, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      api_key = excluded.api_key,
      updated_at = excluded.updated_at
  `),
};

const appConfigStatements = {
  selectAll: db.prepare(`
    SELECT
      config_key AS configKey,
      value_json AS valueJson
    FROM app_config
    ORDER BY config_key ASC
  `),
  clear: db.prepare('DELETE FROM app_config'),
  insert: db.prepare(`
    INSERT INTO app_config(config_key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(config_key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `),
};

const pagesStatements = {
  selectAll: db.prepare(`
    SELECT
      id,
      title,
      parent_id AS parentId,
      type,
      icon,
      cover,
      scope,
      owner_id AS ownerId,
      team_id AS teamId,
      sort_order AS "order",
      created_at AS createdAt,
      updated_at AS updatedAt
    FROM pages_meta
    ORDER BY created_at ASC, id ASC
  `),
  clear: db.prepare('DELETE FROM pages_meta'),
  insert: db.prepare(`
    INSERT INTO pages_meta(
      id, title, parent_id, type, icon, cover, scope, owner_id, team_id, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      parent_id = excluded.parent_id,
      type = excluded.type,
      icon = excluded.icon,
      cover = excluded.cover,
      scope = excluded.scope,
      owner_id = excluded.owner_id,
      team_id = excluded.team_id,
      sort_order = excluded.sort_order,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at
  `),
};

const favoritesStatements = {
  selectAll: db.prepare(`
    SELECT
      user_id AS userId,
      page_id AS pageId
    FROM favorites
    ORDER BY user_id ASC, position ASC, created_at ASC
  `),
  clear: db.prepare('DELETE FROM favorites'),
  insert: db.prepare(`
    INSERT INTO favorites(user_id, page_id, position, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, page_id) DO UPDATE SET
      position = excluded.position,
      created_at = excluded.created_at
  `),
};

const commentsStatements = {
  selectComments: db.prepare(`
    SELECT
      page_id AS pageId,
      comment_id AS commentId,
      text,
      author_id AS authorId,
      author_name AS authorName,
      created_at AS createdAt,
      parent_id AS parentId,
      resolved,
      position
    FROM comments
    ORDER BY page_id ASC, position ASC, created_at ASC, comment_id ASC
  `),
  selectReactions: db.prepare(`
    SELECT
      page_id AS pageId,
      comment_id AS commentId,
      emoji,
      user_id AS userId,
      user_name AS userName
    FROM comment_reactions
    ORDER BY page_id ASC, comment_id ASC, position ASC
  `),
  clearReactions: db.prepare('DELETE FROM comment_reactions'),
  clearComments: db.prepare('DELETE FROM comments'),
  insertComment: db.prepare(`
    INSERT INTO comments(
      page_id, comment_id, text, author_id, author_name, created_at, parent_id, resolved, position
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(page_id, comment_id) DO UPDATE SET
      text = excluded.text,
      author_id = excluded.author_id,
      author_name = excluded.author_name,
      created_at = excluded.created_at,
      parent_id = excluded.parent_id,
      resolved = excluded.resolved,
      position = excluded.position
  `),
  insertReaction: db.prepare(`
    INSERT INTO comment_reactions(
      page_id, comment_id, emoji, user_id, user_name, position
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(page_id, comment_id, emoji, user_id) DO UPDATE SET
      user_name = excluded.user_name,
      position = excluded.position
  `),
};

const trashMetaStatements = {
  selectAll: db.prepare(`
    SELECT
      trash_id AS trashId,
      page_id AS pageId,
      page_meta_json AS pageMetaJson,
      comments_json AS commentsJson,
      reactions_json AS reactionsJson,
      favorites_json AS favoritesJson,
      history_json AS historyJson,
      deleted_at AS deletedAt
    FROM trash_meta
    ORDER BY deleted_at ASC, trash_id ASC
  `),
  clear: db.prepare('DELETE FROM trash_meta'),
  insert: db.prepare(`
    INSERT INTO trash_meta(
      trash_id, page_id, page_meta_json, comments_json, reactions_json, favorites_json, history_json, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(trash_id) DO UPDATE SET
      page_id = excluded.page_id,
      page_meta_json = excluded.page_meta_json,
      comments_json = excluded.comments_json,
      reactions_json = excluded.reactions_json,
      favorites_json = excluded.favorites_json,
      history_json = excluded.history_json,
      deleted_at = excluded.deleted_at
  `),
};

const pageRelationStatements = {
  selectComments: db.prepare(`
    SELECT
      comment_id AS commentId,
      text,
      author_id AS authorId,
      author_name AS authorName,
      created_at AS createdAt,
      parent_id AS parentId,
      resolved,
      position
    FROM comments
    WHERE page_id = ?
    ORDER BY position ASC, created_at ASC, comment_id ASC
  `),
  selectReactions: db.prepare(`
    SELECT
      comment_id AS commentId,
      emoji,
      user_id AS userId,
      user_name AS userName,
      position
    FROM comment_reactions
    WHERE page_id = ?
    ORDER BY comment_id ASC, position ASC
  `),
  selectFavorites: db.prepare(`
    SELECT
      user_id AS userId,
      position,
      created_at AS createdAt
    FROM favorites
    WHERE page_id = ?
    ORDER BY position ASC, created_at ASC
  `),
  selectHistory: db.prepare(`
    SELECT
      filename,
      content,
      created_at AS createdAt
    FROM page_history
    WHERE page_id = ?
    ORDER BY filename ASC
  `),
};

/**
 * Reads JSON from a file with fallback.
 *
 * @param {string} file
 * @param {any} fallback
 * @return {any}
 */
function readJson(file: string, fallback: any) {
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
function hasTable(tableName: string) {
  const row = db
    .prepare(
      `
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `,
    )
    .get(tableName);
  return !!row;
}

/**
 * Normalizes namespace payload to an object map.
 *
 * @param {any} value
 * @return {Object<string, any>}
 */
function normalizeNamespaceValue(value: any): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

/**
 * Parses JSON safely.
 *
 * @param {string} raw
 * @param {any} fallback
 * @return {any}
 */
function parseJsonSafe(raw: string, fallback: any) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Converts value to finite integer timestamp.
 *
 * @param {any} value
 * @param {number} [fallback=Date.now()]
 * @return {number}
 */
function toTimestamp(value: any, fallback: number = Date.now()) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * Builds an ID set from one table.
 *
 * @param {string} tableName
 * @param {string} [idColumn='id']
 * @return {Set<string>}
 */
function readIdSet(tableName: string, idColumn: string = 'id') {
  const rows = db.prepare(`SELECT ${idColumn} AS id FROM ${tableName}`).all();
  return new Set<string>(rows.map((row) => String(row.id)));
}

/**
 * Deletes rows that are not included in keepIds.
 *
 * The removal list is diffed in JS and deleted in fixed-size chunks so the
 * generated statements never exceed SQLite's bound-parameter limit, which a
 * single `NOT IN (...)` list would blow past on large workspaces.
 *
 * @param {string} tableName
 * @param {string} idColumn
 * @param {Set<string>} keepIds
 * @return {void}
 */
function deleteRowsNotInSet(tableName: string, idColumn: string, keepIds: Set<string>) {
  if (keepIds.size === 0) {
    db.prepare(`DELETE FROM ${tableName}`).run();
    return;
  }

  const removeIds = [];
  for (const id of readIdSet(tableName, idColumn)) {
    if (!keepIds.has(id)) removeIds.push(id);
  }
  if (removeIds.length === 0) return;

  for (let i = 0; i < removeIds.length; i += DELETE_CHUNK_SIZE) {
    const chunk = removeIds.slice(i, i + DELETE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    db.prepare(`DELETE FROM ${tableName} WHERE ${idColumn} IN (${placeholders})`).run(...chunk);
  }
}

/**
 * Replaces users namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceUsers(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const keepUserIds = new Set<string>();

  for (const [key, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const now = Date.now();
    const id = String(row.id || key);
    keepUserIds.add(id);
    usersStatements.insert.run(
      id,
      String(row.username || ''),
      String(row.passwordHash || ''),
      row.mustChangePassword ? 1 : 0,
      typeof row.name === 'string' ? row.name : '',
      typeof row.profileImage === 'string' ? row.profileImage : '',
      toTimestamp(row.createdAt, now),
      toTimestamp(row.updatedAt, now),
    );
  }

  deleteRowsNotInSet('users', 'id', keepUserIds);
}

/**
 * Reads users namespace.
 *
 * @return {Object<string, Object>}
 */
function readUsersNamespace(): Record<string, any> {
  const rows = usersStatements.selectAll.all();
  const result = {};
  for (const row of rows) {
    result[row.id] = {
      id: row.id,
      username: row.username,
      passwordHash: row.passwordHash,
      mustChangePassword: !!row.mustChangePassword,
      name: row.name || '',
      profileImage: row.profileImage || '',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  return result;
}

/**
 * Replaces teams namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceTeams(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const validUserIds = readIdSet('users');
  const keepTeamIds = new Set<string>();
  const nextMembers = [];

  for (const [key, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const now = Date.now();
    const id = String(row.id || key);
    const rawOwnerId = row.ownerId == null ? null : String(row.ownerId);
    const ownerId = rawOwnerId && validUserIds.has(rawOwnerId) ? rawOwnerId : null;
    keepTeamIds.add(id);
    teamsStatements.insertTeam.run(
      id,
      String(row.name || ''),
      ownerId,
      toTimestamp(row.createdAt, now),
      toTimestamp(row.updatedAt, now),
    );

    const members = Array.isArray(row.members) ? row.members.map((m) => String(m)) : [];
    if (ownerId && !members.includes(ownerId)) {
      members.unshift(ownerId);
    }
    const uniqueMembers = [];
    const seen = new Set<string>();
    for (const memberId of members) {
      if (!memberId || seen.has(memberId)) continue;
      if (!validUserIds.has(memberId)) continue;
      seen.add(memberId);
      uniqueMembers.push(memberId);
    }

    for (let i = 0; i < uniqueMembers.length; i++) {
      nextMembers.push([id, uniqueMembers[i], i, now]);
    }
  }

  deleteRowsNotInSet('teams', 'id', keepTeamIds);
  teamsStatements.clearMembers.run();
  for (const [teamId, userId, position, joinedAt] of nextMembers) {
    teamsStatements.insertMember.run(teamId, userId, position, joinedAt);
  }
}

/**
 * Reads teams namespace.
 *
 * @return {Object<string, Object>}
 */
function readTeamsNamespace(): Record<string, any> {
  const teams = {};
  for (const row of teamsStatements.selectTeams.all()) {
    teams[row.id] = {
      id: row.id,
      name: row.name,
      ownerId: row.ownerId,
      members: [],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  for (const row of teamsStatements.selectMembers.all()) {
    if (!teams[row.teamId]) continue;
    teams[row.teamId].members.push(row.userId);
  }

  return teams;
}

/**
 * Replaces invites namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceInvites(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const validTeamIds = readIdSet('teams');
  const validUserIds = readIdSet('users');
  invitesStatements.clear.run();

  for (const [key, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const now = Date.now();
    const id = String(row.id || key);
    const rawTeamId = row.teamId == null ? null : String(row.teamId);
    const rawInvitedBy = row.invitedBy == null ? null : String(row.invitedBy);
    invitesStatements.insert.run(
      id,
      rawTeamId && validTeamIds.has(rawTeamId) ? rawTeamId : null,
      String(row.username || '').toLowerCase(),
      rawInvitedBy && validUserIds.has(rawInvitedBy) ? rawInvitedBy : null,
      String(row.status || 'pending'),
      toTimestamp(row.createdAt, now),
    );
  }
}

/**
 * Reads invites namespace.
 *
 * @return {Object<string, Object>}
 */
function readInvitesNamespace(): Record<string, any> {
  const rows = invitesStatements.selectAll.all();
  const result = {};
  for (const row of rows) {
    result[row.id] = {
      id: row.id,
      teamId: row.teamId,
      username: row.username,
      invitedBy: row.invitedBy,
      status: row.status,
      createdAt: row.createdAt,
    };
  }
  return result;
}

/**
 * Replaces ai-config namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceAiConfig(value: any) {
  const normalized = normalizeNamespaceValue(value);
  aiConfigStatements.clear.run();
  const now = Date.now();

  for (const [provider, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const key = typeof row.key === 'string' ? row.key : row.key == null ? '' : String(row.key);
    aiConfigStatements.insert.run(String(provider), key, now);
  }
}

/**
 * Reads ai-config namespace.
 *
 * @return {Object<string, Object>}
 */
function readAiConfigNamespace(): Record<string, any> {
  const rows = aiConfigStatements.selectAll.all();
  const result = {};
  for (const row of rows) {
    result[row.provider] = { key: row.key };
  }
  return result;
}

/**
 * Replaces app-config namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceAppConfig(value: any) {
  const normalized = normalizeNamespaceValue(value);
  appConfigStatements.clear.run();
  const now = Date.now();

  for (const [configKey, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    appConfigStatements.insert.run(String(configKey), JSON.stringify(row), now);
  }
}

/**
 * Reads app-config namespace.
 *
 * @return {Object<string, Object>}
 */
function readAppConfigNamespace(): Record<string, any> {
  const rows = appConfigStatements.selectAll.all();
  const result = {};
  for (const row of rows) {
    const parsed = parseJsonSafe(row.valueJson, {});
    result[row.configKey] =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }
  return result;
}

/**
 * Replaces pages namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replacePages(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const validUserIds = readIdSet('users');
  const validTeamIds = readIdSet('teams');
  const keepPageIds = new Set<string>();
  const rows = [];
  for (const [key, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const id = String(row.id || key);
    keepPageIds.add(id);
    rows.push({ id, row });
  }

  for (const entry of rows) {
    const { id, row } = entry;
    const now = Date.now();
    const rawParentId = row.parentId == null ? null : String(row.parentId);
    const rawOwnerId = row.ownerId == null ? null : String(row.ownerId);
    const rawTeamId = row.teamId == null ? null : String(row.teamId);

    pagesStatements.insert.run(
      id,
      String(row.title || ''),
      rawParentId && rawParentId !== id && keepPageIds.has(rawParentId) ? rawParentId : null,
      String(row.type || 'doc'),
      typeof row.icon === 'string' ? row.icon : '',
      typeof row.cover === 'string' ? row.cover : '',
      row.scope == null ? null : String(row.scope),
      rawOwnerId && validUserIds.has(rawOwnerId) ? rawOwnerId : null,
      rawTeamId && validTeamIds.has(rawTeamId) ? rawTeamId : null,
      toTimestamp(row.order, toTimestamp(row.createdAt, now)),
      toTimestamp(row.createdAt, now),
      toTimestamp(row.updatedAt, now),
    );
  }

  deleteRowsNotInSet('pages_meta', 'id', keepPageIds);
}

/**
 * Reads pages namespace.
 *
 * @return {Object<string, Object>}
 */
function readPagesNamespace(): Record<string, any> {
  const rows = pagesStatements.selectAll.all();
  const result = {};
  for (const row of rows) {
    result[row.id] = {
      id: row.id,
      title: row.title,
      parentId: row.parentId,
      type: row.type,
      icon: row.icon || '',
      cover: row.cover || '',
      scope: row.scope,
      ownerId: row.ownerId,
      teamId: row.teamId,
      order: row.order,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  return result;
}

/**
 * Replaces favorites namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceFavorites(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const validUserIds = readIdSet('users');
  const validPageIds = readIdSet('pages_meta');
  favoritesStatements.clear.run();
  const now = Date.now();

  for (const [userId, raw] of Object.entries(normalized)) {
    const normalizedUserId = String(userId || '');
    if (!normalizedUserId || !validUserIds.has(normalizedUserId)) continue;
    if (!Array.isArray(raw)) continue;
    const seen = new Set<string>();
    let position = 0;
    for (const pageId of raw) {
      const normalizedPageId = String(pageId || '');
      if (!normalizedPageId || seen.has(normalizedPageId)) continue;
      if (!validPageIds.has(normalizedPageId)) continue;
      seen.add(normalizedPageId);
      favoritesStatements.insert.run(normalizedUserId, normalizedPageId, position, now);
      position++;
    }
  }
}

/**
 * Reads favorites namespace.
 *
 * @return {Object<string, string[]>}
 */
function readFavoritesNamespace(): Record<string, string[]> {
  const result = {};
  for (const row of favoritesStatements.selectAll.all()) {
    if (!result[row.userId]) result[row.userId] = [];
    result[row.userId].push(row.pageId);
  }
  return result;
}

/**
 * Replaces comments namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceComments(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const validPageIds = readIdSet('pages_meta');
  commentsStatements.clearReactions.run();
  commentsStatements.clearComments.run();

  for (const [pageId, raw] of Object.entries(normalized)) {
    const normalizedPageId = String(pageId || '');
    if (!normalizedPageId || !validPageIds.has(normalizedPageId)) continue;
    if (!Array.isArray(raw)) continue;

    const normalizedComments = [];
    const commentIds = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
      const comment = raw[i] && typeof raw[i] === 'object' && !Array.isArray(raw[i]) ? raw[i] : {};
      const commentId = String(comment.id || `comment_${i}`);
      if (!commentId || commentIds.has(commentId)) continue;
      commentIds.add(commentId);
      normalizedComments.push({ comment, commentId });
    }

    for (let i = 0; i < normalizedComments.length; i++) {
      const entry = normalizedComments[i];
      const comment = entry.comment;
      const commentId = entry.commentId;
      const rawParentId = comment.parentId == null ? null : String(comment.parentId);
      const parentId =
        rawParentId && rawParentId !== commentId && commentIds.has(rawParentId)
          ? rawParentId
          : null;
      const now = Date.now();
      commentsStatements.insertComment.run(
        normalizedPageId,
        commentId,
        String(comment.text || ''),
        String(comment.authorId || 'anonymous'),
        String(comment.authorName || 'anonymous'),
        toTimestamp(comment.createdAt, now),
        parentId,
        comment.resolved ? 1 : 0,
        i,
      );

      const reactions = Array.isArray(comment.reactions) ? comment.reactions : [];
      let reactionPosition = 0;
      for (let j = 0; j < reactions.length; j++) {
        const reaction =
          reactions[j] && typeof reactions[j] === 'object' && !Array.isArray(reactions[j])
            ? reactions[j]
            : {};
        const emoji = String(reaction.emoji || '');
        const userId = String(reaction.userId || '');
        if (!emoji || !userId) continue;
        commentsStatements.insertReaction.run(
          normalizedPageId,
          commentId,
          emoji,
          userId,
          String(reaction.userName || 'anonymous'),
          reactionPosition,
        );
        reactionPosition++;
      }
    }
  }
}

/**
 * Reads comments namespace.
 *
 * @return {Object<string, Object[]>}
 */
function readCommentsNamespace(): Record<string, any> {
  const result = {};
  const commentMap = new Map();

  for (const row of commentsStatements.selectComments.all()) {
    if (!result[row.pageId]) result[row.pageId] = [];
    const comment = {
      id: row.commentId,
      text: row.text,
      authorId: row.authorId,
      authorName: row.authorName,
      createdAt: row.createdAt,
      parentId: row.parentId,
      resolved: !!row.resolved,
      reactions: [],
    };
    result[row.pageId].push(comment);
    commentMap.set(`${row.pageId}:${row.commentId}`, comment);
  }

  for (const row of commentsStatements.selectReactions.all()) {
    const key = `${row.pageId}:${row.commentId}`;
    const comment = commentMap.get(key);
    if (!comment) continue;
    comment.reactions.push({
      emoji: row.emoji,
      userId: row.userId,
      userName: row.userName,
    });
  }

  return result;
}

/**
 * Normalizes a trashed page's related-record snapshot.
 *
 * @param {any} value
 * @return {{ comments: Object[], reactions: Object[], favorites: Object[], history: Object[] }}
 */
function normalizeRelations(value: any) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    comments: Array.isArray(source.comments) ? source.comments : [],
    reactions: Array.isArray(source.reactions) ? source.reactions : [],
    favorites: Array.isArray(source.favorites) ? source.favorites : [],
    history: Array.isArray(source.history) ? source.history : [],
  };
}

/**
 * Replaces trash-meta namespace.
 *
 * @param {any} value
 * @return {void}
 */
function replaceTrashMeta(value: any) {
  const normalized = normalizeNamespaceValue(value);
  const keepTrashIds = new Set<string>();

  for (const [key, raw] of Object.entries(normalized)) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const pageMeta =
      row.pageMeta && typeof row.pageMeta === 'object' && !Array.isArray(row.pageMeta)
        ? row.pageMeta
        : {};
    const relations = normalizeRelations(row.relations);
    const trashId = String(key);
    const pageId = row.pageId == null ? '' : String(row.pageId);
    keepTrashIds.add(trashId);
    trashMetaStatements.insert.run(
      trashId,
      pageId,
      JSON.stringify(pageMeta),
      JSON.stringify(relations.comments),
      JSON.stringify(relations.reactions),
      JSON.stringify(relations.favorites),
      JSON.stringify(relations.history),
      toTimestamp(row.deletedAt, Date.now()),
    );
  }

  deleteRowsNotInSet('trash_meta', 'trash_id', keepTrashIds);
}

/**
 * Reads trash-meta namespace.
 *
 * @return {Object<string, Object>}
 */
function readTrashMetaNamespace(): Record<string, any> {
  const result = {};
  for (const row of trashMetaStatements.selectAll.all()) {
    result[row.trashId] = {
      pageId: row.pageId,
      pageMeta: parseJsonSafe(row.pageMetaJson, {}),
      relations: normalizeRelations({
        comments: parseJsonSafe(row.commentsJson, []),
        reactions: parseJsonSafe(row.reactionsJson, []),
        favorites: parseJsonSafe(row.favoritesJson, []),
        history: parseJsonSafe(row.historyJson, []),
      }),
      deletedAt: row.deletedAt,
    };
  }
  return result;
}

/**
 * Snapshots every record that a pages_meta delete would cascade away.
 *
 * @param {string} pageId
 * @return {{ comments: Object[], reactions: Object[], favorites: Object[], history: Object[] }}
 */
function capturePageRelations(pageId: string) {
  return {
    comments: pageRelationStatements.selectComments.all(pageId),
    reactions: pageRelationStatements.selectReactions.all(pageId),
    favorites: pageRelationStatements.selectFavorites.all(pageId),
    history: pageRelationStatements.selectHistory.all(pageId),
  };
}

/**
 * Restores a snapshot produced by capturePageRelations.
 *
 * The pages_meta row must already exist. Rows whose owning user or parent
 * comment no longer exists are skipped so the restore cannot violate an FK.
 *
 * @param {string} pageId
 * @param {any} relations
 * @return {void}
 */
function restorePageRelations(pageId: string, relations: any) {
  const snapshot = normalizeRelations(relations);

  const commentIds = new Set<string>();
  for (const comment of snapshot.comments) {
    const commentId = String((comment && comment.commentId) || '');
    if (commentId) commentIds.add(commentId);
  }

  let commentPosition = 0;
  for (const raw of snapshot.comments) {
    const comment = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const commentId = String(comment.commentId || '');
    if (!commentId) continue;
    const rawParentId = comment.parentId == null ? null : String(comment.parentId);
    commentsStatements.insertComment.run(
      pageId,
      commentId,
      String(comment.text || ''),
      String(comment.authorId || 'anonymous'),
      String(comment.authorName || 'anonymous'),
      toTimestamp(comment.createdAt),
      rawParentId && rawParentId !== commentId && commentIds.has(rawParentId) ? rawParentId : null,
      comment.resolved ? 1 : 0,
      commentPosition,
    );
    commentPosition++;
  }

  let reactionPosition = 0;
  for (const raw of snapshot.reactions) {
    const reaction = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const commentId = String(reaction.commentId || '');
    const emoji = String(reaction.emoji || '');
    const userId = String(reaction.userId || '');
    if (!commentId || !emoji || !userId || !commentIds.has(commentId)) continue;
    commentsStatements.insertReaction.run(
      pageId,
      commentId,
      emoji,
      userId,
      String(reaction.userName || 'anonymous'),
      reactionPosition,
    );
    reactionPosition++;
  }

  const validUserIds = readIdSet('users');
  let favoritePosition = 0;
  for (const raw of snapshot.favorites) {
    const favorite = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const userId = String(favorite.userId || '');
    if (!userId || !validUserIds.has(userId)) continue;
    favoritesStatements.insert.run(
      userId,
      pageId,
      favoritePosition,
      toTimestamp(favorite.createdAt),
    );
    favoritePosition++;
  }

  for (const raw of snapshot.history) {
    const version = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const filename = String(version.filename || '');
    if (!filename) continue;
    addHistoryVersion(
      pageId,
      filename,
      String(version.content || ''),
      toTimestamp(version.createdAt),
    );
  }
}

const namespaceHandlers = {
  users: {
    replaceAll: replaceUsers,
    readAll: readUsersNamespace,
  },
  teams: {
    replaceAll: replaceTeams,
    readAll: readTeamsNamespace,
  },
  invites: {
    replaceAll: replaceInvites,
    readAll: readInvitesNamespace,
  },
  'ai-config': {
    replaceAll: replaceAiConfig,
    readAll: readAiConfigNamespace,
  },
  'app-config': {
    replaceAll: replaceAppConfig,
    readAll: readAppConfigNamespace,
  },
  pages: {
    replaceAll: replacePages,
    readAll: readPagesNamespace,
  },
  favorites: {
    replaceAll: replaceFavorites,
    readAll: readFavoritesNamespace,
  },
  comments: {
    replaceAll: replaceComments,
    readAll: readCommentsNamespace,
  },
  'trash-meta': {
    replaceAll: replaceTrashMeta,
    readAll: readTrashMetaNamespace,
  },
};

/**
 * Replaces one namespace data using relational tables.
 *
 * @param {string} namespace
 * @param {any} value
 * @return {void}
 */
function replaceNamespaceRows(namespace: string, value: any) {
  const handler = namespaceHandlers[namespace];
  if (!handler) {
    throw new Error(`Unsupported namespace: ${namespace}`);
  }
  handler.replaceAll(value);
}

/**
 * Runs a callback inside a single database transaction.
 *
 * better-sqlite3 turns nested transaction functions into savepoints, so
 * callers can compose transactional helpers without tracking depth.
 *
 * @param {Function} fn
 * @return {any}
 */
function runInTransaction(fn: Function) {
  return db.transaction(fn)();
}

/**
 * Writes one namespace payload (object-map) into relational tables.
 *
 * @param {string} namespace
 * @param {any} value
 * @return {void}
 */
function writeNamespace(namespace: string, value: any) {
  const tx = db.transaction((ns, v) => {
    replaceNamespaceRows(ns, v);
  });
  tx(namespace, value);
}

/**
 * Returns true when a migration ledger entry already exists.
 *
 * @param {string} name
 * @return {boolean}
 */
function isMigrationApplied(name: string) {
  return !!db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(name);
}

/**
 * Records a migration ledger entry. Repeat calls are ignored.
 *
 * @param {string} name
 * @return {void}
 */
function markMigrationApplied(name: string) {
  db.prepare('INSERT OR IGNORE INTO migrations(name, applied_at) VALUES (?, ?)').run(
    name,
    Date.now(),
  );
}

/**
 * Reads one namespace payload from relational tables.
 *
 * @param {string} namespace
 * @param {Object} [fallback={}]
 * @return {Object}
 */
function readNamespace(namespace: string, fallback: Record<string, any> = {}): Record<string, any> {
  const handler = namespaceHandlers[namespace];
  if (!handler) return fallback;
  const result = handler.readAll();
  if (!result || typeof result !== 'object') return fallback;
  if (Object.keys(result).length === 0) return fallback;
  return result;
}

/**
 * Returns true when any relational namespace table already has rows.
 *
 * @return {boolean}
 */
function hasRelationalNamespaceData() {
  const relationalTables = [
    'users',
    'teams',
    'team_members',
    'invites',
    'ai_provider_keys',
    'app_config',
    'pages_meta',
    'favorites',
    'comments',
    'comment_reactions',
    'trash_meta',
  ];

  for (const tableName of relationalTables) {
    const row = db.prepare(`SELECT 1 FROM ${tableName} LIMIT 1`).get();
    if (row) return true;
  }
  return false;
}

/**
 * Returns true when legacy namespace storage tables are present.
 *
 * @return {boolean}
 */
function hasLegacyNamespaceSources() {
  if (hasTable('kv_store')) return true;
  return Object.values(LEGACY_NAMESPACE_TABLES).some((cfg) => hasTable(cfg.table));
}

/**
 * Collects legacy namespace payload from kv_store and legacy namespace tables.
 *
 * @return {Object<string, Object>}
 */
function collectLegacyNamespacePayload(): Record<string, any> {
  const payload = {};
  for (const namespace of Object.keys(namespaceHandlers)) {
    payload[namespace] = {};
  }

  if (hasTable('kv_store')) {
    const kvRows = db.prepare('SELECT namespace, value FROM kv_store').all();
    for (const row of kvRows) {
      if (!payload[row.namespace]) continue;
      payload[row.namespace] = normalizeNamespaceValue(parseJsonSafe(row.value, {}));
    }
  }

  for (const [namespace, cfg] of Object.entries(LEGACY_NAMESPACE_TABLES)) {
    if (!hasTable(cfg.table)) continue;
    const rows = db.prepare(`SELECT ${cfg.keyColumn} AS id, value FROM ${cfg.table}`).all();
    const merged = { ...payload[namespace] };
    for (const row of rows) {
      merged[String(row.id)] = parseJsonSafe(row.value, {});
    }
    payload[namespace] = merged;
  }

  return payload;
}

/**
 * Migrates legacy kv_store / namespace KV tables into relational tables.
 *
 * @return {void}
 */
function migrateLegacyNamespacesToRelational() {
  const applied = db
    .prepare('SELECT 1 FROM migrations WHERE name = ?')
    .get(RELATIONAL_MIGRATION_NAME);
  if (applied) return;

  if (!hasLegacyNamespaceSources()) {
    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      RELATIONAL_MIGRATION_NAME,
      Date.now(),
    );
    return;
  }

  const shouldImportLegacy = !hasRelationalNamespaceData();
  const legacyPayload = shouldImportLegacy ? collectLegacyNamespacePayload() : null;

  const tx = db.transaction(() => {
    if (legacyPayload) {
      for (const [namespace, value] of Object.entries(legacyPayload)) {
        replaceNamespaceRows(namespace, value);
      }
    }

    if (hasTable('kv_store')) {
      db.exec('DROP TABLE IF EXISTS kv_store');
    }

    for (const cfg of Object.values(LEGACY_NAMESPACE_TABLES)) {
      if (hasTable(cfg.table)) {
        db.exec(`DROP TABLE IF EXISTS ${cfg.table}`);
      }
    }

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      RELATIONAL_MIGRATION_NAME,
      Date.now(),
    );
  });
  tx();
}

/**
 * Returns true when every relational table already declares its foreign keys.
 *
 * @return {boolean}
 */
function hasRelationalForeignKeys() {
  for (const tableName of RELATIONAL_FK_TABLES) {
    if (!hasTable(tableName)) return false;
    const constraints = db.pragma(`foreign_key_list(${tableName})`);
    if (!Array.isArray(constraints) || constraints.length === 0) return false;
  }
  return true;
}

/**
 * Rebuilds relational tables with explicit FK constraints.
 *
 * SQLite cannot add FK constraints with ALTER TABLE, so this migration
 * recreates tables and copies valid rows.
 *
 * It only applies to databases created before the canonical schema block at
 * the top of this file declared those constraints. On a fresh database - or on
 * one whose tables already report the constraints - the rebuild would replace
 * the canonical schema with the older duplicate copy below, so the migration is
 * recorded without touching anything.
 *
 * @return {void}
 */
function migrateRelationalForeignKeys() {
  const applied = db
    .prepare('SELECT 1 FROM migrations WHERE name = ?')
    .get(RELATIONAL_FK_MIGRATION_NAME);
  if (applied) return;

  if (!DB_EXISTED_BEFORE_OPEN || hasRelationalForeignKeys()) {
    markMigrationApplied(RELATIONAL_FK_MIGRATION_NAME);
    return;
  }

  const tx = db.transaction(() => {
    // ─────────────────────────────────────────────────────────────────────
    // WARNING: the DDL below is a SECOND copy of the canonical schema block
    // at the top of this file. It only ever runs for pre-FK databases, but
    // any column, table or index added to the canonical block MUST be
    // mirrored here (and in the INSERT ... SELECT that follows), or upgrading
    // an old database will silently drop it.
    // ─────────────────────────────────────────────────────────────────────
    db.exec(`
DROP TABLE IF EXISTS users_new;
DROP TABLE IF EXISTS teams_new;
DROP TABLE IF EXISTS team_members_new;
DROP TABLE IF EXISTS invites_new;
DROP TABLE IF EXISTS ai_provider_keys_new;
DROP TABLE IF EXISTS pages_meta_new;
DROP TABLE IF EXISTS favorites_new;
DROP TABLE IF EXISTS comments_new;
DROP TABLE IF EXISTS comment_reactions_new;
DROP TABLE IF EXISTS trash_meta_new;
DROP TABLE IF EXISTS trash_content_new;
DROP TABLE IF EXISTS page_content_new;
DROP TABLE IF EXISTS page_history_new;

CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  name TEXT DEFAULT '',
  profile_image TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE teams_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE team_members_new (
  team_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(team_id, user_id),
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE invites_new (
  id TEXT PRIMARY KEY,
  team_id TEXT,
  username TEXT NOT NULL,
  invited_by TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(invited_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE ai_provider_keys_new (
  provider TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pages_meta_new (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL,
  icon TEXT DEFAULT '',
  cover TEXT DEFAULT '',
  scope TEXT,
  owner_id TEXT,
  team_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(parent_id) REFERENCES pages_meta(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE TABLE favorites_new (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, page_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE comments_new (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  text TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  parent_id TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id, parent_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE comment_reactions_new (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id, emoji, user_id),
  FOREIGN KEY(page_id, comment_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE
);

CREATE TABLE trash_meta_new (
  trash_id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  page_meta_json TEXT NOT NULL,
  comments_json TEXT NOT NULL DEFAULT '[]',
  reactions_json TEXT NOT NULL DEFAULT '[]',
  favorites_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  deleted_at INTEGER NOT NULL
);

CREATE TABLE trash_content_new (
  trash_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  FOREIGN KEY(trash_id) REFERENCES trash_meta(trash_id) ON DELETE CASCADE
);

CREATE TABLE page_content_new (
  page_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE page_history_new (
  page_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(page_id, filename),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);
    `);

    db.exec(`
INSERT INTO users_new(id, username, password_hash, must_change_password, name, profile_image, created_at, updated_at)
SELECT id, username, password_hash, must_change_password, name, profile_image, created_at, updated_at
FROM users;

INSERT INTO teams_new(id, name, owner_id, created_at, updated_at)
SELECT
  t.id,
  t.name,
  CASE WHEN u.id IS NOT NULL THEN t.owner_id ELSE NULL END,
  t.created_at,
  t.updated_at
FROM teams t
LEFT JOIN users u ON u.id = t.owner_id;

INSERT OR IGNORE INTO team_members_new(team_id, user_id, position, joined_at)
SELECT tm.team_id, tm.user_id, tm.position, tm.joined_at
FROM team_members tm
JOIN teams t ON t.id = tm.team_id
JOIN users u ON u.id = tm.user_id;

INSERT INTO invites_new(id, team_id, username, invited_by, status, created_at)
SELECT
  i.id,
  CASE WHEN t.id IS NOT NULL THEN i.team_id ELSE NULL END,
  i.username,
  CASE WHEN u.id IS NOT NULL THEN i.invited_by ELSE NULL END,
  i.status,
  i.created_at
FROM invites i
LEFT JOIN teams t ON t.id = i.team_id
LEFT JOIN users u ON u.id = i.invited_by;

INSERT INTO ai_provider_keys_new(provider, api_key, updated_at)
SELECT provider, api_key, updated_at
FROM ai_provider_keys;

INSERT INTO pages_meta_new(
  id, title, parent_id, type, icon, cover, scope, owner_id, team_id, sort_order, created_at, updated_at
)
SELECT
  p.id,
  p.title,
  CASE
    WHEN p.parent_id IS NOT NULL
      AND p.parent_id != p.id
      AND EXISTS (SELECT 1 FROM pages_meta p2 WHERE p2.id = p.parent_id)
    THEN p.parent_id
    ELSE NULL
  END AS parent_id,
  p.type,
  p.icon,
  p.cover,
  p.scope,
  CASE WHEN u.id IS NOT NULL THEN p.owner_id ELSE NULL END AS owner_id,
  CASE WHEN t.id IS NOT NULL THEN p.team_id ELSE NULL END AS team_id,
  p.sort_order,
  p.created_at,
  p.updated_at
FROM pages_meta p
LEFT JOIN users u ON u.id = p.owner_id
LEFT JOIN teams t ON t.id = p.team_id;

INSERT OR IGNORE INTO favorites_new(user_id, page_id, position, created_at)
SELECT f.user_id, f.page_id, f.position, f.created_at
FROM favorites f
JOIN users u ON u.id = f.user_id
JOIN pages_meta p ON p.id = f.page_id;

INSERT OR IGNORE INTO comments_new(
  page_id, comment_id, text, author_id, author_name, created_at, parent_id, resolved, position
)
SELECT
  c.page_id,
  c.comment_id,
  c.text,
  c.author_id,
  c.author_name,
  c.created_at,
  CASE
    WHEN c.parent_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM comments c2
        WHERE c2.page_id = c.page_id
          AND c2.comment_id = c.parent_id
      )
    THEN c.parent_id
    ELSE NULL
  END AS parent_id,
  c.resolved,
  c.position
FROM comments c
JOIN pages_meta p ON p.id = c.page_id;

INSERT OR IGNORE INTO comment_reactions_new(page_id, comment_id, emoji, user_id, user_name, position)
SELECT r.page_id, r.comment_id, r.emoji, r.user_id, r.user_name, r.position
FROM comment_reactions r
JOIN comments_new c ON c.page_id = r.page_id AND c.comment_id = r.comment_id;

INSERT INTO trash_meta_new(
  trash_id, page_id, page_meta_json, comments_json, reactions_json, favorites_json, history_json, deleted_at
)
SELECT
  trash_id, page_id, page_meta_json, comments_json, reactions_json, favorites_json, history_json, deleted_at
FROM trash_meta;

INSERT INTO trash_content_new(trash_id, type, content, deleted_at)
SELECT tc.trash_id, tc.type, tc.content, tc.deleted_at
FROM trash_content tc
JOIN trash_meta tm ON tm.trash_id = tc.trash_id;

INSERT INTO page_content_new(page_id, type, content, updated_at)
SELECT pc.page_id, pc.type, pc.content, pc.updated_at
FROM page_content pc
JOIN pages_meta p ON p.id = pc.page_id;

INSERT INTO page_history_new(page_id, filename, content, created_at)
SELECT ph.page_id, ph.filename, ph.content, ph.created_at
FROM page_history ph
JOIN pages_meta p ON p.id = ph.page_id;
    `);

    db.exec(`
DROP TABLE comment_reactions;
DROP TABLE comments;
DROP TABLE favorites;
DROP TABLE page_history;
DROP TABLE page_content;
DROP TABLE trash_content;
DROP TABLE trash_meta;
DROP TABLE team_members;
DROP TABLE invites;
DROP TABLE pages_meta;
DROP TABLE teams;
DROP TABLE users;
DROP TABLE ai_provider_keys;

ALTER TABLE users_new RENAME TO users;
ALTER TABLE teams_new RENAME TO teams;
ALTER TABLE team_members_new RENAME TO team_members;
ALTER TABLE invites_new RENAME TO invites;
ALTER TABLE ai_provider_keys_new RENAME TO ai_provider_keys;
ALTER TABLE pages_meta_new RENAME TO pages_meta;
ALTER TABLE favorites_new RENAME TO favorites;
ALTER TABLE comments_new RENAME TO comments;
ALTER TABLE comment_reactions_new RENAME TO comment_reactions;
ALTER TABLE trash_meta_new RENAME TO trash_meta;
ALTER TABLE trash_content_new RENAME TO trash_content;
ALTER TABLE page_content_new RENAME TO page_content;
ALTER TABLE page_history_new RENAME TO page_history;

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_teams_owner_id ON teams(owner_id);
CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team_members(user_id);
CREATE INDEX IF NOT EXISTS idx_invites_team_id ON invites(team_id);
CREATE INDEX IF NOT EXISTS idx_invites_username ON invites(username);
CREATE INDEX IF NOT EXISTS idx_pages_meta_parent_id ON pages_meta(parent_id);
CREATE INDEX IF NOT EXISTS idx_pages_meta_owner_id ON pages_meta(owner_id);
CREATE INDEX IF NOT EXISTS idx_pages_meta_team_id ON pages_meta(team_id);
CREATE INDEX IF NOT EXISTS idx_favorites_page_id ON favorites(page_id);
CREATE INDEX IF NOT EXISTS idx_comments_page_id ON comments(page_id);
CREATE INDEX IF NOT EXISTS idx_comments_parent_id ON comments(parent_id);
CREATE INDEX IF NOT EXISTS idx_trash_meta_page_id ON trash_meta(page_id);
    `);

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      RELATIONAL_FK_MIGRATION_NAME,
      Date.now(),
    );
  });

  const previousForeignKeys = !!db.pragma('foreign_keys', { simple: true });
  try {
    db.pragma('foreign_keys = OFF');
    tx();
  } finally {
    db.pragma(`foreign_keys = ${previousForeignKeys ? 'ON' : 'OFF'}`);
  }
}

/**
 * Upserts page content row.
 *
 * @param {string} pageId
 * @param {string} type
 * @param {string} content
 * @return {void}
 */
function setPageContent(pageId: string, type: string, content: string) {
  const now = Date.now();
  db.prepare(
    `
    INSERT INTO page_content(page_id, type, content, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id) DO UPDATE SET
      type = excluded.type,
      content = excluded.content,
      updated_at = excluded.updated_at
  `,
  ).run(pageId, type, content ?? '', now);
}

/**
 * Gets one page content row.
 *
 * @param {string} pageId
 * @return {{ pageId: string, type: string, content: string, updatedAt: number }|null}
 */
function getPageContent(pageId: string) {
  const row = db
    .prepare(
      `
    SELECT page_id AS pageId, type, content, updated_at AS updatedAt
    FROM page_content
    WHERE page_id = ?
  `,
    )
    .get(pageId);
  return row || null;
}

/**
 * Deletes one page content row.
 *
 * @param {string} pageId
 * @return {void}
 */
function removePageContent(pageId: string) {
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
function setTrashContent(
  trashId: string,
  type: string,
  content: string,
  deletedAt: number = Date.now(),
) {
  db.prepare(
    `
    INSERT INTO trash_content(trash_id, type, content, deleted_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(trash_id) DO UPDATE SET
      type = excluded.type,
      content = excluded.content,
      deleted_at = excluded.deleted_at
  `,
  ).run(trashId, type, content ?? '', deletedAt);
}

/**
 * Gets one trash content row.
 *
 * @param {string} trashId
 * @return {{ trashId: string, type: string, content: string, deletedAt: number }|null}
 */
function getTrashContent(trashId: string) {
  const row = db
    .prepare(
      `
    SELECT trash_id AS trashId, type, content, deleted_at AS deletedAt
    FROM trash_content
    WHERE trash_id = ?
  `,
    )
    .get(trashId);
  return row || null;
}

/**
 * Deletes one trash content row.
 *
 * @param {string} trashId
 * @return {void}
 */
function removeTrashContent(trashId: string) {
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
function addHistoryVersion(
  pageId: string,
  filename: string,
  content: string,
  createdAt: number = Date.now(),
) {
  db.prepare(
    `
    INSERT INTO page_history(page_id, filename, content, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id, filename) DO UPDATE SET
      content = excluded.content,
      created_at = excluded.created_at
  `,
  ).run(pageId, filename, content ?? '', createdAt);
}

/**
 * Lists history versions for a page.
 *
 * @param {string} pageId
 * @return {{ filename: string, createdAt: number }[]}
 */
function listHistoryVersions(pageId: string) {
  return db
    .prepare(
      `
    SELECT filename, created_at AS createdAt
    FROM page_history
    WHERE page_id = ?
    ORDER BY filename DESC
  `,
    )
    .all(pageId);
}

/**
 * Gets one history version row.
 *
 * @param {string} pageId
 * @param {string} filename
 * @return {{ filename: string, content: string, createdAt: number }|null}
 */
function getHistoryVersion(pageId: string, filename: string) {
  const row = db
    .prepare(
      `
    SELECT filename, content, created_at AS createdAt
    FROM page_history
    WHERE page_id = ? AND filename = ?
  `,
    )
    .get(pageId, filename);
  return row || null;
}

/**
 * Prunes old history versions for a page.
 *
 * @param {string} pageId
 * @param {number} [keepCount=20]
 * @return {void}
 */
function pruneHistoryVersions(pageId: string, keepCount: number = 20) {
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
function readDocFileForMigration(pageId: string) {
  const dbFile = path.join(DOCS_DIR, `${pageId}.db.tson`);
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
function readTrashFileForMigration(trashId: string) {
  const dbFile = path.join(TRASH_DIR, `${trashId}.db.tson`);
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
    'teams.tson',
    'invites.json',
    'ai-config.json',
    'pages.tson',
    'favorites.json',
    'comments.json',
    'trash-meta.json',
  ].map((name) => path.join(DATA_DIR, name));

  for (const file of jsonFiles) {
    removeIfExists(file);
  }

  const cleanDir = (dir, allowedExts) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      if (allowedExts.some((ext) => entry.name.endsWith(ext))) {
        removeIfExists(full);
      }
    }
  };

  cleanDir(DOCS_DIR, ['.json', '.md', '.db.tson']);
  cleanDir(TRASH_DIR, ['.json', '.md', '.db.tson']);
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
    teams: readJson(path.join(DATA_DIR, 'teams.tson'), {}),
    invites: readJson(path.join(DATA_DIR, 'invites.json'), {}),
    'ai-config': readJson(path.join(DATA_DIR, 'ai-config.json'), {}),
    pages: readJson(path.join(DATA_DIR, 'pages.tson'), {}),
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

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      MIGRATION_NAME,
      Date.now(),
    );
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
function historyFilenameToTimestamp(filename: string) {
  const value = filename.replace(/\.md$/i, '');
  const iso = value.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1:$2:$3.$4Z');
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

    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      HISTORY_MIGRATION_NAME,
      Date.now(),
    );
  });

  tx();

  if (fs.existsSync(HISTORY_DIR)) {
    fs.rmSync(HISTORY_DIR, { recursive: true, force: true });
  }
}

/**
 * Builds a username that no other account currently uses.
 *
 * @param {string} username
 * @param {string} userId
 * @param {(candidate: string) => boolean} isTaken
 * @return {string}
 */
function buildFreeUsername(
  username: string,
  userId: string,
  isTaken: (candidate: string) => boolean,
) {
  let candidate = `${username}_dup_${userId}`;
  let suffix = 2;
  while (isTaken(candidate)) {
    candidate = `${username}_dup_${userId}_${suffix}`;
    suffix++;
  }
  return candidate;
}

/**
 * Adds a case-insensitive UNIQUE index on users(username) once.
 *
 * Uniqueness used to be enforced only in JS, so two concurrent creates could
 * both succeed. Pre-existing duplicates are renamed first: the oldest account
 * keeps the name, later ones are suffixed and logged so an operator can fix
 * them up, instead of the index failing and taking the boot down with it.
 *
 * @return {void}
 */
function migrateUsernameUniqueIndex() {
  const applied = db
    .prepare('SELECT 1 FROM migrations WHERE name = ?')
    .get(USERNAME_UNIQUE_MIGRATION_NAME);
  if (applied) return;

  const tx = db.transaction(() => {
    const duplicateKeys = db
      .prepare(
        `
      SELECT LOWER(username) AS lowered
      FROM users
      GROUP BY LOWER(username)
      HAVING COUNT(*) > 1
    `,
      )
      .all();

    if (duplicateKeys.length > 0) {
      const selectByLowered = db.prepare(`
        SELECT id, username
        FROM users
        WHERE LOWER(username) = ?
        ORDER BY created_at ASC, id ASC
      `);
      const existsLowered = db.prepare('SELECT 1 FROM users WHERE LOWER(username) = ?');
      const renameUser = db.prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?');
      const isTaken = (candidate) => !!existsLowered.get(candidate.toLowerCase());

      for (const key of duplicateKeys) {
        const rows = selectByLowered.all(key.lowered);
        for (let i = 1; i < rows.length; i++) {
          const user = rows[i];
          const renamed = buildFreeUsername(user.username, user.id, isTaken);
          renameUser.run(renamed, Date.now(), user.id);
          console.log(
            `[db] Duplicate username "${user.username}" renamed to "${renamed}" for user ${user.id}.`,
          );
        }
      }
    }

    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique ON users(LOWER(username))',
    );
    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      USERNAME_UNIQUE_MIGRATION_NAME,
      Date.now(),
    );
  });

  tx();
}

/** True once closeDatabase has run, so repeat calls stay harmless. */
let databaseClosed = false;

/**
 * Checkpoints the WAL and closes the SQLite handle.
 *
 * Safe to call more than once and safe to call on an already closed handle.
 *
 * @return {void}
 */
function closeDatabase() {
  if (databaseClosed) return;
  databaseClosed = true;
  if (!db.open) return;

  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    console.error('[db] WAL checkpoint failed before close:', err.message || err);
  }
  db.close();
}

migrateLegacyNamespacesToRelational();
migrateFromLegacyJson();
migrateHistoryFromFiles();
migrateRelationalForeignKeys();
migrateUsernameUniqueIndex();

const publicApi = {
  db,
  DB_FILE,
  closeDatabase,
  runInTransaction,
  isMigrationApplied,
  markMigrationApplied,
  readNamespace,
  writeNamespace,
  getPageContent,
  setPageContent,
  removePageContent,
  getTrashContent,
  setTrashContent,
  removeTrashContent,
  capturePageRelations,
  restorePageRelations,
  addHistoryVersion,
  listHistoryVersions,
  getHistoryVersion,
  pruneHistoryVersions,
};
module.exports = publicApi;
export type Module = typeof publicApi;
