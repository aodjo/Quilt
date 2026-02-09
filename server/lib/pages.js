/**
 * Pages Library - CRUD operations for pages and documents.
 *
 * Handles page metadata, content storage, history versioning,
 * trash management, favorites, comments, and search functionality.
 * Supports both personal and team-scoped pages.
 */
const fs = require('fs');
const path = require('path');
const { customAlphabet } = require('nanoid');

/** Custom nanoid generator for page IDs. */
const nanoid = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 22);

/** Path to pages metadata JSON file. */
const PAGES_FILE = path.join(__dirname, '../data/pages.json');

/** Directory for document content files. */
const DOCS_DIR = path.join(__dirname, '../data/docs');

/** Directory for trashed documents. */
const TRASH_DIR = path.join(__dirname, '../data/trash');

/** Path to trash metadata JSON file. */
const TRASH_META = path.join(__dirname, '../data/trash-meta.json');

/** Directory for version history files. */
const HISTORY_DIR = path.join(__dirname, '../data/history');

/** Path to comments JSON file. */
const COMMENTS_FILE = path.join(__dirname, '../data/comments.json');

/** Path to favorites JSON file. */
const FAVORITES_FILE = path.join(__dirname, '../data/favorites.json');

// Ensure directories exist
[DOCS_DIR, TRASH_DIR, HISTORY_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ── Pages CRUD ──

/**
 * Reads all pages metadata from storage.
 *
 * @returns {Object} Map of page ID to page metadata
 */
function readPages() {
  try { return JSON.parse(fs.readFileSync(PAGES_FILE, 'utf-8')); }
  catch { return {}; }
}

/**
 * Writes pages metadata to storage.
 *
 * @param {Object} data - Map of page ID to page metadata
 */
function writePages(data) {
  fs.writeFileSync(PAGES_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Creates a new page with metadata and empty content file.
 *
 * Automatically calculates order based on siblings at the same level.
 * Creates either .md file for documents or .db.json for databases.
 *
 * @param {Object} options - Page creation options
 * @param {string} [options.title] - Page title
 * @param {string} [options.parentId] - Parent page ID for nesting
 * @param {string} [options.type] - Page type: 'doc' or 'database'
 * @param {string} [options.scope] - Access scope: 'personal' or 'team'
 * @param {string} [options.ownerId] - Owner user ID for personal pages
 * @param {string} [options.teamId] - Team ID for team pages
 * @returns {Object} Created page metadata
 */
function createPage({ title, parentId, type, scope, ownerId, teamId } = {}) {
  const id = nanoid();
  const pages = readPages();
  const now = Date.now();

  // Calculate next order for siblings
  const siblings = Object.values(pages).filter(p =>
    (parentId ? p.parentId === parentId : !p.parentId) &&
    p.scope === (scope || 'personal') &&
    (scope === 'team' ? p.teamId === teamId : p.ownerId === ownerId)
  );
  const maxOrder = siblings.reduce((max, p) => Math.max(max, p.order ?? 0), -1);

  pages[id] = {
    id,
    title: title || '제목 없음',
    parentId: parentId || null,
    type: type || 'doc',
    icon: '',
    cover: '',
    scope: scope || 'personal',
    ownerId: ownerId || null,
    teamId: teamId || null,
    order: maxOrder + 1,
    createdAt: now,
    updatedAt: now,
  };

  if (type === 'database') {
    const dbData = {
      title: pages[id].title,
      schema: { properties: [{ id: 'title', name: '제목', type: 'title' }] },
      rows: [],
    };
    fs.writeFileSync(path.join(DOCS_DIR, `${id}.db.json`), JSON.stringify(dbData, null, 2), 'utf-8');
  } else {
    fs.writeFileSync(path.join(DOCS_DIR, `${id}.md`), '', 'utf-8');
  }

  writePages(pages);
  return pages[id];
}

/**
 * Retrieves a page by ID.
 *
 * @param {string} id - Page ID
 * @returns {Object|null} Page metadata or null if not found
 */
function getPage(id) {
  const pages = readPages();
  return pages[id] || null;
}

/**
 * Updates page metadata fields.
 *
 * Only allows updating: title, icon, cover, parentId.
 *
 * @param {string} id - Page ID
 * @param {Object} fields - Fields to update
 * @returns {Object|null} Updated page or null if not found
 */
function updatePage(id, fields) {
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
 * Moves a page to trash.
 *
 * Moves content file to trash directory, saves metadata to trash-meta,
 * and recursively deletes all child pages.
 *
 * @param {string} id - Page ID to delete
 * @returns {Object|null} Trash info with trashId, or null if not found
 */
function deletePage(id) {
  const pages = readPages();
  const page = pages[id];
  if (!page) return null;

  const trashId = nanoid();
  const ext = page.type === 'database' ? '.db.json' : '.md';
  const srcFile = path.join(DOCS_DIR, `${id}${ext}`);
  const destFile = path.join(TRASH_DIR, `${trashId}${ext}`);

  if (fs.existsSync(srcFile)) {
    fs.renameSync(srcFile, destFile);
  }

  const trashMeta = readTrashMeta();
  trashMeta[trashId] = {
    pageId: id,
    pageMeta: { ...page },
    deletedAt: Date.now(),
  };
  writeTrashMeta(trashMeta);

  const childIds = Object.keys(pages).filter(k => pages[k].parentId === id);
  delete pages[id];
  writePages(pages);

  for (const childId of childIds) {
    deletePage(childId);
  }

  return { trashId };
}

/**
 * Reorders a page within the tree structure.
 *
 * Can move to a different parent and/or change position among siblings.
 *
 * @param {string} pageId - Page ID to reorder
 * @param {string|undefined} targetParentId - New parent ID (undefined keeps current)
 * @param {number} targetOrder - Target position among siblings
 * @returns {Object|null} Updated page or null if not found
 */
function reorderPage(pageId, targetParentId, targetOrder) {
  const pages = readPages();
  const page = pages[pageId];
  if (!page) return null;

  const newParentId = targetParentId === undefined ? page.parentId : targetParentId;
  page.parentId = newParentId;

  // Get siblings at target location (excluding the moved page)
  const siblings = Object.values(pages).filter(p =>
    p.id !== pageId &&
    (newParentId ? p.parentId === newParentId : !p.parentId) &&
    p.scope === page.scope &&
    (page.scope === 'team' ? p.teamId === page.teamId : p.ownerId === page.ownerId)
  );
  siblings.sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt));

  // Insert at target position and reassign orders
  const order = Math.max(0, Math.min(targetOrder, siblings.length));
  siblings.splice(order, 0, page);
  for (let i = 0; i < siblings.length; i++) {
    pages[siblings[i].id].order = i;
  }

  page.updatedAt = Date.now();
  writePages(pages);
  return page;
}

// ── Access Check ──

/**
 * Checks if a user can access a page.
 *
 * Personal pages: only owner can access.
 * Team pages: any team member can access.
 *
 * @param {string} userId - User ID to check
 * @param {Object} page - Page metadata
 * @returns {boolean} True if user can access the page
 */
function canAccessPage(userId, page) {
  if (!page) return false;
  if (page.scope === 'personal') return page.ownerId === userId;
  if (page.scope === 'team') {
    const teams = readTeamsFile();
    const team = teams[page.teamId];
    return team && team.members.includes(userId);
  }
  // Legacy pages without scope (migration pending)
  if (!page.scope) return true;
  return false;
}

function readTeamsFile() {
  const TEAMS_FILE = path.join(__dirname, '../data/teams.json');
  try { return JSON.parse(fs.readFileSync(TEAMS_FILE, 'utf-8')); }
  catch { return {}; }
}

// ── Tree Building (scoped) ──

/**
 * Builds a hierarchical tree from a flat page list.
 *
 * Creates parent-child relationships and sorts by order/createdAt.
 *
 * @param {Array} pageList - Flat array of page metadata
 * @returns {Array} Tree structure with nested children arrays
 */
function buildTree(pageList) {
  const nodeMap = {};
  for (const p of pageList) {
    nodeMap[p.id] = { ...p, children: [] };
  }
  const roots = [];
  for (const p of pageList) {
    if (p.parentId && nodeMap[p.parentId]) {
      nodeMap[p.parentId].children.push(nodeMap[p.id]);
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
 * Gets the full page tree for a user.
 *
 * Returns separate trees for personal pages and each team.
 *
 * @param {string} userId - User ID
 * @param {Array} teamIds - Array of team IDs user belongs to
 * @returns {Object} Object with personal and teams tree structures
 */
function getPageTree(userId, teamIds) {
  const pages = readPages();
  const all = Object.values(pages);

  const personal = all.filter(p => p.scope === 'personal' && p.ownerId === userId);
  const teams = {};
  for (const tid of teamIds) {
    teams[tid] = all.filter(p => p.scope === 'team' && p.teamId === tid);
  }

  return {
    personal: buildTree(personal),
    teams: Object.fromEntries(
      Object.entries(teams).map(([tid, list]) => [tid, buildTree(list)])
    ),
  };
}

// ── Content ──

/**
 * Reads page content from storage.
 *
 * For documents: prefers .json (block format), falls back to .md (legacy).
 * For databases: reads .db.json file.
 *
 * @param {string} id - Page ID
 * @returns {string|null} Content string or null if page not found
 */
function getPageContent(id) {
  const page = getPage(id);
  if (!page) return null;

  if (page.type === 'database') {
    const filePath = path.join(DOCS_DIR, `${id}.db.json`);
    try { return fs.readFileSync(filePath, 'utf-8'); }
    catch { return ''; }
  }

  // doc: prefer .json (block format), fallback to .md (legacy markdown)
  const jsonPath = path.join(DOCS_DIR, `${id}.json`);
  const mdPath = path.join(DOCS_DIR, `${id}.md`);

  if (fs.existsSync(jsonPath)) {
    try { return fs.readFileSync(jsonPath, 'utf-8'); }
    catch { return ''; }
  }
  if (fs.existsSync(mdPath)) {
    // return legacy markdown with a format hint
    try {
      const md = fs.readFileSync(mdPath, 'utf-8');
      return md ? JSON.stringify({ format: 'markdown', content: md }) : '';
    }
    catch { return ''; }
  }
  return '';
}

/**
 * Saves page content to storage.
 *
 * Creates a history snapshot before saving.
 * Converts legacy .md files to .json format.
 *
 * @param {string} id - Page ID
 * @param {string} content - Content to save
 * @returns {boolean} True if saved successfully
 */
function savePageContent(id, content) {
  const page = getPage(id);
  if (!page) return false;

  const jsonPath = path.join(DOCS_DIR, `${id}.json`);
  const mdPath = path.join(DOCS_DIR, `${id}.md`);

  // save history from old file (either format)
  if (fs.existsSync(jsonPath)) {
    const old = fs.readFileSync(jsonPath, 'utf-8');
    if (old.trim()) saveHistory(id, old);
  } else if (fs.existsSync(mdPath)) {
    const old = fs.readFileSync(mdPath, 'utf-8');
    if (old.trim()) saveHistory(id, old);
  }

  // save as .json, remove legacy .md if exists
  fs.writeFileSync(jsonPath, content, 'utf-8');
  if (fs.existsSync(mdPath)) {
    fs.unlinkSync(mdPath);
  }

  const pages = readPages();
  if (pages[id]) {
    pages[id].updatedAt = Date.now();
    writePages(pages);
  }
  return true;
}

// ── History ──

/**
 * Saves a content snapshot to history.
 *
 * Keeps up to 20 versions per page, oldest are deleted.
 *
 * @param {string} pageId - Page ID
 * @param {string} content - Content to save
 */
function saveHistory(pageId, content) {
  const histDir = path.join(HISTORY_DIR, pageId);
  if (!fs.existsSync(histDir)) fs.mkdirSync(histDir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(histDir, `${ts}.md`), content, 'utf-8');

  const files = fs.readdirSync(histDir).sort().reverse();
  for (const f of files.slice(20)) {
    fs.unlinkSync(path.join(histDir, f));
  }
}

function getHistory(pageId) {
  const histDir = path.join(HISTORY_DIR, pageId);
  if (!fs.existsSync(histDir)) return [];
  return fs.readdirSync(histDir).sort().reverse().map(f => ({
    filename: f,
    date: f.replace('.md', '').replace(/-/g, (m, i) => i > 18 ? '.' : i === 10 ? 'T' : i > 12 ? ':' : '-'),
  }));
}

function getHistoryVersion(pageId, filename) {
  const filePath = path.join(HISTORY_DIR, pageId, filename);
  try { return fs.readFileSync(filePath, 'utf-8'); }
  catch { return null; }
}

// ── Trash ──

/** Reads trash metadata from storage. */
function readTrashMeta() {
  try { return JSON.parse(fs.readFileSync(TRASH_META, 'utf-8')); }
  catch { return {}; }
}
function writeTrashMeta(data) {
  fs.writeFileSync(TRASH_META, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Gets list of trashed pages accessible to user.
 *
 * @param {string} userId - User ID
 * @param {Array} teamIds - Team IDs user belongs to
 * @returns {Array} List of trashed page info
 */
function getTrashList(userId, teamIds) {
  const meta = readTrashMeta();
  return Object.entries(meta)
    .filter(([, info]) => {
      const pm = info.pageMeta;
      if (pm.scope === 'personal') return pm.ownerId === userId;
      if (pm.scope === 'team') return teamIds.includes(pm.teamId);
      return pm.ownerId === userId || !pm.ownerId; // legacy
    })
    .map(([trashId, info]) => ({
      trashId,
      title: info.pageMeta.title,
      type: info.pageMeta.type,
      icon: info.pageMeta.icon || '',
      deletedAt: info.deletedAt,
    }));
}

/**
 * Restores a page from trash.
 *
 * Moves content file back to docs directory and recreates page metadata.
 * If original parent no longer exists, restores to root level.
 *
 * @param {string} trashId - Trash item ID
 * @returns {Object|null} Restored page metadata or null if not found
 */
function restoreFromTrash(trashId) {
  const meta = readTrashMeta();
  const item = meta[trashId];
  if (!item) return null;

  const pageId = item.pageId;
  const pageMeta = item.pageMeta;
  const ext = pageMeta.type === 'database' ? '.db.json' : '.md';

  const src = path.join(TRASH_DIR, `${trashId}${ext}`);
  const dest = path.join(DOCS_DIR, `${pageId}${ext}`);
  if (fs.existsSync(src)) fs.renameSync(src, dest);

  const pages = readPages();
  const parentExists = pageMeta.parentId && pages[pageMeta.parentId];
  pages[pageId] = {
    ...pageMeta,
    parentId: parentExists ? pageMeta.parentId : null,
    updatedAt: Date.now(),
  };
  writePages(pages);

  delete meta[trashId];
  writeTrashMeta(meta);
  return pages[pageId];
}

function permanentDelete(trashId) {
  const meta = readTrashMeta();
  const item = meta[trashId];
  if (!item) return false;

  const ext = item.pageMeta.type === 'database' ? '.db.json' : '.md';
  const filePath = path.join(TRASH_DIR, `${trashId}${ext}`);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

  delete meta[trashId];
  writeTrashMeta(meta);
  return true;
}

function emptyTrash(userId, teamIds) {
  const meta = readTrashMeta();
  for (const [trashId, item] of Object.entries(meta)) {
    const pm = item.pageMeta;
    const canDelete = (pm.scope === 'personal' && pm.ownerId === userId) ||
      (pm.scope === 'team' && teamIds.includes(pm.teamId)) ||
      (!pm.scope && (pm.ownerId === userId || !pm.ownerId));
    if (canDelete) {
      const ext = pm.type === 'database' ? '.db.json' : '.md';
      const filePath = path.join(TRASH_DIR, `${trashId}${ext}`);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      delete meta[trashId];
    }
  }
  writeTrashMeta(meta);
}

// ── Favorites (per-user) ──

function readFavorites() {
  try { return JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf-8')); }
  catch { return {}; }
}
function writeFavorites(data) {
  fs.writeFileSync(FAVORITES_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function getUserFavorites(userId) {
  const favs = readFavorites();
  return favs[userId] || [];
}

function toggleFavorite(userId, pageId) {
  const favs = readFavorites();
  if (!favs[userId]) favs[userId] = [];
  const idx = favs[userId].indexOf(pageId);
  if (idx === -1) {
    favs[userId].push(pageId);
  } else {
    favs[userId].splice(idx, 1);
  }
  writeFavorites(favs);
  return favs[userId];
}

// ── Comments ──

function readComments() {
  try { return JSON.parse(fs.readFileSync(COMMENTS_FILE, 'utf-8')); }
  catch { return {}; }
}
function writeComments(data) {
  fs.writeFileSync(COMMENTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function getComments(pageId) {
  const all = readComments();
  return all[pageId] || [];
}

function addComment(pageId, text, authorId, authorName, parentId) {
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

function resolveComment(pageId, commentId) {
  const all = readComments();
  if (!all[pageId]) return null;
  const comment = all[pageId].find(c => c.id === commentId);
  if (!comment) return null;
  comment.resolved = !comment.resolved;
  writeComments(all);
  return comment;
}

function toggleReaction(pageId, commentId, emoji, userId, userName) {
  const all = readComments();
  if (!all[pageId]) return null;
  const comment = all[pageId].find(c => c.id === commentId);
  if (!comment) return null;
  if (!comment.reactions) comment.reactions = [];
  const idx = comment.reactions.findIndex(r => r.emoji === emoji && r.userId === userId);
  if (idx >= 0) {
    comment.reactions.splice(idx, 1);
  } else {
    comment.reactions.push({ emoji, userId, userName });
  }
  writeComments(all);
  return comment;
}

function deleteComment(pageId, commentId) {
  const all = readComments();
  if (!all[pageId]) return false;
  // 최상위 댓글 삭제 시 하위 답글도 함께 삭제
  all[pageId] = all[pageId].filter(c => c.id !== commentId && c.parentId !== commentId);
  writeComments(all);
  return true;
}

// ── Search (scoped) ──

/**
 * Searches pages by title and content.
 *
 * Only searches pages the user has access to.
 * Returns matching pages with text snippets.
 *
 * @param {string} query - Search query
 * @param {string} userId - User ID for access check
 * @param {Array} teamIds - Team IDs for access check
 * @returns {Array} Matching pages with snippets
 */
function searchPages(query, userId, teamIds) {
  const pages = readPages();
  const q = query.toLowerCase();
  const results = [];

  for (const page of Object.values(pages)) {
    // Access check
    if (page.scope === 'personal' && page.ownerId !== userId) continue;
    if (page.scope === 'team' && !teamIds.includes(page.teamId)) continue;

    let matched = false;
    let snippet = '';

    if (page.title.toLowerCase().includes(q)) {
      matched = true;
      snippet = page.title;
    }

    if (!matched || !snippet) {
      let searchText = '';
      if (page.type === 'database') {
        const filePath = path.join(DOCS_DIR, `${page.id}.db.json`);
        try { searchText = fs.readFileSync(filePath, 'utf-8'); } catch {}
      } else {
        // Try .json (block format) first, then .md (legacy)
        const jsonPath = path.join(DOCS_DIR, `${page.id}.json`);
        const mdPath = path.join(DOCS_DIR, `${page.id}.md`);
        try {
          if (fs.existsSync(jsonPath)) {
            const raw = fs.readFileSync(jsonPath, 'utf-8');
            // Extract text from JSON blocks for search
            searchText = raw.replace(/"type":"[^"]*"/g, '').replace(/"text":"([^"]*)"/g, '$1').replace(/[{}\[\]",:]/g, ' ');
          } else if (fs.existsSync(mdPath)) {
            searchText = fs.readFileSync(mdPath, 'utf-8');
          }
        } catch {}
      }
      const idx = searchText.toLowerCase().indexOf(q);
      if (idx !== -1) {
        matched = true;
        const start = Math.max(0, idx - 30);
        const end = Math.min(searchText.length, idx + query.length + 50);
        snippet = (start > 0 ? '...' : '') + searchText.slice(start, end) + (end < searchText.length ? '...' : '');
      }
    }

    if (matched) {
      results.push({ id: page.id, title: page.title, type: page.type, icon: page.icon, snippet });
    }
  }

  return results;
}

// ── Database helpers ──

function readDatabase(pageId) {
  const filePath = path.join(DOCS_DIR, `${pageId}.db.json`);
  try { return JSON.parse(fs.readFileSync(filePath, 'utf-8')); }
  catch { return null; }
}

function writeDatabase(pageId, data) {
  const filePath = path.join(DOCS_DIR, `${pageId}.db.json`);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// ── Migration ──

function migratePageScopes() {
  const pages = readPages();
  let changed = false;
  for (const page of Object.values(pages)) {
    if (!page.scope) {
      page.scope = 'personal';
      page.ownerId = null;
      page.teamId = null;
      changed = true;
    }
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
}

function claimOrphanPages(userId) {
  const pages = readPages();
  let changed = false;
  for (const page of Object.values(pages)) {
    if (page.scope === 'personal' && !page.ownerId) {
      page.ownerId = userId;
      changed = true;
    }
  }
  if (changed) writePages(pages);
}

function migrateFromFilesystem() {
  const pages = readPages();
  if (Object.keys(pages).length > 0) return;
  if (!fs.existsSync(DOCS_DIR)) return;

  const META_FILE = path.join(__dirname, '../data/meta.json');
  let oldMeta = {};
  try { oldMeta = JSON.parse(fs.readFileSync(META_FILE, 'utf-8')); } catch {}

  function scanDir(dir, parentId) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(DOCS_DIR, fullPath);

      if (entry.isDirectory()) {
        const id = nanoid();
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        pages[id] = {
          id, title: entry.name, parentId, type: 'doc',
          icon: meta.icon || '', cover: meta.cover || '',
          scope: 'personal', ownerId: null, teamId: null,
          createdAt: now, updatedAt: now,
        };
        fs.writeFileSync(path.join(DOCS_DIR, `${id}.md`), '', 'utf-8');
        scanDir(fullPath, id);
      } else if (entry.name.endsWith('.db.json')) {
        const id = nanoid();
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        pages[id] = {
          id, title: entry.name.replace('.db.json', ''), parentId, type: 'database',
          icon: meta.icon || '', cover: meta.cover || '',
          scope: 'personal', ownerId: null, teamId: null,
          createdAt: now, updatedAt: now,
        };
        fs.renameSync(fullPath, path.join(DOCS_DIR, `${id}.db.json`));
      } else if (entry.name.endsWith('.md')) {
        const id = nanoid();
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        pages[id] = {
          id, title: entry.name.replace('.md', ''), parentId, type: 'doc',
          icon: meta.icon || '', cover: meta.cover || '',
          scope: 'personal', ownerId: null, teamId: null,
          createdAt: now, updatedAt: now,
        };
        fs.renameSync(fullPath, path.join(DOCS_DIR, `${id}.md`));
      }
    }
  }

  scanDir(DOCS_DIR, null);

  function removeEmptyDirs(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const full = path.join(dir, entry.name);
        removeEmptyDirs(full);
        try { fs.rmdirSync(full); } catch {}
      }
    }
  }
  removeEmptyDirs(DOCS_DIR);
  writePages(pages);
}

// Run migrations on load
migratePageScopes();

module.exports = {
  readPages, writePages,
  createPage, getPage, updatePage, deletePage, reorderPage,
  canAccessPage,
  getPageTree, buildTree,
  getPageContent, savePageContent,
  saveHistory, getHistory, getHistoryVersion,
  getTrashList, restoreFromTrash, permanentDelete, emptyTrash,
  getUserFavorites, toggleFavorite,
  getComments, addComment, resolveComment, toggleReaction, deleteComment,
  searchPages,
  readDatabase, writeDatabase,
  migrateFromFilesystem, claimOrphanPages,
};
