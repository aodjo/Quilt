/**
 * Comment and reaction accessors.
 *
 * Comments are read one page at a time: two indexed queries (comments and
 * reactions for that page id) submitted as one batch and stitched together in
 * JS. The Express original read every comment of every page in the workspace to
 * answer "what are the comments on this page".
 */
import type { Comment, CommentNotificationMode, Reaction } from '../types';
import { readCommentTextAnchor } from '../lib/comment-text-anchor';
import { isDatabasePropertyCommentId, type DatabaseRowPropertyCommentTarget } from '../lib/database-property-comments';
import { recordCommentInbox, recordReactionInbox } from './inbox';
import { recordWorkspaceActivity, type workspaceActivityActor } from './workspace-activity';
import { toBool, toInt } from './util';

/** Raw comments row as D1 returns it. */
interface CommentRow {
  page_id: string;
  comment_id: string;
  text: string;
  author_id: string;
  author_name: string;
  created_at: number;
  edited_at: number | null;
  parent_id: string | null;
  block_id: string | null;
  text_anchor_json: string | null;
  property_id: string | null;
  resolved: number;
  unread?: number;
  unread_override?: number;
  thread_root_id?: string | null;
}

/** Raw comment_reactions row as D1 returns it. */
interface ReactionRow {
  page_id: string;
  comment_id: string;
  emoji: string;
  user_id: string;
  user_name: string;
}

/**
 * Maps one comments row to the application shape.
 *
 * Reactions start empty and are filled in by the caller that read them.
 *
 * @param row Raw D1 row.
 * @return Domain comment.
 */
export function rowToComment(row: CommentRow): Comment {
  const textAnchor = row.parent_id == null && readCommentTextAnchor(row.text_anchor_json, row.block_id);
  return {
    pageId: row.page_id,
    id: row.comment_id,
    text: row.text,
    authorId: row.author_id,
    authorName: row.author_name,
    parentId: row.parent_id ?? null,
    ...(row.parent_id == null && typeof row.block_id === 'string' && { blockId: row.block_id }),
    ...(textAnchor && { textAnchor }),
    ...(row.parent_id == null && isDatabasePropertyCommentId(row.property_id) && { propertyId: row.property_id }),
    ...(row.unread !== undefined && { unread: toBool(row.unread) }),
    resolved: toBool(row.resolved),
    createdAt: toInt(row.created_at, 0),
    ...(typeof row.edited_at === 'number' && { editedAt: row.edited_at }),
    reactions: [],
  };
}

/**
 * Maps one comment_reactions row to the application shape.
 *
 * @param row Raw D1 row.
 * @return Domain reaction.
 */
export function rowToReaction(row: ReactionRow): Reaction {
  return { emoji: row.emoji, userId: row.user_id, userName: row.user_name };
}

/** SELECT list shared by every comments read. */
const COMMENT_COLUMNS = `
  page_id,
  comment_id,
  text,
  author_id,
  author_name,
  created_at,
  edited_at,
  parent_id,
  block_id,
  text_anchor_json,
  property_id,
  resolved
`;

/** SELECT list shared by every reactions read. */
const REACTION_COLUMNS = `
  page_id,
  comment_id,
  emoji,
  user_id,
  user_name
`;

function commentReactions(db: D1Database, pageId: string, commentId: string): D1PreparedStatement {
  return db.prepare(`
    SELECT ${REACTION_COLUMNS}
    FROM comment_reactions
    WHERE page_id = ? AND comment_id = ?
    ORDER BY position ASC
  `).bind(pageId, commentId);
}

/**
 * Attaches reactions to the comments they belong to.
 *
 * @param comments Comments in display order.
 * @param reactionRows Reaction rows for the same page.
 * @return The same comments, with reactions filled in.
 */
function attachReactions(comments: Comment[], reactionRows: readonly ReactionRow[]): Comment[] {
  const byId = new Map<string, Comment>();
  for (const comment of comments) byId.set(comment.id, comment);
  for (const row of reactionRows) {
    const comment = byId.get(row.comment_id);
    if (!comment) continue;
    comment.reactions.push(rowToReaction(row));
  }
  return comments;
}

function commentNotificationPreference(db: D1Database, pageId: string, readerId: string) {
  return db.prepare(`
    SELECT notification_mode AS notificationMode FROM page_comment_preferences WHERE page_id = ? AND reader_id = ?
  `).bind(pageId, readerId);
}

type CommentNotificationPreference = { notificationMode: CommentNotificationMode };

