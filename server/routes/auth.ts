import type { Namespace, UserRecord, TeamRecord, InviteRecord } from '../domain';
/**
 * Authentication routes.
 */
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { readNamespace, writeNamespace, db } =
  require('../lib/db.ts') as import('../lib/db.ts').Module;
const { rateLimit } = require('../lib/rate-limit.ts') as import('../lib/rate-limit.ts').Module;

const router = express.Router();
const DEFAULT_ADMIN_USERNAME = 'admin';
/** Password shipped by old builds; only used to flag legacy accounts, never to seed. */
const LEGACY_INSECURE_ADMIN_PASSWORD = '1234';
const GENERATED_PASSWORD_BYTES = 18;
const MIN_PASSWORD_LENGTH = 8;
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_LIMIT_MAX = 10;
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];
const DEFAULT_LOGIN_BRANDING = Object.freeze({
  logo: '',
  title: 'Quilt',
  description: '',
});
const PASSWORD_CHANGE_EXEMPT_ROUTES = new Set([
  'POST /login',
  'GET /me',
  'GET /login-branding',
  'POST /change-password',
  'POST /logout',
]);

/**
 * Returns true when value looks like a logo image URL.
 *
 * @param {string} value
 * @return {boolean}
 */
function isLogoImageUrl(value: string) {
  return /^\/uploads\/|^https?:\/\//i.test(value);
}

/**
 * Reads all users.
 *
 * @return {Object<string, any>}
 */
function readUsers(): Namespace<UserRecord> {
  return readNamespace('users', {});
}

/**
 * Writes all users.
 *
 * @param {Object<string, any>} data
 * @return {void}
 */
function writeUsers(data: { [x: string]: any }) {
  writeNamespace('users', data);
}

/**
 * Generates a cryptographically random password.
 *
 * @param {number} [byteLength=GENERATED_PASSWORD_BYTES]
 * @return {string}
 */
function generateRandomPassword(byteLength: number = GENERATED_PASSWORD_BYTES) {
  return crypto.randomBytes(byteLength).toString('base64url');
}

/**
 * Prints the freshly generated admin credentials once, for the operator only.
 *
 * @param {string} password
 * @return {void}
 */
function printGeneratedAdminPasswordBanner(password: string) {
  const divider = '='.repeat(68);
  console.log('');
  console.log(divider);
  console.log('  Quilt: default admin account created (shown ONCE)');
  console.log('');
  console.log(`    username: ${DEFAULT_ADMIN_USERNAME}`);
  console.log(`    password: ${password}`);
  console.log('');
  console.log('  This password is stored only as a hash and will never be');
  console.log('  printed again. Log in now and change it immediately.');
  console.log(divider);
  console.log('');
}

/**
 * Ensures default admin account exists.
 *
 * On first seed a random password is generated and printed once. Existing
 * accounts still using the legacy hardcoded password are forced to change it.
 *
 * @return {void}
 */
function ensureDefaultAdminUser() {
  const users = readUsers();
  const existing = Object.values(users).find(
    (u) => u.username.toLowerCase() === DEFAULT_ADMIN_USERNAME,
  );
  if (existing) {
    const isLegacyPassword = bcrypt.compareSync(
      LEGACY_INSECURE_ADMIN_PASSWORD,
      existing.passwordHash || '',
    );
    if (isLegacyPassword && !existing.mustChangePassword) {
      existing.mustChangePassword = true;
      existing.updatedAt = Date.now();
      writeUsers(users);
    }
    return;
  }

  const now = Date.now();
  let id = 'u_admin';
  while (users[id]) {
    id = `u_admin_${Date.now()}`;
  }

  const password = generateRandomPassword();
  users[id] = {
    id,
    username: DEFAULT_ADMIN_USERNAME,
    passwordHash: bcrypt.hashSync(password, 10),
    mustChangePassword: true,
    name: 'Admin',
    profileImage: '',
    createdAt: now,
    updatedAt: now,
  };

  writeUsers(users);
  printGeneratedAdminPasswordBanner(password);
}

