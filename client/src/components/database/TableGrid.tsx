import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type DragEventHandler, type KeyboardEvent, type KeyboardEventHandler, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { useDatabasePeekOrder, type DatabasePeekOrder } from './useDatabasePeekOrder';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, LayoutList, ListFilter, MessageCircle, Minus, Plus } from 'lucide-react';
import type {
  DbViewAggregation,
  DbData,
  DbOption,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from '../../lib/api';
import { nextDatabaseStatusCheckboxValue } from '../../../../worker/src/lib/database-status';
import type { DatabaseRowTransferStatusFilter } from '../../../../worker/src/lib/database-row-move-types';
import type { DbBulkRowMutation, DbTableRowGroupMove, DbTableRowParentMove } from '../../../../worker/src/lib/database-types';
import { MAX_LIBRARY_MOVE_PAGES } from '../../../../worker/src/lib/library-move-types';
import { canCommentOnProperty, supportsPropertyComments } from '../../../../worker/src/lib/database-property-comments';
import { aggregate, isCompleteDatabaseFilter, rowValue, seedNewFilteredRowTitle, seedNewTablePasteRow, valueText } from '../../lib/databaseView';
import { readTableClipboard, writeTableClipboard } from '../../lib/databaseTableClipboard';
import { databaseRowSidebarDrag, SIDEBAR_DOCUMENT_DRAG, startDatabaseRowSidebarDrag, TABLE_ROW_DRAG, type DatabaseRowSidebarTarget } from '../../lib/databaseRowSidebarDrag';
import type { LibraryDatabaseDropGroup, LibraryDatabaseDropPosition } from '../../../../worker/src/lib/library-move-types';
import { canImportIntoDatabaseGroup } from '../../../../worker/src/lib/database-grouping';
import { databaseRowTransferGroup } from '../../../../worker/src/lib/database-row-transfer-group';
import { databaseRowTransferStatusFilter } from '../../../../worker/src/lib/database-row-transfer-status';
import { databaseRowTransferTitleFilter } from '../../../../worker/src/lib/database-row-transfer-title';
import { filterConditions } from '../../../../worker/src/lib/database-filters';
import {
  databaseGroupLabel,
  databaseGroupMultiMode,
  getGroupProperty,
  groupBucketCellValue,
  groupBuckets,
} from '../../lib/databaseGrouping';
import type { SubItemEntry, SubItemOutline } from '../../lib/databaseSubItems';
import { allowedCellAggregations, formatDatabaseRollupDuration } from '../../lib/databaseCells';
import { CellEditor, type CellChoice, type ChangeOptionColor, type CreateRelationPage, type UpdateRelationDisplay } from './CellValue';
import type { RunDatabaseRowButton } from './DatabaseButtonCell';
import { useI18n } from '../../i18n';
import { TableColumnMenu, type TableColumnActions } from './TableColumnMenu';
import { TableBulkRowActions } from './TableBulkRowActions';
import { DatabaseViewActionDialog } from './DatabaseViewActionDialog';
import { useTableRowSelection } from './useTableRowSelection';
import { useTableCellSelection, type TableCellPosition as Position } from './useTableCellSelection';
import { planTableClipboardPaste } from './tableClipboardPaste';
import { showTableRowDragPreview } from './tableRowDragPreview';
import { useSidebarDocumentImport, type SidebarDocumentPlacement, type SidebarDocumentTarget } from './useSidebarDocumentImport';
import { SubItemToggle } from './SubItemToggle';
import { RowDiscussionMarker } from './RowDiscussionMarker';
import type { DatabaseConditionalColorLookup } from '../../lib/databaseConditionalColor';
import { openRowDiscussionMenu, type DatabaseRowDiscussions } from './rowDiscussions';
import './table-property-comments.css';
import './table-row-selection.css';
import './table-cell-fill.css';

export interface TablePropertyComments {
  counts: ReadonlyMap<string, ReadonlyMap<string, number>>;
  canComment: boolean;
  onOpen: (row: DbRow, property: DbProperty) => void;
}

export interface TableRowDragHandle {
  onDragStart: DragEventHandler<HTMLButtonElement>;
  onDragEnd: DragEventHandler<HTMLButtonElement>;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
}
export type TableRowGroupChange = Pick<DbTableRowGroupMove, 'propertyId' | 'updates'>;
export type TableRowParentMove = Pick<DbTableRowParentMove, 'rowIds' | 'parentRowId' | 'beforeId'>;
export type ReorderTableRow = (
  rowIds: string[], beforeId: string | null, clearSorts: boolean,
  groupChange?: TableRowGroupChange, sortedFilteredRows?: readonly string[],
) => Promise<unknown>;

interface Props {
  databaseId?: string;
  tablePageDropRegion?: RefObject<HTMLElement | null>;
  sidebarDocumentTarget?: SidebarDocumentTarget;
  quickSearchActive: boolean;
  data: DbData;
  view: DbView;
  rows: DbRow[];
  peekOrder?: RefObject<DatabasePeekOrder | undefined>;
  selectableRows: DbRow[];
  selectionContext: string;
  summaryRows: DbRow[];
  outline?: SubItemOutline;
  subItemCounts?: ReadonlyMap<string, number>;
  properties: DbProperty[];
  conditionalColor?: DatabaseConditionalColorLookup;
  readOnly: boolean;
  choices: (property: DbProperty) => CellChoice[];
  propertyIcon: (type: string) => string;
  actions: (row: DbRow, dragHandle?: TableRowDragHandle) => ReactNode;
  onReorderRow?: ReorderTableRow;
  onReparentRows?: (move: TableRowParentMove) => Promise<unknown>;
  confirmReorderSorts?: boolean;
  columnActions?: TableColumnActions;
  onOpenRow?: (row: DbRow) => void;
  onOpenRelatedPage?: (property: DbProperty, rowId: string) => void;
  onUpdateRelationDisplay?: UpdateRelationDisplay;
  onCreateRelationPage?: CreateRelationPage;
  propertyComments?: TablePropertyComments;
  rowDiscussions?: DatabaseRowDiscussions;
  onUpdate?: (row: DbRow, property: DbProperty, value: DbValue) => void | Promise<unknown>;
  onRunButton?: RunDatabaseRowButton;
  onBulkMutate?: (action: DbBulkRowMutation) => Promise<DbData>;
  onMoveRows?: (rows: DbRow[], target?: DatabaseRowSidebarTarget) => void;
  canMoveRow?: (row: DbRow) => boolean;
  onRevealPasteRows?: (ids: string[], appended: number) => void;
  onAdd?: (cells?: Record<string, DbValue>, parentRowId?: string) => Promise<DbRow | undefined>;
  onEditTableSettings?: (tab: 'filters' | 'group.settings', anchor: HTMLElement) => void;
  onProperty?: (property: DbProperty) => void;
  onAddProperty?: (anchor: HTMLElement) => void;
  onAggregate?: (property: DbProperty, operation: DbViewAggregation | '') => void;
  onResize?: (property: DbProperty, width: number) => Promise<unknown>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onChangeOptionColor?: ChangeOptionColor;
  onUpload?: (files: File[]) => Promise<string[]>;
}
interface RowPlacement {
  key: string;
  row: DbRow;
  groupKey?: string;
}
type RowDropSide = 'before' | 'after';
type RowDropPosition = { target: RowPlacement; side: RowDropSide; edge?: RowDropSide };
type TableBoundaryTransfer =
  | { position: 'last'; titleContains?: string; statusFilter?: DatabaseRowTransferStatusFilter }
  | { position: 'first' | 'last'; group: LibraryDatabaseDropGroup };
const tableEdgeKey = (groupKey: string | undefined, edge: RowDropSide) => JSON.stringify(['edge', groupKey, edge]);
interface CellInteraction {
  position: Position;
  editing: boolean;
  seed?: string;
}
interface PasteSelection {
  context: string;
  revision: number;
  origin: Position;
  groupKey?: string;
  rowIds: string[];
  firstPropertyId: string;
  lastPropertyId: string;
}
interface CellSelectionPointer {
  id: number;
  x: number;
  y: number;
  anchor: Position;
  context: string;
  dragging?: boolean;
}
const derived = new Set([
  'formula',
  'rollup',
  'unique_id',
  'button',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);
const plain = new Set(['title', 'text', 'number', 'url', 'email', 'phone_number']);
const same = (left: Position | undefined, right: Position) =>
  left?.placementKey === right.placementKey && left.propertyId === right.propertyId;
const widthFor = (view: DbView, property: DbProperty) =>
  view.widths[property.id] ?? (property.type === 'title' ? 280 : 180);

export function ColumnCalculation({
  property,
  values,
  operation,
  onChange,
  compactCount,
}: {
  property: DbProperty;
  values: DbValue[];
  operation?: DbViewAggregation;
  compactCount?: boolean;
  onChange?: (operation: DbViewAggregation | '') => void;
}) {
  const { t, locale } = useI18n(),
    menu = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const operations = allowedCellAggregations(property, values),
    value = operation ? aggregate(values, operation) : null;
  const label = operation ? t(`dbx.property.aggregate.${operation}`) : t('dbx.calculate');
  const formatted =
    value === null
      ? ''
      : operation?.startsWith('percent_')
        ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(Number(value))}%`
        : compactCount && operation?.startsWith('count') && typeof value === 'number' && value > 99
          ? '99+'
          : typeof value === 'number'
            ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
            : ['earliest_date', 'latest_date'].includes(operation ?? '')
              ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(
                  new Date(String(value)),
                )
              : String(value);
  const id = useId();
  return (
    <div className={`qdb-summary${operation ? ' has-calculation' : ''}`}>
      {onChange ? (
        <>
          <button
            ref={trigger}
            type="button"
            aria-label={t('dbx.calculateProperty', { name: property.name })}
            popoverTarget={id}
          >
            {label}
            {formatted && <strong>{formatted}</strong>}
          </button>
          <div
            ref={menu}
            id={id}
            popover="auto"
            className="qdb-summary-menu"
            role="menu"
            aria-label={t('dbx.calculateProperty', { name: property.name })}
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const buttons = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>('button'),
                ],
                index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
                      buttons.length;
              buttons[next]?.focus();
            }}
            onToggle={(event) => {
              if (!event.currentTarget.matches(':popover-open')) return;
              const rect = trigger.current!.getBoundingClientRect();
              event.currentTarget.style.left = `${Math.max(8, Math.min(innerWidth - 220, rect.left))}px`;
              event.currentTarget.style.top = `${Math.max(8, Math.min(innerHeight - event.currentTarget.offsetHeight - 8, rect.bottom + 4))}px`;
            }}
          >
            {(['', ...operations] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="menuitemradio"
                aria-checked={(operation ?? '') === item}
                onClick={() => {
                  onChange(item);
                  menu.current?.hidePopover();
                  trigger.current?.focus();
                }}
              >
                {item ? t(`dbx.property.aggregate.${item}`) : t('dbx.noCalculation')}
              </button>
            ))}
          </div>
        </>
      ) : (
        operation && (
          <span>
            {label} <strong>{formatted}</strong>
          </span>
        )
      )}
    </div>
  );
}

export function TableGrid({
  databaseId,
  tablePageDropRegion,
  sidebarDocumentTarget,
  quickSearchActive,
  data,
  view,
  rows: visible,
  peekOrder,
  selectableRows,
  selectionContext,
  summaryRows,
  outline,
  subItemCounts,
  properties,
  conditionalColor,
  readOnly,
  choices,
  propertyIcon,
  actions,
  onReorderRow,
  onReparentRows,
  confirmReorderSorts,
  columnActions,
  onOpenRow,
  onOpenRelatedPage,
  onUpdateRelationDisplay,
  onCreateRelationPage,
  propertyComments,
  rowDiscussions,
  onUpdate,
  onRunButton,
  onBulkMutate,
  onMoveRows,
  canMoveRow,
  onRevealPasteRows,
  onAdd,
  onEditTableSettings,
  onProperty,
  onAddProperty,
  onAggregate,
  onResize,
  onCreateOption,
  onChangeOptionColor,
  onUpload,
}: Props) {
  const { t, locale } = useI18n();
  const snapshotId = useId();
  const [interaction, setInteraction] = useState<CellInteraction | null>(null);
  const [newRow, setNewRow] = useState<{ id: string; scope: string; groupKey?: string } | null>(null);
  const [widths, setWidths] = useState<Record<string, number>>({}),
    [adding, setAdding] = useState(false);
  const grid = useRef<HTMLTableElement>(null),
    cells = useRef(new Map<string, Map<string, HTMLTableCellElement>>()),
    currentInteraction = useRef<CellInteraction | null>(null);
  const resizing = useRef<(() => void) | null>(null),
    addingLock = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollWidth, setScrollWidth] = useState(0);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [openedSubItems, setOpenedSubItems] = useState<Set<string>>(() => new Set());
  const [bulkEditRequest, setBulkEditRequest] = useState<string>();
  const [bulkDeleteRequest, setBulkDeleteRequest] = useState<string>();
  const [rowContextMenu, setRowContextMenu] = useState<{
    scope: string; x: number; y: number; origin: HTMLElement | null;
  }>();
  const draggingRow = useRef<{ scope: string; key: string; keys: string[]; selected: boolean }>(null);
  const dismissRowDragPreview = useRef<() => void>(undefined);
  const dismissSidebarDrag = useRef<() => void>(undefined);
  const rowDragEscape = useRef<AbortController>(undefined);
  const [rowDrop, setRowDrop] = useState<
    { kind: 'row' | 'transfer'; key: string; side: RowDropSide } |
    { kind: 'import'; key: string; side: RowDropSide | 'inside' } |
    { kind: 'group' | 'sub-item'; key: string }
  >();
  const [sortedDrop, setSortedDrop] = useState<{
    scope: string; rowIds: string[]; beforeId: string | null; filtered?: true;
  }>();
  const [clipboardBusy, setClipboardBusy] = useState(false);
  const [clipboardError, setClipboardError] = useState('');
  const [pasteSelection, setPasteSelection] = useState<PasteSelection>();
  const clipboardPending = useRef(false);
  const rangePointer = useRef<CellSelectionPointer | undefined>(undefined);
  const suppressPointerClick = useRef(false);
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title');
  const groupProperty = getGroupProperty(data, view);
  const groupSettings = view.groupSettings?.propertyId === groupProperty?.id
    ? view.groupSettings ?? undefined
    : undefined;
  const scope = JSON.stringify([view.id, groupProperty?.id, groupSettings?.mode ?? 'exact']);
  const canOpenEmptySubItems = !!outline && !!onAdd && !readOnly;
  const subItemScope = (id: string) => JSON.stringify([selectionContext, id]);
  const subItemsExpanded = ({ row, childCount }: SubItemEntry) => !outline?.collapsed.has(row.id) &&
    (childCount > 0 || openedSubItems.has(subItemScope(row.id)));
  const toggleSubItems = (entry: SubItemEntry) => {
    const expanded = subItemsExpanded(entry), id = entry.row.id;
    outline?.setExpanded(id, !expanded);
    setOpenedSubItems((current) => {
      const next = new Set(current), key = subItemScope(id);
      if (expanded) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const groupIdentity = (key: string) => JSON.stringify([scope, key]);
  const isCollapsed = (key: string) => collapsed.includes(groupIdentity(key));
  const place = (row: DbRow, groupKey?: string): RowPlacement => ({
    key: JSON.stringify([scope, groupKey, row.id]),
    row,
    groupKey,
  });
  const hideEmptyGroups = groupSettings?.hideEmpty ?? true;
  const concealed = new Set(groupSettings?.hidden);
  const displayed = new Set(visible.map((row) => row.id));
  const sortedGroups = groupProperty
    ? groupBuckets(data, summaryRows, groupProperty, groupSettings, {
        label: (value, member) => databaseGroupLabel(data, groupProperty, value, t, locale, member),
        includeEmptyValues: !hideEmptyGroups,
        defaultSort: 'asc',
        locale,
        multiMode: databaseGroupMultiMode(view.type, groupProperty),
        rowForGroup: (row) =>
          outline?.entries.get(outline.entries.get(row.id)?.rootId ?? row.id)?.row ?? row,
      })
        .filter((group) => !concealed.has(group.key) && (!hideEmptyGroups || group.rows.length))
        .map((group) => ({
          ...group,
          placements: group.rows.filter((row) => displayed.has(row.id)).map((row) => place(row, group.key)),
        }))
    : [];
  const grouped = !!groupProperty;
  const sorted = !!confirmReorderSorts || view.sorts.length > 0;
  const emptyGroups = grouped && !sortedGroups.length;
  const filteredEmpty = !grouped && !quickSearchActive && !selectableRows.length &&
    filterConditions(view.filters).some(isCompleteDatabaseFilter);
  const transferView = sidebarDocumentTarget?.rowTransferView;
  const hasTransferFilters = !!(view.filters.length || transferView?.saved.filters.length);
  const savedFilterView = transferView && !transferView.hasLocalChanges &&
    !view.groupBy && !transferView.saved.groupBy ? transferView.saved : undefined;
  const transferTitleContains = savedFilterView && databaseRowTransferTitleFilter(data, savedFilterView);
  const transferStatusFilter = savedFilterView && databaseRowTransferStatusFilter(data, savedFilterView);
  const transferFilter = transferTitleContains ? { titleContains: transferTitleContains }
    : transferStatusFilter ? { statusFilter: transferStatusFilter } : undefined;
  const savedTransferGroup = transferView && !transferView.hasLocalChanges
    ? databaseRowTransferGroup(data, transferView.saved) : undefined;
  const canTransferIntoGroup = savedTransferGroup && savedTransferGroup.id === databaseRowTransferGroup(data, view)?.id;
  const transferTarget = !readOnly && databaseId && sidebarDocumentTarget &&
    (!view.groupBy || canTransferIntoGroup) && !view.subGroupBy && view.subItemsFilter !== 'children' &&
    (!hasTransferFilters || transferFilter) && !view.chartSlices?.length && !quickSearchActive
    ? { databaseId, ...sidebarDocumentTarget } : undefined;
  const canInsertSidebarPage = !groupProperty || canImportIntoDatabaseGroup(groupProperty);
  const sidebarImport = useSidebarDocumentImport(databaseId, view.id, readOnly ? undefined : sidebarDocumentTarget);
  const groupsByKey = new Map(sortedGroups.map((group) => [group.key, group]));
  const canChangeGroup = !!onUpdate && !readOnly && !!groupProperty && !derived.has(groupProperty.type) &&
    sortedGroups.length > 1;
  const placements = grouped
    ? sortedGroups.flatMap((group) => (isCollapsed(group.key) ? [] : group.placements))
    : visible.map((row) => place(row));
  const preferredSection = useRef<string>(undefined);
  useDatabasePeekOrder(peekOrder, {
    preferredSection,
    sections: grouped
      ? sortedGroups.filter(({ key }) => !isCollapsed(key)).map(({ key, placements }) => ({
          id: key, rows: placements.map(({ row }) => row),
        }))
      : [{ id: 'table', rows: placements.map(({ row }) => row) }],
  });
  const canBulkMutate = !!onBulkMutate && !readOnly;
  const selectionCandidates = new Map<string | null, string[]>();
  if (canBulkMutate) {
    const eligibleIds = new Set(selectableRows.map(({ id }) => id));
    if (grouped) {
      for (const group of sortedGroups) {
        if (!isCollapsed(group.key)) selectionCandidates.set(group.key, group.rows.map(({ id }) => id).filter((id) => eligibleIds.has(id)));
      }
      selectionCandidates.set(null, [...new Set([...selectionCandidates.values()].flat())]);
    } else selectionCandidates.set(null, [...eligibleIds]);
  }
  const rowSelectionScope = `${scope}:${selectionContext}`;
  const reorderScope = JSON.stringify([rowSelectionScope, view.sorts, confirmReorderSorts]);
  useEffect(() => () => {
    dismissRowDragPreview.current?.();
    dismissSidebarDrag.current?.();
    rowDragEscape.current?.abort();
  }, [reorderScope]);
  const selection = useTableRowSelection(rowSelectionScope, canBulkMutate, selectionCandidates, placements);
  const rowsById = selection.ids.size ? new Map(data.rows.map((row) => [row.id, row])) : undefined;
  const selectedRows = [...selection.ids].flatMap((id) => rowsById?.get(id) ?? []);
  const moveSelectedRows = onMoveRows && canMoveRow && selection.explicitOnly &&
    selectedRows.length <= MAX_LIBRARY_MOVE_PAGES && selectedRows.every(canMoveRow) ? () => onMoveRows(selectedRows) : undefined;
  const cellSelectionContext = JSON.stringify([scope, selectionContext, view.sorts]);
  const fill = useTableCellSelection(cellSelectionContext, selection.desktop && !selectedRows.length,
    selection.enabled && !selectedRows.length && !clipboardBusy, placements, properties, onBulkMutate);
  const placementIndexes = new Map(placements.map(({ key }, index) => [key, index]));
  const sameOrderSection = (first: RowPlacement, second: RowPlacement) =>
    first.groupKey === second.groupKey && (!outline || first.row.parentRowId === second.row.parentRowId);
  const canChangeRowGroup = ({ row, groupKey }: RowPlacement) =>
    canChangeGroup && groupKey !== undefined && (!outline || outline.entries.get(row.id)?.rootId === row.id);
  const groupDropValue = (placement: RowPlacement, target: (typeof sortedGroups)[number]) => {
    if (!groupProperty || !canChangeRowGroup(placement) || placement.groupKey === target.key) return;
    const source = placement.groupKey === undefined ? undefined : groupsByKey.get(placement.groupKey);
    if (source) return groupBucketCellValue(groupProperty, target, rowValue(data, placement.row, groupProperty), source);
  };
  const groupRowUpdates = (moving: RowPlacement[], group: (typeof sortedGroups)[number]) =>
    moving.flatMap((placement) => {
      const value = groupDropValue(placement, group);
      return value === undefined ? [] : [{ id: placement.row.id, value }];
    });
  const draggedPlacement = () => {
    const drag = draggingRow.current;
    return drag?.scope === reorderScope ? placements[placementIndexes.get(drag.key) ?? -1] : undefined;
  };
  const draggedPlacements = () => (draggingRow.current?.keys ?? []).flatMap((key) => placements[placementIndexes.get(key) ?? -1] ?? []);
  const hierarchyRows = outline && onReparentRows && !readOnly ? new Map(data.rows.map((row) => [row.id, row])) : undefined;
  const parentMove = (parentRowId: string | null, beforeId: string | null): TableRowParentMove | undefined => {
    if (!hierarchyRows) return;
    const dragged = draggedPlacements(), selected = new Set(dragged.map(({ row }) => row.id));
    const hasSelectedAncestor = (id?: string | null) => {
      for (; id; id = hierarchyRows.get(id)?.parentRowId) if (selected.has(id)) return true;
      return false;
    };
    if (!dragged.length || hasSelectedAncestor(parentRowId) || (beforeId !== null && selected.has(beforeId))) return;
    const branchKeys = new Set(dragged.filter(({ row }) => !hasSelectedAncestor(row.parentRowId)).map(({ key }) => key));
    return { parentRowId, beforeId, rowIds: placements.filter(({ key }) => branchKeys.has(key)).map(({ row }) => row.id) };
  };
  const parentMoveBeside = (target: RowPlacement, side: RowDropSide) => {
    if (!hierarchyRows) return;
    const dragged = draggedPlacements(), parentId = target.row.parentRowId ?? null;
    if (!dragged.some(({ row }) => (row.parentRowId ?? null) !== parentId) || dragged.some(({ row }) => row.id === target.row.id)) return;
    if (parentId && !outline?.entries.has(parentId)) return;
    const selected = new Set(dragged.map(({ row }) => row.id));
    const anchor = side === 'before' ? target : placements.slice((placementIndexes.get(target.key) ?? -1) + 1)
      .find((placement) => sameOrderSection(target, placement) && !selected.has(placement.row.id));
    return parentMove(parentId, anchor?.row.id ?? null);
  };
  const reorderDrop = (source: RowPlacement, target: RowPlacement) => {
    const moving = draggedPlacements();
    if (moving.some(({ row }) => row.id === target.row.id)) return;
    const group = target.groupKey === undefined ? undefined : groupsByKey.get(target.groupKey);
    const updates = group && groupRowUpdates(moving, group);
    if (!updates?.length) return sameOrderSection(source, target) ? { moving } : undefined;
    if (!groupProperty || confirmReorderSorts || view.sorts.length || !moving.some((placement) => sameOrderSection(placement, target))) return;
    // In an unsorted group, selected rows already there move as a block with the incoming rows.
    if (outline) {
      const matchingParent = new Set(moving.filter(({ row }) => row.parentRowId === target.row.parentRowId).map(({ row }) => row.id));
      if (!updates.every(({ id }) => matchingParent.has(id))) return;
    }
    return { moving, groupChange: { propertyId: groupProperty.id, updates } };
  };
  const clearRowDrag = () => {
    draggingRow.current = null;
    dismissRowDragPreview.current?.();
    dismissRowDragPreview.current = undefined;
    dismissSidebarDrag.current?.();
    dismissSidebarDrag.current = undefined;
    setRowDrop(undefined);
  };
  const finishRowDrag = (event: DragEvent<HTMLButtonElement>) => {
    const selected = draggingRow.current?.selected;
    clearRowDrag();
    if (!selected || event.dataTransfer.dropEffect !== 'none') return;

    // Native drag cancellation consumes Escape's keydown. Its paired keyup
    // distinguishes Escape from a release outside the table.
    const document = event.currentTarget.ownerDocument;
    const controller = new AbortController();
    rowDragEscape.current = controller;
    const stop = () => {
      controller.abort();
      rowDragEscape.current = undefined;
    };
    const options = { signal: controller.signal, capture: true };
    document.addEventListener('keyup', (key) => {
      if (key.key !== 'Escape') return;
      selection.clear();
      stop();
    }, options);
    document.addEventListener('keydown', (key) => {
      if (key.key !== 'Escape' || !key.repeat) stop();
    }, options);
    document.addEventListener('pointerdown', stop, options);
    document.defaultView?.addEventListener('blur', stop, options);
  };
  const movePlacement = (source: RowPlacement, target: RowPlacement, side: RowDropSide, dragged = [source], groupChange?: TableRowGroupChange) => {
    if (!onReorderRow || readOnly || (!groupChange && !sameOrderSection(source, target))) return;
    const selected = new Set(dragged.map(({ key }) => key));
    if (selected.has(target.key)) return;
    const section = placements.filter((placement) => sameOrderSection(target, placement));
    const stationary = section.filter(({ key }) => !selected.has(key));
    const moving = section.filter(({ key }) => selected.has(key));
    const index = stationary.indexOf(target) + Number(side === 'after');
    const beforeId = stationary[index]?.row.id ?? null;
    if (groupChange) {
      const incoming = new Set(groupChange.updates.map(({ id }) => id));
      const keys = new Set([...moving, ...dragged.filter(({ row }) => incoming.has(row.id))].map(({ key }) => key));
      const rowIds = placements.filter(({ key }) => keys.has(key)).map(({ row }) => row.id);
      void onReorderRow(rowIds, beforeId, false, groupChange).catch(() => undefined);
      return;
    }
    stationary.splice(index, 0, ...moving);
    if (stationary.every((placement, position) => placement === section[position])) return;
    const rowIds = moving.map(({ row }) => row.id);
    if (confirmReorderSorts || view.sorts.length) setSortedDrop({ scope: reorderScope, rowIds, beforeId });
    else void onReorderRow(rowIds, beforeId, false).catch(() => undefined);
  };
  const rowDropPlan = (source: RowPlacement, position: RowDropPosition | undefined) => {
    if (!position) return;
    const { target, side } = position;
    const hierarchy = parentMoveBeside(target, side);
    if (hierarchy) return { hierarchy, side };
    const reorder = reorderDrop(source, target);
    if (reorder) return { ...reorder, source, target, side };
  };
  const markRowDrop = (key: string, side: RowDropSide) => {
    if (rowDrop?.kind !== 'row' || rowDrop.key !== key || rowDrop.side !== side) setRowDrop({ kind: 'row', key, side });
  };
  const dropGroup = (groupKey?: string) => {
    const group = groupKey === undefined ? undefined : groupsByKey.get(groupKey);
    if (groupProperty && group && groupBucketCellValue(groupProperty, group) !== undefined)
      return { propertyId: groupProperty.id, key: group.key };
  };
  const groupBoundaryTransfer = (position: 'first' | 'last', groupKey?: string): TableBoundaryTransfer | undefined => {
    if (!canTransferIntoGroup || groupKey === undefined) return;
    if (sorted && (position !== 'last' || !onReorderRow || groupsByKey.get(groupKey)?.rows.length !== 0)) return;
    const group = dropGroup(groupKey);
    if (group) return { position, group };
  };
  const sidebarGroupPosition = (position: LibraryDatabaseDropPosition, groupKey?: string): LibraryDatabaseDropPosition | undefined => {
    if (!canInsertSidebarPage) return;
    if (!groupProperty) return position;
    const group = dropGroup(groupKey);
    if (group) return { ...position, group };
  };
  const sidebarEdgePosition = (edge: RowDropSide, groupKey?: string) => {
    const group = groupKey === undefined ? undefined : groupsByKey.get(groupKey);
    const rows = group?.placements.filter(({ row }) => !outline || !row.parentRowId);
    const anchor = edge === 'before' ? rows?.[0] : rows?.at(-1);
    return sidebarGroupPosition(anchor ? { position: edge, rowId: anchor.row.id } :
      { position: edge === 'before' ? 'first' : 'last' }, groupKey);
  };
  const prepareSortRemoval = (position: LibraryDatabaseDropPosition, filteredRows?: readonly DbRow[]) => {
    if (!onReorderRow || (!confirmReorderSorts && !view.sorts.length)) return;
    const section = position.group ? groupsByKey.get(position.group.key)?.placements ?? [] : placements;
    const rows = filteredRows ?? section.map(({ row }) => row);
    let beforeId: string | null = null;
    if ('rowId' in position) {
      const anchor = rows.findIndex(({ id }) => id === position.rowId);
      if (position.position === 'before') beforeId = position.rowId;
      else if (anchor !== -1) beforeId = rows[anchor + 1]?.id ?? null;
    } else if (position.position === 'first') {
      beforeId = rows[0]?.id ?? null;
    }
    return (rowIds: string[]) => {
      if (rowIds.length) setSortedDrop({ scope: reorderScope, rowIds, beforeId, ...(filteredRows && { filtered: true }) });
    };
  };
  const sidebarImportDrop = (
    event: Pick<globalThis.DragEvent, 'type' | 'dataTransfer' | 'preventDefault'>,
    key: string, position: SidebarDocumentPlacement | undefined, side: RowDropSide | 'inside',
  ) => {
    const dataTransfer = event.dataTransfer;
    if (!dataTransfer?.types.includes(SIDEBAR_DOCUMENT_DRAG)) return false;
    if (!sidebarImport.receive || !position) {
      if (rowDrop?.kind === 'import') setRowDrop(undefined);
      return true;
    }
    event.preventDefault();
    dataTransfer.dropEffect = 'move';
    if (event.type === 'drop') {
      setRowDrop(undefined);
      const pageId = dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
      if (pageId) {
        if ('insideRowId' in position) {
          void sidebarImport.receive(pageId, position);
          return true;
        }
        const confirm = prepareSortRemoval(position);
        void sidebarImport.receive(pageId, position).then((result) => {
          if (result?.movedIds.length && result.rows) confirm?.(result.rows.map(({ rowId }) => rowId));
        });
      }
    } else if (rowDrop?.kind !== 'import' || rowDrop.key !== key || rowDrop.side !== side) {
      setRowDrop({ kind: 'import', key, side });
    }
    return true;
  };
  const commitRowDrop = (plan: NonNullable<ReturnType<typeof rowDropPlan>>) => {
    clearRowDrag();
    if (plan.hierarchy) void onReparentRows?.(plan.hierarchy).catch(() => undefined);
    else movePlacement(plan.source, plan.target, plan.side, plan.moving, plan.groupChange);
  };
  const rowDropProps = (
    key: string,
    resolve: (event: DragEvent<HTMLTableRowElement>) => RowDropPosition | undefined,
    indicatorSide?: RowDropSide,
    importPosition?: LibraryDatabaseDropPosition,
    boundaryTransfer?: TableBoundaryTransfer,
  ) => {
    if (readOnly || (!onReorderRow && !onReparentRows && !sidebarImport.receive && !transferTarget)) return {};
    const indicator = rowDrop?.key === key && (rowDrop.kind === 'import' ||
      (rowDrop.kind === 'transfer' && transferTarget && (!indicatorSide || boundaryTransfer)) ||
      (rowDrop.kind === 'row' && draggingRow.current?.scope === reorderScope)) ? rowDrop.side : undefined;
    const handleSidebarDocument = (event: DragEvent<HTMLTableRowElement>, position: RowDropPosition | undefined) => {
      if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return false;
      const propertyCell = event.target instanceof Element ? event.target.closest('td[data-property-id]') : null;
      if (position && !indicatorSide && !position.edge && propertyCell?.parentElement === event.currentTarget)
        return sidebarImportDrop(event, key, { insideRowId: position.target.row.id }, 'inside');
      const target = importPosition ?? (position && sidebarGroupPosition(
        { position: position.side, rowId: position.target.row.id }, position.target.groupKey,
      ));
      return sidebarImportDrop(event, key, target, indicatorSide ?? position?.side ?? 'before');
    };
    const handleCrossTableMove = (event: DragEvent<HTMLTableRowElement>, position: RowDropPosition | undefined) => {
      const drag = databaseRowSidebarDrag(event.currentTarget, event.dataTransfer);
      if (!drag || drag.sourceId === databaseId) return false;
      const group = sorted ? undefined : dropGroup(position?.target.groupKey);
      const placement = boundaryTransfer ?? (
        position?.edge && !position.target.row.parentRowId && (!grouped || group) ? {
          position: position.edge, rowId: position.target.row.id,
          ...transferFilter,
          ...(group && { group }),
        } : undefined
      );
      if (!transferTarget || !placement) {
        if (rowDrop?.kind === 'transfer') setRowDrop(undefined);
        return true;
      }
      const side = indicatorSide ?? position?.edge ?? 'before';
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'drop') {
        setRowDrop(undefined);
        if (event.dataTransfer.getData(TABLE_ROW_DRAG) !== drag.key) return true;
        event.stopPropagation();
        const confirm = prepareSortRemoval(placement, transferFilter ? selectableRows : undefined);
        drag.moveTo({
          title: data.title || view.name || t('common.untitled'),
          destination: { kind: 'database', databaseId: transferTarget.databaseId },
          placement: { ...placement, viewId: view.id, linked: transferTarget.linked },
          beforeMove: transferTarget.beforeMove,
          onMoved: confirm && ((result) => confirm(result.rows.flatMap(({ rowId }) => rowId ?? []))),
        });
      } else if (rowDrop?.kind !== 'transfer' || rowDrop.key !== key || rowDrop.side !== side) {
        setRowDrop({ kind: 'transfer', key, side });
      }
      return true;
    };
    return {
      'data-table-row-insert': indicator,
      onDragOver(event: DragEvent<HTMLTableRowElement>) {
        const position = resolve(event);
        if (handleSidebarDocument(event, position) || handleCrossTableMove(event, position)) return;
        const source = draggedPlacement();
        const plan = source && rowDropPlan(source, position);
        if (!plan) {
          if (source && rowDrop?.kind === 'row') setRowDrop(undefined);
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        markRowDrop(key, indicatorSide ?? plan.side);
      },
      onDragLeave(event: DragEvent<HTMLTableRowElement>) {
        if (indicator && (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) {
          setRowDrop((current) => current?.key === key &&
            (current.kind === 'row' || current.kind === 'import' || current.kind === 'transfer') ? undefined : current);
        }
      },
      onDrop(event: DragEvent<HTMLTableRowElement>) {
        const position = resolve(event);
        if (handleSidebarDocument(event, position) || handleCrossTableMove(event, position)) return;
        const source = draggedPlacement();
        if (!source || event.dataTransfer.getData(TABLE_ROW_DRAG) !== source.key) return;
        const plan = rowDropPlan(source, position);
        if (!plan) return;
        event.preventDefault();
        commitRowDrop(plan);
      },
    };
  };
  const tableEdgePosition = (section: RowPlacement[], edge: RowDropSide): RowDropPosition | undefined => {
    const movingIds = new Set(draggedPlacements().map(({ row }) => row.id));
    const available = section.filter(({ row }) => !movingIds.has(row.id) && (!outline || !row.parentRowId));
    const target = edge === 'before' ? available[0] : available.at(-1);
    return target ? { target, side: edge } : undefined;
  };
  const tableEdgeDropProps = (groupKey: string | undefined, edge: RowDropSide) => {
    const emptyView = transferFilter ? selectableRows.length === 0 : !hasTransferFilters && data.rows.length === 0;
    const emptyTable = !grouped && groupKey === undefined && emptyView && (!sorted || !!onReorderRow);
    const boundaryTransfer = edge === 'after' ? (emptyTable
      ? { position: 'last', ...transferFilter } as const
      : groupBoundaryTransfer('last', groupKey)) : undefined;
    return rowDropProps(tableEdgeKey(groupKey, edge), () => tableEdgePosition(
      groupKey === undefined ? placements : groupsByKey.get(groupKey)?.placements ?? [], edge,
    ), edge === 'before' ? 'after' : 'before', sidebarEdgePosition(edge, groupKey), boundaryTransfer);
  };
  const pageEdgeDrag = useEffectEvent((event: globalThis.DragEvent) => {
    const source = draggedPlacement();
    const table = grid.current;
    const viewport = scroller.current;
    const fromSidebar = event.dataTransfer?.types.includes(SIDEBAR_DOCUMENT_DRAG);
    if ((!source && !fromSidebar) || !table || !viewport) return;
    const { clientX, clientY, dataTransfer } = event;
    const { left, right } = viewport.getBoundingClientRect();
    const { top, bottom } = table.getBoundingClientRect();
    const edge = clientY < top ? 'before' : clientY >= bottom ? 'after' : undefined;
    if (event.type === 'dragleave') {
      const page = tablePageDropRegion?.current;
      if (!page || (rowDrop?.kind !== 'row' && rowDrop?.kind !== 'import')) return;
      const destination = event.relatedTarget instanceof Node
        ? event.relatedTarget : page.ownerDocument.elementFromPoint(clientX, clientY);
      if (!page.contains(destination)) setRowDrop(undefined);
      return;
    }
    if (!edge || clientX < left || clientX >= right || !dataTransfer) {
      if (event.type === 'dragover' && (rowDrop?.kind === 'row' || rowDrop?.kind === 'import') &&
          (!(event.target instanceof Node) || !table.contains(event.target))) setRowDrop(undefined);
      return;
    }
    if (fromSidebar) {
      const group = edge === 'before' ? sortedGroups[0] : sortedGroups.at(-1);
      const groupHeading = group && isCollapsed(group.key);
      const key = groupHeading ? groupIdentity(group.key) : tableEdgeKey(group?.key, edge);
      sidebarImportDrop(event, key, sidebarEdgePosition(edge, group?.key), edge === 'before' || groupHeading ? 'after' : 'before');
      return;
    }
    if (!source) return;
    const sections = sortedGroups.filter(({ key }) => !isCollapsed(key));
    const group = edge === 'before' ? sections[0] : sections.at(-1);
    if (grouped && !group) return;
    const section = group?.placements ?? placements;
    const plan = rowDropPlan(source, tableEdgePosition(section, edge));
    if (!plan) {
      if (event.type === 'dragover' && rowDrop?.kind === 'row') setRowDrop(undefined);
      return;
    }
    if (event.type === 'drop') {
      if (dataTransfer.getData(TABLE_ROW_DRAG) !== source.key) return;
      event.preventDefault();
      commitRowDrop(plan);
      return;
    }
    event.preventDefault();
    dataTransfer.dropEffect = 'move';
    const hasAddRow = onAdd && (!group?.bucket || (groupProperty && groupBucketCellValue(groupProperty, group) !== undefined));
    const last = section.at(-1);
    if (edge === 'after' && !hasAddRow && last) markRowDrop(last.key, 'after');
    else markRowDrop(tableEdgeKey(group?.key, edge), edge === 'before' ? 'after' : 'before');
  });
  const canDropOnPage = !readOnly && (!!onReorderRow || !!onReparentRows || (canInsertSidebarPage && !!sidebarImport.receive));
  useEffect(() => {
    const region = tablePageDropRegion?.current;
    if (!region || !canDropOnPage) return;
    const controller = new AbortController();
    for (const type of ['dragover', 'dragleave', 'drop'] as const) {
      region.addEventListener(type, pageEdgeDrag, { signal: controller.signal });
    }
    return () => controller.abort();
  }, [tablePageDropRegion, canDropOnPage]);
  const canReceiveExternalRow = !!sidebarImport.receive || !!transferTarget;
  useEffect(() => {
    if (!canReceiveExternalRow) return;
    const clear = () => setRowDrop((current) =>
      current?.kind === 'import' || current?.kind === 'transfer' ? undefined : current);
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [canReceiveExternalRow]);
  const dragHandle = (placement: RowPlacement): TableRowDragHandle => ({
    onDragStart: (event) => {
      rowDragEscape.current?.abort();
      rowDragEscape.current = undefined;
      const moving = new Map<string, RowPlacement>();
      if (selection.ids.size) {
        for (const candidate of placements) {
          if (!selection.ids.has(candidate.row.id)) continue;
          if (!moving.has(candidate.row.id) || candidate.groupKey === placement.groupKey) moving.set(candidate.row.id, candidate);
        }
      }
      const selected = moving.size > 0;
      const source = moving.get(placement.row.id) ?? moving.values().next().value ?? placement;
      if (!selected) moving.set(source.row.id, source);
      const movingKeys = new Set([...moving.values()].map(({ key }) => key));
      draggingRow.current = { scope: reorderScope, key: source.key, keys: [...movingKeys], selected };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(TABLE_ROW_DRAG, source.key);
      dismissSidebarDrag.current?.();
      dismissSidebarDrag.current = undefined;
      if (databaseId && onMoveRows && canMoveRow && movingKeys.size <= MAX_LIBRARY_MOVE_PAGES) {
        const rows = placements.filter(({ key }) => movingKeys.has(key)).map(({ row }) => row);
        if (rows.every(canMoveRow)) dismissSidebarDrag.current = startDatabaseRowSidebarDrag({
          handle: event.currentTarget,
          key: source.key,
          sourceId: databaseId,
          pageIds: new Set(rows.flatMap(({ pageId }) => pageId ?? [])),
          moveTo: (target) => onMoveRows(rows, target),
        });
      }
      const handleRow = event.currentTarget.closest<HTMLTableRowElement>('tr[data-row-id]');
      if (handleRow) {
        const previewRows = selected ? placements.flatMap(({ key }) => {
          if (!movingKeys.has(key)) return [];
          if (key === placement.key) return handleRow;
          return cells.current.get(key)?.values().next().value?.closest<HTMLTableRowElement>('tr[data-row-id]') ?? [];
        }) : [handleRow];
        dismissRowDragPreview.current?.();
        dismissRowDragPreview.current = showTableRowDragPreview(event, handleRow, previewRows);
      }
    },
    onDragEnd: finishRowDrag,
    onKeyDown: onReorderRow ? (event) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      const siblings = placements.filter((candidate) => sameOrderSection(placement, candidate));
      const up = event.key === 'ArrowUp';
      const target = siblings[siblings.indexOf(placement) + (up ? -1 : 1)];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      movePlacement(placement, target, up ? 'before' : 'after');
    } : undefined,
  });
  const activeInteraction = interaction &&
    placementIndexes.has(interaction.position.placementKey) &&
    properties.some(({ id, type }) =>
      id === interaction.position.propertyId && (!interaction.editing || (!readOnly && !derived.has(type))),
    )
    ? interaction
    : null;
  if (interaction && !activeInteraction) setInteraction(null);
  if (newRow && (newRow.scope !== scope || data.rows.some(({ id }) => id === newRow.id))) {
    setNewRow(null);
    if (newRow.scope === scope && (newRow.groupKey === undefined || !isCollapsed(newRow.groupKey))) {
      const candidates = placements.filter(({ row }) => row.id === newRow.id);
      const placement = candidates.find(({ groupKey }) => groupKey === newRow.groupKey) ?? candidates[0];
      const title = properties.find(({ type }) => type === 'title');
      if (placement && title) {
        setInteraction({ position: { placementKey: placement.key, propertyId: title.id }, editing: true });
      }
    }
  }
  useLayoutEffect(() => {
    currentInteraction.current = activeInteraction;
  }, [activeInteraction]);
  const columnWidth = (property: DbProperty) => widths[property.id] ?? widthFor(view, property);
  const hasRowActions = !readOnly || !!rowDiscussions?.canComment;
  const outsideSelectors = hasRowActions && selection.enabled && scrollWidth >= 700 && !grouped;
  const rowHandleWidth = hasRowActions ? outsideSelectors ? 46 : 24 : 0;
  const hasPropertyActions = !readOnly && !!onAddProperty;
  const frozenIndex = properties.findIndex((property) => property.id === view.frozenThrough);
  const offsets = [0];
  for (const property of properties)
    offsets.push(offsets[offsets.length - 1] + columnWidth(property));
  const canFreeze = (index: number, width: number) => offsets[index + 1] + rowHandleWidth + 100 <= width;
  const freezeRowHandle = hasRowActions && frozenIndex >= 0 && canFreeze(frozenIndex, scrollWidth);
  const rowHandleClass = freezeRowHandle ? 'qdb-row-handle-cell qdb-frozen-row-handle' : 'qdb-row-handle-cell';
  const sticky = (index: number): CSSProperties | undefined =>
    index <= frozenIndex && canFreeze(frozenIndex, scrollWidth)
      ? { left: offsets[index] + rowHandleWidth }
      : undefined;
  useEffect(() => () => resizing.current?.(), []);
  useEffect(() => {
    const element = scroller.current!;
    const observer = new ResizeObserver(() => setScrollWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const cellElement = ({ placementKey, propertyId }: Position) =>
    cells.current.get(placementKey)?.get(propertyId);
  const focus = (position: Position) =>
    requestAnimationFrame(() => {
      if (same(currentInteraction.current?.position, position) && !currentInteraction.current?.editing)
        cellElement(position)?.focus({ preventScroll: true });
    });
  const setCellInteraction = (next: CellInteraction, preserveFill = false) => {
    if (!preserveFill) fill.clear();
    currentInteraction.current = next;
    setInteraction(next);
    setNewRow(null);
  };
  const select = (position: Position, editing = false, seed?: string) => {
    setCellInteraction({ position, editing, seed });
    if (!editing) focus(position);
  };
  const finishEditing = (position: Position) => {
    if (same(currentInteraction.current?.position, position))
      setCellInteraction({ position, editing: false });
  };
  const navigate = (position: Position, direction: 'next' | 'previous' | 'down' | 'up') => {
    let row = placementIndexes.get(position.placementKey) ?? -1,
      column = properties.findIndex((property) => property.id === position.propertyId);
    if (row < 0 || column < 0) return;
    if (direction === 'down' || direction === 'up')
      row = Math.max(0, Math.min(placements.length - 1, row + (direction === 'down' ? 1 : -1)));
    else {
      column += direction === 'next' ? 1 : -1;
      if (column >= properties.length) {
        row++;
        column = 0;
      }
      if (column < 0) {
        row--;
        column = properties.length - 1;
      }
      if (row < 0 || row >= placements.length) {
        finishEditing(position);
        const group = cellElement(position)?.closest('.qdb-table-group');
        (group ?? grid.current)
          ?.querySelector<HTMLElement>(row < 0 ? '.qdb-property-row button' : '.qdb-add-row')
          ?.focus();
        return;
      }
    }
    const next = { placementKey: placements[row].key, propertyId: properties[column].id };
    select(next);
    requestAnimationFrame(() => {
      if (same(currentInteraction.current?.position, next))
        cellElement(next)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  };
  const resize = (property: DbProperty, width: number) => {
    const clamped = Math.max(60, Math.min(1600, width));
    setWidths((current) => ({ ...current, [property.id]: clamped }));
    void onResize?.(property, clamped)
      .catch(() => {})
      .finally(() =>
        setWidths((current) => {
          const next = { ...current };
          delete next[property.id];
          return next;
        }),
      );
  };
  const add = async (initialCells?: Record<string, DbValue>, groupKey?: string, parentRowId?: string) => {
    if (!onAdd || addingLock.current) return;
    addingLock.current = true;
    setAdding(true);
    const previousInteraction = currentInteraction.current;
    try {
      const row = await onAdd(initialCells, parentRowId);
      if (row && currentInteraction.current === previousInteraction)
        setNewRow({ id: row.id, scope, groupKey });
    } finally {
      addingLock.current = false;
      setAdding(false);
    }
  };
  const columnCount = properties.length + Number(hasRowActions) + Number(hasPropertyActions) + 1;
  const hasSummary = properties.some((property) => view.aggregations?.[property.id]);
  const positionFrom = (target: EventTarget | null): Position | undefined => {
    if (!(target instanceof Element)) return;
    const cell = target.closest<HTMLTableCellElement>('td[data-property-id]');
    const placementKey = cell?.closest('tr')?.dataset.tablePlacementKey;
    const propertyId = cell?.dataset.propertyId;
    if (placementKey && propertyId && cell?.closest('table') === grid.current) return { placementKey, propertyId };
  };
  const openTableRowMenu = (event: MouseEvent<HTMLTableRowElement>, placement: RowPlacement) => {
    const position = positionFrom(event.target);
    const origin = position ? cellElement(position) ?? null : null;
    const coordinates = origin?.getBoundingClientRect();
    const x = event.clientX || coordinates?.left || 0;
    const y = event.clientY || coordinates?.bottom || 0;
    openRowDiscussionMenu(event, () => {
      if (!selection.enabled) return false;
      const rangeRows = !fill.range?.dragging && fill.keys.has(placement.key) ? fill.rows : [];
      if (rangeRows.length > 1) {
        selection.replaceRows(rangeRows);
        fill.clear();
      } else if (selectedRows.length < 2 || !selection.ids.has(placement.row.id)) {
        if (fill.range) fill.clear();
        if (!selection.ids.has(placement.row.id)) selection.clear();
        return false;
      }
      setRowContextMenu({ scope: rowSelectionScope, x, y, origin });
      return true;
    });
  };
  const clipboardRectangle = (position: Position) => {
    if (fill.range && fill.keys.has(position.placementKey) && fill.propertyIds.has(position.propertyId))
      return { rows: fill.rows, columns: fill.columns };
    return {
      rows: placements.filter(({ key }) => key === position.placementKey),
      columns: properties.filter(({ id }) => id === position.propertyId),
    };
  };
  const writeTableCellChanges = async (action: DbBulkRowMutation) => {
    if (!onBulkMutate || !selection.enabled || clipboardPending.current || fill.busy) return;
    clipboardPending.current = true;
    setClipboardBusy(true);
    setClipboardError('');
    try {
      return await onBulkMutate(action);
    } catch (error) {
      setClipboardError(error instanceof Error && error.message ? error.message : t('dbx.saveFailed'));
    } finally {
      clipboardPending.current = false;
      setClipboardBusy(false);
    }
  };
  const clearClipboardCells = (rectangle: ReturnType<typeof clipboardRectangle>) => {
    const cells = Object.fromEntries(rectangle.columns.filter(({ type }) => !derived.has(type)).map(({ id }) => [id, null]));
    if (!Object.keys(cells).length) return;
    const ids = new Set(rectangle.rows.map(({ row }) => row.id));
    const updates = [...ids].map((id) => ({ id, cells }));
    if (updates.length) void writeTableCellChanges({ type: 'row.paste', requestId: crypto.randomUUID(), updates });
  };
  const copyCells = (event: ClipboardEvent<HTMLDivElement>, cut = false) => {
    if (!selection.desktop || selectedRows.length || currentInteraction.current?.editing || fill.range?.dragging ||
        (cut && (!selection.enabled || clipboardPending.current || fill.busy))) return;
    const position = positionFrom(event.target);
    if (!position) return;
    const rectangle = clipboardRectangle(position);
    if (!rectangle.rows.length || !rectangle.columns.length) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      writeTableClipboard(event.clipboardData, databaseId ?? snapshotId, rectangle.rows.map(({ row }) => row), rectangle.columns, data, choices, locale);
      if (cut) clearClipboardCells(rectangle);
    } catch (error) {
      setClipboardError(error instanceof Error && error.message ? error.message : t('dbx.cell.copyFailed'));
    }
  };
  const pasteCells = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!selection.enabled || selectedRows.length || currentInteraction.current?.editing || fill.range?.dragging ||
        clipboardPending.current || fill.busy) return;
    const position = positionFrom(event.target);
    if (!position) return;
    const rectangle = clipboardRectangle(position);
    if (!rectangle.rows.length || !rectangle.columns.length) return;
    const text = event.clipboardData.getData('text/plain');
    const matrix = readTableClipboard(event.clipboardData) ??
      (text.trim() && (rectangle.rows.length > 1 || rectangle.columns.length > 1) ? [[{ display: text }]] : undefined);
    if (!matrix) return;
    event.preventDefault();
    event.stopPropagation();
    const first = rectangle.rows[0];
    const group = grouped ? sortedGroups.find(({ key }) => key === first.groupKey) : undefined;
    const selectable = new Set(selectableRows.map(({ id }) => id));
    const groupRows = group ? group.rows.filter(({ id }) => selectable.has(id)) : selectableRows;
    const startRow = groupRows.findIndex(({ id }) => id === first.row.id);
    const startColumn = properties.findIndex(({ id }) => id === rectangle.columns[0].id);
    if (startRow < 0 || startColumn < 0) return;
    const groupValue = group && groupProperty ? groupBucketCellValue(groupProperty, group) : undefined;
    const canAppend = !!onAdd && (!grouped || groupValue !== undefined) && view.subItemsFilter !== 'children';
    const result = planTableClipboardPaste({
      matrix, targetHeight: rectangle.rows.length, targetWidth: rectangle.columns.length,
      rows: groupRows.slice(startRow), columns: properties.slice(startColumn),
      prepareAppend: canAppend ? (cells) => seedNewTablePasteRow(data, view,
        groupProperty && groupValue !== undefined ? { [groupProperty.id]: groupValue, ...cells } : cells) : undefined,
      databaseId: databaseId ?? snapshotId, data, choices,
    });
    if (!result) return;
    void writeTableCellChanges(result.action).then((saved) => {
      if (!saved) return;
      onRevealPasteRows?.(result.rowIds, result.appendCount);
      setPasteSelection({ context: cellSelectionContext, revision: saved.revision, origin: position, groupKey: first.groupKey,
        rowIds: result.rowIds, firstPropertyId: result.firstPropertyId, lastPropertyId: result.lastPropertyId });
    });
  };
  const selectPastedCells = useEffectEvent(({ context, origin, groupKey, rowIds, firstPropertyId, lastPropertyId }: PasteSelection) => {
    if (context !== cellSelectionContext || currentInteraction.current?.editing ||
        !same(currentInteraction.current?.position, origin)) return;
    const ids = new Set(rowIds);
    const rows = placements.filter(({ row, groupKey: group }) => group === groupKey && ids.has(row.id));
    if (!rows.length) return;
    const position = { placementKey: rows[0].key, propertyId: firstPropertyId };
    if (fill.selectTo(position, { placementKey: rows[rows.length - 1].key, propertyId: lastPropertyId })) {
      setCellInteraction({ position, editing: false }, true);
      focus(position);
    }
  });
  useLayoutEffect(() => {
    if (!pasteSelection || (pasteSelection.context === cellSelectionContext && pasteSelection.revision > data.revision)) return;
    setPasteSelection(undefined);
    selectPastedCells(pasteSelection);
  }, [pasteSelection, cellSelectionContext, data.revision]);
  const startCellRange = (event: ReactPointerEvent<HTMLDivElement>) => {
    suppressPointerClick.current = false;
    if (!selection.desktop || selectedRows.length || currentInteraction.current?.editing || fill.busy || clipboardPending.current ||
        !event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey ||
        !(event.target instanceof Element) || event.target.closest('button,input,textarea,select,a,[contenteditable=true],[popover]')) return;
    const position = positionFrom(event.target);
    if (!position) return;
    const anchor = currentInteraction.current?.position;
    if (event.shiftKey && anchor && fill.selectTo(anchor, position)) {
      suppressPointerClick.current = true;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    rangePointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, anchor: position, context: cellSelectionContext };
  };
  const moveCellRange = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointer = rangePointer.current;
    if (!pointer || pointer.id !== event.pointerId || pointer.context !== cellSelectionContext || !(event.buttons & 1)) return;
    if (!pointer.dragging && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 5) return;
    const end = positionFrom(document.elementFromPoint(event.clientX, event.clientY));
    if (!end || (!pointer.dragging && same(pointer.anchor, end)) || !fill.selectTo(pointer.anchor, end)) return;
    if (!pointer.dragging) {
      pointer.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      window.getSelection()?.removeAllRanges();
      setCellInteraction({ position: pointer.anchor, editing: false }, true);
      focus(pointer.anchor);
    }
    event.preventDefault();
  };
  const finishCellRange = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pointer = rangePointer.current;
    if (!pointer || pointer.id !== event.pointerId) return;
    rangePointer.current = undefined;
    if (!pointer.dragging) return;
    suppressPointerClick.current = true;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (event.type === 'pointercancel') fill.clear();
  };
  const handleTableKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!selection.desktop || event.nativeEvent.isComposing || event.defaultPrevented || currentInteraction.current?.editing) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest('input,textarea,select,[contenteditable=true],dialog,[popover]')) return;
    const modifier = event.metaKey || event.ctrlKey;
    const position = currentInteraction.current?.position;
    if (fill.range && event.key === 'Escape') {
      rangePointer.current = undefined;
      fill.clear();
      event.preventDefault();
      event.stopPropagation();
    } else if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd' && fill.duplicate()) {
      event.preventDefault();
      event.stopPropagation();
    } else if (position && positionFrom(target) && !selectedRows.length && !fill.range?.dragging && event.shiftKey &&
        !event.altKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const end = fill.extend(position, Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp'),
        Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft'), modifier);
      if (end) cellElement(end)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else if (selection.enabled && fill.range && !modifier && !event.altKey &&
        (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault();
      event.stopPropagation();
      clearClipboardCells({ rows: fill.rows, columns: fill.columns });
    } else if (!selection.enabled) {
      return;
    } else if (modifier && !event.altKey && event.key.toLowerCase() === 'a') {
      if (!selectionCandidates.get(null)?.length) return;
      event.preventDefault();
      event.stopPropagation();
      fill.clear();
      selection.toggleScope(null, true);
    } else if (event.shiftKey && !modifier && !event.altKey && event.code === 'Space') {
      const key = target.closest<HTMLTableRowElement>('tr[data-table-placement-key]')?.dataset.tablePlacementKey;
      const index = key === undefined ? undefined : placementIndexes.get(key);
      if (index === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      fill.clear();
      selection.toggleRow(placements[index]!, false);
    } else if (selectedRows.length > 0) {
      if (event.key === 'Escape') selection.clear();
      else if (modifier && event.key === '/') setBulkEditRequest(crypto.randomUUID());
      else if (!modifier && (event.key === 'Delete' || event.key === 'Backspace')) setBulkDeleteRequest(crypto.randomUUID());
      else return;
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const selectorIcon = (checked: boolean | 'mixed') => checked === 'mixed' ? <Minus size={12} aria-hidden="true" />
    : checked ? <Check size={12} aria-hidden="true" /> : null;
  const renderHeader = (groupKey: string | null = null) => (
    <tr className="qdb-property-row" {...tableEdgeDropProps(groupKey ?? undefined, 'before')}>
      {hasRowActions && <th role="presentation" className={rowHandleClass} />}
      {properties.map((property, index) => (
        <th
          key={property.id}
          scope="col"
          className={[sticky(index) && 'qdb-frozen-column', index === 0 && selection.enabled && 'qdb-table-selection-cell'].filter(Boolean).join(' ') || undefined}
          style={sticky(index)}
        >
          {columnActions ? (
            <TableColumnMenu
              property={property}
              view={view}
              actions={columnActions}
              propertyIcon={propertyIcon(property.type)}
              calculations={allowedCellAggregations(
                property,
                summaryRows.map((row) => rowValue(data, row, property)),
              )}
              canFreeze={() => canFreeze(index, scroller.current?.clientWidth ?? 0)}
            />
          ) : (
            <button
              type="button"
              disabled={readOnly || !onProperty}
              onClick={() => onProperty?.(property)}
              aria-label={t('dbx.editProperty', { name: property.name })}
            >
              <span className="qdb-property-icon">
                {property.icon || propertyIcon(property.type)}
              </span>
              <span>{property.name}</span>
            </button>
          )}
          {index === 0 && selection.enabled && !!selectionCandidates.get(groupKey)?.length && (
            <button type="button" role="checkbox" className="qdb-table-row-selector"
              data-select-table-scope={groupKey ?? 'all'} aria-checked={selection.scopeChecked(groupKey)}
              aria-label={t(groupKey === null ? 'dbx.bulk.selectAll' : 'dbx.bulk.selectGroup')}
              onClick={() => {
                fill.clear();
                selection.toggleScope(groupKey);
              }}>
              {selectorIcon(selection.scopeChecked(groupKey))}
            </button>
          )}
          {onResize && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('dbx.columnWidth', { name: property.name })}
              aria-valuenow={widths[property.id] ?? widthFor(view, property)}
              aria-valuemin={60}
              aria-valuemax={1600}
              tabIndex={0}
              className="qdb-column-resize"
              onDoubleClick={(event) => {
                event.stopPropagation();
                resize(property, property.type === 'title' ? 280 : 180);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                event.stopPropagation();
                resize(
                  property,
                  (widths[property.id] ?? widthFor(view, property)) +
                    (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 40 : 10),
                );
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                resizing.current?.();
                const start = event.clientX,
                  width = widths[property.id] ?? widthFor(view, property),
                  oldCursor = document.body.style.cursor,
                  oldSelect = document.body.style.userSelect;
                let latest = width;
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
                const move = (event: PointerEvent) => {
                  latest = Math.max(60, Math.min(1600, width + event.clientX - start));
                  setWidths((current) => ({ ...current, [property.id]: latest }));
                };
                const cleanup = () => {
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', up);
                  window.removeEventListener('pointercancel', cancel);
                  document.body.style.cursor = oldCursor;
                  document.body.style.userSelect = oldSelect;
                  resizing.current = null;
                };
                const up = () => {
                    cleanup();
                    resize(property, latest);
                  },
                  cancel = () => {
                    cleanup();
                    setWidths((current) => {
                      const next = { ...current };
                      delete next[property.id];
                      return next;
                    });
                  };
                resizing.current = cleanup;
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', up, { once: true });
                window.addEventListener('pointercancel', cancel, { once: true });
              }}
            />
          )}
        </th>
      ))}
      {hasPropertyActions && (
        <th className="qdb-action-column">
          {onAddProperty && (
            <button
              type="button"
              className="qdb-add-property"
              aria-label={t('dbx.addProperty')}
              aria-haspopup="dialog"
              onClick={(event) => onAddProperty(event.currentTarget)}
            >
              <Plus size={16} />
              {properties.length === 1 && scrollWidth - rowHandleWidth - offsets[1] >= 104 &&
                <span>{t('dbx.addProperty')}</span>}
            </button>
          )}
        </th>
      )}
      <th className="qdb-table-spacer" />
    </tr>
  );
  const renderRow = (placement: RowPlacement) => {
    const { row, key } = placement;
    const selected = selection.ids.has(row.id);
    const colors = conditionalColor?.(row);
    const rowTitle = titleProperty ? String(rowValue(data, row, titleProperty) ?? '') : '';
    return <tr
      key={key}
      data-row-id={row.id}
      data-table-placement-key={selection.desktop ? key : undefined}
      data-table-row-selected={selected || undefined}
      aria-selected={selection.enabled ? selected : undefined}
      data-conditional-color={colors?.row}
      data-subitem-depth={outline?.entries.get(row.id)?.depth}
      onContextMenu={hasRowActions ? (event) => openTableRowMenu(event, placement) : undefined}
      {...rowDropProps(key, (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const side = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        const edgeSize = Math.min(8, rect.height / 4);
        const edge = event.clientY < rect.top + edgeSize || event.clientY >= rect.bottom - edgeSize ? side : undefined;
        return { target: placement, side, edge };
      })}
    >
      {hasRowActions && <td role="presentation" className={rowHandleClass}>
        {actions(row, !readOnly && (onReorderRow || onReparentRows || canChangeRowGroup(placement)) ? dragHandle(placement) : undefined)}
      </td>}
      {properties.map((property, columnIndex) => {
        const position = { placementKey: key, propertyId: property.id },
          active = same(activeInteraction?.position, position),
          editing = active && activeInteraction?.editing,
          editable = !readOnly && !derived.has(property.type),
          title = property.type === 'title';
        const inCellRange = fill.keys.has(key) && fill.propertyIds.has(property.id);
        const inFillRange = inCellRange && fill.columns.length === 1;
        const fillHandle = active && !editing && fill.canFill(property);
        const statusDisplay = property.type === 'status' ? view.statusDisplay?.[property.id] : undefined;
        const statusCheckbox = statusDisplay === 'checkbox';
        const value = rowValue(data, row, property);
        const cellLabel = property.type === 'rollup' && property.rollup?.aggregation === 'date_range'
          ? formatDatabaseRollupDuration(value, locale)
          : valueText(data, property, value);
        const entry = title ? outline?.entries.get(row.id) : undefined;
        const expandable = !!entry && (entry.childCount > 0 || canOpenEmptySubItems);
        const expanded = !!entry && subItemsExpanded(entry);
        const name = String(row.cells[property.id] ?? '') || t('common.untitled');
        const propertyColor = colors?.properties.has(property.id);
        const color = propertyColor ? colors?.properties.get(property.id) : colors?.row;
        const commentCount = propertyComments?.counts.get(row.id)?.get(property.id) ?? 0;
        const canOpenComment = !!propertyComments && !editing && supportsPropertyComments(property, 'table') &&
          ((commentCount > 0 && !!row.pageId) || (propertyComments.canComment && canCommentOnProperty(row, property, 'table')));
        const shortcuts = [
          selection.enabled && 'Shift+Space',
          selection.desktop && 'Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight',
          fill.canFill(property) && 'Control+D Meta+D',
          expandable && 'Alt+ArrowRight Alt+ArrowLeft',
          statusCheckbox && editable && 'Space Enter F2 Alt+ArrowDown',
          canOpenComment && 'Control+Shift+M Meta+Shift+M',
        ].filter(Boolean).join(' ') || undefined;
        return (
          <td
            key={property.id}
            role="gridcell"
            data-property-id={property.id}
            data-table-cell-range={inCellRange || undefined}
            data-table-fill-range={inFillRange || undefined}
            data-conditional-color={color}
            data-conditional-color-scope={color ? (propertyColor ? 'property' : 'row') : undefined}
            tabIndex={
              active || (!activeInteraction && key === placements[0]?.key && columnIndex === 0) ? 0 : -1
            }
            aria-selected={active || inCellRange}
            aria-readonly={!editable}
            aria-label={`${property.name}: ${cellLabel || t('dbx.cell.empty')}`}
            aria-keyshortcuts={shortcuts}
            style={sticky(columnIndex)}
            className={`${active ? 'qdb-selected-cell' : ''}${editing ? ' qdb-editing-cell' : ''}${title ? ' qdb-title-grid-cell' : ''}${sticky(columnIndex) ? ' qdb-frozen-column' : ''}${view.wrappedProperties?.includes(property.id) ? ' qdb-wrap-cell' : ''}${columnIndex === 0 && selection.enabled ? ' qdb-table-selection-cell' : ''}`}
            ref={(element) => {
              if (!element) return;
              let rowCells = cells.current.get(key);
              if (!rowCells) {
                rowCells = new Map();
                cells.current.set(key, rowCells);
              }
              rowCells.set(property.id, element);
              return () => {
                if (rowCells.get(property.id) !== element) return;
                rowCells.delete(property.id);
                if (!rowCells.size && cells.current.get(key) === rowCells) cells.current.delete(key);
              };
            }}
            onFocusCapture={(event) => {
              if ((event.target as HTMLElement).closest('[data-row-discussion-marker],[data-select-table-row],[data-copy-database-id],[data-database-button]')) return;
              if (!active && !same(currentInteraction.current?.position, position))
                setCellInteraction({ position, editing: false }, true);
            }}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('.qdb-open-row')) return;
              if (event.target === event.currentTarget) select(position, editable);
            }}
            onPaste={(event) => {
              if (active && !editing && editable && plain.has(property.type)) {
                event.preventDefault();
                select(position, true, event.clipboardData.getData('text/plain'));
              }
            }}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                currentInteraction.current?.editing ||
                (event.target as HTMLElement).closest('.qdb-open-row,.qdb-subitem-toggle,[data-table-property-comment],[data-row-discussion-marker],[data-select-table-row],[data-copy-database-id],[data-database-button],a[href]')
              )
                return;
              if (canOpenComment && event.shiftKey && !event.altKey && (event.ctrlKey || event.metaKey) &&
                !event.repeat && !event.nativeEvent.isComposing &&
                (event.code === 'KeyM' || event.key.toLowerCase() === 'm')) {
                event.preventDefault();
                event.stopPropagation();
                propertyComments.onOpen(row, property);
                return;
              }
              if (editable && statusCheckbox && event.altKey && event.key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                select(position, true);
                return;
              }
              if (
                expandable && event.altKey &&
                (event.key === 'ArrowRight' || event.key === 'ArrowLeft')
              ) {
                event.preventDefault();
                event.stopPropagation();
                if (entry && expanded !== (event.key === 'ArrowRight')) toggleSubItems(entry);
                return;
              }
              if (
                editable &&
                plain.has(property.type) &&
                (event.key === 'Process' ||
                  event.key === 'Dead' ||
                  event.nativeEvent.keyCode === 229)
              ) {
                select(position, true);
                return;
              }
              const arrows = {
                ArrowLeft: 'previous',
                ArrowRight: 'next',
                ArrowUp: 'up',
                ArrowDown: 'down',
              } as const;
              if (event.key in arrows) {
                event.preventDefault();
                event.stopPropagation();
                navigate(position, arrows[event.key as keyof typeof arrows]);
              } else if (event.key === 'Tab') {
                event.preventDefault();
                navigate(position, event.shiftKey ? 'previous' : 'next');
              } else if (event.key === 'Enter' || event.key === 'F2') {
                event.preventDefault();
                event.stopPropagation();
                if (editable && property.type === 'checkbox') {
                  onUpdate?.(row, property, !value);
                  select(position);
                } else if (editable) select(position, true);
                else navigate(position, 'down');
              } else if (editable && event.key === ' ' && (property.type === 'checkbox' || statusCheckbox)) {
                event.preventDefault();
                event.stopPropagation();
                if (statusCheckbox) {
                  if (!event.repeat && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                    const next = nextDatabaseStatusCheckboxValue(property, value ?? null);
                    if (next !== undefined) onUpdate?.(row, property, next);
                  }
                } else onUpdate?.(row, property, !value);
              } else if (editable && (event.key === 'Backspace' || event.key === 'Delete')) {
                event.preventDefault();
                event.stopPropagation();
                onUpdate?.(row, property, null);
              } else if (
                editable &&
                plain.has(property.type) &&
                event.key.length === 1 &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                select(position, true, event.key);
              }
            }}
          >
            {columnIndex === 0 && selection.enabled && (
              <button type="button" role="checkbox" tabIndex={-1} className="qdb-table-row-selector"
                data-select-table-row={row.id} aria-checked={selected} aria-label={t('dbx.bulk.selectRow', {
                  name: rowTitle || t('common.untitled'),
                })}
                onClick={(event) => {
                  event.stopPropagation();
                  fill.clear();
                  selection.toggleRow(placement, event.shiftKey);
                }}>
                {selectorIcon(selected)}
              </button>
            )}
            <div className={title ? 'qdb-title-cell' : 'qdb-value-cell'}>
              {entry && outline && (
                <SubItemToggle
                  name={name}
                  depth={entry.depth}
                  count={entry.childCount}
                  expanded={expanded}
                  allowEmpty={canOpenEmptySubItems}
                  onToggle={() => toggleSubItems(entry)}
                />
              )}
              {title && onOpenRow && (
                <button
                  type="button"
                  className="qdb-open-row"
                  aria-label={t('dbx.openRow', { name })}
                  onClick={(event) => {
                    event.stopPropagation();
                    preferredSection.current = placement.groupKey;
                    onOpenRow(row);
                  }}
                >
                  <ArrowUpRight size={14} aria-hidden="true" />
                  {t('dbx.open')}
                </button>
              )}
              <CellEditor
                property={property}
                value={value}
                error={data.errors?.[row.id]?.[property.id]}
                choices={choices(property)}
                onOpenRelatedPage={onOpenRelatedPage}
                onUpdateRelationDisplay={onUpdateRelationDisplay}
                onCreateRelationPage={onCreateRelationPage && data.relationCreatePermissions?.[property.id]
                  ? (body) => onCreateRelationPage(row.id, property.id, body) : undefined}
                statusDisplay={statusDisplay}
                readOnly={!editable}
                subItemCount={title ? subItemCounts?.get(row.id) : undefined}
                pageIcon={
                  title && view.showPageIcons !== false
                    ? (data.rowIcons?.[row.id] ?? '')
                    : undefined
                }
                editing={!!editing}
                initialInput={active ? activeInteraction?.seed : undefined}
                onEditingChange={(value) => {
                  if (value) select(position, true);
                  else finishEditing(position);
                }}
                onNavigate={(direction) => navigate(position, direction)}
                onChange={(value) => onUpdate?.(row, property, value)}
                onRunButton={!readOnly && onRunButton ? (...args) => onRunButton(row.id, ...args) : undefined}
                onUpload={onUpload}
                onCreateOption={
                  onCreateOption ? (name) => onCreateOption(property, name) : undefined
                }
                onEditStatusProperty={onProperty && property.type === 'status' ? () => onProperty(property) : undefined}
                onChangeOptionColor={onChangeOptionColor}
              />
              {title && <RowDiscussionMarker discussions={rowDiscussions} row={row} name={name} />}
              {canOpenComment && (
                <button
                  type="button"
                  className="qdb-table-property-comment"
                  data-table-property-comment=""
                  data-table-property-comment-count={commentCount || undefined}
                  aria-haspopup="dialog"
                  aria-label={t(commentCount ? 'comments.propertyOpen' : 'comments.propertyAdd', {
                    name: property.name, count: commentCount,
                  })}
                  tabIndex={-1}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    propertyComments.onOpen(row, property);
                  }}
                >
                  <MessageCircle size={14} aria-hidden="true" />
                  {!!commentCount && <span aria-hidden="true">{commentCount > 99 ? '99+' : commentCount}</span>}
                </button>
              )}
            </div>
            {fillHandle && (
              <button type="button" tabIndex={-1} className="qdb-table-fill-handle" data-table-fill-handle=""
                aria-label={t('dbx.cell.fillDrag')} title={t('dbx.cell.fillDrag')}
                disabled={fill.busy}
                onPointerDown={(event) => {
                  if (fill.begin(event, position)) {
                    setCellInteraction({ position, editing: false }, true);
                    focus(position);
                  }
                }}
                onClick={(event) => event.stopPropagation()}
                onPointerMove={fill.move}
                onPointerUp={fill.finish}
                onPointerCancel={fill.cancel}
                onLostPointerCapture={fill.cancel}
              />
            )}
          </td>
        );
      })}
      {hasPropertyActions && <td className="qdb-action-column" />}
      <td className="qdb-table-spacer" />
    </tr>;
  };
  const blankTable = !grouped && !filteredEmpty && !quickSearchActive && !placements.length;
  const renderAddRow = (initialCells?: Record<string, DbValue>, groupKey?: string, parent?: RowPlacement) => {
    if (filteredEmpty || emptyGroups) {
      return (
        <tr className="qdb-new-row" {...tableEdgeDropProps(undefined, 'after')}>
          <td colSpan={columnCount}>
            <div className="qdb-table-empty" style={{ width: scrollWidth || undefined }}>
              {!onEditTableSettings && (readOnly || !onAdd) && (
                <span>{t(emptyGroups ? 'dbx.group.noneVisible' : 'dbx.filteredEmpty')}</span>
              )}
              {(onEditTableSettings || (!readOnly && onAdd)) && <div className="qdb-table-empty-actions">
                {onEditTableSettings && (
                  <button type="button" className="qdb-edit-table-settings"
                    onClick={(event) => onEditTableSettings(emptyGroups ? 'group.settings' : 'filters', event.currentTarget)}>
                    {emptyGroups ? <LayoutList size={14} aria-hidden="true" /> : <ListFilter size={14} aria-hidden="true" />}
                    {t(emptyGroups ? 'dbx.editGroups' : 'dbx.editFilters')}
                  </button>
                )}
                {!readOnly && onAdd && (
                  <button type="button" className="qdb-add-row" disabled={adding}
                    onClick={() => void add(filteredEmpty ? seedNewFilteredRowTitle(data, view) : undefined)}>
                    <Plus size={15} aria-hidden="true" />
                    {t('dbx.tableNewPage')}
                  </button>
                )}
              </div>}
            </div>
          </td>
        </tr>
      );
    }
    if (readOnly || !onAdd) return null;
    const depth = parent ? outline?.entries.get(parent.row.id)?.depth ?? 0 : undefined;
    return (
      <tr key={parent ? `add-child:${parent.key}` : undefined}
        className={`qdb-new-row${blankTable ? ' qdb-blank-table' : ''}${parent ? ' qdb-new-subitem-row' : ''}`}
        data-add-subitem-for={parent?.row.id}
        data-subitem-drop={parent && rowDrop?.kind === 'sub-item' && rowDrop.key === parent.key || undefined}
        {...(parent ? {
          onDragOver: (event: DragEvent<HTMLTableRowElement>) => {
            if (!draggedPlacement() || !parentMove(parent.row.id, null)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            if (rowDrop?.kind !== 'sub-item' || rowDrop.key !== parent.key) setRowDrop({ kind: 'sub-item', key: parent.key });
          },
          onDragLeave: (event: DragEvent<HTMLTableRowElement>) => {
            if (rowDrop?.kind === 'sub-item' && rowDrop.key === parent.key &&
                (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))) setRowDrop(undefined);
          },
          onDrop: (event: DragEvent<HTMLTableRowElement>) => {
            const moved = draggedPlacement();
            if (!moved || event.dataTransfer.getData(TABLE_ROW_DRAG) !== moved.key) return;
            const move = parentMove(parent.row.id, null);
            if (!move) return;
            event.preventDefault();
            clearRowDrag();
            void onReparentRows?.(move).catch(() => undefined);
          },
        } : tableEdgeDropProps(groupKey, 'after'))}>
        <td colSpan={columnCount}>
          {blankTable && <div className="qdb-empty-grid" aria-hidden="true" style={{ marginInlineStart: rowHandleWidth }}>
            {properties.map(property => <span key={property.id} style={{ width: columnWidth(property) }} />)}
          </div>}
          <button
            type="button"
            className="qdb-add-row"
            disabled={adding}
            style={depth === undefined ? undefined : { marginInlineStart: rowHandleWidth + Math.min(depth + 1, 6) * 13 + 24 }}
            onClick={() => void add(initialCells, groupKey, parent?.row.id)}
          >
            <Plus size={15} />
            {t(parent ? 'dbx.subItems.add' : 'dbx.tableNewPage')}
          </button>
        </td>
      </tr>
    );
  };
  const renderPlacements = (section: RowPlacement[]) => {
    if (!outline || !canOpenEmptySubItems) return section.map(renderRow);
    const rendered: ReactNode[] = [];
    const parents: Array<{ placement: RowPlacement; depth: number }> = [];
    const closeBranches = (depth: number) => {
      while (parents.length && parents[parents.length - 1]!.depth >= depth) {
        const { placement } = parents.pop()!;
        rendered.push(renderAddRow(undefined, placement.groupKey, placement));
      }
    };
    for (const placement of section) {
      const entry = outline.entries.get(placement.row.id);
      closeBranches(entry?.depth ?? 0);
      rendered.push(renderRow(placement));
      if (entry && subItemsExpanded(entry)) parents.push({ placement, depth: entry.depth });
    }
    closeBranches(0);
    return rendered;
  };
  const renderSummary = (sectionRows: DbRow[]) =>
    hasSummary && (
      <tr className="qdb-summary-row">
        {hasRowActions && <td role="presentation" className={rowHandleClass} />}
        {properties.map((property, index) => (
          <td
            key={property.id}
            className={sticky(index) ? 'qdb-frozen-column' : undefined}
            style={sticky(index)}
          >
            <ColumnCalculation
              property={property}
              values={sectionRows.map((row) => rowValue(data, row, property))}
              operation={view.aggregations?.[property.id]}
              compactCount={view.compactCounts?.includes(property.id)}
              onChange={
                onAggregate
                  ? (operation) => onAggregate(property, operation)
                  : undefined
              }
            />
          </td>
        ))}
        {hasPropertyActions && <td className="qdb-action-column" />}
        <td className="qdb-table-spacer" />
      </tr>
    );
  const visibleGroupCount = sortedGroups.filter(({ key }) => !isCollapsed(key)).length;
  const subItemAddCount = canOpenEmptySubItems ? placements.filter(({ row }) => {
    const entry = outline?.entries.get(row.id);
    return entry && subItemsExpanded(entry);
  }).length : 0;
  const rowCount = (grouped && sortedGroups.length
    ? placements.length +
      sortedGroups.length +
      visibleGroupCount * (1 + Number(!!onAdd && !readOnly) + Number(hasSummary))
    : placements.length + Number(!emptyGroups) + Number(emptyGroups || filteredEmpty || (!!onAdd && !readOnly)) + Number(!grouped && hasSummary)) + subItemAddCount;
  return (
    <>
    {sortedDrop?.scope === reorderScope && onReorderRow && !readOnly &&
      sortedDrop.rowIds.every((id) => data.rows.some((row) => row.id === id)) && (
      <DatabaseViewActionDialog mode="removeSorts" label=""
        onConfirm={() => onReorderRow(sortedDrop.rowIds, sortedDrop.beforeId, true, undefined,
          sortedDrop.filtered ? selectableRows.map(({ id }) => id) : undefined)}
        onClose={() => setSortedDrop(undefined)} />
    )}
    {selection.enabled && onBulkMutate && (
      <TableBulkRowActions data={data} rows={selectedRows} properties={properties} choices={choices}
        canDuplicate={selection.explicitOnly} onMutate={onBulkMutate} onClear={selection.clear}
        onMove={moveSelectedRows}
        contextMenu={rowContextMenu?.scope === rowSelectionScope && selectedRows.length > 1 ? {
          ...rowContextMenu,
          dismiss: () => setRowContextMenu((current) => current === rowContextMenu ? undefined : current),
        } : undefined}
        onRestoreFocus={() => requestAnimationFrame(() => {
          if (document.activeElement === document.body)
            grid.current?.querySelector<HTMLElement>('td[tabindex="0"]')?.focus({ preventScroll: true });
        })}
        onUpload={onUpload} onCreateOption={onCreateOption}
        editRequest={bulkEditRequest} deleteRequest={bulkDeleteRequest} />
    )}
    {(clipboardError || fill.error || sidebarImport.error) && (
      <p role="alert" className="qdb-table-fill-error">{sidebarImport.error || clipboardError || fill.error?.message || t('dbx.saveFailed')}</p>
    )}
    <div ref={scroller} className="qdb-table-scroll" data-outside-selectors={outsideSelectors || undefined} onKeyDownCapture={handleTableKeys}
      onCopyCapture={copyCells} onCutCapture={(event) => copyCells(event, true)} onPasteCapture={pasteCells}
      onPointerDownCapture={startCellRange} onPointerMoveCapture={moveCellRange}
      onPointerUpCapture={finishCellRange} onPointerCancelCapture={finishCellRange}
      onClickCapture={(event) => {
        if (!suppressPointerClick.current) return;
        suppressPointerClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}>
      <table
        ref={grid}
        className={`qdb-table${selection.enabled ? ' qdb-table-selectable' : ''}${selection.ids.size ? ' qdb-table-has-selection' : ''}`}
        role="grid"
        aria-label={data.title || t('dbx.layout.table')}
        aria-rowcount={rowCount}
        aria-colcount={properties.length}
        aria-multiselectable={selection.desktop || undefined}
        aria-busy={(fill.busy || clipboardBusy) || undefined}
        data-table-fill-expanded={((fill.keys.size > 1 || fill.columns.length > 1) && !fill.range?.dragging) || undefined}
        style={{
          width: properties.reduce(
            (sum, property) => sum + (widths[property.id] ?? widthFor(view, property)),
            44 + rowHandleWidth + (hasPropertyActions ? 40 : 0),
          ),
        }}
      >
        <colgroup>
          {hasRowActions && <col style={{ width: rowHandleWidth }} />}
          {properties.map((property) => (
            <col
              key={property.id}
              style={{ width: widths[property.id] ?? widthFor(view, property) }}
            />
          ))}
          {hasPropertyActions && <col style={{ width: 40 }} />}
          <col />
        </colgroup>
        {!grouped && <thead>{renderHeader()}</thead>}
        {groupProperty && sortedGroups.length ? (
          sortedGroups.map((group) => {
            const identity = groupIdentity(group.key);
            const expanded = !isCollapsed(group.key);
            const boundaryTransfer = groupBoundaryTransfer('first', group.key);
            const groupName = group.label;
            const cell = groupBucketCellValue(groupProperty, group);
            const initialCells = cell === undefined ? undefined : { [groupProperty.id]: cell };
            return (
              <tbody key={identity} className="qdb-table-group" data-group-key={group.key} aria-label={groupName}
                data-table-group-drop={rowDrop?.kind === 'group' && rowDrop.key === group.key &&
                  draggingRow.current?.scope === reorderScope || undefined}
                onDragOver={canChangeGroup ? (event) => {
                  if (event.defaultPrevented) return;
                  const moved = draggedPlacement();
                  if (!moved || !draggedPlacements().some((placement) => groupDropValue(placement, group) !== undefined)) {
                    if (rowDrop?.kind === 'group') setRowDrop(undefined);
                    return;
                  }
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (rowDrop?.kind !== 'group' || rowDrop.key !== group.key)
                    setRowDrop({ kind: 'group', key: group.key });
                } : undefined}
                onDrop={canChangeGroup ? (event) => {
                  const moved = draggedPlacement();
                  if (!moved || event.dataTransfer.getData(TABLE_ROW_DRAG) !== moved.key) return;
                  const changes = groupRowUpdates(draggedPlacements(), group);
                  if (!changes.length) return;
                  event.preventDefault();
                  const selected = draggingRow.current?.selected;
                  clearRowDrag();
                  if (!selected) {
                    onUpdate?.(moved.row, groupProperty, changes[0]!.value);
                    return;
                  }
                  const updates = changes.map(({ id, value }) => ({ id, cells: { [groupProperty.id]: value } }));
                  void writeTableCellChanges({ type: 'row.paste', requestId: crypto.randomUUID(), updates }).then((saved) => {
                    if (saved) selection.relocateRows(updates.map(({ id }) => id), group.key);
                  });
                } : undefined}>
                <tr className="qdb-group-row" {...(sidebarImport.receive || boundaryTransfer
                  ? rowDropProps(identity, () => undefined, 'after', sidebarEdgePosition('before', group.key), boundaryTransfer) : {})}>
                  <td colSpan={columnCount}>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() =>
                        setCollapsed((current) =>
                          expanded
                            ? [...current, identity]
                            : current.filter((value) => value !== identity),
                        )
                      }
                    >
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span title={groupName}>{groupName}</span>
                      <small>{group.rows.length}</small>
                    </button>
                  </td>
                </tr>
                {expanded && renderHeader(group.key)}
                {expanded && renderPlacements(group.placements)}
                {expanded && (!group.bucket || initialCells) && renderAddRow(initialCells, group.key)}
                {expanded && renderSummary(group.rows)}
              </tbody>
            );
          })
        ) : (
          <tbody>
            {renderPlacements(placements)}
            {renderAddRow()}
          </tbody>
        )}
        {!grouped && hasSummary && <tfoot>{renderSummary(summaryRows)}</tfoot>}
      </table>
    </div>
    </>
  );
}
