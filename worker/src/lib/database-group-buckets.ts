import { DATABASE_DATE_TYPES, splitDatabaseDate, validDatabaseDate } from './database-date';
import {
  DATABASE_STATUS_CATEGORIES,
  defaultStatusOption,
  isDatabaseStatusCategory,
  statusCategoryForOption,
} from './database-status';
import type {
  DbGroupMode, DbGroupRange, DbGroupSettings, DbProperty, DbStatusCategory, DbValue,
} from './database-types';

type CalendarMode = 'day' | 'week' | 'month' | 'year';
const calendarModes: readonly CalendarMode[] = ['day', 'week', 'month', 'year'];
const initialTypes = ['title', 'text', 'url', 'email', 'phone_number', 'formula'];
const rangeTypes = ['number', 'formula'];
const oneDayMs = 86400000;

export const DEFAULT_DATABASE_GROUP_RANGE: Readonly<DbGroupRange> = { min: 0, max: 1000, step: 100 };
export const MAX_DATABASE_GROUP_RANGES = 200;
export const DATABASE_GROUP_MODES: readonly DbGroupMode[] = [
  'exact', 'initial', ...calendarModes, 'relative', 'numberRange', 'statusCategory',
];

const relativePeriods = [
  { period: 'last30Days', start: -30, end: -8 },
  { period: 'last7Days', start: -7, end: -2 },
  { period: 'yesterday', start: -1, end: -1 },
  { period: 'today', start: 0, end: 0 },
  { period: 'tomorrow', start: 1, end: 1 },
  { period: 'next7Days', start: 2, end: 7 },
  { period: 'next30Days', start: 8, end: 30 },
] as const;

type RelativePeriod = (typeof relativePeriods)[number];
export type DatabaseGroupBucket =
  | { kind: 'initial'; initial: string }
  | { kind: 'otherInitial' }
  | { kind: 'date'; mode: CalendarMode; start: string; end: string }
  | { kind: 'relative'; period: RelativePeriod['period']; start: string; end: string }
  | { kind: 'numberRange'; min: number; max: number; inclusiveMax: false }
  | { kind: 'outsideRange' }
  | { kind: 'statusCategory'; category: DbStatusCategory };

export interface DatabaseGroupMember {
  key: string;
  /** Exact value or a safe representative value for editing the bucket's property. */
  value: DbValue;
  bucket?: DatabaseGroupBucket;
}

export function isDateRangeRollup(property?: DbProperty): boolean {
  return property?.type === 'rollup' && property.rollup?.aggregation === 'date_range';
}

export function databaseGroupModes(property: DbProperty): DbGroupMode[] {
  if (isDateRangeRollup(property)) return ['relative', ...calendarModes, 'exact'];
  const modes: DbGroupMode[] = ['exact'];
  if (initialTypes.includes(property.type)) modes.push('initial');
  if (DATABASE_DATE_TYPES.some((type) => type === property.type)) modes.push(...calendarModes, 'relative');
  if (rangeTypes.includes(property.type)) modes.push('numberRange');
  if (property.type === 'status') modes.push('statusCategory');
  return modes;
}

export function databaseGroupMode(property: DbProperty, settings?: DbGroupSettings | null): DbGroupMode {
  const mode = settings?.mode;
  return mode && databaseGroupModes(property).includes(mode) ? mode : 'exact';
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function decimalPlaces(value: number) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  return Math.max(0, (mantissa?.split('.')[1]?.length ?? 0) - Number(exponent));
}

/** Keep decimal UI boundaries like 0.3 exact when generated from a step like 0.1. */
function rangeEdge(range: DbGroupRange, index: number) {
  const scale = 10 ** Math.max(decimalPlaces(range.min), decimalPlaces(range.step));
  const min = Math.round(range.min * scale);
  const step = Math.round(range.step * scale);
  const edge = min + step * index;
  if (Number.isSafeInteger(min) && Number.isSafeInteger(step) && Number.isSafeInteger(edge)) return edge / scale;
  const offset = range.step * index;
  return Number.isFinite(offset) ? range.min + offset : (range.min / index + range.step) * index;
}

