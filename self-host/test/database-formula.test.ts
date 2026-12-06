import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDatabase, validateFormula } from '../../worker/src/lib/database-formula';
import type {
  DbAggregation,
  DbData,
  DbProperty,
  DbRow,
  DbValue,
} from '../../worker/src/lib/database-types';

const fixed = new Date('2026-10-29T12:34:56.000Z');
function database(properties: DbProperty[], rows: DbRow[] = [row('one', {})]): DbData {
  return {
    version: 2,
    revision: 1,
    title: 'Database',
    schema: { properties },
    rows,
    views: [],
    defaultViewId: '',
  };
}
function row(id: string, cells: Record<string, DbValue>): DbRow {
  return {
    id,
    cells,
    createdAt: '2026-01-01T09:00:00.000Z',
    updatedAt: '2026-10-29T09:30:00.000Z',
    createdBy: 'creator',
    updatedBy: 'editor',
  };
}
function formula(
  source: string,
  cells: Record<string, DbValue> = {},
): { value: DbValue; error?: string } {
  const properties: DbProperty[] = Object.keys(cells).map((id) => ({
    id,
    name: id,
    type: typeof cells[id] === 'number' ? 'number' : 'text',
  }));
  properties.push({ id: 'calculation', name: 'Calculation', type: 'formula', formula: source });
  const result = evaluateDatabase(database(properties, [row('one', cells)]), {}, fixed);
  return { value: result.computed.one!.calculation!, error: result.errors.one?.calculation };
}

test('formula parser implements precedence, lazy conditionals and typed property dependencies', () => {
  const cases: Array<[string, DbValue]> = [
    ['2 + 3 * 4', 14],
    ['(2 + 3) * 4', 20],
    ['2 ^ 3 ^ 2', 512],
    ['-2 ^ 2', -4],
    ['true ? 5 : 1 / 0', 5],
    ['if(false, 1 / 0, 8)', 8],
    ['ifs(false, 1 / 0, true, 9, 0)', 9],
    ['false and 1 / 0 == 2', false],
    ['true || 1 / 0 == 2', true],
    ['not(false)', true],
    ['if(and(true, !false), "ok", "bad")', 'ok'],
    ['"한글 " + "텍스트"', '한글 텍스트'],
  ];
  for (const [source, expected] of cases) {
    assert.equal(validateFormula(source), null, source);
    const result = formula(source);
    assert.equal(result.error, undefined, source);
    assert.deepEqual(result.value, expected, source);
  }
  const data = database(
    [
      { id: 'price', name: '금액', type: 'number' },
      { id: 'tax', name: '세금', type: 'formula', formula: 'round(prop("금액") * 0.1, 2)' },
      { id: 'total', name: '합계', type: 'formula', formula: 'prop("금액") + prop("세금")' },
    ],
    [row('one', { price: 42.5 })],
  );
  const original = structuredClone(data),
    result = evaluateDatabase(data, {}, fixed);
  assert.equal(result.computed.one!.tax, 4.25);
  assert.equal(result.computed.one!.total, 46.75);
  assert.deepEqual(data, original);
});

test('formula text, numeric and list functions preserve explicit types and lazy list contexts', () => {
  const cases: Array<[string, DbValue]> = [
    ['sum([1, 2, 3])', 6],
    ['average([1, 2, 6])', 3],
    ['min(3, [2, 8])', 2],
    ['max([1, 9])', 9],
    ['concat("한글", " ", format(42))', '한글 42'],
    ['concat([1, 2], [3])', [1, 2, 3]],
    ['[1, 2, 3].map(current * 2 + index)', [2, 5, 8]],
    ['filter([1, 2, 3], current > 1)', [2, 3]],
    ['some([1, 2, 3], current == 2)', true],
    ['every([1, 2], current > 0)', true],
    ['find([4, 7], current > 5)', 7],
    ['findIndex([4, 7], current > 5)', 1],
    ['join(unique(["a", "a", "b"]), " / ")', 'a / b'],
    ['sort([3, 1, 2]).reverse()', [3, 2, 1]],
    ['at(["a", "b"], -1)', 'b'],
    ['slice("한글abc", 0, 2)', '한글'],
    ['length("👩한글")', 3],
    ['contains(["a", "b"], "b")', true],
    ['replaceAll("a$b$a", "$", "$$")', 'a$$b$$a'],
    ['toNumber("12.5")', 12.5],
    ['toNumber("")', null],
    ['toNumber(true)', 1],
    ['empty(0)', true],
    ['empty([])', true],
  ];
  for (const [source, expected] of cases) {
    const result = formula(source);
    assert.equal(result.error, undefined, source);
    assert.deepEqual(result.value, expected, source);
  }
});

