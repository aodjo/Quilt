import { normalizeDatabase } from '../lib/database';
import type { DatabaseRowMoveUndoResult } from '../lib/database-row-move-types';
import type { DbData, DbRow } from '../lib/database-types';
import type { User } from '../types';
import { moveFormSubmissionScopes } from './database-form-submissions';
import {
  DatabaseRowMoveError, preservesRowMoveProperties, saveSnapshot, snapshot, snapshotSideEffects, verifyTransferReferences, wasSaved,
  type DatabaseSnapshot,
} from './database-row-move';
import {
  rowMoveUndoImpact, rowUndoImpactBindings, undoRowsFingerprint, rowMoveRawFingerprint, type StoredMoveUndo,
} from './database-row-move-undo-receipt';
import { rowMoveSourceLinks, storeRowMoveRedo, type MoveRedoSnapshot } from './database-row-move-redo-receipt';
import { undoDatabaseRowViewPlacement } from './database-row-view-placement';
import { databaseRowMoveTitleStatements } from './database-row-move-title';
import { guardRowMoveReciprocalPeer, planRowMoveReciprocalPeers, saveRowMoveReciprocalPeers } from './database-row-move-reciprocal';
import { moveStatements, readLibraryDestination, rowPlacementGuard, type MoveParameters } from './library-move';
import { workspaceActivityActor } from './workspace-activity';

interface UndoReceipt { snapshot: string; result: string | null }
interface CurrentPage { id: string; title: string }
const conflict = (): never => { throw new DatabaseRowMoveError('moveChanged'); };

function readReceipt(db: D1Database, id: string, source: DatabaseSnapshot, actorId: string) {
  return db.prepare(`SELECT snapshot_json AS snapshot,result_json AS result FROM database_row_move_undo
    WHERE id=? AND database_id=? AND database_created_at=? AND workspace_id=? AND actor_id=?`)
    .bind(id, source.page.id, source.page.createdAt, source.page.workspaceId, actorId).first<UndoReceipt>();
}

/** Reinsert only moved IDs relative to their surviving original neighbors. */
function restoreOrder(current: string[], original: string[], moved: ReadonlySet<string>) {
  const surviving = new Set(current);
  const before = new Map<string, string[]>();
  const tail: string[] = [];
  let successor: string | undefined;
  let predecessor: string | undefined;
  for (let index = original.length - 1; index >= 0; index--) {
    if (surviving.has(original[index]!)) { predecessor = original[index]; break; }
  }
  for (let index = original.length - 1; index >= 0; index--) {
    const id = original[index]!;
    if (surviving.has(id)) successor = id;
    if (!moved.has(id)) continue;
    if (successor === undefined) tail.push(id);
    else {
      let group = before.get(successor);
      if (!group) before.set(successor, group = []);
      group.push(id);
    }
  }
  tail.reverse();
  const result = predecessor === undefined ? [...tail] : [];
  for (const id of current) {
    const group = before.get(id);
    if (group) result.push(...group.reverse());
    result.push(id);
    if (id === predecessor) result.push(...tail);
  }
  return result;
}

