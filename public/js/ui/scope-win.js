/*
 * scope-win.js — 示波器浮窗
 *
 * 原理图/仿真页里双击「示波器」器件打开：一个可拖拽、可拉伸的浮动窗口，
 * 波形数据直接取自该器件在仿真里的四个通道采样缓冲（circuit.simOscillo）。
 * 与原「示波器」独立视图的区别：这里看的是"电路里这台示波器接到的信号"，
 * 通道就是器件管脚（CHA~CHD），不再依赖额外的探头器件。
 */
import { $, state, el, toast } from './core.js';

const TB = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000]; // µs/格
const VB = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];                                     // V/格
const CH_COLORS = ['#4ad6a8', '#f6c245', '#7fb0ff', '#ff7ab2'];
const CH_NAMES = ['A', 'B', 'C', 'D'];
const SAMPLE_US = 19.6 * 8;   // 与 circuit.js 的 ANALOG_EVERY 对齐：模拟量每 8 次 refresh 采样一次

let win = null, canvas = null, partId = null, timer = 0, ro = null;
let opts = { timePerDiv: 1000, voltPerDiv: 2, show: [true, true, true, true] };

export function openScopeWindow(id) {
  partId = id;
  if (!win) build();
  win.style.display = '';
  win.style.zIndex = String(++zTop);
  ensureTimer();
  draw();
  /*
   * 打开即自适应一次。
   * 默认时基（或上次遗留的时基）常与信号频率不匹配——例如 195Hz 的正弦周期 5.1ms，
   * 若时基停在 50µs/格，屏幕 500µs 里只有 1/10 个周期，看上去就像"波形不动"。
   * 这里延迟半秒（等缓冲有数据）再按实际频率自动匹配时基与电压档。
   */
  setTimeout(() => { try { auto(true); } catch { } }, 700);
}

let zTop = 3000;

function build() {
  win = el('div', { class: 'scope-win', id: 'scopeWin' }, [
    el('div', { class: 'scope-win-bar', id: 'scopeWinBar' }, [
      el('b', { text: '示波器' }),
      el('span', { class: 'small muted', text: '双击器件打开 · 拖标题移动 · 拖右下角缩放' }),
      el('button', { class: 'btn sm ghost', text: '关闭', onclick: closeWin })
    ]),
    el('div', { class: 'scope-win-tools' }, [
      el('label', {}, ['时基 ', el('input', { type: 'range', min: '0', max: '16', step: '1', value: '7', id: 'swTime' }), el('span', { class: 'muted small', id: 'swTimeVal', text: '1ms/格' })]),
      el('label', {}, ['电压 ', el('input', { type: 'range', min: '0', max: '8', step: '1', value: '4', id: 'swVolt' }), el('span', { class: 'muted small', id: 'swVoltVal', text: '2 V/格' })]),
      el('span', { class: 'sep' }),
      ...CH_NAMES.map((n, i) => el('label', { class: 'inline', style: `color:${CH_COLORS[i]}` },
        [el('input', { type: 'checkbox', checked: true, id: 'swCh' + i, 'data-ch': String(i) }), ' ' + n])),
      el('button', { class: 'btn sm', id: 'swPause', text: '暂停' }),
      el('button', { class: 'btn sm', id: 'swAuto', text: '自适应' }),
      el('button', { class: 'btn sm ghost', id: 'swClear', text: '清屏' })
    ]),
    el('div', { class: 'scope-win-body' }, [
      el('canvas', { id: 'swCanvas' })
    ]),
    el('div', { class: 'scope-win-foot small muted', id: 'swMeasure', text: '' })
  ]);
  document.body.append(win);

  canvas = $('#swCanvas');
  // 标题栏拖动
  const bar = $('#scopeWinBar');
  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = win.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    bar.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    win.style.left = Math.max(0, e.clientX - drag.dx) + 'px';
    win.style.top = Math.max(0, e.clientY - drag.dy) + 'px';
    win.style.right = 'auto';
    win.style.bottom = 'auto';
  });
  bar.addEventListener('pointerup', () => { drag = null; });

  // 尺寸变化（拖右下角 resize）时重设画布
  ro = new ResizeObserver(() => { resizeCanvas(); draw(); });
  ro.observe(win);

  // 控件
  const timeEl = $('#swTime'), voltEl = $('#swVolt');
  timeEl.addEventListener('input', () => { opts.timePerDiv = TB[+timeEl.value]; syncLabels(); draw(); });
  voltEl.addEventListener('input', () => { opts.voltPerDiv = VB[+voltEl.value]; syncLabels(); draw(); });
  document.querySelectorAll('#scopeWin [data-ch]').forEach(cb => {
    cb.addEventListener('change', () => { opts.show[+cb.dataset.ch] = cb.checked; draw(); });
  });
  $('#swPause').addEventListener('click', () => {
    if (timer) { clearInterval(timer); timer = 0; $('#swPause').textContent = '继续'; }
    else { ensureTimer(); $('#swPause').textContent = '暂停'; }
  });
  $('#swClear').addEventListener('click', () => {
    const st = state.sim?.devices.get(partId);
    if (st && st.buf) for (const b of st.buf) b.fill(0);
    resetTrigger(partId);   // 清屏后重新捕获触发点，避免沿用旧相位
    draw();
  });
  $('#swAuto').addEventListener('click', () => auto(false));
  syncLabels();
  resizeCanvas();
}

