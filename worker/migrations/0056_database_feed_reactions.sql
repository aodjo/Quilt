CREATE TABLE database_feed_reactions (
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, emoji, user_id)
);

CREATE INDEX idx_database_feed_reactions_user ON database_feed_reactions(user_id);

CREATE TABLE trash_database_feed_reactions (
  trash_id TEXT NOT NULL REFERENCES trash_meta(trash_id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (trash_id, emoji, user_id)
);

CREATE TRIGGER snapshot_database_feed_reactions AFTER INSERT ON trash_meta
BEGIN
  INSERT INTO trash_database_feed_reactions (trash_id, emoji, user_id, created_at)
  SELECT NEW.trash_id, emoji, user_id, created_at
  FROM database_feed_reactions WHERE page_id = NEW.page_id;
END;
