/**
 * Authentication and administration routes.
 *
 * Ports server/routes/auth.js, and adds Google sign-in.
 *
 * This router is mounted BEFORE the global requireAuth gate, exactly as it was
 * in Express, so nothing here is authenticated for free — every handler that
 * needs a caller says so. Two rules that were hard-won in the Express version
 * are preserved and must not be relaxed:
 *
 *   - mustChangePassword blocks everything except the handful of endpoints
 *     listed in PASSWORD_CHANGE_EXEMPT. Enforcement lives on the server.
 *   - Every /admin/* handler calls requireDefaultAdmin as its first statement.
 */
import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { AppEnv, LoginBranding, SsoConfig, User } from '../types';
import {
  getUserById,
  getUserByUsername,
  getUserByGoogleSub,
  getUserByEmail,
  listUsers,
  countUsers,
  insertUser,
  updateUser,
  deleteUser,
} from '../db/users';
import {
  getTeam,
  listTeamsForUser,
  insertTeam,
  deleteTeam,
  addMember,
} from '../db/teams';
import {
  getAiKey,
  listAiProviders,
  setAiKey,
  deleteAiKey,
  getLoginBranding,
  setLoginBranding,
  getSsoConfig,
  setSsoConfig,
} from '../db/config';
import { deleteUserSessions } from '../db/sessions';
import { putOAuthState, consumeOAuthState } from '../db/oauth';
import { recordLoginFailure, clearLoginFailures, isLoginLocked } from '../db/throttle';
import { attachUser, requireDefaultAdmin, isDefaultAdmin, DEFAULT_ADMIN_USERNAME } from '../middleware/auth';
import { startSession, endSession, readSession } from '../lib/session';
import { hashPassword, verifyPassword, generatePassword, MIN_PASSWORD_LENGTH } from '../lib/password';
import {
  isGoogleConfigured,
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  exchangeCode,
  resolveGoogleAccount,
  OAUTH_STATE_TTL_MS,
} from '../lib/google-oauth';

/** AI providers whose keys the admin screen manages. */
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];

/** Login throttle: matches the Express limiter's effective policy. */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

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

/** Client address used to key the login throttle. */
function clientIp(c: { req: { header(name: string): string | undefined } }): string {
  return c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() || 'unknown';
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
function toAdminUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    name: user.name || '',
    profileImage: user.profileImage || '',
    mustChangePassword: user.mustChangePassword,
    createdAt: user.createdAt || 0,
    updatedAt: user.updatedAt || 0,
    isDefaultAdmin: isDefaultAdmin(user),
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
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const rawLogo = String(raw.logo ?? '').trim();
  return {
    logo: isLogoImageUrl(rawLogo) ? rawLogo.slice(0, 512) : DEFAULT_LOGIN_BRANDING.logo,
    title: String(raw.title ?? '').trim().slice(0, 60) || DEFAULT_LOGIN_BRANDING.title,
    description: String(raw.description ?? '').trim().slice(0, 160),
  };
}

/**
 * Creates the default admin the first time the database is used.
 *
 * The password is random and printed exactly once, to the Worker log. The old
 * deployment shipped a fixed 'admin'/'1234', which meant every fresh install
 * was publicly logged-in-able until someone noticed.
 *
 * @param db D1 binding.
 * @return Nothing.
 */
async function ensureDefaultAdmin(db: D1Database): Promise<void> {
  const existing = await getUserByUsername(db, DEFAULT_ADMIN_USERNAME);
  if (existing) return;
  if ((await countUsers(db)) > 0) return;

  const password = generatePassword();
  const now = Date.now();
  await insertUser(db, {
    id: 'u_admin',
    username: DEFAULT_ADMIN_USERNAME,
    passwordHash: await hashPassword(password),
    mustChangePassword: true,
    name: 'Admin',
    profileImage: '',
    email: null,
    emailVerified: false,
    googleSub: null,
    createdAt: now,
    updatedAt: now,
  });

  console.log(
    '\n====================================================================\n' +
    '  Quilt: default admin account created (shown ONCE)\n\n' +
    `    username: ${DEFAULT_ADMIN_USERNAME}\n` +
    `    password: ${password}\n\n` +
    '  This password is stored only as a hash and will never be\n' +
    '  printed again. Log in now and change it immediately.\n' +
    '====================================================================\n',
  );
}

