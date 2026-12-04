ALTER TABLE workspaces ADD COLUMN trash_retention_days INTEGER NOT NULL DEFAULT 30
  CHECK (typeof(trash_retention_days) = 'integer' AND trash_retention_days BETWEEN 1 AND 3650);
ALTER TABLE workspaces ADD COLUMN deleted_retention_days INTEGER NOT NULL DEFAULT 30
  CHECK (typeof(deleted_retention_days) = 'integer' AND deleted_retention_days BETWEEN 1 AND 3650);

ALTER TABLE trash_meta ADD COLUMN retention_workspace_id TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(page_meta_json) THEN json_extract(page_meta_json,'$.workspaceId') END
) VIRTUAL;
ALTER TABLE trash_meta ADD COLUMN retention_anchor_at INTEGER;
ALTER TABLE trash_meta ADD COLUMN trash_purges_at INTEGER;
ALTER TABLE trash_meta ADD COLUMN recover_until INTEGER
  GENERATED ALWAYS AS (COALESCE(trash_purges_at, visible_until + 2592000000)) VIRTUAL;

-- Keep the start of the grace window from migration 0030, even if its
-- deadline is later recalculated under a custom workspace policy.
UPDATE trash_meta SET retention_anchor_at = trash_expires_at - 2592000000
WHERE trash_expires_at IS NOT NULL;

CREATE INDEX idx_trash_meta_recover_until ON trash_meta(recover_until, trash_id);
CREATE INDEX idx_trash_meta_retention_workspace ON trash_meta(retention_workspace_id, recover_until);

CREATE TRIGGER apply_workspace_trash_retention_on_insert AFTER INSERT ON trash_meta
WHEN EXISTS (
  SELECT 1 FROM workspaces WHERE id = NEW.retention_workspace_id
    AND (trash_retention_days <> 30 OR deleted_retention_days <> 30)
)
BEGIN
  UPDATE trash_meta SET (trash_expires_at, trash_purges_at) = (
    SELECT COALESCE(NEW.trash_expires_at, NEW.deleted_at + w.trash_retention_days * 86400000),
      COALESCE(NEW.trash_purges_at, COALESCE(NEW.trash_expires_at, NEW.deleted_at + w.trash_retention_days * 86400000)
        + w.deleted_retention_days * 86400000)
    FROM workspaces w WHERE w.id = NEW.retention_workspace_id
  ) WHERE trash_id = NEW.trash_id;
END;

-- SQLite's 'now' is stable for every use during a statement, including its
-- triggers. A visible item shortened below its current age enters Deleted now.
-- An item already in Deleted keeps that transition time, and a recovery window
-- that already closed stays closed even when the sweep has not run yet.
CREATE TRIGGER update_workspace_trash_deadlines
AFTER UPDATE OF trash_retention_days, deleted_retention_days ON workspaces
WHEN OLD.trash_retention_days <> NEW.trash_retention_days OR OLD.deleted_retention_days <> NEW.deleted_retention_days
BEGIN
  UPDATE trash_meta SET
    trash_expires_at = CASE
      WHEN visible_until <= clock.now OR OLD.trash_retention_days = NEW.trash_retention_days THEN visible_until
      ELSE MAX(clock.now, COALESCE(retention_anchor_at, deleted_at) + NEW.trash_retention_days * 86400000) END,
    trash_purges_at = (CASE
      WHEN visible_until <= clock.now OR OLD.trash_retention_days = NEW.trash_retention_days THEN visible_until
      ELSE MAX(clock.now, COALESCE(retention_anchor_at, deleted_at) + NEW.trash_retention_days * 86400000) END)
      + NEW.deleted_retention_days * 86400000
  FROM (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000
    + CAST(substr(strftime('%f','now'),4,3) AS INTEGER) AS now) clock
  WHERE retention_workspace_id = NEW.id
    AND recover_until > clock.now
    AND (OLD.deleted_retention_days <> NEW.deleted_retention_days OR visible_until > clock.now);
END;
