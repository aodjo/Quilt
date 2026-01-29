const fs = require('fs');
const path = require('path');
const { nanoid } = require('nanoid');

const PAGES_FILE = path.join(__dirname, '../data/pages.json');
const DOCS_DIR = path.join(__dirname, '../../docs');
const TRASH_DIR = path.join(__dirname, '../data/trash');
const TRASH_META = path.join(__dirname, '../data/trash-meta.json');
const HISTORY_DIR = path.join(__dirname, '../data/history');
const COMMENTS_FILE = path.join(__dirname, '../data/comments.json');

// Ensure dirs exist
[DOCS_DIR, TRASH_DIR, HISTORY_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ── Pages CRUD ──

function readPages() {
  try { return JSON.parse(fs.readFileSync(PAGES_FILE, 'utf-8')); }
  catch { return {}; }
}

function writePages(data) {
  fs.writeFileSync(PAGES_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function createPage({ title, parentId, type } = {}) {
  const id = nanoid(12);
  const pages = readPages();
  const now = Date.now();

  pages[id] = {
    id,
    title: title || '제목 없음',
    parentId: parentId || null,
    type: type || 'doc',
    icon: '',
    cover: '',
    favorite: false,
    createdAt: now,
    updatedAt: now,
  };

  // Create content file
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

function getPage(id) {
  const pages = readPages();
  return pages[id] || null;
}

function updatePage(id, fields) {
  const pages = readPages();
  if (!pages[id]) return null;

  const allowed = ['title', 'icon', 'cover', 'favorite', 'parentId'];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      pages[id][key] = fields[key];
    }
  }
  pages[id].updatedAt = Date.now();
  writePages(pages);
  return pages[id];
}

function deletePage(id) {
  const pages = readPages();
  const page = pages[id];
  if (!page) return null;

  // Move content file to trash
  const trashId = nanoid(12);
  const ext = page.type === 'database' ? '.db.json' : '.md';
  const srcFile = path.join(DOCS_DIR, `${id}${ext}`);
  const destFile = path.join(TRASH_DIR, `${trashId}${ext}`);

  if (fs.existsSync(srcFile)) {
    fs.renameSync(srcFile, destFile);
  }

  // Save trash meta
  const trashMeta = readTrashMeta();
  trashMeta[trashId] = {
    pageId: id,
    pageMeta: { ...page },
    deletedAt: Date.now(),
  };
  writeTrashMeta(trashMeta);

  // Also delete any child pages recursively
  const childIds = Object.keys(pages).filter(k => pages[k].parentId === id);
  delete pages[id];
  writePages(pages);

  for (const childId of childIds) {
    deletePage(childId);
  }

  return { trashId };
}

// ── Tree Building ──

function getPageTree() {
  const pages = readPages();
  const list = Object.values(pages);

  // Build a map of id → node with children
  const nodeMap = {};
  for (const p of list) {
    nodeMap[p.id] = { ...p, children: [] };
  }

  const roots = [];
  for (const p of list) {
    if (p.parentId && nodeMap[p.parentId]) {
      nodeMap[p.parentId].children.push(nodeMap[p.id]);
    } else {
      roots.push(nodeMap[p.id]);
    }
  }

  // Sort by createdAt
  const sortNodes = (nodes) => {
    nodes.sort((a, b) => a.createdAt - b.createdAt);
    for (const n of nodes) {
      if (n.children.length > 0) sortNodes(n.children);
    }
  };
  sortNodes(roots);

  return roots;
}

// ── Content ──

function getPageContent(id) {
  const page = getPage(id);
  if (!page) return null;
  const ext = page.type === 'database' ? '.db.json' : '.md';
  const filePath = path.join(DOCS_DIR, `${id}${ext}`);
  try { return fs.readFileSync(filePath, 'utf-8'); }
  catch { return ''; }
}

function savePageContent(id, content) {
  const page = getPage(id);
  if (!page) return false;

  const filePath = path.join(DOCS_DIR, `${id}.md`);

  // Save history before overwrite
  if (fs.existsSync(filePath)) {
    const old = fs.readFileSync(filePath, 'utf-8');
    if (old.trim()) {
      saveHistory(id, old);
    }
  }

  fs.writeFileSync(filePath, content, 'utf-8');

  // Update timestamp
  const pages = readPages();
  if (pages[id]) {
    pages[id].updatedAt = Date.now();
    writePages(pages);
  }
  return true;
}

// ── History ──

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

function readTrashMeta() {
  try { return JSON.parse(fs.readFileSync(TRASH_META, 'utf-8')); }
  catch { return {}; }
}
function writeTrashMeta(data) {
  fs.writeFileSync(TRASH_META, JSON.stringify(data, null, 2), 'utf-8');
}

function getTrashList() {
  const meta = readTrashMeta();
  return Object.entries(meta).map(([trashId, info]) => ({
    trashId,
    title: info.pageMeta.title,
    type: info.pageMeta.type,
    icon: info.pageMeta.icon || '',
    deletedAt: info.deletedAt,
  }));
}

function restoreFromTrash(trashId) {
  const meta = readTrashMeta();
  const item = meta[trashId];
  if (!item) return null;

  const pageId = item.pageId;
  const pageMeta = item.pageMeta;
  const ext = pageMeta.type === 'database' ? '.db.json' : '.md';

  // Move file back
  const src = path.join(TRASH_DIR, `${trashId}${ext}`);
  const dest = path.join(DOCS_DIR, `${pageId}${ext}`);
  if (fs.existsSync(src)) {
    fs.renameSync(src, dest);
  }

  // Restore page meta (without old parentId if parent was deleted)
  const pages = readPages();
  const parentExists = pageMeta.parentId && pages[pageMeta.parentId];
  pages[pageId] = {
    ...pageMeta,
    parentId: parentExists ? pageMeta.parentId : null,
    updatedAt: Date.now(),
  };
  writePages(pages);

  // Remove from trash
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

function emptyTrash() {
  const meta = readTrashMeta();
  for (const [trashId, item] of Object.entries(meta)) {
    const ext = item.pageMeta.type === 'database' ? '.db.json' : '.md';
    const filePath = path.join(TRASH_DIR, `${trashId}${ext}`);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  writeTrashMeta({});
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

function addComment(pageId, text, author) {
  const all = readComments();
  if (!all[pageId]) all[pageId] = [];
  const comment = {
    id: nanoid(8),
    text,
    author: author || 'anonymous',
    createdAt: Date.now(),
  };
  all[pageId].push(comment);
  writeComments(all);
  return comment;
}

function deleteComment(pageId, commentId) {
  const all = readComments();
  if (!all[pageId]) return false;
  all[pageId] = all[pageId].filter(c => c.id !== commentId);
  writeComments(all);
  return true;
}

// ── Search ──

function searchPages(query) {
  const pages = readPages();
  const q = query.toLowerCase();
  const results = [];

  for (const page of Object.values(pages)) {
    let matched = false;
    let snippet = '';

    // Title match
    if (page.title.toLowerCase().includes(q)) {
      matched = true;
      snippet = page.title;
    }

    // Content match
    if (!matched || !snippet) {
      const ext = page.type === 'database' ? '.db.json' : '.md';
      const filePath = path.join(DOCS_DIR, `${page.id}${ext}`);
      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const idx = content.toLowerCase().indexOf(q);
        if (idx !== -1) {
          matched = true;
          const start = Math.max(0, idx - 30);
          const end = Math.min(content.length, idx + query.length + 50);
          snippet = (start > 0 ? '...' : '') + content.slice(start, end) + (end < content.length ? '...' : '');
        }
      } catch {}
    }

    if (matched) {
      results.push({
        id: page.id,
        title: page.title,
        type: page.type,
        icon: page.icon,
        snippet,
      });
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

function migrateFromFilesystem() {
  const pages = readPages();
  if (Object.keys(pages).length > 0) return; // Already migrated

  // Check if docs/ has old-style files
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
        // Create a page for the folder
        const id = nanoid(12);
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        pages[id] = {
          id,
          title: entry.name,
          parentId,
          type: 'doc',
          icon: meta.icon || '',
          cover: meta.cover || '',
          favorite: meta.favorite || false,
          createdAt: now,
          updatedAt: now,
        };
        // Create empty .md for this "folder" page
        fs.writeFileSync(path.join(DOCS_DIR, `${id}.md`), '', 'utf-8');
        // Recurse
        scanDir(fullPath, id);
      } else if (entry.name.endsWith('.db.json')) {
        const id = nanoid(12);
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        const baseName = entry.name.replace('.db.json', '');
        pages[id] = {
          id,
          title: baseName,
          parentId,
          type: 'database',
          icon: meta.icon || '',
          cover: meta.cover || '',
          favorite: meta.favorite || false,
          createdAt: now,
          updatedAt: now,
        };
        // Rename file to id-based
        fs.renameSync(fullPath, path.join(DOCS_DIR, `${id}.db.json`));
      } else if (entry.name.endsWith('.md')) {
        const id = nanoid(12);
        const now = Date.now();
        const meta = oldMeta[relPath] || {};
        const baseName = entry.name.replace('.md', '');
        pages[id] = {
          id,
          title: baseName,
          parentId,
          type: 'doc',
          icon: meta.icon || '',
          cover: meta.cover || '',
          favorite: meta.favorite || false,
          createdAt: now,
          updatedAt: now,
        };
        // Rename file to id-based
        fs.renameSync(fullPath, path.join(DOCS_DIR, `${id}.md`));
      }
    }
  }

  scanDir(DOCS_DIR, null);

  // Clean up empty dirs after migration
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

module.exports = {
  readPages, writePages,
  createPage, getPage, updatePage, deletePage,
  getPageTree,
  getPageContent, savePageContent,
  saveHistory, getHistory, getHistoryVersion,
  getTrashList, restoreFromTrash, permanentDelete, emptyTrash,
  getComments, addComment, deleteComment,
  searchPages,
  readDatabase, writeDatabase,
  migrateFromFilesystem,
};