test('formulas read choice labels, keep tag order, and resolve implicit statuses without changing raw cells', () => {
  const data = database([
    { id: 'status-id', name: '상태', type: 'status', statusDefaultOptionId: 'queued-id', options: [
      { id: 'queued-id', name: '대기', color: 'gray', statusCategory: 'todo' },
      { id: 'done-id', name: '완료', color: 'green', statusCategory: 'complete' },
    ] },
    { id: 'priority-id', name: '우선순위', type: 'select', options: [
      { id: 'high-id', name: '높음', color: 'orange' },
    ] },
    { id: 'tags-id', name: '태그', type: 'multi_select', options: [
      { id: 'work-id', name: '업무', color: 'blue' },
      { id: 'review-id', name: '검토', color: 'purple' },
    ] },
    { id: 'statusName', name: 'Status name', type: 'formula', formula: 'prop("상태")' },
    { id: 'priorityName', name: 'Priority name', type: 'formula', formula: 'prop("priority-id")' },
    { id: 'tagNames', name: 'Tag names', type: 'formula', formula: 'prop("태그")' },
    { id: 'check', name: 'Check', type: 'formula',
      formula: 'prop("Status name") == "완료" and prop("우선순위") == "높음" and prop("태그").includes("검토")' },
  ], [
    row('selected', { 'status-id': 'done-id', 'priority-id': 'high-id', 'tags-id': ['review-id', 'work-id'] }),
    row('unset', {}),
  ]);
  const original = structuredClone(data);
  const result = evaluateDatabase(data, {}, fixed);
  assert.deepEqual({ ...result.computed.selected }, {
    'status-id': 'done-id', 'priority-id': 'high-id', 'tags-id': ['review-id', 'work-id'],
    statusName: '완료', priorityName: '높음', tagNames: ['검토', '업무'], check: true,
  });
  assert.equal(result.computed.unset!.statusName, '대기');
  assert.equal(result.computed.unset!.priorityName, null);
  assert.deepEqual(result.computed.unset!.tagNames, []);
  assert.equal(result.computed.unset!.check, false);
  assert.deepEqual(Object.keys(result.errors), []);
  assert.deepEqual(data, original);
});

test('date math is deterministic in UTC, clamps month ends and rejects invalid calendar values', () => {
  const cases: Array<[string, DbValue]> = [
    ['today()', '2026-10-29'],
    ['now()', fixed.toISOString()],
    ['dateAdd("2026-01-31", 1, "months")', '2026-02-28'],
    ['dateAdd("2024-02-29", 1, "years")', '2025-02-28'],
    ['dateSubtract("2026-03-01", 1, "days")', '2026-02-28'],
    ['dateBetween("2026-10-29", "2026-10-01", "days")', 28],
    ['dateBetween("2026-10-01", "2026-10-29", "days")', -28],
    ['dateBetween("2026-02-28", "2026-01-31", "months")', 1],
    ['dateStart(dateRange("2026-01-01", "2026-01-05"))', '2026-01-01'],
    ['dateEnd(dateRange("2026-01-01", "2026-01-05"))', '2026-01-05'],
    ['dateEnd("2026-01-01")', '2026-01-01'],
    ['formatDate(now(), "YYYY-MM-DD [at] HH:mm:ss")', '2026-10-29 at 12:34:56'],
    ['month(today())', 10],
    ['year(today())', 2026],
    ['day(today())', 4],
    ['timestamp("1970-01-01")', 0],
    ['fromTimestamp(0)', '1970-01-01T00:00:00.000Z'],
  ];
  for (const [source, expected] of cases) {
    const result = formula(source);
    assert.equal(result.error, undefined, source);
    assert.equal(result.value, expected, source);
  }
  for (const source of [
    'parseDate("2026-02-31")',
    'dateAdd("no-date", 1, "days")',
    'dateAdd(today(), 1, "fortnights")',
    'dateRange("2026-01-05", "2026-01-01")',
  ])
    assert.match(formula(source).error ?? '', /date|unit/i, source);
});

