import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDatabaseDateFilterContext,
  databaseDateFilterContextFromHeaders,
  matchesDatabaseDateFilter,
} from '../../worker/src/lib/database-date-filter';
import { normalizeDatabase } from '../../worker/src/lib/database';
import { projectPublicDatabaseView } from '../../worker/src/lib/database-public-view';
import type { DbFilter, DbProperty, DbValue } from '../../worker/src/lib/database-types';

const property: DbProperty = { id: 'day', type: 'date', name: 'Day' };
const compare = (value: DbValue, filter: Omit<DbFilter, 'id' | 'propertyId'>, timeZone: string,
  now = '2026-03-08T00:30:00Z', weekStartsOn = 0,
) => matchesDatabaseDateFilter(property, value, { ...filter, id: 'date', propertyId: property.id },
  createDatabaseDateFilterContext({ now: new Date(now), timeZone, weekStartsOn }));
const today = { kind: 'point', unit: 'day', offset: 0 } as const;

test('calendar date predicates honor reader timezone, week start, and inclusive day edges', () => {
  const timed = '2026-03-07T15:30:00Z';
  assert.equal(compare(timed, { operator: 'equals', relativeDate: today }, 'Asia/Seoul'), true);
  assert.equal(compare(timed, { operator: 'equals', relativeDate: today }, 'UTC'), false);
  assert.equal(compare('2026-03-08', { operator: 'equals', relativeDate: today }, 'America/Los_Angeles'), false);
  assert.equal(compare('2026-03-08', { operator: 'equals', relativeDate: today }, 'Asia/Seoul'), true);
  assert.equal(compare(timed, { operator: 'before', relativeDate: today }, 'Asia/Seoul'), false);
  assert.equal(compare(timed, { operator: 'on_or_before', relativeDate: today }, 'Asia/Seoul'), true);
  assert.equal(compare(timed, { operator: 'after', relativeDate: today }, 'Asia/Seoul'), false);
  assert.equal(compare(timed, { operator: 'on_or_after', relativeDate: today }, 'Asia/Seoul'), true);
  const thisWeek = { operator: 'is_relative', relativeDate: { kind: 'current', unit: 'week' } } as const;
  assert.equal(compare('2026-03-07', thisWeek, 'Asia/Seoul'), false);
  assert.equal(compare('2026-03-14', thisWeek, 'Asia/Seoul'), true);
  assert.equal(compare('2026-03-15', thisWeek, 'Asia/Seoul'), false);
  assert.equal(compare('2026-03-07', thisWeek, 'Asia/Seoul', '2026-03-08T00:30:00Z', 1), true);
  assert.equal(compare('2026-03-14', thisWeek, 'Asia/Seoul', '2026-03-08T00:30:00Z', 1), false);
  assert.equal(databaseDateFilterContextFromHeaders(new Headers({
    'X-Quilt-Time-Zone': 'Asia/Seoul', 'X-Quilt-Week-Starts-On': '1',
  })).weekStartsOn, 1);
  assert.equal(databaseDateFilterContextFromHeaders(new Headers({ 'X-Quilt-Time-Zone': 'Not/AZone' })).timeZone, 'UTC');
});

test('relative windows include today and the far edge, including clamped months and leap years', () => {
  const past = { operator: 'is_relative', relativeDate: { kind: 'window', direction: 'past', unit: 'month', count: 1 } } as const;
  assert.equal(compare('2024-02-29', past, 'UTC', '2024-03-31T21:00:00Z'), true);
  assert.equal(compare('2024-03-31T23:59:59Z', past, 'UTC', '2024-03-31T21:00:00Z'), true);
  assert.equal(compare('2024-02-28', past, 'UTC', '2024-03-31T21:00:00Z'), false);
  const future = { operator: 'is_relative', relativeDate: { kind: 'window', direction: 'future', unit: 'year', count: 1 } } as const;
  assert.equal(compare('2025-02-28', future, 'UTC', '2024-02-29T12:00:00Z'), true);
  assert.equal(compare('2025-03-01', future, 'UTC', '2024-02-29T12:00:00Z'), false);
  assert.equal(compare(null, future, 'UTC'), false);
  assert.equal(compare('2026-03-08', { operator: 'is_relative' }, 'Asia/Seoul'), false);
});

