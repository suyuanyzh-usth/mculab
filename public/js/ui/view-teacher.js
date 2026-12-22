/*
 * view-teacher.js — 教师后台
 * 班级-学生批量导入、学情监测（练习次数/通过率/提问）、单生密码重置、
 * AI 学情分析、大模型与平台设置、学生提问处理。
 */
import { $, $$, el, api, state, toast, esc, md, modal, closeModal, confirmBox, promptBox } from './core.js';

let students = [], classes = [], stats = null, classFilter = '', stuKw = '';
// 学生名单分页：默认每页 20 人，避免一次性渲染上百行把页面撑爆
let page = 1;
const PAGE_SIZE = 20;
// 跨页选中集合（勾选状态必须在翻页后仍然保留）
let selected = new Set();
let tq = [];
/*
 * 「导入名单」视图的状态。与 students（已建账号）分开维护：
 * 名单里可能有一百多人还没注册，这些人根本不在 users 表里，
 * 用同一张表渲染会互相干扰（分页、勾选、批量删除都只对账号有意义）。
 */
let rosterRows = [], rosterSummary = null, rosterFilter = 'all', rosterKw = '', stuView = 'accounts';
// 是否已经替教师自动切过视图（只自动切一次，之后尊重他手动选的位置）
let autoSwitched = false;

export function init() {
  $('#btnRefreshStats').addEventListener('click', () => { loadStats(true); if (stuView === 'roster') loadRoster(); });
  $('#classFilter').addEventListener('change', () => { classFilter = $('#classFilter').value; page = 1; renderTable(); });
  const ss = $('#studentSearch');
  if (ss) ss.addEventListener('input', () => { stuKw = ss.value.trim().toLowerCase(); page = 1; renderTable(); });

  /* 两个视图切换：已注册账号 / 导入名单 */
  $$('[data-sview]').forEach(b => b.addEventListener('click', () => {
    // 班级筛选只对账号视图有意义，名单视图用自己的搜索框
    if (b.dataset.sview === 'roster') { loadRoster(); switchStuView('roster'); }
    else switchStuView('accounts');
  }));
  $$('[data-rfilter]').forEach(b => b.addEventListener('click', () => {
    rosterFilter = b.dataset.rfilter;
    $$('[data-rfilter]').forEach(x => x.classList.toggle('active', x === b));
    renderRoster();
  }));
  const rs = $('#rosterSearch');
  if (rs) rs.addEventListener('input', () => { rosterKw = rs.value.trim().toLowerCase(); renderRoster(); });
  const rt = $('#rosterTable');
  if (rt) rt.addEventListener('click', onRosterClick);
  const pager = $('#studentPager');
  if (pager) pager.addEventListener('click', (e) => {
    const b = e.target.closest('[data-page]');
    if (!b) return;
    const to = b.dataset.page;
    const rows = filteredStudents();
    const max = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    page = to === 'prev' ? Math.max(1, page - 1) : Math.min(max, page + 1);
    renderTable();
  });
  const impFile = $('#importFile');
  if (impFile) impFile.addEventListener('change', onImportFiles);
  $('#btnExportCsv').addEventListener('click', exportCsv);
  $('#btnDeleteSelected').addEventListener('click', deleteSelectedStudents);
  $('#studentTable').addEventListener('change', (e) => {
    if (e.target.id === 'chkAllStudents') {
      // 全选作用于"当前筛选下的全部学生"，不只是本页——否则 80 人要翻 4 页才能选完
      const rows = filteredStudents();
      if (e.target.checked) rows.forEach(x => selected.add(x.id));
      else rows.forEach(x => selected.delete(x.id));
      renderTable();
      return;
    }
    const cb = e.target.closest('input[data-sel]');
    if (cb) {
      const id = Number(cb.dataset.sel);
      cb.checked ? selected.add(id) : selected.delete(id);
      updatePagerSel();
    }
  });
  $('#btnAnalyzeClass').addEventListener('click', analyze);
  const be = $('#btnRefreshErrors'); if (be) be.addEventListener('click', () => loadErrors(true));
  // AI 知识库
  const bk = $('#btnKbPaste'); if (bk) bk.addEventListener('click', pasteKbDoc);
  const kf = $('#kbFile'); if (kf) kf.addEventListener('change', uploadKbFiles);
  const kd = $('#kbDocs'); if (kd) kd.addEventListener('click', (e) => {
    const d = e.target.closest('[data-kbdel]');
    if (d) deleteKbDoc(Number(d.dataset.kbdel));
  });
  const bw = $('#btnSaveWebSearch'); if (bw) bw.addEventListener('click', saveWebSearch);
  $('#btnImport').addEventListener('click', doImport);
  const bindBtn = (id, fn) => { const b = $(id); if (b) b.addEventListener('click', fn); };
  bindBtn('#btnPubAll', () => publishProblems(null, true));
  bindBtn('#btnUnpubAll', () => publishProblems(null, false));
  bindBtn('#btnPubSelected', () => publishProblems(selectedProblems(), true));
  bindBtn('#btnUnpubSelected', () => publishProblems(selectedProblems(), false));
  bindBtn('#btnRefreshAiUsage', loadAiUsage);
  const aiPer = $('#aiUsagePeriod');
  if (aiPer) aiPer.addEventListener('change', () => {
    const row = $('#aiUsageRangeRow'); if (row) row.classList.toggle('hidden', aiPer.value !== 'range');
    loadAiUsage();
  });
  bindBtn('#aiUsageFrom', loadAiUsage);
  bindBtn('#aiUsageTo', loadAiUsage);
  const pal = $('#problemAdminList');
  if (pal) pal.addEventListener('change', (e) => {
    if (e.target.id === 'chkAllProblems') {
      const on = e.target.checked;
      pal.querySelectorAll('input[data-pid]').forEach(x => { x.checked = on; });
      renderProblemAdminSelection();
      return;
    }
    if (e.target.matches('input[data-pid]')) renderProblemAdminSelection();
  });
  $('#btnSaveLLM').addEventListener('click', saveLLM);
  const preset = $('#llmPreset');
  if (preset) preset.addEventListener('change', () => applyLlmPreset(preset.value));
  $('#btnTestLLM').addEventListener('click', testLLM);
  $('#btnSavePlatform').addEventListener('click', savePlatform);
  const bc = $('#btnCopyInvite'); if (bc) bc.addEventListener('click', copyInvite);
  const br = $('#btnRegenInvite'); if (br) br.addEventListener('click', regenInvite);
  $('#btnRefreshTeacherQA').addEventListener('click', loadTeacherQA);
  $('#teacherQuestionList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qid]');
    if (b) answerQuestion(Number(b.dataset.qid));
  });
  $('#studentTable').addEventListener('click', onTableClick);
}

/**
 * 教师后台的模块导航。
 *
 * 以前十来个面板从上往下排，找"批量导入"要滚三屏。这里自动扫描顶层 .panel，
 * 按标题生成一条吸顶导航；滚动时高亮当前所在模块。
 */
