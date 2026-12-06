import type { DbRow } from '../lib/database-types';
import type { WorkspaceCopyResult } from '../lib/workspace-copy-types';
import type { User } from '../types';
import {
  DatabaseRowMoveError, saveSnapshot, snapshotSideEffects, verifyTransferReferences, wasSaved, type DatabaseSnapshot,
} from './database-row-move';
import type { WorkspaceCopyRowParent } from './workspace-copy-rows';
import { assertLibraryDestination, type LibraryDestinationPlacement, type MoveParameters } from './library-move';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';
import { workspaceActivityActor } from './workspace-activity';
import { retiredPrimarySourceSql } from './database-owned-sources';

export type CopyFault = 'notFound' | 'forbidden' | 'protected' | 'changed' | 'invalidDestination' | 'capacity' | 'attachment';
export class WorkspaceCopyError extends Error {
  constructor(readonly code: CopyFault) { super(code); }
}

export interface WorkspaceCopySource {
  rootId: string;
  rootPosition: number;
  isRoot: 0 | 1;
  id: string;
  title: string;
  parentId: string | null;
  parentType: 'doc' | 'database' | null;
  sourceHostId: string | null;
  primaryRetired: number;
  type: 'doc' | 'database';
  scope: 'personal' | 'team';
  ownerId: string | null;
  teamId: string | null;
  icon: string | null;
  cover: string | null;
  sortOrder: number | null;
  createdAt: number;
  bodyType: 'doc' | 'database' | null;
  body: string | null;
  archivedAt: number | null;
}

export interface WorkspaceCopyEntry {
  id: string;
  parentId: string | null;
  ownedSource?: boolean;
  primaryRetired?: boolean;
  type: 'doc' | 'database';
  title: string;
  icon: string;
  cover: string;
  order: number;
  isRoot: boolean;
  body: string;
  archivedAt: number | null;
}

export interface WorkspaceCopyLink {
  id: string;
  sourceId: string;
  pageId: string;
  viewJson: string;
  requestHash: string;
  hostKind: 'document' | 'database';
}

export type CopyCommitResult = WorkspaceCopyResult['copies'][number] & {
  pageCreatedAt: number;
  databaseId?: string;
  databaseCreatedAt?: number;
};
export interface WorkspaceCopyReceipt { requestHash: string; copies: string; targetWorkspaceId: string }

const actorRank = (pageId: string) => `COALESCE((${pagePermissionRankQuery(false, pageId, 'source_request.actor_id')}),0)`;

