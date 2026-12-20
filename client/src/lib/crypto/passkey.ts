/**
 * Passkeys as a vault key, via the WebAuthn PRF extension.
 *
 * PRF asks the authenticator to evaluate a pseudo-random function over a salt
 * we choose, using key material sealed inside the authenticator. The result is
 * stable for a given (credential, salt) pair and cannot be computed by anyone
 * who does not hold the authenticator — including this application's server,
 * which is exactly the property a vault key needs.
 *
 * SUPPORT, as of early 2026, because this decides whether a user sees the
 * option at all:
 *   - Android passkeys in Google Password Manager: yes, across Chrome, Edge
 *     and Samsung Internet
 *   - Safari 18+ with iCloud Keychain: yes
 *   - Windows Hello: yes, since the February 2026 update
 *   - iOS/iPadOS Safari with an EXTERNAL security key: no. Apple does not pass
 *     extension data to roaming authenticators, so a YubiKey that supports PRF
 *     perfectly still cannot be used there.
 *
 * That last gap is why a vault carries more than one wrapper. Anyone this does
 * not work for still has the Drive route.
 */
import type { Bytes } from './envelope';
import { toBase64, fromBase64, utf8 } from './envelope';

/** Relying party name shown by the authenticator prompt. */
const RP_NAME = 'Quilt';

/**
 * Salt the PRF is evaluated over.
 *
 * Fixed and public. Its job is domain separation, not secrecy: the secret comes
 * from the authenticator, and the same credential asked for a different salt
 * would return a different, unrelated key.
 */
const PRF_SALT = utf8('quilt-vault-prf-v1');

/** What a registered passkey needs stored alongside its wrapper. */
export interface PasskeyMetadata {
  /** Base64 credential id, needed to ask for this specific passkey later. */
  credentialId: string;
}

/** Whether this browser exposes WebAuthn at all. */
export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.create === 'function'
  );
}

/** Reads the PRF result out of a credential, or null when unsupported. */
function readPrfSecret(credential: PublicKeyCredential): Bytes | null {
  const results = credential.getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer } };
  };
  const first = results.prf?.results?.first;
  if (!first) return null;
  return new Uint8Array(first) as Bytes;
}

/**
 * Registers a passkey and returns the secret it derives.
 *
 * Two round trips rather than one: not every authenticator evaluates PRF during
 * creation, so the credential is made first and then immediately asserted to
 * obtain the secret. An authenticator that creates fine but returns no PRF is
 * the case this has to detect, and it can only be detected on the assertion.
 *
 * @param userId Stable user id, used as the WebAuthn user handle.
 * @param userName Shown in the authenticator's account picker.
 * @return The credential metadata and its derived secret.
 * @throws When the browser or authenticator cannot produce a PRF result.
 */
export async function registerPasskey(
  userId: string,
  userName: string,
): Promise<{ metadata: PasskeyMetadata; secret: Bytes }> {
  if (!isPasskeySupported()) throw new Error('passkey: not supported in this browser');

  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const created = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: RP_NAME, id: window.location.hostname },
      user: { id: utf8(userId), name: userName, displayName: userName },
      // ES256 then RS256: the two every authenticator in practice supports.
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        // Platform only. A roaming key cannot receive extension data on iOS,
        // so offering one there would register a passkey that can never unlock.
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        userVerification: 'required',
      },
      // Asking for prf with no eval is the support probe.
      extensions: { prf: {} },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!created) throw new Error('passkey: registration was cancelled');

  const credentialId = toBase64(new Uint8Array(created.rawId));
  const secret = await evaluatePrf(credentialId);
  if (!secret) {
    throw new Error('passkey: this authenticator does not support PRF');
  }

  return { metadata: { credentialId }, secret };
}

/**
 * Asks a registered passkey for its secret.
 *
 * @param credentialId Base64 credential id from the wrapper metadata.
 * @return The derived secret, or null when the authenticator returned no PRF.
 */
export async function evaluatePrf(credentialId: string): Promise<Bytes | null> {
  if (!isPasskeySupported()) return null;

  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: window.location.hostname,
      allowCredentials: [{ type: 'public-key', id: fromBase64(credentialId) }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: PRF_SALT } } },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) return null;
  return readPrfSecret(assertion);
}
