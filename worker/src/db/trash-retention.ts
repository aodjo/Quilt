const deletedRetentionMs = 30 * 24 * 60 * 60 * 1000;
const sweepSize = 50;

export const trashClock = `(CAST(strftime('%s','now') AS INTEGER) * 1000
  + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))`;

export type TrashWindow = 'visible' | 'expired' | 'retained';

export function trashWindowSql(deadline: string, window: TrashWindow) {
  if (window === 'visible') return `${deadline} > ${trashClock}`;
  const retained = `${deadline} > ${trashClock} - ${deletedRetentionMs}`;
  return window === 'expired' ? `${retained} AND ${deadline} <= ${trashClock}` : retained;
}

/** List expired snapshots for an operator who already has database access. */
export async function listRecoverableTrash(db: D1Database, workspaceId: string) {
  const { results } = await db.prepare(`SELECT trash_id AS trashId,page_id AS pageId,
    json_extract(page_meta_json,'$.title') AS title,visible_until + ${deletedRetentionMs} AS recoverUntil
    FROM trash_meta WHERE CASE WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.workspaceId') END = ?
      AND ${trashWindowSql('visible_until', 'expired')} ORDER BY visible_until,trash_id`)
    .bind(workspaceId).all<{ trashId: string; pageId: string; title: string | null; recoverUntil: number }>();
  return results;
}

/** Remove the oldest expired snapshots in a bounded, atomic batch. */
export async function sweepExpiredTrash(db: D1Database, now = Date.now()): Promise<number> {
  const result = await db.prepare(`DELETE FROM trash_meta WHERE trash_id IN (
    SELECT trash_id FROM trash_meta WHERE visible_until <= ?
    ORDER BY visible_until,trash_id LIMIT ?
  )`).bind(now - deletedRetentionMs, sweepSize).run();
  return result.meta.changes;
}
