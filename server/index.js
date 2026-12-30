/*
 * index.js — 平台服务端（零 npm 依赖，仅使用 Node 内置模块）
 * ==================================================================
 * 启动：  node server/index.js [--port 8080] [--host 0.0.0.0]
 * 职责：
 *   · 静态资源托管（public/）
 *   · 账号体系（教师 / 学生，scrypt 加盐哈希）
 *   · 班级-学生批量导入、初始密码管理
 *   · 编译服务（SDCC → .hex，含内置汇编器降级通路）
 *   · 练习记录 / 学情统计
 *   · 提问与答疑（含大模型代理、离线规则助教降级）
 *   · 原理图作品存储
 *
 * 公网/内网部署：默认监听 0.0.0.0，同一局域网内直接可用；
 * 公网访问见 docs/部署指南.md（反向代理 / 内网穿透 / 云托管三种方案）。
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DB, parseStudentTable } from './db.js';
import { Compiler } from './compile.js';
import { LLM, SYSTEM_TUTOR, SYSTEM_TEACHER, LocalTutor } from './llm.js';
import { PROBLEMS, DEFAULT_SETTINGS, BANK_SEED } from './seed.js';
import { splitReportImages, joinReportImages, parseImages, MAX_IMAGES_CHARS } from './report-assets.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
// 数据目录可用 MCULAB_DATA 覆盖（容器里挂载 volume 时更灵活）
const DATA = process.env.MCULAB_DATA || path.join(ROOT, 'data');

/* ---------------------------------------------------------------- 参数 */
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
// PORT 是云平台/容器平台的事实标准（Heroku、Railway、Render、WorkBuddy 发布沙箱等都会注入），
// 优先级：--port > PORT > MCULAB_PORT > 8080
const PORT = Number(argOf('--port', process.env.PORT || process.env.MCULAB_PORT || 8080));
const HOST = argOf('--host', process.env.MCULAB_HOST || '0.0.0.0');

/* ---------------------------------------------------------------- TLS
 * 直接对外提供 HTTPS（不依赖 Nginx）。
 *   node server/index.js --tls-cert cert.pem --tls-key key.pem
 * 这么做的意义：Web Serial（真机烧录）只在 HTTPS 或 localhost 下可用；
 * 有了内置 TLS，即使没有反向代理，公网访问也能用真机功能。
 */
const TLS_CERT = argOf('--tls-cert', process.env.MCULAB_TLS_CERT || '');
const TLS_KEY = argOf('--tls-key', process.env.MCULAB_TLS_KEY || '');
const TLS = !!(TLS_CERT && TLS_KEY);

/** 是否处于安全上下文：本机 TLS、或反向代理声明了 https */
function isSecureReq(req) {
  if (TLS) return true;
  if (req.socket && req.socket.encrypted) return true;
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xf === 'https';
}
/** 会话 Cookie：在 HTTPS 下自动加 Secure；HttpOnly 始终开启 */
/**
 * 会话 Cookie。
 *
 * 默认发**会话级 Cookie**（不设 Max-Age）：浏览器在关闭时丢弃它，但同一浏览器
 * 内的刷新、新开标签页都还在——既保证"刷新后自动进入、实验进度不丢"，
 * 又避免公用电脑上关掉浏览器后仍然保留登录状态。
 *
 * 注意：Chrome/Edge 的"启动时继续上次打开的网页"会连会话 Cookie 一起恢复，
 * 若在公用机上使用，下课后请点「退出」。
 */
function sessionCookie(req, token, maxAge = 0) {
  const secure = isSecureReq(req) ? '; Secure' : '';
  const age = maxAge > 0 ? `; Max-Age=${maxAge}` : '';
  return `mculab_token=${token}; Path=/; HttpOnly; SameSite=Lax${age}${secure}`;
}

const db = new DB(process.env.MCULAB_DB || path.join(DATA, 'mculab.db'));
const compiler = new Compiler();
const llm = new LLM(db);

/*
 * 内置"四维评分"框架：子项选择评分方式即启用对应维度的默认判定要点与建议权重。
 * 教师不需要自己搭这四项——加子项时选方式即可，要点可改，权重可调。
 * 设计意图（防过度依赖 AI）：结果分权重低、调试证据权重最高，
 * "AI 一键代做"只能拿到结果分那一小块。
 */
const AI_MODES = {
  manual: { id: 'manual', label: '手动评分', weight: 20, rubric: '' },
  ai_result: {
    id: 'ai_result', label: '结果达标（基础分）', weight: 20,
    rubric: '只核查结果：提交的代码/原理图能否实现题目要求的现象（编译通过、关键功能齐全、现象符合要求）。不评过程与论证，达到要求即给较高分，有硬伤（跑不通/缺功能）给低分。'
  },
  ai_evidence: {
    id: 'ai_evidence', label: '调试过程证据', weight: 40,
    rubric: '核查调试证据链是否真实完整：编译报错与逐条修正、断点/变量/端口观察记录、示波器或仿真现象截图、问题定位与验证过程。证据缺失、前后矛盾、或明显与最终代码不符（如成品无任何调试痕迹）时给低分。'
  },
  ai_reasoning: {
    id: 'ai_reasoning', label: '方案论证与权衡', weight: 25,
    rubric: '核查报告中的方案论证：是否说明关键设计取舍（定时/延时方案、采样点数、显示缓冲、中断与查询的选择等）、是否引用本题具体参数做对比、结论是否有依据。泛泛而谈、套话连篇给低分。'
  },
  ai_oral: {
    id: 'ai_oral', label: '口头核验（教师记录）', weight: 15,
    rubric: '依据教师记录的现场问答表现评分：能否解释自己的关键代码、能否预测参数改动后的现象、被追问时是否理解而非背诵。'
  }
};

/* ---------------------------------------------------------------- 初始化 */
function bootstrap() {
  // 设置默认值
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (db.getSetting(k) == null) db.setSetting(k, v);
  /*
   * 历史数据迁移：早期版本保存平台设置时用 String(v)，布尔会写成 "true"/"false"，
   * 而校验比较的是 '1'，导致"点一次保存就静默关掉名单校验"。
   * 这里把历史值统一成 '1'/'0'，避免继续靠兼容逻辑兜着。
   */
  for (const key of ['require_roster', 'allow_self_register']) {
    const cur = db.getSetting(key, null);
    if (cur == null) continue;
    const s0 = String(cur).trim().toLowerCase();
    if (s0 === 'true' || s0 === 'on' || s0 === 'yes') db.setSetting(key, '1');
    else if (s0 === 'false' || s0 === 'off' || s0 === 'no') db.setSetting(key, '0');
  }

  /*
   * 平台名历史值迁移（一次性）：把旧默认课程名与曾用名"芯动实验室"统一升级为
   * 当前默认"芯跳实验室"。教师后来自定义的其他名字不在迁移清单里，保持不动。
   * 没有这一步的话，/api/info 的 siteName 来自 settings 显式值，会一直盖过新默认。
   */
  {
    const SITE_NAME_LEGACY = new Set(['微控制器原理及应用 · 教学仿真实验平台', '芯动实验室']);
    const cur = db.getSetting('site_name', null);
    if (cur != null && SITE_NAME_LEGACY.has(String(cur).trim())) {
      db.setSetting('site_name', '芯跳实验室');
      console.log(`  · 平台名历史值已迁移：${cur} → 芯跳实验室`);
    }
  }

  // 题库种子：dac_wave 从实验项目移入题库。UPSERT 只补教师还没填过的章节/难度，
  // 标题/说明/代码/预设以教师编辑后的为准，不覆盖。
  for (const b of BANK_SEED) {
    db.sql.prepare(`INSERT INTO bank_items (id,title,statement,starter,preset,published,chapter,difficulty)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        chapter=CASE WHEN bank_items.chapter='' OR bank_items.chapter IS NULL THEN excluded.chapter ELSE bank_items.chapter END,
        difficulty=CASE WHEN bank_items.difficulty='' OR bank_items.difficulty IS NULL THEN excluded.difficulty ELSE bank_items.difficulty END`)
      .run(b.id, b.title, b.statement || '', b.starter || '', b.preset || '', b.published ? 1 : 0,
        b.chapter || '', b.difficulty || '');
  }
  // dac_wave 已移入题库：清理实验项目表里的残留（该实验刚加入、无学生提交，删除安全）
  {
    const gone = db.sql.prepare("DELETE FROM problems WHERE id='dac_wave'").run().changes;
    if (gone) console.log('  · 已从实验项目移除 dac_wave（现存放于题库）');
  }

  // 教师账号
  if (!db.sql.prepare("SELECT COUNT(*) n FROM users WHERE role='teacher'").get().n) {
    const pwd = process.env.MCULAB_TEACHER_PWD || 'teacher123';
    db.createUser({ username: 'teacher', password: pwd, role: 'teacher', name: '授课教师' });
    console.log(`\n  ⚠ 已创建默认教师账号： teacher / ${pwd}\n    请登录后立即在"账号"页修改密码。\n`);
  }
  // 每位教师都必须有一个可用的邀请码（历史库升级后自动补齐）
  for (const t of db.sql.prepare("SELECT id FROM users WHERE role='teacher'").all()) {
    if (!db.activeInviteOf(t.id)) db.createInvite(genInviteCode(), t.id);
  }
  // 题库：以 seed.js 为准做 UPSERT —— 教师升级平台（改题目/起始代码）后
  // 重启服务即可同步到已有数据库，不必删库重来。
  {
    /*
     * 题库同步：以 seed.js 为准做 UPSERT，但**教师改过的题目不动**。
     *
     * 教师在后台改过起始代码 / 预设原理图之后，problems.edited 会被置 1；
     * 这里用 `WHERE problems.edited=0` 跳过它们，否则每次重启服务都会把
     * 教师的修改又盖回仓库里的默认版本 —— 那就等于"改了等于没改"。
     * 题目本身的标题/说明仍可由 seed 更新（那是平台作者维护的）。
     */
    /*
     * 发布状态口径（N+97）：
     * 内置实验默认发布（学生要做），所以 INSERT 显式写 published = p.published !== 0（缺省 1）。
     * 关键点：ON CONFLICT 分支**从不更新 published**——教师手动取消/开启的发布状态
     * 在每次重启 seed 时完整保留，绝不会被 seed 覆盖。这是防止"教师没动发布开关，
     * 题却自己变了状态"的核心保障。新版本新增的内置题才会以默认发布状态首次出现。
     */
    const upsert = db.sql.prepare(`INSERT INTO problems (id,title,chapter,difficulty,statement,starter,tests,preset,hex,order_no,published)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, chapter=excluded.chapter, difficulty=excluded.difficulty,
        statement=excluded.statement, tests=excluded.tests,
        preset=excluded.preset, hex=excluded.hex, order_no=excluded.order_no,
        starter=CASE WHEN problems.edited=1 THEN problems.starter ELSE excluded.starter END`);
    let added = 0, updated = 0;
    for (const [i, p] of PROBLEMS.entries()) {
      const existed = db.sql.prepare('SELECT 1 FROM problems WHERE id=?').get(p.id);
      upsert.run(p.id, p.title, p.chapter, p.difficulty, p.statement, p.starter,
        JSON.stringify(p.tests || []), p.preset || '', p.hex || '', i, p.published === 0 ? 0 : 1);
      existed ? updated++ : added++;
    }
    console.log(`  题库同步：新增 ${added} 个实验，更新 ${updated} 个。`);
    // 老数据：只有"提交过任务"、没有提交记录的，用最近一次编译的代码补一条
    const filled = db.backfillSubmissions();
    if (filled) console.log(`  历史提交补齐：${filled} 条（来自实验任务的提交记录）`);
  }
}
bootstrap();

/* ---------------------------------------------------------------- 工具 */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.hex': 'text/plain; charset=utf-8', '.c': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.map': 'application/json; charset=utf-8'
};

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(code, { 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...headers });
  res.end(buf);
}
const sendJSON = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });

/* ------------------------------------------------------------------
 * 传输优化：gzip + ETag + 分级缓存
 * ------------------------------------------------------------------
 * 目标："任意网络"都能用。首屏原本约 810 KB（CodeMirror 就占 400 KB），
 * 在手机流量 / 校园网拥塞时体验很差。这里做三件事：
 *   1. 文本资源 gzip（实测 810 KB → 约 230 KB），压缩结果按 mtime 缓存，避免重复压缩；
 *   2. 静态资源带 ETag，二次访问走 304（弱网下只传几百字节）；
 *   3. 缓存分级：vendor/（不常变）长缓存；业务代码 no-cache + ETag（教师迭代后立即生效）。
 */
const GZIP_CACHE = new Map();       // key: full + mtime + size  → { gz, br }
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg)/i;

function cachePolicy(rel) {
  // vendor 与预编译 hex 很少变；业务代码必须每次校验（教师随时改）
  if (rel.startsWith('/vendor/')) return 'public, max-age=604800, immutable';
  if (rel.startsWith('/hex/')) return 'public, max-age=3600';
  if (/\.(png|jpg|jpeg|ico|woff2)$/i.test(rel)) return 'public, max-age=604800';
  // 业务代码禁止落盘缓存：配合 Service Worker 时，no-cache 仍可能复用旧副本，
  // 导致“改了代码界面没变”。这里直接 no-store。
  if (/\.(js|mjs|html|css|webmanifest)$/i.test(rel)) return 'no-store';
  return 'no-cache';
}

function compress(buf, key) {
  let hit = GZIP_CACHE.get(key);
  if (hit) return hit;
  if (GZIP_CACHE.size > 220) GZIP_CACHE.clear();   // 简单上限，避免无限增长
  hit = {
    gz: buf.length > 1024 ? zlib.gzipSync(buf, { level: 6 }) : null,
    etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"'
  };
  GZIP_CACHE.set(key, hit);
  return hit;
}

/** 发送静态资源：自动处理 gzip、ETag/304、缓存头 */
function sendAsset(req, res, buf, { type, rel }) {
  const key = rel + '|' + buf.length + '|' + (buf.length ? buf[0] + '' + buf[buf.length - 1] : '');
  const { gz, etag } = compress(buf, key);
  const headers = {
    'Content-Type': type,
    'Cache-Control': cachePolicy(rel),
    'ETag': etag,
    'Vary': 'Accept-Encoding'
  };
  // 条件请求：内容未变直接 304，弱网下这是"零字节"响应
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(t => t.trim() === etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const accept = String(req.headers['accept-encoding'] || '');
  if (gz && COMPRESSIBLE.test(type) && /\bgzip\b/.test(accept)) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(200, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(200, headers);
  res.end(buf);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', d => { n += d.length; if (n > limit) { reject(new Error('请求体过大')); req.destroy(); return; } chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const b = await readBody(req);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch { throw new Error('请求体不是合法 JSON'); }
}
function cookies(req) {
  const out = {};
  for (const kv of (req.headers.cookie || '').split(';')) {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i).trim()] = decodeURIComponent(kv.slice(i + 1).trim());
  }
  return out;
}
function currentUser(req) {
  const t = cookies(req).mculab_token || req.headers['x-mculab-token'];
  return db.sessionUser(t);
}
function requireRole(req, res, role) {
  const u = currentUser(req);
  if (!u) { sendJSON(res, 401, { error: '未登录或会话已过期' }); return null; }
  if (!u.active) { sendJSON(res, 403, { error: '账号已被停用，请联系教师' }); return null; }
  if (role && u.role !== role) { sendJSON(res, 403, { error: '无权限' }); return null; }
  return u;
}

/* ---------------------------------------------------------------- 路由表 */
const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:[A-Za-z_]\w*/g, m => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, opts });
};

/* ============ 认证 ============ */
route('POST', '/api/auth/login', async (req, res) => {
  const { username, password } = await readJSON(req);
  const key = normKey(username);
  /* 优先在启用账号中解析：登录名 → 学号 → 姓名（唯一）。
     历史停用/残缺账号若把在职学生的学号或姓名当成了自己的登录名，
     不能抢占登录（例：停用账号 username=2024022115 遮住了朱浩翔的学号）。 */
  let u = db.getActiveUserByName(key) || db.findStudentByNoOrName(key);
  // 启用账号未命中时，才检查是否命中停用登录名，以保留"账号已停用"提示
  if (!u) { const off = db.getUserByName(key); if (off && !off.active) u = off; }
  if (!u || !db.checkPassword(u, String(password || ''))) { db.logEvent(u?.id ?? null, 'login_fail', { username }); return sendJSON(res, 401, { error: '账号或密码错误' }); }
  if (!u.active) return sendJSON(res, 403, { error: '账号已停用，请联系教师' });
  const token = db.createSession(u.id);
  db.touchLogin(u.id); db.logEvent(u.id, 'login', {});
  send(res, 200, JSON.stringify({ user: publicUser(u), token }), {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': sessionCookie(req, token)
  });
});

route('POST', '/api/auth/logout', async (req, res) => {
  const t = cookies(req).mculab_token;
  if (t) db.deleteSession(t);
  send(res, 200, JSON.stringify({ ok: true }), { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': 'mculab_token=; Path=/; Max-Age=0' });
});

route('GET', '/api/me', async (req, res) => {
  const u = currentUser(req);
  if (!u) return sendJSON(res, 200, { user: null });
  sendJSON(res, 200, { user: publicUser(u) });
});

route('POST', '/api/auth/change-password', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const { oldPassword, newPassword } = await readJSON(req);
  if (!db.checkPassword(u, String(oldPassword || ''))) return sendJSON(res, 400, { error: '原密码不正确' });
  const p = String(newPassword || '');
  if (p.length < 6) return sendJSON(res, 400, { error: '新密码至少 6 位' });
  db.setPassword(u.id, p, 0);
  sendJSON(res, 200, { ok: true });
});

/* 用户修改自己的显示昵称（姓名）。学生仍以学号为账号，昵称只影响显示与姓名登录别名。 */
route('POST', '/api/auth/change-name', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  const name = String(b.name || '').trim();
  if (!name) return sendJSON(res, 400, { error: '昵称不能为空' });
  if (name.length > 30) return sendJSON(res, 400, { error: '昵称不能超过 30 个字符' });
  db.sql.prepare('UPDATE users SET name=? WHERE id=?').run(name, u.id);
  db.logEvent(u.id, 'change_name', { name });
  sendJSON(res, 200, { ok: true, user: publicUser(db.getUser(u.id)) });
});