test('authorized relation rows and rollups resolve computed values without exposing unavailable targets', () => {
  const related = database(
    [
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'double', name: 'Double', type: 'formula', formula: 'prop("Amount") * 2' },
      { id: 'done', name: 'Done', type: 'checkbox' },
      { id: 'due', name: 'Due', type: 'date' },
    ],
    [
      row('a', { amount: 10, done: true, due: '2026-10-02' }),
      row('b', { amount: 30, done: false, due: '2026-10-20' }),
    ],
  );
  const properties: DbProperty[] = [
    { id: 'links', name: 'Links', type: 'relation', relation: { databaseId: 'target' } },
  ];
  for (const [id, propertyId, aggregation] of [
    ['total', 'double', 'sum'],
    ['mean', 'amount', 'average'],
    ['count', 'amount', 'count'],
    ['values', 'amount', 'show_original'],
    ['checked', 'done', 'percent_checked'],
    ['first', 'due', 'earliest_date'],
    ['last', 'due', 'latest_date'],
  ] as Array<[string, string, DbAggregation]>)
    properties.push({
      id,
      name: id,
      type: 'rollup',
      rollup: { relationPropertyId: 'links', propertyId, aggregation },
    });
  properties.push({
    id: 'withTax',
    name: 'withTax',
    type: 'formula',
    formula: 'prop("total") * 1.1',
  });
  const data = database(properties, [row('one', { links: ['a', 'b', 'a', 'deleted'] })]);
  const result = evaluateDatabase(data, { target: related }, fixed);
  assert.deepEqual(result.computed.one!.links, ['a', 'b']);
  assert.equal(result.computed.one!.total, 80);
  assert.equal(result.computed.one!.mean, 20);
  assert.equal(result.computed.one!.count, 2);
  assert.deepEqual(result.computed.one!.values, [10, 30]);
  assert.equal(result.computed.one!.checked, 0.5);
  assert.equal(result.computed.one!.first, '2026-10-02');
  assert.equal(result.computed.one!.last, '2026-10-20');
  assert.equal(result.computed.one!.withTax, 88);
  const denied = evaluateDatabase(data, {}, fixed);
  assert.equal(denied.computed.one!.links, null);
  assert.equal(denied.computed.one!.total, null);
  assert.match(denied.errors.one!.links!, /unavailable/);
  assert.equal(JSON.stringify(denied).includes('2026-10-20'), false);
  assert.equal(JSON.stringify(denied).includes('80'), false);
});

