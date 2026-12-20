import type { ComponentPropsWithoutRef } from 'react';
import { DATABASE_RELATIVE_DATE_UNITS } from '../../../../worker/src/lib/database-date-filter';
import type { DbFilter, DbProperty, DbRelativeDate } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import './database-date-filter.css';

const POINTS = [
  ['today', 'day', 0],
  ['tomorrow', 'day', 1],
  ['yesterday', 'day', -1],
  ['weekAgo', 'week', -1],
  ['weekAhead', 'week', 1],
  ['monthAgo', 'month', -1],
  ['monthAhead', 'month', 1],
] as const;

function OperandInput({ value, commit, immediate, ...props }: Omit<ComponentPropsWithoutRef<'input'>, 'value' | 'onChange'> & {
  value: string;
  commit: (value: string) => void;
  immediate?: boolean;
}) {
  return immediate ? (
    <input {...props} key={value} defaultValue={value}
      onBlur={(event) => {
        if (!event.currentTarget.validity.valid) event.currentTarget.value = value;
        else if (event.currentTarget.value !== value) commit(event.currentTarget.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (event.currentTarget.reportValidity()) event.currentTarget.blur();
      }} />
  ) : <input {...props} value={value} onChange={(event) => commit(event.currentTarget.value)} />;
}

export function DatabaseDateFilterValue({ filter, property, disabled, immediate, update }: {
  filter: DbFilter;
  property?: DbProperty;
  disabled?: boolean;
  immediate?: boolean;
  update: (patch: Partial<DbFilter>) => void;
}) {
  const { t } = useI18n();
  const relative = filter.relativeDate;
  const dateOperand = (value: string | undefined, label: string, commit: (value: string) => void, limits?: { min?: string; max?: string }) => (
    <OperandInput type="date" aria-label={label} value={value ?? ''} commit={commit} immediate={immediate}
      disabled={disabled} {...limits} />
  );
  const setRelative = (relativeDate: DbRelativeDate) => update({ relativeDate, value: undefined, dateRange: undefined });
  const choosePoint = (value: string) => {
    const preset = POINTS.find(([id]) => id === value);
    if (preset) setRelative({ kind: 'point', unit: preset[1], offset: preset[2] });
    else if (value === 'custom') update({ relativeDate: undefined });
  };
  let valueEditor;
  if (filter.operator === 'is_relative') {
    const isWindow = relative?.kind === 'window';
    const direction = isWindow ? (relative.direction === 'past' ? 'past' : 'next') : 'this';
    const unit = relative?.unit ?? 'week';
    const count = isWindow ? relative.count : 1;
    const setWindow = (way: string, nextUnit: DbRelativeDate['unit'], nextCount: number) =>
      setRelative(way === 'this' ? { kind: 'current', unit: nextUnit }
        : { kind: 'window', unit: nextUnit, direction: way === 'past' ? 'past' : 'future', count: nextCount });
    valueEditor = (
      <div className="qdb-date-filter-window">
        <select aria-label={t('dbx.dateFilter.direction')} value={direction} disabled={disabled}
          onChange={(event) => setWindow(event.currentTarget.value, unit, count)}>
          {(['past', 'this', 'next'] as const).map((value) => <option key={value} value={value}>{t(`dbx.dateFilter.${value}`)}</option>)}
        </select>
        {direction !== 'this' && (
          <OperandInput type="number" min={1} step={1} required aria-label={t('dbx.dateFilter.count')} value={String(count)} immediate
            disabled={disabled} commit={(value) => {
              const nextCount = Number(value);
              if (Number.isSafeInteger(nextCount) && nextCount > 0) setWindow(direction, unit, nextCount);
            }} />
        )}
        <select aria-label={t('dbx.dateFilter.unit')} value={unit} disabled={disabled}
          onChange={(event) => setWindow(direction, event.currentTarget.value as DbRelativeDate['unit'], count)}>
          {DATABASE_RELATIVE_DATE_UNITS.map((value) => <option key={value} value={value}>{t(`dbx.dateFilter.unit.${value}`)}</option>)}
        </select>
      </div>
    );
  } else if (filter.operator === 'is_between') {
    const updateRange = (side: 'start' | 'end', value: string) => {
      const start = side === 'start' ? value || undefined : filter.dateRange?.start;
      const end = side === 'end' ? value || undefined : filter.dateRange?.end;
      update({ dateRange: start || end ? { start, end } : undefined });
    };
    valueEditor = (
      <div className="qdb-date-filter-range">
        {dateOperand(filter.dateRange?.start, t('dbx.dateFilter.start'), (value) => updateRange('start', value), { max: filter.dateRange?.end })}
        {dateOperand(filter.dateRange?.end, t('dbx.dateFilter.end'), (value) => updateRange('end', value), { min: filter.dateRange?.start })}
      </div>
    );
  } else {
    const isPoint = relative?.kind === 'point';
    const point = isPoint ? POINTS.find(([, unit, offset]) => unit === relative.unit && offset === relative.offset)?.[0] : 'custom';
    valueEditor = (
      <div className="qdb-date-filter-point">
        <select aria-label={t('dbx.dateFilter.point')} value={point ?? 'existing'} disabled={disabled}
          onChange={(event) => choosePoint(event.currentTarget.value)}>
          {isPoint && !point && (
            <option value="existing">{t('dbx.dateFilter.existingOffset', { count: relative.offset, unit: t(`dbx.dateFilter.unit.${relative.unit}`) })}</option>
          )}
          {POINTS.map(([id]) => <option key={id} value={id}>{t(`dbx.dateFilter.point.${id}`)}</option>)}
          <option value="custom">{t('dbx.dateFilter.point.custom')}</option>
        </select>
        {!isPoint && dateOperand(typeof filter.value === 'string' ? filter.value.slice(0, 10) : undefined,
          t('dbx.filterValue'), (value) => update({ value: value || undefined }))}
      </div>
    );
  }
  return (
    <div className="qdb-date-filter-operands" data-database-date-filter="">
      {valueEditor}
      {(property?.type === 'date' || property?.type === 'formula' || property?.type === 'rollup') && (
        <select aria-label={t('dbx.dateFilter.endpoint')} value={filter.dateEndpoint ?? 'start'} disabled={disabled}
          onChange={(event) => update({ dateEndpoint: event.currentTarget.value as DbFilter['dateEndpoint'] })}>
          <option value="start">{t('dbx.dateFilter.endpoint.start')}</option>
          <option value="end">{t('dbx.dateFilter.endpoint.end')}</option>
        </select>
      )}
    </div>
  );
}
