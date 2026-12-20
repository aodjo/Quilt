ALTER TABLE workspaces ADD COLUMN page_analytics_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (typeof(page_analytics_enabled) = 'integer' AND page_analytics_enabled IN (0, 1));
