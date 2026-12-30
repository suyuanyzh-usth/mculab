/**
 * settings-restore.test.mjs — 快照恢复必须携带 settings（AI 配置 / 名单 / 发布开关）
 * ==================================================================
 * 回归背景：2026-12-29 公共云平台首次发布后，通过 /api/admin/restore 恢复全量业务数据，
 * 但 restore 实现遗漏 settings 表，导致 AI 大模型密钥、模型名、名单快照停留在默认值，
 * 与分叉基线不一致。本测试锁定该契约。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19000 + Math.floor(Math.random() * 900);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mculab-settings-restore-'));
const DBFILE = path.join(DATA, 'mculab.db');
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name}${extra ? '  → ' + extra : ''}`); }
};

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
  env: { ...process.env, MCULAB_DATA: DATA, MCULAB_DB: DBFILE },
  stdio: ['ignore', 'pipe', 'pipe']
});
let bootLog = '';
child.stdout.on('data', d => bootLog += d);
child.stderr.on('data', d => bootLog += d);

async function waitUp(ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(BASE + '/api/info'); if (r.ok) return true; } catch { }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}
function cleanup(code) {
  try { child.kill(); } catch { }
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { }
  process.exit(code);
}

if (!await waitUp()) { console.log('服务启动失败：\n' + bootLog.slice(0, 1500)); cleanup(2); }

const lr = await (await fetch(BASE + '/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'teacher', password: 'teacher123' })
})).json();
if (!lr.token) { console.log('登录失败'); cleanup(2); }
const H = { 'Content-Type': 'application/json', 'x-mculab-token': lr.token };

// 构造一份带 AI 配置与自定义设置的快照
const snap = {
  exportedAt: new Date().toISOString(),
  users: [],
  submissions: [],
  settings: [
    { key: 'llm', value: JSON.stringify({
      enabled: true, baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-restore-key',
      model: 'deepseek-v4-flash', temperature: 0.3, maxTokens: 1200, systemExtra: 'RESTORE_TEST'
    }) },
    { key: 'announce', value: '恢复后公告' },
    { key: 'site_name', value: '芯跳实验室' }
  ],
  stats: { users: 0, submissions: 0 }
};
const name = 'test-settings-restore.json.gz';
const b64 = zlib.gzipSync(Buffer.from(JSON.stringify(snap))).toString('base64');
const up = await (await fetch(BASE + '/api/admin/backup/upload', {
  method: 'POST', headers: H, body: JSON.stringify({ name, dataBase64: b64 })
})).json();
ok('快照上传成功', !!up.ok);

const rs = await (await fetch(BASE + '/api/admin/restore', {
  method: 'POST', headers: H, body: JSON.stringify({ name, confirm: 'RESTORE' })
})).json();
ok('恢复接口返回成功', !!rs.ok, JSON.stringify(rs).slice(0, 200));
ok('恢复报告包含 settings 计数', rs.report && rs.report.settings === 3, JSON.stringify(rs.report));

const s = await (await fetch(BASE + '/api/settings', { headers: H })).json();
ok('AI 启用状态已恢复', s.llm.enabled === true);
ok('AI 模型名已恢复', s.llm.model === 'deepseek-v4-flash');
ok('AI 密钥已恢复（掩码可见）', s.llm.hasKey === true);
ok('附加系统提示已恢复', s.llm.systemExtra === 'RESTORE_TEST');
ok('平台公告已恢复', s.platform.announce === '恢复后公告');
ok('教师账号未被锁死', (await fetch(BASE + '/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'teacher', password: 'teacher123' })
})).status === 200);

console.log(`结果: ${pass} 通过 / ${fail} 失败`);
cleanup(fail ? 1 : 0);
