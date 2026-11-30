/**
 * Team, membership and invite accessors.
 *
 * A team's member list lives in team_members, so it is read with the team in
 * one batch instead of the old "load every team and every membership in the
 * workspace" pass. Adding or removing a member is one row, not a rewrite of
 * every membership row of every team.
 */
import type { Invite, Team } from '../types';
import { buildAssignments, toInt } from './util';

/** Raw teams row as D1 returns it. */
interface TeamRow {
  id: string;
  name: string;
  owner_id: string | null;
  created_at: number;
  updated_at: number;
  workspace_id: string | null;
  is_default: number;
}

/** A teams row joined with one membership row. */
interface TeamMemberJoinRow extends TeamRow {
  member_id: string;
}

/** Raw invites row as D1 returns it. */
interface InviteRow {
  id: string;
  team_id: string | null;
  username: string;
  invited_by: string | null;
  status: string;
  created_at: number;
}

/** SELECT list shared by every teams read. */
const TEAM_COLUMNS = `
  id,
  name,
  owner_id,
  created_at,
  updated_at,
  workspace_id,
  is_default
`;

/** SELECT list shared by every invites read. */
const INVITE_COLUMNS = `
  id,
  team_id,
  username,
  invited_by,
  status,
  created_at
`;

/** Patch key to column name for team updates. */
const TEAM_COLUMNS_BY_FIELD: Record<'name' | 'ownerId' | 'updatedAt', string> = {
  name: 'name',
  ownerId: 'owner_id',
  updatedAt: 'updated_at',
};

/**
 * Maps one teams row to the application shape.
 *
 * @param row Raw D1 row.
 * @param members Member ids in join order.
 * @return Domain team.
 */
export function rowToTeam(row: TeamRow, members: string[] = []): Team {
  return {
    id: row.id,
    name: row.name,
    ownerId: row.owner_id ?? null,
    members,
    createdAt: toInt(row.created_at, 0),
    updatedAt: toInt(row.updated_at, 0),
    workspaceId: row.workspace_id ?? null,
    isDefault: row.is_default === 1,
  };
}

/**
 * Maps one invites row to the application shape.
 *
 * @param row Raw D1 row.
 * @return Domain invite.
 */
export function rowToInvite(row: InviteRow): Invite {
  const status = row.status === 'accepted' || row.status === 'declined' ? row.status : 'pending';
  return {
    id: row.id,
    teamId: row.team_id ?? null,
    username: row.username,
    invitedBy: row.invited_by ?? null,
    status,
    createdAt: toInt(row.created_at, 0),
  };
}

/**
 * Reads one team with its member list.
 *
 * @param db D1 binding.
 * @param teamId Team id.
 * @return The team, or null.
 */
export async function getTeam(db: D1Database, teamId: string): Promise<Team | null> {
  if (!teamId) return null;
  const [teamResult, memberResult] = await db.batch([
    db.prepare(`SELECT ${TEAM_COLUMNS} FROM teams WHERE id = ?`).bind(teamId),
    db
      .prepare(
        `
        SELECT user_id
        FROM team_members
        WHERE team_id = ?
        ORDER BY position ASC, joined_at ASC
      `,
      )
      .bind(teamId),
  ]);

  const row = ((teamResult?.results ?? []) as TeamRow[])[0];
  if (!row) return null;

  const members = ((memberResult?.results ?? []) as Array<{ user_id: string }>).map(
    (m) => m.user_id,
  );
  return rowToTeam(row, members);
}

/**
 * Lists every team a user belongs to, with full member lists.
 *
 * One statement: the membership index picks the user's teams, the join brings
 * back each team's members in order, and the rows are folded in JS.
 *
 * @param db D1 binding.
 * @param userId User id.
 * @return Teams ordered oldest first.
 */
