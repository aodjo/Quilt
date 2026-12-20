DROP TRIGGER cleanup_page_permissions;
DROP TRIGGER cleanup_trashed_permissions;
CREATE TABLE page_access_settings_new (
  page_id TEXT PRIMARY KEY,
  general_access TEXT NOT NULL CHECK(general_access IN ('restricted','workspace','link')),
  permission TEXT NOT NULL CHECK(permission IN ('full','edit','comment','view')),
  CHECK(general_access!='link' OR permission!='full')
);
INSERT INTO page_access_settings_new SELECT * FROM page_access_settings;
DROP TABLE page_access_settings;
ALTER TABLE page_access_settings_new RENAME TO page_access_settings;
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
