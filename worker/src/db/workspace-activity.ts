import type { User } from '../types';
import { pagePermissionRankQuery } from './permissions';

export type WorkspaceActivityKind =
  | 'pageCreated'
  | 'pageEdited'
  | 'databaseEdited'
  | 'commentPosted'
  | 'pageMoved'
  | 'pageSharingChanged';

interface WorkspaceActivityRecord {
  pageId: string;
  kind: WorkspaceActivityKind;
  actorId: string;
  authorName: string;
  createdAt?: number;
  commentId?: string;
  rootId?: string;
  requireChange?: boolean;
}

interface WorkspaceActivityCursor {
  createdAt: number;
  id: string;
}

interface WorkspaceActivityRow {
  id: string;
  pageId: string;
  pageTitle: string;
  kind: WorkspaceActivityKind;
  authorName: string;
  createdAt: number;
  commentId: string | null;
  rootId: string | null;
}

const PAGE_SIZE = 20;
const EDIT_WINDOW = 5 * 60 * 1000;

export function workspaceActivityActor(user: Pick<User, 'id' | 'name' | 'username'>) {
  return { actorId: user.id, authorName: user.name || user.username };
}

/**
 * Bind a record statement for either D1 batches or the Self-host SQLite transaction.
 * When requireChange is set, put it immediately after the mutation being recorded.
 */
export function recordWorkspaceActivity<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  event: WorkspaceActivityRecord,
): Statement {
  const { pageId, kind, actorId, authorName, createdAt = Date.now(), commentId, rootId, requireChange } = event;
  const edited = kind === 'pageEdited' || kind === 'databaseEdited';
  const changes = requireChange ? 'AND changes() = 1' : '';
  const columns = '(id, workspace_id, page_id, kind, actor_id, author_name, created_at, edit_bucket, comment_id, root_id)';
  const activePage = "p.workspace_id IS NOT NULL AND p.scope IN ('personal', 'team')";
  if (kind === 'commentPosted') {
    return db.prepare(`
      WITH RECURSIVE lineage(comment_id, parent_id) AS (
        SELECT comment_id, parent_id FROM comments WHERE page_id = ? AND comment_id = ? AND author_id = ?
        UNION
        SELECT c.comment_id, c.parent_id FROM lineage l
        JOIN comments c ON c.page_id = ? AND c.comment_id = l.parent_id
      )
      INSERT INTO workspace_activity ${columns}
      SELECT lower(hex(randomblob(16))), p.workspace_id, p.id, 'commentPosted', ?, ?, ?, NULL, ?, l.comment_id
      FROM pages_meta p JOIN lineage l ON l.parent_id IS NULL
      WHERE p.id = ? AND ${activePage} AND (? IS NULL OR l.comment_id = ?) ${changes}
      ON CONFLICT DO NOTHING
    `).bind(pageId, commentId ?? null, actorId, pageId, actorId, authorName, createdAt,
      commentId ?? null, pageId, rootId ?? null, rootId ?? null);
  }
  return db.prepare(`
    INSERT INTO workspace_activity ${columns}
    SELECT lower(hex(randomblob(16))), p.workspace_id, p.id, ?, ?, ?, ?, ?, NULL, NULL
    FROM pages_meta p WHERE p.id = ? AND ${activePage} ${changes}
    ON CONFLICT DO NOTHING
  `).bind(kind, actorId, authorName, createdAt, edited ? Math.floor(createdAt / EDIT_WINDOW) : null, pageId);
}

export async function listWorkspaceActivity(
  db: D1Database,
  userId: string,
  workspaceId: string,
  cursor?: WorkspaceActivityCursor,
) {
  const scope = `
    FROM workspace_activity activity
    JOIN pages_meta p ON p.id = activity.page_id AND p.workspace_id = activity.workspace_id
    CROSS JOIN viewer
    WHERE activity.workspace_id = ? AND p.scope IN ('personal', 'team')
      AND (${pagePermissionRankQuery(false, 'activity.page_id', 'viewer.id')}) > 0
  `;
  const viewer = 'WITH viewer(id) AS (VALUES (?))';
  const rows = db.prepare(`
    ${viewer}
    SELECT activity.id, activity.page_id AS pageId, p.title AS pageTitle, activity.kind, activity.author_name AS authorName,
      activity.created_at AS createdAt, activity.comment_id AS commentId, activity.root_id AS rootId
    ${scope}
      ${cursor ? 'AND (activity.created_at, activity.id) < (?, ?)' : ''}
    ORDER BY activity.created_at DESC, activity.id DESC LIMIT ?
  `).bind(userId, workspaceId, ...(cursor ? [cursor.createdAt, cursor.id] : []), PAGE_SIZE + 1);
  const [page, anchor] = await db.batch<WorkspaceActivityRow>([
    rows,
    ...(cursor ? [db.prepare(`
      ${viewer} SELECT activity.id ${scope}
      AND activity.id = ? AND activity.created_at = ?
    `).bind(userId, workspaceId, cursor.id, cursor.createdAt)] : []),
  ]);
  if (cursor && !anchor?.results.length) return null;
  const result = page?.results ?? [];
  const items = result.slice(0, PAGE_SIZE).map(({ commentId, rootId, ...event }) => ({
    ...event, ...(commentId !== null && rootId !== null && { commentId, rootId }),
  }));
  const last = items.at(-1);
  return {
    items,
    nextCursor: result.length > PAGE_SIZE && last ? btoa(JSON.stringify([last.createdAt, last.id])) : null,
  };
}
