import { createContext, useContext, useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, Check, ChevronLeft, ChevronRight, Circle, Inbox as InboxIcon, Menu, MoreHorizontal, Pin, PinOff, X } from 'lucide-react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  ApiError, decideInboxAccessRequest, fetchInbox, fetchWorkspaceUpdates, updateInboxBatch, updateInboxItem,
  type InboxBulkAction, type InboxItem, type InboxKind, type InboxResult, type InboxStatus, type InboxUpdate,
  type InboxRequestDecision, type InboxRequestPermission, type InboxRequestStatus,
  type WorkspaceUpdate, type WorkspaceUpdatesResult,
} from '../lib/api';
import { useI18n } from '../i18n';
import { useWorkspaces } from '../workspaces';
import { InboxPageSection } from './InboxPageSection';
import './inbox.css';

type InboxViewStatus = InboxStatus | 'workspace';
const statuses = ['active', 'unread', 'archived', 'workspace'] as const;
const kinds = ['all', 'discussion', 'mention', 'access'] as const;
const EMPTY_PENDING = new Set<string | null>();
const requestPermissions = ['view', 'comment', 'edit'] as const;
type AccessRequestItem = Extract<InboxItem, { kind: 'pageAccessRequest' }>;

interface InboxView {
  status: InboxViewStatus;
  kind: InboxKind;
  cursor?: string;
  previousCursors: string[];
}

interface InboxContextValue {
  status: InboxViewStatus;
  kind: InboxKind;
  cursor?: string;
  previousCursors: string[];
  docked: boolean;
  paneOpen: boolean;
  pinned: boolean;
  canDock: boolean;
  hasPaneMode: boolean;
  unreadCount: number;
  data?: InboxResult;
  workspaceData?: WorkspaceUpdatesResult;
  error?: string;
  pending: ReadonlySet<string | null>;
  canBulk: boolean;
  bulkResult?: number;
  rememberFilter: (filter: { status?: InboxViewStatus; kind?: InboxKind }) => void;
  changePaneView: (view: InboxView) => void;
  toggleDock: () => void;
  openPane: () => void;
  closePane: (restoreFocus?: boolean) => void;
  refresh: () => void;
  update: (id: string, patch: InboxUpdate) => Promise<void>;
  updateBatch: (action: InboxBulkAction) => Promise<void>;
  decideRequest: (item: AccessRequestItem, decision: InboxRequestDecision) => Promise<void>;
}

const InboxContext = createContext<InboxContextValue | undefined>(undefined);
const INBOX_DOCK_QUERY = '(min-width: 1100px)';
const INBOX_PANE_ID = 'quilt-inbox-pane';

