import type { Page } from '../../worker/src/types';
import type { DbData } from '../../worker/src/lib/database-types';
import { normalizeDatabase } from '../../worker/src/lib/database';
import { evaluateDatabase } from '../../worker/src/lib/database-formula';
import { getPage } from '../../worker/src/db/pages';
import { linkPermission } from '../../worker/src/db/permissions';

/** Freeze public values without exposing data from private related databases. */
export async function databasePublication(
  db: D1Database,
  page: Page,
  read: (id: string) => Promise<DbData>,
): Promise<DbData> {
  const data = normalizeDatabase(await read(page.id)),
    related: Record<string, DbData> = { [page.id]: data };
  const queue = [data];
  for (let cursor = 0; cursor < queue.length && cursor < 32; cursor++) {
    for (const property of queue[cursor].schema.properties) {
      const id = property.relation?.databaseId;
      if (!id || related[id] || Object.keys(related).length >= 32) continue;
      const target = await getPage(db, id);
      if (
        !target ||
        target.workspaceId !== page.workspaceId ||
        target.type !== 'database' ||
        !(await linkPermission(db, target))
      )
        continue;
      try {
        const value = normalizeDatabase(await read(id));
        related[id] = value;
        queue.push(value);
      } catch {
        /* Unavailable relations stay private. */
      }
    }
  }
  for (const collection of Object.values(related))
    for (const property of collection.schema.properties) {
      if (property.relation && !related[property.relation.databaseId])
        for (const row of collection.rows) row.cells[property.id] = [];
    }
  const result = evaluateDatabase(data, related);
  const relationOptions: NonNullable<DbData['relationOptions']> = {};
  for (const property of data.schema.properties) {
    const target = property.relation && related[property.relation.databaseId];
    if (target) {
      const title = target.schema.properties.find((property) => property.type === 'title')!;
      relationOptions[property.id] = target.rows.map((row) => ({
        id: row.id,
        title: String(row.cells[title.id] ?? ''),
      }));
    }
  }
  return { ...data, ...result, relationOptions };
}
