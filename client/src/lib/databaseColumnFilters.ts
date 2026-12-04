import type { DbFilter, DbProperty } from '../../../worker/src/lib/database-types';
import { DATABASE_DATE_FILTER_OPERATORS, isDatabaseDateProperty } from './databaseDateFilters';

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
  const operator = columnFilterOperators(property, computedDate)[0]!;
  return {
    id, propertyId: property.id, operator,
    ...(isDatabaseDateProperty(property) || computedDate) && { relativeDate: { kind: 'point', unit: 'day', offset: 0 } },
    ...property.type === 'status' && { statusTargets: [] },
    ...operator === 'contains' && { value: '' },
  };
}
