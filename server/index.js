/**
 * Quilt Server - Main entry point for the notes application backend.
 *
 * Sets up Express server with:
 * - Session management via SQLite storage
 * - CORS for cross-origin requests
 * - Authentication middleware
 * - API routes for pages, AI, and auth
 * - Static file serving for uploads and client build
 */
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const session = require('express-session');
const { SQLiteSessionStore } = require('./lib/sqlite-session-store');

const apiRouter = require('./routes/api');
const aiRouter = require('./routes/ai');
const { authRouter } = require('./routes/auth');
const { requireAuth } = require('./middleware/auth');
const { i18nMiddleware } = require('./lib/i18n');

const app = express();

/** Server port, configurable via PORT environment variable. */
const PORT = process.env.PORT || 3001;

app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json({ limit: '5mb' }));

app.use(session({
  store: new SQLiteSessionStore({ ttlMs: 86400 * 7 * 1000 }),
  secret: process.env.SESSION_SECRET || 'notes-app-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 86400 * 7 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  },
}));
app.use(i18nMiddleware);

const uploadsDir = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

app.use('/api/auth', authRouter);
app.use('/api', requireAuth);
app.use('/api/ai', aiRouter);
app.use('/api', apiRouter);

const clientDist = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

app.use((err, req, res, _next) => {
  console.error('[ERROR]', err.message || err);
  const t = req.t || ((key) => key);
  res.status(err.status || 500).json({
    error: err.message || t('errors.internal'),
  });
});

app.listen(PORT, () => {
  console.log('');
  console.log(`  Quilt server running (http://localhost:${PORT})`);
  console.log('');
});
