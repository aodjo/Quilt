import type { DbRow } from '../lib/database-types';
import type { PageArchiveStatus } from '../lib/page-archive-types';
import type { Page } from '../types';
import { getPage } from './pages';
import { pagePermission, pagePermissionRankQuery, permissionRank } from './permissions';

function archiveLineage(pageExpr: string) {
  return `WITH RECURSIVE archive_lineage(id,parent_id,workspace_id,created_at,depth,visited) AS (
    SELECT id,parent_id,workspace_id,created_at,0,'/'||hex(id)||'/' FROM pages_meta WHERE id=${pageExpr}
    UNION ALL
    SELECT parent.id,parent.parent_id,parent.workspace_id,parent.created_at,path.depth+1,path.visited||hex(parent.id)||'/'
    FROM pages_meta parent JOIN archive_lineage path ON parent.id=path.parent_id AND parent.workspace_id IS path.workspace_id
    WHERE instr(path.visited,'/'||hex(parent.id)||'/')=0
  )`;
}

const archiveSource = `FROM archive_lineage path JOIN page_archives marker
  ON marker.page_id=path.id AND marker.page_created_at=path.created_at`;

/** SQL boolean for the exact live page and its ancestry in the same workspace. */
export function pageArchiveExistsSql(pageExpr: string) {
  return `EXISTS(${archiveLineage(pageExpr)} SELECT 1 ${archiveSource})`;
}

/** The caller has already authorized reading the requested page. */
export async function readPageArchive(db: D1Database, page: Page, actorId: string): Promise<PageArchiveStatus | null> {
  const marker = await db.prepare(`${archiveLineage('(SELECT id FROM pages_meta WHERE id=? AND created_at=? AND workspace_id IS ?)')}
    SELECT marker.page_id AS pageId,marker.page_created_at AS generation,marker.archived_at AS archivedAt,
      COALESCE(NULLIF(trim(actor.name),''),NULLIF(trim(actor.username),'')) AS actorName
    ${archiveSource} LEFT JOIN users actor ON actor.id=marker.actor_id
    ORDER BY path.depth LIMIT 1`).bind(page.id, page.createdAt, page.workspaceId ?? null)
    .first<{ pageId: string; generation: number; archivedAt: number; actorName: string | null }>();
  if (!marker) return null;
  const inherited = marker.pageId !== page.id;
  const source = inherited ? await getPage(db, marker.pageId) : page;
  const access = source?.createdAt === marker.generation && source.workspaceId === page.workspaceId
    ? await pagePermission(db, actorId, source, !inherited) : null;
  return {
    pageId: access ? marker.pageId : page.id,
    archivedAt: marker.archivedAt,
    ...(access && marker.actorName && { actorName: marker.actorName }),
    ...(inherited && { inherited: true }),
    canUnarchive: !inherited && permissionRank(access) >= permissionRank('edit'),
  };
}

export async function setPageArchive(db: D1Database, page: Page, actorId: string, archived: boolean): Promise<boolean> {
  const target = `FROM pages_meta p WHERE p.id=? AND p.created_at=? AND p.workspace_id IS ? AND p.wrapped_key IS ?
    AND EXISTS(SELECT 1 FROM users WHERE id=?) AND (${pagePermissionRankQuery(!page.wrappedKey, 'p.id')})>=?`;
  const guard = [page.id, page.createdAt, page.workspaceId ?? null, page.wrappedKey ?? null,
    actorId, actorId, actorId, actorId, actorId, permissionRank('edit')];
  const current = db.prepare(`SELECT 1 AS permitted ${target}`).bind(...guard);
  const action = archived
    ? db.prepare(`INSERT INTO page_archives(page_id,page_created_at,archived_at,actor_id)
        SELECT p.id,p.created_at,?,? ${target} AND NOT ${pageArchiveExistsSql('p.id')}
        ON CONFLICT(page_id,page_created_at) DO NOTHING`).bind(Date.now(), actorId, ...guard)
    : db.prepare(`DELETE FROM page_archives WHERE page_id=? AND page_created_at=? AND EXISTS(SELECT 1 ${target})`)
        .bind(page.id, page.createdAt, ...guard);
  const [checked] = await db.batch<{ permitted: number }>([current, action]);
  return checked?.results[0]?.permitted === 1;
}

/** Directly archived row documents in this database, separate from a containing page's archive. */
export function databaseArchivedRowQuery(database: Page, rows: DbRow[]) {
  const materialized = rows.flatMap(({ id, pageId }) => pageId ? [[id, pageId]] : []);
  if (!materialized.length) return;
  return {
    sql: `SELECT item.value ->> '$[0]' AS rowId
    FROM json_each(?) item JOIN pages_meta child ON child.id=item.value ->> '$[1]'
    JOIN page_archives marker ON marker.page_id=child.id AND marker.page_created_at=child.created_at
    WHERE child.parent_id=? AND child.workspace_id IS ? AND child.type='doc'`,
    values: [JSON.stringify(materialized), database.id, database.workspaceId ?? null],
  };
}

export async function databaseArchivedRowIds(db: D1Database, database: Page, rows: DbRow[]): Promise<string[]> {
  const query = databaseArchivedRowQuery(database, rows);
  if (!query) return [];
  const { results } = await db.prepare(query.sql).bind(...query.values).all<{ rowId: string }>();
  return results.map(({ rowId }) => rowId);
}
