import { structureLockedFor } from '../lib/database';
import { databaseRowValue } from '../lib/database-chart';
import { databaseGroupMode } from '../lib/database-group-buckets';
import { databaseFixedGroupMembers, databaseGroupMembers } from '../lib/database-grouping';
import { linkedViewForCurrentSchema } from '../lib/database-linked';
import type { DatabaseRowViewPlacement } from '../lib/database-row-move-types';
import { databaseRowTransferGroup } from '../lib/database-row-transfer-group';
import { databaseRowTransferStatusFilter } from '../lib/database-row-transfer-status';
import { databaseRowTransferTitleFilter, databaseRowTransferTitleMatches } from '../lib/database-row-transfer-title';
import { statusCategoryForOption } from '../lib/database-status';
import type { DbData, DbRow, DbValue, DbView } from '../lib/database-types';
import type { DatabaseSnapshot } from './database-row-move';
import { rowMoveRawFingerprint } from './database-row-move-undo-receipt';
import {
  libraryDatabaseLinkedPlacementGuard,
  planLibraryDatabasePlacement,
  readLibraryDatabaseLinkedPlacement,
} from './library-database-placement';
import { databaseArchivedRowQuery, pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

interface AnchorIdentity {
  createdAt: string;
  page?: { id: string; createdAt: number };
}

export interface StoredDatabaseRowViewPlacement {
  request: DatabaseRowViewPlacement;
  anchor?: AnchorIdentity;
  linkedHost?: { id: string; createdAt: number };
  previousOrder?: string[];
  appliedOrderFingerprint: string;
}

interface PlacementContext {
  actorId: string;
  workspaceId: string;
  target: DatabaseSnapshot;
  data: DbData;
}

const visibleAnchorPage = `FROM pages_meta page
  WHERE page.id=? AND page.workspace_id=? AND page.parent_id=? AND page.type='doc'
    AND NULLIF(page.wrapped_key,'') IS NULL AND NOT ${pageArchiveExistsSql('page.id')}
    AND COALESCE((${pagePermissionRankQuery(false, 'page.id')}),0)>=1`;

async function readPlacement(
  db: D1Database, { actorId, workspaceId, target }: PlacementContext,
  request: DatabaseRowViewPlacement, expected?: StoredDatabaseRowViewPlacement,
) {
  const row = 'rowId' in request ? target.data.rows.find(({ id }) => id === request.rowId) : undefined;
  if ('rowId' in request && (!row || row.parentRowId || (expected && row.createdAt !== expected.anchor?.createdAt)))
    return;

  const anchorValues = row?.pageId ? [row.pageId, workspaceId, target.page.id, actorId, actorId, actorId, actorId] : undefined;
  const page = anchorValues && await db.prepare(`SELECT page.id,page.created_at AS createdAt,page.title ${visibleAnchorPage}`)
    .bind(...anchorValues).first<NonNullable<AnchorIdentity['page']> & { title: string }>();
  const expectedPage = expected?.anchor?.page;
  if ((row?.pageId && !page) || (expectedPage &&
      (page?.id !== expectedPage.id || page.createdAt !== expectedPage.createdAt))) return;
  const anchor: AnchorIdentity | undefined = row && {
    createdAt: row.createdAt, ...(page && { page: { id: page.id, createdAt: page.createdAt } }),
  };

  const linked = request.linked
    ? await readLibraryDatabaseLinkedPlacement(db, actorId, workspaceId, target.page.id, request.viewId) : undefined;
  if (request.linked ? !linked : structureLockedFor(target.data, actorId)) return;
  const linkedHost = linked && { id: linked.pageId, createdAt: linked.createdAt };
  if (expected && (linkedHost?.id !== expected.linkedHost?.id || linkedHost?.createdAt !== expected.linkedHost?.createdAt)) return;

  const saved = linked ? JSON.parse(linked.viewJson) as DbView : target.data.views.find(({ id }) => id === request.viewId);
  if (!saved || saved.id !== request.viewId || saved.type !== 'table') return;
  const view = linked ? linkedViewForCurrentSchema(saved, target.data) : saved;
  const requestedGroup = request.group;
  let reassignedProperty: { propertyId: string; value: DbValue; matchingOptions?: ReadonlySet<string> } | undefined;
  let boundaryRowId: string | undefined;
  if (view.groupBy || requestedGroup) {
    const property = databaseRowTransferGroup(target.data, view);
    if (!requestedGroup || property?.id !== requestedGroup.propertyId ||
      (view.sorts.length && request.position !== 'last') ||
      view.groupSettings?.hidden?.includes(requestedGroup.key)) return;
    const settings = view.groupSettings;
    const members = (candidate: DbRow) =>
      databaseGroupMembers(property, databaseRowValue(target.data, candidate, property), undefined, undefined, settings);
    const member = (row ? members(row) : databaseFixedGroupMembers(property, undefined, settings))
      .find(({ key }) => key === requestedGroup.key);
    if (!member) return;
    const category = member.bucket?.kind === 'statusCategory' ? member.bucket.category : undefined;
    if (databaseGroupMode(property, settings) === 'statusCategory' && (!category || typeof member.value !== 'string')) return;
    if (!row) {
      const rows = new Map(target.data.rows.map((candidate) => [candidate.id, candidate]));
      const order = [...new Set([...(view.rowOrder ?? []), ...rows.keys()])];
      if (request.position === 'last') order.reverse();
      boundaryRowId = order.find((id) => {
        const candidate = rows.get(id);
        return candidate && (!candidate.parentRowId || view.subItemsDisplay === 'flat') &&
          members(candidate).some(({ key }) => key === requestedGroup.key);
      });
      if (!boundaryRowId && view.groupSettings?.hideEmpty !== false) return;
      if (property.type === 'status' && member.value === null) return;
    }
    if (!row || property.type === 'select' || category) {
      const matchingOptions = category && new Set(property.options?.flatMap((option) =>
        statusCategoryForOption(option) === category ? [option.id] : []));
      reassignedProperty = { propertyId: property.id, value: member.value, ...(matchingOptions && { matchingOptions }) };
    }
  }
  const titleContains = databaseRowTransferTitleFilter(target.data, view);
  const requestedTitleContains = 'titleContains' in request ? request.titleContains : undefined;
  const statusFilter = databaseRowTransferStatusFilter(target.data, view);
  const requestedStatusFilter = 'statusFilter' in request ? request.statusFilter : undefined;
  const titlePropertyId = titleContains ? target.data.schema.properties.find(({ type }) => type === 'title')?.id : undefined;
  if ((view.filters.length && !titleContains && !statusFilter) ||
    requestedTitleContains !== titleContains || view.chartSlices?.length ||
    view.subGroupBy || view.subItemsFilter === 'children') return;
  if (titleContains && (!titlePropertyId || (row
    ? !databaseRowTransferTitleMatches(page?.title ?? String(row.cells[titlePropertyId] ?? ''), titleContains)
    : request.position !== 'last'))) return;
  if (requestedStatusFilter?.propertyId !== statusFilter?.propertyId ||
    requestedStatusFilter?.targets.length !== statusFilter?.targets.length ||
    statusFilter?.targets.some(({ type, value }, index) => {
      const requested = requestedStatusFilter?.targets[index];
      return requested?.type !== type || requested.value !== value;
    })) return;
  if (statusFilter) {
    const { propertyId, targets } = statusFilter;
    const property = target.data.schema.properties.find(({ id }) => id === propertyId);
    if (!property || (!row && request.position !== 'last')) return;
    const options = targets.flatMap((target) => (property.options ?? []).filter((option) => target.type === 'option'
      ? option.id === target.value : statusCategoryForOption(option) === target.value));
    const value = options[0]?.id;
    const matchingOptions = new Set(options.map(({ id }) => id));
    if (!value || (row && !matchingOptions.has(String(databaseRowValue(target.data, row, property) ?? '')))) return;
    reassignedProperty = { propertyId, value, matchingOptions };
  }

  const linkedGuard = linked && libraryDatabaseLinkedPlacementGuard(actorId, workspaceId, target.page.id, view.id, linked);
  const anchorGuard = page && `AND EXISTS(SELECT 1 ${visibleAnchorPage} AND page.created_at=?${titleContains ? ' AND page.title=?' : ''})`;
  const preconditions = anchorGuard || linkedGuard ? [db.prepare(`SELECT CASE WHEN EXISTS(
      SELECT 1 WHERE 1=1 ${anchorGuard ?? ''} ${linkedGuard?.sql ?? ''}
    ) THEN 1 ELSE json('row_view_placement_changed') END`)
    .bind(...(anchorValues && page ? [...anchorValues, page.createdAt, ...(titleContains ? [page.title] : [])] : []),
      ...(linkedGuard?.values ?? []))] : [];

  return {
    anchor, linked, linkedHost, preconditions, saved, view, titleContains, titlePropertyId,
    statusFilter, requestedGroup, reassignedProperty, boundaryRowId,
  };
}

async function readFilteredTitleSnapshot(db: D1Database, target: DatabaseSnapshot, rows: DbRow[]) {
  const pageIds = [...new Set(rows.flatMap(({ pageId }) => pageId ? [pageId] : []))];
  const titles = new Map<string, string>();
  const preconditions: D1PreparedStatement[] = [];
  if (!pageIds.length) return { titles, preconditions };

  const sql = `SELECT json_group_array(json_array(id,created_at,title)) AS snapshot FROM (
    SELECT id,created_at,title FROM pages_meta
    WHERE parent_id=? AND workspace_id IS ? AND type='doc' AND wrapped_key IS NULL
      AND id IN(SELECT value FROM json_each(?))
    ORDER BY id
  )`;
  const parts: Array<[string, string | null, string]> = [];
  for (let index = 0; index < pageIds.length; index += 200) {
    parts.push([target.page.id, target.page.workspaceId ?? null, JSON.stringify(pageIds.slice(index, index + 200))]);
  }
  const results = await db.batch<{ snapshot: string }>(parts.map((values) => db.prepare(sql).bind(...values)));
  for (const [index, values] of parts.entries()) {
    const snapshot = results[index]?.results[0]?.snapshot;
    if (snapshot === undefined) return;
    for (const [id, , title] of JSON.parse(snapshot) as Array<[string, number, string]>) titles.set(id, title);
    preconditions.push(db.prepare(`SELECT CASE WHEN (${sql})=? THEN 1
      ELSE json('row_view_placement_changed') END`).bind(...values, snapshot));
  }
  return { titles, preconditions };
}

function placementWrite(
  db: D1Database, target: DatabaseSnapshot, data: DbData, current: NonNullable<Awaited<ReturnType<typeof readPlacement>>>,
  rowOrder: string[] | undefined,
) {
  const { linked, saved, preconditions } = current;
  const view = { ...saved, rowOrder };
  return {
    data: linked ? data : { ...data, views: data.views.map((candidate) => candidate.id === view.id ? view : candidate) },
    preconditions,
    statements(sourceCommit: [string, string], targetCommit: [string, string]): D1PreparedStatement[] {
      if (!linked) return [];
      const committed = `EXISTS(SELECT 1 FROM page_content committed_source WHERE committed_source.page_id=?
          AND committed_source.content ->> '_commit'=?)
        AND EXISTS(SELECT 1 FROM page_content committed_target WHERE committed_target.page_id=?
          AND committed_target.content ->> '_commit'=?)`;
      return [
        db.prepare(`UPDATE linked_database_views SET view_json=?
          WHERE id=? AND source_id=? AND page_id=? AND view_json=? AND (${committed})`)
          .bind(JSON.stringify(view), view.id, target.page.id, linked.pageId, linked.viewJson, ...sourceCommit, ...targetCommit),
        db.prepare(`SELECT CASE WHEN changes()=1 OR NOT (${committed})
          THEN 1 ELSE json('row_view_placement_changed') END`).bind(...sourceCommit, ...targetCommit),
      ];
    },
  };
}

export async function planDatabaseRowViewPlacement(
  db: D1Database, context: PlacementContext & {
    added: DbRow[]; placement: DatabaseRowViewPlacement; stamp: number; expected?: StoredDatabaseRowViewPlacement;
    unmappedStatusRowIds?: ReadonlySet<string>;
  },
) {
  const { target, data, added, placement, stamp, expected } = context;
  // A plain empty-table drop has no neighbor if unrelated rows arrive before Redo.
  if (placement.position === 'last' && !placement.group && !placement.titleContains && !placement.statusFilter &&
    target.data.rows.length) return;
  const current = await readPlacement(db, context, placement, expected);
  if (!current) return;
  const {
    view, saved, linked, linkedHost, anchor, titleContains, titlePropertyId,
    statusFilter, requestedGroup, reassignedProperty, boundaryRowId,
  } = current;
  // Move and Redo require the sorted group to be empty. Undo reads it with the moved rows present.
  if (requestedGroup && view.sorts.length && boundaryRowId) return;
  if (placement.position === 'last' && (statusFilter || titleContains)) {
    const parentsOnly = target.data.subItemsEnabled && view.subItemsFilter === 'parents';
    const candidates = parentsOnly ? target.data.rows.filter(({ parentRowId }) => !parentRowId) : target.data.rows;
    let matches: DbRow[];
    if (titleContains && titlePropertyId) {
      const snapshot = await readFilteredTitleSnapshot(db, target, candidates);
      if (!snapshot) return;
      matches = candidates.filter(({ pageId, cells }) => databaseRowTransferTitleMatches(
        (pageId && snapshot.titles.get(pageId)) ?? String(cells[titlePropertyId] ?? ''), titleContains,
      ));
      current.preconditions.push(...snapshot.preconditions);
    } else {
      const matchingOptions = reassignedProperty?.matchingOptions;
      const property = target.data.schema.properties.find(({ id }) => id === statusFilter?.propertyId);
      if (!property || !matchingOptions) return;
      matches = candidates.filter((row) => matchingOptions.has(String(databaseRowValue(target.data, row, property) ?? '')));
    }
    if (matches.some(({ pageId }) => !pageId)) return;
    const archived = databaseArchivedRowQuery(target.page, matches);
    if (archived) {
      const countSql = `SELECT COUNT(*) AS count FROM (${archived.sql})`;
      const count = await db.prepare(countSql).bind(...archived.values).first<number>('count');
      if (count !== matches.length) return;
      // Archive changes do not update the database's row snapshot.
      current.preconditions.push(db.prepare(`SELECT CASE WHEN (${countSql})=? THEN 1
        ELSE json('row_view_placement_changed') END`).bind(...archived.values, matches.length));
    }
  }
  // Descendants that come along with a row have no independently targeted drop.
  if ((titleContains || statusFilter) && added.some(({ parentRowId }) => parentRowId)) return;
  let incoming = titleContains && titlePropertyId ? added.map((row) => {
    const title = String(row.cells[titlePropertyId] ?? '');
    if (databaseRowTransferTitleMatches(title, titleContains)) return row;
    return { ...row, cells: { ...row.cells, [titlePropertyId]: title + titleContains } };
  }) : added;
  if (titleContains && titlePropertyId && incoming.some((row) => {
    const title = String(row.cells[titlePropertyId] ?? '');
    return title.length > 1000 || !databaseRowTransferTitleMatches(title, titleContains);
  })) return;
  if (reassignedProperty) {
    const { propertyId, value, matchingOptions } = reassignedProperty;
    const assign = (row: DbRow) => !row.parentRowId && (!matchingOptions ||
      context.unmappedStatusRowIds?.has(row.id) || !matchingOptions.has(String(row.cells[propertyId] ?? '')));
    // Replay uses the concrete Status saved by the original move, even if the first option changes.
    if (expected && matchingOptions && incoming.some(assign)) return;
    incoming = incoming.map((row) => assign(row) ? { ...row, cells: { ...row.cells, [propertyId]: value } } : row);
  }
  const orderPlacement = boundaryRowId ? {
    viewId: placement.viewId, rowId: boundaryRowId, position: placement.position === 'first' ? 'before' as const : 'after' as const,
  } : { ...placement, group: undefined };
  // A grouped drop validates its destination separately from manual ordering.
  const orderView = requestedGroup ? { ...view, groupBy: undefined, groupSettings: undefined } : view;
  const result = planLibraryDatabasePlacement(data, incoming, orderPlacement, orderView, stamp, new Map());
  if (!result?.view.rowOrder) return;
  const rows = linked ? [...data.rows, ...incoming] : result.rows;
  const snapshot: StoredDatabaseRowViewPlacement = {
    request: placement, anchor, linkedHost, previousOrder: saved.rowOrder,
    appliedOrderFingerprint: await rowMoveRawFingerprint(JSON.stringify(result.view.rowOrder)),
  };
  const confirmationKey = [anchor, linkedHost, linked && await rowMoveRawFingerprint(linked.viewJson)];
  return {
    ...placementWrite(db, target, { ...data, rows }, current, result.view.rowOrder),
    added: incoming, snapshot, confirmationKey, titleContains, reassignedPropertyId: reassignedProperty?.propertyId,
  };
}

export async function undoDatabaseRowViewPlacement(
  db: D1Database, context: PlacementContext & { snapshot: StoredDatabaseRowViewPlacement; rowIds: string[] },
) {
  const { target, data, snapshot, rowIds } = context;
  const current = await readPlacement(db, context, snapshot.request, snapshot);
  if (!current) return;
  const { rowOrder } = current.saved;
  if ('rowId' in snapshot.request) {
    const order = [...new Set([...(rowOrder ?? []), ...target.data.rows.map(({ id }) => id)])];
    const anchorIndex = order.indexOf(snapshot.request.rowId);
    const before = snapshot.request.position === 'before';
    if (!rowIds.every((id) => {
      const index = order.indexOf(id);
      return index >= 0 && (before ? index < anchorIndex : index > anchorIndex);
    })) return;
  }
  const moved = new Set(rowIds);
  const previous = rowOrder && await rowMoveRawFingerprint(JSON.stringify(rowOrder)) === snapshot.appliedOrderFingerprint
    ? snapshot.previousOrder : rowOrder?.filter((id) => !moved.has(id));
  return placementWrite(db, target, data, current, previous);
}
