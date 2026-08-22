/**
 * The key hierarchy.
 *
 *   passkey PRF ─┐
 *   Drive file ──┼──HKDF──▶ wrapping key ──wraps──▶ vault key
 *   recovery key ┘                                      │  wraps
 *                                              ┌────────┴────────┐
 *                                              ▼                 ▼
 *                                          page keys        private key
 *                                              │             (sharing)
 *                                              ▼
 *                                    title, content, comments
 *
 * The vault key is generated once, on the device, and never changes. Every
 * unlock method is a separate wrapper around that same key, so adding a passkey
 * or losing a phone changes which doors exist without touching what is behind
 * them. The server only ever holds wrapped blobs, which is the entire basis of
 * the claim that it cannot read anything.
 *
 * There is no password in this diagram and there is not meant to be. Sign-in is
 * Google-only, so a password would be a second secret invented purely to hold a
 * key — worse for the user than a passkey and worse for security than a random
 * file, since people choose passwords a GPU can guess.
 *
 * Why the vault key sits in the middle rather than encrypting pages directly:
 * revoking one unlock method then means deleting ONE row instead of
 * re-encrypting every page, and the search index — derived from the vault key —
 * survives it untouched.
 */
import { seal, open, toBase64, fromBase64, utf8 } from './envelope';
import type { Bytes } from './envelope';
import { unwrapVaultKey, wrapVaultKey } from './wrappers';
import type { WrapperMethod } from './wrappers';

/**
 * PBKDF2 iterations for the recovery-key path.
 *
 * 600,000 is the OWASP floor for PBKDF2-HMAC-SHA256 at the time of writing. A
 * 100-bit random key does not need stretching for its own sake — the cost is
 * paid so a recovery key written down and later partially guessed is still not
 * worth attacking.
 */
export const KDF_ITERATIONS = 600_000;

/** Salt length. 128 bits is well past the point where collisions matter. */
const SALT_BYTES = 16;

/** Everything symmetric here is AES-256. */
const AES_BITS = 256;

/**
 * Key material the server stores for one account, outside the wrappers.
 *
 * All of it is either sealed or public. Notably absent: anything derived from a
 * secret the server could also derive.
 */
export interface StoredKeyMaterial {
  /** ECDH private key (PKCS#8), wrapped by the vault key. */
  wrappedPrivateKey: string;
  /** ECDH public key (SPKI), base64. Not secret — others need it to share. */
  publicKey: string;
}

/** An unlocked session's keys. Held in memory only, never persisted. */
export interface UnlockedVault {
  vaultKey: CryptoKey;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

/** Generates a fresh random AES-256 key. Extractable, because it gets wrapped. */
async function generateAesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: AES_BITS }, true, [
    'encrypt',
    'decrypt',
  ]);
}

// ── Account lifecycle ──

/**
 * Creates the key material for a brand new account.
 *
 * Runs entirely on the device and produces no wrappers: a vault with no unlock
 * method is useless, so the caller must immediately add at least one via
 * addUnlockMethod and refuse to proceed if that fails. Splitting it this way
 * keeps vault creation independent of which methods a given browser supports.
 *
 * @return Material to persist and the unlocked keys.
 */
export async function createVault(): Promise<{
  stored: StoredKeyMaterial;
  vault: UnlockedVault;
}> {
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

  return {
    stored: {
      wrappedPrivateKey: toBase64(await seal(vaultKey, pkcs8)),
      publicKey: toBase64(spki),
    },
    vault: { vaultKey, privateKey: pair.privateKey, publicKey: pair.publicKey },
  };
}

/**
 * Seals the vault key under a new unlock method.
 *
 * @param vault The already-unlocked vault.
 * @param secret Raw bytes from the method — a PRF output, a Drive file, or a
 *   recovery key run through deriveRecoverySecret.
 * @param method Which method produced them.
 * @return The wrapped key to store against a new wrapper row.
 */
export async function addUnlockMethod(
  vault: UnlockedVault,
  secret: Bytes,
  method: WrapperMethod,
): Promise<string> {
  return wrapVaultKey(vault.vaultKey, secret, method);
}

/**
 * Unlocks a vault with one method's secret.
 *
 * A wrong secret surfaces as a thrown error from the AES-GCM tag check, not as
 * a server response — which is why the server cannot tell a successful unlock
 * from a failed one, and cannot be asked to.
 *
 * @param secret Raw bytes from the unlock method.
 * @param method Which method produced them.
 * @param wrappedKey The wrapper row's wrapped vault key.
 * @param stored Key material from the server.
 * @return The unlocked keys.
 */
export async function unlockVault(
  secret: Bytes,
  method: WrapperMethod,
  wrappedKey: string,
  stored: StoredKeyMaterial,
): Promise<UnlockedVault> {
  const vaultKey = await unwrapVaultKey(wrappedKey, secret, method);
  return importPrivateKey(vaultKey, stored);
}

/** Shared tail of every unlock path. */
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
  const values = crypto.getRandomValues(new Uint32Array(total));
  const chars: string[] = [];
  for (let i = 0; i < total; i++) {
    chars.push(RECOVERY_ALPHABET[(values[i] as number) % RECOVERY_ALPHABET.length] as string);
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

/** Salt for a recovery wrapper. Stored in the wrapper's metadata, not secret. */
export function generateRecoverySalt(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
}

/**
 * Turns a typed recovery key into wrapper secret bytes.
 *
 * Normalisation happens HERE rather than at the call sites. It used to be
 * applied on unlock but not on create, so the wrapper was derived from the
 * dashed form and re-derived from the undashed one — a recovery key that could
 * never open the vault it was issued for. Owning the canonical form inside the
 * derivation makes those two paths incapable of disagreeing.
 *
 * @param recoveryKey The key as the user typed or was shown it.
 * @param salt Base64 salt from generateRecoverySalt, kept in wrapper metadata.
 * @return 32 secret bytes, to hand to addUnlockMethod or unlockVault.
 */
export async function deriveRecoverySecret(recoveryKey: string, salt: string): Promise<Bytes> {
  const canonical = normalizeRecoveryKey(recoveryKey);
  const material = await crypto.subtle.importKey('raw', utf8(canonical), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      // Domain-separated so the same salt reused elsewhere cannot collide.
      salt: concat(utf8('quilt-recovery-v1'), fromBase64(salt)),
      iterations: KDF_ITERATIONS,
      hash: 'SHA-256',
    },
    material,
    256,
  );
  return new Uint8Array(bits) as Bytes;
}

/** Concatenates byte arrays. */
function concat(a: Bytes, b: Bytes): Bytes {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
