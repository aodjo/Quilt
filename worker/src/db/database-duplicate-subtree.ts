import type { Page } from '../types';
import type { Block, InlineContent } from '../../../client/src/lib/editor/block-types';
import { rowToPage } from './pages';
import { pagePermissionRankQuery } from './permissions';

export interface DuplicateSubtreeSource {
  page: Page;
  bodyType: 'doc' | 'database' | null;
  raw: string | null;
  sourceHostId: string | null;
  readable: boolean;
}

export interface DuplicateSubtreeEntry extends DuplicateSubtreeSource {
  id: string;
  parentId: string;
  content: string;
  order: number;
}

// A database inside a row is duplicated as a database with empty views.
// Include its owned sources, but do not walk its own materialized rows.
const subtree = `WITH RECURSIVE descendants(id) AS (
  SELECT value FROM json_each(?)
  UNION
  SELECT child.id FROM descendants branch JOIN pages_meta parent ON parent.id=branch.id
    JOIN pages_meta child ON child.parent_id=parent.id
    WHERE parent.type='doc' OR EXISTS(SELECT 1 FROM database_owned_sources owned
      WHERE owned.source_id=child.id AND owned.host_id=parent.id)
)`;

export async function databaseDuplicateSubtree(db: D1Database, ids: string[], workspaceId: string | null, actor: string) {
  if (!ids.length) return [];
  type Row = Parameters<typeof rowToPage>[0] & {
    bodyType: DuplicateSubtreeSource['bodyType']; raw: string | null; sourceHostId: string | null; readable: number;
  };
  const { results } = await db.prepare(`${subtree}
    SELECT p.*,body.type AS bodyType,body.content AS raw,owned.host_id AS sourceHostId,
      (p.workspace_id IS ? AND p.type IN ('doc','database') AND NULLIF(p.wrapped_key,'') IS NULL
        AND COALESCE((${pagePermissionRankQuery(false, 'p.id')}),0)>0) AS readable
    FROM descendants JOIN pages_meta p ON p.id=descendants.id
    LEFT JOIN page_content body ON body.page_id=p.id LEFT JOIN database_owned_sources owned ON owned.source_id=p.id
    ORDER BY p.sort_order,p.id`).bind(JSON.stringify(ids), workspaceId, actor, actor, actor, actor).all<Row>();
  return results.map(({ bodyType, raw, sourceHostId, readable, ...page }): DuplicateSubtreeSource => ({
    page: rowToPage(page), raw, bodyType, sourceHostId, readable: !!readable,
  }));
}

export function copiedRowDocument(
  raw: string, blocks: Block[], pages: ReadonlyMap<string, string>, views: ReadonlyMap<string, string>,
) {
  let changed = false;
  const remapInline = (part: InlineContent): InlineContent => {
    if (part.type === 'mention' && part.mentionType === 'page' && pages.has(part.id)) {
      changed = true;
      return { ...part, id: pages.get(part.id)! };
    }
    if (part.type !== 'text' || !part.styles.link?.startsWith('/')) return part;
    const link = part.styles.link, match = /^(\/(?:l\/)?)([A-Za-z0-9_-]+)(?=[/?#]|$)/.exec(link);
    if (!match) return part;
    const id = pages.get(match[2]!);
    if (!id) return part;
    const url = new URL(link, 'https://duplicate.invalid');
    const linked = url.searchParams.get('linkedView');
    if (linked && views.has(linked)) url.searchParams.set('linkedView', views.get(linked)!);
    changed = true;
    return { ...part, styles: { ...part.styles, link: `${match[1]}${id}${url.search}${url.hash}` } };
  };
  const remap = (block: Block): Block => {
    const linked = block.type === 'linkedDatabase' && block.props.linkedViewId && views.get(block.props.linkedViewId);
    if (linked) changed = true;
    return {
      ...block, ...(linked && { props: { ...block.props, linkedViewId: linked } }),
      content: block.content.map(remapInline), children: block.children.map(remap),
    };
  };
  const next = blocks.map(remap);
  return changed ? JSON.stringify(next) : raw;
}

const committed = 'EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND created_at=?)';
export function copyDatabaseDuplicateSubtree(
  db: D1Database, anchors: string[], copies: DuplicateSubtreeEntry[], root: [string, number], actor: string,
) {
  if (!anchors.length) return [];
  const [rootId, stamp] = root;
  const statements = [db.prepare(`${subtree}
    SELECT CASE WHEN NOT (${committed}) OR (SELECT count(*) FROM descendants)=?
      THEN 1 ELSE json('duplicate_document_tree_changed') END`)
    .bind(JSON.stringify(anchors), ...root, copies.length)];
  for (const { id, parentId, page, raw, bodyType, content, sourceHostId, order } of copies) {
    statements.push(
      db.prepare(`INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,sort_order,
        wrapped_key,created_at,updated_at,workspace_id)
        SELECT ?,original.title,?,original.type,original.icon,original.cover,copy.scope,copy.owner_id,copy.team_id,
          ?,NULL,?,?,copy.workspace_id
        FROM pages_meta original JOIN pages_meta copy ON copy.id=?
        LEFT JOIN page_content body ON body.page_id=original.id
        LEFT JOIN database_owned_sources owned ON owned.source_id=original.id
        WHERE original.id=? AND original.parent_id IS ? AND original.created_at=? AND original.type=?
          AND original.title=? AND COALESCE(original.icon,'')=? AND COALESCE(original.cover,'')=?
          AND COALESCE(original.sort_order,0)=? AND original.workspace_id IS copy.workspace_id AND NULLIF(original.wrapped_key,'') IS NULL
          AND body.type IS ? AND body.content IS ? AND owned.host_id IS ?
          AND COALESCE((${pagePermissionRankQuery(false, 'original.id')}),0)>0 AND ${committed}`)
        .bind(id, parentId, order, stamp, stamp, rootId, page.id, page.parentId, page.createdAt, page.type,
          page.title, page.icon, page.cover, page.order, bodyType, raw, sourceHostId, actor, actor, actor, actor, ...root),
      db.prepare(`SELECT CASE WHEN NOT (${committed}) OR changes()=1 THEN 1 ELSE json('duplicate_subtree_page_changed') END`)
        .bind(...root),
      db.prepare(`INSERT INTO page_content(page_id,type,content,updated_at) SELECT ?,?,?,? WHERE ${committed}`)
        .bind(id, page.type, content, stamp, ...root),
      db.prepare(`INSERT INTO page_access_settings(page_id,general_access,permission)
        SELECT ?,'restricted','view' WHERE ${committed}`).bind(id, ...root),
      db.prepare(`INSERT INTO page_creators(page_id,page_created_at,user_id)
        SELECT ?,?,id FROM users WHERE id=? AND ${committed}`).bind(id, stamp, actor, ...root),
    );
    if (sourceHostId) statements.push(db.prepare(`INSERT INTO database_owned_sources(source_id,host_id)
      SELECT ?,? WHERE ${committed}`).bind(id, parentId, ...root));
    if (page.type === 'database') statements.push(db.prepare(`INSERT INTO database_retired_primary_sources(host_id,host_created_at)
      SELECT ?,? FROM database_retired_primary_sources original WHERE original.host_id=? AND original.host_created_at=? AND ${committed}`)
      .bind(id, stamp, page.id, page.createdAt, ...root));
  }
  return statements;
}
