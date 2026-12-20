/**
 * Quilt Server - Main entry point for the notes application backend.
 *
 * Sets up Express server with:
 * - Environment loading from server/.env (Node native, no dotenv dependency)
 * - Session management via SQLite storage
 * - CORS for cross-origin requests
 * - Security headers (CSP, nosniff) and secure session cookies
 * - Authentication middleware
 * - API routes for pages, AI, and auth
 * - Static file serving for uploads and client build
 * - Graceful shutdown that checkpoints and closes the database
 */
const { loadEnv } = require('./lib/env.ts') as import('./lib/env.ts').Module;

loadEnv();

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const session = require('express-session');
const { SQLiteSessionStore } =
  require('./lib/sqlite-session-store.ts') as import('./lib/sqlite-session-store.ts').Module;

const apiRouter = require('./routes/api.ts') as import('./routes/api.ts').Module;
const aiRouter = require('./routes/ai.ts') as import('./routes/ai.ts').Module;
const { authRouter } = require('./routes/auth.ts') as import('./routes/auth.ts').Module;
const { requireAuth } = require('./middleware/auth.ts') as import('./middleware/auth.ts').Module;
const { i18nMiddleware } = require('./lib/i18n.ts') as import('./lib/i18n.ts').Module;
const { closeDatabase } = require('./lib/db.ts') as import('./lib/db.ts').Module;

const app = express();

/** Server port, configurable via PORT environment variable. */
const PORT = process.env.PORT || 3001;

/** True when the process is running with NODE_ENV=production. */
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

/** Placeholder secret that used to ship as the fallback - never acceptable. */
const DEFAULT_SESSION_SECRET = 'notes-app-secret-change-me';

/** How long shutdown waits for in-flight connections before forcing exit. */
const SHUTDOWN_TIMEOUT_MS = 10000;

// ── Configuration ──

/**
 * Reads a boolean-ish environment flag ("1", "true", "yes", "on").
 *
 * @param {string} name
 * @param {boolean} fallback Value used when the variable is unset or empty.
 * @return {boolean}
 */
function envFlag(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

/**
 * Resolves the session secret, refusing to run insecurely in production.
 *
 * Production requires a real SESSION_SECRET: a missing, empty or default value
 * aborts the boot. Outside production (the documented local-development escape
 * hatch) the server generates a random per-process secret and warns loudly on
 * every boot - sessions then die with the process, and the committed
 * placeholder is never used to sign cookies anywhere.
 *
 * @return {string}
 */
function resolveSessionSecret() {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured && configured !== DEFAULT_SESSION_SECRET) return configured;

  const suggestion = crypto.randomBytes(32).toString('hex');
  if (IS_PRODUCTION) {
    console.error('');
    console.error('  [FATAL] SESSION_SECRET is missing, empty, or still the shipped default.');
    console.error('  Session cookies would be forgeable by anyone who has read this repository.');
    console.error('');
    console.error('  Add a unique random value to server/.env (or the process environment):');
    console.error(`    SESSION_SECRET=${suggestion}`);
    console.error('');
    process.exit(1);
  }

  console.warn('');
  console.warn('  [WARN] SESSION_SECRET is missing, empty, or still the shipped default.');
  console.warn('  Falling back to a random secret for THIS PROCESS ONLY - every restart');
  console.warn('  logs every user out. This fallback is refused when NODE_ENV=production.');
  console.warn('  Fix it by adding to server/.env:');
  console.warn(`    SESSION_SECRET=${suggestion}`);
  console.warn('');
  return suggestion;
}

/** Session cookie secure flag: SECURE_COOKIES, defaulting to on in production. */
const SECURE_COOKIES = envFlag('SECURE_COOKIES', IS_PRODUCTION);

// ── Security Headers ──

