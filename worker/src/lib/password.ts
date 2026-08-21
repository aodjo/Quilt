/**
 * Password hashing and generation.
 *
 * bcryptjs is kept rather than switching to a WebCrypto KDF, because every
 * password hash carried over from the SQLite deployment is a bcrypt hash and
 * swapping the algorithm would force a reset on every existing account.
 *
 * bcrypt at cost 10 costs roughly 100ms of CPU per call. That fits the Workers
 * Paid budget (30s per request, raisable to 5 min) but would blow the free
 * tier's 10ms limit outright — this project is on Paid, and that is a
 * deployment requirement, not a preference.
 */
import bcrypt from 'bcryptjs';

/** bcrypt work factor. Matches the hashes written by the Express deployment. */
const BCRYPT_ROUNDS = 10;

/**
 * Minimum password length.
 *
 * Must stay in step with MIN_PASSWORD_LENGTH in client/src/lib/api.ts, which
 * the login and settings screens use for their local check. A smaller value
 * there only turns a clear inline message into a server error.
 */
export const MIN_PASSWORD_LENGTH = 8;

/** Alphabet for generated passwords; visually ambiguous glyphs are omitted. */
const GENERATED_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Length of a generated password. */
const GENERATED_LENGTH = 20;

/**
 * Hashes a plaintext password.
 *
 * @param plain Plaintext password.
 * @return bcrypt hash.
 */
export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/**
 * Verifies a plaintext password against a stored hash.
 *
 * Returns false for an account with no password at all — an SSO-only user must
 * not become loginable by posting an empty password.
 *
 * @param plain Plaintext candidate.
 * @param hash Stored bcrypt hash, or null for an SSO-only account.
 * @return True when the password matches.
 */
export async function verifyPassword(plain: string, hash: string | null): Promise<boolean> {
  if (!hash || !plain) return false;
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    // A malformed stored hash must read as "wrong password", never as an error
    // the caller might treat as a pass.
    return false;
  }
}

/**
 * Generates a random password.
 *
 * Used for the first-boot admin seed and for admin-initiated resets, so that
 * no fixed credential is ever shipped or reused.
 *
 * @return A random password of GENERATED_LENGTH characters.
 */
export function generatePassword(): string {
  const bytes = new Uint32Array(GENERATED_LENGTH);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const n of bytes) out += GENERATED_ALPHABET[n % GENERATED_ALPHABET.length];
  return out;
}