/* 学生注册：仅当教师已导入其学号+班级时才允许 */
route('POST', '/api/auth/register', async (req, res) => {
  const b = await readJSON(req);
  const name = String(b.name || '').trim();
  const pwd = String(b.password || '');
  const no = normKey(b.studentNo);
  const cls = normKey(b.className);
  /*
   * 账号留空 → 直接用学号。学生很容易把"账号"和"学号"搞混，
   * 与其在登录框里写"学生学号"造成误解，不如注册时默认账号=学号，
   * 想自定义也可以填。
   */
  const uname = normKey(b.username) || no;

  if (!uname) return sendJSON(res, 400, { error: '请填写登录账号（或填写学号，系统会用学号当账号）' });
  if (pwd.length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
  if (!settingOn('allow_self_register', true)) {
    return sendJSON(res, 403, { error: '教师已关闭自助注册，请使用教师下发的账号密码登录。' });
  }

  const requireRoster = settingOn('require_roster', true);
  const roster = db.getJSON('roster', []);
  const byNoCls = db.sql.prepare("SELECT * FROM users WHERE role='student' AND student_no=? AND class_name=?");
  const byNo = db.sql.prepare("SELECT * FROM users WHERE role='student' AND student_no=?");

  /*
   * 名单校验。这里曾经有个真实漏洞：
   *   if (no && !inRoster && requireRoster) → 403
   * 学号为空时整段判断被短路，于是"什么学号都不填"就能注册进来。
   * 现在按「匹配项模式」逐项要求：需要学号就必须填、需要姓名就必须填，
   * 并且都要在名单里找到同一条记录。
   */
  let preAcct = null;
  if (requireRoster) {
    const mode = rosterMatchMode();
    const need = rosterNeed(mode);
    if (need.studentNo && !no) {
      return sendJSON(res, 400, { error: '请填写学号（教师已启用名单校验，学号用于核对身份）' });
    }
    if (need.className && !cls) {
      return sendJSON(res, 400, { error: '请填写班级（教师已启用名单校验，需要与名单一致）' });
    }
    if (need.name && !String(name || '').trim()) {
      return sendJSON(res, 400, { error: '请填写姓名（教师已启用名单校验，需要与名单一致）' });
    }
    if (need.studentNo) preAcct = byNoCls.get(no, cls) || null;
    if (!rosterHit(roster, { mode, no, cls, name }) && !preAcct) {
      const what = mode === 'cls_name' ? '班级与姓名'
        : mode === 'all' ? '学号、班级与姓名'
          : '班级与学号';
      return sendJSON(res, 403, {
        error: `你的${what}不在教师导入的名单中。请确认与教务信息完全一致（含全角/半角），或联系教师把你加入名单。`
      });
    }
  } else if (no) {
    preAcct = byNo.get(no) || null;
  }

  /* 账号名已被占用 */
  const existing = db.getUserByName(uname);
  if (existing) {
    const sameStudent = existing.role === 'student' && no && normKey(existing.student_no) === no;
    if (!sameStudent) return sendJSON(res, 409, { error: '该账号名已被占用，请换一个，或直接用学号登录' });
    // 同一学号不应挂到两个账号上
    const bound = byNo.get(no);
    if (bound && bound.id !== existing.id) {
      return sendJSON(res, 409, { error: `该学号已绑定账号「${bound.username}」，请联系教师处理。` });
    }
    /*
     * 认领只对"尚未激活"的预建账号开放（必须还处于初始密码状态）。
     * 否则会形成账号劫持：学号本身就是登录名、并不是秘密，
     * 任何人只要知道同学学号，就能来"认领"并把对方密码重置掉。
     * 一旦学生自己设置过密码（must_change_pwd=0），后续只允许登录，
     * 忘记密码需教师重置。
     */
    if (!existing.must_change_pwd) {
      return sendJSON(res, 409, {
        error: '该学号已激活（已设置过密码），请直接登录；忘记密码请联系教师重置。'
      });
    }
    // 学生自己设置的密码不需要再强制修改
    db.setPassword(existing.id, pwd, 0);
    const tk = db.createSession(existing.id);
    db.logEvent(existing.id, 'register_claim', { username: uname, className: cls, studentNo: no });
    return send(res, 200, JSON.stringify({ user: publicUser(db.getUser(existing.id)), token: tk, claimed: true }), {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': sessionCookie(req, tk)
    });
  }

  /*
   * 学号唯一性：一个学号只能对应一个账号。
   * 否则会出现"同一学号两个账号"（历史上班级留空时就能绕过去），
   * 导致教师看学情时数据被拆散。
   */
  if (no) {
    const used = byNo.get(no);
    if (used) {
      return sendJSON(res, 409, {
        error: `该学号已开通账号（账号名：${used.username}）。请直接用该账号登录，初始密码见教师通知；忘记密码请联系教师重置。`
      });
    }
  }

  let id;
  if (preAcct) {
    // 名单里有、但账号名还没被占用：接管预建账号，保留其 id（练习记录不丢）
    db.sql.prepare('UPDATE users SET username=?, name=?, class_name=?, student_no=? WHERE id=?')
      .run(uname, name || preAcct.name || '', cls || preAcct.class_name || '', no || preAcct.student_no || '', preAcct.id);
    db.setPassword(preAcct.id, pwd, 1);
    id = preAcct.id;
  } else {
    id = db.createUser({ username: uname, password: pwd, role: 'student', name, className: cls, studentNo: no });
  }
  const token = db.createSession(id);
  db.logEvent(id, 'register', { username: uname, className: cls, studentNo: no });
  send(res, 200, JSON.stringify({ user: publicUser(db.getUser(id)), token }), {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': sessionCookie(req, token)
  });
});

/* ---------------------------------------------------------------- 教师邀请码
 * 设计目标：教师可以自助注册，但必须凭已有教师签发的邀请码，
 * 避免学生拿到公网链接后把自己注册成教师。
 *   · 第一个教师（初始化账号）自动获得一个初始邀请码；
 *   · 每位教师都有自己的邀请码，可邀请同事；
 *   · 邀请码可重新生成，旧码立即失效。
 */
function genInviteCode() {
  // 放在函数内部：bootstrap() 在模块顶部执行，模块级 const 此时仍处于 TDZ
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 去掉易混淆的 I/O/0/1
  const pick = () => Array.from({ length: 4 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
  return `MCU-${pick()}-${pick()}`;
}
function ensureInviteFor(teacherId) {
  const cur = db.activeInviteOf(teacherId);
  if (cur) return cur.code;
  let code = genInviteCode();
  for (let i = 0; i < 5 && db.findInvite(code); i++) code = genInviteCode();
  return db.createInvite(code, teacherId);
}

/** 是否已有教师（决定教师注册是否需要邀请码） */
route('GET', '/api/auth/teacher-registration', async (req, res) => {
  const n = db.countTeachers();
  sendJSON(res, 200, {
    hasTeacher: n > 0,
    requireInvite: n > 0,
    teacherCount: n,
    message: n > 0
      ? '教师注册需要邀请码，请向已有教师索取。'
      : '还没有教师账号，第一个注册的教师将自动成为管理员并获得邀请码。'
  });
});

/** 教师注册（需邀请码；首位教师除外） */
route('POST', '/api/auth/register-teacher', async (req, res) => {
  const b = await readJSON(req);
  const uname = normKey(b.username);
  const pwd = String(b.password || '');
  const name = String(b.name || '').trim();
  const code = normKey(b.inviteCode).toUpperCase();

  if (!uname) return sendJSON(res, 400, { error: '请填写登录账号' });
  if (pwd.length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
  if (db.getUserByName(uname)) return sendJSON(res, 409, { error: '该账号名已被占用' });

  const first = db.countTeachers() === 0;
  let inv = null;
  if (!first) {
    if (!code) return sendJSON(res, 400, { error: '请填写邀请码（由已有教师提供）' });
    inv = db.findInvite(code);
    if (!inv || !inv.active) return sendJSON(res, 403, { error: '邀请码无效或已停用，请向邀请你的教师重新索取' });
  }

  const id = db.createUser({ username: uname, password: pwd, role: 'teacher', name: name || '教师' });
  if (inv) db.useInvite(inv.code);
  const myCode = ensureInviteFor(id);
  const token = db.createSession(id);
  db.logEvent(id, 'register_teacher', { username: uname, viaInvite: inv ? inv.code : '(first)' });

  send(res, 200, JSON.stringify({
    user: publicUser(db.getUser(id)),
    token,
    inviteCode: myCode,
    isFirstTeacher: first
  }), {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': sessionCookie(req, token)
  });
});

/** 我的邀请码 */
route('GET', '/api/teacher/invite', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const code = ensureInviteFor(u.id);
  const inv = db.activeInviteOf(u.id);
  sendJSON(res, 200, { code, uses: inv ? inv.uses : 0, createdAt: inv ? inv.created_at : null });
});

/** 重新生成邀请码（旧码立即失效） */
route('POST', '/api/teacher/invite/regenerate', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  db.deactivateInvites(u.id);
  let code = genInviteCode();
  for (let i = 0; i < 5 && db.findInvite(code); i++) code = genInviteCode();
  db.createInvite(code, u.id);
  db.logEvent(u.id, 'invite_regenerate', {});
  sendJSON(res, 200, { code, uses: 0 });
});

/** 设置项开关解析：兼容 '1' / 'true' / 'on'（历史数据可能是任意一种） */
function settingOn(key, def = true) {
  const v = db.getSetting(key, null);
  if (v == null) return def;
  const s = String(v).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes';
}

/* 账号/学号等标识类输入归一化：去空白、全角转半角、去零宽字符。
   中文输入法打出的全角学号/账号肉眼看不出差别，却必然匹配失败。 */
function normKey(v) {
  return String(v == null ? '' : v)
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

/* 名单匹配项模式。
 *
 * 为什么需要可配置：不同学校给的名单字段并不一样 —— 有的只给"学号+姓名"，
 * 有的（比如教务直接导出的班级名单）只有"班级+姓名"，根本没有学号。
 * 硬编码成"学号+班级"会让后一种名单里的学生一个都注册不了。
 *
 *   auto     —— 自动：名单里有学号就按「学号+班级」，没有就按「班级+姓名」
 *   no_cls   —— 学号 + 班级（最常用，学号即账号）
 *   cls_name —— 班级 + 姓名（名单无学号时用；学号可留空）
 *   all      —— 学号 + 班级 + 姓名（最严）
 *   never    —— 不做名单校验（等同关闭「名单匹配」）
 */
const ROSTER_MODES = ['auto', 'no_cls', 'cls_name', 'all', 'never'];

function rosterMatchMode() {
  const m = String(db.getSetting('roster_match', 'auto') || 'auto');
  if (m !== 'auto') return ROSTER_MODES.includes(m) ? m : 'no_cls';
  const roster = db.getJSON('roster', []);
  /*
   * 只要名单里**有人没有学号**，就不能要求"必须填学号" ——
   * 那些人永远匹配不上。这种情况统一按「班级 + 姓名」，两类人都能通过。
   * 全员都有学号时才用「学号 + 班级」（学号即账号，最严谨）。
   * 早期实现只看"有没有人有学号"，于是混进一两条测试账号就会把
   * 整份"班级+姓名"名单的校验模式带偏。
   */
  const anyMissing = roster.some(r => !normKey(r.studentNo));
  return anyMissing ? 'cls_name' : 'no_cls';
}

/** 当前模式要求注册者必须填写 / 必须匹配哪些字段 */
function rosterNeed(mode) {
  return {
    studentNo: mode === 'no_cls' || mode === 'all',
    className: mode !== 'never',
    name: mode === 'cls_name' || mode === 'all'
  };
}

/** 按模式判断一条注册信息是否命中名单 */
function rosterHit(roster, { mode, no, cls, name }) {
  const need = rosterNeed(mode);
  return roster.some(r => {
    if (need.className && normKey(r.className) !== cls) return false;
    if (need.studentNo && normKey(r.studentNo) !== no) return false;
    if (need.name && normKey(r.name) !== normKey(name)) return false;
    return true;
  });
}

/** 给前端看的"注册需要填什么" */
function registrationPolicy() {
  const allow = settingOn('allow_self_register', true);
  const requireRoster = settingOn('require_roster', true);
  const mode = requireRoster ? rosterMatchMode() : 'never';
  const need = rosterNeed(mode);
  return {
    allowSelfRegister: allow,
    requireRoster,
    rosterMatch: mode,
    needStudentNo: !!(requireRoster && need.studentNo),
    needClassName: !!(requireRoster && need.className),
    needName: !!(requireRoster && need.name),
    hint: !allow
      ? '当前已关闭自助注册，请使用教师下发的账号密码登录。'
      : !requireRoster
        ? '当前允许自由注册，学号可留空（教师可在后台开启名单校验）。'
        : mode === 'cls_name'
          ? '请填写与教师名单一致的「班级 + 姓名」；学号可留空。'
          : mode === 'all'
            ? '请填写与教师名单一致的「学号 + 班级 + 姓名」。'
            : '请填写与教师名单一致的「学号 + 班级」。'
  };
}


function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, name: u.name, className: u.class_name, studentNo: u.student_no, mustChangePwd: !!u.must_change_pwd };
}

/* ============ 编译 ============ */
route('POST', '/api/compile', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const { code, name, problemId, mcu, files } = await readJSON(req);
  /*
   * 多文件工程：前端传 files:[{name,content}]。
   * 兼容两种调用：老前端只传 code；新前端传 files（code 作为主文件内容一并给出）。
   * 校验仍以"总代码量"为口径，避免有人用一堆文件绕过长度限制。
   */
  const list = Array.isArray(files)
    ? files.filter(f => f && typeof f.name === 'string' && typeof f.content === 'string')
      .map(f => ({ name: String(f.name).slice(0, 80), content: String(f.content) }))
    : [];
  const totalLen = list.length ? list.reduce((n, f) => n + f.content.length, 0) : (typeof code === 'string' ? code.length : 0);
  if (!totalLen) return sendJSON(res, 400, { error: '缺少源码' });
  if (totalLen > 400000) return sendJSON(res, 413, { error: '源码过长（>400KB）' });
  if (list.length > 40) return sendJSON(res, 400, { error: '文件太多（上限 40 个）' });

  const mainSrc = typeof code === 'string' && code.trim()
    ? code
    : (list.find(f => /\.c$/i.test(f.name) && /\bmain\s*\(/.test(f.content)) || list.find(f => /\.c$/i.test(f.name)) || list[0] || { content: '' }).content;

  const t0 = Date.now();
  const r = await compiler.compile(mainSrc, {
    name: name || 'main', mcu: mcu || 'mcs51',
    files: list.length ? list : undefined
  });
  const ms = Date.now() - t0;
  /*
   * 只要学生在这个实验下编译过，就说明他已经在做了：
   * 补一条 open 事件（幂等），让"用时"从真正动手的那次开始算。
   */
  try {
    const asg = db.sql.prepare('SELECT id FROM assignments WHERE problem_id=? AND published=1 ORDER BY id DESC LIMIT 1').get(String(problemId || ''));
    if (asg) {
      const has = db.sql.prepare("SELECT 1 FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open'").get(asg.id, u.id);
      if (!has) db.sql.prepare("INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)").run(asg.id, u.id, 'open', nowLocal());
    }
  } catch { /* 计时辅助逻辑失败不影响编译 */ }
  db.addAttempt({
    userId: u.id, problemId: problemId || '', kind: 'compile', ok: r.ok,
    code: String(mainSrc).slice(0, 20000), hex: r.hex ? r.hex.slice(0, 40000) : '',
    message: r.ok ? `OK via ${r.via} (${ms}ms)` : (r.errors[0]?.msg || '').slice(0, 500)
  });
  sendJSON(res, 200, {
    ok: r.ok, via: r.via, hex: r.hex || null, errors: r.errors || [], warnings: r.warnings || [],
    size: r.size || 0, meta: r.meta || null, ms, files: list.length || 1,
    log: (r.log || []).join('\n').slice(0, 8000)
  });
});

route('GET', '/api/compiler/status', async (req, res) => {
  const p = await compiler.probe();
  // 诊断信息：排查"文件在却执行不了"这类问题（缺动态链接器 / 架构不符 / 丢了可执行位）
  const exe = compiler.sdccExe || '';
  const exists = (() => { try { return fs.existsSync(exe); } catch { return false; } })();
  let mode = '';
  try { mode = (fs.statSync(exe).mode & 0o777).toString(8); } catch { }
  const loaders = ['/lib64/ld-linux-x86-64.so.2', '/lib/ld-linux-x86-64.so.2', '/lib/ld-musl-x86_64.so.1']
    .filter(x => { try { return fs.existsSync(x); } catch { return false; } });
  let toolchainDirs = 'missing';
  try { toolchainDirs = fs.readdirSync(path.join(ROOT, 'toolchain')).join(','); } catch { }
  sendJSON(res, 200, {
    sdccPresent: compiler.supported, sdccUsable: compiler.available,
    version: p.version || '', error: compiler.probeError || p.error || '',
    assembler: true, toolchainDir: compiler.binDir,
    diag: {
      platform: process.platform, arch: process.arch, release: os.release(),
      exe, exeExists: exists, exeMode: mode, loaders, toolchainDirs
    }
  });
});

/* ============ 题库 ============ */
route('GET', '/api/problems', async (req, res) => {
  const all = db.sql.prepare('SELECT * FROM problems ORDER BY order_no').all();
  const u = currentUser(req);
  /*
   * 学生只看到教师"已发布"的实验；教师看全部（并在界面上标出未发布的）。
   * 默认 published=1，所以老题库升级后不会突然消失。
   */
  const list = (u && u.role === 'teacher') ? all : all.filter(p => p.published !== 0);
  const solved = u ? db.sql.prepare("SELECT DISTINCT problem_id FROM attempts WHERE user_id=? AND ok=1").all(u.id).map(r => r.problem_id) : [];
  /*
   * 题目层与任务层各自独立控制"公开程序代码 / 公开原理图"，两层开关互不改写：
   * 学生端只有在题目与（若存在已发布任务）任务都允许时，才拿到对应内容。
   * 否则连 preset 键也一并清空，防止前端用内置 PRESETS[p.preset] 兜底绕过。
   */
  const pubAssigns = u?.role !== 'teacher'
    ? db.sql.prepare('SELECT problem_id, show_code, show_schematic FROM assignments WHERE published=1').all()
    : [];
  const assignByProblem = new Map();
  for (const a of pubAssigns) {
    const cur = assignByProblem.get(a.problem_id) || { code: 1, sch: 1 };
    assignByProblem.set(a.problem_id, {
      code: cur.code && (a.show_code ?? 1),
      sch: cur.sch && (a.show_schematic ?? 1)
    });
  }
  sendJSON(res, 200, {
    problems: list.map(p => {
      const isTeacher = u?.role === 'teacher';
      const a = assignByProblem.get(p.id);
      const showCode = isTeacher ? ((p.show_code ?? p.show_preset ?? 1) !== 0)
        : ((p.show_code ?? p.show_preset ?? 1) !== 0) && (a ? a.code !== 0 : true);
      const showSchematic = isTeacher ? ((p.show_schematic ?? p.show_preset ?? 1) !== 0)
        : ((p.show_schematic ?? p.show_preset ?? 1) !== 0) && (a ? a.sch !== 0 : true);
      return {
        ...p,
        tests: JSON.parse(p.tests || '[]'),
        solved: solved.includes(p.id),
        starter: (isTeacher || showCode) ? p.starter : '',
        presetData: (isTeacher || showSchematic) ? (p.preset_data || '') : '',
        preset: (isTeacher || showSchematic) ? p.preset : '',
        // 草稿仅供教师查看，学生端永远拿不到
        starterDraft: isTeacher ? (p.starter_draft || '') : '',
        presetDraft: isTeacher ? (p.preset_draft || '') : '',
        updatedAt: p.updated_at || '',
        published: p.published !== 0,
        edited: !!p.edited && isTeacher,   // 只有教师需要知道"这条被改过"
        showPreset: (p.show_code ?? p.show_preset ?? 1) !== 0 && (p.show_schematic ?? p.show_preset ?? 1) !== 0,
        showCode,
        showSchematic
      };
    })
  });
});

/*
 * 教师：保存某个实验的起始代码 / 预设原理图。
 *
 * 保存后立即生效：/api/problems 直接读库，学生端下次载入该实验时拿到的就是
 * 新版本。为了让重启服务不会覆盖，db.saveProblemContent 会把 edited 置 1。
 */
route('POST', '/api/teacher/problems/:id/content', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const id = String(params.id || '');
  const row = db.sql.prepare('SELECT * FROM problems WHERE id=?').get(id);
  if (!row) return sendJSON(res, 404, { error: '没有找到该实验' });
  const b = await readJSON(req);
  const patch = {};
  if (b.starter != null) {
    const s = String(b.starter);
    if (s.length > 200000) return sendJSON(res, 400, { error: '代码过长（上限 200KB）' });
    patch.starter = s;
  }
  if (b.starterDraft != null) {
    const s = String(b.starterDraft);
    if (s.length > 200000) return sendJSON(res, 400, { error: '代码过长（上限 200KB）' });
    patch.starterDraft = s;
  }
  if (b.presetData != null) {
    const s = typeof b.presetData === 'string' ? b.presetData : JSON.stringify(b.presetData);
    if (s.length > 4 * 1024 * 1024) return sendJSON(res, 400, { error: '原理图数据过大（上限 4MB）' });
    patch.presetData = s;
  }
  /*
   * 只保存不发布：presetDraft 写入草稿列，不碰 preset_data（学生看到的仍是已发布版本）。
   * publishDraft：把当前草稿提升为正式预设（学生下次载入生效），并清空草稿。
   */
  if (b.presetDraft != null) {
    const s = typeof b.presetDraft === 'string' ? b.presetDraft : JSON.stringify(b.presetDraft);
    if (s.length > 4 * 1024 * 1024) return sendJSON(res, 400, { error: '原理图数据过大（上限 4MB）' });
    patch.presetDraft = s;
  }
  if (b.publishDraft === true || b.publishDraft === 'preset' || b.publishDraft === 'starter' || b.publishDraft === 'all') {
    const cur = db.sql.prepare('SELECT preset_draft, starter_draft FROM problems WHERE id=?').get(id);
    const wantPreset = b.publishDraft === true || b.publishDraft === 'preset' || b.publishDraft === 'all';
    const wantStarter = b.publishDraft === true || b.publishDraft === 'starter' || b.publishDraft === 'all';
    if (!cur || ((!wantPreset || !(cur.preset_draft || '').trim()) && (!wantStarter || !(cur.starter_draft || '').trim()))) {
      return sendJSON(res, 400, { error: '没有待发布的草稿' });
    }
    if (wantPreset && (cur.preset_draft || '').trim()) { patch.presetData = cur.preset_draft; patch.presetDraft = ''; }
    if (wantStarter && (cur.starter_draft || '').trim()) { patch.starter = cur.starter_draft; patch.starterDraft = ''; }
  }
  if (b.published != null) patch.published = !!b.published;
  // 教师可直接维护实验题目要求（避免只能回题库编辑、发布后说明丢失）
  if (b.statement != null) patch.statement = String(b.statement);
  // 题目层：程序代码 / 预设原理图各自独立公开（默认公开，互不联动）
  if (b.showPreset != null) patch.showPreset = !!b.showPreset;
  if (b.showCode != null) patch.showCode = !!b.showCode;
  if (b.showSchematic != null) patch.showSchematic = !!b.showSchematic;
  if (!Object.keys(patch).length) return sendJSON(res, 400, { error: '没有要保存的内容' });
  const saved = db.saveProblemContent(id, patch);
  db.logEvent(u.id, 'problem_content_save', { problemId: id, fields: Object.keys(patch) });
  sendJSON(res, 200, {
    ok: true,
    updatedAt: saved.updated_at,
    starter: saved.starter,
    starterDraft: saved.starter_draft,
    statement: saved.statement,
    presetData: saved.preset_data,
    presetDraft: saved.preset_draft,
    published: saved.published !== 0
  });
});

/** 教师：放弃自定义，恢复为仓库里的默认预设（清空 preset_data / 代码回到 seed 版本） */
route('POST', '/api/teacher/problems/:id/reset', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const id = String(params.id || '');
  const seed = PROBLEMS.find(p => p.id === id);
  if (!seed) return sendJSON(res, 404, { error: '没有找到该实验的默认版本' });
  const b = await readJSON(req);
  if (b.what === 'preset') {
    db.sql.prepare("UPDATE problems SET preset_data='', preset_draft='', preset=?, edited=1, updated_at=? WHERE id=?")
      .run(seed.preset || '', new Date().toLocaleString('sv-SE').replace('T', ' '), id);
  } else if (b.what === 'draft') {
    // 只丢弃草稿，不影响已发布的 preset_data / starter
    db.sql.prepare("UPDATE problems SET preset_draft='', starter_draft='', edited=1, updated_at=? WHERE id=?")
      .run(new Date().toLocaleString('sv-SE').replace('T', ' '), id);
  } else {
    db.sql.prepare('UPDATE problems SET starter=?, edited=1, updated_at=? WHERE id=?')
      .run(seed.starter || '', new Date().toLocaleString('sv-SE').replace('T', ' '), id);
  }
  db.logEvent(u.id, 'problem_content_reset', { problemId: id, what: b.what || 'starter' });
  sendJSON(res, 200, { ok: true });
});

/* ============ 练习记录 ============ */
route('POST', '/api/attempts', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  db.addAttempt({ userId: u.id, problemId: b.problemId, kind: b.kind || 'simulate', ok: b.ok, code: b.code, hex: b.hex, message: b.message, cycles: b.cycles });
  sendJSON(res, 200, { ok: true });
});
route('GET', '/api/attempts', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  sendJSON(res, 200, { attempts: db.attemptsOf(u.id, 100) });
});

