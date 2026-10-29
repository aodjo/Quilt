import { useState, useEffect, useCallback,useRef } from 'react';
import * as api from '../lib/api';
import type { TreeNode, Page, Team } from '../lib/api';

export function usePages() {
  const [sharedTree,setSharedTree]=useState<TreeNode[]>([]);
  const [personalTree, setPersonalTree] = useState<TreeNode[]>([]);
  const [teamTrees, setTeamTrees] = useState<Record<string, TreeNode[]>>({});
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [favorites, setFavorites] = useState<string[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const version=useRef(0);

  const refresh = useCallback(async () => {
    const generation=++version.current;
    try {
      const data = await api.fetchPages();
      if(generation!==version.current)return;
      setSharedTree(data.tree.shared||[]);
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
      walk(data.tree.shared || []);
      for (const nodes of Object.values(data.tree.teams || {})) {
        walk(nodes);
      }
      setPages(map);
    } catch (e) {
      console.error('Failed to fetch pages', e);
    } finally {
      if(generation===version.current)setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { refresh();return()=>{version.current++;}; }, []);

  useEffect(()=>{const changed=()=>{void refresh();};window.addEventListener('quilt:page-permissions',changed);window.addEventListener('focus',changed);return()=>{window.removeEventListener('quilt:page-permissions',changed);window.removeEventListener('focus',changed);};},[refresh]);

  return { sharedTree,personalTree, teamTrees, pages, favorites, teams, loading, refresh };
}
