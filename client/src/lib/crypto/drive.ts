/**
 * A vault key held in the user's own Google Drive.
 *
 * Drive gives every app a hidden per-user folder — `appDataFolder` — that only
 * that app can see, does not appear in the Drive UI, and travels with the
 * account rather than the device. Quilt writes one small random file there and
 * uses it as a key-encrypting key. The server stores the vault key sealed under
 * it and can never open it, because the server cannot read the folder.
 *
 * WHY THE TOKEN IS OBTAINED IN THE BROWSER
 *
 * Sign-in uses the server-side authorization code flow: the browser sends a
 * code, the Worker exchanges it, and for a moment the Worker holds an access
 * token. If that token carried `drive.appdata`, the Worker could read the key
 * file, and every claim on the marketing page would be false — not in theory,
 * in the request log.
 *
 * So the Drive scope is never part of sign-in. It is requested separately, here,
 * by the browser, through Google Identity Services, and the resulting token is
 * held in memory for the length of one unlock and never sent anywhere. The
 * server learns that a Drive wrapper exists and nothing else about it.
 *
 * WHAT THIS DOES AND DOES NOT PROTECT AGAINST
 *
 * It splits the secret across two parties who do not share it: Quilt holds a
 * blob it cannot open, Google holds a key with nothing to open. Someone who
 * compromises both defeats it. Someone who compromises either alone does not.
 * That is a real improvement over one party holding both, and it is not the same
 * thing as a key that never leaves the device — which is what a passkey gives,
 * and why both exist.
 */
import { toBase64, fromBase64 } from './envelope';
import type { Bytes } from './envelope';
import { generateDriveSecret } from './wrappers';

/** The narrowest scope that reaches the app folder. It grants nothing else. */
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

/** Google Identity Services, loaded on demand rather than on every page view. */
const GIS_SCRIPT = 'https://accounts.google.com/gsi/client';

/** Name of the key file inside the app folder. */
const KEY_FILE_NAME = 'quilt-vault-key.json';

/** What a Drive wrapper stores so the file can be found again. */
export interface DriveMetadata {
  /** Drive file id of the key file. */
  fileId: string;
}

/** Shape of the key file's contents. Versioned so the format can change. */
interface KeyFile {
  version: 1;
  /** Base64 random secret. */
  key: string;
}

/** Minimal surface of the GIS token client this module uses. */
interface TokenClient {
  requestAccessToken: (overrides?: { prompt?: string }) => void;
  callback: (response: { access_token?: string; error?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: { access_token?: string; error?: string }) => void;
            error_callback?: (error: { type?: string }) => void;
          }) => TokenClient;
        };
      };
    };
  }
}

let gisPromise: Promise<void> | null = null;

/** Loads Google Identity Services once, reusing the load across calls. */
function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisPromise) return gisPromise;

  gisPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SCRIPT;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      // Cleared so a later attempt can retry rather than reusing the rejection
      // forever — this fails on flaky networks, not just unsupported ones.
      gisPromise = null;
      reject(new Error('drive: could not load Google Identity Services'));
    };
    document.head.appendChild(script);
  });
  return gisPromise;
}

/**
 * Asks Google for an access token scoped to the app folder.
 *
 * Opens a consent popup the first time. The token lives in memory for one
 * unlock; it is deliberately not cached to storage, where a cross-site scripting
 * bug could read it back later.
 *
 * @param clientId The OAuth client id, same one sign-in uses.
 * @return A short-lived access token.
 * @throws When the user dismisses the popup or denies the scope.
 */
export async function requestDriveToken(clientId: string): Promise<string> {
  await loadGis();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) throw new Error('drive: Google Identity Services unavailable');

  return new Promise<string>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (response) => {
        if (response.access_token) resolve(response.access_token);
        else reject(new Error(`drive: ${response.error || 'no token returned'}`));
      },
      // Fires when the popup is closed or blocked, which the callback above
      // never sees — without this the promise would hang.
      error_callback: (error) => {
        reject(new Error(`drive: ${error.type || 'authorisation failed'}`));
      },
    });
    client.requestAccessToken();
  });
}

