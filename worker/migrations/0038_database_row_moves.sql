CREATE TABLE database_row_move_receipts (
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  database_created_at INTEGER NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK(json_valid(result_json) AND json_type(result_json)='object'),
  PRIMARY KEY(database_id,database_created_at,actor_id,request_hash)
);
