#!/usr/bin/env node
/**
 * Quilt CLI - Command-line administration tool.
 *
 * Provides commands for:
 * - User management (create, list, delete, reset password)
 * - Team management (create, list, delete, add members)
 * - AI API key management (set, list, remove)
 *
 * Can be run standalone or imported for interactive server CLI.
 */
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { readNamespace, writeNamespace } = require('./lib/db');

/**
 * Reads data from a DB namespace.
 *
 * @param {string} namespace - Namespace name
 * @return {Object} Parsed object or empty object on error
 */
function readStore(namespace) {
  return readNamespace(namespace, {});
}

/**
 * Writes data to a DB namespace.
 *
 * @param {string} namespace - Namespace name
 * @param {Object} data - Data to write
 */
function writeStore(namespace, data) {
  writeNamespace(namespace, data);
}

/**
 * Finds a user by username (case-insensitive).
 *
 * @param {Object} users - Users map
 * @param {string} username - Username to search
 * @return {Object|null} User data or null
 */
function findUserByUsername(users, username) {
  const lower = username.toLowerCase();
  return Object.values(users).find(u => u.username.toLowerCase() === lower) || null;
}

// ?? User Commands ??

/**
 * Creates a new user account.
 *
 * Auto-accepts any pending team invitations for this username.
 *
 * @param {string} username - Username (will be lowercased)
 * @param {string} password - Password (min 4 characters)
 */
async function createUser(username, password) {
  if (!username || !password) {
    console.error('?ъ슜踰? create-user <?꾩씠?? <鍮꾨?踰덊샇>');
    return;
  }
  if (password.length < 4) {
    console.error('?ㅻ쪟: 鍮꾨?踰덊샇??4???댁긽?댁뼱???⑸땲??');
    return;
  }

  const users = readStore('users');
  if (findUserByUsername(users, username)) {
    console.error(`?ㅻ쪟: ?대? 議댁옱?섎뒗 ?꾩씠?붿엯?덈떎 (${username})`);
    return;
  }

  const id = `u_${nanoid(12)}`;
  const now = Date.now();
  const passwordHash = await bcrypt.hash(password, 10);

  users[id] = {
    id,
    username: username.toLowerCase(),
    passwordHash,
    mustChangePassword: true,
    createdAt: now,
    updatedAt: now,
  };
  writeStore('users', users);

  // Auto-accept pending invites for this username
  try {
    const invites = readStore('invites');
    const teams = readStore('teams');
    let changed = false;
    for (const inv of Object.values(invites)) {
      if (inv.username.toLowerCase() === username.toLowerCase() && inv.status === 'pending') {
        inv.status = 'accepted';
        if (teams[inv.teamId] && !teams[inv.teamId].members.includes(id)) {
          teams[inv.teamId].members.push(id);
        }
        changed = true;
      }
    }
    if (changed) {
      writeStore('invites', invites);
      writeStore('teams', teams);
      console.log('  ???湲?以묒씤 珥덈?瑜??먮룞 ?섎씫?덉뒿?덈떎.');
    }
  } catch (e) {
    // ignore
  }

  console.log(`???ъ슜???앹꽦 ?꾨즺 (${username.toLowerCase()})`);
}

/** Lists all registered users. */
function listUsers() {
  const users = readStore('users');
  const list = Object.values(users);
  if (list.length === 0) {
    console.log('?깅줉???ъ슜?먭? ?놁뒿?덈떎.');
    return;
  }
  console.log(`?꾩껜 ${list.length}紐?\n`);
  for (const u of list) {
    const date = new Date(u.createdAt).toLocaleDateString('ko-KR');
    const flag = u.mustChangePassword ? ' [鍮꾨?踰덊샇 蹂寃??꾩슂]' : '';
    console.log(`  ${u.id}  ${u.username}  (${date})${flag}`);
  }
}

/**
 * Resets a user's password.
 *
 * Sets mustChangePassword flag to force change on next login.
 *
 * @param {string} username - Username
 * @param {string} password - New password
 */
async function resetPassword(username, password) {
  if (!username || !password) {
    console.error('?ъ슜踰? reset-password <?꾩씠?? <?덈퉬諛踰덊샇>');
    return;
  }
  if (password.length < 4) {
    console.error('?ㅻ쪟: 鍮꾨?踰덊샇??4???댁긽?댁뼱???⑸땲??');
    return;
  }

  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`?ㅻ쪟: ?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎 (${username})`);
    return;
  }

  user.passwordHash = await bcrypt.hash(password, 10);
  user.mustChangePassword = true;
  user.updatedAt = Date.now();
  writeStore('users', users);

  console.log(`??鍮꾨?踰덊샇 ?ъ꽕???꾨즺 (${user.username})`);
  console.log(`  ?ㅼ쓬 濡쒓렇????鍮꾨?踰덊샇瑜?蹂寃쏀빐???⑸땲??`);
}

