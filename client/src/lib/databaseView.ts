import type {
  DbData,
  DbFilter,
  DbFilterExpression,
  DbFilterMode,
  DbMutation,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
  DbViewAggregation,
} from '../../../worker/src/lib/database-types';
import { normalizeSearch } from './searchText';
import { randomDatabaseOptionColor } from './databaseCells';
import { databaseReaderTimeZone } from './databaseCalendar';
import { DATABASE_DATE_TYPES, splitDatabaseDate } from '../../../worker/src/lib/database-date';
import {
  createDatabaseDateFilterContext, matchesDatabaseDateFilter, type DatabaseDateFilterContext,
} from '../../../worker/src/lib/database-date-filter';
import {
  compileFilterExpressions,
  filterUsesValue,
  isFilterGroup,
  pruneFilterExpressions,
} from '../../../worker/src/lib/database-filters';
import { databaseStatusFilterMatch } from '../../../worker/src/lib/database-status';
import {
  chartAuthorizedGroupValues,
  chartGroupMembers,
  databaseRowValue as rowValue,
  isChartMeasureRow,
} from '../../../worker/src/lib/database-chart';

export { rowValue };

export function createReaderDatabaseDateFilterContext(now = new Date()) {
  return createDatabaseDateFilterContext({ now, timeZone: databaseReaderTimeZone() });
}

export function databaseViewPath(pageId: string, viewId: string, publicLink = false) {
  return `${publicLink ? '/l' : ''}/${encodeURIComponent(pageId)}?view=${encodeURIComponent(viewId)}`;
}

export function linkedDatabaseViewPath(sourceId: string, linkId: string) {
  return `/${encodeURIComponent(sourceId)}?linkedView=${encodeURIComponent(linkId)}`;
}

export function databaseViewPreferenceKey(
  pageId: string,
  actorId?: string,
  workspaceId?: string | null,
) {
  return `quilt.database.view:${actorId ?? 'link'}:${workspaceId ?? 'link'}:${pageId}`;
}

