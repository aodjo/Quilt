import { useEffect, useRef, useState } from 'react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';

export const pageArchiveChanged = 'quilt:page-archive-changed';

export function usePageArchive(pageId?: string, initial?: api.PageArchiveStatus | null) {
  const { user, refreshPages } = useAppContext();
  const { t } = useI18n();
  const key = user && pageId ? JSON.stringify([user.id, api.getWorkspaceId(), pageId]) : undefined;
  const read = useRef<AbortController>(null);
  const write = useRef<AbortController>(null);
  const [stored, setStored] = useState<{ key: string; archive: api.PageArchiveStatus | null }>();
  const [operation, setOperation] = useState<{ key: string; pending: boolean; error?: string }>();
  const archive = key ? (stored?.key === key ? stored.archive : initial) : undefined;

  useEffect(() => {
    if (!pageId || !key) return;
    const refresh = async () => {
      if (read.current || write.current) return;
      const controller = new AbortController();
      read.current = controller;
      try {
        const result = await api.fetchPageArchive(pageId, controller.signal);
        if (!controller.signal.aborted) setStored({ key, archive: result.archive });
      } catch {
        // The owning page handles its own load and permission errors.
      } finally {
        if (read.current === controller) read.current = null;
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(pageArchiveChanged, refresh);
    return () => {
      read.current?.abort();
      write.current?.abort();
      read.current = null;
      write.current = null;
      window.removeEventListener('focus', refresh);
      window.removeEventListener(pageArchiveChanged, refresh);
    };
  }, [key, pageId]);

  const change = async (archived: boolean) => {
    if (!pageId || !key || write.current) return;
    read.current?.abort();
    read.current = null;
    const controller = new AbortController();
    write.current = controller;
    setOperation({ key, pending: true });
    try {
      const result = await api.updatePageArchive(pageId, archived, controller.signal);
      if (controller.signal.aborted) return;
      setStored({ key, archive: result.archive });
      setOperation({ key, pending: false });
      window.dispatchEvent(new Event(pageArchiveChanged));
      void refreshPages().catch(() => undefined);
    } catch (error) {
      if (!controller.signal.aborted) setOperation({ key, pending: false,
        error: error instanceof api.ApiError ? error.message : t('page.archive.failed') });
    } finally {
      if (write.current === controller) write.current = null;
    }
  };

  return { archive, change, pending: operation?.key === key && !!operation?.pending,
    error: operation?.key === key ? operation?.error : undefined };
}

export type PageArchiveControls = ReturnType<typeof usePageArchive>;
