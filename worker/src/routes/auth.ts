/**
 * Authentication and administration routes.
 *
 * Ports server/routes/auth.js, and adds Google sign-in.
 *
 * This router is mounted BEFORE the global requireAuth gate, exactly as it was
 * in Express, so nothing here is authenticated for free — every handler that
 * needs a caller says so. One rule that was hard-won in the Express version is
 * preserved and must not be relaxed: every /admin/* handler calls
 * requireDefaultAdmin as its first statement.
 *
 * Only the selected login provider can issue new browser sessions.
 */
import { versionPattern } from '../lib/server-update';
import { hashPassword, matchesPassword, savePassword, validPassword } from '../lib/local-password';
import { googleClient, googleClientSummary, sealGoogleClient } from '../lib/google-credentials';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { nanoid } from 'nanoid';
import type { AppEnv, LoginBranding, SsoConfig, User } from '../types';
import {
  getUserById,
  getUserByUsername,
  getUserByGoogleSub,
  getUserByEmail,
  listUsers,
  insertUser,
  updateUser,
  deleteUser,
} from '../db/users';
import { getTeam, listTeamsForUser, insertTeam, deleteTeam, addMember } from '../db/teams';
import {
  getAiKey,
  listAiProviders,
  setAiKey,
  deleteAiKey,
  getLoginBranding,
  setLoginBranding,
  initializeLogin,
  needsLoginSetup,
  getLoginSsoConfig,
  getSsoConfig,
  setSsoConfig,
} from '../db/config';
import { deleteUserSessions } from '../db/sessions';
import { putOAuthState, consumeOAuthState } from '../db/oauth';
import { attachUser, requireDefaultAdmin, isDefaultAdmin } from '../middleware/auth';
import {
  startSession,
  readSession,
  readBrowserAccountSessions,
  switchBrowserAccount,
  logoutBrowserAccount,
  logoutAllBrowserAccounts,
} from '../lib/session';
import { isBlockedIdentity, normalizeAccessEntries } from '../lib/access-policy';
import { defaultWorkspace, listWorkspaces, workspaceRole } from '../db/workspaces';
import {
  isGoogleConfigured,
  publicOrigin,
  callbackUrl,
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  exchangeCode,
  resolveGoogleAccount,
  OAUTH_STATE_TTL_MS,
} from '../lib/google-oauth';

/** AI providers whose keys the admin screen manages. */
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];

/** Fallback branding, mirroring server/routes/auth.js. */
const DEFAULT_LOGIN_BRANDING: LoginBranding = { logo: '', title: 'Quilt', description: '' };

export const authRouter = new Hono<AppEnv>();

// Resolves the caller when there is one. Individual handlers decide whether
// one is required; this only makes it available.
authRouter.use('*', attachUser());

// ── Helpers ──

/**
 * Reads a JSON body, treating a malformed one as an empty object.
 *
 * Kept as a helper because inlining `.catch(() => ({}))` widens the result to
 * `T | {}` and every field access then needs a cast.
 *
 * @param c Hono context.
 * @return The parsed body, or {} when the body is absent or not JSON.
 */
async function readJson<T>(c: { req: { json<U>(): Promise<U> } }): Promise<Partial<T>> {
  try {
    return (await c.req.json<T>()) ?? {};
  } catch {
    return {};
  }
}

/** Strips secrets before a user object is sent to a client. */
function sanitizeUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    name: user.name || '',
    profileImage: user.profileImage || '',
    email: user.email,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

/** User shape for the admin table, which additionally shows account state. */
function toAdminUser(user: User, adminEmail: string | undefined) {
  return {
    id: user.id,
    username: user.username,
    name: user.name || '',
    profileImage: user.profileImage || '',
    email: user.email || '',
    /** False until this person has actually signed in with Google. */
    activated: Boolean(user.googleSub),
    createdAt: user.createdAt || 0,
    updatedAt: user.updatedAt || 0,
    isDefaultAdmin: isDefaultAdmin(user, adminEmail),
  };
}

