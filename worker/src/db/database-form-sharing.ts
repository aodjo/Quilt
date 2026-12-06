import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank } from './permissions';
import type { DbFormAudience, DbFormSubmissionAccess } from '../lib/database-types';
import type { Page } from '../types';

export interface DatabaseFormSharingRow {
  database_id: string;
  database_created_at: number;
  view_id: string;
  audience: DbFormAudience;
  public_token: string | null;
  response_window: number;
  response_count: number;
  workspace_anonymous: number;
  submission_access: DbFormSubmissionAccess;
  submission_granted_by: string | null;
}

export const PUBLIC_FORM_RESPONSE_LIMIT = 90;

export type DatabaseFormAdmission =
  | { kind: 'workspace'; viewId: string; actorId: string; anonymous: boolean; submissionAccess: DbFormSubmissionAccess }
  | { kind: 'public'; viewId: string; token: string; window: number };

export function readDatabaseFormSharing(db: D1Database, page: Page, viewId: string) {
  return db.prepare(`SELECT * FROM database_form_sharing
    WHERE database_id=? AND database_created_at=? AND view_id=?`)
    .bind(page.id, page.createdAt, viewId).first<DatabaseFormSharingRow>();
}

export function readPublicDatabaseForm(db: D1Database, token: string) {
  return db.prepare(`SELECT * FROM database_form_sharing WHERE public_token=? AND audience='public'`)
    .bind(token).first<DatabaseFormSharingRow>();
}

export function recordDatabaseFormCopySharing(db: D1Database, page: Page, sourceViewId: string, targetViewId: string,
  actorId: string, commitToken: string,
) {
  return db.prepare(`INSERT INTO database_form_sharing
    (database_id,database_created_at,view_id,audience,workspace_anonymous,submission_access,submission_granted_by)
    SELECT source.database_id,source.database_created_at,?,
      CASE WHEN source.audience='public' THEN 'workspace' ELSE source.audience END,
      source.workspace_anonymous,source.submission_access,CASE WHEN source.submission_access<>'none' THEN ? END
    FROM database_form_sharing source WHERE source.database_id=? AND source.database_created_at=? AND source.view_id=?
      AND EXISTS(SELECT 1 FROM page_content WHERE page_id=source.database_id AND content ->> '_commit'=?)`)
    .bind(targetViewId, actorId, page.id, page.createdAt, sourceViewId, commitToken);
}

export function workspaceFormAdmission(page: Page, actorId: string) {
  return {
    sql: `(EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?)
      OR COALESCE((${pagePermissionRankQuery(false)}),0)>=?)`,
    values: [page.workspaceId, actorId, page.id, actorId, actorId, actorId, actorId, permissionRank('view')],
  };
}

export function formResponsePreconditions(page: Page, response?: DatabaseFormAdmission) {
  if (!response) return { sql: '', values: [] };
  const live = `AND NOT ${pageArchiveExistsSql('page_content.page_id')}`;
  const scope = [page.id, page.createdAt, response.viewId];
  const share = 'database_id=? AND database_created_at=? AND view_id=?';
  if (response.kind === 'workspace') {
    const access = workspaceFormAdmission(page, response.actorId);
    return {
      sql: `${live} AND ${access.sql}
        AND COALESCE((SELECT audience FROM database_form_sharing WHERE ${share}), 'workspace')='workspace'
        AND COALESCE((SELECT workspace_anonymous FROM database_form_sharing WHERE ${share}), 0)=?
        AND COALESCE((SELECT submission_access FROM database_form_sharing WHERE ${share}), 'none')=?`,
      values: [...access.values, ...scope, ...scope, Number(response.anonymous), ...scope, response.submissionAccess],
    };
  }
  return {
    sql: `${live} AND EXISTS(SELECT 1 FROM database_form_sharing WHERE ${share}
      AND audience='public' AND public_token=? AND (response_window<>? OR response_count<?))`,
    values: [...scope, response.token, response.window, PUBLIC_FORM_RESPONSE_LIMIT],
  };
}

export function recordPublicFormResponse(
  db: D1Database, response: Extract<DatabaseFormAdmission, { kind: 'public' }>, page: Page, commitToken: string,
) {
  return db.prepare(`UPDATE database_form_sharing
    SET response_count=CASE WHEN response_window=? THEN response_count+1 ELSE 1 END,response_window=?
    WHERE database_id=? AND database_created_at=? AND view_id=? AND public_token=?
      AND EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)`)
    .bind(response.window, response.window, page.id, page.createdAt, response.viewId, response.token, page.id, commitToken);
}

export async function saveDatabaseFormSharing(
  db: D1Database, page: Page, viewId: string, actorId: string, expectedContent: string, audience: DbFormAudience,
  { workspaceAnonymous, submissionAccess }: { workspaceAnonymous?: boolean; submissionAccess?: DbFormSubmissionAccess },
) {
  const token = audience === 'public' ? crypto.randomUUID() : null;
  const anonymous = workspaceAnonymous === undefined ? null : Number(workspaceAnonymous);
  const grantor = submissionAccess === undefined ? null : actorId;
  return db.prepare(`INSERT INTO database_form_sharing
    (database_id,database_created_at,view_id,audience,public_token,workspace_anonymous,submission_access,submission_granted_by)
    SELECT page.id,page.created_at,?,?,?,COALESCE(?,0),COALESCE(?,'none'),? FROM pages_meta page
    JOIN page_content body ON body.page_id=page.id AND body.type='database'
    WHERE page.id=? AND page.created_at=? AND page.workspace_id IS ? AND page.type='database'
      AND NULLIF(page.wrapped_key,'') IS NULL AND body.content=?
      AND NOT ${pageArchiveExistsSql('page.id')}
      AND (${pagePermissionRankQuery(false, 'page.id')})>=?
    ON CONFLICT(database_id,view_id) DO UPDATE SET
      database_created_at=excluded.database_created_at,
      audience=excluded.audience,
      workspace_anonymous=COALESCE(?,CASE WHEN database_form_sharing.database_created_at=excluded.database_created_at
        THEN database_form_sharing.workspace_anonymous ELSE 0 END),
      submission_access=COALESCE(?,CASE WHEN database_form_sharing.database_created_at=excluded.database_created_at
        THEN database_form_sharing.submission_access ELSE 'none' END),
      submission_granted_by=COALESCE(excluded.submission_granted_by,CASE
        WHEN database_form_sharing.database_created_at=excluded.database_created_at THEN database_form_sharing.submission_granted_by END),
      public_token=CASE WHEN database_form_sharing.database_created_at=excluded.database_created_at
        AND database_form_sharing.audience='public' AND excluded.audience='public'
        THEN database_form_sharing.public_token ELSE excluded.public_token END
    RETURNING *`)
    .bind(viewId, audience, token, anonymous, submissionAccess ?? null, grantor, page.id, page.createdAt, page.workspaceId,
      expectedContent, actorId, actorId, actorId, actorId, permissionRank('full'), anonymous, submissionAccess ?? null)
    .first<DatabaseFormSharingRow>();
}
