import { useEffect, useState, type DragEvent } from 'react';
import { canImportIntoDatabaseGroup } from '../../../../worker/src/lib/database-grouping';
import type { DbProperty } from '../../../../worker/src/lib/database-types';
import { groupBucketCellValue, type GroupBucket } from '../../lib/databaseGrouping';
import { SIDEBAR_DOCUMENT_DRAG } from '../../lib/databaseRowSidebarDrag';
import { useSidebarDocumentImport, type SidebarDocumentPlacement, type SidebarDocumentTarget } from './useSidebarDocumentImport';

type ListDropSide = 'before' | 'after' | 'inside';

export function useListSidebarDocumentDrop(databaseId: string | undefined, viewId: string, target?: SidebarDocumentTarget) {
  const { error, receive } = useSidebarDocumentImport(databaseId, viewId, target);
  const [indicator, setIndicator] = useState<{ key: string; side: ListDropSide }>();
  const enabled = !!receive;

  useEffect(() => {
    if (!enabled) return;
    const clear = () => setIndicator(undefined);
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [enabled]);

  const rowProps = (rowId: string, group?: { property: DbProperty; bucket: GroupBucket }) => {
    if (!receive) return {};
    const key = JSON.stringify([databaseId, viewId, group?.bucket.key, rowId]);
    const clear = () => setIndicator((current) => current?.key === key ? undefined : current);
    const drop = (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      const edge = Math.min(8, bounds.height / 3);
      const offset = event.clientY - bounds.top;
      const side: ListDropSide = offset <= edge ? 'before' : offset >= bounds.height - edge ? 'after' : 'inside';
      if (side !== 'inside' && group &&
        (!canImportIntoDatabaseGroup(group.property) || groupBucketCellValue(group.property, group.bucket) === undefined)) {
        clear();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'dragover') {
        if (indicator?.key !== key || indicator.side !== side) setIndicator({ key, side });
        return;
      }
      clear();
      const pageId = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
      if (!pageId) return;
      const position: SidebarDocumentPlacement = side === 'inside' ? { insideRowId: rowId } : {
        position: side, rowId,
        ...(group && { group: { propertyId: group.property.id, key: group.bucket.key } }),
      };
      void receive(pageId, position);
    };

    return {
      'data-list-document-drop': indicator?.key === key ? indicator.side : undefined,
      onDragOver: drop,
      onDrop: drop,
      onDragLeave: (event: DragEvent<HTMLDivElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) clear();
      },
    };
  };

  return { error, rowProps };
}
