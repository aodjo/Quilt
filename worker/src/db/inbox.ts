import type { Comment } from '../types';
import { pagePermissionRankQuery } from './permissions';

export type InboxStatus = 'active' | 'unread' | 'archived';
export type InboxKind = 'all' | 'discussion' | 'mention' | 'access';
export interface InboxCursor { createdAt: number; id: string }
export interface InboxPatch { read?: boolean; archived?: boolean }
export interface InboxBulkPatch {
  action: 'archiveRead' | 'archiveAll' | 'markAllRead';
  kind: InboxKind;
  status: Exclude<InboxStatus, 'archived'>;
  asOf: string | null;
}

interface InboxListOptions {
  status: InboxStatus;
  kind: InboxKind;
  cursor?: InboxCursor;
  summary: boolean;
}

const PAGE_SIZE = 50;

/** Called immediately after inserting a real comment, within the same D1 batch. */
export function recordCommentInbox(
  db: D1Database,
  comment: Comment,
  mentionedUsernames: readonly string[],
): D1PreparedStatement {
  return db.prepare(`
    WITH RECURSIVE
    posted AS MATERIALIZED (
      SELECT c.page_id, c.comment_id, c.parent_id, c.author_id, c.created_at, p.workspace_id
      FROM comments c JOIN pages_meta p ON p.id = c.page_id
      WHERE c.page_id = ? AND c.comment_id = ? AND changes() = 1 AND p.workspace_id IS NOT NULL
    ),
    lineage(comment_id, parent_id) AS (
      SELECT comment_id, parent_id FROM posted
      UNION
      SELECT c.comment_id, c.parent_id FROM lineage a
      JOIN posted n JOIN comments c ON c.page_id = n.page_id AND c.comment_id = a.parent_id
    ),
    rooted AS (
      SELECT n.*, a.comment_id AS root_id FROM posted n JOIN lineage a ON a.parent_id IS NULL
    ),
    discussion(comment_id, author_id, text) AS (
      SELECT c.comment_id, c.author_id, c.text FROM rooted n
      JOIN comments c ON c.page_id = n.page_id AND c.comment_id = n.root_id
      WHERE n.parent_id IS NOT NULL
      UNION ALL
      SELECT c.comment_id, c.author_id, c.text FROM discussion d
      JOIN rooted n JOIN comments c ON c.page_id = n.page_id AND c.parent_id = d.comment_id
      WHERE c.comment_id <> n.comment_id
    ),
    mention_locations(text, offset, remaining) AS (
      SELECT text, instr(text, '@'), ltrim(substr(text, instr(text, '@')), '@')
      FROM discussion WHERE text GLOB '*@[A-Za-z0-9._-]*'
      UNION ALL
      SELECT text, length(text) - length(remaining) + instr(remaining, '@'),
        ltrim(substr(remaining, instr(remaining, '@')), '@')
      FROM mention_locations WHERE instr(remaining, '@') > 0
    ),
    username_lengths(size) AS (
      VALUES (1) UNION ALL SELECT size + 1 FROM username_lengths WHERE size < 32
    ),
    audience(recipient_id, priority) AS (
      SELECT u.id, 3 FROM users u JOIN json_each(?) names ON LOWER(u.username) = names.value
      UNION ALL
      SELECT author_id, 2 FROM discussion
      UNION ALL
      SELECT u.id, 2 FROM mention_locations m JOIN username_lengths l
      JOIN users u ON LOWER(u.username) = LOWER(substr(m.text, m.offset + 1, l.size))
      WHERE (m.offset = 1 OR substr(m.text, m.offset - 1, 1) NOT GLOB '[A-Za-z0-9._@-]')
        AND substr(m.text, m.offset + 1, 1) GLOB '[A-Za-z0-9._-]'
        AND substr(m.text, m.offset + l.size + 1, 1) NOT GLOB '[A-Za-z0-9._-]'
      UNION ALL
      SELECT p.reader_id, 1 FROM rooted n
      JOIN page_comment_preferences p ON p.page_id = n.page_id AND p.notification_mode = 'all'
    ),
    recipients AS (
      SELECT recipient_id, MAX(priority) AS priority FROM audience GROUP BY recipient_id
    )
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, root_id, comment_id, kind, created_at)
    SELECT lower(hex(randomblob(16))), r.recipient_id, n.workspace_id, n.page_id, n.root_id, n.comment_id,
      CASE WHEN r.priority = 3 THEN 'mention' WHEN n.parent_id IS NOT NULL THEN 'reply' ELSE 'comment' END,
      n.created_at
    FROM rooted n JOIN recipients r JOIN users u ON u.id = r.recipient_id
    WHERE r.recipient_id <> n.author_id
      AND (r.priority = 3 OR NOT EXISTS (
        SELECT 1 FROM comment_thread_mutes m
        WHERE m.page_id = n.page_id AND m.comment_id = n.root_id AND m.reader_id = r.recipient_id
      ))
      AND (${pagePermissionRankQuery(false, 'n.page_id', 'r.recipient_id')}) > 0
    ON CONFLICT (recipient_id, page_id, comment_id) WHERE kind <> 'reaction' DO NOTHING
  `).bind(comment.pageId, comment.id, JSON.stringify(mentionedUsernames));
}

