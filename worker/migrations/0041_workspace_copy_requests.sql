CREATE TABLE workspace_copy_requests (
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  target_workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  order_base INTEGER NOT NULL,
  copies_json TEXT NOT NULL CHECK(json_valid(copies_json) AND json_type(copies_json)='array'),
  PRIMARY KEY(actor_id,source_workspace_id,request_id)
);
