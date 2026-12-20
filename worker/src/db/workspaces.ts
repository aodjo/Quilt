import { nanoid } from 'nanoid';
import type { Workspace } from '../types';

export async function workspaceRole(
  db: D1Database,
  workspaceId: string,
  userId: string,
): Promise<'owner' | 'member' | null> {
  const row = await db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?')
    .bind(workspaceId, userId)
    .first<{ role: 'owner' | 'member' }>();
  return row?.role ?? null;
}

export async function listWorkspaces(db: D1Database, userId: string): Promise<Workspace[]> {
  const { results } = await db
    .prepare(
      `SELECT w.id,w.name,w.owner_id AS ownerId,w.created_at AS createdAt,w.updated_at AS updatedAt,m.role,
    (SELECT COUNT(*) FROM workspace_members all_members WHERE all_members.workspace_id=w.id) AS memberCount,
    (SELECT id FROM teams WHERE workspace_id=w.id AND is_default=1) AS defaultTeamId
    FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id WHERE m.user_id=? ORDER BY (w.id='w_user_'||?) DESC,w.created_at,w.id`,
    )
    .bind(userId, userId)
    .all<Workspace>();
  const guests = await db
    .prepare(
      `SELECT w.id,w.name,w.owner_id AS ownerId,w.created_at AS createdAt,w.updated_at AS updatedAt,'guest' AS role,NULL AS defaultTeamId
    FROM workspaces w WHERE EXISTS(SELECT 1 FROM page_permissions g JOIN pages_meta p ON p.id=g.page_id WHERE g.user_id=? AND p.workspace_id=w.id)
    AND NOT EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=?) ORDER BY w.created_at,w.id`,
    )
    .bind(userId, userId)
    .all<Workspace>();
  results.push(...guests.results);
  return results;
}

export async function createWorkspace(
  db: D1Database,
  userId: string,
  name: string,
): Promise<Workspace> {
  const id = `w_${nanoid(16)}`,
    teamId = `wt_${nanoid(16)}`,
    now = Date.now();
  await db.batch([
    db
      .prepare('INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES (?,?,?,?,?)')
      .bind(id, name, userId, now, now),
    db
      .prepare(
        "INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES (?,?,'owner',?)",
      )
      .bind(id, userId, now),
    db
      .prepare(
        "INSERT INTO teams(id,name,owner_id,created_at,updated_at,workspace_id,is_default) VALUES (?,'General',?,?,?,?,1)",
      )
      .bind(teamId, userId, now, now, id),
    db
      .prepare('INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,?,?)')
      .bind(teamId, userId, now),
  ]);
  return {
    id,
    name,
    ownerId: userId,
    role: 'owner',
    defaultTeamId: teamId,
    memberCount: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/** Compatibility for API callers that predate explicit workspace selection. */
export async function defaultWorkspace(db: D1Database, userId: string): Promise<Workspace> {
  const existing = await listWorkspaces(db, userId);
  if (existing.length) return existing.find((w) => w.ownerId === userId) ?? existing[0]!;
  const user = await db
    .prepare('SELECT username FROM users WHERE id=?')
    .bind(userId)
    .first<{ username: string }>();
  const workspace = await createWorkspace(db, userId, user?.username ?? 'Workspace');
  await db
    .prepare(
      "UPDATE pages_meta SET workspace_id=? WHERE scope='personal' AND owner_id=? AND workspace_id IS NULL",
    )
    .bind(workspace.id, userId)
    .run();
  return workspace;
}
