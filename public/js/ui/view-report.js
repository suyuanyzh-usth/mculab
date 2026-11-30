/*
 * view-report.js — 实验报告视图
 * AI 依据「代码 + 原理图 + 波形统计 + 调试记录」生成报告草稿；学生补充心得后提交。
 */
import { $, el, api, state, toast, esc, fmtDur, md, setView, modal, closeModal, confirmBox } from './core.js';
import { exportSchematicJpeg, exportSchematicPdf, exportCodeZip, exportReportDocx, exportText } from './exports.js';
import { cloudConfigured } from './cloud-config.js';
import { cloudChat, REPORT_SYSTEM, reportPrompt } from './cloud-llm.js';

let current = null;     // {id, content, status}

export function init() {
  $('#btnGenReport').addEventListener('click', generate);
  $('#btnLoadReport').addEventListener('click', loadSaved);
  $('#btnSaveReport').addEventListener('click', () => save(false));
  $('#btnSubmitReport').addEventListener('click', () => save(true));
  $('#btnExportReport').addEventListener('click', exportMd);

  $('#reportProblem').addEventListener('change', () => {
    current = null;
    loadSaved(true);
    loadSubmission();
  });
}

export async function show() {
  fillProblems();
  renderEvidence();
  if (!current) await loadSaved(true);
  loadSubmission();
}

function fillProblems() {
  const sel = $('#reportProblem');
  const keep = sel.value;
  sel.innerHTML = '';
  for (const p of state.problems) sel.append(el('option', { value: p.id, text: p.title }));
  if (keep) sel.value = keep;
  else if (state.problem) sel.value = state.problem.id;
}

function selectedProblem() {
  const id = $('#reportProblem').value || state.problem?.id;
  return state.problems.find(p => p.id === id) || state.problem || null;
}

function renderEvidence() {
  const e = state.evidence;
  const box = $('#reportEvidence');
  const rows = [
    ['编译结果', e.compileOk ? `成功 · ${e.hexSize} 字节` : '尚无成功编译'],
    ['编译时间', e.compileAt ? new Date(e.compileAt).toLocaleString('zh-CN') : '—'],
    ['仿真周期', e.simCycles ? e.simCycles.toLocaleString() + ' 个机器周期（' + fmtDur(e.simCycles / 921600 * 1e6) + '）' : '—'],
    ['引脚跳变', e.portEvents ? e.portEvents.toLocaleString() + ' 次' : '—'],
    ['接线诊断', e.diag ? `${e.diag.errors ? e.diag.errors + ' 个错误' : '通过'}（共 ${e.diag.count} 条）` : '—'],
    ['串口记录', e.serialLog ? e.serialLog.length + ' 字符' : '—']
  ];
  box.innerHTML = rows.map(([k, v]) => `<div class="ev-item"><b>${esc(k)}</b><div>${esc(v)}</div></div>`).join('')
    + `<p class="small muted" style="margin-top:8px">生成草稿时，以上素材与当前代码、原理图网表会一并发送给分析引擎（离线模式下由本地规则生成）。</p>`;

  $('#reportMeta').innerHTML = current
    ? `<span>状态：<b>${current.status === 'submitted' ? '已提交' : '草稿'}</b></span>
       <span>更新：${new Date(current.updated_at || Date.now()).toLocaleString('zh-CN')}</span>
       <span>字数：${($('#reportEditor').value || '').length}</span>`
    : '<span class="muted">尚未生成或载入报告</span>';
}

