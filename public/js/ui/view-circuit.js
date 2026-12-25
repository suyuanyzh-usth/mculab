/*
 * view-circuit.js — 原理图编辑视图
 * 交互：点选元件库放置 → 连线工具点两个引脚自动正交布线（优先零交叉）
 *       → 拖动移动 → 旋转/删除/撤销；实时网表与接线诊断。
 */
import {
  $, $$, el, api, state, toast, bus, esc, modal, closeModal, confirmBox, promptBox, setView, bindCircuit, ensureSim, choosePresetSaveMode
} from './core.js';
import { DEVICE_DEFS, CATEGORIES, devicePortNames, PIN_ROLE_LABEL } from '../core/circuit.js';
import { tapKey } from './key-press.js';
import {
  Schematic, Part, Wire, renderSchematic, schematicBounds, PRESETS, Diagnostics,
  setCrossWarn, loadCrossWarnPref, crossWarnEnabled
} from '../schematic/schematic.js';

const GRID = 12;
let sch = null;
let svg = null, root = null;
let vb = { x: 0, y: 0, w: 700, h: 480 };
let pendingType = null;
let drag = null;
// 教师"编辑预设"模式：{ problemId, title }，非空时画布顶部显示保存条
let presetEdit = null;
// 连线过程的视觉反馈：悬停的引脚、虚线预览
let hoverPin = null;
let previewLayer = null;
// 连击判定（双击打开属性）
let lastClickPart = null;
let lastClickAt = 0;
let history = [], histIdx = -1;
let lastDiag = [];

/* ================================================================ 初始化 */
export function init() {
  svg = $('#schCanvas'); root = $('#schRoot');
  sch = new Schematic({
    onChange: () => { render(); pushHistory(); },
    onStatus: (msg, kind) => setStatus(msg, kind)
  });
  state.sch = sch;

  // 工具切换
  $$('.tool-btn[data-tool]').forEach(b => b.addEventListener('click', () => {
    sch.tool = b.dataset.tool;
    sch.pendingWire = null;
    $$('.tool-btn[data-tool]').forEach(x => x.classList.toggle('active', x === b));
    svg.classList.remove('tool-select', 'tool-wire', 'tool-delete');
    svg.classList.add('tool-' + sch.tool);
    hint(sch.tool === 'wire'
      ? '连线模式：点一个引脚作为起点（会出现跟随鼠标的虚线），再点目标引脚完成连接；也可点已有导线拾取交叉点；Esc / 右键取消。'
      : sch.tool === 'junction' ? '结点模式：先连好两条交叉导线，再点【交点】放实心结点使它们相连；没有结点时十字交叉不连接。删除模式下点结点可移除。'
      : sch.tool === 'delete' ? '删除模式：点击元件或导线即可删除；点击接线结点可移除结点。'
        : '选择模式：单击选中、拖动移动、空白处拖框多选；按住滚轮平移；滚轮缩放。');
    setPinHover(null);
    clearWirePreview();
    render();
  }));

  $('#btnRotate').addEventListener('click', () => { if (sch.sel.size) { sch.rotateParts([...sch.sel]); } });
  /*
   * 整理导线：把重叠、多余拐点、贴框线"擦着引脚走"的线统一重排一遍。
   * 自动布线本身已经尽量避开这些问题，但学生手工摆元件之后难免画乱，
   * 给一个显式按钮比"悄悄替他改图"更符合教学预期。
   */
  $('#btnTidyWires').addEventListener('click', () => {
    if (!sch.wires.length) return toast('还没有导线可以整理', 'warn');
    const n = sch.resolveOverlaps(16);
    sch.refresh(); render(); pushHistory();
    toast(n ? `已整理 ${n} 条导线（消解重叠、收掉多余拐点）` : '导线已经是规整状态，无需调整', n ? 'ok' : 'warn');
  });
  $('#btnUndo').addEventListener('click', undo);
  $('#btnRedo').addEventListener('click', redo);
  $('#btnClearAll').addEventListener('click', async () => {
    if (!sch.parts.length) return;
    if (!await confirmBox('清空原理图', '将删除所有元件与导线，此操作可通过「撤销」恢复。', '清空')) return;
    sch.parts = []; sch.wires = []; sch.sel.clear(); sch.refresh(); render(); pushHistory();
  });
  $('#btnDiagnose').addEventListener('click', () => { renderDiag(true); });
  $('#btnExportSvg').addEventListener('click', exportSvg);
  const bBank = $('#btnSaveToBankSch');
  if (bBank) bBank.addEventListener('click', async () => {
    if (!sch || !sch.parts.length) { toast('画布是空的，先画/载入电路再保存', 'warn'); return; }
    const p = state.problem;
    const { saveToBankDialog } = await import('./view-bank.js');
    saveToBankDialog({
      defaultTitle: (p ? p.title : '自定义电路'),
      defaultId: state.pendingBankId || '',
      schematicData: JSON.stringify(sch.toJSON())
    });
  });
  $('#btnSaveSketch').addEventListener('click', saveSketch);
  const bPre = $('#btnSavePresetSch');
  if (bPre) bPre.addEventListener('click', () => { savePresetEdit(true); });
  $('#btnLoadSketch').addEventListener('click', loadSketchList);
  $('#partSearch').addEventListener('input', renderPalette);

  $('#presetSelect').addEventListener('change', (e) => {
    const name = e.target.value; e.target.value = '';
    if (!name) return;
    loadPreset(name);
  });

  /* 交叉提示开关（记住上次的选择） */
  const chkX = $('#chkCrossWarn');
  if (chkX) {
    loadCrossWarnPref();
    chkX.checked = crossWarnEnabled();
    chkX.addEventListener('change', () => {
      setCrossWarn(chkX.checked);
      render();
      hint(chkX.checked ? '已开启导线交叉提示' : '已关闭导线交叉提示（十字交叉按"不连接"处理）');
    });
  }

  const bSave = $('#btnPresetSave');
  if (bSave) bSave.addEventListener('click', savePresetEdit);
  const bCancel = $('#btnPresetCancel');
  if (bCancel) bCancel.addEventListener('click', async () => {
    if (!presetEdit) return;
    const ok = await confirmBox('放弃修改', '当前画布上的改动不会保存，确定放弃吗？', '放弃修改');
    if (ok) exitPresetEdit(true);
  });

  bindCanvas();
  bindPropsUI();
  renderPalette();
  fillPresets();
  /*
   * 起始状态是**空画布**，不再预载实验一的电路。
   * 原因：教师/学生从导航栏直接进「原理图」时，看到的应该是"一张白纸"，
   * 而不是别人的实验一。只有从「实验题目」或「代码 IDE」带着具体实验进来，
   * 才允许载入该实验对应的预设电路（见下面的 circuit-load-preset）。
   */
  showEmptyCanvas();

  bus.on('circuit-load-preset', ({ preset, problemId }) => {
    state.circuitProblem = problemId || null;
    exitPresetEdit(false);
    focusPreset(problemId, preset);
    const p = (state.problems || []).find(x => x.id === problemId);
    // 教师改过的原理图优先于仓库里的默认预设
    if (p && p.presetData && loadPresetData(p.presetData)) return;
    if (preset && PRESETS[preset]) loadPreset(preset, true);
  });

  /* 教师：进入"编辑预设原理图"模式 */
  bus.on('circuit-edit-preset', ({ problemId }) => {
    const p = (state.problems || []).find(x => x.id === problemId);
    if (!p) return toast('没有找到该实验', 'err');
    presetEdit = { problemId, title: p.title };
    state.circuitProblem = problemId;
    focusPreset(problemId, p.preset);
    const loaded = p.presetData
      ? loadPresetData(p.presetData)
      : (PRESETS[p.preset] ? loadPreset(p.preset, true) : false);
    // 用"画布上到底有没有元件"兜底判断，别只信返回值
    if (!loaded || !sch.parts.length) showEmptyCanvas();
    const bar = $('#presetEditBar');
    if (bar) {
      bar.classList.remove('hidden');
      $('#presetEditLabel').textContent = `正在编辑「${p.title}」的预设原理图 —— 保存后学生端同步`;
    }
    hint('编辑预设：拖动/连线调整电路，改完点右上「保存到该实验」。');
  });
  bus.on('relayout', fitView);
  // 从开放题的提交里加载原理图（教师查看学生作品）
  bus.on('circuit-load-data', ({ data }) => {
    if (!data || !Array.isArray(data.parts)) return;
    try {
      sch.parts = [];
      for (const d of data.parts) {
        const part = new Part(d.type, d.x, d.y);
        if (d.rot) part.rot = d.rot;
        if (d.props) part.props = { ...part.props, ...d.props };
        sch.parts.push(part);
      }
      /*
       * 学生提交里存的导线是纯数据。这里必须还原成 Wire 实例并走一遍
       * 正交归一化，否则看别人画的老图时会把当年的斜线原样显示出来。
       */
      sch.wires = (data.wires || []).map(w => { const nw = new Wire((w.vertices || []).slice()); nw.id = w.id; nw.color = w.color; nw.locked = !!w.locked; return nw; });
      sch.restoreJunctions(data);  // N+110 结点不能丢（统一入口）
      sch.sel.clear(); sch.pendingWire = null;
      for (const w of sch.wires) sch.normalizeWire(w);
      sch.refresh();
      render(); fitView(); bindCircuit(sch);
      toast('已载入学生提交的原理图', 'ok');
    } catch (e) { toast('原理图载入失败：' + e.message, 'err'); }
  });
  window.addEventListener('keydown', onKey);
}

export function show() {
  // 题库条目「在原理图中打开（手绘）」暂存的 JSON：切到本视图时载入一次
  if (state.bankSchematicJson) {
    const raw = state.bankSchematicJson;
    state.bankSchematicJson = null;
    try {
      if (loadPresetData(raw)) toast('已载入题库条目的原理图（可继续编辑，改完点「保存到题库」）', 'ok');
    } catch (e) { toast('题库原理图载入失败：' + e.message, 'err'); }
  }
  render();
  if (sch.parts.length) fitView();
}

/* ================================================================ 教师维护预设
 * 教师在题目详情点「编辑预设原理图」后进入这里：画布照常编辑，
 * 顶部多一条"保存到该实验 / 放弃"的横条。保存写的是 problems.preset_data，
 * 学生端下次载入该实验时直接用这份数据，不再用代码里的 PRESETS。
 */

/**
 * 载入一份原理图 JSON（教师预设 / 学生作品）。
 *
 * 必须**保留元件 id**：导线顶点是用 comp=<元件id> 绑到引脚上的，
 * 重新生成 id 会让所有导线悬空、网表全断（这也是老的"载入作品"分支的隐患）。
 * @returns {boolean} 是否成功载入
 */
function loadPresetData(raw) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!data || !Array.isArray(data.parts) || !data.parts.length) return false;
    sch.parts = [];
    for (const d of data.parts) {
      const part = new Part(d.type, d.x, d.y);
      if (d.id) part.id = d.id;
      if (d.rot) part.rot = d.rot;
      if (d.mirror) part.mirror = !!d.mirror;
      if (d.props) part.props = { ...part.props, ...d.props };
      sch.parts.push(part);
    }
    sch.wires = (data.wires || []).map(w => { const nw = new Wire((w.vertices || []).slice()); nw.id = w.id; nw.color = w.color; nw.locked = !!w.locked; return nw; });
    /*
     * N+110 关键修复：恢复接线结点！
     * 旧版只恢复 parts/wires，漏掉 junctions —— 题库/预设保存时 toJSON() 明明写了 25 个结点，
     * 但每次「查看原理图」loadPresetData() 载入时全丢，用户永远看不到结点、电气断开、
     * 诊断报 KEY_NO_RAIL。这就是用户一整晚"看不到结点"的真正根因。
     */
    sch.restoreJunctions(data);  // N+110 统一恢复结点
    sch.sel.clear(); sch.pendingWire = null;
    for (const w of sch.wires) { try { sch.normalizeWire(w); } catch { /* 单根线整理失败不影响整图 */ } }
    sch.refresh(); render(); fitView(); bindCircuit(sch);
    return true;
  } catch (e) {
    toast('原理图数据无法解析：' + e.message, 'err');
    return false;
  }
}

/**
 * 保存当前画布为该实验的预设原理图。
 * 两种入口共用：
 *   · 原理图工具栏的「保存为预设原理图」（改动后才出现，主要入口）；
 *   · 右侧属性区原来的"编辑预设"横条（保留兼容）。
 */
