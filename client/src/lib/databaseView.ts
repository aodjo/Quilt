import type {
  DbData,
  DbFilter,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
  DbViewAggregation,
} from './api';
import { normalizeSearch } from './searchText';

export function isCompleteTitleFilter(filter: DbFilter) {
  return (
    filter.operator === 'is_empty' ||
    filter.operator === 'is_not_empty' ||
    String(filter.value ?? '').trim() !== ''
  );
}

export function rowValue(data: DbData, row: DbRow, property: DbProperty): DbValue {
  if (property.type === 'created_time') return row.createdAt;
  if (property.type === 'last_edited_time') return row.updatedAt;
  if (property.type === 'created_by') return row.createdBy ?? null;
  if (property.type === 'last_edited_by') return row.updatedBy ?? null;
  if (property.type === 'formula' || property.type === 'rollup')
    return data.computed?.[row.id]?.[property.id] ?? null;
  return row.cells[property.id] ?? null;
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
export function visibleRows(data: DbData, view: DbView, query = ''): DbRow[] {
  const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
  const test = (row: DbRow, filter: DbView['filters'][number]) => {
    const property = properties.get(filter.propertyId);
    if (!property) return false;
    const actual = rowValue(data, row, property),
      expected = filter.value ?? null;
    const empty =
      actual === null || actual === '' || (Array.isArray(actual) && actual.length === 0);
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
        return !empty && Date.parse(String(actual)) < Date.parse(String(expected));
      case 'after':
        return !empty && Date.parse(String(actual)) > Date.parse(String(expected));
    }
  };
  const terms = normalizeSearch(query).split(' ').filter(Boolean);
  const rows = data.rows.filter((row) => {
    if (
      view.filters.length &&
      !(view.filterMode === 'or'
        ? view.filters.some((filter) => test(row, filter))
        : view.filters.every((filter) => test(row, filter)))
    )
      return false;
    const text = normalizeSearch(
      data.schema.properties
        .map((property) => valueText(data, property, rowValue(data, row, property)))
        .join(' '),
    );
    return terms.every((term) => text.includes(term));
  });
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
        .map((value) => Date.parse(String(value)))
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      return dates.length
        ? new Date(operation === 'earliest_date' ? dates[0] : dates[dates.length - 1]).toISOString()
        : null;
    }
    default:
      return present;
  }
}
