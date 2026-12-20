import {
  databaseRowValue,
  EMPTY_CHART_GROUP,
} from '../../../worker/src/lib/database-chart';
import { splitDatabaseDate } from '../../../worker/src/lib/database-date';
import { DATABASE_STATUS_CATEGORIES } from '../../../worker/src/lib/database-status';
import {
  databaseFixedGroupMembers,
  databaseGroupChoices,
  databaseGroupMembers,
  databaseGroupMultiMode,
  databaseGroupToday,
  getGroupProperty,
  type DatabaseGroupBucket,
  type GroupMultiMode,
} from '../../../worker/src/lib/database-grouping';
import type {
  DbData, DbGroupSettings, DbProperty, DbRow, DbValue, DbView,
} from '../../../worker/src/lib/database-types';
import { valueText } from './databaseView';

export {
  databaseGroupMultiMode,
  getGroupProperty,
  isBoardGroupProperty,
  supportsDatabaseGrouping,
} from '../../../worker/src/lib/database-grouping';

type GroupMember = ReturnType<typeof databaseGroupMembers>[number];

export interface GroupBucket extends GroupMember {
  label: string;
  rows: DbRow[];
  today?: string;
}

interface GroupBucketOptions {
  label: (value: DbValue, member: GroupMember) => string;
  includeEmptyValues?: boolean;
  defaultSort?: DbGroupSettings['sort'];
  locale?: string;
  rowForGroup?: (row: DbRow) => DbRow;
  multiMode?: GroupMultiMode;
}

function compareBuckets(a: DatabaseGroupBucket, b: DatabaseGroupBucket): number | undefined {
  if (a.kind === 'numberRange' && b.kind === 'numberRange') return a.min - b.min;
  if (a.kind === 'statusCategory' && b.kind === 'statusCategory')
    return DATABASE_STATUS_CATEGORIES.indexOf(a.category) - DATABASE_STATUS_CATEGORIES.indexOf(b.category);
  if ((a.kind === 'date' || a.kind === 'relative') && (b.kind === 'date' || b.kind === 'relative'))
    return Date.parse(a.start) - Date.parse(b.start);
}

function isOtherBucket(bucket?: DatabaseGroupBucket) {
  return bucket?.kind === 'outsideRange' || bucket?.kind === 'otherInitial';
}

export function groupBuckets(
  data: DbData,
  rows: DbRow[],
  property: DbProperty,
  settings: DbGroupSettings | null | undefined,
  options: GroupBucketOptions,
): GroupBucket[] {
  const groups = new Map<string, GroupBucket>();
  const available = databaseGroupChoices(data, property);
  const memberCache = new Map<DbRow, ReturnType<typeof databaseGroupMembers>>();
  const now = new Date();
  let today: string | undefined;
  const add = (member: GroupMember) => {
    let bucket = groups.get(member.key);
    if (!bucket) {
      const dated = member.bucket?.kind === 'date' || member.bucket?.kind === 'relative';
      if (dated && today === undefined) {
        const zone = settings?.mode === 'relative' ? settings.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
        today = databaseGroupToday(now, zone);
      }
      bucket = { ...member, label: options.label(member.value, member), rows: [] };
      if (dated) bucket.today = today;
      groups.set(member.key, bucket);
    }
    return bucket;
  };
  const members = (row: DbRow) => {
    const keyRow = options.rowForGroup?.(row) ?? row;
    let result = memberCache.get(keyRow);
    if (!result) {
      result = databaseGroupMembers(
        property, databaseRowValue(data, keyRow, property), options.multiMode, available, settings ?? undefined, now,
      );
      memberCache.set(keyRow, result);
    }
    return result;
  };
  if (options.includeEmptyValues) {
    for (const member of databaseFixedGroupMembers(property, options.multiMode, settings ?? undefined, now))
      add(member);
    for (const row of data.rows)
      for (const member of members(row)) add(member);
  }
  for (const row of rows)
    for (const member of members(row)) add(member).rows.push(row);

  const order = new Map(settings?.order?.map((key, index) => [key, index]));
  const sort = settings?.sort ?? options.defaultSort ?? 'manual';
  const directional = sort === 'desc' ? -1 : 1;
  const collator = sort !== 'manual' || [...groups.values()].some((group) => group.bucket?.kind === 'initial')
    ? new Intl.Collator(options.locale, { numeric: true, sensitivity: 'base' })
    : undefined;
  return [...groups.values()].sort((a, b) => {
    if (sort === 'manual') {
      const rank = (order.get(a.key) ?? order.size) - (order.get(b.key) ?? order.size);
      if (rank) return rank;
    }
    if (a.key === EMPTY_CHART_GROUP) return 1;
    if (b.key === EMPTY_CHART_GROUP) return -1;
    const other = Number(isOtherBucket(a.bucket)) - Number(isOtherBucket(b.bucket));
    if (other) return other;
    if (sort !== 'manual' && (property.type === 'number' || property.type === 'formula') &&
        !a.bucket && !b.bucket && typeof a.value === 'number' && typeof b.value === 'number')
      return directional * (a.value - b.value);
    const rank = a.bucket && b.bucket ? compareBuckets(a.bucket, b.bucket) : undefined;
    return directional * (rank ?? collator?.compare(a.label, b.label) ?? 0);
  });
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const numberFormatters = new Map<string | undefined, Intl.NumberFormat>();

export function databaseGroupLabel(
  data: DbData,
  property: DbProperty,
  value: DbValue,
  t: (key: string, values?: Record<string, string | number>) => string,
  locale?: string,
  member?: GroupMember,
) {
  const bucket = member?.bucket;
  if (bucket?.kind === 'statusCategory') return t(`dbx.statusCategory.${bucket.category}`);
  if (bucket?.kind === 'initial') return bucket.initial;
  if (bucket?.kind === 'otherInitial') return t('dbx.group.bucket.otherInitial');
  if (bucket?.kind === 'relative') return t(`dbx.group.bucket.relative.${bucket.period}`);
  if (bucket?.kind === 'outsideRange') return t('dbx.group.bucket.outsideRange');
  if (bucket?.kind === 'numberRange') {
    let formatter = numberFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.NumberFormat(locale, { maximumSignificantDigits: 21 });
      numberFormatters.set(locale, formatter);
    }
    return t('dbx.group.bucket.numberRange', {
      min: formatter.format(bucket.min),
      max: formatter.format(bucket.max),
    });
  }
  if (bucket?.kind === 'date') {
    const { mode, start, end } = bucket;
    const style = mode === 'week' ? 'day' : mode;
    const formatterKey = `${locale ?? ''}:${style}`;
    let formatter = dateFormatters.get(formatterKey);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, {
        timeZone: 'UTC',
        year: 'numeric',
        ...(style !== 'year' && { month: style === 'month' ? 'long' : 'short' }),
        ...(style === 'day' && { day: 'numeric' }),
      });
      dateFormatters.set(formatterKey, formatter);
    }
    const first = new Date(`${start}T00:00:00Z`);
    return mode === 'week'
      ? formatter.formatRange(first, new Date(`${end}T00:00:00Z`))
      : formatter.format(first);
  }
  if (typeof value === 'boolean' && property.type === 'checkbox')
    return t(value ? 'dbx.checked' : 'dbx.unchecked');
  return valueText(data, property, value) || t('dbx.emptyPropertyGroup', { name: property.name });
}

