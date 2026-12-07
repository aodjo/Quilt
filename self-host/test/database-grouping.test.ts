import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupBucketCellValue, groupBuckets, groupCellValue } from '../../client/src/lib/databaseGrouping';
import { parseDatabaseSnapshot } from '../../client/src/lib/databaseSnapshot';
import {
  applyDatabaseMutation,
  chartSafeDatabaseContent,
  DatabaseStructureLockedError,
  normalizeDatabase,
  validateLinkedDatabaseView,
} from '../../worker/src/lib/database';
import { chartValueKey, EMPTY_CHART_GROUP } from '../../worker/src/lib/database-chart';
import {
  databaseGroupMultiMode,
  databaseFixedGroupMembers,
  databaseGroupKeyStatus,
  databaseGroupMembers,
  databaseGroupModes,
  databaseGroupToday,
  getGroupProperty,
  isDatabaseGroupRange,
  projectDatabaseGroupSettings,
  supportsDatabaseGrouping,
} from '../../worker/src/lib/database-grouping';
import { linkedViewForCurrentSchema } from '../../worker/src/lib/database-linked';
import type { DbGroupSettings, DbProperty } from '../../worker/src/lib/database-types';

function fixture() {
  return normalizeDatabase({
    version: 2,
    schema: { properties: [
      { id: 'title', type: 'title', name: 'Title' },
      { id: 'check', type: 'checkbox', name: 'Checked' },
      { id: 'related', type: 'relation', name: 'Related', relation: { databaseId: 'target' } },
      { id: 'assignee', type: 'person', name: 'Assignee' },
      { id: 'state', type: 'status', name: 'State', options: [
        { id: 'next', name: 'Next', color: 'blue' },
        { id: 'done', name: 'Done', color: 'green' },
      ] },
      { id: 'tags', type: 'multi_select', name: 'Tags', options: [
        { id: 'a', name: 'Alpha', color: 'blue' },
        { id: 'b', name: 'Beta', color: 'green' },
        { id: 'c', name: 'Charlie', color: 'gray' },
      ] },
    ] },
    rows: [
      { id: 'one', cells: { title: 'One', state: 'next', tags: ['a', 'b'],
        related: ['available', 'private'], assignee: ['person'] } },
      { id: 'two', cells: { title: 'Two', state: 'done', tags: ['b'], check: true } },
      { id: 'three', cells: { title: 'Three' } },
    ],
    views: [
      { id: 'table', name: 'Table', type: 'table' },
      { id: 'board', name: 'Board', type: 'board' },
    ],
  });
}

test('board group settings follow the effective property, schema edits, and structure lock', () => {
  const data = fixture();
  assert.equal(getGroupProperty(data, data.views[1])?.id, 'state');
  const patch = {
    subGroupBy: 'tags',
    subGroupSettings: { propertyId: 'tags', hideEmpty: false },
    groupSettings: { propertyId: 'state', sort: 'manual' as const,
      order: [chartValueKey('next')], hidden: [chartValueKey('done')] },
  };
  const action = { type: 'view.update' as const, id: 'board', patch };
  const grouped = applyDatabaseMutation(data, action);
  assert.deepEqual(grouped.views[1].groupSettings, patch.groupSettings);
  assert.equal(getGroupProperty(grouped, grouped.views[1], 'subgroup')?.id, 'tags');
  assert.throws(() => applyDatabaseMutation({
    ...data, structureLock: {},
  }, action), DatabaseStructureLockedError);
  assert.throws(() => applyDatabaseMutation(data, {
    ...action,
    patch: { groupSettings: { propertyId: 'state', hidden: ['value:{}'] } },
  }), /Invalid group key/);
  const changedOptions = applyDatabaseMutation(grouped, {
    type: 'property.update', id: 'state', patch: { options: [{ id: 'next', name: 'Next', color: 'blue' }] },
  });
  assert.deepEqual(changedOptions.views[1].groupSettings?.hidden, []);
  const retyped = applyDatabaseMutation(grouped, {
    type: 'property.update', id: 'tags', patch: { type: 'created_by' },
  });
  assert.equal(retyped.views[1].subGroupSettings, undefined);
  assert.equal(linkedViewForCurrentSchema(grouped.views[1], retyped).subGroupBy, undefined);
  const deleted = applyDatabaseMutation(grouped, { type: 'property.delete', id: 'state' });
  assert.equal(deleted.views[1].groupSettings, undefined);
  assert.equal(linkedViewForCurrentSchema(grouped.views[1], deleted).groupSettings, undefined);
  const changed = applyDatabaseMutation(grouped, {
    type: 'view.update', id: 'board', patch: { groupBy: 'tags' },
  });
  assert.equal(changed.views[1].groupSettings, undefined);
  assert.equal(changed.views[1].subGroupBy, undefined);
});