function subscribeToPaneWidth(onChange: () => void) {
  const media = window.matchMedia(INBOX_DOCK_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function paneFits() {
  return window.matchMedia(INBOX_DOCK_QUERY).matches;
}

function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function inboxPath(status: InboxViewStatus, kind: InboxKind, cursor?: string) {
  const params = new URLSearchParams({ status });
  if (status !== 'workspace') params.set('kind', kind);
  if (cursor) params.set('cursor', cursor);
  return `/inbox?${params}`;
}

function savedInboxFilter<T extends string>(key: string, values: readonly T[], fallback: T): T {
  try {
    const saved = localStorage.getItem(key);
    return values.find((entry) => entry === saved) ?? fallback;
  } catch {
    return fallback;
  }
}

export function InboxProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const { active } = useWorkspaces();
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const inInbox = location.pathname === '/inbox' || location.pathname === '/inbox/';
  const contentLocation = useRef('/');
  useEffect(() => {
    if (!inInbox) contentLocation.current = `${location.pathname}${location.search}${location.hash}`;
  }, [inInbox, location.pathname, location.search, location.hash]);
  const params = new URLSearchParams(location.search);
  const workspaceId = active.id;
  const scope = JSON.stringify([userId, workspaceId]);
  const kindKey = `quilt.inbox.kind:${scope}`;
  const statusKey = `quilt.inbox.status:${scope}`;
  const pinKey = `quilt.inbox.pinned:${scope}`;
  const paneOpenKey = `quilt.inbox.paneOpen:${scope}`;
  const canDock = useSyncExternalStore(subscribeToPaneWidth, paneFits);
  const [pinPreference, setPinPreference] = useState<{ scope: string; pinned: boolean }>();
  const [paneView, setPaneView] = useState<{ scope: string; view: InboxView }>();
  const [paneVisibility, setPaneVisibility] = useState<{ scope: string; open: boolean; locationKey: string }>();
  const paneMode = pinPreference?.scope === scope
    ? (pinPreference.pinned ? 'on' : 'off') : savedInboxFilter(pinKey, ['on', 'off', 'unset'], 'unset');
  const pinned = paneMode === 'on';
  const opened = paneVisibility?.scope === scope
    ? paneVisibility.open && (pinned || paneVisibility.locationKey === location.key)
    : pinned && savedInboxFilter(paneOpenKey, ['open', 'closed'], 'open') === 'open';
  const paneOpen = canDock && !inInbox && opened;
  const docked = paneOpen && pinned;
  const showFeed = inInbox || paneOpen;
  const selectedPaneView = paneView?.scope === scope ? paneView.view : undefined;
  const requestedKind = kinds.find((entry) => entry === params.get('kind'));
  const requestedStatus = statuses.find((entry) => entry === params.get('status'));
  const kind = showFeed
    ? (inInbox ? requestedKind : selectedPaneView?.kind) ?? savedInboxFilter(kindKey, kinds, 'all')
    : 'all';
  const status = showFeed
    ? (inInbox ? requestedStatus : selectedPaneView?.status) ?? savedInboxFilter(statusKey, statuses, 'active')
    : 'unread';
  const cursor = inInbox ? params.get('cursor') ?? undefined : paneOpen ? selectedPaneView?.cursor : undefined;
  const navigation = location.state?.inboxCursors;
  const previousCursors: string[] = inInbox
    ? (Array.isArray(navigation) && navigation.every((entry) => typeof entry === 'string') ? navigation : [])
    : selectedPaneView?.previousCursors ?? [];
  const filterKey = JSON.stringify([scope, status, kind]);
  const key = JSON.stringify([filterKey, cursor, showFeed]);
  const [result, setResult] = useState<{
    key: string;
    data?: InboxResult;
    workspaceData?: WorkspaceUpdatesResult;
    asOf?: string | null;
    error?: string;
  }>();
  const [badge, setBadge] = useState<{ scope: string; count: number }>();
  const [epoch, setEpoch] = useState(0);
  const [pending, setPending] = useState<{ scope: string; ids: ReadonlySet<string | null> }>();
  const [updateError, setUpdateError] = useState<{ scope: string; message: string }>();
  const [bulkResult, setBulkResult] = useState<{ filterKey: string; updated: number }>();
  const currentRead = useRef<AbortController>(undefined);
  const writes = useRef(new Map<string, AbortController>());
  const firstPage = useRef<{ filterKey: string; asOf: string | null }>(undefined);

  const rememberFilter = ({ status: selectedStatus, kind: selectedKind }: { status?: InboxViewStatus; kind?: InboxKind }) => {
    try {
      if (selectedKind) localStorage.setItem(kindKey, selectedKind);
      if (selectedStatus) localStorage.setItem(statusKey, selectedStatus);
    } catch {
      // The query still keeps the selected filter when storage is unavailable.
    }
  };
  const changePaneView = (view: InboxView) => {
    rememberFilter(view);
    setPaneView({ scope, view });
  };
  const showPane = (open: boolean) => {
    setPaneVisibility({ scope, open, locationKey: location.key });
    try {
      localStorage.setItem(paneOpenKey, open ? 'open' : 'closed');
    } catch {
      // The pane still works while storage is unavailable.
    }
  };
  const focusPane = () => window.requestAnimationFrame(() => document.getElementById(INBOX_PANE_ID)?.focus());
  const openPane = () => {
    showPane(true);
    focusPane();
  };
  const closePane = (restoreFocus = false) => {
    showPane(false);
    if (restoreFocus)
      window.requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-inbox-nav]')?.focus());
  };
  const toggleDock = () => {
    if (!canDock) return;
    const next = !pinned;
    setPinPreference({ scope, pinned: next });
    try {
      localStorage.setItem(pinKey, next ? 'on' : 'off');
    } catch {
      // The pane still works while storage is unavailable.
    }
    if (next || paneOpen) showPane(true);
    if (next && inInbox) {
      changePaneView({ status, kind, cursor, previousCursors });
      navigate(contentLocation.current, { replace: true });
      focusPane();
    }
  };

  useEffect(() => {
    const mutations = writes.current;
    return () => {
      for (const controller of mutations.values()) controller.abort();
      mutations.clear();
    };
  }, [scope]);

  useEffect(() => {
    const controller = new AbortController();
    currentRead.current = controller;
    let loading = false;
    const load = async () => {
      if (controller.signal.aborted || loading) return;
      loading = true;
      try {
        if (status === 'workspace') {
          const workspaceData = await fetchWorkspaceUpdates(workspaceId, cursor, controller.signal);
          if (!controller.signal.aborted) {
            setResult({ key, workspaceData });
            setBadge({ scope, count: workspaceData.unreadCount });
          }
          return;
        }
        const data = await fetchInbox(workspaceId, {
          status, kind: showFeed ? kind : undefined, cursor, summary: !showFeed, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (showFeed && data.asOf !== undefined && (!cursor || firstPage.current?.filterKey !== filterKey))
          firstPage.current = { filterKey, asOf: data.asOf };
        const asOf = firstPage.current?.filterKey === filterKey ? firstPage.current.asOf : undefined;
        setResult({ key, data, asOf });
        setBadge({ scope, count: data.unreadCount });
      } catch {
        if (controller.signal.aborted) return;
        setResult({ key, error: t(status === 'workspace' ? 'inbox.workspace.loadFailed' : 'inbox.loadFailed') });
        if (status !== 'workspace') setBadge({ scope, count: 0 });
      } finally {
        loading = false;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    void load();
    const timer = window.setInterval(onVisible, showFeed ? 12000 : 30000);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [workspaceId, scope, status, kind, cursor, filterKey, key, showFeed, epoch, t]);

  const reload = () => {
    currentRead.current?.abort();
    setEpoch((value) => value + 1);
  };
  const refresh = () => {
    firstPage.current = undefined;
    setUpdateError(undefined);
    reload();
  };
  const mutate = async <T,>(
    id: string | null,
    perform: (signal: AbortSignal) => Promise<T>,
    accessRequest = false,
  ) => {
    const request = JSON.stringify([scope, id]);
    const bulkRequest = JSON.stringify([scope, null]);
    if (id === null ? writes.current.size > 0 : writes.current.has(request) || writes.current.has(bulkRequest))
      return;
    const controller = new AbortController();
    writes.current.set(request, controller);
    setUpdateError(undefined);
    setBulkResult(undefined);
    setPending((current) => ({
      scope,
      ids: new Set([...(current?.scope === scope ? current.ids : []), id]),
    }));
    try {
      const response = await perform(controller.signal);
      if (!controller.signal.aborted) {
        if (id === null) firstPage.current = undefined;
        reload();
        return response;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (id === null && error instanceof ApiError && error.status === 409) {
          firstPage.current = undefined;
          setUpdateError({ scope, message: t('inbox.bulkChanged') });
          reload();
        } else if (accessRequest && error instanceof ApiError && (error.status === 409 || error.status === 404)) {
          setUpdateError({ scope, message: t('inbox.request.changed') });
          reload();
        } else {
          setUpdateError({ scope, message: t('inbox.updateFailed') });
        }
      }
    } finally {
      if (writes.current.get(request) === controller) {
        writes.current.delete(request);
        setPending((current) => {
          if (current?.scope !== scope) return current;
          const ids = new Set(current.ids);
          ids.delete(id);
          return { scope, ids };
        });
      }
    }
  };

  const current = result?.key === key ? result : undefined;
  const update = async (id: string, patch: InboxUpdate) => {
    await mutate(id, (signal) => updateInboxItem(workspaceId, id, patch, signal));
  };
  const updateBatch = async (action: InboxBulkAction) => {
    if (status === 'archived' || status === 'workspace' || current?.asOf === undefined) return;
    const asOf = current.asOf;
    const response = await mutate(null, (signal) => updateInboxBatch(workspaceId, { action, kind, status, asOf }, signal));
    if (response) setBulkResult({ filterKey, updated: response.updated });
  };
  const decideRequest = async (item: AccessRequestItem, decision: InboxRequestDecision) => {
    const result = await mutate(
      item.id,
      (signal) => decideInboxAccessRequest(workspaceId, item.requestId, decision, signal),
      true,
    );
    if (!result) return;
    setResult((previous) => {
      if (previous?.key !== key || !previous.data) return previous;
      const items = previous.data.items.map((notice) =>
        notice.kind === 'pageAccessRequest' && notice.requestId === item.requestId
          ? { ...notice, requestStatus: result.status }
          : notice);
      return { ...previous, data: { ...previous.data, items } };
    });
    window.dispatchEvent(new Event('quilt:page-permissions'));
  };
  return (
    <InboxContext.Provider value={{
      status, kind, cursor, previousCursors, docked, paneOpen, pinned, canDock, hasPaneMode: paneMode !== 'unset', data: current?.data,
      workspaceData: current?.workspaceData,
      rememberFilter, changePaneView, toggleDock, openPane, closePane, refresh, update, updateBatch, decideRequest,
      canBulk: status !== 'archived' && status !== 'workspace' && current?.asOf !== undefined,
      bulkResult: bulkResult?.filterKey === filterKey ? bulkResult.updated : undefined,
      error: current?.error ?? (status !== 'workspace' && updateError?.scope === scope ? updateError.message : undefined),
      pending: pending?.scope === scope ? pending.ids : EMPTY_PENDING,
      unreadCount: badge?.scope === scope ? badge.count : 0,
    }}>
      {children}
    </InboxContext.Provider>
  );
}

export function InboxNav() {
  const inbox = useContext(InboxContext);
  const { t } = useI18n();
  const { pathname } = useLocation();
  if (!inbox) return null;
  const { unreadCount, paneOpen, hasPaneMode, canDock, openPane, closePane } = inbox;
  const opensPane = canDock && hasPaneMode && pathname !== '/inbox' && pathname !== '/inbox/';
  return (
    <NavLink
      to="/inbox"
      end
      className="sidebar-action-btn inbox-nav"
      data-inbox-nav=""
      aria-controls={paneOpen ? INBOX_PANE_ID : undefined}
      aria-expanded={opensPane ? paneOpen : undefined}
      onClick={(event) => {
        if (!opensPane || !isPlainClick(event)) return;
        event.preventDefault();
        if (paneOpen) closePane();
        else openPane();
      }}
      aria-description={unreadCount > 0 ? t('inbox.unreadCount', { count: unreadCount }) : undefined}
    >
      <InboxIcon size={16} aria-hidden="true" />
      <span>{t('inbox.title')}</span>
      {unreadCount > 0 && (
        <span className="inbox-nav-count" data-inbox-unread-count="" aria-hidden="true">
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      )}
    </NavLink>
  );
}

function groupItems(items: readonly InboxItem[]) {
  const pages = new Map<string, { title: string; threads: Map<string | null, InboxItem[]> }>();
  for (const item of items) {
    let page = pages.get(item.pageId);
    if (!page) {
      page = { title: item.pageTitle, threads: new Map() };
      pages.set(item.pageId, page);
    }
    const rootId = item.rootId;
    const thread = page.threads.get(rootId);
    if (thread) thread.push(item);
    else page.threads.set(rootId, [item]);
  }
  return pages;
}

function AccessRequestActions({ status, requestedPermission, disabled, onDecision }: {
  status: InboxRequestStatus;
  requestedPermission?: 'edit';
  disabled: boolean;
  onDecision: (decision: InboxRequestDecision) => void;
}) {
  const { t } = useI18n();
  const [permission, setPermission] = useState<InboxRequestPermission>('view');
  return (
    <div
      className="inbox-request-actions"
      data-inbox-request-status={status}
      data-inbox-requested-permission={requestedPermission}
    >
      {status === 'pending' ? (
        <>
          {!requestedPermission && (
            <select
              data-inbox-request-role=""
              aria-label={t('inbox.request.permission')}
              value={permission}
              disabled={disabled}
              onChange={(event) => setPermission(event.currentTarget.value as InboxRequestPermission)}
            >
              {requestPermissions.map((role) => <option key={role} value={role}>{t(`sharing.${role}`)}</option>)}
            </select>
          )}
          <button
            type="button"
            className="inbox-request-approve"
            data-inbox-request-approve=""
            disabled={disabled}
            onClick={() => onDecision({ decision: 'approve', permission: requestedPermission ?? permission })}
          >{t(requestedPermission ? 'inbox.request.approveEdit' : 'inbox.request.approve')}</button>
          <button
            type="button"
            data-inbox-request-decline=""
            disabled={disabled}
            onClick={() => onDecision({ decision: 'decline' })}
          >{t('inbox.request.decline')}</button>
        </>
      ) : <span role="status">{t(`inbox.request.${status}`)}</span>}
    </div>
  );
}

export function InboxPane() {
  const inbox = useContext(InboxContext);
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const isPeek = !!inbox?.paneOpen && !inbox.docked;
  const dismissPeek = useEffectEvent((restoreFocus: boolean) => inbox?.closePane(restoreFocus));
  useEffect(() => {
    if (!isPeek) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && !panel.current?.contains(target) && !target.closest('[data-inbox-nav]'))
        dismissPeek(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || panel.current?.querySelector(':popover-open')) return;
      event.preventDefault();
      dismissPeek(true);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [isPeek]);
  if (!inbox?.paneOpen) return null;
  return (
    <aside
      id={INBOX_PANE_ID}
      ref={panel}
      className={`inbox-pane${isPeek ? ' inbox-pane--peek' : ''}`}
      aria-label={t('inbox.title')}
      tabIndex={-1}
      data-inbox-docked={inbox.docked ? '' : undefined}
      data-inbox-peek={isPeek ? '' : undefined}
    >
      <InboxPage pane />
    </aside>
  );
}

function WorkspaceUpdatesFeed({ items }: { items: readonly WorkspaceUpdate[] }) {
  const { t, locale } = useI18n();
  const days = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: 'numeric' });
  const groups = new Map<string, WorkspaceUpdate[]>();
  for (const item of items) {
    const date = new Date(item.createdAt);
    const day = Number.isFinite(date.getTime()) ? days.format(date) : '';
    const group = groups.get(day);
    if (group) group.push(item);
    else groups.set(day, [item]);
  }
  return Array.from(groups, ([day, updates]) => (
    <section className="inbox-group" key={day}>
      {day && <h2>{day}</h2>}
      <ul className="inbox-thread">
        {updates.map((item) => {
          const pagePath = `/${encodeURIComponent(item.pageId)}`;
          const date = new Date(item.createdAt);
          return (
            <li
              className="inbox-item inbox-workspace-update"
              key={item.id}
              data-workspace-update={item.id}
              data-workspace-update-kind={item.kind}
            >
              <Link
                className="inbox-item-link inbox-workspace-update-link"
                data-workspace-update-open=""
                to={item.commentId ? `${pagePath}?comment=${encodeURIComponent(item.commentId)}` : pagePath}
              >
                <span className="inbox-item-summary">
                  <strong>{item.authorName || t('comments.anonymous')}</strong>
                  <span>{t(`inbox.workspace.kind.${item.kind}`)}</span>
                </span>
                <span className="inbox-item-text">{item.pageTitle || t('common.untitled')}</span>
              </Link>
              {Number.isFinite(date.getTime()) && (
                <time className="inbox-workspace-update-time" dateTime={date.toISOString()}>{time.format(date)}</time>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  ));
}

export function InboxPage({ pane = false }: { pane?: boolean }) {
  const inbox = useContext(InboxContext);
  const { t, locale } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [navEntry, setNavEntry] = useState<string>();
  const navOpen = !pane && navEntry === location.key;
  const navButton = useRef<HTMLButtonElement>(null);
  const bulkTrigger = useRef<HTMLButtonElement>(null);
  const bulkPopover = useRef<HTMLDivElement>(null);
  const bulkId = useId();
  useEffect(() => {
    if (!navOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      event.preventDefault();
      setNavEntry(undefined);
      navButton.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [navOpen]);
  if (!inbox) return null;
  const {
    status, kind, cursor, previousCursors, data, workspaceData, error, pending, canBulk, bulkResult, canDock, pinned,
    rememberFilter, changePaneView, toggleDock, closePane, refresh, update, updateBatch, decideRequest,
  } = inbox;
  const bulkActions: InboxBulkAction[] = status === 'unread'
    ? ['archiveAll', 'markAllRead'] : ['archiveRead', 'archiveAll', 'markAllRead'];
  const isWorkspace = status === 'workspace';
  const listing = isWorkspace ? workspaceData : data;
  const nextCursor = listing?.nextCursor;
  const chooseStatus = (event: MouseEvent, next: InboxViewStatus) => {
    if (!isPlainClick(event)) return;
    if (pane) {
      event.preventDefault();
      changePaneView({ status: next, kind, previousCursors: [] });
    } else {
      rememberFilter({ status: next });
    }
  };
  const chooseCursor = (event: MouseEvent, next: string | undefined, trail: string[]) => {
    if (!pane || !isPlainClick(event)) return;
    event.preventDefault();
    changePaneView({ status, kind, cursor: next, previousCursors: trail });
  };
  const dockLabel = t(pinned ? 'inbox.unpin' : 'inbox.pin');
  const dates = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  return (
    <section className={`inbox-page${pane ? ' inbox-page--pane' : ''}`} data-inbox-page="">
      <header className="inbox-heading">
        {!pane && <button
          type="button"
          ref={navButton}
          className="qdb-mobile-nav"
          aria-label={t('dbx.navigation')}
          aria-expanded={navOpen}
          onClick={() => setNavEntry(navOpen ? undefined : location.key)}
        >
          <Menu size={18} aria-hidden="true" />
        </button>}
        <h1>{t('inbox.title')}</h1>
        {canDock && (
          <div className="inbox-heading-actions">
            <button
              className="inbox-dock-toggle"
              type="button"
              aria-label={dockLabel}
              aria-pressed={pinned}
              title={dockLabel}
              data-inbox-dock-toggle
              onClick={toggleDock}
            >
              {pinned ? <PinOff size={17} aria-hidden="true" /> : <Pin size={17} aria-hidden="true" />}
            </button>
            {pane && (
              <button
                className="inbox-pane-close"
                type="button"
                aria-label={t('inbox.closePane')}
                title={t('inbox.closePane')}
                data-inbox-pane-close
                onClick={() => closePane(true)}
              >
                <X size={17} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </header>
      {navOpen && (
        <button
          type="button"
          className="qdb-mobile-backdrop"
          aria-label={t('dbx.closeNavigation')}
          onClick={() => {
            setNavEntry(undefined);
            navButton.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <div className="inbox-toolbar">
        <nav className="inbox-filters" aria-label={t('inbox.filters')}>
          {statuses.map((entry) => (
            <Link
              key={entry}
              to={inboxPath(entry, kind)}
              data-inbox-filter={entry}
              aria-current={entry === status ? 'page' : undefined}
              onClick={(event) => chooseStatus(event, entry)}
            >
              {t(`inbox.filter.${entry}`)}
            </Link>
          ))}
        </nav>
        {!isWorkspace && (
          <div className="inbox-filter-controls">
            <select
              data-inbox-kind=""
              aria-label={t('inbox.filter.kind')}
              value={kind}
              onChange={(event) => {
                const next = event.currentTarget.value as InboxKind;
                if (pane) changePaneView({ status, kind: next, previousCursors: [] });
                else {
                  rememberFilter({ kind: next });
                  navigate(inboxPath(status, next));
                }
              }}
            >
              {kinds.map((entry) => (
                <option key={entry} value={entry}>{t(`inbox.filter.kind.${entry}`)}</option>
              ))}
            </select>
            {status !== 'archived' && (
              <>
                <button
                  type="button"
                  className="inbox-bulk-trigger"
                  ref={bulkTrigger}
                  popoverTarget={bulkId}
                  aria-label={t('inbox.bulk.actions')}
                  title={t('inbox.bulk.actions')}
                  data-inbox-bulk-menu=""
                  disabled={!canBulk || pending.size > 0}
                >
                  <MoreHorizontal size={17} aria-hidden="true" />
                </button>
                <div
                  id={bulkId}
                  ref={bulkPopover}
                  key={location.key}
                  popover="auto"
                  className="inbox-bulk-popover"
                  role="group"
                  aria-label={t('inbox.bulk.actions')}
                  onToggle={(event) => {
                    const popover = event.currentTarget;
                    const trigger = bulkTrigger.current?.getBoundingClientRect();
                    if (!trigger || !popover.matches(':popover-open')) return;
                    const { width, height } = popover.getBoundingClientRect();
                    popover.style.top = `${Math.max(8, Math.min(window.innerHeight - height - 8, trigger.bottom + 4))}px`;
                    popover.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, trigger.right - width))}px`;
                    popover.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
                  }}
                >
                  {bulkActions.map((action) => (
                    <button
                      type="button"
                      key={action}
                      data-inbox-bulk-action={action}
                      disabled={!canBulk || pending.size > 0}
                      onClick={() => {
                        bulkPopover.current?.hidePopover();
                        void updateBatch(action);
                        if (cursor) navigate(inboxPath(status, kind), { replace: true });
                      }}
                    >
                      {t(`inbox.bulk.${action}`)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      {error && (
        <p className="inbox-feedback" role="alert">
          {error} <button type="button" onClick={refresh}>{t('inbox.retry')}</button>
        </p>
      )}
      {!isWorkspace && bulkResult !== undefined && <p className="inbox-feedback" role="status">{t('inbox.bulk.updated', { count: bulkResult })}</p>}
      {!listing && !error && <p className="inbox-feedback" role="status">{t('common.loading')}</p>}
      {listing?.items.length === 0 && <p className="inbox-feedback">{t(`inbox.empty.${status}`)}</p>}
      {workspaceData && <WorkspaceUpdatesFeed items={workspaceData.items} />}
      {data && Array.from(groupItems(data.items), ([pageId, page]) => (
        <InboxPageSection
          key={pageId}
          pageId={pageId}
          title={page.title}
          showCommentSettings={Array.from(page.threads.keys()).some((rootId) => rootId !== null)}
        >
          {Array.from(page.threads, ([rootId, items]) => (
            <ul
              className="inbox-thread"
              data-inbox-thread={rootId ?? undefined}
              data-inbox-access-list={rootId === null && items.some((item) => item.kind !== 'personAssigned') ? '' : undefined}
              key={rootId === null ? 'access' : `thread:${rootId}`}
            >
              {items.map((item) => {
                const busy = pending.has(null) || pending.has(item.id);
                const readAction = item.read ? 'unread' : 'read';
                const archiveAction = item.archived ? 'restore' : 'archive';
                const date = new Date(item.createdAt);
                const pagePath = `/${encodeURIComponent(item.pageId)}`;
                const commentItem = item.commentId !== null;
                const to = item.kind === 'personAssigned'
                  ? `${pagePath}?row=${encodeURIComponent(item.rowId)}`
                  : commentItem ? `${pagePath}?comment=${encodeURIComponent(item.commentId)}` : pagePath;
                return (
                  <li
                    className="inbox-item"
                    data-inbox-item={item.id}
                    data-inbox-item-kind={item.kind}
                    data-inbox-read={item.read}
                    key={item.id}
                  >
                    <div className="inbox-item-body">
                      <Link
                        className="inbox-item-link"
                        data-inbox-open=""
                        to={to}
                        onClick={(event) => {
                          if (!item.read && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey)
                            void update(item.id, { read: true });
                        }}
                      >
                        {!item.read && <span className="inbox-item-dot" aria-hidden="true" />}
                        <span className="inbox-item-summary">
                          <strong>{item.authorName || t('comments.anonymous')}</strong>
                          <span data-inbox-item-kind-label="">
                            {t(item.kind === 'pageAccessRequest' && item.requestedPermission === 'edit'
                              ? 'inbox.kind.pageEditRequest'
                              : `inbox.kind.${item.kind}`)}
                            {item.kind === 'reaction' && item.emoji && (
                              <>
                                {' '}
                                <bdi className="inbox-item-emoji" data-inbox-reaction-emoji="">{item.emoji}</bdi>
                              </>
                            )}
                          </span>
                        </span>
                        {item.kind === 'personAssigned' && (
                          <>
                            <span className="inbox-item-text" data-inbox-assignment-row="">
                              {item.rowTitle || t('common.untitled')}
                            </span>
                            {item.propertyName && (
                              <span className="inbox-item-summary" data-inbox-assignment-property="">
                                {item.propertyName}
                              </span>
                            )}
                          </>
                        )}
                        {(commentItem || item.text?.trim()) && (
                          <span
                            className="inbox-item-text"
                            data-inbox-item-text={commentItem ? '' : undefined}
                            data-inbox-share-note={item.kind === 'pageShare' ? '' : undefined}
                            data-inbox-access-request-note={item.kind === 'pageAccessRequest' ? '' : undefined}
                          >{item.text}</span>
                        )}
                      </Link>
                      {item.kind === 'pageAccessRequest' && (
                        <AccessRequestActions
                          status={item.requestStatus}
                          requestedPermission={item.requestedPermission}
                          disabled={busy}
                          onDecision={(decision) => void decideRequest(item, decision)}
                        />
                      )}
                    </div>
                    <div className="inbox-item-controls">
                      {Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()}>{dates.format(date)}</time>}
                      <div className="inbox-item-actions">
                        <button
                          type="button"
                          data-inbox-action={readAction}
                          disabled={busy}
                          aria-label={t(`inbox.action.${readAction}`)}
                          title={t(`inbox.action.${readAction}`)}
                          onClick={() => void update(item.id, { read: !item.read })}
                        >
                          {item.read ? <Circle size={15} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          data-inbox-action={archiveAction}
                          disabled={busy}
                          aria-label={t(`inbox.action.${archiveAction}`)}
                          title={t(`inbox.action.${archiveAction}`)}
                          onClick={() => void update(item.id, { archived: !item.archived })}
                        >
                          {item.archived ? <ArchiveRestore size={16} aria-hidden="true" /> : <Archive size={16} aria-hidden="true" />}
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          ))}
        </InboxPageSection>
      ))}
      {(cursor || nextCursor) && (
        <nav className="inbox-pagination" aria-label={t('inbox.pagination')}>
          {cursor && (
            <Link
              to={inboxPath(status, kind, previousCursors.at(-1))}
              state={{ inboxCursors: previousCursors.slice(0, -1) }}
              onClick={(event) => chooseCursor(event, previousCursors.at(-1), previousCursors.slice(0, -1))}
              data-inbox-page-previous=""
            >
              <ChevronLeft size={16} aria-hidden="true" /> {t('inbox.previous')}
            </Link>
          )}
          {nextCursor && (
            <Link
              to={inboxPath(status, kind, nextCursor)}
              state={{ inboxCursors: [...previousCursors, cursor ?? ''] }}
              onClick={(event) => chooseCursor(event, nextCursor, [...previousCursors, cursor ?? ''])}
              data-inbox-page-next=""
            >
              {t('inbox.next')} <ChevronRight size={16} aria-hidden="true" />
            </Link>
          )}
        </nav>
      )}
    </section>
  );
}
