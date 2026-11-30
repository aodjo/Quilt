/**
 * Comment and reaction accessors.
 *
 * Comments are read one page at a time: two indexed queries (comments and
 * reactions for that page id) submitted as one batch and stitched together in
 * JS. The Express original read every comment of every page in the workspace to
 * answer "what are the comments on this page".
 */
import type { Comment, Reaction } from '../types';
import { toBool, toInt } from './util';

/** Raw comments row as D1 returns it. */
interface CommentRow {
  page_id: string;
  comment_id: string;
  text: string;
  author_id: string;
  author_name: string;
  created_at: number;
  parent_id: string | null;
  resolved: number;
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
  return {
    pageId: row.page_id,
    id: row.comment_id,
    text: row.text,
    authorId: row.author_id,
    authorName: row.author_name,
    parentId: row.parent_id ?? null,
    resolved: toBool(row.resolved),
    createdAt: toInt(row.created_at, 0),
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
  parent_id,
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

/**
 * Lists every comment on one page, with its reactions.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @return Comments in display order.
 */
export async function listComments(db: D1Database, pageId: string): Promise<Comment[]> {
  const [commentResult, reactionResult] = await db.batch([
    db
      .prepare(
        `
        SELECT ${COMMENT_COLUMNS}
        FROM comments
        WHERE page_id = ?
        ORDER BY position ASC, created_at ASC, comment_id ASC
      `,
      )
      .bind(pageId),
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
  ]);

  const comments = ((commentResult?.results ?? []) as CommentRow[]).map(rowToComment);
  return attachReactions(comments, (reactionResult?.results ?? []) as ReactionRow[]);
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
    db
      .prepare(
        `
        SELECT ${REACTION_COLUMNS}
        FROM comment_reactions
        WHERE page_id = ? AND comment_id = ?
        ORDER BY position ASC
      `,
      )
      .bind(pageId, commentId),
  ]);

  const row = ((commentResult?.results ?? []) as CommentRow[])[0];
  if (!row) return null;

  const comment = rowToComment(row);
  attachReactions([comment], (reactionResult?.results ?? []) as ReactionRow[]);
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
 * @return Nothing.
 */
export async function insertComment(db: D1Database, comment: Comment): Promise<void> {
  await db
    .prepare(
      `
      INSERT INTO comments(
        page_id, comment_id, text, author_id, author_name, created_at,
        parent_id, resolved, position
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        COALESCE((SELECT MAX(position) + 1 FROM comments WHERE page_id = ?), 0)
      )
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
      comment.resolved ? 1 : 0,
      comment.pageId,
    )
    .run();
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
  const [commentResult, reactionResult] = await db.batch([
    db
      .prepare('SELECT 1 AS ok FROM comments WHERE page_id = ? AND comment_id = ?')
      .bind(pageId, commentId),
    db
      .prepare(
        `
        SELECT 1 AS ok
        FROM comment_reactions
        WHERE page_id = ? AND comment_id = ? AND emoji = ? AND user_id = ?
      `,
      )
      .bind(pageId, commentId, emoji, userId),
  ]);

  if (((commentResult?.results ?? []) as unknown[]).length === 0) return null;
  const exists = ((reactionResult?.results ?? []) as unknown[]).length > 0;

  if (exists) {
    await db
      .prepare(
        `
        DELETE FROM comment_reactions
        WHERE page_id = ? AND comment_id = ? AND emoji = ? AND user_id = ?
      `,
      )
      .bind(pageId, commentId, emoji, userId)
      .run();
    return false;
  }

  await db
    .prepare(
      `
      INSERT INTO comment_reactions(page_id, comment_id, emoji, user_id, user_name, position)
      VALUES (
        ?, ?, ?, ?, ?,
        COALESCE((SELECT MAX(position) + 1 FROM comment_reactions WHERE page_id = ? AND comment_id = ?), 0)
      )
      ON CONFLICT(page_id, comment_id, emoji, user_id) DO UPDATE SET
        user_name = excluded.user_name
    `,
    )
    .bind(pageId, commentId, emoji, userId, userName, pageId, commentId)
    .run();
  return true;
}
