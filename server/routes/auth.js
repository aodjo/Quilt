/**
 * Authentication Routes - User login, logout, and profile management.
 *
 * Handles user authentication via bcrypt password hashing,
 * session management, and profile updates.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { readNamespace, writeNamespace } = require('../lib/db');

const router = express.Router();

/**
 * Reads all users from storage.
 *
 * @return {Object} Map of user ID to user data
 */
function readUsers() {
  return readNamespace('users', {});
}

/**
 * Writes users data to storage.
 *
 * @param {Object} data - Map of user ID to user data
 */
function writeUsers(data) {
  writeNamespace('users', data);
}

/**
 * Finds a user by username (case-insensitive).
 *
 * @param {string} username - Username to search for
 * @return {Object|null} User data or null if not found
 */
function findUserByUsername(username) {
  const users = readUsers();
  const lower = username.toLowerCase();
  return Object.values(users).find(u => u.username.toLowerCase() === lower) || null;
}

/**
 * Creates a safe user object for client response.
 *
 * Removes sensitive fields (passwordHash, mustChangePassword)
 * and ensures profile fields have default values.
 *
 * @param {Object} user - Full user data
 * @return {Object} Sanitized user data safe for client
 */
function sanitizeUser(user) {
  const { passwordHash, mustChangePassword, ...safe } = user;
  safe.name = safe.name || '';
  safe.profileImage = safe.profileImage || '';
  return safe;
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: '?꾩씠?붿? 鍮꾨?踰덊샇瑜??낅젰?섏꽭??' });
    }

    const user = findUserByUsername(username);
    if (!user) {
      return res.status(401).json({ error: '?꾩씠???먮뒗 鍮꾨?踰덊샇媛 ?섎せ?섏뿀?듬땲??' });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: '?꾩씠???먮뒗 鍮꾨?踰덊샇媛 ?섎せ?섏뿀?듬땲??' });
    }

    const safe = sanitizeUser(user);
    req.session.user = safe;
    res.json({ user: safe, mustChangePassword: !!user.mustChangePassword });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: '濡쒓렇?몄뿉 ?ㅽ뙣?덉뒿?덈떎.' });
  }
});

// GET /api/auth/me
router.get('/me', (req, res) => {
  if (!req.session?.user) return res.json({ user: null });
  const users = readUsers();
  const user = users[req.session.user.id];
  if (!user) return res.json({ user: null });
  res.json({ user: sanitizeUser(user), mustChangePassword: !!user.mustChangePassword });
});

// POST /api/auth/change-password
router.post('/change-password', async (req, res) => {
  try {
    if (!req.session?.user) {
      return res.status(401).json({ error: '濡쒓렇?몄씠 ?꾩슂?⑸땲??' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: '?꾩옱 鍮꾨?踰덊샇? ??鍮꾨?踰덊샇瑜??낅젰?섏꽭??' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ error: '??鍮꾨?踰덊샇??4???댁긽?댁뼱???⑸땲??' });
    }

    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: '?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎.' });
    }

    const match = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: '?꾩옱 鍮꾨?踰덊샇媛 ?섎せ?섏뿀?듬땲??' });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    user.updatedAt = Date.now();
    writeUsers(users);

    req.session.user = sanitizeUser(user);
    res.json({ success: true });
  } catch (e) {
    console.error('Change password error:', e);
    res.status(500).json({ error: '鍮꾨?踰덊샇 蹂寃쎌뿉 ?ㅽ뙣?덉뒿?덈떎.' });
  }
});

// PUT /api/auth/profile
router.put('/profile', (req, res) => {
  try {
    if (!req.session?.user) {
      return res.status(401).json({ error: '濡쒓렇?몄씠 ?꾩슂?⑸땲??' });
    }

    const { name, profileImage } = req.body;
    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: '?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎.' });
    }

    if (typeof name === 'string') user.name = name.trim();
    if (typeof profileImage === 'string') user.profileImage = profileImage;
    user.updatedAt = Date.now();
    writeUsers(users);

    const safe = sanitizeUser(user);
    req.session.user = safe;
    res.json({ user: safe });
  } catch (e) {
    console.error('Update profile error:', e);
    res.status(500).json({ error: '?꾨줈??蹂寃쎌뿉 ?ㅽ뙣?덉뒿?덈떎.' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

module.exports = { authRouter: router, readUsers, findUserByUsername };
