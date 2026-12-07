import { normalizeDatabase } from '../lib/database';
import { reconcileReciprocalRelationValues } from '../lib/database-reciprocal-relations';
import type { DbData, DbRow } from '../lib/database-types';
import type { Page } from '../types';
import { retiredPrimarySourceSql } from './database-owned-sources';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import { pageArchiveExistsSql } from './page-archives';
import { recordPageEditor } from './page-editors';

export interface RestorePeer {
  id: string;
  createdAt: number;
  content: string;
  readPermission: number;
  editPermission: number;
  archived: number;
}

export interface DatabaseRowTrashRelationGuard {
  require: D1PreparedStatement;
  check: D1PreparedStatement;
}

const activeDatabase = `FROM pages_meta live JOIN page_content body ON body.page_id=live.id AND body.type='database'
  WHERE live.workspace_id IS ? AND live.type='database' AND live.scope IN ('personal','team')
    AND NULLIF(live.wrapped_key,'') IS NULL AND NOT ${retiredPrimarySourceSql('live.id', 'live.created_at')}`;
const values = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];

export function databaseRestoreGuard(
  db: D1Database, query: string, bindings: unknown[], target: 'row' | 'tree' = 'row',
): DatabaseRowTrashRelationGuard {
  return {
    require: db.prepare(`SELECT CASE WHEN ${query} THEN 1 ELSE json('database_${target}_restore_peer_changed') END`).bind(...bindings),
    check: db.prepare(`SELECT 1 WHERE ${query}`).bind(...bindings),
  };
}

export async function readDatabaseRestorePeers(
  db: D1Database, workspaceId: string | null, targetIds: readonly string[], actorId?: string,
) {
  const record = new Map<string, RestorePeer>();
  if (targetIds.length) {
    const { results } = await db.prepare(`WITH actor(id) AS (VALUES (?))
      SELECT live.id,live.created_at AS createdAt,body.content,
        CASE WHEN (SELECT id FROM actor) IS NULL THEN 4
          ELSE COALESCE((${pagePermissionRankQuery(true, 'live.id', '(SELECT id FROM actor)')}),0) END AS readPermission,
        CASE WHEN (SELECT id FROM actor) IS NULL THEN 4
          ELSE COALESCE((${pagePermissionRankQuery(false, 'live.id', '(SELECT id FROM actor)')}),0) END AS editPermission,
        ${pageArchiveExistsSql('live.id')} AS archived
      ${activeDatabase} AND live.id IN (SELECT value FROM json_each(?))`)
      .bind(actorId ?? null, workspaceId, JSON.stringify(targetIds)).all<RestorePeer>();
    for (const peer of results) record.set(peer.id, peer);
  }
  return record;
}

export function databaseRestorePeerGuard(
  db: D1Database, workspaceId: string | null, id: string, peer?: RestorePeer, actorId?: string,
  required?: number, writing = false, target: 'row' | 'tree' = 'row',
) {
  const query = `${peer ? 'EXISTS' : 'NOT EXISTS'}(SELECT 1 ${activeDatabase} AND live.id=?
    ${peer ? "AND live.created_at=? AND body.content=?" : ''}
    ${required ? `AND (${pagePermissionRankQuery(!writing, 'live.id')})>=?` : ''}
    ${peer && target === 'tree' ? `AND (${pageArchiveExistsSql('live.id')})=?` : ''}
    ${writing ? `AND NOT ${pageArchiveExistsSql('live.id')}` : ''})`;
  const bindings = [workspaceId, id, ...(peer ? [peer.createdAt, peer.content] : []),
    ...(required ? [...Array<string | undefined>(4).fill(actorId), required] : []),
    ...(peer && target === 'tree' ? [peer.archived] : [])];
  return databaseRestoreGuard(db, query, bindings, target);
}

