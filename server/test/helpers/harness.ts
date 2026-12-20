/**
 * Integration harness for the Quilt server.
 *
 * Per suite it creates a throwaway data directory, boots a real server on an
 * ephemeral port in its own process (see helpers/bootstrap.ts for why), hands
 * back a fetch client that persists cookies, and tears everything down again.
 *
 * Nothing here touches the operator's database: every instance runs with
 * QUILT_DATA_DIR pointed at a fresh mkdtemp directory, and startServer refuses
 * to boot if that is not true.
 */
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BOOTSTRAP_PATH = path.join(__dirname, 'bootstrap.ts');
const SERVER_ROOT = path.join(__dirname, '..', '..');

/** Where routes/api.ts writes uploads; it is not covered by QUILT_DATA_DIR. */
const UPLOADS_DIR = path.join(SERVER_ROOT, 'data', 'uploads');

/** The real, non-disposable data directory that tests must never touch. */
const PRODUCTION_DATA_DIR = path.join(SERVER_ROOT, 'data');

/**
 * Legacy session directory that lib/sqlite-session-store.ts still hardcodes.
 *
 * That module imports <server>/data/sessions into whatever database is open and
 * then deletes the directory, ignoring QUILT_DATA_DIR, so a test run against a
 * scratch database would destroy real data. Refuse to boot while it exists.
 */
const LEGACY_SESSIONS_DIR = path.join(PRODUCTION_DATA_DIR, 'sessions');

/** Line index.ts prints once every module-level side effect has finished. */
const READY_PATTERN = /Quilt server running/;

const START_TIMEOUT_MS = 30000;
const STOP_TIMEOUT_MS = 10000;

// ── Paths ──

/**
 * Resolves a path through symlinks, falling back to the plain resolution.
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
 * Throws unless the given directory is a disposable temp directory.
 *
 * @param {string} dir
 * @return {string} The resolved directory.
 */
function assertScratchDataDir(dir: string) {
  if (!dir) throw new Error('QUILT_DATA_DIR must be set before the test server starts.');

  const resolved = realpath(dir);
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
  return resolved;
}

/**
 * Creates an empty throwaway data directory.
 *
 * @return {string}
 */
function createDataDir() {
  return fs.mkdtempSync(path.join(realpath(os.tmpdir()), 'quilt-test-'));
}

// ── Cookie Jar ──

/**
 * Creates a minimal cookie jar: name to value, with expiry handling.
 *
 * Scope, path and domain are ignored on purpose - every request in a suite
 * goes to one origin, so a flat map is the whole contract that is needed.
 *
 * @return {{ apply: (response: Response) => void, header: () => string, get: (name: string) => string|undefined, size: () => number }}
 */
function createCookieJar() {
  const cookies = new Map();

  /**
   * Returns true when a Set-Cookie attribute list marks the cookie as expired.
   *
   * @param {string[]} attributes
   * @return {boolean}
   */
  function isExpired(attributes: string[]) {
    return attributes.some((attribute) => {
      const separator = attribute.indexOf('=');
      const name = (separator === -1 ? attribute : attribute.slice(0, separator))
        .trim()
        .toLowerCase();
      const value = separator === -1 ? '' : attribute.slice(separator + 1).trim();
      if (name === 'max-age') return Number(value) <= 0;
      if (name === 'expires') return Date.parse(value) <= Date.now();
      return false;
    });
  }

  return {
    /**
     * Absorbs every Set-Cookie header on a response.
     *
     * @param {Response} response
     * @return {void}
     */
    apply(response: Response) {
      for (const raw of response.headers.getSetCookie()) {
        const [pair, ...attributes] = raw.split(';');
        const separator = pair.indexOf('=');
        if (separator === -1) continue;
        const name = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (isExpired(attributes)) cookies.delete(name);
        else cookies.set(name, value);
      }
    },

    /**
     * Serializes the jar into a Cookie request header.
     *
     * @return {string}
     */
    header() {
      return Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; ');
    },

    /**
     * Reads one raw cookie value.
     *
     * @param {string} name
     * @return {string|undefined}
     */
    get(name: string) {
      return cookies.get(name);
    },

    /**
     * Number of stored cookies.
     *
     * @return {number}
     */
    size() {
      return cookies.size;
    },
  };
}

// ── HTTP Client ──

/**
 * Creates an HTTP client bound to one server, with its own cookie jar.
 *
 * Responses are returned as plain objects so assertions never have to await a
 * second time: { status, headers, text, body }, where body is the parsed JSON
 * or null when the payload is not JSON.
 *
 * @param {string} baseUrl
 * @return {Object}
 */