function rangeCount(range: DbGroupRange) {
  const difference = range.max - range.min;
  const span = Number.isFinite(difference) ? difference / range.step : range.max / range.step - range.min / range.step;
  if (!Number.isFinite(span) || span > MAX_DATABASE_GROUP_RANGES + 1) return Infinity;
  const count = Math.max(1, Math.ceil(span));
  if (count > 1 && rangeEdge(range, count - 1) >= range.max) return count - 1;
  return rangeEdge(range, count) < range.max ? count + 1 : count;
}

export function isDatabaseGroupRange(value: unknown): value is DbGroupRange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { min, max, step } = value as Record<string, unknown>;
  if (!finiteNumber(min) || !finiteNumber(max) || !finiteNumber(step) || min >= max || step <= 0) return false;
  const range = { min, max, step };
  const count = rangeCount(range);
  if (count > MAX_DATABASE_GROUP_RANGES) return false;
  let previous = min;
  for (let index = 1; index < count; index++) {
    const edge = rangeEdge(range, index);
    if (edge <= previous || edge >= max) return false;
    previous = edge;
  }
  return true;
}

const configuredRange = (settings?: DbGroupSettings | null) => settings?.range ?? DEFAULT_DATABASE_GROUP_RANGE;
const rangeKey = (min: number, max: number) => `numberRange:${JSON.stringify([min, max])}`;
const outsideRange: DatabaseGroupMember = {
  key: 'numberRange:outside', value: null, bucket: { kind: 'outsideRange' },
};

function numberGroup(property: DbProperty, range: DbGroupRange, index: number, count: number): DatabaseGroupMember {
  const min = rangeEdge(range, index);
  const max = index === count - 1 ? range.max : rangeEdge(range, index + 1);
  return {
    key: rangeKey(min, max),
    value: property.type === 'number' ? min : null,
    bucket: { kind: 'numberRange', min, max, inclusiveMax: false },
  };
}

function findNumberGroup(property: DbProperty, range: DbGroupRange, value: number): DatabaseGroupMember {
  if (value < range.min || value >= range.max) return outsideRange;
  const count = rangeCount(range);
  if (count < 1 || count > MAX_DATABASE_GROUP_RANGES) return outsideRange;
  let left = 0;
  let right = count - 1;
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (rangeEdge(range, middle) <= value) left = middle;
    else right = middle - 1;
  }
  return numberGroup(property, range, left, count);
}

function asCalendarDate(raw: DbValue) {
  if (typeof raw !== 'string') return undefined;
  const start = splitDatabaseDate(raw)[0].slice(0, 10);
  return validDatabaseDate(start) ? new Date(`${start}T00:00:00Z`) : undefined;
}

const dayString = (value: Date) => value.toISOString().split('T')[0]!;
const offsetDays = (date: Date, count: number) => new Date(date.getTime() + count * oneDayMs);
const calendarMode = (value: unknown): value is CalendarMode => calendarModes.some((mode) => mode === value);

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function groupZoneFormatter(zone: string) {
  const cached = zoneFormatters.get(zone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  if (zoneFormatters.size >= 32) zoneFormatters.delete(zoneFormatters.keys().next().value!);
  zoneFormatters.set(zone, formatter);
  return formatter;
}

export function isDatabaseGroupTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,99}$/.test(value)) return false;
  try {
    groupZoneFormatter(value);
    return true;
  } catch {
    return false;
  }
}

function todayInZone(now: Date, zone?: string) {
  if (!zone || zone === 'UTC') return new Date(`${dayString(now)}T00:00:00Z`);
  const parts = groupZoneFormatter(zone).formatToParts(now);
  const part = (key: 'year' | 'month' | 'day') => parts.find(({ type }) => type === key)?.value;
  return new Date(`${part('year')?.padStart(4, '0')}-${part('month')}-${part('day')}T00:00:00Z`);
}

export function databaseGroupToday(now: Date, timeZone?: string): string {
  return dayString(todayInZone(now, timeZone));
}

function groupWeekStart(property: DbProperty, settings?: DbGroupSettings | null) {
  if (DATABASE_DATE_TYPES.some((type) => type === property.type)) return settings?.weekStartsOn ?? 0;
  return isDateRangeRollup(property) ? 0 : 1;
}

