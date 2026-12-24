/*
 * view-problems.js — 实验题目视图
 * 左侧题目列表（可搜索），右侧题目详情（实验目的/接线要求/现象/评分点）。
 */
import { $, el, api, state, toast, md, bus, esc, setView, modal, closeModal, confirmBox, expTitleWithNo } from './core.js';
import { buildSubmissionPayload, hasRealWork } from './submit-work.js';

let loaded = false;

export function init() {
  const search = $('#problemSearch');
  /*
   * 搜索框被浏览器/密码管理器当成"账号输入框"自动填入用户名的问题。
   * 只靠 autocomplete="off" 挡不住（Chrome 对登录后的首个文本框尤其执着），
   * 所以输入框默认 readonly —— 只读字段不会被自动填充；用户一旦聚焦就解锁。
   * 每次进入本视图还会清空一次，避免上一轮的残留。
   */
  if (search) {
    search.addEventListener('focus', () => { search.readOnly = false; });
    search.addEventListener('blur', () => {
      if (!search.value.trim()) search.readOnly = true;
    });
    search.addEventListener('input', renderList);
  }
  $('#problemDetail').addEventListener('click', onDetailClick);
}

export async function show() {
  const search = $('#problemSearch');
  if (search) {
    if (search.value) { search.value = ''; }
    search.readOnly = true;
  }
  if (!loaded) await reload();
  else renderList();
  await loadAssignments();
  // 提交状态可能在「实验报告」页变过（提交/重交），进本页时重新拉一次
  subStateCache.clear();
  if (state.problem) {
    await ensureSubState(state.problem.id);
    renderAssignBanner(state.problem.id);
  }
}

export async function reload() {
  try {
    const r = await api('/api/problems');
    state.problems = r.problems || [];
    loaded = true;
    renderList();
    if (!state.problem && state.problems.length) selectProblem(state.problems[0].id);
    else if (state.problem) selectProblem(state.problem.id);
  } catch (e) {
    if (state.offline) {
      // 离线启动：不弹错误，直接在列表位置给出可执行指引
      $('#problemList').innerHTML = '<div class="empty">当前离线，题目列表暂不可用。<br>已加载过的页面、原理图与仿真仍可继续；<br>网络恢复后会自动刷新。</div>';
      return;
    }
    toast('题目加载失败：' + e.message, 'err');
  }
}

function diffClass(d) {
  if (/基础/.test(d)) return 'basic';
  if (/进阶/.test(d)) return 'mid';
  return 'adv';
}

function renderList() {
  const kw = ($('#problemSearch').value || '').trim().toLowerCase();
  const list = $('#problemList');
  list.innerHTML = '';
  const items = state.problems.filter(p =>
    !kw || (p.title + ' ' + (p.chapter || '') + ' ' + (p.statement || '')).toLowerCase().includes(kw));

  if (!items.length) { list.innerHTML = '<div class="empty">没有匹配的题目</div>'; return; }

  for (const p of items) {
    const idx = state.problems.indexOf(p) + 1;
    const node = el('div', {
      class: 'problem-item' + (state.problem && state.problem.id === p.id ? ' active' : ''),
      dataset: { id: p.id }
    }, [
      el('div', { class: 'pi-top' }, [
        el('span', { class: 'pi-title', text: expTitleWithNo(p.title, idx) }),
        p.solved ? el('span', { class: 'tag done', text: '已通过' }) : null
      ]),
      el('div', { class: 'pi-meta' }, [
        el('span', { class: 'tag ' + diffClass(p.difficulty), text: p.difficulty || '—' }),
        el('span', { text: p.chapter || '' }),
        p.published === false ? el('span', { class: 'tag warn', text: '未发布' }) : null
      ])
    ]);
    node.addEventListener('click', () => selectProblem(p.id));
    list.append(node);
  }
}

