import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical, Palette, Plus, Trash2 } from 'lucide-react';
import {
  DATABASE_CONDITIONAL_COLORS,
  conditionalColorPropertyAllowed,
  usesDatabaseOptionColors,
} from '../../../../worker/src/lib/database-conditional-colors';
import { filterUsesValue } from '../../../../worker/src/lib/database-filters';
import {
  DATABASE_FILTER_LIMIT,
  DATABASE_FILTER_OPERATORS,
  type DbConditionalColorOperation,
  type DbConditionalColorRule,
  type DbData,
  type DbFilter,
  type DbProperty,
  type DbView,
} from '../../../../worker/src/lib/database-types';
import { DATABASE_DATE_TYPES } from '../../../../worker/src/lib/database-date';
import { useI18n } from '../../i18n';
import { normalizeSearch } from '../../lib/searchText';
import { DatabaseFilterValue } from './DatabaseFilterSettings';
import { DATABASE_DATE_FILTER_OPERATORS, databaseDateFilterChange, isDatabaseDateFilterValue } from '../../lib/databaseDateFilters';
import './database-conditional-color-settings.css';

const EMPTY_OPERATORS = ['is_not_empty', 'is_empty'] as const;
const OPTION_OPERATORS = [...EMPTY_OPERATORS, 'equals', 'not_equals'] as const;
const NUMERIC_OPERATORS = ['gt', 'gte', 'lt', 'lte'] as const;
const RULE_DRAG_TYPE = 'application/x-quilt-conditional-color-rule';

function operatorsFor(property: DbProperty, computedDate: boolean): readonly DbFilter['operator'][] {
  if (property.type === 'checkbox') return ['is_checked', 'is_unchecked'];
  if (property.type === 'number') return [...OPTION_OPERATORS, ...NUMERIC_OPERATORS];
  if (computedDate || DATABASE_DATE_TYPES.some((type) => type === property.type))
    return DATABASE_DATE_FILTER_OPERATORS;
  if (property.type === 'formula' || property.type === 'rollup') return DATABASE_FILTER_OPERATORS;
  if (property.type === 'title' || property.type === 'text')
    return [...OPTION_OPERATORS, 'contains', 'not_contains', 'starts_with', 'ends_with'];
  return OPTION_OPERATORS;
}

function newRule(property: DbProperty): DbConditionalColorRule {
  const operator = ['checkbox', 'formula', 'rollup'].includes(property.type) ? 'equals' : 'is_not_empty';
  return {
    condition: { id: crypto.randomUUID(), propertyId: property.id, operator },
    color: usesDatabaseOptionColors(property) ? 'property' : 'green',
    applyTo: 'row',
  };
}

