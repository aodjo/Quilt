import { useState, type DragEvent, type HTMLAttributes, type ReactNode } from 'react';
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
import { databaseStatusValue } from '../../../../worker/src/lib/database-status';
import { useI18n } from '../../i18n';
import {
  databaseGroupLabel,
  getGroupProperty,
  groupBucketCellValue,
  groupBuckets,
} from '../../lib/databaseGrouping';
import { valueText } from '../../lib/databaseView';
import './database-board.css';

type Axis = 'group' | 'subgroup';
type Bucket = ReturnType<typeof groupBuckets>[number];
export type BoardCardDrag = Pick<
  HTMLAttributes<HTMLElement>,
  'draggable' | 'onDragStart' | 'onDragEnd'
>;

interface Props {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  limit: number;
  readOnly: boolean;
  renderCard: (row: DbRow, drag?: BoardCardDrag) => ReactNode;
  onLoadMore: () => void;
  onAdd?: (cells: Record<string, DbValue>, mode: 'page') => Promise<DbRow | undefined>;
  onUpdateCells?: (row: DbRow, cells: Record<string, DbValue>) => void;
  onChangeGroups?: (axis: Axis, settings: DbGroupSettings) => void;
  onMoveRow?: (rowId: string, beforeId: string | null) => void;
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

function visibleBuckets(buckets: Bucket[], settings?: DbGroupSettings) {
  const hidden = new Set(settings?.hidden);
  return buckets.filter(
    ({ key, rows }) => !hidden.has(key) && (!settings?.hideEmpty || rows.length),
  );
}

export function BoardGrid({
  data,
  view,
  rows,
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
      label: (value, member) => member.bucket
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
  const structureEditable = !readOnly && !!onChangeGroups;
  const rowsMovable = !readOnly && !!onMoveRow && !view.sorts.length;
  const cardsDraggable = !readOnly && (rowsMovable || (!!onUpdateCells && !!groupProperty));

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
    if (reclassified) {
      onUpdateCells?.(row, cells);
      return;
    }
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      '.qdb-card[data-row-id]',
    );
    const targetId = target?.dataset.rowId;
    if (targetId === source.rowId) return;
    const siblings = members.filter(({ id }) => id !== source.rowId);
    const index = siblings.findIndex(({ id }) => id === targetId);
    const targetRect = target?.getBoundingClientRect();
    const after = !!targetRect && event.clientY >= targetRect.top + targetRect.height / 2;
    const beforeId = index < 0 ? null : (siblings[index + (after ? 1 : 0)]?.id ?? null);
    onMoveRow?.(source.rowId, beforeId);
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

  const cell = (group: Bucket, lane?: Bucket, laneRows?: Set<string>, showGroupHandle = true) => {
    const members = laneRows ? group.rows.filter(({ id }) => laneRows.has(id)) : group.rows;
    const key = JSON.stringify([group.key, lane?.key]);
    const initialCells = !readOnly && onAdd ? groupValues(group, lane) : undefined;
    return (
      <section
        className="qdb-board-column qdb-board-cell"
        key={group.key}
        aria-label={group.label}
        data-group-key={group.key}
        data-subgroup-key={lane?.key}
        data-drop-target={dropTarget === key || undefined}
        onDragOver={(event) => {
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
          )
            setDropTarget((current) => (current === key ? undefined : current));
        }}
        onDrop={(event) => {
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
        {members.slice(0, limit).map((row) => renderCard(row, cardDrag(row, group, lane)))}
      </section>
    );
  };

  if (!groups.length || (laneProperty && !lanes.length))
    return <p className="qdb-empty">{t('dbx.noRows')}</p>;
  const shownGroups = groups.slice(0, limit);
  const more = Math.max(groups.length, lanes.length, rows.length) - limit;
  return (
    <>
      {laneProperty ? (
        <div className="qdb-board qdb-board-with-subgroups">
          {lanes.slice(0, limit).map((lane, index) => {
            const laneRows = new Set(lane.rows.map(({ id }) => id));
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
                  <small>{laneRows.size}</small>
                </header>
                <div className="qdb-board-swimlane-columns">
                  {shownGroups.map((group) => cell(group, lane, laneRows, index === 0))}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="qdb-board">{shownGroups.map((group) => cell(group))}</div>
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
