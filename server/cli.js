#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const INVITES_FILE = path.join(DATA_DIR, 'invites.json');
const TEAMS_FILE = path.join(DATA_DIR, 'teams.json');

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); }
  catch { return {}; }
}

function writeJSON(file, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

function findUserByUsername(users, username) {
  const lower = username.toLowerCase();
  return Object.values(users).find(u => u.username.toLowerCase() === lower) || null;
}

// ── Commands ──

async function createUser(username, password) {
  if (!username || !password) {
    console.error('사용법: create-user <아이디> <비밀번호>');
    return;
  }
  if (password.length < 4) {
    console.error('오류: 비밀번호는 4자 이상이어야 합니다.');
    return;
  }

  const users = readJSON(USERS_FILE);
  if (findUserByUsername(users, username)) {
    console.error(`오류: 이미 존재하는 아이디입니다 (${username})`);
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
  writeJSON(USERS_FILE, users);

  // Auto-accept pending invites for this username
  try {
    const invites = readJSON(INVITES_FILE);
    const teams = readJSON(TEAMS_FILE);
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
      writeJSON(INVITES_FILE, invites);
      writeJSON(TEAMS_FILE, teams);
      console.log('  → 대기 중인 초대를 자동 수락했습니다.');
    }
  } catch (e) {
    // ignore
  }

  console.log(`✓ 사용자 생성 완료 (${username.toLowerCase()})`);
}

function listUsers() {
  const users = readJSON(USERS_FILE);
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

async function resetPassword(username, password) {
  if (!username || !password) {
    console.error('사용법: reset-password <아이디> <새비밀번호>');
    return;
  }
  if (password.length < 4) {
    console.error('오류: 비밀번호는 4자 이상이어야 합니다.');
    return;
  }

  const users = readJSON(USERS_FILE);
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }

  user.passwordHash = await bcrypt.hash(password, 10);
  user.mustChangePassword = true;
  user.updatedAt = Date.now();
  writeJSON(USERS_FILE, users);

  console.log(`✓ 비밀번호 재설정 완료 (${user.username})`);
  console.log(`  다음 로그인 시 비밀번호를 변경해야 합니다.`);
}

function deleteUser(username) {
  if (!username) {
    console.error('사용법: delete-user <아이디>');
    return;
  }

  const users = readJSON(USERS_FILE);
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }

  delete users[user.id];
  writeJSON(USERS_FILE, users);

  console.log(`✓ 사용자 삭제 완료 (${user.username})`);
}

function createTeam(teamName, ownerUsername) {
  if (!teamName || !ownerUsername) {
    console.error('사용법: create-team <팀이름> <소유자아이디>');
    return;
  }
  const users = readJSON(USERS_FILE);
  const owner = findUserByUsername(users, ownerUsername);
  if (!owner) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${ownerUsername})`);
    return;
  }
  const teams = readJSON(TEAMS_FILE);
  const id = `t_${nanoid(12)}`;
  const now = Date.now();
  teams[id] = { id, name: teamName, ownerId: owner.id, members: [owner.id], createdAt: now, updatedAt: now };
  writeJSON(TEAMS_FILE, teams);
  console.log(`✓ 팀 생성 완료 (${teamName}, 소유자: ${owner.username})`);
}

function listTeams() {
  const teams = readJSON(TEAMS_FILE);
  const users = readJSON(USERS_FILE);
  const list = Object.values(teams);
  if (list.length === 0) {
    console.log('등록된 팀이 없습니다.');
    return;
  }
  console.log(`전체 ${list.length}개 팀:\n`);
  for (const t of list) {
    const owner = users[t.ownerId];
    const members = t.members.map(uid => users[uid]?.username || uid).join(', ');
    console.log(`  ${t.id}  ${t.name}  (소유자: ${owner?.username || t.ownerId})  [${members}]`);
  }
}

function deleteTeam(teamName) {
  if (!teamName) {
    console.error('사용법: delete-team <팀이름>');
    return;
  }
  const teams = readJSON(TEAMS_FILE);
  const team = Object.values(teams).find(t => t.name === teamName);
  if (!team) {
    console.error(`오류: 팀을 찾을 수 없습니다 (${teamName})`);
    return;
  }
  delete teams[team.id];
  writeJSON(TEAMS_FILE, teams);
  // Clean up invites
  const invites = readJSON(INVITES_FILE);
  let changed = false;
  for (const [id, inv] of Object.entries(invites)) {
    if (inv.teamId === team.id) { delete invites[id]; changed = true; }
  }
  if (changed) writeJSON(INVITES_FILE, invites);
  console.log(`✓ 팀 삭제 완료 (${teamName})`);
}

function addMember(teamName, username) {
  if (!teamName || !username) {
    console.error('사용법: add-member <팀이름> <아이디>');
    return;
  }
  const users = readJSON(USERS_FILE);
  const user = findUserByUsername(users, username);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${username})`);
    return;
  }
  const teams = readJSON(TEAMS_FILE);
  const team = Object.values(teams).find(t => t.name === teamName);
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
  writeJSON(TEAMS_FILE, teams);
  console.log(`✓ 멤버 추가 완료 (${username} → ${teamName})`);
}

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
  console.log('  help                                    도움말');
  console.log('');
}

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
    case 'help': showHelp(); break;
    case '': case undefined: break;
    default: console.log(`알 수 없는 명령어: ${cmd} (help로 도움말 확인)`);
  }
}

// ── Standalone CLI ──
if (require.main === module) {
  const [,, command, ...args] = process.argv;
  if (!command) {
    console.log('Quilt CLI\n');
    showHelp();
  } else {
    runCommand(process.argv.slice(2).join(' '));
  }
}

module.exports = { createUser, listUsers, resetPassword, deleteUser, createTeam, listTeams, addMember, deleteTeam, showHelp, runCommand };
