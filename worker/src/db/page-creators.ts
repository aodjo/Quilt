import type { Page } from '../types';

/** An explicit creation ID can be reused while an older generation is in Trash. */
export async function pageCreationTimestamp(db: D1Database, pageId: string): Promise<number> {
  const archivedAt = await db.prepare(`SELECT MAX(CASE WHEN json_valid(page_meta_json)
    THEN json_extract(page_meta_json,'$.createdAt') END) AS created_at FROM trash_meta WHERE page_id=?`)
    .bind(pageId).first<number>('created_at');
  const previous = typeof archivedAt === 'number' && Number.isSafeInteger(archivedAt) ? archivedAt : 0;
  return Math.max(Date.now(), previous + 1);
}

/** Bind alongside the creation write so failed or rolled-back creates cannot leave attribution. */
export function recordPageCreator<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  pageId: string, createdAt: number, actorId: string,
): Statement {
  return db.prepare(`INSERT INTO page_creators(page_id,page_created_at,user_id)
    SELECT p.id,p.created_at,u.id FROM pages_meta p JOIN users u ON u.id=? WHERE p.id=? AND p.created_at=?
    ON CONFLICT(page_id,page_created_at) DO NOTHING`).bind(actorId, pageId, createdAt);
}

const committed = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";

export function databaseRowCreatorStatements(
  db: D1Database, database: Page, token: string, createdRows: string[],
  materialized: Array<{ rowId: string; pageId: string }>, removedRows: string[], actorId?: string,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  const generation = [database.id, database.createdAt];
  const guard = [database.id, token];
  if (actorId && createdRows.length) statements.push(db.prepare(`
    INSERT INTO database_row_creators(database_id,database_created_at,row_id,user_id)
    SELECT ?,?,input.value,u.id FROM json_each(?) input JOIN users u ON u.id=? WHERE ${committed}
    ON CONFLICT(database_id,database_created_at,row_id) DO NOTHING
  `).bind(...generation, JSON.stringify(createdRows), actorId, ...guard));

  if (materialized.length) statements.push(db.prepare(`
    INSERT INTO page_creators(page_id,page_created_at,user_id)
    SELECT child.id,child.created_at,creator.user_id FROM json_each(?) input
    JOIN database_row_creators creator ON creator.database_id=? AND creator.database_created_at=?
      AND creator.row_id=input.value ->> '$.rowId'
    JOIN pages_meta child ON child.id=input.value ->> '$.pageId' AND child.parent_id=creator.database_id
    WHERE child.type='doc' AND ${committed}
    ON CONFLICT(page_id,page_created_at) DO NOTHING
  `).bind(JSON.stringify(materialized), ...generation, ...guard));

  const clear = [...new Set([...materialized.map(({ rowId }) => rowId), ...removedRows])];
  if (clear.length) statements.push(db.prepare(`
    DELETE FROM database_row_creators WHERE database_id=? AND database_created_at=?
      AND row_id IN (SELECT value FROM json_each(?)) AND ${committed}
  `).bind(...generation, JSON.stringify(clear), ...guard));
  return statements;
}