function selectProblem(id) {
  const p = state.problems.find(x => x.id === id);
  if (!p) return;
  state.problem = p;
  renderList();

  const tests = Array.isArray(p.tests) ? p.tests : [];
  const box = $('#problemDetail');
  box.classList.remove('empty-blue');   // 选中题目后去掉空白态的淡蓝底
  box.innerHTML = `
    <h3 style="font-size:15px;margin-bottom:2px">${esc(expTitleWithNo(p.title, state.problems.indexOf(p) + 1))}</h3>
    <div class="small muted" style="margin-bottom:10px">${esc(p.chapter || '')} · 难度 ${esc(p.difficulty || '')}</div>
    ${md(p.statement || '')}
    <h3 style="margin-top:16px">评分要点</h3>
    <ul>${tests.map(t => `<li>${esc(t.desc || t.kind)}</li>`).join('') || '<li class="muted">—</li>'}</ul>
    <div class="row wrap" style="margin-top:16px;gap:8px">
    ${(isTeacher() || p.showCode !== false) ? `
      <button class="btn primary sm" id="pdLoadStarter">载入起始代码并打开 IDE</button>` : ''}
    ${(isTeacher() || p.showSchematic !== false) ? `
      <button class="btn sm" id="pdLoadPreset">载入对应预设电路</button>` : ''}
      <button class="btn sm" id="pdOpenSim">直接进入仿真</button>
    </div>
    ${(isTeacher() || (p.showCode !== false && p.showSchematic !== false)) ? '' : `<p class="small warn-text" style="margin-top:8px">教师未公开本实验的${p.showCode === false && p.showSchematic === false ? '程序代码与预设原理图' : (p.showCode === false ? '程序代码' : '预设原理图')}——请按题目要求自行${p.showCode === false && p.showSchematic === false ? '编写代码、搭建电路' : (p.showCode === false ? '编写代码' : '搭建电路')}。</p>`}
    <p class="small muted" style="margin-top:10px">建议流程：读题 → 载入起始代码 → 编写/编译 → 载入预设电路 → 仿真观察 → 用仪器看时序 → 生成实验报告。</p>
    ${isTeacher() ? `
    <div class="teacher-edit-box">
      <div class="row wrap" style="gap:8px;align-items:center">
        <b>教师：维护本实验的预设</b>
        ${p.edited ? '<span class="tag basic">已修改过</span>' : '<span class="tag">仓库默认版</span>'}
        <span class="small muted">${p.updatedAt ? '更新于 ' + esc(p.updatedAt) : ''}</span>
        <label class="inline" style="margin-left:auto">
          <input type="checkbox" id="pdPublished" ${p.published !== false ? 'checked' : ''}> 对学生发布
        </label>
        <label class="inline" style="margin-left:12px" title="仅控制本实验题目的起始/参考代码公开，不影响实验任务里的同名开关">
          <input type="checkbox" id="pdShowCode" ${p.showCode !== false ? 'checked' : ''}> 公开程序代码
        </label>
        <label class="inline" style="margin-left:12px" title="仅控制本实验题目的预设原理图公开，不影响实验任务里的同名开关">
          <input type="checkbox" id="pdShowSchematic" ${p.showSchematic !== false ? 'checked' : ''}> 公开预设原理图
        </label>
      </div>
      <p class="small muted" style="margin:6px 0 0">
        两项开关相互独立，且只作用于「实验题目」层；「实验任务」里另有独立开关，两层都允许时学生才能载入对应内容。
      </p>
      <div class="row wrap" style="gap:8px;margin-top:6px">
        <button class="btn sm" id="pdEditStatement">编辑题目要求</button>
        <button class="btn sm ghost" id="pdResetContent">恢复默认预设</button>
        ${((p.presetDraft && p.presetDraft.trim()) || (p.starterDraft && p.starterDraft.trim())) ? `
          <span class="tag warn">有未发布的草稿</span>
          <button class="btn sm primary" id="pdPublishDraft">发布草稿给学生</button>
          <button class="btn sm ghost" id="pdDiscardDraft">丢弃草稿</button>` : ''}
      </div>
      <p class="small muted" style="margin:6px 0 0">
        改预设请到「代码 IDE」或「原理图」页：改完工具栏的
        <b>保存为预设代码</b> / <b>保存为预设原理图</b> 可选「只保存草稿」（学生看不到）或「保存并发布」（立即生效）。有草稿时可在上方一键发布或丢弃。
      </p>
    </div>` : ''}
  `;
  renderAssignBanner(p.id);
  // 提交状态是异步的：先按"未知"渲染一次，拿到数据后再刷新这张卡
  ensureSubState(p.id).then(() => { if (state.problem?.id === p.id) renderAssignBanner(p.id); });
}

/* ================================================================ 实验任务横幅
 * 教师发布的实验要求会出现在题目详情上方；「开始实验」记录首次打开时间，
 * 「提交本次实验」记录结束时间，两者之差即教师端看到的用时。
 */
let myAssignments = [];

async function loadAssignments() {
  try {
    const r = await api('/api/assignments');
    myAssignments = r.assignments || [];
  } catch { myAssignments = []; }
}

/** 每个实验的提交状态缓存：pid -> { submission, policy, canEdit, remain } */
const subStateCache = new Map();

