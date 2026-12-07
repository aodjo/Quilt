import type { Page } from '../types';
import type { DbRow } from '../lib/database-types';
import { retiredPrimarySourceSql } from './database-owned-sources';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank } from './permissions';

export function databaseRelationWriteGuard(page: Page, actorId: string) {
  const sql = `EXISTS (SELECT 1 FROM pages_meta live
    WHERE live.id=? AND live.created_at=? AND live.workspace_id IS ? AND live.type='database'
      AND NULLIF(live.wrapped_key,'') IS NULL
      AND NOT ${retiredPrimarySourceSql('live.id', 'live.created_at')}
      AND NOT ${pageArchiveExistsSql('live.id')}
      AND (${pagePermissionRankQuery(false, 'live.id')})>=?)`;
  return { sql, values: [page.id, page.createdAt, page.workspaceId ?? null,
    actorId, actorId, actorId, actorId, permissionRank('edit')] };
}

export async function canCreateDatabaseRelation(db: D1Database, page: Page, actorId: string) {
  const guard = databaseRelationWriteGuard(page, actorId);
  return !!await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first();
}

function activeSourceRowPage(source: Page, pageId: string) {
  const sql = `EXISTS (SELECT 1 FROM pages_meta child
    WHERE child.id=? AND child.parent_id=? AND child.workspace_id IS ? AND child.type='doc'
      AND child.scope IN ('personal','team') AND NULLIF(child.wrapped_key,'') IS NULL
      AND NOT ${pageArchiveExistsSql('child.id')})`;
  return { sql, values: [pageId, source.id, source.workspaceId ?? null] };
}

export async function canLinkCreatedRelationToRow(db: D1Database, source: Page, rowPageId?: string) {
  if (!rowPageId) return true;
  const guard = activeSourceRowPage(source, rowPageId);
  return !!await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first();
}

export function databaseRelationCreateReceipt(db: D1Database, source: Page, requestId: string) {
  return db.prepare(`SELECT actor_id,request_hash,target_id,target_created_at,row_id,row_created_at
    FROM database_relation_creates WHERE source_id=? AND source_created_at=? AND request_id=?`)
    .bind(source.id, source.createdAt, requestId).first<{
      actor_id: string; request_hash: string; target_id: string; target_created_at: number; row_id: string; row_created_at: string;
    }>();
}

export function checkedRelationCreateReceipt(
  db: D1Database,
  source: Page,
  target: Page,
  row: Pick<DbRow, 'id' | 'createdAt'>,
  { actorId, requestId, requestHash, sourceRowPageId, relatedPages = [] }: {
    actorId: string; requestId: string; requestHash: string; sourceRowPageId?: string; relatedPages?: readonly Page[];
  },
  writes: ReadonlyArray<{ id: string; token: string }>,
) {
  const pages = new Map([source, target, ...relatedPages].map((page) => [page.id, page]));
  const guards = [...pages.values()].map((page) => databaseRelationWriteGuard(page, actorId));
  if (sourceRowPageId) guards.push(activeSourceRowPage(source, sourceRowPageId));
  const committed = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";
  // A missing token or revoked guard produces NULL and rolls back every prepared write and side effect.
  return db.prepare(`INSERT INTO database_relation_creates
    (source_id,source_created_at,request_id,actor_id,request_hash,target_id,target_created_at,row_id,row_created_at)
    VALUES (?,?,?,?,CASE WHEN ${writes.map(() => committed).join(' AND ')}
      AND ${guards.map(({ sql }) => sql).join(' AND ')} THEN ? END,?,?,?,?)`)
    .bind(source.id, source.createdAt, requestId, actorId, ...writes.flatMap(({ id, token }) => [id, token]),
      ...guards.flatMap(({ values }) => values), requestHash, target.id, target.createdAt, row.id, row.createdAt);
}

export function isDatabaseRelationCreateConflict(error: unknown) {
  return error instanceof Error &&
    /(?:NOT NULL constraint failed: database_relation_creates\.request_hash|UNIQUE constraint failed: database_relation_creates\.source_id)/.test(error.message);
}
