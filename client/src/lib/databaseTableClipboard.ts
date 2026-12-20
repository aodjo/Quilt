import type {
  DbData, DbProperty, DbRow, DbValue,
} from '../../../worker/src/lib/database-types';
import { splitDatabaseDate, validDatabaseDate } from '../../../worker/src/lib/database-date';
import { databasePlace } from '../../../worker/src/lib/database-place';
import { formatDatabaseRollupDuration } from './databaseCells';
import { rowValue, valueText } from './databaseView';

export const TABLE_CLIPBOARD_MIME = 'application/x-quilt-database-cells+json';

type ClipboardColumn = {
  id: string;
  type: DbProperty['type'];
  relationDatabaseId?: string;
};
type EncodedCell = { value: DbValue; display: string; labels?: string[] };
type ClipboardPayload = {
  version: 1;
  databaseId: string;
  columns: ClipboardColumn[];
  cells: EncodedCell[][];
};

export interface TableClipboardCell {
  display: string;
  source?: ClipboardColumn & { databaseId: string; value: DbValue; labels?: string[] };
}

const computedTypes = new Set<DbProperty['type']>([
  'created_by', 'created_time', 'last_edited_by', 'last_edited_time', 'formula', 'rollup', 'unique_id', 'button',
]);
const optionTypes = new Set<DbProperty['type']>(['select', 'multi_select', 'status']);
const scopedReferenceTypes = new Set<DbProperty['type']>([
  'relation', 'person', 'created_by', 'last_edited_by',
]);
const propertyTypes = new Set<string>([
  ...computedTypes, ...optionTypes, 'title', 'text', 'number', 'date', 'checkbox', 'url',
  'email', 'phone_number', 'person', 'file', 'relation', 'place',
]);

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value) && !Object.hasOwn(Object.prototype, value)
  && value !== 'prototype';
const scalar = (value: unknown): value is Exclude<DbValue, unknown[]> =>
  value === null || (typeof value === 'string' && value.length <= 20_000)
  || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean';
const clipboardValue = (value: unknown): value is DbValue =>
  scalar(value) || (Array.isArray(value) && value.every(scalar));
const column = (value: unknown): value is ClipboardColumn =>
  object(value) && identifier(value.id) && typeof value.type === 'string'
  && propertyTypes.has(value.type)
  && (value.relationDatabaseId === undefined || identifier(value.relationDatabaseId));
const encodedCell = (value: unknown): value is EncodedCell =>
  object(value) && typeof value.display === 'string' && clipboardValue(value.value)
  && (value.labels === undefined
    || (Array.isArray(value.labels) && value.labels.every((label) => typeof label === 'string')));

const isEmpty = (value: DbValue): boolean =>
  value === null || value === '' || (Array.isArray(value) && value.length === 0);

function trimClipboard(matrix: TableClipboardCell[][]): TableClipboardCell[][] {
  let rows = 0;
  let columns = 0;
  matrix.forEach((line, row) => line.forEach((cell, col) => {
    const filled = cell.display.trim() !== '' || (cell.source && !isEmpty(cell.source.value));
    if (filled) {
      rows = Math.max(rows, row + 1);
      columns = Math.max(columns, col + 1);
    }
  }));
  return matrix.slice(0, rows).map((line) => line.slice(0, columns));
}

function readTypedClipboard(raw: string): TableClipboardCell[][] | undefined {
  if (!raw || raw.length > 16 * 1024 * 1024) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!object(payload) || payload.version !== 1 || !identifier(payload.databaseId)
    || !Array.isArray(payload.columns) || !payload.columns.length || !payload.columns.every(column)
    || !Array.isArray(payload.cells) || !payload.cells.length) {
    return undefined;
  }
  const { databaseId, columns } = payload;
  const matrix: TableClipboardCell[][] = [];
  for (const line of payload.cells) {
    if (!Array.isArray(line) || line.length !== columns.length || !line.every(encodedCell)) return undefined;
    matrix.push(line.map(({ value, display, labels }, index) => ({
      display,
      source: { ...columns[index], databaseId, value, labels },
    })));
  }
  return trimClipboard(matrix);
}

function readHtmlClipboard(html: string): TableClipboardCell[][] | undefined {
  if (!html || typeof document === 'undefined') return undefined;
  // A template keeps pasted nodes inert. Only their text becomes part of an edit.
  const template = document.createElement('template');
  template.innerHTML = html;
  const table = template.content.querySelector('table');
  if (!table || !table.rows.length) return undefined;
  table.querySelectorAll('script,style,template,table').forEach((element) => element.remove());
  table.querySelectorAll('br').forEach((element) => element.replaceWith('\n'));
  const matrix = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => ({ display: cell.textContent ?? '' })));
  return matrix.some((row) => row.length) ? trimClipboard(matrix) : undefined;
}

