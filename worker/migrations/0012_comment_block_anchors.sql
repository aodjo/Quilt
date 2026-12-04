ALTER TABLE comments ADD COLUMN block_id TEXT CHECK (block_id IS NULL OR parent_id IS NULL);