export async function getCommentNotificationMode(
  db: D1Database, pageId: string, readerId: string,
): Promise<CommentNotificationMode> {
  const preference = await commentNotificationPreference(db, pageId, readerId).first<CommentNotificationPreference>();
  return preference?.notificationMode ?? 'replies';
}

async function pageComments(db: D1Database, pageId: string, readerId?: string, readMutes = false) {
  const selectThread = readerId === undefined ? '' : `
    WITH RECURSIVE thread_links(link_id, thread_root_id) AS (
      SELECT comment_id, comment_id FROM comments WHERE page_id = ? AND parent_id IS NULL
      UNION ALL
      SELECT c.comment_id, t.thread_root_id FROM thread_links t
      JOIN comments c ON c.page_id = ? AND c.parent_id = t.link_id
    )`;
  const selectUnread = readerId === undefined ? '' : `,
      EXISTS (
        SELECT 1 FROM comment_unread_threads
        WHERE page_id = comments.page_id AND comment_id = comments.comment_id AND reader_id = ?
      ) AS unread_override,
      CASE WHEN author_id = ? OR EXISTS (
        SELECT 1 FROM comment_read_receipts
        WHERE page_id = comments.page_id AND comment_id = comments.comment_id AND reader_id = ?
      ) THEN 0 ELSE 1 END AS unread,
      thread_root_id`;
  const [commentResult, reactionResult, preference, mutes] = await db.batch([
    db
      .prepare(
        `
        ${selectThread}
        SELECT ${COMMENT_COLUMNS}${selectUnread}
        FROM comments
        ${readerId === undefined ? '' : 'LEFT JOIN thread_links ON link_id = comment_id'}
        WHERE page_id = ?
        ORDER BY position ASC, created_at ASC, comment_id ASC
      `,
      )
      .bind(...(readerId === undefined ? [pageId] : [pageId, pageId, readerId, readerId, readerId, pageId])),
    db
      .prepare(
        `
        SELECT ${REACTION_COLUMNS}
        FROM comment_reactions
        WHERE page_id = ?
        ORDER BY comment_id ASC, position ASC
      `,
      )
      .bind(pageId),
    ...(readerId === undefined ? [] : [commentNotificationPreference(db, pageId, readerId)]),
    ...(readMutes && readerId !== undefined ? [db.prepare(`
      SELECT comment_id FROM comment_thread_mutes WHERE page_id = ? AND reader_id = ?
    `).bind(pageId, readerId)] : []),
  ]);
  return {
    rows: (commentResult?.results ?? []) as CommentRow[],
    reactions: (reactionResult?.results ?? []) as ReactionRow[],
    notificationMode: (preference?.results?.[0] as CommentNotificationPreference | undefined)
      ?.notificationMode ?? 'replies',
    mutedThreads: new Set(((mutes?.results ?? []) as { comment_id: string }[]).map(({ comment_id }) => comment_id)),
  };
}

/** Lists every comment on one page, with its reactions. */
export async function listComments(db: D1Database, pageId: string): Promise<Comment[]> {
  const { rows, reactions } = await pageComments(db, pageId);
  return attachReactions(rows.map(rowToComment), reactions);
}

function mentionedUsernames(text: string): string[] {
  return Array.from(text.matchAll(/(?:^|[^a-z0-9._@-])@([a-z0-9._-]+)/gi), ([, name]) => name!.toLowerCase());
}

/** Projects only the current reader's preferences, participation and read receipts. */
export async function listCommentsWithReadState(
  db: D1Database,
  pageId: string,
  reader: { id: string; username?: string },
): Promise<{ comments: Comment[]; notificationMode: CommentNotificationMode }> {
  const signedIn = reader.username !== undefined;
  const { rows, reactions, notificationMode, mutedThreads } = await pageComments(db, pageId, reader.id, signedIn);
  const followedThreads = new Set<string>();
  if (notificationMode === 'replies') {
    const username = reader.username?.toLowerCase();
    for (const row of rows)
      if (row.author_id === reader.id || (username && mentionedUsernames(row.text).includes(username)))
        followedThreads.add(row.thread_root_id ?? row.comment_id);
  }
  const comments = rows.map((row) => {
    const threadId = row.thread_root_id ?? row.comment_id;
    const follows = notificationMode === 'all' || followedThreads.has(threadId);
    return {
      ...rowToComment(row),
      ...(signedIn && row.parent_id === null && follows && { muted: mutedThreads.has(threadId) }),
      unread: toBool(row.unread_override) || (toBool(row.unread) && follows),
    };
  });
  return { comments: attachReactions(comments, reactions), notificationMode };
}

