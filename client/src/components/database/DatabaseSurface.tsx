import { lazy, Suspense, useState, useRef, useId, useMemo, type DragEvent, type ReactNode, type RefObject } from 'react';
import { useDatabasePeekOrder, type DatabasePeekOrder } from './useDatabasePeekOrder';
import { useSearchParams } from 'react-router-dom';
import type { DatabaseRowSidebarTarget } from '../../lib/databaseRowSidebarDrag';
import { calendarDayAtPoint } from '../../lib/calendarDayHit';
import { formatCalendarWeekLabel, packCalendarWeeks, type CalendarWeek, type CalendarWeekSpan } from '../../lib/calendarWeeks';
import type { SidebarDocumentTarget } from './useSidebarDocumentImport';
import { useListSidebarDocumentDrop } from './useListSidebarDocumentDrop';
import { useCalendarSidebarDocumentDrop } from './useCalendarSidebarDocumentDrop';
import { DatabaseUnscheduledPicker } from './DatabaseUnscheduledPicker';
import { useCalendarScheduleDrag, type CalendarEventSource } from './useCalendarScheduleDrag';
import { calendarWeekStart, shiftCalendarDays, useCalendarMonthScroll } from './useCalendarMonthScroll';
import { CalendarResizeHandles } from './CalendarResizeHandles';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownRight,
  FolderInput,
  GitFork,
  GripVertical,
  MessageCircle,
  MoreHorizontal,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  DbViewAggregation,
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
  User,
} from '../../lib/api';
import { createReaderDatabaseDateFilterContext, databaseRowsByArchive, isCompleteDatabaseFilter, rowValue, viewDateProperty, viewProperties, visibleRows } from '../../lib/databaseView';
import { databaseReaderTimeZone } from '../../lib/databaseCalendar';
import { databaseConditionalColorLookup } from '../../lib/databaseConditionalColor';
import { propertyTypeIcon } from '../../lib/databaseCells';
import { databaseGroupLabel, linearDatabaseGroups } from '../../lib/databaseGrouping';
import { parseDatabaseSnapshot } from '../../lib/databaseSnapshot';
import {
  subItemDisplay,
  subItemFilter,
  subItemTree,
  subItemViewRows,
  walkSubItems,
  withSubItemAncestors,
  type SubItemOutline,
} from '../../lib/databaseSubItems';
import type { DbBulkRowMutation, DbChartSlice, DbDashboardFilter, DbDashboardRow, DbGroupSettings, DbTimelineScale } from '../../../../worker/src/lib/database-types';
import type { DashboardViewMutation } from './DashboardWidgetViewSettings';
import {
  databaseDateTimestamp, databaseWallTimeAt, databaseZoneClock, moveDatabaseCalendarDate, resizeDatabaseCalendarDate, splitDatabaseDate,
  validDatabaseDate, type CalendarResizeEdge,
} from '../../../../worker/src/lib/database-date';
import { createDatabaseDateFilterContext } from '../../../../worker/src/lib/database-date-filter';
import { filterConditions } from '../../../../worker/src/lib/database-filters';
import { useDatabaseDayClock } from '../../hooks/useDatabaseDayClock';
import { CellDisplay, CellEditor, type CellChoice, type ChangeOptionColor, type CreateRelationPage, type UpdateRelationDisplay } from './CellValue';
import type { RunDatabaseRowButton } from './DatabaseButtonCell';
import { useI18n } from '../../i18n';
import './database.css';
import './conditional-color.css';
import { TableGrid, type ReorderTableRow, type TablePropertyComments, type TableRowDragHandle, type TableRowParentMove } from './TableGrid';
import { TimelineGrid } from './TimelineGrid';
import { DatabaseChart, type ChartGroupVisibilityChange } from './DatabaseChart';
import type { LinkedDestination } from './ChartDrilldown';
import type { TableColumnActions } from './TableColumnMenu';
import { SubItemToggle } from './SubItemToggle';
import { BoardGrid } from './BoardGrid';
import { GalleryDocumentDropSurface } from './GalleryDocumentDropSurface';
import { DatabaseCardGroups, DatabaseCardRows, type DatabaseCardRowDrag, type RenderDatabaseCard } from './DatabaseCardGroups';
import { RowDiscussionMarker } from './RowDiscussionMarker';
import { openRowDiscussionMenu, rowDiscussionCount, type DatabaseRowDiscussions } from './rowDiscussions';

const DatabaseMap = lazy(() => import('./DatabaseMap').then(({ DatabaseMap }) => ({ default: DatabaseMap })));
const DatabaseFeed = lazy(() => import('./DatabaseFeed').then(({ DatabaseFeed }) => ({ default: DatabaseFeed })));
const DatabaseDashboard = lazy(() => import('./DatabaseDashboard').then(({ DatabaseDashboard }) => ({ default: DatabaseDashboard })));

export type { DatabaseRowDiscussions } from './rowDiscussions';

function CalendarPeekRows({ weeks, peekOrder }: {
  weeks: readonly CalendarWeek<DbRow>[];
  peekOrder: RefObject<DatabasePeekOrder | undefined>;
}) {
  // A range contributes one occurrence per displayed week. RowDetail starts at the first occurrence of the open row.
  const rows = weeks.flatMap(({ spans }) => spans.map(({ row }) => row));
  useDatabasePeekOrder(peekOrder, { sections: [{ id: 'calendar', rows }] });
  return null;
}

