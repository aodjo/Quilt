import type { DbData, DbView } from './database-types';

export const DATABASE_DATE_TYPES = ['date', 'created_time', 'last_edited_time'] as const;
export const DATABASE_CALENDAR_DAY_MS = 86_400_000;

export function viewDateProperty(data: Pick<DbData, 'schema'>, view: Pick<DbView, 'dateProperty'>) {
  return data.schema.properties.find(({ id }) => id === view.dateProperty) ??
    data.schema.properties.find((property) => DATABASE_DATE_TYPES.some((type) => type === property.type));
}

export function splitDatabaseDate(value: unknown): [string, string] {
  if (typeof value !== 'string') return ['', ''];
  const slash = value.indexOf('/');
  return slash < 0 ? [value, ''] : [value.slice(0, slash), value.slice(slash + 1)];
}

export function validDatabaseDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10)
  );
}

export function validDatabaseDay(value: unknown): value is string {
  return typeof value === 'string' && value.length === 10 && validDatabaseDate(value);
}

export function databaseCalendarDay(year: number, month: number, day: number): number {
  // Unlike Date.UTC(), setUTCFullYear() preserves years 0 through 99.
  return new Date(0).setUTCFullYear(year, month, day);
}

const databaseZoneClocks = new Map<string, Intl.DateTimeFormat>();

export function databaseZoneClock(timeZone: string): Intl.DateTimeFormat {
  const existing = databaseZoneClocks.get(timeZone);
  if (existing) return existing;
  const formatter = new Intl.DateTimeFormat('en-US', {
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone,
    era: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  if (databaseZoneClocks.size >= 32) databaseZoneClocks.delete(databaseZoneClocks.keys().next().value!);
  databaseZoneClocks.set(timeZone, formatter);
  return formatter;
}

/** Encodes a zone's wall time on a calendar axis independent of the system zone. */
export function databaseWallTimeAt(clock: Intl.DateTimeFormat, instant: number): number {
  const fields = Object.fromEntries(clock.formatToParts(instant).map(({ type, value }) => [type, value]));
  const year = fields.era === 'BC' ? 1 - Number(fields.year) : Number(fields.year);
  return databaseCalendarDay(year, Number(fields.month) - 1, Number(fields.day)) +
    (Number(fields.hour) * 3600 + Number(fields.minute) * 60 + Number(fields.second)) * 1000;
}

export function databaseInstantAtWallTime(clock: Intl.DateTimeFormat, wallTime: number): number {
  const second = Math.floor(wallTime / 1000) * 1000;
  const day = DATABASE_CALENDAR_DAY_MS;
  // Sampling around the date captures both sides of a daylight-saving change.
  const offsets = new Set([second - 2 * day, second, second + 2 * day]
    .map((sample) => databaseWallTimeAt(clock, sample) - sample));
  let earlierMatch = Infinity;
  let forward = Infinity;
  let forwardBy = Infinity;
  for (const offset of offsets) {
    const instant = second - offset;
    const delta = databaseWallTimeAt(clock, instant) - second;
    if (delta === 0) earlierMatch = Math.min(earlierMatch, instant);
    if (delta > 0 && delta < forwardBy) {
      forward = instant;
      forwardBy = delta;
    }
  }
  // A gap shifts forward by the change in offset. An overlap uses the earlier instant.
  return (earlierMatch === Infinity ? forward : earlierMatch) + (wallTime - second);
}
