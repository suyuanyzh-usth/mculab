/*
 * view-ide.js — 代码 IDE 视图
 * CodeMirror 编辑器 + 项目导航树 + SDCC 在线编译 + .hex 预览/下载/装载。
 *
 * 交互约定（与 Keil µVision 的使用习惯对齐）：
 *   · 从导航栏直接进来时编辑器是**空白**的，不发实验一的程序；
 *   · 从右上角「选择实验项目…」或题目页「载入起始代码」进来，才载入起始代码；
 *   · 左侧导航树显示"项目 → 源文件 / 头文件 / 函数 / 产物"的层级关系，
 *     点函数可跳转到定义行，点产物可看 HEX 预览；
 *   · 右上「对应原理图」把当前实验带到原理图视图（该入口即用户要求的"从 IDE 跳原理图"）。
 */
import { $, $$, el, api, state, toast, bus, esc, setView } from './core.js';

let cm = null;
let lastErrors = [];
/** 当前 IDE 里打开的实验（与 state.problem 解耦：题目页可能选中了别的题） */
let openedProblem = null;
/** 导航树里被点亮的行（'fn:12' / 'file:main' 之类，仅用于高亮） */
let treeActive = '';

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
  // 空白起步：没有实验就没有代码
  cm.setValue('');
  showEmpty(true);

  cm.on('change', () => {
    state.dirty = true;
    schedulePersist();
    // 代码一改，导航树里的函数行号就变了，跟着重排
    renderTree();
  });

  $('#btnCompile').addEventListener('click', doCompile);
  $('#btnDownloadHex').addEventListener('click', downloadHex);
  $('#btnNewFromStarter').addEventListener('click', () => {
    if (!openedProblem) return toast('请先在右上角「选择实验项目…」里选一个实验', 'warn');
    if (state.dirty && !confirm('当前代码未保存，确定用起始代码覆盖？')) return;
    applyCode(openedProblem.starter || '', openedProblem.id + '.c', openedProblem);
  });
  $('#btnLoadHexFile').addEventListener('click', () => $('#hexFileInput').click());
  $('#hexFileInput').addEventListener('change', onHexFile);

  /* 右上角：选择实验项目 → 载入该实验的起始代码 */
  const psel = $('#ideProblemSelect');
  if (psel) {
    psel.addEventListener('change', (e) => {
      const id = e.target.value;
      if (!id) return;
      const p = state.problems.find(x => x.id === id);
      if (!p) return;
      if (state.dirty && !confirm('当前代码未保存，确定用「' + p.title + '」的起始代码覆盖？')) {
        e.target.value = openedProblem?.id || '';
        return;
      }
      state.problem = p;
      applyCode(p.starter || '', p.id + '.c', p);
      // 同一实验的草稿如果更完整，允许教师/学生选择"恢复草稿"
      offerDraft(p);
    });
  }

  /* 右上角：跳到该实验对应的原理图（用户明确要求的"从 IDE 进原理图"通道） */
  const btnToCircuit = $('#btnIdeToCircuit');
  if (btnToCircuit) btnToCircuit.addEventListener('click', () => {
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

  /* 导航树点击：文件 / 函数 / 产物 */
  const tree = $('#ideTreeBody');
  if (tree) tree.addEventListener('click', onTreeClick);

  bus.on('ide-load-code', ({ code, problemId, filename }) => {
    state.pendingProblem = problemId;
    const p = state.problems.find(x => x.id === problemId) || null;
    if (p) { openedProblem = p; state.problem = p; }
    applyCode(code, filename || 'main.c', p);
  });
  bus.on('compile-request', doCompile);
  // 题目列表异步到达后补一次下拉与导航树
  bus.on('view', (v) => { if (v === 'ide') { fillProblemSelect(); renderTree(); } });

  fillProblemSelect();
  renderTree();
}

export function show() {
  setTimeout(() => { if (cm) cm.refresh(); }, 20);
  fillProblemSelect();
  renderTree();
}

/* ================================================================ 实验项目下拉 */
function fillProblemSelect() {
  const sel = $('#ideProblemSelect');
  if (!sel) return;
  const list = state.problems || [];
  const sig = list.map(p => p.id).join(',');
  if (sel.dataset.sig === sig) { sel.value = openedProblem?.id || ''; return; }
  sel.dataset.sig = sig;
  sel.innerHTML = '<option value="">选择实验项目…</option>';
  for (const p of list) {
    sel.append(el('option', { value: p.id, text: (p.chapter ? p.chapter + ' · ' : '') + p.title }));
  }
  sel.value = openedProblem?.id || '';
}

/* ================================================================ 项目导航树 */
/**
 * 从源码里粗解析出"各级文件关系"。
 *
 * 平台是单编译单元（服务端只收一个 .c 交给 SDCC），所以树的结构是：
 *   项目 → 源文件 → 函数 / 宏 / 全局变量，另有 头文件 与 产物 两组。
 * 不做完整的 C 语法分析 —— 教学场景下学生代码只有几十行，正则足够稳；
 * 万一解析错了，最坏结果是跳转行号偏几行，不影响编译。
 */
function parseSource(code) {
  const lines = code.split('\n');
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
    // 顶层全局变量：形如 "unsigned char buf[8];" 结尾带分号、且不在函数里（粗判：花括号深度 0）
    if (/;$/.test(t) && !/[{}]/.test(t.slice(0, -1)) && depthAt(lines, i) === 0) {
      const g = t.match(/^[A-Za-z_][\w \t\*]*?\b([A-Za-z_]\w*)\s*(\[[^\]]*\])?\s*(=.*)?;$/);
      if (g && !kw.test(g[1])) globals.push({ name: g[1], line: i + 1, arr: !!g[2] });
    }
  });
  return { lines: lines.length, funcs, incs, macros, globals };
}
/** 第 n 行（0 基）处的花括号深度 */
function depthAt(lines, n) {
  let d = 0;
  for (let i = 0; i < n; i++) {
    for (const ch of lines[i].replace(/\/\/.*$/, '')) {
      if (ch === '{') d++;
      else if (ch === '}') d--;
    }
  }
  return d;
}

