import type { DbData, DbProperty, DbRollupAggregation, DbRow, DbValue } from './database-types';
import { DATABASE_DATE_TYPES, databaseDateTimestamp, splitDatabaseDate } from './database-date';
import { databaseStatusValue } from './database-status';
import { databaseUniqueId } from './database-unique-id';

type Scalar = string | number | boolean | null;
type Expr =
  | { kind: 'literal'; value: Scalar }
  | { kind: 'variable'; name: 'current' | 'index' }
  | { kind: 'list'; items: Expr[] }
  | { kind: 'unary'; op: string; value: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'conditional'; condition: Expr; yes: Expr; no: Expr }
  | { kind: 'call'; name: string; args: Expr[] };
interface Token {
  kind: 'number' | 'string' | 'name' | 'symbol' | 'end';
  text: string;
  value?: string | number;
  at: number;
}
class FormulaError extends Error {
  readonly resourceLimit: boolean;
  constructor(message: string, resourceLimit = false) {
    super(message);
    this.resourceLimit = resourceLimit;
  }
}
const LIMIT = {
  source: 4096,
  tokens: 2048,
  nodes: 1024,
  depth: 64,
  operations: 10000,
  total: 2000000,
  list: 1000,
  text: 65536,
};
const ARITY: Record<string, [number, number]> = {
  prop: [1, 1],
  propId: [1, 1],
  variable: [1, 1],
  if: [2, 3],
  ifs: [2, 128],
  and: [1, 128],
  or: [1, 128],
  not: [1, 1],
  empty: [1, 1],
  length: [1, 1],
  contains: [2, 2],
  includes: [2, 2],
  concat: [0, 128],
  format: [1, 1],
  toNumber: [1, 1],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  abs: [1, 1],
  sign: [1, 1],
  sqrt: [1, 1],
  pow: [2, 2],
  min: [1, 128],
  max: [1, 128],
  sum: [0, 128],
  average: [1, 128],
  mean: [1, 128],
  dateAdd: [3, 3],
  dateSubtract: [3, 3],
  dateBetween: [3, 3],
  dateStart: [1, 1],
  dateEnd: [1, 1],
  dateRange: [2, 2],
  formatDate: [2, 2],
  now: [0, 0],
  today: [0, 0],
  parseDate: [1, 1],
  timestamp: [1, 1],
  fromTimestamp: [1, 1],
  year: [1, 1],
  month: [1, 1],
  date: [1, 1],
  day: [1, 1],
  hour: [1, 1],
  minute: [1, 1],
  list: [0, 128],
  at: [2, 2],
  first: [1, 1],
  last: [1, 1],
  slice: [2, 3],
  join: [1, 2],
  unique: [1, 1],
  reverse: [1, 1],
  sort: [1, 1],
  map: [2, 2],
  filter: [2, 2],
  some: [2, 2],
  every: [2, 2],
  find: [2, 2],
  findIndex: [2, 2],
  lower: [1, 1],
  upper: [1, 1],
  trim: [1, 1],
  substring: [2, 3],
  replace: [3, 3],
  replaceAll: [3, 3],
  startsWith: [2, 2],
  endsWith: [2, 2],
};
const PRECEDENCE: Record<string, number> = {
  or: 1,
  '||': 1,
  and: 2,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '>': 4,
  '<': 4,
  '>=': 4,
  '<=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
  '^': 8,
  '**': 8,
};
function fail(message: string, resourceLimit = false): never {
  throw new FormulaError(message, resourceLimit);
}
function tokenize(source: string): Token[] {
  if (source.length > LIMIT.source) fail(`Formula is limited to ${LIMIT.source} characters.`);
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    if (/\s/u.test(source[at]!)) {
      at++;
      continue;
    }
    const start = at,
      character = source[at]!;
    if (character === '"' || character === "'") {
      const quote = character;
      let value = '',
        closed = false;
      at++;
      while (at < source.length) {
        const next = source[at++];
        if (next === quote) {
          closed = true;
          break;
        }
        if (next === '\n' || next === '\r') fail(`Unescaped newline at position ${at}.`);
        if (next !== '\\') {
          value += next;
          continue;
        }
        const escape = source[at++];
        if (escape === undefined) fail('Unclosed string escape.');
        const escapes: Record<string, string> = {
          n: '\n',
          r: '\r',
          t: '\t',
          b: '\b',
          f: '\f',
          '\\': '\\',
          '/': '/',
          '"': '"',
          "'": "'",
        };
        if (escape === 'u') {
          const code = source.slice(at, at + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(code)) fail('Invalid Unicode escape.');
          value += String.fromCharCode(parseInt(code, 16));
          at += 4;
        } else if (Object.hasOwn(escapes, escape)) value += escapes[escape];
        else fail('Invalid string escape.');
      }
      if (!closed) fail(`Unclosed string at position ${start}.`);
      tokens.push({ kind: 'string', text: source.slice(start, at), value, at: start });
    } else {
      const number = source.slice(at).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/),
        name = source.slice(at).match(/^[A-Za-z_][A-Za-z_0-9]*/);
      if (number) {
        at += number[0].length;
        const value = Number(number[0]);
        if (!Number.isFinite(value)) fail('Number is outside the finite range.');
        tokens.push({ kind: 'number', text: number[0], value, at: start });
      } else if (name) {
        at += name[0].length;
        tokens.push({ kind: 'name', text: name[0], at: start });
      } else {
        const pair = source.slice(at, at + 2),
          symbol = ['==', '!=', '<=', '>=', '&&', '||', '**'].includes(pair) ? pair : character;
        if (
          ![
            '==',
            '!=',
            '<=',
            '>=',
            '&&',
            '||',
            '**',
            '+',
            '-',
            '*',
            '/',
            '%',
            '^',
            '!',
            '<',
            '>',
            '?',
            ':',
            '(',
            ')',
            '[',
            ']',
            ',',
            '.',
          ].includes(symbol)
        )
          fail(`Unsupported syntax at position ${at}: ${character}`);
        at += symbol.length;
        tokens.push({ kind: 'symbol', text: symbol, at: start });
      }
    }
    if (tokens.length > LIMIT.tokens) fail('Formula has too many tokens.');
  }
  tokens.push({ kind: 'end', text: '', at });
  return tokens;
}
/** Expression grammar only. Method syntax lowers to the same function whitelist. */
class Parser {
  private tokens: Token[];
  private cursor = 0;
  private nodes = 0;
  constructor(source: string) {
    this.tokens = tokenize(source);
  }
  private node(value: Expr): Expr {
    if (++this.nodes > LIMIT.nodes) fail('Formula is too complex.');
    return value;
  }
  private peek(): Token {
    return this.tokens[this.cursor] ?? this.tokens[this.tokens.length - 1]!;
  }
  private take(): Token {
    return this.tokens[this.cursor++] ?? this.tokens[this.tokens.length - 1]!;
  }
  private accept(text: string): boolean {
    if (this.peek().text !== text) return false;
    this.cursor++;
    return true;
  }
  private expect(text: string) {
    if (!this.accept(text)) fail(`Expected ${text} at position ${this.peek().at}.`);
  }
  private call(name: string, prefix: Expr[], depth: number): Expr {
    if (!Object.hasOwn(ARITY, name)) fail(`Unknown function: ${name}`);
    const [minimum, maximum] = ARITY[name]!;
    this.expect('(');
    const args = [...prefix];
    if (!this.accept(')')) {
      do {
        args.push(this.expression(0, depth + 1));
        if (args.length > 128) fail('Too many function arguments.');
      } while (this.accept(','));
      this.expect(')');
    }
    if (args.length < minimum || args.length > maximum)
      fail(`${name} expects ${minimum === maximum ? minimum : `${minimum}–${maximum}`} arguments.`);
    return this.node({ kind: 'call', name, args });
  }
  private expression(minimum = 0, depth = 0): Expr {
    if (depth > LIMIT.depth) fail('Formula nesting is too deep.');
    const token = this.take();
    let left: Expr;
    if (token.kind === 'number' || token.kind === 'string')
      left = this.node({ kind: 'literal', value: token.value! });
    else if (['true', 'false', 'null'].includes(token.text))
      left = this.node({
        kind: 'literal',
        value: token.text === 'null' ? null : token.text === 'true',
      });
    else if (['!', 'not', '-', '+'].includes(token.text))
      left = this.node({ kind: 'unary', op: token.text, value: this.expression(7, depth + 1) });
    else if (token.text === '(') {
      left = this.expression(0, depth + 1);
      this.expect(')');
    } else if (token.text === '[') {
      const items: Expr[] = [];
      if (!this.accept(']')) {
        do {
          items.push(this.expression(0, depth + 1));
          if (items.length > LIMIT.list) fail('List is too large.');
        } while (this.accept(','));
        this.expect(']');
      }
      left = this.node({ kind: 'list', items });
    } else if (token.kind === 'name' && this.peek().text === '(')
      left = this.call(token.text, [], depth);
    else if (token.text === 'current' || token.text === 'index')
      left = this.node({ kind: 'variable', name: token.text });
    else fail(`Unexpected token at position ${token.at}: ${token.text || 'end of formula'}`);
    while (true) {
      const next = this.peek();
      if (next.text === '.') {
        this.take();
        const name = this.take();
        if (name.kind !== 'name' || this.peek().text !== '(')
          fail('Only supported function calls are allowed after a dot.');
        left = this.call(name.text, [left], depth);
        continue;
      }
      if (next.text === '?' && minimum === 0) {
        this.take();
        const yes = this.expression(0, depth + 1);
        this.expect(':');
        left = this.node({
          kind: 'conditional',
          condition: left,
          yes,
          no: this.expression(0, depth + 1),
        });
        continue;
      }
      const precedence = Object.hasOwn(PRECEDENCE, next.text) ? PRECEDENCE[next.text] : 0;
      if (!precedence || precedence < minimum) break;
      this.take();
      const right = this.expression(
        precedence + (next.text === '^' || next.text === '**' ? 0 : 1),
        depth + 1,
      );
      left = this.node({ kind: 'binary', op: next.text, left, right });
    }
    return left;
  }
  parse(): Expr {
    const result = this.expression();
    if (this.peek().kind !== 'end')
      fail(`Unexpected token at position ${this.peek().at}: ${this.peek().text}`);
    return result;
  }
}
function checkFormulaVariables(expr: Expr, available?: ReadonlySet<string> | true) {
  switch (expr.kind) {
    case 'call':
      if (expr.name === 'variable') {
        if (!available) return fail('Variables are available only in button formulas.');
        const name = expr.args[0];
        if (name?.kind !== 'literal' || typeof name.value !== 'string' || !name.value)
          return fail('Choose a variable by its name or identifier.');
        if (available !== true && !available.has(name.value))
          return fail('This variable must be defined in an earlier action.');
      }
      expr.args.forEach((argument) => checkFormulaVariables(argument, available));
      break;
    case 'conditional':
      checkFormulaVariables(expr.condition, available);
      checkFormulaVariables(expr.yes, available);
      checkFormulaVariables(expr.no, available);
      break;
    case 'binary':
      checkFormulaVariables(expr.left, available);
      checkFormulaVariables(expr.right, available);
      break;
    case 'unary':
      checkFormulaVariables(expr.value, available);
      break;
    case 'list':
      expr.items.forEach((item) => checkFormulaVariables(item, available));
      break;
  }
}

