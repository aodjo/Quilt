CREATE TABLE account_page_view_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('anonymous', 'record', 'off'))
);

-- Keep the page generation's analytics when a live page moves into Trash.
CREATE TABLE page_view_preferences (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('record', 'off')),
  PRIMARY KEY (page_id, page_created_at, user_id)
);
CREATE INDEX idx_page_view_preferences_user ON page_view_preferences(user_id);

CREATE TABLE page_view_events (
  page_id TEXT NOT NULL,
  page_created_at INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  viewed_at INTEGER NOT NULL,
  viewer_key TEXT NOT NULL,
  viewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (page_id, page_created_at, event_id)
);
CREATE INDEX idx_page_view_events_page_time ON page_view_events(page_id, page_created_at, viewed_at);
CREATE INDEX idx_page_view_events_time ON page_view_events(viewed_at);
CREATE INDEX idx_page_view_events_viewer ON page_view_events(viewer_id) WHERE viewer_id IS NOT NULL;

CREATE TRIGGER cleanup_live_page_analytics AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id AND CASE
  WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END = OLD.created_at)
BEGIN
  DELETE FROM page_view_events WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
  DELETE FROM page_view_preferences WHERE page_id=OLD.id AND page_created_at=OLD.created_at;
END;

CREATE TRIGGER cleanup_trashed_page_analytics AFTER DELETE ON trash_meta
WHEN CASE WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id AND created_at=CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
  AND NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.page_id AND CASE
    WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.createdAt') END = CASE
    WHEN json_valid(OLD.page_meta_json) THEN json_extract(OLD.page_meta_json,'$.createdAt') END)
BEGIN
  DELETE FROM page_view_events WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
  DELETE FROM page_view_preferences WHERE page_id=OLD.page_id AND page_created_at=OLD.page_meta_json ->> '$.createdAt';
END;
