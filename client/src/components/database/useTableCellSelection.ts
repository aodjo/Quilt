import { useRef, useState, type PointerEvent } from 'react';
import type { DbBulkRowMutation } from '../../../../worker/src/lib/database-types';
import type { DbProperty, DbRow, DbValue } from '../../lib/api';

export interface TableCellPosition {
  placementKey: string;
  propertyId: string;
}

export type TableCellPlacement = { key: string; row: DbRow; groupKey?: string };
type Placement = TableCellPlacement;
type Range = { context: string; source: TableCellPosition; end: TableCellPosition; dragging?: boolean };
type Drag = {
  pointerId: number;
  handle: HTMLButtonElement;
  table: HTMLTableElement;
  range: Range;
  groupRows: string[];
  value: DbValue;
};

const fillable = new Set<DbProperty['type']>([
  'title', 'text', 'number', 'select', 'multi_select', 'status', 'date', 'checkbox',
  'url', 'email', 'phone_number', 'person', 'file', 'relation',
]);

const span = (rows: readonly Placement[], start: string, end: string) => {
  const first = rows.findIndex(({ key }) => key === start);
  const last = rows.findIndex(({ key }) => key === end);
  if (first < 0 || last < 0 || rows[first].groupKey !== rows[last].groupKey) return [];
  return rows.slice(Math.min(first, last), Math.max(first, last) + 1);
};