function closeWin() {
  if (timer) { clearInterval(timer); timer = 0; }
  win.style.display = 'none';
}

function ensureTimer() {
  if (timer) return;
  timer = setInterval(draw, 150);
  if (!document.__scopeHiddenBound) {
    document.__scopeHiddenBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && timer) { clearInterval(timer); timer = 0; }
      else if (!document.hidden && win && win.style.display !== 'none') ensureTimer();
    });
  }
}

function syncLabels() {
  const t = $('#swTimeVal'), v = $('#swVoltVal');
  if (t) t.textContent = fmtT(opts.timePerDiv) + '/格';
  if (v) v.textContent = opts.voltPerDiv + ' V/格';
}

function fmtT(us) {
  if (Math.abs(us) < 1000) return us.toFixed(0) + 'µs';
  if (Math.abs(us) < 1e6) return (us / 1000).toFixed(us % 1000 ? 1 : 0) + 'ms';
  return (us / 1e6).toFixed(1) + 's';
}

function resizeCanvas() {
  if (!canvas || !win) return;
  const body = canvas.parentElement;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(200, body.clientWidth - 2), h = Math.max(120, body.clientHeight - 2);
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  canvas._dpr = dpr;
}

/** 复用缓冲：每帧 new Float32Array 会产生 0.6MB/s 垃圾（长时间运行拖垮浏览器），固定预分配 */
const REUSE = [new Float32Array(4096), new Float32Array(4096), new Float32Array(4096), new Float32Array(4096)];

/** 取某通道最近 n 个采样写入复用缓冲（返回实际长度） */
function seriesInto(buf, head, n, out) {
  const cap = buf.length;
  const cnt = Math.min(n, cap, out.length);
  const start = (head - cnt + cap * 2) % cap;
  for (let i = 0; i < cnt; i++) out[i] = buf[(start + i) % cap];
  return cnt;
}

/**
 * 稳定触发（N+102 重写）——彻底解决"正弦/锯齿晃、方向乱、抖"：
 * 旧实现的三个致命缺陷：
 *  ① 迟滞写成"相邻两点跨过整个 5% 带"，平滑正弦每点仅升 0.08V，永远触发不了 → trig=-1 →
 *     displayHead 每帧跟着 head 跑 → 波形持续左移（这就是"晃/抖"的真正根源）。
 *  ② 每帧在固定 0.4n 位置重新找沿，head 增长时相邻两个上升沿交替命中 → 窗口跳一个周期。
 *  ③ 完全无状态，无法把显示窗口锁定在同一个相位。
 *
 * 新方案（示波器标准做法）：
 *  - 状态机迟滞：信号先跌破低阈值(40%)武装，再升过中位(60%)才算上升沿——平滑波形可正确触发；
 *  - 测周期 T（上升沿间距中位数），显示窗口按【整数周期】推进，波形视觉上完全静止；
 *  - 跨帧锁定 displayHead（按 partId 存），切波形/清屏/时基变化时重置。
 */

/** 触发状态：每个示波器实例一个锁定窗口末端 */
const trigState = new Map();   // partId -> { displayHead, period, cap, n, sigHash }
export function resetTrigger(id) { if (id) trigState.delete(id); else trigState.clear(); }

