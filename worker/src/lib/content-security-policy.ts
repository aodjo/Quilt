/**
 * Conservative Content-Security-Policy, copied from server/index.js.
 *
 * Allowances the running app genuinely needs:
 * - style-src 'unsafe-inline' + jsDelivr: Vite emits inline styles and
 *   client/src/index.css @imports the Pretendard webfont CSS from jsDelivr.
 * - font-src jsDelivr: the font files that stylesheet pulls in.
 * - img-src data:/blob:/https:: uploads, pasted cover image URLs and Open
 *   Graph preview images fetched from arbitrary sites.
 * - accounts.google.com and googleapis.com: the Drive unlock method, which
 *   deliberately runs in the browser rather than on the server.
 * Scripts allow no 'unsafe-inline' and no 'unsafe-eval'; the one external
 * origin is Google's, and it is named rather than wildcarded.
 *
 * NOTE: with the SPA served by the assets binding, this header only reaches
 * responses the Worker itself produces (every /api/* response). The HTML
 * document is served by the asset server, which needs its own header rule —
 * see "Remaining work" in quilt.md. This policy is nonetheless kept accurate,
 * so that adding the document rule does not silently break Drive unlock.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // accounts.google.com: Google Identity Services, loaded on demand so the
  // browser can obtain its own Drive app-folder token. That token must never
  // pass through the Worker — see client/src/lib/crypto/drive.ts — which is
  // exactly why the script has to run here rather than server-side.
  "script-src 'self' https://accounts.google.com",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' data: https://cdn.jsdelivr.net",
  "img-src 'self' data: blob: https:",
  // googleapis.com: reading and writing the one key file in appDataFolder.
  "connect-src 'self' https://www.googleapis.com https://accounts.google.com",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  // Google sign-in consent and on-demand OpenStreetMap previews use frames.
  'frame-src https://accounts.google.com https://www.openstreetmap.org',
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');