function buildPanelNav() {
  const view = $('#view-teacher');
  if (!view) return;
  /*
   * 按 .panel-head 扫描，而不是只看顶层 .panel：
   * 教师后台里"班级与学情 / AI 知识库 / 联网搜索 / 高频错误 / 学情分析"是同一个
   * 大面板里的五段，只扫顶层就只剩两三个导航项（真实反馈过）。
   */
  const heads = [...view.querySelectorAll('.panel-head')]
    .filter(h => (h.querySelector('h2')?.innerText || '').trim());
  if (!heads.length) return;

  let bar = view.querySelector('.teach-nav');
  if (!bar) {
    bar = el('nav', { class: 'teach-nav' });
    view.prepend(bar);
  }
  bar.innerHTML = '';
  const N = heads.length;
  heads.forEach((h, i) => {
    const title = h.querySelector('h2').innerText.trim();
    if (!h.id) h.id = 'thead-' + i;
    // 彩虹配色：每个模块一个色相，靠 CSS 变量传递
    const hue = Math.round((360 / N) * i);
    const b = el('button', { class: 'teach-nav-btn', dataset: { target: h.id }, text: title });
    b.style.setProperty('--h', hue);
    b.addEventListener('click', () => {
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      [...bar.children].forEach(x => x.classList.toggle('active', x === b));
    });
    bar.append(b);
  });

  if (bar._hooked) return;
  bar._hooked = true;
  view.addEventListener('scroll', () => {
    const top = view.getBoundingClientRect().top + 70;
    let cur = null;
    for (const h of heads) if (h.getBoundingClientRect().top <= top) cur = h;
    [...bar.children].forEach(b => b.classList.toggle('active', !!cur && b.dataset.target === cur.id));
  }, { passive: true });
}

export async function show() {
  buildPanelNav();
  await Promise.all([loadStudents(), loadStats(), loadSettings(), loadTeacherQA(), loadProblemAdmin(), loadAiUsage()]);
  // 名单一起拉：默认停"已注册账号"，但教师切过去时不能再等一次网络
  await loadRoster();
  /*
   * 如果名单里一个人都还没注册，说明教师刚导完名单、最想确认"人进来了没有"，
   * 这时直接把视图切到「导入名单」，省掉"我导的人在哪儿"的困惑。
   * 有已注册的人之后不再自动切，免得每次进来都打乱教师的工作位置。
   */
  if (!autoSwitched && rosterSummary && rosterSummary.pending > 0 && rosterSummary.registered === 0) {
    autoSwitched = true;
    switchStuView('roster');
  }
}

/** 切换「已注册账号 / 导入名单」两个视图（按钮点击与自动切换共用） */
function switchStuView(view) {
  stuView = view;
  $$('[data-sview]').forEach(x => x.classList.toggle('active', x.dataset.sview === view));
  $('#accWrap')?.classList.toggle('hidden', view !== 'accounts');
  $('#rosterWrap')?.classList.toggle('hidden', view !== 'roster');
  if (view === 'roster') renderRoster(); else renderTable();
}

/* ================================================================ 数据 */
async function loadStudents() {
  try {
    const r = await api('/api/teacher/students');
    students = r.students || []; classes = r.classes || [];
    renderClassFilter(); renderTable();
  } catch (e) { toast('学生名单加载失败：' + e.message, 'err'); }
}

async function loadStats(announce = false) {
  try {
    stats = await api('/api/teacher/stats');
    renderCards();
    renderTable();
    if (announce) toast('已刷新', 'ok');
  } catch (e) { toast('统计加载失败：' + e.message, 'err'); }
}

/* ================================================================ 实验管理
 * 教师后台的"实验管理"：一眼看到哪些实验对学生可见，并可批量发布/取消。
 * 与题目详情里那个单个"对学生发布"勾选框是同一份数据（problems.published）。
 */
let adminProblems = [];

async function loadProblemAdmin() {
  const box = $('#problemAdminList');
  if (!box) return;
  try {
    const r = await api('/api/teacher/problems');
    adminProblems = r.problems || [];
    renderProblemAdmin();
  } catch (e) {
    box.innerHTML = `<p class="muted small">实验列表加载失败：${esc(e.message)}</p>`;
  }
}

/** 1~99 转中文数字（实验序号前缀用） */
function cnNum(n) {
  const d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return d[n];
  if (n < 20) return '十' + (n % 10 ? d[n % 10] : '');
  return d[Math.floor(n / 10)] + '十' + (n % 10 ? d[n % 10] : '');
}
/** 剥离标题里写死的"实验X "旧前缀，改由当前列表位置动态生成，增删实验后自动重排 */
function displayExpTitle(title, idx) {
  const clean = String(title || '').replace(/^实验[一二三四五六七八九十百\d]+\s*/, '');
  return `实验${cnNum(idx)} ${clean}`;
}

function renderProblemAdmin() {
  const box = $('#problemAdminList');
  if (!box) return;
  if (!adminProblems.length) { box.innerHTML = '<p class="muted small">题库为空。</p>'; return; }
  const pub = adminProblems.filter(p => p.published).length;
  box.innerHTML = `
    <div class="row wrap" style="gap:10px;margin-bottom:6px">
      <span class="small muted">共 <b>${adminProblems.length}</b> 个实验 · 已发布 <b style="color:var(--ok)">${pub}</b> · 未发布 <b style="color:var(--warn)">${adminProblems.length - pub}</b></span>
      <span class="small muted" data-role="selCount">已选 0 项</span>
    </div>
    <table class="data-table">
      <thead><tr>
        <th style="width:28px"><input type="checkbox" id="chkAllProblems" title="全选/全不选"></th>
        <th>实验</th><th>章节</th><th>难度</th><th>状态</th><th>最近修改</th><th style="width:56px">操作</th>
      </tr></thead>
      <tbody>${adminProblems.map((p, i) => `
        <tr>
          <td><input type="checkbox" data-pid="${esc(p.id)}"></td>
          <td>${esc(displayExpTitle(p.title, i + 1))}${p.edited ? ' <span class="tag basic" title="教师改过预设">已修改</span>' : ''}</td>
          <td class="small">${esc(p.chapter || '')}</td>
          <td class="small">${esc(p.difficulty || '')}</td>
          <td class="small">${p.published ? '<span class="tag basic">已发布</span>' : '<span class="tag warn">未发布</span>'}</td>
          <td class="small">${esc(p.updatedAt || '—')}</td>
          <td>${p.deletable ? `<button class="btn sm ghost" data-delpid="${esc(p.id)}" title="删除这个误添加的实验及其全部记录">删除</button>` : '<span class="small muted" title="内置实验不能删除，只能取消发布">—</span>'}</td>
        </tr>`).join('')}</tbody>
    </table>`;
  renderProblemAdminSelection();
  box.onclick = async (e) => {
    const btn = e.target.closest('button[data-delpid]');
    if (!btn) return;
    const id = btn.dataset.delpid;
    const p = adminProblems.find(x => x.id === id);
    const ok = await confirmBox('删除实验',
      `确定删除「${p?.title || id}」吗？\n\n该实验及其任务、提交记录、报告、提问、作品都会被永久删除，无法恢复。内置实验不受影响、也不能这样删除。`,
      '永久删除');
    if (!ok) return;
    try {
      const r = await api('/api/teacher/problems/delete', { method: 'POST', body: { ids: [id] } });
      toast(`已删除 ${r.removed} 个实验及其关联记录`, 'ok');
      await loadProblemAdmin();
      // 同步全局题目列表，界面其它处不再引用已删除的题
      state.problems = (state.problems || []).filter(x => x.id !== id);
    } catch (err) { toast('删除失败：' + err.message, 'err'); }
  };
}

/** 已勾选的实验 id */
function selectedProblems() {
  const box = $('#problemAdminList');
  if (!box) return [];
  return [...box.querySelectorAll('input[data-pid]')].filter(x => x.checked).map(x => x.dataset.pid);
}

function renderProblemAdminSelection() {
  const box = $('#problemAdminList');
  const el2 = box && box.querySelector('[data-role="selCount"]');
  if (el2) el2.textContent = `已选 ${selectedProblems().length} 项`;
}

