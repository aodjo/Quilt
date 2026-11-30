/**
 * Access control integration tests.
 *
 * Two ordinary users are created through the admin API; then every per-resource
 * route is exercised twice - once by the owner, who must succeed, and once by
 * the other user, who must be refused with 403. Asserting only the denials
 * would pass just as happily against an app that refuses everybody.
 */
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const { startServer } = require('./helpers/harness.ts') as import('./helpers/harness.ts').Module;
const { signInAdmin, createSignedInUser, createPage, writeContentWithHistory, findTrashItem } =
  require('./helpers/fixtures.ts') as import('./helpers/fixtures.ts').Module;

let server;
let alice;
let bob;

before(async () => {
  server = await startServer();
  const admin = await signInAdmin(server);
  alice = await createSignedInUser(server, admin.client, 'alice');
  bob = await createSignedInUser(server, admin.client, 'bob');
});

after(async () => {
  if (server) await server.stop();
});

// ── Fixtures ──

/**
 * Creates a page owned by a user, complete with content, history, a comment
 * and a favorite, so every per-resource route has something real to act on.
 *
 * @param {Object} client Signed-in client of the owner.
 * @param {string} title
 * @return {Promise<{ page: Object, commentId: string, historyFilename: string }>}
 */
async function createFullPage(client: any, title: string) {
  const page = await createPage(client, title);
  await writeContentWithHistory(client, page.id, '# first revision', '# second revision');

  const comment = await client.post(`/api/comments/${page.id}`, { text: 'owner comment' });
  assert.equal(comment.status, 200, comment.text);

  const favorite = await client.put(`/api/favorites/${page.id}`);
  assert.equal(favorite.status, 200, favorite.text);

  const history = await client.get(`/api/history/${page.id}`);
  assert.equal(history.status, 200, history.text);
  assert.ok(history.body.versions.length >= 1, 'no history version was recorded');

  return {
    page,
    commentId: comment.body.comment.id,
    historyFilename: history.body.versions[0].filename,
  };
}

/**
 * Moves a page to trash and returns its trash entry.
 *
 * @param {Object} client Signed-in client of the owner.
 * @param {Object} page
 * @return {Promise<Object>} Trash item.
 */
async function trashPage(client: any, page: any) {
  const deleted = await client.del(`/api/pages/${page.id}`);
  assert.equal(deleted.status, 200, deleted.text);

  const item = await findTrashItem(client, page.title);
  assert.ok(item, `${page.title} did not appear in the owner's trash`);
  return item;
}

// ── Owner ──

test('the owner can use every page, comment, favorite, history and trash route', async () => {
  const { page, commentId, historyFilename } = await createFullPage(
    alice.client,
    'alice owner page',
  );

  const read = await alice.client.get(`/api/pages/${page.id}`);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.content, '# second revision');

  const updated = await alice.client.put(`/api/pages/${page.id}`, { title: 'alice renamed page' });
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.body.title, 'alice renamed page');

  const history = await alice.client.get(`/api/history/${page.id}`);
  assert.equal(history.status, 200, history.text);

  const version = await alice.client.get(`/api/history/${page.id}/version/${historyFilename}`);
  assert.equal(version.status, 200, version.text);
  assert.equal(version.body.content, '# first revision');

  const comments = await alice.client.get(`/api/comments/${page.id}`);
  assert.equal(comments.status, 200, comments.text);
  assert.equal(comments.body.comments.length, 1);

  const reply = await alice.client.post(`/api/comments/${page.id}`, {
    text: 'a reply',
    parentId: commentId,
  });
  assert.equal(reply.status, 200, reply.text);

  const reacted = await alice.client.put(`/api/comments/${page.id}/${commentId}/react`, {
    emoji: '👍',
  });
  assert.equal(reacted.status, 200, reacted.text);
  assert.equal(reacted.body.comment.reactions.length, 1);

  const resolved = await alice.client.put(`/api/comments/${page.id}/${commentId}/resolve`);
  assert.equal(resolved.status, 200, resolved.text);
  assert.equal(resolved.body.comment.resolved, true);

  const removedComment = await alice.client.del(
    `/api/comments/${page.id}/${reply.body.comment.id}`,
  );
  assert.equal(removedComment.status, 200, removedComment.text);

  const unfavorited = await alice.client.put(`/api/favorites/${page.id}`);
  assert.equal(unfavorited.status, 200, unfavorited.text);
  assert.equal(unfavorited.body.favorites.includes(page.id), false);

  const refavorited = await alice.client.put(`/api/favorites/${page.id}`);
  assert.equal(refavorited.status, 200, refavorited.text);
  assert.equal(refavorited.body.favorites.includes(page.id), true);

  const trashed = await trashPage(alice.client, { ...page, title: 'alice renamed page' });
  const restored = await alice.client.post(`/api/trash/${trashed.trashId}/restore`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.page.id, page.id);

  const trashedAgain = await trashPage(alice.client, { ...page, title: 'alice renamed page' });
  const purged = await alice.client.del(`/api/trash/${trashedAgain.trashId}`);
  assert.equal(purged.status, 200, purged.text);
  assert.equal(await findTrashItem(alice.client, 'alice renamed page'), null);
});

