/**
 * The vault, from the app's point of view.
 *
 * The crypto modules know how to derive keys; this one knows when. It decides
 * which unlock methods a given browser can actually offer, drives setup and
 * unlock against the server, and holds the opened vault for the session.
 *
 * WHERE THE PLAINTEXT BOUNDARY IS
 *
 * Everything above this module works in plaintext; everything below it works in
 * ciphertext. `current()` returns the keys that cross that line, and nothing
 * outside `lib/crypto` should ever touch them for any other reason.
 *
 * The vault lives in a module variable and nowhere else — not localStorage, not
 * sessionStorage, not IndexedDB. Persisting it would mean a key sitting at rest
 * on a shared machine long after the tab closed, and would turn any script
 * injection into a permanent compromise instead of a session-long one. The cost
 * is that a page reload asks for the passkey again, which is the correct trade
 * and should not be "optimised" away.
 *
 * CURRENT STATE, so nobody reads this file and assumes more than is true: the
 * settings screen uses setup, unlock, addMethod and removeMethod. The editor
 * does NOT yet route saves and loads through `current()`, so notes are still
 * stored as plaintext. tryAutoUnlock has no caller until sign-in does.
 */
import * as api from './api';
import type { NewVaultWrapper, VaultWrapper, WrapperMethod } from './api';
import {
  addUnlockMethod,
  createVault,
  deriveRecoverySecret,
  generateRecoveryKey,
  generateRecoverySalt,
  unlockVault as unlockWithSecret,
} from './crypto/keys';
import type { UnlockedVault } from './crypto/keys';
import { evaluatePrf, isPasskeySupported, registerPasskey } from './crypto/passkey';
import { fetchDriveSecret, provisionDriveSecret } from './crypto/drive';
import type { Bytes } from './crypto/envelope';

/** The unlocked vault for this tab, or null before unlock. */
let unlocked: UnlockedVault | null = null;

/** Fires whenever the vault opens or closes, so the UI can follow. */
type Listener = (vault: UnlockedVault | null) => void;
const listeners = new Set<Listener>();

/** The vault for this session, or null when locked. */
export function current(): UnlockedVault | null {
  return unlocked;
}

/** Subscribes to lock and unlock. Returns an unsubscribe function. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(vault: UnlockedVault | null): void {
  unlocked = vault;
  for (const listener of listeners) listener(vault);
}

/** Drops the keys. Called on sign-out and whenever the session ends. */
export function lock(): void {
  set(null);
}

// ── Availability ──

/**
 * Which unlock methods this browser can offer right now.
 *
 * Checked rather than assumed, because the answer genuinely differs: a passkey
 * with PRF is unavailable on some authenticators, and Drive is unavailable when
 * the deployment has no Google client configured. Offering a method that then
 * fails halfway through setup is worse than not offering it.
 *
 * @param clientId The Google OAuth client id, empty when SSO is off.
 * @return The methods worth showing, in the order they should be preferred.
 */
export function availableMethods(clientId: string): WrapperMethod[] {
  const methods: WrapperMethod[] = [];
  // Passkey first wherever it works: the secret never leaves the authenticator,
  // so no third party holds anything at all.
  if (isPasskeySupported()) methods.push('passkey');
  if (clientId) methods.push('drive');
  // Always last. A recovery key is only as safe as where the user put it.
  methods.push('recovery-key');
  return methods;
}

// ── Obtaining a secret ──

/** A secret plus whatever the wrapper needs to find it again. */
interface MethodSecret {
  secret: Bytes;
  metadata: Record<string, unknown>;
  label: string;
}

/**
 * Sets up a method and returns the secret it produces.
 *
 * @param method Which method to set up.
 * @param options Google client id, user identity, and a recovery-key sink.
 * @return The secret and its metadata.
 */
async function provisionSecret(
  method: WrapperMethod,
  options: {
    clientId: string;
    userId: string;
    userName: string;
    /** Called with the recovery key to show the user. Never stored. */
    onRecoveryKey?: (key: string) => void;
  },
): Promise<MethodSecret> {
  if (method === 'passkey') {
    const { metadata, secret } = await registerPasskey(options.userId, options.userName);
    // Spread rather than passed through: an interface has no index signature,
    // and the wrapper metadata is deliberately open-ended so a future method can
    // record whatever it needs without changing this type.
    return { secret, metadata: { ...metadata }, label: deviceLabel() };
  }

  if (method === 'drive') {
    const { secret, metadata } = await provisionDriveSecret(options.clientId);
    return { secret, metadata: { ...metadata }, label: 'Google Drive' };
  }

  const recoveryKey = generateRecoveryKey();
  const salt = generateRecoverySalt();
  const secret = await deriveRecoverySecret(recoveryKey, salt);
  // Handed straight to the caller to display. It is never returned to the
  // server, never logged, and cannot be recovered once the dialog closes.
  options.onRecoveryKey?.(recoveryKey);
  return { secret, metadata: { salt }, label: 'Recovery key' };
}

/**
 * Re-derives the secret for an existing wrapper.
 *
 * @param wrapper The wrapper to open.
 * @param options Google client id and, for a recovery key, what the user typed.
 * @return The secret.
 */