export function DatabaseConditionalColorSettings({ data, view, disabled, immediate, computedDateProperties, onChange }: {
  data: DbData;
  view: DbView;
  disabled: boolean;
  immediate: boolean;
  computedDateProperties: ReadonlySet<string>;
  onChange: (operation: DbConditionalColorOperation, rules: DbConditionalColorRule[]) => void;
}) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const [propertyQuery, setPropertyQuery] = useState('');
  const [dropTarget, setDropTarget] = useState<string>();
  const dragged = useRef<string | undefined>(undefined);
  const picker = useRef<HTMLSelectElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const rules = view.conditionalColors ?? [];
  const properties = data.schema.properties.filter(conditionalColorPropertyAllowed);
  const query = normalizeSearch(propertyQuery);
  const foundProperties = properties.filter(({ name }) => normalizeSearch(name).includes(query));
  const cardLayout = view.type === 'board' || view.type === 'gallery';
  const backgroundLabel = t(cardLayout ? 'dbx.color.cardBackground' : 'dbx.color.pageBackground');

  useEffect(() => {
    if (picking) (search.current ?? picker.current)?.focus({ preventScroll: true });
  }, [picking]);

  const update = (index: number, rule: DbConditionalColorRule) => {
    const current = rules[index]!;
    const { operator, value, statusTargets, relativeDate, dateRange, dateEndpoint } = rule.condition;
    const patch = {
      ...(rule.color !== current.color && { color: rule.color }),
      ...(rule.applyTo !== current.applyTo && { applyTo: rule.applyTo }),
      ...(rule.condition !== current.condition && { condition: { operator, value, statusTargets, relativeDate, dateRange, dateEndpoint } }),
    };
    if (!Object.keys(patch).length) return;
    onChange({ type: 'update', id: current.condition.id, patch },
      rules.map((existing, at) => at === index ? rule : existing));
  };
  const remove = (index: number) => {
    onChange({ type: 'remove', id: rules[index]!.condition.id }, rules.filter((_, at) => at !== index));
  };
  const move = (index: number, target: number) => {
    const rule = rules[index];
    if (!rule || index === target || target < 0 || target >= rules.length) return;
    const next = [...rules];
    next.splice(index, 1);
    next.splice(target, 0, rule);
    onChange({ type: 'move', id: rule.condition.id, beforeId: next[target + 1]?.condition.id ?? null }, next);
  };
  const clearDrag = () => {
    dragged.current = undefined;
    setDropTarget(undefined);
  };
  const dismissPicker = () => {
    setPicking(false);
    setPropertyQuery('');
    add.current?.focus({ preventScroll: true });
  };
  const chooseProperty = (id: string) => {
    const property = properties.find((property) => property.id === id);
    if (!property) return;
    const rule = newRule(property);
    onChange({ type: 'add', rule }, [...rules, rule]);
    dismissPicker();
  };

  return (
    <div className="qdb-conditional-color-settings">
      {rules.map((rule, index) => {
        const { condition, color } = rule;
        const property = properties.find(({ id }) => id === condition.propertyId);
        const computedDate = computedDateProperties.has(condition.propertyId);
        const operators = property ? operatorsFor(property, computedDate) : [];
        const checkbox = property?.type === 'checkbox';
        const operator = checkbox && !operators.includes(condition.operator) ? '' : condition.operator;
        const allowAutomatic = !!property && usesDatabaseOptionColors(property) && condition.operator !== 'is_empty';
        const optionLabels = property?.type === 'multi_select' || property?.type === 'relation' ||
          property?.type === 'person' || property?.type === 'created_by' || property?.type === 'last_edited_by';
        const propertyChoices = property && (optionLabels || property.type === 'select')
          ? data.relationOptions?.[property.id] ?? [] : undefined;
        const inputType = property && DATABASE_DATE_TYPES.some((type) => type === property.type) ? 'date'
          : property?.type === 'number' || NUMERIC_OPERATORS.some((operator) => operator === condition.operator)
            ? 'number' : undefined;
        const operatorLabel = (operator: DbFilter['operator']) => {
          if (optionLabels && operator === 'equals') return t('dbx.operator.contains');
          if (optionLabels && operator === 'not_equals') return t('dbx.operator.not_contains');
          return t(`dbx.operator.${operator}`);
        };
        const changeCondition = (patch: Partial<DbFilter>) => update(index, { ...rule, condition: { ...condition, ...patch } });
        return (
          <fieldset key={condition.id} className="qdb-conditional-color-rule" data-conditional-color-rule={condition.id}
            data-color-rule-drop={dropTarget === condition.id || undefined}
            aria-label={property?.name ?? t('dbx.filter.propertyUnavailable')} disabled={disabled}
            onDragOver={(event) => {
              if (disabled || !dragged.current || dragged.current === condition.id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropTarget(condition.id);
            }}
            onDrop={(event) => {
              if (disabled || !dragged.current) return;
              event.preventDefault();
              move(rules.findIndex((entry) => entry.condition.id === dragged.current), index);
              clearDrag();
            }}>
            <div className="qdb-conditional-color-rule-head">
              <div className="qdb-conditional-color-rule-name">
                {rules.length > 1 && (
                  <span className="qdb-conditional-color-grip" aria-hidden="true" draggable={!disabled}
                    title={t('dbx.color.reorder')}
                    onDragStart={(event) => {
                      dragged.current = condition.id;
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData(RULE_DRAG_TYPE, condition.id);
                    }} onDragEnd={clearDrag}><GripVertical size={15} /></span>
                )}
                <strong className="qdb-conditional-color-rule-property">{property?.name ?? t('dbx.filter.propertyUnavailable')}</strong>
              </div>
              <div className="qdb-conditional-color-rule-actions">
                <button type="button" aria-label={t('dbx.moveUp')} title={t('dbx.moveUp')}
                  disabled={index === 0} onClick={() => move(index, index - 1)}><ArrowUp size={14} aria-hidden="true" /></button>
                <button type="button" aria-label={t('dbx.moveDown')} title={t('dbx.moveDown')}
                  disabled={index === rules.length - 1} onClick={() => move(index, index + 1)}><ArrowDown size={14} aria-hidden="true" /></button>
                <button type="button" aria-label={t('dbx.color.remove')} title={t('dbx.color.remove')}
                  onClick={() => remove(index)}><Trash2 size={14} aria-hidden="true" /></button>
              </div>
            </div>
            <div className="qdb-conditional-color-condition">
              <select aria-label={t('dbx.condition')} value={operator} disabled={!property} onChange={(event) => {
                const operator = event.currentTarget.value as DbFilter['operator'];
                const dateChange = DATABASE_DATE_TYPES.some((type) => type === property?.type) || computedDate ||
                  isDatabaseDateFilterValue({ ...condition, operator }, property) || !!condition.relativeDate || !!condition.dateRange || !!condition.dateEndpoint;
                const next = dateChange && filterUsesValue(operator) ? { ...condition, ...databaseDateFilterChange(condition, operator) }
                  : filterUsesValue(operator) ? { ...condition, operator }
                  : { id: condition.id, propertyId: condition.propertyId, operator };
                update(index, { ...rule, condition: next, color: operator === 'is_empty' && color === 'property' ? 'green' : color });
              }}>
                {checkbox && !operator && <option value="" disabled>{t('dbx.choose')}</option>}
                {!checkbox && !operators.includes(condition.operator) && (
                  <option value={condition.operator}>{t(`dbx.operator.${condition.operator}`)}</option>
                )}
                {operators.map((operator) => <option key={operator} value={operator}>{operatorLabel(operator)}</option>)}
              </select>
              {!checkbox && <DatabaseFilterValue filter={condition} property={property} update={changeCondition}
                computedDate={computedDate} disabled={disabled || !property} choices={propertyChoices} inputType={inputType} commitOnBlur={immediate} />}
            </div>
            <label className="qdb-conditional-color-setting">
              <span>{backgroundLabel}</span>
              <span className="qdb-conditional-color-option">
                {color === 'property' ? <Palette size={14} aria-hidden="true" /> : (
                  <span className={`qdb-conditional-color-swatch qdb-color-${color}`} aria-hidden="true" />
                )}
                <select value={color} onChange={(event) =>
                  update(index, { ...rule, color: event.currentTarget.value as DbConditionalColorRule['color'] })}>
                  {allowAutomatic && <option value="property">{t(property?.type === 'multi_select' ? 'dbx.color.firstOption' : 'dbx.color.selectedOption')}</option>}
                  {DATABASE_CONDITIONAL_COLORS.map((entry) => (
                    <option key={entry} value={entry}>{t(entry === 'default' ? 'dbx.color.default' : `dbx.property.color.${entry}`)}</option>
                  ))}
                </select>
              </span>
            </label>
            {view.type === 'table' && (
              <label className="qdb-conditional-color-setting">
                <span>{t('dbx.color.applyTo')}</span>
                <select value={rule.applyTo} onChange={(event) => update(index, {
                  ...rule, applyTo: event.currentTarget.value as DbConditionalColorRule['applyTo'],
                })}>
                  <option value="row">{t('dbx.color.entireRow')}</option>
                  <option value="property">{t('dbx.color.thisProperty')}</option>
                </select>
              </label>
            )}
          </fieldset>
        );
      })}
      <button type="button" ref={add} className="qdb-text-button qdb-conditional-color-add"
        aria-expanded={picking} disabled={disabled || !properties.length || rules.length >= DATABASE_FILTER_LIMIT}
        onClick={() => picking ? dismissPicker() : setPicking(true)}>
        <Plus size={15} aria-hidden="true" /> {t(rules.length ? 'dbx.color.addAnother' : 'dbx.color.add')}
      </button>
      {picking && (
        <div className="qdb-conditional-color-picker"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            dismissPicker();
          }}>
          {properties.length > 8 && (
            <input ref={search} type="search" aria-label={t('dbx.searchProperties')}
              placeholder={t('dbx.searchProperties')} value={propertyQuery} disabled={disabled}
              onChange={(event) => setPropertyQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && foundProperties.length === 1)
                  chooseProperty(foundProperties[0]!.id);
              }} />
          )}
          <select ref={picker} aria-label={t('dbx.color.chooseProperty')} value="" disabled={disabled}
            onChange={(event) => chooseProperty(event.currentTarget.value)}>
            <option value="" disabled>{t('dbx.color.chooseProperty')}</option>
            {foundProperties.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}
