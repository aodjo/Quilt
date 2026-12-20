import type { DbData, DbDeletedProperty, DbRow } from '../lib/database-types';
import type { Page } from '../types';
import { archiveDatabaseProperty, type ArchivedDatabaseProperty } from '../lib/database-deleted-properties';
import { pagePermissionRankQuery, permissionRank } from './permissions';

const editable = `(${pagePermissionRankQuery(false)})>=${permissionRank('edit')}`;
const committed = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND type='database' AND content=?)";
const identity = 'page_id=? AND page_created_at=?';
const activeGeneration = "EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND type='database' AND created_at=?)";
const metadataColumns = 'deletion_id AS deletionId,property_id AS id,name,property_type AS type,deleted_at AS deletedAt';
export const MAX_DELETED_DATABASE_PROPERTY_BYTES = 1_500_000;
const archiveBytes = `SELECT COALESCE(SUM(length(CAST(archive_json AS BLOB))),0) AS bytes FROM database_deleted_properties WHERE ${identity}`;
type DatabaseIdentity = Pick<Page, 'id' | 'createdAt'>;
const identityValues = (page: DatabaseIdentity) => [page.id, page.createdAt];

export function isPropertyDeletionId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
}

export async function listDeletedDatabaseProperties(db: D1Database, page: DatabaseIdentity) {
  return (await db.prepare(
    `SELECT ${metadataColumns} FROM database_deleted_properties
       WHERE ${identity} ORDER BY deleted_at DESC,deletion_id`,
  ).bind(...identityValues(page)).all<DbDeletedProperty>()).results;
}

export async function deletedDatabaseProperty(db: D1Database, page: DatabaseIdentity, deletionId: string) {
  const row = await db.prepare(
    `SELECT ${metadataColumns}, archive_json FROM database_deleted_properties WHERE ${identity} AND deletion_id=?`,
  ).bind(...identityValues(page), deletionId).first<DbDeletedProperty & { archive_json: string }>();
  if (!row) return null;
  const { archive_json, ...metadata } = row;
  return { ...metadata, archive: JSON.parse(archive_json) as ArchivedDatabaseProperty };
}

export async function hasReservedDatabaseProperties(
  db: D1Database, page: DatabaseIdentity, propertyIds: string[], restoredId: string | null = null,
) {
  if (!propertyIds.length) return false;
  return !!await db.prepare(
    `SELECT 1 FROM database_deleted_properties
       WHERE ${identity} AND property_id IN (SELECT value FROM json_each(?)) AND deletion_id IS NOT ? LIMIT 1`,
  ).bind(...identityValues(page), JSON.stringify(propertyIds), restoredId).first();
}

export interface DatabasePropertyTrashRelationCell {
  pageId: string;
  rowId: string;
  createdAt: string;
  values: string[];
}

