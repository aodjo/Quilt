CREATE TABLE comment_inbox (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'reply', 'comment')),
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  archived_at INTEGER,
  UNIQUE (recipient_id, page_id, comment_id),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, root_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE
);

CREATE INDEX idx_comment_inbox_feed ON comment_inbox (recipient_id, workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_comment_inbox_unread ON comment_inbox (recipient_id, workspace_id)
  WHERE read_at IS NULL AND archived_at IS NULL;
CREATE INDEX idx_comment_inbox_message ON comment_inbox (page_id, comment_id);
CREATE INDEX idx_comment_inbox_thread ON comment_inbox (page_id, root_id);
