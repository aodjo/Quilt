import { Hono } from 'hono';
import { listCommentInbox, updateCommentInbox, updateCommentInboxBulk, type InboxCursor, type InboxKind } from '../db/inbox';
import { listWorkspaceActivity } from '../db/workspace-activity';
import type { AppEnv } from '../types';

export const inboxRouter = new Hono<AppEnv>();
const inboxId = /^[a-f0-9]{32}$/;
const isInboxKind = (value: unknown): value is InboxKind =>
  value === 'all' || value === 'discussion' || value === 'mention' || value === 'access';

function decodeCursor(value: string): InboxCursor | null {
  if (!value || value.length > 100) return null;
  try {
    const data: unknown = JSON.parse(atob(value));
    if (!Array.isArray(data) || data.length !== 2) return null;
    const [createdAt, id] = data;
    return typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt >= 0 &&
      typeof id === 'string' && inboxId.test(id) ? { createdAt, id } : null;
  } catch {
    return null;
  }
}

inboxRouter.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  if (!c.get('workspaceId')) return c.json({ error: t('api.inboxWorkspaceRequired') }, 400);
  await next();
});

inboxRouter.get('/', async (c) => {
  const t = c.get('t');
  const status = c.req.query('status') ?? 'active';
  if (status !== 'active' && status !== 'unread' && status !== 'archived')
    return c.json({ error: t('api.invalidInboxStatus') }, 400);
  const kind = c.req.query('kind') ?? 'all';
  if (!isInboxKind(kind)) return c.json({ error: t('api.invalidInboxKind') }, 400);
  const cursorValue = c.req.query('cursor');
  const cursor = cursorValue === undefined ? undefined : decodeCursor(cursorValue);
  if (cursor === null) return c.json({ error: t('api.invalidInboxCursor') }, 400);
  return c.json(await listCommentInbox(c.env.DB, c.get('userId'), c.get('workspaceId')!, {
    status, kind, cursor, summary: c.req.query('summary') === '1',
  }));
});

inboxRouter.get('/workspace-updates', async (c) => {
  const t = c.get('t');
  const cursorValue = c.req.query('cursor');
  const cursor = cursorValue === undefined ? undefined : decodeCursor(cursorValue);
  if (cursor === null) return c.json({ error: t('api.invalidInboxCursor') }, 400);
  const { DB } = c.env;
  const userId = c.get('userId');
  const workspaceId = c.get('workspaceId')!;
  const [activity, { unreadCount }] = await Promise.all([
    listWorkspaceActivity(DB, userId, workspaceId, cursor),
    listCommentInbox(DB, userId, workspaceId, { status: 'active', kind: 'all', summary: true }),
  ]);
  if (!activity) return c.json({ error: t('api.invalidInboxCursor') }, 400);
  return c.json({ ...activity, unreadCount });
});

inboxRouter.patch('/', async (c) => {
  const t = c.get('t');
  const { action, asOf, kind = 'all', status = 'active' } = (await c.req.json<{
    action?: unknown; asOf?: unknown; kind?: unknown; status?: unknown;
  }>().catch(() => null)) ?? {};
  if ((action !== 'archiveRead' && action !== 'archiveAll' && action !== 'markAllRead') ||
    (asOf !== null && (typeof asOf !== 'string' || !inboxId.test(asOf))) ||
    !isInboxKind(kind) || (status !== 'active' && status !== 'unread'))
    return c.json({ error: t('api.invalidInboxPatch') }, 400);
  const updated = await updateCommentInboxBulk(c.env.DB, c.get('userId'), c.get('workspaceId')!, { action, asOf, kind, status });
  if (updated === null) return c.json({ error: t('api.inboxSnapshotChanged') }, 409);
  return c.json({ success: true, updated });
});

inboxRouter.patch('/:id', async (c) => {
  const t = c.get('t');
  const id = c.req.param('id');
  if (!inboxId.test(id)) return c.json({ error: t('errors.notFound') }, 404);
  const { read, archived } = (await c.req.json<{ read?: unknown; archived?: unknown }>().catch(() => null)) ?? {};
  if ((read === undefined && archived === undefined) ||
    (read !== undefined && typeof read !== 'boolean') || (archived !== undefined && typeof archived !== 'boolean'))
    return c.json({ error: t('api.invalidInboxPatch') }, 400);
  if (!(await updateCommentInbox(c.env.DB, c.get('userId'), c.get('workspaceId')!, id, { read, archived })))
    return c.json({ error: t('errors.notFound') }, 404);
  return c.json({ success: true });
});
