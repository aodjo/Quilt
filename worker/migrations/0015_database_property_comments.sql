ALTER TABLE comments ADD COLUMN property_id TEXT CHECK (
  property_id IS NULL OR (parent_id IS NULL AND block_id IS NULL AND text_anchor_json IS NULL)
);

CREATE INDEX idx_comments_open_database_property ON comments (page_id, property_id)
  WHERE property_id IS NOT NULL AND parent_id IS NULL AND resolved = 0;
