import { useRef, useState, type PointerEvent } from 'react';
import type { DbBulkRowMutation } from '../../../../worker/src/lib/database-types';
import type { DbProperty, DbRow, DbValue } from '../../lib/api';

export interface TableCellPosition {
  placementKey: string;
  propertyId: string;
}

type Placement = { key: string; row: DbRow; groupKey?: string };
type Range = { context: string; source: TableCellPosition; endKey: string; dragging?: boolean };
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

export function useTableCellFill(
  context: string,
  enabled: boolean,
  placements: readonly Placement[],
  properties: readonly DbProperty[],
  onMutate: ((action: DbBulkRowMutation) => Promise<unknown>) | undefined,
) {
  const [stored, setRange] = useState<Range>();
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const drag = useRef<Drag | undefined>(undefined);
  const canFill = (property: DbProperty) => enabled && fillable.has(property.type);
  const validProperty = (id: string) => properties.some((property) => property.id === id && canFill(property));
  const range = stored?.context === context && validProperty(stored.source.propertyId) ? stored : undefined;
  const rows = range ? span(placements, range.source.placementKey, range.endKey) : [];
  if (stored && !rows.length) setRange(undefined);
  const keys = new Set(rows.map(({ key }) => key));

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

  const selectTo = (source: TableCellPosition, endKey: string) => {
    if (!validProperty(source.propertyId) || busyRef.current || !span(placements, source.placementKey, endKey).length) return false;
    setRange({ context, source, endKey });
    return true;
  };

  const extend = (source: TableCellPosition, delta: -1 | 1) => {
    if (!validProperty(source.propertyId) || busyRef.current) return;
    const endKey = range?.source.placementKey === source.placementKey && range.source.propertyId === source.propertyId
      ? range.endKey : source.placementKey;
    const index = placements.findIndex(({ key }) => key === endKey);
    const target = index >= 0 ? placements[index + delta] : undefined;
    if (target && selectTo(source, target.key)) return target.key;
  };

  const duplicate = () => {
    if (!range || range.dragging || rows.length < 2) return false;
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
    const next = { context, source, endKey: source.placementKey, dragging: true };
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
    if (endKey) setRange((current) => current?.endKey === endKey ? current : { ...active.range, endKey });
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
    setRange({ context, source, endKey });
    void apply(source.propertyId, origin.row.id, active.value, targets);
  };

  const cancel = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current?.pointerId === event.pointerId) clear();
  };

  return { canFill, range, keys, error, busy, clear, selectTo, extend, duplicate, begin, move, finish, cancel };
}
