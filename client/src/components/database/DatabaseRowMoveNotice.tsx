import { createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { notifyDatabaseRowPlacement } from '../../lib/databaseRowPlacement';
import { DatabaseActionHistory, type DatabaseHistoryAction } from '../../lib/databaseActionHistory';
import { DatabaseActionHistoryContext, useDatabaseActionHistoryState, useDatabaseHistoryScope } from './useDatabaseActionHistory';
import { databaseHistoryShortcut, useDatabaseHistoryShortcuts } from './useDatabaseHistoryShortcuts';

type Move = { sourceId: string; targetId?: string; result: api.DatabaseRowMoveResult };
type Notice = { move: Move; action?: DatabaseHistoryAction; error?: string };
const MoveNoticeContext = createContext<(move: Move) => void>(() => {});
export const useDatabaseRowMoveNotice = () => useContext(MoveNoticeContext);

export function DatabaseRowMoveNoticeProvider({ workspaceId, refreshPages, children }: {
  workspaceId: string; refreshPages: () => Promise<void>; children: ReactNode;
}) {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const scope = useDatabaseHistoryScope();
  const [history] = useState(() => new DatabaseActionHistory(scope));
  const flags = useDatabaseActionHistoryState(history);
  const shortcuts = useDatabaseHistoryShortcuts({ ...flags, run: history.run }, true);
  const [notice, setNotice] = useState<Notice>();
  const [pointerWithin, setPointerWithin] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [pending, setPending] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const undoInFlight = useRef(false);
  useLayoutEffect(() => { history.switchPath(scope); }, [history, scope]);
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    const direction = databaseHistoryShortcut(event);
    if (!direction || !(flags.busy || (direction === 'undo' ? flags.canUndo : flags.canRedo))) return;
    event.preventDefault();
    if (!event.repeat) void shortcuts.run(direction);
  });
  useEffect(() => {
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  }, []);
  const refresh = useCallback(({ sourceId, targetId }: Move) => {
    notifyDatabaseRowPlacement(workspaceId, targetId ? [sourceId, targetId] : [sourceId]);
    void refreshPages();
  }, [workspaceId, refreshPages]);
  const announce = useCallback((move: Move) => {
    let undoId = move.result.undoId;
    let redoId: string | undefined;
    const action: DatabaseHistoryAction | undefined = undoId ? {
      id: undoId,
      carryTo: [pathname, ...move.result.movedIds.map((id) => `/${encodeURIComponent(id)}`)],
      canApply: (direction) => !!(direction === 'undo' ? undoId : redoId),
      apply: async (direction) => {
        if (api.getWorkspaceId() !== workspaceId) throw new DOMException('Workspace changed', 'AbortError');
        if (direction === 'undo' && undoId) {
          const result = await api.undoDatabaseRowMove(move.sourceId, undoId, workspaceId);
          undoId = undefined;
          redoId = result.redoId;
        } else if (direction === 'redo' && redoId) {
          const result = await api.redoDatabaseRowMove(move.sourceId, redoId, workspaceId);
          redoId = undefined;
          undoId = result.undoId;
        }
        if (api.getWorkspaceId() !== workspaceId) return;
        setNotice((current) => current?.move === move ? undefined : current);
        refresh(move);
      },
    } : undefined;
    if (action) history.record(scope, action);
    else history.clear(scope);
    setNotice({ move, action });
    setAnnouncement('');
    refresh(move);
  }, [history, pathname, refresh, scope, workspaceId]);

  useEffect(() => {
    if (!notice || pointerWithin || focusWithin || pending || notice.error) return;
    const timeout = window.setTimeout(() => setNotice(undefined), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice, pointerWithin, focusWithin, pending]);

  const undo = async () => {
    if (!notice || undoInFlight.current || api.getWorkspaceId() !== workspaceId) return;
    const move = notice.move;
    if (!notice.action) return;
    undoInFlight.current = true;
    setPending(true);
    try {
      const restored = await history.run('undo', notice.action);
      if (api.getWorkspaceId() !== workspaceId) return;
      setNotice((current) => current === notice ? undefined : current);
      if (restored) setAnnouncement(t('dbx.row.moveUndone', { count: move.result.movedIds.length }));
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
  return <DatabaseActionHistoryContext.Provider value={history}><MoveNoticeContext.Provider value={announce}>
    {children}
    {shortcuts.feedback}
    <span aria-live="polite" className="qdb-row-move-announcement">{announcement}</span>
    {notice && <aside className="qdb-view-link-status qdb-row-move-status" data-database-row-moved=""
      onPointerEnter={() => setPointerWithin(true)} onPointerLeave={() => setPointerWithin(false)}
      onFocus={() => setFocusWithin(true)} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
      }}>
      <span role="status">{t('dbx.row.moved', { count: notice.move.result.movedIds.length })}</span>
      {movedPath && movedPath !== pathname && <Link to={movedPath}>{t('dbx.row.openPage')}</Link>}
      {notice.action && <button type="button" disabled={pending} data-database-row-move-undo="" onClick={() => void undo()}>
        {t(pending ? 'dbx.row.undoMovePending' : 'dbx.row.undoMove')}
      </button>}
      <button type="button" disabled={pending} aria-label={t('dbx.close')} onClick={() => {
        setNotice(undefined);
        setPointerWithin(false);
        setFocusWithin(false);
      }}><X size={15} aria-hidden="true" /></button>
      {notice.error && <p role="alert">{notice.error}</p>}
    </aside>}
  </MoveNoticeContext.Provider></DatabaseActionHistoryContext.Provider>;
}
