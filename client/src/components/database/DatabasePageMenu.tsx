import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ChartNoAxesColumn, Copy, Download, History, Link2, LockKeyhole, MoveRight, Redo2, Star, Trash2, Undo2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { databaseExportAsset, databaseExportComments, databaseExportLinkedView, databaseExportPageLoader } from '../../lib/databaseExportPages';
import { downloadFile } from '../../lib/downloadFile';
import { recentPages } from '../../lib/recentPages';
import { useWorkspaces } from '../../workspaces';
import type { PageArchiveControls } from '../../hooks/usePageArchive';
import { PageActionMenu, type PageActionMenuItem } from '../PageActionMenu';
import { PageAnalyticsDialog } from '../PageAnalytics';
import { PageMoveDialog, WorkspaceMoveSelect } from '../PageMoveDialog';
import { useWorkspaceCopyCompletion } from '../WorkspaceCopyCompletion';
import { DatabaseExportDialog, type DatabaseExportOptions } from './DatabaseExportDialog';
import { DatabaseMoveDialog, type DatabaseMoveDestination } from './DatabaseMoveDialog';
import { useDatabaseActionHistory } from './useDatabaseActionHistory';

type ActionDialogMode = 'trash' | 'duplicate';
type DialogMode = ActionDialogMode | 'move' | 'export' | 'analytics';
type Operation = 'favorite' | ActionDialogMode;

interface MoveLocations {
  candidates: DatabaseMoveDestination[];
  currentParentId: string | null;
  topLevelLabel?: string;
}

const editable = (page: api.Page | undefined) => page?.permission === 'edit' || page?.permission === 'full';

function moveLocations(pages: api.FetchPagesResult, source: api.Page, actorId: string,
  untitled: string, privateLabel: string, recentIds: readonly string[]): MoveLocations | undefined {
  let currentSource: api.Page | undefined;
  const candidates: DatabaseMoveDestination[] = [];
  const editableIds = new Set<string>();
  const walk = (nodes: readonly api.TreeNode[], path: readonly string[]) => {
    for (const node of nodes) {
      if (node.id === source.id) {
        currentSource = node;
        continue;
      }
      const title = node.title || untitled;
      if (editable(node)) editableIds.add(node.id);
      if (node.type === 'doc' && !node.wrappedKey && editableIds.has(node.id) &&
          (node.workspaceId ?? null) === (source.workspaceId ?? null) && node.scope === source.scope &&
          (source.scope === 'team' ? node.teamId === source.teamId : node.ownerId === source.ownerId)) {
        candidates.push({ id: node.id, title, icon: node.icon, path: path.join(' / ') });
      }
      walk(node.children, [...path, title]);
    }
  };
  walk(pages.tree.personal, []);
  walk(pages.tree.shared ?? [], []);
  for (const nodes of Object.values(pages.tree.teams)) walk(nodes, []);
  if (currentSource?.permission !== 'full') return;

  const currentParentId = currentSource.parentId;
  if (currentParentId && !editableIds.has(currentParentId)) return;
  const parents = candidates.filter(({ id }) => id !== currentParentId);
  const byId = new Map(parents.map((item) => [item.id, item]));
  const recent = recentIds.map((id) => byId.get(id)).filter((item) => item !== undefined).slice(0, 3);
  const recentSet = new Set(recent.map(({ id }) => id));
  const team = pages.teams.find(({ id }) => id === source.teamId);
  const topLevelLabel = currentSource.scope === 'team'
    ? team?.name
    : (currentSource.ownerId === actorId ? privateLabel : undefined);

  return {
    candidates: [...recent, ...parents.filter(({ id }) => !recentSet.has(id))],
    currentParentId,
    topLevelLabel,
  };
}

