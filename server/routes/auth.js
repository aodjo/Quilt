const express = require('express');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const USERS_FILE = path.join(__dirname, '../data/users.json');

function readUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8')); }
  catch { return {}; }
}

function writeUsers(data) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function findUserByEmail(email) {
  const users = readUsers();
  const lower = email.toLowerCase();
  return Object.values(users).find(u => u.email.toLowerCase() === lower) || null;
}

function sanitizeUser(user) {
  const { passwordHash, mustChangePassword, ...safe } = user;
  return safe;
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: '이메일과 비밀번호를 입력하세요.' });
    }

    const user = findUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: '이메일 또는 비밀번호가 잘못되었습니다.' });
    }

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: '이메일 또는 비밀번호가 잘못되었습니다.' });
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
  // Read fresh from disk to get current mustChangePassword state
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

    // Update session
    req.session.user = sanitizeUser(user);
    res.json({ success: true });
  } catch (e) {
    console.error('Change password error:', e);
    res.status(500).json({ error: '비밀번호 변경에 실패했습니다.' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

module.exports = { authRouter: router, readUsers, findUserByEmail };
