import { useEffect, useState, type DragEvent } from 'react';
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

  const dayProps = (propertyId: string, date: string) => {
    if (!receive) return {};
    const key = JSON.stringify([databaseId, viewId, propertyId, date]);
    const clear = () => setIndicator((current) => current === key ? undefined : current);
    const drop = (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'dragover') {
        setIndicator(key);
        return;
      }
      clear();
      const pageId = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
      if (pageId) void receive(pageId, { position: 'calendarDate', propertyId, date });
    };

    return {
      'data-calendar-document-drop': indicator === key || undefined,
      onDragOver: drop,
      onDrop: drop,
      onDragLeave: (event: DragEvent<HTMLDivElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) clear();
      },
    };
  };

  return { error, dayProps };
}
