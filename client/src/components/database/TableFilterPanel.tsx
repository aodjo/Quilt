import { useRef, useState } from 'react';
import { GripVertical, Plus, X } from 'lucide-react';
import { countFilterExpressions, isFilterGroup } from '../../../../worker/src/lib/database-filters';
import { DATABASE_FILTER_LIMIT, type DbFilterExpression, type DbProperty } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { advancedColumnFilter, newColumnFilter } from '../../lib/databaseColumnFilters';
import type { CellChoice } from './CellValue';
import { ColumnFilterChip } from './ColumnFilterChip';
import { AdvancedFilterChip } from './ColumnQuickSettings';
import { DatabasePropertyChoices } from './DatabasePropertyChoices';

export interface TableFilters {
  filters: DbFilterExpression[];
  onChange: (filters: DbFilterExpression[]) => void;
}

export function TableFilterPanel({ filters, onChange, properties, choices, computedDates, picking, onPick }: TableFilters & {
  properties: DbProperty[];
  choices: Record<string, CellChoice[]>;
  computedDates: ReadonlySet<string>;
  picking: boolean;
  onPick: (picking: boolean) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState<{ id: string; request: string }>();
  const dragged = useRef<string | null>(null);
  const capacity = DATABASE_FILTER_LIMIT - countFilterExpressions(filters);
  const group = filters.find(isFilterGroup);
  const show = (filter: DbFilterExpression, next: DbFilterExpression[]) => {
    onChange(next);
    onPick(false);
    setOpen({ id: filter.id, request: crypto.randomUUID() });
  };
  const move = (id: string, target: number) => {
    const index = filters.findIndex((filter) => filter.id === id);
    if (index < 0 || index === target || target < 0 || target >= filters.length) return;
    const next = [...filters];
    next.splice(target, 0, ...next.splice(index, 1));
    onChange(next);
  };
  if (picking) {
    const unused = properties.filter((property) => !filters.some((filter) =>
      !isFilterGroup(filter) && filter.propertyId === property.id));
    return <>
      <DatabasePropertyChoices label={t('dbx.header.chooseFilterProperty')} listLabel={t('dbx.addFilter')}
        properties={unused} onSelect={(property) => {
          const filter = newColumnFilter(property, computedDates.has(property.id));
          show(filter, [...filters, filter]);
        }} />
      {!unused.length && <p role="status">{t('search.noResults')}</p>}
      <button type="button" className="qdb-filter-picker-advanced" disabled={!group && capacity < 2}
        onClick={() => {
          const advanced = advancedColumnFilter(filters, properties, computedDates);
          if (advanced) show(advanced, group ? filters : [...filters, advanced]);
        }}>
        <Plus size={15} />{t('dbx.header.addAdvancedFilter')}
      </button>
    </>;
  }
  return <>
    {filters.map((filter, index) => {
      const handlers = {
        openRequest: open?.id === filter.id ? open.request : undefined,
        onRemove: () => onChange(filters.filter((entry) => entry.id !== filter.id)),
        onChange: (next: DbFilterExpression) => onChange(filters.map((entry) => entry.id === filter.id ? next : entry)),
      };
      const property = !isFilterGroup(filter) && properties.find((entry) => entry.id === filter.propertyId);
      return <div key={filter.id} className="qdb-panel-filter"
        onDragOver={(event) => { if (dragged.current) event.preventDefault(); }}
        onDrop={(event) => {
          if (!dragged.current) return;
          event.preventDefault();
          move(dragged.current, index);
          dragged.current = null;
        }}>
        <button type="button" className="qdb-filter-grip" draggable disabled={filters.length < 2}
          aria-label={t('dbx.filter.reorder')} aria-keyshortcuts="ArrowUp ArrowDown"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            move(filter.id, index + (event.key === 'ArrowUp' ? -1 : 1));
          }}
          onDragStart={(event) => {
            dragged.current = filter.id;
            event.dataTransfer.setData('application/x-quilt-filter', filter.id);
            event.dataTransfer.effectAllowed = 'move';
          }}
          onDragEnd={() => { dragged.current = null; }}>
          <GripVertical size={15} />
        </button>
        {isFilterGroup(filter) ? <AdvancedFilterChip {...handlers} filter={filter} properties={properties}
          choices={choices} computedDates={computedDates} capacity={capacity} />
          : !property ? <button type="button" className="qdb-quick-filter-chip" onClick={handlers.onRemove}
            aria-label={t('dbx.removeFilter')}>
            {t('dbx.filter.propertyUnavailable')} <X size={13} />
          </button> : <ColumnFilterChip {...handlers} filter={filter} property={property} compact groupStatusOptions
            computedDate={computedDates.has(property.id)} choices={choices[property.id]}
            onAdvance={capacity > 0 || group ? () => {
              const advanced = group ? { ...group, filters: [...group.filters, filter] }
                : { type: 'group' as const, id: crypto.randomUUID(), mode: 'and' as const, filters: [filter] };
              show(advanced, group ? filters.filter((entry) => entry !== filter).map((entry) => entry === group ? advanced : entry)
                : filters.map((entry) => entry === filter ? advanced : entry));
            } : undefined} />}
      </div>;
    })}
    <button type="button" className="qdb-panel-add-filter" disabled={capacity <= 0} onClick={() => {
      setOpen(undefined);
      onPick(true);
    }}>
      <Plus size={16} />{t('dbx.addFilter')}
    </button>
  </>;
}
