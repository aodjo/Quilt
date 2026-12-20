CREATE TABLE sidebar_layouts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  tabs_json TEXT NOT NULL CHECK(json_valid(tabs_json) AND json_type(tabs_json)='array'),
  PRIMARY KEY(user_id,workspace_id)
);
