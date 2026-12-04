import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, MessageCircle, Minus, Plus } from 'lucide-react';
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
import type { DbBulkRowMutation } from '../../../../worker/src/lib/database-types';
import { canCommentOnProperty, supportsPropertyComments } from '../../../../worker/src/lib/database-property-comments';
import { aggregate, rowValue, valueText } from '../../lib/databaseView';
import {
  databaseGroupLabel,
  databaseGroupMultiMode,
  getGroupProperty,
  groupBucketCellValue,
  groupBuckets,
} from '../../lib/databaseGrouping';
import type { SubItemOutline } from '../../lib/databaseSubItems';
import { allowedCellAggregations } from '../../lib/databaseCells';
import { CellEditor, type CellChoice } from './CellValue';
import { useI18n } from '../../i18n';
import { TableColumnMenu, type TableColumnActions } from './TableColumnMenu';
import { TableBulkRowActions } from './TableBulkRowActions';
import { useTableRowSelection } from './useTableRowSelection';
import { useTableCellFill, type TableCellPosition as Position } from './useTableCellFill';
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

interface Props {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  selectableRows: DbRow[];
  selectionContext: string;
  summaryRows: DbRow[];
  outline?: SubItemOutline;
  properties: DbProperty[];
  conditionalColor?: DatabaseConditionalColorLookup;
  readOnly: boolean;
  choices: (property: DbProperty) => CellChoice[];
  propertyIcon: (type: string) => string;
  actions: (row: DbRow) => ReactNode;
  columnActions?: TableColumnActions;
  onOpenRow?: (row: DbRow) => void;
  propertyComments?: TablePropertyComments;
  rowDiscussions?: DatabaseRowDiscussions;
  onUpdate?: (row: DbRow, property: DbProperty, value: DbValue) => void;
  onBulkMutate?: (action: DbBulkRowMutation) => Promise<unknown>;
  onAdd?: (cells?: Record<string, DbValue>) => Promise<DbRow | undefined>;
  onProperty?: (property: DbProperty | 'new') => void;
  onAggregate?: (property: DbProperty, operation: DbViewAggregation | '') => void;
  onResize?: (property: DbProperty, width: number) => Promise<unknown>;
  onCreateOption?: (property: DbProperty, name: string) => Promise<DbOption>;
  onUpload?: (files: File[]) => Promise<string[]>;
}
interface RowPlacement {
  key: string;
  row: DbRow;
  groupKey?: string;
}
interface CellInteraction {
  position: Position;
  editing: boolean;
  seed?: string;
}
const derived = new Set([
  'formula',
  'rollup',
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
  data,
  view,
  rows: visible,
  selectableRows,
  selectionContext,
  summaryRows,
  outline,
  properties,
  conditionalColor,
  readOnly,
  choices,
  propertyIcon,
  actions,
  columnActions,
  onOpenRow,
  propertyComments,
  rowDiscussions,
  onUpdate,
  onBulkMutate,
  onAdd,
  onProperty,
  onAggregate,
  onResize,
  onCreateOption,
  onUpload,
}: Props) {
  const { t, locale } = useI18n();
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
  const [bulkEditRequest, setBulkEditRequest] = useState<string>();
  const [bulkDeleteRequest, setBulkDeleteRequest] = useState<string>();
  const [hoveredCell, setHoveredCell] = useState<Position>();
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title');
  const groupProperty = getGroupProperty(data, view);
  const groupSettings = view.groupSettings?.propertyId === groupProperty?.id
    ? view.groupSettings ?? undefined
    : undefined;
  const scope = JSON.stringify([view.id, groupProperty?.id, groupSettings?.mode ?? 'exact']);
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
  const placements = grouped
    ? sortedGroups.flatMap((group) => (isCollapsed(group.key) ? [] : group.placements))
    : visible.map((row) => place(row));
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
  const selection = useTableRowSelection(`${scope}:${selectionContext}`, canBulkMutate, selectionCandidates, placements);
  const selectedRows = selection.ids.size ? data.rows.filter(({ id }) => selection.ids.has(id)) : [];
  const fill = useTableCellFill(JSON.stringify([scope, selectionContext, view.sorts]),
    selection.enabled && !selectedRows.length, placements, properties, onBulkMutate);
  const placementIndexes = new Map(placements.map(({ key }, index) => [key, index]));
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
  const frozenIndex = properties.findIndex((property) => property.id === view.frozenThrough);
  const offsets = [0];
  for (const property of properties)
    offsets.push(offsets[offsets.length - 1] + columnWidth(property));
  const canFreeze = (index: number, width: number) => offsets[index + 1] + 100 <= width;
  const sticky = (index: number): CSSProperties | undefined =>
    index <= frozenIndex && canFreeze(frozenIndex, scrollWidth)
      ? { left: offsets[index] }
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
  const add = async (initialCells?: Record<string, DbValue>, groupKey?: string) => {
    if (!onAdd || addingLock.current) return;
    addingLock.current = true;
    setAdding(true);
    const previousInteraction = currentInteraction.current;
    try {
      const row = await onAdd(initialCells);
      if (row && currentInteraction.current === previousInteraction)
        setNewRow({ id: row.id, scope, groupKey });
    } finally {
      addingLock.current = false;
      setAdding(false);
    }
  };
  const hasRowActions = !readOnly || !!rowDiscussions?.canComment;
  const columnCount = properties.length + (hasRowActions ? 2 : 1);
  const hasSummary = properties.some((property) => view.aggregations?.[property.id]);
  const handleTableKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!selection.enabled || event.nativeEvent.isComposing || event.defaultPrevented || currentInteraction.current?.editing) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest('input,textarea,select,[contenteditable=true],dialog,[popover]')) return;
    const modifier = event.metaKey || event.ctrlKey;
    const position = currentInteraction.current?.position;
    const property = position && properties.find(({ id }) => id === position.propertyId);
    if (fill.range && event.key === 'Escape') {
      fill.clear();
      event.preventDefault();
      event.stopPropagation();
    } else if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd' && fill.duplicate()) {
      event.preventDefault();
      event.stopPropagation();
    } else if (position && property && fill.canFill(property) && !fill.range?.dragging && event.shiftKey && !modifier &&
        !event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      event.stopPropagation();
      const end = fill.extend(position, event.key === 'ArrowUp' ? -1 : 1);
      if (end) cellElement({ placementKey: end, propertyId: position.propertyId })?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
    <tr className="qdb-property-row">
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
      {hasRowActions && (
        <th className="qdb-action-column">
          {!readOnly && onProperty && (
            <button
              type="button"
              className="qdb-add-property"
              aria-label={t('dbx.addProperty')}
              onClick={() => onProperty('new')}
            >
              <Plus size={16} />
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
      data-table-placement-key={selection.enabled ? key : undefined}
      data-table-row-selected={selected || undefined}
      aria-selected={selection.enabled ? selected : undefined}
      data-conditional-color={colors?.row}
      data-subitem-depth={outline?.entries.get(row.id)?.depth}
      onContextMenu={rowDiscussions?.canComment ? openRowDiscussionMenu : undefined}
    >
      {properties.map((property, columnIndex) => {
        const position = { placementKey: key, propertyId: property.id },
          active = same(activeInteraction?.position, position),
          editing = active && activeInteraction?.editing,
          editable = !readOnly && !derived.has(property.type),
          title = property.type === 'title';
        const inFillRange = fill.range?.source.propertyId === property.id && fill.keys.has(key);
        const fillHandle = fill.canFill(property) && !activeInteraction?.editing &&
          (active || same(hoveredCell, position));
        const statusDisplay = property.type === 'status' ? view.statusDisplay?.[property.id] : undefined;
        const statusCheckbox = statusDisplay === 'checkbox';
        const value = rowValue(data, row, property);
        const entry = title ? outline?.entries.get(row.id) : undefined;
        const expandable = !!entry?.childCount;
        const expanded = !outline?.collapsed.has(row.id);
        const name = String(row.cells[property.id] ?? '') || t('common.untitled');
        const propertyColor = colors?.properties.has(property.id);
        const color = propertyColor ? colors?.properties.get(property.id) : colors?.row;
        const commentCount = propertyComments?.counts.get(row.id)?.get(property.id) ?? 0;
        const canOpenComment = !!propertyComments && !editing && supportsPropertyComments(property, 'table') &&
          ((commentCount > 0 && !!row.pageId) || (propertyComments.canComment && canCommentOnProperty(row, property, 'table')));
        const shortcuts = [
          selection.enabled && 'Shift+Space',
          fill.canFill(property) && 'Shift+ArrowUp Shift+ArrowDown Control+D Meta+D',
          expandable && 'Alt+ArrowRight Alt+ArrowLeft',
          statusCheckbox && editable && 'Space Enter F2 Alt+ArrowDown',
          canOpenComment && 'Control+Shift+M Meta+Shift+M',
        ].filter(Boolean).join(' ') || undefined;
        return (
          <td
            key={property.id}
            role="gridcell"
            data-property-id={property.id}
            data-table-fill-range={inFillRange || undefined}
            data-conditional-color={color}
            data-conditional-color-scope={color ? (propertyColor ? 'property' : 'row') : undefined}
            tabIndex={
              active || (!activeInteraction && key === placements[0]?.key && columnIndex === 0) ? 0 : -1
            }
            aria-selected={active || inFillRange}
            aria-readonly={!editable}
            aria-label={`${property.name}: ${valueText(data, property, value) || t('dbx.cell.empty')}`}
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
              if ((event.target as HTMLElement).closest('[data-row-discussion-marker],[data-select-table-row]')) return;
              if (!active && !same(currentInteraction.current?.position, position))
                setCellInteraction({ position, editing: false });
            }}
            onPointerEnter={fill.canFill(property) ? (event) => {
              if (event.pointerType === 'mouse') setHoveredCell(position);
            } : undefined}
            onPointerLeave={fill.canFill(property) ? () => {
              setHoveredCell((current) => same(current, position) ? undefined : current);
            } : undefined}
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
                (event.target as HTMLElement).closest('.qdb-open-row,.qdb-subitem-toggle,[data-table-property-comment],[data-row-discussion-marker],[data-select-table-row],a[href]')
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
                if (expanded !== (event.key === 'ArrowRight')) outline?.toggle(row.id);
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
                  onToggle={() => outline.toggle(row.id)}
                />
              )}
              {title && onOpenRow && (
                <button
                  type="button"
                  className="qdb-open-row"
                  aria-label={t('dbx.openRow', { name })}
                  onClick={(event) => {
                    event.stopPropagation();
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
                statusDisplay={statusDisplay}
                readOnly={!editable}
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
                onUpload={onUpload}
                onCreateOption={
                  onCreateOption ? (name) => onCreateOption(property, name) : undefined
                }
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
      {hasRowActions && <td className="qdb-action-column">{actions(row)}</td>}
      <td className="qdb-table-spacer" />
    </tr>;
  };
  const renderAddRow = (initialCells?: Record<string, DbValue>, groupKey?: string) =>
    !readOnly &&
    onAdd && (
      <tr className="qdb-new-row">
        <td colSpan={columnCount}>
          <button
            type="button"
            className="qdb-add-row"
            disabled={adding}
            onClick={() => void add(initialCells, groupKey)}
          >
            <Plus size={15} />
            {t('dbx.newRow')}
          </button>
        </td>
      </tr>
    );
  const renderSummary = (sectionRows: DbRow[]) =>
    hasSummary && (
      <tr className="qdb-summary-row">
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
        {hasRowActions && <td className="qdb-action-column" />}
        <td className="qdb-table-spacer" />
      </tr>
    );
  const visibleGroupCount = sortedGroups.filter(({ key }) => !isCollapsed(key)).length;
  const rowCount = grouped && sortedGroups.length
    ? placements.length +
      sortedGroups.length +
      visibleGroupCount * (1 + Number(!!onAdd && !readOnly) + Number(hasSummary))
    : placements.length + 1 + Number(!!onAdd && !readOnly) + Number(grouped || hasSummary);
  return (
    <>
    {selection.enabled && onBulkMutate && (
      <TableBulkRowActions data={data} rows={selectedRows} properties={properties} choices={choices}
        canDuplicate={selection.explicitOnly} onMutate={onBulkMutate} onClear={selection.clear}
        onUpload={onUpload} onCreateOption={onCreateOption}
        editRequest={bulkEditRequest} deleteRequest={bulkDeleteRequest} />
    )}
    {fill.error && <p role="alert" className="qdb-table-fill-error">{fill.error.message || t('dbx.saveFailed')}</p>}
    <div ref={scroller} className="qdb-table-scroll" onKeyDownCapture={handleTableKeys}>
      <table
        ref={grid}
        className={`qdb-table${selection.enabled ? ' qdb-table-selectable' : ''}${selection.ids.size ? ' qdb-table-has-selection' : ''}`}
        role="grid"
        aria-label={data.title || t('dbx.layout.table')}
        aria-rowcount={rowCount}
        aria-colcount={properties.length}
        aria-multiselectable={selection.enabled || undefined}
        aria-busy={fill.busy || undefined}
        data-table-fill-expanded={(fill.keys.size > 1 && !fill.range?.dragging) || undefined}
        style={{
          width: properties.reduce(
            (sum, property) => sum + (widths[property.id] ?? widthFor(view, property)),
            hasRowActions ? 84 : 44,
          ),
        }}
      >
        <colgroup>
          {properties.map((property) => (
            <col
              key={property.id}
              style={{ width: widths[property.id] ?? widthFor(view, property) }}
            />
          ))}
          {hasRowActions && <col style={{ width: 40 }} />}
          <col />
        </colgroup>
        {(!grouped || !sortedGroups.length) && <thead>{renderHeader()}</thead>}
        {groupProperty && sortedGroups.length ? (
          sortedGroups.map((group) => {
            const identity = groupIdentity(group.key);
            const expanded = !isCollapsed(group.key);
            const groupName = group.label;
            const cell = groupBucketCellValue(groupProperty, group);
            const initialCells = cell === undefined ? undefined : { [groupProperty.id]: cell };
            return (
              <tbody key={identity} className="qdb-table-group" data-group-key={group.key} aria-label={groupName}>
                <tr className="qdb-group-row">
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
                {expanded && group.placements.map(renderRow)}
                {expanded && (!group.bucket || initialCells) && renderAddRow(initialCells, group.key)}
                {expanded && renderSummary(group.rows)}
              </tbody>
            );
          })
        ) : (
          <tbody>
            {grouped && (
              <tr>
                <td colSpan={columnCount} className="qdb-empty">{t('dbx.group.noneVisible')}</td>
              </tr>
            )}
            {placements.map(renderRow)}
            {renderAddRow()}
          </tbody>
        )}
        {!grouped && hasSummary && <tfoot>{renderSummary(summaryRows)}</tfoot>}
      </table>
    </div>
    </>
  );
}
