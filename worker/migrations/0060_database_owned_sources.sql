-- Keep ownership while either page is in Trash, just like its saved views.
CREATE TABLE database_owned_sources (
  source_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL CHECK (host_id <> source_id)
);

CREATE INDEX database_owned_sources_host ON database_owned_sources(host_id);
