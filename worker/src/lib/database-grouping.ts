import { chartValueKey, databaseRowValue, EMPTY_CHART_GROUP } from './database-chart';
import { DATABASE_DATE_TYPES } from './database-date';
import type { DbData, DbGroupSettings, DbProperty, DbValue, DbView } from './database-types';
import {
  databaseFixedTransformedGroups,
  databaseGroupMode,
  databaseTransformedGroupKey,
  databaseTransformedGroupMember,
  isDateRangeRollup,
  type DatabaseGroupMember,
} from './database-group-buckets';

export {
  DATABASE_GROUP_MODES,
  DEFAULT_DATABASE_GROUP_RANGE,
  MAX_DATABASE_GROUP_RANGES,
  databaseGroupModes,
  databaseGroupToday,
  isDatabaseGroupRange,
  isDatabaseGroupTimeZone,
  isDateRangeRollup,
  legacyDatabaseGroupWeekStart,
  type DatabaseGroupBucket,
} from './database-group-buckets';

type GroupValue = Exclude<DbValue, unknown[]>;
export type GroupAxis = 'group' | 'subgroup';
export type GroupMultiMode = 'combined';

const boardDefaults = ['status', 'select', 'person', 'multi_select', 'relation', 'checkbox'];
const boardProperties = [
  ...boardDefaults, ...DATABASE_DATE_TYPES, 'title', 'text', 'number', 'url', 'email', 'phone_number',
];
const groupedLayouts: readonly DbView['type'][] = ['table', 'board', 'gallery', 'list', 'timeline'];
const membershipProperties: readonly DbProperty['type'][] = ['multi_select', 'person', 'relation'];
const namedProperties = ['relation', 'person', 'created_by', 'last_edited_by'];
const computedProperties = ['formula', 'rollup'];
const importGroupProperties: readonly DbProperty['type'][] = [
  'text', 'number', 'status', 'select', 'multi_select', 'person', 'relation', 'date', 'checkbox', 'url', 'email', 'phone_number',
];

export function canImportIntoDatabaseGroup(property: Pick<DbProperty, 'type'>) {
  return importGroupProperties.includes(property.type);
}

export function supportsDatabaseGrouping(type: DbView['type']): boolean {
  return groupedLayouts.includes(type);
}

export function databaseGroupMultiMode(
  type: DbView['type'],
  property: Pick<DbProperty, 'type'>,
): GroupMultiMode | undefined {
  return type !== 'board' && supportsDatabaseGrouping(type) && !membershipProperties.includes(property.type)
    ? 'combined'
    : undefined;
}

export function isBoardGroupProperty(property: DbProperty) {
  return boardProperties.includes(property.type) || isDateRangeRollup(property);
}

export function getGroupProperty(
  data: Pick<DbData, 'schema'>,
  view: Pick<DbView, 'type' | 'groupBy' | 'subGroupBy'>,
  axis: GroupAxis = 'group',
): DbProperty | undefined {
  const properties = data.schema.properties;
  if (axis === 'subgroup') {
    if (view.type !== 'board' || view.subGroupBy === getGroupProperty(data, view)?.id) return undefined;
    return properties.find((property) => property.id === view.subGroupBy && isBoardGroupProperty(property));
  }
  const explicit = properties.find((property) => property.id === view.groupBy);
  if (view.type !== 'board') return supportsDatabaseGrouping(view.type) ? explicit : undefined;
  if (explicit && isBoardGroupProperty(explicit)) return explicit;
  for (const type of boardDefaults) {
    const property = properties.find((entry) => entry.type === type);
    if (property) return property;
  }
  return undefined;
}

const listKey = (values: GroupValue[]) => `list:${JSON.stringify(values)}`;
const groupScalar = (value: unknown): value is Exclude<GroupValue, null> =>
  (typeof value === 'string' && value !== '') ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));

