import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { nanoid } from 'nanoid';
import type { AppEnv } from '../types';
import { attachUser, requireAuth } from '../middleware/auth';
import { getPage } from '../db/pages';
import { canAccessPage } from '../db/access';
import { ownedDatabaseSourceHost } from '../db/database-owned-sources';
import { parseContent, isParseError } from '../../../client/src/lib/editor/serialization';
import { flattenDocumentBlocks } from '../lib/document-blocks';
import { databasePublication, freezeLinkedDatabaseBlocks, MAX_PUBLICATION_BYTES, PublicationSizeError } from '../lib/database-publication';
import { databaseDateFilterContextFromHeaders } from '../lib/database-date-filter';
import type { DbData } from '../lib/database-types';
import { publicOrigin } from '../lib/google-oauth';
import { recordDeliveredPageView } from './public-page-views';

/** Both hosts serve the same frozen snapshots and atomically replace attachment grants. */
export function registerPublications(app: Hono<AppEnv>) {
  app.post('/api/public/:slug/views', bodyLimit({ maxSize: 1024 }), attachUser(), (c) =>
    recordDeliveredPageView(c, { kind: 'publication', slug: c.req.param('slug') }));
  app.post('/api/public/:slug/rows/:rowId/views', bodyLimit({ maxSize: 1024 }), attachUser(), (c) =>
    recordDeliveredPageView(c, { kind: 'publication', slug: c.req.param('slug'), rowId: c.req.param('rowId') }));
  app.get('/api/public/:slug', async (c) => {
    const row = await c.env.DB
      .prepare(
        'SELECT published.title, published.content, published.updated_at AS updatedAt, p.type FROM published_pages published JOIN pages_meta p ON p.id=published.page_id WHERE published.slug=?',
      )
      .bind(c.req.param('slug')).first();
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
  app.use('/api/hosting/pages/*', requireAuth);
  app.get('/api/hosting/pages/:pageId/publication', async (c) => {
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (!page || !(await canAccessPage(c.env.DB, c.get('userId'), page)))
      return c.json({ error: 'Page not found' }, 404);
    const origin = publicOrigin(c.env, c.req.url);
    const publication = await c.env.DB
      .prepare(
        'SELECT slug, published_by AS publishedBy, updated_at AS updatedAt FROM published_pages WHERE page_id=?',
      )
      .bind(page.id).first<{ slug: string; publishedBy: string; updatedAt: number }>();
    return c.json({
      publication: publication ? { ...publication, url: `${origin}/s/${publication.slug}` } : null,
      canPublish: page.ownerId === c.get('userId') && !await ownedDatabaseSourceHost(c.env.DB, page.id),
    });
  });
  app.put('/api/hosting/pages/:pageId/publication', async (c) => {
    const origin = publicOrigin(c.env, c.req.url);
    const dateContext = databaseDateFilterContextFromHeaders(c.req.raw.headers);
    const page = await getPage(c.env.DB, c.req.param('pageId'));
    if (
      !page ||
      page.ownerId !== c.get('userId') ||
      await ownedDatabaseSourceHost(c.env.DB, page.id) ||
      !(await canAccessPage(c.env.DB, c.get('userId'), page))
    )
      return c.json({ error: 'Page not found' }, 404);
    const body = await c.req.json<{ title?: string; content?: string }>().catch(() => null);
    if (
      typeof body?.title !== 'string' ||
      typeof body.content !== 'string' ||
      body.title.length > 1000 ||
      new TextEncoder().encode(body.content).byteLength > MAX_PUBLICATION_BYTES
    )
      return c.json({ error: 'Invalid publication' }, 400);
    const readDatabase = async (id: string): Promise<DbData> => {
      const response = await app.fetch(
        new Request(new URL(`/api/database/${encodeURIComponent(id)}`, origin), {
          headers: c.req.raw.headers,
        }),
        c.env,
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
        flattenDocumentBlocks(blocks);
        serialized = JSON.stringify(await freezeLinkedDatabaseBlocks(c.env.DB, page, blocks, readDatabase, false, dateContext));
      } catch (error) {
        if (error instanceof PublicationSizeError) return c.json({ error: error.message }, 400);
        return c.json({ error: 'Invalid publication document' }, 400);
      }
    }
    if (new TextEncoder().encode(serialized).byteLength > MAX_PUBLICATION_BYTES)
      return c.json({ error: 'Publication is too large' }, 400);
    const assets = [
      ...new Set(
        [...serialized.matchAll(/\/uploads\/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/g)].map(
          (match) => match[1]!,
        ),
      ),
    ];
    const privateAssets: string[] = [];
    for (const key of assets) {
      const asset = await c.env.DB
        .prepare('SELECT workspace_id FROM uploaded_assets WHERE asset_key=?')
        .bind(key).first<{ workspace_id: string | null }>();
      if (asset?.workspace_id) {
        const permitted = await app.fetch(
          new Request(new URL(`/uploads/${key}`, origin), { headers: c.req.raw.headers }),
          c.env,
        );
        if (asset.workspace_id !== page.workspaceId || !permitted.ok)
          return c.json({ error: 'This attachment cannot be published' }, 403);
        privateAssets.push(key);
      }
    }
    const db = c.env.DB;
    const [result] = await db.batch<{ slug: string; updatedAt: number }>([
      db.prepare(`INSERT INTO published_pages(page_id,slug,published_by,title,content,updated_at)
          VALUES (?,?,?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET
          title=excluded.title, content=excluded.content, updated_at=MAX(published_pages.updated_at+1, excluded.updated_at)
          RETURNING slug, updated_at AS updatedAt`)
        .bind(page.id, nanoid(32), c.get('userId'), body.title, serialized, Date.now()),
      db.prepare('DELETE FROM public_asset_grants WHERE page_id=?').bind(page.id),
      ...privateAssets.map((key) =>
        db.prepare('INSERT INTO public_asset_grants(page_id,asset_key) VALUES (?,?)').bind(page.id, key)),
    ]);
    const { slug, updatedAt } = result!.results[0]!;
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
    const db = c.env.DB;
    await db.batch([
      db.prepare('DELETE FROM published_pages WHERE page_id=?').bind(page.id),
      db.prepare('DELETE FROM public_asset_grants WHERE page_id=?').bind(page.id),
    ]);
    return c.json({ success: true });
  });
}
