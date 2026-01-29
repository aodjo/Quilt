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

async function createUser(username, name, password) {
  if (!username || !name || !password) {
    console.error('사용법: create-user <아이디> <이름> <비밀번호>');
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
    name,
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

  console.log(`✓ 사용자 생성 완료`);
  console.log(`  ID:    ${id}`);
  console.log(`  아이디: ${username.toLowerCase()}`);
  console.log(`  이름:   ${name}`);
  console.log(`  초기 비밀번호가 설정되었습니다. 첫 로그인 시 변경해야 합니다.`);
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
    console.log(`  ${u.id}  ${u.username}  ${u.name}  (${date})${flag}`);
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

  console.log(`✓ 비밀번호 재설정 완료 (${user.name} / ${user.username})`);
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

  console.log(`✓ 사용자 삭제 완료 (${user.name} / ${user.username})`);
}

function showHelp() {
  console.log('');
  console.log('사용 가능한 명령어:');
  console.log('  create-user <아이디> <이름> <비밀번호>   계정 생성');
  console.log('  list-users                              사용자 목록');
  console.log('  reset-password <아이디> <새비밀번호>    비밀번호 재설정');
  console.log('  delete-user <아이디>                    사용자 삭제');
  console.log('  help                                    도움말');
  console.log('');
}

async function runCommand(line) {
  const args = line.trim().split(/\s+/);
  const cmd = args[0];
  switch (cmd) {
    case 'create-user': await createUser(args[1], args[2], args[3]); break;
    case 'list-users': listUsers(); break;
    case 'reset-password': await resetPassword(args[1], args[2]); break;
    case 'delete-user': deleteUser(args[1]); break;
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

module.exports = { createUser, listUsers, resetPassword, deleteUser, showHelp, runCommand };
