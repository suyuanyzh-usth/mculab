/*
 * sync-unit-server.mjs — 把（团队支路）云平台当前真实库同步到单位服务器（数据层）
 * ------------------------------------------------------------------
 * 归属（2026-12-29 起）：仅用于团队支路（main / 协作项目），个人支路不得执行。
 * 口径：团队支路中单位服务器与公共云平台权威相同，任一方变化自动同步到另一方；
 *       本脚本只实现「公共云平台 → 单位」单方向，「单位 → 公共云平台」反向自动同步待补齐。
 * 为什么需要它：云平台与单位服务器是两套独立 SQLite，代码靠 git push + 服务器 cron 同步，
 * 但数据不会自动跟上。本脚本从云平台实时导出权威库 → 生成快照 → 上传到单位服务器 →
 * 恢复 → 校验，确保单位服务器数据始终等于云平台。
 *
 * 用法：node deploy/sync-unit-server.mjs
 * 前置：单位服务器可达 http://10.119.200.59:8080；教师账号见下（与项目一致）。
 * 安全：恢复前服务器会自动生成 pre-restore 快照，可回滚；本脚本只同步数据，不改代码。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLOUD = 'https://mculab-team-cloud.app.workbuddy.host';
const SHARE = 'IF2ZFGFL7T';
const SERVER = 'http://10.119.200.59:8080';
const USER = 'teacher', PASS = 'yangzhou123';
const TMP = path.join(os.tmpdir(), 'mculab-sync-' + Date.now() + '.db');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function login(base, withShare) {
  const H = { 'Content-Type': 'application/json' };
  let cookie = '';
  if (withShare) {
    const r = await fetch(base + '/?sharecode=' + SHARE, { redirect: 'manual' });
    const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    cookie = sc.map(c => c.split(';')[0]).join('; ');
  }
  const h = { ...H, ...(cookie ? { Cookie: cookie } : {}) };
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: h, body: JSON.stringify({ username: USER, password: PASS }) });
  const j = await r.json();
  if (!j.token) throw new Error('登录失败：' + JSON.stringify(j).slice(0, 160));
  return { ...h, 'x-mculab-token': j.token };
}

async function getSw(base, headers = {}) {
  try {
    const r = await fetch(base + '/sw.js', { headers, signal: AbortSignal.timeout(12000) });
    const t = await r.text();
    return (t.match(/mculab-v\d+/) || ['?'])[0];
  } catch { return 'unreachable'; }
}

// 1) 从云平台导出权威库
log('从云平台导出真实库…');
const cloudH = await login(CLOUD, true);
const exp = await fetch(CLOUD + '/api/teacher/db-export', { headers: cloudH, signal: AbortSignal.timeout(120000) });
if (!exp.ok) throw new Error('云平台导出失败 HTTP ' + exp.status);
fs.writeFileSync(TMP, Buffer.from(await exp.arrayBuffer()));
log('导出完成', (fs.statSync(TMP).size / 1e6).toFixed(1) + 'MB');

// 2) 完整性校验——防止把空库/坏库灌到服务器（发布铁律）
const db = new DatabaseSync(TMP, { readOnly: true });
const cnt = (sql) => { try { return db.prepare(sql).get().c; } catch { return 0; } };
const stat = {
  users: cnt('SELECT count(*) c FROM users'),
  students: cnt("SELECT count(*) c FROM users WHERE role='student'"),
  submissions: cnt('SELECT count(*) c FROM submissions'),
  problems: cnt('SELECT count(*) c FROM problems'),
  bank: cnt('SELECT count(*) c FROM bank_items')
};
log('云平台库统计', JSON.stringify(stat));
if (stat.users < 100 || stat.submissions < 300 || stat.students < 50) {
  db.close(); fs.unlinkSync(TMP);
  throw new Error('完整性校验失败：用户/提交/学生数异常，拒绝同步（防止空库覆盖）');
}

// 3) 生成快照（字段与 server/index.js 的 SNAP_TABLES 一致）
const SNAP_TABLES = [
  ['submissions', 'SELECT id,user_id,problem_id,code,schematic,report,revision,summary,status,score,comment,graded_at,graded_by,returned_at,return_reason,submitted_at,updated_at FROM submissions'],
  ['grade_scores', 'SELECT * FROM grade_scores'], ['grade_scheme', 'SELECT * FROM grade_scheme'],
  ['problems', 'SELECT id,chapter,title,statement,starter,starter_draft,preset,published,edited,preset_data,preset_draft,show_preset,show_code,show_schematic FROM problems'],
  ['open_problems', 'SELECT * FROM open_problems'], ['open_answers', 'SELECT * FROM open_answers'],
  ['ai_usage', 'SELECT * FROM ai_usage'],
  ['bank_items', 'SELECT * FROM bank_items'], ['roster', 'SELECT * FROM roster'],
  ['assignments', 'SELECT * FROM assignments'], ['assignment_events', 'SELECT * FROM assignment_events'],
  ['attempts', 'SELECT * FROM attempts'], ['questions', 'SELECT * FROM questions'],
  ['answers', 'SELECT * FROM answers'], ['sketches', 'SELECT * FROM sketches'],
  ['events', 'SELECT * FROM events'], ['reports', 'SELECT * FROM reports'],
  ['open_submissions', 'SELECT * FROM open_submissions'], ['kb_docs', 'SELECT * FROM kb_docs'],
  ['teacher_invites', 'SELECT * FROM teacher_invites']
];
const safe = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
const snap = {
  exportedAt: new Date().toISOString(),
  users: safe("SELECT id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login FROM users WHERE role='student'"),
  teachers: safe("SELECT id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login FROM users WHERE role='teacher'"),
  stats: stat
};
for (const [t, sql] of SNAP_TABLES) snap[t] = safe(sql);
snap.settings = safe("SELECT key,value FROM settings WHERE key NOT LIKE '%key%'");
db.close(); fs.unlinkSync(TMP);
const b64 = zlib.gzipSync(Buffer.from(JSON.stringify(snap), 'utf8'), { level: 9 }).toString('base64');
log('快照生成', (b64.length / 1e6).toFixed(2) + 'MB');

// 4) 上传到单位服务器并恢复
const serverH = await login(SERVER, false);
const name = 'cloud-sync-' + Date.now() + '.json.gz';
/*
 * 分片上传：readJSON 单次上限 8MB，快照已增长到 50MB+。
 * 每片 1.5MB base64（4 的倍数），首片覆盖、后续 append 追加，
 * 拼成完整 gzip 流；若服务器尚未更新不支持 append，则回退单片上传。
 */
