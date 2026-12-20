import { useEffect, useRef, useState } from 'react';
import { Archive, ChartNoAxesColumn, Download, FolderInput } from 'lucide-react';
import type { LibraryMoveDestination } from '../../../worker/src/lib/library-move-types';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { databaseExportAsset, databaseExportComments, databaseExportLinkedView, databaseExportPageLoader } from '../lib/databaseExportPages';
import { downloadFile } from '../lib/downloadFile';
import { useWorkspaces } from '../workspaces';
import type { PageArchiveControls } from '../hooks/usePageArchive';
import { DatabaseExportDialog, type DatabaseExportOptions } from './database/DatabaseExportDialog';
import { DatabaseRowMoveDialog } from './database/DatabaseRowMoveDialog';
import { PageActionMenu, type PageActionMenuItem } from './PageActionMenu';
import { PageAnalyticsDialog } from './PageAnalytics';
import { PageMoveDialog } from './PageMoveDialog';
import { useWorkspaceCopyCompletion } from './WorkspaceCopyCompletion';

interface Props {
  page: api.Page;
  permission: api.Page['permission'];
  archive: PageArchiveControls;
  hasPendingEdits: () => boolean;
}

export function DocumentPageMenu({ page, permission, archive, hasPendingEdits }: Props) {
  const { user, pages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const workspaceId = api.getWorkspaceId();
  const guest = workspace.role === 'guest';
  if (!user || !permission) return null;
  const canExport = !page.wrappedKey && (!guest || permission === 'full');
  const canArchive = (permission === 'edit' || permission === 'full') && archive.archive === null;
  const parent = page.parentId ? pages[page.parentId] : undefined;
  const canMove = !guest && permission === 'full' && !page.wrappedKey && !page.archived && archive.archive === null &&
    (!page.parentId || (!!parent && (parent.permission === 'edit' || parent.permission === 'full')));
  const canConfigureViews = !page.wrappedKey;
  if (!canExport && !canArchive && !canMove && !canConfigureViews) return null;
  return <DocumentPageActions key={JSON.stringify([user.id, workspace.id, page.id, guest])}
    page={page} actorId={user.id} workspaceId={workspaceId} guest={guest} hasPendingEdits={hasPendingEdits}
    canExport={canExport} canMove={canMove} databaseId={parent?.type === 'database' ? parent.id : undefined}
    canConfigureViews={canConfigureViews} canReadAnalytics={permission === 'edit' || permission === 'full'}
    archive={canArchive ? archive : undefined} />;
}

function DocumentPageActions({ page, actorId, workspaceId, guest, hasPendingEdits, canExport, canMove, databaseId, archive,
  canConfigureViews, canReadAnalytics }: {
  page: api.Page;
  actorId: string;
  workspaceId: string | null;
  guest: boolean;
  canExport: boolean;
  canMove: boolean;
  canConfigureViews: boolean;
  canReadAnalytics: boolean;
  databaseId?: string;
  archive?: PageArchiveControls;
  hasPendingEdits: () => boolean;
}) {
  const { t, locale } = useI18n();
  const { refreshPages } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const request = useRef<AbortController>(null);
  const completeWorkspaceCopy = useWorkspaceCopyCompletion();
  const [dialog, setDialog] = useState<'export' | 'move' | 'analytics'>();
  const [notice, setNotice] = useState('');
  const [moveError, setMoveError] = useState('');
  const [moving, setMoving] = useState(false);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const prepareExport = async (options: DatabaseExportOptions) => {
    const accessChanged = t('page.exportDialog.accessChanged');
    if (api.getWorkspaceId() !== workspaceId) throw new Error(accessChanged);
    if (hasPendingEdits()) throw new Error(t('page.exportDialog.waitForSave'));
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    const { signal } = controller;
    const defaultView = options.scope === 'default';
    try {
      const [loadPage, render] = await Promise.all([
        options.includeSubpages
          ? databaseExportPageLoader(workspaceId, page.workspaceId ?? null, signal, true, defaultView ? undefined : actorId)
          : undefined,
        options.format === 'pdf' ? import('../lib/databaseExportPdfArchive') : import('../lib/databaseExport'),
      ]);
      const current = loadPage ? await loadPage(page.id) : await api.fetchPage(page.id, workspaceId, { signal, trackRevision: false });
      if (!current?.permission || current.id !== page.id || current.type !== 'doc' || current.wrappedKey ||
          (current.workspaceId ?? null) !== (page.workspaceId ?? null) || (guest && current.permission !== 'full'))
        throw new Error(accessChanged);
      const input = {
        page: current, titleFallback: t('editor.untitled'), locale, signal, loadPage,
        includeSubpages: options.includeSubpages, createFolders: options.createFolders ?? false,
        includeFiles: options.includeFiles,
        loadLinkedView: (host: string, id: string) => databaseExportLinkedView(host, id, workspaceId, signal, defaultView),
        loadAsset: options.includeFiles !== false ? (url: string) => databaseExportAsset(url, signal) : undefined,
      };
      const result = 'exportDocumentPdf' in render
        ? await render.exportDocumentPdf({ ...input, pageSize: options.pageSize, scale: options.scalePercent, origin: window.location.origin })
        : await render.exportDocument({
          ...input, format: options.format === 'html' ? 'html' : 'markdown',
          ...(options.includeComments && {
            loadComments: (id: string) => databaseExportComments(id, workspaceId, signal, id !== page.id),
            commentLabels: { title: t('comments.title'), anonymous: t('comments.anonymous'), edited: t('comments.edited') },
          }),
        });
      if (signal.aborted || api.getWorkspaceId() !== workspaceId) return;
      downloadFile(result.blob, result.filename);
      setNotice(t('page.actions.exported'));
    } catch (cause) {
      if (cause instanceof api.ApiError && (cause.status === 403 || cause.status === 404)) throw new Error(accessChanged);
      throw cause;
    } finally {
      if (request.current === controller) request.current = null;
    }
  };

  const move = async (destination: LibraryMoveDestination) => {
    if (moving || !canMove || api.getWorkspaceId() !== workspaceId) return;
    if (hasPendingEdits()) {
      setMoveError(t('page.actions.moveWaitForSave'));
      return;
    }
    setMoving(true);
    setMoveError('');
    try {
      const { movedIds } = await api.moveLibraryPages(workspace.id, [page.id], destination);
      setDialog(undefined);
      setNotice(t(movedIds.length ? 'page.actions.documentMoved' : 'page.actions.documentSameLocation'));
      await refreshPages();
    } catch (cause) {
      setMoveError(cause instanceof api.ApiError ? cause.message : t('page.actions.moveFailed'));
    } finally {
      setMoving(false);
    }
  };

  const actions: PageActionMenuItem[] = [];
  if (canConfigureViews) actions.push({ id: 'page-analytics',
    label: t(canReadAnalytics ? 'page.analytics.title' : 'page.analytics.myViewHistory'),
    icon: <ChartNoAxesColumn size={16} />, run: () => setDialog('analytics') });
  if (canMove) actions.push({ id: 'move', label: t('page.actions.move'), icon: <FolderInput size={16} />,
    disabled: moving || archive?.pending, run: () => { setMoveError(''); setNotice(''); setDialog('move'); } });
  if (archive) actions.push({ id: 'archive', label: t('page.archive.action'), icon: <Archive size={16} />,
    disabled: archive.pending, run: () => { void archive.change(true); } });
  if (canExport) actions.push({ id: 'export', label: t('page.actions.export'), icon: <Download size={16} />,
    run: () => { setNotice(''); setDialog('export'); } });
  return (
    <div className="document-page-menu">
      <PageActionMenu label={t('page.actions.label')} groups={[actions]} />
      {dialog === 'analytics' && <PageAnalyticsDialog pageId={page.id} canReadAnalytics={canReadAnalytics}
        onClose={() => setDialog(undefined)} />}
      {canExport && dialog === 'export' && <DatabaseExportDialog kind="document" supportsFolders actorId={actorId}
        onExport={prepareExport} onClose={() => setDialog(undefined)} />}
      {dialog === 'move' && databaseId && <DatabaseRowMoveDialog databaseId={databaseId}
        items={[{ pageId: page.id, ownerId: page.ownerId }]} beforeMove={() => !hasPendingEdits()}
        openCopyOf={page.id}
        onClose={() => setDialog(undefined)} onMoved={() => setDialog(undefined)} />}
      {dialog === 'move' && !databaseId && <PageMoveDialog selected={[page]} busy={moving} error={moveError}
        workspaceCopy={{ beforeCopy: () => !hasPendingEdits(), onCopied: (result, target) => {
          setDialog(undefined);
          completeWorkspaceCopy(result, target, page.id);
        } }}
        onClose={() => setDialog(undefined)} onMove={(target) => void move(target)} />}
      {notice && !dialog && <p className="qdb-view-link-status" data-page-action-feedback="" role="status">
        {notice}
      </p>}
    </div>
  );
}
