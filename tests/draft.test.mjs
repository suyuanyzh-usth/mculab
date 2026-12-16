/**
 * draft.test.mjs — 预设「只保存不发布」草稿流程
 * ==================================================================
 * 教师保存草稿后学生端看不到，直到教师显式发布草稿。
 * 覆盖原理图草稿(presetDraft)与代码草稿(starterDraft)两条路径。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19500 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `mculab-draft-${Date.now()}.db`);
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
  // 取一个已有实验作为目标
  const list0 = await teacher.req('GET', '/api/problems');
  const target = (list0.d.problems || [])[0];
  const pid = target.id;
  const origPreset = target.presetData || '', origStarter = target.starter || '';

  const draftSch = '{"version":2,"parts":[{"id":"x","type":"key","x":1,"y":1}],"wires":[],"junctions":[]}';
  const draftCode = '// 草稿代码\nvoid main(){}';

  // 1) 教师保存草稿
  const s1 = await teacher.req('POST', `/api/teacher/problems/${pid}/content`, {
    presetDraft: draftSch, starterDraft: draftCode
  });
  ok('1 保存草稿成功', s1.s === 200 && s1.d.presetDraft === draftSch && s1.d.starterDraft === draftCode, JSON.stringify(s1.d).slice(0, 160));
  ok('2 保存草稿不改变已发布 presetData', s1.d.presetData === origPreset, 'presetData=' + (s1.d.presetData || '').slice(0, 40));

  // 3) 教师能看到草稿
  const tl = await teacher.req('GET', '/api/problems');
  const tp = tl.d.problems.find(x => x.id === pid);
  ok('3 教师端可见草稿', tp.presetDraft === draftSch && tp.starterDraft === draftCode);

  // 4) 学生建号登录
  await teacher.req('POST', '/api/teacher/students/import', { text: '2027998,草稿班,草稿学生', defaultPassword: '123456' });
  ok('4 学生登录', (await student.req('POST', '/api/auth/login', { username: '2027998', password: '123456' })).s === 200);
  const sl = await student.req('GET', '/api/problems');
  const sp = sl.d.problems.find(x => x.id === pid);
  ok('5 学生端看不到草稿字段', sp && sp.presetDraft === '' && sp.starterDraft === '');
  ok('6 学生端看到的仍是旧 presetData', sp && (sp.presetData || '') === origPreset);

  // 7) 教师发布草稿
  const pub = await teacher.req('POST', `/api/teacher/problems/${pid}/content`, { publishDraft: true });
  ok('7 发布草稿成功', pub.s === 200 && pub.d.presetData === draftSch && pub.d.starter === draftCode, JSON.stringify(pub.d).slice(0, 200));
  ok('8 发布后草稿被清空', pub.d.presetDraft === '' && pub.d.starterDraft === '');

  // 9) 学生端拿到新内容
  const sl2 = await student.req('GET', '/api/problems');
  const sp2 = sl2.d.problems.find(x => x.id === pid);
  ok('9 学生端拿到发布后的 presetData', sp2 && sp2.presetData === draftSch);
  ok('10 学生端拿到发布后的 starter', sp2 && sp2.starter === draftCode);

  // 11) 丢弃草稿路径：再存草稿然后 reset what=draft
  await teacher.req('POST', `/api/teacher/problems/${pid}/content`, { presetDraft: '{"parts":[]}', starterDraft: '//x' });
  const dis = await teacher.req('POST', `/api/teacher/problems/${pid}/reset`, { what: 'draft' });
  const tl2 = await teacher.req('GET', '/api/problems');
  const tp2 = tl2.d.problems.find(x => x.id === pid);
  ok('11 丢弃草稿不影响已发布内容', dis.s === 200 && tp2.presetDraft === '' && tp2.starterDraft === '' && tp2.presetData === draftSch);
} catch (e) {
  ok('测试执行异常', false, e.stack || e.message);
}
done(fail ? 1 : 0);
