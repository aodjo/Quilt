import {
  MAX_LIBRARY_MOVE_PAGES,
  type LibraryDatabaseDropGroup,
  type LibraryDatabasePlacement,
  type LibraryMoveRequest,
  type LibraryMoveResult,
  type LibraryMovedRow,
  type LibraryRowImportHistoryRequest,
} from '../lib/library-move-types';
import { databaseRelationLimitsAllowChanges, normalizeDatabase, structureLockedFor } from '../lib/database';
import { getGroupProperty } from '../lib/database-grouping';
import { validDatabaseDay } from '../lib/database-date';
import type { DbData, DbRow, DbView } from '../lib/database-types';
import type { User } from '../types';
import { pageArchiveExistsSql } from './page-archives';
import { liveOwnedDatabaseSourceSql, retiredPrimarySourceSql } from './database-owned-sources';
import { pagePermissionRankQuery } from './permissions';
import { recordPageEditor } from './page-editors';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import {
  libraryDatabaseLinkedPlacementGuard, libraryDatabaseRelationGuard, librarySelfRelationBacklink, planLibraryDatabasePlacement,
  readLibraryDatabaseLinkedPlacement, readLibraryDatabaseRelationMembers,
} from './library-database-placement';
import { databaseGroupingPeople, unavailableDatabasePeople } from './database-people';
import { recordPersonAssignments } from './inbox';
import { recordLibraryNestedMove } from './library-nested-move-history';
import {
  createRowImportSnapshot, restoreRowImport, rowImportEntries, rowImportImpactBindings, rowImportImpactSql, storeRowImportHistory,
  type LibraryRowImportOrigin, type RowImportSnapshot, type StoredRowImport,
} from './library-row-import-history';
import { libraryExternalImportEdges, planLibraryExternalBacklinks, writeLibraryExternalBacklinks } from './library-row-import-relations';

type MoveFault = 'forbidden' | 'notFound' | 'destinationUnavailable' | 'invalidTree' | 'protected' | 'ownership'
  | 'databaseChanged' | 'databaseCapacity' | 'reciprocalImportUnavailable';
interface MovePlan { fault: MoveFault | null; movedIds: string }

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isDropGroup = (value: unknown): value is LibraryDatabaseDropGroup =>
  isObject(value) && isId(value.propertyId) && typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 2048;

export function parseLibraryMove(value: unknown): LibraryMoveRequest | null {
  if (!isObject(value)) return null;
  const { ids, destination, placement, rowDestination } = value;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_LIBRARY_MOVE_PAGES || !ids.every(isId) || !isObject(destination))
    return null;
  const uniqueIds = [...new Set(ids)];
  if (rowDestination !== undefined) {
    if (placement !== undefined || destination.kind !== 'page' || !isId(destination.pageId) ||
        !isObject(rowDestination) || !isId(rowDestination.databaseId) || !isId(rowDestination.rowId)) return null;
    return { ids: uniqueIds, destination: { kind: 'page', pageId: destination.pageId },
      rowDestination: { databaseId: rowDestination.databaseId, rowId: rowDestination.rowId } };
  }
  if (placement !== undefined) {
    if (destination.kind !== 'database' || !isId(destination.databaseId) || !isObject(placement) ||
        !isId(placement.viewId) || (placement.linked !== undefined && placement.linked !== true)) return null;
    const { group, subgroup } = placement;
    if ((group !== undefined && !isDropGroup(group)) || (subgroup !== undefined && !isDropGroup(subgroup))) return null;
    const view = {
      viewId: placement.viewId,
      ...(placement.linked === true && { linked: true as const }),
      ...(group && { group: { propertyId: group.propertyId, key: group.key } }),
      ...(subgroup && { subgroup: { propertyId: subgroup.propertyId, key: subgroup.key } }),
    };
    const target = { kind: 'database' as const, databaseId: destination.databaseId };
    const { position, rowId } = placement;
    if (position === 'calendarDate') {
      const { propertyId, date } = placement;
      if (rowId !== undefined || group !== undefined || subgroup !== undefined || !isId(propertyId) || !validDatabaseDay(date))
        return null;
      return { ids: uniqueIds, destination: target, placement: { ...view, position, propertyId, date } };
    }
    if ((position === 'before' || position === 'after') && isId(rowId))
      return { ids: uniqueIds, destination: target, placement: { ...view, position, rowId } };
    if ((position === 'first' || position === 'last') && rowId === undefined)
      return { ids: uniqueIds, destination: target, placement: { ...view, position } };
    return null;
  }
  if (destination.kind === 'private') return { ids: uniqueIds, destination: { kind: 'private' } };
  if (destination.kind === 'teamspace' && isId(destination.teamId))
    return { ids: uniqueIds, destination: { kind: 'teamspace', teamId: destination.teamId } };
  if (destination.kind === 'page' && isId(destination.pageId))
    return { ids: uniqueIds, destination: { kind: 'page', pageId: destination.pageId } };
  if (destination.kind === 'database' && isId(destination.databaseId))
    return { ids: uniqueIds, destination: { kind: 'database', databaseId: destination.databaseId } };
  return null;
}

export function parseLibraryRowImportHistory(value: unknown): LibraryRowImportHistoryRequest | null {
  if (!isObject(value)) return null;
  const { id, direction, requestId, version } = value;
  if (!isId(id) || !isId(requestId) || (direction !== 'undo' && direction !== 'redo') ||
      typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version >= Number.MAX_SAFE_INTEGER)
    return null;
  return { id, requestId, direction, version };
}

export class LibraryMoveError extends Error {
  constructor(readonly code: MoveFault) { super(code); }
}

const actorRank = (pageId: string) =>
  `COALESCE((${pagePermissionRankQuery(false, pageId, 'request.actor_id')}),0)`;
const isTeamMember = (teamId: string) => `EXISTS(
  SELECT 1 FROM teams team JOIN team_members member ON member.team_id=team.id
  WHERE team.id=${teamId} AND team.workspace_id=request.workspace_id AND member.user_id=request.actor_id
)`;
const wrappingDocument = "CASE WHEN json_valid(host_body.content) THEN host_body.content ELSE '[]' END";
const hasInlinePlacement = `EXISTS(
  SELECT 1 FROM linked_database_views placement
  JOIN page_content host_body ON host_body.page_id=placement.page_id AND host_body.type='doc'
  JOIN json_tree(${wrappingDocument}) block ON block.type='object'
  WHERE placement.id=root.id AND placement.source_id=root.id AND placement.page_id=root.parent_id
    AND json_extract(${wrappingDocument},block.fullkey||'.type')='linkedDatabase'
    AND json_extract(${wrappingDocument},block.fullkey||'.props.linkedViewId')=placement.id
    AND json_extract(${wrappingDocument},block.fullkey||'.props.linkedDisplay') IS NOT 'page'
)`;
const rowDestination = "CASE WHEN request.kind='rowPage' THEN request.target_id ELSE '{}' END";
const isRowDestination = `grandparent.type='database' AND grandparent.workspace_id=request.workspace_id
  AND grandparent.id=(${rowDestination}) ->> '$.databaseId' AND NULLIF(grandparent.wrapped_key,'') IS NULL
  AND NOT ${retiredPrimarySourceSql('grandparent.id', 'grandparent.created_at')}
  AND ${actorRank('grandparent.id')}>=3 AND EXISTS (
    SELECT 1 FROM page_content content
    JOIN json_each(CASE WHEN json_valid(content.content) THEN content.content ELSE '{}' END,'$.rows') row
    WHERE content.page_id=grandparent.id AND content.type='database'
      AND row.value ->> '$.id'=(${rowDestination}) ->> '$.rowId' AND row.value ->> '$.pageId'=parent.id
  )`;

