/*
 * db.js — 数据层（Node 22 内置 node:sqlite，无需任何 npm 依赖）
 * ==================================================================
 * 为什么用 node:sqlite 而不是 better-sqlite3：
 *   better-sqlite3 是原生模块，需要 node-gyp + 编译工具链；
 *   在校园机房/内网服务器上安装成功率低。node:sqlite 是 Node 22 内置，
 *   零安装、单文件持久化，最契合"教师随时迭代升级、任意网络可用"的要求。
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
  return { salt, hash: h.toString('hex') };
}
export function verifyPassword(password, salt, hash) {
  const h = crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
  const a = Buffer.from(h.toString('hex'), 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const newToken = () => crypto.randomBytes(24).toString('base64url');

export class DB {
  constructor(file) {
    const dir = path.dirname(file);
    if (dir && dir !== '.' && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.sql = new DatabaseSync(file);
    this.sql.exec('PRAGMA journal_mode = WAL;');
    this.sql.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  migrate() {
    this.sql.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT UNIQUE NOT NULL,
      role       TEXT NOT NULL CHECK(role IN ('teacher','student')),
      pwd_salt   TEXT NOT NULL,
      pwd_hash   TEXT NOT NULL,
      name       TEXT DEFAULT '',
      class_name TEXT DEFAULT '',
      student_no TEXT DEFAULT '',
      must_change_pwd INTEGER DEFAULT 0,
      active     INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      last_login TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_users_class ON users(class_name);
    CREATE INDEX IF NOT EXISTS idx_users_no ON users(student_no);

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS problems (
      id        TEXT PRIMARY KEY,
      title     TEXT NOT NULL,
      chapter   TEXT DEFAULT '',
      difficulty TEXT DEFAULT '基础',
      statement TEXT DEFAULT '',
      starter   TEXT DEFAULT '',
      tests     TEXT DEFAULT '[]',
      preset    TEXT DEFAULT '',
      hex       TEXT DEFAULT '',
      order_no  INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS attempts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id TEXT,
      kind       TEXT DEFAULT 'compile',
      ok         INTEGER DEFAULT 0,
      code       TEXT DEFAULT '',
      hex        TEXT DEFAULT '',
      message    TEXT DEFAULT '',
      cycles     INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_attempts_user ON attempts(user_id, created_at);

    CREATE TABLE IF NOT EXISTS questions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id TEXT DEFAULT '',
      title      TEXT NOT NULL,
      body       TEXT DEFAULT '',
      code       TEXT DEFAULT '',
      context    TEXT DEFAULT '',
      status     TEXT DEFAULT 'open',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS answers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      author_id   INTEGER,
      author_role TEXT DEFAULT 'ai',
      author_name TEXT DEFAULT 'AI 助教',
      body        TEXT NOT NULL,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS sketches (
      id         TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id TEXT DEFAULT '',
      name       TEXT NOT NULL,
      json       TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER,
      type       TEXT NOT NULL,
      payload    TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    /* 实验报告：一学生一实验一份（可反复保存，提交后锁定内容供教师批阅） */
    CREATE TABLE IF NOT EXISTS reports (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id  TEXT DEFAULT '',
      title       TEXT DEFAULT '',
      content     TEXT DEFAULT '',
      status      TEXT DEFAULT 'draft',       -- draft | submitted | reviewed
      evidence    TEXT DEFAULT '',
      score       REAL,
      comment     TEXT DEFAULT '',
      submitted_at TEXT,
      created_at  TEXT DEFAULT (datetime('now','localtime')),
      updated_at  TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_user_problem ON reports(user_id, problem_id);

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    /*
     * 教师邀请码：教师注册必须凭码，避免学生在公网链接下把自己注册成教师。
     * 每个教师名下可有多个码，同一时刻只有一个 active；code 一经停用即失效。
     */
    CREATE TABLE IF NOT EXISTS teacher_invites (
      code       TEXT PRIMARY KEY,
      owner_id   INTEGER NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1,
      uses       INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_invites_owner ON teacher_invites(owner_id);

    /* ---- 实验任务：教师发布要求 + 起止时间，记录学生打开/提交 ---- */
    CREATE TABLE IF NOT EXISTS assignments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id  TEXT NOT NULL,
      title       TEXT NOT NULL,
      requirement TEXT DEFAULT '',
      start_at    TEXT,
      end_at      TEXT,
      published   INTEGER NOT NULL DEFAULT 0,
      created_by  INTEGER,
      created_at  TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS assignment_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      assignment_id INTEGER NOT NULL,
      user_id       INTEGER NOT NULL,
      kind          TEXT NOT NULL,
      at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ae ON assignment_events(assignment_id, user_id);

    /* ---- 成绩方案与打分：教师自定义环节与子项权重 ---- */
    CREATE TABLE IF NOT EXISTS grade_scheme (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      name       TEXT DEFAULT '默认成绩方案',
      pass_score INTEGER DEFAULT 60,
      decimals   INTEGER DEFAULT 0,
      stages     TEXT,
      items      TEXT,
      updated_at TEXT
    );

    /* ---- 教师知识库（纯文本；检索用关键词相关度，不依赖向量模型） ---- */
    CREATE TABLE IF NOT EXISTS kb_docs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      title      TEXT NOT NULL,
      filename   TEXT DEFAULT '',
      content    TEXT NOT NULL,
      chars      INTEGER DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    /* ---- 开放性命题：教师自由出题，学生交原理图+代码+报告，教师打分评语 ---- */
    CREATE TABLE IF NOT EXISTS open_problems (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      title      TEXT NOT NULL,
      statement  TEXT DEFAULT '',
      start_at   TEXT,
      end_at     TEXT,
      published  INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS open_submissions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id   INTEGER NOT NULL,
      user_id      INTEGER NOT NULL,
      schematic    TEXT DEFAULT '',
      code         TEXT DEFAULT '',
      report       TEXT DEFAULT '',
      submitted_at TEXT,
      score        REAL,
      comment      TEXT DEFAULT '',
      graded_at    TEXT,
      graded_by    INTEGER,
      UNIQUE(problem_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS grade_scores (
      user_id    INTEGER NOT NULL,
      stage_key  TEXT NOT NULL,
      item_key   TEXT NOT NULL,
      score      REAL,
      comment    TEXT DEFAULT '',
      updated_at TEXT,
      PRIMARY KEY (user_id, stage_key, item_key)
    );

    /*
     * 实验提交（普通实验，与开放题 open_submissions 分开）。
     * 一个学生对一个实验只有一条记录，重复提交就是覆盖 + revision 自增，
     * 这样"改了几次"有据可查，教师也能看到最新一版。
     */
    CREATE TABLE IF NOT EXISTS submissions (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      problem_id    TEXT NOT NULL,
      code          TEXT DEFAULT '',
      files         TEXT DEFAULT '',       -- 多文件工程 [{name,content}]
      schematic     TEXT DEFAULT '',       -- 原理图 JSON
      report        TEXT DEFAULT '',
      revision      INTEGER DEFAULT 1,
      submitted_at  TEXT,
      updated_at    TEXT,
      score         REAL,
      comment       TEXT DEFAULT '',
      graded_at     TEXT,
      graded_by     INTEGER,
      evidence      TEXT DEFAULT '',            -- 仿真现象：端口/LED/截图(JSON)
      summary       TEXT DEFAULT '',            -- 轻量摘要（列表用，避免解析大字段）
      status        TEXT DEFAULT 'submitted',   -- submitted | graded | returned
      returned_at   TEXT,
      return_reason TEXT DEFAULT '',
      UNIQUE(user_id, problem_id)
    );
    CREATE INDEX IF NOT EXISTS idx_submissions_problem ON submissions(problem_id);

    /*
     * 题库（教师私有素材库）：与"实验项目"分开。
     *   · 学生永远看不到，也没有对应的学生端接口；
     *   · preset 指向 schematic.js PRESETS 的键名，前端渲染时生成原理图；
     *   · published 只在题库内部表示"教师标记为可用"，后续供发布实验/开放题调用。
     */
    CREATE TABLE IF NOT EXISTS bank_items (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      statement   TEXT DEFAULT '',
      starter     TEXT DEFAULT '',
      preset      TEXT DEFAULT '',
      published   INTEGER DEFAULT 0,
      chapter     TEXT DEFAULT '',
      difficulty  TEXT DEFAULT '',
      created_at  TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at  TEXT DEFAULT (datetime('now', 'localtime'))
    );
    `);
    /*
     * 列级迁移。CREATE TABLE IF NOT EXISTS 只对新库生效，
     * 老库不会凭空长出这些列，所以逐个补（SQLite 支持 ADD COLUMN，很快）。
     */
    this.ensureColumn('problems', 'preset_data', "TEXT DEFAULT ''");   // 教师改过的原理图（JSON，已发布对学生生效）
    this.ensureColumn('problems', 'preset_draft', "TEXT DEFAULT ''");  // 教师保存但尚未发布的原理图草稿（学生不可见）
    this.ensureColumn('problems', 'starter_draft', "TEXT DEFAULT ''"); // 教师保存但尚未发布的起始代码草稿（学生不可见）
    this.ensureColumn('problems', 'edited', 'INTEGER DEFAULT 0');      // 1 = 教师改过，启动时不要用 seed 覆盖
    this.ensureColumn('problems', 'updated_at', "TEXT DEFAULT ''");
    // 是否对学生发布：内置实验默认发布（1），教师可在题目详情逐个关闭。
    // 教师设置受 seed 的 ON CONFLICT 保护（不更新 published），重启不会被覆盖。
    this.ensureColumn('problems', 'published', 'INTEGER DEFAULT 1');
    // 发布时是否公开预设原理图/起始代码：默认公开（1），教师可关闭——关闭后
    // 学生端不显示"载入起始代码/预设电路"按钮，且学生请求拿到的题目数据不含这些内容
    this.ensureColumn('problems', 'show_preset', 'INTEGER DEFAULT 1');
    /*
     * 实验题目层：程序代码与预设原理图分别独立公开，互不影响。
     * 老库只有 show_preset 一列，首次迁移时按旧值同步到两列，保持历史行为不变。
     */
    const addedShowCode = this.ensureColumn('problems', 'show_code', 'INTEGER DEFAULT 1');
    const addedShowSchematic = this.ensureColumn('problems', 'show_schematic', 'INTEGER DEFAULT 1');
    if (addedShowCode) this.sql.exec('UPDATE problems SET show_code=COALESCE(show_preset,1)');
    if (addedShowSchematic) this.sql.exec('UPDATE problems SET show_schematic=COALESCE(show_preset,1)');
    /*
     * 实验任务层：同样拥有独立的代码/原理图公开开关，以及仅教师可见的
     * AI 批改参考代码与专属批改要点（学生端接口绝不返回这两个字段）。
     */
    this.ensureColumn('assignments', 'show_code', 'INTEGER DEFAULT 1');
    this.ensureColumn('assignments', 'show_schematic', 'INTEGER DEFAULT 1');
    this.ensureColumn('assignments', 'ai_ref_code', "TEXT DEFAULT ''");
    this.ensureColumn('assignments', 'ai_rubric', "TEXT DEFAULT ''");
    // 题库表补章节/难度列（发布为实验时带到 problems）
    this.ensureColumn('bank_items', 'chapter', "TEXT DEFAULT ''");
    this.ensureColumn('bank_items', 'difficulty', "TEXT DEFAULT ''");
    // 题库条目自带的自定义原理图（JSON 字符串；空则用 preset 键指向的内置预设）
    this.ensureColumn('bank_items', 'schematic_data', "TEXT DEFAULT ''");
    this.ensureColumn('submissions', 'revision', 'INTEGER DEFAULT 1');
    this.ensureColumn('submissions', 'evidence', "TEXT DEFAULT ''");
    this.ensureColumn('submissions', 'summary', "TEXT DEFAULT ''");
    this.ensureColumn('submissions', 'status', "TEXT DEFAULT 'submitted'");
    this.ensureColumn('submissions', 'returned_at', 'TEXT');
    this.ensureColumn('submissions', 'return_reason', "TEXT DEFAULT ''");
    // 报告图片与正文分离存储：正文只留 asset:N 短引用，图片单独存 JSON 数组
    this.ensureColumn('reports', 'images', "TEXT DEFAULT '[]'");
    this.ensureColumn('submissions', 'images', "TEXT DEFAULT '[]'");
    // AI 大模型 token 消耗统计表
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      kind TEXT DEFAULT '',          -- chat / report / grade / ai_grade_batch / ...
      model TEXT DEFAULT '',
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );`);
  }

  /** 表里缺这一列就加上（幂等） */
  ensureColumn(table, column, decl) {
    try {
      const cols = this.sql.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.length) return false;              // 表还不存在，交给 CREATE TABLE
      if (cols.some(c => c.name === column)) return false;
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
      return true;
    } catch (e) {
      console.warn(`[db] 迁移 ${table}.${column} 失败：${e.message}`);
      return false;
    }
  }

  /**
   * 把"历史提交"补进 submissions 表（幂等，可重复执行）。
   *
   * 背景：早期题目页的「提交本次实验」只往 assignment_events 记了一个时间戳，
   * 没有作业内容。后来做了「提交批改」，教师会发现"学生明明交过，这里却是空的"。
   * 这里按"有 submit 事件、但没有 submission 记录"的学生，用他最近一次编译的
   * 代码补一条提交（时间取当时的提交时间），让历史提交也能被批改。
   * 没有留下代码的（只点了提交就跑了）不补，避免生成一堆空记录。
   */
  backfillSubmissions() {
    let n = 0;
    try {
      const rows = this.sql.prepare(`
        SELECT e.user_id, e.at, a.problem_id
        FROM assignment_events e
        JOIN assignments a ON a.id = e.assignment_id
        WHERE e.kind = 'submit' ORDER BY e.at`).all();
      for (const r of rows) {
        if (!r.problem_id) continue;
        const has = this.sql.prepare('SELECT 1 FROM submissions WHERE user_id=? AND problem_id=?').get(r.user_id, r.problem_id);
        if (has) continue;

        /*
         * 历史提交的"还原"策略（尽量把当年留过痕的东西找回来）：
         *   代码  ← attempts 里最近一次编译的源码
         *   原理图 ← sketches 里该学生为这道题保存过的作品（若有）
         *   报告  ← reports 表里已提交的报告
         * 仿真现象截图当年没有存，找不回来，用证据字段标注"历史提交"，
         * 界面上会明确写一句"当时未记录仿真现象"，不假装有。
         */
        const at = this.sql.prepare(`SELECT code FROM attempts WHERE user_id=? AND problem_id=? AND COALESCE(code,'')<>'' ORDER BY id DESC LIMIT 1`)
          .get(r.user_id, r.problem_id);
        const code = at ? String(at.code || '') : '';
        const sk = this.sql.prepare(`SELECT json FROM sketches WHERE user_id=? AND (problem_id=? OR problem_id='') ORDER BY updated_at DESC LIMIT 1`)
          .get(r.user_id, r.problem_id);
        const schematic = sk ? String(sk.json || '') : '';
        const rp = this.sql.prepare(`SELECT content FROM reports WHERE user_id=? AND problem_id=? AND status IN ('submitted','reviewed') ORDER BY updated_at DESC LIMIT 1`)
          .get(r.user_id, r.problem_id);
        const report = rp ? String(rp.content || '') : '';

        const evidence = JSON.stringify({
          backfilled: true,
          note: '历史提交：当时只记录了提交时间，代码/原理图/报告按平台留痕尽力还原，仿真现象截图当时未保存。',
          compiled: { ok: !!code, size: 0, at: 0, via: '' },
          ports: null, leds: null, simRunning: false, cycles: 0, shot: ''
        });
        this.sql.prepare(`INSERT INTO submissions (user_id,problem_id,code,files,schematic,report,evidence,revision,submitted_at,updated_at,status)
          VALUES (?,?,?,?,?,?,?,1,?,?,'submitted')`)
          .run(r.user_id, r.problem_id, code, JSON.stringify(code ? [{ name: 'main.c', content: code }] : []),
            schematic, report, evidence, r.at, r.at);
        n++;
      }
    } catch (e) {
      console.warn('[db] 历史提交补齐失败：' + e.message);
    }
    return n;
  }

  /* ---------------------------------------------------------- 实验提交（普通实验） */
  getSubmission(userId, problemId) {
    return this.sql.prepare('SELECT * FROM submissions WHERE user_id=? AND problem_id=?').get(userId, String(problemId || ''));
  }
  /**
   * 提交/更新一次实验成果。返回 { row, created, revision }。
   * revision 从 1 开始，每次覆盖 +1 —— 教师能看到"改了几次"，
   * 学生也能知道自己还剩几次修改机会。
   */
  saveSubmission({ userId, problemId, code = '', files = '', schematic = '', report = '', evidence = '', images = '[]' }) {
    const pid = String(problemId || '');
    /*
     * 存一份轻量摘要：教师列表要显示"交了什么"（几个文件、几个元件、多少字、
     * 几帧现象），但列表不可能去 JSON.parse 每条几百 KB 的 files/schematic。
     */
    const count = (txt, pick) => { try { const v = JSON.parse(txt || '[]'); return pick(v); } catch { return 0; } };
    const summary = JSON.stringify({
      files: count(files, v => Array.isArray(v) ? v.filter(f => String(f?.content || '').trim()).length : 0),
      parts: count(schematic, v => Array.isArray(v?.parts) ? v.parts.length : 0),
      reportLen: String(report || '').trim().length,
      frames: count(evidence, v => Array.isArray(v?.frames) ? v.frames.length : 0),
      compiled: !!(evidence && /"compiled":\{"ok":true/.test(evidence))
    });
    const at = new Date().toLocaleString('sv-SE').replace('T', ' ');
    const exist = this.getSubmission(userId, pid);
    if (exist) {
      this.sql.prepare(`UPDATE submissions SET code=?, files=?, schematic=?, report=?, evidence=?, images=?, summary=?,
        revision=revision+1, updated_at=?, status='submitted', returned_at=NULL WHERE id=?`)
        .run(code, files, schematic, report, evidence || '', images, summary, at, exist.id);
      return { row: this.sql.prepare('SELECT * FROM submissions WHERE id=?').get(exist.id), created: false };
    }
    this.sql.prepare(`INSERT INTO submissions (user_id,problem_id,code,files,schematic,report,evidence,images,summary,revision,submitted_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`).run(userId, pid, code, files, schematic, report, evidence || '', images, summary, at, at);
    return { row: this.getSubmission(userId, pid), created: true };
  }
  listSubmissions(problemId) {
    const pid = String(problemId || '');
    const base = `SELECT s.*, u.username, u.name, u.class_name, u.student_no
      FROM submissions s JOIN users u ON u.id = s.user_id`;
    return pid
      ? this.sql.prepare(base + ' WHERE s.problem_id=? ORDER BY u.class_name, u.student_no, u.name').all(pid)
      : this.sql.prepare(base + ' ORDER BY s.updated_at DESC').all();
  }
  gradeSubmission(id, { score, comment, teacherId }) {
    this.sql.prepare("UPDATE submissions SET score=?, comment=?, graded_at=?, graded_by=?, status='graded' WHERE id=?")
      .run(score == null ? null : Number(score), String(comment || ''),
        new Date().toLocaleString('sv-SE').replace('T', ' '), teacherId, Number(id));
    return this.sql.prepare('SELECT * FROM submissions WHERE id=?').get(Number(id));
  }

  /**
   * 教师打回：不清空学生提交的内容，只把状态改成 returned 并记下原因。
   * 打回之后学生可以继续修改（即使教师已经关闭"重复提交"——
   * 打回本身就是教师主动要求修改，不该被策略挡住）。
   */
  returnSubmission(id, { reason, teacherId }) {
    this.sql.prepare(`UPDATE submissions SET status='returned', return_reason=?, returned_at=?, graded_by=?
      WHERE id=?`)
      .run(String(reason || ''), new Date().toLocaleString('sv-SE').replace('T', ' '), teacherId, Number(id));
    return this.sql.prepare('SELECT * FROM submissions WHERE id=?').get(Number(id));
  }

  /* ---------------------------------------------------------- 题库内容（教师可改） */
  /**
   * 保存教师改过的起始代码 / 原理图。
   *
   * 关键动作是把 `edited` 置 1：服务端启动时会用 seed.js 做一次 UPSERT
   * 覆盖题库（这样升级版本能带新题目），如果不做标记，教师改完一重启就被
   * 种子数据冲掉了。bootstrap 那边看到 edited=1 就跳过覆盖。
   */
  saveProblemContent(id, patch = {}) {
    const row = this.sql.prepare('SELECT * FROM problems WHERE id=?').get(id);
    if (!row) return null;
    const starter = patch.starter != null ? String(patch.starter) : row.starter;
    const starterDraft = patch.starterDraft != null ? String(patch.starterDraft) : (row.starter_draft || '');
    const presetData = patch.presetData != null ? String(patch.presetData) : (row.preset_data || '');
    const presetDraft = patch.presetDraft != null ? String(patch.presetDraft) : (row.preset_draft || '');
    const preset = patch.preset != null ? String(patch.preset) : row.preset;
    const published = patch.published != null ? (patch.published ? 1 : 0) : (row.published ?? 1);
    const statement = patch.statement != null ? String(patch.statement) : (row.statement || '');
    const showCode = patch.showCode != null ? (patch.showCode ? 1 : 0) : (row.show_code ?? row.show_preset ?? 1);
    const showSchematic = patch.showSchematic != null ? (patch.showSchematic ? 1 : 0) : (row.show_schematic ?? row.show_preset ?? 1);
    // 兼容旧调用方：只传 showPreset 时同步两列；传了任一新列则新列优先、另一列保持独立
    const showPreset = patch.showPreset != null ? (patch.showPreset ? 1 : 0)
      : (patch.showCode == null && patch.showSchematic == null ? (row.show_preset ?? 1) : (showCode && showSchematic ? 1 : 0));
    this.sql.prepare(`UPDATE problems SET statement=?, starter=?, starter_draft=?, preset_data=?, preset_draft=?, preset=?, published=?, show_preset=?, show_code=?, show_schematic=?, edited=1, updated_at=? WHERE id=?`)
      .run(statement, starter, starterDraft, presetData, presetDraft, preset, published, showPreset, showCode, showSchematic, new Date().toLocaleString('sv-SE').replace('T', ' '), id);
    return this.sql.prepare('SELECT * FROM problems WHERE id=?').get(id);
  }

  /* ---------------------------------------------------------- 教师邀请码 */
  createInvite(code, ownerId) {    this.sql.prepare('INSERT INTO teacher_invites (code, owner_id, active, uses, created_at) VALUES (?,?,1,0,?)')
      .run(code, ownerId, Date.now());
    return code;
  }
  activeInviteOf(ownerId) {
    return this.sql.prepare('SELECT * FROM teacher_invites WHERE owner_id=? AND active=1 ORDER BY created_at DESC LIMIT 1').get(ownerId) || null;
  }
  findInvite(code) {
    return this.sql.prepare('SELECT * FROM teacher_invites WHERE code=?').get(String(code || '').trim().toUpperCase()) || null;
  }
  useInvite(code) {
    this.sql.prepare('UPDATE teacher_invites SET uses = uses + 1 WHERE code=?').run(String(code).trim().toUpperCase());
  }
  deactivateInvites(ownerId) {
    this.sql.prepare('UPDATE teacher_invites SET active=0 WHERE owner_id=?').run(ownerId);
  }
  countTeachers() {
    return this.sql.prepare("SELECT COUNT(*) n FROM users WHERE role='teacher'").get().n;
  }

  /* ---------------------------------------------------------- 用户 */
  getUserByName(username) { return this.sql.prepare('SELECT * FROM users WHERE username = ?').get(username); }
  /** 仅在启用账号中按登录名查找（停用账号不得抢占在职学生的学号/姓名登录） */
  getActiveUserByName(username) { return this.sql.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username); }
  /**
   * 学生用学号或姓名登录（名单补全后学生不必记住自己起的账号）。
   * 只查 active=1 的账号：历史停用/残缺记录既不能抢学号，也不能让在职学生变成"重名"。
   * 学号精确匹配；姓名必须在启用账号中唯一（重名返回 null，避免登错人）。
   */
  findStudentByNoOrName(key) {
    const k = String(key || '').trim();
    if (!k) return null;
    const byNo = this.sql.prepare("SELECT * FROM users WHERE role='student' AND active = 1 AND student_no = ? LIMIT 1").get(k);
    if (byNo) return byNo;
    const byName = this.sql.prepare("SELECT * FROM users WHERE role='student' AND active = 1 AND name = ?").all(k);
    return byName.length === 1 ? byName[0] : null;
  }
  getUser(id) { return this.sql.prepare('SELECT * FROM users WHERE id = ?').get(id); }
  createUser({ username, password, role, name = '', className = '', studentNo = '', mustChange = 0 }) {
    const { salt, hash } = hashPassword(password);
    const st = this.sql.prepare(`INSERT INTO users (username,role,pwd_salt,pwd_hash,name,class_name,student_no,must_change_pwd)
      VALUES (?,?,?,?,?,?,?,?)`);
    const r = st.run(username, role, salt, hash, name, className, studentNo, mustChange ? 1 : 0);
    return Number(r.lastInsertRowid);
  }
  setPassword(id, password, mustChange = 0) {
    const { salt, hash } = hashPassword(password);
    this.sql.prepare('UPDATE users SET pwd_salt=?, pwd_hash=?, must_change_pwd=? WHERE id=?')
      .run(salt, hash, mustChange ? 1 : 0, id);
  }
  checkPassword(user, password) { return verifyPassword(password, user.pwd_salt, user.pwd_hash); }
  touchLogin(id) { this.sql.prepare("UPDATE users SET last_login=datetime('now','localtime') WHERE id=?").run(id); }
  listStudents(classFilter = null) {
    return classFilter
      ? this.sql.prepare("SELECT id,username,name,class_name,student_no,active,last_login FROM users WHERE role='student' AND class_name=? ORDER BY student_no").all(classFilter)
      : this.sql.prepare("SELECT id,username,name,class_name,student_no,active,last_login FROM users WHERE role='student' ORDER BY class_name,student_no").all();
  }
  classes() {
    return this.sql.prepare("SELECT class_name, COUNT(*) n FROM users WHERE role='student' AND class_name<>'' GROUP BY class_name ORDER BY class_name").all();
  }

  /**
   * 按解析好的名单批量建号 + 写名单快照。
   *
   * 抽成 DB 方法是为了让"教师后台导入"和命令行 `tools/import_students.mjs`
   * 走同一段逻辑 —— 两处各写一遍必然会分叉（以前就出现过 CLI 能导、
   * 界面上导不进来的情况）。
   *
   * 没有学号的行不建账号（没有可用的账号名，用姓名当账号名会重名），
   * 只写进 roster 快照，供"班级+姓名"注册校验使用。
   */
  importStudents(rows, opts = {}) {
    const defaultPwd = opts.defaultPassword || '123456';
    const resetExisting = !!opts.resetExisting;
    const result = { created: 0, updated: 0, skipped: 0, rosterOnly: 0, errors: [] };
    const findStu = this.sql.prepare("SELECT * FROM users WHERE role='student' AND student_no=? AND class_name=?");
    const findNo = this.sql.prepare("SELECT * FROM users WHERE role='student' AND student_no=?");
    for (const r of rows) {
      try {
        const no = String(r.studentNo || '').trim();
        const name = String(r.name || '').trim();
        const cls = String(r.className || '').trim();
        if (!no) {
          if (!name) { result.skipped++; continue; }
          result.rosterOnly++;
          continue;
        }
        const exist = cls ? findStu.get(no, cls) : findNo.get(no);
        const pwd = r.password || defaultPwd;
        if (exist) {
          if (resetExisting) { this.setPassword(exist.id, pwd, 1); result.updated++; }
          else result.skipped++;
        } else {
          this.createUser({ username: no, password: pwd, role: 'student', name, className: cls, studentNo: no, mustChange: 1 });
          result.created++;
        }
      } catch (e) { result.errors.push(`${r.studentNo || r.name}: ${e.message}`); }
    }
    // 名单快照：去重必须带上姓名，否则"无学号"的同一班只会留下第一个人
    const roster = this.getJSON('roster', []);
    const norm = (v) => String(v == null ? '' : v).trim();
    const sameRow = (x, y) => norm(x.studentNo) === norm(y.studentNo)
      && norm(x.className) === norm(y.className)
      && norm(x.name) === norm(y.name);
    for (const r of rows) {
      if (!norm(r.name) && !norm(r.studentNo)) continue;
      const row = { studentNo: norm(r.studentNo), className: norm(r.className), name: norm(r.name) };
      if (!roster.some(x => sameRow(x, row))) roster.push(row);
    }
    this.setSetting('roster', roster);
    return { ...result, rosterCount: roster.length };
  }

  /* ---------------------------------------------------------- 会话 */
  createSession(userId, days = 14) {
    const token = newToken();
    this.sql.prepare("INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,datetime('now','localtime',?))")
      .run(token, userId, `+${days} days`);
    return token;
  }
  sessionUser(token) {
    if (!token) return null;
    const s = this.sql.prepare("SELECT * FROM sessions WHERE token=? AND expires_at > datetime('now','localtime')").get(token);
    if (!s) return null;
    return this.getUser(s.user_id);
  }
  deleteSession(token) { this.sql.prepare('DELETE FROM sessions WHERE token=?').run(token); }
  purgeSessions() { this.sql.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now','localtime')").run(); }

  /* ---------------------------------------------------------- 练习记录 */
  addAttempt({ userId, problemId, kind, ok, code, hex, message, cycles }) {
    this.sql.prepare(`INSERT INTO attempts (user_id,problem_id,kind,ok,code,hex,message,cycles)
      VALUES (?,?,?,?,?,?,?,?)`).run(userId, problemId || '', kind || 'compile', ok ? 1 : 0,
      code || '', hex || '', message || '', cycles || 0);
  }
  attemptsOf(userId, limit = 50) {
    return this.sql.prepare('SELECT * FROM attempts WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, limit);
  }
  /** 教师端：每个学生的练习统计 */
  studentStats() {
    return this.sql.prepare(`
      SELECT u.id, u.username, u.name, u.class_name, u.student_no, u.last_login,
             COUNT(a.id)                                        AS attempts,
             SUM(CASE WHEN a.ok=1 THEN 1 ELSE 0 END)            AS ok_count,
             COUNT(DISTINCT CASE WHEN a.ok=1 THEN a.problem_id END) AS solved,
             MAX(a.created_at)                                  AS last_attempt,
             (SELECT COUNT(*) FROM questions q WHERE q.user_id=u.id) AS questions
      FROM users u LEFT JOIN attempts a ON a.user_id=u.id
      WHERE u.role='student'
      GROUP BY u.id ORDER BY u.class_name, u.student_no`).all();
  }
  problemStats() {
    return this.sql.prepare(`
      SELECT problem_id, COUNT(*) attempts, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) ok_count,
             COUNT(DISTINCT user_id) students
      FROM attempts WHERE problem_id<>'' GROUP BY problem_id ORDER BY attempts DESC`).all();
  }
  dailyActivity(days = 14) {
    return this.sql.prepare(`
      SELECT date(created_at) d, COUNT(*) n, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) ok
      FROM attempts WHERE created_at >= date('now','localtime',?)
      GROUP BY d ORDER BY d`).all(`-${days} days`);
  }

  /* ---------------------------------------------------------- 问题 */
  addQuestion({ userId, problemId, title, body, code, context }) {
    const r = this.sql.prepare('INSERT INTO questions (user_id,problem_id,title,body,code,context) VALUES (?,?,?,?,?,?)')
      .run(userId, problemId || '', title, body || '', code || '', context || '');
    return Number(r.lastInsertRowid);
  }
  addAnswer({ questionId, authorId, role, name, body }) {
    const r = this.sql.prepare('INSERT INTO answers (question_id,author_id,author_role,author_name,body) VALUES (?,?,?,?,?)')
      .run(questionId, authorId ?? null, role, name, body);
    return Number(r.lastInsertRowid);
  }
  listQuestions({ userId = null, status = null, limit = 100 } = {}) {
    const where = [], args = [];
    if (userId) { where.push('q.user_id=?'); args.push(userId); }
    if (status) { where.push('q.status=?'); args.push(status); }
    const sql = `SELECT q.*, u.name uname, u.class_name, u.student_no,
      (SELECT COUNT(*) FROM answers a WHERE a.question_id=q.id) answers
      FROM questions q JOIN users u ON u.id=q.user_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY q.id DESC LIMIT ?`;
    args.push(limit);
    return this.sql.prepare(sql).all(...args);
  }
  question(id) { return this.sql.prepare('SELECT * FROM questions WHERE id=?').get(id); }
  answers(qid) { return this.sql.prepare('SELECT * FROM answers WHERE question_id=? ORDER BY id').all(qid); }
  setQuestionStatus(id, status) { this.sql.prepare('UPDATE questions SET status=? WHERE id=?').run(status, id); }

  /* ---------------------------------------------------------- 原理图 */
  saveSketch({ id, userId, problemId, name, json }) {
    this.sql.prepare(`INSERT INTO sketches (id,user_id,problem_id,name,json,updated_at)
      VALUES (?,?,?,?,?,datetime('now','localtime'))
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, json=excluded.json, updated_at=excluded.updated_at`)
      .run(id, userId, problemId || '', name, json);
  }
  listSketches(userId) { return this.sql.prepare('SELECT id,problem_id,name,updated_at FROM sketches WHERE user_id=? ORDER BY updated_at DESC').all(userId); }
  getSketch(id) { return this.sql.prepare('SELECT * FROM sketches WHERE id=?').get(id); }
  deleteSketch(id, userId) { this.sql.prepare('DELETE FROM sketches WHERE id=? AND user_id=?').run(id, userId); }

  /* ---------------------------------------------------------- 实验报告 */
  saveReport({ userId, problemId, title, content, status = 'draft', evidence = '', images = '[]' }) {
    const exist = this.sql.prepare('SELECT * FROM reports WHERE user_id=? AND problem_id=?').get(userId, problemId || '');
    const submittedAt = status === 'submitted' ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null;
    if (exist) {
      this.sql.prepare(`UPDATE reports SET title=?, content=?, status=?, evidence=?, images=?,
        submitted_at=COALESCE(?, submitted_at), updated_at=datetime('now','localtime') WHERE id=?`)
        .run(title || exist.title, content, status, evidence || '', images, submittedAt, exist.id);
      return exist.id;
    }
    const r = this.sql.prepare(`INSERT INTO reports (user_id,problem_id,title,content,status,evidence,images,submitted_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(userId, problemId || '', title || '', content, status, evidence || '', images, submittedAt);
    return Number(r.lastInsertRowid);
  }
  getReport(userId, problemId) {
    return this.sql.prepare('SELECT * FROM reports WHERE user_id=? AND problem_id=?').get(userId, problemId || '') || null;
  }
  report(id) { return this.sql.prepare('SELECT * FROM reports WHERE id=?').get(id) || null; }

  /* ---------------------------------------------------------- AI token 消耗 */
  recordAiUsage({ userId = null, kind = 'chat', model = '', usage = null }) {
    if (!usage) return;
    const p = Number(usage.prompt_tokens || usage.input_tokens || 0) || 0;
    const c = Number(usage.completion_tokens || usage.output_tokens || 0) || 0;
    const t = Number(usage.total_tokens || (p + c)) || 0;
    if (!p && !c && !t) return;
    this.sql.prepare(`INSERT INTO ai_usage (user_id,kind,model,prompt_tokens,completion_tokens,total_tokens)
      VALUES (?,?,?,?,?,?)`).run(userId, String(kind || 'chat').slice(0, 40), String(model || '').slice(0, 80), p, c, t);
  }
  aiUsageRows({ from = '', to = '', userId = null } = {}) {
    const where = [], args = [];
    if (from) { where.push('created_at >= ?'); args.push(from); }
    if (to) { where.push('created_at <= ?'); args.push(to + (to.length === 10 ? ' 23:59:59' : '')); }
    if (userId) { where.push('user_id = ?'); args.push(userId); }
    return this.sql.prepare(`SELECT * FROM ai_usage ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at`).all(...args);
  }
  listReports({ problemId = null, status = null } = {}) {
    const where = [], args = [];
    if (problemId) { where.push('r.problem_id=?'); args.push(problemId); }
    if (status) { where.push('r.status=?'); args.push(status); }
    return this.sql.prepare(`SELECT r.id,r.user_id,r.problem_id,r.title,r.status,r.score,r.submitted_at,r.updated_at,
        u.name uname, u.student_no, u.class_name
      FROM reports r JOIN users u ON u.id=r.user_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY r.updated_at DESC LIMIT 400`).all(...args);
  }
  reviewReport(id, { score, comment, status = 'reviewed' }) {
    this.sql.prepare('UPDATE reports SET score=?, comment=?, status=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?')
      .run(score ?? null, comment || '', status, id);
  }

  /* ---------------------------------------------------------- 设置 */
  getSetting(key, def = null) {
    const r = this.sql.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return r ? r.value : def;
  }
  setSetting(key, value) {
    this.sql.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  getJSON(key, def = null) {
    const v = this.getSetting(key, null);
    if (v == null) return def;
    try { return JSON.parse(v); } catch { return def; }
  }
  logEvent(userId, type, payload) {
    this.sql.prepare('INSERT INTO events (user_id,type,payload) VALUES (?,?,?)').run(userId ?? null, type, typeof payload === 'string' ? payload : JSON.stringify(payload ?? ''));
  }
  close() { try { this.sql.close(); } catch { } }
}

/* ---------------------------------------------------------------- 班级-学生数据导入
 * 支持 CSV / TSV / 空格分隔；表头识别中英文列名。
 * 列：学号(student_no/no/学号)、姓名(name/姓名)、班级(class/班级)、
 *     初始密码(password/pwd/密码，可选)
 *
 * 关键约定：**有表头时，缺哪列就是没有这一列**，绝不能拿别的列顶替。
 * 旧实现里"没找到学号列 → 默认第 0 列"，于是「班级、姓名」两列的名单
 * 会被解析成"学号=班级名"，121 个人全变成同一个学号，导入后互相覆盖。
 */
export function parseStudentTable(text) {
  const raw = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  /*
   * 只去行尾空白，**不能用 l.trim()**：学号为空的行以分隔符开头（如 "\t李佳杭\t电信24-1班"），
   * 整行 trim 会把前导 Tab 削掉，导致后续所有列左移一格——姓名被当成学号、班级被当成姓名。
   * 这是"导入后名单列错位"的根源。列内空白由 split() 里逐列 trim 处理。
   */
  const lines = raw.split('\n').map(l => l.replace(/[ \t]+$/, '')).filter(l => l.trim().length > 0);
  if (!lines.length) return { rows: [], header: [] };
  const split = (l) => (l.includes('\t') ? l.split('\t') : (l.split(',').length > 1 ? l.split(',') : l.split(/\s{2,}|\s/))).map(s => s.trim().replace(/^["']|["']$/g, ''));
  const headerCells = split(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, ''));
  const find = (...keys) => headerCells.findIndex(h => keys.some(k => h === k || h.includes(k)));
  // 首行是不是表头：出现任一已知列名即认为是表头
  const hasHeader = /学号|姓名|班级|密码|student|name|class|password|pwd/i.test(lines[0]);
  let iNo = -1, iName = -1, iClass = -1, iPwd = -1;
  if (hasHeader) {
    iNo = find('student_no', 'studentno', '学号', '编号');
    if (iNo < 0) iNo = headerCells.findIndex(h => h === 'no' || h === 'id');   // 整词匹配，避免 no 命中 note
    iName = find('name', '姓名', '名字');
    iClass = find('class', '班级');
    iPwd = find('password', 'pwd', '密码');
  } else {
    // 无表头：按约定顺序 学号,姓名,班级,密码
    iNo = 0; iName = 1; iClass = 2; iPwd = 3;
  }
  const rows = [], seen = new Set();
  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const c = split(lines[i]);
    if (!c.length) continue;
    const no = iNo >= 0 ? String(c[iNo] ?? '').trim() : '';
    const name = iName >= 0 ? String(c[iName] ?? '').trim() : '';
    const cls = iClass >= 0 ? String(c[iClass] ?? '').trim() : '';
    const pwd = iPwd >= 0 ? String(c[iPwd] ?? '').trim() : '';
    // 姓名和学号都没有的行没有意义（表格里的空行、分隔行）
    if (!no && !name) continue;
    const key = [no, cls, name].join('\u0001');
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ studentNo: no, name, className: cls, password: pwd });
  }
  return { rows, header: headerCells };
}
