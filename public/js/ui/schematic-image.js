/*
 * schematic-image.js — 把"原理图 JSON"渲染成可直接显示的图片
 *
 * 用途：教师批改、学生回看提交时，光看"元件 30 个 · 导线 39 条"没有任何意义，
 * 必须看到电路本身。这里不依赖服务器、也不依赖当前画布：
 *   JSON → Schematic 对象 → renderSchematic() → 独立 SVG 字符串 → data URL
 *
 * 为什么用 SVG 而不是 canvas：
 *   · 不需要等图片加载、没有跨域污染问题，同步就能拿到；
 *   · 放大不失真，教师可以按窗口大小看细节；
 *   · 报告/导出时还能直接复用同一段字符串。
 */
import { Schematic, Part, Wire, renderSchematic, schematicBounds, GRID } from '../schematic/schematic.js';

/** 从 JSON 还原一个 Schematic（保留元件 id，导线才连得上） */
export function schematicFromJson(json) {
  let data = json;
  if (typeof json === 'string') {
    /*
     * 这里必须容错：数据库里可能存着空字符串（学生没画原理图）、
     * 被截断的 JSON（超过字段上限）、甚至 "null"。
     * 以前直接 JSON.parse，一条坏数据就让整个"查看提交"弹窗报
     * "Unexpected end of JSON input"，教师以为系统坏了。
     */
    if (!json.trim()) return null;
    try { data = JSON.parse(json); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.parts) || !data.parts.length) return null;
  const sch = new Schematic();
  sch.parts = data.parts.map(d => {
    const p = new Part(d.type, d.x, d.y);
    if (d.id) p.id = d.id;
    if (d.rot) p.rot = d.rot;
    if (d.mirror) p.mirror = !!d.mirror;
    if (d.props) p.props = { ...p.props, ...d.props };
    return p;
  });
  sch.wires = (data.wires || []).map(w => { const nw = new Wire((w.vertices || []).slice()); nw.id = w.id; nw.color = w.color; nw.locked = !!w.locked; return nw; });
  sch.restoreJunctions(data);  // N+110 统一恢复结点
  return sch;
}

/**
 * 生成独立可用的 SVG 字符串（带 viewBox、白底、必要的内联样式）。
 * @param {string|object} json 原理图 JSON
 * @param {object} opts { scale 输出像素倍数, pad 边距(格), maxWidth 限制 }
 */
export function schematicToSvgMarkup(json, opts = {}) {
  let sch = null;
  try { sch = schematicFromJson(json); } catch { sch = null; }
  if (!sch || !sch.parts.length) return '';
  const pad = (opts.pad == null ? 2 : opts.pad) * GRID;
  const b = schematicBounds(sch);
  const vx = b.x - pad, vy = b.y - pad;
  const vw = b.w + pad * 2, vh = b.h + pad * 2;
  const scale = opts.scale || 2;
  const maxW = opts.maxWidth || 1200;
  const k = Math.min(scale, maxW / Math.max(1, vw));
  const w = Math.round(vw * k), h = Math.round(vh * k);

  // 画布里的几个类（选中框等）依赖 app.css；导出后没有样式表，这里补最小规则
  const style = `<style>
    text { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
    .wire-preview, .marquee { display: none; }
  </style>`;
  // 注意：renderSchematic 返回的是 { viewBox, svg } 对象，不是字符串
  const { svg: inner } = renderSchematic(sch, null);
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
    width="${w}" height="${h}" viewBox="${vx} ${vy} ${vw} ${vh}">
    ${style}
    <rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#ffffff"/>
    ${inner}
  </svg>`;
}

/**
 * 计算"整张图"的导出范围（SVG 像素坐标）。
 * 用于导出 JPEG/PDF —— 画布当前 viewBox 可能停在某个局部，直接用会把图裁掉。
 */
export function schematicExportBox(sch, padGrid = 2) {
  if (!sch || !sch.parts?.length) return null;
  const b = schematicBounds(sch);
  const pad = padGrid * GRID;
  return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
}

/** 转成 <img src> 能用的 data URL */
export function schematicToDataUrl(json, opts = {}) {
  const svg = schematicToSvgMarkup(json, opts);
  if (!svg) return '';
  // encodeURIComponent 比 base64 省事，且中文注释等字符不会被破坏
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/**
 * 生成一段可直接塞进 innerHTML 的 <img>（或占位提示）。
 * 用 <img> 而不是内联 SVG：避免和页面里已有的 id/defs 冲突。
 */
export function schematicImgHtml(json, opts = {}) {
  const url = schematicToDataUrl(json, opts);
  if (!url) return '<p class="small muted">未提交原理图</p>';
  return `<img class="schematic-thumb" src="${url}" alt="学生提交的原理图" />`;
}
