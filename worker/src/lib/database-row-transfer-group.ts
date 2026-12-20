import { databaseGroupMode } from './database-group-buckets';
import { getGroupProperty } from './database-grouping';
import type { DbData, DbView } from './database-types';

export function databaseRowTransferGroup(data: Pick<DbData, 'schema'>, view: DbView) {
  if (view.type !== 'table' || view.filters.length || view.chartSlices?.length || view.subGroupBy) return;
  const property = getGroupProperty(data, view);
  if (view.sorts.length && (property?.type !== 'status' || databaseGroupMode(property, view.groupSettings) !== 'exact')) return;
  if (property?.type === 'status' || (property?.type === 'select' &&
    databaseGroupMode(property, view.groupSettings) === 'exact')) return property;
}
