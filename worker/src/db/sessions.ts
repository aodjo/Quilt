/**
 * Session store.
 *
 * Replaces express-session's SQLite store. The session payload stays JSON in
 * one column, which is why revocation reaches into it with json_extract — the
 * schema has no user_id column to index and adding one is not this migration's
 * call.
 */
import type { SessionData } from '../types';
import { toInt } from './util';

/** Raw sessions row. */
interface SessionRow {
  sess: string;
  expires_at: number;
}

/**
 * Reads one session, dropping it if it has expired.
 *
 * An expired row is deleted on read exactly as the Express store did, so a
 * stale cookie cannot be replayed while the sweeper has not run yet.
 *
 * @param db D1 binding.
 * @param sid Session id.
 * @return Session payload, or null when missing, expired or unparseable.
 */
export async function getSession(db: D1Database, sid: string): Promise<SessionData | null> {
  if (!sid) return null;

  const row = await db
    .prepare('SELECT sess, expires_at FROM sessions WHERE sid = ?')
    .bind(sid)
    .first<SessionRow>();
  if (!row) return null;

  if (toInt(row.expires_at, 0) <= Date.now()) {
    await deleteSession(db, sid);
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(row.sess);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const data = parsed as SessionData;
    if (typeof data.userId !== 'string' || !data.userId) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Writes one session.
 *
 * @param db D1 binding.
 * @param sid Session id.
 * @param data Session payload.
 * @param expiresAt Absolute expiry in epoch milliseconds.
 * @return Nothing.
 */
export async function putSession(
  db: D1Database,
  sid: string,
  data: SessionData,
  expiresAt: number,
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `
      INSERT INTO sessions(sid, sess, expires_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET
        sess = excluded.sess,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `,
    )
    .bind(sid, JSON.stringify(data), expiresAt, now)
    .run();
}

/**
 * Deletes one session.
 *
 * @param db D1 binding.
 * @param sid Session id.
 * @return Nothing.
 */
export async function deleteSession(db: D1Database, sid: string): Promise<void> {
  if (!sid) return;
  await db.prepare('DELETE FROM sessions WHERE sid = ?').bind(sid).run();
}

/**
 * Revokes every session belonging to a user, optionally sparing one.
 *
 * Used when an admin deletes an account, and available to any future action
 * that responds to a compromise: every other device must lose access at once,
 * or a stolen session outlives the remediation. The caller passes its own sid
 * so it is not logged out of the browser it is acting from.
 *
 * @param db D1 binding.
 * @param userId Owner of the sessions.
 * @param exceptSid Session id to keep, if any.
 * @return Number of sessions revoked.
 */
export async function deleteUserSessions(
  db: D1Database,
  userId: string,
  exceptSid?: string | null,
): Promise<number> {
  if (!userId) return 0;
  const keep = exceptSid ?? null;
  const result = await db
    .prepare(
      `
      DELETE FROM sessions
      WHERE json_extract(sess, '$.userId') = ?
        AND (? IS NULL OR sid <> ?)
    `,
    )
    .bind(userId, keep, keep)
    .run();
  return toInt(result.meta?.changes, 0);
}

/**
 * Deletes every session that has already expired.
 *
 * Indexed on expires_at, so this stays cheap enough to call opportunistically.
 *
 * @param db D1 binding.
 * @return Number of sessions removed.
 */
export async function pruneExpiredSessions(db: D1Database): Promise<number> {
  const result = await db
    .prepare('DELETE FROM sessions WHERE expires_at <= ?')
    .bind(Date.now())
    .run();
  return toInt(result.meta?.changes, 0);
}
