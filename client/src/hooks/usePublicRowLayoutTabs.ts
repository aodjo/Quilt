import { useEffect, useMemo, useState } from 'react';
import type { DbData } from '../lib/api';
import { databaseReaderCalendarHeaders } from '../lib/databaseCalendar';
import { parseDatabaseSnapshot } from '../lib/databaseSnapshot';

type Resource<T> = { value: T } | { failed: true };

function publicTabsPath(hostId: string) {
  return `/api/link-pages/${encodeURIComponent(hostId)}/database-tabs`;
}

function usePublicTabResource<T>(url?: string, refreshMs = 2000) {
  const [request, setRequest] = useState<{ url?: string; response?: Resource<T> }>({ url });
  if (request.url !== url) setRequest({ url });

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const accept = (response: Resource<T>) => {
      if (!controller.signal.aborted) {
        setRequest((current) => current.url === url ? { url, response } : current);
      }
    };
    let fetching = false;
    const load = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const result = await fetch(url, { cache: 'no-store', signal: controller.signal, headers: databaseReaderCalendarHeaders() });
        if (!result.ok) throw new Error('Link unavailable');
        accept({ value: await result.json() as T });
      } catch {
        accept({ failed: true });
      } finally {
        fetching = false;
      }
    };
    void load();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, refreshMs);
    window.addEventListener('focus', load);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', load);
    };
  }, [url, refreshMs]);

  return request.url === url ? request.response : undefined;
}

export function usePublicRowLayoutTabs(hostId?: string): DbData['rowLayoutTabs'] {
  const response = usePublicTabResource<{ rowLayoutTabs?: DbData['rowLayoutTabs'] }>(
    hostId ? publicTabsPath(hostId) : undefined,
  );
  return response && 'value' in response ? response.value.rowLayoutTabs : undefined;
}

export function usePublicRowLayoutView(hostId: string, tabId: string, rowId?: string) {
  const context = rowId ? `?${new URLSearchParams({ row: rowId })}` : '';
  return usePublicTabResource<{ data: DbData }>(
    `${publicTabsPath(hostId)}/${encodeURIComponent(tabId)}${context}`,
  );
}

export function usePublicRowLayoutHost(hostId?: string) {
  const response = usePublicTabResource<{ id: string; type: string; content: string }>(
    hostId ? `/api/link-pages/${encodeURIComponent(hostId)}` : undefined,
    4500,
  );
  const result = response && 'value' in response ? response.value : undefined;
  const content = result?.id === hostId && result?.type === 'database' ? result.content : undefined;
  return useMemo(() => content === undefined ? undefined : parseDatabaseSnapshot(content), [content]);
}
