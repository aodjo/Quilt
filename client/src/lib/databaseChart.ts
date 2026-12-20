import type { DbChartConfig, DbChartGroupScope } from '../../../worker/src/lib/database-types';
import {
  chartAggregations,
  chartAuthorizedGroupValues,
  chartDateBucket,
  chartGroupMembers,
  chartValueKey,
  defaultChartCategory,
  EMPTY_CHART_GROUP,
  isChartMeasureRow,
} from '../../../worker/src/lib/database-chart';
import type { DbData, DbProperty, DbRow, DbValue } from './api';
import { aggregate, rowValue, valueText } from './databaseView';

interface Labels {
  locale: string;
  empty: string;
  all: string;
  yes: string;
  no: string;
}

export interface ChartGroup {
  key: string;
  label: string;
  order: string | number;
}

export interface ChartPoint {
  value: number | null;
  rows: DbRow[];
}

export interface ChartBucket extends ChartGroup {
  points: Map<string, ChartPoint>;
}

type Calculation = NonNullable<DbChartConfig['aggregation']>;
const ALL = '@all';

function groupResolver(
  data: DbData,
  property: DbProperty | undefined,
  bucket: DbChartConfig['dateBucket'],
  labels: Labels,
) {
  const all = { key: ALL, label: labels.all, order: 0 };
  const empty = { key: EMPTY_CHART_GROUP, label: labels.empty, order: '' };
  const optionOrder = new Map(property?.options?.map((option, index) => [option.id, index]));
  const available = property && chartAuthorizedGroupValues(data, property);
  const dateBucket = property && chartDateBucket(property, bucket);
  const dateFormat = new Intl.DateTimeFormat(labels.locale, {
    timeZone: 'UTC',
    year: 'numeric',
    ...(bucket !== 'year' && { month: 'short' }),
    ...((bucket === 'day' || bucket === 'week') && { day: 'numeric' }),
  });
  const known =
    property?.options?.map(({ id, name }, index) => ({
      key: chartValueKey(id),
      label: name,
      order: index,
    })) ?? [];
  const resolve = (row: DbRow): ChartGroup[] => {
    if (!property) return [all];
    const raw = rowValue(data, row, property);
    return chartGroupMembers(property, raw, dateBucket, available).map(({ key, value, date }) => {
      if (value === null) return empty;
      if (date) {
        return {
          key,
          label:
            bucket === 'quarter'
              ? `${date.getUTCFullYear()} Q${Math.floor(date.getUTCMonth() / 3) + 1}`
              : dateFormat.format(date),
          order: date.getTime(),
        };
      }
      const label =
        typeof value === 'boolean'
          ? value
            ? labels.yes
            : labels.no
          : valueText(data, property, value);
      return {
        key,
        label,
        order: typeof value === 'number' ? value : (optionOrder.get(String(value)) ?? label),
      };
    });
  };
  return { known, resolve };
}

function hiddenKeys(
  scope: DbChartGroupScope | undefined,
  property: DbProperty | undefined,
  dateBucket: DbChartConfig['dateBucket'],
) {
  return new Set(
    property &&
      scope?.propertyId === property.id &&
      scope.dateBucket === chartDateBucket(property, dateBucket)
      ? scope.keys
      : [],
  );
}

function measure(values: DbValue[], calculation: Calculation): number | null {
  if (calculation === 'median') {
    const numbers = values
      .flatMap((value) => (typeof value === 'number' && Number.isFinite(value) ? [value] : []))
      .sort((a, b) => a - b);
    if (!numbers.length) return null;
    const middle = Math.floor(numbers.length / 2);
    return numbers.length % 2 ? numbers[middle] : numbers[middle - 1] / 2 + numbers[middle] / 2;
  }
  const result = aggregate(values, calculation);
  return typeof result === 'number' && Number.isFinite(result) ? result : null;
}