function treeNode(opt) {
  const {
    level = 1, icon = '', text = '', sub = '', key = '', open = true, count = ''
  } = opt;
  const row = el('div', {
    class: `tree-node lvl${level}${key && key === treeActive ? ' active' : ''}${open ? '' : ' closed'}`,
    dataset: { key }
  }, [
    el('span', { class: 'ico', text: icon }),
    el('span', { class: 'nm', text }),
    count ? el('span', { class: 'sub', text: count }) : null,
    sub ? el('span', { class: 'sub', text: sub }) : null
  ]);
  row.title = key ? '点击定位' : '';
  return row;
}

function renderTree() {
  const box = $('#ideTreeBody');
  if (!box) return;
  const code = cm ? cm.getValue() : '';
  const hint = $('#ideTreeHint');
  if (!openedProblem && !code.trim()) {
    box.innerHTML = '';
    box.append(el('div', { class: 'tree-empty', html: '还没有打开实验项目。<br>从右上角「选择实验项目…」载入，<br>或到「实验题目」里点「载入起始代码」。' }));
    if (hint) hint.textContent = '';
    return;
  }
  const info = parseSource(code);
  const pname = openedProblem ? openedProblem.title : '未命名项目';
  const fname = openedProblem ? openedProblem.id + '.c' : ($('#ideFileName').textContent || 'main.c');
  if (hint) hint.textContent = openedProblem ? openedProblem.chapter || '' : '';

  box.innerHTML = '';

  // 根：项目
  box.append(treeNode({ level: 1, icon: '▣', text: pname, count: `${info.lines} 行` }));

  // 源文件
  box.append(treeNode({ level: 2, icon: '≡', text: fname, sub: '当前编辑', key: 'file:src' }));
  // 头文件
  if (info.incs.length) {
    for (const inc of info.incs) {
      box.append(treeNode({
        level: 3, icon: inc.system ? '‹›' : '""', text: inc.name,
        sub: inc.system ? '工具链内置' : '本地', key: 'inc:' + inc.name
      }));
    }
  }
  // 函数
  if (info.funcs.length) {
    box.append(treeNode({ level: 2, icon: 'ƒ', text: '函数', count: String(info.funcs.length) }));
    for (const f of info.funcs) {
      box.append(treeNode({
        level: 3, icon: f.name === 'main' ? '★' : '·', text: f.name + '(' + shortArgs(f.args) + ')',
        sub: 'L' + f.line, key: 'fn:' + f.line
      }));
    }
  }
  // 宏
  if (info.macros.length) {
    box.append(treeNode({ level: 2, icon: '#', text: '宏定义', count: String(info.macros.length) }));
    for (const m of info.macros.slice(0, 20)) {
      box.append(treeNode({ level: 3, icon: '·', text: m.name, sub: 'L' + m.line, key: 'fn:' + m.line }));
    }
  }
  // 全局变量
  if (info.globals.length) {
    box.append(treeNode({ level: 2, icon: '▤', text: '全局变量', count: String(info.globals.length) }));
    for (const g of info.globals.slice(0, 20)) {
      box.append(treeNode({ level: 3, icon: '·', text: g.name + (g.arr ? '[]' : ''), sub: 'L' + g.line, key: 'fn:' + g.line }));
    }
  }
  // 产物
  box.append(treeNode({ level: 2, icon: '⛁', text: '输出产物', count: state.hex ? '1' : '0' }));
  box.append(treeNode({
    level: 3, icon: state.hex ? '●' : '○', text: (openedProblem ? openedProblem.id : 'main') + '.hex',
    sub: state.hex ? (state.hexMeta?.size || 0) + ' B' : '未编译', key: 'out:hex'
  }));
}
function shortArgs(a) {
  if (!a) return '';
  if (a === 'void') return '';
  return a.split(',').map(s => s.trim().split(/\s+/).pop()).join(', ');
}