test('automatic row metadata is computed and formula/rollup cycles yield errors', () => {
  const metadata: DbProperty[] = [
    { id: 'created', name: 'Created', type: 'created_time' },
    { id: 'edited', name: 'Edited', type: 'last_edited_time' },
    { id: 'creator', name: 'Creator', type: 'created_by' },
    { id: 'editor', name: 'Editor', type: 'last_edited_by' },
  ];
  const result = evaluateDatabase(database(metadata), {}, fixed);
  assert.equal(result.computed.one!.created, '2026-01-01T09:00:00.000Z');
  assert.equal(result.computed.one!.edited, '2026-10-29T09:30:00.000Z');
  assert.equal(result.computed.one!.creator, 'creator');
  assert.equal(result.computed.one!.editor, 'editor');
  const cyclic = database([
    { id: 'a', name: 'A', type: 'formula', formula: 'prop("B") + 1' },
    { id: 'b', name: 'B', type: 'formula', formula: 'prop("A") + 1' },
  ]);
  const cycle = evaluateDatabase(cyclic, {}, fixed);
  assert.match(cycle.errors.one!.a!, /Circular/);
  assert.match(cycle.errors.one!.b!, /Circular/);
  const linked = database(
    [
      { id: 'rel', name: 'Rel', type: 'relation', relation: { databaseId: 'self' } },
      {
        id: 'rollup',
        name: 'Rollup',
        type: 'rollup',
        rollup: { relationPropertyId: 'rel', propertyId: 'rollup', aggregation: 'sum' },
      },
    ],
    [row('one', { rel: ['one'] })],
  );
  assert.match(evaluateDatabase(linked, { self: linked }).errors.one!.rollup!, /Circular/);
});

test('a property formula cannot capture another formula list context or inherit a transient budget failure', () => {
  const contextLeak = database([
    { id: 'outer', name: 'Outer', type: 'formula', formula: 'map([1, 2], prop("Inner"))' },
    { id: 'inner', name: 'Inner', type: 'formula', formula: 'current' },
  ]);
  const isolated = evaluateDatabase(contextLeak, {}, fixed);
  assert.match(isolated.errors.one!.outer!, /only available/);
  assert.match(isolated.errors.one!.inner!, /only available/);
  const options = Array.from({ length: 200 }, (_, index) => ({ id: `tag-${index}`, name: `Tag ${index}`, color: 'gray' as const }));
  const count = 'length(prop("items"))';
  const expensive = database(
    [
      {
        id: 'outer',
        name: 'Outer',
        type: 'formula',
        formula: [...Array<string>(23).fill(count), 'prop("Inner")'].join(' + '),
      },
      {
        id: 'inner',
        name: 'Inner',
        type: 'formula',
        formula: `${count} + ${count}`,
      },
      { id: 'items', name: 'items', type: 'multi_select', options },
    ],
    [row('one', { items: options.map(({ id }) => id) })],
  );
  const bounded = evaluateDatabase(expensive, {}, fixed);
  assert.match(bounded.errors.one!.outer!, /budget/);
  assert.equal(bounded.computed.one!.inner, 400);
  assert.equal(bounded.errors.one!.inner, undefined);
});

test('unsafe syntax, unknown functions, bad types and bounded evaluation fail explicitly', () => {
  for (const source of [
    'globalThis.process.exit()',
    'Function("return 1")()',
    'constructor("x")',
    'prop("a")["constructor"]',
    'fetch("https://example.test")',
    'x => x',
    '1;2',
    '1 = 1',
    '"unterminated',
    '['.repeat(80) + '1' + ']'.repeat(80),
  ])
    assert.ok(validateFormula(source), source);
  for (const source of [
    '1 / 0',
    'toNumber("not a number")',
    '1 + "2"',
    'sqrt(-1)',
    'current + 1',
    'prop("missing")',
    'sum([1, "wrong"])',
    'map([1], [current])',
  ]) {
    const result = formula(source);
    assert.equal(result.value, null, source);
    assert.ok(result.error, source);
  }
  assert.ok(validateFormula('1+'.repeat(3000) + '1'));
  const budget = formula('map(prop("items"), sum(prop("items")))', {
    items: Array.from({ length: 1000 }, (_, index) => index),
  });
  assert.match(budget.error ?? '', /budget/);
  assert.equal(formula('1e309').value, null);
  assert.ok(formula('1e309').error);
  assert.match(formula('dateAdd("9999-12-31", 1, "days")').error ?? '', /range/);
  assert.equal(validateFormula(''), null);
  assert.deepEqual(formula(''), { value: null, error: undefined });
});
