ALTER TABLE comments ADD COLUMN text_anchor_json TEXT CHECK (
  text_anchor_json IS NULL OR (parent_id IS NULL AND block_id IS NOT NULL AND json_valid(text_anchor_json))
);