export function decodeDatabaseGroupKey(key: string, multiMode?: GroupMultiMode): DbValue | undefined {
  if (key === EMPTY_CHART_GROUP) return null;
  try {
    if (key.startsWith('value:')) {
      const value: unknown = JSON.parse(key.slice(6));
      if (groupScalar(value) && chartValueKey(value) === key) return value;
    }
    if (multiMode === 'combined' && key.startsWith('list:')) {
      const values: unknown = JSON.parse(key.slice(5));
      if (Array.isArray(values) && values.some(groupScalar) &&
          values.every((value) => value === null || value === '' || groupScalar(value)) &&
          listKey(values) === key)
        return values;
    }
  } catch { /* Malformed or noncanonical group key. */ }
  return undefined;
}

export function acceptsDatabaseGroupKey(property: DbProperty, value: DbValue, multiMode?: GroupMultiMode) {
  if (value === null) return property.type !== 'checkbox' || multiMode === 'combined';
  if (computedProperties.includes(property.type)) return true;
  const multiple = ['multi_select', 'relation', 'person', 'file'].includes(property.type);
  if (Array.isArray(value) !== (multiple && multiMode === 'combined')) return false;
  const values = Array.isArray(value) ? value : [value];
  if (property.options)
    return values.every((value) => property.options!.some(({ id }) => id === value));
  if (property.type === 'number') return typeof value === 'number';
  if (property.type === 'checkbox') return typeof value === 'boolean';
  return values.every((value) => typeof value === 'string');
}

export function databaseGroupKeyStatus(
  property: DbProperty,
  key: string,
  multiMode: GroupMultiMode | undefined,
  settings: DbGroupSettings,
): 'valid' | 'stale' | 'invalid' {
  const mode = databaseGroupMode(property, settings);
  const exact = decodeDatabaseGroupKey(key, 'combined');
  if (exact !== undefined) {
    if (exact === null || mode === 'exact')
      return acceptsDatabaseGroupKey(property, exact, multiMode) ? 'valid' : 'stale';
    return 'stale';
  }
  const transformed = databaseTransformedGroupKey(key, property, settings);
  if (!transformed) return 'invalid';
  return transformed.modes.includes(mode) && transformed.fitsRange !== false && transformed.fitsWeek !== false
    ? 'valid' : 'stale';
}

export function migrateDatabaseGroupKeys(
  property: DbProperty,
  keys: string[],
  field: 'order' | 'hidden',
): string[] {
  if (!membershipProperties.includes(property.type)) return keys;
  const migrated = keys.flatMap((key) => {
    if (!key.startsWith('list:')) return [key];
    const values = decodeDatabaseGroupKey(key, 'combined');
    if (!Array.isArray(values) || !values.every((value): value is string => typeof value === 'string' && value !== ''))
      return [key];
    // A hidden combination used to affect only rows carrying that entire set.
    if (field === 'hidden' && values.length !== 1) return [];
    return values.map(chartValueKey);
  });
  return [...new Set(migrated)];
}

export function databaseGroupChoices(data: DbData, property: DbProperty) {
  return namedProperties.includes(property.type)
    ? new Set(data.relationOptions?.[property.id]?.filter(({ title }) => title).map(({ id }) => id))
    : undefined;
}

export function databaseGroupMembers(
  property: DbProperty,
  raw: DbValue,
  multiMode?: GroupMultiMode,
  available?: ReadonlySet<string>,
  settings?: DbGroupSettings | null,
  now?: Date,
): DatabaseGroupMember[] {
  const mode = databaseGroupMode(property, settings);
  if (mode !== 'exact') return [
    databaseTransformedGroupMember(property, raw, mode, settings, now ?? new Date()) ??
    { key: EMPTY_CHART_GROUP, value: null },
  ];
  if (multiMode !== 'combined' && property.type === 'checkbox' && raw === null) raw = false;
  const values = (Array.isArray(raw) ? raw : [raw]).filter((value): value is Exclude<GroupValue, null> =>
    groupScalar(value) && (!available || (typeof value === 'string' && available.has(value))),
  );
  if (!values.length) return [{ key: EMPTY_CHART_GROUP, value: null }];
  if (multiMode === 'combined' && Array.isArray(raw)) {
    const group = computedProperties.includes(property.type) ? raw : values;
    return [{ key: listKey(group), value: group }];
  }
  return [...new Set(values)].map((value) => ({ key: chartValueKey(value), value }));
}

