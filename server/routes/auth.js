/**
 * Authentication routes.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { readNamespace, writeNamespace } = require('../lib/db');

const router = express.Router();
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = '1234';
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];
const DEFAULT_LOGIN_BRANDING = Object.freeze({
  logo: '',
  title: 'Quilt',
  description: '',
});

/**
 * Returns true when value looks like a logo image URL.
 *
 * @param {string} value
 * @return {boolean}
 */
function isLogoImageUrl(value) {
  return /^\/uploads\/|^https?:\/\//i.test(value);
}

/**
 * Reads all users.
 *
 * @return {Object<string, any>}
 */
function readUsers() {
  return readNamespace('users', {});
}

/**
 * Writes all users.
 *
 * @param {Object<string, any>} data
 * @return {void}
 */
function writeUsers(data) {
  writeNamespace('users', data);
}

/**
 * Ensures default admin account exists.
 *
 * @return {void}
 */
function ensureDefaultAdminUser() {
  const users = readUsers();
  const existing = Object.values(users).find((u) => u.username.toLowerCase() === DEFAULT_ADMIN_USERNAME);
  if (existing) {
    const isDefaultPassword = bcrypt.compareSync(DEFAULT_ADMIN_PASSWORD, existing.passwordHash || '');
    if (isDefaultPassword && !existing.mustChangePassword) {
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

  users[id] = {
    id,
    username: DEFAULT_ADMIN_USERNAME,
    passwordHash: bcrypt.hashSync(DEFAULT_ADMIN_PASSWORD, 10),
    mustChangePassword: true,
    name: 'Admin',
    profileImage: '',
    createdAt: now,
    updatedAt: now,
  };

  writeUsers(users);
}

/**
 * Finds user by username.
 *
 * @param {string} username
 * @return {Object|null}
 */
function findUserByUsername(username) {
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
function sanitizeUser(user) {
  const { passwordHash, mustChangePassword, ...safe } = user;
  safe.name = safe.name || '';
  safe.profileImage = safe.profileImage || '';
  return safe;
}

/**
 * Returns true when user is default admin.
 *
 * @param {Object} user
 * @return {boolean}
 */
function isDefaultAdmin(user) {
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
function requireDefaultAdmin(req, res, t) {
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
function toAdminUser(user) {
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
function readTeams() {
  return readNamespace('teams', {});
}

/**
 * Writes teams map.
 *
 * @param {Object<string, any>} teams
 * @return {void}
 */
function writeTeams(teams) {
  writeNamespace('teams', teams);
}

/**
 * Reads invites map.
 *
 * @return {Object<string, any>}
 */
function readInvites() {
  return readNamespace('invites', {});
}

/**
 * Writes invites map.
 *
 * @param {Object<string, any>} invites
 * @return {void}
 */
function writeInvites(invites) {
  writeNamespace('invites', invites);
}

/**
 * Reads AI config map.
 *
 * @return {Object<string, any>}
 */
function readAiConfig() {
  return readNamespace('ai-config', {});
}

/**
 * Writes AI config map.
 *
 * @param {Object<string, any>} config
 * @return {void}
 */
function writeAiConfig(config) {
  writeNamespace('ai-config', config);
}

/**
 * Sanitizes login branding payload and applies defaults.
 *
 * @param {any} value
 * @return {{ logo: string, title: string, description: string }}
 */
function sanitizeLoginBranding(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const rawLogo = String(raw.logo || '').trim();
  const logo = isLogoImageUrl(rawLogo) ? rawLogo.slice(0, 512) : DEFAULT_LOGIN_BRANDING.logo;
  const title = String(raw.title || '').trim().slice(0, 60) || DEFAULT_LOGIN_BRANDING.title;
  const description = String(raw.description || '').trim().slice(0, 160);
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
  const needsRewrite = !rawBranding
    || typeof rawBranding !== 'object'
    || Array.isArray(rawBranding)
    || rawBranding.logo !== branding.logo
    || rawBranding.title !== branding.title
    || rawBranding.description !== branding.description;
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
function writeLoginBranding(value) {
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
function maskKey(key) {
  if (!key || key.length < 8) return key ? '***' : '';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/**
 * Returns team list with member details.
 *
 * @return {Object[]}
 */
function buildAdminTeams() {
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

router.post('/login', async (req, res) => {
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
    req.session.user = safe;
    return res.json({ user: safe, mustChangePassword: !!user.mustChangePassword });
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
    if (newPassword.length < 4) {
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

    req.session.user = sanitizeUser(user);
    return res.json({ success: true });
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
    const pendingInvites = Object.values(invites).filter(inv => inv.status === 'pending').length;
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

    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();
    if (!username || !password) {
      return res.status(400).json({ error: t('auth.loginRequiredFields') });
    }
    if (password.length < 4) {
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
    const newPassword = String(req.body?.password || DEFAULT_ADMIN_PASSWORD);
    if (!newPassword || newPassword.length < 4) {
      return res.status(400).json({ error: t('auth.changePasswordTooShort') });
    }

    const users = readUsers();
    const user = users[userId];
    if (!user) {
      return res.status(404).json({ error: t('auth.userNotFound') });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = true;
    user.updatedAt = Date.now();
    writeUsers(users);
    return res.json({ success: true });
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
      if (String(invite.username || '').toLowerCase() === String(target.username || '').toLowerCase()) {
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

module.exports = { authRouter: router, readUsers, findUserByUsername };
