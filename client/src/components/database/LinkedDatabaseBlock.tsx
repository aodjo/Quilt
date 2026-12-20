import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { DatabasePeekOrder } from './useDatabasePeekOrder';
import { ArrowUpRight, Pin, PinOff, Table2 } from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { databaseRowDescendants, structureLockedFor } from '../../../../worker/src/lib/database';
import { DATABASE_FILTER_LIMIT, isDatabaseViewRowOrderMutation, pruneDatabaseSorts, type DbFilterExpression, type DbLinkedPropertyOperation, type DbRowOpenMode, type DbViewRowOrderMutation } from '../../../../worker/src/lib/database-types';
import { countFilterExpressions, filterConditions, isFilterGroup, pruneFilterExpressions } from '../../../../worker/src/lib/database-filters';
import { canPinSidebarView } from '../../../../worker/src/lib/sidebar-types';
import { useAppContext } from '../../App';
import { Breadcrumb } from '../Breadcrumb';
import { DatabaseView } from '../DatabaseView';
import { PageHeader } from '../PageHeader';
import { WorkspaceNavigationButton } from '../WorkspaceNavigation';
import * as api from '../../lib/api';
import type { DbFilter, DbProperty, DbRow, DbValue, DbView } from '../../lib/api';
import { createDatabaseOption, databaseViewRowOrder, isCompleteDatabaseFilter, linkedDatabaseViewPath, rowOpenMode, seedNewRowStatus, visibleRows } from '../../lib/databaseView';
import { canDuplicateDatabaseProperty, changedPropertyPatch } from '../../lib/databaseCells';
import { advancedColumnFilter, newColumnFilter } from '../../lib/databaseColumnFilters';
import { onDatabaseRowPlacement } from '../../lib/databaseRowPlacement';
import { computedDatabaseDateProperties } from '../../lib/databaseDateFilters';
import { useI18n } from '../../i18n';
import { useOptionalWorkspaces } from '../../workspaces';
import { sidebarPinAction, useSidebarLayout } from '../../hooks/useSidebarLayout';
import { PageActionMenu } from '../PageActionMenu';
import { DatabaseNewRow } from './DatabaseNewRow';
import { DatabaseToolbar } from './DatabaseToolbar';
import { DatabaseSurface } from './DatabaseSurface';
import type { TableRowGroupChange } from './TableGrid';
import type { ChangeOptionColor } from './CellValue';
import { databaseButtonDestination, type RunDatabaseRowButton } from './DatabaseButtonCell';
import { databaseButtonNavigationOptions } from './DatabaseButtonConfirmation';
import { canMoveDatabaseRow, databaseRowMoveItem, DatabaseRowMoveDialog, type DatabaseRowMoveItem } from './DatabaseRowMoveDialog';
import type { DatabaseRowSidebarTarget } from '../../lib/databaseRowSidebarDrag';
import { useDatabaseRowHistory } from './useDatabaseRowHistory';
import { useDatabaseHistoryShortcuts } from './useDatabaseHistoryShortcuts';
import { ColumnQuickSettings } from './ColumnQuickSettings';
import { DatabaseFilterPicker } from './DatabaseFilterPicker';
import { DatabaseViewActionDialog } from './DatabaseViewActionDialog';
import { PropertyEditor } from './PropertyEditor';
import { PropertyTypePicker } from './PropertyTypePicker';
import { RowDetail } from './RowDetail';
import { RowHierarchyDialog } from './RowHierarchyDialog';
import { ViewSettings } from './ViewSettings';
import { useDatabaseChoices } from './useDatabaseChoices';
import { useOpenRelatedDatabaseRow } from './useOpenRelatedDatabaseRow';
import { InlineDashboardCreationContext } from './InlineDashboardCreationContext';
import { linkedDatabaseViewCopied } from '../../lib/linkedDatabasePages';
import './linked-database.css';

type LinkedResult = Awaited<ReturnType<typeof api.fetchLinkedDatabaseView>>;
type ColumnDraft = Partial<Pick<DbView, 'filters' | 'sorts'>>;
type PropertyPlacement = { anchorId: string; side: 'left' | 'right' };

export function LinkedDatabasePage({ pageId, linkId, readOnly }: {
  pageId: string;
  linkId: string;
  readOnly: boolean;
}) {
  const { theme } = useAppContext();
  const tablePageDropRegion = useRef<HTMLElement>(null);
  return (
    <>
      <header className="document-topbar">
        <WorkspaceNavigationButton />
        <div className="document-topbar-breadcrumb"><Breadcrumb pageId={pageId} inline /></div>
      </header>
      <section ref={tablePageDropRegion} className="qdb-page" data-theme={theme}>
        <div className="qdb-page-heading"><PageHeader pageId={pageId} readOnly /></div>
        <LinkedDatabaseBlock key={linkId} linkId={linkId} expectedSourceId={pageId} readOnly={readOnly}
          tablePageDropRegion={tablePageDropRegion} />
      </section>
    </>
  );
}

