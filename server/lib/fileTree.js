/**
 * File Tree Library - Directory scanning and tree building.
 *
 * Recursively scans directories and builds a hierarchical tree
 * structure for markdown files and database JSON files.
 */
const fs = require('fs');
const path = require('path');

/** Set of directory/file names to ignore during tree building. */
const IGNORE = new Set(['.git', 'node_modules', 'MEMORY.md']);

/**
 * Recursively builds a file tree from a directory.
 *
 * Scans for markdown (.md) and database (.db.json) files,
 * organizing them into a hierarchical structure with directories first.
 *
 * @param {string} dir - Absolute path to directory to scan
 * @param {string} [base=''] - Base relative path for child items
 * @returns {Array<Object>} Array of tree items (dir, file, or database)
 */
function buildTree(dir, base = '') {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => !IGNORE.has(e.name))
    .sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

  const items = [];
  for (const entry of entries) {
    const relPath = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      items.push({
        type: 'dir',
        name: entry.name,
        path: relPath,
        children: buildTree(path.join(dir, entry.name), relPath),
      });
    } else if (entry.name.endsWith('.md')) {
      items.push({
        type: 'file',
        name: entry.name.replace('.md', ''),
        path: relPath,
      });
    } else if (entry.name.endsWith('.db.json')) {
      items.push({
        type: 'database',
        name: entry.name.replace('.db.json', ''),
        path: relPath,
      });
    }
  }
  return items;
}

module.exports = { buildTree };
