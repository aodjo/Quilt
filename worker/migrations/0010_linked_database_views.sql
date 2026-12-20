-- Keep references through the existing trash/restore flow. Readers check both
-- live pages before returning a view or any of its source data.
CREATE TABLE linked_database_views (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  view_json TEXT NOT NULL,
  request_hash TEXT NOT NULL
);
