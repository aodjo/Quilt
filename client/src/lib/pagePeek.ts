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
