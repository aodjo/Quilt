CREATE TABLE comment_read_receipts (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  reader_id TEXT NOT NULL,
  PRIMARY KEY (page_id, comment_id, reader_id),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE
);

CREATE TABLE comment_unread_threads (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  reader_id TEXT NOT NULL,
  PRIMARY KEY (page_id, comment_id, reader_id),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE
);

CREATE TABLE page_comment_preferences (
  page_id TEXT NOT NULL,
  reader_id TEXT NOT NULL,
  notification_mode TEXT NOT NULL CHECK (notification_mode IN ('replies', 'all')),
  PRIMARY KEY (page_id, reader_id),
  FOREIGN KEY (page_id) REFERENCES pages_meta (id) ON DELETE CASCADE
);
