import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { notifyDatabaseRowPlacement } from '../../lib/databaseRowPlacement';

type Move = { sourceId: string; targetId?: string; result: api.DatabaseRowMoveResult };
type Notice = { move: Move; error?: string };
const MoveNoticeContext = createContext<(move: Move) => void>(() => {});
export const useDatabaseRowMoveNotice = () => useContext(MoveNoticeContext);

export function DatabaseRowMoveNoticeProvider({ workspaceId, refreshPages, children }: {
  workspaceId: string; refreshPages: () => Promise<void>; children: ReactNode;
}) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const [notice, setNotice] = useState<Notice>();
  const [pointerWithin, setPointerWithin] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [pending, setPending] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const undoInFlight = useRef(false);
  const refresh = useCallback(({ sourceId, targetId }: Move) => {
    notifyDatabaseRowPlacement(workspaceId, targetId ? [sourceId, targetId] : [sourceId]);
    void refreshPages();
  }, [workspaceId, refreshPages]);
  const announce = useCallback((move: Move) => {
    setNotice({ move });
    setAnnouncement('');
    refresh(move);
  }, [refresh]);

  useEffect(() => {
    if (!notice || pointerWithin || focusWithin || pending || notice.error) return;
    const timeout = window.setTimeout(() => setNotice(undefined), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice, pointerWithin, focusWithin, pending]);

  const undo = async () => {
    if (!notice || undoInFlight.current || api.getWorkspaceId() !== workspaceId) return;
    const move = notice.move;
    const { undoId } = move.result;
    if (!undoId) return;
    undoInFlight.current = true;
    setPending(true);
    try {
      const result = await api.undoDatabaseRowMove(move.sourceId, undoId, workspaceId);
      if (api.getWorkspaceId() !== workspaceId) return;
      refresh(move);
      setNotice((current) => current === notice ? undefined : current);
      setAnnouncement(t('dbx.row.moveUndone', { count: result.restoredIds.length }));
      setPointerWithin(false);
      setFocusWithin(false);
    } catch (cause) {
      if (api.getWorkspaceId() === workspaceId) setNotice((current) => current === notice ? {
        ...notice, error: cause instanceof api.ApiError ? cause.message : t('dbx.row.undoMoveFailed'),
      } : current);
    } finally {
      undoInFlight.current = false;
      setPending(false);
    }
  };

  const result = notice?.move.result;
  const movedPage = result?.rows.length === 1 ? result.rows[0].pageId : undefined;
  const movedPath = movedPage && `/${encodeURIComponent(movedPage)}`;
  return <MoveNoticeContext.Provider value={announce}>
    {children}
    <span aria-live="polite" className="qdb-row-move-announcement">{announcement}</span>
    {notice && <aside className="qdb-view-link-status qdb-row-move-status" data-database-row-moved=""
      onPointerEnter={() => setPointerWithin(true)} onPointerLeave={() => setPointerWithin(false)}
      onFocus={() => setFocusWithin(true)} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
      }}>
      <span role="status">{t('dbx.row.moved', { count: notice.move.result.movedIds.length })}</span>
      {movedPath && movedPath !== pathname && <Link to={movedPath}>{t('dbx.row.openPage')}</Link>}
      {result?.undoId && <button type="button" disabled={pending} data-database-row-move-undo="" onClick={() => void undo()}>
        {t(pending ? 'dbx.row.undoMovePending' : 'dbx.row.undoMove')}
      </button>}
      <button type="button" disabled={pending} aria-label={t('dbx.close')} onClick={() => {
        setNotice(undefined);
        setPointerWithin(false);
        setFocusWithin(false);
      }}><X size={15} aria-hidden="true" /></button>
      {notice.error && <p role="alert">{notice.error}</p>}
    </aside>}
  </MoveNoticeContext.Provider>;
}