/** A trashed row may hold its value in the column archive or in its older row snapshot. */
export async function databasePropertyTrashRelationCells(
  db: D1Database, page: DatabaseIdentity, deletionId: string, propertyId: string, incomingRowIds: readonly string[],
): Promise<DatabasePropertyTrashRelationCell[]> {
  const { results } = await db.prepare(`WITH property AS MATERIALIZED (
      SELECT archive_json -> '$.property' definition, archive_json -> '$.rows' cells
      FROM database_deleted_properties WHERE ${identity} AND deletion_id=? AND property_id=?
    ), saved AS MATERIALIZED (
      SELECT entry.value ->> '$.pageId' pageId, entry.value ->> '$.id' rowId,
        entry.value ->> '$.createdAt' createdAt, entry.value -> '$.value' cell
      FROM property, json_each(property.cells) entry WHERE entry.value ->> '$.pageId' IS NOT NULL
    ), rows AS MATERIALIZED (
      SELECT trash.page_id pageId, trash.page_meta_json ->> '$._databaseRow.id' rowId,
        trash.page_meta_json ->> '$._databaseRow.createdAt' createdAt,
        trash.page_meta_json -> '$._databaseRow.cells' -> ? cell,
        EXISTS(SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties') field
          WHERE field.value ->> '$.id'=property.definition ->> '$.id') alreadyPresent,
        EXISTS(SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties') field
          WHERE field.value ->> '$.id'=? AND field.value ->> '$.type'='relation'
            AND field.value ->> '$.relation.databaseId'=property.definition ->> '$.relation.databaseId'
            AND field.value ->> '$.relation.inversePropertyId'=property.definition ->> '$.relation.inversePropertyId') compatible
      FROM trash_meta trash CROSS JOIN property
      WHERE trash.page_meta_json ->> '$._databaseId'=? AND trash.page_meta_json ->> '$._databaseCreatedAt'=?
        AND trash.page_meta_json ->> '$._databaseRow.pageId'=trash.page_id
    ) SELECT rows.pageId,rows.rowId,rows.createdAt,CASE WHEN rows.compatible THEN rows.cell ELSE saved.cell END cell
      FROM rows LEFT JOIN saved USING(pageId,rowId,createdAt)
      WHERE (rows.compatible AND json_type(rows.cell)='array') OR (NOT rows.alreadyPresent AND json_type(saved.cell)='array')
        OR ((rows.compatible OR NOT rows.alreadyPresent) AND rows.rowId IN (SELECT value FROM json_each(?)))`)
    .bind(...identityValues(page), deletionId, propertyId, `$."${propertyId}"`, propertyId, ...identityValues(page),
      JSON.stringify(incomingRowIds))
    .all<Omit<DatabasePropertyTrashRelationCell, 'values'> & { cell: string | null }>();
  return results.map(({ cell, ...row }) => {
    const value = cell && JSON.parse(cell);
    return { ...row, values: Array.isArray(value) ? value : [] };
  });
}

interface RestorePrecondition {
  propertyId: string;
  deletionId: string;
  actorId: string;
  trashRelationCells?: DatabasePropertyTrashRelationCell[];
}

export function propertyArchivePreconditions(
  page: DatabaseIdentity, added: string[], availableBytes: number, restored?: RestorePrecondition,
) {
  const changesArchive = added.length > 0 || availableBytes < MAX_DELETED_DATABASE_PROPERTY_BYTES;
  return {
    sql: `${changesArchive ? `AND ${activeGeneration}` : ''}
      ${added.length ? `AND NOT EXISTS(SELECT 1 FROM database_deleted_properties
      WHERE ${identity} AND property_id IN (SELECT value FROM json_each(?)) AND deletion_id IS NOT ?)` : ''}
      ${availableBytes < MAX_DELETED_DATABASE_PROPERTY_BYTES ? `AND (${archiveBytes})<=?` : ''}
      ${restored ? `AND EXISTS(SELECT 1 FROM database_deleted_properties WHERE ${identity} AND property_id=? AND deletion_id=?)
        AND ${editable}` : ''}`,
    values: [
      ...(changesArchive ? identityValues(page) : []),
      ...(added.length ? [...identityValues(page), JSON.stringify(added), restored?.deletionId ?? null] : []),
      ...(availableBytes < MAX_DELETED_DATABASE_PROPERTY_BYTES ? [...identityValues(page), availableBytes] : []),
      ...(restored
      ? [...identityValues(page), restored.propertyId, restored.deletionId, page.id,
        restored.actorId, restored.actorId, restored.actorId, restored.actorId]
      : []),
    ],
  };
}

export const deletedDatabasePropertyBytes = (db: D1Database, page: DatabaseIdentity) =>
  db.prepare(archiveBytes).bind(...identityValues(page)).first<number>('bytes');

export type DatabasePropertyArchivePlans = ReadonlyMap<string, {
  deletionId: string;
  reciprocalArchive?: ArchivedDatabaseProperty['reciprocalArchive'];
}>;

