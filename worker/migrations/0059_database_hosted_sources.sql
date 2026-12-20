ALTER TABLE linked_database_views ADD COLUMN host_kind TEXT NOT NULL DEFAULT 'document'
  CHECK (host_kind IN ('document', 'database'));

CREATE INDEX linked_database_views_host_kind ON linked_database_views(page_id, host_kind, source_id);
