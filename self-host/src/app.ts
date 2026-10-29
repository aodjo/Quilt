import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { randomBytes, createHash } from 'node:crypto';
import worker, { CONTENT_SECURITY_POLICY } from '../../worker/src/index';
import { i18nMiddleware } from '../../worker/src/middleware/i18n';
import { requireAuth } from '../../worker/src/middleware/auth';
import { selectWorkspace } from '../../worker/src/middleware/workspace';
import { getPage } from '../../worker/src/db/pages';
import { canAccessPage } from '../../worker/src/db/access';
import { pagePermission,permissionRank,visiblePages } from '../../worker/src/db/permissions';
import type { AppEnv, Bindings, User } from '../../worker/src/types';
import { parseContent, isParseError } from '../../client/src/lib/editor/serialization';
import { SqliteDatabase, FileBucket } from './storage';
import { Rooms } from './rooms';
import { validateBlocks } from '../shared/document';

const contentTag = (content: string) => `"${createHash('sha256').update(content).digest('hex')}"`;

export function createHost(db: SqliteDatabase, bucket: FileBucket, config: Omit<Bindings, 'DB' | 'BUCKET' | 'ASSETS'>, clientDirectory: string) {
  if (!config.SESSION_SECRET || config.SESSION_SECRET.length < 32 || config.SESSION_SECRET === 'notes-app-secret-change-me') throw new Error('SESSION_SECRET must contain at least 32 random characters');
  const origin = new URL(config.PUBLIC_ORIGIN || 'http://localhost:8788').origin;
  const bindings = { ...config, PUBLIC_ORIGIN: origin, DB: db.binding(), BUCKET: bucket.binding() } as Bindings;
  if (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.ADMIN_EMAIL) {
    const email = config.ADMIN_EMAIL.trim().toLowerCase(), now = Date.now();
    // Invitation only: the account becomes verified through Google's normal callback.
    if (!db.sqlite.prepare('SELECT 1 FROM users WHERE LOWER(email)=?').get(email)) {
      db.sqlite.prepare('INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,?,0,?,?)')
        .run(`u_${randomBytes(12).toString('hex')}`, `admin_${randomBytes(6).toString('hex')}`, 'Administrator', email, now, now);
    }
    db.sqlite.prepare("INSERT OR IGNORE INTO app_config(config_key,value_json,updated_at) VALUES ('sso',?,?)")
      .run(JSON.stringify({ enabled: true, allowedDomains: [] }), now);
  }
  const app = new Hono<AppEnv>();
  app.use('*', secureHeaders());
  app.use('*', async (c, next) => { await next(); c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY); });
  app.use('*', i18nMiddleware);
  app.use('/api/*', bodyLimit({ maxSize: 12 * 1024 * 1024 }));
  app.use('/api/*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const requestOrigin = c.req.header('Origin');
      if (requestOrigin && requestOrigin !== origin) return c.json({ error: 'Origin not allowed' }, 403);
    }
    await next();
  });
  app.get('/healthz', c => { db.sqlite.prepare('SELECT 1').get(); return c.json({ status: 'ok' }); });
  app.get('/api/auth/host-capabilities', c => c.json({ selfHosted: true, collaboration: true, publishing: true }));
  app.get('/api/public/:slug', c => {
    const row = db.sqlite.prepare('SELECT title, content, updated_at AS updatedAt FROM published_pages WHERE slug=?').get(c.req.param('slug'));
    c.header('Cache-Control', 'no-store'); c.header('X-Robots-Tag', 'noindex, nofollow');
    return row ? c.json(row) : c.json({ error: 'Page not found' }, 404);
  });
  app.use('/api/hosting/*', requireAuth);
  app.get('/api/hosting/access/:pageId', async c => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || page.type !== 'doc' || page.wrappedKey || !await canAccessPage(c.env.DB, c.get('userId'), page)) return c.json({ error: 'Page not found' }, 404);
    return c.json({ user: {...c.get('user'),pagePermission:await pagePermission(c.env.DB,c.get('userId'),page)} });
  });
  app.get('/api/search', requireAuth,selectWorkspace, async c => {
    const query = (c.req.query('q') ?? '').trim().slice(0, 100);
    if (!query) return c.json({ results: [] });
    const pattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const accessible=(await visiblePages(c.env.DB,c.get('userId'),c.get('workspaceId'))).map(p=>p.id);
    const rows=db.sqlite.prepare(`SELECT p.id,p.title,p.type,p.icon,c.content FROM pages_meta p LEFT JOIN page_content c ON c.page_id=p.id
      WHERE p.wrapped_key IS NULL AND p.id IN (SELECT value FROM json_each(?)) AND (p.title LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')
      ORDER BY p.updated_at DESC LIMIT 50`).all(JSON.stringify(accessible),pattern,pattern);
    const results = rows.map(row => {
      let plain = '';
      if (row.type === 'doc' && typeof row.content === 'string') {
        const blocks = parseContent(row.content);
        if (!isParseError(blocks)) {
          const visit = (list: typeof blocks): string => list.map(block => block.content.map(item => item.type === 'text' ? item.text : item.name).join('') + '\n' + visit(block.children)).join('\n');
          plain = visit(blocks);
        }
      }
      const at = plain.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
      return { id: row.id, title: row.title, type: row.type, icon: row.icon, snippet: plain.slice(Math.max(0, at - 40), Math.max(0, at - 40) + 160) };
    });
    return c.json({ results });
  });
  const authorize = async (request: Request, pageId: string): Promise<User | null> => {
    const path=new URL(request.url).searchParams.get('link')==='1'?`/api/link-pages/${encodeURIComponent(pageId)}/collaboration-access`:`/api/hosting/access/${encodeURIComponent(pageId)}`;
    const response = await app.fetch(new Request(new URL(path, origin), { headers: request.headers }), bindings);
    return response.ok ? ((await response.json()) as { user: User }).user : null;
  };
  const rooms = new Rooms(db, authorize);
  app.put('/api/auth/admin/sso-config', async c => {
    const response = await worker.fetch(c.req.raw, bindings);
    if (response.ok) await rooms.revalidate();
    return response;
  });
  app.get('/api/hosting/pages/:pageId/publication', async c => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || !await canAccessPage(c.env.DB, c.get('userId'), page)) return c.json({ error: 'Page not found' }, 404);
    const publication = db.sqlite.prepare('SELECT slug, published_by AS publishedBy, updated_at AS updatedAt FROM published_pages WHERE page_id=?').get(page.id);
    return c.json({ publication: publication ? { ...publication, url: `${origin}/s/${publication.slug}` } : null, canPublish: page.ownerId === c.get('userId') });
  });
  app.put('/api/hosting/pages/:pageId/publication', async c => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || page.ownerId !== c.get('userId') || !await canAccessPage(c.env.DB, c.get('userId'), page)) return c.json({ error: 'Page not found' }, 404);
    const body = await c.req.json<{ title?: string; content?: string }>();
    if (typeof body.title !== 'string' || typeof body.content !== 'string' || body.title.length > 1000 || body.content.length > 4 * 1024 * 1024) return c.json({ error: 'Invalid publication' }, 400);
    const blocks = parseContent(body.content);
    if (isParseError(blocks) || page.type !== 'doc') return c.json({ error: 'Only readable documents can be published' }, 400);
    try { validateBlocks(blocks); } catch { return c.json({ error: 'Invalid publication document' }, 400); }
    const assets=[...new Set([...body.content.matchAll(/\/uploads\/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/g)].map(match=>match[1]))];
    const privateAssets:string[]=[];
    for(const key of assets){
      const asset=db.sqlite.prepare('SELECT workspace_id FROM uploaded_assets WHERE asset_key=?').get(key);
      if(asset?.workspace_id){
        const permitted=await worker.fetch(new Request(new URL(`/uploads/${key}`,origin),{headers:c.req.raw.headers}),bindings);
        if(asset.workspace_id!==page.workspaceId||!permitted.ok)return c.json({error:'This attachment cannot be published'},403);
        privateAssets.push(key);
      }
    }
    const existing = db.sqlite.prepare('SELECT slug FROM published_pages WHERE page_id=?').get(page.id);
    const slug = existing?.slug ?? randomBytes(24).toString('base64url'), now = Date.now();
    const title=body.title;
    db.atomic(()=>{
      db.sqlite.prepare('INSERT INTO published_pages VALUES (?,?,?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET title=excluded.title, content=excluded.content, updated_at=excluded.updated_at').run(page.id, slug, c.get('userId'), title, JSON.stringify(blocks), now);
      db.sqlite.prepare('DELETE FROM public_asset_grants WHERE page_id=?').run(page.id);
      for(const key of privateAssets)db.sqlite.prepare('INSERT INTO public_asset_grants(page_id,asset_key) VALUES (?,?)').run(page.id,key);
    });
    return c.json({ publication: { slug, url: `${origin}/s/${slug}`, updatedAt: now } });
  });
  app.delete('/api/hosting/pages/:pageId/publication', async c => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || page.ownerId !== c.get('userId') || !await canAccessPage(c.env.DB, c.get('userId'), page)) return c.json({ error: 'Page not found' }, 404);
    db.atomic(()=>{db.sqlite.prepare('DELETE FROM published_pages WHERE page_id=?').run(page.id);db.sqlite.prepare('DELETE FROM public_asset_grants WHERE page_id=?').run(page.id);});
    return c.json({ success: true });
  });
  // Regular REST writes must not overwrite the persisted CRDT behind connected editors.
  app.get('/api/pages/:pageId', async c => {
    const response = await worker.fetch(c.req.raw, bindings);
    if (!response.ok) return response;
    const page = await response.clone().json() as { content: string };
    const headers = new Headers(response.headers); headers.set('ETag', contentTag(page.content));
    return new Response(response.body, { status: response.status, headers });
  });
  app.on(['PUT', 'POST'], '/api/pages/:pageId/content', requireAuth, async (c, next) => {
    const id = c.req.param('pageId');
    if (!id) return c.notFound();
    if (!rooms.has(id)) return next();
    const user = c.get('user');
    const page = await getPage(c.env.DB, id);
    if (!user || !page || permissionRank(await pagePermission(c.env.DB,user.id,page))<3) return c.json({ error: 'Page not found' }, 404);
    const body = await c.req.json<{ content?: string }>();
    if (typeof body.content !== 'string') return c.json({ error: 'Invalid content' }, 400);
    const current = db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)?.content;
    if (typeof current !== 'string' || c.req.header('If-Match') !== contentTag(current)) return c.json({ error: 'The page changed during editing. Reload before applying this replacement.' }, 409);
    try { rooms.replace(id, body.content); }
    catch { return c.json({ error: 'Invalid replacement document' }, 400); }
    c.header('ETag', contentTag(db.sqlite.prepare('SELECT content FROM page_content WHERE page_id=?').get(id)!.content as string));
    return c.json({ success: true });
  });
  app.all('/api/*', async c => {
    const response=await worker.fetch(c.req.raw, bindings);
    if (response.ok && c.req.method!=='GET' && (c.req.path.includes('/sharing')||c.req.path.startsWith('/api/workspaces/')||c.req.path.startsWith('/api/auth/accounts/')||c.req.path==='/api/auth/logout-all'||c.req.path==='/api/auth/logout')) await rooms.revalidate();
    return response;
  });
  app.get('/uploads/*', c => worker.fetch(c.req.raw, bindings));
  app.use('*', serveStatic({ root: clientDirectory }));
  app.get('*', serveStatic({ path: `${clientDirectory}/index.html` }));
  return { app, rooms, bindings, fetch: (request: Request) => {
    const url = new URL(request.url);
    const normalized = new Request(new URL(url.pathname + url.search, origin), request);
    return app.fetch(normalized, bindings);
  } };
}
