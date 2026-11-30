import type {
  DbAggregation,
  DbViewAggregation,
  DbColor,
  DbData,
  DbFilter,
  DbMutation,
  DbOption,
  DbProperty,
  DbPropertyType,
  DbRow,
  DbValue,
  DbView,
} from './database-types';
import { validateFormula } from './database-formula';

export class DatabaseValidationError extends Error {}
const fail = (message: string): never => {
  throw new DatabaseValidationError(message);
};
const object = (value: unknown, name: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(`Invalid ${name}`);
const array = (value: unknown, name: string): unknown[] =>
  Array.isArray(value) ? value : fail(`Invalid ${name}`);
const text = (value: unknown, name: string, maximum = 20000): string =>
  typeof value === 'string' && value.length <= maximum ? value : fail(`Invalid ${name}`);
const id = (value: unknown): string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9_-]{1,120}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value) &&
  !Object.hasOwn(Object.prototype, value)
    ? value
    : fail('Invalid identifier');
const unique = (values: string[], name: string) => {
  if (new Set(values).size !== values.length) fail(`Duplicate ${name}`);
  return values;
};
const TYPES: DbPropertyType[] = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone_number',
  'person',
  'file',
  'formula',
  'relation',
  'rollup',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
];
const COLORS: DbColor[] = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
];
const AGGREGATIONS: DbAggregation[] = [
  'show_original',
  'unique',
  'count',
  'count_values',
  'sum',
  'average',
  'min',
  'max',
  'percent_checked',
  'earliest_date',
  'latest_date',
];
const VIEW_AGGREGATIONS: DbViewAggregation[] = [
  ...AGGREGATIONS,
  'count_unique',
  'count_empty',
  'count_not_empty',
  'percent_empty',
  'percent_not_empty',
];
const DERIVED = new Set<DbPropertyType>([
  'formula',
  'rollup',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const OPTION_TYPES = new Set<DbPropertyType>(['select', 'multi_select', 'status']);
function stableOption(propertyId: string, name: string): string {
  let hash = 2166136261;
  const source = `${propertyId}:${name}`;
  for (let index = 0; index < source.length; index++)
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  return `option_${(hash >>> 0).toString(36)}`;
}
function option(raw: unknown, propertyId: string): DbOption {
  if (typeof raw === 'string')
    return {
      id: stableOption(propertyId, raw),
      name: text(raw, 'option name', 200),
      color: 'gray',
    };
  const value = object(raw, 'option');
  const color = value.color ?? 'gray';
  if (!COLORS.includes(color as DbColor)) fail('Invalid option color');
  return { id: id(value.id), name: text(value.name, 'option name', 200), color: color as DbColor };
}
function property(raw: unknown): DbProperty {
  const value = object(raw, 'property'),
    propertyId = id(value.id),
    type = value.type as DbPropertyType;
  if (!TYPES.includes(type)) fail('Unsupported property type');
  const name = text(value.name, 'property name', 200);
  if (!name.trim()) fail('Property names cannot be empty');
  const result: DbProperty = { id: propertyId, name, type };
  if (value.description !== undefined)
    result.description = text(value.description, 'property description', 2000);
  if (value.icon !== undefined) result.icon = text(value.icon, 'property icon', 64);
  if (OPTION_TYPES.has(type)) {
    result.options = (value.options === undefined ? [] : array(value.options, 'options')).map(
      (entry) => option(entry, propertyId),
    );
    unique(
      result.options.map((entry) => entry.id),
      'option identifiers',
    );
    unique(
      result.options.map((entry) => entry.name),
      'option names',
    );
    if (result.options.length > 200) fail('Too many options');
  }
  if (type === 'formula') {
    result.formula = text(value.formula ?? '', 'formula', 4000);
    const error = validateFormula(result.formula);
    if (error) fail(error);
  }
  if (type === 'relation') {
    const relation = object(value.relation, 'relation');
    result.relation = { databaseId: id(relation.databaseId) };
  }
  if (type === 'rollup') {
    const rollup = object(value.rollup, 'rollup');
    if (!AGGREGATIONS.includes(rollup.aggregation as DbAggregation))
      fail('Invalid rollup aggregation');
    result.rollup = {
      relationPropertyId: id(rollup.relationPropertyId),
      propertyId: id(rollup.propertyId),
      aggregation: rollup.aggregation as DbAggregation,
    };
  }
  if (type === 'number' && value.numberFormat !== undefined) {
    if (!['number', 'percent', 'currency'].includes(String(value.numberFormat)))
      fail('Invalid number format');
    result.numberFormat = value.numberFormat as DbProperty['numberFormat'];
  }
  return result;
}
function scalar(value: unknown): DbValue {
  if (
    value === null ||
    (typeof value === 'string' && value.length <= 20000) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  )
    return value as DbValue;
  if (
    Array.isArray(value) &&
    value.length <= 500 &&
    value.every(
      (entry) =>
        entry === null ||
        (typeof entry === 'string' && entry.length <= 20000) ||
        (typeof entry === 'number' && Number.isFinite(entry)) ||
        typeof entry === 'boolean',
    )
  )
    return value as DbValue;
  return fail('Invalid cell value');
}
function strings(value: unknown): string[] {
  return unique(
    array(value, 'cell values').map((entry) => text(entry, 'cell value', 2000)),
    'cell values',
  );
}
function cell(prop: DbProperty, raw: unknown, legacy = false): DbValue | undefined {
  if (DERIVED.has(prop.type)) {
    if (raw !== undefined && raw !== null && raw !== '')
      fail('Computed properties cannot contain stored values');
    return undefined;
  }
  if (raw === undefined || raw === null || raw === '')
    return prop.type === 'checkbox'
      ? false
      : ['multi_select', 'person', 'file', 'relation'].includes(prop.type)
        ? []
        : null;
  if (OPTION_TYPES.has(prop.type)) {
    const resolve = (value: unknown) => {
      const requested = text(value, 'selected option', 200);
      let found = prop.options!.find(
        (entry) => entry.id === requested || (legacy && entry.name === requested),
      );
      if (!found && legacy) {
        found = option(requested, prop.id);
        prop.options!.push(found);
      }
      return found?.id ?? fail('Unknown selected option');
    };
    return prop.type === 'multi_select'
      ? unique(array(raw, 'selected options').map(resolve), 'selected options')
      : resolve(raw);
  }
  if (prop.type === 'number')
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : fail('Numbers must be finite');
  if (prop.type === 'checkbox')
    return typeof raw === 'boolean' ? raw : fail('Checkbox values must be boolean');
  if (prop.type === 'person' || prop.type === 'relation') return strings(raw).map(id);
  if (prop.type === 'file') {
    const values = typeof raw === 'string' ? [raw] : strings(raw);
    for (const value of values)
      if (!/^\/uploads\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(value) && !/^https?:\/\//i.test(value))
        fail('Invalid file URL');
    return values;
  }
  const value = text(raw, 'cell text', prop.type === 'title' ? 1000 : 20000);
  if (
    prop.type === 'date' &&
    (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) ||
      !Number.isFinite(Date.parse(value)) ||
      (value.length === 10 && new Date(value).toISOString().slice(0, 10) !== value))
  )
    fail('Invalid date');
  if (prop.type === 'url' && !/^https?:\/\//i.test(value)) fail('Invalid URL');
  if (prop.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) fail('Invalid email');
  return value;
}
function timestamp(value: unknown, fallback: string): string {
  return value === undefined
    ? fallback
    : typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? value
      : fail('Invalid timestamp');
}
function normalizeRow(raw: unknown, properties: DbProperty[], legacy: boolean): DbRow {
  const value = object(raw, 'row'),
    cells = object(value.cells ?? {}, 'cells'),
    result: DbRow = {
      id: id(value.id),
      cells: {},
      createdAt: timestamp(value.createdAt, new Date(0).toISOString()),
      updatedAt: '',
    };
  result.updatedAt = timestamp(value.updatedAt, result.createdAt);
  const byId = new Map(properties.map((prop) => [prop.id, prop]));
  for (const [key, rawCell] of Object.entries(cells)) {
    const prop = byId.get(key) ?? fail('Unknown property');
    const normalized = cell(prop, rawCell, legacy);
    if (normalized !== undefined) result.cells[key] = normalized;
  }
  if (value.createdBy !== undefined) result.createdBy = id(value.createdBy);
  if (value.updatedBy !== undefined) result.updatedBy = id(value.updatedBy);
  if (value.pageId !== undefined) result.pageId = id(value.pageId);
  return result;
}
function view(raw: unknown, properties: DbProperty[]): DbView {
  const value = object(raw, 'view'),
    propertyIds = properties.map((prop) => prop.id),
    allowed = new Set(propertyIds);
  const requireProperty = (raw: unknown) => {
    const value = id(raw);
    if (!allowed.has(value)) fail('Unknown view property');
    return value;
  };
  const type = value.type ?? 'table';
  if (!['table', 'board', 'gallery', 'list', 'calendar'].includes(String(type)))
    fail('Unsupported view type');
  const filters = (value.filters === undefined ? [] : array(value.filters, 'filters')).map(
    (raw) => {
      const entry = object(raw, 'filter');
      if (
        ![
          'contains',
          'not_contains',
          'starts_with',
          'ends_with',
          'equals',
          'not_equals',
          'is_empty',
          'is_not_empty',
          'gt',
          'gte',
          'lt',
          'lte',
          'before',
          'after',
          'is_checked',
          'is_unchecked',
        ].includes(String(entry.operator))
      )
        fail('Invalid filter operator');
      const result: DbFilter = {
        id: id(entry.id),
        propertyId: requireProperty(entry.propertyId),
        operator: entry.operator as DbFilter['operator'],
      };
      if (entry.value !== undefined) result.value = scalar(entry.value);
      return result;
    },
  );
  unique(
    filters.map((filter) => filter.id),
    'filter identifiers',
  );
  const sorts = (value.sorts === undefined ? [] : array(value.sorts, 'sorts')).map((raw) => {
    const entry = object(raw, 'sort');
    if (!['asc', 'desc'].includes(String(entry.direction))) fail('Invalid sort direction');
    return {
      propertyId: requireProperty(entry.propertyId),
      direction: entry.direction as 'asc' | 'desc',
    };
  });
  unique(
    sorts.map((sort) => sort.propertyId),
    'sort properties',
  );
  const hiddenProperties = unique(
    (value.hiddenProperties === undefined
      ? []
      : array(value.hiddenProperties, 'hidden properties')
    ).map(requireProperty),
    'hidden properties',
  );
  const order = unique(
    (value.propertyOrder === undefined
      ? propertyIds
      : array(value.propertyOrder, 'property order')
    ).map(requireProperty),
    'property order',
  );
  const widths: Record<string, number> = {};
  for (const [key, width] of Object.entries(object(value.widths ?? {}, 'column widths'))) {
    requireProperty(key);
    if (typeof width !== 'number' || !Number.isFinite(width) || width < 60 || width > 1600)
      fail('Invalid column width');
    widths[key] = width as number;
  }
  const result: DbView = {
    id: id(value.id),
    name: text(value.name, 'view name', 100),
    type: type as DbView['type'],
    filters,
    filterMode: value.filterMode === undefined ? 'and' : (value.filterMode as 'and' | 'or'),
    sorts,
    hiddenProperties,
    propertyOrder: [...order, ...propertyIds.filter((key) => !order.includes(key))],
    widths,
  };
  if (
    !result.name.trim() ||
    !['and', 'or'].includes(result.filterMode) ||
    filters.length > 50 ||
    sorts.length > 20
  )
    fail('Invalid view');
  if (value.groupBy !== undefined && value.groupBy !== '')
    result.groupBy = requireProperty(value.groupBy);
  if (value.showPageIcons !== undefined) {
    if (typeof value.showPageIcons !== 'boolean') fail('Invalid page icon setting');
    result.showPageIcons = value.showPageIcons as boolean;
  }
  if (value.wrappedProperties !== undefined)
    result.wrappedProperties = unique(
      array(value.wrappedProperties, 'wrapped properties').map(requireProperty),
      'wrapped properties',
    );
  if (value.frozenThrough !== undefined && value.frozenThrough !== '')
    result.frozenThrough = requireProperty(value.frozenThrough);
  if (value.dateProperty !== undefined && value.dateProperty !== '') {
    result.dateProperty = requireProperty(value.dateProperty);
    if (
      !['date', 'created_time', 'last_edited_time'].includes(
        properties.find((prop) => prop.id === result.dateProperty)!.type,
      )
    )
      fail('Calendar requires a date property');
  }
  if (value.aggregations !== undefined) {
    result.aggregations = {};
    for (const [key, aggregation] of Object.entries(object(value.aggregations, 'aggregations'))) {
      requireProperty(key);
      if (!VIEW_AGGREGATIONS.includes(aggregation as DbViewAggregation))
        fail('Invalid aggregation');
      result.aggregations[key] = aggregation as DbViewAggregation;
    }
  }
  if (value.compactCounts !== undefined)
    result.compactCounts = unique(
      array(value.compactCounts, 'compact count properties').map(requireProperty),
      'compact count properties',
    );
  return result;
}

/** Losslessly adapts the original JSON schema without rewriting stored bytes. */
export function normalizeDatabase(raw: unknown): DbData {
  const value = object(raw, 'database');
  if (value.version !== undefined && value.version !== 2) fail('Unsupported database version');
  const legacy = value.version === undefined;
  const properties = array(object(value.schema, 'schema').properties, 'properties').map(property);
  if (
    !properties.length ||
    properties.length > 100 ||
    properties.filter((prop) => prop.type === 'title').length !== 1
  )
    fail('A database must have exactly one title property');
  unique(
    properties.map((prop) => prop.id),
    'property identifiers',
  );
  for (const prop of properties)
    if (
      prop.rollup &&
      properties.find((entry) => entry.id === prop.rollup!.relationPropertyId)?.type !== 'relation'
    )
      fail('Rollup requires a relation property');
  const rows = array(value.rows, 'rows').map((row) => normalizeRow(row, properties, legacy));
  if (rows.length > 10000) fail('Too many rows');
  unique(
    rows.map((row) => row.id),
    'row identifiers',
  );
  unique(
    rows.flatMap((row) => (row.pageId ? [row.pageId] : [])),
    'row page references',
  );
  const defaultView = { id: 'default', name: 'Table', type: 'table' };
  const views = (value.views === undefined ? [defaultView] : array(value.views, 'views')).map(
    (entry) => view(entry, properties),
  );
  if (!views.length || views.length > 30) fail('Invalid view count');
  unique(
    views.map((entry) => entry.id),
    'view identifiers',
  );
  const revision = value.revision === undefined ? 0 : value.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
    fail('Invalid database revision');
  const defaultViewId = value.defaultViewId === undefined ? views[0]!.id : id(value.defaultViewId);
  if (!views.some((entry) => entry.id === defaultViewId)) fail('Unknown default view');
  return {
    version: 2,
    revision: revision as number,
    title: text(value.title === undefined ? '' : value.title, 'database title', 1000),
    schema: { properties },
    rows,
    views,
    defaultViewId,
  };
}
function convertValue(
  old: DbProperty,
  next: DbProperty,
  value: DbValue | undefined,
): DbValue | undefined {
  if (value === undefined || value === null || value === '') return cell(next, null);
  if (DERIVED.has(next.type)) return undefined;
  if (old.type === next.type && OPTION_TYPES.has(next.type)) {
    const valid = new Set(next.options!.map((option) => option.id));
    return Array.isArray(value)
      ? value.filter((entry) => typeof entry === 'string' && valid.has(entry))
      : typeof value === 'string' && valid.has(value)
        ? value
        : null;
  }
  const labels = (entry: unknown) =>
    old.options?.find((option) => option.id === entry)?.name ?? String(entry);
  if (['text', 'title', 'url', 'email', 'phone_number', 'date'].includes(next.type))
    return cell(next, Array.isArray(value) ? value.map(labels).join(', ') : labels(value));
  if (next.type === 'number') {
    const number = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(number)) fail('This value cannot be converted to a number');
    return number;
  }
  if (next.type === 'checkbox') {
    if (value === true || value === false) return value;
    if (value === 'true' || value === 'false') return value === 'true';
    fail('This value cannot be converted to a checkbox');
  }
  if (OPTION_TYPES.has(next.type)) {
    const entries = (Array.isArray(value) ? value : [value]).map(labels);
    for (const label of entries)
      if (!next.options!.some((option) => option.name === label))
        next.options!.push(option(label, next.id));
    const selected = entries.map(
      (label) => next.options!.find((option) => option.name === label)!.id,
    );
    if (next.type !== 'multi_select' && selected.length > 1)
      fail('Multiple selections cannot be converted without losing values');
    return cell(next, next.type === 'multi_select' ? selected : (selected[0] ?? null));
  }
  return cell(next, value);
}

/** Granular replay against the latest revision; also used for client optimism. */
export function applyDatabaseMutation(
  raw: DbData,
  rawAction: DbMutation,
  actorId?: string,
  now = new Date(),
): DbData {
  const data = normalizeDatabase(raw),
    action = object(rawAction, 'mutation') as unknown as DbMutation;
  const stamp = now.toISOString();
  if (actorId !== undefined) id(actorId);
  const findRow = (rowId: string) =>
    data.rows.find((row) => row.id === id(rowId)) ?? fail('Row not found');
  const findProperty = (propertyId: string) =>
    data.schema.properties.find((prop) => prop.id === id(propertyId)) ?? fail('Property not found');
  switch (action.type) {
    case 'row.add': {
      const row = normalizeRow(action.row, data.schema.properties, false);
      if (row.pageId) fail('Row pages are assigned by the server');
      const existing = data.rows.find((entry) => entry.id === row.id);
      if (existing) {
        if (JSON.stringify(existing.cells) === JSON.stringify(row.cells)) return data;
        fail('Row already exists');
      }
      row.createdAt = stamp;
      row.updatedAt = stamp;
      if (actorId) row.createdBy = row.updatedBy = actorId;
      data.rows.push(row);
      break;
    }
    case 'row.update': {
      const row = findRow(action.id),
        cells = object(action.cells, 'cells');
      let changed = false;
      for (const [key, value] of Object.entries(cells)) {
        const prop = findProperty(key);
        if (DERIVED.has(prop.type)) fail('Computed properties are read-only');
        const normalized = cell(prop, value)!;
        changed ||= JSON.stringify(row.cells[key]) !== JSON.stringify(normalized);
        row.cells[key] = normalized;
      }
      if (!changed) return data;
      row.updatedAt = stamp;
      if (actorId) row.updatedBy = actorId;
      break;
    }
    case 'row.fillTitle': {
      const row = findRow(action.id),
        title = data.schema.properties.find((prop) => prop.type === 'title')!;
      if (String(row.cells[title.id] ?? '').trim()) return data;
      const value = text(action.title, 'cell text', 1000).trim();
      if (!value) return data;
      row.cells[title.id] = value;
      row.updatedAt = stamp;
      if (actorId) row.updatedBy = actorId;
      break;
    }
    case 'row.delete':
      id(action.id);
      if (!data.rows.some((row) => row.id === action.id)) return data;
      data.rows = data.rows.filter((row) => row.id !== action.id);
      break;
    case 'row.duplicate': {
      const row = findRow(action.id),
        newId = id(action.newId);
      const existing = data.rows.find((entry) => entry.id === newId);
      if (existing) {
        if (JSON.stringify(existing.cells) === JSON.stringify(row.cells)) return data;
        fail('Row already exists');
      }
      const duplicate: DbRow = {
        id: newId,
        cells: JSON.parse(JSON.stringify(row.cells)),
        createdAt: stamp,
        updatedAt: stamp,
      };
      if (actorId) duplicate.createdBy = duplicate.updatedBy = actorId;
      data.rows.splice(data.rows.indexOf(row) + 1, 0, duplicate);
      break;
    }
    case 'row.move': {
      const row = findRow(action.id);
      if (action.beforeId === row.id) break;
      if (action.beforeId !== null) findRow(action.beforeId);
      data.rows = data.rows.filter((entry) => entry.id !== row.id);
      const position =
        action.beforeId === null
          ? data.rows.length
          : data.rows.findIndex((entry) => entry.id === action.beforeId);
      data.rows.splice(position, 0, row);
      break;
    }
    case 'property.add': {
      const prop = property(action.property),
        existing = data.schema.properties.find((entry) => entry.id === prop.id);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(prop)) return data;
        fail('Property already exists with a different definition');
      }
      if (prop.type === 'title') fail('Title is immutable');
      if (action.placement !== undefined) {
        const placement = object(action.placement, 'property placement');
        const target =
          data.views.find((view) => view.id === id(placement.viewId)) ?? fail('View not found');
        const anchor = target.propertyOrder.indexOf(findProperty(id(placement.anchorId)).id);
        if (anchor < 0 || (placement.side !== 'left' && placement.side !== 'right'))
          fail('Invalid property placement');
        target.propertyOrder.splice(anchor + (placement.side === 'right' ? 1 : 0), 0, prop.id);
      }
      data.schema.properties.push(prop);
      break;
    }
    case 'property.option.add': {
      const prop = findProperty(action.id);
      if (!OPTION_TYPES.has(prop.type)) fail('This property does not support options');
      const value = object(action.option, 'option');
      if (!COLORS.includes(value.color as DbColor)) fail('Invalid option color');
      const added = option(value, prop.id);
      if (!added.name.trim()) fail('Option names cannot be empty');
      const existing = prop.options!.find((entry) => entry.id === added.id);
      if (existing) {
        if (existing.name === added.name && existing.color === added.color) return data;
        fail('Option already exists with a different definition');
      }
      // Two editors can create the same label with independently generated IDs.
      // Keep the durable identity so the caller can select it from this response.
      if (prop.options!.some((entry) => entry.name === added.name)) return data;
      if (prop.options!.length >= 200) fail('Too many options');
      prop.options!.push(added);
      break;
    }
    case 'property.update': {
      const old = findProperty(action.id),
        patch = object(action.patch, 'property patch');
      if (patch.id !== undefined && patch.id !== old.id) fail('Property identifiers are immutable');
      const next = property({ ...old, ...patch, id: old.id });
      if (
        (old.type === 'title' && next.type !== 'title') ||
        (old.type !== 'title' && next.type === 'title')
      )
        fail('Title type is immutable');
      for (const row of data.rows) {
        const converted = convertValue(old, next, row.cells[old.id]);
        if (converted === undefined) delete row.cells[old.id];
        else row.cells[old.id] = converted;
      }
      data.schema.properties[data.schema.properties.indexOf(old)] = next;
      break;
    }
    case 'property.delete': {
      id(action.id);
      const prop = data.schema.properties.find((entry) => entry.id === action.id);
      if (!prop) return data;
      if (prop.type === 'title') fail('The title property cannot be deleted');
      if (data.schema.properties.some((entry) => entry.rollup?.relationPropertyId === prop.id))
        fail('Remove dependent rollups first');
      data.schema.properties = data.schema.properties.filter((entry) => entry.id !== prop.id);
      for (const row of data.rows) delete row.cells[prop.id];
      for (const view of data.views) {
        view.filters = view.filters.filter((filter) => filter.propertyId !== prop.id);
        view.sorts = view.sorts.filter((sort) => sort.propertyId !== prop.id);
        view.hiddenProperties = view.hiddenProperties.filter((key) => key !== prop.id);
        view.propertyOrder = view.propertyOrder.filter((key) => key !== prop.id);
        delete view.widths[prop.id];
        if (view.aggregations) delete view.aggregations[prop.id];
        if (view.compactCounts)
          view.compactCounts = view.compactCounts.filter((key) => key !== prop.id);
        if (view.wrappedProperties)
          view.wrappedProperties = view.wrappedProperties.filter((key) => key !== prop.id);
        if (view.frozenThrough === prop.id) delete view.frozenThrough;
        if (view.groupBy === prop.id) delete view.groupBy;
        if (view.dateProperty === prop.id) delete view.dateProperty;
      }
      break;
    }
    case 'property.reorder': {
      const ids = unique(array(action.ids, 'property order').map(id), 'property order');
      if (ids.length !== data.schema.properties.length)
        fail('Property order must include every property');
      data.schema.properties = ids.map(findProperty);
      break;
    }
    case 'view.add': {
      const entry = view(action.view, data.schema.properties),
        existing = data.views.find((view) => view.id === entry.id);
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(entry)) return data;
        fail('View already exists with a different definition');
      }
      data.views.push(entry);
      break;
    }
    case 'view.update': {
      const old = data.views.find((view) => view.id === id(action.id)) ?? fail('View not found'),
        patch = object(action.patch, 'view patch');
      if (patch.id !== undefined && patch.id !== old.id) fail('View identifiers are immutable');
      data.views[data.views.indexOf(old)] = view(
        { ...old, ...patch, id: old.id },
        data.schema.properties,
      );
      break;
    }
    case 'view.column.resize': {
      const target = data.views.find((view) => view.id === id(action.id)) ?? fail('View not found');
      const prop = findProperty(action.propertyId);
      if (
        typeof action.width !== 'number' ||
        !Number.isFinite(action.width) ||
        action.width < 60 ||
        action.width > 1600
      )
        fail('Invalid column width');
      if (target.widths[prop.id] === action.width) return data;
      target.widths[prop.id] = action.width;
      break;
    }
    case 'view.delete': {
      id(action.id);
      if (!data.views.some((view) => view.id === action.id)) return data;
      if (data.views.length === 1) fail('At least one view is required');
      data.views = data.views.filter((view) => view.id !== action.id);
      if (data.defaultViewId === action.id) data.defaultViewId = data.views[0]!.id;
      break;
    }
    default:
      fail('Unsupported database mutation');
  }
  data.revision++;
  return normalizeDatabase(data);
}
