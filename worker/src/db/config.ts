/**
 * Workspace configuration: AI provider keys, login branding, SSO settings.
 *
 * Two tables, both keyed: ai_provider_keys by provider, app_config by config
 * key. Reading one setting reads one row.
 */
import type { Bindings, LoginBranding, SsoConfig } from '../types';
import { parseJsonSafe, toInt } from './util';
import { GOOGLE_CREDENTIALS_KEY } from '../lib/google-credentials';
import { isGoogleConfigured } from '../lib/google-oauth';
import { normalizeAccessEntries } from '../lib/access-policy';

/** app_config key holding the login screen branding. */
const LOGIN_BRANDING_KEY = 'loginBranding';

/** app_config key holding the Google SSO settings. */
const SSO_KEY = 'sso';
const ADMIN_EMAIL_KEY = 'adminEmail';

/** Only onboarding can write this key. An explicit deployment setting takes precedence. */
export async function onboardingAdminEmail(db: D1Database): Promise<string | undefined> {
  const value = await getConfigValue(db, ADMIN_EMAIL_KEY);
  return typeof value === 'string' ? value : undefined;
}

/** Branding used when the operator has never set any. */
const DEFAULT_LOGIN_BRANDING: LoginBranding = Object.freeze({
  logo: '',
  title: 'Quilt',
  description: '',
});

/** SSO is off until it is explicitly turned on. */
const DEFAULT_SSO_CONFIG: SsoConfig = Object.freeze({
  enabled: false,
  allowedDomains: [],
  allowedEmails: [],
  blockedEmails: [],
  blockedDomains: [],
});

/** One configured AI provider. */
export interface AiProviderKey {
  provider: string;
  key: string;
  updatedAt: number;
}

/**
 * Reads one provider's API key.
 *
 * @param db D1 binding.
 * @param provider Provider name.
 * @return The key, or null when the provider is not configured.
 */
export async function getAiKey(db: D1Database, provider: string): Promise<string | null> {
  if (!provider) return null;
  const row = await db
    .prepare('SELECT api_key FROM "ai_provider_keys" WHERE provider = ?')
    .bind(provider.toLowerCase())
    .first<{ api_key: string }>();
  const key = row?.api_key ?? '';
  return key ? key : null;
}

/**
 * Lists every configured provider.
 *
 * Returns the raw keys because the admin screen masks them for display; nothing
 * else may return them to a client.
 *
 * @param db D1 binding.
 * @return Configured providers, alphabetically.
 */
export async function listAiProviders(db: D1Database): Promise<AiProviderKey[]> {
  const { results } = await db
    .prepare('SELECT provider, api_key, updated_at FROM "ai_provider_keys" ORDER BY provider ASC')
    .all<{ provider: string; api_key: string; updated_at: number }>();
  return results.map((row) => ({
    provider: row.provider,
    key: row.api_key ?? '',
    updatedAt: toInt(row.updated_at, 0),
  }));
}

/**
 * Stores one provider's API key.
 *
 * @param db D1 binding.
 * @param provider Provider name.
 * @param key API key.
 * @return Nothing.
 */
export async function setAiKey(db: D1Database, provider: string, key: string): Promise<void> {
  await db
    .prepare(
      `
      INSERT INTO "ai_provider_keys"(provider, api_key, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        api_key = excluded.api_key,
        updated_at = excluded.updated_at
    `,
    )
    .bind(provider.toLowerCase(), key, Date.now())
    .run();
}

/**
 * Removes one provider's API key.
 *
 * @param db D1 binding.
 * @param provider Provider name.
 * @return Nothing.
 */
export async function deleteAiKey(db: D1Database, provider: string): Promise<void> {
  await db
    .prepare('DELETE FROM "ai_provider_keys" WHERE provider = ?')
    .bind(provider.toLowerCase())
    .run();
}

/**
 * Reads one app_config value.
 *
 * @param db D1 binding.
 * @param key Config key.
 * @return Parsed JSON value, or null.
 */