function readTsvClipboard(text: string): TableClipboardCell[][] | undefined {
  if (!text.includes('\t') || !/[\r\n]/.test(text)) return undefined;
  const matrix: TableClipboardCell[][] = [];
  let row: TableClipboardCell[] = [];
  let display = '';
  let quoted = false;
  let closed = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') display += character;
      else if (text[index + 1] === '"') {
        display += '"';
        index++;
      } else {
        quoted = false;
        closed = true;
      }
      continue;
    }
    if (character === '\t' || character === '\n' || character === '\r') {
      row.push({ display });
      display = '';
      closed = false;
      if (character !== '\t') {
        matrix.push(row);
        row = [];
        if (character === '\r' && text[index + 1] === '\n') index++;
      }
    } else if (closed) {
      return undefined;
    } else if (character === '"' && !display) {
      quoted = true;
    } else {
      display += character;
    }
  }
  if (quoted) return undefined;
  if (display || closed || row.length) matrix.push([...row, { display }]);
  const width = matrix[0]?.length ?? 0;
  if (matrix.length < 2 || width < 2 || matrix.some((line) => line.length !== width)) return undefined;
  return trimClipboard(matrix);
}

/** An empty array means a structured clipboard was recognized but contained no values. */
export function readTableClipboard(clipboard: DataTransfer): TableClipboardCell[][] | undefined {
  return readTypedClipboard(clipboard.getData(TABLE_CLIPBOARD_MIME))
    ?? readHtmlClipboard(clipboard.getData('text/html'))
    ?? readTsvClipboard(clipboard.getData('text/plain'));
}

const quoteTsv = (text: string) => /[\t\r\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r\n|\r|\n/g, '<br>');

export function writeTableClipboard(
  clipboard: DataTransfer,
  databaseId: string,
  rows: DbRow[],
  properties: DbProperty[],
  data: DbData,
  choices?: (property: DbProperty) => readonly { id: string; title: string }[],
  locale?: string,
): void {
  const labels = properties.map((property) =>
    new Map(property.options?.map(({ id, name }) => [id, name])),
  );
  const referenceLabels = properties.map((property) => {
    if (!scopedReferenceTypes.has(property.type)) return undefined;
    const visible = data.relationOptions?.[property.id] ?? choices?.(property) ?? [];
    return new Map(visible.map(({ id, title }) => [id, title]));
  });
  const payload: ClipboardPayload = {
    version: 1,
    databaseId,
    columns: properties.map((property) => ({
      id: property.id,
      type: property.type,
      relationDatabaseId: property.relation?.databaseId,
    })),
    cells: rows.map((row) => properties.map((property, index) => {
      const raw = rowValue(data, row, property);
      const visible = referenceLabels[index];
      if (visible) {
        const allowed = (value: DbValue): value is string => typeof value === 'string' && visible.has(value);
        if (Array.isArray(raw)) {
          const value = raw.filter(allowed);
          return { value, display: value.map((id) => visible.get(id) ?? '').join(', ') };
        }
        return allowed(raw) ? { value: raw, display: visible.get(raw) ?? '' } : { value: null, display: '' };
      }
      return {
        value: raw,
        display: property.type === 'rollup' && property.rollup?.aggregation === 'date_range'
          ? formatDatabaseRollupDuration(raw, locale) : valueText(data, property, raw),
        labels: optionTypes.has(property.type)
          ? (Array.isArray(raw) ? raw : raw === null ? [] : [raw])
              .map((key) => labels[index].get(String(key)) ?? '')
          : undefined,
      };
    })),
  };
  clipboard.setData('text/plain', payload.cells.map((line) =>
    line.map(({ display }) => quoteTsv(display)).join('\t'),
  ).join('\n'));
  clipboard.setData('text/html', `<table><tbody>${payload.cells.map((line) =>
    `<tr>${line.map(({ display }) => `<td>${escapeHtml(display)}</td>`).join('')}</tr>`,
  ).join('')}</tbody></table>`);
  clipboard.setData(TABLE_CLIPBOARD_MIME, JSON.stringify(payload));
}

