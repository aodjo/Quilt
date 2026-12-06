CREATE TABLE database_form_property_history (
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  page_created_at INTEGER NOT NULL,
  property_id TEXT NOT NULL,
  property_type TEXT NOT NULL,
  part INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (page_id, page_created_at, property_id, property_type, part)
);

CREATE TRIGGER purge_form_question_history AFTER DELETE ON database_deleted_properties
WHEN NOT EXISTS (
  SELECT 1 FROM page_content content, json_each(content.content, '$.schema.properties') property
  WHERE content.page_id=OLD.page_id AND content.type='database' AND property.value ->> '$.id'=OLD.property_id
)
BEGIN
  DELETE FROM database_form_property_history
  WHERE page_id=OLD.page_id AND page_created_at=OLD.page_created_at AND property_id=OLD.property_id;
END;
