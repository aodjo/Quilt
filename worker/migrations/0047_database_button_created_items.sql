ALTER TABLE database_button_runs ADD COLUMN created_items_json TEXT
  CHECK (created_items_json IS NULL OR (json_valid(created_items_json) AND json_type(created_items_json) = 'object'));
