import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { readSession } from './session';
import { getUserById } from '../db/users';
import { getSsoConfig } from '../db/config';
import { getPage } from '../db/pages';
import { canAccessPage } from '../db/access';
import { linkPermission, pagePermission } from '../db/permissions';
import { workspaceRole } from '../db/workspaces';
import { isBlockedIdentity } from './access-policy';
import { serveUpload } from './r2';
import { formFilePlacement } from '../db/database-form-files';
import { formSubmissionScope } from '../db/database-form-submissions';
import { formUploadName, isFormFileKey } from './database-form-files';

const unavailableUpload = () => new Response('Not found', {
  status: 404, headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' },
});

async function uploadUser(c: Context<AppEnv>) {
  const session = await readSession(c);
  const user = session ? await getUserById(c.env.DB, session.data.userId) : null;
  return user && !isBlockedIdentity(user, await getSsoConfig(c.env.DB), c.env.ADMIN_EMAIL) ? user : null;
}

async function serveFormUpload(c: Context<AppEnv>, key: string) {
  const { DB: db, BUCKET: bucket } = c.env;
  const location = await formFilePlacement(db, key);
  if (!location) return unavailableUpload();
  const database = await getPage(db, location.databaseId);
  if (!database) return unavailableUpload();
  const published = await db.prepare('SELECT 1 FROM public_asset_grants WHERE asset_key=? LIMIT 1').bind(key).first();
  if (!published && !await linkPermission(db, database)) {
    const user = await uploadUser(c);
    if (!user) return unavailableUpload();
    if (!await canAccessPage(db, user.id, database)) {
      const child = await getPage(db, location.pageId);
      const scope = child && await formSubmissionScope(db, child);
      if (!child || !scope || !(JSON.parse(scope.property_ids) as string[]).includes(location.propertyId) ||
          !await pagePermission(db, user.id, child, false)) return unavailableUpload();
    }
  }
  const result = await serveUpload(bucket, key);
  result.headers.set('Cache-Control', 'no-store');
  result.headers.set('Vary', 'Cookie');
  const name = formUploadName(key);
  if (name) result.headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, '%27')}`);
  return result;
}

export async function serveAuthorizedUpload(c: Context<AppEnv>, key: string): Promise<Response> {
  if (isFormFileKey(key)) return serveFormUpload(c, key);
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
    const user = await uploadUser(c);
    if (user) {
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
  if (!allowed) return unavailableUpload();
  const response = await serveUpload(c.env.BUCKET, key);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Vary', 'Cookie');
  return response;
}
