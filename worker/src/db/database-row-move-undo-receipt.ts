import type { DbData, DbProperty, DbRow } from '../lib/database-types';
import type { LibraryMoveDestination } from '../lib/library-move-types';
import type { Page } from '../types';
import type { FormSubmissionMove } from './database-form-submissions';
import type { LibraryDestinationPlacement } from './library-move';
import { pagePermissionRankQuery } from './permissions';
import type { RowMoveReciprocalDelta } from './database-row-move-reciprocal';
import type { DatabaseRowMoveSiblingSnapshot } from './database-row-move-sibling';
import type { StoredDatabaseRowViewPlacement } from './database-row-view-placement';

export interface UndoMovedRow {
  source: DbRow;
  pageId: string;
  pageCreatedAt: number;
  sortOrder: number;
  targetRowId?: string;
  titleChange?: { before: string; after: string };
}

export interface MoveUndoSnapshot {
  destination: LibraryMoveDestination;
  targetStartCount?: number;
  sibling?: DatabaseRowMoveSiblingSnapshot;
  rowViewPlacement?: StoredDatabaseRowViewPlacement;
  placement: LibraryDestinationPlacement;
  moved: UndoMovedRow[];
  sourceOrder: string[];
  sourceViews: Array<{ id: string; order: string[] }>;
  sourceProperties: Array<Pick<DbProperty, 'id' | 'type' | 'relation'>>;
  sourceLinks: Array<{ id: string; createdAt: string; parentRowId?: string; dependsOn: string[] }>;
  formSubmissions?: FormSubmissionMove[];
  reciprocal?: RowMoveReciprocalDelta[];
  target?: {
    afterFingerprint: string;
    rowFingerprint: string;
    selfRelations?: Array<Pick<DbProperty, 'id' | 'type' | 'relation'>>;
    previousLayout?: Omit<DbData, 'rows' | 'revision' | 'title'>;
  };
}

export interface StoredMoveUndo extends MoveUndoSnapshot {
  impact: unknown;
  comments: Array<[pageId: string, commentId: string, createdAt: number, before: string, after: string]>;
}

/** A stable reduced snapshot. Body, title, icon, history and edit times stay independently editable. */
export function rowMoveUndoImpactSql(destination: 'page' | 'pageList') {
  const destinationIds = destination === 'page' ? 'undo_scope.destination_id'
    : 'SELECT value FROM json_each(undo_scope.destination_id)';
  return `
  undo_scope(workspace_id,source_id,destination_id,root_ids) AS (VALUES (?,?,?,?)),
  undo_tree(id) AS (
    SELECT value FROM undo_scope,json_each(root_ids)
    UNION
    SELECT child.id FROM undo_tree parent JOIN pages_meta child ON child.parent_id=parent.id
      CROSS JOIN undo_scope WHERE child.workspace_id=undo_scope.workspace_id
  ),
  undo_lineage(id,parent_id) AS (
    SELECT p.id,p.parent_id FROM pages_meta p CROSS JOIN undo_scope
      WHERE (p.id=undo_scope.source_id OR p.id IN (${destinationIds})) AND p.workspace_id=undo_scope.workspace_id
    UNION
    SELECT p.id,p.parent_id FROM undo_lineage child JOIN pages_meta p ON p.id=child.parent_id
      CROSS JOIN undo_scope WHERE p.workspace_id=undo_scope.workspace_id
  ),
  undo_pages AS MATERIALIZED (
    SELECT p.id,p.created_at,p.parent_id,p.scope,p.team_id,p.owner_id,p.wrapped_key
    FROM (SELECT id FROM undo_tree UNION SELECT id FROM undo_lineage) affected
    JOIN pages_meta p ON p.id=affected.id ORDER BY p.id
  ),
  undo_impact AS (
    SELECT json_object(
      'pages', json((SELECT json_group_array(json_array(
        p.id,p.created_at,p.parent_id,p.scope,p.team_id,p.owner_id,p.wrapped_key IS NOT NULL,
        a.general_access,a.permission,
        json((SELECT json_group_array(json_array(user_id,permission)) FROM (
          SELECT user_id,permission FROM page_permissions grant_row WHERE grant_row.page_id=p.id ORDER BY user_id))),
        json((SELECT json_group_array(json_array(user_id,created_at)) FROM (
          SELECT user_id,created_at FROM page_shares key_row WHERE key_row.page_id=p.id ORDER BY user_id)))
      )) FROM undo_pages p LEFT JOIN page_access_settings a ON a.page_id=p.id)),
      'memberships', json((SELECT json_group_array(json_array(team_id,user_id)) FROM (
        SELECT member.team_id,member.user_id FROM team_members member
        WHERE member.team_id IN (SELECT DISTINCT team_id FROM undo_pages) ORDER BY member.team_id,member.user_id))),
      'workspaceMembers', json((SELECT json_group_array(user_id) FROM (
        SELECT member.user_id FROM workspace_members member CROSS JOIN undo_scope
        WHERE member.workspace_id=undo_scope.workspace_id AND EXISTS(
          SELECT 1 FROM undo_pages p JOIN page_access_settings a ON a.page_id=p.id WHERE a.general_access='workspace'
        ) ORDER BY member.user_id)))
    ) AS signature
  )`;
}

