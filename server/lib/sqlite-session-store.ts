/**
 * SQLite-backed session store for express-session.
 */
const fs = require('fs');
const path = require('path');
const session = require('express-session');
const { db } = require('./db.ts') as import('./db.ts').Module;

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSIONS_DIR = path.join(__dirname, '..', 'data', 'sessions');
const MIGRATION_NAME = 'session_files_to_sqlite_v1';

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`);

/**
 * Parses an expiration timestamp from a session object.
 *
 * @param {Object} sess
 * @param {number} ttlMs
 * @return {number}
 */
function getExpiresAt(sess: any, ttlMs: number) {
  const expires = sess?.cookie?.expires;
  if (expires) {
    const ts = new Date(expires).getTime();
    if (Number.isFinite(ts)) return ts;
  }
  return Date.now() + ttlMs;
}

/**
 * Migrates legacy session JSON files into SQLite once.
 *
 * @return {void}
 */
function migrateLegacySessionFiles() {
  const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(MIGRATION_NAME);
  if (applied) return;

  const upsert = db.prepare(`
    INSERT INTO sessions(sid, sess, expires_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(sid) DO UPDATE SET
      sess = excluded.sess,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `);

  const tx = db.transaction(() => {
    if (fs.existsSync(SESSIONS_DIR)) {
      const files = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        const sid = file.name.replace(/\.json$/i, '');
        const full = path.join(SESSIONS_DIR, file.name);
        try {
          const raw = fs.readFileSync(full, 'utf-8');
          const sess = JSON.parse(raw);
          const now = Date.now();
          upsert.run(sid, JSON.stringify(sess), getExpiresAt(sess, DEFAULT_TTL_MS), now);
        } catch {}
      }
    }
    db.prepare('INSERT INTO migrations(name, applied_at) VALUES (?, ?)').run(
      MIGRATION_NAME,
      Date.now(),
    );
  });

  tx();

  if (fs.existsSync(SESSIONS_DIR)) {
    fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
  }
}

class SQLiteSessionStore extends session.Store {
  declare ttlMs: any;
  declare getStmt: any;
  declare setStmt: any;
  declare destroyStmt: any;
  declare pruneStmt: any;

  /**
   * Creates a SQLite session store.
   *
   * @param {Object} [options]
   * @param {number} [options.ttlMs]
   */
  constructor(options: Record<string, any> = {}) {
    super();
    this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
    this.getStmt = db.prepare('SELECT sess, expires_at AS expiresAt FROM sessions WHERE sid = ?');
    this.setStmt = db.prepare(`
      INSERT INTO sessions(sid, sess, expires_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET
        sess = excluded.sess,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `);
    this.destroyStmt = db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.pruneStmt = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

    migrateLegacySessionFiles();
  }

  /**
   * Reads a session by ID.
   *
   * @param {string} sid
   * @param {(err: Error|null, session?: Object|null) => void} callback
   * @return {void}
   */
  get(sid: string, callback: (err: Error | null, session?: any | null) => void) {
    try {
      const row = this.getStmt.get(sid);
      if (!row) return callback(null, null);
      if (row.expiresAt <= Date.now()) {
        this.destroyStmt.run(sid);
        return callback(null, null);
      }
      return callback(null, JSON.parse(row.sess));
    } catch (error) {
      return callback(error);
    }
  }

  /**
   * Persists a session.
   *
   * @param {string} sid
   * @param {Object} sess
   * @param {(err?: Error|null) => void} callback
   * @return {void}
   */
  set(sid: string, sess: any, callback: (err?: Error | null) => void) {
    try {
      const now = Date.now();
      this.setStmt.run(sid, JSON.stringify(sess), getExpiresAt(sess, this.ttlMs), now);
      this.pruneStmt.run(now);
      return callback?.(null);
    } catch (error) {
      return callback?.(error);
    }
  }

  /**
   * Deletes a session by ID.
   *
   * @param {string} sid
   * @param {(err?: Error|null) => void} callback
   * @return {void}
   */
  destroy(sid: string, callback: (err?: Error | null) => void) {
    try {
      this.destroyStmt.run(sid);
      return callback?.(null);
    } catch (error) {
      return callback?.(error);
    }
  }

  /**
   * Touches a session to update expiration.
   *
   * @param {string} sid
   * @param {Object} sess
   * @param {(err?: Error|null) => void} callback
   * @return {void}
   */
  touch(sid: string, sess: any, callback: (err?: Error | null) => void) {
    return this.set(sid, sess, callback);
  }
}

const publicApi = { SQLiteSessionStore };
module.exports = publicApi;
export type Module = typeof publicApi;
