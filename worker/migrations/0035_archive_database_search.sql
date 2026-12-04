-- Database search indexes include visible row values. A row's archive marker
-- changes what is visible without editing the database body or row document.
CREATE TRIGGER database_row_archived_search AFTER INSERT ON page_archives BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1 WHERE page_id=(
    SELECT parent.id FROM pages_meta child JOIN pages_meta parent ON parent.id=child.parent_id
      AND parent.type='database' AND parent.workspace_id IS child.workspace_id
    WHERE child.id=NEW.page_id AND child.created_at=NEW.page_created_at
  );
END;

CREATE TRIGGER database_row_unarchived_search AFTER DELETE ON page_archives BEGIN
  UPDATE page_search_text SET content='', normalized='', dirty=1 WHERE page_id=(
    SELECT parent.id FROM pages_meta child JOIN pages_meta parent ON parent.id=child.parent_id
      AND parent.type='database' AND parent.workspace_id IS child.workspace_id
    WHERE child.id=OLD.page_id AND child.created_at=OLD.page_created_at
  );
END;
