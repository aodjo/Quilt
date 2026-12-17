import type { ConversionGuard } from '../lib/library-types';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import { DatabaseRowRestoreConflict, restoreFromTrash } from './trash';
import { trashWindowSql } from './trash-retention';
import type { Page } from '../types';
import { otherOwnedDatabaseSourceSql, retiredPrimarySourceSql } from './database-owned-sources';

interface LibraryActor { userId: string; workspaceId: string }
interface OwnedSourcePlacement {
  hostId: string;
  hostCreatedAt: number;
  hostContent: string;
  sourceCreatedAt: number;
  expectedViews: number | null;
}
interface PrimarySourcePlacement {
  host: Page;
  raw: string;
  empty: string;
  rowPageIds: string[];
}

export class LibraryPageActionError extends Error {
  constructor(readonly reason: 'unavailable' | 'row' | 'changed' | 'invalidTree') {
    super(reason);
  }
}

const request = `request(actor_id,workspace_id,ids,operation_id,stamp) AS (VALUES (?,?,?,?,?))`;
const selected = `selected AS (
  SELECT p.* FROM request r JOIN json_each(r.ids) wanted JOIN pages_meta p ON p.id=wanted.value
    AND p.workspace_id IS r.workspace_id AND p.scope IN ('team','personal')
)`;
const canEdit = (alias: string) => `COALESCE((${pagePermissionRankQuery(false, `${alias}.id`, '(SELECT actor_id FROM request)')}),0)>=${permissionRank('edit')}`;
const selectionAllowed = `((SELECT COUNT(*) FROM selected)=(SELECT json_array_length(ids) FROM request)
  AND NOT EXISTS(SELECT 1 FROM selected page WHERE NOT (${canEdit('page')})))`;

const trashTree = (primary: boolean) => `ancestors(start_id,id,parent_id) AS (
    SELECT id,id,parent_id FROM selected
    UNION SELECT a.start_id,parent.id,parent.parent_id FROM ancestors a JOIN pages_meta parent ON parent.id=a.parent_id
      JOIN request r ON r.workspace_id IS parent.workspace_id
  ), roots AS (
    SELECT p.* FROM selected p WHERE NOT EXISTS (
      SELECT 1 FROM ancestors a JOIN selected parent ON parent.id=a.id WHERE a.start_id=p.id AND parent.id<>p.id
    )
  ), tree(root_id,id) AS (
    SELECT id,id FROM roots
    UNION SELECT tree.root_id,p.id FROM tree JOIN pages_meta p ON p.parent_id=tree.id
    ${primary ? "WHERE tree.root_id<>tree.id OR p.id IN(SELECT value FROM json_each((SELECT row_page_ids FROM primary_source)))" : ''}
  )`;

const ownedSourcePreflight = `WHEN NOT EXISTS(
    SELECT 1 FROM roots root
    JOIN database_owned_sources owned ON owned.source_id=root.id AND owned.host_id=root.parent_id
    JOIN pages_meta host ON host.id=owned.host_id AND host.workspace_id IS root.workspace_id
    JOIN page_content body ON body.page_id=host.id AND body.type='database'
    WHERE host.id=? AND host.type='database' AND host.created_at=? AND body.content=? AND root.created_at=?
      AND host.wrapped_key IS NULL AND ${canEdit('host')}
      AND (NOT ${retiredPrimarySourceSql('host.id', 'host.created_at')} OR ${otherOwnedDatabaseSourceSql('host.id', 'root.id')})
      AND (? IS NULL OR (SELECT count(*) FROM linked_database_views view
        WHERE view.page_id=host.id AND view.source_id=root.id AND view.host_kind='database')=?)
  ) THEN 'changed'`;

const primarySourcePreflight = `WHEN NOT EXISTS(
    SELECT 1 FROM roots host JOIN page_content body ON body.page_id=host.id AND body.type='database'
    CROSS JOIN primary_source source
    WHERE host.id=source.id AND host.created_at=source.generation AND host.type='database' AND host.wrapped_key IS NULL
      AND body.content=source.raw AND NOT ${retiredPrimarySourceSql('host.id', 'host.created_at')}
      AND ${otherOwnedDatabaseSourceSql('host.id', 'host.id')}
      AND NOT EXISTS(SELECT 1 FROM json_each(source.row_page_ids) row
        LEFT JOIN pages_meta child ON child.id=row.value
        WHERE child.id IS NULL OR child.parent_id IS NOT host.id OR child.type<>'doc')
  ) THEN 'changed'`;

