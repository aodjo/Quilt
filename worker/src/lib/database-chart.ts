import type {
  DbChartConfig,
  DbChartGroupScope,
  DbData,
  DbProperty,
  DbRow,
  DbValue,
} from './database-types';
import { DATABASE_DATE_TYPES, splitDatabaseDate } from './database-date';
import { databaseStatusValue } from './database-status';
import { databaseUniqueId } from './database-unique-id';

export const EMPTY_CHART_GROUP = '@empty';
export const chartValueKey = (value: string | number | boolean) => `value:${JSON.stringify(value)}`;

export function databaseRowValue(data: DbData, row: DbRow, property: DbProperty): DbValue {
  if (property.type === 'unique_id') return databaseUniqueId(property, row);
  if (property.type === 'created_time') return row.createdAt;
  if (property.type === 'last_edited_time') return row.updatedAt;
  if (property.type === 'created_by') return row.createdBy ?? null;
  if (property.type === 'last_edited_by') return row.updatedBy ?? null;
  if (property.type === 'formula' || property.type === 'rollup')
    return data.computed?.[row.id]?.[property.id] ?? null;
  return databaseStatusValue(property, row.cells[property.id]);
}

export function chartDateBucket(property: DbProperty, bucket: DbChartConfig['dateBucket']) {
  return DATABASE_DATE_TYPES.some((type) => type === property.type)
    ? (bucket ?? 'month')
    : undefined;
}

export function chartGroupMembers(
  property: DbProperty,
  raw: DbValue,
  bucket: DbChartConfig['dateBucket'],
  available?: ReadonlySet<string>,
): { key: string; value: string | number | boolean | null; date?: Date }[] {
  if (bucket && typeof raw === 'string') {
    const date = new Date(splitDatabaseDate(raw)[0].slice(0, 10));
    if (Number.isFinite(date.getTime())) {
      const month = date.getUTCMonth();
      if (bucket === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      if (bucket === 'year') date.setUTCMonth(0, 1);
      if (bucket === 'quarter') date.setUTCMonth(month - (month % 3), 1);
      if (bucket === 'month') date.setUTCDate(1);
      return [{ key: `date:${date.toISOString().split('T')[0]}`, value: raw, date }];
    }
    return [{ key: EMPTY_CHART_GROUP, value: null }];
  }
  const values = Array.isArray(raw)
    ? property.type === 'formula'
      ? []
      : [...new Set(raw)]
    : [raw];
  const groups = values.flatMap((value) =>
    value === null || value === '' || (available && !available.has(String(value)))
      ? []
      : [{ key: chartValueKey(value), value }],
  );
  return groups.length ? groups : [{ key: EMPTY_CHART_GROUP, value: null }];
}

export function chartAuthorizedGroupValues(data: DbData, property: DbProperty) {
  return property.type === 'relation' || property.type === 'person'
    ? new Set(
        data.relationOptions?.[property.id]?.filter((option) => option.title).map(({ id }) => id),
      )
    : undefined;
}

export function isChartMeasureRow(
  property: DbProperty,
  value: DbValue,
  aggregation: NonNullable<DbChartConfig['aggregation']>,
) {
  if (aggregation === 'count') return true;
  if (aggregation === 'count_values' || aggregation === 'count_unique') {
    if (Array.isArray(value))
      return property.type !== 'formula' && value.some((item) => item !== '' && item !== null);
    return value !== null && value !== '';
  }
  return typeof value === 'number' && Number.isFinite(value);
}

/** Keep stored group selections within the viewer's resolved values. */
export function projectChartGroupScopes(data: DbData): DbData {
  const visibleKeys = new Map<string, Set<string>>();
  const project = (scope: DbChartGroupScope | undefined) => {
    if (!scope?.keys.length) return scope;
    const property = data.schema.properties.find((entry) => entry.id === scope.propertyId);
    if (!property || !['relation', 'person', 'formula'].includes(property.type)) return scope;
    const id = `${property.id}:${scope.dateBucket ?? ''}`;
    let known = visibleKeys.get(id);
    if (!known) {
      known = new Set<string>();
      const available = chartAuthorizedGroupValues(data, property);
      for (const row of data.rows)
        for (const member of chartGroupMembers(
          property,
          databaseRowValue(data, row, property),
          scope.dateBucket,
          available,
        ))
          known.add(member.key);
      visibleKeys.set(id, known);
    }
    const keys = scope.keys.filter((key) => known.has(key));
    return keys.length === scope.keys.length ? scope : { ...scope, keys };
  };
  let changed = false;
  const views = data.views.map((view) => {
    const categories = project(view.chart?.hiddenCategories);
    const series = project(view.chart?.hiddenSeries);
    const slices = view.chartSlices?.map((slice) => {
      const category = project(slice.category);
      const series = project(slice.series);
      return category === slice.category && series === slice.series
        ? slice
        : { ...slice, category, series };
    });
    if (
      categories === view.chart?.hiddenCategories &&
      series === view.chart?.hiddenSeries &&
      !slices?.some((slice, index) => slice !== view.chartSlices![index])
    )
      return view;
    changed = true;
    return {
      ...view,
      ...(view.chart && {
        chart: { ...view.chart, hiddenCategories: categories, hiddenSeries: series },
      }),
      ...(slices && { chartSlices: slices }),
    };
  });
  return changed ? { ...data, views } : data;
}

export function chartPropertyAllowed(property: DbProperty, role: 'category' | 'value' | 'series') {
  if (['rollup', 'file', 'created_by', 'last_edited_by'].includes(property.type)) return false;
  if (role === 'series') return ['select', 'status', 'checkbox'].includes(property.type);
  return true;
}

export function defaultChartCategory(properties: DbProperty[]) {
  return (
    properties.find((property) => ['status', 'select', 'date'].includes(property.type)) ??
    properties.find((property) => property.type === 'title')
  );
}

export function chartAggregations(
  property: DbProperty | undefined,
): NonNullable<DbChartConfig['aggregation']>[] {
  if (!property) return ['count'];
  if (property.type === 'number' || property.type === 'formula')
    return ['count_values', 'count_unique', 'sum', 'average', 'median', 'min', 'max'];
  return ['count_values', 'count_unique'];
}