async function getConfigValue(db: D1Database, key: string): Promise<unknown> {
  const row = await db
    .prepare('SELECT value_json FROM app_config WHERE config_key = ?')
    .bind(key)
    .first<{ value_json: string }>();
  if (!row) return null;
  return parseJsonSafe<unknown>(row.value_json, null);
}

/**
 * Writes one app_config value.
 *
 * @param db D1 binding.
 * @param key Config key.
 * @param value JSON-serializable value.
 * @return Nothing.
 */
async function setConfigValue(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare(
      `
      INSERT INTO app_config(config_key, value_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(config_key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `,
    )
    .bind(key, JSON.stringify(value), Date.now())
    .run();
}

/**
 * Reads the login screen branding, with defaults filled in.
 *
 * Unlike the Express version this never writes back while reading: the login
 * branding endpoint is reachable before sign-in, and an unauthenticated GET
 * that rewrites a row is a write amplification the migration does not need.
 * Sanitising the values is the admin write path's job.
 *
 * @param db D1 binding.
 * @return Branding, never null.
 */
export async function getLoginBranding(db: D1Database): Promise<LoginBranding> {
  const raw = await getConfigValue(db, LOGIN_BRANDING_KEY);
  const value = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  return {
    logo: typeof value.logo === 'string' ? value.logo : DEFAULT_LOGIN_BRANDING.logo,
    title:
      typeof value.title === 'string' && value.title ? value.title : DEFAULT_LOGIN_BRANDING.title,
    description:
      typeof value.description === 'string'
        ? value.description
        : DEFAULT_LOGIN_BRANDING.description,
  };
}

/**
 * Stores the login screen branding.
 *
 * @param db D1 binding.
 * @param branding Already-sanitised branding.
 * @return Nothing.
 */
export async function setLoginBranding(db: D1Database, branding: LoginBranding): Promise<void> {
  await setConfigValue(db, LOGIN_BRANDING_KEY, branding);
}

/**
 * Workers have no startup hook. Seed the first invitation and SSO setting in
 * one D1 transaction when login is first requested. Recheck both conditions
 * inside the batch so concurrent requests cannot reset an existing workspace.
 * The invitation grants no permissions until Google verifies the address.
 */
export async function getLoginSsoConfig(env: Bindings): Promise<SsoConfig> {
  const db = env.DB;
  const raw = await getConfigValue(db, SSO_KEY);
  if (raw !== null || !env.ADMIN_EMAIL?.trim() || !isGoogleConfigured(env))
    return parseSsoConfig(raw, env.SSO_ALLOWED_DOMAINS);

  await initializeLogin(env, env.ADMIN_EMAIL);
  return getSsoConfig(db, env.SSO_ALLOWED_DOMAINS);
}

// The status check and the atomic insert must agree even when two browsers submit together.
const FIRST_LOGIN = `NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM app_config WHERE config_key IN (?,?,?))`;
const LOGIN_KEYS = [SSO_KEY, GOOGLE_CREDENTIALS_KEY, ADMIN_EMAIL_KEY];

export async function needsLoginSetup(env: Bindings) {
  if (env.ADMIN_EMAIL?.trim() && isGoogleConfigured(env)) return false;
  return Boolean(await env.DB.prepare(`SELECT 1 WHERE ${FIRST_LOGIN}`).bind(...LOGIN_KEYS).first());
}

