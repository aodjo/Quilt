import { useRef, useState, type CSSProperties, type DragEventHandler, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, GripVertical, Plus } from 'lucide-react';
import type { DbData, DbProperty, DbRow, DbViewAggregation } from '../../lib/api';
import type { DbTimelineColumn } from '../../../../worker/src/lib/database-types';
import { timelineColumnWidth } from '../../../../worker/src/lib/database-timeline';
import { useI18n } from '../../i18n';
import { rowValue } from '../../lib/databaseView';
import type { DatabaseConditionalColorLookup } from '../../lib/databaseConditionalColor';
import type { SubItemOutline } from '../../lib/databaseSubItems';
import { ColumnCalculation } from './TableGrid';
import { SubItemToggle } from './SubItemToggle';
import { RowDiscussionMarker } from './RowDiscussionMarker';
import { openRowDiscussionMenu, type DatabaseRowDiscussions } from './rowDiscussions';

export type TimelineColumn = DbTimelineColumn & { property: DbProperty };
export type TimelinePlacement = { placementId: string; side: 'before' | 'after' };
export type TimelineDrop = TimelinePlacement | { groupKey: string };
export type TimelineRow = { kind: 'row'; placementId: string; row: DbRow; groupKey?: string };
export type TimelineGroup = {
  key: string;
  label: string;
  count: number;
  expanded: boolean;
  toggle: () => void;
  add?: () => void;
};
export type TimelineLine = { kind: 'group'; group: TimelineGroup } | TimelineRow;

interface Props {
  data: DbData;
  columns: TimelineColumn[];
  lines: TimelineLine[];
  summaryRows: DbRow[];
  outline?: SubItemOutline;
  actions?: (row: DbRow) => ReactNode;
  rowDiscussions?: DatabaseRowDiscussions;
  rowTitle: (row: DbRow) => string;
  renderCell: (row: DbRow, property: DbProperty) => ReactNode;
  conditionalColor?: DatabaseConditionalColorLookup;
  dropTarget?: TimelineDrop;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
  onOpenPlacement?: (placement: TimelineRow) => void;
  onDropRow: (placementId: string, target: TimelineDrop) => void;
  canDragRow: (placementId: string) => boolean;
  canPlaceRow: (placementId: string, targetId: string) => boolean;
  canPlaceGroup: (placementId: string, groupKey: string) => boolean;
  canReorderRow: boolean;
  onMoveAdjacentRow: (placementId: string, previous: boolean) => void;
  onMoveColumn?: (propertyId: string, targetId: string, side: 'before' | 'after') => void;
  onAggregate?: (propertyId: string, aggregation: DbViewAggregation | '') => void;
}

const ROW_TYPE = 'application/x-quilt-timeline-row';
const COLUMN_TYPE = 'application/x-quilt-timeline-column';

