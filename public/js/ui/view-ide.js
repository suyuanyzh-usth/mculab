/*
 * view-ide.js — 代码 IDE 视图（多文件工程）
 *
 * 设计目标：像 Keil 那样"一个工程里放多个 .c / .h"，而不是只有一个大文本框。
 *   · 左侧项目树：源文件(.c) / 头文件(.h) / 当前文件的函数 / 输出产物，可增删改名；
 *   · 每个文件各自独立内容，切换文件不丢改动；
 *   · 编译时把整个工程一起交给 SDCC（多 .c 链接，.h 由 #include 找到）；
 *   · 没有选实验项目时也能用：默认一个空的 main.c，就是"空白草稿工程"；
 *   · 选了实验项目则把起始代码装进 <实验id>.c，可继续加自己的文件。
 *
 * 工程保存在 localStorage（按 实验id / scratch 分开），刷新页面不丢。
 */
import { $, $$, el, api, state, toast, bus, esc, setView, promptBox, confirmBox, choosePresetSaveMode, modal, closeModal } from './core.js';
import { exportCodeZip, exportText } from './exports.js';
import { PRESETS } from '../schematic/schematic.js';

let cm = null;
let lastErrors = [];
/** 当前工程；结构见 newProject() */
let PROJ = null;
/** 当前 IDE 对应的实验（null = 无实验的自由练习） */
let openedProblem = null;
/** 导航树里被点亮的那一项 */
let treeActive = '';
/** 自动保存定时器 */
let persistTimer = 0;

const LS_PREFIX = 'mculab.proj.';
const FILE_RE = /^[A-Za-z0-9_\u4e00-\u9fa5-]{1,40}\.(c|h)$/;

export function init() {
  cm = CodeMirror.fromTextArea($('#codeEditor'), {
    mode: 'text/x-csrc',
    lineNumbers: true,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    lineWrapping: false,
    matchBrackets: true,
    viewportMargin: 40,
    extraKeys: {
      'Ctrl-B': () => doCompile(),
      'Cmd-B': () => doCompile(),
      'Ctrl-S': () => { persist(); toast('已保存到本地草稿', 'ok'); }
    }
  });
  state.cm = cm;

  cm.on('change', () => {
    if (!PROJ) return;
    const f = PROJ.files[PROJ.active];
    if (!f) return;
    f.content = cm.getValue();
    state.code = f.content;
    state.dirty = true;
    updatePresetButton();
    schedulePersist();
    // 函数列表来自当前文件，代码一改行号就变；但每敲一个字就重建整棵树太重，
    // 这里做个短防抖（打字停下来才重排）
    scheduleTreeRefresh();
  });

  const bSavePreset = $('#btnSavePresetCode');
  if (bSavePreset) bSavePreset.addEventListener('click', saveAsPresetCode);
  $('#btnCompile').addEventListener('click', doCompile);
  $('#btnDownloadHex').addEventListener('click', downloadHex);
  $('#btnNewFromStarter').addEventListener('click', async () => {
    if (!openedProblem) return toast('当前是自由练习工程；如需起始代码，请先在右上角选择实验项目', 'warn');
    const ok = await confirmBox('载入起始代码',
      `用「${openedProblem.title}」的起始代码重建工程？当前工程里的文件会被替换。`, '重建工程');
    if (!ok) return;
    applyCode(openedProblem.starter || '', openedProblem.id + '.c', openedProblem);
  });
  $('#btnLoadHexFile').addEventListener('click', () => $('#hexFileInput').click());
  const bZip = $('#btnExportZip');
  const bMyProjects = $('#btnMyProjects');
  if (bMyProjects) bMyProjects.addEventListener('click', showMyProjects);
  const bBankCode = $('#btnSaveToBankCode');
  if (bBankCode) bBankCode.addEventListener('click', async () => {
    const code = state.cm ? state.cm.getValue() : '';
    if (!code.trim()) { toast('编辑器是空的', 'warn'); return; }
    const p = state.problem;
    const { saveToBankDialog } = await import('./view-bank.js');
    const pk = String(state.pendingProblem || '');
    saveToBankDialog({
      defaultTitle: p ? p.title : '自定义程序',
      defaultId: pk.startsWith('bank_') ? pk.slice(5) : '',
      starter: code
    });
  });
  if (bZip) bZip.addEventListener('click', () => {
    if (!PROJ) return;
    const files = PROJ.files.filter(f => (f.content || '').trim() || f.name);
    if (!files.length) return toast('工程里还没有文件', 'warn');
    try {
      exportCodeZip(files.map(f => ({ name: f.name, content: f.content || '' })), PROJ.name || 'project');
      toast('已导出 ' + files.length + ' 个文件', 'ok');
    } catch (e) { toast('导出失败：' + e.message, 'err'); }
  });
  $('#hexFileInput').addEventListener('change', onHexFile);

  /* 右上角：选择实验项目 */
  const psel = $('#ideProblemSelect');
  if (psel) {
    psel.addEventListener('change', async (e) => {
      const id = e.target.value;
      if (!id) return;
      const p = state.problems.find(x => x.id === id);
      if (!p) return;
      if (state.dirty) {
        const ok = await confirmBox('切换实验项目',
          `当前工程还有未保存的改动。切换会载入「${p.title}」的起始代码，当前这份工程仍保存在本地（切回来就能看到）。继续？`, '切换');
        if (!ok) { e.target.value = openedProblem?.id || ''; return; }
      }
      state.problem = p;
      applyCode(p.starter || '', p.id + '.c', p);
      offerDraft(p);
    });
  }

  /* 右上角：跳转到该实验对应的原理图 */
  const btnToCircuit = $('#btnIdeToCircuit');
  if (btnToCircuit) btnToCircuit.addEventListener('click', async () => {
    // 从题库题目打开的代码：跳回同一题库条目的原理图，而不是要求先选实验项目
    const bkId = String(state.pendingProblem || '').startsWith('bank_') ? String(state.pendingProblem).slice(5) : '';
    if (bkId) {
      try {
        const r = await api('/api/teacher/bank');
        const it = (r.items || []).find(x => x.id === bkId);
        if (!it) return toast('题库中未找到该条目', 'warn', 5000);
        const { openDrawnInEditor, openInEditor } = await import('./view-bank.js');
        if (it.schematic_data && it.schematic_data.trim()) openDrawnInEditor(it);
        else if (it.preset && PRESETS[it.preset]) openInEditor(it);
        else return toast('该题库条目还没有保存原理图', 'warn', 5000);
        return;
      } catch (e) { return toast('载入题库原理图失败：' + e.message, 'err'); }
    }
    if (!openedProblem) return toast('请先选择实验项目，再跳转到对应原理图', 'warn');
    setView('circuit');
    bus.emit('circuit-load-preset', { preset: openedProblem.preset, problemId: openedProblem.id });
    toast('已打开「' + openedProblem.title + '」的原理图', 'ok');
  });

  $('#compileResult').addEventListener('click', (e) => {
    const row = e.target.closest('[data-line]');
    if (!row) return;
    const ln = Number(row.dataset.line);
    cm.focus();
    cm.setCursor({ line: ln - 1, ch: 0 });
    scrollToLine(ln);
  });

  const tree = $('#ideTreeBody');
  if (tree) tree.addEventListener('click', onTreeClick);

  bus.on('ide-load-code', ({ code, problemId, filename }) => {
    state.pendingProblem = problemId;
    const p = state.problems.find(x => x.id === problemId) || null;
    /*
     * 题库条目（problemId 以 bank_ 开头）不是正式实验，必须清空 openedProblem /
     * state.problem，否则"保存为预设代码"会把题库代码误存到上一个选中的实验。
     * 题库代码的回写走「保存到题库」按钮，不走预设代码。
     */
    if (p) { openedProblem = p; state.problem = p; }
    else if (String(problemId || '').startsWith('bank_')) { openedProblem = null; state.problem = null; }
    applyCode(code, filename || ((problemId || 'main') + '.c'), p);
  });
  bus.on('compile-request', doCompile);
  bus.on('view', (v) => { if (v === 'ide') { fillProblemSelect(); renderTree(); } });

  /*
   * 起始状态：**自由练习工程**（一个空的 main.c）。
   * 这样"不选实验也能练"是默认行为，而不是一个需要点出来的特例；
   * 上一轮要求的"没选实验时编辑器是空的"依然成立 —— 里面确实没有代码。
   */
  if (!PROJ) loadProject(null);
  fillProblemSelect();
  renderTree();
}