const trashPreflight = (ownedSource: boolean, primary: boolean) => `CASE
  WHEN NOT ${selectionAllowed} THEN 'unavailable'
  ${primary ? primarySourcePreflight : ownedSource ? ownedSourcePreflight : "WHEN EXISTS(SELECT 1 FROM roots root JOIN pages_meta parent ON parent.id=root.parent_id AND parent.type='database') THEN 'row'"}
  WHEN NOT EXISTS(SELECT 1 FROM roots)
    OR EXISTS(SELECT 1 FROM selected WHERE NOT EXISTS(SELECT 1 FROM tree WHERE tree.id=selected.id))
    OR EXISTS(SELECT 1 FROM tree GROUP BY id HAVING COUNT(*)>1)
    OR EXISTS(SELECT 1 FROM tree JOIN selected root ON root.id=tree.root_id JOIN pages_meta child ON child.id=tree.id
      WHERE child.workspace_id IS NOT root.workspace_id OR child.scope IS NOT root.scope
        OR child.team_id IS NOT root.team_id OR (root.scope='personal' AND child.owner_id IS NOT root.owner_id))
    THEN 'invalidTree'
  WHEN EXISTS(SELECT 1 FROM roots root JOIN pages_meta parent ON parent.id=root.parent_id
    WHERE NOT (root.scope='personal' AND root.owner_id=(SELECT actor_id FROM request)) AND NOT (${canEdit('parent')}))
    THEN 'unavailable'
  WHEN EXISTS(SELECT 1 FROM tree JOIN pages_meta page ON page.id=tree.id WHERE NOT (${canEdit('page')})) THEN 'unavailable'
  ELSE 'ok' END`;

const managed = `managed(id) AS (
  SELECT p.id FROM pages_meta p JOIN request r ON p.workspace_id IS r.workspace_id
    WHERE EXISTS(SELECT 1 FROM page_access_settings s WHERE s.page_id=p.id)
      OR EXISTS(SELECT 1 FROM page_permissions g WHERE g.page_id=p.id)
  UNION SELECT p.id FROM managed m JOIN pages_meta p ON p.parent_id=m.id JOIN request r ON p.workspace_id IS r.workspace_id
)`;

const comments = `(SELECT json_group_array(json(item)) FROM (
  SELECT json_object('pageId',c.page_id,'id',c.comment_id,'text',c.text,'authorId',c.author_id,'authorName',c.author_name,
    'parentId',c.parent_id,'blockId',CASE WHEN c.parent_id IS NULL THEN c.block_id END,
    'propertyId',CASE WHEN c.parent_id IS NULL THEN c.property_id END,
    'textAnchor',CASE WHEN c.parent_id IS NULL AND json_valid(c.text_anchor_json) THEN json(c.text_anchor_json) END,
    'resolved',json(CASE WHEN c.resolved THEN 'true' ELSE 'false' END),'createdAt',c.created_at,
    'editedAt',c.edited_at,'reactions',json('[]')) AS item
  FROM comments c WHERE c.page_id=p.id ORDER BY c.position,c.created_at,c.comment_id
))`;
const reactions = `(SELECT json_group_array(json(item)) FROM (
  SELECT json_object('pageId',r.page_id,'commentId',r.comment_id,'emoji',r.emoji,'userId',r.user_id,'userName',r.user_name) AS item
  FROM comment_reactions r WHERE r.page_id=p.id ORDER BY r.comment_id,r.position
))`;
const favorites = `(SELECT json_group_array(json(item)) FROM (
  SELECT json_object('pageId',f.page_id,'userId',f.user_id,'position',f.position,'createdAt',f.created_at) AS item
  FROM favorites f WHERE f.page_id=p.id ORDER BY f.position,f.created_at,f.user_id
))`;
const history = `(SELECT json_group_array(json(item)) FROM (
  SELECT json_object('filename',h.filename,'content',h.content,'createdAt',h.created_at) AS item
  FROM page_history h WHERE h.page_id=p.id ORDER BY h.filename
))`;

