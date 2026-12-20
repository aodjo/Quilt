/** Store the authenticated writer in the same transaction as a confirmed edit. */
export function recordPageEditor<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  pageId: string, actorId: string, editedAt: number, requireChange = false,
): Statement {
  // With requireChange, put this directly after the mutation statement. The outer
  // DML change count excludes the attribution invalidation trigger's own writes.
  return db.prepare(`
    INSERT INTO page_last_editors(page_id,user_id,edited_at)
    SELECT p.id,u.id,? FROM pages_meta p JOIN users u ON u.id=? WHERE p.id=?
      ${requireChange ? 'AND changes()=1' : ''}
    ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,
      edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)
  `).bind(editedAt, actorId, pageId);
}
