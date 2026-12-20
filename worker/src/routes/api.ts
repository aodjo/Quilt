/**
 * Core REST API: pages, content, database pages, trash, history, comments,
 * teams, invites, uploads and link previews.
 *
 * Ports server/routes/api.js. This router sits BEHIND requireAuth, so a caller
 * always exists — but authorization is per resource, and every ownership check
 * in the Express original is reproduced here. Each one exists because it was
 * missing once: comments, favourites, trash restore/delete and invite
 * accept/decline were all reachable with nothing but a guessed id.
 */
import {
  databaseRowPropertyCommentTarget, databaseRouter, deleteDatabaseRowPage, deleteOwnedDatabaseSourcePage,
  rejectDatabaseRowPageMove,
} from './databases';
import { initialDatabaseData, isDatabaseView } from '../lib/page-creation';
import { convertPageToDatabase } from '../lib/page-conversion';
import { DATABASE_BLOCK_MODES, DASHBOARD_NAME_LIMIT, DatabaseBlockConflict, databaseBlockResult } from '../lib/database-block';
import { DatabaseMoveError, moveDatabase } from '../db/database-move';
import { committedDatabaseBlock, planDatabaseBlock, saveDatabaseBlockToDocument } from '../db/database-blocks';
import { isLinkedViewId } from '../lib/database-linked';
import { chartSafeDatabaseContent, normalizeDatabase } from '../lib/database';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { customAlphabet } from 'nanoid';
import type { AppEnv, Comment, Invite, Page, Team, WrapperMethod } from '../types';
import { flattenDocumentBlocks, isDocumentBlockId } from '../lib/document-blocks';
import { isParseError, parseContent } from '../../../client/src/lib/editor/serialization';
import { normalizeCommentTextAnchor } from '../lib/comment-text-anchor';
import { isDatabasePropertyCommentId } from '../lib/database-property-comments';
import { inboxRouter } from './inbox';
import { libraryRouter } from './library';
import { sidebarRouter } from './sidebar';
import { pageAccessRequestsRouter } from './page-access-requests';
import { recordWorkspaceActivity, workspaceActivityActor } from '../db/workspace-activity';
import { recordPageEditor } from '../db/page-editors';
import { databasePrimarySourceRetired, liveOwnedDatabaseSourceSql, ownedDatabaseSourceHost, retiredPrimarySourceSql } from '../db/database-owned-sources';
import { pageCreationTimestamp, recordPageCreator } from '../db/page-creators';
import { pageArchiveExistsSql, readPageArchive, setPageArchive } from '../db/page-archives';
import { isFeedReactionEmoji, readDatabaseFeedReactions, setDatabaseFeedReaction } from '../db/database-feed-reactions';
import { readAccountPageViewMode, readPageAnalytics, readPageViewPreference, recordPageView, setAccountPageViewMode, setPageViewMode } from '../db/page-analytics';
import { PAGE_ANALYTICS_PERIODS } from '../lib/page-analytics-types';
import { isPageViewEventId } from './public-page-views';
import { canAccessPage } from '../db/access';
import {
  getPage,
  listSiblingPages,
  pageStatements,
  updatePage,
  setPageOrders,
  getPageContent,
  listHistory,
  getHistoryVersion,
  HISTORY_KEEP_DEFAULT,
} from '../db/pages';
import {
  listComments,
  listCommentsWithReadState,
  getComment,
  insertComment,
  editComment,
  markCommentsRead,
  markThreadUnread,
  getCommentNotificationMode,
  setCommentNotificationMode,
  setCommentThreadMuted,
  deleteComment,
  setResolved,
  toggleReaction,
} from '../db/comments';
import {
  getTeam,
  listTeamsForUser,
  insertTeam,
  updateTeam,
  deleteTeam,
  removeMember,
  addMember,
  getInvite,
  listInvitesForUsername,
  insertInvite,
  setInviteStatus,
} from '../db/teams';
import { listFavorites, toggleFavorite } from '../db/favorites';
import { replacePageTokens, searchByTokens, clearPageTokens } from '../db/search-index';
import { parseSearchContentStatus } from '../lib/search-content-status';
import { getKeyMaterial, getPublicKey, createKeyMaterial } from '../db/keys';
import { getShare, listPagesMissingShare, putShares, revokeTeamShares } from '../db/page-shares';
import {
  listWrappers,
  addWrapper,
  deleteWrapper,
  touchWrapper,
  isWrapperMethod,
} from '../db/vault-wrappers';
import { listTrashMetadata, previewTrash } from '../db/trash-browse';
import {
  getTrashItem,
  trashPage,
  restoreFromTrash,
  permanentDelete,
  emptyTrash,
  DatabaseRowRestoreConflict,
} from '../db/trash';
import { searchUsers, getUserById, getUserByUsername } from '../db/users';
import { uploadExtension, MAX_UPLOAD_BYTES } from '../lib/r2';
import { fetchOgPreview } from '../lib/og';
import { defaultWorkspace, workspaceRole } from '../db/workspaces';
import { selectWorkspace } from '../middleware/workspace';
import { workspaceRouter } from './workspaces';
import { isDefaultAdmin } from '../middleware/auth';
import {
  pagePermission,
  pagePermissionRankQuery,
  permissionRank,
  visiblePages,
  type PagePermission,
} from '../db/permissions';
import { pagePermissionsRouter } from './page-permissions';

/** Page and comment ids, matching the Express alphabet and length. */
const pageId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);
const commentId = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 8);
const uploadKey = customAlphabet(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  16,
);

function documentSnapshot(db: D1Database, id: string, content: string, createdAt: number) {
  return [
    db.prepare('INSERT INTO page_history(page_id,filename,content,created_at) VALUES (?,?,?,?)')
      .bind(id, `${createdAt}-${crypto.randomUUID()}.md`, content, createdAt),
    db.prepare(
      'DELETE FROM page_history WHERE page_id=? AND filename NOT IN(SELECT filename FROM page_history WHERE page_id=? ORDER BY created_at DESC,filename DESC LIMIT ?)',
    ).bind(id, id, HISTORY_KEEP_DEFAULT),
  ];
}

export const apiRouter = new Hono<AppEnv>();
apiRouter.use('*', selectWorkspace);
apiRouter.route('/', workspaceRouter);
apiRouter.route('/', pagePermissionsRouter);
apiRouter.route('/', pageAccessRequestsRouter);
apiRouter.route('/inbox', inboxRouter);
apiRouter.route('/library', libraryRouter);
apiRouter.route('/sidebar', sidebarRouter);

// ── Helpers ──

/** Reads a JSON body, treating a malformed one as empty. */
async function readJson<T>(c: { req: { json<U>(): Promise<U> } }): Promise<Partial<T>> {
  try {
    return (await c.req.json<T>()) ?? {};
  } catch {
    return {};
  }
}

/** Team ids the caller belongs to. */
async function userTeamIds(db: D1Database, userId: string): Promise<string[]> {
  return (await listTeamsForUser(db, userId)).map((t) => t.id);
}

/** Nests a flat page list, guarding against parent cycles. */
function buildTree(pages: Page[]): Array<Page & { children: unknown[] }> {
  const nodes = new Map<string, Page & { children: unknown[] }>();
  const parentOf = new Map<string, string | null>();
  for (const p of pages) {
    nodes.set(p.id, { ...p, children: [] });
    parentOf.set(p.id, p.parentId);
  }

  const createsCycle = (childId: string, parentId: string): boolean => {
    let cursor: string | null = parentId;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === childId || seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    return false;
  };

  const roots: Array<Page & { children: unknown[] }> = [];
  for (const p of pages) {
    const node = nodes.get(p.id);
    if (!node) continue;
    const parent = p.parentId ? nodes.get(p.parentId) : undefined;
    if (p.parentId && parent && !createsCycle(p.id, p.parentId)) {
      (parent.children as unknown[]).push(node);
    } else {
      roots.push(node);
    }
  }

  const sort = (list: Array<Page & { children: unknown[] }>) => {
    list.sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));
    for (const n of list) sort(n.children as Array<Page & { children: unknown[] }>);
  };
  sort(roots);
  return roots;
}

/**
 * Loads a page and confirms the caller may touch it.
 *
 * Returns either the page or the response to send instead, so handlers read as
 * `const got = await accessPage(c, id); if ('response' in got) return got.response;`
 */
async function accessPage(
  c: Context<AppEnv>,
  id: string,
  requiredPermission?: PagePermission,
): Promise<{ page: Page } | { response: Response }> {
  const t = c.get('t');
  const page = await getPage(c.env.DB, id);
  if (!page) return { response: c.json({ error: t('errors.notFound') }, 404) };
  const history = c.req.path.startsWith('/api/history/');
  const needed = requiredPermission ?? (c.req.path.startsWith('/api/favorites/')
    ? 'view'
    : history
      ? 'edit'
      : c.req.method === 'GET'
        ? 'view'
        : c.req.path.startsWith('/api/comments/')
          ? 'comment'
          : 'edit');
  if (
    permissionRank(await pagePermission(c.env.DB, c.get('userId'), page, !history)) < permissionRank(needed)
  ) {
    return { response: c.json({ error: t('errors.forbidden') }, 403) };
  }
  if (history && page.type === 'database' && await databasePrimarySourceRetired(c.env.DB, page))
    return { response: c.json({ error: t('errors.notFound') }, 404) };
  return { page };
}

// ── Pages ──

