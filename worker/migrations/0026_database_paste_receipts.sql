-- Keep accepted requests private and tied to the exact database generation.
-- Receipts survive ordinary edits, row deletion, and soft database trash.
CREATE TABLE database_paste_receipts (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
  PRIMARY KEY(page_id, page_created_at, request_id)
);

CREATE TRIGGER cleanup_database_paste_receipts AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.id AND created_at=OLD.created_at)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND page_meta_json ->> '$.createdAt'=OLD.created_at)
BEGIN
  DELETE FROM database_paste_receipts WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_database_paste_receipts AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=OLD.page_meta_json ->> '$.createdAt')
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id
    AND page_meta_json ->> '$.createdAt'=OLD.page_meta_json ->> '$.createdAt')
BEGIN
  DELETE FROM database_paste_receipts WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
