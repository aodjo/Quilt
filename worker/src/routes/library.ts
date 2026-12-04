import { Hono } from 'hono';
import { parseLibraryPreferences, patchLibraryPreferences, readLibrary, recordLibraryVisit, removeLibraryFavorites } from '../db/library';
import type { AppEnv } from '../types';

export const libraryRouter = new Hono<AppEnv>();
const isPageId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

libraryRouter.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  if (!c.get('workspaceId')) return c.json({ error: t('api.libraryWorkspaceRequired') }, 400);
  await next();
});

libraryRouter.get('/', async (c) => {
  const result = await readLibrary(c.env.DB, c.get('userId'), c.get('workspaceId')!);
  return result ? c.json(result) : c.json({ error: c.get('t')('errors.forbidden') }, 403);
});

libraryRouter.patch('/preferences', async (c) => {
  const t = c.get('t');
  const patch = parseLibraryPreferences(await c.req.json<unknown>().catch(() => null));
  if (!patch) return c.json({ error: t('api.invalidLibraryPreferences') }, 400);
  const preferences = await patchLibraryPreferences(c.env.DB, c.get('userId'), c.get('workspaceId')!, patch);
  return preferences ? c.json({ preferences }) : c.json({ error: t('errors.forbidden') }, 403);
});

libraryRouter.post('/visits/:id', async (c) => {
  const id = c.req.param('id');
  const recorded = isPageId(id) && await recordLibraryVisit(c.env.DB, c.get('userId'), c.get('workspaceId')!, id);
  return recorded ? c.json({ success: true }) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

libraryRouter.delete('/favorites', async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
  const ids = body?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || !ids.every(isPageId))
    return c.json({ error: c.get('t')('api.invalidLibraryFavorites') }, 400);
  return c.json({ favorites: await removeLibraryFavorites(c.env.DB, c.get('userId'), c.get('workspaceId')!, [...new Set(ids)]) });
});
