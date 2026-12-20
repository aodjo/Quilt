import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ChevronLeft, ChevronRight, List, MoveRight } from 'lucide-react';
import type { DbData, DbProperty, DbRow, DbValue, DbView, DbViewAggregation } from '../../lib/api';
import { rowValue, viewDateProperty } from '../../lib/databaseView';
import { SIDEBAR_DOCUMENT_DRAG } from '../../lib/databaseRowSidebarDrag';
import type { DatabaseConditionalColorLookup } from '../../lib/databaseConditionalColor';
import type { SubItemOutline } from '../../lib/databaseSubItems';
import {
  databaseGroupLabel,
  groupBucketCellValue,
  linearDatabaseGroups,
  type GroupBucket,
} from '../../lib/databaseGrouping';
import { splitDatabaseDate } from '../../../../worker/src/lib/database-date';
import { canImportIntoDatabaseGroup } from '../../../../worker/src/lib/database-grouping';
import type { LibraryDatabaseDropPosition } from '../../../../worker/src/lib/library-move-types';
import { timelineColumns, timelineColumnWidth } from '../../../../worker/src/lib/database-timeline';
import { DEFAULT_TIMELINE_SCALE, TIMELINE_SCALES, type DbTimelineScale as Scale } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import {
  TimelineGroupHeader,
  TimelineTable,
  timelineRowInsertSide,
  type TimelineDrop,
  type TimelineLine,
  type TimelinePlacement,
  type TimelineRow,
} from './TimelineTable';
import { TimelineDependencyEdges } from './TimelineDependencyEdges';
import { TimelineTrack } from './TimelineTrack';
import { DatabaseUnscheduledPicker } from './DatabaseUnscheduledPicker';
import { useTimelineDependencies, type DependencyChange } from './useTimelineDependencies';
import type { DatabaseRowDiscussions } from './rowDiscussions';
import { useSidebarDocumentImport, type SidebarDocumentTarget } from './useSidebarDocumentImport';
import { useDatabasePeekOrder, type DatabasePeekOrder } from './useDatabasePeekOrder';
import './timeline.css';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const QUARTER_HOUR = HOUR / 4;
const ROW_HEIGHT = 38;
const BAR_TOP = 5;
const BAR_HEIGHT = 27;
const MIN_BAR_WIDTH = 16;
const PICKER_START_OFFSET = 190;
type EditMode = 'start' | 'end' | 'move';
type TimelineDocumentDrop = { surface: 'chart'; key: string } | { surface: 'table'; target: TimelinePlacement };

const INITIAL_SCHEDULE_DAYS = { week: 1, biweek: 3, month: 5, quarter: 14, year: 28, fiveYears: 140 };

const placementKey = (rowId: string, groupKey?: string) => JSON.stringify([rowId, groupKey ?? null]);

// The axis uses local calendar coordinates, so every calendar day has the same width.
function localCoordinate(date: Date) {
  return date.getTime() - date.getTimezoneOffset() * 60000;
}

function sourceCoordinate(value: string) {
  return value.length === 10 ? Date.parse(value) : localCoordinate(new Date(value));
}

function shiftDate(value: string, delta: number) {
  const timed = value.length !== 10;
  const base = Date.parse(timed ? `${value.slice(0, 16)}:00Z` : value);
  const shifted = new Date(base + delta);
  if (shifted.getUTCFullYear() < 0 || shifted.getUTCFullYear() > 9999) return value;
  const iso = shifted.toISOString();
  return timed ? `${iso.slice(0, 16)}${value.slice(16)}` : iso.slice(0, 10);
}

function changeDates(start: string, end: string, mode: EditMode, delta: number) {
  if (!delta) return { start, end };
  const nextStart = mode === 'end' ? start : shiftDate(start, delta);
  const originalEnd = end || (mode === 'move' ? '' : start);
  const nextEnd = mode === 'start' || !originalEnd ? originalEnd : shiftDate(originalEnd, delta);
  if (nextEnd && Date.parse(nextEnd) < Date.parse(nextStart)) return { start, end };
  return { start: nextStart, end: nextEnd };
}

const ZOOM_PIXELS_PER_DAY = {
  hours: 7000, day: 1250, week: 180, biweek: 80, month: 40, quarter: 12, year: 5, fiveYears: 1,
};
const AXIS_BUFFER = 4200;

function timelineWindow(anchor: number, scale: Scale) {
  const pixelsPerDay = ZOOM_PIXELS_PER_DAY[scale];
  const radius = (AXIS_BUFFER / pixelsPerDay) * DAY;
  const limit = anchor + radius;
  const date = new Date(anchor - radius);
  const ticks: number[] = [];
  if (scale === 'quarter' || scale === 'year' || scale === 'fiveYears') {
    date.setUTCDate(1);
    date.setUTCHours(0, 0, 0, 0);
    if (scale === 'fiveYears') date.setUTCMonth(0);
    while (date.getTime() < limit) {
      ticks.push(date.getTime());
      date.setUTCMonth(date.getUTCMonth() + (scale === 'fiveYears' ? 12 : 1));
    }
    ticks.push(date.getTime());
  } else {
    const step = scale === 'hours' ? QUARTER_HOUR : scale === 'day' ? HOUR : DAY;
    let time = Math.floor(date.getTime() / step) * step;
    while (time < limit) {
      ticks.push(time);
      time += step;
    }
    ticks.push(time);
  }
  return ticks;
}

function initialScheduleRange(scale: Scale, position: number, first: number, last: number) {
  if (scale === 'hours' || scale === 'day') {
    const duration = scale === 'hours' ? HOUR : 3 * HOUR;
    const start = Math.floor(Math.min(last - duration, position) / QUARTER_HOUR) * QUARTER_HOUR;
    return {
      start: new Date(start).toISOString().slice(0, 16),
      end: new Date(start + duration).toISOString().slice(0, 16),
    };
  }
  const days = INITIAL_SCHEDULE_DAYS[scale];
  const firstDay = Math.floor(first / DAY);
  const lastStartDay = Math.floor((last - 1) / DAY) - days + 1;
  const start = Math.max(firstDay, Math.min(lastStartDay, Math.floor(position / DAY)));
  return {
    start: new Date(start * DAY).toISOString().slice(0, 10),
    end: days > 1 ? new Date((start + days - 1) * DAY).toISOString().slice(0, 10) : '',
  };
}

