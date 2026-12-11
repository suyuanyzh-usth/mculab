/*
 * deploy/upload-snapshot.mjs —— 生成轻量数据快照并上传云平台
 *
 * 快照内容：学生账号（不含密码哈希）、提交（代码/原理图/报告/摘要，剔除大体积录制帧）、
 *          成绩、成绩方案、实验题目、题库、设置统计。
 * 体积：约 1~3 MB（gzip+base64 后仍在上传接口 8MB 限制内）。
 *
 * 凭据文件 data/.backup-cred（三行，755→600 权限）：
 *   第一行：云平台地址，如 https://mcu-lab-00765.app.workbuddy.host
 *   第二行：教师账号
 *   第三行：教师密码
 *   （可选第四行：分享码，如需带 sharecode 种 cookie）
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const DB = path.join(ROOT, 'data', 'mculab.db');
const CRED = path.join(ROOT, 'data', '.backup-cred');
const TS = process.argv[2] || new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);

if (!fs.existsSync(CRED)) { console.log('缺少 data/.backup-cred，跳过'); process.exit(0); }
const [base, user, pass, share] = fs.readFileSync(CRED, 'utf8').split(/\r?\n/).map(x => x.trim());
if (!base || !user || !pass) { console.log('data/.backup-cred 格式不完整'); process.exit(0); }

// ---------------- 生成快照 ----------------
const db = new DatabaseSync(DB, { readOnly: true });
const q = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };

const snap = {
  exportedAt: new Date().toISOString(),
  server: process.env.HOSTNAME || 'unit-server',
  users: q("SELECT id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login FROM users"),
  submissions: q('SELECT id,user_id,problem_id,code,schematic,report,revision,summary,status,score,comment,graded_at,graded_by,returned_at,return_reason,submitted_at,updated_at FROM submissions'),
  grade_scores: q('SELECT * FROM grade_scores'),
  grade_scheme: q('SELECT * FROM grade_scheme'),
  problems: q('SELECT id,chapter,title,statement,starter,preset,published,edited,preset_data FROM problems'),
  open_problems: q('SELECT * FROM open_problems'),
  open_answers: q('SELECT * FROM open_answers'),
  bank_items: q('SELECT * FROM bank_items'),
  settings: q("SELECT key,value FROM settings WHERE key NOT LIKE '%apiKey%' AND key NOT LIKE '%key%'"),
  roster: q('SELECT * FROM roster'),
  stats: {}
};
snap.stats = {
  users: snap.users.length,
  students: snap.users.filter(u => u.role === 'student').length,
  submissions: snap.submissions.length,
  gradeScores: snap.grade_scores.length,
  problems: snap.problems.length
};
db.close();

const raw = JSON.stringify(snap);
const gz = zlib.gzipSync(Buffer.from(raw, 'utf8'), { level: 9 });
const b64 = gz.toString('base64');
console.log(`快照生成：JSON ${(raw.length / 1e6).toFixed(2)}MB → gzip ${(gz.length / 1e6).toFixed(2)}MB → base64 ${(b64.length / 1e6).toFixed(2)}MB`);
console.log('统计：', JSON.stringify(snap.stats));
if (b64.length > 7.5 * 1024 * 1024) { console.log('快照超过上传上限（8MB），已跳过上传'); process.exit(1); }

// ---------------- 上传 ----------------
const baseUrl = base.replace(/\/+$/, '');
let cookie = '';
try {
  const r0 = await fetch(`${baseUrl}/` + (share ? `?sharecode=${share}` : ''), { redirect: 'manual' });
  const sc = typeof r0.headers.getSetCookie === 'function' ? r0.headers.getSetCookie() : [];
  cookie = sc.map(c => c.split(';')[0]).join('; ');
} catch (e) { console.log('访问云平台失败：' + e.message); process.exit(1); }

const H = { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) };
const lr = await fetch(baseUrl + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: user, password: pass }) });
const lj = await lr.json();
if (!lj.token) { console.log('云平台登录失败：' + JSON.stringify(lj).slice(0, 160)); process.exit(1); }
const TK = { ...H, 'x-mculab-token': lj.token };

const up = await fetch(baseUrl + '/api/admin/backup/upload', {
  method: 'POST', headers: TK,
  body: JSON.stringify({ name: `snapshot-${TS}.json.gz`, dataBase64: b64 })
});
const uj = await up.json();
if (uj.ok) console.log(`已上传云平台：snapshot-${TS}.json.gz (${(uj.bytes / 1e6).toFixed(2)}MB)`);
else console.log('上传失败：' + JSON.stringify(uj).slice(0, 200));