export function databaseFixedGroupMembers(
  property: DbProperty,
  multiMode?: GroupMultiMode,
  settings?: DbGroupSettings | null,
  now?: Date,
): DatabaseGroupMember[] {
  const mode = databaseGroupMode(property, settings);
  if (mode !== 'exact') return [
    ...databaseFixedTransformedGroups(property, mode, settings, now ?? new Date()),
    { key: EMPTY_CHART_GROUP, value: null },
  ];
  if (property.type === 'checkbox') {
    const groups: { key: string; value: DbValue }[] = [
      { key: chartValueKey(true), value: true },
      { key: chartValueKey(false), value: false },
    ];
    if (multiMode === 'combined') groups.push({ key: EMPTY_CHART_GROUP, value: null });
    return groups;
  }
  return [
    ...(property.options ?? []).flatMap(({ id }) => databaseGroupMembers(
      property, property.type === 'multi_select' && multiMode === 'combined' ? [id] : id, multiMode,
    )),
    { key: EMPTY_CHART_GROUP, value: null },
  ];
}

/** Strip persisted group keys that could reveal values outside the resolved response. */
export function projectDatabaseGroupSettings(
  data: DbData,
  options?: { includedRowsOnly?: boolean; now?: Date },
): DbData {
  const visibleKeys = new Map<DbProperty, Map<string, Set<string>>>();
  const now = options?.now ?? new Date();
  const views = data.views.map((view) => {
    const project = (settings: DbGroupSettings | null | undefined, axis: GroupAxis) => {
      if (!settings?.hidden?.length && !settings?.order?.length) return settings;
      const property = getGroupProperty(data, view, axis);
      if (!property || settings.propertyId !== property.id) return undefined;
      const multiMode = databaseGroupMultiMode(view.type, property);
      const available = databaseGroupChoices(data, property);
      if (!options?.includedRowsOnly && !available && !computedProperties.includes(property.type)) return settings;
      let byMode = visibleKeys.get(property);
      if (!byMode) {
        byMode = new Map();
        visibleKeys.set(property, byMode);
      }
      const mode = databaseGroupMode(property, settings);
      const scope = JSON.stringify([
        multiMode, mode, mode === 'numberRange' ? settings.range : undefined,
        mode !== 'exact' ? settings.timeZone : undefined,
        mode === 'week' ? settings.weekStartsOn : undefined,
      ]);
      let known = byMode.get(scope);
      if (!known) {
        known = new Set(databaseFixedGroupMembers(property, multiMode, settings, now).map(({ key }) => key));
        for (const row of data.rows)
          for (const member of databaseGroupMembers(
            property, databaseRowValue(data, row, property), multiMode, available, settings, now,
          ))
            known.add(member.key);
        byMode.set(scope, known);
      }
      const order = settings.order?.filter((key) => known.has(key));
      const hidden = settings.hidden?.filter((key) => known.has(key));
      return order?.length === settings.order?.length && hidden?.length === settings.hidden?.length
        ? settings
        : { ...settings, order, hidden };
    };
    const groupSettings = project(view.groupSettings, 'group');
    const subGroupSettings = project(view.subGroupSettings, 'subgroup');
    return groupSettings === view.groupSettings && subGroupSettings === view.subGroupSettings
      ? view
      : { ...view, groupSettings, subGroupSettings };
  });
  return views.some((view, index) => view !== data.views[index]) ? { ...data, views } : data;
}