test('all grouped layouts put multiselect rows in their individual membership groups', () => {
  const data = fixture();
  const tags = data.schema.properties.find(({ id }) => id === 'tags')!;
  const rows = data.rows.slice(0, 1);
  const options = { label: String, includeEmptyValues: true } as const;
  for (const type of ['table', 'board', 'gallery', 'list', 'timeline'] as const) {
    const groups = groupBuckets(data, rows, tags, null, {
      ...options, multiMode: databaseGroupMultiMode(type, tags),
    });
    assert.deepEqual(groups.map(({ value, rows }) => [value, rows.map(({ id }) => id)]), [
      ['a', ['one']], ['b', ['one']], ['c', []], [null, []],
    ]);
    assert.equal(groups[0].rows[0], groups[1].rows[0]);
  }
  assert.deepEqual(groupCellValue(tags, 'c', ['a', 'b'], 'a'), ['b', 'c']);
  assert.deepEqual(groupCellValue(tags, null, ['a', 'b'], 'a'), []);
  assert.deepEqual(groupCellValue(tags, ['a', 'b']), ['a', 'b']);
  const check = data.schema.properties.find(({ id }) => id === 'check')!;
  assert.deepEqual(groupBuckets(data, data.rows, check, null, options).map(({ value, rows }) =>
    [value, rows.map(({ id }) => id)]), [[true, ['two']], [false, ['one', 'three']]]);
  const formula = { id: 'formula', name: 'Formula', type: 'formula' as const };
  const calculated = { ...data, computed: { one: { formula: [null, 'text', 'text'] } } };
  const groups = groupBuckets(calculated, rows, formula, null, { ...options, multiMode: 'combined' });
  assert.deepEqual(groups[0]?.value, [null, 'text', 'text']);
  assert.equal(groups[0]?.key, 'list:[null,"text","text"]');
  assert.equal(groupCellValue(formula, groups[0].value), undefined);
});

test('membership projections keep only authorized group keys from saved and legacy settings', () => {
  const data = applyDatabaseMutation(fixture(), {
    type: 'view.update', id: 'table', patch: {
      groupBy: 'related',
      groupSettings: { propertyId: 'related', hidden: [
        'list:["available"]', 'list:["available","private"]', chartValueKey('private'), EMPTY_CHART_GROUP,
      ] },
    },
  });
  const grouped = applyDatabaseMutation(data, {
    type: 'view.update', id: 'board', patch: {
      subGroupBy: 'assignee',
      subGroupSettings: { propertyId: 'assignee', order: [chartValueKey('person')] },
    },
  });
  const safe = projectDatabaseGroupSettings({
    ...grouped,
    relationOptions: { related: [{ id: 'available', title: 'Public relation' }] },
  });
  assert.deepEqual(safe.views[0].groupSettings?.hidden, [chartValueKey('available'), EMPTY_CHART_GROUP]);
  assert.deepEqual(safe.views[1].subGroupSettings?.order, []);
  assert.deepEqual(grouped.views[0].groupSettings?.hidden, [
    chartValueKey('available'), chartValueKey('private'), EMPTY_CHART_GROUP,
  ]);
  const preview = JSON.parse(chartSafeDatabaseContent(JSON.stringify(grouped)));
  assert.deepEqual(preview.views[0].groupSettings?.hidden, [EMPTY_CHART_GROUP]);
  assert.deepEqual(preview.views[1].subGroupSettings?.order, []);
});

test('people and relations produce an occurrence per authorized member', () => {
  const data = fixture();
  for (const id of ['assignee', 'related'] as const) {
    const property = data.schema.properties.find((property) => property.id === id)!;
    const row = { ...data.rows[0], cells: { ...data.rows[0].cells, [id]: ['x', 'y', 'private'] } };
    const resolved = {
      ...data, rows: [row],
      relationOptions: { [id]: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }] },
    };
    const groups = groupBuckets(resolved, [row], property, null, {
      label: String, multiMode: databaseGroupMultiMode('table', property),
    });
    assert.deepEqual(groups.map(({ key, rows }) => [key, rows.map(({ id }) => id)]), [
      [chartValueKey('x'), ['one']], [chartValueKey('y'), ['one']],
    ]);
  }
});

