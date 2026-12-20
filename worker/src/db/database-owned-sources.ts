import type { Page, User } from '../types';
import type { DbData } from '../lib/database-types';
import { permissionRank, pagePermissionRankQuery } from './permissions';
import { recordPageCreator } from './page-creators';
import { recordPageEditor } from './page-editors';

/** Restorable owned views do not use up the active host's view limit. */
export const databaseHostedViewCount = (host: string) => `(SELECT count(*) FROM linked_database_views view
  WHERE view.page_id=${host} AND view.host_kind='database' AND NOT EXISTS(
    SELECT 1 FROM database_owned_sources owned WHERE owned.host_id=view.page_id AND owned.source_id=view.source_id
      AND NOT EXISTS(SELECT 1 FROM pages_meta live WHERE live.id=owned.source_id)
  ))`;

export const retiredPrimarySourceSql = (host: string, generation: string) => `EXISTS(
  SELECT 1 FROM database_retired_primary_sources retired WHERE retired.host_id=${host} AND retired.host_created_at=${generation}
)`;

export const liveOwnedDatabaseSourceSql = (source: string, host: string) => `(
  ${source}.type='database' AND ${host}.type='database' AND ${source}.workspace_id=${host}.workspace_id
    AND ${source}.parent_id=${host}.id AND NULLIF(${host}.wrapped_key,'') IS NULL
    AND EXISTS(SELECT 1 FROM database_owned_sources owned WHERE owned.source_id=${source}.id AND owned.host_id=${host}.id)
)`;

export const otherOwnedDatabaseSourceSql = (host: string, excluded: string) => `EXISTS(
  SELECT 1 FROM database_owned_sources owned JOIN pages_meta child ON child.id=owned.source_id
  WHERE owned.host_id=${host} AND child.id<>${excluded} AND child.parent_id=owned.host_id AND child.type='database'
)`;

export async function databasePrimarySourceRetired(db: D1Database, host: Pick<Page, 'id' | 'createdAt'>) {
  return !!await db.prepare(`SELECT 1 WHERE ${retiredPrimarySourceSql('?', '?')}`).bind(host.id, host.createdAt).first();
}

export async function ownedDatabaseSourceHost(db: D1Database, sourceId: string) {
  const record = await db.prepare('SELECT host_id FROM database_owned_sources WHERE source_id=?')
    .bind(sourceId).first<{ host_id: string }>();
  return record?.host_id ?? null;
}

export async function insertOwnedDatabaseSource(
  db: D1Database, host: Page, hostContent: string, id: string, initial: DbData, actor: User, requestHash: string,
) {
  const now = Date.now();
  const view = { ...initial.views[0]!, id };
  await db.batch([
    db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,
        sort_order,wrapped_key,created_at,updated_at,workspace_id)
      SELECT ?,?,host.id,'database','','',host.scope,host.owner_id,host.team_id,
        COALESCE((SELECT MAX(sort_order) FROM pages_meta WHERE parent_id=host.id),-1)+1,
        NULL,?,?,host.workspace_id
      FROM pages_meta host JOIN page_content body ON body.page_id=host.id AND body.type='database'
      WHERE host.id=? AND host.created_at=? AND host.type='database' AND host.wrapped_key IS NULL
        AND body.content=? AND NOT EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=host.id)
        AND (${pagePermissionRankQuery(false, 'host.id')})>=?
        AND ${databaseHostedViewCount('host.id')}<30`)
      .bind(id, initial.title, now, now, host.id, host.createdAt, hostContent,
        actor.id, actor.id, actor.id, actor.id, permissionRank('edit')),
    db.prepare("SELECT CASE WHEN changes()=1 THEN 1 ELSE json('owned_source_host_changed') END").bind(),
    db.prepare("INSERT INTO page_content(page_id,type,content,updated_at) VALUES (?,'database',?,?)")
      .bind(id, JSON.stringify(initial), now),
    db.prepare('INSERT INTO database_owned_sources(source_id,host_id) VALUES (?,?)').bind(id, host.id),
    db.prepare(`INSERT INTO linked_database_views(id,source_id,page_id,view_json,request_hash,host_kind)
      VALUES (?,?,?,?,?,'database')`).bind(id, id, host.id, JSON.stringify(view), requestHash),
    recordPageCreator(db, id, now, actor.id),
    recordPageEditor(db, id, actor.id, now),
  ]);
}
