/*
 * report-doc.js — 实验报告的"富文本编辑器 ↔ Markdown"转换
 *
 * 为什么需要这一层：
 *   报告要导出成 Markdown / docx / PDF，存储格式一直用 Markdown 最方便；
 *   但用 textarea 写 Markdown，插图只能在正文里塞一长串 base64，学生根本没法继续写。
 *   所以编辑器换成 contenteditable：正文里直接看到图片，保存/导出时再转回 Markdown。
 *
 * 支持的子集（够写实验报告）：
 *   标题 # ~ ###、无序/有序列表、段落换行、图片、行内代码、加粗。
 *   其余格式（表格、引用、脚注）在转换时会被降级为纯文本，不会丢内容。
 */

/** Markdown → HTML（用于把已有报告灌进富文本编辑器） */
export function markdownToHtml(md) {
  if (!md) return '';
  let s = String(md).replace(/\r\n?/g, '\n');
  const out = [];
  const lines = s.split('\n');
  let listOpen = null;   // 'ul' | 'ol'

  const closeList = () => { if (listOpen) { out.push(`</${listOpen}>`); listOpen = null; } };
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const inline = (t) => esc(t)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();

    // 图片定义行（[img1]: data:...）—— 富文本里不需要，直接跳过
    if (/^\[[\w-]+\]:\s*data:image\//.test(t)) continue;

    // 图片：![说明](url) 或 ![说明|WxH](url)
    let m = /^!\[([^\]]*)\]\((data:image\/[^)\s]+|https?:\/\/[^)\s]+)\)\s*$/.exec(t);
    if (m) {
      closeList();
      const dim = /\|(\d{2,5})x(\d{2,5})\s*$/.exec(m[1] || '');
      const w = dim ? Number(dim[1]) : 0;
      const h = dim ? Number(dim[2]) : 0;
      const style = w ? ` style="width:${Math.min(w, 720)}px;max-width:100%"` : ' style="max-width:100%"';
      out.push(`<p><img src="${m[2]}" data-w="${w}" data-h="${h}"${style}></p>`);
      continue;
    }

    // 标题
    m = /^(#{1,4})\s+(.*)$/.exec(t);
    if (m) {
      closeList();
      const lvl = Math.min(3, m[1].length);
      out.push(`<h${lvl + 1}>${inline(m[2])}</h${lvl + 1}>`);
      continue;
    }

    // 列表
    m = /^[-*+]\s+(.*)$/.exec(t);
    if (m) {
      if (listOpen !== 'ul') { closeList(); out.push('<ul>'); listOpen = 'ul'; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    m = /^\d+[.)]\s+(.*)$/.exec(t);
    if (m) {
      if (listOpen !== 'ol') { closeList(); out.push('<ol>'); listOpen = 'ol'; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }

    closeList();
    if (!t) { out.push('<p><br></p>'); continue; }
    // 普通段落：行内格式 + 保留软换行
    out.push(`<p>${inline(t)}</p>`);
  }
  closeList();
  return out.join('\n');
}

/** HTML（编辑器当前内容）→ Markdown（存储 / 导出用） */
export function htmlToMarkdown(root) {
  if (!root) return '';
  const blocks = [];

  const walk = (node) => {
    for (const el of node.children) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'ul' || tag === 'ol') {
        const items = [...el.querySelectorAll(':scope > li')].map((li, i) =>
          (tag === 'ol' ? `${i + 1}. ` : '- ') + inlineOf(li));
        blocks.push(items.join('\n'));
        continue;
      }
      if (tag === 'pre') {
        blocks.push('```\n' + el.textContent.replace(/\n+$/, '') + '\n```');
        continue;
      }
      if (/^h[1-6]$/.test(tag)) {
        const lvl = Math.min(4, Number(tag[1]));
        blocks.push('#'.repeat(lvl) + ' ' + inlineOf(el));
        continue;
      }
      if (tag === 'p' || tag === 'div') {
        // 段落里可能只有一张图
        const img = el.querySelector('img');
        if (img && !el.textContent.trim()) { blocks.push(imageMd(img)); continue; }
        const txt = inlineOf(el);
        if (txt.trim()) blocks.push(txt);
        continue;
      }
      if (tag === 'img') { blocks.push(imageMd(el)); continue; }
      const txt = inlineOf(el);
      if (txt.trim()) blocks.push(txt);
    }
  };

  const imageMd = (img) => {
    const w = img.getAttribute('data-w') || img.naturalWidth || 0;
    const h = img.getAttribute('data-h') || img.naturalHeight || 0;
    const dim = (w && h) ? `|${w}x${h}` : '';
    return `![实验截图${dim}](${img.getAttribute('src') || ''})`;
  };

  /** 行内内容：保留 加粗、行内代码、换行 */
  const inlineOf = (el) => {
    let out = '';
    const walkInline = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) { out += c.textContent; continue; }
        if (c.nodeType !== 1) continue;
        const tg = c.tagName.toLowerCase();
        if (tg === 'br') { out += '\n'; continue; }
        if (tg === 'strong' || tg === 'b') { out += `**${inlineOf(c)}**`; continue; }
        if (tg === 'code') { out += '`' + c.textContent + '`'; continue; }
        if (tg === 'img') { out += '\n' + imageMd(c) + '\n'; continue; }
        if (tg === 'div' || tg === 'p') { out += '\n' + inlineOf(c); continue; }
        out += inlineOf(c);
      }
    };
    walkInline(el);
    return out.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  };

  walk(root);
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}
