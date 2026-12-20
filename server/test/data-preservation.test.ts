/**
 * Data preservation integration tests.
 *
 * These are the regression tests for the worst bugs found in the fix pass: a
 * trashed page used to lose the records that hung off it (comments, reactions,
 * favorites, history), and deleting a team used to hard-delete its pages via an
 * FK cascade, taking their content with them and leaving nothing to restore.
 *
 * Everything is asserted through HTTP, so a storage-layer rewrite that keeps
 * the same behaviour keeps these tests green.
 */
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const { startServer } = require('./helpers/harness.ts') as import('./helpers/harness.ts').Module;
const { signInAdmin, createSignedInUser, createPage, writeContentWithHistory, findTrashItem } =
  require('./helpers/fixtures.ts') as import('./helpers/fixtures.ts').Module;

let server;
let alice;

before(async () => {
  server = await startServer();
  const admin = await signInAdmin(server);
  alice = await createSignedInUser(server, admin.client, 'alice');
});

after(async () => {
  if (server) await server.stop();
});

// ── Helpers ──

/**
 * Reads back everything that hangs off a page, for before/after comparison.
 *
 * @param {Object} client Signed-in client of the owner.
 * @param {string} pageId
 * @return {Promise<{ content: string, comments: Object[], favorites: string[], history: Object[] }>}
 */
async function snapshotPage(client: any, pageId: string) {
  const page = await client.get(`/api/pages/${pageId}`);
  assert.equal(page.status, 200, page.text);

  const comments = await client.get(`/api/comments/${pageId}`);
  assert.equal(comments.status, 200, comments.text);

  const favorites = await client.get('/api/favorites');
  assert.equal(favorites.status, 200, favorites.text);

  const history = await client.get(`/api/history/${pageId}`);
  assert.equal(history.status, 200, history.text);

  return {
    content: page.body.content,
    comments: comments.body.comments,
    favorites: favorites.body.favorites,
    history: history.body.versions,
  };
}

// ── Trash Round Trip ──

test('a trashed page comes back with its comments, reactions, favorite and history', async () => {
  const page = await createPage(alice.client, 'round trip page');
  await writeContentWithHistory(alice.client, page.id, '# first revision', '# second revision');

  const first = await alice.client.post(`/api/comments/${page.id}`, { text: 'top level comment' });
  assert.equal(first.status, 200, first.text);
  const reply = await alice.client.post(`/api/comments/${page.id}`, {
    text: 'a reply',
    parentId: first.body.comment.id,
  });
  assert.equal(reply.status, 200, reply.text);

  const reacted = await alice.client.put(
    `/api/comments/${page.id}/${first.body.comment.id}/react`,
    { emoji: '🎉' },
  );
  assert.equal(reacted.status, 200, reacted.text);
  const resolved = await alice.client.put(
    `/api/comments/${page.id}/${reply.body.comment.id}/resolve`,
  );
  assert.equal(resolved.status, 200, resolved.text);

  const favorited = await alice.client.put(`/api/favorites/${page.id}`);
  assert.equal(favorited.status, 200, favorited.text);

  const before = await snapshotPage(alice.client, page.id);
  assert.equal(before.comments.length, 2);
  assert.equal(before.comments[0].reactions.length, 1);
  assert.equal(before.comments[1].resolved, true);
  assert.equal(before.favorites.includes(page.id), true);
  assert.ok(before.history.length >= 1, 'no history version was recorded');

  const deleted = await alice.client.del(`/api/pages/${page.id}`);
  assert.equal(deleted.status, 200, deleted.text);

  const gone = await alice.client.get(`/api/pages/${page.id}`);
  assert.equal(gone.status, 404, 'the page was not actually removed from the tree');

  const item = await findTrashItem(alice.client, 'round trip page');
  assert.ok(item, 'the deleted page never reached the trash');

  const restored = await alice.client.post(`/api/trash/${item.trashId}/restore`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.page.id, page.id);

  const after = await snapshotPage(alice.client, page.id);
  assert.equal(after.content, '# second revision', 'page content was lost across the round trip');
  assert.deepEqual(after.comments, before.comments, 'comments changed across the round trip');
  assert.equal(
    after.favorites.includes(page.id),
    true,
    'the favorite was lost across the round trip',
  );
  assert.deepEqual(after.history, before.history, 'history was lost across the round trip');

  const emptied = await findTrashItem(alice.client, 'round trip page');
  assert.equal(emptied, null, 'the restored page is still listed in the trash');
});

// ── Team Delete Round Trip ──

test('deleting a team trashes its pages instead of destroying them', async () => {
  const created = await alice.client.post('/api/teams', { name: 'alice team' });
  assert.equal(created.status, 200, created.text);
  const teamId = created.body.id;

  const teamPage = await alice.client.post('/api/pages', {
    title: 'team page',
    scope: 'team',
    teamId,
  });
  assert.equal(teamPage.status, 200, teamPage.text);
  const pageId = teamPage.body.id;

  await writeContentWithHistory(alice.client, pageId, '# team draft', '# team final');
  const comment = await alice.client.post(`/api/comments/${pageId}`, { text: 'team comment' });
  assert.equal(comment.status, 200, comment.text);

  const before = await snapshotPage(alice.client, pageId);
  assert.equal(before.content, '# team final');
  assert.equal(before.comments.length, 1);

  const deletedTeam = await alice.client.del(`/api/teams/${teamId}`);
  assert.equal(deletedTeam.status, 200, deletedTeam.text);

  const teams = await alice.client.get('/api/teams');
  assert.equal(teams.body.teams.length, 0, 'the team was not deleted');

  const gone = await alice.client.get(`/api/pages/${pageId}`);
  assert.equal(gone.status, 404, 'the team page survived the team deletion in the live tree');

  const item = await findTrashItem(alice.client, 'team page');
  assert.ok(item, 'the owner cannot see the team page in the trash once the team is gone');

  const restored = await alice.client.post(`/api/trash/${item.trashId}/restore`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.page.id, pageId);
  assert.equal(
    restored.body.page.scope,
    'personal',
    'the page was restored into a team that no longer exists',
  );
  assert.equal(restored.body.page.ownerId, alice.id);

  const after = await snapshotPage(alice.client, pageId);
  assert.equal(after.content, '# team final', 'team page content was destroyed by the FK cascade');
  assert.deepEqual(
    after.comments,
    before.comments,
    'team page comments were destroyed by the FK cascade',
  );
  assert.deepEqual(
    after.history,
    before.history,
    'team page history was destroyed by the FK cascade',
  );

  const tree = await alice.client.get('/api/pages');
  assert.equal(tree.status, 200, tree.text);
  const titles = tree.body.tree.personal.map((node) => node.title);
  assert.ok(titles.includes('team page'), 'the restored page is visible to nobody');
});
