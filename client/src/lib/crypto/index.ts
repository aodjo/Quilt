/**
 * Quilt's encryption layer.
 *
 * Everything the server stores about a note's content passes through here, and
 * nothing here ever sends a key anywhere. The rule the rest of the app has to
 * respect: plaintext exists only inside the browser, between a decrypt on load
 * and an encrypt on save.
 *
 * Read `keys.ts` first — the hierarchy there explains why the other modules are
 * shaped the way they are.
 */

export {
  createVault,
  addUnlockMethod,
  unlockVault,
  deriveRecoverySecret,
  generateRecoveryKey,
  generateRecoverySalt,
  normalizeRecoveryKey,
  KDF_ITERATIONS,
} from './keys';
export type { StoredKeyMaterial, UnlockedVault } from './keys';

export { deriveWrappingKey, wrapVaultKey, unwrapVaultKey, generateDriveSecret } from './wrappers';
export type { WrapperMethod, VaultWrapper } from './wrappers';

export { isPasskeySupported, registerPasskey, evaluatePrf } from './passkey';
export type { PasskeyMetadata } from './passkey';

export { provisionDriveSecret, fetchDriveSecret, requestDriveToken, findKeyFile } from './drive';
export type { DriveMetadata } from './drive';

export {
  encryptNewPage,
  encryptExistingPage,
  decryptPage,
  sharePageKey,
  acceptSharedPageKey,
} from './page';
export type { EncryptedPage, PlainPage } from './page';

export { deriveSearchKey, tokenize, hashTerm, buildIndex, buildQuery, tokenBytes } from './search';

export { seal, open, sealText, openText, toBase64, fromBase64, utf8, fromUtf8 } from './envelope';
