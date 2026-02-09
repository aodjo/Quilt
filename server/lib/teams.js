/**
 * Teams Library - Team and invitation management.
 *
 * Handles team CRUD operations, member management,
 * and invitation workflow for collaborative workspaces.
 */
const fs = require('fs');
const path = require('path');
const { nanoid } = require('nanoid');

/** Path to teams metadata JSON file. */
const TEAMS_FILE = path.join(__dirname, '../data/teams.json');

/** Path to invitations JSON file. */
const INVITES_FILE = path.join(__dirname, '../data/invites.json');

/** Reads all teams from storage. */
function readTeams() {
  try { return JSON.parse(fs.readFileSync(TEAMS_FILE, 'utf-8')); }
  catch { return {}; }
}

/** Writes teams data to storage. */
function writeTeams(data) {
  fs.writeFileSync(TEAMS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/** Reads all invitations from storage. */
function readInvites() {
  try { return JSON.parse(fs.readFileSync(INVITES_FILE, 'utf-8')); }
  catch { return {}; }
}

/** Writes invitations data to storage. */
function writeInvites(data) {
  fs.writeFileSync(INVITES_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Creates a new team.
 *
 * @param {string} name - Team name
 * @param {string} ownerId - User ID of team owner
 * @returns {Object} Created team metadata
 */
function createTeam(name, ownerId) {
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
 * @returns {Object|null} Team metadata or null
 */
function getTeam(teamId) {
  const teams = readTeams();
  return teams[teamId] || null;
}

/**
 * Gets all teams a user belongs to.
 *
 * @param {string} userId - User ID
 * @returns {Array} Array of team metadata
 */
function getUserTeams(userId) {
  const teams = readTeams();
  return Object.values(teams).filter(t => t.members.includes(userId));
}

/**
 * Updates team metadata.
 *
 * @param {string} teamId - Team ID
 * @param {Object} fields - Fields to update
 * @returns {Object|null} Updated team or null
 */
function updateTeam(teamId, fields) {
  const teams = readTeams();
  if (!teams[teamId]) return null;
  if (fields.name !== undefined) teams[teamId].name = fields.name;
  teams[teamId].updatedAt = Date.now();
  writeTeams(teams);
  return teams[teamId];
}

function deleteTeam(teamId) {
  const teams = readTeams();
  if (!teams[teamId]) return false;
  delete teams[teamId];
  writeTeams(teams);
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
}

function removeMember(teamId, userId) {
  const teams = readTeams();
  const team = teams[teamId];
  if (!team) return null;
  team.members = team.members.filter(m => m !== userId);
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
 * @returns {Object} Created or existing invitation
 */
function createInvite(teamId, username, invitedBy) {
  const invites = readInvites();
  // Check for existing pending invite
  const existing = Object.values(invites).find(
    inv => inv.teamId === teamId && inv.username.toLowerCase() === username.toLowerCase() && inv.status === 'pending'
  );
  if (existing) return existing;

  const id = `inv_${nanoid(12)}`;
  invites[id] = { id, teamId, username: username.toLowerCase(), invitedBy, status: 'pending', createdAt: Date.now() };
  writeInvites(invites);
  return invites[id];
}

/**
 * Gets pending invitations for a user.
 *
 * @param {string} username - Username to check
 * @returns {Array} Pending invitations with team names
 */
function getUserInvites(username) {
  const invites = readInvites();
  const teams = readTeams();
  return Object.values(invites)
    .filter(inv => inv.username.toLowerCase() === username.toLowerCase() && inv.status === 'pending')
    .map(inv => ({
      ...inv,
      teamName: teams[inv.teamId]?.name || '(삭제된 팀)',
    }));
}

/**
 * Accepts an invitation and adds user to team.
 *
 * @param {string} inviteId - Invitation ID
 * @param {string} userId - User ID accepting the invite
 * @returns {Object|null} Team metadata or null
 */
function acceptInvite(inviteId, userId) {
  const invites = readInvites();
  const inv = invites[inviteId];
  if (!inv || inv.status !== 'pending') return null;

  inv.status = 'accepted';
  writeInvites(invites);

  const teams = readTeams();
  if (teams[inv.teamId] && !teams[inv.teamId].members.includes(userId)) {
    teams[inv.teamId].members.push(userId);
    teams[inv.teamId].updatedAt = Date.now();
    writeTeams(teams);
  }
  return teams[inv.teamId] || null;
}

function declineInvite(inviteId) {
  const invites = readInvites();
  const inv = invites[inviteId];
  if (!inv || inv.status !== 'pending') return false;
  inv.status = 'declined';
  writeInvites(invites);
  return true;
}

module.exports = {
  readTeams, writeTeams,
  createTeam, getTeam, getUserTeams, updateTeam, deleteTeam, removeMember,
  createInvite, getUserInvites, acceptInvite, declineInvite,
};
