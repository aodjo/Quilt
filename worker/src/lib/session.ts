/**
 * Sessions, replacing express-session.
 *
 * The cookie carries only an opaque id signed with HMAC-SHA256; the payload
 * lives in D1. That keeps revocation possible — changing a password can delete
 * a user's other session rows, which a self-contained signed-payload cookie
 * could never support.
 */
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv, SessionData } from '../types';
import { getSession, putSession, deleteSession } from '../db/sessions';

/** Cookie name. Unchanged from the Express deployment. */
export const SESSION_COOKIE = 'connect.sid';

/** Session lifetime: 7 days, matching the Express cookie maxAge. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

/**
 * Imports the signing secret as an HMAC key.
 *
 * @param secret Raw secret from the environment.
 * @return WebCrypto key for sign and verify.
 */
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/** Base64url without padding, for cookie-safe values. */
function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Signs a session id.
 *
 * @param sid Session id.
 * @param secret Signing secret.
 * @return The cookie value, "<sid>.<signature>".
 */
async function sign(sid: string, secret: string): Promise<string> {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(sid));
  return `${sid}.${toBase64Url(sig)}`;
}

/**
 * Recovers the session id from a cookie value, verifying its signature.
 *
 * Verification uses crypto.subtle.verify rather than comparing strings, so the
 * comparison is constant time and a forged cookie cannot be probed byte by
 * byte.
 *
 * @param value Raw cookie value.
 * @param secret Signing secret.
 * @return The session id, or null when the signature does not hold.
 */
async function unsign(value: string, secret: string): Promise<string | null> {
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;

  const sid = value.slice(0, dot);
  const provided = value.slice(dot + 1);

  const key = await hmacKey(secret);
  const expected = await crypto.subtle.sign('HMAC', key, encoder.encode(sid));
  if (toBase64Url(expected).length !== provided.length) return null;

  // Re-derive the raw signature bytes from the presented base64url so verify()
  // does the comparison, instead of an early-exit string compare.
  const normalized = provided.replace(/-/g, '+').replace(/_/g, '/');
  let raw: Uint8Array;
  try {
    const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
    raw = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }

  const ok = await crypto.subtle.verify('HMAC', key, raw, encoder.encode(sid));
  return ok ? sid : null;
}

/** Generates a fresh 256-bit session id. */
function newSessionId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/**
 * Reads and validates the session on the current request.
 *
 * @param c Hono context.
 * @return The session id and payload, or null when absent, forged or expired.
 */
export async function readSession(
  c: Context<AppEnv>,
): Promise<{ sid: string; data: SessionData } | null> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) return null;

  const raw = getCookie(c, SESSION_COOKIE);
  if (!raw) return null;

  const sid = await unsign(raw, secret);
  if (!sid) return null;

  const data = await getSession(c.env.DB, sid);
  if (!data) return null;

  return { sid, data };
}

/**
 * Issues a brand new session and sets its cookie.
 *
 * Always mints a new id rather than reusing whatever the browser presented.
 * That is what closes session fixation: an attacker who plants a session id in
 * a victim's browser gains nothing, because the id the victim ends up
 * authenticated under is one the attacker never saw. Callers must use this on
 * login AND after a password change.
 *
 * @param c Hono context.
 * @param data Session payload to store.
 * @return The new session id.
 */
export async function startSession(c: Context<AppEnv>, data: SessionData): Promise<string> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured');

  const sid = newSessionId();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await putSession(c.env.DB, sid, data, expiresAt);

  setCookie(c, SESSION_COOKIE, await sign(sid, secret), {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });

  return sid;
}

/**
 * Updates the payload of the session already on this request.
 *
 * Does NOT rotate the id — use startSession when the authentication state
 * changes.
 *
 * @param c Hono context.
 * @param sid Existing session id.
 * @param data New payload.
 * @return Nothing.
 */
export async function updateSession(
  c: Context<AppEnv>,
  sid: string,
  data: SessionData,
): Promise<void> {
  await putSession(c.env.DB, sid, data, Date.now() + SESSION_TTL_MS);
}

/**
 * Destroys the current session and clears its cookie.
 *
 * @param c Hono context.
 * @param sid Session id to drop.
 * @return Nothing.
 */
export async function endSession(c: Context<AppEnv>, sid: string): Promise<void> {
  await deleteSession(c.env.DB, sid);
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: isSecure(c) });
}

/**
 * Whether the session cookie should carry the Secure flag.
 *
 * Trusts the request scheme, which behind Cloudflare already reflects what the
 * browser used. Setting Secure unconditionally would silently break a plain
 * HTTP development origin, where the browser refuses to store the cookie and
 * login appears to do nothing.
 *
 * @param c Hono context.
 * @return True when the request arrived over HTTPS.
 */
function isSecure(c: Context<AppEnv>): boolean {
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return c.env.NODE_ENV === 'production';
  }
}
