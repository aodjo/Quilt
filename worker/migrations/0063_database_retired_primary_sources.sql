CREATE TABLE database_retired_primary_sources (
  host_id TEXT PRIMARY KEY,
  host_created_at INTEGER NOT NULL,
  trash_id TEXT UNIQUE
);

CREATE TRIGGER cleanup_primary_source_trash AFTER DELETE ON trash_meta
WHEN OLD.page_meta_json ->> '$._databasePrimarySource'=1
BEGIN
  DELETE FROM trash_meta
    WHERE page_meta_json ->> '$._pageTreeDeletion'=OLD.page_meta_json ->> '$._pageTreeDeletion';
  DELETE FROM page_history WHERE page_id=OLD.page_id
    AND EXISTS(SELECT 1 FROM database_retired_primary_sources retired WHERE retired.trash_id=OLD.trash_id);
  DELETE FROM database_template_repeats WHERE page_id=OLD.page_id
    AND EXISTS(SELECT 1 FROM database_retired_primary_sources retired WHERE retired.trash_id=OLD.trash_id);
  DELETE FROM database_deleted_properties WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt'
    AND EXISTS(SELECT 1 FROM database_retired_primary_sources retired WHERE retired.trash_id=OLD.trash_id);
  DELETE FROM database_row_edit_history WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt'
    AND EXISTS(SELECT 1 FROM database_retired_primary_sources retired WHERE retired.trash_id=OLD.trash_id);
END;
