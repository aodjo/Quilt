import { DASHBOARD_ROW_WIDGET_LIMIT, type DbDashboardRow, type DbDashboardWidget } from '../../../../worker/src/lib/database-types';

export type DashboardDropTarget =
  | { kind: 'widget'; rowId: string; widgetId?: string; after?: boolean }
  | { kind: 'row'; beforeRowId?: string };

export function createDashboardRow(widget: DbDashboardWidget): DbDashboardRow {
  return { id: crypto.randomUUID(), height: 360, widgets: [widget] };
}

export function canDropDashboardWidget(rows: DbDashboardRow[], widgetId: string, target: DashboardDropTarget) {
  const source = rows.find(({ widgets }) => widgets.some(({ id }) => id === widgetId));
  if (!source) return false;
  if (target.kind === 'row') return !target.beforeRowId || rows.some(({ id }) => id === target.beforeRowId);
  const destination = rows.find(({ id }) => id === target.rowId);
  return !!destination && (source === destination || destination.widgets.length < DASHBOARD_ROW_WIDGET_LIMIT);
}

export function moveDashboardWidget(rows: DbDashboardRow[], widgetId: string, target: DashboardDropTarget) {
  if (!canDropDashboardWidget(rows, widgetId, target)) return rows;
  const source = rows.find(({ widgets }) => widgets.some(({ id }) => id === widgetId))!;
  const widget = source.widgets.find(({ id }) => id === widgetId)!;
  if (target.kind === 'row') {
    if (source.widgets.length === 1 && target.beforeRowId === source.id) return rows;
    const remaining = rows.flatMap((row) => row !== source ? [row] : source.widgets.length === 1
      ? [] : [{ ...row, widgets: row.widgets.filter(({ id }) => id !== widgetId) }]);
    const insertAt = target.beforeRowId === undefined ? remaining.length : remaining.findIndex(({ id }) => id === target.beforeRowId);
    const moved = source.widgets.length === 1 ? source : createDashboardRow(widget);
    return [...remaining.slice(0, insertAt), moved, ...remaining.slice(insertAt)];
  }
  if (target.widgetId === widgetId) return rows;
  return rows.flatMap((row) => {
    if (row !== source && row.id !== target.rowId) return [row];
    const widgets = row.widgets.filter(({ id }) => id !== widgetId);
    if (row.id === target.rowId) {
      const anchor = widgets.findIndex(({ id }) => id === target.widgetId);
      widgets.splice(anchor < 0 ? widgets.length : anchor + Number(!!target.after), 0, widget);
    }
    return widgets.length ? [{ ...row, widgets }] : [];
  });
}
