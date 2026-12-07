import { normalizeDatabase } from '../lib/database';
import { reconcileReciprocalRelationValues } from '../lib/database-reciprocal-relations';
import type { DbData } from '../lib/database-types';
import type { Page } from '../types';
import { detachPurgedInversesInTrash, type PurgedInverse } from './database-deleted-properties';
import {
  databaseRestoreGuard, databaseRestorePeerGuard, readDatabaseRestorePeers, type DatabaseRowTrashRelationGuard,
} from './database-row-trash-relations';
import { permissionRank } from './permissions';

export interface TrashDatabaseSnapshot {
  page: Page;
  trashId: string;
  savedContent: string;
  content: string;
  primary?: boolean;
}

interface DormantInverse extends PurgedInverse {
  ownerId: string;
  ownerCreatedAt: number;
}

const receiptExists = `EXISTS (SELECT 1 FROM database_deleted_properties archive
  WHERE archive.page_id=expected.value ->> '$.databaseId' AND archive.property_id=expected.value ->> '$.inversePropertyId'
    AND archive.deletion_id=expected.value ->> '$.deletionId' AND archive.property_type='relation'
    AND archive.archive_json ->> '$.property.id'=archive.property_id AND archive.archive_json ->> '$.property.type'='relation'
    AND archive.archive_json ->> '$.property.relation.databaseId'=expected.value ->> '$.ownerId'
    AND archive.archive_json ->> '$.property.relation.inversePropertyId'=expected.value ->> '$.propertyId'
    AND archive.archive_json ->> '$.reciprocalArchive.databaseCreatedAt'=expected.value ->> '$.ownerCreatedAt')`;

function parse(content: string) {
  try {
    const raw = JSON.parse(content) as DbData;
    return { raw, data: normalizeDatabase(raw) };
  } catch {
    return undefined;
  }
}

const selections = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
const equal = (before: readonly string[], after: readonly string[]) => before.length === after.length &&
  before.every((id, index) => id === after[index]);

