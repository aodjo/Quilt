import type { Page } from '../types';

export async function databaseGroupingPeople(db: D1Database, actorId: string, workspaceId: string | null) {
  const { results } = await db.prepare(`
    SELECT u.id, COALESCE(NULLIF(u.name,''), u.username) AS title FROM users u
    WHERE u.id=? OR (
      EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?) AND
      EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=u.id)
    )`).bind(actorId, workspaceId, actorId, workspaceId).all<{ id: string; title: string }>();
  return results;
}

export function unavailableDatabasePeople(
  { id, workspaceId = null, ownerId }: Pick<Page, 'id' | 'workspaceId' | 'ownerId'>,
  people: Iterable<string>,
) {
  return {
    sql: `SELECT 1 FROM json_each(?) selected WHERE NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id=selected.value AND (? IS NULL
        OR EXISTS(SELECT 1 FROM workspace_members WHERE user_id=u.id AND workspace_id=?)
        OR EXISTS(SELECT 1 FROM page_permissions WHERE user_id=u.id AND page_id=?) OR u.id=?)
    )`,
    values: [JSON.stringify([...people]), workspaceId, workspaceId, id, ownerId],
  };
}
