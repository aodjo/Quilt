ALTER TABLE database_form_sharing
ADD COLUMN submission_access TEXT NOT NULL DEFAULT 'none' CHECK(submission_access IN ('none','view','comment','edit','full'));

ALTER TABLE database_form_sharing
ADD COLUMN submission_granted_by TEXT REFERENCES users(id) ON DELETE SET NULL;

-- Keep the answer scope with the row's page permissions through soft deletion.
CREATE TABLE database_form_submissions (
  page_id TEXT PRIMARY KEY,
  page_created_at INTEGER NOT NULL,
  database_id TEXT NOT NULL,
  database_created_at INTEGER NOT NULL,
  row_id TEXT NOT NULL,
  property_ids TEXT NOT NULL CHECK(json_valid(property_ids) AND json_type(property_ids)='array')
);

CREATE INDEX database_form_submissions_source ON database_form_submissions(database_id);

CREATE TRIGGER cleanup_live_database_form_submissions AFTER DELETE ON pages_meta
WHEN NOT EXISTS(SELECT 1 FROM trash_meta WHERE page_id=OLD.id)
BEGIN
  DELETE FROM database_form_submissions WHERE page_id=OLD.id OR database_id=OLD.id;
END;

CREATE TRIGGER cleanup_trashed_database_form_submissions AFTER DELETE ON trash_meta
WHEN NOT EXISTS(SELECT 1 FROM pages_meta WHERE id=OLD.page_id)
BEGIN
  DELETE FROM database_form_submissions WHERE page_id=OLD.page_id OR database_id=OLD.page_id;
END;