// Keep the same snapshot shape the ordinary Trash restore already understands.
const pageSnapshot = (primary: boolean) => `json_object(
  'id',p.id,'title',p.title,'parentId',p.parent_id,'type',p.type,'icon',COALESCE(p.icon,''),'cover',COALESCE(p.cover,''),
  'scope',p.scope,'ownerId',p.owner_id,'teamId',p.team_id,'workspaceId',p.workspace_id,'order',p.sort_order,
  'wrappedKey',p.wrapped_key,'createdAt',p.created_at,'updatedAt',p.updated_at,
  '_pageTreeDeletion',r.operation_id||':'||tree.root_id,'_libraryBulkTrash',r.operation_id,'_libraryTrashActor',r.actor_id,
  '_trashContentUpdatedAt',body.updated_at,'_lastEditorId',editor.user_id,'_lastEditorAt',editor.edited_at,
  '_pageTreeParentCreatedAt',CASE WHEN tree.root_id=tree.id THEN parent.created_at END,
  ${primary ? "'_databasePrimarySource',CASE WHEN tree.root_id=tree.id THEN 1 END, '_databasePrimarySourceChild',CASE WHEN tree.root_id<>tree.id THEN 1 END," : ''}
  '_databaseRowEditors',CASE WHEN body.type='database' THEN (
    SELECT json_group_array(json_array(e.row_id,e.user_id,e.edited_at)) FROM database_row_last_editors e
    JOIN json_each(CASE WHEN json_valid(body.content) THEN body.content END,'$.rows') row
      ON row.type='object' AND row.value ->> '$.id'=e.row_id AND row.value ->> '$.pageId' IS NULL
    WHERE e.database_id=p.id
  ) END
)`;

const batchSnapshots = `t.retention_workspace_id IS ? AND t.page_meta_json ->> '$._libraryBulkTrash'=?`;

export function trashLibraryPages(db: D1Database, actor: LibraryActor, ids: string[], conversion?: ConversionGuard) {
  return trashPages(db, actor, ids, undefined, undefined, conversion);
}

export function trashOwnedSource(
  db: D1Database, actor: { userId: string; workspaceId: string | null }, id: string, placement: OwnedSourcePlacement,
) {
  return trashPages(db, actor, [id], placement);
}

export async function trashDatabasePrimarySource(
  db: D1Database, actor: { userId: string; workspaceId: string | null }, placement: PrimarySourcePlacement,
) {
  return trashPages(db, actor, [placement.host.id], undefined, placement);
}