// Only advance through the actual same-workspace tree. The same CTE also
// authorizes the selected cohort in the transaction that registers the copy.
const sourceQuery = `
  source_request(actor_id,workspace_id,ids) AS (VALUES (?,?,?)),
  wanted AS (SELECT value AS id,CAST(key AS INTEGER) AS position FROM source_request,json_each(ids)),
  selected AS MATERIALIZED (
    SELECT page.id,page.parent_id,wanted.position FROM wanted JOIN pages_meta page ON page.id=wanted.id
    CROSS JOIN source_request WHERE page.workspace_id=source_request.workspace_id AND page.scope IN ('personal','team')
      AND ${actorRank('page.id')}>=1
  ),
  ancestry(root_id,id,parent_id) AS (
    SELECT id,id,parent_id FROM selected
    UNION
    SELECT child.root_id,parent.id,parent.parent_id FROM ancestry child
      JOIN pages_meta parent ON parent.id=child.parent_id CROSS JOIN source_request
      WHERE parent.workspace_id=source_request.workspace_id
  ),
  roots AS MATERIALIZED (
    SELECT selected.* FROM selected WHERE NOT EXISTS (
      SELECT 1 FROM ancestry path JOIN selected ancestor ON ancestor.id=path.id
        WHERE path.root_id=selected.id AND path.root_id<>path.id)
  ),
  tree(root_id,id) AS (
    SELECT id,id FROM roots
    UNION
    SELECT tree.root_id,child.id FROM tree JOIN pages_meta child ON child.parent_id=tree.id
      CROSS JOIN source_request WHERE child.workspace_id=source_request.workspace_id
  ),
  cohort AS MATERIALIZED (
    SELECT tree.root_id AS rootId,root.position AS rootPosition,(tree.root_id=tree.id) AS isRoot,
      p.id,p.title,p.parent_id AS parentId,parent.type AS parentType,owned.host_id AS sourceHostId,
      (${retiredPrimarySourceSql('p.id', 'p.created_at')}) AS primaryRetired,
      p.type,p.scope,p.owner_id AS ownerId,p.team_id AS teamId,
      p.icon,p.cover,p.sort_order AS sortOrder,p.created_at AS createdAt,
      body.type AS bodyType,body.content AS body,archive.archived_at AS archivedAt
    FROM tree JOIN roots root ON root.id=tree.root_id JOIN pages_meta p ON p.id=tree.id
      LEFT JOIN pages_meta parent ON parent.id=p.parent_id
      LEFT JOIN database_owned_sources owned ON owned.source_id=p.id
      LEFT JOIN page_content body ON body.page_id=p.id
      LEFT JOIN page_archives archive ON archive.page_id=p.id AND archive.page_created_at=p.created_at
  ),
  decision AS MATERIALIZED (
    SELECT CASE
      WHEN NOT EXISTS(SELECT 1 FROM workspace_members member WHERE member.workspace_id=source_request.workspace_id
        AND member.user_id=source_request.actor_id) THEN 'forbidden'
      WHEN (SELECT COUNT(*) FROM wanted)<>(SELECT COUNT(*) FROM selected) THEN 'notFound'
      WHEN EXISTS(SELECT 1 FROM selected page WHERE NOT EXISTS (
        SELECT 1 FROM ancestry WHERE root_id=page.id AND parent_id IS NULL)) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM roots root LEFT JOIN pages_meta parent ON parent.id=root.parent_id WHERE
        ${actorRank('root.id')}<4 OR (root.parent_id IS NOT NULL AND (
          parent.id IS NULL OR parent.workspace_id IS NOT source_request.workspace_id OR ${actorRank('parent.id')}<3)))
        THEN 'forbidden'
      WHEN EXISTS (SELECT 1 FROM roots root WHERE ${pageArchiveExistsSql('root.id')}) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM tree JOIN pages_meta page ON page.id=tree.id
        WHERE page.scope IS NULL OR page.scope NOT IN ('personal','team') OR NULLIF(page.wrapped_key,'') IS NOT NULL
          OR page.type NOT IN ('doc','database')) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM tree JOIN pages_meta child ON child.parent_id=tree.id
        WHERE child.workspace_id IS NOT source_request.workspace_id) THEN 'protected'
      WHEN EXISTS (SELECT 1 FROM roots root JOIN pages_meta parent ON parent.id=root.parent_id
        LEFT JOIN page_content body ON body.page_id=parent.id AND body.type='database'
        WHERE parent.type='database' AND NOT EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.rows') row
          WHERE row.value ->> '$.pageId'=root.id)) THEN 'protected'
    END AS fault FROM source_request
  )`;

export async function readWorkspaceCopySource(db: D1Database, workspaceId: string, actorId: string, ids: readonly string[]) {
  const response = await db.prepare(`WITH RECURSIVE ${sourceQuery}
    SELECT decision.fault,cohort.* FROM decision LEFT JOIN cohort ON decision.fault IS NULL
    ORDER BY rootPosition,isRoot DESC,id`).bind(actorId, workspaceId, JSON.stringify(ids))
    .all<WorkspaceCopySource & { fault: CopyFault | null }>();
  const fault = response.results[0]?.fault;
  if (fault || !response.results[0]?.id) throw new WorkspaceCopyError(fault ?? 'notFound');
  return response.results.map(({ fault: _fault, ...page }) => page);
}

export async function readWorkspaceCopyLinks(db: D1Database, pageIds: readonly string[]) {
  const result = await db.prepare(`WITH wanted(id) AS (SELECT value FROM json_each(?))
    SELECT link.id,link.source_id AS sourceId,link.page_id AS pageId,link.view_json AS viewJson,
      link.request_hash AS requestHash,link.host_kind AS hostKind
    FROM linked_database_views link JOIN wanted host ON host.id=link.page_id JOIN wanted source ON source.id=link.source_id
    ORDER BY link.rowid`).bind(JSON.stringify(pageIds)).all<WorkspaceCopyLink>();
  return result.results;
}

