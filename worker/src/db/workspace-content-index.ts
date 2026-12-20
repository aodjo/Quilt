import { normalizeSearch } from '../../../client/src/lib/searchText';
import { displayedPageText } from '../lib/page-search-content';
import { pagePermissionRankQuery } from './permissions';
import { type WorkspaceTrashActor } from './workspace-trash-access';
import { parseJsonArray } from './util';

/** Index only bodies the searcher could already read through the page API. */
export async function refreshWorkspaceContentIndex(db: D1Database, actor: WorkspaceTrashActor, signal?: AbortSignal) {
  const chunkSize = 16;
  let cursor = '';
  for (;;) {
    signal?.throwIfAborted();
    const { results } = await db.prepare(`WITH authority AS (
      SELECT workspace_id,user_id FROM workspace_members WHERE workspace_id=? AND user_id=? AND role='owner'
    ) SELECT p.id,p.type,p.created_at AS createdAt,s.search_generation AS generation,COALESCE(body.content,'') AS content,
      CASE WHEN p.type='database' THEN (SELECT json_group_array(json_array(child.id,child.title,marker.page_id IS NOT NULL)) FROM pages_meta child
        LEFT JOIN page_archives marker ON marker.page_id=child.id AND marker.page_created_at=child.created_at
        WHERE child.parent_id=p.id AND child.workspace_id=p.workspace_id AND child.type='doc' AND COALESCE(child.wrapped_key,'')='') END AS titles
      FROM authority a JOIN pages_meta p ON p.workspace_id=a.workspace_id
      JOIN page_search_text s ON s.page_id=p.id LEFT JOIN page_content body ON body.page_id=p.id
      WHERE p.id>? AND COALESCE(p.wrapped_key,'')='' AND s.dirty=1
        AND (${pagePermissionRankQuery(false, 'p.id', 'a.user_id')})>0
      ORDER BY p.id LIMIT ?`).bind(actor.workspaceId, actor.actorId, cursor, chunkSize)
      .all<{ id: string; type: string; createdAt: number; generation: number; content: string; titles: string | null }>();
    signal?.throwIfAborted();
    if (!results.length) return;
    const batch = results.map(({ id, type, createdAt, content, generation, titles }) => {
      const children = parseJsonArray<[string, string, number]>(titles ?? '[]');
      const text = displayedPageText(id, type, content, new Map(children.map(([pageId, title, archived]) => [
        pageId, { title, archived: Boolean(archived) },
      ])));
      return db.prepare(`UPDATE page_search_text SET content=?,normalized=?,dirty=0
        WHERE page_id=? AND search_generation=? AND dirty=1 AND EXISTS (
          SELECT 1 FROM pages_meta WHERE id=? AND workspace_id=? AND created_at=? AND COALESCE(wrapped_key,'')=''
        )`).bind(text, normalizeSearch(text), id, generation, id, actor.workspaceId, createdAt);
    });
    await db.batch(batch);
    if (results.length < chunkSize) return;
    cursor = results[results.length - 1]!.id;
  }
}