/**
 * Finds user by username.
 *
 * @param {string} username
 * @return {Object|null}
 */
function findUserByUsername(username: string): Record<string, any> {
  const users = readUsers();
  const lower = String(username || '').toLowerCase();
  return Object.values(users).find((u) => u.username.toLowerCase() === lower) || null;
}

/**
 * Sanitizes user object for client payload.
 *
 * @param {Object} user
 * @return {Object}
 */
function sanitizeUser(user: any): Record<string, any> {
  const { passwordHash, mustChangePassword, ...safe } = user;
  safe.name = safe.name || '';
  safe.profileImage = safe.profileImage || '';
  return safe;
}

/**
 * Regenerates the session ID to prevent session fixation.
 *
 * The resolved locale is carried over to the new session so i18n keeps working.
 *
 * @param {import('express').Request} req
 * @param {(err: any) => void} done
 * @return {void}
 */
function regenerateSession(req: import('express').Request, done: (err: any) => void) {
  if (typeof req.session?.regenerate !== 'function') {
    done(null);
    return;
  }
  const locale = req.session.locale;
  req.session.regenerate((error) => {
    if (!error && locale && req.session) req.session.locale = locale;
    done(error);
  });
}

/**
 * Deletes every stored session belonging to a user except the current one.
 *
 * @param {string} userId
 * @param {string} [keepSid]
 * @return {number} Number of revoked sessions
 */
function revokeOtherUserSessions(userId: string, keepSid?: string) {
  if (!userId) return 0;
  try {
    const result = db
      .prepare(
        `
      DELETE FROM sessions
      WHERE json_extract(sess, '$.user.id') = ?
        AND sid IS NOT ?
    `,
      )
      .run(String(userId), keepSid == null ? null : String(keepSid));
    return result.changes || 0;
  } catch (error) {
    console.error('Session revoke error:', error);
    return 0;
  }
}

/**
 * Normalizes a router-relative path for exemption lookups.
 *
 * @param {string} pathname
 * @return {string}
 */
function normalizeRoutePath(pathname: string) {
  const trimmed = String(pathname || '').replace(/\/+$/, '');
  return trimmed || '/';
}

/**
 * Blocks every authenticated non-exempt auth route while the signed-in user
 * still has to change their password.
 *
 * requireAuth never sees /api/auth/*, so this guard mirrors it for this router.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @return {void}
 */
function blockUntilPasswordChanged(
  req: import('express').Request,
  res: import('express').Response,
  next: import('express').NextFunction,
) {
  const routeKey = `${String(req.method || '').toUpperCase()} ${normalizeRoutePath(req.path)}`;
  if (PASSWORD_CHANGE_EXEMPT_ROUTES.has(routeKey)) return next();

  const userId = req.session?.user?.id;
  if (!userId) return next();

  const user = readUsers()[userId];
  if (!user || !user.mustChangePassword) return next();

  const t = req.t || ((key) => key);
  return res.status(403).json({
    error: t('auth.passwordChangeRequired'),
    mustChangePassword: true,
  });
}

/**
 * Returns true when user is default admin.
 *
 * @param {Object} user
 * @return {boolean}
 */
function isDefaultAdmin(user: any) {
  return String(user?.username || '').toLowerCase() === DEFAULT_ADMIN_USERNAME;
}

/**
 * Ensures request user is default admin.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {(key: string) => string} t
 * @return {Object|null}
 */
function requireDefaultAdmin(
  req: import('express').Request,
  res: import('express').Response,
  t: (key: string) => string,
): Record<string, any> {
  if (!req.session?.user) {
    res.status(401).json({ error: t('errors.unauthorized') });
    return null;
  }
  const users = readUsers();
  const user = users[req.session.user.id];
  if (!user) {
    res.status(401).json({ error: t('errors.unauthorized') });
    return null;
  }
  if (!isDefaultAdmin(user)) {
    res.status(403).json({ error: t('errors.forbidden') });
    return null;
  }
  return user;
}

/**
 * Returns safe user info for admin list.
 *
 * @param {Object} user
 * @return {Object}
 */