function restoreSource(
  source: DbData, undo: StoredMoveUndo, titles: ReadonlyMap<string, string>, actorId: string, stamp: number,
) {
  const existing = new Map(source.rows.map((row) => [row.id, row]));
  const moved = new Set(undo.moved.map(({ source }) => source.id));
  if (!preservesRowMoveProperties(source.schema.properties, undo.sourceProperties)) conflict();
  const titleId = source.schema.properties.find(({ type }) => type === 'title')!.id;
  const stampIso = new Date(stamp).toISOString();
  const restored: DbRow[] = undo.moved.map((row) => {
    const original = row.source;
    if (existing.has(original.id) || source.rows.some(({ pageId }) => pageId === row.pageId)) conflict();
    return {
      ...original, pageId: row.pageId,
      cells: { ...original.cells, [titleId]: titles.get(row.pageId)! },
      updatedAt: stampIso, updatedBy: actorId,
    };
  });
  for (const link of undo.sourceLinks) {
    const current = existing.get(link.id);
    if (!current || current.createdAt !== link.createdAt || (link.parentRowId && current.parentRowId)) return conflict();
    existing.set(link.id, {
      ...current,
      ...(link.parentRowId && { parentRowId: link.parentRowId }),
      ...(link.dependsOn.length && { dependsOn: [...new Set([...(current.dependsOn ?? []), ...link.dependsOn])] }),
    });
  }
  const hasParents = restored.some(({ parentRowId }) => parentRowId) || undo.sourceLinks.some(({ parentRowId }) => parentRowId);
  const hasDependencies = restored.some(({ dependsOn }) => dependsOn?.length) || undo.sourceLinks.some(({ dependsOn }) => dependsOn.length);
  if ((hasParents && !source.subItemsEnabled) || (hasDependencies && !source.dependencies)) conflict();
  for (const row of restored) existing.set(row.id, row);
  const rows = restoreOrder(source.rows.map(({ id }) => id), undo.sourceOrder, moved).map((id) => existing.get(id)!);
  if (rows.length !== existing.size) conflict();
  const oldViewOrders = new Map(undo.sourceViews.map(({ id, order }) => [id, order]));
  const views = source.views.map((view) => {
    const order = oldViewOrders.get(view.id);
    if (!order || !view.rowOrder) return view;
    return { ...view, rowOrder: restoreOrder(view.rowOrder, order, moved) };
  });
  try {
    const data = normalizeDatabase({ ...source, rows, views });
    const normalized = new Map(data.rows.map((row) => [row.id, row]));
    for (const row of restored) {
      const cells = normalized.get(row.id)?.cells;
      if (!cells || Object.entries(row.cells).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(cells[key])))
        conflict();
    }
    for (const id of [...moved, ...undo.sourceLinks.map((link) => link.id)]) {
      const before = existing.get(id)!;
      const after = normalized.get(id);
      if (!after || before.parentRowId !== after.parentRowId || JSON.stringify(before.dependsOn) !== JSON.stringify(after.dependsOn))
        conflict();
    }
    return { data, restored };
  } catch {
    return conflict();
  }
}

async function removeFromDestination(target: DatabaseSnapshot, undo: StoredMoveUndo) {
  const expected = undo.target!;
  if (expected.selfRelations && !preservesRowMoveProperties(target.data.schema.properties, expected.selfRelations)) conflict();
  const existing = new Map(target.data.rows.map((row) => [row.id, row]));
  const removed = undo.moved.map(({ targetRowId, pageId }) => {
    const row = targetRowId ? existing.get(targetRowId) : undefined;
    return row?.pageId === pageId ? row! : conflict();
  });
  const titleId = target.data.schema.properties.find(({ type }) => type === 'title')!.id;
  if (await undoRowsFingerprint(removed, titleId) !== expected.rowFingerprint) conflict();
  const removedIds = new Set(removed.map(({ id }) => id));
  const rows = target.data.rows.filter(({ id }) => !removedIds.has(id));
  const selfRelations = target.data.schema.properties.filter(({ relation }) => relation?.databaseId === target.page.id);
  if (rows.some((row) => (row.parentRowId && removedIds.has(row.parentRowId)) || row.dependsOn?.some((id) => removedIds.has(id)) ||
    selfRelations.some(({ id }) => {
      const value = row.cells[id];
      return Array.isArray(value) && value.some((id) => typeof id === 'string' && removedIds.has(id));
    }))) conflict();

  const pristine = await rowMoveRawFingerprint(target.raw) === expected.afterFingerprint;
  const data = pristine && expected.previousLayout
    ? { ...expected.previousLayout, title: target.data.title, revision: target.data.revision, rows,
        uniqueIdCounter: target.data.uniqueIdCounter }
    : { ...target.data, rows };
  return { data, removed, titleId };
}

