import { subItemFilter, subItemViewRows } from '../../../client/src/lib/databaseSubItems';
import { projectChartGroupScopes } from './database-chart';
import { pruneDependencyLinks } from './database-dependencies';
import { localDashboardWidgets } from './database-dashboard';
import { filterConditions } from './database-filters';
import { evaluateDatabase } from './database-formula';
import { projectDatabaseGroupSettings } from './database-grouping';
import { projectDatabaseConditionalColors } from './database-conditional-colors';
import { projectDatabaseRelationDisplay } from './database-relation-display';
import {
  createDatabaseDateFilterContext,
  snapshotDatabaseDateFilterContext,
  viewHasDatabaseDateFilters,
  type DatabaseDateFilterContext,
} from './database-date-filter';
import { projectDatabaseTemplates } from './database';
import { pruneDatabaseSorts, type DbData, type DbView } from './database-types';

/** The caller supplies only related databases readable within the public view's access scope. */
export async function projectPublicDatabaseView(
  sourceId: string,
  original: DbData,
  view: DbView,
  readRelated: (id: string) => Promise<DbData | null>,
  selection?: ReadonlyMap<string, readonly string[]>,
  options: { dateContext?: DatabaseDateFilterContext; frozen?: boolean } = {},
): Promise<{ data: DbData; rowScopes?: Record<string, string[]> }> {
  const dateContext = options.dateContext ?? createDatabaseDateFilterContext();
  const copyRows = (database: DbData): DbData => ({
    ...database,
    rows: database.rows.map((row) => ({ ...row, cells: { ...row.cells } })),
  });
  const data = copyRows(original);
  const related: Record<string, DbData> = Object.assign(Object.create(null), { [sourceId]: data });
  const attempted = new Set([sourceId]);
  const queue = [data];
  for (let cursor = 0; cursor < queue.length && attempted.size < 32; cursor++) {
    for (const property of queue[cursor]!.schema.properties) {
      if (attempted.size >= 32) break;
      const id = property.relation?.databaseId;
      if (!id || attempted.has(id)) continue;
      attempted.add(id);
      const target = await readRelated(id);
      if (target) {
        const copy = copyRows(target);
        related[id] = copy;
        queue.push(copy);
      }
    }
  }

  const privateProperties = (database: DbData) => database.schema.properties.filter((property) =>
    ['person', 'created_by', 'last_edited_by'].includes(property.type) ||
    (property.relation && !related[property.relation.databaseId]));
  const relatedRowIds = new Map(Object.entries(related).map(([id, value]) => [id, new Set(value.rows.map((row) => row.id))]));
  const privateIds = new Set(privateProperties(data).map(({ id }) => id));
  for (const collection of queue) {
    const properties = privateProperties(collection);
    const hasUniqueId = collection.schema.properties.some(({ type }) => type === 'unique_id');
    const relations = collection.schema.properties.flatMap((property) => {
      const ids = property.relation && relatedRowIds.get(property.relation.databaseId);
      return ids ? [{ id: property.id, ids }] : [];
    });
    for (const row of collection.rows) {
      delete row.createdBy;
      delete row.updatedBy;
      if (!hasUniqueId) delete row.uniqueNumber;
      for (const property of properties) delete row.cells[property.id];
      for (const relation of relations) {
        const values = row.cells[relation.id];
        if (Array.isArray(values))
          row.cells[relation.id] = values.filter((value) => typeof value === 'string' && relation.ids.has(value));
      }
    }
  }
  const relationOptions: NonNullable<DbData['relationOptions']> = {};
  for (const property of data.schema.properties) {
    const target = property.relation && related[property.relation.databaseId];
    if (target) {
      const title = target.schema.properties.find((property) => property.type === 'title')!.id;
      relationOptions[property.id] = target.rows.map((row) => ({ id: row.id, title: String(row.cells[title] ?? '') }));
    }
  }
  const scoped = projectChartGroupScopes(projectDatabaseTemplates({
    ...data,
    views: [{ ...view, sorts: pruneDatabaseSorts(view.sorts, data.schema.properties) }],
    defaultViewId: view.id,
    relationOptions,
    ...evaluateDatabase(data, related, dateContext.now),
  }));
  const savedView = scoped.views[0]!;
  const hierarchyFilter = data.subItemsEnabled && savedView.type !== 'chart';
  const scopedParents = hierarchyFilter && subItemFilter(savedView) === 'parents';
  const visible = selection && scopedParents ? [] : subItemViewRows(scoped, savedView, '', dateContext);
  const rowScopes: Record<string, string[]> | undefined = selection && Object.create(null);
  let rows = visible;
  if (selection && rowScopes) {
    const byId = new Map(scoped.rows.map((row) => [row.id, row]));
    const order = new Map(visible.map((row, index) => [row.id, index]));
    const included = new Set<string>();
    for (const [hostId, ids] of selection) {
      const matching = scopedParents
        ? subItemViewRows({ ...scoped, rows: ids.flatMap((id) => byId.get(id) ?? []) }, savedView, '', dateContext).map(({ id }) => id)
        : ids.filter((id) => order.has(id)).sort((left, right) => order.get(left)! - order.get(right)!);
      if (!matching.length) continue;
      rowScopes[hostId] = matching;
      for (const id of matching) included.add(id);
    }
    rows = scopedParents ? [...included].map((id) => byId.get(id)!) : visible.filter(({ id }) => included.has(id));
  }
  const ids = new Set(rows.map(({ id }) => id));
  const match = <T>(values: Record<string, T> = {}) =>
    Object.fromEntries(Object.entries(values).filter(([id]) => ids.has(id)));
  const privateFilter = filterConditions(savedView.filters).some(({ propertyId }) => privateIds.has(propertyId));
  const frozenDateFilter = options.frozen && viewHasDatabaseDateFilters(savedView, scoped.schema.properties);
  const projected = projectDatabaseGroupSettings({
    ...scoped,
    schema: {
      properties: scoped.schema.properties.map((property) => {
        if (property.type === 'button' && property.button)
          return { ...property, button: { label: property.button.label } };
        const privateTarget = property.relation && privateIds.has(property.id);
        const privateRollup = property.rollup && privateIds.has(property.rollup.relationPropertyId);
        if (!privateTarget && !privateRollup && !property.relation?.hiddenRowIds) return property;
        const safe = { ...property };
        if (privateTarget) delete safe.relation;
        else if (safe.relation?.hiddenRowIds) {
          const { hiddenRowIds: _hidden, ...relation } = safe.relation;
          safe.relation = relation;
        }
        if (privateRollup) delete safe.rollup;
        return safe;
      }),
    },
    views: [{
      ...savedView,
      ...((privateFilter || frozenDateFilter) && { filters: [] }),
      ...(hierarchyFilter && { filters: [], chartSlices: undefined, subItemsFilter: undefined }),
      rowOrder: savedView.rowOrder?.filter((id) => ids.has(id)),
    }],
    rows: rows.map((row) => {
      const safe = pruneDependencyLinks(row, ids);
      if (!safe.parentRowId || ids.has(safe.parentRowId)) return safe;
      const copy = { ...safe };
      delete copy.parentRowId;
      return copy;
    }),
    computed: match(scoped.computed),
    errors: match(scoped.errors),
    permission: 'view',
  }, { includedRowsOnly: true });
  delete projected.relationCreatePermissions;
  delete projected.rowLayoutTabs;
  delete projected.publishedRowLayout;
  delete projected.feedAuthors;
  delete projected.structureLock;
  delete projected.uniqueIdCounter;
  for (const [id, options] of Object.entries(relationOptions)) {
    const referenced = new Set(rows.flatMap((row) => (row.cells[id] as string[] | undefined) ?? []));
    relationOptions[id] = options.filter((option) => referenced.has(option.id));
  }
  const safe = projectDatabaseRelationDisplay(
    localDashboardWidgets(projectDatabaseConditionalColors(projected, { relatedRows: relationOptions }), sourceId),
    related, { isPublic: true, now: dateContext.now },
  );
  const dateFilterSnapshot = options.frozen && snapshotDatabaseDateFilterContext(safe, dateContext);
  return { data: dateFilterSnapshot ? { ...safe, dateFilterSnapshot } : safe, rowScopes };
}
