CREATE TABLE database_row_move_redo (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  database_created_at INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json) AND json_type(snapshot_json)='object'),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND json_type(result_json)='object'))
);

CREATE INDEX idx_database_row_move_redo_scope ON database_row_move_redo(database_id,database_created_at,actor_id);
