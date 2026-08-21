/**
 * The key hierarchy.
 *
 *   password ──PBKDF2──▶ master key
 *                            │  wraps
 *              ┌─────────────┴─────────────┐
 *              ▼                           ▼
 *         vault key                  (recovery key)
 *              │  wraps                    │ also wraps
 *      ┌───────┴────────┐                  │
 *      ▼                ▼                  ▼
 *  page keys      private key         vault key
 *      │           (sharing)
 *      ▼
 *  title, content, comments
 *
 * The master key never leaves the device and is never stored. The server only
 * ever holds wrapped blobs, which is the entire basis of the claim that it
 * cannot read anything.
 *
 * Why the vault key sits in the middle rather than encrypting pages with the
 * master key directly: changing a password then means re-wrapping ONE key
 * instead of re-encrypting every page, and the search index — derived from the
 * vault key — survives a password change untouched.
 */
import { seal, open, toBase64, fromBase64, utf8 } from './envelope';
import type { Bytes } from './envelope';

/**
 * PBKDF2 iterations.
 *
 * 600,000 is the OWASP floor for PBKDF2-HMAC-SHA256 at the time of writing.
 * It is stored per-user alongside the salt so it can be raised later without
 * locking out accounts created under the old value.
 */
export const KDF_ITERATIONS = 600_000;

/** Salt length. 128 bits is well past the point where collisions matter. */
const SALT_BYTES = 16;

/** Everything symmetric here is AES-256. */
const AES_BITS = 256;

/** Key material the server stores for one account. All values are opaque to it. */
export interface StoredKeyMaterial {
  /** Base64 PBKDF2 salt. */
  kdfSalt: string;
  /** Iteration count this account's wrapper was created with. */
  kdfIterations: number;
  /** Vault key, wrapped by the master key. */
  wrappedVaultKey: string;
  /** ECDH private key (PKCS#8), wrapped by the vault key. */
  wrappedPrivateKey: string;
  /** ECDH public key (SPKI), base64. Not secret — others need it to share. */
  publicKey: string;
  /**
   * Vault key wrapped by the recovery key.
   *
   * Null when the user declined a recovery key, in which case forgetting the
   * password destroys the notes. There is no third copy and no admin path.
   */
  recoveryWrappedVaultKey: string | null;
}

/** An unlocked session's keys. Held in memory only, never persisted. */
export interface UnlockedVault {
  vaultKey: CryptoKey;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

// ── Derivation ──

/**
 * Stretches a password into the master key.
 *
 * @param password The user's password.
 * @param salt Per-account salt.
 * @param iterations Iteration count for this account.
 * @return A non-extractable AES-GCM key used only to wrap and unwrap.
 */
async function deriveMasterKey(
  password: string,
  salt: Bytes,
  iterations: number,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: AES_BITS },
    // Not extractable: nothing in the app has any reason to read the master
    // key's bytes, and marking it so means a bug cannot exfiltrate it.
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Generates a fresh random AES-256 key. Extractable, because it gets wrapped. */
async function generateAesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: AES_BITS }, true, [
    'encrypt',
    'decrypt',
  ]);
}

/** Wraps a symmetric key under another. */
async function wrapKey(wrappingKey: CryptoKey, key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return toBase64(await seal(wrappingKey, raw));
}

/** Unwraps a symmetric key. Throws when the wrapping key is wrong. */
async function unwrapKey(wrappingKey: CryptoKey, wrapped: string): Promise<CryptoKey> {
  const raw = await open(wrappingKey, fromBase64(wrapped));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: AES_BITS }, true, [
    'encrypt',
    'decrypt',
  ]);
}

// ── Account lifecycle ──

/**
 * Creates the key material for a brand new account.
 *
 * Runs entirely on the device. The caller sends the returned StoredKeyMaterial
 * to the server and keeps the UnlockedVault in memory; the recovery key is
 * shown to the user once and never stored anywhere.
 *
 * @param password The user's chosen password.
 * @return Material to persist, the unlocked keys, and the recovery key to show.
 */
export async function createVault(password: string): Promise<{
  stored: StoredKeyMaterial;
  vault: UnlockedVault;
  recoveryKey: string;
}> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const masterKey = await deriveMasterKey(password, salt, KDF_ITERATIONS);

  const vaultKey = await generateAesKey();

  // P-256 rather than X25519: WebCrypto support for X25519 is still uneven
  // across browsers, and a sharing feature that fails on some of them is worse
  // than a slightly larger curve.
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
    'deriveBits',
  ])) as CryptoKeyPair;

  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));

  const recoveryKey = generateRecoveryKey();
  const recoveryWrapper = await deriveRecoveryWrapper(recoveryKey, salt);

  return {
    stored: {
      kdfSalt: toBase64(salt),
      kdfIterations: KDF_ITERATIONS,
      wrappedVaultKey: await wrapKey(masterKey, vaultKey),
      wrappedPrivateKey: toBase64(await seal(vaultKey, pkcs8)),
      publicKey: toBase64(spki),
      recoveryWrappedVaultKey: await wrapKey(recoveryWrapper, vaultKey),
    },
    vault: { vaultKey, privateKey: pair.privateKey, publicKey: pair.publicKey },
    recoveryKey,
  };
}

