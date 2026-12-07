import { databaseRelationLimitsAllowChanges, databaseRowDescendantRows, normalizeDatabase, structureLockedFor } from '../lib/database';
import { rowTransferCells, rowTransferProperties, rowTransferTopology } from '../lib/database-row-transfer';
import type {
  DatabaseRowMoveRequest, DatabaseRowMoveResult, DatabaseRowMoveStructureLoss, DatabaseRowTransferStatusFilter,
} from '../lib/database-row-move-types';
import { isDatabaseStatusCategory, MAX_DATABASE_STATUS_FILTER_TARGETS } from '../lib/database-status';
import type { DbData, DbProperty, DbRow } from '../lib/database-types';
import type { Page, User } from '../types';
import { moveFormSubmissionScopes, planFormSubmissionMove } from './database-form-submissions';
import {
  moveStatements, parseLibraryMove, privatizeMovedPages, readLibraryDestination, rowPlacementGuard,
  type MoveParameters,
} from './library-move';
import { rowMoveRawFingerprint, storeRowMoveUndo, undoRowsFingerprint, type MoveUndoSnapshot } from './database-row-move-undo-receipt';
import { placeDatabaseRowsBesideSibling, readDatabaseRowMoveSibling } from './database-row-move-sibling';
import { guardRowMoveRedo, readRowMoveRedo, rowMoveSourceLinks, type MoveRedoSnapshot } from './database-row-move-redo-receipt';
import { planDatabaseRowViewPlacement } from './database-row-view-placement';
import { databaseRowMoveTitleStatements } from './database-row-move-title';
import {
  activeRowMovePairTo, guardRowMoveReciprocalMapping, guardRowMoveReciprocalPeer, mapRowMoveLocalSelfProperties,
  planRowMoveReciprocalPeers, rowMoveLocalSelfPropertyShapes, saveRowMoveReciprocalPeers,
} from './database-row-move-reciprocal';
import { pageArchiveExistsSql } from './page-archives';
import { recordPageEditor } from './page-editors';
import { getPage, getPageContent } from './pages';
import { pagePermission, pagePermissionRankQuery, permissionRank } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';

type MoveCode = 'notFound' | 'forbidden' | 'destinationUnavailable' | 'rowStructure' | 'propertyLoss' | 'moveChanged' | 'databaseCapacity' | 'reciprocalRelation';

export class DatabaseRowMoveError extends Error {
  constructor(
    readonly code: MoveCode, readonly properties?: string[], readonly confirmation?: string,
    readonly structure?: DatabaseRowMoveStructureLoss,
  ) { super(code); }
}

const isMoveId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const isStatusFilterId = (value: unknown): value is string =>
  isMoveId(value) && value.length <= 120 && value !== 'prototype' && !Object.hasOwn(Object.prototype, value);

function parseRowTransferStatusFilter(raw: unknown): DatabaseRowTransferStatusFilter | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { propertyId, targets } = raw as Record<string, unknown>;
  if (!isStatusFilterId(propertyId) || !Array.isArray(targets) || !targets.length ||
    targets.length > MAX_DATABASE_STATUS_FILTER_TARGETS) return;
  const result: DatabaseRowTransferStatusFilter = { propertyId, targets: [] };
  const seen = new Set<string>();
  for (const target of targets) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return;
    const { type, value } = target as Record<string, unknown>;
    if (type === 'option' && isStatusFilterId(value)) result.targets.push({ type, value });
    else if (type === 'category' && isDatabaseStatusCategory(value)) result.targets.push({ type, value });
    else return;
    const key = `${type}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
  }
  return result;
}

export function parseDatabaseRowMove(raw: unknown): DatabaseRowMoveRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { rowIds, destination, confirmation, insertAtStart, sibling, placement } = raw as Record<string, unknown>;
  const move = parseLibraryMove({ ids: rowIds, destination, placement });
  if (!move || (insertAtStart !== undefined && (insertAtStart !== true || move.destination.kind !== 'database')) ||
      (confirmation !== undefined && (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation))))
    return null;
  let viewPlacement: DatabaseRowMoveRequest['placement'];
  if (move.placement) {
    const view = move.placement;
    const { titleContains, statusFilter } = placement as Record<string, unknown>;
    if (view.subgroup || sibling !== undefined || insertAtStart !== undefined) return null;
    if (titleContains !== undefined &&
      (view.group || (!('rowId' in view) && view.position !== 'last') ||
        typeof titleContains !== 'string' || !titleContains.trim() || titleContains.length > 20000)) return null;
    const parsedStatusFilter = statusFilter === undefined ? undefined : parseRowTransferStatusFilter(statusFilter);
    if (statusFilter !== undefined && (!parsedStatusFilter || (!('rowId' in view) && view.position !== 'last') ||
      view.group || titleContains !== undefined)) return null;
    const filterPlacement = {
      ...(titleContains !== undefined && { titleContains }), ...(parsedStatusFilter && { statusFilter: parsedStatusFilter }),
    };
    if ('rowId' in view) viewPlacement = { ...view, ...filterPlacement };
    else if (view.position === 'first' && view.group) viewPlacement = { ...view, position: 'first', group: view.group };
    else if (view.position === 'last') viewPlacement = { ...view, position: 'last', ...filterPlacement };
    else return null;
  }
  let anchor: DatabaseRowMoveRequest['sibling'];
  if (sibling !== undefined) {
    if (!sibling || typeof sibling !== 'object' || Array.isArray(sibling) || move.destination.kind === 'database') return null;
    const { pageId, position } = sibling as Record<string, unknown>;
    if (!isMoveId(pageId) || (position !== 'before' && position !== 'after')) return null;
    anchor = { pageId, position };
  }
  return { rowIds: move.ids, destination: move.destination, ...(confirmation !== undefined && { confirmation }),
    ...(insertAtStart === true && { insertAtStart }), ...(anchor && { sibling: anchor }),
    ...(viewPlacement && { placement: viewPlacement }) };
}

async function fingerprint(input: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(input)));
  return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
}

export interface DatabaseSnapshot { page: Page; raw: string; data: DbData; rank: number }
interface RowPage { id: string; createdAt: number; title: string; sortOrder: number; ownsTree: 0 | 1 }
interface PlannedPage extends RowPage { source: DbRow; hydrate: boolean }

export async function snapshot(db: D1Database, id: string, workspaceId: string, actorId: string): Promise<DatabaseSnapshot> {
  const page = await getPage(db, id);
  if (!page || page.type !== 'database' || page.workspaceId !== workspaceId || page.wrappedKey)
    throw new DatabaseRowMoveError('notFound');
  const rank = permissionRank(await pagePermission(db, actorId, page, false));
  if (rank < permissionRank('edit')) throw new DatabaseRowMoveError('forbidden');
  const content = await getPageContent(db, id);
  if (content?.type !== 'database') throw new DatabaseRowMoveError('moveChanged');
  try {
    return { page, raw: content.content, data: { ...normalizeDatabase(JSON.parse(content.content)), title: page.title }, rank };
  } catch {
    throw new DatabaseRowMoveError('moveChanged');
  }
}

async function sourcePages(
  db: D1Database, actorId: string, source: DatabaseSnapshot, rows: DbRow[], checkPersonalOwnership: boolean,
) {
  const wanted = rows.flatMap((row) => row.pageId ? [row.pageId] : []);
  const ownsTree = checkPersonalOwnership ? `NOT EXISTS(
    WITH RECURSIVE subtree(id) AS (
      SELECT page.id
      UNION SELECT child.id FROM pages_meta child JOIN subtree parent ON child.parent_id=parent.id
    )
    SELECT 1 FROM subtree JOIN pages_meta descendant ON descendant.id=subtree.id
    WHERE descendant.owner_id IS NOT actor.id
  )` : '1';
  const { results } = await db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT page.id,page.created_at AS createdAt,page.title,page.sort_order AS sortOrder,${ownsTree} AS ownsTree FROM json_each(?) requested
    JOIN pages_meta page ON page.id=requested.value CROSS JOIN actor
    WHERE page.parent_id=? AND page.workspace_id=? AND page.type='doc' AND NULLIF(page.wrapped_key,'') IS NULL
      AND NOT ${pageArchiveExistsSql('page.id')}
      AND (${pagePermissionRankQuery(false, 'page.id', 'actor.id')})>=4`)
    .bind(actorId, JSON.stringify(wanted), source.page.id, source.page.workspaceId).all<RowPage>();
  const known = new Map(results.map((page) => [page.id, page]));
  const titleId = source.data.schema.properties.find((property) => property.type === 'title')!.id;
  return new Map(rows.flatMap<[string, PlannedPage]>((row) => {
    if (row.pageId) {
      const page = known.get(row.pageId);
      return page ? [[row.id, { ...page, source: row, hydrate: false }]] : [];
    }
    if (source.rank < permissionRank('full')) return [];
    return [[row.id, { id: crypto.randomUUID(), createdAt: Date.parse(row.createdAt) || 0,
      title: String(row.cells[titleId] ?? ''), sortOrder: 0, source: row, hydrate: true,
      ownsTree: !checkPersonalOwnership || source.page.ownerId === actorId ? 1 : 0 }]];
  }));
}