export function show() {
  /*
   * CodeMirror 在 display:none 的容器里量不到尺寸，切回来时必须重排，
   * 而且一次不一定够（页面刚导航过来、字体还没加载完时仍会是空白）。
   * 连排三次：立刻 / 下一帧 / 60ms 后，代价可忽略。
   */
  if (cm) {
    cm.refresh();
    requestAnimationFrame(() => cm.refresh());
    setTimeout(() => cm.refresh(), 60);
    setTimeout(() => cm.refresh(), 220);
  }
  fillProblemSelect();
  renderTree();
  updatePresetButton();
}

/* ================================================================ 我的工程 */
/** 列出本机浏览器存过的所有代码工程，可打开/导出/删除——解决"代码存哪了找不到" */
function showMyProjects() {
  const PREFIX = 'mculab.proj.';
  const list = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PREFIX)) continue;
      let p = null; try { p = JSON.parse(localStorage.getItem(k) || 'null'); } catch { }
      if (!p || !Array.isArray(p.files) || !p.files.length) continue;
      list.push({ key: k, proj: p });
    }
  } catch { }
  list.sort((a, b) => (b.proj.savedAt || 0) - (a.proj.savedAt || 0));

  const fmtTime = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '未知';
  const rows = list.length ? list.map(({ key, proj }) => {
    const pid = proj.problemId || '';
    const prob = (state.problems || []).find(x => x.id === pid);
    const label = pid ? (prob?.title || pid) : '自由练习（scratch）';
    const bytes = proj.files.reduce((n, f) => n + (f.content || '').length, 0);
    return `<div class="myproj-row" data-key="${esc(key)}" style="border:1px solid var(--border,#d7dce5);border-radius:8px;padding:9px 11px;margin-bottom:8px">
      <div style="font-weight:600">${esc(proj.name || '未命名工程')}</div>
      <div class="small muted" style="margin:3px 0 7px">${esc(label)} · ${proj.files.length} 个文件 · ${bytes} 字节 · 保存于 ${fmtTime(proj.savedAt)}</div>
      <div class="row wrap" style="gap:6px">
        <button class="btn sm primary" data-act="open">打开</button>
        <button class="btn sm" data-act="export">导出 ZIP</button>
        <button class="btn sm ghost" data-act="del">删除</button>
      </div></div>`;
  }).join('') : '<p class="muted">本机还没有保存过代码工程。在编辑器里写代码会自动存到这里。</p>';

  modal('我的工程（本机保存的代码）', `
    <p class="small muted" style="margin:0 0 10px;line-height:1.7">
      代码自动保存在<b>本机浏览器</b>（按实验分开），不会上传服务器。换浏览器或清理浏览器数据会丢失；
      重要代码请用「导出 ZIP」下载成文件，或点「保存到题库」存到服务器。
    </p>
    <div id="myProjList" style="max-height:52vh;overflow:auto">${rows}</div>`, [
    { label: '关闭', onClick: () => closeModal() }
  ]);

  const box = $('#myProjList');
  if (!box) return;
  box.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const row = btn.closest('.myproj-row');
    const key = row?.dataset.key;
    if (!key) return;
    let proj = null; try { proj = JSON.parse(localStorage.getItem(key) || 'null'); } catch { }
    if (!proj) return toast('工程读取失败', 'err');
    const act = btn.dataset.act;
    if (act === 'open') {
      PROJ = proj; PROJ.active = Math.min(PROJ.active || 0, PROJ.files.length - 1);
      state.project = PROJ; state.files = PROJ.files;
      const f = PROJ.files[PROJ.active];
      cm.setValue(f ? f.content : ''); cm.clearHistory();
      state.code = f ? f.content : ''; state.dirty = false;
      // 同步右上角下拉选中对应实验（若有）
      const p = (state.problems || []).find(x => x.id === PROJ.problemId);
      if (p) { openedProblem = p; state.problem = p; }
      showEmpty(false); updateFileLabel(); renderTree(); updatePresetButton(); fillProblemSelect();
      closeModal();
      toast('已打开工程：' + (PROJ.name || '未命名'), 'ok');
    } else if (act === 'export') {
      try {
        exportCodeZip(proj.files.map(f => ({ name: f.name, content: f.content || '' })), proj.name || 'project');
        toast('已导出 ' + proj.files.length + ' 个文件', 'ok');
      } catch (err) { toast('导出失败：' + err.message, 'err'); }
    } else if (act === 'del') {
      const ok = await confirmBox('删除工程', `确定删除本机工程「${proj.name || '未命名'}」？此操作不可恢复（不影响已保存到题库/预设的内容）。`, '删除');
      if (!ok) return;
      localStorage.removeItem(key);
      row.remove();
      toast('已删除本机工程', 'ok');
    }
  });
}

