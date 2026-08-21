/**
 * User accessors.
 *
 * Every lookup here is a point lookup or an indexed scan. The Express original
 * read the whole users table into a JS object for a lookup by id and rewrote
 * every row to change one field; on D1 that is both slow and, past a few
 * hundred users, impossible.
 */
import type { User } from '../types';
import { buildAssignments, likeContains, toBool, toInt } from './util';

/** Raw users row as D1 returns it. */
interface UserRow {
  id: string;
  username: string;
  password_hash: string | null;
  must_change_password: number;
  name: string | null;
  profile_image: string | null;
  email: string | null;
  email_verified: number;
  google_sub: string | null;
  created_at: number;
  updated_at: number;
}

/** Column list shared by every SELECT so the row shape can never drift. */
const USER_COLUMNS = `
  id,
  username,
  password_hash,
  must_change_password,
  name,
  profile_image,
  email,
  email_verified,
  google_sub,
  created_at,
  updated_at
`;

/** Patch key to column name, the single place the mapping is written down. */
const USER_COLUMNS_BY_FIELD: Record<keyof User, string> = {
  id: 'id',
  username: 'username',
  passwordHash: 'password_hash',
  mustChangePassword: 'must_change_password',
  name: 'name',
  profileImage: 'profile_image',
  email: 'email',
  emailVerified: 'email_verified',
  googleSub: 'google_sub',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

/**
 * Maps one users row to the application shape.
 *
 * @param row Raw D1 row.
 * @return Domain user.
 */
export function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash ?? null,
    mustChangePassword: toBool(row.must_change_password),
    name: row.name ?? '',
    profileImage: row.profile_image ?? '',
    email: row.email ?? null,
    emailVerified: toBool(row.email_verified),
    googleSub: row.google_sub ?? null,
    createdAt: toInt(row.created_at, 0),
    updatedAt: toInt(row.updated_at, 0),
  };
}

/**
 * Reads one user by primary key.
 *
 * @param db D1 binding.
 * @param id User id.
 * @return The user, or null when no such row exists.
 */
export async function getUserById(db: D1Database, id: string): Promise<User | null> {
  if (!id) return null;
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`)
    .bind(id)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

/**
 * Reads one user by username, case-insensitively.
 *
 * The predicate is written as `LOWER(username) = LOWER(?)` on purpose: it
 * matches the expression of `idx_users_username_unique` so the lookup uses that
 * index, and it keeps both sides on SQLite's ASCII-only case folding. Lowering
 * the argument in JS instead would silently miss rows whose username contains
 * non-ASCII uppercase letters, because JS and SQLite fold those differently.
 *
 * @param db D1 binding.
 * @param username Username to look up.
 * @return The user, or null.
 */
export async function getUserByUsername(db: D1Database, username: string): Promise<User | null> {
  if (!username) return null;
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE LOWER(username) = LOWER(?)`)
    .bind(username)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

/**
 * Reads one user by their stable Google account id.
 *
 * This is the primary match for a returning SSO user; email is only ever used
 * to link, and only when Google reports it verified.
 *
 * @param db D1 binding.
 * @param sub Google `sub` claim.
 * @return The user, or null.
 */
export async function getUserByGoogleSub(db: D1Database, sub: string): Promise<User | null> {
  if (!sub) return null;
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE google_sub = ?`)
    .bind(sub)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

/**
 * Reads one user by email, case-insensitively.
 *
 * Matches the expression of the partial unique index on `LOWER(email)`.
 *
 * @param db D1 binding.
 * @param email Email address.
 * @return The user, or null.
 */
export async function getUserByEmail(db: D1Database, email: string): Promise<User | null> {
  if (!email) return null;
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE email IS NOT NULL AND LOWER(email) = LOWER(?)`)
    .bind(email)
    .first<UserRow>();
  return row ? rowToUser(row) : null;
}

