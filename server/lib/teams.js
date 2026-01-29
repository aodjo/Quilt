const fs = require('fs');
const path = require('path');
const { nanoid } = require('nanoid');

const TEAMS_FILE = path.join(__dirname, '../data/teams.json');
const INVITES_FILE = path.join(__dirname, '../data/invites.json');

function readTeams() {
  try { return JSON.parse(fs.readFileSync(TEAMS_FILE, 'utf-8')); }
  catch { return {}; }
}
function writeTeams(data) {
  fs.writeFileSync(TEAMS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function readInvites() {
  try { return JSON.parse(fs.readFileSync(INVITES_FILE, 'utf-8')); }
  catch { return {}; }
}
function writeInvites(data) {
  fs.writeFileSync(INVITES_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function createTeam(name, ownerId) {
  const teams = readTeams();
  const id = `t_${nanoid(12)}`;
  const now = Date.now();
  teams[id] = { id, name, ownerId, members: [ownerId], createdAt: now, updatedAt: now };
  writeTeams(teams);
  return teams[id];
}

function getTeam(teamId) {
  const teams = readTeams();
  return teams[teamId] || null;
}

function getUserTeams(userId) {
  const teams = readTeams();
  return Object.values(teams).filter(t => t.members.includes(userId));
}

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
