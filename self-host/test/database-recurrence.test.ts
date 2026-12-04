import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  nextTemplateOccurrence,
  normalizeTemplateRepeatSettings,
  TEMPLATE_REPEAT_MAX_INTERVAL,
  type DbTemplateRepeatSettings,
} from '../../worker/src/lib/database-recurrence';

const settings: DbTemplateRepeatSettings = {
  frequency: 'daily',
  interval: 1,
  startDate: '2025-01-01',
  time: '08:00',
  timeZone: 'UTC',
};

function next(date: string, changes: Partial<DbTemplateRepeatSettings> = {}) {
  return new Date(
    nextTemplateOccurrence(
      normalizeTemplateRepeatSettings({ ...settings, ...changes }),
      Date.parse(date),
    ),
  ).toISOString();
}

test('repeat settings require real dates, IANA time zones, and valid intervals and weekdays', () => {
  for (const changes of [
    { startDate: '2025-02-29' },
    { startDate: '0000-01-01' },
    { startDate: '2025-01-01T00:00' },
    { time: '24:00' },
    { timeZone: '+09:00' },
    { timeZone: 'Invalid/Zone' },
    { interval: TEMPLATE_REPEAT_MAX_INTERVAL + 1 },
    { interval: 0 },
    { interval: 1.5 },
    { weekdays: [1] },
    { frequency: 'weekly', weekdays: [] },
    { frequency: 'weekly', weekdays: [1, 1] },
    { frequency: 'weekly', weekdays: [7] },
  ])
    assert.throws(
      () => normalizeTemplateRepeatSettings({ ...settings, ...changes }),
      /Invalid template repeat/,
    );

  const valid = normalizeTemplateRepeatSettings({
    ...settings,
    frequency: 'weekly',
    weekdays: [5, 1],
    timeZone: ' Asia/Seoul ',
  });
  assert.deepEqual(valid.weekdays, [1, 5]);
  assert.equal(valid.timeZone, 'Asia/Seoul');
});

test('daily repeats use the selected wall time and an inclusive cutoff', () => {
  const changes = { timeZone: 'Asia/Seoul', interval: 3 };
  assert.equal(next('2024-12-31T22:59:00Z', changes), '2024-12-31T23:00:00.000Z');
  assert.equal(next('2024-12-31T23:00:00Z', changes), '2024-12-31T23:00:00.000Z');
  assert.equal(next('2024-12-31T23:00:00.001Z', changes), '2025-01-03T23:00:00.000Z');
  assert.equal(
    next('0080-05-01T00:00:00Z', { startDate: '0080-05-01' }),
    '0080-05-01T08:00:00.000Z',
  );
});

test('weekly repeats honor the start boundary and every nth calendar week', () => {
  const changes = { frequency: 'weekly', interval: 2, weekdays: [1, 5] } as const;
  assert.equal(
    next('2024-12-29T00:00:00Z', { ...changes, weekdays: [...changes.weekdays] }),
    '2025-01-03T08:00:00.000Z',
  );
  assert.equal(
    next('2025-01-04T00:00:00Z', { ...changes, weekdays: [...changes.weekdays] }),
    '2025-01-13T08:00:00.000Z',
  );
  assert.equal(next('2025-01-02T00:00:00Z', { frequency: 'weekly' }), '2025-01-08T08:00:00.000Z');
});

test('monthly and yearly repeats clamp short months while retaining their original day', () => {
  const monthly = { frequency: 'monthly', startDate: '2025-01-31' } as const;
  assert.equal(next('2025-02-01T00:00:00Z', monthly), '2025-02-28T08:00:00.000Z');
  assert.equal(next('2025-03-01T00:00:00Z', monthly), '2025-03-31T08:00:00.000Z');
  const yearly = { frequency: 'yearly', startDate: '1904-02-29' } as const;
  assert.equal(next('2100-01-01T00:00:00Z', yearly), '2100-02-28T08:00:00.000Z');
  assert.equal(next('2104-01-01T00:00:00Z', yearly), '2104-02-29T08:00:00.000Z');
});

test('skipped wall times move forward by the gap and repeated wall times run once', () => {
  const newYork = { timeZone: 'America/New_York' };
  assert.equal(
    next('2025-03-09T00:00:00Z', { ...newYork, time: '02:30' }),
    '2025-03-09T07:30:00.000Z',
  );
  assert.equal(
    next('2025-03-09T07:30:00.001Z', { ...newYork, time: '02:30' }),
    '2025-03-10T06:30:00.000Z',
  );
  assert.equal(
    next('2025-11-02T00:00:00Z', { ...newYork, time: '01:30' }),
    '2025-11-02T05:30:00.000Z',
  );
  assert.equal(
    next('2025-11-02T05:30:00.001Z', { ...newYork, time: '01:30' }),
    '2025-11-03T06:30:00.000Z',
  );
  assert.equal(
    next('2025-10-04T14:00:00Z', { timeZone: 'Australia/Lord_Howe', time: '02:15' }),
    '2025-10-04T15:45:00.000Z',
  );
  assert.equal(
    next('2011-12-30T10:00:00Z', {
      timeZone: 'Pacific/Apia',
      time: '09:00',
      startDate: '2011-12-30',
      interval: 2,
    }),
    '2011-12-30T19:00:00.000Z',
  );
});