/** Called immediately after inserting a real reaction within the same D1 batch. */
export function recordReactionInbox(
  db: D1Database,
  pageId: string,
  commentId: string,
  emoji: string,
  reactorId: string,
): D1PreparedStatement {
  return db.prepare(`
    WITH RECURSIVE reacted AS MATERIALIZED (
      SELECT r.page_id, r.comment_id, r.emoji, r.user_id, c.parent_id, c.author_id, p.workspace_id
      FROM comment_reactions r
      JOIN comments c ON c.page_id = r.page_id AND c.comment_id = r.comment_id
      JOIN pages_meta p ON p.id = r.page_id
      JOIN users recipient ON recipient.id = c.author_id
      WHERE r.page_id = ? AND r.comment_id = ? AND r.emoji = ? AND r.user_id = ?
        AND changes() = 1 AND p.workspace_id IS NOT NULL AND c.author_id <> r.user_id
    ),
    lineage(comment_id, parent_id) AS (
      SELECT comment_id, parent_id FROM reacted
      UNION
      SELECT c.comment_id, c.parent_id FROM lineage a
      JOIN reacted r JOIN comments c ON c.page_id = r.page_id AND c.comment_id = a.parent_id
    )
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, root_id, comment_id,
      kind, reaction_emoji, reaction_user_id, created_at)
    SELECT lower(hex(randomblob(16))), r.author_id, r.workspace_id, r.page_id, a.comment_id, r.comment_id,
      'reaction', r.emoji, r.user_id, ?
    FROM reacted r JOIN lineage a ON a.parent_id IS NULL
    WHERE (${pagePermissionRankQuery(false, 'r.page_id', 'r.author_id')}) > 0
    ON CONFLICT (page_id, comment_id, reaction_emoji, reaction_user_id) DO NOTHING
  `).bind(pageId, commentId, emoji, reactorId, Date.now());
}

/** Called immediately after inserting a direct page grant within the same D1 batch. */
export function recordPageShareInbox(
  db: D1Database,
  pageId: string,
  recipientId: string,
  actorId: string,
  actorName: string,
  message: string | null,
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, kind, share_recipient_id,
      share_actor_id, share_actor_name, share_message, created_at)
    SELECT lower(hex(randomblob(16))), g.user_id, p.workspace_id, p.id, 'pageShare', g.user_id,
      g.granted_by, ?, ?, g.created_at
    FROM page_permissions g JOIN pages_meta p ON p.id = g.page_id
    WHERE changes() = 1 AND g.page_id = ? AND g.user_id = ? AND g.granted_by = ?
      AND g.user_id <> g.granted_by AND p.workspace_id IS NOT NULL
    ON CONFLICT (page_id, share_recipient_id) DO NOTHING
  `).bind(actorName, message, pageId, recipientId, actorId);
}

/** Called immediately after the pending request is inserted in the same D1 batch. */
export function recordPageAccessRequestInbox(db: D1Database, requestId: string): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, kind, access_request_id, created_at)
    SELECT lower(hex(randomblob(16))), req.manager_id, req.workspace_id, req.page_id, 'pageAccessRequest', req.id, req.created_at
    FROM page_access_requests req WHERE changes() = 1 AND req.id = ? AND req.status = 'pending'
    ON CONFLICT (access_request_id, kind) DO NOTHING
  `).bind(requestId);
}

export interface PersonAssignment {
  rowId: string;
  propertyId: string;
  recipientId: string;
}