function collectReferences(rows: readonly DbRow[], mappings: ReadonlyMap<string, DbProperty>) {
  const relationValues = new Map<string, Set<string>>();
  const personIds = new Set<string>();
  const uploadIds = new Set<string>();
  for (const row of rows) for (const [propertyId, value] of Object.entries(row.cells)) {
    const property = mappings.get(propertyId);
    if (!property || !Array.isArray(value)) continue;
    if (property.relation) {
      const id = property.relation.databaseId;
      let refs = relationValues.get(id);
      if (!refs) relationValues.set(id, refs = new Set());
      for (const ref of value as string[]) refs.add(ref);
    } else if (property.type === 'person') {
      for (const person of value as string[]) personIds.add(person);
    } else if (property.type === 'file') {
      for (const file of value as string[]) if (file.startsWith('/uploads/')) uploadIds.add(file.slice(9));
    }
  }
  return { relationValues, personIds, uploadIds };
}

async function referenceValues(
  db: D1Database, actorId: string, workspaceId: string, sourceId: string, target: DatabaseSnapshot,
  rows: readonly DbRow[], mappings: ReadonlyMap<string, DbProperty>,
) {
  const { relationValues, personIds, uploadIds } = collectReferences(rows, mappings);
  const related = relationValues.size ? db.prepare(`WITH actor(id) AS (VALUES (?)), refs AS (
      SELECT key AS database_id,value AS row_ids FROM json_each(?)
    ) SELECT p.id, item.value ->> '$.id' AS rowId FROM refs
      JOIN pages_meta p ON p.id=refs.database_id JOIN page_content body ON body.page_id=p.id AND body.type='database'
      JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.rows') item
      CROSS JOIN actor WHERE p.workspace_id=? AND p.type='database' AND NULLIF(p.wrapped_key,'') IS NULL
        AND (${pagePermissionRankQuery(false, 'p.id', 'actor.id')})>=1
        AND item.value ->> '$.id' IN (SELECT value FROM json_each(refs.row_ids))`)
      .bind(actorId, JSON.stringify(Object.fromEntries([...relationValues].map(([id, ids]) => [id, [...ids]]))), workspaceId)
      .all<{ id: string; rowId: string }>() : null;
  const people = personIds.size ? db.prepare(`SELECT u.id FROM json_each(?) item JOIN users u ON u.id=item.value
      WHERE EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id=u.id AND m.workspace_id=?)
      OR EXISTS (SELECT 1 FROM page_permissions p WHERE p.user_id=u.id AND p.page_id=?) OR u.id=?`)
      .bind(JSON.stringify([...personIds]), workspaceId, target.page.id, target.page.ownerId).all<{ id: string }>() : null;
  const files = uploadIds.size ? db.prepare(`SELECT asset_key AS id FROM uploaded_assets
    WHERE asset_key IN (SELECT value FROM json_each(?)) AND workspace_id IS NOT NULL AND workspace_id IS NOT ?`)
      .bind(JSON.stringify([...uploadIds]), workspaceId).all<{ id: string }>() : null;
  const [existing, validPeople, invalidFiles] = await Promise.all([related, people, files]);
  const movingIds = new Set(rows.map(({ id }) => id));
  const relations = new Map<string, Set<string>>();
  for (const { id, rowId } of existing?.results ?? []) {
    if (id === sourceId && movingIds.has(rowId)) continue;
    let valid = relations.get(id);
    if (!valid) relations.set(id, valid = new Set());
    valid.add(rowId);
  }
  return { relations, people: new Set(validPeople?.results.map(({ id }) => id)),
    invalidFiles: new Set(invalidFiles?.results.map(({ id }) => `/uploads/${id}`)) };
}

