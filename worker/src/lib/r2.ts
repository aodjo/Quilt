/**
 * Image uploads, backed by R2.
 *
 * Replaces multer and the on-disk uploads directory, which do not exist on
 * Workers. The security rules are ported from the hardened Express version and
 * matter more than the storage change:
 *
 *   - The stored extension comes from an ALLOWLIST keyed on the sniffed content
 *     type, never from the client's filename. Taking it from the filename was a
 *     stored-XSS hole: `filename="x.html"` with `Content-Type: image/png` was
 *     saved as .html and then served as HTML from the app's own origin.
 *   - image/svg+xml is refused. SVG is a document format that can carry script.
 *   - Objects are served back with nosniff and an attachment disposition, which
 *     is what makes a hostile upload inert even if one gets stored.
 */

/** Content types accepted, mapped to the extension the server assigns. */
const ALLOWED_TYPES: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/** Upload size cap, matching the Express limit. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Returns the extension this server will store a given content type under.
 *
 * @param contentType Reported content type.
 * @return The extension, or null when the type is not allowed.
 */
export function uploadExtension(contentType: string | null | undefined): string | null {
  const type =
    String(contentType ?? '')
      .toLowerCase()
      .split(';')[0]
      ?.trim() ?? '';
  return Object.prototype.hasOwnProperty.call(ALLOWED_TYPES, type)
    ? (ALLOWED_TYPES[type] ?? null)
    : null;
}

/**
 * Serves one stored object.
 *
 * Reachable WITHOUT authentication on purpose: the login screen renders the
 * branding logo from /uploads before anyone has signed in. The protective
 * headers, not an auth check, are what make that safe.
 *
 * @param bucket R2 binding.
 * @param key Object key.
 * @return The object response, or a 404.
 */
export async function serveUpload(bucket: R2Bucket, key: string): Promise<Response> {
  // A key is a flat nanoid plus an extension; anything with a slash or a dot
  // segment is not one this server wrote.
  if (!key || key.includes('/') || key.includes('..')) {
    return new Response('Not found', { status: 404 });
  }

  const object = await bucket.get(key);
  if (!object) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  headers.set('Content-Type', object.httpMetadata?.contentType ?? 'application/octet-stream');
  headers.set('Content-Length', String(object.size));
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  // The two headers that neutralise a hostile upload. <img> ignores
  // Content-Disposition, so inline images still render.
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Disposition', 'attachment');
  if (object.httpEtag) headers.set('ETag', object.httpEtag);

  return new Response(object.body, { headers });
}