export function newlyArchivedProperties(before: DbData, after: DbData, planned?: DatabasePropertyArchivePlans) {
  const nextIds = new Set(after.schema.properties.map(({ id }) => id));
  return before.schema.properties.filter(({ id, type }) => type !== 'title' && !nextIds.has(id)).map((property) => {
    const { deletionId = crypto.randomUUID(), reciprocalArchive } = planned?.get(property.id) ?? {};
    return {
      id: property.id, name: property.name, type: property.type, deletionId,
      content: JSON.stringify({ ...archiveDatabaseProperty(before, property), reciprocalArchive }),
    };
  });
}

export function propertyArchiveStatements(
  db: D1Database, page: DatabaseIdentity, storedContent: string, before: DbData, after: DbData,
  removedRows: DbRow[], removedTemplates: string[], now: number, restored?: RestorePrecondition,
  archives = newlyArchivedProperties(before, after),
) {
  const condition = [page.id, storedContent];
  const scope = identityValues(page);
  const statements = archives
    .map((property) => db.prepare(
      `INSERT INTO database_deleted_properties(page_id,page_created_at,deletion_id,property_id,name,property_type,deleted_at,archive_json)
        SELECT ?,?,?,?,?,?,?,? WHERE ${committed}`,
    ).bind(...scope, property.deletionId, property.id, property.name, property.type, now,
      property.content, ...condition));

  // A row that did not yet have a document receives one as it enters trash.
  // Remember that document so a recreated ID cannot inherit that row's values.
  // Scalar subqueries can return plain text. Reapply json() before json_set
  // so rows, templates and views stay arrays on every SQLite version.
  if (removedRows.length) {
    const identities = Object.fromEntries(removedRows.map(({ id, pageId, createdAt }) => [id, { pageId, createdAt }]));
    statements.push(db.prepare(
      `UPDATE database_deleted_properties SET archive_json=json_set(archive_json,'$.rows',json((
        SELECT json_group_array(json(CASE WHEN removed.key IS NULL THEN saved.value
          ELSE json_set(saved.value,'$.pageId',removed.value ->> '$.pageId') END))
        FROM json_each(archive_json,'$.rows') saved
        LEFT JOIN json_each(?) removed
          ON removed.key=saved.value ->> '$.id' AND removed.value ->> '$.createdAt'=saved.value ->> '$.createdAt'
          AND saved.value ->> '$.pageId' IS NULL
      ))) WHERE ${identity} AND ${committed}`,
    ).bind(JSON.stringify(identities), ...scope, ...condition));
  }
  const nextViewIds = new Set(after.views.map(({ id }) => id));
  const removedViews = before.views.filter(({ id }) => !nextViewIds.has(id)).map(({ id }) => id);
  // Templates and views have no separate trash identity. A later reuse of
  // their identifier must not inherit stale cells or presentation settings.
  for (const [field, ids] of [['templates', removedTemplates], ['views', removedViews]] as const) {
    if (!ids.length) continue;
    statements.push(db.prepare(
      `UPDATE database_deleted_properties SET archive_json=json_set(archive_json,'$.${field}',json((
        SELECT json_group_array(json(saved.value)) FROM json_each(archive_json,'$.${field}') saved
        WHERE saved.value ->> '$.id' NOT IN(SELECT value FROM json_each(?))
      ))) WHERE ${identity} AND ${committed}`,
    ).bind(JSON.stringify(ids), ...scope, ...condition));
  }
  if (restored) {
    // A row already in Trash is not active data, but its own restoration must
    // still recover the cell. Match the exact materialized row and snapshot.
    statements.push(db.prepare(
      `WITH archived AS MATERIALIZED (
        SELECT archive_json -> '$.property' AS definition, saved.value ->> '$.pageId' AS row_page,
          saved.value ->> '$.id' AS row_id, saved.value ->> '$.createdAt' AS row_created,
          saved.value -> '$.value' AS cell_value
        FROM database_deleted_properties, json_each(archive_json,'$.rows') saved
        WHERE ${identity} AND property_id=? AND deletion_id=? AND saved.value ->> '$.pageId' IS NOT NULL
      )
      UPDATE trash_meta AS trash SET page_meta_json=json_set(
        trash.page_meta_json, ?, json(archived.cell_value),
        '$._databaseProperties[#]', json(archived.definition)
      ) FROM archived
      WHERE trash.page_id=archived.row_page AND trash.page_meta_json ->> '$._databaseId'=?
        AND trash.page_meta_json ->> '$._databaseCreatedAt'=?
        AND trash.page_meta_json ->> '$._databaseRow.pageId'=archived.row_page
        AND trash.page_meta_json ->> '$._databaseRow.id'=archived.row_id
        AND trash.page_meta_json ->> '$._databaseRow.createdAt'=archived.row_created
        AND NOT EXISTS(SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties')
          WHERE value ->> '$.id'=?)
        AND ${committed}`,
    ).bind(...scope, restored.propertyId, restored.deletionId,
      `$._databaseRow.cells."${restored.propertyId}"`, ...scope, restored.propertyId, ...condition));
    if (restored.trashRelationCells?.length) statements.push(db.prepare(
      `WITH property AS MATERIALIZED (
        SELECT archive_json -> '$.property' definition FROM database_deleted_properties
        WHERE ${identity} AND property_id=? AND deletion_id=?
      )
      UPDATE trash_meta AS trash SET page_meta_json=CASE WHEN EXISTS(
        SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties') field WHERE field.value ->> '$.id'=?
      ) THEN json_set(trash.page_meta_json, ?, change.value -> '$.values')
        ELSE json_set(trash.page_meta_json, ?, change.value -> '$.values', '$._databaseProperties[#]', json(property.definition)) END
      FROM json_each(?) change CROSS JOIN property
      WHERE trash.page_id=change.value ->> '$.pageId' AND trash.page_meta_json ->> '$._databaseId'=?
        AND trash.page_meta_json ->> '$._databaseCreatedAt'=?
        AND trash.page_meta_json ->> '$._databaseRow.pageId'=trash.page_id
        AND trash.page_meta_json ->> '$._databaseRow.id'=change.value ->> '$.rowId'
        AND trash.page_meta_json ->> '$._databaseRow.createdAt'=change.value ->> '$.createdAt'
        AND NOT EXISTS(SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties') field
          WHERE field.value ->> '$.id'=? AND (field.value ->> '$.type' IS NOT 'relation'
            OR field.value ->> '$.relation.databaseId' IS NOT (property.definition ->> '$.relation.databaseId')
            OR field.value ->> '$.relation.inversePropertyId' IS NOT (property.definition ->> '$.relation.inversePropertyId')))
        AND ${committed}`,
    ).bind(...scope, restored.propertyId, restored.deletionId, restored.propertyId,
      `$._databaseRow.cells."${restored.propertyId}"`, `$._databaseRow.cells."${restored.propertyId}"`,
      JSON.stringify(restored.trashRelationCells), ...scope, restored.propertyId, ...condition));
    statements.push(db.prepare(
      `DELETE FROM database_deleted_properties WHERE ${identity} AND property_id=? AND deletion_id=? AND ${committed}`,
    ).bind(...scope, restored.propertyId, restored.deletionId, ...condition));
  }
  return statements;
}

