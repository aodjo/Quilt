import type { Bindings } from '../types';
import { callbackUrl, isGoogleConfigured } from './google-oauth';

export const GOOGLE_CREDENTIALS_KEY = 'googleOAuth';
const utf8 = new TextEncoder();
const asBase64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const bytes = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

interface SavedClient {
  clientId: string;
  iv: string;
  encryptedSecret: string;
}

// Derive a purpose-specific key. The deployment secret must stay outside the database.
async function encryptionKey(env: Bindings) {
  if (!env.SESSION_SECRET) throw new Error('Missing deployment secret');
  const material = await crypto.subtle.importKey(
    'raw', utf8.encode(env.SESSION_SECRET), 'HKDF', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8.encode('Quilt'), info: utf8.encode('googleOAuth:v1') },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function sealGoogleClient(env: Bindings, input: unknown): Promise<string | null> {
  const value = input as { clientId?: unknown; clientSecret?: unknown } | null;
  const clientId = typeof value?.clientId === 'string' ? value.clientId.trim() : '';
  const secret = typeof value?.clientSecret === 'string' ? value.clientSecret.trim() : '';
  if (!/^[a-zA-Z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(clientId) ||
      !/^[!-~]{8,1024}$/.test(secret)) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(clientId) },
    await encryptionKey(env), utf8.encode(secret),
  );
  return JSON.stringify({ clientId, iv: asBase64(iv), encryptedSecret: asBase64(new Uint8Array(encrypted)) });
}

export async function googleClient(env: Bindings) {
  const row = await env.DB.prepare('SELECT value_json FROM app_config WHERE config_key=?')
    .bind(GOOGLE_CREDENTIALS_KEY).first<{ value_json: string }>();
  if (!row) return { bindings: env, source: isGoogleConfigured(env) ? 'environment' : 'none' };
  try {
    const saved: SavedClient = JSON.parse(row.value_json);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes(saved.iv), additionalData: utf8.encode(saved.clientId) },
      await encryptionKey(env), bytes(saved.encryptedSecret),
    );
    return {
      bindings: { ...env, GOOGLE_CLIENT_ID: saved.clientId, GOOGLE_CLIENT_SECRET: new TextDecoder().decode(decrypted) },
      source: 'admin',
    };
  } catch {
    // A changed deployment key must not silently switch the OAuth application.
    return { bindings: { ...env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined }, source: 'unreadable' };
  }
}

export async function googleClientSummary(env: Bindings, url: string) {
  const { bindings, source } = await googleClient(env);
  return {
    source, clientId: bindings.GOOGLE_CLIENT_ID ?? '',
    callbackUrl: callbackUrl(env, url), hasEnvironment: isGoogleConfigured(env),
  };
}

export async function needsLoginSetup(env: Bindings) {
  if ((env.SETUP_TOKEN?.length ?? 0) < 32 || (env.ADMIN_EMAIL?.trim() && isGoogleConfigured(env))) return false;
  return !await env.DB.prepare(
    "SELECT 1 WHERE EXISTS (SELECT 1 FROM users) OR EXISTS (SELECT 1 FROM app_config WHERE config_key IN ('sso','adminEmail',?))",
  ).bind(GOOGLE_CREDENTIALS_KEY).first();
}
