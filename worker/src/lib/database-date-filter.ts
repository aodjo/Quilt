import {
  DATABASE_CALENDAR_DAY_MS as DAY,
  DATABASE_DATE_TYPES,
  databaseCalendarDay,
  databaseInstantAtWallTime,
  databaseWallTimeAt,
  databaseZoneClock,
  splitDatabaseDate,
  validDatabaseDate,
} from './database-date';
import { filterConditions } from './database-filters';
import type { DbData, DbFilter, DbProperty, DbRelativeDate, DbRelativeDateUnit, DbValue, DbView } from './database-types';

export const DATABASE_RELATIVE_DATE_UNITS = ['day', 'week', 'month', 'year'] as const;
export const DATABASE_DATE_FILTER_OPERATORS = [
  'equals', 'not_equals', 'before', 'on_or_before', 'after', 'on_or_after', 'is_between', 'is_relative',
] as const;

export interface DatabaseDateFilterContext {
  now: Date;
  timeZone: string;
  /** Sunday is 0. */
  weekStartsOn: number;
}

export function createDatabaseDateFilterContext(
  options: Partial<DatabaseDateFilterContext> = {},
): DatabaseDateFilterContext {
  let timeZone = 'UTC';
  const requested = options.timeZone;
  if (requested && /^[A-Za-z][A-Za-z0-9_+/-]{0,99}$/.test(requested)) {
    try {
      databaseZoneClock(requested);
      timeZone = requested;
    } catch {
      // Absent and unrecognized zones use the same deterministic fallback.
    }
  }
  const now = options.now?.getTime();
  const weekStart = options.weekStartsOn ?? 0;
  return {
    now: new Date(now !== undefined && Number.isFinite(now) ? now : Date.now()),
    timeZone,
    weekStartsOn: Number.isInteger(weekStart) && weekStart >= 0 && weekStart <= 6 ? weekStart : 0,
  };
}

export function databaseDateFilterContextFromHeaders(headers: Pick<Headers, 'get'>) {
  const week = headers.get('X-Quilt-Week-Starts-On');
  return createDatabaseDateFilterContext({
    timeZone: headers.get('X-Quilt-Time-Zone') ?? undefined,
    weekStartsOn: week && /^[0-6]$/.test(week) ? Number(week) : undefined,
  });
}

export function databaseDateFilterPropertyAllowed(property: DbProperty) {
  return DATABASE_DATE_TYPES.some((type) => type === property.type) ||
    property.type === 'formula' || property.type === 'rollup';
}

export function isDatabaseDateFilterOperator(operator: DbFilter['operator']) {
  return DATABASE_DATE_FILTER_OPERATORS.some((allowed) => allowed === operator);
}

export function isTypedDatabaseDateFilter(filter: Pick<DbFilter, 'operator' | 'relativeDate' | 'dateRange' | 'dateEndpoint'>) {
  return filter.relativeDate !== undefined || filter.dateRange !== undefined || filter.dateEndpoint !== undefined ||
    filter.operator === 'is_relative' || filter.operator === 'is_between' ||
    filter.operator === 'on_or_before' || filter.operator === 'on_or_after';
}

export function viewHasDatabaseDateFilters(view: DbView, properties: readonly DbProperty[]) {
  return filterConditions(view.filters).some((filter) => dateConditionInView(filter, properties));
}

export function snapshotDatabaseDateFilterContext(
  data: Pick<DbData, 'schema' | 'views'>, context: DatabaseDateFilterContext,
): DbData['dateFilterSnapshot'] {
  const properties = data.schema.properties;
  if (!data.views.some((view) => viewHasDatabaseDateFilters(view, properties) ||
      view.dashboardFilters?.some(({ condition, propertyName, propertyType }) => dateConditionInView(condition,
        [{ id: condition.propertyId, name: propertyName, type: propertyType }])) ||
      view.conditionalColors?.some(({ condition }) => dateConditionInView(condition, properties)))) return;
  return { now: context.now.toISOString(), timeZone: context.timeZone, weekStartsOn: context.weekStartsOn };
}

function dateConditionInView(filter: DbFilter, properties: readonly DbProperty[]) {
  if (!isDatabaseDateFilterOperator(filter.operator)) return false;
  const property = properties.find(({ id }) => id === filter.propertyId);
  return !!property && databaseDateFilterPropertyAllowed(property) &&
    (isTypedDatabaseDateFilter(filter) || isDatabaseDateFilterOperand(filter.value));
}

