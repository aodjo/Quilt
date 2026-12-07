/**
 * Trash accessors: the soft-delete side of pages.
 *
 * WHY THE SNAPSHOT EXISTS. pages_meta is the parent of page_content,
 * page_history, comments, comment_reactions and favorites, all ON DELETE
 * CASCADE. Deleting the pages_meta row therefore destroys every one of them,
 * and a trash entry that only remembers the page metadata restores an empty
 * page — that is the exact bug the Express version was fixed for
 * (server/lib/pages.js trashPageTree, and the regression test in
 * server/test/data-preservation.test.js). So trashPage reads all of it first,
 * writes it into trash_meta's *_json columns, and only then deletes the page —
 * all inside a single db.batch(), which is the only transaction D1 offers.
 *
 * Trashing a page trashes its whole subtree, each descendant getting its own
 * trash entry, exactly as the recursive Express version did.
 */
import { customAlphabet } from 'nanoid';
import type { Comment, Page, Reaction, TrashItem } from '../types';
import { chunk, parseJsonArray, parseJsonSafe, placeholders, toBool, toInt } from './util';
import { getPage, getPageContent, listPageTree, pageStatements } from './pages';
import { pagePermission, pagePermissionRankQuery, permissionRank } from './permissions';
import { normalizeDatabase } from '../lib/database';
import type { DbData } from '../lib/database-types';
import { isDocumentBlockId } from '../lib/document-blocks';
import { normalizeCommentTextAnchor, readCommentTextAnchor } from '../lib/comment-text-anchor';
import { isDatabasePropertyCommentId } from '../lib/database-property-comments';
import { recordPageEditor } from './page-editors';
import { trashWindowSql } from './trash-retention';
import type { WorkspaceRestoreDestination } from '../lib/workspace-content-types';
import { workspaceTrashOriginalSql, workspaceTrashOwnerSql, workspaceTrashPrivateSql, type WorkspaceTrashActor } from './workspace-trash-access';
import { ownedDatabaseSourceHost } from './database-owned-sources';
import { reconcileDatabaseRowTrashRelations, type DatabaseRowTrashRelationGuard } from './database-row-trash-relations';
import { reconcileDatabaseTreeTrashRelations, type TrashDatabaseSnapshot } from './database-tree-trash-relations';

export { canAccessTrashMeta } from './access';

/** Trash ids use the same alphabet and length as page ids in the Express app. */
const trashId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);

/** Raw trash_meta row without the snapshot columns. */
interface TrashMetaRow {
  trash_id: string;
  page_id: string;
  page_meta_json: string;
  deleted_at: number;
}

/** Raw trash_meta row including the snapshot columns. */
interface TrashMetaFullRow extends TrashMetaRow {
  comments_json: string;
  reactions_json: string;
  favorites_json: string;
  history_json: string;
}

/** trash_content columns the restore path reads. */
interface TrashContentRow {
  type: string;
  content: string;
}

/** Internal metadata for listing the trashed page and reconstructing its path. */
export interface TrashListEntry extends Omit<TrashItem, 'comments' | 'reactions' | 'favorites' | 'history'> {
  expiresAt: number;
  deletion?: { field: '_pageTreeDeletion' | '_databaseDeletion'; id: string };
  parentCreatedAt?: number;
  contentUpdatedAt: number;
  databaseRow: boolean;
  lastEditor?: ArchivedEditor;
}

interface ArchivedEditor { id: string; editedAt: number }
type DatabaseRowEditor = [rowId: string, userId: string, editedAt: number];
type TrashSnapshot = TrashItem & { lastEditor?: ArchivedEditor; databaseRowEditors?: DatabaseRowEditor[] };

interface TrashListRow extends TrashMetaRow {
  visible_until: number;
}

interface TrashPreviewRow extends TrashListRow {
  content_type: string | null;
  content: string | null;
}

const browseMetadataJson = "CASE WHEN json_valid(page_meta_json) THEN page_meta_json ELSE '{}' END";

function readArchivedEditor(id: unknown, editedAt: unknown): ArchivedEditor | undefined {
  if (typeof id === 'string' && id && typeof editedAt === 'number' && Number.isSafeInteger(editedAt) && editedAt > 0)
    return { id, editedAt };
}

function readArchivedRowEditors(value: unknown): DatabaseRowEditor[] {
  if (!Array.isArray(value)) return [];
  const editors = new Map<string, DatabaseRowEditor>();
  for (const candidate of value) {
    if (!Array.isArray(candidate)) continue;
    const [rowId, userId, editedAt] = candidate;
    const editor = readArchivedEditor(userId, editedAt);
    if (typeof rowId === 'string' && rowId && editor) editors.set(rowId, [rowId, editor.id, editor.editedAt]);
  }
  return [...editors.values()];
}

function lazyDatabaseRowIds(content: string): Set<string> {
  const rows = parseJsonSafe<{ rows?: unknown }>(content, {}).rows;
  if (!Array.isArray(rows)) return new Set();
  return new Set(rows.flatMap((row) => typeof row?.id === 'string' && !row.pageId ? [row.id] : []));
}

/** Reaction as stored in the flat snapshot array. */
type SnapshotReaction = Reaction & { pageId: string; commentId: string };

/** Favorite as stored in the snapshot. */
type SnapshotFavorite = { userId: string; pageId: string; position: number; createdAt: number };

/** History version as stored in the snapshot. */
type SnapshotHistory = { filename: string; content: string; createdAt: number };

/**
 * Rebuilds a Page from a trash snapshot, filling in anything a legacy row lacks.
 *
 * The snapshot is JSON written by an older version of this app, so it is
 * treated as untrusted input rather than as a Page.
 *
 * @param raw Parsed page_meta_json.
 * @param pageId Page id from the trash row, authoritative.
 * @return Page metadata.
 */
function normalizePageMeta(raw: unknown, pageId: string): Page {
  const meta = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  const scope = meta.scope === 'personal' || meta.scope === 'team' ? meta.scope : null;
  const createdAt = toInt(meta.createdAt, 0);
  return {
    id: pageId,
    title: typeof meta.title === 'string' ? meta.title : '',
    parentId: typeof meta.parentId === 'string' && meta.parentId ? meta.parentId : null,
    type: meta.type === 'database' ? 'database' : 'doc',
    icon: typeof meta.icon === 'string' ? meta.icon : '',
    cover: typeof meta.cover === 'string' ? meta.cover : '',
    scope,
    ownerId: typeof meta.ownerId === 'string' && meta.ownerId ? meta.ownerId : null,
    teamId: typeof meta.teamId === 'string' && meta.teamId ? meta.teamId : null,
    workspaceId: typeof meta.workspaceId === 'string' ? meta.workspaceId : null,
    wrappedKey: typeof meta.wrappedKey === 'string' ? meta.wrappedKey : null,
    order: toInt(meta.order, createdAt),
    createdAt,
    updatedAt: toInt(meta.updatedAt, createdAt),
  };
}

/**
 * Lists the trashed pages one user may see.
 *
 * The access rule from canAccessTrashMeta is pushed into SQL — including the
 * "the team was deleted, hand it back to the owner" fallback — so the Worker
 * never reads trash rows belonging to other people. Page metadata lives in a
 * JSON column, hence json_extract; the snapshot columns are deliberately not
 * selected because a list view has no use for every comment of every deleted
 * page.
 *
 * @param db D1 binding.
 * @param userId Caller's user id.
 * @param teamIds Teams the caller belongs to.
 * @return Visible trash entries, oldest deletion first.
 */
export async function listTrashForUser(
  db: D1Database,
  userId: string,
  teamIds: readonly string[] = [],
  workspaceId?: string,
): Promise<TrashListEntry[]> {
  return readTrashList(db, userId, teamIds, workspaceId);
}