/**
 * Lists every user, oldest first.
 *
 * Admin screens only. Ordinary request paths must look users up by id or
 * username — this is the one accessor that is allowed to read the whole table,
 * and only because the admin console genuinely renders all of it.
 *
 * @param db D1 binding.
 * @return All users ordered by creation time.
 */
export async function listUsers(db: D1Database): Promise<User[]> {
  const { results } = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY created_at ASC, id ASC`)
    .all<UserRow>();
  return results.map(rowToUser);
}

/**
 * Searches users by username or display name.
 *
 * Filtering happens in SQL. LIKE is case-insensitive for ASCII, which is what
 * the Express version got from lowercasing both sides in JS. The pattern is
 * capped at D1's 50-byte limit by `likeContains`, so a very long query is
 * narrowed to its first characters rather than rejected.
 *
 * @param db D1 binding.
 * @param query Raw search text; empty returns no rows.
 * @param limit Maximum rows to return.
 * @return Matching users, oldest first.
 */
export async function searchUsers(db: D1Database, query: string, limit = 10): Promise<User[]> {
  const trimmed = (query || '').trim();
  if (!trimmed) return [];

  const pattern = likeContains(trimmed);
  const safeLimit = Math.max(1, Math.min(toInt(limit, 10), 100));
  const { results } = await db
    .prepare(`
      SELECT ${USER_COLUMNS}
      FROM users
      WHERE username LIKE ? ESCAPE '\\'
         OR (name IS NOT NULL AND name LIKE ? ESCAPE '\\')
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `)
    .bind(pattern, pattern, safeLimit)
    .all<UserRow>();
  return results.map(rowToUser);
}

/**
 * Counts users without reading them.
 *
 * @param db D1 binding.
 * @return Number of user rows.
 */
export async function countUsers(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM users').first<{ count: number }>();
  return toInt(row?.count, 0);
}

/**
 * Inserts one user.
 *
 * Deliberately a plain INSERT: the unique indexes on `LOWER(username)`,
 * `google_sub` and `LOWER(email)` are the last line of defence against two
 * concurrent sign-ups claiming the same identity, and an upsert would quietly
 * overwrite the winner instead of failing.
 *
 * @param db D1 binding.
 * @param user Complete user row.
 * @return Nothing.
 */
export async function insertUser(db: D1Database, user: User): Promise<void> {
  await db
    .prepare(`
      INSERT INTO users(
        id, username, password_hash, must_change_password, name, profile_image,
        email, email_verified, google_sub, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      user.id,
      user.username,
      user.passwordHash,
      user.mustChangePassword ? 1 : 0,
      user.name ?? '',
      user.profileImage ?? '',
      user.email ?? null,
      user.emailVerified ? 1 : 0,
      user.googleSub ?? null,
      user.createdAt,
      user.updatedAt,
    )
    .run();
}

/**
 * Updates only the given columns of one user row.
 *
 * `updated_at` is refreshed automatically unless the caller passes its own
 * value, so no caller can forget it. `id` is never writable.
 *
 * @param db D1 binding.
 * @param id User id.
 * @param fields Partial patch; absent keys are left untouched.
 * @return Nothing.
 */
export async function updateUser(db: D1Database, id: string, fields: Partial<User>): Promise<void> {
  const patch: Partial<User> = { ...fields };
  if (patch.updatedAt === undefined) patch.updatedAt = Date.now();

  const { sql, values } = buildAssignments(
    patch as Record<string, unknown>,
    USER_COLUMNS_BY_FIELD,
    ['id'],
  );
  if (!sql) return;

  await db.prepare(`UPDATE users SET ${sql} WHERE id = ?`).bind(...values, id).run();
}

/**
 * Deletes one user.
 *
 * Foreign keys do the rest: team memberships and favorites cascade away, while
 * owned teams, authored invites and owned pages keep existing with a null
 * reference (ON DELETE SET NULL) rather than being destroyed.
 *
 * @param db D1 binding.
 * @param id User id.
 * @return Nothing.
 */
export async function deleteUser(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
}