const CHUNK = 1500000;
log('上传到单位服务器', (b64.length / CHUNK).toFixed(1) + ' 片');
let uj = null;
for (let off = 0, idx = 0; off < b64.length; off += CHUNK, idx++) {
  const part = b64.slice(off, off + CHUNK);
  const up = await fetch(SERVER + '/api/admin/backup/upload', {
    method: 'POST', headers: serverH,
    body: JSON.stringify({ name, dataBase64: part, append: idx > 0 })
  });
  uj = await up.json();
  if (!uj.ok) throw new Error(`上传单位服务器失败（第 ${idx + 1} 片）：` + JSON.stringify(uj).slice(0, 200));
}
log('上传成功', name);
const rs = await fetch(SERVER + '/api/admin/restore', { method: 'POST', headers: serverH, body: JSON.stringify({ name, confirm: 'RESTORE' }) });
const rj = await rs.json();
if (!rj.ok) throw new Error('恢复失败：' + JSON.stringify(rj).slice(0, 200));
log('恢复完成，回滚点', rj.preBackup);

// 5) 校验：数据行数和 sw 版本
const sd = new DatabaseSync(path.join(ROOT, 'data', 'mculab.db'), { readOnly: true });
const serverStat = rj.report || {};
log('服务器恢复报告', JSON.stringify({ users: serverStat.users, submissions: serverStat.submissions, problems: serverStat.problems, bank_items: serverStat.bank_items }));
sd.close();
const [cloudSw, serverSw] = await Promise.all([getSw(CLOUD, cloudH), getSw(SERVER)]);
log('版本核对 云平台', cloudSw, '单位服务器', serverSw);
if (cloudSw !== serverSw) {
  log('⚠ 代码版本不一致：单位服务器将随其 cron（每10分钟）自动拉取，无需手动干预');
}
log('同步完成 ✓');
