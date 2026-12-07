import { useLayoutEffect, useRef } from 'react';
import { ChevronDown, Filter, X } from 'lucide-react';
import type { DbFilter, DbProperty } from '../../lib/api';
import { isCompleteDatabaseFilter } from '../../lib/databaseView';
import { columnFilterOperators } from '../../lib/databaseColumnFilters';
import { databaseDateFilterChange, isDatabaseDateFilterValue, isDatabaseDateProperty } from '../../lib/databaseDateFilters';
import { filterUsesValue } from '../../../../worker/src/lib/database-filters';
import { useI18n } from '../../i18n';
import { DatabaseFilterValue } from './DatabaseFilterSettings';
import type { CellChoice } from './CellValue';

export function ColumnFilterChip({
  filter,
  property,
  choices,
  computedDate = false,
  groupStatusOptions,
  openRequest,
  onChange,
  onRemove,
}: {
  filter: DbFilter;
  property: DbProperty;
  choices?: CellChoice[];
  computedDate?: boolean;
  groupStatusOptions?: boolean;
  openRequest?: string;
  onChange: (filter: DbFilter) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const operators = columnFilterOperators(property, computedDate);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const position = () => {
    const panel = popup.current,
      anchor = trigger.current;
    if (!panel || !anchor || !panel.matches(':popover-open')) return;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, innerWidth - panel.offsetWidth - 8));
    const top =
      rect.bottom + panel.offsetHeight + 8 <= innerHeight
        ? rect.bottom + 4
        : rect.top - panel.offsetHeight - 4;
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(8, top)}px`;
  };
  useLayoutEffect(() => {
    if (!openRequest) return;
    if (popup.current && !popup.current.matches(':popover-open')) popup.current.showPopover();
    position();
    const valueInput = Array.from(popup.current?.querySelectorAll<HTMLInputElement>('input') ?? [])
      .find((input) => input.getClientRects().length > 0);
    (valueInput ?? popup.current?.querySelector('select'))?.focus({ preventScroll: true });
  }, [openRequest]);
  const noValue = !filterUsesValue(filter.operator);
  const changeOperator = (operator: DbFilter['operator']) => {
    if (isDatabaseDateProperty(property) || computedDate || isDatabaseDateFilterValue(filter, property) ||
        isDatabaseDateFilterValue({ ...filter, operator }, property)) {
      onChange({ ...filter, ...databaseDateFilterChange(filter, operator) });
      return;
    }
    const statusTargets = property.type === 'status' && ['equals', 'not_equals'].includes(operator)
      ? filter.statusTargets ?? [] : undefined;
    onChange({ ...filter, operator, statusTargets, value: statusTargets || !filterUsesValue(operator) ? undefined : filter.value });
  };
  const selectedStatuses = filter.statusTargets?.map((target) => target.type === 'category' ? t(`dbx.statusCategory.${target.value}`)
    : property.options?.find(({ id }) => id === target.value)?.name ?? t('dbx.filter.statusUnavailable'));
  const label = selectedStatuses?.length ? selectedStatuses.join(', ') : !noValue && typeof filter.value === 'string'
    ? property.options?.find(({ id }) => id === filter.value)?.name ?? choices?.find(({ id }) => id === filter.value)?.title ?? filter.value
    : t(`dbx.operator.${filter.operator}`);
  const id = `qdb-filter-${filter.id}`;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="qdb-quick-filter-chip"
        popoverTarget={id}
        aria-haspopup="dialog"
      >
        <Filter size={13} aria-hidden="true" />
        {property.name}
        {isCompleteDatabaseFilter(filter) && (
          <span>{label}</span>
        )}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <div
        ref={popup}
        id={id}
        className="qdb-quick-filter-popover"
        popover="auto"
        role="dialog"
        aria-label={t('dbx.header.filterFor', { name: property.name })}
        onBeforeToggle={(event) => {
          if (event.newState !== 'open' || !trigger.current) return;
          const rect = trigger.current.getBoundingClientRect();
          event.currentTarget.style.left = `clamp(8px, ${rect.left}px, calc(100vw - min(272px, 100vw - 16px) - 8px))`;
          event.currentTarget.style.top = `${rect.bottom + 4}px`;
        }}
        onToggle={position}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
              event.target instanceof HTMLInputElement && ['text', 'number'].includes(event.target.type) &&
              !event.target.closest('[data-status-filter-popover]')) event.currentTarget.hidePopover();
        }}
      >
        <div className="qdb-quick-filter-labels">
          <strong>{property.name}</strong>
          <select
            value={filter.operator}
            aria-label={t('dbx.condition')}
            onChange={(event) => changeOperator(event.currentTarget.value as DbFilter['operator'])}
          >
            {!operators.includes(filter.operator) && (
              <option value={filter.operator}>{t(`dbx.operator.${filter.operator}`)}</option>
            )}
            {operators.map((operator) => (
              <option key={operator} value={operator}>
                {t(`dbx.operator.${operator}`)}
              </option>
            ))}
          </select>
        </div>
        <DatabaseFilterValue filter={filter} property={property} choices={choices} computedDate={computedDate}
          groupStatusOptions={groupStatusOptions}
          inputType={property.type === 'number' ? 'number' : undefined} maxLength={1000} placeholder={t('dbx.filterValue')}
          update={(patch) => onChange({ ...filter, ...patch })} />
        <button type="button" className="qdb-column-action" onClick={onRemove}>
          <X size={15} aria-hidden="true" />
          {t('dbx.removeFilter')}
        </button>
      </div>
    </>
  );
}
