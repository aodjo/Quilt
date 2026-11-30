/**
 * Child-process entry point for the integration harness.
 *
 * Why a child process instead of require() with a busted cache: the server
 * does all of its work at require time. lib/db.ts opens SQLite, routes/auth.ts
 * seeds the admin account and prints its one-time password, routes/api.ts runs
 * a migration, lib/rate-limit.ts keeps its buckets in module state, and
 * index.ts calls app.listen() without ever exporting the server. Re-requiring
 * that per suite would mean unwinding better-sqlite3 handles and every piece of
 * module state by hand, and any leak between suites would surface as a flake in
 * exactly the security tests this suite exists to protect. One real server per
 * suite, in its own process, has none of that ambiguity.
 *
 * PORT=0 lets the OS choose a free port, but index.ts logs the literal "0", so
 * the assigned port is read off the listening socket and sent back over the IPC
 * channel rather than scraped from the startup banner.
 */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

/** Marker the harness sets so this file stays inert if it is ever run directly. */
const BOOTSTRAP_MARKER = '1';

/** The real, non-disposable data directory that tests must never touch. */
const PRODUCTION_DATA_DIR = path.join(__dirname, '..', '..', 'data');

/**
 * Legacy session directory that lib/sqlite-session-store.ts still hardcodes.
 *
 * That module runs its one-time import out of <server>/data/sessions and then
 * deletes the directory, and it does not honour QUILT_DATA_DIR - so booting a
 * server against a scratch database would consume and remove the operator's
 * real legacy sessions. It is empty or absent on any install that has already
 * migrated (the normal case); if it is still there, refuse to run rather than
 * destroy it.
 */
const LEGACY_SESSIONS_DIR = path.join(PRODUCTION_DATA_DIR, 'sessions');

// ── Safety ──

/**
 * Resolves a path through symlinks, falling back to the plain resolution.
 *
 * macOS reports /var/folders/... from os.tmpdir() but /private/var/folders/...
 * from realpath, so both sides of the containment check must be normalized.
 *
 * @param {string} target
 * @return {string}
 */
function realpath(target: string) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Aborts the boot unless QUILT_DATA_DIR points at a throwaway temp directory.
 *
 * This runs in the child as well as the parent: it is the last line of defence
 * between a test run and the operator's real database.
 *
 * @return {void}
 */
function assertScratchDataDir() {
  const configured = process.env.QUILT_DATA_DIR;
  if (!configured) {
    throw new Error('QUILT_DATA_DIR must be set before the test server starts.');
  }

  const resolved = realpath(configured);
  const tmpRoot = realpath(os.tmpdir());
  if (resolved !== tmpRoot && !resolved.startsWith(tmpRoot + path.sep)) {
    throw new Error(`QUILT_DATA_DIR must live under ${tmpRoot}, got ${resolved}`);
  }
  if (resolved === realpath(PRODUCTION_DATA_DIR)) {
    throw new Error('QUILT_DATA_DIR must never resolve to the real server/data directory.');
  }
  if (fs.existsSync(LEGACY_SESSIONS_DIR)) {
    throw new Error(
      `${LEGACY_SESSIONS_DIR} still exists. lib/sqlite-session-store.ts imports and then deletes ` +
        'that directory regardless of QUILT_DATA_DIR, so a test run would destroy it. ' +
        'Start the real server once (or back the directory up and remove it) before running the tests.',
    );
  }
}

// ── Port Reporting ──

/**
 * Reports the real port of every socket that starts listening in this process.
 *
 * @return {void}
 */
function reportListeningPorts() {
  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function listen(...args) {
    this.once('listening', () => {
      const address = this.address();
      if (address && typeof address === 'object' && process.send) {
        process.send({ type: 'listening', port: address.port });
      }
    });
    return originalListen.apply(this, args);
  };
}

// ── Boot ──

if (process.env.QUILT_TEST_BOOTSTRAP === BOOTSTRAP_MARKER && typeof process.send === 'function') {
  assertScratchDataDir();
  reportListeningPorts();
  require('../../index.ts');
}

const publicApi = { assertScratchDataDir, PRODUCTION_DATA_DIR };
module.exports = publicApi;
export type Module = typeof publicApi;