// Every leg of the SQL batch evaluates the same policy in one transaction.
// SQLite expands references even to materialized CTEs during preparation.
// Check inherited access once in decision and scan the moving subtree once
// for all three faults, keeping the original error priority.
const moveQuery = `WITH RECURSIVE
  request(actor_id,workspace_id,kind,target_id,ids,stamp,actor_name,row_source_id) AS (VALUES (?,?,?,?,?,?,?,?)),
  selected AS MATERIALIZED (
    SELECT page.*,CAST(item.key AS INTEGER) AS position,item.value ->> '$.activityId' AS activity_id
    FROM request JOIN json_each(request.ids) item JOIN pages_meta page ON page.id=(item.value ->> '$.id')
    WHERE page.workspace_id=request.workspace_id AND page.scope IN ('personal','team')
  ),
  ancestors(root_id,id,parent_id) AS (
    SELECT id,id,parent_id FROM selected
    UNION
    SELECT path.root_id,parent.id,parent.parent_id FROM ancestors path
    JOIN pages_meta parent ON parent.id=path.parent_id CROSS JOIN request
    WHERE parent.workspace_id=request.workspace_id
  ),
  roots AS MATERIALIZED (
    SELECT selected.* FROM selected WHERE NOT EXISTS (
      SELECT 1 FROM ancestors path JOIN selected ancestor ON ancestor.id=path.id
      WHERE path.root_id=selected.id AND path.id<>path.root_id
    )
  ),
  destination(parent_id,scope,team_id) AS MATERIALIZED (
    SELECT NULL,'personal',NULL FROM request WHERE kind='private'
    UNION ALL
    SELECT NULL,'team',request.target_id FROM request
      WHERE kind='teamspace' AND ${isTeamMember('request.target_id')}
    UNION ALL
    SELECT parent.id,parent.scope,parent.team_id FROM pages_meta parent CROSS JOIN request
      LEFT JOIN pages_meta grandparent ON grandparent.id=parent.parent_id
      WHERE request.kind IN ('page','database','rowPage') AND parent.workspace_id=request.workspace_id
        AND parent.id=CASE WHEN request.kind='rowPage' THEN (${rowDestination}) ->> '$.pageId' ELSE request.target_id END
        AND parent.type=CASE request.kind WHEN 'database' THEN 'database' ELSE 'doc' END
        AND NULLIF(parent.wrapped_key,'') IS NULL
        AND CASE WHEN request.kind='rowPage' THEN (${isRowDestination})
          WHEN request.kind='database' THEN NOT ${retiredPrimarySourceSql('parent.id', 'parent.created_at')}
            AND (grandparent.type IS NOT 'database' OR ${liveOwnedDatabaseSourceSql('parent', 'grandparent')})
          ELSE grandparent.type IS NOT 'database' END
        AND ${actorRank('parent.id')}>=3 AND NOT ${pageArchiveExistsSql('parent.id')}
        AND ((parent.scope='personal' AND parent.owner_id=request.actor_id)
          OR (parent.scope='team' AND ${isTeamMember('parent.team_id')}))
  ),
  destination_path(id,parent_id) AS (
    SELECT page.id,page.parent_id FROM destination JOIN pages_meta page ON page.id=destination.parent_id
    UNION
    SELECT page.id,page.parent_id FROM destination_path path JOIN pages_meta page ON page.id=path.parent_id
    CROSS JOIN request WHERE page.workspace_id=request.workspace_id
  ),
  subtree(root_id,id) AS (
    SELECT id,id FROM roots
    UNION
    SELECT subtree.root_id,child.id FROM subtree JOIN pages_meta child ON child.parent_id=subtree.id
      CROSS JOIN request WHERE child.workspace_id=request.workspace_id
  ),
  clear_sharing AS MATERIALIZED (
    SELECT DISTINCT branch.root_id FROM subtree branch CROSS JOIN request WHERE request.kind='private' AND (
      EXISTS (SELECT 1 FROM page_permissions p WHERE p.page_id=branch.id AND p.user_id<>request.actor_id)
      OR EXISTS (SELECT 1 FROM page_shares s WHERE s.page_id=branch.id AND s.user_id<>request.actor_id)
      OR EXISTS (SELECT 1 FROM page_access_settings a WHERE a.page_id=branch.id AND a.general_access<>'restricted')
    )
  ),
  move_intents AS MATERIALIZED (
    SELECT root.*,destination.parent_id AS next_parent_id,destination.scope AS next_scope,
      destination.team_id AS next_team_id,
      (root.scope IS NOT destination.scope OR root.team_id IS NOT destination.team_id) AS changes_scope,
      (root.parent_id IS NOT destination.parent_id OR root.scope IS NOT destination.scope
        OR root.team_id IS NOT destination.team_id) AS changes_location
    FROM roots root CROSS JOIN destination
  ),
  root_moves AS MATERIALIZED (
    SELECT * FROM move_intents WHERE changes_location OR id IN (SELECT root_id FROM clear_sharing)
  ),
  subtree_checks AS MATERIALIZED (
    SELECT MAX(root.next_scope='personal' AND page.owner_id IS NOT request.actor_id) AS wrong_owner,
      MAX(root.changes_scope AND (
        NULLIF(page.wrapped_key,'') IS NOT NULL OR page.scope IS NOT root.scope OR page.team_id IS NOT root.team_id
        OR (root.scope='personal' AND page.owner_id IS NOT root.owner_id))) AS protected_page,
      MAX(EXISTS(SELECT 1 FROM pages_meta child WHERE child.parent_id=branch.id
        AND child.workspace_id IS NOT request.workspace_id)) AS invalid_tree
    FROM subtree branch JOIN root_moves root ON root.id=branch.root_id
    JOIN pages_meta page ON page.id=branch.id CROSS JOIN request
  ),
  decision AS MATERIALIZED (
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM workspace_members member
        WHERE member.workspace_id=request.workspace_id AND member.user_id=request.actor_id) THEN 'forbidden'
      WHEN (SELECT COUNT(*) FROM selected)<>json_array_length(request.ids)
        OR EXISTS (SELECT 1 FROM selected page WHERE ${actorRank('page.id')}<1) THEN 'notFound'
      WHEN NOT EXISTS (SELECT 1 FROM destination) THEN 'destinationUnavailable'
      WHEN EXISTS (SELECT 1 FROM destination WHERE parent_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM destination_path WHERE parent_id IS NULL) THEN 'invalidTree'
      WHEN EXISTS (SELECT 1 FROM selected page WHERE NOT EXISTS (
        SELECT 1 FROM ancestors WHERE root_id=page.id AND parent_id IS NULL)) THEN 'invalidTree'
      WHEN EXISTS (SELECT 1 FROM roots root JOIN destination_path path ON root.id=path.id) THEN 'invalidTree'
      WHEN EXISTS (SELECT 1 FROM roots root LEFT JOIN pages_meta parent ON parent.id=root.parent_id
        WHERE (request.kind<>'database' OR root.parent_id IS NOT request.target_id) AND
          (${actorRank('root.id')}<4 OR (root.parent_id IS NOT NULL AND (
            parent.id IS NULL OR parent.workspace_id IS NOT request.workspace_id OR ${actorRank('parent.id')}<3)))) THEN 'forbidden'
      WHEN (request.kind IN ('database','rowPage') OR request.row_source_id IS NOT NULL) AND EXISTS (SELECT 1 FROM roots root
        WHERE root.type<>'doc' OR NULLIF(root.wrapped_key,'') IS NOT NULL) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM root_moves root LEFT JOIN pages_meta parent ON parent.id=root.parent_id WHERE
        (parent.type='database' AND parent.id IS NOT request.row_source_id)
        OR ${pageArchiveExistsSql('root.id')} OR (root.type='database' AND ${hasInlinePlacement})) THEN 'protected'
      WHEN request.row_source_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM roots root WHERE root.parent_id IS NOT request.row_source_id
      ) THEN 'protected'
      WHEN wrong_owner THEN 'ownership'
      WHEN protected_page THEN 'protected'
      WHEN invalid_tree THEN 'invalidTree'
    END AS fault FROM request CROSS JOIN subtree_checks
  ),
  destination_order AS MATERIALIZED (
    SELECT COALESCE(MAX(sibling.sort_order),-1) AS last_position
    FROM destination CROSS JOIN request LEFT JOIN pages_meta sibling
      ON sibling.workspace_id=request.workspace_id AND sibling.parent_id IS destination.parent_id AND sibling.scope=destination.scope
      AND ((destination.scope='team' AND sibling.team_id=destination.team_id)
        OR (destination.scope='personal' AND sibling.owner_id=request.actor_id))
  ),
  placements AS MATERIALIZED (
    SELECT root.id,destination_order.last_position+ROW_NUMBER() OVER (ORDER BY root.position) AS position
    FROM root_moves root CROSS JOIN destination_order WHERE root.changes_location
  ),
  updates AS MATERIALIZED (
    SELECT branch.id,root.next_scope,root.next_team_id,
      CASE WHEN branch.id=root.id THEN root.next_parent_id ELSE page.parent_id END AS next_parent_id,
      CASE WHEN branch.id=root.id AND root.changes_location THEN placements.position ELSE page.sort_order END AS next_position
    FROM subtree branch JOIN root_moves root ON root.id=branch.root_id JOIN pages_meta page ON page.id=branch.id
    LEFT JOIN placements ON placements.id=root.id
    WHERE branch.id=root.id OR root.changes_scope
  )`;

