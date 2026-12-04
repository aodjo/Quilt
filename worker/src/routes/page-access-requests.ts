import { Hono } from 'hono';
import { decidePageAccessRequest, getRequesterAccessStatus, requestPageAccess } from '../db/page-access-requests';
import type { AppEnv } from '../types';

export const pageAccessRequestsRouter = new Hono<AppEnv>();
const pageIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const requestIdPattern = /^[a-zA-Z0-9_-]{21}$/;

pageAccessRequestsRouter.on(['GET', 'POST'], '/pages/:id/access-request', async (c) => {
  c.header('Cache-Control', 'no-store');
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const pageId = c.req.param('id');
  if (!pageIdPattern.test(pageId)) return c.json({ error: t('errors.notFound') }, 404);
  const intent = c.req.query('intent') ?? 'view';
  if (intent !== 'view' && intent !== 'edit') return c.json({ error: t('accessRequests.invalid') }, 400);
  if (c.req.method === 'GET') {
    const status = await getRequesterAccessStatus(c.env.DB, pageId, c.get('userId'), intent);
    return status ? c.json(status) : c.json({ error: t('errors.notFound') }, 404);
  }
  const body: unknown = c.req.raw.body === null ? {} : await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: t('accessRequests.invalid') }, 400);
  const { message } = body as { message?: unknown };
  if (message != null && typeof message !== 'string') return c.json({ error: t('accessRequests.invalid') }, 400);
  const note = message?.trim() || null;
  if (note !== null && note.length > 1000) return c.json({ error: t('sharing.messageTooLong') }, 400);
  const status = await requestPageAccess(c.env.DB, pageId, c.get('user'), note, intent);
  return status ? c.json(status) : c.json({ error: t('errors.notFound') }, 404);
});

pageAccessRequestsRouter.patch('/access-requests/:id', async (c) => {
  c.header('Cache-Control', 'no-store');
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const requestId = c.req.param('id'), workspaceId = c.get('workspaceId');
  if (!workspaceId || !requestIdPattern.test(requestId)) return c.json({ error: t('errors.notFound') }, 404);
  const { decision, permission } = (await c.req.json<{ decision?: unknown; permission?: unknown }>().catch(() => null)) ?? {};
  if ((decision !== 'approve' && decision !== 'decline') ||
    (permission !== undefined && permission !== 'view' && permission !== 'comment' && permission !== 'edit'))
    return c.json({ error: t('accessRequests.invalid') }, 400);
  const status = await decidePageAccessRequest(c.env.DB, requestId, workspaceId, c.get('user'),
    decision === 'approve' ? { status: 'approved', permission } : { status: 'declined' });
  if (status === null) return c.json({ error: t('errors.notFound') }, 404);
  if (status === 'invalid') return c.json({ error: t('accessRequests.invalid') }, 400);
  if (status === 'conflict') return c.json({ error: t('accessRequests.decided') }, 409);
  return c.json({ success: true, status });
});
