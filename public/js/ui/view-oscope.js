/*
 * view-oscope.js — 模拟示波器
 *
 * 与「仪器」页的数字逻辑分析仪分开：那边看 0/1 时序（UART、I²C、SPI），
 * 这边看连续量——DAC 输出的阶梯波、运放放大后的正弦、稳压管限幅后的削顶波。
 *
 * 数据链路：仿真内核每轮刷新后执行模拟阶段（circuit.simAnalogStage），
 * 示波器探头器件（scopech）把所在节点电压写入环形缓冲（约 20µs 一个点，
 * 8192 点 ≈ 160ms 窗口）。本视图只负责从缓冲里读最近的一段并绘制，
 * 因此切页、暂停都不会影响采样，也不额外占用仿真时间。
 *
 * 交互参考 Proteus 示波器：4 通道（A~D）、时基 Time/div、电压档 V/div、
 * 触发源与边沿、触发电平、运行/暂停、清屏。测量栏给出 Vpp 与频率。
 */
import { $, state, bus, toast } from './core.js';

const CH_COLORS = ['#f5c518', '#12b5cb', '#e83e8c', '#2ecc71']; // A黄 B青 C品红 D绿
const CH_NAMES = ['A', 'B', 'C', 'D'];
const SAMPLE_US = 19.6 * 8;   // 与 circuit.js 的 ANALOG_EVERY 对齐：模拟量每 8 次 refresh 采样一次
const TB = [5, 10, 50, 100, 500, 1000, 5000, 10000, 50000, 100000, 500000, 1000000];   // 时基档位 µs/格（5µs~1s/格）
const VB = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];        // 电压档位 V/格（0.1~50V/格）
/** draw() 每次实测的通道结果（自适应直接复用这套已验证的测量） */
let lastMeasure = [];
/** draw() 每次实测的通道结果（自适应直接复用这套已验证的测量） */

let canvas = null, ctx = null, timer = null;
let running = true;
const opts = {
  timePerDiv: 1000,       // µs/格
  voltPerDiv: 2,          // V/格
  trigCh: 0,              // 触发源通道
  trigEdge: 'rise',       // rise | fall
  trigLevel: 0,           // 触发电平（V）
  show: [true, true, true, true]
};

/* ================================================================ 数据 */
/** 收集所有示波器探头器件，按通道号排序 */
function probes() {
  const sim = state.sim;
  if (!sim) return [];
  const out = [];
  for (const [id, st] of sim.devices) {
    const c = sim.components.find(x => x.id === id);
    if (!c || c.type !== 'scopech') continue;
    out.push({ ch: Math.min(3, Math.max(0, Number(c.props?.ch ?? 0))), st });
  }
  return out.sort((a, b) => a.ch - b.ch);
}

/** 从环形缓冲取最近 n 点，按时间先后排列 */
function series(st, n) {
  const buf = st && st.buf;
  if (!buf || !buf.length) return new Float32Array(0);
  const len = buf.length;
  const cnt = Math.min(n, len);
  const start = ((st.head || 0) - cnt + len * 2) % len;
  const arr = new Float32Array(cnt);
  for (let i = 0; i < cnt; i++) arr[i] = buf[(start + i) % len];
  return arr;
}

/** 找触发点：返回序列中最后一次满足边沿条件的位置（无则 -1） */
function findTrigger(arr) {
  const lv = opts.trigLevel;
  if (opts.trigEdge === 'rise') {
    for (let i = arr.length - 2; i >= 0; i--) if (arr[i] < lv && arr[i + 1] >= lv) return i + 1;
  } else {
    for (let i = arr.length - 2; i >= 0; i--) if (arr[i] > lv && arr[i + 1] <= lv) return i + 1;
  }
  return -1;
}

