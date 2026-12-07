import {
  DATABASE_COLORS, type DbView, type DbViewAggregation, type DbProperty, type DbPropertyType, type DbValue,
} from '../../../worker/src/lib/database-types';
import { DATABASE_CALENDAR_DAY_MS, databaseDateTimestamp, splitDatabaseDate } from '../../../worker/src/lib/database-date';

export function formatDatabaseRollupDuration(value: DbValue, locale?: string) {
  const [start, end] = splitDatabaseDate(value);
  const duration = databaseDateTimestamp(end) - databaseDateTimestamp(start);
  if (!Number.isFinite(duration) || duration < 0) return '';
  const [unit, size] = duration >= DATABASE_CALENDAR_DAY_MS ? ['day', DATABASE_CALENDAR_DAY_MS] as const
    : duration >= 3_600_000 ? ['hour', 3_600_000] as const : ['minute', 60_000] as const;
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(Math.round(duration / size));
}

export function randomDatabaseOptionColor() {
  return DATABASE_COLORS[Math.floor(Math.random() * DATABASE_COLORS.length)] ?? DATABASE_COLORS[0];
}

const PROPERTY_TYPE_ICONS: Record<string, string> = {
  title: 'Aa',
  text: 'Aa',
  number: '#',
  select: '⌄',
  multi_select: '☷',
  status: '◉',
  date: '▦',
  checkbox: '☑',
  formula: '∑',
  unique_id: '№',
  button: '▣',
  relation: '↗',
  rollup: '∑',
  url: '↗',
  person: '♙',
  file: '↗',
  place: '⌖',
};

export function propertyTypeIcon(type: string) {
  return PROPERTY_TYPE_ICONS[type] ?? '◷';
}

export function canDuplicateDatabaseProperty(property: DbProperty): boolean {
  return property.type !== 'title' && property.type !== 'relation' && property.type !== 'unique_id';
}

export function unusedDatabasePropertyName(properties: readonly DbProperty[], label: string): string {
  const names = new Set(properties.map(({ name }) => name));
  let name = label;
  for (let index = 2; names.has(name); index++) name = `${label} ${index}`;
  return name;
}

export const PROPERTY_TYPE_GROUPS = [
  ['text', 'number', 'select', 'multi_select', 'status', 'date', 'person', 'file', 'checkbox', 'url', 'phone_number', 'email'],
  ['relation', 'rollup', 'formula', 'button', 'unique_id', 'place'],
  ['created_time', 'last_edited_time', 'created_by', 'last_edited_by'],
] as const satisfies readonly (readonly DbPropertyType[])[];
export const PROPERTY_TYPES = PROPERTY_TYPE_GROUPS.flat();

const isIsoDate = (value: DbValue): boolean => {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  // Date.parse accepts some impossible calendar days by rolling into a new month.
  return (
    new Date(`${value.slice(0, 10)}T00:00:00.000Z`).toISOString().slice(0, 10) ===
    value.slice(0, 10)
  );
};

/** Footer calculations follow the property's actual scalar values, not labels. */
export function allowedCellAggregations(
  property: DbProperty,
  values: DbValue[],
): DbViewAggregation[] {
  if (property.type === 'button') return [];
  const result: DbViewAggregation[] = [
    'count', 'count_values', 'count_unique', 'count_empty', 'count_not_empty', 'percent_empty', 'percent_not_empty',
  ];
  const present = values.filter(
    (value) => value !== null && value !== '' && (!Array.isArray(value) || value.length > 0),
  );
  const derived = property.type === 'formula' || property.type === 'rollup';
  if (
    property.type === 'number' ||
    (derived &&
      present.length > 0 &&
      present.every((value) => typeof value === 'number' && Number.isFinite(value)))
  )
    result.push('sum', 'average', 'min', 'max');
  if (
    ['date', 'created_time', 'last_edited_time'].includes(property.type) ||
    (derived && present.length > 0 && present.every(isIsoDate))
  )
    result.push('earliest_date', 'latest_date');
  if (property.type === 'checkbox') result.push('percent_checked');
  return result;
}

function equal(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => equal(value, right[index]))
    );
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>,
    b = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => equal(a[key], b[key]));
}

/** Send only intentional changes so stale dialogs preserve concurrent options. */
function changedPatch<T extends { id: string }>(previous: T, next: T): Partial<T> {
  const patch: Partial<T> = {};
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as Array<keyof T>);
  for (const key of keys)
    if (key !== 'id' && !equal(previous[key], next[key]))
      Object.assign(patch, { [key]: structuredClone(next[key]) });
  return patch;
}

export function changedPropertyPatch(previous: DbProperty, next: DbProperty) {
  return changedPatch(previous, next);
}

export function changedViewPatch(previous: DbView, next: DbView) {
  const patch = changedPatch(previous, next);
  if (patch.chart && previous.chart) {
    const baseline = previous.chart;
    patch.chart = Object.fromEntries(
      Object.entries(patch.chart).filter(([key, value]) => !equal(value, baseline[key as keyof typeof baseline])),
    );
  }
  return patch;
}
