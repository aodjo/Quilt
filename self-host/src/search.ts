import type { Page } from '../../worker/src/types';
import { parseContent, isParseError } from '../../client/src/lib/editor/serialization';
import { contentToText } from '../../client/src/lib/editor/inline';
import type { SqliteDatabase } from './storage';
import { normalizeSearch, originalSearchOffset } from '../../client/src/lib/searchText';
import { normalizeDatabase } from '../../worker/src/lib/database';
import { evaluateDatabase } from '../../worker/src/lib/database-formula';

const pattern = (value: string) => value.replace(/[\\%_]/g, '\\$&');

function displayedText(db: SqliteDatabase, pageId: string, content: string, type: string): string {
  if (type === 'database') {
    try {
      const data = normalizeDatabase(JSON.parse(content)),
        title = data.schema.properties.find((property) => property.type === 'title')!;
      const children = db.sqlite
        .prepare(
          "SELECT child.id,child.title FROM pages_meta child JOIN pages_meta parent ON parent.id=child.parent_id WHERE child.parent_id=? AND child.workspace_id IS parent.workspace_id AND child.type='doc' AND child.wrapped_key IS NULL",
        )
        .all(pageId);
      const titles = new Map(children.map((row) => [String(row.id), String(row.title)]));
      for (const row of data.rows)
        if (row.pageId && titles.has(row.pageId)) row.cells[title.id] = titles.get(row.pageId)!;
      const computed = evaluateDatabase(data, { [pageId]: data }).computed;
      const names = data.schema.properties.map((property) => property.name);
      const cells = data.rows.flatMap((row) =>
        data.schema.properties.flatMap((property) => {
          if (['relation', 'person', 'created_by', 'last_edited_by'].includes(property.type))
            return [];
          const value = ['formula', 'rollup'].includes(property.type)
            ? computed[row.id]?.[property.id]
            : row.cells[property.id];
          const values = Array.isArray(value) ? value : [value];
          return values.map(
            (value) =>
              property.options?.find((option) => option.id === value)?.name ??
              (typeof value === 'string' || typeof value === 'number' ? String(value) : ''),
          );
        }),
      );
      return [...names, ...cells].join('\n');
    } catch {
      return '';
    }
  }
  const blocks = parseContent(content);
  if (isParseError(blocks)) return '';
  const visit = (list: typeof blocks): string =>
    list
      .map((block) =>
        [
          contentToText(block.content),
          block.type === 'mathBlock'
            ? block.props.latex
            : block.type === 'urlEmbed'
              ? block.props.url
              : '',
          visit(block.children),
        ]
          .filter(Boolean)
          .join('\n'),
      )
      .join('\n');
  return visit(blocks);
}

