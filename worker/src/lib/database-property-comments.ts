import type { DbProperty, DbPropertyType, DbRow } from './database-types';
import { databaseStatusValue } from './database-status';

const EXCLUDED_TYPES = new Set<DbPropertyType>([
  'title', 'formula', 'rollup', 'unique_id', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by',
]);

export interface DatabaseRowPropertyCommentTarget {
  databaseId: string;
  revision: number;
}

export function isDatabasePropertyCommentId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}

export function supportsPropertyComments(property: DbProperty, surface: 'table' | 'page' = 'page'): boolean {
  return !EXCLUDED_TYPES.has(property.type) && (surface !== 'table' || property.type !== 'checkbox');
}

function assigned(value: string | number | boolean | null): boolean {
  return value !== null && (typeof value !== 'string' || value.trim() !== '');
}

export function canCommentOnProperty(row: DbRow, property: DbProperty, surface: 'table' | 'page' = 'page'): boolean {
  if (!supportsPropertyComments(property, surface)) return false;
  const value = databaseStatusValue(property, row.cells[property.id]);
  return Array.isArray(value) ? value.some(assigned) : assigned(value);
}
