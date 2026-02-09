/**
 * Quilt Server - Main entry point for the notes application backend.
 *
 * Sets up Express server with:
 * - Session management via file-based storage
 * - CORS for cross-origin requests
 * - Authentication middleware
 * - API routes for pages, AI, and auth
 * - Static file serving for uploads and client build
 * - Interactive CLI for server administration
 */
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const session = require('express-session');
const FileStore = require('session-file-store')(session);

const apiRouter = require('./routes/api');
const aiRouter = require('./routes/ai');
const { authRouter } = require('./routes/auth');
const { requireAuth } = require('./middleware/auth');
const { runCommand, showHelp } = require('./cli');

const app = express();

/** Server port, configurable via PORT environment variable. */
const PORT = process.env.PORT || 3001;

// ── Middleware ──
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json({ limit: '5mb' }));

// Session
const sessionsDir = path.join(__dirname, 'data', 'sessions');
if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir, { recursive: true });

app.use(session({
  store: new FileStore({
    path: sessionsDir,
    ttl: 86400 * 7,
    retries: 0,
  }),
  secret: process.env.SESSION_SECRET || 'notes-app-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 86400 * 7 * 1000,
    httpOnly: true,
    sameSite: 'lax',
  },
}));

// ── Static: uploaded files ──
const uploadsDir = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

// ── Routes ──
app.use('/api/auth', authRouter);
app.use('/api', requireAuth);
app.use('/api/ai', aiRouter);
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
  console.log('');
  console.log(`  Quilt 서버 실행 중 (http://localhost:${PORT})`);
  console.log(`  관리 명령어를 입력하세요. help로 도움말 확인.`);
  console.log('');

  // Interactive REPL for admin commands
  if (process.stdin.isTTY || process.env.QUILT_INTERACTIVE === '1' || process.stdin.readable) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: 'quilt> ',
    });

    rl.prompt();

    rl.on('line', async (line) => {
      await runCommand(line);
      rl.prompt();
    });

    rl.on('close', () => {
      console.log('\n서버를 종료합니다.');
      process.exit(0);
    });
  }
});
