-- Kept through soft deletion so restoring a page cannot broaden its access.
CREATE TABLE page_access_settings (
  page_id TEXT PRIMARY KEY,
  general_access TEXT NOT NULL CHECK(general_access IN ('restricted','workspace')),
  permission TEXT NOT NULL CHECK(permission IN ('full','edit','comment','view'))
);
CREATE TABLE page_permissions (
  page_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK(permission IN ('full','edit','comment','view')),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(page_id,user_id)
);
CREATE INDEX idx_page_permissions_user ON page_permissions(user_id,page_id);
CREATE TRIGGER cleanup_page_permissions AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id)
BEGIN
  DELETE FROM page_permissions WHERE page_id=OLD.id;
  DELETE FROM page_access_settings WHERE page_id=OLD.id;
END;
CREATE TRIGGER cleanup_trashed_permissions AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id)
BEGIN
  DELETE FROM page_permissions WHERE page_id=OLD.page_id;
  DELETE FROM page_access_settings WHERE page_id=OLD.page_id;
END;
