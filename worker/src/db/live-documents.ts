import { Y, applyBlocks, captureDocument, initializeDocument, readBlocks, validateBlocks } from '../../shared/document';
import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import { recordPageEditor } from './page-editors';
import { linkPermissionRankQuery, pagePermissionRankQuery } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import type { PageContent, User } from '../types';

const PART_BYTES = 512 * 1024;
const MAX_STATE = 8 * 1024 * 1024;
export type Actor = Pick<User, 'id' | 'name' | 'username'>;
export class InvalidDocument extends Error {}
export interface Snapshot {
  content: string;
  state: Uint8Array;
  revision: number;
}

/** Recover a room after its sockets disconnect or the object hibernates. */
export async function loadSnapshot(db: D1Database, previous: PageContent): Promise<Snapshot> {
  const { results } = await db.prepare(
    'SELECT revision, payload FROM live_document_state WHERE page_id=? ORDER BY part',
  ).bind(previous.pageId).all<{ revision: number; payload: ArrayBuffer }>();
  const revision = results[0]?.revision;
  const parts = results.map(row => new Uint8Array(row.payload));
  const state = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    state.set(part, offset);
    offset += part.length;
  }
  if (revision === previous.updatedAt) return { revision, state, content: previous.content };
  return reconcile(db, previous, state);
}

/** Merge a REST change (including version restores and database blocks) into
 * the existing Yjs lineage. Reinitializing it would duplicate offline edits. */
export async function reconcile(db: D1Database, previous: PageContent, state: Uint8Array) {
  const doc = new Y.Doc();
  try {
    const blocks = parseContent(previous.content);
    if (isParseError(blocks)) throw new Error('Unreadable document');
    if (state.length) {
      Y.applyUpdate(doc, state);
      applyBlocks(doc, captureDocument(doc), blocks, 'rest');
    } else initializeDocument(doc, blocks);
    return await persistSnapshot(db, previous, doc);
  } finally {
    doc.destroy();
  }
}

function serialize(doc: Y.Doc) {
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error('Incomplete Yjs update');
  let blocks = readBlocks(doc);
  if (!blocks.length) {
    initializeDocument(doc, parseContent(''));
    blocks = readBlocks(doc);
  }
  validateBlocks(blocks);
  const content = JSON.stringify(blocks);
  const state = Y.encodeStateAsUpdate(doc);
  if (state.byteLength > MAX_STATE || new TextEncoder().encode(content).length > 1_990_000)
    throw new Error('Collaborative document size limit exceeded');

  return { content, state };
}

/** Only publish the candidate after D1 has durably committed it. */
export async function persistSnapshot(
  db: D1Database, previous: PageContent, doc: Y.Doc,
  actor?: Actor & { sessionId?: string; link: boolean },
): Promise<Snapshot> {
  let serialized;
  try {
    serialized = serialize(doc);
  } catch {
    throw new InvalidDocument('Invalid document or size limit exceeded');
  }
  const { content, state } = serialized;
  const id = previous.pageId;
  const edited = actor && content !== previous.content;
  const revision = edited ? Math.max(Date.now(), previous.updatedAt + 1) : previous.updatedAt;
  // Interleave no REST mutation, conversion or permission downgrade between the
  // revision check and the durable state. A failed guard rolls back the batch.
  let sql = `UPDATE page_content SET content=?, updated_at=? WHERE page_id=? AND type='doc'
      AND updated_at=? AND content=?
      AND EXISTS (SELECT 1 FROM pages_meta WHERE id=? AND type='doc'
        AND COALESCE(wrapped_key,'')='' AND scope IN ('personal','team'))`;
  const values = [content, revision, id, previous.updatedAt, previous.content, id];
  if (actor?.sessionId) {
    sql += ` AND (${pagePermissionRankQuery(true)}) >= 3
      AND EXISTS (SELECT 1 FROM sessions WHERE sid=? AND expires_at>? AND sess ->> '$.userId'=?)`;
    values.push(id, actor.id, actor.id, actor.id, actor.id, actor.sessionId, Date.now(), actor.id);
    if (actor.link) {
      sql += ` AND (${linkPermissionRankQuery()}) > 0`;
      values.push(id);
    }
  } else if (actor) {
    sql += ` AND (${linkPermissionRankQuery()}) >= 3`;
    values.push(id);
  }
  const statements = [
    db.prepare(sql).bind(...values),
    db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('live_revision_conflict') END"),
    db.prepare('DELETE FROM live_document_state WHERE page_id=?').bind(id),
  ];
  for (let offset = 0; offset < state.length; offset += PART_BYTES) {
    statements.push(db.prepare(
      'INSERT INTO live_document_state(page_id,part,revision,payload) VALUES (?,?,?,?)',
    ).bind(id, offset / PART_BYTES, revision, state.slice(offset, offset + PART_BYTES).buffer));
  }
  if (edited && actor) {
    statements.push(
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(revision, id),
      recordPageEditor(db, id, actor.id, revision),
      recordWorkspaceActivity(db, {
        ...workspaceActivityActor(actor), pageId: id, kind: 'pageEdited', createdAt: revision,
      }),
    );
  }
  if (edited || !actor) {
    statements.push(
      db.prepare(`INSERT INTO page_history(page_id,filename,content,created_at)
        SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM page_history WHERE page_id=? AND created_at>?)`)
        .bind(id, `${revision}-${crypto.randomUUID()}.json`, content, revision, id, revision - 30000),
      db.prepare(`DELETE FROM page_history WHERE page_id=? AND filename NOT IN
        (SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`).bind(id, id),
    );
  }
  await db.batch(statements);
  return { revision, state, content };
}