function calendarGroupDate(day: string) {
  if (!/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}$/.test(day)) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && dayString(date) === day ? date : undefined;
}

export function legacyDatabaseGroupWeekStart(property: DbProperty, settings: DbGroupSettings): 1 | undefined {
  if (settings.mode !== 'week' || !DATABASE_DATE_TYPES.some((type) => type === property.type)) return undefined;
  const prefix = 'date:week:';
  const isMondayBucket = (key: string) =>
    key.startsWith(prefix) && calendarGroupDate(key.slice(prefix.length))?.getUTCDay() === 1;
  // Shifting a saved group would change which Sunday rows are hidden or ordered.
  if (settings.weekStartsOn === 1 || settings.order?.some(isMondayBucket) || settings.hidden?.some(isMondayBucket))
    return 1;
}

function calendarBounds(date: Date, mode: CalendarMode, weekStartsOn: number): [Date, Date] {
  const start = new Date(date.getTime());
  if (mode === 'week')
    start.setUTCDate(start.getUTCDate() - (start.getUTCDay() - weekStartsOn + 7) % 7);
  if (mode === 'month') start.setUTCDate(1);
  if (mode === 'year') start.setUTCMonth(0, 1);
  const end = new Date(start.getTime());
  if (mode === 'week') end.setUTCDate(end.getUTCDate() + 6);
  if (mode === 'month') end.setUTCMonth(end.getUTCMonth() + 1, 0);
  if (mode === 'year') end.setUTCMonth(11, 31);
  return [start, end];
}

function relativeGroup(property: DbProperty, period: RelativePeriod, today: Date): DatabaseGroupMember {
  const start = dayString(offsetDays(today, period.start));
  const end = dayString(offsetDays(today, period.end));
  return {
    key: `relative:${period.period}`,
    value: property.type === 'date' && validDatabaseDate(start) ? start : null,
    bucket: { kind: 'relative', period: period.period, start, end },
  };
}

function dateGroup(
  property: DbProperty,
  date: Date,
  mode: CalendarMode | 'relative',
  now: Date,
  settings?: DbGroupSettings | null,
): DatabaseGroupMember {
  const calendar = mode === 'relative' ? 'month' : mode;
  const [unclippedStart, unclippedEnd] = calendarBounds(date, calendar, groupWeekStart(property, settings));
  let start = unclippedStart;
  let end = unclippedEnd;
  if (mode === 'relative') {
    const today = todayInZone(now, settings?.timeZone);
    const days = (date.getTime() - today.getTime()) / oneDayMs;
    const period = relativePeriods.find(({ start, end }) => days >= start && days <= end);
    if (period) return relativeGroup(property, period, today);
    const cutoff = offsetDays(today, days > 0 ? 31 : -31);
    if (days > 0 && cutoff > start) start = cutoff;
    if (days < 0 && cutoff < end) end = cutoff;
  }
  const lower = dayString(start);
  const upper = dayString(end);
  const seed = validDatabaseDate(lower) ? lower : dayString(date);
  return {
    key: `date:${calendar}:${dayString(unclippedStart)}`,
    value: property.type === 'date' ? seed : null,
    bucket: { kind: 'date', mode: calendar, start: lower, end: upper },
  };
}

function initialLetter(raw: string) {
  const letter = Array.from(raw.trimStart().normalize('NFC').toUpperCase())[0];
  return letter && /^[\p{L}\p{N}]$/u.test(letter) ? letter : undefined;
}

const initialKey = (initial: string) => `initial:${JSON.stringify(initial)}`;
const otherInitial: DatabaseGroupMember = {
  key: 'initial:other', value: null, bucket: { kind: 'otherInitial' },
};

const statusCategoryPrefix = 'statusCategory:';
const statusCategoryGroup = (property: DbProperty, category: DbStatusCategory): DatabaseGroupMember => ({
  key: `${statusCategoryPrefix}${category}`,
  value: defaultStatusOption(property, category)?.id ?? null,
  bucket: { kind: 'statusCategory', category },
});

