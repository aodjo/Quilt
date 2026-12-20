import type { Namespace, PageRecord, TeamRecord, InviteRecord } from '../domain';
/**
 * Teams Library - Team and invitation management.
 *
 * Handles team CRUD operations, member management,
 * and invitation workflow for collaborative workspaces.
 */
const { nanoid } = require('nanoid');
const { readNamespace, writeNamespace, runInTransaction } =
  require('./db.ts') as import('./db.ts').Module;

/** Reads all teams from storage. */
function readTeams(): Namespace<TeamRecord> {
  return readNamespace('teams', {});
}

/** Writes teams data to storage. */
function writeTeams(data) {
  writeNamespace('teams', data);
}

/** Reads all invitations from storage. */
function readInvites(): Namespace<InviteRecord> {
  return readNamespace('invites', {});
}

/** Writes invitations data to storage. */
function writeInvites(data) {
  writeNamespace('invites', data);
}

/**
 * Creates a new team.
 *
 * @param {string} name - Team name
 * @param {string} ownerId - User ID of team owner
 * @return {Object} Created team metadata
 */
function createTeam(name: string, ownerId: string): Record<string, any> {
  const teams = readTeams();
  const id = `t_${nanoid(12)}`;
  const now = Date.now();
  teams[id] = { id, name, ownerId, members: [ownerId], createdAt: now, updatedAt: now };
  writeTeams(teams);
  return teams[id];
}

/**
 * Gets a team by ID.
 *
 * @param {string} teamId - Team ID
 * @return {Object|null} Team metadata or null
 */
function getTeam(teamId: string): Record<string, any> {
  const teams = readTeams();
  return teams[teamId] || null;
}

/**
 * Gets all teams a user belongs to.
 *
 * @param {string} userId - User ID
 * @return {Array} Array of team metadata
 */
function getUserTeams(userId: string): any[] {
  const teams = readTeams();
  return Object.values(teams).filter((t) => t.members.includes(userId));
}

/**
 * Updates team metadata.
 *
 * @param {string} teamId - Team ID
 * @param {Object} fields - Fields to update
 * @return {Object|null} Updated team or null
 */
function updateTeam(teamId: string, fields: any): Record<string, any> {
  const teams = readTeams();
  if (!teams[teamId]) return null;
  if (fields.name !== undefined) teams[teamId].name = fields.name;
  teams[teamId].updatedAt = Date.now();
  writeTeams(teams);
  return teams[teamId];
}

/**
 * Deletes a team after moving all of its pages to trash.
 *
 * pages_meta.team_id cascades on team deletion, which would hard-delete every
 * team page along with its content, comments and history. Routing the pages
 * through the normal soft-delete path first leaves the cascade with nothing to
 * destroy and keeps the pages recoverable from trash.
 *
 * @param {string} teamId - Team ID
 * @return {boolean} True when the team existed and was deleted
 */
function deleteTeam(teamId: string) {
  const teams = readTeams();
  if (!teams[teamId]) return false;

  // Lazy require: pages and teams are mutual neighbours in the data layer and
  // a top-level require here would risk a load-order cycle.
  const pages = require('./pages.ts') as import('./pages.ts').Module;

  return runInTransaction(() => {
    const allPages: Namespace<PageRecord> = pages.readPages();
    for (const page of Object.values(allPages)) {
      if (page.teamId !== teamId) continue;
      pages.deletePage(page.id);
    }

    const currentTeams = readTeams();
    delete currentTeams[teamId];
    writeTeams(currentTeams);

    // Clean up invites for this team
    const invites = readInvites();
    let changed = false;
    for (const [id, inv] of Object.entries(invites)) {
      if (inv.teamId === teamId) {
        delete invites[id];
        changed = true;
      }
    }
    if (changed) writeInvites(invites);
    return true;
  });
}

function removeMember(teamId, userId) {
  const teams = readTeams();
  const team = teams[teamId];
  if (!team) return null;
  team.members = team.members.filter((m) => m !== userId);
  team.updatedAt = Date.now();
  writeTeams(teams);
  return team;
}

