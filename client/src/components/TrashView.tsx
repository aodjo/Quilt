import { PageIconMark } from './PageIconMark';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, FileText, RotateCcw, Search, Table2, Trash2, X } from 'lucide-react';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import * as api from '../lib/api';
import type { TrashItem, TrashPreview } from '../lib/api';
import { isParseError, parseContent } from '../lib/editor/serialization';
import { databaseSourceRestored } from '../lib/linkedDatabasePages';
import { useWorkspaces } from '../workspaces';
import { ReadOnlyBlocks } from './PublishedPage';
import { DatabaseSnapshot } from './database/DatabaseSurface';
import { WorkspaceNavigationButton } from './WorkspaceNavigation';
import './trash.css';

interface Props {
  onRestored: () => Promise<void>;
}

interface Filters {
  query: string;
  parent: string;
  teamspace: string;
  editor?: string;
}

type TrashAction = { kind: 'restore' | 'delete'; item: TrashItem; invoker: HTMLButtonElement };
type LoadResult<T> = { state: 'ready'; value: T } | { state: 'error' } | { state: 'loading' };
const pageSize = 20;

function readFilters(params: URLSearchParams): Filters {
  return {
    query: params.get('q') ?? '',
    parent: params.get('parent') ?? '',
    teamspace: params.get('teamspace') ?? '',
    editor: params.get('editor') ?? undefined,
  };
}

function trashPath({ query, parent, teamspace, editor }: Filters, previewId?: string) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (parent) params.set('parent', parent);
  if (teamspace) params.set('teamspace', teamspace);
  if (editor !== undefined) params.set('editor', editor);
  if (previewId) params.set('preview', previewId);
  const search = params.toString();
  return search ? '/trash?' + search : '/trash';
}

function fold(value: string, locale: string) {
  return value.normalize('NFKC').toLocaleLowerCase(locale).trim();
}

function matchItems(items: TrashItem[], filters: Filters, locale: string, untitled: string) {
  const query = fold(filters.query, locale);
  const words = query ? query.split(/\s+/u) : [];
  const matches = items.flatMap((item) => {
    if (filters.parent && !item.parentPath?.some(({ id }) => id === filters.parent)) return [];
    if (filters.teamspace && item.teamspace?.id !== filters.teamspace) return [];
    if (filters.editor && item.lastEditor?.id !== filters.editor) return [];
    const title = fold(item.title || untitled, locale);
    if (!words.every((word) => title.includes(word))) return [];
    return [{ item, rank: query && title === query ? 2 : query && title.startsWith(query) ? 1 : 0 }];
  });
  return matches.sort((a, b) => b.rank - a.rank ||
    (b.item.updatedAt ?? b.item.deletedAt) - (a.item.updatedAt ?? a.item.deletedAt) ||
    b.item.deletedAt - a.item.deletedAt).map(({ item }) => item);
}

function useTrashRead<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [reload, setReload] = useState(0);
  const [saved, setSaved] = useState<{ load: typeof load; reload: number; result: LoadResult<T> }>();
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setSaved({ load, reload, result: { state: 'ready', value } });
      },
      () => {
        if (!controller.signal.aborted) setSaved({ load, reload, result: { state: 'error' } });
      },
    );
    return () => controller.abort();
  }, [load, reload]);
  const state: LoadResult<T> = saved?.load === load && saved.reload === reload ? saved.result : { state: 'loading' };
  return { state, retry: () => setReload((version) => version + 1) };
}

function EntryIcon({ item }: { item: TrashItem }) {
  return <span className="trash-entry-icon" aria-hidden="true">{item.icon ? <PageIconMark icon={item.icon} /> :
    (item.type === 'database' ? <Table2 size={17} /> : <FileText size={17} />)}</span>;
}

interface EntryActionsProps {
  item: TrashItem;
  busy: boolean;
  labeled?: boolean;
  onAction: (action: TrashAction) => void;
}

function EntryActions({ item, busy, labeled, onAction }: EntryActionsProps) {
  const { t } = useI18n();
  const action = (kind: TrashAction['kind']) => (event: MouseEvent<HTMLButtonElement>) =>
    onAction({ kind, item, invoker: event.currentTarget });
  return (
    <div className="trash-entry-actions">
      <button type="button" data-trash-restore="" className="trash-action" disabled={busy}
        aria-label={t('trash.restore')} title={t('trash.restore')} onClick={action('restore')}>
        <RotateCcw size={16} aria-hidden="true" />
        {labeled && t('trash.restore')}
      </button>
      <button type="button" data-trash-delete="" className="trash-action trash-danger" disabled={busy}
        aria-label={t('trash.deletePermanent')} title={t('trash.deletePermanent')} onClick={action('delete')}>
        <Trash2 size={16} aria-hidden="true" />
        {labeled && t('trash.deletePermanent')}
      </button>
    </div>
  );
}