export function readDatabaseViewPreference(key: string) {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

export function rowOpenMode(view: Pick<DbView, 'type' | 'rowOpenMode'>) {
  return view.rowOpenMode ?? (view.type === 'gallery' || view.type === 'calendar' ? 'center' : 'side');
}

/** An archive view flattens its rows, and a live view lifts children whose archived parent is hidden. */
export function databaseRowsByArchive(data: Pick<DbData, 'rows' | 'archivedRowIds'>, archivedOnly = false) {
  const archived = new Set(data.archivedRowIds);
  if (!archivedOnly && !archived.size) return data.rows;
  return data.rows.filter(({ id }) => archived.has(id) === archivedOnly).map((row) =>
    row.parentRowId && (archivedOnly || archived.has(row.parentRowId)) ? { ...row, parentRowId: undefined } : row);
}

export function viewDateProperty(data: DbData, view: DbView) {
  return (
    data.schema.properties.find((property) => property.id === view.dateProperty) ??
    data.schema.properties.find((property) =>
      DATABASE_DATE_TYPES.some((type) => type === property.type),
    )
  );
}

export async function createDatabaseOption(
  mutate: (action: DbMutation) => Promise<DbData>,
  property: DbProperty,
  name: string,
  errorMessage: string,
): Promise<DbOption> {
  const option: DbOption = {
    id: crypto.randomUUID(), name: name.trim(),
    color: property.type === 'status' ? 'gray' : randomDatabaseOptionColor(),
  };
  const next = await mutate({ type: 'property.option.add', id: property.id, option });
  const saved = next.schema.properties
    .find((entry) => entry.id === property.id)
    ?.options?.find((entry) => entry.name === option.name);
  if (!saved) throw new Error(errorMessage);
  return saved;
}

export function isCompleteDatabaseFilter(filter: DbFilter) {
  if (filter.operator === 'is_relative') return !!filter.relativeDate;
  if (filter.operator === 'is_between') return !!(filter.dateRange?.start || filter.dateRange?.end);
  if (filter.relativeDate) return true;
  if (filter.statusTargets) return filter.statusTargets.length > 0;
  return !filterUsesValue(filter.operator) || String(filter.value ?? '').trim() !== '';
}

function requiredFilters(filters: DbFilterExpression[], mode: DbFilterMode): DbFilter[] {
  if (mode !== 'and' && filters.length > 1) return [];
  return filters.flatMap((filter) =>
    isFilterGroup(filter)
      ? requiredFilters(filter.filters, filter.mode)
      : [filter],
  );
}

export function seedNewRowStatus(
  data: DbData,
  view: DbView,
  cells: Record<string, DbValue>,
  templateId?: string | null,
): Record<string, DbValue> {
  const filters = requiredFilters(view.filters, view.filterMode);
  if (!filters.some((filter) => filter.operator === 'equals' && filter.statusTargets?.length))
    return cells;

  const selectedTemplate =
    templateId !== undefined
      ? templateId
      : view.defaultTemplateId !== undefined
        ? view.defaultTemplateId
        : data.defaultTemplateId;
  const template = selectedTemplate
    ? data.templates?.find(({ id }) => id === selectedTemplate)
    : undefined;
  const defaults: Record<string, DbValue> = {};
  for (const property of data.schema.properties) {
    if (property.type !== 'status' ||
        Object.hasOwn(cells, property.id) || Object.hasOwn(template?.cells ?? {}, property.id))
      continue;
    const constraints = filters.filter(({ propertyId }) => propertyId === property.id);
    const preferred = constraints.find((filter) => filter.operator === 'equals' && filter.statusTargets?.length);
    if (!preferred?.statusTargets) continue;
    const candidates = property.options?.filter((option) =>
      constraints.every((filter) => matchesDatabaseFilter(data, property, option.id, filter)),
    );
    for (const target of preferred.statusTargets) {
      const candidate = candidates?.find((option) => databaseStatusFilterMatch(
        property, option.id, { ...preferred, statusTargets: [target] },
      ));
      if (candidate) {
        defaults[property.id] = candidate.id;
        break;
      }
    }
  }
  return Object.keys(defaults).length ? { ...defaults, ...cells } : cells;
}

export function seedNewTablePasteRow(data: DbData, view: DbView, cells: Record<string, DbValue>) {
  const seeded = { ...seedNewRowStatus(data, view, cells, null) };
  const filters = requiredFilters(view.filters, view.filterMode);
  for (const property of data.schema.properties) {
    if (Object.hasOwn(seeded, property.id)) continue;
    const constraints = filters.filter(({ propertyId }) => propertyId === property.id);
    const exact = constraints.find(({ operator }) => operator === 'equals');
    let value: DbValue | undefined;
    if (property.type === 'checkbox') {
      if (constraints.some(({ operator }) => operator === 'is_checked')) value = true;
      else if (constraints.some(({ operator }) => operator === 'is_unchecked')) value = false;
    } else if (exact?.value !== undefined && exact.value !== null) {
      if (property.type === 'select') {
        value = property.options?.find((option) => option.id === exact.value || option.name === exact.value)?.id;
      } else if (property.type === 'number' && typeof exact.value === 'number') value = exact.value;
      else if (['title', 'text'].includes(property.type) && typeof exact.value === 'string') value = exact.value;
    }
    if (value !== undefined && constraints.every((filter) => matchesDatabaseFilter(data, property, value!, filter)))
      seeded[property.id] = value;
  }
  return seeded;
}

export function valueText(data: DbData, property: DbProperty, value: DbValue): string {
  const labels = new Map([
    ...(property.options ?? []).map((option) => [option.id, option.name] as const),
    ...(data.relationOptions?.[property.id] ?? []).map(
      (option) => [option.id, option.title] as const,
    ),
  ]);
  const scalar = (value: string | number | boolean | null) =>
    value === null
      ? ''
      : (labels.get(String(value)) ??
        (['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type)
          ? ''
          : String(value)));
  return Array.isArray(value) ? value.map(scalar).join(', ') : scalar(value);
}
export function matchesDatabaseFilter(
  data: DbData,
  property: DbProperty,
  actual: DbValue,
  filter: DbFilter,
  dateContext?: DatabaseDateFilterContext,
): boolean {
  const statusMatch = databaseStatusFilterMatch(property, actual, filter);
  if (statusMatch !== undefined) return statusMatch;
  const dateMatch = matchesDatabaseDateFilter(property, actual, filter, dateContext);
  if (dateMatch !== undefined) return dateMatch;
  const expected = filter.value ?? null;
  const empty = actual === null || actual === '' || (Array.isArray(actual) && actual.length === 0);
  const raw = normalizeSearch(Array.isArray(actual) ? actual.join(' ') : String(actual ?? ''));
  const label = normalizeSearch(valueText(data, property, actual));
  const needle = normalizeSearch(String(expected ?? ''));
  switch (filter.operator) {
    case 'is_empty':
      return empty;
    case 'is_not_empty':
      return !empty;
    case 'is_checked':
      return actual === true;
    case 'is_unchecked':
      return actual !== true;
    case 'contains':
      return raw.includes(needle) || label.includes(needle);
    case 'not_contains':
      return !raw.includes(needle) && !label.includes(needle);
    case 'starts_with':
      return raw.startsWith(needle) || label.startsWith(needle);
    case 'ends_with':
      return raw.endsWith(needle) || label.endsWith(needle);
    case 'equals':
      return Array.isArray(actual)
        ? actual.some((value) => String(value) === String(expected))
        : raw === needle || label === needle;
    case 'not_equals':
      return Array.isArray(actual)
        ? !actual.some((value) => String(value) === String(expected))
        : raw !== needle && label !== needle;
    case 'gt':
      return !empty && Number(actual) > Number(expected);
    case 'gte':
      return !empty && Number(actual) >= Number(expected);
    case 'lt':
      return !empty && Number(actual) < Number(expected);
    case 'lte':
      return !empty && Number(actual) <= Number(expected);
    case 'before':
      return !empty && Date.parse(splitDatabaseDate(actual)[0]) < Date.parse(String(expected));
    case 'after':
      return !empty && Date.parse(splitDatabaseDate(actual)[0]) > Date.parse(String(expected));
    case 'is_relative':
    case 'is_between':
    case 'on_or_before':
    case 'on_or_after':
      return false;
  }
}

export function visibleRows(
  data: DbData, view: DbView, query = '', dateContext: DatabaseDateFilterContext = createReaderDatabaseDateFilterContext(),
): DbRow[] {
  const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
  const slices = view.chartSlices ?? [];
  if (slices.some((slice) => slice.empty)) return [];
  const groupTests = slices.flatMap((slice) => [slice.category, slice.series]).flatMap((scope) => {
    if (!scope) return [];
    const property = properties.get(scope.propertyId);
    const keys = new Set(scope.keys);
    const available = property && chartAuthorizedGroupValues(data, property);
    return [(row: DbRow) => !!property && chartGroupMembers(
      property, rowValue(data, row, property), scope.dateBucket, available,
    ).some((group) => keys.has(group.key))];
  });
  const measureTests = slices.flatMap(({ measure }) => {
    if (!measure) return [];
    const property = properties.get(measure.propertyId);
    return [(row: DbRow) => !!property && isChartMeasureRow(
      property, rowValue(data, row, property), measure.aggregation,
    )];
  });
  const test = (row: DbRow, filter: DbFilter) => {
    const property = properties.get(filter.propertyId);
    return !!property && matchesDatabaseFilter(data, property, rowValue(data, row, property), filter, dateContext);
  };
  const filters = pruneFilterExpressions(view.filters, (filter) => {
    if (filter.operator !== 'is_relative' && filter.operator !== 'is_between') return true;
    return isCompleteDatabaseFilter(filter);
  });
  const matchesFilters = compileFilterExpressions(filters, view.filterMode, test);
  const terms = normalizeSearch([...slices.map((slice) => slice.search ?? ''), query].join(' ')).split(' ').filter(Boolean);
  const rows = data.rows.filter((row) => {
    if (groupTests.some((testGroup) => !testGroup(row))) return false;
    if (measureTests.some((testMeasure) => !testMeasure(row))) return false;
    if (matchesFilters && !matchesFilters(row)) return false;
    if (!terms.length) return true;
    const text = normalizeSearch(
      data.schema.properties
        .map((property) => valueText(data, property, rowValue(data, row, property)))
        .join(' '),
    );
    return terms.every((term) => text.includes(term));
  });
  if (view.rowOrder?.length) {
    const order = new Map(view.rowOrder.map((id, index) => [id, index]));
    rows.sort((left, right) =>
      (order.get(left.id) ?? order.size) - (order.get(right.id) ?? order.size),
    );
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return rows.sort((a, b) => {
    for (const sort of view.sorts) {
      const property = properties.get(sort.propertyId);
      if (!property) continue;
      const left = rowValue(data, a, property),
        right = rowValue(data, b, property);
      const leftEmpty = left === null || left === '',
        rightEmpty = right === null || right === '';
      if (leftEmpty !== rightEmpty) return leftEmpty ? 1 : -1;
      const compared =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : collator.compare(valueText(data, property, left), valueText(data, property, right));
      if (compared) return sort.direction === 'asc' ? compared : -compared;
    }
    return 0;
  });
}
export function viewProperties(data: DbData, view: DbView): DbProperty[] {
  const order = [
    ...new Set([...view.propertyOrder, ...data.schema.properties.map((property) => property.id)]),
  ];
  return order
    .map((id) => data.schema.properties.find((property) => property.id === id))
    .filter(
      (property): property is DbProperty =>
        !!property && (property.type === 'title' || !view.hiddenProperties.includes(property.id)),
    );
}
export function aggregate(values: DbValue[], operation: DbViewAggregation): DbValue {
  const flat = values.flatMap((value) => (Array.isArray(value) ? value : [value]));
  const present = flat.filter((value) => value !== null && value !== '');
  const numbers = present.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  switch (operation) {
    case 'count':
      return values.length;
    case 'count_values':
      return present.length;
    case 'count_unique':
      return new Set(present).size;
    case 'count_empty':
    case 'count_not_empty':
    case 'percent_empty':
    case 'percent_not_empty': {
      const nonEmpty = values.filter(
        (value) =>
          value !== null &&
          value !== '' &&
          (!Array.isArray(value) || value.some((item) => item !== null && item !== '')),
      ).length;
      const count = operation.endsWith('not_empty') ? nonEmpty : values.length - nonEmpty;
      return operation.startsWith('percent')
        ? values.length
          ? (count / values.length) * 100
          : 0
        : count;
    }
    case 'unique':
      return [...new Set(present)];
    case 'sum':
      return numbers.reduce((sum, value) => sum + value, 0);
    case 'average':
      return numbers.length
        ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length
        : null;
    case 'min':
      return numbers.length ? Math.min(...numbers) : null;
    case 'max':
      return numbers.length ? Math.max(...numbers) : null;
    case 'percent_checked':
      return flat.length ? (flat.filter((value) => value === true).length / flat.length) * 100 : 0;
    case 'earliest_date':
    case 'latest_date': {
      const dates = present
        .map((value) => {
          const [start, end] = splitDatabaseDate(value);
          return Date.parse(operation === 'latest_date' ? end || start : start);
        })
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      const date = operation === 'earliest_date' ? dates[0] : dates.at(-1);
      return date === undefined ? null : new Date(date).toISOString();
    }
    default:
      return present;
  }
}
