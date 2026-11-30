import test from 'node:test';
import assert from 'node:assert/strict';
import type { DbProperty, DbValue } from '../src/lib/api';
import { allowedCellAggregations, changedPropertyPatch } from '../src/lib/databaseCells';
import { aggregate } from '../src/lib/databaseView';
import { applyDatabaseMutation, normalizeDatabase } from '../../worker/src/lib/database';

const base = ['count', 'count_values'];
const numeric = [...base, 'sum', 'average', 'min', 'max'];
const dates = [...base, 'earliest_date', 'latest_date'];
const property = (type: DbProperty['type']): DbProperty => ({ id: 'value', name: 'Value', type });

test('footer calculations respect declared types rather than numeric or date-looking labels', () => {
  assert.deepEqual(allowedCellAggregations(property('number'), [0, null]), numeric);
  assert.deepEqual(allowedCellAggregations(property('number'), []), numeric);
  for (const type of [
    'text',
    'select',
    'multi_select',
    'status',
    'person',
    'file',
    'url',
  ] as const) {
    for (const values of [[123], ['123'], ['2026-10-30'], []] as DbValue[][])
      assert.deepEqual(allowedCellAggregations(property(type), values), base);
  }
  for (const type of ['date', 'created_time', 'last_edited_time'] as const)
    assert.deepEqual(allowedCellAggregations(property(type), []), dates);
  for (const values of [[false], [true, false], []] as DbValue[][])
    assert.deepEqual(allowedCellAggregations(property('checkbox'), values), [
      ...base,
      'percent_checked',
    ]);
});

test('title calculations distinguish duplicate, empty, and filled rows', () => {
  const values = ['same title', '', 'same title', null];
  assert.deepEqual(allowedCellAggregations(property('title'), values), [
    ...base,
    'count_unique',
    'count_empty',
    'count_not_empty',
    'percent_empty',
    'percent_not_empty',
  ]);
  assert.equal(aggregate(values, 'count_unique'), 1);
  assert.equal(aggregate(values, 'count_empty'), 2);
  assert.equal(aggregate(values, 'count_not_empty'), 2);
  assert.equal(aggregate(values, 'percent_empty'), 50);
  assert.equal(aggregate([], 'percent_not_empty'), 0);
});

test('formula and rollup calculations require nonempty, uniform finite numeric or ISO date results', () => {
  for (const type of ['formula', 'rollup'] as const) {
    for (const values of [[0], [1, 0, -1.5, null, ''], [null, [], 0]] as DbValue[][])
      assert.deepEqual(allowedCellAggregations(property(type), values), numeric);
    for (const values of [
      [],
      [null, '', []],
      [false],
      [0, false],
      [0, '1'],
      [NaN],
      [Infinity],
      [[1, 2]],
      [1, '2026-10-30'],
    ] as DbValue[][])
      assert.deepEqual(allowedCellAggregations(property(type), values), base);
    assert.deepEqual(
      allowedCellAggregations(property(type), ['2026-10-30', '2026-10-31T01:02:03.000Z', null]),
      dates,
    );
    assert.deepEqual(allowedCellAggregations(property(type), ['2026-10-30T12:15:00+09:00']), dates);
    assert.deepEqual(allowedCellAggregations(property(type), ['2024-02-29']), dates);
    for (const values of [
      ['2026-02-30'],
      ['2026-02-30T01:00:00Z'],
      ['10/30/2026'],
      ['2026-10-30', 'not a date'],
      ['2026-10-30', false],
    ] as DbValue[][])
      assert.deepEqual(allowedCellAggregations(property(type), values), base);
  }
});

test('property rename patches preserve concurrently created options and selected cells without mutating dialog snapshots', () => {
  const previous: DbProperty = {
    id: 'status',
    name: 'Status',
    type: 'select',
    options: [{ id: 'old', name: 'Old', color: 'gray' }],
  };
  const snapshot = structuredClone(previous),
    next = { ...structuredClone(previous), name: 'Stage' };
  const patch = changedPropertyPatch(previous, next);
  assert.deepEqual(patch, { name: 'Stage' });
  const latest = normalizeDatabase({
    version: 2,
    title: '',
    schema: { properties: [{ id: 'title', name: 'Name', type: 'title' }, previous] },
    rows: [{ id: 'row', cells: { title: 'Row', status: 'old' } }],
  });
  const concurrent = applyDatabaseMutation(latest, {
    type: 'property.option.add',
    id: 'status',
    option: { id: 'new', name: 'New', color: 'blue' },
  });
  const selected = applyDatabaseMutation(concurrent, {
    type: 'row.update',
    id: 'row',
    cells: { status: 'new' },
  });
  const renamed = applyDatabaseMutation(selected, { type: 'property.update', id: 'status', patch });
  assert.deepEqual(
    renamed.schema.properties[1]!.options!.map((option) => option.id),
    ['old', 'new'],
  );
  assert.equal(renamed.rows[0]!.cells.status, 'new');
  assert.deepEqual(previous, snapshot);
  assert.deepEqual(next.options, snapshot.options);
});

test('property patches compare nested configurations structurally, exclude IDs and clone intentional option changes', () => {
  const previous: DbProperty = {
    id: 'value',
    name: 'Value',
    type: 'rollup',
    rollup: { relationPropertyId: 'relation', propertyId: 'number', aggregation: 'sum' },
  };
  const reordered: DbProperty = {
    ...previous,
    rollup: { aggregation: 'sum', propertyId: 'number', relationPropertyId: 'relation' },
  };
  assert.deepEqual(changedPropertyPatch(previous, reordered), {});
  assert.deepEqual(changedPropertyPatch(previous, { ...reordered, id: 'different' }), {});
  const next: DbProperty = {
    id: 'value',
    name: 'Value',
    type: 'select',
    options: [{ id: 'option', name: 'Option', color: 'green' }],
  };
  const patch = changedPropertyPatch(previous, next);
  assert.equal(patch.type, 'select');
  assert.equal(patch.rollup, undefined);
  assert.ok(Object.hasOwn(patch, 'rollup'));
  assert.deepEqual(patch.options, next.options);
  patch.options![0]!.name = 'Changed patch';
  assert.equal(next.options![0]!.name, 'Option');
  assert.equal(previous.rollup!.aggregation, 'sum');
  assert.deepEqual(
    changedPropertyPatch(property('number'), { ...property('number'), numberFormat: 'currency' }),
    { numberFormat: 'currency' },
  );
});
