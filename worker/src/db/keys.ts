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
import type { StoredKeyMaterial, WrapperMethod } from '../types';

interface KeyRow {
  wrapped_private_key: string;
  public_key: string;
}

const COLUMNS = 'wrapped_private_key, public_key';

/** Maps a row to the shape the client expects. */
function rowToMaterial(row: KeyRow): StoredKeyMaterial {
  return {
    wrappedPrivateKey: row.wrapped_private_key,
    publicKey: row.public_key,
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
 * Creates a user's vault key material and its first unlock method together.
 *
 * One batch, not two calls. A vault written without a wrapper is a set of notes
 * with no door, and a wrapper written without a vault points at nothing; either
 * half landing alone leaves an account that cannot be repaired from the outside.
 * D1 has no interactive transactions, but batch() is atomic, which is enough for
 * two statements that must both hold.
 *
 * Insert, not upsert. Overwriting existing material would orphan every note that
 * user has — the wrapped private key is the only way back to their sharing
 * identity — so replacing it has to be an explicit, separate operation.
 *
 * @param db D1 binding.
 * @param userId Owner.
 * @param material Key material generated on the device.
 * @param wrapper The first way to unlock it.
 * @return True when created, false when the user already had a vault.
 */
export async function createKeyMaterial(
  db: D1Database,
  userId: string,
  material: StoredKeyMaterial,
  wrapper: {
    id: string;
    method: WrapperMethod;
    wrappedKey: string;
    metadata: Record<string, unknown>;
    label: string;
  },
): Promise<boolean> {
  const now = Date.now();

  const [insertKeys] = await db.batch([
    db
      .prepare(
        `
        INSERT INTO user_keys(user_id, wrapped_private_key, public_key, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO NOTHING
      `,
      )
      .bind(userId, material.wrappedPrivateKey, material.publicKey, now, now),
    db
      .prepare(
        `
        INSERT INTO vault_wrappers(
          id, user_id, method, wrapped_key, metadata, label, created_at
        )
        -- Conditional on the insert above having happened. Without this, a
        -- repeated setup call would add a second wrapper to the existing vault
        -- sealed under a key that does not open it.
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM vault_wrappers WHERE user_id = ?)
      `,
      )
      .bind(
        wrapper.id,
        userId,
        wrapper.method,
        wrapper.wrappedKey,
        JSON.stringify(wrapper.metadata),
        wrapper.label,
        now,
        userId,
      ),
  ]);

  return (insertKeys?.meta?.changes ?? 0) > 0;
}
