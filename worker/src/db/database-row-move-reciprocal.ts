import type { DbData, DbProperty, DbRow } from '../lib/database-types';
import { pageArchiveExistsSql } from './page-archives';
import { canCreateDatabaseRelation, databaseRelationWriteGuard } from './database-relation-create';
import {
  DatabaseRowMoveError, saveSnapshot, snapshot, snapshotSideEffects, wasSaved, type DatabaseSnapshot,
} from './database-row-move';

interface PeerCellDelta {
  rowId: string;
  rowCreatedAt: string;
  rowPageId?: string;
  propertyId: string;
  inverseDatabaseId: string;
  inversePropertyId: string;
  limit?: 1;
  before?: string[];
  after?: string[];
}

export interface RowMoveReciprocalDelta {
  databaseId: string;
  databaseCreatedAt: number;
  cells: PeerCellDelta[];
}

interface TransitionSide {
  id: string;
  data: DbData;
  rows: readonly DbRow[];
}

interface PeerWrite {
  previous: DatabaseSnapshot;
  data: DbData;
  delta: RowMoveReciprocalDelta;
}

interface PeerDraft extends PeerWrite {
  rows: Map<string, DbRow>;
  cells: Map<string, PeerCellDelta>;
}

const key = (row: string, property: string) => JSON.stringify([row, property]);
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const conflict = (): never => { throw new DatabaseRowMoveError('moveChanged'); };
const unsupported = (): never => { throw new DatabaseRowMoveError('reciprocalRelation'); };

function values(row: DbRow, propertyId: string) {
  const value = row.cells[propertyId];
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined;
}

const active = (property?: DbProperty) => !!property?.relation?.inversePropertyId && !property.relation.inverseArchiveId;

export function guardRowMoveReciprocalMapping(
  departed: TransitionSide, arriving: TransitionSide, mappings: ReadonlyMap<string, DbProperty>,
) {
  const sources = new Map(departed.data.schema.properties.map((property) => [property.id, property]));
  const pairs = new Map([...mappings].filter(([id, property]) => active(sources.get(id)) && active(property)));
  const targets = new Set([...pairs.values()].map(({ id }) => id));
  for (const [index, row] of departed.rows.entries()) {
    const moved = arriving.rows[index]!;
    for (const id of Object.keys(row.cells)) {
      const selected = values(row, id);
      if (!selected?.length || !active(sources.get(id))) continue;
      const pair = pairs.get(id);
      if (!pair || !equal(selected, values(moved, pair.id))) unsupported();
    }
    for (const property of arriving.data.schema.properties)
      if (active(property) && !targets.has(property.id) && values(moved, property.id)?.length) unsupported();
  }
}

