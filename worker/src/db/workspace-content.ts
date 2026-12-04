import type {
  WorkspaceContentAccess, WorkspaceContentItem, WorkspaceContentPermission, WorkspaceContentPermissions,
  WorkspaceContentResults, WorkspaceContentStatus,
} from '../lib/workspace-content-types';
import { permissionRank } from './permissions';
import { trashWindowSql } from './trash-retention';
import { parseJsonArray } from './util';
import { archiveMeta, workspaceTrashOriginalSql, workspaceTrashOwnerSql, workspaceTrashPrivateSql, type WorkspaceTrashActor } from './workspace-trash-access';

const pageSize = 50;
const meta = archiveMeta('t');
const field = (key: string) => `json_extract(${meta},'$.${key}')`;
const protectedPage = `NULLIF(${field('wrappedKey')},'') IS NOT NULL`;
const title = `CASE WHEN ${protectedPage} THEN '' ELSE COALESCE(${field('title')},'') END`;

export function readWorkspaceContentCursor(value: string): [number, string] | null {
  if (value.length > 150) return null;
  try {
    const cursor = JSON.parse(value) as unknown;
    return Array.isArray(cursor) && cursor.length === 2 && Number.isSafeInteger(cursor[0]) &&
      typeof cursor[1] === 'string' && cursor[1].length > 0 && cursor[1].length <= 100 ? [cursor[0], cursor[1]] : null;
  } catch {
    return null;
  }
}

export async function searchWorkspaceContent(db: D1Database, actor: WorkspaceTrashActor,
  status: WorkspaceContentStatus, query: string, cursor: [number, string] | null,
): Promise<WorkspaceContentResults> {
  const window = status === 'trash' ? 'visible' : 'expired';
  const deadline = status === 'trash' ? 't.visible_until' : 't.recover_until';
  const terms = query.trim().split(/\s+/u).filter(Boolean).slice(0, 12);
  const matches = terms.map(() => `AND instr(lower(${title}), lower(?)) > 0`).join(' ');
  const { results } = await db.prepare(`SELECT t.trash_id AS trashId,t.page_id AS pageId,${title} AS title,
    CASE WHEN ${field('type')}='database' THEN 'database' ELSE 'doc' END AS type,
    CASE WHEN ${field('scope')} IN ('personal','team') THEN ${field('scope')} END AS scope,
    ${protectedPage} AS protected, t.deleted_at AS deletedAt,${deadline} AS expiresAt,
    COALESCE(NULLIF(owner.name,''),owner.username) AS ownerName,
    CASE WHEN COALESCE(parent.wrapped_key,'')='' AND (${workspaceTrashOriginalSql('t')}) THEN parent.title END AS parentTitle
    FROM trash_meta t LEFT JOIN users owner ON owner.id=${field('ownerId')}
    LEFT JOIN pages_meta parent ON parent.id=${field('parentId')} AND parent.workspace_id=t.retention_workspace_id
    WHERE ${workspaceTrashOwnerSql('t')}
    AND ${trashWindowSql('t.visible_until', window, 't.recover_until')}
    ${matches} ${cursor ? 'AND (t.deleted_at,t.trash_id)<(?,?)' : ''}
    ORDER BY t.deleted_at DESC,t.trash_id DESC LIMIT ?`)
    .bind(actor.workspaceId, actor.actorId, ...terms, ...(cursor ?? []), pageSize + 1)
    .all<Omit<WorkspaceContentItem, 'protected' | 'ownerName' | 'parentTitle'> & { protected: number; ownerName: string | null; parentTitle: string | null }>();
  const items = results.slice(0, pageSize).map(({ protected: sealed, ownerName, parentTitle, ...entry }) => ({
    ...entry, protected: !!sealed,
    ...(ownerName && { ownerName }), ...(parentTitle && { parentTitle }),
  }));
  const last = items.at(-1);
  return { items, nextCursor: results.length > pageSize && last ? JSON.stringify([last.deletedAt, last.trashId]) : null };
}

type PermissionSource = [id: string, access: WorkspaceContentAccess, permission: WorkspaceContentPermission];
type Person = [id: string, name: string, permission: WorkspaceContentPermission];

