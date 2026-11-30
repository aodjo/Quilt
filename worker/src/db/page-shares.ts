/**
 * Page keys handed to people who are not the owner.
 *
 * One row per (page, recipient): the page key re-wrapped under an ECDH secret
 * only those two can derive. The Worker relays these and cannot open any of
 * them — it does not hold either private key.
 */
import type { PageShare } from '../types';

interface ShareRow {
  page_id: string;
  user_id: string;
  wrapped_key: string;
  shared_by: string | null;
}

const COLUMNS = 'page_id, user_id, wrapped_key, shared_by';

function rowToShare(row: ShareRow): PageShare {
  return {
    pageId: row.page_id,
    userId: row.user_id,
    wrappedKey: row.wrapped_key,
    sharedBy: row.shared_by,
  };
}

/**
 * Reads one person's key for one page.
 *
 * @param db D1 binding.
 * @param pageId Page.
 * @param userId Recipient.
 * @return The share, or null when this page was never shared with them.
 */
export async function getShare(
  db: D1Database,
  pageId: string,
  userId: string,
): Promise<PageShare | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM page_shares WHERE page_id = ? AND user_id = ?`)
    .bind(pageId, userId)
    .first<ShareRow>();
  return row ? rowToShare(row) : null;
}

/**
 * Lists who holds a key for one page.
 *
 * @param db D1 binding.
 * @param pageId Page.
 * @return Shares, in no particular order.
 */
export async function listSharesForPage(db: D1Database, pageId: string): Promise<PageShare[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM page_shares WHERE page_id = ?`)
    .bind(pageId)
    .all<ShareRow>();
  return (results ?? []).map(rowToShare);
}

/**
 * Lists the pages of one team that a user has no key for.
 *
 * This is the question the client asks after joining a team, or after another
 * member creates a page: which keys am I missing? Answering it server-side keeps
 * the client from fetching the whole team tree to diff it.
 *
 * @param db D1 binding.
 * @param teamId Team whose pages to check.
 * @param userId The member who may be missing keys.
 * @return Page ids, excluding pages that have no key at all.
 */
export async function listPagesMissingShare(
  db: D1Database,
  teamId: string,
  userId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `
      SELECT p.id
      FROM pages_meta p
      LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = ?
      WHERE p.scope = 'team'
        AND p.team_id = ?
        AND p.wrapped_key IS NOT NULL
        AND p.owner_id IS NOT ?
        AND s.page_id IS NULL
    `,
    )
    .bind(userId, teamId, userId)
    .all<{ id: string }>();
  return (results ?? []).map((r) => r.id);
}

/**
 * Writes page keys for one or more recipients.
 *
 * Upsert, because re-sharing a page a member already holds must not fail — a
 * client that retries after a partial failure would otherwise be stuck.
 *
 * @param db D1 binding.
 * @param sharedBy The user whose vault produced these, for ECDH on the far end.
 * @param shares Recipient and wrapped key, per page.
 * @return Nothing.
 */
export async function putShares(
  db: D1Database,
  sharedBy: string,
  shares: ReadonlyArray<{ pageId: string; userId: string; wrappedKey: string }>,
): Promise<void> {
  if (shares.length === 0) return;

  const now = Date.now();
  await db.batch(
    shares.map((s) =>
      db
        .prepare(
          `
          INSERT INTO page_shares(page_id, user_id, wrapped_key, shared_by, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(page_id, user_id) DO UPDATE SET
            wrapped_key = excluded.wrapped_key,
            shared_by   = excluded.shared_by
        `,
        )
        .bind(s.pageId, s.userId, s.wrappedKey, sharedBy, now),
    ),
  );
}

/**
 * Revokes one person's keys across a whole team.
 *
 * Forward-only: it stops them decrypting what they have not already fetched. It
 * does not reach what they already read, and it does not rotate the page keys.
 *
 * @param db D1 binding.
 * @param teamId Team they are leaving.
 * @param userId The departing member.
 * @return How many keys were revoked.
 */
export async function revokeTeamShares(
  db: D1Database,
  teamId: string,
  userId: string,
): Promise<number> {
  const result = await db
    .prepare(
      `
      DELETE FROM page_shares
      WHERE user_id = ?
        AND page_id IN (SELECT id FROM pages_meta WHERE scope = 'team' AND team_id = ?)
    `,
    )
    .bind(userId, teamId)
    .run();
  return result.meta?.changes ?? 0;
}
