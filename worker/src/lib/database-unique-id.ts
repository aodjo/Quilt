import type { DbProperty, DbRow } from './database-types';

export function normalizeDatabaseIdPrefix(value: string): string {
  return value.trim().toUpperCase();
}

export function isDatabaseIdPrefix(value: string): boolean {
  return value === '' || /^[A-Z][A-Z0-9-]{1,9}$/.test(value);
}

export function parseDatabaseUniqueId(value: string): { prefix: string; number: number } | null {
  const match = /^([A-Z][A-Z0-9-]{1,9})-([1-9][0-9]{0,15})$/i.exec(value);
  if (!match || match[0] !== value) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) ? { prefix: match[1]!.toUpperCase(), number } : null;
}

export function databaseUniqueId(property: DbProperty, row: DbRow): string | null {
  if (row.uniqueNumber === undefined) return null;
  return property.uniqueIdPrefix ? `${property.uniqueIdPrefix}-${row.uniqueNumber}` : String(row.uniqueNumber);
}