async function ensureSubState(pid) {
  if (subStateCache.has(pid)) return subStateCache.get(pid);
  try {
    const r = await api('/api/submissions/' + encodeURIComponent(pid));
    subStateCache.set(pid, { submission: r.submission, policy: r.policy, canEdit: r.canEdit, remain: r.remain });
    return subStateCache.get(pid);
  } catch {
    subStateCache.set(pid, { submission: null, policy: null, canEdit: true, remain: -1 });
    return subStateCache.get(pid);
  }
}

/**
 * 收集"这次要交的东西"。
 * 只在内容确实属于当前实验时才带上去 —— 否则会把上一个实验的代码交到这道题下。
 */
function collectWork(pid) {
  const out = {};
  const projPid = state.project?.problemId || state.pendingProblem || null;
  if (!projPid || projPid === pid) {
    if (Array.isArray(state.files) && state.files.length) {
      out.files = state.files.map(f => ({ name: f.name, content: f.content || '' }));
      out.code = out.files[0]?.content || '';
    } else if (state.cm) {
      out.code = state.cm.getValue();
    }
  }
  if (state.sch && state.sch.parts && state.sch.parts.length && (!state.circuitProblem || state.circuitProblem === pid)) {
    out.schematic = JSON.stringify(state.sch.toJSON());
  }
  const rp = $('#reportProblem');
  if (rp && (!rp.value || rp.value === pid)) out.report = ($('#reportEditor')?.value || '').trim();
  return out;
}

