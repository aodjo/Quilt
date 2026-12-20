-- A generation can be live or recoverable in Trash. Keep one creator record
-- across those two states and release it only when both copies are gone.
CREATE TABLE page_creators (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (page_id, page_created_at)
);
CREATE INDEX idx_page_creators_user ON page_creators(user_id, page_id, page_created_at);

CREATE TABLE database_row_creators (
  database_id TEXT NOT NULL,
  database_created_at INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (database_id, database_created_at, row_id)
);
CREATE INDEX idx_database_row_creators_user ON database_row_creators(user_id);

-- Older active pages can use a creation event for their exact generation.
-- Ownership, edits, and writable row audit properties cannot prove creation.
INSERT INTO page_creators(page_id, page_created_at, user_id)
SELECT verified.id, verified.created_at, u.id FROM (
  SELECT page.id, page.created_at, MIN(activity.actor_id) AS actor_id
  FROM pages_meta page JOIN workspace_activity activity ON activity.page_id=page.id
    AND activity.kind='pageCreated' AND activity.created_at=page.created_at AND activity.workspace_id=page.workspace_id
  GROUP BY page.id, page.created_at
  HAVING COUNT(DISTINCT activity.actor_id)=1
) verified JOIN users u ON u.id=verified.actor_id;

CREATE TRIGGER cleanup_live_page_creators AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND CASE
  WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END = OLD.created_at)
BEGIN
  DELETE FROM page_creators WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
  DELETE FROM database_row_creators WHERE database_id=OLD.id AND database_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_page_creators AFTER DELETE ON trash_meta
WHEN CASE WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id AND CASE
    WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END = CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
BEGIN
  DELETE FROM page_creators WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
  DELETE FROM database_row_creators WHERE database_id=OLD.page_id AND database_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
