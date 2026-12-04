import { useEffect, useId, useRef, useState } from 'react';
import { FileText, LockKeyhole, RotateCcw, Search, Table2, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import { PageActionMenu } from './PageActionMenu';
import { WorkspaceAdminDialog } from './WorkspaceAdminDialog';

type ContentAction = {
  kind: 'permissions' | api.WorkspaceRestoreDestination | 'delete';
  item: api.WorkspaceContentItem;
  title: string;
};

type CompletedAction = { message: 'restored' | 'deleted'; pageId?: string };

interface SearchResults {
  key: string;
  items: api.WorkspaceContentItem[];
  nextCursor: string | null;
  error?: string;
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
  const [status, setStatus] = useState<api.WorkspaceContentStatus>('trash');
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<SearchResults>();
  const [pagination, setPagination] = useState<{ key: string; pending: boolean; error?: string }>();
  const [action, setAction] = useState<ContentAction>();
  const [notice, setNotice] = useState<CompletedAction['message']>();
  const currentRequest = useRef<AbortController>(null);
  const search = query.trim();
  const queryKey = JSON.stringify([workspaceId, status, search, refresh]);
  const visibleResult = result?.key === queryKey ? result : undefined;
  const moreState = pagination?.key === queryKey ? pagination : undefined;

  useEffect(() => {
    const controller = new AbortController();
    currentRequest.current = controller;
    const timer = window.setTimeout(() => {
      void api.fetchWorkspaceContent(workspaceId, { status, query: search }, controller.signal).then(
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
  }, [queryKey, search, status, workspaceId]);

  const loadMore = async () => {
    const cursor = visibleResult?.nextCursor;
    if (!cursor || moreState?.pending) return;
    const controller = new AbortController();
    currentRequest.current = controller;
    setPagination({ key: queryKey, pending: true });
    try {
      const payload = await api.fetchWorkspaceContent(workspaceId, { status, query: search, cursor }, controller.signal);
      if (controller.signal.aborted) return;
      setResult((current) => {
        if (current?.key !== queryKey) return current;
        const seen = new Set(current.items.map(({ trashId }) => trashId));
        return { ...current, nextCursor: payload.nextCursor, items: [...current.items, ...payload.items.filter(({ trashId }) => !seen.has(trashId))] };
      });
      setPagination({ key: queryKey, pending: false });
    } catch (error) {
      if (!controller.signal.aborted) setPagination({ key: queryKey, pending: false, error: error instanceof Error ? error.message : '' });
    }
  };

  const finishAction = async (result: CompletedAction, signal: AbortSignal) => {
    if (api.getWorkspaceId() !== workspaceId || signal.aborted) return;
    if (result.pageId) {
      await refreshPages().catch(() => undefined);
      if (api.getWorkspaceId() === workspaceId && !signal.aborted) {
        onClose();
        navigate(`/${encodeURIComponent(result.pageId)}`);
      }
      return;
    }
    setAction(undefined);
    setNotice(result.message);
    setRefresh((version) => version + 1);
  };

  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const titleFor = ({ protected: isProtected, title, type }: api.WorkspaceContentItem) =>
    isProtected ? t(type === 'database' ? 'workspace.content.protectedDatabase' : 'workspace.content.protectedPage')
      : title || t(type === 'database' ? 'sidebar.untitledDatabase' : 'common.untitled');
  const deadlineLabel = t(status === 'trash' ? 'workspace.content.trashDeadline' : 'workspace.content.deletedDeadline');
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
            onChange={(event) => setStatus(event.target.value === 'deleted' ? 'deleted' : 'trash')}>
            <option value="trash">{t('workspace.content.inTrash')}</option>
            <option value="deleted">{t('workspace.content.deleted')}</option>
          </select>
        </label>
      </div>
      {notice && <p className="settings-message success" role="status">{t(`workspace.content.${notice}Result`)}</p>}
      {!visibleResult ? <p className="workspace-admin-feedback" role="status">{t('common.loading')}</p>
        : visibleResult.error !== undefined ? <div className="workspace-admin-feedback" role="alert">
          <span>{visibleResult.error || t('workspace.content.searchFailed')}</span>
          <button type="button" className="modal-btn" onClick={() => setRefresh((version) => version + 1)}>{t('trash.retry')}</button>
        </div> : !visibleResult.items.length ? <p className="workspace-admin-feedback" role="status">{t('workspace.content.empty')}</p>
        : <div className="workspace-content-table">
          <table>
            <thead><tr><th scope="col">{t('workspace.content.page')}</th><th scope="col">{deadlineLabel}</th>
              <th scope="col"><span className="workspace-admin-visually-hidden">{t('workspace.content.actionsColumn')}</span></th></tr></thead>
            <tbody>
              {visibleResult.items.map((item) => {
                const title = titleFor(item);
                const location = item.parentTitle || (item.scope === 'team' ? t('workspace.content.teamspace')
                  : item.scope === 'personal' ? t('workspace.content.privatePages') : '');
                const info = [location, item.ownerName].filter(Boolean).join(' · ');
                const expiresAt = new Date(item.expiresAt);
                const choose = (kind: ContentAction['kind']) => () => {
                  setNotice(undefined);
                  setAction({ kind, item, title });
                };
                const Icon = item.protected ? LockKeyhole : item.type === 'database' ? Table2 : FileText;
                return <tr key={item.trashId} data-workspace-content-row={item.trashId}>
                  <th scope="row"><span className="workspace-content-entry">
                    <Icon size={17} aria-hidden="true" />
                    <span><span className="workspace-content-title">{title}</span>
                      {info && <span className="workspace-content-location">{info}</span>}</span>
                  </span></th>
                  <td>{Number.isFinite(expiresAt.getTime()) && <time data-workspace-content-deadline=""
                    dateTime={expiresAt.toISOString()}>{formatter.format(expiresAt)}</time>}</td>
                  <td><PageActionMenu label={t('workspace.content.actions', { title })} groups={[[
                    { id: 'workspace-original-permissions', label: t('workspace.content.originalPermissions'), icon: <LockKeyhole size={16} />, run: choose('permissions') },
                    { id: 'workspace-restore-original', label: t('workspace.content.restoreOriginal'), icon: <RotateCcw size={16} />, run: choose('original') },
                    { id: 'workspace-restore-private', label: t('workspace.content.restorePrivate'), icon: <RotateCcw size={16} />, run: choose('private') },
                  ], [
                    { id: 'workspace-purge', label: t('trash.deletePermanent'), icon: <Trash2 size={16} />, danger: true, run: choose('delete') },
                  ]]} /></td>
                </tr>;
              })}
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
    </section>
  );
}