/**
 * Deletes a user account.
 *
 * @param {string} username - Username to delete
 */
function deleteUser(username) {
  if (!username) {
    console.error('?ъ슜踰? delete-user <?꾩씠??');
    return;
  }

  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`?ㅻ쪟: ?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎 (${username})`);
    return;
  }

  delete users[user.id];
  writeStore('users', users);

  console.log(`???ъ슜????젣 ?꾨즺 (${user.username})`);
}

// ?? Team Commands ??

/**
 * Creates a new team.
 *
 * @param {string} teamName - Team name
 * @param {string} ownerUsername - Username of team owner
 */
function createTeam(teamName, ownerUsername) {
  if (!teamName || !ownerUsername) {
    console.error('?ъ슜踰? create-team <??대쫫> <?뚯쑀?먯븘?대뵒>');
    return;
  }
  const users = readStore('users');
  const owner = findUserByUsername(users, ownerUsername);
  if (!owner) {
    console.error(`?ㅻ쪟: ?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎 (${ownerUsername})`);
    return;
  }
  const teams = readStore('teams');
  const id = `t_${nanoid(12)}`;
  const now = Date.now();
  teams[id] = { id, name: teamName, ownerId: owner.id, members: [owner.id], createdAt: now, updatedAt: now };
  writeStore('teams', teams);
  console.log(`??? ?앹꽦 ?꾨즺 (${teamName}, ?뚯쑀?? ${owner.username})`);
}

/** Lists all teams with members. */
function listTeams() {
  const teams = readStore('teams');
  const users = readStore('users');
  const list = Object.values(teams);
  if (list.length === 0) {
    console.log('?깅줉??????놁뒿?덈떎.');
    return;
  }
  console.log(`?꾩껜 ${list.length}媛??:\n`);
  for (const t of list) {
    const owner = users[t.ownerId];
    const members = t.members.map(uid => users[uid]?.username || uid).join(', ');
    console.log(`  ${t.id}  ${t.name}  (?뚯쑀?? ${owner?.username || t.ownerId})  [${members}]`);
  }
}

/**
 * Deletes a team and its invitations.
 *
 * @param {string} teamName - Team name to delete
 */
function deleteTeam(teamName) {
  if (!teamName) {
    console.error('?ъ슜踰? delete-team <??대쫫>');
    return;
  }
  const teams = readStore('teams');
  const team = Object.values(teams).find(t => t.name === teamName);
  if (!team) {
    console.error(`?ㅻ쪟: ???李얠쓣 ???놁뒿?덈떎 (${teamName})`);
    return;
  }
  delete teams[team.id];
  writeStore('teams', teams);
  // Clean up invites
  const invites = readStore('invites');
  let changed = false;
  for (const [id, inv] of Object.entries(invites)) {
    if (inv.teamId === team.id) { delete invites[id]; changed = true; }
  }
  if (changed) writeStore('invites', invites);
  console.log(`??? ??젣 ?꾨즺 (${teamName})`);
}

/**
 * Adds a user to a team.
 *
 * @param {string} teamName - Team name
 * @param {string} username - Username to add
 */
function addMember(teamName, username) {
  if (!teamName || !username) {
    console.error('?ъ슜踰? add-member <??대쫫> <?꾩씠??');
    return;
  }
  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`?ㅻ쪟: ?ъ슜?먮? 李얠쓣 ???놁뒿?덈떎 (${username})`);
    return;
  }
  const teams = readStore('teams');
  const team = Object.values(teams).find(t => t.name === teamName);
  if (!team) {
    console.error(`?ㅻ쪟: ???李얠쓣 ???놁뒿?덈떎 (${teamName})`);
    return;
  }
  if (team.members.includes(user.id)) {
    console.log(`?대? 硫ㅻ쾭?낅땲??(${username} ??${teamName})`);
    return;
  }
  team.members.push(user.id);
  team.updatedAt = Date.now();
  writeStore('teams', teams);
  console.log(`??硫ㅻ쾭 異붽? ?꾨즺 (${username} ??${teamName})`);
}

// ?? AI Key Commands ??

/** Supported AI provider names. */
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];

/**
 * Sets an AI provider API key.
 *
 * @param {string} provider - Provider name (anthropic, openai, xai, gemini)
 * @param {string} key - API key
 */