export async function initializeLogin(
  env: Bindings, adminEmail: string, sealed?: string, passwordHash?: string,
) {
  const db = env.DB;
  const [email] = normalizeAccessEntries([adminEmail], 'email');
  if (!email) return false;
  const id = `u_${crypto.randomUUID()}`;
  const now = Date.now();
  const [invitation] = await db.batch([
    db.prepare(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at)
      SELECT ?,?,'Administrator',?,?,?,?
      WHERE ${FIRST_LOGIN}`)
      .bind(id, 'admin', email, passwordHash ? 1 : 0, now, now, ...LOGIN_KEYS),
    // A deployment-managed address must not silently survive removal of the override.
    ...(!env.ADMIN_EMAIL?.trim() ? [
      db.prepare(`INSERT INTO app_config(config_key,value_json,updated_at)
        SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?)`)
        .bind(ADMIN_EMAIL_KEY, JSON.stringify(email), now, id),
    ] : []),
    db.prepare(`INSERT INTO app_config(config_key,value_json,updated_at)
      SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?)`)
      .bind(SSO_KEY, JSON.stringify({ enabled: !passwordHash, mode: passwordHash ? 'local' : 'google' }), now, id),
    ...(passwordHash ? [
      db.prepare(`INSERT INTO local_passwords(user_id,password_hash,temporary)
        SELECT id,?,0 FROM users WHERE id=?`).bind(passwordHash, id),
    ] : []),
    ...(sealed ? [
      db.prepare(`INSERT INTO app_config(config_key,value_json,updated_at)
        SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id=?)`)
        .bind(GOOGLE_CREDENTIALS_KEY, sealed, now, id),
    ] : []),
  ]);
  return invitation?.meta.changes === 1;
}

/**
 * Reads the Google SSO configuration, with defaults filled in.
 *
 * Defaults to disabled with no allowed domains: an internal tool must never
 * let an arbitrary Google account provision itself an account just because a
 * config row is missing or corrupt.
 *
 * @param db D1 binding.
 * @return SSO config, never null.
 */
export async function getSsoConfig(db: D1Database, envDomains = ''): Promise<SsoConfig> {
  return parseSsoConfig(await getConfigValue(db, SSO_KEY), envDomains);
}

function parseSsoConfig(raw: unknown, envDomains = ''): SsoConfig {
  const value = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;
  const list = (
    key: 'allowedDomains' | 'allowedEmails' | 'blockedDomains' | 'blockedEmails',
  ): string[] =>
    Array.isArray(value[key])
      ? (value[key] as unknown[])
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
          .map((entry) => entry.trim().toLowerCase())
      : [...DEFAULT_SSO_CONFIG[key]];
  const domains = list('allowedDomains');
  // Import environment defaults until an administrator first saves the lists.
  // Subsequent edits in /admin can remove those defaults as well.
  if (value.accessListsManaged !== true)
    domains.push(
      ...envDomains
        .split(',')
        .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean),
    );
  return {
    ...(value.mode === 'local' ? { mode: 'local' as const } : {}),
    enabled: value.mode !== 'local' && value.enabled === true,
    allowedDomains: [...new Set(domains)],
    allowedEmails: list('allowedEmails'),
    blockedEmails: list('blockedEmails'),
    blockedDomains: list('blockedDomains'),
  };
}

/**
 * Stores the Google SSO configuration.
 *
 * @param db D1 binding.
 * @param config SSO settings.
 * @return Nothing.
 */
export async function setSsoConfig(
  db: D1Database, config: SsoConfig, sealed?: string | null, extra: D1PreparedStatement[] = [],
): Promise<void> {
  const policy = {
    mode: config.mode ?? 'google',
    enabled: config.mode !== 'local' && config.enabled === true,
    allowedDomains: normalizeAccessEntries(config.allowedDomains, 'domain'),
    allowedEmails: normalizeAccessEntries(config.allowedEmails, 'email'),
    blockedEmails: normalizeAccessEntries(config.blockedEmails, 'email'),
    blockedDomains: normalizeAccessEntries(config.blockedDomains, 'domain'),
    accessListsManaged: true,
  };
  if (sealed === undefined && !extra.length) return setConfigValue(db, SSO_KEY, policy);
  const upsert = (key: string, json: string) => db.prepare(
    `INSERT INTO app_config(config_key,value_json,updated_at) VALUES (?,?,?)
     ON CONFLICT(config_key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
  ).bind(key, json, Date.now());
  await db.batch([
    upsert(SSO_KEY, JSON.stringify(policy)),
    ...extra,
    ...(sealed === undefined ? [] : [sealed === null
      ? db.prepare('DELETE FROM app_config WHERE config_key=?').bind(GOOGLE_CREDENTIALS_KEY)
      : upsert(GOOGLE_CREDENTIALS_KEY, sealed)]),
  ]);
}
