/**
 * Authentication gate for /api/*.
 *
 * Ports server/middleware/auth.js. Two properties from that file are
 * load-bearing and are preserved exactly:
 *
 *   - A user row that has since been deleted invalidates the session on the
 *     spot, which is how an admin removing an account revokes it everywhere.
 *   - mustChangePassword is enforced HERE, on the server. The Express version
 *     originally enforced it only in React, so a client that never ran the app
 *     — curl, a script, anything — walked straight past the default-credential
 *     screen. Client-side enforcement of a credential rule is decoration.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';
import type { AppEnv, User } from '../types';
import { getUserById } from '../db/users';
import { readSession, endSession } from '../lib/session';

/** Username that identifies the single default admin. */
export const DEFAULT_ADMIN_USERNAME = 'admin';

/**
 * Whether a user is the default admin.
 *
 * A username comparison, not a role column. That is the convention the client
 * also uses (client/src/App.tsx routes on it), so it is kept rather than
 * silently diverging.
 *
 * @param user User to test.
 * @return True for the default admin.
 */
export function isDefaultAdmin(user: User | null | undefined): boolean {
  return String(user?.username ?? '').toLowerCase() === DEFAULT_ADMIN_USERNAME;
}

/**
 * Rejects unauthenticated requests and attaches the caller to the context.
 *
 * @param c Hono context.
 * @param next Downstream handler.
 * @return The downstream response, or 401/403.
 */
export async function requireAuth(c: Context<AppEnv>, next: Next) {
  const t = c.get('t');
  const session = await readSession(c);
  if (!session) {
    return c.json({ error: t('errors.unauthorized') }, 401);
  }

  const user = await getUserById(c.env.DB, session.data.userId);
  if (!user) {
    // The account is gone; the session must not outlive it.
    await endSession(c, session.sid);
    return c.json({ error: t('errors.unauthorized') }, 401);
  }

  if (user.mustChangePassword) {
    // Read from the user row rather than the session copy, so an admin reset
    // takes effect on the victim's next request instead of when they next log
    // in. The flag is echoed so the client can route to the change screen.
    return c.json({ error: t('auth.passwordChangeRequired'), mustChangePassword: true }, 403);
  }

  c.set('sessionId', session.sid);
  c.set('userId', user.id);
  c.set('user', user);
  return next();
}

/**
 * Attaches the caller when there is one, without requiring it.
 *
 * Used by the routes under /api/auth that must work both signed in and signed
 * out, and by those that stay reachable while mustChangePassword is set.
 *
 * @return Hono middleware.
 */
export function attachUser(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await readSession(c);
    if (session) {
      const user = await getUserById(c.env.DB, session.data.userId);
      if (user) {
        c.set('sessionId', session.sid);
        c.set('userId', user.id);
        c.set('user', user);
      }
    }
    return next();
  };
}

/**
 * Resolves the caller, requiring that they are the default admin.
 *
 * Returns the response to send when the caller is not an admin, so handlers
 * can `const gate = await requireDefaultAdmin(c); if (gate) return gate;`
 * and keep their happy path unindented — matching how the Express version
 * read.
 *
 * @param c Hono context.
 * @return A 401/403 response when the caller is not the admin, else null.
 */
export async function requireDefaultAdmin(c: Context<AppEnv>): Promise<Response | null> {
  const t = c.get('t');
  const user = c.get('user');
  if (!user) return c.json({ error: t('errors.unauthorized') }, 401);
  if (!isDefaultAdmin(user)) return c.json({ error: t('errors.forbidden') }, 403);
  return null;
}
