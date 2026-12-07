import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../../client/test/ts-resolve.ts';
import type { DbProperty, DbRollupAggregation, DbValue } from '../src/lib/database-types.ts';

const { applyDatabaseMutation, normalizeDatabase, validateLinkedDatabaseView } = await import('../src/lib/database.ts');
const { databaseCalendarDateProperties, evaluateDatabase } = await import('../src/lib/database-formula.ts');
const { linkedViewForCurrentSchema } = await import('../src/lib/database-linked.ts');
const { projectPublicDatabaseView } = await import('../src/lib/database-public-view.ts');

const createdAt = '2026-12-01T00:00:00Z';
const datePropertyId = 'due';
const sourceId = 'source';
const relatedId = 'related';
const rollupId = 'range';
const relationId = 'links';
const calendarId = 'calendar';
const title: DbProperty = { id: 'title', name: 'Title', type: 'title' };
const sourceRows = (rows: [string, Record<string, DbValue>][]) =>
  rows.map(([id, cells]) => ({ id, cells: { title: id, ...cells }, createdAt, updatedAt: createdAt }));
const aggregation = (id: string, mode: DbRollupAggregation): DbProperty => ({
  id, name: id, type: 'rollup', rollup: { relationPropertyId: relationId, propertyId: datePropertyId, aggregation: mode },
});
const firstStart = '2026-12-09T22:00:14.300+09:00';
const lastEnd = '2026-12-17T08:35:10.000-0800';
const singleDate = '2026-12-15';
const singleEnd = '2026-12-12T12:00:00+09:00';

function fixture() {
  const related = normalizeDatabase({
    version: 2, title: 'Related events',
    schema: { properties: [title, { id: datePropertyId, name: 'Due', type: 'date' }] },
    rows: sourceRows([
      ['earliest', { due: `${firstStart}/${singleEnd}` }],
      ['latest', { due: `2026-12-10T11:00:00+09:00/${lastEnd}` }],
      ['intermediate', { due: '2026-12-09T10:00:00-08:00/2026-12-17T20:55:00+09:00' }],
      ['point', { due: singleDate }],
      ['day-range', { due: '2026-12-03/2026-12-10' }],
      ['equal-day-range', { due: '2026-12-17/2026-12-17' }],
      ['blank', {}],
    ]),
  });
  const source = normalizeDatabase({
    version: 2, title: 'Calendar',
    schema: { properties: [
      title, { id: relationId, name: 'Related events', type: 'relation', relation: { databaseId: relatedId } },
      aggregation(rollupId, 'date_range'),
      aggregation('earliest-date', 'earliest_date'),
      aggregation('latest-date', 'latest_date'),
      { id: 'start', name: 'Range start', type: 'formula', formula: 'dateStart(propId("range"))' },
      { id: 'end', name: 'Range end', type: 'formula', formula: 'dateEnd(propId("range"))' },
    ] },
    views: [{ id: calendarId, name: 'Calendar', type: 'calendar', dateProperty: rollupId }],
    defaultViewId: calendarId,
    rows: sourceRows([
      ['span', { links: ['intermediate', 'blank', 'earliest', 'point', 'latest'] }],
      ['one-point', { links: ['point', 'blank'] }],
      ['one-range', { links: ['earliest'] }],
      ['days', { links: ['equal-day-range', 'day-range'] }],
      ['only-empty', { links: ['blank'] }],
      ['no-links', {}],
    ]),
  });
  return { related, source };
}

test('date range rollup selects the earliest start and latest end as instants while retaining the stored endpoints', () => {
  const { related, source } = fixture();
  const { computed, errors } = evaluateDatabase(source, { [sourceId]: source, [relatedId]: related });
  assert.deepEqual(Object.keys(errors), []);
  assert.equal(computed.span?.[rollupId], `${firstStart}/${lastEnd}`);
  assert.equal(computed.span?.start, firstStart);
  assert.equal(computed.span?.end, lastEnd);
  assert.equal(computed.span?.['earliest-date'], firstStart);
  assert.equal(computed.span?.['latest-date'], lastEnd);
  assert.equal(computed['one-range']?.[rollupId], `${firstStart}/${singleEnd}`);
  assert.equal(computed['one-point']?.[rollupId], `${singleDate}/${singleDate}`);
  assert.equal(computed.days?.[rollupId], '2026-12-03/2026-12-17');
  assert.equal(computed['only-empty']?.[rollupId], null);
  assert.equal(computed['no-links']?.[rollupId], null);
});

test('date range rollups persist as read-only Calendar sources without adding a table footer aggregation', async () => {
  const { related, source } = fixture();
  const view = source.views[0]!;
  assert.equal(view.dateProperty, rollupId);
  assert.equal(validateLinkedDatabaseView(view, source).dateProperty, rollupId);
  assert.equal(linkedViewForCurrentSchema(view, source).dateProperty, rollupId);
  const dateIds = databaseCalendarDateProperties(source.schema.properties).map(({ id }) => id);
  assert.ok(dateIds.includes(rollupId));
  assert.ok(dateIds.includes('start'));
  assert.throws(() => applyDatabaseMutation(source, {
    type: 'row.update', id: 'span', cells: { [rollupId]: '2026-12-25' },
  }), /read-only/);
  assert.throws(() => normalizeDatabase({
    ...source, views: [{ ...view, aggregations: { [rollupId]: 'date_range' } }],
  }), /aggregation/i);
  const shared = await projectPublicDatabaseView(sourceId, source, view, async (id) => id === relatedId ? related : null);
  assert.equal(shared.data.views[0]?.dateProperty, rollupId);
  assert.equal(shared.data.computed?.span?.[rollupId], `${firstStart}/${lastEnd}`);
  const anonymized = await projectPublicDatabaseView(sourceId, source, view, async () => null);
  assert.equal(anonymized.data.computed?.span?.[rollupId], null);
});
