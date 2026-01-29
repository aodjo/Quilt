const express = require('express');
const passport = require('passport');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const USERS_FILE = path.join(__dirname, '../data/users.json');

function readUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function writeUsers(data) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function upsertUser(profile) {
  const users = readUsers();
  const id = profile.id;
  users[id] = {
    id,
    email: profile.emails?.[0]?.value || '',
    name: profile.displayName || '',
    avatar: profile.photos?.[0]?.value || '',
    updatedAt: new Date().toISOString(),
  };
  if (!users[id].createdAt) {
    users[id].createdAt = users[id].updatedAt;
  }
  writeUsers(users);
  return users[id];
}

// GET /api/auth/me
router.get('/me', (req, res) => {
  res.json({ user: req.session?.user || null });
});

// GET /api/auth/google
router.get('/google', passport.authenticate('google', {
  scope: ['profile', 'email'],
}));

// GET /api/auth/google/callback
router.get('/google/callback',
  passport.authenticate('google', { failureRedirect: '/login?error=auth_failed' }),
  (req, res) => {
    // passport 성공 후 세션에 유저 저장
    req.session.user = req.user;
    res.redirect('/');
  }
);

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

module.exports = { authRouter: router, upsertUser };
