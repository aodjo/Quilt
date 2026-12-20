import test from 'node:test';
import assert from 'node:assert/strict';
import type { DbData, DbProperty, DbRow, DbValue } from '../src/lib/api';
import {
  TABLE_CLIPBOARD_MIME,
  readTableClipboard,
  tableClipboardCell,
  writeTableClipboard,
} from '../src/lib/databaseTableClipboard';

function clipboard(entries: Record<string, string> = {}): DataTransfer {
  const data = new Map(Object.entries(entries));
  return {
    getData: (type: string) => data.get(type) ?? '',
    setData: (type: string, value: string) => data.set(type, value),
  } as unknown as DataTransfer;
}

const property = (id: string, type: DbProperty['type']): DbProperty => ({ id, name: id, type });
const row = (id: string, cells: Record<string, DbValue>): DbRow => ({
  id, cells, createdAt: '2026-12-04T01:00:00Z', updatedAt: '2026-12-04T01:00:00Z',
});
function data(properties: DbProperty[], rows: DbRow[] = []): DbData {
  return { version: 2, revision: 0, title: '', schema: { properties }, rows, views: [], defaultViewId: '' };
}

test('private clipboard round trips numbers, checkboxes, ISO date ranges and interior blanks', () => {
  const properties = [
    property('amount', 'number'), property('checked', 'checkbox'), property('notes', 'text'),
    property('deadline', 'date'), property('empty', 'text'),
  ];
  const rows = [
    row('source', { amount: 0, checked: false, notes: null, deadline: '2026-12-04/2026-12-11' }),
    row('trailing', {}),
  ];
  const database = data(properties, rows);
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', rows, properties, database);
  const matrix = readTableClipboard(clip)!;
  assert.equal(matrix.length, 1);
  assert.equal(matrix[0].length, 4);
  const context = { databaseId: 'source-db', data: database, choices: [] };
  assert.deepEqual(matrix[0].map((cell, index) => tableClipboardCell(cell, properties[index], context)),
    [0, false, null, '2026-12-04/2026-12-11']);
  assert.match(clip.getData('text/plain'), /^0\tfalse\t\t2026-12-04\/2026-12-11/);
});

test('copying a date range rollup uses its localized duration and keeps the endpoints for an internal date paste', () => {
  const rollup: DbProperty = {
    ...property('duration', 'rollup'),
    rollup: { relationPropertyId: 'relation', propertyId: 'deadline', aggregation: 'date_range' },
  };
  const source = row('source', {});
  const range = '2026-12-08T08:15:00+09:00/2026-12-08T11:15:00+09:00';
  const database = { ...data([rollup], [source]), computed: { [source.id]: { [rollup.id]: range } } };
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', [source], [rollup], database, undefined, 'ko');
  assert.equal(clip.getData('text/plain'), '3시간');
  assert.match(clip.getData('text/html'), /<td>3시간<\/td>/);
  const [[copied]] = readTableClipboard(clip)!;
  const context = { databaseId: 'source-db', data: database, choices: [] };
  assert.equal(tableClipboardCell(copied, property('notes', 'text'), context), '3시간');
  assert.equal(tableClipboardCell(copied, property('deadline', 'date'), context), range);
});

test('recognizes empty typed selections and leaves ordinary scalar text to the caller', () => {
  const properties = [property('notes', 'text')];
  const clip = clipboard();
  const rows = [row('empty', { notes: null })];
  writeTableClipboard(clip, 'source-db', rows, properties, data(properties, rows));
  assert.deepEqual(readTableClipboard(clip), []);
  assert.equal(readTableClipboard(clipboard({ 'text/plain': 'hello' })), undefined);
  assert.equal(readTableClipboard(clipboard({ 'text/plain': 'one\ttwo' })), undefined);
});

test('exports escaped TSV and HTML and parses quoted rectangular external TSV', () => {
  const properties = [property('one', 'text'), property('two', 'text')];
  const rows = [
    row('first', { one: 'first\tcolumn', two: 'a "quote"\nand <script>text</script>' }),
    row('second', { one: 'line two', two: '' }),
  ];
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', rows, properties, data(properties, rows));
  const plain = clip.getData('text/plain');
  assert.equal(plain, '"first\tcolumn"\t"a ""quote""\nand <script>text</script>"\nline two\t');
  assert.match(clip.getData('text/html'), /<br>and &lt;script&gt;text&lt;\/script&gt;/);
  const matrix = readTableClipboard(clipboard({
    [TABLE_CLIPBOARD_MIME]: '{"version":0}',
    'text/plain': `${plain}\r\n`,
  }))!;
  assert.deepEqual(matrix.map((line) => line.map(({ display }) => display)), [
    ['first\tcolumn', 'a "quote"\nand <script>text</script>'], ['line two', ''],
  ]);
  assert.equal(readTableClipboard(clipboard({ 'text/plain': '"open\tcolumn\nnext\tvalue' })), undefined);
  assert.equal(readTableClipboard(clipboard({ 'text/plain': 'one\ttwo\nthree' })), undefined);
});

