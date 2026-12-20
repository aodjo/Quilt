import type { Page, PageContent, User } from '../types';
import type { Block } from '../../../client/src/lib/editor/block-types';
import type { DbView } from '../lib/database-types';
import { readDatabaseBlockDocument } from '../lib/database-block';
import { flattenDocumentBlocks } from '../lib/document-blocks';
import { databaseHostedViewCount, otherOwnedDatabaseSourceSql, retiredPrimarySourceSql } from './database-owned-sources';
import { pageArchiveExistsSql } from './page-archives';
import { recordPageEditor } from './page-editors';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import { recordWorkspaceActivity, workspaceActivityActor } from './workspace-activity';
import { splitPrimaryDatabaseSource, type PrimaryDatabaseSourceMove } from './database-primary-source-move';

export interface DatabaseSourceMoveView { id: string; view_json: string; previous_view_id?: string | null }
export interface DatabaseSourceMoveResult { databaseId: string; viewId: string }

export interface DatabaseSourceMoveWrite {
  id: string;
  requestHash: string;
  host: Page;
  source: Page;
  destination: Page;
  hostContent: string;
  sourceContent: string;
  destinationContent: PageContent;
  views: DatabaseSourceMoveView[];
  moveViews: boolean;
  arrivalView?: DbView;
  result: DatabaseSourceMoveResult;
  destinationBlocks?: Block[];
  nextSourceContent?: string;
  primary?: PrimaryDatabaseSourceMove;
}

export class DatabaseSourceMoveConflict extends Error {}

const byteLength = (content: string) => new TextEncoder().encode(content).byteLength;
const limit = 4 * 1024 * 1024;

export function databaseSourceDestinationBlocks(content: string, id: string, source: Page): Block[] {
  if (byteLength(content) > limit) throw new DatabaseSourceMoveConflict('The destination document is too large');
  const blocks = readDatabaseBlockDocument(content);
  const positions = flattenDocumentBlocks(blocks);
  const blockId = `source_page_${id}`;
  if (positions.has(blockId) || positions.size >= 10_000)
    throw new DatabaseSourceMoveConflict('The destination document cannot fit another page');
  const entry: Block = { id: blockId, type: 'paragraph', props: {}, children: [],
    content: [{ type: 'mention', mentionType: 'page', id: source.id, name: source.title }] };
  const last = blocks.at(-1);
  const blank = last?.type === 'paragraph' && !last.children.length &&
    last.content.every((part) => part.type === 'text' && !part.text);
  const next = blank ? [...blocks.slice(0, -1), entry, last] : [...blocks, entry];
  if (byteLength(JSON.stringify(next)) > limit) throw new DatabaseSourceMoveConflict('The destination document is too large');
  return next;
}

export async function databaseSourceMoveReceipt(db: D1Database, id: string) {
  return db.prepare(`SELECT actor_id AS actorId,request_hash AS requestHash,database_id AS databaseId,view_id AS viewId
    FROM database_source_moves WHERE id=?`).bind(id)
    .first<DatabaseSourceMoveResult & { actorId: string; requestHash: string }>();
}

