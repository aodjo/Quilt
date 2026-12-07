import { useId, useRef, useState } from 'react';
import { ChevronDown, ListTree, Plus, X } from 'lucide-react';
import {
  DATABASE_FILTER_DEPTH,
  DATABASE_FILTER_LIMIT,
  DATABASE_FILTER_OPERATORS,
  type DbFilter,
  type DbFilterExpression,
  type DbFilterGroup,
  type DbFilterMode,
  type DbProperty,
  type DbStatusCategory,
  type DbStatusFilterTarget,
} from '../../../../worker/src/lib/database-types';
import {
  countFilterExpressions,
  filterUsesValue,
  isFilterGroup,
} from '../../../../worker/src/lib/database-filters';
import { databaseDateFilterPropertyAllowed } from '../../../../worker/src/lib/database-date-filter';
import {
  DATABASE_STATUS_CATEGORIES,
  MAX_DATABASE_STATUS_FILTER_TARGETS,
  statusCategoryForOption,
} from '../../../../worker/src/lib/database-status';
import { useI18n } from '../../i18n';
import { normalizeSearch } from '../../lib/searchText';
import type { CellChoice } from './CellValue';
import {
  DATABASE_DATE_FILTER_OPERATORS, databaseDateFilterChange, defaultDatabaseDateFilter, isDatabaseDateFilterValue,
  isDatabaseDateProperty, isSpecialDateOperator, isTextDatabaseFormula,
} from '../../lib/databaseDateFilters';
import { DatabaseDateFilterValue } from './DatabaseDateFilterValue';

interface Props {
  filters: DbFilterExpression[];
  mode: DbFilterMode;
  properties: DbProperty[];
  computedDateProperties: ReadonlySet<string>;
  choices?: Record<string, CellChoice[]>;
  onChange: (filters: DbFilterExpression[], mode: DbFilterMode) => void;
}

interface GroupProps extends Props {
  depth: number;
  capacity: number;
  onRemove?: () => void;
}

function newGroup(filters: DbFilterExpression[] = []): DbFilterGroup {
  return { type: 'group', id: crypto.randomUUID(), mode: 'and', filters };
}

const isStatusEquality = (operator: DbFilter['operator']) =>
  operator === 'equals' || operator === 'not_equals';
const statusTargetKey = (target: DbStatusFilterTarget) => `${target.type}:${target.value}`;

