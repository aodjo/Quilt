-- These entries follow the database identity through page trash. They are
-- deliberately separate from its editable JSON and from public snapshots.
CREATE TABLE database_deleted_properties (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  deletion_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  name TEXT NOT NULL,
  property_type TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  archive_json TEXT NOT NULL CHECK(json_valid(archive_json)),
  PRIMARY KEY(page_id, page_created_at, deletion_id),
  UNIQUE(page_id, page_created_at, property_id)
);

CREATE INDEX idx_database_deleted_properties_list
ON database_deleted_properties(page_id, page_created_at, deleted_at DESC, deletion_id);

CREATE TRIGGER cleanup_database_deleted_properties AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.id AND created_at=OLD.created_at)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND page_meta_json ->> '$.createdAt'=OLD.created_at)
BEGIN
  DELETE FROM database_deleted_properties WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_database_deleted_properties AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=OLD.page_meta_json ->> '$.createdAt')
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id
    AND page_meta_json ->> '$.createdAt'=OLD.page_meta_json ->> '$.createdAt')
BEGIN
  DELETE FROM database_deleted_properties WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