async function readTrashList(db: D1Database, userId: string, teamIds: readonly string[], workspaceId?: string,
  extra = '', values: unknown[] = []): Promise<TrashListEntry[]> {
  if (!userId) return [];
  const statements = accessPredicates(userId, teamIds, workspaceId).map((predicate) =>
    db
      .prepare(
        `
        SELECT trash_id, page_id, page_meta_json, deleted_at, visible_until
        FROM trash_meta
        WHERE ${predicate.sql} ${extra}
        ORDER BY deleted_at ASC, trash_id ASC
      `,
      )
      .bind(...predicate.values, ...values),
  );

  const batches = await db.batch<TrashListRow>(statements);
  const seen = new Set<string>();
  const items: TrashListEntry[] = [];
  for (const result of batches) {
    for (const row of result.results ?? []) {
      if (seen.has(row.trash_id)) continue;
      seen.add(row.trash_id);
      items.push(trashListEntry(row));
    }
  }
  return items;
}

function trashListEntry(row: TrashListRow): TrashListEntry {
  const meta = parseJsonSafe<Record<string, unknown>>(row.page_meta_json, {});
  const pageMeta = normalizePageMeta(meta, row.page_id);
  const lastEditor = readArchivedEditor(meta._lastEditorId, meta._lastEditorAt);
  const field = typeof meta._pageTreeDeletion === 'string' ? '_pageTreeDeletion' : '_databaseDeletion';
  const deletionId = meta[field];
  const parentCreatedAt = meta._pageTreeParentCreatedAt ?? (meta._databaseId === pageMeta.parentId ? meta._databaseCreatedAt : undefined);
  return {
    trashId: row.trash_id,
    pageId: row.page_id,
    pageMeta,
    deletedAt: toInt(row.deleted_at, 0),
    expiresAt: row.visible_until,
    contentUpdatedAt: toInt(meta._trashContentUpdatedAt, 0),
    databaseRow: meta._databaseRow != null,
    ...(lastEditor && { lastEditor }),
    ...(typeof deletionId === 'string' && deletionId && { deletion: { field, id: deletionId } }),
    ...(typeof parentCreatedAt === 'number' && Number.isSafeInteger(parentCreatedAt) && { parentCreatedAt }),
  };
}

export function listTrashDeletion(db: D1Database, userId: string, teamIds: readonly string[], workspaceId: string | undefined,
  entry: TrashListEntry): Promise<TrashListEntry[]> {
  if (!entry.deletion) return Promise.resolve([]);
  return readTrashList(db, userId, teamIds, workspaceId,
    `AND deleted_at=? AND json_extract(${browseMetadataJson},'$.${entry.deletion.field}')=?
      AND json_extract(${browseMetadataJson},'$.workspaceId') IS ?`,
    [entry.deletedAt, entry.deletion.id, entry.pageMeta.workspaceId ?? null]);
}

/** Read one permitted snapshot without touching comments/history or loading protected content. */
export async function readTrashPreviewSnapshot(db: D1Database, userId: string, teamIds: readonly string[],
  workspaceId: string | undefined, id: string) {
  if (!userId || !id) return null;
  const rows = await db.batch<TrashPreviewRow>(accessPredicates(userId, teamIds, workspaceId).map((predicate) =>
    db.prepare(`SELECT trash_meta.trash_id,page_id,page_meta_json,trash_meta.deleted_at,visible_until,c.type AS content_type,
        CASE WHEN NULLIF(json_extract(${browseMetadataJson},'$.wrappedKey'),'') IS NULL THEN c.content END AS content
      FROM trash_meta LEFT JOIN trash_content c ON c.trash_id=trash_meta.trash_id
      WHERE ${predicate.sql} AND trash_meta.trash_id=?`).bind(...predicate.values, id),
  ));
  const row = rows.flatMap((batch) => batch.results)[0];
  if (!row) return null;
  return { entry: trashListEntry(row), contentType: row.content_type, content: row.content };
}

/**
 * Builds the SQL form of canAccessTrashMeta, chunked to fit D1's parameter cap.
 *
 * One predicate is the normal case; a user in more than 50 teams gets one
 * predicate per chunk and the caller de-duplicates (or, for a DELETE, simply
 * runs each — deleting the same row twice is harmless).
 *
 * @param userId Caller's user id.
 * @param teamIds Teams the caller belongs to.
 * @return Predicate fragments with their bind values.
 */
function accessPredicates(
  userId: string,
  teamIds: readonly string[],
  workspaceId?: string,
): Array<{ sql: string; values: unknown[] }> {
  const ownerFallback = `(
    NOT EXISTS (SELECT 1 FROM teams WHERE id = json_extract(${browseMetadataJson}, '$.teamId'))
    AND json_extract(${browseMetadataJson}, '$.ownerId') = ?
  )`;

  const build = (ids: readonly string[]): { sql: string; values: unknown[] } => {
    const teamMatch = ids.length
      ? `json_extract(${browseMetadataJson}, '$.teamId') IN (${placeholders(ids.length)}) OR `
      : '';
    return {
      sql: `
        (CASE json_extract(${browseMetadataJson}, '$.scope')
          WHEN 'team' THEN (${teamMatch}${ownerFallback})
          ELSE json_extract(${browseMetadataJson}, '$.ownerId') = ?
        END)
        AND (json_extract(${browseMetadataJson},'$.workspaceId') IS NULL OR EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=json_extract(${browseMetadataJson},'$.workspaceId') AND wm.user_id=?))
        AND (? IS NULL OR json_extract(${browseMetadataJson},'$.workspaceId')=?)
        AND ${trashWindowSql('trash_meta.visible_until', 'visible')}
        AND (json_extract(${browseMetadataJson},'$.ownerId')=? OR
          (NOT EXISTS(SELECT 1 FROM page_access_settings s WHERE s.page_id=trash_meta.page_id)
           AND NOT EXISTS(SELECT 1 FROM page_permissions g WHERE g.page_id=trash_meta.page_id)))
      `,
      values: [...ids, userId, userId, userId, workspaceId ?? null, workspaceId ?? null, userId],
    };
  };

  const chunks = chunk(teamIds);
  return chunks.length === 0 ? [build([])] : chunks.map(build);
}

/**
 * Reads one trash entry with its full snapshot.
 *
 * @param db D1 binding.
 * @param id Trash id.
 * @return The trash item, or null.
 */
export function getTrashItem(db: D1Database, id: string): Promise<TrashSnapshot | null> {
  return readTrashItem(db, id, 'visible');
}

type RestoreWindow = 'visible' | 'expired' | 'retained';

async function readTrashItem(db: D1Database, id: string, window: RestoreWindow, workspace?: WorkspaceTrashActor): Promise<TrashSnapshot | null> {
  if (!id) return null;
  const row = await db
    .prepare(
      `
      SELECT trash_id, page_id, page_meta_json, comments_json, reactions_json,
             favorites_json, history_json, deleted_at
      FROM trash_meta
      WHERE trash_id = ? AND ${trashWindowSql('visible_until', window)}
      ${workspace ? `AND ${workspaceTrashOwnerSql('trash_meta')}` : ''}
    `,
    )
    .bind(id, ...(workspace ? [workspace.workspaceId, workspace.actorId] : []))
    .first<TrashMetaFullRow>();
  if (!row) return null;
  return snapshotFromTrashRow(row);
}

function snapshotFromTrashRow(row: TrashMetaFullRow): TrashSnapshot {
  const meta = parseJsonSafe<Record<string, unknown>>(row.page_meta_json, {});
  const lastEditor = readArchivedEditor(meta._lastEditorId, meta._lastEditorAt);
  const databaseRowEditors = readArchivedRowEditors(meta._databaseRowEditors);
  return {
    trashId: row.trash_id,
    pageId: row.page_id,
    pageMeta: normalizePageMeta(meta, row.page_id),
    deletedAt: toInt(row.deleted_at, 0),
    comments: parseJsonArray<Comment>(row.comments_json),
    reactions: parseJsonArray<SnapshotReaction>(row.reactions_json),
    favorites: parseJsonArray<SnapshotFavorite>(row.favorites_json),
    history: parseJsonArray<SnapshotHistory>(row.history_json),
    ...(lastEditor && { lastEditor }),
    ...(databaseRowEditors.length && { databaseRowEditors }),
  };
}

