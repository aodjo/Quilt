import type { DbData, DbRow } from './database-types';

/** A missing row in a readable database can be hidden without erasing its stored relation. */
export function projectMissingDatabaseRelationRows(
  data: DbData, related: Record<string, DbData>, { isPublic = false }: { isPublic?: boolean } = {},
): DbData {
  if (!data.schema.properties.some(({ relation }) => relation)) return data;
  const knownRows = new Map<string, Set<string>>();
  const missingByProperty = new Map<string, Set<string>>();
  const records = [...data.rows, ...(data.templates ?? [])];
  const properties = data.schema.properties.map((property) => {
    if (!property.relation) return property;
    const { hiddenRowIds: previousProjection, ...relation } = property.relation;
    const target = related[relation.databaseId];
    if (!target) return previousProjection ? { ...property, relation } : property;
    let known = knownRows.get(relation.databaseId);
    if (!known) {
      known = new Set(target.rows.map(({ id }) => id));
      knownRows.set(relation.databaseId, known);
    }
    const missing = new Set<string>();
    for (const { cells } of records) {
      const selected = cells[property.id];
      if (!Array.isArray(selected)) continue;
      for (const id of selected) if (typeof id === 'string' && !known.has(id)) missing.add(id);
    }
    if (missing.size) missingByProperty.set(property.id, missing);
    if (!previousProjection && (!missing.size || isPublic)) return property;
    return { ...property, relation: { ...relation, ...(!isPublic && missing.size && { hiddenRowIds: [...missing] }) } };
  });
  if (!missingByProperty.size && !properties.some((property, index) => property !== data.schema.properties[index]))
    return data;
  const prune = <T extends Pick<DbRow, 'cells'>>(record: T) => {
    let cells = record.cells;
    for (const [propertyId, missing] of missingByProperty) {
      const values = cells[propertyId];
      if (!Array.isArray(values) || !values.some((id) => typeof id === 'string' && missing.has(id))) continue;
      cells = { ...cells, [propertyId]: values.filter((id) => typeof id === 'string' && !missing.has(id)) };
    }
    return cells === record.cells ? record : { ...record, cells };
  };
  return { ...data, schema: { ...data.schema, properties }, ...(isPublic && missingByProperty.size && {
    rows: data.rows.map(prune), ...(data.templates && { templates: data.templates.map(prune) }),
  }) };
}
