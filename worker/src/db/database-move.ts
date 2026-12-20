import type { Page, User } from '../types';
import { getPage, rowToPage } from './pages';
import { pagePermission, pagePermissionRankQuery, permissionRank } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import { ownedDatabaseSourceHost } from './database-owned-sources';

export class DatabaseMoveError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 409) {
    super(message);
  }
}

const documentJson = "CASE WHEN json_valid(host.content) THEN host.content ELSE '[]' END";
const inlinePlacement = `EXISTS(SELECT 1 FROM linked_database_views placement
  JOIN page_content host ON host.page_id=placement.page_id AND host.type='doc'
  JOIN json_tree(${documentJson}) block ON block.type='object'
  WHERE placement.id=source.id AND placement.source_id=source.id AND placement.page_id=source.parent_id
    AND json_extract(${documentJson}, block.fullkey||'.type')='linkedDatabase'
    AND json_extract(${documentJson}, block.fullkey||'.props.linkedViewId')=placement.id
    AND json_extract(${documentJson}, block.fullkey||'.props.linkedDisplay') IS NOT 'page')`;

const destinationAncestry = `ancestors(id,parent_id) AS (
  SELECT id,parent_id FROM pages_meta WHERE id=(SELECT parent_id FROM request)
  UNION SELECT p.id,p.parent_id FROM pages_meta p JOIN ancestors a ON p.id=a.parent_id
)`;
const validAncestry = `EXISTS(SELECT 1 FROM ancestors WHERE parent_id IS NULL)
  AND NOT EXISTS(SELECT 1 FROM ancestors WHERE id=source.id)`;

const allowedRoot = `((source.scope='personal' AND source.owner_id=(SELECT actor_id FROM request)) OR
  (source.scope='team' AND EXISTS(SELECT 1 FROM team_members
    WHERE team_id=source.team_id AND user_id=(SELECT actor_id FROM request)) AND
    (source.workspace_id IS NULL OR EXISTS(SELECT 1 FROM workspace_members
      WHERE workspace_id=source.workspace_id AND user_id=(SELECT actor_id FROM request)))))`;

const matchingScope = (target: string) => `${target}.workspace_id IS source.workspace_id AND ${target}.scope=source.scope
  AND (CASE WHEN source.scope='team' THEN ${target}.team_id IS source.team_id ELSE ${target}.owner_id IS source.owner_id END)`;

const requestActor = '(SELECT actor_id FROM request)';

