import type { Namespace, UserRecord } from '../domain';
/**
 * API Routes - Core REST API for notes application.
 *
 * Provides endpoints for:
 * - Page CRUD operations with access control
 * - Database (table) operations
 * - Team and invitation management
 * - File uploads (images)
 * - Search, favorites, trash, history
 * - Comments and reactions
 * - Open Graph metadata fetching
 */
const express = require('express');
const { nanoid } = require('nanoid');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const pages = require('../lib/pages.ts') as import('../lib/pages.ts').Module;
const teams = require('../lib/teams.ts') as import('../lib/teams.ts').Module;
const { readNamespace } = require('../lib/db.ts') as import('../lib/db.ts').Module;
const { readUsers } = require('./auth.ts') as import('./auth.ts').Module;

// ── File Upload Configuration ──

/** Directory for uploaded files. */
const uploadsDir = path.join(__dirname, '..', 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

/**
 * Allowed upload types mapped to the extension the server assigns.
 *
 * The extension never comes from the client filename, and formats that can
 * carry script (such as image/svg+xml) are intentionally absent.
 */
const ALLOWED_UPLOAD_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/**
 * Returns the server-chosen extension for an upload mimetype.
 *
 * @param {string} mimetype - Mimetype reported for the uploaded part
 * @returns {string|null} Allowed extension, or null when not allowed
 */
function uploadExtension(mimetype: string) {
  const type = String(mimetype || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  return Object.prototype.hasOwnProperty.call(ALLOWED_UPLOAD_TYPES, type)
    ? ALLOWED_UPLOAD_TYPES[type]
    : null;
}

/**
 * Builds the rejection error for a disallowed upload type.
 *
 * Carries status 400 so the global error handler reports the reason instead
 * of collapsing it into a generic 500.
 *
 * @param {import('express').Request} req - Express request
 * @returns {Error} Error tagged with an HTTP status
 */
function uploadTypeError(req: import('express').Request) {
  const err: Error & { status?: number } = new Error(tr(req, 'api.imageOnly'));
  err.status = 400;
  return err;
}

/** Multer storage configuration for unique filenames. */
const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (req, file, cb) => {
    const ext = uploadExtension(file.mimetype);
    if (!ext) {
      cb(uploadTypeError(req));
      return;
    }
    cb(null, nanoid(16) + ext);
  },
});
/** Multer upload middleware (10MB limit, allowlisted image types only). */
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (uploadExtension(file.mimetype)) cb(null, true);
    else cb(uploadTypeError(req));
  },
});

const router = express.Router();

// Run migration on first load
pages.migrateFromFilesystem();

function tr(req: import('express').Request, key: string, params?: Record<string, string | number>) {
  const t = req.t || ((k) => k);
  return t(key, params);
}

// ── Helper Functions ──

/**
 * Gets all team IDs for a user.
 *
 * @param {string} userId - User ID
 * @returns {Array<string>} Array of team IDs
 */
function getUserTeamIds(userId: string) {
  return teams.getUserTeams(userId).map((t) => t.id);
}

/**
 * Checks access permission for a page.
 *
 * Returns the page if accessible, or sends error response and returns null.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 * @param {string|Object} pageOrId - Page ID or page object
 * @returns {Object|null} Page object or null if access denied
 */
function checkAccess(
  req: import('express').Request,
  res: import('express').Response,
  pageOrId: any,
): Record<string, any> {
  const page = typeof pageOrId === 'string' ? pages.getPage(pageOrId) : pageOrId;
  if (!page) {
    res.status(404).json({ error: tr(req, 'errors.notFound') });
    return null;
  }
  if (!pages.canAccessPage(req.userId, page)) {
    res.status(403).json({ error: tr(req, 'errors.forbidden') });
    return null;
  }
  return page;
}

/**
 * Checks that the caller may moderate a comment.
 *
 * Only the comment author or the owner of the page may resolve or delete a
 * comment. Sends the error response and returns null when not permitted.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 * @param {Object} page - Page the comment belongs to (already access checked)
 * @param {string} pageId - Page ID
 * @param {string} commentId - Comment ID
 * @returns {Object|null} Comment object or null if denied/not found
 */
function checkCommentPermission(
  req: import('express').Request,
  res: import('express').Response,
  page: any,
  pageId: string,
  commentId: string,
): Record<string, any> {
  const comment = pages.getComments(pageId).find((c) => c.id === commentId);
  if (!comment) {
    res.status(404).json({ error: tr(req, 'errors.notFound') });
    return null;
  }
  if (comment.authorId !== req.userId && page.ownerId !== req.userId) {
    res.status(403).json({ error: tr(req, 'errors.forbidden') });
    return null;
  }
  return comment;
}

