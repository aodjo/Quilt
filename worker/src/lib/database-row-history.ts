import { DatabaseValidationError, normalizeDatabase } from './database';
import type { DbData, DbPropertyType, DbRow, DbValue } from './database-types';

export class DatabaseRowHistoryConflictError extends Error {
  constructor() {
    super('The affected cells or rows changed after this edit');
  }
}

interface CellChange {
  propertyId: string;
  before?: DbValue;
  after?: DbValue;
}

export interface DatabaseRowHistoryDiff {
  types: Record<string, DbPropertyType>;
  edits: Array<{ id: string; createdAt: string; cells: CellChange[] }>;
  appended: DbRow[];
  previousTail?: string;
}

const sameValue = (left: DbValue | undefined, right: DbValue | undefined) =>
  JSON.stringify(left) === JSON.stringify(right);

export function databaseRowHistoryDiff(before: DbData, after: DbData): DatabaseRowHistoryDiff {
  const originals = new Map(before.rows.map((row) => [row.id, row]));
  const propertyIds = new Set<string>();
  const edits: DatabaseRowHistoryDiff['edits'] = [], appended: DbRow[] = [];
  for (const row of after.rows) {
    const previous = originals.get(row.id);
    if (!previous) {
      for (const id of Object.keys(row.cells)) propertyIds.add(id);
      appended.push(row);
      continue;
    }
    const cells: CellChange[] = [];
    for (const propertyId of new Set([...Object.keys(previous.cells), ...Object.keys(row.cells)])) {
      const before = previous.cells[propertyId], after = row.cells[propertyId];
      if (sameValue(before, after)) continue;
      propertyIds.add(propertyId);
      cells.push({ propertyId, before, after });
    }
    if (cells.length) edits.push({ id: row.id, createdAt: row.createdAt, cells });
  }
  const types = Object.fromEntries(after.schema.properties.filter(({ id }) => propertyIds.has(id))
    .map(({ id, type }) => [id, type]));
  return { types, edits, appended, ...(appended.length && { previousTail: before.rows.at(-1)?.id }) };
}

function appendedRowIsUnchanged(row: DbRow, original: DbRow) {
  return !row.pageId && !row.templateRequestHash && row.createdAt === original.createdAt &&
    row.createdBy === original.createdBy && row.updatedBy === original.updatedBy && row.parentRowId === original.parentRowId &&
    row.pageFullWidth === original.pageFullWidth && sameValue(row.dependsOn, original.dependsOn) &&
    Object.keys(row.cells).length === Object.keys(original.cells).length &&
    Object.entries(original.cells).every(([id, value]) => sameValue(row.cells[id], value));
}

export function applyDatabaseRowHistory(
  data: DbData, databaseId: string, diff: DatabaseRowHistoryDiff,
  direction: 'undo' | 'redo', actorId: string, now = new Date(),
): DbData {
  const undo = direction === 'undo';
  const conflict = () => { throw new DatabaseRowHistoryConflictError(); };
  const properties = new Map(data.schema.properties.map(({ id, type }) => [id, type]));
  for (const [id, type] of Object.entries(diff.types)) if (properties.get(id) !== type) conflict();
  const current = new Map(data.rows.map((row) => [row.id, row]));
  const updated = new Map<string, DbRow>();
  const stamp = now.toISOString();
  for (const edit of diff.edits) {
    const row = current.get(edit.id);
    if (!row || row.createdAt !== edit.createdAt) throw new DatabaseRowHistoryConflictError();
    const cells = { ...row.cells };
    for (const { propertyId, before, after } of edit.cells) {
      const expected = undo ? after : before, target = undo ? before : after;
      if (!sameValue(cells[propertyId], expected)) conflict();
      if (target === undefined) delete cells[propertyId];
      else cells[propertyId] = target;
    }
    updated.set(row.id, { ...row, cells, updatedAt: stamp, updatedBy: actorId });
  }
  let rows = data.rows.map((row) => updated.get(row.id) ?? row);
  if (diff.appended.length && undo) {
    const removedIds = new Set(diff.appended.map(({ id }) => id));
    for (const original of diff.appended) {
      const row = current.get(original.id);
      if (!row || !appendedRowIsUnchanged(row, original)) conflict();
    }
    rows = rows.filter(({ id }) => !removedIds.has(id));
    const selfRelations = data.schema.properties.filter(({ relation }) => relation?.databaseId === databaseId);
    if (rows.some((row) => (row.parentRowId && removedIds.has(row.parentRowId)) ||
      row.dependsOn?.some((id) => removedIds.has(id)) || selfRelations.some(({ id }) => {
        const values = row.cells[id];
        return Array.isArray(values) && values.some((value) => typeof value === 'string' && removedIds.has(value));
      }))) conflict();
  } else if (diff.appended.length) {
    if (diff.appended.some(({ id }) => current.has(id)) || rows.length + diff.appended.length > 10000) conflict();
    const predecessor = diff.previousTail === undefined ? -1 : rows.findIndex(({ id }) => id === diff.previousTail);
    const index = diff.previousTail !== undefined && predecessor < 0 ? rows.length : predecessor + 1;
    rows.splice(index, 0, ...diff.appended.map((row) => ({ ...row, updatedAt: stamp, updatedBy: actorId })));
  }
  if (!diff.edits.length && !diff.appended.length) return data;
  try {
    return normalizeDatabase({ ...data, rows, revision: data.revision + 1 });
  } catch (error) {
    if (error instanceof DatabaseValidationError) throw new DatabaseRowHistoryConflictError();
    throw error;
  }
}
