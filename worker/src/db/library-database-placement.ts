import { parseContent } from '../../../client/src/lib/editor/serialization';
import { normalizeDatabase, structureLockedFor } from '../lib/database';
import { containsLinkedView } from '../lib/database-linked';
import {
  canImportIntoDatabaseGroup, databaseFixedGroupMembers, databaseGroupMembers,
  databaseGroupMultiMode, databaseGroupToday, getGroupProperty,
} from '../lib/database-grouping';
import { databaseRowValue } from '../lib/database-chart';
import { validDatabaseDay, viewDateProperty } from '../lib/database-date';
import { supportsNestedSubItems, type DbData, type DbGroupSettings, type DbProperty, type DbRow, type DbValue, type DbView } from '../lib/database-types';
import type { LibraryDatabaseDropGroup, LibraryDatabasePlacement } from '../lib/library-move-types';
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

const relatedPlacementRows = `FROM pages_meta target CROSS JOIN actor
  JOIN page_content body ON body.page_id=target.id AND body.type='database'
  JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.rows') row
  LEFT JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content ELSE '{}' END,'$.schema.properties') title
    ON title.value ->> '$.type'='title'
  LEFT JOIN pages_meta child ON child.id=row.value ->> '$.pageId' AND child.parent_id=target.id
    AND child.workspace_id=target.workspace_id AND child.type='doc' AND child.wrapped_key IS NULL
  WHERE target.id=? AND target.workspace_id=? AND target.type='database' AND NULLIF(target.wrapped_key,'') IS NULL
    AND NOT ${retiredPrimarySourceSql('target.id', 'target.created_at')}
    AND COALESCE((${pagePermissionRankQuery(true, 'target.id', 'actor.id')}),0)>=1
    AND COALESCE(child.title, (row.value -> 'cells') ->> COALESCE(title.value ->> '$.id','title'), '')<>''`;

export async function readLibraryDatabaseRelationMembers(
  db: D1Database, actorId: string, workspaceId: string, relatedDatabaseId: string,
) {
  const { results } = await db.prepare(`${actorCte} SELECT row.value ->> '$.id' AS id ${relatedPlacementRows}`)
    .bind(actorId, relatedDatabaseId, workspaceId).all<{ id: string }>();
  return new Set(results.map(({ id }) => id));
}

export function libraryDatabaseRelationGuard(actorId: string, workspaceId: string, relatedDatabaseId: string, rowId: string) {
  return {
    sql: `AND EXISTS(${actorCte} SELECT 1 ${relatedPlacementRows} AND row.value ->> '$.id'=?)`,
    values: [actorId, relatedDatabaseId, workspaceId, rowId],
  };
}

function groupImport(
  data: DbData, view: DbView, property: DbProperty, group: LibraryDatabaseDropGroup,
  rawSettings: DbGroupSettings | null | undefined, anchor: DbRow | undefined, stamp: number, available?: ReadonlySet<string>,
) {
  if (group.propertyId !== property.id || !canImportIntoDatabaseGroup(property)) return;
  const settings = rawSettings?.propertyId === property.id ? rawSettings : undefined;
  if (settings?.hidden?.includes(group.key)) return;
  const now = new Date(stamp);
  const multi = databaseGroupMultiMode(view.type, property);
  const members = (row: DbRow) => databaseGroupMembers(property, databaseRowValue(data, row, property), multi, available, settings, now);
  const inGroup = (row: DbRow) => members(row).find(({ key }) => key === group.key);

  // In a nested view the displayed group belongs to the top-level ancestor.
  let groupAnchor = anchor;
  const nested = data.subItemsEnabled && supportsNestedSubItems(view.type) && view.subItemsDisplay !== 'flat';
  if (nested && groupAnchor?.parentRowId) {
    const rows = new Map(data.rows.map((row) => [row.id, row]));
    while (groupAnchor?.parentRowId) groupAnchor = rows.get(groupAnchor.parentRowId);
  }
  let member = groupAnchor ? inGroup(groupAnchor)
    : databaseFixedGroupMembers(property, multi, settings, now).find(({ key }) => key === group.key);
  if (!member && !anchor) {
    for (const row of data.rows) {
      if (nested && row.parentRowId) continue;
      member = inGroup(row);
      if (member) break;
    }
  }
  if (!member || member.bucket?.kind === 'initial' || (member.bucket && member.value === null)) return;

  let value = member.value;
  if (property.type === 'multi_select' || property.type === 'person' || property.type === 'relation')
    value = Array.isArray(value) ? value : value === null ? [] : [value];
  if (member.bucket?.kind === 'date' || member.bucket?.kind === 'relative') {
    const today = databaseGroupToday(now, settings?.timeZone);
    if (today >= member.bucket.start && today <= member.bucket.end) value = today;
  }
  const assignee = property.type === 'person' && typeof member.value === 'string'
    ? { propertyId: property.id, recipientId: member.value } : undefined;
  const related = property.relation && typeof member.value === 'string'
    ? { databaseId: property.relation.databaseId, propertyId: property.id, rowId: member.value,
      inverseArchived: Boolean(property.relation.inverseArchiveId) } : undefined;
  return { cells: { [property.id]: value }, assignee, related };
}