/**
 * Resolves the username of the calling user.
 *
 * @param {import('express').Request} req - Express request
 * @returns {string} Username, or an empty string when unknown
 */
function getCallerUsername(req: import('express').Request) {
  const users: Namespace<UserRecord> = readUsers();
  return users[req.userId]?.username || req.session?.user?.username || '';
}

/**
 * Reads a raw invitation record by ID (read-only lookup).
 *
 * @param {string} inviteId - Invitation ID
 * @returns {Object|null} Invitation record or null
 */
function findInvite(inviteId: string): Record<string, any> {
  const invites = readNamespace('invites', {});
  return invites[inviteId] || null;
}

/**
 * Returns true when a trash record exists (read-only lookup).
 *
 * @param {string} trashId - Trash record ID
 * @returns {boolean} True when the record exists
 */
function trashItemExists(trashId: string) {
  const meta = readNamespace('trash-meta', {});
  return Object.prototype.hasOwnProperty.call(meta, trashId);
}

// ── Page Routes ──

/** GET /api/pages - Get page tree with favorites and teams. */
router.get('/pages', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  const tree = pages.getPageTree(req.userId, teamIds);
  const favorites = pages.getUserFavorites(req.userId);
  const userTeams = teams.getUserTeams(req.userId);

  // Claim orphan pages on first request
  pages.claimOrphanPages(req.userId);

  res.json({ tree, favorites, teams: userTeams });
});

/** GET /api/pages/:id - Get single page with content. */
router.get('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const content = pages.getPageContent(req.params.id);
  res.json({ ...page, content });
});

/** POST /api/pages - Create new page. */
router.post('/pages', (req, res) => {
  const { title, parentId, type, scope, teamId } = req.body;

  // If team scope, verify membership
  if (scope === 'team' && teamId) {
    const team = teams.getTeam(teamId);
    if (!team || !team.members.includes(req.userId)) {
      return res.status(403).json({ error: tr(req, 'api.teamNotMember') });
    }
  }

  const page = pages.createPage({
    title,
    parentId,
    type,
    scope: scope || 'personal',
    ownerId: req.userId,
    teamId: scope === 'team' ? teamId : null,
  });
  res.json(page);
});

/** PUT /api/pages/:id - Update page metadata. */
router.put('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const updated = pages.updatePage(req.params.id, req.body);
  res.json(updated);
});

/** PUT /api/pages/:id/content - Update page content. */
router.put('/pages/:id/content', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { content } = req.body;
  if (content === undefined) return res.status(400).json({ error: tr(req, 'api.contentRequired') });
  pages.savePageContent(req.params.id, content);
  res.json({ success: true });
});

/** POST /api/pages/:id/content - Save content via sendBeacon (for tab close). */
router.post('/pages/:id/content', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { content } = req.body;
  if (content === undefined) return res.status(400).json({ error: tr(req, 'api.contentRequired') });
  pages.savePageContent(req.params.id, content);
  res.json({ success: true });
});

/** PUT /api/pages/:id/reorder - Move page to new parent/position. */
router.put('/pages/:id/reorder', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { parentId, order } = req.body;
  if (order === undefined) return res.status(400).json({ error: tr(req, 'api.orderRequired') });
  const updated = pages.reorderPage(req.params.id, parentId, order);
  if (updated === false) return res.status(400).json({ error: tr(req, 'api.invalidParentMove') });
  if (!updated) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true });
});

/** DELETE /api/pages/:id - Move page to trash. */
router.delete('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  pages.deletePage(req.params.id);
  res.json({ success: true });
});

// ── User Search ──

/** GET /api/users/search - Search users by username or name. */
router.get('/users/search', (req, res) => {
  const query = (req.query.q || '').trim().toLowerCase();
  if (!query) return res.json({ users: [] });
  const users: Namespace<UserRecord> = readUsers();
  const results = Object.values(users)
    .filter(
      (u) =>
        u.username.toLowerCase().includes(query) ||
        (u.name && u.name.toLowerCase().includes(query)),
    )
    .map((u) => ({ id: u.id, username: u.username, name: u.name || u.username }))
    .slice(0, 10);
  res.json({ users: results });
});

// ── Search ──

/** GET /api/search - Search pages by title and content. */
router.get('/search', (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) return res.json({ results: [] });
  const teamIds = getUserTeamIds(req.userId);
  res.json({ results: pages.searchPages(query, req.userId, teamIds) });
});

// ── Favorites ──

