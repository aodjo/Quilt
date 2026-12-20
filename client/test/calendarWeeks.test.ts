import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCalendarWeekLabel, packCalendarWeeks, type CalendarWeek } from '../src/lib/calendarWeeks';

const days = Array.from({ length: 14 }, (_, index) =>
  new Date(Date.UTC(2026, 11, 6 + index)).toISOString().slice(0, 10));
const day = (date: number) => `2026-12-${String(date).padStart(2, '0')}`;

const verifyLanes = (week: CalendarWeek<string>) => {
  let peak = 0;
  for (const [index] of week.days.entries()) {
    const here = week.spans.filter(({ firstDayIndex, lastDayIndex }) => firstDayIndex <= index && index <= lastDayIndex);
    assert.equal(new Set(here.map(({ lane }) => lane)).size, here.length);
    assert.ok(here.every(({ lane }) => lane >= 0 && lane < week.laneCount));
    assert.equal(week.occupied[index], here.length > 0);
    peak = Math.max(peak, here.length);
  }
  assert.equal(week.laneCount, peak);
};

test('calendar ranges span inclusive visible days and clip real endpoints at physical week boundaries', () => {
  const rows = [
    { row: 'trail', start: day(12), end: day(15) },
    { row: 'leading', start: day(1), end: day(7) },
    { row: 'timed single day', start: day(17), end: '' },
    { row: 'undated', start: '', end: '' },
  ];
  const [one, two] = packCalendarWeeks(days, rows);
  assert.ok(one && two);
  assert.equal(one.firstDay, day(6));
  assert.deepEqual(one.spans, [
    { row: 'leading', firstDayIndex: 0, lastDayIndex: 1, lane: 0, rangeStartsHere: false, rangeEndsHere: true },
    { row: 'trail', firstDayIndex: 6, lastDayIndex: 6, lane: 0, rangeStartsHere: true, rangeEndsHere: false },
  ]);
  assert.deepEqual(two.spans, [
    { row: 'trail', firstDayIndex: 0, lastDayIndex: 2, lane: 0, rangeStartsHere: false, rangeEndsHere: true },
    { row: 'timed single day', firstDayIndex: 4, lastDayIndex: 4, lane: 0, rangeStartsHere: true, rangeEndsHere: true },
  ]);
  for (const week of [one, two]) verifyLanes(week);
});

test('hidden weekends skip weekend-only ranges and keep clipped portions and true endpoints', () => {
  const rows = [
    { row: 'weekend', start: day(12), end: day(13) },
    { row: 'later visible', start: day(12), end: day(15) },
    { row: 'preceding visible', start: day(11), end: day(13) },
  ];
  const [one, two] = packCalendarWeeks(days, rows, false);
  assert.ok(one && two);
  assert.deepEqual(one.days, [7, 8, 9, 10, 11].map(day));
  assert.deepEqual(two.days, [14, 15, 16, 17, 18].map(day));
  assert.deepEqual(one.spans, [
    { row: 'preceding visible', firstDayIndex: 4, lastDayIndex: 4, lane: 0, rangeStartsHere: true, rangeEndsHere: false },
  ]);
  assert.deepEqual(two.spans, [
    { row: 'later visible', firstDayIndex: 0, lastDayIndex: 1, lane: 0, rangeStartsHere: false, rangeEndsHere: true },
  ]);
  for (const week of [one, two]) verifyLanes(week);

  // A non-Sunday week origin can leave the two hidden days in the middle.
  const [midweek] = packCalendarWeeks(days.slice(2, 9), rows, false);
  assert.ok(midweek);
  assert.deepEqual(midweek.days, [8, 9, 10, 11, 14].map(day));
  assert.deepEqual(midweek.spans.map(({ row }) => row), ['preceding visible', 'later visible']);
  verifyLanes(midweek);
});

test('calendar lanes reuse separated slots and order continuations by original start', () => {
  const rows = [
    { row: 'first', start: day(8), end: day(12) },
    { row: 'continuing', start: day(8), end: day(14) },
    { row: 'new', start: day(13), end: day(15) },
    { row: 'can reuse a lane', start: day(16), end: '' },
  ];
  const [one, two] = packCalendarWeeks(days, rows);
  assert.ok(one && two);
  assert.equal(one.laneCount, 2);
  assert.equal(two.laneCount, 2);
  assert.deepEqual(one.spans.map(({ row, lane }) => [row, lane]), [['first', 0], ['continuing', 1]]);
  assert.deepEqual(two.spans.map(({ row, lane }) => [row, lane]), [['continuing', 0], ['new', 1], ['can reuse a lane', 0]]);
  const [, compact] = packCalendarWeeks(days, rows.slice(0, 2));
  assert.equal(compact?.laneCount, 1);
  assert.equal(compact.spans[0]?.lane, 0);
  for (const week of [one, two, compact]) verifyLanes(week);
});

test('events sharing a day sort date-only first, then by the displayed clock with stable ties', () => {
  const start = day(8);
  const rows = [
    { row: '12:45', start, end: '', startTime: `${start}T12:45:00+09:00` },
    { row: '11:15 first', start, end: '', startTime: `${start}T11:15:00.000+09:00` },
    { row: 'all-day first', start, end: '' },
    { row: 'eight', start, end: '', startTime: `${start}T08:15:00-05:00` },
    { row: '11:15 second', start, end: '', startTime: `${start}T11:15Z` },
    { row: 'all-day second', start, end: day(9), startTime: start },
  ];
  const [week] = packCalendarWeeks(days.slice(0, 7), rows);
  assert.ok(week);
  assert.deepEqual(week.spans.map(({ row, lane }) => [row, lane]), [
    ['all-day first', 0], ['all-day second', 1], ['eight', 2],
    ['11:15 first', 3], ['11:15 second', 4], ['12:45', 5],
  ]);
  verifyLanes(week);
});

test('weekly calendar labels omit day numbers and include a year for each side only across years', () => {
  const periods = [
    [new Date(2026, 11, 6), new Date(2026, 11, 12), '2026년 12월', 'December 2026'],
    [new Date(2026, 10, 29), new Date(2026, 11, 5), '11월 - 2026년 12월', 'November - December 2026'],
    [new Date(2026, 11, 27), new Date(2027, 0, 2), '2026년 12월 - 2027년 1월', 'December 2026 - January 2027'],
  ] as const;
  for (const [first, last, korean, english] of periods) {
    assert.equal(formatCalendarWeekLabel('ko', first, last), korean);
    assert.equal(formatCalendarWeekLabel('en', first, last), english);
  }
});