export function librarySelfRelationBacklink(data: DbData, databaseId: string, propertyId: string) {
  const property = data.schema.properties.find(({ id, type }) => id === propertyId && type === 'relation');
  const relation = property?.relation;
  if (!relation || relation.databaseId !== databaseId || relation.inverseArchiveId) return undefined;
  const { inversePropertyId } = relation;
  if (!inversePropertyId) return propertyId;
  if (inversePropertyId === propertyId) return undefined;
  const peer = data.schema.properties.find(({ id, type }) => id === inversePropertyId && type === 'relation');
  return peer?.relation?.databaseId === databaseId && peer.relation.inversePropertyId === propertyId && !peer.relation.inverseArchiveId
    ? inversePropertyId : undefined;
}

export function planLibraryDatabasePlacement(
  data: DbData, added: DbRow[], placement: LibraryDatabasePlacement, view: DbView, stamp: number,
  availableGroupValues: ReadonlyMap<string, ReadonlySet<string>>,
) {
  if (placement.position === 'calendarDate') {
    const property = viewDateProperty(data, view);
    if (view.type !== 'calendar' || property?.type !== 'date' || property.id !== placement.propertyId ||
        !validDatabaseDay(placement.date) || placement.group || placement.subgroup) return;
    const incoming = added.map((row) => ({ ...row, cells: { ...row.cells, [property.id]: placement.date } }));
    return { rows: [...data.rows, ...incoming], view, groups: [] };
  }
  if (view.type !== 'table' && view.type !== 'board' && view.type !== 'list' && view.type !== 'timeline') return;
  const anchor = 'rowId' in placement ? data.rows.find(({ id }) => id === placement.rowId) : undefined;
  if ('rowId' in placement && !anchor) return;
  const groups = [];
  const cells: Record<string, DbValue> = {};
  for (const [axis, requested, settings] of [
    ['group', placement.group, view.groupSettings], ['subgroup', placement.subgroup, view.subGroupSettings],
  ] as const) {
    const property = getGroupProperty(data, view, axis);
    if (!property && !requested) continue;
    if (!property || !requested) return;
    const group = groupImport(data, view, property, requested, settings, anchor, stamp, availableGroupValues.get(property.id));
    if (!group) return;
    groups.push(group);
    Object.assign(cells, group.cells);
  }
  if (view.type === 'timeline') {
    const startId = viewDateProperty(data, view)?.id;
    if (!startId || cells[startId] != null || (view.timelineEndProperty && cells[view.timelineEndProperty] != null)) return;
  }
  const parentRowId = data.subItemsEnabled && supportsNestedSubItems(view.type) && view.subItemsDisplay !== 'flat' ? anchor?.parentRowId : undefined;
  const incoming = groups.length || parentRowId ? added.map((row) => ({
    ...row, cells: { ...row.cells, ...cells }, ...(parentRowId && { parentRowId }),
  })) : added;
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
  return { rows, view: { ...view, rowOrder: order }, groups };
}
