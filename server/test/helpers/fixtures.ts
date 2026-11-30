/**
 * Shared fixtures for the integration suites.
 *
 * A freshly installed Quilt refuses to serve /api/* to anyone whose account
 * still carries mustChangePassword, so "sign in" always means: log in with the
 * seeded/temporary password, then change it. These helpers do that once so the
 * suites can talk about pages and permissions instead of onboarding.
 */
const assert = require('node:assert/strict');

const ADMIN_USERNAME = 'admin';

/** Password the admin account is moved to once the seeded one is consumed. */
const ADMIN_PASSWORD = 'admin-password-for-tests';

/** Password every fixture user is created with, before their first change. */
const TEMP_USER_PASSWORD = 'temp-password-0';

/** Password every fixture user ends up with. */
const USER_PASSWORD = 'user-password-1';

// ── Credentials ──

/**
 * Extracts the one-time admin password from captured server output.
 *
 * @param {string} output Server stdout.
 * @return {string|null} The password, or null when no banner was printed.
 */
function readSeededAdminPassword(output: string) {
  const match = String(output).match(/^\s*password:\s*(\S+)\s*$/m);
  return match ? match[1] : null;
}

// ── Sign-in ──

/**
 * Logs a client in and completes the forced password change.
 *
 * @param {Object} client Harness HTTP client.
 * @param {string} username
 * @param {string} currentPassword
 * @param {string} newPassword
 * @return {Promise<Object>} The same client, now fully authorized.
 */
async function signInAndChangePassword(
  client: any,
  username: string,
  currentPassword: string,
  newPassword: string,
) {
  const login = await client.post('/api/auth/login', { username, password: currentPassword });
  assert.equal(login.status, 200, `login failed for ${username}: ${login.text}`);

  const changed = await client.post('/api/auth/change-password', { currentPassword, newPassword });
  assert.equal(changed.status, 200, `password change failed for ${username}: ${changed.text}`);

  return client;
}

/**
 * Returns an admin client that has already cleared mustChangePassword.
 *
 * @param {Object} server Harness server handle.
 * @return {Promise<{ client: Object, seededPassword: string }>}
 */
async function signInAdmin(server: any) {
  const seededPassword = readSeededAdminPassword(server.stdout());
  assert.ok(seededPassword, 'server did not print a seeded admin password');

  const client = server.client();
  await signInAndChangePassword(client, ADMIN_USERNAME, seededPassword, ADMIN_PASSWORD);
  return { client, seededPassword };
}

/**
 * Creates an ordinary user through the admin API and signs it in.
 *
 * @param {Object} server Harness server handle.
 * @param {Object} adminClient Signed-in admin client.
 * @param {string} username
 * @return {Promise<{ client: Object, id: string, username: string }>}
 */
async function createSignedInUser(server: any, adminClient: any, username: string) {
  const created = await adminClient.post('/api/auth/admin/users', {
    username,
    password: TEMP_USER_PASSWORD,
    name: username,
  });
  assert.equal(created.status, 200, `could not create ${username}: ${created.text}`);

  const client = server.client();
  await signInAndChangePassword(client, username, TEMP_USER_PASSWORD, USER_PASSWORD);
  return { client, id: created.body.user.id, username };
}

// ── Content ──

/**
 * Creates a personal page owned by the caller.
 *
 * @param {Object} client Signed-in client.
 * @param {string} title
 * @return {Promise<Object>} The created page.
 */
async function createPage(client: any, title: string) {
  const response = await client.post('/api/pages', { title, scope: 'personal' });
  assert.equal(response.status, 200, `could not create page: ${response.text}`);
  return response.body;
}

/**
 * Writes page content twice so a history version exists.
 *
 * savePageContent only snapshots the *previous* content, so a page needs two
 * writes before /api/history/:id has anything to return.
 *
 * @param {Object} client Signed-in client.
 * @param {string} pageId
 * @param {string} firstContent
 * @param {string} secondContent
 * @return {Promise<void>}
 */
async function writeContentWithHistory(
  client: any,
  pageId: string,
  firstContent: string,
  secondContent: string,
) {
  const first = await client.put(`/api/pages/${pageId}/content`, { content: firstContent });
  assert.equal(first.status, 200, `could not save content: ${first.text}`);
  const second = await client.put(`/api/pages/${pageId}/content`, { content: secondContent });
  assert.equal(second.status, 200, `could not save content: ${second.text}`);
}

/**
 * Finds the trash entry for a page title in the caller's trash listing.
 *
 * @param {Object} client Signed-in client.
 * @param {string} title
 * @return {Promise<Object|null>} Trash item, or null when absent.
 */
async function findTrashItem(client: any, title: string) {
  const trash = await client.get('/api/trash');
  assert.equal(trash.status, 200, `could not list trash: ${trash.text}`);
  return trash.body.items.find((item) => item.title === title) || null;
}

const publicApi = {
  ADMIN_USERNAME,
  ADMIN_PASSWORD,
  TEMP_USER_PASSWORD,
  USER_PASSWORD,
  readSeededAdminPassword,
  signInAndChangePassword,
  signInAdmin,
  createSignedInUser,
  createPage,
  writeContentWithHistory,
  findTrashItem,
};
module.exports = publicApi;
export type Module = typeof publicApi;
