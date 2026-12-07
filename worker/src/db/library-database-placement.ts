import { parseContent } from '../../../client/src/lib/editor/serialization';
import { normalizeDatabase, structureLockedFor } from '../lib/database';
import { containsLinkedView } from '../lib/database-linked';
import { getGroupProperty } from '../lib/database-grouping';
import type { DbData, DbRow, DbView } from '../lib/database-types';
import type { LibraryDatabasePlacement } from '../lib/library-move-types';
import { retiredPrimarySourceSql } from './database-owned-sources';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

const linkedPlacementSource = `FROM linked_database_views link CROSS JOIN actor
  JOIN pages_meta source ON source.id=link.source_id
  JOIN pages_meta host ON host.id=link.page_id AND host.workspace_id=source.workspace_id
  JOIN page_content host_body ON host_body.page_id=host.id AND host_body.type=host.type
  WHERE link.id=? AND source.id=? AND source.workspace_id=? AND host.id<>source.id
    AND host.type=CASE link.host_kind WHEN 'database' THEN 'database' ELSE 'doc' END
    AND NULLIF(host.wrapped_key,'') IS NULL AND NOT ${pageArchiveExistsSql('host.id')}
    AND NOT ${retiredPrimarySourceSql('source.id', 'source.created_at')}
    AND COALESCE((${pagePermissionRankQuery(false, 'host.id', 'actor.id')}),0)>=3`;
const actorCte = 'WITH actor(id) AS (VALUES (?))';

interface StoredLinkedPlacement {
  pageId: string;
  createdAt: number;
  type: 'doc' | 'database';
  document: string;
  viewJson: string;
}

export async function readLibraryDatabaseLinkedPlacement(
  db: D1Database, actorId: string, workspaceId: string, databaseId: string, viewId: string,
) {
  const link = await db.prepare(`${actorCte} SELECT host.id AS pageId,host.created_at AS createdAt,
    host.type AS type,host_body.content AS document,link.view_json AS viewJson
    ${linkedPlacementSource}`)
    .bind(actorId, viewId, databaseId, workspaceId).first<StoredLinkedPlacement>();
  if (!link) return;
  if (link.type === 'doc') {
    if (!link.document.includes(viewId) || !containsLinkedView(parseContent(link.document), viewId)) return;
  } else if (structureLockedFor(normalizeDatabase(JSON.parse(link.document)), actorId)) return;
  return link;
}

export function libraryDatabaseLinkedPlacementGuard(
  actorId: string, workspaceId: string, databaseId: string, viewId: string, linked: StoredLinkedPlacement,
) {
  return {
    sql: `AND EXISTS(${actorCte} SELECT 1 ${linkedPlacementSource}
      AND host.id=? AND host.created_at=? AND host.type=? AND host_body.content=? AND link.view_json=?)`,
    values: [actorId, viewId, databaseId, workspaceId, linked.pageId, linked.createdAt, linked.type, linked.document, linked.viewJson],
  };
}

export function planLibraryDatabasePlacement(
  data: DbData, added: DbRow[], placement: LibraryDatabasePlacement, view: DbView,
) {
  if (view.type !== 'table' || getGroupProperty(data, view)) return;
  const anchor = 'rowId' in placement ? data.rows.find(({ id }) => id === placement.rowId) : undefined;
  if ('rowId' in placement && !anchor) return;
  const parentRowId = data.subItemsEnabled && view.subItemsDisplay !== 'flat' ? anchor?.parentRowId : undefined;
  const incoming = parentRowId ? added.map((row) => ({ ...row, parentRowId })) : added;
  const incomingIds = incoming.map(({ id }) => id);
  const baseIds = data.rows.map(({ id }) => id);
  const insertionIndex = (ids: string[]) => 'rowId' in placement
    ? ids.indexOf(placement.rowId) + Number(placement.position === 'after')
    : placement.position === 'first' ? 0 : ids.length;
  const baseIndex = insertionIndex(baseIds);
  const rows = [...data.rows.slice(0, baseIndex), ...incoming, ...data.rows.slice(baseIndex)];
  const baseSet = new Set(baseIds);
  const order = [...new Set([...(view.rowOrder ?? []), ...baseIds])].filter((id) => baseSet.has(id));
  order.splice(insertionIndex(order), 0, ...incomingIds);
  return { rows, view: { ...view, rowOrder: order } };
}
