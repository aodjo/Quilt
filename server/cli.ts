#!/usr/bin/env node
import type { Namespace, UserRecord } from './domain';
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
(require('./lib/env.ts') as import('./lib/env.ts').Module).loadEnv();

const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { readNamespace, writeNamespace } = require('./lib/db.ts') as import('./lib/db.ts').Module;

/** Minimum password length. Must match MIN_PASSWORD_LENGTH in routes/auth.ts. */
const MIN_PASSWORD_LENGTH = 8;

/** Username reserved for the single default admin account. */
const RESERVED_ADMIN_USERNAME = 'admin';

/**
 * Reads data from a DB namespace.
 *
 * @param {string} namespace - Namespace name
 * @return {Object} Parsed object or empty object on error
 */
function readStore(namespace: string): Record<string, any> {
  return readNamespace(namespace, {});
}

/**
 * Writes data to a DB namespace.
 *
 * @param {string} namespace - Namespace name
 * @param {Object} data - Data to write
 * @return {void}
 */
function writeStore(namespace: string, data: any) {
  writeNamespace(namespace, data);
}

/**
 * Finds a user by username (case-insensitive).
 *
 * @param {Object} users - Users map
 * @param {string} username - Username to search
 * @return {Object|null} User data or null
 */
function findUserByUsername(users: Namespace<UserRecord>, username: string): Record<string, any> {
  const lower = username.toLowerCase();
  return Object.values(users).find((u) => u.username.toLowerCase() === lower) || null;
}

// ── User Commands ──

/**
 * Creates a new user account.
 *
 * Auto-accepts any pending team invitations for this username.
 *
 * @param {string} username - Username (will be lowercased)
 * @param {string} password - Password (min MIN_PASSWORD_LENGTH characters)
 */
async function createUser(username: string, password: string) {
  if (!username || !password) {
    console.error('사용법: create-user <아이디> <비밀번호>');
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`오류: 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
    return;
  }

  const users = readStore('users');
  if (findUserByUsername(users, username)) {
    console.error(`오류: 이미 존재하는 아이디입니다 (${username})`);
    return;
  }
  // 'admin' 은 관리자 판정에 쓰이는 이름이므로 CLI 로도 새로 만들 수 없다.
  if (String(username).toLowerCase() === RESERVED_ADMIN_USERNAME) {
    console.error(`오류: '${RESERVED_ADMIN_USERNAME}' 은 예약된 아이디입니다.`);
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
      console.log('  → 대기 중인 초대를 자동 수락했습니다.');
    }
  } catch (e) {
    // ignore
  }

  console.log(`✓ 사용자 생성 완료 (${username.toLowerCase()})`);
}

/** Lists all registered users. */
function listUsers() {
  const users = readStore('users');
  const list = Object.values(users);
  if (list.length === 0) {
    console.log('등록된 사용자가 없습니다.');
    return;
  }
  console.log(`전체 ${list.length}명:\n`);
  for (const u of list) {
    const date = new Date(u.createdAt).toLocaleDateString('ko-KR');
    const flag = u.mustChangePassword ? ' [비밀번호 변경 필요]' : '';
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
async function resetPassword(username: string, password: string) {
  if (!username || !password) {
    console.error('사용법: reset-password <아이디> <새비밀번호>');
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`오류: 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.`);
    return;
  }

  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }

  user.passwordHash = await bcrypt.hash(password, 10);
  user.mustChangePassword = true;
  user.updatedAt = Date.now();
  writeStore('users', users);

  console.log(`✓ 비밀번호 재설정 완료 (${user.username})`);
  console.log(`  다음 로그인 시 비밀번호를 변경해야 합니다.`);
}

/**
 * Deletes a user account.
 *
 * @param {string} username - Username to delete
 */
function deleteUser(username: string) {
  if (!username) {
    console.error('사용법: delete-user <아이디>');
    return;
  }

  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }

  delete users[user.id];
  writeStore('users', users);

  console.log(`✓ 사용자 삭제 완료 (${user.username})`);
}

// ── Team Commands ──

/**
 * Creates a new team.
 *
 * @param {string} teamName - Team name
 * @param {string} ownerUsername - Username of team owner
 */
function createTeam(teamName: string, ownerUsername: string) {
  if (!teamName || !ownerUsername) {
    console.error('사용법: create-team <팀이름> <소유자아이디>');
    return;
  }
  const users = readStore('users');
  const owner = findUserByUsername(users, ownerUsername);
  if (!owner) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${ownerUsername})`);
    return;
  }
  const teams = readStore('teams');
  const id = `t_${nanoid(12)}`;
  const now = Date.now();
  teams[id] = {
    id,
    name: teamName,
    ownerId: owner.id,
    members: [owner.id],
    createdAt: now,
    updatedAt: now,
  };
  writeStore('teams', teams);
  console.log(`✓ 팀 생성 완료 (${teamName}, 소유자: ${owner.username})`);
}

