/**
 * Favorite accessors.
 *
 * A favorite is one row keyed by (user_id, page_id). Toggling one writes one
 * row; the Express version rewrote every favorite of every user in the
 * workspace to star a single page.
 */
import { toInt } from './util';

/**
 * Lists a user's favorite page ids, in the order they are shown.
 *
 * @param db D1 binding.
 * @param userId User id.
 * @return Page ids.
 */
export async function listFavorites(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `
      SELECT page_id
      FROM favorites
      WHERE user_id = ?
      ORDER BY position ASC, created_at ASC
    `,
    )
    .bind(userId)
    .all<{ page_id: string }>();
  return results.map((row) => row.page_id);
}

/**
 * Adds or removes one favorite and returns the resulting list.
 *
 * The existence check has to happen before the write because "toggle" is a
 * read-decide-write and D1 has no interactive transaction; the write and the
 * read-back are then submitted as one batch, so the list that comes back is
 * the list as of that write.
 *
 * @param db D1 binding.
 * @param userId User id.
 * @param pageId Page id.
 * @return The user's favorite page ids after the toggle.
 */
export async function toggleFavorite(
  db: D1Database,
  userId: string,
  pageId: string,
): Promise<string[]> {
  const existing = await db
    .prepare('SELECT 1 AS ok FROM favorites WHERE user_id = ? AND page_id = ?')
    .bind(userId, pageId)
    .first<{ ok: number }>();

  const write = existing
    ? db.prepare('DELETE FROM favorites WHERE user_id = ? AND page_id = ?').bind(userId, pageId)
    : db
        .prepare(
          `
          INSERT INTO favorites(user_id, page_id, position, created_at)
          VALUES (
            ?, ?,
            COALESCE((SELECT MAX(position) + 1 FROM favorites WHERE user_id = ?), 0),
            ?
          )
          ON CONFLICT(user_id, page_id) DO NOTHING
        `,
        )
        .bind(userId, pageId, userId, Date.now());

  const [, listResult] = await db.batch([
    write,
    db
      .prepare(
        `
        SELECT page_id
        FROM favorites
        WHERE user_id = ?
        ORDER BY position ASC, created_at ASC
      `,
      )
      .bind(userId),
  ]);

  return ((listResult?.results ?? []) as Array<{ page_id: string }>).map((row) => row.page_id);
}

/**
 * Removes every favorite pointing at one page.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @return Number of favorites removed.
 */
export async function removeFavoritesForPage(db: D1Database, pageId: string): Promise<number> {
  const result = await db.prepare('DELETE FROM favorites WHERE page_id = ?').bind(pageId).run();
  return toInt(result.meta?.changes, 0);
}
