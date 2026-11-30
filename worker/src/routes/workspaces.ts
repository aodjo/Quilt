import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { AppEnv } from '../types';
import { createWorkspace, listWorkspaces, workspaceRole } from '../db/workspaces';
import { getUserByEmail, insertUser } from '../db/users';
import { getSsoConfig } from '../db/config';
import { isBlockedIdentity } from '../lib/access-policy';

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
        'DELETE FROM page_permissions WHERE user_id=? AND page_id IN (SELECT id FROM pages_meta WHERE workspace_id=?)',
      )
      .bind(userId, id),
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
