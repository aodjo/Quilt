import { useEffect, useRef } from 'react';
import { recordOpenedPage } from '../lib/api';

function newViewEventId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Only mount on a rendered page surface. Data fetches and background tabs do not record opens. */
export function usePageViewRecording(pageId?: string, actorId?: string) {
  const current = useRef<{ pageId: string; actorId: string; eventId: string; sent: boolean } | null>(null);
  useEffect(() => {
    if (!pageId || !actorId) return;
    if (current.current?.pageId !== pageId || current.current.actorId !== actorId) {
      current.current = { pageId, actorId, eventId: newViewEventId(), sent: false };
    }
    const visit = current.current;
    const record = () => {
      if (visit.sent || document.visibilityState !== 'visible') return;
      visit.sent = true;
      void recordOpenedPage(pageId, visit.eventId).catch(() => {});
    };
    const frame = window.requestAnimationFrame(record);
    document.addEventListener('visibilitychange', record);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', record);
    };
  }, [pageId, actorId]);
}
