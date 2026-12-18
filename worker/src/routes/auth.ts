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
 * There is no password endpoint here, and adding one would undo the point.
 * Sign-in is Google-only: this service stores no credential, so there is
 * nothing here to steal, guess, throttle, reset, or leak.
 */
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
  const enabled = isGoogleConfigured(c.env) && config.enabled;
  return c.json({ google: enabled, clientId: enabled ? (c.env.GOOGLE_CLIENT_ID ?? '') : '' });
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
  return c.json({ accounts, canAddAccount: config.enabled && isGoogleConfigured(c.env) });
});

function foreignAccountAction(c: {
  req: { header(name: string): string | undefined; url: string };
  env: AppEnv['Bindings'];
}) {
  const origin = c.req.header('Origin');
  return Boolean(origin && origin !== publicOrigin(c.env, c.req.url));
}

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
  if (!isGoogleConfigured(c.env) || !config.enabled) {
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

  return c.redirect(buildAuthorizeUrl(c.env, c.req.url, state, challenge), 302);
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
    if (!isGoogleConfigured(c.env) || !config.enabled) {
      return ssoFailureRedirect(origin, 'disabled');
    }

    if (c.req.query('error')) return ssoFailureRedirect(origin, 'failed');

    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state || state !== expectedState) return ssoFailureRedirect(origin, 'failed');

    // Single use: a replayed callback URL finds nothing here.
    const pending = await consumeOAuthState(c.env.DB, state);
    if (!pending) return ssoFailureRedirect(origin, 'failed');

    const identity = await exchangeCode(c.env, c.req.url, code, pending.codeVerifier);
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

/** GET /api/auth/admin/overview */
authRouter.get('/admin/overview', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');
  try {
    const [users, providers] = await Promise.all([listUsers(c.env.DB), listAiProviders(c.env.DB)]);
    const teams = await listTeamsForUser(c.env.DB, c.get('user').id);
    return c.json({
      counts: {
        users: users.length,
        teams: teams.length,
        pendingInvites: users.filter((user) => !user.googleSub).length,
        configuredProviders: providers.filter((p) => Boolean(p.key)).length,
      },
      admin: toAdminUser(c.get('user'), c.env.ADMIN_EMAIL),
    });
  } catch (error) {
    console.error('Admin overview error:', error);
    return c.json({ error: t('errors.internal') }, 500);
  }
});

/** GET /api/auth/admin/users */
authRouter.get('/admin/users', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const users = await listUsers(c.env.DB);
  return c.json({ users: users.map((u) => toAdminUser(u, c.env.ADMIN_EMAIL)) });
});

/**
 * POST /api/auth/admin/users — invite someone by email.
 *
 * Creates the account but not the credential: there is no password to set, and
 * the row stays dormant until that person signs in with Google and the verified
 * email links them to it. Inviting is therefore how a deployment admits someone
 * whose domain is not on the auto-provision allow list.
 */
authRouter.post('/admin/users', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const body = await readJson<{ email?: string; name?: string }>(c);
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
    // Not verified: an admin typing an address is a claim about it. Google
    // verifying it at sign-in is what makes it a fact, and only then does the
    // account become usable.
    emailVerified: false,
    googleSub: null,
    createdAt: now,
    updatedAt: now,
  };
  await insertUser(c.env.DB, user);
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
  return c.json({ config: await getSsoConfig(c.env.DB, c.env.SSO_ALLOWED_DOMAINS) });
});

/** PUT /api/auth/admin/sso-config */
authRouter.put('/admin/sso-config', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const body = await readJson<Partial<Record<keyof SsoConfig, unknown>>>(c);
  const current = await getSsoConfig(c.env.DB, c.env.SSO_ALLOWED_DOMAINS);
  let config: SsoConfig;
  try {
    config = {
      enabled: body.enabled === undefined ? current.enabled : body.enabled === true,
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
  await setSsoConfig(c.env.DB, config);
  // Revoke every existing session as well as refusing future sign-ins.
  for (const user of await listUsers(c.env.DB)) {
    if (isBlockedIdentity(user, config, c.env.ADMIN_EMAIL))
      await deleteUserSessions(c.env.DB, user.id);
  }
  return c.json({ config: await getSsoConfig(c.env.DB) });
});
