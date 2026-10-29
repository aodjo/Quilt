-- Search displayed content rather than the editor's serialized JSON keys.
-- Dirty rows are rebuilt by the self-hosted search service on demand.
CREATE TABLE page_search_text (
  page_id TEXT PRIMARY KEY REFERENCES pages_meta(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  normalized TEXT NOT NULL DEFAULT '',
  dirty INTEGER NOT NULL DEFAULT 1
);
INSERT INTO page_search_text(page_id) SELECT id FROM pages_meta;
CREATE TRIGGER page_search_new_page AFTER INSERT ON pages_meta BEGIN
  INSERT OR IGNORE INTO page_search_text(page_id) VALUES (NEW.id);
END;
CREATE TRIGGER page_search_new_content AFTER INSERT ON page_content BEGIN
  INSERT INTO page_search_text(page_id) VALUES (NEW.page_id)
    ON CONFLICT(page_id) DO UPDATE SET content='', normalized='', dirty=1;
END;
CREATE TRIGGER page_search_changed_content AFTER UPDATE OF content ON page_content BEGIN
  INSERT INTO page_search_text(page_id) VALUES (NEW.page_id)
    ON CONFLICT(page_id) DO UPDATE SET content='', normalized='', dirty=1;
END;
CREATE TRIGGER page_search_removed_content AFTER DELETE ON page_content BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1 WHERE page_id=OLD.page_id;
END;
CREATE TRIGGER page_search_encrypted AFTER UPDATE OF wrapped_key ON pages_meta BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1 WHERE page_id=NEW.id;
END;
