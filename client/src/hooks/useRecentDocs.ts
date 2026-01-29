import { useState, useCallback } from 'react';

const STORAGE_KEY = 'recent-pages';
const MAX_RECENT = 8;

export interface RecentPage {
  id: string;
  title: string;
  visitedAt: number;
}

function load(): RecentPage[] {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function persist(docs: RecentPage[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(docs));
}

export function useRecentDocs() {
  const [recent, setRecent] = useState<RecentPage[]>(load);

  const addRecent = useCallback((id: string, title: string) => {
    setRecent(prev => {
      const filtered = prev.filter(d => d.id !== id);
      const next = [{ id, title, visitedAt: Date.now() }, ...filtered].slice(0, MAX_RECENT);
      persist(next);
      return next;
    });
  }, []);

  return { recent, addRecent };
}
