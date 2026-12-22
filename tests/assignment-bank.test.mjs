/**
 * assignment-bank.test.mjs — 题库发布为实验后必须能新建实验任务
 * ==================================================================
 * 起源：教师把题库「例11-2波形发生器」发布为实验后，在「实验任务」页
 * 点「新建任务」，下拉框里只有 18 个内置实验，找不到这个刚发布的实验。
 * 根因：GET /api/teacher/assignments 的 problems 直接返回静态 PROBLEMS，
 * 没读 problems 表里的 bk_* 实验。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19400 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `mculab-asgbank-${Date.now()}.db`);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const rows = [];
const ok = (n, c, e = '') => {
  if (c) { pass++; rows.push(`  [PASS] ${n}`); }
  else { fail++; rows.push(`  [FAIL] ${n}${e ? '  → ' + e : ''}`); }
};

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
  env: { ...process.env, MCULAB_DB: DB }, stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', d => log += d);
child.stderr.on('data', d => log += d);
function done(code) {
  try { child.kill(); } catch { }
  for (const suffix of ['', '-wal', '-shm']) { try { fs.rmSync(DB + suffix, { force: true }); } catch { } }
  console.log('\n===== 题库发布实验可新建实验任务 =====\n');
  console.log(rows.join('\n'));
  console.log(`\n通过 ${pass} / 失败 ${fail}\n`);
  process.exit(code);
}
let up = false;
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { }
  await new Promise(r => setTimeout(r, 250));
}
if (!up) { console.log('服务启动失败：\n' + log.slice(0, 800)); done(2); }

function makeClient() {
  let cookie = '';
  return {
    async req(method, u, body) {
      const h = {};
      if (cookie) h.Cookie = cookie;
      if (body) h['Content-Type'] = 'application/json';
      const r = await fetch(BASE + u, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
      for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
        if (c.startsWith('mculab_token=')) cookie = c.split(';')[0];
      }
      let d = null; const t = await r.text();
      try { d = t ? JSON.parse(t) : null; } catch { d = { raw: t }; }
      return { s: r.status, d };
    }
  };
}

try {
  const teacher = makeClient(), student = makeClient();
  ok('0 教师登录', (await teacher.req('POST', '/api/auth/login', { username: 'teacher', password: 'teacher123' })).s === 200);

  const base = (await teacher.req('GET', '/api/teacher/assignments')).d.problems || [];
  ok('1 内置实验仍全部在任务下拉列表', base.length >= 18 && base.some(p => p.id === 'led_flow'),
    `实际 ${base.length} 项`);

  const save = await teacher.req('POST', '/api/teacher/bank',
    { title: '例11-2波形发生器', statement: 'DAC0832 五种波形', starter: 'void main(){while(1){}}', preset: '', published: true });
  ok('2 题库条目保存', save.s === 200 && !!save.d.id, JSON.stringify(save.d));
  const pid = 'bk_' + save.d.id;
  const pub = await teacher.req('POST', '/api/teacher/bank/publish', { id: save.d.id, mode: 'new' });
  ok('3 题库发布为实验', pub.s === 200 && pub.d.problemId === pid, JSON.stringify(pub.d));

  const after = (await teacher.req('GET', '/api/teacher/assignments')).d.problems || [];
  const found = after.find(p => p.id === pid);
  ok('4 新建任务下拉列表包含题库发布的实验（核心回归）',
    !!found && found.title === '例11-2波形发生器' && found.published === true,
    JSON.stringify(found));
  ok('5 题库实验排在内置实验之后（与题目页顺序一致）',
    after[after.length - 1]?.id === pid, after.slice(-2).map(p => p.id).join(','));

  const create = await teacher.req('POST', '/api/teacher/assignments', {
    problemId: pid, title: '第 11 周 波形发生器', requirement: '完成五种波形输出', published: true
  });
  ok('6 可为题库发布的实验新建并发布实验任务', create.s === 200 && create.d.ok, JSON.stringify(create.d));

  await teacher.req('POST', '/api/teacher/students/import', { text: '2026998,测试班,任务验证学生', defaultPassword: '123456' });
  ok('7 学生登录', (await student.req('POST', '/api/auth/login', { username: '2026998', password: '123456' })).s === 200);
  const sAsg = (await student.req('GET', '/api/assignments')).d.assignments || [];
  ok('8 学生能看到该实验任务', sAsg.some(a => a.problemId === pid && a.published === true),
    sAsg.map(a => a.problemId + ':' + a.published).join(','));

  await teacher.req('POST', '/api/teacher/problems/publish', { ids: [pid], published: false });
  const afterOff = (await teacher.req('GET', '/api/teacher/assignments')).d.problems || [];
  ok('9 关闭对学生发布后，下拉列表仍可选且标记未发布（教师可见状态）',
    afterOff.find(p => p.id === pid)?.published === false, JSON.stringify(afterOff.find(p => p.id === pid)));
} catch (e) {
  fail++; rows.push(`  [ERR ] ${e.message}`);
}

done(fail === 0 ? 0 : 1);