/** Lists all teams with members. */
function listTeams() {
  const teams = readStore('teams');
  const users = readStore('users');
  const list = Object.values(teams);
  if (list.length === 0) {
    console.log('등록된 팀이 없습니다.');
    return;
  }
  console.log(`전체 ${list.length}개 팀:\n`);
  for (const t of list) {
    const owner = users[t.ownerId];
    const members = t.members.map((uid) => users[uid]?.username || uid).join(', ');
    console.log(`  ${t.id}  ${t.name}  (소유자: ${owner?.username || t.ownerId})  [${members}]`);
  }
}

/**
 * Deletes a team and its invitations.
 *
 * @param {string} teamName - Team name to delete
 */
function deleteTeam(teamName: string) {
  if (!teamName) {
    console.error('사용법: delete-team <팀이름>');
    return;
  }
  const teams = readStore('teams');
  const team = Object.values(teams).find((t) => t.name === teamName);
  if (!team) {
    console.error(`오류: 팀을 찾을 수 없습니다 (${teamName})`);
    return;
  }
  delete teams[team.id];
  writeStore('teams', teams);
  // Clean up invites
  const invites = readStore('invites');
  let changed = false;
  for (const [id, inv] of Object.entries(invites)) {
    if (inv.teamId === team.id) {
      delete invites[id];
      changed = true;
    }
  }
  if (changed) writeStore('invites', invites);
  console.log(`✓ 팀 삭제 완료 (${teamName})`);
}

/**
 * Adds a user to a team.
 *
 * @param {string} teamName - Team name
 * @param {string} username - Username to add
 */
function addMember(teamName: string, username: string) {
  if (!teamName || !username) {
    console.error('사용법: add-member <팀이름> <아이디>');
    return;
  }
  const users = readStore('users');
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }
  const teams = readStore('teams');
  const team = Object.values(teams).find((t) => t.name === teamName);
  if (!team) {
    console.error(`오류: 팀을 찾을 수 없습니다 (${teamName})`);
    return;
  }
  if (team.members.includes(user.id)) {
    console.log(`이미 멤버입니다 (${username} → ${teamName})`);
    return;
  }
  team.members.push(user.id);
  team.updatedAt = Date.now();
  writeStore('teams', teams);
  console.log(`✓ 멤버 추가 완료 (${username} → ${teamName})`);
}

// ── AI Key Commands ──

/** Supported AI provider names. */
const VALID_PROVIDERS = ['anthropic', 'openai', 'xai', 'gemini'];

/**
 * Sets an AI provider API key.
 *
 * @param {string} provider - Provider name (anthropic, openai, xai, gemini)
 * @param {string} key - API key
 */
function setKey(provider: string, key: string) {
  if (!provider || !key) {
    console.error('사용법: set-key <provider> <key>');
    console.error('  지원 프로바이더: ' + VALID_PROVIDERS.join(', '));
    return;
  }
  const p = provider.toLowerCase();
  if (!VALID_PROVIDERS.includes(p)) {
    console.error(`오류: 지원하지 않는 프로바이더입니다 (${provider})`);
    console.error('  지원 프로바이더: ' + VALID_PROVIDERS.join(', '));
    return;
  }
  const config = readStore('ai-config');
  config[p] = { key };
  writeStore('ai-config', config);
  console.log(`✓ ${p} API 키가 설정되었습니다.`);
}