async function generate() {
  const p = selectedProblem();
  if (!p) return toast('请先选择实验题目', 'warn');
  const btn = $('#btnGenReport');
  btn.classList.add('busy');
  const code = state.code || (state.cm ? state.cm.getValue() : '');
  const schematic = state.sch ? summarizeSchematic(state.sch) : null;
  let content = null, offline = false;

  // ① 优先走云服务大模型（无需教师配置 API 密钥）
  if (cloudConfigured()) {
    try {
      const r = await cloudChat({
        system: REPORT_SYSTEM,
        user: reportPrompt({ title: p.title, statement: p.statement, code, evidence: state.evidence, schematic })
      });
      content = r.text;
    } catch (e) {
      toast('云端 AI 暂不可用（' + e.message + '），改用服务端生成', 'warn', 5000);
    }
  }

  // ② 回退：服务端（大模型或离线模板）
  if (!content) {
    try {
      const r = await api('/api/reports/generate', {
        method: 'POST',
        body: { problemId: p.id, title: p.title, code, hex: state.hex || '', evidence: state.evidence, schematic }
      });
      content = r.content || '';
      offline = !!r.offline;
    } catch (e) {
      toast('生成失败：' + e.message, 'err');
      btn.classList.remove('busy');
      return;
    }
  }

  try {
    $('#reportEditor').value = content || '';
    current = { id: current?.id || null, status: 'draft', updated_at: Date.now() };
    renderEvidence();
    toast(offline ? '已用离线模板生成草稿' : 'AI 草稿已生成，请补充心得体会', 'ok');
    setView('report');
  } finally { btn.classList.remove('busy'); }
}

function summarizeSchematic(sch) {
  if (!sch) return null;
  const mcu = sch.parts.find(p => p.def.isMcu);
  const nets = sch.netlist.nets.filter(n => n.members.length > 1).length;
  const used = {};
  for (const p of sch.parts) used[p.label] = (used[p.label] || 0) + 1;
  return {
    mcu: mcu?.props?.model || '—',
    parts: used,
    wires: sch.wires.length,
    nets,
    diagnostics: (sch.diagnostics || []).map(i => ({ level: i.level, code: i.code, msg: i.msg }))
  };
}

async function loadSaved(silent = false) {
  const p = selectedProblem();
  if (!p) return;
  try {
    const r = await api('/api/reports?problemId=' + encodeURIComponent(p.id));
    if (r.report) {
      current = r.report;
      $('#reportEditor').value = r.report.content || '';
      renderEvidence();
      if (!silent) toast('已载入已保存的报告', 'ok');
    } else if (!silent) {
      toast('该实验还没有保存过的报告', 'warn');
    }
  } catch (e) { if (!silent) toast(e.message, 'err'); }
}

