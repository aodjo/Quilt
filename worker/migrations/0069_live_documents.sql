-- Yjs updates can exceed D1's per-row limit. Parts are replaced in the
-- same transaction as the document text, under a single per-page writer.
CREATE TABLE live_document_state (
  page_id TEXT NOT NULL REFERENCES page_content(page_id) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  payload BLOB NOT NULL,
  PRIMARY KEY (page_id, part)
) WITHOUT ROWID;

CREATE TRIGGER retire_live_document AFTER UPDATE OF type ON page_content
WHEN NEW.type <> 'doc' BEGIN
  DELETE FROM live_document_state WHERE page_id = NEW.page_id;
END;
