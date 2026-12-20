-- Multiple ways to unlock one vault.
--
-- The vault key is generated once and never changes. What changes is how many
-- different secrets can unwrap it: each row here is the same vault key sealed
-- under a different key-encrypting key, so any one of them opens the notes and
-- losing one costs nothing.
--
-- Why this replaces the fixed columns it supersedes: sign-in is Google-only, so
-- there is no password to derive a key from, and the two mechanisms that can
-- produce a secret the server never sees are a passkey's PRF output and a
-- random file in the user's own Google Drive app folder. Both have gaps —
-- PRF is unavailable on some authenticators, Drive means Google holds the
-- file — and they cover each other's, which only works if a vault can carry
-- more than one wrapper at a time.

CREATE TABLE vault_wrappers (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  -- 'passkey' | 'drive' | 'recovery-key'
  method      TEXT NOT NULL,
  -- The vault key, sealed under the key this method derives.
  wrapped_key TEXT NOT NULL,
  -- Everything needed to re-derive that key, and nothing secret: a passkey
  -- credential id and PRF salt, or the Drive file id. Opaque to the server.
  metadata    TEXT NOT NULL DEFAULT '{}',
  -- Shown when the user manages their unlock methods.
  label       TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX idx_vault_wrappers_user_id ON vault_wrappers(user_id);

-- A user may register several passkeys but only ever one Drive file, so the
-- uniqueness constraint is per method rather than blanket.
CREATE UNIQUE INDEX idx_vault_wrappers_single_drive
  ON vault_wrappers(user_id, method)
  WHERE method IN ('drive', 'recovery-key');

-- ── Retiring the password ──
--
-- Sign-in is Google-only, so the sign-in password columns in 0001 stop being
-- written. SQLite cannot drop a column in place on the version D1 runs, and a
-- table rebuild would have to move every existing row, so they are left where
-- they are and documented here as dead — rather than quietly abandoned, where
-- someone later reads one and assumes it still means something.
--
--   users.password_hash         dead: there is no password to hash
--   users.must_change_password  dead: there is no password to change
--
-- The key-material columns that a password used to feed were removed from 0002
-- outright rather than deprecated here, because that migration had not been
-- applied anywhere when the design changed. What user_keys still holds, and
-- still needs to: the ECDH keypair used for sharing a page with another user.
