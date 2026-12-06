import type { DbData, DbView } from './database-types';

export function canUseDashboardView(type: DbView['type']) {
  return type !== 'dashboard' && type !== 'form';
}

export function localDashboardWidgets(data: DbData, databaseId: string): DbData {
  const hasExternalWidgets = data.views.some(({ dashboard }) =>
    dashboard?.some(({ widgets }) => widgets.some(({ sourceId }) => !!sourceId)));
  if (!hasExternalWidgets) return data;
  return { ...data, views: data.views.map((view) => view.dashboard ? {
    ...view,
    dashboard: view.dashboard.flatMap((row) => {
      const widgets = row.widgets.flatMap((widget) => widget.sourceId === databaseId
        ? [{ ...widget, sourceId: undefined }]
        : widget.sourceId ? [] : [widget]);
      return widgets.length ? [{ ...row, widgets }] : [];
    }),
  } : view) };
}