/** ids 为 null 表示"全部" */
async function publishProblems(ids, published) {
  const list = ids === null ? adminProblems.map(p => p.id) : ids;
  if (!list.length) return toast('先勾选要操作的实验', 'warn');
  const verb = published ? '发布' : '取消发布';
  const ok = await confirmBox(`${verb}实验`,
    published
      ? `将把 ${list.length} 个实验设为"对学生可见"。确定吗？`
      : `将把 ${list.length} 个实验设为"不对学生可见"，学生端会立刻看不到它们（已有提交记录保留）。确定吗？`,
    verb);
  if (!ok) return;
  try {
    const r = await api('/api/teacher/problems/publish', { method: 'POST', body: { ids: list, published } });
    toast(`${verb}完成：${r.updated} 个`, 'ok');
    // 同步内存里的题目列表，学生端下次刷新即可见
    for (const p of state.problems || []) if (list.includes(p.id)) p.published = published;
    await loadProblemAdmin();
  } catch (e) {
    toast(e.message, 'err');
  }
}

/* ================================================================ 导入名单视图
 * 与"已注册账号"表的分工：
 *   · 账号表（students）只含已建账号的人，用于改密/停用/删除/看学情；
 *   · 名单表（roster）是教师导入的原始名单，含尚未注册的人，
 *     用来回答"我导进去的人在哪、谁还没注册"。
 */
async function loadRoster() {
  try {
    const r = await api('/api/teacher/roster');
    rosterRows = r.rows || [];
    rosterSummary = r.summary || null;
    renderRoster();
  } catch (e) {
    const box = $('#rosterTable');
    if (box) box.innerHTML = `<tbody><tr><td class="empty">名单加载失败：${esc(e.message)}</td></tr></tbody>`;
  }
}

function renderRoster() {
  const tb = $('#rosterTable');
  const sum = $('#rosterSummary');
  if (!tb) return;
  const s = rosterSummary || { total: 0, registered: 0, pending: 0, extraAccounts: 0 };
  if (sum) {
    sum.innerHTML = s.total
      ? `名单共 <b>${s.total}</b> 人 · 已注册 <b style="color:var(--ok)">${s.registered}</b> · 未注册 <b style="color:var(--warn)">${s.pending}</b>`
        + (s.extraAccounts ? `　·　另有 ${s.extraAccounts} 个账号不在名单内` : '')
      : '名单还是空的：请在下方「批量导入学生」里粘贴名单并导入。';
  }
  const kw = rosterKw;
  const view = rosterRows.filter(r => {
    if (rosterFilter === 'pending' && r.registered) return false;
    if (rosterFilter === 'registered' && !r.registered) return false;
    if (!kw) return true;
    return `${r.name} ${r.studentNo} ${r.className} ${r.username}`.toLowerCase().includes(kw);
  });
  if (!rosterRows.length) {
    tb.innerHTML = '<tbody><tr><td class="empty">还没有导入名单。导入后这里会逐条列出，并标出谁已注册、谁还没注册。</td></tr></tbody>';
    return;
  }
  if (!view.length) {
    tb.innerHTML = `<tbody><tr><td class="empty">没有符合条件的记录（当前筛选：${rosterFilter === 'all' ? '全部' : rosterFilter === 'pending' ? '未注册' : '已注册'}${kw ? '，搜索：' + esc(kw) : ''}）。</td></tr></tbody>`;
    return;
  }
  tb.innerHTML = `<thead><tr>
      <th>班级</th><th>姓名</th><th>学号</th><th>状态</th><th>登录账号</th><th>最后登录</th><th>操作</th>
    </tr></thead><tbody>${view.map(r => `
      <tr>
        <td>${esc(r.className || '')}</td>
        <td>${esc(r.name || '')}</td>
        <td>${esc(r.studentNo || '—')}</td>
        <td>${r.registered
      ? `<span class="tag basic">已注册</span>${r.active ? '' : ' <span class="tag">已停用</span>'}${r.studentNoMismatch ? ' <span class="tag" title="学生注册时填的学号与名单不同">学号不一致</span>' : ''}`
      : '<span class="tag">未注册</span>'}</td>
        <td class="small">${r.registered ? esc(r.username) : '<span class="muted">—</span>'}</td>
        <td class="small">${r.lastLogin ? fmtShort(r.lastLogin) : '<span class="muted">—</span>'}</td>
        <td class="small">
          ${r.registered
      ? `<button class="btn sm" data-ruser="${r.userId}">看学情</button>`
      : '<span class="muted">等待学生自行注册</span>'}
          <button class="btn sm" data-rdel="1" data-cls="${esc(r.className || '')}" data-name="${esc(r.name || '')}" data-no="${esc(r.studentNo || '')}" title="从名单里移除这一条（不影响已注册账号）">移除</button>
        </td>
      </tr>`).join('')}</tbody>`;
}

async function onRosterClick(e) {
  const view = e.target.closest('[data-ruser]');
  if (view) { showStudentActivity(Number(view.dataset.ruser)); return; }
  const del = e.target.closest('[data-rdel]');
  if (!del) return;
  const name = del.dataset.name, cls = del.dataset.cls, no = del.dataset.no;
  const ok = await confirmBox('从名单中移除',
    `确定把 ${cls ? cls + ' ' : ''}${name || no} 从导入名单里移除吗？\n\n只删名单快照，已注册的账号与学习记录不受影响。`);
  if (!ok) return;
  try {
    await api('/api/teacher/roster/delete', { method: 'POST', body: { className: cls, name, studentNo: no } });
    toast('已从名单中移除', 'ok');
    await loadRoster();
  } catch (err) { toast(err.message, 'err'); }
}

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    const l = s.llm || {};
    $('#llmEnabled').checked = !!l.enabled;
    $('#llmBaseUrl').value = l.baseUrl || '';
    $('#llmModel').value = l.model || '';
    $('#llmSystemExtra').value = l.systemExtra || '';
    $('#llmApiKey').value = '';
    $('#llmApiKey').placeholder = l.hasKey ? '已配置（留空表示不修改）' : '未配置，请填入 API 密钥';
    // 注意：接口返回的是 { llm, platform } 嵌套结构。
    // 早期这里写的是 s.requireRoster（永远 undefined），
    // 导致勾选框始终显示"未勾选"，教师一保存就把名单校验关掉了。
    loadInvite();
    loadErrors(false);
    loadKbDocs();
    loadWebSearchCfg();

    const pf = s.platform || {};
    $('#chkRequireRoster').checked = pf.requireRoster !== false;
    $('#chkAllowRegister').checked = pf.allowSelfRegister !== false;
    const selMatch = $('#selRosterMatch');
    if (selMatch) selMatch.value = pf.rosterMatch || 'auto';
    const chkRe = $('#chkAllowResubmit');
    if (chkRe) chkRe.checked = pf.allowResubmit !== false;
    const inpMax = $('#inputMaxResubmit');
    if (inpMax) inpMax.value = String(pf.maxResubmit || 0);
    renderRosterHint(pf);
    $('#siteNameInput').value = pf.siteName || '';
    $('#announceInput').value = pf.announce || '';
  } catch (e) { toast('设置加载失败：' + e.message, 'err'); }
}

/**
 * 把"自动"解析成实际生效的匹配项，并说明名单现状。
 * 教师看到的应该是"现在到底按什么核对"，而不是一个含义模糊的 auto。
 */