test('filtered public linked snapshots keep only included values and fixed empty groups', () => {
  const data = applyDatabaseMutation(fixture(), {
    type: 'view.update', id: 'table', patch: {
      groupBy: 'title',
      groupSettings: { propertyId: 'title', order: [
        chartValueKey('One'), chartValueKey('Two'), EMPTY_CHART_GROUP,
      ] },
    },
  });
  const grouped = applyDatabaseMutation(data, {
    type: 'view.update', id: 'board', patch: {
      subGroupBy: 'tags',
      subGroupSettings: { propertyId: 'tags', order: [chartValueKey('c')] },
      groupSettings: { propertyId: 'state', hidden: [chartValueKey('done')] },
    },
  });
  const frozen = projectDatabaseGroupSettings(
    { ...grouped, rows: grouped.rows.slice(0, 1) }, { includedRowsOnly: true },
  );
  assert.deepEqual(frozen.views[0].groupSettings?.order, [chartValueKey('One'), EMPTY_CHART_GROUP]);
  assert.deepEqual(frozen.views[1].groupSettings?.hidden, [chartValueKey('done')]);
  assert.deepEqual(frozen.views[1].subGroupSettings?.order, [chartValueKey('c')]);
});

test('gallery, list, and timeline migrate legacy membership settings through writes and linked views', () => {
  for (const type of ['gallery', 'list', 'timeline'] as const) {
    assert.equal(supportsDatabaseGrouping(type), true);
    const data = fixture();
    const action = { type: 'view.update' as const, id: 'table', patch: {
      type,
      groupBy: 'tags',
      groupSettings: {
        propertyId: 'tags',
        order: [chartValueKey('c'), 'list:["b","a"]', 'list:["b"]'],
        hidden: ['list:["c"]', 'list:["a","b"]'],
      },
      subGroupBy: 'state',
      subGroupSettings: { propertyId: 'state', hidden: [chartValueKey('done')] },
    } };
    const updated = applyDatabaseMutation(data, action);
    const view = updated.views[0];
    assert.equal(getGroupProperty(updated, view)?.id, 'tags');
    assert.equal(view.subGroupBy, undefined);
    assert.equal(view.subGroupSettings, undefined);
    assert.deepEqual(view.groupSettings, {
      propertyId: 'tags',
      order: ['c', 'b', 'a'].map(chartValueKey),
      hidden: [chartValueKey('c')],
    });
    assert.deepEqual(validateLinkedDatabaseView(view, updated).groupSettings, view.groupSettings);
    assert.deepEqual(linkedViewForCurrentSchema(view, updated).groupSettings, view.groupSettings);
    assert.deepEqual(
      linkedViewForCurrentSchema({ ...view, groupSettings: action.patch.groupSettings }, data).groupSettings,
      view.groupSettings,
    );
    const copy = applyDatabaseMutation(updated, { type: 'view.duplicate', id: 'table', newId: 'copy' });
    assert.deepEqual(copy.views.find(({ id }) => id === 'copy')?.groupSettings, view.groupSettings);
    const changed = applyDatabaseMutation(copy, { type: 'property.delete', id: 'tags' });
    assert.equal(changed.views[0].groupSettings, undefined);
    assert.equal(linkedViewForCurrentSchema(view, changed).groupSettings, undefined);
    assert.equal(linkedViewForCurrentSchema(view, changed).groupBy, undefined);
  }
  for (const type of ['calendar', 'chart'] as const) {
    assert.equal(supportsDatabaseGrouping(type), false);
    assert.equal(databaseGroupMultiMode(type, { type: 'title' }), undefined);
  }
});

