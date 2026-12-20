/**
 * Unlock methods.
 *
 * The vault key is generated once and never changes. What varies is how many
 * different secrets can unwrap it — each wrapper below seals the same key under
 * a key-encrypting key derived a different way, so any one of them opens the
 * notes and losing one costs nothing but that route.
 *
 * Every KEK here is derived in the browser from something the server never
 * receives. That is the whole basis of the claim, and it is why there is no
 * "server-assisted" wrapper and must never be one: a wrapper the operator can
 * derive is a copy of the user's notes handed to the operator.
 */
import { seal, open, toBase64, fromBase64, utf8 } from './envelope';
import type { Bytes } from './envelope';

/** How a wrapper's key-encrypting key is obtained. */
export type WrapperMethod = 'passkey' | 'drive' | 'recovery-key';

/** One way into a vault, as the server stores it. */
export interface VaultWrapper {
  id: string;
  method: WrapperMethod;
  /** The vault key, sealed under this method's KEK. */
  wrappedKey: string;
  /** Everything needed to re-derive that KEK, and nothing secret. */
  metadata: Record<string, unknown>;
  label: string;
}

/**
 * Turns raw secret bytes into an AES-GCM key-encrypting key.
 *
 * HKDF rather than using the bytes directly: a PRF output and a random file are
 * both high-entropy but neither is guaranteed uniform, and the `info` string
 * keeps a secret used here from colliding with the same secret used anywhere
 * else.
 *
 * @param secret Raw bytes from the unlock method.
 * @param method Which method produced them, mixed into the derivation.
 * @return An AES-GCM key used only to wrap and unwrap the vault key.
 */
export async function deriveWrappingKey(secret: Bytes, method: WrapperMethod): Promise<CryptoKey> {
  const input = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      info: utf8(`quilt-vault-wrapper-v1:${method}`),
      salt: new Uint8Array(0),
    },
    input,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Seals the vault key under one method's secret.
 *
 * @param vaultKey The vault key to protect.
 * @param secret Raw bytes from the unlock method.
 * @param method Which method produced them.
 * @return Base64 wrapped key, to store against the wrapper row.
 */
export async function wrapVaultKey(
  vaultKey: CryptoKey,
  secret: Bytes,
  method: WrapperMethod,
): Promise<string> {
  const kek = await deriveWrappingKey(secret, method);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', vaultKey));
  return toBase64(await seal(kek, raw));
}

/**
 * Opens the vault key with one method's secret.
 *
 * Throws when the secret is wrong. That failure is local — the server is not
 * consulted and cannot tell whether an unlock succeeded.
 *
 * @param wrappedKey Base64 wrapped key from the wrapper row.
 * @param secret Raw bytes from the unlock method.
 * @param method Which method produced them.
 * @return The vault key.
 */
export async function unwrapVaultKey(
  wrappedKey: string,
  secret: Bytes,
  method: WrapperMethod,
): Promise<CryptoKey> {
  const kek = await deriveWrappingKey(secret, method);
  const raw = await open(kek, fromBase64(wrappedKey));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Generates the secret a Drive-backed wrapper stores in the user's app folder.
 *
 * A plain random key, not derived from anything: its only job is to exist in a
 * place the server cannot reach. Splitting the secret this way means neither
 * party alone can read a note — the server holds a blob it cannot open, and
 * Google holds a key with nothing to open.
 *
 * @return 32 random bytes.
 */
export function generateDriveSecret(): Bytes {
  return crypto.getRandomValues(new Uint8Array(32));
}
