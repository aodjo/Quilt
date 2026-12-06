ALTER TABLE database_button_runs ADD COLUMN open_target_json TEXT
  CHECK (open_target_json IS NULL OR (json_valid(open_target_json) AND json_type(open_target_json) = 'object'));