/** Live peers own the current membership. An absent peer row can still return from Trash later. */
export async function reconcileDatabaseRowTrashRelations(
  db: D1Database, parent: Page, data: DbData, rowId: string, before: Record<string, unknown>,
  dormantAtDeletion: ReadonlySet<string>, actorId?: string,
): Promise<{ cells: Record<string, unknown>; rows: DbRow[]; guards: DatabaseRowTrashRelationGuard[]; writes: D1PreparedStatement[] }> {
  const properties = data.schema.properties.filter(({ relation }) => relation?.inversePropertyId && !relation.inverseArchiveId);
  if (!properties.length) return { cells: before, rows: data.rows, guards: [], writes: [] };
  const targetIds = [...new Set(properties.map(({ relation }) => relation!.databaseId).filter((id) => id !== parent.id))];
  const workspaceId = parent.workspaceId ?? null;
  const record = await readDatabaseRestorePeers(db, workspaceId, targetIds, actorId);
  const datasets = new Map<string, DbData | undefined>([[parent.id, data]]);
  const access = new Map<string, number>();
  const edits = new Map<string, Map<string, DbRow>>();
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const cells = { ...before };
  const archived = { ...before };
  for (const { id, relation } of properties) {
    const inverseId = relation!.inversePropertyId!;
    if (relation!.databaseId === parent.id && dormantAtDeletion.has(id) && values(before[id]).includes(rowId))
      archived[inverseId] = [...new Set([...values(before[inverseId]), rowId])];
  }
  for (const { id, relation } of properties) {
    const { databaseId, inversePropertyId, limit } = relation!;
    const peer = record.get(databaseId);
    let target = datasets.get(databaseId);
    if (peer && !datasets.has(databaseId)) {
      try { target = normalizeDatabase(JSON.parse(peer.content)); } catch { target = undefined; }
      datasets.set(databaseId, target);
    }
    const inverse = target?.schema.properties.find((property) => property.id === inversePropertyId)?.relation;
    if (!target || inverse?.databaseId !== parent.id || inverse.inversePropertyId !== id || inverse.inverseArchiveId ||
        (databaseId === parent.id && id === inversePropertyId)) continue;
    const activeRows = new Map(target.rows.map((row) => [row.id, row]));
    const active = new Set(activeRows.keys());
    const incoming = new Set(target.rows.flatMap((row) => values(row.cells[inversePropertyId!]).includes(rowId) ? [row.id] : []));
    if (databaseId === parent.id) {
      // A loop joins the two archived cells of this same row.
      active.add(rowId);
      if (values(archived[inversePropertyId!]).includes(rowId)) incoming.add(rowId);
    }
    if (dormantAtDeletion.has(id)) {
      // These links were saved when the peer column could not receive a backlink.
      for (const selected of values(before[id])) {
        const activeRow = activeRows.get(selected);
        if (!activeRow || incoming.has(selected)) continue;
        if (peer && (peer.archived || (actorId && peer.editPermission < permissionRank('edit'))))
          throw new Error('You no longer have permission to restore links in a related database');
        const rows = edits.get(databaseId) ?? new Map<string, DbRow>();
        const row = rows.get(selected) ?? activeRow;
        const linked = values(row.cells[inversePropertyId!]);
        if (inverse.limit === 1 && linked.length)
          throw new Error('Resolve the conflicting links before restoring the one-page relation');
        rows.set(selected, { ...row, updatedAt: stamp, ...(actorId && { updatedBy: actorId }),
          cells: { ...row.cells, [inversePropertyId!]: [...linked, rowId] } });
        edits.set(databaseId, rows);
        if (peer && actorId) access.set(databaseId, permissionRank('edit'));
        incoming.add(selected);
      }
    }
    const saved = values(before[id]);
    if (!saved.length && !incoming.size) continue;
    const reconciled = reconcileReciprocalRelationValues(saved, active, incoming);
    if (reconciled.some((id) => !saved.includes(id))) {
      if (limit === 1 && reconciled.length > 1)
        throw new Error('Resolve the conflicting links before restoring the one-page relation');
      if (peer && actorId) {
        if (peer.readPermission < permissionRank('view'))
          throw new Error('You no longer have access to a related database required to restore this row');
        if (!access.has(databaseId)) access.set(databaseId, permissionRank('view'));
      }
    }
    cells[id] = reconciled;
  }
  const guards = targetIds.map((id) => databaseRestorePeerGuard(db, workspaceId, id, record.get(id), actorId,
    access.get(id), edits.has(id)));
  const writes: D1PreparedStatement[] = [];
  for (const [id, changed] of edits) {
    const pages = [...new Set([...changed.values()].flatMap(({ pageId }) => pageId ?? []))];
    if (pages.length) {
      const rows = databaseRestoreGuard(db, `NOT EXISTS(
      SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (
        SELECT 1 FROM pages_meta row_page WHERE row_page.id=wanted.value AND row_page.parent_id=?
          AND row_page.workspace_id IS ? AND row_page.type='doc' AND NULLIF(row_page.wrapped_key,'') IS NULL
          AND NOT ${pageArchiveExistsSql('row_page.id')}
      ))`, [JSON.stringify(pages), id, workspaceId]);
      if (!await rows.check.first()) throw new Error('A related row is no longer available');
      guards.push(rows);
    }
    if (id === parent.id) continue;
    const peer = record.get(id)!;
    const current = datasets.get(id)!;
    const token = crypto.randomUUID();
    const body = JSON.stringify({ ...current, revision: current.revision + 1, _commit: token,
      rows: current.rows.map((row) => changed.get(row.id) ?? row) });
    if (new TextEncoder().encode(body).byteLength > 4 * 1024 * 1024) throw new Error('A related database is too large');
    writes.push(
      db.prepare(`UPDATE page_content SET content=?,updated_at=MAX(updated_at+1,?) WHERE page_id=? AND type='database' AND content=?`)
        .bind(body, now, id, peer.content),
      db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_row_restore_peer_changed') END"),
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, id),
      db.prepare('INSERT INTO page_history(page_id,filename,content,created_at) VALUES (?,?,?,?)')
        .bind(id, `${now}-restore-${token}.json`, peer.content, now),
      db.prepare('DELETE FROM page_history WHERE page_id=? AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)')
        .bind(id, id),
    );
    if (actorId) writes.push(recordPageEditor(db, id, actorId, now));
  }
  const changed = edits.get(parent.id);
  return { cells, guards, writes, rows: changed ? data.rows.map((row) => changed.get(row.id) ?? row) : data.rows };
}
