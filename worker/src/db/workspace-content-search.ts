import { normalizeSearch } from '../../../client/src/lib/searchText';
import { workspaceContentAudiences, type WorkspaceActiveContentItem, type WorkspaceArchivedContentItem,
  type WorkspaceContentAudience, type WorkspaceContentFacets, type WorkspaceContentFilters,
  type WorkspaceContentItem, type WorkspaceContentPermission, type WorkspaceContentResults, type WorkspaceContentStatus } from '../lib/workspace-content-types';
import { pagePermissionRankQuery } from './permissions';
import { trashWindowSql } from './trash-retention';
import { archiveMeta, workspaceTrashOriginalSql, type WorkspaceTrashActor } from './workspace-trash-access';
import { refreshWorkspaceContentIndex } from './workspace-content-index';
import { parseJsonArray } from './util';
import { pageArchiveExistsSql } from './page-archives';
import { parseSearchContentStatus } from '../lib/search-content-status';

const pageSize = 50;
const identifierFields = ['teamspaceId', 'creatorId', 'sharedWithId'] as const;
const dateFields = ['createdFrom', 'createdTo', 'editedFrom', 'editedTo'] as const;
const workspaceAuthority = `SELECT workspace_id,user_id FROM workspace_members
  WHERE workspace_id=? AND user_id=? AND role='owner'`;

export function parseWorkspaceContentFilters(query: Record<string, string>): WorkspaceContentFilters | null {
  const filters: WorkspaceContentFilters = {};
  if (query.contentStatus !== undefined) {
    const contentStatus = parseSearchContentStatus(query.contentStatus);
    if (!contentStatus) return null;
    filters.contentStatus = contentStatus;
  }
  for (const key of identifierFields) {
    const value = query[key];
    if (value === undefined) continue;
    if (value.length === 0 || value.length > 100) return null;
    filters[key] = value;
  }
  for (const key of dateFields) {
    const value = query[key];
    if (value === undefined) continue;
    if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 8.64e15) return null;
    filters[key] = Number(value);
  }
  if ((filters.createdFrom ?? -1) >= (filters.createdTo ?? Infinity) ||
      (filters.editedFrom ?? -1) >= (filters.editedTo ?? Infinity)) return null;
  if (query.audience !== undefined) {
    const audience = workspaceContentAudiences.find((value) => value === query.audience);
    if (!audience) return null;
    filters.audience = audience;
  }
  return filters;
}

type Cursor = [rank: number, time: number, id: string];

export function readWorkspaceContentCursor(value: string): Cursor | null {
  if (value.length > 160) return null;
  try {
    const raw: unknown = JSON.parse(value);
    if (!Array.isArray(raw) || (raw.length !== 2 && raw.length !== 3)) return null;
    const [rank, time, id] = raw.length === 2 ? [0, ...raw] : raw;
    return Number.isInteger(rank) && rank >= 0 && rank <= 3 && Number.isSafeInteger(time) &&
      typeof id === 'string' && id.length > 0 && id.length <= 100 ? [rank, time, id] : null;
  } catch {
    return null;
  }
}

const personLabel = (alias: string) => `COALESCE(NULLIF(${alias}.name,''),${alias}.username)`;

const liveRecords = (includeBody: boolean) => `SELECT p.id AS recordId,p.id AS pageId,p.title,p.type,p.scope,p.team_id AS teamId,
    p.owner_id AS ownerId,p.parent_id AS parentId,p.parent_id AS effectiveParentId,p.workspace_id AS workspaceId,
    p.created_at AS createdAt,COALESCE(last.edited_at,MAX(p.updated_at,COALESCE(body.updated_at,0))) AS editedAt,
    creator.user_id AS creatorId,last.user_id AS lastEditorId,COALESCE(p.wrapped_key,'')<>'' AS protected,
    (${pagePermissionRankQuery(false, 'p.id', 'auth.user_id')})>0 AS canOpen,
    (${pageArchiveExistsSql('p.id')}) AS archived,
    p.created_at AS sortAt,NULL AS deletedAt,NULL AS expiresAt${includeBody ? ',COALESCE(idx.normalized,\'\') AS indexedText' : ''}
  FROM authority auth JOIN pages_meta p ON p.workspace_id=auth.workspace_id
  LEFT JOIN page_content body ON body.page_id=p.id
  LEFT JOIN page_creators creator ON creator.page_id=p.id AND creator.page_created_at=p.created_at
  LEFT JOIN page_last_editors last ON last.page_id=p.id
  ${includeBody ? 'LEFT JOIN page_search_text idx ON idx.page_id=p.id AND idx.dirty=0' : ''}`;

