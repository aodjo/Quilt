import { DATABASE_DATE_TYPES, splitDatabaseDate } from '../../../worker/src/lib/database-date';
import { isDatabaseDateFilterOperand } from '../../../worker/src/lib/database-date-filter';
import { databaseCalendarDateProperties, databaseFormulaOutputType } from '../../../worker/src/lib/database-formula';
import type { DbData, DbFilter, DbProperty, DbRelativeDate } from '../../../worker/src/lib/database-types';

const POINT_OPERATORS = ['equals', 'not_equals', 'before', 'after', 'on_or_before', 'on_or_after'] as const;
const SPECIAL_DATE_OPERATORS = ['is_relative', 'is_between', 'on_or_before', 'on_or_after'] as const;
export const DATABASE_DATE_FILTER_OPERATORS = [
  'equals', 'before', 'after', 'on_or_before', 'on_or_after', 'is_relative', 'is_between', 'is_empty', 'is_not_empty',
] as const satisfies readonly DbFilter['operator'][];

const isDateRangeRollup = (property?: DbProperty) =>
  property?.type === 'rollup' && property.rollup?.aggregation === 'date_range';

export const isDatabaseDateProperty = (property?: DbProperty) =>
  !!property && (DATABASE_DATE_TYPES.some((type) => type === property.type) || isDateRangeRollup(property));

export function defaultDatabaseDateFilter(property: DbProperty | undefined, computedDate: boolean):
  Pick<DbFilter, 'operator' | 'relativeDate' | 'dateEndpoint'> | undefined {
  if (isDateRangeRollup(property) || property?.type === 'date' || (property?.type === 'formula' && computedDate))
    return { operator: 'is_relative', relativeDate: { kind: 'current', unit: 'week' }, dateEndpoint: 'start' };
  if (property?.type === 'created_time' || property?.type === 'last_edited_time') return { operator: 'equals' };
  if (isDatabaseDateProperty(property) || computedDate)
    return { operator: 'equals', relativeDate: { kind: 'point', unit: 'day', offset: 0 } };
}

export function isTextDatabaseFormula(property?: DbProperty) {
  return property?.type === 'formula' && databaseFormulaOutputType(property.formula ?? '') === 'text';
}

const isPointOperator = (operator: DbFilter['operator']) => POINT_OPERATORS.some((value) => value === operator);
export const isSpecialDateOperator = (operator: DbFilter['operator']) => SPECIAL_DATE_OPERATORS.some((value) => value === operator);

export function computedDatabaseDateProperties(data: Pick<DbData, 'schema' | 'computed'>) {
  const candidates = new Set<string>();
  const dates = new Set(databaseCalendarDateProperties(data.schema.properties)
    .filter(({ type }) => type === 'formula').map(({ id }) => id));
  for (const property of data.schema.properties) {
    if (isDateRangeRollup(property)) dates.add(property.id);
    else if (property.type === 'rollup') candidates.add(property.id);
  }
  if (!candidates.size) return dates;
  for (const cells of Object.values(data.computed ?? {})) {
    for (const [id, cell] of Object.entries(cells)) {
      if (!candidates.has(id)) continue;
      const values = Array.isArray(cell) ? cell : [cell];
      if (!values.some((value) => isDatabaseDateFilterOperand(splitDatabaseDate(value)[0]))) continue;
      dates.add(id);
      candidates.delete(id);
    }
    if (!candidates.size) break;
  }
  return dates;
}

export function isDatabaseDateFilterValue(filter: DbFilter, property?: DbProperty, computedDate = false) {
  const comparisonDate = filter.operator === 'before' || filter.operator === 'after';
  return isSpecialDateOperator(filter.operator) ||
    (isPointOperator(filter.operator) && (isDatabaseDateProperty(property) || computedDate || !!filter.relativeDate ||
      !!filter.dateEndpoint || (comparisonDate && (property?.type === 'formula' || property?.type === 'rollup'))));
}

export function databaseDateFilterChange(filter: DbFilter, operator: DbFilter['operator']): Partial<DbFilter> {
  if (!isSpecialDateOperator(operator) && !isPointOperator(operator))
    return { operator, relativeDate: undefined, dateRange: undefined, dateEndpoint: undefined, value: undefined, statusTargets: undefined };
  let relativeDate: DbRelativeDate | undefined;
  if (operator === 'is_relative') {
    relativeDate = filter.relativeDate?.kind === 'window' || filter.relativeDate?.kind === 'current'
      ? filter.relativeDate : { kind: 'current', unit: 'week' };
  } else if (isPointOperator(operator) && filter.relativeDate?.kind === 'point') {
    relativeDate = filter.relativeDate;
  }
  return {
    operator,
    relativeDate,
    dateRange: operator === 'is_between' ? filter.dateRange : undefined,
    value: !relativeDate && isPointOperator(operator) && isDatabaseDateFilterOperand(filter.value) ? filter.value : undefined,
    statusTargets: undefined,
  };
}
