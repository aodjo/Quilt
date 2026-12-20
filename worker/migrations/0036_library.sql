CREATE TABLE library_preferences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(preferences_json) AND json_type(preferences_json)='object'),
  PRIMARY KEY(user_id,workspace_id)
);

CREATE TABLE library_visits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  page_created_at INTEGER NOT NULL,
  visited_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,workspace_id,page_id)
);

CREATE INDEX idx_library_visits_order ON library_visits(user_id,workspace_id,visited_at DESC,page_id);
CREATE INDEX idx_library_visits_page ON library_visits(page_id);
