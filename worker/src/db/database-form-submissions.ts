import { pageArchiveExistsSql } from './page-archives';
import { pagePermissionRankQuery, permissionRank, type PagePermission } from './permissions';
import type { DatabaseRowMovePlacement } from '../lib/database-row-move-types';
import type { DbProperty } from '../lib/database-types';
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

export interface FormSubmissionMove {
  pageId: string;
  pageCreatedAt: number;
  sourceRowId: string;
  targetRowId: string;
  before: string;
  after: string;
}

export async function planFormSubmissionMove(
  db: D1Database, source: Page, moved: DatabaseRowMovePlacement[], mappings: ReadonlyMap<string, DbProperty>,
): Promise<FormSubmissionMove[]> {
  const { results } = await db.prepare(`SELECT scope.page_id AS pageId,scope.page_created_at AS pageCreatedAt,
      scope.row_id AS sourceRowId,item.value ->> '$.rowId' AS targetRowId,scope.property_ids AS before
    FROM json_each(?) item JOIN database_form_submissions scope ON scope.page_id=item.value ->> '$.pageId'
    JOIN pages_meta child ON child.id=scope.page_id AND child.created_at=scope.page_created_at
    WHERE scope.database_id=? AND scope.database_created_at=? AND child.parent_id=scope.database_id
      AND scope.row_id=item.value ->> '$.sourceRowId' AND item.value ->> '$.rowId' IS NOT NULL`)
    .bind(JSON.stringify(moved), source.id, source.createdAt).all<Omit<FormSubmissionMove, 'after'>>();
  return results.map((scope) => ({
    ...scope,
    after: JSON.stringify((JSON.parse(scope.before) as string[]).flatMap((id) => {
      const property = mappings.get(id);
      return property ? [property.id] : [];
    })),
  }));
}

export function moveFormSubmissionScopes(
  db: D1Database, from: Page, to: Page, changes: FormSubmissionMove[],
  commit: [databaseId: string, token: string], undo = false,
) {
  const fromRow = undo ? '$.targetRowId' : '$.sourceRowId';
  const toRow = undo ? '$.sourceRowId' : '$.targetRowId';
  const before = undo ? '$.after' : '$.before';
  const after = undo ? '$.before' : '$.after';
  return db.prepare(`UPDATE database_form_submissions AS scope
    SET database_id=?,database_created_at=?,row_id=change.value ->> '${toRow}',property_ids=change.value ->> '${after}'
    FROM json_each(?) change JOIN pages_meta child ON child.id=change.value ->> '$.pageId'
    WHERE scope.page_id=child.id AND scope.page_created_at=child.created_at
      AND child.created_at=change.value ->> '$.pageCreatedAt' AND child.parent_id=?
      AND scope.database_id=? AND scope.database_created_at=?
      AND scope.row_id=change.value ->> '${fromRow}' AND scope.property_ids=change.value ->> '${before}'
      AND ${sourceCommitted}`)
    .bind(to.id, to.createdAt, JSON.stringify(changes), to.id, from.id, from.createdAt, ...commit);
}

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
