/*
 * exports.js — 导出：原理图（JPEG / PDF）、代码工程（ZIP）、实验报告（DOCX）
 *
 * 全部在浏览器里完成，零依赖：
 *   · JPEG：SVG → Blob → Image → canvas → toDataURL
 *   · PDF ：手写一个最小 PDF（一页，整页嵌一张 JPEG，DCTDecode）
 *   · ZIP ：手写 store(不压缩) 格式 + CRC32（.docx 本身就是一个 zip）
 *   · DOCX：用同一个 zip 写入器拼 [Content_Types].xml / _rels/.rels / word/document.xml
 *
 * 为什么不引第三方库：这个平台要求"零 npm 依赖"（校园网常常装不了包），
 * 而这些格式的最小可用子集其实很小，自己写反而更可控。
 */

/* ================================================================ 通用 */
function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

const pad2 = (n) => String(n).padStart(2, '0');
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/* ================================================================ SVG → JPEG */
/**
 * 把一张 SVG 画成 JPEG。
 * @param {SVGElement} svgEl 源 SVG（取其 viewBox 作为画布范围）
 * @param {object} opts { scale 放大倍数, bg 背景色, padding 边缘留白(px) }
 * @returns {Promise<{dataUrl:string, width:number, height:number}>}
 */
export async function svgToJpeg(svgEl, opts = {}) {
  let scale = opts.scale || 2;
  const bg = opts.bg || '#ffffff';
  const pad = opts.padding == null ? 16 : opts.padding;
  const quality = opts.quality == null ? 0.92 : opts.quality;
  const maxWidth = opts.maxWidth || 0;
  const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
  let vw = vb && vb.width ? vb.width : svgEl.clientWidth;
  let vh = vb && vb.height ? vb.height : svgEl.clientHeight;
  let vx = vb && isFinite(vb.x) ? vb.x : 0;
  let vy = vb && isFinite(vb.y) ? vb.y : 0;
  /*
   * 关键：画布的 viewBox 会随"缩放/平移"变化，直接拿它导出会把图裁掉。
   * 调用方可以传 bounds（按元件实际覆盖的范围算出来的框），以它为准。
   */
  if (opts.bounds) {
    vx = opts.bounds.x; vy = opts.bounds.y;
    vw = Math.max(1, opts.bounds.w); vh = Math.max(1, opts.bounds.h);
  }
  if (!vw || !vh) throw new Error('画布还没有内容，无法导出');
  // 只给上限不给倍数时（例如提交时抓仿真截图），按目标宽度反算
  if (maxWidth) {
    const target = (vw + pad * 2);
    if (target * scale > maxWidth) scale = maxWidth / target;
  }

  const w = Math.round((vw + pad * 2) * scale);
  const h = Math.round((vh + pad * 2) * scale);

  const clone = svgEl.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.setAttribute('viewBox', `${vx - pad} ${vy - pad} ${vw + pad * 2} ${vh + pad * 2}`);
  // 选框、连线预览这些"编辑期装饰"不要出现在导出的图里
  clone.querySelectorAll('.marquee, .wire-preview, circle[data-vertex]').forEach(n => n.remove());

  const xml = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('SVG 渲染失败（可能包含浏览器不支持的样式）'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return { dataUrl: canvas.toDataURL('image/jpeg', quality), width: w, height: h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function exportSchematicJpeg(svgEl, filename = '原理图', opts = {}) {
  const { dataUrl } = await svgToJpeg(svgEl, { scale: 2, bounds: opts.bounds, padding: opts.padding == null ? 24 : opts.padding });
  download(dataUrlToBlob(dataUrl), `${filename}_${stamp()}.jpg`);
}

/* ================================================================ JPEG → PDF */
function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = /:(.*?);/.exec(head)[1];
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

/**
 * 生成只有一页、整页铺一张 JPEG 的 PDF。
 * 结构足够简单：Catalog → Pages → Page → XObject(JPEG) + Content。
 */
export function buildPdfFromJpeg(dataUrl, imgW, imgH, opts = {}) {
  const b64 = dataUrl.split(',')[1];
  const bin = atob(b64);
  const jpeg = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) jpeg[i] = bin.charCodeAt(i);

  // 页面按 A4 横向还是按图片比例？这里保持图片比例，边距 20pt
  const margin = opts.margin == null ? 20 : opts.margin;
  const pageW = imgW + margin * 2;
  const pageH = imgH + margin * 2;

  const enc = new TextEncoder();
  const chunks = [];
  let offset = 0;
  const offsets = [];
  const push = (data) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    chunks.push(bytes);
    offset += bytes.length;
  };

  push('%PDF-1.4\n');
  const startObj = (n, dict) => {
    offsets[n] = offset;
    push(`${n} 0 obj\n${dict}\n`);
  };
  const endObj = () => push('endobj\n');

  startObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  endObj();

  startObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  endObj();

  startObj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] `
    + `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  endObj();

  // 图片对象：头部 + 原始 JPEG 字节 + 结尾
  offsets[4] = offset;
  push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} `
    + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
  push(jpeg);
  push('\nendstream\nendobj\n');

  const content = `q\n${imgW} 0 0 ${imgH} ${margin} ${margin} cm\n/Im0 Do\nQ\n`;
  startObj(5, `<< /Length ${enc.encode(content).length} >>\nstream\n${content}endstream`);
  endObj();

  const xrefPos = offset;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += String(offsets[i] || 0).padStart(10, '0') + ' 00000 n \n';
  push(xref);
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  return new Blob(chunks, { type: 'application/pdf' });
}

export async function exportSchematicPdf(svgEl, filename = '原理图', opts = {}) {
  const { dataUrl, width, height } = await svgToJpeg(svgEl, { scale: 2, bounds: opts.bounds, padding: opts.padding == null ? 24 : opts.padding });
  // PDF 里用的是像素尺寸，按 1pt = 1px 写，A4 横向约 842×595，过大就缩一下
  const maxSide = 1400;
  let w = width, h = height;
  if (Math.max(w, h) > maxSide) {
    const k = maxSide / Math.max(w, h);
    w = Math.round(w * k); h = Math.round(h * k);
  }
  const pdf = buildPdfFromJpeg(dataUrl, w, h);
  download(pdf, `${filename}_${stamp()}.pdf`);
}

/* ================================================================ ZIP（store） */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * 打包成 zip（只用 store，不压缩）。
 * 文字类文件（.c/.h/.txt/.md）体积本来就小，不压缩完全够用，
 * 也避免自己实现 deflate。
 * @param {Array<{name:string, data:string|Uint8Array}>} files
 */
export function makeZip(files) {
  const enc = new TextEncoder();
  const entries = files.map(f => {
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    return { name: enc.encode(f.name), data, crc: crc32(data) };
  });

  const chunks = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const nameLen = e.name.length;
    const local = new Uint8Array(30 + nameLen);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);       // 本地文件头签名
    dv.setUint16(4, 20, true);               // version needed
    dv.setUint16(6, 0x0800, true);           // flags: UTF-8 文件名
    dv.setUint16(8, 0, true);                // 压缩方法 0 = store
    dv.setUint16(10, 0, true);               // 时间
    dv.setUint16(12, 0, true);               // 日期
    dv.setUint32(14, e.crc, true);
    dv.setUint32(18, e.data.length, true);   // 压缩后大小
    dv.setUint32(22, e.data.length, true);   // 原始大小
    dv.setUint16(26, nameLen, true);
    dv.setUint16(28, 0, true);
    local.set(e.name, 30);
    chunks.push(local, e.data);

    const cen = new Uint8Array(46 + nameLen);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);       // 中央目录签名
    /*
     * version made by：高字节 0 = MS-DOS，低字节 20。
     * 之前这里写的是 "20,20"，高字节=0 也算 DOS，但 external attributes 是 0，
     * 部分解压工具（Windows 资源管理器、老版 7-Zip）会据此把文件标成只读，
     * Word 打开就提示"只读/无法保存"。改成 DOS 的"普通文件"属性 0x20。
     */
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, e.crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameLen, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    // 外部属性：0x20 = DOS 的 Archive（普通可写文件），不要留 0
    cv.setUint32(38, 0x20, true);
    cv.setUint32(42, offset, true);          // 本地头偏移
    cen.set(e.name, 46);
    central.push(cen);

    offset += local.length + e.data.length;
  }

  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const centralOffset = offset;
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);

  return new Blob([...chunks, ...central, end], { type: 'application/zip' });
}

/** 导出代码工程为 .zip（保持 .c / .h 原样） */
export function exportCodeZip(files, projectName = '工程') {
  const list = (files || []).filter(f => f && f.name);
  if (!list.length) throw new Error('没有可导出的文件');
  const zip = makeZip(list.map(f => ({ name: f.name, data: f.content || '' })));
  const safe = String(projectName).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
  download(zip, `${safe}_${stamp()}.zip`);
}

/* ================================================================ DOCX */
function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // XML 1.0 不允许的控制字符，Word 会因为一个字符拒绝打开整个文件
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function run(text, { bold = false, size = 21, mono = false } = {}) {
  // 注意属性顺序：OOXML 的 CT_RPr 要求 rFonts 在 b/sz 之前，写反了 Word 可能报文件损坏
  return `<w:r><w:rPr>`
    + (mono ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="SimSun"/>' : '')
    + (bold ? '<w:b/>' : '')
    + `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`
    + `</w:rPr><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
}

