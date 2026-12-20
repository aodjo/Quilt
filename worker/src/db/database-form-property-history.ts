import type { DbData, DbFormPropertySnapshot, DbMutation } from '../lib/database-types';
import { supportsDatabaseFormQuestion } from '../lib/database-form';
import type { Page } from '../types';

export async function readFormPropertyHistory(db: D1Database, page: Page, action: DbMutation): Promise<DbFormPropertySnapshot[]> {
  if (action?.type !== 'view.update' || !Array.isArray(action.formPropertyEdits)) return [];
  const requested = action.formPropertyEdits.flatMap((edit) => edit?.typeAfter ? [[edit.id, edit.typeAfter]] : []);
  if (!requested.length) return [];
  const { results } = await db.prepare(`SELECT history.content FROM database_form_property_history history
    WHERE history.page_id=? AND history.page_created_at=? AND EXISTS(SELECT 1 FROM json_each(?) requested
      WHERE history.property_id=(requested.value ->> '$[0]') AND history.property_type=(requested.value ->> '$[1]'))
    ORDER BY history.property_id,history.property_type,history.part`)
    .bind(page.id, page.createdAt, JSON.stringify(requested)).all<{ content: string }>();
  const snapshots = new Map<string, DbFormPropertySnapshot>();
  for (const { content } of results) {
    const part = JSON.parse(content) as DbFormPropertySnapshot;
    const stored = snapshots.get(part.propertyId);
    if (stored) {
      stored.rows.push(...part.rows);
      stored.templates.push(...part.templates);
    } else snapshots.set(part.propertyId, part);
  }
  return [...snapshots.values()];
}

export function snapshotFormPropertyChanges(before: DbData, after: DbData, action: DbMutation): DbFormPropertySnapshot[] {
  if (action.type !== 'view.update' || !Array.isArray(action.formPropertyEdits)) return [];
  const switched = new Set(action.formPropertyEdits.filter((edit) => edit.typeAfter).map(({ id }) => id));
  return before.schema.properties.flatMap(({ id, type, options }) => {
    const next = after.schema.properties.find((property) => property.id === id);
    if (!switched.has(id) || !next || next.type === type || !supportsDatabaseFormQuestion(type)) return [];
    return [{ propertyId: id, type, options,
      rows: before.rows.map((row): DbFormPropertySnapshot['rows'][number] => [row.id, row.createdAt, row.cells[id] ?? null]),
      templates: (before.templates ?? []).map((template): DbFormPropertySnapshot['templates'][number] =>
        [template.id, template.cells[id] ?? null]),
    }];
  });
}

export function formPropertyHistoryStatements(db: D1Database, page: Page, token: string,
  addedProperties: string[], snapshots: DbFormPropertySnapshot[],
) {
  const statements: D1PreparedStatement[] = [];
  const committed = `EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)`;
  if (addedProperties.length) statements.push(db.prepare(`DELETE FROM database_form_property_history
    WHERE page_id=? AND page_created_at=? AND property_id IN(SELECT value FROM json_each(?)) AND ${committed}`)
    .bind(page.id, page.createdAt, JSON.stringify(addedProperties), page.id, token));
  const encoder = new TextEncoder();
  for (const snapshot of snapshots) {
    const { propertyId, type, options, rows, templates } = snapshot;
    const key = [page.id, page.createdAt, propertyId, type];
    statements.push(db.prepare(`DELETE FROM database_form_property_history
      WHERE page_id=? AND page_created_at=? AND property_id=? AND property_type=? AND ${committed}`)
      .bind(...key, page.id, token));
    let part = 0;
    let batch: DbFormPropertySnapshot = { propertyId, type, options, rows: [], templates: [] };
    let bytes = 0;
    const writePart = () => {
      statements.push(db.prepare(`INSERT INTO database_form_property_history SELECT ?,?,?,?,?,? WHERE ${committed}`)
        .bind(...key, part++, JSON.stringify(batch), page.id, token));
      batch = { propertyId, type, rows: [], templates: [] };
      bytes = 0;
    };
    for (const row of rows) {
      bytes += encoder.encode(JSON.stringify(row)).byteLength;
      batch.rows.push(row);
      if (bytes >= 192_000) writePart();
    }
    for (const template of templates) {
      bytes += encoder.encode(JSON.stringify(template)).byteLength;
      batch.templates.push(template);
      if (bytes >= 192_000) writePart();
    }
    if (!part || batch.rows.length || batch.templates.length) writePart();
  }
  return statements;
}
