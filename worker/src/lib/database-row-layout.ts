import type { DbData, DbRow } from './database-types';

export function databaseRowLayoutTabRelation(
  source: Pick<DbData, 'schema'>,
  hostId: string,
  propertyId: string,
) {
  return source.schema.properties.find((property) =>
    property.id === propertyId && property.type === 'relation' && property.relation?.databaseId === hostId);
}

export function databaseRowLayoutTabRows(source: Pick<DbData, 'rows'>, propertyId: string, rowId: string): DbRow[] {
  return source.rows.filter((row) => {
    const value = row.cells[propertyId];
    return Array.isArray(value) && value.includes(rowId);
  });
}

export function databaseRowLayoutTabRowIndex(
  source: Pick<DbData, 'rows'>,
  propertyId: string,
  hostIds: ReadonlySet<string>,
): Map<string, string[]> {
  const rowIndex = new Map<string, string[]>();
  for (const row of source.rows) {
    const value = row.cells[propertyId];
    if (!Array.isArray(value)) continue;
    for (const hostId of new Set(value)) {
      if (typeof hostId !== 'string' || !hostIds.has(hostId)) continue;
      let rows = rowIndex.get(hostId);
      if (!rows) rowIndex.set(hostId, rows = []);
      rows.push(row.id);
    }
  }
  return rowIndex;
}