function onTreeClick(e) {
  const node = e.target.closest('.tree-node');
  if (!node) return;
  const key = node.dataset.key || '';
  if (!key) return;
  if (key === 'file:src') { cm.focus(); treeActive = key; renderTree(); return; }
  if (key.startsWith('fn:')) {
    const ln = Number(key.slice(3));
    cm.focus();
    cm.setCursor({ line: ln - 1, ch: 0 });
    scrollToLine(ln);
    treeActive = key; renderTree();
    return;
  }
  if (key.startsWith('inc:')) {
    toast('「' + key.slice(4) + '」是 SDCC 工具链内置头文件，平台上不提供编辑；寄存器定义见实验指导书的附录。', 'warn', 5200);
    return;
  }
  if (key === 'out:hex') {
    if (!state.hex) return toast('还没有生成 HEX，先按 Ctrl+B 编译', 'warn');
    toast('HEX 已就绪，可在右侧「HEX 预览」里查看，或用「下载 .hex」保存。', 'ok');
    return;
  }
}

/* ================================================================ 空白态 / 载入 */
function showEmpty(empty) {
  const wrap = $('.ide-wrap');
  if (wrap) wrap.classList.toggle('empty', !!empty);
  const fn = $('#ideFileName');
  if (fn) fn.textContent = empty ? '未选择文件' : fn.textContent;
}

function applyCode(code, filename, problem) {
  state.code = code;
  state.dirty = false;
  cm.setValue(code || '');
  cm.clearHistory();
  treeActive = '';
  $('#ideFileName').textContent = filename || 'main.c';
  if (problem) { openedProblem = problem; state.pendingProblem = problem.id; }
  const sel = $('#ideProblemSelect');
  if (sel && openedProblem) sel.value = openedProblem.id;
  showEmpty(false);
  renderTree();
  persist();
  toast('已载入代码', 'ok');
}

/**
 * 切换实验时，如果本地存着该实验更完整的草稿，问一句是否恢复。
 * 直接覆盖会把学生上次写的东西冲掉，所以交给用户决定。
 */
function offerDraft(p) {
  let draft = '';
  try { draft = localStorage.getItem('mculab.code.' + p.id) || ''; } catch { }
  if (!draft.trim() || draft === (p.starter || '')) return;
  if (!confirm('本地存有「' + p.title + '」上次的草稿，要恢复吗？\n（取消则从起始代码重新开始）')) return;
  cm.setValue(draft);
  toast('已恢复上次草稿', 'ok');
}

let persistTimer = 0;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, 800);
}
function persist() {
  try {
    localStorage.setItem('mculab.lastCode', cm.getValue());
    const pid = openedProblem?.id || state.pendingProblem || state.problem?.id;
    if (pid) localStorage.setItem('mculab.code.' + pid, cm.getValue());
  } catch { }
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
  const code = cm.getValue();
  if (!code.trim()) return toast('代码为空', 'warn');
  state.code = code;
  const btn = $('#btnCompile');
  btn.classList.add('busy');
  clearLog();
  logLine('▶ 正在编译…', 'dim');
  const t0 = performance.now();
  const pid = openedProblem?.id || state.problem?.id || '';
  try {
    const r = await api('/api/compile', {
      method: 'POST',
      body: { code, name: (pid || 'main'), problemId: pid }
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
          <div class="k">编译通路</div><div class="v">${esc(r.via)}</div>
          <div class="k">耗时</div><div class="v">${ms} ms</div>
          <div class="k">警告</div><div class="v">${(r.warnings || []).length} 条</div>
        </div>
        <p class="small muted" style="margin:8px 0 0">已自动载入仿真器。切换到「仿真运行」即可观察现象。</p>`;

      // 自动装载到仿真内核
      bus.emit('hex-ready', { hex: r.hex, problemId: pid });
      // 记录练习
      api('/api/attempts', { method: 'POST', body: { problemId: pid, kind: 'compile', ok: true, hex: (r.hex || '').slice(0, 40000), code: code.slice(0, 20000) } }).catch(() => { });
      toast('编译成功，已载入仿真', 'ok');
    } else {
      const errs = r.errors || [];
      logLine(`✗ 编译失败，${errs.length} 个错误`, 'err');
      renderErrors(errs);
      $('#hexPreview').textContent = '';
      state.evidence.compileOk = false;
      api('/api/attempts', { method: 'POST', body: { problemId: pid, kind: 'compile', ok: false, message: (errs[0]?.msg || 'compile failed').slice(0, 400), code: code.slice(0, 20000) } }).catch(() => { });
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
      <b>第 ${e.line || '?'} 行 · ${esc(e.kind || 'error')}</b>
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
  $('#ideFileName').textContent = f.name;
  clearLog();
  logLine(`✓ 已载入 HEX 文件：${f.name}（${text.split('\n').length} 行）`, 'ok');
  bus.emit('hex-ready', { hex: text, problemId: openedProblem?.id, external: true });
  toast('HEX 已载入仿真器', 'ok');
  renderTree();
  e.target.value = '';
}

function downloadHex() {
  if (!state.hex) return toast('还没有可下载的 HEX，请先编译', 'warn');
  const name = (openedProblem?.id || 'main') + '.hex';
  const blob = new Blob([state.hex], { type: 'text/plain' });
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已下载 ' + name, 'ok');
}
