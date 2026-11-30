/**
 * Authentication gate for /api/*.
 *
 * Ports server/middleware/auth.js. One property from that file is load-bearing
 * and is preserved exactly: a user row that has since been deleted invalidates
 * the session on the spot, which is how an admin removing an account revokes it
 * everywhere.
 *
 * The mustChangePassword gate that used to live here is gone with the passwords
 * it guarded. Sign-in is Google-only, so there is no default credential to force
 * anyone off.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';
import type { AppEnv, User } from '../types';
import { getUserById } from '../db/users';
import { readSession, endSession } from '../lib/session';
import { getSsoConfig } from '../db/config';
import { isBlockedIdentity } from '../lib/access-policy';
import { authorizeLinkVisitor } from '../lib/link-visitor';

/**
 * Whether a user is the administrator.
 *
 * Matched against the ADMIN_EMAIL secret rather than a username or a role
 * column. With Google-only sign-in the email is the one identifier the operator
 * controls before the account exists, so it is the only thing that can safely
 * designate an admin at first boot — a username could be claimed by whoever
 * signs in first.
 *
 * Requires a Google-verified email. An unverified one is a claim, not a fact,
 * and admitting it here would let anyone who can set a profile field become the
 * administrator.
 *
 * @param user User to test.
 * @param adminEmail The configured administrator address.
 * @return True when this user administers the deployment.
 */
export function isDefaultAdmin(
  user: User | null | undefined,
  adminEmail: string | undefined,
): boolean {
  const configured = (adminEmail ?? '').trim().toLowerCase();
  if (!configured) return false;
  if (!user?.emailVerified) return false;
  return String(user.email ?? '').toLowerCase() === configured;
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
    const visitor = await authorizeLinkVisitor(c);
    if (visitor) {
      c.set('userId', visitor.id);
      c.set('user', visitor);
      return next();
    }
    return c.json({ error: t('errors.unauthorized') }, 401);
  }

  const user = await getUserById(c.env.DB, session.data.userId);
  if (!user || isBlockedIdentity(user, await getSsoConfig(c.env.DB), c.env.ADMIN_EMAIL)) {
    // Deleted or blocked accounts must not retain a working session.
    await endSession(c, session.sid);
    return c.json({ error: t('errors.unauthorized') }, 401);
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
 * out — the sign-in flow itself, and the branding the login page renders.
 *
 * @return Hono middleware.
 */
export function attachUser(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await readSession(c);
    if (session) {
      const user = await getUserById(c.env.DB, session.data.userId);
      if (user && !isBlockedIdentity(user, await getSsoConfig(c.env.DB), c.env.ADMIN_EMAIL)) {
        c.set('sessionId', session.sid);
        c.set('userId', user.id);
        c.set('user', user);
      } else {
        await endSession(c, session.sid);
      }
    }
    return next();
  };
}

/**
 * Resolves the caller, requiring that they are the administrator.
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
  if (!isDefaultAdmin(user, c.env.ADMIN_EMAIL))
    return c.json({ error: t('errors.forbidden') }, 403);
  return null;
}