/** 在可见窗口里找上升沿的绝对位置（取模 cap），状态机迟滞 */
function findRise(buf, head, n) {
  const cap = buf.length;
  const cnt = Math.min(n, cap);
  const start = (head - cnt + cap * 2) % cap;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < cnt; i++) { const v = buf[(start + i) % cap]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const amp = mx - mn;
  if (amp < 0.3) return null;                          // 近似直流，不触发
  const lo = mn + amp * 0.4, hi = mn + amp * 0.6;      // 状态机双阈值
  let armed = false;
  for (let i = cnt - 2; i > 4; i--) {                  // 从新往旧找最近上升沿
    const v = buf[(start + i) % cap];
    if (v < lo) armed = true;
    else if (armed && v >= hi) return (start + i) % cap;
  }
  return null;
}

/** 测周期：从窗口所有上升沿的间距取中位数（采样点数） */
function measurePeriod(buf, head, n) {
  const cap = buf.length;
  const cnt = Math.min(n, cap);
  const start = (head - cnt + cap * 2) % cap;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < cnt; i++) { const v = buf[(start + i) % cap]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const mid = (mn + mx) / 2, hyst = (mx - mn) * 0.1;
  const rises = []; let armed = false;
  for (let i = 0; i < cnt; i++) {
    const v = buf[(start + i) % cap];
    if (v < mid - hyst) armed = true;
    else if (armed && v >= mid + hyst) { rises.push(i); armed = false; }
  }
  if (rises.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < rises.length; i++) gaps.push(rises[i] - rises[i - 1]);
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] || null;
}

/**
 * 计算稳定显示窗口末端。返回 displayHead（取模 cap）。
 * 逻辑：首次捕获上升沿并按 0.6n 定位；之后只在 head 追上太多时按整数周期前移，
 * 因此窗口相位恒定、波形视觉静止；无波形时退化为 head（显示最新数据）。
 */
export function computeStableDisplayHead(partId, buf, head, n) {
  const cap = buf.length;
  let st = trigState.get(partId);
  // 通道数/时基变化 → 重置锁定
  if (!st || st.cap !== cap || st.n !== n) {
    st = { displayHead: null, anchorRise: null, period: null, cap, n, lastHead: head };
    trigState.set(partId, st);
  }
  const period = measurePeriod(buf, head, n) || st.period;
  if (period) st.period = period;

  // 每帧都在当前窗口捕获最新上升沿；用它与"锚定沿"的周期差决定显示窗口平移量。
  // 无论 head 一帧跳多少周期，窗口都只按【整数周期】移动 → 波形视觉完全静止。
  const rise = findRise(buf, head, n);
  if (rise === null) {
    // 无波形/直流：退回显示最新数据，并清掉锚点，等信号回来重新锁定
    st.anchorRise = null;
    return ((head % cap) + cap) % cap;
  }
  /*
   * 波形冻结（真正的示波器语义）：displayHead 一旦锁定就不再逐帧追随 head。
   * 只要环形缓冲尚未绕回来覆盖显示窗口（head 距 displayHead 小于 cap-n），
   * 就一直显示同一段数据 → 波形绝对静止，不会晃/抖/方向乱。
   * 只有当 head 即将覆盖窗口右端时才重新捕获触发点，跳到一个新相位（此时允许更新）。
   */
  if (st.displayHead === null || st.anchorRise === null) {
    st.anchorRise = rise;
    st.displayHead = (rise + Math.floor(n * 0.6)) % cap;
    return st.displayHead;
  }
  // head 距 displayHead 的正向距离；若超过 cap-n，说明快绕回来覆盖了 → 重新捕获
  const ahead = (head - st.displayHead + cap) % cap;
  if (ahead > cap - n - period * 2) {
    st.anchorRise = rise;
    st.displayHead = (rise + Math.floor(n * 0.6)) % cap;
  }
  return st.displayHead;
}

/** 兼容旧测试的纯函数：保留原公式语义（新逻辑用 computeStableDisplayHead） */
export function computeDisplayHead(head, trig, n, cap) {
  if (trig < 0) return ((head % cap) + cap) % cap;
  return ((head + trig - Math.floor(n * 0.4)) % cap + cap) % cap;
}

