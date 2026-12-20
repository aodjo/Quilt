-- Successful picker requests survive ordinary edits, row deletion, and soft trash.
CREATE TABLE database_relation_creates (
  source_id TEXT NOT NULL,
  source_created_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  target_id TEXT NOT NULL,
  target_created_at INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  row_created_at TEXT NOT NULL,
  PRIMARY KEY(source_id, source_created_at, request_id)
);

CREATE TRIGGER cleanup_database_relation_creates AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.id AND created_at=OLD.created_at)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND page_meta_json ->> '$.createdAt'=OLD.created_at)
BEGIN
  DELETE FROM database_relation_creates WHERE source_id=OLD.id AND source_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_database_relation_creates AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=OLD.page_meta_json ->> '$.createdAt')
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id
    AND page_meta_json ->> '$.createdAt'=OLD.page_meta_json ->> '$.createdAt')
BEGIN
  DELETE FROM database_relation_creates WHERE source_id=OLD.page_id AND source_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
