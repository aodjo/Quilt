import type { Namespace, PageRecord } from '../domain';
/**
 * Pages library backed by SQLite storage.
 */
const fs = require('fs');
const path = require('path');
const { customAlphabet } = require('nanoid');
const {
  readNamespace,
  writeNamespace,
  runInTransaction,
  isMigrationApplied,
  markMigrationApplied,
  getPageContent: getStoredPageContent,
  setPageContent: setStoredPageContent,
  removePageContent: removeStoredPageContent,
  getTrashContent: getStoredTrashContent,
  setTrashContent: setStoredTrashContent,
  removeTrashContent: removeStoredTrashContent,
  capturePageRelations,
  restorePageRelations,
  addHistoryVersion,
  listHistoryVersions,
  getHistoryVersion: getStoredHistoryVersion,
  pruneHistoryVersions,
} = require('./db.ts') as import('./db.ts').Module;

/**
 * One-shot ledger marker for the pre-scope orphan page import.
 *
 * Claiming ownerless pages was only ever correct for the long-past filesystem
 * import, so it is allowed to happen at most once per database.
 */
const ORPHAN_CLAIM_MIGRATION_NAME = 'orphan_personal_pages_claimed_v1';

/**
 * Generates page and comment IDs.
 *
 * @return {string}
 */
const nanoid = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);

/**
 * Root directory holding the legacy filesystem import folders.
 *
 * Mirrors the QUILT_DATA_DIR override in lib/db.ts so both halves of the
 * storage layer always agree on where the data lives.
 */
const DATA_DIR = process.env.QUILT_DATA_DIR
  ? path.resolve(process.env.QUILT_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const DOCS_DIR = path.join(DATA_DIR, 'docs');

/**
 * Reads all pages metadata.
 *
 * @return {Object<string, Object>}
 */
function readPages(): Namespace<PageRecord> {
  return readNamespace('pages', {});
}

/**
 * Writes all pages metadata.
 *
 * @param {Object<string, Object>} data
 * @return {void}
 */
function writePages(data: { [x: string]: any }) {
  writeNamespace('pages', data);
}

/**
 * Reads team metadata for access checks.
 *
 * @return {Object<string, Object>}
 */
function readTeamsFile(): Record<string, any> {
  return readNamespace('teams', {});
}

/**
 * Reads trash metadata.
 *
 * @return {Object<string, Object>}
 */
function readTrashMeta(): Record<string, any> {
  return readNamespace('trash-meta', {});
}

/**
 * Writes trash metadata.
 *
 * @param {Object<string, Object>} data
 * @return {void}
 */
function writeTrashMeta(data: { [x: string]: any }) {
  writeNamespace('trash-meta', data);
}

/**
 * Reads favorite metadata.
 *
 * @return {Object<string, string[]>}
 */
function readFavorites(): Record<string, string[]> {
  return readNamespace('favorites', {});
}

/**
 * Writes favorite metadata.
 *
 * @param {Object<string, string[]>} data
 * @return {void}
 */
function writeFavorites(data: { [x: string]: string[] }) {
  writeNamespace('favorites', data);
}

/**
 * Reads comment metadata.
 *
 * @return {Object<string, Object[]>}
 */
function readComments(): Record<string, any> {
  return readNamespace('comments', {});
}

/**
 * Writes comment metadata.
 *
 * @param {Object<string, Object[]>} data
 * @return {void}
 */
function writeComments(data: { [x: string]: any[] }) {
  writeNamespace('comments', data);
}

/**
 * Creates an empty content payload for a new page.
 *
 * @param {Object} page
 * @param {string} page.type
 * @param {string} page.title
 * @return {{ type: string, content: string }}
 */
function buildInitialContent(page: { type: string; title: string }) {
  if (page.type === 'database') {
    return {
      type: 'database',
      content: JSON.stringify(
        {
          title: page.title,
          schema: { properties: [{ id: 'title', name: '제목', type: 'title' }] },
          rows: [],
        },
        null,
        2,
      ),
    };
  }

  return { type: 'doc', content: '' };
}

/**
 * Returns true when user can access a page.
 *
 * Denies by default: a page with a missing or unknown scope belongs to nobody,
 * so nobody may read or write it.
 *
 * @param {string} userId
 * @param {Object} page
 * @return {boolean}
 */
function canAccessPage(userId: string, page: any) {
  if (!page || !userId) return false;
  if (page.scope === 'personal') return !!page.ownerId && page.ownerId === userId;
  if (page.scope === 'team') {
    const teams = readTeamsFile();
    const team = teams[page.teamId];
    return !!team && Array.isArray(team.members) && team.members.includes(userId);
  }
  return false;
}

/**
 * Creates a hierarchical tree from a flat page list.
 *
 * @param {Object[]} pageList
 * @return {Object[]}
 */
function buildTree(pageList: any[]): any[] {
  const nodeMap = {};
  const parentMap = {};
  for (const p of pageList) {
    nodeMap[p.id] = { ...p, children: [] };
    parentMap[p.id] = p.parentId || null;
  }

  const createsCycle = (childId, parentId) => {
    let cursor = parentId;
    const visited = new Set<string>();
    while (cursor) {
      if (cursor === childId) return true;
      if (visited.has(cursor)) return true;
      visited.add(cursor);
      cursor = parentMap[cursor] || null;
    }
    return false;
  };

  const roots = [];
  for (const p of pageList) {
    const parentId = p.parentId;
    if (parentId && nodeMap[parentId] && !createsCycle(p.id, parentId)) {
      nodeMap[parentId].children.push(nodeMap[p.id]);
    } else {
      roots.push(nodeMap[p.id]);
    }
  }

  const sortNodes = (nodes) => {
    nodes.sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));
    for (const n of nodes) {
      if (n.children.length > 0) sortNodes(n.children);
    }
  };

  sortNodes(roots);
  return roots;
}

