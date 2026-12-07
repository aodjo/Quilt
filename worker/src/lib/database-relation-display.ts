import { databaseRowValue } from './database-chart';
import { evaluateDatabase } from './database-formula';
import {
  databaseRelationDisplayPropertyAllowed,
  type DbData, type DbProperty, type DbRelationOption,
} from './database-types';

const calculated = ({ type }: DbProperty) => type === 'formula' || type === 'rollup';

function displayedProperties(property: DbProperty, target: DbData | undefined, isPublic: boolean) {
  const byId = new Map(target?.schema.properties.map((candidate) => [candidate.id, candidate]));
  return property.relation?.displayPropertyIds?.flatMap((id) => {
    const candidate = byId.get(id);
    return candidate && databaseRelationDisplayPropertyAllowed(candidate) && (!isPublic || !calculated(candidate))
      ? [candidate] : [];
  }) ?? [];
}

/** Related sources must already be authorized. Public previews are limited to actually referenced rows. */
export function projectDatabaseRelationDisplay(
  data: DbData,
  related: Record<string, DbData>,
  { isPublic = false, now }: { isPublic?: boolean; now?: Date } = {},
): DbData {
  if (!data.schema.properties.some(({ relation }) => relation?.displayPropertyIds?.length)) return data;
  const options = { ...data.relationOptions };
  const computed = new Map<string, ReturnType<typeof evaluateDatabase>['computed']>();
  const properties = data.schema.properties.map((property) => {
    if (!property.relation?.displayPropertyIds?.length) return property;
    const { databaseId, ...settings } = property.relation;
    const target = related[databaseId];
    const fields = displayedProperties(property, target, isPublic);
    if (target && fields.length && options[property.id]?.length) {
      if (fields.some(calculated) && !computed.has(databaseId))
        computed.set(databaseId, evaluateDatabase(target, related, now).computed);
      const values = computed.get(databaseId);
      const decorated = values ? { ...target, computed: values } : target;
      const archived = new Set(target.archivedRowIds);
      const byRow = new Map(target.rows.map((row) => [row.id, row]));
      const referenced = isPublic ? new Set(data.rows.flatMap((row) => {
        const value = row.cells[property.id];
        return Array.isArray(value) ? value : [];
      })) : undefined;
      options[property.id] = options[property.id].map((option): DbRelationOption => {
        const row = byRow.get(option.id);
        if (!row || archived.has(row.id) || (referenced && !referenced.has(row.id))) return option;
        const displayValues = fields.flatMap((field) => {
          const value = databaseRowValue(decorated, row, field);
          if (value === null || value === '' || (Array.isArray(value) && !value.length)) return [];
          const { id, name, type, numberFormat, rollup } = field;
          const matched = field.options?.filter(({ id }) => Array.isArray(value) ? value.includes(id) : value === id)
            .map(({ id, name, color }) => ({ id, name, color }));
          return [{ property: { id, name, type, ...(matched?.length && { options: matched }),
            ...(numberFormat && { numberFormat }), ...(rollup && { rollup }) }, value }];
        });
        return displayValues.length ? { ...option, displayValues } : option;
      });
    }
    const { displayPropertyIds: _configured, ...relation } = settings;
    return { ...property, relation: { databaseId, ...relation,
      ...(fields.length && { displayPropertyIds: fields.map(({ id }) => id) }) } };
  });
  return { ...data, relationOptions: options, schema: { ...data.schema, properties } };
}

/** Frozen linked views may exclude source rows after a full public snapshot has been computed. */
export function scopeDatabaseRelationDisplayOptions(data: DbData): DbData {
  if (!data.relationOptions || !Object.values(data.relationOptions).some((choices) =>
    choices.some(({ displayValues }) => displayValues?.length))) return data;
  const relationOptions = Object.fromEntries(Object.entries(data.relationOptions).map(([propertyId, options]) => {
    const referenced = new Set(data.rows.flatMap((row) => {
      const value = row.cells[propertyId];
      return Array.isArray(value) ? value : [];
    }));
    return [propertyId, options.map((option) => referenced.has(option.id) || !option.displayValues
      ? option : { id: option.id, title: option.title })];
  }));
  return { ...data, relationOptions };
}