export function LinkedDatabaseBlock({
  linkId,
  display,
  expectedSourceId,
  databaseHostId,
  tablePageDropRegion,
  ownedSourceTitle,
  settingsRequest,
  onManageSources,
  onConnectSource,
  onViewUpdated,
  readOnly = false,
  live = true,
}: {
  linkId?: string;
  display?: 'page';
  expectedSourceId?: string;
  databaseHostId?: string;
  tablePageDropRegion?: RefObject<HTMLElement | null>;
  ownedSourceTitle?: string;
  settingsRequest?: string;
  onManageSources?: () => void;
  onConnectSource?: () => void;
  onViewUpdated?: (linkId: string, view: Pick<DbView, 'id' | 'name' | 'type'>) => void;
  readOnly?: boolean;
  live?: boolean;
}) {
  const { t } = useI18n();
  const newDashboardLink = useContext(InlineDashboardCreationContext);
  const sidebarLayout = useSidebarLayout();
  const context = useAppContext();
  const workspace = useOptionalWorkspaces()?.active;
  const actorId = context.user?.id;
  const { hash, search } = useLocation();
  const navigate = useNavigate();
  const element = useRef<HTMLElement>(null);
  const workspaceId = useRef(api.getWorkspaceId());
  const scrolled = useRef(false);
  const openedRequest = useRef<string>(undefined);
  const [result, setResult] = useState<LinkedResult>();
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [settings, setSettings] = useState<LinkedResult & { tab?: string; anchor?: HTMLElement }>();
  const [columnDraft, setColumnDraft] = useState<{ linkId: string; change: ColumnDraft }>();
  const [openFilter, setOpenFilter] = useState<{ linkId: string; filterId: string; request: string }>();
  const [collapsedFilterLink, setCollapsedFilterLink] = useState<string>();
  const [savingDraft, setSavingDraft] = useState(false);
  const [propertyPicker, setPropertyPicker] = useState<{ anchor: HTMLElement; placement?: PropertyPlacement }>();
  const [propertyEditor, setPropertyEditor] = useState<{ property?: DbProperty; initial?: DbProperty; placement?: PropertyPlacement }>();
  const [propertyToDelete, setPropertyToDelete] = useState<DbProperty>();
  const [hierarchyRowId, setHierarchyRowId] = useState<string>();
  const [rowMove, setRowMove] = useState<{ sourceId: string; items: DatabaseRowMoveItem[]; target?: DatabaseRowSidebarTarget }>();
  const [peek, setPeek] = useState<{ sourceId: string; row: DbRow; mode: 'side' | 'center'; expectedRevision?: number }>();
  const flushRow = useRef<(() => Promise<boolean>) | null>(null);
  const openingRow = useRef(false);
  const peekOrder = useRef<DatabasePeekOrder>(undefined);
  const mounted = useRef(false);
  const registerRowFlush = useCallback((flush: (() => Promise<boolean>) | null) => { flushRow.current = flush; }, []);
  const refresh = useRef<() => Promise<void>>(async () => {});
  const sourceId = result?.sourceId;
  const openRelatedRow = useOpenRelatedDatabaseRow(result?.data, {
    sourceId,
    workspaceId: workspaceId.current,
    enabled: !!actorId && live,
    beforeOpen: () => flushRow.current?.() ?? Promise.resolve(true),
    onError: setError,
  });
  const sourceEditable = !readOnly && (result?.data.permission === 'edit' || result?.data.permission === 'full');
  const historyKey = actorId && sourceId && live && display !== 'page' && !readOnly
    ? JSON.stringify([workspaceId.current, sourceId, actorId]) : undefined;
  const history = useDatabaseRowHistory(historyKey, (action) => {
    if (!sourceId) return Promise.reject(new DOMException('Database changed', 'AbortError'));
    if (result && isDatabaseViewRowOrderMutation(action) && action.historyId) {
      return api.moveLinkedViewRows(action, result.viewRevision).then(({ rowHistory }) => ({ ...result.data, rowHistory }));
    }
    return api.mutateDatabase(sourceId, action, workspaceId.current);
  }, { databaseId: sourceId, workspaceId: workspaceId.current });
  const historyShortcuts = useDatabaseHistoryShortcuts(history, !!historyKey && sourceEditable, () => refresh.current());
  const choices = useDatabaseChoices(display === 'page' ? null : result?.data ?? null, workspaceId.current);
  const schema = result?.data.schema;
  const computed = result?.data.computed;
  const computedDates = useMemo(() => schema ? computedDatabaseDateProperties({ schema, computed }) : new Set<string>(), [schema, computed]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!linkId || !live) return;
    const controller = new AbortController();
    let request = 0;
    let retry: number | undefined;
    const firstLoad = Date.now();
    const load = async () => {
      window.clearTimeout(retry);
      const sequence = ++request;
      try {
        const next = await api.fetchLinkedDatabaseView(linkId, controller.signal, { hostPageId: databaseHostId });
        if (controller.signal.aborted || sequence !== request) return;
        if (expectedSourceId && next.sourceId !== expectedSourceId && next.previousSourceId !== expectedSourceId) {
          setResult(undefined);
          setFailed(true);
          return;
        }
        setResult((previous) =>
          !previous || next.data.revision >= previous.data.revision ? next : previous,
        );
        setFailed(false);
      } catch (cause) {
        if (controller.signal.aborted || sequence !== request) return;
        // The editor can render its insertion before the document write is acknowledged.
        if (
          cause instanceof api.ApiError &&
          cause.status === 404 &&
          Date.now() - firstLoad < 2400
        ) {
          retry = window.setTimeout(() => void load(), 450);
          return;
        }
        if (cause instanceof api.ApiError && [401, 403, 404].includes(cause.status))
          setResult(undefined);
        setFailed(true);
      }
    };
    refresh.current = load;
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 4500);
    const onCopied = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === linkId) void load();
    };
    window.addEventListener('focus', load);
    window.addEventListener(linkedDatabaseViewCopied, onCopied);
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
      window.removeEventListener(linkedDatabaseViewCopied, onCopied);
    };
  }, [linkId, live, expectedSourceId, databaseHostId]);

  useEffect(() => {
    if (!result || !linkId) return;
    const view = result.data.views[0];
    if (view) onViewUpdated?.(linkId, view);
    if (settingsRequest && settingsRequest !== openedRequest.current && result.canConfigure && !readOnly) {
      openedRequest.current = settingsRequest;
      setSettings({ ...result, tab: 'layout' });
    }
  }, [linkId, result, settingsRequest, readOnly, onViewUpdated]);

  useEffect(() => sourceId && live ? onDatabaseRowPlacement(workspaceId.current, sourceId, () => void refresh.current()) : undefined,
    [sourceId, live]);

  useEffect(() => {
    if (!result || scrolled.current || hash !== `#linked-${linkId}`) return;
    scrolled.current = true;
    element.current?.scrollIntoView({ block: 'nearest' });
  }, [hash, linkId, result]);

  if (!linkId) return <section className="quilt-linked-database quilt-unconfigured-database" contentEditable={false}>
    <span>{t('dbx.link.unconfiguredTable')}</span>
    {!readOnly && onConnectSource && <button data-connect-database type="button" onClick={onConnectSource}>
      {t('dbx.link.connectSource')}
    </button>}
  </section>;
  if (!live || (!result && failed)) {
    return <p className="quilt-linked-database-unavailable">{t('dbx.link.unavailable')}</p>;
  }
  if (!result) return <p role="status">{t('common.loading')}</p>;

  const { data, sourceId: loadedSourceId } = result;
  // Old bookmarks may still point at the companion instead of the full page.
  if (expectedSourceId === loadedSourceId && result.openSourcePage) {
    const params = new URLSearchParams(search);
    params.delete('linkedView');
    return <Navigate replace to={{ pathname: '/' + encodeURIComponent(loadedSourceId), search: params.toString(), hash }} />;
  }
  const nativeView = result.sourceViewId;
  const sourcePath = `/${encodeURIComponent(loadedSourceId)}${nativeView ? `?view=${encodeURIComponent(nativeView)}` : ''}`;
  if (result.container && display !== 'page') {
    return <section ref={element} className="quilt-linked-database" id={`linked-${linkId}`} contentEditable={false}>
      <DatabaseView pageId={loadedSourceId} readOnly={!sourceEditable} embedded />
    </section>;
  }
  if (data.views[0]?.type === 'dashboard') {
    return <section ref={element} className="quilt-linked-database quilt-inline-dashboard"
      id={`linked-${linkId}`} contentEditable={false}>
      <header>
        <Link to={sourcePath} aria-label={t('dbx.row.openPage')} title={t('dbx.row.openPage')}>
          <ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </header>
      <DatabaseView pageId={loadedSourceId} fixedViewId={nativeView} readOnly={!sourceEditable} embedded
        startDashboardEditing={!nativeView && newDashboardLink === linkId} />
    </section>;
  }
  if (data.views[0]?.type === 'form') {
    return <section ref={element} className="quilt-linked-database quilt-inline-form" id={`linked-${linkId}`} contentEditable={false}>
      <header>
        <PageHeader pageId={loadedSourceId} readOnly={!sourceEditable} />
        <Link to={sourcePath} aria-label={t('dbx.link.openSource')}>
          <ArrowUpRight size={16} aria-hidden="true" />
        </Link>
      </header>
      <DatabaseView pageId={loadedSourceId} fixedViewId={nativeView} readOnly={readOnly} embedded />
    </section>;
  }
  if (display === 'page') {
    return (
      <section ref={element} data-database-page-link="" id={`linked-${linkId}`} contentEditable={false}>
        <Link className="quilt-database-page-link" to={result.openSourcePage ? sourcePath : linkedDatabaseViewPath(loadedSourceId, linkId)}>
          <Table2 size={16} aria-hidden="true" />
          {data.title || t('sidebar.untitledDatabase')}
        </Link>
      </section>
    );
  }
  const canEdit = sourceEditable;
  const canConfigure = !readOnly && result.canConfigure;
  const canEditSchema = canConfigure && canEdit && !structureLockedFor(data, actorId);
  const canEditHierarchy = canEdit && !!data.subItemsEnabled;
  const hierarchyRow = data.rows.find((row) => row.id === hierarchyRowId);
  const mutate = history.record;
  const saveCells = async (row: DbRow, cells: Record<string, DbValue>) => {
    await mutate({ type: 'row.update', id: row.id, cells });
    await refresh.current();
  };
  const update = async (row: DbRow, cells: Record<string, DbValue>) => {
    setError('');
    try {
      await saveCells(row, cells);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
    }
  };
  const sharedView = data.views[0];
  const pinAction = sidebarPinAction(sidebarLayout, { kind: 'linked', linkId });
  const draft = canConfigure && columnDraft?.linkId === linkId ? columnDraft.change : undefined;
  const shownFilters = draft?.filters ?? sharedView.filters;
  const showFilterBar = shownFilters.length > 0 && collapsedFilterLink !== linkId;
  const selectedView = draft ? {
    ...sharedView, ...draft, filters: draft.filters ? pruneFilterExpressions(draft.filters, isCompleteDatabaseFilter) : sharedView.filters,
    sorts: pruneDatabaseSorts(draft.sorts ?? sharedView.sorts, data.schema.properties),
  } : sharedView;
  const canEditPeek = canEdit && selectedView.type !== 'chart';
  const canConfigurePeek = canEditPeek && canEditSchema;
  const currentRow = peek?.sourceId === loadedSourceId ? (data.rows.find(({ id }) => id === peek.row.id) ??
    (peek.expectedRevision !== undefined && data.revision < peek.expectedRevision ? peek.row : undefined)) : undefined;
  const isCurrent = () => mounted.current && api.getWorkspaceId() === workspaceId.current;
  const acceptSourceSnapshot = (source: api.DbData) => {
    if (!isCurrent()) return;
    setResult((previous) => previous?.sourceId === loadedSourceId && source.revision >= previous.data.revision
      ? { ...previous, data: { ...source, views: previous.data.views, defaultViewId: previous.data.defaultViewId } }
      : previous);
    void refresh.current();
  };
  const createRelatedPage = async (rowId: string, propertyId: string, body: api.DbRelationCreateRequest) => {
    const created = await api.createDatabaseRelationPage(loadedSourceId, rowId, propertyId, body, workspaceId.current);
    acceptSourceSnapshot(created.data);
  };
  const openFullRow = async (pageId: string, navigationId?: string) => {
    await context.refreshPages();
    if (isCurrent()) navigate(`/${encodeURIComponent(pageId)}`, databaseButtonNavigationOptions(navigationId));
  };
  const openRow = async (entry: DbRow, expectedRevision?: number, requestedMode?: DbRowOpenMode, navigationId?: string) => {
    const mode = requestedMode ?? rowOpenMode(selectedView);
    if (openingRow.current || (entry.id === currentRow?.id && mode === peek?.mode) || !isCurrent()) return;
    openingRow.current = true;
    setError('');
    try {
      if (flushRow.current && !await flushRow.current()) return;
      if (!isCurrent()) return;
      if (mode === 'page') {
        const { pageId } = await api.databaseRowPage(loadedSourceId, entry.id, workspaceId.current);
        if (isCurrent()) await openFullRow(pageId, navigationId);
      } else {
        setPeek({ sourceId: loadedSourceId, row: entry, mode, expectedRevision });
      }
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : t('dbx.row.loadFailed'));
    } finally {
      openingRow.current = false;
    }
  };
  const canMove = canEdit && !!actorId && !!workspace && workspace.role !== 'guest' && selectedView.type !== 'chart';
  const canMoveItem = (item: DbRow) => canMove && canMoveDatabaseRow(item, context.pages, loadedSourceId, data.permission);
  const openRowMove = (items: DbRow[], target?: DatabaseRowSidebarTarget) => {
    if (!items.length || !items.every(canMoveItem)) return;
    setRowMove((current) => current ?? {
      sourceId: loadedSourceId, target, items: items.map((item) => databaseRowMoveItem(item, context.pages, loadedSourceId)),
    });
  };
  const changed = !!draft && (JSON.stringify(selectedView.filters) !== JSON.stringify(sharedView.filters) ||
    JSON.stringify(selectedView.sorts) !== JSON.stringify(sharedView.sorts));
  const changeLinkedView = async (changes: Partial<DbView>) => {
    try {
      setError('');
      const settings = { ...sharedView, ...changes };
      delete settings.conditionalColors;
      await api.updateLinkedDatabaseView(linkId, settings, result.viewRevision);
      await refresh.current();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
      return false;
    }
  };
  const updateDraft = (change: ColumnDraft) => setColumnDraft((current) => ({
    linkId, change: { ...(current?.linkId === linkId ? current.change : undefined), ...change },
  }));
  const editView = (tab: string, anchor?: HTMLElement) => setSettings({ ...result, tab, anchor });
  const selectFilter = (property: DbProperty) => {
    let filter = shownFilters.find((filter): filter is DbFilter => !isFilterGroup(filter) && filter.propertyId === property.id);
    if (!filter) {
      if (countFilterExpressions(shownFilters) >= DATABASE_FILTER_LIMIT) {
        editView('filters');
        return;
      }
      filter = newColumnFilter(property, computedDates.has(property.id));
      updateDraft({ filters: [...shownFilters, filter] });
    }
    setCollapsedFilterLink(undefined);
    setOpenFilter({ linkId, filterId: filter.id, request: crypto.randomUUID() });
  };
  const selectAdvancedFilter = () => {
    const group = advancedColumnFilter(shownFilters, data.schema.properties, computedDates);
    if (!group) {
      editView('filters');
      return;
    }
    if (!shownFilters.includes(group)) updateDraft({ filters: [...shownFilters, group] });
    setCollapsedFilterLink(undefined);
    setOpenFilter({ linkId, filterId: group.id, request: crypto.randomUUID() });
  };
  const filterPicker = { properties: data.schema.properties, onSelect: selectFilter };
  const updateFilter = (next: DbFilterExpression) => {
    updateDraft({ filters: shownFilters.map((filter) => filter.id === next.id ? next : filter) });
    setOpenFilter(undefined);
  };
  const resetDraft = () => {
    setColumnDraft(undefined);
    setOpenFilter(undefined);
  };
  const saveDraft = async () => {
    if (savingDraft || !changed) return;
    setSavingDraft(true);
    try {
      if (await changeLinkedView({ ...(draft?.filters && { filters: selectedView.filters }), ...(draft?.sorts && { sorts: selectedView.sorts }) })) {
        setColumnDraft((current) => current === columnDraft ? undefined : current);
      }
    } finally {
      setSavingDraft(false);
    }
  };
  const changeTableProperty = async (operation: DbLinkedPropertyOperation) => {
    await api.changeLinkedTableProperty(linkId, operation, result.viewRevision);
    await refresh.current();
  };
  const editSourceProperty = async (action: api.DbMutation) => {
    await mutate(action);
    await refresh.current();
  };
  const runButton: RunDatabaseRowButton = async (id, propertyId, expected, requestId, phase) => {
    const updated = await mutate({ type: 'row.runButton', id, propertyId, expected, requestId, phase });
    await refresh.current();
    const destination = databaseButtonDestination(updated, expected, phase);
    if (destination?.kind === 'row') {
      const item = updated.rows.find((entry) => entry.id === id);
      if (item) await openRow(item, updated.revision, destination.mode, phase === 'beforeConfirmation' ? requestId : undefined);
    }
    return updated;
  };
  const changeOptionColor: ChangeOptionColor = (id, optionId, color) =>
    editSourceProperty({ type: 'property.option.color', id, optionId, color });
  const runColumnAction = (work: () => Promise<unknown>) => {
    setError('');
    void work().catch(async (cause) => {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
    });
  };
  const reorderLinkedRow = async (
    rowIds: string | string[], beforeId: string | null, clearSorts = false,
    groupChange?: TableRowGroupChange, sortedFilteredRows?: readonly string[],
  ) => {
    if (Array.isArray(rowIds) && canEdit && actorId) {
      const historyId = crypto.randomUUID();
      let action: DbViewRowOrderMutation;
      if (groupChange) {
        action = { type: 'view.row.groupMove', id: linkId, rowIds, beforeId, expectedRevision: data.revision, historyId, ...groupChange };
      } else if (clearSorts) {
        const rowOrder = databaseViewRowOrder(data, selectedView, rowIds, beforeId, true, sortedFilteredRows);
        if (!rowOrder) return;
        action = { type: 'view.row.order', id: linkId, rowOrder, expectedSorts: sharedView.sorts, expectedRevision: data.revision, historyId };
      } else {
        action = { type: 'view.row.move', id: linkId, rowIds, beforeId, historyId };
      }
      setError('');
      try {
        await mutate(action);
        if (clearSorts && draft?.sorts) updateDraft({ sorts: undefined });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
        if (clearSorts) throw cause;
      } finally {
        await refresh.current();
      }
      return;
    }
    const rowOrder = databaseViewRowOrder(data, selectedView, rowIds, beforeId, clearSorts, sortedFilteredRows);
    if (!rowOrder) return;
    if (!await changeLinkedView({ rowOrder, ...(clearSorts && { sorts: [] }) })) {
      if (clearSorts) throw new Error(t('dbx.saveFailed'));
      return;
    }
    if (clearSorts && draft?.sorts) updateDraft({ sorts: undefined });
  };
  const addRow = async (
    cells: Record<string, DbValue> = {},
    mode: 'inline' | 'page' = 'inline',
    options?: { parentRowId?: string; templateId?: string | null },
  ) => {
    const stamp = new Date().toISOString();
    const templateId = options?.templateId === undefined
      ? selectedView.defaultTemplateId
      : options.templateId;
    const row: DbRow = {
      id: crypto.randomUUID(),
      cells: seedNewRowStatus(data, selectedView, cells, templateId),
      createdAt: stamp,
      updatedAt: stamp,
      ...(options?.parentRowId && { parentRowId: options.parentRowId }),
    };
    setError('');
    try {
      const next = await mutate({ type: 'row.add', row, templateId });
      const added = next.rows.find(({ id }) => id === row.id);
      if (added && (mode === 'page' || !visibleRows(next, selectedView, query).some(({ id }) => id === added.id)))
        await openRow(added, next.revision);
      await refresh.current();
      return added;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
      await refresh.current();
      return undefined;
    }
  };

  return (
    <section
      ref={element}
      className={`quilt-linked-database${databaseHostId ? ' quilt-database-source-view' : ''}`}
      id={`linked-${linkId}`}
      contentEditable={false}
      data-database-history-surface=""
      onKeyDownCapture={historyShortcuts.onKeyDownCapture}
      aria-busy={history.busy || undefined}
    >
      <header className="quilt-linked-toolbar">
        {!databaseHostId && <><Table2 size={16} aria-hidden="true" /><strong>{selectedView.name}</strong></>}
        {!databaseHostId && pinAction && (pinAction.pinned || canPinSidebarView(sharedView, data.schema.properties)) &&
          <span data-linked-sidebar-pin-menu=""><PageActionMenu label={t('dbx.viewMenu.actions', { name: sharedView.name })}
            groups={[[{ id: pinAction.pinned ? 'sidebar-pin-delete' : 'sidebar-pin-add',
              label: t(pinAction.pinned ? 'sidebar.layout.removePin' : 'sidebar.layout.addPin'),
              icon: pinAction.pinned ? <PinOff size={15} /> : <Pin size={15} />, disabled: pinAction.disabled,
              run: pinAction.run }]]} /></span>}
        {ownedSourceTitle !== undefined ? <strong>{ownedSourceTitle}</strong> : <Link to={`/${loadedSourceId}`} aria-label={t('dbx.link.openSource')}>
          {data.title || t('sidebar.untitledDatabase')}
          <ArrowUpRight size={14} aria-hidden="true" />
        </Link>}
        <DatabaseToolbar
          query={query}
          onQueryChange={setQuery}
          filters={canConfigure ? {
            count: filterConditions(selectedView.filters).length, active: !!selectedView.chartSlices?.length,
            ...(shownFilters.length ? {
              expanded: showFilterBar,
              run: () => { setOpenFilter(undefined); setCollapsedFilterLink(showFilterBar ? linkId : undefined); },
            } : { quick: filterPicker, run: selectAdvancedFilter }),
          } : undefined}
          sorts={canConfigure ? {
            scope: linkId, sorts: selectedView.sorts, run: () => editView('sorts'),
            quick: { properties: data.schema.properties, onChange: (sorts) => updateDraft({ sorts }) },
          } : undefined}
          onSettings={canConfigure ? (anchor) => editView('overview', anchor) : undefined}
        >
          {canEdit && selectedView.type !== 'chart' && (
            <DatabaseNewRow
              data={data}
              view={selectedView}
              onCreate={(templateId) => void addRow({}, 'page', { templateId })}
            />
          )}
        </DatabaseToolbar>
      </header>
      {historyShortcuts.feedback}
      {(error || failed) && <p role="alert">{error || t('db.loadFailed')}</p>}
      {canConfigure && (showFilterBar || changed) && (
        <div className="qdb-quick-view" aria-label={t('dbx.header.quickSettings')}>
          <ColumnQuickSettings filters={shownFilters} properties={data.schema.properties}
            showFilters={showFilterBar} addFilter={<DatabaseFilterPicker variant="add" quick={filterPicker} run={selectAdvancedFilter} />}
            computedDates={computedDates} choices={choices} openFilter={openFilter?.linkId === linkId ? openFilter : undefined}
            changed={changed} saving={savingDraft} onFilter={updateFilter} onRemoveFilter={(id) => {
              updateDraft({ filters: shownFilters.filter((filter) => filter.id !== id) });
              setOpenFilter(undefined);
            }} onReset={resetDraft} onSave={() => void saveDraft()} />
        </div>
      )}
      <DatabaseSurface
        databaseId={loadedSourceId}
        tablePageDropRegion={tablePageDropRegion}
        sidebarDocumentTarget={canConfigure && canEdit ? {
          linked: true, beforeMove: async () => !history.busy && (await (flushRow.current?.() ?? true)),
          rowTransferView: { saved: sharedView, hasLocalChanges: !!draft },
        } : undefined}
        activeRowId={currentRow?.id}
        peekOrder={peekOrder}
        data={data}
        view={selectedView}
        query={query}
        readOnly={!canEdit}
        onEditTableSettings={canConfigure ? editView : undefined}
        choices={choices}
        columnActions={canConfigure ? {
          filter: selectFilter,
          sort: (sorts) => updateDraft({ sorts }),
          updateView: (patch) => { void changeLinkedView(patch); },
          ...canEditSchema && {
            updateProperty: (property, patch) => runColumnAction(() => editSourceProperty({ type: 'property.update', id: property.id, patch })),
            edit: (property) => setPropertyEditor({ property }),
            insert: (property, side, anchor) => setPropertyPicker({ anchor, placement: { anchorId: property.id, side } }),
            duplicate: (property) => runColumnAction(() => changeTableProperty({ type: 'property.duplicate', id: property.id, newId: crypto.randomUUID() })),
            remove: setPropertyToDelete,
          },
        } : undefined}
        onProperty={canEditSchema ? (property) => setPropertyEditor({ property }) : undefined}
        onAddProperty={canEditSchema ? (anchor) => setPropertyPicker({ anchor }) : undefined}
        onResize={canConfigure ? (property, width) => changeLinkedView({ widths: { ...sharedView.widths, [property.id]: width } }) : undefined}
        onAggregate={canConfigure ? (property, operation) => {
          const aggregations = { ...sharedView.aggregations };
          if (operation) aggregations[property.id] = operation;
          else delete aggregations[property.id];
          void changeLinkedView({ aggregations });
        } : undefined}
        onOpenRow={openRow}
        onOpenRelatedPage={openRelatedRow}
        onUpdateRelationDisplay={canEditSchema ? (id, databaseId, configuration) =>
          editSourceProperty({ type: 'property.relationDisplay', id, databaseId, ...configuration }) : undefined}
        onCreateRelationPage={canEdit ? createRelatedPage : undefined}
        onMoveRows={canMove ? openRowMove : undefined}
        canMoveRow={canMoveItem}
        onAdd={canEdit ? addRow : undefined}
        onAddSubItem={
          canEditHierarchy ? (row) => void addRow({}, 'page', { parentRowId: row.id }) : undefined
        }
        onSetParent={canEditHierarchy ? (row) => setHierarchyRowId(row.id) : undefined}
        onUpdate={
          canEdit ? (row, property, value) => update(row, { [property.id]: value }) : undefined
        }
        onUpdateCells={canEdit ? (row, cells) => void update(row, cells) : undefined}
        onScheduleRow={canEdit ? saveCells : undefined}
        onRunButton={canEdit ? runButton : undefined}
        onBulkMutate={canEdit && actorId ? async (action) => {
          const updated = await mutate(action);
          await refresh.current();
          return updated;
        } : undefined}
        onChangeGroups={
          !readOnly && result.canConfigure
            ? (axis, group) => void changeLinkedView(axis === 'group'
                ? { groupSettings: group }
                : { subGroupSettings: group })
            : undefined
        }
        onMoveBoardRow={
          !readOnly && result.canConfigure && !selectedView.sorts.length && !sharedView.sorts.length
            ? (rowId, beforeId, cells) => {
                if (!cells) {
                  void reorderLinkedRow(rowId, beforeId);
                  return;
                }
                runColumnAction(async () => {
                  await mutate({ type: 'view.row.boardMove', id: linkId, rowId, beforeId, cells,
                    expectedRevision: data.revision, historyId: crypto.randomUUID() });
                  await refresh.current();
                });
              }
            : undefined
        }
        onReorderTableRow={!readOnly && result.canConfigure ? reorderLinkedRow : undefined}
        onTimelineScale={canConfigure ? (timelineScale) => changeLinkedView({ timelineScale }) : undefined}
        onReparentTableRows={canEditHierarchy && canConfigure ? async (move) => {
          setError('');
          try {
            await mutate({ type: 'view.row.parentMove', id: linkId, expectedRevision: data.revision, historyId: crypto.randomUUID(), ...move });
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
          } finally {
            await refresh.current();
          }
        } : undefined}
        confirmTableReorderSorts={!!sharedView.sorts.length}
        onDependencyChange={
          canEdit && data.dependencies
            ? async (predecessorId, id, enabled) => {
                await mutate({ type: 'row.dependency', id, predecessorId, enabled });
                await refresh.current();
              }
            : undefined
        }
        onCreateOption={
          canEdit && !structureLockedFor(data, actorId)
            ? (property, name) => createDatabaseOption(mutate, property, name, t('dbx.saveFailed'))
            : undefined
        }
        onChangeOptionColor={canEdit && !structureLockedFor(data, actorId) ? changeOptionColor : undefined}
        onUpload={
          canEdit
            ? (files) => Promise.all(files.map(async (file) => (await api.uploadFile(file)).url))
            : undefined
        }
      />
      {peek && currentRow && <RowDetail
        databaseId={loadedSourceId}
        row={currentRow}
        data={data}
        readOnly={!canEditPeek}
        theme={context.theme}
        mode={peek.mode}
        choices={choices}
        registerNavigationFlush={registerRowFlush}
        onChange={(propertyId, value) => update(currentRow, { [propertyId]: value })}
        onRunButton={canEditPeek
          ? (...args) => runButton(currentRow.id, ...args)
          : undefined}
        onUpload={canEditPeek ? (files) => Promise.all(files.map(async (file) => (await api.uploadFile(file)).url)) : undefined}
        onCreateOption={canConfigurePeek ? (property, name) => createDatabaseOption(mutate, property, name, t('dbx.saveFailed')) : undefined}
        onEditStatusProperty={canConfigurePeek ? (property) => setPropertyEditor({ property }) : undefined}
        onChangeOptionColor={canConfigurePeek ? changeOptionColor : undefined}
        onDuplicateProperty={canConfigurePeek ? (id) => editSourceProperty({ type: 'property.duplicate', id, newId: crypto.randomUUID() }) : undefined}
        onVisibilityChange={canConfigurePeek ? (propertyId, visibility) => editSourceProperty({ type: 'database.propertyVisibility', propertyId, visibility }) : undefined}
        onMoveProperty={canConfigurePeek ? (propertyId, targetId, position, scope) => editSourceProperty({ type: 'database.rowProperty.move', propertyId, targetId, position, scope }) : undefined}
        onPinProperty={canConfigurePeek ? (propertyId, pinned) => editSourceProperty({ type: 'database.rowProperty.pin', propertyId, pinned }) : undefined}
        onPropertySectionChange={canConfigurePeek ? (operation) => editSourceProperty({ type: 'database.rowProperty.section', operation }) : undefined}
        onPropertyPlacementChange={canConfigurePeek ? (placement) => editSourceProperty({ type: 'database.rowProperty.placement', placement }) : undefined}
        onPropertyModuleChange={canConfigurePeek ? (operation) => editSourceProperty({ type: 'database.rowProperty.module', operation }) : undefined}
        onRowPageOptionsChange={canConfigurePeek ? (patch) => editSourceProperty({ type: 'database.rowPage.options', patch }) : undefined}
        onRowPageWidthChange={canEditPeek ? (rowFullWidth) => editSourceProperty({ type: 'row.pageWidth', id: currentRow.id, rowFullWidth }) : undefined}
        onResetRowLayout={canConfigurePeek ? () => editSourceProperty({ type: 'database.rowLayout.reset' }) : undefined}
        peekNavigation={{ order: peekOrder, open: (entry) => void openRow(entry, undefined, peek.mode) }}
        onOpenRelatedRow={(entry) => void openRow(entry)}
        onOpenRelatedPage={openRelatedRow}
        onUpdateRelationDisplay={canConfigurePeek ? (id, databaseId, configuration) =>
          editSourceProperty({ type: 'property.relationDisplay', id, databaseId, ...configuration }) : undefined}
        onCreateRelationPage={canEditPeek ? createRelatedPage : undefined}
        onAddSubItem={canEditHierarchy ? (row) => void addRow({}, 'page', { parentRowId: row.id }) : undefined}
        onSetParent={canEditHierarchy ? (row) => setHierarchyRowId(row.id) : undefined}
        onDependencyChange={canEdit && data.dependencies ? (predecessorId, id, enabled) =>
          editSourceProperty({ type: 'row.dependency', id, predecessorId, enabled }) : undefined}
        onMove={canMoveItem(currentRow) ? () => openRowMove([currentRow]) : undefined}
        onClose={() => setPeek(undefined)}
        onOpenPage={(pageId) => void openFullRow(pageId)}
      />}
      {rowMove && rowMove.sourceId === loadedSourceId && <DatabaseRowMoveDialog databaseId={loadedSourceId} items={rowMove.items}
        sidebarTarget={rowMove.target}
        beforeMove={async () => !history.busy && (await (flushRow.current?.() ?? true))}
        onClose={() => setRowMove(undefined)} onMoved={() => {
          if (currentRow && rowMove.items.some(({ rowId }) => rowId === currentRow.id)) setPeek(undefined);
          setRowMove(undefined);
        }} />}
      {canEditSchema && propertyPicker && (
        <PropertyTypePicker anchor={propertyPicker.anchor} side={propertyPicker.placement?.side} properties={data.schema.properties}
          onClose={() => setPropertyPicker(undefined)}
          onCreate={(property) => changeTableProperty({ type: 'property.add', property, ...propertyPicker.placement })}
          onConfigure={(initial) => setPropertyEditor({ initial, placement: propertyPicker.placement })} />
      )}
      {canEditSchema && propertyEditor && (
        <PropertyEditor property={propertyEditor.property} initialType={propertyEditor.initial?.type}
          initialName={propertyEditor.initial?.name} initialIcon={propertyEditor.initial?.icon}
          data={data} databases={Object.values(context.pages).filter((page) => page.type === 'database' && !page.wrappedKey)
            .map((page) => ({ id: page.id, title: page.title || t('common.untitled') }))} loadDatabase={api.fetchDatabase}
          onSave={(property, inverseName) => {
            if (!propertyEditor.property) {
              return changeTableProperty({ type: 'property.add', property, ...propertyEditor.placement,
                ...(typeof inverseName === 'string' && { inverseName }) });
            }
            const patch = changedPropertyPatch(propertyEditor.property, property);
            return editSourceProperty(inverseName !== undefined && property.relation
              ? { type: 'property.relationInverse', id: property.id, databaseId: property.relation.databaseId, inverseName, patch }
              : { type: 'property.update', id: property.id, patch });
          }}
          onDuplicate={propertyEditor.property && canDuplicateDatabaseProperty(propertyEditor.property) ? () =>
            changeTableProperty({ type: 'property.duplicate', id: propertyEditor.property!.id, newId: crypto.randomUUID() }) : undefined}
          onDelete={propertyEditor.property && propertyEditor.property.type !== 'title' ? () =>
            editSourceProperty({ type: 'property.delete', id: propertyEditor.property!.id }) : undefined}
          onClose={() => setPropertyEditor(undefined)} />
      )}
      {canEditSchema && propertyToDelete && (
        <DatabaseViewActionDialog mode={propertyToDelete.relation?.inversePropertyId ? 'deletePairedProperty' : 'deleteProperty'}
          label={propertyToDelete.name}
          onConfirm={() => editSourceProperty({ type: 'property.delete', id: propertyToDelete.id })}
          onClose={() => setPropertyToDelete(undefined)} />
      )}
      {canEditHierarchy && hierarchyRow && (
        <RowHierarchyDialog
          key={hierarchyRow.id}
          data={data}
          row={hierarchyRow}
          mode="parent"
          descendants={databaseRowDescendants(data.rows, hierarchyRow.id)}
          onSave={async (parentRowId) => {
            await mutate({ type: 'row.reparent', id: hierarchyRow.id, parentRowId });
            await refresh.current();
          }}
          onClose={() => setHierarchyRowId(undefined)}
        />
      )}
      {settings && canConfigure && (
        <ViewSettings
          allowDashboard={false}
          data={{ ...settings.data, relationOptions: { ...choices, ...settings.data.relationOptions } }}
          view={draft ? selectedView : settings.data.views[0]}
          initialTab={settings.tab}
          choices={choices}
          tableFilters={canConfigure && settings.tab === 'filters' && settings.anchor ? {
            filters: shownFilters,
            onChange: (filters) => {
              setOpenFilter(undefined);
              setCollapsedFilterLink(undefined);
              updateDraft({ filters });
            },
          } : undefined}
          anchor={settings.anchor}
          copyPath={settings.anchor ? databaseHostId ? `/${encodeURIComponent(databaseHostId)}?view=${encodeURIComponent(linkId)}`
            : linkedDatabaseViewPath(loadedSourceId, linkId) : undefined}
          onManageSources={onManageSources}
          propertyManagement={canEditSchema ? {
            pageId: loadedSourceId,
            currentData: data,
            onEdit: (property) => setPropertyEditor({ property }),
            onCreate: () => setPropertyEditor({}),
            onSchemaUpdate: (updated, id) => {
              if (!isCurrent()) return;
              acceptSourceSnapshot(updated);
              const property = updated.schema.properties.find((entry) => entry.id === id);
              if (property) setPropertyEditor({ property });
            },
          } : undefined}
          showTemplateDefault={
            canEdit &&
            (!!settings.data.templates?.length || settings.data.views[0].defaultTemplateId !== undefined)
          }
          onConditionalColorsChange={async (operation, rules) => {
            const updated = await api.updateLinkedDatabaseColorRule(linkId, operation, settings.viewRevision);
            if (!updated.viewRevision) {
              const refreshed = await api.fetchLinkedDatabaseView(linkId);
              setSettings((current) => current && { ...current, ...refreshed });
              setResult(refreshed);
              return refreshed.data.views[0]?.conditionalColors ?? [];
            }
            const conditionalColors = updated.conditionalColors ?? rules;
            const withColors = (snapshot: LinkedResult): LinkedResult => ({
              ...snapshot,
              viewRevision: updated.viewRevision!,
              data: { ...snapshot.data, views: [{ ...snapshot.data.views[0]!, conditionalColors }] },
            });
            setSettings((current) => current?.viewRevision === settings.viewRevision ? withColors(current) : current);
            setResult((current) => current?.viewRevision === settings.viewRevision ? withColors(current) : current);
            void refresh.current();
            return conditionalColors;
          }}
          onImmediateLayoutChange={async (patch) => {
            const view = { ...settings.data.views[0], ...patch, conditionalColors: undefined };
            const { viewRevision } = await api.updateLinkedDatabaseView(linkId, view, settings.viewRevision);
            const updateLayout = <Snapshot extends LinkedResult>(snapshot: Snapshot): Snapshot =>
              snapshot.viewRevision === settings.viewRevision ? {
                ...snapshot, viewRevision, data: { ...snapshot.data,
                  views: [{ ...snapshot.data.views[0], ...patch }] },
              } : snapshot;
            setSettings((current) => current && updateLayout(current));
            setResult((current) => current && updateLayout(current));
            void refresh.current();
          }}
          onSave={async (view) => {
            const layout = { ...view };
            delete layout.conditionalColors;
            await api.updateLinkedDatabaseView(linkId, layout, settings.viewRevision);
            await refresh.current();
            resetDraft();
          }}
          onClose={() => setSettings(undefined)}
        />
      )}
    </section>
  );
}