// The original plan authorized these exact roots before any inherited access
// changed. Their unpredictable activity IDs gate the remaining writes in the
// same transaction, including a move that only removes explicit sharing.
const privatizedSubtree = `WITH RECURSIVE
  private_request(actor_id,workspace_id,items) AS (VALUES (?,?,?)),
  privatized(id) AS (
    SELECT page.id FROM private_request request JOIN json_each(request.items) item
    JOIN workspace_activity activity ON activity.id=item.value ->> '$.activityId'
      AND activity.page_id=item.value ->> '$.id' AND activity.workspace_id=request.workspace_id
      AND activity.actor_id=request.actor_id AND activity.kind='pageMoved'
    JOIN pages_meta page ON page.id=activity.page_id AND page.workspace_id=request.workspace_id
      AND page.scope='personal' AND page.owner_id=request.actor_id
    UNION
    SELECT page.id FROM privatized parent JOIN pages_meta page ON page.parent_id=parent.id
    CROSS JOIN private_request request WHERE page.workspace_id=request.workspace_id
      AND page.scope='personal' AND page.owner_id=request.actor_id
  )`;

export type MoveParameters = [
  actorId: string, workspaceId: string, kind: LibraryMoveRequest['destination']['kind'] | 'rowPage', target: string | null,
  items: string, stamp: number, actorName: string, rowSourceId: string | null,
];
export type MoveCommit = { databaseId: string; token: string };
const didCommit = "EXISTS(SELECT 1 FROM page_content committed WHERE page_id=? AND content ->> '_commit'=?)";

export function moveStatements(db: D1Database, parameters: MoveParameters, commit?: MoveCommit) {
  const guard = commit ? `AND ${didCommit}` : '';
  const bindings = commit ? [commit.databaseId, commit.token] : [];
  const activity = db.prepare(`${moveQuery}
    INSERT INTO workspace_activity(id,workspace_id,page_id,kind,actor_id,author_name,created_at)
    SELECT root.activity_id,request.workspace_id,root.id,'pageMoved',request.actor_id,request.actor_name,request.stamp
    FROM root_moves root CROSS JOIN request WHERE (SELECT fault FROM decision) IS NULL ${guard}
    ORDER BY root.position`)
    .bind(...parameters, ...bindings);
  const update = db.prepare(`${moveQuery}
    UPDATE pages_meta AS page SET parent_id=next.next_parent_id,scope=next.next_scope,team_id=next.next_team_id,
      sort_order=next.next_position,updated_at=MAX(page.updated_at,(SELECT stamp FROM request))
    FROM updates next WHERE page.id=next.id AND (SELECT fault FROM decision) IS NULL ${guard}`)
    .bind(...parameters, ...bindings);
  return [activity, update];
}

export interface LibraryDestinationPlacement {
  id: string | null;
  scope: 'team' | 'personal';
  teamId: string | null;
  ownerId: string | null;
  createdAt: number | null;
  parentId: string | null;
}
const destinationPlacement = `SELECT destination.parent_id AS id,destination.scope,destination.team_id AS teamId,
  page.owner_id AS ownerId,page.created_at AS createdAt,page.parent_id AS parentId
  FROM destination LEFT JOIN pages_meta page ON page.id=destination.parent_id`;

function prepareLibraryDestination(db: D1Database, parameters: MoveParameters) {
  return db.prepare(`${moveQuery} ${destinationPlacement}`).bind(...parameters);
}

export function readLibraryDestination(db: D1Database, parameters: MoveParameters) {
  return prepareLibraryDestination(db, parameters).first<LibraryDestinationPlacement>();
}

