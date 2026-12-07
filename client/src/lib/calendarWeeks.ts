export interface CalendarWeekEntry<Row> {
  row: Row;
  /** Calendar day keys, without any time suffix. An empty end denotes a single day. */
  start: string;
  end: string;
  /** Original start value used to sort events sharing a day. */
  startTime?: string;
}

export interface CalendarWeekSpan<Row> {
  row: Row;
  /** Zero-based column indices into the visible days of this week. */
  firstDayIndex: number;
  lastDayIndex: number;
  lane: number;
  rangeStartsHere: boolean;
  rangeEndsHere: boolean;
}

export interface CalendarWeek<Row> {
  firstDay: string;
  days: string[];
  spans: CalendarWeekSpan<Row>[];
  occupied: boolean[];
  laneCount: number;
}

export function formatCalendarWeekLabel(locale: string, first: Date, last: Date): string {
  const monthAndYear = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' });
  const lastLabel = monthAndYear.format(last);
  const sameYear = first.getFullYear() === last.getFullYear();
  if (sameYear && first.getMonth() === last.getMonth()) return lastLabel;
  const firstLabel = sameYear ? new Intl.DateTimeFormat(locale, { month: 'long' }).format(first) : monthAndYear.format(first);
  return `${firstLabel} - ${lastLabel}`;
}

function clockTime(start: string | undefined): number {
  const clock = start?.match(/^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?/);
  if (!clock) return -1;
  return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(`${clock[3] ?? '0'}${clock[4] ?? ''}`);
}

/** Packs ranges with inclusive ends into successive physical weeks of seven day keys. */
export function packCalendarWeeks<Row>(
  days: readonly string[], entries: readonly CalendarWeekEntry<Row>[], showWeekends = true,
): CalendarWeek<Row>[] {
  const ordered = entries.flatMap(({ row, start, end, startTime }) => (
    start && (!end || start <= end) ? [{ row, start, end: end || start, clock: clockTime(startTime) }] : []
  )).sort((left, right) => left.start.localeCompare(right.start) || left.clock - right.clock);
  const weeks: CalendarWeek<Row>[] = [];

  for (let offset = 0; offset < days.length; offset += 7) {
    const visibleDays = days.slice(offset, offset + 7).filter((day) => {
      if (showWeekends) return true;
      const weekday = new Date(day).getUTCDay();
      return weekday !== 0 && weekday !== 6;
    });
    const overlapping = Array<number>(visibleDays.length).fill(0);
    const candidates = ordered.flatMap(({ row, start, end }) => {
      const firstDayIndex = visibleDays.findIndex((day) => day >= start);
      const afterLastDay = visibleDays.findIndex((day) => day > end);
      const lastDayIndex = (afterLastDay === -1 ? visibleDays.length : afterLastDay) - 1;
      if (firstDayIndex === -1 || lastDayIndex < firstDayIndex) return [];
      for (let column = firstDayIndex; column <= lastDayIndex; column++) overlapping[column]++;
      return [{ row, firstDayIndex, lastDayIndex,
        rangeStartsHere: visibleDays[firstDayIndex] === start, rangeEndsHere: visibleDays[lastDayIndex] === end }];
    });

    // At most seven start columns can release occupied lanes in a week.
    const laneCount = Math.max(0, ...overlapping);
    const laneEnds = Array<number>(laneCount).fill(-1);
    let column = -1;
    let freeLanes: number[] = [];
    const spans = candidates.map((span) => {
      if (column !== span.firstDayIndex) {
        column = span.firstDayIndex;
        freeLanes = laneEnds.flatMap((end, lane) => end < column ? [lane] : []).reverse();
      }
      const lane = freeLanes.pop()!;
      laneEnds[lane] = span.lastDayIndex;
      return { ...span, lane };
    });
    weeks.push({
      firstDay: days[offset]!,
      days: visibleDays,
      spans,
      occupied: overlapping.map((count) => count > 0),
      laneCount,
    });
  }
  return weeks;
}
