import { useState, useEffect, useCallback } from 'react';
import * as api from '../lib/api';
import type { TreeNode, Page, Team } from '../lib/api';

export function usePages() {
  const [personalTree, setPersonalTree] = useState<TreeNode[]>([]);
  const [teamTrees, setTeamTrees] = useState<Record<string, TreeNode[]>>({});
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [favorites, setFavorites] = useState<string[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const data = await api.fetchPages();
      setPersonalTree(data.tree.personal || []);
      setTeamTrees(data.tree.teams || {});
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
      walk(data.tree.personal || []);
      for (const nodes of Object.values(data.tree.teams || {})) {
        walk(nodes);
      }
      setPages(map);
    } catch (e) {
      console.error('Failed to fetch pages', e);
    } finally {
      setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { refresh(); }, []);

  return { personalTree, teamTrees, pages, favorites, teams, loading, refresh };
}