/* ============ 原理图作品 ============ */
route('GET', '/api/sketches', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  sendJSON(res, 200, { sketches: db.listSketches(u.id) });
});
route('POST', '/api/sketches', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  if (!b.id || !b.json) return sendJSON(res, 400, { error: '缺少 id / json' });
  db.saveSketch({ id: b.id, userId: u.id, problemId: b.problemId, name: b.name || '未命名电路', json: b.json });
  sendJSON(res, 200, { ok: true });
});
route('GET', '/api/sketches/:id', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const s = db.getSketch(params.id);
  if (!s || (s.user_id !== u.id && u.role !== 'teacher')) return sendJSON(res, 404, { error: '未找到' });
  sendJSON(res, 200, { sketch: s });
});
route('DELETE', '/api/sketches/:id', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  db.deleteSketch(params.id, u.id);
  sendJSON(res, 200, { ok: true });
});

/* ============ 答疑 ============ */
route('POST', '/api/questions', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  if (!b.title) return sendJSON(res, 400, { error: '请填写问题标题' });
  const id = db.addQuestion({ userId: u.id, problemId: b.problemId, title: b.title, body: b.body, code: b.code, context: b.context });
  db.logEvent(u.id, 'question', { id });
  // 自动生成助教回答
  let auto = null;
  const cfg = llm.config;
  if (b.autoAnswer !== false) {
    if (cfg.enabled) {
      try {
        const msgs = [
          { role: 'system', content: SYSTEM_TUTOR + (cfg.systemExtra ? '\n' + cfg.systemExtra : '') },
          { role: 'user', content: buildTutorPrompt(b) }
        ];
        const r = await llm.chat(msgs, { maxTokens: 1600, noThinking: true });
        auto = r.content;
      } catch (e) {
        auto = `（大模型调用失败：${e.message}）\n\n` + LocalTutor.reply({ question: b.title + '\n' + (b.body || ''), code: b.code || '', schematic: safeParse(b.context), problem: b.problemId });
      }
    } else {
      auto = LocalTutor.reply({ question: b.title + '\n' + (b.body || ''), code: b.code || '', schematic: safeParse(b.context), problem: b.problemId });
    }
    if (auto) db.addAnswer({ questionId: id, authorId: null, role: 'ai', name: cfg.enabled ? 'AI 助教' : '离线助教（规则库）', body: auto });
  }
  sendJSON(res, 200, { id, autoAnswer: auto });
});

route('GET', '/api/questions', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const qs = u.role === 'teacher' ? db.listQuestions({ limit: 200 }) : db.listQuestions({ userId: u.id, limit: 100 });
  sendJSON(res, 200, { questions: qs });
});

route('GET', '/api/questions/:id', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const q = db.question(Number(params.id));
  if (!q) return sendJSON(res, 404, { error: '未找到' });
  if (u.role !== 'teacher' && q.user_id !== u.id) return sendJSON(res, 403, { error: '无权限' });
  sendJSON(res, 200, { question: q, answers: db.answers(q.id) });
});

route('POST', '/api/questions/:id/answer', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const q = db.question(Number(params.id));
  if (!q) return sendJSON(res, 404, { error: '未找到' });
  if (u.role !== 'teacher' && q.user_id !== u.id) return sendJSON(res, 403, { error: '无权限' });
  const b = await readJSON(req);
  if (!b.body) return sendJSON(res, 400, { error: '内容为空' });
  /*
   * asAi：云端大模型的回答由前端生成后回传入库。
   * 若按当前登录用户入库，学生提问下会出现"学生自己回答自己"的错误署名，
   * 因此服务端以固定身份记录（不采信前端传来的名字，避免伪造成他人）。
   * 仅限提问者本人使用，教师回答仍按教师身份入库。
   */
  // 归属校验按“是否提问者本人”判断，不限定角色（教师自测时也需要正确署名）
  const asAi = b.asAi === true && q.user_id === u.id;
  const id = db.addAnswer({
    questionId: q.id,
    authorId: asAi ? null : u.id,
    role: asAi ? 'ai' : u.role,
    name: asAi ? '云端 AI 助教' : (u.name || u.username),
    body: b.body
  });
  if (u.role === 'teacher' && b.close) db.setQuestionStatus(q.id, 'answered');
  sendJSON(res, 200, { id });
});

route('POST', '/api/questions/:id/status', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  db.setQuestionStatus(Number(params.id), b.status || 'open');
  sendJSON(res, 200, { ok: true });
});

function buildTutorPrompt(b) {
  const parts = [`【问题】${b.title}`];
  if (b.body) parts.push(`【描述】${b.body}`);
  if (b.problemId) parts.push(`【当前实验】${b.problemId}`);
  if (b.code) parts.push(`【学生代码】\n\`\`\`c\n${String(b.code).slice(0, 6000)}\n\`\`\``);
  const sc = safeParse(b.context);
  if (sc && sc.issues && sc.issues.length) {
    parts.push(`【平台原理图自动诊断结果】\n` + sc.issues.map(i => `- [${i.level}] ${i.msg}`).join('\n'));
  } else if (sc && sc.parts) {
    parts.push(`【原理图概要】元件：${(sc.parts || []).map(p => p.type).join(', ')}；导线 ${sc.wires?.length || 0} 条`);
  }
  parts.push('请分析可能的原因，并用提问的方式引导学生自己找到问题。');
  return parts.join('\n\n');
}
function safeParse(s) { if (!s) return null; if (typeof s === 'object') return s; try { return JSON.parse(s); } catch { return null; } }

/* ============ AI 对话（学生直接问代码/硬件） ============ */
route('POST', '/api/ai/chat', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  const cfg = llm.config;
  if (!cfg.enabled) {
    const txt = LocalTutor.reply({ question: b.question || '', code: b.code || '', schematic: safeParse(b.context), problem: b.problemId || '' });
    return sendJSON(res, 200, { ok: true, offline: true, content: txt });
  }
  try {
    const msgs = [{ role: 'system', content: SYSTEM_TUTOR + (cfg.systemExtra ? '\n' + cfg.systemExtra : '') }];
    for (const m of (b.history || []).slice(-8)) msgs.push({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content).slice(0, 4000) });
    /*
     * 知识库/联网检索结果由前端一并带上（server 端也做一次兜底检索），
     * 让"自建大模型"这条路径同样能用上教师资料，而不是只有云端路径受益。
     */
    let kbExtra = String(b.kbContext || '');
    if (!kbExtra) {
      try {
        const hits = kbSearch(`${b.question || ''} ${b.body || ''}`, 3);
        if (hits.length) kbExtra = '【教师知识库摘录】\n' + hits.map((h, i) => `(${i + 1}) ${h.text}`).join('\n\n');
      } catch { }
    }
    const userMsg = buildTutorPrompt({ title: b.question || '（无标题）', body: b.body, code: b.code, context: b.context, problemId: b.problemId })
      + (kbExtra ? '\n\n' + kbExtra + '\n\n（请优先依据以上资料回答；资料未覆盖时再凭通用经验，并说明这一点。）' : '');
    msgs.push({ role: 'user', content: userMsg });
    const r = await llm.chat(msgs, { noThinking: true });
    sendJSON(res, 200, { ok: true, offline: false, content: r.content, usage: r.usage, model: r.model });
  } catch (e) {
    const txt = `**大模型调用失败**：${e.message}\n\n---\n\n` + LocalTutor.reply({ question: b.question || '', code: b.code || '', schematic: safeParse(b.context), problem: b.problemId || '' });
    sendJSON(res, 200, { ok: true, offline: true, degraded: true, content: txt });
  }
});

/* ============ 实验提交（普通实验） ============
 * 学生交一次"代码 + 工程文件 + 原理图 + 报告"，教师可评分；
 * 是否允许改、能改几次由教师后台设置（allow_resubmit / max_resubmit）。
 */
function submissionPolicy() {
  const allow = settingOn('allow_resubmit', true);
  const max = Math.max(0, Number(db.getSetting('max_resubmit', '0')) || 0);   // 0 = 不限
  return { allowResubmit: allow, maxResubmit: max };
}

route('GET', '/api/submission-policy', async (req, res) => {
  sendJSON(res, 200, { ...submissionPolicy() });
});

/** 学生：查看自己的提交（含"还能不能改"的判定） */
route('GET', '/api/submissions/:problemId', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const pid = String(params.problemId || '');
  const pol = submissionPolicy();
  const row = u.role === 'teacher'
    ? null
    : db.getSubmission(u.id, pid);
  const revisions = row ? row.revision : 0;
  /*
   * 能不能改，按优先级判定：
   *   · 没交过 → 当然能交；
   *   · 教师打回 → 能改（打回就是让学生改的，不受"关闭修改/次数上限"限制）；
   *   · 已批阅   → 不能改（要改得教师先打回）；
   *   · 其余     → 看策略（允许修改 + 次数上限）。
   */
  const st = row ? (row.status || 'submitted') : '';
  const canEdit = !row ? true
    : st === 'returned' ? true
      : st === 'graded' ? false
        : (pol.allowResubmit && (pol.maxResubmit === 0 || revisions <= pol.maxResubmit));
  const remain = pol.maxResubmit === 0 ? -1 : Math.max(0, pol.maxResubmit - Math.max(0, revisions - 1));
  sendJSON(res, 200, {
    submission: row ? {
      id: row.id, revision: row.revision, code: row.code, files: row.files, schematic: row.schematic,
      report: joinReportImages(row.report, parseImages(row.images)), submittedAt: row.submitted_at, updatedAt: row.updated_at,
      score: row.score, comment: row.comment, gradedAt: row.graded_at,
      status: st, returnedAt: row.returned_at, returnReason: row.return_reason || '',
      evidence: row.evidence || ''
    } : null,
    policy: pol, canEdit, remain
  });
});

/**
 * 判定学生此刻能否提交某实验（两个入口共用：实验报告页 / 题目页的实验任务）。
 * 返回 { ok:true } 或 { ok:false, code, error }。
 */
function checkCanSubmit(userId, problemId) {
  const pol = submissionPolicy();
  const exist = db.getSubmission(userId, problemId);
  if (!exist) return { ok: true, policy: pol, exist: null };
  const st = exist.status || 'submitted';
  if (st === 'returned') return { ok: true, policy: pol, exist };          // 打回优先放行
  if (st === 'graded' || exist.graded_at) {
    return { ok: false, code: 409, error: '教师已批阅，本次提交已锁定。如需修改请联系教师打回。', policy: pol, exist };
  }
  if (!pol.allowResubmit) {
    return { ok: false, code: 409, error: '教师已关闭重复提交，本次提交不能再修改。如需重交请联系教师。', policy: pol, exist };
  }
  if (pol.maxResubmit > 0 && exist.revision > pol.maxResubmit) {
    return { ok: false, code: 409, error: `最多允许修改 ${pol.maxResubmit} 次，你已提交 ${exist.revision} 次，不能再改了。`, policy: pol, exist };
  }
  return { ok: true, policy: pol, exist };
}

/**
 * 把"提交实验结果"同步到实验任务的完成记录上。
 *
 * 学生可能从两个地方交作业：题目页的「提交本次实验」、报告页的「提交本次实验」。
 * 以前这两条路各写各的表——从报告页交完，教师的任务完成情况里还显示"未提交"。
 * 现在统一：只要产生了 submission，就把该实验对应任务的 open/submit 事件补上。
 */
function recordAssignmentDone(userId, problemId) {
  try {
    const a = db.sql.prepare('SELECT * FROM assignments WHERE problem_id=? AND published=1 ORDER BY id DESC LIMIT 1').get(String(problemId || ''));
    if (!a) return;
    const has = (kind) => db.sql.prepare('SELECT 1 FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind=?').get(a.id, userId, kind);
    if (!has('open')) {
      /*
       * 没有 open 事件时，用"该生在这个实验下最早一次编译"的时间当起点，
       * 而不是当前时刻 —— 否则 open 与 submit 同一秒，用时永远 0。
       */
      const first = db.sql.prepare(`SELECT MIN(created_at) t FROM attempts WHERE user_id=? AND problem_id=?`).get(userId, a.problem_id);
      db.sql.prepare('INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)')
        .run(a.id, userId, 'open', (first && first.t) || nowLocal());
    }
    if (!has('submit')) db.sql.prepare('INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)').run(a.id, userId, 'submit', nowLocal());
  } catch (e) {
    console.warn('[assignment] 同步完成记录失败：' + e.message);
  }
}

/** 学生：提交 / 更新 */
route('POST', '/api/submissions/:problemId', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  if (u.role !== 'student') return sendJSON(res, 403, { error: '教师不参与提交' });
  const pid = String(params.problemId || '');
  if (!db.sql.prepare('SELECT 1 FROM problems WHERE id=?').get(pid)) return sendJSON(res, 404, { error: '实验不存在' });
  const b = await readJSON(req);
  const guard = checkCanSubmit(u.id, pid);
  if (!guard.ok) return sendJSON(res, guard.code || 409, { error: guard.error });
  const pol = guard.policy;
  const exist = guard.exist;
  const code = String(b.code || '').slice(0, 200000);
  /* 提交里的报告图片同样与正文分离，避免截图 base64 被截断成乱码 */
  const repSplit = splitReportImages(b.report || '');
  const report = repSplit.body.slice(0, 200000);
  const repImages = JSON.stringify(repSplit.images);
  if (repSplit.images.reduce((n, s) => n + s.length, 0) > MAX_IMAGES_CHARS) {
    return sendJSON(res, 413, { error: '报告截图总大小超过 8MB，请减少截图数量' });
  }
  const files = typeof b.files === 'string' ? b.files.slice(0, 400000) : JSON.stringify(b.files || []);
  const schematic = typeof b.schematic === 'string' ? b.schematic.slice(0, 4 * 1024 * 1024) : JSON.stringify(b.schematic || '');
  const evidence = typeof b.evidence === 'string' ? b.evidence.slice(0, 900 * 1024) : JSON.stringify(b.evidence || '');
  if (!code.trim() && !report.trim() && !repSplit.images.length && !String(schematic).trim()) {
    return sendJSON(res, 400, { error: '代码、报告、原理图至少要提交一项' });
  }
  const r = db.saveSubmission({ userId: u.id, problemId: pid, code, files, schematic, report, evidence, images: repImages });
  recordAssignmentDone(u.id, pid);   // 两个入口共用一份"完成"记录
  db.logEvent(u.id, exist ? 'submission_update' : 'submission_submit', { problemId: pid, revision: r.row.revision });
  sendJSON(res, 200, { ok: true, revision: r.row.revision, updatedAt: r.row.updated_at, canEdit: pol.allowResubmit && (pol.maxResubmit === 0 || r.row.revision <= pol.maxResubmit) });
});

/** 教师：某实验（或全部）的提交列表 */
route('GET', '/api/teacher/submissions', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const q = url.parse(req.url, true).query;
  sendJSON(res, 200, {
    submissions: db.listSubmissions(q.problemId || '').map(r => ({
      id: r.id, problemId: r.problem_id, userId: r.user_id,
      username: r.username, name: r.name, className: r.class_name, studentNo: r.student_no,
      revision: r.revision, submittedAt: r.submitted_at, updatedAt: r.updated_at,
      score: r.score, comment: r.comment, gradedAt: r.graded_at,
      status: r.status || 'submitted', returnReason: r.return_reason || '', returnedAt: r.returned_at,
      hasCode: !!String(r.code || '').trim(), hasReport: !!String(r.report || '').trim(),
      hasSchematic: !!String(r.schematic || '').trim(),
      // 轻量摘要：列表里直接显示"交了什么"，不必等教师点预览
      summary: (() => { try { return JSON.parse(r.summary || '{}'); } catch { return {}; } })()
    })),
    policy: submissionPolicy()
  });
});

/** 教师：取一份提交的完整内容（代码/原理图/报告都是大字段，列表里不带） */
route('GET', '/api/teacher/submissions/:id', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const r = db.sql.prepare(`SELECT s.*, u.username, u.name, u.class_name, u.student_no
    FROM submissions s JOIN users u ON u.id=s.user_id WHERE s.id=?`).get(Number(params.id));
  if (!r) return sendJSON(res, 404, { error: '提交不存在' });
  sendJSON(res, 200, {
    submission: {
      id: r.id, problemId: r.problem_id, userId: r.user_id, username: r.username, name: r.name,
      className: r.class_name, studentNo: r.student_no, revision: r.revision,
      code: r.code, files: r.files, schematic: r.schematic,
      report: joinReportImages(r.report, parseImages(r.images)), evidence: r.evidence || '',
      summary: (() => { try { return JSON.parse(r.summary || '{}'); } catch { return {}; } })(),
      submittedAt: r.submitted_at, updatedAt: r.updated_at, score: r.score, comment: r.comment,
      status: r.status, returnReason: r.return_reason || ''
    }
  });
});

/** 教师：打回给学生修改（可写原因，学生端会看到） */
route('POST', '/api/teacher/submissions/:id/return', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const row = db.sql.prepare('SELECT * FROM submissions WHERE id=?').get(Number(params.id));
  if (!row) return sendJSON(res, 404, { error: '提交不存在' });
  const reason = String(b.reason || '').slice(0, 1000);
  if (!reason.trim()) return sendJSON(res, 400, { error: '请填写打回原因，学生需要知道要改什么' });
  const r = db.returnSubmission(params.id, { reason, teacherId: u.id });
  db.logEvent(u.id, 'submission_return', { id: params.id, reason: reason.slice(0, 200) });
  sendJSON(res, 200, { ok: true, submission: { id: r.id, status: r.status, returnReason: r.return_reason, returnedAt: r.returned_at } });
});

/** 教师：评分 / 评语 */
route('POST', '/api/teacher/submissions/:id/grade', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const score = b.score === '' || b.score == null ? null : Number(b.score);
  if (score != null && (!isFinite(score) || score < 0 || score > 100)) return sendJSON(res, 400, { error: '分数需在 0~100 之间' });
  const r = db.gradeSubmission(params.id, { score, comment: b.comment, teacherId: u.id });
  db.logEvent(u.id, 'submission_grade', { id: params.id, score });
  sendJSON(res, 200, { ok: true, submission: { id: r.id, score: r.score, comment: r.comment, gradedAt: r.graded_at } });
});

/*
 * 批改页与成绩册共用同一套评分（grade_scores，权重满分制）。
 * 早期批改页写 submissions.score（0–100），成绩册写 grade_scores（权重分），
 * 两张表两套口径互不相通 —— 老师在批改页打的分成绩册看不到，反之亦然。
 * 以下两个接口让批改页直接读写成绩册的子项分数，批改与成绩册成为同一份数据。
 */

/** 读某学生在某实验环节的各子项分数（键为 itemKey → 分数），供批改页预填 */
route('GET', '/api/teacher/submission-grade-items', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const problemId = String(new URL(req.url, 'http://x').searchParams.get('problemId') || '');
  const userId = Number(new URL(req.url, 'http://x').searchParams.get('userId') || 0);
  if (!problemId || !userId) return sendJSON(res, 400, { error: '缺少 problemId / userId' });
  const scheme = loadScheme();
  // 环节 key 历史上两种格式并存（'led_flow' 与 'p:led_flow'），都兼容
  let stageKey = 'p:' + problemId;
  let stage = (scheme.stages || []).find(x => x.key === stageKey);
  if (!stage) { stageKey = problemId; stage = (scheme.stages || []).find(x => x.key === stageKey); }
  if (!stage) return sendJSON(res, 200, { stageKey: 'p:' + problemId, items: [], scores: {} });
  const items = (scheme.items || []).map(x => ({ key: x.key, title: x.title, weight: x.weight, mode: x.mode || 'manual' }));
  const scores = {};
  for (const it of items) {
    const row = db.sql.prepare('SELECT score FROM grade_scores WHERE user_id=? AND stage_key=? AND item_key=?')
      .get(userId, stageKey, it.key);
    if (row && row.score != null) scores[it.key] = row.score;
  }
  sendJSON(res, 200, { stageKey, items, scores });
});

/** 写某学生在某实验环节的多维分数（只写传入的子项，未传的不动；传 null 表示清除） */
route('POST', '/api/teacher/submission-grade-items', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const problemId = String(b.problemId || '');
  const userId = Number(b.userId || 0);
  const scores = b.scores && typeof b.scores === 'object' ? b.scores : null;
  if (!problemId || !userId || !scores) return sendJSON(res, 400, { error: '参数不完整' });
  const scheme = loadScheme();
  let stageKey = 'p:' + problemId;
  if (!(scheme.stages || []).some(x => x.key === stageKey)) stageKey = problemId;
  const itemMap = new Map((scheme.items || []).map(x => [x.key, x]));
  const st = db.sql.prepare(`INSERT INTO grade_scores (user_id,stage_key,item_key,score,comment,updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id,stage_key,item_key) DO UPDATE SET score=excluded.score, updated_at=excluded.updated_at`);
  let n = 0;
  for (const [itemKey, val] of Object.entries(scores)) {
    const it = itemMap.get(itemKey);
    if (!it) continue;
    if (val === '' || val === null) {
      db.sql.prepare('DELETE FROM grade_scores WHERE user_id=? AND stage_key=? AND item_key=?').run(userId, stageKey, itemKey);
      n++; continue;
    }
    const v = Number(val);
    const max = Math.max(0, Number(it.weight) || 100);
    if (!isFinite(v) || v < 0 || v > max)
      return sendJSON(res, 400, { error: `「${it.title}」分数应在 0–${max} 之间` });
    st.run(userId, stageKey, itemKey, v, '', nowLocal());
    n++;
  }
  db.logEvent(u.id, 'submission_grade_items', { problemId, userId, count: n });
  sendJSON(res, 200, { ok: true, updated: n, stageKey });
});

/* ============ 教师端 ============ */
/*
 * 学生名单批量补全：按名单逐行匹配平台学生（学号优先，其次账号=学号/账号含学号/姓名唯一），
 * 命中的学生补齐 学号/姓名/班级（账号与密码绝不动）。apply=false 只出报告不写库。
 */