/** GET /api/favorites - Get user's favorite page IDs. */
router.get('/favorites', (req, res) => {
  res.json({ favorites: pages.getUserFavorites(req.userId) });
});

/** PUT /api/favorites/:pageId - Toggle favorite status. */
router.put('/favorites/:pageId', (req, res) => {
  const page = checkAccess(req, res, req.params.pageId);
  if (!page) return;
  const favorites = pages.toggleFavorite(req.userId, req.params.pageId);
  res.json({ favorites });
});

// ── Database (Table) Routes ──

/** GET /api/database/:id - Get database schema and rows. */
router.get('/database/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json(data);
});

/** PUT /api/database/:id - Update database schema/data. */
router.put('/database/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  pages.writeDatabase(req.params.id, req.body);
  res.json({ success: true });
});

/** POST /api/database/:id/row - Add new row to database. */
router.post('/database/:id/row', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: tr(req, 'errors.notFound') });

  const row = { id: nanoid(8), cells: req.body.cells || {}, createdAt: new Date().toISOString() };
  data.rows.push(row);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

/** PUT /api/database/:id/row/:rowId - Update row cells. */
router.put('/database/:id/row/:rowId', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: tr(req, 'errors.notFound') });

  const row = data.rows.find((r) => r.id === req.params.rowId);
  if (!row) return res.status(404).json({ error: tr(req, 'api.rowNotFound') });
  Object.assign(row.cells, req.body.cells || {});
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

/** DELETE /api/database/:id/row/:rowId - Delete row from database. */
router.delete('/database/:id/row/:rowId', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: tr(req, 'errors.notFound') });

  data.rows = data.rows.filter((r) => r.id !== req.params.rowId);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true });
});

// ── Trash Routes ──

/** GET /api/trash - Get trashed pages sorted by deletion time. */
router.get('/trash', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  const items = pages.getTrashList(req.userId, teamIds);
  items.sort((a, b) => b.deletedAt - a.deletedAt);
  res.json({ items });
});

/** POST /api/trash/:id/restore - Restore page from trash. */
router.post('/trash/:id/restore', (req, res) => {
  if (!trashItemExists(req.params.id))
    return res.status(404).json({ error: tr(req, 'errors.notFound') });
  const teamIds = getUserTeamIds(req.userId);
  if (!pages.canAccessTrashItem(req.userId, teamIds, req.params.id)) {
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });
  }
  const page = pages.restoreFromTrash(req.params.id);
  if (!page) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true, page });
});

/** DELETE /api/trash/:id - Permanently delete page. */
router.delete('/trash/:id', (req, res) => {
  if (!trashItemExists(req.params.id))
    return res.status(404).json({ error: tr(req, 'errors.notFound') });
  const teamIds = getUserTeamIds(req.userId);
  if (!pages.canAccessTrashItem(req.userId, teamIds, req.params.id)) {
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });
  }
  pages.permanentDelete(req.params.id);
  res.json({ success: true });
});

/** DELETE /api/trash - Empty trash (permanently delete all). */
router.delete('/trash', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  pages.emptyTrash(req.userId, teamIds);
  res.json({ success: true });
});

// ── History Routes ──

/** GET /api/history/:id - Get version history for a page. */
router.get('/history/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  res.json({ versions: pages.getHistory(req.params.id) });
});

/** GET /api/history/:id/version/:filename - Get specific history version. */
router.get('/history/:id/version/:filename', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const content = pages.getHistoryVersion(req.params.id, req.params.filename);
  if (content === null) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ content, filename: req.params.filename });
});

// ── Comment Routes ──

/** GET /api/comments/:id - Get comments for a page. */
router.get('/comments/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  res.json({ comments: pages.getComments(req.params.id) });
});

/** POST /api/comments/:id - Add comment to page. */
router.post('/comments/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { text, parentId } = req.body;
  if (!text) return res.status(400).json({ error: tr(req, 'api.textRequired') });
  const users: Namespace<UserRecord> = readUsers();
  const user = users[req.userId];
  const comment = pages.addComment(
    req.params.id,
    text,
    req.userId,
    user?.username || tr(req, 'common.anonymous'),
    parentId || null,
  );
  res.json({ success: true, comment });
});

/** PUT /api/comments/:id/:commentId/resolve - Mark comment as resolved. */
router.put('/comments/:id/:commentId/resolve', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  if (!checkCommentPermission(req, res, page, req.params.id, req.params.commentId)) return;
  const comment = pages.resolveComment(req.params.id, req.params.commentId);
  if (!comment) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true, comment });
});

