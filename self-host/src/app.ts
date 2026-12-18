import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { randomBytes, createHash } from 'node:crypto';
import worker from '../../worker/src/index';
import { CONTENT_SECURITY_POLICY } from '../../worker/src/lib/content-security-policy';
import { i18nMiddleware } from '../../worker/src/middleware/i18n';
import { attachUser, requireAuth } from '../../worker/src/middleware/auth';
import { selectWorkspace } from '../../worker/src/middleware/workspace';
import { getPage } from '../../worker/src/db/pages';
import { canAccessPage } from '../../worker/src/db/access';
import { pagePermission, permissionRank, visiblePages } from '../../worker/src/db/permissions';
import { ownedDatabaseSourceHost } from '../../worker/src/db/database-owned-sources';
import type { AppEnv, Bindings, User } from '../../worker/src/types';
import { parseContent, isParseError } from '../../client/src/lib/editor/serialization';
import { SqliteDatabase, FileBucket } from './storage';
import { Rooms } from './rooms';
import { searchPages } from './search';
import { validateBlocks } from '../shared/document';
import {
  databasePublication, freezeLinkedDatabaseBlocks, MAX_PUBLICATION_BYTES, PublicationSizeError,
} from './database-publication';
import { databaseDateFilterContextFromHeaders } from '../../worker/src/lib/database-date-filter';
import type { DbData } from '../../worker/src/lib/database-types';
import { isDatabaseView } from '../../worker/src/lib/page-creation';
import { convertPageToDatabase } from '../../worker/src/lib/page-conversion';
import { recordDeliveredPageView } from '../../worker/src/routes/public-page-views';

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
  if (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.ADMIN_EMAIL) {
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
  app.post('/api/public/:slug/views', bodyLimit({ maxSize: 1024 }), attachUser(), (c) =>
    recordDeliveredPageView(c, { kind: 'publication', slug: c.req.param('slug') }));
  app.post('/api/public/:slug/rows/:rowId/views', bodyLimit({ maxSize: 1024 }), attachUser(), (c) =>
    recordDeliveredPageView(c, { kind: 'publication', slug: c.req.param('slug'), rowId: c.req.param('rowId') }));
  app.get('/api/public/:slug', (c) => {
    const row = db.sqlite
      .prepare(
        'SELECT published.title, published.content, published.updated_at AS updatedAt, p.type FROM published_pages published JOIN pages_meta p ON p.id=published.page_id WHERE published.slug=?',
      )
      .get(c.req.param('slug'));
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    if (!row) return c.json({ error: 'Page not found' }, 404);
    try {
      const snapshot: unknown = JSON.parse(String(row.content));
      const type = Array.isArray(snapshot)
        ? 'doc'
        : snapshot &&
            typeof snapshot === 'object' &&
            Array.isArray((snapshot as { rows?: unknown }).rows)
          ? 'database'
          : null;
      return type ? c.json({ ...row, type }) : c.json({ error: 'Page not found' }, 404);
    } catch {
      return c.json({ error: 'Page not found' }, 404);
    }
  });
  app.use('/api/hosting/*', requireAuth);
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
    const response = await worker.fetch(c.req.raw, bindings);
    if (response.ok) await rooms.revalidate();
    return response;
  });
  app.get('/api/hosting/pages/:pageId/publication', async (c) => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || !(await canAccessPage(c.env.DB, c.get('userId'), page)))
      return c.json({ error: 'Page not found' }, 404);
    const publication = db.sqlite
      .prepare(
        'SELECT slug, published_by AS publishedBy, updated_at AS updatedAt FROM published_pages WHERE page_id=?',
      )
      .get(page.id);
    return c.json({
      publication: publication ? { ...publication, url: `${origin}/s/${publication.slug}` } : null,
      canPublish: page.ownerId === c.get('userId') && !await ownedDatabaseSourceHost(c.env.DB, page.id),
    });
  });
  app.put('/api/hosting/pages/:pageId/publication', async (c) => {
    const dateContext = databaseDateFilterContextFromHeaders(c.req.raw.headers);
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (
      !page ||
      page.ownerId !== c.get('userId') ||
      await ownedDatabaseSourceHost(c.env.DB, page.id) ||
      !(await canAccessPage(c.env.DB, c.get('userId'), page))
    )
      return c.json({ error: 'Page not found' }, 404);
    const body = await c.req.json<{ title?: string; content?: string }>();
    if (
      typeof body.title !== 'string' ||
      typeof body.content !== 'string' ||
      body.title.length > 1000 ||
      Buffer.byteLength(body.content) > MAX_PUBLICATION_BYTES
    )
      return c.json({ error: 'Invalid publication' }, 400);
    const readDatabase = async (id: string): Promise<DbData> => {
      const response = await worker.fetch(
        new Request(new URL(`/api/database/${encodeURIComponent(id)}`, origin), {
          headers: c.req.raw.headers,
        }),
        bindings,
      );
      if (!response.ok) throw new Error('Database is not available');
      return (await response.json()) as DbData;
    };
    let serialized: string;
    if (page.type === 'database') {
      if (page.wrappedKey) return c.json({ error: 'Encrypted databases cannot be published' }, 400);
      try {
        const snapshot = await databasePublication(c.env.DB, page, readDatabase, c.get('userId'), dateContext);
        serialized = JSON.stringify(snapshot);
      } catch (error) {
        if (error instanceof PublicationSizeError) return c.json({ error: error.message }, 400);
        return c.json({ error: 'Invalid database publication' }, 400);
      }
    } else {
      const blocks = parseContent(body.content);
      if (isParseError(blocks))
        return c.json({ error: 'Only readable documents can be published' }, 400);
      try {
        validateBlocks(blocks);
        serialized = JSON.stringify(await freezeLinkedDatabaseBlocks(c.env.DB, page, blocks, readDatabase, false, dateContext));
      } catch (error) {
        if (error instanceof PublicationSizeError) return c.json({ error: error.message }, 400);
        return c.json({ error: 'Invalid publication document' }, 400);
      }
    }
    if (Buffer.byteLength(serialized) > MAX_PUBLICATION_BYTES)
      return c.json({ error: 'Publication is too large' }, 400);
    const assets = [
      ...new Set(
        [...serialized.matchAll(/\/uploads\/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/g)].map(
          (match) => match[1],
        ),
      ),
    ];
    const privateAssets: string[] = [];
    for (const key of assets) {
      const asset = db.sqlite
        .prepare('SELECT workspace_id FROM uploaded_assets WHERE asset_key=?')
        .get(key);
      if (asset?.workspace_id) {
        const permitted = await worker.fetch(
          new Request(new URL(`/uploads/${key}`, origin), { headers: c.req.raw.headers }),
          bindings,
        );
        if (asset.workspace_id !== page.workspaceId || !permitted.ok)
          return c.json({ error: 'This attachment cannot be published' }, 403);
        privateAssets.push(key);
      }
    }
    const title = body.title;
    const { slug, updatedAt } = db.atomic(() => {
      const publication = db.sqlite
        .prepare(
          `INSERT INTO published_pages VALUES (?,?,?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET
            title=excluded.title, content=excluded.content, updated_at=MAX(published_pages.updated_at+1, excluded.updated_at)
            RETURNING slug, updated_at AS updatedAt`,
        )
        .get(page.id, randomBytes(24).toString('base64url'), c.get('userId'), title, serialized, Date.now())!;
      db.sqlite.prepare('DELETE FROM public_asset_grants WHERE page_id=?').run(page.id);
      for (const key of privateAssets)
        db.sqlite
          .prepare('INSERT INTO public_asset_grants(page_id,asset_key) VALUES (?,?)')
          .run(page.id, key);
      return publication;
    });
    return c.json({ publication: { slug, url: `${origin}/s/${slug}`, updatedAt } });
  });
  app.delete('/api/hosting/pages/:pageId/publication', async (c) => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (
      !page ||
      page.ownerId !== c.get('userId') ||
      !(await canAccessPage(c.env.DB, c.get('userId'), page))
    )
      return c.json({ error: 'Page not found' }, 404);
    db.atomic(() => {
      db.sqlite.prepare('DELETE FROM published_pages WHERE page_id=?').run(page.id);
      db.sqlite.prepare('DELETE FROM public_asset_grants WHERE page_id=?').run(page.id);
    });
    return c.json({ success: true });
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
    const response = await worker.fetch(c.req.raw, bindings);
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
    const response = await worker.fetch(c.req.raw, bindings);
    if (
      response.ok &&
      c.req.method !== 'GET' &&
      (c.req.path.includes('/sharing') ||
        (c.req.method === 'PATCH' && c.req.path.startsWith('/api/access-requests/')) ||
        c.req.path.startsWith('/api/workspaces/') ||
        c.req.path.startsWith('/api/auth/accounts/') ||
        c.req.path === '/api/auth/logout-all' ||
        c.req.path === '/api/auth/logout')
    )
      await rooms.revalidate();
    return response;
  });
  app.get('/uploads/*', (c) => worker.fetch(c.req.raw, bindings));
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
