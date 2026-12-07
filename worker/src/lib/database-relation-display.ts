import { databaseRowValue } from './database-chart';
import { evaluateDatabase } from './database-formula';
import {
  databaseRelationDisplayPropertyAllowed,
  type DbData, type DbProperty, type DbRelationOption,
} from './database-types';

type ReferenceChoice = Pick<DbRelationOption, 'id' | 'title'>;

const calculated = ({ type }: DbProperty) => type === 'formula' || type === 'rollup';
const reference = ({ type }: DbProperty) => type === 'person' || type === 'relation';

function displayPlan(property: DbProperty, target: DbData | undefined, isPublic: boolean) {
  const eligible = target?.schema.properties.filter((field) =>
    field.type === 'title' || databaseRelationDisplayPropertyAllowed(field)) ?? [];
  const byId = new Map(eligible.map((field) => [field.id, field]));
  const title = eligible.find(({ type }) => type === 'title')?.id;
  const { displayPropertyIds = [], displayPropertyOrder = [] } = property.relation!;
  const selected = new Set(displayPropertyIds);
  const ids = new Set([
    ...(title && !displayPropertyOrder.includes(title) ? [title] : []),
    ...displayPropertyOrder,
    ...displayPropertyIds,
  ]);
  const fields = [...ids].flatMap((id) => {
    const field = byId.get(id);
    return field && (id === title || selected.has(id)) && (!isPublic || (!calculated(field) && !reference(field)))
      ? [field] : [];
  });
  // Older orders can omit newly added fields. Keep their saved neighbors and append new hidden fields.
  const order = [...new Set([...ids, ...eligible.map(({ id }) => id)])].filter((id) => byId.has(id));
  return { fields, order };
}

/** Related sources must already be authorized. Public previews are limited to actually referenced rows. */
export function projectDatabaseRelationDisplay(
  data: DbData,
  related: Record<string, DbData>,
  { isPublic = false, includeDisplayOrder = false, sourceId, now, people }: {
    isPublic?: boolean; includeDisplayOrder?: boolean; sourceId?: string; now?: Date; people?: ReferenceChoice[];
  } = {},
): DbData {
  if (!data.schema.properties.some(({ relation }) =>
    relation?.inversePropertyId || relation?.displayPropertyIds?.length || relation?.displayPropertyOrder?.length)) return data;
  const options = { ...data.relationOptions };
  const computed = new Map<string, ReturnType<typeof evaluateDatabase>['computed']>();
  const personNames = new Map(people?.map((choice) => [choice.id, choice]));
  const relationNames = new Map<string, Map<string, ReferenceChoice>>();
  const referenceNames = (field: DbProperty) => {
    if (field.type === 'person') return personNames;
    const id = field.relation?.databaseId;
    if (!id) return;
    const target = related[id];
    if (!target) return;
    const known = relationNames.get(id);
    if (known) return known;
    const title = target.schema.properties.find(({ type }) => type === 'title');
    if (!title) return;
    const archived = new Set(target.archivedRowIds);
    const names = new Map(target.rows.filter(({ id }) => !archived.has(id)).map((row) =>
      [row.id, { id: row.id, title: String(row.cells[title.id] ?? '') }]));
    relationNames.set(id, names);
    return names;
  };
  const properties = data.schema.properties.map((property) => {
    const relation = property.relation;
    if (!relation || (!relation.inversePropertyId && !relation.displayPropertyIds?.length && !relation.displayPropertyOrder?.length))
      return property;
    const { databaseId, inversePropertyId, inverseArchiveId, displayPropertyIds: _enabled, displayPropertyOrder, ...settings } = relation;
    const target = related[databaseId];
    const showInverse = !isPublic && inversePropertyId && target && (inverseArchiveId || target.schema.properties.some((field) =>
      field.id === inversePropertyId && field.relation?.databaseId === sourceId && field.relation?.inversePropertyId === property.id));
    const { fields, order } = displayPlan(property, target, isPublic);
    const visibleIds = fields.filter(({ type }) => type !== 'title').map(({ id }) => id);
    const relatedOptions = options[property.id];
    if (target && visibleIds.length && relatedOptions?.length) {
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
      options[property.id] = relatedOptions.map((option): DbRelationOption => {
        const row = byRow.get(option.id);
        if (!row || archived.has(row.id) || (referenced && !referenced.has(row.id))) return option;
        const displayValues: NonNullable<DbRelationOption['displayValues']> = [];
        let titleIndex = 0;
        for (const field of fields) {
          if (field.type === 'title') {
            titleIndex = displayValues.length;
            continue;
          }
          const value = databaseRowValue(decorated, row, field);
          if (value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
          const { id, name, type, numberFormat, rollup } = field;
          if (reference(field)) {
            const names = referenceNames(field);
            if (!names || !Array.isArray(value)) continue;
            const choices = value.flatMap((id) => typeof id === 'string' ? names.get(id) ?? [] : []);
            if (choices.length) displayValues.push({ property: { id, name, type }, value: choices.map(({ id }) => id), choices });
            continue;
          }
          const matched = field.options?.filter(({ id }) => Array.isArray(value) ? value.includes(id) : value === id)
            .map(({ id, name, color }) => ({ id, name, color }));
          displayValues.push({ property: { id, name, type, ...(matched?.length && { options: matched }),
            ...(numberFormat && { numberFormat }), ...(rollup && { rollup }) }, value });
        }
        return displayValues.length ? { ...option, displayValues, ...(titleIndex > 0 && { titleIndex }) } : option;
      });
    }
    return { ...property, relation: { databaseId, ...settings,
      ...(showInverse && { inversePropertyId }),
      ...(visibleIds.length && { displayPropertyIds: visibleIds }),
      ...(!isPublic && includeDisplayOrder && displayPropertyOrder && order.length && { displayPropertyOrder: order }),
    } };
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
