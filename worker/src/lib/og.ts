/**
 * Open Graph link previews.
 *
 * HOW THE THREAT MODEL CHANGED ON WORKERS
 *
 * The Express version guarded this endpoint by resolving the hostname with
 * node:dns and rejecting private addresses, because a request from that server
 * could reach the host's loopback interface and the LAN around it. There is no
 * node:dns here and there is no such network: a Worker's fetch leaves through
 * Cloudflare's edge, so 127.0.0.1 and 10.0.0.0/8 are not the app's neighbours.
 *
 * That removes the classic SSRF target but not the reason to be careful. A
 * Worker can still be pointed at an internal service published behind
 * Cloudflare Access, at cloud metadata endpoints reachable from some networks,
 * and at endpoints chosen purely to see whether they answer. So this keeps:
 *
 *   - an http/https scheme allowlist, which alone kills file:, data: and blob:
 *   - rejection of IP-literal hosts in private, loopback, link-local and
 *     unique-local ranges, since a literal needs no resolver to classify
 *   - manual redirect handling, with every hop re-validated, because a public
 *     URL that 302s to an internal one otherwise walks straight through
 *   - ONE identical failure response for every rejection, so the endpoint
 *     cannot be used as an existence or port oracle
 */

/** Longest chain of redirects that will be followed. */
const MAX_REDIRECTS = 3;

/** Per-request timeout. */
const TIMEOUT_MS = 5000;

/** Cap on bytes read from a remote page, so one reply cannot exhaust memory. */
const MAX_BYTES = 512 * 1024;

/** What a successful preview returns. */
export interface OgPreview {
  title: string;
  description: string;
  image: string;
  siteName: string;
  favicon: string;
  url: string;
}

/** Decides whether an IP literal belongs to a range we refuse to fetch. */
function isBlockedIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();

  // IPv4, including the IPv4-mapped and IPv4-compatible IPv6 spellings.
  const v4 = h.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/);
  if (v4?.[1]) {
    const parts = v4[1].split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return true;
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  // IPv6 literals. Anything that parses as one and is not plainly global is
  // refused; a hostname never reaches this branch.
  if (h.includes(':')) {
    if (h === '::' || h === '::1') return true;
    if (/^f[cd]/.test(h)) return true; // fc00::/7 unique local
    if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link local
    if (/^ff/.test(h)) return true; // ff00::/8 multicast
    return false;
  }

  return false;
}

/**
 * Validates a candidate URL.
 *
 * @param target Absolute URL to check.
 * @return The parsed URL, or null when it must not be fetched.
 */
function validate(target: string): URL | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (isBlockedIpLiteral(url.hostname)) return null;
  return url;
}

/** Reads at most MAX_BYTES of the response body as text. */
async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  await reader.cancel().catch(() => {});
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk.subarray(0, Math.min(chunk.byteLength, total - offset)), offset);
    offset += chunk.byteLength;
    if (offset >= total) break;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/**
 * Fetches a URL and extracts its Open Graph metadata.
 *
 * Returns null for EVERY failure — bad scheme, blocked host, redirect out of
 * bounds, non-2xx, timeout, network error. The caller turns that single null
 * into a single response, which is what stops the endpoint reporting whether a
 * given host or port exists.
 *
 * @param target URL requested by the client.
 * @return The preview, or null when it could not be produced.
 */
export async function fetchOgPreview(target: string): Promise<OgPreview | null> {
  let current = validate(target);
  if (!current) return null;

  let response: Response | null = null;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res: Response = await fetch(current.toString(), {
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuiltBot/1.0)' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return null;
        // Re-validate the hop rather than trusting that a public URL only ever
        // redirects to another public one.
        const next = validate(new URL(location, current).toString());
        if (!next) return null;
        current = next;
        continue;
      }

      if (!res.ok) return null;
      response = res;
      break;
    }
  } catch {
    return null;
  }

  if (!response) return null;

  const html = await readCapped(response).catch(() => '');
  if (!html) return null;

  const getMeta = (property: string): string => {
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match =
      html.match(
        new RegExp(
          `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`,
          'i',
        ),
      ) ||
      html.match(
        new RegExp(
          `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`,
          'i',
        ),
      );
    return match?.[1] ?? '';
  };

  const pageUrl = current.toString();
  const title =
    getMeta('og:title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim();

  const favicon = (() => {
    const m =
      html.match(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']*)["']/i) ||
      html.match(/<link[^>]+href=["']([^"']*)["'][^>]+rel=["'](?:shortcut )?icon["']/i);
    if (!m?.[1]) return '';
    try {
      return new URL(m[1], pageUrl).href;
    } catch {
      return '';
    }
  })();

  return {
    title,
    description: getMeta('og:description') || getMeta('description'),
    image: getMeta('og:image'),
    siteName: getMeta('og:site_name'),
    favicon,
    url: pageUrl,
  };
}