// ── Trashing ──

/** Everything hanging off one page, read before the page row is deleted. */
interface PageSnapshot {
  comments: Comment[];
  reactions: SnapshotReaction[];
  favorites: SnapshotFavorite[];
  history: SnapshotHistory[];
  content: { type: string; content: string; updatedAt: number } | null;
  lastEditor?: ArchivedEditor;
  databaseRowEditors?: DatabaseRowEditor[];
}

/**
 * Moves a page and its whole subtree to the trash.
 *
 * Everything is read first, the complete statement list is computed, and the
 * whole thing is submitted as ONE db.batch — D1's only transaction. Either the
 * snapshots land and the pages disappear, or nothing happens; there is no
 * window in which a page is deleted but its comments were not saved.
 *
 * Cost is one read batch plus two or three write statements per page in the
 * subtree, so a subtree of a few hundred pages fits inside D1's 1,000-query
 * budget. A pathologically deep tree beyond that fails atomically rather than
 * half-deleting.
 *
 * @param db D1 binding.
 * @param pageId Page at the top of the subtree.
 * @return The trash id of the requested page, or null when it does not exist.
 */
export async function trashPage(db: D1Database, pageId: string): Promise<string | null> {
  const tree = await listPageTree(db, pageId);
  const root = tree.find((page) => page.id === pageId);
  if (!root) return null;
  const managedRows = await db
    .prepare(
      `WITH RECURSIVE managed(id,workspace_id) AS (
    SELECT p.id,p.workspace_id FROM page_access_settings s JOIN pages_meta p ON p.id=s.page_id WHERE p.workspace_id IS ?
    UNION SELECT p.id,p.workspace_id FROM page_permissions g JOIN pages_meta p ON p.id=g.page_id WHERE p.workspace_id IS ?
    UNION SELECT p.id,p.workspace_id FROM pages_meta p JOIN managed m ON p.parent_id=m.id AND p.workspace_id IS m.workspace_id
  ) SELECT id FROM managed`,
    )
    .bind(root.workspaceId ?? null, root.workspaceId ?? null)
    .all<{ id: string }>();
  const managed = new Set(managedRows.results.map((row) => row.id));

  const snapshots = await readPageSnapshots(db, tree);
  const now = Date.now();
  const deletion = crypto.randomUUID();
  const parentGeneration = root.parentId ? (await getPage(db, root.parentId))?.createdAt : undefined;

  // Deepest pages first. The snapshots are already taken, so this only keeps
  // the parent_id ON DELETE SET NULL side effect from touching rows that are
  // about to be deleted anyway.
  const depths = depthsWithin(tree);
  const ordered = [...tree].sort((a, b) => (depths.get(b.id) ?? 0) - (depths.get(a.id) ?? 0));

  const statements: D1PreparedStatement[] = [];
  const trashIds = new Map<string, string>();

  for (const page of ordered) {
    const id = trashId();
    trashIds.set(page.id, id);
    const snapshot = snapshots.get(page.id) ?? emptySnapshot();
    // Retain a restricted marker on inherited descendants too: a missing
    // parent in the trash must never reactivate a legacy team-wide default.
    if (managed.has(page.id))
      statements.push(
        db
          .prepare("INSERT OR IGNORE INTO page_access_settings VALUES (?,'restricted','view')")
          .bind(page.id),
      );

    statements.push(
      db
        .prepare(
          `
          INSERT INTO trash_meta(
            trash_id, page_id, page_meta_json, comments_json, reactions_json,
            favorites_json, history_json, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .bind(
          id,
          page.id,
          JSON.stringify({ ...page, _pageTreeDeletion: deletion,
            ...(snapshot.content && { _trashContentUpdatedAt: snapshot.content.updatedAt }),
            ...(snapshot.lastEditor && { _lastEditorId: snapshot.lastEditor.id, _lastEditorAt: snapshot.lastEditor.editedAt }),
            ...(snapshot.databaseRowEditors?.length && { _databaseRowEditors: snapshot.databaseRowEditors }),
            ...(page.id === root.id && parentGeneration !== undefined && { _pageTreeParentCreatedAt: parentGeneration }),
          }),
          JSON.stringify(snapshot.comments),
          JSON.stringify(snapshot.reactions),
          JSON.stringify(snapshot.favorites),
          JSON.stringify(snapshot.history),
          now,
        ),
    );

    if (snapshot.content) {
      // Must follow the trash_meta insert: trash_content has a foreign key to
      // it, and statements inside a batch run in order.
      statements.push(
        db
          .prepare(
            'INSERT INTO trash_content(trash_id, type, content, deleted_at) VALUES (?, ?, ?, ?)',
          )
          .bind(id, snapshot.content.type, snapshot.content.content, now),
      );
    }

    statements.push(db.prepare('DELETE FROM pages_meta WHERE id = ?').bind(page.id));
  }

  await db.batch(statements);
  return trashIds.get(pageId) ?? null;
}

/**
 * Measures how deep each page sits inside the subtree being trashed.
 *
 * Walks each page's parent chain once, stopping at a page outside the subtree
 * and guarding against a cycle in corrupted data.
 *
 * @param tree Every page in the subtree.
 * @return Depth per page id, counting from 0 at the root.
 */
function depthsWithin(tree: readonly Page[]): Map<string, number> {
  const byId = new Map(tree.map((entry) => [entry.id, entry]));
  const depths = new Map<string, number>();

  for (const page of tree) {
    const seen = new Set<string>([page.id]);
    let depth = 0;
    let cursor: Page | undefined = page;
    while (cursor?.parentId) {
      const parent: Page | undefined = byId.get(cursor.parentId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cursor = parent;
      depth += 1;
    }
    depths.set(page.id, depth);
  }

  return depths;
}

/**
 * An empty snapshot, for a page with nothing hanging off it.
 *
 * @return Empty snapshot.
 */
function emptySnapshot(): PageSnapshot {
  return { comments: [], reactions: [], favorites: [], history: [], content: null };
}

/**
 * Reads everything a pages_meta delete would cascade away, for several pages.
 *
 * Five statements per chunk of 50 page ids, all in one batch, instead of five
 * per page.
 *
 * @param db D1 binding.
 * @param pages Pages to snapshot.
 * @return Snapshot per page id.
 */
async function readPageSnapshots(
  db: D1Database,
  pages: readonly Page[],
): Promise<Map<string, PageSnapshot>> {
  const snapshots = new Map<string, PageSnapshot>();
  const pageById = new Map(pages.map((page) => [page.id, page]));
  const pageIds = [...pageById.keys()];
  for (const id of pageIds) snapshots.set(id, emptySnapshot());
  if (pageIds.length === 0) return snapshots;

  const groups = chunk(pageIds);
  const statements: D1PreparedStatement[] = [];
  for (const ids of groups) {
    const list = placeholders(ids.length);
    statements.push(
      db
        .prepare(
          `
          SELECT page_id, comment_id, text, author_id, author_name, created_at, edited_at, parent_id, block_id, text_anchor_json, property_id, resolved
          FROM comments
          WHERE page_id IN (${list})
          ORDER BY page_id ASC, position ASC, created_at ASC, comment_id ASC
        `,
        )
        .bind(...ids),
      db
        .prepare(
          `
          SELECT page_id, comment_id, emoji, user_id, user_name
          FROM comment_reactions
          WHERE page_id IN (${list})
          ORDER BY page_id ASC, comment_id ASC, position ASC
        `,
        )
        .bind(...ids),
      db
        .prepare(
          `
          SELECT user_id, page_id, position, created_at
          FROM favorites
          WHERE page_id IN (${list})
          ORDER BY page_id ASC, position ASC, created_at ASC
        `,
        )
        .bind(...ids),
      db
        .prepare(
          `
          SELECT page_id, filename, content, created_at
          FROM page_history
          WHERE page_id IN (${list})
          ORDER BY page_id ASC, filename ASC
        `,
        )
        .bind(...ids),
      db
        .prepare(
          `
          SELECT p.id AS page_id, p.created_at, p.title, p.icon, p.cover,
                 content.type, content.content, content.updated_at, editor.user_id AS editor_id, editor.edited_at,
                 CASE WHEN content.type='database' THEN (
                   SELECT json_group_array(json_array(e.row_id,e.user_id,e.edited_at))
                   FROM database_row_last_editors e WHERE e.database_id=p.id
                 ) END AS row_editors
          FROM pages_meta p LEFT JOIN page_content content ON content.page_id=p.id
          LEFT JOIN page_last_editors editor ON editor.page_id=p.id
          WHERE p.id IN (${list})
        `,
        )
        .bind(...ids),
    );
  }

  const results = await db.batch(statements);
  const commentsByKey = new Map<string, Comment>();

  for (let i = 0; i < results.length; i += 5) {
    const rows = (index: number): Record<string, unknown>[] =>
      (results[i + index]?.results ?? []) as Record<string, unknown>[];

    for (const row of rows(0)) {
      const pageIdValue = String(row.page_id);
      const textAnchor = row.parent_id == null && readCommentTextAnchor(row.text_anchor_json, row.block_id);
      const comment: Comment = {
        pageId: pageIdValue,
        id: String(row.comment_id),
        text: String(row.text ?? ''),
        authorId: String(row.author_id ?? ''),
        authorName: String(row.author_name ?? ''),
        parentId: row.parent_id == null ? null : String(row.parent_id),
        ...(row.parent_id == null && isDocumentBlockId(row.block_id) && { blockId: row.block_id }),
        ...(textAnchor && { textAnchor }),
        ...(row.parent_id == null && isDatabasePropertyCommentId(row.property_id) && { propertyId: row.property_id }),
        resolved: toBool(row.resolved),
        createdAt: toInt(row.created_at, 0),
        ...(typeof row.edited_at === 'number' && { editedAt: row.edited_at }),
        reactions: [],
      };
      snapshots.get(pageIdValue)?.comments.push(comment);
      commentsByKey.set(`${pageIdValue}:${comment.id}`, comment);
    }

    for (const row of rows(1)) {
      const pageIdValue = String(row.page_id);
      const reaction: SnapshotReaction = {
        pageId: pageIdValue,
        commentId: String(row.comment_id),
        emoji: String(row.emoji ?? ''),
        userId: String(row.user_id ?? ''),
        userName: String(row.user_name ?? ''),
      };
      snapshots.get(pageIdValue)?.reactions.push(reaction);
      // Kept on the comment too so a snapshot is self-describing; the flat
      // array above stays the one the restore replays.
      commentsByKey.get(`${pageIdValue}:${reaction.commentId}`)?.reactions.push({
        emoji: reaction.emoji,
        userId: reaction.userId,
        userName: reaction.userName,
      });
    }

    for (const row of rows(2)) {
      const pageIdValue = String(row.page_id);
      snapshots.get(pageIdValue)?.favorites.push({
        userId: String(row.user_id),
        pageId: pageIdValue,
        position: toInt(row.position, 0),
        createdAt: toInt(row.created_at, 0),
      });
    }

    for (const row of rows(3)) {
      const pageIdValue = String(row.page_id);
      snapshots.get(pageIdValue)?.history.push({
        filename: String(row.filename),
        content: String(row.content ?? ''),
        createdAt: toInt(row.created_at, 0),
      });
    }

    for (const row of rows(4)) {
      const pageIdValue = String(row.page_id);
      const snapshot = snapshots.get(pageIdValue);
      if (!snapshot) continue;
      if (typeof row.content === 'string') snapshot.content = {
        type: row.type === 'database' ? 'database' : 'doc',
        content: row.content,
        updatedAt: toInt(row.updated_at, 0),
      };
      if (snapshot.content?.type === 'database' && typeof row.row_editors === 'string' && row.row_editors !== '[]') {
        const rowIds = lazyDatabaseRowIds(snapshot.content.content);
        snapshot.databaseRowEditors = readArchivedRowEditors(parseJsonSafe<unknown>(row.row_editors, []))
          .filter(([id]) => rowIds.has(id));
      }
      const page = pageById.get(pageIdValue);
      // Match the metadata from the earlier tree read. A concurrent title/icon/cover
      // change would otherwise attach its editor to the older archived metadata.
      if (page && row.created_at === page.createdAt && row.title === page.title &&
          (row.icon ?? '') === page.icon && (row.cover ?? '') === page.cover) {
        const lastEditor = readArchivedEditor(row.editor_id, row.edited_at);
        if (lastEditor) snapshot.lastEditor = lastEditor;
      }
    }
  }

  return snapshots;
}

// ── Restoring ──

/**
 * Restores one trashed page together with everything that was snapshotted.
 *
 * Reads first (does the old parent still exist? does the team still exist?
 * which favouriting users still exist?), then writes the page, its content, its
 * comments, reactions, favorites and history and drops the trash entry — all in
 * one batch, so a half-restored page is not a state this can produce.
 *
 * Rows whose foreign key no longer resolves are skipped rather than restored,
 * because a rejected batch would restore nothing at all.
 *
 * @param db D1 binding.
 * @param id Trash id.
 * @return The restored page, or null when the trash entry is gone.
 */
export class DatabaseRowRestoreConflict extends Error {}
export class WorkspaceTrashRestoreConflict extends Error {
  constructor(readonly reason: 'originalUnavailable' | 'privateUnavailable' | 'restoreChanged') {
    super(reason);
  }
}

interface DatabaseTreeTrashRow extends TrashMetaFullRow {
  body_type: string | null;
  body_content: string | null;
}

async function databaseTreeSnapshots(
  db: D1Database, item: TrashItem, metadata: Record<string, unknown>, content: TrashContentRow | undefined,
  window: 'visible' | 'retained',
) {
  const root = item.pageMeta;
  const raw = content?.type === 'database'
    ? parseJsonSafe<{ rows?: Array<{ pageId?: string }> } | null>(content.content, null) : null;
  const savedRows = Array.isArray(raw?.rows) ? raw.rows : undefined;
  const rowPageIds = savedRows?.flatMap((row) => typeof row?.pageId === 'string' ? [row.pageId] : []) ?? [];
  const token = typeof metadata._pageTreeDeletion === 'string' ? metadata._pageTreeDeletion : undefined;
  const eligible = token ? `t.page_meta_json ->> '$._pageTreeDeletion'=?` : `
    t.page_id IN (SELECT value FROM json_each(?)) AND t.page_meta_json ->> '$.parentId'=?
    AND t.page_meta_json ->> '$._pageTreeDeletion' IS NULL`;
  const rows = token || rowPageIds.length ? (await db.prepare(`
    SELECT t.trash_id,t.page_id,t.page_meta_json,t.comments_json,t.reactions_json,t.favorites_json,t.history_json,t.deleted_at,
      c.type AS body_type,c.content AS body_content
    FROM trash_meta t LEFT JOIN trash_content c ON c.trash_id=t.trash_id
    WHERE t.trash_id<>? AND t.deleted_at=? AND t.page_meta_json ->> '$.workspaceId' IS ?
      AND ${trashWindowSql('t.visible_until', window, 't.recover_until')}
      AND t.page_meta_json ->> '$._databaseRow' IS NULL AND ${eligible}`)
    .bind(item.trashId, item.deletedAt, root.workspaceId ?? null, ...(token ? [token] : [JSON.stringify(rowPageIds), root.id]))
    .all<DatabaseTreeTrashRow>()).results : [];
  const children = new Map<string, DatabaseTreeTrashRow[]>();
  for (const row of rows) {
    const page = normalizePageMeta(parseJsonSafe<unknown>(row.page_meta_json, {}), row.page_id);
    if (!page.parentId || page.scope !== root.scope || page.teamId !== root.teamId ||
        (root.scope === 'personal' && page.ownerId !== root.ownerId)) continue;
    const siblings = children.get(page.parentId);
    if (siblings) siblings.push(row);
    else children.set(page.parentId, [row]);
  }
  const ordered = [...(children.get(root.id) ?? [])];
  const visited = new Set([item.pageId]);
  for (let index = 0; index < ordered.length; index++) {
    const row = ordered[index]!;
    if (visited.has(row.page_id)) throw new DatabaseRowRestoreConflict('A trashed page identity is ambiguous');
    visited.add(row.page_id);
    for (const child of children.get(row.page_id) ?? []) ordered.push(child);
  }
  const tree = ordered.map((row) => ({
    item: snapshotFromTrashRow(row),
    content: row.body_type ? { type: row.body_type, content: row.body_content ?? '' } : undefined,
  }));
  if (raw && savedRows && rowPageIds.some((id) => !visited.has(id))) {
    // An individually purged or moved row body is unavailable. Keep its cell
    // data and let the database materialize a fresh page when opened later.
    raw.rows = savedRows.map((row) => {
      if (typeof row?.pageId !== 'string' || visited.has(row.pageId)) return row;
      const { pageId: _missingPage, ...rest } = row;
      return rest;
    });
    content = { type: 'database', content: JSON.stringify(raw) };
  }
  return { tree, content, token };
}

export function restoreFromTrash(db: D1Database, id: string, actorId?: string, additionalGuard?: D1PreparedStatement): Promise<Page | null> {
  return restoreTrashSnapshot(db, id, 'visible', undefined, 0, actorId, additionalGuard);
}

/** Available to the local instance operator, never to the ordinary Trash API. */
export function restoreExpiredTrash(db: D1Database, id: string): Promise<Page | null> {
  return restoreTrashSnapshot(db, id, 'expired');
}

type WorkspaceRestore = WorkspaceTrashActor & { destination: WorkspaceRestoreDestination };

export function restoreWorkspaceTrash(db: D1Database, id: string, workspace: WorkspaceRestore): Promise<Page | null> {
  return restoreTrashSnapshot(db, id, 'retained', workspace);
}

async function canRestoreWorkspacePlacement(db: D1Database, id: string, workspace: WorkspaceRestore) {
  const placement = workspace.destination === 'private' ? workspaceTrashPrivateSql('t') : workspaceTrashOriginalSql('t');
  return !!await db.prepare(`SELECT 1 FROM trash_meta t WHERE t.trash_id=? AND ${workspaceTrashOwnerSql('t')}
    AND (${placement})`).bind(id, workspace.workspaceId, workspace.actorId,
    ...(workspace.destination === 'private' ? [workspace.actorId, workspace.actorId] : [])).first();
}

async function restoreTrashSnapshot(
  db: D1Database,
  id: string,
  window: RestoreWindow,
  workspace?: WorkspaceRestore,
  databaseAttempt = 0,
  restoringActorId?: string,
  additionalGuard?: D1PreparedStatement,
): Promise<Page | null> {
  const item = await readTrashItem(db, id, window, workspace);
  if (!item) return null;
  const toPrivate = workspace?.destination === 'private';
  if (workspace && !await canRestoreWorkspacePlacement(db, id, workspace))
    throw new WorkspaceTrashRestoreConflict(toPrivate ? 'privateUnavailable' : 'originalUnavailable');

  const pageId = item.pageId;
  const meta = item.pageMeta;
  const sourceHost = meta.type === 'database' ? await ownedDatabaseSourceHost(db, pageId) : null;
  if (sourceHost && (sourceHost !== meta.parentId || toPrivate))
    throw new WorkspaceTrashRestoreConflict(toPrivate ? 'privateUnavailable' : 'originalUnavailable');
  const metadataRow = await db
    .prepare('SELECT page_meta_json FROM trash_meta WHERE trash_id=?')
    .bind(id)
    .first<{ page_meta_json: string }>();
  if (!metadataRow) return null;
  const metadata = parseJsonSafe<Record<string, unknown>>(metadataRow.page_meta_json, {});
  if (metadata._databasePrimarySourceChild === 1)
    throw new DatabaseRowRestoreConflict('Restore the data source to restore its rows.');
  const primary = metadata._databasePrimarySource === 1;
  const activeHost = primary ? await getPage(db, pageId) : null;
  const activeHostContent = activeHost ? await getPageContent(db, activeHost.id) : null;
  if (primary && (toPrivate || !activeHost || activeHost.type !== 'database' || activeHost.wrappedKey ||
      activeHost.createdAt !== meta.createdAt || activeHost.workspaceId !== meta.workspaceId || activeHostContent?.type !== 'database'))
    throw new DatabaseRowRestoreConflict('Restore the containing database before restoring this data source.');
  let databaseRestore: {
    id: string; createdAt: number; before: string; after: string; guards: DatabaseRowTrashRelationGuard[]; reciprocalWrites: D1PreparedStatement[];
  } | undefined;
  if (metadata._databaseRow != null) {
    try {
      if (typeof metadata._databaseId !== 'string' || metadata._databaseId !== meta.parentId)
        throw new Error('The original database is not available');
      const parent = await getPage(db, metadata._databaseId),
        content = await getPageContent(db, metadata._databaseId);
      if (
        !parent ||
        parent.type !== 'database' ||
        parent.wrappedKey ||
        parent.workspaceId !== meta.workspaceId ||
        (metadata._databaseCreatedAt !== undefined && metadata._databaseCreatedAt !== parent.createdAt) ||
        !content ||
        content.type !== 'database'
      )
        throw new Error('Restore the original database before restoring its row');
      if (parent.scope !== meta.scope || parent.teamId !== meta.teamId ||
          (parent.scope === 'personal' && parent.ownerId !== meta.ownerId))
        throw new Error('The original database moved. Restore this row from the database’s original location.');
      if (restoringActorId && permissionRank(await pagePermission(db, restoringActorId, parent, false)) < permissionRank('edit'))
        throw new Error('You no longer have permission to restore rows in the original database');
      const data = normalizeDatabase(JSON.parse(content.content));
      const saved = metadata._databaseRow as Record<string, unknown>;
      if (
        !saved ||
        typeof saved !== 'object' ||
        Array.isArray(saved) ||
        typeof saved.id !== 'string' ||
        saved.pageId !== pageId ||
        !saved.cells ||
        typeof saved.cells !== 'object' ||
        Array.isArray(saved.cells)
      )
        throw new Error('Invalid row snapshot');
      const dormantAtDeletion = new Set<string>();
      if (Array.isArray(metadata._databaseProperties)) {
        const oldSchema = normalizeDatabase({
          title: '',
          schema: { properties: metadata._databaseProperties },
          rows: [],
        }).schema;
        for (const propertyId of Object.keys(saved.cells)) {
          const oldProperty = oldSchema.properties.find((property) => property.id === propertyId),
            currentProperty = data.schema.properties.find((property) => property.id === propertyId);
          const { inverseArchiveId: oldArchiveId, ...oldRelation } = oldProperty?.relation ?? {};
          const { inverseArchiveId: _currentArchiveId, ...currentRelation } = currentProperty?.relation ?? {};
          if (oldArchiveId) dormantAtDeletion.add(propertyId);
          if (
            !oldProperty ||
            !currentProperty ||
            oldProperty.type !== currentProperty.type ||
            JSON.stringify(oldRelation) !== JSON.stringify(currentRelation)
          )
            throw new Error(
              'The database schema changed. Restore the property before restoring this row.',
            );
        }
      }
      if (data.rows.some((row) => row.id === saved.id || row.pageId === pageId))
        throw new Error('A row with this identifier already exists');
      const title = data.schema.properties.find((property) => property.type === 'title')!;
      const relations = await reconcileDatabaseRowTrashRelations(db, parent, data, saved.id,
        saved.cells as Record<string, unknown>, dormantAtDeletion, restoringActorId ?? workspace?.actorId);
      const row: Record<string, unknown> = {
        ...saved,
        cells: { ...relations.cells, [title.id]: meta.title },
        pageId,
      };
      // Database row pages can be restored separately and in any order.
      const rowIds = new Set(data.rows.map(({ id }) => id));
      if (typeof row.parentRowId === 'string' && !rowIds.has(row.parentRowId))
        delete row.parentRowId;
      if (Array.isArray(row.dependsOn))
        row.dependsOn = row.dependsOn.filter((id) => typeof id === 'string' && rowIds.has(id));
      const next: DbData = normalizeDatabase({
        ...data,
        title: parent.title,
        revision: data.revision + 1,
        rows: [...relations.rows, row],
      });
      databaseRestore = {
        id: parent.id,
        createdAt: parent.createdAt,
        before: content.content,
        after: JSON.stringify({ ...next, _commit: crypto.randomUUID() }),
        guards: relations.guards,
        reciprocalWrites: relations.writes,
      };
    } catch (error) {
      throw new DatabaseRowRestoreConflict(
        error instanceof Error
          ? error.message
          : 'The row no longer matches the current database schema',
      );
    }
  }
  const rawContent = await db.prepare('SELECT type, content FROM trash_content WHERE trash_id=?')
    .bind(id).first<TrashContentRow>();
  const descendantWindow = window === 'visible' ? 'visible' : 'retained';
  const includeTree = meta.type === 'database' || typeof metadata._libraryBulkTrash === 'string' ||
    (workspace && typeof metadata._pageTreeDeletion === 'string');
  const subtree = includeTree && !databaseRestore
    ? await databaseTreeSnapshots(db, item, metadata, rawContent ?? undefined, descendantWindow) : undefined;
  if (toPrivate && subtree?.tree.some(({ item: child }) => child.pageMeta.wrappedKey && child.pageMeta.ownerId !== workspace.actorId))
    throw new WorkspaceTrashRestoreConflict('privateUnavailable');
  const favoriteUserIds = [...new Set([item, ...(subtree?.tree.map(({ item }) => item) ?? [])]
    .flatMap(({ favorites }) => favorites.map(({ userId }) => userId).filter(Boolean)))];

  const parentCreatedAt = databaseRestore?.createdAt ?? metadata._pageTreeParentCreatedAt ?? null;
  const rowRestoreActor = databaseRestore || sourceHost ? restoringActorId : undefined;
  const parentPlacement = `FROM pages_meta parent WHERE parent.id=? AND parent.workspace_id IS ?
    AND parent.scope IS ? AND parent.team_id IS ? AND (parent.scope='team' OR parent.owner_id IS ?)
    AND (? IS NULL OR parent.created_at=?) AND parent.type=?
    ${rowRestoreActor ? `AND NULLIF(parent.wrapped_key,'') IS NULL
      AND (${pagePermissionRankQuery(false, 'parent.id')})>=3` : ''}`;
  const parentValues = [meta.parentId, meta.workspaceId, meta.scope, meta.teamId, meta.ownerId,
    parentCreatedAt, parentCreatedAt, databaseRestore || sourceHost ? 'database' : 'doc',
    ...(rowRestoreActor ? [rowRestoreActor, rowRestoreActor, rowRestoreActor, rowRestoreActor] : [])];
  const checks: D1PreparedStatement[] = [
    db.prepare(`SELECT 1 AS ok ${parentPlacement}`).bind(...parentValues),
    db.prepare('SELECT 1 AS ok FROM teams WHERE id = ?').bind(meta.teamId),
  ];
  const favoriteChunks = chunk(favoriteUserIds);
  for (const ids of favoriteChunks) {
    checks.push(
      db.prepare(`SELECT id FROM users WHERE id IN (${placeholders(ids.length)})`).bind(...ids),
    );
  }

  const results = await db.batch(checks);
  let contentRow = subtree ? subtree.content : rawContent ?? undefined;
  if (primary && contentRow?.type !== 'database')
    throw new DatabaseRowRestoreConflict('The data source snapshot is unavailable.');
  const parentExists = ((results[0]?.results ?? []) as unknown[]).length > 0;
  if (sourceHost && !parentExists)
    throw new DatabaseRowRestoreConflict('Restore the containing database before restoring this data source.');
  const teamExists = ((results[1]?.results ?? []) as unknown[]).length > 0;
  const liveUserIds = new Set<string>();
  for (let i = 0; i < favoriteChunks.length; i += 1) {
    for (const row of (results[2 + i]?.results ?? []) as Array<{ id: string }>) {
      liveUserIds.add(row.id);
    }
  }

  const restored: Page = {
    ...(activeHost ?? meta),
    id: pageId,
    parentId: activeHost ? activeHost.parentId : workspace?.destination === 'original' || parentExists ? meta.parentId : null,
    updatedAt: Date.now(),
  };

  if (toPrivate) {
    restored.parentId = null;
    restored.scope = 'personal';
    restored.teamId = null;
    restored.ownerId = workspace.actorId;
    restored.order = restored.updatedAt;
  }

  // A team page outlives its team (deleting a team trashes its pages).
  // Restoring it as-is would leave it scoped to a team that no longer exists,
  // so it would render in nobody's sidebar. Hand it back to its owner instead.
  if (!workspace && restored.scope === 'team' && !teamExists && restored.ownerId) {
    restored.scope = 'personal';
    restored.teamId = null;
    restored.parentId = null;
  }

  const databaseSnapshots: TrashDatabaseSnapshot[] = (subtree?.tree ?? []).flatMap(({ item, content }) =>
    item.pageMeta.type === 'database' && content?.type === 'database'
      ? [{ page: item.pageMeta, trashId: item.trashId, savedContent: content.content, content: content.content }] : []);
  if (meta.type === 'database' && contentRow?.type === 'database' && rawContent?.type === 'database')
    databaseSnapshots.push({ page: restored, trashId: id, savedContent: rawContent.content, content: contentRow.content, primary });
  let reconciledTree: Awaited<ReturnType<typeof reconcileDatabaseTreeTrashRelations>>;
  try {
    reconciledTree = await reconcileDatabaseTreeTrashRelations(db, databaseSnapshots, restoringActorId ?? workspace?.actorId);
  } catch (error) {
    throw new DatabaseRowRestoreConflict(error instanceof Error ? error.message : 'A related database is unavailable');
  }
  const reconciledContent = reconciledTree.contents.get(pageId);
  if (reconciledContent !== undefined) contentRow = { type: 'database', content: reconciledContent };

  // The entry may have expired, been purged, or been restored since we read it.
  // Check before any write, including an ordinary document restore.
  const workspaceGuard = workspace ? `AND ${workspaceTrashOwnerSql('trash_meta')}
    AND (${toPrivate ? workspaceTrashPrivateSql('trash_meta') : workspaceTrashOriginalSql('trash_meta')})` : '';
  const statements: D1PreparedStatement[] = [...(additionalGuard ? [additionalGuard] : []), db.prepare(`SELECT CASE WHEN EXISTS (
    SELECT 1 FROM trash_meta WHERE trash_id=? AND page_id=? AND deleted_at=? AND page_meta_json=?
      AND ${trashWindowSql('visible_until', window)} ${workspaceGuard}
  ) THEN 1 ELSE json('trash_snapshot_unavailable') END`).bind(id, pageId, item.deletedAt, metadataRow.page_meta_json,
    ...(workspace ? [workspace.workspaceId, workspace.actorId] : []),
    ...(toPrivate ? [workspace.actorId, workspace.actorId] : []))];
  if (!primary && restored.parentId) statements.push(db.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 ${parentPlacement})
    THEN 1 ELSE json('trash_parent_changed') END`).bind(...parentValues));
  if (databaseRestore && !restored.parentId)
    throw new DatabaseRowRestoreConflict('The original database is no longer available for row restoration.');
  if (subtree) {
    const expected = [item, ...subtree.tree.map(({ item }) => item)].map(({ trashId, pageId }) => [trashId, pageId]);
    statements.push(db.prepare(`SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM json_each(?) expected
      LEFT JOIN trash_meta t ON t.trash_id=expected.value ->> '$[0]' AND t.page_id=expected.value ->> '$[1]'
      LEFT JOIN pages_meta active ON active.id=expected.value ->> '$[1]'
      WHERE t.trash_id IS NULL OR t.deleted_at<>? OR (active.id IS NOT NULL AND (?=0 OR t.trash_id<>?))
      OR (t.trash_id<>? AND NOT (${trashWindowSql('t.visible_until', descendantWindow, 't.recover_until')}))
      ${subtree.token ? "OR (t.page_meta_json ->> '$._pageTreeDeletion') IS NOT ?" : ''}
    ) THEN 1 ELSE json('database_tree_restore_conflict') END`)
      .bind(JSON.stringify(expected), item.deletedAt, primary ? 1 : 0, id, id, ...(subtree.token ? [subtree.token] : [])));
  }
  statements.push(...reconciledTree.guards.map(({ require }) => require), ...reconciledTree.repairs);
  if (databaseRestore) {
    statements.push(...databaseRestore.guards.map(({ require }) => require));
    const now = Date.now(),
      token = crypto.randomUUID();
    statements.push(
      db
        .prepare(
          `UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='database' AND content=?
            AND EXISTS(SELECT 1 FROM trash_meta WHERE trash_id=? AND page_meta_json=?)`,
        )
        .bind(databaseRestore.after, now, databaseRestore.id, databaseRestore.before, id, metadataRow.page_meta_json),
    );
    // A failed CAS must abort the entire batch, including the ordinary page restore.
    statements.push(
      db.prepare(
        "SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_row_restore_conflict') END AS database_restore_guard",
      ),
      ...databaseRestore.reciprocalWrites,
    );
    statements.push(
      db.prepare('UPDATE pages_meta SET updated_at=? WHERE id=?').bind(now, databaseRestore.id),
    );
    statements.push(
      db
        .prepare('INSERT INTO page_history(page_id,filename,content,created_at) VALUES (?,?,?,?)')
        .bind(databaseRestore.id, `${now}-restore-${token}.json`, databaseRestore.before, now),
    );
    statements.push(
      db
        .prepare(
          'DELETE FROM page_history WHERE page_id=? AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)',
        )
        .bind(databaseRestore.id, databaseRestore.id),
    );
  }
  const favoriteUsers = toPrivate ? new Set([workspace.actorId]) : liveUserIds;
  if (!activeHost) appendRestoredPageStatements(db, statements, restored, item, contentRow, favoriteUsers);
  else {
    const archived = normalizeDatabase(JSON.parse(contentRow!.content));
    const current = normalizeDatabase(JSON.parse(activeHostContent!.content));
    const content = JSON.stringify({ ...archived, title: activeHost.title, structureLock: current.structureLock,
      revision: Math.max(archived.revision, current.revision) + 1 });
    const access = restoringActorId ? Array<string>(4).fill(restoringActorId) : [];
    statements.push(
      db.prepare(`UPDATE page_content SET content=?,updated_at=MAX(updated_at+1,?) WHERE page_id=? AND type='database' AND content=?
        AND EXISTS(SELECT 1 FROM database_retired_primary_sources retired JOIN pages_meta host ON host.id=retired.host_id
          WHERE retired.host_id=page_content.page_id AND retired.host_created_at=host.created_at AND retired.trash_id=?
          AND host.workspace_id IS ? AND host.scope IS ? AND host.team_id IS ? AND host.owner_id IS ?
          AND host.type='database' AND host.wrapped_key IS NULL
          ${restoringActorId ? `AND (${pagePermissionRankQuery(false, 'host.id')})>=3` : ''})`)
        .bind(content, restored.updatedAt, pageId, activeHostContent!.content, id, activeHost.workspaceId ?? null,
          activeHost.scope, activeHost.teamId, activeHost.ownerId, ...access),
      db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_primary_restore_changed') END"),
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(restored.updatedAt, pageId),
    );
  }
  for (const child of subtree?.tree ?? []) {
    const page = child.item.pageMeta;
    const changedContent = reconciledTree.contents.get(page.id);
    const content = changedContent === undefined ? child.content : { type: 'database', content: changedContent };
    appendRestoredPageStatements(db, statements, { ...page, id: child.item.pageId,
      scope: restored.scope, teamId: restored.teamId, updatedAt: restored.updatedAt,
      ownerId: toPrivate ? workspace.actorId : page.ownerId,
    }, child.item, content, favoriteUsers);
  }
  if (primary) statements.push(
    db.prepare('DELETE FROM database_retired_primary_sources WHERE host_id=? AND trash_id=?').bind(pageId, id),
    db.prepare('DELETE FROM trash_meta WHERE trash_id=?').bind(id),
  );
  if (toPrivate) {
    const ids = JSON.stringify([restored.id, ...(subtree?.tree.map(({ item }) => item.pageId) ?? [])]);
    for (const table of ['page_permissions', 'page_access_settings', 'page_shares'] as const)
      statements.push(db.prepare(`DELETE FROM ${table} WHERE page_id IN (SELECT value FROM json_each(?))`).bind(ids));
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error).includes('malformed JSON')) {
      if (!await readTrashItem(db, id, window, workspace)) return null;
      if (workspace && !await canRestoreWorkspacePlacement(db, id, workspace))
        throw new WorkspaceTrashRestoreConflict(toPrivate ? 'privateUnavailable' : 'originalUnavailable');
      if (!primary && restored.parentId && !await db.prepare(`SELECT 1 ${parentPlacement}`).bind(...parentValues).first()) {
        if (databaseRestore)
          throw new DatabaseRowRestoreConflict('The original database moved or is no longer editable.');
        if (workspace) throw new WorkspaceTrashRestoreConflict('originalUnavailable');
        if (databaseAttempt < 7) return restoreTrashSnapshot(db, id, window, workspace, databaseAttempt + 1, restoringActorId, additionalGuard);
        throw new DatabaseRowRestoreConflict('The original parent changed repeatedly. Retry restoring the page.');
      }
    }
    if (String(error).includes('malformed JSON') && reconciledTree.guards.length &&
        (await db.batch(reconciledTree.guards.map(({ check }) => check))).some(({ results }) => !results.length)) {
      if (databaseAttempt < 7) return restoreTrashSnapshot(db, id, window, workspace, databaseAttempt + 1, restoringActorId, additionalGuard);
      throw new DatabaseRowRestoreConflict('A related database changed repeatedly. Retry restoring the database.');
    }
    if (workspace && String(error).includes('UNIQUE constraint failed: pages_meta.id'))
      throw new WorkspaceTrashRestoreConflict('restoreChanged');
    if (subtree && (String(error).includes('malformed JSON') || String(error).includes('UNIQUE constraint failed: pages_meta.id'))) {
      if (!await readTrashItem(db, id, window, workspace)) return null;
      throw new DatabaseRowRestoreConflict('The database or a row page changed. Retry restoring the database.');
    }
    if (databaseRestore) {
      const [current, trash] = await Promise.all([
        getPageContent(db, databaseRestore.id),
        db.prepare('SELECT page_meta_json FROM trash_meta WHERE trash_id=?').bind(id).first<string>('page_meta_json'),
      ]);
      if (!trash) return null;
      const peerChanged = String(error).includes('malformed JSON') && databaseRestore.guards.length > 0 &&
        (await db.batch(databaseRestore.guards.map(({ check }) => check))).some(({ results }) => !results.length);
      if (current?.content !== databaseRestore.before || trash !== metadataRow.page_meta_json || peerChanged) {
        if (databaseAttempt < 7) return restoreTrashSnapshot(db, id, window, workspace, databaseAttempt + 1, restoringActorId, additionalGuard);
        throw new DatabaseRowRestoreConflict(
          'The database changed repeatedly. Retry restoring the row.',
        );
      }
    }
    throw error;
  }
  return restored;
}