export function databaseSourceMoveStatements<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  write: DatabaseSourceMoveWrite, actor: User, now: number,
) {
  const { source, host, destination, destinationContent, views, primary } = write;
  const toDatabase = destination.type === 'database';
  const viewCount = (write.moveViews ? views.length : 0) + (write.arrivalView ? 1 : 0);
  const sourceId = primary?.id ?? source.id;
  const tree = `subtree(id) AS (
    SELECT ${primary ? 'value FROM json_each(?)' : '?'} UNION SELECT page.id FROM pages_meta page JOIN subtree ON page.parent_id=subtree.id
  )`;
  const roots = primary ? JSON.stringify(primary.rowPages) : source.id;
  const sourceParent = primary
    ? `JOIN pages_meta source ON source.id=host.id`
    : `JOIN database_owned_sources owned ON owned.host_id=host.id
       JOIN pages_meta source ON source.id=owned.source_id AND source.parent_id=host.id`;
  const origin = primary
    ? `AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=host.id)
       AND NOT ${retiredPrimarySourceSql('host.id', 'host.created_at')}
       AND ${otherOwnedDatabaseSourceSql('host.id', 'host.id')}
       AND NOT EXISTS(SELECT 1 FROM json_each(?) expected LEFT JOIN pages_meta child ON child.id=expected.value
         WHERE child.id IS NULL OR child.parent_id IS NOT host.id OR child.type<>'doc')
       ${write.moveViews ? '' : `AND ${databaseHostedViewCount('host.id')}+?<=30`}`
    : `AND (NOT ${retiredPrimarySourceSql('host.id', 'host.created_at')} OR ${otherOwnedDatabaseSourceSql('host.id', 'source.id')})
       AND (SELECT COUNT(*) FROM linked_database_views WHERE page_id=host.id AND source_id=source.id AND host_kind='database')=?`;
  const actorParams = [actor.id, actor.id, actor.id, actor.id];
  const statements = [
    db.prepare(`WITH RECURSIVE ${tree}
      SELECT CASE WHEN EXISTS(
        SELECT 1 FROM pages_meta host ${sourceParent}
        JOIN pages_meta destination ON destination.id=?
        JOIN page_content source_body ON source_body.page_id=source.id AND source_body.type='database'
        JOIN page_content host_body ON host_body.page_id=host.id AND host_body.type='database'
        JOIN page_content destination_body ON destination_body.page_id=destination.id AND destination_body.type=destination.type
        WHERE source.id=? AND source.created_at=? AND source.wrapped_key IS NULL AND source.type='database'
          AND source_body.content=? AND source.workspace_id IS host.workspace_id AND source.scope=host.scope
          AND source.team_id IS host.team_id AND source.owner_id IS host.owner_id
          AND host.id=? AND host.created_at=? AND host.type='database' AND host.wrapped_key IS NULL AND host_body.content=?
          AND destination.id<>host.id AND destination.created_at=? AND destination.type=? AND destination.wrapped_key IS NULL
          AND destination.workspace_id IS host.workspace_id AND destination.scope IN ('personal','team')
          AND destination_body.content=? AND destination_body.updated_at=?
          AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=destination.id)
          AND NOT ${pageArchiveExistsSql('destination.id')} AND NOT ${pageArchiveExistsSql('source.id')}
          AND NOT EXISTS(SELECT 1 FROM subtree WHERE id=destination.id)
          AND NOT EXISTS(SELECT 1 FROM subtree JOIN pages_meta child ON child.id=subtree.id
            WHERE child.workspace_id IS NOT source.workspace_id OR child.scope IS NOT source.scope
              OR child.team_id IS NOT source.team_id OR (child.wrapped_key IS NOT NULL AND (
                child.scope IS NOT destination.scope OR child.team_id IS NOT destination.team_id
                OR (child.owner_id IS source.owner_id AND child.owner_id IS NOT destination.owner_id))))
          AND (${pagePermissionRankQuery(false, 'host.id')})>=${permissionRank('full')}
          AND (${pagePermissionRankQuery(false, 'destination.id')})>=${permissionRank('edit')}
          ${origin}
          ${toDatabase ? `AND ${databaseHostedViewCount('destination.id')}+?<=30` : ''}
      ) THEN 1 ELSE json('data_source_move_changed') END`)
      .bind(roots, destination.id, source.id, source.createdAt, write.sourceContent, host.id, host.createdAt,
        write.hostContent, destination.createdAt, destination.type, destinationContent.content, destinationContent.updatedAt,
        ...actorParams, ...actorParams,
        ...(primary ? [roots, ...(write.moveViews ? [] : [views.length])] : [views.length]),
        ...(toDatabase ? [viewCount] : [])),
  ];
  for (const view of primary ? [] : views) {
    statements.push(db.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM linked_database_views
      WHERE id=? AND source_id=? AND page_id=? AND host_kind='database' AND view_json=?)
      THEN 1 ELSE json('data_source_view_changed') END`).bind(view.id, source.id, host.id, view.view_json));
  }
  statements.push(
    db.prepare(`INSERT INTO database_source_moves(id,actor_id,request_hash,database_id,view_id) VALUES (?,?,?,?,?)`)
      .bind(write.id, actor.id, write.requestHash, write.result.databaseId, write.result.viewId),
  );
  if (primary) {
    statements.push(...splitPrimaryDatabaseSource(db, write, primary, actor, now));
  } else {
    statements.push(
      db.prepare(`WITH RECURSIVE ${tree}
      UPDATE pages_meta SET
        parent_id=CASE WHEN id=? THEN ? ELSE parent_id END,
        sort_order=CASE WHEN id=? THEN (SELECT COALESCE(MAX(sort_order),-1)+1 FROM pages_meta WHERE parent_id=?) ELSE sort_order END,
        scope=?, team_id=?, owner_id=CASE WHEN id=? OR owner_id IS ? THEN ? ELSE owner_id END,
        updated_at=MAX(updated_at,?) WHERE id IN(SELECT id FROM subtree)`)
        .bind(source.id, source.id, destination.id, source.id, destination.id,
          destination.scope, destination.teamId, source.id, source.ownerId, destination.ownerId, now),
      db.prepare('DELETE FROM page_permissions WHERE page_id=?').bind(source.id),
      db.prepare('DELETE FROM page_access_settings WHERE page_id=?').bind(source.id),
    );
  }
  if (toDatabase) {
    if (!primary) statements.push(db.prepare('UPDATE database_owned_sources SET host_id=? WHERE source_id=?').bind(destination.id, source.id));
    if (!primary && write.moveViews) statements.push(db.prepare(`UPDATE linked_database_views SET page_id=?
      WHERE page_id=? AND source_id=? AND host_kind='database'`).bind(destination.id, host.id, source.id));
    if (write.arrivalView) statements.push(db.prepare(`INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind)
      VALUES (?,?,?,?,?,'database')`).bind(write.arrivalView.id, sourceId, destination.id, JSON.stringify(write.arrivalView), write.requestHash));
  } else if (!primary) {
    statements.push(db.prepare('DELETE FROM database_owned_sources WHERE source_id=?').bind(source.id));
    if (write.moveViews) statements.push(db.prepare(`DELETE FROM linked_database_views
      WHERE page_id=? AND source_id=? AND host_kind='database'`).bind(host.id, source.id));
    if (write.nextSourceContent) statements.push(db.prepare(`UPDATE page_content SET content=?,updated_at=MAX(updated_at+1,?)
      WHERE page_id=? AND type='database'`).bind(write.nextSourceContent, now, source.id));
  }
  statements.push(recordWorkspaceActivity(db, {
    ...workspaceActivityActor(actor), pageId: sourceId, kind: 'pageMoved', createdAt: now,
  }));
  return statements;
}

export async function commitDatabaseSourceMove(db: D1Database, write: DatabaseSourceMoveWrite, actor: User) {
  const now = Math.max(Date.now(), write.destinationContent.updatedAt + 1);
  const statements = databaseSourceMoveStatements(db, write, actor, now);
  if (write.destinationBlocks) {
    statements.push(
      db.prepare("UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='doc'")
        .bind(JSON.stringify(write.destinationBlocks), now, write.destination.id),
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, write.destination.id),
      recordPageEditor(db, write.destination.id, actor.id, now),
    );
  }
  await db.batch(statements);
}