interface PersonAssignmentCommit {
  pageId: string;
  commitToken: string;
  actorId: string;
  authorName: string;
  createdAt: number;
  assignments: readonly PersonAssignment[];
}

/** Called with candidates for one successful database mutation inside its compare-and-swap batch. */
export function recordPersonAssignments(db: D1Database, event: PersonAssignmentCommit): D1PreparedStatement {
  return db.prepare(`
    WITH candidates AS MATERIALIZED (
      SELECT DISTINCT value ->> 'rowId' AS row_id, value ->> 'propertyId' AS property_id,
        value ->> 'recipientId' AS recipient_id FROM json_each(?) WHERE type = 'object'
    ), source AS MATERIALIZED (
      SELECT p.id, p.workspace_id, d.content
      FROM page_content d JOIN pages_meta p ON p.id = d.page_id
      WHERE d.page_id = ? AND d.type = 'database' AND p.type = 'database'
        AND p.workspace_id IS NOT NULL AND p.scope IN ('personal', 'team')
        AND CASE WHEN json_valid(d.content) THEN d.content ->> '_commit' END = ?
    ), person_properties AS MATERIALIZED (
      SELECT prop.value ->> 'id' AS id FROM source
      JOIN json_each(source.content, '$.schema.properties') prop WHERE prop.type = 'object'
        AND prop.value ->> 'type' = 'person'
        AND COALESCE(prop.value ->> 'personNotifications', 'users') <> 'none'
    ), target_rows AS MATERIALIZED (
      SELECT r.value ->> 'id' AS id, r.value -> 'cells' AS cells
      FROM source JOIN json_each(source.content, '$.rows') r WHERE r.type = 'object'
    )
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, kind,
      assignment_row_id, assignment_property_id, assignment_actor_id, assignment_actor_name,
      assignment_commit, created_at)
    SELECT lower(hex(randomblob(16))), candidate.recipient_id, source.workspace_id, source.id, 'personAssigned',
      candidate.row_id, candidate.property_id, ?, ?, ?, ?
    FROM source CROSS JOIN candidates candidate
    JOIN users u ON u.id = candidate.recipient_id
    JOIN person_properties prop ON prop.id = candidate.property_id
    JOIN target_rows r ON r.id = candidate.row_id
    WHERE candidate.recipient_id <> ?
      AND EXISTS (
        SELECT 1 FROM json_each(r.cells) cell
        JOIN json_each(CASE WHEN cell.type = 'array' THEN cell.value ELSE '[]' END) assignee
        WHERE cell.key = candidate.property_id AND assignee.type = 'text' AND assignee.value = candidate.recipient_id
      )
      AND (${pagePermissionRankQuery(false, 'source.id', 'candidate.recipient_id')}) > 0
    ON CONFLICT (recipient_id, page_id, assignment_row_id, assignment_property_id, assignment_commit)
      WHERE kind = 'personAssigned' DO NOTHING
  `).bind(JSON.stringify(event.assignments), event.pageId, event.commitToken,
    event.actorId, event.authorName, event.commitToken, event.createdAt, event.actorId);
}

export function canReadButtonDependencies(ids: string, workspace: string, actor: string, includeLink = false) {
  return `NOT EXISTS (
    SELECT 1 FROM json_each(${ids}) dependency
    LEFT JOIN pages_meta referenced ON referenced.id=dependency.value
    WHERE referenced.id IS NULL OR referenced.workspace_id IS NOT ${workspace}
      OR referenced.type<>'database' OR NULLIF(referenced.wrapped_key,'') IS NOT NULL
      OR COALESCE((${pagePermissionRankQuery(includeLink, 'referenced.id', actor)}),0)<1
  )`;
}

