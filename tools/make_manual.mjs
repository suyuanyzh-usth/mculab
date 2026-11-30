#!/usr/bin/env node
/**
 * tools/make_manual.mjs — 把 docs/ 下的 Markdown 手册生成为 .docx
 *
 * 复用前端 public/js/ui/exports.js 里的 docx 写入器（零依赖：自己拼
 * [Content_Types].xml / word/document.xml 再用自制 zip 打包），
 * 这样"平台里导出报告"和"命令行生成手册"用的是同一套排版逻辑，
 * 不会出现网页导出正常、命令行生成的文件打不开这种事。
 *
 * 用法：
 *   node tools/make_manual.mjs                       # 生成 docs/实验一-LED流水灯-指导书.docx
 *   node tools/make_manual.mjs docs/xxx.md out.docx
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocxBlob } from '../public/js/ui/exports.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const src = process.argv[2] || 'docs/实验一-LED流水灯-指导书.md';
const out = process.argv[3] || src.replace(/\.md$/i, '.docx');
const srcPath = path.resolve(ROOT, src);
const outPath = path.resolve(ROOT, out);

if (!fs.existsSync(srcPath)) {
  console.error('找不到 Markdown：' + srcPath);
  process.exit(1);
}

const md = fs.readFileSync(srcPath, 'utf8');
// 第一行 # 标题作为文档标题；其后的 "**课程**：…" 之类作为抬头信息
const lines = md.split('\n');
const titleLine = lines.find(l => /^#\s+/.test(l)) || '# 实验指导书';
const title = titleLine.replace(/^#\s+/, '').trim();
const body = md.replace(titleLine, '').replace(/^\s*\n/, '');

const blob = buildDocxBlob({ title, meta: [], body });
const buf = Buffer.from(await blob.arrayBuffer());
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, buf);
console.log(`✓ 已生成 ${path.relative(ROOT, outPath)}（${(buf.length / 1024).toFixed(1)} KB）`);
