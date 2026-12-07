import type { DatabaseRowTransferStatusFilter } from './database-row-move-types';
import { hasDatabaseStatusFilterTarget } from './database-status';
import type { DbData, DbView } from './database-types';

export function databaseRowTransferStatusFilter(
  data: Pick<DbData, 'schema'>, view: Pick<DbView, 'filters' | 'sorts' | 'chartSlices' | 'groupBy'>,
): DatabaseRowTransferStatusFilter | undefined {
  if (view.sorts.length || view.chartSlices?.length || view.groupBy || view.filters.length !== 1) return;
  const [filter] = view.filters;
  if (!filter || !('operator' in filter) || filter.operator !== 'equals' || filter.statusTargets?.length !== 1) return;
  const property = data.schema.properties.find(({ id }) => id === filter.propertyId);
  const [target] = filter.statusTargets;
  if (!target || target.type !== 'option' || !hasDatabaseStatusFilterTarget(property, target)) return;
  return { propertyId: filter.propertyId, targets: [target] };
}