async function trashPages(
  db: D1Database, actor: { userId: string; workspaceId: string | null }, ids: string[], owned?: OwnedSourcePlacement,
  primary?: PrimarySourcePlacement, conversion?: ConversionGuard,
) {
  const operation = crypto.randomUUID();
  const stamp = Date.now();
  const input = [actor.userId, actor.workspaceId, JSON.stringify(ids), operation, stamp,
    ...(primary ? [primary.host.id, primary.host.createdAt, primary.raw, JSON.stringify(primary.rowPageIds)] : [])];
  const ctes = `WITH RECURSIVE ${request},${primary ? 'primary_source(id,generation,raw,row_page_ids) AS (VALUES (?,?,?,?)),' : ''}
    ${selected},${trashTree(!!primary)}`;
  const guard = trashPreflight(!!owned, !!primary);
  const guardInput = owned ? [...input, owned.hostId, owned.hostCreatedAt, owned.hostContent, owned.sourceCreatedAt,
    owned.expectedViews, owned.expectedViews] : input;
  const preflight = await db.prepare(`${ctes} SELECT ${guard} AS result`)
    .bind(...guardInput).first<{ result: 'ok' | LibraryPageActionError['reason'] }>();
  if (preflight?.result !== 'ok') throw new LibraryPageActionError(preflight?.result ?? 'unavailable');

  let removed: Array<{ id: string; trashId: string }>;
  try {
    // Permissions and tree membership are checked again in the same transaction
    // that captures the live bodies, comments and history and removes the pages.
    const statements = await db.batch<{ id: string; trashId: string }>([
      // Undo may only remove the exact leaf documents produced by the conversion.
      ...(conversion ? [db.prepare(`SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM json_each(?) expected
        LEFT JOIN pages_meta p ON p.id=(expected.value ->> '$.id')
        LEFT JOIN page_content b ON b.page_id=p.id
        WHERE p.parent_id IS NOT ? OR p.owner_id IS NOT ? OR p.type IS NOT 'doc' OR p.wrapped_key IS NOT NULL
          OR p.title IS NOT (expected.value ->> '$.title') OR b.content IS NOT (expected.value ->> '$.content')
          OR EXISTS (SELECT 1 FROM pages_meta child WHERE child.parent_id=p.id)
          OR EXISTS (SELECT 1 FROM comments comment WHERE comment.page_id=p.id)
      ) THEN 1 ELSE json('library_trash_changed') END`)
        .bind(JSON.stringify(conversion.pages), conversion.parentId, actor.userId)] : []),
      db.prepare(`${ctes}
        SELECT CASE WHEN (${guard})='ok' THEN 1 ELSE json('library_trash_changed') END`).bind(...guardInput),
      db.prepare(`${ctes},${managed}
        INSERT OR IGNORE INTO page_access_settings(page_id,general_access,permission)
        SELECT DISTINCT tree.id,'restricted','view' FROM tree JOIN managed ON managed.id=tree.id
        ${primary ? 'WHERE tree.id<>tree.root_id' : ''}`).bind(...input),
      db.prepare(`${ctes}
        INSERT INTO trash_meta(trash_id,page_id,page_meta_json,comments_json,reactions_json,favorites_json,history_json,deleted_at)
        SELECT lower(hex(randomblob(16))),p.id,${pageSnapshot(!!primary)},${comments},${reactions},${favorites},${history},r.stamp
        FROM tree JOIN pages_meta p ON p.id=tree.id CROSS JOIN request r
        LEFT JOIN pages_meta parent ON parent.id=p.parent_id
        LEFT JOIN page_content body ON body.page_id=p.id LEFT JOIN page_last_editors editor ON editor.page_id=p.id`).bind(...input),
      db.prepare(`INSERT INTO trash_content(trash_id,type,content,deleted_at)
        SELECT t.trash_id,body.type,body.content,t.deleted_at FROM trash_meta t JOIN page_content body ON body.page_id=t.page_id
        WHERE ${batchSnapshots}`)
        .bind(actor.workspaceId, operation),
      db.prepare(`DELETE FROM search_tokens WHERE page_id IN (SELECT t.page_id FROM trash_meta t WHERE ${batchSnapshots})`)
        .bind(actor.workspaceId, operation),
      db.prepare(`DELETE FROM pages_meta WHERE id IN (SELECT t.page_id FROM trash_meta t WHERE ${batchSnapshots}
        ${primary ? "AND t.page_meta_json ->> '$._databasePrimarySource' IS NULL" : ''})`)
        .bind(actor.workspaceId, operation),
      ...(primary ? [
        db.prepare(`INSERT INTO database_retired_primary_sources(host_id,host_created_at,trash_id)
          SELECT t.page_id,?,t.trash_id FROM trash_meta t WHERE ${batchSnapshots} AND t.page_id=?
            AND t.page_meta_json ->> '$._databasePrimarySource'=1`)
          .bind(primary.host.createdAt, actor.workspaceId, operation, primary.host.id),
        db.prepare("UPDATE page_content SET content=?,updated_at=MAX(updated_at+1,?) WHERE page_id=? AND type='database'")
          .bind(primary.empty, stamp, primary.host.id),
        db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(stamp, primary.host.id),
        db.prepare('DELETE FROM published_pages WHERE page_id=?').bind(primary.host.id),
      ] : []),
      db.prepare(`SELECT t.page_id AS id,t.trash_id AS trashId FROM trash_meta t WHERE ${batchSnapshots}
        AND t.page_meta_json ->> '$._pageTreeDeletion'=?||':'||t.page_id`).bind(actor.workspaceId, operation, operation),
    ]);
    removed = statements.at(-1)?.results ?? [];
  } catch (error) {
    if (String(error).includes('malformed JSON')) throw new LibraryPageActionError('changed');
    throw error;
  }
  const roots = new Map(removed.map(({ id, trashId }) => [id, trashId]));
  const trashedIds = ids.filter((id) => roots.has(id));
  return { trashedIds, trashIds: trashedIds.map((id) => roots.get(id)!) };
}

