import { databaseGroupMode } from './database-group-buckets';
import { getGroupProperty } from './database-grouping';
import type { DbData, DbView } from './database-types';

export function databaseRowTransferGroup(data: Pick<DbData, 'schema'>, view: DbView) {
  if (view.type !== 'table' || view.sorts.length || view.filters.length || view.chartSlices?.length || view.subGroupBy) return;
  const property = getGroupProperty(data, view);
  if ((property?.type === 'status' || property?.type === 'select') &&
    databaseGroupMode(property, view.groupSettings) === 'exact') return property;
}
