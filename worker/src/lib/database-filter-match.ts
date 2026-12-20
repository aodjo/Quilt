import type { DbData, DbFilter, DbProperty, DbValue } from './database-types';
import { normalizeSearch } from '../../../client/src/lib/searchText';
import { splitDatabaseDate } from './database-date';
import { matchesDatabaseDateFilter, type DatabaseDateFilterContext } from './database-date-filter';
import { filterUsesValue } from './database-filters';
import { databaseStatusFilterMatch } from './database-status';
import { databasePlaceText } from './database-place';

export function isCompleteDatabaseFilter(filter: DbFilter) {
  if (filter.operator === 'is_relative') return !!filter.relativeDate;
  if (filter.operator === 'is_between') return !!(filter.dateRange?.start || filter.dateRange?.end);
  if (filter.relativeDate) return true;
  if (filter.statusTargets) return filter.statusTargets.length > 0;
  return !filterUsesValue(filter.operator) || String(filter.value ?? '').trim() !== '';
}

export function valueText(data: DbData, property: DbProperty, value: DbValue): string {
  if (property.type === 'place') return databasePlaceText(value);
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
  const raw = normalizeSearch(property.type === 'place' ? databasePlaceText(actual)
    : Array.isArray(actual) ? actual.join(' ') : String(actual ?? ''));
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
      return Array.isArray(actual) && property.type !== 'place'
        ? actual.some((value) => String(value) === String(expected))
        : raw === needle || label === needle;
    case 'not_equals':
      return Array.isArray(actual) && property.type !== 'place'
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
