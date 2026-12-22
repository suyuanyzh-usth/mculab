/*
 * report-assets.js — 报告图片与正文分离存储
 * ==================================================================
 * 根因：学生粘贴截图后，正文里是 200KB+ 的 data:image base64 串，
 * 旧保存接口把 content 硬截断到 200000 字符，截断点落在 base64 中间，
 * 图片链接缺右括号 → 渲染成满屏乱码。
 *
 * 方案：保存时把完整的 data URL 图片提取到独立字段 images（JSON 数组），
 * 正文只留短引用 ![alt](asset:N)；读取时再还原成完整 data URL。
 * 这样前端编辑器、实时预览、教师预览、DOCX 导出都无需改动，
 * 且正文永远不会因图片过长被截断。
 */
const IMG_RE = /!\[([^\]]*)\]\((data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+)\)/g;
const ASSET_RE = /!\[([^\]]*)\]\(asset:(\d+)\)/g;

/** 把正文里的完整图片拆出来，正文换成 asset:N 短引用 */
export function splitReportImages(content) {
  const images = [];
  const body = String(content || '').replace(IMG_RE, (m, alt, url) => {
    const idx = images.push(url) - 1;
    return `![${alt}](asset:${idx})`;
  });
  return { body, images };
}

/** 读取时把 asset:N 还原成完整 data URL，供既有 Markdown 渲染链路使用 */
export function joinReportImages(body, images) {
  const list = Array.isArray(images) ? images : [];
  if (!list.length) return String(body || '');
  return String(body || '').replace(ASSET_RE, (m, alt, idx) => {
    const url = list[Number(idx)];
    return url ? `![${alt}](${url})` : m;
  });
}

/** 图片总大小上限（字符数）：8MB base64，防止单个学生把库撑爆 */
export const MAX_IMAGES_CHARS = 8 * 1024 * 1024;

/** 解析 images 字段（兼容字符串/数组/空） */
export function parseImages(raw) {
  if (Array.isArray(raw)) return raw;
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
