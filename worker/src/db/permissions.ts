import type { Page } from '../types';
import { rowToPage } from './pages';

export const permissions = ['view', 'comment', 'edit', 'full'] as const;
export type PagePermission = (typeof permissions)[number];
export const permissionRank = (value: PagePermission | null) =>
  value ? permissions.indexOf(value) + 1 : 0;
export const isPermission = (value: unknown): value is PagePermission =>
  permissions.includes(value as PagePermission);
const rankSql = (column: string) =>
  `CASE ${column} WHEN 'full' THEN 4 WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 WHEN 'view' THEN 1 ELSE 0 END`;
// Membership and a page grant are separate: guests receive no team membership.
const seed = (includeLink = false, actor = '?') => `CASE
  WHEN EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=p.id) THEN 0
  ELSE MAX(
  ${includeLink ? `CASE WHEN s.general_access='link' THEN ${rankSql('s.permission')} ELSE 0 END` : '0'},
  CASE WHEN p.owner_id=${actor} AND (p.workspace_id IS NULL OR wm.user_id IS NOT NULL) THEN 4 ELSE 0 END,
  ${rankSql('gr.permission')},
  CASE WHEN s.general_access='workspace' AND wm.user_id IS NOT NULL THEN ${rankSql('s.permission')}
       WHEN s.page_id IS NULL AND p.scope='team' AND tm.user_id IS NOT NULL AND (p.workspace_id IS NULL OR wm.user_id IS NOT NULL)
         AND NOT EXISTS(SELECT 1 FROM pages_meta parent WHERE parent.id=p.parent_id AND parent.scope='team' AND parent.team_id IS p.team_id AND parent.workspace_id IS p.workspace_id) THEN 3 ELSE 0 END
) END`;
const joinPermissions = (actor = '?') => `LEFT JOIN page_access_settings s ON s.page_id=p.id
  LEFT JOIN page_permissions gr ON gr.page_id=p.id AND gr.user_id=${actor}
  LEFT JOIN workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=${actor}
  LEFT JOIN team_members tm ON tm.team_id=p.team_id AND tm.user_id=${actor}`;

/** Bind the page ID and then the actor ID four times, or supply trusted expressions from the outer query. */
export const pagePermissionRankQuery = (includeLink: boolean, page = '?', actor = '?') => `
  WITH RECURSIVE ancestors(id,parent_id,workspace_id) AS (
    SELECT id,parent_id,workspace_id FROM pages_meta WHERE id=${page}
    UNION SELECT p.id,p.parent_id,p.workspace_id FROM pages_meta p JOIN ancestors a ON p.id=a.parent_id AND p.workspace_id IS a.workspace_id
  ) SELECT MAX(${seed(includeLink, actor)}) AS rank FROM pages_meta p JOIN ancestors a ON a.id=p.id ${joinPermissions(actor)}
    WHERE p.scope IN ('personal','team')
`;

export async function pagePermission(
  db: D1Database,
  userId: string,
  page: Page,
  includeLink = true,
): Promise<PagePermission | null> {
  if (!userId || !page || !['personal', 'team'].includes(page.scope ?? '')) return null;
  const row = await db
    .prepare(pagePermissionRankQuery(includeLink && !page.wrappedKey))
    .bind(page.id, userId, userId, userId, userId)
    .first<{ rank: number | null }>();
  return permissions[(row?.rank ?? 0) - 1] ?? null;
}

export async function visiblePages(
  db: D1Database,
  userId: string,
  workspaceId?: string,
): Promise<Array<Page & { permission: PagePermission }>> {
  const result = await db
    .prepare(
      `WITH RECURSIVE access(id,workspace_id,rank) AS (
    SELECT p.id,p.workspace_id,${seed()} FROM pages_meta p ${joinPermissions()}
      WHERE p.scope IN ('personal','team') AND (? IS NULL OR p.workspace_id=?)
    UNION SELECT p.id,p.workspace_id,a.rank FROM pages_meta p JOIN access a ON p.parent_id=a.id AND p.workspace_id IS a.workspace_id
      WHERE a.rank>0 AND p.scope IN ('personal','team')
  ) SELECT p.*,r.rank AS permission_rank FROM pages_meta p JOIN (SELECT id,MAX(rank) AS rank FROM access GROUP BY id HAVING MAX(rank)>0) r ON r.id=p.id
    ORDER BY p.created_at,p.id`,
    )
    .bind(userId, userId, userId, userId, workspaceId ?? null, workspaceId ?? null)
    .all();
  return result.results.map((row) => ({
    ...rowToPage(row as unknown as Parameters<typeof rowToPage>[0]),
    permission: permissions[Number(row.permission_rank) - 1]!,
  }));
}

export async function canBrowseWorkspace(
  db: D1Database,
  id: string,
  userId: string,
): Promise<boolean> {
  return !!(await db
    .prepare(
      `SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?
    UNION ALL SELECT 1 FROM page_permissions g JOIN pages_meta p ON p.id=g.page_id WHERE p.workspace_id=? AND g.user_id=? LIMIT 1`,
    )
    .bind(id, userId, id, userId)
    .first());
}

export async function sharingDetails(db: D1Database, page: Page, userId: string) {
  const general = await db
    .prepare('SELECT general_access AS access,permission FROM page_access_settings WHERE page_id=?')
    .bind(page.id)
    .first<{ access: 'restricted' | 'workspace' | 'link'; permission: PagePermission }>();
  const people = await db
    .prepare(
      `SELECT u.id,u.name,u.username,u.email,u.profile_image AS profileImage,g.permission FROM page_permissions g JOIN users u ON u.id=g.user_id WHERE g.page_id=? ORDER BY g.created_at,u.id`,
    )
    .bind(page.id)
    .all();
  const owner = page.ownerId
    ? await db
        .prepare(
          'SELECT id,name,username,email,profile_image AS profileImage FROM users WHERE id=?',
        )
        .bind(page.ownerId)
        .first()
    : null;
  const parent = page.parentId
    ? await db
        .prepare('SELECT id,title FROM pages_meta WHERE id=?')
        .bind(page.parentId)
        .first<{ id: string; title: string }>()
    : null;
  const inherited =
    parent && (await pagePermission(db, userId, { ...page, id: parent.id })) ? parent : null;
  return {
    general: general ?? {
      access: page.scope === 'team' ? 'team' : 'restricted',
      permission: 'edit',
    },
    people: people.results,
    owner,
    permission: await pagePermission(db, userId, page),
    inherited,
    linkAccess: !!(await linkPermission(db, page)),
  };
}

export const linkPermissionRankQuery = (page = '?') => `
  WITH RECURSIVE ancestors(id,parent_id,workspace_id) AS (
    SELECT id,parent_id,workspace_id FROM pages_meta WHERE id=${page}
    UNION SELECT p.id,p.parent_id,p.workspace_id FROM pages_meta p JOIN ancestors a ON p.id=a.parent_id AND p.workspace_id IS a.workspace_id
  ) SELECT MAX(${rankSql('s.permission')}) AS rank FROM page_access_settings s JOIN ancestors a ON a.id=s.page_id WHERE s.general_access='link'
`;

/** Link access is unlisted and never creates workspace membership. */
export async function linkPermission(db: D1Database, page: Page): Promise<PagePermission | null> {
  if (page.wrappedKey || !['personal', 'team'].includes(page.scope ?? '')) return null;
  const row = await db.prepare(linkPermissionRankQuery()).bind(page.id).first<{ rank: number | null }>();
  return permissions[(row?.rank ?? 0) - 1] ?? null;
}
