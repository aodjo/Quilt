import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRows } from '../src/lib/databaseView';
import { applyDatabaseMutation, normalizeDatabase, validateLinkedDatabaseView } from '../../worker/src/lib/database';
import { linkedViewForCurrentSchema } from '../../worker/src/lib/database-linked';
import { projectPublicDatabaseView } from '../../worker/src/lib/database-public-view';
import type { DbProperty, DbRollupAggregation, DbSort } from '../../worker/src/lib/database-types';

const title: DbProperty = { id: 'title', name: 'Name', type: 'title' };
const date: DbProperty = { id: 'date', name: 'Date', type: 'date' };
const formula: DbProperty = { id: 'formula', name: 'Date formula', type: 'formula', formula: 'prop("Date")' };
const titleSort: DbSort = { propertyId: title.id, direction: 'asc' };
const formulaSort: DbSort = { propertyId: formula.id, direction: 'desc' };
const durationSort: DbSort = { propertyId: 'duration', direction: 'asc' };
const sorts = [formulaSort, durationSort, titleSort];
const remaining = [formulaSort, titleSort];

function fixture(aggregation: DbRollupAggregation, initialSorts: DbSort[] = sorts) {
  const duration: DbProperty = { id: 'duration', type: 'rollup', name: 'Duration',
    rollup: { relationPropertyId: 'related', propertyId: date.id, aggregation } };
  const related: DbProperty = { id: 'related', type: 'relation', name: 'Related', relation: { databaseId: 'other' } };
  const rows = ['Zeta', 'Alpha'].map((name) => ({
    id: name.toLowerCase(), cells: { title: name, date: '2026-12-08' },
    createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
  }));
  return normalizeDatabase({
    version: 2, title: 'Sort test', schema: { properties: [title, date, formula, duration, related] },
    views: [{ id: 'table', type: 'table', name: 'Table', sorts: initialSorts }], rows,
  });
}

test('Date range rejects an explicit sort and removes only its previously stored criterion', () => {
  const legacy = fixture('date_range');
  assert.deepEqual(legacy.views[0]?.sorts, remaining);
  assert.throws(() => applyDatabaseMutation(legacy, {
    type: 'view.update', id: 'table', patch: { sorts },
  }), /cannot be sorted/);
  const original = fixture('earliest_date');
  assert.deepEqual(original.views[0]?.sorts, sorts);
  const before = original.schema.properties.find(({ id }) => id === durationSort.propertyId)!;
  const reconfigured = applyDatabaseMutation(original, {
    type: 'property.update', id: before.id, patch: { rollup: { ...before.rollup!, aggregation: 'date_range' } },
  });
  assert.deepEqual(reconfigured.views[0]?.sorts, remaining);
  assert.deepEqual(applyDatabaseMutation(reconfigured, {
    type: 'property.update', id: before.id, patch: { rollup: before.rollup },
  }).views[0]?.sorts, remaining);
});

test('linked, published and legacy client sorting omit Date range and keep eligible criteria', async () => {
  const data = fixture('date_range');
  const rawView = { ...data.views[0]!, sorts };
  assert.deepEqual(linkedViewForCurrentSchema(rawView, data).sorts, remaining);
  assert.throws(() => validateLinkedDatabaseView(rawView, data), /cannot be sorted/);
  const { data: published } = await projectPublicDatabaseView('source', data, rawView, async () => null);
  assert.deepEqual(published.views[0]?.sorts, remaining);
  assert.deepEqual(published.rows.map(({ id }) => id), ['alpha', 'zeta']);
  const withValues = { ...data, computed: {
    alpha: { formula: '2026-12-08', duration: '2026-12-20/2026-12-21' },
    zeta: { formula: '2026-12-08', duration: '2026-12-01/2026-12-10' },
  } };
  assert.deepEqual(visibleRows(withValues, rawView).map(({ id }) => id), ['alpha', 'zeta']);
});
