import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppEnv } from '../types';
import { attachUser } from '../middleware/auth';
import { getPage, getPageContent } from '../db/pages';
import { linkPermission, pagePermission } from '../db/permissions';
import { linkVisitor } from '../lib/link-visitor';
import { chartSafeDatabaseContent } from '../lib/database';
import { databaseLinkTabRouter, linkRowDatabaseId } from './databases';
import { recordDeliveredPageView } from './public-page-views';

export const linkPagesRouter = new Hono<AppEnv>();
linkPagesRouter.route('/', databaseLinkTabRouter);
linkPagesRouter.post('/:id/views', bodyLimit({ maxSize: 1024 }), attachUser(), (c) =>
  recordDeliveredPageView(c, { kind: 'link', id: c.req.param('id') }));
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
  const databaseId = await linkRowDatabaseId(c.env.DB, page);
  return c.json({
    id: page.id,
    title: page.title,
    type: page.type,
    databaseId,
    icon: page.icon,
    cover: page.cover,
    content: content?.type === 'database'
      ? chartSafeDatabaseContent(content.content, page.id)
      : content?.content ?? '',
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
