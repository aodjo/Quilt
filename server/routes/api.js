const express = require('express');
const { nanoid } = require('nanoid');
const pages = require('../lib/pages');

const router = express.Router();

// Run migration on first load
pages.migrateFromFilesystem();

// ── Pages ──

// GET /api/pages - page tree
router.get('/pages', (req, res) => {
  res.json({ tree: pages.getPageTree() });
});

// GET /api/pages/:id - page meta + content
router.get('/pages/:id', (req, res) => {
  const page = pages.getPage(req.params.id);
  if (!page) return res.status(404).json({ error: 'Not found' });

  const content = pages.getPageContent(req.params.id);
  res.json({ ...page, content });
});

// POST /api/pages - create new page
router.post('/pages', (req, res) => {
  const { title, parentId, type } = req.body;
  const page = pages.createPage({ title, parentId, type });
  res.json(page);
});

// PUT /api/pages/:id - update page meta
router.put('/pages/:id', (req, res) => {
  const page = pages.updatePage(req.params.id, req.body);
  if (!page) return res.status(404).json({ error: 'Not found' });
  res.json(page);
});

// PUT /api/pages/:id/content - save page content
router.put('/pages/:id/content', (req, res) => {
  const { content } = req.body;
  if (content === undefined) return res.status(400).json({ error: 'content required' });

  const ok = pages.savePageContent(req.params.id, content);
  if (!ok) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// DELETE /api/pages/:id - move to trash
router.delete('/pages/:id', (req, res) => {
  const result = pages.deletePage(req.params.id);
  if (!result) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// ── Search ──

router.get('/search', (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) return res.json({ results: [] });
  res.json({ results: pages.searchPages(query) });
});

// ── Database ──

router.get('/database/:id', (req, res) => {
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });
  res.json(data);
});

router.put('/database/:id', (req, res) => {
  pages.writeDatabase(req.params.id, req.body);
  res.json({ success: true });
});

router.post('/database/:id/row', (req, res) => {
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  const row = {
    id: nanoid(8),
    cells: req.body.cells || {},
    createdAt: new Date().toISOString(),
  };
  data.rows.push(row);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

router.put('/database/:id/row/:rowId', (req, res) => {
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  const row = data.rows.find(r => r.id === req.params.rowId);
  if (!row) return res.status(404).json({ error: 'Row not found' });

  Object.assign(row.cells, req.body.cells || {});
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true, row });
});

router.delete('/database/:id/row/:rowId', (req, res) => {
  const data = pages.readDatabase(req.params.id);
  if (!data) return res.status(404).json({ error: 'Not found' });

  data.rows = data.rows.filter(r => r.id !== req.params.rowId);
  pages.writeDatabase(req.params.id, data);
  res.json({ success: true });
});

// ── Trash ──

router.get('/trash', (req, res) => {
  const items = pages.getTrashList();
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
  pages.emptyTrash();
  res.json({ success: true });
});

// ── History ──

router.get('/history/:id', (req, res) => {
  const versions = pages.getHistory(req.params.id);
  res.json({ versions });
});

router.get('/history/:id/version/:filename', (req, res) => {
  const content = pages.getHistoryVersion(req.params.id, req.params.filename);
  if (content === null) return res.status(404).json({ error: 'Not found' });
  res.json({ content, filename: req.params.filename });
});

// ── Comments ──

router.get('/comments/:id', (req, res) => {
  res.json({ comments: pages.getComments(req.params.id) });
});

router.post('/comments/:id', (req, res) => {
  const { text, author } = req.body;
  if (!text) return res.status(400).json({ error: 'text required' });
  const comment = pages.addComment(req.params.id, text, author);
  res.json({ success: true, comment });
});

router.delete('/comments/:id/:commentId', (req, res) => {
  pages.deleteComment(req.params.id, req.params.commentId);
  res.json({ success: true });
});

// ── Auth stub ──
router.get('/auth/me', (req, res) => {
  res.json({ user: null });
});

module.exports = router;