function StatusFilterValue({
  filter,
  property,
  update,
  disabled,
  groupStatusOptions,
}: {
  filter: DbFilter;
  property?: DbProperty;
  update: (patch: Partial<DbFilter>) => void;
  disabled?: boolean;
  groupStatusOptions?: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const statusProperty = property?.type === 'status' ? property : undefined;
  const groups: Array<{
    type: string;
    title: string;
    entries: Array<{ target: DbStatusFilterTarget; label: string }>;
  }> = statusProperty ? [
    {
      type: 'category',
      title: t('dbx.filter.statusCategories'),
      entries: DATABASE_STATUS_CATEGORIES.map((category) => ({
        target: { type: 'category', value: category },
        label: t(`dbx.statusCategory.${category}`),
      })),
    },
    {
      type: 'option',
      title: t('dbx.filter.statusOptions'),
      entries: (statusProperty.options ?? []).map((option) => ({
        target: { type: 'option', value: option.id },
        label: option.name,
      })),
    },
  ] : [];
  const choices = new Map(groups.flatMap(({ entries }) => entries.map(({ target, label }) => (
    [statusTargetKey(target), label] as const
  ))));
  const legacyValue = typeof filter.value === 'string' ? filter.value : '';
  const legacyOption: DbStatusFilterTarget = { type: 'option', value: legacyValue };
  const selected = filter.statusTargets ?? (choices.has(statusTargetKey(legacyOption)) ? [legacyOption] : []);
  const selectedKeys = new Set(selected.map(statusTargetKey));
  const optionCategories = new Map(statusProperty?.options?.map((option) => [option.id, statusCategoryForOption(option)]));
  const categoryFor = (target: DbStatusFilterTarget) =>
    target.type === 'category' ? target.value : optionCategories.get(target.value);
  const categoryTarget = (value: DbStatusCategory): DbStatusFilterTarget => ({ type: 'category', value });
  const optionTarget = (value: string): DbStatusFilterTarget => ({ type: 'option', value });
  const membersOf = (category: DbStatusCategory) => (statusProperty?.options ?? [])
    .filter(({ id }) => optionCategories.get(id) === category).map(({ id }) => optionTarget(id));
  const explicitlySelected = (target: DbStatusFilterTarget) => selectedKeys.has(statusTargetKey(target));
  const checked = (target: DbStatusFilterTarget) => {
    const selectedDirectly = explicitlySelected(target);
    if (!groupStatusOptions || selectedDirectly) return selectedDirectly;
    const category = categoryFor(target);
    if (!category) return false;
    if (target.type === 'option') return explicitlySelected(categoryTarget(category));
    const members = membersOf(category);
    return members.length > 0 && members.every(explicitlySelected);
  };
  const unavailable = t('dbx.filter.statusUnavailable');
  const stale = selected.filter((target) => !choices.has(statusTargetKey(target)));
  if (stale.length) {
    groups.push({
      type: 'unavailable',
      title: unavailable,
      entries: stale.map((target) => ({ target, label: unavailable })),
    });
  }
  const shown = selected.map((target) => choices.get(statusTargetKey(target)) ?? unavailable).join(', ') ||
    (filter.statusTargets ? '' : legacyValue) || t('dbx.choose');
  const search = normalizeSearch(query);
  const displayedGroups = search ? groups.map((group) => ({
    ...group,
    entries: group.entries.filter(({ label }) => normalizeSearch(label).includes(search)),
  })) : groups;
  const toggle = (target: DbStatusFilterTarget) => {
    const category = categoryFor(target);
    const withoutCategory = () => selected.filter((item) => categoryFor(item) !== category);
    let next = explicitlySelected(target) ? selected.filter((item) => statusTargetKey(item) !== statusTargetKey(target))
      : [...selected, target];
    if (!groupStatusOptions) {
      update({ statusTargets: next, value: undefined });
      return;
    }
    if (target.type === 'category') {
      next = checked(target) ? withoutCategory() : [...withoutCategory(), target];
    } else if (category) {
      const group = categoryTarget(category);
      const members = membersOf(category);
      if (explicitlySelected(group)) {
        next = [...withoutCategory(), ...members.filter(({ value }) => value !== target.value)];
      } else if (!explicitlySelected(target) && members.every((item) => item.value === target.value || explicitlySelected(item))) {
        next = [...withoutCategory(), group];
      }
    }
    update({
      statusTargets: [...next.filter(({ type }) => type === 'category'), ...next.filter(({ type }) => type === 'option')],
      value: undefined,
    });
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="qdb-status-filter-trigger"
        data-status-filter-trigger=""
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-label={t('dbx.filterValue')}
        aria-describedby={`${id}-selection`}
        disabled={disabled}
      >
        <span id={`${id}-selection`} title={shown}>{shown}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div
        id={id}
        className="qdb-quick-filter-popover qdb-status-filter-popover"
        data-status-filter-popover=""
        popover="auto"
        role="dialog"
        aria-label={t('dbx.filterValue')}
        onToggle={(event) => {
          const popup = event.currentTarget;
          if (!popup.matches(':popover-open')) {
            setQuery('');
            return;
          }
          if (!trigger.current) return;
          const rect = trigger.current.getBoundingClientRect();
          const { width, height } = popup.getBoundingClientRect();
          popup.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - width - 8))}px`;
          popup.style.top = `${Math.max(8, rect.bottom + height + 12 <= innerHeight
            ? rect.bottom + 4
            : rect.top - height - 4)}px`;
          (popup.querySelector<HTMLInputElement>('input[type="search"]') ??
            popup.querySelector<HTMLInputElement>('input:checked') ??
            popup.querySelector<HTMLInputElement>('input'))?.focus();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.hidePopover();
          trigger.current?.focus();
        }}
      >
        {(statusProperty?.options?.length ?? 0) > 8 && (
          <input
            type="search"
            aria-label={t('dbx.cell.searchChoices')}
            placeholder={t('dbx.cell.searchChoices')}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
            }}
          />
        )}
        {displayedGroups.every(({ entries }) => !entries.length) && (
          <p className="qdb-empty">{t('dbx.cell.noChoices')}</p>
        )}
        {displayedGroups.map(({ type, title, entries }) => entries.length > 0 && (
          <fieldset key={type}>
            <legend>{title}</legend>
            {entries.map(({ target, label }) => {
              const key = statusTargetKey(target);
              const isChecked = checked(target);
              const partial = !!groupStatusOptions && target.type === 'category' &&
                !isChecked && membersOf(target.value).some(explicitlySelected);
              return (
                <label key={key}>
                  <input
                    type="checkbox"
                    data-status-filter-target={key}
                    checked={isChecked}
                    ref={(input) => { if (input) input.indeterminate = partial; }}
                    disabled={disabled || (!isChecked && selected.length >= MAX_DATABASE_STATUS_FILTER_TARGETS)}
                    onChange={() => toggle(target)}
                  />
                  <span>{label}</span>
                </label>
              );
            })}
          </fieldset>
        ))}
      </div>
    </>
  );
}

export function DatabaseFilterValue({
  filter, property, update, choices, disabled, inputType, commitOnBlur, computedDate, placeholder, maxLength, groupStatusOptions,
}: {
  filter: DbFilter;
  property?: DbProperty;
  update: (patch: Partial<DbFilter>) => void;
  choices?: CellChoice[];
  disabled?: boolean;
  inputType?: 'number' | 'date';
  commitOnBlur?: boolean;
  computedDate?: boolean;
  placeholder?: string;
  maxLength?: number;
  groupStatusOptions?: boolean;
}) {
  const { t } = useI18n();
  if (!filterUsesValue(filter.operator)) return null;
  if (isDatabaseDateFilterValue(filter, property, computedDate))
    return <DatabaseDateFilterValue filter={filter} property={property} disabled={disabled} immediate={commitOnBlur} update={update} />;
  if (isStatusEquality(filter.operator) && (property?.type === 'status' || filter.statusTargets !== undefined))
    return <StatusFilterValue filter={filter} property={property} update={update} disabled={disabled}
      groupStatusOptions={groupStatusOptions} />;
  const options = property?.options?.length
    ? property.options.map(({ id, name }) => ({ id, title: name }))
    : choices;
  const value = String(filter.value ?? '');
  if (options) {
    return (
      <select aria-label={t('dbx.filterValue')} value={value} disabled={disabled}
        onChange={(event) => update({ value: event.currentTarget.value, statusTargets: undefined })}>
        <option value="">{t('dbx.choose')}</option>
        {choices && value && !options.some(({ id }) => id === value) && (
          <option value={value}>{t('dbx.color.valueUnavailable')}</option>
        )}
        {options.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
      </select>
    );
  }
  const updateValue = (next: string) => update({ value: next, statusTargets: undefined });
  return (
    <input
      key={commitOnBlur ? `${filter.id}:${filter.operator}:${value}` : undefined}
      aria-label={t('dbx.filterValue')}
      type={inputType ?? (filter.operator === 'before' || filter.operator === 'after' ? 'date' : 'text')}
      step={inputType === 'number' ? 'any' : undefined}
      disabled={disabled}
      placeholder={placeholder}
      maxLength={maxLength}
      {...(commitOnBlur ? {
        defaultValue: value,
        onBlur: (event: React.FocusEvent<HTMLInputElement>) => {
          if (event.currentTarget.value !== value) updateValue(event.currentTarget.value);
        },
        onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.blur();
        },
      } : { value, onChange: (event: React.ChangeEvent<HTMLInputElement>) => updateValue(event.currentTarget.value) })}
    />
  );
}

function FilterRule({
  filter,
  properties,
  computedDateProperties,
  choices,
  update,
  wrap,
  remove,
}: {
  filter: DbFilter;
  properties: DbProperty[];
  computedDateProperties: ReadonlySet<string>;
  choices?: Record<string, CellChoice[]>;
  update: (patch: Partial<DbFilter>) => void;
  wrap?: () => void;
  remove: () => void;
}) {
  const { t } = useI18n();
  const property = properties.find((candidate) => candidate.id === filter.propertyId);
  const computedDate = computedDateProperties.has(filter.propertyId);
  const dateProperty = isDatabaseDateProperty(property) || computedDate;
  const operators = dateProperty ? DATABASE_DATE_FILTER_OPERATORS
    : DATABASE_FILTER_OPERATORS.filter((operator) => !isSpecialDateOperator(operator) ||
        (property && databaseDateFilterPropertyAllowed(property)));
  const changeProperty = (propertyId: string) => {
    const next = properties.find((candidate) => candidate.id === propertyId);
    const nextDate = defaultDatabaseDateFilter(next, computedDateProperties.has(propertyId));
    const nextStatus = next?.type === 'status';
    let operator = filter.operator;
    if (nextDate) operator = nextDate.operator;
    else if (nextStatus && !isStatusEquality(operator)) operator = 'equals';
    else if (!nextStatus && (isTextDatabaseFormula(next) || dateProperty || filter.relativeDate || filter.dateRange || isSpecialDateOperator(operator)))
      operator = 'contains';
    update({
      propertyId, operator,
      value: nextStatus || nextDate ? undefined : '',
      statusTargets: nextStatus ? [] : undefined,
      relativeDate: nextDate?.relativeDate,
      dateRange: undefined, dateEndpoint: nextDate?.dateEndpoint,
    });
  };
  return (
    <div className="qdb-rule qdb-filter-rule">
      <select
        aria-label={t('dbx.filterProperty')}
        value={filter.propertyId}
        onChange={(event) => changeProperty(event.currentTarget.value)}
      >
        {!property && (
          <option value={filter.propertyId}>{t('dbx.filter.propertyUnavailable')}</option>
        )}
        {properties.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <select
        aria-label={t('dbx.condition')}
        value={filter.operator}
        onChange={(event) => {
          const operator = event.currentTarget.value as DbFilter['operator'];
          if (dateProperty || isDatabaseDateFilterValue({ ...filter, operator }, property) || filter.relativeDate || filter.dateRange || filter.dateEndpoint) {
            update(databaseDateFilterChange(filter, operator));
            return;
          }
          update(filter.statusTargets && !isStatusEquality(operator)
            ? { operator, statusTargets: undefined, value: undefined }
            : { operator });
        }}
      >
        {!operators.some((operator) => operator === filter.operator) && (
          <option value={filter.operator}>{t(`dbx.operator.${filter.operator}`)}</option>
        )}
        {operators.map((operator) => (
          <option key={operator} value={operator}>
            {t(`dbx.operator.${operator}`)}
          </option>
        ))}
      </select>
      <DatabaseFilterValue filter={filter} property={property} choices={choices?.[filter.propertyId]}
        computedDate={computedDate} update={update} groupStatusOptions />
      <span className="qdb-filter-rule-actions">
        {wrap && (
          <button
            type="button"
            aria-label={t('dbx.filter.wrapGroup')}
            title={t('dbx.filter.wrapGroup')}
            onClick={wrap}
          >
            <ListTree size={15} aria-hidden="true" />
          </button>
        )}
        <button type="button" aria-label={t('dbx.removeFilter')} onClick={remove}>
          <X size={14} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

function FilterGroup({
  filters,
  mode,
  properties,
  computedDateProperties,
  choices,
  onChange,
  depth,
  capacity,
  onRemove,
}: GroupProps) {
  const { t } = useI18n();
  const nested = depth > 1;
  const canGroup = depth < DATABASE_FILTER_DEPTH && capacity > 0;
  const replace = (id: string, replacement: DbFilterExpression) =>
    onChange(
      filters.map((entry) => (entry.id === id ? replacement : entry)),
      mode,
    );
  const remove = (id: string) =>
    onChange(
      filters.filter((entry) => entry.id !== id),
      mode,
    );
  const addFilter = () => {
    const property = properties[0];
    if (!property || capacity <= 0) return;
    const date = defaultDatabaseDateFilter(property, computedDateProperties.has(property.id));
    onChange(
      [
        ...filters,
        {
          id: crypto.randomUUID(),
          propertyId: property.id,
          ...(date ?? (property.type === 'status'
            ? { operator: 'equals', statusTargets: [] }
            : { operator: 'contains', value: '' })),
        },
      ],
      mode,
    );
  };

  return (
    <div
      className={nested ? 'qdb-filter-group' : 'qdb-filter-root'}
      role={nested ? 'group' : undefined}
      aria-label={nested ? t('dbx.filter.group') : undefined}
    >
      <header className="qdb-filter-mode">
        <label>
          {t(nested ? 'dbx.filter.group' : 'dbx.match')}
          <select
            aria-label={t('dbx.match')}
            value={mode}
            onChange={(event) => onChange(filters, event.target.value as DbFilterMode)}
          >
            <option value="and">{t('dbx.matchAll')}</option>
            <option value="or">{t('dbx.matchAny')}</option>
          </select>
        </label>
        {onRemove && (
          <button type="button" aria-label={t('dbx.filter.removeGroup')} onClick={onRemove}>
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </header>
      {filters.map((expression) =>
        isFilterGroup(expression) ? (
          <FilterGroup
            key={expression.id}
            filters={expression.filters}
            mode={expression.mode}
            properties={properties}
            computedDateProperties={computedDateProperties}
            choices={choices}
            depth={depth + 1}
            capacity={capacity}
            onChange={(filters, mode) => replace(expression.id, { ...expression, filters, mode })}
            onRemove={() => remove(expression.id)}
          />
        ) : (
          <FilterRule
            key={expression.id}
            filter={expression}
            properties={properties}
            computedDateProperties={computedDateProperties}
            choices={choices}
            update={(patch) => replace(expression.id, { ...expression, ...patch })}
            wrap={canGroup ? () => replace(expression.id, newGroup([expression])) : undefined}
            remove={() => remove(expression.id)}
          />
        ),
      )}
      <div className="qdb-filter-actions">
        <button
          type="button"
          className="qdb-text-button"
          disabled={capacity <= 0 || !properties.length}
          onClick={addFilter}
        >
          <Plus size={14} aria-hidden="true" />
          {t('dbx.addFilter')}
        </button>
        {depth < DATABASE_FILTER_DEPTH && (
          <button
            type="button"
            className="qdb-text-button"
            disabled={!canGroup}
            onClick={() => onChange([...filters, newGroup()], mode)}
          >
            <ListTree size={14} aria-hidden="true" />
            {t('dbx.filter.addGroup')}
          </button>
        )}
      </div>
    </div>
  );
}

export function DatabaseFilterSettings({ depth = 1, capacity, ...props }: Props & { depth?: number; capacity?: number }) {
  return (
    <FilterGroup
      {...props}
      depth={depth}
      capacity={capacity ?? DATABASE_FILTER_LIMIT - countFilterExpressions(props.filters)}
    />
  );
}
