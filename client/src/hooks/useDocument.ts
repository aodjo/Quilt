import { useState, useEffect, useRef, useCallback } from 'react';
import * as api from '../lib/api';

export function useDocument(pageId: string) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    };
  }, [pageId]);

  const save = useCallback((markdown: string) => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(async () => {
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

  return { content, loading, saving, save };
}