/** GET /api/pages — sidebar tree, favourites and teams in one call. */
apiRouter.get('/pages', async (c) => {
  const userId = c.get('userId');
  const workspaceId = c.get('workspaceId');
  const teams = await listTeamsForUser(c.env.DB, userId, workspaceId);
  const teamIds = teams.map((t) => t.id);
  const [visiblePagesList, favorites] = await Promise.all([
    visiblePages(c.env.DB, userId, workspaceId),
    listFavorites(c.env.DB, userId),
  ]);
  const statuses = visiblePagesList.length ? await c.env.DB.prepare(`SELECT p.id,${pageArchiveExistsSql('p.id')} AS archived,
      CASE WHEN p.type='database' AND ${retiredPrimarySourceSql('p.id', 'p.created_at')} THEN 'retiredPrimary'
        WHEN ${liveOwnedDatabaseSourceSql('p', 'host')} THEN 'ownedSource' END AS rowMoveDestination
    FROM pages_meta p LEFT JOIN pages_meta host ON host.id=p.parent_id
    WHERE p.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(visiblePagesList.map(({ id }) => id)))
    .all<{ id: string; archived: number; rowMoveDestination: 'ownedSource' | 'retiredPrimary' | null }>() : undefined;
  const statusById = new Map(statuses?.results.map((status) => [status.id, status]));
  const pages = visiblePagesList.map((page) => {
    const status = statusById.get(page.id);
    return { ...page, ...(status?.archived && { archived: true }),
      ...(status?.rowMoveDestination && { rowMoveDestination: status.rowMoveDestination }) };
  });

  const personal = pages.filter((p) => p.scope === 'personal' && p.ownerId === userId);
  const byTeam: Record<string, unknown> = {};
  for (const id of teamIds) {
    byTeam[id] = buildTree(pages.filter((p) => p.scope === 'team' && p.teamId === id));
  }

  const visible = new Set(pages.map((p) => p.id));
  const grouped = new Set([
    ...personal.map((p) => p.id),
    ...pages.filter((p) => p.scope === 'team' && teamIds.includes(p.teamId ?? '')).map((p) => p.id),
  ]);
  return c.json({
    tree: {
      personal: buildTree(personal),
      teams: byTeam,
      shared: buildTree(pages.filter((p) => !grouped.has(p.id))),
    },
    favorites: favorites.filter((id) => visible.has(id)),
    teams,
  });
});

const contentTag = (content: string) => `"${createHash('sha256').update(content).digest('hex')}"`;

/** GET /api/pages/:id */
apiRouter.get('/pages/:id', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const userId = c.get('userId');
  const content = await getPageContent(c.env.DB, got.page.id);
  if (c.env.DOCUMENT_ROOMS && !got.page.wrappedKey && got.page.type === 'doc')
    c.header('ETag', contentTag(content?.content ?? ''));
  const includeReactions = c.req.query('feedReactions') === 'true' && got.page.type === 'doc';
  if (includeReactions) c.header('Cache-Control', 'private, no-store');

  // page.wrappedKey opens only for the owner. Everyone else reads their own
  // copy, wrapped for them by whoever shared it.
  const share = got.page.ownerId === userId ? null : await getShare(c.env.DB, got.page.id, userId);

  return c.json({
    ...got.page,
    permission: await pagePermission(c.env.DB, userId, got.page),
    content: content?.type === 'database'
      ? chartSafeDatabaseContent(content.content)
      : content?.content ?? '',
    share,
    archive: await readPageArchive(c.env.DB, got.page, userId),
    ...(includeReactions && { feedReactions: await readDatabaseFeedReactions(c.env.DB, got.page, userId) }),
  });
});

apiRouter.put('/pages/:id/feed-reactions', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const got = await accessPage(c, c.req.param('id'), 'comment');
  if ('response' in got) return got.response;
  const { emoji, active } = await readJson<{ emoji: unknown; active: unknown }>(c);
  if (!isFeedReactionEmoji(emoji) || typeof active !== 'boolean')
    return c.json({ error: t('api.emojiRequired') }, 400);
  const db = c.env.DB, actorId = c.get('userId');
  if (!await setDatabaseFeedReaction(db, got.page, actorId, emoji, active))
    return c.json({ error: t('errors.forbidden') }, 403);
  c.header('Cache-Control', 'private, no-store');
  return c.json({ reactions: await readDatabaseFeedReactions(db, got.page, actorId) });
});

apiRouter.on(['GET', 'PUT'], '/preferences/page-views', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const db = c.env.DB, actorId = c.get('userId');
  c.header('Cache-Control', 'private, no-store');
  if (c.req.method === 'PUT') {
    const { mode } = await readJson<{ mode: unknown }>(c);
    if (mode !== 'anonymous' && mode !== 'record' && mode !== 'off')
      return c.json({ error: t('api.invalidPageViewPreference') }, 400);
    await setAccountPageViewMode(db, actorId, mode);
    return c.json({ mode });
  }
  return c.json({ mode: await readAccountPageViewMode(db, actorId) });
});

apiRouter.on(['GET', 'PUT'], '/pages/:id/view-preferences', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const db = c.env.DB, actorId = c.get('userId');
  if (c.req.method === 'PUT') {
    const { mode } = await readJson<{ mode: unknown }>(c);
    if (mode !== 'default' && mode !== 'record' && mode !== 'off')
      return c.json({ error: t('api.invalidPageViewPreference') }, 400);
    if (!await setPageViewMode(db, got.page, actorId, mode))
      return c.json({ error: t('errors.forbidden') }, 403);
  }
  const preference = await readPageViewPreference(db, got.page, actorId);
  c.header('Cache-Control', 'private, no-store');
  return preference ? c.json(preference) : c.json({ error: t('errors.forbidden') }, 403);
});

apiRouter.post('/pages/:id/views', async (c) => {
  const t = c.get('t');
  const sessionId = c.get('sessionId');
  const secret = c.env.SESSION_SECRET;
  if (!sessionId || !secret) return c.json({ error: t('errors.unauthorized') }, 401);
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const { eventId } = await readJson<{ eventId: unknown }>(c);
  if (!isPageViewEventId(eventId))
    return c.json({ error: t('api.invalidPageViewEvent') }, 400);
  c.header('Cache-Control', 'private, no-store');
  return c.json({ recorded: await recordPageView(c.env.DB, got.page, { accountId: c.get('userId') }, secret, eventId) });
});

apiRouter.get('/pages/:id/analytics', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const got = await accessPage(c, c.req.param('id'), 'edit');
  if ('response' in got) return got.response;
  const requested = c.req.query('days') ?? '28';
  const period = PAGE_ANALYTICS_PERIODS.find((days) => String(days) === requested);
  if (period === undefined) return c.json({ error: t('api.invalidPageAnalyticsPeriod') }, 400);
  const analytics = await readPageAnalytics(c.env.DB, got.page, c.get('userId'), period, c.req.header('X-Quilt-Time-Zone') ?? null);
  c.header('Cache-Control', 'private, no-store');
  return analytics ? c.json(analytics) : c.json({ error: t('errors.forbidden') }, 403);
});

apiRouter.get('/pages/:id/archive', async (c) => {
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  c.header('Cache-Control', 'private, no-store');
  return c.json({ archive: await readPageArchive(c.env.DB, got.page, c.get('userId')) });
});

apiRouter.put('/pages/:id/archive', async (c) => {
  const got = await accessPage(c, c.req.param('id'), 'edit');
  if ('response' in got) return got.response;
  const body = await c.req.json<{ archived?: unknown }>().catch(() => null);
  if (typeof body?.archived !== 'boolean') return c.json({ error: c.get('t')('api.invalidPageArchive') }, 400);
  const userId = c.get('userId');
  if (!await setPageArchive(c.env.DB, got.page, userId, body.archived))
    return c.json({ error: c.get('t')('errors.forbidden') }, 403);
  c.header('Cache-Control', 'private, no-store');
  return c.json({ archive: await readPageArchive(c.env.DB, got.page, userId) });
});

/** POST /api/pages */
apiRouter.post('/pages', async (c) => {
  const t = c.get('t');
  const userId = c.get('userId');
  const body = await c.req
    .json<{
      title?: string;
      parentId?: string;
      type?: string;
      scope?: string;
      teamId?: string;
      wrappedKey?: string;
      workspaceId?: string;
      databaseView?: string;
      creationId?: string;
      initialBlocks?: Parameters<typeof flattenDocumentBlocks>[0];
    }>()
    .catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return c.json({ error: 'Invalid page request' }, 400);
  if (
    (body.type !== undefined && body.type !== 'doc' && body.type !== 'database') ||
    (body.scope !== undefined && body.scope !== 'personal' && body.scope !== 'team')
  )
    return c.json({ error: 'Invalid page type or scope' }, 400);

  const databaseView = body.databaseView === undefined ? 'table' : body.databaseView;
  if (
    !isDatabaseView(databaseView) ||
    (body.databaseView !== undefined && body.type !== 'database')
  )
    return c.json({ error: 'Invalid database layout' }, 400);
  if (
    body.title !== undefined &&
    (typeof body.title !== 'string' ||
      body.title.length > (body.type === 'database' ? 1000 : 20000))
  )
    return c.json({ error: 'Invalid page title' }, 400);
  if (
    body.creationId !== undefined &&
    (typeof body.creationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        body.creationId,
      ))
  )
    return c.json({ error: 'Invalid creation identifier' }, 400);
  if (body.type === 'database' && body.wrappedKey)
    return c.json({ error: 'Encrypted databases cannot be initialized by the server' }, 400);
  const creationId = body.creationId?.toLowerCase();
  const scope = body.scope === 'team' ? 'team' : 'personal';
  const teamId = scope === 'team' ? String(body.teamId ?? '') : null;
  let workspaceId =
    c.get('workspaceId') || (typeof body.workspaceId === 'string' ? body.workspaceId : undefined);

  if (scope === 'team') {
    const team = teamId ? await getTeam(c.env.DB, teamId) : null;
    if (!team || !team.members.includes(userId)) {
      return c.json({ error: t('api.teamNotMember') }, 403);
    }
    if (team.workspaceId) {
      if (workspaceId && workspaceId !== team.workspaceId)
        return c.json({ error: t('errors.forbidden') }, 403);
      workspaceId = team.workspaceId;
    }
  }
  if (!workspaceId && scope === 'personal')
    workspaceId = (await defaultWorkspace(c.env.DB, userId)).id;
  if (workspaceId && !(await workspaceRole(c.env.DB, workspaceId, userId)))
    return c.json({ error: t('errors.forbidden') }, 403);

  const parentId = body.parentId ? String(body.parentId) : null;
  const creationParent = parentId ? await getPage(c.env.DB, parentId) : null;
  if (parentId) {
    const parent = creationParent;
    if (parent?.type === 'database')
      return c.json({ error: 'Create a database row through the database API' }, 409);
    if (
      !parent ||
      permissionRank(await pagePermission(c.env.DB, userId, parent)) < 3 ||
      parent.scope !== scope ||
      (parent.workspaceId ?? null) !== (workspaceId ?? null) ||
      (scope === 'team' ? parent.teamId !== teamId : parent.ownerId !== userId)
    )
      return c.json({ error: t('api.invalidParentMove') }, 400);
  }
  const siblings = await listSiblingPages(c.env.DB, {
    parentId,
    scope,
    ownerId: scope === 'team' ? null : userId,
    teamId,
    workspaceId,
  });

  const now = creationId ? await pageCreationTimestamp(c.env.DB, creationId) : Date.now();
  const page: Page = {
    id: creationId ?? pageId(),
    title: String(body.title ?? ''),
    parentId,
    type: body.type === 'database' ? 'database' : 'doc',
    icon: '',
    cover: '',
    scope,
    // The creator is recorded as owner even on a team page, matching Express.
    // Scope alone decides visibility, but the owner is the fallback that makes
    // a team page recoverable from trash after its team has been deleted — with
    // a null owner here, that page would be preserved and yet unreachable.
    ownerId: userId,
    teamId,
    workspaceId: workspaceId ?? null,
    order: siblings.length,
    // Generated on the device and already wrapped by the user's vault key.
    // The Worker stores it verbatim; it cannot unwrap it.
    wrappedKey: typeof body.wrappedKey === 'string' ? body.wrappedKey : null,
    createdAt: now,
    updatedAt: now,
  };
  if (body.initialBlocks !== undefined) {
    if (!creationId || !creationParent || page.type !== 'doc' || page.wrappedKey || creationParent.wrappedKey ||
        !Array.isArray(body.initialBlocks)) return c.json({ error: 'Invalid child document' }, 400);
    try {
      for (const { block } of flattenDocumentBlocks(body.initialBlocks).values()) {
        if (block.type === 'linkedDatabase') return c.json({ error: 'Linked views require their original page' }, 409);
      }
    } catch {
      return c.json({ error: 'Invalid child document blocks' }, 400);
    }
  }
  const initial =
    page.type === 'database'
      ? JSON.stringify(initialDatabaseData(page.title, databaseView, c.get('locale')))
      : body.initialBlocks?.length ? JSON.stringify(body.initialBlocks) : '';
  const matchesExisting = async () => {
    if (!creationId) return null;
    const existing = await getPage(c.env.DB, creationId);
    if (!existing) return null;
    if (
      existing.ownerId !== page.ownerId ||
      existing.workspaceId !== page.workspaceId ||
      existing.scope !== page.scope ||
      existing.teamId !== page.teamId ||
      existing.parentId !== page.parentId ||
      existing.type !== page.type ||
      existing.title !== page.title ||
      existing.wrappedKey !== page.wrappedKey
    )
      return c.json({ error: 'This creation identifier belongs to a different page request' }, 409);
    if (body.initialBlocks && (await getPageContent(c.env.DB, existing.id))?.content !== initial)
      return c.json({ error: 'The previously created child document differs' }, 409);
    if (existing.type === 'database') {
      try {
        const stored = await getPageContent(c.env.DB, existing.id),
          data = normalizeDatabase(JSON.parse(stored?.content ?? ''));
        if (data.views.find((view) => view.id === data.defaultViewId)?.type !== databaseView)
          return c.json({ error: 'This creation identifier belongs to a different layout' }, 409);
      } catch {
        return c.json({ error: 'The previously created database is not readable' }, 409);
      }
    }
    return c.json(existing);
  };
  const existing = await matchesExisting();
  if (existing) return existing;
  try {
    await c.env.DB.batch([
      ...(creationParent ? [c.env.DB.prepare(`WITH actor(id) AS (VALUES (?))
        SELECT CASE WHEN EXISTS(SELECT 1 FROM pages_meta parent CROSS JOIN actor
          WHERE parent.id=? AND parent.created_at=? AND parent.type='doc' AND parent.workspace_id IS ?
            AND parent.scope IS ? AND parent.team_id IS ? AND parent.owner_id IS ? AND parent.wrapped_key IS ?
            AND (${pagePermissionRankQuery(!creationParent.wrappedKey, 'parent.id', 'actor.id')})>=3
        ) THEN 1 ELSE json('page_parent_changed') END AS parent_guard`).bind(
          userId, creationParent.id, creationParent.createdAt, creationParent.workspaceId, creationParent.scope,
          creationParent.teamId, creationParent.ownerId, creationParent.wrappedKey,
        )] : []),
      c.env.DB.prepare(pageStatements.insertSql()).bind(...pageStatements.insertValues(page)),
      c.env.DB.prepare(
        'INSERT INTO page_content(page_id,type,content,updated_at) VALUES (?,?,?,?)',
      ).bind(page.id, page.type, initial, now),
      recordPageEditor(c.env.DB, page.id, userId, now),
      recordWorkspaceActivity(c.env.DB, {
        ...workspaceActivityActor(c.get('user')), pageId: page.id, kind: 'pageCreated', createdAt: now, requireChange: true,
      }),
      recordPageCreator(c.env.DB, page.id, now, userId),
    ]);
  } catch (error) {
    const retried = await matchesExisting();
    if (retried) return retried;
    if (parentId && String(error).includes('malformed JSON'))
      return c.json({ error: t('api.pageParentChanged') }, 409);
    throw error;
  }

  return c.json(page);
});

/** Convert only a currently empty ordinary document, retaining its identity/ACL. */
apiRouter.post('/pages/:id/database', async (c) => {
  const body = await c.req.json<{ view?: unknown }>().catch(() => null);
  const view = body?.view === undefined ? 'table' : body.view;
  if (!body || typeof body !== 'object' || Array.isArray(body) || !isDatabaseView(view))
    return c.json({ error: 'Invalid database layout' }, 400);
  return convertPageToDatabase(c, c.req.param('id'), view);
});

/** Insert a real child database at an empty editor paragraph without changing the host's type. */
apiRouter.post('/pages/:id/database-block', async (c) => {
  const request = await c.req.json<{ id?: unknown; anchorId?: unknown; mode?: unknown; dashboardName?: unknown }>().catch(() => null);
  const mode = DATABASE_BLOCK_MODES.find((option) => option === request?.mode);
  if (!request || !isLinkedViewId(request.id) || !isDocumentBlockId(request.anchorId) ||
      !mode)
    return c.json({ error: 'Invalid database block request' }, 400);
  const dashboardName = typeof request.dashboardName === 'string' ? request.dashboardName.trim() : undefined;
  if (mode === 'dashboard' ? !dashboardName || dashboardName.length > DASHBOARD_NAME_LIMIT : request.dashboardName !== undefined)
    return c.json({ error: 'Invalid dashboard name' }, 400);

  const db = c.env.DB;
  const actor = c.get('user');
  const workspaceId = c.get('workspaceId');
  const id = c.req.param('id');
  const page = await getPage(db, id);
  if (!page) return c.json({ error: c.get('t')('errors.notFound') }, 404);
  const canCreate = async (parent: Page | null) => !!parent &&
    (!workspaceId || workspaceId === parent.workspaceId) &&
    permissionRank(await pagePermission(db, actor.id, parent, false)) >= permissionRank('edit');
  const forbidden = () => c.json({ error: c.get('t')('errors.forbidden') }, 403);
  if (!await canCreate(page)) return forbidden();
  if (page.type !== 'doc' || page.wrappedKey)
    return c.json({ error: 'An editable document is required' }, 409);

  const write = await planDatabaseBlock(id, {
    id: request.id, anchorId: request.anchorId, mode, dashboardName,
  }, actor, c.get('locale'), workspaceId);
  try {
    const existing = await committedDatabaseBlock(db, write);
    if (existing) return c.json(existing);
    try {
      if (c.env.INSERT_DATABASE_BLOCK) c.env.INSERT_DATABASE_BLOCK(write, actor);
      else await saveDatabaseBlockToDocument(db, write, actor);
    } catch (error) {
      const current = await getPage(db, id);
      if (!await canCreate(current)) return forbidden();
      if (current?.type !== 'doc' || current.wrappedKey)
        return c.json({ error: 'An editable document is required' }, 409);
      const existing = await committedDatabaseBlock(db, write);
      if (existing) return c.json(existing);
      if (await getPage(db, write.id))
        throw new DatabaseBlockConflict('The database block identifier is already in use');
      throw error;
    }
    return c.json(databaseBlockResult(write.id));
  } catch (error) {
    if (error instanceof DatabaseBlockConflict) return c.json({ error: error.message }, 409);
    throw error;
  }
});

/** PUT /api/pages/:id — metadata only. */
apiRouter.put('/pages/:id', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;

  const t = c.get('t');
  const body = await readJson<Partial<Page>>(c);
  if (
    typeof body.title === 'string' &&
    body.title.length > 1000 &&
    (got.page.type === 'database' ||
      (got.page.parentId && (await getPage(c.env.DB, got.page.parentId))?.type === 'database'))
  )
    return c.json({ error: 'Database titles must be at most 1000 characters' }, 400);
  const patch: Partial<Page> = {};
  if (typeof body.title === 'string') patch.title = body.title;
  if (typeof body.icon === 'string') patch.icon = body.icon;
  if (typeof body.cover === 'string') patch.cover = body.cover;

  // Write-once: overwriting a page key orphans the note.
  if (typeof body.wrappedKey === 'string' && body.wrappedKey) {
    if (got.page.ownerId !== c.get('userId')) return c.json({ error: t('errors.forbidden') }, 403);
    if (got.page.wrappedKey && got.page.wrappedKey !== body.wrappedKey) {
      return c.json({ error: t('api.pageKeyImmutable') }, 409);
    }
    patch.wrappedKey = body.wrappedKey;
  }

  await updatePage(c.env.DB, got.page.id, patch, c.get('user'));
  const page = (await getPage(c.env.DB, got.page.id)) ?? got.page;
  if (patch.wrappedKey && page.wrappedKey !== patch.wrappedKey)
    return c.json({ error: t('api.pageKeyImmutable') }, 409);
  return c.json(page);
});

/** Shared by the PUT and the sendBeacon POST, which must behave identically. */
async function savePageContent(c: Context<AppEnv>, id: string): Promise<Response> {
  const t = c.get('t');
  const got = await accessPage(c, id);
  if ('response' in got) return got.response;

  // `content` is ciphertext. The Worker moves it around and never opens it —
  // the key lives on the device. `tokens` are HMACs of the plaintext terms,
  // computed on the device too, which is what keeps search working here.
  const body = await readJson<{ content?: string; tokens?: unknown }>(c);
  if (body.content === undefined) return c.json({ error: t('api.contentRequired') }, 400);

  if (got.page.type !== 'doc')
    return c.json({ error: 'Use the database mutation API for database content' }, 409);
  const previous = await getPageContent(c.env.DB, got.page.id),
    now = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
  const content = String(body.content);
  // A stale fallback save (including a beacon) must never replace a live edit.
  // Check the existence of the room state inside the write, including first join.
  const live = c.env.DOCUMENT_ROOMS && !got.page.wrappedKey;
  const requireInactive = live && previous && c.req.header('If-Match') !== contentTag(previous.content);
  if (live && !isRestorableDocument(content))
    return c.json({ error: 'Invalid document' }, 422);
  const write = previous
    ? c.env.DB.prepare(
        "UPDATE page_content SET type='doc',content=?,updated_at=? WHERE page_id=? AND type='doc' AND content=? AND updated_at=? AND EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND type='doc')" +
        (requireInactive ? ' AND NOT EXISTS(SELECT 1 FROM live_document_state WHERE page_id=page_content.page_id)' : ''),
      ).bind(content, now, got.page.id, previous.content, previous.updatedAt, got.page.id)
    : c.env.DB.prepare(
        "INSERT INTO page_content(page_id,type,content,updated_at) SELECT id,'doc',?,? FROM pages_meta WHERE id=? AND type='doc'",
      ).bind(content, now, got.page.id);
  const statements: D1PreparedStatement[] = [
    write,
    c.env.DB.prepare(
      "SELECT CASE WHEN changes()=1 THEN 1 ELSE json('page_content_revision_conflict') END AS content_revision_guard",
    ),
    ...((previous?.content ?? '') !== content ? [
      recordPageEditor(c.env.DB, got.page.id, c.get('userId'), now),
      recordWorkspaceActivity(c.env.DB, {
        ...workspaceActivityActor(c.get('user')), pageId: got.page.id, kind: 'pageEdited', createdAt: now,
      }),
    ] : []),
  ];
  if (previous?.content) {
    statements.push(...documentSnapshot(c.env.DB, got.page.id, previous.content, now));
  }
  try {
    await c.env.DB.batch(statements);
  } catch (error) {
    const current = await getPageContent(c.env.DB, got.page.id),
      page = await getPage(c.env.DB, got.page.id);
    if (
      !page ||
      page.type !== 'doc' ||
      current?.content !== previous?.content ||
      current?.updatedAt !== previous?.updatedAt ||
      current?.type !== 'doc' ||
      (requireInactive && await c.env.DB.prepare('SELECT 1 FROM live_document_state WHERE page_id=?')
        .bind(got.page.id).first())
    )
      return c.json({ error: 'The page changed. Reload before saving this content.' }, 409);
    throw error;
  }

  // Absent tokens leave the index alone rather than clearing it: a client that
  // has not unlocked its vault cannot compute them, and silently dropping the
  // page out of search would look like data loss.
  if (Array.isArray(body.tokens)) {
    await replacePageTokens(
      c.env.DB,
      got.page.id,
      body.tokens.filter((token): token is string => typeof token === 'string'),
    );
  }

  if (live) c.header('ETag', contentTag(content));
  return c.json({ success: true });
}

apiRouter.put('/pages/:id/content', (c) => savePageContent(c, c.req.param('id')));

// The client falls back to sendBeacon when a tab closes, and a beacon can only
// POST. Same handler so the two paths cannot drift.
apiRouter.post('/pages/:id/content', (c) => savePageContent(c, c.req.param('id')));

/** PUT /api/pages/:id/reorder */
apiRouter.put('/pages/:id/reorder', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;

  const body = await readJson<{ parentId?: string | null; order?: number }>(c);
  if (body.order === undefined) return c.json({ error: t('api.orderRequired') }, 400);

  const page = got.page;
  const nextParentId = body.parentId ?? null;
  if (page.type === 'database') {
    if (nextParentId !== null && (typeof nextParentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nextParentId)))
      return c.json({ error: t('api.invalidParentMove') }, 400);
    try {
      await moveDatabase(c.env.DB, page, nextParentId, c.get('user'), c.get('workspaceId'), Number(body.order));
      return c.json({ success: true });
    } catch (error) {
      if (error instanceof DatabaseMoveError) return c.json({ error: t(error.message) }, error.status);
      throw error;
    }
  }
  const rowMove = await rejectDatabaseRowPageMove(c, page, nextParentId);
  if (rowMove) return rowMove;

  let destination: Page | null = null;
  if (nextParentId) {
    const parent = await getPage(c.env.DB, nextParentId);
    if (parent?.type === 'database') {
      const stored = await getPageContent(c.env.DB, parent.id);
      try {
        if (
          nextParentId !== page.parentId ||
          !stored ||
          !normalizeDatabase(JSON.parse(stored.content)).rows.some((row) => row.pageId === page.id)
        )
          return c.json({ error: 'Move database rows through the database API' }, 409);
      } catch {
        return c.json({ error: 'The parent database is not readable' }, 409);
      }
    }
    // A page may only move under a parent in the same space, and never under
    // itself or its own descendant.
    if (
      !parent ||
      parent.scope !== page.scope ||
      parent.id === page.id ||
      (parent.workspaceId ?? null) !== (page.workspaceId ?? null)
    ) {
      return c.json({ error: t('api.invalidParentMove') }, 400);
    }
    if (page.scope === 'team' ? parent.teamId !== page.teamId : parent.ownerId !== page.ownerId) {
      return c.json({ error: t('api.invalidParentMove') }, 400);
    }
    if (permissionRank(await pagePermission(c.env.DB, c.get('userId'), parent)) < permissionRank('edit'))
      return c.json({ error: t('errors.forbidden') }, 403);
    destination = parent;
    let cursor: Page | null = parent;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor.id === page.id || seen.has(cursor.id)) {
        return c.json({ error: t('api.invalidParentMove') }, 400);
      }
      seen.add(cursor.id);
      cursor = cursor.parentId ? await getPage(c.env.DB, cursor.parentId) : null;
    }
  }

  const move = c.env.DB.prepare(`WITH RECURSIVE ancestors(id,parent_id) AS (
      SELECT id,parent_id FROM pages_meta WHERE id=? AND workspace_id IS ?
      UNION SELECT p.id,p.parent_id FROM pages_meta p JOIN ancestors a ON p.id=a.parent_id WHERE p.workspace_id IS ?
    ), actor(id) AS (VALUES (?)), subject(id) AS (VALUES (?)) UPDATE pages_meta SET parent_id=?,sort_order=?,updated_at=MAX(updated_at,?)
    WHERE pages_meta.id=(SELECT id FROM subject) AND pages_meta.created_at=? AND pages_meta.parent_id IS ? AND pages_meta.workspace_id IS ?
      AND pages_meta.scope IS ? AND pages_meta.team_id IS ? AND pages_meta.owner_id IS ? AND pages_meta.wrapped_key IS ?
      AND (${pagePermissionRankQuery(!page.wrappedKey, '(SELECT id FROM subject)', '(SELECT id FROM actor)')})>=3
      ${destination ? `AND EXISTS(SELECT 1 FROM pages_meta parent CROSS JOIN actor
        WHERE parent.id=? AND parent.type=? AND parent.created_at=? AND parent.workspace_id IS ?
          AND parent.scope IS ? AND parent.team_id IS ? AND parent.owner_id IS ? AND parent.wrapped_key IS ?
          AND (${pagePermissionRankQuery(!destination.wrappedKey, 'parent.id', 'actor.id')})>=3)
      AND EXISTS(SELECT 1 FROM ancestors WHERE parent_id IS NULL)
      AND NOT EXISTS(SELECT 1 FROM ancestors WHERE id=pages_meta.id)` : ''}`)
    .bind(nextParentId, page.workspaceId, page.workspaceId, c.get('userId'), page.id, nextParentId, Number(body.order),
      Date.now(), page.createdAt, page.parentId, page.workspaceId, page.scope, page.teamId, page.ownerId, page.wrappedKey,
      ...(destination ? [destination.id, destination.type, destination.createdAt, destination.workspaceId,
        destination.scope, destination.teamId, destination.ownerId, destination.wrappedKey] : []));
  const changed = page.parentId !== nextParentId || page.order !== Number(body.order);
  const moved = changed ? (await c.env.DB.batch([move, recordWorkspaceActivity(c.env.DB, {
    ...workspaceActivityActor(c.get('user')), pageId: page.id, kind: 'pageMoved', requireChange: true,
  })]))[0]! : await move.run();
  if (Number(moved.meta.changes) !== 1)
    return c.json({ error: t('api.pageParentChanged') }, 409);

  // Renumber the destination so the requested position is stable rather than
  // depending on ties in sort_order.
  const siblings = await listSiblingPages(c.env.DB, {
    parentId: nextParentId,
    scope: page.scope,
    ownerId: page.scope === 'team' ? null : page.ownerId,
    teamId: page.scope === 'team' ? page.teamId : null,
    workspaceId: page.workspaceId,
  });
  await setPageOrders(
    c.env.DB,
    siblings.map((sibling, order) => ({ page: sibling, order })),
  );

  return c.json({ success: true });
});

/** DELETE /api/pages/:id — soft delete into trash. */
apiRouter.delete('/pages/:id', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const rowDeletion = await deleteDatabaseRowPage(c, got.page);
  if (rowDeletion) return rowDeletion;
  const sourceDeletion = await deleteOwnedDatabaseSourcePage(c, got.page);
  if (sourceDeletion) return sourceDeletion;
  await trashPage(c.env.DB, got.page.id);
  // A trashed page must stop being findable. The foreign key only cascades on a
  // hard delete, and this is a soft one.
  await clearPageTokens(c.env.DB, got.page.id);
  return c.json({ success: true });
});

// ── Encryption keys ──
//
// The Worker is a filing cabinet for these values and nothing else. It stores
// what the device produced and hands it back on request. There is deliberately
// no endpoint that accepts a secret, derives anything, or returns a key that
// is not already wrapped.

/** GET /api/keys — the caller's own key material, for unlocking on this device. */
apiRouter.get('/keys', async (c) => {
  const material = await getKeyMaterial(c.env.DB, c.get('userId'));
  // Null is a normal answer, not an error: it means this account has no vault
  // yet and the client should run first-time setup.
  return c.json({ keys: material });
});

/**
 * POST /api/keys — first-time vault setup.
 *
 * Takes the key material and the first unlock method in one request, because a
 * vault stored without a way to open it is unrecoverable and there is no point
 * at which accepting one half is useful.
 */
apiRouter.post('/keys', async (c) => {
  const t = c.get('t');
  const body = await readJson<Record<string, unknown>>(c);

  const material = {
    wrappedPrivateKey: String(body.wrappedPrivateKey ?? ''),
    publicKey: String(body.publicKey ?? ''),
  };
  const wrapper = parseWrapper(body.wrapper);

  if (!material.wrappedPrivateKey || !material.publicKey || !wrapper) {
    return c.json({ error: t('api.contentRequired') }, 400);
  }

  // Create-only. An overwrite would replace the identity every share this user
  // has ever accepted is addressed to, and those pages would become unreadable
  // — by them, permanently, with no error at the moment it happened.
  const created = await createKeyMaterial(c.env.DB, c.get('userId'), material, {
    id: crypto.randomUUID(),
    ...wrapper,
  });
  if (!created) return c.json({ error: t('errors.forbidden') }, 409);

  return c.json({ success: true });
});

// ── Unlock methods ──
//
// A vault has several doors: a passkey per device, a file in the user's Drive
// app folder, optionally a recovery key on paper. The Worker keeps the list.
// It cannot open any of them, which is why it can hand the whole list — wrapped
// keys included — to the account's owner without weakening anything.

/**
 * Validates a wrapper submitted by a client.
 *
 * @param raw The `wrapper` field of a request body.
 * @return The wrapper, or null when it is unusable.
 */
function parseWrapper(raw: unknown): {
  method: WrapperMethod;
  wrappedKey: string;
  metadata: Record<string, unknown>;
  label: string;
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;

  const method = String(value.method ?? '');
  const wrappedKey = String(value.wrappedKey ?? '');
  if (!isWrapperMethod(method) || !wrappedKey) return null;

  const metadata =
    value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)
      ? (value.metadata as Record<string, unknown>)
      : {};

  // Trimmed and capped: the label is shown back to the user in a list, and a
  // very long one is a layout problem rather than a security one.
  return {
    method,
    wrappedKey,
    metadata,
    label: String(value.label ?? '')
      .trim()
      .slice(0, 100),
  };
}

/** GET /api/keys/wrappers — every way this account can unlock its vault. */
apiRouter.get('/keys/wrappers', async (c) => {
  return c.json({ wrappers: await listWrappers(c.env.DB, c.get('userId')) });
});

/**
 * POST /api/keys/wrappers — register another way in.
 *
 * The vault key is unchanged, so nothing is re-encrypted and no search token is
 * rebuilt. Only the caller's device could have produced the wrapped key, since
 * only it holds both the vault key and the new secret.
 */
apiRouter.post('/keys/wrappers', async (c) => {
  const t = c.get('t');
  const wrapper = parseWrapper(await readJson<Record<string, unknown>>(c));
  if (!wrapper) return c.json({ error: t('api.contentRequired') }, 400);

  if (!(await getKeyMaterial(c.env.DB, c.get('userId')))) {
    return c.json({ error: t('errors.notFound') }, 404);
  }

  const added = await addWrapper(c.env.DB, c.get('userId'), {
    id: crypto.randomUUID(),
    ...wrapper,
  });
  // A second Drive file or a second recovery key would be a door sealed under a
  // secret the user no longer has a copy of.
  if (!added) return c.json({ error: t('api.wrapperExists') }, 409);

  return c.json({ success: true });
});

/**
 * DELETE /api/keys/wrappers/:id — revoke one way in.
 *
 * Refused when it is the last one. Every other guard on this route is about
 * correctness; this one is about the fact that the mistake is unrecoverable.
 */
apiRouter.delete('/keys/wrappers/:id', async (c) => {
  const t = c.get('t');
  const outcome = await deleteWrapper(c.env.DB, c.get('userId'), c.req.param('id'));

  if (outcome === 'not-found') return c.json({ error: t('errors.notFound') }, 404);
  if (outcome === 'last-remaining') return c.json({ error: t('api.wrapperLastRemaining') }, 409);
  return c.json({ success: true });
});

/**
 * POST /api/keys/wrappers/:id/used — record a successful unlock.
 *
 * Advisory only. The Worker cannot verify that an unlock happened — it never
 * sees the secret or the result — so this is a convenience for the device list,
 * not evidence of anything.
 */
apiRouter.post('/keys/wrappers/:id/used', async (c) => {
  await touchWrapper(c.env.DB, c.get('userId'), c.req.param('id'));
  return c.json({ success: true });
});

/**
 * GET /api/keys/public/:userId — someone else's public key, for sharing.
 *
 * Public keys are not secret, but the lookup still sits behind authentication:
 * an open endpoint would let anyone enumerate which user ids exist.
 */
apiRouter.get('/keys/public/:userId', async (c) => {
  const t = c.get('t');
  const publicKey = await getPublicKey(c.env.DB, c.req.param('userId'));
  if (!publicKey) return c.json({ error: t('errors.notFound') }, 404);
  return c.json({ publicKey });
});

// ── Users and search ──

/** GET /api/users/search — an empty query returns nothing, not everyone. */
apiRouter.get('/users/search', async (c) => {
  const query = (c.req.query('q') ?? '').trim();
  if (!query) return c.json({ users: [] });
  const users = await searchUsers(c.env.DB, query, 10, c.get('workspaceId'));
  return c.json({
    users: users.map((u) => ({ id: u.id, username: u.username, name: u.name || u.username })),
  });
});

/** GET /api/search */
/**
 * POST /api/search
 *
 * A POST, not a GET, because the body carries query token hashes. Putting them
 * in a query string would write them into access logs and browser history —
 * which would not reveal the search term, but would make the same search
 * trivially linkable across requests.
 *
 * The server matches hashes and returns page ids and ciphertext titles; the
 * client decrypts the titles and builds any snippet itself, because nothing
 * here can read a word of the note.
 */
apiRouter.post('/search', async (c) => {
  const body = await readJson<{ tokens?: unknown; contentStatus?: unknown }>(c);
  const tokens = Array.isArray(body.tokens)
    ? body.tokens.filter((token): token is string => typeof token === 'string')
    : [];
  if (tokens.length === 0) return c.json({ results: [] });

  const userId = c.get('userId');
  const hits = await searchByTokens(c.env.DB, tokens, userId, await userTeamIds(c.env.DB, userId),
    20, parseSearchContentStatus(body.contentStatus));

  const results = [];
  for (const hit of hits) {
    const page = await getPage(c.env.DB, hit.pageId);
    if (
      !page ||
      !(await canAccessPage(c.env.DB, userId, page)) ||
      (c.get('workspaceId') && page.workspaceId !== c.get('workspaceId'))
    )
      continue;
    results.push({
      id: page.id,
      title: page.title,
      icon: page.icon,
      wrappedKey: page.wrappedKey ?? null,
      matches: hit.matches,
      ...(hit.archived && { archived: true }),
    });
  }
  return c.json({ results });
});

// ── Favourites ──

apiRouter.get('/favorites', async (c) => {
  const favorites = await listFavorites(c.env.DB, c.get('userId')),
    visible = [];
  for (const id of favorites) {
    const page = await getPage(c.env.DB, id);
    if (
      page &&
      (await canAccessPage(c.env.DB, c.get('userId'), page)) &&
      (!c.get('workspaceId') || page.workspaceId === c.get('workspaceId'))
    )
      visible.push(id);
  }
  return c.json({ favorites: visible });
});

apiRouter.put('/favorites/:pageId', async (c) => {
  const got = await accessPage(c, c.req.param('pageId'));
  if ('response' in got) return got.response;
  return c.json({ favorites: await toggleFavorite(c.env.DB, c.get('userId'), got.page.id) });
});

// ── Database pages ──
apiRouter.route('/database', databaseRouter);

// ── Trash ──

apiRouter.get('/trash', async (c) => {
  const userId = c.get('userId');
  const items = await listTrashMetadata(
    c.env.DB,
    userId,
    await userTeamIds(c.env.DB, userId),
    c.get('workspaceId'),
  );
  c.header('Cache-Control', 'private, no-store');
  return c.json({ items });
});

apiRouter.get('/trash/:id', async (c) => {
  const userId = c.get('userId');
  const snapshot = await previewTrash(c.env.DB, userId, await userTeamIds(c.env.DB, userId), c.get('workspaceId'), c.req.param('id'));
  c.header('Cache-Control', 'private, no-store');
  return snapshot ? c.json(snapshot) : c.json({ error: c.get('t')('errors.notFound') }, 404);
});

/**
 * Confirms the caller owns a trash entry.
 *
 * Distinguishes "no such entry" from "not yours", which is why the lookup is
 * separate from the access check: without it any signed-in user could
 * permanently destroy another user's page by guessing a trash id.
 */
async function accessTrash(c: Context<AppEnv>, id: string): Promise<Response | null> {
  const t = c.get('t');
  const item = await getTrashItem(c.env.DB, id);
  if (!item) return c.json({ error: t('errors.notFound') }, 404);
  const workspace = c.get('workspaceId');
  if (workspace && item.pageMeta.workspaceId !== workspace) return c.json({ error: t('errors.notFound') }, 404);

  const userId = c.get('userId');
  const teamIds = await userTeamIds(c.env.DB, userId);
  const { canAccessTrashMeta } = await import('../db/access');
  if (!(await canAccessTrashMeta(c.env.DB, userId, teamIds, item.pageMeta))) {
    return c.json({ error: t('errors.forbidden') }, 403);
  }
  return null;
}

apiRouter.post('/trash/:id/restore', async (c) => {
  const t = c.get('t');
  const denied = await accessTrash(c, c.req.param('id'));
  if (denied) return denied;
  const primary = await c.env.DB.prepare('SELECT host_id FROM database_retired_primary_sources WHERE trash_id=?')
    .bind(c.req.param('id')).first<{ host_id: string }>();
  let page;
  try {
    page = await restoreFromTrash(c.env.DB, c.req.param('id'), c.get('userId'));
  } catch (error) {
    if (error instanceof DatabaseRowRestoreConflict) return c.json({ error: error.message }, 409);
    throw error;
  }
  if (!page) return c.json({ error: t('errors.notFound') }, 404);
  const hostId = page.type === 'database' ? await ownedDatabaseSourceHost(c.env.DB, page.id) : null;
  const sourceView = hostId ? await c.env.DB.prepare(`SELECT page_id AS databaseId,id AS viewId
      FROM linked_database_views WHERE page_id=? AND source_id=? AND host_kind='database'
      ORDER BY rowid LIMIT 1`).bind(hostId, page.id).first<{ databaseId: string; viewId: string }>()
    : primary?.host_id === page.id ? await c.env.DB.prepare(`SELECT page_id AS databaseId,content ->> '$.defaultViewId' AS viewId
        FROM page_content WHERE page_id=? AND type='database'`).bind(page.id).first<{ databaseId: string; viewId: string }>() : null;
  return c.json({ success: true, page, ...(sourceView && { sourceView }) });
});

apiRouter.delete('/trash/:id', async (c) => {
  const denied = await accessTrash(c, c.req.param('id'));
  if (denied) return denied;
  if (!await permanentDelete(c.env.DB, c.req.param('id')))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  return c.json({ success: true });
});

apiRouter.delete('/trash', async (c) => {
  const userId = c.get('userId');
  await emptyTrash(c.env.DB, userId, await userTeamIds(c.env.DB, userId), c.get('workspaceId'));
  return c.json({ success: true });
});

// ── History ──

apiRouter.get('/history/:id', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const versions = await listHistory(c.env.DB, got.page.id);
  const content = await c.env.DB.prepare(
    'SELECT updated_at AS updatedAt FROM page_content WHERE page_id=?',
  )
    .bind(got.page.id)
    .first<{ updatedAt: number }>();
  return c.json({
    updatedAt: Math.max(got.page.updatedAt, content?.updatedAt ?? 0),
    contentUpdatedAt: content?.updatedAt ?? 0,
    versions: versions.map((v) => ({
      filename: v.filename,
      createdAt: v.createdAt,
      date: new Date(v.createdAt).toISOString(),
    })),
  });
});

apiRouter.get('/history/:id/version/:filename', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const filename = c.req.param('filename');
  const version = await getHistoryVersion(c.env.DB, got.page.id, filename);
  if (!version) return c.json({ error: t('errors.notFound') }, 404);
  return c.json({
    content: got.page.type === 'database' ? chartSafeDatabaseContent(version.content) : version.content,
    filename,
    createdAt: version.createdAt,
  });
});

function isRestorableDocument(content: string) {
  try {
    if (content.trimStart().startsWith('{')) {
      const wrapper: unknown = JSON.parse(content);
      if (
        !wrapper ||
        typeof wrapper !== 'object' ||
        !('format' in wrapper) ||
        wrapper.format !== 'markdown' ||
        !('content' in wrapper) ||
        typeof wrapper.content !== 'string'
      )
        return false;
    }
    return !isParseError(parseContent(content));
  } catch {
    return false;
  }
}

apiRouter.post('/history/:id/version/:filename/restore', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'), 'edit');
  if ('response' in got) return got.response;
  const { page } = got;
  if (page.type !== 'doc' || page.wrappedKey)
    return c.json({ error: 'This version cannot be restored as a document.' }, 409);

  const body = await c.req.json<{ contentUpdatedAt?: number }>().catch(() => null);
  const expected = body?.contentUpdatedAt;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0)
    return c.json({ error: 'A current document revision is required.' }, 400);
  const [version, previous] = await Promise.all([
    getHistoryVersion(c.env.DB, page.id, c.req.param('filename')),
    getPageContent(c.env.DB, page.id),
  ]);
  if (!version) return c.json({ error: t('errors.notFound') }, 404);
  if (!isRestorableDocument(version.content))
    return c.json({ error: 'This saved document cannot be read.' }, 422);

  const db = c.env.DB;
  const actor = c.get('user');
  if (permissionRank(await pagePermission(db, actor.id, page, false)) < permissionRank('edit'))
    return c.json({ error: t('errors.forbidden') }, 403);
  const conflict = () => c.json({ error: 'The document changed. Review it before restoring.' }, 409);
  if (!previous || previous.type !== 'doc' || previous.updatedAt !== expected) return conflict();
  if (previous.content === version.content)
    return c.json({ restored: false, updatedAt: previous.updatedAt });

  const live = c.env.RESTORE_LIVE_DOCUMENT?.(page.id, version.content, expected, actor);
  if (live?.status === 'conflict') return conflict();
  if (live?.status === 'complete')
    return c.json({ restored: live.restored, updatedAt: live.updatedAt });

  const now = Math.max(Date.now(), previous.updatedAt + 1);
  const write = db
    .prepare(
      `UPDATE page_content SET content=?,updated_at=?
       WHERE page_id=? AND type='doc' AND updated_at=? AND content=?
         AND EXISTS(SELECT 1 FROM pages_meta WHERE id=? AND type='doc' AND COALESCE(wrapped_key,'')='')
         AND (${pagePermissionRankQuery(false)})>=?`,
    )
    .bind(
      version.content, now, page.id, previous.updatedAt, previous.content, page.id,
      page.id, actor.id, actor.id, actor.id, actor.id, permissionRank('edit'),
    );
  try {
    await db.batch([
      write,
      db.prepare(
        "SELECT CASE WHEN changes()=1 THEN 1 ELSE json('page_history_revision_conflict') END",
      ),
      db.prepare('UPDATE pages_meta SET updated_at=MAX(updated_at,?) WHERE id=?').bind(now, page.id),
      ...documentSnapshot(db, page.id, previous.content, now),
      recordPageEditor(db, page.id, actor.id, now),
      recordWorkspaceActivity(db, {
        ...workspaceActivityActor(actor), pageId: page.id, kind: 'pageEdited', createdAt: now,
      }),
    ]);
  } catch (error) {
    const [current, currentPage] = await Promise.all([
      getPageContent(db, page.id),
      getPage(db, page.id),
    ]);
    if (
      currentPage &&
      permissionRank(await pagePermission(db, actor.id, currentPage, false)) < permissionRank('edit')
    )
      return c.json({ error: t('errors.forbidden') }, 403);
    if (
      !current ||
      current.type !== 'doc' ||
      current.updatedAt !== expected ||
      current.content !== previous.content ||
      currentPage?.type !== 'doc' ||
      currentPage.wrappedKey
    )
      return conflict();
    throw error;
  }
  return c.json({ restored: true, updatedAt: now });
});

// ── Comments ──

/**
 * Confirms the caller may act on a specific comment.
 *
 * Page access alone is not enough for delete and resolve: inside a shared team
 * every member could otherwise remove anyone's comment.
 */
async function accessComment(
  c: Context<AppEnv>,
  page: Page,
  id: string,
): Promise<{ comment: Comment } | { response: Response }> {
  const t = c.get('t');
  const comment = await getComment(c.env.DB, page.id, id);
  if (!comment) return { response: c.json({ error: t('errors.notFound') }, 404) };
  const userId = c.get('userId');
  if (comment.authorId !== userId && page.ownerId !== userId) {
    return { response: c.json({ error: t('errors.forbidden') }, 403) };
  }
  return { comment };
}

apiRouter.get('/comments/:id', async (c) => {
  c.header('Cache-Control', 'no-store');
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  if (c.req.query('readState') === '1') {
    const username = c.get('sessionId') ? c.get('user').username : undefined;
    return c.json(await listCommentsWithReadState(c.env.DB, got.page.id, { id: c.get('userId'), username }));
  }
  return c.json({ comments: await listComments(c.env.DB, got.page.id) });
});

apiRouter.get('/comments/:id/preferences', async (c) => {
  c.header('Cache-Control', 'no-store');
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const notificationMode = await getCommentNotificationMode(c.env.DB, got.page.id, c.get('userId'));
  return c.json({ notificationMode });
});

apiRouter.put('/comments/:id/preferences', async (c) => {
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const { mode } = await readJson<{ mode: unknown }>(c);
  if (mode !== 'replies' && mode !== 'all')
    return c.json({ error: c.get('t')('api.invalidCommentNotificationMode') }, 400);
  await setCommentNotificationMode(c.env.DB, got.page.id, c.get('userId'), mode);
  return c.json({ success: true, notificationMode: mode });
});

apiRouter.put('/comments/:id/:commentId/mute', async (c) => {
  const t = c.get('t');
  if (!c.get('sessionId')) return c.json({ error: t('errors.unauthorized') }, 401);
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const { muted } = await readJson<{ muted: unknown }>(c);
  if (typeof muted !== 'boolean') return c.json({ error: t('api.invalidCommentMute') }, 400);
  const db = c.env.DB, pageId = got.page.id, threadId = c.req.param('commentId');
  const reader = { id: c.get('userId'), username: c.get('user').username };
  const { comments } = await listCommentsWithReadState(db, pageId, reader);
  const root = comments.find(({ id, parentId }) => id === threadId && parentId === null);
  if (!root) return c.json({ error: t('errors.notFound') }, 404);
  if (root.muted === undefined) return c.json({ error: t('errors.forbidden') }, 403);
  if (!(await setCommentThreadMuted(db, pageId, threadId, reader.id, muted)))
    return c.json({ error: t('errors.notFound') }, 404);
  return c.json({ success: true, muted });
});

apiRouter.put('/comments/:id/:commentId/read', async (c) => {
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  const { commentIds } = await readJson<{ commentIds: unknown }>(c);
  if (!Array.isArray(commentIds) || commentIds.length > 256 ||
      !commentIds.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))
    return c.json({ error: c.get('t')('api.invalidCommentReadBatch') }, 400);
  if (!(await markCommentsRead(c.env.DB, got.page.id, c.req.param('commentId'), c.get('userId'), commentIds)))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  return c.json({ success: true });
});

apiRouter.delete('/comments/:id/:commentId/read', async (c) => {
  const got = await accessPage(c, c.req.param('id'), 'view');
  if ('response' in got) return got.response;
  if (!(await markThreadUnread(c.env.DB, got.page.id, c.req.param('commentId'), c.get('userId'))))
    return c.json({ error: c.get('t')('errors.notFound') }, 404);
  return c.json({ success: true });
});

apiRouter.post('/comments/:id', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;

  const body = await readJson<{ text?: string; parentId?: string | null; blockId?: unknown; textAnchor?: unknown; propertyId?: unknown }>(c);
  const text = String(body.text ?? '');
  if (!text) return c.json({ error: t('api.textRequired') }, 400);
  const parentId = body.parentId ? String(body.parentId) : null;
  const blockId = body.blockId;
  if (blockId != null && (parentId !== null || got.page.type !== 'doc' || !isDocumentBlockId(blockId)))
    return c.json({ error: t('api.invalidCommentAnchor') }, 400);
  const textAnchor = body.textAnchor != null && !got.page.wrappedKey &&
    normalizeCommentTextAnchor(body.textAnchor, blockId);
  if (body.textAnchor != null && !textAnchor)
    return c.json({ error: t('api.invalidCommentAnchor') }, 400);

  const user = c.get('user');
  const { propertyId } = body;
  const propertyTarget = propertyId != null && parentId === null && blockId == null && body.textAnchor == null &&
    isDatabasePropertyCommentId(propertyId)
    ? await databaseRowPropertyCommentTarget(c.env.DB, got.page, user.id, propertyId)
    : undefined;
  if (propertyId != null && !propertyTarget)
    return c.json({ error: t('api.invalidPropertyCommentAnchor') }, 400);
  const comment: Comment = {
    pageId: got.page.id,
    id: commentId(),
    text,
    authorId: user.id,
    authorName: user.username || t('common.anonymous'),
    parentId,
    ...(typeof blockId === 'string' && { blockId }),
    ...(textAnchor && { textAnchor }),
    ...(typeof propertyId === 'string' && { propertyId }),
    resolved: false,
    createdAt: Date.now(),
    reactions: [],
  };
  if (!(await insertComment(c.env.DB, comment, propertyTarget, workspaceActivityActor(user))))
    return propertyTarget ? c.json({ error: t('api.propertyCommentTargetChanged') }, 409)
      : c.json({ error: t('errors.notFound') }, 404);
  return c.json({ success: true, comment });
});

apiRouter.patch('/comments/:id/:commentId', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'), 'comment');
  if ('response' in got) return got.response;
  const { text, expectedText } = await readJson<{ text: unknown; expectedText: unknown }>(c);
  if (typeof text !== 'string' || !text.trim()) return c.json({ error: t('api.textRequired') }, 400);
  if (expectedText !== undefined && typeof expectedText !== 'string')
    return c.json({ error: t('api.invalidCommentEdit') }, 400);

  const db = c.env.DB, pageId = got.page.id, commentId = c.req.param('commentId'), authorId = c.get('userId');
  const comment = await editComment(db, pageId, commentId, authorId, text, expectedText);
  if (comment) return c.json({ success: true, comment });

  const current = await getComment(db, pageId, commentId);
  if (!current) return c.json({ error: t('errors.notFound') }, 404);
  if (current.authorId !== authorId) return c.json({ error: t('errors.forbidden') }, 403);
  return c.json({ error: t('api.commentEditConflict') }, 409);
});

apiRouter.put('/comments/:id/:commentId/resolve', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const target = await accessComment(c, got.page, c.req.param('commentId'));
  if ('response' in target) return target.response;

  await setResolved(c.env.DB, got.page.id, target.comment.id, !target.comment.resolved);
  return c.json({
    success: true,
    comment: await getComment(c.env.DB, got.page.id, target.comment.id),
  });
});

apiRouter.put('/comments/:id/:commentId/react', async (c) => {
  const t = c.get('t');
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;

  const body = await readJson<{ emoji?: string }>(c);
  const emoji = String(body.emoji ?? '');
  if (!emoji) return c.json({ error: t('api.emojiRequired') }, 400);

  const user = c.get('user');
  // Anyone who can read the page may react; only authorship gates delete and
  // resolve, matching the Express behaviour.
  const result = await toggleReaction(
    c.env.DB,
    got.page.id,
    c.req.param('commentId'),
    emoji,
    user.id,
    user.username,
  );
  if (result === null) return c.json({ error: t('errors.notFound') }, 404);
  return c.json({
    success: true,
    comment: await getComment(c.env.DB, got.page.id, c.req.param('commentId')),
  });
});

apiRouter.delete('/comments/:id/:commentId', async (c) => {
  const got = await accessPage(c, c.req.param('id'));
  if ('response' in got) return got.response;
  const target = await accessComment(c, got.page, c.req.param('commentId'));
  if ('response' in target) return target.response;

  await deleteComment(c.env.DB, got.page.id, target.comment.id);
  return c.json({ success: true });
});

// ── Teams ──

apiRouter.get('/teams', async (c) =>
  c.json({ teams: await listTeamsForUser(c.env.DB, c.get('userId'), c.get('workspaceId')) }),
);

apiRouter.post('/teams', async (c) => {
  const t = c.get('t');
  const body = await readJson<{ name?: string }>(c);
  const name = String(body.name ?? '').trim();
  if (!name) return c.json({ error: t('api.teamNameRequired') }, 400);

  const userId = c.get('userId');
  const now = Date.now();
  const workspaceId = c.get('workspaceId') ?? (await defaultWorkspace(c.env.DB, userId)).id;
  const team: Team = {
    id: `t_${commentId()}`,
    name,
    ownerId: userId,
    members: [userId],
    workspaceId,
    createdAt: now,
    updatedAt: now,
  };
  await insertTeam(c.env.DB, team);
  return c.json(team);
});

apiRouter.get('/teams/:teamId', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (!team.members.includes(c.get('userId'))) return c.json({ error: t('errors.forbidden') }, 403);

  const members = await Promise.all(team.members.map((id) => getUserById(c.env.DB, id)));
  return c.json({
    ...team,
    memberDetails: team.members.map((id, i) => ({
      id,
      username: members[i]?.username ?? t('common.unknown'),
    })),
  });
});

apiRouter.put('/teams/:teamId', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (team.ownerId !== c.get('userId')) return c.json({ error: t('api.teamOwnerOnlyUpdate') }, 403);

  const body = await readJson<{ name?: string }>(c);
  await updateTeam(
    c.env.DB,
    team.id,
    typeof body.name === 'string' ? { name: body.name.trim() } : {},
  );
  return c.json((await getTeam(c.env.DB, team.id)) ?? team);
});

apiRouter.delete('/teams/:teamId', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (team.isDefault) return c.json({ error: t('workspace.defaultTeamProtected') }, 400);
  if (team.ownerId !== c.get('userId')) return c.json({ error: t('api.teamOwnerOnlyDelete') }, 403);

  // pages_meta.team_id cascades, so the team's pages must reach trash BEFORE
  // the team row goes. Deleting the team first hard-deletes every page, its
  // content, its comments and its history with no way back.
  const pages = await c.env.DB.prepare('SELECT id FROM pages_meta WHERE team_id = ?')
    .bind(team.id)
    .all<{ id: string }>();
  for (const row of pages.results ?? []) await trashPage(c.env.DB, row.id);

  await deleteTeam(c.env.DB, team.id);
  return c.json({ success: true });
});

apiRouter.post('/teams/:teamId/invite', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (!team.members.includes(c.get('userId'))) return c.json({ error: t('errors.forbidden') }, 403);

  const body = await readJson<{ username?: string }>(c);
  const username = String(body.username ?? '').trim();
  if (!username) return c.json({ error: t('api.usernameRequired') }, 400);
  if (team.workspaceId) {
    const target = await getUserByUsername(c.env.DB, username);
    if (!target || !(await workspaceRole(c.env.DB, team.workspaceId, target.id)))
      return c.json({ error: t('workspace.inviteFirst') }, 400);
  }

  const invite: Invite = {
    id: `inv_${commentId()}`,
    teamId: team.id,
    username: username.toLowerCase(),
    invitedBy: c.get('userId'),
    status: 'pending',
    createdAt: Date.now(),
  };
  await insertInvite(c.env.DB, invite);
  return c.json(invite);
});

apiRouter.post('/teams/:teamId/leave', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (team.isDefault) return c.json({ error: t('workspace.defaultTeamProtected') }, 400);
  if (team.ownerId === c.get('userId'))
    return c.json({ error: t('api.teamOwnerCannotLeave') }, 400);

  await removeMember(c.env.DB, team.id, c.get('userId'));
  // Forward-only: this does not reach pages they already read.
  await revokeTeamShares(c.env.DB, team.id, c.get('userId'));
  return c.json({ success: true });
});

// ── Team page keys ──
//
// A team page is encrypted under one key. Every member needs their own copy of
// it, wrapped so only they can open it — and only a member who already holds the
// key can produce one, because the Worker cannot. So a new member sees the pages
// before they can read them, and some existing member's device fills the gap on
// its next visit. That window is inherent to group encryption without a
// server-held key; the UI has to show it rather than let it look like breakage.

/**
 * GET /api/teams/:teamId/key-requests
 *
 * Which members are missing which page keys, with the public keys needed to
 * wrap for them. Answered for any member, since the reply reveals only who
 * belongs to the team and which pages exist — both already visible to them.
 */
apiRouter.get('/teams/:teamId/key-requests', async (c) => {
  const t = c.get('t');
  const team = await getTeam(c.env.DB, c.req.param('teamId'));
  if (!team) return c.json({ error: t('errors.notFound') }, 404);
  if (!team.members.includes(c.get('userId'))) {
    return c.json({ error: t('api.teamNotMember') }, 403);
  }

  const requests = [];
  for (const memberId of team.members) {
    if (memberId === c.get('userId')) continue;
    const missing = await listPagesMissingShare(c.env.DB, team.id, memberId);
    if (missing.length === 0) continue;

    // No public key means that member has never set up a vault. Nothing can be
    // wrapped for them yet, so they are reported rather than silently skipped.
    const publicKey = await getPublicKey(c.env.DB, memberId);
    requests.push({ userId: memberId, publicKey, pageIds: missing });
  }

  return c.json({ requests });
});

/**
 * PUT /api/pages/shares
 *
 * Writes page keys wrapped for other people. The caller must be able to reach
 * every page named, which is what stops one member handing out keys to pages
 * they cannot see themselves.
 */
apiRouter.put('/pages/shares', async (c) => {
  const t = c.get('t');
  const body = await readJson<{ shares?: unknown }>(c);
  const raw = Array.isArray(body.shares) ? body.shares : [];

  const shares: Array<{ pageId: string; userId: string; wrappedKey: string }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const pageId = String(e.pageId ?? '');
    const userId = String(e.userId ?? '');
    const wrappedKey = String(e.wrappedKey ?? '');
    if (pageId && userId && wrappedKey) shares.push({ pageId, userId, wrappedKey });
  }
  if (shares.length === 0) return c.json({ error: t('api.contentRequired') }, 400);

  // Capped so one request cannot fan out into an unbounded batch.
  if (shares.length > 200) return c.json({ error: t('api.tooManyShares') }, 400);

  const checked = new Set<string>();
  for (const share of shares) {
    if (checked.has(share.pageId)) continue;
    const page = await getPage(c.env.DB, share.pageId);
    if (!page || permissionRank(await pagePermission(c.env.DB, c.get('userId'), page)) < 3) {
      return c.json({ error: t('errors.forbidden') }, 403);
    }
    checked.add(share.pageId);
  }

  await putShares(c.env.DB, c.get('userId'), shares);
  return c.json({ success: true, written: shares.length });
});

// ── Invites ──

apiRouter.get('/invites', async (c) =>
  c.json({ invites: await listInvitesForUsername(c.env.DB, c.get('user').username) }),
);

/**
 * Confirms an invite is addressed to the caller.
 *
 * Without this any signed-in user who learned an invite id could join that team
 * and gain read/write on every one of its pages.
 */
async function accessInvite(
  c: Context<AppEnv>,
  id: string,
): Promise<{ invite: Invite } | { response: Response }> {
  const t = c.get('t');
  const invite = await getInvite(c.env.DB, id);
  if (!invite || invite.status !== 'pending')
    return { response: c.json({ error: t('errors.notFound') }, 404) };
  if (invite.username.toLowerCase() !== c.get('user').username.toLowerCase()) {
    return { response: c.json({ error: t('errors.forbidden') }, 403) };
  }
  return { invite };
}

apiRouter.post('/invites/:inviteId/accept', async (c) => {
  const t = c.get('t');
  const got = await accessInvite(c, c.req.param('inviteId'));
  if ('response' in got) return got.response;
  if (!got.invite.teamId) return c.json({ error: t('errors.notFound') }, 404);
  const invitedTeam = await getTeam(c.env.DB, got.invite.teamId);
  if (
    invitedTeam?.workspaceId &&
    !(await workspaceRole(c.env.DB, invitedTeam.workspaceId, c.get('userId')))
  )
    return c.json({ error: t('errors.forbidden') }, 403);

  await addMember(c.env.DB, got.invite.teamId, c.get('userId'));
  await setInviteStatus(c.env.DB, got.invite.id, 'accepted');
  return c.json({ success: true, team: await getTeam(c.env.DB, got.invite.teamId) });
});

apiRouter.post('/invites/:inviteId/decline', async (c) => {
  const got = await accessInvite(c, c.req.param('inviteId'));
  if ('response' in got) return got.response;
  await setInviteStatus(c.env.DB, got.invite.id, 'declined');
  return c.json({ success: true });
});

// ── Uploads ──

/** POST /api/upload */
apiRouter.post('/upload', async (c) => {
  const t = c.get('t');

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: t('api.fileRequired') }, 400);
  }

  const file = form.get('file');
  if (!(file instanceof File)) return c.json({ error: t('api.fileRequired') }, 400);
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: t('api.fileRequired') }, 400);

  // The extension comes from the sniffed type, never from file.name. Taking it
  // from the filename is what allowed an HTML payload to be stored as .html and
  // served from this origin.
  const ext = uploadExtension(file.type);
  if (!ext) return c.json({ error: t('api.imageOnly') }, 400);
  const purpose = form.get('purpose');
  if (purpose === 'branding' && !isDefaultAdmin(c.get('user'), c.env.ADMIN_EMAIL))
    return c.json({ error: t('errors.forbidden') }, 403);

  const key = `${uploadKey()}${ext}`;
  await c.env.BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  await c.env.DB.prepare(
    'INSERT INTO uploaded_assets(asset_key,workspace_id,created_by) VALUES (?,?,?)',
  )
    .bind(
      key,
      purpose === 'profile' || purpose === 'branding' ? null : (c.get('workspaceId') ?? null),
      c.get('userId'),
    )
    .run();
  return c.json({ url: `/uploads/${key}` });
});

// ── Link previews ──

/** GET /api/og */
apiRouter.get('/og', async (c) => {
  const t = c.get('t');
  const url = c.req.query('url');
  if (!url) return c.json({ error: t('api.urlRequired') }, 400);

  const preview = await fetchOgPreview(url);
  // One response for every failure mode. Distinct statuses would turn this into
  // a probe for which hosts and ports answer.
  if (!preview) return c.json({ error: t('api.pageFetchFailed') }, 502);
  return c.json(preview);
});
