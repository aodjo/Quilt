import type { Context } from 'hono';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import type { AppEnv } from '../types';
import { deliveredPublicationPageId, recordPageView, type DeliveredPage } from '../db/page-analytics';
import { getPage } from '../db/pages';
import { linkPermission } from '../db/permissions';

const visitorCookie = 'quilt.public-view';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isPageViewEventId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

export async function recordDeliveredPageView(c: Context<AppEnv>, delivery: DeliveredPage) {
  const secret = c.env.SESSION_SECRET, t = c.get('t');
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Vary', 'Cookie');
  if (!secret) return c.json({ error: t('errors.internal') }, 500);
  const origin = new URL(c.env.PUBLIC_ORIGIN || c.req.url);
  const requestOrigin = c.req.header('Origin');
  if ((requestOrigin && requestOrigin !== origin.origin) || c.req.header('Sec-Fetch-Site') === 'cross-site')
    return c.json({ error: t('errors.forbidden') }, 403);
  const body = /^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? '')
    ? await c.req.json<{ eventId?: unknown }>().catch(() => null) : null;
  if (!isPageViewEventId(body?.eventId))
    return c.json({ error: t('api.invalidPageViewEvent') }, 400);
  const db = c.env.DB;
  const id = delivery.kind === 'link' ? delivery.id : await deliveredPublicationPageId(db, delivery);
  const page = id && await getPage(db, id);
  if (!page || page.wrappedKey || (delivery.kind === 'link' && !await linkPermission(db, page)))
    return c.json({ error: t('errors.notFound') }, 404);
  if (c.req.header('Sec-GPC') === '1' || c.req.header('DNT') === '1')
    return c.json({ recorded: false });

  const account = c.get('sessionId') && c.get('user');
  if (account) {
    const recorded = await recordPageView(db, page, { accountId: account.id }, secret, body.eventId, delivery);
    return c.json({ recorded });
  }
  const cookieSecret = `${secret}:public-view:v1`;
  const match = await getSignedCookie(c, cookieSecret, visitorCookie).catch(() => undefined);
  const existing = typeof match === 'string' && uuid.test(match) ? match : null;
  const visitorId = existing ?? crypto.randomUUID();
  const recorded = await recordPageView(db, page, { visitorId }, secret, body.eventId, delivery);
  if (recorded && !existing) {
    await setSignedCookie(c, visitorCookie, visitorId, cookieSecret, {
      path: '/api',
      maxAge: 90 * 24 * 60 * 60,
      httpOnly: true,
      sameSite: 'Lax',
      secure: origin.protocol === 'https:',
    });
  }
  return c.json({ recorded });
}
