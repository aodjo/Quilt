import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDatabase } from '../../worker/src/lib/database';
import {
  visibleRows,
  viewProperties,
  databaseViewRowOrder,
  aggregate,
  rowValue,
  seedNewFilteredRowTitle,
  seedNewRowStatus,
  valueText,
} from '../src/lib/databaseView';
import type { DbFilter, DbView } from '../../worker/src/lib/database-types';

function fixture() {
  const data = normalizeDatabase({
    title: '업무',
    schema: {
      properties: [
        { id: 'name', name: '이름', type: 'title' },
        { id: 'n', name: '우선순위', type: 'number' },
        {
          id: 'state',
          name: '상태',
          type: 'select',
          options: [{ id: 'done', name: '완료', color: 'green' }],
        },
        {
          id: 'tags',
          name: '태그',
          type: 'multi_select',
          options: [{ id: 'tag', name: '기획', color: 'blue' }],
        },
        { id: 'date', name: '날짜', type: 'date' },
        { id: 'checked', name: '확인', type: 'checkbox' },
        { id: 'formula', name: '수식', type: 'formula', formula: 'prop("우선순위") * 2' },
        { id: 'relation', name: '연결', type: 'relation', relation: { databaseId: 'target' } },
        { id: 'person', name: '담당자', type: 'person' },
        { id: 'edited', name: '수정 시각', type: 'last_edited_time' },
      ],
    },
    rows: [
      {
        id: 'a',
        cells: {
          name: '기획 10',
          n: 10,
          state: 'done',
          tags: ['tag'],
          date: '2026-10-29',
          checked: true,
          relation: ['r1'],
          person: ['u1'],
        },
      },
      {
        id: 'b',
        cells: {
          name: '기획 2',
          n: 2,
          date: '2026-10-28',
          checked: false,
          relation: ['private-id'],
        },
      },
      { id: 'c', cells: { name: '검토', n: null, state: 'done' } },
    ],
  });
  data.computed = { a: { formula: 54321 }, b: { formula: 4 } };
  data.relationOptions = {
    relation: [{ id: 'r1', title: '공개 연결' }],
    person: [{ id: 'u1', title: '김사용자' }],
  };
  return { data, view: data.views[0] };
}
test('view search uses displayed choices and computed values without exposing unavailable IDs', () => {
  const { data, view } = fixture();
  for (const query of ['완료 기획', '공개 연결', '김사용자', '54321'])
    assert.deepEqual(
      visibleRows(data, view, query).map((row) => row.id),
      ['a'],
    );
  assert.deepEqual(visibleRows(data, view, 'private-id'), []);
  assert.equal(
    valueText(data, data.schema.properties.find((p) => p.id === 'relation')!, ['private-id']),
    '',
  );
  assert.equal(
    rowValue(data, data.rows[0], data.schema.properties.find((p) => p.id === 'edited')!),
    data.rows[0].updatedAt,
  );
});
test('clearing a sort while reordering preserves the sorted positions of filtered rows', () => {
  const { data, view } = fixture();
  view.sorts = [{ propertyId: 'n', direction: 'asc' }];
  view.filters = [{ id: 'done', propertyId: 'state', operator: 'equals', value: 'done' }];
  assert.deepEqual(visibleRows(data, view).map(({ id }) => id), ['a', 'c']);
  assert.deepEqual(databaseViewRowOrder(data, view, 'c', 'a', true), ['b', 'c', 'a']);
  assert.deepEqual(databaseViewRowOrder(data, view, 'c', 'a'), ['c', 'a', 'b']);
  assert.deepEqual(view.sorts, [{ propertyId: 'n', direction: 'asc' }]);
});
test('clearing a sorted transfer keeps hidden rows in their existing relative order', () => {
  const { data, view } = fixture();
  const originalOrder = ['hidden-first', 'anchor', 'hidden-middle', 'earlier', 'hidden-next', 'next', 'hidden-tail', 'moved'];
  data.rows = originalOrder.map((id) => ({ ...data.rows[0]!, id }));
  view.rowOrder = originalOrder;
  const sortedFilter = ['moved', 'earlier', 'anchor', 'next'];
  assert.deepEqual(databaseViewRowOrder(data, view, 'moved', 'next', true, sortedFilter), [
    'hidden-first', 'earlier', 'anchor', 'hidden-middle', 'hidden-next', 'moved', 'next', 'hidden-tail',
  ]);
  assert.deepEqual(databaseViewRowOrder(data, view, 'moved', null, true, sortedFilter), [
    'hidden-first', 'earlier', 'anchor', 'hidden-middle', 'hidden-next', 'next', 'moved', 'hidden-tail',
  ]);
  assert.equal(databaseViewRowOrder(data, view, 'moved', 'hidden-next', true, sortedFilter), undefined);
});
test('saved filters combine AND/OR with typed numbers, dates, checkboxes and option IDs', () => {
  const { data, view } = fixture();
  view.filters = [
    { id: 'f1', propertyId: 'state', operator: 'equals', value: 'done' },
    { id: 'f2', propertyId: 'n', operator: 'gte', value: 5 },
  ];
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['a'],
  );
  view.filterMode = 'or';
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['a', 'c'],
  );
  view.filters = [{ id: 'date', propertyId: 'date', operator: 'before', value: '2026-10-29' }];
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['b'],
  );
  view.filters = [{ id: 'check', propertyId: 'checked', operator: 'is_checked' }];
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['a'],
  );
  view.filters = [{ id: 'tag', propertyId: 'tags', operator: 'equals', value: 'tag' }];
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['a'],
  );
});
test('adding a row uses required status filters without overriding supplied or template values', () => {
  const { data, view } = fixture();
  data.schema.properties.push({
    id: 'status', name: '상태', type: 'status', options: [
      { id: 'todo', name: '시작 전', color: 'gray', statusCategory: 'todo' },
      { id: 'develop', name: '개발 중', color: 'blue', statusCategory: 'inProgress' },
      { id: 'review', name: '검토 중', color: 'blue', statusCategory: 'inProgress' },
    ],
  });
  const category: DbFilter = {
    id: 'category', propertyId: 'status', operator: 'equals',
    statusTargets: [{ type: 'category', value: 'inProgress' }],
  };
  const filtered: DbView = {
    ...view, filters: [{
      type: 'group', id: 'and_group', mode: 'and', filters: [
        category,
        { id: 'exception', propertyId: 'status', operator: 'not_equals', value: 'develop' },
      ],
    }],
  };
  assert.deepEqual(seedNewRowStatus(data, filtered, { name: '새 항목' }), {
    name: '새 항목', status: 'review',
  });
  assert.deepEqual(seedNewRowStatus(data, filtered, { status: null }), { status: null });
  assert.deepEqual(seedNewRowStatus(data, {
    ...view, filterMode: 'or', filters: [category],
  }, {}), { status: 'develop' });
  assert.deepEqual(seedNewRowStatus(data, {
    ...view, filters: [{
      ...category,
      statusTargets: [
        { type: 'category', value: 'inProgress' },
        { type: 'option', value: 'todo' },
      ],
    }],
  }, {}), { status: 'develop' });
  assert.deepEqual(seedNewRowStatus(data, {
    ...view, filterMode: 'or', filters: [
      category, { id: 'any_name', propertyId: 'name', operator: 'contains', value: '업무' },
    ],
  }, {}), {});
  data.templates = [{ id: 'template', name: '템플릿', cells: { status: 'todo' }, content: '[]' }];
  data.defaultTemplateId = 'template';
  assert.deepEqual(seedNewRowStatus(data, filtered, {}), {});
  assert.deepEqual(seedNewRowStatus(data, filtered, {}, null), { status: 'review' });
});
test('the empty filtered table seeds a title that meets the required title filters', () => {
  const { data, view } = fixture();
  const contains: DbFilter = { id: 'contains', propertyId: 'name', operator: 'contains', value: 'Launch' };
  const startsWith: DbFilter = { id: 'starts', propertyId: 'name', operator: 'starts_with', value: 'Private' };
  const equals: DbFilter = { id: 'equals', propertyId: 'name', operator: 'equals', value: 'Public Launch' };
  assert.deepEqual(seedNewFilteredRowTitle(data, { ...view, filters: [contains] }), { name: 'Launch' });
  assert.deepEqual(seedNewFilteredRowTitle(data, { ...view, filters: [contains, equals] }), { name: 'Public Launch' });
  assert.equal(seedNewFilteredRowTitle(data, { ...view, filters: [contains, startsWith] }), undefined);
  assert.equal(seedNewFilteredRowTitle(data, { ...view, filterMode: 'or', filters: [contains, equals] }), undefined);
  data.templates = [{ id: 'template', name: 'Template title', cells: {}, content: '[]' }];
  data.defaultTemplateId = 'template';
  assert.equal(seedNewFilteredRowTitle(data, { ...view, filters: [contains] }), undefined);
  assert.deepEqual(seedNewFilteredRowTitle(data, { ...view, filters: [contains], defaultTemplateId: null }), { name: 'Launch' });
});
test('multiple sorts keep nulls last and preserve stored row order; visibility preserves title', () => {
  const { data, view } = fixture();
  const original = data.rows.map((row) => row.id);
  view.sorts = [
    { propertyId: 'n', direction: 'desc' },
    { propertyId: 'name', direction: 'asc' },
  ];
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['a', 'b', 'c'],
  );
  view.sorts[0].direction = 'asc';
  assert.deepEqual(
    visibleRows(data, view).map((row) => row.id),
    ['b', 'a', 'c'],
  );
  assert.deepEqual(
    data.rows.map((row) => row.id),
    original,
  );
  view.propertyOrder = ['n', 'name', 'n'];
  view.hiddenProperties = ['name', 'n'];
  assert.equal(viewProperties(data, view)[0].id, 'name');
  assert.equal(
    viewProperties(data, view).some((property) => property.id === 'n'),
    false,
  );
});
test('summaries use typed values and handle empty, selected and date values', () => {
  assert.equal(aggregate([1, 2, null, ''], 'average'), 1.5);
  assert.equal(aggregate([], 'average'), null);
  assert.ok(Math.abs(Number(aggregate([true, false, true], 'percent_checked')) - 200 / 3) < 1e-10);
  assert.deepEqual(aggregate([['a', 'b'], ['a'], null], 'unique'), ['a', 'b']);
  assert.equal(
    aggregate(['2026-10-29', 'invalid', '2026-10-28'], 'earliest_date'),
    '2026-10-28T00:00:00.000Z',
  );
});