// ── Non-owner ──

test("another signed-in user is refused every one of the owner's resources", async () => {
  const { page, commentId, historyFilename } = await createFullPage(
    alice.client,
    'alice private page',
  );
  const secondPage = await createPage(alice.client, 'alice trashed page');
  const trashed = await trashPage(alice.client, secondPage);

  const denied = [
    ['GET', `/api/pages/${page.id}`],
    ['PUT', `/api/pages/${page.id}`, { title: 'hijacked' }],
    ['PUT', `/api/pages/${page.id}/content`, { content: 'hijacked' }],
    ['DELETE', `/api/pages/${page.id}`],
    ['GET', `/api/comments/${page.id}`],
    ['POST', `/api/comments/${page.id}`, { text: 'hijacked' }],
    ['PUT', `/api/comments/${page.id}/${commentId}/resolve`],
    ['PUT', `/api/comments/${page.id}/${commentId}/react`, { emoji: '👍' }],
    ['DELETE', `/api/comments/${page.id}/${commentId}`],
    ['PUT', `/api/favorites/${page.id}`],
    ['GET', `/api/history/${page.id}`],
    ['GET', `/api/history/${page.id}/version/${historyFilename}`],
    ['GET', `/api/database/${page.id}`],
    ['POST', `/api/trash/${trashed.trashId}/restore`],
    ['DELETE', `/api/trash/${trashed.trashId}`],
  ];

  for (const [method, target, body] of denied) {
    const response = await bob.client.request(method, target, body === undefined ? {} : { body });
    assert.equal(
      response.status,
      403,
      `${method} ${target} returned ${response.status}: ${response.text}`,
    );
    assert.ok(response.body && response.body.error, `${method} ${target} returned no error body`);
  }

  // The refusals must be real, not cosmetic: nothing changed and nothing leaked.
  const ownerView = await alice.client.get(`/api/pages/${page.id}`);
  assert.equal(ownerView.status, 200, ownerView.text);
  assert.equal(ownerView.body.title, 'alice private page');
  assert.equal(ownerView.body.content, '# second revision');

  const ownerComments = await alice.client.get(`/api/comments/${page.id}`);
  assert.equal(ownerComments.body.comments.length, 1);
  assert.equal(ownerComments.body.comments[0].resolved, false);
  assert.deepEqual(ownerComments.body.comments[0].reactions, []);

  const bobTree = await bob.client.get('/api/pages');
  assert.equal(bobTree.status, 200);
  assert.deepEqual(bobTree.body.tree.personal, [], "the other user's tree is not empty");
  assert.equal(bobTree.body.favorites.includes(page.id), false);

  const bobTrash = await bob.client.get('/api/trash');
  assert.equal(bobTrash.status, 200);
  assert.deepEqual(bobTrash.body.items, [], "the other user can see the owner's trash");

  const stillTrashed = await findTrashItem(alice.client, 'alice trashed page');
  assert.ok(stillTrashed, "the other user's DELETE removed the owner's trash item");
});

test('an unauthenticated client gets 401, not the owner data', async () => {
  const { page } = await createFullPage(alice.client, 'alice guarded page');
  const anonymous = server.client();

  for (const target of [
    '/api/pages',
    `/api/pages/${page.id}`,
    `/api/comments/${page.id}`,
    '/api/trash',
  ]) {
    const response = await anonymous.get(target);
    assert.equal(response.status, 401, `${target} returned ${response.status}`);
    assert.ok(response.body && response.body.error);
  }
});
