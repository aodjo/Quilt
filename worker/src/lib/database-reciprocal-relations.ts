import { normalizeDatabase } from './database';
import type { DbData, DbProperty, DbRow } from './database-types';

export interface ReciprocalRelationDataset {
  previous: DbData;
  data: DbData;
}

export function reconcileReciprocalRelationValues(
  saved: readonly string[], active: ReadonlySet<string>, incoming: ReadonlySet<string>,
) {
  return [...new Set([...saved.filter((id) => !active.has(id) || incoming.has(id)), ...incoming])];
}

export class DatabaseReciprocalRelationConflict extends Error {}

type Endpoint = { databaseId: string; propertyId: string; rowId: string };
type Edge = { source: Endpoint; target: Endpoint; linked: boolean };

const relationIds = ({ cells }: DbRow, propertyId: string) => {
  const value = cells[propertyId];
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
};

const edgeKey = (source: Endpoint, target: Endpoint) =>
  JSON.stringify([JSON.stringify(source), JSON.stringify(target)].sort());

function changedRelations(databaseId: string, { previous, data }: ReciprocalRelationDataset) {
  const pairedProperties = data.schema.properties.filter(({ relation }) => relation?.inversePropertyId && !relation.inverseArchiveId);
  if (!pairedProperties.length) return [];
  const oldRows = new Map(previous.rows.map((row) => [row.id, row]));
  const changes: Edge[] = [];
  for (const { id, relation } of pairedProperties) {
    if (!relation?.inversePropertyId) continue;
    const inverseId = relation.inversePropertyId;
    for (const row of data.rows) {
      const old = oldRows.get(row.id);
      const previousIds = old ? relationIds(old, id) : [];
      const nextIds = relationIds(row, id);
      if (previousIds.length === nextIds.length && previousIds.every((value, index) => value === nextIds[index])) continue;
      const before = new Set(previousIds);
      const after = new Set(nextIds);
      const source = { databaseId, propertyId: id, rowId: row.id };
      const target = (rowId: string) => ({ databaseId: relation.databaseId, propertyId: inverseId, rowId });
      for (const rowId of before) if (!after.has(rowId)) changes.push({ source, target: target(rowId), linked: false });
      for (const rowId of after) if (!before.has(rowId)) changes.push({ source, target: target(rowId), linked: true });
    }
  }
  return changes;
}

export function reciprocalRelationCellsChanged(previous: DbData, data: DbData) {
  return changedRelations('', { previous, data }).length > 0;
}

export function reciprocalRelationSchemaUnchanged(before: DbData, after: DbData) {
  const pairs = (data: DbData) => new Map(data.schema.properties.flatMap(({ id, relation }) =>
    relation?.inversePropertyId ? [[id, JSON.stringify([relation.databaseId, relation.inversePropertyId, relation.inverseArchiveId])]] : []));
  const previous = pairs(before), next = pairs(after);
  return previous.size === next.size && [...previous].every(([id, pair]) => next.get(id) === pair);
}

interface WorkingDatabase {
  snapshot: ReciprocalRelationDataset;
  properties: Map<string, DbProperty>;
  rows: Map<string, DbRow>;
  changed: boolean;
}

/** Apply the staged cell diffs once, in both directions. Row removal keeps restorable links by design. */
export async function planReciprocalRelationEdits(
  seeds: ReadonlyMap<string, ReciprocalRelationDataset>,
  loadTarget: (id: string) => Promise<ReciprocalRelationDataset>,
  actorId: string | undefined,
  now: Date,
  allowDisplacement = true,
) {
  const changes = new Map<string, Edge>();
  for (const [id, dataset] of seeds) for (const edge of changedRelations(id, dataset)) {
    const key = edgeKey(edge.source, edge.target);
    const existing = changes.get(key);
    if (existing && existing.linked !== edge.linked)
      throw new DatabaseReciprocalRelationConflict('The two sides of the relation contain conflicting edits');
    changes.set(key, edge);
  }
  if (!changes.size) return new Map(seeds);
  const stamp = now.toISOString();
  const databases = new Map<string, WorkingDatabase>();
  const get = async (id: string) => {
    const known = databases.get(id);
    if (known) return known;
    const snapshot = seeds.get(id) ?? await loadTarget(id);
    const data = {
      snapshot, changed: false,
      properties: new Map(snapshot.data.schema.properties.map((property) => [property.id, property])),
      rows: new Map(snapshot.data.rows.map((row) => [row.id, row])),
    };
    databases.set(id, data);
    return data;
  };
  const write = (database: WorkingDatabase, endpoint: Endpoint, relatedId: string, linked: boolean) => {
    const row = database.rows.get(endpoint.rowId);
    if (!row) return;
    const values = relationIds(row, endpoint.propertyId);
    if (values.includes(relatedId) === linked) return;
    const next = linked ? [...values, relatedId] : values.filter((id) => id !== relatedId);
    database.rows.set(row.id, { ...row, updatedAt: stamp, updatedBy: actorId,
      cells: { ...row.cells, [endpoint.propertyId]: next } });
    database.changed = true;
  };
  const paired = (source: Endpoint, target: Endpoint, property?: DbProperty) =>
    property?.relation?.databaseId === target.databaseId && property.relation.inversePropertyId === target.propertyId && !property.relation.inverseArchiveId
      && (source.databaseId !== target.databaseId || source.propertyId !== target.propertyId);
  const apply = async ({ source, target, linked }: Edge) => {
    const left = await get(source.databaseId), right = await get(target.databaseId);
    const leftProperty = left.properties.get(source.propertyId), rightProperty = right.properties.get(target.propertyId);
    if (!paired(source, target, leftProperty) || !paired(target, source, rightProperty))
      throw new DatabaseReciprocalRelationConflict('The paired relation changed. Reopen the relation and try again.');
    if (linked) {
      const sourceRow = left.rows.get(source.rowId), targetRow = right.rows.get(target.rowId);
      if (!sourceRow || !targetRow)
        throw new DatabaseReciprocalRelationConflict('A related row is no longer available');
      const enforceLimit = (database: WorkingDatabase, row: DbRow, endpoint: Endpoint, property: DbProperty | undefined,
        otherDatabase: WorkingDatabase, otherEnd: Endpoint) => {
        if (property?.relation?.limit !== 1) return;
        for (const rowId of relationIds(row, endpoint.propertyId)) {
          if (rowId === otherEnd.rowId) continue;
          const displaced = { ...otherEnd, rowId };
          if (!allowDisplacement || changes.get(edgeKey(endpoint, displaced))?.linked)
            throw new DatabaseReciprocalRelationConflict('Choose one page for the restricted two-way relation');
          write(database, endpoint, rowId, false);
          write(otherDatabase, displaced, endpoint.rowId, false);
        }
      };
      enforceLimit(left, sourceRow, source, leftProperty, right, target);
      enforceLimit(right, targetRow, target, rightProperty, left, source);
    }
    write(left, source, target.rowId, linked);
    write(right, target, source.rowId, linked);
  };
  for (const edge of changes.values()) if (!edge.linked) await apply(edge);
  for (const edge of changes.values()) if (edge.linked) await apply(edge);
  const result = new Map(seeds);
  for (const [id, { snapshot, rows, changed }] of databases) {
    result.set(id, { previous: snapshot.previous, data: changed ? normalizeDatabase({
      ...snapshot.data,
      rows: [...rows.values()],
      revision: Math.max(snapshot.data.revision, snapshot.previous.revision + 1),
    }) : { ...snapshot.data } });
  }
  return result;
}