test('signed-in clock, open date ranges, explicit times, and start/end selection have deterministic semantics', () => {
  const open = { operator: 'is_between', dateRange: { end: '2026-03-08' } } as const;
  assert.equal(compare('2026-03-09T02:00:00Z', open, 'America/Los_Angeles'), true);
  assert.equal(compare('2026-03-09T02:00:00Z', open, 'Asia/Seoul'), false);
  assert.equal(compare('2026-03-08T02:30', { operator: 'equals', value: '2026-03-08T10:30:00Z' }, 'America/Los_Angeles'), true);
  assert.equal(compare('2026-11-01T01:30', { operator: 'equals', value: '2026-11-01T08:30:00Z' }, 'America/Los_Angeles'), true);
  assert.equal(compare('2026-11-01T01:30', { operator: 'equals', value: '2026-11-01T09:30:00Z' }, 'America/Los_Angeles'), false);
  const value = '2026-03-05/2026-03-08';
  assert.equal(compare(value, { operator: 'equals', relativeDate: today, dateEndpoint: 'start' }, 'Asia/Seoul'), false);
  assert.equal(compare(value, { operator: 'equals', relativeDate: today, dateEndpoint: 'end' }, 'Asia/Seoul'), true);
  assert.equal(compare('2026-03-08', { operator: 'equals', relativeDate: today, dateEndpoint: 'end' }, 'Asia/Seoul'), true);
  assert.equal(compare('foreign text/2026-03-08', { operator: 'equals', relativeDate: today, dateEndpoint: 'end' }, 'Asia/Seoul'), false);
  const context = createDatabaseDateFilterContext({ now: new Date('2026-03-08T00:30:00Z'), timeZone: 'Asia/Seoul' });
  const filter: DbFilter = { id: 'formula', propertyId: 'day', operator: 'equals', relativeDate: today };
  assert.equal(matchesDatabaseDateFilter({ ...property, type: 'formula' }, 42, filter, context), false);
  assert.equal(matchesDatabaseDateFilter({ ...property, type: 'rollup' }, ['nope', '2026-03-08'], filter, context), true);
  assert.equal(matchesDatabaseDateFilter({ ...property, type: 'created_time' }, '2026-03-07T15:30:00Z', filter, context), true);
  assert.equal(matchesDatabaseDateFilter({ ...property, type: 'text' }, '2026-03-08', filter, context), false);
});

test('public date scope only includes matched rows and a frozen scope keeps its original clock', async () => {
  const relative: DbFilter = { id: 'today', propertyId: 'day', operator: 'equals', relativeDate: today };
  const { now, ...clock } = { now: new Date('2026-03-08T00:30:00Z'), timeZone: 'America/Los_Angeles', weekStartsOn: 1 };
  const dateContext = createDatabaseDateFilterContext({ now, ...clock });
  const data = normalizeDatabase({
    schema: { properties: [{ id: 'title', type: 'title', name: 'Title' }, property] },
    rows: ['2026-03-07', '2026-03-08'].map((day, index) => ({
      id: `row_${index}`, cells: { title: day, day }, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    })),
    views: [{ id: 'default', name: 'Table', type: 'table', filters: [relative],
      conditionalColors: [{ condition: relative, color: 'blue', applyTo: 'row' }],
    }],
  });
  const visible = (frozen: boolean) =>
    projectPublicDatabaseView('source', data, data.views[0], async () => null, undefined, { dateContext, frozen });
  const live = await visible(false);
  assert.deepEqual(live.data.rows.map(({ id }) => id), ['row_0']);
  assert.deepEqual(live.data.views[0].filters, [relative]);
  assert.equal(live.data.dateFilterSnapshot, undefined);
  const frozen = await visible(true);
  assert.deepEqual(frozen.data.rows.map(({ id }) => id), ['row_0']);
  assert.deepEqual(frozen.data.views[0].filters, []);
  assert.deepEqual(frozen.data.views[0].conditionalColors?.[0].condition, relative);
  assert.deepEqual(frozen.data.dateFilterSnapshot, { now: now.toISOString(), ...clock });
});
