import type { Context } from 'hono';
import type { AppEnv, Locale } from '../types';
import type { DbView } from './database-types';
import { getPage, getPageContent } from '../db/pages';
import { recordPageEditor } from '../db/page-editors';
import { pagePermission, permissionRank } from '../db/permissions';
import { normalizeDatabase } from './database';
import { initialDatabaseData, isEmptyDocumentContent } from './page-creation';

/** In-place conversion is a conditional structural change, never a body overwrite. */
export async function convertPageToDatabase(
  c: Context<AppEnv>,
  id: string,
  view: DbView['type'],
  cleanupCollaboration = false,
): Promise<Response> {
  const input = { id, userId: c.get('userId'), locale: c.get('locale'), view };
  const rooms = c.env.DOCUMENT_ROOMS;
  if (rooms) {
    return rooms.get(rooms.idFromName(id)).fetch('https://document/convert', {
      method: 'POST', body: JSON.stringify(input),
    });
  }
  return commitPageConversion(c.env.DB, input, cleanupCollaboration);
}

export interface Conversion {
  id: string;
  userId: string;
  locale: Locale;
  view: DbView['type'];
}

/** On Workers the room holds its writer queue through the entire conversion. */
export async function commitPageConversion(
  db: D1Database,
  { id, userId, locale, view }: Conversion,
  cleanupCollaboration = false,
  waitForEditors?: () => Promise<boolean>,
): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const page = await getPage(db, id);
  if (!page) return json({ error: 'Page not found' }, 404);
  if (permissionRank(await pagePermission(db, userId, page)) < 3)
    return json({ error: 'Editing permission is required' }, 403);
  if (page.wrappedKey)
    return json({ error: 'Encrypted pages cannot be converted by the server' }, 409);
  if (page.type === 'database') return json(page);
  if (waitForEditors && !await waitForEditors())
    return json({ error: 'Other editors are still connected. Close their document before converting.' }, 409);
  if (page.title.length > 1000)
    return json({ error: 'Database titles must be at most 1000 characters' }, 409);
  if (page.parentId) {
    const parent = await getPage(db, page.parentId);
    if (parent?.type === 'database') {
      const content = await getPageContent(db, parent.id);
      try {
        if (
          !content ||
          normalizeDatabase(JSON.parse(content.content)).rows.some((row) => row.pageId === page.id)
        )
          return json({ error: 'Database row pages must remain document pages' }, 409);
      } catch {
        return json({ error: 'The parent database is not readable' }, 409);
      }
    }
  }
  const previous = await getPageContent(db, page.id);
  if (!previous || previous.type !== 'doc' || !isEmptyDocumentContent(previous.content))
    return json({ error: 'Only an empty document can become a database' }, 409);
  const now = Math.max(Date.now(), previous.updatedAt + 1),
    token = crypto.randomUUID();
  const serialized = JSON.stringify({
    ...initialDatabaseData(page.title, view, locale),
    _conversion: token,
  });
  const gate =
    "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type='database' AND content=?)";
  const condition = [page.id, serialized];
  const statements = [
    db.prepare(
      `UPDATE page_content SET type='database',content=?,updated_at=? WHERE page_id=? AND type='doc' AND content=?
      AND EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND type='doc' AND wrapped_key IS NULL)
      AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE parent_id=?)`,
    ).bind(serialized, now, page.id, previous.content, page.id, page.id),
    recordPageEditor(db, page.id, userId, now, true),
    db.prepare(
      `UPDATE pages_meta SET type='database',updated_at=? WHERE id=? AND ${gate}`,
    ).bind(now, page.id, ...condition),
    db.prepare(
      `INSERT INTO page_history(page_id,filename,content,created_at) SELECT ?,?,?,? WHERE ${gate}`,
    ).bind(page.id, `${now}-convert-${token}.json`, previous.content, now, ...condition),
    db.prepare(
      `DELETE FROM page_history WHERE page_id=? AND ${gate} AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`,
    ).bind(page.id, ...condition, page.id),
    db.prepare(`DELETE FROM search_tokens WHERE page_id=? AND ${gate}`).bind(
      page.id,
      ...condition,
    ),
  ];
  if (cleanupCollaboration)
    statements.push(
      db.prepare(`DELETE FROM collaborative_documents WHERE page_id=? AND ${gate}`).bind(
        page.id,
        ...condition,
      ),
    );
  const results = await db.batch(statements);
  if (Number(results[0]?.meta.changes) !== 1) {
    const current = await getPage(db, page.id);
    if (current?.type === 'database' && !current.wrappedKey) return json(current);
    return json(
      { error: 'The document changed or contains child pages. Reload before converting.' },
      409,
    );
  }
  return json((await getPage(db, page.id))!);
}