function toAdminUser(user: any): Record<string, any> {
  return {
    id: user.id,
    username: user.username,
    name: user.name || '',
    profileImage: user.profileImage || '',
    mustChangePassword: !!user.mustChangePassword,
    createdAt: user.createdAt || 0,
    updatedAt: user.updatedAt || 0,
    isDefaultAdmin: isDefaultAdmin(user),
  };
}

/**
 * Reads teams map.
 *
 * @return {Object<string, any>}
 */
function readTeams(): Namespace<TeamRecord> {
  return readNamespace('teams', {});
}

/**
 * Writes teams map.
 *
 * @param {Object<string, any>} teams
 * @return {void}
 */
function writeTeams(teams: { [x: string]: any }) {
  writeNamespace('teams', teams);
}

/**
 * Reads invites map.
 *
 * @return {Object<string, any>}
 */
function readInvites(): Namespace<InviteRecord> {
  return readNamespace('invites', {});
}

/**
 * Writes invites map.
 *
 * @param {Object<string, any>} invites
 * @return {void}
 */
function writeInvites(invites: { [x: string]: any }) {
  writeNamespace('invites', invites);
}

/**
 * Reads AI config map.
 *
 * @return {Object<string, any>}
 */
function readAiConfig(): Record<string, any> {
  return readNamespace('ai-config', {});
}

/**
 * Writes AI config map.
 *
 * @param {Object<string, any>} config
 * @return {void}
 */
function writeAiConfig(config: { [x: string]: any }) {
  writeNamespace('ai-config', config);
}

/**
 * Sanitizes login branding payload and applies defaults.
 *
 * @param {any} value
 * @return {{ logo: string, title: string, description: string }}
 */
function sanitizeLoginBranding(value: any) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const rawLogo = String(raw.logo || '').trim();
  const logo = isLogoImageUrl(rawLogo) ? rawLogo.slice(0, 512) : DEFAULT_LOGIN_BRANDING.logo;
  const title =
    String(raw.title || '')
      .trim()
      .slice(0, 60) || DEFAULT_LOGIN_BRANDING.title;
  const description = String(raw.description || '')
    .trim()
    .slice(0, 160);
  return { logo, title, description };
}

/**
 * Reads login branding from app-config namespace.
 *
 * @return {{ logo: string, title: string, description: string }}
 */
function readLoginBranding() {
  const appConfig = readNamespace('app-config', {});
  const rawBranding = appConfig.loginBranding;
  const branding = sanitizeLoginBranding(rawBranding);
  const needsRewrite =
    !rawBranding ||
    typeof rawBranding !== 'object' ||
    Array.isArray(rawBranding) ||
    rawBranding.logo !== branding.logo ||
    rawBranding.title !== branding.title ||
    rawBranding.description !== branding.description;
  if (needsRewrite) {
    appConfig.loginBranding = branding;
    writeNamespace('app-config', appConfig);
  }
  return branding;
}

/**
 * Writes login branding into app-config namespace.
 *
 * @param {any} value
 * @return {{ logo: string, title: string, description: string }}
 */
function writeLoginBranding(value: any) {
  const appConfig = readNamespace('app-config', {});
  const branding = sanitizeLoginBranding(value);
  appConfig.loginBranding = branding;
  writeNamespace('app-config', appConfig);
  return branding;
}

/**
 * Masks key for display.
 *
 * @param {string} key
 * @return {string}
 */
