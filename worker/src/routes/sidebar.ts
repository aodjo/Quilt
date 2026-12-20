import { Hono } from 'hono';
import { changeSidebar, parseSidebarChange, readSidebar, SidebarError } from '../db/sidebar';
import type { AppEnv } from '../types';

export const sidebarRouter = new Hono<AppEnv>();

sidebarRouter.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  if (!c.get('workspaceId')) return c.json({ error: t('api.sidebarWorkspaceRequired') }, 400);
  await next();
});

sidebarRouter.onError((error, c) => {
  if (!(error instanceof SidebarError)) throw error;
  const t = c.get('t');
  switch (error.code) {
    case 'forbidden': return c.json({ error: t('errors.forbidden') }, 403);
    case 'notFound': return c.json({ error: t('errors.notFound') }, 404);
    case 'tabLimit': return c.json({ error: t('api.sidebarTabLimit'), code: error.code }, 409);
    case 'pinLimit': return c.json({ error: t('api.sidebarPinLimit'), code: error.code }, 409);
    case 'conflict': return c.json({ error: t('api.sidebarConflict'), code: error.code }, 409);
  }
});

sidebarRouter.get('/', async (c) => c.json(await readSidebar(c.env.DB, {
  userId: c.get('userId'), workspaceId: c.get('workspaceId')!,
})));

sidebarRouter.patch('/', async (c) => {
  const change = parseSidebarChange(await c.req.json<unknown>().catch(() => null));
  if (!change) return c.json({ error: c.get('t')('api.invalidSidebarChange') }, 400);
  return c.json(await changeSidebar(c.env.DB, {
    userId: c.get('userId'), workspaceId: c.get('workspaceId')!,
  }, change));
});
