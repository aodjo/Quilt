import type { DbBulkRowMutation } from '../../../../worker/src/lib/database-types';
import type { DbData, DbProperty, DbRow, DbValue } from '../../lib/api';
import { tableClipboardCell, type TableClipboardCell } from '../../lib/databaseTableClipboard';
import type { CellChoice } from './CellValue';

type Patch = { id: string; cells: Record<string, DbValue> };

export function planTableClipboardPaste({
  matrix, targetHeight, targetWidth, rows, columns, prepareAppend, databaseId, data, choices,
}: {
  matrix: TableClipboardCell[][];
  targetHeight: number;
  targetWidth: number;
  rows: DbRow[];
  columns: DbProperty[];
  prepareAppend?: (cells: Patch['cells']) => Patch['cells'];
  databaseId: string;
  data: DbData;
  choices: (property: DbProperty) => CellChoice[];
}) {
  const height = matrix.length;
  const width = height ? Math.max(...matrix.map((row) => row.length)) : 0;
  if (!height || !width) return;
  const rowCount = height * Math.max(1, Math.floor(targetHeight / height));
  const columnCount = width * Math.max(1, Math.floor(targetWidth / width));
  const properties = columns.slice(0, columnCount);
  const updates: Patch[] = [], append: Patch[] = [], rowIds: string[] = [];
  const conversions = properties.map((property) => ({ property, choices: choices(property) }));
  const count = prepareAppend ? rowCount : Math.min(rowCount, rows.length);
  for (let offset = 0; offset < count; offset++) {
    const values = matrix[offset % height];
    const row = rows[offset];
    const cells = Object.fromEntries(conversions.flatMap(({ property, choices }, index) => {
      const cell = values[index % width];
      if (!cell) return [];
      const value = tableClipboardCell(cell, property, { databaseId, data, choices });
      return value === undefined ? [] : [[property.id, value]];
    }));
    const hasCells = Object.keys(cells).length > 0;
    if (row) {
      rowIds.push(row.id);
      if (hasCells) updates.push({ id: row.id, cells });
    } else if (prepareAppend && hasCells) {
      const id = crypto.randomUUID();
      rowIds.push(id);
      append.push({ id, cells: prepareAppend(cells) });
    }
  }
  if (!updates.length && !append.length) return;
  const action: DbBulkRowMutation = {
    type: 'row.paste', requestId: crypto.randomUUID(), updates,
    ...(append.length ? { append } : {}),
  };
  return { action, rowIds, firstPropertyId: properties[0].id, lastPropertyId: properties[properties.length - 1].id,
    appendCount: append.length };
}
