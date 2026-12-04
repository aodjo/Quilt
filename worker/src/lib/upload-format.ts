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
