import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { nanoid } from 'nanoid';
import type { AppEnv } from '../types';
import { createWorkspace, listWorkspaces, workspaceRole } from '../db/workspaces';
import { getUserByEmail, insertUser } from '../db/users';
import { getSsoConfig } from '../db/config';
import { isBlockedIdentity } from '../lib/access-policy';
import { workspaceContentCsv } from '../lib/workspace-content-csv';
import { getWorkspaceTrashRetention, parseWorkspaceTrashRetention, updateWorkspaceTrashRetention } from '../db/trash-retention';
import { readWorkspacePageAnalytics, setWorkspacePageAnalytics } from '../db/page-analytics';
import { purgeWorkspaceContent, workspaceContentPermissions } from '../db/workspace-content';
import { parseWorkspaceContentFilters, readWorkspaceContentCursor, searchWorkspaceContent, workspaceContentFacets } from '../db/workspace-content-search';
import { DatabaseRowRestoreConflict, WorkspaceTrashRestoreConflict, restoreWorkspaceTrash } from '../db/trash';
import { isPermission, pagePermission } from '../db/permissions';
import { readWorkspaceContentManagement, mutateWorkspaceContentManagement, WorkspaceContentManagementConflict } from '../db/workspace-content-management';
import type { WorkspaceContentManagementRequest } from '../lib/workspace-content-types';

export const workspaceRouter = new Hono<AppEnv>();

workspaceRouter.get('/workspaces', async (c) => {
  const userId = c.get('userId');
  const invitations = await c.env.DB.prepare(
    `SELECT i.id,i.workspace_id AS workspaceId,w.name AS workspaceName FROM workspace_invites i
    JOIN workspaces w ON w.id=i.workspace_id WHERE i.user_id=? AND i.status='pending' ORDER BY i.created_at`,
  )
    .bind(userId)
    .all();
  return c.json({
    workspaces: await listWorkspaces(c.env.DB, userId),
    invitations: invitations.results,
  });
});

workspaceRouter.post('/workspaces', async (c) => {
  const body = await c.req.json<{ name?: unknown }>().catch(() => ({ name: null }));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) return c.json({ error: c.get('t')('workspace.nameInvalid') }, 400);
  return c.json({ workspace: await createWorkspace(c.env.DB, c.get('userId'), name) }, 201);
});

workspaceRouter.use('/workspaces/:id/*', async (c, next) => {
  const role = await workspaceRole(c.env.DB, c.req.param('id')!, c.get('userId'));
  if (!role) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  return next();
});

const requireWorkspaceOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  const role = await workspaceRole(c.env.DB, c.req.param('id')!, c.get('userId'));
  c.header('Cache-Control', 'private, no-store');
  if (role !== 'owner') return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  return next();
};
workspaceRouter.use('/workspaces/:id/retention', requireWorkspaceOwner);
workspaceRouter.use('/workspaces/:id/page-analytics', requireWorkspaceOwner);
workspaceRouter.use('/workspaces/:id/content-search', requireWorkspaceOwner);
workspaceRouter.use('/workspaces/:id/content-search/*', requireWorkspaceOwner);