export function timelineRowInsertSide(row: HTMLElement, clientY: number): TimelinePlacement['side'] {
  const bounds = row.getBoundingClientRect();
  return clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

export function TimelineGroupHeader({
  group,
  columnCount,
  placeholder = false,
  dropTarget,
  onDragOver,
  onDrop,
}: {
  group: TimelineGroup;
  columnCount?: number;
  placeholder?: boolean;
  dropTarget?: boolean;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
}) {
  const { t } = useI18n();
  return (
    <div
      className="qdb-timeline-group"
      data-group-key={group.key}
      data-drop-target={dropTarget || undefined}
      role={columnCount ? 'row' : undefined}
      aria-hidden={placeholder || undefined}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {!placeholder && (
        <div
          className="qdb-timeline-group-label"
          role={columnCount ? 'cell' : undefined}
          aria-colspan={columnCount}
        >
          <button
            className="qdb-timeline-group-toggle"
            type="button"
            aria-expanded={group.expanded}
            onClick={group.toggle}
          >
            <ChevronDown size={15} aria-hidden="true" />
            <span>{group.label}</span>
          </button>
          <small>{group.count}</small>
          {group.add && (
            <button
              className="qdb-timeline-group-add"
              type="button"
              aria-label={t('dbx.addInGroup', { name: group.label })}
              onClick={group.add}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function TimelineTable({
  data,
  columns,
  lines,
  summaryRows,
  outline,
  actions,
  rowDiscussions,
  rowTitle,
  renderCell,
  conditionalColor,
  dropTarget,
  onDragOver,
  onDragLeave,
  onDrop,
  onOpenPlacement,
  onDropRow,
  canDragRow,
  canPlaceRow,
  canPlaceGroup,
  canReorderRow,
  onMoveAdjacentRow,
  onMoveColumn,
  onAggregate,
}: Props) {
  const { t } = useI18n();
  const dragPlacement = useRef<string | null>(null);
  const dragColumn = useRef<string | null>(null);
  const [tableDrop, setTableDrop] = useState<TimelineDrop>();
  const [columnDrop, setColumnDrop] = useState<{ propertyId: string; side: 'before' | 'after' }>();
  const drop = tableDrop ?? dropTarget;
  const groupDrop = drop && 'groupKey' in drop ? drop : undefined;
  const rowDrop = drop && 'placementId' in drop ? drop : undefined;
  const titleColumnIndex = columns.findIndex(({ property }) => property.type === 'title');
  const actionsColumnIndex = Math.max(0, titleColumnIndex);
  const hasSummary = !!onAggregate || columns.some(({ aggregation }) => !!aggregation);
  return (
    <div
      className="qdb-timeline-table"
      role="region"
      aria-label={t('dbx.timeline.tableColumns')}
      tabIndex={0}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div
        className="qdb-timeline-table-inner"
        role="table"
        style={
          {
            '--timeline-columns': columns
              .map((column) => `${timelineColumnWidth(column, column.property.type)}px`)
              .join(' '),
          } as CSSProperties
        }
      >
        <div className="qdb-timeline-table-row qdb-timeline-heading" role="row">
          {columns.map(({ property }) => (
            <div
              key={property.id}
              className="qdb-timeline-table-cell"
              data-property-id={property.id}
              data-insert={columnDrop?.propertyId === property.id ? columnDrop.side : undefined}
              role="columnheader"
              draggable={!!onMoveColumn}
              onDragStart={(event) => {
                if (!onMoveColumn) return;
                dragColumn.current = property.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(COLUMN_TYPE, property.id);
              }}
              onDragOver={(event) => {
                if (!dragColumn.current || dragColumn.current === property.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                setColumnDrop({
                  propertyId: property.id,
                  side: event.clientX < rect.left + rect.width / 2 ? 'before' : 'after',
                });
              }}
              onDrop={(event) => {
                const moved = event.dataTransfer.getData(COLUMN_TYPE);
                if (!moved) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                onMoveColumn?.(
                  moved,
                  property.id,
                  event.clientX < rect.left + rect.width / 2 ? 'before' : 'after',
                );
                setColumnDrop(undefined);
              }}
              onDragEnd={() => {
                dragColumn.current = null;
                setColumnDrop(undefined);
              }}
            >
              {property.name}
            </div>
          ))}
        </div>
        {lines.map((line) => {
          if (line.kind === 'group') {
            const groupKey = line.group.key;
            return (
              <TimelineGroupHeader
                key={`group:${groupKey}`}
                group={line.group}
                columnCount={columns.length}
                dropTarget={groupDrop?.groupKey === groupKey}
                onDragOver={(event) => {
                  if (!dragPlacement.current) return;
                  if (!canPlaceGroup(dragPlacement.current, groupKey)) {
                    setTableDrop(undefined);
                    return;
                  }
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setTableDrop({ groupKey });
                }}
                onDrop={(event) => {
                  const moved = event.dataTransfer.getData(ROW_TYPE);
                  if (!moved || moved !== dragPlacement.current || !canPlaceGroup(moved, groupKey))
                    return;
                  event.preventDefault();
                  dragPlacement.current = null;
                  setTableDrop(undefined);
                  onDropRow(moved, { groupKey });
                }}
              />
            );
          }
          const { row, groupKey, placementId } = line;
          const title = rowTitle(row);
          const entry = outline?.entries.get(row.id);
          const color = conditionalColor?.(row)?.row;
          return (
            <div
              key={placementId}
              className="qdb-timeline-table-row"
              data-row-id={row.id}
              data-conditional-color={color}
              data-group-key={groupKey}
              data-placement-id={placementId}
              data-subitem-depth={entry?.depth}
              data-insert={rowDrop?.placementId === placementId ? rowDrop.side : undefined}
              role="row"
              onContextMenu={rowDiscussions?.canComment ? openRowDiscussionMenu : undefined}
              onDragOver={(event) => {
                if (!dragPlacement.current || !canPlaceRow(dragPlacement.current, placementId)) {
                  if (dragPlacement.current) setTableDrop(undefined);
                  return;
                }
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setTableDrop({
                  placementId,
                  side: timelineRowInsertSide(event.currentTarget, event.clientY),
                });
              }}
              onDrop={(event) => {
                const moved = event.dataTransfer.getData(ROW_TYPE);
                if (!moved || moved !== dragPlacement.current || !canPlaceRow(moved, placementId))
                  return;
                event.preventDefault();
                dragPlacement.current = null;
                onDropRow(moved, {
                  placementId,
                  side: timelineRowInsertSide(event.currentTarget, event.clientY),
                });
                setTableDrop(undefined);
              }}
            >
              {columns.map(({ property }, columnIndex) => (
                <div
                  key={property.id}
                  className="qdb-timeline-table-cell"
                  role="cell"
                  data-property-id={property.id}
                  data-conditional-color={color}
                >
                  {columnIndex === 0 && canDragRow(placementId) && (
                    <button
                      type="button"
                      className="qdb-timeline-grip"
                      draggable
                      aria-label={t('dbx.timeline.reorderRow', { title })}
                      onDragStart={(event) => {
                        dragPlacement.current = placementId;
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData(ROW_TYPE, placementId);
                      }}
                      onDragEnd={() => {
                        dragPlacement.current = null;
                        setTableDrop(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (!canReorderRow || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'))
                          return;
                        event.preventDefault();
                        onMoveAdjacentRow(placementId, event.key === 'ArrowUp');
                      }}
                    >
                      <GripVertical size={13} />
                    </button>
                  )}
                  {titleColumnIndex < 0 && columnIndex === 0 && onOpenPlacement && (
                    <button
                      className="qdb-timeline-grip"
                      type="button"
                      onClick={() => onOpenPlacement(line)}
                      aria-label={t('dbx.openRow', { name: title })}
                    >
                      <ArrowUpRight size={13} />
                    </button>
                  )}
                  {columnIndex === actionsColumnIndex && entry && outline && (
                    <SubItemToggle
                      name={title}
                      depth={entry.depth}
                      count={entry.childCount}
                      expanded={!outline.collapsed.has(row.id)}
                      onToggle={() => outline.toggle(row.id)}
                    />
                  )}
                  {property.type === 'title' ? (
                    <button
                      className="qdb-timeline-row-title"
                      type="button"
                      disabled={!onOpenPlacement}
                      onClick={() => onOpenPlacement?.(line)}
                    >
                      {title}
                    </button>
                  ) : (
                    renderCell(row, property)
                  )}
                  {columnIndex === actionsColumnIndex && (
                    <RowDiscussionMarker discussions={rowDiscussions} row={row} name={title} />
                  )}
                  {columnIndex === actionsColumnIndex && actions?.(row)}
                </div>
              ))}
            </div>
          );
        })}
        {hasSummary && (
          <div className="qdb-timeline-table-row qdb-timeline-totals" role="row">
            {columns.map(({ property, aggregation }) => (
              <div key={property.id} className="qdb-timeline-table-cell" role="cell">
                <ColumnCalculation
                  property={property}
                  operation={aggregation}
                  values={summaryRows.map((row) => rowValue(data, row, property))}
                  onChange={onAggregate ? (value) => onAggregate(property.id, value) : undefined}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
