/**
 * bank-publish.test.mjs — 题库「发布为实验」必须携带手绘原理图
 * ==================================================================
 * 回归场景（教师同事的真实困惑）：
 *   在题库画好原理图（存 schematic_data）、写好代码（存 starter），
 *   点「发布为实验」后学生端应能直接拿到这张图和代码。
 * 历史 bug：发布 SQL 只写 preset（内置键），没写 preset_data。
 *   手绘图条目 preset 为空 → 学生载入原理图得到空白画布。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19400 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `mculab-bankpub-${Date.now()}.db`);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
  env: { ...process.env, MCULAB_DB: DB }, stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', d => log += d);
child.stderr.on('data', d => log += d);
function done(code) {
  try { child.kill(); } catch { }
  try { fs.rmSync(DB, { force: true }); } catch { }
  console.log(`\n通过 ${pass} / 失败 ${fail}`);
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

  // 一张最小的手绘原理图 JSON：一个按键 + 一条导线，preset 键留空
  const drawn = JSON.stringify({
    parts: [{ id: 'k1', type: 'key', x: 4, y: 3, rot: 0, props: { text: '启动' } }],
    wires: [{ vertices: [{ comp: 'k1', pin: 0 }, { x: 8, y: 3 }] }],
    junctions: []
  });
  const save = await teacher.req('POST', '/api/teacher/bank',
    { title: '李老师实物板', statement: '焊接实物配套的电路', starter: 'void main(){while(1){}}', schematicData: drawn, preset: '', published: true });
  ok('1 题库条目保存（含手绘原理图）', save.s === 200 && !!save.d.id, JSON.stringify(save.d));
  const bankId = save.d.id;

  const pub = await teacher.req('POST', '/api/teacher/bank/publish', { id: bankId, mode: 'new', showPreset: true });
  ok('2 发布为实验成功', pub.s === 200 && pub.d.problemId === 'bk_' + bankId, JSON.stringify(pub.d));

  // 教师侧读回：problems.preset_data 应等于手绘图
  const tList = await teacher.req('GET', '/api/problems');
  const tp = (tList.d.problems || []).find(p => p.id === 'bk_' + bankId);
  ok('3 教师端读回 presetData 含手绘图', !!tp && tp.presetData === drawn,
    tp ? 'presetData 长度 ' + (tp.presetData || '').length + ' / 期望 ' + drawn.length : '未找到实验');

  // 导入一个学生并登录，确认学生端也能拿到图（关键：学生是最终使用者）
  await teacher.req('POST', '/api/teacher/students/import', { text: '2026999,测试班,发布验证学生', defaultPassword: '123456' });
  ok('4 学生登录', (await student.req('POST', '/api/auth/login', { username: '2026999', password: '123456' })).s === 200);
  const sList = await student.req('GET', '/api/problems');
  const sp = (sList.d.problems || []).find(p => p.id === 'bk_' + bankId);
  ok('5 学生能看到该已发布实验', !!sp);
  ok('6 学生端 presetData = 手绘图（核心回归）', !!sp && sp.presetData === drawn,
    sp ? 'presetData=' + JSON.stringify((sp.presetData || '').slice(0, 60)) : '未找到');
  ok('7 学生端 starter 一并带出', !!sp && sp.starter === 'void main(){while(1){}}');

  // 重复发布（教师补画后刷新）：应覆盖更新 preset_data
  const drawn2 = JSON.stringify({ parts: [{ id: 'k1', type: 'key', x: 4, y: 3, rot: 0, props: { text: '停止' } }], wires: [], junctions: [] });
  await teacher.req('POST', '/api/teacher/bank', { id: bankId, title: '李老师实物板', schematicData: drawn2 });
  await teacher.req('POST', '/api/teacher/bank/publish', { id: bankId, mode: 'new', showPreset: true });
  const sList2 = await student.req('GET', '/api/problems');
  const sp2 = (sList2.d.problems || []).find(p => p.id === 'bk_' + bankId);
  ok('8 重新发布后手绘图被刷新', !!sp2 && sp2.presetData === drawn2);
} catch (e) {
  ok('测试执行异常', false, e.stack || e.message);
}
done(fail ? 1 : 0);