interface Props {
  databaseId?: string;
  tablePageDropRegion?: RefObject<HTMLElement | null>;
  sidebarDocumentTarget?: SidebarDocumentTarget;
  publicLink?: boolean;
  commentUser?: User;
  activeRowId?: string | null;
  peekOrder?: RefObject<DatabasePeekOrder | undefined>;
  data: DbData;
  view: DbView;
  query?: string;
  readOnly: boolean;
  archivedOnly?: boolean;
  choices?: Record<string, CellChoice[]>;
  columnActions?: TableColumnActions;
  onOpenRow?: (row: DbRow) => void;
  onOpenRelatedPage?: (property: DbProperty, rowId: string) => void;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: CreateRelationPage;
  onOpenDashboardRow?: (row: DbRow, view: DbView) => void;
  onSaveDashboard?: (layout: DbDashboardRow[], expected: DbDashboardRow[]) => Promise<unknown>;
  onSaveDashboardFilters?: (filters: DbDashboardFilter[], expected: DbDashboardFilter[]) => Promise<unknown>;
  onMutateDashboardSourceView?: (action: DashboardViewMutation) => Promise<DbData>;
  dashboardStartsEditing?: boolean;
  propertyComments?: TablePropertyComments;
  rowDiscussions?: DatabaseRowDiscussions;
  onUpdate?: (row: DbRow, property: DbProperty, value: DbValue) => void | Promise<unknown>;
  onRunButton?: RunDatabaseRowButton;
  onUpdateCells?: (row: DbRow, cells: Record<string, DbValue>) => void;
  onScheduleRow?: (row: DbRow, cells: Record<string, DbValue>) => Promise<unknown>;
  onBulkMutate?: (action: DbBulkRowMutation) => Promise<DbData>;
  onMoveRows?: (items: DbRow[], target?: DatabaseRowSidebarTarget) => void;
  canMoveRow?: (row: DbRow) => boolean;
  onDependencyChange?: (predecessorId: string, successorId: string, enabled: boolean) => Promise<unknown>;
  onTimelineTableVisibility?: (visible: boolean) => void;
  onTimelineScale?: (scale: DbTimelineScale) => Promise<unknown>;
  onMoveTimelineRow?: (rowId: string, beforeId: string | null) => void;
  onMoveBoardRow?: (rowId: string, beforeId: string | null, cells?: Record<string, DbValue>) => void;
  onReorderTableRow?: ReorderTableRow;
  onReparentTableRows?: (move: TableRowParentMove) => Promise<unknown>;
  confirmTableReorderSorts?: boolean;
  onChangeGroups?: (axis: 'group' | 'subgroup', settings: DbGroupSettings) => void;
  onMoveTimelineColumn?: (propertyId: string, targetId: string, side: 'before' | 'after') => void;
  onTimelineAggregate?: (propertyId: string, operation: DbViewAggregation | '') => void;
  onSetChartGroupVisibility?: (change: ChartGroupVisibilityChange) => void;
  onSaveChartDrilldown?: (id: string, slice: DbChartSlice) => Promise<void>;
  chartDestinations?: LinkedDestination[];
  onSaveChartDrilldownToPage?: (id: string, pageId: string, slice: DbChartSlice) => Promise<void>;
  onAdd?: (cells?: Record<string, DbValue>, mode?: 'inline' | 'page', options?: { parentRowId?: string }) => Promise<DbRow | undefined>;
  onEditTableSettings?: (tab: 'filters' | 'group.settings', anchor: HTMLElement) => void;
  onProperty?: (property: DbProperty) => void;
  onAddProperty?: (anchor: HTMLElement) => void;
  onDelete?: (row: DbRow) => void;
  onArchive?: (row: DbRow) => void;
  onDuplicate?: (row: DbRow) => void;
  onAddSubItem?: (row: DbRow) => void;
  onSetParent?: (row: DbRow) => void;
  onAggregate?: (property: DbProperty, operation: DbViewAggregation | '') => void;
  onResize?: (property: DbProperty, width: number) => Promise<unknown>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onChangeOptionColor?: ChangeOptionColor;
  onUpload?: (files: File[]) => Promise<string[]>;
}
const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
function RowActions({
  rowId,
  tableHandle,
  dragHandle,
  onDiscuss,
  onDuplicate,
  onDelete,
  onArchive,
  onMove,
  onAddSubItem,
  onSetParent,
}: {
  rowId: string;
  tableHandle?: boolean;
  dragHandle?: TableRowDragHandle;
  onDiscuss?: () => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
  onArchive?: () => void;
  onMove?: () => void;
  onAddSubItem?: () => void;
  onSetParent?: () => void;
}) {
  const { t } = useI18n(),
    id = useId(),
    button = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  const commands = [
    { text: 'comments.rowDiscussionAdd', Icon: MessageCircle, action: onDiscuss, discuss: true },
    { text: 'dbx.subItems.add', Icon: CornerDownRight, action: onAddSubItem },
    { text: 'dbx.subItems.setParent', Icon: GitFork, action: onSetParent },
    { text: 'dbx.duplicate', Icon: Copy, action: onDuplicate },
    { text: 'page.actions.move', Icon: FolderInput, action: onMove, move: true },
    { text: 'page.archive.action', Icon: Archive, action: onArchive, archive: true },
    { text: 'dbx.deleteRow', Icon: Trash2, action: onDelete, danger: true },
  ];
  return (
    <>
      <button
        type="button"
        className="qdb-row-actions"
        ref={button}
        popoverTarget={id}
        aria-label={t('dbx.rowActions')}
        aria-haspopup="menu"
        aria-keyshortcuts={dragHandle?.onKeyDown ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        draggable={!!dragHandle}
        {...dragHandle}
        data-table-row-action-trigger={tableHandle ? rowId : undefined}
        data-row-discussion-trigger={onDiscuss ? rowId : undefined}
      >
        {tableHandle ? <GripVertical size={15} aria-hidden="true" /> : <MoreHorizontal size={16} aria-hidden="true" />}
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        className="qdb-row-menu"
        onToggle={(event) => {
          if (!event.currentTarget.matches(':popover-open')) return;
          const popover = event.currentTarget;
          const rect = button.current?.getBoundingClientRect();
          if (!rect) return;
          const { width, height } = popover.getBoundingClientRect();
          popover.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, rect.bottom + 4))}px`;
          popover.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, tableHandle ? rect.left : rect.right - width))}px`;
        }}
      >
        {commands.map(
          ({ text, Icon, action, danger, discuss, archive, move }) =>
            action && (
              <button
                type="button"
                role="menuitem"
                className={danger ? 'qdb-danger' : undefined}
                data-row-discussion-action={discuss ? rowId : undefined}
                data-row-archive-action={archive ? rowId : undefined}
                data-row-move-action={move ? rowId : undefined}
                key={text}
                onClick={() => {
                  menu.current?.hidePopover();
                  action();
                }}
              >
                <Icon size={14} aria-hidden="true" />
                {t(text)}
              </button>
            ),
        )}
      </div>
    </>
  );
}

