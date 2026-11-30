/**
 * Short-lived OAuth authorization state (state token + PKCE verifier).
 *
 * A state may be redeemed exactly once, which is what makes replaying a
 * captured callback URL useless. On D1 that single-use guarantee cannot be a
 * read-then-delete pair — two concurrent callbacks would both read before
 * either deleted — so the consume is one `DELETE ... RETURNING`.
 */
import { toInt } from './util';

/** Default lifetime of an authorization request. */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** What the callback needs back to finish the exchange. */
export interface OAuthStateRecord {
  codeVerifier: string;
  redirectPath: string;
}

/**
 * Stores one pending authorization request.
 *
 * @param db D1 binding.
 * @param state Opaque state token sent to Google.
 * @param verifier PKCE code verifier for the eventual token exchange.
 * @param redirectPath In-app path to return the user to; must be app-relative.
 * @param ttlMs Lifetime in milliseconds.
 * @return Nothing.
 */
export async function putOAuthState(
  db: D1Database,
  state: string,
  verifier: string,
  redirectPath: string,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<void> {
  const now = Date.now();
  const lifetime = toInt(ttlMs, DEFAULT_TTL_MS);
  await db
    .prepare(
      `
      INSERT INTO oauth_states(state, code_verifier, redirect_path, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `,
    )
    .bind(
      state,
      verifier,
      redirectPath || '/',
      now,
      now + (lifetime > 0 ? lifetime : DEFAULT_TTL_MS),
    )
    .run();
}

/**
 * Redeems one authorization request, atomically and exactly once.
 *
 * The delete and the read are the same statement, so a replayed callback finds
 * nothing. An expired row is not returned (and is removed by the same delete).
 *
 * @param db D1 binding.
 * @param state State token from the callback.
 * @return The PKCE verifier and redirect path, or null when unknown/expired/used.
 */
export async function consumeOAuthState(
  db: D1Database,
  state: string,
): Promise<OAuthStateRecord | null> {
  if (!state) return null;
  const row = await db
    .prepare(
      `
      DELETE FROM oauth_states
      WHERE state = ?
      RETURNING code_verifier, redirect_path, expires_at
    `,
    )
    .bind(state)
    .first<{ code_verifier: string; redirect_path: string; expires_at: number }>();
  if (!row) return null;
  if (toInt(row.expires_at, 0) <= Date.now()) return null;

  return {
    codeVerifier: row.code_verifier,
    redirectPath: row.redirect_path || '/',
  };
}

/**
 * Deletes every authorization request that has already expired.
 *
 * @param db D1 binding.
 * @return Number of rows removed.
 */
export async function pruneOAuthStates(db: D1Database): Promise<number> {
  const result = await db
    .prepare('DELETE FROM oauth_states WHERE expires_at <= ?')
    .bind(Date.now())
    .run();
  return toInt(result.meta?.changes, 0);
}