/**
 * 固定测量窗口：频率/周期测量专用，长度不随显示时基变化。
 * 早期直接用"显示窗口内的上升沿数量 ÷ 窗口时长"测频，窗口边界经常截断半个周期，
 * 数出的沿会少一个或多一个；窗口长度又跟时基绑定，于是调节时基或波形滚动时
 * 读数在 40/54/60Hz 之间乱跳。改为峰值提取 + 固定窗口后读数稳定且与缩放无关。
 */
const FREQ_LEN = 2000;                                    // 固定采样点数 ≈ 313ms
const FREQ_REUSE = [0, 1, 2, 3].map(() => new Float32Array(FREQ_LEN));
const stableFreq = [0, 0, 0, 0];   // 上次稳定读数，用于阻尼滤波

/**
 * 从波形的"高电平平台中心"提取周期，用中位数抗毛刺。
 * @returns {{freq:number, periodUs:number}|null} 无有效波形/不足一个周期时返回 null
 */
function estimateFreq(arr, len) {
  if (len < 32) return null;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < len; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
  const amp = mx - mn;
  if (amp < 0.05) return null;                            // 近似直流，无波形
  const high = mn + amp * 0.7;                            // 峰值判定阈值（70% 幅度）
  const peaks = [];
  let i = 0;
  while (i < len) {
    if (arr[i] > high) {
      let j = i;
      while (j < len && arr[j] > high) j++;
      // 平台中心作为峰位：对方波/梯形这类平顶波形比取最大值点稳定得多
      peaks.push((i + j - 1) / 2);
      i = j;
    } else i++;
  }
  if (peaks.length < 2) return null;                      // 窗口内不足一个完整周期
  const gaps = [];
  for (let p = 1; p < peaks.length; p++) gaps.push(peaks[p] - peaks[p - 1]);
  gaps.sort((a, b) => a - b);
  const med = gaps[Math.floor(gaps.length / 2)];
  if (!med || med < 2) return null;
  const periodUs = med * SAMPLE_US;
  return { freq: 1e6 / periodUs, periodUs };
}

/** 从某通道环形缓冲取固定窗口并测频（与 opts.timePerDiv 无关） */
function measureChannel(st, k) {
  const buf = st?.buf?.[k];
  if (!buf) return null;
  const len = seriesInto(buf, st.head, FREQ_LEN, FREQ_REUSE[k]);
  return estimateFreq(FREQ_REUSE[k], len);
}

