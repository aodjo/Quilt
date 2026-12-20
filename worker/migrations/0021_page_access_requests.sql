CREATE TABLE page_access_requests (
  id TEXT PRIMARY KEY NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages_meta (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  requester_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  manager_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  requester_name TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  approved_permission TEXT CHECK (approved_permission IN ('view', 'comment', 'edit')),
  CHECK (
    (status = 'pending' AND decided_at IS NULL AND approved_permission IS NULL)
    OR (status = 'approved' AND decided_at IS NOT NULL AND approved_permission IS NOT NULL)
    OR (status = 'declined' AND decided_at IS NOT NULL AND approved_permission IS NULL)
  )
);

CREATE INDEX idx_page_access_requests_by_requester ON page_access_requests (page_id, requester_id);
CREATE UNIQUE INDEX idx_page_access_requests_pending ON page_access_requests (page_id, requester_id)
  WHERE status = 'pending';

CREATE TABLE comment_inbox_with_access_requests (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages_meta (id) ON DELETE CASCADE,
  root_id TEXT,
  comment_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'reply', 'comment', 'reaction', 'pageShare', 'pageAccessRequest')),
  reaction_emoji TEXT,
  reaction_user_id TEXT,
  share_recipient_id TEXT,
  share_actor_id TEXT,
  share_actor_name TEXT,
  share_message TEXT,
  access_request_id TEXT REFERENCES page_access_requests (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  archived_at INTEGER,
  CHECK (
    (kind = 'reaction' AND reaction_emoji IS NOT NULL AND reaction_user_id IS NOT NULL)
    OR (kind <> 'reaction' AND reaction_emoji IS NULL AND reaction_user_id IS NULL)
  ),
  CHECK (
    (kind = 'pageShare' AND root_id IS NULL AND comment_id IS NULL AND share_recipient_id IS NOT NULL
      AND share_recipient_id = recipient_id AND share_actor_id IS NOT NULL AND share_actor_name IS NOT NULL
      AND access_request_id IS NULL)
    OR (kind = 'pageAccessRequest' AND root_id IS NULL AND comment_id IS NULL AND access_request_id IS NOT NULL
      AND share_recipient_id IS NULL AND share_actor_id IS NULL AND share_actor_name IS NULL AND share_message IS NULL)
    OR (kind NOT IN ('pageShare', 'pageAccessRequest') AND root_id IS NOT NULL AND comment_id IS NOT NULL
      AND share_recipient_id IS NULL AND share_actor_id IS NULL AND share_actor_name IS NULL AND share_message IS NULL
      AND access_request_id IS NULL)
  ),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, root_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, comment_id, reaction_emoji, reaction_user_id)
    REFERENCES comment_reactions (page_id, comment_id, emoji, user_id) ON DELETE CASCADE,
  FOREIGN KEY (page_id, share_recipient_id) REFERENCES page_permissions (page_id, user_id) ON DELETE CASCADE
);

INSERT INTO comment_inbox_with_access_requests (
  rowid, id, recipient_id, workspace_id, page_id, root_id, comment_id, kind,
  reaction_emoji, reaction_user_id, share_recipient_id, share_actor_id, share_actor_name, share_message,
  created_at, read_at, archived_at
)
SELECT rowid, id, recipient_id, workspace_id, page_id, root_id, comment_id, kind,
  reaction_emoji, reaction_user_id, share_recipient_id, share_actor_id, share_actor_name, share_message,
  created_at, read_at, archived_at
FROM comment_inbox;

DROP TABLE comment_inbox;
ALTER TABLE comment_inbox_with_access_requests RENAME TO comment_inbox;

CREATE UNIQUE INDEX idx_comment_inbox_delivery ON comment_inbox (recipient_id, page_id, comment_id)
  WHERE kind <> 'reaction';
CREATE UNIQUE INDEX idx_comment_inbox_reaction ON comment_inbox (page_id, comment_id, reaction_emoji, reaction_user_id);
CREATE UNIQUE INDEX idx_comment_inbox_grant ON comment_inbox (page_id, share_recipient_id);
CREATE UNIQUE INDEX idx_comment_inbox_access_request ON comment_inbox (access_request_id);
CREATE INDEX idx_comment_inbox_feed ON comment_inbox (recipient_id, workspace_id, created_at DESC, id DESC);
CREATE INDEX idx_comment_inbox_unread ON comment_inbox (recipient_id, workspace_id)
  WHERE read_at IS NULL AND archived_at IS NULL;
CREATE INDEX idx_comment_inbox_message ON comment_inbox (page_id, comment_id);
CREATE INDEX idx_comment_inbox_thread ON comment_inbox (page_id, root_id);