/** PUT /api/comments/:id/:commentId/react - Toggle emoji reaction. */
router.put('/comments/:id/:commentId/react', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { emoji } = req.body;
  if (!emoji) return res.status(400).json({ error: tr(req, 'api.emojiRequired') });
  const users: Namespace<UserRecord> = readUsers();
  const user = users[req.userId];
  const comment = pages.toggleReaction(
    req.params.id,
    req.params.commentId,
    emoji,
    req.userId,
    user?.username || tr(req, 'common.anonymous'),
  );
  if (!comment) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true, comment });
});

/** DELETE /api/comments/:id/:commentId - Delete comment. */
router.delete('/comments/:id/:commentId', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  if (!checkCommentPermission(req, res, page, req.params.id, req.params.commentId)) return;
  pages.deleteComment(req.params.id, req.params.commentId);
  res.json({ success: true });
});

// ── Team Routes ──

/** POST /api/teams - Create new team. */
router.post('/teams', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: tr(req, 'api.teamNameRequired') });
  const team = teams.createTeam(name, req.userId);
  res.json(team);
});

/** GET /api/teams - Get user's teams. */
router.get('/teams', (req, res) => {
  res.json({ teams: teams.getUserTeams(req.userId) });
});

/** GET /api/teams/:teamId - Get team details with member info. */
router.get('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (!team.members.includes(req.userId))
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });

  // Include member info
  const users: Namespace<UserRecord> = readUsers();
  const members = team.members.map((uid) => {
    const u = users[uid];
    return { id: uid, username: u?.username || tr(req, 'common.unknown') };
  });
  res.json({ ...team, memberDetails: members });
});

/** PUT /api/teams/:teamId - Update team (owner only). */
router.put('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (team.ownerId !== req.userId)
    return res.status(403).json({ error: tr(req, 'api.teamOwnerOnlyUpdate') });
  const updated = teams.updateTeam(req.params.teamId, req.body);
  res.json(updated);
});

/** DELETE /api/teams/:teamId - Delete team (owner only). */
router.delete('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (team.ownerId !== req.userId)
    return res.status(403).json({ error: tr(req, 'api.teamOwnerOnlyDelete') });
  teams.deleteTeam(req.params.teamId);
  res.json({ success: true });
});

/** POST /api/teams/:teamId/invite - Invite user to team. */
router.post('/teams/:teamId/invite', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (!team.members.includes(req.userId))
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });

  const { username } = req.body;
  if (!username) return res.status(400).json({ error: tr(req, 'api.usernameRequired') });
  const invite = teams.createInvite(req.params.teamId, username, req.userId);
  res.json(invite);
});

/** POST /api/teams/:teamId/leave - Leave team (non-owner only). */
router.post('/teams/:teamId/leave', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (team.ownerId === req.userId)
    return res.status(400).json({ error: tr(req, 'api.teamOwnerCannotLeave') });
  teams.removeMember(req.params.teamId, req.userId);
  res.json({ success: true });
});

// ── Invite Routes ──

/** GET /api/invites - Get pending invitations for current user. */
router.get('/invites', (req, res) => {
  const user = req.session.user;
  res.json({ invites: teams.getUserInvites(user.username) });
});

/** POST /api/invites/:inviteId/accept - Accept team invitation. */
router.post('/invites/:inviteId/accept', (req, res) => {
  const username = getCallerUsername(req);
  const invite = findInvite(req.params.inviteId);
  if (!invite || invite.status !== 'pending')
    return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (!username || invite.username.toLowerCase() !== username.toLowerCase()) {
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });
  }
  const team = teams.acceptInvite(req.params.inviteId, req.userId, username);
  if (!team) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true, team });
});

/** POST /api/invites/:inviteId/decline - Decline team invitation. */
router.post('/invites/:inviteId/decline', (req, res) => {
  const username = getCallerUsername(req);
  const invite = findInvite(req.params.inviteId);
  if (!invite || invite.status !== 'pending')
    return res.status(404).json({ error: tr(req, 'errors.notFound') });
  if (!username || invite.username.toLowerCase() !== username.toLowerCase()) {
    return res.status(403).json({ error: tr(req, 'errors.forbidden') });
  }
  const ok = teams.declineInvite(req.params.inviteId, username);
  if (!ok) return res.status(404).json({ error: tr(req, 'errors.notFound') });
  res.json({ success: true });
});

// ── File Upload Route ──

/** POST /api/upload - Upload image file. */
router.post('/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: tr(req, 'api.fileRequired') });
  res.json({ url: `/uploads/${req.file.filename}` });
});

// ── Open Graph Metadata Route ──

/** Maximum number of redirects the link preview fetcher follows. */
const OG_MAX_REDIRECTS = 3;

