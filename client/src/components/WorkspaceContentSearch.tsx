import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Archive, ArrowUpRight, Download, FileText, LockKeyhole, RotateCcw, Search, Shield, SlidersHorizontal, Table2, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { downloadFile } from '../lib/downloadFile';
import { emptyWorkspaceContentFilters, workspaceContentFilterQuery } from '../lib/workspaceContentFilters';
import { PageActionMenu } from './PageActionMenu';
import { WorkspaceAdminDialog } from './WorkspaceAdminDialog';
import { WorkspaceContentFilters } from './WorkspaceContentFilters';
import { WorkspaceContentManagement } from './WorkspaceContentManagement';

type ContentAction = {
  kind: 'permissions' | api.WorkspaceRestoreDestination | 'delete';
  item: api.WorkspaceArchivedContentItem;
  title: string;
};

type CompletedAction = { message: 'restored' | 'deleted'; pageId?: string };

type ManagementAction = { status: api.WorkspaceContentManagementStatus; recordId: string; type: api.WorkspaceContentItem['type']; title: string };

interface SearchResults {
  key: string;
  items: api.WorkspaceContentItem[];
  nextCursor: string | null;
  error?: string;
}

const contentItemId = (item: api.WorkspaceContentItem) => item.status === 'active' ? item.pageId : item.trashId;

function ContentDate({ timestamp, formatter, label, name }: {
  timestamp: number;
  formatter: Intl.DateTimeFormat;
  label?: string;
  name?: string;
}) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return <span className="workspace-content-date">
    {label && <span>{label}</span>}
    <time data-workspace-content-deadline={label ? undefined : ''} dateTime={date.toISOString()}>{formatter.format(date)}</time>
    {name && <span>{name}</span>}
  </span>;
}

function ContentResultRow({ item, formatter, onOpen, onAction, onManage }: {
  item: api.WorkspaceContentItem;
  formatter: Intl.DateTimeFormat;
  onOpen: (pageId: string) => void;
  onAction: (action: ContentAction) => void;
  onManage: (action: ManagementAction) => void;
}) {
  const { t } = useI18n();
  const title = item.protected ? t(item.type === 'database' ? 'workspace.content.protectedDatabase' : 'workspace.content.protectedPage')
    : item.title || t(item.type === 'database' ? 'sidebar.untitledDatabase' : 'common.untitled');
  const location = item.parentTitle || item.teamspaceName || (item.scope === 'team' ? t('workspace.content.teamspace')
    : item.scope === 'personal' ? t('workspace.content.privatePages') : '');
  const info = [location, item.ownerName, t(`workspace.content.audience.${item.audience}`)].filter(Boolean).join(' · ');
  const Icon = item.protected ? LockKeyhole : item.type === 'database' ? Table2 : FileText;
  const archived = item.status === 'active' && item.archived;
  const choose = (kind: ContentAction['kind']) => () => {
    if (item.status !== 'active') onAction({ kind, item, title });
  };
  const changePermissions = {
    id: 'workspace-change-permissions', label: t('workspace.content.managePermissions'), icon: <Shield size={16} />,
    run: () => {
      if (item.status !== 'deleted') onManage({ status: item.status, recordId: contentItemId(item), type: item.type, title });
    },
  };

  return <tr data-workspace-content-row={contentItemId(item)} data-workspace-content-archived={archived ? '' : undefined}>
    <th scope="row"><span className="workspace-content-entry">
      <Icon size={17} aria-hidden="true" />
      <span><span className="workspace-content-title">{title}
        {archived && <Archive className="search-archive-icon" size={13} role="img"
          aria-label={t('search.archived')}><title>{t('search.archived')}</title></Archive>}
      </span>
        {info && <span className="workspace-content-location">{info}</span>}</span>
    </span></th>
    {item.status === 'active' ? (
      <>
        <td>
          <ContentDate timestamp={item.createdAt} formatter={formatter} label={t('workspace.content.created')}
            name={item.creatorName} />
          <ContentDate timestamp={item.editedAt} formatter={formatter} label={t('workspace.content.edited')}
            name={item.lastEditorName} />
        </td>
        <td><div className="workspace-content-row-actions">
          {item.canOpen && <button type="button" className="modal-btn workspace-content-open"
            data-workspace-content-open="" aria-label={t('workspace.content.openPage')} title={t('workspace.content.openPage')}
            onClick={() => onOpen(item.pageId)}>
            <ArrowUpRight size={15} aria-hidden="true" /><span>{t('workspace.content.openPage')}</span>
          </button>}
          <PageActionMenu label={t('workspace.content.actions', { title })} groups={[[changePermissions]]} />
        </div></td>
      </>
    ) : (
      <>
        <td><ContentDate timestamp={item.expiresAt} formatter={formatter} /></td>
        <td><PageActionMenu label={t('workspace.content.actions', { title })} groups={[[
          ...(item.status === 'trash' ? [changePermissions] : []),
          { id: 'workspace-original-permissions', label: t('workspace.content.originalPermissions'), icon: <LockKeyhole size={16} />, run: choose('permissions') },
          { id: 'workspace-restore-original', label: t('workspace.content.restoreOriginal'), icon: <RotateCcw size={16} />, run: choose('original') },
          { id: 'workspace-restore-private', label: t('workspace.content.restorePrivate'), icon: <RotateCcw size={16} />, run: choose('private') },
        ], [
          { id: 'workspace-purge', label: t('trash.deletePermanent'), icon: <Trash2 size={16} />, danger: true, run: choose('delete') },
        ]]} /></td>
      </>
    )}
  </tr>;
}