export function recordButtonNotifications(db: D1Database, event: {
  pageId: string;
  generation: number;
  requestId: string;
  rowId: string;
  actorName: string;
  message: string;
  recipientIds: readonly string[];
  includeActor: boolean;
  dependencies?: readonly string[];
  createdAt: number;
}): D1PreparedStatement {
  const dependencies = event.dependencies?.length ? JSON.stringify(event.dependencies) : null;
  return db.prepare(`
    INSERT INTO comment_inbox (id, recipient_id, workspace_id, page_id, kind,
      button_row_id, button_request_id, button_actor_name, button_message, created_at, button_dependencies)
    SELECT lower(hex(randomblob(16))), recipient.id, page.workspace_id, page.id, 'buttonNotification',
      ?, receipt.request_id, ?, ?, ?, ?
    FROM database_button_runs receipt JOIN pages_meta page
      ON page.id=receipt.source_id AND page.created_at=receipt.source_created_at
    JOIN users recipient ON recipient.id IN (
      SELECT member.user_id FROM workspace_members member WHERE member.workspace_id=page.workspace_id
        AND member.user_id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT receipt.actor_id WHERE ?
    )
    WHERE receipt.source_id=? AND receipt.source_created_at=? AND receipt.request_id=?
      AND page.workspace_id IS NOT NULL
      AND (${pagePermissionRankQuery(false, 'page.id', 'recipient.id')})>0
      AND ${canReadButtonDependencies('?', 'page.workspace_id', 'recipient.id')}
    ON CONFLICT (recipient_id, page_id, button_request_id) WHERE kind='buttonNotification' DO NOTHING
  `).bind(event.rowId, event.actorName, event.message, event.createdAt, dependencies, JSON.stringify(event.recipientIds),
    Number(event.includeActor), event.pageId, event.generation, event.requestId, dependencies);
}

const PERSON_DOCUMENT = "CASE WHEN json_valid(person_source.content) THEN person_source.content ELSE '{}' END";
const PERSON_ROW = "CASE WHEN person_row.type = 'object' THEN person_row.value ELSE '{}' END";
const PERSON_PROPERTY = "CASE WHEN person_prop.type = 'object' THEN person_prop.value ELSE '{}' END";
const PERSON_TARGET = `
  FROM page_content person_source
  JOIN pages_meta person_page ON person_page.id = person_source.page_id AND person_page.workspace_id = notice.workspace_id
  JOIN json_each(${PERSON_DOCUMENT}, '$.rows') person_row
    ON (${PERSON_ROW}) ->> 'id' = notice.assignment_row_id
  JOIN json_each(${PERSON_DOCUMENT}, '$.schema.properties') person_prop
    ON (${PERSON_PROPERTY}) ->> 'id' = notice.assignment_property_id
    AND (${PERSON_PROPERTY}) ->> 'type' = 'person'
  WHERE person_source.page_id = notice.page_id AND person_source.type = 'database' AND person_page.type = 'database'
`;
const PERSON_TARGET_LABELS = `
  CASE WHEN notice.kind = 'personAssigned' THEN (
    SELECT json_object('propertyName', (${PERSON_PROPERTY}) ->> 'name', 'rowTitle', (
      SELECT NULLIF(TRIM(cell.value), '')
      FROM json_each(${PERSON_DOCUMENT}, '$.schema.properties') title_prop
      JOIN json_each(${PERSON_ROW}, '$.cells') cell
        ON cell.key = (CASE WHEN title_prop.type = 'object' THEN title_prop.value ELSE '{}' END) ->> 'id'
      WHERE (CASE WHEN title_prop.type = 'object' THEN title_prop.value ELSE '{}' END) ->> 'type' = 'title'
        AND cell.type = 'text' LIMIT 1
    )) ${PERSON_TARGET} LIMIT 1
  ) END
`;

const VISIBLE_INBOX = `
  notice.recipient_id = ? AND notice.workspace_id = ?
  AND (${pagePermissionRankQuery(false, 'notice.page_id', 'notice.recipient_id')}) >=
    CASE notice.kind WHEN 'pageAccessRequest' THEN 4 WHEN 'pageEditAccessGranted' THEN 3 ELSE 1 END
  AND CASE WHEN notice.kind = 'personAssigned' THEN EXISTS (SELECT 1 ${PERSON_TARGET}) ELSE 1 END
  AND CASE WHEN notice.kind = 'buttonNotification' THEN EXISTS (
    SELECT 1 FROM page_content button_source
    JOIN json_each(CASE WHEN json_valid(button_source.content) THEN button_source.content ELSE '{}' END, '$.rows') row
    WHERE button_source.page_id = notice.page_id AND button_source.type = 'database'
      AND CASE WHEN row.type = 'object' THEN row.value ->> 'id' END = notice.button_row_id
  ) AND ${canReadButtonDependencies('notice.button_dependencies', 'notice.workspace_id', 'notice.recipient_id')} ELSE 1 END
`;
const CURRENT_INBOX_WORKSPACE = `EXISTS (
  SELECT 1 FROM pages_meta p WHERE p.id = notice.page_id AND p.workspace_id = notice.workspace_id
)`;

