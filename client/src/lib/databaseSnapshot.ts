import { normalizeDatabase } from '../../../worker/src/lib/database';
import { pruneDependencyLinks } from '../../../worker/src/lib/database-dependencies';
import { projectDatabaseGroupSettings } from '../../../worker/src/lib/database-grouping';
import type { DbData } from '../../../worker/src/lib/database-types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPublishedView(value: unknown): value is DbData {
  return isRecord(value) && isRecord(value.schema) && Array.isArray(value.schema.properties) &&
    Array.isArray(value.rows) && Array.isArray(value.views) && value.views.length === 1 &&
    isRecord(value.views[0]) && typeof value.views[0].id === 'string';
}

function parseDateFilterSnapshot(value: unknown): DbData['dateFilterSnapshot'] {
  if (!isRecord(value)) return undefined;
  const { now, timeZone, weekStartsOn } = value;
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now)) || typeof timeZone !== 'string' ||
      typeof weekStartsOn !== 'number' || !Number.isInteger(weekStartsOn) || weekStartsOn < 0 || weekStartsOn > 6)
    return undefined;
  return { now, timeZone, weekStartsOn };
}

function parsePublishedRowLayout(input: unknown): DbData['publishedRowLayout'] {
  if (!isRecord(input) || !isRecord(input.views)) return undefined;
  const views = Object.fromEntries(Object.entries(input.views).flatMap(([id, data]) =>
    isPublishedView(data) ? [[id, { ...data, dateFilterSnapshot: parseDateFilterSnapshot(data.dateFilterSnapshot) }]] : []));
  const bodies = isRecord(input.bodies) ? Object.fromEntries(
    Object.entries(input.bodies).flatMap(([id, body]) => typeof body === 'string' ? [[id, body]] : []),
  ) : undefined;
  const rowScopes = isRecord(input.rowScopes) ? Object.fromEntries(
    Object.entries(input.rowScopes).flatMap(([tabId, scope]) => isRecord(scope) ? [[tabId, Object.fromEntries(
      Object.entries(scope).flatMap(([rowId, ids]) => Array.isArray(ids) && ids.every((id) => typeof id === 'string')
        ? [[rowId, ids as string[]]] : []),
    )]] : []),
  ) : undefined;
  return { views, bodies, rowScopes };
}

export function scopePublishedDatabaseView(data: DbData, rowIds: readonly string[]): DbData {
  const byId = new Map(data.rows.map((row) => [row.id, row]));
  const rows = [...new Set(rowIds)].flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  const rowScope = new Set(rows.map(({ id }) => id));
  const matched = <T,>(values: Record<string, T> | undefined) => values && Object.fromEntries(
    Object.entries(values).filter(([id]) => rowScope.has(id)),
  );
  return projectDatabaseGroupSettings({
    ...data,
    rows: rows.map((row) => {
      const scoped = pruneDependencyLinks(row, rowScope);
      return scoped.parentRowId && !rowScope.has(scoped.parentRowId) ? { ...scoped, parentRowId: undefined } : scoped;
    }),
    views: data.views.map((view) => ({
      ...view,
      rowOrder: view.rowOrder?.filter((id) => rowScope.has(id)),
    })),
    computed: matched(data.computed),
    errors: matched(data.errors),
    rowIcons: matched(data.rowIcons),
  }, { includedRowsOnly: true });
}

export function parseDatabaseSnapshot(content: string): DbData | undefined {
  try {
    const raw = JSON.parse(content);
    return {
      ...normalizeDatabase(raw),
      computed: raw.computed,
      errors: raw.errors,
      relationOptions: raw.relationOptions,
      dateFilterSnapshot: parseDateFilterSnapshot(raw.dateFilterSnapshot),
      publishedRowLayout: parsePublishedRowLayout(raw.publishedRowLayout),
    };
  } catch {
    return undefined;
  }
}