export function normalizeDatabaseRelativeDate(raw: unknown): DbRelativeDate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { kind, unit, offset, count, direction } = raw as Record<string, unknown>;
  const validUnit = DATABASE_RELATIVE_DATE_UNITS.find((candidate) => candidate === unit);
  if (!validUnit) return;
  if (kind === 'current') return { kind, unit: validUnit };
  if (kind === 'point' && typeof offset === 'number' && Number.isSafeInteger(offset))
    return { kind, unit: validUnit, offset };
  if (kind === 'window' && (direction === 'past' || direction === 'future') &&
      typeof count === 'number' && Number.isSafeInteger(count) && count >= 1)
    return { kind, unit: validUnit, direction, count };
}

type CalendarValue = { kind: 'day' | 'wall' | 'instant'; time: number };
type DateBounds = { start?: CalendarValue; end?: CalendarValue; invert?: boolean; exclusive?: boolean };

const dateSyntax = /^(\d{4}-\d{2}-\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)?(Z|[+-]\d{2}:?\d{2})?$/;
function parseDateValue(raw: unknown): CalendarValue | undefined {
  if (typeof raw !== 'string') return;
  const parts = dateSyntax.exec(raw);
  if (!parts || !validDatabaseDate(parts[1]!) || (!parts[2] && parts[3])) return;
  const kind = parts[3] ? 'instant' : parts[2] ? 'wall' : 'day';
  const time = Date.parse(kind === 'wall' ? `${raw}Z` : raw);
  return Number.isFinite(time) ? { time, kind } : undefined;
}

export const isDatabaseDateFilterOperand = (raw: unknown): raw is string => !!parseDateValue(raw);

export function normalizeDatabaseDateRange(raw: unknown): DbFilter['dateRange'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { start, end } = raw as Record<string, unknown>;
  if (start === undefined && end === undefined) return;
  const lower = parseDateValue(start);
  const upper = parseDateValue(end);
  if ((start !== undefined && !lower) || (end !== undefined && !upper)) return;
  // Mixed absolute instants and local calendar endpoints need the reader's
  // timezone. Other endpoints can be checked at save time without a clock.
  if (lower && upper && (lower.kind === 'instant') === (upper.kind === 'instant') &&
      lower.time > upper.time + (upper.kind === 'day' ? DAY - 1 : 0)) return;
  return { ...(lower && { start: start as string }), ...(upper && { end: end as string }) };
}

const minDay = databaseCalendarDay(0, 0, 1);
const maxDay = databaseCalendarDay(9999, 11, 31);
const clampDay = (day: number) => Math.max(minDay, Math.min(maxDay, day));
const floorDay = (time: number) => Math.floor(time / DAY) * DAY;
const day = (time: number): CalendarValue => ({ kind: 'day', time: clampDay(time) });

function shiftDay(today: number, offset: number, unit: DbRelativeDateUnit) {
  if (unit === 'day' || unit === 'week') return clampDay(today + offset * DAY * (unit === 'week' ? 7 : 1));
  const date = new Date(today);
  const targetMonth = date.getUTCFullYear() * 12 + date.getUTCMonth() + offset * (unit === 'year' ? 12 : 1);
  if (targetMonth < 0 || targetMonth >= 120000) return targetMonth < 0 ? minDay : maxDay;
  const year = Math.floor(targetMonth / 12);
  const month = targetMonth % 12;
  const lastDay = new Date(databaseCalendarDay(year, month + 1, 0)).getUTCDate();
  return databaseCalendarDay(year, month, Math.min(date.getUTCDate(), lastDay));
}

function currentUnit(today: number, unit: DbRelativeDateUnit, weekStartsOn: number): DateBounds {
  if (unit === 'day') return { start: day(today), end: day(today) };
  const date = new Date(today);
  if (unit === 'week') {
    const start = today - ((date.getUTCDay() - weekStartsOn + 7) % 7) * DAY;
    return { start: day(start), end: day(start + 6 * DAY) };
  }
  const year = date.getUTCFullYear();
  if (unit === 'year') return { start: day(databaseCalendarDay(year, 0, 1)), end: day(databaseCalendarDay(year, 11, 31)) };
  const month = date.getUTCMonth();
  return { start: day(databaseCalendarDay(year, month, 1)), end: day(databaseCalendarDay(year, month + 1, 0)) };
}