export async function workspaceContentPermissions(db: D1Database, actor: WorkspaceTrashActor,
  id: string,
): Promise<WorkspaceContentPermissions | null> {
  const acl = await db.prepare(`WITH RECURSIVE target AS (
      SELECT t.page_id AS pageId,${field('scope')} AS scope,${field('ownerId')} AS ownerId,
        ${field('teamId')} AS teamId,${field('parentId')} AS parentId,${protectedPage} AS protected,
        t.retention_workspace_id AS workspaceId, (${workspaceTrashPrivateSql('t')}) AS canRestorePrivate,
        (${workspaceTrashOriginalSql('t')}) AS canRestoreOriginal
      FROM trash_meta t WHERE t.trash_id=? AND ${workspaceTrashOwnerSql('t')}
        AND ${trashWindowSql('t.visible_until', 'retained', 't.recover_until')}
    ), sources(id,parent_id,scope,team_id,owner_id,workspace_id) AS (
      SELECT pageId,CASE WHEN canRestoreOriginal THEN parentId END,scope,teamId,ownerId,workspaceId FROM target
      UNION SELECT p.id,p.parent_id,p.scope,p.team_id,p.owner_id,p.workspace_id FROM pages_meta p
      JOIN sources child ON child.parent_id=p.id AND child.workspace_id=p.workspace_id
    )
    SELECT target.pageId,target.scope,target.canRestoreOriginal,target.canRestorePrivate,team.name AS teamName,
      CASE WHEN COALESCE(parent.wrapped_key,'')='' AND target.canRestoreOriginal THEN parent.title END AS parentTitle,
      (SELECT json_group_array(json_array(source.id,
        CASE
          WHEN settings.general_access='link' AND target.protected THEN 'restricted'
          WHEN settings.general_access IS NOT NULL THEN settings.general_access
          WHEN source.scope='team' AND NOT EXISTS(SELECT 1 FROM sources parentSource WHERE parentSource.id=source.parent_id
            AND parentSource.scope='team' AND parentSource.team_id IS source.team_id) THEN 'team'
          ELSE 'restricted' END,
        COALESCE(settings.permission,CASE WHEN source.scope='team' THEN 'edit' ELSE 'view' END)))
       FROM sources source LEFT JOIN page_access_settings settings ON settings.page_id=source.id) AS permissions,
      (SELECT json_group_array(json_array(person.id,COALESCE(NULLIF(person.name,''),person.username),grants.permission))
       FROM (SELECT owner_id AS userId,'full' AS permission FROM sources
          UNION SELECT grant.user_id,grant.permission FROM page_permissions grant JOIN sources ON sources.id=grant.page_id) grants
       JOIN users person ON person.id=grants.userId) AS people
    FROM target LEFT JOIN teams team ON team.id=target.teamId AND team.workspace_id=target.workspaceId
    LEFT JOIN pages_meta parent ON parent.id=target.parentId AND parent.workspace_id=target.workspaceId`)
    .bind(actor.actorId, actor.actorId, id, actor.workspaceId, actor.actorId)
    .first<{ pageId: string; scope: string | null; canRestoreOriginal: number; canRestorePrivate: number;
      teamName: string | null; parentTitle: string | null; permissions: string; people: string }>();
  if (!acl) return null;
  const sources = parseJsonArray<PermissionSource>(acl.permissions);
  const direct = sources.find(([source]) => source === acl.pageId);
  const inherited = new Map<WorkspaceContentAccess, WorkspaceContentPermission>();
  for (const [source, access, permission] of sources) {
    if (source === acl.pageId || access === 'restricted') continue;
    if (permissionRank(permission) > permissionRank(inherited.get(access) ?? null)) inherited.set(access, permission);
  }
  const people = new Map<string, WorkspaceContentPermissions['people'][number]>();
  for (const [person, name, permission] of parseJsonArray<Person>(acl.people)) {
    if (permissionRank(permission) > permissionRank(people.get(person)?.permission ?? null)) people.set(person, { id: person, name, permission });
  }
  return {
    generalAccess: direct?.[1] ?? 'restricted', permission: direct?.[2] ?? 'view', people: [...people.values()],
    originalContainer: acl.scope === 'team' ? 'team' : 'personal',
    ...(acl.teamName && { teamName: acl.teamName }), ...(acl.parentTitle && { parentTitle: acl.parentTitle }),
    canRestoreOriginal: !!acl.canRestoreOriginal, canRestorePrivate: !!acl.canRestorePrivate,
    inheritedAccess: [...inherited].map(([access, permission]) => ({ access, permission })),
  };
}

export async function purgeWorkspaceContent(db: D1Database, actor: WorkspaceTrashActor, id: string) {
  const result = await db.prepare(`DELETE FROM trash_meta AS t WHERE t.trash_id=? AND ${workspaceTrashOwnerSql('t')}
    AND ${trashWindowSql('t.visible_until', 'retained', 't.recover_until')}`).bind(id, actor.workspaceId, actor.actorId).run();
  return result.meta.changes > 0;
}