export function validateFormula(source: string, variables?: ReadonlySet<string> | true): string | null {
  if (!source.trim()) return null;
  try {
    checkFormulaVariables(new Parser(source).parse(), variables);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid formula.';
  }
}

type CalendarFormulaOutput = 'date' | 'empty' | 'other';

const CALENDAR_DATE_FUNCTIONS = new Set([
  'dateAdd', 'dateSubtract', 'dateStart', 'dateEnd', 'dateRange', 'now', 'today', 'parseDate', 'fromTimestamp',
]);

function calendarFormulaOutput(
  expr: Expr, propertyOutput: (name: string, byId: boolean) => CalendarFormulaOutput,
): CalendarFormulaOutput {
  const merge = (branches: Expr[]): CalendarFormulaOutput => {
    const outputs = branches.map((branch) => calendarFormulaOutput(branch, propertyOutput));
    return outputs.includes('other') ? 'other' : outputs.includes('date') ? 'date' : 'empty';
  };
  if (expr.kind === 'literal') return expr.value === null ? 'empty' : 'other';
  if (expr.kind === 'conditional') return merge([expr.yes, expr.no]);
  if (expr.kind !== 'call') return 'other';
  const { name, args } = expr;
  if (CALENDAR_DATE_FUNCTIONS.has(name)) return 'date';
  if (name === 'if') return merge(args.slice(1));
  if (name === 'ifs') return merge(args.filter((_, index) => index % 2 === 1 || index === args.length - 1));
  const reference = args[0];
  if ((name === 'prop' || name === 'propId') && reference?.kind === 'literal' && typeof reference.value === 'string')
    return propertyOutput(reference.value, name === 'propId');
  return 'other';
}

