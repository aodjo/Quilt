import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDatabaseMutation, normalizeDatabase, validateLinkedDatabaseView } from '../../worker/src/lib/database';
import { databaseCalendarDateProperties, evaluateDatabase } from '../../worker/src/lib/database-formula';
import { linkedViewForCurrentSchema } from '../../worker/src/lib/database-linked';
import type { DbProperty } from '../../worker/src/lib/database-types';

const title: DbProperty = { id: 'title', name: 'Title', type: 'title' };
const due: DbProperty = { id: 'due', name: 'Due', type: 'date' };
const created: DbProperty = { id: 'created', name: 'Created', type: 'created_time' };
const formula = (id: string, expression: string): DbProperty => ({ id, name: id, type: 'formula', formula: expression });
const calculated = formula('calculated', 'dateAdd(prop("Due"), 1, "days")');
const formatted = formula('formatted', 'formatDate(prop("Due"), "YYYY-MM-DD")');
const rollup = (id: string, aggregation: NonNullable<DbProperty['rollup']>['aggregation']): DbProperty => ({
  id, name: id, type: 'rollup', rollup: { relationPropertyId: 'relation', propertyId: due.id, aggregation },
});

test('Calendar formula eligibility recognizes date syntax rather than date-shaped text', () => {
  const props = [
    title, due, created, calculated, formatted,
    formula('reference', 'propId("calculated")'),
    formula('conditional', 'true ? prop("Due") : null'),
    formula('nullable', 'if(false, null, today())'),
    formula('cases', 'ifs(false, null, true, parseDate("2026-12-18"))'),
    formula('range', 'dateRange(propId("due"), prop("calculated"))'),
    formula('iso_literal', '"2026-12-18"'),
    formula('list_of_dates', '[today(), prop("Due")]'),
    formula('mixed', 'if(true, prop("Due"), "2026-12-18")'),
    rollup('earliest', 'earliest_date'), rollup('latest', 'latest_date'), rollup('values', 'show_original'),
    formula('self', 'propId("self")'),
    formula('cycle_a', 'propId("cycle_b")'),
    formula('cycle_b', 'propId("cycle_a")'),
  ];
  assert.deepEqual(databaseCalendarDateProperties(props).map(({ id }) => id), [
    'due', 'created', 'calculated', 'reference', 'conditional', 'nullable', 'cases', 'range', 'earliest', 'latest',
  ]);
});

test('Calendar stores valid formula sources for native and linked views and repairs a stale formula after retyping', () => {
  const createdAt = '2026-12-15T00:00:00.000Z';
  const data = normalizeDatabase({
    version: 2, title: 'Calendar dates', schema: { properties: [title, due, created, calculated, formatted] },
    rows: [{ id: 'row', cells: { title: 'Item', due: '2026-12-15' }, createdAt, updatedAt: createdAt }],
    views: [{ id: 'calendar', name: 'Calendar', type: 'calendar', dateProperty: due.id }], defaultViewId: 'calendar',
  });
  const active = applyDatabaseMutation(data, { type: 'view.update', id: 'calendar', patch: { dateProperty: calculated.id } });
  const activeView = active.views[0]!;
  assert.equal(activeView.dateProperty, calculated.id);
  assert.equal(normalizeDatabase(JSON.parse(JSON.stringify(active))).views[0]?.dateProperty, calculated.id);
  assert.equal(validateLinkedDatabaseView(activeView, active).dateProperty, calculated.id);
  assert.equal(linkedViewForCurrentSchema(activeView, active).dateProperty, calculated.id);
  const { computed } = evaluateDatabase(active, {});
  assert.equal(computed.row?.[calculated.id], '2026-12-16');
  assert.equal(computed.row?.[formatted.id], '2026-12-15');
  assert.throws(() => applyDatabaseMutation(data,
    { type: 'view.update', id: 'calendar', patch: { dateProperty: formatted.id } }), /require a date property/);
  assert.throws(() => validateLinkedDatabaseView({ ...activeView, type: 'timeline' }, active), /require a date property/);
  assert.throws(() => applyDatabaseMutation(active,
    { type: 'row.update', id: 'row', cells: { [calculated.id]: '2026-12-17' } }), /read-only/);

  const edited = applyDatabaseMutation(active, { type: 'property.update', id: calculated.id, patch: { formula: '"no date"' } });
  assert.equal(edited.views[0]?.dateProperty, undefined);
  assert.equal(linkedViewForCurrentSchema(activeView, edited).dateProperty, undefined);
  const retyped = applyDatabaseMutation(active, { type: 'property.update', id: calculated.id, patch: { type: 'text' } });
  assert.equal(retyped.views[0]?.dateProperty, undefined);
});
