import { ApiError, fetchPage, fetchPages, type TreeNode } from './api';

export async function databaseExportPageLoader(
  workspaceId: string | null, sourceWorkspaceId: string | null, signal: AbortSignal,
) {
  const { tree } = await fetchPages({ workspaceId, signal });
  const childIds = new Map<string, string[]>();
  const index = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if (node.type === 'doc' && !node.wrappedKey && (node.workspaceId ?? null) === sourceWorkspaceId)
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
      if (page.type !== 'doc' || page.wrappedKey || (page.workspaceId ?? null) !== sourceWorkspaceId) return null;
      return { ...page, childIds: childIds.get(id) };
    } catch (cause) {
      if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) return null;
      throw cause;
    }
  };
}
