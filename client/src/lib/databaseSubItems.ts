import type { DbData, DbRow, DbView } from '../../../worker/src/lib/database-types';
import type { DatabaseDateFilterContext } from '../../../worker/src/lib/database-date-filter';
import { createReaderDatabaseDateFilterContext, visibleRows } from './databaseView';

const cardViews = new Set<DbView['type']>(['board', 'gallery', 'calendar']);
const nestedViews = new Set<DbView['type']>(['table', 'list', 'timeline']);

export function subItemDisplay(view: DbView): NonNullable<DbView['subItemsDisplay']> {
  if (view.subItemsDisplay === 'flat') return 'flat';
  if (cardViews.has(view.type)) return 'cards';
  return nestedViews.has(view.type) ? 'nested' : 'flat';
}

export function subItemFilter(view: DbView): NonNullable<DbView['subItemsFilter']> {
  if (cardViews.has(view.type)) return 'parents';
  return view.subItemsFilter ?? 'all';
}

export function subItemTree(rows: DbRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const roots: DbRow[] = [];
  const children = new Map<string, DbRow[]>();
  for (const row of rows) {
    const parentId = row.parentRowId;
    if (!parentId || !byId.has(parentId)) {
      roots.push(row);
      continue;
    }
    const siblings = children.get(parentId);
    if (siblings) siblings.push(row);
    else children.set(parentId, [row]);
  }
  return { roots, children };
}

/** Returns the rows allowed by the current view before grouping or collapsing. */
export function subItemViewRows(
  data: DbData, view: DbView, query = '', dateContext: DatabaseDateFilterContext = createReaderDatabaseDateFilterContext(),
): DbRow[] {
  if (!data.subItemsEnabled || view.type === 'chart') return visibleRows(data, view, query, dateContext);

  const filter = subItemFilter(view);
  if (filter === 'all') return visibleRows(data, view, query, dateContext);
  if (filter === 'children') {
    return visibleRows(data, view, query, dateContext).filter((row) => !!row.parentRowId);
  }

  const { children } = subItemTree(data.rows);
  const roots = visibleRows(data, view, '', dateContext).filter((row) => !row.parentRowId);
  if (subItemDisplay(view) === 'flat' && (view.filters.length || view.chartSlices?.length)) {
    const rootIds = new Set(roots.map(({ id }) => id));
    return visibleRows(data, view, query, dateContext).filter(({ id }) => rootIds.has(id));
  }

  const allowed = new Set<string>();
  const queue = [...roots];
  for (const row of queue) {
    if (allowed.has(row.id)) continue;
    allowed.add(row.id);
    for (const child of children.get(row.id) ?? []) queue.push(child);
  }
  const filteredData = { ...data, rows: data.rows.filter(({ id }) => allowed.has(id)) };
  const sortView = { ...view, filters: [], chartSlices: undefined };
  const matched = visibleRows(filteredData, sortView, query, dateContext);
  if (!query.trim() || subItemDisplay(view) === 'flat') return matched;

  // Keep parents for orientation while showing only matching branches during search.
  const matching = new Set<string>();
  const byId = new Map(filteredData.rows.map((row) => [row.id, row]));
  for (const row of matched) {
    let current: DbRow | undefined = row;
    while (current && !matching.has(current.id)) {
      matching.add(current.id);
      current = current.parentRowId ? byId.get(current.parentRowId) : undefined;
    }
  }
  return visibleRows(filteredData, sortView, '', dateContext).filter(({ id }) => matching.has(id));
}

export interface SubItemEntry {
  row: DbRow;
  depth: number;
  rootId: string;
  childCount: number;
}

export interface SubItemOutline {
  entries: ReadonlyMap<string, SubItemEntry>;
  collapsed: ReadonlySet<string>;
  toggle: (rowId: string) => void;
}

export function walkSubItems(
  roots: DbRow[],
  children: Map<string, DbRow[]>,
  collapsed?: ReadonlySet<string>,
): SubItemEntry[] {
  const visited = new Set<string>();
  const entries: SubItemEntry[] = [];
  const stack = roots.map((row) => ({ row, depth: 0, rootId: row.id })).reverse();
  while (stack.length) {
    const entry = stack.pop()!;
    const { row, depth, rootId } = entry;
    if (visited.has(row.id)) continue;
    visited.add(row.id);
    const descendants = children.get(row.id) ?? [];
    entries.push({ ...entry, childCount: descendants.length });
    if (collapsed?.has(row.id)) continue;
    for (let index = descendants.length - 1; index >= 0; index--) {
      const child = descendants[index];
      if (child) stack.push({ row: child, depth: depth + 1, rootId });
    }
  }
  return entries;
}