/**
 * Unlocks a vault with the password.
 *
 * A wrong password surfaces as a thrown error from the AES-GCM tag check, not
 * as a server response — which is why the server cannot tell a correct password
 * from an incorrect one, and cannot be asked to.
 *
 * @param password The user's password.
 * @param stored Key material from the server.
 * @return The unlocked keys.
 */
export async function unlockVault(
  password: string,
  stored: StoredKeyMaterial,
): Promise<UnlockedVault> {
  const salt = fromBase64(stored.kdfSalt);
  const masterKey = await deriveMasterKey(password, salt, stored.kdfIterations);
  const vaultKey = await unwrapKey(masterKey, stored.wrappedVaultKey);
  return importPrivateKey(vaultKey, stored);
}

/**
 * Unlocks a vault with the recovery key instead of the password.
 *
 * @param recoveryKey The recovery key shown at signup.
 * @param stored Key material from the server.
 * @return The unlocked keys.
 */
export async function unlockWithRecoveryKey(
  recoveryKey: string,
  stored: StoredKeyMaterial,
): Promise<UnlockedVault> {
  if (!stored.recoveryWrappedVaultKey) {
    throw new Error('crypto: this account has no recovery key');
  }
  const salt = fromBase64(stored.kdfSalt);
  const wrapper = await deriveRecoveryWrapper(recoveryKey, salt);
  const vaultKey = await unwrapKey(wrapper, stored.recoveryWrappedVaultKey);
  return importPrivateKey(vaultKey, stored);
}

/** Shared tail of both unlock paths. */
async function importPrivateKey(
  vaultKey: CryptoKey,
  stored: StoredKeyMaterial,
): Promise<UnlockedVault> {
  const pkcs8 = await open(vaultKey, fromBase64(stored.wrappedPrivateKey));
  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey', 'deriveBits'],
  );
  const publicKey = await crypto.subtle.importKey(
    'spki',
    fromBase64(stored.publicKey),
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    [],
  );
  return { vaultKey, privateKey, publicKey };
}

/**
 * Re-wraps the vault key under a new password.
 *
 * Only the wrapper changes. Pages are not re-encrypted and the search index is
 * not rebuilt, because both hang off the vault key, which is unchanged.
 *
 * @param newPassword The new password.
 * @param vault The already-unlocked vault.
 * @param stored Existing key material.
 * @return Key material to persist, with a fresh salt.
 */
export async function rewrapForNewPassword(
  newPassword: string,
  vault: UnlockedVault,
  stored: StoredKeyMaterial,
): Promise<StoredKeyMaterial> {
  // A new salt on every password change, so the same password chosen twice
  // never produces the same wrapper.
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const masterKey = await deriveMasterKey(newPassword, salt, KDF_ITERATIONS);

  return {
    ...stored,
    kdfSalt: toBase64(salt),
    kdfIterations: KDF_ITERATIONS,
    wrappedVaultKey: await wrapKey(masterKey, vault.vaultKey),
  };
}

// ── Recovery keys ──

/**
 * Alphabet for recovery keys.
 *
 * Crockford base32 without I, L, O and U: no glyph pairs a person can confuse
 * when copying by hand, and no accidental words.
 */
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Groups of 4, five of them: 20 characters, 100 bits of entropy. */
const RECOVERY_GROUPS = 5;
const RECOVERY_GROUP_LEN = 4;

/** Generates a recovery key, formatted for a human to write down. */
export function generateRecoveryKey(): string {
  const total = RECOVERY_GROUPS * RECOVERY_GROUP_LEN;
  const bytes = crypto.getRandomValues(new Uint32Array(total));
  const chars: string[] = [];
  for (let i = 0; i < total; i++) {
    chars.push(RECOVERY_ALPHABET[(bytes[i] as number) % RECOVERY_ALPHABET.length] as string);
  }
  const groups: string[] = [];
  for (let i = 0; i < RECOVERY_GROUPS; i++) {
    groups.push(chars.slice(i * RECOVERY_GROUP_LEN, (i + 1) * RECOVERY_GROUP_LEN).join(''));
  }
  return groups.join('-');
}

/**
 * Canonicalises a typed recovery key.
 *
 * Strips separators and whitespace, uppercases, and folds the character pairs
 * the alphabet deliberately excludes — someone copying by hand will write O for
 * 0 and I for 1, and rejecting that would be a usability failure dressed up as
 * rigour.
 */
export function normalizeRecoveryKey(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/U/g, 'V');
}

/**
 * Derives the AES key a recovery key wraps the vault key with.
 *
 * Uses PBKDF2 like the password path. A 100-bit random key does not need
 * stretching for its own sake, but running both paths through the same KDF
 * means one code path to get right instead of two.
 *
 * Normalisation happens HERE rather than at the call sites. It used to be
 * applied on unlock but not on create, so the wrapper was derived from the
 * dashed form and re-derived from the undashed one — a recovery key that could
 * never open the vault it was issued for. Owning the canonical form inside the
 * derivation makes those two paths incapable of disagreeing.
 */
async function deriveRecoveryWrapper(recoveryKey: string, salt: Bytes): Promise<CryptoKey> {
  const canonical = normalizeRecoveryKey(recoveryKey);
  const material = await crypto.subtle.importKey('raw', utf8(canonical), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    // Domain-separated from the password wrapper so the two can never collide.
    { name: 'PBKDF2', salt: concat(utf8('quilt-recovery-v1'), salt), iterations: KDF_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: AES_BITS },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Concatenates byte arrays. */
function concat(a: Bytes, b: Bytes): Bytes {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