/* ================================================================ 绘制 */
function draw() {
  if (!canvas || !ctx) return;
  const W = canvas.width, H = canvas.height;
  const pad = { l: 44, r: 12, t: 12, b: 26 };
  const gw = W - pad.l - pad.r, gh = H - pad.t - pad.b;
  const divX = 10, divY = 8;
  const pxPerDivX = gw / divX, pxPerDivY = gh / divY;
  const midY = pad.t + gh / 2;

  ctx.clearRect(0, 0, W, H);
  // 背景
  ctx.fillStyle = '#0d1520';
  ctx.fillRect(pad.l, pad.t, gw, gh);

  // 网格
  ctx.strokeStyle = 'rgba(120,160,200,0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= divX; i++) { const x = pad.l + i * pxPerDivX; ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + gh); }
  for (let i = 0; i <= divY; i++) { const y = pad.t + i * pxPerDivY; ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + gw, y); }
  ctx.stroke();
  // 中线加亮
  ctx.strokeStyle = 'rgba(150,190,230,0.42)';
  ctx.beginPath();
  ctx.moveTo(pad.l, midY); ctx.lineTo(pad.l + gw, midY);
  ctx.moveTo(pad.l + gw / 2, pad.t); ctx.lineTo(pad.l + gw / 2, pad.t + gh);
  ctx.stroke();

  // 轴标注
  ctx.fillStyle = 'rgba(160,190,220,0.85)';
  ctx.font = '11px ui-monospace, Consolas, monospace';
  ctx.textAlign = 'right';
  for (let i = 0; i <= divY; i++) {
    const v = (divY / 2 - i) * opts.voltPerDiv;
    ctx.fillText((Math.abs(v) < 0.05 ? '0' : v.toFixed(1)) + 'V', pad.l - 6, pad.t + i * pxPerDivY + 4);
  }
  ctx.textAlign = 'center';
  for (let i = 0; i <= divX; i++) {
    const t = (i - divX / 2) * opts.timePerDiv;
    ctx.fillText(fmtTime(t), pad.l + i * pxPerDivX, H - 8);
  }

  // 各通道波形
  const n = Math.max(64, Math.min(4000, Math.round(divX * opts.timePerDiv / SAMPLE_US)));
  const list = probes();
  const measures = [];
  const measureData = [];
  for (const p of list) {
    if (!opts.show[p.ch]) continue;
    let arr = series(p.st, n);
    if (!arr.length) continue;
    // 触发对齐：触发通道出现边沿时，以其为"屏幕左端往前一点"绘制的基准
    let offset = 0;
    if (p.ch === opts.trigCh) {
      const idx = findTrigger(arr);
      if (idx > 0) offset = idx - Math.floor(arr.length * 0.1);
    }
    ctx.strokeStyle = CH_COLORS[p.ch];
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    for (let i = Math.max(0, offset); i < arr.length; i++) {
      const x = pad.l + ((i - offset) / arr.length) * gw;
      const y = midY - (arr[i] / opts.voltPerDiv) * pxPerDivY;
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 测量：Vpp 与频率（以电压中点过零的上升沿计数）
    let mn = Infinity, mx = -Infinity, sum = 0;
    for (let i = 0; i < arr.length; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; sum += v; }
    const mid = sum / arr.length;
    let rises = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i - 1] < mid && arr[i] >= mid) rises++;
    const spanMs = (arr.length * SAMPLE_US) / 1000;
    const freq = rises > 0 ? rises / (spanMs / 1000) : 0;
    measures.push(`${CH_NAMES[p.ch]}：Vpp ${(mx - mn).toFixed(2)}V，${freq >= 1 ? 'f≈' + (freq >= 1000 ? (freq / 1000).toFixed(2) + 'kHz' : freq.toFixed(0) + 'Hz') : '直流/静态'}`);
    measureData.push({ ch: p.ch, vpp: mx - mn, freqHz: freq, periodUs: freq > 0 ? 1e6 / freq : 0 });
    measureData.push({ ch: p.ch, vpp: mx - mn, freqHz: freq, periodUs: freq > 0 ? 1e6 / freq : 0 });
  }

  lastMeasure = measureData;
  lastMeasure = measureData;
  const stat = $('#osStat');
  if (stat) stat.textContent = state.sim ? (probes().length ? '采样中' : '原理图里还没有示波器探头') : '仿真未启动——请先到「仿真运行」页启动';
  const m = $('#osMeasure');
  if (m) m.textContent = measures.length ? measures.join('　|　') : (probes().length ? '探头无信号' : '');
}

/** 按当前波形自动选择电压档与时基（无信号时在状态栏提示） */
function autoRange(timeSel, voltSel, syncLabels) {
  /*
   * 自适应直接复用 draw() 的实测结果（Vpp / 频率）——同一套算法：
   * 优先选"频率可测"且 Vpp 最大的通道定时基；都无周期时取 Vpp 最大者只调电压档。
   */
  const list = lastMeasure.length ? lastMeasure : [];
  if (!list.length) {
    toast('没有可自适应的信号：请先在仿真中运行电路产生波形', 'warn');
    return;
  }
  const cycle = list.filter(m => m.periodUs > 0).sort((a, b) => b.vpp - a.vpp)[0];
  const amp = list.slice().sort((a, b) => b.vpp - a.vpp)[0];
  const chosen = cycle || amp;
  if (!chosen || chosen.vpp < 0.05) {
    toast('当前通道没有有效波形', 'warn');
    return;
  }
  // 电压档：峰峰值占约 6 格
  const targetV = chosen.vpp / 6;
  let vi = 0; while (vi < VB.length - 1 && VB[vi] < targetV) vi++;
  opts.voltPerDiv = VB[vi]; if (voltSel) voltSel.value = String(vi);
  // 时基：约 2.5 个周期入屏
  if (chosen.periodUs > 0) {
    const targetT = chosen.periodUs * 2.5 / 10;
    let ti = 0; while (ti < TB.length - 1 && TB[ti] < targetT) ti++;
    opts.timePerDiv = TB[ti]; if (timeSel) timeSel.value = String(ti);
  }
  syncLabels(); draw();
  toast(`已自适应：${opts.voltPerDiv} V/格，${fmtTime(opts.timePerDiv)}/格` +
    (chosen.periodUs > 0
      ? `（${chosen.freqHz >= 1000 ? (chosen.freqHz / 1000).toFixed(2) + ' kHz' : chosen.freqHz.toFixed(0) + ' Hz'}，取自 ${CH_NAMES[chosen.ch]} 通道）`
      : '（未检出稳定周期，仅调电压档）'), 'ok');
}

