CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('owner','member')),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,user_id)
);
CREATE INDEX idx_workspace_members_user ON workspace_members(user_id);
CREATE TABLE workspace_invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined')),
  created_at INTEGER NOT NULL,
  UNIQUE(workspace_id,user_id)
);
CREATE INDEX idx_workspace_invites_user ON workspace_invites(user_id,status);
CREATE TABLE uploaded_assets (
  asset_key TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE public_asset_grants (
  page_id TEXT NOT NULL REFERENCES pages_meta(id) ON DELETE CASCADE,
  asset_key TEXT NOT NULL REFERENCES uploaded_assets(asset_key) ON DELETE CASCADE,
  PRIMARY KEY(page_id,asset_key)
);
ALTER TABLE teams ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE teams ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages_meta ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;
CREATE INDEX idx_pages_workspace ON pages_meta(workspace_id);
CREATE INDEX idx_teams_workspace ON teams(workspace_id);
CREATE UNIQUE INDEX idx_default_workspace_team ON teams(workspace_id) WHERE is_default=1;

-- Preserve every old page, team and ID. Existing personal spaces and teams
-- become separate workspaces with their original access boundaries.
INSERT INTO workspaces(id,name,owner_id,created_at,updated_at)
  SELECT 'w_user_'||id, COALESCE(NULLIF(name,''),username)||'의 워크스페이스',id,created_at,updated_at FROM users;
INSERT INTO workspace_members(workspace_id,user_id,role,joined_at)
  SELECT 'w_user_'||id,id,'owner',created_at FROM users;
INSERT INTO workspaces(id,name,owner_id,created_at,updated_at)
  SELECT 'w_team_'||t.id,t.name,COALESCE(t.owner_id,(SELECT user_id FROM team_members WHERE team_id=t.id ORDER BY joined_at,user_id LIMIT 1)),t.created_at,t.updated_at FROM teams t;
INSERT INTO workspace_members(workspace_id,user_id,role,joined_at)
  SELECT 'w_team_'||m.team_id,m.user_id,CASE WHEN m.user_id=w.owner_id THEN 'owner' ELSE 'member' END,m.joined_at
  FROM team_members m JOIN workspaces w ON w.id='w_team_'||m.team_id;
INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at)
  SELECT id,owner_id,'owner',created_at FROM workspaces WHERE owner_id IS NOT NULL;
UPDATE teams SET workspace_id='w_team_'||id,is_default=1;
UPDATE pages_meta SET workspace_id=CASE
  WHEN scope='personal' AND owner_id IS NOT NULL THEN 'w_user_'||owner_id
  WHEN scope='team' AND team_id IS NOT NULL THEN 'w_team_'||team_id
  ELSE NULL END;
INSERT INTO teams(id,name,owner_id,created_at,updated_at,workspace_id,is_default)
  SELECT 'wt_user_'||id,'General',id,created_at,updated_at,'w_user_'||id,1 FROM users;
INSERT INTO team_members(team_id,user_id,joined_at)
  SELECT 'wt_user_'||id,id,created_at FROM users;
UPDATE trash_meta SET page_meta_json=json_set(page_meta_json,'$.workspaceId',CASE
  WHEN json_extract(page_meta_json,'$.scope')='team' AND EXISTS(SELECT 1 FROM workspaces WHERE id='w_team_'||json_extract(page_meta_json,'$.teamId'))
    THEN 'w_team_'||json_extract(page_meta_json,'$.teamId')
  WHEN EXISTS(SELECT 1 FROM workspaces WHERE id='w_user_'||json_extract(page_meta_json,'$.ownerId'))
    THEN 'w_user_'||json_extract(page_meta_json,'$.ownerId')
  ELSE NULL END) WHERE json_valid(page_meta_json);
