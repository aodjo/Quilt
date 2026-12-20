import { DatabaseValidationError, databaseRelationLimitsAllowChanges, normalizeDatabase, structureLockedFor } from './database';
import type { DbData, DbPropertyType, DbRow, DbValue, DbView } from './database-types';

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

type RowIdentity = Pick<DbRow, 'id' | 'createdAt'>;

interface ParentChange {
  row: RowIdentity;
  before?: RowIdentity;
  after?: RowIdentity;
}

export interface DatabaseRowHistoryDiff {
  types: Record<string, DbPropertyType>;
  edits: Array<{ id: string; createdAt: string; cells: CellChange[] }>;
  appended: DbRow[];
  previousTail?: string;
  parents?: ParentChange[];
  viewOrder?: {
    id: string;
    linked?: true;
    type?: 'board';
    before: Pick<DbView, 'rowOrder' | 'sorts'>;
    after: Pick<DbView, 'rowOrder' | 'sorts'>;
  };
}

const sameValue = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

const viewOrder = ({ rowOrder, sorts }: DbView) => ({ rowOrder, sorts });

export function databaseViewOrderHistoryDiff(before: DbView, after: DbView, linked = false): DatabaseRowHistoryDiff {
  const previous = viewOrder(before), next = viewOrder(after);
  return {
    types: {}, edits: [], appended: [],
    ...(!sameValue(previous, next) && {
      viewOrder: {
        id: before.id,
        ...(linked && { linked: true as const }),
        ...(before.type === 'board' && { type: 'board' as const }),
        before: previous,
        after: next,
      },
    }),
  };
}

export function databaseBoardMoveHistoryDiff(before: DbData, after: DbData, previousView: DbView, nextView: DbView, linked = false): DatabaseRowHistoryDiff {
  const { viewOrder } = databaseViewOrderHistoryDiff(previousView, nextView, linked);
  return { ...databaseRowHistoryDiff(before, after), ...(viewOrder && { viewOrder }) };
}

const rowIdentity = ({ id, createdAt }: DbRow): RowIdentity => ({ id, createdAt });

export function databaseRowParentHistoryDiff(before: DbData, after: DbData): DatabaseRowHistoryDiff | undefined {
  const originals = new Map(before.rows.map((row) => [row.id, row]));
  const parents = after.rows.flatMap((row) => {
    const previous = originals.get(row.id);
    if (!previous || previous.parentRowId === row.parentRowId) return [];
    const previousParent = previous.parentRowId ? originals.get(previous.parentRowId) : undefined;
    const nextParent = row.parentRowId ? originals.get(row.parentRowId) : undefined;
    return [{
      row: rowIdentity(row),
      before: previousParent && rowIdentity(previousParent),
      after: nextParent && rowIdentity(nextParent),
    }];
  });
  return parents.length ? { types: {}, edits: [], appended: [], parents } : undefined;
}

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
  let views = data.views;
  if (diff.viewOrder) {
    const change = diff.viewOrder;
    const view = views.find(({ id }) => id === change.id);
    const expected = undo ? change.after : change.before;
    if (!view || view.type !== (change.type ?? 'table') || !sameValue(viewOrder(view), expected) || structureLockedFor(data, actorId))
      throw new DatabaseRowHistoryConflictError();
    const next = undo ? change.before : change.after;
    views = views.map((entry) => entry.id === view.id ? { ...entry, rowOrder: next.rowOrder, sorts: next.sorts } : entry);
  }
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
  if (diff.parents?.length) {
    if (!data.subItemsEnabled) conflict();
    const parentExists = (parent?: RowIdentity) => !parent || current.get(parent.id)?.createdAt === parent.createdAt;
    for (const change of diff.parents) {
      const row = updated.get(change.row.id) ?? current.get(change.row.id);
      const expected = undo ? change.after : change.before, target = undo ? change.before : change.after;
      if (!row || row.createdAt !== change.row.createdAt || row.parentRowId !== expected?.id ||
          !parentExists(expected) || !parentExists(target)) throw new DatabaseRowHistoryConflictError();
      updated.set(row.id, { ...row, parentRowId: target?.id, updatedAt: stamp, updatedBy: actorId });
    }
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
  if (!diff.edits.length && !diff.appended.length && !diff.viewOrder && !diff.parents?.length) return data;
  try {
    const next = normalizeDatabase({ ...data, rows, views, revision: data.revision + 1 });
    if (!databaseRelationLimitsAllowChanges(data, next)) conflict();
    return next;
  } catch (error) {
    if (error instanceof DatabaseValidationError) throw new DatabaseRowHistoryConflictError();
    throw error;
  }
}
