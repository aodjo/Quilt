import type { Location } from 'react-router-dom';

export type PagePeekMode = 'center' | 'side';

export function pagePeekLocation(location: Location, target?: { pageId: string; mode: PagePeekMode }) {
  const params = new URLSearchParams(location.search);
  params.delete('peekPage');
  params.delete('peekMode');
  if (target) {
    params.delete('row');
    params.delete('rowMode');
    params.delete('rowPreview');
    params.set('peekPage', target.pageId);
    params.set('peekMode', target.mode);
  }
  const search = params.toString();
  return { pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash };
}

export interface RelatedRowPeekTarget {
  databaseId: string;
  rowId: string;
}

export function readRelatedRowPeek(search: string): RelatedRowPeekTarget | undefined {
  const params = new URLSearchParams(search);
  const databaseId = params.get('relatedDatabase');
  const rowId = params.get('relatedRow');
  const validId = /^[A-Za-z0-9_-]{1,120}$/;
  if (databaseId && rowId && validId.test(databaseId) && validId.test(rowId)) return { databaseId, rowId };
}

export function relatedRowPeekLocation(location: Location, target?: RelatedRowPeekTarget) {
  const params = new URLSearchParams(location.search);
  if (target) {
    params.set('relatedDatabase', target.databaseId);
    params.set('relatedRow', target.rowId);
  } else {
    params.delete('relatedDatabase');
    params.delete('relatedRow');
  }
  const search = params.toString();
  return { pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash };
}
