/**
 * Hardening integration tests.
 *
 * Covers the three fixes that are easy to regress silently: the link preview
 * fetcher must not be usable as an SSRF oracle, uploads must be named from the
 * sniffed type rather than the client filename, and unmatched /api paths must
 * answer JSON instead of falling through to the SPA's index.html.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');

const { startServer, UPLOADS_DIR } =
  require('./helpers/harness.ts') as import('./helpers/harness.ts').Module;
const { signInAdmin, createSignedInUser } =
  require('./helpers/fixtures.ts') as import('./helpers/fixtures.ts').Module;

/**
 * Destinations /api/og must refuse, one per failure mode.
 *
 * Every one of them has to produce a byte-identical response: a different
 * status, message or timing for "blocked" versus "no such host" versus
 * "connection refused" is exactly the oracle that makes an SSRF filter
 * useless for defending an internal network.
 */
const BLOCKED_OG_TARGETS = [
  'http://127.0.0.1/',
  'http://127.0.0.1:22/',
  'http://localhost/',
  'http://[::1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://0.0.0.0/',
  'http://169.254.169.254/latest/meta-data/',
  'http://10.0.0.1/',
  'http://172.16.0.1/',
  'http://192.168.1.1/',
  'http://100.64.0.1/',
  'file:///etc/passwd',
  'ftp://127.0.0.1/',
  'not-a-url',
];

/** 1x1 transparent PNG, the smallest thing multer will accept as an image. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let server;
let alice;

/** Uploads written by this suite, removed again in the after hook. */
const uploadedFiles = [];

before(async () => {
  server = await startServer();
  const admin = await signInAdmin(server);
  alice = await createSignedInUser(server, admin.client, 'alice');
});

after(async () => {
  // Uploads are the one thing QUILT_DATA_DIR does not redirect (index.ts and
  // routes/api.ts hardcode <server>/data/uploads), so this suite cleans up the
  // exact files it created rather than leaving artifacts behind.
  for (const filename of uploadedFiles) {
    fs.rmSync(path.join(UPLOADS_DIR, filename), { force: true });
  }
  if (server) await server.stop();
});

// ── Link Preview (SSRF) ──

test('GET /api/og answers identically for every blocked destination', async () => {
  const targets = [
    ...BLOCKED_OG_TARGETS,
    // A live loopback target: this one would really answer if it were fetched.
    `http://127.0.0.1:${server.port}/api/auth/login-branding`,
  ];

  const responses = [];
  for (const target of targets) {
    const response = await alice.client.get(`/api/og?url=${encodeURIComponent(target)}`);
    responses.push({ target, status: response.status, body: response.body, text: response.text });
  }

  const [reference, ...rest] = responses;
  assert.equal(reference.status, 502, `${reference.target} was not blocked: ${reference.text}`);
  assert.ok(reference.body && reference.body.error, 'the blocked response carries no error body');
  assert.equal(reference.body.title, undefined, 'the blocked response leaked fetched metadata');

  for (const response of rest) {
    assert.equal(
      response.status,
      reference.status,
      `${response.target} answered ${response.status}, ${reference.target} answered ${reference.status}`,
    );
    assert.deepEqual(
      response.body,
      reference.body,
      `${response.target} answered a different body than ${reference.target}: ${response.text}`,
    );
  }

  // The endpoint still tells an honest client that it forgot the parameter;
  // that answer does not depend on the destination, so it is not an oracle.
  const missing = await alice.client.get('/api/og');
  assert.equal(missing.status, 400);
});

// ── Uploads ──

test('POST /api/upload names files from the sniffed type, never the client filename', async () => {
  const form = new FormData();
  form.append('file', new Blob([PNG_BYTES], { type: 'image/png' }), 'x.html');

  const response = await alice.client.postForm('/api/upload', form);
  assert.equal(response.status, 200, response.text);

  const url = response.body.url;
  assert.match(url, /^\/uploads\/[A-Za-z0-9_-]+\.png$/, `unexpected upload url: ${url}`);
  assert.equal(url.endsWith('.png'), true);
  assert.equal(url.includes('.html'), false, 'the client filename reached the stored name');
  assert.equal(url.includes('x.html'), false);

  const filename = url.slice('/uploads/'.length);
  uploadedFiles.push(filename);
  assert.equal(
    fs.existsSync(path.join(UPLOADS_DIR, filename)),
    true,
    'the upload url does not correspond to a stored file',
  );
});

test('POST /api/upload refuses scriptable image types', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  const form = new FormData();
  form.append('file', new Blob([svg], { type: 'image/svg+xml' }), 'logo.svg');

  const response = await alice.client.postForm('/api/upload', form);
  assert.equal(response.status, 400, response.text);
  assert.ok(response.body && response.body.error);
  assert.equal(response.body.url, undefined, 'a rejected upload returned a url');
});

test('POST /api/upload refuses a disguised HTML payload', async () => {
  const form = new FormData();
  form.append(
    'file',
    new Blob(['<html><script>alert(1)</script></html>'], { type: 'text/html' }),
    'evil.png',
  );

  const response = await alice.client.postForm('/api/upload', form);
  assert.equal(response.status, 400, response.text);
  assert.equal(response.body.url, undefined, 'a rejected upload returned a url');
});

// ── Unmatched API Paths ──

test('an unknown /api route answers JSON, not the SPA index.html', async () => {
  const authenticated = await alice.client.get('/api/definitely-not-a-route');
  assert.equal(authenticated.status, 404, authenticated.text);
  assert.match(authenticated.contentType, /application\/json/);
  assert.ok(authenticated.body && authenticated.body.error);
  assert.doesNotMatch(authenticated.text, /<!doctype html>/i);

  const posted = await alice.client.post('/api/definitely-not-a-route', {});
  assert.equal(posted.status, 404, posted.text);
  assert.match(posted.contentType, /application\/json/);

  // Unauthenticated callers must get JSON too - the SPA fallback sits behind
  // the auth middleware, so a 401 here is still a JSON 401.
  const anonymous = await server.client().get('/api/definitely-not-a-route');
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.contentType, /application\/json/);
  assert.ok(anonymous.body && anonymous.body.error);
});
