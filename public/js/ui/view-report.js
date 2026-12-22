/*
 * view-report.js — 实验报告视图
 * AI 依据「代码 + 原理图 + 波形统计 + 调试记录」生成报告草稿；学生补充心得后提交。
 */
import { $, el, api, state, toast, esc, fmtDur, md, setView, modal, closeModal, confirmBox } from './core.js';
import { exportSchematicJpeg, exportSchematicPdf, exportCodeZip, exportReportDocx, exportText } from './exports.js';
import { buildSubmissionPayload, hasRealWork } from './submit-work.js';
import { submissionBodyHtml, bindSimPlayback } from './submission-view.js';
import { schematicExportBox } from './schematic-image.js';
import { markdownToHtml, htmlToMarkdown } from './report-doc.js';
import { cloudConfigured } from './cloud-config.js';
import { cloudChat, REPORT_SYSTEM, reportPrompt } from './cloud-llm.js';

let current = null;     // {id, content, status}

/* 编辑器是 contenteditable：读内容要走 htmlToMarkdown，写内容要走 markdownToHtml */
function getReportMd() {
  const el = $('#reportEditor');
  if (!el) return '';
  return htmlToMarkdown(el).trim();
}
function setReportMd(md) {
  const el = $('#reportEditor');
  if (!el) return;
  el.innerHTML = markdownToHtml(md || '');
}

export function init() {
  $('#btnGenReport').addEventListener('click', generate);
  $('#btnLoadReport').addEventListener('click', loadSaved);
  $('#btnSaveReport').addEventListener('click', () => save(false));
  $('#btnSubmitReport').addEventListener('click', () => save(true));
  $('#btnExportReport').addEventListener('click', exportMd);
  // 编辑器已是"所见即所得"，预览默认收起；需要打印版式时再点开
  const panes0 = document.querySelector('.report-panes');
  if (panes0) panes0.classList.add('preview-off');
  const bPrev = $('#btnReportPreview');
  if (bPrev) bPrev.textContent = '显示预览';
  $('#btnReportPreview').addEventListener('click', togglePreview);
  const repEd = $('#reportEditor');
  if (repEd) {
    repEd.addEventListener('input', () => { schedulePreview(); scheduleAutoSave(); });
  }
  $('#btnPrintPdf').addEventListener('click', printReport);
  const imgInp = $('#reportImageInput');
  if (imgInp) imgInp.addEventListener('change', () => { insertImages([...imgInp.files]); imgInp.value = ''; });
  // 直接 Ctrl+V 粘贴截图 —— 学生最常用的方式
  const ed = $('#reportEditor');
  if (ed) ed.addEventListener('paste', onPasteImage);
  refreshPreview();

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
  refreshPreview();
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
       <span>字数：${getReportMd().length}</span>`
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
    setReportMd(content || '');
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
      setReportMd(r.report.content || '');
      renderEvidence();
      refreshPreview();
      if (!silent) toast('已载入已保存的报告', 'ok');
    } else if (!silent) {
      toast('该实验还没有保存过的报告', 'warn');
    }
  } catch (e) { if (!silent) toast(e.message, 'err'); }
}

/* 自动保存草稿：避免学生没点「保存」就切页/刷新导致报告丢失 */
let autoSaveTimer = 0, autoSaving = false;
function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => autoSaveDraft(), 2500);
}
async function autoSaveDraft() {
  if (autoSaving) return;
  const p = selectedProblem();
  if (!p) return;
  const content = getReportMd();
  if (!content || content === (current?.content || '')) return;
  // 已被教师批阅的报告不能改，静默跳过
  if (current?.status === 'reviewed') return;
  autoSaving = true;
  try {
    const r = await api('/api/reports', {
      method: 'POST',
      body: { id: current?.id || null, problemId: p.id, title: p.title, content, status: 'draft', evidence: state.evidence }
    });
    current = { ...(current || {}), id: r.id, content, status: 'draft', updated_at: Date.now() };
    const hint = $('#reportImgHint');
    if (hint) hint.textContent = `已自动保存草稿 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
  } catch { /* 自动保存失败静默，不打断写作；手动保存会给出明确提示 */ }
  finally { autoSaving = false; }
}