export function buildDatabaseChart(
  data: DbData,
  rows: DbRow[],
  config: DbChartConfig,
  labels: Labels,
) {
  const kind = config.kind ?? 'vertical';
  const sort = config.sort ?? 'labelAsc';
  const numeric = kind === 'number';
  const donut = kind === 'donut';
  const category = numeric
    ? undefined
    : (data.schema.properties.find((property) => property.id === config.categoryProperty) ??
      defaultChartCategory(data.schema.properties));
  const series =
    numeric || donut
      ? undefined
      : data.schema.properties.find((property) => property.id === config.seriesProperty);
  const value = data.schema.properties.find((property) => property.id === config.valueProperty);
  const calculation = config.aggregation ?? chartAggregations(value)[0];
  const hiddenCategories = hiddenKeys(config.hiddenCategories, category, config.dateBucket);
  const hiddenSeries = hiddenKeys(config.hiddenSeries, series, config.dateBucket);
  const measureRows = value
    ? rows.filter((row) => isChartMeasureRow(value, rowValue(data, row, value), calculation))
    : rows;
  const seriesGroups = new Map<string, ChartGroup>();
  const groups = new Map<string, ChartBucket>();
  const byCategory = groupResolver(data, category, config.dateBucket, labels);
  const bySeries = groupResolver(data, series, config.dateBucket, labels);
  const readValue = (row: DbRow) => {
    if (!value) return null;
    const raw = rowValue(data, row, value);
    return value.type === 'formula' && Array.isArray(raw) ? null : raw;
  };

  if (numeric) {
    const metric = measure(measureRows.map(readValue), calculation);
    return {
      kind,
      category,
      series,
      value,
      calculation,
      metric,
      buckets: [],
      seriesGroups: [],
      categoryChoices: [],
      seriesChoices: [],
      hiddenCategories,
      hiddenSeries,
      metricRows: measureRows,
      omitted: 0,
      cumulative: false,
    };
  }
  if (!config.omitZero && (calculation === 'count' || calculation === 'sum')) {
    for (const group of byCategory.known) groups.set(group.key, { ...group, points: new Map() });
  }
  // Retain the category and series labels of all matching rows even when
  // some rows omit the numeric property being aggregated.
  const contributing = new Set(measureRows);
  for (const row of rows) {
    const [seriesGroup] = bySeries.resolve(row);
    seriesGroups.set(seriesGroup.key, seriesGroup);
    for (const categoryGroup of byCategory.resolve(row)) {
      let current = groups.get(categoryGroup.key);
      if (!current) {
        current = { ...categoryGroup, points: new Map() };
        groups.set(current.key, current);
      }
      const point = current.points.get(seriesGroup.key) ?? { rows: [], value: null };
      if (contributing.has(row)) point.rows.push(row);
      current.points.set(seriesGroup.key, point);
    }
  }
  const groupValue = new Map<string, number>();
  for (const group of groups.values()) {
    let total = 0;
    for (const [seriesKey, point] of group.points) {
      const values = point.rows.map(readValue);
      point.value = measure(values, calculation);
      if (!hiddenSeries.has(seriesKey)) total += point.value ?? 0;
    }
    groupValue.set(group.key, total);
  }
  const collator = new Intl.Collator(labels.locale, { numeric: true, sensitivity: 'base' });
  const compare = (left: ChartGroup, right: ChartGroup) => {
    if (left.key === EMPTY_CHART_GROUP) return right.key === EMPTY_CHART_GROUP ? 0 : 1;
    if (right.key === EMPTY_CHART_GROUP) return -1;
    return typeof left.order === 'number' && typeof right.order === 'number'
      ? left.order - right.order
      : collator.compare(left.label, right.label);
  };
  const sorted = [...groups.values()]
    .filter(
      (group) =>
        !config.omitZero ||
        [...group.points].some(([key, point]) => !hiddenSeries.has(key) && point.value),
    )
    .sort((left, right) => {
      if (sort === 'valueAsc' || sort === 'valueDesc') {
        const delta = (groupValue.get(left.key) ?? 0) - (groupValue.get(right.key) ?? 0);
        return (sort === 'valueDesc' ? -delta : delta) || compare(left, right);
      }
      return (sort === 'labelDesc' ? -1 : 1) * compare(left, right);
    });
  const activeCategories = sorted.filter((group) => !hiddenCategories.has(group.key));
  const buckets = activeCategories.slice(0, 100);
  const sortedSeries = [...seriesGroups.values()].sort(compare);
  const activeSeries = sortedSeries.filter((group) => !hiddenSeries.has(group.key));
  const visibleSeries = activeSeries.slice(0, 20);
  if (!visibleSeries.length && !series)
    visibleSeries.push({ key: ALL, label: labels.all, order: 0 });
  const cumulative =
    !!config.cumulative &&
    !donut &&
    sort === 'labelAsc' &&
    (calculation === 'count' || calculation === 'sum');
  for (const seriesGroup of visibleSeries) {
    let running = 0;
    for (const group of buckets) {
      const point = group.points.get(seriesGroup.key);
      if (cumulative) {
        running += point?.value ?? 0;
        group.points.set(seriesGroup.key, { value: running, rows: point?.rows ?? [] });
      } else if (!point && (calculation === 'count' || calculation === 'sum')) {
        group.points.set(seriesGroup.key, { value: 0, rows: [] });
      }
    }
  }
  return {
    kind,
    category,
    series,
    value,
    calculation,
    metric: null,
    buckets,
    seriesGroups: visibleSeries,
    categoryChoices: [...groups.values()].sort(compare),
    seriesChoices: [
      ...new Map([...bySeries.known, ...sortedSeries].map((group) => [group.key, group])).values(),
    ].sort(compare),
    hiddenCategories,
    hiddenSeries,
    metricRows: measureRows,
    omitted:
      activeCategories.length -
      buckets.length +
      Math.max(0, activeSeries.length - visibleSeries.length),
    cumulative,
  };
}