export async function listTeamsForUser(
  db: D1Database,
  userId: string,
  workspaceId?: string,
): Promise<Team[]> {
  const { results } = await db
    .prepare(
      `
      SELECT
        t.id, t.name, t.owner_id, t.created_at, t.updated_at,t.workspace_id,t.is_default,
        m.user_id AS member_id
      FROM teams t
      JOIN team_members m ON m.team_id = t.id
      WHERE t.id IN (SELECT team_id FROM team_members WHERE user_id = ?)
        AND (t.workspace_id IS NULL OR EXISTS(SELECT 1 FROM workspace_members wm WHERE wm.workspace_id=t.workspace_id AND wm.user_id=?))
        AND (? IS NULL OR t.workspace_id=?)
      ORDER BY t.created_at ASC, t.id ASC, m.position ASC, m.joined_at ASC
    `,
    )
    .bind(userId, userId, workspaceId ?? null, workspaceId ?? null)
    .all<TeamMemberJoinRow>();

  const byId = new Map<string, Team>();
  const order: string[] = [];
  for (const row of results) {
    let team = byId.get(row.id);
    if (!team) {
      team = rowToTeam(row);
      byId.set(row.id, team);
      order.push(row.id);
    }
    team.members.push(row.member_id);
  }
  return order.map((id) => byId.get(id)).filter((team): team is Team => !!team);
}

/**
 * Inserts a team and its members in one batch.
 *
 * The owner is added as a member when the caller left them out, mirroring the
 * Express createTeam.
 *
 * @param db D1 binding.
 * @param team Complete team, including its member list.
 * @return Nothing.
 */
export async function insertTeam(db: D1Database, team: Team): Promise<void> {
  const members: string[] = [];
  const seen = new Set<string>();
  if (team.ownerId) {
    members.push(team.ownerId);
    seen.add(team.ownerId);
  }
  for (const member of team.members ?? []) {
    if (!member || seen.has(member)) continue;
    seen.add(member);
    members.push(member);
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        'INSERT INTO teams(id, name, owner_id, created_at, updated_at,workspace_id,is_default) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        team.id,
        team.name,
        team.ownerId ?? null,
        team.createdAt,
        team.updatedAt,
        team.workspaceId ?? null,
        team.isDefault ? 1 : 0,
      ),
  ];

  members.forEach((userId, index) => {
    statements.push(
      db
        .prepare(
          'INSERT INTO team_members(team_id, user_id, position, joined_at) VALUES (?, ?, ?, ?)',
        )
        .bind(team.id, userId, index, team.createdAt),
    );
  });

  await db.batch(statements);
}

/**
 * Updates a team's own columns.
 *
 * `members` is deliberately not accepted here: membership is a table, and
 * changing it goes through addMember/removeMember so one join/leave never
 * rewrites the whole roster.
 *
 * @param db D1 binding.
 * @param teamId Team id.
 * @param fields Partial patch of name/ownerId.
 * @return Nothing.
 */
export async function updateTeam(
  db: D1Database,
  teamId: string,
  fields: Partial<Pick<Team, 'name' | 'ownerId' | 'updatedAt'>>,
): Promise<void> {
  const patch = { ...fields };
  if (patch.updatedAt === undefined) patch.updatedAt = Date.now();

  const { sql, values } = buildAssignments(patch as Record<string, unknown>, TEAM_COLUMNS_BY_FIELD);
  if (!sql) return;

  await db
    .prepare(`UPDATE teams SET ${sql} WHERE id = ?`)
    .bind(...values, teamId)
    .run();
}

/**
 * Deletes one team.
 *
 * DANGEROUS: pages_meta.team_id is ON DELETE CASCADE, so this hard-deletes
 * every page of the team along with its content, comments and history. The
 * caller must move those pages through trashPage() first — that is exactly the
 * data-loss bug the Express deleteTeam was fixed for
 * (see server/lib/teams.js deleteTeam).
 *
 * @param db D1 binding.
 * @param teamId Team id.
 * @return Nothing.
 */
export async function deleteTeam(db: D1Database, teamId: string): Promise<void> {
  await db.prepare('DELETE FROM teams WHERE id = ?').bind(teamId).run();
}

/**
 * Adds one member to a team.
 *
 * Idempotent: re-adding an existing member keeps their position.
 *
 * @param db D1 binding.
 * @param teamId Team id.
 * @param userId User id.
 * @return Nothing.
 */
