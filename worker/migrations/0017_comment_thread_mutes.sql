CREATE TABLE comment_thread_mutes (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  reader_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (page_id, comment_id, reader_id),
  FOREIGN KEY (page_id, comment_id) REFERENCES comments (page_id, comment_id) ON DELETE CASCADE
);

CREATE INDEX idx_comment_thread_mutes_reader ON comment_thread_mutes (reader_id, page_id);
