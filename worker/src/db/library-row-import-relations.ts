import { databaseRelationLimitsAllowChanges, normalizeDatabase } from '../lib/database';
import type { DbData, DbRow } from '../lib/database-types';
import type { Page } from '../types';
import { canCreateDatabaseRelation, databaseRelationWriteGuard } from './database-relation-create';
import { pageArchiveExistsSql } from './page-archives';
import { recordPageEditor } from './page-editors';
import { getPage, getPageContent } from './pages';
import { recordWorkspaceActivity } from './workspace-activity';

interface ExternalImportEdge {
  sourcePropertyId: string;
  importedRowId: string;
  targetDatabaseId: string;
  targetPropertyId: string;
  targetRowId: string;
}

export interface ExternalImportBacklink extends ExternalImportEdge {
  databaseCreatedAt: number;
  rowCreatedAt: string;
  hadValue: boolean;
}

interface ExternalImportWrite {
  page: Page;
  raw: string;
  content: string;
  rowPageIds: string[];
}

interface ExternalImportPlan {
  writes: ExternalImportWrite[];
  backlinks: ExternalImportBacklink[];
}

export function libraryExternalImportEdges(databaseId: string, data: DbData, imported: readonly DbRow[]) {
  const properties = data.schema.properties.flatMap(({ id, relation }) =>
    relation?.inversePropertyId && !relation.inverseArchiveId && relation.databaseId !== databaseId ? [{
      id, targetDatabaseId: relation.databaseId, targetPropertyId: relation.inversePropertyId,
    }] : []);
  return imported.flatMap((row) => properties.flatMap(({ id, targetDatabaseId, targetPropertyId }) => {
    const value = row.cells[id];
    return Array.isArray(value) ? value.flatMap((targetRowId): ExternalImportEdge[] => typeof targetRowId === 'string' ? [{
      sourcePropertyId: id, importedRowId: row.id, targetDatabaseId, targetPropertyId, targetRowId,
    }] : []) : [];
  }));
}

const edgeIdentity = (edge: ExternalImportEdge) => JSON.stringify([
  edge.sourcePropertyId, edge.importedRowId, edge.targetDatabaseId, edge.targetPropertyId, edge.targetRowId,
]);

const activeRowPages = `NOT EXISTS(SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS(
  SELECT 1 FROM pages_meta child WHERE child.id=wanted.value AND child.parent_id=? AND child.workspace_id=?
    AND child.type='doc' AND child.scope IN ('personal','team') AND NULLIF(child.wrapped_key,'') IS NULL
    AND NOT ${pageArchiveExistsSql('child.id')}))`;