export function readWorkspaceCopyReceipt(db: D1Database, actorId: string, workspaceId: string, requestId: string) {
  return db.prepare(`SELECT request_hash AS requestHash,copies_json AS copies,target_workspace_id AS targetWorkspaceId
    FROM workspace_copy_requests WHERE actor_id=? AND source_workspace_id=? AND request_id=?`)
    .bind(actorId, workspaceId, requestId).first<WorkspaceCopyReceipt>();
}

export const workspaceCopyResult = (copies: readonly CopyCommitResult[]): WorkspaceCopyResult => ({
  copies: copies.map(({ sourceId, pageId, rowId }) => ({ sourceId, pageId, ...(rowId !== undefined && { rowId }) })),
});

export async function replayWorkspaceCopy(db: D1Database, actorId: string, requestHash: string, receipt: WorkspaceCopyReceipt) {
  if (receipt.requestHash !== requestHash) throw new WorkspaceCopyError('changed');
  const copies = JSON.parse(receipt.copies) as CopyCommitResult[];
  const live = await db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT COUNT(*) AS count FROM json_each(?) expected JOIN pages_meta p
      ON p.id=expected.value ->> '$.pageId' AND p.created_at=expected.value ->> '$.pageCreatedAt'
      CROSS JOIN actor WHERE p.workspace_id=? AND (${pagePermissionRankQuery(false, 'p.id', 'actor.id')})>=1
      AND EXISTS(SELECT 1 FROM workspace_members membership WHERE membership.workspace_id=p.workspace_id AND membership.user_id=actor.id)
      AND (expected.value ->> '$.rowId' IS NULL OR EXISTS(
        SELECT 1 FROM pages_meta destination JOIN page_content body ON body.page_id=destination.id AND body.type='database'
        JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.rows') row
        WHERE destination.id=expected.value ->> '$.databaseId' AND destination.created_at=expected.value ->> '$.databaseCreatedAt'
          AND destination.workspace_id=p.workspace_id AND destination.type='database' AND NULLIF(destination.wrapped_key,'') IS NULL
          AND destination.id=p.parent_id AND (${pagePermissionRankQuery(false, 'destination.id', 'actor.id')})>=1
          AND row.value ->> '$.id'=expected.value ->> '$.rowId' AND row.value ->> '$.pageId'=p.id
      ))`)
    .bind(actorId, receipt.copies, receipt.targetWorkspaceId).first<{ count: number }>();
  if (!copies.length || live?.count !== copies.length) throw new WorkspaceCopyError('changed');
  return workspaceCopyResult(copies);
}

const chunkBytes = 384 * 1024;
const sqliteValueLimit = 1_750_000;

function jsonChunks<T>(entries: readonly T[]) {
  const encoder = new TextEncoder();
  const result: string[] = [];
  let parts: string[] = [], bytes = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const length = encoder.encode(json).byteLength + 1;
    if (length > sqliteValueLimit) throw new WorkspaceCopyError('capacity');
    if (parts.length && bytes + length > chunkBytes) {
      result.push(`[${parts.join(',')}]`);
      parts = [];
      bytes = 2;
    }
    parts.push(json);
    bytes += length;
  }
  if (parts.length) result.push(`[${parts.join(',')}]`);
  return result;
}

interface CommitRequest {
  ids: readonly string[];
  requestId: string;
  requestHash: string;
  sourceWorkspace: string;
  target: LibraryDestinationPlacement;
  targetParameters: MoveParameters;
  source: WorkspaceCopySource[];
  sourceRowParents: WorkspaceCopyRowParent[];
  targetRows?: { snapshot: DatabaseSnapshot; rows: DbRow[] };
  entries: WorkspaceCopyEntry[];
  sourceLinks: WorkspaceCopyLink[];
  links: WorkspaceCopyLink[];
  assets: ReadonlyMap<string, string>;
  referencedMembers: string[];
  copies: CopyCommitResult[];
  stamp: number;
}

export async function commitWorkspaceCopy(db: D1Database, user: User, request: CommitRequest) {
  const { actorId, authorName } = workspaceActivityActor(user);
  const [ , targetWorkspace] = request.targetParameters;
  const commitId = crypto.randomUUID();
  const scoped = [actorId, request.sourceWorkspace, request.requestId, commitId];
  const receiptPredicate = 'actor_id=? AND source_workspace_id=? AND request_id=? AND commit_id=?';
  const committed = `EXISTS(SELECT 1 FROM workspace_copy_requests WHERE ${receiptPredicate})`;
  const structure = JSON.stringify(request.source.map(({ id, rootId, rootPosition }) => [id, rootId, rootPosition]));
  const reserve = db.prepare(`WITH RECURSIVE ${sourceQuery}
    INSERT INTO workspace_copy_requests(actor_id,source_workspace_id,target_workspace_id,request_id,request_hash,commit_id,order_base,copies_json)
    SELECT source_request.actor_id,source_request.workspace_id,?,?,?,?,COALESCE((
      SELECT MAX(p.sort_order) FROM pages_meta p
      WHERE p.workspace_id=? AND p.parent_id IS ? AND p.scope=?
        AND (CASE WHEN p.scope='team' THEN p.team_id IS ? ELSE p.owner_id=source_request.actor_id END)
    ),-1),? FROM source_request CROSS JOIN decision
    WHERE decision.fault IS NULL AND source_request.workspace_id IS NOT ?
      AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=? AND m.user_id=source_request.actor_id)
      AND ?=(SELECT json_group_array(json_array(id,rootId,rootPosition))
        FROM (SELECT id,rootId,rootPosition,isRoot FROM cohort ORDER BY rootPosition,isRoot DESC,id))
    ON CONFLICT(actor_id,source_workspace_id,request_id) DO NOTHING RETURNING commit_id`)
    .bind(actorId, request.sourceWorkspace, JSON.stringify(request.ids), targetWorkspace, request.requestId, request.requestHash, commitId,
      targetWorkspace, request.target.id, request.target.scope, request.target.teamId, JSON.stringify(request.copies),
      targetWorkspace, targetWorkspace, structure);
  const statements: D1PreparedStatement[] = [reserve,
    assertLibraryDestination(db, request.targetParameters, request.target, { sql: committed, values: scoped })];

  for (const chunk of jsonChunks(request.source)) statements.push(db.prepare(`
    SELECT CASE WHEN NOT (${committed}) OR NOT EXISTS(
      SELECT 1 FROM json_each(?) wanted LEFT JOIN pages_meta p ON p.id=wanted.value ->> '$.id'
      LEFT JOIN pages_meta parent ON parent.id=p.parent_id
      LEFT JOIN database_owned_sources owned ON owned.source_id=p.id
      LEFT JOIN page_content body ON body.page_id=p.id
      LEFT JOIN page_archives archive ON archive.page_id=p.id AND archive.page_created_at=p.created_at
      WHERE p.id IS NULL OR p.workspace_id IS NOT ?
        OR p.created_at IS NOT wanted.value ->> '$.createdAt' OR p.parent_id IS NOT wanted.value ->> '$.parentId'
        OR p.scope IS NOT wanted.value ->> '$.scope' OR p.team_id IS NOT wanted.value ->> '$.teamId'
        OR parent.type IS NOT wanted.value ->> '$.parentType' OR owned.host_id IS NOT wanted.value ->> '$.sourceHostId'
        OR (${retiredPrimarySourceSql('p.id', 'p.created_at')}) IS NOT wanted.value ->> '$.primaryRetired'
        OR p.owner_id IS NOT wanted.value ->> '$.ownerId' OR p.type IS NOT wanted.value ->> '$.type'
        OR p.title IS NOT wanted.value ->> '$.title' OR p.icon IS NOT wanted.value ->> '$.icon'
        OR p.cover IS NOT wanted.value ->> '$.cover' OR p.sort_order IS NOT wanted.value ->> '$.sortOrder'
        OR body.type IS NOT wanted.value ->> '$.bodyType' OR body.content IS NOT wanted.value ->> '$.body'
        OR archive.archived_at IS NOT wanted.value ->> '$.archivedAt' OR NULLIF(p.wrapped_key,'') IS NOT NULL
    ) THEN 1 ELSE json('workspace_copy_source_changed') END`).bind(...scoped, chunk, request.sourceWorkspace));

  for (const parent of request.sourceRowParents) statements.push(db.prepare(`
    SELECT CASE WHEN NOT (${committed}) OR EXISTS(
      SELECT 1 FROM pages_meta p JOIN page_content body ON body.page_id=p.id AND body.type='database'
      CROSS JOIN (SELECT ? AS id) actor
      WHERE p.id=? AND p.created_at=? AND p.workspace_id=? AND p.type='database'
        AND p.scope IN ('personal','team') AND NULLIF(p.wrapped_key,'') IS NULL AND body.content=?
        AND NOT ${pageArchiveExistsSql('p.id')}
        AND (${pagePermissionRankQuery(false, 'p.id', 'actor.id')})>=?
    ) THEN 1 ELSE json('workspace_copy_source_row_changed') END`)
    .bind(...scoped, actorId, parent.id, parent.createdAt, request.sourceWorkspace, parent.body, parent.minimumRank));

  for (const chunk of jsonChunks(request.sourceLinks)) statements.push(db.prepare(`
    SELECT CASE WHEN NOT (${committed}) OR NOT EXISTS(
      SELECT 1 FROM json_each(?) input LEFT JOIN linked_database_views source ON source.id=input.value ->> '$.id'
      WHERE source.id IS NULL OR source.page_id IS NOT input.value ->> '$.pageId'
        OR source.source_id IS NOT input.value ->> '$.sourceId' OR source.view_json IS NOT input.value ->> '$.viewJson'
        OR source.request_hash IS NOT input.value ->> '$.requestHash' OR source.host_kind IS NOT input.value ->> '$.hostKind'
    ) THEN 1 ELSE json('workspace_copy_link_changed') END`).bind(...scoped, chunk));

  if (request.assets.size) statements.push(db.prepare(`
    SELECT CASE WHEN NOT (${committed}) OR NOT EXISTS(
      SELECT 1 FROM json_each(?) asset LEFT JOIN uploaded_assets original ON original.asset_key=asset.value ->> '$[0]'
        LEFT JOIN uploaded_assets copy ON copy.asset_key=asset.value ->> '$[1]'
      WHERE (original.workspace_id IS NOT NULL AND original.workspace_id IS NOT ?)
        OR copy.workspace_id IS NOT ? OR copy.created_by IS NOT ?
    ) THEN 1 ELSE json('workspace_copy_attachment_changed') END`)
    .bind(...scoped, JSON.stringify([...request.assets]), request.sourceWorkspace, targetWorkspace, actorId));

  if (request.referencedMembers.length) statements.push(db.prepare(`
    SELECT CASE WHEN NOT (${committed}) OR NOT EXISTS(
      SELECT 1 FROM json_each(?) member WHERE NOT EXISTS(
        SELECT 1 FROM workspace_members m WHERE m.workspace_id=? AND m.user_id=member.value)
        OR NOT EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=? AND m.user_id=member.value)
    ) THEN 1 ELSE json('workspace_copy_member_changed') END`)
    .bind(...scoped, JSON.stringify(request.referencedMembers), request.sourceWorkspace, targetWorkspace));

  if (request.targetRows) {
    const { snapshot, rows } = request.targetRows;
    if (snapshot.data.rows.length + rows.length > 10_000) throw new WorkspaceCopyError('capacity');
    const token = crypto.randomUUID();
    try {
      statements.push(saveSnapshot(db, snapshot, { ...snapshot.data, rows: [...snapshot.data.rows, ...rows] },
        token, request.stamp, actorId, { sql: committed, values: scoped }));
    } catch (error) {
      if (error instanceof DatabaseRowMoveError && error.code === 'databaseCapacity') throw new WorkspaceCopyError('capacity');
      throw error;
    }
    statements.push(db.prepare(`SELECT CASE WHEN NOT (${committed}) OR (${wasSaved})
      THEN 1 ELSE json('workspace_copy_target_database_changed') END`).bind(...scoped, snapshot.page.id, token),
      ...verifyTransferReferences(db, snapshot.page, rows, snapshot.data.schema.properties, actorId, [snapshot.page.id, token]),
      ...snapshotSideEffects(db, snapshot, token, request.stamp, actorId, authorName));
  }

  for (const chunk of jsonChunks(request.entries.map(({ body: _body, ...entry }) => entry))) statements.push(db.prepare(`
    INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,workspace_id,sort_order,wrapped_key,created_at,updated_at)
    SELECT item.value ->> '$.id',item.value ->> '$.title',item.value ->> '$.parentId',item.value ->> '$.type',
      item.value ->> '$.icon',item.value ->> '$.cover',?,?,?,?,item.value ->> '$.order'+
        CASE WHEN item.value ->> '$.isRoot' THEN receipt.order_base ELSE 0 END,NULL,?,?
    FROM json_each(?) item JOIN workspace_copy_requests receipt ON ${receiptPredicate}`)
    .bind(request.target.scope, actorId, request.target.teamId, targetWorkspace, request.stamp, request.stamp, chunk, ...scoped));

  for (const chunk of jsonChunks(request.entries.map(({ id, type, body }) => ({ id, type, body })))) statements.push(db.prepare(`
    INSERT INTO page_content(page_id,type,content,updated_at)
    SELECT item.value ->> '$.id',item.value ->> '$.type',item.value ->> '$.body',?
    FROM json_each(?) item WHERE ${committed}`).bind(request.stamp, chunk, ...scoped));

  const ownedSources = request.entries.filter((entry) => entry.ownedSource)
    .map(({ id, parentId }) => [id, parentId]);
  for (const chunk of jsonChunks(ownedSources)) statements.push(db.prepare(`
    INSERT INTO database_owned_sources(source_id,host_id)
    SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?) WHERE ${committed}`).bind(chunk, ...scoped));
  for (const chunk of jsonChunks(request.entries.filter((entry) => entry.primaryRetired).map(({ id }) => id)))
    statements.push(db.prepare(`INSERT INTO database_retired_primary_sources(host_id,host_created_at)
      SELECT value,? FROM json_each(?) WHERE ${committed}`).bind(request.stamp, chunk, ...scoped));

  for (const chunk of jsonChunks(request.links)) statements.push(db.prepare(`
    INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind)
    SELECT item.value ->> '$.id',item.value ->> '$.sourceId',item.value ->> '$.pageId',item.value ->> '$.viewJson',
      item.value ->> '$.requestHash',item.value ->> '$.hostKind' FROM json_each(?) item WHERE ${committed}`).bind(chunk, ...scoped));

  const created = JSON.stringify(request.entries.map(({ id, archivedAt }) => [id, archivedAt]));
  statements.push(
    db.prepare(`INSERT INTO page_creators(page_id,page_created_at,user_id)
      SELECT value ->> '$[0]',?,? FROM json_each(?) WHERE ${committed}`).bind(request.stamp, actorId, created, ...scoped),
    db.prepare(`INSERT INTO page_last_editors(page_id,user_id,edited_at)
      SELECT value ->> '$[0]',?,? FROM json_each(?) WHERE ${committed}`).bind(actorId, request.stamp, created, ...scoped),
    db.prepare(`INSERT INTO page_archives(page_id,page_created_at,archived_at,actor_id)
      SELECT value ->> '$[0]',?,value ->> '$[1]',? FROM json_each(?)
      WHERE value ->> '$[1]' IS NOT NULL AND ${committed}`).bind(request.stamp, actorId, created, ...scoped),
    db.prepare(`INSERT INTO database_row_creators(database_id,database_created_at,row_id,user_id)
      SELECT page.id,page.created_at,row.value ->> '$.id',? FROM json_each(?) input JOIN pages_meta page ON page.id=input.value ->> '$[0]'
      JOIN page_content body ON body.page_id=page.id AND body.type='database'
      JOIN json_each(body.content,'$.rows') row WHERE row.value ->> '$.pageId' IS NULL AND ${committed}`)
      .bind(actorId, created, ...scoped),
    db.prepare(`INSERT INTO workspace_activity(id,workspace_id,page_id,kind,actor_id,author_name,created_at)
      SELECT lower(hex(randomblob(16))),?,value ->> '$.pageId','pageCreated',?,?,? FROM json_each(?) WHERE ${committed}`)
      .bind(targetWorkspace, actorId, authorName, request.stamp, JSON.stringify(request.copies), ...scoped),
  );
  if (statements.length > 85) throw new WorkspaceCopyError('capacity');
  const [registered] = await db.batch<{ commit_id: string }>(statements);
  return registered?.results[0]?.commit_id === commitId;
}