route('POST', '/api/teacher/students/bulk-match', async (req, res) => {
  const t = requireRole(req, res, 'teacher'); if (!t) return;
  const b = await readJSON(req);
  const roster = Array.isArray(b.roster) ? b.roster : [];
  const apply = b.apply === true;
  if (!roster.length) return sendJSON(res, 400, { error: '名单为空' });
  const students = db.sql.prepare("SELECT * FROM users WHERE role='student'").all();
  const norm = (x) => String(x || '').replace(/\s+/g, '');
  const byNo = new Map(), byName = new Map();
  for (const st of students) {
    if (st.student_no) byNo.set(norm(st.student_no), st);
    if (st.name) { const arr = byName.get(norm(st.name)) || []; arr.push(st); byName.set(norm(st.name), arr); }
  }
  const report = { matched: [], updated: 0, ambiguous: [], unmatchedRoster: [], platformOnly: [] };
  const used = new Set();
  for (const r of roster) {
    const no = norm(r.no), name = norm(r.name), cls = String(r.cls || '').trim();
    if (!no && !name) continue;
    let hit = null, how = '';
    if (no && byNo.has(no)) { hit = byNo.get(no); how = '学号一致'; }
    if (!hit && no) { const x = students.find(x2 => norm(x2.username) === no); if (x) { hit = x; how = '账号即学号'; } }
    if (!hit && no) { const x = students.find(x2 => norm(x2.username).includes(no)); if (x) { hit = x; how = '账号含学号'; } }
    if (!hit && name) {
      const arr = byName.get(name) || [];
      if (arr.length === 1) { hit = arr[0]; how = '姓名一致'; }
      else if (arr.length > 1) { report.ambiguous.push({ no, name, candidates: arr.map(a => a.username), note: '平台内重名' }); continue; }
    }
    if (!hit && name) { const x = students.find(x2 => norm(x2.username) === name); if (x) { hit = x; how = '账号即姓名'; } }
    if (!hit) { report.unmatchedRoster.push({ no, name, cls }); continue; }
    if (used.has(hit.id)) { report.ambiguous.push({ no, name, candidates: [hit.username], note: '同一账号被多行名单命中' }); continue; }
    used.add(hit.id);
    report.matched.push({ username: hit.username, how, no, name, cls, before: { studentNo: hit.student_no || '', name: hit.name || '', className: hit.class_name || '' } });
    if (apply) {
      db.sql.prepare('UPDATE users SET student_no=?, name=?, class_name=? WHERE id=?')
        .run(no || hit.student_no || '', name || hit.name || '', cls || hit.class_name || '', hit.id);
      report.updated++;
    }
  }
  report.platformOnly = students.filter(x => !used.has(x.id)).map(x => ({ username: x.username, name: x.name || '', studentNo: x.student_no || '' }));
  db.logEvent(t.id, 'students_bulk_match', { roster: roster.length, matched: report.matched.length, updated: report.updated, apply });
  sendJSON(res, 200, report);
});

route('GET', '/api/teacher/students', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  sendJSON(res, 200, { students: db.listStudents(), classes: db.classes() });
});

/*
 * 导入名单 + 注册状态。
 *
 * 为什么需要这个接口：/api/teacher/students 只返回**已建账号**的学生，
 * 而"班级+姓名"这类名单本来就是不建账号的（没有学号可当账号名），
 * 教师在界面上就看不到自己刚导进去的名单，更无从知道谁还没注册。
 * 这里把 roster 快照与 users 表按「班级+姓名 / 学号」对齐，逐条给出状态。
 */
route('GET', '/api/teacher/roster', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const roster = db.getJSON('roster', []);
  const students = db.listStudents();

  // 建两个索引：学号 → 账号；班级+姓名 → 账号
  const byNo = new Map(), byName = new Map();
  for (const s of students) {
    const no = normKey(s.student_no);
    if (no) byNo.set(no, s);
    const key = normKey(s.class_name) + '\u0001' + normKey(s.name);
    if (!byName.has(key)) byName.set(key, s);
  }

  const rows = roster.map(r => {
    const no = normKey(r.studentNo);
    const key = normKey(r.className) + '\u0001' + normKey(r.name);
    const acct = (no && byNo.get(no)) || byName.get(key) || null;
    return {
      studentNo: r.studentNo || '',
      className: r.className || '',
      name: r.name || '',
      registered: !!acct,
      userId: acct ? acct.id : null,
      username: acct ? acct.username : '',
      active: acct ? !!acct.active : false,
      lastLogin: acct ? acct.last_login : null,
      // 名单里有学号、但账号的学号与之不同 —— 说明学生注册时自己填的学号，
      // 或者教师改了名单，值得提醒但不算错误
      studentNoMismatch: !!(acct && no && normKey(acct.student_no) !== no)
    };
  }).sort((a, b) => (a.className || '').localeCompare(b.className || '', 'zh') || (a.name || '').localeCompare(b.name || '', 'zh'));

  const registered = rows.filter(r => r.registered).length;
  sendJSON(res, 200, {
    rows,
    summary: {
      total: rows.length,
      registered,
      pending: rows.length - registered,
      classes: [...new Set(rows.map(r => r.className).filter(Boolean))],
      // 有账号但不在名单里的学生（自建号/试听），提示教师注意
      extraAccounts: students.filter(s => {
        const key = normKey(s.class_name) + '\u0001' + normKey(s.name);
        const no = normKey(s.student_no);
        return !(no && byNo.get(no)) && !byName.has(key);
      }).length
    },
    rosterMatch: rosterMatchMode()
  });
});

/* ---------------- 教师：实验管理（批量发布/取消发布） ---------------- */
route('GET', '/api/teacher/problems', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const rows = db.sql.prepare('SELECT id,title,chapter,difficulty,published,edited,updated_at,order_no FROM problems ORDER BY order_no').all();
  sendJSON(res, 200, {
    problems: rows.map(r => ({
      id: r.id, title: r.title, chapter: r.chapter || '', difficulty: r.difficulty || '',
      published: r.published !== 0, edited: !!r.edited, updatedAt: r.updated_at || '',
      // 只有题库发布的实验可删；内置实验（seed 里定义的）只能取消发布
      deletable: String(r.id).startsWith('bk_') && !PROBLEMS.some(p => p.id === r.id)
    }))
  });
});

route('POST', '/api/teacher/problems/publish', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const ids = Array.isArray(b.ids) ? b.ids.map(String).filter(Boolean) : [];
  if (!ids.length) return sendJSON(res, 400, { error: '没有选中任何实验' });
  const on = b.published !== false;
  const st = db.sql.prepare('UPDATE problems SET published=?, updated_at=? WHERE id=?');
  const at = new Date().toLocaleString('sv-SE').replace('T', ' ');
  let n = 0;
  for (const id of ids) { const r = st.run(on ? 1 : 0, at, id); n += r.changes || 0; }
  db.logEvent(u.id, 'problems_publish', { count: n, published: on });
  sendJSON(res, 200, { ok: true, updated: n, published: on });
});

/**
 * 教师：删除误添加的实验题目（仅限题库发布的题，内置实验不可删）。
 * 级联清掉该实验关联的任务/提交/报告/提问/作品/记录，避免留下孤儿数据。
 * 内置 seed 题（PROBLEMS 里的）只能取消发布，不能删除——否则重启会被 seed 加回来，
 * 造成"删了又出现"的困惑，且会破坏课程默认实验。
 */
route('POST', '/api/teacher/problems/delete', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(String).filter(Boolean))] : [];
  if (!ids.length) return sendJSON(res, 400, { error: '没有选中要删除的实验' });
  const builtin = new Set(PROBLEMS.map(p => p.id));
  const illegal = ids.filter(id => builtin.has(id) || !id.startsWith('bk_'));
  if (illegal.length) return sendJSON(res, 400, { error: '内置实验不能删除（只能取消发布）：' + illegal.join('、') });
  const CASCADE = ['assignments', 'submissions', 'reports', 'attempts', 'questions', 'sketches', 'events'];
  const at = new Date().toLocaleString('sv-SE').replace('T', ' ');
  let removed = 0; const details = [];
  const sql = db.sql;
  sql.exec('BEGIN');
  try {
    for (const id of ids) {
      const title = sql.prepare('SELECT title FROM problems WHERE id=?').get(id)?.title || id;
      const cnt = {};
      for (const t of CASCADE) {
        try { cnt[t] = sql.prepare(`DELETE FROM ${t} WHERE problem_id=?`).run(id).changes || 0; } catch { cnt[t] = 0; }
      }
      const gone = sql.prepare('DELETE FROM problems WHERE id=?').run(id).changes || 0;
      if (gone) { removed++; details.push({ id, title, ...cnt }); }
    }
    sql.exec('COMMIT');
  } catch (e) {
    try { sql.exec('ROLLBACK'); } catch { }
    return sendJSON(res, 500, { error: '删除失败已回滚：' + e.message });
  }
  db.logEvent(u.id, 'problems_delete', { ids, removed, details });
  sendJSON(res, 200, { ok: true, removed, details });
});

/* 从名单里移除一条（导错了名字/班级时用；不影响已注册的账号） */
route('POST', '/api/teacher/roster/delete', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const no = normKey(b.studentNo), cls = normKey(b.className), name = normKey(b.name);
  const roster = db.getJSON('roster', []);
  const kept = roster.filter(r => !(normKey(r.studentNo) === no && normKey(r.className) === cls && normKey(r.name) === name));
  if (kept.length === roster.length) return sendJSON(res, 404, { error: '名单里没有找到这一条' });
  db.setSetting('roster', kept);
  db.logEvent(u.id, 'roster_delete', { studentNo: no, className: cls, name });
  sendJSON(res, 200, { ok: true, removed: roster.length - kept.length, total: kept.length });
});

/*
 * 整库导出（教师）：用于服务器间迁移 / 手动备份。
 * 用 VACUUM INTO 生成一致性快照（运行中有并发写入也能拿到完整一致的库），
 * 下载完成后删除临时文件。含密码哈希与学生数据 —— 接口有教师鉴权，
 * 教师密码泄露即等同于整库泄露，务必保管好。
 */
route('GET', '/api/teacher/db-export', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const tmp = path.join(DATA, `mculab-export-${Date.now()}.db`);
  try {
    db.sql.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const buf = fs.readFileSync(tmp);
    db.logEvent(u.id, 'db_export', { bytes: buf.length });
    send(res, 200, buf, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="mculab-${new Date().toISOString().slice(0, 10)}.db"`,
      'Cache-Control': 'no-store'
    });
  } catch (e) {
    console.error('[db-export] FAILED:', e.message);
    sendJSON(res, 500, { error: '导出失败：' + e.message });
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 快照可能未生成 */ }
  }
});

route('POST', '/api/teacher/students/import', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const text = b.text || '';
  if (!text.trim()) return sendJSON(res, 400, { error: '导入内容为空' });
  const { rows } = parseStudentTable(text);
  if (!rows.length) {
    return sendJSON(res, 400, {
      error: '未能解析出任何学生记录。每行至少要有一列"姓名"或"学号"；支持的列名：学号、姓名、班级、初始密码。'
    });
  }
  /*
   * 实际写入交给 db.importStudents()，命令行工具 tools/import_students.mjs
   * 调用的是同一个方法 —— 两边逻辑必须一致，否则会出现"命令行能导、界面导不进来"。
   */
  const result = db.importStudents(rows, {
    defaultPassword: b.defaultPassword || '123456',
    resetExisting: !!b.resetExisting
  });
  result.preview = rows.slice(0, 200);
  result.hasStudentNo = rows.some(r => String(r.studentNo || '').trim());
  db.logEvent(u.id, 'import_students', {
    created: result.created, updated: result.updated, skipped: result.skipped, rosterOnly: result.rosterOnly
  });
  sendJSON(res, 200, {
    ok: true,
    result,
    // 让教师一眼知道"这份名单没有学号，注册校验会按班级+姓名走"
    rosterMatch: rosterMatchMode(),
    rosterCount: result.rosterCount
  });
});

route('POST', '/api/teacher/students/:id/password', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const target = db.getUser(Number(params.id));
  if (!target) return sendJSON(res, 404, { error: '未找到该学生' });
  const pwd = String(b.password || '').trim();
  if (pwd.length < 6) return sendJSON(res, 400, { error: '密码至少 6 位' });
  db.setPassword(target.id, pwd, b.mustChange ? 1 : 0);
  db.logEvent(u.id, 'reset_pwd', { target: target.id });
  sendJSON(res, 200, { ok: true });
});

route('POST', '/api/teacher/students/:id/toggle', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const t = db.getUser(Number(params.id));
  if (!t) return sendJSON(res, 404, { error: '未找到' });
  db.sql.prepare('UPDATE users SET active=? WHERE id=?').run(t.active ? 0 : 1, t.id);
  sendJSON(res, 200, { ok: true, active: !t.active });
});

route('POST', '/api/teacher/students/delete', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const ids = [...new Set((b.ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return sendJSON(res, 400, { error: '没有指定要删除的学生' });
  if (ids.length > 500) return sendJSON(res, 400, { error: '一次最多删除 500 人' });

  const deleted = [], skipped = [];
  for (const id of ids) {
    /*
     * 逐个校验身份再删，不能只靠 WHERE 里的 role 判断：
     *  - 管理员（教师）账号绝不允许从这里删掉（否则一次误操作就没了后台）；
     *  - 不存在的 id 要报出来，避免前端静默以为删成功；
     *  - 学生本体删除后，残留的过程数据必须一起清掉，否则"删除"只删了
     *    名字，成绩册/任务记录里还能查到这个人（用户反馈的第二个现象）。
     */
    const row = db.sql.prepare('SELECT id, username, name, role FROM users WHERE id=?').get(id);
    if (!row) { skipped.push({ id, reason: 'notFound' }); continue; }
    if (row.role !== 'student') { skipped.push({ id, reason: 'notStudent', name: row.name || row.username }); continue; }

    /*
     * 用显式事务（node:sqlite 的 DatabaseSync 没有 better-sqlite3 那种 transaction() 包装）。
     * 中途失败就回滚，避免出现"过程数据删了、用户还在"的半截状态。
     */
    try {
      db.sql.exec('BEGIN');
      // 这几张表没有外键约束，必须显式清理
      db.sql.prepare('DELETE FROM assignment_events WHERE user_id=?').run(id);
      db.sql.prepare('DELETE FROM grade_scores WHERE user_id=?').run(id);
      db.sql.prepare('DELETE FROM open_submissions WHERE user_id=?').run(id);
      // attempts / questions / sketches / reports 有 ON DELETE CASCADE，随 users 一起走
      db.sql.prepare("DELETE FROM users WHERE id=? AND role='student'").run(id);
      db.sql.exec('COMMIT');
      deleted.push({ id, name: row.name || row.username });
    } catch (e) {
      try { db.sql.exec('ROLLBACK'); } catch { /* 回滚失败就交给运维 */ }
      skipped.push({ id, reason: 'error', message: e.message });
    }
  }

  /*
   * 名单快照（settings.roster）也要同步剔除，否则该生下次登录时
   * 还会被"名单内可直接注册"的规则重新创建出来，看起来像删不掉。
   */
  try {
    if (deleted.length) {
      const names = new Set(deleted.map(d => d.name));
      const roster = db.getJSON('roster', []);
      const kept = roster.filter(r => !names.has(r.name));
      if (kept.length !== roster.length) db.setSetting('roster', kept);
    }
  } catch (e) { console.warn('[delete-student] 名单快照同步失败：' + e.message); }

  db.logEvent(u.id, 'students_delete', { deleted: deleted.map(d => d.id), skipped });
  sendJSON(res, 200, { ok: true, deleted: deleted.length, skipped, names: deleted.map(d => d.name) });
});

route('GET', '/api/teacher/stats', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const stats = { students: db.studentStats(), problems: db.problemStats(), daily: db.dailyActivity(14), classes: db.classes() };
  sendJSON(res, 200, stats);
});

route('POST', '/api/teacher/analyze', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const stats = { students: db.studentStats(), problems: db.problemStats(), daily: db.dailyActivity(14), classes: db.classes() };
  const cfg = llm.config;
  if (!cfg.enabled) return sendJSON(res, 200, { ok: true, offline: true, content: LocalTutor.teacherReport(stats) });
  try {
    const r = await llm.chat([
      { role: 'system', content: SYSTEM_TEACHER },
      { role: 'user', content: '以下是《微控制器原理及应用》课程的学生练习数据（JSON）：\n\n```json\n' + JSON.stringify(stats, null, 1).slice(0, 20000) + '\n```\n\n请分析并给出教学建议。' }
    ], { maxTokens: 2600, noThinking: true });
    sendJSON(res, 200, { ok: true, offline: false, content: r.content });
  } catch (e) {
    sendJSON(res, 200, { ok: true, offline: true, degraded: true, content: `**大模型调用失败**：${e.message}\n\n---\n\n` + LocalTutor.teacherReport(stats) });
  }
});

route('GET', '/api/teacher/questions', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  sendJSON(res, 200, { questions: db.listQuestions({ limit: 300 }) });
});

/* 教师后台：AI 大模型 token 消耗统计（按日/月/选定时间段/总） */
route('GET', '/api/teacher/ai-usage', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const q = url.parse(req.url, true).query;
  const period = String(q.period || 'day');
  const today = new Date().toLocaleString('sv-SE').slice(0, 10);
  let from = '', to = '';
  if (period === 'day') from = to = today;
  else if (period === 'month') { from = today.slice(0, 7) + '-01'; to = today; }
  else if (period === 'range') { from = String(q.from || '').slice(0, 10); to = String(q.to || '').slice(0, 10); }
  const rows = db.aiUsageRows({ from, to });
  const sum = (arr, keyFn) => {
    const m = new Map();
    for (const r of rows) {
      const k = keyFn(r) || '未分类';
      const o = m.get(k) || { key: k, calls: 0, prompt: 0, completion: 0, total: 0 };
      o.calls++; o.prompt += r.prompt_tokens || 0; o.completion += r.completion_tokens || 0; o.total += r.total_tokens || 0;
      m.set(k, o);
    }
    return [...m.values()].sort((a, b) => a.key.localeCompare(b.key));
  };
  sendJSON(res, 200, {
    period, from, to,
    total: rows.reduce((a, r) => ({
      calls: a.calls + 1, prompt: a.prompt + (r.prompt_tokens || 0),
      completion: a.completion + (r.completion_tokens || 0), total: a.total + (r.total_tokens || 0)
    }), { calls: 0, prompt: 0, completion: 0, total: 0 }),
    byTime: period === 'month' ? sum(rows, r => (r.created_at || '').slice(0, 7)) : sum(rows, r => (r.created_at || '').slice(0, 10)),
    byKind: sum(rows, r => r.kind),
    byModel: sum(rows, r => r.model)
  });
});

/* ============ 实验报告 ============ */
route('GET', '/api/reports', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const q = url.parse(req.url, true).query;
  const r = db.getReport(u.id, q.problemId || '');
  if (r) r.content = joinReportImages(r.content, parseImages(r.images));
  sendJSON(res, 200, { report: r });
});

route('POST', '/api/reports', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  if (!b.content || !String(b.content).trim()) return sendJSON(res, 400, { error: '报告内容为空' });
  const exist = db.getReport(u.id, b.problemId || '');
  if (exist && exist.status === 'reviewed') return sendJSON(res, 409, { error: '该报告已被教师批阅，不能再修改' });
  /* 图片从正文拆出单独存，正文只留 asset:N 短引用，杜绝 base64 被截断成乱码 */
  let split;
  try { split = splitReportImages(b.content); }
  catch { return sendJSON(res, 400, { error: '报告内容格式异常' }); }
  const imgChars = split.images.reduce((n, s) => n + s.length, 0);
  if (imgChars > MAX_IMAGES_CHARS) return sendJSON(res, 413, { error: '截图总大小超过 8MB，请减少截图数量或重新压缩后再保存' });
  if (split.body.length > 200000) return sendJSON(res, 413, { error: '报告正文过长（上限 20 万字符），请精简文字' });
  const id = db.saveReport({
    userId: u.id, problemId: b.problemId || '', title: b.title || '',
    content: split.body,
    images: JSON.stringify(split.images),
    status: b.status === 'submitted' ? 'submitted' : 'draft',
    evidence: typeof b.evidence === 'string' ? b.evidence : JSON.stringify(b.evidence || {})
  });
  db.logEvent(u.id, b.status === 'submitted' ? 'report_submit' : 'report_save', { problemId: b.problemId, id });
  sendJSON(res, 200, { ok: true, id });
});

route('POST', '/api/reports/generate', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const b = await readJSON(req);
  const p = PROBLEMS.find(x => x.id === b.problemId) || null;
  const ctx = {
    title: b.title || p?.title || '实验报告',
    statement: p?.statement || '',
    code: String(b.code || '').slice(0, 12000),
    evidence: b.evidence || {},
    schematic: b.schematic || null,
    student: { name: u.name || u.username, className: u.class_name || '', studentNo: u.student_no || '' }
  };
  const cfg = llm.config;
  let content = null, offline = true;
  if (cfg.enabled) {
    try {
      const r = await llm.chat([
        {
          role: 'system', content: `你是电子信息类专业实验课教师，负责帮助学生起草《单片机原理及应用》实验报告。
要求：
1. 使用中文，Markdown 格式，包含以下一级标题：一、实验目的；二、实验原理；三、硬件电路设计；四、软件设计；五、实验结果与分析；六、问题与解决；七、心得体会。
2. 依据给定的真实代码、原理图与波形统计撰写，不要编造未给出的数据。
3. "实验结果与分析"要结合代码逻辑与端口/时序现象做定量说明（如延时时间、刷新率、波特率）。
4. "问题与解决"若学生未提供调试记录，请用教学口吻给出该实验最常见的 2–3 个典型问题及排查思路。
5. "心得体会"保留为【请学生补充】占位，不要代写。
6. 代码放在 \`\`\`c 代码块中，只摘录关键段落。`
        },
        { role: 'user', content: buildReportPrompt(ctx) }
      ], { maxTokens: 4096, noThinking: true });
      content = r.content; offline = false;
    } catch (e) {
      content = `> ⚠ 大模型调用失败（${e.message}），以下为离线模板草稿。\n\n` + offlineReport(ctx);
    }
  } else {
    content = offlineReport(ctx);
  }
  const id = db.getReport(u.id, b.problemId || '')?.id || null;
  sendJSON(res, 200, { ok: true, offline, content, id });
});