export function useTableCellSelection(
  context: string,
  enabled: boolean,
  writable: boolean,
  placements: readonly Placement[],
  properties: readonly DbProperty[],
  onMutate: ((action: DbBulkRowMutation) => Promise<unknown>) | undefined,
) {
  const [stored, setRange] = useState<Range>();
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const drag = useRef<Drag | undefined>(undefined);
  const canFill = (property: DbProperty) => writable && fillable.has(property.type);
  const validProperty = (id: string) => properties.some((property) => property.id === id && canFill(property));
  const range = enabled && stored?.context === context ? stored : undefined;
  const rows = range ? span(placements, range.source.placementKey, range.end.placementKey) : [];
  const firstColumn = range ? properties.findIndex(({ id }) => id === range.source.propertyId) : -1;
  const lastColumn = range ? properties.findIndex(({ id }) => id === range.end.propertyId) : -1;
  const columns = firstColumn < 0 || lastColumn < 0 ? [] :
    properties.slice(Math.min(firstColumn, lastColumn), Math.max(firstColumn, lastColumn) + 1);
  if (stored && (!rows.length || !columns.length)) setRange(undefined);
  const keys = new Set(rows.map(({ key }) => key));
  const propertyIds = new Set(columns.map(({ id }) => id));

  const endDrag = () => {
    const active = drag.current;
    drag.current = undefined;
    if (active?.handle.hasPointerCapture(active.pointerId)) active.handle.releasePointerCapture(active.pointerId);
  };

  const clear = () => {
    endDrag();
    setRange(undefined);
    setError(undefined);
  };

  const apply = async (propertyId: string, sourceId: string, value: DbValue, targets: readonly Placement[]) => {
    const ids = [...new Set(targets.map(({ row }) => row.id))].filter((id) => id !== sourceId);
    if (!ids.length || busyRef.current || !validProperty(propertyId) || !onMutate) return;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onMutate({ type: 'row.bulkUpdate', ids, cells: { [propertyId]: value }, mode: 'replace' });
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error());
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const selectTo = (source: TableCellPosition, end: TableCellPosition) => {
    if (!enabled || busyRef.current || !properties.some(({ id }) => id === source.propertyId) ||
        !properties.some(({ id }) => id === end.propertyId) || !span(placements, source.placementKey, end.placementKey).length) return false;
    setRange({ context, source, end });
    return true;
  };

  const extend = (source: TableCellPosition, rowDelta: number, columnDelta: number, toEdge = false) => {
    if (!enabled || busyRef.current) return;
    const end = range?.source.placementKey === source.placementKey && range.source.propertyId === source.propertyId
      ? range.end : source;
    const row = placements.findIndex(({ key }) => key === end.placementKey);
    const column = properties.findIndex(({ id }) => id === end.propertyId);
    if (row < 0 || column < 0) return;
    const group = placements[row].groupKey;
    const groupRows = toEdge && rowDelta !== 0 ? placements.filter(({ groupKey }) => groupKey === group) : undefined;
    const target = groupRows ? groupRows[rowDelta < 0 ? 0 : groupRows.length - 1] : placements[row + rowDelta];
    const nextColumn = toEdge && columnDelta !== 0 ? (columnDelta < 0 ? 0 : properties.length - 1) : column + columnDelta;
    const property = properties[nextColumn];
    if (!target || !property) return;
    const next = { placementKey: target.key, propertyId: property.id };
    if (selectTo(source, next)) return next;
  };

  const duplicate = () => {
    if (!range || range.dragging || rows.length < 2 || columns.length !== 1 || !validProperty(range.source.propertyId)) return false;
    const source = rows.find(({ key }) => key === range.source.placementKey);
    if (!source) return false;
    void apply(range.source.propertyId, source.row.id, source.row.cells[range.source.propertyId] ?? null, rows);
    return true;
  };

  const begin = (event: PointerEvent<HTMLButtonElement>, source: TableCellPosition) => {
    const handle = event.currentTarget;
    const table = handle.closest('table');
    const origin = placements.find(({ key }) => key === source.placementKey);
    if (!table || !origin || !event.isPrimary || event.button !== 0 || !validProperty(source.propertyId) || busyRef.current || drag.current) return;
    const next = { context, source, end: source, dragging: true };
    drag.current = {
      pointerId: event.pointerId, handle, table, range: next,
      groupRows: placements.filter(({ groupKey }) => groupKey === origin.groupKey).map(({ key }) => key),
      value: origin.row.cells[source.propertyId] ?? null,
    };
    event.preventDefault();
    event.stopPropagation();
    handle.setPointerCapture(event.pointerId);
    setRange(next);
    return true;
  };

  const targetAt = (event: PointerEvent<HTMLButtonElement>, active: Drag) => {
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLTableRowElement>('tr[data-table-placement-key]');
    const key = target?.dataset.tablePlacementKey;
    if (target?.closest('table') === active.table && key && active.groupRows.includes(key)) return key;
  };

  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointerId) return;
    if (active.range.context !== context || !validProperty(active.range.source.propertyId)) {
      clear();
      return;
    }
    const endKey = targetAt(event, active);
    if (endKey) setRange((current) => current?.end.placementKey === endKey ? current : {
      ...active.range, end: { ...active.range.source, placementKey: endKey },
    });
  };

  const finish = (event: PointerEvent<HTMLButtonElement>) => {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointerId) return;
    endDrag();
    const { source } = active.range;
    const endKey = targetAt(event, active);
    if (!endKey || active.range.context !== context || !validProperty(source.propertyId)) {
      setRange(undefined);
      return;
    }
    const first = active.groupRows.indexOf(source.placementKey), last = active.groupRows.indexOf(endKey);
    const expected = active.groupRows.slice(Math.min(first, last), Math.max(first, last) + 1);
    const targets = span(placements, source.placementKey, endKey);
    const origin = targets.find(({ key }) => key === source.placementKey);
    if (!origin || targets.length !== expected.length || targets.some(({ key }, index) => key !== expected[index])) {
      setRange(undefined);
      return;
    }
    setRange({ context, source, end: { ...source, placementKey: endKey } });
    void apply(source.propertyId, origin.row.id, active.value, targets);
  };

  const cancel = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current?.pointerId === event.pointerId) clear();
  };

  return { canFill, range, rows, columns, keys, propertyIds, error, busy, clear, selectTo, extend, duplicate, begin, move, finish, cancel };
}
