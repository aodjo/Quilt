import {
  MAX_LIBRARY_MOVE_PAGES,
  type LibraryDatabaseDropGroup,
  type LibraryDatabasePlacement,
  type LibraryMoveRequest,
  type LibraryMoveResult,
  type LibraryMovedRow,
} from '../lib/library-move-types';
import { normalizeDatabase, structureLockedFor } from '../lib/database';
import { getGroupProperty } from '../lib/database-grouping';
import { validDatabaseDay } from '../lib/database-date';
import type { DbData, DbRow, DbView } from '../lib/database-types';
import type { User } from '../types';
import { pageArchiveExistsSql } from './page-archives';
import { retiredPrimarySourceSql } from './database-owned-sources';
import { pagePermissionRankQuery } from './permissions';
import { recordPageEditor } from './page-editors';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import {
  libraryDatabaseLinkedPlacementGuard, libraryDatabaseRelationGuard, planLibraryDatabasePlacement,
  readLibraryDatabaseLinkedPlacement, readLibraryDatabaseRelationMembers,
} from './library-database-placement';
import { databaseGroupingPeople, unavailableDatabasePeople } from './database-people';
import { recordPersonAssignments } from './inbox';
import { recordLibraryNestedMove } from './library-nested-move-history';

type MoveFault = 'forbidden' | 'notFound' | 'destinationUnavailable' | 'invalidTree' | 'protected' | 'ownership' | 'databaseChanged' | 'databaseCapacity';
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
// The materialized update set keeps its original ancestry while moving roots.
const moveQuery = `WITH RECURSIVE
  request(actor_id,workspace_id,kind,target_id,ids,stamp,actor_name,row_source_id) AS (VALUES (?,?,?,?,?,?,?,?)),
  wanted AS (SELECT CAST(item.key AS INTEGER) AS position,item.value ->> '$.id' AS id,
    item.value ->> '$.activityId' AS activity_id FROM request,json_each(request.ids) item),
  selected AS MATERIALIZED (
    SELECT page.*,wanted.position,wanted.activity_id FROM wanted JOIN pages_meta page ON page.id=wanted.id
    CROSS JOIN request WHERE page.workspace_id=request.workspace_id AND page.scope IN ('personal','team')
      AND ${actorRank('page.id')}>=1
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
        AND CASE WHEN request.kind='rowPage' THEN (${isRowDestination}) ELSE grandparent.type IS NOT 'database' END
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
  decision AS MATERIALIZED (
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM workspace_members member
        WHERE member.workspace_id=request.workspace_id AND member.user_id=request.actor_id) THEN 'forbidden'
      WHEN (SELECT COUNT(*) FROM selected)<>(SELECT COUNT(*) FROM wanted) THEN 'notFound'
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
      WHEN EXISTS (SELECT 1 FROM subtree branch JOIN pages_meta page ON page.id=branch.id
        JOIN root_moves root ON root.id=branch.root_id
        WHERE root.next_scope='personal' AND page.owner_id IS NOT request.actor_id) THEN 'ownership'
      WHEN EXISTS (SELECT 1 FROM subtree branch JOIN pages_meta page ON page.id=branch.id
        JOIN root_moves root ON root.id=branch.root_id
        WHERE root.changes_scope AND (
          NULLIF(page.wrapped_key,'') IS NOT NULL OR page.scope IS NOT root.scope OR page.team_id IS NOT root.team_id
          OR (root.scope='personal' AND page.owner_id IS NOT root.owner_id))) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM subtree branch JOIN root_moves root ON root.id=branch.root_id
        JOIN pages_meta child ON child.parent_id=branch.id WHERE child.workspace_id IS NOT request.workspace_id) THEN 'invalidTree'
    END AS fault FROM request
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
    WHERE (branch.id=root.id OR root.changes_scope) AND (SELECT fault FROM decision) IS NULL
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
    FROM root_moves root CROSS JOIN request WHERE (SELECT fault FROM decision) IS NULL ${guard}`)
    .bind(...parameters, ...bindings);
  const update = db.prepare(`${moveQuery}
    UPDATE pages_meta AS page SET parent_id=next.next_parent_id,scope=next.next_scope,team_id=next.next_team_id,
      sort_order=next.next_position,updated_at=MAX(page.updated_at,(SELECT stamp FROM request))
    FROM updates next WHERE page.id=next.id ${guard}`)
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

export function readLibraryDestination(db: D1Database, parameters: MoveParameters) {
  return db.prepare(`${moveQuery} ${destinationPlacement}`).bind(...parameters).first<LibraryDestinationPlacement>();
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
  scope: string;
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
        'parentId',source.parent_id,'scope',source.scope,'teamId',source.team_id,'ownerId',source.owner_id,'creatorId',creator.user_id))
        FROM (SELECT * FROM roots ORDER BY position) source
        LEFT JOIN page_creators creator ON creator.page_id=source.id AND creator.page_created_at=source.created_at) AS roots,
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
  for (let attempt = 0; attempt < 8; attempt++) {
    const plan = await db.prepare(`${databaseMoveQuery}
      SELECT plan.*,content.content AS raw FROM database_move_plan plan
      LEFT JOIN page_content content ON plan.fault IS NULL AND content.page_id=? AND content.type='database'`)
      .bind(...parameters, databaseId).first<DatabaseMovePlan>();
    if (!plan || plan.fault) throw new LibraryMoveError(plan?.fault ?? 'invalidTree');
    if (!plan.target || !plan.raw) throw new LibraryMoveError('databaseChanged');
    const { title, ...placement } = JSON.parse(plan.target) as {
      generation: number; title: string; scope: string; teamId: string | null; ownerId: string | null; parentId: string | null;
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
      if (!positioned) throw new LibraryMoveError('databaseChanged');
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
      for (const { databaseId: relatedId, propertyId, rowId } of positioned.groups.flatMap(({ related }) => related ?? [])) {
        groupGuards.push(libraryDatabaseRelationGuard(actorId, workspaceId, relatedId, rowId));
        // A relation to this data source uses the same property on both rows.
        if (relatedId === databaseId) {
          const incomingIds = appended.map(({ id }) => id);
          rows = rows.map((row) => {
            if (row.id !== rowId) return row;
            const existing = row.cells[propertyId];
            const values = Array.isArray(existing) ? existing : [];
            return { ...row, cells: { ...row.cells, [propertyId]: [...new Set([...values, ...incomingIds])] },
              updatedAt: new Date(Math.max(Date.parse(row.updatedAt), stamp)).toISOString(), updatedBy: actorId };
          });
        }
      }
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
    let serialized: string;
    try {
      const next = normalizeDatabase({
        ...data, title, revision: data.revision + 1, rows, views,
      });
      serialized = JSON.stringify({ ...next, _commit: token });
    } catch {
      throw new LibraryMoveError('databaseCapacity');
    }
    if (new TextEncoder().encode(serialized).byteLength > 4 * 1024 * 1024)
      throw new LibraryMoveError('databaseCapacity');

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
        ...moveStatements(db, parameters, { databaseId, token }),
        db.prepare(`SELECT CASE WHEN NOT (${didCommit}) OR changes()=? THEN 1 ELSE json('library_database_move_conflict') END`)
          .bind(...committed, plan.updates),
        ...(assignmentWrite ? [assignmentWrite] : []),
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
      if (write?.results[0]?.page_id === databaseId) return { movedIds, rows: placements };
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
