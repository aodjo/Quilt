import type { LibraryDatabasePlacement, LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import type { DatabaseRowMoveSibling } from '../../../worker/src/lib/database-row-move-types';

export const TABLE_ROW_DRAG = 'application/x-quilt-table-row';
export const SIDEBAR_DOCUMENT_DRAG = 'application/x-quilt-sidebar-document';

export interface DatabaseRowSidebarTarget {
  destination: LibraryMoveDestination;
  title: string;
  sibling?: DatabaseRowMoveSibling;
  placement?: Extract<LibraryDatabasePlacement, { position: 'before' | 'after' }>;
  beforeMove?: () => boolean | Promise<boolean>;
}

interface SidebarDrag {
  handle: HTMLElement;
  key: string;
  sourceId: string;
  pageIds: ReadonlySet<string>;
  moveTo: (target: DatabaseRowSidebarTarget) => void;
}

const sidebarDrags = new WeakMap<Document, SidebarDrag>();

export function startDatabaseRowSidebarDrag(drag: SidebarDrag) {
  const document = drag.handle.ownerDocument;
  sidebarDrags.set(document, drag);
  return () => {
    if (sidebarDrags.get(document) === drag) sidebarDrags.delete(document);
  };
}

export function databaseRowSidebarDrag(target: Element, transfer: DataTransfer) {
  if (!transfer.types.includes(TABLE_ROW_DRAG)) return;
  const drag = sidebarDrags.get(target.ownerDocument);
  if (drag?.handle.isConnected) return drag;
}
