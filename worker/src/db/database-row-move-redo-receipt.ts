import type { DbData, DbProperty, DbRow } from '../lib/database-types';
import type { LibraryMoveDestination } from '../lib/library-move-types';
import type { Page } from '../types';
import { rowMoveUndoImpact, rowUndoImpactBindings, type StoredMoveUndo } from './database-row-move-undo-receipt';
import type { LibraryDestinationPlacement } from './library-move';
import { pagePermissionRankQuery } from './permissions';
import type { DatabaseRowMoveSiblingSnapshot } from './database-row-move-sibling';

type PropertyShape = Pick<DbProperty, 'id' | 'type' | 'relation'>;

export interface MoveRedoSnapshot {
  destination: LibraryMoveDestination;
  targetStartCount?: number;
  sibling?: DatabaseRowMoveSiblingSnapshot;
  rowViewPlacement?: StoredMoveUndo['rowViewPlacement'];
  placement: LibraryDestinationPlacement;
  moved: Array<Pick<StoredMoveUndo['moved'][number], 'pageId' | 'pageCreatedAt' | 'titleChange'> & { sourceRowId: string }>;
  sourceFingerprint: string;
  sourceProperties: PropertyShape[];
  sourceLinks: string;
  needsSourceSubItems?: boolean;
  needsSourceDependencies?: boolean;
  comments: StoredMoveUndo['comments'];
  formSubmissions?: StoredMoveUndo['formSubmissions'];
  reciprocal?: StoredMoveUndo['reciprocal'];
  target?: {
    rows: DbRow[];
    titleId: string;
    properties: PropertyShape[];
    addedProperties: DbProperty[];
    needsSubItems: boolean;
  };
}

const committedMove = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";

export function readRowMoveRedo(db: D1Database, page: Page, actorId: string, redoId: string) {
  return db.prepare(`SELECT snapshot_json AS snapshot,result_json AS result FROM database_row_move_redo
    WHERE id=? AND database_id=? AND database_created_at=? AND workspace_id=? AND actor_id=?`)
    .bind(redoId, page.id, page.createdAt, page.workspaceId, actorId).first<{ snapshot: string; result: string | null }>();
}

/** The links a repeated move removes from surviving source rows. */
export function rowMoveSourceLinks(databaseId: string, data: DbData, moved: ReadonlySet<string>) {
  const selfRelations = data.schema.properties.filter(({ relation }) => relation?.databaseId === databaseId);
  return JSON.stringify(data.rows.flatMap((row) => {
    if (moved.has(row.id)) return [];
    const parent = row.parentRowId && moved.has(row.parentRowId) ? row.parentRowId : undefined;
    const dependencies = (row.dependsOn ?? []).filter((id) => moved.has(id)).sort();
    const relations = selfRelations.flatMap(({ id }) => {
      const value = row.cells[id];
      const linked = Array.isArray(value) ? value.filter((ref) => typeof ref === 'string' && moved.has(ref)).sort() : [];
      return linked.length ? [[id, linked]] : [];
    }).sort(([left], [right]) => String(left).localeCompare(String(right)));
    return parent || dependencies.length || relations.length ? [{ id: row.id, createdAt: row.createdAt, parent, dependencies, relations }] : [];
  }).sort((left, right) => left.id.localeCompare(right.id)));
}

export function storeRowMoveRedo(
  db: D1Database, page: Page, actorId: string, redoId: string, sourceToken: string, snapshot: MoveRedoSnapshot,
) {
  return db.prepare(`WITH RECURSIVE ${rowMoveUndoImpact}, redo_actor(id) AS (VALUES (?)),
    redo_payload(value) AS MATERIALIZED (
      SELECT json_set(json(?), '$.impact',json((SELECT signature FROM undo_impact)))
    )
    INSERT INTO database_row_move_redo(id,database_id,database_created_at,workspace_id,actor_id,snapshot_json)
    SELECT ?,?,?,?,?,redo_payload.value FROM redo_payload
    WHERE length(CAST(redo_payload.value AS BLOB))<=1048576 AND ${committedMove}
      AND NOT EXISTS(SELECT 1 FROM undo_scope scope JOIN json_each(scope.root_ids) root CROSS JOIN redo_actor actor
        WHERE COALESCE((${pagePermissionRankQuery(false, 'root.value', 'actor.id')}),0)<4)
    RETURNING id`).bind(...rowUndoImpactBindings(page.workspaceId!, page.id, snapshot), actorId, JSON.stringify(snapshot),
    redoId, page.id, page.createdAt, page.workspaceId, actorId, page.id, sourceToken);
}

export function guardRowMoveRedo(
  db: D1Database, page: Page, actorId: string, redoId: string, sourceToken: string, snapshot: MoveRedoSnapshot,
  titles: Array<{ id: string; title: string }>,
) {
  return db.prepare(`WITH RECURSIVE ${rowMoveUndoImpact}
    SELECT CASE WHEN NOT (${committedMove}) OR (EXISTS(
        SELECT 1 FROM database_row_move_redo receipt WHERE receipt.id=? AND receipt.database_id=?
          AND receipt.database_created_at=? AND receipt.workspace_id=? AND receipt.actor_id=?
          AND receipt.result_json IS NULL AND receipt.snapshot_json -> '$.impact'=(SELECT signature FROM undo_impact))
      AND NOT EXISTS(SELECT 1 FROM json_each(?) expected JOIN pages_meta p ON p.id=expected.value ->> '$.id'
        WHERE p.title IS NOT expected.value ->> '$.title')
    ) THEN 1 ELSE json('database_row_move_redo_drift') END`)
    .bind(...rowUndoImpactBindings(page.workspaceId!, page.id, snapshot), page.id, sourceToken, redoId,
      page.id, page.createdAt, page.workspaceId, actorId, JSON.stringify(titles));
}