export async function undoDatabaseRowMove(
  db: D1Database, workspaceId: string, user: Pick<User, 'id' | 'name' | 'username'>, databaseId: string, undoId: string,
): Promise<DatabaseRowMoveUndoResult> {
  const { actorId, authorName } = workspaceActivityActor(user);
  const source = await snapshot(db, databaseId, workspaceId, actorId);
  const receipt = await readReceipt(db, undoId, source, actorId);
  if (!receipt) throw new DatabaseRowMoveError('notFound');
  if (receipt.result) return JSON.parse(receipt.result) as DatabaseRowMoveUndoResult;
  const undo = JSON.parse(receipt.snapshot) as StoredMoveUndo;
  const { destination, placement } = undo;
  if (destination.kind === 'private' && !undo.sibling) return conflict();

  const stamp = Date.now();
  const items = JSON.stringify(undo.moved.map(({ pageId }) => ({ id: pageId, activityId: crypto.randomUUID().replaceAll('-', '') })));
  const activeTargetId = destination.kind === 'teamspace' ? destination.teamId : placement.id;
  const forward: MoveParameters = [actorId, workspaceId, destination.kind, activeTargetId, items, stamp, authorName, null];
  const currentPlacement = await readLibraryDestination(db, forward);
  if (!currentPlacement || JSON.stringify(currentPlacement) !== JSON.stringify(placement)) return conflict();
  const target = destination.kind === 'database' ? await snapshot(db, destination.databaseId, workspaceId, actorId) : null;
  const reverse: MoveParameters = [actorId, workspaceId, 'database', databaseId, items, stamp, authorName, target?.page.id ?? null];
  const originalPlacement = await readLibraryDestination(db, reverse);
  if (!originalPlacement || originalPlacement.createdAt !== source.page.createdAt) return conflict();
  const currentPages = await db.prepare(`SELECT p.id,p.title FROM json_each(?) expected
    JOIN pages_meta p ON p.id=expected.value ->> '$.pageId' AND p.created_at=expected.value ->> '$.pageCreatedAt'
    WHERE p.workspace_id=? AND p.parent_id IS ? AND p.scope IS ? AND p.team_id IS ? AND p.type='doc' AND NULLIF(p.wrapped_key,'') IS NULL`)
    .bind(JSON.stringify(undo.moved.map(({ pageId, pageCreatedAt }) => ({ pageId, pageCreatedAt }))),
      workspaceId, placement.id, placement.scope, placement.teamId).all<CurrentPage>();
  if (currentPages.results.length !== undo.moved.length) return conflict();
  const restoredTitles = new Map(currentPages.results.map(({ id, title }) => [id, title]));
  const titleEdits = undo.moved.flatMap(({ pageId, pageCreatedAt, titleChange }) => titleChange ? [{
    id: pageId, createdAt: pageCreatedAt, before: titleChange.after, after: titleChange.before,
  }] : []);
  for (const { id, before, after } of titleEdits) {
    if (restoredTitles.get(id) !== before) return conflict();
    restoredTitles.set(id, after);
  }
  const { data: sourceData, restored } = restoreSource(source.data, undo, restoredTitles, actorId, stamp);
  const nextDestination = target ? await removeFromDestination(target, undo) : null;
  const positioned = undo.rowViewPlacement && target && nextDestination ? await undoDatabaseRowViewPlacement(db, {
    actorId, workspaceId, target, data: nextDestination.data, snapshot: undo.rowViewPlacement,
    rowIds: nextDestination.removed.map(({ id }) => id),
  }) : undefined;
  if (undo.rowViewPlacement && !positioned) return conflict();
  if (positioned && nextDestination) nextDestination.data = positioned.data;

  const departed = target && nextDestination ? { id: target.page.id, data: target.data, rows: nextDestination.removed } : null;
  const reciprocal = await planRowMoveReciprocalPeers(db, workspaceId, actorId, departed,
    { id: source.page.id, data: sourceData, rows: restored }, stamp, {
      expected: undo.reciprocal ?? [], undo: true,
      destination: target && nextDestination ? { previous: target, data: nextDestination.data } : undefined,
    });

  const sourceToken = crypto.randomUUID();
  const sourceGuard: [string, string] = [databaseId, sourceToken];
  const commit = { databaseId, token: sourceToken };
  const selectedPages = undo.moved.map(({ pageId, pageCreatedAt }) => ({ id: pageId, createdAt: pageCreatedAt }));
  const statements = [
    ...(positioned?.preconditions ?? []),
    saveSnapshot(db, source, sourceData, sourceToken, stamp, actorId),
    db.prepare(`WITH RECURSIVE ${rowMoveUndoImpact}
      SELECT CASE WHEN NOT (${wasSaved}) OR (EXISTS(SELECT 1 FROM database_row_move_undo receipt
        WHERE receipt.id=? AND receipt.database_id=? AND receipt.database_created_at=? AND receipt.workspace_id=?
          AND receipt.actor_id=? AND receipt.result_json IS NULL
          AND receipt.snapshot_json -> '$.impact'=(SELECT signature FROM undo_impact))
        AND NOT EXISTS(SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta current ON current.id=expected.value ->> '$.id'
          WHERE current.id IS NULL OR current.title IS NOT expected.value ->> '$.title'))
        THEN 1 ELSE json('database_row_move_undo_drift') END`)
      .bind(...rowUndoImpactBindings(workspaceId, databaseId, undo), ...sourceGuard,
        undoId, databaseId, source.page.createdAt, workspaceId, actorId, JSON.stringify(currentPages.results)),
    rowPlacementGuard(db, reverse, commit, originalPlacement, selectedPages),
  ];
  if (target && nextDestination) {
    const token = crypto.randomUUID();
    statements.push(
      saveSnapshot(db, target, reciprocal.destination?.data ?? nextDestination.data, token, stamp, actorId, sourceGuard),
      db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR (${wasSaved}) THEN 1 ELSE json('database_row_move_undo_target') END`)
        .bind(...sourceGuard, target.page.id, token),
      ...(reciprocal.destination ? [guardRowMoveReciprocalPeer(db, reciprocal.destination, sourceGuard, token, actorId)] : []),
      ...snapshotSideEffects(db, target, token, stamp, actorId, authorName),
      ...(positioned?.statements(sourceGuard, [target.page.id, token]) ?? []),
    );
  }
  statements.push(...saveRowMoveReciprocalPeers(db, reciprocal.peers, sourceGuard, actorId, authorName, stamp));
  statements.push(...verifyTransferReferences(db, source.page, restored, sourceData.schema.properties, actorId, sourceGuard));
  statements.push(...moveStatements(db, reverse, commit));
  if (titleEdits.length) statements.push(...databaseRowMoveTitleStatements(db, {
    workspaceId, parentId: databaseId, actorId, commit: sourceGuard, stamp, edits: titleEdits,
  }));
  const restoredPlacement = JSON.stringify(undo.moved.map(({ pageId, pageCreatedAt, sortOrder }) =>
    ({ id: pageId, createdAt: pageCreatedAt, order: sortOrder })));
  statements.push(
    db.prepare(`SELECT CASE WHEN NOT (${wasSaved}) OR NOT EXISTS(
      SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta p ON p.id=expected.value ->> '$.id'
      WHERE p.id IS NULL OR p.created_at IS NOT expected.value ->> '$.createdAt' OR p.parent_id IS NOT ?
        OR p.workspace_id IS NOT ? OR p.scope IS NOT ? OR p.team_id IS NOT ?
    ) THEN 1 ELSE json('database_row_move_undo_incomplete') END`)
      .bind(...sourceGuard, restoredPlacement, databaseId, workspaceId, originalPlacement.scope, originalPlacement.teamId),
    db.prepare(`UPDATE pages_meta SET sort_order=expected.value ->> '$.order'
      FROM json_each(?) expected WHERE pages_meta.id=expected.value ->> '$.id' AND ${wasSaved}`)
      .bind(restoredPlacement, ...sourceGuard),
    ...snapshotSideEffects(db, source, sourceToken, stamp, actorId, authorName),
    db.prepare(`INSERT INTO page_last_editors(page_id,user_id,edited_at)
      SELECT p.id,u.id,? FROM json_each(?) item JOIN pages_meta p ON p.id=item.value ->> '$.id'
      JOIN users u ON u.id=? WHERE ${wasSaved}
      ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)`)
      .bind(stamp, restoredPlacement, actorId, ...sourceGuard),
  );
  if (undo.comments.length) statements.push(db.prepare(`UPDATE comments SET property_id=entry.value ->> '$[3]'
    FROM json_each(?) entry WHERE comments.page_id=entry.value ->> '$[0]' AND comments.comment_id=entry.value ->> '$[1]'
      AND comments.created_at=entry.value ->> '$[2]' AND comments.property_id=entry.value ->> '$[4]' AND ${wasSaved}`)
    .bind(JSON.stringify(undo.comments), ...sourceGuard));
  if (target && undo.formSubmissions?.length)
    statements.push(moveFormSubmissionScopes(db, target.page, source.page, undo.formSubmissions, sourceGuard, true));
  const result = { restoredIds: restored.map(({ id }) => id) };
  const redoId = crypto.randomUUID();
  const sourceTitleId = sourceData.schema.properties.find(({ type }) => type === 'title')!.id;
  const targetPropertyIds = new Set(nextDestination?.removed.flatMap(({ cells }) => Object.keys(cells)));
  const keptTargetProperties = new Set(nextDestination?.data.schema.properties.map(({ id }) => id));
  const redo: MoveRedoSnapshot = {
    destination, placement,
    ...(undo.targetStartCount && { targetStartCount: undo.targetStartCount }),
    ...(undo.sibling && { sibling: undo.sibling }),
    ...(undo.rowViewPlacement && { rowViewPlacement: undo.rowViewPlacement }),
    moved: undo.moved.map(({ source, pageId, pageCreatedAt, titleChange }) => ({
      sourceRowId: source.id, pageId, pageCreatedAt, ...(titleChange && { titleChange }),
    })),
    sourceFingerprint: await undoRowsFingerprint(restored, sourceTitleId),
    sourceProperties: undo.sourceProperties,
    sourceLinks: rowMoveSourceLinks(databaseId, sourceData, new Set(result.restoredIds)),
    needsSourceSubItems: restored.some(({ parentRowId }) => parentRowId !== undefined) ||
      undo.sourceLinks.some(({ parentRowId }) => parentRowId !== undefined),
    needsSourceDependencies: restored.some(({ dependsOn }) => !!dependsOn?.length) ||
      undo.sourceLinks.some(({ dependsOn }) => dependsOn.length > 0),
    comments: undo.comments,
    ...(undo.formSubmissions?.length && { formSubmissions: undo.formSubmissions }),
    ...(undo.reciprocal && { reciprocal: undo.reciprocal }),
    ...(target && nextDestination && { target: {
      rows: nextDestination.removed, titleId: nextDestination.titleId,
      properties: target.data.schema.properties.filter(({ id }) => targetPropertyIds.has(id))
        .map(({ id, type, relation }) => ({ id, type, relation })),
      addedProperties: target.data.schema.properties.filter(({ id }) => !keptTargetProperties.has(id)),
      needsSubItems: nextDestination.removed.some(({ parentRowId }) => parentRowId !== undefined),
    } }),
  };
  if (new TextEncoder().encode(JSON.stringify(redo)).byteLength <= 512 * 1024)
    statements.push(storeRowMoveRedo(db, source.page, actorId, redoId, sourceToken, redo));
  const serialized = JSON.stringify(result);
  statements.push(db.prepare(`UPDATE database_row_move_undo SET
    result_json=CASE WHEN EXISTS(SELECT 1 FROM database_row_move_redo WHERE id=?) THEN json_set(?, '$.redoId', ?) ELSE ? END,
    snapshot_json='{}' WHERE id=? AND result_json IS NULL AND ${wasSaved} RETURNING result_json AS result`)
    .bind(redoId, serialized, redoId, serialized, undoId, ...sourceGuard));
  try {
    const writes = await db.batch<{ result?: string }>(statements);
    const acknowledged = writes.at(-1)?.results[0]?.result;
    if (acknowledged) return JSON.parse(acknowledged) as DatabaseRowMoveUndoResult;
  } catch (error) {
    if (!String(error).includes('malformed JSON')) throw error;
  }
  const settled = await readReceipt(db, undoId, source, actorId);
  return settled?.result ? JSON.parse(settled.result) as DatabaseRowMoveUndoResult : conflict();
}