function TrashReadState({ failed, retry }: { failed: boolean; retry: () => void }) {
  const { t } = useI18n();
  return failed
    ? <div className="trash-message" role="alert"><p>{t('trash.loadError')}</p>
      <button type="button" className="trash-action" onClick={retry}>{t('trash.retry')}</button></div>
    : <p className="trash-message" role="status">{t('common.loading')}</p>;
}

function TrashExpiration({ expiresAt }: { expiresAt: number }) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  const minutes = Math.ceil((expiresAt - now) / 60_000);
  const unit = minutes > 1440 ? 'day' : minutes > 60 ? 'hour' : 'minute';
  const count = Math.ceil(minutes / { day: 1440, hour: 60, minute: 1 }[unit]);
  const duration = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(count);
  const exact = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  return <time data-trash-expiration="" dateTime={date.toISOString()} title={t('trash.expiresAt', { date: exact })}>
    {minutes > 0 ? t('trash.expiresIn', { duration }) : t('trash.expiring')}
  </time>;
}

function TrashList({ workspaceId, filters: initial, onAction, busy, deleted, popup }: {
  workspaceId: string;
  filters: Filters;
  onAction: EntryActionsProps['onAction'];
  busy: boolean;
  deleted: ReadonlySet<string>;
  popup: boolean;
}) {
  const { t, locale } = useI18n();
  const { user } = useAppContext();
  const [filters, setFilters] = useState(initial);
  const [limit, setLimit] = useState(pageSize);
  const more = useRef<HTMLButtonElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const load = useCallback((signal: AbortSignal) => api.fetchTrash(workspaceId, signal), [workspaceId]);
  const { state, retry } = useTrashRead(load);
  const defaultEditor = user && state.state === 'ready' && state.value.items.some((item) => item.lastEditor?.id === user.id)
    ? user.id : '';
  const selection = { ...filters, editor: filters.editor ?? defaultEditor };
  const items = state.state === 'ready' ? state.value.items.filter(({ trashId }) => !deleted.has(trashId)) : [];
  const matches = matchItems(items, selection, locale, t('common.untitled'));
  const hasMore = matches.length > limit;

  useEffect(() => {
    const node = more.current;
    if (!node || !hasMore || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(({ isIntersecting }) => isIntersecting)) {
        observer.disconnect();
        setLimit((count) => count + pageSize);
      }
    }, { root: popup ? results.current : null, rootMargin: '80px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, limit, popup]);

  const set = (key: keyof Filters, value: string) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setLimit(pageSize);
  };
  const parents = new Map<string, string>();
  const teamspaces = new Map<string, string>();
  const editors = new Map<string, string>();
  for (const item of items) {
    item.parentPath?.forEach(({ id, title }) => parents.set(id, title || t('common.untitled')));
    if (item.teamspace) teamspaces.set(item.teamspace.id, item.teamspace.name);
    if (item.lastEditor) editors.set(item.lastEditor.id, item.lastEditor.name);
  }
  const filter = (kind: 'editor' | 'parent' | 'teamspace', label: string, options: Map<string, string>) =>
    (options.size > 0 || selection[kind]) && (
      <label className="trash-filter">
        <span>{label}</span>
        <select data-trash-filter={kind} value={selection[kind]}
          onChange={(event) => set(kind, event.target.value)}>
          <option value="">{t('trash.filterAll')}</option>
          {!options.has(selection[kind]) && selection[kind] && <option value={selection[kind]}>{t('trash.filterUnavailable')}</option>}
          {[...options].sort((a, b) => a[1].localeCompare(b[1], locale)).map(([id, name]) =>
            <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    );

  return (
    <>
      <div className="trash-toolbar">
        <div className="trash-search-wrap">
          <Search size={17} aria-hidden="true" />
          <input ref={input} type="text" role="searchbox" inputMode="search" data-trash-search="" aria-label={t('trash.search')}
            placeholder={t('trash.search')} value={filters.query}
            autoFocus={popup && window.matchMedia('(min-width: 801px)').matches}
            onChange={(event) => set('query', event.target.value)} />
          {filters.query && <button type="button" className="trash-icon-button" aria-label={t('trash.clearSearch')}
            onClick={() => { set('query', ''); input.current?.focus(); }}>
            <X size={15} aria-hidden="true" />
          </button>}
        </div>
        <div className="trash-filters">
          {filter('editor', t('trash.filterEditor'), editors)}
          {filter('parent', t('trash.filterParent'), parents)}
          {filter('teamspace', t('trash.filterTeamspace'), teamspaces)}
        </div>
      </div>
      <div className="trash-results" ref={results} aria-busy={state.state === 'loading'}>
        {state.state !== 'ready' ? <TrashReadState failed={state.state === 'error'} retry={retry} />
          : matches.length === 0 ? <p className="trash-message" role="status">
            {t(items.length || Object.values(selection).some(Boolean) ? 'trash.noResults' : 'trash.empty')}
          </p> : (
            <ul className="trash-list">
              {matches.slice(0, limit).map((item) => (
                <li className="trash-item" data-trash-id={item.trashId} key={item.trashId}>
                  <Link className="trash-entry" data-trash-open="" to={trashPath(selection, item.trashId)}>
                    <EntryIcon item={item} />
                    <span className="trash-entry-details">
                      <span className="trash-entry-title">{item.title || t('common.untitled')}</span>
                      {!!item.parentPath?.length && <span className="trash-entry-path">
                        {item.parentPath.map(({ title }) => title || t('common.untitled')).join(' / ')}
                      </span>}
                    </span>
                  </Link>
                  <EntryActions item={item} busy={busy} onAction={onAction} />
                </li>
              ))}
            </ul>
          )}
        {hasMore && <button type="button" className="trash-action trash-more" ref={more}
          onClick={() => setLimit((count) => count + pageSize)}>{t('trash.more')}</button>}
      </div>
    </>
  );
}

function TrashPreviewPage({ workspaceId, id, backTo, busy, onAction }: {
  workspaceId: string;
  id: string;
  backTo: string;
  busy: boolean;
  onAction: EntryActionsProps['onAction'];
}) {
  const { t, locale } = useI18n();
  const load = useCallback((signal: AbortSignal) => api.fetchTrashPreview(id, workspaceId, signal), [id, workspaceId]);
  const { state, retry } = useTrashRead<TrashPreview>(load);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (state.state === 'ready') heading.current?.focus({ preventScroll: true });
  }, [id, state.state]);

  const pane = state.state === 'ready' ? state.value : undefined;
  const snapshot = pane?.preview;
  const blocks = useMemo(() => snapshot?.type === 'doc' ? parseContent(snapshot.content) : undefined, [snapshot]);
  const documentBlocks = blocks && !isParseError(blocks) ? blocks : undefined;
  const title = pane?.item.title || t('common.untitled');
  const deletedDate = pane && Number.isFinite(new Date(pane.item.deletedAt).getTime())
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(pane.item.deletedAt) : undefined;
  return (
    <section className="trash-preview-page" data-trash-preview={pane?.preview.type || ''} aria-busy={state.state === 'loading'}>
      <header className="document-topbar trash-preview-topbar">
        <WorkspaceNavigationButton />
        <Link className="trash-back" to={backTo}><ArrowLeft size={17} aria-hidden="true" />{t('trash.title')}</Link>
      </header>
      {pane ? (
        <>
          <div className="trash-preview-banner">
            <div><strong>{t('trash.readOnly')}</strong>
              {deletedDate && <span>{deletedDate}</span>}
              <TrashExpiration key={pane.item.expiresAt} expiresAt={pane.item.expiresAt} />
            </div>
            <EntryActions item={pane.item} busy={busy} onAction={onAction} labeled />
          </div>
          <div className={pane.preview.type === 'database' ? 'trash-preview-body trash-preview-database' : 'trash-preview-body page'}>
            <h1 className="page-title" tabIndex={-1} ref={heading}><EntryIcon item={pane.item} />{title}</h1>
            {pane.preview.type === 'database' ? <DatabaseSnapshot snapshot={pane.preview.data} />
              : documentBlocks?.length ? <ReadOnlyBlocks blocks={documentBlocks} />
              : documentBlocks ? <p className="trash-message">{t('trash.previewEmpty')}</p>
              : <p className="trash-message">{t(pane.preview.type === 'unavailable' && pane.preview.reason === 'protected'
                ? 'trash.previewProtected' : 'trash.previewUnavailable')}</p>}
          </div>
        </>
      ) : <TrashReadState failed={state.state === 'error'} retry={retry} />}
    </section>
  );
}

function TrashConfirmation({ action, pending, error, onClose, onConfirm }: {
  action: TrashAction;
  pending: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const deleting = action.kind === 'delete';
  const title = action.item.title || t('common.untitled');
  const description = deleting ? 'trash.deleteConfirm'
    : action.item.restorePlacement === 'personal' ? 'trash.restorePrivateConfirm' : 'trash.restoreRootConfirm';
  useLayoutEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => { if (current?.open) current.close(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} className="database-page-action-dialog trash-confirm" data-trash-confirm=""
      aria-labelledby={id} aria-busy={pending || undefined}
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget && !pending) onClose(); }}>
      <h2 id={id}>{t(deleting ? 'trash.deletePermanent' : 'trash.restore')}</h2>
      <p>{t(description, { title })}</p>
      {error && <p className="database-page-action-error" role="alert">{error}</p>}
      <footer>
        <button type="button" autoFocus onClick={onClose} disabled={pending}>{t('common.cancel')}</button>
        <button type="button" className={deleting ? 'trash-danger' : undefined}
          data-trash-confirm-delete={deleting || undefined} onClick={onConfirm} disabled={pending}>
          {t(deleting ? 'trash.deletePermanent' : 'trash.restore')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}

function TrashWorkspace({ workspaceId, onRestored, popup, previewId, filters }: Props & {
  workspaceId: string;
  popup?: boolean;
  previewId?: string;
  filters: Filters;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState<TrashAction>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState(false);
  const mutation = useRef(false);
  const alive = useRef(false);
  const backTo = trashPath(filters);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const run = async ({ item, kind }: TrashAction) => {
    if (mutation.current || api.getWorkspaceId() !== workspaceId) return;
    mutation.current = true;
    setPending(true);
    setError(undefined);
    setNotice(false);
    const current = () => alive.current && api.getWorkspaceId() === workspaceId;
    try {
      if (kind === 'restore') {
        const { page, sourceView } = await api.restoreTrash(item.trashId, workspaceId);
        if (!current()) return;
        void onRestored().catch(() => {});
        setConfirm(undefined);
        if (sourceView) window.dispatchEvent(new CustomEvent(databaseSourceRestored, { detail: sourceView.databaseId }));
        navigate(sourceView ? `/${encodeURIComponent(sourceView.databaseId)}?view=${encodeURIComponent(sourceView.viewId)}`
          : '/' + encodeURIComponent(page.id), { replace: !!previewId });
      } else {
        await api.permanentDeleteTrash(item.trashId, workspaceId);
        if (!current()) return;
        setConfirm(undefined);
        if (previewId) navigate(backTo, { replace: true });
        else {
          setDeleted((current) => new Set([...current, item.trashId]));
          setNotice(true);
        }
      }
    } catch (cause) {
      if (current()) setError(cause instanceof api.ApiError ? cause.message : t('trash.actionError'));
    } finally {
      mutation.current = false;
      if (current()) setPending(false);
    }
  };

  const onAction = (action: TrashAction) => {
    if (mutation.current) return;
    setNotice(false);
    setError(undefined);
    if (action.kind === 'delete' || action.item.restorePlacement) setConfirm(action);
    else void run(action);
  };
  const closeConfirm = () => {
    if (mutation.current) return;
    const button = confirm?.invoker;
    setConfirm(undefined);
    setError(undefined);
    requestAnimationFrame(() => button?.focus({ preventScroll: true }));
  };

  return (
    <>
      {previewId ? <TrashPreviewPage workspaceId={workspaceId} id={previewId} backTo={backTo} busy={pending} onAction={onAction} />
        : <TrashList workspaceId={workspaceId} filters={filters} onAction={onAction} busy={pending} deleted={deleted} popup={!!popup} />}
      {error && !confirm && <p className="trash-feedback trash-danger" role="alert">{error}</p>}
      {notice && <p className="trash-feedback" role="status">{t('trash.deleted')}</p>}
      {confirm && <TrashConfirmation action={confirm} pending={pending} error={error}
        onClose={closeConfirm} onConfirm={() => void run(confirm)} />}
    </>
  );
}

export function TrashView({ onRestored }: Props) {
  const { t } = useI18n();
  const { active } = useWorkspaces();
  const [params] = useSearchParams();
  const previewId = params.get('preview') || undefined;
  return previewId ? (
    <TrashWorkspace key={JSON.stringify([active.id, previewId])} workspaceId={active.id}
      onRestored={onRestored} filters={readFilters(params)} previewId={previewId} />
  ) : (
    <section className="page trash-page">
      <h1 className="page-title">{t('trash.title')}</h1>
      <TrashWorkspace key={active.id} workspaceId={active.id} onRestored={onRestored} filters={readFilters(params)} />
    </section>
  );
}

export function TrashPopup({ onRestored, anchor, onClose }: Props & { anchor: DOMRect; onClose: () => void }) {
  const { t } = useI18n();
  const { active } = useWorkspaces();
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useLayoutEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => { if (current?.open) current.close(); };
  }, []);
  const style = { '--trash-anchor-left': anchor.right + 'px', '--trash-anchor-top': anchor.top + 'px' } as CSSProperties;
  return createPortal(
    <dialog ref={dialog} className="trash-popup" data-trash-popup="" aria-labelledby={label} style={style}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
      }}>
      <div className="trash-popup-heading">
        <h2 id={label}>{t('trash.title')}</h2>
        <button type="button" className="trash-icon-button" aria-label={t('trash.close')} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <TrashWorkspace key={active.id} workspaceId={active.id} onRestored={onRestored} popup filters={readFilters(new URLSearchParams())} />
    </dialog>,
    document.body,
  );
}
