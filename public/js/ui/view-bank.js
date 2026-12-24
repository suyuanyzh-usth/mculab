/*
 * view-bank.js — 教师端「题库」
 *
 * 与「实验项目」分开的教师私有素材库：存题目说明、起始代码、对应的原理图预设
 * （PRESETS 键名）。学生端没有这个视图，也没有对应接口；后续"发布实验 / 开放题"
 * 会从这里调用条目（届时再选择是否公布原理图与代码）。
 */
import { $, api, toast, modal, confirmBox, esc, el, setView, state, bus } from './core.js';
import { PRESETS } from '../schematic/schematic.js';

let items = [];

export function init() {
  $('#bankNew').addEventListener('click', () => editItem(null));
}

export async function show() {
  await load();
}

export function hide() { }

async function load() {
  try {
    const r = await api('/api/teacher/bank');
    items = r.items || [];
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

function render() {
  const box = $('#bankList');
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<div class="empty">题库为空——点右上角「新建题目」添加。</div>';
    return;
  }
  for (const it of items) {
    const presetName = it.preset ? (PRESETS[it.preset] ? it.preset : it.preset + '（缺失）') : '无';
    const node = el('div', { class: 'bank-item' }, [
      el('div', { class: 'bi-top' }, [
        el('b', { text: it.title }),
        el('span', { class: 'tag ' + (it.published ? 'done' : 'warn'), text: it.published ? '已启用' : '未启用' })
      ]),
      el('div', { class: 'bi-meta muted small', text: '原理图预设：' + presetName }),
      el('div', { class: 'bi-actions' }, [
        el('button', { class: 'btn sm', text: '查看', onclick: () => viewItem(it) }),
        el('button', { class: 'btn sm primary', text: '发布为实验', onclick: () => publishDialog(it) }),
        el('button', { class: 'btn sm ghost', text: '编辑', onclick: () => editItem(it) }),
        el('button', { class: 'btn sm ghost', text: '删除', onclick: () => removeItem(it) })
      ])
    ]);
    box.append(node);
  }
}

function viewItem(it) {
  const hasSch = it.preset && PRESETS[it.preset];
  const hasDrawn = !!(it.schematic_data && it.schematic_data.trim());
  let schHtml = '';
  if (hasDrawn) {
    schHtml = `<p class="small muted">已保存手绘原理图（${it.schematic_data.length} 字节）。</p>` +
      `<pre class="code-block" style="max-height:160px;overflow:auto">${esc(schBrief(it.schematic_data))}</pre>` +
      `<button class="btn sm" id="bkOpenDrawn">在原理图中打开（手绘）</button>`;
  } else if (hasSch) {
    schHtml = `<p class="small muted">预设「${esc(it.preset)}」。` +
      `<button class="btn sm" id="bkOpenSch">在原理图编辑器中打开</button></p>`;
  } else {
    schHtml = '<p class="small muted">（该条目暂无原理图）</p>';
  }
  const hasCode = !!(it.starter && it.starter.trim());
  modal(it.title, `
    <div class="bank-view"><b>题目说明</b><pre>${esc(it.statement || '（无）')}</pre>
    <b>起始代码</b><pre>${esc(it.starter || '（无）')}</pre>
    ${hasCode ? '<button class="btn sm" id="bkOpenCode">在代码 IDE 中打开/编辑这段代码</button>' : ''}
    <div class="bank-view-title"><b>原理图</b></div>${schHtml}</div>`);
  const b1 = $('#bkOpenDrawn');
  if (b1) b1.addEventListener('click', () => openDrawnInEditor(it));
  const b2 = $('#bkOpenSch');
  if (b2) b2.addEventListener('click', () => openInEditor(it));
  const b3 = $('#bkOpenCode');
  if (b3) b3.addEventListener('click', () => {
    // 题库条目还不是正式实验：用 bank_ 前缀标记来源，代码照常载入 IDE 编辑
    setView('ide');
    bus.emit('ide-load-code', { code: it.starter || '', problemId: 'bank_' + it.id, filename: (it.id || 'main') + '.c' });
    toast('已载入题库代码，可在 IDE 修改后用「保存到题库」回写', 'ok');
  });
}

/** 手绘原理图的人类可读摘要（元件/导线数量），避免把整段 JSON 铺满对话框 */
function schBrief(json) {
  try {
    const j = typeof json === 'string' ? JSON.parse(json) : json;
    const parts = (j.parts || []).map(p => p.type || '?');
    return `元件 ${parts.length} 个：${parts.slice(0, 12).join('、')}${parts.length > 12 ? '…' : ''}
导线 ${(j.wires || []).length} 条`;
  } catch { return '（原理图数据无法解析）'; }
}

/** 打开题库条目的手绘原理图（而非内置预设） */
export function openDrawnInEditor(it) {
  if (!it.schematic_data) { toast('该条目没有手绘原理图', 'warn'); return; }
  state.bankSchematicJson = it.schematic_data;
  state.pendingBankId = it.id;
  setView('circuit');
  toast('已载入题库条目的原理图', 'ok');
}

/** 在原理图编辑器中打开题库条目的预设（预设下拉是全量的，塞值触发 change 即可） */
export function openInEditor(it) {
  setView('circuit');
  setTimeout(() => {
    const sel = document.querySelector('#presetSelect');
    if (!sel) { toast('原理图编辑器未就绪', 'err'); return; }
    let o = sel.querySelector('option[value="' + it.preset + '"]');
    if (!o) { o = document.createElement('option'); o.value = it.preset; sel.append(o); }
    sel.disabled = false;
    sel.value = it.preset;
    sel.dispatchEvent(new Event('change'));
  }, 400);
}

/** 发布为实验：新增（列表末尾）或替换已有实验（目标对学生下架、新实验占用其顺位） */
function publishDialog(it) {
  (async () => {
    let problems = state.problems || [];
    if (!problems.length) {
      try { const r = await api('/api/problems'); problems = r.problems || []; } catch { problems = []; }
    }
    const targets = problems.filter(p => p.id !== 'bk_' + it.id)
    .map(p => `<option value="${esc(p.id)}">${esc(p.title)}${p.published === false ? '（当前未发布）' : ''}</option>`).join('');
  // 让教师一眼看清这条会带什么给学生，避免"我画的图呢？代码呢？"的困惑
  const hasDrawn = !!(it.schematic_data && it.schematic_data.trim());
  const carryHtml = [
    hasDrawn ? `✅ 手绘原理图（${schBrief(it.schematic_data).replace(/\n/g, '，')}）` : '⚠️ 无手绘原理图（学生打开原理图会是空白）',
    (it.starter && it.starter.trim()) ? `✅ 起始代码（${it.starter.length} 字节）` : '⚠️ 无起始代码'
  ].join('<br>');
  modal('发布为实验', `
    <p class="small muted" style="margin:0 0 8px">题库条目「${esc(it.title)}」将以实验形式出现在学生题目列表中。学生将得到：</p>
    <div class="small" style="margin:0 0 12px;padding:8px 10px;background:var(--surface-2,#f4f6fa);border-radius:6px;line-height:1.7">${carryHtml}</div>
    <label class="fld chk"><input type="radio" name="bkMode" value="new" checked> 新增为实验（排在题目列表末尾）</label>
    <label class="fld chk"><input type="radio" name="bkMode" value="replace"> 替换已有实验（目标对学生隐藏，新实验占用其位置；可随时重新发布目标实验恢复）</label>
    <label class="fld" id="bkTargetWrap" style="display:none">选择要替换的实验
      <select id="bkTarget">${targets}</select></label>
    <label class="fld chk"><input type="checkbox" id="bkShowCode" checked> 公开程序代码（学生可载入起始代码）</label>
    <label class="fld chk"><input type="checkbox" id="bkShowSchematic" checked> 公开预设原理图（学生可载入电路）</label>`,
    [{
      label: '发布', primary: true, onClick: async () => {
        const mode = document.querySelector('input[name=bkMode]:checked')?.value || 'new';
        const targetId = $('#bkTarget')?.value || '';
        if (mode === 'replace' && !targetId) { toast('请选择要替换的实验', 'err'); return false; }
        try {
          const r = await api('/api/teacher/bank/publish', {
            method: 'POST',
            body: { id: it.id, mode, targetId, showCode: $('#bkShowCode').checked, showSchematic: $('#bkShowSchematic').checked }
          });
          toast(mode === 'replace'
            ? '已替换：原实验对学生隐藏，新实验已占用其位置'
            : '已新增为实验，学生题目列表可见', 'ok', 5000);
          // 刷新全局实验列表：否则 IDE 的「选择实验项目」下拉仍是旧的，
          // 教师会以为"发布了却拿不到"。新实验出现后可直接从下拉选到。
          try {
            const pr = await api('/api/problems');
            state.problems = pr.problems || [];
          } catch { }
          await load();
          return true;
        } catch (e) { toast(e.message, 'err'); return false; }
      }
    }]);
  // 切换替换模式时显示/隐藏目标下拉
  document.querySelectorAll('input[name=bkMode]').forEach(r =>
    r.addEventListener('change', () => {
      const w = $('#bkTargetWrap');
      if (w) w.style.display = document.querySelector('input[name=bkMode]:checked').value === 'replace' ? 'block' : 'none';
    }));
  })();
}


async function editItem(it) {
  const presetOpts = Object.keys(PRESETS).map(k =>
    `<option value="${k}" ${it && it.preset === k ? 'selected' : ''}>${k}</option>`).join('');
  /* 拉取教师在「原理图」模块保存的作品，供题库选择为题目原理图。 */
  let sketches = [];
  try { sketches = (await api('/api/sketches')).sketches || []; } catch { /* 拉取失败仍可编辑其它字段 */ }
  const sketchOpts = sketches.map(s =>
    `<option value="${esc(s.id)}">${esc(s.name)}（${esc(s.problem_id || '自由编辑')}，${esc(s.updated_at || '')}）</option>`).join('');
  // 当前条目若用内置预设则来源=preset，否则（已有手绘图或新建）默认也先给 preset，用户可切到作品
  const srcPreset = !(it && it.schematic_data && !it.preset);
  modal(it ? '编辑题库题目' : '新建题库题目', `
    <label class="fld">标题 <input id="bkTitle" value="${esc(it?.title || '')}"></label>
    <label class="fld">原理图来源
      <select id="bkSchSource">
        <option value="preset" ${srcPreset ? 'selected' : ''}>内置预设（PRESETS 键）</option>
        <option value="sketch" ${!srcPreset ? 'selected' : ''}>我的作品（原理图模块保存）</option>
      </select></label>
    <label class="fld" id="bkPresetRow">原理图预设
      <select id="bkPreset"><option value="">（无）</option>${presetOpts}</select></label>
    <label class="fld hidden" id="bkSketchRow">我的原理图作品
      <select id="bkSketch"><option value="">（请选择作品）</option>${sketchOpts}</select></label>
    <p class="small muted" id="bkSchHint">选择「我的作品」并用某份作品保存，会把该作品的原理图写入本题目。</p>
    ${it && it.schematic_data ? `<p class="small muted">该条目已保存手绘原理图（${it.schematic_data.length} 字节）：${esc(schBrief(it.schematic_data))}。在原理图编辑器里改完点「保存到题库」即可更新，此处不会覆盖它。</p>` : ''}
    <label class="fld">题目说明 <textarea id="bkStatement" rows="6">${esc(it?.statement || '')}</textarea></label>
    <label class="fld">起始代码 <textarea id="bkStarter" rows="8">${esc(it?.starter || '')}</textarea></label>
    <label class="fld chk"><input type="checkbox" id="bkPub" ${(!it || it.published) ? 'checked' : ''}> 启用（供发布实验/开放题调用）</label>`,
    [{
      label: '保存', primary: true, onClick: async () => {
        try {
          const src = $('#bkSchSource').value;
          const body = {
            id: it?.id || undefined,
            title: $('#bkTitle').value,
            statement: $('#bkStatement').value,
            starter: $('#bkStarter').value,
            published: $('#bkPub').checked
          };
          if (src === 'sketch') {
            const sid = $('#bkSketch').value;
            if (!sid) { toast('请选择一份原理图作品', 'warn'); return false; }
            const { sketch } = await api('/api/sketches/' + encodeURIComponent(sid));
            if (!sketch || !sketch.json) { toast('该作品的原理图数据为空', 'err'); return false; }
            body.schematicData = sketch.json;   // 用作品图作为题目原理图
            body.preset = '';                    // 清空内置的 PRESETS 键，避免混淆
          } else {
            body.preset = $('#bkPreset').value;
          }
          await api('/api/teacher/bank', {
            method: 'POST',
            body
          });
          toast('已保存', 'ok');
          await load();
          return true;   // 关闭弹窗
        } catch (e) {
          toast(e.message, 'err');
          return false;  // 保存失败保持弹窗
        }
      }
    }]);
  // 来源切换：内置预设 / 我的作品，显示对应的下拉行
  const syncSrc = () => {
    const isSketch = $('#bkSchSource')?.value === 'sketch';
    $('#bkPresetRow')?.classList.toggle('hidden', isSketch);
    $('#bkSketchRow')?.classList.toggle('hidden', !isSketch);
  };
  $('#bkSchSource')?.addEventListener('change', syncSrc);
  syncSrc();
}

async function removeItem(it) {
  const ok = await confirmBox('删除题库题目', `确定删除「${it.title}」？此操作不可恢复。`);
  if (!ok) return;
  try {
    await api('/api/teacher/bank/delete', { method: 'POST', body: { id: it.id } });
    toast('已删除', 'ok');
    await load();
  } catch (e) { toast(e.message, 'err'); }
}


/* ================================================================ 供 IDE / 原理图页调用 */
/**
 * 保存到题库弹窗（代码 IDE 与原理图页共用）。
 * 只传当前手里的东西（starter 或 schematicData），另一个字段不传 = 保留题库里的原值。
 */
export async function saveToBankDialog({ defaultTitle = '', starter = null, schematicData = null, defaultId = '' } = {}) {
  let items = [];
  try { const r = await api('/api/teacher/bank'); items = r.items || []; } catch (e) { }
  const opts = items.map(i => `<option value="${esc(i.id)}">${esc(i.title)}</option>`).join('');
  const what = [starter != null ? '当前代码作为起始代码' : '', schematicData != null ? '当前原理图作为题目原理图' : ''].filter(Boolean).join('、');
  // 优先选中来源题目，其次按同名匹配，避免误改已有题目的名称与说明
  const match = items.find(i => i.id === defaultId) || items.find(i => defaultTitle && i.title === defaultTitle);
  const initId = match ? match.id : '';
  modal('保存到题库', `
    <label class="fld">保存到
      <select id="bkSaveTarget"><option value="">新建题库条目</option>${opts}</select></label>
    <div id="bkSaveNewRow" style="display:none">
      <label class="fld">新条目标题 <input id="bkSaveTitle" value="${esc(defaultTitle || '自定义题目')}"></label>
    </div>
    <p class="small muted">将保存${what || '题库条目'}到选定题目，<b>不会修改该题目的名称与说明</b>。发布为实验后，学生在题目页点「载入起始代码 / 载入对应预设电路」即可得到。</p>`,
    [{
      label: '保存', primary: true, onClick: async () => {
        const id = $('#bkSaveTarget').value;
        const body = {};
        if (id) body.id = id;
        else {
          body.published = true;
          const title = $('#bkSaveTitle').value.trim();
          if (!title) { toast('请填写新条目标题', 'err'); return false; }
          body.title = title;
          body.statement = '';
        }
        if (starter != null) body.starter = starter;
        if (schematicData != null) body.schematicData = schematicData;
        try {
          await api('/api/teacher/bank', { method: 'POST', body });
          toast(id ? '已更新题库条目（题目名称与说明保持不变）' : '已新建题库条目', 'ok');
          return true;
        } catch (e) { toast(e.message, 'err'); return false; }
      }
    }]);
  const sel = $('#bkSaveTarget');
  if (sel) {
    sel.value = initId;
    const toggle = () => { const row = $('#bkSaveNewRow'); if (row) row.style.display = sel.value ? 'none' : ''; };
    sel.addEventListener('change', toggle);
    toggle();
  }
}