route('GET', '/api/teacher/reports', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const q = url.parse(req.url, true).query;
  sendJSON(res, 200, { reports: db.listReports({ problemId: q.problemId || null, status: q.status || null }) });
});

route('GET', '/api/teacher/reports/:id', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const r = db.report(Number(params.id));
  if (!r) return sendJSON(res, 404, { error: '未找到' });
  sendJSON(res, 200, { report: r });
});

route('POST', '/api/teacher/reports/:id/review', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  db.reviewReport(Number(params.id), { score: b.score, comment: b.comment, status: 'reviewed' });
  sendJSON(res, 200, { ok: true });
});

function buildReportPrompt(c) {
  const ev = c.evidence || {};
  const lines = [
    `【实验名称】${c.title}`,
    `【学生】${c.student.name} ${c.student.className} ${c.student.studentNo}`,
    '',
    '【实验指导书原文】',
    String(c.statement || '（无）').slice(0, 4000)
  ];
  if (c.code) lines.push('', '【学生最终代码】', '```c', c.code, '```');
  if (c.schematic) {
    const s = c.schematic;
    lines.push('', '【硬件电路（由原理图编辑器自动提取）】',
      `主控：${s.mcu || '—'}；元件：${Object.entries(s.parts || {}).map(([k, v]) => `${k}×${v}`).join('、') || '—'}；` +
      `导线 ${s.wires || 0} 条，电气网络 ${s.nets || 0} 个。`);
    if (s.diagnostics?.length) {
      lines.push('自动接线诊断：' + s.diagnostics.map(d => `[${d.level}] ${d.msg}`).join('；'));
    } else {
      lines.push('自动接线诊断：未发现常见错误。');
    }
  }
  lines.push('', '【仿真/调试实测数据】',
    `- 编译：${ev.compileOk ? '成功，' + (ev.hexSize || 0) + ' 字节' : '未成功编译'}`,
    `- 仿真时长：${ev.simCycles ? ev.simCycles + ' 个机器周期（约 ' + (ev.simCycles / 921600).toFixed(3) + ' 秒）' : '未记录'}`,
    `- GPIO 跳变次数：${ev.portEvents || 0}`,
    `- 串口记录：${ev.serialLog ? '有（' + ev.serialLog.length + ' 字符）' : '无'}`);
  lines.push('', '请据此撰写实验报告。');
  return lines.join('\n');
}

/** 离线模板：即使没有大模型也能交付一份结构完整、含真实数据的草稿 */
function offlineReport(c) {
  const ev = c.evidence || {};
  const s = c.schematic || {};
  const code = String(c.code || '');
  const delays = [...code.matchAll(/delay_ms\s*\(\s*(\d+)\s*\)/g)].map(m => Number(m[1]));
  const simSec = ev.simCycles ? (ev.simCycles / 921600) : 0;
  const diagTxt = (s.diagnostics && s.diagnostics.length)
    ? s.diagnostics.map(d => `- [${d.level}] ${d.msg}`).join('\n')
    : '- 平台自动诊断未发现常见接线错误（电源/地/EA/晶振/限流电阻等检查项通过）。';

  return `# ${c.title}

| 项目 | 内容 |
|---|---|
| 姓名 | ${c.student.name} |
| 班级 | ${c.student.className || '—'} |
| 学号 | ${c.student.studentNo || '—'} |
| 日期 | ${new Date().toLocaleDateString('zh-CN')} |

## 一、实验目的

${(c.statement || '').split('\n').filter(l => /目的/.test(l)).join('\n') || '掌握 8051 单片机的 I/O 口控制、定时器与中断的使用方法，能够独立完成硬件连接、程序编写与联合调试。'}

## 二、实验原理

本实验基于 STC89C52RC（8051 内核，12T 模式，11.0592 MHz 晶振）。
1 个机器周期 = 12 个振荡周期，因此机器周期频率为 11.0592 MHz / 12 = **921.6 kHz**，即每个机器周期约 **1.085 µs**。
${delays.length ? `程序中使用了 \`delay_ms(${delays[0]})\`，按 12T 模式估算，单次延时约 ${delays[0]} ms（软件延时受编译器优化与循环体指令数影响，实际值需用示波器/逻辑分析仪校准）。` : ''}

## 三、硬件电路设计

- 主控芯片：${s.mcu || 'STC89C52RC'}
- 使用元件：${Object.entries(s.parts || {}).map(([k, v]) => `${k} × ${v}`).join('、') || '—'}
- 导线 ${s.wires || 0} 条，形成 ${s.nets || 0} 个电气网络。

**平台自动接线诊断结果：**

${diagTxt}

## 四、软件设计

\`\`\`c
${code.slice(0, 2600)}${code.length > 2600 ? '\n/* …（完整代码见附件）… */' : ''}
\`\`\`

## 五、实验结果与分析

| 观测项 | 实测/统计值 |
|---|---|
| 编译结果 | ${ev.compileOk ? '成功，' + (ev.hexSize || 0) + ' 字节' : '未成功编译'} |
| 仿真运行时长 | ${simSec ? simSec.toFixed(3) + ' s（' + ev.simCycles + ' 个机器周期）' : '未记录'} |
| GPIO 电平跳变 | ${ev.portEvents || 0} 次 |
| 串口输出 | ${ev.serialLog ? '有数据（' + ev.serialLog.length + ' 字符）' : '无'} |

${ev.portEvents > 100 ? `仿真中记录到 ${ev.portEvents} 次引脚跳变，说明程序确实在持续改变端口状态，符合周期输出的预期。` : '建议在「仿真运行」中运行更长时间，再用「仪器」采集波形以获得更充分的时序证据。'}

## 六、问题与解决

> 本节请结合你实际调试中遇到的真实问题填写。以下是该实验的常见问题，供参考排查：

1. **现象**：LED 全亮或全灭，不流动。
   **排查**：确认接法为灌电流（P1 输出 0 才点亮）；若为拉电流接法，初值应取 0x01 而非 0xFE。
2. **现象**：流水太快看不清。
   **排查**：增大延时；注意 \`unsigned int\` 循环在 12T 下约每毫秒数百次空转，需按实测校准。
3. **现象**：仿真能跑但下载到实物不运行。
   **排查**：EA（31 脚）必须接 VCC；晶振与复位电路是否正确；ISP 下载需"先点下载再冷启动"。

## 七、心得体会

【请学生补充：你在本实验中最主要的收获、遇到的最大困难及解决过程、对硬件与软件协同的理解。】

---
*本报告由平台根据代码、原理图与仿真数据自动生成草稿（离线模板），学生需补充第六、七节后提交。*
`;
}

/* ============ 设置（大模型 / 平台） ============ */
/* ================================================================ 实验任务
 * 教师发布实验要求 + 起止时间；系统记录学生"第一次打开"与"提交"时间，
 * 用两者之差作为该实验用时（超过窗口的部分不计）。
 */
const nowLocal = () => {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const toDate = (s) => {
  if (!s) return null;
  const t = String(s).replace(' ', 'T');
  const d = new Date(t.length <= 16 ? t + ':00' : t);
  return isNaN(d) ? null : d;
};
/** 用时（分钟，保留 1 位）；超出教师设定窗口的部分截断 */
function minutesBetween(a, b, winStart, winEnd) {
  const s = toDate(a), e = toDate(b);
  if (!s || !e) return null;
  let from = s, to = e;
  const ws = toDate(winStart), we = toDate(winEnd);
  if (ws && from < ws) from = ws;
  if (we && to > we) to = we;
  let m = (to - from) / 60000;
  /*
   * 截断后如果变成负数（例如开始与提交都在窗口之外，或跨窗提交），
   * 直接按原始差值给，否则教师会看到"用时 0 分钟"这种明显不对的数。
   */
  if (m < 0) m = (e - s) / 60000;
  if (m < 0) m = 0;
  return Math.round(m * 10) / 10;
}

function rowToAssignment(r, includeTeacherOnly = false) {
  const out = {
    id: r.id, problemId: r.problem_id, title: r.title, requirement: r.requirement || '',
    startAt: r.start_at || '', endAt: r.end_at || '', published: !!r.published,
    showCode: (r.show_code ?? 1) !== 0,
    showSchematic: (r.show_schematic ?? 1) !== 0,
    createdAt: r.created_at
  };
  // AI 批改参考代码与专属要点仅教师可见，学生端接口绝不返回
  if (includeTeacherOnly) {
    out.aiRefCode = r.ai_ref_code || '';
    out.aiRubric = r.ai_rubric || '';
  }
  return out;
}

/* ---------------- 学生：可看到的任务 ---------------- */
route('GET', '/api/assignments', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const rows = u.role === 'teacher'
    ? db.sql.prepare('SELECT * FROM assignments ORDER BY id DESC').all()
    : db.sql.prepare('SELECT * FROM assignments WHERE published=1 ORDER BY id DESC').all();
  /*
   * 学生第一次看到任务列表里"正在开放"的任务，就记一次 open。
   *
   * 以前只有点「开始实验」才记，于是两类学生会被算成 0 分钟：
   *   · 直接去 IDE/报告页写代码，从没点过按钮；
   *   · 切到别的软件写代码、回来直接提交。
   * 用时是服务端时间戳之差，切屏本身不影响它；真正缺的是"起点"。
   */
  if (u.role === 'student') {
    const nowStr = nowLocal();
    for (const r of rows) {
      if (!r.published) continue;
      const ws = toDate(r.start_at), we = toDate(r.end_at);
      if (ws && toDate(nowStr) < ws) continue;
      if (we && toDate(nowStr) > we) continue;
      const has = db.sql.prepare("SELECT 1 FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open'").get(r.id, u.id);
      if (!has) db.sql.prepare("INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)").run(r.id, u.id, 'open', nowStr);
    }
  }
  const my = db.sql.prepare('SELECT assignment_id, kind, at FROM assignment_events WHERE user_id=? ORDER BY id ASC').all(u.id);
  const byA = new Map();
  for (const e of my) {
    if (!byA.has(e.assignment_id)) byA.set(e.assignment_id, {});
    // 打开时间取第一次，提交时间取第一次
    if (!byA.get(e.assignment_id)[e.kind]) byA.get(e.assignment_id)[e.kind] = e.at;
  }
  sendJSON(res, 200, {
    assignments: rows.map(r => {
      const a = rowToAssignment(r, u.role === 'teacher');
      const mine = byA.get(r.id) || {};
      const openedAt = mine.open || null, submittedAt = mine.submit || null;
      return {
        ...a, openedAt, submittedAt,
        minutes: openedAt && submittedAt ? minutesBetween(openedAt, submittedAt, a.startAt, a.endAt) : null,
        open: !!(a.startAt && toDate(nowLocal()) >= toDate(a.startAt) && (!a.endAt || toDate(nowLocal()) <= toDate(a.endAt)))
      };
    })
  });
});

/* 学生首次打开某实验 → 记录开始时间 */
route('POST', '/api/assignments/:id/open', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const a = db.sql.prepare('SELECT * FROM assignments WHERE id=?').get(Number(params.id));
  if (!a) return sendJSON(res, 404, { error: '任务不存在' });
  if (!a.published && u.role !== 'teacher') return sendJSON(res, 403, { error: '任务尚未发布' });
  const exists = db.sql.prepare("SELECT id FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open'").get(a.id, u.id);
  if (!exists) {
    db.sql.prepare("INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)").run(a.id, u.id, 'open', nowLocal());
  }
  const at = db.sql.prepare("SELECT at FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open' ORDER BY id LIMIT 1").get(a.id, u.id);
  sendJSON(res, 200, { openedAt: at ? at.at : null });
});

/* 学生提交 → 记录结束时间 */
route('POST', '/api/assignments/:id/submit', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  if (u.role === 'teacher') return sendJSON(res, 400, { error: '教师不参与提交' });
  const a = db.sql.prepare('SELECT * FROM assignments WHERE id=?').get(Number(params.id));
  if (!a) return sendJSON(res, 404, { error: '任务不存在' });
  if (!a.published) return sendJSON(res, 403, { error: '任务尚未发布' });

  /*
   * 题目页的「提交本次实验」现在也交作业本身（代码/工程/原理图/报告），
   * 不只是记一个时间戳 —— 否则教师在新加的「提交批改」里看不到这份提交，
   * 学生也会觉得"我明明交过了"。
   * 没带内容时（例如学生什么都没写就点了提交）只记时间，不建空提交。
   */
  const b = await readJSON(req).catch(() => ({}));
  let submission = null;
  const hasWork = b && (
    String(b.code || '').trim() || String(b.report || '').trim()
    || (Array.isArray(b.files) && b.files.some(f => String(f?.content || '').trim()))
    || String(b.schematic || '').trim()
  );
  if (hasWork && a.problem_id) {
    const guard = checkCanSubmit(u.id, a.problem_id);
    if (!guard.ok) return sendJSON(res, guard.code || 409, { error: guard.error });
    const r = db.saveSubmission({
      userId: u.id,
      problemId: a.problem_id,
      code: String(b.code || '').slice(0, 200000),
      files: Array.isArray(b.files) ? JSON.stringify(b.files).slice(0, 400000) : String(b.files || ''),
      schematic: typeof b.schematic === 'string' ? b.schematic.slice(0, 4 * 1024 * 1024) : JSON.stringify(b.schematic || ''),
      report: String(b.report || '').slice(0, 200000),
      evidence: typeof b.evidence === 'string' ? b.evidence.slice(0, 900 * 1024) : JSON.stringify(b.evidence || '')
    });
    submission = { revision: r.row.revision, status: r.row.status, updatedAt: r.row.updated_at };
    db.logEvent(u.id, guard.exist ? 'submission_update' : 'submission_submit', { problemId: a.problem_id, revision: r.row.revision, via: 'assignment' });
  }

  const open = db.sql.prepare("SELECT at FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open' ORDER BY id LIMIT 1").get(a.id, u.id);
  if (!open) {
    db.sql.prepare("INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)").run(a.id, u.id, 'open', nowLocal());
  }
  const done = db.sql.prepare("SELECT at FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='submit' ORDER BY id LIMIT 1").get(a.id, u.id);
  if (!done) {
    db.sql.prepare("INSERT INTO assignment_events (assignment_id,user_id,kind,at) VALUES (?,?,?,?)").run(a.id, u.id, 'submit', nowLocal());
  }
  const o = db.sql.prepare("SELECT at FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='open' ORDER BY id LIMIT 1").get(a.id, u.id);
  const sm = db.sql.prepare("SELECT at FROM assignment_events WHERE assignment_id=? AND user_id=? AND kind='submit' ORDER BY id LIMIT 1").get(a.id, u.id);
  sendJSON(res, 200, {
    openedAt: o ? o.at : null,
    submittedAt: sm ? sm.at : null,
    minutes: minutesBetween(o && o.at, sm && sm.at, a.start_at, a.end_at),
    submission
  });
});

/* ---------------- 教师：任务管理 ---------------- */
route('GET', '/api/teacher/assignments', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const rows = db.sql.prepare('SELECT * FROM assignments ORDER BY id DESC').all();
  /*
   * 与「实验题目」页同源，直接读 problems 表：
   * 题库「发布为实验」写入的 bk_* 实验也在其中，否则教师无法为这些实验新建任务
   * （历史 bug：只列 PROBLEMS 静态 18 项，线上唯一已发布的 bk_bank_mxmy4ut7 
   * 「例11-2波形发生器」在新建任务下拉框里找不到）。
   */
  const probs = db.sql.prepare('SELECT id,title,published FROM problems ORDER BY order_no').all();
  sendJSON(res, 200, {
    assignments: rows.map(r => rowToAssignment(r, true)),
    problems: probs.map(p => ({ id: p.id, title: p.title, published: p.published !== 0 }))
  });
});

route('POST', '/api/teacher/assignments', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const problemId = String(b.problemId || '').trim();
  const title = String(b.title || '').trim();
  if (!problemId || !title) return sendJSON(res, 400, { error: '请选择实验并填写任务名称' });
  const requirement = String(b.requirement || '');
  const startAt = String(b.startAt || '').trim();
  const endAt = String(b.endAt || '').trim();
  if (startAt && endAt && toDate(startAt) > toDate(endAt)) {
    return sendJSON(res, 400, { error: '开始时间不能晚于结束时间' });
  }
  const published = b.published ? 1 : 0;
  const old = b.id ? db.sql.prepare('SELECT * FROM assignments WHERE id=?').get(Number(b.id)) : null;
  // 未传的字段保留原值（与题库保存一致），避免局部更新把 AI 参考或公开开关意外清空
  const showCode = b.showCode != null ? (b.showCode ? 1 : 0) : (old?.show_code ?? 1);
  const showSchematic = b.showSchematic != null ? (b.showSchematic ? 1 : 0) : (old?.show_schematic ?? 1);
  const aiRefCode = b.aiRefCode != null ? String(b.aiRefCode).slice(0, 200000) : (old?.ai_ref_code || '');
  const aiRubric = b.aiRubric != null ? String(b.aiRubric).slice(0, 20000) : (old?.ai_rubric || '');
  if (b.id) {
    db.sql.prepare(`UPDATE assignments SET problem_id=?, title=?, requirement=?, start_at=?, end_at=?, published=?,
      show_code=?, show_schematic=?, ai_ref_code=?, ai_rubric=? WHERE id=?`)
      .run(problemId, title, requirement, startAt, endAt, published, showCode, showSchematic, aiRefCode, aiRubric, Number(b.id));
    db.logEvent(u.id, 'assignment_save', { id: Number(b.id), showCode, showSchematic, hasAiRef: !!aiRefCode.trim() });
    return sendJSON(res, 200, { ok: true, id: Number(b.id) });
  }
  const r = db.sql.prepare(`INSERT INTO assignments (problem_id,title,requirement,start_at,end_at,published,show_code,show_schematic,ai_ref_code,ai_rubric,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(problemId, title, requirement, startAt, endAt, published, showCode, showSchematic, aiRefCode, aiRubric, u.id);
  db.logEvent(u.id, 'assignment_save', { id: Number(r.lastInsertRowid), showCode, showSchematic, hasAiRef: !!aiRefCode.trim() });
  sendJSON(res, 200, { ok: true, id: Number(r.lastInsertRowid) });
});

route('POST', '/api/teacher/assignments/:id/delete', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const id = Number(params.id);
  db.sql.prepare('DELETE FROM assignment_events WHERE assignment_id=?').run(id);
  db.sql.prepare('DELETE FROM assignments WHERE id=?').run(id);
  sendJSON(res, 200, { ok: true });
});

/* 某任务的学生完成情况（打开/提交/用时） */
route('GET', '/api/teacher/assignments/:id/progress', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const a = db.sql.prepare('SELECT * FROM assignments WHERE id=?').get(Number(params.id));
  if (!a) return sendJSON(res, 404, { error: '任务不存在' });
  const evs = db.sql.prepare('SELECT * FROM assignment_events WHERE assignment_id=? ORDER BY id').all(a.id);
  const byUser = new Map();
  for (const e of evs) {
    if (!byUser.has(e.user_id)) byUser.set(e.user_id, {});
    const m = byUser.get(e.user_id);
    if (!m[e.kind]) m[e.kind] = e.at;
  }
  /*
   * 只列出启用的学生：重复注册/测试账号停用后，不应再出现在成绩册里
   * （否则同一人会以两行出现，学号列还会露出注册时乱填的班级名）。
   */
  const students = db.sql.prepare("SELECT id,username,name,class_name,student_no FROM users WHERE role='student' AND COALESCE(active,1)=1 ORDER BY class_name, student_no").all();
  sendJSON(res, 200, {
    assignment: rowToAssignment(a),
    rows: students.map(s => {
      const m = byUser.get(s.id) || {};
      return {
        id: s.id, username: s.username, name: s.name, className: s.class_name, studentNo: s.student_no,
        openedAt: m.open || null, submittedAt: m.submit || null,
        minutes: m.open && m.submit ? minutesBetween(m.open, m.submit, a.start_at, a.end_at) : null
      };
    })
  });
});

/* ---------------- 学情明细：某个学生的修改/仿真记录 + 是否在实验窗口内 ----------------
 * 教师最想知道的两件事：
 *   1. 这个学生到底写了什么、改了哪版（每次编译都留了完整代码）；
 *   2. 这些操作是在"教师规定的实验时间内"完成的，还是课外自己练的。
 * 因此把 attempts（代码+结果）与 assignments（时间窗）对齐后一起返回。
 */
route('GET', '/api/teacher/students/:id/activity', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const sid = Number(params.id);
  const st = db.sql.prepare("SELECT id,username,name,class_name,student_no FROM users WHERE id=? AND role='student'").get(sid);
  if (!st) return sendJSON(res, 404, { error: '学生不存在' });

  const q = new URL(req.url, 'http://x').searchParams;
  const limit = Math.max(1, Math.min(200, Number(q.get('limit') || 50)));

  const attempts = db.sql.prepare(`SELECT problem_id,kind,ok,code,message,created_at
    FROM attempts WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(sid, limit);

  const asg = db.sql.prepare('SELECT * FROM assignments ORDER BY id DESC').all();
  const evs = db.sql.prepare('SELECT assignment_id,kind,at FROM assignment_events WHERE user_id=?').all(sid);
  const evOf = new Map();
  for (const e of evs) {
    if (!evOf.has(e.assignment_id)) evOf.set(e.assignment_id, {});
    const m = evOf.get(e.assignment_id);
    if (!m[e.kind]) m[e.kind] = e.at;
  }

  const ts2 = (s) => toDate(s) ? toDate(s).getTime() : null;
  /** 该时间点落在哪个实验任务的窗口内；返回任务标题，否则 null（= 课外练习） */
  const windowOf = (problemId, at) => {
    const t = ts2(at); if (!t) return null;
    for (const a of asg) {
      if (problemId && a.problem_id !== problemId) continue;
      const s0 = ts2(a.start_at), e0 = ts2(a.end_at);
      if (s0 && t < s0) continue;
      if (e0 && t > e0) continue;
      if (!s0 && !e0) continue;   // 无窗口的任务不用于判定
      return { id: a.id, title: a.title };
    }
    return null;
  };

  sendJSON(res, 200, {
    student: { id: st.id, username: st.username, name: st.name, className: st.class_name, studentNo: st.student_no },
    assignments: asg.map(a => {
      const m = evOf.get(a.id) || {};
      return {
        id: a.id, title: a.title, problemId: a.problem_id,
        startAt: a.start_at || '', endAt: a.end_at || '',
        openedAt: m.open || null, submittedAt: m.submit || null,
        minutes: m.open && m.submit ? minutesBetween(m.open, m.submit, a.start_at, a.end_at) : null
      };
    }),
    timeline: attempts.map(a => {
      const win = windowOf(a.problem_id, a.created_at);
      return {
        at: a.created_at, kind: a.kind || 'compile', ok: !!a.ok,
        problemId: a.problem_id || '', message: a.message || '',
        inWindow: !!win, windowTitle: win ? win.title : '',
        code: String(a.code || '').slice(0, 6000)
      };
    })
  });
});