function renderAssignBanner(problemId) {
  const box = $('#assignBanner');
  if (!box) return;
  const a = myAssignments.find(x => x.problemId === problemId && (x.published || x.published === undefined));
  if (!a) { box.classList.add('hidden'); box.innerHTML = ''; return; }

  const now = Date.now();
  const inWindow = a.open;
  const status = a.submittedAt ? '已提交' : (a.openedAt ? '进行中' : '未开始');
  const cache = subStateCache.get(problemId);
  const sub = cache?.submission || null;
  const st = sub?.status || (sub ? 'submitted' : '');
  const canEdit = cache ? cache.canEdit : true;

  /*
   * 关键：把"交到哪儿、改在哪儿"写在这张卡上。
   * 学生以前点完「提交本次实验」就再也找不到入口，只能干瞪眼。
   */
  let subLine = '';
  let mainBtn = '';
  if (!sub) {
    subLine = '<span class="tag">尚未提交</span>';
    mainBtn = `<button class="btn sm" id="btnAssignSubmit" ${a.openedAt ? '' : 'disabled'}>提交本次实验</button>`;
  } else if (st === 'returned') {
    subLine = `<span class="tag warn">已打回，待你修改</span>
      <div class="small" style="color:#c0392b;margin-top:4px">教师打回原因：${esc(sub.returnReason || '（未填写）')}</div>`;
    mainBtn = `<button class="btn primary sm" id="btnAssignSubmit">修改后重新提交</button>`;
  } else if (st === 'graded') {
    subLine = `<span class="tag basic">已批阅</span>${sub.score != null ? ' <b>' + sub.score + ' 分</b>' : ''}`;
    mainBtn = `<button class="btn sm" id="btnAssignSubmit" disabled>已批阅锁定</button>`;
  } else {
    subLine = `<span class="tag basic">已提交（第 ${sub.revision} 版）</span><span class="small muted"> 教师待批</span>`;
    mainBtn = canEdit
      ? `<button class="btn primary sm" id="btnAssignSubmit">修改后重新提交</button>`
      : `<button class="btn sm" id="btnAssignSubmit" disabled>已关闭修改</button>`;
  }

  box.className = 'assign-banner' + (inWindow ? '' : ' closed');
  box.innerHTML = `
    <h4>📌 实验任务：${esc(a.title)}</h4>
    ${a.requirement ? `<div class="req">${esc(a.requirement)}</div>` : '<div class="req muted">教师未填写额外要求，按题目说明完成。</div>'}
    <div class="meta">
      时间窗口：${a.startAt ? esc(a.startAt) : '不限'} ~ ${a.endAt ? esc(a.endAt) : '不限'}
      ${inWindow ? '' : '　<span style="color:#c0392b">（当前不在开放时间内）</span>'}
    </div>
    <div class="meta">
      任务状态：${status}${a.openedAt ? '　开始 ' + esc(a.openedAt) : ''}${a.submittedAt ? '　提交 ' + esc(a.submittedAt) : ''}${a.minutes != null ? '　用时 ' + (a.minutes < 1 ? '不足 1' : a.minutes) + ' 分钟' : ''}
    </div>
    <div class="meta">提交状态：${subLine}</div>
    <div class="row wrap">
      <button class="btn primary sm" id="btnAssignStart" ${inWindow ? '' : 'disabled'}>${a.openedAt ? '继续实验（进入 IDE）' : '开始实验'}</button>
      ${mainBtn}
      ${sub ? '<button class="btn sm" data-act="goReport">查看 / 修改提交</button>' : ''}
    </div>
    <p class="small muted" style="margin:6px 0 0">
      提交内容 = 代码工程 + 原理图 + 实验报告。上面「提交本次实验」会把当前这三样一起交上去；
      想单独改某一样，去「实验报告」页的「本次提交 / 导出」面板。
    </p>`;

  const bs = $('#btnAssignStart');
  if (bs) bs.onclick = async () => {
    try {
      await api(`/api/assignments/${a.id}/open`, { method: 'POST' });
      await loadAssignments();
      renderAssignBanner(problemId);
      setView('ide');
      toast('已开始计时，进入 IDE', 'ok');
    } catch (e) { toast('开始失败：' + e.message, 'err'); }
  };

  const bb = $('#btnAssignSubmit');
  if (bb) bb.onclick = () => submitAssignment(a, problemId, bb);

  const gr = box.querySelector('[data-act="goReport"]');
  if (gr) gr.onclick = () => {
    // 报告页固定到当前实验，学生一进去就能看到"第几版 / 打回原因 / 导出"
    setView('report');
    const sel = $('#reportProblem');
    if (sel) { sel.value = problemId; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    toast('在「本次提交 / 导出」面板里可以查看与修改', 'ok', 4000);
  };
}

/** 提交（任务 + 作业一起交） */
async function submitAssignment(a, problemId, btn) {
  const work = await buildSubmissionPayload(problemId);
  const hasWork = hasRealWork(work);
  const cache = subStateCache.get(problemId);
  const again = !!cache?.submission;

  if (!hasWork) {
    const ok = await confirmBox('尚未编写内容',
      '你的代码、原理图、报告都还是空的。\n\n继续只会把任务标记为"已提交"，教师那边看不到任何作业内容。确定吗？', '仅标记完成');
    if (!ok) return;
  } else if (again) {
    const ok = await confirmBox('重新提交',
      `将用当前内容覆盖第 ${cache.submission.revision} 版，版本号变为第 ${cache.submission.revision + 1} 版。\n\n确定重新提交吗？`, '重新提交');
    if (!ok) return;
  }

  if (btn) btn.classList.add('busy');
  try {
    const r = await api(`/api/assignments/${a.id}/submit`, { method: 'POST', body: work });
    subStateCache.delete(problemId);
    await ensureSubState(problemId);
    await loadAssignments();
    renderAssignBanner(problemId);
    if (r.submission) {
      toast(`已提交（第 ${r.submission.revision} 版），教师可在「提交批改」里看到`, 'ok', 5000);
    } else {
      toast('已提交，本次用时 ' + (r.minutes != null ? r.minutes + ' 分钟' : '—'), 'ok', 5000);
    }
  } catch (e) {
    toast('提交失败：' + e.message, 'err', 6000);
  } finally {
    if (btn) btn.classList.remove('busy');
  }
}

async function onDetailClick(e) {
  const t = e.target;
  if (!t.id) return;
  const p = state.problem;
  if (!p) return;

  if (t.id === 'pdLoadStarter') {
    state.code = p.starter || '';
    state.pendingProblem = p.id;
    try { localStorage.setItem('mculab.code.' + p.id, p.starter || ''); } catch { }
    setView('ide');
    bus.emit('ide-load-code', { code: p.starter || '', problemId: p.id, filename: p.id + '.c' });
    return;
  }
  if (t.id === 'pdLoadPreset') {
    setView('circuit');
    bus.emit('circuit-load-preset', { preset: p.preset, problemId: p.id });
    return;
  }
  if (t.id === 'pdOpenSim') {
    setView('sim');
    bus.emit('sim-focus', { problemId: p.id });
  }
  if (t.id === 'pdPublished') {
    const on = t.checked;
    if (!confirm(on ? '把本实验发布给学生？' : '取消发布后学生将看不到这个实验（已提交的记录保留）。继续？')) {
      t.checked = !on; return;
    }
    api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/content', { method: 'POST', body: { published: on } })
      .then(() => { p.published = on; toast(on ? '已发布' : '已取消发布，学生端不再显示', 'ok'); selectProblem(p.id); })
      .catch(e => { t.checked = !on; toast('操作失败：' + e.message, 'err'); });
    return;
  }
  if (t.id === 'pdShowCode' || t.id === 'pdShowSchematic') {
    const on = t.checked;
    const isCode = t.id === 'pdShowCode';
    const body = isCode ? { showCode: on } : { showSchematic: on };
    api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/content', { method: 'POST', body })
      .then(() => {
        if (isCode) p.showCode = on; else p.showSchematic = on;
        p.showPreset = p.showCode !== false && p.showSchematic !== false;
        toast(on ? (isCode ? '本实验的程序代码已对学生公开' : '本实验的预设原理图已对学生公开')
                 : (isCode ? '已对学生隐藏本实验的程序代码' : '已对学生隐藏本实验的预设原理图'), 'ok');
        selectProblem(p.id);
      })
      .catch(e => { t.checked = !on; toast('操作失败：' + e.message, 'err'); });
    return;
  }
  if (t.id === 'pdEditStatement') { editStatement(p); return; }
  if (t.id === 'pdResetContent') { resetContent(p); }
  if (t.id === 'pdPublishDraft') {
    const parts = [];
    if ((p.presetDraft || '').trim()) parts.push('原理图');
    if ((p.starterDraft || '').trim()) parts.push('起始代码');
    confirmBox('发布草稿', `把「${p.title}」的${parts.join('、')}草稿发布给学生？发布后学生载入该实验即看到草稿版本。`, '发布')
      .then(async (ok) => {
        if (!ok) return;
        try {
          const r = await api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/content', { method: 'POST', body: { publishDraft: true } });
          p.presetData = r.presetData ?? p.presetData; p.presetDraft = r.presetDraft || '';
          p.starter = r.starter ?? p.starter; p.starterDraft = r.starterDraft || '';
          toast('草稿已发布，学生端下次载入即生效', 'ok', 5000);
          selectProblem(p.id);
        } catch (e) { toast('发布失败：' + e.message, 'err'); }
      });
    return;
  }
  if (t.id === 'pdDiscardDraft') {
    confirmBox('丢弃草稿', `丢弃「${p.title}」的未发布草稿？已发布给学生的内容不受影响。`, '丢弃')
      .then(async (ok) => {
        if (!ok) return;
        try {
          await api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/reset', { method: 'POST', body: { what: 'draft' } });
          p.presetDraft = ''; p.starterDraft = '';
          toast('草稿已丢弃', 'ok'); selectProblem(p.id);
        } catch (e) { toast('操作失败：' + e.message, 'err'); }
      });
    return;
  }
}

function isTeacher() { return state.user && state.user.role === 'teacher'; }

/**
 * 编辑起始代码。
 * 这里用一个带等宽字体的弹窗，而不是跳去 IDE —— 教师改的是"预设"，
 * 不属于任何学生的工程；混进 IDE 会跟"学生自己的草稿"打架。
 */
/** 教师直接维护本实验题目要求（保存后立即生效，不会因题库重新发布而丢） */
function editStatement(p) {
  modal('编辑题目要求 · ' + (p.title || ''), `
    <label class="fld">题目要求（支持 Markdown）
      <textarea id="pdStmtInput" rows="16" style="font-family:var(--mono)">${esc(p.statement || '')}</textarea></label>
    <p class="small muted">保存后学生题目页立即显示新的要求；如需题库条目也同步，请到「题库」编辑对应条目。</p>`,
    [{ label: '取消' }, {
      label: '保存', primary: true, onClick: async () => {
        const statement = $('#pdStmtInput')?.value || '';
        try {
          await api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/content', { method: 'POST', body: { statement } });
          p.statement = statement;
          toast('题目要求已保存', 'ok');
          selectProblem(p.id);
          return true;
        } catch (e) { toast('保存失败：' + e.message, 'err'); return false; }
      }
    }]);
}

async function resetContent(p) {
  const ok = await confirmBox('恢复默认预设',
    `把「${p.title}」的起始代码和预设原理图恢复成平台自带的版本？\n\n教师之前的修改会被清掉，学生端随即恢复默认。`,
    '恢复默认');
  if (!ok) return;
  try {
    await api('/api/teacher/problems/' + encodeURIComponent(p.id) + '/reset', { method: 'POST', body: { what: 'all' } });
    await reload();
    toast('已恢复默认预设', 'ok');
  } catch (e) { toast(e.message, 'err'); }
}
