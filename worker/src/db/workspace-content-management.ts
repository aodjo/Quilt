import type {
  WorkspaceContentAccess, WorkspaceContentManagementChange, WorkspaceContentManagementDetail,
  WorkspaceContentManagementStatus, WorkspaceContentPermission,
} from '../lib/workspace-content-types';
import { permissionRank } from './permissions';
import { trashWindowSql } from './trash-retention';
import { parseJsonArray } from './util';
import { archiveMeta, workspaceTrashOriginalSql, workspaceTrashOwnerSql, type WorkspaceTrashActor } from './workspace-trash-access';
import { recordWorkspaceActivity } from './workspace-activity';

type ConflictReason = 'stale' | 'protected' | 'ownerImmutable' | 'invalidRecipient';

export class WorkspaceContentManagementConflict extends Error {
  constructor(readonly reason: ConflictReason) {
    super(reason);
  }
}

const metadata = archiveMeta('t');
const archived = (field: string) => `json_extract(${metadata},'$.${field}')`;
const otherGeneration = (page: string, generation: string, workspace: string) => `EXISTS(
  SELECT 1 FROM trash_meta archived WHERE archived.page_id=${page} AND (
    json_extract(${archiveMeta('archived')},'$.createdAt') IS NOT ${generation}
    OR archived.retention_workspace_id IS NOT ${workspace}
  )
)`;

// Grants are keyed by page ID. With ambiguous generations it is unsafe to
// expose or modify an ACL, even if the requested record is in this workspace.
function targetSql(status: WorkspaceContentManagementStatus) {
  if (status === 'active') return `SELECT p.id AS pageId,p.title,p.created_at AS generation,p.workspace_id AS workspaceId,
      p.owner_id AS ownerId,p.parent_id AS parentId,p.team_id AS teamId,p.scope,
      NULLIF(p.wrapped_key,'') IS NOT NULL AS protected
    FROM pages_meta p WHERE p.id=? AND p.workspace_id=? AND p.scope IN ('personal','team')
      AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=p.workspace_id AND m.user_id=? AND m.role='owner')
      AND NOT ${otherGeneration('p.id', 'p.created_at', 'p.workspace_id')}`;
  return `SELECT t.page_id AS pageId,${archived('title')} AS title,${archived('createdAt')} AS generation,
      t.retention_workspace_id AS workspaceId,${archived('ownerId')} AS ownerId,
      CASE WHEN ${workspaceTrashOriginalSql('t')} THEN ${archived('parentId')} END AS parentId,
      ${archived('teamId')} AS teamId,${archived('scope')} AS scope,
      NULLIF(${archived('wrappedKey')},'') IS NOT NULL AS protected
    FROM trash_meta t WHERE t.trash_id=? AND ${workspaceTrashOwnerSql('t')}
      AND typeof(${archived('createdAt')})='integer' AND ${archived('scope')} IN ('personal','team')
      AND ${trashWindowSql('t.visible_until', 'visible')}
      AND NOT EXISTS(SELECT 1 FROM pages_meta live WHERE live.id=t.page_id)
      AND NOT ${otherGeneration('t.page_id', archived('createdAt'), 't.retention_workspace_id')}`;
}

const requestValues = (recordId: string, actor: WorkspaceTrashActor) => [recordId, actor.workspaceId, actor.actorId];
const personName = (alias: string) => `COALESCE(NULLIF(trim(${alias}.name),''),${alias}.username)`;
const defaultGeneralAccess = (alias: string) => `CASE WHEN ${alias}.scope='team' AND NOT EXISTS(
  SELECT 1 FROM pages_meta p WHERE p.id=${alias}.parentId AND p.workspace_id=${alias}.workspaceId
    AND p.scope='team' AND p.team_id IS ${alias}.teamId) THEN 'team' ELSE 'restricted' END`;

type PersonGrant = [id: string, name: string, permission: WorkspaceContentPermission, inherited: 0 | 1];
type GeneralGrant = [access: WorkspaceContentAccess, permission: WorkspaceContentPermission];

