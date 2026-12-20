ALTER TABLE database_form_sharing
ADD COLUMN workspace_anonymous INTEGER NOT NULL DEFAULT 0 CHECK(workspace_anonymous IN (0, 1));