/**
 * Returns true when an IP literal points at a non-public destination.
 *
 * Covers loopback, private, link-local, multicast, reserved and unique-local
 * ranges for both IPv4 and IPv6 (including IPv4-mapped IPv6 forms).
 *
 * @param {string} ip - IPv4 or IPv6 address literal
 * @returns {boolean} True when the address must not be fetched
 */
function isPrivateAddress(ip: string) {
  if (!ip) return true;
  let addr = String(ip).trim().toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) addr = addr.slice(0, zone);

  // IPv4-mapped / IPv4-compatible IPv6 (::ffff:127.0.0.1) → judge the IPv4 part
  const mapped = addr.match(/^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateAddress(mapped[1]);

  const v4 = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (v4.slice(1).some((part) => Number(part) > 255)) return true;
    if (a === 0) return true; // 0.0.0.0/8 (incl. 0.0.0.0)
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }

  if (!addr.includes(':')) return true; // not a usable literal
  if (addr === '::' || addr === '::1') return true; // unspecified / loopback
  const groups = addr.split(':');
  if (groups[0] === '') return true; // remaining ::/x reserved space
  const first = parseInt(groups[0], 16);
  if (Number.isNaN(first)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Validates an outbound URL for the link preview fetcher.
 *
 * Only http(s) URLs whose hostname resolves exclusively to public addresses
 * are allowed, which blocks SSRF against loopback and internal hosts.
 *
 * @param {string} target - URL to validate
 * @returns {Promise<URL|null>} Parsed URL, or null when it must not be fetched
 */
async function validateFetchUrl(target: string) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  let hostname = parsed.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (!hostname) return null;

  // Address literals never hit DNS, so judge them directly.
  if (net.isIP(hostname)) return isPrivateAddress(hostname) ? null : parsed;

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch {
    return null;
  }
  if (!addresses.length) return null;
  if (addresses.some((entry) => isPrivateAddress(entry.address))) return null;
  return parsed;
}

/**
 * Sends the single uniform failure response for the link preview endpoint.
 *
 * Every failure mode (bad scheme, blocked address, network error, non-ok
 * status, timeout) shares one status and body so the endpoint cannot be used
 * to enumerate internal hosts and ports.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 * @returns {void}
 */
function sendOgFailure(req: import('express').Request, res: import('express').Response) {
  return res.status(502).json({ error: tr(req, 'api.pageFetchFailed') });
}

/**
 * GET /api/og
 * Fetches Open Graph metadata from a URL for link previews.
 * Extracts title, description, image, site name, and favicon.
 */
router.get('/og', async (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: tr(req, 'api.urlRequired') });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    let nextUrl = url;
    let response = null;

    for (let hop = 0; hop <= OG_MAX_REDIRECTS; hop++) {
      const target = await validateFetchUrl(nextUrl);
      if (!target) return sendOgFailure(req, res);

      response = await fetch(target.href, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuiltBot/1.0)' },
      });

      if (response.status < 300 || response.status >= 400) break;

      const location = response.headers.get('location');
      if (!location) return sendOgFailure(req, res);
      try {
        nextUrl = new URL(location, target).href;
      } catch {
        return sendOgFailure(req, res);
      }
      response = null;
    }

    if (!response || !response.ok) {
      return sendOgFailure(req, res);
    }

    const html = await response.text();

    // Parse OG meta tags
    const getOg = (property) => {
      const match =
        html.match(
          new RegExp(
            `<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']*)["']`,
            'i',
          ),
        ) ||
        html.match(
          new RegExp(
            `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${property}["']`,
            'i',
          ),
        );
      return match?.[1] || '';
    };

    const title =
      getOg('og:title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
    const description = getOg('og:description') || getOg('description');
    const image = getOg('og:image');
    const siteName = getOg('og:site_name');
    const favicon = (() => {
      const iconMatch =
        html.match(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']*)["']/i) ||
        html.match(/<link[^>]+href=["']([^"']*)["'][^>]+rel=["'](?:shortcut )?icon["']/i);
      if (!iconMatch) return '';
      const href = iconMatch[1];
      if (href.startsWith('http')) return href;
      try {
        return new URL(href, url).href;
      } catch {
        return '';
      }
    })();

    res.json({ title, description, image, siteName, favicon, url });
  } catch {
    // Timeouts and network errors share the blocked-request response so that
    // the outcome never reveals anything about the requested destination.
    sendOgFailure(req, res);
  } finally {
    clearTimeout(timeout);
  }
});

const publicApi = router;
module.exports = publicApi;
export type Module = typeof publicApi;
