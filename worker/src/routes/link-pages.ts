import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { attachUser } from '../middleware/auth';
import { getPage, getPageContent } from '../db/pages';
import { linkPermission, pagePermission } from '../db/permissions';
import { linkVisitor } from '../lib/link-visitor';

export const linkPagesRouter = new Hono<AppEnv>();
linkPagesRouter.get('/:id', attachUser(), async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Vary', 'Cookie');
  const page = await getPage(c.env.DB, c.req.param('id'));
  if (!page || !(await linkPermission(c.env.DB, page)))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  const content = await getPageContent(c.env.DB, page.id),
    user = c.get('user');
  const visitor = user ? null : await linkVisitor(c, true);
  return c.json({
    id: page.id,
    title: page.title,
    type: page.type,
    icon: page.icon,
    cover: page.cover,
    content: content?.content ?? '',
    permission: user
      ? await pagePermission(c.env.DB, user.id, page)
      : await linkPermission(c.env.DB, page),
    visitor,
  });
});
linkPagesRouter.get('/:id/collaboration-access', attachUser(), async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Vary', 'Cookie');
  const page = await getPage(c.env.DB, c.req.param('id'));
  if (!page || page.type !== 'doc' || !(await linkPermission(c.env.DB, page)))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  const user = c.get('user') || (await linkVisitor(c));
  if (!user) return c.json({ error: c.get('t')('errors.unauthorized') }, 401);
  return c.json({
    user: {
      ...user,
      pagePermission: c.get('user')
        ? await pagePermission(c.env.DB, user.id, page)
        : await linkPermission(c.env.DB, page),
    },
  });
});
