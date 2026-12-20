import type { User } from '../types';
import type { DatabaseSourceMoveWrite } from './database-source-move';
import { recordPageEditor } from './page-editors';

export interface PrimaryDatabaseSourceMove {
  id: string;
  rowPages: string[];
  emptyHostContent: string;
  sourceContent: string;
}

/** Transfer the source content and row tree while leaving the containing page in place. */
export function splitPrimaryDatabaseSource<Statement>(
  db: { prepare(sql: string): { bind(...values: unknown[]): Statement } },
  write: DatabaseSourceMoveWrite, primary: PrimaryDatabaseSourceMove, actor: User, now: number,
) {
  const { host, destination, views, moveViews, requestHash } = write;
  const { id, emptyHostContent, sourceContent, rowPages } = primary;
  const statements = [
    db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,
        sort_order,wrapped_key,created_at,updated_at,workspace_id)
      SELECT ?,?,?, 'database','','',scope,owner_id,team_id,
        COALESCE((SELECT MAX(sort_order) FROM pages_meta WHERE parent_id=destination.id),-1)+1,
        NULL,?,?,workspace_id FROM pages_meta destination WHERE id=?`)
      .bind(id, host.title, destination.id, host.createdAt, now, destination.id),
    db.prepare("INSERT INTO page_content(page_id,type,content,updated_at) VALUES (?,'database',?,?)").bind(id, sourceContent, now),
    db.prepare(`WITH RECURSIVE roots(id) AS (SELECT value FROM json_each(?)),
      tree(id) AS (SELECT id FROM roots UNION SELECT page.id FROM pages_meta page JOIN tree ON page.parent_id=tree.id)
      UPDATE pages_meta SET parent_id=CASE WHEN id IN(SELECT id FROM roots) THEN ? ELSE parent_id END,
        scope=?,team_id=?,owner_id=CASE WHEN owner_id IS ? THEN ? ELSE owner_id END,
        updated_at=MAX(updated_at,?) WHERE id IN(SELECT id FROM tree)`)
      .bind(JSON.stringify(rowPages), id, destination.scope, destination.teamId, host.ownerId, destination.ownerId, now),
    db.prepare(`INSERT INTO database_retired_primary_sources(host_id,host_created_at,trash_id)
      VALUES (?,?,NULL)`).bind(host.id, host.createdAt),
    db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, host.id),
    db.prepare('DELETE FROM published_pages WHERE page_id=?').bind(host.id),
    // A block displaying the containing page itself still points at the container.
    db.prepare(`UPDATE linked_database_views SET source_id=?,previous_source_id=COALESCE(previous_source_id,source_id) WHERE source_id=?
      AND NOT (id=source_id AND page_id IS ? AND host_kind='document')`).bind(id, host.id, host.parentId),
    db.prepare(`INSERT INTO page_creators(page_id,page_created_at,user_id)
      SELECT ?,page_created_at,user_id FROM page_creators WHERE page_id=? AND page_created_at=?`)
      .bind(id, host.id, host.createdAt),
    recordPageEditor(db, id, actor.id, now),
  ];
  if (destination.type === 'database') {
    statements.push(db.prepare('INSERT INTO database_owned_sources(source_id,host_id) VALUES (?,?)').bind(id, destination.id));
  }
  const viewHost = moveViews ? destination : host;
  if (viewHost.type === 'database') {
    for (const view of views) {
      statements.push(db.prepare(`INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind,previous_view_id)
        VALUES (?,?,?,?,?,'database',?)`).bind(view.id, id, viewHost.id, view.view_json, requestHash,
        view.previous_view_id ?? null));
    }
  }

  // Configured forms and source history belong to the data, while page ACLs stay on the container.
  for (const table of ['database_template_repeats', 'page_history']) {
    statements.push(db.prepare(`UPDATE ${table} SET page_id=? WHERE page_id=?`).bind(id, host.id));
  }
  for (const table of ['database_row_last_editors', 'database_row_creators', 'database_form_sharing',
    'database_form_submissions', 'database_form_email_subscriptions', 'database_form_uploads']) {
    const generation = table === 'database_row_last_editors' ? '' : ' AND database_created_at=?';
    statements.push(db.prepare(`UPDATE ${table} SET database_id=? WHERE database_id=?${generation}`)
      .bind(id, host.id, ...(generation ? [host.createdAt] : [])));
  }
  for (const table of ['database_deleted_properties', 'database_form_property_history']) {
    statements.push(db.prepare(`UPDATE ${table} SET page_id=? WHERE page_id=? AND page_created_at=?`)
      .bind(id, host.id, host.createdAt));
  }
  statements.push(
    db.prepare("UPDATE page_content SET content=?,updated_at=MAX(updated_at+1,?) WHERE page_id=?")
      .bind(emptyHostContent, now, host.id),
    db.prepare(`INSERT INTO database_row_edit_history(page_id,page_created_at,history_id,actor_id,action_hash,state,sequence,changed)
      SELECT ?,page_created_at,history_id,actor_id,action_hash,state,sequence,changed FROM database_row_edit_history
      WHERE page_id=? AND page_created_at=?`).bind(id, host.id, host.createdAt),
    db.prepare(`UPDATE database_row_edit_chunks SET page_id=? WHERE page_id=? AND page_created_at=?`)
      .bind(id, host.id, host.createdAt),
    db.prepare(`UPDATE database_row_edit_requests SET page_id=? WHERE page_id=? AND page_created_at=?`)
      .bind(id, host.id, host.createdAt),
    db.prepare(`DELETE FROM database_row_edit_history WHERE page_id=? AND page_created_at=?`)
      .bind(host.id, host.createdAt),
    // Read paths inside known configuration collections, never rewrite row titles or ordinary text.
    db.prepare(`WITH RECURSIVE references_to_source AS MATERIALIZED (
      SELECT body.page_id,body.content,ref.fullkey AS json_path,
        row_number() OVER (PARTITION BY body.page_id ORDER BY ref.fullkey) AS ordinal
      FROM pages_meta page JOIN page_content body ON body.page_id=page.id
      CROSS JOIN (SELECT '$.schema.properties' AS path UNION ALL SELECT '$.rowLayoutTabs.tabs' UNION ALL SELECT '$.views') section
      JOIN json_tree(CASE WHEN instr(body.content,?)>0 AND json_valid(body.content) THEN body.content ELSE '{}' END,section.path) ref
      WHERE page.workspace_id IS ? AND page.id<>? AND body.type='database' AND page.wrapped_key IS NULL AND ref.atom=?
        AND ((ref.key='databaseId' AND (ref.path GLOB '$.schema.properties[[]*[]].relation'
            OR ref.path GLOB '$.schema.properties[[]*[]].button.create'
            OR ref.path GLOB '$.schema.properties[[]*[]].button.createPages[[]*[]]'
            OR ref.path GLOB '$.schema.properties[[]*[]].button.editPages[[]*[]]'))
          OR (ref.key='sourceId' AND (ref.path GLOB '$.rowLayoutTabs.tabs[[]*[]]'
            OR ref.path GLOB '$.views[[]*[]].dashboard[[]*[]].widgets[[]*[]]'
            OR ref.path GLOB '$.views[[]*[]].dashboardFilters[[]*[]]')))
    ), remapped(page_id,content,ordinal) AS (
      SELECT page_id,json_set(content,json_path,?),ordinal FROM references_to_source WHERE ordinal=1
      UNION ALL SELECT next.page_id,json_set(remapped.content,next.json_path,?),next.ordinal
      FROM remapped JOIN references_to_source next ON next.page_id=remapped.page_id AND next.ordinal=remapped.ordinal+1
    )
    UPDATE page_content SET content=json_set(remapped.content,
        '$.revision', COALESCE(CAST(remapped.content ->> '$.revision' AS INTEGER),0)+1, '$._commit',?),
      updated_at=MAX(page_content.updated_at+1,?)
    FROM remapped WHERE page_content.page_id=remapped.page_id AND NOT EXISTS(
      SELECT 1 FROM references_to_source next WHERE next.page_id=remapped.page_id AND next.ordinal=remapped.ordinal+1
    )`).bind(host.id, host.workspaceId ?? null, host.id, host.id, id, id, write.id, now),
  );
  return statements;
}
