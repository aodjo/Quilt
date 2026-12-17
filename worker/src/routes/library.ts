import { Hono } from 'hono';
import { addLibraryFavorites, parseLibraryPreferences, patchLibraryPreferences, readLibrary, recordLibraryVisit,
  removeLibraryFavorites, removeLibraryVisits } from '../db/library';
import { applyLibraryRowImportHistory, LibraryMoveError, moveLibraryPages, parseLibraryMove,
  parseLibraryRowImportHistory } from '../db/library-move';
import { copyWorkspacePages, parseWorkspaceCopy, WorkspaceCopyError } from '../db/workspace-copy';
import type { AppEnv } from '../types';
import { applyLibraryNestedMoveHistory } from '../db/library-nested-move-history';
import { changeLibraryPageIcons, LibraryPageActionError, restoreLibraryTrash, trashLibraryPages } from '../db/library-page-actions';
import { MAX_LIBRARY_ACTION_PAGES, type ConversionGuard } from '../lib/library-types';

export const libraryRouter = new Hono<AppEnv>();
const isPageId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function actionPageIds(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_LIBRARY_ACTION_PAGES && value.every(isPageId)
    ? [...new Set(value)] : null;
}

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

libraryRouter.post('/favorites', async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
  const ids = actionPageIds(body?.ids);
  if (!ids) return c.json({ error: c.get('t')('api.libraryActionInvalid') }, 400);
  await addLibraryFavorites(c.env.DB, c.get('userId'), c.get('workspaceId')!, ids);
  return c.json({ success: true });
});

libraryRouter.delete('/visits', async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
  const ids = actionPageIds(body?.ids);
  if (!ids) return c.json({ error: c.get('t')('api.libraryActionInvalid') }, 400);
  await removeLibraryVisits(c.env.DB, c.get('userId'), c.get('workspaceId')!, ids);
  return c.json({ success: true });
});

libraryRouter.post('/trash', async (c) => {
  const body = await c.req.json<{ ids?: unknown; conversion?: ConversionGuard }>().catch(() => null);
  const ids = actionPageIds(body?.ids);
  const t = c.get('t');
  if (!ids) return c.json({ error: t('api.libraryActionInvalid') }, 400);
  const conversion = body?.conversion;
  if (conversion !== undefined && (!conversion || typeof conversion.parentId !== 'string' ||
      !Array.isArray(conversion.pages) || conversion.pages.length !== ids.length ||
      conversion.pages.some((p, i) => p?.id !== ids[i] || typeof p.title !== 'string' || typeof p.content !== 'string')))
    return c.json({ error: t('api.libraryActionInvalid') }, 400);
  try {
    return c.json(await trashLibraryPages(c.env.DB, { userId: c.get('userId'), workspaceId: c.get('workspaceId')! }, ids, conversion));
  } catch (error) {
    if (!(error instanceof LibraryPageActionError)) throw error;
    return c.json({ error: t(`api.libraryAction.${error.reason}`) }, error.reason === 'unavailable' ? 403 : 409);
  }
});

libraryRouter.patch('/icons', async (c) => {
  const body = await c.req.json<{ ids?: unknown; icon?: unknown }>().catch(() => null);
  const ids = actionPageIds(body?.ids);
  const icon = body?.icon;
  const t = c.get('t');
  if (!ids || typeof icon !== 'string' || icon.length > 100 || /\p{Cc}/u.test(icon))
    return c.json({ error: t('api.libraryActionInvalid') }, 400);
  try {
    return c.json(await changeLibraryPageIcons(c.env.DB, { userId: c.get('userId'), workspaceId: c.get('workspaceId')! }, ids, icon));
  } catch (error) {
    if (!(error instanceof LibraryPageActionError)) throw error;
    return c.json({ error: t(`api.libraryAction.${error.reason}`) }, error.reason === 'unavailable' ? 403 : 409);
  }
});

libraryRouter.post('/trash/restore', async (c) => {
  const body = await c.req.json<{ trashIds?: unknown }>().catch(() => null);
  const ids = actionPageIds(body?.trashIds);
  if (!ids) return c.json({ error: c.get('t')('api.libraryActionInvalid') }, 400);
  return c.json(await restoreLibraryTrash(c.env.DB, { userId: c.get('userId'), workspaceId: c.get('workspaceId')! }, ids));
});


