/**
 * extract_manual_blocks.mjs
 * 从 tools/manual.mjs 的 buildManualHtml() 输出中提取各章 body，
 * 生成 .tmp/manual-blocks.json 供 manual_v2_full.mjs 按 6 大模块重组。
 * 这样模块化手册永远与逐章手册同步，不必手工维护块缓存。
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildManualHtml } from './manual.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = buildManualHtml({ name: '芯跳实验室', version: 'V1.2' });
const body = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));

// 按 <h2> 切章（封面/目录的 h2 也在内，过滤掉无"、"/标题为目录的块）
const chunks = body.split(/(?=<h2>)/).filter(x => x.trim());
const blocks = [];
for (const c of chunks) {
  const m = c.match(/<h2>([^<]+)<\/h2>/);
  if (!m) continue;
  const title = m[1].trim();
  if (!/[一二三四五六七八九十]+、/.test(title)) continue;   // 封面 "用 户 手 册"、目录等
  blocks.push({ idx: blocks.length, title, len: c.length, body: c });
}
fs.writeFileSync(path.join(ROOT, '.tmp', 'manual-blocks.json'), JSON.stringify(blocks));
console.log(`已提取 ${blocks.length} 章 → .tmp/manual-blocks.json`);
console.log('章节:', blocks.map(b => b.title).join(' | '));