interface Props {
  databaseId?: string;
  sidebarDocumentTarget?: SidebarDocumentTarget;
  data: DbData;
  view: DbView;
  rows: DbRow[];
  peekOrder?: RefObject<DatabasePeekOrder | undefined>;
  summaryRows: DbRow[];
  outline?: SubItemOutline;
  actions?: (row: DbRow) => ReactNode;
  discussionActions?: (row: DbRow) => ReactNode;
  rowDiscussions?: DatabaseRowDiscussions;
  rowTitle: (row: DbRow) => string;
  renderCell: (row: DbRow, property: DbProperty) => ReactNode;
  conditionalColor?: DatabaseConditionalColorLookup;
  onOpenRow?: (row: DbRow) => void;
  onAddInGroup?: (cells: Record<string, DbValue>) => void;
  onUpdate?: (row: DbRow, cells: Record<string, DbValue>) => void;
  onScheduleRow?: (row: DbRow, cells: Record<string, DbValue>) => Promise<unknown>;
  onTableVisibility?: (visible: boolean) => void;
  onScaleChange?: (scale: Scale) => Promise<unknown>;
  onMoveRow?: (rowId: string, beforeId: string | null) => void;
  onMoveColumn?: (propertyId: string, targetId: string, side: 'before' | 'after') => void;
  onAggregate?: (propertyId: string, operation: DbViewAggregation | '') => void;
  onDependencyChange?: DependencyChange;
}