function renderRosterHint(pf) {
  const box = $('#rosterMatchHint');
  if (!box) return;
  const eff = pf.rosterMatchEffective || 'no_cls';
  const label = { no_cls: '学号 + 班级', cls_name: '班级 + 姓名', all: '学号 + 班级 + 姓名', never: '不校验' }[eff] || eff;
  const autoNote = (pf.rosterMatch === 'auto' || !pf.rosterMatch)
    ? `当前「自动」实际按 <b>${label}</b> 生效${pf.rosterHasStudentNo ? '（名单全员带学号）' : `（名单里有 ${pf.rosterMissingStudentNo || 0} 人没有学号）`}。`
    : '';
  const count = pf.rosterCount != null ? `已导入名单 <b>${pf.rosterCount}</b> 条。` : '';
  box.innerHTML = `
    ${autoNote}${count}<br>
    两个勾选框都打开：只有名单内学生能注册（推荐）。<br>
    关闭「名单匹配」：任何学生都能注册（学号可留空），适合公开课/试听。<br>
    关闭「允许自助注册」：注册入口失效，学生只能用教师下发的账号密码登录。`;
}

async function loadTeacherQA() {
  try {
    const r = await api('/api/teacher/questions');
    tq = r.questions || [];
    const box = $('#teacherQuestionList');
    if (!tq.length) { box.innerHTML = '<div class="empty">暂无学生提问</div>'; return; }
    box.innerHTML = tq.slice(0, 60).map(q => `
      <div class="qa-item" data-qid="${q.id}">
        <div class="qt">${esc(q.title)}</div>
        <div class="qm">
          <span class="tag ${q.status === 'answered' ? 'basic' : 'mid'}">${q.status === 'answered' ? '已答复' : '待答复'}</span>
          <span>${esc(q.uname || '')} ${esc(q.student_no || '')}</span>
          <span>${q.answers || 0} 条</span>
        </div>
      </div>`).join('');
  } catch (e) { /* 忽略 */ }
}

/* ================================================================ 渲染 */
function renderClassFilter() {
  const sel = $('#classFilter');
  sel.innerHTML = '<option value="">全部班级</option>';
  for (const c of classes) sel.append(el('option', { value: c.class_name, text: `${c.class_name}（${c.n}）` }));
  sel.value = classFilter;
}

function renderCards() {
  const box = $('#statsCards');
  if (!stats) { box.innerHTML = ''; return; }
  const st = stats.students || [];
  const totalAttempts = st.reduce((a, b) => a + (b.attempts || 0), 0);
  const active = st.filter(s => s.attempts > 0).length;
  const solvedAll = st.filter(s => (s.solved || 0) >= 10).length;
  const qs = st.reduce((a, b) => a + (b.questions || 0), 0);
  const cards = [
    ['学生总数', st.length],
    ['已练习', active],
    ['练习总次数', totalAttempts],
    ['完成 ≥10 个实验', solvedAll],
    ['学生提问', qs]
  ];
  box.innerHTML = cards.map(([l, v]) => `<div class="stat-card"><div class="sv">${v}</div><div class="sl">${l}</div></div>`).join('')
    + `<div class="stat-card"><div class="sv">${stats.problems?.[0]?.problem_id ? esc(shortTitle(stats.problems[0].problem_id)) : '—'}</div><div class="sl">最常练习的实验</div></div>`;
}

function shortTitle(pid) {
  const p = state.problems.find(x => x.id === pid);
  return p ? p.title.replace(/^实验[一二三四五六七八九十]+ /, '') : pid;
}

/** 当前筛选（班级 + 搜索词）命中的学生，工具栏/全选/分页都按它算 */
function filteredStudents() {
  const kw = stuKw;
  return students.filter(s => {
    if (classFilter && s.class_name !== classFilter) return false;
    if (!kw) return true;
    return `${s.student_no || ''} ${s.name || ''} ${s.username || ''} ${s.class_name || ''}`.toLowerCase().includes(kw);
  });
}

function renderTable() {
  const tb = $('#studentTable');
  const rows = filteredStudents();
  const stMap = new Map((stats?.students || []).map(s => [s.id, s]));

  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (page > totalPages) page = totalPages;
  const start = (page - 1) * PAGE_SIZE;
  const view = rows.slice(start, start + PAGE_SIZE);
  tb.innerHTML = `
    <thead><tr>
      <th style="width:26px"><input type="checkbox" id="chkAllStudents" title="全选（当前筛选下全部学生）" ${rows.length && rows.every(x => selected.has(x.id)) ? 'checked' : ''}></th>
      <th>学号</th><th>姓名</th><th>班级</th>
      <th style="text-align:right">练习</th><th style="text-align:right">通过</th>
      <th style="width:110px">完成实验</th><th style="text-align:right">提问</th>
      <th>最近活动</th><th>状态</th><th>操作</th>
    </tr></thead>
    <tbody>${view.map(s => {
      const x = stMap.get(s.id) || {};
      const solved = x.solved || 0;
      const pct = Math.min(100, Math.round(solved / 15 * 100));
      return `<tr>
        <td><input type="checkbox" data-sel="${s.id}" ${selected.has(s.id) ? 'checked' : ''}></td>
        <td>${esc(s.student_no || s.username)}</td>
        <td>${esc(s.name || '')}</td>
        <td>${esc(s.class_name || '')}</td>
        <td class="num">${x.attempts || 0}</td>
        <td class="num">${x.ok_count || 0}</td>
        <td><div class="bar" title="${solved}/15"><i style="width:${pct}%"></i></div><span class="small muted">${solved}/15</span></td>
        <td class="num">${x.questions || 0}</td>
        <td class="small">${x.last_attempt ? fmtShort(x.last_attempt) : (s.last_login ? fmtShort(s.last_login) : '—')}</td>
        <td>${s.active ? '<span class="tag basic">正常</span>' : '<span class="tag">停用</span>'}</td>
        <td>
          <button class="btn sm" data-act="detail" data-id="${s.id}">详情</button>
          <button class="btn sm" data-act="pwd" data-id="${s.id}">改密</button>
          <button class="btn sm" data-act="toggle" data-id="${s.id}">${s.active ? '停用' : '启用'}</button>
          <button class="btn danger sm" data-act="del" data-id="${s.id}" title="从名单中彻底删除该学生及其全部记录">删除</button>
        </td>
      </tr>`;
    }).join('')}</tbody>`;
  if (!rows.length) tb.innerHTML = '<tbody><tr><td colspan="11" class="empty">还没有学生。请在下方「批量导入学生」中导入名单。</td></tr></tbody>';
  renderPager(rows.length, totalPages, start, view.length);
}

function updatePagerSel() { renderPager(
  students.filter(x => !classFilter || x.class_name === classFilter).length,
  Math.max(1, Math.ceil(students.filter(x => !classFilter || x.class_name === classFilter).length / PAGE_SIZE)),
  (page - 1) * PAGE_SIZE,
  Math.min(PAGE_SIZE, students.filter(x => !classFilter || x.class_name === classFilter).length - (page - 1) * PAGE_SIZE)
); }

function renderPager(total, totalPages, start, shown) {
  const box = $('#studentPager');
  if (!box) return;
  if (!total) { box.innerHTML = ''; return; }
  box.innerHTML = `
    <span class="small muted">
      共 ${total} 人${classFilter ? '（' + esc(classFilter) + '）' : ''}，第 ${page} / ${totalPages} 页
      ${shown ? `，本页显示第 ${start + 1}–${start + shown} 人` : ''}
      ${selected.size ? `　<b>已选 ${selected.size} 人</b>` : ''}
    </span>
    <button class="btn sm" data-page="prev" ${page <= 1 ? 'disabled' : ''}>上一页</button>
    <button class="btn sm" data-page="next" ${page >= totalPages ? 'disabled' : ''}>下一页</button>`;
}