/** A row transfer is not Trash. Its departed side must remove live backlinks. */
export async function planRowMoveReciprocalPeers(
  db: D1Database, workspaceId: string, actorId: string, departed: TransitionSide, arriving: TransitionSide,
  stamp: number, expected?: readonly RowMoveReciprocalDelta[], undo = false,
): Promise<PeerWrite[]> {
  const peers = new Map<string, PeerDraft>();
  const past = new Map(expected?.map((delta) => [delta.databaseId, delta]));
  const editedAt = new Date(stamp).toISOString();
  const planSide = async (side: TransitionSide, add: boolean) => {
    for (const property of side.data.schema.properties) {
      const relation = property.relation;
      const inverseId = relation?.inversePropertyId;
      if (!relation || !inverseId || relation.inverseArchiveId) continue;
      const peerId = relation.databaseId;
      for (const row of side.rows) for (const relatedId of values(row, property.id) ?? []) {
        if (peerId === departed.id || peerId === arriving.id) unsupported();
        let peer = peers.get(peerId);
        if (!peer) {
          const previous = await snapshot(db, peerId, workspaceId, actorId);
          if (!await canCreateDatabaseRelation(db, previous.page, actorId))
            throw new DatabaseRowMoveError('forbidden');
          const generation = past.get(peerId)?.databaseCreatedAt;
          if (expected && generation !== previous.page.createdAt) conflict();
          peer = { previous, data: previous.data, rows: new Map(previous.data.rows.map((item) => [item.id, item])),
            cells: new Map(), delta: { databaseId: peerId, databaseCreatedAt: previous.page.createdAt, cells: [] } };
          peers.set(peerId, peer);
        }
        const opposite = peer.previous.data.schema.properties.find(({ id }) => id === inverseId)?.relation;
        const current = peer.rows.get(relatedId);
        if (!current || opposite?.databaseId !== side.id || opposite.inversePropertyId !== property.id || opposite.inverseArchiveId)
          conflict();
        const cellKey = key(relatedId, inverseId);
        const before = values(current!, inverseId);
        const cell = peer.cells.get(cellKey) ?? {
          rowId: relatedId, rowCreatedAt: current!.createdAt, rowPageId: current!.pageId, propertyId: inverseId,
          inverseDatabaseId: side.id, inversePropertyId: property.id, limit: opposite?.limit, before, after: before,
        };
        const present = (cell.after ?? []).includes(row.id);
        if (present === add) conflict();
        cell.after = add ? [...cell.after ?? [], row.id] : (cell.after ?? []).filter((id) => id !== row.id);
        if (!expected && add && opposite?.limit === 1 && cell.after.length > 1 && cell.after.some((id) => !cell.before?.includes(id)))
          unsupported();
        peer.cells.set(cellKey, cell);
      }
    }
  };
  await planSide(departed, false);
  await planSide(arriving, true);

  if (expected && past.size !== peers.size) conflict();
  for (const peer of peers.values()) {
    const expectedCells = new Map(past.get(peer.delta.databaseId)?.cells.map((cell) => [key(cell.rowId, cell.propertyId), cell]));
    if (expected && expectedCells.size !== peer.cells.size) conflict();
    for (const [cellKey, change] of peer.cells) {
      const saved = expectedCells.get(cellKey);
      if (expected) {
        if (!saved || saved.rowCreatedAt !== change.rowCreatedAt || (saved.rowPageId && saved.rowPageId !== change.rowPageId) ||
            saved.inverseDatabaseId !== change.inverseDatabaseId || saved.inversePropertyId !== change.inversePropertyId ||
            saved.limit !== change.limit || !equal(change.before, undo ? saved.after : saved.before) ||
            !equal([...(change.after ?? [])].sort(), [...((undo ? saved.before : saved.after) ?? [])].sort())) conflict();
        change.after = undo ? saved!.before : saved!.after;
      }
      const row = peer.rows.get(change.rowId)!;
      const cells = { ...row.cells };
      if (change.after === undefined) delete cells[change.propertyId];
      else cells[change.propertyId] = change.after;
      peer.rows.set(row.id, { ...row, cells, updatedAt: editedAt, updatedBy: actorId });
      peer.delta.cells.push(change);
    }
    peer.data = { ...peer.previous.data, rows: [...peer.rows.values()] };
  }
  return [...peers.values()];
}

export function saveRowMoveReciprocalPeers(
  db: D1Database, peers: readonly PeerWrite[], guard: [string, string],
  actorId: string, authorName: string, stamp: number,
) {
  return peers.flatMap(({ previous, data, delta }) => {
    const page = previous.page;
    const token = crypto.randomUUID();
    const permission = databaseRelationWriteGuard(page, actorId);
    const materialized = [...new Set(delta.cells.flatMap(({ rowPageId }) => rowPageId ?? []))];
    return [
      saveSnapshot(db, previous, data, token, stamp, actorId, guard),
      db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR ((${wasSaved}) AND ${permission.sql}
        AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS (
          SELECT 1 FROM pages_meta row_page WHERE row_page.id=expected.value AND row_page.parent_id=?
            AND row_page.workspace_id IS ? AND row_page.type='doc' AND NULLIF(row_page.wrapped_key,'') IS NULL
            AND row_page.scope IN ('personal','team') AND NOT ${pageArchiveExistsSql('row_page.id')}
        ))) THEN 1 ELSE json('database_row_move_reciprocal_changed') END`)
        .bind(...guard, page.id, token, ...permission.values, JSON.stringify(materialized), page.id, page.workspaceId),
      ...snapshotSideEffects(db, previous, token, stamp, actorId, authorName),
    ];
  });
}
