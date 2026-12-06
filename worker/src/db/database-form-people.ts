import type { DbFormReference, DbProperty, DbValue } from '../lib/database-types';
import type { Page } from '../types';

const selectablePerson = `(person.id=? OR (
  EXISTS(SELECT 1 FROM workspace_members viewer WHERE viewer.workspace_id=? AND viewer.user_id=?)
  AND EXISTS(SELECT 1 FROM workspace_members member WHERE member.workspace_id=? AND member.user_id=person.id)
))`;
const displayName = "COALESCE(NULLIF(person.name,''),person.username)";
const scope = (page: Page, actor: string) => [actor, page.workspaceId, actor, page.workspaceId];

export function searchFormPeople(db: D1Database, page: Page, actor: string, query: string) {
  return db.prepare(`SELECT person.id,${displayName} AS name FROM users person
    WHERE ${selectablePerson} AND instr(lower(${displayName}),lower(?))>0
    ORDER BY name COLLATE NOCASE,person.id LIMIT 50`)
    .bind(...scope(page, actor), query).all<DbFormReference>();
}

export async function recordedFormPeople(db: D1Database, ids: string[]) {
  if (!ids.length) return [];
  return (await db.prepare(`SELECT person.id,${displayName} AS name FROM users person
    WHERE person.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<DbFormReference>()).results;
}

export function formPersonIds(properties: ReadonlyArray<{ id: string; type: DbProperty['type'] }>,
  cells: Record<string, DbValue>, before?: Record<string, DbValue>) {
  const ids = new Set<string>();
  for (const { id, type } of properties) {
    if (type !== 'person') continue;
    const entries = cells[id];
    const previous = before?.[id];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries)
      if (typeof entry === 'string' && (!Array.isArray(previous) || !previous.includes(entry))) ids.add(entry);
  }
  return [...ids];
}

export function formPeoplePreconditions(page: Page, selection?: { actorId: string; ids: string[] }) {
  if (!selection?.ids.length) return { sql: '', values: [] };
  return {
    sql: `AND NOT EXISTS(SELECT 1 FROM json_each(?) selected WHERE NOT EXISTS(
      SELECT 1 FROM users person WHERE person.id=selected.value AND ${selectablePerson}))`,
    values: [JSON.stringify(selection.ids), ...scope(page, selection.actorId)],
  };
}

export async function formPeopleAreSelectable(db: D1Database, page: Page, selection: { actorId: string; ids: string[] }) {
  const guard = formPeoplePreconditions(page, selection);
  return !guard.sql || !!await db.prepare(`SELECT 1 WHERE 1 ${guard.sql}`).bind(...guard.values).first();
}
