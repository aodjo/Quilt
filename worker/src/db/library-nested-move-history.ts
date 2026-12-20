import type { LibraryNestedMoveHistoryRequest, LibraryNestedMoveHistoryResult } from '../lib/library-move-types';
import { retiredPrimarySourceSql } from './database-owned-sources';
import type { MoveParameters } from './library-move';
import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery } from './permissions';

// Capture locations independently of content revisions so edits survive both directions.
const parentSnapshot = (page: string) => `json_array(${page}.id,${page}.created_at,${page}.type,${page}.parent_id,
  ${page}.scope,${page}.team_id,${page}.owner_id, NULLIF(${page}.wrapped_key,'') IS NOT NULL)`;
const placement = (page: string) => `json_array(${page}.parent_id,${page}.scope,${page}.team_id,${page}.sort_order)`;
// Nested history is only recorded for a single root. Descendants keep
// their parent and order, inheriting scope and team only on a scope change.
// Referencing the full updates CTE twice exceeds SQLite's expansion limit.
const nextPlacement = `json_array(root.next_parent_id,root.next_scope,root.next_team_id,pos.position)`;
const sharingSnapshot = (branch: string) => `(
  SELECT json_group_array(json_array(page_id,kind,subject,access,detail)) FROM (
    SELECT grant_row.page_id,'permission' AS kind,grant_row.user_id AS subject,grant_row.permission AS access,NULL AS detail
    FROM page_permissions grant_row JOIN ${branch} branch ON branch.id=grant_row.page_id
    UNION ALL
    SELECT setting.page_id,'general',NULL,setting.general_access,setting.permission
    FROM page_access_settings setting JOIN ${branch} branch ON branch.id=setting.page_id
    UNION ALL
    SELECT share.page_id,'share',share.user_id,share.shared_by,share.wrapped_key
    FROM page_shares share JOIN ${branch} branch ON branch.id=share.page_id
    ORDER BY page_id,kind,subject
  )
)`;

function neighbor(at: string, before: boolean) {
  const comparison = before ? '<' : '>';
  const order = before ? 'DESC' : 'ASC';
  return `json((SELECT json_array(sibling.id,sibling.created_at,sibling.sort_order) FROM pages_meta sibling
    WHERE sibling.workspace_id=request.workspace_id AND sibling.id<>root.id
      AND sibling.parent_id IS ${at} ->> '$[0]' AND sibling.scope=${at} ->> '$[1]'
      AND CASE sibling.scope WHEN 'personal' THEN sibling.owner_id IS root.owner_id ELSE sibling.team_id IS ${at} ->> '$[2]' END
      AND (sibling.sort_order,sibling.created_at,sibling.id) ${comparison} (${at} ->> '$[3]',root.created_at,root.id)
    ORDER BY sibling.sort_order ${order},sibling.created_at ${order},sibling.id ${order} LIMIT 1))`;
}

const neighborsSnapshot = (location: string) => `json_array(
  json_array(${neighbor(location + '.old_location', true)},${neighbor(location + '.old_location', false)}),
  json_array(${neighbor(location + '.new_location', true)},${neighbor(location + '.new_location', false)})
)`;

export function recordLibraryNestedMove(
  db: D1Database, moveQuery: string, parameters: MoveParameters, id: string,
) {
  return db.prepare(`${moveQuery},
  nested_snapshot AS MATERIALIZED (
    SELECT root.id,${placement('root')} AS old_location,${nextPlacement} AS new_location,
      (SELECT json_group_array(json(${parentSnapshot('parent')}))
        FROM (SELECT page.* FROM pages_meta page WHERE page.id IN (
          root.parent_id,root.next_parent_id,request.target_id ->> '$.databaseId') ORDER BY page.id) parent
      ) AS parents,
      (SELECT json_group_array(json_array(page.id,page.created_at,page.owner_id,page.type,
        NULLIF(page.wrapped_key,'') IS NOT NULL,json(${placement('page')}),
        json(CASE WHEN page.id=root.id THEN ${nextPlacement}
          WHEN root.changes_scope THEN json_array(page.parent_id,root.next_scope,root.next_team_id,page.sort_order)
          ELSE ${placement('page')} END)))
        FROM subtree branch JOIN pages_meta page ON page.id=branch.id
        WHERE branch.root_id=root.id
      ) AS pages,
      CASE WHEN root.changes_scope THEN ${sharingSnapshot('subtree')} END AS sharing
    FROM root_moves root JOIN placements pos ON pos.id=root.id CROSS JOIN request
  )
  INSERT INTO library_nested_move_history(id,workspace_id,actor_id,page_id,database_row,original_parent,
    parents,pages,neighbors,sharing,created_at)
  SELECT ?,request.workspace_id,request.actor_id,root.id,request.target_id,root.parent_id,
    snapshot.parents,snapshot.pages,${neighborsSnapshot('snapshot')},snapshot.sharing,request.stamp
  FROM nested_snapshot snapshot JOIN pages_meta root ON root.id=snapshot.id CROSS JOIN request
  LEFT JOIN pages_meta previous ON previous.id=root.parent_id
  WHERE (SELECT fault FROM decision) IS NULL AND ${eligibleLocation('snapshot.old_location')}
    AND (previous.id IS NULL OR (
      previous.type='doc' AND NULLIF(previous.wrapped_key,'') IS NULL
      AND previous.scope IS root.scope AND previous.team_id IS root.team_id
      AND (previous.scope<>'personal' OR previous.owner_id=request.actor_id)
    ))
    AND length(CAST(snapshot.pages AS BLOB))+COALESCE(length(CAST(snapshot.sharing AS BLOB)),0)<1500000
  RETURNING id`).bind(...parameters, id);
}