const archivedRecords = (status: 'trash' | 'deleted') => {
  const meta = archiveMeta('t');
  const field = (key: string) => `json_extract(${meta},'$.${key}')`;
  return `SELECT t.trash_id AS recordId,t.page_id AS pageId,COALESCE(${field('title')},'') AS title,
    ${field('type')} AS type,${field('scope')} AS scope,${field('teamId')} AS teamId,
    ${field('ownerId')} AS ownerId,${field('parentId')} AS parentId,t.retention_workspace_id AS workspaceId,
    CASE WHEN (${workspaceTrashOriginalSql('t')}) THEN ${field('parentId')} END AS effectiveParentId,
    COALESCE(${field('createdAt')},0) AS createdAt,COALESCE(${field('_lastEditorAt')},
      MAX(COALESCE(${field('updatedAt')},0),COALESCE(${field('_trashContentUpdatedAt')},0))) AS editedAt,
    creator.user_id AS creatorId,${field('_lastEditorId')} AS lastEditorId,
    COALESCE(${field('wrappedKey')},'')<>'' AS protected,0 AS canOpen,0 AS archived,
    t.deleted_at AS sortAt,t.deleted_at AS deletedAt,t.${status === 'trash' ? 'visible_until' : 'recover_until'} AS expiresAt
    FROM authority auth JOIN trash_meta t ON t.retention_workspace_id=auth.workspace_id
    LEFT JOIN page_creators creator ON creator.page_id=t.page_id AND creator.page_created_at=${field('createdAt')}
    WHERE ${trashWindowSql('t.visible_until', status === 'trash' ? 'visible' : 'expired', 't.recover_until')}`;
};

interface WorkspaceContentRow {
  recordId: string;
  pageId: string;
  title: string;
  type: string | null;
  scope: string | null;
  protected: number;
  canOpen: number;
  archived: number;
  createdAt: number;
  editedAt: number;
  deletedAt: number | null;
  expiresAt: number | null;
  ownerName: string | null;
  creatorName: string | null;
  lastEditorName: string | null;
  teamspaceName: string | null;
  parentTitle: string | null;
  audience: WorkspaceContentAudience;
  relevance: number;
  sortAt: number;
  sharedWith?: string;
}

const sharingRank = ['view', 'comment', 'edit', 'full'] as const;

const exportSharing = `, (SELECT json_group_array(json_array(name,rank)) FROM (
    SELECT ${personLabel('recipient')} AS name,MAX(CASE grantAccess.permission
      WHEN 'full' THEN 4 WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 ELSE 1 END) AS rank
    FROM ancestors a JOIN page_permissions grantAccess ON grantAccess.page_id=a.pageId
    JOIN users recipient ON recipient.id=grantAccess.user_id
    WHERE a.recordId=r.recordId AND recipient.id IS NOT r.ownerId
    GROUP BY recipient.id ORDER BY name COLLATE NOCASE,recipient.id
  )) AS sharedWith`;

function contentItem(row: WorkspaceContentRow, status: WorkspaceContentStatus): WorkspaceContentItem {
  const common = { pageId: row.pageId, title: row.title, protected: !!row.protected, createdAt: row.createdAt,
    editedAt: row.editedAt, audience: row.audience, type: row.type === 'database' ? 'database' as const : 'doc' as const,
    scope: row.scope === 'team' ? 'team' as const : row.scope === 'personal' ? 'personal' as const : null,
    ...(row.ownerName && { ownerName: row.ownerName }), ...(row.creatorName && { creatorName: row.creatorName }),
    ...(row.lastEditorName && { lastEditorName: row.lastEditorName }), ...(row.teamspaceName && { teamspaceName: row.teamspaceName }),
    ...(row.parentTitle && { parentTitle: row.parentTitle }),
    ...(row.sharedWith && { sharedWith: parseJsonArray<[string, number]>(row.sharedWith).flatMap(([name, rank]) => {
      const permission: WorkspaceContentPermission | undefined = sharingRank[rank - 1];
      return permission ? [{ name, permission }] : [];
    }) }),
  };
  if (status === 'active') return { ...common, status, canOpen: !!row.canOpen,
    ...(row.archived && { archived: true }) } satisfies WorkspaceActiveContentItem;
  return { ...common, status, trashId: row.recordId, deletedAt: row.deletedAt!, expiresAt: row.expiresAt! } satisfies WorkspaceArchivedContentItem;
}

