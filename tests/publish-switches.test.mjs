/**
 * publish-switches.test.mjs — 两层独立公开开关 + 任务级 AI 批改参考代码
 * ==================================================================
 * 实验题目层与实验任务层各自独立控制「公开程序代码 / 公开预设原理图」，
 * 任一层关闭对应内容即不下发给学生，且两层的开关值互不改写；
 * 任务级 ai_ref_code / ai_rubric 仅教师可见，学生端接口绝不返回。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19500 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `mculab-switches-${Date.now()}.db`);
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
  console.log('\n===== 两层独立公开开关与 AI 参考代码 =====\n');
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

  // 题库建题并发布，带两个独立开关
  const b = await teacher.req('POST', '/api/teacher/bank', {
    title: '开关验证题', statement: '初始说明', starter: 'void main(){P1=0x55;}',
    preset: 'minimal', schematicData: '{"version":2,"parts":[],"wires":[],"junctions":[]}',
    published: true, showCode: false, showSchematic: true
  });
  const pid = 'bk_' + b.d.id;
  const pub = await teacher.req('POST', '/api/teacher/bank/publish', { id: b.d.id, mode: 'new', showCode: false, showSchematic: true });
  ok('1 题库发布时两层开关独立传入', pub.s === 200 && pub.d.problemId === pid);

  await teacher.req('POST', '/api/teacher/students/import', { text: '2026997,测试班,开关验证学生', defaultPassword: '123456' });
  ok('2 学生登录', (await student.req('POST', '/api/auth/login', { username: '2026997', password: '123456' })).s === 200);

  const getP = async (c) => (await c.req('GET', '/api/problems')).d.problems.find(x => x.id === pid);
  let sp = await getP(student);
  ok('3 题目层仅关代码：学生无 starter 但有 presetData', sp.starter === '' && !!sp.presetData && sp.showCode === false && sp.showSchematic === true);

  await teacher.req('POST', '/api/teacher/problems/' + pid + '/content', { showCode: true, showSchematic: false });
  sp = await getP(student);
  ok('4 题目层仅关原理图：学生无 presetData/preset 但有 starter', !sp.presetData && !sp.preset && !!sp.starter && sp.showSchematic === false);

  await teacher.req('POST', '/api/teacher/problems/' + pid + '/content', { showCode: true, showSchematic: true });
  const a = await teacher.req('POST', '/api/teacher/assignments', {
    problemId: pid, title: '开关验证任务', requirement: '任务要求', published: true,
    showCode: false, showSchematic: true, aiRefCode: 'void main(){P1=0xAA;}', aiRubric: '检查 P1 输出'
  });
  const aid = a.d.id;
  sp = await getP(student);
  ok('5 任务层仅关代码：学生无 starter 但有 presetData', sp.starter === '' && !!sp.presetData && sp.showCode === false);
  const tAsg = (await teacher.req('GET', '/api/teacher/assignments')).d.assignments.find(x => x.id === aid);
  const sAsg = (await student.req('GET', '/api/assignments')).d.assignments.find(x => x.id === aid);
  ok('6 任务层开关与题目层互不改写', tAsg.showCode === false && tAsg.showSchematic === true);
  ok('7 任务 AI 参考代码仅教师可见', tAsg.aiRefCode === 'void main(){P1=0xAA;}' && tAsg.aiRubric === '检查 P1 输出'
    && !('aiRefCode' in sAsg) && !('aiRubric' in sAsg));

  await teacher.req('POST', '/api/teacher/assignments', {
    id: aid, problemId: pid, title: '开关验证任务', requirement: '任务要求', published: true,
    showCode: true, showSchematic: false
  });
  sp = await getP(student);
  ok('8 任务层仅关原理图：学生无 presetData 但有 starter', !sp.presetData && !sp.preset && !!sp.starter && sp.showSchematic === false);

  const gb = (await teacher.req('GET', '/api/gradebook')).d;
  ok('9 成绩册返回任务级 AI 参考摘要', (gb.aiTasks || []).some(t => t.id === aid && t.hasAiRef === true), JSON.stringify(gb.aiTasks));

  const stmt = await teacher.req('POST', '/api/teacher/problems/' + pid + '/content', { statement: '教师新写的题目要求' });
  ok('10 教师可直接在实验题目页维护题目要求', stmt.s === 200 && stmt.d.statement === '教师新写的题目要求');
  ok('11 学生看到更新后的题目要求', (await getP(student)).statement === '教师新写的题目要求');
} catch (e) {
  fail++; rows.push(`  [ERR ] ${e.message}`);
}
done(fail === 0 ? 0 : 1);
