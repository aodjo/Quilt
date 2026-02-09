/**
 * Authentication Routes - User login, logout, and profile management.
 *
 * Handles user authentication via bcrypt password hashing,
 * session management, and profile updates.
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');

const router = express.Router();

/** Path to users JSON file. */
const USERS_FILE = path.join(__dirname, '../data/users.json');

/**
 * Reads all users from storage.
 *
 * @returns {Object} Map of user ID to user data
 */
function readUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8')); }
  catch { return {}; }
}

/**
 * Writes users data to storage.
 *
 * @param {Object} data - Map of user ID to user data
 */
function writeUsers(data) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Finds a user by username (case-insensitive).
 *
 * @param {string} username - Username to search for
 * @returns {Object|null} User data or null if not found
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
 * @returns {Object} Sanitized user data safe for client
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
      return res.status(400).json({ error: '아이디와 비밀번호를 입력하세요.' });
    }

    const user = findUserByUsername(username);
    if (!user) {
      return res.status(401).json({ error: '아이디 또는 비밀번호가 잘못되었습니다.' });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: '아이디 또는 비밀번호가 잘못되었습니다.' });
    }

    const safe = sanitizeUser(user);
    req.session.user = safe;
    res.json({ user: safe, mustChangePassword: !!user.mustChangePassword });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: '로그인에 실패했습니다.' });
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
      return res.status(401).json({ error: '로그인이 필요합니다.' });
    }

    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: '현재 비밀번호와 새 비밀번호를 입력하세요.' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ error: '새 비밀번호는 4자 이상이어야 합니다.' });
    }

    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });
    }

    const match = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: '현재 비밀번호가 잘못되었습니다.' });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    user.updatedAt = Date.now();
    writeUsers(users);

    req.session.user = sanitizeUser(user);
    res.json({ success: true });
  } catch (e) {
    console.error('Change password error:', e);
    res.status(500).json({ error: '비밀번호 변경에 실패했습니다.' });
  }
});

// PUT /api/auth/profile
router.put('/profile', (req, res) => {
  try {
    if (!req.session?.user) {
      return res.status(401).json({ error: '로그인이 필요합니다.' });
    }

    const { name, profileImage } = req.body;
    const users = readUsers();
    const user = users[req.session.user.id];
    if (!user) {
      return res.status(404).json({ error: '사용자를 찾을 수 없습니다.' });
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
    res.status(500).json({ error: '프로필 변경에 실패했습니다.' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

module.exports = { authRouter: router, readUsers, findUserByUsername };
