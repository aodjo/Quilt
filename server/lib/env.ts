/**
 * Environment loading for the Quilt server.
 *
 * Node 24 parses dotenv-style files natively (process.loadEnvFile), so the
 * server-local `.env` can be honoured without adding a dependency.
 *
 * Recognised variables are documented in server/.env.example, plus:
 *   QUILT_DATA_DIR - directory holding quilt.db and the legacy filesystem
 *     import folders. Defaults to <server>/data. Point it at a throwaway
 *     directory to run the server against a scratch database (this is how
 *     server/test keeps tests away from real data), or at a mounted volume to
 *     keep application data outside the checkout. Note that static uploads are
 *     still served from <server>/data/uploads regardless of this setting.
 */
const fs = require('fs');
const path = require('path');

/** Absolute path of the server-local .env file. */
const ENV_FILE = path.join(__dirname, '..', '.env');

/**
 * Loads <server>/.env into process.env when that file exists.
 *
 * Values already present in the real environment win over the file, matching
 * Node's `--env-file` semantics. Never throws: a missing or unreadable .env is
 * a no-op so the server still boots from container/systemd environment vars.
 *
 * @return {boolean} true when a .env file was read, false otherwise.
 */
function loadEnv() {
  try {
    if (!fs.existsSync(ENV_FILE)) return false;
    process.loadEnvFile(ENV_FILE);
    return true;
  } catch (err) {
    console.warn(`[env] Ignoring ${ENV_FILE}: ${err.message || err}`);
    return false;
  }
}

const publicApi = { loadEnv, ENV_FILE };
module.exports = publicApi;
export type Module = typeof publicApi;
