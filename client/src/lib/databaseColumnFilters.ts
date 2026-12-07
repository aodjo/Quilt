import { DATABASE_FILTER_LIMIT, type DbFilter, type DbFilterExpression, type DbFilterGroup, type DbProperty } from '../../../worker/src/lib/database-types';
import { countFilterExpressions, isFilterGroup } from '../../../worker/src/lib/database-filters';
import { DATABASE_DATE_FILTER_OPERATORS, defaultDatabaseDateFilter, isDatabaseDateProperty, isTextDatabaseFormula } from './databaseDateFilters';

const EMPTY = ['is_empty', 'is_not_empty'] as const;
const COMPARISON = ['equals', 'not_equals'] as const;

export function columnFilterOperators(property: DbProperty, computedDate: boolean): readonly DbFilter['operator'][] {
  if (isDatabaseDateProperty(property) || computedDate) return DATABASE_DATE_FILTER_OPERATORS;
  switch (property.type) {
    case 'status':
    case 'select':
    case 'multi_select':
    case 'person':
    case 'created_by':
    case 'last_edited_by':
    case 'relation':
      return [...COMPARISON, ...EMPTY];
    case 'number':
      return [...COMPARISON, 'gt', 'gte', 'lt', 'lte', ...EMPTY];
    case 'checkbox':
      return ['is_checked', 'is_unchecked'];
    case 'file':
      return EMPTY;
    case 'formula':
    case 'rollup':
      return [...COMPARISON, 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', ...EMPTY];
    default:
      return ['contains', 'not_contains', ...COMPARISON, 'starts_with', 'ends_with', ...EMPTY];
  }
}

export function newColumnFilter(property: DbProperty, computedDate: boolean): DbFilter {
  const id = crypto.randomUUID();
  const date = defaultDatabaseDateFilter(property, computedDate);
  if (date) return { id, propertyId: property.id, ...date };
  const operator = isTextDatabaseFormula(property) ? 'contains' : columnFilterOperators(property, computedDate)[0]!;
  return {
    id, propertyId: property.id, operator,
    ...property.type === 'status' && { statusTargets: [] },
    ...operator === 'contains' && { value: '' },
  };
}

export function advancedColumnFilter(filters: DbFilterExpression[], properties: DbProperty[], computedDates: ReadonlySet<string>): DbFilterGroup | undefined {
  const existing = filters.find(isFilterGroup);
  if (existing) return existing;
  const property = properties.find(({ type }) => type === 'title') ?? properties[0];
  if (!property || countFilterExpressions(filters) > DATABASE_FILTER_LIMIT - 2) return;
  return { type: 'group', id: crypto.randomUUID(), mode: 'and', filters: [newColumnFilter(property, computedDates.has(property.id))] };
}