/** Calendar eligibility follows the expression's date type, not its displayed string. */
export function databaseCalendarDateProperties(properties: readonly DbProperty[]): DbProperty[] {
  const ids = new Map(properties.map((property) => [property.id, property]));
  const names = new Map<string, DbProperty | null>();
  for (const property of properties) names.set(property.name, names.has(property.name) ? null : property);
  const inferred = new Map<string, CalendarFormulaOutput>();
  const output = (property: DbProperty | null | undefined): CalendarFormulaOutput => {
    if (!property) return 'other';
    if (DATABASE_DATE_TYPES.some((type) => type === property.type) || (property.type === 'rollup' &&
      (property.rollup?.aggregation === 'earliest_date' || property.rollup?.aggregation === 'latest_date' ||
        property.rollup?.aggregation === 'date_range'))) return 'date';
    if (property.type !== 'formula' || !property.formula?.trim()) return 'other';
    const previous = inferred.get(property.id);
    if (previous) return previous;
    inferred.set(property.id, 'other');
    try {
      const expr = new Parser(property.formula).parse();
      const result = calendarFormulaOutput(expr, (key, byId) =>
        output(!byId && names.has(key) ? names.get(key) : ids.get(key)));
      inferred.set(property.id, result);
      return result;
    } catch {
      return 'other';
    }
  };
  return properties.filter((property) => output(property) === 'date');
}

type FormulaOutput = 'text' | 'number' | 'checkbox' | 'list' | 'empty' | 'unknown';

function formulaOutputType(expr: Expr, properties: readonly DbProperty[]): FormulaOutput {
  switch (expr.kind) {
    case 'literal':
      if (expr.value === null) return 'empty';
      if (typeof expr.value === 'boolean') return 'checkbox';
      return typeof expr.value === 'number' ? 'number' : 'text';
    case 'list':
      return 'list';
    case 'unary':
      return expr.op === '!' || expr.op === 'not' ? 'checkbox' : 'number';
    case 'binary':
      if (['and', 'or', '&&', '||', '==', '!=', '<', '>', '<=', '>='].includes(expr.op)) return 'checkbox';
      if (expr.op !== '+') return 'number';
      return formulaOutputType(expr.left, properties) === 'text' && formulaOutputType(expr.right, properties) === 'text'
        ? 'text' : 'unknown';
    case 'call': {
      const key = expr.args[0];
      if ((expr.name === 'prop' || expr.name === 'propId') && key?.kind === 'literal' && typeof key.value === 'string') {
        const property = (expr.name === 'prop' ? properties.find(({ name }) => name === key.value) : undefined) ??
          properties.find(({ id }) => id === key.value);
        if (!property || ['button', 'formula', 'rollup'].includes(property.type)) return 'unknown';
        if (property.type === 'number') return 'number';
        if (property.type === 'checkbox') return 'checkbox';
        return ['multi_select', 'person', 'file', 'relation'].includes(property.type) ? 'list' : 'text';
      }
      if (['format', 'join', 'lower', 'upper', 'trim', 'replace', 'replaceAll', 'substring',
        'formatDate', 'now', 'today', 'dateAdd', 'dateSubtract', 'dateStart', 'dateEnd', 'dateRange', 'parseDate',
        'fromTimestamp'].includes(expr.name)) return 'text';
      if (['toNumber', 'round', 'floor', 'ceil', 'abs', 'sign', 'sqrt', 'pow', 'min', 'max', 'sum', 'average',
        'mean', 'length', 'dateBetween', 'timestamp', 'year', 'month', 'date', 'day', 'hour', 'minute',
        'findIndex'].includes(expr.name)) return 'number';
      if (['and', 'or', 'not', 'empty', 'contains', 'includes', 'some', 'every', 'startsWith',
        'endsWith'].includes(expr.name)) return 'checkbox';
      if (['list', 'unique', 'reverse', 'sort', 'map', 'filter'].includes(expr.name)) return 'list';
      return 'unknown';
    }
    default:
      return 'unknown';
  }
}