/* 高频编译错误统计 */
route('GET', '/api/teacher/errors', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const rows = db.sql.prepare(`SELECT problem_id, message, COUNT(*) n, COUNT(DISTINCT user_id) users
    FROM attempts WHERE ok=0 AND kind='compile' AND message<>''
    GROUP BY problem_id, message ORDER BY n DESC LIMIT 200`).all();
  const byProblem = new Map();
  for (const r of rows) {
    const pid = r.problem_id || '(未指定)';
    if (!byProblem.has(pid)) byProblem.set(pid, []);
    byProblem.get(pid).push({ message: r.message, count: r.n, users: r.users });
  }
  sendJSON(res, 200, {
    total: rows.reduce((a, b) => a + b.n, 0),
    groups: [...byProblem.entries()].map(([problemId, items]) => ({ problemId, items: items.slice(0, 10) }))
      .sort((a, b) => b.items[0].count - a.items[0].count)
  });
});

/* ================================================================ 知识库检索
 * 说明（务必如实告知使用者）：
 *   本实现是**关键词相关度检索**（中文按二元组切词 + IDF 加权），不是向量语义检索。
 *   不依赖任何 embedding 服务，因此离线也能用，但同义改写（如"上拉"vs"提拉"）召回较弱。
 *   若以后接入向量模型，只需替换 kbSearch 的打分部分，接口不变。
 */
const KB_STOP = new Set(['的', '了', '和', '是', '在', '我', '有', '就', '不', '人', '都', '一', '上', '也', '很', '到', '说', '要', '去', '会', '着', '没有', '看', '好', '自己', '这', '那', 'the', 'a', 'an', 'of', 'to', 'and', 'is', 'are', 'for', 'in', 'on', 'it']);

/** 中英混排切词：英文按单词，中文按二元组 */
function tokenize(text) {
  const out = [];
  const s = String(text || '').toLowerCase();
  const en = s.match(/[a-z][a-z0-9_]{1,}/g) || [];
  for (const w of en) if (!KB_STOP.has(w) && w.length > 2) out.push(w);
  const zh = s.replace(/[^\u4e00-\u9fa5]+/g, ' ');
  for (const seg of zh.split(/\s+/)) {
    for (let i = 0; i + 1 < seg.length; i++) {
      const bg = seg.slice(i, i + 2);
      if (!KB_STOP.has(bg)) out.push(bg);
    }
  }
  return out;
}

function splitChunks(text, size = 480, overlap = 80) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n{2,}/).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const p of paras) {
    if (buf && (buf.length + p.length) > size) {
      chunks.push(buf);
      buf = buf.slice(Math.max(0, buf.length - overlap)) + '\n' + p;
    } else {
      buf = buf ? buf + '\n\n' + p : p;
    }
  }
  if (buf.trim()) chunks.push(buf);
  return chunks.filter(c => c.trim().length >= 20).slice(0, 400);
}

/** 检索：返回最相关的若干片段 */
function kbSearch(query, limit = 3) {
  const qTokens = tokenize(query);
  if (!qTokens.length) return [];
  const qSet = new Set(qTokens);
  const docs = db.sql.prepare('SELECT id, title, content FROM kb_docs').all();

  const all = [];
  for (const d of docs) {
    for (const c of splitChunks(d.content)) {
      const t = tokenize(c);
      const tf = new Map();
      for (const tk of t) tf.set(tk, (tf.get(tk) || 0) + 1);
      all.push({ docId: d.id, title: d.title, text: c, tf, len: t.length || 1 });
    }
  }
  if (!all.length) return [];

  // IDF：在片段集合上统计，提升"晶振""串口"这类低频词的权重
  const df = new Map();
  for (const ch of all) for (const tk of new Set(ch.tf.keys())) df.set(tk, (df.get(tk) || 0) + 1);
  const N = all.length;
  const idf = (tk) => Math.log(1 + N / (1 + (df.get(tk) || 0)));

  for (const ch of all) {
    let score = 0;
    for (const tk of qSet) {
      const f = ch.tf.get(tk) || 0;
      if (f) score += (1 + Math.log(f)) * idf(tk);
    }
    // 长度归一，避免长片段天然占优
    ch.score = score / Math.sqrt(ch.len);
  }
  return all.filter(c => c.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

/* ---- 知识库管理（教师） ---- */
route('GET', '/api/kb/docs', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const rows = db.sql.prepare('SELECT id,title,filename,chars,created_at,created_by FROM kb_docs ORDER BY id DESC').all();
  sendJSON(res, 200, { docs: rows, totalChars: rows.reduce((a, b) => a + (b.chars || 0), 0) });
});

route('POST', '/api/kb/docs', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const title = String(b.title || '').trim() || String(b.filename || '').trim() || '未命名资料';
  const content = String(b.content || '');
  if (content.trim().length < 20) return sendJSON(res, 400, { error: '内容太短（至少 20 字）' });
  if (content.length > 2 * 1024 * 1024) return sendJSON(res, 400, { error: '单个文件超过 2MB，请拆分后上传' });
  const r = db.sql.prepare('INSERT INTO kb_docs (title,filename,content,chars,created_by) VALUES (?,?,?,?,?)')
    .run(title.slice(0, 120), String(b.filename || '').slice(0, 200), content, content.length, u.id);
  sendJSON(res, 200, { ok: true, id: Number(r.lastInsertRowid), chars: content.length });
});

route('POST', '/api/kb/docs/:id/delete', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  db.sql.prepare('DELETE FROM kb_docs WHERE id=?').run(Number(params.id));
  sendJSON(res, 200, { ok: true });
});

/* ---- 检索（教师与学生都可用：AI 回答前先查资料） ---- */
route('GET', '/api/kb/search', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const q = String(new URL(req.url, 'http://x').searchParams.get('q') || '');
  if (!q.trim()) return sendJSON(res, 200, { hits: [] });
  const hits = kbSearch(q, 3).map(h => ({ title: h.title, text: h.text, score: Number(h.score.toFixed(3)) }));
  sendJSON(res, 200, { hits });
});

/* ================================================================ 联网搜索
 * 采用可插拔设计：教师在后台上填服务商与密钥。未配置时接口明确返回"未启用"，
 * 不假装能搜。当前内置 Tavily（https://tavily.com）这一种，接口简单、按次计费。
 */
function getWebSearchCfg() {
  const get = (k) => (db.getSetting ? db.getSetting(k) : null);
  return {
    enabled: String(get('websearch_enabled') || '0') === '1',
    provider: get('websearch_provider') || 'tavily',
    apiKey: get('websearch_key') || '',
    maxResults: Number(get('websearch_max') || 5)
  };
}

route('GET', '/api/websearch/config', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const c = getWebSearchCfg();
  sendJSON(res, 200, { enabled: c.enabled, provider: c.provider, hasKey: !!c.apiKey, maxResults: c.maxResults });
});

route('POST', '/api/websearch/config', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  db.setSetting('websearch_enabled', b.enabled ? '1' : '0');
  db.setSetting('websearch_provider', String(b.provider || 'tavily').slice(0, 32));
  if (typeof b.apiKey === 'string' && b.apiKey.trim()) db.setSetting('websearch_key', b.apiKey.trim());
  if (b.maxResults) db.setSetting('websearch_max', String(Math.max(1, Math.min(10, Number(b.maxResults) || 5))));
  sendJSON(res, 200, { ok: true });
});

async function tavilySearch(q, maxResults) {
  const c = getWebSearchCfg();
  if (!c.apiKey) throw new Error('未配置搜索服务密钥');
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: c.apiKey, query: q, max_results: maxResults, search_depth: 'basic' })
  });
  if (!r.ok) throw new Error('搜索服务返回 ' + r.status);
  const j = await r.json();
  return (j.results || []).map(x => ({ title: x.title, url: x.url, snippet: String(x.content || '').slice(0, 600) }));
}

route('GET', '/api/websearch/search', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const c = getWebSearchCfg();
  if (!c.enabled) return sendJSON(res, 200, { enabled: false, hits: [], reason: '教师尚未启用联网搜索' });
  if (!c.apiKey) return sendJSON(res, 200, { enabled: false, hits: [], reason: '联网搜索已启用但缺少服务密钥' });
  const q = String(new URL(req.url, 'http://x').searchParams.get('q') || '').trim();
  if (!q) return sendJSON(res, 200, { enabled: true, hits: [] });
  try {
    const hits = await tavilySearch(q, c.maxResults);
    sendJSON(res, 200, { enabled: true, hits });
  } catch (e) {
    sendJSON(res, 200, { enabled: true, hits: [], reason: e.message });
  }
});

/* ================================================================ 开放性命题
 * 教师自由出题（不绑定内置 15 个实验），学生提交"原理图 + 代码 + 报告"三件套，
 * 教师给一个总分并写评语（开放性命题不拆子项，因为评分标准随题目而变）。
 */
function rowToOpenProblem(r, sub) {
  return {
    id: r.id, title: r.title, statement: r.statement || '',
    startAt: r.start_at || '', endAt: r.end_at || '', published: !!r.published,
    createdAt: r.created_at,
    submission: sub ? {
      id: sub.id, submittedAt: sub.submitted_at,
      score: sub.score, comment: sub.comment || '', gradedAt: sub.graded_at,
      hasSchematic: !!sub.schematic, hasCode: !!sub.code, hasReport: !!sub.report
    } : null
  };
}

/* 学生/教师：可见的开放题（学生只看已发布） */
route('GET', '/api/open-problems', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const rows = u.role === 'teacher'
    ? db.sql.prepare('SELECT * FROM open_problems ORDER BY id DESC').all()
    : db.sql.prepare('SELECT * FROM open_problems WHERE published=1 ORDER BY id DESC').all();
  const subs = u.role === 'student'
    ? db.sql.prepare('SELECT * FROM open_submissions WHERE user_id=?').all(u.id)
    : [];
  const byP = new Map(subs.map(x => [x.problem_id, x]));
  sendJSON(res, 200, { problems: rows.map(r => rowToOpenProblem(r, byP.get(r.id))) });
});

/* 教师：新建/编辑/删除 */
route('POST', '/api/teacher/open-problems', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const title = String(b.title || '').trim();
  if (!title) return sendJSON(res, 400, { error: '请填写命题名称' });
  const statement = String(b.statement || '');
  const startAt = String(b.startAt || '').trim();
  const endAt = String(b.endAt || '').trim();
  if (startAt && endAt && toDate(startAt) > toDate(endAt)) return sendJSON(res, 400, { error: '开始时间不能晚于结束时间' });
  const published = b.published ? 1 : 0;
  if (b.id) {
    db.sql.prepare('UPDATE open_problems SET title=?, statement=?, start_at=?, end_at=?, published=? WHERE id=?')
      .run(title, statement, startAt, endAt, published, Number(b.id));
    return sendJSON(res, 200, { ok: true, id: Number(b.id) });
  }
  const r = db.sql.prepare('INSERT INTO open_problems (title,statement,start_at,end_at,published,created_by) VALUES (?,?,?,?,?,?)')
    .run(title, statement, startAt, endAt, published, u.id);
  sendJSON(res, 200, { ok: true, id: Number(r.lastInsertRowid) });
});

route('POST', '/api/teacher/open-problems/:id/delete', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const id = Number(params.id);
  db.sql.prepare('DELETE FROM open_submissions WHERE problem_id=?').run(id);
  db.sql.prepare('DELETE FROM open_problems WHERE id=?').run(id);
  sendJSON(res, 200, { ok: true });
});

/* 学生：查看自己的提交（含完整内容，用于回填表单） */
route('GET', '/api/open-problems/:id/mine', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  const p = db.sql.prepare('SELECT * FROM open_problems WHERE id=?').get(Number(params.id));
  if (!p) return sendJSON(res, 404, { error: '命题不存在' });
  if (!p.published && u.role !== 'teacher') return sendJSON(res, 403, { error: '命题尚未发布' });
  const sub = u.role === 'student'
    ? db.sql.prepare('SELECT * FROM open_submissions WHERE problem_id=? AND user_id=?').get(p.id, u.id)
    : null;
  sendJSON(res, 200, {
    problem: rowToOpenProblem(p, sub),
    submission: sub ? { schematic: sub.schematic, code: sub.code, report: sub.report, submittedAt: sub.submitted_at, score: sub.score, comment: sub.comment } : null
  });
});

/* 学生：提交/更新三件套（可重复提交，覆盖前一次，但有提交时间记录） */
route('POST', '/api/open-problems/:id/submit', async (req, res, params) => {
  const u = requireRole(req, res); if (!u) return;
  if (u.role !== 'student') return sendJSON(res, 400, { error: '教师不参与提交' });
  const p = db.sql.prepare('SELECT * FROM open_problems WHERE id=?').get(Number(params.id));
  if (!p) return sendJSON(res, 404, { error: '命题不存在' });
  if (!p.published) return sendJSON(res, 403, { error: '命题尚未发布' });
  const b = await readJSON(req);
  const schematic = typeof b.schematic === 'string' ? b.schematic : JSON.stringify(b.schematic || '');
  const code = String(b.code || '');
  const report = String(b.report || '');
  if (!code.trim() && !report.trim() && !schematic.trim()) {
    return sendJSON(res, 400, { error: '代码、报告、原理图至少要提交一项' });
  }
  const at = nowLocal();
  const exist = db.sql.prepare('SELECT id FROM open_submissions WHERE problem_id=? AND user_id=?').get(p.id, u.id);
  if (exist) {
    db.sql.prepare(`UPDATE open_submissions SET schematic=?, code=?, report=?, submitted_at=? WHERE id=?`)
      .run(schematic, code, report, at, exist.id);
  } else {
    db.sql.prepare(`INSERT INTO open_submissions (problem_id,user_id,schematic,code,report,submitted_at)
      VALUES (?,?,?,?,?,?)`).run(p.id, u.id, schematic, code, report, at);
  }
  sendJSON(res, 200, { ok: true, submittedAt: at });
});

/* 教师：某命题的全部提交 */
route('GET', '/api/teacher/open-problems/:id/submissions', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const p = db.sql.prepare('SELECT * FROM open_problems WHERE id=?').get(Number(params.id));
  if (!p) return sendJSON(res, 404, { error: '命题不存在' });
  const rows = db.sql.prepare(`SELECT s.*, u.username, u.name, u.class_name, u.student_no
    FROM open_submissions s JOIN users u ON u.id = s.user_id
    WHERE s.problem_id=? ORDER BY s.submitted_at DESC`).all(p.id);
  const total = db.sql.prepare("SELECT COUNT(*) n FROM users WHERE role='student'").get().n;
  sendJSON(res, 200, {
    problem: rowToOpenProblem(p, null),
    totalStudents: total,
    rows: rows.map(r => ({
      id: r.id, userId: r.user_id, username: r.username, name: r.name,
      className: r.class_name, studentNo: r.student_no,
      submittedAt: r.submitted_at, score: r.score, comment: r.comment || '',
      hasSchematic: !!r.schematic, hasCode: !!r.code, hasReport: !!r.report
    }))
  });
});

/* 教师：查看某份提交的完整内容 */
route('GET', '/api/teacher/open-submissions/:id', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const r = db.sql.prepare(`SELECT s.*, u.username, u.name, p.title
    FROM open_submissions s JOIN users u ON u.id=s.user_id JOIN open_problems p ON p.id=s.problem_id
    WHERE s.id=?`).get(Number(params.id));
  if (!r) return sendJSON(res, 404, { error: '提交不存在' });
  sendJSON(res, 200, {
    id: r.id, title: r.title, name: r.name, username: r.username,
    schematic: r.schematic, code: r.code, report: r.report,
    submittedAt: r.submitted_at, score: r.score, comment: r.comment
  });
});

/* 教师：打分 + 评语 */
route('POST', '/api/teacher/open-submissions/:id/grade', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const id = Number(params.id);
  const row = db.sql.prepare('SELECT id FROM open_submissions WHERE id=?').get(id);
  if (!row) return sendJSON(res, 404, { error: '提交不存在' });
  const raw = b.score;
  const score = (raw === '' || raw === null || raw === undefined) ? null : Number(raw);
  if (score !== null && (!isFinite(score) || score < 0 || score > 100)) {
    return sendJSON(res, 400, { error: '分数应在 0–100 之间' });
  }
  db.sql.prepare('UPDATE open_submissions SET score=?, comment=?, graded_at=?, graded_by=? WHERE id=?')
    .run(score, String(b.comment || ''), nowLocal(), u.id, id);
  sendJSON(res, 200, { ok: true });
});

/* ================================================================ 成绩册
 * 结构：总成绩 = Σ(环节权重 × 环节得分) / Σ环节权重
 *       环节得分 = Σ(子项权重 × 子项分数) / Σ子项权重
 * 未打分的子项不计入分母；某环节全部未打分则该环节不参与总评。
 */
const DEFAULT_ITEMS = [
  { key: 'func', title: '功能实现', weight: 40 },
  { key: 'circuit', title: '电路设计', weight: 20 },
  { key: 'report', title: '实验报告', weight: 20 },
  { key: 'debug', title: '调试过程', weight: 20 }
];

function loadScheme() {
  let row = db.sql.prepare('SELECT * FROM grade_scheme WHERE id=1').get();
  if (!row) {
    const stages = PROBLEMS.map(p => ({ key: p.id, title: p.title, weight: 1 }));
    db.sql.prepare(`INSERT INTO grade_scheme (id,name,pass_score,decimals,stages,items,updated_at)
      VALUES (1,?,?,?,?,?,?)`).run('默认成绩方案', 60, 0, JSON.stringify(stages), JSON.stringify(DEFAULT_ITEMS), nowLocal());
    row = db.sql.prepare('SELECT * FROM grade_scheme WHERE id=1').get();
  }
  let stages = [], items = [];
  try { stages = JSON.parse(row.stages || '[]'); } catch { }
  try { items = JSON.parse(row.items || '[]'); } catch { }
  if (!items.length) items = DEFAULT_ITEMS;
  return { name: row.name, passScore: row.pass_score, decimals: row.decimals, stages, items };
}

function roundTo(v, decimals) {
  if (v == null) return null;
  const k = Math.pow(10, Math.max(0, Math.min(4, decimals | 0)));
  return Math.round(v * k) / k;
}

/** 由"扁平的打分表"计算某学生的环节分与总分 */
/*
 * 评分规则（2026-12-14 起）：**子项格子里填的就是得分，以该子项权重为满分**。
 * 例：子项「基础结果」权重 20 → 老师填 0~20，填 15 就是 15 分。
 * 环节得分 = 该环节所有子项分数之和（未打分的子项当 0，不参与满分分母）；
 * 总评     = Σ(环节权重 × 环节得分) / Σ环节权重。
 * 早期版本是"格子填 0–100 百分制再按权重折算"，两者口径相反，已按教师要求改为权重满分制。
 */
function computeStudent(scheme, scores) {
  const stageScores = {};
  let wSum = 0, acc = 0;
  for (const st of scheme.stages) {
    let s = 0, has = false;
    for (const it of scheme.items) {
      const v = scores[`${st.key}|${it.key}`];
      if (v == null) continue;
      has = true;
      // 兼容历史数据：旧百分制分数按权重折算，避免分数超过子项满分
      const max = Math.max(0, Number(it.weight) || 0);
      s += (v > max && max > 0) ? (v * max / 100) : v;
    }
    if (!has) { stageScores[st.key] = null; continue; }
    const sc = roundTo(s, 1);
    stageScores[st.key] = sc;
    const w = Number(st.weight) || 0;
    if (w > 0) { wSum += w; acc += w * sc; }
  }
  const total = wSum > 0 ? roundTo(acc / wSum, scheme.decimals) : null;
  return { stageScores, total };
}

/*
 * AI 评分建议：对某学生某子项给出 {score, reason, risks}。
 * 只返回建议，不落库——教师看到依据后点"采纳"才写入分数（人工在环，AI 不直接定分）。
 */
  /*
   * 批量 AI 建议：对某环节某子项，按 offset/limit 分页给所有已提交学生出建议（不落库）。
   * 分页是为了避开单次请求超时（每页 ~6 人 ≈ 10 秒内完成）；并发 3 路调用大模型。
   */
  /**
 * 取本实验关联任务提供的「AI 批改参考代码 / 专属批改要点」（仅教师可见）。
 * 显式指定 assignmentId 时以该任务为准；否则自动匹配该实验下已填参考信息的任务，
 * 优先已发布、最新保存的一条。学生端接口绝不返回这些内容。
 */
