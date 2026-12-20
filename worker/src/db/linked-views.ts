import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import {
  appendLinkedViewBlock,
  LINKED_VIEW_INSERT,
  linkedViewInsertValues,
  type LinkedDatabaseViewWrite,
} from '../lib/database-linked';
import { recordPageEditor } from './page-editors';
import { getPageContent } from './pages';
import { retiredPrimarySourceSql } from './database-owned-sources';
import { pagePermissionRankQuery, permissionRank } from './permissions';

export const linkedViewDocumentAccess = `EXISTS(SELECT 1 FROM pages_meta dest
  JOIN pages_meta source ON source.id=? AND source.workspace_id IS dest.workspace_id
  WHERE dest.id=? AND dest.type='doc' AND dest.wrapped_key IS NULL
    AND source.type='database' AND source.wrapped_key IS NULL
    AND NOT ${retiredPrimarySourceSql('source.id', 'source.created_at')}
    AND (${pagePermissionRankQuery(true, 'dest.id')})>=${permissionRank('edit')}
    AND (${pagePermissionRankQuery(true, 'source.id')})>=${permissionRank('view')})`;

export const linkedViewDocumentAccessValues = (write: LinkedDatabaseViewWrite, actor: string) =>
  [write.sourceId, write.pageId, actor, actor, actor, actor, actor, actor, actor, actor];

export async function appendLinkedViewToDocument(db: D1Database, write: LinkedDatabaseViewWrite, editorId: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const previous = await getPageContent(db, write.pageId);
    if (!previous || previous.type !== 'doc' || new TextEncoder().encode(previous.content).length > 4 * 1024 * 1024)
      throw new Error('Invalid destination document');
    if (previous.content.trimStart().startsWith('{') || previous.content.trimStart().startsWith('[')) {
      const raw: unknown = JSON.parse(previous.content);
      if (
        !Array.isArray(raw) &&
        !(raw && typeof raw === 'object' && 'format' in raw && raw.format === 'markdown')
      )
        throw new Error('Invalid destination document');
    }
    const blocks = parseContent(previous.content);
    if (isParseError(blocks) || (!write.anchorId && blocks.length >= 9998))
      throw new Error('Invalid destination document');
    const next = JSON.stringify(appendLinkedViewBlock(blocks, write.id, write.anchorId));
    if (new TextEncoder().encode(next).length > 4 * 1024 * 1024)
      throw new Error('Document size limit exceeded');
    const now = Math.max(Date.now(), previous.updatedAt + 1);
    try {
      await db.batch([
        db.prepare(LINKED_VIEW_INSERT).bind(...linkedViewInsertValues(write)),
        db
          .prepare(
            `UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='doc' AND content=? AND updated_at=?
              AND ${linkedViewDocumentAccess}`,
          )
          .bind(next, now, write.pageId, previous.content, previous.updatedAt, ...linkedViewDocumentAccessValues(write, editorId)),
        db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('linked_view_conflict') END"),
        recordPageEditor(db, write.pageId, editorId, now),
        db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, write.pageId),
      ]);
      return;
    } catch (cause) {
      const current = await getPageContent(db, write.pageId);
      if (!current || current.type !== 'doc' ||
          (current.content === previous.content && current.updatedAt === previous.updatedAt)) throw cause;
    }
  }
  throw new Error('The destination changed during editing');
}