/** Reconcile restored databases with external live peers. Databases in the same Trash tree keep their snapshot links. */
export async function reconcileDatabaseTreeTrashRelations(
  db: D1Database, snapshots: readonly TrashDatabaseSnapshot[], actorId?: string,
) {
  const contents = new Map<string, string>();
  const guards: DatabaseRowTrashRelationGuard[] = [];
  const repairs: D1PreparedStatement[] = [];
  const participants = new Set(snapshots.map(({ page }) => page.id));
  const candidates = snapshots.flatMap((snapshot) => {
    const parsed = !snapshot.page.wrappedKey && parse(snapshot.content);
    return parsed && parsed.data.schema.properties.some(({ relation }) => relation?.inversePropertyId &&
      (relation.inverseArchiveId || !participants.has(relation.databaseId))) ? [{ snapshot, ...parsed }] : [];
  });
  if (!candidates.length) return { contents, guards, repairs };
  const workspaceId = candidates[0]!.snapshot.page.workspaceId ?? null;
  const dormant: DormantInverse[] = [];
  const peerIds = new Set<string>();
  for (const { snapshot: { page }, data } of candidates) for (const { id, relation } of data.schema.properties) {
    if (!relation?.inversePropertyId) continue;
    if (relation.inverseArchiveId) dormant.push({ ownerId: page.id, ownerCreatedAt: page.createdAt, propertyId: id,
      databaseId: relation.databaseId, inversePropertyId: relation.inversePropertyId, deletionId: relation.inverseArchiveId });
    else if (!participants.has(relation.databaseId)) peerIds.add(relation.databaseId);
  }
  const [peers, receiptRows] = await Promise.all([
    readDatabaseRestorePeers(db, workspaceId, [...peerIds], actorId),
    dormant.length ? db.prepare(`SELECT expected.value ->> '$.deletionId' AS id FROM json_each(?) expected WHERE ${receiptExists}`)
      .bind(JSON.stringify(dormant)).all<{ id: string }>() : undefined,
  ]);
  const receipts = new Set(receiptRows?.results.map(({ id }) => id));
  if (dormant.length) guards.push(databaseRestoreGuard(db, `NOT EXISTS(SELECT 1 FROM json_each(?) expected
    WHERE ${receiptExists} <> (expected.value ->> '$.present'))`,
    [JSON.stringify(dormant.map((record) => ({ ...record, present: receipts.has(record.deletionId) })))], 'tree'));
  const peerData = new Map([...peers].filter(([, peer]) => !peer.archived).map(([id, { content }]) => [id, parse(content)?.data]));
  const needsRead = new Set<string>();
  for (const { snapshot, data, raw } of candidates) {
    const pageId = snapshot.page.id;
    guards.push(databaseRestoreGuard(db,
      "EXISTS(SELECT 1 FROM trash_content WHERE trash_id=? AND type='database' AND content=?)",
      [snapshot.trashId, snapshot.savedContent], 'tree'));
    const detached = dormant.filter((field) => field.ownerId === pageId && !receipts.has(field.deletionId));
    const updatedCells = new Map<string, DbData['rows'][number]['cells']>();
    const rowIds = new Set(data.rows.map(({ id }) => id));
    for (const { id, relation } of data.schema.properties) {
      if (!relation?.inversePropertyId || relation.inverseArchiveId || participants.has(relation.databaseId)) continue;
      const target = peerData.get(relation.databaseId);
      const opposite = target?.schema.properties.find(({ id }) => id === relation.inversePropertyId)?.relation;
      if (!target || opposite?.databaseId !== pageId || opposite.inversePropertyId !== id || opposite.inverseArchiveId) continue;
      const active = new Set(target.rows.map(({ id }) => id));
      const incoming = new Map<string, Set<string>>();
      for (const row of target.rows) for (const linkedId of selections(row.cells[relation.inversePropertyId])) {
        if (!rowIds.has(linkedId)) continue;
        const selected = incoming.get(linkedId) ?? new Set<string>();
        selected.add(row.id);
        incoming.set(linkedId, selected);
      }
      for (const row of data.rows) {
        const saved = selections(row.cells[id]);
        const resolved = reconcileReciprocalRelationValues(saved, active, incoming.get(row.id) ?? new Set());
        if (equal(saved, resolved)) continue;
        if (resolved.some((value) => !saved.includes(value))) {
          if (relation.limit === 1 && resolved.length > 1)
            throw new Error('Resolve the conflicting links before restoring the one-page relation');
          if (actorId) {
            if ((peers.get(relation.databaseId)?.readPermission ?? 0) < permissionRank('view'))
              throw new Error('You no longer have access to a related database required to restore these rows');
            needsRead.add(relation.databaseId);
          }
        }
        const cells = updatedCells.get(row.id) ?? {};
        cells[id] = resolved;
        updatedCells.set(row.id, cells);
      }
    }
    if (!detached.length && !updatedCells.size) continue;
    if (detached.length) repairs.push(detachPurgedInversesInTrash(db, snapshot.page, detached));
    const detachedIds = new Set(detached.map(({ propertyId }) => propertyId));
    const record = { ...raw,
      ...(!snapshot.primary && { revision: data.revision + 1, _commit: crypto.randomUUID() }),
      ...(detachedIds.size && { schema: { ...raw.schema, properties: raw.schema.properties.map((property) => {
        if (!detachedIds.has(property.id)) return property;
        const { inversePropertyId: _inverse, inverseArchiveId: _archive, ...relation } = property.relation!;
        return { ...property, relation };
      }) } }),
      ...(updatedCells.size && { rows: raw.rows.map((row) => {
        const cells = updatedCells.get(row.id);
        return cells ? { ...row, cells: { ...row.cells, ...cells } } : row;
      }) }),
    };
    const serialized = JSON.stringify(record);
    if (new TextEncoder().encode(serialized).byteLength > 4 * 1024 * 1024) throw new Error('The restored database is too large');
    contents.set(pageId, serialized);
  }
  for (const id of peerIds) guards.push(databaseRestorePeerGuard(db, workspaceId, id, peers.get(id), actorId,
    needsRead.has(id) ? permissionRank('view') : undefined, false, 'tree'));
  return { contents, guards, repairs };
}