interface LinearGroupOptions {
  summaryRows?: DbRow[];
  rowForGroup?: (row: DbRow) => DbRow;
  label: (property: DbProperty, value: DbValue, member: GroupMember) => string;
  locale: string;
}

export function linearDatabaseGroups(
  data: DbData,
  view: DbView,
  rows: DbRow[],
  { summaryRows = rows, rowForGroup, label, locale }: LinearGroupOptions,
) {
  const property = getGroupProperty(data, view);
  if (!property) return undefined;
  const settings = view.groupSettings?.propertyId === property.id ? view.groupSettings : undefined;
  const hideEmpty = settings?.hideEmpty ?? true;
  const hidden = new Set(settings?.hidden);
  const displayed = summaryRows === rows ? undefined : new Set(rows.map(({ id }) => id));
  const groups = groupBuckets(data, summaryRows, property, settings, {
    label: (value, member) => label(property, value, member),
    includeEmptyValues: !hideEmpty,
    defaultSort: 'asc',
    locale,
    multiMode: databaseGroupMultiMode(view.type, property),
    rowForGroup,
  })
    .filter((group) => !hidden.has(group.key) && (!hideEmpty || group.rows.length))
    .map((group) => ({
      ...group,
      count: group.rows.length,
      rows: displayed ? group.rows.filter(({ id }) => displayed.has(id)) : group.rows,
    }));
  return { property, groups };
}

/** Return the value to save after adding or moving a row into this group. */
export function groupCellValue(
  property: DbProperty,
  value: DbValue,
  current?: DbValue,
  from?: DbValue,
): DbValue | undefined {
  if (['formula', 'rollup', 'unique_id', 'button', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by']
    .includes(property.type)) return undefined;
  if (!['multi_select', 'relation', 'person', 'file'].includes(property.type)) return value;
  if (Array.isArray(value)) return value;
  if (value === null) return [];
  const retained = (Array.isArray(current) ? current : []).filter((item) => item !== from);
  if (!retained.includes(value)) retained.push(value);
  return retained;
}

/** Assign a group while preserving the time and duration of a date range. */
export function groupBucketCellValue(
  property: DbProperty,
  group: GroupMember & { today?: string },
  current?: DbValue,
  from?: GroupMember,
): DbValue | undefined {
  const { value, bucket } = group;
  if (bucket?.kind === 'initial' || (bucket && value === null)) return undefined;
  const seed = groupCellValue(property, value, current, from?.value);
  if (typeof seed !== 'string' || (bucket?.kind !== 'date' && bucket?.kind !== 'relative'))
    return seed;
  const [start, end] = splitDatabaseDate(current);
  const first = Date.parse(start.slice(0, 10));
  const lower = Math.max(Date.parse(bucket.start), Date.parse('0000-01-01'));
  const upper = Math.min(Date.parse(bucket.end), Date.parse('9999-12-31'));
  if (!Number.isFinite(first)) {
    const today = Date.parse(group.today ?? '');
    return today >= lower && today <= upper ? group.today : seed;
  }
  const day = Math.max(lower, Math.min(first, upper));
  const movedStart = `${new Date(day).toISOString().slice(0, 10)}${start.slice(10)}`;
  if (!end) return movedStart;
  const movedEnd = new Date(Date.parse(end.slice(0, 10)) + day - first);
  const year = movedEnd.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) return undefined;
  return `${movedStart}/${movedEnd.toISOString().slice(0, 10)}${end.slice(10)}`;
}