function para(text, opt = {}) {
  // indent：只缩进不加项目符号（有序列表用，序号已经写在文字里了）
  const { heading = 0, bullet = false, indent = false, align = '', spaceAfter = 60, mono = false } = opt;
  const pPr = '<w:pPr>'
    + (heading ? `<w:spacing w:before="${heading === 1 ? 240 : 160}" w:after="${spaceAfter}"/>` : `<w:spacing w:after="${spaceAfter}"/>`)
    + (bullet || indent ? '<w:ind w:left="360" w:hanging="240"/>' : '')
    + (align ? `<w:jc w:val="${align}"/>` : '')
    + '</w:pPr>';
  if (!text) return `<w:p>${pPr}</w:p>`;
  const size = heading === 1 ? 32 : heading === 2 ? 26 : heading === 3 ? 23 : 21;
  const body = bullet
    ? run('•  ', { size }) + run(text, { size, mono })
    : run(text, { bold: !!heading, size, mono });
  return `<w:p>${pPr}${body}</w:p>`;
}

/**
 * 极简 Markdown → DOCX 段落。
 * 只处理真正会用到的：# 标题、- / * 列表、1. 编号、```代码```、**粗体**（去掉星号）、空行。
 * 目标不是"完整的 Markdown 渲染器"，而是让教师的报告在 Word 里排版正常。
 */
