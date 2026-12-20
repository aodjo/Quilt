import { useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import type { DbProperty, DbRow, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { groupBucketCellValue, type GroupBucket } from '../../lib/databaseGrouping';
import { useDatabasePeekOrder, type DatabasePeekOrder } from './useDatabasePeekOrder';
import './database-groups.css';

export type DatabaseCardRowDrag = Pick<
  HTMLAttributes<HTMLElement>,
  'draggable' | 'onDragStart' | 'onDragEnd'
>;

type CardLayout = 'gallery' | 'list';
export type RenderDatabaseCard = (row: DbRow, drag?: DatabaseCardRowDrag, group?: GroupBucket, rememberGroup?: () => void) => ReactNode;

interface CardRowsProps {
  layout: CardLayout;
  peekOrder?: RefObject<DatabasePeekOrder | undefined>;
  renderRow: RenderDatabaseCard;
}

export function DatabaseCardRows({ layout, peekOrder, rows, renderRow }: CardRowsProps & { rows: DbRow[] }) {
  useDatabasePeekOrder(peekOrder, { sections: [{ id: layout, rows }] });
  return <div className={layout === 'gallery' ? 'qdb-gallery' : 'qdb-list'}>
    {rows.map((row) => renderRow(row))}
  </div>;
}

interface Props extends CardRowsProps {
  property: DbProperty;
  groups: (GroupBucket & { count: number })[];
  limit: number;
  onLoadMore: () => void;
  onAdd?: (cells: Record<string, DbValue>) => void;
  groupValue: (row: DbRow) => DbValue;
  canDragRow: (row: DbRow) => boolean;
  onUpdate?: (row: DbRow, cells: Record<string, DbValue>) => void;
}

export function DatabaseCardGroups({
  layout,
  property,
  groups,
  limit,
  peekOrder,
  renderRow,
  onLoadMore,
  onAdd,
  groupValue,
  canDragRow,
  onUpdate,
}: Props) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const [dragSource, setDragSource] = useState<{ key: string; rowId: string }>();
  const [dropTarget, setDropTarget] = useState<string>();
  const preferredSection = useRef<string>(undefined);

  const toggle = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const expandedRows = new Set<string>();
  for (const group of groups) {
    if (collapsed.has(group.key)) continue;
    for (const row of group.rows) expandedRows.add(row.id);
  }
  const loadedRows = new Set([...expandedRows].slice(0, limit));
  const sections = groups.map((group) => {
    const expanded = !collapsed.has(group.key);
    return { group, expanded, rows: expanded ? group.rows.filter(({ id }) => loadedRows.has(id)) : [] };
  });
  useDatabasePeekOrder(peekOrder, {
    preferredSection,
    sections: sections.map(({ group, rows }) => ({ id: group.key, rows })),
  });
  if (!groups.length) return <p className="qdb-empty">{t('dbx.group.noneVisible')}</p>;
  const seeds = new Map(groups.map((group) => [group.key, groupBucketCellValue(property, group)]));
  const destinationCount = [...seeds.values()].filter((seed) => seed !== undefined).length;
  const sourceGroup = groups.find(({ key }) => key === dragSource?.key);
  const sourceRow = sourceGroup?.rows.find(({ id }) => id === dragSource?.rowId);
  const finishDrag = () => {
    setDragSource(undefined);
    setDropTarget(undefined);
  };
  return (
    <div className="qdb-card-groups">
      {sections.map(({ group, expanded, rows }) => {
        const { key, label, count } = group;
        const seed = seeds.get(key);
        const hasDestination = destinationCount > Number(seed !== undefined);
        const addLabel = t('dbx.addInGroup', { name: label });
        const dropValue = onUpdate && sourceRow && sourceGroup && sourceGroup.key !== key
          ? groupBucketCellValue(property, group, groupValue(sourceRow), sourceGroup)
          : undefined;
        return (
          <section
            key={key}
            className="qdb-card-group"
            aria-label={label}
            data-group-key={key}
            data-drop-target={dropTarget === key || undefined}
            onDragOver={(event) => {
              if (dropValue === undefined) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropTarget(key);
            }}
            onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                setDropTarget((current) => current === key ? undefined : current);
              }
            }}
            onDrop={(event) => {
              if (!sourceRow || dropValue === undefined || !onUpdate) return;
              event.preventDefault();
              finishDrag();
              if (!expanded) toggle(key);
              onUpdate(sourceRow, { [property.id]: dropValue });
            }}
          >
            <header>
              <button
                type="button"
                className="qdb-card-group-toggle"
                aria-expanded={expanded}
                onClick={() => toggle(key)}
              >
                <ChevronDown size={15} aria-hidden="true" />
                <span title={label}>{label}</span>
                <small>{count}</small>
              </button>
              {onAdd && seed !== undefined && (
                <button
                  type="button"
                  className="qdb-card-group-add"
                  aria-label={addLabel}
                  title={addLabel}
                  onClick={() => {
                    if (!expanded) toggle(key);
                    onAdd({ [property.id]: seed });
                  }}
                >
                  <Plus size={15} aria-hidden="true" />
                </button>
              )}
            </header>
            {expanded && rows.length > 0 && (
              <div className={layout === 'gallery' ? 'qdb-gallery' : 'qdb-list'}>
                {rows.map((row) =>
                  renderRow(
                    row,
                    onUpdate && hasDestination && canDragRow(row)
                      ? {
                          draggable: true,
                          onDragStart: (event) => {
                            event.dataTransfer.effectAllowed = 'move';
                            event.dataTransfer.setData('application/x-quilt-card-row', row.id);
                            setDragSource({ key, rowId: row.id });
                          },
                          onDragEnd: finishDrag,
                        }
                      : undefined,
                    group,
                    () => { preferredSection.current = key; },
                  ),
                )}
              </div>
            )}
          </section>
        );
      })}
      {expandedRows.size > limit && (
        <button type="button" className="qdb-load-more" onClick={onLoadMore}>
          {t('dbx.loadMore', { count: expandedRows.size - limit })}
        </button>
      )}
    </div>
  );
}