/** Plan append-only edge changes against current peer bodies. Undo may keep other links added since import. */
export async function planLibraryExternalBacklinks(
  db: D1Database, edges: readonly ExternalImportEdge[],
  { databaseId, workspaceId, actorId, stamp, token }: {
    databaseId: string; workspaceId: string; actorId: string; stamp: number; token: string;
  }, history?: { undo: boolean; backlinks: readonly ExternalImportBacklink[] },
): Promise<ExternalImportPlan | 'databaseChanged' | 'forbidden' | 'databaseCapacity'> {
  const expected = history && new Map(history.backlinks.map((edge) => [edgeIdentity(edge), edge]));
  if (history && (expected?.size !== history.backlinks.length || expected.size !== edges.length)) return 'databaseChanged';
  const undo = history?.undo === true;
  const byDatabase = new Map<string, ExternalImportEdge[]>();
  for (const edge of edges) {
    const bucket = byDatabase.get(edge.targetDatabaseId);
    if (bucket) bucket.push(edge);
    else byDatabase.set(edge.targetDatabaseId, [edge]);
  }
  const writes: ExternalImportWrite[] = [];
  const backlinks: ExternalImportBacklink[] = [];
  for (const [targetId, targetEdges] of byDatabase) {
    const page = await getPage(db, targetId);
    if (!page || page.workspaceId !== workspaceId || !await canCreateDatabaseRelation(db, page, actorId)) return 'forbidden';
    const stored = await getPageContent(db, targetId);
    if (stored?.type !== 'database') return 'databaseChanged';
    let data: DbData;
    try { data = normalizeDatabase(JSON.parse(stored.content)); } catch { return 'databaseChanged'; }
    const properties = new Map(data.schema.properties.map((property) => [property.id, property]));
    const originalRows = new Map(data.rows.map((row) => [row.id, row]));
    const rows = new Map(originalRows);
    const rowPageIds = new Set<string>();
    for (const edge of targetEdges) {
      const inverse = properties.get(edge.targetPropertyId)?.relation;
      const row = rows.get(edge.targetRowId);
      if (inverse?.databaseId !== databaseId || inverse.inversePropertyId !== edge.sourcePropertyId || inverse.inverseArchiveId || !row)
        return 'databaseChanged';
      const previous = expected?.get(edgeIdentity(edge));
      if (history && (!previous || previous.databaseCreatedAt !== page.createdAt || previous.rowCreatedAt !== row.createdAt))
        return 'databaseChanged';
      if (row.pageId) rowPageIds.add(row.pageId);

      const cell = row.cells[edge.targetPropertyId];
      if (cell !== undefined && !Array.isArray(cell)) return 'databaseChanged';
      const values = cell ?? [];
      if (values.includes(edge.importedRowId) !== undo || (!undo && inverse.limit === 1 && values.length)) return 'databaseChanged';
      const next = undo ? values.filter((id) => id !== edge.importedRowId) : [...values, edge.importedRowId];
      const cells = { ...row.cells };
      if (undo && !previous?.hadValue && !next.length) delete cells[edge.targetPropertyId];
      else cells[edge.targetPropertyId] = next;
      rows.set(row.id, { ...row, cells, updatedAt: new Date(Math.max(Date.parse(row.updatedAt), stamp)).toISOString(), updatedBy: actorId });
      const hadValue = originalRows.get(row.id)?.cells[edge.targetPropertyId] !== undefined;
      backlinks.push(previous ?? { ...edge, databaseCreatedAt: page.createdAt, rowCreatedAt: row.createdAt, hadValue });
    }
    const materialized = [...rowPageIds];
    if (materialized.length && !await db.prepare(`SELECT 1 WHERE ${activeRowPages}`)
      .bind(JSON.stringify(materialized), page.id, workspaceId).first()) return 'databaseChanged';
    let next: DbData;
    try { next = normalizeDatabase({ ...data, rows: [...rows.values()], revision: data.revision + 1 }); }
    catch { return 'databaseCapacity'; }
    if (!databaseRelationLimitsAllowChanges(data, next)) return 'databaseChanged';
    const content = JSON.stringify({ ...next, _commit: token });
    if (new TextEncoder().encode(content).byteLength > 4 * 1024 * 1024) return 'databaseCapacity';
    writes.push({ page, raw: stored.content, content, rowPageIds: materialized });
  }
  return { writes, backlinks };
}

const hasCommit = "EXISTS(SELECT 1 FROM page_content committed WHERE page_id=? AND content ->> '_commit'=?)";

export function writeLibraryExternalBacklinks(db: D1Database, writes: readonly ExternalImportWrite[],
  { databaseId, token, actorId, authorName, stamp }: {
    databaseId: string; token: string; actorId: string; authorName: string; stamp: number;
  },
) {
  return writes.flatMap(({ page, raw, content, rowPageIds }) => {
    const guard = databaseRelationWriteGuard(page, actorId);
    const rowGuard = rowPageIds.length ? `AND ${activeRowPages}` : '';
    return [
      db.prepare(`UPDATE page_content SET content=?,updated_at=MAX(updated_at,?)
        WHERE page_id=? AND type='database' AND content=? AND ${hasCommit} AND ${guard.sql} ${rowGuard}`)
        .bind(content, stamp, page.id, raw, databaseId, token, ...guard.values,
          ...(rowPageIds.length ? [JSON.stringify(rowPageIds), page.id, page.workspaceId] : [])),
      recordWorkspaceActivity(db, { pageId: page.id, kind: 'databaseEdited', actorId, authorName, createdAt: stamp, requireChange: true }),
      db.prepare(`SELECT CASE WHEN NOT (${hasCommit}) OR ${hasCommit} THEN 1 ELSE json('library_external_backlink_conflict') END`)
        .bind(databaseId, token, page.id, token),
      db.prepare(`UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=? AND ${hasCommit}`)
        .bind(stamp, page.id, page.id, token),
      recordPageEditor(db, page.id, actorId, stamp, true),
      db.prepare(`INSERT INTO page_history(page_id,filename,content,created_at)
        SELECT ?,?,?,? WHERE ${hasCommit} AND NOT EXISTS(SELECT 1 FROM page_history WHERE page_id=? AND created_at>?)`)
        .bind(page.id, `${stamp}-${token}.json`, raw, stamp, page.id, token, page.id, stamp - 30_000),
      db.prepare(`DELETE FROM page_history WHERE page_id=? AND ${hasCommit} AND filename NOT IN(
        SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC LIMIT 20)`)
        .bind(page.id, page.id, token, page.id),
    ];
  });
}
