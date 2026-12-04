import { splitDatabaseDate } from './database-date';
import type { DbData, DbDependencySettings, DbRow, DbValue } from './database-types';

const DAY = 86_400_000;
const ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Topological order also validates that every dependency names a local row. */
export function dependencyOrder(rows: DbRow[]): DbRow[] | undefined {
  const rowIds = new Set(rows.map((row) => row.id));
  const remaining = new Map<string, number>();
  const successors = new Map<string, DbRow[]>();
  const ordered: DbRow[] = [];
  for (const row of rows) {
    const predecessors = row.dependsOn ?? [];
    remaining.set(row.id, predecessors.length);
    if (!predecessors.length) ordered.push(row);
    for (const predecessor of predecessors) {
      if (!rowIds.has(predecessor)) return undefined;
      const list = successors.get(predecessor);
      if (list) list.push(row);
      else successors.set(predecessor, [row]);
    }
  }
  for (let index = 0; index < ordered.length; index++) {
    for (const successor of successors.get(ordered[index]!.id) ?? []) {
      const count = remaining.get(successor.id)! - 1;
      remaining.set(successor.id, count);
      if (!count) ordered.push(successor);
    }
  }
  return ordered.length === rows.length ? ordered : undefined;
}

export function pruneDependencyLinks(row: DbRow, rowIds: ReadonlySet<string>): DbRow {
  if (!row.dependsOn?.some((id) => !rowIds.has(id))) return row;
  const next = { ...row };
  const available = row.dependsOn.filter((id) => rowIds.has(id));
  if (available.length) next.dependsOn = available;
  else delete next.dependsOn;
  return next;
}

const allDay = (value: string) => value.length === 10;
const dateTime = (value: string) =>
  Date.parse(allDay(value) || ZONE.test(value) ? value : value + 'Z');

function shiftEndpoint(value: string, delta: number): string | undefined {
  const zone = allDay(value) ? '' : (value.match(ZONE)?.[0] ?? '');
  const local = zone ? value.slice(0, -zone.length) : value;
  const start = dateTime(local);
  const end = new Date(start + delta);
  if (!Number.isFinite(end.getTime()) || end.getUTCFullYear() < 0 || end.getUTCFullYear() > 9999)
    return undefined;
  const formatted = end.toISOString();
  if (allDay(value)) return formatted.slice(0, 10);
  if (local.includes('.') || end.getUTCMilliseconds()) return formatted.slice(0, 23) + zone;
  if (local.length >= 19 || end.getUTCSeconds()) return formatted.slice(0, 19) + zone;
  return formatted.slice(0, 16) + zone;
}

function shiftCell(value: DbValue | undefined, delta: number): DbValue | undefined {
  const [start, end] = splitDatabaseDate(value);
  if (!start) return undefined;
  const shiftedStart = shiftEndpoint(start, delta);
  if (!end) return shiftedStart;
  const shiftedEnd = shiftEndpoint(end, delta);
  return shiftedStart && shiftedEnd ? `${shiftedStart}/${shiftedEnd}` : undefined;
}

function readSpan(cells: DbRow['cells'], config: DbDependencySettings) {
  const startCell = cells[config.startPropertyId!];
  const endCell = config.endPropertyId ? cells[config.endPropertyId] : undefined;
  const [start, rangeEnd] = splitDatabaseDate(startCell);
  if (!start) return undefined;
  const [separateEnd] = splitDatabaseDate(endCell);
  const end = (config.endPropertyId ? separateEnd : rangeEnd) || start;
  const startTime = dateTime(start);
  const endTime = dateTime(end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime)
    return undefined;
  return { start, end, startTime, release: endTime + (allDay(end) ? DAY : 0), startCell, endCell };
}

function onWeekday(value: string, delta: number): boolean {
  const date = shiftEndpoint(value, delta);
  if (!date) return false;
  const weekday = new Date(date.slice(0, 10) + 'T00:00:00Z').getUTCDay();
  return weekday > 0 && weekday < 6;
}