/** Authorised fetch against the Drive API. */
async function driveFetch(token: string, path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`https://www.googleapis.com/${path}`, {
    ...init,
    headers: { ...init?.headers, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`drive: request failed (${response.status})`);
  }
  return response;
}

/**
 * Writes a new key file into the app folder.
 *
 * A multipart upload rather than two calls: metadata and content in one request
 * means there is no window where an empty file exists and a crash would leave a
 * wrapper pointing at nothing.
 *
 * @param token Access token from requestDriveToken.
 * @param secret The random key to store.
 * @return The new file's id.
 */
async function writeKeyFile(token: string, secret: Bytes): Promise<string> {
  const body: KeyFile = { version: 1, key: toBase64(secret) };
  const boundary = `quilt-${toBase64(crypto.getRandomValues(new Uint8Array(12)))}`;

  const payload =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify({ name: KEY_FILE_NAME, parents: ['appDataFolder'] })}\r\n` +
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(body)}\r\n` +
    `--${boundary}--`;

  const response = await driveFetch(token, 'upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: payload,
  });
  const created = (await response.json()) as { id?: string };
  if (!created.id) throw new Error('drive: upload returned no file id');
  return created.id;
}

/**
 * Reads the secret out of an existing key file.
 *
 * @param token Access token from requestDriveToken.
 * @param fileId File id from the wrapper metadata.
 * @return The stored secret.
 * @throws When the file is missing or not a key file this version understands.
 */
async function readKeyFile(token: string, fileId: string): Promise<Bytes> {
  const response = await driveFetch(token, `drive/v3/files/${fileId}?alt=media`);
  const parsed = (await response.json()) as Partial<KeyFile>;
  if (parsed.version !== 1 || typeof parsed.key !== 'string') {
    throw new Error('drive: key file is not in a recognised format');
  }
  return fromBase64(parsed.key);
}

/**
 * Looks for a key file already in the app folder.
 *
 * Called before writing one, because a user who reinstalls or signs in on a new
 * device still has their old file — creating a second would strand the vault
 * behind a key nothing is wrapped under.
 *
 * @param token Access token from requestDriveToken.
 * @return The existing file's id, or null.
 */
export async function findKeyFile(token: string): Promise<string | null> {
  const query = encodeURIComponent(`name='${KEY_FILE_NAME}'`);
  const response = await driveFetch(
    token,
    `drive/v3/files?spaces=appDataFolder&q=${query}&fields=files(id)&pageSize=1`,
  );
  const listing = (await response.json()) as { files?: Array<{ id: string }> };
  return listing.files?.[0]?.id ?? null;
}

/**
 * Gets the Drive-held secret, creating the key file if there is none.
 *
 * @param clientId The OAuth client id.
 * @return The secret and the file it lives in.
 */
export async function provisionDriveSecret(
  clientId: string,
): Promise<{ secret: Bytes; metadata: DriveMetadata }> {
  const token = await requestDriveToken(clientId);

  const existing = await findKeyFile(token);
  if (existing) {
    return { secret: await readKeyFile(token, existing), metadata: { fileId: existing } };
  }

  const secret = generateDriveSecret();
  const fileId = await writeKeyFile(token, secret);
  return { secret, metadata: { fileId } };
}

/**
 * Fetches the Drive-held secret for an existing wrapper.
 *
 * Falls back to a folder search when the recorded id no longer resolves: file
 * ids survive most things but not a user who deletes and re-grants, and a search
 * is cheaper than telling someone their notes are gone when the key is sitting
 * right there.
 *
 * @param clientId The OAuth client id.
 * @param metadata Metadata from the wrapper row.
 * @return The secret.
 * @throws When no key file can be found in the folder.
 */
export async function fetchDriveSecret(
  clientId: string,
  metadata: DriveMetadata,
): Promise<Bytes> {
  const token = await requestDriveToken(clientId);
  try {
    return await readKeyFile(token, metadata.fileId);
  } catch {
    const found = await findKeyFile(token);
    if (!found) throw new Error('drive: no key file in this account');
    return readKeyFile(token, found);
  }
}