function PermissionsSummary({ permissions, workspaceName }: {
  permissions: api.WorkspaceContentPermissions;
  workspaceName: string;
}) {
  const { t } = useI18n();
  const describeAccess = (access: api.WorkspaceContentPermissions['generalAccess'], permission: api.PagePermission) =>
    access === 'restricted' ? t('sharing.restricted') : `${t(`sharing.${access}`, { name: workspaceName })} · ${t(`sharing.${permission}`)}`;
  const container = permissions.originalContainer === 'team'
    ? permissions.teamName || t('workspace.content.teamspace') : t('workspace.content.privatePages');
  return (
    <div className="workspace-permissions-summary">
      <dl>
        <dt>{t('workspace.content.originalLocation')}</dt>
        <dd>{[container, permissions.parentTitle].filter(Boolean).join(' / ')}</dd>
        <dt>{t('sharing.general')}</dt>
        <dd>{describeAccess(permissions.generalAccess, permissions.permission)}</dd>
      </dl>
      {!!permissions.inheritedAccess?.length && (
        <section>
          <h3>{t('workspace.content.inheritedAccess')}</h3>
          <ul>
            {permissions.inheritedAccess.map(({ access, permission }, index) =>
              <li key={`${access}-${permission}-${index}`}>{describeAccess(access, permission)}</li>)}
          </ul>
        </section>
      )}
      {!!permissions.people.length && (
        <section>
          <h3>{t('workspace.content.people')}</h3>
          <ul>
            {permissions.people.map(({ id, name, permission }) => (
              <li key={id} data-workspace-content-person={id}>
                <span>{name}</span><span>{t(`sharing.${permission}`)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function WorkspaceContentAction({ action, workspaceId, workspaceName, onClose, onComplete }: {
  action: ContentAction;
  workspaceId: string;
  workspaceName: string;
  onClose: () => void;
  onComplete: (result: CompletedAction, signal: AbortSignal) => Promise<void>;
}) {
  const { t } = useI18n();
  const deletion = action.kind === 'delete';
  const reading = action.kind === 'permissions';
  const original = action.kind === 'original';
  const archiveId = action.item.trashId;
  const [permissionRequest, setPermissionRequest] = useState(0);
  const [permissions, setPermissions] = useState<api.WorkspaceContentPermissions>();
  const [permissionError, setPermissionError] = useState(false);
  const [mutationError, setMutationError] = useState('');
  const [pending, setPending] = useState(false);
  const mutation = useRef<AbortController>(null);
  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    if (deletion) return;
    const controller = new AbortController();
    void api.fetchWorkspaceContentPermissions(workspaceId, archiveId, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setPermissions(result); },
      () => { if (!controller.signal.aborted) setPermissionError(true); },
    );
    return () => controller.abort();
  }, [archiveId, deletion, permissionRequest, workspaceId]);

  const canRestore = original ? permissions?.canRestoreOriginal : permissions?.canRestorePrivate;
  const confirm = async () => {
    if (mutation.current || action.kind === 'permissions' || (!deletion && !canRestore)) return;
    const controller = new AbortController();
    mutation.current = controller;
    setMutationError('');
    setPending(true);
    try {
      if (action.kind === 'delete') {
        await api.deleteWorkspaceContent(workspaceId, archiveId, controller.signal);
        if (!controller.signal.aborted) await onComplete({ message: 'deleted' }, controller.signal);
      } else {
        const result = await api.restoreWorkspaceContent(workspaceId, archiveId, action.kind, controller.signal);
        if (!controller.signal.aborted) await onComplete({ message: 'restored', pageId: result.canOpen ? result.page.id : undefined }, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setMutationError(error instanceof Error ? error.message : t('workspace.content.actionFailed'));
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  };

  const heading = t(reading ? 'workspace.content.originalPermissions' : deletion ? 'trash.deletePermanent'
    : original ? 'workspace.content.restoreOriginal' : 'workspace.content.restorePrivate');
  return (
    <WorkspaceAdminDialog kind={action.kind} title={heading} busy={pending} onClose={onClose} actions={<>
      <button type="button" autoFocus disabled={pending} onClick={onClose}>
        {t(reading ? 'publish.close' : 'common.cancel')}
      </button>
      {!reading && <button type="button" data-workspace-content-confirm=""
        className={deletion ? 'trash-danger' : 'workspace-admin-primary'} disabled={pending || (!deletion && !canRestore)}
        onClick={() => void confirm()}>
        {pending ? t('common.loading') : t(deletion ? 'trash.deletePermanent' : 'trash.restore')}
      </button>}
    </>}>
      {reading ? <p>{action.title}</p> : <p>{t(deletion ? 'trash.deleteConfirm'
        : original ? 'workspace.content.confirmOriginal' : 'workspace.content.confirmPrivate', { title: action.title })}</p>}
      {!deletion && (permissionError ? (
        <div className="workspace-admin-feedback" role="alert">
          <span>{t('workspace.content.permissionsFailed')}</span>
          <button type="button" className="modal-btn" onClick={() => {
            setPermissionError(false);
            setPermissionRequest((attempt) => attempt + 1);
          }}>{t('trash.retry')}</button>
        </div>
      ) : !permissions ? <p role="status">{t('common.loading')}</p>
        : reading ? <PermissionsSummary permissions={permissions} workspaceName={workspaceName} />
        : !canRestore ? <p role="alert">{t(original ? 'workspace.content.originalUnavailable' : 'workspace.content.privateUnavailable')}</p>
        : null)}
      {mutationError && <p className="database-page-action-error" role="alert">{mutationError}</p>}
    </WorkspaceAdminDialog>
  );
}

export function WorkspaceContentSearch({ workspaceId, workspaceName, onClose }: {
  workspaceId: string;
  workspaceName: string;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { refreshPages } = useAppContext();
  const navigate = useNavigate();
  const headingId = useId();
  const filterId = useId();
  const [status, setStatus] = useState<api.WorkspaceContentStatus>('active');
  const [query, setQuery] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draft, setDraft] = useState(emptyWorkspaceContentFilters);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<SearchResults>();
  const [pagination, setPagination] = useState<{ key: string; pending: boolean; error?: string }>();
  const [action, setAction] = useState<ContentAction>();
  const [management, setManagement] = useState<ManagementAction>();
  const [notice, setNotice] = useState<CompletedAction['message']>();
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const currentRequest = useRef<AbortController>(null);
  const exportRequest = useRef<AbortController>(null);
  const search = query.trim();
  const showArchiveFilter = status === 'active';
  const { criteria, invalidCreated, invalidEdited } = useMemo(
    () => workspaceContentFilterQuery(draft, showArchiveFilter), [draft, showArchiveFilter],
  );
  const invalidRange = invalidCreated || invalidEdited;
  const filterCount = [draft.teamspaceId, draft.creatorId, draft.sharedWithId, draft.audience,
    draft.createdFrom || draft.createdTo, draft.editedFrom || draft.editedTo, criteria.contentStatus].filter(Boolean).length;
  const queryKey = JSON.stringify([workspaceId, status, search, criteria, refresh]);
  const visibleResult = result?.key === queryKey ? result : undefined;
  const moreState = pagination?.key === queryKey ? pagination : undefined;

  useEffect(() => () => exportRequest.current?.abort(), []);

  const cancelExport = () => {
    exportRequest.current?.abort();
    exportRequest.current = null;
    setExporting(false);
  };

  const exportResults = async () => {
    if (exportRequest.current || invalidRange) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true);
    setExportError('');
    try {
      const blob = await api.exportWorkspaceContent(workspaceId, { status, query: search, ...criteria }, controller.signal);
      if (!controller.signal.aborted && api.getWorkspaceId() === workspaceId) downloadFile(blob, 'workspace-content.csv');
    } catch (error) {
      if (!controller.signal.aborted)
        setExportError(error instanceof api.ApiError ? error.message : t('workspace.content.exportFailed'));
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        if (!controller.signal.aborted) setExporting(false);
      }
    }
  };

  useEffect(() => {
    if (invalidRange) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    const timer = window.setTimeout(() => {
      void api.fetchWorkspaceContent(workspaceId, { status, query: search, ...criteria }, controller.signal).then(
        (payload) => { if (!controller.signal.aborted) setResult({ key: queryKey, ...payload }); },
        (error: unknown) => {
          if (!controller.signal.aborted) setResult({ key: queryKey, items: [], nextCursor: null,
            error: error instanceof Error ? error.message : '' });
        },
      );
    }, search ? 160 : 0);
    return () => {
      window.clearTimeout(timer);
      currentRequest.current?.abort();
    };
  }, [criteria, invalidRange, queryKey, search, status, workspaceId]);

  const loadMore = async () => {
    const cursor = visibleResult?.nextCursor;
    if (!cursor || moreState?.pending) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    setPagination({ key: queryKey, pending: true });
    try {
      const payload = await api.fetchWorkspaceContent(workspaceId, { status, query: search, cursor, ...criteria }, controller.signal);
      if (controller.signal.aborted) return;
      setResult((current) => {
        if (current?.key !== queryKey) return current;
        const seen = new Set(current.items.map(contentItemId));
        return { ...current, nextCursor: payload.nextCursor, items: [...current.items, ...payload.items.filter((item) => !seen.has(contentItemId(item)))] };
      });
      setPagination({ key: queryKey, pending: false });
    } catch (error) {
      if (!controller.signal.aborted) setPagination({ key: queryKey, pending: false, error: error instanceof Error ? error.message : '' });
    }
  };

  const openPage = (pageId: string) => {
    if (api.getWorkspaceId() !== workspaceId) return;
    onClose();
    navigate(`/${encodeURIComponent(pageId)}`);
  };
  const finishAction = async (result: CompletedAction, signal: AbortSignal) => {
    if (api.getWorkspaceId() !== workspaceId || signal.aborted) return;
    if (result.pageId) {
      await refreshPages().catch(() => undefined);
      if (!signal.aborted) openPage(result.pageId);
      return;
    }
    setAction(undefined);
    setNotice(result.message);
    setRefresh((version) => version + 1);
  };

  const closeManagement = (changed: boolean) => {
    setManagement(undefined);
    if (!changed || api.getWorkspaceId() !== workspaceId) return;
    setRefresh((version) => version + 1);
    void refreshPages().catch(() => undefined);
  };

  const formatter = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }), [locale]);
  const dateHeading = t(status === 'active' ? 'workspace.content.activity'
    : status === 'trash' ? 'workspace.content.trashDeadline' : 'workspace.content.deletedDeadline');
  return (
    <section className="workspace-admin-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>{t('workspace.content.title')}</h2>
      <div className="workspace-content-toolbar">
        <label className="workspace-content-query">
          <span className="settings-label">{t('workspace.content.search')}</span>
          <span className="workspace-content-query-input"><Search size={16} aria-hidden="true" />
            <input className="settings-input" type="text" role="searchbox" inputMode="search"
              data-workspace-content-query="" value={query} onChange={(event) => setQuery(event.target.value)} />
          </span>
        </label>
        <label>
          <span className="settings-label">{t('workspace.content.status')}</span>
          <select className="settings-input" data-workspace-content-status="" value={status}
            onChange={(event) => setStatus(event.target.value as api.WorkspaceContentStatus)}>
            <option value="active">{t('workspace.content.active')}</option>
            <option value="trash">{t('workspace.content.inTrash')}</option>
            <option value="deleted">{t('workspace.content.deleted')}</option>
          </select>
        </label>
        <div className="workspace-content-toolbar-actions">
          <button type="button" className="modal-btn workspace-content-filter-toggle" data-workspace-content-filter-toggle=""
            aria-expanded={filtersOpen} aria-controls={filtersOpen ? filterId : undefined} onClick={() => setFiltersOpen((open) => !open)}>
            <SlidersHorizontal size={15} aria-hidden="true" />
            {t(filterCount ? 'workspace.content.filtersCount' : 'workspace.content.filters', { count: String(filterCount) })}
          </button>
          <button type="button" className="modal-btn" data-workspace-content-export="" disabled={exporting || invalidRange}
            onClick={() => void exportResults()}><Download size={15} aria-hidden="true" />{t('workspace.content.exportCsv')}</button>
        </div>
      </div>
      {exporting && <div className="workspace-admin-feedback workspace-content-export-feedback">
        <span role="status">{t('workspace.content.exporting')}</span>
        <button type="button" className="modal-btn" data-workspace-content-cancel-export="" onClick={cancelExport}>{t('common.cancel')}</button>
      </div>}
      {exportError && <p className="workspace-admin-feedback workspace-content-export-feedback" role="alert">{exportError}</p>}
      {filtersOpen && <WorkspaceContentFilters id={filterId} workspaceId={workspaceId} draft={draft}
        hasFilters={filterCount > 0} showArchiveFilter={showArchiveFilter}
        invalidCreated={invalidCreated} invalidEdited={invalidEdited}
        onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        onClear={() => setDraft(emptyWorkspaceContentFilters)} />}
      {notice && <p className="settings-message success" role="status">{t(`workspace.content.${notice}Result`)}</p>}
      {invalidRange ? <p className="workspace-admin-feedback" role="alert">{t('workspace.content.invalidDateRange')}</p>
        : !visibleResult ? <p className="workspace-admin-feedback" role="status">{t('common.loading')}</p>
        : visibleResult.error !== undefined ? <div className="workspace-admin-feedback" role="alert">
          <span>{visibleResult.error || t('workspace.content.searchFailed')}</span>
          <button type="button" className="modal-btn" onClick={() => setRefresh((version) => version + 1)}>{t('trash.retry')}</button>
        </div> : !visibleResult.items.length ? <p className="workspace-admin-feedback" role="status">{t('workspace.content.empty')}</p>
        : <div className="workspace-content-table" data-workspace-content-table-status={status}>
          <table>
            <thead><tr><th scope="col">{t('workspace.content.page')}</th><th scope="col">{dateHeading}</th>
              <th scope="col"><span className="workspace-admin-visually-hidden">{t('workspace.content.actionsColumn')}</span></th></tr></thead>
            <tbody>
              {visibleResult.items.map((item) => <ContentResultRow key={contentItemId(item)} item={item} formatter={formatter}
                onOpen={openPage} onAction={(next) => { setNotice(undefined); setAction(next); }} onManage={setManagement} />)}
            </tbody>
          </table>
          {visibleResult.nextCursor && <div className="workspace-content-pagination">
            {moreState?.error !== undefined && <span role="alert">{moreState.error || t('workspace.content.searchFailed')}</span>}
            <button type="button" className="modal-btn" data-workspace-content-more="" disabled={moreState?.pending}
              onClick={() => void loadMore()}>{t(moreState?.pending ? 'common.loading' : 'trash.more')}</button>
          </div>}
        </div>}
      {action && <WorkspaceContentAction key={`${action.item.trashId}:${action.kind}`} action={action}
        workspaceId={workspaceId} workspaceName={workspaceName} onClose={() => setAction(undefined)} onComplete={finishAction} />}
      {management && <WorkspaceContentManagement key={`${management.status}:${management.recordId}`} {...management}
        workspaceId={workspaceId} workspaceName={workspaceName} onClose={closeManagement} />}
    </section>
  );
}
