/**
 * Page, page-content and page-history accessors.
 *
 * Every read is scoped in SQL and served by an index (owner_id, team_id,
 * parent_id or the primary key); every write touches one row. The Express
 * original loaded the entire pages table to answer "who are my pages" and
 * rewrote the entire table to change one title — on D1 that would blow the
 * per-invocation query budget on a medium workspace.
 */
import type { HistoryVersion, Page, PageContent, PageType } from '../types';
import { buildAssignments, chunk, likeContains, placeholders, toInt } from './util';

export { canAccessPage, canAccessTrashMeta } from './access';

/** Raw pages_meta row as D1 returns it. */
interface PageRow {
  id: string;
  title: string;
  parent_id: string | null;
  type: string;
  icon: string | null;
  cover: string | null;
  scope: string | null;
  owner_id: string | null;
  team_id: string | null;
  sort_order: number | null;
  wrapped_key: string | null;
  created_at: number;
  updated_at: number;
}

/** A page row joined with its content, used by search. */
interface PageWithContentRow extends PageRow {
  content: string | null;
}

/** Raw page_content row. */
interface PageContentRow {
  page_id: string;
  type: string;
  content: string;
  updated_at: number;
}

/** Raw page_history row (content included only where it is selected). */
interface PageHistoryRow {
  page_id: string;
  filename: string;
  created_at: number;
}

/** Column list shared by every pages_meta SELECT. */
const PAGE_COLUMNS = `
  id,
  title,
  parent_id,
  type,
  icon,
  cover,
  scope,
  owner_id,
  team_id,
  sort_order,
  created_at,
  updated_at
`;

/** Same list, table-qualified, for the statement that joins page_content. */
const PAGE_COLUMNS_JOINED = `
  p.id,
  p.title,
  p.parent_id,
  p.type,
  p.icon,
  p.cover,
  p.scope,
  p.owner_id,
  p.team_id,
  p.sort_order,
  p.wrapped_key,
  p.created_at,
  p.updated_at
`;