function namedOption(property: DbProperty, name: string): string | undefined {
  const normalized = name.trim().normalize('NFC').toLowerCase();
  if (!normalized) return undefined;
  const options = property.options ?? [];
  const exact = options.find((option) => option.name === name);
  if (exact) return exact.id;
  const matches = options.filter((option) => option.name.trim().normalize('NFC').toLowerCase() === normalized);
  return matches.length === 1 ? matches[0].id : undefined;
}

function optionCell(cell: TableClipboardCell, property: DbProperty, databaseId: string): DbValue | undefined {
  const source = cell.source;
  let values: Array<string | undefined>;
  if (source && optionTypes.has(source.type)) {
    const raw = Array.isArray(source.value) ? source.value : [source.value];
    const sameProperty = source.databaseId === databaseId && source.id === property.id;
    values = raw.map((key, index) =>
      (sameProperty ? property.options?.find((option) => option.id === key)?.id : undefined)
      ?? namedOption(property, source.labels?.[index] ?? ''),
    );
  } else {
    const exact = namedOption(property, cell.display);
    values = exact || property.type !== 'multi_select'
      ? [exact]
      : cell.display.split(',').map((part) => namedOption(property, part));
  }
  const resolved = values.filter((value): value is string => value !== undefined);
  if (resolved.length !== values.length) return undefined;
  if (property.type === 'multi_select') return [...new Set(resolved)];
  return resolved.length === 1 ? resolved[0] : undefined;
}

function httpLink(text: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;
  try {
    return !!new URL(text).hostname;
  } catch {
    return false;
  }
}

function numberCell(text: string): number | undefined {
  const percent = text.endsWith('%');
  const numeric = percent ? text.slice(0, -1).trim() : text;
  const grouped = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(numeric);
  const plain = grouped ? numeric.replaceAll(',', '') : numeric;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(plain)) return undefined;
  const parsed = Number(plain);
  return Number.isFinite(parsed) ? parsed / (percent ? 100 : 1) : undefined;
}

function dateCell(text: string): string | undefined {
  const [start, end] = splitDatabaseDate(text);
  if (!validDatabaseDate(start)) return undefined;
  if (text.includes('/') && (!validDatabaseDate(end) || Date.parse(end) < Date.parse(start))) return undefined;
  return text;
}

type CellContext = {
  databaseId: string;
  data: DbData;
  choices: readonly { id: string }[];
};

/** Returns undefined when a source cell cannot be represented safely in this destination. */
export function tableClipboardCell(
  cell: TableClipboardCell,
  property: DbProperty,
  { databaseId, data, choices }: CellContext,
): DbValue | undefined {
  if (computedTypes.has(property.type)) return undefined;
  const source = cell.source;
  const text = cell.display.trim();
  if (source ? isEmpty(source.value) : cell.display === '') return null;
  if (optionTypes.has(property.type)) return optionCell(cell, property, databaseId);
  switch (property.type) {
    case 'number':
      return typeof source?.value === 'number' ? source.value : numberCell(text);
    case 'checkbox':
      if (typeof source?.value === 'boolean') return source.value;
      if (/^(true|1|yes|checked)$/i.test(text)) return true;
      if (/^(false|0|no|unchecked)$/i.test(text)) return false;
      return undefined;
    case 'date':
      return dateCell(typeof source?.value === 'string' ? source.value : text);
    case 'place':
      return source?.type === 'place' ? databasePlace(source.value) : undefined;
    case 'file':
      if (source?.type !== 'file' || source.databaseId !== databaseId || !Array.isArray(source.value))
        return undefined;
      if (!source.value.every((value): value is string => typeof value === 'string' && value.length <= 2000
        && (/^\/uploads\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(value) || httpLink(value)))) return undefined;
      return [...new Set(source.value)];
    case 'relation':
    case 'person': {
      if (source?.type !== property.type || !Array.isArray(source.value)) return undefined;
      if (property.type === 'relation') {
        if (!property.relation || property.relation.databaseId !== source.relationDatabaseId) return undefined;
      }
      const allowed = new Set((data.relationOptions?.[property.id] ?? choices).map(({ id }) => id));
      return source.value.every((value) => identifier(value) && allowed.has(value))
        ? [...new Set(source.value)] : undefined;
    }
    case 'url':
      return text.length <= 20_000 && httpLink(text) ? text : undefined;
    case 'email':
      return text.length <= 20_000 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : undefined;
    default:
      return cell.display.length <= (property.type === 'title' ? 1_000 : 20_000) ? cell.display : undefined;
  }
}