interface Props {
  pageId: string;
  title: string;
  workspaceId: string | null;
  canEdit: boolean;
  archive: PageArchiveControls;
  onViewArchived?: () => void;
  canUndo: boolean;
  canRedo: boolean;
  historyBusy: boolean;
  locked: boolean;
  currentViewId: string;
  exportChoices: NonNullable<api.DbData['relationOptions']>;
  beforeCopy: () => boolean;
  onUndo: (invoker?: HTMLElement) => void;
  onRedo: (invoker?: HTMLElement) => void;
  onHistory: (invoker?: HTMLElement) => boolean;
  onLock: (locked: boolean) => void;
}

function DatabasePageActionDialog({ mode, title, busy, error, onClose, onTrash, onDuplicate }: {
  mode: ActionDialogMode;
  title: string;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onTrash: () => void;
  onDuplicate: (withContent: boolean) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} className="database-page-action-dialog" data-database-page-action-dialog={mode}
      aria-labelledby={label} aria-busy={busy || undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => { if (event.currentTarget === event.target && !busy) onClose(); }}>
      <h2 id={label}>{t(mode === 'trash' ? 'page.actions.trash' : 'page.actions.duplicate')}</h2>
      {mode === 'trash' ? (
        <p>{t('page.actions.trashConfirm', { title })}</p>
      ) : (
        <div className="database-page-copy-options">
          <button type="button" disabled={busy} data-page-action="duplicate-with-content" onClick={() => onDuplicate(true)}>
            {t('page.actions.duplicateWithContent')}
          </button>
          <button type="button" disabled={busy} data-page-action="duplicate-without-content" onClick={() => onDuplicate(false)}>
            {t('page.actions.duplicateWithoutContent')}
          </button>
        </div>
      )}
      {busy && <p role="status">{t(mode === 'trash' ? 'page.actions.trashing' : 'page.actions.duplicating')}</p>}
      {error && <p role="alert" className="database-page-action-error">{error}</p>}
      <footer>
        <button type="button" autoFocus disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        {mode === 'trash' && (
          <button type="button" disabled={busy} data-confirm-page-trash="" onClick={onTrash}>
            {t('page.actions.trash')}
          </button>
        )}
      </footer>
    </dialog>,
    document.body,
  );
}

const compactQuery = '(max-width: 700px)';