interface DeletedPropertyPurgeTarget {
  deletionId: string;
  propertyId: string;
  peerId: string | null;
  peerCreatedAt: number | null;
  peerPropertyId: string | null;
  peerDeletionId: string | null;
}

export async function deletedPropertyPurgeTargets(db: D1Database, page: DatabaseIdentity, deletionIds: string[]) {
  const { results } = await db.prepare(`SELECT deletion_id AS deletionId,property_id AS propertyId,
    archive_json ->> '$.property.relation.databaseId' AS peerId,
    CASE WHEN property_type='relation' AND archive_json ->> '$.property.type'='relation'
      AND archive_json ->> '$.property.id'=property_id
      THEN archive_json ->> '$.reciprocalArchive.databaseCreatedAt' END AS peerCreatedAt,
    archive_json ->> '$.property.relation.inversePropertyId' AS peerPropertyId,
    archive_json ->> '$.reciprocalArchive.deletionId' AS peerDeletionId
    FROM database_deleted_properties WHERE ${identity} AND deletion_id IN (SELECT value FROM json_each(?))`)
    .bind(...identityValues(page), JSON.stringify(deletionIds)).all<DeletedPropertyPurgeTarget>();
  return results;
}

export interface PurgedInverse {
  propertyId: string;
  databaseId: string;
  inversePropertyId: string;
  deletionId: string;
}

