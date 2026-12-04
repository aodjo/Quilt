const sweepSize = 50;
export const MAX_TRASH_RETENTION_DAYS = 3650;
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export interface WorkspaceTrashRetention {
  trashDays: number;
  deletedDays: number;
}

export function parseWorkspaceTrashRetention(raw: unknown): WorkspaceTrashRetention | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { trashDays, deletedDays } = raw as Record<string, unknown>;
  const valid = (days: unknown): days is number => typeof days === 'number' && Number.isInteger(days) &&
    days >= 1 && days <= MAX_TRASH_RETENTION_DAYS;
  return valid(trashDays) && valid(deletedDays) ? { trashDays, deletedDays } : null;
}

const retentionColumns = 'trash_retention_days AS trashDays, deleted_retention_days AS deletedDays';

export async function getWorkspaceTrashRetention(db: D1Database, workspaceId: string) {
  const row = await db.prepare(`SELECT ${retentionColumns} FROM workspaces WHERE id=?`)
    .bind(workspaceId).first<WorkspaceTrashRetention>();
  return row ? { ...row } : null;
}

/** The owner check and both deadline changes commit together. */
export async function updateWorkspaceTrashRetention(
  db: D1Database, workspaceId: string, actorId: string, policy: WorkspaceTrashRetention,
  confirmation?: { confirmationName: string | null },
) {
  const days = parseWorkspaceTrashRetention(policy);
  if (!days) throw new RangeError('Invalid trash retention settings');
  const row = await db.prepare(`UPDATE workspaces SET trash_retention_days=?, deleted_retention_days=? WHERE id=?
      AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=workspaces.id AND user_id=? AND role='owner')
      AND (?=0 OR (? >= trash_retention_days AND ? >= deleted_retention_days) OR name=? COLLATE BINARY)
    RETURNING ${retentionColumns}`)
    .bind(days.trashDays, days.deletedDays, workspaceId, actorId, confirmation === undefined ? 0 : 1,
      days.trashDays, days.deletedDays, confirmation?.confirmationName ?? null).first<WorkspaceTrashRetention>();
  return row ? { ...row } : null;
}

export const trashClock = `(CAST(strftime('%s','now') AS INTEGER) * 1000
  + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))`;

export type TrashWindow = 'visible' | 'expired' | 'retained';

export function trashWindowSql(visibleUntil: string, window: TrashWindow, recoverUntil = 'recover_until') {
  if (window === 'visible') return `${visibleUntil} > ${trashClock}`;
  const retained = `${recoverUntil} > ${trashClock}`;
  return window === 'expired' ? `${retained} AND ${visibleUntil} <= ${trashClock}` : retained;
}

/** List expired snapshots for an operator who already has database access. */
export async function listRecoverableTrash(db: D1Database, workspaceId: string) {
  const { results } = await db.prepare(`SELECT trash_id AS trashId,page_id AS pageId,
    json_extract(page_meta_json,'$.title') AS title,recover_until AS recoverUntil
    FROM trash_meta WHERE retention_workspace_id=?
      AND ${trashWindowSql('visible_until', 'expired')} ORDER BY visible_until,trash_id`)
    .bind(workspaceId).all<{ trashId: string; pageId: string; title: string | null; recoverUntil: number }>();
  return results;
}

/** Remove the oldest expired snapshots in a bounded, atomic batch. */
export async function sweepExpiredTrash(db: D1Database, now = Date.now()): Promise<number> {
  const result = await db.prepare(`DELETE FROM trash_meta WHERE trash_id IN (
    SELECT trash_id FROM trash_meta WHERE recover_until <= ?
    ORDER BY recover_until,trash_id LIMIT ?
  )`).bind(now, sweepSize).run();
  return result.meta.changes;
}