export function databaseTransformedGroupMember(
  property: DbProperty,
  raw: DbValue,
  mode: Exclude<DbGroupMode, 'exact'>,
  settings: DbGroupSettings | null | undefined,
  now: Date,
): DatabaseGroupMember | undefined {
  if (mode === 'statusCategory') {
    const option = property.options?.find(({ id }) => id === raw);
    return option && statusCategoryGroup(property, statusCategoryForOption(option));
  }
  if (mode === 'initial') {
    if (typeof raw !== 'string' || raw === '') return undefined;
    const initial = initialLetter(raw);
    if (initial) return {
      key: initialKey(initial),
      value: null,
      bucket: { kind: 'initial', initial },
    };
    return otherInitial;
  }
  if (mode === 'numberRange')
    return finiteNumber(raw) ? findNumberGroup(property, configuredRange(settings), raw) : undefined;
  let day;
  if (property.type === 'created_time' || property.type === 'last_edited_time') {
    const timestamp = typeof raw === 'string' ? new Date(raw) : undefined;
    if (timestamp && Number.isFinite(timestamp.getTime())) day = todayInZone(timestamp, settings?.timeZone);
  } else {
    day = asCalendarDate(raw);
  }
  return day && dateGroup(property, day, mode, now, settings);
}

export function databaseFixedTransformedGroups(
  property: DbProperty,
  mode: Exclude<DbGroupMode, 'exact'>,
  settings: DbGroupSettings | null | undefined,
  now: Date,
): DatabaseGroupMember[] {
  if (mode === 'statusCategory')
    return DATABASE_STATUS_CATEGORIES.map((category) => statusCategoryGroup(property, category));
  if (mode === 'relative') {
    const today = todayInZone(now, settings?.timeZone);
    return relativePeriods.map((period) => relativeGroup(property, period, today));
  }
  if (mode !== 'numberRange') return [];
  const range = configuredRange(settings);
  const count = rangeCount(range);
  if (count > MAX_DATABASE_GROUP_RANGES) return [];
  return [...Array.from({ length: count }, (_, index) => numberGroup(property, range, index, count)), outsideRange];
}

/** Canonically formatted keys for a mode can be discarded when its configuration changes. */
export function databaseTransformedGroupKey(
  key: string,
  property: DbProperty,
  settings?: DbGroupSettings | null,
): { modes: readonly DbGroupMode[]; fitsRange?: boolean; fitsWeek?: boolean } | undefined {
  if (key === outsideRange.key) return { modes: ['numberRange'], fitsRange: true };
  if (key === otherInitial.key) return { modes: ['initial'] };
  if (key.startsWith(statusCategoryPrefix) && isDatabaseStatusCategory(key.slice(statusCategoryPrefix.length)))
    return { modes: ['statusCategory'] };
  if (relativePeriods.some(({ period }) => key === `relative:${period}`)) return { modes: ['relative'] };
  if (key.startsWith('date:')) {
    const [, mode, day, extra] = key.split(':');
    if (extra !== undefined || !calendarMode(mode) || !day) return undefined;
    const date = calendarGroupDate(day);
    if (!date) return undefined;
    const weekStartsOn = groupWeekStart(property, settings);
    if (mode === 'week' && DATABASE_DATE_TYPES.some((type) => type === property.type)) {
      const weekday = date.getUTCDay();
      if (weekday === 0 || weekday === 1) return { modes: [mode], fitsWeek: weekday === weekStartsOn };
      return undefined;
    }
    if (dayString(calendarBounds(date, mode, weekStartsOn)[0]) !== day) return undefined;
    return { modes: mode === 'month' ? ['month', 'relative'] : [mode] };
  }
  try {
    if (key.startsWith('initial:')) {
      const value: unknown = JSON.parse(key.slice(8));
      if (typeof value === 'string' && initialLetter(value) === value && initialKey(value) === key)
        return { modes: ['initial'] };
    }
    if (key.startsWith('numberRange:')) {
      const range: unknown = JSON.parse(key.slice(12));
      if (Array.isArray(range) && range.length === 2 && finiteNumber(range[0]) && finiteNumber(range[1]) &&
          range[0] < range[1] && rangeKey(range[0], range[1]) === key) {
        const selected = configuredRange(settings);
        return { modes: ['numberRange'], fitsRange: findNumberGroup(property, selected, range[0]).key === key };
      }
    }
  } catch { /* Invalid bucket encoding. */ }
  return undefined;
}
