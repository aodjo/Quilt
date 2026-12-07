import type { DbData, DbRow, DbView } from '../lib/database-types';
import type { LibraryDatabasePlacement } from '../lib/library-move-types';
import { rowMoveRawFingerprint, rowMoveUndoImpact } from './database-row-move-undo-receipt';
import { librarySelfRelationBacklink } from './library-database-placement';
import type { LibraryDestinationPlacement } from './library-move';
import type { ExternalImportBacklink } from './library-row-import-relations';

type PagePlacement = {
  id: string;
  createdAt: number;
  parentId: string | null;
  scope: 'team' | 'personal';
  teamId: string | null;
  ownerId: string | null;
  sortOrder: number;
  parentCreatedAt: number | null;
};

interface RowNeighbors {
  before: string | null;
  after: string | null;
}

export interface RowImportSnapshot {
  origin: PagePlacement;
  destination: LibraryDestinationPlacement;
  gesture: LibraryDatabasePlacement;
  linkedHost?: { id: string; createdAt: number };
  row: DbRow;
  titleId: string;
  properties: Array<[string, string]>;
  reciprocal: Array<{
    rowId: string;
    propertyId: string;
    hadValue: boolean;
    pair?: { sourcePropertyId: string; targetCreatedAt: string };
  }>;
  externalReciprocal?: ExternalImportBacklink[];
  rows: RowNeighbors;
  anchors: Array<[string, string]>;
  viewOrder?: { neighbors: RowNeighbors; originalLength?: number; appliedFingerprint: string };
  viewContext: string;
}

export interface StoredRowImport {
  databaseId: string;
  version: number;
  requestId: string | null;
  snapshot: string;
  raw: string;
}

const importedState = (view: DbView) => JSON.stringify([
  view.type, view.sorts, view.groupBy, view.subGroupBy, view.groupSettings, view.subGroupSettings,
  view.dateProperty, view.timelineEndProperty, view.subItemsDisplay,
]);

function neighbors(order: string[], rowId: string): RowNeighbors {
  const index = order.indexOf(rowId);
  return { before: order[index - 1] ?? null, after: order[index + 1] ?? null };
}

function insertAtNeighbors(order: string[], { before, after }: RowNeighbors, atStart: boolean): number {
  const left = before === null ? -1 : order.indexOf(before);
  const right = after === null ? order.length : order.indexOf(after);
  if ((before !== null && left < 0) || (after !== null && right < 0) || left >= right) return -1;
  if (before === null && after === null) return atStart ? 0 : order.length;
  return after === null ? left + 1 : right;
}

const propertyFingerprint = (data: DbData, id: string) => {
  const property = data.schema.properties.find((item) => item.id === id);
  return JSON.stringify([property?.type, property?.relation, property?.options]);
};

export async function createRowImportSnapshot(
  origin: PagePlacement, destination: LibraryDestinationPlacement, gesture: LibraryDatabasePlacement,
  data: DbData, rows: DbRow[], rowId: string, before: DbView, after: DbView,
  linkedHost?: RowImportSnapshot['linkedHost'],
): Promise<RowImportSnapshot> {
  const row = rows.find(({ id }) => id === rowId)!;
  const titleId = data.schema.properties.find(({ type }) => type === 'title')!.id;
  const reciprocals = data.schema.properties.filter(({ relation }) => relation?.databaseId === destination.id);
  const reciprocal = rows.flatMap((candidate) => candidate.id === row.id ? [] : reciprocals.flatMap(({ id, relation }) => {
    const values = candidate.cells[id];
    const original = data.rows.find((previous) => previous.id === candidate.id)?.cells[id];
    if (!Array.isArray(values) || !values.includes(row.id) || (Array.isArray(original) && original.includes(row.id))) return [];
    const sourcePropertyId = relation?.inversePropertyId;
    return [{
      rowId: candidate.id, propertyId: id, hadValue: original !== undefined,
      ...(sourcePropertyId && { pair: { sourcePropertyId, targetCreatedAt: candidate.createdAt } }),
    }];
  }));
  const positions = neighbors(rows.map(({ id }) => id), rowId);
  const order = gesture.position === 'calendarDate' ? undefined : after.rowOrder;
  const viewOrder = order && { neighbors: neighbors(order, rowId), originalLength: before.rowOrder?.length,
    appliedFingerprint: await rowMoveRawFingerprint(JSON.stringify(order)) };
  const anchorIds = [positions.before, positions.after, viewOrder?.neighbors.before, viewOrder?.neighbors.after, row.parentRowId];
  const anchors = rows.filter(({ id }) => anchorIds.includes(id)).map(({ id, createdAt }): [string, string] => [id, createdAt]);
  return {
    origin, destination, gesture, linkedHost, row, titleId, reciprocal,
    properties: Object.keys(row.cells).filter((id) => id !== titleId).map((id) => [id, propertyFingerprint(data, id)]),
    rows: positions, anchors, viewOrder,
    viewContext: importedState(before),
  };
}

// Ignore the independently editable page title and body when comparing the imported row.
function comparableRow({ cells, updatedAt: _time, updatedBy: _editor, ...row }: DbRow, titleId: string) {
  return JSON.stringify([Object.entries(row).sort(), Object.entries(cells).filter(([id]) => id !== titleId).sort()]);
}

