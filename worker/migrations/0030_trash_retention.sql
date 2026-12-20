-- Trash rows created before this policy get a full window from the migration.
-- New rows derive their deadline directly from the time of the deletion.
ALTER TABLE trash_meta ADD COLUMN trash_expires_at INTEGER;
UPDATE trash_meta
SET trash_expires_at = MAX(deleted_at, CAST(strftime('%s','now') AS INTEGER) * 1000) + 2592000000;

ALTER TABLE trash_meta ADD COLUMN visible_until INTEGER
  GENERATED ALWAYS AS (COALESCE(trash_expires_at, deleted_at + 2592000000)) VIRTUAL;
CREATE INDEX idx_trash_meta_visible_until ON trash_meta(visible_until,trash_id);

-- An expired generation must not remove the grants of a retained generation.
DROP TRIGGER cleanup_trashed_permissions;
CREATE TRIGGER cleanup_trashed_permissions AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id)
BEGIN
  DELETE FROM page_permissions WHERE page_id=OLD.page_id;
  DELETE FROM page_access_settings WHERE page_id=OLD.page_id;
END;
