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

export interface DatabaseDuplicateEntry {
  source: Page;
  destination: Page;
  raw: string;
  content: string;
  documents: DatabaseDuplicateDocument[];
}

export interface DatabaseDuplicateView {
  id: string;
  sourceId: string;
  viewJson: string;
  copyId: string;
  copySourceId: string;
  copyViewJson: string;
}

const liveOwnedSources = (host: string) => `FROM database_owned_sources owned
  JOIN pages_meta child ON child.id=owned.source_id WHERE owned.host_id=${host}`;
const liveHostedViews = (host: string) => `FROM linked_database_views view
  WHERE view.page_id=${host} AND view.host_kind='database' AND NOT EXISTS(
    SELECT 1 FROM database_owned_sources owned WHERE owned.source_id=view.source_id AND owned.host_id=view.page_id
      AND NOT EXISTS(SELECT 1 FROM pages_meta page WHERE page.id=owned.source_id)
  )`;

export async function databaseDuplicateTopology(db: D1Database, hostId: string) {
  const [sources, views] = await Promise.all([
    db.prepare(`SELECT child.id ${liveOwnedSources('?')} ORDER BY child.sort_order,child.id`).bind(hostId).all<{ id: string }>(),
    db.prepare(`SELECT view.id,view.source_id AS sourceId,view.view_json AS viewJson ${liveHostedViews('?')} ORDER BY view.rowid`)
      .bind(hostId).all<Pick<DatabaseDuplicateView, 'id' | 'sourceId' | 'viewJson'>>(),
  ]);
  return { sourceIds: sources.results.map(({ id }) => id), views: views.results };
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

function documentGuard(documents: DatabaseDuplicateDocument[]) {
  return documents.length ? `AND NOT EXISTS(SELECT 1 FROM json_each(?) wanted
    LEFT JOIN pages_meta doc ON doc.id=wanted.value ->> '$.sourceId'
    LEFT JOIN page_content body ON body.page_id=doc.id AND body.type='doc'
    WHERE doc.id IS NULL OR doc.parent_id IS NOT source.id OR doc.workspace_id IS NOT source.workspace_id
      OR doc.created_at IS NOT (wanted.value ->> '$.generation') OR doc.title IS NOT (wanted.value ->> '$.title')
      OR NOT COALESCE((${rowDocumentAccessible}),0) OR (${rowDocumentUnsafe}))` : '';
}

const committed = 'EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND created_at=?)';
function copyDatabaseContents(
  db: D1Database, entry: DatabaseDuplicateEntry, rootKey: [string, number], actorId: string, withContent: boolean,
) {
  const { destination, documents, content } = entry, now = destination.createdAt;
  const documentsJson = JSON.stringify(documents);
  const statements = [
    db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at) SELECT ?,'database',?,? WHERE ${committed}`)
      .bind(destination.id, content, now, ...rootKey),
  ];
  if (documents.length) statements.push(
    db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,sort_order,
        wrapped_key,created_at,updated_at,workspace_id)
      SELECT wanted.value ->> '$.id',doc.title,copy.id,'doc',doc.icon,doc.cover,copy.scope,copy.owner_id,copy.team_id,
        wanted.value ->> '$.order',NULL,?,?,copy.workspace_id FROM json_each(?) wanted
      JOIN pages_meta doc ON doc.id=wanted.value ->> '$.sourceId' JOIN pages_meta copy ON copy.id=? WHERE ${committed}`)
      .bind(now, now, documentsJson, destination.id, ...rootKey),
    db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at)
      SELECT wanted.value ->> '$.id','doc',COALESCE(body.content,''),? FROM json_each(?) wanted
      LEFT JOIN page_content body ON body.page_id=wanted.value ->> '$.sourceId' AND body.type='doc' WHERE ${committed}`)
      .bind(now, documentsJson, ...rootKey),
    db.prepare(`INSERT INTO page_access_settings(page_id,general_access,permission)
      SELECT value ->> '$.id','restricted','view' FROM json_each(?) WHERE ${committed}`)
      .bind(documentsJson, ...rootKey),
  );
  statements.push(recordPageCreator(db, destination.id, now, actorId));
  if (withContent) statements.push(db.prepare(`
    INSERT INTO database_row_creators(database_id,database_created_at,row_id,user_id)
    SELECT body.page_id,?,row.value ->> '$.id',u.id FROM page_content body
    JOIN json_each(body.content,'$.rows') row JOIN users u ON u.id=?
    WHERE body.page_id=? AND body.type='database' AND row.value ->> '$.pageId' IS NULL AND ${committed}
    ON CONFLICT(database_id,database_created_at,row_id) DO NOTHING
  `).bind(now, actorId, destination.id, ...rootKey));
  if (documents.length) statements.push(db.prepare(`
    INSERT INTO page_creators(page_id,page_created_at,user_id)
    SELECT child.id,child.created_at,u.id FROM json_each(?) wanted
    JOIN pages_meta child ON child.id=wanted.value ->> '$.id' AND child.parent_id=? AND child.created_at=?
    JOIN users u ON u.id=? WHERE child.type='doc' AND ${committed}
    ON CONFLICT(page_id,page_created_at) DO NOTHING
  `).bind(documentsJson, destination.id, now, actorId, ...rootKey));
  return statements;
}

export async function commitDatabaseDuplicate(
  db: D1Database, root: DatabaseDuplicateEntry, owned: DatabaseDuplicateEntry[], views: DatabaseDuplicateView[],
  request: DatabaseDuplicateRequest, actor: User, externalIds: string[],
) {
  const { source, destination, documents } = root, actorId = actor.id, now = destination.createdAt;
  const access = [actorId, actorId, actorId, actorId];
  const storedRequestKey = keyValues(source, request);
  const rootPermission = `((source.scope='personal' AND source.owner_id=?) OR
    (source.scope='team' AND EXISTS(SELECT 1 FROM team_members WHERE team_id=source.team_id AND user_id=?)))`;
  const nestedPermission = `EXISTS(SELECT 1 FROM pages_meta parent WHERE parent.id=source.parent_id
    AND parent.type='doc' AND NULLIF(parent.wrapped_key,'') IS NULL
    AND parent.workspace_id IS source.workspace_id AND parent.scope=source.scope AND parent.team_id IS source.team_id
    AND (source.scope='team' OR parent.owner_id IS source.owner_id) AND parent.owner_id IS ?
    AND (${pagePermissionRankQuery(false, 'parent.id')})>=${permissionRank('edit')})`;
  const externalGuard = externalIds.length ? externalSourcesReadable(source, externalIds, actorId) : undefined;
  const rootKey: [string, number] = [destination.id, now];
  const documentValues = (items: DatabaseDuplicateDocument[]) => items.length ? [JSON.stringify(items), ...access] : [];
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
      AND (SELECT count(*) ${liveOwnedSources('source.id')})=?
      AND (SELECT count(*) ${liveHostedViews('source.id')})=?
      ${documentGuard(documents)} ${externalGuard ? `AND ${externalGuard.sql}` : ''}`)
    .bind(destination.id, destination.title, destination.ownerId, now, now,
      source.id, source.createdAt, source.parentId, source.workspaceId ?? null, source.scope, source.teamId, source.ownerId,
      source.title, root.raw, actorId, ...access, ...(source.parentId ? [destination.ownerId, ...access] : [actorId, actorId]),
      ...storedRequestKey, owned.length, views.length, ...documentValues(documents), ...(externalGuard?.values ?? [])),
  db.prepare(`INSERT INTO page_access_settings(page_id,general_access,permission) SELECT ?,'restricted','view' WHERE ${committed}`)
    .bind(destination.id, ...rootKey),
  ...copyDatabaseContents(db, root, rootKey, actorId, request.withContent)];
  for (const entry of owned) {
    statements.push(
      db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,sort_order,
        wrapped_key,created_at,updated_at,workspace_id)
        SELECT ?,source.title,copy.id,'database',source.icon,source.cover,copy.scope,copy.owner_id,copy.team_id,
          source.sort_order,NULL,?,?,copy.workspace_id
        FROM database_owned_sources owned JOIN pages_meta source ON source.id=owned.source_id
        JOIN page_content body ON body.page_id=source.id AND body.type='database' JOIN pages_meta copy ON copy.id=?
        WHERE owned.host_id=? AND source.id=? AND source.parent_id=owned.host_id AND source.created_at=? AND source.title=?
          AND source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL AND source.workspace_id IS copy.workspace_id
          AND body.content=? AND ${committed} ${documentGuard(entry.documents)}`)
        .bind(entry.destination.id, now, now, destination.id, source.id, entry.source.id, entry.source.createdAt,
          entry.source.title, entry.raw, ...rootKey, ...documentValues(entry.documents)),
      db.prepare(`SELECT CASE WHEN NOT (${committed}) OR changes()=1 THEN 1 ELSE json('duplicate_source_changed') END`)
        .bind(...rootKey),
      db.prepare(`INSERT INTO database_owned_sources(source_id,host_id) SELECT ?,? WHERE ${committed}`)
        .bind(entry.destination.id, destination.id, ...rootKey),
      ...copyDatabaseContents(db, entry, rootKey, actorId, request.withContent),
    );
  }
  for (const view of views) {
    statements.push(
      db.prepare(`INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind)
        SELECT ?,?,?,?,?, 'database' ${liveHostedViews('?')}
          AND view.id=? AND view.source_id=? AND view.view_json=? AND ${committed}`)
        .bind(view.copyId, view.copySourceId, destination.id, view.copyViewJson, crypto.randomUUID(),
          source.id, view.id, view.sourceId, view.viewJson, ...rootKey),
      db.prepare(`SELECT CASE WHEN NOT (${committed}) OR changes()=1 THEN 1 ELSE json('duplicate_view_changed') END`)
        .bind(...rootKey),
    );
  }
  statements.push(
    db.prepare(`INSERT INTO database_duplicate_requests
      (source_id,source_created_at,request_id,actor_id,with_content,duplicate_id,duplicate_created_at)
      SELECT ?,?,?,?,?,?,? WHERE ${committed}`)
      .bind(...storedRequestKey, actorId, Number(request.withContent), ...rootKey, ...rootKey),
    recordWorkspaceActivity(db, {
      ...workspaceActivityActor(actor), pageId: destination.id, kind: 'pageCreated', createdAt: now, requireChange: true,
    }),
    db.prepare(`SELECT ${committed} AS committed`).bind(...rootKey),
  );
  try {
    const result = await db.batch<{ committed: number }>(statements);
    return result.at(-1)?.results[0]?.committed === 1;
  } catch (error) {
    if (String(error).includes('malformed JSON')) return false;
    throw error;
  }
}