export async function restoreRowImport(
  data: DbData, view: DbView, receipt: RowImportSnapshot, undo: boolean, title: string, stamp: number, actorId: string,
) {
  const { destination: { id: databaseId }, row, titleId, reciprocal, viewOrder } = receipt;
  if (!databaseId) return;
  const atStart = receipt.gesture.position === 'first';
  if (importedState(view) !== receipt.viewContext || !data.schema.properties.some(({ id, type }) => id === titleId && type === 'title') ||
      receipt.properties.some(([id, fingerprint]) => propertyFingerprint(data, id) !== fingerprint)) return;
  const existing = data.rows.find(({ id, pageId }) => id === row.id || pageId === row.pageId);
  if (undo ? !existing || comparableRow(existing, titleId) !== comparableRow(row, titleId) : existing) return;
  if (!undo && data.rows.length >= 10000) return;
  if (receipt.anchors.some(([id, generation]) => !data.rows.some((candidate) =>
    candidate.id === id && candidate.createdAt === generation))) return;

  const selfRelations = data.schema.properties.filter(({ relation }) => relation?.databaseId === databaseId);
  const currentRows = undo ? data.rows.filter(({ id }) => id !== row.id) : [...data.rows];
  if (currentRows.some((candidate) => candidate.parentRowId === row.id || candidate.dependsOn?.includes(row.id) ||
    selfRelations.some(({ id }) => {
      const values = candidate.cells[id];
      return Array.isArray(values) && values.includes(row.id) &&
        !reciprocal.some((entry) => entry.rowId === candidate.id && entry.propertyId === id);
    }))) return;
  for (const change of reciprocal) {
    const index = currentRows.findIndex(({ id }) => id === change.rowId);
    const candidate = currentRows[index];
    if (!candidate) return;
    if (change.pair && (change.pair.targetCreatedAt !== candidate.createdAt ||
      librarySelfRelationBacklink(data, databaseId, change.pair.sourcePropertyId) !== change.propertyId)) return;
    const previous = candidate.cells[change.propertyId];
    if (previous != null && !Array.isArray(previous)) return;
    const values = previous ?? [];
    if (values.includes(row.id) !== undo) return;
    const next = undo ? values.filter((id) => id !== row.id) : [...values, row.id];
    const cells = { ...candidate.cells };
    if (undo && !change.hadValue && !next.length) delete cells[change.propertyId];
    else cells[change.propertyId] = next;
    currentRows[index] = { ...candidate, updatedAt: new Date(Math.max(stamp, Date.parse(candidate.updatedAt))).toISOString(),
      updatedBy: actorId, cells };
  }

  const currentIds = currentRows.map(({ id }) => id);
  if (undo) {
    const placement = insertAtNeighbors(currentIds, receipt.rows, atStart);
    if (placement < 0 || !isBetweenNeighbors(data.rows.map(({ id }) => id), row.id, receipt.rows)) return;
  } else {
    const index = insertAtNeighbors(currentIds, receipt.rows, atStart);
    if (index < 0) return;
    currentRows.splice(index, 0, { ...row, cells: { ...row.cells, [titleId]: title },
      updatedAt: new Date(Math.max(stamp, Date.parse(row.updatedAt))).toISOString(), updatedBy: actorId });
  }

  if (!viewOrder) {
    if (view.rowOrder?.includes(row.id)) return;
    return { rows: currentRows, view };
  }
  const originalOrder = view.rowOrder;
  const effectiveCurrent = [...new Set([...(originalOrder ?? []), ...data.rows.map(({ id }) => id)])];
  const order = effectiveCurrent.filter((id) => id !== row.id);
  const { neighbors: slot, originalLength, appliedFingerprint } = viewOrder;
  const index = insertAtNeighbors(order, slot, atStart);
  if (index < 0 || (undo && !isBetweenNeighbors(effectiveCurrent, row.id, slot))) return;
  if (undo && originalOrder && await rowMoveRawFingerprint(JSON.stringify(originalOrder)) === appliedFingerprint) {
    const { rowOrder: _previous, ...config } = view;
    return { rows: currentRows, view: { ...config, ...(originalLength !== undefined &&
      { rowOrder: originalOrder.filter((id) => id !== row.id).slice(0, originalLength) }) } };
  }
  if (!undo) order.splice(index, 0, row.id);
  return { rows: currentRows, view: { ...view, rowOrder: order } };
}

function isBetweenNeighbors(order: string[], rowId: string, { before, after }: RowNeighbors) {
  const index = order.indexOf(rowId);
  return index >= 0 && (before === null || order.indexOf(before) < index) &&
    (after === null || order.indexOf(after) > index);
}

export function rowImportImpactBindings(workspaceId: string, snapshot: RowImportSnapshot) {
  return [workspaceId, snapshot.destination.id, snapshot.origin.parentId, JSON.stringify([snapshot.origin.id])];
}

export function storeRowImportHistory(db: D1Database, id: string, workspaceId: string, actorId: string,
  snapshot: RowImportSnapshot, token: string) {
  return db.prepare(`WITH RECURSIVE ${rowMoveUndoImpact}
    INSERT INTO library_row_import_history (id,database_id,page_id,workspace_id,actor_id,snapshot_json,impact_json)
    SELECT ?,?,?,?,?,?,(SELECT signature FROM undo_impact)
    WHERE EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=? )`)
    .bind(...rowImportImpactBindings(workspaceId, snapshot), id, snapshot.destination.id, snapshot.origin.id,
      workspaceId, actorId, JSON.stringify(snapshot), snapshot.destination.id, token);
}

export const rowImportImpactSql = rowMoveUndoImpact;