function avoidWeekends(start: string, end: string, delta: number, minimum: number) {
  const permitted = (change: number) => onWeekday(start, change) && onWeekday(end, change);
  if (delta < 0)
    for (let step = 0; step < 7 && delta - step * DAY >= minimum; step++)
      if (permitted(delta - step * DAY)) return delta - step * DAY;
  for (let step = 0; step < 7; step++)
    if (permitted(delta + step * DAY)) return delta + step * DAY;
  return undefined;
}

/**
 * Propagate an explicit edit, or repair the existing overlap when an edge is added.
 * Topological order allows a successor to see its final constraints before adjusting once.
 */
export function rescheduleDependencies(
  data: DbData,
  origin: DbRow,
  previousCells: DbRow['cells'] | undefined,
  stamp: string,
  actorId: string | undefined,
  fail: (message: string) => never,
) {
  rescheduleDatabaseRows(data, new Map([[origin, previousCells]]), stamp, actorId, fail);
}

export function rescheduleDatabaseRows(
  data: DbData,
  origins: ReadonlyMap<DbRow, DbRow['cells'] | undefined>,
  stamp: string,
  actorId: string | undefined,
  fail: (message: string) => never,
) {
  const config = data.dependencies;
  if (!config?.startPropertyId || config.mode === 'none') return;
  const startPropertyId = config.startPropertyId;
  const previousReleases = new Map<DbRow, number | undefined>();
  let hasScheduleChange = false;
  for (const [origin, previous] of origins) {
    const current = readSpan(origin.cells, config);
    if (!current) continue;
    const previousRelease = previous && readSpan(previous, config)?.release;
    previousReleases.set(origin, previousRelease);
    hasScheduleChange ||= previousRelease !== current.release;
  }
  if (!hasScheduleChange) return;

  const ordered = dependencyOrder(data.rows) ?? fail('Dependencies cannot contain a cycle');
  const releases = new Map<string, number>();
  const changed = new Map<string, number>();
  for (const row of ordered) {
    let current = readSpan(row.cells, config);
    if (!current) continue;
    const directlyEdited = previousReleases.has(row);
    if (directlyEdited && origins.get(row)) {
      const previousRelease = previousReleases.get(row);
      const delta = current.release - (previousRelease ?? current.release);
      if (previousRelease !== current.release && (previousRelease === undefined || config.mode === 'preserve' || delta > 0))
        changed.set(row.id, delta);
    } else {
      let minimum = -Infinity;
      let leadShift = -Infinity;
      for (const predecessor of row.dependsOn ?? []) {
        const available = releases.get(predecessor);
        if (available !== undefined) minimum = Math.max(minimum, available - current.startTime);
        const displacement = changed.get(predecessor);
        if (displacement !== undefined) leadShift = Math.max(leadShift, displacement);
      }
      if (directlyEdited || leadShift !== -Infinity) {
        let delta = Math.max(minimum, config.mode === 'preserve' && !directlyEdited ? leadShift : 0);
        const [, persistedRangeEnd] = splitDatabaseDate(current.startCell);
        const [, separateRangeEnd] = splitDatabaseDate(current.endCell);
        if ([current.start, current.end, persistedRangeEnd, separateRangeEnd].some(
          (date) => date && allDay(date),
        )) delta = Math.ceil(delta / DAY) * DAY;
        if (delta && config.avoidWeekends)
          delta = avoidWeekends(current.start, current.end, delta, minimum)
            ?? fail('The resulting dependency dates are outside the supported range');
        if (delta) {
          const originalRelease = current.release;
          row.cells[startPropertyId] = shiftCell(current.startCell, delta)
            ?? fail('The resulting dependency dates are outside the supported range');
          if (config.endPropertyId && current.endCell)
            row.cells[config.endPropertyId] = shiftCell(current.endCell, delta)
              ?? fail('The resulting dependency dates are outside the supported range');
          row.updatedAt = stamp;
          if (actorId) row.updatedBy = actorId;
          current = readSpan(row.cells, config) ?? fail('Invalid dependency date range');
          changed.set(row.id, current.release - originalRelease);
        }
      }
    }
    releases.set(row.id, current.release);
  }
}
