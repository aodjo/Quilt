-- Row titles are authoritative child-page metadata, not a stale JSON copy.
CREATE TRIGGER database_row_title_search AFTER UPDATE OF title ON pages_meta
WHEN NEW.parent_id IS NOT NULL AND OLD.title IS NOT NEW.title BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1
    WHERE page_id=NEW.parent_id AND EXISTS(SELECT 1 FROM pages_meta p WHERE p.id=NEW.parent_id AND p.type='database');
END;

CREATE TRIGGER database_row_insert_search AFTER INSERT ON pages_meta
WHEN NEW.parent_id IS NOT NULL BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1
    WHERE page_id=NEW.parent_id AND EXISTS(SELECT 1 FROM pages_meta p WHERE p.id=NEW.parent_id AND p.type='database');
END;
