import { Hono, type Context } from 'hono';
import { customAlphabet } from 'nanoid';
import type { AppEnv, Page } from '../types';
import type { DbData, DbMutation, DbProperty, DbRow } from '../lib/database-types';
import { normalizeDatabase, applyDatabaseMutation, DatabaseValidationError } from '../lib/database';
import { evaluateDatabase } from '../lib/database-formula';
import { getPage, getPageContent } from '../db/pages';
import { pagePermission, permissionRank } from '../db/permissions';

export const databaseRouter = new Hono<AppEnv>();
const newId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);
class HttpError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}
const deny = (message: string, status: 400 | 403 | 404 | 409 = 400): never => {
  throw new HttpError(message, status);
};
const titleProperty = (data: DbData) =>
  data.schema.properties.find((property) => property.type === 'title')!;
const rowTitle = (data: DbData, row: DbRow) => String(row.cells[titleProperty(data).id] ?? '');
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function readBody(c: Context<AppEnv>): Promise<unknown> {
  const body = await c.req.text();
  if (new TextEncoder().encode(body).byteLength > 4 * 1024 * 1024)
    return deny('Database is too large');
  try {
    return JSON.parse(body);
  } catch {
    return deny('Invalid JSON');
  }
}
async function allowed(c: Context<AppEnv>, databaseId: string, write = false): Promise<Page> {
  const page = await getPage(c.env.DB, databaseId);
  if (!page) return deny('Database not found', 404);
  if (permissionRank(await pagePermission(c.env.DB, c.get('userId'), page)) < (write ? 3 : 1))
    return deny('Access denied', 403);
  if (page.type !== 'database') return deny('Database not found', 404);
  if (page.wrappedKey) return deny('Encrypted databases cannot be edited by the server', 409);
  return page;
}
async function stored(c: Context<AppEnv>, page: Page) {
  const content = await getPageContent(c.env.DB, page.id);
  if (!content || content.type !== 'database') return deny('Database content not found', 404);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.content);
  } catch {
    return deny('Stored database is invalid', 409);
  }
  try {
    const data = { ...normalizeDatabase(parsed), title: page.title };
    const ids = data.rows.flatMap((row) => (row.pageId ? [row.pageId] : []));
    if (ids.length) {
      const children = await c.env.DB.prepare(
        "SELECT id,title FROM pages_meta WHERE parent_id=? AND workspace_id IS ? AND type='doc' AND wrapped_key IS NULL AND id IN(SELECT value FROM json_each(?))",
      )
        .bind(page.id, page.workspaceId ?? null, JSON.stringify(ids))
        .all<{ id: string; title: string }>();
      const titles = new Map(children.results.map((child) => [child.id, child.title]));
      const property = titleProperty(data).id;
      for (const row of data.rows)
        if (row.pageId && titles.has(row.pageId)) row.cells[property] = titles.get(row.pageId)!;
    }
    return { raw: content.content, content, data };
  } catch (error) {
    return deny(error instanceof Error ? error.message : 'Stored database is invalid', 409);
  }
}
async function relatedDatabase(
  c: Context<AppEnv>,
  page: Page,
  targetId: string,
): Promise<DbData | null> {
  const target = await getPage(c.env.DB, targetId);
  if (
    !target ||
    target.type !== 'database' ||
    target.wrappedKey ||
    target.workspaceId !== page.workspaceId ||
    !(await pagePermission(c.env.DB, c.get('userId'), target))
  )
    return null;
  try {
    return (await stored(c, target)).data;
  } catch {
    return null;
  }
}
async function decorate(c: Context<AppEnv>, page: Page, data: DbData): Promise<DbData> {
  const related: Record<string, DbData> = { [page.id]: data };
  const options: NonNullable<DbData['relationOptions']> = {};
  const queue = [data],
    attempted = new Set([page.id]);
  // Resolve nested formula/rollup dependencies under the same viewer's ACL.
  // Count denied/missing targets too, so a hostile graph cannot amplify reads.
  for (let cursor = 0; cursor < queue.length && cursor < 32; cursor++) {
    for (const prop of queue[cursor]!.schema.properties)
      if (prop.relation) {
        const targetId = prop.relation.databaseId;
        if (attempted.has(targetId) || attempted.size >= 32) continue;
        attempted.add(targetId);
        const target = await relatedDatabase(c, page, targetId);
        if (target) {
          related[targetId] = target;
          queue.push(target);
        }
      }
  }
  for (const prop of data.schema.properties)
    if (prop.relation) {
      const target = related[prop.relation.databaseId];
      if (target)
        options[prop.id] = target.rows.map((row) => ({ id: row.id, title: rowTitle(target, row) }));
    }
  const permission = await pagePermission(c.env.DB, c.get('userId'), page);
  if (!permission) deny('Access denied', 403);
  const rowIcons: Record<string, string> = {};
  const childIds = data.rows.flatMap((row) => (row.pageId ? [row.pageId] : []));
  if (
    childIds.length &&
    data.views.some((view) => view.type === 'table' && view.showPageIcons !== false)
  ) {
    const children = await c.env.DB.prepare(
      "SELECT id,icon FROM pages_meta WHERE parent_id=? AND workspace_id IS ? AND type='doc' AND wrapped_key IS NULL AND scope IN ('personal','team') AND icon<>'' AND id IN(SELECT value FROM json_each(?))",
    )
      .bind(page.id, page.workspaceId ?? null, JSON.stringify(childIds))
      .all<{ id: string; icon: string }>();
    const icons = new Map(children.results.map((child) => [child.id, child.icon]));
    for (const row of data.rows) {
      const icon = row.pageId && icons.get(row.pageId);
      if (icon) rowIcons[row.id] = icon;
    }
  }
  return {
    ...data,
    ...evaluateDatabase(data, related),
    relationOptions: options,
    rowIcons,
    permission: permission!,
  };
}
async function validateReferences(c: Context<AppEnv>, page: Page, next: DbData, previous: DbData) {
  const targets = new Map<string, DbData | null>();
  const resolve = async (property: DbProperty) => {
    const targetId = property.relation!.databaseId;
    if (!targets.has(targetId)) targets.set(targetId, await relatedDatabase(c, page, targetId));
    return targets.get(targetId)!;
  };
  for (const prop of next.schema.properties) {
    const old = previous.schema.properties.find((entry) => entry.id === prop.id);
    if (prop.relation) {
      const changed = !equal(old?.relation, prop.relation);
      const target = await resolve(prop);
      const changedRows = next.rows.filter(
        (row) =>
          changed ||
          !equal(
            previous.rows.find((entry) => entry.id === row.id)?.cells[prop.id],
            row.cells[prop.id],
          ),
      );
      if (
        !target &&
        (changed || changedRows.some((row) => (row.cells[prop.id] as string[] | undefined)?.length))
      )
        deny('Related database is not accessible', 403);
      if (target) {
        const rows = new Set(target.rows.map((row) => row.id));
        for (const row of changedRows)
          for (const reference of (row.cells[prop.id] as string[]) ?? [])
            if (!rows.has(reference)) deny('Related row not found');
      }
    }
    const oldRelation = old?.rollup
      ? previous.schema.properties.find((entry) => entry.id === old.rollup!.relationPropertyId)
          ?.relation
      : undefined;
    const newRelation = prop.rollup
      ? next.schema.properties.find((entry) => entry.id === prop.rollup!.relationPropertyId)
          ?.relation
      : undefined;
    if (prop.rollup && (!equal(old?.rollup, prop.rollup) || !equal(oldRelation, newRelation))) {
      const relation = next.schema.properties.find(
        (entry) => entry.id === prop.rollup!.relationPropertyId,
      )!;
      const target = await resolve(relation);
      if (!target) deny('Related database is not accessible', 403);
      if (!target!.schema.properties.some((entry) => entry.id === prop.rollup!.propertyId))
        deny('Rollup property not found');
    }
    if (prop.type === 'person' || prop.type === 'file')
      for (const row of next.rows) {
        if (
          equal(
            previous.rows.find((entry) => entry.id === row.id)?.cells[prop.id],
            row.cells[prop.id],
          )
        )
          continue;
        for (const value of (row.cells[prop.id] as string[]) ?? []) {
          if (prop.type === 'person') {
            const user = await c.env.DB.prepare(
              `SELECT u.id FROM users u WHERE u.id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM workspace_members WHERE user_id=u.id AND workspace_id=?) OR EXISTS(SELECT 1 FROM page_permissions WHERE user_id=u.id AND page_id=?) OR u.id=?)`,
            )
              .bind(
                value,
                page.workspaceId ?? null,
                page.workspaceId ?? null,
                page.id,
                page.ownerId,
              )
              .first();
            if (!user) deny('Person is not available in this workspace');
          } else if (value.startsWith('/uploads/')) {
            const asset = await c.env.DB.prepare(
              'SELECT workspace_id FROM uploaded_assets WHERE asset_key=?',
            )
              .bind(value.slice('/uploads/'.length))
              .first<{ workspace_id: string | null }>();
            if (asset?.workspace_id && asset.workspace_id !== page.workspaceId)
              deny('File belongs to another workspace', 403);
          }
        }
      }
  }
  for (const row of next.rows)
    if (row.pageId) {
      const old = previous.rows.find((entry) => entry.id === row.id);
      if (old?.pageId !== row.pageId) deny('Row page references are assigned by the server');
      const child = await getPage(c.env.DB, row.pageId);
      if (
        child &&
        (child.parentId !== page.id ||
          child.workspaceId !== page.workspaceId ||
          child.type !== 'doc')
      )
        deny('Invalid row page reference');
    }
}
const gate = 'EXISTS(SELECT 1 FROM page_content WHERE page_id=? AND content=?)';
interface Child {
  pageId: string;
  row: DbRow;
  content: string;
  title?: string;
}