/** Patch key to column name, the single place the mapping is written down. */
const PAGE_COLUMNS_BY_FIELD: Record<keyof Page, string> = {
  id: 'id',
  title: 'title',
  parentId: 'parent_id',
  type: 'type',
  icon: 'icon',
  cover: 'cover',
  scope: 'scope',
  ownerId: 'owner_id',
  teamId: 'team_id',
  order: 'sort_order',
  wrappedKey: 'wrapped_key',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

/** Default number of history versions kept per page. */
export const HISTORY_KEEP_DEFAULT = 20;

/** Default and maximum result counts for a search. */
const SEARCH_LIMIT_DEFAULT = 50;
const SEARCH_LIMIT_MAX = 200;

/** Snippet window around a content match, copied from the Express original. */
const SNIPPET_LEAD = 30;
const SNIPPET_TRAIL = 50;

/**
 * Maps one pages_meta row to the application shape.
 *
 * @param row Raw D1 row.
 * @return Domain page.
 */
export function rowToPage(row: PageRow): Page {
  return {
    id: row.id,
    title: row.title,
    parentId: row.parent_id ?? null,
    type: row.type === 'database' ? 'database' : 'doc',
    icon: row.icon ?? '',
    cover: row.cover ?? '',
    // Scope is intentionally passed through as-is: an unknown value must reach
    // canAccessPage so it can deny, not be normalised into something valid.
    scope: row.scope === 'personal' || row.scope === 'team' ? row.scope : null,
    ownerId: row.owner_id ?? null,
    teamId: row.team_id ?? null,
    order: toInt(row.sort_order, 0),
    wrappedKey: row.wrapped_key ?? null,
    createdAt: toInt(row.created_at, 0),
    updatedAt: toInt(row.updated_at, 0),
  };
}

/**
 * Orders pages the way the old whole-table read did: oldest first, id as tie
 * breaker. Callers that merge several statements re-apply it in JS.
 *
 * @param a First page.
 * @param b Second page.
 * @return Comparator result.
 */
function byCreatedAt(a: Page, b: Page): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Reads one page by primary key.
 *
 * @param db D1 binding.
 * @param id Page id.
 * @return The page, or null.
 */
export async function getPage(db: D1Database, id: string): Promise<Page | null> {
  if (!id) return null;
  const row = await db
    .prepare(`SELECT ${PAGE_COLUMNS} FROM pages_meta WHERE id = ?`)
    .bind(id)
    .first<PageRow>();
  return row ? rowToPage(row) : null;
}

/**
 * Lists every page a user can see: their personal pages plus their teams'.
 *
 * One indexed statement for the personal pages (idx_pages_meta_owner_id) and
 * one per chunk of team ids (idx_pages_meta_team_id), all submitted as a single
 * batch. Never a full table scan, never a JS filter over every row.
 *
 * @param db D1 binding.
 * @param userId Owner of the personal pages.
 * @param teamIds Teams the user belongs to.
 * @return Pages ordered oldest first.
 */
export async function listPagesForUser(
  db: D1Database,
  userId: string,
  teamIds: readonly string[] = [],
): Promise<Page[]> {
  const statements: D1PreparedStatement[] = [
    db
      .prepare(`
        SELECT ${PAGE_COLUMNS}
        FROM pages_meta
        WHERE scope = 'personal' AND owner_id = ?
        ORDER BY created_at ASC, id ASC
      `)
      .bind(userId),
  ];

  for (const ids of chunk(teamIds)) {
    statements.push(
      db
        .prepare(`
          SELECT ${PAGE_COLUMNS}
          FROM pages_meta
          WHERE scope = 'team' AND team_id IN (${placeholders(ids.length)})
          ORDER BY created_at ASC, id ASC
        `)
        .bind(...ids),
    );
  }

  const batches = await db.batch<PageRow>(statements);
  const seen = new Set<string>();
  const pages: Page[] = [];
  for (const result of batches) {
    for (const row of result.results ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      pages.push(rowToPage(row));
    }
  }
  return pages.sort(byCreatedAt);
}

/**
 * Lists the direct children of a page.
 *
 * @param db D1 binding.
 * @param parentId Parent page id.
 * @return Child pages in sidebar order.
 */
export async function listChildPages(db: D1Database, parentId: string): Promise<Page[]> {
  const { results } = await db
    .prepare(`
      SELECT ${PAGE_COLUMNS}
      FROM pages_meta
      WHERE parent_id = ?
      ORDER BY sort_order ASC, created_at ASC, id ASC
    `)
    .bind(parentId)
    .all<PageRow>();
  return results.map(rowToPage);
}

/**
 * Lists a page and every descendant beneath it.
 *
 * A recursive CTE walking idx_pages_meta_parent_id, so an arbitrarily deep tree
 * costs one statement instead of one statement per level. `UNION` (not
 * `UNION ALL`) is what makes a corrupted parent cycle terminate instead of
 * looping forever.
 *
 * @param db D1 binding.
 * @param rootId Page at the top of the subtree.
 * @return The root page followed by its descendants, deepest last.
 */
export async function listPageTree(db: D1Database, rootId: string): Promise<Page[]> {
  const { results } = await db
    .prepare(`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM pages_meta WHERE id = ?
        UNION
        SELECT p.id FROM pages_meta p JOIN tree t ON p.parent_id = t.id
      )
      SELECT ${PAGE_COLUMNS}
      FROM pages_meta
      WHERE id IN (SELECT id FROM tree)
      ORDER BY created_at ASC, id ASC
    `)
    .bind(rootId)
    .all<PageRow>();
  return results.map(rowToPage);
}

/** Sibling selector for ordering a new or moved page. */
export interface SiblingQuery {
  parentId: string | null;
  scope: string | null;
  ownerId: string | null;
  teamId: string | null;
}

/**
 * Lists the pages that share a parent, scope and owner (or team).
 *
 * Exists so creating or reordering a page never has to read the whole tree to
 * work out where it goes. `parent_id IS ?` binds NULL correctly, which is how
 * root-level siblings are selected.
 *
 * @param db D1 binding.
 * @param query Sibling selector.
 * @return Siblings in sidebar order.
 */
export async function listSiblingPages(db: D1Database, query: SiblingQuery): Promise<Page[]> {
  const isTeam = query.scope === 'team';
  const { results } = await db
    .prepare(`
      SELECT ${PAGE_COLUMNS}
      FROM pages_meta
      WHERE parent_id IS ?
        AND scope IS ?
        AND ${isTeam ? 'team_id IS ?' : 'owner_id IS ?'}
      ORDER BY sort_order ASC, created_at ASC, id ASC
    `)
    .bind(
      query.parentId ?? null,
      query.scope ?? null,
      (isTeam ? query.teamId : query.ownerId) ?? null,
    )
    .all<PageRow>();
  return results.map(rowToPage);
}

/**
 * Inserts one page.
 *
 * @param db D1 binding.
 * @param page Complete page row.
 * @return Nothing.
 */
export async function insertPage(db: D1Database, page: Page): Promise<void> {
  await db.prepare(insertPageSql()).bind(...insertPageValues(page)).run();
}

/**
 * INSERT statement text for pages_meta, shared with the restore path.
 *
 * @return SQL text.
 */
function insertPageSql(): string {
  return `
    INSERT INTO pages_meta(
      id, title, parent_id, type, icon, cover, scope, owner_id, team_id,
      sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
}

/**
 * Bind values for insertPageSql, in statement order.
 *
 * @param page Page to insert.
 * @return Ordered bind values.
 */
function insertPageValues(page: Page): unknown[] {
  return [
    page.id,
    page.title,
    page.parentId ?? null,
    page.type === 'database' ? 'database' : 'doc',
    page.icon ?? '',
    page.cover ?? '',
    page.scope ?? null,
    page.ownerId ?? null,
    page.teamId ?? null,
    toInt(page.order, page.createdAt),
    page.createdAt,
    page.updatedAt,
  ];
}

/** Statement builders the trash module reuses so the shapes cannot drift. */
export const pageStatements = {
  insertSql: insertPageSql,
  insertValues: insertPageValues,
};

/**
 * Updates only the given columns of one page row.
 *
 * `updated_at` is refreshed automatically unless the caller supplies it.
 * `id` is never writable.
 *
 * @param db D1 binding.
 * @param id Page id.
 * @param fields Partial patch; absent keys are left untouched.
 * @return Nothing.
 */
export async function updatePage(db: D1Database, id: string, fields: Partial<Page>): Promise<void> {
  const patch: Partial<Page> = { ...fields };
  if (patch.updatedAt === undefined) patch.updatedAt = Date.now();

  const { sql, values } = buildAssignments(
    patch as Record<string, unknown>,
    PAGE_COLUMNS_BY_FIELD,
    ['id'],
  );
  if (!sql) return;

  await db.prepare(`UPDATE pages_meta SET ${sql} WHERE id = ?`).bind(...values, id).run();
}

/**
 * Renumbers a set of pages in one batch.
 *
 * Reordering a sidebar list is the one operation that legitimately writes many
 * rows; each row is still its own single-row UPDATE.
 *
 * @param db D1 binding.
 * @param orders Page id and its new position.
 * @return Nothing.
 */
export async function setPageOrders(
  db: D1Database,
  orders: ReadonlyArray<{ id: string; order: number }>,
): Promise<void> {
  if (orders.length === 0) return;
  const now = Date.now();
  await db.batch(
    orders.map((entry) =>
      db
        .prepare('UPDATE pages_meta SET sort_order = ?, updated_at = ? WHERE id = ?')
        .bind(entry.order, now, entry.id),
    ),
  );
}

/**
 * Hard-deletes one page row.
 *
 * DANGEROUS: the delete cascades into page_content, page_history, comments,
 * comment_reactions and favorites. The user-facing delete path is
 * trashPage() in db/trash.ts, which snapshots all of that first. Use this only
 * where the data is already preserved elsewhere.
 *
 * @param db D1 binding.
 * @param id Page id.
 * @return Nothing.
 */
export async function deletePage(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM pages_meta WHERE id = ?').bind(id).run();
}

// ── Search ──

/**
 * Converts raw stored page content to searchable plain text.
 *
 * Ported verbatim from server/lib/pages.js so snippets look identical.
 *
 * @param type Page type.
 * @param raw Stored content.
 * @return Plain text to search and slice snippets from.
 */
function toSearchText(type: PageType, raw: string): string {
  if (!raw) return '';
  if (type === 'database') return raw;

  const trimmed = raw.trim();
  if (!trimmed) return '';

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record.format === 'markdown' && typeof record.content === 'string') {
        return record.content;
      }
    }
  } catch {
    // Not JSON: fall through to the structural strip below.
  }

  return raw
    .replace(/"type":"[^"]*"/g, '')
    .replace(/"text":"([^"]*)"/g, '$1')
    .replace(/[{}[\]",:]/g, ' ');
}

/**
 * Builds the snippet for one candidate row, or null when it does not match.
 *
 * The predicate is the Express one, character for character: title match wins
 * and uses the title as the snippet, otherwise the normalised content is
 * searched and a window around the hit is returned.
 *
 * @param page Candidate page.
 * @param rawContent Stored content for that page.
 * @param query Raw user query.
 * @return Snippet, or null when the row does not really match.
 */
function buildSnippet(page: Page, rawContent: string, query: string): string | null {
  const q = query.toLowerCase();

  if (page.title.toLowerCase().includes(q)) return page.title;

  const searchText = toSearchText(page.type, rawContent);
  const idx = searchText.toLowerCase().indexOf(q);
  if (idx === -1) return null;

  const start = Math.max(0, idx - SNIPPET_LEAD);
  const end = Math.min(searchText.length, idx + query.length + SNIPPET_TRAIL);
  return (
    (start > 0 ? '...' : '') +
    searchText.slice(start, end) +
    (end < searchText.length ? '...' : '')
  );
}

/** One search hit: the page plus the text fragment that matched. */
export interface PageSearchResult {
  page: Page;
  snippet: string;
}

/**
 * Searches pages by title and content, scoped to what the user may see.
 *
 * Scoping and matching both happen in SQL — one statement joining page_content,
 * with the personal/team predicate inlined — so the Worker never reads a page
 * it is not allowed to return and never issues one query per page. Only the
 * rows that survive that filter are normalised in JS to produce the snippet.
 *
 * Two documented consequences of pushing the match into SQL:
 *  - D1 caps a LIKE pattern at 50 bytes, so a longer query is truncated to its
 *    first characters (see likeContains) and therefore matches more broadly
 *    than an exact substring test would; the JS pass drops the extra rows.
 *  - The SQL pass matches the *stored* content, while the snippet pass matches
 *    the *normalised* content. A query that only appears after normalisation
 *    (for example spanning a stripped `"type":"…"` attribute, or containing a
 *    character that is backslash-escaped inside the stored JSON) is missed.
 *    The Express version found those; the trade is not reading every page's
 *    content into the Worker on every keystroke.
 *
 * @param db D1 binding.
 * @param query Raw search text; empty returns no rows.
 * @param userId Caller's user id.
 * @param teamIds Teams the caller belongs to.
 * @param limit Maximum results.
 * @return Matching pages with their snippets, oldest first.
 */
export async function searchPages(
  db: D1Database,
  query: string,
  userId: string,
  teamIds: readonly string[] = [],
  limit = SEARCH_LIMIT_DEFAULT,
): Promise<PageSearchResult[]> {
  const trimmed = (query || '').trim();
  if (!trimmed) return [];

  const pattern = likeContains(trimmed);
  const safeLimit = Math.max(1, Math.min(toInt(limit, SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX));

  // One statement is the normal case. A user in more than 50 teams needs the
  // team list chunked to stay under D1's 100-parameter cap, which costs one
  // extra statement per chunk; the results are merged and de-duplicated below.
  const teamChunks = chunk(teamIds);
  const scopeVariants: Array<{ sql: string; values: unknown[] }> =
    teamChunks.length === 0
      ? [{ sql: "(p.scope = 'personal' AND p.owner_id = ?)", values: [userId] }]
      : teamChunks.map((ids) => ({
          sql:
            "((p.scope = 'personal' AND p.owner_id = ?) OR " +
            `(p.scope = 'team' AND p.team_id IN (${placeholders(ids.length)})))`,
          values: [userId, ...ids],
        }));

  const statements = scopeVariants.map((variant) =>
    db
      .prepare(`
        SELECT ${PAGE_COLUMNS_JOINED}, c.content AS content
        FROM pages_meta p
        LEFT JOIN page_content c ON c.page_id = p.id
        WHERE ${variant.sql}
          AND (p.title LIKE ? ESCAPE '\\' OR c.content LIKE ? ESCAPE '\\')
        ORDER BY p.created_at ASC, p.id ASC
        LIMIT ?
      `)
      .bind(...variant.values, pattern, pattern, safeLimit),
  );

  const batches = await db.batch<PageWithContentRow>(statements);
  const seen = new Set<string>();
  const hits: PageSearchResult[] = [];

  for (const result of batches) {
    for (const row of result.results ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const page = rowToPage(row);
      const snippet = buildSnippet(page, row.content ?? '', trimmed);
      if (snippet === null) continue;
      hits.push({ page, snippet });
    }
  }

  hits.sort((a, b) => byCreatedAt(a.page, b.page));
  return hits.slice(0, safeLimit);
}

// ── Content ──

/**
 * Reads the stored content of one page.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @return Content row, or null when the page has never been saved.
 */
export async function getPageContent(db: D1Database, pageId: string): Promise<PageContent | null> {
  const row = await db
    .prepare('SELECT page_id, type, content, updated_at FROM page_content WHERE page_id = ?')
    .bind(pageId)
    .first<PageContentRow>();
  if (!row) return null;
  return {
    pageId: row.page_id,
    type: row.type === 'database' ? 'database' : 'doc',
    content: row.content ?? '',
    updatedAt: toInt(row.updated_at, 0),
  };
}

/**
 * Writes the content of one page.
 *
 * Does not touch pages_meta.updated_at — the caller decides whether a content
 * save also counts as a metadata change, exactly as the Express version did.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param type Content type.
 * @param content Serialized content.
 * @return Nothing.
 */
export async function setPageContent(
  db: D1Database,
  pageId: string,
  type: PageType,
  content: string,
): Promise<void> {
  await db
    .prepare(`
      INSERT INTO page_content(page_id, type, content, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(page_id) DO UPDATE SET
        type = excluded.type,
        content = excluded.content,
        updated_at = excluded.updated_at
    `)
    .bind(pageId, type === 'database' ? 'database' : 'doc', content ?? '', Date.now())
    .run();
}

// ── History ──

/**
 * Lists the stored versions of a page, newest first.
 *
 * Content is deliberately not selected: the list view only needs filenames, and
 * a page keeps up to 20 full document snapshots.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @return Versions, newest first.
 */
export async function listHistory(db: D1Database, pageId: string): Promise<HistoryVersion[]> {
  const { results } = await db
    .prepare(`
      SELECT page_id, filename, created_at
      FROM page_history
      WHERE page_id = ?
      ORDER BY filename DESC
    `)
    .bind(pageId)
    .all<PageHistoryRow>();
  return results.map((row) => ({
    pageId: row.page_id,
    filename: row.filename,
    createdAt: toInt(row.created_at, 0),
  }));
}

/**
 * Reads one stored version including its content.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param filename Version filename.
 * @return Version with content, or null.
 */
export async function getHistoryVersion(
  db: D1Database,
  pageId: string,
  filename: string,
): Promise<(HistoryVersion & { content: string }) | null> {
  const row = await db
    .prepare(`
      SELECT page_id, filename, content, created_at
      FROM page_history
      WHERE page_id = ? AND filename = ?
    `)
    .bind(pageId, filename)
    .first<PageHistoryRow & { content: string }>();
  if (!row) return null;
  return {
    pageId: row.page_id,
    filename: row.filename,
    content: row.content ?? '',
    createdAt: toInt(row.created_at, 0),
  };
}

/**
 * Stores one version of a page.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param filename Version filename (an ISO timestamp with separators replaced).
 * @param content Document content at that moment.
 * @param createdAt Timestamp, defaulting to now; the restore path replays the
 *   original value so a round trip through the trash preserves history dates.
 * @return Nothing.
 */
export async function addHistoryVersion(
  db: D1Database,
  pageId: string,
  filename: string,
  content: string,
  createdAt: number = Date.now(),
): Promise<void> {
  await db
    .prepare(`
      INSERT INTO page_history(page_id, filename, content, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(page_id, filename) DO UPDATE SET
        content = excluded.content,
        created_at = excluded.created_at
    `)
    .bind(pageId, filename, content ?? '', createdAt)
    .run();
}

/**
 * Drops every version of a page beyond the newest `keep`.
 *
 * One statement: the subselect picks the survivors, the delete removes the
 * rest. The Express version listed every version and issued one DELETE per
 * doomed row.
 *
 * @param db D1 binding.
 * @param pageId Page id.
 * @param keep Number of newest versions to retain.
 * @return Nothing.
 */
export async function pruneHistory(
  db: D1Database,
  pageId: string,
  keep: number = HISTORY_KEEP_DEFAULT,
): Promise<void> {
  const safeKeep = Math.max(0, toInt(keep, HISTORY_KEEP_DEFAULT));
  await db
    .prepare(`
      DELETE FROM page_history
      WHERE page_id = ?
        AND filename NOT IN (
          SELECT filename FROM page_history
          WHERE page_id = ?
          ORDER BY filename DESC
          LIMIT ?
        )
    `)
    .bind(pageId, pageId, safeKeep)
    .run();
}
