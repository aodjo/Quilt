import { useEffect, useState } from 'react';
import {
  ApiError,
  fetchPageAccessRequest,
  requestPageAccess,
  type PageAccessRequestIntent,
  type PageAccessRequestStatus,
} from '../lib/api';

export function usePageAccessRequest(pageId: string, intent: PageAccessRequestIntent) {
  const [status, setStatus] = useState<PageAccessRequestStatus | 'unavailable' | 'failed'>();
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);

  useEffect(() => {
    if (status !== undefined && status !== 'pending') return;
    const controller = new AbortController();
    let checking = false;
    const check = async () => {
      if (checking || (status === 'pending' && document.visibilityState === 'hidden')) return;
      checking = true;
      try {
        const result = await fetchPageAccessRequest(pageId, intent, controller.signal);
        if (!controller.signal.aborted) setStatus(result.status);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) setStatus('unavailable');
        else if (status === undefined) setStatus('failed');
      } finally {
        checking = false;
      }
    };
    if (status === undefined) void check();
    const interval = status === 'pending' ? window.setInterval(check, 4_000) : undefined;
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, [pageId, intent, status]);

  const submit = async (message?: string) => {
    if (sending) return;
    setSending(true);
    setSendFailed(false);
    try {
      const result = await requestPageAccess(pageId, intent, message?.trim() || undefined);
      setStatus(result.status);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) setStatus('unavailable');
      else setSendFailed(true);
    } finally {
      setSending(false);
    }
  };

  return { status, sending, sendFailed, submit, retry: () => setStatus(undefined) };
}