async function save(submit) {
  const p = selectedProblem();
  if (!p) return toast('请先选择实验题目', 'warn');
  const content = getReportMd();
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
  const payload = await buildSubmissionPayload(p.id);
  const report = payload.report || '';
  const hasWork = hasRealWork(payload);
  if (!hasWork) return toast('代码和报告都还是空的，没有可提交的内容', 'warn');
  const fileCount = (payload.files || []).length || (payload.code ? 1 : 0);
  const partCount = payload.schematic ? (JSON.parse(payload.schematic).parts || []).length : 0;
  const ok = await confirmBox('提交本次实验',
    `将提交：${fileCount} 个代码文件、${partCount ? partCount + ' 个元件的原理图' : '（无原理图）'}、报告 ${report.length} 字，并附上当前仿真现象截图。\n\n${subState.canEdit ? '提交后' + (subState.policy.allowResubmit ? '仍可修改' : '不能再修改') : '当前不可修改'}，确定提交吗？`,
    '提交');
  if (!ok) return;
  const btn = btnEl || null;
  if (btn) btn.classList.add('busy');
  try {
    const r = await api('/api/submissions/' + encodeURIComponent(p.id), {
      method: 'POST',
      body: payload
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
  wrap.innerHTML = submissionBodyHtml(s, {
    headHtml: `<div class="small muted">第 ${s.revision} 版 · 提交于 ${esc(s.updated_at || s.submitted_at || '')}${s.graded_at ? ' · 已批阅' : ''}</div>
      ${s.score != null ? `<p><b>得分：</b>${s.score}</p>` : ''}
      ${s.comment ? `<p><b>教师评语：</b>${esc(s.comment)}</p>` : ''}
      ${s.returnReason ? `<div class="diag-item err"><b>打回原因</b>${esc(s.returnReason)}</div>` : ''}`
  });
  bindSimPlayback(wrap);
  modal('我的提交 · ' + (selectedProblem()?.title || ''), wrap, [{ label: '关闭', primary: true }]);
}

/** 导出：原理图 / 代码 / 报告 */
async function doExport(kind) {
  const p = selectedProblem();
  const svg = document.getElementById('schCanvas');
  try {
    if (kind === 'jpg' || kind === 'pdf') {
      if (!state.sch || !state.sch.parts.length) return toast('原理图还是空的，先去「原理图」里画好再导出', 'warn');
      /*
       * 按"元件实际占的范围"导出，而不是当前画布视口：
       * 学生缩放/平移过之后，视口只框住局部，直接导出就会裁掉半张图。
       */
      const box = schematicExportBox(state.sch);
      if (kind === 'jpg') { await exportSchematicJpeg(svg, (p?.id || '原理图'), { bounds: box }); toast('已导出 JPEG', 'ok'); }
      else { await exportSchematicPdf(svg, (p?.id || '原理图'), { bounds: box }); toast('已导出 PDF', 'ok'); }
      return;
    }
    if (kind === 'zip') {
      const files = (state.files || []).map(f => ({ name: f.name, content: f.content }));
      if (!files.length) return toast('还没有代码文件', 'warn');
      exportCodeZip(files, p?.id || 'project');
      toast('已导出代码 ZIP', 'ok');
      return;
    }
    const report = getReportMd();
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

/* ================================================================ 插图与预览
 * 报告正文是 Markdown，图片以 data URL 内嵌（![说明](data:image/jpeg;base64,...)）。
 * 这样存库、导出 docx、打印 PDF 都只需要处理一种形式，不依赖任何图床。
 */
function onPasteImage(e) {
  const items = [...(e.clipboardData?.items || [])];
  const files = items.filter(it => it.type.startsWith('image/')).map(it => it.getAsFile()).filter(Boolean);
  if (!files.length) return;           // 纯文字粘贴走默认行为
  e.preventDefault();
  insertImages(files);
}

/**
 * 插入图片：直接在光标处插入 <img>（所见即所得，正文里不再有 base64 代码）。
 * 走 execCommand('insertHTML') 而非改 innerHTML —— 前者保留撤销栈。
 * 截图以 PNG 无损保存（文字才不糊），超过 1.2MB 才退回 JPEG。
 */
async function insertImages(files) {
  if (!files.length) return;
  const ed = $('#reportEditor');
  let added = 0;
  for (const f of files) {
    try {
      const { dataUrl, w, h } = await shrinkImage(f, 1800, 0.92);
      const maxW = Math.min(w, 720);
      ed.focus();
      const html = `<img src="${dataUrl}" data-w="${w}" data-h="${h}" style="width:${maxW}px">`;
      const ok = document.execCommand('insertHTML', false, html + '<p><br></p>');
      if (!ok) {
        const div = document.createElement('div');
        div.innerHTML = html;
        ed.append(div);
        const pad = document.createElement('p');
        pad.innerHTML = '<br>';
        ed.append(pad);
      }
      added++;
    } catch (err) {
      toast('图片处理失败：' + err.message, 'err');
    }
  }
  if (added) {
    refreshPreview();
    const hint = $('#reportImgHint');
    if (hint) hint.textContent = `已插入 ${added} 张图片`;
    toast(`已插入 ${added} 张图片（正文里直接可见，Ctrl+Z 可撤销）`, 'ok');
  }
}

function shrinkImage(file, maxSide = 1800, quality = 0.92) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('不是有效的图片'));
      img.onload = () => {
        const k = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * k));
        const h = Math.max(1, Math.round(img.height * k));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        /*
         * 截图优先存 PNG（无损）：文字与细线用 JPEG 再编码一次会明显发虚，
         * 这正是"导出后有点糊"的主要原因。只有 PNG 过大（>1.2MB）才退回 JPEG。
         */
        let dataUrl = cv.toDataURL('image/png');
        if (dataUrl.length > 1.2 * 1024 * 1024) dataUrl = cv.toDataURL('image/jpeg', quality);
        resolve({ dataUrl, w, h });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/** 实时预览：左边编辑、右边同步渲染，图片直接可见（不用再靠"切换预览"看效果） */
let previewTimer = 0;
function refreshPreview() {
  const pv = $('#reportPreview');
  if (!pv) return;
  const mdText = getReportMd();
  pv.innerHTML = mdText ? md(mdText) : '<p class="muted small">（右侧会实时显示渲染效果）</p>';
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, 220);
}

function togglePreview() {
  const panes = document.querySelector('.report-panes');
  const btn = $('#btnReportPreview');
  if (!panes) return;
  const off = panes.classList.toggle('preview-off');
  if (btn) btn.textContent = off ? '显示预览' : '隐藏预览';
  if (!off) refreshPreview();
}

/**
 * 导出 PDF：打开一个排版好的打印窗口，由浏览器"另存为 PDF"。
 * 为什么不用自研 PDF：中文字体必须嵌入字体子集，自研不现实；
 * 而浏览器打印出来的 PDF 中文、图片、分页都是对的，学生也不需要装任何东西。
 */
function printReport() {
  const p = selectedProblem();
  const content = getReportMd();
  if (!content) return toast('报告还是空的', 'warn');
  const w = window.open('', '_blank');
  if (!w) return toast('浏览器拦截了弹窗，请允许本站弹出窗口后重试', 'warn', 5000);
  const user = state.user || {};
  /*
   * 直接把渲染好的 HTML 写进去，不在新窗口里再跑脚本：
   * 少一层转义、也不会被弹窗的脚本策略挡住。图片已加载完再触发打印。
   */
  w.document.write(`<!doctype html><html><head><meta charset="utf-8">
    <title>${esc(p ? p.title : '实验报告')}</title>
    <style>
      body { font-family: "PingFang SC","Microsoft YaHei",serif; color:#1f2430; line-height:1.75; margin:32px; }
      h1 { font-size:20px; text-align:center; margin:0 0 6px; }
      .meta { text-align:center; color:#66707f; font-size:13px; margin-bottom:18px; }
      h2,h3 { margin:18px 0 8px; }
      img { max-width:100%; page-break-inside:avoid; margin:8px 0; border:1px solid #ddd; border-radius:4px; }
      pre, code { background:#f5f7fa; border-radius:4px; padding:2px 4px; font-family:Consolas,monospace; font-size:12.5px; }
      pre { padding:10px; overflow:auto; white-space:pre-wrap; }
      table { border-collapse:collapse; } td,th { border:1px solid #ccc; padding:4px 8px; }
      @media print { body { margin:12mm; } }
    </style></head><body>
    <h1>${esc(p ? p.title : '实验报告')}</h1>
    <div class="meta">${esc(user.className || '')} ${esc(user.name || user.username || '')}${user.studentNo ? ' · ' + esc(user.studentNo) : ''} · ${new Date().toLocaleDateString('zh-CN')}</div>
    ${md(content)}
    </body></html>`);
  w.document.close();
  w.onload = () => setTimeout(() => { try { w.focus(); w.print(); } catch { /* 用户可手动 Ctrl+P */ } }, 400);
}

function exportMd() {
  const p = selectedProblem();
  const content = getReportMd();
  if (!content.trim()) return toast('报告为空', 'warn');
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: (p?.id || 'report') + '_实验报告.md' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已导出 Markdown', 'ok');
}
