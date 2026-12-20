import { useLocation, useNavigate } from 'react-router-dom';
import { readRelatedRowPeek, relatedRowPeekLocation } from '../../lib/pagePeek';
import { DatabaseView } from '../DatabaseView';

export function RelatedRowPeek({ workspaceId }: { workspaceId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const target = readRelatedRowPeek(location.search);
  if (!target) return null;

  const close = () => {
    if (location.state?.relatedRowPeekPushed === true) navigate(-1);
    else navigate(relatedRowPeekLocation(location), { replace: true, preventScrollReset: true });
  };
  const openRow = (rowId: string) => {
    if (rowId === target.rowId) return;
    navigate(relatedRowPeekLocation(location, { ...target, rowId }), {
      state: { relatedRowPeekPushed: true },
      preventScrollReset: true,
    });
  };
  return <DatabaseView key={`${workspaceId}:${target.databaseId}`} pageId={target.databaseId} embedded
    relatedPreview={{ rowId: target.rowId, onClose: close, onOpenRow: openRow }} />;
}
