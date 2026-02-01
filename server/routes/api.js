const express = require('express');
const { nanoid } = require('nanoid');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const pages = require('../lib/pages');
const teams = require('../lib/teams');
const { readUsers } = require('./auth');

// ── File upload setup ──
const uploadsDir = path.join(__dirname, '..', 'data', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, nanoid(16) + ext);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('이미지 파일만 업로드할 수 있습니다.'));
  },
});

const router = express.Router();

// Run migration on first load
pages.migrateFromFilesystem();

// Helper: get user's team IDs
function getUserTeamIds(userId) {
  return teams.getUserTeams(userId).map(t => t.id);
}

// Helper: access check for a page
function checkAccess(req, res, pageOrId) {
  const page = typeof pageOrId === 'string' ? pages.getPage(pageOrId) : pageOrId;
  if (!page) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!pages.canAccessPage(req.userId, page)) { res.status(403).json({ error: 'Forbidden' }); return null; }
  return page;
}

// ── Pages ──

router.get('/pages', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  const tree = pages.getPageTree(req.userId, teamIds);
  const favorites = pages.getUserFavorites(req.userId);
  const userTeams = teams.getUserTeams(req.userId);

  // Claim orphan pages on first request
  pages.claimOrphanPages(req.userId);

  res.json({ tree, favorites, teams: userTeams });
});

router.get('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const content = pages.getPageContent(req.params.id);
  res.json({ ...page, content });
});

router.post('/pages', (req, res) => {
  const { title, parentId, type, scope, teamId } = req.body;

  // If team scope, verify membership
  if (scope === 'team' && teamId) {
    const team = teams.getTeam(teamId);
    if (!team || !team.members.includes(req.userId)) {
      return res.status(403).json({ error: 'Not a member of this team' });
    }
  }

  const page = pages.createPage({
    title, parentId, type,
    scope: scope || 'personal',
    ownerId: req.userId,
    teamId: scope === 'team' ? teamId : null,
  });
  res.json(page);
});

router.put('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const updated = pages.updatePage(req.params.id, req.body);
  res.json(updated);
});

router.put('/pages/:id/content', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { content } = req.body;
  if (content === undefined) return res.status(400).json({ error: 'content required' });
  pages.savePageContent(req.params.id, content);
  res.json({ success: true });
});

// sendBeacon용 (새로고침/탭 닫기 시 즉시 저장)
router.post('/pages/:id/content', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { content } = req.body;
  if (content === undefined) return res.status(400).json({ error: 'content required' });
  pages.savePageContent(req.params.id, content);
  res.json({ success: true });
});

router.put('/pages/:id/reorder', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const { parentId, order } = req.body;
  if (order === undefined) return res.status(400).json({ error: 'order required' });
  const updated = pages.reorderPage(req.params.id, parentId, order);
  if (!updated) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

router.delete('/pages/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  pages.deletePage(req.params.id);
  res.json({ success: true });
});

// ── User Search ──

router.get('/users/search', (req, res) => {
  const query = (req.query.q || '').trim().toLowerCase();
  const users = readUsers();
  const results = Object.values(users)
    .filter(u => {
      if (!query) return true;
      return u.username.toLowerCase().includes(query) || (u.name && u.name.toLowerCase().includes(query));
    })
    .map(u => ({ id: u.id, username: u.username, name: u.name || u.username }))
    .slice(0, 10);
  res.json({ users: results });
});

// ── Search ──

router.get('/search', (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) return res.json({ results: [] });
  const teamIds = getUserTeamIds(req.userId);
  res.json({ results: pages.searchPages(query, req.userId, teamIds) });
});

// ── Favorites ──

router.get('/favorites', (req, res) => {
  res.json({ favorites: pages.getUserFavorites(req.userId) });
});

router.put('/favorites/:pageId', (req, res) => {
  const favorites = pages.toggleFavorite(req.userId, req.params.pageId);
  res.json({ favorites });
});

// ── Database ──

router.get('/database/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });
  res.json(data);
});

router.put('/database/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  pages.writeDatabase(req.params.id, req.body);
  res.json({ success: true });
});

router.post('/database/:id/row', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  const row = { id: nanoid(8), cells: req.body.cells || {}, createdAt: new Date().toISOString() };
  data.rows.push(row);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

router.put('/database/:id/row/:rowId', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  const row = data.rows.find(r => r.id === req.params.rowId);
  if (!row) return res.status(404).json({ error: 'Row not found' });
  Object.assign(row.cells, req.body.cells || {});
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

router.delete('/database/:id/row/:rowId', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  data.rows = data.rows.filter(r => r.id !== req.params.rowId);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true });
});

// ── Trash ──

router.get('/trash', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  const items = pages.getTrashList(req.userId, teamIds);
  items.sort((a, b) => b.deletedAt - a.deletedAt);
  res.json({ items });
});

router.post('/trash/:id/restore', (req, res) => {
  const page = pages.restoreFromTrash(req.params.id);
  if (!page) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true, page });
});

router.delete('/trash/:id', (req, res) => {
  pages.permanentDelete(req.params.id);
  res.json({ success: true });
});

