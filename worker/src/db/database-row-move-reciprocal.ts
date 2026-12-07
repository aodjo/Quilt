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

interface ReciprocalMoveOptions {
  expected?: readonly RowMoveReciprocalDelta[];
  undo?: boolean;
  destination?: { previous: DatabaseSnapshot; data: DbData };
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

export function activeRowMovePairTo(property: DbProperty | undefined, databaseId: string) {
  return active(property) && property?.relation?.databaseId === databaseId;
}

function localSelfProperties({ id, data }: Pick<TransitionSide, 'id' | 'data'>) {
  return data.schema.properties.filter((property) => active(property) && property.relation?.databaseId === id);
}

function validateClosedLocalLinks(side: TransitionSide, reject: () => never, incoming = false) {
  const local = new Map(localSelfProperties(side).map((property) => [property.id, property]));
  const moving = new Map(side.rows.map((row) => [row.id, row]));
  const used = new Set<DbProperty>();
  for (const property of local.values()) {
    const inverse = local.get(property.relation!.inversePropertyId!);
    for (const row of side.data.rows) {
      if (moving.has(row.id)) continue;
      if (values(row, property.id)?.some((id) => moving.has(id))) reject();
    }
    for (const row of moving.values()) {
      const related = values(row, property.id);
      if (!related?.length) continue;
      if (!inverse || inverse.id === property.id || inverse.relation?.inversePropertyId !== property.id ||
        (incoming && property.relation?.limit === 1 && related.length > 1)) reject();
      for (const id of related) {
        const peer = moving.get(id);
        if (!peer || !values(peer, inverse.id)?.includes(row.id)) reject();
      }
      used.add(property);
    }
  }
  return [...used];
}

export function mapRowMoveLocalSelfProperties(departed: TransitionSide, target: Pick<TransitionSide, 'id' | 'data'>,
  existing: ReadonlyMap<string, DbProperty>,
) {
  const source = validateClosedLocalLinks(departed, unsupported);
  const available = localSelfProperties(target);
  const reserved = new Set([...existing.values()].map(({ id }) => id));
  const mapped = new Map<string, DbProperty>();
  for (const property of source) {
    const named = available.filter(({ name }) => name === property.name);
    const match = available.find(({ id }) => id === property.id) ?? (named.length === 1 ? named[0] : undefined);
    if (!match || reserved.has(match.id)) return unsupported();
    reserved.add(match.id);
    mapped.set(property.id, match);
  }
  for (const property of source) {
    const inverse = mapped.get(property.relation!.inversePropertyId!);
    if (!inverse || mapped.get(property.id)?.relation?.inversePropertyId !== inverse.id) return unsupported();
  }
  return mapped;
}

export function rowMoveLocalSelfPropertyShapes(side: TransitionSide) {
  return localSelfProperties(side).filter(({ id }) => side.rows.some((row) => values(row, id)?.length))
    .map(({ id, type, relation }) => ({ id, type, relation }));
}

export function guardRowMoveReciprocalMapping(
  departed: TransitionSide, arriving: TransitionSide, mappings: ReadonlyMap<string, DbProperty>,
) {
  const sources = new Map(departed.data.schema.properties.map((property) => [property.id, property]));
  const pairs = new Map([...mappings].filter(([id, property]) => active(sources.get(id)) && active(property)));
  const targets = new Set([...pairs.values()].map(({ id }) => id));
  const movedIds = new Map(departed.rows.map(({ id }, index) => [id, arriving.rows[index]!.id]));
  for (const [index, row] of departed.rows.entries()) {
    const moved = arriving.rows[index]!;
    for (const id of Object.keys(row.cells)) {
      const selected = values(row, id);
      const property = sources.get(id);
      if (!selected?.length || !active(property)) continue;
      if (activeRowMovePairTo(property, arriving.id) && !mappings.has(id)) continue;
      const pair = pairs.get(id);
      const remapped = property?.relation?.databaseId === departed.id && pair?.relation?.databaseId === arriving.id
        ? selected.map((id) => movedIds.get(id)) : selected;
      if (!pair || !equal(remapped, values(moved, pair.id))) unsupported();
    }
    for (const property of arriving.data.schema.properties)
      if (active(property) && !targets.has(property.id) && values(moved, property.id)?.length) unsupported();
  }
}

/** A row transfer is not Trash. Its departed side must remove live backlinks. */
export async function planRowMoveReciprocalPeers(
  db: D1Database, workspaceId: string, actorId: string, departed: TransitionSide | null, arriving: TransitionSide | null,
  stamp: number, { expected, undo = false, destination }: ReciprocalMoveOptions = {},
) {
  if (departed) validateClosedLocalLinks(departed, expected ? conflict : unsupported);
  if (arriving) validateClosedLocalLinks(arriving, expected ? conflict : unsupported, true);
  const peers = new Map<string, PeerDraft>();
  const past = new Map(expected?.map((delta) => [delta.databaseId, delta]));
  const editedAt = new Date(stamp).toISOString();
  const destinationId = destination?.previous.page.id;
  const retainedDestinationIds = new Set(destination?.previous.data.rows.map(({ id }) => id));
  const planSide = async (side: TransitionSide, add: boolean) => {
    for (const property of side.data.schema.properties) {
      const relation = property.relation;
      const inverseId = relation?.inversePropertyId;
      if (!relation || !inverseId || relation.inverseArchiveId) continue;
      const peerId = relation.databaseId;
      if (peerId === side.id) continue;
      const pairOnDestination = destination && peerId === destinationId && add === undo;
      if (pairOnDestination && relation.limit === 1 && side.rows.some((row) => (values(row, property.id)?.length ?? 0) > 1)) {
        if (expected) conflict();
        unsupported();
      }
      for (const row of side.rows) for (const relatedId of values(row, property.id) ?? []) {
        if ((peerId === departed?.id || peerId === arriving?.id) && !pairOnDestination) unsupported();
        if (pairOnDestination && !retainedDestinationIds.has(relatedId)) conflict();
        let peer = peers.get(peerId);
        if (!peer) {
          const generation = past.get(peerId)?.databaseCreatedAt;
          if (expected && generation === undefined) conflict();
          const previous = pairOnDestination ? destination.previous : await snapshot(db, peerId, workspaceId, actorId);
          if (!await canCreateDatabaseRelation(db, previous.page, actorId))
            throw new DatabaseRowMoveError('forbidden');
          if (expected && generation !== previous.page.createdAt) conflict();
          const data = pairOnDestination ? destination.data : previous.data;
          peer = { previous, data, rows: new Map(data.rows.map((item) => [item.id, item])),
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
        if (pairOnDestination && opposite?.limit === 1 && (add ? cell.after.length : cell.before?.length ?? 0) > 1) {
          if (expected) conflict();
          unsupported();
        }
        if (!expected && add && opposite?.limit === 1 && cell.after.length > 1 && cell.after.some((id) => !cell.before?.includes(id)))
          unsupported();
        peer.cells.set(cellKey, cell);
      }
    }
  };
  if (departed) await planSide(departed, false);
  if (arriving) await planSide(arriving, true);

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
    peer.data = { ...peer.data, rows: [...peer.rows.values()] };
  }
  const destinationPeer = destinationId ? peers.get(destinationId) : undefined;
  if (destination) {
    const movedRows = undo ? arriving : departed;
    const movedIds = new Set(movedRows?.rows.map(({ id }) => id));
    const current = undo ? destination.data : destinationPeer?.data ?? destination.data;
    if (movedRows && current.schema.properties.some((property) => activeRowMovePairTo(property, movedRows.id) &&
      current.rows.some((row) => values(row, property.id)?.some((id) => movedIds.has(id))))) conflict();
  }
  return { peers: [...peers.values()].filter(({ previous }) => previous.page.id !== destinationId),
    destination: destinationPeer };
}

export function guardRowMoveReciprocalPeer(
  db: D1Database, { previous, delta }: PeerWrite, guard: [string, string], token: string, actorId: string,
) {
  const page = previous.page;
  const permission = databaseRelationWriteGuard(page, actorId);
  const materialized = [...new Set(delta.cells.flatMap(({ rowPageId }) => rowPageId ?? []))];
  return db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR ((${wasSaved}) AND ${permission.sql}
    AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS (
      SELECT 1 FROM pages_meta row_page WHERE row_page.id=expected.value AND row_page.parent_id=?
        AND row_page.workspace_id IS ? AND row_page.type='doc' AND NULLIF(row_page.wrapped_key,'') IS NULL
        AND row_page.scope IN ('personal','team') AND NOT ${pageArchiveExistsSql('row_page.id')}
    ))) THEN 1 ELSE json('database_row_move_reciprocal_changed') END`)
    .bind(...guard, page.id, token, ...permission.values, JSON.stringify(materialized), page.id, page.workspaceId);
}

export function saveRowMoveReciprocalPeers(
  db: D1Database, peers: readonly PeerWrite[], guard: [string, string],
  actorId: string, authorName: string, stamp: number,
) {
  return peers.flatMap((peer) => {
    const { previous, data } = peer;
    const token = crypto.randomUUID();
    return [
      saveSnapshot(db, previous, data, token, stamp, actorId, guard),
      guardRowMoveReciprocalPeer(db, peer, guard, token, actorId),
      ...snapshotSideEffects(db, previous, token, stamp, actorId, authorName),
    ];
  });
}
