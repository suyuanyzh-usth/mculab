/**
 * publish-persist.test.mjs — 教师手动改的发布状态必须在服务重启后保持
 * ==================================================================
 * 回归场景：教师取消发布某内置实验 → 重启服务（bootstrap 重跑 seed UPSERT）→
 * 该实验必须仍是"未发布"。防止 seed 的 INSERT 默认值把教师设置冲掉，
 * 造成"教师没动发布开关，题却自己发布/全部发布"。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19600 + Math.floor(Math.random() * 80);
const DB = path.join(os.tmpdir(), `mculab-pubpersist-${Date.now()}.db`);
const BASE = `http://127.0.0.1:${PORT}`;
let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? ' → ' + e : '')); } };

function start() {
  return spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
    env: { ...process.env, MCULAB_DB: DB }, stdio: ['ignore', 'pipe', 'pipe']
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return true; } catch { }
    await sleep(200);
  }
  return false;
}
async function login() {
  const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'teacher', password: 'teacher123' }) });
  return (await r.json()).token;
}
async function getPub() {
  const r = await fetch(BASE + '/api/teacher/problems', { headers: { 'x-mculab-token': token } });
  const j = await r.json();
  return j.problems;
}
let token = '';

let child;
try {
  child = start();
  ok('服务首次启动', await waitUp());
  token = await login();
  let probs = await getPub();
  ok('内置题目已加载且默认发布', probs.length > 10 && probs.every(p => p.published));
  const target = probs[0].id;

  // 教师取消发布 target
  const r = await fetch(BASE + '/api/teacher/problems/publish', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-mculab-token': token },
    body: JSON.stringify({ ids: [target], published: false })
  });
  ok('取消发布成功', (await r.json()).updated === 1);
  probs = await getPub();
  ok('取消后立即生效', probs.find(p => p.id === target).published === false);

  // 重启服务（重跑 seed bootstrap）
  child.kill(); await sleep(500);
  child = start();
  ok('服务重启成功', await waitUp());
  token = await login();
  probs = await getPub();
  ok('重启后取消发布状态保持（未被 seed 覆盖）', probs.find(p => p.id === target).published === false,
    'target=' + target + ' 当前=' + probs.find(p => p.id === target).published);
  ok('其余题目仍发布', probs.filter(p => p.id !== target).every(p => p.published));
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
} finally {
  try { child?.kill(); } catch { }
  try { fs.rmSync(DB, { force: true }); } catch { }
}
console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
