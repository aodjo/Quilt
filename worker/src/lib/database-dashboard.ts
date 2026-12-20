import { normalizeSearch } from '../../../client/src/lib/searchText';
import { isCompleteDatabaseFilter } from './database-filter-match';
import type { DbDashboardFilter, DbData, DbFilter, DbProperty, DbView } from './database-types';

export function canUseDashboardView(type: DbView['type']) {
  return type !== 'dashboard' && type !== 'form';
}

export function dashboardFilterPropertyKey({ name, type }: Pick<DbProperty, 'name' | 'type'>) {
  return JSON.stringify([type, normalizeSearch(name)]);
}

export function dashboardWidgetProperties(data: DbData, view: DbView) {
  const layoutProperties = [view.groupBy, view.subGroupBy, view.dateProperty, view.timelineEndProperty, view.mapBy,
    view.chart?.categoryProperty, view.chart?.seriesProperty, view.chart?.valueProperty];
  return data.schema.properties.filter(({ id, type }) => type !== 'button' &&
    (type === 'title' || !view.hiddenProperties.includes(id) || layoutProperties.includes(id)));
}

export function dashboardPrivateFilter(type: DbProperty['type']) {
  return ['person', 'created_by', 'last_edited_by', 'relation'].includes(type);
}

export function dashboardWidgetView(
  data: DbData, view: DbView, filters: readonly DbDashboardFilter[], sourceId?: string, dashboardId?: string,
): DbView {
  if (!filters.length) return view;
  const properties = dashboardWidgetProperties(data, view);
  const conditions = filters.flatMap<DbFilter>((filter) => {
    const { condition } = filter;
    if (!isCompleteDatabaseFilter(condition)) return [];
    if (filter.scope === 'source' && (filter.sourceId ?? dashboardId) !== (sourceId ?? dashboardId)) return [];
    const selector = dashboardFilterPropertyKey({ name: filter.propertyName, type: filter.propertyType });
    const property = properties.find((property) => property.type === filter.propertyType && (filter.scope === 'shared'
      ? dashboardFilterPropertyKey(property) === selector : property.id === condition.propertyId));
    if (!property) return [];
    const projected = { ...condition, propertyId: property.id };
    if (filter.scope === 'shared') {
      // A source with the matching property may lack a selected choice. An unknown ID matches no cell.
      const optionId = (label: string) => property.options?.find(({ name }) => normalizeSearch(name) === normalizeSearch(label))?.id ?? '\u0000';
      if (condition.statusTargets) {
        const targets = condition.statusTargets.map((target) =>
          target.type === 'option' ? { ...target, value: optionId(target.value) } : target);
        projected.statusTargets = condition.operator === 'not_equals'
          ? targets.filter((target) => target.type !== 'option' || target.value !== '\u0000') : targets;
        if (!projected.statusTargets.length) return [];
      }
      if (typeof condition.value === 'string' && (property.type === 'select' || property.type === 'multi_select'))
        projected.value = optionId(condition.value);
    }
    return [projected];
  });
  if (!conditions.length) return view;
  return { ...view, filterMode: 'and', filters: view.filters.length
    ? [{ type: 'group', id: 'widget-filters', mode: view.filterMode, filters: view.filters }, ...conditions]
    : conditions };
}

export function localDashboardWidgets(data: DbData, databaseId: string): DbData {
  const needsProjection = data.views.some(({ dashboard, dashboardFilters }) =>
    dashboard?.some(({ widgets }) => widgets.some(({ sourceId }) => !!sourceId)) ||
    dashboardFilters?.some(({ sourceId, propertyType }) => !!sourceId || dashboardPrivateFilter(propertyType)));
  if (!needsProjection) return data;
  return { ...data, views: data.views.map((view) => {
    if (!view.dashboard) return view;
    const dashboard = view.dashboard.flatMap((row) => {
      const widgets = row.widgets.flatMap((widget) => widget.sourceId === databaseId
        ? [{ ...widget, sourceId: undefined }]
        : widget.sourceId ? [] : [widget]);
      return widgets.length ? [{ ...row, widgets }] : [];
    });
    const localViews = new Set(dashboard.flatMap(({ widgets }) => widgets.map(({ viewId }) => viewId)));
    const properties = data.views.filter(({ id }) => localViews.has(id)).flatMap((view) => dashboardWidgetProperties(data, view));
    const dashboardFilters = view.dashboardFilters?.flatMap((filter) => {
      if (dashboardPrivateFilter(filter.propertyType) || (filter.sourceId && filter.sourceId !== databaseId)) return [];
      if (!properties.some((property) => property.type === filter.propertyType && (filter.scope === 'source'
        ? property.id === filter.condition.propertyId
        : dashboardFilterPropertyKey(property) === dashboardFilterPropertyKey({ name: filter.propertyName, type: filter.propertyType })))) return [];
      return [{ ...filter, sourceId: undefined }];
    });
    return { ...view, dashboard, dashboardFilters };
  }) };
}
