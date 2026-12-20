CREATE TABLE workspace_activity (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'pageCreated', 'pageEdited', 'databaseEdited', 'commentPosted', 'pageMoved', 'pageSharingChanged'
  )),
  actor_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edit_bucket INTEGER,
  comment_id TEXT,
  root_id TEXT,
  CHECK (
    (kind = 'commentPosted' AND comment_id IS NOT NULL AND root_id IS NOT NULL)
    OR (kind <> 'commentPosted' AND comment_id IS NULL AND root_id IS NULL)
  ),
  CHECK (
    (kind IN ('pageEdited', 'databaseEdited') AND edit_bucket IS NOT NULL)
    OR (kind NOT IN ('pageEdited', 'databaseEdited') AND edit_bucket IS NULL)
  ),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, root_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE
);

CREATE INDEX idx_workspace_activity_feed ON workspace_activity(workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_workspace_activity_page ON workspace_activity(page_id, root_id);
CREATE UNIQUE INDEX idx_workspace_activity_comment ON workspace_activity(page_id, comment_id) WHERE comment_id IS NOT NULL;
CREATE UNIQUE INDEX idx_workspace_activity_edit_bucket ON workspace_activity(workspace_id, page_id, kind, actor_id, edit_bucket)
  WHERE edit_bucket IS NOT NULL;
