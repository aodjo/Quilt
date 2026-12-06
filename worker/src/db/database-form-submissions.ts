import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank, type PagePermission } from './permissions';
import type { Page } from '../types';

interface DatabaseFormSubmissionScope {
  database_id: string;
  database_created_at: number;
  row_id: string;
  property_ids: string;
}

export interface DatabaseFormSubmissionGrant {
  pageId: string;
  rowId: string;
  actorId: string;
  permission: PagePermission;
  grantedBy: string | null;
  propertyIds: string[];
}

export interface DatabaseFormSubmissionEdit {
  page: Page;
  actorId: string;
  rowId: string;
}

const sourceCommitted = "EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content ->> '_commit'=?)";

export function recordFormSubmission(db: D1Database, source: Page, grant: DatabaseFormSubmissionGrant, token: string, now: number) {
  return [
    db.prepare(`INSERT INTO database_form_submissions(page_id,page_created_at,database_id,database_created_at,row_id,property_ids)
      SELECT child.id,child.created_at,?,?,?,? FROM pages_meta child WHERE child.id=? AND child.parent_id=? AND ${sourceCommitted}`)
      .bind(source.id, source.createdAt, grant.rowId, JSON.stringify(grant.propertyIds), grant.pageId, source.id, source.id, token),
    db.prepare(`INSERT INTO page_permissions(page_id,user_id,permission,granted_by,created_at)
      SELECT page_id,?,?,?,? FROM database_form_submissions WHERE page_id=? AND ${sourceCommitted}`)
      .bind(grant.actorId, grant.permission, grant.grantedBy, now, grant.pageId, source.id, token),
  ];
}

export function formSubmissionScope(db: D1Database, child: Page) {
  return db.prepare(`SELECT database_id,database_created_at,row_id,property_ids FROM database_form_submissions
    WHERE page_id=? AND page_created_at=? AND database_id=?`)
    .bind(child.id, child.createdAt, child.parentId).first<DatabaseFormSubmissionScope>();
}

export function formSubmissionEditPreconditions(source: Page, edit?: DatabaseFormSubmissionEdit) {
  if (!edit) return { sql: '', values: [] };
  const { page: child, actorId, rowId } = edit;
  return {
    sql: `AND EXISTS(SELECT 1 FROM pages_meta child JOIN database_form_submissions scope ON scope.page_id=child.id
      WHERE child.id=? AND child.created_at=? AND child.parent_id=page_content.page_id AND child.workspace_id IS ?
        AND child.type='doc' AND NULLIF(child.wrapped_key,'') IS NULL
        AND scope.page_created_at=child.created_at AND scope.database_id=child.parent_id AND scope.database_created_at=?
        AND scope.row_id=? AND NOT ${pageArchiveExistsSql('child.id')}
        AND COALESCE((${pagePermissionRankQuery(false, 'child.id')}),0)>=?)`,
    values: [child.id, child.createdAt, source.workspaceId, source.createdAt, rowId,
      actorId, actorId, actorId, actorId, permissionRank('edit')],
  };
}