test('computed linear group settings validate canonical arrays and project visible keys', () => {
  const data = applyDatabaseMutation(fixture(), {
    type: 'property.add', property: { id: 'formula', name: 'Calculation', type: 'formula', formula: '1' },
  });
  const update = { type: 'view.update' as const, id: 'table', patch: {
    type: 'timeline' as const, groupBy: 'formula',
    groupSettings: { propertyId: 'formula', hidden: ['list:[null,"current"]', 'list:["private"]'] },
  } };
  const grouped = applyDatabaseMutation(data, update);
  assert.throws(() => applyDatabaseMutation(data, {
    ...update, patch: { ...update.patch, groupSettings: { propertyId: 'formula', hidden: ['list:[{}]'] } },
  }), /Invalid group key/);
  assert.deepEqual(grouped.views[0].groupSettings, update.patch.groupSettings);
  const projected = projectDatabaseGroupSettings({
    ...grouped,
    computed: { one: { formula: [null, 'current'] } },
  });
  assert.deepEqual(projected.views[0].groupSettings?.hidden, ['list:[null,"current"]']);
  assert.deepEqual(JSON.parse(chartSafeDatabaseContent(JSON.stringify(grouped)))
    .views[0].groupSettings.hidden, []);
});

test('initial grouping groups Unicode prefixes and keeps synthetic targets read-only', () => {
  const property: DbProperty = { id: 'title', name: 'Title', type: 'title' };
  const settings: DbGroupSettings = { propertyId: property.id, mode: 'initial' };
  const group = (value: string | null) => databaseGroupMembers(property, value, 'combined', undefined, settings)[0];
  assert.deepEqual(group(' apple'), { key: 'initial:"A"', value: null, bucket: { kind: 'initial', initial: 'A' } });
  assert.equal(group('Apple').key, group('apple').key);
  assert.equal(group('한글').key, group('한글').key);
  assert.equal(group('2 tasks').key, 'initial:"2"');
  for (const value of ['# Heading', '😀 Party', '  '])
    assert.deepEqual(group(value), { key: 'initial:other', value: null, bucket: { kind: 'otherInitial' } });
  assert.equal(group('').key, EMPTY_CHART_GROUP);
  assert.equal(group(null).key, EMPTY_CHART_GROUP);
});

test('date-range rollups group by their start while exact groups remain readable', () => {
  const rollup = {
    id: 'duration', name: 'Duration', type: 'rollup',
    rollup: { relationPropertyId: 'related', propertyId: 'day', aggregation: 'date_range' },
  } satisfies DbProperty;
  const data = applyDatabaseMutation(fixture(), { type: 'property.add', property: rollup });
  const raw = '2026-12-07T08:15:00+09:00/2027-01-10';
  const now = new Date('2026-12-06T16:00:00Z');
  assert.deepEqual(databaseGroupModes(rollup), ['relative', 'day', 'week', 'month', 'year', 'exact']);
  const settings: DbGroupSettings = {
    propertyId: rollup.id, mode: 'relative', sort: 'desc', timeZone: 'Asia/Seoul', hidden: ['relative:today'],
  };
  const grouped = applyDatabaseMutation(data, { type: 'view.update', id: 'table',
    patch: { groupBy: rollup.id, groupSettings: settings } });
  assert.deepEqual(grouped.views[0].groupSettings, settings);
  assert.equal(databaseGroupMembers(rollup, raw, 'combined', undefined, settings, now)[0].key, 'relative:today');
  assert.equal(databaseGroupMembers(rollup, raw, 'combined', undefined, { ...settings, mode: 'day' }, now)[0].key,
    'date:day:2026-12-07');
  const weekly: DbGroupSettings = { ...settings, mode: 'week', hidden: ['date:week:2026-12-06'] };
  assert.equal(databaseGroupMembers(rollup, raw, undefined, undefined, weekly, now)[0].key,
    'date:week:2026-12-06');
  assert.equal(databaseGroupKeyStatus(rollup, 'date:week:2026-12-06', undefined, weekly), 'valid');
  const board = applyDatabaseMutation(grouped, { type: 'view.update', id: 'board',
    patch: { groupBy: rollup.id, groupSettings: weekly } });
  assert.equal(getGroupProperty(board, board.views[1])?.id, rollup.id);
  assert.deepEqual(board.views[1].groupSettings, weekly);
  assert.equal(databaseGroupMembers(rollup, raw, 'combined', undefined, { ...settings, mode: 'exact' }, now)[0].key,
    chartValueKey(raw));
  const legacySettings = { propertyId: rollup.id, mode: 'exact', sort: 'manual', order: [chartValueKey(raw)] } as const;
  const legacy = applyDatabaseMutation(data, { type: 'view.update', id: 'table',
    patch: { groupBy: rollup.id, groupSettings: { ...legacySettings, order: [...legacySettings.order] } } });
  assert.deepEqual(legacy.views[0].groupSettings, legacySettings);
  const changed = applyDatabaseMutation(board, { type: 'property.update', id: rollup.id,
    patch: { rollup: { ...rollup.rollup, aggregation: 'latest_date' } } });
  assert.equal(changed.views[0].groupBy, rollup.id);
  assert.equal(changed.views[1].groupBy, undefined);
  assert.equal(changed.views[1].groupSettings, undefined);
  assert.deepEqual(changed.views[0].groupSettings, { propertyId: rollup.id, sort: 'desc' });
  const linkedTable = linkedViewForCurrentSchema(grouped.views[0], changed);
  assert.deepEqual(linkedTable.groupSettings, { propertyId: rollup.id, sort: 'desc', hidden: [] });
  const linkedBoard = linkedViewForCurrentSchema(board.views[1], changed);
  assert.equal(linkedBoard.groupBy, undefined);
  assert.equal(linkedBoard.groupSettings, undefined);
  const renamedBoard = validateLinkedDatabaseView({ ...linkedBoard, name: 'Renamed' }, changed, linkedBoard);
  assert.equal(getGroupProperty(changed, renamedBoard)?.id, 'state');
  assert.equal(renamedBoard.groupSettings, undefined);
  assert.deepEqual(databaseGroupModes(changed.schema.properties.find(({ id }) => id === rollup.id)!), ['exact']);
});

