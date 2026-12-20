/**
 * Sessions, replacing express-session.
 *
 * The cookie carries only an opaque id signed with HMAC-SHA256; the payload
 * lives in D1. That keeps revocation possible — deleting an account can drop
 * every session row it holds, which a self-contained signed-payload cookie
 * could never support.
 */
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv, SessionData, User } from '../types';
import { getSession, putSession, deleteSession } from '../db/sessions';
import { getUserById } from '../db/users';
import { getSsoConfig } from '../db/config';
import { isBlockedIdentity } from './access-policy';

/** Cookie name. Unchanged from the Express deployment. */
export const SESSION_COOKIE = 'connect.sid';
export const ACCOUNTS_COOKIE = 'quilt.accounts';
const MAX_BROWSER_ACCOUNTS = 8;
interface BrowserSession {
  sid: string;
  token: string;
  data: SessionData;
}
interface BrowserAccountSession extends BrowserSession {
  user: User;
}

/** Credentials stay in signed, HttpOnly cookies and the server-side session store. */
async function browserSessions(c: Context<AppEnv>): Promise<BrowserSession[]> {
  if (!c.env.SESSION_SECRET) return [];
  let tokens: string[] = [];
  const raw = getCookie(c, ACCOUNTS_COOKIE);
  if (raw && raw.length < 2048)
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length <= MAX_BROWSER_ACCOUNTS)
        tokens = parsed.filter((v): v is string => typeof v === 'string' && v.length < 200);
    } catch {
      /* Ignore an invalid cookie. */
    }
  const active = getCookie(c, SESSION_COOKIE);
  if (active) tokens.push(active);
  const sessions: BrowserSession[] = [];
  for (const token of new Set(tokens)) {
    const sid = await unsign(token, c.env.SESSION_SECRET);
    if (!sid) continue;
    const data = await getSession(c.env.DB, sid);
    if (!data) continue;
    sessions.push({ sid, token, data });
  }
  return sessions;
}

export async function readBrowserAccountSessions(
  c: Context<AppEnv>,
): Promise<BrowserAccountSession[]> {
  const sessions = await browserSessions(c);
  if (!sessions.length) return [];
  const policy = await getSsoConfig(c.env.DB),
    accounts = new Map<string, BrowserAccountSession>();
  for (const session of sessions) {
    const user = await getUserById(c.env.DB, session.data.userId);
    if (user && !isBlockedIdentity(user, policy, c.env.ADMIN_EMAIL))
      accounts.set(user.id, { ...session, user });
  }
  return [...accounts.values()];
}

function writeBrowserAccounts(c: Context<AppEnv>, accounts: Array<{ token: string }>) {
  if (!accounts.length) {
    deleteCookie(c, ACCOUNTS_COOKIE, { path: '/', secure: isSecure(c) });
    return;
  }
  setCookie(c, ACCOUNTS_COOKIE, JSON.stringify(accounts.map((a) => a.token)), {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export async function switchBrowserAccount(c: Context<AppEnv>, userId: string): Promise<boolean> {
  const account = (await readBrowserAccountSessions(c)).find((a) => a.user.id === userId);
  if (!account) return false;
  await startSession(c, { ...account.data, createdAt: Date.now() });
  return true;
}

export async function logoutBrowserAccount(c: Context<AppEnv>, userId: string): Promise<void> {
  const accounts = await readBrowserAccountSessions(c),
    active = await readSession(c);
  for (const session of await browserSessions(c))
    if (session.data.userId === userId) await deleteSession(c.env.DB, session.sid);
  const remaining = accounts.filter((a) => a.user.id !== userId);
  if (active?.data.userId === userId) {
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: isSecure(c) });
    if (remaining[0]) {
      // Switch using a fresh request view that cannot re-import the removed account.
      const next = remaining[0],
        sid = newSessionId(),
        token = await sign(sid, c.env.SESSION_SECRET!);
      await putSession(
        c.env.DB,
        sid,
        { ...next.data, createdAt: Date.now() },
        Date.now() + SESSION_TTL_MS,
      );
      await deleteSession(c.env.DB, next.sid);
      next.sid = sid;
      next.token = token;
      setCookie(c, SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: 'Lax',
        secure: isSecure(c),
        path: '/',
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
      });
    }
  }
  writeBrowserAccounts(c, remaining);
}

export async function logoutAllBrowserAccounts(c: Context<AppEnv>): Promise<void> {
  for (const account of await browserSessions(c)) await deleteSession(c.env.DB, account.sid);
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: isSecure(c) });
  deleteCookie(c, ACCOUNTS_COOKIE, { path: '/', secure: isSecure(c) });
}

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
  let raw: Uint8Array<ArrayBuffer>;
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
 * authenticated under is one the attacker never saw.
 *
 * @param c Hono context.
 * @param data Session payload to store.
 * @return The new session id.
 */
export async function startSession(c: Context<AppEnv>, data: SessionData): Promise<string> {
  const secret = c.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  const accounts = await readBrowserAccountSessions(c);

  const sid = newSessionId();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await putSession(c.env.DB, sid, data, expiresAt);

  const token = await sign(sid, secret);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
  for (const previous of await browserSessions(c))
    if (previous.data.userId === data.userId) await deleteSession(c.env.DB, previous.sid);
  const remembered = accounts
    .filter((account) => account.user.id !== data.userId)
    .map((account) => ({ sid: account.sid, token: account.token }));
  remembered.push({ sid, token });
  for (const removed of remembered.slice(0, -MAX_BROWSER_ACCOUNTS))
    await deleteSession(c.env.DB, removed.sid);
  writeBrowserAccounts(c, remembered.slice(-MAX_BROWSER_ACCOUNTS));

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
