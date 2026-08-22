-- Key distribution for team pages.
--
-- A team page is encrypted under its own page key like any other. The owner's
-- vault holds that key; every other member needs their own copy, wrapped so
-- only they can open it. page_shares (0002) is where those copies live — but it
-- recorded no sharer, and the recipient cannot derive the ECDH shared secret
-- without the sharer's public key.
--
-- shared_by closes that. Nothing here is secret: it is a user id, and the public
-- key it points at is public by definition.

ALTER TABLE page_shares ADD COLUMN shared_by TEXT;

-- Every lookup is "the rows for this page", to hand a member their key, or
-- "the rows for this user", to revoke them from a team.
CREATE INDEX idx_page_shares_page_id ON page_shares(page_id);

-- ── What removal does and does not do ──
--
-- Dropping a member's rows stops them decrypting anything they have not already
-- fetched. It does not reach what they already read, and it does not rotate the
-- page key — rotating would re-encrypt every note in the team and invalidate
-- every other member's copy at the same time. Removal is forward-only, and the
-- UI has to say so rather than implying the door was locked behind them.