/** Merges the stored allow list with the environment's. */
function effectiveSsoConfig(stored: SsoConfig, envDomains: string | undefined): SsoConfig {
  const domains = new Set(stored.allowedDomains);
  for (const d of (envDomains ?? '').split(',')) {
    const t = d.trim().toLowerCase();
    if (t) domains.add(t);
  }
  return { enabled: stored.enabled, allowedDomains: [...domains] };
}

// ── Session-bearing routes ──

/**
 * POST /api/auth/login
 *
 * Throttled per IP and attempted username. The response reports
 * mustChangePassword, but the flag is ALSO enforced by requireAuth — a client
 * that ignores it gets nowhere.
 */
authRouter.post('/login', async (c) => {
  const t = c.get('t');
  try {
    await ensureDefaultAdmin(c.env.DB);

    const body = await readJson<{ username?: string; password?: string }>(c);
    const username = String(body.username ?? '');
    const password = String(body.password ?? '');
    if (!username || !password) {
      return c.json({ error: t('auth.loginRequiredFields') }, 400);
    }

    const key = `${clientIp(c)}:${username.toLowerCase()}`;
    const locked = await isLoginLocked(c.env.DB, key);
    if (locked.locked) {
      return c.json({ error: t('auth.tooManyLoginAttempts') }, 429);
    }

    const user = await getUserByUsername(c.env.DB, username);
    const ok = user ? await verifyPassword(password, user.passwordHash) : false;
    if (!user || !ok) {
      // Record against the same key whether or not the account exists, so the
      // throttle cannot be used to enumerate usernames by timing or by which
      // attempts get locked.
      const state = await recordLoginFailure(c.env.DB, key, LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS);
      if (state.locked) return c.json({ error: t('auth.tooManyLoginAttempts') }, 429);
      return c.json({ error: t('auth.loginInvalidCredentials') }, 401);
    }

    await clearLoginFailures(c.env.DB, key);
    await startSession(c, {
      userId: user.id,
      mustChangePassword: user.mustChangePassword,
      locale: c.get('locale'),
      createdAt: Date.now(),
    });

    return c.json({ user: sanitizeUser(user), mustChangePassword: user.mustChangePassword });
  } catch (error) {
    console.error('Login error:', error);
    return c.json({ error: t('auth.loginFailed') }, 500);
  }
});

/** GET /api/auth/me — who the caller is, or null. Never 401s. */
authRouter.get('/me', async (c) => {
  await ensureDefaultAdmin(c.env.DB);
  const user = c.get('user');
  if (!user) return c.json({ user: null });
  return c.json({ user: sanitizeUser(user), mustChangePassword: user.mustChangePassword });
});

/** GET /api/auth/login-branding — read by the login screen before sign-in. */
authRouter.get('/login-branding', async (c) => {
  const branding = await getLoginBranding(c.env.DB);
  return c.json({ branding: sanitizeLoginBranding(branding) });
});

/**
 * GET /api/auth/sso-status
 *
 * True only when the secrets exist AND an admin enabled it, so the login page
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
  const config = await getSsoConfig(c.env.DB);
  const enabled = isGoogleConfigured(c.env) && config.enabled;
  return c.json({ google: enabled, clientId: enabled ? (c.env.GOOGLE_CLIENT_ID ?? '') : '' });
});

/** POST /api/auth/change-password — exempt from the mustChangePassword gate. */
authRouter.post('/change-password', async (c) => {
  const t = c.get('t');
  try {
    const session = await readSession(c);
    const user = c.get('user');
    if (!session || !user) return c.json({ error: t('errors.unauthorized') }, 401);

    const body = await readJson<{ currentPassword?: string; newPassword?: string }>(c);
    const currentPassword = String(body.currentPassword ?? '');
    const newPassword = String(body.newPassword ?? '');
    if (!currentPassword || !newPassword) {
      return c.json({ error: t('auth.changePasswordRequiredFields') }, 400);
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return c.json({ error: t('auth.changePasswordTooShort') }, 400);
    }
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      return c.json({ error: t('auth.currentPasswordInvalid') }, 401);
    }

    await updateUser(c.env.DB, user.id, {
      passwordHash: await hashPassword(newPassword),
      mustChangePassword: false,
    });

    // Rotate this session and drop the user's others. Without the rotation a
    // fixed session id survives the password change; without the revocation an
    // attacker who already holds a session keeps it after the victim reacts to
    // the compromise by changing their password.
    await endSession(c, session.sid);
    const newSid = await startSession(c, {
      userId: user.id,
      mustChangePassword: false,
      locale: c.get('locale'),
      createdAt: Date.now(),
    });
    await deleteUserSessions(c.env.DB, user.id, newSid);

    return c.json({ success: true });
  } catch (error) {
    console.error('Change password error:', error);
    return c.json({ error: t('auth.changePasswordFailed') }, 500);
  }
});

