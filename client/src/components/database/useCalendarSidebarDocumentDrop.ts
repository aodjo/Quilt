import { useEffect, useState, type DragEvent } from 'react';
import { calendarDayAtPoint } from '../../lib/calendarDayHit';
import { SIDEBAR_DOCUMENT_DRAG } from '../../lib/databaseRowSidebarDrag';
import { useSidebarDocumentImport, type SidebarDocumentTarget } from './useSidebarDocumentImport';

export function useCalendarSidebarDocumentDrop(
  databaseId: string | undefined, viewId: string, target?: SidebarDocumentTarget,
) {
  const { error, receive } = useSidebarDocumentImport(databaseId, viewId, target);
  const [indicator, setIndicator] = useState<string>();
  const enabled = !!receive;

  useEffect(() => {
    if (!enabled) return;
    const clear = () => setIndicator(undefined);
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [enabled]);

  const dropProps = (propertyId: string, dates: string | readonly string[], rowId?: string) => {
    if (!receive) return {};
    const days = typeof dates === 'string' ? [dates] : dates;
    const key = (date: string) => JSON.stringify([databaseId, viewId, propertyId, date, rowId]);
    const isHighlighted = (current: string | undefined) => days.some((day) => current === key(day));
    const clear = () => setIndicator((current) => isHighlighted(current) ? undefined : current);
    const drop = (event: DragEvent<HTMLElement>) => {
      if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG) ||
          !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      const date = typeof dates === 'string' ? dates : calendarDayAtPoint(event.currentTarget, event.clientX, event.clientY);
      if (!date || !days.includes(date)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'dragover') {
        setIndicator(key(date));
        return;
      }
      clear();
      const pageId = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
      if (pageId) void receive(pageId, { position: 'calendarDate', propertyId, date });
    };

    return {
      'data-calendar-document-drop': isHighlighted(indicator) || undefined,
      onDragOver: drop,
      onDrop: drop,
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) clear();
      },
    };
  };

  return { error, dropProps };
}
