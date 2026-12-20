CREATE TABLE page_last_editors (
  page_id TEXT PRIMARY KEY REFERENCES pages_meta(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  edited_at INTEGER NOT NULL CHECK (edited_at > 0)
);

CREATE INDEX idx_page_last_editors_user ON page_last_editors(user_id);

CREATE TABLE database_row_last_editors (
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  row_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  edited_at INTEGER NOT NULL CHECK (edited_at > 0),
  PRIMARY KEY (database_id,row_id)
);

CREATE INDEX idx_database_row_last_editors_user ON database_row_last_editors(user_id);

-- An edit without an authenticated writer must not inherit somebody else's label.
CREATE TRIGGER page_last_editor_content_changed
AFTER UPDATE OF type, content, updated_at ON page_content
WHEN NEW.updated_at IS NOT OLD.updated_at
  AND (NEW.type IS NOT OLD.type OR NEW.content IS NOT OLD.content)
BEGIN
  DELETE FROM page_last_editors WHERE page_id = NEW.page_id;
END;

CREATE TRIGGER page_last_editor_content_deleted
AFTER DELETE ON page_content
BEGIN
  DELETE FROM page_last_editors WHERE page_id = OLD.page_id;
END;

CREATE TRIGGER page_last_editor_metadata_changed
AFTER UPDATE OF title, icon, cover ON pages_meta
WHEN NEW.title IS NOT OLD.title OR NEW.icon IS NOT OLD.icon OR NEW.cover IS NOT OLD.cover
BEGIN
  DELETE FROM page_last_editors WHERE page_id = NEW.id;
END;
