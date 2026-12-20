CREATE TABLE library_nested_move_history (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  database_row TEXT NOT NULL,
  original_parent TEXT,
  parents TEXT NOT NULL,
  pages TEXT NOT NULL,
  neighbors TEXT NOT NULL,
  sharing TEXT,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  last_request_id TEXT
);
