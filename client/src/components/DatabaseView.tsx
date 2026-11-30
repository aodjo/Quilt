import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Plus,
  Filter,
  ArrowDownUp,
  Search,
  MoreHorizontal,
  Table2,
  Columns3,
  LayoutGrid,
  List,
  CalendarDays,
  Menu,
  X,
} from 'lucide-react';
import * as api from '../lib/api';
import type {
  DbData,
  DbFilter,
  DbMutation,
  DbOption,
  DbProperty,
  DbPropertyType,
  DbRow,
  DbValue,
  DbView,
} from '../lib/api';
import { applyDatabaseMutation } from '../../../worker/src/lib/database';
import {
  isCompleteTitleFilter,
  rowValue,
  valueText,
  viewProperties,
  visibleRows,
} from '../lib/databaseView';
import { changedPropertyPatch } from '../lib/databaseCells';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import { PageHeader } from './PageHeader';
import { Breadcrumb } from './Breadcrumb';
import { EmojiPicker } from './EmojiPicker';
import { PublishDialog } from './PublishDialog';
import { DocumentHistory } from './DocumentHistory';
import { DatabaseSurface } from './database/DatabaseSurface';
import { ViewSettings } from './database/ViewSettings';
import { PropertyEditor } from './database/PropertyEditor';
import { PropertyTypePicker } from './database/PropertyTypePicker';
import { RowDetail } from './database/RowDetail';
import { TitleAutofill } from './database/TitleAutofill';
import { TitleFilterChip } from './database/TitleFilterBar';
import type { CellChoice } from './database/CellValue';
import './database/database.css';
import './document-chrome.css';

interface Props {
  pageId: string;
  readOnly?: boolean;
  embedded?: boolean;
  publicLink?: boolean;
  theme?: 'light' | 'dark';
}
interface Pending {
  action: DbMutation;
  resolve: (value: DbData) => void;
  reject: (error: unknown) => void;
}
const icons = {
  table: Table2,
  board: Columns3,
  gallery: LayoutGrid,
  list: List,
  calendar: CalendarDays,
};
const mutationIdentity = (action: DbMutation) =>
  `${action.type}:${'id' in action ? action.id : 'row' in action ? action.row.id : 'property' in action ? action.property.id : 'view' in action ? action.view.id : ''}:${action.type === 'row.update' ? Object.keys(action.cells).sort().join(',') : action.type === 'view.column.resize' ? action.propertyId : action.type === 'property.option.add' ? action.option.id : ''}`;

