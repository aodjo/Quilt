import { isParseError, parseContent, serializeBlocks } from '../../../client/src/lib/editor/serialization';
import type { Block } from '../../../client/src/lib/editor/block-types';
import { normalizeDatabase } from '../lib/database';
import { createDatabaseDateFilterContext } from '../lib/database-date-filter';
import { projectPublicDatabaseView } from '../lib/database-public-view';
import { isSafeDocumentLink } from '../lib/document-blocks';
import type { TrashListItem, TrashPreview } from '../types';
import { pagePermissionRankQuery } from './permissions';
import { listTrashDeletion, listTrashForUser, readTrashPreviewSnapshot, type TrashListEntry } from './trash';

interface LiveAncestor {
  id: string;
  title: string;
  parentId: string | null;
  workspaceId: string | null;
  createdAt: number;
}

interface TrashTeam {
  id: string;
  name: string | null;
  workspaceId: string | null;
}

interface TrashEditorName {
  trashId: string;
  id: string;
  name: string | null;
}

const deletionKey = ({ deletion, pageMeta, deletedAt }: TrashListEntry) =>
  deletion ? JSON.stringify([deletion.field, deletion.id, pageMeta.workspaceId ?? null, deletedAt]) : undefined;

async function describeTrashEntries(
  db: D1Database,
  userId: string,
  entries: readonly TrashListEntry[],
  cohort: readonly TrashListEntry[] = entries,
): Promise<TrashListItem[]> {
  if (!entries.length) return [];
  const parentIds = [...new Set(cohort.flatMap(({ pageMeta: { parentId } }) => parentId ? [parentId] : []))];
  const teamIds = [...new Set(entries.flatMap(({ pageMeta: { scope, teamId } }) => scope === 'team' && teamId ? [teamId] : []))];
  const editorRecords = entries.flatMap(({ trashId, pageId, pageMeta, lastEditor }) => lastEditor
    ? [[trashId, pageId, pageMeta.workspaceId ?? null, lastEditor.id]] : []);
  const [parents, teams, editors] = await Promise.all([
    parentIds.length ? db.prepare(`
      WITH RECURSIVE ancestors(id,title,parent_id,workspace_id,created_at) AS (
        SELECT id,title,parent_id,workspace_id,created_at FROM pages_meta WHERE id IN(SELECT value FROM json_each(?))
        UNION
        SELECT p.id,p.title,p.parent_id,p.workspace_id,p.created_at FROM pages_meta p
        JOIN ancestors a ON a.parent_id=p.id AND a.workspace_id IS p.workspace_id
      ), viewer(id) AS (VALUES (?))
      SELECT ancestor.id,ancestor.title,ancestor.parent_id AS parentId,
        ancestor.workspace_id AS workspaceId,ancestor.created_at AS createdAt
      FROM ancestors ancestor CROSS JOIN viewer
      WHERE (${pagePermissionRankQuery(false, 'ancestor.id', 'viewer.id')})>0
    `).bind(JSON.stringify(parentIds), userId).all<LiveAncestor>() : undefined,
    teamIds.length ? db.prepare(`
      SELECT t.id,CASE WHEN tm.user_id IS NOT NULL THEN t.name END AS name,t.workspace_id AS workspaceId
      FROM teams t LEFT JOIN team_members tm ON t.id=tm.team_id AND tm.user_id=?
      WHERE t.id IN(SELECT value FROM json_each(?))
    `).bind(userId, JSON.stringify(teamIds)).all<TrashTeam>() : undefined,
    editorRecords.length ? db.prepare(`
      WITH archived(trash_id,page_id,workspace_id,user_id) AS (
        SELECT value ->> '$[0]',value ->> '$[1]',value ->> '$[2]',value ->> '$[3]' FROM json_each(?)
      )
      SELECT a.trash_id AS trashId,u.id,COALESCE(NULLIF(trim(u.name),''),NULLIF(trim(u.username),'')) AS name
      FROM archived a JOIN users u ON u.id=a.user_id
      WHERE u.id=? OR EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=a.workspace_id AND wm.user_id=u.id)
        OR EXISTS(SELECT 1 FROM page_permissions g WHERE g.page_id=a.page_id AND g.user_id=u.id AND g.permission IN ('edit','full'))
    `).bind(JSON.stringify(editorRecords), userId).all<TrashEditorName>() : undefined,
  ]);
  const liveById = new Map(parents?.results.map((page) => [page.id, page]));
  const teamById = new Map(teams?.results.map((team) => [team.id, team]));
  const editorByTrash = new Map(editors?.results.map((editor) => [editor.trashId, editor]));
  const archivedByDeletion = new Map<string, Map<string, TrashListEntry>>();
  for (const entry of cohort) {
    const key = deletionKey(entry);
    if (!key) continue;
    const group = archivedByDeletion.get(key) ?? new Map();
    group.set(entry.pageId, entry);
    archivedByDeletion.set(key, group);
  }

  return entries.map((entry) => {
    const meta = entry.pageMeta;
    const team = meta.scope === 'team' && meta.teamId ? teamById.get(meta.teamId) : undefined;
    const teamspace = team?.name != null && team.workspaceId === (meta.workspaceId ?? null) ? { id: team.id, name: team.name } : undefined;
    const restorePlacement = meta.scope === 'team' && meta.ownerId === userId && !team && !entry.databaseRow ? 'personal' as const : undefined;
    const editor = editorByTrash.get(entry.trashId);
    const lastEditor = editor?.name ? { id: editor.id, name: editor.name } : undefined;
    const key = deletionKey(entry);
    const group = key ? archivedByDeletion.get(key) : undefined;
    const parentPath: TrashListItem['parentPath'] = [];
    const visited = new Set([entry.pageId]);
    let parentId = meta.parentId;
    let parentCreatedAt = entry.parentCreatedAt;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const archived = group?.get(parentId);
      if (archived && (parentCreatedAt === undefined || archived.pageMeta.createdAt === parentCreatedAt)) {
        parentPath.push({ id: archived.pageId, title: archived.pageMeta.title });
        parentId = archived.pageMeta.parentId;
        parentCreatedAt = archived.parentCreatedAt;
        continue;
      }
      const parent = liveById.get(parentId);
      if (!parent || parent.workspaceId !== (meta.workspaceId ?? null) || parent.createdAt > entry.deletedAt ||
          (parentCreatedAt !== undefined && parent.createdAt !== parentCreatedAt)) break;
      parentPath.push({ id: parent.id, title: parent.title });
      parentId = parent.parentId;
      parentCreatedAt = undefined;
    }
    return {
      trashId: entry.trashId, title: meta.title, type: meta.type, icon: meta.icon, scope: meta.scope,
      updatedAt: Math.max(meta.updatedAt, entry.contentUpdatedAt, entry.lastEditor?.editedAt ?? 0) || entry.deletedAt,
      deletedAt: entry.deletedAt, expiresAt: entry.expiresAt, parentPath: parentPath.reverse(),
      ...(teamspace && { teamspace }), ...(restorePlacement && { restorePlacement }), ...(lastEditor && { lastEditor }),
    };
  });
}

