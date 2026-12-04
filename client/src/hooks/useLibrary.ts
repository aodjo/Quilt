import { useCallback, useEffect, useRef, useState } from 'react';
import type { LibraryResult, LibraryPreferences } from '../../../worker/src/lib/library-types';
import { fetchLibrary, recordLibraryVisit, saveLibraryPreferences } from '../lib/api';

export function useLibrary(workspaceId: string) {
  const [data, setData] = useState<LibraryResult>();
  const [failed, setFailed] = useState(false);
  const lifetime = useRef<AbortController>(null);
  const currentRead = useRef<AbortController>(null);
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  const refresh = useCallback(async () => {
    const parent = lifetime.current;
    if (!parent || parent.signal.aborted) return;
    currentRead.current?.abort();
    const current = new AbortController();
    currentRead.current = current;
    const signal = AbortSignal.any([parent.signal, current.signal]);
    setFailed(false);
    try {
      const result = await fetchLibrary(workspaceId, signal);
      if (!signal.aborted) setData(result);
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (currentRead.current === current) currentRead.current = null;
    }
  }, [workspaceId]);

  useEffect(() => {
    const active = new AbortController();
    lifetime.current = active;
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => {
      active.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  const save = useCallback((patch: LibraryPreferences) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return Promise.resolve();
    // Apply writes in click order, including quick switches between sections.
    const write = writes.current.catch(() => undefined).then(async () => {
      signal.throwIfAborted();
      const { preferences } = await saveLibraryPreferences(workspaceId, patch, signal);
      if (signal.aborted) return;
      if (currentRead.current) void refresh();
      setData((previous) => previous && { ...previous, preferences });
      if (!currentRead.current) setFailed(false);
    });
    writes.current = write;
    return write;
  }, [refresh, workspaceId]);

  const visit = useCallback((id: string) => {
    // PageContent can mount before the app-level Library effect during a direct load.
    void Promise.resolve().then(async () => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted) return;
      await recordLibraryVisit(workspaceId, id, signal);
      if (!signal.aborted) await refresh();
    }).catch(() => undefined);
  }, [refresh, workspaceId]);

  return { data, failed, refresh, save, visit };
}

export type LibraryState = ReturnType<typeof useLibrary>;