/** Only currently enumerable, unencrypted pages can enter a search response. */
export function searchPages(db: SqliteDatabase, visible: Page[], params: URLSearchParams) {
  const pages = visible.filter((page) => !page.wrappedKey);
  const ids = JSON.stringify(pages.map((page) => page.id));
  const query = normalizeSearch((params.get('q') ?? '').slice(0, 100));
  const terms = query.split(' ').filter(Boolean).slice(0, 12);
  const titleOnly = params.get('titleOnly') === '1';
  const kind = ['doc', 'database'].includes(params.get('type') ?? '') ? params.get('type') : null;
  const days = ['7', '30'].includes(params.get('days') ?? '') ? Number(params.get('days')) : 0;
  db.sqlite.function('quilt_search_normalize', (value) => normalizeSearch(String(value ?? '')));
  // SQL triggers invalidate this cache for REST, database and CRDT writes alike.
  if (terms.length && !titleOnly) {
    const dirty = db.sqlite
      .prepare(
        `SELECT s.page_id,p.type,c.content FROM page_search_text s JOIN pages_meta p ON p.id=s.page_id
      LEFT JOIN page_content c ON c.page_id=p.id WHERE s.dirty=1 AND p.id IN (SELECT value FROM json_each(?))`,
      )
      .all(ids);
    if (dirty.length)
      db.atomic(() => {
        const update = db.sqlite.prepare(
          'UPDATE page_search_text SET content=?,normalized=?,dirty=0 WHERE page_id=?',
        );
        for (const row of dirty) {
          const text = displayedText(
            db,
            String(row.page_id),
            String(row.content ?? ''),
            String(row.type),
          );
          update.run(text, normalizeSearch(text), row.page_id);
        }
      });
  }
  const filters = ['p.id IN (SELECT value FROM json_each(?))', 'p.wrapped_key IS NULL'];
  const values: Array<string | number | null> = [ids];
  if (kind) {
    filters.push('p.type=?');
    values.push(kind);
  }
  if (days) {
    filters.push('MAX(p.updated_at,COALESCE(c.updated_at,0))>=?');
    values.push(Date.now() - days * 86400000);
  }
  for (const term of terms) {
    filters.push(
      titleOnly
        ? "quilt_search_normalize(p.title) LIKE ? ESCAPE '\\'"
        : "(quilt_search_normalize(p.title) LIKE ? ESCAPE '\\' OR s.normalized LIKE ? ESCAPE '\\')",
    );
    values.push(`%${pattern(term)}%`);
    if (!titleOnly) values.push(`%${pattern(term)}%`);
  }
  const orders: Record<string, string> = {
    'edited-desc': 'updatedAt DESC',
    'edited-asc': 'updatedAt ASC',
    'created-desc': 'p.created_at DESC',
    'created-asc': 'p.created_at ASC',
  };
  const requestedSort = params.get('sort') ?? '';
  const order = Object.hasOwn(orders, requestedSort) ? orders[requestedSort] : undefined;
  const titleTerms = terms
    .map(() => "quilt_search_normalize(p.title) LIKE ? ESCAPE '\\'")
    .join(' AND ');
  const ranking = terms.length
    ? `CASE WHEN quilt_search_normalize(p.title)=? THEN 0 WHEN quilt_search_normalize(p.title) LIKE ? ESCAPE '\\' THEN 1 WHEN quilt_search_normalize(p.title) LIKE ? ESCAPE '\\' THEN 2 WHEN (${titleTerms}) THEN 3 ELSE 4 END,`
    : '';
  const rankValues =
    terms.length && !order
      ? [
          query,
          `${pattern(query)}%`,
          `%${pattern(query)}%`,
          ...terms.map((term) => `%${pattern(term)}%`),
        ]
      : [];
  const select = `SELECT p.id,p.title,p.type,p.icon,p.parent_id AS parentId,p.created_at AS createdAt,
    MAX(p.updated_at,COALESCE(c.updated_at,0)) AS updatedAt,s.content FROM pages_meta p LEFT JOIN page_content c ON c.page_id=p.id
    LEFT JOIN page_search_text s ON s.page_id=p.id`;
  const limit = terms.length || kind || days || order ? 50 : 20;
  const rows = db.sqlite
    .prepare(
      `${select} WHERE ${filters.join(' AND ')} ORDER BY ${order || `${ranking} updatedAt DESC`},p.id LIMIT ?`,
    )
    .all(...values, ...rankValues, limit + 1);
  const byId = new Map(pages.map((page) => [page.id, page]));
  const result = (row: Record<string, unknown>) => {
    const ancestors: string[] = [],
      seen = new Set<string>();
    let parent = byId.get(String(row.parentId));
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      ancestors.unshift(parent.title);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    const text = String(row.content ?? '').replace(/\s+/g, ' ');
    const lower = normalizeSearch(text);
    const position = terms
      .map((term) => lower.indexOf(term))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b)[0];
    const start = Math.max(
      0,
      (position === undefined ? 0 : originalSearchOffset(text, position)) - 40,
    );
    return {
      id: String(row.id),
      title: String(row.title),
      type: String(row.type),
      icon: String(row.icon ?? ''),
      updatedAt: Number(row.updatedAt),
      createdAt: Number(row.createdAt),
      path: ancestors.join(' / '),
      snippet:
        terms.length && !titleOnly && position !== undefined
          ? `${start ? '…' : ''}${text.slice(start, start + 180)}${text.length > start + 180 ? '…' : ''}`
          : '',
    };
  };
  const recentIds = (params.get('recent') ?? '')
    .split(',')
    .filter((id) => byId.has(id))
    .slice(0, 12);
  const recent =
    !terms.length && !kind && !days && !titleOnly && !order && recentIds.length
      ? db.sqlite
          .prepare(`${select} WHERE p.id IN (SELECT value FROM json_each(?))`)
          .all(JSON.stringify(recentIds))
          .map(result)
          .sort((a, b) => recentIds.indexOf(a.id) - recentIds.indexOf(b.id))
      : [];
  return { results: rows.slice(0, limit).map(result), recent, hasMore: rows.length > limit };
}
