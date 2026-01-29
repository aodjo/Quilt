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

function findUserByEmail(users, email) {
  const lower = email.toLowerCase();
  return Object.values(users).find(u => u.email.toLowerCase() === lower) || null;
}

// ── Commands ──

async function createUser(email, name, password) {
  if (!email || !name || !password) {
    console.error('사용법: node cli.js create-user <이메일> <이름> <비밀번호>');
    process.exit(1);
  }
  if (password.length < 4) {
    console.error('오류: 비밀번호는 4자 이상이어야 합니다.');
    process.exit(1);
  }

  const users = readJSON(USERS_FILE);
  if (findUserByEmail(users, email)) {
    console.error(`오류: 이미 존재하는 이메일입니다 (${email})`);
    process.exit(1);
  }

  const id = `u_${nanoid(12)}`;
  const now = Date.now();
  const passwordHash = await bcrypt.hash(password, 10);

  users[id] = {
    id,
    email: email.toLowerCase(),
    name,
    passwordHash,
    mustChangePassword: true,
    createdAt: now,
    updatedAt: now,
  };
  writeJSON(USERS_FILE, users);

  // Auto-accept pending invites for this email
  try {
    const invites = readJSON(INVITES_FILE);
    const teams = readJSON(TEAMS_FILE);
    let changed = false;
    for (const inv of Object.values(invites)) {
      if (inv.email.toLowerCase() === email.toLowerCase() && inv.status === 'pending') {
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
  console.log(`  이메일: ${email.toLowerCase()}`);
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
    console.log(`  ${u.id}  ${u.email}  ${u.name}  (${date})${flag}`);
  }
}

async function resetPassword(email, password) {
  if (!email || !password) {
    console.error('사용법: node cli.js reset-password <이메일> <새비밀번호>');
    process.exit(1);
  }
  if (password.length < 4) {
    console.error('오류: 비밀번호는 4자 이상이어야 합니다.');
    process.exit(1);
  }

  const users = readJSON(USERS_FILE);
  const user = findUserByEmail(users, email);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${email})`);
    process.exit(1);
  }

  user.passwordHash = await bcrypt.hash(password, 10);
  user.mustChangePassword = true;
  user.updatedAt = Date.now();
  writeJSON(USERS_FILE, users);

  console.log(`✓ 비밀번호 재설정 완료 (${user.name} / ${user.email})`);
  console.log(`  다음 로그인 시 비밀번호를 변경해야 합니다.`);
}

function deleteUser(email) {
  if (!email) {
    console.error('사용법: node cli.js delete-user <이메일>');
    process.exit(1);
  }

  const users = readJSON(USERS_FILE);
  const user = findUserByEmail(users, email);
  if (!user) {
    console.error(`오류: 사용자를 찾을 수 없습니다 (${email})`);
    process.exit(1);
  }

  delete users[user.id];
  writeJSON(USERS_FILE, users);

  console.log(`✓ 사용자 삭제 완료 (${user.name} / ${user.email})`);
}

// ── Main ──

const [,, command, ...args] = process.argv;

switch (command) {
  case 'create-user':
    createUser(args[0], args[1], args[2]);
    break;
  case 'list-users':
    listUsers();
    break;
  case 'reset-password':
    resetPassword(args[0], args[1]);
    break;
  case 'delete-user':
    deleteUser(args[0]);
    break;
  default:
    console.log('Quilt CLI\n');
    console.log('사용법:');
    console.log('  node cli.js create-user <이메일> <이름> <비밀번호>   계정 생성');
    console.log('  node cli.js list-users                              사용자 목록');
    console.log('  node cli.js reset-password <이메일> <새비밀번호>    비밀번호 재설정');
    console.log('  node cli.js delete-user <이메일>                    사용자 삭제');
    break;
}
