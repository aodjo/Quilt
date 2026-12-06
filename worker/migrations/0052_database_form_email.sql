CREATE TABLE database_form_email_subscriptions (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  database_created_at INTEGER NOT NULL,
  view_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(database_id,database_created_at,view_id,user_id)
);

CREATE TABLE database_form_email_outbox (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES database_form_email_subscriptions(id) ON DELETE CASCADE,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL
);

CREATE INDEX database_form_email_outbox_due ON database_form_email_outbox(next_attempt_at,created_at);
CREATE INDEX database_form_email_outbox_by_subscription ON database_form_email_outbox(subscription_id);

CREATE TRIGGER database_form_email_remove_deleted_views
AFTER UPDATE OF content,type ON page_content
WHEN EXISTS(SELECT 1 FROM database_form_email_subscriptions WHERE database_id=NEW.page_id)
BEGIN
  DELETE FROM database_form_email_subscriptions
    WHERE database_id=NEW.page_id AND NOT EXISTS (
      SELECT 1 FROM json_each(
        CASE WHEN NEW.type='database' AND json_valid(NEW.content) THEN NEW.content ELSE '{}' END,
        '$.views'
      ) WHERE value ->> 'id'=database_form_email_subscriptions.view_id AND value ->> 'type'='form'
    );
END;

CREATE TRIGGER database_form_email_remove_deleted_content
AFTER DELETE ON page_content
WHEN OLD.type='database'
BEGIN
  DELETE FROM database_form_email_subscriptions WHERE database_id=OLD.page_id;
END;
