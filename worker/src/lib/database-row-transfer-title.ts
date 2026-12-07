import { normalizeSearch } from '../../../client/src/lib/searchText';
import type { DbData, DbView } from './database-types';

export function databaseRowTransferTitleFilter(
  data: Pick<DbData, 'schema'>, view: Pick<DbView, 'filters' | 'sorts' | 'chartSlices'>,
): string | undefined {
  if (view.sorts.length || view.chartSlices?.length || view.filters.length !== 1) return;
  const [filter] = view.filters;
  if (!filter || !('operator' in filter) || filter.operator !== 'contains' || typeof filter.value !== 'string' ||
    filter.statusTargets || filter.relativeDate || filter.dateRange || filter.dateEndpoint) return;
  if (!data.schema.properties.some(({ id, type }) => id === filter.propertyId && type === 'title')) return;
  return normalizeSearch(filter.value) ? filter.value : undefined;
}

export function databaseRowTransferTitleMatches(title: string, needle: string): boolean {
  return normalizeSearch(title).includes(normalizeSearch(needle));
}
