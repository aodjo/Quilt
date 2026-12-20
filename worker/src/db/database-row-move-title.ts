import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

interface RowMoveTitleEdit {
  id: string;
  createdAt: number;
  before: string;
  after: string;
}

export function databaseRowMoveTitleStatements(db: D1Database, {
  workspaceId, parentId, actorId, commit, stamp, edits,
}: {
  workspaceId: string;
  parentId: string;
  actorId: string;
  commit: [string, string];
  stamp: number;
  edits: readonly RowMoveTitleEdit[];
}): D1PreparedStatement[] {
  if (!edits.length) return [];
  const committed = `EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)`;
  const changed = edits.filter(({ before, after }) => before !== after);
  const guard = db.prepare(`WITH actor(id) AS (VALUES (?))
    SELECT CASE WHEN NOT (${committed}) OR NOT EXISTS (
      SELECT 1 FROM json_each(?) expected CROSS JOIN actor WHERE NOT EXISTS (
        SELECT 1 FROM pages_meta page WHERE page.id=expected.value ->> '$.id'
          AND page.created_at=expected.value ->> '$.createdAt' AND page.title=expected.value ->> '$.before'
          AND page.workspace_id=? AND page.parent_id=? AND page.type='doc'
          AND NULLIF(page.wrapped_key,'') IS NULL AND NOT ${pageArchiveExistsSql('page.id')}
          AND COALESCE((${pagePermissionRankQuery(false, 'page.id', 'actor.id')}),0)>=3
      )
    ) THEN 1 ELSE json('row_move_title_changed') END`)
    .bind(actorId, ...commit, JSON.stringify(edits), workspaceId, parentId);
  if (!changed.length) return [guard];

  const changes = JSON.stringify(changed);
  const write = db.prepare(`UPDATE pages_meta AS page
    SET title=edit.value ->> '$.after',updated_at=MAX(page.updated_at,?)
    FROM json_each(?) edit WHERE page.id=edit.value ->> '$.id' AND (${committed})`)
    .bind(stamp, changes, ...commit);
  const acknowledge = db.prepare(`SELECT CASE WHEN NOT (${committed}) OR (changes()=? AND NOT EXISTS(
    SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta written ON written.id=expected.value ->> '$.id'
    WHERE written.title IS NOT (expected.value ->> '$.after')
  )) THEN 1 ELSE json('row_move_title_changed') END`).bind(...commit, changed.length, changes);
  return [guard, write, acknowledge];
}
