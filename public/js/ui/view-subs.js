/*
 * view-subs.js — 提交批改（教师）
 *
 * 为什么单独做一个视图：之前它只是"教师后台"里排在第五个的面板，
 * 位置在页面 1100px 以下，教师根本找不到"在哪里打回"。批改是教师每周
 * 都要做的事，值得有自己的页签。
 *
 * 能力：
 *   · 按实验 / 状态（待批·已打回·已批阅）/ 姓名学号 过滤
 *   · 查看完整提交（代码多文件、原理图摘要、报告）
 *   · 评分（0~100 + 评语）
 *   · 打回（必须写原因，学生端立刻看到并可继续修改）
 */
import { $, el, api, state, toast, esc, modal } from './core.js';
import { submissionBodyHtml, bindSimPlayback } from './submission-view.js';

let subs = [], policy = { allowResubmit: true, maxResubmit: 0 };
let filter = { problemId: '', status: 'all', kw: '' };
let loadedOnce = false;

export function init() {
  $('#btnRefreshSubs').addEventListener('click', () => load(true));
  $('#subProblemFilter').addEventListener('change', (e) => { filter.problemId = e.target.value; load(); });
  $('#subStatusFilter').addEventListener('change', (e) => { filter.status = e.target.value; render(); });
  const kw = $('#subSearch');
  if (kw) kw.addEventListener('input', () => { filter.kw = kw.value.trim().toLowerCase(); render(); });
  const box = $('#submissionList');
  if (box) box.addEventListener('click', onTableClick);
}

export function show() {
  fillProblemFilter();
  load();
}

function fillProblemFilter() {
  const sel = $('#subProblemFilter');
  if (!sel) return;
  const sig = (state.problems || []).map(p => p.id).join(',');
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.innerHTML = '<option value="">全部实验</option>';
    for (const p of state.problems || []) sel.append(el('option', { value: p.id, text: p.title }));
  }
  sel.value = filter.problemId || '';
}

async function load(announce = false) {
  const box = $('#submissionList');
  if (!box) return;
  try {
    const q = filter.problemId ? '?problemId=' + encodeURIComponent(filter.problemId) : '';
    const r = await api('/api/teacher/submissions' + q);
    subs = r.submissions || [];
    policy = r.policy || policy;
    loadedOnce = true;
    render();
    if (announce) toast(`已刷新：${subs.length} 条提交`, 'ok');
  } catch (e) {
    box.innerHTML = `<p class="muted small">提交列表加载失败：${esc(e.message)}</p>`;
  }
}

function subStatus(s) {
  const st = s.status || (s.gradedAt ? 'graded' : 'submitted');
  return st;
}

function render() {
  const box = $('#submissionList');
  const cards = $('#subStats');
  if (!box) return;

  if (!subs.length) {
    box.innerHTML = `<div class="empty-state" style="padding:26px 12px">
      <p><b>还没有学生提交</b></p>
      <p class="small muted">学生需要在「实验报告」页点「提交本次实验」，把代码 + 原理图 + 报告一起交上来。
      学生交完，这里就会出现记录，可评分或打回。</p>
    </div>`;
    if (cards) cards.innerHTML = '';
    return;
  }

  const cnt = { pending: 0, returned: 0, graded: 0 };
  for (const s of subs) cnt[subStatus(s) === 'graded' ? 'graded' : subStatus(s) === 'returned' ? 'returned' : 'pending']++;
  if (cards) {
    // 复用教师后台的 .stat-card 样式（类名必须一致，否则卡片没有底色和间距）
    const card = (label, value, color) => `<div class="stat-card"><div class="sv"${color ? ` style="color:${color}"` : ''}>${value}</div><div class="sl">${label}</div></div>`;
    cards.innerHTML = card('提交总数', subs.length)
      + card('待批', cnt.pending, 'var(--warn)')
      + card('已打回', cnt.returned)
      + card('已批阅', cnt.graded, 'var(--ok)')
      + card('修改策略', policy.allowResubmit ? (policy.maxResubmit > 0 ? '最多 ' + policy.maxResubmit + ' 次' : '不限次') : '已关闭');
  }

  const view = subs.filter(s => {
    if (filter.status !== 'all' && subStatus(s) !== (filter.status === 'pending' ? 'submitted' : filter.status)) return false;
    if (!filter.kw) return true;
    return `${s.name} ${s.username} ${s.studentNo} ${s.className}`.toLowerCase().includes(filter.kw);
  });

  if (!view.length) {
    box.innerHTML = '<p class="muted small">当前筛选下没有记录。</p>';
    return;
  }

  box.innerHTML = `<table class="data-table">
    <thead><tr>
      <th>学生</th><th>班级</th><th>实验</th><th>版本</th><th>状态</th><th>提交内容</th><th>更新时间</th><th>分数</th><th style="width:200px">操作</th>
    </tr></thead>
    <tbody>${view.map(s => `
      <tr>
        <td>${esc(s.name || s.username)}${s.studentNo ? '<span class="muted small"> · ' + esc(s.studentNo) + '</span>' : ''}</td>
        <td class="small">${esc(s.className || '')}</td>
        <td class="small">${esc(problemTitle(s.problemId))}</td>
        <td class="num">第 ${s.revision} 版</td>
        <td class="small">${statusTag(s)}</td>
        <td class="small">${contentChips(s)}</td>
        <td class="small">${esc(s.updatedAt || s.submittedAt || '')}</td>
        <td class="num">${s.score != null ? s.score : '<span class="muted">—</span>'}</td>
        <td>
          <button class="btn sm" data-act="view" data-id="${s.id}">查看</button>
          <button class="btn sm" data-act="grade" data-id="${s.id}">${s.gradedAt ? '改分' : '评分'}</button>
          <button class="btn sm ghost" data-act="return" data-id="${s.id}" title="退回给学生修改">打回</button>
        </td>
      </tr>`).join('')}</tbody>
  </table>`;
}