libraryRouter.post('/move', async (c) => {
  const t = c.get('t');
  const request = parseLibraryMove(await c.req.json<unknown>().catch(() => null));
  if (!request) return c.json({ error: t('api.invalidLibraryMove') }, 400);
  try {
    return c.json(await moveLibraryPages(c.env.DB, c.get('workspaceId')!, c.get('user'), request));
  } catch (error) {
    if (!(error instanceof LibraryMoveError)) throw error;
    switch (error.code) {
      case 'notFound': return c.json({ error: t('errors.notFound') }, 404);
      case 'forbidden': return c.json({ error: t('errors.forbidden') }, 403);
      case 'destinationUnavailable': return c.json({ error: t('api.libraryMoveDestinationUnavailable'), code: error.code }, 404);
      case 'invalidTree': return c.json({ error: t('api.invalidParentMove'), code: error.code }, 409);
      case 'protected': return c.json({ error: t('api.libraryMoveProtected'), code: error.code }, 409);
      case 'ownership': return c.json({ error: t('api.libraryMoveOwnership'), code: error.code }, 409);
      case 'databaseChanged': return c.json({ error: t('api.libraryMoveDatabaseChanged'), code: error.code }, 409);
      case 'databaseCapacity': return c.json({ error: t('api.libraryMoveDatabaseCapacity'), code: error.code }, 409);
      case 'reciprocalImportUnavailable': return c.json({ error: t('api.libraryMoveReciprocalImportUnavailable'), code: error.code }, 409);
    }
  }
});


libraryRouter.post('/move/nested-history', async (c) => {
  const t = c.get('t');
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  const { undoId, direction, expectedVersion, requestId } = body ?? {};
  if (!isPageId(undoId) || !isPageId(requestId) || (direction !== 'undo' && direction !== 'redo') ||
      typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    return c.json({ error: t('api.invalidLibraryMove') }, 400);
  const result = await applyLibraryNestedMoveHistory(c.env.DB, c.get('workspaceId')!, c.get('userId'),
    { undoId, direction, expectedVersion, requestId });
  if (result === 'notFound') return c.json({ error: t('errors.notFound') }, 404);
  if (result === 'changed') return c.json({ error: t('api.libraryNestedMoveChanged') }, 409);
  return c.json(result);
});

libraryRouter.post('/move/row-import-history', async (c) => {
  const t = c.get('t');
  const request = parseLibraryRowImportHistory(await c.req.json<unknown>().catch(() => null));
  if (!request) return c.json({ error: t('api.invalidLibraryMove') }, 400);
  try {
    return c.json(await applyLibraryRowImportHistory(c.env.DB, c.get('workspaceId')!, c.get('user'), request));
  } catch (error) {
    if (!(error instanceof LibraryMoveError)) throw error;
    if (error.code === 'notFound') return c.json({ error: t('errors.notFound') }, 404);
    if (error.code === 'forbidden') return c.json({ error: t('errors.forbidden') }, 403);
    if (error.code === 'databaseCapacity')
      return c.json({ error: t('api.libraryMoveDatabaseCapacity'), code: error.code }, 409);
    if (error.code === 'reciprocalImportUnavailable')
      return c.json({ error: t('api.libraryMoveReciprocalImportUnavailable'), code: error.code }, 409);
    return c.json({ error: t('api.libraryMoveDatabaseChanged'), code: 'databaseChanged' }, 409);
  }
});


libraryRouter.post('/duplicate', async (c) => {
  const t = c.get('t');
  const request = parseWorkspaceCopy(await c.req.json<unknown>().catch(() => null));
  if (!request) return c.json({ error: t('api.workspaceCopyInvalid') }, 400);
  try {
    return c.json(await copyWorkspacePages(c.env.DB, c.env.BUCKET, c.get('workspaceId')!, c.get('user'), request,
      new URL(c.req.url).origin));
  } catch (error) {
    if (!(error instanceof WorkspaceCopyError)) throw error;
    switch (error.code) {
      case 'notFound': return c.json({ error: t('errors.notFound') }, 404);
      case 'forbidden': return c.json({ error: t('errors.forbidden') }, 403);
      case 'invalidDestination': return c.json({ error: t('api.workspaceCopyDestination'), code: error.code }, 404);
      case 'protected': return c.json({ error: t('api.workspaceCopyProtected'), code: error.code }, 409);
      case 'capacity': return c.json({ error: t('api.workspaceCopyCapacity'), code: error.code }, 409);
      case 'attachment': return c.json({ error: t('api.workspaceCopyAttachment'), code: error.code }, 409);
      case 'changed': return c.json({ error: t('api.workspaceCopyChanged'), code: error.code }, 409);
    }
  }
});