export const wasSaved = "EXISTS(SELECT 1 FROM page_content write WHERE write.page_id=? AND write.content ->> '_commit'=?)";

export function verifyTransferReferences(
  db: D1Database, target: Page, rows: DbRow[], properties: DbProperty[], actorId: string, guard: [string, string],
) {
  const { relationValues, personIds, uploadIds } = collectReferences(rows,
    new Map(properties.map((property) => [property.id, property])));
  if (!relationValues.size && !personIds.size && !uploadIds.size) return [];
  const related = JSON.stringify([...relationValues].flatMap(([id, ids]) => [...ids].map((rowId) => [id, rowId])));
  return [db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT CASE WHEN NOT (${wasSaved}) OR NOT EXISTS (
      SELECT 1 FROM json_each(?) wanted CROSS JOIN actor WHERE NOT EXISTS (
        SELECT 1 FROM pages_meta p JOIN page_content body ON body.page_id=p.id AND body.type='database'
        JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.rows') row
        WHERE p.id=wanted.value ->> '$[0]' AND p.workspace_id=? AND p.type='database'
          AND NULLIF(p.wrapped_key,'') IS NULL AND (${pagePermissionRankQuery(false, 'p.id', 'actor.id')})>=1
          AND row.value ->> '$.id'=wanted.value ->> '$[1]'
      )
      UNION ALL
      SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (
        SELECT 1 FROM users u WHERE u.id=wanted.value AND (
          EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id=u.id AND m.workspace_id=?)
          OR EXISTS (SELECT 1 FROM page_permissions p WHERE p.user_id=u.id AND p.page_id=?) OR u.id=?)
      )
      UNION ALL
      SELECT 1 FROM uploaded_assets asset WHERE asset.asset_key IN (SELECT value FROM json_each(?))
        AND asset.workspace_id IS NOT NULL AND asset.workspace_id IS NOT ?
    ) THEN 1 ELSE json('library_row_references_changed') END`)
    .bind(actorId, ...guard, related, target.workspaceId, JSON.stringify([...personIds]), target.workspaceId,
      target.id, target.ownerId, JSON.stringify([...uploadIds]), target.workspaceId)];
}

function encodeSnapshot(original: DatabaseSnapshot, data: DbData, token: string) {
  const { page } = original;
  let content: string;
  try {
    const next = normalizeDatabase({ ...data, title: page.title, revision: original.data.revision + 1 });
    content = JSON.stringify({ ...next, _commit: token });
  } catch {
    throw new DatabaseRowMoveError('databaseCapacity');
  }
  if (new TextEncoder().encode(content).byteLength > 4 * 1024 * 1024)
    throw new DatabaseRowMoveError('databaseCapacity');
  return content;
}

export function saveSnapshot(
  db: D1Database, original: DatabaseSnapshot, data: DbData, token: string, stamp: number, actorId: string,
  prior?: [string, string] | { sql: string; values: string[] },
) {
  const { page } = original;
  const content = encodeSnapshot(original, data, token);
  const guard = Array.isArray(prior) ? { sql: wasSaved, values: prior } : prior;
  return db.prepare(`WITH actor(id) AS (VALUES (?))
    UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)
    WHERE page_id=? AND type='database' AND content=?
      AND EXISTS(SELECT 1 FROM pages_meta live CROSS JOIN actor WHERE live.id=? AND live.type='database'
        AND live.created_at=? AND live.workspace_id IS ? AND live.parent_id IS ? AND live.scope IS ?
        AND live.team_id IS ? AND live.owner_id IS ? AND live.title=? AND NULLIF(live.wrapped_key,'') IS NULL
        AND NOT ${pageArchiveExistsSql('live.id')} AND (${pagePermissionRankQuery(false, 'live.id', 'actor.id')})>=3)
      ${guard ? `AND (${guard.sql})` : ''} RETURNING page_id`)
    .bind(actorId, content, stamp, page.id, original.raw, page.id, page.createdAt, page.workspaceId, page.parentId,
      page.scope, page.teamId, page.ownerId, page.title, ...(guard?.values ?? []));
}

export function snapshotSideEffects(db: D1Database, source: DatabaseSnapshot, token: string, stamp: number, actorId: string, authorName: string) {
  const id = source.page.id;
  return [
    db.prepare(`UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND ${wasSaved}`).bind(stamp, id, id, token),
    recordPageEditor(db, id, actorId, stamp, true),
    recordWorkspaceActivity(db, { pageId: id, kind: 'databaseEdited', actorId, authorName, createdAt: stamp, requireChange: true }),
    db.prepare(`INSERT INTO page_history(page_id,filename,content,created_at) SELECT ?,?,?,? WHERE ${wasSaved}`)
      .bind(id, `${stamp}-${token}.json`, source.raw, stamp, id, token),
    db.prepare(`DELETE FROM page_history WHERE page_id=? AND ${wasSaved} AND filename NOT IN(
      SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`)
      .bind(id, id, token, id),
  ];
}

function materializeForMove(db: D1Database, source: Page, token: string, pages: PlannedPage[], stamp: number) {
  const drafts = pages.filter((page) => page.hydrate);
  if (!drafts.length) return [];
  const input = JSON.stringify(drafts.map(({ id, title, createdAt, source }) => ({ id, title, createdAt, rowId: source.id })));
  const guard = [source.id, token];
  return [
    db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,workspace_id,sort_order,wrapped_key,created_at,updated_at)
      SELECT draft.value ->> '$.id',draft.value ->> '$.title',?,'doc','','',?,?,?,?,draft.key,NULL,draft.value ->> '$.createdAt',?
      FROM json_each(?) draft WHERE ${wasSaved}`)
      .bind(source.id, source.scope, source.ownerId, source.teamId, source.workspaceId, stamp, input, ...guard),
    db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at)
      SELECT draft.value ->> '$.id','doc','',? FROM json_each(?) draft WHERE ${wasSaved}`).bind(stamp, input, ...guard),
    db.prepare(`INSERT INTO page_creators(page_id,page_created_at,user_id)
      SELECT draft.value ->> '$.id',draft.value ->> '$.createdAt',creator.user_id FROM json_each(?) draft
      JOIN database_row_creators creator ON creator.database_id=? AND creator.database_created_at=?
        AND creator.row_id=draft.value ->> '$.rowId' WHERE ${wasSaved}`)
      .bind(input, source.id, source.createdAt, ...guard),
  ];
}

function layoutBeforeRowMove({ rows: _rows, revision: _revision, title: _title, ...layout }: DbData) {
  return layout;
}

interface RedoMove { id: string; databaseCreatedAt: number; snapshot: MoveRedoSnapshot }
const redoConflict = (): never => { throw new DatabaseRowMoveError('moveChanged'); };

export function preservesRowMoveProperties(properties: DbProperty[], expected: MoveRedoSnapshot['sourceProperties']) {
  const byId = new Map(properties.map((property) => [property.id, property]));
  return expected.every((required) => {
    const actual = byId.get(required.id);
    return actual?.type === required.type && actual.relation?.databaseId === required.relation?.databaseId &&
      actual.relation?.inversePropertyId === required.relation?.inversePropertyId &&
      actual.relation?.inverseArchiveId === required.relation?.inverseArchiveId;
  });
}

function replayDestination(
  target: DatabaseSnapshot | null, replay: MoveRedoSnapshot, pages: PlannedPage[], actorId: string, stamp: number,
) {
  if (!replay.target) {
    if (target) return redoConflict();
    return { properties: [] as DbProperty[], added: [] as DbRow[], subItemsEnabled: undefined };
  }
  if (!target || replay.target.rows.length !== pages.length) return redoConflict();
  const original = replay.target;
  const properties = [...target.data.schema.properties];
  const canConfigure = !structureLockedFor(target.data, actorId);
  if (properties.find(({ type }) => type === 'title')?.id !== original.titleId) return redoConflict();
  for (const property of original.addedProperties) {
    const existing = properties.find(({ id }) => id === property.id);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(property)) return redoConflict();
    } else {
      if (!canConfigure) return redoConflict();
      properties.push(property);
    }
  }
  if (!preservesRowMoveProperties(properties, original.properties)) return redoConflict();
  if (original.needsSubItems && !target.data.subItemsEnabled && !canConfigure) return redoConflict();
  const presentIds = new Set(target.data.rows.map(({ id }) => id));
  const presentPages = new Set(target.data.rows.map(({ pageId }) => pageId));
  const added = original.rows.map((row, index) => {
    const page = pages[index]!;
    if (row.pageId !== page.id || presentIds.has(row.id) || presentPages.has(page.id)) return redoConflict();
    return { ...row, cells: { ...row.cells, [original.titleId]: page.title }, updatedAt: new Date(stamp).toISOString(), updatedBy: actorId };
  });
  return { properties, added, subItemsEnabled: target.data.subItemsEnabled || (original.needsSubItems ? true as const : undefined) };
}

export async function moveDatabaseRows(
  db: D1Database, workspaceId: string, user: Pick<User, 'id' | 'name' | 'username'>,
  databaseId: string, request: DatabaseRowMoveRequest, replay?: RedoMove,
): Promise<DatabaseRowMoveResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const { rowIds, destination } = request;
  const targetId = destination.kind === 'page' ? destination.pageId : destination.kind === 'teamspace' ? destination.teamId
    : destination.kind === 'database' ? destination.databaseId : null;
  if (targetId === databaseId) throw new DatabaseRowMoveError('destinationUnavailable');
  const source = await snapshot(db, databaseId, workspaceId, actorId);
  if (replay && source.page.createdAt !== replay.databaseCreatedAt) return redoConflict();
  const stamp = Date.now();
  const rowViewPlacement = replay?.snapshot.rowViewPlacement?.request ?? request.placement;
  const placementKey = request.sibling ? [request.sibling] : request.insertAtStart ? [true] : rowViewPlacement ? [rowViewPlacement] : [];
  const requestHash = await fingerprint([rowIds, destination, ...placementKey]);
  const guard: MoveParameters = [actorId, workspaceId, destination.kind, targetId, '[]', stamp, authorName, databaseId];
  const destinationPlacement = await readLibraryDestination(db, guard);
  if (!destinationPlacement) throw new DatabaseRowMoveError('destinationUnavailable');
  if (replay && JSON.stringify(destinationPlacement) !== JSON.stringify(replay.snapshot.placement)) return redoConflict();
  const anchor = replay?.snapshot.sibling ?? request.sibling;
  const relativeTo = anchor && await readDatabaseRowMoveSibling(db, actorId, workspaceId, destinationPlacement, anchor.pageId);
  if (anchor && (!relativeTo || (replay?.snapshot.sibling && relativeTo.createdAt !== replay.snapshot.sibling.createdAt))) {
    if (replay) return redoConflict();
    throw new DatabaseRowMoveError('destinationUnavailable');
  }
  const sibling = anchor && relativeTo ? { ...anchor, createdAt: relativeTo.createdAt } : undefined;
  const target = destination.kind === 'database' ? await snapshot(db, destination.databaseId, workspaceId, actorId) : null;
  const byId = new Map(source.data.rows.map((row) => [row.id, row]));
  if (rowIds.some((id) => !byId.has(id))) {
    if (replay) return redoConflict();
    const prior = await db.prepare(`WITH actor(id) AS (VALUES (?))
      SELECT receipt.result_json AS result FROM database_row_move_receipts receipt CROSS JOIN actor
      WHERE receipt.database_id=? AND receipt.database_created_at=? AND receipt.actor_id=actor.id AND receipt.request_hash=?
        AND NOT EXISTS (SELECT 1 FROM json_each(receipt.result_json,'$.rows') item
          LEFT JOIN pages_meta p ON p.id=item.value ->> '$.pageId'
          WHERE p.id IS NULL OR p.created_at<>item.value ->> '$.pageCreatedAt'
            OR p.workspace_id IS NOT ? OR p.parent_id IS NOT ? OR p.scope IS NOT ?
            OR p.team_id IS NOT ? OR COALESCE((${pagePermissionRankQuery(false, 'p.id', 'actor.id')}),0)<1)`)
      .bind(actorId, databaseId, source.page.createdAt, requestHash, workspaceId, destinationPlacement.id,
        destinationPlacement.scope, destinationPlacement.teamId).first<{ result: string }>();
    if (prior && rowIds.every((id) => !byId.has(id))) {
      const recorded = JSON.parse(prior.result) as DatabaseRowMoveResult;
      const rows = recorded.rows.map(({ sourceRowId, pageId, rowId }) => ({
        sourceRowId, pageId, ...(rowId !== undefined && { rowId }),
      }));
      if (!target || rows.every(({ pageId, rowId }) => target.data.rows.some((row) => row.pageId === pageId && row.id === rowId)))
        return { movedIds: recorded.movedIds, rows, ...(recorded.undoId && { undoId: recorded.undoId }) };
    }
    throw new DatabaseRowMoveError('notFound');
  }
  const explicit = rowIds.map((id) => byId.get(id)!);
  const expand = !replay && !!target && !!source.data.subItemsEnabled;
  const candidates = expand ? [...explicit, ...databaseRowDescendantRows(source.data.rows, rowIds)] : explicit;
  const eligible = await sourcePages(db, actorId, source, candidates, expand && destinationPlacement.scope === 'personal');
  if (rowIds.some((id) => !eligible.has(id))) throw new DatabaseRowMoveError('forbidden');
  const selected = expand
    ? [...explicit, ...databaseRowDescendantRows(source.data.rows, rowIds, ({ id }) => eligible.get(id)?.ownsTree === 1)]
    : explicit;
  const pages = selected.map(({ id }) => eligible.get(id)!);
  if (new Set(pages.map(({ id }) => id)).size !== pages.length) throw new DatabaseRowMoveError('rowStructure');
  const movedRows = selected.map(({ id }) => id);
  const canConfigureTarget = !!target && !structureLockedFor(target.data, actorId);
  const topology = rowTransferTopology(source.data, target?.data ?? null, new Set(movedRows), canConfigureTarget);
  const sourceTitleId = source.data.schema.properties.find(({ type }) => type === 'title')!.id;
  if (replay && (
    (replay.snapshot.needsSourceSubItems && !source.data.subItemsEnabled) ||
    (replay.snapshot.needsSourceDependencies && !source.data.dependencies) ||
    !preservesRowMoveProperties(source.data.schema.properties, replay.snapshot.sourceProperties) ||
    await undoRowsFingerprint(selected, sourceTitleId) !== replay.snapshot.sourceFingerprint ||
    rowMoveSourceLinks(databaseId, source.data, new Set(movedRows)) !== replay.snapshot.sourceLinks ||
    pages.some((page, index) => {
      const former = replay.snapshot.moved[index];
      return !former || page.source.id !== former.sourceRowId || page.id !== former.pageId || page.createdAt !== former.pageCreatedAt;
    })
  )) return redoConflict();

  let transferredCells: ReturnType<typeof rowTransferCells> | undefined;
  let properties: DbProperty[];
  let added: DbRow[];
  let subItemsEnabled: true | undefined;
  let propertyMappings: ReadonlyMap<string, DbProperty> = new Map();
  let propertyChanges: Array<[string, string]> = [];
  if (replay) {
    ({ properties, added, subItemsEnabled } = replayDestination(target, replay.snapshot, pages, actorId, stamp));
  } else {
    const transfer = rowTransferProperties(source.data, target?.data ?? null, selected, canConfigureTarget);
    const sourceProperties = new Map(source.data.schema.properties.map((property) => [property.id, property]));
    const ordinaryMappings = target ? new Map([...transfer.mappings].filter(([id, to]) =>
      !activeRowMovePairTo(sourceProperties.get(id), target.page.id) && !activeRowMovePairTo(to, databaseId))) : transfer.mappings;
    const selfMappings = target ? mapRowMoveLocalSelfProperties({ id: databaseId, data: source.data, rows: selected },
      { id: target.page.id, data: target.data }, ordinaryMappings) : new Map<string, DbProperty>();
    properties = transfer.properties;
    propertyMappings = new Map([...ordinaryMappings, ...selfMappings]);
    subItemsEnabled = topology.subItemsEnabled;
    const references = target ? await referenceValues(db, actorId, workspaceId, databaseId, target, selected, ordinaryMappings)
      : { relations: new Map(), people: new Set<string>(), invalidFiles: new Set<string>() };
    const ordinarySource = selfMappings.size ? { ...source.data, schema: { ...source.data.schema,
      properties: source.data.schema.properties.filter(({ id }) => !selfMappings.has(id)),
    } } : source.data;
    transferredCells = rowTransferCells(ordinarySource, selected, ordinaryMappings, references);
    const { cellsByRow } = transferredCells;
    const placed = new Set(target?.data.rows.map(({ id }) => id));
    const targetRowIds = new Map<string, string>();
    if (target) for (const sourceId of movedRows) {
      let id = sourceId;
      while (placed.has(id)) id = crypto.randomUUID();
      placed.add(id);
      targetRowIds.set(sourceId, id);
    }
    const titleId = target?.data.schema.properties.find(({ type }) => type === 'title')?.id;
    added = target ? pages.map<DbRow>((page) => {
      const parent = topology.parents.get(page.source.id);
      const cells = { ...cellsByRow.get(page.source.id), [titleId!]: page.title };
      for (const [propertyId, mapped] of selfMappings) {
        const related = page.source.cells[propertyId];
        if (Array.isArray(related) && related.length) cells[mapped.id] = (related as string[]).map((id) => targetRowIds.get(id)!);
      }
      return {
        id: targetRowIds.get(page.source.id)!, pageId: page.id, cells,
        ...(parent !== undefined && { parentRowId: targetRowIds.get(parent)! }),
        createdAt: page.source.createdAt, updatedAt: new Date(stamp).toISOString(), updatedBy: actorId,
        ...(page.source.createdBy !== undefined && { createdBy: page.source.createdBy }),
        ...(page.source.pageFullWidth !== undefined && { pageFullWidth: page.source.pageFullWidth }),
      };
    }) : [];
    if (target) propertyChanges = [...propertyMappings].flatMap(([from, to]) => from === to.id ? [] : [[from, to.id]]);
  }
  const targetBase = target ? { ...target.data, schema: { ...target.data.schema, properties }, subItemsEnabled } : null;
  const requestedStatusId = rowViewPlacement?.group?.key.startsWith('statusCategory:')
    ? rowViewPlacement.group.propertyId
    : rowViewPlacement && 'statusFilter' in rowViewPlacement ? rowViewPlacement.statusFilter?.propertyId : undefined;
  const unmappedStatusSources = requestedStatusId && transferredCells ? new Set(transferredCells.losses.flatMap(
    ({ sourceRowId, sourcePropertyId }) => propertyMappings.get(sourcePropertyId)?.id === requestedStatusId ? [sourceRowId] : [],
  )) : undefined;
  const unmappedStatusRowIds = unmappedStatusSources?.size
    ? new Set(added.flatMap((row, index) => unmappedStatusSources.has(pages[index]!.source.id) ? [row.id] : []))
    : undefined;
  const positioned = rowViewPlacement && target && targetBase ? await planDatabaseRowViewPlacement(db, {
    actorId, workspaceId, target, data: targetBase, added, placement: rowViewPlacement, stamp, expected: replay?.snapshot.rowViewPlacement,
    unmappedStatusRowIds,
  }) : undefined;
  if (rowViewPlacement && !positioned) {
    if (replay) return redoConflict();
    throw new DatabaseRowMoveError('destinationUnavailable');
  }
  if (positioned) added = positioned.added;
  const targetTitleId = targetBase?.schema.properties.find(({ type }) => type === 'title')?.id;
  const filteredTitles = positioned?.titleContains !== undefined && targetTitleId
    ? pages.map(({ id, createdAt, title }, index) => ({
      id, createdAt, before: title, after: String(added[index]!.cells[targetTitleId] ?? ''),
    }))
    : [];
  const titleChanges = filteredTitles.map(({ before, after }) => before !== after ? { before, after } : undefined);
  if (replay && pages.some((_page, index) => {
    const recorded = replay.snapshot.moved[index]?.titleChange;
    const computed = titleChanges[index];
    return recorded?.before !== computed?.before || recorded?.after !== computed?.after;
  })) return redoConflict();
  if (transferredCells) {
    const reassignedProperty = positioned?.reassignedPropertyId;
    const reassignedRows = reassignedProperty
      ? new Set(added.flatMap((row, index) => row.parentRowId ? [] : [pages[index]!.source.id]))
      : undefined;
    const losses = [...new Set(transferredCells.losses
      .filter(({ sourceRowId, sourcePropertyId }) =>
        !reassignedRows?.has(sourceRowId) || propertyMappings.get(sourcePropertyId)?.id !== reassignedProperty)
      .map(({ propertyName }) => propertyName))].sort();
    const structure = topology.losses.hierarchy || topology.losses.dependencies ? topology.losses : undefined;
    if (losses.length || structure) {
      const confirmation = await fingerprint([
        actorId, workspaceId, databaseId, source.page.createdAt, source.raw,
        destination, destinationPlacement, target?.raw, rowIds, movedRows, losses, structure,
        topology.subItemsEnabled, [...topology.parents], [...transferredCells.cellsByRow], ...(sibling ? [sibling] : placementKey),
        ...(positioned ? [positioned.confirmationKey] : []),
        ...filteredTitles.map(({ before, after }, index) => [pages[index]!.source.id, before, after]),
      ]);
      if (confirmation !== request.confirmation)
        throw new DatabaseRowMoveError('propertyLoss', losses, confirmation, structure);
    }
  }
  const result: DatabaseRowMoveResult = { movedIds: pages.map(({ id }) => id), rows: pages.map((page, index) => ({
    sourceRowId: page.source.id, pageId: page.id, ...(added[index] && { rowId: added[index].id }),
  })) };
  if (sibling && result.movedIds.includes(sibling.pageId)) throw new DatabaseRowMoveError('destinationUnavailable');
  let formSubmissions = replay?.snapshot.formSubmissions ?? [];
  if (target && !replay)
    formSubmissions = await planFormSubmissionMove(db, source.page, result.rows, propertyMappings);
  const sourceToken = crypto.randomUUID();
  const guardKey: [string, string] = [databaseId, sourceToken];
  const commit = { databaseId, token: sourceToken };
  const selectedPages = pages.map(({ id, createdAt }) => ({ id, createdAt }));
  const items = JSON.stringify(selectedPages.map(({ id }) => ({ id, activityId: crypto.randomUUID().replaceAll('-', '') })));
  guard[4] = items;
  // Unopened rows become provisional source children only inside this batch,
  // so any failed database or placement guard rolls back their creation.
  const preconditions = positioned?.preconditions ?? [];
  const sourceWriteIndex = preconditions.length;
  const statements = [
    ...preconditions,
    saveSnapshot(db, source, { ...source.data, rows: topology.rows }, sourceToken, stamp, actorId),
    ...(replay ? [guardRowMoveRedo(db, source.page, actorId, replay.id, sourceToken, replay.snapshot,
      pages.map(({ id, title }) => ({ id, title })))] : []),
    ...materializeForMove(db, source.page, sourceToken, pages, stamp),
    rowPlacementGuard(db, guard, commit, destinationPlacement, selectedPages),
  ];
  const targetToken = target ? crypto.randomUUID() : undefined;
  const targetStartCount = replay?.snapshot.targetStartCount ?? (request.insertAtStart ? rowIds.length : 0);
  // Sidebar drops insert each selected page at the start. Its implicit descendants retain their own order.
  const incoming = targetStartCount ? [...added.slice(0, targetStartCount).reverse(), ...added.slice(targetStartCount)] : added;
  const incomingIds = incoming.map(({ id }) => id);
  const nextTarget: DbData | null = positioned?.data ?? (target && targetBase ? { ...targetBase,
    rows: targetStartCount ? [...incoming, ...target.data.rows] : [...target.data.rows, ...incoming],
    views: targetStartCount ? target.data.views.map((view) => view.rowOrder
      ? { ...view, rowOrder: [...incomingIds, ...view.rowOrder] } : view) : target.data.views,
  } : null);
  const departed = { id: source.page.id, data: source.data, rows: selected };
  const arriving = target && nextTarget ? { id: target.page.id, data: nextTarget, rows: added } : null;
  if (arriving && !replay) guardRowMoveReciprocalMapping(departed, arriving, propertyMappings);
  const reciprocal = await planRowMoveReciprocalPeers(db, workspaceId, actorId, departed, arriving, stamp, {
    expected: replay ? replay.snapshot.reciprocal ?? [] : undefined,
    destination: target && nextTarget ? { previous: target, data: nextTarget } : undefined,
  });
  const finalTarget = reciprocal.destination?.data ?? nextTarget;
  const selfRelations = arriving ? rowMoveLocalSelfPropertyShapes(arriving) : [];
  if (target && targetToken && finalTarget) {
    if (!databaseRelationLimitsAllowChanges(target.data, finalTarget)) return redoConflict();
    if (replay) {
      let normalized: DbData;
      try { normalized = normalizeDatabase(finalTarget); } catch { return redoConflict(); }
      const normalizedRows = new Map(normalized.rows.map((row) => [row.id, row]));
      const titleId = replay.snapshot.target!.titleId;
      if (await undoRowsFingerprint(added.map((row) => normalizedRows.get(row.id)!), titleId) !==
          await undoRowsFingerprint(added, titleId)) return redoConflict();
    }
    statements.push(
      saveSnapshot(db, target, finalTarget, targetToken, stamp, actorId, guardKey),
      db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR (${wasSaved}) THEN 1 ELSE json('library_row_target_changed') END`)
        .bind(...guardKey, target.page.id, targetToken),
      ...(reciprocal.destination ? [guardRowMoveReciprocalPeer(db, reciprocal.destination, guardKey, targetToken, actorId)] : []),
      ...verifyTransferReferences(db, target.page, added, properties, actorId, guardKey),
      ...snapshotSideEffects(db, target, targetToken, stamp, actorId, authorName),
      ...(positioned?.statements(guardKey, [target.page.id, targetToken]) ?? []),
    );
  }
  statements.push(...saveRowMoveReciprocalPeers(db, reciprocal.peers, guardKey, actorId, authorName, stamp));
  statements.push(...moveStatements(db, guard, commit));
  if (target && filteredTitles.length) statements.push(...databaseRowMoveTitleStatements(db, {
    workspaceId, parentId: target.page.id, actorId, commit: guardKey, stamp, edits: filteredTitles,
  }));
  if (sibling) statements.push(...placeDatabaseRowsBesideSibling(db, actorId, workspaceId, destinationPlacement, sibling, result.movedIds, commit));
  statements.push(db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR NOT EXISTS(
    SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta active ON active.id=expected.value ->> '$.id'
    WHERE active.id IS NULL OR active.created_at<>expected.value ->> '$.createdAt' OR active.parent_id IS NOT ?
      OR active.workspace_id IS NOT ? OR active.scope IS NOT ? OR active.team_id IS NOT ?
  ) THEN 1 ELSE json('library_row_move_incomplete') END`).bind(...guardKey, JSON.stringify(selectedPages),
    destinationPlacement.id, workspaceId, destinationPlacement.scope, destinationPlacement.teamId));
  if (target && formSubmissions.length)
    statements.push(moveFormSubmissionScopes(db, source.page, target.page, formSubmissions, guardKey));
  if (destination.kind === 'private' && !sibling) statements.push(...privatizeMovedPages(db, actorId, workspaceId, items));
  statements.push(...snapshotSideEffects(db, source, sourceToken, stamp, actorId, authorName));
  statements.push(db.prepare(`INSERT INTO page_last_editors(page_id,user_id,edited_at)
    SELECT p.id,u.id,? FROM json_each(?) item JOIN pages_meta p ON p.id=item.value JOIN users u ON u.id=?
    WHERE ${wasSaved} ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,
      edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)`)
    .bind(stamp, JSON.stringify(result.movedIds), actorId, ...guardKey));
  const undoId = destination.kind === 'private' && !sibling ? undefined : crypto.randomUUID();
  let undoStatement = -1;
  if (undoId) {
    const moved = new Set(movedRows);
    const usedProperties = new Set(selected.flatMap(({ cells }) => Object.keys(cells)));
    const priorTargetLayout = target && (properties.length > target.data.schema.properties.length ||
      (!target.data.subItemsEnabled && subItemsEnabled)) ? layoutBeforeRowMove(target.data) : undefined;
    const reciprocalDeltas = reciprocal.peers.map(({ delta }) => delta);
    if (reciprocal.destination) reciprocalDeltas.push(reciprocal.destination.delta);
    const undo: MoveUndoSnapshot = {
      destination, placement: destinationPlacement,
      ...(targetStartCount && { targetStartCount }),
      ...(sibling && { sibling }),
      ...(positioned && { rowViewPlacement: positioned.snapshot }),
      ...(formSubmissions.length && { formSubmissions }),
      ...(reciprocalDeltas.length && { reciprocal: reciprocalDeltas }),
      moved: pages.map(({ source, id, createdAt, sortOrder, hydrate }, index) => ({
        source, pageId: id, pageCreatedAt: createdAt,
        sortOrder: hydrate ? index : sortOrder,
        ...(added[index] && { targetRowId: added[index]!.id }),
        ...(titleChanges[index] && { titleChange: titleChanges[index] }),
      })),
      sourceOrder: source.data.rows.map(({ id }) => id),
      sourceViews: source.data.views.flatMap(({ id, rowOrder }) =>
        rowOrder?.some((rowId) => moved.has(rowId)) ? [{ id, order: rowOrder }] : []),
      sourceProperties: source.data.schema.properties.filter(({ id }) => usedProperties.has(id))
        .map(({ id, type, relation }) => ({ id, type, relation })),
      sourceLinks: topology.rows.flatMap((row) => {
        const original = byId.get(row.id)!;
        const parentRowId = original.parentRowId && moved.has(original.parentRowId) ? original.parentRowId : undefined;
        const dependsOn = original.dependsOn?.filter((id) => moved.has(id)) ?? [];
        return parentRowId || dependsOn.length ? [{ id: row.id, createdAt: row.createdAt, parentRowId, dependsOn }] : [];
      }),
      ...(target && targetToken && finalTarget && { target: {
        afterFingerprint: await rowMoveRawFingerprint(encodeSnapshot(target, finalTarget, targetToken)),
        rowFingerprint: await undoRowsFingerprint(added, target.data.schema.properties.find(({ type }) => type === 'title')!.id),
        ...(selfRelations.length && { selfRelations }),
        ...(priorTargetLayout && { previousLayout: priorTargetLayout }),
      } }),
    };
    // A large transfer can still succeed without retaining its full Undo delta.
    if (new TextEncoder().encode(JSON.stringify(undo)).byteLength <= 512 * 1024) {
      undoStatement = statements.length;
      statements.push(storeRowMoveUndo(db, source.page, actorId, undoId, sourceToken, undo, propertyChanges, replay?.snapshot.comments));
    }
  }
  if (replay?.snapshot.comments.length) statements.push(db.prepare(`UPDATE comments SET property_id=change.value ->> '$[4]'
    FROM json_each(?) change WHERE comments.page_id=change.value ->> '$[0]' AND comments.comment_id=change.value ->> '$[1]'
      AND comments.created_at=change.value ->> '$[2]' AND comments.property_id=change.value ->> '$[3]' AND ${wasSaved}`)
    .bind(JSON.stringify(replay.snapshot.comments), ...guardKey));
  if (propertyChanges.length) statements.push(db.prepare(`UPDATE comments SET property_id=changes.value ->> '$[1]'
    FROM json_each(?) changes WHERE comments.property_id=changes.value ->> '$[0]'
      AND comments.page_id IN (SELECT value FROM json_each(?)) AND ${wasSaved}`)
    .bind(JSON.stringify(propertyChanges), JSON.stringify(result.movedIds), ...guardKey));
  for (const table of ['database_row_creators', 'database_row_last_editors'] as const)
    statements.push(db.prepare(`DELETE FROM ${table} WHERE database_id=?
      AND row_id IN (SELECT value FROM json_each(?)) AND ${wasSaved}`).bind(databaseId, JSON.stringify(movedRows), ...guardKey));
  if (replay) {
    const serialized = JSON.stringify(result);
    statements.push(db.prepare(`UPDATE database_row_move_redo SET
      result_json=CASE WHEN EXISTS(SELECT 1 FROM database_row_move_undo WHERE id=?)
        THEN json_set(?, '$.undoId', ?) ELSE ? END,snapshot_json='{}'
      WHERE id=? AND result_json IS NULL AND ${wasSaved} RETURNING result_json AS result`)
      .bind(undoId ?? null, serialized, undoId ?? null, serialized, replay.id, ...guardKey));
  } else {
    const receipt = { ...result, rows: result.rows.map((row, index) => ({ ...row, pageCreatedAt: pages[index]!.createdAt })) };
    statements.push(db.prepare(`INSERT INTO database_row_move_receipts(database_id,database_created_at,actor_id,request_hash,result_json)
      SELECT ?,?,?,?,? WHERE ${wasSaved}
      ON CONFLICT(database_id,database_created_at,actor_id,request_hash) DO UPDATE SET result_json=excluded.result_json`)
      .bind(databaseId, source.page.createdAt, actorId, requestHash, JSON.stringify(receipt), ...guardKey));
    if (undoId && undoStatement >= 0) statements.push(db.prepare(`UPDATE database_row_move_receipts
      SET result_json=json_set(result_json,'$.undoId',?)
      WHERE database_id=? AND database_created_at=? AND actor_id=? AND request_hash=?
        AND EXISTS(SELECT 1 FROM database_row_move_undo WHERE id=?) AND ${wasSaved}`)
      .bind(undoId, databaseId, source.page.createdAt, actorId, requestHash, undoId, ...guardKey));
  }
  try {
    const writes = await db.batch<{ page_id?: string; id?: string; result?: string }>(statements);
    if (writes[sourceWriteIndex]?.results[0]?.page_id === databaseId) {
      if (replay) {
        const acknowledged = writes.at(-1)?.results[0]?.result;
        if (!acknowledged) return redoConflict();
        return JSON.parse(acknowledged) as DatabaseRowMoveResult;
      }
      return undoId && writes[undoStatement]?.results[0]?.id === undoId ? { ...result, undoId } : result;
    }
  } catch (cause) {
    if (!String(cause).includes('malformed JSON') && !String(cause).includes('UNIQUE constraint failed: database_row_move_receipts'))
      throw cause;
  }
  throw new DatabaseRowMoveError('moveChanged');
}

export async function redoDatabaseRowMove(
  db: D1Database, workspaceId: string, user: Pick<User, 'id' | 'name' | 'username'>, databaseId: string, redoId: string,
): Promise<DatabaseRowMoveResult> {
  const source = await snapshot(db, databaseId, workspaceId, user.id);
  const receipt = await readRowMoveRedo(db, source.page, user.id, redoId);
  if (!receipt) throw new DatabaseRowMoveError('notFound');
  if (receipt.result) return JSON.parse(receipt.result) as DatabaseRowMoveResult;
  const plan = JSON.parse(receipt.snapshot) as MoveRedoSnapshot;
  try {
    return await moveDatabaseRows(db, workspaceId, user, databaseId,
      { rowIds: plan.moved.map(({ sourceRowId }) => sourceRowId), destination: plan.destination,
        ...(plan.rowViewPlacement && { placement: plan.rowViewPlacement.request }) },
      { id: redoId, databaseCreatedAt: source.page.createdAt, snapshot: plan });
  } catch (error) {
    const settled = await readRowMoveRedo(db, source.page, user.id, redoId);
    if (settled?.result) return JSON.parse(settled.result) as DatabaseRowMoveResult;
    throw error;
  }
}
