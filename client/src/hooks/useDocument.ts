import { useState, useEffect, useRef, useCallback } from 'react';
import * as api from '../lib/api';
import { getPreferredLocale } from '../i18n/locale';

const SAVE_DEBOUNCE_MS = 1500;

/** Browsers cap sendBeacon payloads at roughly 64KB; stay under it with a margin. */
const BEACON_MAX_BYTES = 60000;

/**
 * Persists unsaved content with a request that survives page teardown.
 * Prefers navigator.sendBeacon, but falls back to a keepalive fetch when the
 * payload is too large for a beacon or the browser refuses to queue it.
 *
 * @param pageId Page whose content is being flushed
 * @param content Markdown content to persist
 * @param onFailure Called when the flush could not be handed off or was rejected
 * @return Nothing
 */
function flushContent(pageId: string, content: string, onFailure: (e: unknown) => void) {
  const url = `/api/pages/${pageId}/content`;
  const body = JSON.stringify({ content });
  const blob = new Blob([body], { type: 'application/json' });

  const keepaliveFetch = () => {
    const locale = getPreferredLocale();
    fetch(url, {
      method: 'PUT',
      credentials: 'include',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'x-app-locale': locale,
        'accept-language': locale,
      },
      body,
    })
      .then((res) => {
        if (res.ok) return;
        if (
          res.status === 401 &&
          typeof window !== 'undefined' &&
          window.location.pathname !== '/login'
        ) {
          window.location.href = '/login';
        }
        onFailure(new Error(`HTTP ${res.status}`));
      })
      .catch(onFailure);
  };

  // Oversized payloads are silently dropped by sendBeacon, so never try it.
  if (blob.size > BEACON_MAX_BYTES || typeof navigator.sendBeacon !== 'function') {
    keepaliveFetch();
    return;
  }

  let queued = false;
  try {
    queued = navigator.sendBeacon(url, blob);
  } catch {
    queued = false;
  }
  if (!queued) keepaliveFetch();
}

export function useDocument(pageId: string, initialContent?: string) {
  const initial = useRef({ pageId, content: initialContent });
  const [content, setContent] = useState<string | null>(initialContent ?? null);
  const [loading, setLoading] = useState(initialContent === undefined);
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingContentRef = useRef<string | null>(null);
  const saveInFlight = useRef<Promise<boolean> | null>(null);
  const editSequence = useRef(0);
  const pageIdRef = useRef(pageId);
  // Bumped by reload() so an in-flight save cannot re-queue superseded markdown.
  const reloadSeqRef = useRef(0);

  useEffect(() => {
    pageIdRef.current = pageId;
  }, [pageId]);

  /**
   * Cancels the queued debounced save and drops the content it buffered.
   *
   * @return The content that was dropped, or null when nothing was queued
   */
  const cancelPendingSave = useCallback(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    const pending = pendingContentRef.current;
    pendingContentRef.current = null;
    setPending(false);
    return pending;
  }, []);

  /**
   * Records a failed save/flush so the UI can warn about unsaved work.
   *
   * @param e Thrown error or rejection value
   * @return Nothing
   */
  const reportSaveFailure = useCallback((e: unknown) => {
    console.error('Failed to save', e);
    setSaveError(e instanceof Error ? e.message : String(e));
  }, []);

  useEffect(() => {
    if (!pageId) return;
    let cancelled = false;
    if (initial.current.pageId !== pageId || initial.current.content === undefined) {
      setLoading(true);
      setContent(null);
      api
        .fetchPage(pageId)
        .then((data) => {
          if (!cancelled) setContent(data.content);
        })
        .catch(() => {
          if (!cancelled) setContent(null);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }

    return () => {
      cancelled = true;
      // Flush pending save before clearing timeout (page change or unmount)
      const pending = cancelPendingSave();
      if (pending !== null) {
        const handoff = () => flushContent(pageId, pending, reportSaveFailure);
        if (saveInFlight.current) void saveInFlight.current.then(handoff);
        else handoff();
      }
    };
  }, [pageId, cancelPendingSave, reportSaveFailure]);

  const flush = useCallback(() => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = null;
    if (saveInFlight.current) return saveInFlight.current;
    if (pendingContentRef.current === null) return Promise.resolve(true);
    const id = pageIdRef.current;
    const request = (async () => {
      setSaving(true);
      try {
        while (id === pageIdRef.current && pendingContentRef.current !== null) {
          const markdown = pendingContentRef.current;
          pendingContentRef.current = null;
          setPending(false);
          const seq = reloadSeqRef.current;
          const edit = editSequence.current;
          try {
            await api.saveContent(id, markdown);
            setSaveError(null);
          } catch (error) {
            if (seq === reloadSeqRef.current && edit === editSequence.current) {
              pendingContentRef.current = markdown;
              setPending(true);
            }
            reportSaveFailure(error);
            if (pendingContentRef.current === null || edit === editSequence.current) return false;
          }
        }
        return true;
      } finally {
        saveInFlight.current = null;
        setSaving(false);
      }
    })();
    saveInFlight.current = request;
    return request;
  }, [reportSaveFailure]);

  const save = useCallback((markdown: string) => {
    editSequence.current++;
    pendingContentRef.current = markdown;
    setPending(true);
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => void flush(), SAVE_DEBOUNCE_MS);
  }, [flush]);

  // 새로고침/탭 닫기 시 미저장 내용 즉시 저장
  useEffect(() => {
    const flush = () => {
      const pending = cancelPendingSave();
      if (pending !== null) {
        flushContent(pageIdRef.current, pending, reportSaveFailure);
      }
    };
    window.addEventListener('beforeunload', flush);
    return () => window.removeEventListener('beforeunload', flush);
  }, [cancelPendingSave, reportSaveFailure]);

  const reload = useCallback(async () => {
    if (!pageIdRef.current) return;
    // Drop any queued save first: we are about to adopt the server copy, so a
    // late-firing timer would PUT pre-reload markdown over it.
    reloadSeqRef.current += 1;
    cancelPendingSave();
    try {
      const data = await api.fetchPage(pageIdRef.current);
      // ...and again, in case the user typed while the fetch was in flight.
      reloadSeqRef.current += 1;
      cancelPendingSave();
      setContent(data.content);
      setSaveError(null);
    } catch {
      // Ignore errors
    }
  }, [cancelPendingSave]);

  const hasUnsavedChanges = useCallback(
    () => pendingContentRef.current !== null || !!saveInFlight.current,
    [],
  );

  const reloadWhenClean = useCallback(async () => {
    const id = pageIdRef.current;
    if (!id || hasUnsavedChanges()) return false;
    const edit = editSequence.current;
    const reload = reloadSeqRef.current;
    try {
      const data = await api.fetchPage(id);
      if (
        id !== pageIdRef.current ||
        edit !== editSequence.current ||
        reload !== reloadSeqRef.current ||
        hasUnsavedChanges()
      ) return false;
      setContent(data.content);
      setSaveError(null);
      return true;
    } catch {
      return false;
    }
  }, [hasUnsavedChanges]);

  return { content, loading, pending, saving, save, flush, reload, reloadWhenClean, hasUnsavedChanges, saveError };
}