function getAiTaskContext(problemId, assignmentId) {
  let row = null;
  if (assignmentId != null && String(assignmentId) !== '') {
    row = db.sql.prepare('SELECT * FROM assignments WHERE id=? AND problem_id=?').get(Number(assignmentId), problemId);
  }
  if (!row) {
    row = db.sql.prepare(`SELECT * FROM assignments WHERE problem_id=? AND (TRIM(COALESCE(ai_ref_code,''))!='' OR TRIM(COALESCE(ai_rubric,''))!='')
      ORDER BY published DESC, id DESC LIMIT 1`).get(problemId);
  }
  if (!row) return null;
  return {
    id: row.id,
    title: row.title || '',
    code: String(row.ai_ref_code || '').trim(),
    rubric: String(row.ai_rubric || '').trim(),
    requirement: String(row.requirement || '').trim()
  };
}

function aiTaskPromptParts(ctx, cut) {
  if (!ctx) return [];
  const parts = [];
  if (ctx.requirement) parts.push('【本任务实验要求（学生实际收到的任务要求）】\n' + cut(ctx.requirement, 2000));
  if (ctx.rubric) parts.push('【本任务专属批改要点（教师规则，严格执行）】\n' + cut(ctx.rubric, 2500));
  if (ctx.code) parts.push('【本任务 AI 批改参考代码（仅教师提供，用于比对学生实现，严禁向学生透露）】\n' + cut(ctx.code, 7000));
  return parts;
}

route('POST', '/api/grade/ai-suggest-batch', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
    const b = await readJSON(req);
    const scheme = loadScheme();
    const item = (scheme.items || []).find(x => x.key === String(b.itemKey || ''));
    if (!item) return sendJSON(res, 404, { error: '没有找到该子项' });
    const mode = AI_MODES[item.mode] || AI_MODES.manual;
    if (mode.id === 'manual') return sendJSON(res, 400, { error: '该子项是手动评分' });
    const stageKey = String(b.stageKey || '');
    const problemId = stageKey.startsWith('p:') ? stageKey.slice(2) : '';
    if (!problemId) return sendJSON(res, 400, { error: '该环节未关联实验项目' });
    const prob = db.sql.prepare('SELECT title,statement FROM problems WHERE id=?').get(problemId);
    const all = db.sql.prepare('SELECT s.*, u.name AS uname, u.username, u.class_name, u.student_no FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.problem_id=? ORDER BY u.class_name, u.student_no').all(problemId);
    if (!all.length) return sendJSON(res, 200, { rows: [], total: 0, done: true });
    const offset = Math.max(0, Number(b.offset) || 0);
    const limit = Math.max(1, Math.min(10, Number(b.limit) || 6));
    const slice = all.slice(offset, offset + limit);
    const rubric = String(item.rubric || mode.rubric || '');
    const cut = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) + '\n…（已截断）' : t; };
    const aiTask = getAiTaskContext(problemId, b.assignmentId);
    const aiTaskParts = aiTaskPromptParts(aiTask, cut);
    const gradeOne = async (sub) => {
      let schBrief = '（未提交原理图）';
      if (sub.schematic) { try { const j = JSON.parse(sub.schematic); schBrief = '元件 ' + (j.parts || []).length + ' 个、导线 ' + (j.wires || []).length + ' 条'; } catch { schBrief = '（原理图无法解析）'; } }
      const prompt = [
        '题目：《' + (prob ? prob.title : problemId) + '》',
        '题目要求（节选）：' + cut(prob ? prob.statement : '', 1500),
        '\n评分维度：' + mode.label,
        '判定要点（教师规则，严格执行）：' + rubric,
        ...aiTaskParts,
        '\n学生：' + (sub.uname || sub.username) + '（' + (sub.class_name || '') + ' ' + (sub.student_no || '') + '）',
        '\n【学生提交的代码】\n' + cut(sub.code || '（未提交代码）', 5000),
        '\n【原理图摘要】' + schBrief,
        '\n【实验报告】\n' + cut(sub.report || '（未提交报告）', 3000),
        '\n【仿真/调试证据摘要】\n' + cut(sub.summary || sub.evidence || '（无证据记录）', 1500),
        '\n【重要·评分口径】本维度满分为 ' + (Number(item?.weight) || 100) + ' 分（即该子项权重）。' +
        '请严格按此满分给分：score 必须是 0 ~ ' + (Number(item?.weight) || 100) + ' 的数（可含小数），' +
        '不要按百分制给分，也不要给超过满分的分数。只输出 JSON：{"score": 分数, "reason": "两三句话说明给分依据", "risks": "可疑点；没有则空字符串"}'
      ].join('\n');
      try {
        const out = await llm.chat([
          { role: 'system', content: '你是嵌入式课程（8051/STC89C52）的评分助教。评分必须严格依据给定的判定要点，看重证据与具体细节。只输出 JSON。' },
          { role: 'user', content: prompt }
        ], { temperature: 0.2, maxTokens: 700, noThinking: true, timeoutMs: 60000 });
        const text = String((out && out.content) || out || '');
        const m = text.match(/\{[\s\S]*\}/);
        let data = null;
        if (m) { try { data = JSON.parse(m[0]); } catch { } }
        if (!data || typeof data.score !== 'number') return { error: '返回无法解析' };
        return { score: Math.max(0, Math.min(100, Math.round(data.score))), reason: String(data.reason || ''), risks: String(data.risks || '') };
      } catch (e) { return { error: e.message }; }
    };
    // 3 路并发
    const rows = [];
    for (let i = 0; i < slice.length; i += 3) {
      const chunk = slice.slice(i, i + 3);
      const outs = await Promise.all(chunk.map(sub => gradeOne(sub)));
      chunk.forEach((sub, k) => {
        rows.push({
          userId: sub.user_id, name: sub.uname || sub.username, studentNo: sub.student_no || '',
          className: sub.class_name || '',
          score: outs[k].score ?? null, reason: outs[k].reason || '', risks: outs[k].risks || '',
          error: outs[k].error || ''
        });
      });
    }
    db.logEvent(u.id, 'ai_grade_batch', { problemId, itemKey: item.key, offset, count: rows.length });
    sendJSON(res, 200, { rows, total: all.length, done: offset + slice.length >= all.length });
  });

/* ---------------- 数据备份：单位服务器每日上传快照 / 教师查看下载 ---------------- */
const BACKUP_DIR = path.join(DATA, 'backups');
function ensureBackupDir() { if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true }); return BACKUP_DIR; }

/* ---------------- 快照导出/恢复：灾备接管 ----------------
 * 场景：单位服务器宕机或数据损坏 → 在任意一套环境用最近快照恢复出可用系统。
 * 安全约定：
 *   · 只替换学生与业务数据，**教师账号永不覆盖**（避免恢复后把自己锁在门外）；
 *   · 恢复前自动把当前库导出为 pre-restore-<时间>.json.gz 存进 data/backups/，可回滚；
 *   · 必须显式传 confirm:'RESTORE' 才执行。
 */
function nowStamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}
const SNAP_TABLES = [
  ['submissions', 'SELECT id,user_id,problem_id,code,schematic,report,revision,summary,status,score,comment,graded_at,graded_by,returned_at,return_reason,submitted_at,updated_at FROM submissions'],
  ['grade_scores', 'SELECT * FROM grade_scores'],
  ['grade_scheme', 'SELECT * FROM grade_scheme'],
  ['problems', 'SELECT id,chapter,title,statement,starter,starter_draft,preset,published,edited,preset_data,preset_draft,show_preset,show_code,show_schematic FROM problems'],
  ['open_problems', 'SELECT * FROM open_problems'],
  ['open_answers', 'SELECT * FROM open_answers'],
  ['bank_items', 'SELECT * FROM bank_items'],
  ['roster', 'SELECT * FROM roster'],
  /*
   * 以下为学情与作业数据：早先的快照清单漏了它们，导致"恢复后学生和提交回来了，
   * 但尝试次数、作业发布、打开事件、互动答题、报告都还是空的"。
   * 恢复时必须一并替换，否则学情统计与教师端数据不完整。
   * （sessions 不纳入：恢复旧会话既无意义也有安全风险。）
   */
  ['assignments', 'SELECT * FROM assignments'],
  ['assignment_events', 'SELECT * FROM assignment_events'],
  ['attempts', 'SELECT * FROM attempts'],
  ['questions', 'SELECT * FROM questions'],
  ['answers', 'SELECT * FROM answers'],
  ['sketches', 'SELECT * FROM sketches'],
  ['events', 'SELECT * FROM events'],
  ['reports', 'SELECT * FROM reports'],
  ['open_submissions', 'SELECT * FROM open_submissions'],
  ['kb_docs', 'SELECT * FROM kb_docs'],
  ['teacher_invites', 'SELECT * FROM teacher_invites'],
  ['ai_usage', 'SELECT * FROM ai_usage']
];
function exportSnapshotNow() {
  const out = { exportedAt: new Date().toISOString(), users: [], stats: {} };
  const safe = (sql) => { try { return db.sql.prepare(sql).all(); } catch { return []; } };
  out.users = safe("SELECT id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login FROM users WHERE role='student'");
  for (const [t, sql] of SNAP_TABLES) out[t] = safe(sql);
  out.settings = safe("SELECT key,value FROM settings WHERE key NOT LIKE '%key%'");
  out.stats = { users: out.users.length, submissions: out.submissions.length };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(out), 'utf8'), { level: 9 });
  const name = 'pre-restore-' + nowStamp() + '.json.gz';
  fs.writeFileSync(path.join(ensureBackupDir(), name), gz);
  return name;
}

