import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { AppEnv } from '../types';
import { getPage } from '../db/pages';
import { isPermission, pagePermission, sharingDetails } from '../db/permissions';
import { workspaceRole } from '../db/workspaces';
import { getUserByEmail, insertUser } from '../db/users';
import { getSsoConfig } from '../db/config';
import { isBlockedIdentity } from '../lib/access-policy';

export const pagePermissionsRouter = new Hono<AppEnv>();
pagePermissionsRouter.use('/pages/:id/sharing*', async (c, next) => {
  const page = await getPage(c.env.DB, c.req.param('id')!);
  if (!page) return c.json({ error: c.get('t')('errors.notFound') }, 404);
  const permission = await pagePermission(c.env.DB, c.get('userId'), page);
  if (!permission || (c.req.method !== 'GET' && permission !== 'full'))
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if (c.req.method !== 'GET' && page.wrappedKey)
    return c.json({ error: c.get('t')('sharing.encrypted') }, 409);
  return next();
});
pagePermissionsRouter.get('/pages/:id/sharing', async (c) =>
  c.json(
    await sharingDetails(c.env.DB, (await getPage(c.env.DB, c.req.param('id')))!, c.get('userId')),
  ),
);
pagePermissionsRouter.put('/pages/:id/sharing', async (c) => {
  const page = (await getPage(c.env.DB, c.req.param('id')))!;
  const body = await c.req
    .json<{ access?: unknown; permission?: unknown }>()
    .catch(() => ({}) as { access?: unknown; permission?: unknown });
  if (
    !body ||
    !['restricted', 'workspace', 'link'].includes(String(body.access)) ||
    !isPermission(body.permission) ||
    (body.access === 'link' && body.permission === 'full')
  )
    return c.json({ error: c.get('t')('sharing.invalid') }, 400);
  if (
    body.access === 'workspace' &&
    (!page.workspaceId || !(await workspaceRole(c.env.DB, page.workspaceId, c.get('userId'))))
  )
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  await c.env.DB.prepare(
    `INSERT INTO page_access_settings(page_id,general_access,permission) VALUES (?,?,?) ON CONFLICT(page_id) DO UPDATE SET general_access=excluded.general_access,permission=excluded.permission`,
  )
    .bind(page.id, body.access, body.permission)
    .run();
  return c.json(await sharingDetails(c.env.DB, page, c.get('userId')));
});
pagePermissionsRouter.post('/pages/:id/sharing/people', async (c) => {
  const page = (await getPage(c.env.DB, c.req.param('id')))!;
  const body = await c.req
    .json<{ email?: unknown; permission?: unknown }>()
    .catch(() => ({}) as { email?: unknown; permission?: unknown });
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    email.length > 254 ||
    !isPermission(body.permission)
  )
    return c.json({ error: c.get('t')('sharing.invalid') }, 400);
  if (
    isBlockedIdentity(
      { email, emailVerified: true },
      await getSsoConfig(c.env.DB),
      c.env.ADMIN_EMAIL,
    )
  )
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  let recipient = await getUserByEmail(c.env.DB, email);
  if (!recipient) {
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
    recipient = await getUserByEmail(c.env.DB, email);
  }
  if (!recipient) return c.json({ error: c.get('t')('errors.internal') }, 500);
  if (recipient.id === page.ownerId)
    return c.json({ error: c.get('t')('sharing.ownerImmutable') }, 400);
  await c.env.DB.prepare(
    `INSERT INTO page_permissions(page_id,user_id,permission,granted_by,created_at) VALUES (?,?,?,?,?) ON CONFLICT(page_id,user_id) DO UPDATE SET permission=excluded.permission,granted_by=excluded.granted_by`,
  )
    .bind(page.id, recipient.id, body.permission, c.get('userId'), Date.now())
    .run();
  return c.json(await sharingDetails(c.env.DB, page, c.get('userId')));
});
pagePermissionsRouter.on(['PUT', 'DELETE'], '/pages/:id/sharing/people/:userId', async (c) => {
  const page = (await getPage(c.env.DB, c.req.param('id')))!;
  if (c.req.param('userId') === page.ownerId || c.req.param('userId') === c.get('userId'))
    return c.json({ error: c.get('t')('sharing.ownerImmutable') }, 400);
  if (c.req.method === 'DELETE')
    await c.env.DB.prepare('DELETE FROM page_permissions WHERE page_id=? AND user_id=?')
      .bind(page.id, c.req.param('userId'))
      .run();
  else {
    const body = await c.req
      .json<{ permission?: unknown }>()
      .catch(() => ({}) as { permission?: unknown });
    if (!isPermission(body.permission))
      return c.json({ error: c.get('t')('sharing.invalid') }, 400);
    await c.env.DB.prepare('UPDATE page_permissions SET permission=? WHERE page_id=? AND user_id=?')
      .bind(body.permission, page.id, c.req.param('userId'))
      .run();
  }
  return c.json(await sharingDetails(c.env.DB, page, c.get('userId')));
});
