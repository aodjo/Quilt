import type { DatabaseRowTransferStatusFilter } from './database-row-move-types';
import { defaultStatusOption, hasDatabaseStatusFilterTarget } from './database-status';
import type { DbData, DbView } from './database-types';

export function databaseRowTransferStatusFilter(
  data: Pick<DbData, 'schema'>, view: Pick<DbView, 'filters' | 'sorts' | 'chartSlices' | 'groupBy'>,
): DatabaseRowTransferStatusFilter | undefined {
  if (view.sorts.length || view.chartSlices?.length || view.groupBy || view.filters.length !== 1) return;
  const [filter] = view.filters;
  if (!filter || !('operator' in filter) || filter.operator !== 'equals' || !filter.statusTargets?.length) return;
  const { statusTargets: targets } = filter;
  const property = data.schema.properties.find(({ id }) => id === filter.propertyId);
  if (!property || targets.some((target) => !hasDatabaseStatusFilterTarget(property, target)) ||
    !targets.some((target) => target.type === 'option' || defaultStatusOption(property, target.value))) return;
  return { propertyId: filter.propertyId, targets };
}