async function savePresetEdit(fromToolbar = false) {
  const pid = presetEdit?.problemId || state.circuitProblem || state.problem?.id || '';
  const p = (state.problems || []).find(x => x.id === pid);
  if (!pid || !p) return toast('这是独立画布/题库图，没有关联实验。要给学生用：请到「题库」对该条目点「发布为实验」；或在「实验题目」选中实验并载入预设后再保存。', 'warn', 6000);
  if (!sch.parts.length) return toast('画布是空的，没有可保存的内容', 'warn');
  if (!fromToolbar && !presetEdit) return;
  const mode = await choosePresetSaveMode('保存为预设原理图', `当前画布将保存到「${p.title}」。请选择保存方式：`);
  if (!mode) return;
  try {
    const json = JSON.stringify(sch.toJSON());
    const body = mode === 'draft' ? { presetDraft: json } : { presetData: json };
    const r = await api('/api/teacher/problems/' + encodeURIComponent(pid) + '/content', {
      method: 'POST', body
    });
    p.presetData = r.presetData || '';
    p.presetDraft = r.presetDraft || '';
    p.edited = true;
    p.updatedAt = r.updatedAt || '';
    markPresetBaseline();
    toast(mode === 'draft'
      ? '已保存为草稿（仅教师可见），准备好后可再点「保存并发布」或到题目详情发布草稿'
      : '已保存并发布：学生端载入该实验时将看到这一版原理图', 'ok', 5500);
    if (mode === 'publish') exitPresetEdit(false);
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

function exitPresetEdit(clear) {
  presetEdit = null;
  const bar = $('#presetEditBar');
  if (bar) bar.classList.add('hidden');
  if (clear) showEmptyCanvas();
}

/* ================================================================ 元件库 */
function renderPalette() {
  const kw = ($('#partSearch')?.value || '').trim().toLowerCase();
  const box = $('#palette');
  box.innerHTML = '';
  for (const cat of CATEGORIES) {
    const items = Object.entries(DEVICE_DEFS).filter(([, d]) =>
      d.category === cat.id && !d.noPalette &&
      (!kw || (d.label + ' ' + Object.keys(d).join(' ')).toLowerCase().includes(kw)));
    if (!items.length) continue;
    const g = el('div', { class: 'pal-group' }, [el('h4', { text: cat.label })]);
    for (const [type, d] of items) {
      const node = el('div', { class: 'pal-item', draggable: 'true', dataset: { type } }, [
        el('span', { class: 'pal-ico', text: (d.label || '').slice(0, 2) }),
        el('span', { text: d.label })
      ]);
      node.title = `${d.label}（${type}）\n放置后可用「旋转」调整方向`;
      node.addEventListener('click', () => {
        pendingType = type;
        hint(`已选中「${d.label}」，点击画布空白处放置（右键取消）。`);
        $('.canvas-wrap').style.cursor = 'copy';
      });
      node.addEventListener('dragstart', (e) => {
        pendingType = type;
        e.dataTransfer.setData('text/plain', type);
        e.dataTransfer.effectAllowed = 'copy';
      });
      g.append(node);
    }
    box.append(g);
  }
  if (!box.children.length) box.innerHTML = '<div class="empty">没有匹配的元件</div>';
}

function fillPresets() {
  const sel = $('#presetSelect');
  const labels = {
    led_min: 'LED 流水灯（P1 灌电流）', buzzer: '蜂鸣器（三极管驱动）',
    seg_static: '数码管静态显示', seg_scan: '数码管动态扫描（4 位）',
    matrix_keypad: '4×4 矩阵键盘', lcd1602: 'LCD1602 字符显示',
    matrix8x8: '8×8 LED 点阵（STC89C52）',
    matrix8x8_iap: '8×8 LED 点阵（IAP12C5A62S2）',
    uart: '串口 UART 收发', i2c: 'I²C（AT24C02）',
    spi_595: 'SPI（74HC595）', external_int: '外部中断按键',
    minimal: '最小系统'
  };
  for (const k of Object.keys(PRESETS)) {
    sel.append(el('option', { value: k, text: labels[k] || k, dataset: { all: '1' } }));
  }
}

/**
 * 把"载入预设"下拉框限定到某个实验。
 *
 * 需求：没从实验题目/IDE 进来时，画布是空的、下拉框不可用；
 * 从某个实验进来时，只能选"这个实验对应的原理图"。
 * 做法是给每个 option 记住原始归属，然后按当前实验隐藏不相关的项。
 */
function focusPreset(problemId, presetName) {
  const sel = $('#presetSelect');
  if (!sel) return;
  const p = state.problems.find(x => x.id === problemId);
  const mine = new Set([presetName, p && p.preset].filter(Boolean));
  for (const opt of sel.options) {
    if (!opt.value) continue;
    const keep = mine.has(opt.value);
    opt.hidden = !keep;
    opt.disabled = !keep;
  }
  const on = mine.size > 0;
  sel.disabled = !on;
  sel.title = on
    ? `只显示「${p ? p.title : problemId}」对应的原理图`
    : '请先在「实验题目」中选择实验，或从 IDE 点「对应原理图」进入';
  if (on) {
    const first = [...mine][0];
    sel.value = '';
    sel.dataset.hint = first;
  }
}

/** 空画布状态：清掉内容、显示提示层、禁用预设下拉 */
function showEmptyCanvas() {
  sch.parts = []; sch.wires = []; sch.sel.clear(); sch.pendingWire = null;
  state.circuitProblem = null;
  sch.refresh();
  render();
  const wrap = $('#canvasWrap');
  if (wrap) wrap.classList.add('is-empty');
  const sel = $('#presetSelect');
  if (sel) {
    sel.disabled = true;
    sel.value = '';
    for (const opt of sel.options) { opt.hidden = false; opt.disabled = false; }
  }
  hint('这是空白画布：从左侧元件库拖入元件开始画；或用滚轮键按住拖动来平移视图。');
}

/* ================================================================ 渲染 */
/*
 * 整图重绘：重建 SVG + 刷新诊断/网络/统计面板。
 * 开销随元件数量线性增长，因此**拖拽过程中不调用它**，
 * 拖动时走 paintDrag() 做增量更新，松手才回到这里。
 */
function render() {
  if (!sch) return;
  sch.refresh();
  const { svg: inner } = renderSchematic(sch, state.sim || null);
  root.innerHTML = inner;
  applyVB();
  // 空画布提示层：有元件就收起来，没有就盖在画布上给操作指引
  const wrap = $('#canvasWrap');
  if (wrap) wrap.classList.toggle('is-empty', sch.parts.length === 0);
  // 连线起点在重绘后要重新标出来（root 的 DOM 被整体重建了）
  if (sch.pendingWire) paintPin(sch.pendingWire.comp, sch.pendingWire.pin);
  renderDiag();
  renderNets();
  updatePresetSchButton();
  renderCounts();
}

/*
 * 拖拽中的增量绘制：只改"被拖元件"的 transform 与"相连导线"的 points，
 * 不重建 DOM、不重算净表、不刷新侧栏。这是消除拖拽卡顿的关键。
 */
function paintDrag(partIds, wireIds) {
  for (const id of partIds) {
    const p = sch.parts.find(x => x.id === id);
    const o = drag && drag.orig.get(id);
    const el = drag && drag.els.get(id);
    if (!p || !o || !el) continue;
    el.setAttribute('transform', `translate(${(p.x - o.x) * GRID},${(p.y - o.y) * GRID})`);
  }
  paintWires(wireIds);
}

/** 单条导线 + 它的拐点手柄一起重画（拖动导线时用） */
function paintWireWithHandles(wid) {
  paintWires([wid]);
  const w = sch.wires.find(x => x.id === wid);
  if (!w) return;
  for (const c of root.querySelectorAll(`circle[data-vertex][data-wire="${wid}"]`)) {
    const v = w.vertices[Number(c.dataset.vertex)];
    if (v) { c.setAttribute('cx', v.x * GRID); c.setAttribute('cy', v.y * GRID); }
  }
}

function paintWires(wireIds) {
  for (const wid of wireIds) {
    const w = sch.wires.find(x => x.id === wid);
    if (!w) continue;
    /*
     * 拖拽过程中不重建整图，这里直接取顶点渲染。
     * 必须再过一次 orthoPoints：元件被拖走的瞬间，端点还绑在引脚上、
     * 另一端却已经移位，两点之间会临时变成斜段，若原样渲染就是用户看到的斜线。
     */
    const vs = sch.orthoPoints ? sch.orthoPoints(w.vertices) : w.vertices;
    const pts = vs.map(v => `${v.x * GRID},${v.y * GRID}`).join(' ');
    for (const el of root.querySelectorAll(`polyline[data-wire="${wid}"]`)) el.setAttribute('points', pts);
  }
}

/** 拖动导线/顶点时同步更新结点圆点的位置（不整图重绘） */
function paintJunctionDots() {
  for (const c of root.querySelectorAll('circle[data-junction]')) {
    const j = sch.junctions.find(x => x.id === c.dataset.junction);
    if (j) { c.setAttribute('cx', j.x * GRID); c.setAttribute('cy', j.y * GRID); }
  }
}

/** 与给定元件相连的导线 id（用于拖拽时同步重画） */
function wiresOf(partIds) {
  const set = new Set(partIds);
  return sch.wires.filter(w => w.vertices.some(v => v.comp && set.has(v.comp))).map(w => w.id);
}

function applyVB() {
  vb.w = Math.max(160, vb.w); vb.h = Math.max(120, vb.h);
  svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`);
}

function fitView() {
  if (!sch) return;
  const bb = schematicBounds(sch);
  const pad = 70;
  const elW = svg.clientWidth || 800, elH = svg.clientHeight || 500;
  // 保持纵横比，避免元件被拉扁
  const aspect = elW / Math.max(1, elH);
  let w = bb.w + pad * 2, h = bb.h + pad * 2;
  if (w / h < aspect) w = h * aspect; else h = w / aspect;
  vb = { x: bb.x - (w - bb.w) / 2, y: bb.y - (h - bb.h) / 2, w, h };
  applyVB();
}

function renderCounts() {
  const issues = sch.diagnostics || [];
  const s = Diagnostics.summary(issues);
  if (!sch.parts.length) {
    $('#schStatus').innerHTML = '<span>元件 0</span><span>导线 0</span><span class="muted">空白画布</span>';
    return;
  }
  $('#schStatus').innerHTML =
    `<span>元件 ${sch.parts.length}</span><span>导线 ${sch.wires.length}</span>` +
    `<span>网络 ${sch.netlist.nets.filter(n => n.members.length).length}</span>` +
    `<span style="color:${s.fatal || s.error ? 'var(--err)' : s.warn ? 'var(--warn)' : 'var(--ok)'}">` +
    `诊断：${s.fatal || s.error ? (s.fatal + s.error) + ' 错误' : '通过'}${s.warn ? ' · ' + s.warn + ' 警告' : ''}</span>`;
}

function setStatus(msg, kind = '') {
  const b = $('#schStatus');
  if (!b) return;
  b.className = 'statusbar ' + (kind === 'err' ? 'err' : kind === 'warn' ? 'warn' : kind === 'ok' ? 'ok' : '');
  b.dataset.msg = msg;
  if (msg) b.innerHTML = `<span>${esc(msg)}</span>`;
  setTimeout(() => { if (b.dataset.msg === msg) renderCounts(); }, 3800);
}
function hint(t) { $('#canvasHint').textContent = t; }

/* ================================================================ 诊断面板 */
function renderDiag(announce = false) {
  const issues = sch.diagnostics || [];
  lastDiag = issues;
  state.evidence.diag = { count: issues.length, errors: issues.filter(i => i.level === 'fatal' || i.level === 'error').length, at: Date.now() };
  const box = $('#diagList');
  box.innerHTML = '';
  /*
   * 空画布不报"没有单片机"这类错误：这是还没开始画，不是画错了。
   * 一进来就红一片会让学生以为平台坏了。
   */
  if (!sch.parts.length) {
    box.innerHTML = '<div class="diag-item info"><b>等待绘制</b>画布上还没有元件，放入元件后这里会实时检查接线。</div>';
    return;
  }
  if (!issues.length) {
    box.innerHTML = '<div class="diag-item ok"><b>接线检查通过</b>未发现常见接线错误。</div>';
    if (announce) toast('接线检查通过，未发现错误', 'ok');
    return;
  }
  const order = { fatal: 0, error: 1, warn: 2, info: 3 };
  issues.sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9));
  for (const it of issues) {
    const cls = it.level === 'fatal' || it.level === 'error' ? 'err' : it.level === 'warn' ? 'warn' : 'info';
    const locatable = (it.targets && it.targets.length) ? ' locatable' : '';
    const node = el('div', { class: 'diag-item ' + cls + locatable, title: locatable ? '点击在原理图中高亮并定位到相关器件/导线' : '' }, [
      el('b', { text: (it.level === 'fatal' ? '严重：' : it.level === 'error' ? '错误：' : it.level === 'warn' ? '警告：' : '提示：') + (it.code || '') }),
      document.createTextNode(it.msg)
    ]);
    node.addEventListener('click', () => {
      const ids = it.targets || [];
      if (!ids.length) return;
      // 选中目标器件/导线，并平滑定位到它们的包围盒；再闪一下便于在密集图纸里看清
      sch.sel = new Set(ids);
      render();
      focusOn(ids);
      flashTargets(ids);
    });
    box.append(node);
  }
  if (announce) {
    const s = Diagnostics.summary(issues);
    toast(s.fatal || s.error ? `发现 ${s.fatal + s.error} 个接线错误` : `仅有 ${s.warn} 条警告`, s.fatal || s.error ? 'err' : 'warn');
  }
}

/**
 * 诊断卡片点击后的定位：把目标器件/导线纳入包围盒，缩放画布到它们。
 * ids 里既可能是器件 id，也可能是导线 id（诊断规则的 targets）。
 */
function targetBounds(ids) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, found = false;
  for (const p of sch.parts.filter(p => ids.includes(p.id))) {
    const b = p.bbox();
    x0 = Math.min(x0, b.x * GRID); y0 = Math.min(y0, b.y * GRID);
    x1 = Math.max(x1, (b.x + b.w) * GRID); y1 = Math.max(y1, (b.y + b.h) * GRID);
    found = true;
  }
  for (const w of sch.wires.filter(w => ids.includes(w.id))) {
    for (const s of w.segments()) {
      x0 = Math.min(x0, s.x1 * GRID); y0 = Math.min(y0, s.y1 * GRID);
      x1 = Math.max(x1, s.x2 * GRID); y1 = Math.max(y1, s.y2 * GRID);
      found = true;
    }
  }
  return found ? { x0, y0, x1, y1 } : null;
}
function focusOn(ids) {
  const b = targetBounds(ids);
  if (!b) return;
  const pad = 80;
  vb = { x: b.x0 - pad, y: b.y0 - pad, w: Math.max(240, b.x1 - b.x0 + pad * 2), h: Math.max(180, b.y1 - b.y0 + pad * 2) };
  applyVB();
}

/** 定位后在目标上闪一个高亮框（3 次），便于在密集图纸里一眼看到 */
function flashTargets(ids) {
  if (!svg) return;
  const b = targetBounds(ids);
  if (!b) return;
  const pad = 12;
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  node.setAttribute('x', b.x0 - pad); node.setAttribute('y', b.y0 - pad);
  node.setAttribute('width', Math.max(24, b.x1 - b.x0 + pad * 2));
  node.setAttribute('height', Math.max(24, b.y1 - b.y0 + pad * 2));
  node.setAttribute('rx', 6);
  node.setAttribute('fill', 'none');
  node.setAttribute('stroke', '#e11d48');
  node.setAttribute('stroke-width', '3');
  node.setAttribute('stroke-dasharray', '8 4');
  node.setAttribute('pointer-events', 'none');
  svg.append(node);
  let n = 0;
  const blink = setInterval(() => {
    node.setAttribute('opacity', (n % 2) ? '0.15' : '1');
    if (++n >= 6) { clearInterval(blink); node.remove(); }
  }, 260);
}

function renderNets() {
  const box = $('#netList');
  const nets = sch.netlist.nets.filter(n => n.members.length > 1);
  if (!nets.length) { box.innerHTML = '<div class="muted">尚无连接多个引脚的网。</div>'; return; }
  box.innerHTML = nets.map(n => {
    const label = sch.netLabel(sch.netlist.nets.indexOf(n));
    const members = n.members.slice(0, 6).map(m => {
      const p = sch.parts.find(x => x.id === m.comp);
      const nm = p?.def.pins[m.pin]?.name || ('#' + m.pin);
      return (p?.def.isMcu ? nm : (p?.label || '?') + '.' + nm);
    });
    const more = n.members.length > 6 ? ` +${n.members.length - 6}` : '';
    return `<div class="net-row"><b>${esc(label)}</b> · ${esc(members.join(', '))}${more}</div>`;
  }).join('');
}

/* ================================================================ 历史 */
function snapshot() { return JSON.stringify(sch.toJSON()); }
function pushHistory() {
  const s = snapshot();
  if (history[histIdx] === s) return;
  history = history.slice(0, histIdx + 1);
  history.push(s);
  if (history.length > 60) history.shift();
  histIdx = history.length - 1;
}
function undo() {
  if (histIdx <= 0) return toast('没有更多可撤销的操作', 'warn');
  histIdx--;
  sch.loadJSON(JSON.parse(history[histIdx]));
  render();   // 撤销/重做保持当前视口，不 fitView 缩放，方便定位刚撤销的位置
}
function redo() {
  if (histIdx >= history.length - 1) return toast('没有更多可重做的操作', 'warn');
  histIdx++;
  sch.loadJSON(JSON.parse(history[histIdx]));
  render();
}

/* ================================================================ 画布交互 */
function toSvg(evt) {
  const pt = svg.createSVGPoint();
  pt.x = evt.clientX; pt.y = evt.clientY;
  const m = svg.getScreenCTM();
  if (!m) return { x: 0, y: 0 };
  const p = pt.matrixTransform(m.inverse());
  return { x: p.x, y: p.y };
}
function toGrid(evt) {
  const p = toSvg(evt);
  return { gx: Math.round(p.x / GRID), gy: Math.round(p.y / GRID), px: p.x, py: p.y };
}

/* ---- 右键快捷菜单（Proteus 风格）：常用器件一步放置，不必回元件库找 ---- */
const CTX_ITEMS = [
  { type: 'vcc', label: 'VCC 电源 (+5V)', ico: 'V' },
  { type: 'gnd', label: 'GND 接地', ico: 'G' },
  /* 接线端子不进右键菜单：只能"连线工具点引脚→点空白"创建，保证端子必连导线 */
  { type: '__junction', label: '接线结点（交叉点）', ico: '●' },
  { sep: true },
  { type: 'resistor', label: '电阻', ico: 'R' },
  { type: 'led', label: '发光二极管', ico: '▷' },
  { type: 'key', label: '按键', ico: 'K' }
];
let ctxMenuEl = null;
function hideCtxMenu() { if (ctxMenuEl) ctxMenuEl.classList.add('hidden'); }
function showCtxMenu(evt, gx, gy, wireId) {
  if (!ctxMenuEl) {
    ctxMenuEl = el('div', { class: 'ctx-menu hidden', id: 'schCtxMenu' });
    $('#canvasWrap').append(ctxMenuEl);
    ctxMenuEl.addEventListener('contextmenu', e => e.preventDefault());
  }
  ctxMenuEl.innerHTML = '';
  // 右键点在导线上：优先给「锁定/解锁」入口，方便固定电源线/跳线不被元件拖动带乱
  if (wireId) {
    const w = sch.wires.find(x => x.id === wireId);
    if (w) {
      const lockBtn = el('button', { class: 'ctx-menu-item', type: 'button' }, [
        el('span', { class: 'ctx-menu-ico', text: w.locked ? '🔓' : '🔒' }),
        el('span', { text: w.locked ? '解锁此导线（恢复自动跟随）' : '锁定此导线（移动元件时不动）' })
      ]);
      lockBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideCtxMenu();
        w.locked = !w.locked;
        pushHistory();
        render();
        setStatus(w.locked ? '导线已锁定：移动元件时保持不动' : '导线已解锁：恢复自动跟随', 'ok');
      });
      ctxMenuEl.append(el('div', { class: 'ctx-menu-title', text: '导线操作' }), lockBtn,
        el('div', { class: 'ctx-menu-sep' }));
    }
  }
  ctxMenuEl.append(el('div', { class: 'ctx-menu-title', text: '放置器件到此处' }));
  for (const it of CTX_ITEMS) {
    if (it.sep) { ctxMenuEl.append(el('div', { class: 'ctx-menu-sep' })); continue; }
    const btn = el('button', { class: 'ctx-menu-item', type: 'button' }, [
      el('span', { class: 'ctx-menu-ico', text: it.ico }),
      el('span', { text: it.label })
    ]);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideCtxMenu();
      if (it.type === '__junction') {
        sch.addJunction(gx, gy);
      } else {
        const p = sch.addPart(it.type, gx, gy);
        if (p) { sch.sel = new Set([p.id]); setStatus(`已放置 ${p.def.label}`, 'ok'); }
      }
    });
    ctxMenuEl.append(btn);
  }
  // 定位：相对 canvasWrap，点菜单不会超出容器
  const wrap = $('#canvasWrap').getBoundingClientRect();
  ctxMenuEl.classList.remove('hidden');
  let px = evt.clientX - wrap.left + 4;
  let py = evt.clientY - wrap.top + 4;
  const mw = ctxMenuEl.offsetWidth, mh = ctxMenuEl.offsetHeight;
  if (px + mw > wrap.width - 4) px = Math.max(4, evt.clientX - wrap.left - mw - 4);
  if (py + mh > wrap.height - 4) py = Math.max(4, evt.clientY - wrap.top - mh - 4);
  ctxMenuEl.style.left = px + 'px';
  ctxMenuEl.style.top = py + 'px';
}

/* ---- 框选：把拖出的栅格矩形画成一条虚线框，并算出命中的元件 ---- */
function marqueeRect() {
  if (!drag || drag.mode !== 'marquee') return null;
  const x1 = Math.min(drag.start.gx, drag.cur.gx), x2 = Math.max(drag.start.gx, drag.cur.gx);
  const y1 = Math.min(drag.start.gy, drag.cur.gy), y2 = Math.max(drag.start.gy, drag.cur.gy);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}
function drawMarquee() {
  const r = marqueeRect();
  if (!r) return;
  if (!drag.rect) {
    /*
     * 选框挂在 <svg> 上而不是 #schRoot 里：整图重绘（render）只替换 schRoot
     * 的内容，挂在 svg 上就不会在拖动过程中被抹掉。
     */
    const node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    node.setAttribute('class', 'marquee');
    node.setAttribute('fill', 'rgba(26,115,232,.10)');
    node.setAttribute('stroke', '#1a73e8');
    node.setAttribute('stroke-width', '1');
    node.setAttribute('stroke-dasharray', '4 3');
    node.setAttribute('pointer-events', 'none');
    svg.append(node);
    drag.rect = node;
  }
  drag.rect.setAttribute('x', r.x * GRID);
  drag.rect.setAttribute('y', r.y * GRID);
  drag.rect.setAttribute('width', Math.max(0, r.w * GRID));
  drag.rect.setAttribute('height', Math.max(0, r.h * GRID));
}
function clearMarquee() {
  if (drag && drag.rect) { drag.rect.remove(); drag.rect = null; }
}
/** 与选择矩形相交的元件 id（包围盒相交即算命中，和视觉上"框住了"一致） */
function marqueeHits() {
  const r = marqueeRect();
  if (!r || !r.w && !r.h) return [];
  const out = [];
  for (const p of sch.parts) {
    const b = p.bbox();
    if (b.x < r.x + r.w && r.x < b.x + b.w && b.y < r.y + r.h && r.y < b.y + b.h) out.push(p.id);
  }
  return out;
}

/* ================================================================ 连线过程的视觉反馈
 *
 * 需求原话："点击一个管脚出现从这个管脚走出的虚线线端作为待连接状态，
 *          点击目标管脚后连接，且当连线时鼠标放在管脚处管脚应显示一个备选状态。
 *          现在的状态是什么反应都没有。"
 *
 * 以前点完第一个引脚，画面上除了状态栏一句提示之外毫无变化，学生根本不知道
 * "我现在到底是在连线、还是点空了"。这里补三件事：
 *   1) 点中源引脚 → 该引脚变大变蓝（起点已锁定）；
 *   2) 鼠标移动时画一条**虚线**，从源引脚按正交折线跟到鼠标，末端带一个小圆圈；
 *   3) 鼠标悬停到任意引脚 → 该引脚放大并变成候选色（绿=可连，点下去就连上）。
 */
const PIN_IDLE = { r: 1.6, fill: '#ffffff', stroke: null };
const PIN_HOVER = { r: 3.8, fill: '#0f9d58', stroke: '#0f9d58' };
const PIN_SOURCE = { r: 4.2, fill: '#1a73e8', stroke: '#1a73e8' };

function pinDotEl(comp, pin) {
  return root.querySelector(`circle.pin-dot[data-part="${comp}"][data-pin="${pin}"]`);
}
function stylePin(el, st) {
  if (!el) return;
  el.setAttribute('r', st.r);
  el.setAttribute('fill', st.fill);
  if (st.stroke) el.setAttribute('stroke', st.stroke);
}

/**
 * 按"当前状态"重画一个引脚的样式：连线起点=蓝、鼠标悬停=绿、其余=白点。
 * 注意要改的是 `circle.pin-dot`（看得见的小圆），不是 `circle.pin-hit`
 * （透明热区）—— 只改热区等于什么都没发生。
 */
function paintPin(comp, pin) {
  const el = pinDotEl(comp, pin);
  if (!el) return;
  const p = sch.pendingWire;
  const isSource = p && p.comp === comp && p.pin === pin;
  const isHover = hoverPin && hoverPin.comp === comp && hoverPin.pin === pin;
  stylePin(el, isSource ? PIN_SOURCE : isHover ? PIN_HOVER : { ...PIN_IDLE, stroke: '#5a6474' });
}

/** 高亮/取消高亮"鼠标下的引脚" */
function setPinHover(hitEl) {
  const next = hitEl ? { comp: hitEl.dataset.part, pin: Number(hitEl.dataset.pin) } : null;
  const prev = hoverPin;
  if (prev && next && prev.comp === next.comp && prev.pin === next.pin) return;
  hoverPin = next;
  if (prev) paintPin(prev.comp, prev.pin);
  if (next) {
    paintPin(next.comp, next.pin);
    if (sch.tool === 'wire') {
      hint(sch.pendingWire
        ? `目标：${pinLabel(next)} —— 点击即完成连线（Esc / 右键取消）`
        : `${pinLabel(next)}：点击从这里开始拉线`);
    }
    return;
  }
  if (sch.tool === 'wire') {
    hint(sch.pendingWire
      ? '已选定起点：移动鼠标到目标引脚，虚线会跟过来，点击完成连线（Esc / 右键取消）。'
      : '连线模式：先点一个引脚作为起点，再点目标引脚；鼠标移到引脚上会高亮显示可连状态。');
  }
}

/** 虚线预览层（挂在 <svg> 上，整图重绘不会把它冲掉） */
function ensurePreview() {
  if (previewLayer && previewLayer.parentNode === svg) return previewLayer;
  previewLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  previewLayer.setAttribute('class', 'wire-preview');
  previewLayer.setAttribute('pointer-events', 'none');
  svg.append(previewLayer);
  return previewLayer;
}
function clearWirePreview() {
  if (previewLayer) previewLayer.innerHTML = '';
}

/**
 * 画"待连接"的虚线：从源引脚按正交折线跟到鼠标。
 * 折线走向与真正连线时的 L 形一致（先横后竖），让学生"看到的"就是"连上的"。
 */
function drawWirePreview(evt) {
  const p = sch.pendingWire;
  const layer = ensurePreview();
  if (!p) { layer.innerHTML = ''; return; }
  const part = sch.parts.find(x => x.id === p.comp);
  if (!part) { layer.innerHTML = ''; return; }
  const a = part.pinGrid(p.pin);
  // 优先吸附到鼠标下的引脚，这样虚线末端会"咬"在引脚上，而不是浮在半个格子外
  let bx, by, snapped = false;
  if (hoverPin) {
    const hp = sch.parts.find(x => x.id === hoverPin.comp);
    if (hp && !(hoverPin.comp === p.comp && hoverPin.pin === p.pin)) {
      const g = hp.pinGrid(hoverPin.pin);
      bx = g.x; by = g.y; snapped = true;
    }
  }
  if (!snapped) {
    const g = toGrid(evt);
    bx = g.gx; by = g.gy;
  }
  const pts = [];
  if (bx === a.x || by === a.y) pts.push([a.x, a.y], [bx, by]);
  else pts.push([a.x, a.y], [bx, a.y], [bx, by]);
  const d = pts.map(q => `${q[0] * GRID},${q[1] * GRID}`).join(' ');
  const col = snapped ? '#0f9d58' : '#1a73e8';
  layer.innerHTML = `
    <polyline points="${d}" fill="none" stroke="${col}" stroke-width="${snapped ? 2.2 : 1.6}"
      stroke-dasharray="6 4" stroke-linecap="round" opacity="0.95"/>
    <circle cx="${a.x * GRID}" cy="${a.y * GRID}" r="5" fill="none" stroke="#1a73e8" stroke-width="1.6"/>
    <circle cx="${bx * GRID}" cy="${by * GRID}" r="${snapped ? 4 : 3.4}"
      fill="${snapped ? '#0f9d58' : '#ffffff'}" stroke="${col}" stroke-width="1.6"/>`;
}

/** 鼠标在画布上移动（没有按下时） */
function onCanvasHover(e) {
  if (!sch) return;
  const t = e.target;
  const pinEl = (t && t.closest) ? t.closest('.pin-hit') : null;
  if (sch.tool === 'wire') {
    setPinHover(pinEl);
    // 悬停已有导线时明确提示"可拾取交叉点"，否则用户不知道点导线也能连
    const wireEl = (t && t.closest) ? t.closest('[data-wire]') : null;
    if (wireEl && sch.pendingWire && !pinEl) {
      hint('这里是已有导线：点击即可放结点并把起点接到这条线上（交叉点拾取）。');
    }
    if (sch.pendingWire) drawWirePreview(e);
    return;
  }
  // 非连线模式：不需要悬停高亮，避免误以为在连线
  if (hoverPin) setPinHover(null);
  clearWirePreview();
}

function bindCanvas() {
  svg.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    /* 连线/放置过程中右键=取消（保留原有习惯，避免半途误弹菜单）；
       空闲时右键=弹出 Proteus 风格快捷菜单，一步放置 VCC/GND/端子/结点等。 */
    if (pendingType || sch.pendingWire) {
      hideCtxMenu();
      pendingType = null; sch.pendingWire = null; $('.canvas-wrap').style.cursor = '';
      setPinHover(null); clearWirePreview();
      hint('已取消放置/连线。');
      render();
      return;
    }
    const { gx, gy } = toGrid(e);
    // 命中导线（从事件目标向上找），用于提供「锁定导线」入口
    let n = e.target, wireId;
    while (n && n !== svg) { if (n.dataset && n.dataset.wire) { wireId = n.dataset.wire; break; } n = n.parentNode; }
    showCtxMenu(e, gx, gy, wireId);
  });
  // 画布上任意左键按下/滚轮先收起菜单，避免它"粘"在屏幕上
  $('#canvasWrap').addEventListener('pointerdown', (e) => {
    if (ctxMenuEl && !ctxMenuEl.contains(e.target)) hideCtxMenu();
  }, true);

  // 鼠标移出画布：清掉悬停高亮与虚线（否则会"粘"在边缘）
  svg.addEventListener('pointerleave', () => {
    setPinHover(null);
    clearWirePreview();
  });

  /**
   * 拖动可调元件（滑动变阻器 pot / 可调电容 capvar）的百分比条：
   * 用轨道的屏幕变换把鼠标位置换算到元件局部坐标，得到 0~100 的百分比，
   * 直接改这一只元件的 DOM（不整图重绘，拖拽才跟手），
   * props 同步更新，松手时由 pointerup 统一记历史。
   */
  function applyVarDrag(d, e) {
    const track = d.track;
    if (!track || !track.ownerSVGElement) return;
    const ctm = track.getScreenCTM();
    if (!ctm) return;
    const pt = track.ownerSVGElement.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    const local = pt.matrixTransform(ctm.inverse());
    const x0 = track.x.baseVal.value, w = track.width.baseVal.value;
    if (!(w > 0)) return;
    let pct = Math.round((local.x - x0) / w * 100);
    pct = Math.max(0, Math.min(100, pct));
    const part = sch.parts.find(x => x.id === d.varId);
    if (!part) return;
    if (part.props.pct === pct) return;
    part.props.pct = pct;
    const armX = x0 + w * pct / 100;
    const q = (role) => root.querySelector(`[data-${d.varAttr}="${d.varId}"][data-${d.varAttr}-role="${role}"]`);
    const arm = q('arm'), arrow = q('arrow'), knob = q('knob'), label = q('label');
    if (arm) { arm.setAttribute('x1', armX); arm.setAttribute('x2', armX); }
    if (arrow) {
      const ry = g2pLocal(part.y + part.def.pins[0].dy);
      if (part.type === 'capvar') {
        const cx = g2pLocal(part.x) + g2pLocal(part.w) / 2;
        arrow.setAttribute('d', `M${armX + 10},${ry - 24} L${cx + 4},${ry - 10} M${cx + 4},${ry - 10} l6,-2 l-2,6 z`);
      } else {
        arrow.setAttribute('d', `M${armX-5},${ry-15} L${armX+5},${ry-15} L${armX},${ry-8} Z`);
      }
    }
    if (knob) knob.setAttribute('x', armX - 5);
    if (label) {
      // props.text 可能自带旧百分比（如 "1kΩ 50%"），去掉尾部百分号再拼当前值，避免出现两个百分比
      const base = String(part.props.text || (part.type === 'capvar' ? formatFaradLocal(part.props.farad) : formatOhmLocal(part.props.ohm)))
        .replace(/\s*\d+%\s*$/, '').trim();
      label.textContent = base + ' ' + pct + '%';
    }
    d.moved = true;
  }
  const g2pLocal = (g) => g * 12;
  function formatOhmLocal(v) {
    const n = Number(v); if (!isFinite(n) || n <= 0) return '?Ω';
    const t = (x) => String(Math.round(x * 100) / 100);
    if (n >= 1e6) return t(n / 1e6) + 'MΩ';
    if (n >= 1e3) return t(n / 1e3) + 'kΩ';
    return t(n) + 'Ω';
  }
  function formatFaradLocal(v) {
    const n = Number(v); if (!isFinite(n) || n <= 0) return '?F';
    const t = (x) => String(Math.round(x * 100) / 100);
    if (n >= 1e-3) return t(n * 1e3) + 'mF';
    if (n >= 1e-6) return t(n * 1e6) + 'µF';
    if (n >= 1e-9) return t(n * 1e9) + 'nF';
    return t(n * 1e12) + 'pF';
  }

  svg.addEventListener('pointerdown', (e) => {
    if (e.button === 2) return;          // 右键交给 contextmenu
    /* 阻止浏览器把 SVG 里的器件标注/端子名称当文本选中：
     * 点导线时若顺带选中附近文字，会显示成一片蓝底白字，看起来像"附近元件都被选中"
     * （用户反复反馈的假象）。画布是交互区，不该有文本选择行为。 */
    if (e.button === 0) e.preventDefault();
    const t = e.target;
    /*
     * 关键修复：SVG 里真正被点中的是最内层的 <rect>/<line>/<text>，
     * 而 data-part 只挂在它们的外层 <g> 上。旧代码直接读 t.dataset，
     * 因此点击元件主体永远拿不到 partId —— 拖不动、删不掉、选不中都是这个原因。
     * 必须用 closest() 向上找。
     */
    const up = (sel) => (t && t.closest ? t.closest(sel) : null);

    /* ---- 中键（滚轮按住）：平移画布。任何工具下都可用 ---- */
    if (e.button === 1) {
      e.preventDefault();
      drag = { mode: 'pan', px: e.clientX, py: e.clientY, vb: { ...vb }, moved: false };
      svg.setPointerCapture(e.pointerId);
      return;
    }

    /* ---- 可调元件（滑动变阻器 / 可调电容）：点/拖百分比条（优先于元件选中与连线） ---- */
    const varEl = up('[data-var],[data-pot]');
    if (varEl) {
      e.preventDefault();
      e.stopPropagation();
      const varAttr = varEl.dataset.var !== undefined ? 'var' : 'pot';
      const vid = varEl.dataset[varAttr];
      const part = sch.parts.find(x => x.id === vid);
      if (!part) return;
      const track = root.querySelector(`[data-${varAttr}="${vid}"][data-${varAttr}-role="track"]`);
      const knob = root.querySelector(`[data-${varAttr}="${vid}"][data-${varAttr}-role="knob"]`);
      drag = {
        mode: 'var', varAttr, varId: vid, track, knob, moved: false,
        partId: vid, origPct: Number(part.props?.pct ?? 50)
      };
      applyVarDrag(drag, e);
      svg.setPointerCapture(e.pointerId);
      return;
    }

    const pinEl = up('[data-pin]');
    const partEl = pinEl || up('[data-part]');
    const wireEl = up('[data-wire]');
    const partId = partEl ? partEl.dataset.part : undefined;
    const pinIdx = pinEl ? pinEl.dataset.pin : undefined;
    let wireId = wireEl ? wireEl.dataset.wire : undefined;
    let vertexIdx = (wireEl && wireEl.dataset.vertex !== undefined) ? Number(wireEl.dataset.vertex) : null;
    const { gx, gy } = toGrid(e);

    /*
     * 修正"点A导线却选中B导线"（用户实测：选中的是不相关的另一根，拖它时该动的不动）：
     * 每条导线有 14px 透明热区，密集区域(按键横排间距≈12px)热区互相覆盖，
     * e.target 命中的是 DOM 里后绘制、盖在上面的那条，不是用户真正想点的那条。
     * 在选择模式、且没点中器件/引脚/顶点手柄时，按几何距离重新挑最近的导线覆盖 wireId。
     */
    if (wireId && !partId && !pinIdx && vertexIdx === null && sch.tool === 'select') {
      const near = sch.nearestWire(gx, gy);
      if (near && near.wire.id !== wireId) {
        wireId = near.wire.id;
        vertexIdx = null;   // 换线后手柄索引失效
      }
    }

    /* ---- 放置新模式 ---- */
    if (pendingType) {
      const p = sch.addPart(pendingType, gx, gy);
      if (p) {
        sch.sel = new Set([p.id]);
        pushHistory();
        setStatus(`已放置 ${DEVICE_DEFS[pendingType].label}`, 'ok');
      }
      pendingType = null;
      $('.canvas-wrap').style.cursor = '';
      render();
      return;
    }

    /* ---- 仿真运行中点按键：模拟"按一下"（约 0.13 秒的脉冲随后自动松开） ---- */
    if (partId && state.running && state.sim) {
      const part = sch.parts.find(x => x.id === partId);
      if (part && part.type === 'key') {
        const st = state.sim.devices.get(partId);
        if (st) {
          st.pressed = true;
          render();
          setStatus('按键已按下（随即松开）——请观察端口电平与波形变化', 'ok');
          setTimeout(() => {
            const s2 = state.sim;
            if (!s2) return;
            const st2 = s2.devices.get(partId);
            if (st2) st2.pressed = false;
            try { render(); } catch { /* 已切走视图时忽略 */ }
          }, 130);
          return;
        }
      }
    }

    /* ---- 接线结点工具：点击导线放结点 ---- */
    if (sch.tool === 'junction') {
      const j = sch.addJunction(gx, gy);
      if (j) { sch.sel = new Set([j.id]); pushHistory(); }
      render();
      return;
    }

    /* ---- 删除模式：点接线结点移除 ---- */
    if (sch.tool === 'delete' && !pinIdx) {
      const j = sch.junctionAt(gx, gy);
      if (j) {
        sch.removeJunction(gx, gy);
        pushHistory(); render(); setStatus('已移除接线结点', 'ok');
        return;
      }
    }

    /* ---- 连线：点引脚 ---- */
    if (pinIdx !== undefined && sch.tool === 'wire') {
      const hit = { comp: partId, pin: Number(pinIdx) };
      if (!sch.pendingWire) {
        sch.pendingWire = hit;
        hint(`起点：${pinLabel(hit)}。请点击目标引脚（虚线会跟着鼠标走，右键或 Esc 取消）。`);
        render();
        // 立刻画一次预览，让"已经进入待连接状态"这件事马上可见
        drawWirePreview(e);
      } else {
        const a = sch.pendingWire, b = hit;
        const A = sch.parts.find(x => x.id === a.comp), B = sch.parts.find(x => x.id === b.comp);
        if (A && B) {
          const ga = A.pinGrid(a.pin), gb = B.pinGrid(b.pin);
          const w = sch.connectPin(
            { comp: A.id, pin: a.pin, gx: ga.x, gy: ga.y },
            { comp: B.id, pin: b.pin, gx: gb.x, gy: gb.y });
          if (w) pushHistory();
        }
        sch.pendingWire = null;
        clearWirePreview();
        render();
      }
      return;
    }

    /* ---- 连线模式：点击已有导线 → 把该点作为连接目标（交叉点拾取） ---- */
    if (sch.tool === 'wire' && wireId && !pinIdx) {
      const w = sch.wires.find(x => x.id === wireId);
      if (!w || !sch.pendingWire) {
        if (w) { hint('请先点一个引脚作为起点，再点导线交叉点完成连接。'); }
        return;
      }
      const A = sch.parts.find(x => x.id === sch.pendingWire.comp);
      if (!A) { sch.pendingWire = null; return; }
      const other = sch.wires.find(x => x.id === wireId);
      if (!other) { sch.pendingWire = null; return; }
      /*
       * 正确接法（修旧 bug）：
       *   1) 把点击点吸附到目标导线上的精确格点；
       *   2) 在该点放接线结点；
       *   3) 从起点引脚画一段导线**到这个点**（终点是落在目标导线上的自由端点）。
       * 网表靠"两条导线经过同一结点"把两段并为同一网络。
       * 旧代码错在把起点接到了目标导线的首引脚 other.a —— 于是线跑到导线另一头、
       * 点击处只剩一个孤零零的结点，看起来"只放结点不接线"。
       */
      const proj = sch.projectOnWire(other, gx, gy) || { x: gx, y: gy };
      const j = sch.addJunction(proj.x, proj.y);
      if (j) {
        const ga = A.pinGrid(sch.pendingWire.pin);
        sch.connectPinToPoint({ comp: A.id, pin: sch.pendingWire.pin, gx: ga.x, gy: ga.y }, proj.x, proj.y);
        pushHistory();
        setStatus('已把引脚接到导线交叉点（线已连上，该处放了接线结点）', 'ok');
      }
      sch.pendingWire = null; clearWirePreview(); render();
      return;
    }

    /* ---- 删除模式 ---- */
    if (sch.tool === 'delete') {
      if (wireId) {
        const dw = sch.wires.find(w => w.id === wireId);
        // 与这根被删导线相连的结点一并删除（主干还在经过该点时也不能漏）
        const onWire = dw ? sch.removeJunctionsOnWire(dw) : 0;
        sch.wires = sch.wires.filter(w => w.id !== wireId);
        sch.sel.delete(wireId);
        const pruned = onWire + sch.pruneOrphanJunctions();
        sch.refresh(); render(); pushHistory();
        setStatus(pruned ? `已删除导线及其 ${pruned} 个结点` : '已删除导线', 'ok');
        return;
      }
      if (partId && !pinIdx) {
        // 旧代码少了 render()，删除后界面不刷新，看起来像"删除无效"
        sch.removeParts([partId]);
        sch.sel.delete(partId);
        render(); pushHistory();
        setStatus('已删除元件', 'ok');
        return;
      }
      return;
    }

    /* ---- 选择 / 拖动 ---- */
    if (partId && !pinIdx) {
      /*
       * 双击开属性：只在"上一次是原地点击（没拖动）"时才成立。
       * 早先的写法在 pointerdown 里就记账，导致"单击选中 → 立刻按下拖动"
       * 的第二次按下被误判成双击，拖动时弹出参数框。
       * 现在记账放在 pointerup 且要求 drag.moved === false，拖动永远不会误触。
       */
      const now = Date.now();
      /*
       * 这里**不立即**开属性弹窗。原因：用户"单击选中 → 紧接着按下拖动"的两下
       * 在时间上与双击无法区分，若按下即弹窗，拖动就会被参数框打断。
       * 因此只登记"这可能是一次双击的第二下"，等 pointerup 确认没有位移后再决定。
       */
      const dblCandidate = !e.shiftKey && lastClickPart === partId && (now - lastClickAt) < 400;

      /*
       * 由连线创建的接线端子：与导线端点绑定，禁止单独拖动/分离，
       * 否则端子会被拖离导线导致断路（用户明确要求"除非直接删除该条导线"）。
       * 判据是"有导线顶点 comp 绑定该端子"，自动覆盖历史题库里已保存的端子。
       */
      const hitPart = sch.parts.find(p => p.id === partId);
      if (hitPart?.type === 'terminal' && sch.wires.some(w => w.vertices.some(v => v.comp === partId))) {
        if (!e.shiftKey) sch.sel = new Set([partId]);
        render();
        // 双击仍可编辑端子网络标号（引出器件/引脚）
        const now = Date.now();
        if (!e.shiftKey && lastClickPart === partId && now - lastClickAt < 400) {
          lastClickPart = null; lastClickAt = 0;
          editPartProps(hitPart);
        } else { lastClickPart = partId; lastClickAt = now; }
        return;   // 静默拒绝拖动，不弹提示
      }
      if (e.shiftKey) { sch.sel.has(partId) ? sch.sel.delete(partId) : sch.sel.add(partId); }
      else if (!sch.sel.has(partId)) sch.sel = new Set([partId]);
      render();
      drag = {
        mode: 'move', start: { gx, gy }, ids: [...sch.sel], dblCandidate,
        orig: new Map([...sch.sel].map(id => {
          const p = sch.parts.find(x => x.id === id); return [id, { x: p.x, y: p.y }];
        })), moved: false
      };
      // 缓存被拖元件与相连导线的 DOM 引用，拖动时只改这些节点（见 paintDrag）
      drag.els = new Map();
      for (const id of drag.ids) drag.els.set(id, root.querySelector(`g.part[data-part="${id}"]`));
      drag.wireIds = wiresOf(drag.ids);
      svg.setPointerCapture(e.pointerId);
      return;
    }
    /* ---- 导线：拖顶点 / 拖动整条线 ---- */
    if (wireId) {
      if (!sch.sel.has(wireId)) sch.sel = new Set([wireId]);
      render();
      const w = sch.wires.find(x => x.id === wireId);
      if (!w) return;
      if (vertexIdx !== null && !w.vertices[vertexIdx].comp) {
        const vx = w.vertices[vertexIdx].x, vy = w.vertices[vertexIdx].y;
        drag = {
          mode: 'vertex', wireId, idx: vertexIdx,
          start: { gx, gy }, orig: { x: vx, y: vy },
          // 以该自由顶点为端点的接线结点跟着顶点走，不会留在原地脱开
          juncAtVertex: sch.junctions.filter(j => Math.abs(j.x - vx) <= 0.5 && Math.abs(j.y - vy) <= 0.5),
          moved: false
        };
        svg.setPointerCapture(e.pointerId);
        return;
      }
      // 整条线平移：只移动没有绑定引脚的自由顶点，端点仍锁在元件上
      let free = w.vertices.map((v, i) => (v.comp ? -1 : i)).filter(i => i >= 0);
      /*
       * N+103 根治"一拽导线就把结点单独拎出来"：
       * 落在接线结点上的自由顶点是【公共连接点】（如按键横线端点连到 GND 竖线的结点），
       * 它不是普通拐点——把它当普通顶点平移会让端点脱离结点、连接断开。
       * 处理：这类顶点作为锚点保持不动（不加入 orig），结点也保持不动；
       * 其余自由顶点照常平移。用户想改公共连接，应删除结点或移动整条支路。
       */
      const anchored = new Set();
      for (const i of free) {
        const v = w.vertices[i];
        if (sch.junctions.some(j => Math.abs(j.x - v.x) <= 0.5 && Math.abs(j.y - v.y) <= 0.5)) anchored.add(i);
      }
      free = free.filter(i => !anchored.has(i));
      if (free.length) {
        drag = {
          mode: 'wire', wireId, start: { gx, gy },
          orig: new Map(free.map(i => [i, { x: w.vertices[i].x, y: w.vertices[i].y }])), moved: false
        };
        svg.setPointerCapture(e.pointerId);
      }
      return;
    }
    /* 空白：框选（左键拖出矩形）或取消选择；平移画布改用按住滚轮 */
    if (sch.tool === 'select') {
      drag = {
        mode: 'marquee', start: { gx, gy }, cur: { gx, gy },
        base: new Set(e.shiftKey ? sch.sel : []), moved: false, rect: null
      };
      svg.setPointerCapture(e.pointerId);
      hint('拖出方框可框选元件；按住鼠标滚轮拖动可平移画布。');
      return;
    }
    /*
     * 连线模式 + 已选起点、点空白：Proteus 式放置接线端口。
     * 从起点引脚拉出的悬空导线落在此处，就地生成一个接线端子并接上；
     * 双击端子即可用现有「引出器件 / 器件引脚」下拉定义它的网络标号。
     */
    if (sch.tool === 'wire' && sch.pendingWire) {
      const a = sch.pendingWire;
      const A = sch.parts.find(x => x.id === a.comp);
      /*
       * 端子本体已缩小到 1 格、引脚落在左上角。放置时 y 取起点引脚所在行，
       * 导线从引脚水平引出；x 由点击列决定——连续引脚只要在同一列依次点击，
       * 端子就紧贴排列、导线水平等长并列（配合缩小后的端子，不再长短不一）。
       */
      const ga = A ? A.pinGrid(a.pin) : null;
      const targetX = gx, targetY = ga ? ga.y : gy;
      /*
       * 智能朝向：从器件左侧引脚引出（或端子落在起点左侧）时，端子旋转 180°，
       * 使绿色圆头朝左、与右侧端子镜像对称；导线仍水平咬住端子引脚。
       * 旋转后 pinGrid(0) 有偏移，先反推放置坐标，保证引脚精确落在 (targetX,targetY)。
       */
      const t = sch.addPart('terminal', 0, 0, { checkOverlap: false });
      if (t) {
        const leftSide = ga && (ga.side === 'left' || targetX < ga.x);
        t.rot = leftSide ? 180 : 0;
        const off = t.pinGrid(0);
        t.x = targetX - off.x; t.y = targetY - off.y;
      }
      if (A && t) {
        const gt = t.pinGrid(0);
        sch.connectPin({ comp: A.id, pin: a.pin, gx: ga.x, gy: ga.y },
                       { comp: t.id, pin: 0, gx: gt.x, gy: gt.y });
        sch.sel = new Set([t.id]);
        pushHistory();
        setStatus('已在此放置接线端子，双击端子可定义其对应管脚', 'ok');
      }
      sch.pendingWire = null;
      clearWirePreview(); render();
      return;
    }
    // 连线/删除模式下点空白：只是取消当前操作，不移动视图
    sch.pendingWire = null;
    sch.sel.clear();
    render();
  });

  svg.addEventListener('pointermove', (e) => {
    if (!drag) { onCanvasHover(e); return; }
    if (drag.mode === 'var') { applyVarDrag(drag, e); return; }
    if (drag.mode === 'pan') {
      const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
      const k = vb.w / (svg.clientWidth || 1);
      vb.x = drag.vb.x - dx * k; vb.y = drag.vb.y - dy * k;
      applyVB();
      drag.moved = true;
      return;
    }
    if (drag.mode === 'marquee') {
      const p = toGrid(e);
      drag.cur = { gx: p.gx, gy: p.gy };
      if (p.gx !== drag.start.gx || p.gy !== drag.start.gy) drag.moved = true;
      drawMarquee();
      /*
       * 命中的判定用"元件包围盒与选择矩形相交"，与画图时看到的一致。
       * 只在命中集合发生变化时才重绘整图 —— 每移动一像素都重绘会把拖拽拖卡。
       */
      const hits = marqueeHits();
      const next = new Set([...drag.base, ...hits]);
      if (next.size !== sch.sel.size || [...next].some(id => !sch.sel.has(id))) {
        sch.sel = next;
        render();
        drawMarquee();      // render 会重建 root，选框要重新挂上去（它挂在 svg 上，仍可见）
      }
      return;
    }
    if (drag.mode === 'move') {
      const { gx, gy } = toGrid(e);
      const dx = gx - drag.start.gx, dy = gy - drag.start.gy;
      if (!dx && !dy) return;
      for (const id of drag.ids) {
        const p = sch.parts.find(x => x.id === id);
        const o = drag.orig.get(id);
        if (!p || !o) continue;
        const nx = o.x + dx, ny = o.y + dy;
        p.x = nx; p.y = ny;
        // 不能与其它元件重叠
        const clash = sch.parts.find(q => q.id !== p.id && q.overlaps(p));
        if (clash) { p.x = o.x; p.y = o.y; setStatus('移动受阻：元件不可重叠', 'warn'); }
      }
      /*
       * 移动器件时导线不自适应：只把绑在引脚上的端点跟过去，走线与拐点保持原样。
       * 旧版在这里调 rerouteWires 做整线重排，导致拖动一个元件时满屏导线跟着跳，
       * 学生无法照着参考图对齐。Proteus 的语义是"导线被拉伸、不重新规划"，此处照此。
       * rebindWireEndpoints 仅更新端点并做最小正交维持，不会跨图重排。
       */
      sch.rebindWireEndpoints(drag.ids);
      drag.moved = true;
      // 关键：拖动过程中只做增量绘制（改 transform / points），不重建整图
      paintDrag(drag.ids, drag.wireIds);
      return;
    }

    if (drag.mode === 'vertex') {
      const { gx, gy } = toGrid(e);
      const w = sch.wires.find(x => x.id === drag.wireId);
      if (!w) return;
      const v = w.vertices[drag.idx];
      if (!v || v.comp) return;
      const nx = drag.orig.x + (gx - drag.start.gx);
      const ny = drag.orig.y + (gy - drag.start.gy);
      if (v.x === nx && v.y === ny) return;
      v.x = nx; v.y = ny;
      // 用户亲手拖过这个拐点后，就不再让它自动跟随（交还给人工）
      if (v.auto) v.auto = false;
      // 结点若正压在自由顶点上，跟着顶点移动
      if (drag.juncAtVertex && drag.juncAtVertex.length) {
        for (const j of drag.juncAtVertex) { j.x = v.x; j.y = v.y; }
        paintJunctionDots();
      }
      drag.moved = true;
      // 拖拐点也必须保持横平竖直，否则一拖就出斜线
      if (sch.normalizeWire) sch.normalizeWire(w);
      paintWireWithHandles(drag.wireId);
      return;
    }

    if (drag.mode === 'wire') {
      const { gx, gy } = toGrid(e);
      const dx = gx - drag.start.gx, dy = gy - drag.start.gy;
      if (!dx && !dy) return;
      const w = sch.wires.find(x => x.id === drag.wireId);
      if (!w) return;
      for (const [i, o] of drag.orig) {
        const v = w.vertices[i];
        if (v && !v.comp) { v.x = o.x + dx; v.y = o.y + dy; }
      }
      // N+103：落在结点上的端点已作为锚点排除在 orig 之外，保持不动；结点本身也不动，
      // 因此公共连接（按键横线端点 ↔ GND 竖线结点）在整线平移时永不脱开。
      drag.moved = true;
      paintWires([drag.wireId]);
      return;
    }
  });

  svg.addEventListener('pointerup', (e) => {
    if (drag && drag.mode === 'marquee') {
      clearMarquee();
      // 没拖出面积、也没按 Shift → 视作"点空白"，清空选择
      if (!drag.moved && !e.shiftKey) { sch.sel.clear(); render(); }
      else {
        const n = sch.sel.size;
        setStatus(n ? `已选中 ${n} 个元件` : '未框选到元件', n ? 'ok' : '');
      }
      drag = null;
      try { svg.releasePointerCapture(e.pointerId); } catch { }
      return;
    }
    // 任何拖动（元件/导线/拐点）结束后都记一条撤销记录
    if (drag && drag.moved) {
      /* 松手时不再整线重排/消解重叠：与拖动过程一致，导线保持原走向。
       * 端点已在 pointermove 里跟随引脚，电气连通不受影响。 */
      pushHistory();
    }
    // 拖动期间是增量绘制，这里做一次完整重绘：清掉临时 transform、刷新净表/诊断/统计
    if (drag && drag.moved) { sch.refresh(); render(); }

    if (drag && drag.mode === 'move' && !drag.moved && drag.ids && drag.ids.length === 1) {
      if (drag.dblCandidate) {
        // 两次按下之间没有产生位移 → 判定为双击，此时才弹参数框
        lastClickPart = null; lastClickAt = 0;
        const p = sch.parts.find(x => x.id === drag.ids[0]);
        if (p) editPartProps(p);
      } else {
        lastClickPart = drag.ids[0]; lastClickAt = Date.now();
      }
    } else if (drag && drag.moved) {
      // 发生过拖动：清掉点击记录，避免"拖完再点一下"被误判成双击
      lastClickPart = null; lastClickAt = 0;
    }
    drag = null;
    try { svg.releasePointerCapture(e.pointerId); } catch { }
  });

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = toSvg(e);
    const f = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    const nw = Math.min(4000, Math.max(140, vb.w * f));
    const k = nw / vb.w;
    vb.x = p.x - (p.x - vb.x) * k;
    vb.y = p.y - (p.y - vb.y) * k;
    vb.w = nw; vb.h = vb.h * k;
    applyVB();
  }, { passive: false });

  // 拖放放置
  svg.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  svg.addEventListener('drop', (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('text/plain') || pendingType;
    if (!type || !DEVICE_DEFS[type]) return;
    const { gx, gy } = toGrid(e);
    const p = sch.addPart(type, gx, gy);
    if (p) { sch.sel = new Set([p.id]); pushHistory(); render(); }
    pendingType = null;
  });

  window.addEventListener('resize', () => applyVB());
}

function pinLabel(hit) {
  const p = sch.parts.find(x => x.id === hit.comp);
  const name = p?.def.pins[hit.pin]?.name || '?';
  // 单片机只显示引脚名（P1.0 / XTAL1…）；其它元件加元件名做前缀，
  // 但像 GND 符号这种"元件名与引脚名相同"的就不重复写了，否则会出现 "GND.GND"。
  if (p?.def.isMcu) return name;
  const lab = p?.label || '';
  if (!lab || lab === name) return name;
  return lab + '.' + name;
}

function onKey(e) {
  if (state.view !== 'circuit') return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') return;
  if (e.key === 'Escape') {
    hideCtxMenu();
    pendingType = null; sch.pendingWire = null; sch.sel.clear();
    setPinHover(null); clearWirePreview(); render(); return;
  }
  if (e.key === 'v' || e.key === 'V') { $('.tool-btn[data-tool=select]').click(); }
  if (e.key === 'w' || e.key === 'W') { $('.tool-btn[data-tool=wire]').click(); }
  if (e.key === 'd' || e.key === 'D') { $('.tool-btn[data-tool=delete]').click(); }
  if (e.key === 'j' || e.key === 'J') { $('.tool-btn[data-tool=junction]').click(); }
  if (e.key === 'r' || e.key === 'R') { if (sch.sel.size) sch.rotateParts([...sch.sel]); }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (!sch.sel.size) return;
    e.preventDefault();
    const ids = [...sch.sel];
    const partIds = ids.filter(id => sch.parts.some(p => p.id === id));
    const wireIds = ids.filter(id => sch.wires.some(w => w.id === id));
    const junctionIds = ids.filter(id => sch.junctions.some(j => j.id === id));
    if (partIds.length) sch.removeParts(partIds);
    if (wireIds.length) {
      for (const wid of wireIds) {
        const w = sch.wires.find(x => x.id === wid);
        if (w) sch.removeJunctionsOnWire(w);
      }
      sch.wires = sch.wires.filter(w => !wireIds.includes(w.id));
      sch.pruneOrphanJunctions();
      sch.refresh();
    }
    if (junctionIds.length) {
      sch.junctions = sch.junctions.filter(j => !junctionIds.includes(j.id));
      sch.refresh();
    }
    render(); pushHistory();
    if (ids.length) setStatus(`已删除 ${ids.length} 个选中对象`, 'ok');
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); copySelectedParts(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteParts(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
}

/* ================================================================ 复制 / 粘贴
 * 只复制元件（含属性/旋转/镜像），不复制导线：导线要重新连，避免复制后
 * 一根线两端指向新元件造成难查的重叠。剪贴板是内存级的，刷新即清空。
 */
let partClipboard = [];
let pasteOffset = 0;
function copySelectedParts() {
  const ids = [...sch.sel];
  const parts = ids.map(id => sch.parts.find(p => p.id === id)).filter(Boolean);
  if (!parts.length) { setStatus('请先选中要复制的元件', 'warn'); return; }
  partClipboard = parts.map(p => ({
    type: p.type, x: p.x, y: p.y, rot: p.rot, mirror: !!p.mirror,
    props: JSON.parse(JSON.stringify(p.props || {}))
  }));
  pasteOffset = 0;
  setStatus(`已复制 ${parts.length} 个元件（Ctrl+V 粘贴）`, 'ok');
}
function pasteParts() {
  if (!partClipboard.length) { setStatus('剪贴板为空，请先 Ctrl+C 复制元件', 'warn'); return; }
  pasteOffset += 2;                       // 每次粘贴向右下错开 2 格，避免压在原图上
  const made = [];
  for (const src of partClipboard) {
    const x = src.x + pasteOffset, y = src.y + pasteOffset;
    const p = sch.addPart(src.type, x, y, { checkOverlap: false });
    if (!p) continue;
    p.rot = src.rot; p.mirror = src.mirror;
    Object.assign(p.props, src.props);
    made.push(p.id);
  }
  if (!made.length) return;
  sch.sel = new Set(made);
  sch.refresh(); render(); pushHistory();
  setStatus(`已粘贴 ${made.length} 个元件（再按 Ctrl+V 继续错开粘贴）`, 'ok');
}

/* ================================================================ 预设 / 存取 */
/**
 * 教师：把当前画布保存为该实验的预设原理图。
 * 按钮只在"画布与上次载入/保存时不一样"时出现，避免教师平时画图被误点。
 */
let presetBaseline = '';
function snapshotSch() {
  try { return JSON.stringify(sch.toJSON()); } catch { return ''; }
}
function markPresetBaseline() {
  presetBaseline = snapshotSch();
  updatePresetSchButton();
}
function updatePresetSchButton() {
  const btn = $('#btnSavePresetSch');
  if (!btn) return;
  const isTeacher = state.user?.role === 'teacher';
  const pid = presetEdit?.problemId || state.circuitProblem || state.problem?.id || '';
  /*
   * 教师身份下按钮**常显**（以前要 baseline+改动+关联实验三者齐才出现，
   * 教师从题库打开图或没载入预设时看不到，误以为"保存预设被删了"）。
   * 条件不足时弱化样式、改标题说明原因，点击时由 savePresetEdit 给明确引导。
   */
  btn.classList.toggle('hidden', !isTeacher);
  const ready = !!pid && !!(sch && sch.parts.length);
  btn.classList.toggle('ghost', !ready);
  if (ready) {
    const p = (state.problems || []).find(x => x.id === pid);
    btn.title = `把当前画布保存为「${p?.title || pid}」的预设原理图`;
  } else {
    btn.title = '请先从「实验题目」选中实验并载入预设电路，或点「对应原理图」进入后再保存';
  }
}

function loadPreset(name, silent = false) {
  const s = PRESETS[name]?.();
  if (!s) return false;
  sch.parts = s.parts; sch.wires = s.wires;
  sch.sel.clear(); sch.pendingWire = null;
  sch.refresh();
  render(); fitView(); pushHistory();
  bindCircuit(sch);
  const sel = $('#presetSelect');
  if (sel) sel.disabled = false;
  hint('点击元件可选中（蓝色虚线框），拖动可移动，按 Delete/Backspace 删除选中对象；按住鼠标滚轮拖拽可平移画布；在空白处拖出方框可框选多个元件。');
  if (!silent) toast('已载入预设电路：' + ($('#presetSelect option[value="' + name + '"]')?.textContent || name), 'ok');
  markPresetBaseline();
  return true;   // 调用方要靠它判断成败（曾经漏写，导致"刚载入就被当成失败清空"）
}

async function saveSketch() {
  if (!sch.parts.length) return toast('原理图为空', 'warn');
  const r = await promptBox('保存原理图作品', [
    { name: 'name', label: '作品名称', value: (state.problem?.title || '我的电路') + ' ' + new Date().toLocaleDateString('zh-CN') }
  ]);
  if (!r) return;
  try {
    const id = 'sk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await api('/api/sketches', {
      method: 'POST',
      body: { id, name: r.name, problemId: state.problem?.id || '', json: JSON.stringify(sch.toJSON()) }
    });
    toast('已保存到「我的作品」', 'ok');
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

async function loadSketchList() {
  try {
    const { sketches } = await api('/api/sketches');
    if (!sketches.length) return toast('还没有保存过作品', 'warn');
    const wrap = document.createElement('div');
    for (const s of sketches) {
      const row = el('div', { class: 'ev-item', style: 'cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px' }, [
        el('div', {}, [
          el('b', { text: s.name }),
          el('div', { class: 'small muted', text: (s.problem_id || '未关联实验') + ' · ' + new Date(s.updated_at).toLocaleString('zh-CN') })
        ])
      ]);
      const del = el('button', { class: 'btn danger sm', text: '删除' });
      del.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (!await confirmBox('删除作品', `确定删除「${s.name}」？`)) return;
        await api('/api/sketches/' + encodeURIComponent(s.id), { method: 'DELETE' });
        row.remove(); toast('已删除', 'ok');
      });
      row.append(del);
      row.addEventListener('click', async (ev) => {
        if (ev.target === del) return;
        const d = await api('/api/sketches/' + encodeURIComponent(s.id));
        sch.loadJSON(JSON.parse(d.sketch.json));
        render(); fitView(); pushHistory(); bindCircuit(sch);
        closeModal(); toast('已载入作品', 'ok');
      });
      wrap.append(row);
    }
    modal('我的原理图作品', wrap);
  } catch (e) { toast(e.message, 'err'); }
}

function exportSvg() {
  if (!sch.parts.length) return toast('原理图为空', 'warn');
  const { svg: inner } = renderSchematic(sch, state.sim || null);
  const bb = schematicBounds(sch);
  const out = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bb.x - 20} ${bb.y - 20} ${bb.w + 40} ${bb.h + 40}" width="${bb.w + 40}" height="${bb.h + 40}">
<rect x="${bb.x - 20}" y="${bb.y - 20}" width="${bb.w + 40}" height="${bb.h + 40}" fill="#ffffff"/>
${inner}</svg>`;
  const blob = new Blob([out], { type: 'image/svg+xml' });
  const a = el('a', { href: URL.createObjectURL(blob), download: 'schematic.svg' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已导出 SVG', 'ok');
}

/* 供外部（仿真视图）调用 */
export function currentSchematic() { return sch; }
export function refreshCircuit() { render(); }

/* ================================================================ 元件参数编辑
 * 提示：仿真按逻辑电平建模（高/低、上拉/下拉、边沿），
 * 阻容/电感/晶振数值用于标注、报告与教学讨论，不参与模拟量计算。
 * 界面上会明确写出这一点，避免学生误以为改了电阻就能改变亮度。
 */
const PROP_SCHEMA = {
  resistor: { key: 'ohm', label: '阻值', fmt: fmtOhm, ex: '220 / 1k / 4.7k' },
  pot: { key: 'ohm', label: '总阻值', fmt: fmtOhm, ex: '1k / 10k / 100k' },
  resistor_net: { key: 'ohm', label: '单路阻值', fmt: fmtOhm, ex: '1k / 10k' },
  capacitor: { key: 'farad', label: '容值', fmt: fmtFarad, ex: '30p / 100n / 10u' },
  capacitor_pol: { key: 'farad', label: '容值', fmt: fmtFarad, ex: '10u / 100u' },
  capvar: { key: 'farad', label: '最大容值', fmt: fmtFarad, ex: '30p / 100p / 10u' },
  inductor: { key: 'henry', label: '电感', fmt: fmtHenry, ex: '1m / 10u' },
  crystal: { key: 'hz', label: '频率', fmt: fmtHz, ex: '12M / 11.0592M' },
  led: { key: 'vf', label: '正向压降 (V)', fmt: v => v + 'V', ex: '1.8' },
  diode: { key: 'vf', label: '正向压降 (V)', fmt: v => v + 'V', ex: '0.7' }
};

function fmtOhm(v) {
  if (!isFinite(v)) return '';
  if (v >= 1e6) return trim(v / 1e6) + 'MΩ';
  if (v >= 1e3) return trim(v / 1e3) + 'kΩ';
  return trim(v) + 'Ω';
}
function fmtFarad(v) {
  if (v >= 1e-3) return trim(v * 1e3) + 'mF';
  if (v >= 1e-6) return trim(v * 1e6) + 'µF';
  if (v >= 1e-9) return trim(v * 1e9) + 'nF';
  return trim(v * 1e12) + 'pF';
}
function fmtHenry(v) {
  if (v >= 1) return trim(v) + 'H';
  if (v >= 1e-3) return trim(v * 1e3) + 'mH';
  return trim(v * 1e6) + 'µH';
}
function fmtHz(v) {
  if (v >= 1e6) return trim(v / 1e6) + 'MHz';
  if (v >= 1e3) return trim(v / 1e3) + 'kHz';
  return trim(v) + 'Hz';
}
function trim(n) { return String(Number(n.toFixed(4))); }

/** 解析 "4.7k" "100nF" "10u" 这类工程写法 */
function parseSi(text, key) {
  const t = String(text || '').trim().replace(/[，,]/g, '');
  if (!t) return null;
  const m = t.match(/^([0-9]*\.?[0-9]+)\s*([pnuµmkKMGT]?)\s*[A-Za-zΩ]*$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!isFinite(num)) return null;
  const suf = m[2];
  const scale = {
    'p': 1e-12, 'n': 1e-9, 'u': 1e-6, 'µ': 1e-6, 'm': 1e-3,
    'k': 1e3, 'K': 1e3, 'M': 1e6, 'G': 1e9, 'T': 1e12
  };
  if (!suf) return num;
  // 频率/电感/电容都按 SI 前缀；电阻同理（kΩ/MΩ）
  return num * (scale[suf] || 1);
}

function bindPropsUI() {
  const btn = $('#btnProps');
  if (btn) btn.addEventListener('click', openProps);
  /*
   * 不用原生 dblclick：pointerdown 里会 render() 重建 DOM，
   * 两次点击落在不同节点上，浏览器的双击判定会失效。
   * 改为在 pointerdown 中按"同一元件 + 400ms 内二次按下"自行判定。
   */
}

function openProps() {
  const ids = [...sch.sel].filter(id => sch.parts.some(p => p.id === id));
  if (!ids.length) return toast('请先点选一个元件，或直接双击元件打开属性', 'warn');
  const part = sch.parts.find(p => p.id === ids[0]);
  if (part) editPartProps(part);
}

function editPartProps(part) {
  const schema = PROP_SCHEMA[part.type];
  const wrap = el('div', { class: 'props-form' });
  const inputs = {};

  if (schema) {
    const lab = el('label', {}, [schema.label + '（可直接写 ' + schema.ex + '）']);
    const cur = part.props[schema.key];
    const inp = el('input', { class: 'input', value: schema.fmt ? String(cur).replace(/[^0-9.eE+-]/g, '') : (cur ?? ''), placeholder: schema.ex });
    inputs.__val = inp; lab.append(inp); wrap.append(lab);
  }

  /*
   * 可调元件（滑动变阻器 / 可调电容）：总量由上面的 schema 提供，这里补百分比。
   * 用一个数字框（0~100）直接设定，拖动画布上的蓝色滑块则可以实时调整。
   */
  if (part.type === 'pot' || part.type === 'capvar') {
    const lab = el('label', {}, [
      (part.type === 'pot' ? '滑臂位置' : '调节比例') + '（0~100%，也可在画布上直接拖动蓝色滑块）'
    ]);
    const inp = el('input', { class: 'input', type: 'number', min: '0', max: '100', step: '1',
      value: String(part.props.pct ?? 50), placeholder: '0~100' });
    inputs.__pct = inp; lab.append(inp); wrap.append(lab);
    wrap.append(el('div', { class: 'props-note',
      text: part.type === 'pot'
        ? '有效阻值 = 总阻值 × 百分比。例如 1kΩ 调到 50% 时，滑动端相对一端的阻值约为 500Ω（用于标注与教学讨论）。'
        : '有效容值 = 最大容值 × 百分比。例如 100pF 调到 50% 时约为 50pF（用于标注与教学讨论）。' }));
  }
  /* 排阻：单路阻值由 schema 提供，这里补「电阻数量」（2~16），图上的引脚数随数量更新。 */
  if (part.type === 'resistor_net') {
    const lab = el('label', {}, ['电阻数量（2~16，图上引脚数随之变化）']);
    const inp = el('input', { class: 'input', type: 'number', min: '2', max: '16', step: '1',
      value: String(part.props.count ?? 8), placeholder: '8' });
    inputs.__count = inp; lab.append(inp); wrap.append(lab);
    wrap.append(el('div', { class: 'props-note',
      text: '标注只显示单路阻值（如 1kΩ），不显示 ×数量。' }));
  }

  /*
   * 运放（UA741）专属参数：放大倍数 / 饱和电压 / 工作模式。
   * 仿真核心本来就读 c.props.gain / vsat / mode（见 circuit.js 的 simOpamp），
   * 但此前属性面板没有对应入口，老师和学生都改不了——这里补上。
   * 说明：inv 模式下 vo = -gain × Vin，noninv 下 vo = gain × (V+ − V−)，
   * 输出被 ±vsat 钳位（对应运放供电电压与稳压管限幅）。
   */
  if (part.type === 'opamp741') {
    const labGain = el('label', {}, ['放大倍数 Gain（反相/同相均生效，>0）']);
    const inpGain = el('input', { class: 'input', type: 'number', min: '0.1', max: '1000', step: '0.5',
      value: String(part.props.gain ?? 1), placeholder: '如 2 / 5 / 10' });
    inputs.__gain = inpGain; labGain.append(inpGain); wrap.append(labGain);

    const labVsat = el('label', {}, ['输出饱和电压 ±Vsat（V，模拟供电/限幅）']);
    const inpVsat = el('input', { class: 'input', type: 'number', min: '0.5', max: '30', step: '0.5',
      value: String(part.props.vsat ?? 12), placeholder: '如 9.1 / 12 / 15' });
    inputs.__vsat = inpVsat; labVsat.append(inpVsat); wrap.append(labVsat);

    const labMode = el('label', {}, ['工作模式']);
    const selMode = el('select', { class: 'input' });
    for (const [v, t] of [['inv', '反相放大（−Gain×Vin）'], ['noninv', '同相放大（Gain×(V+−V−)）'], ['buffer', '电压跟随（Vout=V+）']]) {
      selMode.append(el('option', { value: v, text: t }));
    }
    selMode.value = part.props.mode || 'inv';
    inputs.__mode = selMode; labMode.append(selMode); wrap.append(labMode);
  }

  if (part.type === 'led') {
    const lab = el('label', {}, ['发光颜色']);
    const sel = el('select', { class: 'input' });
    for (const [v, t] of [['red', '红'], ['green', '绿'], ['blue', '蓝'], ['amber', '黄']]) {
      sel.append(el('option', { value: v, text: t }));
    }
    sel.value = part.props.color || 'red';
    inputs.__color = sel; lab.append(sel); wrap.append(lab);
  }

  if (part.type === 'terminal') {
    /*
     * 端子是网络标号，但标号不再只有单片机 P0.6 一种来源：
     * 先在下拉框选「器件 → 引脚」，系统按该芯片的端口名自动生成标号并建立电气绑定；
     * 也保留手动输入，兼容以前的图纸与自定义网络名。
     */
    const portMap = devicePortNames(state.sch?.parts || []);
    const devices = (state.sch?.parts || []).filter(p => p.type !== 'terminal' && p.def?.pins?.length);
    const bind = part.props?.bind;
    let selectedDev = devices.find(p => p.id === bind?.comp) || null;
    if (!selectedDev && part.props?.text) {
      selectedDev = devices.find(p => (portMap.get(p.id) || []).includes(part.props.text)) || null;
    }
    let selectedPin = Number.isInteger(bind?.pin) ? bind.pin
      : (selectedDev ? (portMap.get(selectedDev.id) || []).indexOf(part.props.text) : -1);
    if (selectedDev && selectedPin < 0) selectedPin = 0;

    const selDev = el('select', { class: 'input' });
    selDev.append(el('option', { value: '' }, ['— 手动指定网络名（不绑定器件）—']));
    for (const p of devices) {
      const nm = (portMap.get(p.id) || [])[0] || p.def.label;
      const base = nm.includes('.') ? nm.split('.')[0] : p.def.label;
      selDev.append(el('option', { value: p.id }, [`${base} · ${p.def.label}`]));
    }
    selDev.value = selectedDev?.id || '';
    const selPin = el('select', { class: 'input' });
    const labDev = el('label', {}, ['引出器件']);
    const labPin = el('label', {}, ['器件引脚（按物理脚号选择）']);
    labDev.append(selDev); labPin.append(selPin);

    const names = new Set();
    if (state.sch) {
      for (const n of state.sch.netlist.nets) {
        const nm = state.sch.netLabel(n.index);
        if (nm && nm !== '-' && !/^N\d+$/.test(nm) && nm !== 'VCC' && nm !== 'GND') names.add(nm);
      }
      for (const p of state.sch.parts) {
        if (p.type === 'terminal' && p.props?.text) names.add(p.props.text);
      }
      for (const list of portMap.values()) for (const nm of list) if (nm && nm !== 'VCC' && nm !== 'GND') names.add(nm);
    }
    names.delete(part.props.text || '');
    const inpT = el('input', { class: 'input', list: 'termNetList', value: part.props.text || '', placeholder: '如 P0.6 / DAC17 / LCD4' });
    const dl = el('datalist', { id: 'termNetList' });
    for (const nm of [...names].sort()) dl.append(el('option', { value: nm }));
    const labT = el('label', {}, ['网络名（同名端子自动相连；选器件引脚后自动生成）']);
    labT.append(inpT, dl);

    const fillPins = (want = -1) => {
      selPin.innerHTML = '';
      const p = devices.find(x => x.id === selDev.value);
      if (!p) { selPin.append(el('option', { value: '' }, ['— 未选择 —'])); return -1; }
      p.def.pins.forEach((pd, i) => {
        const port = (portMap.get(p.id) || [])[i] || '';
        const role = PIN_ROLE_LABEL[pd.kind] || pd.kind || '';
        const alt = pd.alt && pd.alt !== 'activeLow' ? ` · ${pd.alt}` : '';
        const low = pd.alt === 'activeLow' ? ' · 低有效' : '';
        selPin.append(el('option', { value: String(i) }, [`${pd.num} 脚 · ${pd.name}${alt}${low} · ${role} · ${port}`]));
      });
      const idx = want >= 0 && want < p.def.pins.length ? want : 0;
      selPin.value = String(idx);
      return idx;
    };
    const syncBind = () => {
      const p = devices.find(x => x.id === selDev.value);
      const i = Number(selPin.value);
      if (!p || !Number.isInteger(i) || !p.def.pins[i]) { inputs.__bind = null; return; }
      inputs.__bind = { comp: p.id, pin: i };
      inpT.value = (portMap.get(p.id) || [])[i] || '';
    };
    selDev.addEventListener('change', () => { fillPins(0); syncBind(); });
    selPin.addEventListener('change', syncBind);
    inpT.addEventListener('input', () => { inputs.__bind = null; });  // 手动改名即解除器件绑定
    if (selectedDev) { fillPins(selectedPin); syncBind(); }
    else { fillPins(); inputs.__bind = null; }
    inputs.__text = inpT; inputs.__origText = part.props.text || '';
    wrap.append(labDev, labPin, labT);
    wrap.append(el('div', {
      class: 'props-note',
      text: '端口名 = 器件前缀 + 物理脚号：STC89C52 用 P0.6；DAC0832 的 XFER(17 脚) 用 DAC17；74HC595 的 11 脚用 595-11；LCD1602 的 RS(4 脚) 用 LCD4；同类多器件按顺序编号（第二片 DAC 的 17 脚为 DAC2-17）。下拉项仍注明引脚功能名便于识别。绑定后端子与该引脚直接电气相连，无需再画导线；手动修改网络名会解除绑定。'
    }));
  } else {
    const labText = el('label', {}, ['图上显示文字（留空则恢复默认）']);
    /* 按键旧图纸把名字存在 props.name，其余器件用 props.text。
     * 预填时兼顾两者，用户改后统一写回 props.text（渲染端 text 优先、name 兜底）。 */
    const initText = part.props.text || (part.type === 'key' ? part.props.name : '') || '';
    const inpText = el('input', { class: 'input', value: initText, placeholder: '如 220Ω / 10µF / 启动' });
    inputs.__text = inpText; inputs.__origText = initText;
    labText.append(inpText); wrap.append(labText);
  }

  wrap.append(el('div', {
    class: 'props-note',
    text: '本平台的电路仿真按逻辑电平建模（高/低电平、上拉下拉、边沿触发），阻容/电感/晶振数值用于标注、实验报告与教学讨论，不参与模拟量计算。'
  }));

  modal('元件属性 · ' + part.label, wrap, [
    { label: '取消' },
    {
      label: '应用', primary: true, onClick: () => {
        const ok = applyProps(part, inputs, schema);
        return ok === false ? false : undefined;   // 返回 false 可阻止弹窗关闭
      }
    }
  ]);
}

function applyProps(part, inputs, schema) {
  if (schema) {
    const raw = inputs.__val.value.trim();
    if (raw) {
      const num = parseSi(raw, schema.key);
      if (num === null || !isFinite(num) || num <= 0) {
        toast('数值无法识别：' + raw + '（试试 4.7k / 100n / 12M）', 'err');
        return false;
      }
      part.props[schema.key] = num;
      /*
       * 关键：文本输入框预填的是旧文字。若用户只改了数值，
       * 这个旧文字不能反过来覆盖新数值对应的显示——否则改了 100n 仍显示 30pF。
       * 只有用户**主动改过**文字时才采用它。
       */
      const typed = inputs.__text.value.trim();
      const changed = typed && typed !== (inputs.__origText || '');
      part.props.text = changed ? typed : schema.fmt(num);
    }
  } else {
    const t = inputs.__text.value.trim();
    if (t) part.props.text = t;
  }
  /* 端子：保存「器件 → 引脚」绑定，并让端口名与当前图中的实例编号一致。 */
  if (part.type === 'terminal') {
    const b = inputs.__bind;
    const target = b && state.sch ? state.sch.parts.find(p => p.id === b.comp) : null;
    if (target && target.def?.pins?.[b.pin]) {
      part.props.bind = { comp: b.comp, pin: b.pin };
      part.props.text = (devicePortNames(state.sch.parts).get(b.comp) || [])[b.pin] || part.props.text;
    } else {
      delete part.props.bind;
    }
  }
  if (inputs.__color) part.props.color = inputs.__color.value;
  if (inputs.__pct) {
    const v = Number(inputs.__pct.value);
    if (!isFinite(v) || v < 0 || v > 100) { toast('调节百分比需在 0~100 之间', 'err'); return false; }
    part.props.pct = Math.round(v);
  }
  if (inputs.__count) {
    const v = Number(inputs.__count.value);
    if (!isFinite(v) || v < 2 || v > 16) { toast('电阻数量需在 2~16 之间', 'err'); return false; }
    part.props.count = Math.round(v);
    part.props.text = '';   // 清空旧标注（如 1k×8），让渲染按 ohm 重新生成纯阻值
  }

  if (inputs.__gain) {
    const g = Number(inputs.__gain.value);
    if (!isFinite(g) || g <= 0) { toast('放大倍数必须大于 0', 'err'); return false; }
    part.props.gain = g;
    part.props.text = '×' + g + (part.props.mode === 'inv' ? ' 反相' : part.props.mode === 'noninv' ? ' 同相' : ' 跟随');
  }
  if (inputs.__vsat) {
    const v = Number(inputs.__vsat.value);
    if (!isFinite(v) || v <= 0) { toast('饱和电压必须大于 0', 'err'); return false; }
    part.props.vsat = v;
  }
  if (inputs.__mode) part.props.mode = inputs.__mode.value;

  sch.refresh();
  try { bindCircuit(sch); } catch { /* 参数不影响逻辑仿真，绑定失败不阻断 */ }
  render();
  pushHistory();
  toast('已更新 ' + part.label + ' 参数：' + (part.props.text || ''), 'ok');
  return true;
}
