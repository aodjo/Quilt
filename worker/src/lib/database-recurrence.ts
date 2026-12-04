import { validDatabaseDate } from './database-date';

export const TEMPLATE_REPEAT_MAX_INTERVAL = 999;
const DAY = 86_400_000;
const MINUTE = 60_000;
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;

export interface DbTemplateRepeatSettings {
  frequency: (typeof FREQUENCIES)[number];
  interval: number;
  startDate: string;
  time: string;
  timeZone: string;
  /** Sunday is 0. An omitted list repeats on the weekday of startDate. */
  weekdays?: number[];
}

export interface DbTemplateRepeat {
  settings: DbTemplateRepeatSettings;
  nextRunAt: number;
}

function clockIn(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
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
}

export function normalizeTemplateRepeatSettings(raw: unknown): DbTemplateRepeatSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid template repeat settings');
  const { frequency, interval, startDate, time, timeZone, weekdays } = raw as Record<
    string,
    unknown
  >;
  const normalizedFrequency = FREQUENCIES.find((candidate) => candidate === frequency);
  if (!normalizedFrequency) throw new Error('Invalid template repeat frequency');
  if (
    typeof interval !== 'number' ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > TEMPLATE_REPEAT_MAX_INTERVAL
  )
    throw new Error('Invalid template repeat interval');
  if (
    typeof startDate !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
    startDate.startsWith('0000') ||
    !validDatabaseDate(startDate)
  )
    throw new Error('Invalid template repeat start date');
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error('Invalid template repeat time');
  const zone = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (!/^[A-Za-z][A-Za-z0-9_+\/-]{0,127}$/.test(zone))
    throw new Error('Invalid template repeat time zone');
  try {
    clockIn(zone);
  } catch {
    throw new Error('Invalid template repeat time zone');
  }

  const settings: DbTemplateRepeatSettings = {
    frequency: normalizedFrequency,
    interval,
    startDate,
    time,
    timeZone: zone,
  };
  if (weekdays !== undefined) {
    if (
      normalizedFrequency !== 'weekly' ||
      !Array.isArray(weekdays) ||
      !weekdays.length ||
      weekdays.length > 7 ||
      !Array.from(weekdays).every(
        (day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6,
      ) ||
      new Set(weekdays).size !== weekdays.length
    )
      throw new Error('Invalid template repeat weekdays');
    settings.weekdays = [...weekdays].sort((left, right) => left - right);
  }
  return settings;
}

function calendarDay(year: number, month: number, day: number): number {
  // Unlike Date.UTC(), setUTCFullYear() preserves years 0 through 99.
  return new Date(0).setUTCFullYear(year, month, day);
}

/** Encodes a zone's wall time on a calendar axis independent of the system zone. */
function wallTimeAt(clock: Intl.DateTimeFormat, instant: number): number {
  const fields = Object.fromEntries(
    clock.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  const year = fields.era === 'BC' ? 1 - Number(fields.year) : Number(fields.year);
  return (
    calendarDay(year, Number(fields.month) - 1, Number(fields.day)) +
    (Number(fields.hour) * 60 + Number(fields.minute)) * MINUTE +
    Number(fields.second) * 1000
  );
}

function instantAt(clock: Intl.DateTimeFormat, wallTime: number): number {
  // Sampling on both sides of a change captures the offsets for ambiguous and skipped times.
  const offsets = new Set(
    [wallTime - 2 * DAY, wallTime, wallTime + 2 * DAY].map(
      (sample) => wallTimeAt(clock, sample) - sample,
    ),
  );
  let earlierMatch = Infinity;
  let forward = Infinity;
  let forwardBy = Infinity;
  for (const offset of offsets) {
    const instant = wallTime - offset;
    const delta = wallTimeAt(clock, instant) - wallTime;
    if (delta === 0) earlierMatch = Math.min(earlierMatch, instant);
    if (delta > 0 && delta < forwardBy) {
      forward = instant;
      forwardBy = delta;
    }
  }
  // During a gap, move forward by the offset change, preserving minutes within the hour.
  return earlierMatch === Infinity ? forward : earlierMatch;
}

/** Finds the first scheduled instant at or after the inclusive UTC millisecond boundary. */
export function nextTemplateOccurrence(
  settings: DbTemplateRepeatSettings,
  atOrAfter: number,
): number {
  if (!Number.isFinite(atOrAfter)) throw new Error('Invalid template repeat boundary');
  const start = new Date(`${settings.startDate}T00:00:00Z`);
  const clock = clockIn(settings.timeZone);
  const wallBoundary = wallTimeAt(clock, atOrAfter);
  const boundaryDay = Math.floor(wallBoundary / DAY) * DAY;
  const minuteOffset =
    (Number(settings.time.slice(0, 2)) * 60 + Number(settings.time.slice(3))) * MINUTE;
  const startDay = start.getTime();
  let index: number;
  let daysInCycle: (cycle: number) => number[];

  if (settings.frequency === 'monthly' || settings.frequency === 'yearly') {
    const months = settings.interval * (settings.frequency === 'yearly' ? 12 : 1);
    const boundary = new Date(boundaryDay);
    const year = start.getUTCFullYear();
    const month = start.getUTCMonth();
    const distance = (boundary.getUTCFullYear() - year) * 12 + boundary.getUTCMonth() - month;
    index = Math.floor(distance / months);
    daysInCycle = (cycle) => {
      const nextMonth = month + cycle * months;
      const lastDay = new Date(calendarDay(year, nextMonth + 1, 0)).getUTCDate();
      return [calendarDay(year, nextMonth, Math.min(start.getUTCDate(), lastDay))];
    };
  } else {
    const weekly = settings.frequency === 'weekly';
    const weekday = start.getUTCDay();
    const anchor = weekly ? startDay - weekday * DAY : startDay;
    const step = settings.interval * (weekly ? 7 : 1) * DAY;
    const days = weekly ? (settings.weekdays ?? [weekday]) : [0];
    index = Math.floor((boundaryDay - anchor) / step);
    daysInCycle = (cycle) => days.map((day) => anchor + cycle * step + day * DAY);
  }

  // One prior cycle covers date-line gaps that can shift a scheduled wall time into tomorrow.
  const firstCycle = Math.max(0, index - 1);
  for (let cycle = firstCycle; cycle < firstCycle + 4; cycle++) {
    const candidates = daysInCycle(cycle)
      .filter((day) => day >= startDay)
      .map((day) => instantAt(clock, day + minuteOffset))
      .filter((instant) => Number.isFinite(instant) && instant >= atOrAfter);
    if (candidates.length) return Math.min(...candidates);
  }
  throw new Error('Template repeat occurrence is outside the supported calendar');
}
