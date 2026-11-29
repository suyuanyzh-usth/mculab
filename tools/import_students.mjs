#!/usr/bin/env node
/**
 * tools/import_students.mjs —— 命令行导入班级-学生名单
 *
 * 用途：教师手上只有一份 txt/csv 名单、又不想在网页上点来点去时，
 * 可以直接对某个数据库文件执行导入（包括从 Render / 云平台下载下来的 .db）。
 *
 * 用法：
 *   node tools/import_students.mjs 学生名单.txt
 *   node tools/import_students.mjs 名单.csv --db data/mculab.db --pwd 123456
 *   node tools/import_students.mjs 名单.txt --dry-run          # 只看解析结果，不写库
 *   node tools/import_students.mjs 名单.txt --reset-existing   # 已存在的账号也重置密码
 *
 * 支持的列（有表头就按表头，没有则按 学号,姓名,班级,密码 的顺序）：
 *   学号 / 姓名 / 班级 / 初始密码
 *
 * 只有"班级 + 姓名"两列的名单也能导：这种名单无法预建账号（没有学号当账号名），
 * 会写进 roster 快照，学生自助注册时按「班级 + 姓名」核对 —— 与网页端导入完全一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB, parseStudentTable } from '../server/db.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function arg(name, def = null) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return def;
}
const flag = (name) => process.argv.includes('--' + name);

const file = process.argv[2];
if (!file || file.startsWith('--')) {
  console.log(`用法：node tools/import_students.mjs <名单文件> [--db 路径] [--pwd 初始密码] [--reset-existing] [--dry-run]`);
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error('找不到文件：' + file);
  process.exit(1);
}

const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const { rows, header } = parseStudentTable(text);
if (!rows.length) {
  console.error('没有解析出任何学生记录。请确认每行至少有"姓名"或"学号"。');
  process.exit(1);
}

const withNo = rows.filter(r => r.studentNo).length;
const byClass = new Map();
for (const r of rows) byClass.set(r.className || '(未填班级)', (byClass.get(r.className || '(未填班级)') || 0) + 1);

console.log('解析结果：');
console.log('  表头        ', header.join(' | ') || '(无表头)');
console.log('  记录数      ', rows.length);
console.log('  带学号      ', withNo);
console.log('  按班级      ', [...byClass].map(([k, v]) => `${k}: ${v}`).join('，'));
console.log('  首行样例    ', JSON.stringify(rows[0]));

if (!withNo) {
  console.log('\n注意：这份名单没有学号列。不会预建账号，只写入名单快照；');
  console.log('      学生需在注册页填写「班级 + 姓名」，平台据此核对（匹配项会自动切到 班级+姓名）。');
}

if (flag('dry-run')) {
  console.log('\n--dry-run：未写入数据库。');
  process.exit(0);
}

const dbPath = path.resolve(arg('db', path.join(ROOT, 'data', 'mculab.db')));
if (!fs.existsSync(dbPath)) {
  console.error('数据库不存在：' + dbPath);
  console.error('如果目标库在 Render / 云平台上，请先把该库下载到本地，再用 --db 指过去。');
  process.exit(1);
}
const db = new DB(dbPath);
const r = db.importStudents(rows, {
  defaultPassword: arg('pwd', '123456'),
  resetExisting: flag('reset-existing')
});
db.logEvent(null, 'import_students_cli', { file: path.basename(file), ...r });

console.log('\n导入完成：');
console.log('  新建账号    ', r.created);
console.log('  重置密码    ', r.updated);
console.log('  跳过        ', r.skipped);
console.log('  仅入名单    ', r.rosterOnly);
console.log('  名单总条数  ', r.rosterCount);
if (r.errors.length) console.log('  错误        ', r.errors.slice(0, 5).join('; '));
db.close();