function createClient(baseUrl: string): Record<string, any> {
  const jar = createCookieJar();

  /**
   * Performs one request, carrying cookies in and out.
   *
   * @param {string} method
   * @param {string} target Path (or absolute URL) to request.
   * @param {{ body?: any, form?: FormData, headers?: Object<string, string> }} [options]
   * @return {Promise<{ status: number, headers: Headers, text: string, body: any, contentType: string }>}
   */
  async function request(method: string, target: string, options: Record<string, any> = {}) {
    const headers: Record<string, string> = { 'x-app-locale': 'en', ...(options.headers || {}) };
    if (jar.size()) headers.cookie = jar.header();

    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (options.form) {
      init.body = options.form;
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    const response = await fetch(new URL(target, baseUrl), init);
    jar.apply(response);

    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    return {
      status: response.status,
      headers: response.headers,
      contentType: response.headers.get('content-type') || '',
      text,
      body,
    };
  }

  return {
    request,
    /**
     * GET request.
     *
     * @param {string} target
     * @param {Object} [options]
     * @return {Promise<Object>}
     */
    get: (target: string, options?: any) => request('GET', target, options),
    /**
     * POST request with an optional JSON body.
     *
     * @param {string} target
     * @param {any} [body]
     * @param {Object} [options]
     * @return {Promise<Object>}
     */
    post: (target: string, body?: any, options: Record<string, any> = {}) =>
      request('POST', target, { ...options, body }),
    /**
     * PUT request with an optional JSON body.
     *
     * @param {string} target
     * @param {any} [body]
     * @param {Object} [options]
     * @return {Promise<Object>}
     */
    put: (target: string, body?: any, options: Record<string, any> = {}) =>
      request('PUT', target, { ...options, body }),
    /**
     * DELETE request with an optional JSON body.
     *
     * @param {string} target
     * @param {any} [body]
     * @param {Object} [options]
     * @return {Promise<Object>}
     */
    del: (target: string, body?: any, options: Record<string, any> = {}) =>
      request('DELETE', target, { ...options, body }),
    /**
     * POST a multipart/form-data body.
     *
     * @param {string} target
     * @param {FormData} form
     * @return {Promise<Object>}
     */
    postForm: (target: string, form: FormData) => request('POST', target, { form }),
    /**
     * Current express-session cookie value, used by the fixation assertions.
     *
     * @return {string|undefined}
     */
    sessionId: () => jar.get('connect.sid'),
  };
}

// ── Server Lifecycle ──

/**
 * Boots one real Quilt server against a throwaway database.
 *
 * Resolves only once the child has reported its listening port over IPC *and*
 * printed its ready line, so everything the server logs at boot (including the
 * one-time admin password) is already captured in stdout().
 *
 * @param {{ dataDir?: string, env?: Object<string, string> }} [options]
 *   dataDir reuses an existing scratch directory, which is how restart
 *   behaviour is tested; omit it for a fresh install.
 * @return {Promise<Object>} Server handle.
 */
async function startServer(options: Record<string, any> = {}) {
  const dataDir = options.dataDir || createDataDir();
  const ownsDataDir = !options.dataDir;

  /** Removes a scratch directory this call created, on any startup failure. */
  const discardDataDir = () => {
    if (ownsDataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    assertScratchDataDir(dataDir);
  } catch (error) {
    discardDataDir();
    throw error;
  }

  const child = fork(BOOTSTRAP_PATH, [], {
    cwd: SERVER_ROOT,
    // Never inherit the parent's execArgv: the suite itself runs under
    // `node --test`, and passing that flag down would make the child try to
    // run the bootstrap as a test file.
    execArgv: [],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      QUILT_TEST_BOOTSTRAP: '1',
      QUILT_DATA_DIR: dataDir,
      SESSION_SECRET: 'quilt-integration-test-session-secret',
      SECURE_COOKIES: 'false',
      NODE_ENV: 'test',
      PORT: '0',
    },
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const listening = new Promise((resolve, reject) => {
    let listeningPort = null;

    /** Resolves once the port is known and the ready line has been flushed. */
    const settle = () => {
      if (listeningPort === null || !READY_PATTERN.test(stdout)) return;
      cleanup();
      resolve(listeningPort);
    };

    /** Detaches every listener this promise installed. */
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.stdout.off('data', settle);
    };

    /** Handles the IPC port report from the bootstrap. */
    const onMessage = (message) => {
      if (message && message.type === 'listening') {
        listeningPort = message.port;
        settle();
      }
    };

    /** Fails fast when the child dies during boot. */
    const onExit = (code, signal) => {
      cleanup();
      reject(
        new Error(
          `server exited during startup (code ${code}, signal ${signal})\n${stdout}${stderr}`,
        ),
      );
    };

    const timer = setTimeout(() => {
      cleanup();
      child.kill('SIGKILL');
      reject(new Error(`server did not start within ${START_TIMEOUT_MS}ms\n${stdout}${stderr}`));
    }, START_TIMEOUT_MS);

    child.on('message', onMessage);
    child.on('exit', onExit);
    child.stdout.on('data', settle);
    settle();
  });

  let port;
  try {
    port = await listening;
  } catch (error) {
    child.kill('SIGKILL');
    discardDataDir();
    throw error;
  }

  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl,
    dataDir,
    /**
     * Everything the server has written to stdout so far.
     *
     * @return {string}
     */
    stdout: () => stdout,
    /**
     * Everything the server has written to stderr so far.
     *
     * @return {string}
     */
    stderr: () => stderr,
    /**
     * Creates a fresh HTTP client with an empty cookie jar.
     *
     * @return {Object}
     */
    client: () => createClient(baseUrl),
    /**
     * Stops the server and (by default) removes its scratch data directory.
     *
     * Idempotent, so it is safe to register with t.after even when a test
     * already stopped the instance itself.
     *
     * @param {{ removeDataDir?: boolean }} [stopOptions]
     * @return {Promise<void>}
     */
    async stop(stopOptions: Record<string, any> = {}) {
      const removeDataDir =
        stopOptions.removeDataDir !== undefined ? stopOptions.removeDataDir : ownsDataDir;

      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
        force.unref();
        await exited;
        clearTimeout(force);
      }

      if (removeDataDir) {
        assertScratchDataDir(dataDir);
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

const publicApi = {
  startServer,
  createClient,
  createCookieJar,
  assertScratchDataDir,
  UPLOADS_DIR,
  PRODUCTION_DATA_DIR,
};
module.exports = publicApi;
export type Module = typeof publicApi;
