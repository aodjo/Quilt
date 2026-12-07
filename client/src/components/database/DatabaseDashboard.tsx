import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDownUp, ArrowLeft, ArrowRight, Copy, GripVertical, ListFilter, Pencil, Plus, Settings2, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppContext } from '../../App';
import { useI18n } from '../../i18n';
import * as api from '../../lib/api';
import { rowOpenMode } from '../../lib/databaseView';
import { structureLockedFor } from '../../../../worker/src/lib/database';
import { canUseDashboardView, dashboardWidgetView } from '../../../../worker/src/lib/database-dashboard';
import { DASHBOARD_ROW_WIDGET_LIMIT, DASHBOARD_WIDGET_LIMIT,
  DASHBOARD_MIN_ROW_HEIGHT, DASHBOARD_MAX_ROW_HEIGHT, DASHBOARD_MAX_WIDGET_WEIGHT,
  type DbDashboardFilter, type DbDashboardRow, type DbDashboardWidget, type DbViewPreferences } from '../../../../worker/src/lib/database-types';
import { DashboardFilterBar, type DashboardFilterSource } from './DashboardFilterBar';
import { DashboardResizeHandle } from './DashboardResizeHandle';
import { DashboardWidgetViewSettings, type DashboardViewMutation } from './DashboardWidgetViewSettings';
import { DatabaseSurface } from './DatabaseSurface';
import { RowDetail } from './RowDetail';
import type { CreateRelationPage, UpdateRelationDisplay } from './CellValue';
import { useOpenRelatedDatabaseRow } from './useOpenRelatedDatabaseRow';
import { createDashboardRow, moveDashboardWidget, type DashboardDropTarget } from './dashboardLayout';
import { positionPropertyPopover } from './propertyPopover';
import { useDashboardWidgetDrag } from './useDashboardWidgetDrag';
import './database-dashboard.css';

type WidgetPickerTarget = { rowId?: string; widget?: DbDashboardWidget };
type LocatedRow = (row: api.DbRow, view: api.DbView) => void;
type UpdateCell = (row: api.DbRow, property: api.DbProperty, value: api.DbValue) => void | Promise<unknown>;
type OpenRelatedPage = (property: api.DbProperty, rowId: string) => void;
type WriteSource = (sourceId: string, write: () => Promise<api.DbData>) => Promise<api.DbData>;
const noRows: DbDashboardRow[] = [];
const noFilters: DbDashboardFilter[] = [];
type FilterDraft = { expected: DbDashboardFilter[]; filters: DbDashboardFilter[] };
type PersonalView = { patch: Partial<DbViewPreferences>; expected: Partial<DbViewPreferences> };
type WidgetDialog = { tab: 'filters' | 'sorts' | 'settings'; view: api.DbView; savedView: api.DbView };
const preferenceKeys = ['filters', 'filterMode', 'sorts'] as const;

function restorePersonalView(key?: string): PersonalView | undefined {
  if (!key) return;
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as PersonalView | null;
    if (!value?.patch || !value.expected) return;
    const { filters, sorts, filterMode } = value.patch;
    if ((filters !== undefined && !Array.isArray(filters)) || (sorts !== undefined && !Array.isArray(sorts)) ||
        (filterMode !== undefined && filterMode !== 'and' && filterMode !== 'or')) return;
    return { patch: { ...(filters !== undefined && { filters }), ...(sorts !== undefined && { sorts }),
      ...(filterMode !== undefined && { filterMode }) }, expected: value.expected };
  } catch { /* Local preferences are optional. */ }
}

function canConfigureSource(data: api.DbData, actor?: string) {
  return (data.permission === 'full' || data.permission === 'edit') && !structureLockedFor(data, actor);
}

function restoreFilterDraft(key?: string): FilterDraft | undefined {
  if (!key) return;
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? 'null') as FilterDraft | null;
    if (draft && Array.isArray(draft.expected) && Array.isArray(draft.filters) &&
        draft.filters.every((rule) => typeof rule?.propertyName === 'string' &&
          typeof rule.propertyType === 'string' && typeof rule.condition?.id === 'string')) return draft;
  } catch { /* Local preferences are optional. */ }
}