function maskKey(key: string) {
  if (!key || key.length < 8) return key ? '***' : '';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/**
 * Returns team list with member details.
 *
 * @return {Object[]}
 */
function buildAdminTeams(): any[] {
  const users = readUsers();
  const teams = readTeams();
  return Object.values(teams)
    .map((team) => {
      const members = Array.isArray(team.members) ? team.members : [];
      return {
        ...team,
        members,
        ownerUsername: users[team.ownerId]?.username || '',
        memberDetails: members.map((uid) => ({
          id: uid,
          username: users[uid]?.username || uid,
          name: users[uid]?.name || '',
        })),
      };
    })
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

ensureDefaultAdminUser();

const loginRateLimit = rateLimit({
  windowMs: LOGIN_RATE_LIMIT_WINDOW_MS,
  max: LOGIN_RATE_LIMIT_MAX,
  message: (req) => (req.t || ((key) => key))('auth.tooManyLoginAttempts'),
});

router.use(blockUntilPasswordChanged);

router.post('/login', loginRateLimit, async (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: t('auth.loginRequiredFields') });
    }

    const user = findUserByUsername(username);
    if (!user) {
      return res.status(401).json({ error: t('auth.loginInvalidCredentials') });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: t('auth.loginInvalidCredentials') });
    }

    const safe = sanitizeUser(user);
    const mustChangePassword = !!user.mustChangePassword;
    return regenerateSession(req, (regenerateError) => {
      if (regenerateError) {
        console.error('Login session regenerate error:', regenerateError);
        return res.status(500).json({ error: t('auth.loginFailed') });
      }

      req.session.user = safe;
      req.session.mustChangePassword = mustChangePassword;
      return req.session.save((saveError) => {
        if (saveError) {
          console.error('Login session save error:', saveError);
          return res.status(500).json({ error: t('auth.loginFailed') });
        }
        return res.json({ user: safe, mustChangePassword });
      });
    });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: t('auth.loginFailed') });
  }
});

router.get('/me', (req, res) => {
  if (!req.session?.user) return res.json({ user: null });
  const users = readUsers();
  const user = users[req.session.user.id];
  if (!user) return res.json({ user: null });
  return res.json({ user: sanitizeUser(user), mustChangePassword: !!user.mustChangePassword });
});

router.get('/login-branding', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    return res.json({ branding: readLoginBranding() });
  } catch (error) {
    console.error('Login branding read error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/change-password', async (req, res) => {
  const t = req.t || ((key) => key);
  try {
    if (!req.session?.user) {
      return res.status(401).json({ error: t('errors.unauthorized') });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: t('auth.changePasswordRequiredFields') });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: t('auth.changePasswordTooShort') });
    }

    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    const match = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: t('auth.currentPasswordInvalid') });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    user.updatedAt = Date.now();
    writeUsers(users);

    const safe = sanitizeUser(user);
    return regenerateSession(req, (regenerateError) => {
      if (regenerateError) {
        console.error('Change password session regenerate error:', regenerateError);
        return res.status(500).json({ error: t('auth.changePasswordFailed') });
      }

      revokeOtherUserSessions(user.id, req.sessionID);
      req.session.user = safe;
      req.session.mustChangePassword = false;
      return req.session.save((saveError) => {
        if (saveError) {
          console.error('Change password session save error:', saveError);
          return res.status(500).json({ error: t('auth.changePasswordFailed') });
        }
        return res.json({ success: true });
      });
    });
  } catch (error) {
    console.error('Change password error:', error);
    return res.status(500).json({ error: t('auth.changePasswordFailed') });
  }
});

router.put('/profile', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    if (!req.session?.user) {
      return res.status(401).json({ error: t('errors.unauthorized') });
    }

    const { name, profileImage } = req.body;
    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    if (typeof name === 'string') user.name = name.trim();
    if (typeof profileImage === 'string') user.profileImage = profileImage;
    user.updatedAt = Date.now();
    writeUsers(users);

    const safe = sanitizeUser(user);
    req.session.user = safe;
    return res.json({ user: safe });
  } catch (error) {
    console.error('Update profile error:', error);
    return res.status(500).json({ error: t('auth.profileUpdateFailed') });
  }
});

