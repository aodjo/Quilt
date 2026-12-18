import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { randomBytes, createHash } from 'node:crypto';
import worker from '../../worker/src/index';
import { CONTENT_SECURITY_POLICY } from '../../worker/src/lib/content-security-policy';
import { i18nMiddleware } from '../../worker/src/middleware/i18n';
import { requireAuth, resolveAdminEmail } from '../../worker/src/middleware/auth';
import { selectWorkspace } from '../../worker/src/middleware/workspace';
import { getPage } from '../../worker/src/db/pages';
import { canAccessPage } from '../../worker/src/db/access';
import { pagePermission, permissionRank, visiblePages } from '../../worker/src/db/permissions';
import type { AppEnv, Bindings, User } from '../../worker/src/types';
import { SqliteDatabase, FileBucket } from './storage';
import { Rooms } from './rooms';
import { searchPages } from './search';
import { isDatabaseView } from '../../worker/src/lib/page-creation';
import { convertPageToDatabase } from '../../worker/src/lib/page-conversion';

const contentTag = (content: string) => `"${createHash('sha256').update(content).digest('hex')}"`;

export function createHost(
  db: SqliteDatabase,
  bucket: FileBucket,
  config: Omit<Bindings, 'DB' | 'BUCKET' | 'ASSETS'>,
  clientDirectory: string,
) {
  if (
    !config.SESSION_SECRET ||
    config.SESSION_SECRET.length < 32 ||
    config.SESSION_SECRET === 'notes-app-secret-change-me'
  )
    throw new Error('SESSION_SECRET must contain at least 32 random characters');
  const origin = new URL(config.PUBLIC_ORIGIN || 'http://localhost:8788').origin;
  const bindings = {
    ...config,
    PUBLIC_ORIGIN: origin,
    DB: db.binding(),
    BUCKET: bucket.binding(),
  } as Bindings;
  if (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.ADMIN_EMAIL?.trim()) {
    const email = config.ADMIN_EMAIL.trim().toLowerCase(),
      now = Date.now();
    // Invitation only: the account becomes verified through Google's normal callback.
    if (!db.sqlite.prepare('SELECT 1 FROM users WHERE LOWER(email)=?').get(email)) {
      db.sqlite
        .prepare(
          'INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,?,0,?,?)',
        )
        .run(
          `u_${randomBytes(12).toString('hex')}`,
          `admin_${randomBytes(6).toString('hex')}`,
          'Administrator',
          email,
          now,
          now,
        );
    }
    db.sqlite
      .prepare(
        "INSERT OR IGNORE INTO app_config(config_key,value_json,updated_at) VALUES ('sso',?,?)",
      )
      .run(JSON.stringify({ enabled: true, allowedDomains: [] }), now);
  }
  const app = new Hono<AppEnv>();
  app.use('*', secureHeaders());
  app.use('*', async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  });
  app.use('*', i18nMiddleware);
  app.use('/api/*', bodyLimit({ maxSize: 12 * 1024 * 1024 }));
  app.use('/api/*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const requestOrigin = c.req.header('Origin');
      if (requestOrigin && requestOrigin !== origin)
        return c.json({ error: 'Origin not allowed' }, 403);
    }
    await next();
  });
  app.get('/healthz', (c) => {
    db.sqlite.prepare('SELECT 1').get();
    return c.json({ status: 'ok' });
  });
  app.get('/api/auth/host-capabilities', (c) =>
    c.json({ selfHosted: true, collaboration: true, publishing: true }),
  );
  app.use('/api/*', resolveAdminEmail);
  app.use('/api/hosting/access/*', requireAuth);
  app.get('/api/hosting/access/:pageId', async (c) => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (
      !page ||
      page.type !== 'doc' ||
      page.wrappedKey ||
      !(await canAccessPage(c.env.DB, c.get('userId'), page))
    )
      return c.json({ error: 'Page not found' }, 404);
    return c.json({
      user: {
        ...c.get('user'),
        pagePermission: await pagePermission(c.env.DB, c.get('userId'), page),
      },
    });
  });
  app.get('/api/search', requireAuth, selectWorkspace, async (c) => {
    const pages = await visiblePages(c.env.DB, c.get('userId'), c.get('workspaceId'));
    return c.json(searchPages(db, pages, new URL(c.req.url).searchParams));
  });
  const authorize = async (request: Request, pageId: string): Promise<User | null> => {
    const path =
      new URL(request.url).searchParams.get('link') === '1'
        ? `/api/link-pages/${encodeURIComponent(pageId)}/collaboration-access`
        : `/api/hosting/access/${encodeURIComponent(pageId)}`;
    const response = await app.fetch(
      new Request(new URL(path, origin), { headers: request.headers }),
      bindings,
    );
    return response.ok ? ((await response.json()) as { user: User }).user : null;
  };
  const rooms = new Rooms(db, authorize);
  bindings.APPEND_LINKED_DATABASE_VIEW = (write, editorId) => rooms.appendLinkedView(write, editorId);
  bindings.INSERT_DATABASE_BLOCK = (write, actor) => rooms.insertDatabaseBlock(write, actor);
  bindings.MOVE_DATABASE_SOURCE_TO_DOCUMENT = (write, actor) => rooms.moveDatabaseSourceToDocument(write, actor);
  bindings.RESTORE_LIVE_DOCUMENT = (id, content, expected, actor) =>
    rooms.restoreVersion(id, content, expected, actor);
  app.put('/api/auth/admin/sso-config', async (c) => {
    const response = await worker.fetch(c.req.raw, c.env);
    if (response.ok) await rooms.revalidate();
    return response;
  });
  app.post('/api/pages/:pageId/database', requireAuth, selectWorkspace, async (c) => {
    const body = await c.req.json<{ view?: unknown }>().catch(() => null),
      view = body?.view === undefined ? 'table' : body.view;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !isDatabaseView(view))
      return c.json({ error: 'Invalid database layout' }, 400);
    const id = c.req.param('pageId'),
      page = await getPage(c.env.DB, id);
    if (!page || permissionRank(await pagePermission(c.env.DB, c.get('userId'), page)) < 3)
      return convertPageToDatabase(c, id, view, true);
    if (page.type === 'database') {
      const response = await convertPageToDatabase(c, id, view, true);
      if (response.ok) rooms.retire(id);
      return response;
    }
    if (!(await rooms.beginDatabaseConversion(id)))
      return c.json(
        { error: 'Other editors are still connected. Close their document before converting.' },
        409,
      );
    try {
      const response = await convertPageToDatabase(c, id, view, true);
      if (response.ok) rooms.retire(id);
      return response;
    } finally {
      rooms.endDatabaseConversion(id);
    }
  });
  // Regular REST writes must not overwrite the persisted CRDT behind connected editors.
  app.get('/api/pages/:pageId', async (c) => {
    const response = await worker.fetch(c.req.raw, c.env);
    if (!response.ok) return response;
    const page = (await response.clone().json()) as { content: string };
    const headers = new Headers(response.headers);
    headers.set('ETag', contentTag(page.content));
    return new Response(response.body, { status: response.status, headers });
  });
  app.on(['PUT', 'POST'], '/api/pages/:pageId/content', requireAuth, async (c, next) => {
    const id = c.req.param('pageId');
    if (!id) return c.notFound();
    if (!rooms.has(id)) return next();
    const user = c.get('user');
    const page = await getPage(c.env.DB, id);
    if (!user || !page || permissionRank(await pagePermission(c.env.DB, user.id, page)) < 3)
      return c.json({ error: 'Page not found' }, 404);
    const body = await c.req.json<{ content?: string }>();
    if (typeof body.content !== 'string') return c.json({ error: 'Invalid content' }, 400);
    const current = db.sqlite
      .prepare('SELECT content FROM page_content WHERE page_id=?')
      .get(id)?.content;
    if (typeof current !== 'string' || c.req.header('If-Match') !== contentTag(current))
      return c.json(
        { error: 'The page changed during editing. Reload before applying this replacement.' },
        409,
      );
    try {
      rooms.replace(id, body.content, user);
    } catch {
      return c.json({ error: 'Invalid replacement document' }, 400);
    }
    c.header(
      'ETag',
      contentTag(
        db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)!
          .content as string,
      ),
    );
    return c.json({ success: true });
  });
  app.all('/api/*', async (c) => {
    const response = await worker.fetch(c.req.raw, c.env);
    if (
      response.ok &&
      c.req.method !== 'GET' &&
      (c.req.path.includes('/sharing') ||
        c.req.path.endsWith('/password') || c.req.path === '/api/auth/login' ||
        (c.req.method === 'PATCH' && c.req.path.startsWith('/api/access-requests/')) ||
        c.req.path.startsWith('/api/workspaces/') ||
        c.req.path.startsWith('/api/auth/accounts/') ||
        c.req.path === '/api/auth/logout-all' ||
        c.req.path === '/api/auth/logout')
    )
      await rooms.revalidate();
    return response;
  });
  app.get('/uploads/*', (c) => worker.fetch(c.req.raw, c.env));
  app.use('*', serveStatic({ root: clientDirectory }));
  app.get('*', serveStatic({ path: `${clientDirectory}/index.html` }));
  return {
    app,
    rooms,
    bindings,
    fetch: (request: Request) => {
      const url = new URL(request.url);
      const normalized = new Request(new URL(url.pathname + url.search, origin), request);
      return app.fetch(normalized, bindings);
    },
  };
}
