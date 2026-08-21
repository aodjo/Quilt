-- End-to-end encryption.
--
-- After this migration the server can no longer read note content. Titles,
-- bodies and comments arrive as ciphertext and leave as ciphertext; the keys
-- that open them exist only on the user's device.
--
-- What the server still sees, and what the product copy therefore must not
-- claim is hidden: which pages exist, how they nest, when they changed, who
-- shares what with whom, and the size of each ciphertext.
--
-- Applied with: npx wrangler d1 migrations apply quilt

-- ── Key material ──

-- One row per user. Every value here is opaque to the server: it stores them,
-- hands them back at unlock, and cannot use them for anything.
--
-- kdf_iterations is stored per row rather than as a constant so the cost can be
-- raised later without locking out accounts created under the old value.
CREATE TABLE user_keys (
  user_id                    TEXT PRIMARY KEY,
  kdf_salt                   TEXT NOT NULL,
  kdf_iterations             INTEGER NOT NULL,
  -- Vault key wrapped by the password-derived master key.
  wrapped_vault_key          TEXT NOT NULL,
  -- ECDH private key (PKCS#8) wrapped by the vault key.
  wrapped_private_key        TEXT NOT NULL,
  -- ECDH public key (SPKI). The only field here that is not a secret — other
  -- users need it to share a page with this one.
  public_key                 TEXT NOT NULL,
  -- Vault key wrapped by the recovery key. NULL when the user declined one, in
  -- which case a forgotten password destroys the notes and no admin can help.
  recovery_wrapped_vault_key TEXT,
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- ── Page keys ──

-- Each page is encrypted under its own key, wrapped by the owner's vault key.
-- NULL means a page that predates encryption; there are none in production, but
-- the column is nullable so the migration cannot fail on an empty string.
ALTER TABLE pages_meta ADD COLUMN wrapped_key TEXT;

-- One row per (page, recipient) for a shared page: the page key re-wrapped so
-- that recipient's vault can open it. Sharing one page therefore reveals that
-- page and nothing else.
CREATE TABLE page_shares (
  page_id     TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (page_id, user_id),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_page_shares_user_id ON page_shares(user_id);

-- ── Blind search index ──

-- The client HMACs each term of a note with a key only it holds, and sends the
-- hashes. Searching sends the hash of the query term and matches by equality,
-- so the lookup happens here, on an index, without the server ever seeing a
-- word of the note or of the query.
--
-- This is NOT zero knowledge. Hashing is deterministic, so the distribution of
-- hashes across the corpus is visible and can be compared against known word
-- frequencies. The key is per-vault, so nothing correlates across accounts, and
-- no inspection of this table reconstructs a note — but "the server learns
-- nothing" would be false and must not be written anywhere.
CREATE TABLE search_tokens (
  page_id    TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  PRIMARY KEY (page_id, token_hash),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

-- Search reads by token; the primary key already covers the per-page rewrite.
CREATE INDEX idx_search_tokens_hash ON search_tokens(token_hash);