export function assertLibraryDestination(
  db: D1Database, parameters: MoveParameters, placement: LibraryDestinationPlacement,
  active: { sql: string; values: string[] },
) {
  return db.prepare(`${moveQuery}
    SELECT CASE WHEN NOT (${active.sql}) OR (
      EXISTS(SELECT 1 FROM (${destinationPlacement}) actual
        WHERE actual.id IS ? AND actual.scope IS ? AND actual.teamId IS ? AND actual.ownerId IS ?
          AND actual.createdAt IS ? AND actual.parentId IS ?)
      AND ((SELECT parent_id FROM destination) IS NULL OR EXISTS(SELECT 1 FROM destination_path WHERE parent_id IS NULL))
    ) THEN 1 ELSE json('library_destination_changed') END`).bind(...parameters, ...active.values,
    placement.id, placement.scope, placement.teamId, placement.ownerId, placement.createdAt, placement.parentId);
}

export function rowPlacementGuard(
  db: D1Database, parameters: MoveParameters, commit: MoveCommit, placement: LibraryDestinationPlacement,
  pages: ReadonlyArray<{ id: string; createdAt: number }>,
) {
  return db.prepare(`${moveQuery}
    SELECT CASE WHEN NOT (${didCommit}) OR (
      (SELECT fault FROM decision) IS NULL
      AND EXISTS(SELECT 1 FROM (${destinationPlacement}) actual
        WHERE actual.id IS ? AND actual.scope IS ? AND actual.teamId IS ? AND actual.ownerId IS ?
          AND actual.createdAt IS ? AND actual.parentId IS ?)
      AND (SELECT COUNT(*) FROM root_moves)=?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) expected
        LEFT JOIN root_moves root ON root.id=expected.value ->> '$.id'
          AND root.created_at=expected.value ->> '$.createdAt' WHERE root.id IS NULL)
    ) THEN 1 ELSE json('library_row_placement_changed') END`).bind(...parameters, commit.databaseId, commit.token,
    placement.id, placement.scope, placement.teamId, placement.ownerId, placement.createdAt, placement.parentId,
    pages.length, JSON.stringify(pages));
}

export function privatizeMovedPages(db: D1Database, actorId: string, workspaceId: string, items: string) {
  return [
    db.prepare(`${privatizedSubtree} DELETE FROM page_permissions WHERE page_id IN (SELECT id FROM privatized)
      AND user_id<>(SELECT actor_id FROM private_request)`).bind(actorId, workspaceId, items),
    db.prepare(`${privatizedSubtree} DELETE FROM page_shares WHERE page_id IN (SELECT id FROM privatized)
      AND user_id<>(SELECT actor_id FROM private_request)`).bind(actorId, workspaceId, items),
    db.prepare(`${privatizedSubtree} UPDATE page_access_settings SET general_access='restricted',permission='view'
      WHERE page_id IN (SELECT id FROM privatized) AND general_access<>'restricted'`).bind(actorId, workspaceId, items),
  ];
}

interface DatabaseMoveSeed {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  parentId: string | null;
  scope: 'personal' | 'team';
  sortOrder: number;
  parentCreatedAt: number | null;
  teamId: string | null;
  ownerId: string | null;
  creatorId: string | null;
}
interface DatabaseMovePlan {
  fault: MoveFault | null;
  target: string | null;
  roots: string;
  selectedGenerations: string;
  updates: number;
  raw: string | null;
}

const databaseMoveQuery = `${moveQuery},
  database_move_plan AS MATERIALIZED (
    SELECT decision.fault,
      (SELECT json_object('generation',page.created_at,'title',page.title,'scope',page.scope,'teamId',page.team_id,
        'ownerId',page.owner_id,'parentId',page.parent_id)
        FROM destination JOIN pages_meta page ON page.id=destination.parent_id) AS target,
      (SELECT json_group_array(json_object(
        'id',source.id,'title',source.title,'createdAt',source.created_at,'updatedAt',source.updated_at,
        'parentId',source.parent_id,'scope',source.scope,'teamId',source.team_id,'ownerId',source.owner_id,'creatorId',creator.user_id,
        'sortOrder',source.sort_order,'parentCreatedAt',parent.created_at))
        FROM (SELECT * FROM roots ORDER BY position) source
        LEFT JOIN page_creators creator ON creator.page_id=source.id AND creator.page_created_at=source.created_at
        LEFT JOIN pages_meta parent ON parent.id=source.parent_id) AS roots,
      (SELECT json_group_array(json_array(id,created_at)) FROM (SELECT id,created_at FROM selected ORDER BY position)) AS selectedGenerations,
      (SELECT COUNT(*) FROM updates) AS updates
    FROM decision
  )`;

function databaseMoveRows(data: DbData, roots: readonly DatabaseMoveSeed[], databaseId: string, actorId: string, stamp: number) {
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title')!.id;
  const rowIds = new Set(data.rows.map(({ id }) => id));
  const oldPlacements = new Map(data.rows.flatMap((row) => row.pageId ? [[row.pageId, row.id]] as const : []));
  const appended: DbRow[] = [];
  const placements: LibraryMovedRow[] = [];
  for (const page of roots) {
    const existing = oldPlacements.get(page.id);
    if (page.parentId === databaseId) {
      if (!existing) throw new LibraryMoveError('protected');
      placements.push({ pageId: page.id, rowId: existing });
      continue;
    }
    if (existing) throw new LibraryMoveError('protected');
    let id = page.id;
    while (rowIds.has(id)) id = crypto.randomUUID();
    rowIds.add(id);
    appended.push({
      id, pageId: page.id, cells: { [titleProperty]: page.title },
      createdAt: new Date(page.createdAt).toISOString(), updatedAt: new Date(Math.max(page.updatedAt, stamp)).toISOString(),
      ...(page.creatorId !== null && { createdBy: page.creatorId }), updatedBy: actorId,
    });
    placements.push({ pageId: page.id, rowId: id });
  }
  return { appended, placements };
}

