import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { readSession } from './session';
import { getUserById } from '../db/users';
import { getSsoConfig } from '../db/config';
import { getPage } from '../db/pages';
import { canAccessPage } from '../db/access';
import { linkPermission } from '../db/permissions';
import { workspaceRole } from '../db/workspaces';
import { isBlockedIdentity } from './access-policy';
import { serveUpload } from './r2';

export async function serveAuthorizedUpload(c: Context<AppEnv>, key: string): Promise<Response> {
  const asset = await c.env.DB.prepare(
    'SELECT workspace_id,created_by FROM uploaded_assets WHERE asset_key=?',
  )
    .bind(key)
    .first<{ workspace_id: string | null; created_by: string | null }>();
  // Branding, profile images and existing legacy uploads retain public URLs.
  if (!asset?.workspace_id) return serveUpload(c.env.BUCKET, key);
  let allowed = Boolean(
    await c.env.DB.prepare('SELECT 1 FROM public_asset_grants WHERE asset_key=? LIMIT 1')
      .bind(key)
      .first(),
  );
  if (!allowed) {
    const pages = await c.env.DB.prepare(
      `SELECT p.id FROM pages_meta p LEFT JOIN page_content content ON content.page_id=p.id
      WHERE p.workspace_id=? AND p.wrapped_key IS NULL AND (instr(p.cover,?)>0 OR instr(content.content,?)>0)`,
    )
      .bind(asset.workspace_id, `/uploads/${key}`, `/uploads/${key}`)
      .all<{ id: string }>();
    for (const row of pages.results) {
      const page = await getPage(c.env.DB, row.id);
      if (page && (await linkPermission(c.env.DB, page))) {
        allowed = true;
        break;
      }
    }
  }
  if (!allowed) {
    const session = await readSession(c),
      user = session ? await getUserById(c.env.DB, session.data.userId) : null;
    if (user && !isBlockedIdentity(user, await getSsoConfig(c.env.DB), c.env.ADMIN_EMAIL)) {
      allowed =
        asset.created_by === user.id &&
        !!(await workspaceRole(c.env.DB, asset.workspace_id, user.id));
      if (!allowed) {
        const pages = await c.env.DB.prepare(
          `SELECT p.id FROM pages_meta p LEFT JOIN page_content content ON content.page_id=p.id
          WHERE p.workspace_id=? AND (instr(p.cover,?)>0 OR instr(content.content,?)>0)`,
        )
          .bind(asset.workspace_id, `/uploads/${key}`, `/uploads/${key}`)
          .all<{ id: string }>();
        for (const row of pages.results) {
          if (await canAccessPage(c.env.DB, user.id, await getPage(c.env.DB, row.id))) {
            allowed = true;
            break;
          }
        }
      }
    }
  }
  if (!allowed)
    return new Response('Not found', {
      status: 404,
      headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' },
    });
  const response = await serveUpload(c.env.BUCKET, key);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Vary', 'Cookie');
  return response;
}