export function databaseFormulaOutputType(source: string, properties: readonly DbProperty[] = []): FormulaOutput {
  if (!source.trim()) return 'empty';
  try {
    return formulaOutputType(new Parser(source).parse(), properties);
  } catch {
    return 'unknown';
  }
}

export function buttonFormulaOutputError(
  source: string, type: DbProperty['type'], properties: readonly DbProperty[] = [],
): boolean {
  const output = databaseFormulaOutputType(source, properties);
  if (output === 'unknown' || output === 'empty') return false;
  if (type === 'multi_select') return output !== 'list';
  if (type === 'number' || type === 'checkbox') return output !== type;
  return output !== 'text';
}

function valid(value: unknown): DbValue {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('Calculation did not produce a finite number.');
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > LIMIT.text) fail('Text result is too large.');
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > LIMIT.list) fail('List result is too large.');
    return value.map((item) => {
      const result = valid(item);
      if (Array.isArray(result)) fail('Nested lists are not supported.');
      return result;
    });
  }
  return fail('Unsupported value type.');
}
function scalar(value: unknown): Scalar {
  const result = valid(value);
  if (Array.isArray(result)) fail('Expected a scalar value, received a list.');
  return result;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('Expected a number.');
  return value;
}
function integer(value: unknown): number {
  const result = number(value);
  if (!Number.isInteger(result)) fail('Expected an integer.');
  return result;
}
function text(value: unknown): string {
  if (typeof value !== 'string') fail('Expected text.');
  return value;
}
function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('Expected a checkbox/boolean value.');
  return value;
}
function list(value: unknown): Scalar[] {
  if (!Array.isArray(value)) fail('Expected a list.');
  return valid(value) as Scalar[];
}
function empty(value: unknown): boolean {
  return (
    value === null ||
    value === '' ||
    value === false ||
    value === 0 ||
    (Array.isArray(value) && !value.length)
  );
}
function format(value: unknown): string {
  return Array.isArray(value) ? value.map(format).join(', ') : value === null ? '' : String(value);
}
function equal(a: unknown, b: unknown): boolean {
  return Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : a === b;
}
function flat(values: DbValue[]): Scalar[] {
  const result: Scalar[] = [];
  for (const value of values) {
    const items = Array.isArray(value) ? value : [value];
    if (result.length + items.length > LIMIT.list) fail('List is too large.');
    result.push(...items);
  }
  return result;
}
function numbers(values: DbValue[]): number[] {
  return flat(values)
    .filter((value) => value !== null && value !== '')
    .map(number);
}
function unique(values: Scalar[]): Scalar[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = `${typeof value}:${JSON.stringify(value)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function date(value: unknown): Date {
  const source = text(value);
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(
      source,
    )
  )
    fail('Expected an ISO date or date-time.');
  const year = Number(source.slice(0, 4)),
    month = Number(source.slice(5, 7)),
    day = Number(source.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0),
    days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]!) fail('Invalid calendar date.');
  const result = new Date(databaseDateTimestamp(source));
  if (!Number.isFinite(result.getTime())) fail('Invalid date-time.');
  return result;
}
function dateBounds(value: unknown) {
  const source = text(value);
  const [start, end] = splitDatabaseDate(source);
  const from = date(start).getTime();
  const to = source.includes('/') ? date(end).getTime() : from;
  if (to < from) fail('Invalid date range.');
  return { start, end: end || start, from, to };
}
function dateEndpoint(value: unknown, useEnd: boolean) {
  const bounds = dateBounds(value);
  return useEnd ? bounds.end : bounds.start;
}
function dateUnit(value: unknown): string {
  const unit = text(value).toLowerCase().replace(/s$/, '');
  if (!['second', 'minute', 'hour', 'day', 'week', 'month', 'year'].includes(unit))
    fail(`Unsupported date unit: ${unit}`);
  return unit;
}
const DURATION: Record<string, number> = {
  second: 1000,
  minute: 60000,
  hour: 3600000,
  day: 86400000,
  week: 604800000,
};
function dateAdd(value: unknown, amount: number, unit: string): string {
  if (!Number.isInteger(amount) || Math.abs(amount) > 1000000)
    fail('Date offset must be an integer within ±1000000.');
  const result = date(value),
    original = text(value);
  if (unit === 'month' || unit === 'year') {
    const day = result.getUTCDate();
    result.setUTCDate(1);
    if (unit === 'month') result.setUTCMonth(result.getUTCMonth() + amount);
    else result.setUTCFullYear(result.getUTCFullYear() + amount);
    const last = new Date(result.getTime());
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    result.setUTCDate(Math.min(day, last.getUTCDate()));
  } else result.setTime(result.getTime() + amount * DURATION[unit]!);
  if (
    !Number.isFinite(result.getTime()) ||
    result.getUTCFullYear() < 0 ||
    result.getUTCFullYear() > 9999
  )
    fail('Date is outside the supported range.');
  const formatted = result.toISOString();
  return original.length === 10 && ['day', 'week', 'month', 'year'].includes(unit)
    ? formatted.slice(0, 10)
    : formatted;
}
function dateBetween(end: unknown, start: unknown, unit: string): number {
  const a = date(end),
    b = date(start);
  if (unit === 'month' || unit === 'year') {
    let months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth();
    const candidate = date(dateAdd(start, months, 'month')).getTime();
    if (months > 0 && candidate > a.getTime()) months--;
    else if (months < 0 && candidate < a.getTime()) months++;
    return unit === 'year' ? Math.trunc(months / 12) : months;
  }
  return Math.trunc((a.getTime() - b.getTime()) / DURATION[unit]!);
}
function formatDate(value: unknown, pattern: unknown): string {
  const valueDate = date(value),
    template = text(pattern);
  if (template.length > 256) fail('Date format is too long.');
  const pad = (value: number) => String(value).padStart(2, '0'),
    months = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ],
    weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const tokens: Record<string, string> = {
    YYYY: String(valueDate.getUTCFullYear()).padStart(4, '0'),
    YY: pad(valueDate.getUTCFullYear() % 100),
    MMMM: months[valueDate.getUTCMonth()]!,
    MMM: months[valueDate.getUTCMonth()]!.slice(0, 3),
    MM: pad(valueDate.getUTCMonth() + 1),
    M: String(valueDate.getUTCMonth() + 1),
    DD: pad(valueDate.getUTCDate()),
    D: String(valueDate.getUTCDate()),
    dddd: weekdays[valueDate.getUTCDay()]!,
    ddd: weekdays[valueDate.getUTCDay()]!.slice(0, 3),
    HH: pad(valueDate.getUTCHours()),
    H: String(valueDate.getUTCHours()),
    mm: pad(valueDate.getUTCMinutes()),
    m: String(valueDate.getUTCMinutes()),
    ss: pad(valueDate.getUTCSeconds()),
    s: String(valueDate.getUTCSeconds()),
  };
  return template.replace(
    /\[([^\]]*)\]|YYYY|MMMM|dddd|MMM|ddd|YY|MM|DD|HH|mm|ss|M|D|H|m|s/g,
    (token, literal: string | undefined) => literal ?? tokens[token]!,
  );
}
interface Context {
  database: DbData;
  row: DbRow;
  locals?: { current: Scalar; index: number };
}
interface Budget {
  operations: number;
}

/** Pure evaluation: only the supplied authorized related databases are traversed. */
function databaseEvaluation(
  data: DbData,
  related: Record<string, DbData>,
  now: Date,
  onReference?: (databaseId: string) => void,
  resolveVariable?: (name: string) => DbValue,
) {
  const cache = new Map<string, DbValue>(),
    failures = new Map<string, Error>(),
    active = new Set<string>(),
    parsed = new Map<string, Expr | Error>();
  const optionNames = new WeakMap<DbProperty, Map<string, string>>();
  const databases = new Map<
    DbData,
    { id: number; properties: Map<string, DbProperty>; rows: Map<string, DbRow> }
  >();
  let totalOperations = 0;
  const clock = new Date(now.getTime());
  const metadata = (database: DbData) => {
    let result = databases.get(database);
    if (!result) {
      result = {
        id: databases.size,
        properties: new Map(database.schema.properties.map((property) => [property.id, property])),
        rows: new Map(database.rows.map((row) => [row.id, row])),
      };
      databases.set(database, result);
    }
    return result;
  };
  const parse = (source: string) => {
    let ast = parsed.get(source);
    if (!ast) {
      try {
        ast = new Parser(source).parse();
      } catch (error) {
        ast = error instanceof Error ? error : new FormulaError('Invalid formula.');
      }
      parsed.set(source, ast);
    }
    if (ast instanceof Error) throw ast;
    return ast;
  };
  const tick = (budget: Budget, depth: number, charge = 1) => {
    if (depth > LIMIT.depth) fail('Calculation nesting is too deep.', true);
    budget.operations += charge;
    totalOperations += charge;
    if (budget.operations > LIMIT.operations) fail('Formula calculation budget exceeded.', true);
    if (totalOperations > LIMIT.total) fail('Database calculation budget exceeded.', true);
  };
  const formulaPropertyValue = (property: DbProperty, value: DbValue, budget: Budget, depth: number): DbValue => {
    if (property.type !== 'status' && property.type !== 'select' && property.type !== 'multi_select')
      return value;
    let names = optionNames.get(property);
    if (!names) {
      names = new Map(property.options?.map(({ id, name }) => [id, name]));
      optionNames.set(property, names);
    }
    if (property.type !== 'multi_select') return typeof value === 'string' ? names.get(value) ?? null : null;
    if (!Array.isArray(value)) return [];
    tick(budget, depth, value.length);
    const selected: string[] = [];
    for (const id of value) {
      if (typeof id !== 'string') continue;
      const name = names.get(id);
      if (name !== undefined) selected.push(name);
    }
    return selected;
  };
  const references = (
    context: Context,
    property: DbProperty,
  ): { database: DbData; rows: DbRow[] } => {
    const id = property.relation?.databaseId;
    if (!id || !Object.hasOwn(related, id)) fail('Related database is unavailable.');
    const database = related[id];
    if (!database) fail('Related database is unavailable.');
    onReference?.(id);
    const raw = Object.hasOwn(context.row.cells, property.id) ? context.row.cells[property.id] : [];
    const ids =
      raw === null || raw === ''
        ? []
        : Array.isArray(raw)
          ? raw
          : typeof raw === 'string'
            ? [raw]
            : fail('Relation values must be row IDs.');
    if (ids.length > LIMIT.list || ids.some((id) => typeof id !== 'string'))
      fail('Relation values must be a bounded list of row IDs.');
    const rows = metadata(database).rows;
    return {
      database,
      rows: [...new Set(ids as string[])]
        .map((id) => rows.get(id))
        .filter((row): row is DbRow => !!row),
    };
  };
  const aggregate = (aggregation: DbRollupAggregation, values: DbValue[], count: number): DbValue => {
    const original = flat(values),
      present = original.filter((value) => value !== null && value !== '');
    switch (aggregation) {
      case 'show_original':
        return original;
      case 'unique':
        return unique(present);
      case 'count':
        return count;
      case 'count_values':
        return present.length;
      case 'sum':
        return numbers(values).reduce((sum, value) => sum + value, 0);
      case 'average': {
        const valuesNumber = numbers(values);
        return valuesNumber.length
          ? valuesNumber.reduce((sum, value) => sum + value, 0) / valuesNumber.length
          : null;
      }
      case 'min':
      case 'max': {
        const valuesNumber = numbers(values);
        return valuesNumber.length
          ? aggregation === 'min'
            ? Math.min(...valuesNumber)
            : Math.max(...valuesNumber)
          : null;
      }
      case 'percent_checked':
        return present.length
          ? present.filter((value) => bool(value)).length / present.length
          : null;
      case 'earliest_date':
      case 'latest_date': {
        const dates = present
          .map((value) => {
            const endpoint = dateEndpoint(value, aggregation === 'latest_date');
            return { value: endpoint, at: date(endpoint).getTime() };
          })
          .sort((a, b) => a.at - b.at);
        return dates.length
          ? dates[aggregation === 'earliest_date' ? 0 : dates.length - 1]!.value
          : null;
      }
      case 'date_range': {
        let first: ReturnType<typeof dateBounds> | undefined;
        let last: ReturnType<typeof dateBounds> | undefined;
        for (const value of present) {
          const bounds = dateBounds(value);
          if (!first || bounds.from < first.from) first = bounds;
          if (!last || bounds.to >= last.to) last = bounds;
        }
        return first && last ? `${first.start}/${last.end}` : null;
      }
      default:
        return fail('Unsupported rollup aggregation.');
    }
  };
  const resolve = (context: Context, id: string, budget: Budget, depth: number): DbValue => {
    tick(budget, depth);
    const meta = metadata(context.database),
      property = meta.properties.get(id);
    if (!property) fail('Referenced property is unavailable.');
    const key = JSON.stringify([meta.id, context.row.id, id]);
    if (failures.has(key)) throw failures.get(key)!;
    if (cache.has(key)) return cache.get(key)!;
    if (active.has(key)) fail('Circular formula or rollup dependency.');
    active.add(key);
    try {
      let value: DbValue;
      if (property.type === 'formula') {
        const source = property.formula ?? '';
        if (!source.trim()) value = null;
        // A property owns its context; it cannot capture a caller's map current/index.
        else value = evaluate(parse(source), { database: context.database, row: context.row }, budget, depth + 1);
      } else if (property.type === 'relation')
        value = references(context, property).rows.map((row) => row.id);
      else if (property.type === 'rollup') {
        const config = property.rollup,
          relation = config && meta.properties.get(config.relationPropertyId);
        if (!config || !relation || relation.type !== 'relation')
          fail('Rollup needs a valid relation property.');
        const linked = references(context, relation);
        if (!metadata(linked.database).properties.has(config.propertyId))
          fail('Rollup target property is unavailable.');
        const values = linked.rows.map((row) =>
          resolve({ database: linked.database, row }, config.propertyId, budget, depth + 1),
        );
        tick(budget, depth, values.length);
        value = aggregate(config.aggregation, values, linked.rows.length);
      } else if (property.type === 'created_time')
        value = date(context.row.createdAt).toISOString();
      else if (property.type === 'last_edited_time')
        value = date(context.row.updatedAt || context.row.createdAt).toISOString();
      else if (property.type === 'created_by') value = context.row.createdBy || null;
      else if (property.type === 'last_edited_by')
        value = context.row.updatedBy || context.row.createdBy || null;
      else if (property.type === 'unique_id') value = databaseUniqueId(property, context.row);
      else value = databaseStatusValue(property, Object.hasOwn(context.row.cells, id) ? context.row.cells[id] : undefined);
      value = valid(value);
      cache.set(key, value);
      return value;
      // An ancestor's remaining budget must not poison an independently valid cell.
    } catch (error) {
      const failure = error instanceof Error ? error : new FormulaError('Calculation failed.');
      if (!(failure instanceof FormulaError && failure.resourceLimit)) failures.set(key, failure);
      throw failure;
    } finally {
      active.delete(key);
    }
  };
  const evaluate = (expr: Expr, context: Context, budget: Budget, depth: number): DbValue => {
    tick(budget, depth);
    const run = (expr: Expr | undefined, locals = context.locals): DbValue => {
      if (!expr) fail('Missing function argument.');
      return evaluate(expr, { ...context, locals }, budget, depth + 1);
    };
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'variable':
        if (!context.locals) return fail(`${expr.name} is only available inside list functions.`);
        return context.locals[expr.name];
      case 'list':
        return valid(expr.items.map((item) => scalar(run(item))));
      case 'unary': {
        const value = run(expr.value);
        return expr.op === '!' || expr.op === 'not'
          ? !bool(value)
          : valid(expr.op === '-' ? -number(value) : number(value));
      }
      case 'conditional':
        return bool(run(expr.condition)) ? run(expr.yes) : run(expr.no);
      case 'binary': {
        const a = run(expr.left);
        if (expr.op === 'and' || expr.op === '&&') return bool(a) && bool(run(expr.right));
        if (expr.op === 'or' || expr.op === '||') return bool(a) || bool(run(expr.right));
        const b = run(expr.right);
        if (expr.op === '==') return equal(a, b);
        if (expr.op === '!=') return !equal(a, b);
        if (['<', '>', '<=', '>='].includes(expr.op)) {
          const left = scalar(a),
            right = scalar(b);
          if (
            typeof left !== typeof right ||
            left === null ||
            right === null ||
            typeof left === 'boolean' ||
            typeof right === 'boolean'
          )
            fail('Comparison needs two numbers or two text values of the same type.');
          return expr.op === '<'
            ? left < right
            : expr.op === '>'
              ? left > right
              : expr.op === '<='
                ? left <= right
                : left >= right;
        }
        if (expr.op === '+' && typeof a === 'string' && typeof b === 'string') return valid(a + b);
        const left = number(a),
          right = number(b);
        if ((expr.op === '/' || expr.op === '%') && right === 0) fail('Cannot divide by zero.');
        return valid(
          expr.op === '+'
            ? left + right
            : expr.op === '-'
              ? left - right
              : expr.op === '*'
                ? left * right
                : expr.op === '/'
                  ? left / right
                  : expr.op === '%'
                    ? left % right
                    : left ** right,
        );
      }
      case 'call': {
        const args = expr.args,
          name = expr.name;
        if (name === 'variable') {
          if (!resolveVariable) return fail('Variables are available only in button formulas.');
          return resolveVariable(text(run(args[0])));
        }
        if (name === 'prop' || name === 'propId') {
          const reference = text(run(args[0])),
            properties = name === 'propId' ? [] : context.database.schema.properties.filter(
              (property) => property.name === reference,
            );
          if (properties.length > 1) fail(`Property name is ambiguous: ${reference}`);
          const property = properties[0] ?? metadata(context.database).properties.get(reference);
          if (!property) return fail('Referenced property is unavailable.');
          const value = resolve(context, property.id, budget, depth + 1);
          return formulaPropertyValue(property, value, budget, depth + 1);
        }
        if (name === 'if') return bool(run(args[0])) ? run(args[1]) : args[2] ? run(args[2]) : null;
        if (name === 'ifs') {
          for (let index = 0; index + 1 < args.length; index += 2)
            if (bool(run(args[index]))) return run(args[index + 1]);
          return args.length % 2 ? run(args[args.length - 1]) : null;
        }
        if (name === 'and') {
          for (const arg of args) if (!bool(run(arg))) return false;
          return true;
        }
        if (name === 'or') {
          for (const arg of args) if (bool(run(arg))) return true;
          return false;
        }
        if (['map', 'filter', 'some', 'every', 'find', 'findIndex'].includes(name)) {
          const array = list(run(args[0])),
            selected: Scalar[] = [];
          for (let index = 0; index < array.length; index++) {
            const value = run(args[1], { current: array[index]!, index });
            if (name === 'map') selected.push(scalar(value));
            else {
              const accepted = bool(value);
              if (name === 'filter' && accepted) selected.push(array[index]!);
              if (name === 'some' && accepted) return true;
              if (name === 'every' && !accepted) return false;
              if (name === 'find' && accepted) return array[index]!;
              if (name === 'findIndex' && accepted) return index;
            }
          }
          return name === 'some'
            ? false
            : name === 'every'
              ? true
              : name === 'find'
                ? null
                : name === 'findIndex'
                  ? -1
                  : valid(selected);
        }
        const values = args.map((arg) => run(arg)),
          a = values[0],
          b = values[1];
        tick(
          budget,
          depth,
          values.reduce<number>(
            (cost, value) =>
              cost +
              (Array.isArray(value)
                ? value.length
                : typeof value === 'string'
                  ? Math.ceil(value.length / 64)
                  : 1),
            0,
          ),
        );
        switch (name) {
          case 'not':
            return !bool(a);
          case 'empty':
            return empty(a);
          case 'length':
            return Array.isArray(a) ? a.length : Array.from(text(a)).length;
          case 'contains':
          case 'includes':
            return Array.isArray(a)
              ? a.some((value) => equal(value, b))
              : text(a).includes(text(b));
          case 'concat':
            return values.some(Array.isArray)
              ? valid(flat(values.map((value) => list(value))))
              : valid(values.map(format).join(''));
          case 'format':
            return valid(format(a));
          case 'toNumber': {
            if (a === null || a === '') return null;
            if (typeof a === 'boolean') return a ? 1 : 0;
            if (typeof a === 'number') return number(a);
            const source = text(a).trim();
            if (!source || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(source))
              fail('Text cannot be converted to a number.');
            return valid(Number(source));
          }
          case 'round': {
            const places = values.length > 1 ? integer(b) : 0;
            if (Math.abs(places) > 12) fail('Rounding precision must be between -12 and 12.');
            const factor = 10 ** places;
            return valid(Math.round(number(a) * factor) / factor);
          }
          case 'floor':
            return Math.floor(number(a));
          case 'ceil':
            return Math.ceil(number(a));
          case 'abs':
            return Math.abs(number(a));
          case 'sign':
            return Math.sign(number(a));
          case 'sqrt':
            return valid(Math.sqrt(number(a)));
          case 'pow':
            return valid(number(a) ** number(b));
          case 'sum':
            return valid(numbers(values).reduce((sum, value) => sum + value, 0));
          case 'average':
          case 'mean': {
            const numeric = numbers(values);
            return numeric.length
              ? valid(numeric.reduce((sum, value) => sum + value, 0) / numeric.length)
              : null;
          }
          case 'min':
          case 'max': {
            const numeric = numbers(values);
            return numeric.length
              ? name === 'min'
                ? Math.min(...numeric)
                : Math.max(...numeric)
              : null;
          }
          case 'dateAdd':
          case 'dateSubtract':
            return dateAdd(a, integer(b) * (name === 'dateSubtract' ? -1 : 1), dateUnit(values[2]));
          case 'dateBetween':
            return dateBetween(a, b, dateUnit(values[2]));
          case 'dateStart':
          case 'dateEnd':
            return a === null ? null : dateEndpoint(a, name === 'dateEnd');
          case 'dateRange':
            if (date(b).getTime() < date(a).getTime()) return fail('Invalid date range.');
            return `${text(a)}/${text(b)}`;
          case 'formatDate':
            return formatDate(a, b);
          case 'now':
          case 'today':
            if (
              !Number.isFinite(clock.getTime()) ||
              clock.getUTCFullYear() < 0 ||
              clock.getUTCFullYear() > 9999
            )
              return fail('Invalid calculation clock.');
            return name === 'now' ? clock.toISOString() : clock.toISOString().slice(0, 10);
          case 'parseDate':
            return text(a).length === 10 ? (date(a), text(a)) : date(a).toISOString();
          case 'timestamp':
            return date(a).getTime();
          case 'fromTimestamp': {
            const value = new Date(number(a));
            if (
              !Number.isFinite(value.getTime()) ||
              value.getUTCFullYear() < 0 ||
              value.getUTCFullYear() > 9999
            )
              fail('Invalid timestamp.');
            return value.toISOString();
          }
          case 'year':
            return date(a).getUTCFullYear();
          case 'month':
            return date(a).getUTCMonth() + 1;
          case 'date':
            return date(a).getUTCDate();
          case 'day':
            return date(a).getUTCDay() || 7;
          case 'hour':
            return date(a).getUTCHours();
          case 'minute':
            return date(a).getUTCMinutes();
          case 'list':
            return valid(values.map(scalar));
          case 'at': {
            const array = list(a),
              index = integer(b);
            return array[index < 0 ? array.length + index : index] ?? null;
          }
          case 'first':
            return list(a)[0] ?? null;
          case 'last':
            return list(a)[list(a).length - 1] ?? null;
          case 'slice':
          case 'substring': {
            const start = integer(b),
              end = values.length > 2 ? integer(values[2]) : undefined;
            return Array.isArray(a) && name === 'slice'
              ? a.slice(start, end)
              : Array.from(text(a)).slice(start, end).join('');
          }
          case 'join':
            return valid(
              list(a)
                .map(format)
                .join(values.length > 1 ? text(b) : ','),
            );
          case 'unique':
            return unique(list(a));
          case 'reverse':
            return [...list(a)].reverse();
          case 'sort': {
            const array = [...list(a)],
              types = new Set(array.filter((value) => value !== null).map((value) => typeof value));
            if (types.size > 1) fail('Sorting needs values of a single type.');
            return array.sort((a, b) =>
              a === null
                ? b === null
                  ? 0
                  : 1
                : b === null
                  ? -1
                  : typeof a === 'number' && typeof b === 'number'
                    ? a - b
                    : String(a).localeCompare(String(b)),
            );
          }
          case 'lower':
            return text(a).toLowerCase();
          case 'upper':
            return text(a).toUpperCase();
          case 'trim':
            return text(a).trim();
          case 'replace':
            return valid(text(a).replace(text(b), () => text(values[2])));
          case 'replaceAll':
            return valid(text(a).replaceAll(text(b), () => text(values[2])));
          case 'startsWith':
            return text(a).startsWith(text(b));
          case 'endsWith':
            return text(a).endsWith(text(b));
          default:
            return fail(`Unsupported function: ${name}`);
        }
      }
    }
  };
  return {
    cell(row: DbRow, id: string) {
      return resolve({ database: data, row }, id, { operations: 0 }, 0);
    },
    property(row: DbRow, property: DbProperty) {
      const budget = { operations: 0 };
      return formulaPropertyValue(property, resolve({ database: data, row }, property.id, budget, 0), budget, 0);
    },
    expression(row: DbRow, source: string) {
      return evaluate(parse(source), { database: data, row }, { operations: 0 }, 0);
    },
  };
}

export function evaluateDatabase(
  data: DbData,
  related: Record<string, DbData>,
  now: Date = new Date(),
): {
  computed: Record<string, Record<string, DbValue>>;
  errors: Record<string, Record<string, string>>;
} {
  const computed: Record<string, Record<string, DbValue>> = Object.create(null);
  const errors: Record<string, Record<string, string>> = Object.create(null);
  const evaluation = databaseEvaluation(data, related, now);
  for (const row of data.rows) {
    const cells: Record<string, DbValue> = Object.create(null);
    computed[row.id] = cells;
    for (const property of data.schema.properties) {
      try {
        cells[property.id] = evaluation.cell(row, property.id);
      } catch (error) {
        cells[property.id] = null;
        (errors[row.id] ??= Object.create(null))[property.id] =
          error instanceof Error ? error.message : 'Calculation failed.';
      }
    }
  }
  return { computed, errors };
}

export function evaluateDatabaseRowMessage(
  data: DbData, databaseId: string, now: Date, resolveVariable?: (name: string) => DbValue,
  context?: { related: Record<string, DbData>; onReference: (id: string) => void },
) {
  // Notifications run with just the source database. Confirmations can use the actor's authorized sources.
  const evaluation = databaseEvaluation(data, context?.related ?? { [databaseId]: data }, now, context?.onReference, resolveVariable);
  return {
    property: evaluation.property,
    expression: (row: DbRow, source: string) => format(evaluation.expression(row, source)),
  };
}

export function evaluateDatabaseButtonValues(
  data: DbData, related: Record<string, DbData>, row: DbRow, now: Date, onReference: (databaseId: string) => void,
  resolveVariable?: (name: string) => DbValue,
) {
  const evaluation = databaseEvaluation(data, related, now, onReference, resolveVariable);
  return (source: string) => evaluation.expression(row, source);
}