export function TimelineGrid({
  databaseId,
  sidebarDocumentTarget,
  data,
  view,
  rows,
  peekOrder,
  summaryRows,
  outline,
  actions,
  discussionActions,
  rowDiscussions,
  rowTitle,
  renderCell,
  conditionalColor,
  onOpenRow,
  onAddInGroup,
  onUpdate,
  onScheduleRow,
  onTableVisibility,
  onScaleChange,
  onMoveRow,
  onMoveColumn,
  onAggregate,
  onDependencyChange,
}: Props) {
  const { t, locale } = useI18n();
  const [peekFromTimeline, setPeekFromTimeline] = useState(false);
  const preferredSection = useRef<string>(undefined);
  const [axisAnchor, setAxisAnchor] = useState(() => localCoordinate(new Date()));
  const [scaleOverride, setScaleOverride] = useState<{ viewId: string; value: Scale; saving: boolean }>();
  const currentScaleOverride = scaleOverride?.viewId === view.id ? scaleOverride : undefined;
  const scale = currentScaleOverride?.value ?? view.timelineScale ?? DEFAULT_TIMELINE_SCALE;
  const [localTableVisibility, setLocalTableVisibility] = useState<boolean>();
  const [extraRows, setExtraRows] = useState({ limit: 0, extra: 0 });
  const [collapsedGroups, setCollapsedGroups] = useState<{ scope: string; keys: Set<string> }>();
  const [dropTarget, setDropTarget] = useState<TimelineDrop>();
  const [documentDrop, setDocumentDrop] = useState<TimelineDocumentDrop>();
  const chartDocumentDrop = documentDrop?.surface === 'chart' ? documentDrop.key : undefined;
  const tableDocumentDrop = documentDrop?.surface === 'table' ? documentDrop.target : undefined;
  const sidebarImport = useSidebarDocumentImport(databaseId, view.id, sidebarDocumentTarget);
  const canReceiveDocument = !!sidebarImport.receive;
  useEffect(() => {
    if (!canReceiveDocument) return;
    const clear = () => setDocumentDrop(undefined);
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [canReceiveDocument]);
  const [activePlacementId, setActivePlacementId] = useState<string>();
  const [schedulingRows, setSchedulingRows] = useState<Set<string>>(() => new Set());
  const [scheduleError, setScheduleError] = useState('');
  const [viewport, setViewport] = useState<{ left: number; right: number; width: number }>();
  const [draft, setDraft] = useState<{ placementId: string; start: string; end: string }>();
  const scroll = useRef<HTMLDivElement>(null);
  const chart = useRef<HTMLDivElement>(null);
  const centerTime = useRef(axisAnchor);
  const requestedCenter = useRef<number>(undefined);
  const measuredWindow = useRef<{ first: number; last: number; visibleWidth: number }>(undefined);
  const canEditDependencies = !!data.dependencies && !!onDependencyChange;
  const dependency = useTimelineDependencies(
    chart,
    canEditDependencies ? onDependencyChange : undefined,
    t('dbx.saveFailed'),
  );
  const pointer = useRef<{
    placementId: string;
    mode: EditMode | 'reorder';
    x: number;
    y: number;
    id: number;
    direction?: 'horizontal' | 'vertical';
  }>(null);
  const suppressedPlacement = useRef<string | undefined>(undefined);
  const startProperty = viewDateProperty(data, view);
  const endProperty = data.schema.properties.find(
    (property) => property.id === view.timelineEndProperty && property.id !== startProperty?.id,
  );
  const ticks = timelineWindow(axisAnchor, scale);
  const first = ticks[0];
  const last = ticks[ticks.length - 1];
  const percentage = (time: number) => ((time - first) / (last - first)) * 100;
  const today = localCoordinate(new Date());
  const gridLines = ticks.slice(1, -1).map((tick) => ({
    position: percentage(tick),
    color: 'var(--border-color)',
  }));
  if (today >= first && today < last)
    gridLines.push({ position: percentage(today), color: 'var(--accent)' });
  const trackGrid = gridLines
    .sort((a, b) => a.position - b.position)
    .map(
      ({ position, color }) =>
        `transparent ${position}%, ${color} ${position}%, ${color} calc(${position}% + 1px), transparent calc(${position}% + 1px)`,
    )
    .join(', ');
  const tickFormat = new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    ...(scale === 'hours' || scale === 'day'
      ? { hour: 'numeric', ...(scale === 'hours' && { minute: '2-digit' }) }
      : scale === 'fiveYears'
        ? { year: 'numeric' }
        : scale === 'quarter' || scale === 'year'
          ? { month: 'short' }
          : { day: 'numeric', ...(scale === 'week' && { weekday: 'short' }) }),
  });
  const dateFormat = new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const positions = rows.map((row) => {
    const [start, rangeEnd] = splitDatabaseDate(
      startProperty && rowValue(data, row, startProperty),
    );
    const [separateEnd] = splitDatabaseDate(endProperty && rowValue(data, row, endProperty));
    const end = endProperty ? separateEnd : rangeEnd;
    const from = sourceCoordinate(start);
    const until = end ? sourceCoordinate(end) : from;
    const complete = Number.isFinite(from) && Number.isFinite(until) && until >= from;
    return {
      row,
      start,
      end,
      from,
      until: complete ? Math.max(from + 1, until + ((end || start).length === 10 ? DAY : 0)) : NaN,
    };
  });
  const dateCells = (row: DbRow, next: { start: string; end: string }, start: string, end: string) => {
    if (!startProperty || (next.start === start && next.end === end)) return;
    if (!endProperty) return { [startProperty.id]: next.end ? `${next.start}/${next.end}` : next.start };
    const retainRange = (property: typeof startProperty, oldStart: string, newStart: string) => {
      if (!property || !oldStart) return newStart;
      const [, oldEnd] = splitDatabaseDate(rowValue(data, row, property));
      if (!oldEnd) return newStart;
      const shiftedEnd = shiftDate(oldEnd, Date.parse(newStart) - Date.parse(oldStart));
      return `${newStart}/${shiftedEnd}`;
    };
    return {
      ...(next.start !== start && {
        [startProperty.id]: retainRange(startProperty, start, next.start),
      }),
      ...(next.end !== end && { [endProperty.id]: next.end ? retainRange(endProperty, end, next.end) : null }),
    };
  };
  const update = (row: DbRow, next: { start: string; end: string }, start: string, end: string) => {
    const cells = onUpdate && dateCells(row, next, start, end);
    if (cells) onUpdate(row, cells);
  };
  const editableStart = !!onUpdate && startProperty?.type === 'date';
  const editableEnd = !!onUpdate && (endProperty ? endProperty.type === 'date' : editableStart);
  const editableMove = editableStart && (!endProperty || editableEnd);
  const schema = new Map(data.schema.properties.map((property) => [property.id, property]));
  const columns = timelineColumns(data.schema.properties, view.timelineColumns).flatMap(
    (column) => {
      const property = schema.get(column.propertyId);
      return column.visible && property ? [{ ...column, property }] : [];
    },
  );
  const showRows =
    columns.length > 0 && (localTableVisibility ?? view.timelineTableVisible ?? true);
  const titleProperty = data.schema.properties.find(({ type }) => type === 'title');
  const hierarchyColumn = (outline || actions) && titleProperty
    ? [{ property: titleProperty, propertyId: titleProperty.id, width: 200, visible: true }]
    : [];
  const tableColumns = showRows ? columns : hierarchyColumn;
  const showTable = tableColumns.length > 0;
  const tableWidth = tableColumns.reduce(
    (width, column) => width + timelineColumnWidth(column, column.property.type),
    0,
  );
  const available = showTable ? positions : positions.filter(({ until }) => Number.isFinite(until));
  const positionById = new Map(available.map((position) => [position.row.id, position]));
  const grouping = useMemo(
    () => linearDatabaseGroups(data, view, summaryRows, {
      label: (property, value, member) => databaseGroupLabel(data, property, value, t, locale, member),
      locale,
      rowForGroup: outline
        ? (row) => outline.entries.get(outline.entries.get(row.id)?.rootId ?? row.id)?.row ?? row
        : undefined,
    }),
    [data, view, summaryRows, locale, outline, t],
  );
  const groupScope = `${view.id}:${grouping?.property.id ?? ''}`;
  const groupsByKey = new Map<string, GroupBucket>();
  const writableGroups = new Map<string, GroupBucket>();
  const summaryRowIds = new Set<string>();
  const expandedRowIds = new Set<string>();
  const loadedRowIds = new Set<string>();
  const limit = view.timelineLoadLimit ?? 100;
  let remainingSlots = limit + (extraRows.limit === limit ? extraRows.extra : 0);
  const lines: TimelineLine[] = [];
  if (grouping) {
    for (const group of grouping.groups) {
      groupsByKey.set(group.key, group);
      const expanded =
        collapsedGroups?.scope !== groupScope || !collapsedGroups.keys.has(group.key);
      const value = groupBucketCellValue(grouping.property, group);
      if (value !== undefined) writableGroups.set(group.key, group);
      const toggle = () => {
        const predecessor = dependency.draft?.predecessor;
        if (
          expanded && predecessor &&
          predecessor.placementId === placementKey(predecessor.rowId, group.key)
        )
          dependency.cancel();
        setCollapsedGroups((current) => {
          const keys = new Set(current?.scope === groupScope ? current.keys : []);
          if (keys.has(group.key)) keys.delete(group.key);
          else keys.add(group.key);
          return { scope: groupScope, keys };
        });
      };
      lines.push({
        kind: 'group',
        group: {
          key: group.key,
          label: group.label,
          count: group.count,
          expanded,
          toggle,
          add: onAddInGroup && value !== undefined
            ? () => {
                if (!expanded) toggle();
                onAddInGroup({ [grouping.property.id]: value });
              }
            : undefined,
        },
      });
      for (const row of group.rows) {
        summaryRowIds.add(row.id);
        if (!expanded || !positionById.has(row.id)) continue;
        expandedRowIds.add(row.id);
        if (!loadedRowIds.has(row.id)) {
          if (remainingSlots <= 0) continue;
          loadedRowIds.add(row.id);
          remainingSlots--;
        }
        lines.push({
          kind: 'row',
          row,
          groupKey: group.key,
          placementId: placementKey(row.id, group.key),
        });
      }
    }
  } else {
    for (const { row } of available.slice(0, remainingSlots))
      lines.push({ kind: 'row', row, placementId: placementKey(row.id) });
  }
  const displayedPlacements = lines.filter((line): line is TimelineRow => line.kind === 'row');
  const peekSections = new Map<string, DbRow[]>();
  if (peekFromTimeline) {
    for (const { row, groupKey } of displayedPlacements) {
      const id = groupKey ?? 'timeline';
      const section = peekSections.get(id);
      if (section) section.push(row);
      else peekSections.set(id, [row]);
    }
  }
  useDatabasePeekOrder(peekOrder, {
    preferredSection,
    sections: [...peekSections].map(([id, rows]) => ({ id, rows })),
  });
  const openTimelinePlacement = ({ row, groupKey }: Pick<TimelineRow, 'row' | 'groupKey'>) => {
    preferredSection.current = groupKey;
    setPeekFromTimeline(true);
    onOpenRow?.(row);
  };
  const openUndatedRow = (row: DbRow) => {
    setPeekFromTimeline(false);
    onOpenRow?.(row);
  };
  const displayedCount = grouping ? loadedRowIds.size : displayedPlacements.length;
  const expandedRowCount = grouping ? expandedRowIds.size : available.length;
  const byPlacement = new Map(displayedPlacements.map((line) => [line.placementId, line]));
  const clearDocumentDrop = (surface: TimelineDocumentDrop['surface']) => {
    setDocumentDrop((current) => current?.surface === surface ? undefined : current);
  };
  const leaveDocumentDrop = (event: DragEvent<HTMLDivElement>, surface: TimelineDocumentDrop['surface']) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
      clearDocumentDrop(surface);
  };
  const receiveSidebarDocument = (event: DragEvent<HTMLDivElement>, surface: TimelineDocumentDrop['surface']) => {
    const { receive } = sidebarImport;
    if (!receive || !startProperty || !event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return;

    const target = event.target instanceof Element ? event.target : undefined;
    const tableRow = surface === 'table' ? target?.closest<HTMLElement>('.qdb-timeline-table-row[data-placement-id]') : undefined;
    const chartTarget = surface === 'chart' && target instanceof HTMLElement ? target : undefined;
    const track = chartTarget?.classList.contains('qdb-timeline-track') ? chartTarget
      : chartTarget?.closest('.qdb-timeline-bar')?.closest<HTMLElement>('.qdb-timeline-track');
    const isBlankGroup = chartTarget?.classList.contains('qdb-timeline-group');
    const placementId = tableRow?.dataset.placementId ?? track?.parentElement?.dataset.placementId;
    const placement = placementId ? byPlacement.get(placementId) : undefined;
    const groupKey = isBlankGroup ? chartTarget?.dataset.groupKey : placement?.groupKey;
    const group = groupKey === undefined ? undefined : writableGroups.get(groupKey);
    const property = grouping?.property;
    if ((!placement && !isBlankGroup) || (property && (!group || !canImportIntoDatabaseGroup(property) ||
      ((property.id === startProperty.id || property.id === endProperty?.id) && group.value !== null)))) {
      clearDocumentDrop(surface);
      return;
    }

    const side = tableRow ? timelineRowInsertSide(tableRow, event.clientY) : 'after';
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    if (event.type === 'dragover') {
      if (tableRow && placement) {
        if (tableDocumentDrop?.placementId !== placement.placementId || tableDocumentDrop.side !== side)
          setDocumentDrop({ surface: 'table', target: { placementId: placement.placementId, side } });
      } else {
        const key = placement?.placementId ?? `group:${groupKey}`;
        if (chartDocumentDrop !== key) setDocumentDrop({ surface: 'chart', key });
      }
      return;
    }
    clearDocumentDrop(surface);
    const pageId = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
    if (!pageId) return;
    const position: LibraryDatabaseDropPosition = {
      ...(placement ? { position: side, rowId: placement.row.id } : { position: 'last' }),
      ...(property && group && { group: { key: group.key, propertyId: property.id } }),
    };
    void receive(pageId, position);
  };
  const groupPropertyId = grouping?.property.id;
  const canReclassify =
    !!onUpdate && !!grouping && grouping.groups.length > 1 && writableGroups.size > 0 &&
    groupPropertyId !== startProperty?.id && groupPropertyId !== endProperty?.id;
  const isGroupRoot = (line: TimelineRow) => !outline?.entries.get(line.row.id)?.depth;
  const canDragRow = (placementId: string) => {
    const from = byPlacement.get(placementId);
    return !!from && (!!onMoveRow || (canReclassify && isGroupRoot(from)));
  };
  const canPlaceGroup = (placementId: string, key: string) => {
    const from = byPlacement.get(placementId);
    return canReclassify && !!from && isGroupRoot(from) && from.groupKey !== undefined &&
      from.groupKey !== key && writableGroups.has(key);
  };
  const canReorderBetween = (from: TimelineRow, to: TimelineRow) => {
    if (!onMoveRow || from.row.id === to.row.id || from.groupKey !== to.groupKey) return false;
    return !outline || from.row.parentRowId === to.row.parentRowId;
  };
  const canPlaceRow = (placementId: string, targetId: string) => {
    const from = byPlacement.get(placementId);
    const to = byPlacement.get(targetId);
    return !!from && !!to && (
      canReorderBetween(from, to) ||
      (to.groupKey !== undefined && canPlaceGroup(placementId, to.groupKey))
    );
  };
  const dropRow = (placementId: string, target: TimelineDrop) => {
    const from = byPlacement.get(placementId);
    if (!from) return;
    const to = 'placementId' in target ? byPlacement.get(target.placementId) : undefined;
    const groupKey = 'groupKey' in target ? target.groupKey : to?.groupKey;
    if (groupKey !== undefined && canPlaceGroup(placementId, groupKey) && grouping) {
      const group = writableGroups.get(groupKey);
      const source = from.groupKey !== undefined ? groupsByKey.get(from.groupKey) : undefined;
      if (group && source) {
        const { row } = from;
        const property = grouping.property;
        const value = groupBucketCellValue(property, group, rowValue(data, row, property), source);
        if (value !== undefined) onUpdate?.(row, { [property.id]: value });
      }
      return;
    }
    if (!('placementId' in target) || !to || !onMoveRow || !canReorderBetween(from, to)) return;
    const remaining = rows.filter((row) =>
      row.id !== from.row.id && (!outline || row.parentRowId === from.row.parentRowId));
    const index = remaining.findIndex((row) => row.id === to.row.id);
    if (index < 0) return;
    onMoveRow(from.row.id, remaining[index + (target.side === 'after' ? 1 : 0)]?.id ?? null);
  };
  const moveAdjacentRow = (placementId: string, previous: boolean) => {
    const index = displayedPlacements.findIndex((line) => line.placementId === placementId);
    if (index < 0) return;
    const from = displayedPlacements[index];
    const candidates = previous
      ? displayedPlacements.slice(0, index).reverse()
      : displayedPlacements.slice(index + 1);
    const adjacent = candidates.find((candidate) => canReorderBetween(from, candidate));
    if (adjacent)
      dropRow(placementId, {
        placementId: adjacent.placementId,
        side: previous ? 'before' : 'after',
      });
  };
  const minWidth = Math.round(((last - first) / DAY) * ZOOM_PIXELS_PER_DAY[scale]);
  const focusTime = (time: number) => {
    const container = scroll.current;
    if (container && viewport && time > first && time < last) {
      const offset = ((time - first) / (last - first)) * viewport.width;
      const visibleWidth = viewport.right - viewport.left;
      if (offset >= visibleWidth / 2 && offset <= viewport.width - visibleWidth / 2) {
        container.scrollLeft = offset - visibleWidth / 2;
        return;
      }
    }
    requestedCenter.current = time;
    setAxisAnchor(time);
  };
  const moveViewport = (direction: number) => {
    const container = scroll.current;
    if (!container) return;
    const tableWidth = container.querySelector('.qdb-timeline-table')?.clientWidth ?? 0;
    const visibleWidth = container.clientWidth - tableWidth;
    container.scrollLeft += direction * (visibleWidth / 2);
  };
  useLayoutEffect(() => {
    const container = scroll.current;
    const axis = container?.querySelector('.qdb-timeline-axis');
    const table = container?.querySelector('.qdb-timeline-table');
    if (!container || !axis) return;
    const measure = () => {
      const width = axis.clientWidth;
      const visibleWidth = Math.min(width, Math.max(0, container.clientWidth - (table?.clientWidth ?? 0)));
      if (!width || !visibleWidth) return;
      const previous = measuredWindow.current;
      if (!previous || requestedCenter.current !== undefined || previous.first !== first ||
          previous.last !== last || previous.visibleWidth !== visibleWidth) {
        const time = requestedCenter.current ?? centerTime.current;
        container.scrollLeft = ((time - first) / (last - first)) * width - visibleWidth / 2;
        measuredWindow.current = { first, last, visibleWidth };
        requestedCenter.current = undefined;
      }
      const left = Math.max(0, container.scrollLeft);
      const right = Math.min(width, left + visibleWidth);
      centerTime.current = first + ((left + right) / (2 * width)) * (last - first);
      setViewport((previous) =>
        previous?.left === left && previous.right === right && previous.width === width
          ? previous
          : { left, right, width },
      );
      if (!pointer.current && requestedCenter.current === undefined &&
          Math.min(left, width - right) < visibleWidth &&
          width > visibleWidth * 4 && Math.abs(centerTime.current - axisAnchor) > (last - first) / 4) {
        requestedCenter.current = centerTime.current;
        setAxisAnchor(centerTime.current);
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(axis);
    if (table) observer.observe(table);
    container.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      container.removeEventListener('scroll', measure);
    };
  }, [axisAnchor, first, last, showTable, tableWidth]);
  const axisWidth = viewport?.width || minWidth;
  const visibleStart = viewport ? first + (viewport.left / axisWidth) * (last - first) : first;
  const visibleEnd = viewport ? first + (viewport.right / axisWidth) * (last - first) : last;
  const heading = dateFormat.formatRange(new Date(visibleStart), new Date(visibleEnd - 1));
  const undated = startProperty ? summaryRows.filter((row) => !splitDatabaseDate(rowValue(data, row, startProperty))[0]) : [];
  const scheduleAt = onScheduleRow && startProperty?.type === 'date' && (!endProperty || endProperty.type === 'date')
    ? async (row: DbRow, position: number) => {
        const [start, rangeEnd] = splitDatabaseDate(rowValue(data, row, startProperty));
        if (start || schedulingRows.has(row.id)) return;
        const [separateEnd] = splitDatabaseDate(endProperty && rowValue(data, row, endProperty));
        const range = initialScheduleRange(scale, position, first, last);
        const cells = dateCells(row, range, '', endProperty ? separateEnd : rangeEnd);
        if (!cells) return;
        setSchedulingRows((current) => new Set(current).add(row.id));
        try {
          await onScheduleRow(row, cells);
        } finally {
          setSchedulingRows((current) => {
            const next = new Set(current);
            next.delete(row.id);
            return next;
          });
        }
      }
    : undefined;
  const scheduleRow = scheduleAt
    ? (row: DbRow) => {
        const offset = (PICKER_START_OFFSET / axisWidth) * (last - first);
        const position = Math.max(visibleStart, (visibleStart + visibleEnd) / 2 - offset);
        return scheduleAt(row, position);
      }
    : undefined;
  const trackScheduleStyle = (position: number) => {
    const { start, end } = initialScheduleRange(scale, position, first, last);
    const endDate = end || start;
    const left = percentage(sourceCoordinate(start));
    const right = percentage(sourceCoordinate(endDate) + (endDate.length === 10 ? DAY : 1));
    return { left: `${left}%`, width: `${right - left}%` };
  };
  const visiblePositions = lines.map((line) => {
    if (line.kind === 'group') return line;
    const position = positionById.get(line.row.id)!;
    const { from, until } = position;
    const dragging = activePlacementId === line.placementId;
    const past = until <= (dragging ? first : visibleStart);
    const upcoming = from >= (dragging ? last : visibleEnd);
    const activeDraft = draft?.placementId === line.placementId ? draft : undefined;
    const shownFrom = activeDraft ? sourceCoordinate(activeDraft.start) : from;
    const shownEnd = activeDraft?.end || activeDraft?.start;
    const shownUntil = shownEnd
      ? sourceCoordinate(shownEnd) + (shownEnd.length === 10 ? DAY : 1)
      : until;
    const left = Math.min(99, Math.max(0, percentage(shownFrom)));
    const width = Math.max(0, Math.min(100 - left, percentage(shownUntil) - left));
    return { ...line, ...position, plotted: Number.isFinite(until), past, upcoming, left, width };
  });
  const dependencyBars = data.dependencies && viewport?.width
    ? visiblePositions.flatMap((position, index) => {
        if (position.kind === 'group') return [];
        const { row, placementId, groupKey, plotted, past, upcoming, left, width } = position;
        if (!plotted || past || upcoming) return [];
        const leftPx = (left / 100) * viewport.width;
        return [{
          row,
          placementId,
          groupKey,
          left: leftPx,
          right: Math.min(viewport.width - 1, leftPx + Math.max(MIN_BAR_WIDTH, (width / 100) * viewport.width)),
          center: (index + 1) * ROW_HEIGHT + BAR_TOP + BAR_HEIGHT / 2,
        }];
      })
    : [];
  const dependencySource = dependency.draft &&
    data.rows.find((row) => row.id === dependency.draft?.predecessor.rowId);
  const groupDrop = dropTarget && 'groupKey' in dropTarget ? dropTarget : undefined;
  const rowDrop = dropTarget && 'placementId' in dropTarget ? dropTarget : undefined;
  return (
    <section
      className="qdb-timeline"
      aria-label={t('dbx.layout.timeline')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && dependency.draft) {
          event.preventDefault();
          event.stopPropagation();
          dependency.cancel();
        }
      }}
    >
      <header className="qdb-timeline-controls">
        <strong>{heading}</strong>
        <DatabaseUnscheduledPicker key={view.id} rows={undated} rowTitle={rowTitle}
          onOpenRow={onOpenRow && openUndatedRow} onScheduleRow={scheduleRow} />
        <button
          type="button"
          aria-pressed={showRows}
          disabled={!columns.length}
          onClick={() => (onTableVisibility ?? setLocalTableVisibility)(!showRows)}
        >
          <List size={15} aria-hidden="true" />
          {t('dbx.timeline.rows')}
        </button>
        <select
          aria-label={t('dbx.timeline.scale')}
          value={scale}
          disabled={currentScaleOverride?.saving}
          onChange={(event) => {
            const next = TIMELINE_SCALES.find((entry) => entry === event.currentTarget.value);
            if (!next || next === scale) return;
            const override = { viewId: view.id, value: next, saving: !!onScaleChange };
            setScaleOverride(override);
            if (onScaleChange) void onScaleChange(next).catch(() => {}).finally(() => {
              setScaleOverride((current) => current === override ? undefined : current);
            });
          }}
        >
          {TIMELINE_SCALES.map((entry) => (
            <option key={entry} value={entry}>
              {t(`dbx.timeline.scale.${entry}`)}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label={t('dbx.timeline.previous')}
          onClick={() => moveViewport(-1)}
        >
          <ChevronLeft size={16} />
        </button>
        <button
          type="button"
          onClick={() => focusTime(localCoordinate(new Date()))}
        >
          {t('dbx.today')}
        </button>
        <button
          type="button"
          aria-label={t('dbx.timeline.next')}
          onClick={() => moveViewport(1)}
        >
          <ChevronRight size={16} />
        </button>
      </header>
      {dependencySource && !dependency.draft?.pointer && (
        <div className="qdb-dependency-status">
          <span role="status">
            {t('dbx.dependencies.chooseTarget', { name: rowTitle(dependencySource) })}
          </span>
          <button type="button" className="qdb-text-button" onClick={dependency.cancel}>
            {t('dbx.cancel')}
          </button>
        </div>
      )}
      {dependency.error && <p className="qdb-dependency-status" role="alert">{dependency.error}</p>}
      {sidebarImport.error && <p className="qdb-error" role="alert">{sidebarImport.error}</p>}
      {scheduleError && <p className="qdb-error" role="alert">{scheduleError}</p>}
      {!startProperty && <p className="qdb-empty">{t('dbx.chooseDateProperty')}</p>}
      {
        <div
          ref={scroll}
          className="qdb-timeline-scroll"
          data-show-rows={showTable}
          style={
            {
              '--timeline-axis-width': `${minWidth}px`,
              '--timeline-table-width': `${tableWidth}px`,
              '--timeline-row-height': `${ROW_HEIGHT}px`,
              '--timeline-bar-top': `${BAR_TOP}px`,
              '--timeline-bar-height': `${BAR_HEIGHT}px`,
              '--timeline-min-bar-width': `${MIN_BAR_WIDTH}px`,
              '--timeline-lines': trackGrid
                ? `linear-gradient(to right, transparent, ${trackGrid}, transparent)`
                : 'none',
            } as CSSProperties
          }
        >
          <div className="qdb-timeline-grid">
            {showTable && (
              <TimelineTable
                data={data}
                columns={tableColumns}
                lines={lines}
                summaryRows={grouping ? summaryRows.filter(({ id }) => summaryRowIds.has(id)) : summaryRows}
                outline={outline}
                actions={(showRows && discussionActions) || actions}
                rowDiscussions={showRows ? rowDiscussions : undefined}
                rowTitle={rowTitle}
                renderCell={renderCell}
                conditionalColor={conditionalColor}
                onOpenPlacement={onOpenRow && openTimelinePlacement}
                dropTarget={tableDocumentDrop ?? dropTarget}
                onDragOver={(event) => receiveSidebarDocument(event, 'table')}
                onDragLeave={(event) => leaveDocumentDrop(event, 'table')}
                onDrop={(event) => receiveSidebarDocument(event, 'table')}
                onDropRow={dropRow}
                canDragRow={canDragRow}
                canPlaceRow={canPlaceRow}
                canPlaceGroup={canPlaceGroup}
                canReorderRow={!!onMoveRow}
                onMoveAdjacentRow={moveAdjacentRow}
                onMoveColumn={showRows ? onMoveColumn : undefined}
                onAggregate={showRows ? onAggregate : undefined}
              />
            )}
            <div
              ref={chart}
              className="qdb-timeline-chart"
              onDragOver={(event) => receiveSidebarDocument(event, 'chart')}
              onDrop={(event) => receiveSidebarDocument(event, 'chart')}
              onDragLeave={(event) => leaveDocumentDrop(event, 'chart')}
            >
              <div className="qdb-timeline-axis">
                {ticks.slice(0, -1).map((tick, index) => (
                  <span
                    key={tick}
                    style={{ width: `${percentage(ticks[index + 1]) - percentage(tick)}%` }}
                  >
                    {tickFormat.format(tick)}
                  </span>
                ))}
              </div>
              {visiblePositions.map((position) => {
                if (position.kind === 'group')
                  return (
                    <TimelineGroupHeader
                      key={`group:${position.group.key}`}
                      group={position.group}
                      placeholder={showTable}
                      dropTarget={groupDrop?.groupKey === position.group.key || chartDocumentDrop === `group:${position.group.key}`}
                    />
                  );
                const { row, groupKey, placementId, start, end, from, until, plotted, past, upcoming, left, width } = position;
                const verticallyDraggable = canDragRow(placementId);
                const title = rowTitle(row);
                const selectingDependency = !!dependency.draft;
                const eligibleTarget = selectingDependency && dependency.draft?.predecessor.rowId !== row.id;
                const timed = start.includes('T') && (!end || end.includes('T'));
                const unit = timed && (scale === 'hours' || scale === 'day') ? QUARTER_HOUR : DAY;
                const drag = (event: PointerEvent<HTMLButtonElement>) => {
                  const active = pointer.current;
                  if (active?.id !== event.pointerId || active.placementId !== placementId) return;
                  const offset = event.clientX - active.x;
                  const vertical = event.clientY - active.y;
                  const moved = Math.max(Math.abs(offset), Math.abs(vertical)) > 3;
                  if (moved && !active.direction)
                    active.direction =
                      active.mode === 'reorder' ||
                      (active.mode === 'move' && verticallyDraggable && Math.abs(vertical) > Math.abs(offset))
                        ? 'vertical'
                        : 'horizontal';
                  if (active.direction === 'vertical' || active.mode === 'reorder') {
                    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(
                      '.qdb-timeline-row, .qdb-timeline-table-row[data-row-id], .qdb-timeline-group',
                    );
                    if (!hit || !scroll.current?.contains(hit)) return { kind: 'row' as const, moved };
                    if (hit.classList.contains('qdb-timeline-group')) {
                      const key = hit.dataset.groupKey;
                      const target = key !== undefined && canPlaceGroup(placementId, key)
                        ? { groupKey: key }
                        : undefined;
                      return { kind: 'row' as const, moved, target };
                    }
                    const rect = hit.getBoundingClientRect();
                    const targetId = hit.dataset.placementId;
                    const target =
                      targetId && canPlaceRow(placementId, targetId)
                        ? {
                            placementId: targetId,
                            side:
                              event.clientY < rect.top + rect.height / 2
                                ? ('before' as const)
                                : ('after' as const),
                          }
                        : undefined;
                    return { kind: 'row' as const, moved, target };
                  }
                  const track = event.currentTarget.closest('.qdb-timeline-track');
                  if (!track?.clientWidth) return;
                  const units = (offset / track.clientWidth) * ((last - first) / unit);
                  return {
                    kind: 'date' as const,
                    ...changeDates(start, end, active.mode, Math.round(units) * unit),
                    moved,
                  };
                };
                const pointerEvents = (mode: EditMode | 'reorder') => ({
                  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
                    if (event.button !== 0) return;
                    if (pointer.current) return;
                    suppressedPlacement.current = undefined;
                    pointer.current = {
                      x: event.clientX,
                      y: event.clientY,
                      id: event.pointerId,
                      placementId,
                      mode,
                    };
                    setActivePlacementId(placementId);
                    event.currentTarget.setPointerCapture(event.pointerId);
                  },
                  onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
                    const next = drag(event);
                    if (!next?.moved) return;
                    if (next.kind === 'row') setDropTarget(next.target);
                    else setDraft({ placementId, ...next });
                  },
                  onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
                    if (pointer.current?.id !== event.pointerId || pointer.current.placementId !== placementId)
                      return;
                    const next = drag(event);
                    pointer.current = null;
                    setActivePlacementId(undefined);
                    setDraft(undefined);
                    setDropTarget(undefined);
                    if (!next?.moved) return;
                    suppressedPlacement.current = placementId;
                    if (next.kind === 'date') update(row, next, start, end);
                    else if (next.target) dropRow(placementId, next.target);
                  },
                  onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => {
                    if (pointer.current?.id !== event.pointerId || pointer.current.placementId !== placementId)
                      return;
                    pointer.current = null;
                    setActivePlacementId(undefined);
                    setDraft(undefined);
                    setDropTarget(undefined);
                  },
                });
                const resizeHandle = (edge: 'start' | 'end') => (
                  <button
                    className="qdb-timeline-resize"
                    data-edge={edge}
                    type="button"
                    aria-label={t(`dbx.timeline.resize.${edge}`, { title })}
                    {...pointerEvents(edge)}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                      event.preventDefault();
                      const delta = event.key === 'ArrowLeft' ? -unit : unit;
                      update(row, changeDates(start, end, edge, delta), start, end);
                    }}
                  />
                );
                return (
                  <div
                    key={placementId}
                    className="qdb-timeline-row"
                    data-row-id={row.id}
                    data-group-key={groupKey}
                    data-placement-id={placementId}
                    data-subitem-depth={outline?.entries.get(row.id)?.depth}
                    data-insert={rowDrop?.placementId === placementId ? rowDrop.side : undefined}
                  >
                    <TimelineTrack documentDrop={chartDocumentDrop === placementId}
                      schedule={!start && scheduleAt && !selectingDependency && !activePlacementId && !schedulingRows.has(row.id) ? {
                        label: t('dbx.timeline.scheduleRow', { title }),
                        first,
                        last,
                        center: (visibleStart + visibleEnd) / 2,
                        preview: trackScheduleStyle,
                        save: (time) => {
                          setScheduleError('');
                          void scheduleAt(row, time).catch((cause) => {
                            setScheduleError(cause instanceof Error ? cause.message : t('dbx.saveFailed'));
                          });
                        },
                      } : undefined}>
                      {!plotted ? (
                        <span
                          className="qdb-timeline-no-date"
                          style={{ left: (viewport?.left ?? 0) + 6 }}
                        >
                          {t('dbx.noDate')}
                        </span>
                      ) : past || upcoming ? (
                        <button
                          className="qdb-timeline-jump"
                          data-direction={past ? 'past' : 'future'}
                          style={
                            past
                              ? { left: (viewport?.left ?? 0) + 6 }
                              : { right: (viewport ? viewport.width - viewport.right : 0) + 6 }
                          }
                          type="button"
                          aria-label={t('dbx.timeline.jump', { title })}
                          onClick={() => focusTime(from)}
                        >
                          {past ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
                          <span>{title}</span>
                        </button>
                      ) : (
                        <div
                          className="qdb-timeline-entry"
                          style={{ left: `${left}%`, width: `${width}%` }}
                        >
                          <button
                            className="qdb-timeline-bar"
                            type="button"
                            title={end ? `${title} · ${start} – ${end}` : `${title} · ${start}`}
                            data-row-id={data.dependencies ? row.id : undefined}
                            data-placement-id={placementId}
                            data-start={start}
                            data-end={end || undefined}
                            data-conditional-color={conditionalColor?.(row)?.row}
                            data-draggable={(!selectingDependency && (editableMove || verticallyDraggable)) || undefined}
                            data-dependency-target={eligibleTarget ? (dependency.draft?.successor?.placementId === placementId ? 'active' : 'available') : undefined}
                            disabled={!onOpenRow && !eligibleTarget}
                            {...(selectingDependency ? {} : editableMove
                              ? pointerEvents('move')
                              : verticallyDraggable
                                ? pointerEvents('reorder')
                                : {})}
                            onKeyDown={(event) => {
                              if (
                                selectingDependency ||
                                !onMoveRow ||
                                !event.altKey ||
                                !['ArrowUp', 'ArrowDown'].includes(event.key)
                              )
                                return;
                              event.preventDefault();
                              moveAdjacentRow(placementId, event.key === 'ArrowUp');
                            }}
                            onClick={(event) => {
                              if (dependency.draft) {
                                dependency.finish(dependency.draft.predecessor.rowId, row.id);
                                return;
                              }
                              if (event.detail === 0 || suppressedPlacement.current !== placementId)
                                openTimelinePlacement({ row, groupKey });
                              if (suppressedPlacement.current === placementId)
                                suppressedPlacement.current = undefined;
                            }}
                          >
                            {title}
                          </button>
                          {editableStart && from >= first && resizeHandle('start')}
                          {editableEnd && until <= last && resizeHandle('end')}
                          {canEditDependencies && (
                            <button
                              type="button"
                              className="qdb-dependency-handle"
                              data-row-id={row.id}
                              aria-label={t('dbx.dependencies.startLink', { name: title })}
                              aria-pressed={dependency.draft?.predecessor.placementId === placementId}
                              title={t('dbx.dependencies.startLink', { name: title })}
                              disabled={dependency.saving}
                              {...dependency.sourceEvents({ rowId: row.id, placementId })}
                            >
                              <MoveRight size={13} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )}
                    </TimelineTrack>
                  </div>
                );
              })}
              {data.dependencies && !!viewport?.width && (
                <TimelineDependencyEdges
                  width={viewport.width}
                  bars={dependencyBars}
                  rowTitle={rowTitle}
                  draft={dependency.draft}
                  onRemove={canEditDependencies ? dependency.remove : undefined}
                  saving={dependency.saving}
                />
              )}
            </div>
          </div>
        </div>
      }
      {startProperty && !lines.length && <p className="qdb-empty">{t('dbx.noRows')}</p>}
      {displayedCount < expandedRowCount && (
        <button
          type="button"
          className="qdb-text-button"
          onClick={() => setExtraRows({ limit, extra: displayedCount })}
        >
          {t('dbx.loadMore', { count: expandedRowCount - displayedCount })}
        </button>
      )}
    </section>
  );
}