export async function readWorkspaceContentManagement(
  db: D1Database, actor: WorkspaceTrashActor, status: WorkspaceContentManagementStatus, recordId: string,
): Promise<WorkspaceContentManagementDetail | null> {
  const row = await db.prepare(`WITH RECURSIVE target AS (${targetSql(status)}),
    ancestor(pageId,parentId,workspaceId,ownerId,teamId,scope) AS (
      SELECT parent.id,parent.parent_id,parent.workspace_id,parent.owner_id,parent.team_id,parent.scope
      FROM pages_meta parent JOIN target t ON parent.id=t.parentId AND parent.workspace_id=t.workspaceId AND parent.id<>t.pageId
      WHERE parent.scope IN ('personal','team')
      UNION
      SELECT parent.id,parent.parent_id,parent.workspace_id,parent.owner_id,parent.team_id,parent.scope
      FROM pages_meta parent JOIN ancestor child ON parent.id=child.parentId AND parent.workspace_id=child.workspaceId
      WHERE parent.id<>(SELECT pageId FROM target) AND parent.scope IN ('personal','team')
    ), peopleGrants(userId,permission,inherited) AS (
      SELECT ownerId,'full',0 FROM target
      UNION ALL SELECT grant.user_id,grant.permission,0 FROM target t JOIN page_permissions grant ON grant.page_id=t.pageId
      UNION ALL SELECT ownerId,'full',1 FROM ancestor
      UNION ALL SELECT grant.user_id,grant.permission,1 FROM ancestor a JOIN page_permissions grant ON grant.page_id=a.pageId
    )
    SELECT t.pageId,t.generation,t.ownerId,t.protected,CASE WHEN t.protected THEN '' ELSE COALESCE(t.title,'') END AS title,
      CASE WHEN t.protected AND settings.general_access='link' THEN 'restricted'
        ELSE COALESCE(settings.general_access, (${defaultGeneralAccess('t')})) END AS generalAccess,
      COALESCE(settings.permission, CASE WHEN (${defaultGeneralAccess('t')})='team' THEN 'edit' ELSE 'view' END) AS permission,
      CASE WHEN NULLIF(parent.wrapped_key,'') IS NULL THEN parent.title END AS parentTitle,
      EXISTS(SELECT 1 FROM published_pages site WHERE site.page_id=t.pageId) AS published,
      (SELECT json_group_array(json_array(u.id,${personName('u')},g.permission,g.inherited))
        FROM peopleGrants g JOIN users u ON u.id=g.userId) AS people,
      (SELECT json_group_array(json_array(u.id,${personName('u')}))
        FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=t.workspaceId) AS members,
      (SELECT json_group_array(json_array(COALESCE(s.general_access, (${defaultGeneralAccess('a')})),
          COALESCE(s.permission, CASE WHEN (${defaultGeneralAccess('a')})='team' THEN 'edit' ELSE 'view' END)))
        FROM ancestor a LEFT JOIN page_access_settings s ON s.page_id=a.pageId
        WHERE NOT(t.protected AND s.general_access IS 'link')) AS inheritedAccess
    FROM target t LEFT JOIN page_access_settings settings ON settings.page_id=t.pageId
    LEFT JOIN pages_meta parent ON parent.id=t.parentId AND parent.workspace_id=t.workspaceId`)
    .bind(...requestValues(recordId, actor)).first<{
      pageId: string; generation: number; ownerId: string | null; title: string; protected: number;
      generalAccess: WorkspaceContentAccess; permission: WorkspaceContentPermission; parentTitle: string | null;
      published: number; people: string; members: string; inheritedAccess: string;
    }>();
  if (!row) return null;

  const direct = new Map<string, WorkspaceContentManagementDetail['people'][number]>();
  const inherited = new Map<string, WorkspaceContentManagementDetail['people'][number]>();
  for (const [id, name, permission, isInherited] of parseJsonArray<PersonGrant>(row.people)) {
    const grants = isInherited ? inherited : direct;
    if (permissionRank(permission) > permissionRank(grants.get(id)?.permission ?? null)) grants.set(id, { id, name, permission });
  }
  for (const [id, grant] of inherited) {
    const own = direct.get(id);
    if (own) own.inheritedPermission = grant.permission;
    else direct.set(id, { ...grant, inherited: true });
  }
  const inheritedAccess = new Map<WorkspaceContentAccess, WorkspaceContentPermission>();
  for (const [access, permission] of parseJsonArray<GeneralGrant>(row.inheritedAccess))
    if (access !== 'restricted' && permissionRank(permission) > permissionRank(inheritedAccess.get(access) ?? null))
      inheritedAccess.set(access, permission);
  const members = parseJsonArray<[string, string]>(row.members).map(([id, name]) => ({ id, name }));
  const byName = (left: { name: string; id: string }, right: { name: string; id: string }) =>
    left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
  return {
    pageId: row.pageId, generation: row.generation, title: row.title, protected: !!row.protected,
    generalAccess: row.generalAccess, permission: row.permission, published: !!row.published,
    ...(row.ownerId && { ownerId: row.ownerId }), ...(row.parentTitle && { parentTitle: row.parentTitle }),
    people: [...direct.values()].sort((a, b) => Number(b.id === row.ownerId) - Number(a.id === row.ownerId) || byName(a, b)),
    members: members.sort(byName),
    ...(inheritedAccess.size && { inheritedAccess: [...inheritedAccess].map(([access, permission]) => ({ access, permission })) }),
  };
}