/** Lists configured AI API keys (masked). */
function listKeys() {
  const config = readStore('ai-config');
  const entries = Object.entries(config);
  if (entries.length === 0) {
    console.log('설정된 API 키가 없습니다.');
    console.log('  set-key <provider> <key> 명령으로 키를 추가하세요.');
    return;
  }
  console.log('AI API 키 목록:\n');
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
function removeKey(provider: string) {
  if (!provider) {
    console.error('사용법: remove-key <provider>');
    return;
  }
  const p = provider.toLowerCase();
  const config = readStore('ai-config');
  if (!config[p]) {
    console.error(`오류: ${p} 키가 설정되어 있지 않습니다.`);
    return;
  }
  delete config[p];
  writeStore('ai-config', config);
  console.log(`✓ ${p} API 키가 삭제되었습니다.`);
}

/** Displays help message with all available commands. */
function showHelp() {
  console.log('');
  console.log('사용 가능한 명령어:');
  console.log('');
  console.log('  [사용자]');
  console.log('  create-user <아이디> <비밀번호>          계정 생성');
  console.log('  list-users                              사용자 목록');
  console.log('  reset-password <아이디> <새비밀번호>    비밀번호 재설정');
  console.log('  delete-user <아이디>                    사용자 삭제');
  console.log('');
  console.log('  [팀]');
  console.log('  create-team <팀이름> <소유자아이디>     팀 생성');
  console.log('  list-teams                              팀 목록');
  console.log('  add-member <팀이름> <아이디>            멤버 추가');
  console.log('  delete-team <팀이름>                    팀 삭제');
  console.log('');
  console.log('  [AI]');
  console.log('  set-key <provider> <key>                API 키 설정');
  console.log('  list-keys                               API 키 목록');
  console.log('  remove-key <provider>                   API 키 삭제');
  console.log('    지원: anthropic, openai, xai, gemini');
  console.log('');
  console.log('  help                                    도움말');
  console.log('');
}

/**
 * Parses and executes a CLI command.
 *
 * @param {string} line - Command line input
 */
async function runCommand(line: string) {
  const args = line.trim().split(/\s+/);
  const cmd = args[0];
  switch (cmd) {
    case 'create-user':
      await createUser(args[1], args[2]);
      break;
    case 'list-users':
      listUsers();
      break;
    case 'reset-password':
      await resetPassword(args[1], args[2]);
      break;
    case 'delete-user':
      deleteUser(args[1]);
      break;
    case 'create-team':
      createTeam(args[1], args[2]);
      break;
    case 'list-teams':
      listTeams();
      break;
    case 'add-member':
      addMember(args[1], args[2]);
      break;
    case 'delete-team':
      deleteTeam(args[1]);
      break;
    case 'set-key':
      setKey(args[1], args[2]);
      break;
    case 'list-keys':
      listKeys();
      break;
    case 'remove-key':
      removeKey(args[1]);
      break;
    case 'help':
      showHelp();
      break;
    case '':
    case undefined:
      break;
    default:
      console.log(`알 수 없는 명령어: ${cmd} (help로 도움말 확인)`);
  }
}

// ── Standalone CLI ──
if (require.main === module) {
  const [, , command, ...args] = process.argv;
  if (!command) {
    console.log('Quilt CLI\n');
    showHelp();
  } else {
    runCommand(process.argv.slice(2).join(' '));
  }
}

const publicApi = {
  createUser,
  listUsers,
  resetPassword,
  deleteUser,
  createTeam,
  listTeams,
  addMember,
  deleteTeam,
  setKey,
  listKeys,
  removeKey,
  showHelp,
  runCommand,
};
module.exports = publicApi;
export type Module = typeof publicApi;
