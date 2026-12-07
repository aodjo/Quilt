import { useCallback, useEffect, useRef, type DragEvent, type ReactNode } from 'react';
import { SIDEBAR_DOCUMENT_DRAG } from '../../lib/databaseRowSidebarDrag';
import { useSidebarDocumentImport, type SidebarDocumentTarget } from './useSidebarDocumentImport';

interface Props {
  databaseId?: string;
  viewId: string;
  target: SidebarDocumentTarget;
  children: ReactNode;
}

function galleryCardAt(event: DragEvent<HTMLDivElement>) {
  const card = event.target instanceof Element
    ? event.target.closest<HTMLElement>('.qdb-gallery > .qdb-card[data-row-id]')
    : null;
  return card?.closest('[data-gallery-document-drop-surface]') === event.currentTarget ? card : undefined;
}

export function GalleryDocumentDropSurface({ databaseId, viewId, target, children }: Props) {
  const { receive, error } = useSidebarDocumentImport(databaseId, viewId, target);
  const highlighted = useRef<HTMLElement>(undefined);
  const highlight = useCallback((card?: HTMLElement) => {
    if (highlighted.current === card) return;
    highlighted.current?.removeAttribute('data-gallery-document-drop');
    highlighted.current = card;
    card?.setAttribute('data-gallery-document-drop', 'true');
  }, []);
  const enabled = !!receive;

  useEffect(() => {
    if (!enabled) return;
    const clear = () => highlight();
    document.addEventListener('dragend', clear);
    return () => {
      document.removeEventListener('dragend', clear);
      clear();
    };
  }, [enabled, highlight, viewId]);

  if (!receive) return children;
  return (
    <div
      data-gallery-document-drop-surface
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return;
        const card = galleryCardAt(event);
        highlight(card);
        if (!card) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !highlighted.current?.contains(event.relatedTarget)) highlight();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return;
        highlight();
        const rowId = galleryCardAt(event)?.dataset.rowId;
        const pageId = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
        if (!rowId || !pageId) return;
        event.preventDefault();
        event.stopPropagation();
        void receive(pageId, { insideRowId: rowId });
      }}
    >
      {error && <p className="qdb-error" role="alert">{error}</p>}
      {children}
    </div>
  );
}