export function DatabaseSurface({
  databaseId,
  tablePageDropRegion,
  sidebarDocumentTarget,
  publicLink,
  commentUser,
  activeRowId,
  peekOrder,
  data,
  view,
  query = '',
  readOnly,
  archivedOnly = false,
  choices = {},
  columnActions,
  onOpenRow,
  onOpenRelatedPage,
  onUpdateRelationDisplay,
  onCreateRelationPage,
  onOpenDashboardRow,
  onSaveDashboard,
  onSaveDashboardFilters,
  onMutateDashboardSourceView,
  dashboardStartsEditing,
  propertyComments,
  rowDiscussions,
  onUpdate,
  onRunButton,
  onUpdateCells,
  onScheduleRow,
  onBulkMutate,
  onMoveRows,
  canMoveRow,
  onDependencyChange,
  onTimelineTableVisibility,
  onTimelineScale,
  onMoveTimelineRow,
  onMoveBoardRow,
  onReorderTableRow,
  onReparentTableRows,
  confirmTableReorderSorts,
  onChangeGroups,
  onMoveTimelineColumn,
  onTimelineAggregate,
  onSetChartGroupVisibility,
  onSaveChartDrilldown,
  chartDestinations,
  onSaveChartDrilldownToPage,
  onAdd,
  onEditTableSettings,
  onProperty,
  onAddProperty,
  onDelete,
  onArchive,
  onDuplicate,
  onAddSubItem,
  onSetParent,
  onAggregate,
  onResize,
  onCreateOption,
  onChangeOptionColor,
  onUpload,
}: Props) {
  const { t, locale } = useI18n();
  const listDocumentDrop = useListSidebarDocumentDrop(databaseId, view.id,
    view.type === 'list' && !readOnly ? sidebarDocumentTarget : undefined);
  const calendarDocumentDrop = useCalendarSidebarDocumentDrop(databaseId, view.id,
    view.type === 'calendar' && !readOnly ? sidebarDocumentTarget : undefined);
  const calendarScheduleDrag = useCalendarScheduleDrag();
  const calendarDescriptionId = useId();
  const calendarSchedulePending = useRef(false);
  const [calendarResizePreview, setCalendarResizePreview] = useState<{
    scope: string; rowId: string; edge: CalendarResizeEdge; source: string; value: string;
  }>();
  const calendarGrab = useRef<{ scope: string; rowId: string; day: string }>(undefined);
  const [calendarScheduleError, setCalendarScheduleError] = useState<{ scope: string; message: string }>();
  const [limit, setLimit] = useState(100);
  const [calendarAnchor, setCalendarAnchor] = useState(() => new Date());
  const [calendarPeekScope, setCalendarPeekScope] = useState<string>();
  const [subItemExpansion, setSubItemExpansion] = useState<{ context: string; rows: Map<string, boolean> }>();
  const frozenDate = data.dateFilterSnapshot;
  useDatabaseDayClock(!frozenDate && (filterConditions(view.filters).some((filter) => !!filter.relativeDate) ||
    !!view.conditionalColors?.some(({ condition }) => !!condition.relativeDate)));
  const dateContext = frozenDate ? createDatabaseDateFilterContext({ ...frozenDate, now: new Date(frozenDate.now) })
    : createReaderDatabaseDateFilterContext();
  const monthScroll = useCalendarMonthScroll(
    view.type === 'calendar' && view.calendarDisplayUnit !== 'week' && !!viewDateProperty(data, view),
    calendarAnchor, dateContext.weekStartsOn, view.id,
  );
  if (view.type === 'dashboard') {
    return <Suspense fallback={<p role="status" className="qdb-empty">{t('common.loading')}</p>}>
      <DatabaseDashboard data={data} view={view} query={query} databaseId={databaseId} readOnly={readOnly}
        canLoadSource={!!databaseId && !publicLink} onSave={onSaveDashboard} onSaveFilters={onSaveDashboardFilters}
        onMutateSourceView={onMutateDashboardSourceView}
        startEditing={dashboardStartsEditing}
        onOpen={onOpenDashboardRow ?? onOpenRow} onUpdate={onUpdate}
        onOpenRelatedPage={onOpenRelatedPage} onUpdateRelationDisplay={onUpdateRelationDisplay}
        onCreateRelationPage={onCreateRelationPage} />
    </Suspense>;
  }
  const displayedRows = databaseRowsByArchive(data, archivedOnly);
  const displayData = { ...data, relationOptions: { ...choices, ...data.relationOptions }, rows: displayedRows };
  const conditionalColor = databaseConditionalColorLookup(displayData, view, dateContext);
  const matches = subItemViewRows(displayData, view, query, dateContext),
    properties = viewProperties(data, view),
    title = data.schema.properties.find((property) => property.type === 'title')!;
  const rowTitle = (row: DbRow) => String(rowValue(data, row, title) ?? '') || t('common.untitled');
  const display = data.subItemsEnabled && !archivedOnly ? subItemDisplay(view) : 'flat';
  const flatParentCounts = data.subItemsEnabled && !archivedOnly && view.type === 'table' &&
    display === 'flat' && subItemFilter(view) === 'parents'
    ? new Map([...subItemTree(displayedRows).children].map(([id, children]) => [id, children.length]))
    : undefined;
  const treeRows = display === 'nested' ? withSubItemAncestors(displayData, view, matches, dateContext) : matches;
  const tree = display === 'flat' ? undefined : subItemTree(treeRows);
  const allEntries = display === 'nested' && tree ? walkSubItems(tree.roots, tree.children) : undefined;
  const entries = allEntries && new Map(allEntries.map((entry) => [entry.row.id, entry]));
  const rowContext = JSON.stringify([view.id, query, view.filterMode, view.filters, view.chartSlices, view.subItemsDisplay, view.subItemsFilter]);
  const collapsed = new Set<string>();
  if (view.type === 'table' && entries) {
    const revealingMatches = query.trim() || filterConditions(view.filters).some(isCompleteDatabaseFilter) || view.chartSlices?.length;
    const expand = new Set<string>();
    if (revealingMatches) {
      const matchingRows = !query.trim() && subItemFilter(view) === 'parents'
        ? visibleRows(displayData, view, '', dateContext) : matches;
      for (const row of matchingRows) {
        if (!entries.has(row.id)) continue;
        let parentId = row.parentRowId;
        while (parentId && entries.has(parentId) && !expand.has(parentId)) {
          expand.add(parentId);
          parentId = entries.get(parentId)?.row.parentRowId;
        }
      }
    }
    for (const { row, childCount } of entries.values()) {
      if (childCount && !expand.has(row.id)) collapsed.add(row.id);
    }
  }
  if (subItemExpansion?.context === rowContext) {
    for (const [id, expanded] of subItemExpansion.rows) {
      if (expanded) collapsed.delete(id);
      else collapsed.add(id);
    }
  }
  const setSubItemExpanded = (id: string, expanded: boolean) => setSubItemExpansion((current) => {
    const rows = new Map(current?.context === rowContext ? current.rows : undefined);
    rows.set(id, expanded);
    return { context: rowContext, rows };
  });
  const outline: SubItemOutline | undefined = entries
    ? {
        entries,
        collapsed,
        toggle: (id) => setSubItemExpanded(id, collapsed.has(id)),
        setExpanded: setSubItemExpanded,
      }
    : undefined;
  const rows =
    display === 'cards' && tree
      ? tree.roots
      : display === 'nested' && tree
        ? walkSubItems(tree.roots, tree.children, collapsed).map(({ row }) => row)
        : matches;
  const summaryRows = allEntries?.map(({ row }) => row) ?? rows;
  const propertyChoices = (property: DbProperty) =>
    data.relationOptions?.[property.id] ?? choices[property.id] ?? [];
  const statusDisplay = (property: DbProperty) =>
    property.type === 'status' ? view.statusDisplay?.[property.id] : undefined;
  const cell = (row: DbRow, property: DbProperty, editable = true) => (
    <CellEditor
      property={property}
      value={rowValue(data, row, property)}
      error={data.errors?.[row.id]?.[property.id]}
      choices={propertyChoices(property)}
      statusDisplay={statusDisplay(property)}
      readOnly={readOnly || !editable}
      onUpload={onUpload}
      onChange={(value) => onUpdate?.(row, property, value)}
      onRunButton={!readOnly && editable && onRunButton ? (...args) => onRunButton(row.id, ...args) : undefined}
      onCreateOption={onCreateOption ? (name) => onCreateOption(property, name) : undefined}
      onEditStatusProperty={onProperty && property.type === 'status' ? () => onProperty(property) : undefined}
      onChangeOptionColor={onChangeOptionColor}
      onUpdateRelationDisplay={onUpdateRelationDisplay}
      onCreateRelationPage={onCreateRelationPage && data.relationCreatePermissions?.[property.id]
        ? (body) => onCreateRelationPage(row.id, property.id, body) : undefined}
    />
  );
  const actions = (row: DbRow, showDiscussion = true, tableHandle = false, dragHandle?: TableRowDragHandle) => {
    const addSubItem = !readOnly && data.subItemsEnabled && onAddSubItem;
    const setParent = !readOnly && data.subItemsEnabled && onSetParent;
    const canDiscuss = showDiscussion && rowDiscussions?.canComment;
    const move = !readOnly && canMoveRow?.(row) && onMoveRows;
    if (!canDiscuss && !addSubItem && !setParent && !move && (readOnly || (!onDuplicate && !onDelete && !onArchive))) return null;
    return (
      <RowActions
        rowId={row.id}
        tableHandle={tableHandle}
        dragHandle={dragHandle}
        onDiscuss={canDiscuss ? () => rowDiscussions.onOpen(row) : undefined}
        onDuplicate={!readOnly && onDuplicate ? () => onDuplicate(row) : undefined}
        onDelete={!readOnly && onDelete ? () => onDelete(row) : undefined}
        onArchive={!readOnly && onArchive ? () => onArchive(row) : undefined}
        onMove={move ? () => move([row]) : undefined}
        onAddSubItem={
          addSubItem
            ? () => {
                outline?.setExpanded(row.id, true);
                addSubItem(row);
              }
            : undefined
        }
        onSetParent={setParent ? () => setParent(row) : undefined}
      />
    );
  };
  const discussion = (row: DbRow, name = rowTitle(row)) => (
    <RowDiscussionMarker discussions={rowDiscussions} row={row} name={name} />
  );
  const discussOnContextMenu = rowDiscussions?.canComment ? openRowDiscussionMenu : undefined;
  const cardSubItems = (row: DbRow) => {
    const children = display === 'cards' ? tree?.children : undefined;
    const top = children?.get(row.id);
    if (!children || !top?.length) return null;
    const descendants = walkSubItems(top, children);
    return (
      <>
        <ul className="qdb-card-subitems" aria-label={t('dbx.subItems.label')}>
          {descendants.slice(0, limit).map(({ row: subItem, depth }) => (
            <li
              key={subItem.id}
              data-row-id={subItem.id}
              onContextMenu={discussOnContextMenu}
              style={{ paddingInlineStart: Math.min(depth, 4) * 10 }}
            >
              {onOpenRow ? (
                <button type="button" onClick={() => onOpenRow(subItem)}>
                  {rowTitle(subItem)}
                </button>
              ) : (
                <span>{rowTitle(subItem)}</span>
              )}
              {discussion(subItem)}
              {actions(subItem)}
            </li>
          ))}
        </ul>
        {descendants.length > limit && (
          <button
            type="button"
            className="qdb-load-more"
            onClick={() => setLimit((value) => value + 100)}
          >
            {t('dbx.loadMore', { count: descendants.length - limit })}
          </button>
        )}
      </>
    );
  };
  const card = (row: DbRow, drag?: DatabaseCardRowDrag, rememberGroup?: () => void) => (
    <article
      className="qdb-card"
      key={row.id}
      data-row-id={row.id}
      data-conditional-color={conditionalColor?.(row)?.row}
      onContextMenu={discussOnContextMenu}
      {...drag}
    >
      <div className="qdb-card-heading">
        <button type="button" disabled={!onOpenRow} onClick={() => {
          rememberGroup?.();
          onOpenRow?.(row);
        }}>
          {rowTitle(row)}
        </button>
        {actions(row)}
      </div>
      {properties
        .filter((property) => property.type !== 'title')
        .slice(0, 4)
        .map((property) => (
          <div className="qdb-card-property" key={property.id}>
            <span>{property.name}</span>
            {property.type === 'button' || statusDisplay(property) === 'checkbox' ? (
              cell(row, property)
            ) : (
              <CellDisplay
                property={property}
                value={rowValue(data, row, property)}
                choices={propertyChoices(property)}
                error={data.errors?.[row.id]?.[property.id]}
              />
            )}
          </div>
        ))}
      {cardSubItems(row)}
      {rowDiscussionCount(row, rowDiscussions) > 0 && (
        <footer className="qdb-card-discussion">{discussion(row)}</footer>
      )}
    </article>
  );
  const loadMore = () => setLimit((value) => value + 100);
  const addInGroup = !readOnly && onAdd
    ? (cells: Record<string, DbValue>) => void onAdd(cells, 'page')
    : undefined;
  const more = rows.length > limit && (
    <button
      type="button"
      className="qdb-load-more"
      onClick={loadMore}
    >
      {t('dbx.loadMore', { count: rows.length - limit })}
    </button>
  );
  if (view.type === 'board') {
    return (
      <BoardGrid
        databaseId={databaseId}
        sidebarDocumentTarget={sidebarDocumentTarget}
        data={displayData}
        view={view}
        rows={rows}
        peekOrder={peekOrder}
        limit={limit}
        readOnly={readOnly}
        renderCard={card}
        onLoadMore={loadMore}
        onAdd={onAdd}
        onUpdateCells={onUpdateCells}
        onChangeGroups={onChangeGroups}
        onMoveRow={onMoveBoardRow}
      />
    );
  }
  if (view.type === 'gallery' || view.type === 'list') {
    const cardProperties = properties.filter((property) => property.type !== 'title').slice(0, 3);
    const grouping = linearDatabaseGroups(displayData, view, rows, {
      summaryRows,
      rowForGroup: (row) => {
        const rootId = outline?.entries.get(row.id)?.rootId;
        return (rootId && outline?.entries.get(rootId)?.row) || row;
      },
      label: (property, value, member) => databaseGroupLabel(displayData, property, value, t, locale, member),
      locale,
    });
    const listRow: RenderDatabaseCard = (row, drag, bucket, rememberGroup) => {
      const entry = outline?.entries.get(row.id);
      const name = rowTitle(row);
      return (
        <div
          className="qdb-list-row"
          key={row.id}
          data-row-id={row.id}
          data-conditional-color={conditionalColor?.(row)?.row}
          data-subitem-depth={entry?.depth}
          onContextMenu={discussOnContextMenu}
          {...drag}
          {...listDocumentDrop.rowProps(row.id, bucket && grouping ? { property: grouping.property, bucket } : undefined)}
        >
          {entry && outline && (
            <SubItemToggle
              name={name}
              depth={entry.depth}
              count={entry.childCount}
              expanded={!outline.collapsed.has(row.id)}
              onToggle={() => outline.toggle(row.id)}
            />
          )}
          <button
            type="button"
            className="qdb-list-title"
            disabled={!onOpenRow}
            onClick={() => {
              rememberGroup?.();
              onOpenRow?.(row);
            }}
          >
            {name}
          </button>
          {discussion(row, name)}
          {cardProperties.map((property) => (
            <div className="qdb-list-value" key={property.id}>
              {cell(row, property, statusDisplay(property) === 'checkbox')}
            </div>
          ))}
          {actions(row)}
        </div>
      );
    };
    const renderRow: RenderDatabaseCard = view.type === 'gallery'
      ? (row, drag, _group, rememberGroup) => card(row, drag, rememberGroup) : listRow;
    const listDropError = view.type === 'list' && listDocumentDrop.error &&
      <p role="alert" className="qdb-error">{listDocumentDrop.error}</p>;
    const content = grouping ? (
      <>
        {listDropError}
        <DatabaseCardGroups
          key={`${view.id}:${view.type}:${grouping.property.id}`}
          layout={view.type}
          {...grouping}
          limit={limit}
          peekOrder={peekOrder}
          renderRow={renderRow}
          onLoadMore={loadMore}
          onAdd={addInGroup}
          groupValue={(row) => rowValue(data, row, grouping.property)}
          canDragRow={(row) => !outline?.entries.get(row.id)?.depth}
          onUpdate={readOnly ? undefined : onUpdateCells}
        />
      </>
    ) : (
      <>
        {listDropError}
        <DatabaseCardRows layout={view.type} peekOrder={peekOrder} rows={rows.slice(0, limit)} renderRow={renderRow} />
        {more}
        {!rows.length && <p className="qdb-empty">{t('dbx.noRows')}</p>}
      </>
    );
    if (view.type !== 'gallery' || !sidebarDocumentTarget || readOnly) return content;
    return (
      <GalleryDocumentDropSurface databaseId={databaseId} viewId={view.id} target={sidebarDocumentTarget}>
        {content}
      </GalleryDocumentDropSurface>
    );
  }
  if (view.type === 'map') {
    return <Suspense fallback={<p role="status" className="qdb-empty">{t('common.loading')}</p>}>
      <DatabaseMap data={displayData} view={view} rows={rows} rowTitle={rowTitle} onOpenRow={onOpenRow}
        onAdd={readOnly ? undefined : onAdd} />
    </Suspense>;
  }
  if (view.type === 'feed') {
    return <Suspense fallback={<p role="status" className="qdb-empty">{t('common.loading')}</p>}>
      <DatabaseFeed key={view.id} data={displayData} view={view} rows={rows} properties={properties}
        databaseId={databaseId} publicLink={publicLink} commentUser={commentUser} activeRowId={activeRowId}
        allowComments={!archivedOnly && (!publicLink || !!commentUser) && !!data.permission && data.permission !== 'view'}
        rowTitle={rowTitle} renderProperty={(row, property) => cell(row, property, false)}
        rowActions={(row) => actions(row, false)} rowColor={(row) => conditionalColor?.(row)?.row}
        onOpenRow={onOpenRow} onAdd={!readOnly && onAdd ? () => void onAdd({}, 'page') : undefined} />
    </Suspense>;
  }
  if (view.type === 'chart') {
    return <DatabaseChart
      data={displayData}
      view={view}
      rows={rows}
      query={query}
      rowTitle={rowTitle}
      onOpenRow={onOpenRow}
      onSetGroupVisibility={readOnly ? undefined : onSetChartGroupVisibility}
      onSaveDrilldown={readOnly ? undefined : onSaveChartDrilldown}
      destinations={chartDestinations}
      onSaveDrilldownToPage={onSaveChartDrilldownToPage}
    />;
  }
  if (view.type === 'timeline') {
    return (
      <TimelineGrid
        databaseId={databaseId}
        sidebarDocumentTarget={readOnly ? undefined : sidebarDocumentTarget}
        data={displayData}
        view={view}
        rows={rows}
        peekOrder={peekOrder}
        summaryRows={summaryRows}
        outline={outline}
        actions={data.subItemsEnabled && (onAddSubItem || onSetParent) ? (row) => actions(row, false) : undefined}
        discussionActions={rowDiscussions?.canComment || onMoveRows ? actions : undefined}
        rowDiscussions={rowDiscussions}
        rowTitle={rowTitle}
        renderCell={cell}
        conditionalColor={conditionalColor}
        onOpenRow={onOpenRow}
        onAddInGroup={addInGroup}
        onUpdate={readOnly ? undefined : onUpdateCells}
        onScheduleRow={readOnly ? undefined : onScheduleRow}
        onDependencyChange={readOnly ? undefined : onDependencyChange}
        onTableVisibility={readOnly ? undefined : onTimelineTableVisibility}
        onScaleChange={onTimelineScale}
        onMoveRow={readOnly ? undefined : onMoveTimelineRow}
        onMoveColumn={readOnly ? undefined : onMoveTimelineColumn}
        onAggregate={readOnly ? undefined : onTimelineAggregate}
      />
    );
  }
  if (view.type === 'calendar') {
    const date = viewDateProperty(data, view);
    const systemTimeZone = date?.type === 'created_time' || date?.type === 'last_edited_time' ? databaseReaderTimeZone() : undefined;
    const systemClock = systemTimeZone && databaseZoneClock(systemTimeZone);
    const eventTimeFormat = new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone: systemTimeZone ?? 'UTC' });
    const firstDayFormat = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    const cardProperties = properties.filter((property) => property.type !== 'title' && property.type !== 'button');
    const weekly = view.calendarDisplayUnit === 'week';
    const monthStart = monthScroll.month;
    const year = weekly ? calendarAnchor.getFullYear() : monthStart.getFullYear();
    const month = weekly ? calendarAnchor.getMonth() : monthStart.getMonth();
    const start = weekly ? calendarWeekStart(calendarAnchor, dateContext.weekStartsOn) : monthScroll.firstDay;
    const days = Array.from({ length: weekly ? 7 : monthScroll.dayCount }, (_, index) => shiftCalendarDays(start, index));
    const showWeekends = view.calendarShowWeekends !== false;
    const calendarPeriodLabel = weekly
      ? formatCalendarWeekLabel(locale, start, days[6]!)
      : new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(monthStart);
    const goToPeriod = (direction: -1 | 1) => setCalendarAnchor((current) =>
      weekly ? shiftCalendarDays(current, direction * 7) : new Date(year, month + direction, 1));
    const computedDateSource = date?.type === 'formula' || date?.type === 'rollup';
    const durationDateSource = date?.type === 'rollup' && date.rollup?.aggregation === 'date_range';
    const dated = rows.map((row) => {
      const [rawStart, end] = splitDatabaseDate(date ? rowValue(data, row, date) : null);
      let start = rawStart;
      if (systemClock) {
        const instant = Date.parse(rawStart);
        start = Number.isFinite(instant) ? new Date(databaseWallTimeAt(systemClock, instant)).toISOString() : '';
      }
      if (computedDateSource && (!validDatabaseDate(start) ||
        (end && (!validDatabaseDate(end) || databaseDateTimestamp(end) < databaseDateTimestamp(start)))))
        return { row, start: '', end: '', startTime: '' };
      return { row, start: start.slice(0, 10), end: (end || start).slice(0, 10), startTime: start };
    });
    const dayByKey = new Map(days.map((day) => [dayKey(day), day]));
    const weeks = packCalendarWeeks([...dayByKey.keys()], dated, showWeekends);
    const unscheduled = dated.filter(({ start }) => !start).map(({ row }) => row);
    const today = new Date();
    const todayKey = dayKey(today);
    const monthIncludesToday = today.getFullYear() === year && today.getMonth() === month;
    const defaultScheduleDay = monthIncludesToday ? today
      : weekly ? start : calendarWeekStart(monthStart, dateContext.weekStartsOn);
    const scheduleScope = JSON.stringify([databaseId, view.id, date?.id]);
    const canSchedule = !readOnly && date?.type === 'date' && !!onScheduleRow;
    const preview = canSchedule && calendarResizePreview?.scope === scheduleScope && dated.some(({ row }) =>
      row.id === calendarResizePreview.rowId && rowValue(data, row, date) === calendarResizePreview.source)
      ? calendarResizePreview : undefined;
    const [previewStart, previewEnd] = splitDatabaseDate(preview?.value);
    const previewWeeks = preview ? packCalendarWeeks([...dayByKey.keys()], dated.map((entry) => entry.row.id === preview.rowId
      ? { ...entry, start: previewStart.slice(0, 10), end: (previewEnd || previewStart).slice(0, 10), startTime: previewStart }
      : entry), showWeekends) : undefined;
    const schedule = async (row: DbRow, day: string, scheduled?: CalendarEventSource, edge?: CalendarResizeEdge) => {
      if (!canSchedule || calendarSchedulePending.current) return;
      const current = rowValue(data, row, date);
      if (scheduled ? current !== scheduled.value : !!current) return;
      const value = !scheduled ? day : edge
        ? resizeDatabaseCalendarDate(scheduled.value, edge, day)
        : moveDatabaseCalendarDate(scheduled.value, scheduled.day, day);
      if (!value) return;
      calendarSchedulePending.current = true;
      setCalendarScheduleError(undefined);
      try {
        await onScheduleRow(row, { [date.id]: value });
      } finally {
        calendarSchedulePending.current = false;
      }
    };
    const scheduleDrop = (rowId: string, day: string, scheduled?: CalendarEventSource, edge?: CalendarResizeEdge) => {
      const row = rows.find(({ id }) => id === rowId);
      if (row) void schedule(row, day, scheduled, edge).catch((error: unknown) => setCalendarScheduleError({
        scope: scheduleScope, message: error instanceof Error ? error.message : t('dbx.saveFailed'),
      }));
    };
    const calendarRow = (row: DbRow, dates: readonly string[], rangeStartsHere: boolean, current: DbValue | undefined) => {
      const hasCard = data.subItemsEnabled || rowDiscussions?.canComment || rowDiscussionCount(row, rowDiscussions) > 0;
      const name = rowTitle(row);
      const color = conditionalColor?.(row)?.row;
      const movable = canSchedule && typeof current === 'string' && !!current;
      const [startDate] = splitDatabaseDate(current);
      const hasTime = startDate.includes('T') && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startDate.slice(11, 16));
      const wallTime = hasTime ? `${startDate.slice(0, 16)}:00Z` : `${startDate}T00:00:00Z`;
      const instant = hasTime || durationDateSource ? Date.parse(systemClock ? startDate : wallTime) : NaN;
      const eventTime = rangeStartsHere && Number.isFinite(instant) ? eventTimeFormat.format(instant) : undefined;
      const values = cardProperties.flatMap((property) => {
        const value = rowValue(data, row, property);
        const error = data.errors?.[row.id]?.[property.id];
        if (!error && (value == null || value === '' || (Array.isArray(value) && !value.length))) return [];
        return [<span key={property.id} className="qdb-calendar-property" data-calendar-property={property.id} title={property.name}>
          <CellDisplay property={property} value={value} error={error} choices={propertyChoices(property)} interactive={false} />
        </span>];
      });
      const descriptionId = values.length ? `${calendarDescriptionId}-${row.id}-${dates[0]}` : undefined;
      const open = (
        <button
          type="button"
          className="qdb-calendar-row"
          data-calendar-start-time={eventTime ? true : undefined}
          aria-label={descriptionId ? (eventTime ? `${name} ${eventTime}` : name) : undefined}
          aria-describedby={descriptionId}
          data-row-id={hasCard ? undefined : row.id}
          data-conditional-color={hasCard ? undefined : color}
          disabled={!onOpenRow}
          onClick={() => {
            setCalendarPeekScope(scheduleScope);
            onOpenRow?.(row);
          }}
          draggable={movable}
          onPointerDown={movable ? (event) => {
            const day = calendarDayAtPoint(event.currentTarget, event.clientX, event.clientY);
            calendarGrab.current = day && dates.includes(day) ? { scope: scheduleScope, rowId: row.id, day } : undefined;
          } : undefined}
          onDragStart={movable ? (event) => {
            const grab = calendarGrab.current;
            calendarGrab.current = undefined;
            const day = grab?.scope === scheduleScope && grab.rowId === row.id ? grab.day
              : calendarDayAtPoint(event.currentTarget, event.clientX, event.clientY);
            if (!day || !dates.includes(day)) {
              event.preventDefault();
              return;
            }
            calendarScheduleDrag.start(event, scheduleScope, row.id, { day, value: current });
          } : undefined}
          onDragEnd={movable ? calendarScheduleDrag.clear : undefined}
        >
          <span className="qdb-calendar-row-heading">
            <span className="qdb-calendar-title">{name}</span>
            {eventTime && <time dateTime={startDate} className="qdb-calendar-event-time">{eventTime}</time>}
          </span>
          {descriptionId && <span id={descriptionId} className="qdb-calendar-properties">{values}</span>}
        </button>
      );
      if (!hasCard) return open;
      return (
        <div
          className="qdb-calendar-card"
          data-row-id={row.id}
          data-conditional-color={color}
          onContextMenu={discussOnContextMenu}
        >
          <div className="qdb-calendar-card-heading">
            {open}
            {discussion(row)}
            {actions(row)}
          </div>
          {cardSubItems(row)}
        </div>
      );
    };
    const scheduleAt = (event: DragEvent<HTMLDivElement>, day: string) =>
      canSchedule && calendarScheduleDrag.receive(event, scheduleScope, day, (id, source) => scheduleDrop(id, day, source));
    const calendarSpan = (span: CalendarWeekSpan<DbRow>, weekDays: readonly string[], mode?: 'capture' | 'preview') => {
      const { row, firstDayIndex, lastDayIndex, lane, rangeStartsHere, rangeEndsHere } = span;
      const dates = weekDays.slice(firstDayIndex, lastDayIndex + 1);
      const current = mode === 'preview' ? preview?.value : date && rowValue(data, row, date);
      const resizeStart = rangeStartsHere ? dates[0] : undefined;
      const resizeEnd = rangeEndsHere ? dates.at(-1) : undefined;
      const resize = mode !== 'preview' && canSchedule && typeof current === 'string' && (resizeStart || resizeEnd)
        ? <CalendarResizeHandles title={rowTitle(row)} start={resizeStart} end={resizeEnd} onResize={(edge, day) => {
            const endpoint = edge === 'start' ? resizeStart : resizeEnd;
            if (endpoint) scheduleDrop(row.id, day, { day: endpoint, value: current }, edge);
          }} onPreview={(edge, day) => {
            const value = day && resizeDatabaseCalendarDate(current, edge, day);
            if (value) {
              setCalendarResizePreview({ scope: scheduleScope, rowId: row.id, edge, source: current, value });
            } else {
              setCalendarResizePreview((previous) => previous?.scope === scheduleScope && previous.rowId === row.id &&
                previous.edge === edge && previous.source === current ? undefined : previous);
            }
          }} />
        : null;
      const range = dates.length > 1 || !rangeStartsHere || !rangeEndsHere;
      const drop = date?.type === 'date' ? calendarDocumentDrop.dropProps(date.id, dates, row.id) : {};
      const receive = (event: DragEvent<HTMLDivElement>) => {
        const day = calendarDayAtPoint(event.currentTarget, event.clientX, event.clientY);
        if (!day || !dates.includes(day)) return;
        if (scheduleAt(event, day)) return;
        if (event.type === 'dragover') drop.onDragOver?.(event);
        else drop.onDrop?.(event);
      };
      return (
        <div
          key={mode === 'preview' ? `preview:${row.id}` : row.id}
          className="qdb-calendar-span"
          data-calendar-span-row={mode === 'capture' ? undefined : row.id}
          data-calendar-resize-capture={mode === 'capture' || undefined}
          data-calendar-resize-draft={mode === 'preview' || undefined}
          aria-hidden={mode ? true : undefined}
          inert={mode === 'preview' || undefined}
          data-calendar-span-start={dates[0]}
          data-calendar-span-end={dates.at(-1)}
          data-calendar-range={range || undefined}
          data-range-start={rangeStartsHere}
          data-range-end={rangeEndsHere}
          data-calendar-resizable={!!resize || undefined}
          style={{ gridColumn: dates.length > 1 ? `${firstDayIndex + 1} / span ${dates.length}` : undefined, gridRow: lane + 2 }}
          data-calendar-document-drop={drop['data-calendar-document-drop']}
          onDragOver={receive}
          onDrop={receive}
          onDragLeave={(event) => {
            calendarScheduleDrag.leave(event, scheduleScope);
            drop.onDragLeave?.(event);
          }}
        >
          {calendarRow(row, dates, rangeStartsHere, current)}
          {resize}
        </div>
      );
    };
    return (
      <div className="qdb-calendar" data-calendar-display-unit={weekly ? 'week' : 'month'} data-show-weekends={showWeekends}>
        {peekOrder && calendarPeekScope === scheduleScope && <CalendarPeekRows weeks={weeks} peekOrder={peekOrder} />}
        <header>
          <strong>{calendarPeriodLabel}</strong>
          {date?.type === 'date' && <DatabaseUnscheduledPicker rows={unscheduled} rowTitle={rowTitle} onOpenRow={onOpenRow && ((row) => {
            setCalendarPeekScope(undefined);
            onOpenRow(row);
          })}
            onScheduleRow={canSchedule ? (row) => schedule(row, dayKey(defaultScheduleDay)) : undefined}
            onDragStart={canSchedule ? (event, row) => calendarScheduleDrag.start(event, scheduleScope, row.id) : undefined}
            onDragEnd={calendarScheduleDrag.clear} />}
          <button
            type="button"
            onClick={() => setCalendarAnchor(new Date())}
          >
            {t('dbx.today')}
          </button>
          <button
            type="button"
            aria-label={t(weekly ? 'dbx.calendar.previousWeek' : 'dbx.previousMonth')}
            onClick={() => goToPeriod(-1)}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            aria-label={t(weekly ? 'dbx.calendar.nextWeek' : 'dbx.nextMonth')}
            onClick={() => goToPeriod(1)}
          >
            <ChevronRight size={16} />
          </button>
        </header>
        {calendarDocumentDrop.error && <p role="alert" className="qdb-error">{calendarDocumentDrop.error}</p>}
        {calendarScheduleError?.scope === scheduleScope && <p role="alert" className="qdb-error">
          {calendarScheduleError.message}
        </p>}
        {!date ? (
          <p className="qdb-empty">{t('dbx.chooseDateProperty')}</p>
        ) : (
          <div
            className="qdb-calendar-scroll"
            ref={weekly ? undefined : monthScroll.scroll}
            role={weekly ? undefined : 'region'}
            aria-label={weekly ? undefined : t('dbx.layout.calendar')}
            tabIndex={weekly ? undefined : 0}
            onScroll={weekly ? undefined : monthScroll.onScroll}
            onKeyDown={weekly ? undefined : monthScroll.onKeyDown}
            onPointerDown={(event) => {
              if (!weekly && (event.target === event.currentTarget || event.pointerType === 'touch')) monthScroll.activate();
            }}
          >
            <div className="qdb-calendar-week">
              {weeks[0]?.days.map((key) => (
                <span key={key}>
                  {new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(dayByKey.get(key)!)}
                </span>
              ))}
            </div>
            <div className="qdb-calendar-grid">
              {weeks.map((week, index) => {
                const draft = previewWeeks?.[index];
                const draftByRow = draft && new Map(draft.spans.map((span) => [span.row.id, span]));
                const draftSpan = preview && draftByRow?.get(preview.rowId);
                const laneCount = Math.max(draft?.laneCount ?? 0, week.laneCount);
                const renderSpans = (include: (span: CalendarWeekSpan<DbRow>) => boolean) => [
                  ...week.spans.filter(include).map((span) => span.row.id === preview?.rowId
                    ? calendarSpan(span, week.days, 'capture')
                    : calendarSpan(draftByRow?.get(span.row.id) ?? span, week.days)),
                  ...(draftSpan && include(draftSpan) ? [calendarSpan(draftSpan, week.days, 'preview')] : []),
                ];
                return <div
                  className="qdb-calendar-week-grid"
                  data-calendar-week={week.firstDay}
                  key={week.firstDay}
                  style={{ gridTemplateRows: `26px ${laneCount ? `repeat(${laneCount}, max-content) ` : ''}minmax(0, 1fr)` }}
                >
                  {week.days.map((key, index) => {
                    const day = dayByKey.get(key)!;
                    const dayNumber = day.getDate();
                    const monthLabel = dayNumber === 1 ? firstDayFormat.format(day) : undefined;
                    const sidebarDrop = !week.occupied[index] && date.type === 'date' ? calendarDocumentDrop.dropProps(date.id, key) : {};
                    return (
                      <div
                        key={key}
                        className={`qdb-day${!weekly && day.getMonth() !== month ? ' muted' : ''}${key === todayKey ? ' today' : ''}`}
                        data-calendar-date={key}
                        style={{ gridColumn: index + 1 }}
                        data-calendar-document-drop={sidebarDrop['data-calendar-document-drop']}
                        data-calendar-schedule-drop={calendarScheduleDrag.isHighlighted(scheduleScope, key) || undefined}
                        onDragOver={(event) => {
                          if (!scheduleAt(event, key)) sidebarDrop.onDragOver?.(event);
                        }}
                        onDrop={(event) => {
                          if (!scheduleAt(event, key)) sidebarDrop.onDrop?.(event);
                        }}
                        onDragLeave={(event) => {
                          calendarScheduleDrag.leave(event, scheduleScope, key);
                          sidebarDrop.onDragLeave?.(event);
                        }}
                      >
                        <header>
                          <span title={monthLabel}>{monthLabel ?? dayNumber}</span>
                          {!readOnly && date.type === 'date' && onAdd && (
                            <button
                              type="button"
                              aria-label={t('dbx.addOnDate', { date: key })}
                              onClick={() => onAdd({ [date.id]: key }, 'page')}
                            >
                              <Plus size={12} />
                            </button>
                          )}
                        </header>
                        {renderSpans((span) => span.firstDayIndex === index && span.lastDayIndex === index)}
                      </div>
                    );
                  })}
                  {renderSpans(({ firstDayIndex, lastDayIndex }) => firstDayIndex !== lastDayIndex)}
                </div>;
              })}
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      <TableGrid
        databaseId={databaseId}
        tablePageDropRegion={tablePageDropRegion}
        sidebarDocumentTarget={sidebarDocumentTarget}
        quickSearchActive={!!query.trim()}
        data={data}
        view={view}
        rows={rows.slice(0, limit)}
        peekOrder={peekOrder}
        selectableRows={rows}
        selectionContext={rowContext}
        summaryRows={summaryRows}
        outline={outline}
        subItemCounts={flatParentCounts}
        properties={properties}
        readOnly={readOnly}
        conditionalColor={conditionalColor}
        choices={propertyChoices}
        propertyIcon={propertyTypeIcon}
        actions={(row, dragHandle) => actions(row, true, true, dragHandle)}
        onReorderRow={onReorderTableRow}
        onReparentRows={onReparentTableRows}
        confirmReorderSorts={confirmTableReorderSorts}
        columnActions={columnActions}
        onOpenRow={onOpenRow}
        onOpenRelatedPage={onOpenRelatedPage}
        onUpdateRelationDisplay={onUpdateRelationDisplay}
        onCreateRelationPage={onCreateRelationPage}
        propertyComments={propertyComments}
        rowDiscussions={rowDiscussions}
        onUpdate={onUpdate}
        onRunButton={onRunButton}
        onBulkMutate={onBulkMutate}
        onMoveRows={onMoveRows}
        canMoveRow={canMoveRow}
        onRevealPasteRows={(ids, appended) => {
          const visibleIds = new Set(ids);
          const last = rows.reduce((index, { id }, offset) => visibleIds.has(id) ? offset : index, -1);
          setLimit((current) => Math.max(current, last + 1, appended ? rows.length + appended : 0));
        }}
        onProperty={onProperty}
        onAddProperty={onAddProperty}
        onAggregate={onAggregate}
        onResize={onResize}
        onCreateOption={onCreateOption}
        onChangeOptionColor={onChangeOptionColor}
        onUpload={onUpload}
        onEditTableSettings={onEditTableSettings}
        onAdd={
          onAdd
            ? async (cells, parentRowId) => {
                setLimit((value) => Math.max(value, rows.length + 1));
                return onAdd(cells, 'inline', { parentRowId });
              }
            : undefined
        }
      />
      {more}
    </>
  );
}

type SnapshotProps = ({ content: string; snapshot?: never } | { content?: never; snapshot: DbData }) & {
  shareView?: boolean;
  renderRowDetail?: (data: DbData, row: DbRow, view: DbView, close: () => void) => ReactNode;
};

export function DatabaseSnapshot({
  content,
  snapshot,
  shareView = false,
  renderRowDetail,
}: SnapshotProps) {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState(''),
    [query, setQuery] = useState('');
  const [localRowId, setLocalRowId] = useState<string>();
  const data = useMemo(() => content === undefined ? snapshot : parseDatabaseSnapshot(content), [content, snapshot]);
  if (!data) return <p role="alert">{t('db.loadFailed')}</p>;
  const selectedId = (shareView ? params.get('view') : null) ?? selected;
  const view =
    data.views.find((view) => view.id === selectedId) ??
    data.views.find((view) => view.id === data.defaultViewId) ??
    data.views[0];
  const rowId = shareView ? params.get('row') : localRowId;
  const row = renderRowDetail && data.rows.find(({ id }) => id === rowId);
  const setRow = (id?: string) => {
    if (!shareView) {
      setLocalRowId(id);
      return;
    }
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (id) next.set('row', id);
      else next.delete('row');
      return next;
    }, { replace: true });
  };
  return (
    <section className="qdb-snapshot">
      <div className="qdb-toolbar">
        <div className="qdb-view-tabs">
          {data.views.map((entry) => (
            <button
              type="button"
              key={entry.id}
              aria-pressed={entry.id === view.id}
              onClick={() => {
                if (!shareView) setSelected(entry.id);
                else setParams((current) => {
                  const next = new URLSearchParams(current);
                  next.set('view', entry.id);
                  return next;
                }, { replace: true });
              }}
            >
              {entry.id === 'default' && entry.name === 'Table' ? t('dbx.layout.table') : entry.name}
            </button>
          ))}
        </div>
        <input
          aria-label={t('dbx.searchRows')}
          placeholder={t('dbx.searchRows')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <DatabaseSurface
        key={view.id}
        data={data}
        view={view}
        query={query}
        readOnly
        onOpenRow={renderRowDetail ? (entry) => setRow(entry.id) : undefined}
      />
      {row && renderRowDetail?.(data, row, view, () => setRow())}
    </section>
  );
}
