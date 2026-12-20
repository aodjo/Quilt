import type { Locale, User } from '../types';
import {
  DatabaseBlockConflict, databaseBlockResult, insertDatabaseBlock, readDatabaseBlockDocument,
  type DatabaseBlockRequest,
} from '../lib/database-block';
import { LINKED_VIEW_INSERT, linkedViewInsertValues, type LinkedDatabaseViewWrite } from '../lib/database-linked';
import { initialDatabaseData } from '../lib/page-creation';
import { getPageContent } from './pages';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import { recordPageEditor } from './page-editors';
import { recordPageCreator } from './page-creators';

const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const encoder = new TextEncoder();

export interface DatabaseBlockWrite extends DatabaseBlockRequest {
  pageId: string;
  link: LinkedDatabaseViewWrite;
  sourceContent: string;
  workspaceId: string | undefined;
}

export async function planDatabaseBlock(
  pageId: string, request: DatabaseBlockRequest, actor: User, locale: Locale, workspaceId?: string,
): Promise<DatabaseBlockWrite> {
  const data = initialDatabaseData('', request.mode === 'inline' || request.mode === 'page' ? 'table' : request.mode, locale);
  const id = request.id;
  if (request.mode === 'dashboard' && request.dashboardName) data.views[0]!.name = request.dashboardName;
  const { form: _form, ...initialView } = data.views[0]!;
  const hash = await crypto.subtle.digest(
    'SHA-256', encoder.encode(JSON.stringify(['database-block', actor.id, request.anchorId, request.mode,
      ...(request.mode === 'dashboard' ? [request.dashboardName] : [])])),
  );
  const requestHash = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    ...request,
    pageId,
    workspaceId,
    sourceContent: JSON.stringify(data),
    link: { id, sourceId: id, pageId, requestHash, viewJson: JSON.stringify({ ...initialView, id }) },
  };
}

export async function committedDatabaseBlock(db: D1Database, write: DatabaseBlockWrite) {
  const row = await db.prepare(
    `SELECT linked.source_id, linked.page_id, linked.request_hash, EXISTS(
      SELECT 1 FROM pages_meta child JOIN page_content content ON content.page_id=child.id
      WHERE child.id=linked.source_id AND child.type='database' AND content.type='database'
    ) AS committed FROM linked_database_views linked WHERE linked.id=?`,
  ).bind(write.id).first<{ source_id: string; page_id: string; request_hash: string; committed: number }>();
  if (!row) return null;
  if (row.page_id === write.pageId && row.source_id === write.id &&
      row.request_hash === write.link.requestHash && row.committed) return databaseBlockResult(write.id);
  throw new DatabaseBlockConflict('The database block identifier is already in use');
}

/** Both hosts write the source page and view inside the host document's transaction. */
export function databaseBlockStatements<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  write: DatabaseBlockWrite,
  actor: User,
  now: number,
): Statement[] {
  return [
    // Inherit the parent's ownership as well as scope. A delegated editor
    // cannot give themselves independent full access to the child database.
    db.prepare(`
      INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,
        sort_order,wrapped_key,created_at,updated_at,workspace_id)
      SELECT ?, '', parent.id, 'database', '', '', parent.scope, parent.owner_id, parent.team_id,
        COALESCE((SELECT MAX(child.sort_order) FROM pages_meta child WHERE child.parent_id=parent.id),-1)+1,
        NULL, ?, ?, parent.workspace_id
      FROM pages_meta parent
      WHERE parent.id=? AND parent.type='doc' AND NULLIF(parent.wrapped_key,'') IS NULL
        AND (? IS NULL OR parent.workspace_id=?)
        AND (${pagePermissionRankQuery(false, 'parent.id')})>=?
    `).bind(write.id, now, now, write.pageId, write.workspaceId ?? null, write.workspaceId ?? null,
      actor.id, actor.id, actor.id, actor.id, permissionRank('edit')),
    db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_block_parent_changed') END").bind(),
    db.prepare(
      "INSERT INTO page_content(page_id,type,content,updated_at) VALUES (?,'database',?,?)",
    ).bind(write.id, write.sourceContent, now),
    recordPageEditor(db, write.id, actor.id, now),
    recordPageCreator(db, write.id, now, actor.id),
    db.prepare(LINKED_VIEW_INSERT).bind(...linkedViewInsertValues(write.link)),
    recordWorkspaceActivity(db, {
      ...workspaceActivityActor(actor), pageId: write.id, kind: 'pageCreated', createdAt: now,
    }),
  ];
}

export async function saveDatabaseBlockToDocument(db: D1Database, write: DatabaseBlockWrite, actor: User) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const previous = await getPageContent(db, write.pageId);
    if (!previous || previous.type !== 'doc' || encoder.encode(previous.content).length > MAX_DOCUMENT_BYTES)
      throw new DatabaseBlockConflict('The document cannot be read');
    const blocks = readDatabaseBlockDocument(previous.content);
    const next = JSON.stringify(insertDatabaseBlock(blocks, write, true));
    if (encoder.encode(next).length > MAX_DOCUMENT_BYTES)
      throw new DatabaseBlockConflict('Document size limit exceeded');
    const now = Math.max(Date.now(), previous.updatedAt + 1);
    try {
      await db.batch([
        db.prepare(
          "UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='doc' AND updated_at=? AND content=?",
        ).bind(next, now, write.pageId, previous.updatedAt, previous.content),
        db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('database_block_revision_changed') END"),
        ...databaseBlockStatements(db, write, actor, now),
        db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, write.pageId),
        recordPageEditor(db, write.pageId, actor.id, now),
        recordWorkspaceActivity(db, {
          ...workspaceActivityActor(actor), pageId: write.pageId, kind: 'pageEdited', createdAt: now,
        }),
      ]);
      return;
    } catch (error) {
      const current = await getPageContent(db, write.pageId);
      if (!current || current.type !== 'doc' ||
          (current.updatedAt === previous.updatedAt && current.content === previous.content)) throw error;
    }
  }
  throw new DatabaseBlockConflict('The document changed during insertion');
}