function kindFilter(kind: InboxKind): string {
  if (kind === 'discussion') return "AND notice.kind IN ('comment', 'reply', 'reaction')";
  if (kind === 'mention') return "AND notice.kind IN ('mention', 'personAssigned')";
  if (kind === 'access') return "AND notice.kind IN ('pageShare', 'pageAccessRequest', 'pageEditAccessGranted')";
  return '';
}

function statusFilter(status: InboxStatus): string {
  if (status === 'archived') return 'AND notice.archived_at IS NOT NULL';
  return `AND notice.archived_at IS NULL ${status === 'unread' ? 'AND notice.read_at IS NULL' : ''}`;
}

interface InboxRow {
  id: string;
  pageId: string;
  pageTitle: string;
  rootId: string | null;
  commentId: string | null;
  authorName: string;
  text: string | null;
  createdAt: number;
  read: number;
  archived: number;
  kind: 'mention' | 'reply' | 'comment' | 'reaction' | 'pageShare' | 'pageAccessRequest' | 'pageEditAccessGranted' | 'personAssigned' | 'buttonNotification';
  emoji: string | null;
  requestId: string | null;
  requestStatus: 'pending' | 'approved' | 'declined' | null;
  requestedPermission: 'edit' | null;
  rowId: string | null;
  propertyId: string | null;
  personLabels: string | null;
}

export async function listCommentInbox(
  db: D1Database,
  recipientId: string,
  workspaceId: string,
  { status, kind, cursor, summary }: InboxListOptions,
) {
  const countUnread = db.prepare(`
    SELECT COUNT(*) AS unreadCount
    FROM comment_inbox notice JOIN pages_meta p ON p.id = notice.page_id AND p.workspace_id = notice.workspace_id
    WHERE ${VISIBLE_INBOX} AND notice.archived_at IS NULL AND notice.read_at IS NULL
  `).bind(recipientId, workspaceId);
  if (summary) return { items: [], unreadCount: (await countUnread.first<number>('unreadCount')) ?? 0, nextCursor: null };
  const scope = `${statusFilter(status)} ${kindFilter(kind)}`;
  const [page, count, anchor] = await db.batch([
    db.prepare(`
      SELECT notice.id, notice.page_id AS pageId, p.title AS pageTitle, notice.root_id AS rootId,
        notice.comment_id AS commentId, CASE WHEN notice.kind = 'pageEditAccessGranted' THEN req.decided_by_name
          ELSE COALESCE(req.requester_name, notice.share_actor_name, r.user_name, c.author_name, notice.assignment_actor_name,
            notice.button_actor_name) END AS authorName,
        CASE WHEN notice.kind <> 'pageEditAccessGranted' THEN COALESCE(req.message, notice.share_message, c.text, notice.button_message) END AS text,
        notice.kind, notice.reaction_emoji AS emoji, notice.created_at AS createdAt,
        CASE WHEN notice.kind = 'pageAccessRequest' THEN req.id END AS requestId,
        CASE WHEN notice.kind = 'pageAccessRequest' THEN req.status END AS requestStatus,
        CASE WHEN notice.kind = 'pageAccessRequest' AND req.requested_permission = 'edit' THEN 'edit' END AS requestedPermission,
        COALESCE(notice.assignment_row_id, notice.button_row_id) AS rowId,
        notice.assignment_property_id AS propertyId, ${PERSON_TARGET_LABELS} AS personLabels,
        notice.read_at IS NOT NULL AS read, notice.archived_at IS NOT NULL AS archived
      FROM comment_inbox notice JOIN pages_meta p ON p.id = notice.page_id AND p.workspace_id = notice.workspace_id
      LEFT JOIN comments c ON c.page_id = notice.page_id AND c.comment_id = notice.comment_id
      LEFT JOIN comment_reactions r ON r.page_id = notice.page_id AND r.comment_id = notice.comment_id
        AND r.emoji = notice.reaction_emoji AND r.user_id = notice.reaction_user_id
      LEFT JOIN page_access_requests req ON req.id = notice.access_request_id
      WHERE ${VISIBLE_INBOX} ${scope}
        ${cursor ? 'AND (notice.created_at, notice.id) < (?, ?)' : ''}
      ORDER BY notice.created_at DESC, notice.id DESC LIMIT ?
    `).bind(recipientId, workspaceId, ...(cursor ? [cursor.createdAt, cursor.id] : []), PAGE_SIZE + 1),
    countUnread,
    ...(status === 'archived' ? [] : [db.prepare(`
      SELECT notice.id FROM comment_inbox notice
      WHERE ${VISIBLE_INBOX} AND ${CURRENT_INBOX_WORKSPACE} ${scope}
      ORDER BY notice.rowid DESC LIMIT 1
    `).bind(recipientId, workspaceId)]),
  ]);
  const rows = (page?.results ?? []) as InboxRow[];
  const hasMore = rows.length > PAGE_SIZE;
  const items = rows.slice(0, PAGE_SIZE).map(({
    emoji, requestId, requestStatus, requestedPermission, rowId, propertyId, personLabels, ...row
  }) => {
    const labels = personLabels ? JSON.parse(personLabels) as { rowTitle?: unknown; propertyName?: unknown } : undefined;
    return {
      ...row, ...(emoji !== null && { emoji }), ...(requestId !== null && { requestId, requestStatus }),
      ...(requestedPermission !== null && { requestedPermission }),
      ...(rowId !== null && { rowId }), ...(propertyId !== null && { propertyId }),
      ...(typeof labels?.rowTitle === 'string' && labels.rowTitle && { rowTitle: labels.rowTitle }),
      ...(typeof labels?.propertyName === 'string' && labels.propertyName && { propertyName: labels.propertyName }),
      read: row.read === 1, archived: row.archived === 1,
    };
  });
  const last = items.at(-1);
  return {
    items,
    unreadCount: (count?.results[0] as { unreadCount?: number } | undefined)?.unreadCount ?? 0,
    nextCursor: hasMore && last ? btoa(JSON.stringify([last.createdAt, last.id])) : null,
    asOf: (anchor?.results[0] as { id?: string } | undefined)?.id ?? null,
  };
}

