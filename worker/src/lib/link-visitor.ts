import type { Context } from 'hono';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import type { AppEnv, User } from '../types';
import { getPage } from '../db/pages';
import { linkPermission } from '../db/permissions';

const COOKIE = 'quilt.link-visitor';
/** An anonymous identity, never an account or a login session. */
export async function linkVisitor(c: Context<AppEnv>, create = false): Promise<User | null> {
  if (!c.env.SESSION_SECRET) return null;
  const secret = `${c.env.SESSION_SECRET}:link-visitor:v1`;
  let id = await getSignedCookie(c, secret, COOKIE).catch(() => undefined);
  if (typeof id !== 'string' || !/^v_[0-9a-f-]{36}$/.test(id)) {
    if (!create) return null;
    id = `v_${crypto.randomUUID()}`;
    await setSignedCookie(c, COOKIE, id, secret, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: new URL(c.env.PUBLIC_ORIGIN || c.req.url).protocol === 'https:',
      path: '/api',
      maxAge: 7 * 24 * 60 * 60,
    });
  }
  return {
    id,
    username: c.get('t')('common.anonymous'),
    name: c.get('t')('common.anonymous'),
    profileImage: '',
    email: null,
    emailVerified: false,
    googleSub: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** Only page content, database content and comments accept a link visitor. */
export async function authorizeLinkVisitor(c: Context<AppEnv>): Promise<User | null> {
  const match =
    /^\/api\/(?:pages\/([^/]+)\/content|comments\/([^/]+)(?:\/[^/]+(?:\/(?:resolve|react|read))?)?|database\/([^/]+)(?:\/mutate|\/property-comments|\/row(?:\/[^/]+(?:\/page)?)?)?)$/.exec(
      c.req.path,
    );
  const id = match?.[1] || match?.[2] || match?.[3];
  if (!id || c.req.header('X-Link-Page-Id') !== id) return null;
  const page = await getPage(c.env.DB, id);
  if (!page || !(await linkPermission(c.env.DB, page))) return null;
  return linkVisitor(c);
}