export function DatabasePageMenu({
  pageId, title, workspaceId, canEdit, archive, onViewArchived, canUndo, canRedo, historyBusy, locked,
  currentViewId, exportChoices, beforeCopy,
  onUndo, onRedo, onHistory, onLock,
}: Props) {
  const { t, locale } = useI18n();
  const { user, pages, favorites, refreshPages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const navigate = useNavigate();
  const history = useDatabaseActionHistory();
  const completeWorkspaceCopy = useWorkspaceCopyCompletion();
  const area = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const busy = useRef(false);
  const moveRequest = useRef<AbortController>(null);
  const exportRequest = useRef<AbortController>(null);
  const exportViewId = useRef(currentViewId);
  const duplicateRequests = useRef(new Map<boolean, string>());
  const [operation, setOperation] = useState<Operation>();
  const [mode, setMode] = useState<DialogMode>();
  const [copyWorkspaceId, setCopyWorkspaceId] = useState<string>();
  const [locations, setLocations] = useState<MoveLocations>();
  const [moveLoadError, setMoveLoadError] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const [compact, setCompact] = useState(() => window.matchMedia(compactQuery).matches);
  useEffect(() => {
    mounted.current = true;
    const media = window.matchMedia(compactQuery);
    const resize = () => setCompact(media.matches);
    media.addEventListener('change', resize);
    return () => {
      mounted.current = false;
      moveRequest.current?.abort();
      exportRequest.current?.abort();
      media.removeEventListener('change', resize);
    };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), notice.error ? 6500 : 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const invoker = () => area.current?.querySelector<HTMLButtonElement>('[data-page-action-menu-trigger]') ?? undefined;
  const closeDialog = () => {
    moveRequest.current?.abort();
    exportRequest.current?.abort();
    setMode(undefined);
    setCopyWorkspaceId(undefined);
    requestAnimationFrame(() => invoker()?.focus({ preventScroll: true }));
  };
  const reportError = (cause?: unknown) => {
    if (mounted.current) setNotice({ text: cause instanceof Error && cause.message ? cause.message : t('page.actions.failed'), error: true });
  };
  const run = async (kind: Operation, perform: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setOperation(kind);
    setNotice(undefined);
    try {
      await perform();
    } catch (error) {
      reportError(error);
    } finally {
      busy.current = false;
      if (mounted.current) setOperation(undefined);
    }
  };
  const isCurrent = () => mounted.current && api.getWorkspaceId() === workspaceId;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(new URL(`/${encodeURIComponent(pageId)}`, window.location.origin).href);
      if (mounted.current) setNotice({ text: t('page.actions.linkCopied'), error: false });
    } catch {
      reportError(new Error(t('page.actions.copyFailed')));
    }
  };
  const favorite = () => run('favorite', async () => {
    await api.toggleFavorite(pageId);
    if (isCurrent()) await refreshPages();
  });
  const trash = () => run('trash', async () => {
    await api.deletePage(pageId, workspaceId);
    if (!isCurrent()) return;
    closeDialog();
    await refreshPages();
    if (isCurrent()) {
      const parentId = pages[pageId]?.parentId;
      navigate(parentId && pages[parentId] ? `/${encodeURIComponent(parentId)}` : '/', { replace: true });
    }
  });
  const duplicate = (withContent: boolean) => run('duplicate', async () => {
    const requestId = duplicateRequests.current.get(withContent) ?? crypto.randomUUID();
    duplicateRequests.current.set(withContent, requestId);
    const page = await api.duplicateDatabase(pageId, withContent, requestId, workspaceId);
    duplicateRequests.current.delete(withContent);
    if (!isCurrent()) return;
    closeDialog();
    await refreshPages();
    if (isCurrent()) navigate(`/${encodeURIComponent(page.id)}`);
  });
  const source = pages[pageId];
  const canMove = canEdit && !!user && source?.permission === 'full' && !source.wrappedKey &&
    (!source.parentId || editable(pages[source.parentId]));
  const requiresFullExportAccess = workspace.role === 'guest';
  const canExport = !!user && !!source?.permission && !source.wrappedKey &&
    (!requiresFullExportAccess || source.permission === 'full');
  const openMove = async () => {
    if (!canMove || !isCurrent()) return;
    const controller = new AbortController();
    moveRequest.current?.abort();
    moveRequest.current = controller;
    setNotice(undefined);
    setLocations(undefined);
    setMoveLoadError(undefined);
    setMode('move');
    try {
      const fresh = await api.fetchPages({ workspaceId, signal: controller.signal });
      if (controller.signal.aborted || !isCurrent()) return;
      const recent = workspaceId ? recentPages(user.id, workspaceId).map(({ id }) => id) : [];
      const next = moveLocations(fresh, source, user.id, t('common.untitled'), t('sidebar.personalPages'), recent);
      if (next) setLocations(next);
      else setMoveLoadError(t('page.actions.failed'));
    } catch (cause) {
      if (!controller.signal.aborted && isCurrent())
        setMoveLoadError(cause instanceof Error ? cause.message : t('page.actions.failed'));
    }
  };
  const move = async (parentId: string | null) => {
    if (!isCurrent()) throw new Error(t('page.actions.failed'));
    await api.moveDatabase(pageId, parentId, workspaceId);
    if (!isCurrent()) return;
    await refreshPages();
    if (isCurrent()) setNotice({ text: t('page.actions.moved'), error: false });
  };
  const prepareExport = async (options: DatabaseExportOptions) => {
    if (!canExport || !isCurrent()) throw new Error(t('dbx.exportDialog.accessChanged'));
    const controller = new AbortController();
    exportRequest.current?.abort();
    exportRequest.current = controller;
    const { signal } = controller;
    try {
      const render = options.format === 'pdf'
        ? options.includeSubpages ? import('../../lib/databaseExportPdfArchive') : import('../../lib/databaseExportPdf')
        : import('../../lib/databaseExport');
      const [data, renderer] = await Promise.all([
        api.fetchDatabase(pageId, signal, workspaceId),
        render,
      ]);
      if (!data.permission || (requiresFullExportAccess && data.permission !== 'full'))
        throw new Error(t('dbx.exportDialog.accessChanged'));
      const viewId = options.scope === 'current' ? exportViewId.current : data.defaultViewId;
      const view = data.views.find(({ id }) => id === viewId);
      if (!view) throw new Error(t('dbx.exportDialog.viewChanged'));
      const input = {
        data, view, titleFallback: t('sidebar.untitledDatabase'), locale,
        includeFiles: options.includeFiles, choices: exportChoices, signal,
      };
      let result: { blob: Blob; filename: string };
      if ('exportDatabasePdfArchive' in renderer) {
        const loadPage = await databaseExportPageLoader(workspaceId, source.workspaceId ?? null, signal, true);
        result = await renderer.exportDatabasePdfArchive({
          ...input, databaseId: pageId, createFolders: options.createFolders ?? false,
          pageSize: options.pageSize, scale: options.scalePercent, origin: window.location.origin,
          loadPage, loadLinkedView: (host, id) => databaseExportLinkedView(host, id, workspaceId, signal),
          loadAsset: options.includeFiles !== false ? (url) => databaseExportAsset(url, signal) : undefined,
        });
      } else if ('exportDatabasePdf' in renderer) {
        result = await renderer.exportDatabasePdf({
          ...input, pageSize: options.pageSize, scale: options.scalePercent, origin: window.location.origin,
        });
      } else {
        const html = options.format === 'html';
        const includeComments = html && options.includeComments;
        const loadPage = options.includeSubpages
          ? await databaseExportPageLoader(workspaceId, source.workspaceId ?? null, signal, html)
          : undefined;
        result = await renderer.exportDatabase({
          ...input, databaseId: pageId, format: html ? 'html' : 'markdown',
          includeSubpages: options.includeSubpages, createFolders: options.createFolders ?? false,
          loadLinkedView: html && options.includeSubpages
            ? (host, id) => databaseExportLinkedView(host, id, workspaceId, signal) : undefined,
          loadAsset: html && options.includeFiles !== false ? (url) => databaseExportAsset(url, signal) : undefined,
          ...(includeComments && {
            loadComments: (id: string) => databaseExportComments(id, workspaceId, signal, id !== pageId),
            commentLabels: { title: t('comments.title'), anonymous: t('comments.anonymous'), edited: t('comments.edited') },
          }),
          loadPage,
        });
      }
      if (!isCurrent() || signal.aborted) return;
      downloadFile(result.blob, result.filename);
      setNotice({ text: t('page.actions.exported'), error: false });
    } finally {
      if (exportRequest.current === controller) exportRequest.current = null;
    }
  };

  const groups: PageActionMenuItem[][] = [[
    { id: 'copy-link', label: t('page.actions.copyLink'), icon: <Link2 size={16} />, run: () => { void copy(); } },
  ]];
  if (user) groups[0].push({
    id: 'favorite', label: t(favorites.includes(pageId) ? 'page.actions.removeFavorite' : 'page.actions.addFavorite'),
    icon: <Star size={16} />, disabled: !!operation, run: () => { void favorite(); },
  });
  if (user) groups[0].push({
    id: 'page-analytics', label: t(canEdit ? 'page.analytics.title' : 'page.analytics.myViewHistory'),
    icon: <ChartNoAxesColumn size={16} />, run: () => setMode('analytics'),
  });
  if (onViewArchived) groups[0].push({ id: 'view-archived', label: t('page.archive.viewDatabase'),
    icon: <Archive size={16} />, run: onViewArchived });
  if (canEdit) {
    const platform = navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl+';
    const actions: PageActionMenuItem[] = [
      { id: 'history', label: t('page.actions.history'), icon: <History size={16} />,
        run: () => { if (!onHistory(invoker())) reportError(); } },
      { id: 'lock-database', label: t(locked ? 'dbx.unlockForEveryone' : 'dbx.lockDatabase'),
        icon: <LockKeyhole size={16} />, checked: locked, run: () => onLock(!locked) },
    ];
    if (canUndo) actions.unshift({ id: 'undo', label: t('page.actions.undo'), icon: <Undo2 size={16} />,
      shortcut: `${platform}Z`, disabled: historyBusy, run: () => onUndo(invoker()) });
    if (compact && canRedo) actions.splice(canUndo ? 1 : 0, 0, { id: 'redo', label: t('page.actions.redo'),
      icon: <Redo2 size={16} />, disabled: historyBusy, run: () => onRedo(invoker()) });
    groups.push(actions);
    const placement: PageActionMenuItem[] = [
      { id: 'duplicate', label: t('page.actions.duplicate'), icon: <Copy size={16} />,
        disabled: !!operation, run: () => { setNotice(undefined); setMode('duplicate'); } },
      { id: 'trash', label: t('page.actions.trash'), icon: <Trash2 size={16} />,
        danger: true, disabled: !!operation, run: () => { setNotice(undefined); setMode('trash'); } },
    ];
    if (canMove) placement.splice(1, 0, { id: 'move', label: t('page.actions.move'), icon: <MoveRight size={16} />,
      disabled: !!operation, run: () => { void openMove(); } });
    if (archive.archive === null) placement.splice(placement.length - 1, 0, {
      id: 'archive', label: t('page.archive.action'), icon: <Archive size={16} />,
      disabled: archive.pending || !!operation, run: () => void archive.change(true),
    });
    groups.push(placement);
  }
  if (canExport) groups.push([{
    id: 'export', label: t('page.actions.export'), icon: <Download size={16} />, disabled: !!operation,
    run: () => { setNotice(undefined); exportViewId.current = currentViewId; setMode('export'); },
  }]);
  return (
    <div ref={area} className="database-page-menu">
      <PageActionMenu label={t('page.actions.label')} groups={groups} />
      {user && mode === 'analytics' && <PageAnalyticsDialog pageId={pageId} canReadAnalytics={canEdit} onClose={closeDialog} />}
      {notice && !mode && <p className={`qdb-view-link-status${notice.error ? ' qdb-history-error' : ''}`}
        data-page-action-feedback="" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {mode === 'move' && canMove && copyWorkspaceId && (
        <PageMoveDialog selected={[source]} busy={false} error="" initialWorkspaceId={copyWorkspaceId}
          onReturnWorkspace={() => setCopyWorkspaceId(undefined)} onClose={closeDialog}
          workspaceCopy={{ beforeCopy: async () => { await history.writeBarrier(); return beforeCopy(); },
            onCopied: (result, target) => { closeDialog(); completeWorkspaceCopy(result, target, pageId); } }} />
      )}
      {mode === 'move' && canMove && !copyWorkspaceId && (
        <DatabaseMoveDialog
          candidates={locations?.candidates ?? []} currentParentId={locations?.currentParentId ?? null}
          allowTopLevel={!!locations?.topLevelLabel} topLevelLabel={locations?.topLevelLabel ?? ''}
          loading={!locations && !moveLoadError} loadError={moveLoadError}
          workspacePicker={(moving) => <WorkspaceMoveSelect value={workspace.id} disabled={moving}
            onChange={(id) => setCopyWorkspaceId(id === workspace.id ? undefined : id)} />}
          onMove={move} onClose={closeDialog}
        />
      )}
      {mode === 'export' && (
        <DatabaseExportDialog supportsFolders actorId={user?.id} onExport={prepareExport} onClose={closeDialog} />
      )}
      {(mode === 'trash' || mode === 'duplicate') && canEdit && (
        <DatabasePageActionDialog mode={mode} title={title} busy={!!operation} error={notice?.error ? notice.text : undefined} onClose={closeDialog}
          onTrash={() => { void trash(); }} onDuplicate={(withContent) => { void duplicate(withContent); }} />
      )}
    </div>
  );
}
