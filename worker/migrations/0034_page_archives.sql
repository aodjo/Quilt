-- Archive is independent of Trash. Key the marker by the page's generation so
-- restoring a snapshot brings back its own state and reusing an ID cannot.
CREATE TABLE page_archives (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL CHECK (archived_at > 0),
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (page_id,page_created_at)
);

CREATE INDEX idx_page_archives_actor ON page_archives(actor_id);

CREATE TRIGGER cleanup_live_page_archives AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND CASE
  WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END=OLD.created_at)
BEGIN
  DELETE FROM page_archives WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_page_archives AFTER DELETE ON trash_meta
WHEN CASE WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id AND CASE
    WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END=CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
BEGIN
  DELETE FROM page_archives WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
