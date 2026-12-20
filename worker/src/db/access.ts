/**
 * Page and trash access checks.
 *
 * Page reads use the permission resolver. Mutations additionally require the
 * relevant edit, comment or full-access level in the route handler.
 *
 * They live in their own module so both db/pages.ts and db/trash.ts can
 * re-export them without an import cycle.
 */
import type { Page } from '../types';
import { pagePermission } from './permissions';

/** The subset of page metadata an access decision actually depends on. */
export interface AccessiblePageMeta {
  id?: string;
  scope?: string | null;
  ownerId?: string | null;
  teamId?: string | null;
  workspaceId?: string | null;
}

/**
 * Returns true when a user may read or write a page.
 *
 * Denies by default. A page whose scope is missing or unrecognised belongs to
 * nobody, so nobody may touch it — that is deliberate, not an oversight: those
 * rows exist in databases that predate scoping and must stay unreachable
 * instead of falling through to "everyone".
 *
 * Team access is one point lookup on team_members' primary key. The Express
 * version loaded every team and every member list to answer the same question.
 *
 * @param db D1 binding.
 * @param userId Caller's user id.
 * @param page Page metadata, or null.
 * @return True when access is allowed.
 */
export async function canAccessPage(
  db: D1Database,
  userId: string,
  page: Page | AccessiblePageMeta | null | undefined,
): Promise<boolean> {
  if (!page || !userId) return false;
  if (page.id) return !!(await pagePermission(db, userId, page as Page));
  if (
    page.workspaceId &&
    !(await db
      .prepare('SELECT 1 AS ok FROM workspace_members WHERE workspace_id=? AND user_id=?')
      .bind(page.workspaceId, userId)
      .first())
  )
    return false;

  if (page.scope === 'personal') {
    return !!page.ownerId && page.ownerId === userId;
  }

  if (page.scope === 'team') {
    if (!page.teamId) return false;
    // A team_members row cannot exist without its team (FK), so its presence
    // proves both halves of the Express check: team exists AND user is member.
    const row = await db
      .prepare('SELECT 1 AS ok FROM team_members WHERE team_id = ? AND user_id = ?')
      .bind(page.teamId, userId)
      .first<{ ok: number }>();
    return !!row;
  }

  return false;
}

/**
 * Returns true when a user may see and act on one trashed page.
 *
 * Note the deliberate difference from canAccessPage: a trashed row with a
 * missing scope falls back to its owner rather than being denied. Trash is the
 * last copy of that data, and an unreadable trash entry is unrecoverable data
 * loss, which is exactly what the soft delete exists to prevent.
 *
 * The team branch carries the same fallback for the same reason: deleting a
 * team trashes its pages and drops the team from every member's teamIds, so
 * without it those pages would sit in the trash table invisible and
 * unrestorable forever.
 *
 * @param db D1 binding.
 * @param userId Caller's user id.
 * @param teamIds Teams the caller belongs to.
 * @param pageMeta Snapshotted page metadata from the trash entry.
 * @return True when access is allowed.
 */
export async function canAccessTrashMeta(
  db: D1Database,
  userId: string,
  teamIds: readonly string[],
  pageMeta: Page | AccessiblePageMeta | null | undefined,
): Promise<boolean> {
  const meta: AccessiblePageMeta = pageMeta && typeof pageMeta === 'object' ? pageMeta : {};
  if (!userId) return false;
  if (
    meta.workspaceId &&
    !(await db
      .prepare('SELECT 1 AS ok FROM workspace_members WHERE workspace_id=? AND user_id=?')
      .bind(meta.workspaceId, userId)
      .first())
  )
    return false;
  if (
    meta.id &&
    (await db
      .prepare(
        'SELECT 1 FROM page_access_settings WHERE page_id=? UNION ALL SELECT 1 FROM page_permissions WHERE page_id=? LIMIT 1',
      )
      .bind(meta.id, meta.id)
      .first())
  )
    return meta.ownerId === userId;

  if (meta.scope === 'personal') return meta.ownerId === userId;

  if (meta.scope === 'team') {
    if (meta.teamId && teamIds.includes(meta.teamId)) return true;
    const team = meta.teamId
      ? await db
          .prepare('SELECT 1 AS ok FROM teams WHERE id = ?')
          .bind(meta.teamId)
          .first<{ ok: number }>()
      : null;
    if (!team) return meta.ownerId === userId;
    return false;
  }

  return meta.ownerId === userId;
}
