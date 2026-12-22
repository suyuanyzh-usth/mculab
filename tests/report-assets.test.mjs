/**
 * report-assets.test.mjs — 报告图片拆存 + AI token 统计回归
 * ==================================================================
 * 1) 粘贴截图产生 200KB+ data URL，旧版按 200000 硬截断导致图片乱码；
 *    新版保存时把完整图片拆到 images 字段，正文只留 asset:N，读取时还原。
 * 2) AI 大模型调用统一记录 token 用量，教师后台按日/月/时间段/总统计。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitReportImages, joinReportImages, parseImages } from '../server/report-assets.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 19600 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `mculab-assets-${Date.now()}.db`);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const rows = [];
const ok = (n, c, e = '') => {
  if (c) { pass++; rows.push(`  [PASS] ${n}`); }
  else { fail++; rows.push(`  [FAIL] ${n}${e ? '  → ' + e : ''}`); }
};

/* 纯函数单元测试 */
{
  const png = 'data:image/png;base64,' + 'A'.repeat(260000);
  const jpg = 'data:image/jpeg;base64,' + 'B'.repeat(190000);
  const md = `# 实验报告\n\n![截图1](${png})\n\n结论正确\n\n![截图2](${jpg})`;
  const { body, images } = splitReportImages(md);
  ok('U1 多张大图拆出后正文极短（不超 200000）', body.length < 200 && images.length === 2,
    `body=${body.length} images=${images.length}`);
  ok('U2 正文只留 asset:N 短引用', body.includes('![截图1](asset:0)') && body.includes('![截图2](asset:1)'));
  ok('U3 还原后与原文逐字一致', joinReportImages(body, images) === md);
  ok('U4 解析 images 字段兼容字符串与数组', parseImages(JSON.stringify(images)).length === 2 && parseImages(images).length === 2);
}

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
  env: { ...process.env, MCULAB_DB: DB }, stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', d => log += d);
child.stderr.on('data', d => log += d);
function done(code) {
  try { child.kill(); } catch { }
  for (const s of ['', '-wal', '-shm']) { try { fs.rmSync(DB + s, { force: true }); } catch { } }
  console.log('\n===== 报告图片拆存与 AI Token 统计 =====\n');
  console.log(rows.join('\n'));
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败\n`);
  process.exit(code);
}
let up = false;
for (let i = 0; i < 80; i++) {
  try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch { }
  await new Promise(r => setTimeout(r, 250));
}
if (!up) { console.log('服务启动失败：\n' + log.slice(0, 1200)); done(2); }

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

  // 模拟学生粘贴 3 张大图（合计超过旧 200000 上限）
  const big = [1, 2, 3].map(i => `![截图${i}](data:image/png;base64,${String(i).repeat(120000)})`).join('\n\n');
  const md = `# 实验报告：LCD1602\n\n实验现象如图：\n\n${big}\n\n## 结论\n显示 Welcome。`;
  ok('1 原始报告超 200000（旧版必截断）', md.length > 360000, 'len=' + md.length);

  await teacher.req('POST', '/api/teacher/students/import', { text: '2026990,测试班,图片测试学生', defaultPassword: '123456' });
  ok('2 学生登录', (await student.req('POST', '/api/auth/login', { username: '2026990', password: '123456' })).s === 200);

  const save = await student.req('POST', '/api/reports',
    { problemId: 'led_flow', title: '实验一', content: md, status: 'submitted' });
  ok('3 含多张大图的报告保存成功', save.s === 200, `HTTP ${save.s} ${JSON.stringify(save.d)}`);

  const load = await student.req('GET', '/api/reports?problemId=led_flow');
  ok('4 读回报告与原文逐字一致（图片不乱码）', load.d.report?.content === md,
    `len=${load.d.report?.content?.length} / 期望 ${md.length}`);

  const dbRows = (await teacher.req('GET', '/api/teacher/db-export'));
  ok('5 db-export 可正常导出', dbRows.s === 200);

  const usage = await teacher.req('GET', '/api/teacher/ai-usage?period=all');
  ok('6 AI token 统计接口可用', usage.s === 200 && usage.d.total && Array.isArray(usage.d.byTime) && Array.isArray(usage.d.byKind),
    JSON.stringify(usage.d).slice(0, 160));
} catch (e) {
  fail++; rows.push(`  [ERR ] ${e.message}`);
}
done(fail === 0 ? 0 : 1);
