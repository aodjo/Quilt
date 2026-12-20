import { useEffect, useRef } from 'react';
import { recordOpenedPage, type PageViewSurface } from '../lib/api';

function newViewEventId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Only mount on a rendered page surface. Data fetches and background tabs do not record opens. */
export function usePageViewRecording(id?: string, actorId?: string, surface: PageViewSurface = 'workspace', rowId?: string) {
  const current = useRef<{ key: string; eventId: string; sent: boolean } | null>(null);
  useEffect(() => {
    if (!id || (surface === 'workspace' && !actorId)) return;
    const key = JSON.stringify([id, actorId, surface, rowId]);
    if (current.current?.key !== key) {
      current.current = { key, eventId: newViewEventId(), sent: false };
    }
    const visit = current.current;
    const record = () => {
      if (visit.sent || document.visibilityState !== 'visible') return;
      visit.sent = true;
      void recordOpenedPage(id, visit.eventId, surface, rowId).catch(() => {});
    };
    const frame = window.requestAnimationFrame(record);
    document.addEventListener('visibilitychange', record);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', record);
    };
  }, [id, actorId, surface, rowId]);
}
