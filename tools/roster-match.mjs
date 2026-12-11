#!/usr/bin/env node
/*
 * tools/roster-match.mjs —— 学生名单匹配补全（直接操作本地 SQLite 库）
 *
 * 用途：把"学生自己五花八门注册的账号"与教务名单对齐——按名单逐行匹配平台学生
 *       （学号一致 → 账号即学号 → 账号含学号 → 姓名唯一一致 → 账号即姓名），
 *       命中则补 学号/姓名/班级；**账号与密码绝不改动**，学生仍可用自己的账号登录，
 *       补全后也可用学号或姓名登录（server 侧已支持）。
 *
 * 用法：
 *   node tools/roster-match.mjs --csv 名单.csv            # 预演，只打印报告
 *   node tools/roster-match.mjs --csv 名单.csv --apply    # 真正写库
 *   node tools/roster-match.mjs --csv 名单.csv --db data/mculab.db --apply
 *
 * CSV 格式：每行 `学号,姓名,班级`（逗号或制表符分隔；有无表头都可，自动跳过表头行）。
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const csvPath = get('--csv');
const dbPath = get('--db', 'data/mculab.db');
const APPLY = args.includes('--apply');
if (!csvPath) { console.log('用法: node tools/roster-match.mjs --csv 名单.csv [--db data/mculab.db] [--apply]'); process.exit(1); }

const norm = (x) => String(x || '').replace(/\s+/g, '');
const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/).filter(l => l.trim());
const roster = [];
for (const line of lines) {
  const cells = line.split(/[,\t]/).map(x => x.trim());
  if (cells.length < 2) continue;
  const [no, name, cls = ''] = cells;
  if (!/^\d{6,}$/.test(no)) continue;   // 跳过表头/无效行
  roster.push({ no, name, cls });
}
console.log(`名单解析：${roster.length} 条（来自 ${csvPath}）`);

const db = new DatabaseSync(dbPath);
const students = db.prepare("SELECT * FROM users WHERE role='student'").all();
console.log(`平台学生账号：${students.length} 个`);

const byNo = new Map(), byName = new Map();
for (const s of students) {
  if (s.student_no) byNo.set(norm(s.student_no), s);
  if (s.name) { const a = byName.get(norm(s.name)) || []; a.push(s); byName.set(norm(s.name), a); }
}
const matched = [], ambiguous = [], unmatched = [], used = new Set();
for (const r of roster) {
  let hit = null, how = '';
  if (byNo.has(r.no)) { hit = byNo.get(r.no); how = '学号一致'; }
  if (!hit) { const x = students.find(s => norm(s.username) === r.no); if (x) { hit = x; how = '账号即学号'; } }
  if (!hit) { const x = students.find(s => norm(s.username).includes(r.no)); if (x) { hit = x; how = '账号含学号'; } }
  if (!hit && r.name) {
    const a = byName.get(norm(r.name)) || [];
    if (a.length === 1) { hit = a[0]; how = '姓名一致'; }
    else if (a.length > 1) { ambiguous.push({ ...r, candidates: a.map(x => x.username), note: '平台内重名' }); continue; }
  }
  if (!hit && r.name) { const x = students.find(s => norm(s.username) === norm(r.name)); if (x) { hit = x; how = '账号即姓名'; } }
  if (!hit) { unmatched.push(r); continue; }
  if (used.has(hit.id)) { ambiguous.push({ ...r, candidates: [hit.username], note: '同一账号被多行名单命中' }); continue; }
  used.add(hit.id);
  matched.push({ username: hit.username, how, ...r, before: { no: hit.student_no || '', name: hit.name || '', cls: hit.class_name || '' } });
}
const byHow = {};
for (const m of matched) byHow[m.how] = (byHow[m.how] || 0) + 1;
console.log(`\n命中 ${matched.length} | 匹配方式 ${JSON.stringify(byHow)}`);
if (ambiguous.length) { console.log(`\n需人工确认 ${ambiguous.length}：`); for (const a of ambiguous) console.log(`  ${a.no} ${a.name} -> ${a.candidates.join(', ')}（${a.note}）`); }
if (unmatched.length) { console.log(`\n名单中无对应账号 ${unmatched.length}：`); for (const u of unmatched) console.log(`  ${u.no} ${u.name} ${u.cls}`); }
const rest = students.filter(s => !used.has(s.id));
if (rest.length) console.log(`\n平台有但名单无（不动） ${rest.length}：${rest.slice(0, 30).map(s => s.username).join(', ')}${rest.length > 30 ? ' …' : ''}`);

if (APPLY) {
  const upd = db.prepare('UPDATE users SET student_no=?, name=?, class_name=? WHERE id=?');
  let n = 0;
  for (const m of matched) {
    const s = students.find(x => x.username === m.username);
    if (!s) continue;
    upd.run(m.no || s.student_no || '', m.name || s.name || '', m.cls || s.class_name || '', s.id);
    n++;
  }
  console.log(`\n已写入 ${n} 个学生的 学号/姓名/班级（账号与密码未改动）`);
  console.log('学生现在可以用「自己的账号」「学号」或「姓名」登录（密码不变）。');
} else {
  console.log('\n预演模式：未写库。确认无误后加 --apply 再执行。');
}
