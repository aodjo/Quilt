CREATE TABLE database_source_moves (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  database_id TEXT NOT NULL,
  view_id TEXT NOT NULL
);