/**
 * Returns true when a page can be moved under a parent.
 *
 * @param {Object<string, Object>} pages
 * @param {Object} page
 * @param {string|null|undefined} parentId
 * @return {boolean}
 */
function canMoveToParent(pages: { [x: string]: any }, page: any, parentId: string) {
  if (parentId === null || parentId === undefined) return true;
  if (parentId === page.id) return false;

  const parent = pages[parentId];
  if (!parent) return false;
  if (parent.scope !== page.scope) return false;
  if (page.scope === 'team' && parent.teamId !== page.teamId) return false;
  if (page.scope === 'personal' && parent.ownerId !== page.ownerId) return false;

  let cursor = parent;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor.id === page.id) return false;
    if (visited.has(cursor.id)) return false;
    visited.add(cursor.id);
    cursor = cursor.parentId ? pages[cursor.parentId] : null;
  }
  return true;
}

/**
 * Gets page metadata by ID.
 *
 * @param {string} id
 * @return {Object|null}
 */
function getPage(id: string): Record<string, any> {
  const pages = readPages();
  return pages[id] || null;
}

/**
 * Creates a page and initial content.
 *
 * @param {Object} options
 * @param {string} [options.title]
 * @param {string|null} [options.parentId]
 * @param {'doc'|'database'} [options.type]
 * @param {'personal'|'team'} [options.scope]
 * @param {string|null} [options.ownerId]
 * @param {string|null} [options.teamId]
 * @return {Object}
 */
function createPage({
  title,
  parentId,
  type,
  scope,
  ownerId,
  teamId,
}: Record<string, any> = {}): Record<string, any> {
  const id = nanoid();
  const pages = readPages();
  const now = Date.now();

  const safeScope = scope || 'personal';
  const safeType = type || 'doc';

  const siblings = Object.values(pages).filter(
    (p) =>
      (parentId ? p.parentId === parentId : !p.parentId) &&
      p.scope === safeScope &&
      (safeScope === 'team' ? p.teamId === teamId : p.ownerId === ownerId),
  );
  const maxOrder = siblings.reduce((max, p) => Math.max(max, p.order ?? 0), -1);

  pages[id] = {
    id,
    title: title || '제목 없음',
    parentId: parentId || null,
    type: safeType,
    icon: '',
    cover: '',
    scope: safeScope,
    ownerId: ownerId || null,
    teamId: teamId || null,
    order: maxOrder + 1,
    createdAt: now,
    updatedAt: now,
  };

  writePages(pages);
  const initial = buildInitialContent(pages[id]);
  setStoredPageContent(id, initial.type, initial.content);
  return pages[id];
}

