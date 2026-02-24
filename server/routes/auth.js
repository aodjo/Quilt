/**
 * Authentication routes.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { readNamespace, writeNamespace } = require('../lib/db');

const router = express.Router();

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

router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

module.exports = { authRouter: router, readUsers, findUserByUsername };