test('date grouping uses calendar boundaries and a configured relative time zone', () => {
  const property: DbProperty = { id: 'date', name: 'Date', type: 'date' };
  const now = new Date('2026-10-31T15:30:00Z');
  const group = (value: string, mode: DbGroupSettings['mode'], timeZone?: string) =>
    databaseGroupMembers(property, value, 'combined', undefined, { propertyId: 'date', mode, timeZone }, now)[0];
  assert.equal(databaseGroupToday(now), '2026-10-31');
  assert.equal(databaseGroupToday(now, 'Asia/Seoul'), '2026-11-01');
  assert.deepEqual(group('2026-11-20T23:50:00-05:00/2026-11-21T23:59:00-05:00', 'week'), {
    key: 'date:week:2026-11-15', value: '2026-11-15',
    bucket: { kind: 'date', mode: 'week', start: '2026-11-15', end: '2026-11-21' },
  });
  assert.equal(group('2026-11-22', 'week').key, 'date:week:2026-11-22');
  assert.deepEqual(group('2027-01-01', 'week'), {
    key: 'date:week:2026-12-27', value: '2026-12-27',
    bucket: { kind: 'date', mode: 'week', start: '2026-12-27', end: '2027-01-02' },
  });
  assert.equal(group('2026-02-17', 'month').key, 'date:month:2026-02-01');
  assert.equal(group('2026-02-17T23:50:00-05:00', 'day').key, 'date:day:2026-02-17');
  assert.equal(group('2026-02-17', 'year').key, 'date:year:2026-01-01');
  assert.equal(group('2026-11-01', 'relative').key, 'relative:tomorrow');
  assert.equal(group('2026-11-01', 'relative', 'Asia/Seoul').key, 'relative:today');
  const systemDate: DbProperty = { ...property, type: 'created_time' };
  assert.deepEqual(databaseGroupMembers(systemDate, '2026-10-31T15:30:00Z', 'combined', undefined, {
    propertyId: 'date', mode: 'day', timeZone: 'Asia/Seoul',
  }, now)[0], {
    key: 'date:day:2026-11-01', value: null,
    bucket: { kind: 'date', mode: 'day', start: '2026-11-01', end: '2026-11-01' },
  });
  const cases = [
    ['2026-10-02', 'last30Days'], ['2026-10-24', 'last30Days'], ['2026-10-25', 'last7Days'],
    ['2026-10-30', 'last7Days'], ['2026-10-31', 'yesterday'], ['2026-11-02', 'tomorrow'],
    ['2026-11-03', 'next7Days'], ['2026-11-08', 'next7Days'], ['2026-11-09', 'next30Days'],
    ['2026-12-01', 'next30Days'],
  ];
  for (const [date, period] of cases)
    assert.equal(group(date, 'relative', 'Asia/Seoul').key, `relative:${period}`, date);
  assert.deepEqual(group('2026-12-02', 'relative', 'Asia/Seoul'), {
    key: 'date:month:2026-12-01', value: '2026-12-02',
    bucket: { kind: 'date', mode: 'month', start: '2026-12-02', end: '2026-12-31' },
  });
  assert.deepEqual(group('2026-10-01', 'relative', 'Asia/Seoul'), {
    key: 'date:month:2026-10-01', value: '2026-10-01',
    bucket: { kind: 'date', mode: 'month', start: '2026-10-01', end: '2026-10-01' },
  });
});

