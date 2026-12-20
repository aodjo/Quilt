CREATE TABLE database_form_uploads (
  asset_key TEXT PRIMARY KEY,
  database_id TEXT NOT NULL,
  database_created_at INTEGER NOT NULL,
  view_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  response_page_id TEXT,
  response_page_created_at INTEGER
);

CREATE INDEX database_form_uploads_by_form ON database_form_uploads(database_id,database_created_at,view_id,created_at);
CREATE INDEX database_form_pending_uploads_by_age ON database_form_uploads(created_at) WHERE response_page_id IS NULL;
