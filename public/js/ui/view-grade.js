/*
 * view-grade.js — 成绩册（教师）
 * ------------------------------------------------------------------
 * 结构（教师可自定义）：
 *   环节（实验）：子项格子填的数就是得分，满分=该项权重
 *   环节得分 = Σ(该环节各子项分)；总分 = Σ(环节权重 × 环节得分) / Σ环节权重
 * 未打分的子项当 0；某环节全部未打分则该环节不参与总评。
 * 及格线、保留小数位均可配置（默认 60 分、0 位小数）。
 */
import { $, $$, el, api, toast, modal, confirmBox, esc, expTitleWithNo, state } from './core.js';

let scheme = null;
let students = [];
let aiModes = [];   // 平台内置评分方式（/api/gradebook 返回）
let activeStage = null;
let allProblems = [];   // 当前实验题目列表（用于序号前缀与实时名称）
let aiTasks = [];       // 实验任务列表（供选择任务级 AI 批改参考代码）
let aiRefAssignmentId = '';  // '' = 自动按当前实验匹配已发布任务

/** 成绩册环节名称：关联实验的环节实时跟随实验当前名称并带动态序号，自定义环节保留原名 */
function stageDisplayTitle(s) {
  if (String(s.key || '').startsWith('p:')) {
    const id = String(s.key).slice(2);
    const p = allProblems.find(x => x.id === id);
    if (p) return expTitleWithNo(p.title, allProblems.indexOf(p) + 1);
  }
  return s.title;
}

export function init() {
  $('#btnAddStage').addEventListener('click', () => addRow('stage'));
  $('#btnAddItem').addEventListener('click', () => addRow('item'));
  $('#btnSaveScheme').addEventListener('click', saveScheme);
  const b4 = $('#btnFourDim');
  if (b4) b4.addEventListener('click', insertFourDimTemplate);
  $('#btnRefreshGrades').addEventListener('click', () => load(true));
  const aiRefSel = $('#gradeAiRef');
  if (aiRefSel) aiRefSel.addEventListener('change', () => {
    aiRefAssignmentId = aiRefSel.value || '';
    const t = aiTasks.find(x => String(x.id) === String(aiRefAssignmentId));
    toast(t ? `AI 批改将使用任务「${t.title}」的参考代码/要点` : 'AI 批改将自动匹配本实验的已发布任务', 'ok');
  });
  $('#btnExportGrades').addEventListener('click', exportCsv);
  $('#schemeEditor').addEventListener('click', onSchemeClick);
  $('#gradeTable').addEventListener('change', onScoreChange);
  $('#gradeTable').addEventListener('click', onTableClick);
  $('#gradeTable').addEventListener('click', onAiClick);
  document.addEventListener('change', (e) => {
    if (e.target && e.target.id === 'aiSelAll') {
      document.querySelectorAll('#aiBatchBox .ai-pick').forEach(cb => { cb.checked = e.target.checked; });
    }
  });
}

export async function show() {
  await load(false);
}

async function load(notify) {
  try {
    const r = await api('/api/gradebook');
    scheme = r.scheme;
    students = r.students || [];
    aiModes = r.aiModes || [];
    allProblems = r.problems || [];
    aiTasks = r.aiTasks || [];
    renderAiRefSelect();
    if (!activeStage || !scheme.stages.some(s => s.key === activeStage)) {
      activeStage = scheme.stages[0] ? scheme.stages[0].key : null;
    }
    $('#passScore').value = scheme.passScore;
    $('#gradeDecimals').value = scheme.decimals;
    renderScheme();
    renderTable();
    if (notify) toast('已刷新', 'ok');
  } catch (e) { toast('加载成绩册失败：' + e.message, 'err'); }
}