const actorRank = (page: string) => `COALESCE((${pagePermissionRankQuery(false, page, 'request.actor_id')}),0)`;
const liveTeam = (location: string) => `EXISTS(SELECT 1 FROM teams team JOIN team_members member ON member.team_id=team.id
  WHERE team.id=${location} ->> '$[2]' AND team.workspace_id=request.workspace_id AND member.user_id=request.actor_id)`;
const eligibleLocation = (location: string) => `CASE ${location} ->> '$[1]'
  WHEN 'personal' THEN root.owner_id=request.actor_id
  WHEN 'team' THEN ${liveTeam(location)}
  ELSE 0 END`;

// Resolve the receipt, both locations, and the exact live subtree in one statement.
const transitionQuery = `WITH RECURSIVE
  request(id,actor_id,workspace_id,direction,version,request_id,stamp) AS (VALUES (?,?,?,?,?,?,?)),
  receipt AS MATERIALIZED (
    SELECT history.* FROM library_nested_move_history history JOIN request
      ON request.id=history.id AND request.workspace_id=history.workspace_id AND request.actor_id=history.actor_id
    WHERE EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=request.workspace_id AND user_id=request.actor_id)
  ),
  branch(id) AS (
    SELECT page_id FROM receipt
    UNION
    SELECT child.id FROM branch JOIN pages_meta child ON child.parent_id=branch.id
      CROSS JOIN request WHERE child.workspace_id=request.workspace_id
  ),
  snapshot AS MATERIALIZED (
    SELECT item.value ->> '$[0]' AS id,item.value ->> '$[1]' AS generation,item.value ->> '$[2]' AS owner_id,
      item.value ->> '$[3]' AS type,item.value ->> '$[4]' AS encrypted,
      item.value -> '$[5]' AS old_location,item.value -> '$[6]' AS new_location,
      CASE request.direction WHEN 'undo' THEN item.value -> '$[6]' ELSE item.value -> '$[5]' END AS current_location,
      CASE request.direction WHEN 'undo' THEN item.value -> '$[5]' ELSE item.value -> '$[6]' END AS next_location
    FROM receipt JOIN json_each(receipt.pages) item CROSS JOIN request
  ),
  valid AS MATERIALIZED (
    SELECT receipt.id FROM receipt CROSS JOIN request
    JOIN pages_meta root ON root.id=receipt.page_id
    JOIN snapshot root_snapshot ON root_snapshot.id=root.id
    JOIN pages_meta card ON card.id=receipt.database_row ->> '$.pageId'
    JOIN pages_meta source ON source.id=receipt.database_row ->> '$.databaseId' AND source.id=card.parent_id
    LEFT JOIN pages_meta previous ON previous.id=receipt.original_parent
    WHERE receipt.version=request.version AND receipt.last_request_id IS NOT request.request_id
      AND (receipt.version%2=0)=(request.direction='undo')
      AND root.workspace_id=request.workspace_id AND root.type='doc' AND NULLIF(root.wrapped_key,'') IS NULL
      AND ${actorRank('root.id')}>=4 AND NOT ${pageArchiveExistsSql('root.id')}
      AND ${eligibleLocation('root_snapshot.old_location')} AND ${eligibleLocation('root_snapshot.new_location')}
      AND (receipt.original_parent IS NULL OR (
        previous.id IS NOT NULL AND previous.workspace_id=request.workspace_id AND previous.type='doc'
        AND NULLIF(previous.wrapped_key,'') IS NULL
        AND previous.scope IS root_snapshot.old_location ->> '$[1]' AND previous.team_id IS root_snapshot.old_location ->> '$[2]'
        AND (previous.scope<>'personal' OR previous.owner_id=request.actor_id)
        AND ${actorRank('previous.id')}>=3 AND NOT ${pageArchiveExistsSql('previous.id')}
        AND NOT EXISTS(SELECT 1 FROM branch WHERE id=previous.id)
      ))
      AND card.workspace_id=request.workspace_id AND card.type='doc' AND NULLIF(card.wrapped_key,'') IS NULL
      AND ${actorRank('card.id')}>=3 AND NOT ${pageArchiveExistsSql('card.id')}
      AND NOT EXISTS(SELECT 1 FROM branch WHERE id=card.id)
      AND source.workspace_id=request.workspace_id AND source.type='database' AND NULLIF(source.wrapped_key,'') IS NULL
      AND NOT ${retiredPrimarySourceSql('source.id', 'source.created_at')} AND ${actorRank('source.id')}>=3
      AND EXISTS(SELECT 1 FROM page_content content
        JOIN json_each(CASE WHEN json_valid(content.content) THEN content.content ELSE '{}' END,'$.rows') row
        WHERE content.page_id=source.id AND content.type='database'
          AND row.value ->> '$.id'=receipt.database_row ->> '$.rowId' AND row.value ->> '$.pageId'=card.id)
      AND NOT EXISTS(SELECT 1 FROM json_each(receipt.parents) expected
        LEFT JOIN pages_meta parent ON parent.id=expected.value ->> '$[0]' AND parent.workspace_id=request.workspace_id
        WHERE parent.id IS NULL OR ${parentSnapshot('parent')} IS NOT json(expected.value))
      AND (SELECT COUNT(*) FROM branch)=(SELECT COUNT(*) FROM snapshot)
      AND NOT EXISTS(SELECT 1 FROM snapshot expected
        LEFT JOIN branch ON branch.id=expected.id
        LEFT JOIN pages_meta page ON page.id=branch.id
        WHERE page.id IS NULL OR page.created_at IS NOT expected.generation OR page.owner_id IS NOT expected.owner_id
          OR page.type IS NOT expected.type OR (NULLIF(page.wrapped_key,'') IS NOT NULL) IS NOT expected.encrypted
          OR ${placement('page')} IS NOT expected.current_location
          OR EXISTS(SELECT 1 FROM pages_meta child WHERE child.parent_id=page.id AND child.workspace_id IS NOT request.workspace_id))
      AND ${neighborsSnapshot('root_snapshot')}=receipt.neighbors
      AND (receipt.sharing IS NULL OR receipt.sharing=${sharingSnapshot('branch')})
  )`;

