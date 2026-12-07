import type { DatabaseRowMoveSibling } from '../lib/database-row-move-types';
import type { LibraryDestinationPlacement, MoveCommit } from './library-move';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

export interface DatabaseRowMoveSiblingSnapshot extends DatabaseRowMoveSibling {
  createdAt: number;
}

const withinDestination = (alias: string) => `${alias}.workspace_id=destination.workspace_id
  AND ${alias}.parent_id IS destination.parent_id AND ${alias}.scope=destination.scope
  AND ((destination.scope='team' AND ${alias}.team_id=destination.team_id)
    OR (destination.scope='personal' AND ${alias}.owner_id=destination.actor_id))`;
const destinationCte = 'destination(actor_id,workspace_id,parent_id,scope,team_id) AS (VALUES (?,?,?,?,?))';
const anchorQuery = `SELECT page.created_at AS createdAt
  FROM pages_meta page CROSS JOIN destination
  WHERE page.id=? AND ${withinDestination('page')}
    AND NULLIF(page.wrapped_key,'') IS NULL AND NOT ${pageArchiveExistsSql('page.id')}
    AND COALESCE((${pagePermissionRankQuery(false, 'page.id', 'destination.actor_id')}),0)>=3`;
const committed = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";

export function readDatabaseRowMoveSibling(
  db: D1Database, actorId: string, workspaceId: string, placement: LibraryDestinationPlacement, pageId: string,
) {
  return db.prepare(`WITH ${destinationCte} ${anchorQuery}`)
    .bind(actorId, workspaceId, placement.id, placement.scope, placement.teamId, pageId).first<{ createdAt: number }>();
}

export function placeDatabaseRowsBesideSibling(
  db: D1Database, actorId: string, workspaceId: string, placement: LibraryDestinationPlacement,
  sibling: DatabaseRowMoveSiblingSnapshot, movedIds: string[], commit: MoveCommit,
) {
  const scope = [actorId, workspaceId, placement.id, placement.scope, placement.teamId] as const;
  const items = JSON.stringify(movedIds);
  return [
    db.prepare(`WITH ${destinationCte}
      SELECT CASE WHEN NOT (${committed}) OR EXISTS(SELECT 1 FROM (${anchorQuery}) WHERE createdAt=?)
        THEN 1 ELSE json('database_row_sibling_changed') END`)
      .bind(...scope, commit.databaseId, commit.token, sibling.pageId, sibling.createdAt),
    db.prepare(`WITH ${destinationCte},
      incoming AS MATERIALIZED (SELECT value AS id,CAST(key AS INTEGER) AS position FROM json_each(?)),
      siblings AS MATERIALIZED (
        SELECT page.id,ROW_NUMBER() OVER (ORDER BY page.sort_order,page.created_at,page.id)-1 AS position
        FROM pages_meta page CROSS JOIN destination
        WHERE ${withinDestination('page')} AND page.id NOT IN (SELECT id FROM incoming)
      ),
      slot AS (SELECT position+? AS position FROM siblings WHERE id=?),
      ordered AS (
        SELECT siblings.id,siblings.position+CASE WHEN siblings.position>=slot.position THEN (SELECT COUNT(*) FROM incoming) ELSE 0 END AS position
        FROM siblings CROSS JOIN slot
        UNION ALL
        SELECT incoming.id,slot.position+incoming.position FROM incoming CROSS JOIN slot
      )
      UPDATE pages_meta AS page SET sort_order=ordered.position FROM ordered
      WHERE page.id=ordered.id AND page.sort_order IS NOT ordered.position AND ${committed}`)
      .bind(...scope, items, Number(sibling.position === 'after'), sibling.pageId, commit.databaseId, commit.token),
  ];
}
