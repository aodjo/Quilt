import { ArrowDownUp, ChevronDown, ListTree, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { countFilterExpressions, filterConditions, isFilterGroup } from '../../../../worker/src/lib/database-filters';
import { DATABASE_FILTER_LIMIT, type DbFilterExpression, type DbFilterGroup } from '../../../../worker/src/lib/database-types';
import type { DbProperty, DbSort } from '../../lib/api';
import { useI18n } from '../../i18n';
import { ColumnFilterChip } from './ColumnFilterChip';
import { DatabaseFilterSettings } from './DatabaseFilterSettings';
import type { CellChoice } from './CellValue';

export function ColumnQuickSettings({ filters, sorts, properties, computedDates, choices, openFilter,
  showFilters = true, addFilter, changed, saving, onFilter, onRemoveFilter, onSortSettings, onReset, onSave }: {
  filters: DbFilterExpression[];
  sorts?: DbSort[];
  properties: DbProperty[];
  computedDates: ReadonlySet<string>;
  choices: Record<string, CellChoice[]>;
  openFilter?: { filterId: string; request: string };
  showFilters?: boolean;
  addFilter?: ReactNode;
  changed: boolean;
  saving: boolean;
  onFilter: (filter: DbFilterExpression) => void;
  onRemoveFilter: (id: string) => void;
  onSortSettings: () => void;
  onReset: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const byId = new Map(properties.map((property) => [property.id, property]));
  return (
    <>
      {showFilters && filters.map((filter) => {
        const openRequest = openFilter?.filterId === filter.id ? openFilter.request : undefined;
        if (isFilterGroup(filter)) return <AdvancedFilterChip key={filter.id} filter={filter}
          properties={properties} computedDates={computedDates} choices={choices} openRequest={openRequest}
          capacity={DATABASE_FILTER_LIMIT - countFilterExpressions(filters)}
          onChange={onFilter} onRemove={() => onRemoveFilter(filter.id)} />;
        const property = byId.get(filter.propertyId);
        if (!property) return null;
        const columnChoices = ['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type)
          ? choices[property.id] ?? [] : undefined;
        return (
          <ColumnFilterChip key={filter.id} filter={filter} property={property} choices={columnChoices}
            computedDate={computedDates.has(property.id)} openRequest={openRequest}
            onChange={onFilter} onRemove={() => onRemoveFilter(filter.id)} />
        );
      })}
      {showFilters && addFilter}
      {sorts?.map(({ propertyId, direction }) => {
        const property = byId.get(propertyId);
        return property && <button type="button" key={propertyId} className="qdb-quick-filter-chip" onClick={onSortSettings}>
          <ArrowDownUp size={13} aria-hidden="true" /> {property.name}
          <span>{t(direction === 'asc' ? 'dbx.ascending' : 'dbx.descending')}</span>
        </button>;
      })}
      {changed && (
        <div className="qdb-quick-view-actions">
          <button type="button" className="qdb-text-button" disabled={saving} onClick={onReset}>
            {t('dbx.header.resetView')}
          </button>
          <button type="button" className="qdb-text-button" disabled={saving} onClick={onSave}>
            {t('dbx.header.saveForEveryone')}
          </button>
        </div>
      )}
    </>
  );
}

function AdvancedFilterChip({ filter, properties, computedDates, choices, openRequest, capacity, onChange, onRemove }: {
  filter: DbFilterGroup;
  properties: DbProperty[];
  computedDates: ReadonlySet<string>;
  choices: Record<string, CellChoice[]>;
  openRequest?: string;
  capacity: number;
  onChange: (filter: DbFilterGroup) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (openRequest && !panel.current?.matches(':popover-open')) panel.current?.showPopover();
  }, [openRequest]);

  return <>
    <button ref={trigger} type="button" className="qdb-quick-filter-chip" popoverTarget={id} aria-haspopup="dialog">
      <ListTree size={13} aria-hidden="true" />
      {t('dbx.header.filterRuleCount', { count: filterConditions(filter.filters).length })}
      <ChevronDown size={13} aria-hidden="true" />
    </button>
    <div ref={panel} id={id} className="qdb-advanced-filter" popover="auto" role="dialog"
      aria-label={t('dbx.header.advancedFilter')}
      onBeforeToggle={(event) => {
        if (event.newState !== 'open' || !trigger.current) return;
        const anchor = trigger.current.getBoundingClientRect();
        const style = event.currentTarget.style;
        const below = innerHeight - anchor.bottom;
        const openBelow = below >= 220 || below >= anchor.top;
        style.left = `clamp(8px, ${anchor.left}px, calc(100vw - min(540px, 100vw - 16px) - 8px))`;
        style.top = openBelow ? `${anchor.bottom + 6}px` : 'auto';
        style.bottom = openBelow ? 'auto' : `${innerHeight - anchor.top + 6}px`;
        style.maxHeight = `${(openBelow ? below : anchor.top) - 14}px`;
      }}>
      <DatabaseFilterSettings filters={filter.filters} mode={filter.mode} properties={properties}
        computedDateProperties={computedDates} choices={choices} depth={2} capacity={capacity}
        onChange={(filters, mode) => onChange({ ...filter, filters, mode })} />
      <button type="button" className="qdb-text-button" onClick={onRemove}>
        <X size={14} aria-hidden="true" /> {t('dbx.filter.removeGroup')}
      </button>
    </div>
  </>;
}