test('existing Monday date buckets preserve membership and visibility in native, linked, and frozen views', () => {
  const date: DbProperty = { id: 'date', name: 'Date', type: 'date' };
  let data = applyDatabaseMutation(fixture(), { type: 'property.add', property: date });
  data = applyDatabaseMutation(data, { type: 'row.update', id: 'one', cells: { date: '2026-12-06' } });
  data = applyDatabaseMutation(data, { type: 'row.update', id: 'two', cells: { date: '2026-12-07' } });
  const sunday: DbGroupSettings = { propertyId: 'date', mode: 'week', sort: 'asc', hidden: ['date:week:2026-12-06'] };
  const unchangedLegacy: DbGroupSettings = {
    propertyId: 'date', mode: 'week', sort: 'manual',
    order: ['date:week:2026-12-07', 'date:week:2026-11-30'], hidden: ['date:week:2026-12-07'],
  };
  const monday: DbGroupSettings = { ...unchangedLegacy, weekStartsOn: 1 };
  const inactiveLegacy = { ...unchangedLegacy, mode: 'day' as const, order: [], hidden: [] };
  const newView = { ...data.views[0], groupBy: 'date', groupSettings: sunday };
  const legacyView = { ...data.views[1], groupBy: 'date', groupSettings: unchangedLegacy };
  const legacySnapshot = JSON.stringify({ ...data, views: [newView, legacyView] });

  const normalized = normalizeDatabase(JSON.parse(legacySnapshot));
  assert.deepEqual(normalized.views[0].groupSettings, sunday);
  assert.deepEqual(normalized.views[1].groupSettings, monday);
  assert.deepEqual(parseDatabaseSnapshot(legacySnapshot)?.views[1].groupSettings, monday);
  assert.deepEqual(linkedViewForCurrentSchema(legacyView, data).groupSettings, monday);
  assert.deepEqual(validateLinkedDatabaseView(legacyView, data).groupSettings, monday);
  assert.deepEqual(validateLinkedDatabaseView(newView, data).groupSettings, sunday);
  assert.deepEqual(linkedViewForCurrentSchema({ ...legacyView, groupSettings: inactiveLegacy }, data).groupSettings, inactiveLegacy);

  const changed = applyDatabaseMutation(normalized, {
    type: 'view.update', id: 'board', patch: { name: 'Renamed board' },
  });
  assert.deepEqual(changed.views[1].groupSettings, monday);
  const mondayGroups = groupBuckets(changed, changed.rows, date, monday, { label: String });
  assert.deepEqual(mondayGroups.map(({ key, rows }) => [key, rows.map(({ id }) => id)]), [
    ['date:week:2026-12-07', ['two']], ['date:week:2026-11-30', ['one']], [EMPTY_CHART_GROUP, ['three']],
  ]);

  // Both views of one published source can use different boundaries.
  const publication = projectDatabaseGroupSettings({ ...changed, rows: changed.rows.slice(0, 1) }, { includedRowsOnly: true });
  assert.deepEqual(publication.views[0].groupSettings, sunday);
  assert.deepEqual(publication.views[1].groupSettings, { ...monday, order: ['date:week:2026-11-30'], hidden: [] });
  assert.deepEqual(parseDatabaseSnapshot(JSON.stringify(publication))?.views[1].groupSettings, publication.views[1].groupSettings);

  const staleKeys = {
    ...legacyView, groupSettings: { ...unchangedLegacy, hidden: ['date:week:2026-12-06', 'date:week:2026-12-07'] },
  };
  assert.deepEqual(validateLinkedDatabaseView(staleKeys, data).groupSettings, monday);
  assert.throws(() => validateLinkedDatabaseView({
    ...newView, groupSettings: { ...sunday, hidden: ['date:week:2026-12-08'] },
  }, data), /Invalid group key/);
  assert.equal(databaseGroupMembers(date, '2026-12-06', undefined, undefined, monday)[0].key, 'date:week:2026-11-30');
  assert.equal(databaseGroupMembers(date, '2026-12-06', undefined, undefined, { propertyId: 'date', mode: 'week' })[0].key,
    'date:week:2026-12-06');
});

