import { useEffect, useState } from 'react';

const STORAGE_KEY = 'quilt.database.row.sections.collapsed';

function readCollapsedSections(): Set<string> | undefined {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : []);
  } catch {
    return undefined;
  }
}

export function useRowPropertySectionCollapse() {
  const [collapsed, setCollapsed] = useState(() => readCollapsedSections() ?? new Set<string>());

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      const next = readCollapsedSections();
      if (next) setCollapsed(next);
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  return {
    isSectionCollapsed: (sectionId: string) => collapsed.has(sectionId),
    toggleSection(sectionId: string) {
      const next = readCollapsedSections() ?? new Set(collapsed);
      if (collapsed.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Keep the current panel usable when browser storage is unavailable.
      }
      setCollapsed(next);
    },
  };
}
