CREATE TABLE database_form_sharing (
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  database_created_at INTEGER NOT NULL,
  view_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK(audience IN ('closed', 'workspace', 'public')),
  public_token TEXT UNIQUE,
  response_window INTEGER NOT NULL DEFAULT 0,
  response_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (database_id, view_id),
  CHECK((audience='public') = (public_token IS NOT NULL))
);

CREATE TRIGGER database_form_sharing_remove_deleted_views
AFTER UPDATE OF content,type ON page_content
WHEN EXISTS(SELECT 1 FROM database_form_sharing WHERE database_id=NEW.page_id)
BEGIN
  DELETE FROM database_form_sharing
    WHERE database_id=NEW.page_id AND NOT EXISTS (
      SELECT 1 FROM json_each(
        CASE WHEN NEW.type='database' AND json_valid(NEW.content) THEN NEW.content ELSE '{}' END,
        '$.views'
      ) WHERE value ->> 'id'=database_form_sharing.view_id AND value ->> 'type'='form'
    );
END;

CREATE TRIGGER database_form_sharing_remove_deleted_content
AFTER DELETE ON page_content
WHEN OLD.type='database'
BEGIN
  DELETE FROM database_form_sharing WHERE database_id=OLD.page_id;
END;