function fmtTime(us) {
  if (Math.abs(us) < 1000) return (us / 1).toFixed(0) + 'µs';
  if (Math.abs(us) < 1e6) return (us / 1000).toFixed(us % 1000 ? 1 : 0) + 'ms';
  return (us / 1e6).toFixed(1) + 's';
}

/* ================================================================ 控件 */
function bind() {
  canvas = $('#osCanvas');
  if (!canvas) return;
  ctx = canvas.getContext('2d');

  const timeSel = $('#osTimebase'), voltSel = $('#osVolt');
  const syncLabels = () => {
    const tv = $('#osTimebaseVal'), vv = $('#osVoltVal');
    if (tv) tv.textContent = fmtTime(opts.timePerDiv) + '/格';
    if (vv) vv.textContent = opts.voltPerDiv + ' V/格';
  };
  if (timeSel) {
    let i = TB.indexOf(opts.timePerDiv); if (i < 0) i = 5;
    timeSel.value = String(i);
    timeSel.addEventListener('input', () => { opts.timePerDiv = TB[Number(timeSel.value)]; syncLabels(); draw(); });
  }
  if (voltSel) {
    let i = VB.indexOf(opts.voltPerDiv); if (i < 0) i = 4;
    voltSel.value = String(i);
    voltSel.addEventListener('input', () => { opts.voltPerDiv = VB[Number(voltSel.value)]; syncLabels(); draw(); });
  }
  syncLabels();
  // 滚轮缩放：滚轮=时基（上放大/下缩小），Ctrl/⌘+滚轮=电压档
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? -1 : 1;
    if (e.ctrlKey || e.metaKey) {
      const i = Math.max(0, Math.min(VB.length - 1, VB.indexOf(opts.voltPerDiv) + dir));
      opts.voltPerDiv = VB[i]; if (voltSel) voltSel.value = String(i);
    } else {
      const i = Math.max(0, Math.min(TB.length - 1, TB.indexOf(opts.timePerDiv) + dir));
      opts.timePerDiv = TB[i]; if (timeSel) timeSel.value = String(i);
    }
    syncLabels(); draw();
  }, { passive: false });
  // 自适应：电压档让最大 Vpp 约占 6 格，时基让约 2.5 个周期入屏
  const autoBtn = $('#osAuto');
  if (autoBtn) autoBtn.addEventListener('click', () => {
    try { autoRange(timeSel, voltSel, syncLabels); }
    catch (e) { const st = $('#osStat'); if (st) st.textContent = '自适应失败：' + e.message; }
  });
  const onSel = (id, fn) => { const e = $(id); if (e) e.addEventListener('change', () => { fn(e.value); draw(); }); };
  onSel('#osTrigCh', v => { opts.trigCh = Number(v); });
  onSel('#osTrigEdge', v => { opts.trigEdge = v; });
  onSel('#osTrigLevel', v => {
    opts.trigLevel = Number(v);
    const lv = $('#osTrigLevelVal'); if (lv) lv.textContent = Number(v).toFixed(1) + ' V';
    draw();
  });
  [['#osChA', 0], ['#osChB', 1], ['#osChC', 2], ['#osChD', 3]].forEach(([sel, i]) => {
    const box = $(sel);
    if (box) box.addEventListener('change', () => { opts.show[i] = box.checked; draw(); });
  });
  const btnRun = $('#osRunPause');
  if (btnRun) btnRun.addEventListener('click', () => {
    running = !running;
    btnRun.textContent = running ? '暂停' : '继续';
    btnRun.classList.toggle('primary', !running);
  });
  const btnClear = $('#osClear');
  if (btnClear) btnClear.addEventListener('click', () => {
    for (const p of probes()) { if (p.st.buf) p.st.buf.fill(0); p.st.head = 0; }
    draw();
  });

  // 自适应宽度
  const fit = () => {
    const holder = canvas.parentElement;
    const w = holder ? holder.clientWidth - 4 : 900;
    canvas.width = Math.max(640, w);
    canvas.height = 400;
    draw();
  };
  fit();
  bus.on('relayout', fit);
  window.addEventListener('resize', fit);
}

/* ================================================================ 生命周期 */
export function init() {
  bind();
  timer = setInterval(() => { if (running && !document.hidden) draw(); }, 90);
}

export function show() {
  // 每次进入重算尺寸，避免在隐藏标签里量到 0 宽
  if (canvas && canvas.parentElement) {
    canvas.width = Math.max(640, canvas.parentElement.clientWidth - 4);
    canvas.height = 400;
  }
  draw();
}

export function hide() {
  // 采样发生在仿真内核里，视图切走无需停机；这里只停掉重绘定时器省电
}
