import { useState, useEffect, useCallback } from 'react';
import * as api from '../lib/api';
import type { TreeNode, Page } from '../lib/api';

export function usePages() {
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const data = await api.fetchPages();
      setTree(data.tree);

      // Build flat pages map from tree
      const map: Record<string, Page> = {};
      function walk(nodes: TreeNode[]) {
        for (const n of nodes) {
          const { children, ...page } = n;
          map[page.id] = page;
          if (children) walk(children);
        }
      }
      walk(data.tree);
      setPages(map);
    } catch (e) {
      console.error('Failed to fetch pages', e);
    } finally {
      setLoading(false);
    }
  }, []);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { refresh(); }, []);

  return { tree, pages, loading, refresh };
}
