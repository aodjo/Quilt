import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveDatabaseCalendarDate } from '../src/lib/database-date.ts';

test('calendar drag moves dates by the day under the cursor and keeps the value shape', () => {
  assert.equal(moveDatabaseCalendarDate('2024-02-29', '2024-02-29', '2024-03-01'), '2024-03-01');
  assert.equal(moveDatabaseCalendarDate('2026-12-31T13:10:03.500Z', '2026-12-31', '2027-01-01'),
    '2027-01-01T13:10:03.500Z');
  assert.equal(moveDatabaseCalendarDate('2024-02-28/2024-03-02', '2024-02-29', '2024-03-03'),
    '2024-03-02/2024-03-05');
  assert.equal(moveDatabaseCalendarDate(
    '2024-02-28T08:30:15.123+09:00/2024-03-02T13:50:00+09:00', '2024-02-29', '2024-03-03',
  ), '2024-03-02T08:30:15.123+09:00/2024-03-05T13:50:00+09:00');
});

test('calendar drag ignores invalid and unchanged dates', () => {
  const cases = [
    ['2024-01-01', '2024-01-01', '2024-01-01'],
    ['2024-01-01', '2024-01-02', '2024-01-03'],
    ['2024-01-01', '2024-01-01', '2024-02-30'],
    ['2024-01-01/', '2024-01-01', '2024-01-02'],
    ['2024-01-01T23:00:00Z/2024-01-01T01:00:00Z', '2024-01-01', '2024-01-02'],
    ['9999-12-29/9999-12-31', '9999-12-29', '9999-12-30'],
  ] as const;
  for (const [value, fromDay, toDay] of cases) assert.equal(moveDatabaseCalendarDate(value, fromDay, toDay), undefined);
});
