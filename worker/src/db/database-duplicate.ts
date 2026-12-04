import type { Page, User } from '../types';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import { recordPageCreator } from './page-creators';

export interface DatabaseDuplicateRequest {
  requestId: string;
  withContent: boolean;
}

interface SourceDocument {
  sourceId: string;
  title: string;
  generation: number;
  unsupported: number;
}

export interface DatabaseDuplicateDocument extends Omit<SourceDocument, 'unsupported'> {
  id: string;
  order: number;
}

const key = 'source_id=? AND source_created_at=? AND request_id=?';
const keyValues = (source: Page, request: DatabaseDuplicateRequest) => [source.id, source.createdAt, request.requestId];

export async function databaseDuplicateReceipt(db: D1Database, source: Page, request: DatabaseDuplicateRequest) {
  return db.prepare(`SELECT actor_id,with_content,duplicate_id,duplicate_created_at FROM database_duplicate_requests WHERE ${key}`)
    .bind(...keyValues(source, request)).first<{
      actor_id: string; with_content: number; duplicate_id: string; duplicate_created_at: number;
    }>();
}

const rowDocumentUnsafe = `EXISTS(SELECT 1 FROM pages_meta child WHERE child.parent_id=doc.id)
  OR EXISTS(SELECT 1 FROM json_tree(CASE WHEN json_valid(body.content) THEN body.content ELSE '[]' END)
    WHERE (key='type' AND atom='linkedDatabase') OR key IN ('linkedSnapshot','linkedViewId'))`;

const rowDocumentAccessible = `doc.type='doc' AND NULLIF(doc.wrapped_key,'') IS NULL
  AND doc.scope IN ('personal','team') AND (${pagePermissionRankQuery(false, 'doc.id')})>0`;

export async function databaseDuplicateSourceDocuments(db: D1Database, source: Page, ids: string[], actorId: string) {
  if (!ids.length) return [];
  const { results } = await db.prepare(`SELECT doc.id AS sourceId,doc.title,doc.created_at AS generation,
      (${rowDocumentUnsafe}) AS unsupported FROM json_each(?) AS wanted
    JOIN pages_meta doc ON doc.id=wanted.value LEFT JOIN page_content body ON body.page_id=doc.id AND body.type='doc'
    WHERE doc.parent_id=? AND doc.workspace_id IS ? AND ${rowDocumentAccessible}`)
    .bind(JSON.stringify(ids), source.id, source.workspaceId ?? null, actorId, actorId, actorId, actorId)
    .all<SourceDocument>();
  return results;
}

function externalSourcesReadable(source: Page, ids: string[], actorId: string) {
  return {
    sql: `NOT EXISTS(SELECT 1 FROM json_each(?) wanted LEFT JOIN pages_meta target ON target.id=wanted.value
      WHERE target.id IS NULL OR target.type<>'database' OR target.workspace_id IS NOT ?
        OR NULLIF(target.wrapped_key,'') IS NOT NULL OR COALESCE(target.scope,'') NOT IN ('personal','team')
        OR COALESCE((${pagePermissionRankQuery(false, 'target.id')}),0)<1)`,
    values: [JSON.stringify(ids), source.workspaceId ?? null, actorId, actorId, actorId, actorId],
  };
}

export async function databaseDuplicateCanReadReferences(db: D1Database, source: Page, ids: string[], actorId: string) {
  if (!ids.length) return true;
  const guard = externalSourcesReadable(source, ids, actorId);
  return !!(await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first());
}