export async function setCommentNotificationMode(
  db: D1Database,
  pageId: string,
  readerId: string,
  mode: CommentNotificationMode,
): Promise<void> {
  await db.prepare(`
    INSERT INTO page_comment_preferences (page_id, reader_id, notification_mode) VALUES (?, ?, ?)
    ON CONFLICT (page_id, reader_id) DO UPDATE SET notification_mode = excluded.notification_mode
  `).bind(pageId, readerId, mode).run();
}

const THREAD_ROOT = 'page_id = ? AND comment_id = ? AND parent_id IS NULL';
const MESSAGE_ANCESTORS = `
  WITH RECURSIVE ancestors(message_id, node_id, parent_id, author_id) AS (
    SELECT comment_id, comment_id, parent_id, author_id FROM comments
    WHERE page_id = ? AND comment_id IN (SELECT value FROM json_each(?))
    UNION
    SELECT a.message_id, c.comment_id, c.parent_id, a.author_id FROM ancestors a
    JOIN comments c ON c.page_id = ? AND c.comment_id = a.parent_id
  )
`;

/** Updates only this reader's mute for an existing discussion root. */
export async function setCommentThreadMuted(
  db: D1Database,
  pageId: string,
  threadId: string,
  readerId: string,
  muted: boolean,
): Promise<boolean> {
  const write = muted ? db.prepare(`
    INSERT INTO comment_thread_mutes (page_id, comment_id, reader_id)
    SELECT page_id, comment_id, ? FROM comments WHERE ${THREAD_ROOT}
    ON CONFLICT (page_id, comment_id, reader_id) DO NOTHING
  `).bind(readerId, pageId, threadId) : db.prepare(`
    DELETE FROM comment_thread_mutes WHERE page_id = ? AND comment_id = ? AND reader_id = ?
  `).bind(pageId, threadId, readerId);
  const [root] = await db.batch([
    db.prepare(`SELECT 1 FROM comments WHERE ${THREAD_ROOT}`).bind(pageId, threadId), write,
  ]);
  return !!root?.results?.length;
}

/** Marks only supplied messages in a current thread. Deleted or unrelated IDs are ignored. */
export async function markCommentsRead(
  db: D1Database,
  pageId: string,
  threadId: string,
  readerId: string,
  commentIds: readonly string[],
): Promise<boolean> {
  const selection = [pageId, JSON.stringify(commentIds), pageId];
  const [root] = await db.batch([
    db.prepare(`SELECT 1 FROM comments WHERE ${THREAD_ROOT}`)
      .bind(pageId, threadId),
    db.prepare(`
      ${MESSAGE_ANCESTORS}
      INSERT INTO comment_read_receipts (page_id, comment_id, reader_id)
      SELECT ?, message_id, ? FROM ancestors
      WHERE node_id = ? AND parent_id IS NULL AND author_id <> ?
      ON CONFLICT (page_id, comment_id, reader_id) DO NOTHING
    `).bind(...selection, pageId, readerId, threadId, readerId),
    db.prepare(`
      ${MESSAGE_ANCESTORS}
      DELETE FROM comment_unread_threads WHERE page_id = ? AND comment_id = ? AND reader_id = ?
      AND EXISTS (SELECT 1 FROM ancestors WHERE node_id = comment_unread_threads.comment_id AND parent_id IS NULL)
    `).bind(...selection, pageId, threadId, readerId),
  ]);
  return !!root?.results?.length;
}

/** Adds a private unread override independently of the thread's message receipts. */
export async function markThreadUnread(
  db: D1Database,
  pageId: string,
  threadId: string,
  readerId: string,
): Promise<boolean> {
  const [root] = await db.batch([
    db.prepare(`SELECT 1 FROM comments WHERE ${THREAD_ROOT}`).bind(pageId, threadId),
    db.prepare(`
      INSERT INTO comment_unread_threads (page_id, comment_id, reader_id)
      SELECT page_id, comment_id, ? FROM comments WHERE ${THREAD_ROOT}
      ON CONFLICT (page_id, comment_id, reader_id) DO NOTHING
    `).bind(readerId, pageId, threadId),
  ]);
  return !!root?.results?.length;
}

/**
 * Reads one comment by its composite primary key, with its reactions.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param commentId Comment id.
 * @return The comment, or null.
 */