function setKey(provider, key) {
  if (!provider || !key) {
    console.error('?ъ슜踰? set-key <provider> <key>');
    console.error('  吏???꾨줈諛붿씠?? ' + VALID_PROVIDERS.join(', '));
    return;
  }
  const p = provider.toLowerCase();
  if (!VALID_PROVIDERS.includes(p)) {
    console.error(`?ㅻ쪟: 吏?먰븯吏 ?딅뒗 ?꾨줈諛붿씠?붿엯?덈떎 (${provider})`);
    console.error('  吏???꾨줈諛붿씠?? ' + VALID_PROVIDERS.join(', '));
    return;
  }
  const config = readStore('ai-config');
  config[p] = { key };
  writeStore('ai-config', config);
  console.log(`??${p} API ?ㅺ? ?ㅼ젙?섏뿀?듬땲??`);
}

/** Lists configured AI API keys (masked). */
function listKeys() {
  const config = readStore('ai-config');
  const entries = Object.entries(config);
  if (entries.length === 0) {
    console.log('?ㅼ젙??API ?ㅺ? ?놁뒿?덈떎.');
    console.log('  set-key <provider> <key> 紐낅졊?쇰줈 ?ㅻ? 異붽??섏꽭??');
    return;
  }
  console.log('AI API ??紐⑸줉:\n');
  for (const [provider, data] of entries) {
    const masked = data.key.substring(0, 8) + '...' + data.key.slice(-4);
    console.log(`  ${provider.padEnd(12)} ${masked}`);
  }
}

/**
 * Removes an AI provider API key.
 *
 * @param {string} provider - Provider name
 */
function removeKey(provider) {
  if (!provider) {
    console.error('?ъ슜踰? remove-key <provider>');
    return;
  }
  const p = provider.toLowerCase();
  const config = readStore('ai-config');
  if (!config[p]) {
    console.error(`?ㅻ쪟: ${p} ?ㅺ? ?ㅼ젙?섏뼱 ?덉? ?딆뒿?덈떎.`);
    return;
  }
  delete config[p];
  writeStore('ai-config', config);
  console.log(`??${p} API ?ㅺ? ??젣?섏뿀?듬땲??`);
}

/** Displays help message with all available commands. */
function showHelp() {
  console.log('');
  console.log('Available commands:');
  console.log('');
  console.log('  [Users]');
  console.log('  create-user <username> <password>       Create account');
  console.log('  list-users                              List users');
  console.log('  reset-password <username> <newPassword> Reset password');
  console.log('  delete-user <username>                  Delete user');
  console.log('');
  console.log('  [Teams]');
  console.log('  create-team <teamName> <ownerUsername>  Create team');
  console.log('  list-teams                              List teams');
  console.log('  add-member <teamName> <username>        Add member');
  console.log('  delete-team <teamName>                  Delete team');
  console.log('');
  console.log('  [AI]');
  console.log('  set-key <provider> <key>                Set API key');
  console.log('  list-keys                               List API keys');
  console.log('  remove-key <provider>                   Remove API key');
  console.log('    providers: anthropic, openai, xai, gemini');
  console.log('');
  console.log('  help                                    Show this help');
  console.log('');
}

/**
 * Parses and executes a CLI command.
 *
 * @param {string} line - Command line input
 */
async function runCommand(line) {
  const args = line.trim().split(/\s+/);
  const cmd = args[0];
  switch (cmd) {
    case 'create-user': await createUser(args[1], args[2]); break;
    case 'list-users': listUsers(); break;
    case 'reset-password': await resetPassword(args[1], args[2]); break;
    case 'delete-user': deleteUser(args[1]); break;
    case 'create-team': createTeam(args[1], args[2]); break;
    case 'list-teams': listTeams(); break;
    case 'add-member': addMember(args[1], args[2]); break;
    case 'delete-team': deleteTeam(args[1]); break;
    case 'set-key': setKey(args[1], args[2]); break;
    case 'list-keys': listKeys(); break;
    case 'remove-key': removeKey(args[1]); break;
    case 'help': showHelp(); break;
    case '': case undefined: break;
    default: console.log(`?????녿뒗 紐낅졊?? ${cmd} (help濡??꾩?留??뺤씤)`);
  }
}

// ?? Standalone CLI ??
if (require.main === module) {
  const [,, command, ...args] = process.argv;
  if (!command) {
    console.log('Quilt CLI\n');
    showHelp();
  } else {
    runCommand(process.argv.slice(2).join(' '));
  }
}

module.exports = { createUser, listUsers, resetPassword, deleteUser, createTeam, listTeams, addMember, deleteTeam, setKey, listKeys, removeKey, showHelp, runCommand };