export async function commitDatabaseDuplicate(
  db: D1Database, source: Page, destination: Page, request: DatabaseDuplicateRequest, actor: User,
  rawSource: string, content: string, documents: DatabaseDuplicateDocument[], externalIds: string[],
) {
  const actorId = actor.id, now = destination.createdAt;
  const access = [actorId, actorId, actorId, actorId];
  const storedRequestKey = keyValues(source, request);
  const documentsJson = JSON.stringify(documents);
  const rootPermission = `((source.scope='personal' AND source.owner_id=?) OR
    (source.scope='team' AND EXISTS(SELECT 1 FROM team_members WHERE team_id=source.team_id AND user_id=?)))`;
  const nestedPermission = `EXISTS(SELECT 1 FROM pages_meta parent WHERE parent.id=source.parent_id
    AND parent.type='doc' AND NULLIF(parent.wrapped_key,'') IS NULL
    AND parent.workspace_id IS source.workspace_id AND parent.scope=source.scope AND parent.team_id IS source.team_id
    AND (source.scope='team' OR parent.owner_id IS source.owner_id) AND parent.owner_id IS ?
    AND (${pagePermissionRankQuery(false, 'parent.id')})>=${permissionRank('edit')})`;
  const docGuard = documents.length ? `AND NOT EXISTS(SELECT 1 FROM json_each(?) wanted
    LEFT JOIN pages_meta doc ON doc.id=wanted.value ->> '$.sourceId'
    LEFT JOIN page_content body ON body.page_id=doc.id AND body.type='doc'
    WHERE doc.id IS NULL OR doc.parent_id IS NOT source.id OR doc.workspace_id IS NOT source.workspace_id
      OR doc.created_at IS NOT (wanted.value ->> '$.generation') OR doc.title IS NOT (wanted.value ->> '$.title')
      OR NOT COALESCE((${rowDocumentAccessible}),0) OR (${rowDocumentUnsafe}))` : '';
  const externalGuard = externalIds.length ? externalSourcesReadable(source, externalIds, actorId) : undefined;
  const committed = 'EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND created_at=?)';
  const destinationKey = [destination.id, now];
  const statements = [db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,
      sort_order,wrapped_key,created_at,updated_at,workspace_id)
    SELECT ?,?,source.parent_id,'database',source.icon,source.cover,source.scope,?,source.team_id,
      COALESCE((SELECT MAX(sibling.sort_order) FROM pages_meta sibling WHERE sibling.parent_id IS source.parent_id
        AND sibling.scope=source.scope AND sibling.workspace_id IS source.workspace_id
        AND (CASE WHEN source.scope='team' THEN sibling.team_id IS source.team_id ELSE sibling.owner_id IS source.owner_id END)),-1)+1,
      NULL,?,?,source.workspace_id
    FROM pages_meta source JOIN page_content original ON original.page_id=source.id
    WHERE source.id=? AND source.created_at=? AND source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL
      AND source.parent_id IS ? AND source.workspace_id IS ? AND source.scope=? AND source.team_id IS ? AND source.owner_id IS ?
      AND source.title=? AND original.type='database' AND original.content=?
      AND (source.workspace_id IS NULL OR EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=source.workspace_id AND user_id=?))
      AND (${pagePermissionRankQuery(false, 'source.id')})>=${permissionRank('edit')}
      AND ${source.parentId ? nestedPermission : rootPermission}
      AND NOT EXISTS(SELECT 1 FROM database_duplicate_requests WHERE ${key})
      ${docGuard} ${externalGuard ? `AND ${externalGuard.sql}` : ''}`)
    .bind(destination.id, destination.title, destination.ownerId, now, now,
      source.id, source.createdAt, source.parentId, source.workspaceId ?? null, source.scope, source.teamId, source.ownerId,
      source.title, rawSource, actorId, ...access,
      ...(source.parentId ? [destination.ownerId, ...access] : [actorId, actorId]), ...storedRequestKey,
      ...(documents.length ? [documentsJson, ...access] : []), ...(externalGuard?.values ?? [])),
  db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at) SELECT ?,'database',?,? WHERE ${committed}`)
    .bind(destination.id, content, now, ...destinationKey),
  db.prepare(`INSERT INTO page_access_settings(page_id,general_access,permission) SELECT ?,'restricted','view' WHERE ${committed}`)
    .bind(destination.id, ...destinationKey)];
  if (documents.length) statements.push(
    db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,sort_order,
        wrapped_key,created_at,updated_at,workspace_id)
      SELECT wanted.value ->> '$.id',doc.title,copy.id,'doc',doc.icon,doc.cover,copy.scope,copy.owner_id,copy.team_id,
        wanted.value ->> '$.order',NULL,?,?,copy.workspace_id FROM json_each(?) wanted
      JOIN pages_meta doc ON doc.id=wanted.value ->> '$.sourceId' JOIN pages_meta copy ON copy.id=? WHERE ${committed}`)
      .bind(now, now, documentsJson, destination.id, ...destinationKey),
    db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at)
      SELECT wanted.value ->> '$.id','doc',COALESCE(body.content,''),? FROM json_each(?) wanted
      LEFT JOIN page_content body ON body.page_id=wanted.value ->> '$.sourceId' AND body.type='doc' WHERE ${committed}`)
      .bind(now, documentsJson, ...destinationKey),
    db.prepare(`INSERT INTO page_access_settings(page_id,general_access,permission)
      SELECT value ->> '$.id','restricted','view' FROM json_each(?) WHERE ${committed}`)
      .bind(documentsJson, ...destinationKey),
  );
  statements.push(db.prepare(`INSERT INTO database_duplicate_requests
    (source_id,source_created_at,request_id,actor_id,with_content,duplicate_id,duplicate_created_at)
    SELECT ?,?,?,?,?,?,? WHERE ${committed}`)
    .bind(...storedRequestKey, actorId, Number(request.withContent), ...destinationKey, ...destinationKey));
  statements.push(recordWorkspaceActivity(db, {
    ...workspaceActivityActor(actor), pageId: destination.id, kind: 'pageCreated', createdAt: now, requireChange: true,
  }));
  statements.push(recordPageCreator(db, destination.id, now, actorId));
  if (request.withContent) statements.push(db.prepare(`
    INSERT INTO database_row_creators(database_id,database_created_at,row_id,user_id)
    SELECT body.page_id,?,row.value ->> '$.id',u.id FROM page_content body
    JOIN json_each(body.content,'$.rows') row JOIN users u ON u.id=?
    WHERE body.page_id=? AND body.type='database' AND row.value ->> '$.pageId' IS NULL AND ${committed}
    ON CONFLICT(database_id,database_created_at,row_id) DO NOTHING
  `).bind(now, actorId, destination.id, ...destinationKey));
  if (documents.length) statements.push(db.prepare(`
    INSERT INTO page_creators(page_id,page_created_at,user_id)
    SELECT child.id,child.created_at,u.id FROM json_each(?) wanted
    JOIN pages_meta child ON child.id=wanted.value ->> '$.id' AND child.parent_id=? AND child.created_at=?
    JOIN users u ON u.id=? WHERE child.type='doc' AND ${committed}
    ON CONFLICT(page_id,page_created_at) DO NOTHING
  `).bind(documentsJson, destination.id, now, actorId, ...destinationKey));
  statements.push(db.prepare(`SELECT ${committed} AS committed`).bind(...destinationKey));
  const result = await db.batch<{ committed: number }>(statements);
  return result.at(-1)?.results[0]?.committed === 1;
}
