CREATE TABLE library_row_import_history (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
  impact_json TEXT NOT NULL CHECK(json_valid(impact_json)),
  version INTEGER NOT NULL DEFAULT 0,
  last_request_id TEXT
);

CREATE INDEX idx_library_row_import_history_database ON library_row_import_history(database_id);
CREATE INDEX idx_library_row_import_history_page ON library_row_import_history(page_id);
