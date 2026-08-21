-- Quilt initial D1 schema.
--
-- Ported verbatim from the SQLite deployment: the relational shape and every
-- index carried over unchanged. What is NOT carried over is the access layer —
-- the old code read and rewrote whole tables per mutation, which D1's
-- per-invocation query limit makes impossible. See worker/src/db/.
--
-- Applied with: npx wrangler d1 migrations apply quilt

PRAGMA foreign_keys = ON;

CREATE TABLE "ai_provider_keys" (
  provider TEXT PRIMARY KEY,
  api_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE app_config (
  config_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE "comment_reactions" (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id, emoji, user_id),
  FOREIGN KEY(page_id, comment_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE
);

CREATE TABLE "comments" (
  page_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  text TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  parent_id TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(page_id, comment_id),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id, parent_id) REFERENCES comments(page_id, comment_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE "favorites" (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, page_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE "invites" (
  id TEXT PRIMARY KEY,
  team_id TEXT,
  username TEXT NOT NULL,
  invited_by TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(invited_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE "page_content" (
  page_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE "page_history" (
  page_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(page_id, filename),
  FOREIGN KEY(page_id) REFERENCES pages_meta(id) ON DELETE CASCADE
);

CREATE TABLE "pages_meta" (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL,
  icon TEXT DEFAULT '',
  cover TEXT DEFAULT '',
  scope TEXT,
  owner_id TEXT,
  team_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(parent_id) REFERENCES pages_meta(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE TABLE sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE "team_members" (
  team_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(team_id, user_id),
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE "teams" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE "trash_content" (
  trash_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  FOREIGN KEY(trash_id) REFERENCES trash_meta(trash_id) ON DELETE CASCADE
);

CREATE TABLE "trash_meta" (
  trash_id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  page_meta_json TEXT NOT NULL,
  deleted_at INTEGER NOT NULL
, comments_json TEXT NOT NULL DEFAULT '[]', reactions_json TEXT NOT NULL DEFAULT '[]', favorites_json TEXT NOT NULL DEFAULT '[]', history_json TEXT NOT NULL DEFAULT '[]');

-- password_hash is nullable because an SSO-only account has no password.
-- email/email_verified/google_sub exist for Google sign-in: google_sub is the
-- stable Google account id and is what a returning SSO user is matched on.
-- Email is only ever used to LINK to an existing account, and only when Google
-- reports it verified -- matching on an unverified email is an account
-- takeover vector.
CREATE TABLE "users" (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  name TEXT DEFAULT '',
  profile_image TEXT DEFAULT '',
  email TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  google_sub TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_comments_page_id ON comments(page_id);

CREATE INDEX idx_comments_parent_id ON comments(parent_id);

CREATE INDEX idx_favorites_page_id ON favorites(page_id);

CREATE INDEX idx_invites_team_id ON invites(team_id);

CREATE INDEX idx_invites_username ON invites(username);

CREATE INDEX idx_pages_meta_owner_id ON pages_meta(owner_id);

CREATE INDEX idx_pages_meta_parent_id ON pages_meta(parent_id);

CREATE INDEX idx_pages_meta_team_id ON pages_meta(team_id);

CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);

CREATE INDEX idx_team_members_user_id ON team_members(user_id);

CREATE INDEX idx_teams_owner_id ON teams(owner_id);

CREATE INDEX idx_trash_meta_page_id ON trash_meta(page_id);

CREATE INDEX idx_users_username ON users(username);

CREATE UNIQUE INDEX idx_users_username_unique ON users(LOWER(username));


-- ── Google SSO ──

-- One Google account maps to at most one Quilt user.
CREATE UNIQUE INDEX idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;

-- Email is unique per account so linking cannot fan out to several users.
CREATE UNIQUE INDEX idx_users_email ON users(LOWER(email)) WHERE email IS NOT NULL;

-- Short-lived OAuth authorization requests (state + PKCE verifier).
-- Rows are consumed on callback and swept by expires_at; a state may be used
-- exactly once, which is what makes replay of a captured callback URL useless.
CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  redirect_path TEXT NOT NULL DEFAULT '/',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_states_expires_at ON oauth_states(expires_at);

-- ── Login throttling ──

-- The Workers rate limiting binding only supports 10s/60s windows and counts
-- per colo, which is too coarse for credential stuffing. This table gives an
-- exact, global, configurable window instead.
CREATE TABLE login_attempts (
  attempt_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_login_attempts_window_start ON login_attempts(window_start);