workspaceRouter.get('/workspaces/:id/page-analytics', async (c) => {
  const policy = await readWorkspacePageAnalytics(c.env.DB, c.req.param('id'));
  return policy ? c.json(policy) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

workspaceRouter.put('/workspaces/:id/page-analytics', async (c) => {
  const body = await c.req.json<{ enabled?: unknown }>().catch(() => null);
  if (typeof body?.enabled !== 'boolean')
    return c.json({ error: c.get('t')('api.invalidWorkspaceAnalyticsPolicy') }, 400);
  const policy = await setWorkspacePageAnalytics(c.env.DB, c.req.param('id'), c.get('userId'), body.enabled);
  return policy ? c.json(policy) : c.json({ error: c.get('t')('errors.forbidden') }, 403);
});

workspaceRouter.get('/workspaces/:id/retention', async (c) => {
  const policy = await getWorkspaceTrashRetention(c.env.DB, c.req.param('id'));
  return policy ? c.json(policy) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

workspaceRouter.put('/workspaces/:id/retention', async (c) => {
  const body = await c.req.json<{ confirmationName?: unknown }>().catch(() => null);
  const policy = parseWorkspaceTrashRetention(body);
  if (!policy) return c.json({ error: c.get('t')('workspaceContent.retentionInvalid') }, 400);
  const workspaceId = c.req.param('id'), actorId = c.get('userId');
  const confirmationName = typeof body?.confirmationName === 'string' ? body.confirmationName : null;
  const updated = await updateWorkspaceTrashRetention(c.env.DB, workspaceId, actorId, policy, { confirmationName });
  if (updated) return c.json(updated);
  if (await workspaceRole(c.env.DB, workspaceId, actorId) !== 'owner')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  return c.json({ error: c.get('t')('workspaceContent.retentionNameInvalid') }, 409);
});

function readContentSearchParameters(input: Record<string, string>) {
  const status = input.status ?? 'trash';
  const query = input.q ?? '';
  const filters = parseWorkspaceContentFilters(input);
  if ((status !== 'active' && status !== 'trash' && status !== 'deleted') || query.length > 150 || !filters) return null;
  return { status, query, filters } as const;
}

workspaceRouter.get('/workspaces/:id/content-search', async (c) => {
  const search = readContentSearchParameters(c.req.query());
  const cursorValue = c.req.query('cursor');
  const cursor = cursorValue ? readWorkspaceContentCursor(cursorValue) : null;
  if (!search || (cursorValue && !cursor))
    return c.json({ error: c.get('t')('workspaceContent.searchInvalid') }, 400);
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  return c.json(await searchWorkspaceContent(c.env.DB, actor, search.status, search.query, cursor, search.filters));
});

workspaceRouter.get('/workspaces/:id/content-search/export', async (c) => {
  const search = readContentSearchParameters(c.req.query());
  if (!search) return c.json({ error: c.get('t')('workspaceContent.searchInvalid') }, 400);
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  const body = await workspaceContentCsv(c.env.DB, actor, search.status, search.query, search.filters, c.get('locale'), c.req.raw.signal);
  return c.body(body, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="workspace-content.csv"',
    'Cache-Control': 'private, no-store',
  });
});

workspaceRouter.get('/workspaces/:id/content-search/facets', async (c) => {
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  return c.json(await workspaceContentFacets(c.env.DB, actor));
});

function readContentPermissionChange(raw: unknown): WorkspaceContentManagementRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { kind, access, permission, userId, generation } = raw as Record<string, unknown>;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null;
  if (kind === 'unpublish') return { kind, generation };
  if (kind === 'general' && (access === 'restricted' || access === 'workspace' || access === 'link') &&
      isPermission(permission) && (access !== 'link' || permission !== 'full'))
    return { kind, access, permission, generation };
  if (typeof userId !== 'string' || !userId || userId.length > 100) return null;
  if (kind === 'revoke') return { kind, userId, generation };
  if (kind === 'grant' && isPermission(permission)) return { kind, userId, permission, generation };
  return null;
}

workspaceRouter.get('/workspaces/:id/content-search/manage/:status/:recordId', async (c) => {
  const status = c.req.param('status');
  if (status !== 'active' && status !== 'trash') return c.json({ error: c.get('t')('errors.notFound') }, 404);
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  const detail = await readWorkspaceContentManagement(c.env.DB, actor, status, c.req.param('recordId'));
  return detail ? c.json(detail) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

workspaceRouter.patch('/workspaces/:id/content-search/manage/:status/:recordId', async (c) => {
  const status = c.req.param('status');
  const t = c.get('t');
  if (status !== 'active' && status !== 'trash') return c.json({ error: t('errors.notFound') }, 404);
  const request = readContentPermissionChange(await c.req.json<unknown>().catch(() => null));
  if (!request || (request.kind === 'unpublish' && status !== 'active'))
    return c.json({ error: t('sharing.invalid') }, 400);
  const { generation, ...change } = request;
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  try {
    const detail = await mutateWorkspaceContentManagement(c.env.DB, actor, status, c.req.param('recordId'), change, generation);
    return detail ? c.json(detail) : c.json({ error: t('errors.notFound') }, 404);
  } catch (error) {
    if (error instanceof WorkspaceContentManagementConflict) {
      const message = {
        stale: 'workspaceContent.permissionsStale', protected: 'sharing.encrypted',
        ownerImmutable: 'sharing.ownerImmutable', invalidRecipient: 'workspaceContent.permissionsRecipient',
      }[error.reason];
      return c.json({ error: t(message) }, 409);
    }
    throw error;
  }
});

workspaceRouter.get('/workspaces/:id/content-search/:trashId/permissions', async (c) => {
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  const permissions = await workspaceContentPermissions(c.env.DB, actor, c.req.param('trashId'));
  return permissions ? c.json(permissions) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

workspaceRouter.post('/workspaces/:id/content-search/:trashId/restore', async (c) => {
  const t = c.get('t');
  const body = await c.req.json<{ destination?: unknown }>().catch(() => null);
  const destination = body?.destination;
  if (destination !== 'original' && destination !== 'private')
    return c.json({ error: t('workspaceContent.destinationInvalid') }, 400);
  const actorId = c.get('userId');
  try {
    const restored = await restoreWorkspaceTrash(c.env.DB, c.req.param('trashId'), {
      workspaceId: c.req.param('id'), actorId, destination,
    });
    if (!restored) return c.json({ error: t('errors.notFound') }, 404);
    const canOpen = !!await pagePermission(c.env.DB, actorId, restored, false);
    return c.json({ page: { id: restored.id }, canOpen });
  } catch (error) {
    if (error instanceof WorkspaceTrashRestoreConflict) return c.json({ error: t(`workspaceContent.${error.reason}`) }, 409);
    if (error instanceof DatabaseRowRestoreConflict) return c.json({ error: error.message }, 409);
    throw error;
  }
});

workspaceRouter.delete('/workspaces/:id/content-search/:trashId', async (c) => {
  const actor = { workspaceId: c.req.param('id'), actorId: c.get('userId') };
  if (!await purgeWorkspaceContent(c.env.DB, actor, c.req.param('trashId')))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  return c.json({ success: true });
});

workspaceRouter.get('/workspaces/:id', async (c) => {
  const id = c.req.param('id'),
    role = await workspaceRole(c.env.DB, id, c.get('userId'));
  if (!role) return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const members = await c.env.DB.prepare(
    `SELECT u.id,u.username,u.name,u.email,m.role FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? ORDER BY m.role DESC,m.joined_at,u.id`,
  )
    .bind(id)
    .all();
  const invitations =
    role === 'owner'
      ? await c.env.DB.prepare(
          `SELECT i.id,u.email,u.username FROM workspace_invites i JOIN users u ON u.id=i.user_id
    WHERE i.workspace_id=? AND i.status='pending' ORDER BY i.created_at`,
        )
          .bind(id)
          .all()
      : { results: [] };
  return c.json({ members: members.results, invitations: invitations.results });
});

workspaceRouter.put('/workspaces/:id', async (c) => {
  const id = c.req.param('id');
  if ((await workspaceRole(c.env.DB, id, c.get('userId'))) !== 'owner')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const body = await c.req.json<{ name?: unknown }>().catch(() => ({ name: null }));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) return c.json({ error: c.get('t')('workspace.nameInvalid') }, 400);
  await c.env.DB.prepare('UPDATE workspaces SET name=?,updated_at=? WHERE id=?')
    .bind(name, Date.now(), id)
    .run();
  return c.json({ success: true });
});

workspaceRouter.post('/workspaces/:id/invitations', async (c) => {
  const id = c.req.param('id');
  if ((await workspaceRole(c.env.DB, id, c.get('userId'))) !== 'owner')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  const body = await c.req.json<{ email?: unknown }>().catch(() => ({ email: null }));
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
    return c.json({ error: c.get('t')('auth.emailRequired') }, 400);
  if (
    isBlockedIdentity(
      { email, emailVerified: true },
      await getSsoConfig(c.env.DB),
      c.env.ADMIN_EMAIL,
    )
  )
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  let user = await getUserByEmail(c.env.DB, email);
  if (!user) {
    const now = Date.now();
    try {
      await insertUser(c.env.DB, {
        id: `u_${nanoid(16)}`,
        username: `invited_${nanoid(12).toLowerCase()}`,
        name: '',
        profileImage: '',
        email,
        emailVerified: false,
        googleSub: null,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (!(await getUserByEmail(c.env.DB, email))) throw error;
    }
    user = await getUserByEmail(c.env.DB, email);
  }
  if (!user) return c.json({ error: c.get('t')('errors.internal') }, 500);
  if (await workspaceRole(c.env.DB, id, user.id))
    return c.json({ error: c.get('t')('workspace.alreadyMember') }, 409);
  await c.env.DB.prepare(
    `INSERT INTO workspace_invites(id,workspace_id,user_id,invited_by,status,created_at) VALUES (?,?,?,?,'pending',?)
    ON CONFLICT(workspace_id,user_id) DO UPDATE SET invited_by=excluded.invited_by,status='pending',created_at=excluded.created_at`,
  )
    .bind(`wi_${nanoid(16)}`, id, user.id, c.get('userId'), Date.now())
    .run();
  return c.json({ success: true });
});

workspaceRouter.delete('/workspaces/:id/invitations/:inviteId', async (c) => {
  if ((await workspaceRole(c.env.DB, c.req.param('id'), c.get('userId'))) !== 'owner')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  await c.env.DB.prepare(
    "UPDATE workspace_invites SET status='declined' WHERE id=? AND workspace_id=? AND status='pending'",
  )
    .bind(c.req.param('inviteId'), c.req.param('id'))
    .run();
  return c.json({ success: true });
});

async function removeMembership(db: D1Database, id: string, userId: string) {
  await db.batch([
    db
      .prepare(
        `DELETE FROM page_permissions WHERE user_id=? AND page_id IN (
          SELECT id FROM pages_meta WHERE workspace_id=?
          UNION SELECT page_id FROM trash_meta WHERE retention_workspace_id=?
        )`,
      )
      .bind(userId, id, id),
    db
      .prepare(
        'DELETE FROM page_shares WHERE user_id=? AND page_id IN (SELECT id FROM pages_meta WHERE workspace_id=?)',
      )
      .bind(userId, id),
    db
      .prepare(
        'DELETE FROM team_members WHERE user_id=? AND team_id IN (SELECT id FROM teams WHERE workspace_id=?)',
      )
      .bind(userId, id),
    db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').bind(id, userId),
    db
      .prepare("UPDATE workspace_invites SET status='declined' WHERE workspace_id=? AND user_id=?")
      .bind(id, userId),
  ]);
}

workspaceRouter.delete('/workspaces/:id/members/:userId', async (c) => {
  const id = c.req.param('id'),
    target = c.req.param('userId');
  if ((await workspaceRole(c.env.DB, id, c.get('userId'))) !== 'owner')
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if ((await workspaceRole(c.env.DB, id, target)) === 'owner')
    return c.json({ error: c.get('t')('workspace.ownerCannotLeave') }, 400);
  await removeMembership(c.env.DB, id, target);
  return c.json({ success: true });
});

workspaceRouter.post('/workspaces/:id/leave', async (c) => {
  const id = c.req.param('id'),
    userId = c.get('userId');
  if ((await workspaceRole(c.env.DB, id, userId)) === 'owner')
    return c.json({ error: c.get('t')('workspace.ownerCannotLeave') }, 400);
  await removeMembership(c.env.DB, id, userId);
  return c.json({ success: true });
});

for (const action of ['accept', 'decline'] as const)
  workspaceRouter.post(`/workspace-invitations/:inviteId/${action}`, async (c) => {
    const invite = await c.env.DB.prepare(
      "SELECT id,workspace_id AS workspaceId,user_id AS userId FROM workspace_invites WHERE id=? AND status='pending'",
    )
      .bind(c.req.param('inviteId'))
      .first<{ id: string; workspaceId: string; userId: string }>();
    if (!invite) return c.json({ error: c.get('t')('errors.notFound') }, 404);
    if (invite.userId !== c.get('userId'))
      return c.json({ error: c.get('t')('errors.forbidden') }, 403);
    if (action === 'accept') {
      await c.env.DB.batch([
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at) SELECT workspace_id,user_id,'member',? FROM workspace_invites WHERE id=? AND user_id=? AND status='pending'",
        ).bind(Date.now(), invite.id, invite.userId),
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO team_members(team_id,user_id,joined_at) SELECT t.id,i.user_id,? FROM teams t JOIN workspace_invites i ON i.workspace_id=t.workspace_id WHERE t.is_default=1 AND i.id=? AND i.user_id=? AND i.status='pending'",
        ).bind(Date.now(), invite.id, invite.userId),
        c.env.DB.prepare(
          "UPDATE workspace_invites SET status='accepted' WHERE id=? AND status='pending'",
        ).bind(invite.id),
      ]);
      if (!(await workspaceRole(c.env.DB, invite.workspaceId, invite.userId)))
        return c.json({ error: c.get('t')('errors.notFound') }, 404);
    } else
      await c.env.DB.prepare("UPDATE workspace_invites SET status='declined' WHERE id=?")
        .bind(invite.id)
        .run();
    return c.json({ success: true, workspaceId: invite.workspaceId });
  });