function appendRestoredPageStatements(
  db: D1Database, statements: D1PreparedStatement[], restored: Page, item: TrashSnapshot,
  contentRow: TrashContentRow | undefined, liveUserIds: ReadonlySet<string>,
) {
  const pageId = restored.id, id = item.trashId;
  statements.push(
    db.prepare(pageStatements.insertSql()).bind(...pageStatements.insertValues(restored)),
    db.prepare(`INSERT INTO database_feed_reactions(page_id, emoji, user_id, created_at)
      SELECT ?, emoji, user_id, created_at FROM trash_database_feed_reactions WHERE trash_id=?`).bind(pageId, id),
  );

  if (contentRow) {
    statements.push(
      db
        .prepare('INSERT INTO page_content(page_id, type, content, updated_at) VALUES (?, ?, ?, ?)')
        .bind(
          pageId,
          contentRow.type === 'database' ? 'database' : 'doc',
          contentRow.content ?? '',
          restored.updatedAt,
        ),
    );
  }

  if (item.lastEditor) statements.push(recordPageEditor(db, pageId, item.lastEditor.id, item.lastEditor.editedAt));
  if (contentRow?.type === 'database' && item.databaseRowEditors?.length) {
    const rowIds = lazyDatabaseRowIds(contentRow.content);
    const editors = item.databaseRowEditors.filter(([rowId]) => rowIds.has(rowId));
    if (editors.length) statements.push(db.prepare(`
      INSERT INTO database_row_last_editors(database_id,row_id,user_id,edited_at)
      SELECT ?,entry.value ->> '$[0]',u.id,entry.value ->> '$[2]' FROM json_each(?) entry
      JOIN users u ON u.id=entry.value ->> '$[1]'
    `).bind(pageId, JSON.stringify(editors)));
  }

  const comments = orderCommentsParentsFirst(item.comments);
  const commentIds = new Set(comments.map((comment) => comment.id));
  comments.forEach((comment, index) => {
    const blockId = comment.parentId === null && isDocumentBlockId(comment.blockId) ? comment.blockId : null;
    const textAnchor = normalizeCommentTextAnchor(comment.textAnchor, blockId);
    const propertyId = comment.parentId === null && !blockId && isDatabasePropertyCommentId(comment.propertyId)
      ? comment.propertyId : null;
    statements.push(
      db
        .prepare(
          `
          INSERT INTO comments(
            page_id, comment_id, text, author_id, author_name, created_at, edited_at,
            parent_id, block_id, text_anchor_json, property_id, resolved, position
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .bind(
          pageId,
          comment.id,
          comment.text ?? '',
          comment.authorId || 'anonymous',
          comment.authorName || 'anonymous',
          toInt(comment.createdAt, Date.now()),
          typeof comment.editedAt === 'number' && Number.isSafeInteger(comment.editedAt) ? comment.editedAt : null,
          comment.parentId,
          blockId,
          textAnchor ? JSON.stringify(textAnchor) : null,
          propertyId,
          comment.resolved ? 1 : 0,
          index,
        ),
    );
  });

  let reactionPosition = 0;
  for (const reaction of item.reactions) {
    if (!reaction || !reaction.commentId || !reaction.emoji || !reaction.userId) continue;
    if (!commentIds.has(reaction.commentId)) continue;
    statements.push(
      db
        .prepare(
          `
          INSERT INTO comment_reactions(page_id, comment_id, emoji, user_id, user_name, position)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        )
        .bind(
          pageId,
          reaction.commentId,
          reaction.emoji,
          reaction.userId,
          reaction.userName || 'anonymous',
          reactionPosition,
        ),
    );
    reactionPosition += 1;
  }

  let favoritePosition = 0;
  for (const favorite of item.favorites) {
    if (!favorite || !favorite.userId || !liveUserIds.has(favorite.userId)) continue;
    statements.push(
      db
        .prepare(
          'INSERT INTO favorites(user_id, page_id, position, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind(favorite.userId, pageId, favoritePosition, toInt(favorite.createdAt, Date.now())),
    );
    favoritePosition += 1;
  }

  for (const version of item.history) {
    if (!version || !version.filename) continue;
    statements.push(
      db
        .prepare(
          'INSERT INTO page_history(page_id, filename, content, created_at) VALUES (?, ?, ?, ?)',
        )
        .bind(
          pageId,
          version.filename,
          version.content ?? '',
          toInt(version.createdAt, Date.now()),
        ),
    );
  }

  // trash_content cascades from this delete.
  statements.push(db.prepare('DELETE FROM trash_meta WHERE trash_id = ?').bind(id));
}

/**
 * Orders snapshotted comments so a parent is always inserted before its reply.
 *
 * The self-referencing foreign key on comments is deferrable, but relying on
 * deferred checks inside a D1 batch is not something to bet a restore on.
 * Replies whose parent did not survive (and any cycle in corrupted data) are
 * re-parented to the thread root, which is what the Express restore did too.
 *
 * @param comments Snapshotted comments.
 * @return Comments in insertion order with validated parent ids.
 */
function orderCommentsParentsFirst(comments: readonly Comment[]): Comment[] {
  const valid = comments.filter(
    (comment) => comment && typeof comment.id === 'string' && comment.id,
  );
  const ids = new Set(valid.map((comment) => comment.id));

  const normalized = valid.map((comment) => ({
    ...comment,
    parentId:
      comment.parentId && comment.parentId !== comment.id && ids.has(comment.parentId)
        ? comment.parentId
        : null,
  }));

  const childrenOf = new Map<string, Comment[]>();
  for (const comment of normalized) {
    if (!comment.parentId) continue;
    const siblings = childrenOf.get(comment.parentId) ?? [];
    siblings.push(comment);
    childrenOf.set(comment.parentId, siblings);
  }

  const ordered: Comment[] = [];
  const emitted = new Set<string>();
  let level = normalized.filter((comment) => comment.parentId === null);
  while (level.length > 0) {
    const next: Comment[] = [];
    for (const comment of level) {
      if (emitted.has(comment.id)) continue;
      emitted.add(comment.id);
      ordered.push(comment);
      next.push(...(childrenOf.get(comment.id) ?? []));
    }
    level = next;
  }

  for (const comment of normalized) {
    if (emitted.has(comment.id)) continue;
    emitted.add(comment.id);
    ordered.push({ ...comment, parentId: null });
  }

  return ordered;
}

// ── Permanent deletion ──

/**
 * Permanently deletes one trash entry.
 *
 * trash_content cascades away with it. Nothing else references a trash row, so
 * this is genuinely one statement.
 *
 * @param db D1 binding.
 * @param id Trash id.
 * @return True when an entry was removed.
 */
export async function permanentDelete(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM trash_meta WHERE trash_id = ? AND ${trashWindowSql('visible_until', 'visible')}`).bind(id).run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Permanently deletes every trash entry one user may see.
 *
 * Uses the same SQL access predicate as listTrashForUser, so "empty trash" can
 * never remove an entry the user would not have been shown.
 *
 * @param db D1 binding.
 * @param userId Caller's user id.
 * @param teamIds Teams the caller belongs to.
 * @return Number of entries removed.
 */
export async function emptyTrash(
  db: D1Database,
  userId: string,
  teamIds: readonly string[] = [],
  workspaceId?: string,
): Promise<number> {
  if (!userId) return 0;

  const statements = accessPredicates(userId, teamIds, workspaceId).map((predicate) =>
    db.prepare(`DELETE FROM trash_meta WHERE ${predicate.sql}`).bind(...predicate.values),
  );

  const results = await db.batch(statements);
  return results.reduce((total, result) => total + toInt(result.meta?.changes, 0), 0);
}
