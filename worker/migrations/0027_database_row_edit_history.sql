-- Private edit journal. Keep the generation while a database is in Trash.
CREATE TABLE database_row_edit_history (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  history_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action_hash TEXT NOT NULL CHECK(length(action_hash)=64),
  state TEXT NOT NULL CHECK(state IN ('applied','undone')),
  sequence INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL CHECK(changed IN (0,1)),
  PRIMARY KEY(page_id,page_created_at,history_id)
);

CREATE TABLE database_row_edit_chunks (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  history_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY(page_id,page_created_at,history_id,ordinal),
  FOREIGN KEY(page_id,page_created_at,history_id)
    REFERENCES database_row_edit_history(page_id,page_created_at,history_id) ON DELETE CASCADE
);

CREATE TABLE database_row_edit_requests (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  history_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('undo','redo')),
  changed INTEGER NOT NULL CHECK(changed IN (0,1)),
  PRIMARY KEY(page_id,page_created_at,request_id),
  FOREIGN KEY(page_id,page_created_at,history_id)
    REFERENCES database_row_edit_history(page_id,page_created_at,history_id) ON DELETE CASCADE
);

CREATE TRIGGER cleanup_database_row_edit_history AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.id AND created_at=OLD.created_at)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND page_meta_json ->> '$.createdAt'=OLD.created_at)
BEGIN
  DELETE FROM database_row_edit_history WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_database_row_edit_history AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=OLD.page_meta_json ->> '$.createdAt')
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id
    AND page_meta_json ->> '$.createdAt'=OLD.page_meta_json ->> '$.createdAt')
BEGIN
  DELETE FROM database_row_edit_history WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
