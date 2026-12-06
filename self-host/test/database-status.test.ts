import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyDatabaseMutation,
  normalizeDatabase,
  validateLinkedDatabaseView,
} from '../../worker/src/lib/database';
import { chartValueKey, databaseRowValue, EMPTY_CHART_GROUP } from '../../worker/src/lib/database-chart';
import { databaseFixedGroupMembers, databaseGroupMembers } from '../../worker/src/lib/database-grouping';
import { linkedViewForCurrentSchema } from '../../worker/src/lib/database-linked';
import {
  databaseStatusCheckboxState,
  DEFAULT_NEW_STATUS_OPTION_ID,
  defaultStatusOption,
  defaultStatusOptions,
  nextDatabaseStatusCheckboxValue,
} from '../../worker/src/lib/database-status';
import { initialDatabaseData } from '../../worker/src/lib/page-creation';
import type { DbGroupSettings, DbProperty } from '../../worker/src/lib/database-types';

test('legacy status names migrate with stable IDs and no inference from color', () => {
  const data = normalizeDatabase({
    schema: { properties: [
      { id: 'title', name: 'Title', type: 'title' },
      { id: 'status', name: 'Progress', type: 'status', options: [
        { id: 'review', name: 'Review', color: 'green' },
        { id: 'running', name: '진행중', color: 'gray' },
        { id: 'finished', name: ' 완료 ', color: 'blue' },
        { id: 'explicit', name: 'Done', color: 'green', statusCategory: 'todo' },
      ] },
    ] },
    rows: [
      { id: 'a', cells: { title: 'A', status: ' 완료 ' } },
      { id: 'b', cells: { title: 'B', status: 'In Progress' } },
    ],
    views: [{ id: 'default', name: 'Board', type: 'board', groupBy: 'status' }],
  });
  const status = (data: ReturnType<typeof normalizeDatabase>) => data.schema.properties[1];
  assert.deepEqual(status(data).options?.map(({ id, statusCategory }) => [id, statusCategory]), [
    ['review', 'todo'], ['running', 'inProgress'], ['finished', 'complete'], ['explicit', 'todo'],
    [data.rows[1].cells.status, 'inProgress'],
  ]);
  assert.equal(data.rows[0].cells.status, 'finished');
  assert.equal(data.views[0].groupSettings, undefined);
  const renamed = applyDatabaseMutation(data, {
    type: 'property.update', id: 'status', patch: {
      options: status(data).options?.map(({ id, name, color }) => ({
        id, name: id === 'finished' ? 'Released' : name, color,
      })),
    },
  });
  assert.equal(renamed.rows[0].cells.status, 'finished');
  assert.equal(status(renamed).options?.find(({ id }) => id === 'finished')?.statusCategory, 'complete');
  const select = applyDatabaseMutation(renamed, {
    type: 'property.update', id: 'status', patch: { type: 'select' },
  });
  assert.equal(select.rows[0].cells.status, 'finished');
  assert.ok(status(select).options?.every((entry) => !Object.hasOwn(entry, 'statusCategory')));
});

test('new status properties seed localized choices without replacing historical options', () => {
  const initial = initialDatabaseData('Tasks');
  const add = { type: 'property.add' as const, property: { id: 'status', name: 'Status', type: 'status' as const } };
  const created = applyDatabaseMutation(initial, add);
  assert.deepEqual(created.schema.properties[1].options, defaultStatusOptions());
  assert.equal(created.schema.properties[1].statusDefaultOptionId, DEFAULT_NEW_STATUS_OPTION_ID);
  assert.deepEqual(applyDatabaseMutation(created, add), created);
  const priorEmpty = applyDatabaseMutation(initial, {
    ...add, property: { ...add.property, options: [] },
  });
  assert.deepEqual(priorEmpty.schema.properties[1].options, []);
  assert.equal(priorEmpty.schema.properties[1].statusDefaultOptionId, undefined);
  assert.deepEqual(applyDatabaseMutation(priorEmpty, add), priorEmpty);
  const board = initialDatabaseData('Tasks', 'board', 'ko');
  assert.equal(board.schema.properties[1].statusDefaultOptionId, 'todo');
  assert.deepEqual(board.schema.properties[1].options?.map(({ id, name, statusCategory }) => [id, name, statusCategory]), [
    ['todo', '시작 전', 'todo'], ['doing', '진행 중', 'inProgress'], ['done', '완료', 'complete'],
  ]);
  assert.deepEqual(board.views[0].groupSettings, { propertyId: 'status', mode: 'statusCategory' });
});

