const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;

const apiRouter = require('./routes/api');
const { authRouter, upsertUser } = require('./routes/auth');
const { requireAuth } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3001;

// ── Google OAuth Config ──
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_CALLBACK_URL = process.env.GOOGLE_CALLBACK_URL || `http://localhost:${PORT}/api/auth/google/callback`;
const AUTH_ENABLED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);

if (!AUTH_ENABLED) {
  console.warn('[WARN] GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set. Auth disabled — all requests allowed.');
}

// ── Middleware ──
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json());

// Session
const sessionsDir = path.join(__dirname, 'data', 'sessions');
if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });

app.use(session({
  store: new FileStore({
    path: sessionsDir,
    ttl: 86400 * 7, // 7 days
    retries: 0,
  }),
  secret: process.env.SESSION_SECRET || 'notes-app-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 86400 * 7 * 1000, // 7 days
    httpOnly: true,
    sameSite: 'lax',
  },
}));

// Passport
passport.serializeUser((user, done) => done(null, user));
passport.deserializeUser((user, done) => done(null, user));

if (AUTH_ENABLED) {
  passport.use(new GoogleStrategy({
    clientID: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL: GOOGLE_CALLBACK_URL,
  }, (accessToken, refreshToken, profile, done) => {
    const user = upsertUser(profile);
    done(null, user);
  }));
}

app.use(passport.initialize());
app.use(passport.session());

// ── Routes ──
app.use('/api/auth', authRouter);

// Apply auth middleware only when OAuth is configured
if (AUTH_ENABLED) {
  app.use('/api', requireAuth);
}

app.use('/api', apiRouter);

// Production: serve React build
const clientDist = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Global error handler
app.use((err, req, res, _next) => {
  console.error('[ERROR]', err.message || err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
  });
});

app.listen(PORT, () => {
  console.log(`API server running at http://localhost:${PORT}`);
  if (AUTH_ENABLED) {
    console.log('Google OAuth enabled');
  } else {
    console.log('Auth disabled (set GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET to enable)');
  }
});