export async function searchWorkspaceContent(db: D1Database, actor: WorkspaceTrashActor, status: WorkspaceContentStatus,
  query: string, cursor: Cursor | null, filters: WorkspaceContentFilters = {},
  exportOptions?: { refreshIndex: boolean; signal?: AbortSignal },
): Promise<WorkspaceContentResults> {
  const terms = query.trim().split(/\s+/u).filter(Boolean).slice(0, 12);
  const hasQuery = terms.length > 0;
  const includeBody = status === 'active' && hasQuery;
  if (includeBody && exportOptions?.refreshIndex !== false) await refreshWorkspaceContentIndex(db, actor, exportOptions?.signal);
  exportOptions?.signal?.throwIfAborted();
  const limit = exportOptions ? 200 : pageSize;

  const where: string[] = [];
  const values: (string | number)[] = [];
  if (status === 'active' && filters.contentStatus && filters.contentStatus !== 'all') {
    where.push(filters.contentStatus === 'archived' ? 'archived=1' : 'archived=0');
  }
  for (const [value, expression] of [
    [filters.teamspaceId, 'teamId=?'], [filters.creatorId, 'creatorId=?'],
    [filters.createdFrom, 'createdAt>=?'], [filters.createdTo, 'createdAt<?'],
    [filters.editedFrom, 'editedAt>=?'], [filters.editedTo, 'editedAt<?'],
  ] as const) {
    if (value === undefined) continue;
    where.push(expression);
    values.push(value);
  }
  if (hasQuery) {
    const expressions: string[] = [];
    values.push(query.trim());
    for (const term of terms) {
      const normalized = includeBody ? normalizeSearch(term) : '';
      expressions.push(normalized ? '(instr(lower(title),lower(?))>0 OR (canOpen AND instr(indexedText,?)>0))' : 'instr(lower(title),lower(?))>0');
      values.push(term);
      if (normalized) values.push(normalized);
    }
    where.push(`(pageId=? OR (protected=0 AND ${expressions.join(' AND ')}))`);
  }

  const relevance = hasQuery ? `CASE WHEN pageId=? THEN 3 WHEN NOT protected AND lower(title)=lower(?) THEN 2
    WHEN NOT protected AND instr(lower(title),lower(?))=1 THEN 1 ELSE 0 END` : '0';
  const resultFilters: string[] = [];
  const resultValues: string[] = [];
  if (filters.audience) {
    resultFilters.push('audience=?');
    resultValues.push(filters.audience);
  }
  if (filters.sharedWithId) {
    resultFilters.push(`EXISTS(SELECT 1 FROM ancestors a JOIN page_permissions grantAccess ON grantAccess.page_id=a.pageId
      WHERE a.recordId=r.recordId AND grantAccess.user_id=?)`);
    resultValues.push(filters.sharedWithId);
  }
  const useEarlyLimit = resultFilters.length === 0;
  const { results } = await db.prepare(`WITH RECURSIVE authority AS (${workspaceAuthority}),
    records AS (${status === 'active' ? liveRecords(includeBody) : archivedRecords(status)}),
    matched AS (SELECT *,${relevance} AS relevance FROM records ${where.length ? `WHERE ${where.join(' AND ')}` : ''}),
    shortlist AS MATERIALIZED (
      SELECT recordId,pageId,CASE WHEN protected THEN '' ELSE title END AS title,type,scope,workspaceId,teamId,
        ownerId,creatorId,lastEditorId,effectiveParentId,protected,canOpen,archived,createdAt,editedAt,deletedAt,expiresAt,relevance,sortAt
      FROM matched ${cursor ? 'WHERE (relevance,sortAt,recordId)<(?,?,?)' : ''}
      ORDER BY relevance DESC,sortAt DESC,recordId DESC ${useEarlyLimit ? 'LIMIT ?' : ''}
    ), ancestors(recordId,pageId,parentId,workspaceId,teamId,scope) AS (
      SELECT recordId,pageId,effectiveParentId,workspaceId,teamId,scope FROM shortlist
      UNION SELECT a.recordId,p.id,p.parent_id,p.workspace_id,p.team_id,p.scope FROM ancestors a
        JOIN pages_meta p ON p.id=a.parentId AND p.workspace_id=a.workspaceId
    ), audienceSources AS (
      SELECT a.recordId, MAX(CASE
        WHEN s.general_access='link' AND NOT candidate.protected THEN 4
        WHEN s.general_access='workspace' THEN 3
        WHEN s.page_id IS NULL AND a.scope='team' AND EXISTS(SELECT 1 FROM teams t WHERE t.id=a.teamId AND t.workspace_id=a.workspaceId)
          AND NOT EXISTS(SELECT 1 FROM ancestors parent WHERE parent.recordId=a.recordId
            AND parent.pageId=a.parentId AND parent.scope='team' AND parent.teamId IS a.teamId) THEN 2
        ELSE 0 END) AS generalRank,
        MAX(CASE WHEN grantAccess.user_id IS NULL THEN 0 WHEN member.user_id IS NULL THEN 4 ELSE 2 END) AS grantRank
      FROM ancestors a JOIN shortlist candidate ON candidate.recordId=a.recordId
      LEFT JOIN page_access_settings s ON s.page_id=a.pageId
      LEFT JOIN page_permissions grantAccess ON grantAccess.page_id=a.pageId AND grantAccess.user_id IS NOT candidate.ownerId
      LEFT JOIN workspace_members member ON member.workspace_id=a.workspaceId AND member.user_id=grantAccess.user_id
      GROUP BY a.recordId
    ), resolved AS (
      SELECT candidate.*,CASE
        WHEN EXISTS(SELECT 1 FROM published_pages publication WHERE publication.page_id=candidate.pageId)
          AND candidate.deletedAt IS NULL AND NOT candidate.protected THEN 'web'
        WHEN MAX(a.generalRank,a.grantRank)=4 THEN 'external'
        WHEN MAX(a.generalRank,a.grantRank)=3 THEN 'workspace'
        WHEN MAX(a.generalRank,a.grantRank)=2 THEN 'internal'
        ELSE 'private' END AS audience
      FROM shortlist candidate JOIN audienceSources a ON a.recordId=candidate.recordId
    ) SELECT r.*,${personLabel('owner')} AS ownerName,${personLabel('creator')} AS creatorName,
      ${personLabel('editor')} AS lastEditorName,team.name AS teamspaceName,
      CASE WHEN COALESCE(parent.wrapped_key,'')='' THEN parent.title END AS parentTitle${exportOptions ? exportSharing : ''}
    FROM resolved r LEFT JOIN users owner ON owner.id=r.ownerId LEFT JOIN users creator ON creator.id=r.creatorId
    LEFT JOIN users editor ON editor.id=r.lastEditorId LEFT JOIN teams team ON team.id=r.teamId AND team.workspace_id=r.workspaceId
    LEFT JOIN pages_meta parent ON parent.id=r.effectiveParentId AND parent.workspace_id=r.workspaceId
    ${resultFilters.length ? `WHERE ${resultFilters.join(' AND ')}` : ''}
    ORDER BY relevance DESC,sortAt DESC,recordId DESC ${useEarlyLimit ? '' : 'LIMIT ?'}`)
    .bind(actor.workspaceId, actor.actorId, ...(hasQuery ? [query.trim(), query.trim(), query.trim()] : []),
      ...values, ...(cursor ?? []), ...(useEarlyLimit ? [limit + 1] : [...resultValues, limit + 1]))
    .all<WorkspaceContentRow>();
  const items = results.slice(0, limit).map((row) => contentItem(row, status));
  const last = results[limit - 1];
  return { items, nextCursor: results.length > limit && last ? JSON.stringify([last.relevance, last.sortAt, last.recordId]) : null };
}

