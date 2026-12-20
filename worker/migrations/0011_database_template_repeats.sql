CREATE TABLE database_template_repeats (
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT,
  settings_json TEXT NOT NULL,
  version TEXT NOT NULL,
  next_run_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, template_id)
);

CREATE INDEX database_template_repeats_due
  ON database_template_repeats (available_at, page_id, template_id);
