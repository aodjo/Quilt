/**
 * Google sign-in: OAuth 2.0 authorization code flow with PKCE.
 *
 * The account resolution rules in resolveGoogleAccount are the security core of
 * this file. Read them before changing anything here.
 */
import type { Bindings, SsoConfig, User } from '../types';
import { isBlockedIdentity } from './access-policy';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** Issuers Google signs its id tokens with. Both spellings are legitimate. */
const VALID_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

/** How long an authorization request stays redeemable. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** Claims taken from a Google id token. */
export interface GoogleIdentity {
  /** Stable Google account id. The primary key for a returning SSO user. */
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture: string;
  /** Workspace domain, present only for Workspace accounts. */
  hd: string | null;
}

/** Whether Google sign-in can be offered at all. */
export function isGoogleConfigured(env: Bindings): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

/** Base64url encoding without padding. */
function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Random URL-safe token of the given byte length. */
function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

/** Creates a PKCE verifier and its S256 challenge. */
export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

/** Creates the opaque state token tying a callback back to its request. */
export function createState(): string {
  return randomToken(32);
}

/**
 * The origin Google should send the browser back to.
 *
 * PUBLIC_ORIGIN wins when set. `wrangler dev` rewrites the request URL to the
 * first configured route, so locally the request claims to be quilt.md and every
 * derived URL points at production.
 *
 * @param env Worker bindings.
 * @param requestUrl Current request URL, the fallback.
 * @return An absolute origin with no trailing slash.
 */