/**
 * Updates page metadata.
 *
 * @param {string} id
 * @param {Object} fields
 * @return {Object|null}
 */
function updatePage(id: string, fields: any): Record<string, any> {
  const pages = readPages();
  if (!pages[id]) return null;

  const allowed = ['title', 'icon', 'cover', 'parentId'];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      pages[id][key] = fields[key];
    }
  }

  pages[id].updatedAt = Date.now();
  writePages(pages);
  return pages[id];
}

/**
 * Moves one page and its descendants to trash.
 *
 * Must run inside a transaction. Removing the pages_meta row cascades into
 * comments, reactions, favorites and history, so those records are snapshotted
 * into the trash entry first and restored by restoreFromTrash.
 *
 * @param {string} id
 * @return {{ trashId: string }|null}
 */
function trashPageTree(id: string) {
  const pages = readPages();
  const page = pages[id];
  if (!page) return null;

  const now = Date.now();
  const trashId = nanoid();
  const trashMeta = readTrashMeta();
  trashMeta[trashId] = {
    pageId: id,
    pageMeta: { ...page },
    relations: capturePageRelations(id),
    deletedAt: now,
  };
  writeTrashMeta(trashMeta);

  const content = getStoredPageContent(id);
  if (content) {
    setStoredTrashContent(trashId, content.type, content.content, now);
    removeStoredPageContent(id);
  }

  const childIds = Object.keys(pages).filter((k) => pages[k].parentId === id);
  delete pages[id];
  writePages(pages);

  for (const childId of childIds) {
    trashPageTree(childId);
  }

  return { trashId };
}

/**
 * Moves a page to trash atomically.
 *
 * @param {string} id
 * @return {{ trashId: string }|null}
 */
function deletePage(id: string) {
  return runInTransaction(() => trashPageTree(id));
}

/**
 * Reorders a page among siblings.
 *
 * @param {string} pageId
 * @param {string|null|undefined} targetParentId
 * @param {number} targetOrder
 * @return {Object|false|null}
 */
function reorderPage(
  pageId: string,
  targetParentId: string,
  targetOrder: number,
): PageRecord | false | null {
  const pages = readPages();
  const page = pages[pageId];
  if (!page) return null;

  const newParentId = targetParentId === undefined ? page.parentId : targetParentId;
  if (!canMoveToParent(pages, page, newParentId)) return false;
  page.parentId = newParentId;

  const siblings = Object.values(pages).filter(
    (p) =>
      p.id !== pageId &&
      (newParentId ? p.parentId === newParentId : !p.parentId) &&
      p.scope === page.scope &&
      (page.scope === 'team' ? p.teamId === page.teamId : p.ownerId === page.ownerId),
  );
  siblings.sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));

  const orderInput = Number(targetOrder);
  const normalizedOrder = Number.isFinite(orderInput) ? Math.trunc(orderInput) : siblings.length;
  const order = Math.max(0, Math.min(normalizedOrder, siblings.length));
  siblings.splice(order, 0, page);
  for (let i = 0; i < siblings.length; i++) {
    pages[siblings[i].id].order = i;
  }

  page.updatedAt = Date.now();
  writePages(pages);
  return page;
}

/**
 * Returns the page tree for one user.
 *
 * @param {string} userId
 * @param {string[]} teamIds
 * @return {{ personal: Object[], teams: Record<string, Object[]> }}
 */
