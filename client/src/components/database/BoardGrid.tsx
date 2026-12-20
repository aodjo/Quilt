import { useEffect, useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { Grip, Plus } from 'lucide-react';
import type {
  DbData,
  DbGroupSettings,
  DbProperty,
  DbRow,
  DbValue,
  DbView,
} from '../../../../worker/src/lib/database-types';
import { EMPTY_CHART_GROUP } from '../../../../worker/src/lib/database-chart';
import { canImportIntoDatabaseGroup, isDateRangeRollup } from '../../../../worker/src/lib/database-grouping';
import { databaseStatusValue } from '../../../../worker/src/lib/database-status';
import { SIDEBAR_DOCUMENT_DRAG } from '../../lib/databaseRowSidebarDrag';
import { useI18n } from '../../i18n';
import {
  databaseGroupLabel,
  getGroupProperty,
  groupBucketCellValue,
  groupBuckets,
} from '../../lib/databaseGrouping';
import { valueText } from '../../lib/databaseView';
import { useSidebarDocumentImport, type SidebarDocumentPlacement, type SidebarDocumentTarget } from './useSidebarDocumentImport';
import { useDatabasePeekOrder, type DatabasePeekOrder } from './useDatabasePeekOrder';
import './database-board.css';

type Axis = 'group' | 'subgroup';
type Bucket = ReturnType<typeof groupBuckets>[number];
export type BoardCardDrag = Pick<
  HTMLAttributes<HTMLElement>,
  'draggable' | 'onDragStart' | 'onDragEnd'
> & { 'data-board-document-drop'?: 'before' | 'after' | 'inside' };

interface Props {
  databaseId?: string;
  sidebarDocumentTarget?: SidebarDocumentTarget;
  data: DbData;
  view: DbView;
  rows: DbRow[];
  peekOrder?: RefObject<DatabasePeekOrder | undefined>;
  limit: number;
  readOnly: boolean;
  renderCard: (row: DbRow, drag?: BoardCardDrag, rememberColumn?: () => void) => ReactNode;
  onLoadMore: () => void;
  onAdd?: (cells: Record<string, DbValue>, mode: 'page') => Promise<DbRow | undefined>;
  onUpdateCells?: (row: DbRow, cells: Record<string, DbValue>) => void;
  onChangeGroups?: (axis: Axis, settings: DbGroupSettings) => void;
  onMoveRow?: (rowId: string, beforeId: string | null, cells?: Record<string, DbValue>) => void;
}

interface BoardDocumentDrop {
  section: string;
  rowId?: string;
  side: 'before' | 'after' | 'inside';
  position: SidebarDocumentPlacement;
}

interface CardDrag {
  kind: 'card';
  rowId: string;
  group: Bucket;
  lane?: Bucket;
  groupPropertyId?: string;
  lanePropertyId?: string;
}

interface AxisDrag {
  kind: Axis;
  key: string;
}

function scopedSettings(
  property: DbProperty | undefined,
  settings: DbGroupSettings | null | undefined,
) {
  return property?.id === settings?.propertyId ? (settings ?? undefined) : undefined;
}

function boardCellKey(group: Bucket, lane?: Bucket) {
  return JSON.stringify([group.key, lane?.key]);
}

function visibleBuckets(buckets: Bucket[], settings?: DbGroupSettings) {
  const hidden = new Set(settings?.hidden);
  return buckets.filter(
    ({ key, rows }) => !hidden.has(key) && (!settings?.hideEmpty || rows.length),
  );
}

export function BoardGrid({
  databaseId,
  sidebarDocumentTarget,
  data,
  view,
  rows,
  peekOrder,
  limit,
  readOnly,
  renderCard,
  onLoadMore,
  onAdd,
  onUpdateCells,
  onChangeGroups,
  onMoveRow,
}: Props) {
  const { t, locale } = useI18n();
  const [dragged, setDragged] = useState<CardDrag | AxisDrag | null>(null);
  const [dropTarget, setDropTarget] = useState<string>();
  const [documentDrop, setDocumentDrop] = useState<BoardDocumentDrop>();
  const groupProperty = getGroupProperty(data, view, 'group');
  const laneProperty = getGroupProperty(data, view, 'subgroup');
  const primarySettings = scopedSettings(groupProperty, view.groupSettings);
  const laneSettings = scopedSettings(laneProperty, view.subGroupSettings);
  const groupName = (property: DbProperty, value: DbValue) =>
    property.type === 'checkbox' && typeof value === 'boolean'
      ? t(value ? 'dbx.checked' : 'dbx.unchecked')
      : valueText(data, property, value) || t('dbx.noGroup');
  const buildBuckets = (property: DbProperty, settings?: DbGroupSettings) =>
    groupBuckets(data, rows, property, settings, {
      label: (value, member) => member.bucket || (value === null && isDateRangeRollup(property))
        ? databaseGroupLabel(data, property, value, t, locale, member)
        : groupName(property, value),
      includeEmptyValues: true,
      defaultSort: 'manual',
      locale,
    });
  const allGroups = groupProperty
    ? buildBuckets(groupProperty, primarySettings)
    : [{ key: EMPTY_CHART_GROUP, value: null, label: t('dbx.noGroup'), rows }];
  const groups = visibleBuckets(allGroups, primarySettings);
  const visibleRowIds = new Set(groups.flatMap(({ rows }) => rows.map(({ id }) => id)));
  const allLanes = laneProperty
    ? buildBuckets(laneProperty, laneSettings).map((lane) => ({
        ...lane,
        rows: lane.rows.filter(({ id }) => visibleRowIds.has(id)),
      }))
    : [];
  const lanes = visibleBuckets(allLanes, laneSettings);
  const shownGroups = groups.slice(0, limit);
  const shownLanes = lanes.slice(0, limit).map((lane) => {
    const rowIds = new Set(lane.rows.map(({ id }) => id));
    const cells = shownGroups.map((group) => ({ group, members: group.rows.filter(({ id }) => rowIds.has(id)) }));
    return { lane, rowCount: rowIds.size, cells };
  });
  const preferredSection = useRef<string>(undefined);
  useDatabasePeekOrder(peekOrder, {
    preferredSection,
    sections: laneProperty
      ? shownLanes.flatMap(({ lane, cells }) => cells.map(({ group, members }) => ({
          id: boardCellKey(group, lane), rows: members.slice(0, limit),
        })))
      : shownGroups.map((group) => ({ id: boardCellKey(group), rows: group.rows.slice(0, limit) })),
  });
  const structureEditable = !readOnly && !!onChangeGroups;
  const rowsMovable = !readOnly && !!onMoveRow && !view.sorts.length;
  const cardsDraggable = !readOnly && (rowsMovable || (!!onUpdateCells && !!groupProperty));
  const sidebarImport = useSidebarDocumentImport(databaseId, view.id, readOnly ? undefined : sidebarDocumentTarget);
  const receivesDocuments = !!sidebarImport.receive;
  useEffect(() => {
    if (!receivesDocuments) return;
    const clear = () => setDocumentDrop(undefined);
    document.addEventListener('dragend', clear);
    return () => document.removeEventListener('dragend', clear);
  }, [receivesDocuments]);

  const clearDrag = () => {
    setDragged(null);
    setDropTarget(undefined);
  };
  const groupAxis = (axis: Axis) =>
    axis === 'group'
      ? { property: groupProperty, settings: primarySettings, all: allGroups, visible: groups }
      : { property: laneProperty, settings: laneSettings, all: allLanes, visible: lanes };
  const canReorderGroups = (axis: Axis) => {
    const { property, settings, visible } = groupAxis(axis);
    return (
      structureEditable &&
      !!property &&
      (settings?.sort ?? 'manual') === 'manual' &&
      visible.length > 1
    );
  };
  const reorderGroup = (axis: Axis, from: string, to: string, after: boolean) => {
    if (from === to || !canReorderGroups(axis)) return;
    const { property, settings, all } = groupAxis(axis);
    if (!property) return;
    const order = all.filter(({ key }) => key !== from).map(({ key }) => key);
    const toIndex = order.indexOf(to);
    if (toIndex === -1 || !all.some(({ key }) => key === from)) return;
    order.splice(toIndex + (after ? 1 : 0), 0, from);
    onChangeGroups?.(axis, { ...settings, propertyId: property.id, sort: 'manual', order });
  };
  const groupDragHandle = (axis: Axis, bucket: Bucket) =>
    canReorderGroups(axis) && (
      <button
        type="button"
        className="qdb-board-group-handle"
        draggable
        aria-label={t('dbx.board.moveGroup', { name: bucket.label })}
        onDragStart={(event) => {
          setDragged({ kind: axis, key: bucket.key });
          event.dataTransfer.setData('application/x-quilt-board-group', bucket.key);
          event.dataTransfer.effectAllowed = 'move';
        }}
        onDragEnd={clearDrag}
        onKeyDown={(event) => {
          const [previous, next] =
            axis === 'group' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
          if (event.key !== previous && event.key !== next) return;
          const { visible } = groupAxis(axis);
          const index = visible.findIndex(({ key }) => key === bucket.key);
          const after = event.key === next;
          const target = visible[index + (after ? 1 : -1)];
          if (!target) return;
          event.preventDefault();
          reorderGroup(axis, bucket.key, target.key, after);
        }}
      >
        <Grip size={14} aria-hidden="true" />
      </button>
    );
  const groupValues = (
    group: Bucket,
    lane?: Bucket,
    row?: DbRow,
    from?: CardDrag,
  ): Record<string, DbValue> | undefined => {
    const cells: Record<string, DbValue> = {};
    if (groupProperty && (!from || from.group.key !== group.key)) {
      const value = groupBucketCellValue(
        groupProperty,
        group,
        row ? databaseStatusValue(groupProperty, row.cells[groupProperty.id]) : undefined,
        from?.group,
      );
      if (value === undefined) return undefined;
      cells[groupProperty.id] = value;
    }
    if (laneProperty && lane && (!from || from.lane?.key !== lane.key)) {
      const value = groupBucketCellValue(
        laneProperty,
        lane,
        row ? databaseStatusValue(laneProperty, row.cells[laneProperty.id]) : undefined,
        from?.lane,
      );
      if (value === undefined) return undefined;
      cells[laneProperty.id] = value;
    }
    return cells;
  };
  const previewDrop = (event: DragEvent<HTMLElement>, key: string) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget(key);
  };
  const cardDrop = (source: CardDrag, group: Bucket, lane?: Bucket) => {
    if (
      readOnly ||
      source.groupPropertyId !== groupProperty?.id ||
      source.lanePropertyId !== laneProperty?.id
    )
      return;
    const row = data.rows.find(({ id }) => id === source.rowId);
    if (!row) return;
    const cells = groupValues(group, lane, row, source);
    if (!cells) return;
    const reclassified = Object.keys(cells).length > 0;
    if (reclassified ? !onUpdateCells : !rowsMovable) return;
    return { row, cells, reclassified };
  };
  const dropCard = (
    event: DragEvent<HTMLElement>,
    source: CardDrag,
    group: Bucket,
    lane: Bucket | undefined,
    members: DbRow[],
  ) => {
    const move = cardDrop(source, group, lane);
    if (!move) return;
    const { row, cells, reclassified } = move;
    if (reclassified && !rowsMovable) {
      onUpdateCells?.(row, cells);
      return;
    }
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.qdb-card[data-row-id]',
    );
    const targetId = target?.dataset.rowId;
    if (targetId === source.rowId && !reclassified) return;
    const siblings = members.filter(({ id }) => id !== source.rowId);
    const index = siblings.findIndex(({ id }) => id === targetId);
    let beforeId: string | null;
    if (target && index >= 0) {
      const rect = target.getBoundingClientRect();
      const after = event.clientY >= rect.top + rect.height / 2;
      beforeId = siblings[index + Number(after)]?.id ?? null;
    } else {
      const cards = [...event.currentTarget.querySelectorAll<HTMLElement>(':scope > .qdb-card[data-row-id]')]
        .filter((card) => card.dataset.rowId !== row.id);
      const next = cards.find((card) => event.clientY < card.getBoundingClientRect().top);
      const last = cards.at(-1);
      const lastIndex = siblings.findIndex(({ id }) => id === last?.dataset.rowId);
      beforeId = next?.dataset.rowId ?? (lastIndex >= 0 ? siblings[lastIndex + 1]?.id ?? null : null);
    }
    onMoveRow?.(row.id, beforeId, reclassified ? cells : undefined);
  };
  const cardDrag = (row: DbRow, group: Bucket, lane?: Bucket): BoardCardDrag | undefined =>
    cardsDraggable
      ? {
          draggable: true,
          onDragStart: (event) => {
            setDragged({
              kind: 'card',
              rowId: row.id,
              group,
              lane,
              groupPropertyId: groupProperty?.id,
              lanePropertyId: laneProperty?.id,
            });
            event.dataTransfer.setData('application/x-quilt-row', row.id);
            event.dataTransfer.effectAllowed = 'move';
          },
          onDragEnd: clearDrag,
        }
      : undefined;

  const sidebarDrop = (event: DragEvent<HTMLElement>, section: string, group: Bucket, lane?: Bucket): boolean => {
    if (!event.dataTransfer.types.includes(SIDEBAR_DOCUMENT_DRAG)) return false;
    if (!sidebarImport.receive) return true;
    const card = event.target instanceof Element ? event.target.closest<HTMLElement>('.qdb-card[data-row-id]') : null;
    let drop: BoardDocumentDrop | undefined;
    if (card?.dataset.rowId && card.parentElement === event.currentTarget) {
      drop = { section, rowId: card.dataset.rowId, side: 'inside', position: { insideRowId: card.dataset.rowId } };
    } else if ((!groupProperty || canImportIntoDatabaseGroup(groupProperty)) &&
      (!laneProperty || canImportIntoDatabaseGroup(laneProperty)) && groupValues(group, lane)) {
      const cards = [...event.currentTarget.querySelectorAll<HTMLElement>(':scope > .qdb-card[data-row-id]')];
      const next = cards.find((entry) => event.clientY < entry.getBoundingClientRect().top);
      const rowId = (next ?? cards.at(-1))?.dataset.rowId;
      const side = next ? 'before' : 'after';
      drop = { section, rowId, side, position: {
        ...(rowId ? { position: side, rowId } : { position: 'last' }),
        ...(groupProperty && { group: { propertyId: groupProperty.id, key: group.key } }),
        ...(laneProperty && lane && { subgroup: { propertyId: laneProperty.id, key: lane.key } }),
      } };
    }
    if (!drop) {
      if (documentDrop) setDocumentDrop(undefined);
      return true;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    if (event.type === 'drop') {
      const id = event.dataTransfer.getData(SIDEBAR_DOCUMENT_DRAG);
      setDocumentDrop(undefined);
      if (id) void sidebarImport.receive(id, drop.position);
    } else if (documentDrop?.section !== section || documentDrop.rowId !== drop.rowId || documentDrop.side !== drop.side) {
      setDocumentDrop(drop);
    }
    return true;
  };

  const cell = (group: Bucket, members: DbRow[], lane?: Bucket, showGroupHandle = true) => {
    const key = boardCellKey(group, lane);
    const activeDrop = documentDrop?.section === key ? documentDrop : undefined;
    const initialCells = !readOnly && onAdd ? groupValues(group, lane) : undefined;
    return (
      <section
        className="qdb-board-column qdb-board-cell"
        key={group.key}
        aria-label={group.label}
        data-group-key={group.key}
        data-subgroup-key={lane?.key}
        data-drop-target={dropTarget === key || undefined}
        data-board-document-drop-empty={!!activeDrop && !activeDrop.rowId || undefined}
        onDragOver={(event) => {
          if (sidebarDrop(event, key, group, lane)) return;
          const source = dragged;
          if (
            (source?.kind === 'card' && cardDrop(source, group, lane)) ||
            (source?.kind === 'group' && canReorderGroups('group'))
          )
            previewDrop(event, key);
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDropTarget((current) => (current === key ? undefined : current));
            setDocumentDrop((current) => current?.section === key ? undefined : current);
          }
        }}
        onDrop={(event) => {
          if (sidebarDrop(event, key, group, lane)) return;
          const source = dragged;
          if (!source || source.kind === 'subgroup') return;
          event.preventDefault();
          event.stopPropagation();
          clearDrag();
          if (source.kind === 'card') dropCard(event, source, group, lane, members);
          else {
            const bounds = event.currentTarget.getBoundingClientRect();
            reorderGroup(
              'group',
              source.key,
              group.key,
              event.clientX >= bounds.left + bounds.width / 2,
            );
          }
        }}
      >
        <header>
          {showGroupHandle && groupDragHandle('group', group)}
          <span>{group.label}</span>
          <small>{members.length}</small>
          {initialCells && onAdd && (
            <button
              type="button"
              aria-label={
                lane
                  ? t('dbx.board.addInSubGroup', { group: group.label, subgroup: lane.label })
                  : t('dbx.addInGroup', { name: group.label })
              }
              onClick={() => void onAdd(initialCells, 'page')}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          )}
        </header>
        {members.slice(0, limit).map((row) => {
          const drag = cardDrag(row, group, lane);
          return renderCard(row, activeDrop?.rowId === row.id ? { ...drag, 'data-board-document-drop': activeDrop.side } : drag, () => {
            preferredSection.current = key;
          });
        })}
      </section>
    );
  };

  if (!groups.length || (laneProperty && !lanes.length))
    return <p className="qdb-empty">{t('dbx.noRows')}</p>;
  const more = Math.max(groups.length, lanes.length, rows.length) - limit;
  return (
    <>
      {sidebarImport.error && <p role="alert" className="qdb-table-fill-error">{sidebarImport.error}</p>}
      {laneProperty ? (
        <div className="qdb-board qdb-board-with-subgroups">
          {shownLanes.map(({ lane, rowCount, cells }, index) => {
            return (
              <section
                key={lane.key}
                className="qdb-board-swimlane"
                aria-label={lane.label}
                data-subgroup-key={lane.key}
                data-drop-target={dropTarget === lane.key || undefined}
                onDragOver={(event) => {
                  if (dragged?.kind === 'subgroup' && canReorderGroups('subgroup'))
                    previewDrop(event, lane.key);
                }}
                onDragLeave={(event) => {
                  if (
                    !(event.relatedTarget instanceof Node) ||
                    !event.currentTarget.contains(event.relatedTarget)
                  )
                    setDropTarget((current) => (current === lane.key ? undefined : current));
                }}
                onDrop={(event) => {
                  const source = dragged;
                  if (source?.kind !== 'subgroup') return;
                  event.preventDefault();
                  clearDrag();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  reorderGroup(
                    'subgroup',
                    source.key,
                    lane.key,
                    event.clientY >= bounds.top + bounds.height / 2,
                  );
                }}
              >
                <header>
                  {groupDragHandle('subgroup', lane)}
                  <span>{lane.label}</span>
                  <small>{rowCount}</small>
                </header>
                <div className="qdb-board-swimlane-columns">
                  {cells.map(({ group, members }) => cell(group, members, lane, index === 0))}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="qdb-board">{shownGroups.map((group) => cell(group, group.rows))}</div>
      )}
      {more > 0 && (
        <button type="button" className="qdb-load-more" onClick={onLoadMore}>
          <Plus size={14} aria-hidden="true" />
          {t('dbx.loadMore', { count: more })}
        </button>
      )}
    </>
  );
}