/** Every side effect is gated on this exact CAS commit, including trash snapshots. */
async function commit(
  c: Context<AppEnv>,
  page: Page,
  old: Awaited<ReturnType<typeof stored>>,
  next: DbData,
  children: Child[] = [],
  recordEdit = true,
): Promise<boolean> {
  const now = Date.now(),
    token = crypto.randomUUID(),
    serialized = JSON.stringify({ ...next, _commit: token });
  if (new TextEncoder().encode(serialized).byteLength > 4 * 1024 * 1024)
    deny('Database is too large');
  const db = c.env.DB;
  const condition = [page.id, serialized];
  const removedRows = old.data.rows.filter(
    (row) => !next.rows.some((entry) => entry.id === row.id),
  );
  for (const row of removedRows)
    if (!row.pageId) {
      row.pageId = newId();
      children.push({ pageId: row.pageId, row, content: '', title: rowTitle(old.data, row) });
    }
  const destructive =
    removedRows.length > 0 ||
    old.data.schema.properties.some(
      (prop) => next.schema.properties.find((entry) => entry.id === prop.id)?.type !== prop.type,
    ) ||
    old.data.views.some((view) => !next.views.some((entry) => entry.id === view.id));
  const titleChanges = next.rows.filter(
    (row) =>
      row.pageId &&
      !children.some((child) => child.pageId === row.pageId) &&
      rowTitle(next, row) !==
        rowTitle(old.data, old.data.rows.find((entry) => entry.id === row.id) ?? row),
  );
  const childPreconditions = titleChanges
    .map(() => 'AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND parent_id=? AND title<>?)')
    .join(' ');
  const childValues = titleChanges.flatMap((row) => [
    row.pageId!,
    page.id,
    rowTitle(old.data, old.data.rows.find((entry) => entry.id === row.id)!),
  ]);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE page_content SET content=?,updated_at=? WHERE page_id=? AND type='database' AND content=? ${childPreconditions}`,
      )
      .bind(serialized, recordEdit ? now : old.content.updatedAt, page.id, old.raw, ...childValues),
  ];
  if (recordEdit) {
    statements.push(
      db
        .prepare(`UPDATE pages_meta SET updated_at=? WHERE id=? AND ${gate}`)
        .bind(now, page.id, ...condition),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO page_history(page_id,filename,content,created_at) SELECT ?,?,?,? WHERE ${gate} AND (? OR NOT EXISTS(SELECT 1 FROM page_history WHERE page_id=? AND created_at>?))`,
        )
        .bind(
          page.id,
          `${now}-${token}.json`,
          old.raw,
          now,
          ...condition,
          destructive ? 1 : 0,
          page.id,
          now - 30000,
        ),
    );
    statements.push(
      db
        .prepare(
          `DELETE FROM page_history WHERE page_id=? AND ${gate} AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT 20)`,
        )
        .bind(page.id, ...condition, page.id),
    );
  }
  for (const child of children) {
    statements.push(
      db
        .prepare(
          `INSERT INTO pages_meta(id,title,parent_id,type,icon,cover,scope,owner_id,team_id,workspace_id,sort_order,wrapped_key,created_at,updated_at)
      SELECT ?,?,?,'doc','','',?,?,?,?,?,NULL,?,? WHERE ${gate}`,
        )
        .bind(
          child.pageId,
          child.title ?? rowTitle(next, child.row),
          page.id,
          page.scope,
          page.ownerId,
          page.teamId,
          page.workspaceId ?? null,
          Math.max(0, next.rows.indexOf(child.row)),
          Date.parse(child.row.createdAt) || now,
          Date.parse(child.row.updatedAt) || now,
          ...condition,
        ),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO page_content(page_id,type,content,updated_at) SELECT ?,'doc',?,? WHERE ${gate}`,
        )
        .bind(child.pageId, child.content, Date.parse(child.row.updatedAt) || now, ...condition),
    );
    statements.push(
      db
        .prepare(
          `INSERT INTO page_access_settings(page_id,general_access,permission) SELECT ?,'restricted','view' WHERE ${gate}`,
        )
        .bind(child.pageId, ...condition),
    );
  }
  for (const row of titleChanges) {
    statements.push(
      db
        .prepare(
          `UPDATE pages_meta SET title=?,updated_at=? WHERE id=? AND parent_id=? AND ${gate}`,
        )
        .bind(rowTitle(next, row), now, row.pageId, page.id, ...condition),
    );
  }
  const removed = removedRows.filter((row) => row.pageId);
  if (removed.length)
    statements.push(
      ...trashChildren(db, page.id, serialized, removed, old.data.schema.properties, token, now),
    );
  const results = await db.batch(statements);
  return Number(results[0]!.meta.changes) === 1;
}
function trashChildren(
  db: D1Database,
  parentId: string,
  serialized: string,
  rows: DbRow[],
  properties: DbProperty[],
  token: string,
  now: number,
): D1PreparedStatement[] {
  const condition = [parentId, serialized],
    roots = rows.map((row) => row.pageId!);
  const rowSnapshots = JSON.stringify(Object.fromEntries(rows.map((row) => [row.pageId!, row])));
  const subtree = `WITH RECURSIVE subtree(id) AS(SELECT id FROM pages_meta WHERE id IN(SELECT value FROM json_each(?)) AND parent_id=? UNION SELECT p.id FROM pages_meta p JOIN subtree s ON p.parent_id=s.id) SELECT id FROM subtree`;
  const selected = `json_extract(page_meta_json,'$._databaseDeletion')=?`;
  const metadata = `json_object('id',p.id,'title',p.title,'parentId',p.parent_id,'type',p.type,'icon',p.icon,'cover',p.cover,'scope',p.scope,'ownerId',p.owner_id,'teamId',p.team_id,'workspaceId',p.workspace_id,'order',p.sort_order,'wrappedKey',p.wrapped_key,'createdAt',p.created_at,'updatedAt',p.updated_at,'_databaseDeletion',?,'_databaseId',?,'_databaseProperties',json(?),'_databaseRow',json(COALESCE((SELECT value FROM json_each(?) WHERE key=p.id),'null')))`;
  return [
    db
      .prepare(
        `INSERT INTO trash_meta(trash_id,page_id,page_meta_json,comments_json,reactions_json,favorites_json,history_json,deleted_at)
      SELECT lower(hex(randomblob(11))),p.id,${metadata},
      (SELECT json_group_array(json_object('pageId',page_id,'id',comment_id,'text',text,'authorId',author_id,'authorName',author_name,'createdAt',created_at,'parentId',parent_id,'resolved',resolved,'reactions',json('[]'))) FROM comments WHERE page_id=p.id),
      (SELECT json_group_array(json_object('pageId',page_id,'commentId',comment_id,'emoji',emoji,'userId',user_id,'userName',user_name)) FROM comment_reactions WHERE page_id=p.id),
      (SELECT json_group_array(json_object('pageId',page_id,'userId',user_id,'position',position,'createdAt',created_at)) FROM favorites WHERE page_id=p.id),
      (SELECT json_group_array(json_object('filename',filename,'content',content,'createdAt',created_at)) FROM page_history WHERE page_id=p.id),?
      FROM pages_meta p WHERE p.id IN(${subtree}) AND ${gate}`,
      )
      .bind(
        token,
        parentId,
        JSON.stringify(properties),
        rowSnapshots,
        now,
        JSON.stringify(roots),
        parentId,
        ...condition,
      ),
    db
      .prepare(
        `INSERT INTO trash_content(trash_id,type,content,deleted_at) SELECT t.trash_id,c.type,c.content,? FROM page_content c JOIN trash_meta t ON t.page_id=c.page_id WHERE ${selected} AND ${gate}`,
      )
      .bind(now, token, ...condition),
    db
      .prepare(
        `INSERT OR IGNORE INTO page_access_settings(page_id,general_access,permission) SELECT page_id,'restricted','view' FROM trash_meta WHERE ${selected} AND ${gate}`,
      )
      .bind(token, ...condition),
    db
      .prepare(
        `DELETE FROM pages_meta WHERE id IN(SELECT page_id FROM trash_meta WHERE ${selected}) AND ${gate}`,
      )
      .bind(token, ...condition),
  ];
}
function errorResponse(c: Context<AppEnv>, error: unknown) {
  if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
  if (error instanceof DatabaseValidationError) return c.json({ error: error.message }, 400);
  throw error;
}
databaseRouter.get('/:id', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'));
    const { data } = await stored(c, page);
    c.header('ETag', `"db-${data.revision}"`);
    c.header('Cache-Control', 'no-store');
    return c.json(await decorate(c, page, data));
  } catch (error) {
    return errorResponse(c, error);
  }
});
async function mutate(c: Context<AppEnv>, action: DbMutation, databaseId = c.req.param('id')!) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = await allowed(c, databaseId, true),
      old = await stored(c, page);
    const next = applyDatabaseMutation(old.data, action, c.get('userId'));
    if (next.revision === old.data.revision) return { page, data: old.data };
    await validateReferences(c, page, next, old.data);
    const children: Child[] = [];
    if (action.type === 'row.duplicate') {
      const source = old.data.rows.find((row) => row.id === action.id)!;
      if (source.pageId) {
        const child = await getPage(c.env.DB, source.pageId);
        if (
          !child ||
          child.parentId !== page.id ||
          child.workspaceId !== page.workspaceId ||
          child.wrappedKey ||
          !(await pagePermission(c.env.DB, c.get('userId'), child))
        )
          deny('Row page is not available', 409);
        const row = next.rows.find((row) => row.id === action.newId)!;
        row.pageId = newId();
        children.push({
          pageId: row.pageId,
          row,
          content: (await getPageContent(c.env.DB, source.pageId))?.content ?? '',
        });
      }
    }
    if (await commit(c, page, old, next, children)) return { page, data: next };
  }
  return deny('The database changed repeatedly. Please retry.', 409);
}
async function linkedRowPage(
  c: Context<AppEnv>,
  page: Page,
): Promise<{ databaseId: string; rowId: string } | null> {
  if (!page.parentId || page.type !== 'doc') return null;
  const parent = await getPage(c.env.DB, page.parentId);
  if (!parent || parent.type !== 'database') return null;
  const content = await getPageContent(c.env.DB, parent.id);
  if (!content || parent.wrappedKey) return deny('The parent database is not available', 409);
  let data: DbData;
  try {
    data = normalizeDatabase(JSON.parse(content.content));
  } catch {
    return deny('The parent database is invalid. Restore it before changing its pages.', 409);
  }
  const row = data.rows.find((row) => row.pageId === page.id);
  return row ? { databaseId: parent.id, rowId: row.id } : null;
}

/** Generic page trash must use the database's row deletion transaction. */
export async function deleteDatabaseRowPage(
  c: Context<AppEnv>,
  page: Page,
): Promise<Response | null> {
  try {
    const linked = await linkedRowPage(c, page);
    if (!linked) return null;
    const result = await mutate(c, { type: 'row.delete', id: linked.rowId }, linked.databaseId);
    return c.json({ success: true, revision: result.data.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
}

/** A generic reparent would leave the row's canonical page mapping dangling. */
export async function rejectDatabaseRowPageMove(
  c: Context<AppEnv>,
  page: Page,
  nextParentId: string | null,
): Promise<Response | null> {
  if (nextParentId === page.parentId) return null;
  try {
    return (await linkedRowPage(c, page))
      ? c.json(
          {
            error:
              'Database row pages must remain in their database. Move the row through database views.',
          },
          409,
        )
      : null;
  } catch (error) {
    return errorResponse(c, error);
  }
}

databaseRouter.post('/:id/mutate', async (c) => {
  try {
    const result = await mutate(c, (await readBody(c)) as DbMutation);
    return c.json(await decorate(c, result.page, result.data));
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.put('/:id', async (c) => {
  try {
    const page = await allowed(c, c.req.param('id'), true);
    const body = await readBody(c),
      normalized = normalizeDatabase(body);
    const raw = body as Record<string, unknown>;
    const expected = c.req.header('If-Match')?.replace(/^"db-|"$/g, '') ?? raw.revision ?? 0;
    const old = await stored(c, page);
    if (Number(expected) !== old.data.revision)
      deny('The database changed. Reload before replacing it.', 409);
    for (const row of normalized.rows)
      if (!old.data.rows.some((oldRow) => oldRow.id === row.id) && row.pageId)
        deny('Row page references are assigned by the server');
    if (titleProperty(normalized).id !== titleProperty(old.data).id)
      deny('The title property identifier is immutable');
    const next = { ...normalized, title: page.title, revision: old.data.revision + 1 };
    await validateReferences(c, page, next, old.data);
    if (!(await commit(c, page, old, next)))
      deny('The database changed. Reload before replacing it.', 409);
    return c.json({ success: true, revision: next.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.post('/:id/row', async (c) => {
  try {
    const body = (await readBody(c)) as { cells?: DbRow['cells'] };
    const now = new Date().toISOString(),
      row: DbRow = { id: newId(), cells: body?.cells ?? {}, createdAt: now, updatedAt: now };
    const result = await mutate(c, { type: 'row.add', row });
    return c.json({
      success: true,
      row: result.data.rows.find((entry) => entry.id === row.id),
      revision: result.data.revision,
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.put('/:id/row/:rowId', async (c) => {
  try {
    const body = (await readBody(c)) as { cells?: DbRow['cells'] };
    const result = await mutate(c, {
      type: 'row.update',
      id: c.req.param('rowId'),
      cells: body?.cells ?? {},
    });
    return c.json({
      success: true,
      row: result.data.rows.find((row) => row.id === c.req.param('rowId')),
      revision: result.data.revision,
    });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.delete('/:id/row/:rowId', async (c) => {
  try {
    const result = await mutate(c, { type: 'row.delete', id: c.req.param('rowId') });
    return c.json({ success: true, revision: result.data.revision });
  } catch (error) {
    return errorResponse(c, error);
  }
});
databaseRouter.get('/:id/row/:rowId/page', async (c) => {
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const page = await allowed(c, c.req.param('id')),
        old = await stored(c, page),
        row = old.data.rows.find((row) => row.id === c.req.param('rowId'));
      if (!row) deny('Row not found', 404);
      if (row!.pageId) {
        const child = await getPage(c.env.DB, row!.pageId!);
        if (!child) deny('The row page is in the trash. Restore it before opening.', 409);
        if (
          child!.parentId !== page.id ||
          child!.workspaceId !== page.workspaceId ||
          child!.type !== 'doc' ||
          !(await pagePermission(c.env.DB, c.get('userId'), child!))
        )
          deny('Row page is not accessible', 403);
        return c.json({ pageId: child!.id });
      }
      const next = normalizeDatabase(old.data),
        nextRow = next.rows.find((entry) => entry.id === row!.id)!;
      nextRow.pageId = newId();
      next.revision++;
      if (
        await commit(
          c,
          page,
          old,
          next,
          [{ pageId: nextRow.pageId, row: nextRow, content: '' }],
          false,
        )
      )
        return c.json({ pageId: nextRow.pageId });
    }
    return deny('The database changed repeatedly. Please retry.', 409);
  } catch (error) {
    return errorResponse(c, error);
  }
});