function getPageTree(userId: string, teamIds: string[]) {
  const pages = readPages();
  const all = Object.values(pages);

  const personal = all.filter((p) => p.scope === 'personal' && p.ownerId === userId);
  const teams: Record<string, PageRecord[]> = {};
  for (const tid of teamIds) {
    teams[tid] = all.filter((p) => p.scope === 'team' && p.teamId === tid);
  }

  return {
    personal: buildTree(personal),
    teams: Object.fromEntries(Object.entries(teams).map(([tid, list]) => [tid, buildTree(list)])),
  };
}

/**
 * Gets persisted page content.
 *
 * @param {string} id
 * @return {string|null}
 */
function getPageContent(id: string) {
  const page = getPage(id);
  if (!page) return null;

  const row = getStoredPageContent(id);
  if (!row) return '';
  return row.content || '';
}

/**
 * Saves page content and creates history snapshot.
 *
 * @param {string} id
 * @param {string} content
 * @return {boolean}
 */
function savePageContent(id: string, content: string) {
  const page = getPage(id);
  if (!page) return false;

  const prev = getStoredPageContent(id);
  if (prev && prev.content && prev.content.trim()) {
    saveHistory(id, prev.content);
  }

  const contentType = page.type === 'database' ? 'database' : 'doc';
  setStoredPageContent(id, contentType, content);

  const pages = readPages();
  if (pages[id]) {
    pages[id].updatedAt = Date.now();
    writePages(pages);
  }

  return true;
}

/**
 * Saves one history snapshot for a page.
 *
 * @param {string} pageId
 * @param {string} content
 * @return {void}
 */
