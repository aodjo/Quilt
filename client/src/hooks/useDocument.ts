import { useState, useEffect, useRef, useCallback } from 'react';
import * as api from '../lib/api';

export function useDocument(pageId: string) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingContentRef = useRef<string | null>(null);
  const pageIdRef = useRef(pageId);

  useEffect(() => {
    pageIdRef.current = pageId;
  }, [pageId]);

  useEffect(() => {
    if (!pageId) return;
    setLoading(true);
    setContent(null);

    let cancelled = false;
    api.fetchPage(pageId)
      .then(data => { if (!cancelled) setContent(data.content); })
      .catch(() => { if (!cancelled) setContent(null); })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => {
      cancelled = true;
      // Flush pending save before clearing timeout (page change or unmount)
      if (pendingContentRef.current !== null) {
        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
        const id = pageIdRef.current;
        const body = JSON.stringify({ content: pendingContentRef.current });
        navigator.sendBeacon(`/api/pages/${id}/content`, new Blob([body], { type: 'application/json' }));
        pendingContentRef.current = null;
      } else if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [pageId]);

  const save = useCallback((markdown: string) => {
    pendingContentRef.current = markdown;
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(async () => {
      pendingContentRef.current = null;
      setSaving(true);
      try {
        await api.saveContent(pageIdRef.current, markdown);
      } catch (e) {
        console.error('Failed to save', e);
      } finally {
        setSaving(false);
      }
    }, 1500);
  }, []);

  // 새로고침/탭 닫기 시 미저장 내용 즉시 저장
  useEffect(() => {
    const flush = () => {
      if (pendingContentRef.current !== null) {
        const body = JSON.stringify({ content: pendingContentRef.current });
        navigator.sendBeacon(`/api/pages/${pageIdRef.current}/content`, new Blob([body], { type: 'application/json' }));
        pendingContentRef.current = null;
      }
    };
    window.addEventListener('beforeunload', flush);
    return () => window.removeEventListener('beforeunload', flush);
  }, []);

  const reload = useCallback(async () => {
    if (!pageIdRef.current) return;
    try {
      const data = await api.fetchPage(pageIdRef.current);
      setContent(data.content);
    } catch {
      // Ignore errors
    }
  }, []);

  return { content, loading, saving, save, reload };
}