export async function getComment(
  db: D1Database,
  pageId: string,
  commentId: string,
): Promise<Comment | null> {
  const [commentResult, reactionResult] = await db.batch([
    db
      .prepare(`SELECT ${COMMENT_COLUMNS} FROM comments WHERE page_id = ? AND comment_id = ?`)
      .bind(pageId, commentId),
    commentReactions(db, pageId, commentId),
  ]);

  const row = ((commentResult?.results ?? []) as CommentRow[])[0];
  if (!row) return null;

  const comment = rowToComment(row);
  attachReactions([comment], (reactionResult?.results ?? []) as ReactionRow[]);
  return comment;
}

/** Updates an author's message, atomically checking the client's previous text if supplied. */
export async function editComment(
  db: D1Database,
  pageId: string,
  commentId: string,
  authorId: string,
  text: string,
  expectedText?: string,
): Promise<Comment | null> {
  const [edited, reactions] = await db.batch([
    db.prepare(`
      UPDATE comments
      SET edited_at = CASE WHEN text <> ? THEN MAX(?, created_at, COALESCE(edited_at + 1, 0)) ELSE edited_at END,
          text = ?
      WHERE page_id = ? AND comment_id = ? AND author_id = ? AND (? IS NULL OR text = ?)
      RETURNING ${COMMENT_COLUMNS}
    `).bind(text, Date.now(), text, pageId, commentId, authorId, expectedText ?? null, expectedText ?? null),
    commentReactions(db, pageId, commentId),
  ]);
  const row = edited?.results[0] as CommentRow | undefined;
  if (!row) return null;
  const comment = rowToComment(row);
  attachReactions([comment], (reactions?.results ?? []) as ReactionRow[]);
  return comment;
}

/**
 * Appends one comment to a page.
 *
 * `position` is derived inside the statement so a new comment lands at the end
 * of the thread without a separate read. Any `reactions` on the argument are
 * ignored — a brand new comment has none, and replaying reactions is the
 * restore path's job.
 *
 * @param db D1 binding.
 * @param comment Comment to insert.
 * @return Whether a comment was inserted. Replies require a parent on the same page.
 */
export async function insertComment(
  db: D1Database,
  comment: Comment,
  propertyTarget?: DatabaseRowPropertyCommentTarget,
  actor?: ReturnType<typeof workspaceActivityActor>,
): Promise<boolean> {
  if (comment.propertyId !== undefined && !propertyTarget) return false;
  const propertyGate = propertyTarget ? `
    AND EXISTS (
      SELECT 1 FROM page_content source
      JOIN pages_meta database ON database.id = source.page_id AND database.type = 'database'
        AND database.wrapped_key IS NULL
      JOIN pages_meta row_page ON row_page.parent_id = database.id
        AND row_page.workspace_id IS database.workspace_id
        AND row_page.type = 'doc' AND row_page.wrapped_key IS NULL
      WHERE source.page_id = ? AND source.type = 'database' AND row_page.id = ?
        AND CASE WHEN json_valid(source.content)
          THEN COALESCE(json_extract(source.content, '$.revision'), 0) = ? ELSE 0 END
    )` : '';
  const insert = db
    .prepare(
      `
      INSERT INTO comments(
        page_id, comment_id, text, author_id, author_name, created_at,
        parent_id, block_id, text_anchor_json, property_id, resolved, position
      ) SELECT
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        COALESCE((SELECT MAX(position) + 1 FROM comments WHERE page_id = ?), 0)
      WHERE (? IS NULL OR EXISTS(SELECT 1 FROM comments WHERE page_id = ? AND comment_id = ?))
      ${propertyGate}
    `,
    )
    .bind(
      comment.pageId,
      comment.id,
      comment.text,
      comment.authorId,
      comment.authorName,
      comment.createdAt,
      comment.parentId ?? null,
      comment.blockId ?? null,
      comment.textAnchor ? JSON.stringify(comment.textAnchor) : null,
      comment.propertyId ?? null,
      comment.resolved ? 1 : 0,
      comment.pageId,
      comment.parentId ?? null,
      comment.pageId,
      comment.parentId ?? null,
      ...(propertyTarget ? [propertyTarget.databaseId, comment.pageId, propertyTarget.revision] : []),
    );
  const reply = comment.parentId != null;
  if (!actor && !reply) return Number((await insert.run()).meta.changes) === 1;
  const mentions = mentionedUsernames(comment.text);
  const [result] = await db.batch([
    insert,
    ...(actor ? [
      recordCommentInbox(db, comment, mentions),
      recordWorkspaceActivity(db, {
        ...actor,
        pageId: comment.pageId,
        kind: 'commentPosted',
        commentId: comment.id,
        createdAt: comment.createdAt,
      }),
    ] : []),
    ...(reply ? [replyUnmuteStatement(db, comment, mentions)] : []),
  ]);
  return Number(result?.meta.changes) === 1;
}

