/**
 * The wire format for every encrypted value in Quilt.
 *
 * One layout, used for content, wrapped keys and anything else that gets
 * stored: a version byte, the AES-GCM nonce, then ciphertext with its tag.
 *
 *   [0]      version
 *   [1..13)  96-bit nonce
 *   [13..]   ciphertext || 128-bit tag
 *
 * The version byte is what makes the scheme changeable later. Without it a
 * future algorithm change cannot tell old bytes from new ones, and the only
 * ways out are guessing or a flag day.
 */

/**
 * Byte arrays backed by a plain ArrayBuffer.
 *
 * WebCrypto's BufferSource excludes SharedArrayBuffer-backed views, and TypeScript
 * now tracks that distinction. Nothing here ever produces a shared buffer, so the
 * alias states the fact once instead of every call site fighting it.
 */
export type Bytes = Uint8Array<ArrayBuffer>;

/** Current envelope version: AES-256-GCM with a 96-bit nonce. */
export const ENVELOPE_V1 = 1;

/** AES-GCM nonce length in bytes. 96 bits is the size GCM is defined for. */
const NONCE_BYTES = 12;

/**
 * Encrypts bytes under an AES-GCM key.
 *
 * A fresh random nonce every time. Reusing a nonce with the same key breaks
 * GCM catastrophically — it leaks the XOR of the plaintexts and the
 * authentication key — so the nonce is never derived from or reused across
 * messages.
 *
 * @param key AES-GCM key.
 * @param plaintext Bytes to encrypt.
 * @param aad Optional additional authenticated data, bound to the ciphertext
 *   but not encrypted. Use it to pin a ciphertext to its context.
 * @return The envelope bytes.
 */
export async function seal(
  key: CryptoKey,
  plaintext: Bytes,
  aad?: Bytes,
): Promise<Bytes> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const params: AesGcmParams = { name: 'AES-GCM', iv: nonce };
  if (aad) params.additionalData = aad;

  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(params, key, plaintext));

  const out = new Uint8Array(1 + NONCE_BYTES + ciphertext.length);
  out[0] = ENVELOPE_V1;
  out.set(nonce, 1);
  out.set(ciphertext, 1 + NONCE_BYTES);
  return out;
}

/**
 * Decrypts an envelope.
 *
 * Throws on a wrong key, a truncated envelope, a tampered ciphertext or an
 * unknown version. It never returns a partial or unauthenticated result —
 * silently degrading here would hand the caller attacker-controlled bytes
 * while looking like success.
 *
 * @param key AES-GCM key.
 * @param envelope Bytes produced by seal().
 * @param aad The same additional data passed to seal(), if any.
 * @return The plaintext bytes.
 */
export async function open(
  key: CryptoKey,
  envelope: Bytes,
  aad?: Bytes,
): Promise<Bytes> {
  if (envelope.length <= 1 + NONCE_BYTES) {
    throw new Error('crypto: envelope is truncated');
  }
  if (envelope[0] !== ENVELOPE_V1) {
    throw new Error(`crypto: unsupported envelope version ${envelope[0]}`);
  }

  const nonce = envelope.subarray(1, 1 + NONCE_BYTES);
  const ciphertext = envelope.subarray(1 + NONCE_BYTES);
  const params: AesGcmParams = { name: 'AES-GCM', iv: nonce };
  if (aad) params.additionalData = aad;

  try {
    return new Uint8Array(await crypto.subtle.decrypt(params, key, ciphertext));
  } catch {
    // WebCrypto reports every failure the same way on purpose; distinguishing
    // "wrong key" from "tampered" here would leak which one it was.
    throw new Error('crypto: decryption failed');
  }
}

// ── Encoding ──

/**
 * Base64 for storage and transport.
 *
 * Standard base64 rather than base64url: these values live in JSON bodies and
 * D1 TEXT columns, never in a URL.
 */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] as number);
  return btoa(binary);
}

/** Inverse of toBase64. Throws on input that is not valid base64. */
export function fromBase64(text: string): Bytes {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const encoder = new TextEncoder();

/** UTF-8 encode. TextEncoder allocates a plain ArrayBuffer, never a shared one. */
export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes;
}

/** UTF-8 decode. Throws on malformed sequences rather than substituting. */
export function fromUtf8(bytes: Bytes): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Convenience: encrypt a string, return base64. */
export async function sealText(key: CryptoKey, text: string, aad?: Bytes): Promise<string> {
  return toBase64(await seal(key, utf8(text), aad));
}

/** Convenience: decrypt base64, return a string. */
export async function openText(key: CryptoKey, envelope: string, aad?: Bytes): Promise<string> {
  return fromUtf8(await open(key, fromBase64(envelope), aad));
}