/** POST /api/auth/logout */
authRouter.post('/logout', async (c) => {
  const session = await readSession(c);
  if (session) await endSession(c, session.sid);
  return c.json({ success: true });
});

/** PUT /api/auth/profile — name and avatar only; username is not editable. */
authRouter.put('/profile', async (c) => {
  const t = c.get('t');
  try {
    const user = c.get('user');
    if (!user) return c.json({ error: t('errors.unauthorized') }, 401);
    if (user.mustChangePassword) {
      return c.json({ error: t('auth.passwordChangeRequired'), mustChangePassword: true }, 403);
    }

    const body = await readJson<{ name?: unknown; profileImage?: unknown }>(c);
    const patch: Partial<User> = {};
    if (typeof body.name === 'string') patch.name = body.name.trim();
    if (typeof body.profileImage === 'string') patch.profileImage = body.profileImage;
    await updateUser(c.env.DB, user.id, patch);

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
  const config = await getSsoConfig(c.env.DB);
  if (!isGoogleConfigured(c.env) || !config.enabled) {
    return c.json({ error: t('auth.ssoDisabled') }, 400);
  }

  // Only an app-relative path is ever stored, so the callback cannot be talked
  // into redirecting to another origin.
  const requested = c.req.query('redirect') ?? '/';
  const redirectPath = requested.startsWith('/') && !requested.startsWith('//') ? requested : '/';

  const state = createState();
  const { verifier, challenge } = await createPkcePair();
  await putOAuthState(c.env.DB, state, verifier, redirectPath, OAUTH_STATE_TTL_MS);

  return c.redirect(buildAuthorizeUrl(c.env, c.req.url, state, challenge), 302);
});

/** GET /api/auth/google/callback — completes the flow and issues a session. */
authRouter.get('/google/callback', async (c) => {
  const origin = new URL(c.req.url).origin;
  try {
    const config = await getSsoConfig(c.env.DB);
    if (!isGoogleConfigured(c.env) || !config.enabled) {
      return ssoFailureRedirect(origin, 'disabled');
    }

    if (c.req.query('error')) return ssoFailureRedirect(origin, 'failed');

    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) return ssoFailureRedirect(origin, 'failed');

    // Single use: a replayed callback URL finds nothing here.
    const pending = await consumeOAuthState(c.env.DB, state);
    if (!pending) return ssoFailureRedirect(origin, 'failed');

    const identity = await exchangeCode(c.env, c.req.url, code, pending.codeVerifier);
    if (!identity) return ssoFailureRedirect(origin, 'failed');

    const resolution = await resolveGoogleAccount(
      identity,
      effectiveSsoConfig(config, c.env.SSO_ALLOWED_DOMAINS),
      '',
      {
        byGoogleSub: (sub) => getUserByGoogleSub(c.env.DB, sub),
        byEmail: (email) => getUserByEmail(c.env.DB, email),
        usernameTaken: async (name) => Boolean(await getUserByUsername(c.env.DB, name)),
      },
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
        // No password at all: this account exists only through Google, and
        // verifyPassword refuses a null hash so it cannot be logged into with
        // an empty string.
        passwordHash: null,
        mustChangePassword: false,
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
      mustChangePassword: user.mustChangePassword,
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
    const [users, providers] = await Promise.all([
      listUsers(c.env.DB),
      listAiProviders(c.env.DB),
    ]);
    const teams = await listTeamsForUser(c.env.DB, c.get('user').id);
    return c.json({
      counts: {
        users: users.length,
        teams: teams.length,
        pendingInvites: 0,
        configuredProviders: providers.filter((p) => Boolean(p.key)).length,
      },
      admin: toAdminUser(c.get('user')),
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
  return c.json({ users: users.map(toAdminUser) });
});

/** POST /api/auth/admin/users */
authRouter.post('/admin/users', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const body = await readJson<{ username?: string; password?: string; name?: string }>(c);
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  if (!username || !password) return c.json({ error: t('auth.loginRequiredFields') }, 400);
  if (password.length < MIN_PASSWORD_LENGTH) return c.json({ error: t('auth.changePasswordTooShort') }, 400);

  // 'admin' decides who holds the control plane, so a second one must never be
  // creatable through the very screen it protects.
  if (username.toLowerCase() === DEFAULT_ADMIN_USERNAME) {
    return c.json({ error: t('auth.usernameReserved') }, 400);
  }
  if (await getUserByUsername(c.env.DB, username)) {
    return c.json({ error: t('auth.usernameReserved') }, 400);
  }

  const now = Date.now();
  const user: User = {
    id: `u_${nanoid(12)}`,
    username,
    passwordHash: await hashPassword(password),
    mustChangePassword: true,
    name: String(body.name ?? '').trim(),
    profileImage: '',
    email: null,
    emailVerified: false,
    googleSub: null,
    createdAt: now,
    updatedAt: now,
  };
  await insertUser(c.env.DB, user);
  return c.json({ user: toAdminUser(user) });
});

/** POST /api/auth/admin/users/:userId/reset-password */
authRouter.post('/admin/users/:userId/reset-password', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const body = await readJson<{ password?: string }>(c);
  const requested = String(body.password ?? '').trim();
  if (requested && requested.length < MIN_PASSWORD_LENGTH) {
    return c.json({ error: t('auth.changePasswordTooShort') }, 400);
  }

  const target = await getUserById(c.env.DB, c.req.param('userId'));
  if (!target) return c.json({ error: t('auth.userNotFound') }, 404);

  // Absent an explicit choice the new password is random, never a known
  // default — the same reason the first-boot seed is random.
  const newPassword = requested || generatePassword();
  await updateUser(c.env.DB, target.id, {
    passwordHash: await hashPassword(newPassword),
    mustChangePassword: true,
  });
  // The victim's existing sessions must not survive an admin reset.
  await deleteUserSessions(c.env.DB, target.id, c.get('sessionId') ?? null);

  return c.json({ success: true, password: newPassword });
});

/** DELETE /api/auth/admin/users/:userId */
authRouter.delete('/admin/users/:userId', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const target = await getUserById(c.env.DB, c.req.param('userId'));
  if (!target) return c.json({ error: t('auth.userNotFound') }, 404);
  if (isDefaultAdmin(target)) return c.json({ error: t('errors.forbidden') }, 400);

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

  const rows = await c.env.DB.prepare('SELECT id FROM teams ORDER BY created_at').all<{ id: string }>();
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
  if (!(await getUserById(c.env.DB, ownerId))) return c.json({ error: t('auth.userNotFound') }, 404);

  const now = Date.now();
  const id = `t_${nanoid(12)}`;
  await insertTeam(c.env.DB, { id, name, ownerId, members: [ownerId], createdAt: now, updatedAt: now });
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
  if (!(await getTeam(c.env.DB, teamId))) return c.json({ error: t('errors.notFound') }, 404);
  if (!(await getUserById(c.env.DB, userId))) return c.json({ error: t('auth.userNotFound') }, 404);

  await addMember(c.env.DB, teamId, userId);
  return c.json({ team: await toAdminTeam(c.env.DB, teamId) });
});

/** DELETE /api/auth/admin/teams/:teamId */
authRouter.delete('/admin/teams/:teamId', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;
  const t = c.get('t');

  const teamId = c.req.param('teamId');
  if (!(await getTeam(c.env.DB, teamId))) return c.json({ error: t('errors.notFound') }, 404);

  // deleteTeam relies on the caller having trashed the team's pages first:
  // pages_meta.team_id is ON DELETE CASCADE, so deleting the row here would
  // hard-delete every page of the team along with its content and comments.
  const { trashPage } = await import('../db/trash');
  const pages = await c.env.DB
    .prepare('SELECT id FROM pages_meta WHERE team_id = ?')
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
  return c.json({ config: await getSsoConfig(c.env.DB) });
});

/** PUT /api/auth/admin/sso-config */
authRouter.put('/admin/sso-config', async (c) => {
  const gate = await requireDefaultAdmin(c);
  if (gate) return gate;

  const body = await readJson<{ enabled?: unknown; allowedDomains?: unknown }>(c);
  const domains = Array.isArray(body.allowedDomains) ? body.allowedDomains : [];
  const config: SsoConfig = {
    enabled: body.enabled === true,
    allowedDomains: domains
      .filter((d): d is string => typeof d === 'string')
      .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
      .filter(Boolean),
  };
  await setSsoConfig(c.env.DB, config);
  return c.json({ config: await getSsoConfig(c.env.DB) });
});