export const rowMoveUndoImpact = rowMoveUndoImpactSql('page');

export function rowUndoImpactBindings(
  workspaceId: string, databaseId: string,
  snapshot: { placement: LibraryDestinationPlacement; moved: ReadonlyArray<{ pageId: string }> },
) {
  return [workspaceId, databaseId, snapshot.placement.id, JSON.stringify(snapshot.moved.map(({ pageId }) => pageId))];
}

export function storeRowMoveUndo(
  db: D1Database, page: Page, actorId: string, undoId: string, token: string, snapshot: MoveUndoSnapshot,
  propertyChanges: Array<[string, string]>, replayedComments?: StoredMoveUndo['comments'],
) {
  const comments = replayedComments === undefined
    ? `SELECT json_group_array(json_array(c.page_id,c.comment_id,c.created_at,c.property_id,change.value ->> '$[1]'))
        FROM json_each(?) change JOIN comments c ON c.property_id=change.value ->> '$[0]'
        JOIN undo_scope scope WHERE c.page_id IN (SELECT value FROM json_each(scope.root_ids))`
    : `SELECT json_group_array(json(change.value)) FROM json_each(?) change JOIN comments c
        ON c.page_id=change.value ->> '$[0]' AND c.comment_id=change.value ->> '$[1]'
        AND c.created_at=change.value ->> '$[2]' AND c.property_id=change.value ->> '$[3]'`;
  return db.prepare(`WITH RECURSIVE ${rowMoveUndoImpact}, undo_actor(id) AS (VALUES (?)),
    undo_payload(value) AS MATERIALIZED (
      SELECT json_set(json(?),
        '$.impact',json((SELECT signature FROM undo_impact)),
        '$.comments',json((${comments}))
      )
    )
    INSERT INTO database_row_move_undo(id,database_id,database_created_at,workspace_id,actor_id,snapshot_json)
    SELECT ?,?,?,?,?,undo_payload.value FROM undo_payload
    WHERE length(CAST(undo_payload.value AS BLOB))<=1048576
      AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)
      AND NOT EXISTS(SELECT 1 FROM undo_scope scope JOIN json_each(scope.root_ids) root CROSS JOIN undo_actor actor
        WHERE COALESCE((${pagePermissionRankQuery(false, 'root.value', 'actor.id')}),0)<4)
      AND EXISTS(SELECT 1 FROM pages_meta p JOIN undo_scope scope ON p.id=scope.source_id CROSS JOIN undo_actor actor
        WHERE (p.scope='personal' AND p.owner_id=actor.id) OR (p.scope='team' AND EXISTS(
          SELECT 1 FROM team_members member WHERE member.team_id=p.team_id AND member.user_id=actor.id)))
    RETURNING id`).bind(...rowUndoImpactBindings(page.workspaceId!, page.id, snapshot), actorId,
    JSON.stringify(snapshot), JSON.stringify(replayedComments ?? propertyChanges), undoId, page.id, page.createdAt, page.workspaceId, actorId,
    page.id, token);
}

export async function undoRowsFingerprint(rows: readonly DbRow[], titleId: string) {
  const comparable = rows.map(({ cells, updatedAt: _updatedAt, updatedBy: _updatedBy, ...row }) => ({
    id: row.id, pageId: row.pageId, createdAt: row.createdAt, createdBy: row.createdBy, parentRowId: row.parentRowId,
    dependsOn: row.dependsOn, pageFullWidth: row.pageFullWidth, templateRequestHash: row.templateRequestHash,
    cells: Object.entries(cells).filter(([id]) => id !== titleId).sort(([left], [right]) => left.localeCompare(right)),
  }));
  return rowMoveRawFingerprint(JSON.stringify(comparable));
}

export async function rowMoveRawFingerprint(raw: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}
