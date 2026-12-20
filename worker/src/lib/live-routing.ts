import type { Context } from 'hono';
import type { AppEnv, Bindings } from '../types';
import { publicOrigin } from './google-oauth';
import { linkVisitor } from './link-visitor';
import { readSession } from './session';

export interface Participant {
  pageId: string;
  link: boolean;
  userId: string;
  sessionId?: string;
  visitorName?: string;
}

export async function joinRoom(c: Context<AppEnv, '/api/collaboration/:id'>) {
  const rooms = c.env.DOCUMENT_ROOMS;
  if (!rooms) return c.notFound();
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') return c.text('WebSocket required', 426);
  if (c.req.header('Origin') !== publicOrigin(c.env, c.req.url)) return c.text('Forbidden', 403);
  const pageId = c.req.param('id');
  const link = c.req.query('link') === '1';
  const session = await readSession(c);
  const visitor = link && !session ? await linkVisitor(c) : null;
  const userId = session?.data.userId ?? visitor?.id;
  if (!userId) return c.text('Forbidden', 403);

  // Only forward the verified identity, never the request's cookies or arbitrary headers.
  const participant: Participant = { pageId, link, userId, sessionId: session?.sid, visitorName: visitor?.name };
  return rooms.get(rooms.idFromName(pageId)).fetch('https://document/join', {
    headers: { Upgrade: 'websocket', 'X-Participant': encodeURIComponent(JSON.stringify(participant)) },
  });
}

/** REST commits remain authoritative even if the room is asleep or unreachable.
 * The next heartbeat, edit or reconnect reconciles the stored revision too. */
export async function refreshRoom(env: Bindings, pageId: string) {
  const rooms = env.DOCUMENT_ROOMS;
  if (!rooms) return;
  try {
    const response = await rooms.get(rooms.idFromName(pageId)).fetch('https://document/refresh', { method: 'POST' });
    if (!response.ok) console.error('[collaboration] refresh failed', response.status);
  } catch {
    console.error('[collaboration] room unavailable after commit');
  }
}