async function save(submit) {
  const p = selectedProblem();
  if (!p) return toast('请先选择实验题目', 'warn');
  const content = $('#reportEditor').value.trim();
  if (!content) return toast('报告内容为空', 'warn');
  const btn = submit ? $('#btnSubmitReport') : $('#btnSaveReport');
  btn.classList.add('busy');
  try {
    const r = await api('/api/reports', {
      method: 'POST',
      body: {
        id: current?.id || null,
        problemId: p.id,
        title: p.title,
        content,
        status: submit ? 'submitted' : 'draft',
        evidence: state.evidence
      }
    });
    current = { ...(current || {}), id: r.id, status: submit ? 'submitted' : 'draft', updated_at: Date.now() };
    renderEvidence();
    toast(submit ? '报告已提交给教师' : '已保存草稿', 'ok');
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
  finally { btn.classList.remove('busy'); }
}

/* ================================================================ 实验提交
 * 学生点「提交本次实验」时，把三样东西一起交上去：代码工程、原理图、报告。
 * 提交后这里变成"回看 + 导出"面板：能看到第几版、教师评分与评语，
 * 也能把原理图导成 JPEG/PDF、代码导成 zip、报告导成 docx。
 */
let subState = { submission: null, policy: { allowResubmit: true, maxResubmit: 0 }, canEdit: true, remain: -1 };

async function loadSubmission() {
  const p = selectedProblem();
  const box = $('#submissionBox');
  if (!box) return;
  if (!p) { box.innerHTML = '<p class="muted">先选一个实验。</p>'; return; }
  try {
    const r = await api('/api/submissions/' + encodeURIComponent(p.id));
    subState = { submission: r.submission, policy: r.policy, canEdit: r.canEdit, remain: r.remain };
  } catch (e) {
    box.innerHTML = `<p class="muted">提交状态获取失败：${esc(e.message)}</p>`;
    return;
  }
  renderSubmission();
}

function renderSubmission() {
  const box = $('#submissionBox');
  const p = selectedProblem();
  if (!box || !p) return;
  const s = subState.submission, pol = subState.policy;
  const st = s?.status || (s ? 'submitted' : '');
  const revText = !s ? '<span class="tag">尚未提交</span>'
    : st === 'returned' ? '<span class="tag warn">已打回，待修改</span>'
      : st === 'graded' ? `<span class="tag basic">已批阅${s.score != null ? ' · ' + s.score + ' 分' : ''}</span>`
        : `<span class="tag basic">已提交（第 ${s.revision} 版）</span>`;
  const time = s ? `<div class="muted">最后提交：${esc(s.updated_at || s.submitted_at || '')}</div>` : '';
  let policyText = '';
  if (st === 'returned') policyText = '教师已打回，修改后重新提交即可（打回不受次数限制）。';
  else if (st === 'graded') policyText = '已批阅，提交已锁定。如需修改请联系教师打回。';
  else if (!pol.allowResubmit) policyText = '教师已关闭重复提交：提交后不能再改。';
  else if (pol.maxResubmit > 0) policyText = `最多可修改 ${pol.maxResubmit} 次` + (s ? `，还剩 ${Math.max(0, pol.maxResubmit - (s.revision - 1))} 次` : '');
  else policyText = '允许修改，次数不限';

  box.innerHTML = `
    <div class="row wrap" style="gap:6px;align-items:center">${revText}</div>
    ${time}
    ${st === 'returned' && s.returnReason ? `<div class="diag-item err" style="margin-top:6px"><b>教师打回原因</b>${esc(s.returnReason)}</div>` : ''}
    ${s && s.comment ? `<div class="diag-item ok" style="margin-top:6px"><b>教师评语</b>${esc(s.comment)}</div>` : ''}
    <div class="small muted" style="margin-top:6px">${esc(policyText)}</div>
    <div class="row wrap" style="gap:6px;margin-top:8px">
      <button class="btn primary sm" data-sub="submit" ${subState.canEdit ? '' : 'disabled'}>
        ${st === 'returned' ? '修改后重新提交' : s ? '更新提交' : '提交本次实验'}
      </button>
      ${s ? '<button class="btn sm" data-sub="view">查看已提交内容</button>' : ''}
    </div>
    <div class="panel-head" style="padding:10px 0 4px"><h2 style="font-size:12px">导出</h2></div>
    <div class="row wrap" style="gap:6px">
      <button class="btn sm" data-exp="jpg">原理图 JPEG</button>
      <button class="btn sm" data-exp="pdf">原理图 PDF</button>
      <button class="btn sm" data-exp="zip">代码 ZIP</button>
      <button class="btn sm" data-exp="docx">报告 DOCX</button>
      <button class="btn sm" data-exp="md">报告 Markdown</button>
    </div>
    <p class="small muted" style="margin:8px 0 0">导出用的是<b>当前</b>编辑器里的内容（不是上次提交的快照），方便随时交作业。</p>
  `;

  const bSub = box.querySelector('[data-sub="submit"]');
  if (bSub) bSub.addEventListener('click', () => submitWork(bSub));
  const bView = box.querySelector('[data-sub="view"]');
  if (bView) bView.addEventListener('click', viewSubmission);
  box.querySelectorAll('[data-exp]').forEach(b => b.addEventListener('click', () => doExport(b.dataset.exp)));
}

/** 收集当前工程 / 原理图 / 报告，提交给服务端 */
async function submitWork(btnEl) {
  const p = selectedProblem();
  if (!p) return toast('请先选择实验题目', 'warn');
  const report = ($('#reportEditor')?.value || '').trim();
  const files = (state.files || []).map(f => ({ name: f.name, content: f.content }));
  const code = (state.cm ? state.cm.getValue() : state.code) || '';
  const sch = state.sch;
  const hasSch = !!(sch && sch.parts && sch.parts.length);
  if (!report && !code.trim()) return toast('代码和报告都还是空的，没有可提交的内容', 'warn');
  const ok = await confirmBox('提交本次实验',
    `将提交：${files.length || 1} 个代码文件、${hasSch ? sch.parts.length + ' 个元件的原理图' : '（无原理图）'}、报告 ${report.length} 字。\n\n${subState.canEdit ? '提交后' + (subState.policy.allowResubmit ? '仍可修改' : '不能再修改') : '当前不可修改'}，确定提交吗？`,
    '提交');
  if (!ok) return;
  const btn = btnEl || null;
  if (btn) btn.classList.add('busy');
  try {
    const r = await api('/api/submissions/' + encodeURIComponent(p.id), {
      method: 'POST',
      body: {
        code,
        files,
        schematic: hasSch ? JSON.stringify(sch.toJSON()) : '',
        report
      }
    });
    toast(`已提交（第 ${r.revision} 版）`, 'ok', 4000);
    await loadSubmission();
  } catch (e) {
    toast('提交失败：' + e.message, 'err', 6000);
  } finally {
    if (btn) btn.classList.remove('busy');
  }
}

/** 只读查看已提交的快照 */
function viewSubmission() {
  const s = subState.submission;
  if (!s) return;
  const wrap = el('div', { class: 'md small' });
  let files = [];
  try { files = typeof s.files === 'string' ? JSON.parse(s.files || '[]') : (s.files || []); } catch { files = []; }
  wrap.innerHTML = `
    <div class="small muted">第 ${s.revision} 版 · 提交于 ${esc(s.updated_at || s.submitted_at || '')}${s.graded_at ? ' · 已批阅' : ''}</div>
    ${s.score != null ? `<p><b>得分：</b>${s.score}</p>` : ''}
    ${s.comment ? `<p><b>教师评语：</b>${esc(s.comment)}</p>` : ''}
    <h3>代码（${files.length || 1} 个文件）</h3>
    ${(files.length ? files : [{ name: '主文件', content: s.code || '' }]).map(f => `
      <div class="small"><b>${esc(f.name)}</b></div>
      <pre class="code-preview">${esc(f.content || '')}</pre>`).join('')}
    <h3>实验报告</h3>
    <div>${md(s.report || '（未提交报告）')}</div>`;
  modal('我的提交 · ' + (selectedProblem()?.title || ''), wrap, [{ label: '关闭', primary: true }]);
}

/** 导出：原理图 / 代码 / 报告 */
async function doExport(kind) {
  const p = selectedProblem();
  const svg = document.getElementById('schCanvas');
  try {
    if (kind === 'jpg' || kind === 'pdf') {
      if (!state.sch || !state.sch.parts.length) return toast('原理图还是空的，先去「原理图」里画好再导出', 'warn');
      if (kind === 'jpg') { await exportSchematicJpeg(svg, (p?.id || '原理图')); toast('已导出 JPEG', 'ok'); }
      else { await exportSchematicPdf(svg, (p?.id || '原理图')); toast('已导出 PDF', 'ok'); }
      return;
    }
    if (kind === 'zip') {
      const files = (state.files || []).map(f => ({ name: f.name, content: f.content }));
      if (!files.length) return toast('还没有代码文件', 'warn');
      exportCodeZip(files, p?.id || 'project');
      toast('已导出代码 ZIP', 'ok');
      return;
    }
    const report = ($('#reportEditor')?.value || '').trim();
    if (!report) return toast('报告还是空的', 'warn');
    if (kind === 'md') {
      exportText(`${p?.id || 'report'}_实验报告.md`, report);
      toast('已导出 Markdown', 'ok');
      return;
    }
    exportReportDocx({
      title: p ? p.title : '实验报告',
      meta: [
        { k: '班级', v: state.user?.className || '' },
        { k: '姓名', v: state.user?.name || state.user?.username || '' },
        { k: '学号', v: state.user?.studentNo || '' },
        { k: '导出时间', v: new Date().toLocaleString('zh-CN') }
      ],
      body: report,
      filename: `${p?.id || 'report'}_实验报告.docx`
    });
    toast('已导出 DOCX', 'ok');
  } catch (e) {
    toast('导出失败：' + e.message, 'err', 6000);
  }
}

function exportMd() {
  const p = selectedProblem();
  const content = $('#reportEditor').value;
  if (!content.trim()) return toast('报告为空', 'warn');
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: (p?.id || 'report') + '_实验报告.md' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已导出 Markdown', 'ok');
}
