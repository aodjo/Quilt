import { useLayoutEffect, useRef } from 'react';
import { ChevronDown, Filter, X } from 'lucide-react';
import type { DbFilter, DbProperty } from '../../lib/api';
import { isCompleteDatabaseFilter } from '../../lib/databaseView';
import { useI18n } from '../../i18n';

const operators: DbFilter['operator'][] = [
  'contains',
  'not_contains',
  'equals',
  'not_equals',
  'starts_with',
  'ends_with',
  'is_empty',
  'is_not_empty',
];

export function TitleFilterChip({
  filter,
  property,
  openRequest,
  onChange,
  onRemove,
}: {
  filter: DbFilter;
  property: DbProperty;
  openRequest?: string;
  onChange: (filter: DbFilter) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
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
    popup.current?.showPopover();
    position();
    popup.current?.querySelector<HTMLElement>('input,select')?.focus();
  }, [openRequest]);
  const noValue = ['is_empty', 'is_not_empty'].includes(filter.operator);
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
          <span>{noValue ? t(`dbx.operator.${filter.operator}`) : String(filter.value)}</span>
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
      >
        <div className="qdb-quick-filter-labels">
          <strong>{property.name}</strong>
          <select
            value={filter.operator}
            aria-label={t('dbx.condition')}
            onChange={(event) =>
              onChange({ ...filter, operator: event.target.value as DbFilter['operator'] })
            }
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
        {!noValue && (
          <input
            type="text"
            value={String(filter.value ?? '')}
            maxLength={1000}
            aria-label={t('dbx.filterValue')}
            placeholder={t('dbx.filterValue')}
            onChange={(event) => onChange({ ...filter, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229)
                popup.current?.hidePopover();
            }}
          />
        )}
        <button type="button" className="qdb-column-action" onClick={onRemove}>
          <X size={15} aria-hidden="true" />
          {t('dbx.removeFilter')}
        </button>
      </div>
    </>
  );
}
