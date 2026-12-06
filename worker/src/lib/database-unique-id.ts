import type { DbProperty, DbRow } from './database-types';

export function normalizeDatabaseIdPrefix(value: string): string {
  return value.trim().toUpperCase();
}

export function isDatabaseIdPrefix(value: string): boolean {
  return value === '' || /^[A-Z][A-Z0-9-]{1,9}$/.test(value);
}

export function databaseUniqueId(property: DbProperty, row: DbRow): string | null {
  if (row.uniqueNumber === undefined) return null;
  return property.uniqueIdPrefix ? `${property.uniqueIdPrefix}-${row.uniqueNumber}` : String(row.uniqueNumber);
}