test('created and edited timestamps group read-only on Sunday-based boards', () => {
  const fixtureData = fixture();
  const properties = [
    { id: 'created', name: 'Created', type: 'created_time' },
    { id: 'edited', name: 'Edited', type: 'last_edited_time' },
  ] as const;
  const data = normalizeDatabase({
    ...fixtureData,
    schema: { properties: [...fixtureData.schema.properties, ...properties] },
    rows: fixtureData.rows.map((row, index) => ({
      ...row,
      createdAt: index === 0 ? '2026-12-05T15:01:00Z' : '2026-12-06T09:00:00Z',
      updatedAt: index === 0 ? '2026-12-05T15:02:00Z' : '2026-12-06T10:00:00Z',
    })),
  });
  for (const property of properties) {
    const settings: DbGroupSettings = {
      propertyId: property.id, mode: 'week', timeZone: 'Asia/Seoul', sort: 'asc',
    };
    const board = applyDatabaseMutation(data, {
      type: 'view.update', id: 'board', patch: { groupBy: property.id, groupSettings: settings },
    });
    assert.ok(databaseGroupModes(property).includes('relative'));
    assert.equal(getGroupProperty(board, board.views[1])?.id, property.id);
    const subgroup = applyDatabaseMutation(data, {
      type: 'view.update', id: 'board', patch: { subGroupBy: property.id, subGroupSettings: settings },
    });
    assert.equal(getGroupProperty(subgroup, subgroup.views[1], 'subgroup')?.id, property.id);
    assert.deepEqual(linkedViewForCurrentSchema(subgroup.views[1], subgroup).subGroupSettings, settings);
    assert.deepEqual(linkedViewForCurrentSchema(board.views[1], board).groupSettings, settings);
    const groups = groupBuckets(board, board.rows, property, settings, { label: String });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].key, 'date:week:2026-12-06');
    assert.deepEqual(groups[0].rows.map(({ id }) => id), ['one', 'two', 'three']);
    assert.equal(groupBucketCellValue(property, groups[0]), undefined);

    const reordered = applyDatabaseMutation(board, {
      type: 'view.row.move', id: 'board', rowId: 'two', beforeId: 'one',
    });
    assert.deepEqual(reordered.views[1].rowOrder, ['two', 'one', 'three']);
    assert.deepEqual(reordered.rows, board.rows);
    assert.throws(() => applyDatabaseMutation(board, {
      type: 'view.row.boardMove', id: 'board', rowId: 'two', beforeId: 'one',
      cells: { [property.id]: '2026-12-13T00:00:00Z' }, expectedRevision: board.revision,
    }), /Computed properties are read-only/);

    const legacySettings = { ...settings, hidden: ['date:week:2026-11-30'] };
    const legacyView = { ...board.views[1], groupSettings: legacySettings };
    const legacy: DbGroupSettings = { ...legacySettings, weekStartsOn: 1 };
    assert.deepEqual(linkedViewForCurrentSchema(legacyView, board).groupSettings, legacy);
    const frozen = parseDatabaseSnapshot(JSON.stringify({ ...board, views: [board.views[0], legacyView] }));
    assert.deepEqual(frozen?.views[1].groupSettings, legacy);
    assert.equal(groupBuckets(board, board.rows, property, legacy, { label: String })[0].key, 'date:week:2026-11-30');
  }
});