/** 表格：行 × 单元格，首行加粗并加浅底色 */
function buildTable(rows) {
  const cell = (text, head) => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>`
    + (head ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F5F9"/>' : '')
    + '</w:tcPr><w:p><w:pPr><w:spacing w:after="40"/></w:pPr>'
    + run(String(text || '').replace(/\*\*/g, ''), { bold: head, size: 19 })
    + '</w:p></w:tc>';
  const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map(k => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join('');
  const body = rows.map((r, i) => `<w:tr>${r.map(c => cell(c, i === 0)).join('')}</w:tr>`).join('');
  /*
   * tblGrid 是 Word schema 里的必需元素（python-docx 也会直接报
   * "required <w:tblGrid> child element not present"）。少写它虽然
   * Word 多半能自动修复，但"能打开"和"文件合法"是两回事，必须写全。
   * 列宽按等分算（正文宽约 9000 twips）。
   */
  const cols = Math.max(1, ...rows.map(r => r.length));
  const colW = Math.floor(9000 / cols);
  const grid = `<w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${colW}"/>`).join('')}</w:tblGrid>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border}</w:tblBorders>`
    + `<w:tblLayout w:type="fixed"/>`
    + `<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/>`
    + `<w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>`
    + grid + body + '</w:tbl>'
    + '<w:p><w:pPr><w:spacing w:after="60"/></w:pPr></w:p>';
}