/** Resumes notifications for the author and exactly mentioned readers in the new reply's thread. */
function replyUnmuteStatement(db: D1Database, comment: Comment, mentions: readonly string[]): D1PreparedStatement {
  return db.prepare(`
    WITH RECURSIVE ancestors(comment_id, parent_id) AS (
      SELECT comment_id, parent_id FROM comments WHERE page_id = ? AND comment_id = ? AND parent_id = ?
      UNION
      SELECT c.comment_id, c.parent_id FROM ancestors a
      JOIN comments c ON c.page_id = ? AND c.comment_id = a.parent_id
    )
    DELETE FROM comment_thread_mutes
    WHERE page_id = ? AND comment_id = (SELECT comment_id FROM ancestors WHERE parent_id IS NULL)
      AND (reader_id = ? OR reader_id IN (
        SELECT id FROM users WHERE LOWER(username) IN (SELECT value FROM json_each(?))
      ))
  `).bind(
    comment.pageId, comment.id, comment.parentId, comment.pageId, comment.pageId, comment.authorId,
    JSON.stringify(mentions),
  );
}

/**
 * Deletes one comment and its direct replies.
 *
 * Matches the Express behaviour exactly (`c.id !== id && c.parentId !== id`)
 * rather than leaning on the self-referencing cascade, which would also take
 * replies-of-replies. Reactions on the deleted rows cascade away.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param commentId Comment id.
 * @return True when at least one row was removed.
 */
export async function deleteComment(
  db: D1Database,
  pageId: string,
  commentId: string,
): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM comments WHERE page_id = ? AND (comment_id = ? OR parent_id = ?)')
    .bind(pageId, commentId, commentId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Sets the resolved flag on one comment.
 *
 * The Express version toggled; here the caller passes the value it wants,
 * because the caller has already read the comment to check permission and a
 * blind toggle would race with a second request.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param commentId Comment id.
 * @param resolved New resolved state.
 * @return True when the comment existed.
 */
export async function setResolved(
  db: D1Database,
  pageId: string,
  commentId: string,
  resolved: boolean,
): Promise<boolean> {
  const result = await db
    .prepare('UPDATE comments SET resolved = ? WHERE page_id = ? AND comment_id = ?')
    .bind(resolved ? 1 : 0, pageId, commentId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Toggles one user's reaction on a comment.
 *
 * The existence check is not decoration: comment_reactions has a foreign key to
 * comments, so inserting a reaction on a comment that has been deleted would
 * fail the whole request instead of returning the 404 the client expects.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param commentId Comment id.
 * @param emoji Reaction emoji.
 * @param userId Reacting user.
 * @param userName Display name stored alongside the reaction.
 * @return True when added, false when removed, null when the comment is gone.
 */
export async function toggleReaction(
  db: D1Database,
  pageId: string,
  commentId: string,
  emoji: string,
  userId: string,
  userName: string,
): Promise<boolean | null> {
  const [removed, added] = await db.batch([
    db.prepare(`
      DELETE FROM comment_reactions WHERE page_id = ? AND comment_id = ? AND emoji = ? AND user_id = ?
    `).bind(pageId, commentId, emoji, userId),
    db.prepare(`
      INSERT INTO comment_reactions(page_id, comment_id, emoji, user_id, user_name, position)
      SELECT ?, ?, ?, ?, ?,
        COALESCE((SELECT MAX(position) + 1 FROM comment_reactions WHERE page_id = ? AND comment_id = ?), 0)
      WHERE changes() = 0 AND EXISTS (SELECT 1 FROM comments WHERE page_id = ? AND comment_id = ?)
    `).bind(pageId, commentId, emoji, userId, userName, pageId, commentId, pageId, commentId),
    recordReactionInbox(db, pageId, commentId, emoji, userId),
  ]);
  if (Number(added?.meta.changes) > 0) return true;
  // D1 includes rows removed by the Inbox foreign-key cascade in its change count.
  return Number(removed?.meta.changes) > 0 ? false : null;
}
