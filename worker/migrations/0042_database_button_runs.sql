CREATE TABLE database_button_runs (
  source_id TEXT NOT NULL,
  source_created_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  child_id TEXT NOT NULL,
  PRIMARY KEY (source_id, source_created_at, request_id)
);