async function moveIntoDatabase(
  db: D1Database, parameters: MoveParameters, databaseId: string, gesture?: LibraryDatabasePlacement,
): Promise<LibraryMoveResult> {
  const [actorId, workspaceId, , , , stamp, authorName] = parameters;
  let originalSelection: string | undefined;
  let originalPlacement: string | undefined;
  let originalLinkedView: string | undefined;
  let originalExternalTargets: string | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const plan = await db.prepare(`${databaseMoveQuery}
      SELECT plan.*,content.content AS raw FROM database_move_plan plan
      LEFT JOIN page_content content ON plan.fault IS NULL AND content.page_id=? AND content.type='database'`)
      .bind(...parameters, databaseId).first<DatabaseMovePlan>();
    if (!plan || plan.fault) throw new LibraryMoveError(plan?.fault ?? 'invalidTree');
    if (!plan.target || !plan.raw) throw new LibraryMoveError('databaseChanged');
    const { title, ...placement } = JSON.parse(plan.target) as {
      generation: number; title: string; scope: 'team' | 'personal'; teamId: string | null; ownerId: string | null; parentId: string | null;
    };
    const placementKey = JSON.stringify(placement);
    originalPlacement ??= placementKey;
    originalSelection ??= plan.selectedGenerations;
    if (placementKey !== originalPlacement || plan.selectedGenerations !== originalSelection)
      throw new LibraryMoveError('databaseChanged');

    let data: DbData;
    try {
      data = normalizeDatabase(JSON.parse(plan.raw));
    } catch {
      throw new LibraryMoveError('databaseChanged');
    }
    const roots = JSON.parse(plan.roots) as DatabaseMoveSeed[];
    const { appended, placements } = databaseMoveRows(data, roots, databaseId, actorId, stamp);
    if (!appended.length) return { movedIds: [], rows: placements };
    if (data.rows.length + appended.length > 10000) throw new LibraryMoveError('databaseCapacity');

    let rows = [...data.rows, ...appended];
    let views = data.views;
    let linkedGuard = { sql: '', values: [] as Array<string | number> };
    let linkedOrderWrite: D1PreparedStatement | undefined;
    const groupGuards: { sql: string; values: (string | null)[] }[] = [];
    let assignmentWrite: D1PreparedStatement | undefined;
    let historyWrite: D1PreparedStatement | undefined;
    let rowImportHistory: LibraryMoveResult['rowImportHistory'];
    let viewPlacement: { before: DbView; after: DbView; linkedHost?: RowImportSnapshot['linkedHost'] } | undefined;
    const token = crypto.randomUUID();
    const committed = [databaseId, token];
    if (gesture) {
      const linked = gesture.linked
        ? await readLibraryDatabaseLinkedPlacement(db, actorId, workspaceId, databaseId, gesture.viewId) : undefined;
      if (gesture.linked && !linked) throw new LibraryMoveError('destinationUnavailable');
      if (!linked && structureLockedFor(data, actorId)) throw new LibraryMoveError('forbidden');
      const view = linked ? JSON.parse(linked.viewJson) as DbView : views.find(({ id }) => id === gesture.viewId);
      const available = new Map<string, ReadonlySet<string>>();
      if (view) for (const axis of ['group', 'subgroup'] as const) {
        const property = getGroupProperty(data, view, axis);
        if (property?.type === 'person')
          available.set(property.id, new Set((await databaseGroupingPeople(db, actorId, workspaceId)).map(({ id }) => id)));
        if (property?.relation)
          available.set(property.id, await readLibraryDatabaseRelationMembers(db, actorId, workspaceId, property.relation.databaseId));
      }
      const positioned = view && planLibraryDatabasePlacement(data, appended, gesture, view, stamp, available);
      if (!view || !positioned) throw new LibraryMoveError('databaseChanged');
      rows = positioned.rows;
      const assignees = positioned.groups.flatMap(({ assignee }) => assignee ?? []);
      if (assignees.length) {
        const guard = unavailableDatabasePeople({ id: databaseId, workspaceId, ownerId: placement.ownerId }, assignees.map(({ recipientId }) => recipientId));
        groupGuards.push({ sql: `AND NOT EXISTS(${guard.sql})`, values: guard.values });
        assignmentWrite = recordPersonAssignments(db, {
          pageId: databaseId, commitToken: token, actorId, authorName, createdAt: stamp,
          assignments: appended.flatMap(({ id }) => assignees.map((assignee) => ({ rowId: id, ...assignee }))),
        });
      }
      for (const { databaseId: relatedId, propertyId, rowId, inverseArchived } of positioned.groups.flatMap(({ related }) => related ?? [])) {
        groupGuards.push(libraryDatabaseRelationGuard(actorId, workspaceId, relatedId, rowId));
        if (relatedId !== databaseId || inverseArchived) continue;
        const backlink = librarySelfRelationBacklink(data, databaseId, propertyId);
        if (!backlink) throw new LibraryMoveError('databaseChanged');
        const incomingIds = appended.map(({ id }) => id);
        rows = rows.map((row) => {
          if (row.id !== rowId) return row;
          const existing = row.cells[backlink];
          const values = Array.isArray(existing) ? existing : [];
          return { ...row, cells: { ...row.cells, [backlink]: [...new Set([...values, ...incomingIds])] },
            updatedAt: new Date(Math.max(Date.parse(row.updatedAt), stamp)).toISOString(), updatedBy: actorId };
        });
      }
      viewPlacement = { before: view, after: positioned.view, linkedHost: linked &&
        { id: linked.pageId, createdAt: linked.createdAt } };
      if (linked) {
        originalLinkedView ??= linked.viewJson;
        if (linked.viewJson !== originalLinkedView) throw new LibraryMoveError('databaseChanged');
        linkedGuard = libraryDatabaseLinkedPlacementGuard(actorId, workspaceId, databaseId, gesture.viewId, linked);
        linkedOrderWrite = db.prepare(`UPDATE linked_database_views SET view_json=?
          WHERE id=? AND source_id=? AND page_id=? AND view_json=? AND ${didCommit}`)
          .bind(JSON.stringify(positioned.view), gesture.viewId, databaseId, linked.pageId, linked.viewJson, ...committed);
      } else {
        views = views.map((candidate) => candidate.id === gesture.viewId ? positioned.view : candidate);
      }
    }
    const movedIds = appended.map(({ pageId }) => pageId!);
    let next: DbData;
    try {
      next = normalizeDatabase({ ...data, title, revision: data.revision + 1, rows, views });
    } catch {
      throw new LibraryMoveError('databaseCapacity');
    }
    if (!databaseRelationLimitsAllowChanges(data, next)) throw new LibraryMoveError('databaseChanged');
    const serialized = JSON.stringify({ ...next, _commit: token });
    if (new TextEncoder().encode(serialized).byteLength > 4 * 1024 * 1024)
      throw new LibraryMoveError('databaseCapacity');
    const importedIds = new Set(appended.map(({ id }) => id));
    const externalEdges = viewPlacement ? libraryExternalImportEdges(databaseId, next, next.rows.filter(({ id }) => importedIds.has(id))) : [];
    const peerContext = { databaseId, workspaceId, actorId, authorName, stamp, token };
    const peers = await planLibraryExternalBacklinks(db, externalEdges, peerContext);
    if (typeof peers === 'string') throw new LibraryMoveError(peers);
    const externalTargets = JSON.stringify(peers.backlinks.map(({ hadValue: _value, importedRowId: _id, ...target }) => target));
    originalExternalTargets ??= externalTargets;
    if (externalTargets !== originalExternalTargets) throw new LibraryMoveError('databaseChanged');
    if (gesture && viewPlacement && (externalEdges.length || (appended.length === 1 && roots.length === 1))) {
      const pageIds = new Set(appended.map(({ pageId }) => pageId));
      const origins = roots.filter(({ id }) => pageIds.has(id)).map(({ id, createdAt, parentId, scope,
        teamId, ownerId, sortOrder, parentCreatedAt }) => ({ id, createdAt, parentId, scope, teamId, ownerId, sortOrder, parentCreatedAt }));
      const snapshot = await createRowImportSnapshot(origins, {
        id: databaseId, createdAt: placement.generation, parentId: placement.parentId,
        scope: placement.scope, teamId: placement.teamId, ownerId: placement.ownerId,
      }, gesture, data, next.rows, [...importedIds], viewPlacement.before, viewPlacement.after, viewPlacement.linkedHost);
      if (peers.backlinks.length) snapshot.externalReciprocal = peers.backlinks;
      rowImportHistory = { id: crypto.randomUUID(), version: 0 };
      historyWrite = storeRowImportHistory(db, rowImportHistory.id, workspaceId, actorId, snapshot, token);
    }

    const persist = db.prepare(`${databaseMoveQuery}
      UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)
      WHERE page_id=? AND type='database' AND content=? AND EXISTS(SELECT 1 FROM database_move_plan plan
        WHERE plan.fault IS NULL AND plan.target=? AND plan.roots=? AND plan.selectedGenerations=? AND plan.updates=?) ${linkedGuard.sql}
      ${groupGuards.map(({ sql }) => sql).join(' ')}
      RETURNING page_id`)
      .bind(...parameters, serialized, stamp, databaseId, plan.raw, plan.target, plan.roots, plan.selectedGenerations, plan.updates,
        ...linkedGuard.values, ...groupGuards.flatMap(({ values }) => values));
    try {
      const [write] = await db.batch<{ page_id: string }>([
        persist,
        ...(linkedOrderWrite ? [linkedOrderWrite, db.prepare(
          `SELECT CASE WHEN NOT (${didCommit}) OR changes()=1 THEN 1 ELSE json('library_linked_order_conflict') END`,
        ).bind(...committed)] : []),
        recordWorkspaceActivity(db, { pageId: databaseId, kind: 'databaseEdited', actorId, authorName,
          createdAt: stamp, requireChange: true }),
        ...writeLibraryExternalBacklinks(db, peers.writes, peerContext),
        ...moveStatements(db, parameters, { databaseId, token }),
        db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR changes()=? THEN 1 ELSE json('library_database_move_conflict') END`)
          .bind(...committed, plan.updates),
        ...(assignmentWrite ? [assignmentWrite] : []),
        ...(historyWrite ? [historyWrite] : []),
        db.prepare(`UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND ${didCommit}`)
          .bind(stamp, databaseId, ...committed),
        recordPageEditor(db, databaseId, actorId, stamp, true),
        db.prepare(`INSERT INTO page_last_editors(page_id,user_id,edited_at)
          SELECT page.id,actor.id,? FROM json_each(?) input JOIN pages_meta page ON page.id=input.value
            JOIN users actor ON actor.id=? WHERE page.parent_id=? AND page.workspace_id=? AND ${didCommit}
          ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,
            edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)`)
          .bind(stamp, JSON.stringify(movedIds), actorId, databaseId, workspaceId, ...committed),
        db.prepare(`INSERT INTO page_history(page_id,filename,content,created_at)
          SELECT ?,?,?,? WHERE ${didCommit}
            AND NOT EXISTS(SELECT 1 FROM page_history WHERE page_id=? AND created_at>?)`)
          .bind(databaseId, `${stamp}-${token}.json`, plan.raw, stamp, ...committed, databaseId, stamp - 30_000),
        db.prepare(`DELETE FROM page_history WHERE page_id=? AND ${didCommit} AND filename NOT IN(
          SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`)
          .bind(databaseId, ...committed, databaseId),
      ]);
      if (write?.results[0]?.page_id === databaseId) return { movedIds, rows: placements, ...(rowImportHistory && { rowImportHistory }) };
    } catch (error) {
      if (!String(error).includes('malformed JSON')) throw error;
    }
  }
  throw new LibraryMoveError('databaseChanged');
}

export async function moveLibraryPages(
  db: D1Database,
  workspaceId: string,
  user: Pick<User, 'id' | 'name' | 'username'>,
  { ids, destination, placement, rowDestination }: LibraryMoveRequest,
): Promise<LibraryMoveResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const row = destination.kind === 'page' && rowDestination;
  const target = destination.kind === 'page' ? destination.pageId : destination.kind === 'teamspace' ? destination.teamId
    : destination.kind === 'database' ? destination.databaseId : null;
  const items = JSON.stringify(ids.map((id) => ({ id, activityId: crypto.randomUUID().replaceAll('-', '') })));
  const targetBinding = row ? JSON.stringify({ ...row, pageId: target }) : target;
  const parameters: MoveParameters = [actorId, workspaceId, row ? 'rowPage' : destination.kind, targetBinding, items, Date.now(), authorName, null];
  if (destination.kind === 'database') return moveIntoDatabase(db, parameters, destination.databaseId, placement);
  const plan = db.prepare(`${moveQuery}
    SELECT fault,(SELECT json_group_array(id) FROM (SELECT id FROM root_moves ORDER BY position)) AS movedIds FROM decision`)
    .bind(...parameters);
  const undoId = row && ids.length === 1 ? crypto.randomUUID() : undefined;
  const statements = [plan];
  if (undoId) statements.push(recordLibraryNestedMove(db, moveQuery, parameters, undoId));
  statements.push(...moveStatements(db, parameters));
  if (destination.kind === 'private') statements.push(...privatizeMovedPages(db, actorId, workspaceId, items));
  const [result, receipt] = await db.batch<MovePlan & { id?: string }>(statements);
  const move = result?.results[0];
  if (!move || move.fault) throw new LibraryMoveError(move?.fault ?? 'invalidTree');
  return { movedIds: JSON.parse(move.movedIds) as string[], ...(undoId && receipt?.results[0]?.id === undoId && { undoId }) };
}

const rowImportConflict = () => new LibraryMoveError('databaseChanged');

async function rowImportMoveGroups(db: D1Database, snapshot: RowImportSnapshot, undo: boolean,
  context: { databaseId: string; actorId: string; workspaceId: string; stamp: number; authorName: string },
) {
  const { databaseId, actorId, workspaceId, stamp, authorName } = context;
  const originsByDestination = new Map<string, { kind: MoveParameters[2]; targetId: string | null; origins: LibraryRowImportOrigin[] }>();
  for (const { origin } of rowImportEntries(snapshot)) {
    const kind = !undo ? 'database' : origin.parentId ? 'page' : origin.scope === 'team' ? 'teamspace' : 'private';
    const targetId = !undo ? databaseId : origin.parentId ?? origin.teamId;
    const key = JSON.stringify([kind, targetId]);
    const group = originsByDestination.get(key);
    if (group) group.origins.push(origin);
    else originsByDestination.set(key, { kind, targetId, origins: [origin] });
  }
  const groups = [...originsByDestination.values()].map(({ kind, targetId, origins }) => {
    const items = JSON.stringify(origins.map(({ id }) => ({ id, activityId: crypto.randomUUID().replaceAll('-', '') })));
    const parameters: MoveParameters = [actorId, workspaceId, kind, targetId, items, stamp, authorName, undo ? databaseId : null];
    return { parameters, origins };
  });
  const targets = await db.batch<LibraryDestinationPlacement>(groups.map(({ parameters }) => prepareLibraryDestination(db, parameters)));
  return groups.map(({ parameters, origins }, index) => {
    const target = targets[index]?.results[0];
    if (!target || (undo ? origins.some((origin) => target.id !== origin.parentId || target.scope !== origin.scope ||
        target.teamId !== origin.teamId || target.createdAt !== origin.parentCreatedAt) :
      (Object.keys(snapshot.destination) as Array<keyof LibraryDestinationPlacement>)
        .some((key) => target[key] !== snapshot.destination[key]))) throw rowImportConflict();
    return { parameters, target, origins };
  });
}

export async function applyLibraryRowImportHistory(
  db: D1Database,
  workspaceId: string,
  user: Pick<User, 'id' | 'name' | 'username'>,
  request: LibraryRowImportHistoryRequest,
): Promise<LibraryMoveResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const { id, version, direction, requestId } = request;
  const undo = direction === 'undo';
  if ((version % 2 === 0) !== undo) throw rowImportConflict();
  const stored = await db.prepare(`SELECT receipt.database_id AS databaseId,receipt.version,
      receipt.last_request_id AS requestId, receipt.snapshot_json AS snapshot,content.content AS raw
    FROM library_row_import_history receipt
    JOIN workspace_members member ON member.workspace_id=receipt.workspace_id AND member.user_id=receipt.actor_id
    JOIN page_content content ON content.page_id=receipt.database_id AND content.type='database'
    WHERE receipt.id=? AND receipt.workspace_id=? AND receipt.actor_id=?`)
    .bind(id, workspaceId, actorId).first<StoredRowImport>();
  if (!stored) throw new LibraryMoveError('notFound');
  const snapshot = JSON.parse(stored.snapshot) as RowImportSnapshot;
  const { destination, gesture, linkedHost, externalReciprocal } = snapshot;
  const databaseId = stored.databaseId;
  const entries = rowImportEntries(snapshot);
  const importedRows = entries.map(({ row }) => row);
  const rowIds = new Set(importedRows.map(({ id }) => id));
  const rowIdsJson = JSON.stringify([...rowIds]);
  const origins = entries.map(({ origin }) => origin);
  const result = { movedIds: origins.map(({ id }) => id), ...(!undo && { rows: entries.map(({ origin, row }) => ({ pageId: origin.id, rowId: row.id })) }),
    rowImportHistory: { id, version: version + 1 } };
  if (stored.version === version + 1 && stored.requestId === requestId) return result;
  if (stored.version !== version || stored.requestId === requestId) throw rowImportConflict();

  const stamp = Date.now();
  const movement = await rowImportMoveGroups(db, snapshot, undo, { databaseId, actorId, workspaceId, stamp, authorName });

  const data = normalizeDatabase(JSON.parse(stored.raw));
  const linked = linkedHost ?
    await readLibraryDatabaseLinkedPlacement(db, actorId, workspaceId, databaseId, gesture.viewId) : undefined;
  if (linkedHost && (!linked || linked.pageId !== linkedHost.id || linked.createdAt !== linkedHost.createdAt)) throw rowImportConflict();
  if (!linked && structureLockedFor(data, actorId)) throw new LibraryMoveError('forbidden');
  const view = linked ? JSON.parse(linked.viewJson) as DbView : data.views.find((candidate) => candidate.id === gesture.viewId);
  const pages = await db.prepare(`SELECT p.id,p.title FROM json_each(?) expected
    JOIN pages_meta p ON p.id=expected.value ->> '$.id' AND p.created_at=expected.value ->> '$.createdAt' AND p.workspace_id=?`)
    .bind(JSON.stringify(origins), workspaceId).all<{ id: string; title: string }>();
  const titles = new Map(pages.results.map(({ id, title }) => [id, title]));
  const next = view && titles.size === entries.length && await restoreRowImport(data, view, snapshot, undo, titles, stamp, actorId);
  if (!next || (undo && data.views.some((candidate) =>
    (linked || candidate.id !== gesture.viewId) && candidate.rowOrder?.some((id) => rowIds.has(id))))) throw rowImportConflict();
  const views = linked ? data.views : data.views.map((candidate) => candidate.id === gesture.viewId ? next.view : candidate);
  const token = crypto.randomUUID();
  const committed = [databaseId, token];
  const restored = normalizeDatabase({ ...data, revision: data.revision + 1, views, rows: next.rows });
  if (!databaseRelationLimitsAllowChanges(data, restored)) throw rowImportConflict();
  const json = JSON.stringify({ ...restored, _commit: token });
  if (new TextEncoder().encode(json).byteLength > 4 * 1024 * 1024) throw new LibraryMoveError('databaseCapacity');
  const externalEdges = libraryExternalImportEdges(databaseId, data, importedRows);
  if (!externalReciprocal && !undo && externalEdges.length) throw new LibraryMoveError('reciprocalImportUnavailable');
  const peerContext = { databaseId, workspaceId, actorId, authorName, stamp, token };
  const peers = externalReciprocal ? await planLibraryExternalBacklinks(db, externalEdges, peerContext,
    { undo, backlinks: externalReciprocal }) : undefined;
  if (typeof peers === 'string') throw new LibraryMoveError(peers);

  const linkedGuard = linked ? libraryDatabaseLinkedPlacementGuard(actorId, workspaceId, databaseId, gesture.viewId, linked) :
    { sql: '', values: [] };
  const propertyMembers = (id: string) => [...new Set(importedRows.flatMap(({ cells }) => {
    const values = cells[id];
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : [];
  }))];
  const relationGuards = undo ? [] : data.schema.properties.flatMap(({ id, relation }) => {
    return relation ? propertyMembers(id).map((value) =>
      libraryDatabaseRelationGuard(actorId, workspaceId, relation.databaseId, value)) : [];
  });
  const people = undo ? [] : data.schema.properties.flatMap(({ id, type }) => type === 'person' ? propertyMembers(id) : []);
  const peopleGuard = people.length ? unavailableDatabasePeople({ id: databaseId, workspaceId, ownerId: destination.ownerId }, people) : null;
  const current = origins.map(({ id, createdAt, sortOrder, ownerId, ...origin }) => ({
    id, createdAt, sortOrder, ownerId, title: titles.get(id),
    parentId: undo ? databaseId : origin.parentId,
    scope: undo ? destination.scope : origin.scope,
    teamId: undo ? destination.teamId : origin.teamId,
  }));
  // The receipt, original page placement and source permissions must still agree inside the write transaction.
  const save = db.prepare(`WITH RECURSIVE ${rowImportImpactSql},request(actor_id) AS (VALUES (?))
    UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)
    WHERE page_id=? AND type='database' AND content=?
      AND EXISTS(SELECT 1 FROM library_row_import_history receipt
        JOIN pages_meta source ON source.id=receipt.database_id CROSS JOIN request
        WHERE receipt.id=? AND receipt.version=? AND receipt.actor_id=request.actor_id AND receipt.workspace_id=?
          AND receipt.impact_json=(SELECT signature FROM undo_impact)
          AND source.type='database' AND source.created_at=? AND source.workspace_id=receipt.workspace_id
          AND NULLIF(source.wrapped_key,'') IS NULL AND NOT ${pageArchiveExistsSql('source.id')}
          AND NOT ${retiredPrimarySourceSql('source.id', 'source.created_at')} AND ${actorRank('source.id')}>=3
          AND NOT EXISTS(SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta page ON page.id=expected.value ->> '$.id'
            WHERE page.id IS NULL OR page.type<>'doc' OR page.created_at IS NOT (expected.value ->> '$.createdAt')
              OR page.workspace_id IS NOT receipt.workspace_id OR page.parent_id IS NOT (expected.value ->> '$.parentId')
              OR page.scope IS NOT (expected.value ->> '$.scope') OR page.team_id IS NOT (expected.value ->> '$.teamId')
              OR page.owner_id IS NOT (expected.value ->> '$.ownerId') OR page.title IS NOT (expected.value ->> '$.title')
              OR (NOT ? AND page.sort_order IS NOT (expected.value ->> '$.sortOrder'))))
      ${linkedGuard.sql}
      ${relationGuards.map(({ sql }) => sql).join(' ')}
      ${peopleGuard ? `AND NOT EXISTS(${peopleGuard.sql})` : ''}
      ${undo ? `AND NOT EXISTS(SELECT 1 FROM linked_database_views other,json_each(other.view_json,'$.rowOrder') ordered
        WHERE other.source_id=? AND other.id IS NOT ? AND ordered.value IN (SELECT value FROM json_each(?)))` : ''}
    RETURNING page_id`)
    .bind(...rowImportImpactBindings(workspaceId, snapshot), actorId, json, stamp, databaseId, stored.raw,
      id, version, workspaceId, destination.createdAt, JSON.stringify(current), Number(undo), ...linkedGuard.values,
      ...relationGuards.flatMap(({ values }) => values), ...(peopleGuard?.values ?? []),
      ...(undo ? [databaseId, linked ? gesture.viewId : null, rowIdsJson] : []));
  const commit = { databaseId, token };
  const landing = movement.flatMap(({ target, origins }) => origins.map(({ id, createdAt }) => ({
    id, createdAt, parentId: target.id, scope: target.scope, teamId: target.teamId,
  })));
  try {
    const [saved] = await db.batch<{ page_id: string }>([
      save,
      ...writeLibraryExternalBacklinks(db, peers?.writes ?? [], peerContext),
      ...(undo ? [db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR NOT EXISTS(SELECT 1 FROM pages_meta other
        JOIN page_content other_body ON other_body.page_id=other.id AND other_body.type='database'
        JOIN json_each(CASE WHEN json_valid(other_body.content) THEN other_body.content ELSE '{}' END,'$.schema.properties') property
        JOIN json_each(CASE WHEN json_valid(other_body.content) THEN other_body.content ELSE '{}' END,'$.rows') related_row
        JOIN json_each(related_row.value,'$.cells') cell ON cell.key=property.value ->> '$.id' AND cell.type='array'
        JOIN json_each(CASE WHEN cell.type='array' THEN cell.value ELSE '[]' END) related
        WHERE other.workspace_id=? AND other.type='database' AND other.id<>?
          AND property.value ->> '$.type'='relation' AND property.value ->> '$.relation.databaseId'=?
          AND related.value IN (SELECT value FROM json_each(?))) THEN 1 ELSE json('row_import_external_reference_conflict') END`)
        .bind(...committed, workspaceId, databaseId, databaseId, rowIdsJson)] : []),
      ...movement.map(({ parameters, target, origins }) => rowPlacementGuard(db, parameters, commit, target, origins)),
      ...(linked ? [
        db.prepare(`UPDATE linked_database_views SET view_json=?
          WHERE id=? AND source_id=? AND page_id=? AND view_json=? AND ${didCommit}`)
          .bind(JSON.stringify(next.view), gesture.viewId, databaseId, linked.pageId, linked.viewJson, ...committed),
        db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR changes()=1 THEN 1 ELSE json('row_import_linked_conflict') END`)
          .bind(...committed),
      ] : []),
      ...movement.flatMap(({ parameters }) => moveStatements(db, parameters, commit)),
      db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR NOT EXISTS(
        SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta page ON page.id=expected.value ->> '$.id'
        WHERE page.id IS NULL OR page.created_at IS NOT (expected.value ->> '$.createdAt') OR page.workspace_id IS NOT ?
          OR page.parent_id IS NOT (expected.value ->> '$.parentId') OR page.scope IS NOT (expected.value ->> '$.scope')
          OR page.team_id IS NOT (expected.value ->> '$.teamId')
      ) THEN 1 ELSE json('row_import_page_conflict') END`)
        .bind(...committed, JSON.stringify(landing), workspaceId),
      ...(undo ? [db.prepare(`UPDATE pages_meta SET sort_order=expected.value ->> '$.sortOrder' FROM json_each(?) expected
        WHERE pages_meta.id=expected.value ->> '$.id' AND pages_meta.created_at=expected.value ->> '$.createdAt' AND ${didCommit}`)
        .bind(JSON.stringify(origins), ...committed)] : []),
      db.prepare(`WITH RECURSIVE ${rowImportImpactSql}
        UPDATE library_row_import_history SET version=version+1,last_request_id=?,impact_json=(SELECT signature FROM undo_impact)
        WHERE id=? AND version=? AND ${didCommit}`)
        .bind(...rowImportImpactBindings(workspaceId, snapshot), requestId, id, version, ...committed),
      db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR changes()=1 THEN 1 ELSE json('row_import_history_conflict') END`)
        .bind(...committed),
      recordWorkspaceActivity(db, { pageId: databaseId, kind: 'databaseEdited', actorId, authorName, createdAt: stamp, requireChange: true }),
      db.prepare(`UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND ${didCommit}`)
        .bind(stamp, databaseId, ...committed),
      recordPageEditor(db, databaseId, actorId, stamp, true),
    ]);
    if (saved?.results[0]?.page_id === databaseId) return result;
  } catch (error) {
    if (!String(error).includes('malformed JSON')) throw error;
  }
  const replay = await db.prepare('SELECT version,last_request_id AS requestId FROM library_row_import_history WHERE id=?')
    .bind(id).first<{ version: number; requestId: string }>();
  if (replay?.version === version + 1 && replay.requestId === requestId) return result;
  throw rowImportConflict();
}
