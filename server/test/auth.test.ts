/**
 * Authentication integration tests.
 *
 * Locks in the login hardening: the seeded admin password is random and shown
 * exactly once, the forced password change is enforced by the server (not the
 * client) on every /api route, brute force is rate limited, and the session id
 * is rotated on both login and password change.
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { startServer } = require('./helpers/harness.ts') as import('./helpers/harness.ts').Module;
const { ADMIN_USERNAME, readSeededAdminPassword } =
  require('./helpers/fixtures.ts') as import('./helpers/fixtures.ts').Module;

/**
 * Every /api surface that must stay shut while mustChangePassword is set.
 *
 * The point of the list is that the block lives in middleware, above the
 * routers, so a curl client cannot pick a route the browser never calls.
 */
const GUARDED_ROUTES = [
  ['GET', '/api/pages'],
  ['POST', '/api/pages'],
  ['GET', '/api/pages/any-page'],
  ['PUT', '/api/pages/any-page'],
  ['DELETE', '/api/pages/any-page'],
  ['PUT', '/api/pages/any-page/content'],
  ['GET', '/api/search?q=quilt'],
  ['GET', '/api/users/search?q=a'],
  ['GET', '/api/favorites'],
  ['PUT', '/api/favorites/any-page'],
  ['GET', '/api/trash'],
  ['POST', '/api/trash/any-item/restore'],
  ['DELETE', '/api/trash/any-item'],
  ['DELETE', '/api/trash'],
  ['GET', '/api/history/any-page'],
  ['GET', '/api/history/any-page/version/any.md'],
  ['GET', '/api/comments/any-page'],
  ['POST', '/api/comments/any-page'],
  ['PUT', '/api/comments/any-page/any-comment/resolve'],
  ['DELETE', '/api/comments/any-page/any-comment'],
  ['GET', '/api/teams'],
  ['POST', '/api/teams'],
  ['GET', '/api/teams/any-team'],
  ['DELETE', '/api/teams/any-team'],
  ['GET', '/api/invites'],
  ['GET', '/api/database/any-page'],
  ['POST', '/api/upload'],
  ['GET', '/api/og?url=https://example.com'],
  ['POST', '/api/ai/chat'],
];

/** Attempts the brute-force test makes before giving up on seeing a 429. */
const MAX_LOGIN_ATTEMPTS = 20;

// ── Seeding ──

test('the seeded admin password is random and the legacy admin/1234 is refused', async (t) => {
  const first = await startServer();
  t.after(() => first.stop());
  const second = await startServer();
  t.after(() => second.stop());

  const firstPassword = readSeededAdminPassword(first.stdout());
  const secondPassword = readSeededAdminPassword(second.stdout());

  assert.ok(firstPassword, 'first install printed no admin password');
  assert.ok(secondPassword, 'second install printed no admin password');
  assert.notEqual(firstPassword, '1234');
  assert.match(firstPassword, /^[A-Za-z0-9_-]{20,}$/, 'password is not a long random token');
  assert.notEqual(
    firstPassword,
    secondPassword,
    'two fresh installs produced the same admin password',
  );

  const client = first.client();
  const legacy = await client.post('/api/auth/login', {
    username: ADMIN_USERNAME,
    password: '1234',
  });
  assert.equal(legacy.status, 401);
  assert.ok(legacy.body.error, 'rejection carries no error message');
  assert.equal(legacy.body.user, undefined, 'a rejected login must not return a user');

  const wrong = await client.post('/api/auth/login', {
    username: ADMIN_USERNAME,
    password: secondPassword,
  });
  assert.equal(wrong.status, 401, "another install's admin password must not work here");
});

test('the generated admin password is printed once, not on every boot', async (t) => {
  const first = await startServer();
  t.after(() => first.stop({ removeDataDir: false }));

  const seededPassword = readSeededAdminPassword(first.stdout());
  assert.ok(seededPassword);
  await first.stop({ removeDataDir: false });

  const restarted = await startServer({ dataDir: first.dataDir });
  t.after(() => restarted.stop({ removeDataDir: true }));

  assert.equal(
    readSeededAdminPassword(restarted.stdout()),
    null,
    'the one-time admin password was printed again on restart',
  );
  assert.doesNotMatch(restarted.stdout(), /shown ONCE/);

  // The account was not reseeded either: the original password still works.
  const login = await restarted.client().post('/api/auth/login', {
    username: ADMIN_USERNAME,
    password: seededPassword,
  });
  assert.equal(login.status, 200, 'the admin account was reseeded across restarts');
});

// ── Forced Password Change ──