/** Masks an API key for display; the full value never leaves the server. */
function maskKey(key: string): string {
  if (!key || key.length < 8) return key ? '***' : '';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/** Accepts only an uploaded path or an absolute http(s) URL as a logo. */
function isLogoImageUrl(value: string): boolean {
  return /^\/uploads\/|^https?:\/\//i.test(value.trim());
}

/** Clamps and defaults branding input; the login page renders this unauthenticated. */
function sanitizeLoginBranding(value: unknown): LoginBranding {
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<
    string,
    unknown
  >;
  const rawLogo = String(raw.logo ?? '').trim();
  return {
    logo: isLogoImageUrl(rawLogo) ? rawLogo.slice(0, 512) : DEFAULT_LOGIN_BRANDING.logo,
    title:
      String(raw.title ?? '')
        .trim()
        .slice(0, 60) || DEFAULT_LOGIN_BRANDING.title,
    description: String(raw.description ?? '')
      .trim()
      .slice(0, 160),
  };
}

/**
 * Derives a free username from an email address.
 *
 * Only used when an admin invites someone: their real username is settled the
 * same way as any Google sign-up, from the address they were invited at.
 *
 * @param db D1 binding.
 * @param email The invited address.
 * @return An unused username.
 */
async function usernameFromEmail(db: D1Database, email: string): Promise<string> {
  const base =
    (email.split('@')[0] ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 20) || 'user';

  if (!(await getUserByUsername(db, base))) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}${n}`;
    if (!(await getUserByUsername(db, candidate))) return candidate;
  }
  return `${base}_${nanoid(6)}`;
}

// ── Session-bearing routes ──

/** GET /api/auth/me — who the caller is, or null. Never 401s. */
authRouter.get('/me', async (c) => {
  const user = c.get('user');
  if (!user) return c.json({ user: null });
  return c.json({ user: sanitizeUser(user), isAdmin: isDefaultAdmin(user, c.env.ADMIN_EMAIL) });
});

/** GET /api/auth/login-branding — read by the login screen before sign-in. */
authRouter.get('/login-branding', async (c) => {
  const branding = await getLoginBranding(c.env.DB);
  return c.json({ branding: sanitizeLoginBranding(branding) });
});

/**
 * GET /api/auth/sso-status
 *
 * True only when the secrets exist and the deployment has SSO enabled, so the login page
 * never renders a button that leads nowhere.
 *
 * Returns the client id alongside it, which the browser needs to ask Google for
 * a Drive app-folder token by itself. That request deliberately does not go
 * through the Worker: the Drive scope is the one that could read a user's vault
 * key, and a token carrying it must never pass through the server. A client id
 * is not a secret — it is visible in every authorize URL — so publishing it here
 * costs nothing and keeps the scope where it belongs.
 */
authRouter.get('/sso-status', async (c) => {
  const config = await getLoginSsoConfig(c.env);
  c.header('Cache-Control', 'no-store');
  if (config.mode === 'local') return c.json({ google: false, clientId: '', local: true });
  const { bindings } = await googleClient(c.env);
  const enabled = config.enabled && isGoogleConfigured(bindings);
  if (!enabled && await needsLoginSetup(c.env)) {
    return c.json({
      google: false, clientId: '', setup: true, callbackUrl: callbackUrl(c.env, c.req.url),
      adminEmailConfigured: Boolean(c.env.ADMIN_EMAIL?.trim()),
      setupClientId: isGoogleConfigured(c.env) ? c.env.GOOGLE_CLIENT_ID : undefined,
    });
  }
  return c.json({ google: enabled, clientId: enabled ? bindings.GOOGLE_CLIENT_ID : '' });
});

/** POST /api/auth/logout */
authRouter.post('/logout', async (c) => {
  const session = await readSession(c);
  if (session) await logoutBrowserAccount(c, session.data.userId);
  return c.json({ success: true });
});

/** Browser account tokens are never returned to JavaScript. */
authRouter.get('/accounts', async (c) => {
  c.header('Cache-Control', 'no-store');
  const current = await readSession(c),
    accounts = [];
  for (const account of await readBrowserAccountSessions(c))
    accounts.push({
      user: sanitizeUser(account.user),
      active: account.user.id === current?.data.userId,
      workspaces: await listWorkspaces(c.env.DB, account.user.id),
    });
  const config = await getLoginSsoConfig(c.env);
  if (config.mode === 'local') return c.json({ accounts, canAddAccount: true, local: true });
  return c.json({ accounts, canAddAccount: config.enabled && isGoogleConfigured((await googleClient(c.env)).bindings) });
});

function foreignAccountAction(c: {
  req: { header(name: string): string | undefined; url: string };
  env: AppEnv['Bindings'];
}) {
  const origin = c.req.header('Origin');
  return Boolean(origin && origin !== publicOrigin(c.env, c.req.url));
}

// Only the first successful submission initializes the installation.
authRouter.post('/setup', async (c) => {
  const body = await readJson<{ email: unknown; mode: unknown; password: unknown; google: unknown }>(c);
  const t = c.get('t');
  if (foreignAccountAction(c) || !await needsLoginSetup(c.env))
    return c.json({ error: t('auth.setupDenied') }, 403);
  const preset = c.env.ADMIN_EMAIL?.trim().toLowerCase();
  let email: string | undefined;
  try {
    [email] = normalizeAccessEntries([body.email ?? preset], 'email');
  } catch {
    return c.json({ error: t('auth.emailRequired') }, 400);
  }
  if (!email || (preset && email !== preset))
    return c.json({ error: t('auth.emailRequired') }, 400);
  const local = body.mode === 'local';
  if (!local && body.mode !== 'google') return c.json({ error: t('errors.forbidden') }, 400);
  const hash = local && validPassword(body.password) ? await hashPassword(body.password) : undefined;
  const sealed = !local ? await sealGoogleClient(c.env, body.google) : null;
  const useEnvironment = body.google === undefined && isGoogleConfigured(c.env);
  if (local ? !hash : !sealed && !useEnvironment)
    return c.json({ error: t(local ? 'auth.passwordLength' : 'auth.invalidOAuth') }, 400);
  if (!await initializeLogin(c.env, email, sealed ?? undefined, hash))
    return c.json({ error: t('auth.setupDenied') }, 409);
  return c.json({ success: true });
});

authRouter.post('/login', async (c) => {
  const db = c.env.DB, t = c.get('t');
  const policy = await getSsoConfig(db);
  if (foreignAccountAction(c) || policy.mode !== 'local')
    return c.json({ error: t('errors.forbidden') }, 403);
  const body = await readJson<{ email: unknown; password: unknown; newPassword: unknown }>(c);
  if (typeof body.email !== 'string' || typeof body.password !== 'string' || body.password.length > 256)
    return c.json({ error: t('auth.invalidLogin') }, 401);
  const user = await getUserByEmail(db, body.email.trim().toLowerCase());
  const now = Date.now(), cutoff = now - 15 * 60_000;
  // Reserve a verification attempt atomically before running the expensive hash.
  const record = user && await db.prepare(`UPDATE local_passwords
    SET attempts=CASE WHEN window_start < ? THEN 1 ELSE attempts+1 END,
        window_start=CASE WHEN window_start < ? THEN ? ELSE window_start END
    WHERE user_id=? AND (attempts<10 OR window_start < ?) RETURNING password_hash,temporary`)
    .bind(cutoff, cutoff, now, user.id, cutoff).first<{ password_hash: string; temporary: number }>();
  const verified = await matchesPassword(body.password, record?.password_hash);
  if (!user || !record || !verified ||
      isBlockedIdentity(user, policy, c.env.ADMIN_EMAIL))
    return c.json({ error: t('auth.invalidLogin') }, 401);
  if (record.temporary && body.newPassword === undefined)
    return c.json({ changeRequired: true });
  const changing = body.newPassword !== undefined;
  if (changing && (!validPassword(body.newPassword) || body.password === body.newPassword))
    return c.json({ error: t('auth.passwordLength') }, 400);
  const hash = changing ? await hashPassword(body.newPassword as string) : record.password_hash;
  const saved = await db.prepare(`UPDATE local_passwords SET attempts=0,window_start=0,
    password_hash=?,temporary=0 WHERE user_id=? AND password_hash=? RETURNING user_id`)
    .bind(hash, user.id, record.password_hash).first();
  if (!saved || (await getSsoConfig(db)).mode !== 'local')
    return c.json({ error: t('auth.invalidLogin') }, 401);
  if (changing) await deleteUserSessions(db, user.id);
  await startSession(c, { userId: user.id, locale: c.get('locale'), createdAt: Date.now() });
  return c.json({ success: true });
});

authRouter.put('/admin/users/:userId/password', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const db = c.env.DB, t = c.get('t');
  const target = await getUserById(db, c.req.param('userId'));
  if (!target || target.id === c.get('userId') || foreignAccountAction(c) ||
      (await getSsoConfig(db)).mode !== 'local') return c.json({ error: t('errors.forbidden') }, 403);
  const { password } = await readJson<{ password: unknown }>(c);
  if (!validPassword(password)) return c.json({ error: t('auth.passwordLength') }, 400);
  await db.batch([
    savePassword(db, target.id, await hashPassword(password), true),
    db.prepare("DELETE FROM sessions WHERE json_extract(sess,'$.userId')=?").bind(target.id),
  ]);
  return c.json({ success: true });
});

authRouter.post('/accounts/switch', async (c) => {
  if (foreignAccountAction(c)) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const body = await readJson<{ userId?: unknown; workspaceId?: unknown }>(c);
  if (typeof body.userId !== 'string')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if (!(await readBrowserAccountSessions(c)).some((a) => a.user.id === body.userId))
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if (
    body.workspaceId !== undefined &&
    (typeof body.workspaceId !== 'string' ||
      !(await workspaceRole(c.env.DB, body.workspaceId, body.userId)))
  )
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if (!(await switchBrowserAccount(c, body.userId)))
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  c.header('Cache-Control', 'no-store');
  return c.json({ success: true });
});

authRouter.post('/accounts/logout', async (c) => {
  if (foreignAccountAction(c)) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const body = await readJson<{ userId?: unknown }>(c);
  if (
    typeof body.userId !== 'string' ||
    !(await readBrowserAccountSessions(c)).some((a) => a.user.id === body.userId)
  )
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  await logoutBrowserAccount(c, body.userId);
  return c.json({ success: true });
});

authRouter.post('/logout-all', async (c) => {
  if (foreignAccountAction(c)) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  await logoutAllBrowserAccounts(c);
  deleteCookie(c, 'quilt.oauth-state', {
    path: '/api/auth/google',
    secure: publicOrigin(c.env, c.req.url).startsWith('https://'),
  });
  return c.json({ success: true });
});

/** PUT /api/auth/profile — editable username, display name and avatar. */
authRouter.put('/profile', async (c) => {
  const t = c.get('t');
  try {
    const user = c.get('user');
    if (!user) return c.json({ error: t('errors.unauthorized') }, 401);
    const body = await readJson<{ username?: unknown; name?: unknown; profileImage?: unknown }>(c);
    const patch: Partial<User> = {};
    if (body.username !== undefined) {
      if (typeof body.username !== 'string')
        return c.json({ error: t('auth.usernameInvalid') }, 400);
      const username = body.username.trim().toLowerCase();
      if (username !== user.username) {
        if (!/^[a-z0-9._-]{3,32}$/.test(username))
          return c.json({ error: t('auth.usernameInvalid') }, 400);
        if (username === 'admin' && !isDefaultAdmin(user, c.env.ADMIN_EMAIL))
          return c.json({ error: t('auth.usernameReserved') }, 409);
        const existing = await getUserByUsername(c.env.DB, username);
        if (existing && existing.id !== user.id)
          return c.json({ error: t('auth.usernameTaken') }, 409);
        patch.username = username;
      }
    }
    if (typeof body.name === 'string') patch.name = body.name.trim();
    if (typeof body.profileImage === 'string') patch.profileImage = body.profileImage;
    try {
      await updateUser(c.env.DB, user.id, patch);
    } catch (error) {
      // The unique index also guards two concurrent requests claiming one ID.
      if (patch.username) {
        const existing = await getUserByUsername(c.env.DB, patch.username);
        if (existing && existing.id !== user.id)
          return c.json({ error: t('auth.usernameTaken') }, 409);
      }
      throw error;
    }

    const updated = await getUserById(c.env.DB, user.id);
    return c.json({ user: sanitizeUser(updated ?? user) });
  } catch (error) {
    console.error('Update profile error:', error);
    return c.json({ error: t('auth.profileUpdateFailed') }, 500);
  }
});

// ── Google sign-in ──

/** Where the callback sends the browser when something goes wrong. */
function ssoFailureRedirect(origin: string, code: string): Response {
  const url = new URL('/login', origin);
  url.searchParams.set('sso_error', code);
  return Response.redirect(url.toString(), 302);
}

/** GET /api/auth/google — starts the flow. */
authRouter.get('/google', async (c) => {
  const t = c.get('t');
  const config = await getLoginSsoConfig(c.env);
  const { bindings } = await googleClient(c.env);
  if (!isGoogleConfigured(bindings) || !config.enabled) {
    return c.json({ error: t('auth.ssoDisabled') }, 400);
  }

  // Only an app-relative path is ever stored, so the callback cannot be talked
  // into redirecting to another origin.
  const requested = c.req.query('redirect') ?? '/';
  const redirectPath = requested.startsWith('/') && !requested.startsWith('//') ? requested : '/';

  const state = createState();
  setCookie(c, 'quilt.oauth-state', state, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: publicOrigin(c.env, c.req.url).startsWith('https://'),
    path: '/api/auth/google',
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
  });
  const { verifier, challenge } = await createPkcePair();
  await putOAuthState(c.env.DB, state, verifier, redirectPath, OAUTH_STATE_TTL_MS);

  return c.redirect(buildAuthorizeUrl(bindings, c.req.url, state, challenge), 302);
});

/** GET /api/auth/google/callback — completes the flow and issues a session. */
authRouter.get('/google/callback', async (c) => {
  const origin = publicOrigin(c.env, c.req.url);
  const expectedState = getCookie(c, 'quilt.oauth-state');
  deleteCookie(c, 'quilt.oauth-state', {
    path: '/api/auth/google',
    secure: origin.startsWith('https://'),
  });
  try {
    const config = await getSsoConfig(c.env.DB, c.env.SSO_ALLOWED_DOMAINS);
    const { bindings } = await googleClient(c.env);
    if (!isGoogleConfigured(bindings) || !config.enabled) {
      return ssoFailureRedirect(origin, 'disabled');
    }

    if (c.req.query('error')) return ssoFailureRedirect(origin, 'failed');

    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state || state !== expectedState) return ssoFailureRedirect(origin, 'failed');

    // Single use: a replayed callback URL finds nothing here.
    const pending = await consumeOAuthState(c.env.DB, state);
    if (!pending) return ssoFailureRedirect(origin, 'failed');

    const identity = await exchangeCode(bindings, c.req.url, code, pending.codeVerifier);
    if (!identity) return ssoFailureRedirect(origin, 'failed');

    const resolution = await resolveGoogleAccount(
      identity,
      config,
      '',
      {
        byGoogleSub: (sub) => getUserByGoogleSub(c.env.DB, sub),
        byEmail: (email) => getUserByEmail(c.env.DB, email),
        usernameTaken: async (name) => Boolean(await getUserByUsername(c.env.DB, name)),
      },
      c.env.ADMIN_EMAIL,
    );

    let user: User;
    if (resolution.kind === 'rejected') {
      return ssoFailureRedirect(origin, resolution.reason);
    }

    if (resolution.kind === 'existing') {
      user = resolution.user;
      if (resolution.link) {
        await updateUser(c.env.DB, user.id, {
          googleSub: identity.sub,
          email: identity.email,
          emailVerified: true,
          ...(user.profileImage ? {} : { profileImage: identity.picture }),
        });
      }
    } else {
      const now = Date.now();
      user = {
        id: `u_${nanoid(12)}`,
        username: resolution.username,
        name: identity.name || resolution.username,
        profileImage: identity.picture || '',
        email: identity.email,
        emailVerified: true,
        googleSub: identity.sub,
        createdAt: now,
        updatedAt: now,
      };
      await insertUser(c.env.DB, user);
    }

    await startSession(c, {
      userId: user.id,
      locale: c.get('locale'),
      createdAt: Date.now(),
    });

    return c.redirect(new URL(pending.redirectPath, origin).toString(), 302);
  } catch (error) {
    console.error('Google callback error:', error);
    return ssoFailureRedirect(origin, 'failed');
  }
});

// ── Admin ──

authRouter.on(['GET', 'POST'], '/admin/server-update', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  c.header('Cache-Control', 'private, no-store');
  const updates = c.env.SERVER_UPDATES;
  if (!updates) return c.json({ phase: 'disabled' });
  if (c.req.method === 'GET') return c.json(await updates.check(c.req.query('background') === '1'));
  if (c.req.header('Origin') !== publicOrigin(c.env, c.req.url))
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const { version } = await readJson<{ version?: unknown }>(c);
  if (typeof version !== 'string' || !versionPattern.test(version))
    return c.json({ error: 'Invalid release version' }, 400);
  return c.json(await updates.start(version));
});

/** GET /api/auth/admin/overview */
authRouter.get('/admin/overview', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');
  try {
    const [users, providers] = await Promise.all([listUsers(c.env.DB), listAiProviders(c.env.DB)]);
    const teams = await listTeamsForUser(c.env.DB, c.get('user').id);
    const local = await localAccountStates(c.env.DB);
    return c.json({
      counts: {
        users: users.length,
        teams: teams.length,
        pendingInvites: users.filter((user) => local ? local.get(user.id) !== 0 : !user.googleSub).length,
        configuredProviders: providers.filter((p) => Boolean(p.key)).length,
      },
      admin: toAdminUser(c.get('user'), c.env.ADMIN_EMAIL),
    });
  } catch (error) {
    console.error('Admin overview error:', error);
    return c.json({ error: t('errors.internal') }, 500);
  }
});

async function localAccountStates(db: D1Database) {
  if ((await getSsoConfig(db)).mode !== 'local') return null;
  const rows = await db.prepare('SELECT user_id, temporary FROM local_passwords')
    .all<{ user_id: string; temporary: number }>();
  return new Map(rows.results.map(row => [row.user_id, row.temporary]));
}

/** GET /api/auth/admin/users */
authRouter.get('/admin/users', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const users = await listUsers(c.env.DB);
  const local = await localAccountStates(c.env.DB);
  return c.json({ users: users.map((u) => ({
    ...toAdminUser(u, c.env.ADMIN_EMAIL),
    ...(local ? { activated: local.get(u.id) === 0, hasPassword: local.has(u.id) } : {}),
  })) });
});

/** Local accounts start with a temporary password. Google invitations wait for email verification. */
authRouter.post('/admin/users', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const body = await readJson<{ email?: string; name?: string; password?: unknown }>(c);
  const local = (await getSsoConfig(c.env.DB)).mode === 'local';
  if (local && !validPassword(body.password)) return c.json({ error: t('auth.passwordLength') }, 400);
  if (!local && body.password !== undefined) return c.json({ error: t('errors.forbidden') }, 400);
  const email = String(body.email ?? '')
    .trim()
    .toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return c.json({ error: t('auth.emailRequired') }, 400);
  }

  // The administrator is designated by ADMIN_EMAIL, so inviting that address
  // would hand the control plane to whoever answers the invitation.
  if (email === (c.env.ADMIN_EMAIL ?? '').trim().toLowerCase()) {
    return c.json({ error: t('auth.emailReserved') }, 400);
  }
  if (await getUserByEmail(c.env.DB, email)) {
    return c.json({ error: t('auth.emailTaken') }, 400);
  }

  const now = Date.now();
  const user: User = {
    id: `u_${nanoid(12)}`,
    username: await usernameFromEmail(c.env.DB, email),
    name: String(body.name ?? '').trim(),
    profileImage: '',
    email,
    // A temporary password does not prove ownership of the email address.
    emailVerified: false,
    googleSub: null,
    createdAt: now,
    updatedAt: now,
  };
  await insertUser(c.env.DB, user, local
    ? savePassword(c.env.DB, user.id, await hashPassword(body.password as string), true) : undefined);
  return c.json({ user: toAdminUser(user, c.env.ADMIN_EMAIL) });
});

/** DELETE /api/auth/admin/users/:userId */
authRouter.delete('/admin/users/:userId', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const target = await getUserById(c.env.DB, c.req.param('userId'));
  if (!target) return c.json({ error: t('auth.userNotFound') }, 404);
  if (isDefaultAdmin(target, c.env.ADMIN_EMAIL)) {
    return c.json({ error: t('errors.forbidden') }, 400);
  }

  await deleteUserSessions(c.env.DB, target.id, null);
  await deleteUser(c.env.DB, target.id);
  return c.json({ success: true });
});

/** Expands a team into the shape the admin table renders. */
async function toAdminTeam(db: D1Database, teamId: string) {
  const team = await getTeam(db, teamId);
  if (!team) return null;
  const members = await Promise.all(team.members.map((id) => getUserById(db, id)));
  const owner = team.ownerId ? await getUserById(db, team.ownerId) : null;
  return {
    id: team.id,
    name: team.name,
    ownerId: team.ownerId,
    ownerUsername: owner?.username ?? '',
    isDefault: team.isDefault,
    members: team.members,
    memberDetails: members
      .filter((m): m is User => Boolean(m))
      .map((m) => ({ id: m.id, username: m.username, name: m.name || '' })),
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

/** GET /api/auth/admin/teams */
authRouter.get('/admin/teams', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const rows = await c.env.DB.prepare('SELECT id FROM teams ORDER BY created_at').all<{
    id: string;
  }>();
  const teams = [];
  for (const row of rows.results ?? []) {
    const team = await toAdminTeam(c.env.DB, row.id);
    if (team) teams.push(team);
  }
  return c.json({ teams });
});

/** POST /api/auth/admin/teams */
authRouter.post('/admin/teams', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const body = await readJson<{ name?: string; ownerId?: string }>(c);
  const name = String(body.name ?? '').trim();
  const ownerId = String(body.ownerId ?? '');
  if (!name) return c.json({ error: t('api.teamNameRequired') }, 400);
  if (!(await getUserById(c.env.DB, ownerId)))
    return c.json({ error: t('auth.userNotFound') }, 404);

  const now = Date.now();
  const id = `t_${nanoid(12)}`;
  await insertTeam(c.env.DB, {
    id,
    name,
    ownerId,
    workspaceId: (await defaultWorkspace(c.env.DB, ownerId)).id,
    members: [ownerId],
    createdAt: now,
    updatedAt: now,
  });
  return c.json({ team: await toAdminTeam(c.env.DB, id) });
});

/** POST /api/auth/admin/teams/:teamId/members */
authRouter.post('/admin/teams/:teamId/members', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const teamId = c.req.param('teamId');
  const body = await readJson<{ userId?: string }>(c);
  const userId = String(body.userId ?? '');
  const team = await getTeam(c.env.DB, teamId);
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (!(await getUserById(c.env.DB, userId))) return c.json({ error: t('auth.userNotFound') }, 404);
  if (team.workspaceId)
    await c.env.DB.prepare(
      "INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'member',?)",
    )
      .bind(team.workspaceId, userId, Date.now())
      .run();

  await addMember(c.env.DB, teamId, userId);
  return c.json({ team: await toAdminTeam(c.env.DB, teamId) });
});

/** DELETE /api/auth/admin/teams/:teamId */
authRouter.delete('/admin/teams/:teamId', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const teamId = c.req.param('teamId');
  const team = await getTeam(c.env.DB, teamId);
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (team.isDefault) return c.json({ error: t('workspace.defaultTeamProtected') }, 400);

  // deleteTeam relies on the caller having trashed the team's pages first:
  // pages_meta.team_id is ON DELETE CASCADE, so deleting the row here would
  // hard-delete every page of the team along with its content and comments.
  const { trashPage } = await import('../db/trash');
  const pages = await c.env.DB.prepare('SELECT id FROM pages_meta WHERE team_id = ?')
    .bind(teamId)
    .all<{ id: string }>();
  for (const row of pages.results ?? []) {
    await trashPage(c.env.DB, row.id);
  }

  await deleteTeam(c.env.DB, teamId);
  return c.json({ success: true });
});

/** GET /api/auth/admin/ai-keys — masked only; the raw key never leaves. */
authRouter.get('/admin/ai-keys', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const providers = [];
  for (const provider of VALID_PROVIDERS) {
    const key = (await getAiKey(c.env.DB, provider)) ?? '';
    providers.push({ provider, configured: Boolean(key), masked: maskKey(key) });
  }
  return c.json({ providers });
});

/** PUT /api/auth/admin/ai-keys/:provider */
authRouter.put('/admin/ai-keys/:provider', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const provider = String(c.req.param('provider') ?? '').toLowerCase();
  if (!VALID_PROVIDERS.includes(provider)) return c.json({ error: 'Unsupported provider' }, 400);

  const body = await readJson<{ key?: string }>(c);
  const key = String(body.key ?? '').trim();
  if (!key) return c.json({ error: 'key is required' }, 400);

  await setAiKey(c.env.DB, provider, key);
  return c.json({ success: true });
});

/** DELETE /api/auth/admin/ai-keys/:provider */
authRouter.delete('/admin/ai-keys/:provider', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const provider = String(c.req.param('provider') ?? '').toLowerCase();
  if (!VALID_PROVIDERS.includes(provider)) return c.json({ error: 'Unsupported provider' }, 400);

  await deleteAiKey(c.env.DB, provider);
  return c.json({ success: true });
});

/** PUT /api/auth/admin/login-branding */
authRouter.put('/admin/login-branding', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const body = await readJson<unknown>(c);
  const branding = sanitizeLoginBranding(body);
  await setLoginBranding(c.env.DB, branding);
  return c.json({ branding });
});

/** GET /api/auth/admin/sso-config */
authRouter.get('/admin/sso-config', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  c.header('Cache-Control', 'no-store');
  return c.json({ config: await getSsoConfig(c.env.DB, c.env.SSO_ALLOWED_DOMAINS),
    google: await googleClientSummary(c.env, c.req.url) });
});

/** PUT /api/auth/admin/sso-config */
authRouter.put('/admin/sso-config', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  if (foreignAccountAction(c)) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const body = await readJson<Record<keyof SsoConfig | 'google' | 'password', unknown>>(c);
  const current = await getSsoConfig(c.env.DB, c.env.SSO_ALLOWED_DOMAINS);
  const mode = body.mode ?? current.mode ?? 'google';
  if (mode !== 'local' && mode !== 'google') return c.json({ error: c.get('t')('errors.forbidden') }, 400);
  let config: SsoConfig;
  try {
    config = {
      mode,
      enabled: mode === 'google' && (body.enabled === undefined ? current.enabled : body.enabled === true),
      allowedDomains: normalizeAccessEntries(
        body.allowedDomains ?? current.allowedDomains,
        'domain',
      ),
      allowedEmails: normalizeAccessEntries(body.allowedEmails ?? current.allowedEmails, 'email'),
      blockedDomains: normalizeAccessEntries(
        body.blockedDomains ?? current.blockedDomains,
        'domain',
      ),
      blockedEmails: normalizeAccessEntries(body.blockedEmails ?? current.blockedEmails, 'email'),
    };
    if (
      config.allowedEmails.length + config.allowedDomains.length > 500 ||
      config.blockedEmails.length + config.blockedDomains.length > 500
    ) {
      throw new Error('Access list exceeds 500 entries');
    }
  } catch {
    return c.json({ error: c.get('t')('auth.invalidAccessList') }, 400);
  }
  const db = c.env.DB, t = c.get('t');
  const extra: D1PreparedStatement[] = [];
  const switchMode = mode !== (current.mode ?? 'google');
  let sealed: string | null | undefined;
  if (mode === 'local') {
    if (body.google !== undefined) return c.json({ error: t('errors.forbidden') }, 400);
    if (switchMode) {
      if (!validPassword(body.password)) return c.json({ error: t('auth.passwordLength') }, 400);
      extra.push(savePassword(db, c.get('userId'), await hashPassword(body.password), false));
    }
  } else {
    if (body.google !== undefined) {
      if (body.google === null && isGoogleConfigured(c.env)) sealed = null;
      else {
        sealed = await sealGoogleClient(c.env, body.google);
        if (!sealed) return c.json({ error: t('auth.invalidOAuth') }, 400);
      }
    }
    if ((switchMode || (body.mode === 'google' && config.enabled)) &&
        (!config.enabled || (sealed === undefined && !isGoogleConfigured((await googleClient(c.env)).bindings))))
      return c.json({ error: t('auth.invalidOAuth') }, 400);
  }
  if (switchMode) extra.push(db.prepare('DELETE FROM sessions WHERE sid<>?').bind(c.get('sessionId')));
  await setSsoConfig(db, config, sealed, extra);
  // Revoke every existing session as well as refusing future sign-ins.
  for (const user of await listUsers(c.env.DB)) {
    if (isBlockedIdentity(user, config, c.env.ADMIN_EMAIL))
      await deleteUserSessions(c.env.DB, user.id);
  }
  return c.json({ config: await getSsoConfig(db), google: await googleClientSummary(c.env, c.req.url) });
});
