import { normalizeDatabase } from '../lib/database';
import { rowTransferCells, rowTransferProperties } from '../lib/database-row-transfer';
import type { DbData, DbRow } from '../lib/database-types';
import { copyWorkspacePropertyValue, type WorkspaceCopyContentMaps } from '../lib/workspace-copy-content';
import { pagePermissionRankQuery } from './permissions';
import { WorkspaceCopyError, type WorkspaceCopySource } from './workspace-copy-storage';

export interface WorkspaceCopyRowParent {
  id: string;
  createdAt: number;
  body: string;
}

export interface WorkspaceCopySourceRow { data: DbData; row: DbRow }

export async function readWorkspaceCopySourceRows(
  db: D1Database, workspaceId: string, actorId: string, roots: readonly WorkspaceCopySource[],
) {
  const items = roots.filter(({ parentType }) => parentType === 'database');
  const parentIds = [...new Set(items.map(({ parentId }) => parentId!))];
  const sourceRows = new Map<string, WorkspaceCopySourceRow>();
  if (!parentIds.length) return { parents: [], sourceRows };
  const { results: parents } = await db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT parent.id,parent.created_at AS createdAt,body.content AS body
    FROM json_each(?) requested JOIN pages_meta parent ON parent.id=requested.value
    JOIN page_content body ON body.page_id=parent.id AND body.type='database' CROSS JOIN actor
    WHERE parent.workspace_id=? AND parent.type='database' AND NULLIF(parent.wrapped_key,'') IS NULL
      AND (${pagePermissionRankQuery(false, 'parent.id', 'actor.id')})>=3`)
    .bind(actorId, JSON.stringify(parentIds), workspaceId).all<WorkspaceCopyRowParent>();
  if (parents.length !== parentIds.length) throw new WorkspaceCopyError('changed');
  for (const parent of parents) {
    let data: DbData;
    try { data = normalizeDatabase(JSON.parse(parent.body)); } catch { throw new WorkspaceCopyError('protected'); }
    for (const page of items.filter(({ parentId }) => parentId === parent.id)) {
      const matches = data.rows.filter(({ pageId }) => pageId === page.id);
      if (matches.length !== 1) throw new WorkspaceCopyError('changed');
      sourceRows.set(page.id, { data, row: matches[0]! });
    }
  }
  return { parents, sourceRows };
}

export function planWorkspaceCopyDestinationRows(
  target: DbData, roots: readonly WorkspaceCopySource[], sourceRows: ReadonlyMap<string, WorkspaceCopySourceRow>,
  maps: WorkspaceCopyContentMaps, actorId: string, stamp: number,
) {
  if (target.rows.length + roots.length > 10_000) throw new WorkspaceCopyError('capacity');
  const date = new Date(stamp).toISOString();
  const titlePropertyId = target.schema.properties.find(({ type }) => type === 'title')!.id;
  const reserved = new Set(target.rows.map(({ id }) => id));
  return roots.map<DbRow>((page) => {
    const source = sourceRows.get(page.id);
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
      id, pageId: maps.pageIds.get(page.id)!, cells: { ...cells, [titlePropertyId]: page.title },
      createdAt: date, updatedAt: date, createdBy: actorId, updatedBy: actorId,
    };
  });
}
