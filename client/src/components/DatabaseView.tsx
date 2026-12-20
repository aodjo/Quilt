import { PageIconMark } from './PageIconMark';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DatabasePeekOrder } from './database/useDatabasePeekOrder';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Plus,
  Columns3,
  MessageCircle,
  X,
} from 'lucide-react';
import * as api from '../lib/api';
import { databaseButtonExecution } from '../../../worker/src/lib/database-button';
import type {
  DbData,
  DbFilter,
  DbMutation,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from '../lib/api';
import {
  applyDatabaseMutation,
  databaseRowDescendants,
  resolveDatabaseRowTemplate,
  structureLockedFor,
} from '../../../worker/src/lib/database';
import {
  databaseRowLayoutTabRelation,
  databaseRowLayoutTabRows,
} from '../../../worker/src/lib/database-row-layout';
import {
  DATABASE_FILTER_LIMIT,
  pruneDatabaseSorts,
  type DbChartSlice,
  type DbFilterExpression,
  type DbTemplate,
} from '../../../worker/src/lib/database-types';
import type { DbTemplateRepeat } from '../../../worker/src/lib/database-recurrence';
import { visibleDatabaseSourceViews, type DatabaseSourceView } from '../../../worker/src/lib/database-linked';
import { DatabaseDataSources } from './database/DatabaseDataSources';
import { LinkedDatabaseBlock } from './database/LinkedDatabaseBlock';
import {
  countFilterExpressions, filterConditions, isFilterGroup, pruneFilterExpressions,
} from '../../../worker/src/lib/database-filters';
import {
  createDatabaseOption,
  databaseViewPath,
  databaseViewPreferenceKey,
  databaseViewRowOrder,
  isCompleteDatabaseFilter,
  readDatabaseViewPreference,
  rowOpenMode,
  seedNewRowStatus,
  visibleRows,
} from '../lib/databaseView';
import { getGroupProperty } from '../lib/databaseGrouping';
import { canDuplicateDatabaseProperty, changedPropertyPatch, changedViewPatch } from '../lib/databaseCells';
import { advancedColumnFilter, newColumnFilter } from '../lib/databaseColumnFilters';
import { computedDatabaseDateProperties } from '../lib/databaseDateFilters';
import { databaseSourceRestored, linkedDatabasePages, notifyLinkedDatabaseViewCopied } from '../lib/linkedDatabasePages';
import { onDatabaseRowPlacement } from '../lib/databaseRowPlacement';
import { useAppContext } from '../App';
import { useI18n } from '../i18n';
import { useOptionalWorkspaces } from '../workspaces';
import { PageHeader } from './PageHeader';
import { Breadcrumb } from './Breadcrumb';
import { WorkspaceNavigationButton } from './WorkspaceNavigation';
import { PageArchiveBanner } from './PageArchiveBanner';
import { EmojiPicker } from './EmojiPicker';
import { PublishDialog } from './PublishDialog';
import { Comments } from './Comments';
import { DocumentHistory, type DocumentHistoryHandle } from './DocumentHistory';
import { useCommentPermalink } from '../hooks/useCommentPermalink';
import { pageArchiveChanged, usePageArchive } from '../hooks/usePageArchive';
import { commentNotificationIds, usePageComments } from '../hooks/usePageComments';
import { DatabaseSurface } from './database/DatabaseSurface';
import type { ReorderTableRow } from './database/TableGrid';
import { DatabaseFormView } from './database/DatabaseForm';
import type { ChangeOptionColor } from './database/CellValue';
import type { DbRowOpenMode } from '../../../worker/src/lib/database-types';
import { databaseButtonDestination, type RunDatabaseRowButton } from './database/DatabaseButtonCell';
import { databaseButtonNavigationOptions } from './database/DatabaseButtonConfirmation';
import { DatabaseViewActionDialog } from './database/DatabaseViewActionDialog';
import { DatabaseViewTabs } from './database/DatabaseViewTabs';
import { canPinSidebarView } from '../../../worker/src/lib/sidebar-types';
import { sidebarPinAction, useSidebarLayout } from '../hooks/useSidebarLayout';
import { DatabaseNewRow } from './database/DatabaseNewRow';
import { DatabaseToolbar } from './database/DatabaseToolbar';
import { DatabasePageMenu } from './database/DatabasePageMenu';
import { usePageViewRecording } from '../hooks/usePageViewRecording';
import { useOpenRelatedDatabaseRow } from './database/useOpenRelatedDatabaseRow';
import { DatabaseTemplateEditor } from './database/DatabaseTemplateEditor';
import { DatabaseTemplateRepeatDialog } from './database/DatabaseTemplateRepeatDialog';
import { ViewSettings, type DatabaseViewSettingsChanges } from './database/ViewSettings';
import { PropertyEditor } from './database/PropertyEditor';
import { PropertyTypePicker } from './database/PropertyTypePicker';
import { RowDetail, RelatedRowPeekStatus } from './database/RowDetail';
import { canMoveDatabaseRow, databaseRowMoveItem, DatabaseRowMoveDialog, type DatabaseRowMoveItem } from './database/DatabaseRowMoveDialog';
import type { DatabaseRowSidebarTarget } from '../lib/databaseRowSidebarDrag';
import { RowLayoutDialog } from './database/RowLayoutDialog';
import { PublicRowLayoutView } from './database/PublicRowLayoutView';
import { PropertyCommentDialog, RowDiscussionDialog } from './database/RowComments';
import { useDatabaseDiscussionCounts } from './database/useDatabaseDiscussionCounts';
import { canCommentOnProperty, supportsPropertyComments } from '../../../worker/src/lib/database-property-comments';
import { RowHierarchyDialog } from './database/RowHierarchyDialog';
import { ColumnQuickSettings } from './database/ColumnQuickSettings';
import { DatabaseFilterPicker } from './database/DatabaseFilterPicker';
import { useDatabaseChoices } from './database/useDatabaseChoices';
import { useDatabaseRowHistory } from './database/useDatabaseRowHistory';
import { useDatabaseHistoryShortcuts } from './database/useDatabaseHistoryShortcuts';
import './database/database.css';
import './document-chrome.css';

interface RowRelationScope {
  databaseId: string;
  rowId: string;
  propertyId: string;
}

interface Props {
  pageId: string;
  readOnly?: boolean;
  embedded?: boolean;
  publicLink?: boolean;
  startDashboardEditing?: boolean;
  publicRowLayout?: DbData['rowLayoutTabs'];
  publicCommentUser?: api.User;
  theme?: 'light' | 'dark';
  fixedViewId?: string;
  rowRelationScope?: RowRelationScope;
  beforeOpenRow?: () => Promise<boolean>;
  relatedPreview?: { rowId: string; onClose: () => void; onOpenRow: (rowId: string) => void };
}
interface Pending {
  action: DbMutation;
  pairedDelete: boolean;
  resolve: (value: DbData) => void;
  reject: (error: unknown) => void;
}
type ViewDisplay = 'both' | 'icon' | 'text';

function mutationIdentity(action: DbMutation) {
  let id = 'id' in action ? action.id : '';
  let target = '';
  switch (action.type) {
    case 'row.add': id = action.row.id; break;
    case 'property.add': id = action.property.id; break;
    case 'template.add': id = action.template.id; break;
    case 'view.add': id = action.view.id; break;
    case 'property.duplicate':
    case 'view.duplicate': target = action.newId; break;
    case 'database.lock': target = action.scope; break;
    case 'database.propertyVisibility':
    case 'database.rowProperty.pin': target = action.propertyId; break;
    case 'database.rowProperty.move':
      id = action.propertyId;
      target = action.scope ?? 'list';
      break;
    case 'database.rowProperty.section':
      id = action.operation.type === 'assign' ? action.operation.propertyId : action.operation.id;
      target = action.operation.type;
      break;
    case 'database.rowPage.options': target = Object.keys(action.patch).sort().join(','); break;
    case 'database.rowProperty.module':
      id = action.operation.propertyId;
      target = action.operation.type;
      break;
    case 'database.rowLayout.tabs':
      id = action.operation.type === 'add' ? action.operation.tab.id
        : action.operation.type === 'mode' ? '' : action.operation.id;
      target = action.operation.type;
      break;
    case 'row.update': target = Object.keys(action.cells).sort().join(','); break;
    case 'row.bulkUpdate': target = JSON.stringify([[...action.ids].sort(), Object.keys(action.cells).sort(), action.mode]); break;
    case 'row.bulkDelete': target = JSON.stringify([...action.ids].sort()); break;
    case 'row.bulkDuplicate': target = JSON.stringify(action.rows.map(({ newId }) => newId).sort()); break;
    case 'row.paste': id = action.requestId; break;
    case 'row.history': id = action.requestId; break;
    case 'view.conditionalColor': {
      const operation = action.operation;
      target = `${operation.type}:${operation.type === 'add' ? operation.rule.condition.id : operation.id}`;
      break;
    }
    case 'view.update':
      target = [
        ...Object.keys(action.patch).sort(),
        ...(action.subItemsEnabled !== undefined ? ['database.subItems'] : []),
        ...(action.dependencies !== undefined ? ['database.dependencies'] : []),
      ].join(',');
      break;
    case 'row.dependency': target = action.predecessorId; break;
    case 'template.default':
      return action.viewId ? `${action.type}:view:${action.viewId}` : `${action.type}:database`;
    case 'template.duplicate': target = action.newId; break;
    case 'view.chart.group.visibility':
      target = JSON.stringify([action.axis, action.propertyId, action.dateBucket, action.key]);
      break;
    case 'view.row.move': target = action.rowId ?? JSON.stringify(action.rowIds); break;
    case 'view.row.boardMove': target = action.rowId; break;
    case 'view.row.order': break;
    case 'view.row.groupMove': target = JSON.stringify(action.rowIds); break;
    case 'view.row.parentMove': target = JSON.stringify(action.rowIds); break;
    case 'view.column.resize':
    case 'view.timeline.column.move':
    case 'view.timeline.column.aggregate': target = action.propertyId; break;
    case 'property.option.add': target = action.option.id; break;
    case 'property.option.color': target = action.optionId; break;
  }
  return `${action.type}:${id}:${target}`;
}

function DatabasePanel({
  pageId,
  readOnly = false,
  embedded = false,
  publicLink = false,
  publicRowLayout,
  publicCommentUser,
  theme: suppliedTheme,
  fixedViewId,
  startDashboardEditing,
  rowRelationScope,
  beforeOpenRow,
  relatedPreview,
}: Props) {
  const { t } = useI18n(),
    context = useAppContext(),
    navigate = useNavigate();
  const workspace = useOptionalWorkspaces()?.active;
  const theme = suppliedTheme ?? context.theme;
  const sidebarLayout = useSidebarLayout();
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<DbData | null>(null),
    [error, setError] = useState(''),
    [denied, setDenied] = useState(false),
    [saving, setSaving] = useState(false);
  const [linkedViews, setLinkedViews] = useState<DatabaseSourceView[]>([]);
  const [linkedViewsReady, setLinkedViewsReady] = useState(false);
  const [retiredInSources, setPrimaryRetired] = useState(false);
  const primaryRetiredInContent = !!data?.primaryRetired;
  const primaryRetired = retiredInSources || primaryRetiredInContent;
  const [showDataSources, setShowDataSources] = useState(false);
  const [linkedSettings, setLinkedSettings] = useState<{ id: string; request: string }>();
  const linkedRead = useRef(0);
  const [workspaceId] = useState(api.getWorkspaceId);
  const selectionKey = databaseViewPreferenceKey(pageId, context.user?.id, workspaceId);
  const displayKey = `${selectionKey}:display`;
  const [selected, setSelected] = useState(() => readDatabaseViewPreference(selectionKey));
  const [viewDisplay, setViewDisplay] = useState<ViewDisplay>(() => {
    try {
      const value = localStorage.getItem(displayKey);
      if (value === 'icon' || value === 'text') return value;
    } catch {
      /* Optional view preference. */
    }
    return 'both';
  });
  const [viewAction, setViewAction] = useState<{
    id: string;
    label: string;
    mode: 'rename' | 'delete' | 'deleteForm';
  }>();
  const [newFormSettingsView, setNewFormSettingsView] = useState<string>();
  const [newDashboardView, setNewDashboardView] = useState<string | undefined>(startDashboardEditing ? 'default' : undefined);
  const [copiedViewLink, setCopiedViewLink] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [query, setQuery] = useState(''),
    [localView, setLocalView] = useState<DbView | null>(null);
  const [viewDialog, setViewDialog] = useState<{
    view: DbView;
    savedView?: DbView;
    creating?: boolean;
    tab?: string;
    anchor?: HTMLElement;
  } | null>(null);
  const [viewDrafts, setViewDrafts] = useState<
    Record<string, Partial<Pick<DbView, 'filters' | 'sorts'>>>
  >({});
  const [openFilter, setOpenFilter] = useState<{
    viewId: string;
    filterId: string;
    request: string;
  }>();
  const [collapsedFilterView, setCollapsedFilterView] = useState<string>();
  const [applyingViewDraft, setApplyingViewDraft] = useState(false);
  const [propertyDialog, setPropertyDialog] = useState<DbProperty | 'new' | null>(null);
  const [propertyToDelete, setPropertyToDelete] = useState<DbProperty>();
  const [placement, setPlacement] = useState<{
    viewId: string;
    anchorId: string;
    side: 'left' | 'right';
  }>();
  const [propertyPicker, setPropertyPicker] = useState<{
    viewId: string;
    placement?: NonNullable<Extract<DbMutation, { type: 'property.add' }>['placement']>;
    anchor: HTMLElement;
  }>();
  const [propertyInitial, setPropertyInitial] = useState<DbProperty>();
  const [templateDialog, setTemplateDialog] = useState<{
    template: DbTemplate;
    creating: boolean;
  }>();
  const [repeatDialog, setRepeatDialog] = useState<{
    template: DbTemplate;
    repeat: DbTemplateRepeat | null;
  }>();
  const repeatRequest = useRef<AbortController>(null);
  const [hierarchyDialog, setHierarchyDialog] = useState<{
    id: string;
    mode: 'parent' | 'delete';
  }>();
  const [showRowLayout, setShowRowLayout] = useState(false);
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [rowOpenError, setRowOpenError] = useState('');
  const [rowMove, setRowMove] = useState<{ items: DatabaseRowMoveItem[]; opened: boolean; target?: DatabaseRowSidebarTarget }>();
  const [discussion, setDiscussion] = useState<{ rowId: string; propertyId?: string; childId: string; viewId: string }>();
  const openingDiscussion = useRef<symbol | undefined>(undefined);
  const navigatingRow = useRef(false);
  const peekOrder = useRef<DatabasePeekOrder>(undefined);
  const flushRow = useRef<(() => Promise<boolean>) | null>(null);
  const registerRowFlush = useCallback((flush: (() => Promise<boolean>) | null) => {
    flushRow.current = flush;
  }, []);
  const [share, setShare] = useState(false),
    [iconPicker, setIconPicker] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null),
    iconArea = useRef<HTMLDivElement>(null);
  const databaseSection = useRef<HTMLElement>(null);
  const documentHistory = useRef<DocumentHistoryHandle>(null);
  const base = useRef<DbData | null>(null),
    pending = useRef<Pending[]>([]),
    running = useRef(false),
    active = useRef(true),
    failed = useRef<DbMutation[]>([]);
  const actorId = context.user?.id;
  const openRelatedRow = useOpenRelatedDatabaseRow(data, {
    sourceId: pageId,
    workspaceId,
    enabled: !!actorId && !publicLink,
    beforeOpen: async () => {
      if (beforeOpenRow && !await beforeOpenRow()) return false;
      return await (flushRow.current?.() ?? true) && !pending.current.length && !failed.current.length;
    },
    onError: setRowOpenError,
  });
  const hasDatabaseSources = !!actorId && !publicLink && !fixedViewId && !relatedPreview;
  const refreshLinkedViews = useCallback(async (signal?: AbortSignal) => {
    const readId = ++linkedRead.current;
    const { views, primaryRetired } = await api.fetchDatabaseSourceViews(pageId, signal);
    if (!signal?.aborted && readId === linkedRead.current) {
      setLinkedViews(views);
      setPrimaryRetired(!!primaryRetired);
      setLinkedViewsReady(true);
    }
  }, [pageId]);
  useEffect(() => {
    if (!hasDatabaseSources) return;
    const controller = new AbortController();
    const load = () => void refreshLinkedViews(controller.signal).catch((reason) => {
      if (controller.signal.aborted) return;
      setLinkedViewsReady(true);
      if (reason instanceof api.ApiError && [403, 404].includes(reason.status)) setLinkedViews([]);
    });
    load();
    window.addEventListener('focus', load);
    const onSourceRestored = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === pageId) load();
    };
    window.addEventListener(databaseSourceRestored, onSourceRestored);
    return () => {
      controller.abort();
      window.removeEventListener('focus', load);
      window.removeEventListener(databaseSourceRestored, onSourceRestored);
    };
  }, [hasDatabaseSources, pageId, refreshLinkedViews]);
  useEffect(() => {
    if (hasDatabaseSources && linkedViewsReady && retiredInSources !== primaryRetiredInContent)
      void refreshLinkedViews().catch(() => undefined);
  }, [hasDatabaseSources, linkedViewsReady, primaryRetiredInContent, refreshLinkedViews, retiredInSources]);
  const updateLinkedView = useCallback((id: string, view: Pick<DbView, 'id' | 'name' | 'type'>) => {
    setLinkedViews((current) => {
      const old = current.find((entry) => entry.id === id);
      if (!old?.view || (old.view.name === view.name && old.view.type === view.type)) return current;
      return current.map((entry) => entry !== old ? entry : { ...entry, view: { id: view.id, name: view.name, type: view.type } });
    });
  }, []);
  const showArchiveView = !!actorId && !publicLink && !fixedViewId;
  const pageArchive = usePageArchive(!embedded && showArchiveView ? pageId : undefined, context.pages[pageId]?.archive);
  const rowArchiveRequest = useRef<AbortController>(null);
  const publish = useCallback(() => {
    if (!active.current || !base.current) return;
    let snapshot = base.current;
    const inFlight = new Set(pending.current.map((entry) => mutationIdentity(entry.action)));
    for (const action of [
      ...failed.current.filter((action) => !inFlight.has(mutationIdentity(action))),
      ...pending.current.filter((entry) => !entry.pairedDelete).map((entry) => entry.action),
    ]) {
      // Keep the saved layout visible while a layout change awaits confirmation or retry.
      if (action.type === 'database.propertyVisibility' ||
          action.type === 'database.rowProperty.move' || action.type === 'database.rowProperty.pin' ||
          action.type === 'database.rowProperty.section' || action.type === 'database.rowProperty.placement' ||
          action.type === 'property.relationDisplay' ||
          action.type === 'property.relationInverse' ||
          (action.type === 'property.add' && action.inverseName !== undefined) ||
          action.type === 'database.rowPage.options' || action.type === 'row.pageWidth' ||
          action.type === 'database.rowProperty.module' || action.type === 'database.rowLayout.reset') continue;
      try {
        snapshot = {
          ...applyDatabaseMutation(snapshot, action, actorId),
          computed: base.current.computed,
          errors: base.current.errors,
          relationOptions: base.current.relationOptions,
          relationCreatePermissions: base.current.relationCreatePermissions,
          rowIcons: base.current.rowIcons,
          permission: base.current.permission,
        };
      } catch {
        /* The server validates again against its current schema. */
      }
    }
    if (snapshot !== base.current) {
      const hiddenReferences = new Map(base.current.schema.properties
        .filter(({ relation }) => relation?.hiddenRowIds?.length)
        .map(({ id, relation }) => [id, relation]));
      if (hiddenReferences.size) snapshot = { ...snapshot, schema: { ...snapshot.schema,
        properties: snapshot.schema.properties.map((property) => {
          const saved = hiddenReferences.get(property.id);
          const relation = property.relation;
          return saved && relation?.databaseId === saved.databaseId
            ? { ...property, relation: { ...relation, hiddenRowIds: saved.hiddenRowIds } } : property;
        }),
      } };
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
    let refreshAgain = false;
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
        if (refreshAgain && !controller.signal.aborted) {
          refreshAgain = false;
          void refresh();
        }
      }
    };
    const requestRefresh = () => {
      if (fetching) refreshAgain = true;
      else void refresh();
    };
    const onSourceRestored = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === pageId) requestRefresh();
    };
    void refresh();
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 2000);
    window.addEventListener('focus', refresh);
    if (!publicLink) {
      window.addEventListener(pageArchiveChanged, requestRefresh);
      window.addEventListener(databaseSourceRestored, onSourceRestored);
    }
    const stopWatchingMoves = publicLink ? undefined : onDatabaseRowPlacement(workspaceId, pageId, requestRefresh);
    return () => {
      active.current = false;
      controller.abort();
      rowArchiveRequest.current?.abort();
      repeatRequest.current?.abort();
      clearTimeout(copiedTimer.current);
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(pageArchiveChanged, requestRefresh);
      window.removeEventListener(databaseSourceRestored, onSourceRestored);
      stopWatchingMoves?.();
    };
  }, [pageId, accept, publicLink, t, workspaceId]);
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
  const choices = useDatabaseChoices(data, workspaceId);
  const sendMutation = (action: DbMutation): Promise<DbData> =>
    new Promise((resolve, reject) => {
      const pairedDelete = action.type === 'property.delete' && !!base.current?.schema.properties.some((property) =>
        property.id === action.id && property.relation?.inversePropertyId);
      pending.current.push({ action, pairedDelete, resolve, reject });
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
            const action = entry.action;
            if (
              action.type === 'view.add' || action.type === 'view.duplicate' ||
              action.type === 'view.move' || action.type === 'view.delete' ||
              (action.type === 'view.update' && (action.patch.name !== undefined || action.patch.type !== undefined))
            )
              window.dispatchEvent(new CustomEvent('quilt:database-view-index-changed', { detail: pageId }));
            entry.resolve(next);
          } catch (error) {
            pending.current.shift();
            // History and staged buttons own their retries and feedback.
            if (entry.pairedDelete || entry.action.type === 'row.history' || entry.action.type === 'property.relationInverse' ||
                (entry.action.type === 'property.add' && entry.action.inverseName !== undefined) ||
                (entry.action.type === 'row.runButton' && entry.action.phase)) {
              publish();
              entry.reject(error);
              continue;
            }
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
  const historyKey = actorId && !publicLink && !readOnly ? JSON.stringify([workspaceId, pageId, actorId]) : undefined;
  const history = useDatabaseRowHistory(historyKey, sendMutation, { databaseId: pageId, workspaceId, serializeWrites: false });
  const mutate = history.record;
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
  const hasPageDiscussion = !embedded && !publicLink && !denied && !!permission && !!context.user;
  usePageViewRecording(hasPageDiscussion ? pageId : undefined, context.user?.id);
  const pageDiscussion = useCommentPermalink(pageId, hasPageDiscussion);
  const { comments: pageComments } = usePageComments(hasPageDiscussion ? pageId : undefined);
  const hasUnreadComments = commentNotificationIds(pageComments).size > 0;
  useEffect(() => {
    if (!pageDiscussion.open) return;
    const main = databaseSection.current?.closest('.main');
    main?.classList.add('comments-open');
    return () => main?.classList.remove('comments-open');
  }, [pageDiscussion.open]);
  const canEdit = !readOnly && !denied && (permission === undefined || permission === 'full' || permission === 'edit');
  const archiveRow = async (row: DbRow) => {
    if (rowArchiveRequest.current || !showArchiveView || !canEdit) return;
    const controller = new AbortController();
    rowArchiveRequest.current = controller;
    setRowOpenError('');
    try {
      const child = row.pageId ?? (await api.databaseRowPage(pageId, row.id, workspaceId)).pageId;
      if (controller.signal.aborted || api.getWorkspaceId() !== workspaceId) return;
      await api.updatePageArchive(child, true, controller.signal);
      if (controller.signal.aborted) return;
      window.dispatchEvent(new Event(pageArchiveChanged));
      void context.refreshPages().catch(() => undefined);
    } catch (error) {
      if (!controller.signal.aborted)
        setRowOpenError(error instanceof api.ApiError ? error.message : t('page.archive.failed'));
    } finally {
      if (rowArchiveRequest.current === controller) rowArchiveRequest.current = null;
    }
  };
  const historyShortcuts = useDatabaseHistoryShortcuts(history, !!historyKey && canEdit);
  const runPageHistory = async (direction: 'undo' | 'redo', invoker?: HTMLElement) => {
    const surface = databaseSection.current;
    await historyShortcuts.run(direction, surface ?? undefined);
    requestAnimationFrame(() => {
      if (surface?.isConnected && document.activeElement === invoker)
        surface.querySelector<HTMLElement>('[role="grid"] td[data-property-id][tabindex="0"]')?.focus({ preventScroll: true });
    });
  };
  const structureLocked = data ? structureLockedFor(data, actorId) : false;
  const canConfigure = canEdit && !structureLocked && !fixedViewId;
  const schema = data?.schema;
  const computed = data?.computed;
  const computedDates = useMemo(() => schema ? computedDatabaseDateProperties({ schema, computed }) : new Set<string>(), [schema, computed]);
  const canChangeMetadata = canEdit && !embedded;
  const shareViewInUrl = !fixedViewId && (!embedded || publicLink);
  const viewFromUrl = shareViewInUrl ? params.get('view') : null;
  const visibleLinkedViews = hasDatabaseSources ? linkedViews.flatMap(({ view }) => view ? [view] : []) : [];
  const primaryViews = primaryRetired || !data ? [] : visibleDatabaseSourceViews(data);
  const mappedView = viewFromUrl && hasDatabaseSources && primaryRetired
    ? linkedViews.find(({ previousViewId, view }) => view && previousViewId === viewFromUrl)?.id
    : undefined;
  const validUrlView = mappedView ?? (viewFromUrl && (primaryViews.some(({ id }) => id === viewFromUrl) ||
    visibleLinkedViews.some(({ id }) => id === viewFromUrl)) ? viewFromUrl : null);
  if (validUrlView && validUrlView !== selected) setSelected(validUrlView);
  const selectedId = relatedPreview ? data?.defaultViewId : mappedView ?? viewFromUrl ?? selected;
  const waitingForLinkedView = hasDatabaseSources && !linkedViewsReady &&
    (primaryRetired || !!selectedId && !primaryViews.some(({ id }) => id === selectedId));
  const activeLinked = hasDatabaseSources && !archivedOnly
    ? linkedViews.find(({ view }) => view?.id === selectedId) ??
      (primaryRetired ? linkedViews.find((entry) => entry.owned && entry.view) : undefined)
    : undefined;
  useEffect(() => {
    if (!validUrlView) return;
    try {
      localStorage.setItem(selectionKey, validUrlView);
    } catch {
      /* Optional view preference. */
    }
  }, [selectionKey, validUrlView]);
  const fixedView = fixedViewId ? data?.views.find((view) => view.id === fixedViewId) : undefined;
  const scopeProperty = data && rowRelationScope
    ? databaseRowLayoutTabRelation(data, rowRelationScope.databaseId, rowRelationScope.propertyId)
    : undefined;
  const scopeRows = (source: DbData) => rowRelationScope
    ? { ...source, rows: databaseRowLayoutTabRows(source, rowRelationScope.propertyId, rowRelationScope.rowId) }
    : source;
  const savedView = fixedViewId ? fixedView : data
    ? !structureLocked && localView?.id === selectedId
      ? localView
      : (data.views.find((view) => view.id === selectedId) ??
        data.views.find((view) => view.id === data.defaultViewId) ??
        data.views[0])
    : null;
  const viewDraft = savedView && !structureLocked ? viewDrafts[savedView.id] : undefined;
  const draftFilters = viewDraft?.filters;
  const view = savedView && {
    ...savedView,
    ...viewDraft,
    filters: draftFilters ? pruneFilterExpressions(draftFilters, isCompleteDatabaseFilter) : savedView.filters,
    sorts: pruneDatabaseSorts(viewDraft?.sorts ?? savedView.sorts, data?.schema.properties ?? []),
  };
  const rowDiscussionsEnabled = !denied && !!view && view.type !== 'chart' && !!permission && (!publicLink || !!publicCommentUser);
  const tableCommentsEnabled = rowDiscussionsEnabled && view?.type === 'table';
  const canCommentOnDatabase = permission === 'comment' || permission === 'edit' || permission === 'full';
  const discussionCounts = useDatabaseDiscussionCounts(rowDiscussionsEnabled ? pageId : undefined, tableCommentsEnabled ? 'all' : 'page', publicLink);
  const activeDiscussion = rowDiscussionsEnabled && discussion?.viewId === view?.id ? discussion : undefined;
  const commentProperty = tableCommentsEnabled && activeDiscussion?.propertyId
    ? data?.schema.properties.find(({ id }) => id === activeDiscussion.propertyId)
    : undefined;
  const commentRow = activeDiscussion && data?.rows.find(({ id }) => id === activeDiscussion.rowId);
  const discussionViewId = view?.id;
  useEffect(() => () => { openingDiscussion.current = undefined; }, [discussionViewId, pageId, workspaceId]);
  const openDiscussion = async (row: DbRow, property?: DbProperty) => {
    if (!rowDiscussionsEnabled || !view || openingDiscussion.current) return;
    if (property && (!tableCommentsEnabled || !supportsPropertyComments(property, 'table'))) return;
    const existingCount = (property
      ? discussionCounts.properties.get(row.id)?.get(property.id)
      : discussionCounts.rows.get(row.id)) ?? 0;
    const canStart = canCommentOnDatabase && (!property || canCommentOnProperty(row, property, 'table'));
    if (!existingCount && !canStart) return;
    setRowOpenError('');
    const requestId = Symbol();
    openingDiscussion.current = requestId;
    try {
      const childId = row.pageId ?? (canStart ? (await api.databaseRowPage(pageId, row.id, workspaceId)).pageId : undefined);
      if (childId && active.current && openingDiscussion.current === requestId) {
        setDiscussion({ rowId: row.id, propertyId: property?.id, childId, viewId: view.id });
      }
    } catch (cause) {
      if (active.current && openingDiscussion.current === requestId)
        setRowOpenError(cause instanceof Error ? cause.message : t('dbx.row.loadFailed'));
    } finally {
      if (openingDiscussion.current === requestId) openingDiscussion.current = undefined;
    }
  };
  const setView = (id: string) => {
    setLinkedSettings(undefined);
    setNewFormSettingsView(undefined);
    setNewDashboardView(undefined);
    openingDiscussion.current = undefined;
    setDiscussion(undefined);
    setOpenFilter(undefined);
    setSelected(id);
    setLocalView(null);
    if (shareViewInUrl && viewFromUrl !== id)
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set('view', id);
        if (activeLinked || visibleLinkedViews.some((entry) => entry.id === id)) {
          next.delete('row');
          next.delete('rowMode');
          next.delete('rowPreview');
        }
        return next;
      }, { replace: true });
    try {
      localStorage.setItem(selectionKey, id);
    } catch {
      /* Optional view preference. */
    }
  };
  const changeViewDisplay = (value: ViewDisplay) => {
    setViewDisplay(value);
    try {
      localStorage.setItem(displayKey, value);
    } catch {
      /* Optional view preference. */
    }
  };
  const copyViewLink = async (entry: Pick<DbView, 'id'>) => {
    try {
      await navigator.clipboard.writeText(
        new URL(databaseViewPath(pageId, entry.id, publicLink), window.location.origin).href,
      );
      if (!active.current) return;
      setCopiedViewLink(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopiedViewLink(false), 2000);
    } catch {
      if (active.current) setError(t('dbx.viewMenu.copyFailed'));
    }
  };
  const inlineDocument = embedded && !publicLink && !fixedViewId;
  const rowId = relatedPreview?.rowId ?? (fixedViewId || inlineDocument || activeLinked ? null : params.get('row')),
    row = data?.rows.find((row) => row.id === rowId);
  const hierarchyRow = hierarchyDialog && data?.rows.find((row) => row.id === hierarchyDialog.id);
  const viewOpenMode = view ? rowOpenMode(view) : 'side';
  const requestedRowMode = rowId ? params.get('rowMode') : null;
  const openMode = relatedPreview ? 'side' :
    requestedRowMode === 'side' || requestedRowMode === 'center' ? requestedRowMode : viewOpenMode;
  const readOnlyPublicRow = publicLink && (!canEdit || view?.type === 'chart');
  const closeRow = (returnToSource = true) => {
    if (relatedPreview) {
      relatedPreview.onClose();
      return;
    }
    if (returnToSource && params.get('rowPreview') === 'relation' && state?.relationPreviewFromSource === true) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete('row');
    next.delete('rowMode');
    next.delete('rowPreview');
    setParams(next, { replace: true });
  };
  const navigateToRow = async (childId: string, navigationId?: string) => {
    if (!publicLink) await context.refreshPages();
    if (!active.current) return;
    if (rowId && !relatedPreview) closeRow(false);
    navigate(`${publicLink ? '/l' : ''}/${childId}`, databaseButtonNavigationOptions(navigationId));
  };
  const showRow = async (entry: DbRow, requestedMode?: DbRowOpenMode, navigationId?: string) => {
    const mode = requestedMode ?? (relatedPreview ? 'side' : viewOpenMode);
    if ((entry.id === rowId && mode === openMode) || navigatingRow.current) return;
    navigatingRow.current = true;
    setRowOpenError('');
    try {
      if (beforeOpenRow && !(await beforeOpenRow())) return;
      if (flushRow.current && !(await flushRow.current())) return;
      if (!active.current) return;
      if (mode === 'page') {
        const childId = readOnlyPublicRow
          ? entry.pageId
          : (await api.databaseRowPage(pageId, entry.id, workspaceId)).pageId;
        if (childId) {
          if (active.current) await navigateToRow(childId, navigationId);
          return;
        }
      }
      if (relatedPreview) {
        relatedPreview.onOpenRow(entry.id);
        return;
      }
      const standaloneViewId = fixedViewId ?? (inlineDocument ? view?.id : undefined);
      if (standaloneViewId) {
        navigate(`${databaseViewPath(pageId, standaloneViewId)}&row=${encodeURIComponent(entry.id)}${requestedMode && mode !== 'page' ? `&rowMode=${mode}` : ''}`,
          databaseButtonNavigationOptions(navigationId));
        return;
      }
      const next = new URLSearchParams(params);
      next.delete('peekPage');
      next.delete('peekMode');
      next.set('row', entry.id);
      next.delete('rowPreview');
      if (requestedMode && mode !== 'page') next.set('rowMode', mode);
      else next.delete('rowMode');
      setParams(next, { replace: true, ...databaseButtonNavigationOptions(navigationId) });
    } catch (cause) {
      if (active.current)
        setRowOpenError(cause instanceof Error ? cause.message : t('dbx.row.loadFailed'));
    } finally {
      navigatingRow.current = false;
    }
  };
  const runButton: RunDatabaseRowButton = async (id, propertyId, expected, requestId, phase) => {
    const result = await mutate({ type: 'row.runButton', id, propertyId, expected, requestId, phase });
    const destination = databaseButtonDestination(result, expected, phase);
    if (destination?.kind === 'row') {
      const item = result.rows.find((entry) => entry.id === id);
      if (item) await showRow(item, destination.mode, databaseButtonExecution(expected, phase)?.confirmation ? requestId : undefined);
    }
    return result;
  };
  const writeCell = (rowId: string, propertyId: string, value: DbValue) => {
    const write = mutate({ type: 'row.update', id: rowId, cells: { [propertyId]: value } });
    void write.catch(() => {});
    return write;
  };
  const updateCell = (row: DbRow, property: DbProperty, value: DbValue) => writeCell(row.id, property.id, value);
  const createRelatedPage = async (rowId: string, propertyId: string, body: api.DbRelationCreateRequest) => {
    const created = await api.createDatabaseRelationPage(pageId, rowId, propertyId, body, workspaceId);
    if (api.getWorkspaceId() === workspaceId) accept(created.data);
  };
  const changeDependency = (predecessorId: string, id: string, enabled: boolean) =>
    mutate({ type: 'row.dependency', id, predecessorId, enabled });
  const addRow = async (
    cells: Record<string, DbValue> = {},
    mode: 'inline' | 'page' = 'inline',
    options?: { parentRowId?: string; templateId?: string | null },
  ): Promise<DbRow | undefined> => {
    const { parentRowId, templateId } = options ?? {};
    try {
      let newCells = data && view ? seedNewRowStatus(data, view, cells, templateId) : cells;
      if (rowRelationScope) {
        if (!data || !scopeProperty) return undefined;
        const provided = newCells[scopeProperty.id];
        const template = provided === undefined
          ? resolveDatabaseRowTemplate(data, { templateId, viewId: view?.id })
          : undefined;
        const related = provided ?? template?.cells[scopeProperty.id];
        newCells = {
          ...newCells,
          [scopeProperty.id]: [...new Set([rowRelationScope.rowId, ...(Array.isArray(related) ? related : [])])],
        };
      }
      const now = new Date().toISOString();
      const row: DbRow = {
        id: crypto.randomUUID(),
        cells: newCells,
        createdAt: now,
        updatedAt: now,
        ...(parentRowId && { parentRowId }),
      };
      const result = await mutate({ type: 'row.add', row, templateId, viewId: view?.id }),
        added = result.rows.find((entry) => entry.id === row.id);
      if (
        active.current &&
        added &&
        (mode === 'page' ||
          (view && !visibleRows(scopeRows(result), view, query).some((entry) => entry.id === row.id)))
      )
        void showRow(added);
      return added;
    } catch {
      return undefined;
    }
  };
  const addSubItem = (parent: DbRow) => void addRow({}, 'page', { parentRowId: parent.id });
  const setParent = (row: DbRow) => setHierarchyDialog({ id: row.id, mode: 'parent' });
  const deleteRow = (row: DbRow) => {
    if (data?.subItemsEnabled && data.rows.some((entry) => entry.parentRowId === row.id))
      setHierarchyDialog({ id: row.id, mode: 'delete' });
    else perform({ type: 'row.delete', id: row.id });
  };
  const createOption = (property: DbProperty, name: string) =>
    createDatabaseOption(mutate, property, name, t('dbx.saveFailed'));
  const editProperty = (property: DbProperty) => {
    setPlacement(undefined);
    setPropertyDialog(property);
  };
  const changeOptionColor: ChangeOptionColor = (id, optionId, color) =>
    mutate({ type: 'property.option.color', id, optionId, color });
  const upload = async (files: File[]) =>
    Promise.all(files.map(async (file) => (await api.uploadFile(file)).url));
  const editTemplate = (template?: DbTemplate) =>
    setTemplateDialog({
      template: template ?? { id: crypto.randomUUID(), name: '', cells: {}, content: '' },
      creating: !template,
    });
  const editTemplateRepeat = async (template: DbTemplate) => {
    repeatRequest.current?.abort();
    const controller = new AbortController();
    repeatRequest.current = controller;
    try {
      const { repeat } = await api.fetchDatabaseTemplateRepeat(pageId, template.id, controller.signal);
      if (active.current && !controller.signal.aborted) setRepeatDialog({ template, repeat });
    } catch (cause) {
      if (active.current && !controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : t('dbx.loadFailed'));
    } finally {
      if (repeatRequest.current === controller) repeatRequest.current = null;
    }
  };
  const saveTemplate = async (template: DbTemplate) => {
    if (!templateDialog) return;
    if (templateDialog.creating) {
      await mutate({ type: 'template.add', template });
      return;
    }
    const previous = templateDialog.template;
    const patch = {
      ...(template.name !== previous.name && { name: template.name }),
      ...(JSON.stringify(template.cells) !== JSON.stringify(previous.cells) && {
        cells: template.cells,
      }),
      ...(template.content !== previous.content && { content: template.content }),
    };
    if (Object.keys(patch).length) await mutate({ type: 'template.update', id: template.id, patch });
  };
  const viewLabel = (view: Pick<DbView, 'id' | 'name'>) =>
    view.id === 'default' && view.name === 'Table' ? t('dbx.layout.table') : view.name;
  const duplicateView = async (entry: DbView) => {
    let name: string | undefined;
    if (entry.type !== 'form') {
      const base = t('dbx.viewMenu.copyName', { name: viewLabel(entry).slice(0, 76) });
      const names = new Set(data?.views.map((view) => viewLabel(view)));
      name = base;
      for (let index = 2; names.has(name); index++) name = `${base} (${index})`;
    }
    const newId = crypto.randomUUID();
    try {
      await mutate({ type: 'view.duplicate', id: entry.id, newId, name });
      if (active.current) {
        setView(newId);
        if (entry.type === 'form') setNewFormSettingsView(newId);
      }
    } catch {
      /* The mutation banner shows the server error. */
    }
  };
  const deleteView = async (id: string) => {
    if (visibleLinkedViews.some((view) => view.id === id)) {
      await api.removeDatabaseSourceView(pageId, id);
      setLinkedViews((views) => views.filter((entry) => entry.id !== id));
      if (activeLinked?.id === id && data) setView(data.defaultViewId);
      return;
    }
    const next = await mutate({ type: 'view.delete', id });
    clearViewDraft(id);
    if (view?.id === id) setView(next.defaultViewId);
  };
  const addSourceView = async (sourceId: string, id: string, templateId?: string) => {
    const added = await api.addDatabaseSourceView(pageId, sourceId, id, templateId);
    await refreshLinkedViews();
    setView(added.id);
  };
  const copyLinkedView = async (id: string, sourceViewId: string, viewRevision: string) => {
    await api.copySourceView(id, sourceViewId, viewRevision);
    if (!active.current) return;
    notifyLinkedDatabaseViewCopied(id);
    await refreshLinkedViews();
  };
  const createSource = async (id: string) => {
    const added = await api.createDatabaseSource(pageId, id);
    await refreshLinkedViews();
    setView(added.id);
    void context.refreshPages().catch(() => undefined);
  };
  const renameSource = async (id: string, name: string) => {
    const page = await api.updatePage(id, { title: name });
    setLinkedViews((views) => views.map((entry) => entry.sourceId === page.id
      ? { ...entry, sourceTitle: page.title } : entry));
    void context.refreshPages().catch(() => undefined);
  };
  const trashSource = async (sourceId: string, viewCount: number) => {
    try {
      await api.trashDatabaseSource(pageId, sourceId, viewCount);
    } catch (problem) {
      if (problem instanceof api.ApiError && [404, 409].includes(problem.status))
        void refreshLinkedViews().catch(() => undefined);
      throw problem;
    }
    if (!active.current) return;
    ++linkedRead.current;
    setLinkedViews((views) => views.filter((entry) => entry.sourceId !== sourceId));
    if (sourceId === pageId) {
      setPrimaryRetired(true);
      const remaining = linkedViews.find((entry) => entry.owned && entry.view);
      if (remaining?.view) setView(remaining.view.id);
    } else if (activeLinked?.sourceId === sourceId && data) {
      const remaining = primaryRetired ? linkedViews.find((entry) => entry.owned && entry.sourceId !== sourceId && entry.view) : undefined;
      setView(remaining?.view?.id ?? data.defaultViewId);
    }
    void context.refreshPages().catch(() => undefined);
  };
  const moveSource = async (sourceId: string, destinationId: string, moveViews: boolean, viewCount: number, id: string) => {
    const moved = await api.moveDatabaseSource(pageId, sourceId, { id, destinationId, moveViews, viewCount });
    if (!active.current) return moved;
    if (sourceId === pageId) {
      setPrimaryRetired(true);
      const remaining = linkedViews.find((entry) => entry.owned && entry.view);
      if (remaining?.view) setView(remaining.view.id);
      void refreshLinkedViews().catch(() => undefined);
      void context.refreshPages().catch(() => undefined);
      return moved;
    }
    ++linkedRead.current;
    setLinkedViews((views) => moveViews ? views.filter((entry) => entry.sourceId !== sourceId)
      : views.map((entry) => entry.sourceId === sourceId ? { ...entry, owned: undefined } : entry));
    if (moveViews && activeLinked?.sourceId === sourceId && data) {
      const remaining = primaryRetired ? linkedViews.find((entry) => entry.owned && entry.sourceId !== sourceId && entry.view) : undefined;
      setView(remaining?.view?.id ?? data.defaultViewId);
    }
    void context.refreshPages().catch(() => undefined);
    return moved;
  };
  const unlinkSource = async (id: string) => {
    await api.removeDatabaseSourceView(pageId, id, true);
    const removed = linkedViews.find((entry) => entry.id === id);
    const includesRemoved = (entry: DatabaseSourceView) => entry.id === id || !!removed?.sourceId && entry.sourceId === removed.sourceId;
    setLinkedViews((views) => views.filter((entry) => !includesRemoved(entry)));
    if (activeLinked && includesRemoved(activeLinked) && data) setView(data.defaultViewId);
  };
  function openLinkedSettings(id: string) {
    setView(id);
    setLinkedSettings({ id, request: crypto.randomUUID() });
  }
  const saveView = async (view: DbView, settings: DatabaseViewSettingsChanges) => {
    if (structureLocked) return;
    if (!canEdit) {
      setLocalView(view);
      setSelected(view.id);
      return;
    }
    if (!viewDialog) return;
    if (viewDialog.creating) {
      const name = view.name !== t('dbx.newView') ? view.name
        : view.type === 'form' ? t('dbx.form.editor')
          : view.type === 'map' || view.type === 'feed' || view.type === 'dashboard' ? t(`dbx.layout.${view.type}`) : view.name;
      await mutate({ type: 'view.add', view: { ...view, name }, ...settings });
    }
    else {
      const patch = changedViewPatch(viewDialog.savedView ?? viewDialog.view, view);
      // Conditional color controls persist independently of the rest of the view dialog.
      delete patch.conditionalColors;
      if (
        Object.keys(patch).length ||
        settings.subItemsEnabled !== undefined ||
        settings.dependencies !== undefined
      )
        await mutate({ type: 'view.update', id: view.id, patch, ...settings });
    }
    clearViewDraft(view.id);
    setView(view.id);
    if (viewDialog.creating && view.type === 'dashboard') setNewDashboardView(view.id);
  };
  const addView = (anchor: HTMLButtonElement) => {
    if (!data || !view) return;
    if (primaryRetired && activeLinked?.sourceId) {
      void addSourceView(activeLinked.sourceId, crypto.randomUUID()).catch((cause) =>
        setError(cause instanceof Error ? cause.message : t('dbx.saveFailed')));
      return;
    }
    setViewDialog({
      anchor,
      creating: true,
      view: {
        ...structuredClone(view),
        id: crypto.randomUUID(),
        name: t('dbx.newView'),
        filters: [],
        sorts: [],
        conditionalColors: undefined,
        groupBy: undefined,
        groupSettings: undefined,
        subGroupBy: undefined,
        subGroupSettings: undefined,
        rowOpenMode: undefined,
        rowOrder: undefined,
        chartSlices: undefined,
        dashboard: undefined,
        dashboardFilters: undefined,
        form: undefined,
        defaultTemplateId: undefined,
        statusDisplay: undefined,
        subItemsDisplay: undefined,
        subItemsFilter: undefined,
      },
    });
  };
  const chartDrilldownView = (id: string, slice: DbChartSlice): DbView => {
    if (!view) throw new Error(t('dbx.saveFailed'));
    return {
      id,
      type: 'table',
      name: t('dbx.chart.drilldownTable'),
      filters: view.filters,
      filterMode: view.filterMode,
      sorts: view.sorts,
      hiddenProperties: view.hiddenProperties,
      propertyOrder: view.propertyOrder,
      widths: view.widths,
      chartSlices: [...(view.chartSlices ?? []), slice],
    };
  };
  const saveChartDrilldown = async (id: string, slice: DbChartSlice) => {
    if (!canConfigure) return;
    await mutate({ type: 'view.add', view: chartDrilldownView(id, slice) });
    if (active.current) {
      setQuery('');
      setView(id);
    }
  };
  const saveChartDrilldownToPage = async (id: string, targetId: string, slice: DbChartSlice) => {
    const saved = await api.saveLinkedDatabaseView(pageId, targetId, chartDrilldownView(id, slice), workspaceId);
    if (active.current && workspaceId === api.getWorkspaceId())
      navigate(`/${saved.pageId}#linked-${saved.id}`);
  };
  const editView = (tab: string, anchor?: HTMLElement) => {
    if (view) setViewDialog({ view, savedView: savedView ?? view, tab, anchor });
  };
  const metadata = context.pages[pageId];
  const canMove = canEdit && !readOnly && !publicLink && !archivedOnly && !!actorId && !!workspace &&
    workspace.role !== 'guest' && view?.type !== 'chart';
  const canMoveItem = (item: DbRow) => canMove && canMoveDatabaseRow(item, context.pages, pageId, permission);
  const openRowMove = (items: DbRow[], target?: DatabaseRowSidebarTarget, opened = false) => {
    if (!items.length || !items.every(canMoveItem)) return;
    setRowMove((current) => current ?? { opened, target, items: items.map((item) => databaseRowMoveItem(item, context.pages, pageId)) });
  };
  const completeRowMove = (result: api.DatabaseRowMoveResult) => {
    const openMoved = rowMove?.opened && result.rows.find(({ sourceRowId }) => sourceRowId === rowId);
    setRowMove(undefined);
    if (openMoved) void navigateToRow(openMoved.pageId);
  };
  const sourceWorkspace = metadata?.workspaceId ?? workspaceId;
  const chartDestinations = view?.type === 'chart' && context.user && !publicLink && !fixedViewId
    ? linkedDatabasePages(context.pages, 'doc', sourceWorkspace, t('common.untitled'), true)
    : [];
  if (relatedPreview && (denied || !data || !view || !row)) {
    const unavailable = denied || !!error || !!data;
    return <RelatedRowPeekStatus onClose={relatedPreview.onClose}
      message={unavailable ? error || t('dbx.row.loadFailed') : t('common.loading')} unavailable={unavailable} />;
  }
  if (!data || !view || denied || (rowRelationScope && !scopeProperty))
    return (
      <div className="qdb-loading">
        {fixedViewId && (denied || data) ? (
          <p role="status">{t('dbx.row.tabs.unavailable')}</p>
        ) : error ? (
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
  const displayData = { ...scopeRows(data), relationOptions: choices };
  const persistedView = data.views.find(({ id }) => id === view.id);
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
  const reorderTableRow: ReorderTableRow = async (rowIds, beforeId, clearSorts, groupChange, sortedFilteredRows) => {
    const historyId = crypto.randomUUID();
    if (groupChange) {
      await mutate({ type: 'view.row.groupMove', id: view.id, rowIds, beforeId, expectedRevision: data.revision, historyId, ...groupChange });
      return;
    }
    if (!clearSorts) {
      const rows = rowIds.length === 1 ? { rowId: rowIds[0]! } : { rowIds };
      await mutate({ type: 'view.row.move', id: view.id, ...rows, beforeId, historyId });
      return;
    }
    const rowOrder = databaseViewRowOrder(data, view, rowIds, beforeId, true, sortedFilteredRows);
    if (!rowOrder) return;
    await mutate({ type: 'view.row.order', id: view.id, rowOrder, expectedSorts: savedView?.sorts ?? [], expectedRevision: data.revision, historyId });
    if (viewDraft?.sorts) updateViewDraft({ sorts: undefined });
  };
  const shownFilters = draftFilters ?? view.filters;
  const showFilterBar = shownFilters.length > 0 && collapsedFilterView !== view.id;
  const titleProperty = data.schema.properties.find((property) => property.type === 'title');
  const discussionName = titleProperty && commentRow ? String(commentRow.cells[titleProperty.id] ?? '').trim() : '';
  const grouping = view.type === 'board' ? undefined : getGroupProperty(data, view);
  const activeFilterCount = filterConditions(view.filters).length;
  const draftChanged =
    !!viewDraft &&
    (JSON.stringify(view.filters) !== JSON.stringify(savedView?.filters) ||
      JSON.stringify(view.sorts) !== JSON.stringify(savedView?.sorts));
  const selectColumnFilter = (property: DbProperty) => {
    let filter = shownFilters.find(
      (filter): filter is DbFilter => !isFilterGroup(filter) && filter.propertyId === property.id,
    );
    if (!filter) {
      if (countFilterExpressions(shownFilters) >= DATABASE_FILTER_LIMIT) {
        editView('filters');
        return;
      }
      filter = newColumnFilter(property, computedDates.has(property.id));
      updateViewDraft({ filters: [...shownFilters, filter] });
    }
    setCollapsedFilterView(undefined);
    setOpenFilter({ viewId: view.id, filterId: filter.id, request: crypto.randomUUID() });
  };
  const selectAdvancedFilter = () => {
    const group = advancedColumnFilter(shownFilters, data.schema.properties, computedDates);
    if (!group) {
      editView('filters');
      return;
    }
    if (!shownFilters.includes(group)) updateViewDraft({ filters: [...shownFilters, group] });
    setCollapsedFilterView(undefined);
    setOpenFilter({ viewId: view.id, filterId: group.id, request: crypto.randomUUID() });
  };
  const filterPicker = { properties: data.schema.properties, onSelect: selectColumnFilter };
  const changeColumnFilter = (next: DbFilterExpression) => {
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
      {historyShortcuts.feedback}
      {rowOpenError && (
        <div className="qdb-error-banner" role="alert">
          <span>{rowOpenError}</span>
          <button type="button" onClick={() => setRowOpenError('')}>
            {t('dbx.close')}
          </button>
        </div>
      )}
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
        {!fixedViewId && <DatabaseViewTabs
          views={archivedOnly ? primaryViews : [...primaryViews, ...visibleLinkedViews]}
          activeId={activeLinked?.id ?? view.id}
          label={viewLabel}
          display={viewDisplay}
          onSelect={setView}
          onAdd={canConfigure ? addView : undefined}
          onEdit={canConfigure ? (entry) => {
            if (visibleLinkedViews.some(({ id }) => id === entry.id)) { openLinkedSettings(entry.id); return; }
            const fullView = data.views.find(({ id }) => id === entry.id);
            if (entry.id === view.id) editView('layout');
            else if (fullView) setViewDialog({ view: fullView, savedView: fullView, tab: 'layout' });
          } : undefined}
          onRename={canConfigure ? (entry) => {
            if (visibleLinkedViews.some(({ id }) => id === entry.id)) { openLinkedSettings(entry.id); return; }
            setViewAction({ id: entry.id, label: viewLabel(entry), mode: 'rename' });
          } : undefined}
          onDuplicate={canConfigure ? (entry) => {
            const linked = linkedViews.find(({ id }) => id === entry.id);
            if (linked?.sourceId) {
              void addSourceView(linked.sourceId, crypto.randomUUID(), linked.id).catch((cause) =>
                setError(cause instanceof Error ? cause.message : t('dbx.saveFailed')));
              return;
            }
            const fullView = data.views.find(({ id }) => id === entry.id);
            if (fullView) void duplicateView(fullView);
          } : undefined}
          onDelete={canConfigure && primaryViews.length + visibleLinkedViews.length > 1 ? (entry) => {
            setViewAction({ id: entry.id, label: viewLabel(entry), mode: entry.type === 'form' ? 'deleteForm' : 'delete' });
          } : undefined}
          canDelete={(id) => {
            const linked = linkedViews.find((entry) => entry.id === id);
            if (!linked) return primaryViews.length > 1;
            return !linked.owned || linkedViews.some((entry) => entry.id !== id && entry.sourceId === linked.sourceId);
          }}
          canMove={(id) => data.views.some((entry) => entry.id === id)}
          onMove={canConfigure ? (id, beforeId) => perform({ type: 'view.move', id,
            beforeId: data.views.some((entry) => entry.id === beforeId) ? beforeId : null }) : undefined}
          onCopy={(entry) => void copyViewLink(entry)}
          sidebarPin={publicLink ? undefined : (entry) => {
            const saved = data.views.find(({ id }) => id === entry.id);
            if (!saved) return;
            const option = sidebarPinAction(sidebarLayout, { kind: 'database', databaseId: pageId, viewId: entry.id });
            return option?.pinned || canPinSidebarView(saved, data.schema.properties) ? option : undefined;
          }}
          onDisplay={changeViewDisplay}
        />}
        {!activeLinked && !waitingForLinkedView && (view.type !== 'form' || archivedOnly) && <DatabaseToolbar
          query={query}
          onQueryChange={setQuery}
          filters={!fixedViewId && !structureLocked && view.type !== 'dashboard' ? {
            count: activeFilterCount, active: !!view.chartSlices?.length,
            ...(canConfigure ? shownFilters.length ? {
              expanded: showFilterBar,
              run: () => { setOpenFilter(undefined); setCollapsedFilterView(showFilterBar ? view.id : undefined); },
            } : { quick: filterPicker, run: selectAdvancedFilter } : { run: () => editView('filters') }),
          } : undefined}
          sorts={!fixedViewId && !structureLocked && view.type !== 'dashboard' ? {
            scope: view.id, sorts: view.sorts, run: () => editView('sorts'),
            quick: canConfigure ? { properties: data.schema.properties, onChange: (sorts) => updateViewDraft({ sorts }) } : undefined,
          } : undefined}
          onSettings={!fixedViewId ? (anchor) => editView('overview', anchor) : undefined}
        >
          {canEdit && !archivedOnly && view.type !== 'chart' && view.type !== 'dashboard' && (
            <DatabaseNewRow
              data={data}
              view={view}
              onCreate={(templateId) => void addRow({}, 'page', { templateId })}
              onEdit={canConfigure ? editTemplate : undefined}
              onRepeat={canConfigure ? (template) => void editTemplateRepeat(template) : undefined}
              onMutate={canConfigure ? perform : undefined}
            />
          )}
        </DatabaseToolbar>}
      </div>
      {archivedOnly && <div className="qdb-archive-view-toolbar" data-database-archive-mode="">
        <strong>{t('page.archive.databaseTitle')}</strong>
        <button type="button" className="modal-btn" data-database-exit-archive="" onClick={() => setArchivedOnly(false)}>
          {t('page.archive.exitDatabase')}
        </button>
      </div>}
      {copiedViewLink && (
        <p className="qdb-view-link-status" role="status">{t('dbx.viewMenu.copied')}</p>
      )}
      {waitingForLinkedView ? <p role="status">{t('common.loading')}</p> : activeLinked ?
        <LinkedDatabaseBlock key={activeLinked.id} linkId={activeLinked.id} databaseHostId={pageId}
        tablePageDropRegion={embedded ? undefined : databaseSection}
        expectedSourceId={activeLinked.sourceId} readOnly={!canEdit} onViewUpdated={updateLinkedView}
        ownedSourceTitle={activeLinked.owned ? activeLinked.sourceTitle || t('common.untitled') : undefined}
        settingsRequest={linkedSettings?.id === activeLinked.id ? linkedSettings.request : undefined}
        onManageSources={canConfigure ? () => setShowDataSources(true) : undefined} /> : <>
      {view.type !== 'form' && view.type !== 'dashboard' && canConfigure && (grouping || showFilterBar || draftChanged) && (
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
                  perform({
                    type: 'view.update',
                    id: view.id,
                    patch: { groupBy: '', groupSettings: null },
                  })
                }
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
          <ColumnQuickSettings filters={shownFilters} properties={data.schema.properties}
            showFilters={showFilterBar} addFilter={<DatabaseFilterPicker variant="add" quick={filterPicker} run={selectAdvancedFilter} />}
            computedDates={computedDates} choices={choices} openFilter={openFilter?.viewId === view.id ? openFilter : undefined}
            changed={draftChanged} saving={applyingViewDraft} onFilter={changeColumnFilter} onRemoveFilter={(id) => {
              updateViewDraft({ filters: shownFilters.filter((current) => current.id !== id) });
              setOpenFilter(undefined);
            }} onReset={() => clearViewDraft(view.id)} onSave={() => void applyViewDraft()} />
        </div>
      )}
      {view.type === 'form' && !archivedOnly ? <DatabaseFormView key={view.id} databaseId={pageId} view={view} data={data}
        respondentName={context.user?.name || context.user?.username}
        initialSettingsOpen={newFormSettingsView === view.id}
        onRename={canConfigure && !publicLink ? (name) => mutate({ type: 'view.update', id: view.id, patch: { name } }) : undefined}
        onDelete={canConfigure && !publicLink && !fixedViewId && primaryViews.length > 1 ? () => deleteView(view.id) : undefined}
        onSave={canConfigure && !publicLink ? (form, formProperties, formPropertyEdits) =>
          mutate({ type: 'view.update', id: view.id, patch: { form },
            ...(formProperties.length && { formProperties }), ...(formPropertyEdits.length && { formPropertyEdits }),
          }) : undefined} /> : <DatabaseSurface
        key={`${view.id}:${archivedOnly}`}
        databaseId={pageId}
        tablePageDropRegion={embedded ? undefined : databaseSection}
        sidebarDocumentTarget={canConfigure && !publicLink && !archivedOnly && !rowRelationScope ? {
          beforeMove: async () => (await (flushRow.current?.() ?? true)) && !pending.current.length && !failed.current.length,
          rowTransferView: persistedView ? {
            saved: persistedView, hasLocalChanges: !!viewDraft || savedView === localView,
          } : undefined,
        } : undefined}
        publicLink={publicLink}
        commentUser={publicCommentUser}
        activeRowId={rowId}
        peekOrder={peekOrder}
        data={displayData}
        view={archivedOnly ? { ...view, type: view.type === 'form' || view.type === 'dashboard' ? 'table' : view.type,
          filters: [], subItemsFilter: 'all', chartSlices: undefined } : view}
        query={query}
        readOnly={!canEdit || archivedOnly}
        archivedOnly={archivedOnly}
        onEditTableSettings={canConfigure && !archivedOnly ? editView : undefined}
        choices={choices}
        onOpenRow={showRow}
        onOpenRelatedPage={openRelatedRow}
        onUpdateRelationDisplay={canConfigure ? (id, databaseId, configuration) =>
          mutate({ type: 'property.relationDisplay', id, databaseId, ...configuration }) : undefined}
        onCreateRelationPage={canEdit && !publicLink ? createRelatedPage : undefined}
        onOpenDashboardRow={(row, widgetView) => void showRow(row, rowOpenMode(widgetView))}
        dashboardStartsEditing={newDashboardView === view.id}
        onSaveDashboard={canConfigure && !publicLink && !archivedOnly ? (layout, expected) =>
          mutate({ type: 'view.update', id: view.id, patch: { dashboard: layout }, expectedDashboard: expected }) : undefined}
        onSaveDashboardFilters={canConfigure && !publicLink && !archivedOnly ? (filters, expected) =>
          mutate({ type: 'view.update', id: view.id, patch: { dashboardFilters: filters }, expectedDashboardFilters: expected }) : undefined}
        onMutateDashboardSourceView={canConfigure && !publicLink && !archivedOnly ? mutate : undefined}
        propertyComments={tableCommentsEnabled ? {
          counts: discussionCounts.properties, canComment: canCommentOnDatabase,
          onOpen: (row, property) => void openDiscussion(row, property),
        } : undefined}
        rowDiscussions={rowDiscussionsEnabled ? {
          counts: discussionCounts.rows, canComment: canCommentOnDatabase,
          onOpen: (row) => void openDiscussion(row),
        } : undefined}
        onUpdate={updateCell}
        onRunButton={canEdit && !publicLink && !archivedOnly ? runButton : undefined}
        onUpdateCells={(row, cells) => perform({ type: 'row.update', id: row.id, cells })}
        onScheduleRow={canEdit && !publicLink && !archivedOnly
          ? (row, cells) => mutate({ type: 'row.update', id: row.id, cells }) : undefined}
        onBulkMutate={canEdit && actorId && !publicLink && !readOnly ? (action) => {
          if (action.type !== 'row.paste' || !action.append?.length) return mutate(action);
          if (!rowRelationScope || !scopeProperty) return mutate({ ...action, viewId: view.id });
          const append = action.append.map(({ id, cells }) => {
            const relation = cells[scopeProperty.id];
            return { id, cells: { ...cells, [scopeProperty.id]: [...new Set([
              rowRelationScope.rowId, ...(Array.isArray(relation) ? relation : []),
            ])] } };
          });
          return mutate({ ...action, viewId: view.id, append });
        } : undefined}
        onChangeGroups={
          canConfigure
            ? (axis, settings) =>
                perform({
                  type: 'view.update',
                  id: view.id,
                  patch: axis === 'group' ? { groupSettings: settings } : { subGroupSettings: settings },
                })
            : undefined
        }
        onMoveBoardRow={
          canConfigure && !view.sorts.length && !savedView?.sorts.length
            ? (rowId, beforeId, cells) => perform(cells
                ? { type: 'view.row.boardMove', id: view.id, rowId, beforeId, cells,
                    expectedRevision: data.revision, historyId: crypto.randomUUID() }
                : { type: 'view.row.move', id: view.id, rowId, beforeId })
            : undefined
        }
        onReorderTableRow={canConfigure && !archivedOnly ? reorderTableRow : undefined}
        onReparentTableRows={canConfigure && data.subItemsEnabled && !archivedOnly ? (move) =>
          mutate({ type: 'view.row.parentMove', id: view.id, expectedRevision: data.revision, historyId: crypto.randomUUID(), ...move }) : undefined}
        confirmTableReorderSorts={!!savedView?.sorts.length}
        onDependencyChange={canEdit && data.dependencies ? changeDependency : undefined}
        onTimelineScale={canConfigure && !archivedOnly
          ? (timelineScale) => mutate({ type: 'view.update', id: view.id, patch: { timelineScale } })
          : undefined}
        onTimelineTableVisibility={
          canConfigure
            ? (visible) =>
                perform({ type: 'view.update', id: view.id, patch: { timelineTableVisible: visible } })
            : undefined
        }
        onMoveTimelineRow={
          !canConfigure || view.sorts.length || savedView?.sorts.length
            ? undefined
            : (rowId, beforeId) => perform({ type: 'view.row.move', id: view.id, rowId, beforeId })
        }
        onMoveTimelineColumn={
          canConfigure
            ? (propertyId, targetId, side) =>
                perform({ type: 'view.timeline.column.move', id: view.id, propertyId, targetId, side })
            : undefined
        }
        onTimelineAggregate={
          canConfigure
            ? (propertyId, aggregation) =>
                perform({ type: 'view.timeline.column.aggregate', id: view.id, propertyId, aggregation })
            : undefined
        }
        onSetChartGroupVisibility={
          canConfigure
            ? (change) => perform({ type: 'view.chart.group.visibility', id: view.id, ...change })
            : undefined
        }
        onSaveChartDrilldown={canConfigure ? saveChartDrilldown : undefined}
        chartDestinations={chartDestinations}
        onSaveChartDrilldownToPage={chartDestinations.length ? saveChartDrilldownToPage : undefined}
        onAdd={archivedOnly ? undefined : addRow}
        onAddSubItem={canEdit && data.subItemsEnabled ? addSubItem : undefined}
        onSetParent={canEdit && data.subItemsEnabled ? setParent : undefined}
        onProperty={canConfigure ? editProperty : undefined}
        onAddProperty={canConfigure ? (anchor) => setPropertyPicker({ viewId: view.id, anchor }) : undefined}
        columnActions={
          canConfigure
            ? {
                updateProperty: (property, patch) =>
                  perform({ type: 'property.update', id: property.id, patch }),
                updateView: (patch) => perform({ type: 'view.update', id: view.id, patch }),
                filter: selectColumnFilter,
                sort: (sorts) => updateViewDraft({ sorts }),
                edit: editProperty,
                duplicate: (property) => perform({ type: 'property.duplicate', id: property.id, newId: crypto.randomUUID(), viewId: view.id }),
                remove: setPropertyToDelete,
                insert: (property, side, anchor) =>
                  setPropertyPicker({ viewId: view.id, anchor, placement: { viewId: view.id, anchorId: property.id, side } }),
              }
            : undefined
        }
        onUpload={upload}
        onCreateOption={canConfigure ? createOption : undefined}
        onChangeOptionColor={canConfigure ? changeOptionColor : undefined}
        onResize={
          canConfigure
            ? (property, width) =>
                mutate({ type: 'view.column.resize', id: view.id, propertyId: property.id, width })
            : undefined
        }
        onDelete={deleteRow}
        onArchive={showArchiveView ? (row) => void archiveRow(row) : undefined}
        onDuplicate={(row) =>
          perform({ type: 'row.duplicate', id: row.id, newId: crypto.randomUUID() })
        }
        onMoveRows={canMove ? openRowMove : undefined}
        canMoveRow={canMoveItem}
        onAggregate={
          canConfigure
            ? (property, operation) => {
                const aggregations = { ...view.aggregations };
                if (operation) aggregations[property.id] = operation;
                else delete aggregations[property.id];
                perform({ type: 'view.update', id: view.id, patch: { aggregations } });
              }
            : undefined
        }
      />}
      {canConfigure && view.type !== 'table' && view.type !== 'chart' && view.type !== 'form' && view.type !== 'dashboard' && (
        <div className="qdb-bottom">
          <button type="button" aria-haspopup="dialog"
            onClick={(event) => setPropertyPicker({ viewId: view.id, anchor: event.currentTarget })}>
            <Plus size={14} />
            {t('dbx.addProperty')}
          </button>
        </div>
      )}
      </>}
    </>
  );
  return (
    <>
      {!embedded && (
        <header className="document-topbar" data-database-history-surface=""
          onKeyDownCapture={historyShortcuts.onKeyDownCapture}>
          <WorkspaceNavigationButton />
          <div className="document-topbar-breadcrumb">
            <Breadcrumb pageId={pageId} inline />
          </div>
          <div className="document-topbar-actions">
            <DocumentHistory
              ref={documentHistory}
              pageId={pageId}
              updatedAt={metadata?.updatedAt ?? Date.now()}
              client={null}
              pending={saving}
              saving={saving}
              readOnly={!canEdit}
            />
            {hasPageDiscussion && (
              <button
                type="button"
                className={`page-toolbar-btn${pageDiscussion.open ? ' active-comment' : ''}`}
                aria-label={t('editor.comments')}
                aria-description={hasUnreadComments ? t('comments.unreadAvailable') : undefined}
                aria-expanded={pageDiscussion.open}
                onClick={pageDiscussion.toggle}
              >
                <MessageCircle size={16} aria-hidden="true" />
                {hasUnreadComments && <span className="comment-unread-dot" data-comment-unread-indicator="" aria-hidden="true" />}
              </button>
            )}
            <button
              ref={shareButton}
              className="document-share-trigger"
              onClick={() => setShare((value) => !value)}
              aria-expanded={share}
            >
              {t('publish.share')}
            </button>
            {!publicLink && !fixedViewId && (
              <DatabasePageMenu pageId={pageId} workspaceId={workspaceId}
                title={data.title || t('common.untitled')}
                canEdit={canEdit && !readOnly && !!actorId}
                archive={pageArchive}
                onViewArchived={structureLocked && showArchiveView && !archivedOnly ? () => setArchivedOnly(true) : undefined}
                canUndo={history.canUndo} canRedo={history.canRedo} historyBusy={history.busy}
                locked={!!data.structureLock}
                currentViewId={view.id} exportChoices={choices}
                beforeCopy={() => !pending.current.length && !failed.current.length}
                onUndo={(invoker) => { void runPageHistory('undo', invoker); }}
                onRedo={(invoker) => { void runPageHistory('redo', invoker); }}
                onHistory={(invoker) => documentHistory.current?.open(invoker) ?? false}
                onLock={(locked) => perform({ type: 'database.lock', scope: 'everyone', locked })}
              />
            )}
          </div>
        </header>
      )}
      {!embedded && !publicLink && <PageArchiveBanner status={pageArchive} pageId={pageId} />}
      {!relatedPreview && <section
        ref={databaseSection}
        className={`qdb-page${embedded ? ' qdb-embedded' : ''}`}
        data-theme={theme}
        data-database-history-surface=""
        onKeyDownCapture={historyShortcuts.onKeyDownCapture}
        aria-busy={saving || history.busy}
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
                  <PageIconMark icon={metadata.icon} />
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
      </section>}
      {hasPageDiscussion && (
        <Comments
          pageId={pageId}
          open={pageDiscussion.open}
          onClose={pageDiscussion.close}
          targetCommentId={pageDiscussion.targetCommentId}
          readOnly={!canCommentOnDatabase}
          onLocate={() => databaseSection.current?.querySelector('.page-title')?.scrollIntoView({ block: 'center' })}
        />
      )}
      {canConfigure && propertyPicker?.viewId === view.id && (
        <PropertyTypePicker
          anchor={propertyPicker.anchor}
          side={propertyPicker.placement?.side}
          properties={data.schema.properties}
          onClose={() => setPropertyPicker(undefined)}
          onCreate={(property) => mutate({ type: 'property.add', property, placement: propertyPicker.placement })}
          onConfigure={(property) => {
            setPlacement(propertyPicker.placement);
            setPropertyInitial(property);
            setPropertyDialog('new');
          }}
        />
      )}
      {canConfigure && propertyDialog && (
        <PropertyEditor
          initialType={propertyInitial?.type}
          initialName={propertyInitial?.name}
          initialIcon={propertyInitial?.icon}
          property={propertyDialog === 'new' ? undefined : propertyDialog}
          data={data}
          databases={Object.values(context.pages)
            .filter((page) => page.type === 'database' && !page.wrappedKey)
            .map((page) => ({ id: page.id, title: page.title || t('common.untitled') }))}
          loadDatabase={api.fetchDatabase}
          onSave={async (property, inverseName) => {
            if (propertyDialog === 'new') {
              await mutate({ type: 'property.add', property, placement,
                ...(typeof inverseName === 'string' && { inverseName }) });
              return;
            }
            const patch = changedPropertyPatch(propertyDialog, property);
            await mutate(inverseName !== undefined && property.relation
              ? { type: 'property.relationInverse', id: property.id, databaseId: property.relation.databaseId, inverseName, patch }
              : { type: 'property.update', id: property.id, patch });
          }}
          onDuplicate={propertyDialog !== 'new' && canDuplicateDatabaseProperty(propertyDialog)
            ? async () => {
              await mutate({ type: 'property.duplicate', id: propertyDialog.id, newId: crypto.randomUUID(), viewId: view.id });
            }
            : undefined}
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
      {canConfigure && propertyToDelete && (
        <DatabaseViewActionDialog mode={propertyToDelete.relation?.inversePropertyId ? 'deletePairedProperty' : 'deleteProperty'}
          label={propertyToDelete.name}
          onConfirm={() => mutate({ type: 'property.delete', id: propertyToDelete.id })}
          onClose={() => setPropertyToDelete(undefined)} />
      )}
      {viewDialog && (!structureLocked || (viewDialog.anchor && !viewDialog.creating)) && (
        <ViewSettings
          key={viewDialog.view.id}
          data={displayData}
          view={viewDialog.view}
          creating={viewDialog.creating}
          initialTab={viewDialog.tab}
          choices={choices}
          tableFilters={canConfigure && viewDialog.tab === 'filters' && viewDialog.anchor ? {
            filters: shownFilters,
            onChange: (filters) => {
              setOpenFilter(undefined);
              setCollapsedFilterView(undefined);
              updateViewDraft({ filters });
            },
          } : undefined}
          anchor={viewDialog.anchor}
          copyPath={viewDialog.anchor && !viewDialog.creating ? databaseViewPath(pageId, viewDialog.view.id, publicLink) : undefined}
          readOnly={!canEdit || structureLocked}
          canConfigureDatabase={canConfigure}
          onRowLayout={canConfigure && !viewDialog.creating ? () => setShowRowLayout(true) : undefined}
          onViewArchived={showArchiveView && !archivedOnly ? () => { setArchivedOnly(true); setViewDialog(null); } : undefined}
          onManageSources={hasDatabaseSources && canConfigure ? () => setShowDataSources(true) : undefined}
          databaseLock={viewDialog.anchor && !viewDialog.creating ? {
            locked: !!data.structureLock,
            blocked: structureLocked,
            onChange: canEdit ? (scope, locked) => mutate({ type: 'database.lock', scope, locked }) : undefined,
          } : undefined}
          propertyManagement={canConfigure && !publicLink && !fixedViewId ? {
            pageId,
            onEdit: setPropertyDialog,
            onCreate: () => setPropertyDialog('new'),
            onSchemaUpdate: (updated, id) => {
              accept(updated);
              const restored = updated.schema.properties.find((property) => property.id === id);
              if (restored && active.current) setPropertyDialog(restored);
            },
          } : undefined}
          onConditionalColorsChange={canConfigure && !viewDialog.creating ? async (operation) => {
            const updated = await mutate({ type: 'view.conditionalColor', id: viewDialog.view.id, operation });
            return updated.views.find(({ id }) => id === viewDialog.view.id)?.conditionalColors ?? [];
          } : undefined}
          onImmediateLayoutChange={canConfigure && !viewDialog.creating ? async (patch) => {
            const id = viewDialog.view.id;
            await mutate({ type: 'view.update', id, patch });
            setViewDialog((current) => current?.view.id === id ? {
              ...current, savedView: { ...(current.savedView ?? current.view), ...patch },
            } : current);
          } : undefined}
          onSave={saveView}
          onDelete={
            canConfigure && !viewDialog.creating && primaryViews.length > 1
              ? () => deleteView(viewDialog.view.id)
              : undefined
          }
          onClose={() => setViewDialog(null)}
        />
      )}
      {showDataSources && hasDatabaseSources && canConfigure && <DatabaseDataSources hostId={pageId} title={data.title}
        viewCount={primaryViews.length} views={linkedViews} workspaceId={workspaceId}
        onCreate={createSource} onLink={addSourceView} onCopyView={copyLinkedView} onRename={renameSource} onTrash={trashSource} onUnlink={unlinkSource}
        onMove={data.permission === 'full' ? moveSource : undefined}
        onClose={() => setShowDataSources(false)} />}
      {canConfigure && showRowLayout && (
        <RowLayoutDialog sourceId={pageId} data={data} theme={theme} onMutation={mutate} onClose={() => setShowRowLayout(false)} />
      )}
      {canConfigure && viewAction && (
        <DatabaseViewActionDialog
          key={`${viewAction.id}:${viewAction.mode}`}
          mode={viewAction.mode}
          label={viewAction.label}
          onConfirm={(name) =>
            viewAction.mode === 'rename'
              ? mutate({ type: 'view.update', id: viewAction.id, patch: { name } })
              : deleteView(viewAction.id)
          }
          onClose={() => setViewAction(undefined)}
        />
      )}
      {canConfigure && templateDialog && (
        <DatabaseTemplateEditor
          key={templateDialog.template.id}
          data={data}
          template={templateDialog.template}
          creating={templateDialog.creating}
          choices={choices}
          theme={theme}
          onUpload={upload}
          onSave={saveTemplate}
          onClose={() => setTemplateDialog(undefined)}
        />
      )}
      {canConfigure && repeatDialog && (
        <DatabaseTemplateRepeatDialog
          key={repeatDialog.template.id}
          templateName={repeatDialog.template.name}
          repeat={repeatDialog.repeat}
          theme={theme}
          onSave={(settings) =>
            api.saveDatabaseTemplateRepeat(pageId, repeatDialog.template.id, settings)
          }
          onClose={() => setRepeatDialog(undefined)}
        />
      )}
      {row && (
        <RowDetail
          databaseId={pageId}
          row={row}
          data={publicLink ? { ...data, rowLayoutTabs: publicRowLayout } : data}
          readOnly={!canEdit || view.type === 'chart'}
          publicLink={publicLink}
          commentUser={publicLink ? publicCommentUser : undefined}
          snapshotRow={readOnlyPublicRow}
          materializeOnOpen={!relatedPreview && params.get('rowPreview') !== 'relation'}
          relatedPreview={!!relatedPreview}
          errorMessage={relatedPreview ? rowOpenError || error : undefined}
          renderLinkedView={publicLink ? (tab) => (
            <PublicRowLayoutView hostId={pageId} tabId={tab.id} rowId={tab.relationPropertyId ? row.id : undefined} />
          ) : undefined}
          theme={theme}
          mode={openMode === 'center' ? 'center' : 'side'}
          registerNavigationFlush={registerRowFlush}
          choices={choices}
          onRunButton={canEdit && !publicLink
            ? (...args) => runButton(row.id, ...args)
            : undefined}
          onUpload={upload}
          onCreateOption={canConfigure ? createOption : undefined}
          onEditStatusProperty={canConfigure && view.type !== 'chart' ? editProperty : undefined}
          onChangeOptionColor={canConfigure ? changeOptionColor : undefined}
          onDuplicateProperty={canConfigure && view.type !== 'chart'
            ? (id) => mutate({ type: 'property.duplicate', id, newId: crypto.randomUUID() })
            : undefined}
          onVisibilityChange={
            canConfigure && view.type !== 'chart'
              ? (propertyId, visibility) => mutate({ type: 'database.propertyVisibility', propertyId, visibility })
              : undefined
          }
          onMoveProperty={
            canConfigure && view.type !== 'chart'
              ? (propertyId, targetId, position, scope) =>
                  mutate({ type: 'database.rowProperty.move', propertyId, targetId, position, scope })
              : undefined
          }
          onPinProperty={
            canConfigure && view.type !== 'chart'
              ? (propertyId, pinned) => mutate({ type: 'database.rowProperty.pin', propertyId, pinned })
              : undefined
          }
          onPropertySectionChange={
            canConfigure && view.type !== 'chart'
              ? (operation) => mutate({ type: 'database.rowProperty.section', operation })
              : undefined
          }
          onPropertyPlacementChange={
            canConfigure && view.type !== 'chart'
              ? (placement) => mutate({ type: 'database.rowProperty.placement', placement })
              : undefined
          }
          onRowPageOptionsChange={
            canConfigure && view.type !== 'chart'
              ? (patch) => mutate({ type: 'database.rowPage.options', patch })
              : undefined
          }
          onRowPageWidthChange={
            canEdit && view.type !== 'chart'
              ? (rowFullWidth) => mutate({ type: 'row.pageWidth', id: row.id, rowFullWidth })
              : undefined
          }
          onPropertyModuleChange={
            canConfigure && view.type !== 'chart'
              ? (operation) => mutate({ type: 'database.rowProperty.module', operation })
              : undefined
          }
          onResetRowLayout={
            canConfigure && view.type !== 'chart' ? () => mutate({ type: 'database.rowLayout.reset' }) : undefined
          }
          peekNavigation={relatedPreview || params.get('rowPreview') === 'relation' ? undefined : {
            order: peekOrder, open: (entry) => void showRow(entry, openMode === 'center' ? 'center' : 'side'),
          }}
          onOpenRelatedRow={showRow}
          onOpenRelatedPage={openRelatedRow}
          onUpdateRelationDisplay={canConfigure && view.type !== 'chart'
            ? (id, databaseId, configuration) => mutate({ type: 'property.relationDisplay', id, databaseId, ...configuration }) : undefined}
          onCreateRelationPage={canEdit && !publicLink && view.type !== 'chart' ? createRelatedPage : undefined}
          onMove={canMoveItem(row) ? () => openRowMove([row], undefined, true) : undefined}
          onDependencyChange={canEdit && data.dependencies ? changeDependency : undefined}
          onAddSubItem={canEdit && data.subItemsEnabled ? addSubItem : undefined}
          onSetParent={canEdit && data.subItemsEnabled ? setParent : undefined}
          onChange={(propertyId, value) => writeCell(row.id, propertyId, value)}
          onClose={closeRow}
          onOpenPage={(childId) => void navigateToRow(childId)}
        />
      )}
      {rowMove && <DatabaseRowMoveDialog databaseId={pageId} items={rowMove.items} sidebarTarget={rowMove.target}
        beforeMove={async () => (await (flushRow.current?.() ?? true)) && !pending.current.length && !failed.current.length}
        onClose={() => setRowMove(undefined)} onMoved={completeRowMove} />}
      {activeDiscussion && commentRow && commentProperty && supportsPropertyComments(commentProperty, 'table') && (
        <PropertyCommentDialog
          key={`${activeDiscussion.childId}:${commentProperty.id}`}
          pageId={activeDiscussion.childId}
          propertyId={commentProperty.id}
          propertyName={commentProperty.name}
          canComment={canCommentOnDatabase}
          allowNewThread={canCommentOnProperty(commentRow, commentProperty, 'table')}
          publicLink={publicLink}
          currentUser={publicLink ? publicCommentUser : undefined}
          theme={theme}
          onClose={() => setDiscussion(undefined)}
        />
      )}
      {activeDiscussion && commentRow && !activeDiscussion.propertyId && (
        <RowDiscussionDialog
          key={activeDiscussion.childId}
          pageId={activeDiscussion.childId}
          pageName={discussionName || t('common.untitled')}
          canComment={canCommentOnDatabase}
          publicLink={publicLink}
          currentUser={publicLink ? publicCommentUser : undefined}
          theme={theme}
          onClose={() => setDiscussion(undefined)}
        />
      )}
      {canEdit && data.subItemsEnabled && hierarchyDialog && hierarchyRow && (
        <RowHierarchyDialog
          key={`${hierarchyRow.id}:${hierarchyDialog.mode}`}
          data={data}
          row={hierarchyRow}
          mode={hierarchyDialog.mode}
          descendants={databaseRowDescendants(data.rows, hierarchyRow.id)}
          onSave={(parentRowId) =>
            mutate(
              hierarchyDialog.mode === 'delete'
                ? { type: 'row.delete', id: hierarchyRow.id }
                : { type: 'row.reparent', id: hierarchyRow.id, parentRowId },
            )
          }
          onClose={() => setHierarchyDialog(undefined)}
        />
      )}
      {share && (
        <PublishDialog
          pageId={pageId}
          database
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
