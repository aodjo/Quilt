import type { DbData, DbRow, DbView } from '../lib/database-types';
import type { LibraryDatabasePlacement } from '../lib/library-move-types';
import { rowMoveRawFingerprint, rowMoveUndoImpactSql } from './database-row-move-undo-receipt';
import { librarySelfRelationBacklink } from './library-database-placement';
import type { LibraryDestinationPlacement } from './library-move';
import type { ExternalImportBacklink } from './library-row-import-relations';

export type LibraryRowImportOrigin = {
  id: string;
  createdAt: number;
  parentId: string | null;
  scope: 'team' | 'personal';
  teamId: string | null;
  ownerId: string | null;
  sortOrder: number;
  parentCreatedAt: number | null;
};

interface RowImportEntry {
  origin: LibraryRowImportOrigin;
  row: DbRow;
}

interface RowNeighbors {
  before: string | null;
  after: string | null;
}

export interface RowImportSnapshot extends RowImportEntry {
  additional?: RowImportEntry[];
  destination: LibraryDestinationPlacement;
  gesture: LibraryDatabasePlacement;
  linkedHost?: { id: string; createdAt: number };
  titleId: string;
  properties: Array<[string, string]>;
  reciprocal: Array<{
    rowId: string;
    propertyId: string;
    hadValue: boolean;
    importedIds?: string[];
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

export function rowImportEntries({ origin, row, additional = [] }: RowImportSnapshot) {
  return [{ origin, row }, ...additional];
}

function neighbors(order: string[], rowIds: string[]): RowNeighbors {
  const first = order.indexOf(rowIds[0]!);
  const last = order.indexOf(rowIds.at(-1)!);
  return { before: order[first - 1] ?? null, after: order[last + 1] ?? null };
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
  origins: LibraryRowImportOrigin[], destination: LibraryDestinationPlacement, gesture: LibraryDatabasePlacement,
  data: DbData, rows: DbRow[], rowIds: string[], before: DbView, after: DbView,
  linkedHost?: RowImportSnapshot['linkedHost'],
): Promise<RowImportSnapshot> {
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const importedIds = new Set(rowIds);
  const entries = rowIds.map((id, index) => ({ origin: origins[index]!, row: rowsById.get(id)! }));
  const [first, ...additional] = entries;
  const titleId = data.schema.properties.find(({ type }) => type === 'title')!.id;
  const reciprocals = data.schema.properties.filter(({ relation }) => relation?.databaseId === destination.id);
  const originalRows = new Map(data.rows.map((row) => [row.id, row]));
  const reciprocal = rows.flatMap((candidate) => importedIds.has(candidate.id) ? [] : reciprocals.flatMap(({ id, relation }) => {
    const values = candidate.cells[id];
    if (!Array.isArray(values)) return [];
    const original = originalRows.get(candidate.id)?.cells[id];
    const linked = rowIds.filter((rowId) => values.includes(rowId) && !(Array.isArray(original) && original.includes(rowId)));
    if (!linked.length) return [];
    const sourcePropertyId = relation?.inversePropertyId;
    return [{
      rowId: candidate.id, propertyId: id, hadValue: original !== undefined,
      ...(rowIds.length > 1 && { importedIds: linked }),
      ...(sourcePropertyId && { pair: { sourcePropertyId, targetCreatedAt: candidate.createdAt } }),
    }];
  }));
  const positions = neighbors(rows.map(({ id }) => id), rowIds);
  const order = gesture.position === 'calendarDate' ? undefined : after.rowOrder;
  const viewOrder = order && { neighbors: neighbors(order, rowIds), originalLength: before.rowOrder?.length,
    appliedFingerprint: await rowMoveRawFingerprint(JSON.stringify(order)) };
  const anchorIds = [positions.before, positions.after, viewOrder?.neighbors.before, viewOrder?.neighbors.after,
    ...entries.map(({ row }) => row.parentRowId)];
  const anchors = rows.filter(({ id }) => anchorIds.includes(id)).map(({ id, createdAt }): [string, string] => [id, createdAt]);
  return {
    ...first!, ...(additional.length && { additional }), destination, gesture, linkedHost, titleId, reciprocal,
    properties: [...new Set(entries.flatMap(({ row }) => Object.keys(row.cells)))].filter((id) => id !== titleId)
      .map((id) => [id, propertyFingerprint(data, id)]),
    rows: positions, anchors, viewOrder,
    viewContext: importedState(before),
  };
}

// Ignore the independently editable page title and body when comparing the imported row.
function comparableRow({ cells, updatedAt: _time, updatedBy: _editor, ...row }: DbRow, titleId: string) {
  return JSON.stringify([Object.entries(row).sort(), Object.entries(cells).filter(([id]) => id !== titleId).sort()]);
}

export async function restoreRowImport(
  data: DbData, view: DbView, receipt: RowImportSnapshot, undo: boolean, titles: ReadonlyMap<string, string>, stamp: number, actorId: string,
) {
  const { destination: { id: databaseId }, row, titleId, reciprocal, viewOrder } = receipt;
  if (!databaseId) return;
  const atStart = receipt.gesture.position === 'first';
  if (importedState(view) !== receipt.viewContext || !data.schema.properties.some(({ id, type }) => id === titleId && type === 'title') ||
      receipt.properties.some(([id, fingerprint]) => propertyFingerprint(data, id) !== fingerprint)) return;
  const entries = rowImportEntries(receipt);
  const rowIds = entries.map(({ row }) => row.id);
  const ids = new Set(rowIds);
  const pageIds = new Set(entries.map(({ origin }) => origin.id));
  const existing = new Map(data.rows.filter(({ id, pageId }) => ids.has(id) || (pageId && pageIds.has(pageId))).map((row) => [row.id, row]));
  if (undo ? existing.size !== entries.length || entries.some(({ row }) => {
    const current = existing.get(row.id);
    return !current || comparableRow(current, titleId) !== comparableRow(row, titleId);
  }) : existing.size || data.rows.length + entries.length > 10000) return;
  if (receipt.anchors.some(([id, generation]) => !data.rows.some((candidate) =>
    candidate.id === id && candidate.createdAt === generation))) return;

  const selfRelations = data.schema.properties.filter(({ relation }) => relation?.databaseId === databaseId);
  const currentRows = undo ? data.rows.filter(({ id }) => !ids.has(id)) : [...data.rows];
  if (currentRows.some((candidate) => (candidate.parentRowId && ids.has(candidate.parentRowId)) ||
    candidate.dependsOn?.some((id) => ids.has(id)) ||
    selfRelations.some(({ id }) => {
      const values = candidate.cells[id];
      return Array.isArray(values) && values.some((value) => typeof value === 'string' && ids.has(value) &&
        !reciprocal.some((entry) => entry.rowId === candidate.id && entry.propertyId === id &&
          (entry.importedIds ?? [row.id]).includes(value)));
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
    const linked = change.importedIds ?? [row.id];
    if (linked.some((id) => values.includes(id) !== undo)) return;
    const next = undo ? values.filter((id) => !linked.includes(id as string)) : [...values, ...linked];
    const cells = { ...candidate.cells };
    if (undo && !change.hadValue && !next.length) delete cells[change.propertyId];
    else cells[change.propertyId] = next;
    currentRows[index] = { ...candidate, updatedAt: new Date(Math.max(stamp, Date.parse(candidate.updatedAt))).toISOString(),
      updatedBy: actorId, cells };
  }

  const currentIds = currentRows.map(({ id }) => id);
  if (undo) {
    const placement = insertAtNeighbors(currentIds, receipt.rows, atStart);
    if (placement < 0 || !isBetweenNeighbors(data.rows.map(({ id }) => id), rowIds, receipt.rows)) return;
  } else {
    const index = insertAtNeighbors(currentIds, receipt.rows, atStart);
    if (index < 0) return;
    currentRows.splice(index, 0, ...entries.map(({ row, origin }) => ({
      ...row, cells: { ...row.cells, [titleId]: titles.get(origin.id)! },
      updatedAt: new Date(Math.max(stamp, Date.parse(row.updatedAt))).toISOString(), updatedBy: actorId,
    })));
  }

  if (!viewOrder) {
    if (view.rowOrder?.some((id) => ids.has(id))) return;
    return { rows: currentRows, view };
  }
  const originalOrder = view.rowOrder;
  const effectiveCurrent = [...new Set([...(originalOrder ?? []), ...data.rows.map(({ id }) => id)])];
  const order = effectiveCurrent.filter((id) => !ids.has(id));
  const { neighbors: slot, originalLength, appliedFingerprint } = viewOrder;
  const index = insertAtNeighbors(order, slot, atStart);
  if (index < 0 || (undo && !isBetweenNeighbors(effectiveCurrent, rowIds, slot))) return;
  if (undo && originalOrder && await rowMoveRawFingerprint(JSON.stringify(originalOrder)) === appliedFingerprint) {
    const { rowOrder: _previous, ...config } = view;
    return { rows: currentRows, view: { ...config, ...(originalLength !== undefined &&
      { rowOrder: originalOrder.filter((id) => !ids.has(id)).slice(0, originalLength) }) } };
  }
  if (!undo) order.splice(index, 0, ...rowIds);
  return { rows: currentRows, view: { ...view, rowOrder: order } };
}

function isBetweenNeighbors(order: string[], rowIds: string[], { before, after }: RowNeighbors) {
  let previous = before === null ? -1 : order.indexOf(before);
  const end = after === null ? order.length : order.indexOf(after);
  return rowIds.every((id) => {
    const index = order.indexOf(id);
    if (index <= previous || index >= end) return false;
    previous = index;
    return true;
  });
}

export function rowImportImpactBindings(workspaceId: string, snapshot: RowImportSnapshot) {
  const entries = rowImportEntries(snapshot);
  return [workspaceId, snapshot.destination.id,
    JSON.stringify([...new Set(entries.flatMap(({ origin }) => origin.parentId ?? []))]),
    JSON.stringify(entries.map(({ origin }) => origin.id))];
}

export function storeRowImportHistory(db: D1Database, id: string, workspaceId: string, actorId: string,
  snapshot: RowImportSnapshot, token: string) {
  return db.prepare(`WITH RECURSIVE ${rowImportImpactSql}
    INSERT INTO library_row_import_history (id,database_id,page_id,workspace_id,actor_id,snapshot_json,impact_json)
    SELECT ?,?,?,?,?,?,(SELECT signature FROM undo_impact)
    WHERE EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=? )`)
    .bind(...rowImportImpactBindings(workspaceId, snapshot), id, snapshot.destination.id, snapshot.origin.id,
      workspaceId, actorId, JSON.stringify(snapshot), snapshot.destination.id, token);
}

export const rowImportImpactSql = rowMoveUndoImpactSql('pageList');
