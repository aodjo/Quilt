import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { SidebarChange, SidebarLayout } from '../../../worker/src/lib/sidebar-types';
import { useI18n } from '../i18n';
import { ApiError, fetchSidebarLayout, updateSidebarLayout } from '../lib/api';
import { SidebarLayoutContext, sidebarLayoutEvents, type SidebarLayoutState } from '../hooks/useSidebarLayout';

function activeTabFromStorage(key: string) {
  try {
    return localStorage.getItem(key) ?? 'home';
  } catch {
    return 'home';
  }
}

export function SidebarLayoutProvider({ workspaceId, userId, children }: {
  workspaceId: string;
  userId: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const selectionKey = `quilt.sidebar.tab:${userId}:${workspaceId}`;
  const [selectedId, setSelectedId] = useState(() => activeTabFromStorage(selectionKey));
  const [layout, setLayout] = useState<SidebarLayout>();
  const [readFailed, setReadFailed] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const lifetime = useRef<AbortController>(null);
  const reading = useRef<AbortController>(null);
  const writing = useRef(false);
  const tabs = layout?.tabs ?? [{ id: 'home', pins: [] }];
  const active = tabs.find((tab) => tab.id === selectedId) ?? tabs[0];
  const hasPins = tabs.some((tab) => (tab.pinCount ?? tab.pins.length) > 0);

  const select = (id: string) => {
    setSelectedId(id);
    setError('');
    try {
      localStorage.setItem(selectionKey, id);
    } catch {
      // An active tab can still be chosen without browser storage.
    }
  };

  const refresh = useCallback(async () => {
    const parent = lifetime.current;
    if (!parent || parent.signal.aborted || writing.current) return;
    reading.current?.abort();
    const request = new AbortController();
    reading.current = request;
    const signal = AbortSignal.any([parent.signal, request.signal]);
    try {
      const result = await fetchSidebarLayout(workspaceId, signal);
      if (!signal.aborted) {
        setLayout(result);
        setReadFailed(false);
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setLayout(undefined);
      setReadFailed(true);
    } finally {
      if (reading.current === request) reading.current = null;
    }
  }, [workspaceId]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const update = () => { void refresh(); };
    const updateFromTab = (event: StorageEvent) => {
      if (event.key === `${selectionKey}:edited`) update();
    };
    void refresh();
    for (const event of sidebarLayoutEvents) window.addEventListener(event, update);
    window.addEventListener('storage', updateFromTab);
    return () => {
      controller.abort();
      for (const event of sidebarLayoutEvents) window.removeEventListener(event, update);
      window.removeEventListener('storage', updateFromTab);
    };
  }, [refresh, selectionKey]);

  useEffect(() => {
    if (!hasPins) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasPins, refresh]);

  const change = async (operation: SidebarChange) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || writing.current) return false;
    writing.current = true;
    reading.current?.abort();
    setSaving(true);
    setError('');
    try {
      const result = await updateSidebarLayout(workspaceId, operation, signal);
      if (signal.aborted) return false;
      setLayout(result);
      setReadFailed(false);
      try {
        localStorage.setItem(`${selectionKey}:edited`, crypto.randomUUID());
      } catch {
        // Other tabs can reload through the ordinary refresh path.
      }
      return true;
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof ApiError ? cause.message : t('sidebar.layoutFailed'));
      return false;
    } finally {
      writing.current = false;
      if (!signal.aborted) setSaving(false);
    }
  };

  const state: SidebarLayoutState = { tabs, active, ready: !!layout, readFailed, saving, error, workspaceId, select, change, refresh };
  return <SidebarLayoutContext.Provider value={state}>{children}</SidebarLayoutContext.Provider>;
}
