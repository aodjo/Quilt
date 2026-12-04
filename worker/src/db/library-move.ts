import {
  MAX_LIBRARY_MOVE_PAGES,
  type LibraryMoveRequest,
  type LibraryMoveResult,
} from '../lib/library-move-types';
import type { User } from '../types';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';
import { workspaceActivityActor } from './workspace-activity';

type MoveFault = 'forbidden' | 'notFound' | 'destinationUnavailable' | 'invalidTree' | 'protected' | 'ownership';
interface MovePlan { fault: MoveFault | null; movedIds: string }

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export function parseLibraryMove(value: unknown): LibraryMoveRequest | null {
  if (!isObject(value)) return null;
  const { ids, destination } = value;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_LIBRARY_MOVE_PAGES || !ids.every(isId) || !isObject(destination))
    return null;
  const uniqueIds = [...new Set(ids)];
  if (destination.kind === 'private') return { ids: uniqueIds, destination: { kind: 'private' } };
  if (destination.kind === 'teamspace' && isId(destination.teamId))
    return { ids: uniqueIds, destination: { kind: 'teamspace', teamId: destination.teamId } };
  if (destination.kind === 'page' && isId(destination.pageId))
    return { ids: uniqueIds, destination: { kind: 'page', pageId: destination.pageId } };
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

// Every leg of the SQL batch evaluates the same policy in one transaction.
// The materialized update set keeps its original ancestry while moving roots.
const moveQuery = `WITH RECURSIVE
  request(actor_id,workspace_id,kind,target_id,ids,stamp,actor_name) AS (VALUES (?,?,?,?,?,?,?)),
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
      WHERE request.kind='page' AND parent.id=request.target_id AND parent.workspace_id=request.workspace_id
        AND parent.type='doc' AND NULLIF(parent.wrapped_key,'') IS NULL AND grandparent.type IS NOT 'database'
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
        WHERE ${actorRank('root.id')}<4 OR (root.parent_id IS NOT NULL AND (
          parent.id IS NULL OR parent.workspace_id IS NOT request.workspace_id OR ${actorRank('parent.id')}<3))) THEN 'forbidden'
      WHEN EXISTS (SELECT 1 FROM root_moves root LEFT JOIN pages_meta parent ON parent.id=root.parent_id WHERE
        parent.type='database' OR ${pageArchiveExistsSql('root.id')} OR (root.type='database' AND ${hasInlinePlacement})) THEN 'protected'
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

export async function moveLibraryPages(
  db: D1Database,
  workspaceId: string,
  user: Pick<User, 'id' | 'name' | 'username'>,
  { ids, destination }: LibraryMoveRequest,
): Promise<LibraryMoveResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const target = destination.kind === 'page' ? destination.pageId : destination.kind === 'teamspace' ? destination.teamId : null;
  const items = JSON.stringify(ids.map((id) => ({ id, activityId: crypto.randomUUID().replaceAll('-', '') })));
  const parameters = [actorId, workspaceId, destination.kind, target, items, Date.now(), authorName];
  const plan = db.prepare(`${moveQuery}
    SELECT fault,(SELECT json_group_array(id) FROM (SELECT id FROM root_moves ORDER BY position)) AS movedIds FROM decision`)
    .bind(...parameters);
  const activity = db.prepare(`${moveQuery}
    INSERT INTO workspace_activity(id,workspace_id,page_id,kind,actor_id,author_name,created_at)
    SELECT root.activity_id,request.workspace_id,root.id,'pageMoved',request.actor_id,request.actor_name,request.stamp
    FROM root_moves root CROSS JOIN request WHERE (SELECT fault FROM decision) IS NULL`)
    .bind(...parameters);
  const update = db.prepare(`${moveQuery}
    UPDATE pages_meta AS page SET parent_id=next.next_parent_id,scope=next.next_scope,team_id=next.next_team_id,
      sort_order=next.next_position,updated_at=MAX(page.updated_at,(SELECT stamp FROM request))
    FROM updates next WHERE page.id=next.id`)
    .bind(...parameters);
  const statements = [plan, activity, update];
  if (destination.kind === 'private') statements.push(
    db.prepare(`${privatizedSubtree} DELETE FROM page_permissions WHERE page_id IN (SELECT id FROM privatized)
      AND user_id<>(SELECT actor_id FROM private_request)`).bind(actorId, workspaceId, items),
    db.prepare(`${privatizedSubtree} DELETE FROM page_shares WHERE page_id IN (SELECT id FROM privatized)
      AND user_id<>(SELECT actor_id FROM private_request)`).bind(actorId, workspaceId, items),
    db.prepare(`${privatizedSubtree} UPDATE page_access_settings SET general_access='restricted',permission='view'
      WHERE page_id IN (SELECT id FROM privatized) AND general_access<>'restricted'`).bind(actorId, workspaceId, items),
  );
  const [result] = await db.batch<MovePlan>(statements);
  const move = result?.results[0];
  if (!move || move.fault) throw new LibraryMoveError(move?.fault ?? 'invalidTree');
  return { movedIds: JSON.parse(move.movedIds) as string[] };
}