/* ================================================================ 工程模型 */
function newProject(name, files, problemId = null) {
  return {
    v: 2, name: name || '未命名工程', problemId: problemId || null,
    files: files && files.length ? files : [{ name: 'main.c', content: '' }],
    active: 0, savedAt: Date.now()
  };
}

function lsKey() {
  return LS_PREFIX + (PROJ?.problemId || 'scratch');
}

function saveProjLocal() {
  if (!PROJ) return;
  PROJ.savedAt = Date.now();
  try { localStorage.setItem(lsKey(), JSON.stringify(PROJ)); } catch { /* 容量满就放弃缓存 */ }
}

function loadProject(problemId, presetFiles) {
  const key = LS_PREFIX + (problemId || 'scratch');
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(key) || 'null'); } catch { saved = null; }
  if (saved && saved.v === 2 && Array.isArray(saved.files) && saved.files.length) {
    PROJ = saved;
    PROJ.active = Math.min(PROJ.active || 0, PROJ.files.length - 1);
  } else if (presetFiles) {
    PROJ = newProject(presetFiles.name, presetFiles.files, problemId);
  } else {
    PROJ = newProject(problemId ? '实验工程' : '未命名工程', null, problemId);
  }
  state.project = PROJ;
  state.files = PROJ.files;
  const f = PROJ.files[PROJ.active];
  cm.setValue(f ? f.content : '');
  cm.clearHistory();
  state.code = f ? f.content : '';
  state.dirty = false;          // 必须在 setValue 之后：change 事件会把它置 true
  showEmpty(false);
  updateFileLabel();
  return PROJ;
}

function updateFileLabel() {
  const f = PROJ?.files[PROJ.active];
  const fn = $('#ideFileName');
  if (fn) fn.textContent = f ? f.name : '未选择文件';
}

function persist() {
  if (!PROJ) return;
  saveProjLocal();
  try {
    const pid = openedProblem?.id || PROJ.problemId || state.pendingProblem || state.problem?.id;
    if (pid) localStorage.setItem('mculab.code.' + pid, PROJ.files[PROJ.active]?.content || '');
  } catch { /* 忽略配额错误 */ }
}
let treeTimer = 0;
function scheduleTreeRefresh() {
  clearTimeout(treeTimer);
  treeTimer = setTimeout(() => { if (PROJ) renderTree(); }, 180);
}

