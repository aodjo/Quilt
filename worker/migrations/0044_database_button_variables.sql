ALTER TABLE database_button_runs ADD COLUMN variables_json TEXT
  CHECK (variables_json IS NULL OR (json_valid(variables_json) AND json_type(variables_json) = 'object'));

ALTER TABLE comment_inbox ADD COLUMN button_dependencies TEXT
  CHECK (button_dependencies IS NULL OR (
    kind = 'buttonNotification' AND json_valid(button_dependencies) AND json_type(button_dependencies) = 'array'
  ));