export async function addMember(db: D1Database, teamId: string, userId: string): Promise<void> {
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `
        INSERT INTO team_members(team_id, user_id, position, joined_at)
        VALUES (
          ?, ?,
          COALESCE((SELECT MAX(position) + 1 FROM team_members WHERE team_id = ?), 0),
          ?
        )
        ON CONFLICT(team_id, user_id) DO NOTHING
      `,
      )
      .bind(teamId, userId, teamId, now),
    db.prepare('UPDATE teams SET updated_at = ? WHERE id = ?').bind(now, teamId),
  ]);
}

/**
 * Removes one member from a team.
 *
 * @param db D1 binding.
 * @param teamId Team id.
 * @param userId User id.
 * @return Nothing.
 */
export async function removeMember(db: D1Database, teamId: string, userId: string): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').bind(teamId, userId),
    db.prepare('UPDATE teams SET updated_at = ? WHERE id = ?').bind(now, teamId),
  ]);
}

// ── Invites ──

/**
 * Reads one invite by id.
 *
 * @param db D1 binding.
 * @param inviteId Invite id.
 * @return The invite, or null.
 */
export async function getInvite(db: D1Database, inviteId: string): Promise<Invite | null> {
  if (!inviteId) return null;
  const row = await db
    .prepare(`SELECT ${INVITE_COLUMNS} FROM invites WHERE id = ?`)
    .bind(inviteId)
    .first<InviteRow>();
  return row ? rowToInvite(row) : null;
}

/**
 * Lists the invites addressed to a username.
 *
 * Usernames are stored lowercased (that is how the Express version wrote them),
 * so the lookup lowercases the argument and rides idx_invites_username.
 *
 * @param db D1 binding.
 * @param username Invited username.
 * @param status Optional status filter, usually 'pending'.
 * @return Invites, oldest first.
 */
export async function listInvitesForUsername(
  db: D1Database,
  username: string,
  status?: Invite['status'],
): Promise<Invite[]> {
  if (!username) return [];
  const lowered = username.toLowerCase();
  const sql = status
    ? `SELECT ${INVITE_COLUMNS} FROM invites WHERE username = ? AND status = ? ORDER BY created_at ASC, id ASC`
    : `SELECT ${INVITE_COLUMNS} FROM invites WHERE username = ? ORDER BY created_at ASC, id ASC`;
  const statement = status ? db.prepare(sql).bind(lowered, status) : db.prepare(sql).bind(lowered);

  const { results } = await statement.all<InviteRow>();
  return results.map(rowToInvite);
}

/**
 * Inserts one invite.
 *
 * The username is stored lowercased so the recipient check stays a plain
 * equality comparison on an indexed column.
 *
 * @param db D1 binding.
 * @param invite Complete invite row.
 * @return Nothing.
 */
export async function insertInvite(db: D1Database, invite: Invite): Promise<void> {
  await db
    .prepare(
      `
      INSERT INTO invites(id, team_id, username, invited_by, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    )
    .bind(
      invite.id,
      invite.teamId ?? null,
      invite.username.toLowerCase(),
      invite.invitedBy ?? null,
      invite.status,
      invite.createdAt,
    )
    .run();
}

/**
 * Sets the status of one invite.
 *
 * @param db D1 binding.
 * @param inviteId Invite id.
 * @param status New status.
 * @return True when the invite existed.
 */
export async function setInviteStatus(
  db: D1Database,
  inviteId: string,
  status: Invite['status'],
): Promise<boolean> {
  const result = await db
    .prepare('UPDATE invites SET status = ? WHERE id = ?')
    .bind(status, inviteId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Deletes one invite.
 *
 * Used when an account is deleted: invites addressed to that username are
 * dropped so a recreated account does not inherit them.
 *
 * @param db D1 binding.
 * @param inviteId Invite id.
 * @return Nothing.
 */
export async function deleteInvite(db: D1Database, inviteId: string): Promise<void> {
  await db.prepare('DELETE FROM invites WHERE id = ?').bind(inviteId).run();
}
