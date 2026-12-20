import { MAX_UPLOAD_BYTES, uploadExtension } from '../../../worker/src/lib/upload-format';
import { ApiError, fetchComments, fetchDatabase, fetchLinkedDatabaseView, fetchPage, fetchPages, type DbData, type TreeNode } from './api';
import { databaseViewPreferenceKey } from './databaseView';

const unreadable = (cause: unknown) => cause instanceof ApiError && (cause.status === 403 || cause.status === 404);

function exportView(data: DbData, preferred?: string | null) {
  const view = data.views.find(({ id }) => id === preferred) ?? data.views.find(({ id }) => id === data.defaultViewId);
  return view ? { data, view } : null;
}

function currentViewId(id: string, workspaceId: string | null, actorId?: string) {
  if (!actorId) return;
  try {
    return localStorage.getItem(databaseViewPreferenceKey(id, actorId, workspaceId));
  } catch {
    return undefined;
  }
}

export async function databaseExportPageLoader(
  workspaceId: string | null, sourceWorkspaceId: string | null, signal: AbortSignal, includeDatabases = false,
  currentViewActorId?: string,
) {
  const { tree } = await fetchPages({ workspaceId, signal });
  const childIds = new Map<string, string[]>();
  const index = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if ((node.type === 'doc' || includeDatabases) && !node.wrappedKey && (node.workspaceId ?? null) === sourceWorkspaceId)
        childIds.set(node.id, node.children.map(({ id }) => id));
      index(node.children);
    }
  };
  index(tree.personal);
  index(tree.shared ?? []);
  for (const nodes of Object.values(tree.teams)) index(nodes);

  return async (id: string) => {
    if (!childIds.has(id)) return null;
    try {
      const page = await fetchPage(id, workspaceId, { signal, trackRevision: false });
      if (page.wrappedKey || (page.workspaceId ?? null) !== sourceWorkspaceId) return null;
      const children = childIds.get(id);
      if (page.type === 'doc') return { ...page, childIds: children };
      if (!includeDatabases) return null;
      const database = exportView(await fetchDatabase(id, signal, workspaceId), currentViewId(id, workspaceId, currentViewActorId));
      return database && { ...page, content: '', childIds: children, database };
    } catch (cause) {
      if (unreadable(cause)) return null;
      throw cause;
    }
  };
}

export async function databaseExportLinkedView(
  pageId: string, linkId: string, workspaceId: string | null, signal: AbortSignal, useSourceDefault = false,
) {
  try {
    const { data, sourceId } = await fetchLinkedDatabaseView(linkId, signal, { workspaceId, hostPageId: pageId });
    const projection = exportView(useSourceDefault ? await fetchDatabase(sourceId, signal, workspaceId) : data);
    return projection && { ...projection, sourceId };
  } catch (cause) {
    if (unreadable(cause)) return null;
    throw cause;
  }
}

export async function databaseExportComments(
  pageId: string, workspaceId: string | null, signal: AbortSignal, allowMissing: boolean,
) {
  try {
    const { comments } = await fetchComments(pageId, { workspaceId: workspaceId ?? undefined, signal });
    return comments;
  } catch (cause) {
    if (allowMissing && unreadable(cause)) return [];
    throw cause;
  }
}

export async function databaseExportAsset(url: string, signal: AbortSignal) {
  const match = /^\/uploads\/([A-Za-z0-9_-]+\.(?:png|jpg|gif|webp))$/i.exec(url);
  if (!match) return null;
  const response = await fetch(url, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
  if (response.status === 403 || response.status === 404) return null;
  if (!response.ok) throw new Error();
  const extension = uploadExtension(response.headers.get('Content-Type'));
  if (!extension || !match[1].toLowerCase().endsWith(extension) ||
      Number(response.headers.get('Content-Length')) > MAX_UPLOAD_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.length <= MAX_UPLOAD_BYTES ? { name: match[1], bytes } : null;
}