test('mustChangePassword is enforced by the server until the password really changes', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const seededPassword = readSeededAdminPassword(server.stdout());
  assert.ok(seededPassword);

  const client = server.client();
  const anonymous = await client.get('/api/auth/me');
  assert.equal(anonymous.status, 200);
  const anonymousSessionId = client.sessionId();
  assert.ok(anonymousSessionId, 'no session cookie was issued for the anonymous request');

  await t.test('login with the real password succeeds and reports mustChangePassword', async () => {
    const login = await client.post('/api/auth/login', {
      username: ADMIN_USERNAME,
      password: seededPassword,
    });
    assert.equal(login.status, 200, login.text);
    assert.equal(login.body.mustChangePassword, true);
    assert.equal(login.body.user.username, ADMIN_USERNAME);
    assert.equal(login.body.user.passwordHash, undefined, 'login leaked the password hash');
  });

  await t.test('the session id is rotated on login', () => {
    assert.notEqual(
      client.sessionId(),
      anonymousSessionId,
      'the pre-login session id survived login (session fixation)',
    );
  });

  await t.test('/api/pages is 403 with mustChangePassword while the flag is set', async () => {
    const response = await client.get('/api/pages');
    assert.equal(response.status, 403);
    assert.equal(response.body.mustChangePassword, true);
    assert.ok(response.body.error);
    assert.equal(response.body.tree, undefined, 'a blocked request returned page data');
  });

  await t.test(
    'every /api route is 403 with mustChangePassword while the flag is set',
    async () => {
      for (const [method, target] of GUARDED_ROUTES) {
        const response = await client.request(method, target, method === 'GET' ? {} : { body: {} });
        assert.equal(response.status, 403, `${method} ${target} returned ${response.status}`);
        assert.equal(
          response.body && response.body.mustChangePassword,
          true,
          `${method} ${target} did not report mustChangePassword: ${response.text}`,
        );
      }
    },
  );

  await t.test('a password shorter than the minimum is rejected', async () => {
    const short = await client.post('/api/auth/change-password', {
      currentPassword: seededPassword,
      newPassword: 'abc1234',
    });
    assert.equal(short.status, 400, short.text);
    assert.ok(short.body.error);

    const stillBlocked = await client.get('/api/pages');
    assert.equal(stillBlocked.status, 403, 'a rejected password change lifted the block');
  });

  await t.test('the wrong current password is rejected', async () => {
    const wrong = await client.post('/api/auth/change-password', {
      currentPassword: 'not-the-seeded-password',
      newPassword: 'a-perfectly-long-password',
    });
    assert.equal(wrong.status, 401, wrong.text);
  });

  const loggedInSessionId = client.sessionId();

  await t.test('after change-password the same client can call /api/pages', async () => {
    const changed = await client.post('/api/auth/change-password', {
      currentPassword: seededPassword,
      newPassword: 'a-perfectly-long-password',
    });
    assert.equal(changed.status, 200, changed.text);

    const pages = await client.get('/api/pages');
    assert.equal(pages.status, 200, pages.text);
    assert.deepEqual(pages.body.tree, { personal: [], teams: {} });
    assert.deepEqual(pages.body.favorites, []);

    const me = await client.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.mustChangePassword, false);
  });

  await t.test('the session id is rotated on password change', () => {
    assert.notEqual(
      client.sessionId(),
      loggedInSessionId,
      'the pre-change session id survived the password change (session fixation)',
    );
  });

  await t.test('the old password no longer works', async () => {
    const stale = await server.client().post('/api/auth/login', {
      username: ADMIN_USERNAME,
      password: seededPassword,
    });
    assert.equal(stale.status, 401, stale.text);
  });
});

// ── Brute Force ──

test('repeated failed logins are rate limited', async (t) => {
  const server = await startServer();
  t.after(() => server.stop());

  const seededPassword = readSeededAdminPassword(server.stdout());
  assert.ok(seededPassword);

  const client = server.client();
  const statuses = [];
  let limitedAt = -1;

  for (let attempt = 0; attempt < MAX_LOGIN_ATTEMPTS; attempt++) {
    const response = await client.post('/api/auth/login', {
      username: ADMIN_USERNAME,
      password: `wrong-password-${attempt}`,
    });
    statuses.push(response.status);
    if (response.status === 429) {
      limitedAt = attempt;
      assert.ok(response.body.error, '429 carried no error message');
      assert.ok(response.headers.get('retry-after'), '429 carried no Retry-After header');
      break;
    }
    assert.equal(response.status, 401, `attempt ${attempt} returned ${response.status}`);
  }

  assert.notEqual(limitedAt, -1, `no 429 after ${MAX_LOGIN_ATTEMPTS} failed logins: ${statuses}`);
  assert.ok(limitedAt >= 3, `rate limit tripped implausibly early (attempt ${limitedAt})`);

  // The limit is on the attempt, not on the outcome: knowing the right
  // password does not buy a way past it.
  const correct = await client.post('/api/auth/login', {
    username: ADMIN_USERNAME,
    password: seededPassword,
  });
  assert.equal(correct.status, 429, 'the correct password bypassed the login rate limit');
});
