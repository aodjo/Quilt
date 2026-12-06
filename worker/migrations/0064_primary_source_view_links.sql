-- The old local view URL remains usable when its data source moves on its own.
ALTER TABLE linked_database_views ADD COLUMN previous_view_id TEXT;
ALTER TABLE linked_database_views ADD COLUMN previous_source_id TEXT;