export async function applyLibraryNestedMoveHistory(
  db: D1Database, workspaceId: string, actorId: string, transition: LibraryNestedMoveHistoryRequest,
): Promise<LibraryNestedMoveHistoryResult | 'notFound' | 'changed'> {
  const { undoId, direction, expectedVersion, requestId } = transition;
  const stamp = Date.now();
  const bindings = [undoId, actorId, workspaceId, direction, expectedVersion, requestId, stamp];
  // The receipt advances only after the guarded metadata write in this D1 transaction.
  const [, , result] = await db.batch<{ id: string; version: number; lastRequestId: string | null }>([
    db.prepare(`${transitionQuery}
      UPDATE pages_meta AS page SET parent_id=next.next_location ->> '$[0]',
        scope=next.next_location ->> '$[1]',team_id=next.next_location ->> '$[2]',
        sort_order=next.next_location ->> '$[3]',updated_at=MAX(updated_at,(SELECT stamp FROM request))
      FROM snapshot next WHERE page.id=next.id AND next.current_location<>next.next_location
        AND EXISTS(SELECT 1 FROM valid)`).bind(...bindings),
    db.prepare(`UPDATE library_nested_move_history SET version=version+1,last_request_id=?
      WHERE id=? AND workspace_id=? AND actor_id=? AND version=? AND changes()>0`)
      .bind(requestId, undoId, workspaceId, actorId, expectedVersion),
    db.prepare(`SELECT page_id AS id,version,last_request_id AS lastRequestId
      FROM library_nested_move_history WHERE id=? AND workspace_id=? AND actor_id=?
        AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?)`)
      .bind(undoId, workspaceId, actorId, workspaceId, actorId),
  ]);
  const receipt = result?.results[0];
  if (!receipt) return 'notFound';
  if (receipt.version !== expectedVersion + 1 || receipt.lastRequestId !== requestId ||
      (expectedVersion % 2 === 0) !== (direction === 'undo')) return 'changed';
  return { movedIds: [receipt.id], version: receipt.version };
}
