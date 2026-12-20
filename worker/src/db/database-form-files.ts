import type { Page, UploadBucket } from '../types';
import { MAX_FORM_FILES_PER_QUESTION } from '../lib/database-form-files';

const stagingNames = 'database_id=? AND database_created_at=? AND view_id=?';
const uploadScope = `${stagingNames} AND row_id=? AND edit_page_id IS ? AND edit_page_created_at IS ? AND edit_actor_id IS ?`;
const stagedLifetime = 30 * 60_000;

export type FormUploadTarget = { rowId: string } & (
  { viewId: string } | { child: Pick<Page, 'id' | 'createdAt'>; actorId: string }
);

export interface FormUploadCommit {
  target: FormUploadTarget;
  pageId: string;
  files: Array<{ key: string; propertyId: string }>;
}

function uploadScopeValues(page: Page, target: FormUploadTarget) {
  const identity = 'viewId' in target ? [target.viewId, target.rowId, null, null, null]
    : ['', target.rowId, target.child.id, target.child.createdAt, target.actorId];
  return [page.id, page.createdAt, ...identity];
}

export async function reserveFormUpload(db: D1Database, page: Page, target: FormUploadTarget, propertyId: string, key: string, now: number) {
  const scope = uploadScopeValues(page, target);
  return !!await db.prepare(`INSERT INTO database_form_uploads(asset_key,database_id,database_created_at,view_id,row_id,
      edit_page_id,edit_page_created_at,edit_actor_id,property_id,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM database_form_uploads WHERE ${stagingNames} AND created_at>?)<180
      AND (SELECT COUNT(*) FROM database_form_uploads WHERE ${uploadScope} AND property_id=?
        AND response_page_id IS NULL AND created_at>?)<?
    RETURNING asset_key`)
    .bind(key, ...scope, propertyId, now, ...scope.slice(0, 3), now - 60_000,
      ...scope, propertyId, now - stagedLifetime, MAX_FORM_FILES_PER_QUESTION).first();
}

export async function finishFormUpload(db: D1Database, key: string) {
  return !!await db.prepare('UPDATE database_form_uploads SET ready=1 WHERE asset_key=? AND ready=0 RETURNING asset_key')
    .bind(key).first();
}

export function formUploadPreconditions(page: Page, upload: FormUploadCommit | undefined, now: number) {
  if (!upload) return { sql: '', values: [] };
  return {
    sql: `AND NOT EXISTS(SELECT 1 FROM json_each(?) file WHERE NOT EXISTS(
      SELECT 1 FROM database_form_uploads asset WHERE asset.asset_key=file.value ->> '$.key' AND ${uploadScope}
        AND asset.property_id=file.value ->> '$.propertyId' AND asset.ready=1
        AND asset.response_page_id IS NULL AND asset.created_at>?))`,
    values: [JSON.stringify(upload.files), ...uploadScopeValues(page, upload.target), now - stagedLifetime],
  };
}

export async function formUploadsReady(db: D1Database, page: Page, upload: FormUploadCommit, now: number) {
  const guard = formUploadPreconditions(page, upload, now);
  return !!await db.prepare(`SELECT 1 WHERE 1 ${guard.sql}`).bind(...guard.values).first();
}

export function commitFormUploads(db: D1Database, page: Page, upload: FormUploadCommit, token: string) {
  const saved = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";
  const keys = JSON.stringify(upload.files.map(({ key }) => key));
  return [
    db.prepare(`UPDATE database_form_uploads SET response_page_id=?,
      response_page_created_at=(SELECT created_at FROM pages_meta WHERE id=?)
      WHERE asset_key IN (SELECT value FROM json_each(?)) AND ${saved}`)
      .bind(upload.pageId, upload.pageId, keys, page.id, token),
    db.prepare(`INSERT INTO uploaded_assets(asset_key,workspace_id,created_by)
      SELECT value,?,NULL FROM json_each(?) WHERE ${saved}`).bind(page.workspaceId, keys, page.id, token),
  ];
}

export function formFilePlacement(db: D1Database, key: string) {
  return db.prepare(`SELECT child.id AS pageId,parent.id AS databaseId,definition.value ->> '$.id' AS propertyId
    FROM database_form_uploads upload
    JOIN pages_meta child ON child.id=upload.response_page_id AND child.created_at=upload.response_page_created_at
    JOIN pages_meta parent ON parent.id=child.parent_id AND parent.workspace_id=child.workspace_id AND parent.type='database'
    JOIN page_content body ON body.page_id=parent.id
    JOIN json_each(body.content,'$.rows') row ON row.value ->> '$.pageId'=child.id
    JOIN json_each(body.content,'$.schema.properties') definition ON definition.value ->> '$.type'='file'
    JOIN json_each(row.value,'$.cells') cell ON cell.key=definition.value ->> '$.id'
    JOIN json_each(CASE WHEN cell.type='array' THEN cell.value ELSE '[]' END) file ON file.value=?
    WHERE upload.asset_key=? AND parent.wrapped_key IS NULL AND child.wrapped_key IS NULL
    LIMIT 1`).bind(`/uploads/${key}`, key).first<{ pageId: string; databaseId: string; propertyId: string }>();
}

export async function discardExpiredFormUploads(db: D1Database, bucket: UploadBucket, now: number) {
  const expires = now - stagedLifetime;
  const { results } = await db.prepare(`UPDATE database_form_uploads SET ready=-1 WHERE asset_key IN (
    SELECT asset_key FROM database_form_uploads WHERE response_page_id IS NULL AND created_at<=?
    ORDER BY created_at LIMIT 250
  ) RETURNING asset_key`).bind(expires).all<{ asset_key: string }>();
  if (!results.length) return;
  const keys = results.map(({ asset_key }) => asset_key);
  await bucket.delete(keys);
  await db.prepare(`DELETE FROM database_form_uploads WHERE response_page_id IS NULL AND created_at<=?
    AND asset_key IN (SELECT value FROM json_each(?))`).bind(expires, JSON.stringify(keys)).run();
}