/** Row Trash snapshots keep their cells and receive the same exact schema detach as the live relation. */
export function detachPurgedInversesInTrash(db: D1Database, page: DatabaseIdentity, fields: readonly PurgedInverse[]) {
  const matches = `field.value ->> '$.id'=detach.value ->> '$.propertyId' AND field.value ->> '$.type'='relation'
    AND field.value ->> '$.relation.databaseId'=detach.value ->> '$.databaseId'
    AND field.value ->> '$.relation.inversePropertyId'=detach.value ->> '$.inversePropertyId'
    AND (field.value ->> '$.relation.inverseArchiveId' IS NULL
      OR field.value ->> '$.relation.inverseArchiveId'=detach.value ->> '$.deletionId')`;
  return db.prepare(`WITH detached(value) AS MATERIALIZED (SELECT value FROM json_each(?))
    UPDATE trash_meta AS trash SET page_meta_json=json_set(trash.page_meta_json,'$._databaseProperties',json((
      SELECT json_group_array(json(CASE WHEN detach.value IS NULL THEN field.value ELSE
        json_remove(field.value,'$.relation.inversePropertyId','$.relation.inverseArchiveId') END))
      FROM json_each(trash.page_meta_json,'$._databaseProperties') field LEFT JOIN detached detach ON ${matches}
    ))) WHERE trash.page_meta_json ->> '$._databaseId'=? AND trash.page_meta_json ->> '$._databaseCreatedAt'=?
      AND trash.page_meta_json ->> '$._databaseRow.pageId'=trash.page_id
      AND EXISTS(SELECT 1 FROM json_each(trash.page_meta_json,'$._databaseProperties') field JOIN detached detach ON ${matches})`)
    .bind(JSON.stringify(fields), ...identityValues(page));
}

export function prepareDeletedPropertiesPurge(
  db: D1Database, page: DatabaseIdentity, content: string, actorId: string, deletionIds: string[],
) {
  // Materialize the all-handles and CAS precondition before deleting any row.
  return db.prepare(
    `WITH requested(id) AS MATERIALIZED (SELECT value FROM json_each(?)),
      eligible(ok) AS MATERIALIZED (
        SELECT (SELECT COUNT(*) FROM database_deleted_properties
          WHERE ${identity} AND deletion_id IN (SELECT id FROM requested))=(SELECT COUNT(*) FROM requested)
          AND ${committed} AND ${activeGeneration} AND ${editable}
      )
      DELETE FROM database_deleted_properties
      WHERE ${identity} AND deletion_id IN (SELECT id FROM requested) AND (SELECT ok FROM eligible)
      RETURNING deletion_id`,
  ).bind(JSON.stringify(deletionIds), ...identityValues(page), page.id, content, ...identityValues(page),
    page.id, actorId, actorId, actorId, actorId, ...identityValues(page));
}

export async function purgeDeletedDatabaseProperties(
  db: D1Database, page: DatabaseIdentity, content: string, actorId: string, deletionIds: string[],
) {
  const result = await prepareDeletedPropertiesPurge(db, page, content, actorId, deletionIds).all<{ deletion_id: string }>();
  return result.results.length === deletionIds.length;
}