router.delete('/trash', (req, res) => {
  const teamIds = getUserTeamIds(req.userId);
  pages.emptyTrash(req.userId, teamIds);
  res.json({ success: true });
});

// ── History ──

router.get('/history/:id', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  res.json({ versions: pages.getHistory(req.params.id) });
});

router.get('/history/:id/version/:filename', (req, res) => {
  const page = checkAccess(req, res, req.params.id);
  if (!page) return;
  const content = pages.getHistoryVersion(req.params.id, req.params.filename);
  if (content === null) return res.status(404).json({ error: 'Not found' });
  res.json({ content, filename: req.params.filename });
});

// ── Comments ──

router.get('/comments/:id', (req, res) => {
  res.json({ comments: pages.getComments(req.params.id) });
});

router.post('/comments/:id', (req, res) => {
  const { text, parentId } = req.body;
  if (!text) return res.status(400).json({ error: 'text required' });
  const users = readUsers();
  const user = users[req.userId];
  const comment = pages.addComment(req.params.id, text, req.userId, user?.username || '익명', parentId || null);
  res.json({ success: true, comment });
});

router.put('/comments/:id/:commentId/resolve', (req, res) => {
  const comment = pages.resolveComment(req.params.id, req.params.commentId);
  if (!comment) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true, comment });
});

router.put('/comments/:id/:commentId/react', (req, res) => {
  const { emoji } = req.body;
  if (!emoji) return res.status(400).json({ error: 'emoji required' });
  const users = readUsers();
  const user = users[req.userId];
  const comment = pages.toggleReaction(req.params.id, req.params.commentId, emoji, req.userId, user?.username || '익명');
  if (!comment) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true, comment });
});

router.delete('/comments/:id/:commentId', (req, res) => {
  pages.deleteComment(req.params.id, req.params.commentId);
  res.json({ success: true });
});

// ── Teams ──

router.post('/teams', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: '팀 이름을 입력하세요.' });
  const team = teams.createTeam(name, req.userId);
  res.json(team);
});

router.get('/teams', (req, res) => {
  res.json({ teams: teams.getUserTeams(req.userId) });
});

router.get('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  if (!team.members.includes(req.userId)) return res.status(403).json({ error: 'Forbidden' });

  // Include member info
  const users = readUsers();
  const members = team.members.map(uid => {
    const u = users[uid];
    return { id: uid, username: u?.username || '(알 수 없음)' };
  });
  res.json({ ...team, memberDetails: members });
});

router.put('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  if (team.ownerId !== req.userId) return res.status(403).json({ error: '팀 소유자만 수정할 수 있습니다.' });
  const updated = teams.updateTeam(req.params.teamId, req.body);
  res.json(updated);
});

router.delete('/teams/:teamId', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  if (team.ownerId !== req.userId) return res.status(403).json({ error: '팀 소유자만 삭제할 수 있습니다.' });
  teams.deleteTeam(req.params.teamId);
  res.json({ success: true });
});

router.post('/teams/:teamId/invite', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  if (!team.members.includes(req.userId)) return res.status(403).json({ error: 'Forbidden' });

  const { username } = req.body;
  if (!username) return res.status(400).json({ error: '아이디를 입력하세요.' });
  const invite = teams.createInvite(req.params.teamId, username, req.userId);
  res.json(invite);
});

router.post('/teams/:teamId/leave', (req, res) => {
  const team = teams.getTeam(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  if (team.ownerId === req.userId) return res.status(400).json({ error: '팀 소유자는 탈퇴할 수 없습니다. 팀을 삭제하세요.' });
  teams.removeMember(req.params.teamId, req.userId);
  res.json({ success: true });
});

// ── Invites ──

router.get('/invites', (req, res) => {
  const user = req.session.user;
  res.json({ invites: teams.getUserInvites(user.username) });
});

router.post('/invites/:inviteId/accept', (req, res) => {
  const team = teams.acceptInvite(req.params.inviteId, req.userId);
  if (!team) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true, team });
});

router.post('/invites/:inviteId/decline', (req, res) => {
  const ok = teams.declineInvite(req.params.inviteId);
  if (!ok) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// ── File upload ──
router.post('/upload', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일이 없습니다.' });
  res.json({ url: `/uploads/${req.file.filename}` });
});

// ── OG metadata ──
router.get('/og', async (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'url 파라미터 필수' });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; QuiltBot/1.0)' },
    });
    clearTimeout(timeout);

    if (!response.ok) {
      return res.status(502).json({ error: '페이지를 불러올 수 없습니다.' });
    }

    const html = await response.text();

    // Parse OG meta tags
    const getOg = (property) => {
      const match = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]+content=["']([^"']*)["']`, 'i'))
        || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${property}["']`, 'i'));
      return match?.[1] || '';
    };

    const title = getOg('og:title') || (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
    const description = getOg('og:description') || getOg('description');
    const image = getOg('og:image');
    const siteName = getOg('og:site_name');
    const favicon = (() => {
      const iconMatch = html.match(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]+href=["']([^"']*)["']/i)
        || html.match(/<link[^>]+href=["']([^"']*)["'][^>]+rel=["'](?:shortcut )?icon["']/i);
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
  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: '타임아웃' });
    }
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
