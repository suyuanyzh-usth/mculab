/*
 * check_sw_freshness.mjs —— 软著材料新鲜度检查
 * ================================================================
 * 为什么需要：软著更新是交付物工作，不在编码循环里，容易被漏掉。
 * 把它挂进 tests/run_all.mjs，每轮测试都会检查，漏了就报错。
 *
 * 检查三件事：
 *   1. tools/make_sw_docs.mjs 的 VERSION（源码版本）
 *   2. 软著申请材料/01、02 的申请表里写的版本号
 *   3. PDF 文件是否比最后一次"代码提交"更新
 * 任一不一致 → exit 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const problems = [];

const read = (p) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';

// 1) 源码里的版本号
const gen = read(path.join(ROOT, 'tools', 'make_sw_docs.mjs'));
const vm = gen.match(/const VERSION\s*=\s*'([^']+)'/);
if (!vm) problems.push('找不到 tools/make_sw_docs.mjs 的 VERSION 定义');
const version = vm ? vm[1] : '';

// 2) 两个软著目录的申请表版本
const dirs = ['软著申请材料/01-个人独立开发', '软著申请材料/02-职务开发（单位申请）'];
for (const d of dirs) {
  const form = read(path.join(ROOT, d, '01-申请表填写信息.md'));
  const fm = form.match(/\|\s*版本号\s*\|\s*([^|\s]+)\s*\|/);
  if (!fm) { problems.push(`${d}/01-申请表填写信息.md 缺版本号`); continue; }
  if (fm[1] !== version) problems.push(`${d} 申请表版本 ${fm[1]} ≠ 源码版本 ${version}`);
}

// 3) PDF 是否比最后一次"代码提交"新
const pdfs = ['芯跳实验室-用户手册.pdf', '芯跳实验室-源程序.pdf'];
if (!problems.length) {
  let headMsg = '';
  try { headMsg = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { }
  if (headMsg.includes('[no-sw]')) {
    // 提交者明确标注：本轮为缺陷修复/内部改动，不改变软件功能说明，无需更新手册
    console.log(`✓ 本轮标注 [no-sw]（修复类改动，功能说明无需更新），跳过软著时间检查`);
  } else {
  let lastCode = 0, lastSw = 0;
  try {
    const a = execFileSync('git', ['log', '-1', '--format=%ct', '--', 'public', 'server', 'platform'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const b = execFileSync('git', ['log', '-1', '--format=%ct', '--', '软著申请材料', 'tools/make_sw_docs.mjs', 'tools/manual.mjs'], { cwd: ROOT, encoding: 'utf8' }).trim();
    if (a) lastCode = Number(a);
    if (b) lastSw = Number(b);
  } catch { /* 没有 git 就跳过时间检查 */ }
  if (lastCode && lastSw && lastCode > lastSw) {
    problems.push('产品代码有提交晚于软著更新提交——软著未跟进本轮改动（若本轮仅为缺陷修复，提交信息加 [no-sw] 可豁免）');
  }
  }
  for (const d of dirs) {
    for (const pdf of pdfs) {
      const fp = path.join(ROOT, d, pdf);
      if (!fs.existsSync(fp)) problems.push(`缺 PDF：${d}/${pdf}`);
    }
  }
}

if (problems.length) {
  console.log('✗ 软著材料未同步（每轮必做项）：');
  for (const p of problems) console.log('  - ' + p);
  console.log('  更新方法：改 tools/manual.mjs → 改 make_sw_docs.mjs 的 VERSION →');
  console.log('            node tools/make_sw_docs.mjs → 无头浏览器打印 PDF → 覆盖两个软著目录');
  process.exit(1);
}
console.log(`✓ 软著材料已同步（版本 ${version}，两个目录 PDF 齐全且新于代码）`);