export async function listTrashMetadata(db: D1Database, userId: string, teamIds: readonly string[], workspaceId?: string) {
  const entries = await listTrashForUser(db, userId, teamIds, workspaceId);
  const items = await describeTrashEntries(db, userId, entries);
  return items.sort((left, right) => right.updatedAt - left.updatedAt || right.deletedAt - left.deletedAt ||
    left.trashId.localeCompare(right.trashId));
}

function previewDocumentBlocks(blocks: Block[]): Block[] {
  return blocks.flatMap((block) => {
    const children = previewDocumentBlocks(block.children);
    // A live embed is a reference, not part of the independent document snapshot.
    if (block.type === 'linkedDatabase') return children;
    const props = { ...block.props };
    if (props.url && !isSafeDocumentLink(props.url)) delete props.url;
    const content = block.content.map((inline) => {
      if (inline.type !== 'text' || !inline.styles.link || isSafeDocumentLink(inline.styles.link)) return inline;
      const styles = { ...inline.styles };
      delete styles.link;
      return { ...inline, styles };
    });
    return [{ ...block, props, content, children }];
  });
}

async function projectPreview(snapshot: NonNullable<Awaited<ReturnType<typeof readTrashPreviewSnapshot>>>): Promise<TrashPreview['preview']> {
  const { entry, contentType, content } = snapshot;
  if (entry.pageMeta.wrappedKey) return { type: 'unavailable', reason: 'protected' };
  if (content === null) return entry.pageMeta.type === 'doc' && contentType === null
    ? { type: 'doc', content: '[]' } : { type: 'unavailable', reason: 'missing' };
  if (contentType !== entry.pageMeta.type) return { type: 'unavailable', reason: 'unsupported' };
  try {
    if (contentType === 'doc') {
      const blocks = parseContent(content);
      return isParseError(blocks) ? { type: 'unavailable', reason: 'unsupported' }
        : { type: 'doc', content: serializeBlocks(previewDocumentBlocks(blocks)) };
    }
    const data = normalizeDatabase(JSON.parse(content));
    const view = data.views.find(({ id }) => id === data.defaultViewId);
    if (!view) return { type: 'unavailable', reason: 'missing' };
    const dateContext = createDatabaseDateFilterContext({ now: new Date(entry.deletedAt) });
    const projected = await projectPublicDatabaseView(entry.pageId, data, view, async () => null, undefined, { dateContext, frozen: true });
    return {
      type: 'database',
      data: {
        ...projected.data,
        rows: projected.data.rows.map(({ pageId: _pageId, ...row }) => row),
      },
    };
  } catch {
    return { type: 'unavailable', reason: 'unsupported' };
  }
}

export async function previewTrash(db: D1Database, userId: string, teamIds: readonly string[], workspaceId: string | undefined,
  id: string): Promise<TrashPreview | null> {
  const snapshot = await readTrashPreviewSnapshot(db, userId, teamIds, workspaceId, id);
  if (!snapshot) return null;
  const cohort = await listTrashDeletion(db, userId, teamIds, workspaceId, snapshot.entry);
  const [[item], preview] = await Promise.all([
    describeTrashEntries(db, userId, [snapshot.entry], [snapshot.entry, ...cohort]),
    projectPreview(snapshot),
  ]);
  return item ? { item, preview } : null;
}