/**
 * Conservative Content-Security-Policy applied to every response.
 *
 * Allowances the running app genuinely needs:
 * - style-src 'unsafe-inline' + jsDelivr: Vite emits inline styles and
 *   client/src/index.css @imports the Pretendard webfont CSS from jsDelivr.
 * - font-src jsDelivr: the font files that stylesheet pulls in.
 * - img-src data:/blob:/https:: uploads, pasted cover image URLs and Open
 *   Graph preview images fetched from arbitrary sites.
 * Scripts stay locked to 'self' - no 'unsafe-inline', no 'unsafe-eval'.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' data: https://cdn.jsdelivr.net",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// Behind nginx/Caddy/Traefik: honour X-Forwarded-Proto so secure cookies work.
app.set('trust proxy', 1);

app.use(
  cors({
    origin: process.env.CLIENT_URL || 'http://localhost:5173',
    credentials: true,
  }),
);
app.use(express.json({ limit: '5mb' }));

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(
  session({
    store: new SQLiteSessionStore({ ttlMs: 86400 * 7 * 1000 }),
    secret: resolveSessionSecret(),
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 86400 * 7 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: SECURE_COOKIES,
    },
  }),
);
app.use(i18nMiddleware);

// ── Static Uploads ──

const uploadsDir = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
// Uploads stay public (the login-branding logo is fetched before sign-in), so
// they are served defensively instead: never sniffed into an active type and
// never rendered as a document on this origin. <img>/<link> loads are
// unaffected by Content-Disposition, only top-level navigation is.
app.use(
  '/uploads',
  express.static(uploadsDir, {
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'attachment');
    },
  }),
);

// ── API Routes ──

app.use('/api/auth', authRouter);
app.use('/api', requireAuth);
app.use('/api/ai', aiRouter);
app.use('/api', apiRouter);

// Unmatched API paths must not fall through to the SPA catch-all below, which
// would answer 200 + index.html and surface in the client as a JSON parse error.
app.use('/api', (req, res) => {
  const t = req.t || ((key) => key);
  res.status(404).json({ error: t('errors.notFound') });
});

// ── Client Build ──

const clientDist = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const t = req.t || ((key) => key);

  if (status >= 500) {
    console.error('[ERROR]', err.stack || err.message || err);
  } else {
    console.error('[ERROR]', err.message || err);
  }

  // Streaming responses (AI SSE) may already be committed.
  if (res.headersSent) {
    next(err);
    return;
  }

  // 4xx messages are written for users; 5xx details stay in the server log.
  res.status(status).json({
    error: status >= 500 ? t('errors.internal') : err.message || t('errors.internal'),
  });
});

// ── Startup & Shutdown ──

const server = app.listen(PORT, () => {
  console.log('');
  console.log(`  Quilt server running (http://localhost:${PORT})`);
  console.log('');
});

/** Guards against re-entrant shutdown when several signals/errors arrive. */
let shuttingDown = false;

/**
 * Stops accepting connections, then checkpoints and closes SQLite before exit.
 *
 * Without the checkpoint the -wal file keeps most recent writes, so an operator
 * copying quilt.db alone would lose them.
 *
 * @param {string} reason
 * @param {number} code Process exit code.
 * @return {void}
 */
function shutdown(reason: string, code: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('');
  console.log(`  Quilt server shutting down (${reason})...`);

  /** Closes the database and exits, exactly once. */
  const finish = () => {
    try {
      closeDatabase();
    } catch (err) {
      console.error('[shutdown] Failed to close database:', err.message || err);
    }
    process.exit(code);
  };

  const forceTimer = setTimeout(() => {
    console.error('[shutdown] Connections still open after timeout, exiting anyway.');
    finish();
  }, SHUTDOWN_TIMEOUT_MS);

  server.close(() => {
    clearTimeout(forceTimer);
    finish();
  });
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err && err.stack ? err.stack : err);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled rejection:', reason instanceof Error ? reason.stack : reason);
  shutdown('unhandledRejection', 1);
});
