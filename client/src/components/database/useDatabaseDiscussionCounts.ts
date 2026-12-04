import { useEffect, useState } from 'react';
import { fetchDatabaseDiscussionSummary, type DatabaseDiscussionScope } from '../../lib/api';

type Counts = {
  properties: ReadonlyMap<string, ReadonlyMap<string, number>>;
  rows: ReadonlyMap<string, number>;
};
const EMPTY: Counts = { properties: new Map(), rows: new Map() };

export function useDatabaseDiscussionCounts(databaseId: string | undefined, scope: DatabaseDiscussionScope, publicLink: boolean): Counts {
  const [result, setResult] = useState<{ databaseId: string; scope: DatabaseDiscussionScope; publicLink: boolean; counts: Counts }>();

  useEffect(() => {
    if (!databaseId) return;
    const controller = new AbortController();
    let fetching = false;
    let queued = false;
    const refresh = async () => {
      if (controller.signal.aborted) return;
      if (fetching) {
        queued = true;
        return;
      }
      fetching = true;
      try {
        const { items, rows } = await fetchDatabaseDiscussionSummary(databaseId, scope, { publicLink, signal: controller.signal });
        if (controller.signal.aborted) return;
        const properties = new Map<string, Map<string, number>>();
        for (const { rowId, propertyId, count } of items) {
          const byProperty = properties.get(rowId) ?? new Map<string, number>();
          byProperty.set(propertyId, count);
          properties.set(rowId, byProperty);
        }
        setResult({ databaseId, scope, publicLink, counts: {
          properties,
          rows: new Map(rows.map(({ rowId, count }) => [rowId, count])),
        } });
      } catch {
        if (!controller.signal.aborted) setResult({ databaseId, scope, publicLink, counts: EMPTY });
      } finally {
        fetching = false;
        if (queued) {
          queued = false;
          void refresh();
        }
      }
    };
    void refresh();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 5000);
    window.addEventListener('focus', refresh);
    window.addEventListener('quilt:page-comments-changed', refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('quilt:page-comments-changed', refresh);
    };
  }, [databaseId, scope, publicLink]);

  return result && result.databaseId === databaseId && result.scope === scope && result.publicLink === publicLink ? result.counts : EMPTY;
}