export function publicOrigin(env: Bindings, requestUrl: string): string {
  const configured = (env.PUBLIC_ORIGIN ?? '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return new URL(requestUrl).origin;
}

/** The callback URL registered with Google. */
export function callbackUrl(env: Bindings, requestUrl: string): string {
  return new URL('/api/auth/google/callback', publicOrigin(env, requestUrl)).toString();
}

/**
 * Builds the URL to send the browser to.
 *
 * @param env Worker bindings.
 * @param requestUrl Current request URL, used to derive the callback.
 * @param state Opaque state token.
 * @param challenge PKCE S256 challenge.
 * @return Google's authorization URL.
 */
export function buildAuthorizeUrl(
  env: Bindings,
  requestUrl: string,
  state: string,
  challenge: string,
): string {
  const url = new URL(AUTH_ENDPOINT);
  url.searchParams.set('client_id', env.GOOGLE_CLIENT_ID ?? '');
  url.searchParams.set('redirect_uri', callbackUrl(env, requestUrl));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  // Cuts the account chooser out of the common case without preventing it.
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

/**
 * Exchanges an authorization code for an id token and reads its claims.
 *
 * The id token arrives directly from Google over TLS in this exchange, so its
 * signature is not re-verified — Google's own guidance allows skipping that for
 * the server-side code flow. What is NOT skipped is validating the claims that
 * bind the token to this application: a token minted for a different client, a
 * token from another issuer, or an expired one is rejected. Without those
 * checks a token obtained elsewhere could be replayed here.
 *
 * @param env Worker bindings.
 * @param requestUrl Current request URL, used to derive the callback.
 * @param code Authorization code from the callback.
 * @param verifier PKCE verifier stored when the flow started.
 * @return The verified identity, or null when the exchange or claims fail.
 */
export async function exchangeCode(
  env: Bindings,
  requestUrl: string,
  code: string,
  verifier: string,
): Promise<GoogleIdentity | null> {
  if (!isGoogleConfigured(env)) return null;

  let response: Response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID ?? '',
        client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
        redirect_uri: callbackUrl(env, requestUrl),
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  const payload = (await response.json().catch(() => null)) as { id_token?: string } | null;
  if (!payload?.id_token) return null;

  const claims = decodeIdTokenClaims(payload.id_token);
  if (!claims) return null;

  if (claims.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (!VALID_ISSUERS.has(String(claims.iss ?? ''))) return null;
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return null;
  if (!claims.sub) return null;

  return {
    sub: String(claims.sub),
    email: String(claims.email ?? '').toLowerCase(),
    emailVerified: claims.email_verified === true,
    name: String(claims.name ?? ''),
    picture: String(claims.picture ?? ''),
    hd: claims.hd ? String(claims.hd).toLowerCase() : null,
  };
}

/** Claims this application reads out of an id token. */
interface IdTokenClaims {
  sub?: string;
  aud?: string;
  iss?: string;
  exp?: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  hd?: string;
}

/** Decodes the payload segment of a JWT without verifying its signature. */
function decodeIdTokenClaims(idToken: string): IdTokenClaims | null {
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const json = decodeURIComponent(
      Array.from(atob(padded), (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join(
        '',
      ),
    );
    return JSON.parse(json) as IdTokenClaims;
  } catch {
    return null;
  }
}

/** Outcome of matching a Google identity to a Quilt account. */
export type AccountResolution =
  | { kind: 'existing'; user: User; link: boolean }
  | { kind: 'provision'; username: string }
  | {
      kind: 'rejected';
      reason: 'not_provisioned' | 'domain_not_allowed' | 'no_verified_email' | 'blocked';
    };

/** Lookups resolveGoogleAccount needs, injected so it stays pure and testable. */
export interface AccountLookups {
  byGoogleSub(sub: string): Promise<User | null>;
  byEmail(email: string): Promise<User | null>;
  usernameTaken(username: string): Promise<boolean>;
}

/**
 * Decides which account a Google identity signs in as.
 *
 * The order is deliberate and is the security core of Google sign-in:
 *
 *   1. Blocked addresses and domains are refused, including existing users.
 *      The verified deployment administrator remains able to manage policy.
 *   2. A stored google_sub match signs in as that user. sub is Google's stable
 *      account id and is the only identifier safe to match on unconditionally.
 *   3. Otherwise a VERIFIED email matching an existing account links to it.
 *      Matching an UNVERIFIED email would be an account takeover: anyone can
 *      put any address on a Google account, so an attacker could claim a
 *      colleague's account simply by naming their address.
 *   4. Otherwise a new account is created only if its verified email or domain
 *      is on the allow list. An empty list means no auto-provisioning at all,
 *      which is the shipped default — an internal workspace must not let an
 *      arbitrary Google account self-register.
 *   5. Otherwise sign-in is refused.
 *
 * @param identity Verified claims from Google.
 * @param config SSO configuration from storage.
 * @param envDomains Extra allowed domains from the environment.
 * @param lookups Account lookups.
 * @return What the caller should do.
 */
export async function resolveGoogleAccount(
  identity: GoogleIdentity,
  config: SsoConfig,
  envDomains: string,
  lookups: AccountLookups,
  adminEmail?: string,
): Promise<AccountResolution> {
  if (identity.emailVerified && isBlockedIdentity(identity, config, adminEmail))
    return { kind: 'rejected', reason: 'blocked' };
  const existingBySub = await lookups.byGoogleSub(identity.sub);
  if (existingBySub)
    return isBlockedIdentity(existingBySub, config, adminEmail)
      ? { kind: 'rejected', reason: 'blocked' }
      : { kind: 'existing', user: existingBySub, link: false };

  if (!identity.email || !identity.emailVerified) {
    return { kind: 'rejected', reason: 'no_verified_email' };
  }

  const existingByEmail = await lookups.byEmail(identity.email);
  if (existingByEmail) return { kind: 'existing', user: existingByEmail, link: true };

  const allowed = allowedDomains(config, envDomains);
  const emailAllowed = config.allowedEmails.includes(identity.email.trim().toLowerCase());
  if (allowed.length === 0 && config.allowedEmails.length === 0)
    return { kind: 'rejected', reason: 'not_provisioned' };

  // Prefer the Workspace domain claim when Google supplies one: it is asserted
  // by Google about the account, whereas the email domain is merely the text
  // after the '@'.
  const domain = identity.hd ?? identity.email.split('@')[1]?.toLowerCase() ?? '';
  if (!emailAllowed && (!domain || !allowed.includes(domain))) {
    return { kind: 'rejected', reason: 'domain_not_allowed' };
  }

  return { kind: 'provision', username: await pickUsername(identity, lookups) };
}

/** Merges the stored allow list with the environment's, normalized. */
function allowedDomains(config: SsoConfig, envDomains: string): string[] {
  const out = new Set<string>();
  for (const d of config.allowedDomains ?? []) {
    const t = d.trim().toLowerCase();
    if (t) out.add(t);
  }
  for (const d of (envDomains ?? '').split(',')) {
    const t = d.trim().toLowerCase();
    if (t) out.add(t);
  }
  return [...out];
}

/** Username reserved for the single default admin. */
const RESERVED_USERNAME = 'admin';

/**
 * Picks a free username for a newly provisioned account.
 *
 * Derived from the email local part, then suffixed until it is free. Keep
 * 'admin' reserved for the deployment administrator. Actual privileges are
 * checked against the verified email, independently of the editable username.
 *
 * @param identity Verified claims from Google.
 * @param lookups Account lookups.
 * @return An unused username.
 */
async function pickUsername(identity: GoogleIdentity, lookups: AccountLookups): Promise<string> {
  const base =
    (identity.email.split('@')[0] ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 24) || 'user';

  const seed = base === RESERVED_USERNAME ? `${base}1` : base;
  if (!(await lookups.usernameTaken(seed))) return seed;

  for (let i = 2; i < 1000; i++) {
    const candidate = `${seed}${i}`;
    if (!(await lookups.usernameTaken(candidate))) return candidate;
  }
  // Practically unreachable; a random suffix still beats failing the sign-in.
  return `${seed}-${randomToken(4)}`;
}