/** 成绩册顶部选择「AI 批改参考代码」来自哪个实验任务（仅教师可见，学生端不返回） */
function renderAiRefSelect() {
  const sel = $('#gradeAiRef');
  if (!sel) return;
  const opts = ['<option value="">自动匹配本实验的已发布任务</option>'];
  for (const t of aiTasks) {
    opts.push(`<option value="${t.id}">${esc(t.title || ('任务#' + t.id))}${t.hasAiRef ? ' ★含参考代码/要点' : '（无参考代码）'}${t.published ? '' : ' · 草稿'}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = aiRefAssignmentId;
  if (sel.value !== aiRefAssignmentId) aiRefAssignmentId = '';
}

/* ---------------- 成绩构成编辑 ---------------- */
function renderScheme() {
  const box = $('#schemeEditor');
  const stages = scheme.stages || [];
  const items = scheme.items || [];
  const wSum = stages.reduce((a, b) => a + (Number(b.weight) || 0), 0);

  const stageRows = stages.map((s, i) => {
    const linked = String(s.key || '').startsWith('p:') || String(s.key || '').startsWith('o:');
    return `
    <div class="scheme-row" data-kind="stage" data-idx="${i}">
      <span class="small muted" style="width:18px">${i + 1}</span>
      <input class="input sm" data-field="title" value="${escapeAttr(stageDisplayTitle(s))}" ${linked ? 'readonly title="该环节关联实验题目，名称随题目自动更新"' : ''} style="flex:1">
      <input class="input sm" data-field="weight" type="number" min="0" step="0.5" value="${s.weight}" style="width:74px">
      <button class="btn sm" data-act="del">删</button>
    </div>`;
  }).join('');

  const itemRows = items.map((s, i) => {
    const mode = s.mode || 'manual';
    const modeOpts = (aiModes.length ? aiModes : [{ id: 'manual', label: '手动评分' }])
      .map(m => `<option value="${m.id}"${m.id === mode ? ' selected' : ''}>${escapeAttr(m.label)}</option>`).join('');
    const isAi = mode !== 'manual';
    const rub = escapeAttr(s.rubric || '');
    return `
    <div class="scheme-row scheme-item" data-kind="item" data-idx="${i}">
      <span class="small muted" style="width:18px">${i + 1}</span>
      <input class="input sm" data-field="title" value="${escapeAttr(s.title)}" style="flex:1;min-width:120px">
      <input class="input sm" data-field="weight" type="number" min="0" step="1" value="${s.weight}" style="width:70px">
      <select class="input sm" data-field="mode" style="width:150px">${modeOpts}</select>
      <button class="btn sm" data-act="del">删</button>
      <div class="rubric-row"${isAi ? '' : ' style="display:none"'}>
        <textarea class="input sm" data-field="rubric" rows="2"
          placeholder="判定要点（留空则用该评分方式的内置规则）：告诉 AI 按什么标准打分">${rub}</textarea>
      </div>
    </div>`;
  }).join('');

  box.innerHTML = `
    <div class="small muted" style="margin:6px 0 2px">环节（实验/考核项）— 权重合计 ${round1(wSum)}</div>
    ${stageRows || '<div class="empty">还没有环节</div>'}
    <div class="small muted" style="margin:10px 0 2px">子项（每个环节内部）— 权重合计 ${round1(items.reduce((a, b) => a + (Number(b.weight) || 0), 0))}</div>
    ${itemRows || '<div class="empty">还没有子项</div>'}`;

  bindSchemeInputs();
  $('#schemeSummary').textContent =
    `${stages.length} 个环节 · ${items.length} 个子项 · 及格 ${scheme.passScore} 分 · 保留 ${scheme.decimals} 位小数`;
}

function escapeAttr(v) { return String(v == null ? '' : v).replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function round1(v) { return String(Number((Number(v) || 0).toFixed(1))); }

async function addRow(kind) {
  if (kind === 'stage') {
    /*
     * 加环节：从实验项目与开放题里下拉选择（key 用题目 id，便于成绩单关联提交记录），
     * 也可选"自定义"手填名称。以前只能加一个"新环节"再手改名字，已做过的实验
     * 和开放题都对不上号。
     */
    let problems = [], opens = [];
    try { const r = await api('/api/problems'); problems = r.problems || []; allProblems = problems; } catch (e) { }
    try { const r = await api('/api/open-problems'); opens = r.problems || r.items || []; } catch (e) { }
    const opts = problems.map(p => `<option value="p:${esc(p.id)}">实验：${esc(p.title)}</option>`).join('')
      + opens.map((o, i) => `<option value="o:${esc(o.id ?? i)}">开放题：${esc(o.title || o.name || o.question || ('#' + (i + 1)))}</option>`).join('');
    modal('添加环节', `<label class="fld">从已有实验/开放题选择（或选"自定义"）
        <select id="stagePick"><option value="">自定义环节</option>${opts}</select></label>
      <label class="fld">环节名称 <input id="stageLabel" placeholder="选择实验后自动填入，也可手改"></label>`,
      [{
        label: '添加', primary: true, onClick: () => {
          const pickEl = $('#stagePick');
          const pick = pickEl ? pickEl.value : '';
          let title = ($('#stageLabel')?.value || '').trim();
          if (pick && scheme.stages.some(s => s.key === pick)) { toast('该题目已在成绩构成中', 'warn'); return false; }
          if (!title) {
            if (pick) {
              title = pickEl.options[pickEl.selectedIndex].textContent.replace(/^(实验|开放题)：/, '');
            } else { toast('请填写环节名称', 'err'); return false; }
          }
          scheme.stages.push({ key: pick || ('k' + Date.now().toString(36) + Math.floor(Math.random() * 100)), title, weight: 10 });
          // 题库新增实验后，本地列表可能过期：重新拉一次实验列表，保证序号与标题最新
          api('/api/problems').then(r => { allProblems = r.problems || []; renderScheme(); }).catch(() => { });
          renderScheme();
          return true;
        }
      }]);
    setTimeout(() => {
      const pickEl = $('#stagePick'), lb = $('#stageLabel');
      if (pickEl && lb) pickEl.addEventListener('change', () => {
        if (pickEl.value) {
          const optText = pickEl.options[pickEl.selectedIndex].textContent.replace(/^(实验|开放题)：/, '');
          const p = pickEl.value.startsWith('p:') ? allProblems.find(x => x.id === pickEl.value.slice(2)) : null;
          // 关联实验时显示与实验题目列表一致的动态序号名称
          lb.value = p ? expTitleWithNo(p.title, allProblems.indexOf(p) + 1) : optText;
        }
      });
    }, 60);
    return;
  }
  const list = scheme.items;
  list.push({
    key: 'k' + Date.now().toString(36) + Math.floor(Math.random() * 100),
    title: '新子项',
    weight: 20
  });
  renderScheme();
}

function onSchemeClick(e) {
  const btn = e.target.closest('[data-act=del]');
  if (!btn) return;
  const row = btn.closest('.scheme-row');
  const kind = row.dataset.kind;
  const idx = Number(row.dataset.idx);
  const list = kind === 'stage' ? scheme.stages : scheme.items;
  if (list.length <= 1) return toast('至少保留一项', 'warn');
  list.splice(idx, 1);
  renderScheme();
}

/** 一键插入"四维评分"模板（教师不必手动搭这四项） */
function insertFourDimTemplate() {
  const preset = [
    { title: '基础结果', weight: 20, mode: 'ai_result' },
    { title: '调试过程证据', weight: 40, mode: 'ai_evidence' },
    { title: '方案论证与权衡', weight: 25, mode: 'ai_reasoning' },
    { title: '现场口头核验', weight: 15, mode: 'ai_oral' }
  ];
  let added = 0;
  for (const t of preset) {
    if ((scheme.items || []).some(x => x.title === t.title)) continue;
    scheme.items.push({ key: 'k' + Date.now().toString(36) + Math.floor(Math.random() * 1000), ...t });
    added++;
  }
  renderScheme();
  bindSchemeInputs();
  if (!added) { toast('四维子项已存在，未重复插入', 'warn'); return; }
  // 自动保存：否则打分表看不到 AI 列与「批量」按钮（用户不必再点一次）
  saveScheme({ silent: true }).then(() => toast(`已插入 ${added} 个四维评分子项并自动保存——打分表列头现在有 AI/批量按钮，可改要点与权重后再次保存`, 'ok'));
}

/** 评分方式切换时显示/隐藏判定要点输入 */
function bindSchemeInputs() {
  document.querySelectorAll('#schemeEditor [data-field=mode]').forEach(sel => {
    sel.addEventListener('change', () => {
      const row = sel.closest('.scheme-row');
      const rb = row.querySelector('.rubric-row');
      if (rb) rb.style.display = sel.value === 'manual' ? 'none' : '';
    });
  });
}

async function saveScheme(opts = {}) {
  // 从 DOM 读回标题与权重（用户可能刚改过但没触发重新渲染）
  $$('#schemeEditor .scheme-row').forEach(row => {
    const kind = row.dataset.kind, idx = Number(row.dataset.idx);
    const list = kind === 'stage' ? scheme.stages : scheme.items;
    const title = row.querySelector('[data-field=title]').value.trim();
    const w = Number(row.querySelector('[data-field=weight]').value);
    if (list[idx]) { list[idx].title = title || list[idx].title; list[idx].weight = Math.max(0, w || 0); }
  });
  try {
    const r = await api('/api/gradebook/scheme', {
      method: 'POST',
      body: {
        name: '期末总评',
        passScore: Number($('#passScore').value) || 60,
        decimals: Number($('#gradeDecimals').value) || 0,
        stages: scheme.stages,
        items: scheme.items
      }
    });
    scheme = r.scheme;
    await load(false);
    toast('成绩方案已保存', 'ok');
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

/* ---------------- 打分表 ---------------- */
function renderTable() {
  const box = $('#gradeTable');
  if (!students.length) { box.innerHTML = '<div class="empty">还没有学生。请先在「教师后台」导入名单。</div>'; return; }
  if (!activeStage) { box.innerHTML = '<div class="empty">请先添加成绩环节</div>'; return; }

  const stages = scheme.stages || [];
  const items = scheme.items || [];
  const stage = stages.find(s => s.key === activeStage) || stages[0];

  const stageOpts = stages.map(s =>
    `<option value="${escapeAttr(s.key)}"${s.key === activeStage ? ' selected' : ''}>${escapeAttr(stageDisplayTitle(s))}（权重 ${s.weight}）</option>`).join('');

  /*
   * 权重满分制（2026-12-14）：列头的数字就是这一格的满分——权重 20 就填 0~20。
   * 环-节得分=各子项分之和，总评按环节权重折算。
   * 早期版本是"填 0–100 百分制再折算"，口径相反，已按教师要求改为权重满分制。
   */
  const head = items.map(it => `<th>${escapeAttr(it.title)}${(it.mode || 'manual') !== 'manual' ? ' <span class="pill ai">AI</span> <button class="btn sm" data-batch="' + escapeAttr(it.key) + '" title="批量给所有已提交学生出建议（采纳后可改）">批量</button>' : ''}<br><span class="muted" style="font-weight:400" title="满分 ${it.weight} 分（即该项权重）：本格填 0–${it.weight}">满 ${it.weight}</span></th>`).join('');
  const body = students.map(st => {
    const cells = items.map(it => {
      const v = st.scores[`${stage.key}|${it.key}`];
      const maxScore = Math.max(0, Number(it.weight) || 0);
      return `<td><input class="input sm score-in" data-user="${st.id}" data-stage="${escapeAttr(stage.key)}" data-item="${escapeAttr(it.key)}"
        type="number" min="0" max="${maxScore}" step="0.5" value="${v == null ? '' : v}" style="width:62px" title="满分 ${maxScore} 分"></td>`;
    }).join('');
    const ss = st.stageScores ? st.stageScores[stage.key] : null;
    return `<tr>
      <td>${escapeAttr(st.className || '')}</td>
      <td>${escapeAttr(st.studentNo || st.username)}</td>
      <td>${escapeAttr(st.name || '')}</td>
      ${cells}
      <td><b>${ss == null ? '—' : ss}</b></td>
      <td>${st.total == null ? '—' : st.total}</td>
      <td>${st.pass === null || st.pass === undefined ? '—' : (st.pass ? '<span class="pill ok">及格</span>' : '<span class="pill err">不及格</span>')}</td>
      <td><button class="btn sm" data-submit="${st.id}" title="预览该学生在本环节的最新提交">提交</button> <button class="btn sm" data-detail="${st.id}">详情</button></td>
    </tr>`;
  }).join('');

  box.innerHTML = `
    <div class="row" style="gap:10px;align-items:center;margin:4px 0 8px">
      <label class="small">当前环节</label>
      <select class="input sm" id="stageSelect" style="max-width:280px">${stageOpts}</select>
      <span class="small muted">每格填 0–该项满分（列头数字即满分，如"满 20"填 0–20分），留空表示未评分</span>
    </div>
    <table class="data-table">
      <thead><tr><th>班级</th><th>学号</th><th>姓名</th>${head}<th>环节得分</th><th>总评</th><th>判定</th><th></th></tr></thead>
      <tbody>${body}</tbody></table>`;

  const sel = $('#stageSelect');
  if (sel) sel.addEventListener('change', () => { activeStage = sel.value; renderTable(); });
}

/** 点击格子旁的 AI 按钮：请求建议分（弹窗展示依据，采纳后才写入） */
let lastAiBatch = null;

/** 批量 AI 建议：分页拉取所有已提交学生的建议分，表格里逐行可改，勾选后采纳写入成绩 */
async function aiBatch(item) {
  if (!activeStage) { toast('先选择环节', 'warn'); return; }
  const stage = (scheme.stages || []).find(s => s.key === activeStage);
  if (!stage || !String(stage.key).startsWith('p:')) { toast('该环节未关联实验项目：请用「＋环节」下拉选择实验后重建环节', 'warn'); return; }
  modal('批量 AI 建议 · ' + item.title, `
    <div id="aiBatchProg" class="small muted">准备中…</div>
    <div id="aiBatchBox" style="max-height:46vh;overflow:auto;margin-top:8px"></div>
    <p class="small muted" style="margin-top:6px">AI 只给建议；勾选后点「采纳选中」才写入分数，写入后仍可在表格里手动修改。</p>`,
    [{ label: '采纳选中', primary: true, onClick: () => adoptSelected(item) }, { label: '关闭' }]);
  const box = document.querySelector('#aiBatchBox');
  const prog = document.querySelector('#aiBatchProg');
  const rows = [];
  let offset = 0, done = false;
  lastAiBatch = rows;
  while (!done) {
    let r;
    try {
      r = await api('/api/grade/ai-suggest-batch', { method: 'POST', body: { stageKey: activeStage, itemKey: item.key, offset, limit: 6, assignmentId: aiRefAssignmentId } });
    } catch (e) { if (prog) prog.textContent = '批量评分失败：' + e.message; return; }
    const got = r.rows || [];
    rows.push(...got);
    done = !!r.done;
    offset += got.length;
    if (prog) prog.textContent = `已评分 ${rows.length} / ${r.total || 0}…`;
    if (box) box.innerHTML = renderBatchRows(rows, Number(item.weight) || 100);
    if (!got.length) break;
  }
  if (prog) prog.textContent = `完成：共 ${rows.length} 名学生（逐行可改分，勾选后点「采纳选中」）`;
}

function renderBatchRows(rows, maxScore) {
  return '<table class="data-table"><thead><tr><th><input type="checkbox" id="aiSelAll"></th><th>学号</th><th>姓名</th><th>建议分</th><th>依据（摘要）</th><th>风险</th></tr></thead><tbody>'
    + rows.map((r, i) => `<tr>
      <td><input type="checkbox" class="ai-pick" data-i="${i}" ${r.score != null ? 'checked' : ''}></td>
      <td class="small">${esc(r.studentNo || '')}</td><td class="small">${esc(r.name || '')}</td>
      <td><input class="input sm ai-score-in" data-i="${i}" type="number" min="0" max="${Math.max(0, Number(maxScore) || 100)}" value="${r.score == null ? '' : r.score}" style="width:62px"></td>
      <td class="small">${esc(String(r.reason || r.error || '').slice(0, 120))}</td>
      <td class="small">${esc(String(r.risks || '').slice(0, 80))}</td>
    </tr>`).join('')
    + '</tbody></table>';
}

async function adoptSelected(item) {
  const rows = lastAiBatch || [];
  if (!rows.length) { toast('还没有建议结果', 'warn'); return false; }
  const picks = [...document.querySelectorAll('#aiBatchBox .ai-pick:checked')].map(cb => Number(cb.dataset.i));
  if (!picks.length) { toast('没有勾选任何学生', 'warn'); return false; }
  let ok = 0, bad = 0;
  for (const i of picks) {
    const r = rows[i]; if (!r) continue;
    const inp = document.querySelector('#aiBatchBox .ai-score-in[data-i="' + i + '"]');
    const val = inp && inp.value !== '' ? Number(inp.value) : r.score;
    if (val == null || Number.isNaN(val)) { bad++; continue; }
    try {
      await api('/api/gradebook/score', { method: 'POST', body: { userId: r.userId, stageKey: activeStage, itemKey: item.key, score: val } });
      ok++;
    } catch (e) { bad++; }
  }
  toast(`已采纳 ${ok} 名学生的分数${bad ? `（${bad} 条失败）` : ''}；可在打分表中继续手动修改`, 'ok');
  await load(false);
  return true;
}
async function onAiClick(e) {
  const bbtn = e.target.closest('[data-batch]');
  if (bbtn) {
    const it = (scheme.items || []).find(x => x.key === bbtn.dataset.batch);
    if (it) aiBatch(it);
    return;
  }
  const btn = e.target.closest('.ai-btn');
  if (!btn) return;
  const userId = Number(btn.dataset.aiUser);
  const itemKey = btn.dataset.aiItem;
  const stage = (scheme.stages || []).find(s => s.key === activeStage);
  btn.disabled = true; btn.textContent = '…';
  try {
    const r = await api('/api/grade/ai-suggest', { method: 'POST', body: { userId, itemKey, stageKey: activeStage, assignmentId: aiRefAssignmentId } });
    modal('AI 评分建议', `
      <p><b>${escapeAttr(r.itemTitle || '')}</b>　建议分：<span class="ai-score">${r.score}</span> / 100</p>
      <p class="small"><b>依据：</b>${escapeAttr(r.reason || '（无）')}</p>
      <p class="small"><b>风险提示：</b>${escapeAttr(r.risks || '无')}</p>
      <p class="small muted">AI 只给建议，采纳后才会写入分数；您可以自己改分。</p>`,
      [{
        label: '采纳并填入', primary: true, onClick: () => {
          const inp = document.querySelector('.score-in[data-user="' + userId + '"][data-item="' + itemKey + '"]');
          if (inp) { inp.value = String(r.score); inp.dispatchEvent(new Event('change', { bubbles: true })); }
          return true;
        }
      }]);
  } catch (err) {
    toast('AI 建议失败：' + err.message, 'err');
  } finally {
    btn.disabled = false; btn.textContent = 'AI';
  }
}

async function onScoreChange(e) {
  const inp = e.target.closest('.score-in');
  if (!inp) return;
  const body = {
    userId: Number(inp.dataset.user),
    stageKey: inp.dataset.stage,
    itemKey: inp.dataset.item,
    score: inp.value === '' ? '' : Number(inp.value)
  };
  try {
    await api('/api/gradebook/score', { method: 'POST', body });
    // 只重算当前行的汇总，避免整表重绘打断连续录入
    const r = await api('/api/gradebook');
    scheme = r.scheme;
    students = r.students || [];
    const keepScroll = box_scroll();
    renderTable();
    restore_scroll(keepScroll);
  } catch (err) { toast('保存分数失败：' + err.message, 'err'); }
}

function box_scroll() { const b = $('#gradeTable'); return b ? b.scrollTop : 0; }
function restore_scroll(v) { const b = $('#gradeTable'); if (b) b.scrollTop = v; }

function onTableClick(e) {
  const subBtn = e.target.closest('[data-submit]');
  if (subBtn) {
    const st = students.find(s => s.id === Number(subBtn.dataset.submit));
    if (st) previewStudentSubmission(st);
    return;
  }
  const btn = e.target.closest('[data-detail]');
  if (!btn) return;
  const st = students.find(s => s.id === Number(btn.dataset.detail));
  if (st) showDetail(st);
}

/* 在成绩册里直接预览学生本环节的最新提交，便于当场对照打分。
 * 数据源与"提交批改"页完全相同（submissions），不引入第二套记录。 */
async function previewStudentSubmission(st) {
  const problemId = String(activeStage || '').replace(/^p:/, '');
  if (!problemId) { toast('请先选择一个实验环节', 'warn'); return; }
  const wrap = el('div', { class: 'md small' });
  modal('提交预览 · ' + (st.name || st.username) + ' · ' + problemTitleOf(problemId), wrap, [{ label: '关闭' }]);
  wrap.textContent = '加载中…';
  try {
    // 列表接口按实验返回全部提交，取该学生版本号最高的一条
    const r = await api('/api/teacher/submissions?problemId=' + encodeURIComponent(problemId));
    const mine = (r.submissions || []).filter(x => x.userId === st.id || x.user_id === st.id)
      .sort((a, b) => (b.revision || 1) - (a.revision || 1));
    const latest = mine[0];
    if (!latest) { wrap.textContent = '该学生在本实验还没有提交记录。'; return; }
    const d = await api('/api/teacher/submissions/' + latest.id);
    const s = d.submission;
    const cut = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) + '\n…（已截断）' : t; };
    wrap.innerHTML = `
      <p>${esc(s.name || s.username)} · ${esc(s.className || '')} · 第 ${s.revision} 版 · ${esc(s.updatedAt || s.submittedAt || '')}</p>
      <div class="submit-summary">
        <div><b>代码</b>${s.code ? '已提交' : '未提交'}</div>
        <div><b>原理图</b>${s.schematic ? '已提交' : '未提交'}</div>
        <div><b>报告</b>${s.report ? String(s.report).replace(/\s/g, '').length + ' 字' : '未提交'}</div>
      </div>
      <p class="small" style="margin-top:8px"><b>代码</b></p>
      <pre class="code-block">${esc(cut(s.code || '（无）', 6000))}</pre>
      <p class="small"><b>报告</b></p>
      <pre class="code-block">${esc(cut(s.report || '（无）', 4000))}</pre>
      ${s.comment ? `<div class="diag-item ok"><b>教师评语</b>${esc(s.comment)}</div>` : ''}`;
  } catch (err) { wrap.textContent = '加载失败：' + err.message; }
}

function problemTitleOf(id) {
  try { return (scheme.stages || []).find(x => x.key === 'p:' + id)?.title || id; } catch { return id; }
}

function showDetail(st) {
  const stages = scheme.stages || [];
  const items = scheme.items || [];
  const lines = stages.map(s => {
    const ss = st.stageScores[s.key];
    const cells = items.map(it => {
      const v = st.scores[`${s.key}|${it.key}`];
      return `${it.title} ${v == null ? '—' : v}`;
    }).join('　');
    return `${stageDisplayTitle(s)}（权重 ${s.weight}）：${ss == null ? '未评分' : ss}　｜　${cells}`;
  }).join('\n');
  const wrap = el('div', {}, [
    el('p', { text: `学生：${st.name || ''}　${st.studentNo || st.username}` }),
    el('pre', { class: 'small', style: 'white-space:pre-wrap;line-height:1.7;margin:0' , text: lines }),
    el('p', { class: 'small', text: `总评：${st.total == null ? '未评' : st.total}　${st.pass ? '及格' : (st.pass === false ? '不及格' : '')}` })
  ]);
  modal('成绩详情', wrap, [{ label: '关闭', primary: true }]);
}

/* ---------------- 导出 ---------------- */
function exportCsv() {
  if (!students.length) return toast('没有可导出的数据', 'warn');
  const stages = scheme.stages || [];
  const items = scheme.items || [];
  const head = ['班级', '学号', '姓名'];
  for (const s of stages) for (const it of items) head.push(`${stageDisplayTitle(s)}-${it.title}`);
  head.push('总评', '是否及格');

  const lines = [head.join(',')];
  for (const st of students) {
    const row = [st.className || '', st.studentNo || st.username, st.name || ''];
    for (const s of stages) for (const it of items) {
      const v = st.scores[`${s.key}|${it.key}`];
      row.push(v == null ? '' : v);
    }
    row.push(st.total == null ? '' : st.total);
    row.push(st.pass == null ? '' : (st.pass ? '及格' : '不及格'));
    lines.push(row.join(','));
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `成绩册_${new Date().toLocaleDateString('zh-CN').replace(/\//g, '-')}.csv`;
  document.body.append(a); a.click(); a.remove();
  toast('已导出 CSV', 'ok');
}
