/**
 * User key material.
 *
 * Every value in this table is opaque to the Worker. It is stored, handed back
 * on unlock, and never used — there is no code path here that could decrypt a
 * note even if it wanted to, because the material to do so never arrives.
 *
 * That is the whole mechanism behind the product claim, so the temptation to
 * add a "just this once" server-side decryption helper has to be refused here
 * rather than argued about later.
 */
import type { StoredKeyMaterial } from '../types';

interface KeyRow {
  kdf_salt: string;
  kdf_iterations: number;
  wrapped_vault_key: string;
  wrapped_private_key: string;
  public_key: string;
  recovery_wrapped_vault_key: string | null;
}

const COLUMNS =
  'kdf_salt, kdf_iterations, wrapped_vault_key, wrapped_private_key, public_key, recovery_wrapped_vault_key';

/** Maps a row to the shape the client expects. */
function rowToMaterial(row: KeyRow): StoredKeyMaterial {
  return {
    kdfSalt: row.kdf_salt,
    kdfIterations: row.kdf_iterations,
    wrappedVaultKey: row.wrapped_vault_key,
    wrappedPrivateKey: row.wrapped_private_key,
    publicKey: row.public_key,
    recoveryWrappedVaultKey: row.recovery_wrapped_vault_key,
  };
}

/**
 * Reads a user's key material.
 *
 * @param db D1 binding.
 * @param userId Owner.
 * @return The material, or null when the user has not set up a vault yet.
 */
export async function getKeyMaterial(
  db: D1Database,
  userId: string,
): Promise<StoredKeyMaterial | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM user_keys WHERE user_id = ?`)
    .bind(userId)
    .first<KeyRow>();
  return row ? rowToMaterial(row) : null;
}

/**
 * Reads only the public key, for sharing.
 *
 * Separate from getKeyMaterial so a lookup of someone else's public key cannot
 * accidentally return their wrapped private key alongside it.
 *
 * @param db D1 binding.
 * @param userId The user whose public key is wanted.
 * @return Base64 SPKI, or null.
 */
export async function getPublicKey(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT public_key FROM user_keys WHERE user_id = ?')
    .bind(userId)
    .first<{ public_key: string }>();
  return row?.public_key ?? null;
}

/**
 * Creates a user's vault key material.
 *
 * Insert, not upsert. Overwriting existing material would orphan every note
 * that user has — the old wrapped vault key is the only way back to them — so
 * replacing it has to be an explicit, separate operation.
 *
 * @param db D1 binding.
 * @param userId Owner.
 * @param material Key material generated on the device.
 * @return True when created, false when the user already had a vault.
 */
export async function createKeyMaterial(
  db: D1Database,
  userId: string,
  material: StoredKeyMaterial,
): Promise<boolean> {
  const now = Date.now();
  const result = await db
    .prepare(`
      INSERT INTO user_keys(
        user_id, kdf_salt, kdf_iterations, wrapped_vault_key,
        wrapped_private_key, public_key, recovery_wrapped_vault_key,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO NOTHING
    `)
    .bind(
      userId,
      material.kdfSalt,
      material.kdfIterations,
      material.wrappedVaultKey,
      material.wrappedPrivateKey,
      material.publicKey,
      material.recoveryWrappedVaultKey,
      now,
      now,
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Re-wraps a vault after a password change.
 *
 * Updates only the password-derived wrapper and its salt. The public key and
 * the wrapped private key are untouched, because the vault key they hang off
 * has not changed — which is exactly why a password change does not require
 * re-encrypting anything.
 *
 * @param db D1 binding.
 * @param userId Owner.
 * @param material Material with the new salt and wrapper.
 * @return Nothing.
 */
export async function updateVaultWrapper(
  db: D1Database,
  userId: string,
  material: Pick<StoredKeyMaterial, 'kdfSalt' | 'kdfIterations' | 'wrappedVaultKey'> &
    Partial<Pick<StoredKeyMaterial, 'recoveryWrappedVaultKey'>>,
): Promise<void> {
  await db
    .prepare(`
      UPDATE user_keys
      SET kdf_salt = ?,
          kdf_iterations = ?,
          wrapped_vault_key = ?,
          recovery_wrapped_vault_key = COALESCE(?, recovery_wrapped_vault_key),
          updated_at = ?
      WHERE user_id = ?
    `)
    .bind(
      material.kdfSalt,
      material.kdfIterations,
      material.wrappedVaultKey,
      material.recoveryWrappedVaultKey ?? null,
      Date.now(),
      userId,
    )
    .run();
}
