import type { DbRowHistoryResult } from '../lib/database-types';
import type { DatabaseRowHistoryDiff } from '../lib/database-row-history';
import type { Page } from '../types';

type State = DbRowHistoryResult['state'];
type Direction = 'undo' | 'redo';

export interface DatabaseRowHistoryEntry {
  actor_id: string;
  action_hash: string;
  state: State;
  sequence: number;
  changed: number;
}

export type DatabaseRowHistoryWrite = {
  type: 'record';
  id: string;
  actorId: string;
  hash: string;
  changed: boolean;
  diff?: DatabaseRowHistoryDiff;
} | {
  type: 'transition';
  id: string;
  actorId: string;
  requestId: string;
  direction: Direction;
  sequence: number;
  state: State;
  changed: boolean;
};

const entryKey = 'page_id=? AND page_created_at=? AND history_id=?';
const requestKey = 'page_id=? AND page_created_at=? AND request_id=?';
const keyValues = (page: Page, id: string) => [page.id, page.createdAt, id] as const;

export async function databaseRowHistoryEntry(db: D1Database, page: Page, id: string) {
  return db.prepare(`SELECT actor_id,action_hash,state,sequence,changed FROM database_row_edit_history WHERE ${entryKey}`)
    .bind(...keyValues(page, id)).first<DatabaseRowHistoryEntry>();
}

export async function databaseRowHistoryRequest(db: D1Database, page: Page, requestId: string) {
  return db.prepare(`SELECT history_id,direction,changed FROM database_row_edit_requests WHERE ${requestKey}`)
    .bind(...keyValues(page, requestId)).first<{ history_id: string; direction: Direction; changed: number }>();
}

export async function readDatabaseRowHistoryDiff(db: D1Database, page: Page, id: string): Promise<DatabaseRowHistoryDiff> {
  const { results } = await db.prepare(`SELECT content FROM database_row_edit_chunks WHERE ${entryKey} ORDER BY ordinal`)
    .bind(...keyValues(page, id)).all<{ content: string }>();
  return JSON.parse(results.map(({ content }) => content).join('')) as DatabaseRowHistoryDiff;
}

export function databaseRowHistoryPrecondition(page: Page, write?: DatabaseRowHistoryWrite) {
  if (!write) return { sql: '', values: [] };
  const key = keyValues(page, write.id);
  if (write.type === 'record') return {
    sql: `AND NOT EXISTS(SELECT 1 FROM database_row_edit_history WHERE ${entryKey})`, values: [...key],
  };
  return {
    sql: `AND EXISTS(SELECT 1 FROM database_row_edit_history WHERE ${entryKey} AND actor_id=? AND sequence=?)
      AND NOT EXISTS(SELECT 1 FROM database_row_edit_requests WHERE ${requestKey})`,
    values: [...key, write.actorId, write.sequence, ...keyValues(page, write.requestId)],
  };
}

export function databaseRowHistoryStatements(db: D1Database, page: Page, serialized: string, write: DatabaseRowHistoryWrite) {
  const gate = 'EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content=?)';
  const condition = [page.id, serialized];
  const key = keyValues(page, write.id);
  if (write.type === 'transition') return [
    db.prepare(`UPDATE database_row_edit_history SET state=?,sequence=sequence+1
      WHERE ${entryKey} AND actor_id=? AND sequence=? AND ${gate}`)
      .bind(write.state, ...key, write.actorId, write.sequence, ...condition),
    db.prepare(`INSERT INTO database_row_edit_requests(page_id,page_created_at,request_id,history_id,direction,changed)
      SELECT ?,?,?,?,?,? WHERE ${gate}`)
      .bind(...keyValues(page, write.requestId), write.id, write.direction, Number(write.changed), ...condition),
  ];
  const statements = [db.prepare(`INSERT INTO database_row_edit_history
    (page_id,page_created_at,history_id,actor_id,action_hash,state,changed) SELECT ?,?,?,?,?,'applied',? WHERE ${gate}`)
    .bind(...key, write.actorId, write.hash, Number(write.changed), ...condition)];
  if (write.diff) {
    const json = JSON.stringify(write.diff);
    // A diff can contain both the old and new forms of the largest editable
    // cells. Split below D1's per-row limit without splitting surrogate pairs.
    for (let start = 0, ordinal = 0; start < json.length; ordinal++) {
      let end = Math.min(start + 128 * 1024, json.length);
      if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1]!)) end--;
      statements.push(db.prepare(`INSERT INTO database_row_edit_chunks(page_id,page_created_at,history_id,ordinal,content)
        SELECT ?,?,?,?,? WHERE ${gate}`).bind(...key, ordinal, json.slice(start, end), ...condition));
      start = end;
    }
  }
  return statements;
}