test('changing a status default preserves explicit options and protects the configured default from deletion', () => {
  const initial = initialDatabaseData('Tasks', 'board');
  const withRows = normalizeDatabase({
    ...initial,
    rows: [
      { id: 'missing', cells: { title: 'Missing' } },
      { id: 'null-status', cells: { title: 'Reset', status: null } },
      { id: 'assigned', cells: { title: 'Assigned', status: 'todo' } },
    ],
  });
  const update = (data: typeof withRows, patch: Partial<DbProperty>) =>
    applyDatabaseMutation(data, { type: 'property.update', id: 'status', patch });
  const effective = (data: typeof withRows) =>
    data.rows.map((row) => databaseRowValue(data, row, data.schema.properties[1]));
  const updated = update(withRows, { statusDefaultOptionId: 'done' });
  assert.deepEqual(effective(updated), ['done', 'done', 'todo']);
  assert.deepEqual(updated.rows, withRows.rows);
  assert.throws(() => update(updated, { statusDefaultOptionId: 'unknown' }), /Default status option not found/);
  const optionsWithoutDefault = updated.schema.properties[1].options?.filter(({ id }) => id !== 'done');
  for (const statusDefaultOptionId of [undefined, null, 'doing']) {
    assert.throws(() => update(updated, { options: optionsWithoutDefault, statusDefaultOptionId }),
      /The default status option cannot be deleted/);
  }
  const replacement = structuredClone(updated);
  replacement.schema.properties[1].options = optionsWithoutDefault;
  delete replacement.schema.properties[1].statusDefaultOptionId;
  assert.throws(() => normalizeDatabase(replacement, updated), /The default status option cannot be deleted/);

  const withoutDefault = update(updated, { statusDefaultOptionId: null });
  assert.deepEqual(effective(withoutDefault), [null, null, 'todo']);
  assert.equal(withoutDefault.schema.properties[1].statusDefaultOptionId, undefined);

  const removed = update(updated, {
    options: updated.schema.properties[1].options?.filter(({ id }) => id !== 'todo'),
  });
  assert.deepEqual(effective(removed), ['done', 'done', 'done']);
  assert.equal(removed.rows.find(({ id }) => id === 'assigned')?.cells.status, null);
  assert.deepEqual(effective(update(removed, { statusDefaultOptionId: 'doing' })), ['doing', 'doing', 'doing']);
});

test('status checkboxes expose the category state and toggle to the first option in the target category', () => {
  const status: DbProperty = {
    id: 'status', name: 'Status', type: 'status', options: [
      { id: 'backlog', name: 'Queued', color: 'green', statusCategory: 'todo' },
      { id: 'review', name: 'Review', color: 'gray', statusCategory: 'inProgress' },
      { id: 'published', name: 'Published', color: 'gray', statusCategory: 'complete' },
      { id: 'released', name: 'Released', color: 'gray', statusCategory: 'complete' },
    ],
  };
  for (const value of [null, '', 'missing', 'backlog', 'review', 'published', 'released']) {
    const state = value === 'review' ? 'mixed' : value === 'published' || value === 'released';
    assert.equal(databaseStatusCheckboxState(status, value), state, String(value));
    assert.equal(nextDatabaseStatusCheckboxValue(status, value), state === true ? 'backlog' : 'published');
  }
  const noComplete = { ...status, options: status.options?.filter((option) => option.statusCategory !== 'complete') };
  const noTodo = { ...status, options: status.options?.filter((option) => option.statusCategory !== 'todo') };
  assert.equal(nextDatabaseStatusCheckboxValue(noComplete, 'review'), undefined);
  assert.equal(nextDatabaseStatusCheckboxValue(noTodo, 'released'), undefined);
  assert.equal(nextDatabaseStatusCheckboxValue({ ...status, type: 'select' }, 'released'), undefined);
});

test('grouping status by category uses option order and leaves empty groups unassignable', () => {
  const status: DbProperty = { id: 'status', name: 'Status', type: 'status', options: [
    { id: 'build', name: 'Building', color: 'blue', statusCategory: 'inProgress' },
    { id: 'design', name: 'Design', color: 'purple', statusCategory: 'inProgress' },
    { id: 'backlog', name: 'Backlog', color: 'green', statusCategory: 'todo' },
  ] };
  const settings: DbGroupSettings = {
    propertyId: 'status', mode: 'statusCategory',
    order: ['statusCategory:inProgress', 'statusCategory:todo', 'statusCategory:complete'],
  };
  assert.equal(defaultStatusOption(status, 'inProgress')?.id, 'build');
  assert.equal(defaultStatusOption(status, 'complete'), undefined);
  assert.deepEqual(databaseGroupMembers(status, 'design', undefined, undefined, settings), [{
    key: 'statusCategory:inProgress', value: 'build', bucket: { kind: 'statusCategory', category: 'inProgress' },
  }]);
  assert.deepEqual(databaseGroupMembers(status, 'design'), [{ key: chartValueKey('design'), value: 'design' }]);
  assert.deepEqual(databaseGroupMembers(status, null, undefined, undefined, settings), [{
    key: EMPTY_CHART_GROUP, value: null,
  }]);
  assert.deepEqual(databaseFixedGroupMembers(status, undefined, settings).map(({ key, value }) => [key, value]), [
    ['statusCategory:todo', 'backlog'], ['statusCategory:inProgress', 'build'],
    ['statusCategory:complete', null], [EMPTY_CHART_GROUP, null],
  ]);
  const database = applyDatabaseMutation(initialDatabaseData('Tasks'), { type: 'property.add', property: status });
  const view = { ...database.views[0], type: 'board' as const, groupBy: 'status', groupSettings: settings };
  assert.deepEqual(validateLinkedDatabaseView(view, database).groupSettings, settings);
  assert.deepEqual(linkedViewForCurrentSchema(view, database).groupSettings, settings);
  const retyped = applyDatabaseMutation(database, {
    type: 'property.update', id: 'status', patch: { type: 'select' },
  });
  const repaired = linkedViewForCurrentSchema(view, retyped);
  assert.equal(repaired.groupSettings?.mode, undefined);
  assert.deepEqual(repaired.groupSettings?.order, []);
});