export async function moveDatabase(
  db: D1Database, page: Page, parentId: string | null, actor: User, workspaceId?: string, order?: number,
): Promise<Page> {
  if (page.type !== 'database' || page.wrappedKey || (workspaceId && page.workspaceId !== workspaceId))
    throw new DatabaseMoveError('errors.forbidden', 403);
  if (order !== undefined && (!Number.isSafeInteger(order) || order < 0))
    throw new DatabaseMoveError('databaseMove.invalidOrder', 400);
  const reparent = page.parentId !== parentId;
  if (reparent && await ownedDatabaseSourceHost(db, page.id))
    throw new DatabaseMoveError('databaseMove.ownedSource', 409);
  const requiredSourcePermission = permissionRank(reparent || order === undefined ? 'full' : 'edit');
  if (permissionRank(await pagePermission(db, actor.id, page, false)) < requiredSourcePermission)
    throw new DatabaseMoveError('errors.forbidden', 403);
  if (!reparent && order === undefined) return page;

  const oldParent = reparent && page.parentId ? await getPage(db, page.parentId) : null;
  if (reparent && page.parentId) {
    if (!oldParent || permissionRank(await pagePermission(db, actor.id, oldParent, false)) < permissionRank('edit'))
      throw new DatabaseMoveError('databaseMove.currentParentReadOnly', 403);
    if (await db.prepare(`SELECT 1 FROM pages_meta source WHERE source.id=? AND ${inlinePlacement}`).bind(page.id).first())
      throw new DatabaseMoveError('databaseMove.inline', 409);
  }

  const target = parentId === null ? null : await getPage(db, parentId);
  if (parentId !== null) {
    if (!target || target.id === page.id || target.type !== 'doc' || target.wrappedKey ||
        target.workspaceId !== page.workspaceId || target.scope !== page.scope ||
        (page.scope === 'team' ? target.teamId !== page.teamId : target.ownerId !== page.ownerId))
      throw new DatabaseMoveError('databaseMove.invalidScope', 400);
    if (permissionRank(await pagePermission(db, actor.id, target, false)) < permissionRank('edit'))
      throw new DatabaseMoveError('databaseMove.destinationReadOnly', 403);
    if (!(await db.prepare(`WITH RECURSIVE request(parent_id,actor_id) AS (VALUES (?,?)), ${destinationAncestry}
      SELECT 1 FROM pages_meta source WHERE source.id=? AND ${validAncestry}`).bind(parentId, actor.id, page.id).first()))
      throw new DatabaseMoveError('api.invalidParentMove', 400);
  } else if (reparent && !(await db.prepare(`WITH request(parent_id,actor_id) AS (VALUES (NULL,?))
    SELECT 1 FROM pages_meta source WHERE source.id=? AND ${allowedRoot}`).bind(actor.id, page.id).first())) {
    throw new DatabaseMoveError('databaseMove.rootDenied', 403);
  }

  const destinationGuard = target ? `AND ${validAncestry} AND EXISTS(SELECT 1 FROM pages_meta target
    WHERE target.id=(SELECT parent_id FROM request) AND target.created_at=?
      AND target.type='doc' AND NULLIF(target.wrapped_key,'') IS NULL AND ${matchingScope('target')}
      AND (${pagePermissionRankQuery(false, 'target.id', requestActor)})>=${permissionRank('edit')})`
    : reparent ? `AND ${allowedRoot}` : '';
  const currentParentGuard = oldParent ? `AND EXISTS(SELECT 1 FROM pages_meta current_parent
    WHERE current_parent.id=source.parent_id AND current_parent.created_at=?
      AND (${pagePermissionRankQuery(false, 'current_parent.id', requestActor)})>=${permissionRank('edit')})` : '';
  const stamp = Date.now();
  const move = db.prepare(`WITH RECURSIVE request(parent_id,actor_id) AS (VALUES (?,?)), ${destinationAncestry}
    UPDATE pages_meta AS source SET parent_id=(SELECT parent_id FROM request), sort_order=COALESCE(?, (
      SELECT COALESCE(MAX(sibling.sort_order),-1)+1 FROM pages_meta sibling
      WHERE sibling.parent_id IS (SELECT parent_id FROM request) AND ${matchingScope('sibling')}
    )),updated_at=MAX(updated_at,?)
    WHERE source.id=? AND source.created_at=? AND source.parent_id IS ? AND source.sort_order IS ?
      AND source.workspace_id IS ? AND source.scope=? AND source.owner_id IS ? AND source.team_id IS ?
      AND source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL
      AND (${pagePermissionRankQuery(false, 'source.id', requestActor)})>=?
      ${destinationGuard} ${currentParentGuard} ${reparent ? `AND NOT ${inlinePlacement}
        AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=source.id)` : ''}`)
    .bind(parentId, actor.id, order ?? null, stamp, page.id, page.createdAt, page.parentId, page.order,
      page.workspaceId ?? null, page.scope, page.ownerId, page.teamId, requiredSourcePermission,
      ...(target ? [target.createdAt] : []), ...(oldParent ? [oldParent.createdAt] : []));
  const statements = [move, db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_move_conflict') END")];
  if (reparent || page.order !== order) statements.push(recordWorkspaceActivity(db, {
    ...workspaceActivityActor(actor), pageId: page.id, kind: 'pageMoved', createdAt: stamp,
  }));
  if (order !== undefined) statements.push(db.prepare(`WITH siblings AS MATERIALIZED (
      SELECT sibling.id, ROW_NUMBER() OVER (ORDER BY sibling.sort_order,sibling.created_at,sibling.id)-1 AS position
      FROM pages_meta sibling CROSS JOIN pages_meta source
      WHERE source.id=? AND sibling.id<>source.id AND sibling.parent_id IS source.parent_id AND ${matchingScope('sibling')}
    ) UPDATE pages_meta SET sort_order=CASE WHEN id=? THEN MIN(?,(SELECT COUNT(*) FROM siblings))
      ELSE (SELECT position+(position>=?) FROM siblings WHERE siblings.id=pages_meta.id) END
    WHERE id=? OR id IN(SELECT id FROM siblings)`)
    .bind(page.id, page.id, order, order, page.id));
  statements.push(db.prepare('SELECT * FROM pages_meta WHERE id=?').bind(page.id));
  try {
    const result = await db.batch<Parameters<typeof rowToPage>[0]>(statements);
    return rowToPage(result.at(-1)!.results[0]!);
  } catch (error) {
    if (String(error).includes('malformed JSON'))
      throw new DatabaseMoveError('databaseMove.conflict', 409);
    throw error;
  }
}