const contextStates = new WeakMap<DatabaseDateFilterContext, {
  clock: Intl.DateTimeFormat;
  today: number;
  bounds: WeakMap<DbFilter, DateBounds | null | undefined>;
}>();

function sourceBounds(
  filter: DbFilter, today: number, weekStartsOn: number,
): DateBounds | null | undefined {
  const relative = filter.relativeDate;
  if (filter.operator === 'is_relative') {
    if (relative?.kind === 'current') return currentUnit(today, relative.unit, weekStartsOn);
    if (relative?.kind !== 'window') return null;
    const point = day(shiftDay(today, relative.direction === 'past' ? -relative.count : relative.count, relative.unit));
    return relative.direction === 'past' ? { start: point, end: day(today) } : { start: day(today), end: point };
  }
  if (filter.operator === 'is_between') {
    const range = filter.dateRange;
    if (!range) return null;
    const start = parseDateValue(range.start);
    const end = parseDateValue(range.end);
    return start || end ? { start, end } : null;
  }
  const point = relative?.kind === 'point'
    ? day(shiftDay(today, relative.offset, relative.unit))
    : parseDateValue(filter.value);
  if (!point) return filter.dateEndpoint || relative ||
    filter.operator === 'on_or_before' || filter.operator === 'on_or_after' ? null : undefined;
  switch (filter.operator) {
    case 'equals': return { start: point, end: point };
    case 'not_equals': return { start: point, end: point, invert: true };
    case 'before': return { end: point, exclusive: true };
    case 'after': return { start: point, exclusive: true };
    case 'on_or_before': return { end: point };
    case 'on_or_after': return { start: point };
    default: return undefined;
  }
}

function endpointTime(value: CalendarValue, clock: Intl.DateTimeFormat): number {
  return value.kind === 'instant' ? value.time : databaseInstantAtWallTime(clock, value.time);
}

function compareEndpoint(actual: CalendarValue, target: CalendarValue, clock: Intl.DateTimeFormat): number {
  if (target.kind === 'day') {
    const wall = actual.kind === 'instant' ? databaseWallTimeAt(clock, actual.time) : actual.time;
    return floorDay(wall) - target.time;
  }
  // Two floating times share the same calendar axis, regardless of machine zone.
  if (target.kind !== 'instant' && actual.kind !== 'instant') return actual.time - target.time;
  return endpointTime(actual, clock) - endpointTime(target, clock);
}

/** Returns undefined when the condition belongs to the ordinary filter matcher. */
export function matchesDatabaseDateFilter(
  property: DbProperty,
  actual: DbValue,
  filter: DbFilter,
  context?: DatabaseDateFilterContext,
): boolean | undefined {
  if (!isDatabaseDateFilterOperator(filter.operator) || filter.statusTargets) return undefined;
  const explicit = isTypedDatabaseDateFilter(filter);
  if (!databaseDateFilterPropertyAllowed(property)) return explicit ? false : undefined;
  if (!explicit && !isDatabaseDateFilterOperand(filter.value)) return undefined;
  context ??= createDatabaseDateFilterContext();
  let state = contextStates.get(context);
  if (!state) {
    const clock = databaseZoneClock(context.timeZone);
    state = { clock, today: clampDay(floorDay(databaseWallTimeAt(clock, context.now.getTime()))), bounds: new WeakMap() };
    contextStates.set(context, state);
  }
  if (!state.bounds.has(filter)) state.bounds.set(filter, sourceBounds(filter, state.today, context.weekStartsOn));
  const bounds = state.bounds.get(filter);
  if (!bounds) return bounds === null ? false : undefined;
  const entries = Array.isArray(actual) ? actual : [actual];
  for (const entry of entries) {
    const [start, end] = splitDatabaseDate(entry);
    const first = parseDateValue(start);
    const last = end ? parseDateValue(end) : first;
    if (!first || !last || (typeof entry === 'string' && entry.includes('/') && !end)) continue;
    const candidate = filter.dateEndpoint === 'end' ? last : first;
    const lower = bounds.start ? compareEndpoint(candidate, bounds.start, state.clock) : 1;
    const upper = bounds.end ? compareEndpoint(candidate, bounds.end, state.clock) : -1;
    const matched = bounds.exclusive ? lower > 0 && upper < 0 : lower >= 0 && upper <= 0;
    if (matched !== !!bounds.invert) return true;
  }
  return false;
}
