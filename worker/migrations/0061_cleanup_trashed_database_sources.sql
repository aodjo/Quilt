-- Settings survive a soft delete and restore. A permanently deleted source
-- must release its links and ownership record before its identifier can be reused.
CREATE TRIGGER cleanup_trashed_database_sources AFTER DELETE ON trash_meta
WHEN EXISTS(SELECT 1 FROM database_owned_sources WHERE source_id=OLD.page_id)
  AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id)
BEGIN
  DELETE FROM linked_database_views WHERE source_id=OLD.page_id;
  DELETE FROM database_owned_sources WHERE source_id=OLD.page_id;
END;