function statusTag(s) {
  const st = subStatus(s);
  if (st === 'returned') return '<span class="tag warn" title="已打回，等待学生修改">已打回</span>';
  if (st === 'graded') return '<span class="tag basic">已批阅</span>';
  return '<span class="tag">待批</span>';
}

/** 把"交了什么"压成几个小标签，列表里一眼能看到，不用点开预览 */
function contentChips(s) {
  const m = s.summary || {};
  const chips = [];
  if (s.hasCode || m.files) chips.push(`代码${m.files ? ' ' + m.files + ' 件' : ''}`);
  if (s.hasSchematic || m.parts) chips.push(`原理图${m.parts ? ' ' + m.parts + ' 元件' : ''}`);
  if (s.hasReport || m.reportLen) chips.push(`报告${m.reportLen ? ' ' + m.reportLen + ' 字' : ''}`);
  if (m.frames > 1) chips.push(`现象 ${m.frames} 帧`);
  if (!chips.length) return '<span class="muted">仅提交了任务</span>';
  return chips.map(c => `<span class="tag">${esc(c)}</span>`).join(' ');
}

function problemTitle(id) {
  return (state.problems || []).find(p => p.id === id)?.title || id;
}

function onTableClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = Number(b.dataset.id);
  if (b.dataset.act === 'view') viewSubmission(id);
  else if (b.dataset.act === 'grade') gradeSubmission(id);
  else if (b.dataset.act === 'return') returnSubmission(id);
}

/* ---------------------------------------------------------------- 查看 */
async function viewSubmission(id) {
  const wrap = el('div', { class: 'md small' });
  modal('学生提交', wrap, [
    { label: '关闭' },
    { label: '打回', onClick: () => { returnSubmission(id); } },
    { label: '评分', primary: true, onClick: () => { gradeSubmission(id); } }
  ]);
  let s = null;
  try {
    const r = await api('/api/teacher/submissions/' + id);
    s = r.submission;
    /*
     * 教师可能只想"扫一眼交没交"，不一定想看几百 KB 的代码。
     * 默认先给一张摘要卡（交了什么、多少字、几帧），点「加载预览」才渲染正文。
     */
    wrap.innerHTML = `
      <p>${esc(s.name || s.username)} · ${esc(s.className || '')} · ${esc(problemTitle(s.problemId))}</p>
      <p class="small muted">第 ${s.revision} 版 · 提交于 ${esc(s.updatedAt || s.submittedAt || '')}${s.status === 'returned' ? ' · 已打回' : s.gradedAt ? ' · 已批阅' : ''}</p>
      ${s.returnReason ? `<div class="diag-item err"><b>打回原因</b>${esc(s.returnReason)}</div>` : ''}
      ${s.comment ? `<div class="diag-item ok"><b>教师评语</b>${esc(s.comment)}</div>` : ''}
      <div class="submit-summary">
        <div><b>代码</b>${summaryNum(s, 'files')} 个文件</div>
        <div><b>原理图</b>${summaryNum(s, 'parts')} 个元件</div>
        <div><b>报告</b>${summaryNum(s, 'reportLen')} 字</div>
        <div><b>仿真现象</b>${(s.summary?.frames > 1) ? s.summary.frames + ' 帧（可播放）' : (s.evidence ? '1 帧截图' : '未记录')}</div>
        <div><b>编译</b>${s.summary?.compiled ? '通过' : '未通过/未编译'}</div>
      </div>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn primary sm" data-act="preview">加载预览</button>
        <span class="small muted">预览会渲染代码、原理图与仿真画面，内容较大</span>
      </div>
      <div class="js-detail"></div>`;
    const btn = wrap.querySelector('[data-act="preview"]');
    if (btn) btn.addEventListener('click', () => {
      const box = wrap.querySelector('.js-detail');
      box.innerHTML = submissionBodyHtml(s, { headHtml: '' });
      bindSimPlayback(box);
      btn.disabled = true;
      btn.textContent = '已加载';
    });
  } catch (e) {
    wrap.innerHTML = `<p class="muted">加载失败：${esc(e.message)}</p>`;
  }
}