export async function changeLibraryPageIcons(db: D1Database, actor: LibraryActor, ids: string[], icon: string) {
  const input = [actor.userId, actor.workspaceId, JSON.stringify(ids), '', Date.now()];
  const { results } = await db.prepare(`WITH ${request},${selected}
    SELECT p.id,p.created_at AS createdAt,p.icon,${selectionAllowed} AS allowed FROM selected p`)
    .bind(...input).all<{ id: string; createdAt: number; icon: string | null; allowed: number }>();
  if (results.length !== ids.length || !results[0]?.allowed) throw new LibraryPageActionError('unavailable');
  const expected = JSON.stringify(results.map(({ id, createdAt, icon: oldIcon }) => [id, createdAt, oldIcon]));
  const changes = JSON.stringify(results.filter(({ icon: value }) => (value ?? '') !== icon).map(({ id }) => id));
  try {
    await db.batch([
      db.prepare(`WITH ${request},${selected} SELECT CASE WHEN ${selectionAllowed} AND NOT EXISTS (
        SELECT 1 FROM json_each(?) old LEFT JOIN selected p ON p.id=old.value ->> '$[0]'
        WHERE p.id IS NULL OR p.created_at IS NOT (old.value ->> '$[1]') OR p.icon IS NOT (old.value ->> '$[2]')
      ) THEN 1 ELSE json('library_icon_changed') END`).bind(...input, expected),
      db.prepare(`UPDATE pages_meta SET icon=?,updated_at=MAX(updated_at,?) WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(icon, input[4], changes),
      db.prepare(`INSERT INTO page_last_editors(page_id,user_id,edited_at)
        SELECT id,?,? FROM pages_meta WHERE id IN (SELECT value FROM json_each(?))
        ON CONFLICT(page_id) DO UPDATE SET user_id=excluded.user_id,edited_at=MAX(page_last_editors.edited_at,excluded.edited_at)`)
        .bind(actor.userId, input[4], changes),
    ]);
  } catch (error) {
    if (String(error).includes('malformed JSON')) throw new LibraryPageActionError('changed');
    throw error;
  }
  return { updatedIds: results.filter(({ icon: value }) => (value ?? '') !== icon).map(({ id }) => id) };
}

const undoMeta = "CASE WHEN json_valid(t.page_meta_json) THEN t.page_meta_json ELSE '{}' END";
const undoCandidate = `SELECT 1 FROM trash_meta t CROSS JOIN undo_request r
  WHERE t.trash_id=r.trash_id AND t.retention_workspace_id=r.workspace_id
    AND (${undoMeta}) ->> '$._libraryTrashActor'=r.actor_id
    AND (${undoMeta}) ->> '$._pageTreeDeletion'=(((${undoMeta}) ->> '$._libraryBulkTrash')||':'||t.page_id)
    AND ${trashWindowSql('t.visible_until', 'visible')}
    AND (((${undoMeta}) ->> '$.ownerId'=r.actor_id)
      OR EXISTS(SELECT 1 FROM page_permissions g WHERE g.page_id=t.page_id AND g.user_id=r.actor_id AND g.permission IN ('edit','full'))
      OR EXISTS(SELECT 1 FROM pages_meta parent WHERE parent.id=((${undoMeta}) ->> '$.parentId')
        AND parent.workspace_id=r.workspace_id AND parent.scope IS ((${undoMeta}) ->> '$.scope')
        AND parent.team_id IS ((${undoMeta}) ->> '$.teamId')
        AND (((${undoMeta}) ->> '$.scope')='team' OR parent.owner_id IS ((${undoMeta}) ->> '$.ownerId'))
        AND parent.created_at IS ((${undoMeta}) ->> '$._pageTreeParentCreatedAt')
        AND COALESCE((${pagePermissionRankQuery(false, 'parent.id', 'r.actor_id')}),0)>=${permissionRank('edit')})
      OR (((${undoMeta}) ->> '$.scope')='team' AND NOT EXISTS(SELECT 1 FROM page_access_settings s WHERE s.page_id=t.page_id)
        AND EXISTS(SELECT 1 FROM team_members tm JOIN teams team ON team.id=tm.team_id AND team.workspace_id=r.workspace_id
          JOIN workspace_members wm ON wm.workspace_id=r.workspace_id AND wm.user_id=r.actor_id
          WHERE tm.team_id=((${undoMeta}) ->> '$.teamId') AND tm.user_id=r.actor_id)))`;

/** Undo receipts belong to the deleting actor and cannot grant general Trash access. */
export async function restoreLibraryTrash(db: D1Database, actor: LibraryActor, trashIds: string[]) {
  const restoredIds: string[] = [];
  const remainingTrashIds: string[] = [];
  for (const trashId of trashIds) {
    const requestSql = 'WITH undo_request(actor_id,workspace_id,trash_id) AS (VALUES (?,?,?))';
    const input = [actor.userId, actor.workspaceId, trashId];
    if (!await db.prepare(`${requestSql} ${undoCandidate}`).bind(...input).first()) {
      remainingTrashIds.push(trashId);
      continue;
    }
    const guard = db.prepare(`${requestSql} SELECT CASE WHEN EXISTS(${undoCandidate}) THEN 1 ELSE json('library_undo_changed') END`)
      .bind(...input);
    try {
      const page = await restoreFromTrash(db, trashId, actor.userId, guard);
      if (page) restoredIds.push(page.id);
      else remainingTrashIds.push(trashId);
    } catch (error) {
      if (!(error instanceof DatabaseRowRestoreConflict) && !String(error).includes('malformed JSON')) throw error;
      remainingTrashIds.push(trashId);
    }
  }
  return { restoredIds, remainingTrashIds };
}