router.get('/admin/overview', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const users = readUsers();
    const teams = readTeams();
    const invites = readInvites();
    const aiConfig = readAiConfig();
    const pendingInvites = Object.values(invites).filter((inv) => inv.status === 'pending').length;
    const configuredProviders = VALID_PROVIDERS.filter((p) => !!aiConfig[p]?.key).length;

    return res.json({
      counts: {
        users: Object.keys(users).length,
        teams: Object.keys(teams).length,
        pendingInvites,
        configuredProviders,
      },
      admin: toAdminUser(adminUser),
    });
  } catch (error) {
    console.error('Admin overview error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.get('/admin/users', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const users = Object.values(readUsers())
      .map(toAdminUser)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return res.json({ users });
  } catch (error) {
    console.error('Admin users list error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/admin/users', async (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const username = String(req.body?.username || '')
      .trim()
      .toLowerCase();
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();
    if (!username || !password) {
      return res.status(400).json({ error: t('auth.loginRequiredFields') });
    }
    if (username === DEFAULT_ADMIN_USERNAME) {
      return res.status(409).json({ error: t('auth.usernameReserved') });
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: t('auth.changePasswordTooShort') });
    }

    const users = readUsers();
    const exists = Object.values(users).some((u) => u.username.toLowerCase() === username);
    if (exists) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    const id = `u_${nanoid(12)}`;
    const now = Date.now();
    users[id] = {
      id,
      username,
      passwordHash: await bcrypt.hash(password, 10),
      mustChangePassword: true,
      name,
      profileImage: '',
      createdAt: now,
      updatedAt: now,
    };
    writeUsers(users);

    const invites = readInvites();
    const teams = readTeams();
    let invitesChanged = false;
    let teamsChanged = false;
    for (const inv of Object.values(invites)) {
      if (String(inv.username || '').toLowerCase() !== username) continue;
      if (inv.status !== 'pending') continue;
      inv.status = 'accepted';
      invitesChanged = true;

      const team = teams[inv.teamId];
      if (team && Array.isArray(team.members) && !team.members.includes(id)) {
        team.members.push(id);
        team.updatedAt = now;
        teamsChanged = true;
      }
    }
    if (invitesChanged) writeInvites(invites);
    if (teamsChanged) writeTeams(teams);

    return res.json({ user: toAdminUser(users[id]) });
  } catch (error) {
    console.error('Admin user create error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/admin/users/:userId/reset-password', async (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const userId = String(req.params.userId || '');
    const requestedPassword = String(req.body?.password || '');
    if (requestedPassword && requestedPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: t('auth.changePasswordTooShort') });
    }
    const newPassword = requestedPassword || generateRandomPassword();

    const users = readUsers();
    const user = users[userId];
    if (!user) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = true;
    user.updatedAt = Date.now();
    writeUsers(users);
    revokeOtherUserSessions(user.id, req.sessionID);
    return res.json({ success: true, password: newPassword });
  } catch (error) {
    console.error('Admin reset password error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.delete('/admin/users/:userId', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const userId = String(req.params.userId || '');
    const users = readUsers();
    const target = users[userId];
    if (!target) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }
    if (isDefaultAdmin(target)) {
      return res.status(400).json({ error: 'Default admin cannot be deleted' });
    }

    delete users[userId];
    writeUsers(users);

    const teams = readTeams();
    let teamsChanged = false;
    const now = Date.now();
    for (const team of Object.values(teams)) {
      let teamChanged = false;
      const members = Array.isArray(team.members) ? team.members : [];
      const nextMembers = members.filter((m) => m !== userId);
      if (nextMembers.length !== members.length) {
        team.members = nextMembers;
        teamChanged = true;
      }

      if (team.ownerId === userId) {
        team.ownerId = nextMembers[0] || null;
        teamChanged = true;
      }

      if (teamChanged) {
        team.updatedAt = now;
        teamsChanged = true;
      }
    }
    if (teamsChanged) writeTeams(teams);

    const invites = readInvites();
    let invitesChanged = false;
    for (const [inviteId, invite] of Object.entries(invites)) {
      if (invite.invitedBy === userId) {
        invite.invitedBy = null;
        invitesChanged = true;
      }
      if (
        String(invite.username || '').toLowerCase() === String(target.username || '').toLowerCase()
      ) {
        delete invites[inviteId];
        invitesChanged = true;
      }
    }
    if (invitesChanged) writeInvites(invites);

    return res.json({ success: true });
  } catch (error) {
    console.error('Admin user delete error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.get('/admin/teams', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;
    return res.json({ teams: buildAdminTeams() });
  } catch (error) {
    console.error('Admin teams list error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/admin/teams', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const name = String(req.body?.name || '').trim();
    const ownerId = String(req.body?.ownerId || '');
    if (!name || !ownerId) {
      return res.status(400).json({ error: 'name and ownerId are required' });
    }

    const users = readUsers();
    if (!users[ownerId]) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    const teams = readTeams();
    const id = `t_${nanoid(12)}`;
    const now = Date.now();
    teams[id] = {
      id,
      name,
      ownerId,
      members: [ownerId],
      createdAt: now,
      updatedAt: now,
    };
    writeTeams(teams);

    const created = buildAdminTeams().find((team) => team.id === id);
    return res.json({ team: created || teams[id] });
  } catch (error) {
    console.error('Admin team create error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/admin/teams/:teamId/members', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const teamId = String(req.params.teamId || '');
    const userId = String(req.body?.userId || '');
    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }

    const users = readUsers();
    if (!users[userId]) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    const teams = readTeams();
    const team = teams[teamId];
    if (!team) {
      return res.status(404).json({ error: t('errors.notFound') });
    }
    if (!Array.isArray(team.members)) team.members = [];
    if (!team.members.includes(userId)) {
      team.members.push(userId);
      team.updatedAt = Date.now();
      writeTeams(teams);
    }

    const updated = buildAdminTeams().find((x) => x.id === teamId);
    return res.json({ team: updated || team });
  } catch (error) {
    console.error('Admin add member error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.delete('/admin/teams/:teamId', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const teamId = String(req.params.teamId || '');
    const teams = readTeams();
    if (!teams[teamId]) {
      return res.status(404).json({ error: t('errors.notFound') });
    }
    delete teams[teamId];
    writeTeams(teams);

    const invites = readInvites();
    let changed = false;
    for (const [id, invite] of Object.entries(invites)) {
      if (invite.teamId === teamId) {
        delete invites[id];
        changed = true;
      }
    }
    if (changed) writeInvites(invites);

    return res.json({ success: true });
  } catch (error) {
    console.error('Admin team delete error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.get('/admin/ai-keys', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const config = readAiConfig();
    const providers = VALID_PROVIDERS.map((provider) => {
      const key = String(config[provider]?.key || '');
      return {
        provider,
        configured: !!key,
        masked: maskKey(key),
      };
    });
    return res.json({ providers });
  } catch (error) {
    console.error('Admin ai keys list error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.put('/admin/login-branding', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const branding = writeLoginBranding(req.body);
    return res.json({ branding });
  } catch (error) {
    console.error('Admin login branding set error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.put('/admin/ai-keys/:provider', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const provider = String(req.params.provider || '').toLowerCase();
    if (!VALID_PROVIDERS.includes(provider)) {
      return res.status(400).json({ error: 'Unsupported provider' });
    }
    const key = String(req.body?.key || '').trim();
    if (!key) {
      return res.status(400).json({ error: 'key is required' });
    }

    const config = readAiConfig();
    config[provider] = { key };
    writeAiConfig(config);
    return res.json({ success: true });
  } catch (error) {
    console.error('Admin ai key set error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.delete('/admin/ai-keys/:provider', (req, res) => {
  const t = req.t || ((key) => key);
  try {
    const adminUser = requireDefaultAdmin(req, res, t);
    if (!adminUser) return;

    const provider = String(req.params.provider || '').toLowerCase();
    if (!VALID_PROVIDERS.includes(provider)) {
      return res.status(400).json({ error: 'Unsupported provider' });
    }

    const config = readAiConfig();
    delete config[provider];
    writeAiConfig(config);
    return res.json({ success: true });
  } catch (error) {
    console.error('Admin ai key delete error:', error);
    return res.status(500).json({ error: t('errors.internal') });
  }
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

const publicApi = { authRouter: router, readUsers, findUserByUsername };
module.exports = publicApi;
export type Module = typeof publicApi;