function saveHistory(pageId: string, content: string) {
  const filename = `${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
  addHistoryVersion(pageId, filename, content, Date.now());
  pruneHistoryVersions(pageId, 20);
}

/**
 * Returns history versions for a page.
 *
 * @param {string} pageId
 * @return {Array<{filename: string, date: string}>}
 */
function getHistory(pageId: string) {
  const rows = listHistoryVersions(pageId);
  return rows.map((row) => ({
    filename: row.filename,
    date: row.filename
      .replace('.md', '')
      .replace(/-/g, (m, i) => (i > 18 ? '.' : i === 10 ? 'T' : i > 12 ? ':' : '-')),
  }));
}

/**
 * Returns one history file content.
 *
 * @param {string} pageId
 * @param {string} filename
 * @return {string|null}
 */
function getHistoryVersion(pageId: string, filename: string) {
  const row = getStoredHistoryVersion(pageId, filename);
  return row ? row.content : null;
}

/**
 * Returns true when a user may see and act on one trashed page.
 *
 * Single source of truth for listing, restoring, permanent deletion and
 * emptying, so those four paths can never disagree.
 *
 * @param {string} userId
 * @param {string[]} teamIds
 * @param {Object} pageMeta
 * @return {boolean}
 */
function canAccessTrashMeta(userId: string, teamIds: string[], pageMeta: any) {
  const pm = pageMeta && typeof pageMeta === 'object' ? pageMeta : {};
  if (!userId) return false;
  if (pm.scope === 'personal') return pm.ownerId === userId;
  if (pm.scope === 'team') {
    if (Array.isArray(teamIds) && teamIds.includes(pm.teamId)) return true;
    // Deleting a team trashes its pages, which drops the team from every
    // member's teamIds. Without this fallback those pages would stay in the
    // trash table but be invisible and unrestorable forever, which is the
    // same data loss the soft delete was meant to prevent.
    const teams = readTeamsFile();
    if (!teams[pm.teamId]) return pm.ownerId === userId;
    return false;
  }
  return pm.ownerId === userId;
}

/**
 * Returns true when a user may restore or permanently delete one trash item.
 *
 * @param {string} userId
 * @param {string[]} teamIds
 * @param {string} trashId
 * @return {boolean}
 */
function canAccessTrashItem(userId: string, teamIds: string[], trashId: string) {
  const meta = readTrashMeta();
  const item = meta[trashId];
  if (!item) return false;
  return canAccessTrashMeta(userId, teamIds, item.pageMeta);
}

/**
 * Gets trash items visible to a user.
 *
 * @param {string} userId
 * @param {string[]} teamIds
 * @return {Object[]}
 */
function getTrashList(userId: string, teamIds: string[]): any[] {
  const meta = readTrashMeta();

  return Object.entries(meta)
    .filter(([, info]) => canAccessTrashMeta(userId, teamIds, info.pageMeta))
    .map(([trashId, info]) => ({
      trashId,
      title: info.pageMeta.title,
      type: info.pageMeta.type,
      icon: info.pageMeta.icon || '',
      deletedAt: info.deletedAt,
    }));
}

/**
 * Restores one trash item atomically.
 *
 * Restores the page metadata, its content, and the comments, reactions,
 * favorites and history that were snapshotted when it was trashed.
 *
 * @param {string} trashId
 * @return {Object|null}
 */
function restoreFromTrash(trashId: string): Record<string, any> {
  return runInTransaction(() => {
    const meta = readTrashMeta();
    const item = meta[trashId];
    if (!item) return null;

    const pageId = item.pageId;
    const pageMeta = item.pageMeta;

    const pages = readPages();
    const parentExists = pageMeta.parentId && pages[pageMeta.parentId];
    const restored = {
      ...pageMeta,
      parentId: parentExists ? pageMeta.parentId : null,
      updatedAt: Date.now(),
    };

    // A team page outlives its team (deleteTeam trashes its pages). Restoring
    // it as-is would leave it scoped to a team that no longer exists, so it
    // would render in nobody's sidebar. Hand it back to its owner instead.
    if (restored.scope === 'team' && !readTeamsFile()[restored.teamId]) {
      if (restored.ownerId) {
        restored.scope = 'personal';
        restored.teamId = null;
        restored.parentId = null;
      }
    }

    pages[pageId] = restored;
    writePages(pages);

    const trashContent = getStoredTrashContent(trashId);
    if (trashContent) {
      setStoredPageContent(pageId, trashContent.type, trashContent.content);
      removeStoredTrashContent(trashId);
    }

    restorePageRelations(pageId, item.relations);

    delete meta[trashId];
    writeTrashMeta(meta);
    return pages[pageId];
  });
}

/**
 * Permanently deletes one trash item.
 *
 * @param {string} trashId
 * @return {boolean}
 */
function permanentDelete(trashId: string) {
  return runInTransaction(() => {
    const meta = readTrashMeta();
    const item = meta[trashId];
    if (!item) return false;

    removeStoredTrashContent(trashId);
    delete meta[trashId];
    writeTrashMeta(meta);
    return true;
  });
}

/**
 * Empties trash items accessible to a user.
 *
 * @param {string} userId
 * @param {string[]} teamIds
 * @return {void}
 */
function emptyTrash(userId: string, teamIds: string[]) {
  runInTransaction(() => {
    const meta = readTrashMeta();
    for (const [trashId, item] of Object.entries(meta)) {
      if (!canAccessTrashMeta(userId, teamIds, item.pageMeta)) continue;
      removeStoredTrashContent(trashId);
      delete meta[trashId];
    }
    writeTrashMeta(meta);
  });
}

/**
 * Returns user favorite page IDs.
 *
 * @param {string} userId
 * @return {string[]}
 */
function getUserFavorites(userId: string) {
  const favs = readFavorites();
  return favs[userId] || [];
}

/**
 * Toggles one favorite page.
 *
 * @param {string} userId
 * @param {string} pageId
 * @return {string[]}
 */
function toggleFavorite(userId: string, pageId: string) {
  const favs = readFavorites();
  if (!favs[userId]) favs[userId] = [];

  const idx = favs[userId].indexOf(pageId);
  if (idx === -1) favs[userId].push(pageId);
  else favs[userId].splice(idx, 1);

  writeFavorites(favs);
  return favs[userId];
}

/**
 * Returns comments for a page.
 *
 * @param {string} pageId
 * @return {Object[]}
 */
function getComments(pageId: string): any[] {
  const all = readComments();
  return all[pageId] || [];
}

/**
 * Adds one comment.
 *
 * @param {string} pageId
 * @param {string} text
 * @param {string} authorId
 * @param {string} authorName
 * @param {string|null} parentId
 * @return {Object}
 */
function addComment(
  pageId: string,
  text: string,
  authorId: string,
  authorName: string,
  parentId: string,
): Record<string, any> {
  const all = readComments();
  if (!all[pageId]) all[pageId] = [];

  const comment = {
    id: nanoid(8),
    text,
    authorId: authorId || 'anonymous',
    authorName: authorName || '익명',
    createdAt: Date.now(),
    parentId: parentId || null,
    resolved: false,
    reactions: [],
  };

  all[pageId].push(comment);
  writeComments(all);
  return comment;
}

/**
 * Toggles comment resolved state.
 *
 * @param {string} pageId
 * @param {string} commentId
 * @return {Object|null}
 */
function resolveComment(pageId: string, commentId: string): Record<string, any> {
  const all = readComments();
  if (!all[pageId]) return null;

  const comment = all[pageId].find((c) => c.id === commentId);
  if (!comment) return null;

  comment.resolved = !comment.resolved;
  writeComments(all);
  return comment;
}

/**
 * Toggles one reaction on a comment.
 *
 * @param {string} pageId
 * @param {string} commentId
 * @param {string} emoji
 * @param {string} userId
 * @param {string} userName
 * @return {Object|null}
 */
function toggleReaction(
  pageId: string,
  commentId: string,
  emoji: string,
  userId: string,
  userName: string,
): Record<string, any> {
  const all = readComments();
  if (!all[pageId]) return null;

  const comment = all[pageId].find((c) => c.id === commentId);
  if (!comment) return null;

  if (!comment.reactions) comment.reactions = [];
  const idx = comment.reactions.findIndex((r) => r.emoji === emoji && r.userId === userId);
  if (idx >= 0) comment.reactions.splice(idx, 1);
  else comment.reactions.push({ emoji, userId, userName });

  writeComments(all);
  return comment;
}

/**
 * Deletes a comment and its direct replies.
 *
 * @param {string} pageId
 * @param {string} commentId
 * @return {boolean}
 */
function deleteComment(pageId: string, commentId: string) {
  const all = readComments();
  if (!all[pageId]) return false;

  all[pageId] = all[pageId].filter((c) => c.id !== commentId && c.parentId !== commentId);
  writeComments(all);
  return true;
}

/**
 * Converts raw page content to searchable plain text.
 *
 * @param {Object} page
 * @param {string} raw
 * @return {string}
 */
function toSearchText(page: any, raw: string) {
  if (!raw) return '';
  if (page.type === 'database') return raw;

  const trimmed = raw.trim();
  if (!trimmed) return '';

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.format === 'markdown' && typeof parsed.content === 'string') {
        return parsed.content;
      }
    }
  } catch {}

  return raw
    .replace(/"type":"[^"]*"/g, '')
    .replace(/"text":"([^"]*)"/g, '$1')
    .replace(/[{}\[\]",:]/g, ' ');
}

/**
 * Searches pages by title and content.
 *
 * @param {string} query
 * @param {string} userId
 * @param {string[]} teamIds
 * @return {Object[]}
 */
function searchPages(query: string, userId: string, teamIds: string[]): any[] {
  const pages = readPages();
  const q = query.toLowerCase();
  const results = [];

  for (const page of Object.values(pages)) {
    if (page.scope === 'personal' && page.ownerId !== userId) continue;
    if (page.scope === 'team' && !teamIds.includes(page.teamId)) continue;

    let matched = false;
    let snippet = '';

    if (page.title.toLowerCase().includes(q)) {
      matched = true;
      snippet = page.title;
    }

    if (!matched || !snippet) {
      const raw = getStoredPageContent(page.id)?.content || '';
      const searchText = toSearchText(page, raw);
      const idx = searchText.toLowerCase().indexOf(q);
      if (idx !== -1) {
        matched = true;
        const start = Math.max(0, idx - 30);
        const end = Math.min(searchText.length, idx + query.length + 50);
        snippet =
          (start > 0 ? '...' : '') +
          searchText.slice(start, end) +
          (end < searchText.length ? '...' : '');
      }
    }

    if (matched) {
      results.push({ id: page.id, title: page.title, type: page.type, icon: page.icon, snippet });
    }
  }

  return results;
}

/**
 * Reads a database page payload.
 *
 * @param {string} pageId
 * @return {Object|null}
 */
function readDatabase(pageId: string): Record<string, any> {
  const row = getStoredPageContent(pageId);
  if (!row) return null;

  try {
    return JSON.parse(row.content);
  } catch {
    return null;
  }
}

/**
 * Writes a database page payload.
 *
 * @param {string} pageId
 * @param {Object} data
 * @return {void}
 */
function writeDatabase(pageId: string, data: any) {
  setStoredPageContent(pageId, 'database', JSON.stringify(data, null, 2));
}

/**
 * Backfills legacy page metadata fields.
 *
 * Scope-less rows that still have an owner become personal pages and scope-less
 * rows that still have a team become team pages, so canAccessPage keeps letting
 * their real owners in. Rows with neither an owner nor a team belong to nobody
 * and are deliberately left unreachable - the count is logged so an operator
 * can decide what to do with them.
 *
 * Idempotent: only rows that still need a field are touched.
 *
 * @return {void}
 */
function migratePageScopes() {
  const pages = readPages();
  const pageList = Object.values(pages);
  let changed = false;
  let unownedCount = 0;
  let orphanPersonalCount = 0;

  for (const page of pageList) {
    if (!page.scope) {
      if (page.ownerId) {
        page.scope = 'personal';
        changed = true;
      } else if (page.teamId) {
        page.scope = 'team';
        changed = true;
      } else {
        unownedCount++;
      }
    }

    if (page.scope === 'personal' && !page.ownerId) orphanPersonalCount++;

    if ('favorite' in page) {
      delete page.favorite;
      changed = true;
    }

    if (page.order === undefined) {
      page.order = page.createdAt;
      changed = true;
    }
  }

  if (changed) writePages(pages);

  if (unownedCount > 0) {
    console.log(
      `[pages] ${unownedCount} legacy page(s) have no scope, owner or team and stay hidden from every user.`,
    );
  }

  // Nothing for the pre-scope orphan import to claim, so retire it permanently
  // instead of leaving the one shot armed for whoever loads the sidebar next.
  if (pageList.length > 0 && orphanPersonalCount === 0) {
    markMigrationApplied(ORPHAN_CLAIM_MIGRATION_NAME);
  }
}

/**
 * Claims orphan personal pages for the first active user, at most once ever.
 *
 * This only ever made sense for the pre-scope filesystem import. Without the
 * one-shot ledger marker it would hand every ownerless personal page - including
 * pages orphaned by a deleted user - to whoever next loads the page tree.
 *
 * @param {string} userId
 * @return {void}
 */
function claimOrphanPages(userId: string) {
  if (isMigrationApplied(ORPHAN_CLAIM_MIGRATION_NAME)) return;

  const users = readNamespace('users', {});
  if (!users[userId]) return;

  runInTransaction(() => {
    const pages = readPages();
    let claimed = 0;

    for (const page of Object.values(pages)) {
      if (page.scope === 'personal' && !page.ownerId) {
        page.ownerId = userId;
        claimed++;
      }
    }

    if (claimed > 0) {
      writePages(pages);
      console.log(
        `[pages] Claimed ${claimed} ownerless legacy page(s) for user ${userId} (one-time import).`,
      );
    }

    markMigrationApplied(ORPHAN_CLAIM_MIGRATION_NAME);
  });
}

/**
 * Reads text file content safely.
 *
 * @param {string} filePath
 * @return {string}
 */
function safeRead(filePath: string) {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Converts markdown to legacy JSON wrapper string.
 *
 * @param {string} markdown
 * @return {string}
 */
function toMarkdownWrapper(markdown: string) {
  if (!markdown) return '';
  return JSON.stringify({ format: 'markdown', content: markdown });
}

/**
 * Imports very old filesystem-only data when metadata is empty.
 *
 * @return {void}
 */
function migrateFromFilesystem() {
  const pages = readPages();
  if (Object.keys(pages).length > 0) return;
  if (!fs.existsSync(DOCS_DIR)) return;
  const pendingContents = [];

  const META_FILE = path.join(DATA_DIR, 'meta.json');
  let oldMeta = {};
  try {
    oldMeta = JSON.parse(fs.readFileSync(META_FILE, 'utf-8'));
  } catch {
    oldMeta = {};
  }

  const scanDir = (dir, parentId) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(DOCS_DIR, fullPath);

      if (entry.isDirectory()) {
        const id = nanoid();
        const now = Date.now();
        const meta = oldMeta[relPath] || {};

        pages[id] = {
          id,
          title: entry.name,
          parentId,
          type: 'doc',
          icon: meta.icon || '',
          cover: meta.cover || '',
          scope: 'personal',
          ownerId: null,
          teamId: null,
          createdAt: now,
          updatedAt: now,
        };

        pendingContents.push({ id, type: 'doc', content: '' });
        scanDir(fullPath, id);
        continue;
      }

      const now = Date.now();
      const id = nanoid();
      const meta = oldMeta[relPath] || {};

      if (entry.name.endsWith('.db.tson')) {
        pages[id] = {
          id,
          title: entry.name.replace('.db.tson', ''),
          parentId,
          type: 'database',
          icon: meta.icon || '',
          cover: meta.cover || '',
          scope: 'personal',
          ownerId: null,
          teamId: null,
          createdAt: now,
          updatedAt: now,
        };

        pendingContents.push({ id, type: 'database', content: safeRead(fullPath) });
      } else if (entry.name.endsWith('.json')) {
        pages[id] = {
          id,
          title: entry.name.replace('.json', ''),
          parentId,
          type: 'doc',
          icon: meta.icon || '',
          cover: meta.cover || '',
          scope: 'personal',
          ownerId: null,
          teamId: null,
          createdAt: now,
          updatedAt: now,
        };

        pendingContents.push({ id, type: 'doc', content: safeRead(fullPath) });
      } else if (entry.name.endsWith('.md')) {
        pages[id] = {
          id,
          title: entry.name.replace('.md', ''),
          parentId,
          type: 'doc',
          icon: meta.icon || '',
          cover: meta.cover || '',
          scope: 'personal',
          ownerId: null,
          teamId: null,
          createdAt: now,
          updatedAt: now,
        };

        pendingContents.push({ id, type: 'doc', content: toMarkdownWrapper(safeRead(fullPath)) });
      }
    }
  };

  scanDir(DOCS_DIR, null);
  writePages(pages);
  for (const entry of pendingContents) {
    setStoredPageContent(entry.id, entry.type, entry.content);
  }
}

migratePageScopes();

const publicApi = {
  readPages,
  writePages,
  createPage,
  getPage,
  updatePage,
  deletePage,
  reorderPage,
  canAccessPage,
  canAccessTrashItem,
  getPageTree,
  buildTree,
  getPageContent,
  savePageContent,
  saveHistory,
  getHistory,
  getHistoryVersion,
  getTrashList,
  restoreFromTrash,
  permanentDelete,
  emptyTrash,
  getUserFavorites,
  toggleFavorite,
  getComments,
  addComment,
  resolveComment,
  toggleReaction,
  deleteComment,
  searchPages,
  readDatabase,
  writeDatabase,
  migrateFromFilesystem,
  claimOrphanPages,
};
module.exports = publicApi;
export type Module = typeof publicApi;
