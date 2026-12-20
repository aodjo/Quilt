import type { UploadBucket } from '../types';
import { MAX_UPLOAD_BYTES, UPLOAD_IMAGE_PATH } from '../lib/upload-format';

const assetKeys = (content: string) => [...content.matchAll(/\/uploads\/([A-Za-z0-9_-]+\.(?:png|jpg|gif|webp))\b/g)]
  .map((match) => match[1]!);

export function usedWorkspaceCopyAssets(content: string, current: ReadonlyMap<string, string>) {
  return new Set(assetKeys(content).filter((key) => current.has(key)));
}

export async function workspaceCopyAssetMap(db: D1Database, sourceWorkspaceId: string, contents: readonly string[]) {
  const candidates = [...new Set(contents.flatMap(assetKeys))];
  if (!candidates.length) return new Map<string, string>();
  const { results } = await db.prepare(`SELECT wanted.value AS id FROM json_each(?) wanted
    LEFT JOIN uploaded_assets asset ON asset.asset_key=wanted.value
    WHERE asset.workspace_id IS NULL OR asset.workspace_id=?`).bind(JSON.stringify(candidates), sourceWorkspaceId)
    .all<{ id: string }>();
  return new Map(results.map(({ id }) => [id, `${crypto.randomUUID()}${id.slice(id.lastIndexOf('.'))}`]));
}

/** Register private metadata before writing the fresh object: unregistered uploads are public. */
export async function copyWorkspaceAssets(
  db: D1Database, bucket: UploadBucket, actorId: string, workspaceId: string, pairs: ReadonlyMap<string, string>,
) {
  if (!pairs.size) return;
  const stagedKeys = [...pairs.values()];
  await db.prepare(`INSERT INTO uploaded_assets(asset_key,workspace_id,created_by)
    SELECT value,?,? FROM json_each(?) WHERE EXISTS(
      SELECT 1 FROM workspace_members member WHERE member.workspace_id=? AND member.user_id=?)`)
    .bind(workspaceId, actorId, JSON.stringify(stagedKeys), workspaceId, actorId).run();
  const registered = await db.prepare(`SELECT COUNT(*) AS count FROM uploaded_assets
    WHERE asset_key IN (SELECT value FROM json_each(?)) AND workspace_id=? AND created_by=?`)
    .bind(JSON.stringify(stagedKeys), workspaceId, actorId).first<{ count: number }>();
  if (registered?.count !== stagedKeys.length) throw new Error('Copy attachment staging unavailable');
  for (const [source, destination] of pairs) {
    if (!UPLOAD_IMAGE_PATH.test(`/uploads/${source}`) || !UPLOAD_IMAGE_PATH.test(`/uploads/${destination}`))
      throw new Error('Invalid copy attachment');
    const object = await bucket.get(source);
    if (!object || object.size > MAX_UPLOAD_BYTES) throw new Error('Copy attachment unavailable');
    const body = await new Response(object.body).arrayBuffer();
    await bucket.put(destination, body, { httpMetadata: { contentType: object.httpMetadata?.contentType } });
  }
}

export async function discardWorkspaceCopyAssets(db: D1Database, bucket: UploadBucket, keys: string[], actorId: string, workspaceId: string) {
  if (!keys.length) return;
  const { results } = await db.prepare(`SELECT asset_key FROM uploaded_assets WHERE asset_key IN (
    SELECT value FROM json_each(?)) AND workspace_id=? AND created_by=?`).bind(JSON.stringify(keys), workspaceId, actorId)
    .all<{ asset_key: string }>();
  const owned = results.map(({ asset_key }) => asset_key);
  if (!owned.length) return;
  // Leave the metadata private if object deletion fails.
  await bucket.delete(owned);
  await db.prepare(`DELETE FROM uploaded_assets WHERE asset_key IN (SELECT value FROM json_each(?))
    AND workspace_id=? AND created_by=?`).bind(JSON.stringify(owned), workspaceId, actorId).run();
}