/**
 * 极简 Markdown → DOCX。
 * 支持：# 标题、- / 1. 列表、| 表格 |、``` 代码块、**粗体**（去星号）、> 引用。
 * 目标不是完整的 Markdown 渲染器，而是让教师的报告/指导书在 Word 里排版正常。
 */
/**
 * 把 data URL 解成 { bytes, name, w, h }。
 * 尺寸按图片原始像素估：JPEG 里没有直接可用的宽高，用 4:3 兜底（Word 会按比例缩放到页宽）。
 */
function dataUrlToImage(url) {
  try {
    const m = /^data:image\/(png|jpeg|jpg);base64,(.+)$/.exec(url);
    if (!m) return null;
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = m[1] === 'png' ? 'png' : 'jpeg';
    return { bytes, name: '', ext, w: 0, h: 0 };
  } catch { return null; }
}

/** 生成一张内联图片的 drawing XML（宽 14cm，按原图比例算高） */
function docxImageRun(index, img) {
  /*
   * 尺寸按"像素 → EMU（1px = 9525 EMU，即 96dpi）"换算，**不放大**：
   * 以前一律按 14cm 页宽铺满，一张 600px 的截图被拉到 14cm（约 1650px），
   * 自然就发虚。超过 14cm 才缩，小于就保持原尺寸。
   */
  const MAX_W = 5040000;                      // 14cm = 5040000 EMU（1cm = 360000）
  let cx = img.w ? Math.round(img.w * 9525) : MAX_W;
  if (cx > MAX_W) cx = MAX_W;
  const ratio = (img.w && img.h) ? img.h / img.w : 0.62;
  const cy = Math.round(cx * ratio);
  return `<w:p><w:pPr><w:spacing w:before="120" w:after="120"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>`
    + `<wp:inline distT="0" distB="0" distL="0" distR="0">`
    + `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${index + 1}" name="Picture ${index + 1}"/>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">`
    + `<pic:pic><pic:nvPicPr><pic:cNvPr id="${index + 1}" name="image${index + 1}.${img.ext}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="rIdImg${index + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>`
    + `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function mdToParagraphs(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\t/g, '    ');
    if (/^```/.test(line.trim())) { inCode = !inCode; continue; }
    if (inCode) { out.push(para(line || ' ', { mono: true, spaceAfter: 0 })); continue; }
    const t = line.trim();
    if (!t) { out.push(para('', { spaceAfter: 80 })); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) continue;   // --- 分隔线：不输出文字
    const im = /^\[\[IMG(\d+)\]\]$/.exec(t);
    if (im) { out.push('@@IMG' + im[1] + '@@'); continue; }   // 图片占位，稍后替换

    // 表格：连续的 |...| 行
    if (/^\|.*\|$/.test(t)) {
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        // 支持单元格里写 \| 转义（例如代码 (a<<1)|(a>>7)），先换成占位符再切分
        const cells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '')
          .replace(/\\\|/g, '\u0001').split('|').map(c => c.trim().replace(/\u0001/g, '|'));
        // 跳过 |---|---| 这种分隔行
        if (!cells.every(c => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      if (rows.length) out.push(buildTable(rows));
      continue;
    }

    let m;
    if ((m = t.match(/^(#{1,4})\s+(.*)$/))) {
      out.push(para(m[2].replace(/\*\*/g, ''), { heading: Math.min(3, m[1].length) }));
      continue;
    }
    if ((m = t.match(/^[-*+]\s+(.*)$/))) { out.push(para(m[1].replace(/\*\*/g, ''), { bullet: true })); continue; }
    if ((m = t.match(/^(\d+)[.)]\s+(.*)$/))) {
      out.push(para(m[1] + '. ' + m[2].replace(/\*\*/g, ''), { indent: true }));
      continue;
    }
    if (/^>\s?/.test(t)) { out.push(para(t.replace(/^>\s?/, '').replace(/\*\*/g, ''), { spaceAfter: 60 })); continue; }
    out.push(para(t.replace(/\*\*/g, '').replace(/`/g, '')));
  }
  return out.join('');
}

/**
 * 生成 .docx。
 * @param {object} opt { title, metaLines:[{k,v}], bodyMarkdown, filename }
 */
export function exportReportDocx(opt = {}) {
  const blob = buildDocxBlob(opt);
  const filename = (opt.filename || `${opt.title || '实验报告'}_${stamp()}`).replace(/[\\/:*?"<>|]/g, '_');
  download(blob, filename.endsWith('.docx') ? filename : filename + '.docx');
}

/** 只构建 Blob，不触发下载（便于测试） */
/** 把引用式图片（![说明][img1] + 文末 [img1]: data:…）展开成行内写法 */
export function expandImageRefs(text) {
  const defs = new Map();
  let out = String(text || '').replace(/^\[([\w-]+)\]:\s*(data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+|https?:\/\/[^\s]+)\s*$/gm, (m, id, url) => {
    defs.set(id, url);
    return '';
  });
  out = out.replace(/!\[([^\]\n]*)\]\[([\w-]+)\]/g, (m, alt, id) => (defs.has(id) ? `![${alt}](${defs.get(id)})` : m));
  return out;
}

export function buildDocxBlob(opt = {}) {
  const { title = '实验报告', meta = [] } = opt;
  /*
   * 图片：先把 markdown 里的 data URL 抽出来，换成 [[IMG0]] 这样的占位符。
   * 这样排版函数只需要"插入一张图"，具体二进制、关系表、drawing XML 都在这里统一处理。
   */
  const images = [];
  const body = expandImageRefs(String(opt.body || '')).replace(/!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|jpg);base64,[^)\s]+)\)/g, (m, alt, url) => {
    const info = dataUrlToImage(url);
    if (info) {
      // alt 里可能带 `|800x600` 的原始像素，用来算排版尺寸
      const dim = /\|(\d{2,5})x(\d{2,5})\s*$/.exec(String(alt || ''));
      if (dim) { info.w = Number(dim[1]); info.h = Number(dim[2]); }
    }
    if (!info) return '';
    info.name = 'image' + (images.length + 1) + '.' + info.ext;
    const idx = images.push(info) - 1;
    return `[[IMG${idx}]]`;
  });
  const paras = [];
  paras.push(para(title, { heading: 1, align: 'center', spaceAfter: 160 }));
  for (const m of meta) {
    if (!m || !m.v) continue;
    paras.push(para(`${m.k}：${m.v}`, { spaceAfter: 40 }));
  }
  paras.push(para('', { spaceAfter: 60 }));
  paras.push(mdToParagraphs(body));

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>${paras.join('').replace(/@@IMG(\d+)@@/g, (m, i) => docxImageRun(Number(i), images[Number(i)] || { ext: 'jpeg' }))}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body>
</w:document>`;

  const hasImg = images.length > 0;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  // 图片关系表：document.xml.rels 指向 media/imageN
  const docRels = hasImg
    ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${images.map((im, i) => `<Relationship Id="rIdImg${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${im.name}"/>`).join('')}
</Relationships>`
    : '';

  const entries = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: document }
  ];
  if (hasImg) {
    entries.push({ name: 'word/_rels/document.xml.rels', data: docRels });
    for (const im of images) entries.push({ name: 'word/media/' + im.name, data: im.bytes });
  }
  return makeZip(entries);
}

/** 原始 Markdown 也留一个（教师可能想再编辑） */
export function exportText(filename, text, mime = 'text/markdown;charset=utf-8') {
  download(new Blob([text], { type: mime }), filename);
}

export { download as downloadBlob };