export async function workspaceContentFacets(db: D1Database, actor: WorkspaceTrashActor): Promise<WorkspaceContentFacets> {
  const [teamspaces, creators, people] = await db.batch<{ id: string; name: string }>([
    db.prepare(`WITH authority AS (${workspaceAuthority}) SELECT team.id,team.name FROM authority a
      JOIN teams team ON team.workspace_id=a.workspace_id ORDER BY team.name COLLATE NOCASE,team.id`),
    db.prepare(`WITH authority AS (${workspaceAuthority}), generations(pageId,createdAt) AS (
      SELECT p.id,p.created_at FROM authority a JOIN pages_meta p ON p.workspace_id=a.workspace_id
      UNION SELECT t.page_id,json_extract(${archiveMeta('t')},'$.createdAt') FROM authority a
      JOIN trash_meta t ON t.retention_workspace_id=a.workspace_id
      WHERE ${trashWindowSql('t.visible_until', 'retained', 't.recover_until')}
    ) SELECT DISTINCT u.id,${personLabel('u')} AS name FROM generations g JOIN page_creators creator
      ON creator.page_id=g.pageId AND creator.page_created_at=g.createdAt JOIN users u ON u.id=creator.user_id
      ORDER BY name COLLATE NOCASE,u.id`),
    db.prepare(`WITH authority AS (${workspaceAuthority}), permittedAccounts(id) AS (
      SELECT w.user_id FROM authority a JOIN workspace_members w ON w.workspace_id=a.workspace_id
      UNION SELECT g.user_id FROM authority a JOIN pages_meta p ON p.workspace_id=a.workspace_id
        JOIN page_permissions g ON g.page_id=p.id
      UNION SELECT g.user_id FROM authority a JOIN trash_meta t ON t.retention_workspace_id=a.workspace_id
        JOIN page_permissions g ON g.page_id=t.page_id WHERE ${trashWindowSql('t.visible_until', 'retained', 't.recover_until')}
    ) SELECT u.id,${personLabel('u')} AS name FROM permittedAccounts targets JOIN users u ON u.id=targets.id
      ORDER BY name COLLATE NOCASE,u.id`),
  ].map((statement) => statement.bind(actor.workspaceId, actor.actorId)));
  return { teamspaces: teamspaces!.results, creators: creators!.results, people: people!.results };
}
