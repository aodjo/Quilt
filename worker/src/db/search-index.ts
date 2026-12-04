/**
 * The blind search index.
 *
 * Replaces the SQL LIKE search, which cannot work once page bodies are
 * ciphertext. The client sends HMAC'd terms on save and HMAC'd query terms on
 * search; this module stores the former and matches the latter by equality.
 *
 * The server never holds the HMAC key, so it can compare tokens but cannot
 * produce one — which means it cannot test a guess against the index either.
 */
import { chunk } from './util';
import { pageArchiveExistsSql } from './page-archives';
import type { SearchContentStatus } from '../lib/search-content-status';

/** Cap on tokens accepted for one page, mirroring the client's own limit. */
const MAX_TOKENS_PER_PAGE = 2000;

/** Cap on terms in a single query. */
const MAX_QUERY_TOKENS = 32;

/**
 * Bound parameters per statement.
 *
 * D1 allows 100; half that leaves room for the other predicates and keeps one
 * page's rewrite comfortably inside the per-invocation query budget.
 */
const PARAMS_PER_STATEMENT = 50;

/** One search hit. Ranked by how many query terms the page matched. */
export interface SearchHit {
  pageId: string;
  matches: number;
  archived?: true;
}

interface SearchHitRow { page_id: string; matches: number; archived: number }

/**
 * Replaces a page's index entries.
 *
 * Wholesale replacement rather than merge: text the user deleted must stop
 * being findable, and a merge would leave its tokens behind — wrong as search,
 * and a leak of content that no longer exists.
 *
 * @param db D1 binding.
 * @param pageId Page being indexed.
 * @param tokens Base64 token hashes from the client.
 * @return Nothing.
 */
export async function replacePageTokens(
  db: D1Database,
  pageId: string,
  tokens: readonly string[],
): Promise<void> {
  const distinct = [...new Set(tokens.filter((t) => typeof t === 'string' && t))].slice(
    0,
    MAX_TOKENS_PER_PAGE,
  );

  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM search_tokens WHERE page_id = ?').bind(pageId),
  ];

  for (const group of chunk(distinct, PARAMS_PER_STATEMENT)) {
    const values = group.map(() => '(?, ?)').join(', ');
    const bindings: string[] = [];
    for (const token of group) bindings.push(pageId, token);
    statements.push(
      db
        .prepare(`INSERT OR IGNORE INTO search_tokens(page_id, token_hash) VALUES ${values}`)
        .bind(...bindings),
    );
  }

  // One batch, so a page is never left half-indexed: either the old entries are
  // replaced by the new ones or nothing changes.
  await db.batch(statements);
}

/**
 * Finds pages matching a set of query tokens, scoped to what the caller may see.
 *
 * Scoping happens in SQL rather than by filtering results afterwards. Returning
 * page ids first and checking access second would tell the caller that a page
 * they cannot open exists and contains their search term.
 *
 * @param db D1 binding.
 * @param tokens Base64 token hashes of the query terms.
 * @param userId Caller.
 * @param teamIds Teams the caller belongs to.
 * @param limit Maximum hits.
 * @return Page ids ranked by how many terms matched.
 */
export async function searchByTokens(
  db: D1Database,
  tokens: readonly string[],
  userId: string,
  teamIds: readonly string[] = [],
  limit = 20,
  contentStatus: SearchContentStatus = 'active',
): Promise<SearchHit[]> {
  const distinct = [...new Set(tokens.filter((t) => typeof t === 'string' && t))].slice(
    0,
    MAX_QUERY_TOKENS,
  );
  if (distinct.length === 0 || !userId) return [];

  const tallies = new Map<string, SearchHit>();
  const archived = pageArchiveExistsSql('p.id');
  const filter = contentStatus === 'all' ? '1' : contentStatus === 'archived' ? archived : `NOT (${archived})`;
  const addHits = (rows: SearchHitRow[]) => {
    for (const row of rows) {
      tallies.set(row.page_id, {
        pageId: row.page_id,
        matches: (tallies.get(row.page_id)?.matches ?? 0) + row.matches,
        ...(row.archived && { archived: true }),
      });
    }
  };

  // The token list is chunked to stay inside the bound-parameter limit; a page
  // matching terms across two chunks has its counts summed here.
  for (const group of chunk(distinct, PARAMS_PER_STATEMENT - 4)) {
    const placeholders = group.map(() => '?').join(', ');

    // Personal pages the caller owns.
    const personal = await db
      .prepare(
        `
        SELECT st.page_id AS page_id, COUNT(*) AS matches, (${archived}) AS archived
        FROM search_tokens st
        JOIN pages_meta p ON p.id = st.page_id
        WHERE st.token_hash IN (${placeholders})
          AND p.scope = 'personal' AND p.owner_id = ? AND (${filter})
        GROUP BY st.page_id
      `,
      )
      .bind(...group, userId)
      .all<SearchHitRow>();
    addHits(personal.results);

    // Team pages, one statement per team chunk so the parameter count stays
    // bounded no matter how many teams the caller belongs to.
    for (const teamGroup of chunk([...teamIds], PARAMS_PER_STATEMENT - group.length - 2)) {
      if (teamGroup.length === 0) continue;
      const teamPlaceholders = teamGroup.map(() => '?').join(', ');
      const team = await db
        .prepare(
          `
          SELECT st.page_id AS page_id, COUNT(*) AS matches, (${archived}) AS archived
          FROM search_tokens st
          JOIN pages_meta p ON p.id = st.page_id
          WHERE st.token_hash IN (${placeholders})
            AND p.scope = 'team' AND p.team_id IN (${teamPlaceholders}) AND (${filter})
          GROUP BY st.page_id
        `,
        )
        .bind(...group, ...teamGroup)
        .all<SearchHitRow>();
      addHits(team.results);
    }
  }

  return [...tallies.values()]
    .sort((a, b) => b.matches - a.matches || a.pageId.localeCompare(b.pageId))
    .slice(0, limit);
}

/**
 * Drops a page's index entries.
 *
 * The foreign key already cascades on a hard delete; this exists for the soft
 * delete, where the page row survives in trash and must stop being findable.
 *
 * @param db D1 binding.
 * @param pageId Page to unindex.
 * @return Nothing.
 */
export async function clearPageTokens(db: D1Database, pageId: string): Promise<void> {
  await db.prepare('DELETE FROM search_tokens WHERE page_id = ?').bind(pageId).run();
}
