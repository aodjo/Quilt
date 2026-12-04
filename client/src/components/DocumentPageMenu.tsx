import { useEffect, useRef, useState } from 'react';
import { Archive, Download } from 'lucide-react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { databaseExportAsset, databaseExportComments, databaseExportLinkedView, databaseExportPageLoader } from '../lib/databaseExportPages';
import { downloadFile } from '../lib/downloadFile';
import { useWorkspaces } from '../workspaces';
import type { PageArchiveControls } from '../hooks/usePageArchive';
import { DatabaseExportDialog, type DatabaseExportOptions } from './database/DatabaseExportDialog';
import { PageActionMenu, type PageActionMenuItem } from './PageActionMenu';

interface Props {
  page: api.Page;
  permission: api.Page['permission'];
  archive: PageArchiveControls;
  hasPendingEdits: () => boolean;
}

export function DocumentPageMenu({ page, permission, archive, hasPendingEdits }: Props) {
  const { user } = useAppContext();
  const { active: workspace } = useWorkspaces();
  const workspaceId = api.getWorkspaceId();
  const guest = workspace.role === 'guest';
  if (!user || !permission) return null;
  const canExport = !page.wrappedKey && (!guest || permission === 'full');
  const canArchive = (permission === 'edit' || permission === 'full') && archive.archive === null;
  if (!canExport && !canArchive) return null;
  return <DocumentExportAction key={JSON.stringify([user.id, workspaceId, page.id, guest])}
    page={page} actorId={user.id} workspaceId={workspaceId} guest={guest} hasPendingEdits={hasPendingEdits}
    canExport={canExport} archive={canArchive ? archive : undefined} />;
}

function DocumentExportAction({ page, actorId, workspaceId, guest, hasPendingEdits, canExport, archive }: {
  page: api.Page;
  actorId: string;
  workspaceId: string | null;
  guest: boolean;
  canExport: boolean;
  archive?: PageArchiveControls;
  hasPendingEdits: () => boolean;
}) {
  const { t, locale } = useI18n();
  const request = useRef<AbortController>(null);
  const [open, setOpen] = useState(false);
  const [exported, setExported] = useState(false);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!exported) return;
    const timer = window.setTimeout(() => setExported(false), 3500);
    return () => window.clearTimeout(timer);
  }, [exported]);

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
      setExported(true);
    } catch (cause) {
      if (cause instanceof api.ApiError && (cause.status === 403 || cause.status === 404)) throw new Error(accessChanged);
      throw cause;
    } finally {
      if (request.current === controller) request.current = null;
    }
  };

  const actions: PageActionMenuItem[] = [];
  if (archive) actions.push({ id: 'archive', label: t('page.archive.action'), icon: <Archive size={16} />,
    disabled: archive.pending, run: () => { void archive.change(true); } });
  if (canExport) actions.push({ id: 'export', label: t('page.actions.export'), icon: <Download size={16} />,
    run: () => { setExported(false); setOpen(true); } });
  return (
    <div className="document-page-menu">
      <PageActionMenu label={t('page.actions.label')} groups={[actions]} />
      {canExport && open && <DatabaseExportDialog kind="document" supportsFolders actorId={actorId}
        onExport={prepareExport} onClose={() => setOpen(false)} />}
      {exported && !open && <p className="qdb-view-link-status" data-page-action-feedback="" role="status">
        {t('page.actions.exported')}
      </p>}
    </div>
  );
}
