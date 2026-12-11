/*
 * tools/restore-snapshot.mjs —— 灾备恢复：从云平台下载最近快照并写回本地库
 *
 * 场景：单位服务器宕机/重装 → 在任意装有 Node 22 的环境：
 *   1) 克隆代码、准备空 data/ 目录；
 *   2) 配好 data/.backup-cred（见 deploy/README-备份.md）；
 *   3) 运行本脚本恢复数据，再启动服务即可。
 *
 * 用法：
 *   node tools/restore-snapshot.mjs                 # 使用云平台上最新的快照
 *   node tools/restore-snapshot.mjs --name xxx.json.gz
 *   node tools/restore-snapshot.mjs --db data/mculab.db
 *
 * 安全：只替换学生与业务数据，**教师账号保留**（先有教师账号才能登录）；
 *       恢复前会把当前库导出到 data/backups/pre-offline-restore-<时间>.json.gz。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DB_PATH = get('--db', 'data/mculab.db');
const ROOT = path.resolve(import.meta.dirname, '..');
const CRED = path.join(ROOT, 'data', '.backup-cred');

if (!fs.existsSync(CRED)) { console.log('缺少 data/.backup-cred（云平台地址/账号/密码）'); process.exit(1); }
const [base, user, pass, share] = fs.readFileSync(CRED, 'utf8').split(/\r?\n/).map(x => x.trim());
const baseUrl = (base || '').replace(/\/+$/, '');

// 1) 登录云平台
let cookie = '';
try {
  const r0 = await fetch(baseUrl + '/' + (share ? `?sharecode=${share}` : ''), { redirect: 'manual' });
  const sc = typeof r0.headers.getSetCookie === 'function' ? r0.headers.getSetCookie() : [];
  cookie = sc.map(c => c.split(';')[0]).join('; ');
} catch (e) { console.log('访问云平台失败：' + e.message); process.exit(1); }
const H = { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) };
const lj = await (await fetch(baseUrl + '/api/auth/login', { method: 'POST', headers: H, body: JSON.stringify({ username: user, password: pass }) })).json();
if (!lj.token) { console.log('云平台登录失败：' + JSON.stringify(lj).slice(0, 150)); process.exit(1); }
const TK = { ...H, 'x-mculab-token': lj.token };

// 2) 选快照
let name = get('--name', '');
if (!name) {
  const list = await (await fetch(baseUrl + '/api/admin/backups', { headers: TK })).json();
  const files = (list.files || []).filter(f => /^snapshot-.*\.json\.gz$/.test(f.name));
  if (!files.length) { console.log('云平台上没有快照（snapshot-*.json.gz）'); process.exit(1); }
  name = files[0].name;
  console.log('使用最新快照：' + name + '（' + new Date(files[0].mtime).toLocaleString() + '）');
}

// 3) 下载并解压
const r = await fetch(baseUrl + '/api/admin/backup/' + encodeURIComponent(name), { headers: TK });
if (!r.ok) { console.log('下载失败：' + r.status); process.exit(1); }
const gz = Buffer.from(await r.arrayBuffer());
const snap = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
console.log(`快照内容：学生 ${snap.users ? snap.users.length : 0} 个、提交 ${snap.submissions ? snap.submissions.length : 0} 条、成绩 ${snap.grade_scores ? snap.grade_scores.length : 0} 条`);

// 4) 先导出当前库（可回滚）
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
const bdir = path.join(ROOT, 'data', 'backups');
fs.mkdirSync(bdir, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
const safe = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
const pre = {
  exportedAt: new Date().toISOString(),
  users: safe("SELECT id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login FROM users WHERE role='student'"),
  submissions: safe('SELECT * FROM submissions'),
  grade_scores: safe('SELECT * FROM grade_scores')
};
const preName = 'pre-offline-restore-' + stamp + '.json.gz';
fs.writeFileSync(path.join(bdir, preName), zlib.gzipSync(Buffer.from(JSON.stringify(pre), 'utf8')));
console.log('已备份当前数据到 data/backups/' + preName);

// 5) 事务写回（教师保留）
const cols = (rows) => rows.length ? Object.keys(rows[0]) : [];
const ins = (table, rows) => {
  if (!rows || !rows.length) return 0;
  const cs = cols(rows);
  const st = db.prepare(`INSERT OR REPLACE INTO ${table} (${cs.join(',')}) VALUES (${cs.map(() => '?').join(',')})`);
  let n = 0;
  for (const row of rows) { st.run(...cs.map(c => row[c] === undefined ? null : row[c])); n++; }
  return n;
};
const report = {};
db.exec('BEGIN');
try {
  db.exec("DELETE FROM users WHERE role='student'");
  report.users = ins('users', snap.users || []);
  db.exec('DELETE FROM grade_scores'); db.exec('DELETE FROM submissions');
  report.submissions = ins('submissions', snap.submissions || []);
  report.grade_scores = ins('grade_scores', snap.grade_scores || []);
  for (const t of ['problems', 'open_problems', 'open_answers', 'bank_items', 'roster']) {
    if (Array.isArray(snap[t]) && snap[t].length) {
      try { db.exec(`DELETE FROM ${t}`); } catch { }
      report[t] = ins(t, snap[t]);
    }
  }
  if (snap.grade_scheme && snap.grade_scheme.length) {
    const sc = snap.grade_scheme[0];
    db.prepare('UPDATE grade_scheme SET name=?, pass_score=?, decimals=?, stages=?, items=?, updated_at=? WHERE id=1')
      .run(sc.name || '成绩方案', sc.pass_score ?? 60, sc.decimals ?? 0, sc.stages || '[]', sc.items || '[]', new Date().toLocaleString('sv-SE'));
  }
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch { }
  console.log('恢复失败已回滚：' + e.message); process.exit(1);
}
db.close();
console.log('恢复完成：' + JSON.stringify(report));
console.log('学生账号（含密码）与业务数据已替换；教师账号未动。启动服务即可使用。');
