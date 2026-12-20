/**
 * Per-page encryption.
 *
 * Each page carries its own key, wrapped by the vault key. That indirection is
 * what makes sharing possible without handing over the whole vault: to share
 * one page you re-wrap that page's key to the recipient's public key, and
 * nothing else becomes readable.
 */
import { seal, open, sealText, openText, toBase64, fromBase64, utf8 } from './envelope';
import type { Bytes } from './envelope';
import type { UnlockedVault } from './keys';

/** A page as the server stores it. Every field here is opaque to the server. */
export interface EncryptedPage {
  /** Page key, wrapped by the vault key. */
  wrappedKey: string;
  /** Title ciphertext. */
  title: string;
  /** Body ciphertext. */
  content: string;
}

/** A page as the app uses it. */
export interface PlainPage {
  title: string;
  content: string;
}

/** Generates a fresh page key. */
async function generatePageKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/**
 * Binds a ciphertext to the page it belongs to.
 *
 * Passed as AES-GCM additional data, so a ciphertext lifted from one page and
 * pasted into another fails to decrypt. Without it, a server that can write to
 * its own database could swap one user's note body onto another of their pages
 * and the client would render it as if nothing happened.
 */
function pageAad(pageId: string, field: 'title' | 'content'): Bytes {
  return utf8(`quilt-page-v1:${pageId}:${field}`);
}

/**
 * Encrypts a page under a newly generated key.
 *
 * @param vault The unlocked vault.
 * @param pageId The page's id, bound into the ciphertexts.
 * @param plain Title and body.
 * @return The encrypted page and its key, for indexing.
 */
export async function encryptNewPage(
  vault: UnlockedVault,
  pageId: string,
  plain: PlainPage,
): Promise<{ encrypted: EncryptedPage; pageKey: CryptoKey }> {
  const pageKey = await generatePageKey();
  return { encrypted: await encryptWithKey(vault, pageKey, pageId, plain), pageKey };
}

/**
 * Re-encrypts a page under its existing key.
 *
 * The key is reused deliberately: rotating it on every save would invalidate
 * every share of that page.
 *
 * @param vault The unlocked vault.
 * @param encrypted The page as stored, for its wrapped key.
 * @param pageId The page's id.
 * @param plain New title and body.
 * @return The re-encrypted page.
 */
export async function encryptExistingPage(
  vault: UnlockedVault,
  encrypted: EncryptedPage,
  pageId: string,
  plain: PlainPage,
): Promise<EncryptedPage> {
  const pageKey = await unwrapPageKey(vault, encrypted.wrappedKey);
  return encryptWithKey(vault, pageKey, pageId, plain);
}

/** Shared body of both encrypt paths. */
async function encryptWithKey(
  vault: UnlockedVault,
  pageKey: CryptoKey,
  pageId: string,
  plain: PlainPage,
): Promise<EncryptedPage> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pageKey));
  return {
    wrappedKey: toBase64(await seal(vault.vaultKey, raw)),
    title: await sealText(pageKey, plain.title, pageAad(pageId, 'title')),
    content: await sealText(pageKey, plain.content, pageAad(pageId, 'content')),
  };
}

/**
 * Decrypts a page.
 *
 * @param vault The unlocked vault.
 * @param encrypted The page as stored.
 * @param pageId The page's id, which must match what it was encrypted with.
 * @return Title and body.
 */
export async function decryptPage(
  vault: UnlockedVault,
  encrypted: EncryptedPage,
  pageId: string,
): Promise<PlainPage> {
  const pageKey = await unwrapPageKey(vault, encrypted.wrappedKey);
  return {
    title: await openText(pageKey, encrypted.title, pageAad(pageId, 'title')),
    content: await openText(pageKey, encrypted.content, pageAad(pageId, 'content')),
  };
}

/** Unwraps a page key with the vault key. */
async function unwrapPageKey(vault: UnlockedVault, wrappedKey: string): Promise<CryptoKey> {
  const raw = await open(vault.vaultKey, fromBase64(wrappedKey));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
}

// ── Sharing ──

/**
 * Re-wraps a page key for another user.
 *
 * ECDH against the recipient's public key produces a shared secret that only
 * the two of them can derive; the page key is wrapped under it. The server
 * relays the result without being able to open it.
 *
 * @param vault The sharer's unlocked vault.
 * @param encrypted The page being shared.
 * @param recipientPublicKey The recipient's ECDH public key, base64 SPKI.
 * @return The page key, wrapped for the recipient.
 */
export async function sharePageKey(
  vault: UnlockedVault,
  encrypted: EncryptedPage,
  recipientPublicKey: string,
): Promise<string> {
  const pageKey = await unwrapPageKey(vault, encrypted.wrappedKey);
  const shared = await deriveSharedKey(vault.privateKey, recipientPublicKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pageKey));
  return toBase64(await seal(shared, raw));
}

/**
 * Opens a page key that was shared with this user, and re-wraps it into their
 * own vault so later reads do not need the sharer's public key again.
 *
 * @param vault The recipient's unlocked vault.
 * @param wrappedForMe Output of sharePageKey.
 * @param sharerPublicKey The sharer's ECDH public key, base64 SPKI.
 * @return The page key wrapped by the recipient's vault key.
 */
export async function acceptSharedPageKey(
  vault: UnlockedVault,
  wrappedForMe: string,
  sharerPublicKey: string,
): Promise<string> {
  const shared = await deriveSharedKey(vault.privateKey, sharerPublicKey);
  const raw = await open(shared, fromBase64(wrappedForMe));
  return toBase64(await seal(vault.vaultKey, raw));
}

/** ECDH plus HKDF into an AES-GCM key. */
async function deriveSharedKey(privateKey: CryptoKey, peerPublicKey: string): Promise<CryptoKey> {
  const peer = await crypto.subtle.importKey(
    'spki',
    fromBase64(peerPublicKey),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  // ECDH output is not uniformly random, so it is run through HKDF rather than
  // used as key material directly.
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const hkdfInput = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      info: new TextEncoder().encode('quilt-share-v1'),
      salt: new Uint8Array(0),
    },
    hkdfInput,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
