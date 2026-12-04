import { normalizeDatabase } from '../lib/database';
import { rowTransferCells, rowTransferProperties } from '../lib/database-row-transfer';
import type { DbData, DbRow } from '../lib/database-types';
import { copyWorkspacePropertyValue, type WorkspaceCopyContentMaps } from '../lib/workspace-copy-content';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';
import { WorkspaceCopyError, type WorkspaceCopySource } from './workspace-copy-storage';

export interface WorkspaceCopyRowParent {
  id: string;
  createdAt: number;
  body: string;
  minimumRank: 3 | 4;
}

export interface WorkspaceCopySourceRow { data: DbData; row: DbRow }
export interface WorkspaceCopyRoot { sourceId: string; pageId: string; title: string }

function parseSourceDatabase(body: string | null): DbData {
  if (body === null) throw new WorkspaceCopyError('protected');
  try { return normalizeDatabase(JSON.parse(body)); } catch { throw new WorkspaceCopyError('protected'); }
}

export async function readWorkspaceCopyLogicalRows(
  db: D1Database, workspaceId: string, actorId: string, databaseId: string, ids: readonly string[],
) {
  const parent = await db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT parent.id,parent.created_at AS createdAt,body.content AS body,
      COALESCE((${pagePermissionRankQuery(false, 'parent.id', 'actor.id')}),0) AS rank,
      ${pageArchiveExistsSql('parent.id')} AS archived, NULLIF(parent.wrapped_key,'') IS NOT NULL AS protected
    FROM pages_meta parent CROSS JOIN actor LEFT JOIN page_content body ON body.page_id=parent.id AND body.type='database'
    WHERE parent.id=? AND parent.workspace_id=? AND parent.type='database' AND parent.scope IN ('personal','team')`)
    .bind(actorId, databaseId, workspaceId).first<Omit<WorkspaceCopyRowParent, 'body' | 'minimumRank'> & {
      body: string | null; rank: number; archived: 0 | 1; protected: 0 | 1;
    }>();
  if (!parent?.rank) throw new WorkspaceCopyError('notFound');
  if (parent.rank < 3) throw new WorkspaceCopyError('forbidden');
  if (parent.archived || parent.protected) throw new WorkspaceCopyError('protected');
  const data = parseSourceDatabase(parent.body);
  const indexed = new Map(data.rows.map((row) => [row.id, row]));
  const rows = ids.map((id) => {
    const row = indexed.get(id);
    if (!row) throw new WorkspaceCopyError('notFound');
    return row;
  });
  const minimumRank = rows.some(({ pageId }) => !pageId) ? 4 : 3;
  if (parent.rank < minimumRank) throw new WorkspaceCopyError('forbidden');
  const materializedIds = rows.flatMap(({ pageId }) => pageId ? [pageId] : []);
  if (new Set(materializedIds).size !== materializedIds.length) throw new WorkspaceCopyError('protected');
  const { id, createdAt, body } = parent;
  const titleId = data.schema.properties.find(({ type }) => type === 'title')!.id;
  return {
    ids: materializedIds,
    parents: [{ id, createdAt, body: body!, minimumRank }] satisfies WorkspaceCopyRowParent[],
    rows,
    titleId,
    sourceRows: new Map(rows.map((row) => [row.id, { data, row }])),
  };
}

export async function readWorkspaceCopySourceRows(
  db: D1Database, workspaceId: string, actorId: string, roots: readonly WorkspaceCopySource[],
) {
  const items = roots.filter(({ parentType }) => parentType === 'database');
  const parentIds = [...new Set(items.map(({ parentId }) => parentId!))];
  const sourceRows = new Map<string, WorkspaceCopySourceRow>();
  if (!parentIds.length) return { parents: [], sourceRows };
  const { results: parents } = await db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT parent.id,parent.created_at AS createdAt,body.content AS body,3 AS minimumRank
    FROM json_each(?) requested JOIN pages_meta parent ON parent.id=requested.value
    JOIN page_content body ON body.page_id=parent.id AND body.type='database' CROSS JOIN actor
    WHERE parent.workspace_id=? AND parent.type='database' AND NULLIF(parent.wrapped_key,'') IS NULL
      AND (${pagePermissionRankQuery(false, 'parent.id', 'actor.id')})>=3`)
    .bind(actorId, JSON.stringify(parentIds), workspaceId).all<WorkspaceCopyRowParent>();
  if (parents.length !== parentIds.length) throw new WorkspaceCopyError('changed');
  for (const parent of parents) {
    const data = parseSourceDatabase(parent.body);
    for (const page of items.filter(({ parentId }) => parentId === parent.id)) {
      const matches = data.rows.filter(({ pageId }) => pageId === page.id);
      if (matches.length !== 1) throw new WorkspaceCopyError('changed');
      sourceRows.set(page.id, { data, row: matches[0]! });
    }
  }
  return { parents, sourceRows };
}

export function planWorkspaceCopyDestinationRows(
  target: DbData, roots: readonly WorkspaceCopyRoot[], sourceRows: ReadonlyMap<string, WorkspaceCopySourceRow>,
  maps: WorkspaceCopyContentMaps, actorId: string, stamp: number,
) {
  if (target.rows.length + roots.length > 10_000) throw new WorkspaceCopyError('capacity');
  const date = new Date(stamp).toISOString();
  const titlePropertyId = target.schema.properties.find(({ type }) => type === 'title')!.id;
  const reserved = new Set(target.rows.map(({ id }) => id));
  return roots.map<DbRow>((page) => {
    const source = sourceRows.get(page.sourceId);
    let cells: DbRow['cells'] = {};
    if (source) {
      const { mappings } = rowTransferProperties(source.data, target, [source.row], false);
      const copiedValues: DbRow['cells'] = {};
      for (const property of source.data.schema.properties) {
        const value = source.row.cells[property.id];
        if (value === undefined || !mappings.has(property.id) || property.type === 'relation') continue;
        const copied = copyWorkspacePropertyValue(property, value, maps);
        if (copied !== undefined) copiedValues[property.id] = copied;
      }
      const { cellsByRow } = rowTransferCells(source.data, [{ ...source.row, cells: copiedValues }], mappings, {
        relations: new Map(), people: maps.userIds ?? new Set<string>(), invalidFiles: new Set<string>(), statusFallback: false,
      });
      cells = cellsByRow.get(source.row.id) ?? {};
    }
    let id = crypto.randomUUID();
    while (reserved.has(id)) id = crypto.randomUUID();
    reserved.add(id);
    return {
      id, pageId: page.pageId, cells: { ...cells, [titlePropertyId]: page.title },
      createdAt: date, updatedAt: date, createdBy: actorId, updatedBy: actorId,
    };
  });
}