export async function updateCommentInbox(
  db: D1Database,
  recipientId: string,
  workspaceId: string,
  id: string,
  patch: InboxPatch,
): Promise<boolean> {
  const flag = (value: boolean | undefined) => value === undefined ? null : Number(value);
  const now = Date.now();
  const archived = patch.archived ?? (patch.read === false ? false : undefined);
  const result = await db.prepare(`
    UPDATE comment_inbox AS notice SET
      read_at = CASE ? WHEN 1 THEN COALESCE(read_at, ?) WHEN 0 THEN NULL ELSE read_at END,
      archived_at = CASE ? WHEN 1 THEN COALESCE(archived_at, ?) WHEN 0 THEN NULL ELSE archived_at END
    WHERE id = ? AND ${VISIBLE_INBOX}
      AND ${CURRENT_INBOX_WORKSPACE}
  `).bind(flag(patch.read), now, flag(archived), now, id, recipientId, workspaceId).run();
  return Number(result.meta.changes) === 1;
}

export async function updateCommentInboxBulk(
  db: D1Database,
  recipientId: string,
  workspaceId: string,
  patch: InboxBulkPatch,
): Promise<number | null> {
  if (patch.asOf === null) return 0;

  // While the anchor exists, new inserts cannot reuse any rowid at or below its rowid.
  const cutoff = `
    SELECT notice.rowid AS row_limit FROM comment_inbox notice
    WHERE notice.id = ? AND ${VISIBLE_INBOX} AND ${CURRENT_INBOX_WORKSPACE}
  `;
  const cutoffArgs = [patch.asOf, recipientId, workspaceId];
  const field = patch.action === 'markAllRead' ? 'read_at' : 'archived_at';
  const actionScope = patch.action === 'archiveRead' ? 'AND notice.read_at IS NOT NULL'
    : patch.action === 'markAllRead' ? 'AND notice.read_at IS NULL' : '';
  const [anchor, update] = await db.batch([
    db.prepare(cutoff).bind(...cutoffArgs),
    db.prepare(`
      WITH cutoff AS MATERIALIZED (${cutoff})
      UPDATE comment_inbox AS notice SET ${field} = ?
      WHERE notice.rowid <= (SELECT row_limit FROM cutoff)
        AND ${VISIBLE_INBOX} AND ${CURRENT_INBOX_WORKSPACE}
        ${statusFilter(patch.status)} ${kindFilter(patch.kind)} ${actionScope}
    `).bind(...cutoffArgs, Date.now(), recipientId, workspaceId),
  ]);
  return anchor?.results.length ? Number(update?.meta.changes ?? 0) : null;
}
