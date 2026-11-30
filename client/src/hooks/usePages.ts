import { useState, useEffect, useCallback, useRef } from 'react';
import * as api from '../lib/api';
import type { TreeNode, Page, Team } from '../lib/api';

function patchTree(nodes: TreeNode[], fields: Map<string, Partial<Page>>): TreeNode[] {
  return nodes.map((node) => ({
    ...node,
    ...fields.get(node.id),
    children: node.children ? patchTree(node.children, fields) : node.children,
  }));
}

export function usePages() {
  const [sharedTree, setSharedTree] = useState<TreeNode[]>([]);
  const [personalTree, setPersonalTree] = useState<TreeNode[]>([]);
  const [teamTrees, setTeamTrees] = useState<Record<string, TreeNode[]>>({});
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [favorites, setFavorites] = useState<string[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const version = useRef(0);
  const pendingFields = useRef(new Map<string, Partial<Page>>());

  const previewPage = useCallback((id: string, fields: Partial<Page>) => {
    pendingFields.current.set(id, { ...pendingFields.current.get(id), ...fields });
    setPages((current) => ({ ...current, [id]: { ...current[id], ...fields } }));
    const patch = (nodes: TreeNode[]): TreeNode[] =>
      nodes.map((node) => ({
        ...node,
        ...(node.id === id ? fields : {}),
        children: node.children ? patch(node.children) : node.children,
      }));
    setSharedTree(patch);
    setPersonalTree(patch);
    setTeamTrees((current) =>
      Object.fromEntries(Object.entries(current).map(([id, nodes]) => [id, patch(nodes)])),
    );
  }, []);

  const finishPageUpdate = useCallback((id: string) => {
    // A fetch started before the save must not restore an older title.
    version.current++;
    pendingFields.current.delete(id);
  }, []);

  const refresh = useCallback(async () => {
    const generation = ++version.current;
    try {
      const data = await api.fetchPages();
      if (generation !== version.current) return;
      const shared = patchTree(data.tree.shared || [], pendingFields.current);
      const personal = patchTree(data.tree.personal || [], pendingFields.current);
      const teamPages = Object.fromEntries(
        Object.entries(data.tree.teams || {}).map(([id, nodes]) => [
          id,
          patchTree(nodes, pendingFields.current),
        ]),
      );
      setSharedTree(shared);
      setPersonalTree(personal);
      setTeamTrees(teamPages);
      setFavorites(data.favorites || []);
      setTeams(data.teams || []);

      // Build flat pages map from all trees
      const map: Record<string, Page> = {};
      function walk(nodes: TreeNode[]) {
        for (const n of nodes) {
          const { children, ...page } = n;
          map[page.id] = page;
          if (children) walk(children);
        }
      }
      walk(personal);
      walk(shared);
      for (const nodes of Object.values(teamPages)) {
        walk(nodes);
      }
      setPages(map);
    } catch (e) {
      console.error('Failed to fetch pages', e);
    } finally {
      if (generation === version.current) setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    refresh();
    return () => {
      version.current++;
    };
  }, []);

  useEffect(() => {
    const changed = () => {
      void refresh();
    };
    window.addEventListener('quilt:page-permissions', changed);
    window.addEventListener('focus', changed);
    return () => {
      window.removeEventListener('quilt:page-permissions', changed);
      window.removeEventListener('focus', changed);
    };
  }, [refresh]);

  return {
    sharedTree,
    personalTree,
    teamTrees,
    pages,
    favorites,
    teams,
    loading,
    refresh,
    previewPage,
    finishPageUpdate,
  };
}