async function recoverSecret(
  wrapper: VaultWrapper,
  options: { clientId: string; recoveryKey?: string },
): Promise<Bytes> {
  if (wrapper.method === 'passkey') {
    const credentialId = String(wrapper.metadata.credentialId ?? '');
    if (!credentialId) throw new Error('vault: passkey wrapper is missing its credential');
    const secret = await evaluatePrf(credentialId);
    if (!secret) throw new Error('vault: this device could not use the passkey');
    return secret;
  }

  if (wrapper.method === 'drive') {
    const fileId = String(wrapper.metadata.fileId ?? '');
    return fetchDriveSecret(options.clientId, { fileId });
  }

  if (!options.recoveryKey) throw new Error('vault: no recovery key was entered');
  return deriveRecoverySecret(options.recoveryKey, String(wrapper.metadata.salt ?? ''));
}

/** A short name for the device a passkey was registered on. */
function deviceLabel(): string {
  const agent = navigator.userAgent;
  if (/iPhone|iPad/.test(agent)) return 'iPhone / iPad';
  if (/Android/.test(agent)) return 'Android';
  if (/Mac OS X/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows';
  return 'This device';
}

// ── Setup ──

/**
 * Creates a vault for an account that has none, with its first unlock method.
 *
 * Nothing reaches the server until the method has produced a working secret. If
 * the passkey prompt is dismissed or Drive consent is denied, the whole thing
 * fails with no vault created — which is recoverable, unlike a vault stored
 * without a door.
 *
 * @param method The unlock method to set up.
 * @param options Google client id, user identity, and a recovery-key sink.
 * @return The unlocked vault.
 */
export async function setup(
  method: WrapperMethod,
  options: {
    clientId: string;
    userId: string;
    userName: string;
    onRecoveryKey?: (key: string) => void;
  },
): Promise<UnlockedVault> {
  const { secret, metadata, label } = await provisionSecret(method, options);
  const { stored, vault } = await createVault();

  await api.createKeyMaterial({
    ...stored,
    wrapper: {
      method,
      wrappedKey: await addUnlockMethod(vault, secret, method),
      metadata,
      label,
    },
  });

  set(vault);
  return vault;
}

// ── Unlock ──

/**
 * Opens the vault using one of the registered methods.
 *
 * @param wrapper The method to try.
 * @param options Google client id and, for a recovery key, what the user typed.
 * @return The unlocked vault.
 * @throws When the secret does not open the wrapper, or the method is
 *   unavailable on this device.
 */
export async function unlock(
  wrapper: VaultWrapper,
  options: { clientId: string; recoveryKey?: string },
): Promise<UnlockedVault> {
  const { keys } = await api.fetchKeyMaterial();
  if (!keys) throw new Error('vault: this account has no vault');

  const secret = await recoverSecret(wrapper, options);
  const vault = await unlockWithSecret(secret, wrapper.method, wrapper.wrappedKey, keys);

  set(vault);
  // Fire and forget: the unlock has already happened, and a failed bookkeeping
  // write must not surface as a failed unlock.
  void api.markWrapperUsed(wrapper.id).catch(() => {});
  return vault;
}

/**
 * Opens the vault without asking, when exactly one method can run unattended.
 *
 * Only tried for a passkey, and only when there is one: the authenticator still
 * prompts, so this is a shortcut past a menu rather than a silent unlock. Drive
 * is excluded because it opens a consent popup that browsers block unless a
 * click started it.
 *
 * @param wrappers The account's registered methods.
 * @param clientId The Google OAuth client id.
 * @return The unlocked vault, or null when no method could run on its own.
 */
export async function tryAutoUnlock(
  wrappers: VaultWrapper[],
  clientId: string,
): Promise<UnlockedVault | null> {
  const passkeys = wrappers.filter((w) => w.method === 'passkey');
  if (passkeys.length !== 1 || !isPasskeySupported()) return null;

  try {
    return await unlock(passkeys[0] as VaultWrapper, { clientId });
  } catch {
    // A dismissed prompt or a passkey belonging to another device is an ordinary
    // outcome here, not an error worth surfacing — the caller falls back to the
    // method picker.
    return null;
  }
}

// ── Managing methods ──

/**
 * Adds another way into an already-open vault.
 *
 * Requires the vault to be unlocked, because sealing the vault key under a new
 * secret means holding the vault key. There is no server-side path to add a
 * method, and there must not be one.
 *
 * @param method The method to add.
 * @param options Google client id, user identity, and a recovery-key sink.
 * @return Nothing.
 */
export async function addMethod(
  method: WrapperMethod,
  options: {
    clientId: string;
    userId: string;
    userName: string;
    onRecoveryKey?: (key: string) => void;
  },
): Promise<void> {
  const vault = unlocked;
  if (!vault) throw new Error('vault: unlock before adding a method');

  const { secret, metadata, label } = await provisionSecret(method, options);
  const wrapper: NewVaultWrapper = {
    method,
    wrappedKey: await addUnlockMethod(vault, secret, method),
    metadata,
    label,
  };
  await api.addVaultWrapper(wrapper);
}

/**
 * Revokes one way in.
 *
 * The server refuses to remove the last one; this does not duplicate that check,
 * because a client-side count can be stale and the authoritative answer is one
 * request away.
 *
 * @param id The wrapper to remove.
 * @return Nothing.
 */
export async function removeMethod(id: string): Promise<void> {
  await api.deleteVaultWrapper(id);
}
