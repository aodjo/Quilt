ALTER TABLE database_button_runs ADD COLUMN confirmation_json TEXT
  CHECK (confirmation_json IS NULL OR (json_valid(confirmation_json) AND json_type(confirmation_json) = 'object'));