const recipientEligibility = (actor: string) => `EXISTS(SELECT 1 FROM users u WHERE u.id=${actor} AND (
  EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=t.workspaceId AND m.user_id=u.id)
  OR EXISTS(SELECT 1 FROM page_permissions grant WHERE grant.page_id=t.pageId AND grant.user_id=u.id)
))`;

export async function mutateWorkspaceContentManagement(
  db: D1Database, actor: WorkspaceTrashActor, status: WorkspaceContentManagementStatus, recordId: string,
  change: WorkspaceContentManagementChange, expectedGeneration?: number,
): Promise<WorkspaceContentManagementDetail | null> {
  const values = requestValues(recordId, actor);
  const source = `WITH candidate AS (${targetSql(status)})`;
  const write = `${source}, target AS (SELECT * FROM candidate WHERE (? IS NULL OR generation=?))`;
  const args = [...values, expectedGeneration ?? null, expectedGeneration ?? null];
  const check = db.prepare(`${source} SELECT t.generation,t.ownerId,t.protected,
    ${recipientEligibility('?')} AS eligible FROM candidate t`)
    .bind(...values, change.kind === 'grant' ? change.userId : null);

  const grants = 'SELECT pageId FROM target';
  let action: D1PreparedStatement;
  switch (change.kind) {
    case 'general':
      action = db.prepare(`${write} INSERT INTO page_access_settings(page_id,general_access,permission)
        SELECT pageId,?,? FROM target WHERE NOT protected OR ?='restricted'
        ON CONFLICT(page_id) DO UPDATE SET general_access=excluded.general_access,permission=excluded.permission
        WHERE general_access<>excluded.general_access OR permission<>excluded.permission`)
        .bind(...args, change.access, change.permission, change.access);
      break;
    case 'grant':
      action = db.prepare(`${write} INSERT INTO page_permissions(page_id,user_id,permission,granted_by,created_at)
        SELECT t.pageId,?,?,?,? FROM target t WHERE NOT t.protected AND ? IS NOT t.ownerId AND ${recipientEligibility('?')}
        ON CONFLICT(page_id,user_id) DO UPDATE SET permission=excluded.permission,granted_by=excluded.granted_by
        WHERE permission<>excluded.permission`)
        .bind(...args, change.userId, change.permission, actor.actorId, Date.now(), change.userId, change.userId);
      break;
    case 'revoke':
      action = db.prepare(`${write} DELETE FROM page_permissions WHERE user_id=?
        AND page_id IN (${grants} WHERE ? IS NOT ownerId)`)
        .bind(...args, change.userId, change.userId);
      break;
    case 'unpublish':
      action = db.prepare(`${write} DELETE FROM published_pages WHERE page_id IN (${grants})`).bind(...args);
      break;
  }
  const statements = [check, action];
  if (status === 'active') {
    const user = await db.prepare('SELECT name,username FROM users WHERE id=?').bind(actor.actorId)
      .first<{ name: string; username: string }>();
    if (user) statements.push(recordWorkspaceActivity(db, {
      pageId: recordId, actorId: actor.actorId, authorName: user.name || user.username,
      kind: 'pageSharingChanged', requireChange: true,
    }));
  }
  if (change.kind === 'unpublish') statements.push(db.prepare(
    `${write} DELETE FROM public_asset_grants WHERE page_id IN (${grants})`,
  ).bind(...args));
  const [checked] = await db.batch<{
    generation: number; ownerId: string | null; protected: number; eligible: number;
  }>(statements);
  const state = checked?.results[0];
  if (!state) return null;
  if (expectedGeneration !== undefined && state.generation !== expectedGeneration)
    throw new WorkspaceContentManagementConflict('stale');
  if (state.protected && (change.kind === 'grant' || (change.kind === 'general' && change.access !== 'restricted')))
    throw new WorkspaceContentManagementConflict('protected');
  if ((change.kind === 'grant' || change.kind === 'revoke') && state.ownerId === change.userId)
    throw new WorkspaceContentManagementConflict('ownerImmutable');
  if (change.kind === 'grant' && !state.eligible)
    throw new WorkspaceContentManagementConflict('invalidRecipient');
  const detail = await readWorkspaceContentManagement(db, actor, status, recordId);
  return detail?.generation === state.generation ? detail : null;
}