function fmtShort(t) {
  if (!t) return '—';
  const d = new Date(String(t).replace(' ', 'T'));
  return isNaN(d) ? String(t) : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/* ================================================================ 操作 */
async function onTableClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const stu = students.find(s => s.id === id);
  if (!stu) return;
  if (btn.dataset.act === 'detail') { showStudentActivity(Number(btn.dataset.id)); return; }
  if (btn.dataset.act === 'pwd') {
    const r = await promptBox('重置学生密码', [
      { name: 'pwd', label: `${stu.name || stu.username} 的新密码`, value: '123456' }
    ]);
    if (!r || !r.pwd) return;
    try {
      await api(`/api/teacher/students/${id}/password`, { method: 'POST', body: { password: r.pwd, mustChange: true } });
      toast('密码已重置（该生下次登录需修改）', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }
  if (btn.dataset.act === 'toggle') {
    try {
      await api(`/api/teacher/students/${id}/toggle`, { method: 'POST', body: { active: !stu.active } });
      await loadStudents();
      try { await loadRoster(); } catch { /* 名单视图刷新失败不影响启停 */ }
      toast(stu.active ? '已停用' : '已启用', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  }
  if (btn.dataset.act === 'del') {
    /*
     * 删除是不可撤销的：按钮在表格里紧挨着"停用"，很容易点错，
     * 所以确认框里把姓名、学号、班级全都写出来，并要求用户看清对象。
     */
    const who = `${stu.name || stu.username}（${stu.student_no || stu.username}${stu.class_name ? ' · ' + stu.class_name : ''}）`;
    const ok = await confirmBox(
      '删除学生',
      `确定要删除 ${who} 吗？\n\n该学生的提交记录、实验过程、成绩与本平台账号都会一并删除，无法恢复。\n如果只是想暂时禁止登录，请改用「停用」。`,
      '彻底删除'
    );
    if (!ok) return;
    btn.classList.add('busy');
    try {
      const r = await api('/api/teacher/students/delete', { method: 'POST', body: { ids: [id] } });
      if (!r.deleted) {
        const why = (r.skipped && r.skipped[0]) || {};
        toast(why.reason === 'notStudent' ? '该账号不是学生，不能从这里删除' : '删除失败：目标不存在', 'err');
        return;
      }
      // 其他选项卡（成绩册、任务、统计）都据此重新拉数据，保证处处都找不到该生
      await loadStudents();
      try { await loadStats(); } catch { /* 统计刷新失败不影响主流程 */ }
      try { await loadRoster(); } catch { /* 名单视图刷新失败不影响删除结果 */ }
      toast(`已删除 ${stu.name || stu.username}`, 'ok');
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    } finally {
      btn.classList.remove('busy');
    }
  }
}

async function doImport() {
  const text = $('#importText').value;
  if (!text.trim()) return toast('请先粘贴名单', 'warn');
  const btn = $('#btnImport');
  btn.classList.add('busy');
  try {
    const r = await api('/api/teacher/students/import', {
      method: 'POST',
      body: {
        text,
        defaultPassword: $('#importDefaultPwd').value || '123456',
        resetExisting: $('#chkResetExisting').checked
      }
    });
    const x = r.result;
    const modeLabel = { no_cls: '学号 + 班级', cls_name: '班级 + 姓名', all: '学号 + 班级 + 姓名', never: '不校验' }[r.rosterMatch] || r.rosterMatch;
    /*
     * 名单里没有学号时（教务直接导出的班级名单很常见），是无法预建账号的，
     * 学生只能自己注册。这里必须把这件事说清楚，否则教师会以为"导入失败"。
     */
    const onlyRoster = x.rosterOnly > 0
      ? `<div class="small muted" style="margin-top:4px">
           其中 <b>${x.rosterOnly}</b> 行没有学号，已只录入名单（不预建账号）；
           这些学生请用「班级 + 姓名」自助注册。
         </div>`
      : '';
    $('#importResult').innerHTML = `
      <div class="diag-item ok"><b>导入完成</b>
        新建 ${x.created} 人 · 更新 ${x.updated} 人 · 跳过 ${x.skipped} 人 · 仅入名单 ${x.rosterOnly || 0} 人
        ${x.errors?.length ? `<div class="err small">${x.errors.length} 条错误：${esc(x.errors.slice(0, 3).join('; '))}</div>` : ''}
        ${onlyRoster}
        <div class="small muted" style="margin-top:4px">
          名单共 ${r.rosterCount} 条；当前注册校验按 <b>${esc(modeLabel)}</b> 匹配。
        </div>
      </div>`;
    toast(`导入完成：新建 ${x.created} 人，仅入名单 ${x.rosterOnly || 0} 人`, 'ok');
    await loadStudents(); await loadStats();
    try { await loadSettings(); } catch { /* 刷新设置失败不影响导入结果 */ }
    // 导入后立刻刷新名单视图，并自动切过去——教师导完最想确认的就是"人进来了没有"
    await loadRoster();
    if (rosterRows.length) { autoSwitched = true; switchStuView('roster'); }
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.classList.remove('busy'); }
}

async function analyze() {
  const btn = $('#btnAnalyzeClass');
  btn.classList.add('busy');
  $('#analysisOut').innerHTML = '<span class="muted">分析中…（离线模式为即时生成）</span>';
  try {
    const r = await api('/api/teacher/analyze', { method: 'POST', body: {} });
    $('#analysisOut').innerHTML = md(r.content || '');
    if (r.offline) toast('当前为离线规则分析（启用大模型可获得更深入的建议）', 'warn');
  } catch (e) { $('#analysisOut').innerHTML = `<div class="diag-item err">${esc(e.message)}</div>`; }
  finally { btn.classList.remove('busy'); }
}

function exportCsv() {
  /*
   * 导出的内容跟着当前视图走：
   *   · 账号视图 → 学情（练习/通过/提问…），用于成绩分析；
   *   · 名单视图 → 名单 + 注册状态，用于点名、催注册、发通知。
   * 只导一份"学情"会让教师没法快速拿到"谁还没注册"这张表。
   */
  if (stuView === 'roster') return exportRosterCsv();
  const stMap = new Map((stats?.students || []).map(s => [s.id, s]));
  const rows = [['学号', '姓名', '班级', '练习次数', '通过次数', '完成实验数', '提问数', '最近活动', '状态']];
  for (const s of filteredStudents()) {
    const x = stMap.get(s.id) || {};
    rows.push([s.student_no || s.username, s.name || '', s.class_name || '', x.attempts || 0, x.ok_count || 0, x.solved || 0, x.questions || 0, x.last_attempt || s.last_login || '', s.active ? '正常' : '停用']);
  }
  const csv = '\uFEFF' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `学情_${classFilter || '全部'}_${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已导出 CSV（Excel 可直接打开）', 'ok');
}

function exportRosterCsv() {
  const rows = [['班级', '姓名', '学号', '注册状态', '登录账号', '是否停用', '最后登录']];
  for (const r of rosterRows) {
    rows.push([
      r.className || '', r.name || '', r.studentNo || '',
      r.registered ? '已注册' : '未注册',
      r.username || '', r.registered ? (r.active ? '否' : '是') : '',
      r.lastLogin || ''
    ]);
  }
  downloadCsv(rows, `名单_注册情况_${new Date().toISOString().slice(0, 10)}.csv`);
  toast(`已导出 ${rosterRows.length} 条名单记录`, 'ok');
}

function downloadCsv(rows, filename) {
  const csv = '\uFEFF' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

async function answerQuestion(qid) {
  try {
    const r = await api('/api/questions/' + qid);
    const q = r.question, ans = r.answers || [];
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="small muted">${esc(q.uname || '')} · ${esc(q.created_at || '')} · 状态 ${esc(q.status || '')}</div>
      <h3 style="margin:8px 0">${esc(q.title)}</h3>
      <div class="md">${md(q.body || '')}</div>
      ${q.code ? `<pre class="code-preview">${esc(q.code.slice(0, 3000))}</pre>` : ''}
      <h3 style="margin:12px 0 6px">已有回复</h3>
      ${ans.map(a => `<div class="ev-item"><b>${esc(a.author_name || a.author_role || '')}</b><div class="md small">${md(a.body || '')}</div></div>`).join('') || '<div class="muted small">暂无</div>'}
      <label style="margin-top:12px">我的答复<textarea id="tAns" class="import-box"></textarea></label>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:8px">
        <button class="btn" id="tAnsClose">保存并标记已答复</button>
        <button class="btn primary" id="tAnsSend">发送答复</button>
      </div>`;
    modal('学生提问', wrap);
    const send = async (close) => {
      const body = $('#tAns').value.trim();
      if (!body) return toast('答复内容为空', 'warn');
      try {
        await api(`/api/questions/${qid}/answer`, { method: 'POST', body: { body, close } });
        toast('已发送', 'ok');
        closeModal(); loadTeacherQA();
      } catch (e) { toast(e.message, 'err'); }
    };
    $('#tAnsSend').addEventListener('click', () => send(false));
    $('#tAnsClose').addEventListener('click', () => send(true));
  } catch (e) { toast(e.message, 'err'); }
}

/* ================================================================ 设置 */
async function saveLLM() {
  const btn = $('#btnSaveLLM');
  btn.classList.add('busy');
  try {
    await api('/api/settings/llm', {
      method: 'POST',
      body: {
        enabled: $('#llmEnabled').checked,
        baseUrl: $('#llmBaseUrl').value.trim(),
        model: $('#llmModel').value.trim(),
        apiKey: $('#llmApiKey').value.trim(),
        systemExtra: $('#llmSystemExtra').value.trim()
      }
    });
    toast('大模型设置已保存（密钥仅存服务端）', 'ok');
    await loadSettings();
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.classList.remove('busy'); }
}

async function testLLM() {
  const box = $('#llmTestOut');
  box.innerHTML = '<span class="muted">测试中…</span>';
  try {
    const r = await api('/api/settings/llm/test', { method: 'POST', body: {} });
    box.innerHTML = `<div class="diag-item ${r.ok ? 'ok' : 'err'}"><b>${r.ok ? '连接成功' : '连接失败'}</b>${esc(r.message || r.reply || '')}</div>`;
  } catch (e) { box.innerHTML = `<div class="diag-item err">${esc(e.message)}</div>`; }
}

async function savePlatform() {
  try {
    const r = await api('/api/settings/platform', {
      method: 'POST',
      body: {
        requireRoster: $('#chkRequireRoster').checked,
        allowSelfRegister: $('#chkAllowRegister').checked,
        rosterMatch: $('#selRosterMatch') ? $('#selRosterMatch').value : 'auto',
        allowResubmit: $('#chkAllowResubmit') ? $('#chkAllowResubmit').checked : true,
        maxResubmit: $('#inputMaxResubmit') ? Math.max(0, Number($('#inputMaxResubmit').value) || 0) : 0,
        siteName: $('#siteNameInput').value.trim(),
        announce: $('#announceInput').value.trim()
      }
    });
    toast('平台设置已保存', 'ok');
    // 保存后回读一次，让"当前实际生效的匹配项"立刻反映出来
    try { await loadSettings(); } catch { /* 回读失败不影响已保存 */ }
    const info = await api('/api/info');
    document.title = info.siteName;
    $('#siteName').textContent = info.siteName;
    $('#siteAnnounce').textContent = info.announce || '';
  } catch (e) { toast(e.message, 'err'); }
}

/* ---------------------------------------------------------------- 教师邀请码 */
async function loadInvite() {
  try {
    const r = await api('/api/teacher/invite');
    const elCode = $('#inviteCodeText');
    if (elCode) elCode.textContent = r.code;
    const elUses = $('#inviteUses');
    if (elUses) elUses.textContent = r.uses ? `已被使用 ${r.uses} 次` : '尚未被使用';
  } catch (e) {
    const elCode = $('#inviteCodeText');
    if (elCode) elCode.textContent = '加载失败';
  }
}

async function copyInvite() {
  const code = ($('#inviteCodeText')?.textContent || '').trim();
  if (!code || code === '—') return toast('邀请码尚未加载', 'warn');
  try {
    await navigator.clipboard.writeText(code);
    toast('邀请码已复制：' + code, 'ok');
  } catch {
    // 非安全上下文（http）下 clipboard 不可用，退回选中提示
    toast('请手动复制：' + code, 'warn', 5000);
  }
}

async function regenInvite() {
  const ok = await confirmBox('重新生成邀请码', '旧邀请码将立即失效，已注册的教师不受影响。确定重新生成吗？');
  if (!ok) return;
  try {
    const r = await api('/api/teacher/invite/regenerate', { method: 'POST' });
    const elCode = $('#inviteCodeText');
    if (elCode) elCode.textContent = r.code;
    const elUses = $('#inviteUses');
    if (elUses) elUses.textContent = '尚未被使用';
    toast('已生成新邀请码：' + r.code, 'ok', 6000);
  } catch (e) { toast('生成失败：' + e.message, 'err'); }
}

/* 厂商预设：把官方接口地址与常用模型名填好，教师只需粘贴密钥 */
const LLM_PRESETS = {
  // 注意：deepseek-chat / deepseek-reasoner 已于 2026-07-24 停用，现行模型名为 v4 系列
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash', hint: '在 platform.deepseek.com 创建 API Key' },
  glm: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', hint: '在 open.bigmodel.cn 创建 API Key（glm-4-flash 有免费额度）' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', hint: '需海外网络环境' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', hint: '本机运行 Ollama，密钥留空即可' }
};
function applyLlmPreset(name) {
  const p = LLM_PRESETS[name];
  if (!p) return;
  const bu = $('#llmBaseUrl'), md = $('#llmModel'), out = $('#llmTestOut');
  if (bu) bu.value = p.baseUrl;
  if (md) md.value = p.model;
  if (out) out.textContent = '已填入 ' + p.baseUrl + ' 与 ' + p.model + '。' + p.hint + '，粘贴密钥后点「保存设置」再「测试连接」。';
}

/* ---------------------------------------------------------------- 高频错误统计 */
let errorsLoaded = false;
async function loadErrors(notify) {
  const box = $('#errorStats');
  if (!box) return;
  try {
    const r = await api('/api/teacher/errors');
    errorsLoaded = true;
    if (!r.groups || !r.groups.length) {
      box.innerHTML = '<div class="empty">还没有编译失败记录。学生编译出错后，这里会自动聚合。</div>';
      return;
    }
    /*
     * 每个实验做成可折叠的：实验一多，错误列表会占满整页。
     * 默认展开次数最多的那个，其余收起（教师最关心的通常就是最上面那个）。
     */
    const groups = r.groups.map((g, gi) => {
      const total = g.items.reduce((a, b) => a + b.count, 0);
      const rows = g.items.map(it => `
        <tr>
          <td class="small" style="max-width:420px;word-break:break-all">${esc(it.message)}</td>
          <td><b>${it.count}</b></td>
          <td>${it.users}</td>
        </tr>`).join('');
      const open = gi === 0;
      return `
        <details class="err-group" ${open ? 'open' : ''}>
          <summary class="err-group-title">
            <span class="tri">▸</span>
            ${esc(g.problemId)}
            <span class="muted small">（${g.items.length} 类 · 共 ${total} 次）</span>
          </summary>
          <table class="data-table"><thead><tr><th>错误信息</th><th>次数</th><th>涉及人数</th></tr></thead><tbody>${rows}</tbody></table>
        </details>`;
    }).join('');
    box.innerHTML = `<div class="small muted" style="padding:4px 0">累计失败编译 ${r.total} 次，涉及 ${r.groups.length} 个实验</div>${groups}`;
    if (notify) toast('已刷新错误统计', 'ok');
  } catch (e) {
    box.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>';
  }
}

/* ---------------------------------------------------------------- AI 知识库 */
async function loadKbDocs() {
  const box = $('#kbDocs');
  if (!box) return;
  try {
    const r = await api('/api/kb/docs');
    if (!r.docs.length) {
      box.innerHTML = '<div class="empty">还没有资料。上传讲义或粘贴要点后，AI 回答时会优先参考它们。</div>';
      return;
    }
    const rows = r.docs.map(d => `
      <tr>
        <td>${esc(d.title)}</td>
        <td class="small muted">${esc(d.filename || '—')}</td>
        <td>${d.chars} 字</td>
        <td class="small">${esc(d.created_at || '')}</td>
        <td><button class="btn sm" data-kbdel="${d.id}">删除</button></td>
      </tr>`).join('');
    box.innerHTML = `<div class="small muted" style="padding:4px 0">共 ${r.docs.length} 份资料，合计 ${r.totalChars} 字</div>
      <table class="data-table"><thead><tr><th>标题</th><th>文件名</th><th>字数</th><th>上传时间</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  } catch (e) {
    box.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>';
  }
}

function uploadKbFiles(ev) {
  const files = [...(ev.target.files || [])];
  if (!files.length) return;
  let done = 0, failed = 0;
  const next = (i) => {
    if (i >= files.length) {
      ev.target.value = '';
      toast(`已上传 ${done} 份${failed ? '，失败 ' + failed + ' 份' : ''}`, done ? 'ok' : 'err');
      loadKbDocs();
      return;
    }
    const f = files[i];
    const reader = new FileReader();
    reader.onload = async () => {
      let text = String(reader.result || '');
      if (/\.html?$/i.test(f.name)) {
        text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s{3,}/g, '\n\n');
      }
      try {
        await api('/api/kb/docs', { method: 'POST', body: { title: f.name.replace(/\.[^.]+$/, ''), filename: f.name, content: text } });
        done++;
      } catch { failed++; }
      next(i + 1);
    };
    reader.onerror = () => { failed++; next(i + 1); };
    reader.readAsText(f, 'utf-8');
  };
  next(0);
}

async function pasteKbDoc() {
  const r = await promptBox('粘贴资料', [
    { name: 'title', label: '资料标题', placeholder: '如 第 3 讲 定时器与中断' },
    { name: 'content', label: '内容（可直接从 Word / PDF 复制）', type: 'textarea', placeholder: '把讲义要点粘贴到这里…' }
  ]);
  if (!r || !r.content) return;
  try {
    await api('/api/kb/docs', { method: 'POST', body: { title: r.title || '粘贴的资料', content: r.content } });
    toast('已加入知识库', 'ok');
    loadKbDocs();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

async function deleteKbDoc(id) {
  const ok = await confirmBox('删除资料', '删除后 AI 将不再参考这份资料。确定删除吗？');
  if (!ok) return;
  try {
    await api(`/api/kb/docs/${id}/delete`, { method: 'POST' });
    toast('已删除', 'ok');
    loadKbDocs();
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}

/* ---------------------------------------------------------------- 联网搜索配置 */
async function loadWebSearchCfg() {
  try {
    const c = await api('/api/websearch/config');
    const en = $('#wsEnabled'); if (en) en.checked = !!c.enabled;
    const pv = $('#wsProvider'); if (pv) pv.value = c.provider || 'tavily';
    const mx = $('#wsMax'); if (mx) mx.value = c.maxResults || 5;
    const st = $('#wsState');
    if (st) st.textContent = c.hasKey ? '已配置密钥' : '尚未配置密钥（未配置时 AI 不会联网搜索）';
  } catch { }
}

async function saveWebSearch() {
  try {
    await api('/api/websearch/config', {
      method: 'POST',
      body: {
        enabled: $('#wsEnabled').checked,
        provider: $('#wsProvider').value,
        apiKey: $('#wsKey').value,
        maxResults: Number($('#wsMax').value) || 5
      }
    });
    $('#wsKey').value = '';
    toast('联网搜索设置已保存', 'ok');
    loadWebSearchCfg();
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

/* ---------------------------------------------------------------- 文件导入
 * 支持 CSV / TSV / TXT：浏览器读成文本后并入导入框，走同一套解析。
 * PDF / XLSX 是二进制或压缩包格式，纯前端解析不可靠，明确提示用户另存为 CSV。
 */
async function onImportFiles(ev) {
  const files = [...(ev.target.files || [])];
  if (!files.length) return;
  const parts = [];
  let failed = 0;
  for (const f of files) {
    try {
      let text = await f.text();
      text = text.replace(/^\uFEFF/, '');      // 去 BOM，Excel 导出的 CSV 常见
      if (!text.trim()) continue;
      parts.push(text.trim());
    } catch { failed++; }
  }
  const ta = $('#importText');
  const merged = parts.join('\n');
  if (merged) ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + merged;
  const lines = merged.split(/\r?\n/).filter(l => l.trim()).length;
  $('#importFileName').textContent =
    `已读入 ${files.length - failed} 个文件，共 ${lines} 行` + (failed ? `，${failed} 个读取失败` : '');
  ev.target.value = '';
  toast('文件已读入，请确认右侧内容后点「导入」', 'ok');
}

/* ---------------------------------------------------------------- 批量删除 */
async function deleteSelectedStudents() {
  const ids = [...selected];
  if (!ids.length) return toast('请先勾选要删除的学生', 'warn');
  const names = students.filter(s => ids.includes(s.id)).map(s => `${s.name || ''}(${s.student_no || s.username})`);
  const okDel = await confirmBox('删除学生', `将删除选中的 ${ids.length} 名学生及其全部记录（练习、成绩、提问），不可恢复：\n\n${names.slice(0, 8).join('、')}${names.length > 8 ? ' 等' : ''}`);
  if (!okDel) return;
  try {
    const r = await api('/api/teacher/students/delete', { method: 'POST', body: { ids } });
    toast(`已删除 ${r.deleted || ids.length} 名学生`, 'ok');
    selected.clear();
    page = 1;
    await loadStats(true);
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}

/* ---------------------------------------------------------------- 学情明细
 * 教师视角要回答两个问题：
 *   1) 这个学生具体写了什么、改到哪一版（每次编译都含完整代码）；
 *   2) 这些操作发生在"规定实验时间内"还是课外自主练习。
 * 后端把 attempts 与 assignments 的时间窗对齐后返回。
 */
async function showStudentActivity(id) {
  const st = students.find(s => s.id === id) || {};
  const wrap = el('div', { class: 'md' });
  wrap.innerHTML = '<p class="muted small">加载中…</p>';
  modal(`学情明细 · ${st.name || st.username || ''}`, wrap, [{ label: '关闭', primary: true }]);
  let d;
  try {
    d = await api(`/api/teacher/students/${id}/activity?limit=50`);
  } catch (e) {
    wrap.innerHTML = '<p class="muted">加载失败：' + esc(e.message) + '</p>';
    return;
  }

  const stu = d.student || {};
  const asgs = (d.assignments || []).filter(a => a.startAt || a.endAt || a.openedAt || a.submittedAt);
  const asgRows = asgs.map(a => {
    const state = a.submittedAt ? '已提交' : (a.openedAt ? '进行中' : '未参与');
    return `<tr>
      <td>${esc(a.title)}</td>
      <td class="small">${esc(a.startAt || '不限')} ~ ${esc(a.endAt || '不限')}</td>
      <td class="small">${a.openedAt ? esc(a.openedAt) : '—'}</td>
      <td class="small">${a.submittedAt ? esc(a.submittedAt) : '—'}</td>
      <td class="small">${a.minutes != null ? (a.minutes < 1 ? '不足 1 分钟' : a.minutes + ' 分钟') : '—'}</td>
      <td>${state}</td>
    </tr>`;
  }).join('');

  const tl = (d.timeline || []).map((t, i) => {
    const where = t.inWindow
      ? `<span class="tag basic">课内 · ${esc(t.windowTitle)}</span>`
      : '<span class="tag">课外练习</span>';
    const result = t.ok ? '<span class="tag basic">成功</span>' : '<span class="tag" style="background:#fdecea;color:#b3261e">失败</span>';
    const err = !t.ok && t.message ? `<div class="small" style="color:#b3261e;margin-top:2px">${esc(t.message.slice(0, 200))}</div>` : '';
    return `<div style="border-bottom:1px solid #eef1f5;padding:6px 0">
      <div class="row" style="gap:8px;align-items:center">
        <span class="small muted" style="width:132px">${esc(t.at)}</span>
        <span class="small" style="width:56px">${t.kind === 'compile' ? '编译' : esc(t.kind)}</span>
        ${result}<span class="small muted">${esc(t.problemId || '')}</span>${where}
      </div>
      ${err}
      ${t.code ? `<details><summary class="small muted" style="cursor:pointer">查看当时的代码</summary>
        <pre class="small" style="white-space:pre-wrap;max-height:220px;overflow:auto;margin:4px 0 0">${esc(t.code)}</pre></details>` : ''}
    </div>`;
  }).join('') || '<p class="muted small">这个学生还没有编译/仿真记录。</p>';

  wrap.innerHTML = `
    <p class="small muted">${esc(stu.name || '')}　${esc(stu.studentNo || stu.username || '')}　${esc(stu.className || '')}</p>
    <h4 style="margin:10px 0 4px">作业参与</h4>
    ${asgRows ? `<table class="data-table"><thead><tr><th>任务</th><th>时间窗口</th><th>开始</th><th>提交</th><th>用时</th><th>状态</th></tr></thead><tbody>${asgRows}</tbody></table>`
      : '<p class="muted small">暂无实验任务记录。</p>'}
    <h4 style="margin:14px 0 4px">最近操作（含代码快照，最多 50 条）</h4>
    <div>${tl}</div>`;
}

/* ================================================================ AI Token 消耗统计 */
const AI_KIND_LABEL = {
  chat: 'AI 答疑', report: '报告生成', grade: 'AI 批改', ai_grade_batch: '批量批改',
  search: '联网搜索', test: '连接测试', analyze: '学情分析'
};
const AI_COLORS = ['#1a73e8', '#0f9d58', '#f4b400', '#d93025', '#8e24aa', '#00acc1', '#e8710a'];

async function loadAiUsage() {
  const bar = $('#aiUsageBar'), donut = $('#aiUsageDonut');
  if (!bar || !donut) return;
  const period = $('#aiUsagePeriod')?.value || 'day';
  const from = $('#aiUsageFrom')?.value || '', to = $('#aiUsageTo')?.value || '';
  try {
    const q = new URLSearchParams({ period });
    if (period === 'range') { if (from) q.set('from', from); if (to) q.set('to', to); }
    const r = await api('/api/teacher/ai-usage?' + q);
    const tot = r.total || {};
    const totalEl = $('#aiUsageTotal');
    if (totalEl) totalEl.textContent = `调用 ${tot.calls || 0} 次 · 总 tokens ${tot.total || 0}（输入 ${tot.prompt || 0} / 输出 ${tot.completion || 0}）`;
    bar.innerHTML = aiBarSvg(r.byTime || []);
    donut.innerHTML = aiDonutSvg(r.byKind || []);
  } catch (e) { bar.innerHTML = `<span class="small muted">加载失败：${esc(e.message)}</span>`; }
}

function aiBarSvg(rows) {
  if (!rows.length) return '<p class="small muted">该时间段暂无调用记录（统计从新版本上线后开始记录）</p>';
  const show = rows.slice(-16);
  const W = 560, H = 200, padL = 44, padB = 42, padT = 12;
  const max = Math.max(1, ...show.map(r => r.total));
  const step = (W - padL - 12) / show.length;
  const bw = Math.min(26, Math.max(6, step * 0.6));
  let s = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;max-width:580px;height:auto" role="img" aria-label="AI token 按时间柱状图">`;
  for (let i = 0; i <= 3; i++) {
    const y = padT + (H - padT - padB) * i / 3;
    s += `<line x1="${padL}" y1="${y}" x2="${W - 8}" y2="${y}" stroke="#e5e9f0"/>
      <text x="${padL - 4}" y="${y + 3}" text-anchor="end" font-size="9" fill="#7a8699">${Math.round(max * (3 - i) / 3)}</text>`;
  }
  show.forEach((r, i) => {
    const x = padL + i * step + (step - bw) / 2;
    const hIn = (r.prompt / max) * (H - padT - padB);
    const hOut = (r.completion / max) * (H - padT - padB);
    const y0 = H - padB;
    s += `<rect x="${x}" y="${y0 - hIn}" width="${bw}" height="${hIn}" fill="#1a73e8"><title>${r.key} 输入 ${r.prompt}</title></rect>`;
    s += `<rect x="${x}" y="${y0 - hIn - hOut}" width="${bw}" height="${hOut}" fill="#0f9d58"><title>${r.key} 输出 ${r.completion}</title></rect>`;
    s += `<text x="${x + bw / 2}" y="${H - padB + 12}" text-anchor="middle" font-size="9" fill="#5c6675">${r.key.length > 10 ? r.key.slice(5) : r.key}</text>`;
    s += `<text x="${x + bw / 2}" y="${y0 - hIn - hOut - 3}" text-anchor="middle" font-size="9" fill="#334155">${r.total}</text>`;
  });
  s += '</svg><div class="small muted">■ 蓝：输入 tokens　■ 绿：输出 tokens</div>';
  return s;
}

function aiDonutSvg(rows) {
  const total = rows.reduce((n, r) => n + (r.total || 0), 0);
  if (!total) return '<p class="small muted">暂无数据</p>';
  const R = 66, C = 2 * Math.PI * R, cx = 88, cy = 88;
  let acc = 0;
  let s = `<svg viewBox="0 0 176 176" style="width:176px;height:176px" role="img" aria-label="AI token 按用途占比环状图">`;
  rows.forEach((r, i) => {
    const frac = (r.total || 0) / total;
    const len = frac * C;
    s += `<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${AI_COLORS[i % AI_COLORS.length]}"
      stroke-width="22" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-acc}"
      transform="rotate(-90 ${cx} ${cy})"><title>${AI_KIND_LABEL[r.key] || r.key}: ${r.total} (${(frac * 100).toFixed(1)}%)</title></circle>`;
    acc += len;
  });
  s += `<text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="12" fill="#334155">总 tokens</text>
    <text x="${cx}" y="${cy + 16}" text-anchor="middle" font-size="15" font-weight="700" fill="#1e293b">${total}</text></svg>`;
  s += '<div class="small muted" style="margin-top:6px">' + rows.map((r, i) =>
    `<div><span style="display:inline-block;width:9px;height:9px;background:${AI_COLORS[i % AI_COLORS.length]};margin-right:5px"></span>${esc(AI_KIND_LABEL[r.key] || r.key)}：${r.total}（${(r.total / total * 100).toFixed(1)}%）</div>`
  ).join('') + '</div>';
  return s;
}