route('POST', '/api/admin/restore', async (req, res) => {
  const t = requireRole(req, res, 'teacher'); if (!t) return;
  const b = await readJSON(req);
  const name = String(b.name || '').replace(/[^\w.\-]/g, '');
  const fp = path.join(ensureBackupDir(), name);
  if (!/\.json\.gz$/.test(name) || !fs.existsSync(fp)) return sendJSON(res, 404, { error: '没有这个快照' });
  if (b.confirm !== 'RESTORE') return sendJSON(res, 400, { error: '需要显式确认：body 传 confirm:"RESTORE"' });
  let snap;
  try { snap = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString('utf8')); }
  catch (e) { return sendJSON(res, 400, { error: '快照无法解析：' + e.message }); }
  if (!Array.isArray(snap.users)) return sendJSON(res, 400, { error: '快照格式不正确（缺 users）' });

  // 1) 先把手头这份库导出，可回滚
  const preName = exportSnapshotNow();

  // 2) 事务替换：学生与业务数据全量替换，教师账号保留
  const cols = (arr) => arr.length ? Object.keys(arr[0]).filter(c => c !== '__proto__') : [];
  const ins = (table, rows) => {
    if (!rows || !rows.length) return 0;
    const cs = cols(rows);
    const sql = `INSERT OR REPLACE INTO ${table} (${cs.join(',')}) VALUES (${cs.map(() => '?').join(',')})`;
    const st = db.sql.prepare(sql);
    let n = 0;
    for (const r of rows) { st.run(...cs.map(c => r[c] === undefined ? null : r[c])); n++; }
    return n;
  };
  const report = {};
  /*
   * 外键约束处理：SQLite 规定 PRAGMA foreign_keys 只能**在事务之外**修改。
   * 之前直接 BEGIN 后按表逐个删除，会被子表外键挡住，报
   * "FOREIGN KEY constraint failed" 并整体回滚。这里先关外键再开事务，
   * 恢复完成后无论成败都恢复原设置。
   */
  let fkWasOn = 0;
  try { fkWasOn = Number(db.sql.prepare('PRAGMA foreign_keys').get()?.foreign_keys) || 0; } catch { }
  try { db.sql.exec('PRAGMA foreign_keys = OFF'); } catch { }
  db.sql.exec('BEGIN');
  try {
    db.sql.exec("DELETE FROM users WHERE role='student'");
    report.users = ins('users', snap.users);
    /*
     * 教师账号：只按 username 回写密码与资料，**不删除**现有教师行。
     * 用户要求"教师密码一并恢复"，这样密码回到备份时状态，同时万一备份里
     * 没有某个教师，也不会把当前唯一的管理员删掉。
     */
    if (Array.isArray(snap.teachers)) {
      let tn = 0, added = 0;
      for (const t of snap.teachers) {
        try {
          const r = db.sql.prepare('UPDATE users SET pwd_salt=?, pwd_hash=?, name=?, must_change_pwd=? WHERE username=? AND role=?')
            .run(t.pwd_salt ?? null, t.pwd_hash ?? null, t.name ?? null, t.must_change_pwd ?? 0, t.username, 'teacher');
          if (r.changes) tn++;
          // 云端新增教师账号若目标环境缺，按快照补建（保留本地已有教师，不删除）
          const exists = db.sql.prepare("SELECT 1 FROM users WHERE username=? AND role='teacher'").get(t.username);
          if (!exists) {
            db.sql.prepare(`INSERT INTO users (id,username,role,name,class_name,student_no,active,must_change_pwd,pwd_salt,pwd_hash,created_at,last_login)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
              .run(t.id ?? null, t.username, 'teacher', t.name ?? null, t.class_name ?? '', t.student_no ?? '',
                t.active ?? 1, t.must_change_pwd ?? 0, t.pwd_salt ?? null, t.pwd_hash ?? null,
                t.created_at ?? nowLocal(), t.last_login ?? '');
            added++;
          }
        } catch { }
      }
      report.teachers = tn;
      report.teachersAdded = added;
    }
    db.sql.exec('DELETE FROM grade_scores');
    db.sql.exec('DELETE FROM submissions');
    report.submissions = ins('submissions', snap.submissions);
    report.grade_scores = ins('grade_scores', snap.grade_scores);
    if (snap.grade_scheme && snap.grade_scheme.length) {
      const sc = snap.grade_scheme[0];
      db.sql.prepare('UPDATE grade_scheme SET name=?, pass_score=?, decimals=?, stages=?, items=?, updated_at=? WHERE id=1')
        .run(sc.name || '成绩方案', sc.pass_score ?? 60, sc.decimals ?? 0, sc.stages || '[]', sc.items || '[]', nowLocal());
    }
    for (const [table] of SNAP_TABLES) {
      if (!['submissions', 'grade_scores', 'grade_scheme'].includes(table) && Array.isArray(snap[table])) {
        try { db.sql.exec(`DELETE FROM ${table}`); } catch { }
        report[table] = ins(table, snap[table]);
      }
    }
    /*
     * 设置项必须随快照一起迁移：AI 大模型配置（含服务端密钥）、名单快照、发布开关等
     * 都存在 settings 表，漏掉会让新环境恢复后数据回来了、设置仍是默认值。
     * 用 INSERT OR REPLACE 而非先 DELETE，保留被快照脱敏规则排除的密钥项。
     */
    if (Array.isArray(snap.settings)) {
      const st = db.sql.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
      let n = 0;
      for (const r of snap.settings) {
        if (r && typeof r.key === 'string') { st.run(r.key, r.value == null ? '' : String(r.value)); n++; }
      }
      report.settings = n;
    }
    db.sql.exec('COMMIT');
    report.fk_restored = true;
  } catch (e) {
    try { db.sql.exec('ROLLBACK'); } catch { }
    try { if (fkWasOn) db.sql.exec('PRAGMA foreign_keys = ON'); } catch { }
    return sendJSON(res, 500, { error: '恢复失败已回滚：' + e.message, preBackup: preName });
  }
  try { if (fkWasOn) db.sql.exec('PRAGMA foreign_keys = ON'); } catch { }
  db.logEvent(t.id, 'snapshot_restore', { name, report });
  sendJSON(res, 200, {
    ok: true, restoredFrom: name, preBackup: preName, report,
    note: '学生账号（含密码）、业务数据、学情记录与成绩方案已替换；教师密码按快照回写（账号保留）。'
  });
});

/*
 * 备份快照上传：支持 append 分片追加。
 * 数据库随报告图片与录屏帧增长后，单份 gzip 快照可达数十 MB，
 * 超过 readJSON 的 8MB 单次请求上限；分片按 4 的倍数切 base64 依次追加，
 * 拼出的仍是完整的单一 gzip 流，restore 端无需改动。
 */
route('POST', '/api/admin/backup/upload', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const name = String(b.name || '').replace(/[^\w.\-]/g, '').slice(0, 80);
  const data = String(b.dataBase64 || '');
  if (!/\.(json|gz)$/.test(name) || data.length < 64) return sendJSON(res, 400, { error: '参数不合法' });
  const fp = path.join(ensureBackupDir(), name);
  const buf = Buffer.from(data, 'base64');
  if (b.append === true) fs.appendFileSync(fp, buf);
  else fs.writeFileSync(fp, buf);
  const bytes = Math.round(data.length * 0.75);
  if (b.append !== true) db.logEvent(u.id, 'backup_upload', { name, bytes });
  sendJSON(res, 200, { ok: true, name, bytes, append: b.append === true });
});

/**
 * 轻量数据摘要：供单位服务器监测进程判断"云端与单位库是否一致"，
 * 数据一致时跳过 260MB 全库导出与恢复，避免每次重启动后无谓重复同步。
 */
route('GET', '/api/admin/data-digest', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const tables = ['users', 'students', 'submissions', 'reports', 'problems', 'assignments', 'assignment_events',
    'bank_items', 'grade_scores', 'grade_scheme', 'attempts', 'questions', 'answers', 'sketches',
    'events', 'open_problems', 'open_submissions', 'ai_usage', 'settings'];
  const out = {};
  for (const t of tables) {
    try {
      const r = db.sql.prepare(`SELECT COUNT(*) c, COALESCE(MAX(id),0) m FROM ${t}`).get();
      out[t] = [r.c, r.m];
    } catch { out[t] = null; }
  }
  sendJSON(res, 200, { tables: out });
});

route('GET', '/api/admin/backups', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const dir = ensureBackupDir();
  const files = fs.readdirSync(dir).filter(n => /\.(json|gz)$/.test(n)).map(n => {
    const st = fs.statSync(path.join(dir, n));
    return { name: n, size: st.size, mtime: st.mtime.toISOString() };
  }).sort((a, b) => b.mtime.localeCompare(a.mtime)).slice(0, 90);
  sendJSON(res, 200, { files });
});

route('GET', '/api/admin/backup/:name', async (req, res, params) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const name = String(params.name || '').replace(/[^\w.\-]/g, '');
  const fp = path.join(ensureBackupDir(), name);
  if (!fs.existsSync(fp)) return sendJSON(res, 404, { error: '没有这个备份' });
  res.setHeader('Content-Type', /\.gz$/.test(name) ? 'application/gzip' : 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
  fs.createReadStream(fp).pipe(res);
});

route('POST', '/api/grade/ai-suggest', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const scheme = loadScheme();
  const item = (scheme.items || []).find(x => x.key === String(b.itemKey || ''));
  if (!item) return sendJSON(res, 404, { error: '没有找到该子项' });
  const mode = AI_MODES[item.mode] || AI_MODES.manual;
  if (mode.id === 'manual') return sendJSON(res, 400, { error: '该子项是手动评分，不需要 AI 建议' });
  // 环节关联的实验：加环节时 key 用 "p:<problemId>"；老的自定义环节无法关联提交
  const stageKey = String(b.stageKey || '');
  const problemId = stageKey.startsWith('p:') ? stageKey.slice(2) : '';
  if (!problemId) return sendJSON(res, 400, { error: '该环节未关联实验项目，无法取到学生提交。请用「＋环节」下拉选择实验后重建环节。' });
  const stu = db.sql.prepare('SELECT id,username,name,class_name,student_no FROM users WHERE id=?').get(Number(b.userId));
  if (!stu) return sendJSON(res, 404, { error: '没有找到该学生' });
  const sub = db.sql.prepare('SELECT * FROM submissions WHERE user_id=? AND problem_id=?').get(stu.id, problemId);
  if (!sub) return sendJSON(res, 400, { error: '该学生还没有提交此实验的作品（代码/原理图/报告）' });
  const prob = db.sql.prepare('SELECT title,statement FROM problems WHERE id=?').get(problemId);
  // 原理图只给摘要（JSON 太大且对评分意义有限）
  let schBrief = '（未提交原理图）';
  if (sub.schematic) {
    try {
      const j = JSON.parse(sub.schematic);
      schBrief = '元件 ' + (j.parts || []).length + ' 个、导线 ' + (j.wires || []).length + ' 条';
    } catch { schBrief = '（原理图数据无法解析）'; }
  }
  const cut = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) + '\n…（共 ' + t.length + ' 字，已截断）' : t; };
  const rubric = String(item.rubric || mode.rubric || '');
  const aiTask = getAiTaskContext(problemId, b.assignmentId);
  const prompt = [
    '题目：《' + (prob ? prob.title : problemId) + '》',
    '题目要求（节选）：' + cut(prob ? prob.statement : '', 1500),
    '\n评分维度：' + mode.label,
    '判定要点（教师规则，严格执行）：' + rubric,
    ...aiTaskPromptParts(aiTask, cut),
    '\n学生：' + (stu.name || stu.username) + '（' + (stu.class_name || '') + ' ' + (stu.student_no || '') + '）',
    '\n【学生提交的代码】\n' + cut(sub.code || '（未提交代码）', 6000),
    '\n【原理图摘要】' + schBrief,
    '\n【实验报告】\n' + cut(sub.report || '（未提交报告）', 4000),
    '\n【仿真/调试证据摘要】\n' + cut(sub.summary || sub.evidence || '（无证据记录）', 2000),
    '\n【重要·评分口径】本维度满分为 ' + (Number(item?.weight) || 100) + ' 分（即该子项权重）。' +
      '请严格按此满分给分：score 必须是 0 ~ ' + (Number(item?.weight) || 100) + ' 的数（可含小数），' +
      '不要按百分制给分，也不要给超过满分的分数。只输出 JSON：{"score": 分数, "reason": "两三句话说明给分依据（指出具体证据或缺失项）", "risks": "指出可疑点，如疑似套用模板/AI代写/证据与代码不符；没有则写空字符串"}'
  ].join('\n');
  try {
    const out = await llm.chat([
      { role: 'system', content: '你是嵌入式课程（8051/STC89C52）的评分助教。评分必须严格依据给定的判定要点，看重证据与具体细节，不接受空泛表述。只输出 JSON，不要输出其它文字。' },
      { role: 'user', content: prompt }
    ], { temperature: 0.2, maxTokens: 900, noThinking: true, timeoutMs: 90000 });
    const text = String((out && out.content) || out || '');
    // 容错解析：取第一个花括号块（模型偶尔会带 json 围栏）
    const m = text.match(/\{[\s\S]*\}/);
    let data = null;
    if (m) { try { data = JSON.parse(m[0]); } catch { } }
    if (!data || typeof data.score !== 'number') {
      return sendJSON(res, 502, { error: '大模型返回的不是可解析的评分 JSON', raw: cut(text, 400) });
    }
    const score = Math.max(0, Math.min(100, Math.round(data.score)));
    db.logEvent(u.id, 'ai_grade_suggest', { problemId, itemKey: item.key, userId: stu.id, score });
    sendJSON(res, 200, { ok: true, score, reason: String(data.reason || ''), risks: String(data.risks || ''), mode: mode.id, itemTitle: item.title });
  } catch (e) {
    sendJSON(res, 502, { error: '调用大模型失败：' + e.message });
  }
});

route('GET', '/api/gradebook', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const scheme = loadScheme();
  /*
   * 只列出启用的学生：重复注册/测试账号停用后，不应再出现在成绩册里
   * （否则同一人会以两行出现，学号列还会露出注册时乱填的班级名）。
   */
  const students = db.sql.prepare("SELECT id,username,name,class_name,student_no FROM users WHERE role='student' AND COALESCE(active,1)=1 ORDER BY class_name, student_no").all();
  const rows = db.sql.prepare('SELECT * FROM grade_scores').all();
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, { scores: {}, comments: {} });
    const m = byUser.get(r.user_id);
    m.scores[`${r.stage_key}|${r.item_key}`] = r.score;
    if (r.comment) m.comments[`${r.stage_key}|${r.item_key}`] = r.comment;
  }
  /*
   * 环节标题实时跟随各实验/开放题当前名称：成绩方案里的 stage.title 是保存时的快照，
   * 题库改过题目名或发布为实验后，成绩册仍显示旧名（用户反馈"没有跟随实验名更改"）。
   * 这里按 stage.key 关联当前 problems / open_problems 的标题覆盖；自定义环节保留原标题。
   * 实验标题再做去旧序号处理，与实验题目列表一致显示为「实验十八 …」。
   */
  const curProblems = db.sql.prepare('SELECT id,title FROM problems ORDER BY order_no').all();
  const curOpen = db.sql.prepare('SELECT id,title FROM open_problems').all();
  const curProbMap = new Map(curProblems.map(p => [p.id, p.title]));
  const curOpenMap = new Map(curOpen.map(p => [String(p.id), p.title]));
  for (const st of scheme.stages || []) {
    let t = '';
    if (String(st.key || '').startsWith('p:')) t = curProbMap.get(String(st.key).slice(2)) || '';
    else if (String(st.key || '').startsWith('o:')) t = curOpenMap.get(String(st.key).slice(2)) || '';
    if (t) st.title = t;
  }
  const aiTasks = db.sql.prepare(`SELECT id,problem_id,title,published,
      (TRIM(COALESCE(ai_ref_code,''))!='' OR TRIM(COALESCE(ai_rubric,''))!='') AS has_ai_ref
    FROM assignments ORDER BY id DESC`).all();
  sendJSON(res, 200, {
    scheme,
    problems: curProblems.map(p => ({ id: p.id, title: p.title })),
    aiTasks: aiTasks.map(t => ({ id: t.id, problemId: t.problem_id, title: t.title, published: !!t.published, hasAiRef: !!t.has_ai_ref })),
    aiModes: Object.values(AI_MODES).map(m => ({ id: m.id, label: m.label, weight: m.weight })),
    students: students.map(s => {
      const m = byUser.get(s.id) || { scores: {}, comments: {} };
      const c = computeStudent(scheme, m.scores);
      return {
        id: s.id, username: s.username, name: s.name, className: s.class_name, studentNo: s.student_no,
        scores: m.scores, comments: m.comments,
        stageScores: c.stageScores, total: c.total,
        pass: c.total != null ? c.total >= scheme.passScore : null
      };
    })
  });
});

route('POST', '/api/gradebook/scheme', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const stages = Array.isArray(b.stages) ? b.stages : [];
  const items = Array.isArray(b.items) && b.items.length ? b.items : DEFAULT_ITEMS;
  if (!stages.length) return sendJSON(res, 400, { error: '成绩方案至少要有一个环节' });
  const MODES_SET = new Set(['manual', 'ai_result', 'ai_evidence', 'ai_reasoning', 'ai_oral']);
  const clean = (arr) => arr.map(x => ({
    key: String(x.key || '').slice(0, 64),
    title: String(x.title || x.key || '').slice(0, 80),
    weight: Math.max(0, Number(x.weight) || 0),
    // 评分方式与判定要点（四维评分）；旧方案没有这两个字段 → 按手动评分处理
    mode: MODES_SET.has(String(x.mode || '')) ? String(x.mode) : 'manual',
    rubric: String(x.rubric || '').slice(0, 2000)
  })).filter(x => x.key && x.weight >= 0);
  db.sql.prepare('UPDATE grade_scheme SET name=?, pass_score=?, decimals=?, stages=?, items=?, updated_at=? WHERE id=1')
    .run(String(b.name || '成绩方案').slice(0, 60),
      Math.max(0, Math.min(100, Number(b.passScore) || 60)),
      Math.max(0, Math.min(4, Number(b.decimals) || 0)),
      JSON.stringify(clean(stages)), JSON.stringify(clean(items)), nowLocal());
  sendJSON(res, 200, { ok: true, scheme: loadScheme() });
});

route('POST', '/api/gradebook/score', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const userId = Number(b.userId), stageKey = String(b.stageKey || ''), itemKey = String(b.itemKey || '');
  if (!userId || !stageKey || !itemKey) return sendJSON(res, 400, { error: '参数不完整' });
  const raw = b.score;
  if (raw === '' || raw === null || raw === undefined) {
    db.sql.prepare('DELETE FROM grade_scores WHERE user_id=? AND stage_key=? AND item_key=?').run(userId, stageKey, itemKey);
    return sendJSON(res, 200, { ok: true, cleared: true });
  }
  const score = Number(raw);
  /*
   * 权重满分制：分数上限取该子项的权重（如权重 20 就填 0~20）。
   * 从 scheme 里按 itemKey 找到对应子项，取其 weight 作为上限；找不到时回退 100。
   */
  const item = loadScheme().items.find(x => x.key === itemKey);
  const maxScore = Math.max(0, Number(item?.weight ?? 100)) || 100;
  if (!isFinite(score) || score < 0 || score > maxScore)
    return sendJSON(res, 400, { error: `分数应在 0–${maxScore} 之间（该子项权重为 ${maxScore}）` });
  db.sql.prepare(`INSERT INTO grade_scores (user_id,stage_key,item_key,score,comment,updated_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id,stage_key,item_key) DO UPDATE SET score=excluded.score, comment=excluded.comment, updated_at=excluded.updated_at`)
    .run(userId, stageKey, itemKey, score, String(b.comment || ''), nowLocal());
  sendJSON(res, 200, { ok: true });
});

/* 学生查看自己的成绩 */
route('GET', '/api/gradebook/me', async (req, res) => {
  const u = requireRole(req, res); if (!u) return;
  const scheme = loadScheme();
  const rows = db.sql.prepare('SELECT * FROM grade_scores WHERE user_id=?').all(u.id);
  const scores = {}, comments = {};
  for (const r of rows) {
    scores[`${r.stage_key}|${r.item_key}`] = r.score;
    if (r.comment) comments[`${r.stage_key}|${r.item_key}`] = r.comment;
  }
  const c = computeStudent(scheme, scores);
  sendJSON(res, 200, {
    scheme: { name: scheme.name, passScore: scheme.passScore, decimals: scheme.decimals, stages: scheme.stages, items: scheme.items },
    scores, comments, stageScores: c.stageScores, total: c.total,
    pass: c.total != null ? c.total >= scheme.passScore : null
  });
});

route('GET', '/api/settings', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  sendJSON(res, 200, {
    llm: llm.publicConfig(),
    platform: {
      // 返回布尔值，避免前端把 '0' 字符串当成 true（这个坑真实发生过）
      requireRoster: settingOn('require_roster', true),
      allowSelfRegister: settingOn('allow_self_register', true),
      // 名单匹配项：auto / no_cls / cls_name / all / never
      rosterMatch: String(db.getSetting('roster_match', 'auto') || 'auto'),
      // 提交后能否改、能改几次（0 = 不限）
      allowResubmit: settingOn('allow_resubmit', true),
      maxResubmit: Math.max(0, Number(db.getSetting('max_resubmit', '0')) || 0),
      rosterMatchEffective: rosterMatchMode(),
      rosterCount: db.getJSON('roster', []).length,
      // 名单是否"全员都有学号"（决定自动模式按学号还是按班级+姓名）
      rosterHasStudentNo: (() => {
        const r = db.getJSON('roster', []);
        return r.length > 0 && r.every(x => normKey(x.studentNo));
      })(),
      rosterMissingStudentNo: db.getJSON('roster', []).filter(x => !normKey(x.studentNo)).length,
      siteName: db.getSetting('site_name', '芯跳实验室'),
      announce: db.getSetting('announce', '')
    }
  });
});

route('POST', '/api/settings/llm', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  const saved = llm.save(b);
  db.logEvent(u.id, 'llm_config', { enabled: saved.enabled, model: saved.model });
  sendJSON(res, 200, { ok: true, llm: saved });
});

route('POST', '/api/settings/llm/test', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  try {
    const r = await llm.chat([{ role: 'user', content: '请回复"连接成功"四个字。' }], { maxTokens: 64, timeoutMs: 20000, noThinking: true });
    sendJSON(res, 200, { ok: true, content: r.content, model: r.model });
  } catch (e) { sendJSON(res, 200, { ok: false, error: e.message }); }
});

route('POST', '/api/settings/platform', async (req, res) => {
  const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  for (const [k, v] of Object.entries(b || {})) {
    const key = k.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
    /*
     * 名单匹配项必须是白名单里的值：这个字段直接决定"注册时核对哪些字段"，
     * 写进一个拼错的字符串就等于把校验悄悄放宽/关掉，所以这里硬性收敛。
     */
    if (key === 'roster_match') {
      const val = String(v || 'auto');
      db.setSetting(key, ROSTER_MODES.includes(val) ? val : 'auto');
      continue;
    }
    // 曾经这里一律 String(v)，布尔 true 会存成 "true"，而校验比较的是 '1'，
    // 于是教师点一次"保存设置"就静默关掉了名单校验。这里统一成 '1'/'0'。
    const val = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    db.setSetting(key, val);
  }
  db.logEvent(u.id, 'platform_settings', { rosterMatch: db.getSetting('roster_match', 'auto') });
  sendJSON(res, 200, { ok: true, rosterMatchEffective: rosterMatchMode() });
});

  /* ---------------- 题库（教师私有，学生不可见、无学生端接口） ---------------- */
  route('GET', '/api/teacher/bank', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
    const rows = db.sql.prepare('SELECT * FROM bank_items ORDER BY updated_at DESC, id').all();
    sendJSON(res, 200, { items: rows });
  });

  route('POST', '/api/teacher/bank', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
    const b = await readJSON(req);
    const id = String(b.id || 'bank_' + Date.now().toString(36)).slice(0, 60);
    const cur = db.sql.prepare('SELECT * FROM bank_items WHERE id=?').get(id);
    /*
     * 字段语义：没传的字段保留原值（IDE 只存代码、原理图只存原理图，互不覆盖）；
     * 传空字符串才是显式清空。以前是全字段覆盖，只存原理图会把已写的起始代码冲掉。
     */
    const title = String(b.title ?? cur?.title ?? '').trim();
    if (!title) { sendJSON(res, 400, { error: '标题不能为空' }); return; }
    const statement = b.statement != null ? String(b.statement) : (cur?.statement || '');
    const starter = b.starter != null ? String(b.starter) : (cur?.starter || '');
    const preset = b.preset != null ? String(b.preset) : (cur?.preset || '');
    const schematicData = b.schematicData != null ? String(b.schematicData) : (cur?.schematic_data || '');
    const published = b.published != null ? (b.published ? 1 : 0) : (cur?.published ?? 0);
    db.sql.prepare(`INSERT INTO bank_items (id,title,statement,starter,preset,published,chapter,difficulty,schematic_data,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, statement=excluded.statement,
        starter=excluded.starter, preset=excluded.preset, published=excluded.published,
        schematic_data=excluded.schematic_data, updated_at=datetime('now','localtime')`)
      .run(id, title, statement, starter, preset, published, cur?.chapter || '', cur?.difficulty || '', schematicData);
    db.logEvent(u.id, 'bank_upsert', { id });
    sendJSON(res, 200, { ok: true, id });
  });

  route('POST', '/api/teacher/bank/delete', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
    const b = await readJSON(req);
    db.sql.prepare('DELETE FROM bank_items WHERE id=?').run(String(b.id || ''));
    db.logEvent(u.id, 'bank_delete', { id: String(b.id || '') });
    sendJSON(res, 200, { ok: true });
  });

  /*
   * 题库条目发布为实验：
   *   mode=new     —— 新增实验（id = bk_<题库id>，排在题目列表末尾）；
   *   mode=replace —— "替换"已有实验：目标实验对学生下架（published=0，成绩记录保留，
   *                    教师可随时重新发布恢复），题库条目生成的新实验占用目标的顺位。
   *   为什么不直接改写目标实验的内容：seed 启动同步会按 PROBLEMS 数组覆盖 title/statement/preset
   *   （只有 starter 受 edited 保护），直接改写会在下次重启被冲掉；隐藏+占位则完全避开这个机制。
   *   重复发布 = 用题库最新内容刷新已发布实验（ON CONFLICT 更新）。
   */
  route('POST', '/api/teacher/bank/publish', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
    const b = await readJSON(req);
    const item = db.sql.prepare('SELECT * FROM bank_items WHERE id=?').get(String(b.id || ''));
    if (!item) return sendJSON(res, 404, { error: '题库条目不存在' });
    const mode = b.mode === 'replace' ? 'replace' : 'new';
    const showCode = b.showCode != null ? (b.showCode ? 1 : 0) : (b.showPreset === false ? 0 : 1);
    const showSchematic = b.showSchematic != null ? (b.showSchematic ? 1 : 0) : (b.showPreset === false ? 0 : 1);
    const showPreset = (showCode && showSchematic) ? 1 : 0;
    const pid = 'bk_' + item.id;
    /*
     * 关键：题库条目的手绘原理图存在 bank_items.schematic_data，必须一并写进
     * problems.preset_data。否则用「手绘图 + 无内置 preset 键」发布的实验，
     * 学生端 circuit-load-preset 既拿不到 presetData、又没有 PRESETS[preset]，
     * 打开就是空白画布——这正是"我画的图学生拿不到"的根因。
     * 发布逻辑本身带 edited=1，不会被 seed 的 PROBLEMS 覆盖。
     */
    const presetData = item.schematic_data || '';
    const upsert = db.sql.prepare(`INSERT INTO problems
      (id,title,chapter,difficulty,statement,starter,tests,preset,preset_data,published,show_preset,show_code,show_schematic,edited,order_no,updated_at)
      VALUES (?,?,?,?,?,?,'[]',?,?,1,?,?,?,1,?,datetime('now','localtime'))
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, chapter=excluded.chapter, difficulty=excluded.difficulty,
        statement=excluded.statement, starter=excluded.starter, preset=excluded.preset, preset_data=excluded.preset_data,
        published=1, show_preset=excluded.show_preset, show_code=excluded.show_code, show_schematic=excluded.show_schematic,
        edited=1, order_no=excluded.order_no, updated_at=datetime('now','localtime')`);
    if (mode === 'replace') {
      const target = String(b.targetId || '');
      const t = db.sql.prepare('SELECT * FROM problems WHERE id=?').get(target);
      if (!t) return sendJSON(res, 404, { error: '要替换的实验不存在' });
      if (t.id === pid) return sendJSON(res, 400, { error: '该实验本就来自此题库条目，请用"新增"刷新' });
      db.sql.prepare("UPDATE problems SET published=0, updated_at=datetime('now','localtime') WHERE id=?").run(target);
      upsert.run(pid, item.title, item.chapter || '', item.difficulty || '综合', item.statement || '',
        item.starter || '', item.preset || '', presetData, showPreset, showCode, showSchematic, t.order_no);
      db.logEvent(u.id, 'bank_publish', { id: item.id, mode, target });
      sendJSON(res, 200, { ok: true, problemId: pid, mode, replaced: target });
    } else {
      const maxNo = db.sql.prepare('SELECT COALESCE(MAX(order_no),0) m FROM problems').get().m;
      upsert.run(pid, item.title, item.chapter || '', item.difficulty || '综合', item.statement || '',
        item.starter || '', item.preset || '', presetData, showPreset, showCode, showSchematic, maxNo + 1);
      db.logEvent(u.id, 'bank_publish', { id: item.id, mode: 'new' });
      sendJSON(res, 200, { ok: true, problemId: pid, mode: 'new' });
    }
  });

  route('POST', '/api/teacher/announce', async (req, res) => {
    const u = requireRole(req, res, 'teacher'); if (!u) return;
  const b = await readJSON(req);
  db.setSetting('announce', b.text || '');
  sendJSON(res, 200, { ok: true });
});

/* ============ 平台信息 ============ */
/* 健康检查（供反向代理/云平台探活，无需登录） */
route('GET', '/api/health', async (req, res) => {
  sendJSON(res, 200, { ok: true, uptime: Math.round(process.uptime()), ts: Date.now() });
});

route('GET', '/api/info', async (req, res) => {
  const u = currentUser(req);
  const policy = registrationPolicy();
  sendJSON(res, 200, {
    secure: isSecureReq(req),
    tls: TLS,
    siteName: db.getSetting('site_name', '芯跳实验室'),
    announce: db.getSetting('announce', ''),
    requireRoster: policy.requireRoster,
    allowSelfRegister: policy.allowSelfRegister,
    // 注册表单要按"需要填哪些字段"来要求必填，不能一律把学号设成必填
    rosterMatch: policy.rosterMatch,
    needStudentNo: policy.needStudentNo,
    needClassName: policy.needClassName,
    needName: policy.needName,
    registerHint: policy.hint,
    aiEnabled: llm.config.enabled,
    aiModel: llm.config.enabled ? (llm.config.model || '') : '',
    toolchain: { sdccPresent: compiler.supported },
    host: { platform: process.platform, node: process.version, uptime: Math.round(process.uptime()) },
    user: u ? publicUser(u) : null
  });
});

/* ---------------------------------------------------------------- 静态资源 */
async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const full = path.normalize(path.join(PUBLIC, rel));
  if (!full.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    // SPA 回退
    const idx = path.join(PUBLIC, 'index.html');
    if (fs.existsSync(idx)) return sendAsset(req, res, fs.readFileSync(idx), { type: MIME['.html'], rel: '/index.html' });
    return send(res, 404, 'Not Found');
  }
  const ext = path.extname(full).toLowerCase();
  const buf = fs.readFileSync(full);
  return sendAsset(req, res, buf, {
    type: MIME[ext] || 'application/octet-stream',
    rel: rel.replace(/\\/g, '/')
  });
}

/* ---------------------------------------------------------------- 服务器 */
/** 请求处理主体（HTTP / HTTPS 共用） */
async function handler(req, res) {
  const u0 = url.parse(req.url, true);
  const pathname = u0.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (req.method === 'OPTIONS') {
    return send(res, 204, '', {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Mculab-Token',
      'Access-Control-Allow-Credentials': 'true'
    });
  }

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.re);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => params[k] = m[i + 1]);
      try {
        await r.handler(req, res, params);
      } catch (e) {
        console.error('[API ERROR]', pathname, e);
        if (!res.headersSent) sendJSON(res, 500, { error: '服务器内部错误：' + e.message });
      }
      return;
    }
    return sendJSON(res, 404, { error: 'API 不存在：' + pathname });
  }

  try { await serveStatic(req, res, pathname); }
  catch (e) { send(res, 500, 'Internal Error: ' + e.message); }
}

/* 有证书就走 HTTPS，否则 HTTP。两者共用同一个 handler。 */
const server = TLS
  ? https.createServer({
    cert: fs.readFileSync(TLS_CERT),
    key: fs.readFileSync(TLS_KEY)
  }, handler)
  : http.createServer(handler);

/* ---------------------------------------------------------------- 启动 */
function localIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

compiler.probe().then(p => {
  const scheme = TLS ? 'https' : 'http';
  console.log('================================================================');
  console.log(' 芯跳实验室 · 微控制器原理及应用');
  console.log('================================================================');
  console.log(` 本机访问     : ${scheme}://localhost:${PORT}`);
  for (const ip of localIPs()) console.log(` 局域网访问   : ${scheme}://${ip}:${PORT}   ← 学生用这个`);
  console.log(` 监听地址     : ${HOST}:${PORT}`);
  console.log(` 数据文件     : ${path.join(DATA, 'mculab.db')}`);
  console.log(` SDCC 工具链  : ${compiler.supported ? (p.ok ? '可用 ' + (p.version || '') : '存在但不可用：' + (compiler.probeError || '').slice(0, 80)) : '未找到（将降级为内置汇编器通路）'}`);
  console.log(` 大模型       : ${llm.config.enabled ? '已启用 ' + llm.config.model : '未启用（使用离线规则助教）'}`);
  console.log(` TLS          : ${TLS ? '已启用（Web Serial 可用）' : '未启用（若从公网 HTTP 访问，真机烧录会被浏览器禁用）'}`);
  console.log('----------------------------------------------------------------');
  console.log(' 公网访问：见 docs/01-部署指南.md（反向代理 / 内网穿透 / 云托管）');
  console.log(' 弱网优化：已启用 gzip + ETag/304 + Service Worker 离线缓存');
  console.log('================================================================\n');
  server.listen(PORT, HOST);
});

process.on('SIGINT', () => { console.log('\n正在关闭…'); db.close(); process.exit(0); });
process.on('SIGTERM', () => { db.close(); process.exit(0); });
