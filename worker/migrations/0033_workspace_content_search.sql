-- Published snapshots are also a source of workspace content audience. The
-- self-host created this table on startup before it became a shared migration.
CREATE TABLE IF NOT EXISTS published_pages (
  page_id TEXT PRIMARY KEY REFERENCES pages_meta(id) ON DELETE CASCADE,
  slug TEXT UNIQUE NOT NULL,
  published_by TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Refreshes that parse the body outside the database must not clear a dirty
-- flag produced by a concurrent edit, including a materialized row rename.
ALTER TABLE page_search_text ADD COLUMN search_generation INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER page_search_bump_generation AFTER UPDATE OF dirty ON page_search_text
WHEN NEW.dirty=1
BEGIN
  UPDATE page_search_text SET search_generation=OLD.search_generation+1 WHERE page_id=NEW.page_id;
END;