function DatabasePanel({
  pageId,
  readOnly = false,
  embedded = false,
  publicLink = false,
  theme: suppliedTheme,
}: Props) {
  const { t } = useI18n(),
    context = useAppContext(),
    navigate = useNavigate();
  const theme = suppliedTheme ?? context.theme;
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<DbData | null>(null),
    [error, setError] = useState(''),
    [denied, setDenied] = useState(false),
    [saving, setSaving] = useState(false);
  const [workspaceId] = useState(api.getWorkspaceId);
  const selectionKey = `quilt.database.view:${context.user?.id ?? 'link'}:${workspaceId ?? 'link'}:${pageId}`;
  const [selected, setSelected] = useState(() => {
    try {
      return localStorage.getItem(selectionKey) ?? '';
    } catch {
      return '';
    }
  });
  const [query, setQuery] = useState(''),
    [localView, setLocalView] = useState<DbView | null>(null);
  const [viewDialog, setViewDialog] = useState<{
    view: DbView;
    creating?: boolean;
    tab?: string;
  } | null>(null);
  const [viewDrafts, setViewDrafts] = useState<
    Record<string, Partial<Pick<DbView, 'filters' | 'sorts'>>>
  >({});
  const [openFilter, setOpenFilter] = useState<{
    viewId: string;
    filterId: string;
    request: string;
  }>();
  const [applyingViewDraft, setApplyingViewDraft] = useState(false);
  const [propertyDialog, setPropertyDialog] = useState<DbProperty | 'new' | null>(null);
  const [placement, setPlacement] = useState<{
    viewId: string;
    anchorId: string;
    side: 'left' | 'right';
  }>();
  const [propertyPicker, setPropertyPicker] = useState<{
    viewId: string;
    propertyId: string;
    side: 'left' | 'right';
    anchor: HTMLElement;
  }>();
  const [propertyInitial, setPropertyInitial] = useState<{ type: DbPropertyType; name: string }>();
  const [autofill, setAutofill] = useState<DbProperty | null>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [share, setShare] = useState(false),
    [iconPicker, setIconPicker] = useState(false),
    [people, setPeople] = useState<CellChoice[]>([]);
  const shareButton = useRef<HTMLButtonElement>(null),
    iconArea = useRef<HTMLDivElement>(null);
  const base = useRef<DbData | null>(null),
    pending = useRef<Pending[]>([]),
    running = useRef(false),
    active = useRef(true),
    failed = useRef<DbMutation[]>([]);
  const actorId = context.user?.id;
  const publish = useCallback(() => {
    if (!active.current || !base.current) return;
    let snapshot = base.current;
    const inFlight = new Set(pending.current.map((entry) => mutationIdentity(entry.action)));
    for (const action of [
      ...failed.current.filter((action) => !inFlight.has(mutationIdentity(action))),
      ...pending.current.map((entry) => entry.action),
    ]) {
      try {
        snapshot = {
          ...applyDatabaseMutation(snapshot, action, actorId),
          computed: base.current.computed,
          errors: base.current.errors,
          relationOptions: base.current.relationOptions,
          rowIcons: base.current.rowIcons,
          permission: base.current.permission,
        };
      } catch {
        /* The server validates again against its current schema. */
      }
    }
    setData(snapshot);
    setSaving(pending.current.length > 0);
  }, [actorId]);
  const accept = useCallback(
    (next: DbData) => {
      if (!active.current) return;
      if (!base.current || next.revision >= base.current.revision) base.current = next;
      if (!failed.current.length) setError('');
      setDenied(false);
      publish();
    },
    [publish],
  );
  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    let fetching = false;
    const refresh = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const result = await api.fetchDatabase(pageId, controller.signal);
        if (!controller.signal.aborted) accept(result);
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(error instanceof Error ? error.message : t('dbx.loadFailed'));
          if (error instanceof api.ApiError && [403, 404].includes(error.status)) {
            setDenied(true);
            setData(null);
          }
        }
      } finally {
        fetching = false;
      }
    };
    void refresh();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 2000);
    window.addEventListener('focus', refresh);
    return () => {
      active.current = false;
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [pageId, accept, t]);
  useEffect(() => {
    if (!mobileNav) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMobileNav(false);
      }
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [mobileNav]);
  useEffect(() => {
    if (!iconPicker) return;
    const close = (event: MouseEvent) => {
      if (iconArea.current && !iconArea.current.contains(event.target as Node))
        setIconPicker(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [iconPicker]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (pending.current.length || failed.current.length) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);
  useEffect(() => {
    let current = true;
    if (workspaceId)
      void api
        .fetchWorkspace(workspaceId)
        .then((result) => {
          if (current)
            setPeople(
              result.members.map((member) => ({
                id: member.id,
                title: member.name || member.username,
              })),
            );
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [workspaceId]);
  const mutate = (action: DbMutation): Promise<DbData> =>
    new Promise((resolve, reject) => {
      pending.current.push({ action, resolve, reject });
      publish();
      if (running.current) return;
      running.current = true;
      void (async () => {
        while (pending.current.length) {
          const entry = pending.current[0];
          try {
            const next = await api.mutateDatabase(pageId, entry.action, workspaceId);
            pending.current.shift();
            failed.current = failed.current.filter(
              (action) => mutationIdentity(action) !== mutationIdentity(entry.action),
            );
            accept(next);
            entry.resolve(next);
          } catch (error) {
            pending.current.shift();
            failed.current = [
              ...failed.current.filter(
                (action) => mutationIdentity(action) !== mutationIdentity(entry.action),
              ),
              entry.action,
            ];
            if (active.current) {
              setError(error instanceof Error ? error.message : t('dbx.saveFailed'));
              if (error instanceof api.ApiError && [403, 404].includes(error.status)) {
                setDenied(true);
                setData(null);
              }
            }
            publish();
            entry.reject(error);
          }
        }
        running.current = false;
        publish();
      })();
    });
  const perform = (action: DbMutation) => {
    void mutate(action).catch(() => {});
  };
  const retryFailed = async () => {
    const actions = [...failed.current];
    for (const action of actions) {
      try {
        await mutate(action);
      } catch {
        return;
      }
    }
    if (!failed.current.length) setError('');
  };
  const permission = data?.permission;
  const canEdit =
    !denied && (permission ? permission === 'full' || permission === 'edit' : !readOnly);
  const canChangeMetadata = canEdit && !embedded;
  const savedView = data
    ? localView?.id === selected
      ? localView
      : (data.views.find((view) => view.id === selected) ??
        data.views.find((view) => view.id === data.defaultViewId) ??
        data.views[0])
    : null;
  const viewDraft = savedView ? viewDrafts[savedView.id] : undefined;
  const draftFilters = viewDraft?.filters;
  const view = savedView && {
    ...savedView,
    ...viewDraft,
    filters: draftFilters?.filter(isCompleteTitleFilter) ?? savedView.filters,
  };
  const setView = (id: string) => {
    setOpenFilter(undefined);
    setSelected(id);
    setLocalView(null);
    try {
      localStorage.setItem(selectionKey, id);
    } catch {
      /* Optional view preference. */
    }
  };
  const rowId = params.get('row'),
    row = data?.rows.find((row) => row.id === rowId);
  const showRow = (row: DbRow) => {
    const next = new URLSearchParams(params);
    next.set('row', row.id);
    setParams(next, { replace: true });
  };
  const closeRow = () => {
    const next = new URLSearchParams(params);
    next.delete('row');
    setParams(next, { replace: true });
  };
  const updateCell = (row: DbRow, property: DbProperty, value: DbValue) =>
    perform({ type: 'row.update', id: row.id, cells: { [property.id]: value } });
  const addRow = async (
    cells: Record<string, DbValue> = {},
    mode: 'inline' | 'page' = 'inline',
  ): Promise<DbRow | undefined> => {
    const now = new Date().toISOString(),
      row: DbRow = { id: crypto.randomUUID(), cells, createdAt: now, updatedAt: now };
    try {
      const result = await mutate({ type: 'row.add', row }),
        added = result.rows.find((entry) => entry.id === row.id);
      if (
        active.current &&
        added &&
        (mode === 'page' ||
          (view && !visibleRows(result, view, query).some((entry) => entry.id === row.id)))
      )
        showRow(added);
      return added;
    } catch {
      return undefined;
    }
  };
  const createOption = async (property: DbProperty, name: string): Promise<DbOption> => {
    const option: DbOption = { id: crypto.randomUUID(), name: name.trim(), color: 'gray' };
    const next = await mutate({ type: 'property.option.add', id: property.id, option });
    const saved = next.schema.properties
      .find((entry) => entry.id === property.id)
      ?.options?.find((entry) => entry.name === option.name);
    if (!saved) throw new Error(t('dbx.saveFailed'));
    return saved;
  };
  const upload = async (files: File[]) =>
    Promise.all(files.map(async (file) => (await api.uploadFile(file)).url));
  const choices: Record<string, CellChoice[]> = { ...data?.relationOptions };
  for (const property of data?.schema.properties ?? [])
    if (['person', 'created_by', 'last_edited_by'].includes(property.type))
      choices[property.id] = [
        ...people,
        ...(context.user && !people.some((person) => person.id === context.user?.id)
          ? [{ id: context.user.id, title: context.user.name || context.user.username }]
          : []),
      ];
  const viewLabel = (view: DbView) =>
    view.id === 'default' && view.name === 'Table' ? t('dbx.layout.table') : view.name;
  const saveView = async (view: DbView) => {
    if (!canEdit) {
      setLocalView(view);
      setSelected(view.id);
      return;
    }
    await mutate(
      viewDialog?.creating
        ? { type: 'view.add', view }
        : { type: 'view.update', id: view.id, patch: view },
    );
    clearViewDraft(view.id);
    setView(view.id);
  };
  const addView = () => {
    if (!data || !view) return;
    setViewDialog({
      creating: true,
      view: {
        ...structuredClone(view),
        id: crypto.randomUUID(),
        name: t('dbx.newView'),
        filters: [],
        sorts: [],
      },
    });
  };
  const editView = (tab: string) => {
    if (view) setViewDialog({ view, tab });
  };
  const metadata = context.pages[pageId];
  if (!data || !view || denied)
    return (
      <div className="qdb-loading">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" onClick={() => window.location.reload()}>
              {t('dbx.retry')}
            </button>
          </>
        ) : (
          t('common.loading')
        )}
      </div>
    );
  const displayData = { ...data, relationOptions: choices };
  function clearViewDraft(id: string) {
    setViewDrafts((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setOpenFilter((current) => (current?.viewId === id ? undefined : current));
  }
  const updateViewDraft = (patch: Partial<Pick<DbView, 'filters' | 'sorts'>>) =>
    setViewDrafts((current) => ({ ...current, [view.id]: { ...current[view.id], ...patch } }));
  const shownFilters = draftFilters ?? view.filters;
  const titleProperty = data.schema.properties.find((property) => property.type === 'title');
  const grouping =
    view.type === 'table'
      ? data.schema.properties.find((property) => property.id === view.groupBy)
      : undefined;
  const titleFilters = shownFilters.filter((filter) => filter.propertyId === titleProperty?.id);
  const titleSort = viewDraft?.sorts?.find((sort) => sort.propertyId === titleProperty?.id);
  const draftChanged =
    !!viewDraft &&
    (JSON.stringify(view.filters) !== JSON.stringify(savedView?.filters) ||
      JSON.stringify(view.sorts) !== JSON.stringify(savedView?.sorts));
  const selectTitleFilter = (property: DbProperty) => {
    let filter = shownFilters.find((filter) => filter.propertyId === property.id);
    if (!filter) {
      if (shownFilters.length >= 50) {
        editView('filters');
        return;
      }
      filter = {
        id: crypto.randomUUID(),
        propertyId: property.id,
        operator: 'contains',
        value: '',
      };
      updateViewDraft({ filters: [...shownFilters, filter] });
    }
    setOpenFilter({ viewId: view.id, filterId: filter.id, request: crypto.randomUUID() });
  };
  const changeTitleFilter = (next: DbFilter) => {
    updateViewDraft({
      filters: shownFilters.map((filter) => (filter.id === next.id ? next : filter)),
    });
    setOpenFilter(undefined);
  };
  const applyViewDraft = async () => {
    if (applyingViewDraft || !draftChanged) return;
    setApplyingViewDraft(true);
    try {
      await mutate({
        type: 'view.update',
        id: view.id,
        patch: {
          ...(viewDraft?.filters && { filters: view.filters }),
          ...(viewDraft?.sorts && { sorts: view.sorts }),
        },
      });
      setViewDrafts((current) => {
        if (current[view.id] !== viewDraft) return current;
        const next = { ...current };
        delete next[view.id];
        return next;
      });
    } catch {
      // The shared database mutation banner already reports the failure.
    } finally {
      setApplyingViewDraft(false);
    }
  };
  const content = (
    <>
      {error && (
        <div className="qdb-error-banner" role="alert">
          <span>{error}</span>
          {failed.current.length > 0 && (
            <button type="button" onClick={() => void retryFailed()}>
              {t('dbx.retry')}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              failed.current = [];
              setError('');
              publish();
            }}
          >
            {t(failed.current.length ? 'dbx.discardChanges' : 'dbx.close')}
          </button>
        </div>
      )}
      <div className="qdb-toolbar">
        <div className="qdb-view-tabs" role="tablist" aria-label={t('dbx.views')}>
          {data.views.map((entry) => {
            const Icon = icons[entry.type];
            return (
              <button
                type="button"
                role="tab"
                key={entry.id}
                aria-selected={entry.id === view.id}
                onClick={() => setView(entry.id)}
              >
                <Icon size={15} />
                {viewLabel(entry)}
              </button>
            );
          })}
          {canEdit && (
            <button type="button" aria-label={t('dbx.newView')} onClick={addView}>
              <Plus size={16} />
            </button>
          )}
        </div>
        <div className="qdb-tools">
          <button
            type="button"
            className={view.filters.length ? 'active' : ''}
            onClick={() => editView('filters')}
          >
            <Filter size={14} />
            {t('dbx.filters')}
            {view.filters.length ? ` ${view.filters.length}` : ''}
          </button>
          <button
            type="button"
            className={view.sorts.length ? 'active' : ''}
            onClick={() => editView('sorts')}
          >
            <ArrowDownUp size={14} />
            {t('dbx.sorts')}
            {view.sorts.length ? ` ${view.sorts.length}` : ''}
          </button>
          <label className="qdb-search">
            <Search size={14} />
            <input
              aria-label={t('dbx.searchRows')}
              placeholder={t('dbx.searchRows')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <button
            type="button"
            aria-label={t('dbx.viewSettings')}
            onClick={() => editView('layout')}
          >
            <MoreHorizontal size={17} />
          </button>
          {canEdit && (
            <button type="button" className="qdb-primary" onClick={() => void addRow({}, 'page')}>
              <Plus size={14} />
              {t('dbx.newRow')}
            </button>
          )}
        </div>
      </div>
      {canEdit && (grouping || titleFilters.length > 0 || !!titleSort || draftChanged) && (
        <div className="qdb-quick-view" aria-label={t('dbx.header.quickSettings')}>
          {grouping && (
            <div className="qdb-group-setting">
              <Columns3 size={13} aria-hidden="true" />
              <span>{t('dbx.groupedBy', { name: grouping.name })}</span>
              <button
                type="button"
                aria-label={t('dbx.header.ungroup')}
                title={t('dbx.header.ungroup')}
                onClick={() =>
                  perform({ type: 'view.update', id: view.id, patch: { groupBy: '' } })
                }
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
          {titleProperty &&
            titleFilters.map((filter) => (
              <TitleFilterChip
                key={filter.id}
                filter={filter}
                property={titleProperty}
                openRequest={
                  openFilter?.viewId === view.id && openFilter.filterId === filter.id
                    ? openFilter.request
                    : undefined
                }
                onChange={changeTitleFilter}
                onRemove={() => {
                  updateViewDraft({
                    filters: shownFilters.filter((current) => current.id !== filter.id),
                  });
                  setOpenFilter(undefined);
                }}
              />
            ))}
          {titleSort && (
            <button
              type="button"
              className="qdb-quick-filter-chip"
              onClick={() => editView('sorts')}
            >
              <ArrowDownUp size={13} aria-hidden="true" />
              {titleProperty?.name}
              <span>{t(titleSort.direction === 'asc' ? 'dbx.ascending' : 'dbx.descending')}</span>
            </button>
          )}
          {draftChanged && (
            <div className="qdb-quick-view-actions">
              <button
                type="button"
                className="qdb-text-button"
                disabled={applyingViewDraft}
                onClick={() => clearViewDraft(view.id)}
              >
                {t('dbx.header.resetView')}
              </button>
              <button
                type="button"
                className="qdb-text-button"
                disabled={applyingViewDraft}
                onClick={() => void applyViewDraft()}
              >
                {t('dbx.header.saveForEveryone')}
              </button>
            </div>
          )}
        </div>
      )}
      <DatabaseSurface
        key={view.id}
        data={displayData}
        view={view}
        query={query}
        readOnly={!canEdit}
        choices={choices}
        onOpenRow={showRow}
        onUpdate={updateCell}
        onAdd={addRow}
        onProperty={(property) => {
          setPlacement(undefined);
          setPropertyDialog(property);
        }}
        titleActions={{
          updateProperty: (property, patch) =>
            perform({ type: 'property.update', id: property.id, patch }),
          updateView: (patch) => perform({ type: 'view.update', id: view.id, patch }),
          filter: selectTitleFilter,
          sort: (sorts) => updateViewDraft({ sorts }),
          insert: (property, side, anchor) =>
            setPropertyPicker({ viewId: view.id, propertyId: property.id, side, anchor }),
          autofill: context.user ? setAutofill : undefined,
        }}
        onUpload={upload}
        onCreateOption={createOption}
        onResize={(property, width) =>
          mutate({ type: 'view.column.resize', id: view.id, propertyId: property.id, width })
        }
        onDelete={(row) => perform({ type: 'row.delete', id: row.id })}
        onDuplicate={(row) =>
          perform({ type: 'row.duplicate', id: row.id, newId: crypto.randomUUID() })
        }
        onAggregate={(property, operation) => {
          const aggregations = { ...view.aggregations };
          if (operation) aggregations[property.id] = operation;
          else delete aggregations[property.id];
          perform({ type: 'view.update', id: view.id, patch: { aggregations } });
        }}
      />
      {canEdit && view.type !== 'table' && (
        <div className="qdb-bottom">
          <button type="button" onClick={() => setPropertyDialog('new')}>
            <Plus size={14} />
            {t('dbx.addProperty')}
          </button>
        </div>
      )}
    </>
  );
  return (
    <>
      {!embedded && (
        <header className="document-topbar">
          <button
            type="button"
            className="qdb-mobile-nav"
            aria-label={t('dbx.navigation')}
            aria-expanded={mobileNav}
            onClick={() => setMobileNav((value) => !value)}
          >
            <Menu size={18} />
          </button>
          <div className="document-topbar-breadcrumb">
            <Breadcrumb pageId={pageId} inline />
          </div>
          <div className="document-topbar-actions">
            <DocumentHistory
              pageId={pageId}
              updatedAt={metadata?.updatedAt ?? Date.now()}
              client={null}
              pending={saving}
              saving={saving}
              readOnly={!canEdit}
            />
            <button
              ref={shareButton}
              className="document-share-trigger"
              onClick={() => setShare((value) => !value)}
              aria-expanded={share}
            >
              {t('publish.share')}
            </button>
          </div>
        </header>
      )}
      {mobileNav && (
        <button
          type="button"
          className="qdb-mobile-backdrop"
          aria-label={t('dbx.closeNavigation')}
          onClick={() => setMobileNav(false)}
        />
      )}
      <section
        className={`qdb-page${embedded ? ' qdb-embedded' : ''}`}
        data-theme={theme}
        aria-busy={saving}
      >
        {!embedded && (
          <div className="qdb-page-heading">
            <div className="page-toolbar">
              {!metadata?.icon && canChangeMetadata && (
                <button
                  type="button"
                  className="page-toolbar-btn"
                  onClick={() => setIconPicker(true)}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                    <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.25" />
                    <circle cx="5.5" cy="6.5" r="1" fill="currentColor" />
                    <circle cx="10.5" cy="6.5" r="1" fill="currentColor" />
                    <path
                      d="M5 10c.8 1.2 2 1.8 3 1.8s2.2-.6 3-1.8"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                    />
                  </svg>
                  {t('editor.icon.add')}
                </button>
              )}
            </div>
            <div ref={iconArea} className="page-icon-area">
              {metadata?.icon && (
                <button
                  type="button"
                  className="page-icon-lg"
                  disabled={!canChangeMetadata}
                  onClick={() => setIconPicker((value) => !value)}
                >
                  {metadata.icon}
                </button>
              )}
              {iconPicker && canChangeMetadata && (
                <EmojiPicker
                  onSelect={(icon) => context.updatePage(pageId, { icon })}
                  onRemove={
                    metadata?.icon ? () => context.updatePage(pageId, { icon: '' }) : undefined
                  }
                  onClose={() => setIconPicker(false)}
                />
              )}
            </div>
            <PageHeader pageId={pageId} readOnly={!canEdit} />
          </div>
        )}
        {content}
      </section>
      {canEdit && propertyPicker?.viewId === view.id && (
        <PropertyTypePicker
          anchor={propertyPicker.anchor}
          side={propertyPicker.side}
          onClose={() => setPropertyPicker(undefined)}
          onSelect={(type) => {
            const position = {
              viewId: propertyPicker.viewId,
              anchorId: propertyPicker.propertyId,
              side: propertyPicker.side,
            };
            const label = t(`dbx.property.type.${type}`);
            const names = new Set(data.schema.properties.map((property) => property.name));
            let name = label;
            for (let index = 2; names.has(name); index++) name = `${label} ${index}`;
            setPropertyPicker(undefined);
            if (['formula', 'relation', 'rollup'].includes(type)) {
              setPlacement(position);
              setPropertyInitial({ type, name });
              setPropertyDialog('new');
            } else {
              perform({
                type: 'property.add',
                property: { id: crypto.randomUUID(), type, name },
                placement: position,
              });
              propertyPicker.anchor.focus({ preventScroll: true });
            }
          }}
        />
      )}
      {propertyDialog && (
        <PropertyEditor
          initialType={propertyInitial?.type}
          initialName={propertyInitial?.name}
          property={propertyDialog === 'new' ? undefined : propertyDialog}
          data={data}
          databases={Object.values(context.pages)
            .filter((page) => page.type === 'database' && !page.wrappedKey)
            .map((page) => ({ id: page.id, title: page.title || t('common.untitled') }))}
          loadDatabase={api.fetchDatabase}
          onSave={async (property) => {
            await mutate(
              propertyDialog === 'new'
                ? { type: 'property.add', property, placement }
                : {
                    type: 'property.update',
                    id: property.id,
                    patch: changedPropertyPatch(propertyDialog, property),
                  },
            );
          }}
          onDelete={
            propertyDialog !== 'new' && propertyDialog.type !== 'title'
              ? async () => {
                  await mutate({ type: 'property.delete', id: propertyDialog.id });
                }
              : undefined
          }
          onClose={() => {
            setPropertyDialog(null);
            setPropertyInitial(undefined);
            setPlacement(undefined);
          }}
        />
      )}
      {viewDialog && (
        <ViewSettings
          key={viewDialog.view.id}
          data={data}
          view={viewDialog.view}
          creating={viewDialog.creating}
          initialTab={viewDialog.tab}
          readOnly={!canEdit}
          onSave={saveView}
          onDelete={
            canEdit && !viewDialog.creating && data.views.length > 1
              ? async () => {
                  const next = await mutate({ type: 'view.delete', id: viewDialog.view.id });
                  setView(next.defaultViewId);
                }
              : undefined
          }
          onClose={() => setViewDialog(null)}
        />
      )}
      {autofill && canEdit && (
        <TitleAutofill
          property={autofill}
          onClose={() => setAutofill(null)}
          rows={visibleRows(displayData, view, query)
            .filter((row) => !String(row.cells[autofill.id] ?? '').trim())
            .map((row) => ({
              id: row.id,
              context: viewProperties(displayData, view)
                .filter((property) =>
                  [
                    'text',
                    'number',
                    'select',
                    'status',
                    'multi_select',
                    'date',
                    'checkbox',
                  ].includes(property.type),
                )
                .map((property) => {
                  const value = valueText(
                    displayData,
                    property,
                    rowValue(displayData, row, property),
                  );
                  return value ? `${property.name}: ${value}` : '';
                })
                .filter(Boolean)
                .join('\n')
                .slice(0, 2000),
            }))}
          onFill={async (id, title) => {
            const current = base.current?.rows.find((row) => row.id === id);
            if (!current || String(current.cells[autofill.id] ?? '').trim()) return false;
            const next = await mutate({ type: 'row.fillTitle', id, title });
            return next.rows.find((row) => row.id === id)?.cells[autofill.id] === title;
          }}
        />
      )}
      {row && (
        <RowDetail
          key={row.id}
          databaseId={pageId}
          row={row}
          data={data}
          readOnly={!canEdit}
          publicLink={publicLink}
          theme={theme}
          choices={choices}
          onUpload={upload}
          onCreateOption={createOption}
          onChange={(propertyId, value) =>
            perform({ type: 'row.update', id: row.id, cells: { [propertyId]: value } })
          }
          onClose={closeRow}
          onOpenPage={(pageId) => {
            closeRow();
            void (async () => {
              await context.refreshPages();
              navigate(`${publicLink ? '/l' : ''}/${pageId}`);
            })();
          }}
        />
      )}
      {share && (
        <PublishDialog
          pageId={pageId}
          title={metadata?.title || data.title || t('common.untitled')}
          getContent={() => JSON.stringify(data)}
          onClose={() => setShare(false)}
          anchorRef={shareButton}
        />
      )}
    </>
  );
}
export function DatabaseView(props: Props) {
  return <DatabasePanel key={props.pageId} {...props} />;
}