/**
 * 教师专属：把当前工程的主文件保存为该实验的预设起始代码。
 *
 * 为什么要"改动了才出现"：教师平时也在用 IDE 写自己的测试代码，
 * 一直挂个红色按钮容易误点。dirty 时才出现，且点了还要二次确认。
 */
function updatePresetButton() {
  const btn = $('#btnSavePresetCode');
  if (!btn) return;
  const p = openedProblem || state.problem;
  const isTeacher = state.user?.role === 'teacher';
  /*
   * 教师身份下按钮**常显**（以前 dirty 才出现，导致教师以为"保存预设被删了"）。
   * 没选中实验 / 没改动时不隐藏，而是弱化样式，点击时给明确引导。
   */
  btn.classList.toggle('hidden', !isTeacher);
  const ready = !!p && !!PROJ;
  btn.classList.toggle('ghost', !ready);
  btn.title = ready
    ? `把当前代码保存为「${p.title}」的预设起始代码`
    : '请先从上方「选择实验项目」选一个实验，再保存为预设代码';
}

async function saveAsPresetCode() {
  const p = openedProblem || state.problem;
  if (!p) return toast('这段代码没有关联实验。要给学生用：点「保存到题库」后再从题库「发布为实验」；或先在上方的实验项目里选一个实验。', 'warn', 6000);
  if (state.user?.role !== 'teacher') return;
  const main = PROJ.files.find(f => /\bmain\s*\(/.test(f.content || '')) || PROJ.files[PROJ.active];
  if (!main) return toast('工程里没有可保存的文件', 'warn');
  const mode = await choosePresetSaveMode('保存为预设代码',
    `把「${main.name}」的内容保存到「${p.title}」（多文件工程只保存主文件）。`);
  if (!mode) return;
  try {
    const code = main.content || '';
    const body = mode === 'draft' ? { starterDraft: code } : { starter: code };
    const r = await api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/content', {
      method: 'POST', body
    });
    p.starter = r.starter ?? p.starter;
    p.starterDraft = r.starterDraft || '';
    p.edited = true;
    p.updatedAt = r.updatedAt || '';
    state.dirty = false;
    updatePresetButton();
    toast(mode === 'draft'
      ? '已保存为代码草稿（仅教师可见），准备好后可发布'
      : '已保存并发布：学生点「载入起始代码」即拿到这一版', 'ok', 5000);
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, 700);
}

/** 载入某个实验的起始代码，重建工程 */
function applyCode(code, filename, problem) {
  if (problem) { openedProblem = problem; state.pendingProblem = problem.id; state.problem = problem; }
  const name = filename || ((problem?.id || 'main') + '.c');
  PROJ = newProject(problem ? problem.title : '未命名工程',
    [{ name: safeName(name, '.c'), content: code || '' }], problem?.id || null);
  state.project = PROJ;
  state.files = PROJ.files;
  state.code = code || '';
  cm.setValue(code || '');
  cm.clearHistory();
  state.dirty = false;          // 必须在 setValue 之后：change 事件会把它置 true
  treeActive = '';
  showEmpty(false);
  updateFileLabel();
  renderTree();
  updatePresetButton();
  saveProjLocal();
  const sel = $('#ideProblemSelect');
  if (sel && problem) sel.value = problem.id;
  toast('已载入代码', 'ok');
}

function safeName(name, ext) {
  let n = String(name || '').replace(/[^\w\u4e00-\u9fa5.-]/g, '_');
  if (!/\.(c|h)$/i.test(n)) n = n.replace(/\.[^.]*$/, '') + ext;
  return n;
}

/**
 * 切换实验时，如果本地存着该实验更完整的草稿，问一句是否恢复。
 * 工程级缓存已经存在（mculab.proj.*），这里只处理"上一版单文件草稿"的迁移，
 * 避免学生升级后以为代码丢了。
 */
async function offerDraft(p) {
  let draft = '';
  try { draft = localStorage.getItem('mculab.code.' + p.id) || ''; } catch { }
  if (!draft.trim() || draft === (p.starter || '')) return;
  const cur = PROJ.files[PROJ.active]?.content || '';
  if (draft === cur) return;
  const ok = await confirmBox('发现本地草稿',
    `本地存有「${p.title}」上次的代码草稿，要恢复吗？取消则保留刚载入的起始代码。`, '恢复草稿');
  if (!ok) return;
  PROJ.files[PROJ.active].content = draft;
  cm.setValue(draft);
  persist();
  toast('已恢复上次草稿', 'ok');
}