test('numeric ranges use exclusive max boundaries, clipped ends, and bounded decimal steps', () => {
  const property: DbProperty = { id: 'number', name: 'Number', type: 'number' };
  const settings: DbGroupSettings = { propertyId: 'number', mode: 'numberRange', range: { min: 0, max: 0.35, step: 0.1 } };
  const group = (value: number) => databaseGroupMembers(property, value, 'combined', undefined, settings)[0];
  assert.equal(group(-1).key, 'numberRange:outside');
  assert.equal(group(0).key, 'numberRange:[0,0.1]');
  assert.equal(group(0.1).key, 'numberRange:[0.1,0.2]');
  assert.equal(group(0.29).key, 'numberRange:[0.2,0.3]');
  assert.deepEqual(group(0.3), {
    key: 'numberRange:[0.3,0.35]', value: 0.3,
    bucket: { kind: 'numberRange', min: 0.3, max: 0.35, inclusiveMax: false },
  });
  assert.equal(group(0.35).key, 'numberRange:outside');
  assert.equal(group(1).key, 'numberRange:outside');
  assert.equal(databaseFixedGroupMembers(property, 'combined', settings).length, 6);
  assert.equal(isDatabaseGroupRange({ min: 0, max: 200, step: 1 }), true);
  assert.equal(isDatabaseGroupRange({ min: 0, max: 201, step: 1 }), false);
  assert.equal(isDatabaseGroupRange({ min: 0, max: 1, step: 0 }), false);
  assert.equal(isDatabaseGroupRange({ min: 1, max: 0, step: 1 }), false);
  assert.equal(isDatabaseGroupRange({ min: 0, max: Infinity, step: 1 }), false);
});

test('bucket configs validate writes, clean stale linked keys, and project mode-specific computed values', () => {
  let data = fixture();
  for (const property of [
    { id: 'date', name: 'Date', type: 'date' },
    { id: 'formula', name: 'Formula', type: 'formula', formula: '1' },
  ] as const) data = applyDatabaseMutation(data, { type: 'property.add', property });
  const configure = (settings: DbGroupSettings) => applyDatabaseMutation(data, {
    type: 'view.update', id: 'table', patch: { groupBy: settings.propertyId, groupSettings: settings },
  });
  assert.throws(() => configure({ propertyId: 'date', mode: 'initial' }), /Unsupported group mode/);
  assert.throws(() => configure({ propertyId: 'date', mode: 'relative', timeZone: 'Bad/Invalid' }), /Invalid group time zone/);
  assert.throws(() => configure({ propertyId: 'formula', mode: 'numberRange', range: { min: 0, max: 250, step: 1 } }), /Invalid group range/);
  assert.throws(() => configure({ propertyId: 'formula', mode: 'numberRange', order: ['numberRange:[1,2,3]'] }), /Invalid group key/);
  const zoned = configure({ propertyId: 'date', mode: 'relative', timeZone: 'Asia/Seoul' });
  assert.deepEqual(linkedViewForCurrentSchema(zoned.views[0], zoned).groupSettings, zoned.views[0].groupSettings);
  const range = { min: 0, max: 20, step: 10 };
  const numberMode = configure({
    propertyId: 'formula', mode: 'numberRange', range,
    order: ['numberRange:[0,10]', 'numberRange:[10,20]', 'numberRange:[20,30]', chartValueKey(12)],
  });
  assert.deepEqual(numberMode.views[0].groupSettings?.order, ['numberRange:[0,10]', 'numberRange:[10,20]']);
  const formula = data.schema.properties.find(({ id }) => id === 'formula')!;
  assert.deepEqual(databaseGroupMembers(formula, 12, 'combined', undefined,
    numberMode.views[0].groupSettings)[0], {
    key: 'numberRange:[10,20]', value: null,
    bucket: { kind: 'numberRange', min: 10, max: 20, inclusiveMax: false },
  });
  const initialMode = configure({ propertyId: 'formula', mode: 'initial', order: ['initial:"V"', 'initial:"P"'] });
  const projected = projectDatabaseGroupSettings({
    ...numberMode, views: [numberMode.views[0], { ...initialMode.views[0], id: 'initial' }],
    computed: { one: { formula: 'Visible' } },
  }, { includedRowsOnly: true });
  assert.deepEqual(projected.views[0].groupSettings?.order, ['numberRange:[0,10]', 'numberRange:[10,20]']);
  assert.deepEqual(projected.views[1].groupSettings?.order, ['initial:"V"']);
  const retyped = applyDatabaseMutation(numberMode, {
    type: 'property.update', id: 'formula', patch: { type: 'text' },
  });
  const linked = linkedViewForCurrentSchema(numberMode.views[0], retyped);
  assert.equal(linked.groupSettings?.mode, undefined);
  assert.equal(linked.groupSettings?.range, undefined);
  assert.deepEqual(linked.groupSettings?.order, []);
});