function summaryNum(s, key) {
  const m = s.summary || {};
  if (m[key] != null && m[key] !== 0) return m[key];
  if (key === 'reportLen') return String(s.report || '').replace(/\s/g, '').length;
  if (key === 'files') return (s.code ? 1 : 0);
  return 0;
}

/* ---------------------------------------------------------------- 评分 */
/*
 * 批改页与成绩册共用同一份评分数据（grade_scores，权重满分制）。
 * 早期这里写 submissions.score（0–100），与成绩册的 grade_scores 完全脱节；
 * 现在改为多维打分：维度与成绩册一致，每格以权重为满分，允许只填其中几项。
 */
async function gradeSubmission(id) {
  let detail = null;
  try { detail = (await api('/api/teacher/submissions/' + id)).submission; } catch { }
  const problemId = detail?.problemId || '';
  const userId = detail?.userId || detail?.user_id || 0;
  let meta = { items: [], scores: {} };
  try {
    meta = await api('/api/teacher/submission-grade-items?problemId=' + encodeURIComponent(problemId) + '&userId=' + userId);
  } catch { }
  const items = meta.items || [];
  const cur = meta.scores || {};

  const wrap = el('div', { class: 'props-form' });
  wrap.append(el('p', { class: 'small muted',
    text: `${detail?.name || ''} · ${problemTitle(problemId)} · 第 ${detail?.revision || 1} 版` }));

  const inputs = {};
  if (items.length) {
    wrap.append(el('p', { class: 'small muted', text: '按成绩册维度打分，每格满分=该项权重；只填其中几项也可以，留空表示不评分。' }));
    for (const it of items) {
      const max = Math.max(0, Number(it.weight) || 0);
      const inp = el('input', { class: 'input', type: 'number', min: '0', max: String(max), step: '0.5', placeholder: '0~' + max });
      if (cur[it.key] != null) inp.value = String(cur[it.key]);
      inputs[it.key] = inp;
      wrap.append(el('label', {}, [`${it.title}（满分 ${max}）`]), inp);
    }
  } else {
    // 该实验尚未纳入成绩册环节时，回退到旧的单一总分（保持功能可用）
    const inp = el('input', { class: 'input', type: 'number', min: '0', max: '100', placeholder: '0~100，可留空' });
    if (detail?.score != null) inp.value = String(detail.score);
    inputs.__legacy = inp;
    wrap.append(el('p', { class: 'small muted', text: '该实验暂未纳入成绩册环节，可先按 0–100 记录总分。' }), el('label', {}, ['分数']), inp);
  }

  const cmtInp = el('textarea', { class: 'code-edit', rows: 3 });
  cmtInp.value = detail?.comment || '';
  wrap.append(el('label', {}, ['评语（学生端可见）']), cmtInp);

  modal('评分 · ' + problemTitle(problemId), wrap, [
    { label: '预览提交', onClick: () => { viewSubmission(id); } },
    { label: '取消' },
    {
      label: '保存评分', primary: true, onClick: async () => {
        try {
          if (items.length) {
            const scores = {};
            for (const it of items) scores[it.key] = inputs[it.key].value;
            await api('/api/teacher/submission-grade-items', { method: 'POST',
              body: { problemId, userId, scores } });
          } else {
            await api(`/api/teacher/submissions/${id}/grade`, { method: 'POST',
              body: { score: inputs.__legacy.value, comment: cmtInp.value } });
            return;   // 旧接口已保存评语
          }
          // 评语仍写 submissions（学生端展示位），与多维分数互不冲突
          await api(`/api/teacher/submissions/${id}/grade`, { method: 'POST',
            body: { score: '', comment: cmtInp.value } });
          toast('评分已保存（成绩册同步）', 'ok');
          await load();
        } catch (e) { toast(e.message, 'err'); return false; }
      }
    }
  ]);
}

/* ---------------------------------------------------------------- 打回 */
async function returnSubmission(id) {
  const wrap = el('div', { class: 'props-form' });
  const ta = el('textarea', {
    class: 'code-edit', rows: 4,
    placeholder: '例如：延时太短看不出流动，请把 delay_ms(200) 调大，并在报告里说明原因'
  });
  wrap.append(
    el('p', { class: 'small muted', text: '打回后学生可以继续修改并重新提交，且不受"修改次数"限制。请写清楚要改什么，学生端会原样看到。' }),
    ta
  );
  modal('打回给学生修改', wrap, [
    { label: '取消' },
    {
      label: '确定打回', primary: true, onClick: async () => {
        const reason = ta.value.trim();
        if (!reason) { toast('请填写打回原因', 'warn'); return false; }
        try {
          await api(`/api/teacher/submissions/${id}/return`, { method: 'POST', body: { reason } });
          toast('已打回，学生端可见', 'ok');
          await load();
        } catch (e) { toast(e.message, 'err'); return false; }
      }
    }
  ]);
}
