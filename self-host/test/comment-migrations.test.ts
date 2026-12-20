import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  getComment, insertComment, listComments, listCommentsWithReadState,
  markCommentsRead, markThreadUnread, setCommentNotificationMode, setCommentThreadMuted, toggleReaction,
} from '../../worker/src/db/comments';
import {
  listCommentInbox, recordPageShareInbox, recordPersonAssignments, updateCommentInbox, updateCommentInboxBulk,
} from '../../worker/src/db/inbox';
import { SqliteDatabase } from '../src/storage';

test('comment anchor migrations preserve discussions and add durable private read state', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-comment-migrations-'));
  const migrations = resolve('../worker/migrations');
  const earlier = join(directory, 'migrations');
  const file = join(directory, 'comments.sqlite');
  mkdirSync(earlier);
  for (const name of readdirSync(migrations).filter((name) => name.endsWith('.sql') && name < '0012_'))
    copyFileSync(join(migrations, name), join(earlier, name));
  try {
    const previous = new SqliteDatabase(file, earlier);
    try {
      previous.sqlite.exec(`
        INSERT INTO pages_meta(id,title,type,scope,created_at,updated_at) VALUES ('page','Page','doc','personal',1,1);
        INSERT INTO users(id,username,name,created_at,updated_at) VALUES ('reader','reader','Reader',1,1);
        INSERT INTO comments(page_id,comment_id,text,author_id,author_name,created_at,parent_id,position) VALUES
          ('page','root','Existing discussion','reader','Reader',1,NULL,0),
          ('page','reply','Existing reply','reader','Reader',2,'root',1);
        INSERT INTO comment_reactions(page_id,comment_id,emoji,user_id,user_name) VALUES ('page','root','👍','reader','Reader');
      `);
    } finally {
      previous.close();
    }
    const blockMigration = '0012_comment_block_anchors.sql';
    copyFileSync(join(migrations, blockMigration), join(earlier, blockMigration));
    const withBlockAnchors = new SqliteDatabase(file, earlier);
    try {
      withBlockAnchors.sqlite.exec(`
        INSERT INTO comments(page_id,comment_id,text,author_id,author_name,created_at,block_id,position)
        VALUES ('page','block-root','Existing block discussion','reader','Reader',3,'block-1',2);
      `);
    } finally {
      withBlockAnchors.close();
    }
    const textMigration = '0013_comment_text_anchors.sql';
    copyFileSync(join(migrations, textMigration), join(earlier, textMigration));
    const textAnchor = { ranges: [{ blockId: 'block-1', start: 1, end: 3, quote: '🙂' }] };
    const withTextAnchors = new SqliteDatabase(file, earlier);
    try {
      withTextAnchors.sqlite.prepare("UPDATE comments SET text_anchor_json=? WHERE comment_id='block-root'")
        .run(JSON.stringify(textAnchor));
    } finally {
      withTextAnchors.close();
    }
    const migrated = new SqliteDatabase(file, migrations);
    try {
      const comments = await listComments(migrated.binding(), 'page');
      assert.deepEqual(comments.map(({ id, parentId }) => ({ id, parentId })), [
        { id: 'root', parentId: null },
        { id: 'reply', parentId: 'root' },
        { id: 'block-root', parentId: null },
      ]);
      assert.ok(comments.slice(0, 2).every((comment) => !Object.hasOwn(comment, 'blockId')));
      assert.ok(comments.slice(0, 2).every((comment) => !Object.hasOwn(comment, 'textAnchor')));
      assert.equal(comments[2].blockId, 'block-1');
      assert.deepEqual(comments[2].textAnchor, textAnchor);
      assert.ok(comments.every((comment) => !Object.hasOwn(comment, 'unread')));
      assert.ok(comments.every((comment) => !Object.hasOwn(comment, 'propertyId')));
      assert.ok(comments.every((comment) => !Object.hasOwn(comment, 'editedAt')));
      assert.deepEqual(comments[0].reactions, [{ emoji: '👍', userId: 'reader', userName: 'Reader' }]);
      const anchored = {
        ...comments[0], id: 'anchored', blockId: 'block-1', reactions: [],
        textAnchor,
      };
      assert.equal(await insertComment(migrated.binding(), anchored), true);
      assert.deepEqual(await getComment(migrated.binding(), 'page', 'anchored'), anchored);
      const initial = await listCommentsWithReadState(migrated.binding(), 'page', { id: 'visitor' });
      assert.equal(initial.notificationMode, 'replies');
      assert.deepEqual(initial.comments.map(({ unread }) => unread), [false, false, false, false]);
      await setCommentNotificationMode(migrated.binding(), 'page', 'visitor', 'all');
      const optedIn = await listCommentsWithReadState(migrated.binding(), 'page', { id: 'visitor' });
      assert.equal(optedIn.notificationMode, 'all');
      assert.deepEqual(optedIn.comments.map(({ unread }) => unread), [true, true, true, true]);
      assert.equal(await markCommentsRead(migrated.binding(), 'page', 'root', 'visitor', ['root', 'reply']), true);
      assert.equal(await markThreadUnread(migrated.binding(), 'page', 'block-root', 'reader'), true);
      assert.equal(await setCommentThreadMuted(migrated.binding(), 'page', 'root', 'reader', true), true);
      assert.equal(await insertComment(migrated.binding(), { ...comments[0], parentId: 'missing' }), false);
    } finally {
      migrated.close();
    }
    const reopened = new SqliteDatabase(file, migrations);
    try {
      const visitor = await listCommentsWithReadState(reopened.binding(), 'page', { id: 'visitor' });
      assert.equal(visitor.notificationMode, 'all');
      assert.deepEqual(visitor.comments.map(({ unread }) => unread), [false, false, true, true]);
      const reader = await listCommentsWithReadState(reopened.binding(), 'page', { id: 'reader', username: 'reader' });
      assert.equal(reader.notificationMode, 'replies');
      assert.deepEqual(reader.comments.map(({ unread }) => unread), [false, false, true, false]);
      assert.deepEqual(reader.comments.map(({ muted }) => muted), [true, undefined, false, false]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('person assignment notices require the committed database, live targets and discoverable assignees', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-person-inbox-'));
  const db = new SqliteDatabase(join(directory, 'inbox.sqlite'), resolve('../worker/migrations'));
  try {
    db.sqlite.exec(`
      INSERT INTO users(id,username,name,email_verified,created_at,updated_at) VALUES
        ('actor','actor','Actor',1,1,1), ('reader','reader','Reader',1,1,1),
        ('link-only','link-only','Link Only',1,1,1), ('stub','stub','Pending user',0,1,1);
      INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES ('workspace','Workspace','actor',1,1);
      INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES ('workspace','actor','owner',1);
      INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at)
        VALUES ('database','Tasks','database','personal','actor','workspace',1,1);
      INSERT INTO page_access_settings(page_id,general_access,permission) VALUES ('database','link','view');
      INSERT INTO page_permissions(page_id,user_id,permission,granted_by,created_at) VALUES
        ('database','reader','view','actor',1), ('database','stub','view','actor',1);
    `);

    const binding = db.binding();
    const base = {
      _commit: 'first-commit',
      schema: { properties: [
        { id: 'title', type: 'title', name: 'Title' }, { id: 'assignees', type: 'person', name: 'Assignees' },
        { id: 'quiet', type: 'person', name: 'Silent', personNotifications: 'none' },
      ] },
      rows: [{ id: 'row-a', cells: {
        title: 'Tracked task', assignees: ['reader', 'actor', 'link-only', 'stub', 'missing'],
        quiet: ['reader'],
      } }],
    };
    const put = (data: typeof base) => db.sqlite.prepare(`
      INSERT INTO page_content(page_id,type,content,updated_at) VALUES ('database','database',?,1)
        ON CONFLICT (page_id) DO UPDATE SET content = excluded.content
    `).run(JSON.stringify(data));
    put(base);
    const assignment = { rowId: 'row-a', propertyId: 'assignees', recipientId: 'reader' };
    const record = (commitToken: string, assignments: Parameters<typeof recordPersonAssignments>[1]['assignments']) =>
      recordPersonAssignments(binding, {
        pageId: 'database', commitToken, actorId: 'actor', authorName: 'Actor', createdAt: 1000, assignments,
      }).run();
    const options = { status: 'active', kind: 'mention', summary: false } as const;
    const list = (actor = 'reader', overrides: Partial<Parameters<typeof listCommentInbox>[3]> = {}) =>
      listCommentInbox(binding, actor, 'workspace', { ...options, ...overrides });

    assert.equal((await record('failed-cas', [assignment])).meta.changes, 0);
    assert.equal((await record(base._commit, [
      assignment, assignment,
      ...['actor', 'link-only', 'stub', 'missing'].map((recipientId) => ({ ...assignment, recipientId })),
      { ...assignment, propertyId: 'quiet' }, { ...assignment, propertyId: 'title' },
      { ...assignment, rowId: 'unknown' },
    ])).meta.changes, 2);
    assert.equal((await record(base._commit, [assignment])).meta.changes, 0);
    const initial = await list();
    assert.equal(initial.unreadCount, 1);
    const notice = initial.items[0];
    assert.ok(notice);
    assert.deepEqual(notice, {
      id: notice.id, pageId: 'database', pageTitle: 'Tasks', authorName: 'Actor', createdAt: 1000,
      text: null, rootId: null, commentId: null, kind: 'personAssigned',
      rowId: 'row-a', rowTitle: 'Tracked task', propertyId: 'assignees', propertyName: 'Assignees',
      read: false, archived: false,
    });
    assert.deepEqual((await list('reader', { kind: 'discussion' })).items, []);
    assert.deepEqual((await list('reader', { kind: 'access' })).items, []);
    assert.deepEqual((await list('link-only')).items, []);
    assert.equal((await list('stub')).items[0]?.kind, 'personAssigned');

    const reassigned = structuredClone(base);
    reassigned._commit = 'renamed-and-unassigned';
    reassigned.schema.properties[1]!.name = 'Owners';
    reassigned.rows[0]!.cells.title = 'Renamed task';
    reassigned.rows[0]!.cells.assignees = [];
    put(reassigned);
    assert.equal((await record(reassigned._commit, [assignment])).meta.changes, 0);
    const renamed = (await list()).items[0]!;
    assert.deepEqual([renamed.id, renamed.rowTitle, renamed.propertyName], [notice.id, 'Renamed task', 'Owners']);

    reassigned._commit = 'later-assignment';
    reassigned.rows[0]!.cells.assignees = ['reader'];
    put(reassigned);
    assert.equal((await record(reassigned._commit, [assignment])).meta.changes, 1);
    assert.equal((await list()).unreadCount, 2);
    assert.equal(await updateCommentInbox(binding, 'reader', 'workspace', notice.id, { read: true, archived: true }), true);
    assert.equal((await list()).unreadCount, 1);
    assert.deepEqual((await list('reader', { status: 'archived' })).items.map(({ id }) => id), [notice.id]);

    db.sqlite.exec("DELETE FROM page_permissions WHERE page_id = 'database' AND user_id = 'reader'");
    assert.equal((await list()).unreadCount, 0);
    assert.deepEqual((await list('reader', { status: 'archived' })).items, []);
    assert.equal(await updateCommentInbox(binding, 'reader', 'workspace', notice.id, { archived: false }), false);
    assert.equal(await updateCommentInboxBulk(binding, 'reader', 'workspace', {
      action: 'archiveAll', asOf: notice.id, kind: 'mention', status: 'active',
    }), null);
    db.sqlite.exec("INSERT INTO page_permissions(page_id,user_id,permission,granted_by,created_at) VALUES ('database','reader','view','actor',2)");
    assert.equal((await list()).unreadCount, 1);

    const noProperty = structuredClone(reassigned);
    noProperty.schema.properties[1]!.type = 'text';
    put(noProperty);
    assert.equal((await list()).unreadCount, 0);
    const noRow = { ...reassigned, rows: [] };
    put(noRow);
    assert.deepEqual((await list()).items, []);
    assert.equal(await updateCommentInbox(binding, 'reader', 'workspace', notice.id, { read: false }), false);
    assert.deepEqual(db.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Inbox schema migrations preserve stored shares, reactions, requests and live bulk anchors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-reaction-inbox-migration-'));
  const migrations = resolve('../worker/migrations');
  const earlier = join(directory, 'migrations');
  const file = join(directory, 'inbox.sqlite');
  const archivedId = 'a'.repeat(32);
  const anchorId = 'b'.repeat(32);
  mkdirSync(earlier);
  for (const name of readdirSync(migrations).filter((name) => name.endsWith('.sql') && name < '0019_'))
    copyFileSync(join(migrations, name), join(earlier, name));
  try {
    const previous = new SqliteDatabase(file, earlier);
    try {
      previous.sqlite.exec(`
        INSERT INTO users(id,username,name,created_at,updated_at) VALUES
          ('reader','reader','Reader',1,1), ('reactor','reactor','Reactor',1,1);
        INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES ('workspace','Workspace','reader',1,1);
        INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES ('workspace','reader','owner',1);
        INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at)
          VALUES ('page','Page','doc','personal','reader','workspace',1,1);
        INSERT INTO comments(page_id,comment_id,text,author_id,author_name,created_at) VALUES
          ('page','archived','Archived mention','reactor','Reactor',2),
          ('page','anchor','Live mention','reactor','Reactor',3),
          ('page','target','Reaction target','reader','Reader',4);
      `);
      const insert = previous.sqlite.prepare(`
        INSERT INTO comment_inbox (rowid,id,recipient_id,workspace_id,page_id,root_id,comment_id,kind,created_at,read_at,archived_at)
        VALUES (?,?,'reader','workspace','page',?,?,'mention',?,?,?)
      `);
      insert.run(11, archivedId, 'archived', 'archived', 2, 7, 8);
      insert.run(73, anchorId, 'anchor', 'anchor', 3, null, null);
    } finally {
      previous.close();
    }

    const reactionMigration = '0019_comment_reaction_inbox.sql';
    copyFileSync(join(migrations, reactionMigration), join(earlier, reactionMigration));
    const withReactions = new SqliteDatabase(file, earlier);
    const reactionId = 'e'.repeat(32);
    try {
      withReactions.sqlite.exec(`
        INSERT INTO comment_reactions(page_id,comment_id,emoji,user_id,user_name,position)
        VALUES ('page','target','👍','reactor','Reactor',0);
      `);
      withReactions.sqlite.prepare(`
        INSERT INTO comment_inbox(id,recipient_id,workspace_id,page_id,root_id,comment_id,kind,
          reaction_emoji,reaction_user_id,created_at,read_at,archived_at)
        VALUES (?,'reader','workspace','page','target','target','reaction','👍','reactor',?,9,10)
      `).run(reactionId, Date.now());
    } finally {
      withReactions.close();
    }

    const shareMigration = '0020_page_share_inbox.sql';
    copyFileSync(join(migrations, shareMigration), join(earlier, shareMigration));
    const withShares = new SqliteDatabase(file, earlier);
    let shareId: string;
    try {
      withShares.sqlite.exec(`
        INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES ('workspace','reactor','member',1);
        INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at)
          VALUES ('shared','Shared page','doc','personal','reactor','workspace',5,5);
      `);
      const db = withShares.binding();
      await db.batch([
        db.prepare(`
          INSERT INTO page_permissions (page_id,user_id,permission,granted_by,created_at)
          VALUES ('shared','reader','view','reactor',6)
        `),
        recordPageShareInbox(db, 'shared', 'reader', 'reactor', 'Reactor', 'Original share note'),
      ]);
      const share = withShares.sqlite.prepare("SELECT id FROM comment_inbox WHERE kind = 'pageShare'").get();
      assert.ok(typeof share?.id === 'string');
      shareId = share.id;
      withShares.sqlite.prepare('UPDATE comment_inbox SET read_at = 11, archived_at = 12 WHERE id = ?').run(shareId);
    } finally {
      withShares.close();
    }

    const requestMigration = '0021_page_access_requests.sql';
    copyFileSync(join(migrations, requestMigration), join(earlier, requestMigration));
    const withRequests = new SqliteDatabase(file, earlier);
    const requestId = 'c'.repeat(21);
    const requestNoticeId = 'd'.repeat(32);
    try {
      withRequests.sqlite.exec(`
        INSERT INTO pages_meta(id,title,type,scope,owner_id,workspace_id,created_at,updated_at)
          VALUES ('request-page','Requested page','doc','personal','reactor','workspace',7,7);
      `);
      withRequests.sqlite.prepare(`
        INSERT INTO page_access_requests(id,page_id,workspace_id,requester_id,manager_id,requester_name,message,status,created_at)
        VALUES (?,'request-page','workspace','reader','reactor','Reader','Original request note','pending',8)
      `).run(requestId);
      withRequests.sqlite.prepare(`
        INSERT INTO comment_inbox(rowid,id,recipient_id,workspace_id,page_id,kind,access_request_id,created_at)
        VALUES (92,?,'reactor','workspace','request-page','pageAccessRequest',?,8)
      `).run(requestNoticeId, requestId);
    } finally {
      withRequests.close();
    }

    const migrated = new SqliteDatabase(file, migrations);
    try {
      const binding = migrated.binding();
      const preserved = migrated.sqlite.prepare('SELECT rowid, id, read_at, archived_at FROM comment_inbox ORDER BY rowid').all();
      assert.deepEqual(preserved.map(({ rowid, id, read_at, archived_at }) => [rowid, id, read_at, archived_at]), [
        [11, archivedId, 7, 8], [73, anchorId, null, null], [74, reactionId, 9, 10], [75, shareId, 11, 12],
        [92, requestNoticeId, null, null],
      ]);
      assert.deepEqual(migrated.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
      const options = { status: 'active', kind: 'all', summary: false } as const;
      assert.equal(migrated.sqlite.prepare('SELECT requested_permission FROM page_access_requests WHERE id = ?').get(requestId)?.requested_permission, 'view');
      const manager = await listCommentInbox(binding, 'reactor', 'workspace', options);
      assert.deepEqual(manager.items.map(({ id, requestId, requestStatus, requestedPermission, text }) =>
        [id, requestId, requestStatus, requestedPermission, text]), [
        [requestNoticeId, requestId, 'pending', undefined, 'Original request note'],
      ]);
      const initial = await listCommentInbox(binding, 'reader', 'workspace', options);
      if (!('asOf' in initial)) assert.fail('Expected an Inbox list snapshot');
      assert.equal(initial.asOf, anchorId);
      assert.equal(initial.items[0]?.kind, 'mention');
      assert.ok(!Object.hasOwn(initial.items[0]!, 'emoji'));
      assert.equal(await toggleReaction(binding, 'page', 'target', '❤️', 'reactor', 'Reactor'), true);
      assert.equal(await updateCommentInboxBulk(binding, 'reader', 'workspace', {
        action: 'archiveAll', kind: 'all', status: 'active', asOf: anchorId,
      }), 1);
      const active = await listCommentInbox(binding, 'reader', 'workspace', options);
      assert.deepEqual(active.items.map(({ kind, emoji, read }) => [kind, emoji, read]), [['reaction', '❤️', false]]);
      const archived = await listCommentInbox(binding, 'reader', 'workspace', { ...options, status: 'archived' });
      assert.deepEqual(archived.items.map(({ id, read, archived: state, emoji }) => [id, read, state, emoji]), [
        [reactionId, true, true, '👍'], [shareId, true, true, undefined],
        [anchorId, false, true, undefined], [archivedId, true, true, undefined],
      ]);
      assert.equal(archived.items.find(({ id }) => id === shareId)?.text, 'Original share note');
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
