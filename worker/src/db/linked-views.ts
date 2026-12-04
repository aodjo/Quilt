import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import {
  appendLinkedViewBlock,
  LINKED_VIEW_INSERT,
  linkedViewInsertValues,
  type LinkedDatabaseViewWrite,
} from '../lib/database-linked';

export async function appendLinkedViewToDocument(db: D1Database, write: LinkedDatabaseViewWrite) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const previous = await db
      .prepare("SELECT content FROM page_content WHERE page_id=? AND type='doc'")
      .bind(write.pageId)
      .first<string>('content');
    if (previous === null || new TextEncoder().encode(previous).length > 4 * 1024 * 1024)
      throw new Error('Invalid destination document');
    if (previous.trimStart().startsWith('{') || previous.trimStart().startsWith('[')) {
      const raw: unknown = JSON.parse(previous);
      if (
        !Array.isArray(raw) &&
        !(raw && typeof raw === 'object' && 'format' in raw && raw.format === 'markdown')
      )
        throw new Error('Invalid destination document');
    }
    const blocks = parseContent(previous);
    if (isParseError(blocks) || blocks.length >= 9998)
      throw new Error('Invalid destination document');
    const next = JSON.stringify(appendLinkedViewBlock(blocks, write.id));
    if (new TextEncoder().encode(next).length > 4 * 1024 * 1024)
      throw new Error('Document size limit exceeded');
    const now = Date.now();
    try {
      await db.batch([
        db.prepare(LINKED_VIEW_INSERT).bind(...linkedViewInsertValues(write)),
        db
          .prepare(
            "UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='doc' AND content=? AND EXISTS(SELECT 1 FROM pages_meta dest JOIN pages_meta source ON source.id=? WHERE dest.id=? AND dest.type='doc' AND dest.wrapped_key IS NULL AND source.type='database' AND source.workspace_id IS dest.workspace_id)",
          )
          .bind(next, now, write.pageId, previous, write.sourceId, write.pageId),
        db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('linked_view_conflict') END"),
        db.prepare('UPDATE pages_meta SET updated_at=? WHERE id=?').bind(now, write.pageId),
      ]);
      return;
    } catch (cause) {
      const current = await db
        .prepare("SELECT content FROM page_content WHERE page_id=? AND type='doc'")
        .bind(write.pageId)
        .first<string>('content');
      if (current === null || current === previous) throw cause;
    }
  }
  throw new Error('The destination changed during editing');
}