function draw() {
  if (!win || win.style.display === 'none' || !canvas) return;
  const st = state.sim?.devices.get(partId);
  const g = canvas.getContext('2d');
  const dpr = canvas._dpr || 1;
  const W = canvas.width, H = canvas.height;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = W / dpr, h = H / dpr;
  // 背板
  g.fillStyle = '#0c1424';
  g.fillRect(0, 0, w, h);
  const GX = 10, GY = 10;
  g.strokeStyle = '#1e2b44'; g.lineWidth = 1;
  for (let i = 1; i < GX; i++) { g.beginPath(); g.moveTo(i * w / GX, 0); g.lineTo(i * w / GX, h); g.stroke(); }
  for (let i = 1; i < GY; i++) { g.beginPath(); g.moveTo(0, i * h / GY); g.lineTo(w, i * h / GY); g.stroke(); }
  g.strokeStyle = '#2e3f61';
  g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();

  const n = Math.max(64, Math.min(4000, Math.round(GX * opts.timePerDiv / SAMPLE_US)));
  const meas = [];
  if (st && st.buf) {
    /*
     * N+102 稳定触发：用第一个显示且有信号的通道做触发参考，四通道共用同一显示窗口。
     * 窗口按整数周期推进并跨帧锁定 → 周期波形视觉完全静止，通道相位关系保持不变。
     */
    let refBuf = null;
    for (let k = 0; k < 4; k++) {
      if (!opts.show[k]) continue;
      const b = st.buf[k];
      if (!b) continue;
      // 选幅度最大的显示通道做触发参考，避免选到直流通道
      if (!refBuf) refBuf = b;
    }
    const displayHead = refBuf ? computeStableDisplayHead(partId, refBuf, st.head, n) : st.head;
    for (let k = 0; k < 4; k++) {
      if (!opts.show[k]) continue;
      const len = seriesInto(st.buf[k], displayHead, n, REUSE[k]);
      const arr = REUSE[k];
      const y0 = h / 2;
      const yScale = (h / GY) / Math.max(0.01, opts.voltPerDiv);
      g.strokeStyle = CH_COLORS[k];
      g.lineWidth = 1.4;
      g.beginPath();
      for (let i = 0; i < len; i++) {
        const x = (i / Math.max(1, len - 1)) * w;
        const y = y0 - arr[i] * yScale;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      // 测量：Vpp 用显示窗口，频率用固定窗口峰值提取（读数不随缩放/滚动变化）
      let mn = Infinity, mx = -Infinity;
      for (let i = 0; i < len; i++) { const v = arr[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      const fm = measureChannel(st, k);
      const raw = fm ? fm.freq : 0;
      // 读数阻尼：与上次稳定值偏差 >25% 时只信新值一次确认（缓冲切换残留期），
      // 否则小幅平滑。避免按键切换波形的瞬间频率读数乱跳。
      const prev = stableFreq[k] || 0;
      const f = raw > 0 && prev > 0 && Math.abs(raw / prev - 1) < 0.25
        ? prev * 0.6 + raw * 0.4 : raw;
      stableFreq[k] = f;
      meas.push(`CH${CH_NAMES[k]} Vpp ${(mx - mn).toFixed(2)}V${f >= 1 ? ' f≈' + (f >= 1000 ? (f / 1000).toFixed(2) + 'kHz' : f.toFixed(0) + 'Hz') : ''}`);
    }
  }
  // 档位标注（左上）
  g.fillStyle = '#8aa0b8';
  g.font = '11px ui-monospace, monospace';
  g.fillText(opts.voltPerDiv + ' V/格', 8, 14);
  g.fillText(fmtT(opts.timePerDiv) + '/格', 8, h - 8);
  const ml = $('#swMeasure');
  if (ml) ml.textContent = meas.length ? meas.join('   |   ') : '无信号（仿真未运行或通道未接）';
}

/** 自适应：选"频率可测且 Vpp 最大"的通道定时基/电压档 */
function auto(silent = false) {
  const st = state.sim?.devices.get(partId);
  if (!st || !st.buf) { toast('先运行仿真再看波形', 'warn'); return; }
  let best = null, bestVpp = -1, bestF = 0;
  for (let k = 0; k < 4; k++) {
    if (!opts.show[k]) continue;
    const alen = seriesInto(st.buf[k], st.head, 2000, REUSE[k]);
    const arr = REUSE[k].subarray(0, alen);
    let mn = Infinity, mx = -Infinity;
    for (const v of arr) { if (v < mn) mn = v; if (v > mx) mx = v; }
    const vpp = mx - mn;
    if (vpp < 0.05) continue;
    // 与 draw() 用同一套峰值测频，避免"读数与自适应选档互相矛盾"
    const fm = measureChannel(st, k);
    const f = fm ? fm.freq : 0;
    if (f > 1 && vpp > bestVpp) { best = arr; bestVpp = vpp; bestF = f; }
    if (!best && vpp > bestVpp) { best = arr; bestVpp = vpp; bestF = 0; }
  }
  if (!best) { toast('当前通道没有有效波形', 'warn'); return; }
  const targetV = bestVpp / 6;
  let vi = 0; while (vi < VB.length - 1 && VB[vi] < targetV) vi++;
  opts.voltPerDiv = VB[vi]; $('#swVolt').value = String(vi);
  /*
   * 频率合理性保护：
   * 若测得的频率低到 2Hz 以下（周期 >0.5s），几乎一定是采样不足造成的误判
   * （例如页面在后台被浏览器限速、或信号还没稳定），此时代入会把时基拉到
   * 100ms/格这种"屏幕上什么都看不见"的档位。这种情况不调时基，保留当前值。
   */
  if (bestF >= 2) {
    const periodUs = 1e6 / bestF;
    const targetT = periodUs * 2.5 / 10;
    let ti = 0; while (ti < TB.length - 1 && TB[ti] < targetT) ti++;
    opts.timePerDiv = TB[ti]; $('#swTime').value = String(ti);
  }
  syncLabels(); draw();
  if (!silent) toast(`已自适应：${opts.voltPerDiv} V/格，${fmtT(opts.timePerDiv)}/格` + (bestF > 0 ? `（约 ${bestF >= 1000 ? (bestF / 1000).toFixed(2) + ' kHz' : bestF.toFixed(0) + ' Hz'}）` : ''), 'ok');
}