test('maps option names across databases without trusting overlapping option IDs', () => {
  const input: DbProperty = {
    ...property('tags', 'multi_select'),
    options: [{ id: 'overlap', name: 'East, West', color: 'red' }, { id: 'source', name: 'Other', color: 'blue' }],
  };
  const output: DbProperty = {
    ...property('tags', 'multi_select'),
    options: [
      { id: 'overlap', name: 'Wrong value', color: 'red' },
      { id: 'mapped', name: 'East, West', color: 'green' },
      { id: 'other', name: 'Other', color: 'blue' },
    ],
  };
  const rows = [row('first', { tags: ['overlap', 'source'] })];
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', rows, [input], data([input], rows));
  const cell = readTableClipboard(clip)![0][0];
  const context = { data: data([output]), databaseId: 'destination-db', choices: [] };
  assert.deepEqual(tableClipboardCell(cell, output, context), ['mapped', 'other']);
  assert.deepEqual(tableClipboardCell({ display: 'East, West' }, output, context), ['mapped']);
  assert.equal(tableClipboardCell({ display: 'East, Missing' }, output, context), undefined);
});

test('keeps typed references scoped and validates values before overwriting', () => {
  const relation: DbProperty = { ...property('related', 'relation'), relation: { databaseId: 'target-db' } };
  const person = property('assignees', 'person');
  const file = property('supporting', 'file');
  const rows = [row('first', {
    related: ['target-row'], assignees: ['member-id'], supporting: ['/uploads/known.pdf'],
  })];
  const database = data([relation, person, file], rows);
  database.relationOptions = { related: [{ id: 'target-row', title: 'Target' }] };
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', rows, [relation, person, file], database,
    (property) => property.id === 'assignees' ? [{ id: 'member-id', title: 'Member Name' }] : []);
  const [related, assignees, supporting] = readTableClipboard(clip)![0];
  const same = { data: database, databaseId: 'source-db', choices: [{ id: 'member-id' }] };
  const other = { ...same, databaseId: 'other-db' };
  assert.match(clip.getData('text/plain'), /Target\tMember Name\t/);
  assert.deepEqual(tableClipboardCell(related, relation, other), ['target-row']);
  assert.equal(tableClipboardCell(related, { ...relation, relation: { databaseId: 'different' } }, same), undefined);
  assert.equal(tableClipboardCell(assignees, person, { ...same, choices: [] }), undefined);
  assert.deepEqual(tableClipboardCell(assignees, person, same), ['member-id']);
  assert.deepEqual(tableClipboardCell(assignees, person, other), ['member-id']);
  assert.equal(tableClipboardCell(assignees, person, { ...other, choices: [] }), undefined);
  assert.deepEqual(tableClipboardCell(supporting, file, same), ['/uploads/known.pdf']);
  assert.equal(tableClipboardCell(supporting, file, other), undefined);
  assert.equal(tableClipboardCell({ display: 'javascript:alert(1)' }, property('link', 'url'), same), undefined);
  assert.equal(tableClipboardCell({ display: '2026-04-31' }, property('date', 'date'), same), undefined);
  assert.equal(tableClipboardCell({ display: '1,250.5' }, property('value', 'number'), same), 1_250.5);
  assert.equal(tableClipboardCell({ display: '12,50' }, property('value', 'number'), same), undefined);
  assert.equal(tableClipboardCell({ display: 'false' }, property('boolean', 'checkbox'), same), false);
});

test('clipboard output omits inaccessible relation, person and audit identifiers', () => {
  const relation: DbProperty = { ...property('related', 'relation'), relation: { databaseId: 'target-db' } };
  const person = property('assignees', 'person');
  const created = property('created', 'created_by');
  const edited = property('edited', 'last_edited_by');
  const properties = [relation, person, created, edited];
  const record: DbRow = {
    ...row('source', { related: ['visible-row', 'hidden-row'], assignees: ['visible-user', 'hidden-user'] }),
    createdBy: 'hidden-author', updatedBy: 'visible-editor',
  };
  const database = data(properties, [record]);
  database.relationOptions = { related: [{ id: 'visible-row', title: 'Visible row' }] };
  const clip = clipboard();
  writeTableClipboard(clip, 'source-db', [record], properties, database, ({ id }) => {
    if (id === 'related') return [{ id: 'hidden-row', title: 'Stale choice' }];
    if (id === 'assignees') return [{ id: 'visible-user', title: 'Visible member' }];
    if (id === 'edited') return [{ id: 'visible-editor', title: 'Visible editor' }];
    return [];
  });
  const typed = clip.getData(TABLE_CLIPBOARD_MIME);
  assert.doesNotMatch(typed, /hidden-|Stale choice/);
  assert.deepEqual(readTableClipboard(clip)?.[0].map(({ source }) => source?.value), [
    ['visible-row'], ['visible-user'], null, 'visible-editor',
  ]);
  assert.equal(clip.getData('text/plain'), 'Visible row\tVisible member\t\tVisible editor');
  assert.doesNotMatch(clip.getData('text/html'), /hidden-|Stale choice/);
});