function WidgetPicker({ target, databaseId, data, mutateSourceView, onSelect, onCancel }: {
  target: WidgetPickerTarget;
  databaseId: string;
  data: api.DbData;
  onSelect: (sourceId: string | undefined, viewId: string) => void;
  onCancel: () => void;
  mutateSourceView: (sourceId: string, action: DashboardViewMutation) => Promise<api.DbData>;
}) {
  const { t } = useI18n();
  const { pages, user } = useAppContext();
  const [sourceId, setSourceId] = useState(target.widget?.sourceId ?? databaseId);
  const [savedView, setSavedView] = useState(target.widget?.viewId ?? '');
  const [remote, setRemote] = useState<{ id: string; data?: api.DbData }>();
  const [newView, setNewView] = useState<api.DbView>();
  const host = pages[databaseId];
  const sources = Object.values(pages).filter((page) => page.type === 'database' && page.id !== databaseId &&
    !page.archived && (page.workspaceId ?? null) === (host?.workspaceId ?? null));
  useEffect(() => {
    if (sourceId === databaseId) return;
    const request = new AbortController();
    void api.fetchDatabase(sourceId, request.signal).then((data) => {
      if (!request.signal.aborted) setRemote({ id: sourceId, data });
    }).catch(() => { if (!request.signal.aborted) setRemote({ id: sourceId }); });
    return () => request.abort();
  }, [sourceId, databaseId]);
  const source = sourceId === databaseId ? data : remote?.id === sourceId ? remote.data : undefined;
  const viewOptions = source?.views.filter(({ type }) => canUseDashboardView(type)) ?? [];
  const selected = viewOptions.some(({ id }) => id === savedView) ? savedView : viewOptions[0]?.id ?? '';
  return <><form className="qdb-dashboard-picker" onSubmit={(event) => {
    event.preventDefault();
    if (selected) onSelect(sourceId === databaseId ? undefined : sourceId, selected);
  }}>
    <label>{t('dbx.dashboard.source')}
      <select value={sourceId} onChange={(event) => { setSourceId(event.target.value); setSavedView(''); }}>
        <option value={databaseId}>{data.title || t('common.untitled')}</option>
        {sources.map((item) => <option key={item.id} value={item.id}>{item.title || t('common.untitled')}</option>)}
      </select>
    </label>
    <label>{t('dbx.dashboard.widgetView')}
      <select value={selected} onChange={(event) => setSavedView(event.target.value)} disabled={!viewOptions.length}>
        {!viewOptions.length && <option value="">{t('dbx.dashboard.noViews')}</option>}
        {viewOptions.map((view) => <option key={view.id} value={view.id}>{view.name}</option>)}
      </select>
    </label>
    <button type="submit" disabled={!selected}>{t(target.widget ? 'dbx.save' : 'dbx.dashboard.addWidget')}</button>
    {source && canConfigureSource(source, user?.id) && <button type="button" onClick={() => setNewView({
      id: crypto.randomUUID(), name: t('dbx.newView'), type: 'table', filters: [], filterMode: 'and', sorts: [],
      hiddenProperties: [], propertyOrder: source.schema.properties.map(({ id }) => id), widths: {},
    })}><Plus size={14} aria-hidden="true" />{t('dbx.dashboard.createWidgetView')}</button>}
    <button type="button" onClick={onCancel}>{t('common.cancel')}</button>
  </form>
  {source && newView && <DashboardWidgetViewSettings data={source} view={newView} creating
    mutate={(action) => mutateSourceView(sourceId, action)} onClose={() => setNewView(undefined)}
    onSaved={(view) => onSelect(sourceId === databaseId ? undefined : sourceId, view.id)} />}
  </>;
}