/* ================================================================ 项目树 */
function parseSource(code) {
  const lines = code.split('\n');
  // 一次扫描算好每行起始处的大括号深度（原来对每一行都从头数一遍，是 O(n²)）
  const depth = new Array(lines.length);
  {
    let d = 0, inC = false;
    for (let i = 0; i < lines.length; i++) {
      depth[i] = d;
      let line = lines[i];
      if (inC) { const e = line.indexOf('*/'); if (e < 0) continue; line = line.slice(e + 2); inC = false; }
      line = line.replace(/\/\*.*?\*\//g, '');
      if (line.includes('/*')) { inC = true; line = line.slice(0, line.indexOf('/*')); }
      line = line.replace(/\/\/.*$/, '');
      for (const ch of line) { if (ch === '{') d++; else if (ch === '}') d--; }
    }
  }
  const funcs = [], incs = [], macros = [], globals = [];
  const fnRe = /^[A-Za-z_][\w \t\*]*?\b([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*\{?\s*$/;
  const kw = /^(if|for|while|switch|return|else|do|sizeof|case)\b/;
  let inBlockComment = false;
  lines.forEach((raw, i) => {
    let line = raw;
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end < 0) return;
      line = line.slice(end + 2); inBlockComment = false;
    }
    line = line.replace(/\/\*.*?\*\//g, '');
    if (line.includes('/*')) { inBlockComment = true; line = line.slice(0, line.indexOf('/*')); }
    line = line.replace(/\/\/.*$/, '');
    const t = line.trim();
    if (!t) return;
    let m;
    if ((m = t.match(/^#\s*include\s*[<"]([^>"]+)[>"]/))) { incs.push({ name: m[1], line: i + 1, system: /</.test(t) }); return; }
    if ((m = t.match(/^#\s*define\s+([A-Za-z_]\w*)/))) { macros.push({ name: m[1], line: i + 1 }); return; }
    if (t.startsWith('#')) return;
    if ((m = t.match(fnRe)) && !kw.test(m[1])) { funcs.push({ name: m[1], line: i + 1, args: (m[2] || '').trim() }); return; }
    if (/;$/.test(t) && !/[{}]/.test(t.slice(0, -1)) && depth[i] === 0) {
      const g = t.match(/^[A-Za-z_][\w \t\*]*?\b([A-Za-z_]\w*)\s*(\[[^\]]*\])?\s*(=.*)?;$/);
      if (g && !kw.test(g[1])) globals.push({ name: g[1], line: i + 1, arr: !!g[2] });
    }
  });
  return { lines: lines.length, funcs, incs, macros, globals };
}
function shortArgs(a) {
  if (!a || a === 'void') return '';
  return a.split(',').map(s => s.trim().split(/\s+/).pop()).join(', ');
}

function row(opt) {
  const { level = 1, icon = '', text = '', sub = '', key = '', cls = '' } = opt;
  const node = el('div', {
    class: `tree-node lvl${level}${key && key === treeActive ? ' active' : ''}${cls ? ' ' + cls : ''}`,
    dataset: { key }
  }, [
    el('span', { class: 'ico', text: icon }),
    el('span', { class: 'nm', text }),
    sub ? el('span', { class: 'sub', text: sub }) : null
  ]);
  if (key) node.title = '点击定位';
  return node;
}

/** 文件行：带重命名 / 删除小按钮（悬停才显眼） */
function fileRow(file, idx, level = 3) {
  const node = el('div', {
    class: `tree-node lvl${level}${idx === PROJ.active ? ' active' : ''}`,
    dataset: { key: 'file:' + idx }
  }, [
    el('span', { class: 'ico', text: /\.h$/i.test(file.name) ? '""' : '≡' }),
    el('span', { class: 'nm', text: file.name }),
    el('span', { class: 'sub', text: (file.content.split('\n').length) + ' 行' }),
    el('span', {
      class: 'tree-act', title: '重命名', dataset: { act: 'rename', idx: String(idx) }, text: '✎'
    }),
    el('span', {
      class: 'tree-act', title: '下载这个文件（.c/.h）', dataset: { act: 'dl', idx: String(idx) }, text: '⭳'
    }),
    el('span', {
      class: 'tree-act danger', title: '删除文件', dataset: { act: 'del', idx: String(idx) }, text: '✕'
    })
  ]);
  return node;
}

function renderTree() {
  const box = $('#ideTreeBody');
  if (!box) return;
  const hint = $('#ideTreeHint');
  box.innerHTML = '';
  if (!PROJ) {
    box.append(el('div', { class: 'tree-empty', html: '还没有工程' }));
    return;
  }
  const f = PROJ.files[PROJ.active];
  const code = f ? f.content : '';
  const info = parseSource(code);
  if (hint) hint.textContent = openedProblem ? (openedProblem.chapter || '') : '自由练习';

  // 根：工程
  box.append(row({ level: 1, icon: '▣', text: PROJ.name, sub: PROJ.files.length + ' 个文件' }));

  // 源文件
  const cFiles = PROJ.files.map((x, i) => ({ ...x, i })).filter(x => /\.c$/i.test(x.name));
  box.append(row({ level: 2, icon: '', text: '源文件', sub: '+' , key: 'add:c' }));
  for (const x of cFiles) box.append(fileRow(x, x.i));

  // 头文件
  const hFiles = PROJ.files.map((x, i) => ({ ...x, i })).filter(x => /\.h$/i.test(x.name));
  box.append(row({ level: 2, icon: '', text: '头文件', sub: '+', key: 'add:h' }));
  for (const x of hFiles) box.append(fileRow(x, x.i));
  if (!hFiles.length) {
    box.append(el('div', { class: 'tree-empty', style: 'padding-left:38px;padding-top:2px;padding-bottom:2px', text: '（还没有 .h，点上面「头文件 +」新建）' }));
  }

  // 当前文件的函数 / 宏 / 全局变量
  if (info.funcs.length) {
    box.append(row({ level: 2, icon: 'ƒ', text: '函数（' + (f?.name || '') + '）', sub: String(info.funcs.length) }));
    for (const fn of info.funcs) {
      box.append(row({ level: 3, icon: fn.name === 'main' ? '★' : '·', text: fn.name + '(' + shortArgs(fn.args) + ')', sub: 'L' + fn.line, key: 'fn:' + fn.line }));
    }
  }
  if (info.macros.length) {
    box.append(row({ level: 2, icon: '#', text: '宏定义', sub: String(info.macros.length) }));
    for (const m of info.macros.slice(0, 12)) box.append(row({ level: 3, icon: '·', text: m.name, sub: 'L' + m.line, key: 'fn:' + m.line }));
  }
  if (info.globals.length) {
    box.append(row({ level: 2, icon: '▤', text: '全局变量', sub: String(info.globals.length) }));
    for (const g of info.globals.slice(0, 12)) box.append(row({ level: 3, icon: '·', text: g.name + (g.arr ? '[]' : ''), sub: 'L' + g.line, key: 'fn:' + g.line }));
  }

  // 产物
  box.append(row({ level: 2, icon: '⛁', text: '输出产物', sub: state.hex ? '1' : '0' }));
  box.append(row({
    level: 3, icon: state.hex ? '●' : '○', text: hexName(),
    sub: state.hex ? (state.hexMeta?.size || 0) + ' B' : '未编译', key: 'out:hex'
  }));

  // 提示：无实验时可自建
  if (!openedProblem) {
    box.append(el('div', { class: 'tree-empty', html: '自由练习：可自行新建 .c / .h 文件，编译时整个工程一起链接。' }));
  }
}

function hexName() {
  const main = PROJ?.files.find(f => /\.c$/i.test(f.name)) || PROJ?.files[0];
  return (main ? main.name.replace(/\.c$/i, '') : 'main') + '.hex';
}

function onTreeClick(e) {
  const act = e.target.closest('[data-act]');
  if (act) {
    e.stopPropagation();
    const idx = Number(act.dataset.idx);
    if (act.dataset.act === 'rename') { renameFile(idx); return; }
    if (act.dataset.act === 'del') { delFile(idx); return; }
    if (act.dataset.act === 'dl') downloadFile(idx);
    return;
  }
  const node = e.target.closest('.tree-node');
  if (!node) return;
  const key = node.dataset.key || '';
  if (!key) return;
  if (key === 'add:c') { addFile('.c'); return; }
  if (key === 'add:h') { addFile('.h'); return; }
  if (key.startsWith('file:')) { openFile(Number(key.slice(5))); return; }
  if (key.startsWith('fn:')) {
    const ln = Number(key.slice(3));
    cm.focus();
    cm.setCursor({ line: ln - 1, ch: 0 });
    scrollToLine(ln);
    treeActive = key; renderTree();
    return;
  }
  if (key.startsWith('inc:')) {
    toast('「' + key.slice(4) + '」是头文件；若在工程里就点上面的文件行打开它。', 'warn', 4200);
    return;
  }
  if (key === 'out:hex') {
    if (!state.hex) return toast('还没有生成 HEX，先按 Ctrl+B 编译', 'warn');
    toast('HEX 已就绪，可在右侧「HEX 预览」里查看，或用「下载 .hex」保存。', 'ok');
  }
}

function openFile(idx) {
  if (!PROJ || !PROJ.files[idx] || idx === PROJ.active) return;
  // 先把当前内容落盘（change 事件里已经写过，这里兜一次）
  const cur = PROJ.files[PROJ.active];
  if (cur) cur.content = cm.getValue();
  PROJ.active = idx;
  const f = PROJ.files[idx];
  cm.setValue(f.content || '');
  cm.clearHistory();
  cm.setOption('mode', /\.h$/i.test(f.name) ? 'text/x-csrc' : 'text/x-csrc');
  state.code = f.content || '';
  state.dirty = false;
  updateFileLabel();
  renderTree();
  saveProjLocal();
  setTimeout(() => cm.refresh(), 10);
}

async function addFile(ext) {
  const base = ext === '.h' ? 'myheader' : 'module';
  let name = base + ext, n = 1;
  while (PROJ.files.some(f => f.name === name)) name = base + (++n) + ext;
  /*
   * 用平台自己的弹窗而不是原生 prompt()：
   * 原生 prompt 会被部分浏览器/内嵌环境拦截，样式也无法统一。
   */
  const r = await promptBox('新建' + (ext === '.h' ? '头文件' : '源文件'), [
    { name: 'fname', label: '文件名（含扩展名）', value: name, placeholder: '如 ' + name }
  ]);
  if (!r) return;
  const fname = safeName(String(r.fname || '').trim(), ext);
  if (!FILE_RE.test(fname)) return toast('文件名只能用字母/数字/下划线/中文，且必须以 .c 或 .h 结尾', 'warn');
  if (PROJ.files.some(f => f.name.toLowerCase() === fname.toLowerCase())) return toast('同名文件已存在', 'warn');
  const tpl = ext === '.h'
    ? `#ifndef ${fname.replace(/[^\w]/g, '_').toUpperCase()}\n#define ${fname.replace(/[^\w]/g, '_').toUpperCase()}\n\n/* 这里放声明 */\n\n#endif\n`
    : `#include <stc89.h>\n\n/* ${fname} —— 写这个模块的函数 */\n`;
  PROJ.files.push({ name: fname, content: tpl });
  state.files = PROJ.files;
  openFile(PROJ.files.length - 1);
  toast('已新建 ' + fname, 'ok');
}

/** 单独下载一个 .c / .h（学生常要把它贴进 Word 或交给老师） */
function downloadFile(idx) {
  const f = PROJ?.files[idx];
  if (!f) return;
  const content = (idx === PROJ.active) ? cm.getValue() : (f.content || '');
  const mime = /\.h$/i.test(f.name) ? 'text/x-chdr;charset=utf-8' : 'text/x-csrc;charset=utf-8';
  exportText(f.name, content, mime);
  toast('已下载 ' + f.name, 'ok');
}

async function renameFile(idx) {
  const f = PROJ.files[idx];
  if (!f) return;
  const r = await promptBox('重命名文件', [{ name: 'fname', label: '新文件名', value: f.name }]);
  if (!r) return;
  const fname = safeName(String(r.fname || '').trim(), /\.h$/i.test(f.name) ? '.h' : '.c');
  if (!FILE_RE.test(fname)) return toast('文件名不合法（需以 .c / .h 结尾）', 'warn');
  if (PROJ.files.some((x, i) => i !== idx && x.name.toLowerCase() === fname.toLowerCase())) return toast('同名文件已存在', 'warn');
  f.name = fname;
  updateFileLabel();
  renderTree();
  saveProjLocal();
  toast('已重命名为 ' + fname, 'ok');
}

async function delFile(idx) {
  const f = PROJ.files[idx];
  if (!f) return;
  if (PROJ.files.length === 1) return toast('工程里至少要保留一个文件', 'warn');
  const ok = await confirmBox('删除文件', `删除「${f.name}」？内容将无法恢复（可先复制出来）。`, '删除');
  if (!ok) return;
  PROJ.files.splice(idx, 1);
  state.files = PROJ.files;
  if (PROJ.active >= PROJ.files.length) PROJ.active = PROJ.files.length - 1;
  const cur = PROJ.files[PROJ.active];
  cm.setValue(cur.content || '');
  cm.clearHistory();
  updateFileLabel();
  renderTree();
  saveProjLocal();
  toast('已删除 ' + f.name, 'ok');
}

/* ================================================================ 实验下拉 */
function fillProblemSelect() {
  const sel = $('#ideProblemSelect');
  if (!sel) return;
  const list = state.problems || [];
  const sig = list.map(p => p.id).join(',');
  if (sel.dataset.sig === sig) { sel.value = openedProblem?.id || PROJ?.problemId || ''; return; }
  sel.dataset.sig = sig;
  sel.innerHTML = '<option value="">选择实验项目…</option>';
  for (const p of list) {
    sel.append(el('option', { value: p.id, text: (p.chapter ? p.chapter + ' · ' : '') + p.title }));
  }
  sel.value = openedProblem?.id || PROJ?.problemId || '';
}

/* ================================================================ 空白态 */
function showEmpty(empty) {
  const wrap = $('.ide-wrap');
  if (wrap) wrap.classList.toggle('empty', !!empty);
  const fn = $('#ideFileName');
  if (fn && empty) fn.textContent = '未选择文件';
}

/* ================================================================ 编译 */
function logLine(text, cls = '') {
  const box = $('#compileConsole');
  if (box.dataset.cleared !== '1') { box.innerHTML = ''; box.dataset.cleared = '1'; }
  const d = el('div', { class: cls });
  d.textContent = text;
  box.append(d);
  box.scrollTop = box.scrollHeight;
}
function clearLog() { const b = $('#compileConsole'); b.innerHTML = ''; b.dataset.cleared = '1'; }

async function doCompile() {
  if (!PROJ) return toast('还没有工程', 'warn');
  // 当前文件的内容可能还没同步进 files（change 是异步的，稳妥起见落一次）
  const cur = PROJ.files[PROJ.active];
  if (cur) cur.content = cm.getValue();
  const files = PROJ.files.filter(f => (f.content || '').trim());
  if (!files.length) return toast('工程里还没有任何代码', 'warn');
  if (!files.some(f => /\.c$/i.test(f.name))) return toast('至少需要一个 .c 源文件', 'warn');

  const btn = $('#btnCompile');
  btn.classList.add('busy');
  clearLog();
  logLine('▶ 正在编译 ' + files.length + ' 个文件…', 'dim');
  const t0 = performance.now();
  const pid = openedProblem?.id || PROJ.problemId || state.problem?.id || '';
  const mainFile = files.find(f => /\bmain\s*\(/.test(f.content)) || files.find(f => /\.c$/i.test(f.name));
  try {
    const r = await api('/api/compile', {
      method: 'POST',
      body: {
        code: mainFile?.content || cm.getValue(),     // 兼容只收 code 的老接口
        files: files.map(f => ({ name: f.name, content: f.content })),
        name: (mainFile?.name || 'main').replace(/\.c$/i, ''),
        problemId: pid
      }
    });
    const ms = Math.round(performance.now() - t0);
    state.lastCompile = r;

    if (r.log && r.log.trim()) {
      for (const ln of r.log.split('\n')) {
        const cls = /error/i.test(ln) ? 'err' : (/warning/i.test(ln) ? 'warn' : 'dim');
        logLine(ln, cls);
      }
    }

    if (r.ok) {
      logLine(`✓ 编译成功  ${r.size} 字节  ·  通路 ${r.via}  ·  ${ms} ms`, 'ok');
      state.hex = r.hex || '';
      state.hexMeta = { size: r.size, via: r.via, ms };
      state.evidence.compileOk = true;
      state.evidence.compileAt = Date.now();
      state.evidence.hexSize = r.size || 0;

      $('#hexPreview').textContent = (r.hex || '').split('\n').slice(0, 40).join('\n') +
        ((r.hex || '').split('\n').length > 40 ? '\n… (共 ' + (r.hex || '').split('\n').length + ' 行)' : '');
      $('#compileResult').innerHTML = `
        <div class="state-grid" style="padding:0">
          <div class="k">状态</div><div class="v" style="color:var(--ok)">成功</div>
          <div class="k">代码大小</div><div class="v">${r.size} B / 8192 B</div>
          <div class="k">源文件</div><div class="v">${files.length} 个</div>
          <div class="k">编译通路</div><div class="v">${esc(r.via)}</div>
          <div class="k">耗时</div><div class="v">${ms} ms</div>
          <div class="k">警告</div><div class="v">${(r.warnings || []).length} 条</div>
        </div>
        <p class="small muted" style="margin:8px 0 0">已自动载入仿真器。切换到「仿真运行」即可观察现象。</p>`;

      bus.emit('hex-ready', { hex: r.hex, problemId: pid });
      api('/api/attempts', { method: 'POST', body: { problemId: pid, kind: 'compile', ok: true, hex: (r.hex || '').slice(0, 40000), code: (mainFile?.content || '').slice(0, 20000) } }).catch(() => { });
      toast('编译成功，已载入仿真', 'ok');
    } else {
      const errs = r.errors || [];
      logLine(`✗ 编译失败，${errs.length} 个错误`, 'err');
      renderErrors(errs);
      $('#hexPreview').textContent = '';
      state.evidence.compileOk = false;
      api('/api/attempts', { method: 'POST', body: { problemId: pid, kind: 'compile', ok: false, message: (errs[0]?.msg || 'compile failed').slice(0, 400), code: (mainFile?.content || '').slice(0, 20000) } }).catch(() => { });
    }
  } catch (e) {
    logLine('✗ ' + e.message, 'err');
    $('#compileResult').innerHTML = `<div class="diag-item err">${esc(e.message)}</div>
      <p class="small muted" style="margin-top:8px">若提示 SDCC 不可用，请用 <code>bash tools/check_env.sh</code> 自检工具链；平台会自动降级到内置汇编通路（需以 <code>__asm</code> 块编写）。</p>`;
  } finally {
    btn.classList.remove('busy');
    renderTree();
  }
}

function renderErrors(errs) {
  lastErrors = errs;
  const box = $('#compileResult');
  if (!errs.length) { box.innerHTML = '<div class="diag-item warn">编译失败但未返回具体错误，请查看下方控制台输出。</div>'; return; }
  box.innerHTML = errs.map(e => `
    <div class="diag-item err" data-line="${e.line || 1}" style="cursor:pointer">
      <b>${e.file ? esc(e.file) + ' · ' : ''}第 ${e.line || '?'} 行 · ${esc(e.kind || 'error')}</b>
      ${esc(e.msg || '')}
    </div>`).join('') + '<p class="small muted" style="margin-top:6px">点击错误可跳转到对应行。</p>';
}

function scrollToLine(ln) {
  const info = cm.getLineHandle(Math.max(0, ln - 1));
  if (info) cm.scrollIntoView({ line: ln - 1, ch: 0 }, 120);
}

/* ================================================================ HEX 文件 */
async function onHexFile(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  const text = await f.text();
  if (!text.trim().startsWith(':')) return toast('不是有效的 Intel HEX 文件（应以 ":" 开头）', 'err');
  state.hex = text;
  state.hexMeta = { size: text.length, via: 'upload', file: f.name };
  state.evidence.compileOk = true;
  state.evidence.compileAt = Date.now();
  $('#hexPreview').textContent = text.split('\n').slice(0, 40).join('\n');
  clearLog();
  logLine(`✓ 已载入 HEX 文件：${f.name}（${text.split('\n').length} 行）`, 'ok');
  bus.emit('hex-ready', { hex: text, problemId: openedProblem?.id, external: true });
  toast('HEX 已载入仿真器', 'ok');
  renderTree();
  e.target.value = '';
}

function downloadHex() {
  if (!state.hex) return toast('还没有可下载的 HEX，请先编译', 'warn');
  const name = hexName();
  const blob = new Blob([state.hex], { type: 'text/plain' });
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已下载 ' + name, 'ok');
}

/* 供其它视图读取工程内容（报告、提交） */
export function currentProject() { return PROJ; }
