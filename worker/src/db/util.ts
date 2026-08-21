/**
 * Internal helpers shared by every module in worker/src/db/.
 *
 * Nothing here talks to D1. These are the small pieces that keep the accessors
 * honest about D1's hard limits — 100 bound parameters per statement, a 50-byte
 * LIKE/GLOB pattern — instead of every module inventing its own rules and
 * drifting apart. Not part of the public DB contract: routes import the named
 * accessors, never this file.
 */

/**
 * Bound parameters allowed per generated `IN (...)` list.
 *
 * D1 caps a single statement at 100 bound parameters. Half of that leaves room
 * for the other predicates in the same statement, so every variable-length id
 * list is chunked at this size rather than at the hard limit.
 */
export const MAX_IDS_PER_STATEMENT = 50;

/** D1 refuses LIKE/GLOB patterns longer than this many bytes. */
export const LIKE_PATTERN_MAX_BYTES = 50;

/** Longest query we even try to turn into a LIKE pattern, in code points. */
const MAX_QUERY_CODE_POINTS = 100;

const encoder = new TextEncoder();

/**
 * Splits a list into fixed-size chunks.
 *
 * Used everywhere a caller hands us an id list of unbounded length: each chunk
 * becomes its own statement so no statement can exceed D1's parameter cap.
 *
 * @param items List to split.
 * @param size Maximum chunk length.
 * @return Array of chunks; empty when `items` is empty.
 */
export function chunk<T>(items: readonly T[], size: number = MAX_IDS_PER_STATEMENT): T[][] {
  const safeSize = size > 0 ? size : 1;
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    out.push(items.slice(i, i + safeSize));
  }
  return out;
}

/**
 * Builds `?, ?, ?` for an `IN (...)` list.
 *
 * @param count Number of placeholders.
 * @return Comma-separated placeholder list.
 */
export function placeholders(count: number): string {
  return new Array(Math.max(0, count)).fill('?').join(', ');
}

/**
 * Parses a JSON column, falling back instead of throwing.
 *
 * Trash snapshots are the only JSON columns we read, and a snapshot that fails
 * to parse must not take down a restore: an empty snapshot loses the extras,
 * a thrown error loses the page.
 *
 * @param raw Raw column value.
 * @param fallback Value returned when parsing fails.
 * @return Parsed value or the fallback.
 */
export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/**
 * Parses a JSON array column, guaranteeing an array back.
 *
 * @param raw Raw column value.
 * @return Parsed array, or an empty array.
 */
export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  const parsed = parseJsonSafe<unknown>(raw, []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

/**
 * Converts a SQLite INTEGER boolean column to a real boolean.
 *
 * @param value Column value.
 * @return True for any non-zero, non-empty value.
 */
export function toBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value !== '' && value !== '0';
  return false;
}

/**
 * Converts a value to a finite integer.
 *
 * @param value Value to convert.
 * @param fallback Returned when the value is not a finite number.
 * @return Integer value.
 */
export function toInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * Escapes the LIKE wildcards in user input.
 *
 * Without this a search for "100%" matches every page, and "_" matches any
 * single character. Pairs with `ESCAPE '\'` in the statement.
 *
 * @param value Raw user input.
 * @return Escaped value.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Builds a `%contains%` LIKE pattern that fits D1's 50-byte pattern limit.
 *
 * The query is shortened by whole code points (never mid-character, never
 * mid-surrogate-pair) until the escaped pattern fits, so a long query narrows
 * the search rather than failing it. A caller that needs exactness must still
 * filter the returned rows in JS.
 *
 * @param query Raw user query.
 * @return LIKE pattern to bind, for use with `ESCAPE '\'`.
 */
export function likeContains(query: string): string {
  const chars = Array.from(query).slice(0, MAX_QUERY_CODE_POINTS);
  let take = chars.length;
  let pattern = `%${escapeLike(chars.join(''))}%`;
  while (take > 0 && encoder.encode(pattern).length > LIKE_PATTERN_MAX_BYTES) {
    take -= 1;
    pattern = `%${escapeLike(chars.slice(0, take).join(''))}%`;
  }
  return pattern;
}

/** A `SET a = ?, b = ?` fragment plus the values to bind, in the same order. */
export interface Assignments {
  sql: string;
  values: unknown[];
}

/**
 * Turns a partial patch object into a single-row UPDATE assignment list.
 *
 * Only the keys actually present are emitted, which is what keeps an update to
 * one field an update to one field — the old storage layer rewrote every column
 * of every row of the table for the same operation.
 *
 * @param fields Patch object; `undefined` values are skipped.
 * @param columns Map from patch key to snake_case column name.
 * @param skip Keys that must never be written (identity columns).
 * @return Assignment fragment and bind values, empty when nothing to write.
 */
export function buildAssignments(
  fields: Record<string, unknown>,
  columns: Record<string, string>,
  skip: readonly string[] = [],
): Assignments {
  const parts: string[] = [];
  const values: unknown[] = [];

  for (const [key, column] of Object.entries(columns)) {
    if (skip.includes(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const value = fields[key];
    if (value === undefined) continue;
    parts.push(`${column} = ?`);
    // SQLite has no boolean type; every boolean column in the schema is an
    // INTEGER, so the conversion happens here once instead of at each caller.
    values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
  }

  return { sql: parts.join(', '), values };
}
