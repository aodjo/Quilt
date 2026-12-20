import { useId, useRef, useState } from 'react';
import { ArrowDownUp, GripVertical, Plus, Trash2, X } from 'lucide-react';
import { DATABASE_SORT_LIMIT, databaseSortPropertyAllowed } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import type { DbProperty, DbSort } from '../../lib/api';
import { DatabasePropertyChoices } from './DatabasePropertyChoices';
import { positionPropertyPopover } from './propertyPopover';

export interface DatabaseSortControlProps {
  scope: string;
  sorts: readonly DbSort[];
  run: () => void;
  quick?: { properties: readonly DbProperty[]; onChange: (sorts: DbSort[]) => void };
}

export function DatabaseSortControl({ sorts, run, quick }: DatabaseSortControlProps) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const draggedProperty = useRef<string | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const label = t('dbx.sorts');
  const remaining = quick?.properties.filter((property) =>
    databaseSortPropertyAllowed(property) && !sorts.some(({ propertyId }) => propertyId === property.id)) ?? [];
  const canAdd = remaining.length > 0 && sorts.length < DATABASE_SORT_LIMIT;
  const choosing = !sorts.length || adding;
  const remove = (remainingSorts: DbSort[]) => {
    if (!remainingSorts.length) panel.current?.hidePopover();
    quick?.onChange(remainingSorts);
  };
  const replace = (index: number, sort: DbSort) => quick?.onChange(sorts.map((entry, at) => at === index ? sort : entry));
  const move = (propertyId: string, target: number) => {
    const index = sorts.findIndex((sort) => sort.propertyId === propertyId);
    if (index < 0 || target < 0 || target >= sorts.length || target === index) return;
    const order = [...sorts];
    const [rule] = order.splice(index, 1);
    order.splice(target, 0, rule);
    quick?.onChange(order);
  };

  return <>
    <button ref={trigger} type="button" className="qdb-tool-icon" data-database-tool="sorts"
      data-active={sorts.length > 0 || undefined}
      aria-label={label} title={label} aria-haspopup="dialog"
      aria-description={sorts.length ? t('dbx.header.appliedCount', { count: sorts.length }) : undefined}
      popoverTarget={quick ? id : undefined} aria-controls={quick ? id : undefined}
      aria-expanded={quick ? open : undefined} onClick={quick ? undefined : run}>
      <ArrowDownUp size={16} aria-hidden="true" />
    </button>
    {quick && <div ref={panel} id={id} className="qdb-property-popover qdb-sort-popover" data-database-sort-picker=""
      data-sort-rules={!choosing || undefined} popover="auto" role="dialog" aria-label={label}
      onBeforeToggle={(event) => {
        if (event.newState === 'open' && trigger.current) positionPropertyPopover(event.currentTarget, trigger.current);
      }}
      onToggle={({ newState }) => {
        setOpen(newState === 'open');
        if (newState === 'closed') setAdding(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && adding && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          setAdding(false);
          trigger.current?.focus();
        }
      }}>
      {open && (choosing ? <>
        <DatabasePropertyChoices label={t('dbx.header.chooseSortProperty')} listLabel={label}
          properties={remaining} onSelect={(property) => {
            if (!canAdd) return;
            quick.onChange([...sorts, { propertyId: property.id, direction: 'asc' }]);
            setAdding(false);
            trigger.current?.focus();
          }} />
        {adding && <button type="button" onClick={() => setAdding(false)}>{t('dbx.cancel')}</button>}
      </> : <>
        <div className="qdb-sort-rules">
          {sorts.map((sort, index) => {
            const selected = quick.properties.find(({ id }) => id === sort.propertyId);
            const name = selected?.name ?? t('dbx.filter.propertyUnavailable');
            return <div key={sort.propertyId} className="qdb-sort-rule" data-sort-property={sort.propertyId}
              onDragOver={(event) => { if (draggedProperty.current) event.preventDefault(); }}
              onDrop={(event) => {
                if (!draggedProperty.current) return;
                event.preventDefault();
                move(draggedProperty.current, index);
                draggedProperty.current = undefined;
              }}>
              {sorts.length > 1 && <button type="button" className="qdb-sort-handle" draggable
                aria-label={t('dbx.header.reorderSort', { name })} aria-keyshortcuts="ArrowUp ArrowDown"
                onDragStart={(event) => {
                  draggedProperty.current = sort.propertyId;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', sort.propertyId);
                }}
                onDragEnd={() => { draggedProperty.current = undefined; }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                  event.preventDefault();
                  move(sort.propertyId, index + (event.key === 'ArrowUp' ? -1 : 1));
                }}>
                <GripVertical size={14} aria-hidden="true" />
              </button>}
              <select aria-label={t('dbx.sortProperty')} value={sort.propertyId}
                onChange={(event) => replace(index, { ...sort, propertyId: event.currentTarget.value })}>
                <option value={sort.propertyId}>{name}</option>
                {remaining.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
              <select aria-label={t('dbx.direction')} value={sort.direction}
                onChange={(event) => replace(index, { ...sort, direction: event.currentTarget.value === 'desc' ? 'desc' : 'asc' })}>
                <option value="asc">{t('dbx.ascending')}</option>
                <option value="desc">{t('dbx.descending')}</option>
              </select>
              <button type="button" className="qdb-sort-remove" aria-label={t('dbx.removeSort')} title={t('dbx.removeSort')}
                onClick={() => remove(sorts.filter((_, at) => at !== index))}>
                <X size={15} aria-hidden="true" />
              </button>
            </div>;
          })}
        </div>
        <div className="qdb-sort-actions">
          {canAdd && <button type="button" onClick={() => setAdding(true)}>
            <Plus size={14} aria-hidden="true" /> {t('dbx.addSort')}
          </button>}
          <button type="button" onClick={() => remove([])}>
            <Trash2 size={14} aria-hidden="true" /> {t('dbx.header.clearSorts')}
          </button>
        </div>
      </>)}
    </div>}
  </>;
}