// ── Invites ──

/**
 * Creates an invitation to join a team.
 *
 * Returns existing pending invite if one exists for same team/user.
 *
 * @param {string} teamId - Team ID to invite to
 * @param {string} username - Username to invite
 * @param {string} invitedBy - User ID of inviter
 * @return {Object} Created or existing invitation
 */
function createInvite(teamId: string, username: string, invitedBy: string): Record<string, any> {
  const invites = readInvites();
  // Check for existing pending invite
  const existing = Object.values(invites).find(
    (inv) =>
      inv.teamId === teamId &&
      inv.username.toLowerCase() === username.toLowerCase() &&
      inv.status === 'pending',
  );
  if (existing) return existing;

  const id = `inv_${nanoid(12)}`;
  invites[id] = {
    id,
    teamId,
    username: username.toLowerCase(),
    invitedBy,
    status: 'pending',
    createdAt: Date.now(),
  };
  writeInvites(invites);
  return invites[id];
}

/**
 * Gets pending invitations for a user.
 *
 * @param {string} username - Username to check
 * @return {Array} Pending invitations with team names
 */
function getUserInvites(username: string): any[] {
  const invites = readInvites();
  const teams = readTeams();
  return Object.values(invites)
    .filter(
      (inv) => inv.username.toLowerCase() === username.toLowerCase() && inv.status === 'pending',
    )
    .map((inv) => ({
      ...inv,
      teamName: teams[inv.teamId]?.name || '(삭제된 팀)',
    }));
}

/**
 * Returns true when an invitation was addressed to the calling user.
 *
 * Knowing an invite ID must not be enough to join a team, so the invited
 * username is compared case-insensitively against the caller's own username.
 *
 * @param {Object} invite - Invitation record
 * @param {string} callerUsername - Username of the user making the request
 * @return {boolean}
 */
function isInviteRecipient(invite: any, callerUsername: string) {
  if (typeof callerUsername !== 'string' || !callerUsername) return false;
  if (!invite || typeof invite.username !== 'string' || !invite.username) return false;
  return invite.username.toLowerCase() === callerUsername.toLowerCase();
}

/**
 * Accepts an invitation and adds user to team.
 *
 * @param {string} inviteId - Invitation ID
 * @param {string} userId - User ID accepting the invite
 * @param {string} callerUsername - Username of the user accepting the invite
 * @return {Object|null} Team metadata or null
 */
function acceptInvite(
  inviteId: string,
  userId: string,
  callerUsername: string,
): Record<string, any> {
  const invites = readInvites();
  const inv = invites[inviteId];
  if (!inv || inv.status !== 'pending') return null;
  if (!isInviteRecipient(inv, callerUsername)) return null;

  return runInTransaction(() => {
    inv.status = 'accepted';
    writeInvites(invites);

    const teams = readTeams();
    if (teams[inv.teamId] && !teams[inv.teamId].members.includes(userId)) {
      teams[inv.teamId].members.push(userId);
      teams[inv.teamId].updatedAt = Date.now();
      writeTeams(teams);
    }
    return teams[inv.teamId] || null;
  });
}

/**
 * Declines an invitation.
 *
 * @param {string} inviteId - Invitation ID
 * @param {string} callerUsername - Username of the user declining the invite
 * @return {boolean} True when the invitation was declined
 */
function declineInvite(inviteId: string, callerUsername: string) {
  const invites = readInvites();
  const inv = invites[inviteId];
  if (!inv || inv.status !== 'pending') return false;
  if (!isInviteRecipient(inv, callerUsername)) return false;
  inv.status = 'declined';
  writeInvites(invites);
  return true;
}

const publicApi = {
  readTeams,
  writeTeams,
  createTeam,
  getTeam,
  getUserTeams,
  updateTeam,
  deleteTeam,
  removeMember,
  createInvite,
  getUserInvites,
  acceptInvite,
  declineInvite,
};
module.exports = publicApi;
export type Module = typeof publicApi;
