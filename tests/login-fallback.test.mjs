/**
 * login-fallback.test.mjs — 学号/姓名登录不被停用账号抢占
 * ==================================================================
 * 起源：线上 123 名学生中 9 人无法用姓名登录、1 人（朱浩翔）无法用学号登录。
 * 根因是历史停用/残缺账号把在职学生的学号或姓名当成了自己的 username，
 * 旧登录链路先按 username 精确命中停用账号 → 403；
 * 或姓名查询未过滤 active，把同名停用记录算进"重名" → 401。
 *
 * 本套件用真实 API 钉住"启用账号优先"的解析顺序，同时保证停用账号仍不可登录、
 * 真重名仍不登错人、全角学号仍可登录。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB } from '../server/db.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19800 + Math.floor(Math.random() * 150);
const DB_FILE = path.join(os.tmpdir(), `mculab-login-fallback-${Date.now()}.db`);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const rows = [];
const ok = (n, c, e = '') => {
  if (c) { pass++; rows.push(`  [PASS] ${n}`); }
  else { fail++; rows.push(`  [FAIL] ${n}${e ? '  → ' + e : ''}`); }
};

/* ---------- 1. 先构造与线上同形的账号数据 ---------- */
const db = new DB(DB_FILE);
db.createUser({ username: 'teacher', password: 'teacher123', role: 'teacher', name: '授课教师' });
const zhao = db.createUser({ username: 'zhoyihan', password: 'abc123', role: 'student', name: '赵羿涵', className: '电信24-1班', studentNo: '2024022093' });
const zhu = db.createUser({ username: 'xzhu', password: 'abc123', role: 'student', name: '朱浩翔', className: '电信24-2班', studentNo: '2024022115' });
const chen = db.createUser({ username: '2024022126', password: 'abc123', role: 'student', name: '陈乙萌', className: '电信24-2班', studentNo: '2024022126' });
const tian = db.createUser({ username: 'Tiansiyuan', password: 'abc123', role: 'student', name: '田思圆', className: '电信24-1班', studentNo: '2024023300' });
// 四条历史停用残留：登录名抢占学号/姓名，或与在职学生同名
const off1 = db.createUser({ username: '赵羿涵', password: 'old123', role: 'student', name: '', studentNo: '赵羿涵' });
const off2 = db.createUser({ username: '2024022115', password: 'old123', role: 'student', name: '朱浩翔', className: '电信24-2班', studentNo: '123456' });
const off3 = db.createUser({ username: 'chenyimeng', password: 'old123', role: 'student', name: '陈乙萌', studentNo: '电信24-2' });
const off4 = db.createUser({ username: 'Tiansiyuan_off', password: 'old123', role: 'student', name: '田思圆', studentNo: '电信24-1班 32' });
for (const id of [off1, off2, off3, off4]) db.sql.prepare('UPDATE users SET active=0 WHERE id=?').run(id);
db.sql.close();

/* ---------- 2. 启动服务 ---------- */
const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
  env: { ...process.env, MCULAB_DB: DB_FILE }, stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', d => log += d);
child.stderr.on('data', d => log += d);
function done(code) {
  try { child.kill(); } catch { }
  for (const suffix of ['', '-wal', '-shm']) { try { fs.rmSync(DB_FILE + suffix, { force: true }); } catch { } }
  process.exit(code);
}
let up = false;
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { }
  await new Promise(r => setTimeout(r, 250));
}
if (!up) { console.log('服务启动失败：\n' + log.slice(0, 1200)); done(2); }

async function login(username, password) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  let d = {}; try { d = await r.json(); } catch { }
  return { s: r.status, d };
}

try {
  /* ---------- 3. 学号登录 ---------- */
  {
    const r = await login('2024022115', 'abc123');
    ok('A1 学号被停用账号 username 抢占时，仍可用学号登录本人',
      r.s === 200 && r.d.user?.id === zhu, `HTTP ${r.s} ${JSON.stringify(r.d)}`);
    const r2 = await login('２０２４０２２１１５', 'abc123');
    ok('A2 全角学号仍可登录（归一化保持）', r2.s === 200 && r2.d.user?.id === zhu, `HTTP ${r2.s}`);
    const bad = await login('2024022115', 'wrong');
    ok('A3 学号正确但密码错误 → 401', bad.s === 401, `HTTP ${bad.s}`);
  }

  /* ---------- 4. 姓名登录 ---------- */
  {
    const r = await login('赵羿涵', 'abc123');
    ok('B1 姓名被停用无名账号 username 抢占时，仍可用姓名登录本人',
      r.s === 200 && r.d.user?.id === zhao, `HTTP ${r.s} ${JSON.stringify(r.d)}`);
    const r2 = await login('陈乙萌', 'abc123');
    ok('B2 库内有同名停用记录时，在职学生仍可用姓名登录',
      r2.s === 200 && r2.d.user?.id === chen, `HTTP ${r2.s} ${JSON.stringify(r2.d)}`);
    const r3 = await login('田思圆', 'abc123');
    ok('B3 另一条同名停用记录同样不阻断姓名登录',
      r3.s === 200 && r3.d.user?.id === tian, `HTTP ${r3.s} ${JSON.stringify(r3.d)}`);
    const bad = await login('赵羿涵', 'old123');
    ok('B4 拿停用账号的密码登姓名 → 401（不误登）', bad.s === 401, `HTTP ${bad.s}`);
  }

  /* ---------- 5. 停用账号仍不可登录 ---------- */
  {
    const r = await login('chenyimeng', 'old123');
    ok('C1 停用账号用自身登录名+正确密码 → 403 账号已停用',
      r.s === 403 && /停用/.test(r.d.error || ''), `HTTP ${r.s} ${JSON.stringify(r.d)}`);
    const r2 = await login('赵羿涵', 'abc123');
    ok('C2 停用抢占账号不会阻断在职学生姓名登录（同上 B1）',
      r2.s === 200 && r2.d.user?.id === zhao, `HTTP ${r2.s}`);
    const r3 = await login('2024022115', 'old123');
    ok('C3 停用抢占账号的密码不能登在职学生学号',
      r3.s === 401, `HTTP ${r3.s}`);
  }

  /* ---------- 6. 真重名保护仍然有效 ---------- */
  {
    const db2 = new DB(DB_FILE);
    db2.createUser({ username: 'chen_yi_meng2', password: 'xyz789', role: 'student', name: '陈乙萌', className: '电信24-2班', studentNo: '2024029999' });
    db2.sql.close();
    const r = await login('陈乙萌', 'abc123');
    ok('D1 两个启用账号真重名时，姓名登录返回 401（避免登错人）', r.s === 401, `HTTP ${r.s}`);
    const r2 = await login('2024022126', 'abc123');
    ok('D2 真重名时仍可用学号精确登录本人', r2.s === 200 && r2.d.user?.id === chen, `HTTP ${r2.s}`);
  }
} catch (e) {
  fail++; rows.push(`  [ERR ] ${e.message}`);
}

console.log('\n===== 学号/姓名登录不被停用账号抢占 =====\n');
console.log(rows.join('\n'));
console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`);
done(fail === 0 ? 0 : 1);