function DashboardWidget({ widget, source, databaseId, workspaceId, query, readOnly, canLoadSource, loading, filters,
  dashboardViewId, editingLayout, mutateView, onOpen, onUpdate, onOpenRelatedPage, onUpdateRelationDisplay,
  onCreateRelationPage, writeRemoteSource, waitForRemoteWrites, controls, dragHandle }: {
  widget: DbDashboardWidget;
  source?: api.DbData;
  databaseId?: string;
  workspaceId: string | null;
  query?: string;
  readOnly: boolean;
  canLoadSource: boolean;
  loading: boolean;
  filters: DbDashboardFilter[];
  dashboardViewId: string;
  editingLayout: boolean;
  mutateView?: (action: DashboardViewMutation) => Promise<api.DbData>;
  onOpen?: LocatedRow;
  onUpdate?: UpdateCell;
  onOpenRelatedPage?: OpenRelatedPage;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: CreateRelationPage;
  writeRemoteSource: WriteSource;
  waitForRemoteWrites: (sourceId: string) => Promise<void>;
  controls?: ReactNode;
  dragHandle?: ReactNode;
}) {
  const { t } = useI18n(), { theme, refreshPages, user } = useAppContext();
  const navigate = useNavigate();
  const [peekId, setPeekId] = useState<string>();
  const flushPeek = useRef<(() => Promise<boolean>) | null>(null);
  const registerPeekFlush = useCallback((flush: (() => Promise<boolean>) | null) => {
    flushPeek.current = flush;
  }, []);
  const [error, setError] = useState('');
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const menuAnchor = useRef<HTMLButtonElement>(null);
  const isLocal = !widget.sourceId || widget.sourceId === databaseId;
  const sourceId = widget.sourceId ?? databaseId;
  const personalKey = user && databaseId ? `quilt.dashboardWidgetView.${JSON.stringify([user.id, databaseId, dashboardViewId, widget.id, sourceId, widget.viewId])}` : undefined;
  const [personal, setPersonal] = useState(() => restorePersonalView(personalKey));
  const [dialog, setDialog] = useState<WidgetDialog>();
  const [savingView, setSavingView] = useState(false);
  const view = source?.views.find(({ id, type }) => id === widget.viewId && canUseDashboardView(type));
  const personalView = useMemo(() => view && personal ? { ...view, ...personal.patch } : view, [view, personal]);
  const filteredView = useMemo(() => source && personalView ? dashboardWidgetView(source, personalView, filters, sourceId, databaseId)
    : undefined, [source, personalView, filters, sourceId, databaseId]);
  const peekRow = source?.rows.find(({ id }) => id === peekId);
  const canUpdate = !readOnly && !editingLayout && (isLocal ? !!onUpdate : source?.permission === 'full' || source?.permission === 'edit');
  const canEditView = !!mutateView && !!source && canConfigureSource(source, user?.id);
  const hasActions = !!controls || !!view;
  const canUseRelations = !!user && canLoadSource && !editingLayout;
  const canEditRelations = canUseRelations && canUpdate;
  const openRemoteRelation = useOpenRelatedDatabaseRow(source, {
    sourceId,
    workspaceId,
    enabled: canUseRelations && !isLocal,
    beforeOpen: async () => {
      if (flushPeek.current && !await flushPeek.current()) return false;
      if (sourceId) await waitForRemoteWrites(sourceId);
      return true;
    },
    onError: setError,
  });
  const openRelation = canUseRelations ? (isLocal ? onOpenRelatedPage : openRemoteRelation) : undefined;
  const updateRelationDisplay: UpdateRelationDisplay | undefined = !canEditRelations ? undefined
    : isLocal ? onUpdateRelationDisplay
      : sourceId && source && canConfigureSource(source, user?.id)
        ? (id, databaseId, configuration) => writeRemoteSource(sourceId, () => api.mutateDatabase(sourceId, {
          type: 'property.relationDisplay', id, databaseId, ...configuration,
        }, workspaceId))
        : undefined;
  const createRelation: CreateRelationPage | undefined = !canEditRelations ? undefined
    : isLocal ? onCreateRelationPage
      : sourceId ? async (rowId, propertyId, body) => {
        await writeRemoteSource(sourceId, async () =>
          (await api.createDatabaseRelationPage(sourceId, rowId, propertyId, body, workspaceId)).data);
      } : undefined;
  useEffect(() => {
    if (!personalKey) return;
    try {
      if (personal) localStorage.setItem(personalKey, JSON.stringify(personal));
      else localStorage.removeItem(personalKey);
    } catch { /* Local preferences are optional. */ }
  }, [personal, personalKey]);

  function openSettings(tab: WidgetDialog['tab']) {
    if (view) setDialog({ tab, savedView: view, view: tab === 'settings' ? view : personalView ?? view });
  }

  function applyPersonal(next: api.DbView) {
    if (!view || !dialog) return;
    const changed = preferenceKeys.filter((key) => JSON.stringify(dialog.view[key]) !== JSON.stringify(next[key]));
    const patch = Object.fromEntries(preferenceKeys.flatMap((key) => {
      if (!changed.includes(key)) return personal?.patch[key] === undefined ? [] : [[key, personal.patch[key]]];
      return JSON.stringify(next[key]) === JSON.stringify(view[key]) ? [] : [[key, next[key]]];
    }));
    setPersonal(Object.keys(patch).length ? {
      patch,
      expected: Object.fromEntries(preferenceKeys.filter((key) => Object.hasOwn(patch, key))
        .map((key) => [key, personal?.expected[key] ?? dialog.savedView[key]])),
    } : undefined);
  }
  async function savePersonal() {
    if (!view || !personal || !mutateView || !canEditView || savingView) return;
    setSavingView(true);
    setError('');
    try {
      await mutateView({ type: 'view.update', id: view.id, patch: personal.patch, expectedViewPreferences: personal.expected });
      setPersonal(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : t('dbx.saveFailed')); }
    finally { setSavingView(false); }
  }
  const open = async (row: api.DbRow) => {
    if (!view) return;
    if (isLocal && onOpen) return onOpen(row, view);
    if (!sourceId || !canLoadSource) return;
    setError('');
    try {
      if (rowOpenMode(view) === 'page') {
        const { pageId } = await api.databaseRowPage(sourceId, row.id);
        await refreshPages();
        navigate(`/${encodeURIComponent(pageId)}`);
      } else setPeekId(row.id);
    } catch { setError(t('dbx.row.loadFailed')); }
  };
  const update = (row: api.DbRow, property: api.DbProperty, value: api.DbValue) => {
    if (!sourceId || !canUpdate) return;
    if (isLocal) return onUpdate?.(row, property, value);
    const write = writeRemoteSource(sourceId, () => api.mutateDatabase(sourceId, {
      type: 'row.update', id: row.id, cells: { [property.id]: value },
    }, workspaceId));
    void write.then(() => setError(''), () => setError(t('dbx.saveFailed')));
    return write;
  };

  const name = view?.name ?? t('dbx.dashboard.unavailable');
  return <article className="qdb-dashboard-widget" data-dashboard-widget={widget.id} onContextMenu={hasActions ? (event) => {
    event.preventDefault();
    if (!menu.current?.matches(':popover-open')) menu.current?.showPopover();
  } : undefined}>
    <header>{dragHandle}<h3>{hasActions ? <button type="button" ref={menuAnchor} className="qdb-dashboard-widget-name"
      popoverTarget={menuId} aria-haspopup="dialog">{name}</button> : name}</h3></header>
    {hasActions && <div id={menuId} ref={menu} className="qdb-property-popover qdb-dashboard-widget-menu"
      role="dialog" aria-label={t('dbx.dashboard.widgetActions', { name })} popover="auto"
      onBeforeToggle={(event) => {
        if (event.newState === 'open' && menuAnchor.current) positionPropertyPopover(event.currentTarget, menuAnchor.current);
      }} onClickCapture={(event) => {
        if ((event.target as Element).closest('button')) menu.current?.hidePopover();
      }}>
      {!!view && <>
        {canEditView && <button type="button" onClick={() => openSettings('settings')}><Settings2 size={14} aria-hidden="true" />{t('dbx.viewSettings')}</button>}
        {!editingLayout && <>
          <button type="button" onClick={() => openSettings('filters')}><ListFilter size={14} aria-hidden="true" />{t('dbx.filters')}</button>
          <button type="button" onClick={() => openSettings('sorts')}><ArrowDownUp size={14} aria-hidden="true" />{t('dbx.sorts')}</button>
          {personal && <button type="button" disabled={savingView} onClick={() => { setPersonal(undefined); setError(''); }}>{t('dbx.header.resetView')}</button>}
          {personal && canEditView && <button type="button" disabled={savingView} onClick={() => void savePersonal()}>{t('dbx.header.saveForEveryone')}</button>}
        </>}
      </>}
      {controls}
    </div>}
    <div className="qdb-dashboard-widget-content">
      {source && filteredView ? <DatabaseSurface data={source} view={filteredView} query={query} databaseId={canLoadSource ? sourceId : undefined}
        readOnly={!canUpdate} onOpenRow={editingLayout || (!onOpen && !canLoadSource) ? undefined : (row) => void open(row)}
        onUpdate={canUpdate ? update : undefined}
        onOpenRelatedPage={openRelation} onUpdateRelationDisplay={updateRelationDisplay}
        onCreateRelationPage={createRelation}
      /> : <p className="qdb-empty">{t(loading ? 'common.loading' : 'dbx.dashboard.unavailable')}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {dialog && source && view && (dialog.tab !== 'settings' || canEditView) && <DashboardWidgetViewSettings data={source}
      view={dialog.view} privateTab={dialog.tab === 'settings' ? undefined : dialog.tab}
      mutate={mutateView} onPersonal={applyPersonal} onClose={() => setDialog(undefined)} />}
    {sourceId && source && view && peekRow && !editingLayout && <RowDetail databaseId={sourceId} row={peekRow} data={source}
      theme={theme} mode={rowOpenMode(view) === 'side' ? 'side' : 'center'} readOnly={!canUpdate}
      choices={source.relationOptions}
      registerNavigationFlush={registerPeekFlush}
      onOpenRelatedPage={openRelation} onUpdateRelationDisplay={updateRelationDisplay}
      onCreateRelationPage={createRelation}
      onChange={(id, value) => {
        const property = source.schema.properties.find((property) => property.id === id);
        if (property) return update(peekRow, property, value);
      }}
      onOpenPage={(id) => navigate(`/${encodeURIComponent(id)}`)} onClose={() => setPeekId(undefined)} />}
  </article>;
}

export function DatabaseDashboard({ data, view, databaseId, query, readOnly, canLoadSource, startEditing,
  onSave, onSaveFilters, onMutateSourceView, onOpen, onUpdate, onOpenRelatedPage, onUpdateRelationDisplay,
  onCreateRelationPage }: {
  data: api.DbData;
  view: api.DbView;
  databaseId?: string;
  query?: string;
  readOnly: boolean;
  canLoadSource: boolean;
  startEditing?: boolean;
  onSave?: (layout: DbDashboardRow[], expected: DbDashboardRow[]) => Promise<unknown>;
  onSaveFilters?: (filters: DbDashboardFilter[], expected: DbDashboardFilter[]) => Promise<unknown>;
  onMutateSourceView?: (action: DashboardViewMutation) => Promise<api.DbData>;
  onOpen?: LocatedRow;
  onUpdate?: UpdateCell;
  onOpenRelatedPage?: OpenRelatedPage;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: CreateRelationPage;
}) {
  const { t } = useI18n();
  const { user } = useAppContext();
  const current = view.dashboard ?? noRows;
  const savedFilters = view.dashboardFilters ?? noFilters;
  const filterStorageKey = databaseId && canLoadSource && user
    ? `quilt.dashboardFilters.${JSON.stringify([user.id, databaseId, view.id])}` : undefined;
  const [filterDraft, setFilterDraft] = useState(() => restoreFilterDraft(filterStorageKey));
  const [filterSaving, setFilterSaving] = useState(false);
  const [remote, setRemote] = useState<Record<string, api.DbData | null>>({});
  const [workspaceId] = useState(api.getWorkspaceId);
  const remoteWrites = useRef(new Map<string, Promise<void>>());
  const [edit, setEdit] = useState<{ expected: DbDashboardRow[]; rows: DbDashboardRow[] } | undefined>(() =>
    startEditing ? { rows: current, expected: current } : undefined);
  const [picker, setPicker] = useState<WidgetPickerTarget>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const editing = !!edit && !!onSave;
  const rows = editing ? edit.rows : current;
  const filters = filterDraft?.filters ?? savedFilters;
  const widgetList = rows.flatMap(({ widgets }) => widgets);
  const remoteKey = JSON.stringify([...new Set(widgetList.flatMap(({ sourceId }) =>
    sourceId && sourceId !== databaseId ? [sourceId] : []))].sort());
  const acceptRemote = (id: string, result: api.DbData | null) => setRemote((previous) =>
    result && (previous[id]?.revision ?? 0) > result.revision ? previous : { ...previous, [id]: result });
  const waitForRemoteWrites = (id: string) => remoteWrites.current.get(id) ?? Promise.resolve();
  const writeRemoteSource: WriteSource = (id, write) => {
    const result = waitForRemoteWrites(id).then(async () => {
      if (workspaceId !== api.getWorkspaceId()) throw new DOMException('Workspace changed', 'AbortError');
      const next = await write();
      if (workspaceId === api.getWorkspaceId()) acceptRemote(id, next);
      return next;
    });
    const pending = result.then(() => {}, () => {});
    remoteWrites.current.set(id, pending);
    void pending.then(() => {
      if (remoteWrites.current.get(id) === pending) remoteWrites.current.delete(id);
    });
    return result;
  };
  async function mutateSourceView(id: string, action: DashboardViewMutation) {
    if (!onMutateSourceView) throw new Error(t('dbx.saveFailed'));
    return id === databaseId ? onMutateSourceView(action) :
      writeRemoteSource(id, () => api.mutateDatabase(id, action, workspaceId));
  }
  useEffect(() => {
    if (!canLoadSource) return;
    const ids = JSON.parse(remoteKey) as string[];
    const request = new AbortController();
    let generation = 0;
    const load = () => {
      const attempt = ++generation;
      ids.forEach((id) => {
        const isCurrent = () => !request.signal.aborted && attempt === generation && workspaceId === api.getWorkspaceId();
        void api.fetchDatabase(id, request.signal, workspaceId).then((result) => {
          if (isCurrent()) acceptRemote(id, result);
        }).catch(() => { if (isCurrent()) acceptRemote(id, null); });
      });
    };
    setRemote((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => ids.includes(id))));
    load();
    window.addEventListener('focus', load);
    return () => { request.abort(); window.removeEventListener('focus', load); };
  }, [canLoadSource, remoteKey, workspaceId]);
  useEffect(() => {
    if (!filterStorageKey) return;
    try {
      if (filterDraft) localStorage.setItem(filterStorageKey, JSON.stringify(filterDraft));
      else localStorage.removeItem(filterStorageKey);
    } catch { /* Local preferences are optional. */ }
  }, [filterDraft, filterStorageKey]);
  const sources = new Map<string | undefined, DashboardFilterSource>();
  for (const widget of widgetList) {
    const id = widget.sourceId === databaseId ? undefined : widget.sourceId;
    const source = id ? remote[id] : data;
    const savedView = source?.views.find(({ id, type }) => widget.viewId === id && canUseDashboardView(type));
    if (!source || !savedView) continue;
    const entry = sources.get(id) ?? { id, data: source, views: [] };
    if (!entry.views.some(({ id }) => id === savedView.id)) entry.views.push(savedView);
    sources.set(id, entry);
  }
  const total = widgetList.length;
  const revise = (next: DbDashboardRow[]) => {
    if (!saving) setEdit((old) => old && { ...old, rows: next });
  };
  const moveWidget = (id: string, target: DashboardDropTarget) => revise(moveDashboardWidget(rows, id, target));
  const widgetDrag = useDashboardWidgetDrag(rows, moveWidget);
  const dropTarget = widgetDrag.drag?.target;

  function changeHeight(row: DbDashboardRow, height: number) {
    revise(rows.map((entry) => entry.id === row.id ? { ...entry, height } : entry));
  }

  function widthHandle(row: DbDashboardRow, index: number) {
    const left = row.widgets[index]!, right = row.widgets[index + 1]!;
    const pair = left.width + right.width;
    return <DashboardResizeHandle axis="x" name={t('dbx.dashboard.resizeWidgets')}
      value={left.width} min={Math.max(1, pair - DASHBOARD_MAX_WIDGET_WEIGHT)} max={Math.min(DASHBOARD_MAX_WIDGET_WEIGHT, pair - 1)}
      step={2} unitsPerPixel={(handle) => {
        const slot = handle.parentElement;
        const neighbor = slot?.nextElementSibling;
        return pair / ((slot?.getBoundingClientRect().width ?? 0) + (neighbor?.getBoundingClientRect().width ?? 0));
      }} onChange={(width) => {
        revise(rows.map((entry) => entry !== row ? entry : { ...entry, widgets: entry.widgets.map((widget) => {
          if (widget.id === left.id) return { ...widget, width };
          if (widget.id === right.id) return { ...widget, width: pair - width };
          return widget;
        }) }));
      }} />;
  }

  function changeWidget(rowId: string, widgetId: string, map: (widget: DbDashboardWidget) => DbDashboardWidget[]) {
    revise(rows.flatMap((row) => {
      if (row.id !== rowId) return [row];
      const widgets = row.widgets.flatMap((widget) => widget.id === widgetId ? map(widget) : [widget]);
      return widgets.length ? [{ ...row, widgets }] : [];
    }));
  }
  function saveWidget(sourceId: string | undefined, viewId: string) {
    if (!picker) return;
    const widget = { id: picker.widget?.id ?? crypto.randomUUID(), sourceId, viewId, width: picker.widget?.width ?? 25 };
    if (picker.rowId && picker.widget) changeWidget(picker.rowId, picker.widget.id, () => [widget]);
    else if (total < DASHBOARD_WIDGET_LIMIT) {
      if (!picker.rowId) revise([...rows, createDashboardRow(widget)]);
      else revise(rows.map((row) => row.id === picker.rowId && row.widgets.length < DASHBOARD_ROW_WIDGET_LIMIT
        ? { ...row, widgets: [...row.widgets, widget] } : row));
    }
    setPicker(undefined);
  }
  async function save() {
    if (!edit || !onSave || saving) return;
    setSaving(true);
    setError('');
    try { await onSave(edit.rows, edit.expected); setEdit(undefined); setPicker(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('dbx.saveFailed')); }
    finally { setSaving(false); }
  }
  async function saveFilters() {
    if (!filterDraft || !onSaveFilters || filterSaving) return;
    setFilterSaving(true);
    setError('');
    try { await onSaveFilters(filterDraft.filters, filterDraft.expected); setFilterDraft(undefined); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('dbx.saveFailed')); }
    finally { setFilterSaving(false); }
  }
  return <section ref={widgetDrag.root} className="qdb-dashboard" aria-label={t('dbx.layout.dashboard')}
    data-dashboard-editing={editing || undefined} data-dashboard-dragging={!!widgetDrag.drag || undefined}>
    {(onSave || sources.size > 0 || filters.length > 0) && <header className="qdb-dashboard-toolbar">
      {(sources.size > 0 || filters.length > 0) && <DashboardFilterBar sources={[...sources.values()]} databaseId={databaseId}
        workspaceId={canLoadSource ? api.getWorkspaceId() : null} filters={filters} changed={!!filterDraft} saving={filterSaving}
        onChange={(filters) => { if (!filterSaving) setFilterDraft({ filters, expected: filterDraft?.expected ?? savedFilters }); }}
        onReset={() => { setFilterDraft(undefined); setError(''); }} onSave={onSaveFilters ? () => void saveFilters() : undefined} />}
      {onSave && (editing ? <>
        <button type="button" onClick={() => { setPicker(undefined); setEdit(undefined); setError(''); }} disabled={saving}>{t('common.cancel')}</button>
        <button type="button" onClick={() => void save()} disabled={saving}>{t('dbx.dashboard.done')}</button>
      </> : <button type="button" onClick={() => setEdit({ rows: current, expected: current })}><Pencil size={15} />{t('dbx.dashboard.edit')}</button>)}
    </header>}
    {error && <p role="alert">{error}</p>}
    {rows.map((row, rowIndex) => <div className="qdb-dashboard-row" key={row.id} data-dashboard-row={row.id}>
      {editing && <div className="qdb-dashboard-row-drop" data-dashboard-drop-before={row.id}
        data-drop-active={dropTarget?.kind === 'row' && dropTarget.beforeRowId === row.id || undefined} />}
      <div className="qdb-dashboard-grid" style={{
        gridTemplateColumns: row.widgets.map(({ width }) => `minmax(0, ${width}fr)`).join(' '),
        '--qdb-dashboard-row-height': `${row.height}px`,
      } as CSSProperties}>
        {row.widgets.map((widget, index) => <div className="qdb-dashboard-widget-slot" key={widget.id} data-dashboard-slot={widget.id}
          data-dragged={widgetDrag.drag?.widgetId === widget.id || undefined}
          data-insert={dropTarget?.kind === 'widget' && dropTarget.widgetId === widget.id ? (dropTarget.after ? 'after' : 'before') : undefined}>
          <DashboardWidget key={JSON.stringify([widget.sourceId, widget.viewId])} widget={widget}
            source={sources.get(widget.sourceId === databaseId ? undefined : widget.sourceId)?.data}
            databaseId={databaseId} workspaceId={workspaceId} dashboardViewId={view.id} query={query} readOnly={readOnly} editingLayout={editing}
            canLoadSource={canLoadSource} filters={filters}
            mutateView={canLoadSource && onMutateSourceView && databaseId
              ? (action) => mutateSourceView(widget.sourceId ?? databaseId, action) : undefined}
            loading={!!(canLoadSource && widget.sourceId && widget.sourceId !== databaseId && remote[widget.sourceId] === undefined)}
            dragHandle={editing && <button type="button" className="qdb-dashboard-grip" tabIndex={-1} aria-label={t('dbx.dashboard.dragWidget')}
              title={t('dbx.dashboard.dragWidget')} disabled={saving} {...widgetDrag.handle(widget.id)}><GripVertical size={16} aria-hidden="true" /></button>}
            onOpen={onOpen} onUpdate={onUpdate} onOpenRelatedPage={onOpenRelatedPage}
            onUpdateRelationDisplay={onUpdateRelationDisplay} onCreateRelationPage={onCreateRelationPage}
            writeRemoteSource={writeRemoteSource} waitForRemoteWrites={waitForRemoteWrites}
            controls={editing && <div className="qdb-dashboard-widget-controls">
              <button type="button" aria-label={t('dbx.dashboard.changeView')} onClick={() => setPicker({ rowId: row.id, widget })}>
                <Pencil size={14} aria-hidden="true" />{t('dbx.dashboard.changeView')}</button>
              <button type="button" aria-label={t('dbx.dashboard.moveLeft')} disabled={index === 0} onClick={() =>
                moveWidget(widget.id, { kind: 'widget', rowId: row.id, widgetId: row.widgets[index - 1]?.id })}>
                <ArrowLeft size={14} aria-hidden="true" />{t('dbx.dashboard.moveLeft')}</button>
              <button type="button" aria-label={t('dbx.dashboard.moveRight')} disabled={index === row.widgets.length - 1} onClick={() =>
                moveWidget(widget.id, { kind: 'widget', rowId: row.id, widgetId: row.widgets[index + 1]?.id, after: true })}>
                <ArrowRight size={14} aria-hidden="true" />{t('dbx.dashboard.moveRight')}</button>
              <button type="button" aria-label={t('dbx.duplicate')} disabled={total >= DASHBOARD_WIDGET_LIMIT || row.widgets.length >= DASHBOARD_ROW_WIDGET_LIMIT}
                onClick={() => changeWidget(row.id, widget.id, (entry) => [entry, { ...entry, id: crypto.randomUUID() }])}>
                <Copy size={14} aria-hidden="true" />{t('dbx.duplicate')}</button>
              <button type="button" aria-label={t('dbx.dashboard.removeWidget')} onClick={() => changeWidget(row.id, widget.id, () => [])}>
                <Trash2 size={14} aria-hidden="true" />{t('dbx.dashboard.removeWidget')}</button>
              <label>{t('dbx.dashboard.width')} <input type="number" min="1" max={DASHBOARD_MAX_WIDGET_WEIGHT} value={widget.width}
                onChange={(event) => {
                  const width = event.currentTarget.valueAsNumber;
                  if (Number.isInteger(width) && width >= 1 && width <= DASHBOARD_MAX_WIDGET_WEIGHT)
                    changeWidget(row.id, widget.id, (entry) => [{ ...entry, width }]);
                }} /></label>
              <label>{t('dbx.dashboard.moveToRow')} <select value={row.id} onChange={(event) => {
                const id = event.target.value;
                if (id === row.id) return;
                moveWidget(widget.id, id === 'new' ? { kind: 'row' } : { kind: 'widget', rowId: id });
              }}>
                {rows.map((entry, index) => <option key={entry.id} value={entry.id}
                  disabled={entry.id !== row.id && entry.widgets.length >= DASHBOARD_ROW_WIDGET_LIMIT}>
                  {t('dbx.dashboard.row', { count: index + 1 })}
                </option>)}
                <option value="new">{t('dbx.dashboard.newRow')}</option>
              </select></label>
            </div>} />
          {editing && !saving && index < row.widgets.length - 1 && widthHandle(row, index)}
        </div>)}
      </div>
      {editing && !saving && <DashboardResizeHandle axis="y" name={t('dbx.dashboard.resizeRow', { count: rowIndex + 1 })}
        value={row.height} min={DASHBOARD_MIN_ROW_HEIGHT} max={DASHBOARD_MAX_ROW_HEIGHT} step={20}
        unitsPerPixel={(handle) => getComputedStyle(handle).getPropertyValue('--qdb-dashboard-stacked').trim() === '1' ? 1 / row.widgets.length : 1}
        onChange={(height) => changeHeight(row, height)} />}
      {editing && <div className="qdb-dashboard-row-actions">
        <label>{t('dbx.dashboard.height')} <input type="number" min={DASHBOARD_MIN_ROW_HEIGHT} max={DASHBOARD_MAX_ROW_HEIGHT} value={row.height}
          onChange={(event) => {
            const height = event.currentTarget.valueAsNumber;
            if (Number.isInteger(height) && height >= DASHBOARD_MIN_ROW_HEIGHT && height <= DASHBOARD_MAX_ROW_HEIGHT) changeHeight(row, height);
          }} /></label>
        {row.widgets.length < DASHBOARD_ROW_WIDGET_LIMIT && total < DASHBOARD_WIDGET_LIMIT && <button type="button"
          onClick={() => setPicker({ rowId: row.id })}><Plus size={15} />{t('dbx.dashboard.addWidget')}</button>}
      </div>}
      {editing && rowIndex === rows.length - 1 && <div className="qdb-dashboard-row-drop qdb-dashboard-row-drop-end"
        data-dashboard-drop-before="" data-drop-active={dropTarget?.kind === 'row' && !dropTarget.beforeRowId || undefined} />}
    </div>)}
    {!editing && !rows.length && <p className="qdb-empty">{t('dbx.dashboard.empty')}</p>}
    {editing && total < DASHBOARD_WIDGET_LIMIT && <button className="qdb-dashboard-add-row" type="button"
      onClick={() => setPicker({})}><Plus size={15} />{t('dbx.dashboard.addRow')}</button>}
    {editing && picker && databaseId && <WidgetPicker key={JSON.stringify(picker)} target={picker}
      databaseId={databaseId} data={data} mutateSourceView={mutateSourceView}
      onSelect={saveWidget} onCancel={() => setPicker(undefined)} />}
  </section>;
}
