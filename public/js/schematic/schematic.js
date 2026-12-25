/*
 * schematic.js — 原理图编辑器 + 网表提取 + 布线诊断
 * ==================================================================
 * 需求对应：
 *   · "引脚要严格准确"   → 每个元件引脚按真实封装定义（详见 circuit.js 的
 *                          DEVICE_DEFS，MCU 为 DIP-40 物理引脚号）
 *   · "不能出现线与线交叉" → 正交布线 + 候选路径搜索：
 *                          对每条新导线枚举 L 形 / Z 形（中段可在多个轨道偏移上
 *                          搜索）共 2 + 2×N 条候选路径，按"与既有导线交叉数"
 *                          排序，优先选择零交叉路径；无零交叉解时报告并高亮。
 *   · "不能移动"          → 导线一经生成即为独立实体（含顶点序列），
 *                          仅可通过拖动顶点显式修改；元件移动时导线端点重新
 *                          绑定到引脚，不会错位。
 *   · 智能诊断            → 规则引擎（Diagnostics）覆盖 20+ 条常见接线错误
 *
 * 渲染：SVG（矢量、可缩放、可导出）
 */

import { DEVICE_DEFS, CATEGORIES, Netlist, CircuitSim, devicePortNames } from '../core/circuit.js';

export const GRID = 12;                 // 1 格 = 12px

/*
 * 是否提示"导线交叉"。
 * 十字交叉在原理图里表示"不连接"是正确画法，但初学者容易误读成接在一起；
 * 而有些电路（总线、排线）必然有交叉，全标黄反而更乱。
 * 给一个开关：关掉后既不出 WIRE_CROSS 诊断，导线也不再变黄。
 */
let crossWarnOn = true;
export function setCrossWarn(on) {
  crossWarnOn = !!on;
  try { localStorage.setItem('mculab.crossWarn', crossWarnOn ? '1' : '0'); } catch { }
}
export function crossWarnEnabled() { return crossWarnOn; }
export function loadCrossWarnPref() {
  try {
    const v = localStorage.getItem('mculab.crossWarn');
    if (v != null) crossWarnOn = v === '1';
  } catch { }
  return crossWarnOn;
}
const g2p = (g) => g * GRID;
/** 渲染层把欧姆值格式化为简短标注（与 view-circuit 的 fmtOhm 同口径） */
function fmtOhmLocal(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return '?Ω';
  const t = (x) => String(Math.round(x * 100) / 100);
  if (n >= 1e6) return t(n / 1e6) + 'MΩ';
  if (n >= 1e3) return t(n / 1e3) + 'kΩ';
  return t(n) + 'Ω';
}
/** 渲染层把法拉值格式化为简短标注（与 view-circuit 的 fmtFarad 同口径） */
function fmtFaradLocal(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return '?F';
  const t = (x) => String(Math.round(x * 100) / 100);
  if (n >= 1e-3) return t(n * 1e3) + 'mF';
  if (n >= 1e-6) return t(n * 1e6) + 'µF';
  if (n >= 1e-9) return t(n * 1e9) + 'nF';
  return t(n * 1e12) + 'pF';
}

let _idSeq = 1;
export const newId = (prefix = 'c') => `${prefix}${(_idSeq++).toString(36)}${Date.now().toString(36).slice(-4)}`;

/* ================================================================ 元件实例 */
export class Part {
  constructor(type, x, y) {
    const def = DEVICE_DEFS[type];
    if (!def) throw new Error('未知元件类型: ' + type);
    this.id = newId(def.isMcu ? 'u' : 'x');
    this.type = type;
    this.x = x; this.y = y;              // 原点格坐标
    this.rot = 0;                        // 0/90/180/270
    this.mirror = false;
    this.props = { ...(def.props || {}) };
    this.label = def.label;
    this.pins = def.pins;
    this.netNames = {};
  }
  get def() { return DEVICE_DEFS[this.type]; }
  get w() { return this.rot % 180 === 0 ? this.def.w : this.def.h; }
  get h() { return this.rot % 180 === 0 ? this.def.h : this.def.w; }
  /** 引脚在画布上的格坐标（含旋转/镜像） */
  pinGrid(i) {
    const p = this.def.pins[i];
    let dx = p.dx, dy = p.dy;
    // 旋转 90° 时包围盒宽高互换，必须同步交换，否则 180°/270° 的引脚会算到框外
    let w = this.def.w, h = this.def.h;
    if (this.mirror) dx = w - dx;
    for (let r = 0; r < (this.rot / 90); r++) {
      const t = dx; dx = h - dy; dy = t;
      const tw = w; w = h; h = tw;
    }
    return { x: this.x + dx, y: this.y + dy, side: p.side, name: p.name, num: p.num };
  }
  pinPx(i) { const g = this.pinGrid(i); return { x: g2p(g.x), y: g2p(g.y), name: g.name, num: g.num }; }
  /** 元件占据的格矩形 */
  bbox() { return { x: this.x, y: this.y, w: this.w, h: this.h }; }
  overlaps(other) {
    const a = this.bbox(), b = other.bbox();
    return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }
}

/* ================================================================ 导线 */
export class Wire {
  constructor(vertices, color) {
    // vertices: [{comp, pin, x, y}]  —— 首尾必须落在元件引脚上
    this.id = 'w' + (_idSeq++).toString(36);
    this.vertices = vertices;
    this.color = color || '#1a7f37';
    this.bus = false;
    /*
     * locked：锁定的导线不参与"移动元件时的自动重布/端点重绑"。
     * 常见用途：电源线、跳线画好后希望固定，移动别的元件时它纹丝不动。
     * 用户可在选中导线后手动锁定/解锁。
     */
    this.locked = false;
  }
  get a() { return this.vertices[0]; }
  get b() { return this.vertices[this.vertices.length - 1]; }
  segments() {
    const out = [];
    for (let i = 0; i + 1 < this.vertices.length; i++) {
      out.push({ x1: this.vertices[i].x, y1: this.vertices[i].y, x2: this.vertices[i + 1].x, y2: this.vertices[i + 1].y });
    }
    return out;
  }
  length() {
    let L = 0;
    for (const s of this.segments()) L += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
    return L;
  }
}

/* ---------------------------------------------------------------- 几何工具 */
function horiz(s) { return s.y1 === s.y2; }
function overlapRange(a1, a2, b1, b2) { return Math.max(Math.min(a1, a2), Math.min(b1, b2)) < Math.min(Math.max(a1, a2), Math.max(b1, b2)); }
/** 两条轴对齐线段是否真正相交（共线重叠算相交；仅在端点相触不算） */
export function segsCross(s1, s2) {
  const h1 = horiz(s1), h2 = horiz(s2);
  if (h1 && h2) {
    if (s1.y1 !== s2.y1) return false;
    return overlapRange(s1.x1, s1.x2, s2.x1, s2.x2);
  }
  if (!h1 && !h2) {
    if (s1.x1 !== s2.x1) return false;
    return overlapRange(s1.y1, s1.y2, s2.y1, s2.y2);
  }
  const hs = h1 ? s1 : s2, vs = h1 ? s2 : s1;
  const hy = hs.y1, vx = vs.x1;
  const hx1 = Math.min(hs.x1, hs.x2), hx2 = Math.max(hs.x1, hs.x2);
  const vy1 = Math.min(vs.y1, vs.y2), vy2 = Math.max(vs.y1, vs.y2);
  return vx > hx1 && vx < hx2 && hy > vy1 && hy < vy2;
}

/**
 * 两条线段共线重叠的长度（格）。不共线返回 0，仅端点相触也返回 0。
 *
 * 注意 segsCross 已经把"共线重叠"算作相交，但它不区分"重叠了 5 格"和
 * "刚好碰一下"；判断"两根线是不是糊成一根"需要的是长度，所以单独算。
 */
export function overlapLen(s1, s2) {
  const h1 = s1.y1 === s1.y2, h2 = s2.y1 === s2.y2;
  if (h1 !== h2) return 0;
  if (h1) {
    if (s1.y1 !== s2.y1) return 0;
    const a1 = Math.min(s1.x1, s1.x2), a2 = Math.max(s1.x1, s1.x2);
    const b1 = Math.min(s2.x1, s2.x2), b2 = Math.max(s2.x1, s2.x2);
    return Math.min(a2, b2) - Math.max(a1, b1);
  }
  if (s1.x1 !== s2.x1) return 0;
  const a1 = Math.min(s1.y1, s1.y2), a2 = Math.max(s1.y1, s1.y2);
  const b1 = Math.min(s2.y1, s2.y2), b2 = Math.max(s2.y1, s2.y2);
  return Math.min(a2, b2) - Math.max(a1, b1);
}

/**
 * 两条线段是否"压在一起"（共线且有正长度的重叠）。
 *
 * 与 segsCross 的区别：segsCross 把共线重叠也算"交叉"，但它在反向
 * （一横一竖）时只判严格内部相交；这里专门用来识别"两根线走在同一段轨道上"，
 * 也就是用户看到的"两根线糊成一根、分不清谁是谁"。仅端点相触不算。
 */
/**
 * 两根线"并排贴着走"（平行、相距 1 格、投影重叠）——
 * 看起来像并联，学生会误读成接了同一个网络。
 */
function segsParallelNear(s, e) {
  const eps = 1;
  if (Math.abs(s.y1 - s.y2) < eps && Math.abs(e.y1 - e.y2) < eps) {
    if (Math.abs(s.y1 - e.y1) === GRID) {
      const a1 = Math.min(s.x1, s.x2), a2 = Math.max(s.x1, s.x2);
      const b1 = Math.min(e.x1, e.x2), b2 = Math.max(e.x1, e.x2);
      return Math.min(a2, b2) - Math.max(a1, b1) > GRID;
    }
  }
  if (Math.abs(s.x1 - s.x2) < eps && Math.abs(e.x1 - e.x2) < eps) {
    if (Math.abs(s.x1 - e.x1) === GRID) {
      const a1 = Math.min(s.y1, s.y2), a2 = Math.max(s.y1, s.y2);
      const b1 = Math.min(e.y1, e.y2), b2 = Math.max(e.y1, e.y2);
      return Math.min(a2, b2) - Math.max(a1, b1) > GRID;
    }
  }
  return false;
}

export function segsOverlap(s1, s2) { return overlapLen(s1, s2) > 1e-9; }

/* ---------------------------------------------------------------- 几何扣分项
 * 这三个函数回答的是"这一段线画在这里有多难看"，被布线器和"整理导线"共用：
 *   · 穿元件内腔 —— 把芯片从中间划开，最难看
 *   · 沿元件外框 —— 引脚就长在框线上，贴框走等于从一排引脚上擦过去，
 *                   看着像"一根线连了八个脚"，这是学生最容易误判的形态
 *   · 压过引脚   —— 从别的引脚格点上穿过，同样会造成"连上了"的错觉
 * 返回的都是"命中次数"，具体权重由调用方决定。
 */
function hitsBodySeg(s, boxes) {
  let n = 0;
  for (const bb of boxes) {
    if (s.x1 === s.x2) {
      const xIn = s.x1 > bb.x && s.x1 < bb.x + bb.w;
      const yOv = Math.max(Math.min(s.y1, s.y2), bb.y) < Math.min(Math.max(s.y1, s.y2), bb.y + bb.h);
      if (xIn && yOv) n++;
    } else {
      const yIn = s.y1 > bb.y && s.y1 < bb.y + bb.h;
      const xOv = Math.max(Math.min(s.x1, s.x2), bb.x) < Math.min(Math.max(s.x1, s.x2), bb.x + bb.w);
      if (yIn && xOv) n++;
    }
  }
  return n;
}

function hitsEdgeSeg(s, boxes) {
  let n = 0;
  for (const bb of boxes) {
    if (s.x1 === s.x2) {
      if (s.x1 !== bb.x && s.x1 !== bb.x + bb.w) continue;
      const a1 = Math.min(s.y1, s.y2), a2 = Math.max(s.y1, s.y2);
      if (a2 > bb.y && a1 < bb.y + bb.h) n++;
    } else {
      if (s.y1 !== bb.y && s.y1 !== bb.y + bb.h) continue;
      const a1 = Math.min(s.x1, s.x2), a2 = Math.max(s.x1, s.x2);
      if (a2 > bb.x && a1 < bb.x + bb.w) n++;
    }
  }
  return n;
}

function hitsPinSeg(s, pinPts, a, b) {
  let n = 0;
  const x1 = Math.min(s.x1, s.x2), x2 = Math.max(s.x1, s.x2);
  const y1 = Math.min(s.y1, s.y2), y2 = Math.max(s.y1, s.y2);
  for (const q of pinPts) {
    // 端点本身不算（那是导线的起点/终点）
    if ((q.x === a.x && q.y === a.y) || (q.x === b.x && q.y === b.y)) continue;
    if (q.x < x1 || q.x > x2 || q.y < y1 || q.y > y2) continue;
    if (s.x1 === s.x2 ? q.x === s.x1 : q.y === s.y1) n++;
  }
  return n;
}

/* ================================================================ 编辑器 */
export class Schematic {
  constructor(opts = {}) {
    this.parts = [];
    this.wires = [];
    /* 接线结点（Proteus Junction Dot）：放在导线上的实心圆点，表示交叉处相连。
     * 每项 {id, x, y}。十字交叉默认不连接，只有放了结点才把经过的导线并为同一网络。 */
    this.junctions = [];
    this.netlist = new Netlist();
    this.sel = new Set();
    this.tool = 'select';           // select | wire | delete | pan
    this.hoverPin = null;
    this.pendingWire = null;        // 布线中的起点
    this.wirePreview = null;
    this.onChange = opts.onChange || (() => { });
    this.onStatus = opts.onStatus || (() => { });
    this.lastRouteReport = null;
    this.showGrid = true;
    this.gridSize = 1;              // 元件对齐到 1 格；引脚本身在 0.5 格网格上
    this.vccNetName = 'VCC';
    this.gndNetName = 'GND';
  }

  /* ---------------------------------------------------- 增删改 */
  addPart(type, x, y, { snap = true, checkOverlap = true } = {}) {
    const part = new Part(type, x, y);
    if (snap) { part.x = Math.round(part.x); part.y = Math.round(part.y); }
    if (checkOverlap) {
      const clash = this.parts.find(p => p.overlaps(part));
      if (clash) { this.onStatus(`放置失败：与 ${clash.label} 重叠（原理图中元件不可重叠）`, 'warn'); return null; }
    }
    this.parts.push(part);
    this.refresh(); this.changed();
    return part;
  }
  removeParts(ids) {
    const set = new Set(ids);
    const removedWires = this.wires.filter(w => w.vertices.some(v => set.has(v.comp)));
    this.wires = this.wires.filter(w => !removedWires.includes(w));
    this.parts = this.parts.filter(p => !set.has(p.id));
    for (const id of ids) this.sel.delete(id);
    // 随元件一起删掉的导线，其上的接线结点也一并清理，不留悬空点
    for (const w of removedWires) this.removeJunctionsOnWire(w);
    this.pruneOrphanJunctions();
    this.refresh(); this.changed();
  }
  moveParts(ids, dx, dy) {
    const set = new Set(ids);
    const parts = this.parts.filter(p => set.has(p.id));
    // 边界与重叠保护
    for (const p of parts) {
      const nx = p.x + dx, ny = p.y + dy;
      // 画布允许负坐标（元件可放在原点左/上方，题库手绘题里按键就在 x=-8）。
      // 旧版 nx<0||ny<0 直接 return，导致这类元件永远拖不动——改用宽松边界。
      if (nx < -10000 || ny < -10000 || nx > 10000 || ny > 10000) return;
      const test = new Part(p.type, nx, ny); test.rot = p.rot; test.mirror = p.mirror;
      if (this.parts.some(q => !set.has(q.id) && q.overlaps(test))) { this.onStatus('移动失败：与其它元件重叠', 'warn'); return; }
    }
    for (const p of parts) { p.x += dx; p.y += dy; }
    this.rebindWireEndpoints(set);
    /*
     * 结点跟随（N+109）：移动器件会让绑在该器件引脚的导线端点位移，
     * 若结点恰好压在那个端点上（如按键公共端 (-11,16) 连到 GND 竖线），
     * 结点必须跟着端点走，否则"导线动了、结点留在原地"→ 视觉上结点消失、电气断开。
     * 做法：记录移动前每条导线端点的旧坐标→新坐标，把落在旧坐标上的结点按相同位移平移。
     */
    this.junctionsFollowWires(dx, dy, set);
    this.refresh(); this.changed();
  }

  /**
   * 移动器件后，让压在"被移动端点"上的结点按同样位移跟随。
   * @param dx,dy 器件位移；@param movedIds 被移动的器件 id 集合
   */
  junctionsFollowWires(dx, dy, movedIds) {
    if (!dx && !dy) return;
    const ids = movedIds instanceof Set ? movedIds : new Set(movedIds || []);
    /*
     * 结点跟随的两种情形：
     *  ① 结点压在"绑到被移动器件的引脚端点"上（引脚 comp 端点，rebind 后坐标已更新）；
     *  ② 结点压在"连着被移动器件的那根导线的自由终点"上（如按键横线 xweqq94.0→(-11,16)，
     *     终点 (-11,16) 是自由顶点、恰是公共端结点）。移动按键时该终点也应跟着走，
     *     否则导线从结点上"抽走"，结点留在原地 → 用户看到"导线一拖就分开、结点没了"。
     * 统一判据：结点距某导线"与被移动器件相连的那条导线的任一端点"在 (dx,dy) 位移后吻合。
     */
    const followPts = [];
    for (const w of this.wires) {
      const touchesMoved = w.vertices.some(v => v.comp && ids.has(v.comp));
      if (!touchesMoved) continue;
      for (const v of w.vertices) {
        // 记录移动"前"的位置：comp 端点已被 rebind 更新，需减回位移；自由顶点未动即原值
        const px = v.comp && ids.has(v.comp) ? v.x - dx : v.x;
        const py = v.comp && ids.has(v.comp) ? v.y - dy : v.y;
        followPts.push({ x: px, y: py });
      }
    }
    for (const j of this.junctions) {
      const near = followPts.some(p => Math.abs(p.x - j.x) <= 0.6 && Math.abs(p.y - j.y) <= 0.6);
      if (near) { j.x += dx; j.y += dy; }
    }
  }
  rotateParts(ids) {
    const set = new Set(ids);
    for (const p of this.parts) if (set.has(p.id)) p.rot = (p.rot + 90) % 360;
    /*
     * 转完之后必须重新走线：引脚位置变了，旧导线的进出方向会变成"横着插进竖着的引脚"，
     * 既难看又会压在元件上。这里把挂在旋转元件上的导线整体重排。
     */
    this.rebindWireEndpoints(set);
    this.rerouteWires(set);
    this.refresh(); this.changed();
  }

  /** 引脚在画布上的外法线方向（含旋转） */
  pinOut(part, pinIdx) {
    const pd = part.def.pins[pinIdx];
    let v = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } }[pd.side] || { x: 1, y: 0 };
    for (let r = 0; r < part.rot / 90; r++) v = { x: -v.y, y: v.x };
    return v;
  }

  /** 全部元件的引脚格点（布线/整理时反复要用，按需缓存） */
  pinPoints() {
    if (this._pinPts && this._pinPtsN === this.parts.length) return this._pinPts;
    const out = [];
    for (const p of this.parts) for (let i = 0; i < p.def.pins.length; i++) out.push(p.pinGrid(i));
    this._pinPts = out; this._pinPtsN = this.parts.length;
    return out;
  }

  /**
   * 从引脚 A 布到引脚 B，返回一条新顶点序列（a、b 本身保留，引脚绑定不丢）。
   *
   * 关键点：锚点 apA/apB 必须**成为折线上的点**，不能只当作布线端点。
   * 旧写法 `[a, ...mids, b]` 把锚点丢了，于是从锚点到第一个拐点的那一段
   * 会被并进"引脚 → 第一个拐点"里 —— 表现就是导线沿着芯片的引脚列垂直跑，
   * 从一排引脚上擦过去，看上去像是跟每一个引脚都连上了。
   * 保留锚点后，导线一定先沿引脚法线伸出 2 格再拐弯，与 Proteus 的行为一致。
   */
  routeBetween(a, b, outA, outB, k = 2, exclude = []) {
    const apA = { x: a.x + outA.x * k, y: a.y + outA.y * k };
    const apB = { x: b.x + outB.x * k, y: b.y + outB.y * k };
    const r = this.routePath(apA, apB, exclude, { na: outA, nb: outB })
      || { path: [apA, apB], crossings: 0, overlaps: 0, body: 0, detour: 0 };
    const pts = r.path.map(q => ({ x: q.x, y: q.y }));
    return { vertices: [a, ...pts, b], crossings: r.crossings, overlaps: r.overlaps, body: r.body, detour: r.detour };
  }

  /** 把挂在指定元件上的导线按"从引脚外侧进出"重新布线 */
  rerouteWires(ids, opts = {}) {
    const set = ids instanceof Set ? ids : new Set(ids || []);
    const all = !!opts.all;
    /*
     * 先布"短的"，再布"长的"：短线的自由度小，先占好通道；
     * 长线绕一下的代价低，留到最后找空位。这能明显减少互相压线。
     */
    const todo = this.wires.filter(w => {
      // 锁定的导线绝不自动重布（用户希望它固定在原地）
      if (w.locked) return false;
      const a = w.vertices[0], b = w.vertices[w.vertices.length - 1];
      if (!a || !b) return false;
      if (all) return true;
      return (a.comp && set.has(a.comp)) || (b.comp && set.has(b.comp));
    }).sort((x, y) => x.length() - y.length());

    for (const w of todo) {
      const a = w.vertices[0], b = w.vertices[w.vertices.length - 1];
      if (!a || !b) continue;
      // 一端没绑引脚（汇合点）的线不重排，它跟着别人走
      if (!a.comp || !b.comp) { this.normalizeWire(w); continue; }

      const pa = this.parts.find(p => p.id === a.comp);
      const pb = this.parts.find(p => p.id === b.comp);
      if (!pa || !pb) continue;
      const outA = this.pinOut(pa, a.pin), outB = this.pinOut(pb, b.pin);
      // 重新布线时必须排除自己，否则"旧线自己压自己"会被算成交叉，影响选路
      const rb = this.routeBetween(a, b, outA, outB, 2, [w.id]);
      w.vertices = rb.vertices;
      w.crossings = rb.crossings;
      try { this.cleanupWire(w); } catch { /* 几何整理失败不影响电气连接 */ }
    }
  }

  /**
   * 一条导线与一组导线之间有几段"压在同一轨道上"（共线且正长度重叠）。
   * 只数共线重叠，十字交叉不算 —— 交叉看得见，重叠看不见，后者才是真问题。
   *
   * 例外：两根线接在**同一个引脚**上时整对跳过。它们必然共用引脚外那几格
   * 引出段，这是电气上正确、视觉上也正常的（本来就是一个网络，画成一根线
   * 才是对的）。不加这条，布线器会为了躲开 unavoidable 的重叠绕出很难看的大弯。
   */
  overlapCount(w, others) {
    let n = 0;
    const ends = (x) => [x.vertices[0], x.vertices[x.vertices.length - 1]]
      .filter(v => v && v.comp).map(v => v.comp + ':' + v.pin);
    const myEnds = new Set(ends(w));
    const segs = w.segments();
    for (const o of others) {
      if (o === w) continue;
      if (ends(o).some(e => myEnds.has(e))) continue;   // 同一个引脚引出，同一网络
      for (const s of segs) {
        for (const e of o.segments()) if (overlapLen(s, e) > 1e-9) n++;
      }
    }
    return n;
  }

  /**
   * 消解"两根线走在同一段轨道上"。
   *
   * 场景：预设电路或学生拖过元件之后，两条导线共用了一段水平/竖直通道，
   * 看上去糊成一根，分不清谁连到哪儿。
   *
   * 做法是"挑最堵的那根反复改"：
   *   1) 找出所有跨网络重叠的导线，按冲突数从多到少排序；
   *   2) 对冲突最多的那根，枚举 锚点外伸长度(1~4) × 两个走线方向，
   *      每次都对**全图**重新计冲突数，取最小的一版；
   *   3) 变小就采纳并进入下一轮，否则标记这根"改不动"，换下一根。
   * 只认"确实变好"，绝不为了好看把一条正常的线改坏；完全改不动的
   * 留给诊断面板提示，而不是硬拗成更乱的形状。
   *
   * 不处理"一端是汇合点（未绑引脚）"的支线：重排会把它从别人的线上摘下来，
   * 拓扑就断了。
   *
   * @returns {number} 实际消解掉的冲突条数
   */
  /**
   * 一条导线当前的"难看程度"，用于比较两个候选走线哪个更好。
   * 权重体现优先级：穿件 > 沿外框 > 压引脚 > 与其它线重叠。
   */
  badness(w, others) {
    const boxes = this.parts.map(p => p.bbox());
    const pinPts = this.pinPoints();
    const a = w.vertices[0], b = w.vertices[w.vertices.length - 1];
    let body = 0, edge = 0, pin = 0;
    for (const s of w.segments()) {
      body += hitsBodySeg(s, boxes);
      edge += hitsEdgeSeg(s, boxes);
      pin += hitsPinSeg(s, pinPts, a, b);
    }
    const ovl = others && others.length ? this.overlapCount(w, others) : 0;
    const cross = others && others.length ? this.crossCount(w, others) : 0;
    /*
     * 权重刻意拉得很开：一处穿件/沿框/压引脚的代价远大于几十处重叠。
     * 因为"线穿过芯片"是硬错误（学生会以为电路就是这样），而"两根线并成一根"
     * 只是不好看。整理导线只能在"不新增硬错误"的前提下改善观感。
     */
    return { body, edge, pin, ovl, cross, score: body * 400 + edge * 150 + pin * 80 + ovl * 15 + cross * 12 };
  }

  /** 一条导线与其它导线十字相交的次数（共线重叠不算，避免与 overlapCount 重复计） */
  crossCount(w, others) {
    let n = 0;
    const segs = w.segments();
    for (const o of others) {
      if (o === w) continue;
      const os = o.segments();
      for (const s of segs) {
        for (const e of os) {
          if (overlapLen(s, e) > 1e-9) continue;
          if (segsCross(s, e)) n++;
        }
      }
    }
    return n;
  }

  /**
   * 消解"两根线走同一段轨道"以及"线从芯片身上穿过去"。
   *
   * 场景：预设电路或学生拖过元件之后，两条导线共用了一段水平/竖直通道，
   * 看上去糊成一根；或者某条线为了抄近路直接从芯片内腔划过去。
   *
   * 做法是"挑最难看的那根反复改"：
   *   1) 给每条线算一个 badness（穿件 / 沿外框 / 压引脚 / 与其它线重叠）；
   *   2) 从最差的开始，枚举 锚点外伸长度(1~4) × 两个走线方向 重新布线；
   *   3) 只有 badness 严格变小才采纳，否则原样恢复并标记"改不动"。
   * 只认"确实变好"：宁可保留原来的问题，也不要把一条正常的线改坏。
   *
   * 不处理"一端是汇合点（未绑引脚）"的支线：重排会把它从别人的线上摘下来，
   * 拓扑就断了。
   *
   * @returns {number} 实际改好的导线条数
   */
  resolveOverlaps(rounds = 6) {
    const stuck = new Set();
    let fixed = 0;
    for (let round = 0; round < rounds; round++) {
      const live = this.wires.filter(w => w.vertices.length >= 2);
      const tasks = [];
      for (const w of live) {
        if (stuck.has(w.id)) continue;
        /*
         * 人工指定过折点的导线（预设里的"阶梯""绕行"）不参与自动整理：
         * 它们的形状是刻意排的，交给布线器只会被改成另一副样子，
         * 还会把本来排好的通道占掉。让自动线去躲它们，而不是反过来。
         */
        if (w.pinned) continue;
        const s = this.badness(w, live.filter(o => o !== w));
        if (s.score > 0) tasks.push({ w, s });
      }
      if (!tasks.length) break;
      tasks.sort((x, y) => y.s.score - x.s.score);
      let progressed = false;
      for (const { w, s } of tasks) {
        const a = w.vertices[0], b = w.vertices[w.vertices.length - 1];
        if (!a.comp || !b.comp) { stuck.add(w.id); continue; }
        const pa = this.parts.find(p => p.id === a.comp);
        const pb = this.parts.find(p => p.id === b.comp);
        if (!pa || !pb) { stuck.add(w.id); continue; }
        const outA = this.pinOut(pa, a.pin), outB = this.pinOut(pb, b.pin);
        const restore = w.vertices;
        let best = null;
        for (const k of [2, 3, 1, 4]) {
          for (const rev of [false, true]) {
            const rb = rev ? this.routeBetween(b, a, outB, outA, k, [w.id])
              : this.routeBetween(a, b, outA, outB, k, [w.id]);
            w.vertices = rb.vertices;
            try { this.cleanupWire(w); } catch { continue; }
            // 端点必须还是原来那两个绑着引脚的对象
            w.vertices[0] = rev ? b : a;
            w.vertices[w.vertices.length - 1] = rev ? a : b;
            const ns = this.badness(w, live.filter(o => o !== w));
            if (!best || ns.score < best.s.score) best = { s: ns, verts: w.vertices, crossings: rb.crossings };
            if (ns.score === 0) break;
          }
          if (best && best.s.score === 0) break;
        }
        if (best && best.s.score < s.score) {
          w.vertices = best.verts;
          w.crossings = best.crossings;
          fixed++; progressed = true;
        } else {
          w.vertices = restore;
          stuck.add(w.id);
        }
      }
      if (!progressed) break;
    }
    return fixed;
  }

  /**
   * 一次性"整图整理"：正交化 → 去折返 → 再收一次冗余点。
   *
   * 刻意**不在这里调用 resolveOverlaps / 整图重布线**：
   * 预设是人工按版面排过的，很多线的走向（比如绕到芯片上方再折回来）不在
   * 布线器的候选集里（候选只有 L 形和 ±8 格以内的 Z 形）。强行重排会把
   * "绕开芯片"的线改回"从芯片身上穿过去"。所以预设保持作者画的样子，
   * 只做纯几何整理；需要消解重叠时由用户显式触发（见 view-circuit 的
   * "整理导线"按钮）或拖动松手后的重排流程，并且带"不许变差"的校验。
   */
  settle() {
    for (const w of this.wires) { this.orthogonalizeWire(w); this.cleanupWire(w); }
    const fixed = this.resolveOverlaps(32);
    for (const w of this.wires) this.cleanupWire(w);
    return fixed;
  }

  /**
   * 把任意折线压成"只有横段和竖段"的折线，斜的地方补拐点（Proteus 式）。
   *
   * 为什么要有这一层：导线端点一旦绑在引脚上就不许挪（挪了就脱离引脚），
   * 当两个引脚既不同行也不同列时，只靠"挪自由顶点"是压不出直角的，
   * 唯一的出路是插拐点。旧代码只处理了两个端点都绑引脚的情形，
   * 一端绑引脚、一端落在汇合点的导线就被漏掉了 —— 那正是画布上斜线的来源。
   *
   * 纯函数：不改入参，原有顶点对象按引用返回，comp/pin 绑定信息不会丢。
   */
  orthoPoints(vertices) {
    const out = [];
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i];
      out.push(v);
      const n = vertices[i + 1];
      if (!n) break;
      if (v.x === n.x || v.y === n.y) continue;      // 已经是横段或竖段
      /*
       * 斜段该往哪边拐：优先顺着"引脚出线方向"走，否则延续上一段的方向。
       * 这样从左侧引脚出来的线先横着走，不会贴着元件竖着擦一下再横。
       */
      let horiz;
      if (v.comp && typeof v.pin === 'number') {
        const part = this.parts.find(p => p.id === v.comp);
        if (part && part.def.pins[v.pin]) horiz = this.pinOut(part, v.pin).x !== 0;
      }
      if (horiz === undefined) {
        const prev = out.length >= 2 ? out[out.length - 2] : null;
        horiz = !prev || prev.y === v.y;
      }
      out.push(horiz ? { x: n.x, y: v.y, auto: true } : { x: v.x, y: n.y, auto: true });
    }
    return out;
  }

  /** 该格点是否被别的导线或任何引脚占着（占着就不能挪，否则会改坏网表） */
  pointBusy(w, x, y) {
    for (const o of this.wires) {
      if (o === w) continue;
      for (const q of o.vertices) if (q.x === x && q.y === y) return true;
    }
    for (const p of this.parts) {
      for (let i = 0; i < p.def.pins.length; i++) {
        const g = p.pinGrid(i);
        if (g.x === x && g.y === y) return true;
      }
    }
    return false;
  }

  /**
   * 就地正交化一条导线，并收掉"绕出去很远又绕回来"的孤拐点（大 V 字绕线）。
   * 这是画布上不出现斜线的最后一道保险：不管图纸来自预设、学生存档、
   * 旧版本拖拽残留还是教师端查看学生作品，渲染前都会被压成横竖折线。
   */
  orthogonalizeWire(w) {
    const v = w.vertices;
    /*
     * 先收"大 V 字"，必须放在补拐点之前 —— 一旦补了拐点形状就被打散，
     * 再想判断"这个拐点本可以不要"就无从下手了。
     * 只有"3 个点、中间那个点是自己加的、没有别的导线或引脚共用"时才敢动它；
     * 共用点一动，两个网络就可能连上或断开，宁可留着难看也不能改坏电路。
     */
    if (v.length === 3 && !v[1].comp && v[1].auto !== false && !this.pointBusy(w, v[1].x, v[1].y)) {
      const dog = Math.abs(v[0].x - v[1].x) + Math.abs(v[0].y - v[1].y)
        + Math.abs(v[2].x - v[1].x) + Math.abs(v[2].y - v[1].y);
      const min = Math.abs(v[0].x - v[2].x) + Math.abs(v[0].y - v[2].y);
      // 自动拐点稍微绕远就收回；人工摆过的点要绕得离谱才动
      const limit = v[1].auto === true ? 4 : 20;
      if (dog > min + limit) {
        const part = v[0].comp ? this.parts.find(p => p.id === v[0].comp) : null;
        const vertFirst = part && typeof v[0].pin === 'number' && this.pinOut(part, v[0].pin).x === 0;
        const c = vertFirst ? { x: v[0].x, y: v[2].y, auto: true } : { x: v[2].x, y: v[0].y, auto: true };
        const dup = (c.x === v[0].x && c.y === v[0].y) || (c.x === v[2].x && c.y === v[2].y);
        // 兜出来的拐点和端点重合，说明两端本来就在同一行/列：拐点是多余的，直接去掉
        if (dup) v.splice(1, 1);
        else v[1] = c;
      }
    }
    const fixed = this.orthoPoints(w.vertices);
    if (fixed.length !== w.vertices.length) w.vertices = fixed;
  }

  /** 强制整条线只剩横竖两向（Proteus 式） */
  normalizeWire(w) {
    const vs = w.vertices;
    for (let i = 1; i < vs.length - 1; i++) {
      const prev = vs[i - 1], cur = vs[i];
      if (cur.comp) continue;
      if (prev.x !== cur.x && prev.y !== cur.y) cur.y = prev.y;
    }
    for (let i = vs.length - 2; i >= 1; i--) {
      const next = vs[i + 1], cur = vs[i];
      if (cur.comp) continue;
      if (cur.x !== next.x && cur.y !== next.y) cur.x = next.x;
    }
    this.orthogonalizeWire(w);      // 兜底：还剩下斜段就补拐点
  }

  /**
   * 收掉一条导线自身的"病态折线"：零长段、原路折返（走两步又退回来）、共线重复点。
   *
   * 这是"一根线折来折去"的直接来源：自动布线偶尔会生成 a→b→a 这种折返，
   * 或连着三个点在同一条直线上。它们既不改网表也不改电气连接，
   * 只是让图变得像打了结，所以可以放心删。
   */
  cleanupWire(w) {
    const vs = w.vertices;
    if (vs.length < 2) return;
    // 1) 去零长段
    for (let i = vs.length - 1; i > 0; i--) {
      if (vs[i].x === vs[i - 1].x && vs[i].y === vs[i - 1].y) vs.splice(i, 1);
    }
    // 2) 去原路折返：A→B→A，中间那个 B 没有任何意义
    for (let i = 1; i + 1 < vs.length; i++) {
      const a = vs[i - 1], b = vs[i], c = vs[i + 1];
      if (b.comp || a.x !== c.x || a.y !== c.y) continue;
      // 只在 B 是自动拐点、且没有别的导线/引脚共用它时才敢删
      if (b.auto === false) continue;
      if (this.pointBusy(w, b.x, b.y)) continue;
      vs.splice(i, 2);
      i = Math.max(0, i - 2);
    }
    // 3) 去共线中间点（横着走两段等于一段）
    for (let i = vs.length - 2; i >= 1; i--) {
      const a = vs[i - 1], b = vs[i], c = vs[i + 1];
      if (b.comp) continue;
      if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) vs.splice(i, 1);
    }
    this.orthogonalizeWire(w);
  }
  /** 元件移动后把导线端点重新吸附到引脚（保证"引脚严格准确"） */
  /**
   * 元件移动/旋转后，把所有"绑在该元件引脚上"的导线端点重新吸附到新位置。
   *
   * 修复要点：
   *  1) 参数既可能是 Set 也可能是数组（拖动传数组、旋转传 Set），
   *     旧代码直接 .has() —— 数组没有这个方法是会抛异常的，
   *     结果就是"画布上一有导线，拖动元件就整个中断"，表现成导线不跟随。
   *  2) 正交化时不能动"已绑在引脚上"的端点，否则会把导线从引脚上拽走。
   */
  rebindWireEndpoints(movedIds) {
    const ids = movedIds instanceof Set ? movedIds : new Set(movedIds || []);
    for (const w of this.wires) {
      // 锁定的导线：移动元件时端点也不跟随，整根线保持原位
      if (w.locked) continue;
      for (const v of w.vertices) {
        if (v.comp && ids.has(v.comp)) {
          const part = this.parts.find(p => p.id === v.comp);
          if (!part) continue;
          const pp = part.pinGrid(v.pin);
          v.x = pp.x; v.y = pp.y;
        }
      }
      /*
       * 两端都绑在引脚上、但两个引脚不在同一行/列时，既不能挪端点（会脱离引脚），
       * 也不该画成斜线。办法是维护一个"自动拐点"：先横后竖，
       * 并在每次重绑时把拐点同步到最新坐标，于是导线始终横平竖直且两端咬住引脚。
       * 用户手动拖过这个拐点（auto 置 false）之后就不再自动调整，交还给人。
       */
      const last = w.vertices.length - 1;
      const a0 = w.vertices[0], b0 = w.vertices[last];
      if (a0 && b0 && a0.comp && b0.comp && a0.x !== b0.x && a0.y !== b0.y) {
        if (w.vertices.length === 2) {
          w.vertices.splice(1, 0, { x: b0.x, y: a0.y, auto: true });
        } else if (w.vertices[1] && w.vertices[1].auto) {
          w.vertices[1].x = b0.x; w.vertices[1].y = a0.y;
        }
      }

      /*
       * 正交归一化：Proteus 式布线里，导线只能沿 x/y 平行移动与伸缩，不出现斜段。
       * 做法是正向把"上一段"压成水平、反向把"最后一段"压成竖直，
       * 中间的自由拐点随之移动；两端咬在引脚上的点永远不动。
       */
      const vs = w.vertices;
      for (let i = 1; i < vs.length - 1; i++) {
        const prev = vs[i - 1], cur = vs[i];
        if (cur.comp) continue;
        if (prev.x !== cur.x && prev.y !== cur.y) cur.y = prev.y;
      }
      for (let i = vs.length - 2; i >= 1; i--) {
        const next = vs[i + 1], cur = vs[i];
        if (cur.comp) continue;
        if (cur.x !== next.x && cur.y !== next.y) cur.x = next.x;
      }
      // 最后兜底：仍有斜段（两端都绑死且不在同一行列）就补一个拐点
      for (let i = 0; i + 1 < vs.length; i++) {
        const a = vs[i], b = vs[i + 1];
        if (a.x === b.x || a.y === b.y) continue;
        if (i + 2 < vs.length) continue;
        vs.splice(i + 1, 0, { x: b.x, y: a.y, auto: true });
        break;
      }
    }
  }

  /* ---------------------------------------------------- 布线 */
  /**
   * 生成从 (ax,ay) 到 (bx,by) 的正交候选路径。
   * 候选：2 条 L 形 + 4 组 Z 形（中段轨道在 ±k 格上搜索）
   */
  candidatePaths(a, b, tracks = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 8, -8, 10, -10, 13, -13, 16, -16, 20, -20]) {
    const out = [];
    // L 形：先横后竖 / 先竖后横
    out.push([a, { x: b.x, y: a.y }, b]);
    out.push([a, { x: a.x, y: b.y }, b]);
    // Z 形：竖直中段位于 x = mid + t
    const midX = Math.round((a.x + b.x) / 2);
    for (const t of tracks) out.push([a, { x: midX + t, y: a.y }, { x: midX + t, y: b.y }, b]);
    // Z 形：水平中段位于 y = mid + t
    const midY = Math.round((a.y + b.y) / 2);
    for (const t of tracks) out.push([a, { x: a.x, y: midY + t }, { x: b.x, y: midY + t }, b]);
    return out;
  }
  /** 去重并规范化为正交折线 */
  normalizePath(pts) {
    const p = [];
    for (const q of pts) {
      if (!p.length || p[p.length - 1].x !== q.x || p[p.length - 1].y !== q.y) p.push({ x: q.x, y: q.y });
    }
    // 去掉共线中间点
    const out = [];
    for (let i = 0; i < p.length; i++) {
      if (i > 0 && i < p.length - 1) {
        const a = p[i - 1], b = p[i], c = p[i + 1];
        if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) continue;
      }
      out.push(p[i]);
    }
    // 强制正交
    for (let i = 0; i + 1 < out.length; i++) {
      if (out[i].x !== out[i + 1].x && out[i].y !== out[i + 1].y) out[i + 1].x = out[i].x;
    }
    return out;
  }
  /**
   * 选择与既有导线交叉最少的路径。
   * @param {Array} excludeWireIds 计算"既有导线"时要排除的导线（一般是它自己）
   * @param {Object} normals { na, nb } —— 起终点引脚的外法线。
   *        给了就要检查"第一段不能往回穿引脚、最后一段不能从引脚背面插进来"，
   *        否则布线器会让导线从引脚上往反方向出发，横着从芯片身上划过去。
   * @returns {{path:Array, crossings:number, overlaps:number, body:number, score:number}}
   */
  routePath(a, b, excludeWireIds = [], normals = null) {
    const exists = this.wires.filter(w => !excludeWireIds.includes(w.id)).flatMap(w => w.segments());
    const boxes = this.parts.map(p => p.bbox());
    const pinPts = this.pinPoints();
    // simple：预设电路专用（见 connectPin 的 legacy 说明），只罚"穿件"与"交叉"
    const simple = !!(normals && normals.simple);
    const na = simple ? null : (normals && normals.na), nb = simple ? null : (normals && normals.nb);
    // 起点是否朝引脚背面走（dot < 0 就是往回穿引脚）
    const backOut = (p, q, n) => n && ((q.x - p.x) * n.x + (q.y - p.y) * n.y) < 0;
    let best = null;
    for (const cand of this.candidatePaths(a, b)) {
      const path = this.normalizePath(cand);
      /*
       * 方向合法性：从锚点出发的第一段不能朝引脚背面走，进入锚点的最后一段
       * 不能从引脚背面插进来。不满足的候选直接丢弃 —— 保留它们的话，
       * 会出现"导线从引脚往外走一格、又原路折回穿过芯片"这种图。
       */
      if (path.length >= 2) {
        if (backOut(a, path[1], na)) continue;
        if (backOut(b, path[path.length - 2], nb)) continue;
      }
      const segs = [];
      for (let i = 0; i + 1 < path.length; i++) segs.push({ x1: path[i].x, y1: path[i].y, x2: path[i + 1].x, y2: path[i + 1].y });
      let cross = 0, overlapN = 0, nearN = 0;
      for (const s of segs) {
        for (const e of exists) {
          if (segsOverlap(s, e)) overlapN++;
          else if (segsCross(s, e)) cross++;
          else if (segsParallelNear(s, e)) nearN++;
        }
      }
      let body = 0, pin = 0, edge = 0;
      for (const s of segs) {
        body += hitsBodySeg(s, boxes);
        edge += hitsEdgeSeg(s, boxes);
        pin += hitsPinSeg(s, pinPts, a, b);
      }
      // 长度作为次级代价，避免绕远
      let len = 0; for (const s of segs) len += Math.abs(s.x2 - s.x1) + Math.abs(s.y2 - s.y1);
      const active = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      const detour = len - active;
      /*
       * 代价排序（由重到轻）：
       *   穿元件  >  与既有导线重叠  >  压过别的引脚  >  十字交叉  >  沿元件外框  >  绕远
       * 重叠比交叉更糟：交叉至少还能看出是两根线，重叠之后学生根本分不清
       * 这条线走到哪儿去了，也看不出到底连没连上。
       * "沿外框"只作为轻微偏好：预设里很多线就是贴着芯片边框排的，
       * 罚太重会把它们逼到"从芯片身上穿过去"的更差解。
       */
      /*
       * 拐弯要有代价：没有这一项时，"少一次交叉但多绕三个弯"的方案会赢，
       * 学生看到的就是"线自己乱拐"。每次拐弯按 150 计，比十字交叉(1000)轻、
       * 比绕远(×3)重——也就是：能不拐就不拐，拐一次比多走两格更值。
       */
      const bends = Math.max(0, path.length - 2);
      /*
       * 预设电路的版面是人工算好的，评分保持原样（多一个"拐弯"权重就会
       * 把整体重排、交叉数反而上升）。新增的拐弯/贴行惩罚只作用在
       * 学生手动连线那条严格路径上。
       */
      const score = simple
        ? body * 5000 + cross * 1000 + detour
        : body * 5000 + overlapN * 3200 + pin * 3000 + cross * 1000 + nearN * 420
          + edge * 800 + bends * 150 + detour * 2;
      if (!best || score < best.score) best = { path, segs, crossings: cross, overlaps: overlapN, body, edge, pin, detour, score };
    }
    return best;
  }
  /**
   * 连接两个引脚；返回导线或 null
   *
   * opts.legacy —— 预设电路专用：按"老规则"布线（不复用外侧锚点、不做法线方向
   * 约束、不罚沿外框/压引脚）。原因是预设的版面是人工一排排算好的，作者依赖
   * "贴着芯片边框走过去"这类画法；换成严格规则后候选集里找不到等价路径，
   * 只会把图改得更糟。预设保持作者画的样子，学生自己新拉的线走严格规则。
   */
  connectPin(from, to, opts = {}) {
    const A = { comp: from.comp, pin: from.pin, x: from.gx, y: from.gy };
    const B = { comp: to.comp, pin: to.pin, x: to.gx, y: to.gy };
    if (from.comp === to.comp && from.pin === to.pin) { this.onStatus('不能把引脚连到自身', 'warn'); return null; }
    // 已连接则忽略
    const dup = this.wires.find(w => (w.a.comp === A.comp && w.a.pin === A.pin && w.b.comp === B.comp && w.b.pin === B.pin)
      || (w.a.comp === B.comp && w.a.pin === B.pin && w.b.comp === A.comp && w.b.pin === A.pin));
    if (dup) { this.onStatus('这两个引脚已存在直连导线', 'warn'); return null; }
    let verts, r;
    if (opts.legacy) {
      r = this.routePath(A, B, [], { simple: true });
      verts = r.path.map((p, i) => (i === 0 ? A : (i === r.path.length - 1 ? B : { x: p.x, y: p.y })));
    } else {
      const pa = this.parts.find(p => p.id === A.comp), pb = this.parts.find(p => p.id === B.comp);
      const outA = pa ? this.pinOut(pa, A.pin) : { x: 1, y: 0 };
      const outB = pb ? this.pinOut(pb, B.pin) : { x: -1, y: 0 };
      const rb = this.routeBetween(A, B, outA, outB);
      verts = rb.vertices;
      r = { crossings: rb.crossings, body: rb.body, overlaps: rb.overlaps };
    }
    const wire = new Wire(verts);
    // 端点必须是 A/B 这两个绑着引脚的对象，否则网表会断
    wire.vertices[0] = A;
    wire.vertices[wire.vertices.length - 1] = B;
    wire.crossings = r.crossings;
    this.wires.push(wire);
    this.refresh(); this.changed();
    if (r.body > 0) {
      this.onStatus(`已连接，但导线有 ${r.body} 处从元件身上穿过（无更短绕行路径）。请把元件错开再连一次。`, 'warn');
    } else if (r.crossings > 0) {
      this.onStatus(`已连接，但有 ${r.crossings} 处与既有导线交叉（无零交叉路径可达）。建议移动元件或改用其它引脚。`, 'warn');
    } else {
      this.onStatus('已连接（自动布线：无交叉）', 'ok');
    }
    return wire;
  }

  /**
   * 把一个引脚用一段导线接到图上的某个点（导线中段 / 自由汇合点）。
   * 与 connectPin 的区别：终点不绑引脚，而是停在 (gx,gy) 这个自由点上，
   * 配合放在该点的接线结点，把本导线与经过该点的目标导线并为同一网络。
   * 这正是"连线时点击另一条导线拾取交叉点"的正确实现——旧代码错误地把
   * 起点接到了目标导线的首引脚，导致只在目标线上留下一个结点、线却没接过去。
   */
  connectPinToPoint(from, gx, gy) {
    const a = { comp: from.comp, pin: from.pin, x: from.gx, y: from.gy };
    const verts = [{ ...a }];
    // 正交折线：与预览一致（先横后竖），保证"看到的"就是"连上的"
    if (a.x !== gx && a.y !== gy) verts.push({ x: gx, y: a.y });
    verts.push({ x: gx, y: gy });
    const wire = new Wire(verts);
    wire.vertices[0] = a;               // 端点绑住起点引脚
    this.wires.push(wire);
    this.refresh(); this.changed();
    return wire;
  }

  /** 求点 (gx,gy) 在导线 w 上的精确投影点（正交线段），用于把拾取点吸附到导线上 */
  projectOnWire(w, gx, gy) {
    let best = null, bestD = Infinity;
    for (const s of (w.segments ? w.segments() : [])) {
      let px = gx, py = gy;
      if (s.y1 === s.y2) px = Math.max(Math.min(s.x1, s.x2), Math.min(Math.max(s.x1, s.x2), gx)), py = s.y1;
      else if (s.x1 === s.x2) py = Math.max(Math.min(s.y1, s.y2), Math.min(Math.max(s.y1, s.y2), gy)), px = s.x1;
      else continue;
      const d = Math.abs(px - gx) + Math.abs(py - gy);
      if (d < bestD) { bestD = d; best = { x: px, y: py }; }
    }
    return best;
  }

  /**
   * 找离点击点 (gx,gy) 最近的导线（用于修正 DOM 热区重叠导致的误选中）。
   * 每条导线宽 14px 的透明热区在密集区域（按键横排）会互相覆盖，e.target 命中的
   * 是 DOM 里靠后的那条，而非用户真正想点的那条。按几何距离选最近的才符合直觉。
   * @returns { wire, dist, proj } 最近导线及距离；无导线返回 null
   */
  nearestWire(gx, gy, maxDist = 1.2) {
    let best = null, bestD = Infinity, bestProj = null;
    for (const w of this.wires) {
      const proj = this.projectOnWire(w, gx, gy);
      if (!proj) continue;
      const d = Math.abs(proj.x - gx) + Math.abs(proj.y - gy);
      if (d < bestD) { bestD = d; best = w; bestProj = proj; }
    }
    return best && bestD <= maxDist ? { wire: best, dist: bestD, proj: bestProj } : null;
  }

  /* ---------------------------------------------------- 网表 */
  refresh() {
    /*
     * 渲染前统一正交化 + 清理：
     *  · orthogonalizeWire：把斜段压成横竖折线（任何来源的斜线都在这里被压平）
     *  · cleanupWire：     收掉零长段、原路折返、共线重复点（"折来折去"）
     * 两步都是纯几何整理，不改网表，所以可以无条件执行。
     */
    for (const w of this.wires) { this.orthogonalizeWire(w); this.cleanupWire(w); }
    this.netlist.build(this.parts, this.wires, this.junctions);
    this.assignNetNames();
    this.diagnostics = Diagnostics.run(this);
  }
  assignNetNames() {
    let vccNet = -1, gndNet = -1;
    for (const n of this.netlist.nets) {
      if (n.hasVcc && vccNet < 0) vccNet = n.index;
      if (n.hasGnd && gndNet < 0) gndNet = n.index;
    }
    this.vccNet = vccNet; this.gndNet = gndNet;
    /* 端口名表：单片机 P0.6 口径不变，其它芯片用 DAC.XFER / LCD.RS 这类短名。 */
    const portNames = devicePortNames(this.parts);
    for (const p of this.parts) {
      p.netNames = {};
      p.portNames = portNames.get(p.id) || [];
    }
    for (const c of this.parts) {
      const def = DEVICE_DEFS[c.type];
      for (let i = 0; i < def.pins.length; i++) {
        const nIdx = this.netlist.netOf(this.netlist.pinNet, c.id, i);
        if (nIdx === undefined) continue;
        c.netNames[def.pins[i].name] = this.netLabel(nIdx);
      }
    }
    /*
     * 接线端子自动取所连网络的端口名（如 P0.6、DAC.XFER）：端子不是装饰标签，
     * 而是绑定到真实网络的引出点。显式绑定了器件引脚的端子保留用户选中的端口名，
     * 不被同一网络上的其它引脚名覆盖。
     */
    for (const c of this.parts) {
      if (c.type !== 'terminal') continue;
      /* 自定义网络标号端子（如 AOUT/RFB/VREF）：保留用户指定的 text，不按所连引脚改名。
       * 这类端子靠"同名"把分布在不同引脚上的点并为同一网络；若在这里按端口名改名，
       * 先放的端子被改、后放的仍用原名，同名合并就会失效（网表在 build 阶段已建好）。 */
      if (c.props?.keepText) continue;
      const bind = c.props?.bind;
      if (bind) {
        // 同类器件被删除后序号会重排，绑定端子的名字跟着当前实例编号更新
        const nm = portNames.get(bind.comp)?.[bind.pin];
        if (nm) c.props.text = nm;
        continue;
      }
      const nIdx = this.netlist.netOf(this.netlist.pinNet, c.id, 0);
      if (nIdx === undefined) continue;
      const label = this.netLabel(nIdx);
      if (label && !/^N\d+$/.test(label) && label !== this.gndNetName && label !== this.vccNetName) {
        c.props.text = label;   // 自动绑定端口名
      }
    }
  }
  netLabel(idx) {
    if (idx === undefined) return '-';
    if (idx === this.vccNet) return this.vccNetName;
    if (idx === this.gndNet) return this.gndNetName;
    const n = this.netlist.nets[idx];
    if (!n) return 'N' + idx;
    // 1) 单片机端口优先，保持与既有图纸/标签一致
    for (const m of n.members) {
      if (/^P([0-4])\.([0-7])$/.test(m.name || '')) return m.name;
    }
    // 2) 其它器件按端口名表命名（DAC.XFER / LCD.RS / 595.SHCP …）
    for (const m of n.members) {
      const nm = this.parts.find(p => p.id === m.comp)?.portNames?.[m.pin];
      if (nm && nm !== '-' && !/^N\d+$/.test(nm) && nm !== 'VCC' && nm !== 'GND') return nm;
    }
    return 'N' + idx;
  }
  /** 某网络的所有成员 */
  netMembers(idx) { return idx === undefined ? [] : (this.netlist.nets[idx]?.members || []); }

  /* ---------------------------------------------------- 接线结点 */
  /** 导线 w 是否经过格点 (gx,gy)（含端点） */
  wirePasses(w, gx, gy) {
    if (!w) return false;
    const eps = 0.5;
    for (const seg of w.segments()) {
      const onH = seg.y1 === seg.y2 && Math.abs(gy - seg.y1) <= eps
        && gx >= Math.min(seg.x1, seg.x2) - eps && gx <= Math.max(seg.x1, seg.x2) + eps;
      const onV = seg.x1 === seg.x2 && Math.abs(gx - seg.x1) <= eps
        && gy >= Math.min(seg.y1, seg.y2) - eps && gy <= Math.max(seg.y1, seg.y2) + eps;
      if (onH || onV) return true;
    }
    return false;
  }

  /** 判断点 (gx,gy) 是否落在任一导线上（含顶点），返回该导线 */
  wireAt(gx, gy) {
    for (const w of this.wires) if (this.wirePasses(w, gx, gy)) return w;
    return null;
  }

  /** 落在导线 w 上的所有接线结点 */
  junctionsOnWire(w) {
    if (!w) return [];
    return this.junctions.filter(j => this.wirePasses(w, j.x, j.y));
  }

  /**
   * 删除与某根导线相连的接线结点。
   * 删除"交叉支路导线"时，主干导线通常还从结点处经过，旧判据（wireAt 仍在导线上）
   * 会把结点留下成一个多余的黑点；这里按"结点在这根被删导线上"直接一并清掉。
   * 返回被删掉的结点数量。
   */
  removeJunctionsOnWire(w) {
    if (!w || !this.junctions.length) return 0;
    const before = this.junctions.length;
    this.junctions = this.junctions.filter(j => !this.wirePasses(w, j.x, j.y));
    const removed = before - this.junctions.length;
    if (removed) this.changed();
    return removed;
  }

  /** 在 (gx,gy) 放置接线结点。返回结点对象；该处没有导线时返回 null */
  addJunction(gx, gy) {
    if (!this.wireAt(gx, gy)) {
      this.onStatus('接线结点必须放在导线上（先连好导线，再在交点处放结点）', 'warn');
      return null;
    }
    const exist = this.junctions.find(j => j.x === gx && j.y === gy);
    if (exist) { this.onStatus('这里已经有接线结点了', 'warn'); return null; }
    const j = { id: 'j' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36), x: gx, y: gy };
    this.junctions.push(j);
    this.refresh(); this.changed();
    this.onStatus('已放置接线结点：相交导线现在视为连接', 'ok');
    return j;
  }

  removeJunction(gx, gy) {
    const i = this.junctions.findIndex(j => j.x === gx && j.y === gy);
    if (i < 0) return false;
    this.junctions.splice(i, 1);
    this.refresh(); this.changed();
    return true;
  }

  /**
   * 清理"孤立结点"：不再落在任何剩余导线上的接线结点。
   * 删除导线时调用，让"导线产生的结点"随导线一起消失，避免留下悬空黑点
   * （用户不必再手动删一次结点）。返回被删掉的结点数量。
   */
  pruneOrphanJunctions() {
    if (!this.junctions || !this.junctions.length) return 0;
    const before = this.junctions.length;
    this.junctions = this.junctions.filter(j => !!this.wireAt(j.x, j.y));
    const removed = before - this.junctions.length;
    if (removed) this.changed();
    return removed;
  }

  junctionAt(gx, gy) {
    return this.junctions.find(j => Math.abs(j.x - gx) <= 0.5 && Math.abs(j.y - gy) <= 0.5) || null;
  }

  pinAt(gx, gy) {
    for (const p of this.parts) {
      const def = p.def;
      for (let i = 0; i < def.pins.length; i++) {
        const g = p.pinGrid(i);
        if (g.x === gx && g.y === gy) return { comp: p.id, pin: i, gx, gy, name: g.name };
      }
    }
    return null;
  }
  partAt(gx, gy) {
    return this.parts.find(p => { const b = p.bbox(); return gx >= b.x && gx < b.x + b.w && gy >= b.y && gy < b.y + b.h; }) || null;
  }

  changed() { this.onChange(this); }

  /* ---------------------------------------------------- 序列化 */
  toJSON() {
    return {
      version: 2,
      parts: this.parts.map(p => ({ id: p.id, type: p.type, x: p.x, y: p.y, rot: p.rot, mirror: p.mirror, props: p.props })),
      wires: this.wires.map(w => ({ id: w.id, color: w.color, locked: !!w.locked, vertices: w.vertices })),
      junctions: this.junctions.map(j => ({ id: j.id, x: j.x, y: j.y }))
    };
  }
  /** 从保存数据恢复接线结点（N+110）：所有加载路径统一走这里，杜绝漏加载导致结点消失 */
  restoreJunctions(data) {
    this.junctions = (data?.junctions || []).map(j => ({ id: j.id, x: j.x, y: j.y }));
    return this.junctions.length;
  }

  loadJSON(j) {
    this.parts = []; this.wires = []; this.junctions = []; this.sel.clear();
    for (const q of j.parts || []) {
      const p = new Part(q.type, q.x, q.y);
      p.id = q.id; p.rot = q.rot || 0; p.mirror = !!q.mirror;
      Object.assign(p.props, q.props || {});
      this.parts.push(p);
    }
    for (const q of j.wires || []) {
      const w = new Wire(q.vertices, q.color); w.id = q.id; w.locked = !!q.locked;
      this.wires.push(w);
    }
    for (const q of j.junctions || []) this.junctions.push({ id: q.id, x: q.x, y: q.y });
    /*
     * 老图纸里可能存着斜线段（旧版本拖拽时留下的）。
     * 载入后统一过一次正交归一化，不必让学生重新画。
     */
    for (const w of this.wires) this.normalizeWire(w);
    // 旧图纸里电源/接地导线绑在老引脚位置，载入后重绑一次
    this.rebindWireEndpoints(this.parts.map(p => p.id));
    this.refresh(); this.changed();
  }

  /* ---------------------------------------------------- 自动布局模板 */
  static preset(name) { return PRESETS[name] ? PRESETS[name]() : null; }
}

/* ================================================================ 诊断规则引擎
 * 覆盖常见接线错误。每条规则返回 {level, msg, targets[]}。
 */
export const Diagnostics = {
  run(sch) {
    const issues = [];
    const mcu = sch.parts.find(p => p.def.isMcu);
    const add = (level, code, msg, targets = []) => issues.push({ level, code, msg, targets });

    if (!mcu) { add('error', 'NO_MCU', '原理图中没有单片机。请先从"单片机"分类中放置 STC89C52。'); return issues; }
    const idxOf = (nm) => mcu.def.pins.findIndex(p => p.name === nm);
    const netOfPin = (nm) => { const i = idxOf(nm); return i < 0 ? undefined : sch.netlist.netOf(sch.netlist.pinNet, mcu.id, i); };
    const labelOf = (nm) => sch.netLabel(netOfPin(nm));
    /*
     * 判"是否接了电源"要看网络本身的属性，不能拿全网唯一一个 vccNet 去比。
     * 教科书画法里 VCC 符号会出现多处（单片机、EA、复位上拉各一个），
     * 按旧写法只有其中一处能被认作"电源"，其余一律误报未连接。
     */
    const netHas = (nm, flag) => {
      const i = netOfPin(nm);
      const net = i === undefined || i < 0 ? null : sch.netlist.nets[i];
      return !!(net && net[flag]);
    };
    const isPower = (nm) => netHas(nm, 'hasVcc');
    const isGround = (nm) => netHas(nm, 'hasGnd');

    // 1. 电源
    if (!netHas('VCC', 'hasVcc')) add('error', 'NO_VCC', '单片机 VCC（第 40 脚）未连接到电源。请放置 VCC 符号并连线。', [mcu.id]);
    if (!netHas('GND', 'hasGnd')) add('error', 'NO_GND', '单片机 GND（第 20 脚）未接地。所有电路必须共地，否则电平无参考。', [mcu.id]);
    // VCC 与 GND 短路：带上短路网络的成员器件，供诊断卡片点击定位高亮
    for (const n of sch.netlist.nets) if (n.hasVcc && n.hasGnd) {
      const members = sch.netMembers(sch.netlist.nets.indexOf(n)) || [];
      const ids = [...new Set(members.map(m => m.comp))];
      add('fatal', 'SHORT_VCC_GND', '电源与地短路！请检查是否有器件引脚同时接到了 VCC 和 GND。', ids);
    }

    // 2. EA 引脚
    const eaNet = netOfPin('EA');
    if (eaNet === undefined) add('error', 'EA_FLOAT', 'EA（第 31 脚）悬空。STC89C52 使用内部 Flash，EA 必须接高电平（VCC），否则不执行程序。', [mcu.id]);
    else if (eaNet === sch.gndNet) add('error', 'EA_LOW', 'EA（第 31 脚）接了 GND。这会强制从外部存储器取指，而本实验没有外部 ROM，程序不会运行。', [mcu.id]);

    // 3. 复位
    const rstNet = netOfPin('RST');
    if (rstNet !== undefined && rstNet === sch.vccNet) add('error', 'RST_HIGH', 'RST（第 9 脚）直接接 VCC 会导致单片机一直处于复位状态。应用 10kΩ 上拉 + 0.1µF 到地，或接复位按键。', [mcu.id]);

    // 4. 晶振
    const hasCrystal = sch.parts.some(p => p.type === 'crystal');
    if (!hasCrystal) add('warn', 'NO_XTAL', '未看到晶振。仿真中会使用默认 11.0592MHz；实际电路必须外接晶振（XTAL1/XTAL2）或使用内部振荡器。', [mcu.id]);
    else {
      const x1 = netOfPin('XTAL1'), x2 = netOfPin('XTAL2');
      const xc = sch.parts.find(p => p.type === 'crystal');
      const cn = [0, 1].map(i => sch.netlist.netOf(sch.netlist.pinNet, xc.id, i));
      if (!(cn.includes(x1) && cn.includes(x2))) add('warn', 'XTAL_MISWIRE', '晶振未正确连接到 XTAL1(第 19 脚) 与 XTAL2(第 18 脚)。', [xc.id, mcu.id]);
      if (!isGround(x1) && x1 !== undefined) {
        // 检查是否串了电容到地（正确做法）
        const capsOnX1 = sch.parts.filter(p => p.type.startsWith('capacitor') &&
          [0, 1].some(i => sch.netlist.netOf(sch.netlist.pinNet, p.id, i) === x1));
        if (capsOnX1.length === 0) add('warn', 'XTAL_NO_CAP', '晶振两端通常各接一只 20–33pF 电容到地，用于稳定起振。');
      }
    }

    // 5. P0 口上拉（教学重点：P0 为开漏）
    const p0Nodes = [];
    for (let b = 0; b < 8; b++) {
      const nm = 'P0.' + b;
      const nIdx = netOfPin(nm);
      if (nIdx === undefined || nIdx === sch.vccNet || nIdx === sch.gndNet) continue;
      const members = sch.netMembers(nIdx);
      if (members.length > 1) p0Nodes.push({ nm, nIdx, members });
    }
    if (p0Nodes.length) {
      const hasPull = p0Nodes.some(n => sch.parts.some(p => p.type === 'resistor_net' || p.type === 'resistor'));
      if (!hasPull) add('warn', 'P0_NO_PULLUP', `P0 口（${p0Nodes.map(x => x.nm).join('/')}）已接负载但未接上拉电阻。P0 是开漏输出，驱动 LED 等负载时必须外接 10kΩ 上拉（或负载采用灌电流接法）。`, [mcu.id]);
    }

    // 6. LED 接法检查
    for (const led of sch.parts.filter(p => p.def.sim === 'led')) {
      const aNet = sch.netlist.netOf(sch.netlist.pinNet, led.id, 0);
      const kNet = sch.netlist.netOf(sch.netlist.pinNet, led.id, 1);
      const aVcc = aNet === sch.vccNet, kVcc = kNet === sch.vccNet;
      const aGnd = aNet === sch.gndNet, kGnd = kNet === sch.gndNet;
      if (aGnd && kGnd) add('error', 'LED_SHORT', `发光二极管 ${led.label} 两端都接到 GND，不会发光。`, [led.id]);
      if (aVcc && kVcc) add('error', 'LED_SHORT2', `发光二极管 ${led.label} 两端都接到 VCC，不会发光。`, [led.id]);
      if (aGnd && !kVcc) add('error', 'LED_REVERSE', `发光二极管 ${led.label} 阳极接了 GND、阴极接 I/O —— 极性反接，不会点亮。请把阳极（长脚）接限流电阻。`, [led.id]);
      if (aNet !== undefined && kNet !== undefined && aNet === kNet) add('error', 'LED_SAMENET', `发光二极管 ${led.label} 两个引脚在同一网络上（被短路）。`, [led.id]);
      // 限流电阻
      const hasSeriesR = [aNet, kNet].some(n => n !== undefined && sch.netMembers(n).some(m => {
        const q = sch.parts.find(p => p.id === m.comp);
        return q && (q.type === 'resistor' || q.type === 'resistor_net' || q.type === 'resistor_s');
      }));
      if (!hasSeriesR) add('warn', 'LED_NO_R', `发光二极管 ${led.label} 没有串联限流电阻。实际电路中会因过流烧毁 LED 或损伤 I/O 口。`, [led.id]);
    }

    // 7. 数码管接法
    for (const seg of sch.parts.filter(p => p.def.sim === 'seg7' || p.def.sim === 'seg7x4')) {
      const isCommonCathode = (seg.props?.type || 'cc') === 'cc';
      const comName = seg.def.sim === 'seg7x4' ? null : 'COM';
      const comIdx = comName ? seg.def.pins.findIndex(p => p.name === comName) : -1;
      if (comIdx >= 0) {
        const cNet = sch.netlist.netOf(sch.netlist.pinNet, seg.id, comIdx);
        if (cNet === undefined) add('warn', 'SEG_COM_OPEN', `${seg.label} 的公共端未接线。共阴须接地，共阳须接 VCC。`, [seg.id]);
        else if (isCommonCathode && cNet === sch.vccNet) add('error', 'SEG_COM_WRONG', `${seg.label} 是共阴数码管，公共端接了 VCC。共阴数码管的公共端必须接 GND。`, [seg.id]);
        else if (!isCommonCathode && cNet === sch.gndNet) add('error', 'SEG_COM_WRONG2', `${seg.label} 是共阳数码管，公共端接了 GND。共阳数码管的公共端必须接 VCC。`, [seg.id]);
      }
      // 段码串限流电阻
      const segNet = sch.netlist.netOf(sch.netlist.pinNet, seg.id, 0);
      const hasR = segNet !== undefined && sch.netMembers(segNet).some(m => {
        const q = sch.parts.find(p => p.id === m.comp);
        return q && q.type.startsWith('resistor');
      });
      if (!hasR) add('warn', 'SEG_NO_R', `${seg.label} 的段码线未串限流电阻（建议每段 220–470Ω），否则电流过大会缩短器件寿命。`, [seg.id]);
    }

    // 8. LCD1602
    for (const lcd of sch.parts.filter(p => p.type === 'lcd1602')) {
      const g = (nm) => sch.netlist.netOf(sch.netlist.pinNet, lcd.id, lcd.def.pins.findIndex(x => x.name === nm));
      if (g('RS') === undefined || g('E') === undefined) add('error', 'LCD_CTRL_OPEN', 'LCD1602 的 RS / E 控制线必须连接（否则无法区分指令与数据、也无法产生使能脉冲）。', [lcd.id]);
      if (g('RW') === undefined) add('warn', 'LCD_RW_OPEN', 'LCD1602 的 RW 建议接地（只写模式）。若悬空，仿真中按只写处理。', [lcd.id]);
      if (g('VDD') === undefined || g('VSS') === undefined) add('error', 'LCD_POWER', 'LCD1602 的 VDD/VSS 未接电源与地。', [lcd.id]);
      const dataNets = [];
      for (let i = 0; i < 8; i++) { const n = g('D' + i); if (n !== undefined) dataNets.push(n); }
      const used4 = [g('D4'), g('D5'), g('D6'), g('D7')].filter(x => x !== undefined).length;
      const used8 = dataNets.length;
      if (used8 === 0) add('error', 'LCD_NO_DATA', 'LCD1602 的数据线（D0–D7 或 D4–D7）一条都没接。', [lcd.id]);
      else if (used4 === 4 && used8 === 4) add('info', 'LCD_4BIT', '检测到 LCD1602 采用 4 位总线接法（只接 D4–D7），程序需相应地初始化 0x28。', [lcd.id]);
      else if (used8 < 8 && used8 > 4) add('warn', 'LCD_PARTIAL_DATA', `LCD1602 数据线只接了 ${used8} 条，不构成合法的 4 位或 8 位总线。`, [lcd.id]);
    }

    // 9. 矩阵键盘
    for (const kp of sch.parts.filter(p => p.type === 'keypad4x4')) {
      let conn = 0;
      for (let i = 0; i < 8; i++) if (sch.netlist.netOf(sch.netlist.pinNet, kp.id, i) !== undefined) conn++;
      if (conn < 8) add('warn', 'KEYPAD_OPEN', `矩阵键盘只接了 ${conn}/8 条线。行列必须全部接入 I/O 口，否则部分按键无法识别。`, [kp.id]);
    }

    /*
     * 10. 按键：至少一端要接在电源或地上。
     * 旧规则只认"接地"，可 8051 的 RST 是高电平有效，复位按键恰好接 VCC，
     * 于是教科书复位电路每次都被误报。这里改成"两端都没接到任何电源轨"才报警 —— 
     * 那才是真正的错误（按下时两端等电位，什么都不会发生）。
     */
    for (const k of sch.parts.filter(p => p.def.sim === 'key')) {
      const n0 = sch.netlist.netOf(sch.netlist.pinNet, k.id, 0);
      const n1 = sch.netlist.netOf(sch.netlist.pinNet, k.id, 1);
      const railOf = (i) => {
        const net = i === undefined || i < 0 ? null : sch.netlist.nets[i];
        if (!net) return '';
        if (net.hasGnd) return 'GND';
        if (net.hasVcc) return 'VCC';
        return '';
      };
      const rails = [railOf(n0), railOf(n1)];
      if (!rails[0] && !rails[1]) {
        add('warn', 'KEY_NO_RAIL', `按键 ${k.label} 两端都没有接到电源或地，按下时两端等电位，电平不会变化。`, [k.id]);
      }
      if (n0 !== undefined && n0 === n1) add('error', 'KEY_SHORT', `按键 ${k.label} 两端被短接。`, [k.id]);
    }

    // 11. 悬空引脚（只提示被连接的端口引脚情况）
    const floating = [];
    for (let b = 0; b < 8; b++) for (const port of [1, 2, 3]) {
      const nm = `P${port}.${b}`;
      const n = netOfPin(nm);
      if (n === undefined) floating.push(nm);
    }
    if (floating.length >= 24) add('info', 'ALL_OPEN', '所有 I/O 口都未接线。请先从左侧元件库放置器件并连线。', [mcu.id]);

    // 12. 导线交叉（布线器无法避免时）
    const crossing = crossWarnOn ? sch.wires.filter(w => w.crossings > 0) : [];
    if (crossing.length) add('warn', 'WIRE_CROSS', `有 ${crossing.length} 条导线与其它导线交叉。原理图中十字交叉（无实心节点）表示"不连接"，容易引起误读，建议移动元件或改走线层。`, crossing.map(w => w.id));

    // 13. 同一端口引脚被接到多个强驱动源
    for (const n of sch.netlist.nets) {
      const portPins = n.members.filter(m => /^P[0-4]\.[0-7]$/.test(m.name || ''));
      if (portPins.length > 1) add('warn', 'MULTI_PORT', `网络 ${sch.netLabel(n.index)} 上接了多个 I/O 引脚（${portPins.map(m => m.name).join(', ')}）。除总线实验外，多个推挽输出互连会造成电平冲突。`, [mcu.id]);
    }

    // 14. 三极管驱动
    for (const q of sch.parts.filter(p => p.def.sim === 'npn')) {
      const cN = sch.netlist.netOf(sch.netlist.pinNet, q.id, 1);
      const eN = sch.netlist.netOf(sch.netlist.pinNet, q.id, 2);
      if (cN !== undefined && cN === eN) add('error', 'Q_SHORT', `三极管 ${q.label} 的集电极与发射极被短接。`, [q.id]);
      if (eN !== sch.gndNet && q.type === 'npn') add('warn', 'Q_NO_EMITTER_GND', 'NPN 三极管发射极通常接地（低边驱动）。', [q.id]);
    }

    // 15. 上拉电阻缺失（P3.2/P3.3 外部中断按键）
    for (const nm of ['P3.2', 'P3.3']) {
      const n = netOfPin(nm);
      if (n === undefined) continue;
      const members = sch.netMembers(n);
      const hasKey = members.some(m => {
        const q = sch.parts.find(p => p.id === m.comp);
        return q && (q.def.sim === 'key' || q.def.sim === 'keypad');
      });
      if (hasKey && !isPower(nm)) {
        add('info', 'INT_PULLUP', `${nm} 上接了按键。若用作外部中断输入，建议加 10kΩ 上拉电阻，避免悬空引起误触发。`, [mcu.id]);
      }
    }

    return issues;
  },

  summary(issues) {
    const by = { fatal: 0, error: 0, warn: 0, info: 0 };
    for (const i of issues) by[i.level] = (by[i.level] || 0) + 1;
    return by;
  }
};

/* ================================================================ 元件绘制 */
const C = {
  body: '#f7f8fa', bodyStroke: '#3a4250', pin: '#8a94a6', label: '#1f2937',
  accent: '#1a73e8', ledOn: '#ff3b30', segOn: '#ff3b30'
};

/**
 * 把"局部（未旋转）坐标"映射到"旋转后的画布坐标"的 SVG 变换。
 * 必须与 pinGrid 的数学严格一致，否则符号会与引脚错位（晶振旋转后就是这个问题）。
 * 约定：局部点 (u,v) 相对元件左上角，旋转 90° 映射为 (h-v, u)。
 */
function partTransform(rot, X, Y, LW, LH) {
  if (!rot) return '';
  if (rot === 90) return `translate(${X + LH} ${Y}) rotate(90) translate(${-X} ${-Y})`;
  if (rot === 180) return `translate(${X + LW} ${Y + LH}) scale(-1 -1) translate(${-X} ${-Y})`;
  if (rot === 270) return `translate(${X} ${Y + LW}) rotate(-90) translate(${-X} ${-Y})`;
  return '';
}

/**
 * 把元件上一点（旋转前的画布绝对坐标）映射到旋转后的实际位置。
 * 数学与 partTransform 严格一致，用于在旋转后的符号外侧放"水平不倒"的文字。
 */
function rotatedPoint(part, x, y) {
  const X = g2p(part.x), Y = g2p(part.y);
  const LW = g2p(part.def.w), LH = g2p(part.def.h);
  switch (part.rot) {
    case 90: return { x: X + LH - (y - Y), y: Y + (x - X) };
    case 180: return { x: X + LW - (x - X), y: Y + LH - (y - Y) };
    case 270: return { x: X + (y - Y), y: Y + LW - (x - X) };
    default: return { x, y };
  }
}

function pinDots(part, highlight = null) {
  let s = '';
  const def = part.def;
  for (let i = 0; i < def.pins.length; i++) {
    const g = part.pinGrid(i);
    const x = g2p(g.x), y = g2p(g.y);
    const hl = highlight && highlight.comp === part.id && highlight.pin === i;
    /*
     * 视觉上的点很小（1.6），但在它上面盖一个 r=6 的透明圆当点击热区。
     * 只缩点不加热区的话，连线模式里根本点不中引脚（尤其 DIP-40 这种密排）。
     * 点本身带上 data-part/data-pin，是为了让"连线时鼠标悬停到引脚"能高亮它
     * （见 view-circuit 的 setPinHover）——只靠热区圆是没法改样式的（透明）。
     */
    s += `<circle class="pin-dot" data-part="${part.id}" data-pin="${i}"
           cx="${x}" cy="${y}" r="${hl ? 3.4 : 1.6}"
           fill="${hl ? C.accent : '#ffffff'}" stroke="${hl ? C.accent : C.pin}" stroke-width="1" pointer-events="none"/>`;
    s += `<circle class="pin-hit" data-part="${part.id}" data-pin="${i}" cx="${x}" cy="${y}" r="6"
           fill="transparent" stroke="none"/>`;
  }
  return s;
}

export function renderPart(part, sim, sch) {
  const def = part.def;
  const st = sim?.devices?.get(part.id);
  const X = g2p(part.x), Y = g2p(part.y);
  /*
   * 一律按"未旋转的局部尺寸"绘制，再交给 partTransform 旋转。
   * 旧代码用旋转后的宽高当画布尺寸，符号与引脚各算一套，转一下就散架。
   */
  const LW = g2p(def.w), LH = g2p(def.h);
  const W = LW, H = LH;
  let body = '';
  const rot = `transform="${partTransform(part.rot, X, Y, LW, LH)}"`;

  switch (part.type) {
    case 'mcu': case 'mcu51': case 'mcu12c5a': {
      /*
       * 引脚标注分两处：名字在体内紧贴边缘，编号在连接点外侧。
       * 旧代码把编号写在 py-6（体内上一行），行距只有 12px，
       * 于是编号压在上一行的引脚名上，看起来就是"字叠字"。
       */
      let pins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        const px = X + g2p(pd.dx), py = Y + g2p(pd.dy);
        const left = pd.side === 'left';
        const isPort = /^P\d\.\d$/.test(pd.name);
        const col = isPort ? '#cfe3ff' : '#ffd9a8';
        let txt = pd.name;
        // P 口引脚的复用名（/RXD、/TXD 等）太长，会压到芯片型号文字上；这里只保留主名
        if (pd.alt && !isPort) txt += ' /' + pd.alt;
        /*
         * 编号写在引脚线的**上方**（Proteus 就这么画）。
         * 以前和引脚同高，导线一接过来就正好压在数字上，看着像"管脚号被线划掉"。
         */
        pins += `<line x1="${px}" y1="${py}" x2="${px + (left ? 8 : -8)}" y2="${py}" stroke="#8a94a6" stroke-width="1"/>`
          + `<text x="${px + (left ? 10 : -10)}" y="${py + 2.8}" text-anchor="${left ? 'start' : 'end'}"
               font-size="7.6" fill="${col}" font-family="ui-monospace,Consolas,monospace">${txt}</text>`
          + `<text x="${px + (left ? -2.5 : 2.5)}" y="${py - 3}" text-anchor="${left ? 'end' : 'start'}"
               font-size="7.6" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`;
      }
      body = `<g ${rot}>
        <rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="4" fill="#2b3038" stroke="#11151a" stroke-width="1.5"/>
        <rect x="${X + 10}" y="${Y - 12}" width="${W - 20}" height="14" rx="7" fill="#3d4652" stroke="#11151a"/>
        <circle cx="${X + W - 16}" cy="${Y - 5}" r="3.2" fill="#8a94a6"/>
        <text x="${X + W / 2}" y="${Y + H / 2 - 6}" text-anchor="middle" font-size="11" font-weight="700" fill="#e6e9ef">${def.props.model}</text>
        <text x="${X + W / 2}" y="${Y + H / 2 + 8}" text-anchor="middle" font-size="8" fill="#9aa4b2">${(def.props.fosc / 1e6).toFixed(4)} MHz</text>
        <text x="${X + W / 2}" y="${Y + H - 10}" text-anchor="middle" font-size="7.5" fill="#7b8494">${sim?.cpu ? 'RUNNING' : 'STOPPED'}</text>
        ${pins}</g>`;
      break;
    }
    case 'led_s': {
      /*
       * 1 格高的小 LED：三角形 + 竖杠，整体高度控制在 ±3.4px 内。
       * 这个尺寸不是随手定的：紧凑排布时相邻两行只隔 1 格（12px），
       * 若三角形做到 ±5px（10px 高），上下两行的斜边和竖杠就会连成一片，
       * 看起来像一整块"三角形长条"——学生就会以为 LED 之间短路了。
       */
      const on = st?.on;
      const col = on ? (part.props?.color === 'green' ? '#00c853' : part.props?.color === 'blue' ? '#2979ff' : C.ledOn) : '#d7dbe2';
      const py = Y + g2p(part.def.pins[0].dy);
      body = `<g ${rot}>
        <polygon points="${X + 7},${py - 3.2} ${X + 7},${py + 3.2} ${X + 15},${py}" fill="${col}" stroke="#3a4250" stroke-width="0.9"/>
        <line x1="${X + 15}" y1="${py - 3.6}" x2="${X + 15}" y2="${py + 3.6}" stroke="#3a4250" stroke-width="1.4"/>
        <line x1="${X + 15}" y1="${py}" x2="${X + 24}" y2="${py}" stroke="#5a6474" stroke-width="1.2"/>
        <line x1="${X}" y1="${py}" x2="${X + 7}" y2="${py}" stroke="#5a6474" stroke-width="1.2"/>
        <g stroke="${on ? col : '#9aa4b2'}" stroke-width="0.9" fill="none" opacity="0.8">
          <path d="M${X + 6},${py - 4.4} L${X + 10},${py - 7.4}"/>
          <path d="M${X + 10},${py - 7.4} L${X + 10},${py - 5.2}"/>
          <path d="M${X + 11},${py - 4.4} L${X + 15},${py - 7.4}"/>
          <path d="M${X + 15},${py - 7.4} L${X + 15},${py - 5.2}"/>
        </g>
      </g>`;
      break;
    }
    case 'resistor_s': {
      const py = Y + g2p(part.def.pins[0].dy);
      body = `<g ${rot}>
        <line x1="${X}" y1="${py}" x2="${X + 6}" y2="${py}" stroke="#5a6474" stroke-width="1.4"/>
        <rect x="${X + 6}" y="${py - 4}" width="${W - 12}" height="8" fill="#f3e9d8" stroke="#8a7a5c"/>
        <line x1="${X + W - 6}" y1="${py}" x2="${X + W}" y2="${py}" stroke="#5a6474" stroke-width="1.4"/>
      </g>`;
      break;
    }
    case 'led': case 'diode': {
      const on = st?.on;
      const col = on ? (part.props?.color === 'green' ? '#00c853' : part.props?.color === 'blue' ? '#2979ff' : C.ledOn) : '#d7dbe2';
      /*
       * 关键：二极管的两个引脚在 def 里是 dy=1（第 2 行），
       * 但旧代码把符号画在 Y+18，与引脚行（Y+12）差 6px，
       * 造成"引脚不在元件身上"。这里统一以 pinGrid 的真实坐标为准。
       */
      const pinY = Y + g2p(def.pins[0].dy);
      body = `
        <g ${rot}>
          <line x1="${X}" y1="${pinY}" x2="${X + 14}" y2="${pinY}" stroke="#5a6474" stroke-width="1.6"/>
          <polygon points="${X + 14},${pinY - 8} ${X + 14},${pinY + 8} ${X + 28},${pinY}" fill="${col}" stroke="#3a4250" stroke-width="1.2"/>
          <line x1="${X + 28}" y1="${pinY - 8}" x2="${X + 28}" y2="${pinY + 8}" stroke="#3a4250" stroke-width="2"/>
          <line x1="${X + 28}" y1="${pinY}" x2="${X + 36}" y2="${pinY}" stroke="#5a6474" stroke-width="1.6"/>
          ${on ? `<circle cx="${X + 21}" cy="${pinY}" r="11" fill="${col}" opacity="0.18"/>` : ''}
          ${/*
            * 两只发射箭头是 LED 与普通二极管的唯一外观区别，必须常驻。
            * 以前只在点亮时画，熄灭状态就和 diode 一模一样，学生分不出来。
            */ ''}
          <g stroke="${on ? col : '#9aa4b2'}" stroke-width="1.3" fill="none" opacity="${on ? 0.95 : 0.75}">
            <path d="M${X + 8},${pinY - 12} L${X + 17},${pinY - 20}"/>
            <path d="M${X + 13},${pinY - 20} L${X + 17},${pinY - 20} L${X + 17},${pinY - 16}"/>
            <path d="M${X + 15},${pinY - 12} L${X + 24},${pinY - 20}"/>
            <path d="M${X + 20},${pinY - 20} L${X + 24},${pinY - 20} L${X + 24},${pinY - 16}"/>
          </g>
        </g>`;
      break;
    }
    case 'seg7': case 'seg7_ca': {
      body = renderSeg7Body(part, X, Y, [st?.segments || 0], st?.enabled ? [1] : [0], false);
      break;
    }
    case 'seg7x4': {
      body = renderSeg7Body(part, X, Y, st?.segments || [0, 0, 0, 0], st?.active || [0, 0, 0, 0], true);
      break;
    }
    case 'buzzer': case 'speaker': {
      const on = st?.effective;
      body = `
        <g ${rot}>
          <path d="M${X + 8},${Y + 12} L${X + 22},${Y + 12} L${X + 22},${Y + 34} L${X + 8},${Y + 34} Z" fill="${on ? '#ffd166' : '#e7eaf0'}" stroke="#3a4250" stroke-width="1.2"/>
          <path d="M${X + 22},${Y + 14} L${X + 38},${Y + 4} L${X + 38},${Y + 42} L${X + 22},${Y + 32} Z" fill="${on ? '#ffb703' : '#cfd6e0'}" stroke="#3a4250" stroke-width="1.2"/>
          ${on ? `<text x="${X + 8}" y="${Y + 50}" font-size="8" fill="#a06000">♪ ${st.freq || ''}Hz</text>` : ''}
        </g>`;
      break;
    }
    case 'key': {
      /* Proteus 风格按钮（button，不是 switch）：一条横杆 + 两端空心圆环触点 +
       * 横杆上方立一个空心矩形按钮帽。按下时帽下压贴合横杆（闭合），松开悬空（断开）。
       * 引脚 left/right dy=1（y=Y+12），引线落在圆环触点上。深红配色贴近 Proteus。 */
      const pressed = st?.pressed;
      const cy = Y + 12;                        // 引脚水平线（与 pinGrid dy=1 一致）
      const lx = X, rx = X + 48;                // 左右引脚点
      const a = X + 14, b = X + 34;             // 两空心触点圆心
      const capTop = pressed ? cy - 9 : cy - 11;  // 按钮帽顶；按下下移 2px 贴合横杆
      const stroke = '#a5272b';                 // Proteus 深红
      const fill = '#eef2f8';
      const label = part.props?.text || part.props?.name || 'K';  // 兼容旧图纸的 props.name
      const lp = rotatedPoint(part, X + 24, Y + 43);   // 文字锚在旋转后的按钮下方，始终水平
      body = `
        <g ${rot}>
          <line x1="${lx}" y1="${cy}" x2="${a}" y2="${cy}" stroke="${stroke}" stroke-width="2.2"/>
          <line x1="${a}" y1="${cy}" x2="${b}" y2="${cy}" stroke="${stroke}" stroke-width="2.6"/>
          <line x1="${b}" y1="${cy}" x2="${rx}" y2="${cy}" stroke="${stroke}" stroke-width="2.2"/>
          <circle cx="${a}" cy="${cy}" r="3.2" fill="${fill}" stroke="${stroke}" stroke-width="2"/>
          <circle cx="${b}" cy="${cy}" r="3.2" fill="${fill}" stroke="${stroke}" stroke-width="2"/>
          <rect x="${X + 18}" y="${capTop}" width="12" height="9" rx="0.8" fill="${fill}" stroke="${stroke}" stroke-width="2"/>
        </g>
        <text x="${lp.x}" y="${lp.y}" text-anchor="middle" font-size="7.5" fill="#5a6474">${esc(label)}</text>`;
      break;
    }
    case 'keypad4x4': {
      /*
       * 几何全部按 12px 网格对齐：
       *   按键 22×22，横向 24px 一列、纵向 24px 一行；
       *   引脚 dy=2/4/6/8（24/48/72/96px）正好落在每行中心。
       * R/C 的名字画在按键区**外侧**（左 4px / 右 4px），不再压到键帽上。
       */
      let cells = '';
      const keys = (part.props?.keys || '123A456B789C*0#D');
      const cx0 = X + 22, cy0 = Y + 12, pitch = 24, cell = 22;
      for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
        const i = r * 4 + c;
        const on = st?.pressed === i;
        cells += `<rect x="${cx0 + c * pitch}" y="${cy0 + r * pitch}" width="${cell}" height="${cell}" rx="4"
           fill="${on ? '#8ab4f8' : '#f2f4f8'}" stroke="#3a4250" stroke-width="1"/>
          <text x="${cx0 + c * pitch + cell / 2}" y="${cy0 + r * pitch + cell / 2 + 4}" text-anchor="middle"
           font-size="12" font-weight="600" fill="#26303c">${keys[i] || ''}</text>`;
      }
  let labels = '';
      for (let i = 0; i < 4; i++) {
        const cy = cy0 + i * pitch + cell / 2;
        labels += `<text x="${X + 4}" y="${cy + 3}" text-anchor="start" font-size="8" fill="#5a6474">R${i + 1}</text>`;
        labels += `<text x="${X + W - 4}" y="${cy + 3}" text-anchor="end" font-size="8" fill="#5a6474">C${i + 1}</text>`;
      }
      body = `<g ${rot}>
        <rect x="${X + 16}" y="${Y + 6}" width="${W - 32}" height="${H - 12}" rx="6" fill="#eef1f5" stroke="#3a4250"/>
        ${cells}${labels}
      </g>`;
      break;
    }
    case 'dipswitch': {
      // 6 个开关按 12px 一行，正好占满 h=7 的框；引脚 dy=1..6 与每行中心对齐
      let sw = '';
      for (let i = 0; i < 6; i++) {
        const on = (st?.value ?? 0) & (1 << i);
        const cy = Y + 12 * (i + 1);
        sw += `<rect x="${X + 14}" y="${cy - 5}" width="34" height="10" rx="3" fill="${on ? '#8ab4f8' : '#dfe4ea'}" stroke="#5a6474"/>
               <circle cx="${X + (on ? 42 : 20)}" cy="${cy}" r="4" fill="#3a4250"/>`;
      }
      body = `<g ${rot}>
        <rect x="${X + 6}" y="${Y + 4}" width="${W - 12}" height="${H - 8}" rx="4" fill="#eef1f5" stroke="#3a4250"/>
        ${sw}
      </g>`;
      break;
    }
    /*
     * N+101：电源符号的尾巴/三角中心必须与引脚端点和导线在同一直线上。
     * 引脚定义 dx=1 → 像素 x = X + g2p(1) = X + 12（GRID=12）。
     * 旧代码画在 X+18，比端点偏右 6px，导线接到端点后看上去"尾巴错位"。
     * 统一把中心改为 PX = X + g2p(引脚dx)，箭头/横线/文字随之对齐。
     */
    case 'vcc': {
      const PX = X + g2p(def.pins[0].dx);
      const lp = rotatedPoint(part, PX, Y - 12);
      body = `<g ${rot}><line x1="${PX}" y1="${Y + 4}" x2="${PX}" y2="${Y + 48}" stroke="#c0392b" stroke-width="2"/>
        <path d="M${PX - 12},${Y + 4} L${PX},${Y - 8} L${PX + 12},${Y + 4} Z" fill="none" stroke="#c0392b" stroke-width="1.8"/></g>
        <text x="${lp.x}" y="${lp.y}" text-anchor="middle" font-size="10" font-weight="700" fill="#c0392b">VCC</text>`;
      break;
    }
    case 'vcc12': {
      const PX = X + g2p(def.pins[0].dx);
      const lp = rotatedPoint(part, PX, Y - 12);
      body = `<g ${rot}><line x1="${PX}" y1="${Y + 4}" x2="${PX}" y2="${Y + 48}" stroke="#c0392b" stroke-width="2"/>
        <path d="M${PX - 12},${Y + 4} L${PX},${Y - 8} L${PX + 12},${Y + 4} Z" fill="none" stroke="#c0392b" stroke-width="1.8"/></g>
        <text x="${lp.x}" y="${lp.y}" text-anchor="middle" font-size="10" font-weight="700" fill="#c0392b">+12V</text>`;
      break;
    }
    case 'vee12': {
      const PX = X + g2p(def.pins[0].dx);
      const lp = rotatedPoint(part, PX, Y - 12);
      body = `<g ${rot}><line x1="${PX}" y1="${Y + 4}" x2="${PX}" y2="${Y + 48}" stroke="#185abd" stroke-width="2"/>
        <path d="M${PX - 12},${Y - 8} L${PX},${Y + 4} L${PX + 12},${Y - 8} Z" fill="none" stroke="#185abd" stroke-width="1.8"/></g>
        <text x="${lp.x}" y="${lp.y}" text-anchor="middle" font-size="10" font-weight="700" fill="#185abd">-12V</text>`;
      break;
    }
    case 'gnd': {
      const PX = X + g2p(def.pins[0].dx);
      body = `<g ${rot}><line x1="${PX}" y1="${Y}" x2="${PX}" y2="${Y + 34}" stroke="#34495e" stroke-width="2"/>
        <line x1="${PX - 12}" y1="${Y + 34}" x2="${PX + 12}" y2="${Y + 34}" stroke="#34495e" stroke-width="2"/>
        <line x1="${PX - 7}" y1="${Y + 40}" x2="${PX + 7}" y2="${Y + 40}" stroke="#34495e" stroke-width="2"/>
        <line x1="${PX - 3}" y1="${Y + 46}" x2="${PX + 3}" y2="${Y + 46}" stroke="#34495e" stroke-width="2"/></g>`;
      break;
    }
    case 'terminal': {
      /* 接线端子：紧凑小圆点 + 网络名。本体高 1 格，连续引脚（间距 1 格）可紧贴排列，
       * 导线水平等长不拐弯。符号随旋转，名称文字**始终水平正朝上**（与 Proteus 一致）。 */
      const name = part.props?.text || '?';
      const py = Y + g2p(def.pins[0].dy);   // 引脚 T 落在左上角 (0,0) → py = Y
      /* 符号跟着旋转：短引线 + 小圆点，整体压在 1 格内 */
      const symbol = `<g ${rot}>
        <line x1="${X}" y1="${py}" x2="${X + 7}" y2="${py}" stroke="#1a7f37" stroke-width="1.4"/>
        <circle cx="${X + 9}" cy="${py}" r="2.6" fill="#1a7f37" stroke="#0c5223" stroke-width="0.8"/>
      </g>`;
      /* 文字锚点用旋转后的小圆点位置，文字水平写在外侧 */
      const dot = rotatedPoint(part, X + 9, py);
      let tx = dot.x + 5, ty = dot.y + 2.6, anchor = 'start';
      if (part.rot === 180) { tx = dot.x - 5; anchor = 'end'; }
      else if (part.rot === 90 || part.rot === 270) { tx = dot.x + 5; ty = dot.y + 2.6; anchor = 'start'; }
      body = symbol + `<text x="${tx}" y="${ty}" text-anchor="${anchor}" font-size="7" font-weight="700"
        fill="#1a7f37" font-family="ui-monospace,Consolas,monospace">${esc(name)}</text>`;
      break;
    }
    case 'pot': {
      /*
       * 滑动变阻器：Multisim 风格——横向电阻体 + 斜向滑臂 + 百分比拖拽条。
       * 滑臂箭头随 pct 沿电阻体移动；底部灰轨道上的蓝色滑块同一位置。
       * 拖拽条元素带 data-pot / data-pot-role，交互在 view-circuit 里按
       * getBoundingClientRect 计算百分比（因此元件旋转后仍可正确拖拽）。
       * 文字水平不倒（沿用平台约定），符号随 rot。
       */
      const pct = Math.max(0, Math.min(100, Number(part.props?.pct ?? 50)));
      const ohmBase = String(part.props?.text || fmtOhmLocal(part.props?.ohm)).replace(/\s*\d+%\s*$/, '').trim();
      const ohmTxt = ohmBase + ' ' + pct + '%';
      const ry = Y + g2p(2);                       // 电阻体电气轴（引脚 1/2 的 dy=2）
      const bx0 = X + 10, bw = W - 20;             // 电阻体左右
      const armX = bx0 + bw * pct / 100;           // 滑臂接触点
      const wireTopY = Y;                          // 滑动端 W 引脚 (dy=0)
      const trackY = Y + H - 9;                    // 拖拽条中心
      const trackX0 = X + 8, trackW = W - 16;
      const knobX = trackX0 + trackW * pct / 100;
      body = `<g ${rot}>
        <line x1="${X}" y1="${ry}" x2="${bx0}" y2="${ry}" stroke="#5a6474" stroke-width="1.6"/>
        <rect x="${bx0}" y="${ry - 7}" width="${bw}" height="14" fill="#f3e9d8" stroke="#8a7a5c"/>
        ${[0,1,2].map(i => `<rect x="${bx0+5+i*(bw-14)/3}" y="${ry-7}" width="3.5" height="14" fill="#7a5c3a" opacity="0.5"/>`).join('')}
        <line x1="${bx0+bw}" y1="${ry}" x2="${X+W}" y2="${ry}" stroke="#5a6474" stroke-width="1.6"/>
        <line data-pot="${esc(part.id)}" data-pot-role="arm" x1="${armX}" y1="${wireTopY+6}" x2="${armX}" y2="${ry-9}" stroke="#b06000" stroke-width="1.6"/>
        <path data-pot="${esc(part.id)}" data-pot-role="arrow" d="M${armX-5},${ry-15} L${armX+5},${ry-15} L${armX},${ry-8} Z" fill="#b06000"/>
        <rect x="${trackX0}" y="${trackY-3}" width="${trackW}" height="6" rx="3" fill="#d7dce5" stroke="#9aa3b2" stroke-width="0.8" data-pot="${esc(part.id)}" data-pot-role="track" style="cursor:pointer"/>
        <rect x="${knobX-5}" y="${trackY-8}" width="10" height="16" rx="2" fill="#1a73e8" stroke="#0c4fa3" stroke-width="1" data-pot="${esc(part.id)}" data-pot-role="knob" style="cursor:ew-resize"/>
      </g>
      <text data-pot="${esc(part.id)}" data-pot-role="label" x="${X + W/2}" y="${Y - 4}" text-anchor="middle" font-size="8" font-weight="600" fill="#5a6474">${esc(ohmTxt)}</text>`;
      break;
    }
    case 'capvar': {
      /*
       * 可调电容：平行极板 + 斜向调节箭头 + 百分比拖拽条（交互与滑动变阻器一致）。
       * 箭头起点随 pct 沿轨道移动并始终指向极板，底部蓝滑块同步；
       * 交互元素带 data-var / data-var-role，view-circuit 用 CTM 逆变换换算百分比，
       * 因此元件旋转后仍可正确拖动。文字水平不倒，符号随 rot。
       */
      const pct = Math.max(0, Math.min(100, Number(part.props?.pct ?? 50)));
      const capBase = String(part.props?.text || fmtFaradLocal(part.props?.farad)).replace(/\s*\d+%\s*$/, '').trim();
      const capTxt = capBase + ' ' + pct + '%';
      const ry = Y + g2p(2);                       // 电气轴（引脚 1/2 的 dy=2）
      const cx = X + W / 2;                        // 极板中心
      const trackY = Y + H - 9;                    // 拖拽条中心
      const trackX0 = X + 8, trackW = W - 16;
      const armX = trackX0 + trackW * pct / 100;
      const knobX = armX;
      const arrowPath = `M${armX + 10},${ry - 24} L${cx + 4},${ry - 10} M${cx + 4},${ry - 10} l6,-2 l-2,6 z`;
      body = `<g ${rot}>
        <line x1="${X}" y1="${ry}" x2="${cx - 4}" y2="${ry}" stroke="#5a6474" stroke-width="1.6"/>
        <line x1="${cx - 4}" y1="${ry - 12}" x2="${cx - 4}" y2="${ry + 12}" stroke="#3a4250" stroke-width="2.6"/>
        <line x1="${cx + 4}" y1="${ry - 12}" x2="${cx + 4}" y2="${ry + 12}" stroke="#3a4250" stroke-width="2.6"/>
        <line x1="${cx + 4}" y1="${ry}" x2="${X + W}" y2="${ry}" stroke="#5a6474" stroke-width="1.6"/>
        <path data-var="${esc(part.id)}" data-var-role="arrow" d="${arrowPath}" fill="#b06000" stroke="#b06000" stroke-width="1.6" stroke-linejoin="round"/>
        <rect x="${trackX0}" y="${trackY-3}" width="${trackW}" height="6" rx="3" fill="#d7dce5" stroke="#9aa3b2" stroke-width="0.8" data-var="${esc(part.id)}" data-var-role="track" style="cursor:pointer"/>
        <rect x="${knobX-5}" y="${trackY-8}" width="10" height="16" rx="2" fill="#1a73e8" stroke="#0c4fa3" stroke-width="1" data-var="${esc(part.id)}" data-var-role="knob" style="cursor:ew-resize"/>
      </g>
      <text data-var="${esc(part.id)}" data-var-role="label" x="${X + W/2}" y="${Y - 4}" text-anchor="middle" font-size="8" font-weight="600" fill="#5a6474">${esc(capTxt)}</text>`;
      break;
    }
    case 'resistor': case 'resistor_net': case 'inductor': case 'crystal':
    case 'capacitor': case 'capacitor_pol': {
      /*
       * 符号跟着旋转，但标注文字保持水平（与 Proteus 一致）。
       * 以前这两件事都塞在 renderPassive 里、且没有套旋转变换，
       * 于是"转了之后符号不动、引脚却动了"。
       */
      // 标注锚定在"两个引脚连成的轴"上：横放时在下方，竖放时在右侧
      const a = part.pinGrid(0), b = part.pinGrid(1);
      const ax = g2p(a.x), ay = g2p(a.y), bx2 = g2p(b.x), by2 = g2p(b.y);
      const horiz = Math.abs(ay - by2) < 1;
      /* 命名口径：只显示"数值+单位"（如 1kΩ），不再带 ×数量。
       * 旧图纸 text 里若残留 '1k×8'，去掉 ×N 部分保持兼容。 */
      let text = String(part.props?.text || '').replace(/\s*[×xX]\s*\d+\s*$/, '').trim();
      if (!text && part.props?.ohm != null) text = fmtOhmLocal(part.props.ohm);
      let lx, ly, anchor;
      /*
       * 标注一律按"元件包围盒"定位，不能按引脚轴：
       * 横放时写在盒下方（以前写 y+22，而盒子本身就有 24px 高，正好压进符号里），
       * 竖放时写在盒右侧，右侧被别的元件占了就换到左侧。
       */
      const bx0 = g2p(part.x), by0 = g2p(part.y);
      const bw = g2p(part.w), bh = g2p(part.h);
      if (part.type === 'resistor_net') {
        /* 排阻（竖直）标注写在器件图形正中间，与 screenshot 的平台口径一致。 */
        lx = bx0 + bw / 2; ly = by0 + bh / 2 + 3; anchor = 'middle';
      } else if (horiz) {
        lx = bx0 + bw / 2; ly = by0 + bh + 9; anchor = 'middle';
      } else {
        ly = by0 + bh / 2 + 3;
        const w = Math.max(12, text.length * 6.2);
        const boxAt = (x, anc) => ({ x: anc === 'end' ? x - w : x, y: ly - 8, w, h: 10 });
        const clash = (box) => {
          if (!sch) return false;
          for (const q of sch.parts) {
            if (q.id === part.id) continue;
            const bb = q.bbox();
            const px = g2p(bb.x), py = g2p(bb.y), pw = g2p(bb.w), ph = g2p(bb.h);
            if (box.x < px + pw && px < box.x + box.w && box.y < py + ph && py < box.y + box.h) return true;
          }
          return false;
        };
        if (clash(boxAt(bx0 + bw + 8, 'start'))) { lx = bx0 - 8; anchor = 'end'; }
        else { lx = bx0 + bw + 8; anchor = 'start'; }
      }
      body = `<g ${rot}>${renderPassive(part, X, Y, W, H)}</g>`
        + `<text x="${lx}" y="${ly}" text-anchor="${anchor}" font-size="8" font-weight="700" fill="#5a6474">${esc(text)}</text>`;
      break;
    }
    case 'lcd1602': case 'lcd12864': {
      const rows = Number(part.props?.rows) || (part.type === 'lcd12864' ? 4 : 2);
      const lines = st?.ctrl ? st.ctrl.getText() : Array.from({ length: rows }, () => '');
      const on = st?.ctrl?.displayOn !== false;
      /*
       * 引脚名必须画在符号上：学生全靠"哪根线接 D4"来判断程序里 4 位总线写得对不对。
       * 名字贴在体内对应的一侧（左列贴左边缘、顶边贴顶、底边贴底），
       * 屏幕窗口整体内缩，给左列名字留出 26px 的边距。
       */
      /*
       * 显示区高度按实际行数排（每行约 21px + 上下各约 8px）并在器件内垂直居中：
       * LCD1602=2 行（56px）、LCD12864=4 行（约 100px）。
       * 不再固定撑满 H（那会让 1602 看着像能放 4 行的 2004）。
       */
      const lineH = 21;
      const scrH = rows * lineH + 14;
      const scr = { x: X + 26, y: Y + (H - scrH) / 2, w: W - 38, h: scrH };
      let names = '';
      for (const pd of def.pins) {
        const px = X + g2p(pd.dx), py = Y + g2p(pd.dy);
        if (pd.side === 'left') names += `<text x="${X + 6}" y="${py + 2.8}" font-size="7.5" fill="#d8f0e0" font-family="ui-monospace,Consolas,monospace">${esc(pd.name)}</text>`;
        else if (pd.side === 'top') names += `<text x="${px}" y="${Y + 13}" text-anchor="middle" font-size="7.5" fill="#d8f0e0" font-family="ui-monospace,Consolas,monospace">${esc(pd.name)}</text>`;
        else names += `<text x="${px}" y="${Y + H - 5}" text-anchor="middle" font-size="7.5" fill="#d8f0e0" font-family="ui-monospace,Consolas,monospace">${esc(pd.name)}</text>`;
      }
      body = `
        <rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="4" fill="#0f5132" stroke="#1a3a2a" stroke-width="2"/>
        <rect x="${scr.x}" y="${scr.y}" width="${scr.w}" height="${scr.h}" rx="2" fill="${on ? '#9fdb8a' : '#3d6b50'}" stroke="#0a3a24"/>
        ${Array.from({ length: rows }, (_, r) => {
        const txt = (lines[r] || '').padEnd(16, ' ').slice(0, 16);
        return `<text x="${scr.x + 6}" y="${scr.y + 20 + r * lineH}" font-size="12" font-weight="400" fill="#0b2e1c"
              font-family="ui-monospace,Consolas,monospace" letter-spacing="0.4">${esc(txt)}</text>`;
      }).join('')}
        ${names}`;
      break;
    }
    case 'matrix8x8': {
      /*
       * 点阵画法：左边 8×8 圆点阵列，右边一列引脚名。
       * 亮点来自两个状态：
       *   st.now —— 这一瞬间被扫描到的点（教学看"只有一行在亮"）
       *   st.on  —— 含视觉暂留的画面（学生实际看到的）
       * 这里画 st.on，否则整块屏只有一行亮着，看着像坏了。
       */
      const on = st?.on || null;
      const cell = Math.min(W - 34, H - 16) / 8;
      const ox = X + 8, oy = Y + (H - cell * 8) / 2;
      let dots = '';
      for (let r = 0; r < 8; r++) {
        for (let c = 0; c < 8; c++) {
          const lit = on ? on[r * 8 + c] : 0;
          const cx = ox + (c + 0.5) * cell, cy = oy + (r + 0.5) * cell;
          dots += lit
            ? `<circle cx="${cx}" cy="${cy}" r="${cell * 0.34}" fill="#ff453a"/>
               <circle cx="${cx}" cy="${cy}" r="${cell * 0.34 + 2}" fill="#ff453a" opacity="0.22"/>`
            : `<circle cx="${cx}" cy="${cy}" r="${cell * 0.26}" fill="#39404a"/>`;
        }
      }
      let names = '';
      for (const pd of def.pins) {
        const py = Y + g2p(pd.dy);
        const col = pd.name[0] === 'C' ? '#9ad0ff' : '#ffc48a';
        names += `<text x="${X + W - 5}" y="${py + 2.7}" text-anchor="end" font-size="7.4"
          fill="${col}" font-family="ui-monospace,Consolas,monospace">${esc(pd.name)}</text>`;
      }
      body = `<g>
        <rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="4" fill="#20262e" stroke="#0d1116" stroke-width="1.5"/>
        <rect x="${ox - 4}" y="${oy - 4}" width="${cell * 8 + 8}" height="${cell * 8 + 8}" rx="3" fill="#12171d" stroke="#2b333d"/>
        ${dots}${names}</g>`;
      break;
    }
    case 'dac0832': {
      /* DAC0832 —— 严格按 DIP-20 数据手册脚位画（与教材参考图一致）：
         左列自上而下 1(CS) 2(WR1) 3(GND) 4(DI3) 5(DI2) 6(DI1) 7(DI0) 8(VREF) 9(Rfb) 10(GND)；
         右列自上而下 20(VCC) 19(ILE) 18(WR2) 17(XFER) 16(DI4) 15(DI5) 14(DI6) 13(DI7) 12(IOUT2) 11(IOUT1)。
         三段式水平布局，互不重叠：
           序号  |  引脚点+引线  |  引脚名
         · 序号在引脚点【外侧】(左 X-4 / 右 X+W+4)，引线不会穿过数字；
         · 引线只在本侧边缘画 10px，不横穿芯片；
         · 引脚名在【框内】(左 X+13 / 右 X+W-13)；
         · 框顶上移 8px 包住第一脚(dy=0)的文字，避免 CS/VCC 冒出框外。 */
      const FRAME_TOP = Y - 8;              // 框顶上移，首脚文字落在框内
      const chipH = g2p(def.h) + 8;          // 底边不变，仅把顶部多算 8px
      let dpins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        /* y 必须与 pinDots()/pinGrid() 完全一致，接线点才与序号/名字同一行。 */
        const py = Y + g2p(pd.dy);
        const left = pd.side === 'left';
        const edgeX = left ? X + 10 : X + W - 10;   // 引线内端
        const col = pd.kind === 'pwr' ? '#ffb4a8'
          : pd.kind === 'gnd' ? '#a8c6ff'
            : pd.name.startsWith('DI') ? '#b7ecc4'
              : (pd.name === 'IOUT1' || pd.name === 'IOUT2') ? '#ffe08a' : '#ffd9a8';
        /* 引脚名在框内，紧贴引线内端；低有效脚(CS/WR1/WR2/XFER)名称上方画横线。 */
        const nameX = left ? X + 13 : X + W - 13;
        const nameY = py + 2.8;
        const nameW = pd.name.length * 4.4;
        const bar = pd.alt === 'activeLow'
          ? `<line x1="${left ? nameX : nameX - nameW}" y1="${nameY - 7.5}" x2="${left ? nameX + nameW : nameX}" y2="${nameY - 7.5}" stroke="${col}" stroke-width="0.9"/>`
          : '';
        /* 序号在引脚点外侧，与引线同一基线，引线不会压住数字。 */
        const numX = left ? X - 4 : X + W + 4;
        const lineX1 = left ? X : X + W;
        // 接线圆点交给通用 pinDots() 统一画（全平台一致的白色引脚点），这里不再画第二套
        dpins += `<line x1="${lineX1}" y1="${py}" x2="${edgeX}" y2="${py}" stroke="#8a94a6" stroke-width="1"/>`
          + `<text x="${nameX}" y="${nameY}" text-anchor="${left ? 'start' : 'end'}"
               font-size="7.4" font-weight="600" fill="${col}" font-family="ui-monospace,Consolas,monospace">${pd.name}</text>`
          + bar
          + `<text x="${numX}" y="${py + 2.8}" text-anchor="${left ? 'end' : 'start'}"
               font-size="7" fill="#9aa4b2" font-family="ui-monospace,monospace">${pd.num}</text>`;
      }
      body = `<g ${rot}>
        <rect x="${X}" y="${FRAME_TOP}" width="${W}" height="${chipH}" rx="3" fill="#2b3038" stroke="#11151a" stroke-width="1.5"/>
        <rect x="${X + 10}" y="${FRAME_TOP - 8}" width="${W - 20}" height="8" rx="4" fill="#3d4652" stroke="#11151a"/>
        <circle cx="${X + W - 12}" cy="${FRAME_TOP - 4}" r="2.4" fill="#8a94a6"/>
        <text x="${X + W / 2}" y="${FRAME_TOP + chipH - 16}" text-anchor="middle" font-size="9.5" font-weight="700"
              fill="#e6e9ef" font-family="ui-monospace,monospace">DAC0832</text>
        <text x="${X + W / 2}" y="${FRAME_TOP + chipH - 5}" text-anchor="middle" font-size="7" fill="#7a8797">8位乘法型 D/A</text>
        ${dpins}</g>`;
      break;
    }
    case 'opamp741': {
      /* UA741 —— 标准运放符号：2(IN−)/3(IN+) 左侧、6(OUT) 右顶点、7(V+)/5(OB)/1(OA) 顶部
         （名字在圆点正上方、间距拉开）、4(V−) 底部；脚号一律在引脚线旁，互不遮挡；8 空脚不画。 */
      const opDot = (cx, cy) => `<circle cx="${cx}" cy="${cy}" r="3.2" fill="#ffffff" stroke="#5a6472" stroke-width="1.3"/>`;
      const opCol = { 'V+': '#c0392b', 'V-': '#c0392b', 'OUT': '#1a7f37' };
      const opName = (n) => n.replace('-', '\u2212');
      let opins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        const col = opCol[pd.name] || '#3a4250';
        const label = opName(pd.name);
        if (pd.side === 'left') {
          const y = Y + g2p(pd.dy);
          opins += opDot(X - 6, y)
            + `<line x1="${X - 3}" y1="${y}" x2="${X + 30}" y2="${y}" stroke="#5a6472" stroke-width="1.3"/>`
            + `<text x="${X - 11}" y="${y + 3}" text-anchor="end" font-size="8.5" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`
            + `<text x="${X + 26}" y="${y - 4}" text-anchor="end" font-size="8" font-weight="650" fill="${col}" font-family="ui-monospace,Consolas,monospace">${label}</text>`;
        } else if (pd.side === 'right') {
          const y = Y + g2p(pd.dy);
          opins += opDot(X + W + 6, y)
            + `<line x1="${X + 74}" y1="${y}" x2="${X + W + 3}" y2="${y}" stroke="#5a6472" stroke-width="1.3"/>`
            + `<text x="${X + W + 11}" y="${y + 3}" font-size="8.5" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`
            + `<text x="${X + 78}" y="${y - 5}" text-anchor="start" font-size="8" font-weight="650" fill="${col}" font-family="ui-monospace,Consolas,monospace">${label}</text>`;
        } else if (pd.side === 'top') {
          const x = X + g2p(pd.dx);
          /* 上斜边在 x∈[X+30,X+74] 从 Y+14 走到 Y+36。竖线终点钳到 Y+33，
             绝不越过 OUT 线（Y+36），否则序号会被画到输出脚旁边像"飘走"。 */
          const slantY = Math.min(Y + 14 + (x - (X + 30)) * 0.5, Y + 33);
          opins += opDot(x, Y - 6)
            + `<line x1="${x}" y1="${Y - 3}" x2="${x}" y2="${Math.round(slantY)}" stroke="#5a6472" stroke-width="1.3"/>`
            + `<text x="${x}" y="${Y - 11}" text-anchor="middle" font-size="8" font-weight="650" fill="${col}" font-family="ui-monospace,Consolas,monospace">${label}</text>`
            + `<text x="${x + 5}" y="${Y + 1}" text-anchor="start" font-size="7.5" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`;
        } else {
          const x = X + g2p(pd.dx);
          const slantY = Y + 58 - (x - (X + 30)) * 0.5;
          opins += opDot(x, Y + H + 6)
            + `<line x1="${x}" y1="${Y + H + 3}" x2="${x}" y2="${Math.round(slantY)}" stroke="#5a6472" stroke-width="1.3"/>`
            + `<text x="${x + 6}" y="${Y + H + 12}" text-anchor="start" font-size="8.5" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`
            + `<text x="${x + 6}" y="${Y + H + 23}" text-anchor="start" font-size="8" font-weight="650" fill="${col}" font-family="ui-monospace,Consolas,monospace">${label}</text>`;
        }
      }
      body = `<g ${rot}>
        <path d="M${X + 30},${Y + 14} L${X + 30},${Y + 58} L${X + 74},${Y + 36} Z" fill="#f3f7ff" stroke="#3a4250" stroke-width="1.6"/>
        <text x="${X + 37}" y="${Y + 27}" font-size="12" font-weight="700" fill="#3a4250">+</text>
        <text x="${X + 37}" y="${Y + 50}" font-size="12" font-weight="700" fill="#3a4250">−</text>
        <text x="${X + 52}" y="${Y + 64}" text-anchor="middle" font-size="8" fill="#5a6472">UA741</text>
        ${opins}</g>`;
      break;
    }
    case 'oscillo': {
      /* 示波器：仪器外观（机身 + 屏幕波形 + 4 通道 + 地），双击打开浮动窗口 */
      let opins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        const px = X + g2p(pd.dx), py = Y + g2p(pd.dy);
        const left = pd.side === 'left';
        const col = pd.kind === 'gnd' ? '#a8c6ff' : (pd.name === 'CHA' ? '#4ad6a8' : pd.name === 'CHB' ? '#f6c245' : pd.name === 'CHC' ? '#7fb0ff' : pd.name === 'CHD' ? '#ff7ab2' : '#ffd9a8');
        opins += `<line x1="${px}" y1="${py}" x2="${px + (left ? 7 : -7)}" y2="${py}" stroke="#8a94a6" stroke-width="1"/>`
          + `<text x="${px + (left ? 9 : -9)}" y="${py + 2.6}" text-anchor="${left ? 'start' : 'end'}" font-size="7.4" font-weight="600" fill="${col}" font-family="ui-monospace,Consolas,monospace">${pd.name}</text>`
          + `<text x="${px + (left ? -2.5 : 2.5)}" y="${py - 3}" text-anchor="${left ? 'end' : 'start'}" font-size="7" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`;
      }
      body = `<g ${rot}>
        <rect x="${X + 4}" y="${Y + 4}" width="${W - 8}" height="${H - 8}" rx="4" fill="#2b3038" stroke="#11151a" stroke-width="1.5"/>
        <rect x="${X + g2p(2)}" y="${Y + g2p(2)}" width="${g2p(10)}" height="${g2p(7)}" rx="2" fill="#0c1424" stroke="#3d4652"/>
        <path d="M${X + g2p(3)},${Y + g2p(5.5)} l${g2p(1)},${-g2p(2)} l${g2p(1)},${g2p(3)} l${g2p(1)},${-g2p(2.5)} l${g2p(1)},${g2p(2)} l${g2p(1)},${-g2p(1.5)} l${g2p(1)},${g2p(1)} l${g2p(1)},${g2p(0.5)}" stroke="#4ad6a8" stroke-width="1.2" fill="none"/>
        <text x="${X + W / 2}" y="${Y + H - 12}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#e6e9ef">示波器</text>
        <text x="${X + W / 2}" y="${Y + H - 3}" text-anchor="middle" font-size="6.5" fill="#7a8797">双击打开窗口</text>
        ${opins}</g>`;
      break;
    }
    case 'zener': {
      body = `<g ${rot}>
        <line x1="${X + 8}" y1="${Y + 12}" x2="${X + 10}" y2="${Y + 12}" stroke="#8a94a6" stroke-width="1"/>
        <line x1="${X + 26}" y1="${Y + 12}" x2="${X + 28}" y2="${Y + 12}" stroke="#8a94a6" stroke-width="1"/>
        <path d="M${X + 10},${Y + 4} L${X + 10},${Y + 20} L${X + 22},${Y + 12} Z" fill="#fff" stroke="#3a4250" stroke-width="1.3"/>
        <line x1="${X + 22}" y1="${Y + 4}" x2="${X + 22}" y2="${Y + 20}" stroke="#3a4250" stroke-width="1.6"/>
        <path d="M${X + 22},${Y + 4} L${X + 26},${Y + 4} M${X + 22},${Y + 20} L${X + 18},${Y + 20}" stroke="#3a4250" stroke-width="1.6"/>
        <text x="${X + 6}" y="${Y + 14.6}" text-anchor="end" font-size="7.4" font-weight="600" fill="#ffd9a8"
              font-family="ui-monospace,Consolas,monospace">A</text>
        <text x="${X + 30}" y="${Y + 14.6}" font-size="7.4" font-weight="600" fill="#ffd9a8"
              font-family="ui-monospace,Consolas,monospace">K</text>
        <text x="${X + 4}" y="${Y + 4}" text-anchor="end" font-size="7" fill="#111111" font-family="ui-monospace,monospace">1</text>
        <text x="${X + 32}" y="${Y + 4}" font-size="7" fill="#111111" font-family="ui-monospace,monospace">2</text>
        <text x="${X + 18}" y="${Y + 30}" text-anchor="middle" font-size="8" fill="#7a8797">${part.props?.text || '稳压'}</text>
      </g>`;
      break;
    }
    case 'scopech': {
      body = `<g ${rot}>
        <circle cx="${X + 12}" cy="${Y + 12}" r="5" fill="#185abd" stroke="#0f4a94" stroke-width="1.2"/>
        <line x1="${X + 17}" y1="${Y + 12}" x2="${X + 33}" y2="${Y + 12}" stroke="#185abd" stroke-width="1.6"/>
        <text x="${X + 4}" y="${Y + 4}" text-anchor="end" font-size="7" fill="#111111" font-family="ui-monospace,monospace">1</text>
        <text x="${X + 7}" y="${Y + 14.6}" text-anchor="end" font-size="7.4" font-weight="600" fill="#ffd9a8"
              font-family="ui-monospace,Consolas,monospace">IN</text>
        <text x="${X + 12}" y="${Y + 30}" text-anchor="middle" font-size="9" fill="#185abd">CH${(part.props?.ch ?? 0) + 1}</text>
      </g>`;
      break;
    }
    case 'hc595': {
      /*
       * 74HC595 —— 按 DIP-16 实物画（和教材/数据手册上的芯片图一致）：
       *   左列 1..8（QB..QH、GND），右列 16..9（VCC、QA、串行输入与时钟）。
       * 三行信息：物理脚号（体外灰色小字）、引脚名（体内加粗）、功能名（体内浅色）。
       * 学生对照面包板看脚号，理解电路看功能名。
       */
      let pins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        const px = X + g2p(pd.dx), py = Y + g2p(pd.dy);
        const left = pd.side === 'left';
        const col = pd.kind === 'pwr' ? '#ffb4a8'
          : pd.kind === 'gnd' ? '#a8c6ff'
            : pd.kind === 'o' ? '#b7ecc4' : '#ffd9a8';
        pins += `<line x1="${px}" y1="${py}" x2="${px + (left ? 7 : -7)}" y2="${py}" stroke="#8a94a6" stroke-width="1"/>`
          // 体内：引脚名 + 功能名（名字短，功能名跟在后面）
          + `<text x="${px + (left ? 9 : -9)}" y="${py + 2.6}" text-anchor="${left ? 'start' : 'end'}"
               font-size="7.4" font-weight="600" fill="${col}" font-family="ui-monospace,Consolas,monospace">${pd.name}</text>`
          + (pd.alt ? `<text x="${px + (left ? 9 + pd.name.length * 4.6 + 3 : -9 - pd.name.length * 4.6 - 3)}" y="${py + 2.4}"
               text-anchor="${left ? 'start' : 'end'}" font-size="5.8" fill="#8f9aa8"
               font-family="system-ui,sans-serif">${esc(pd.alt)}</text>` : '')
          // 体外：物理脚号
          + `<text x="${px + (left ? -2.5 : 2.5)}" y="${py - 3}" text-anchor="${left ? 'end' : 'start'}"
               font-size="7" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`;
      }
      const val = st ? (st.out & 0xFF) : 0;
      // 型号与实时输出值放在底部留白区（引脚只占 y=0..7 行）
      const baseY = Y + g2p(8) + 6;
      body = `<g ${rot}>
        <rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="3" fill="#2b3038" stroke="#11151a" stroke-width="1.5"/>
        <rect x="${X + 10}" y="${Y - 10}" width="${W - 20}" height="12" rx="6" fill="#3d4652" stroke="#11151a"/>
        <circle cx="${X + W - 12}" cy="${Y - 4}" r="2.4" fill="#8a94a6"/>
        <text x="${X + W / 2}" y="${baseY + 8}" text-anchor="middle" font-size="9.5" font-weight="700"
              fill="#e6e9ef" font-family="ui-monospace,monospace">74HC595</text>
        <text x="${X + W / 2}" y="${baseY + 21}" text-anchor="middle" font-size="8" font-weight="700"
              fill="#7fb0ff" font-family="ui-monospace,monospace">输出 0x${val.toString(16).toUpperCase().padStart(2, '0')}</text>
        ${pins}</g>`;
      break;
    }
    case 'at24c02': case 'oled12864': case 'ds1302': {
      /*
       * 这三个原来画成一个白底方框 + 一行型号，看起来像"备注框"而不是芯片。
       * 改成和单片机 / 74HC595 一致的 DIP 风格：深色竖直矩形、顶部缺口、
       * 左侧引脚名贴内边缘、引脚编号在体外，底部写型号。
       */
      const isOled = part.type === 'oled12864';
      let pins = '';
      for (let i = 0; i < def.pins.length; i++) {
        const pd = def.pins[i];
        const px = X + g2p(pd.dx), py = Y + g2p(pd.dy);
        const left = pd.side === 'left' || pd.dx === 0;
        const col = pd.kind === 'pwr' ? '#ffb4a8'
          : pd.kind === 'gnd' ? '#a8c6ff'
            : pd.kind === 'io' ? '#b7ecc4' : '#ffd9a8';
        pins += `<line x1="${px}" y1="${py}" x2="${px + (left ? 7 : -7)}" y2="${py}" stroke="#8a94a6" stroke-width="1"/>`
          + `<text x="${px + (left ? 9 : -9)}" y="${py + 2.4}" text-anchor="${left ? 'start' : 'end'}"
               font-size="6.8" font-weight="600" fill="${col}" font-family="ui-monospace,Consolas,monospace">${esc(pd.name)}</text>`
          + `<text x="${px + (left ? -2.5 : 2.5)}" y="${py - 3}" text-anchor="${left ? 'end' : 'start'}"
               font-size="7" fill="#111111" font-family="ui-monospace,monospace">${pd.num}</text>`;
      }
      // 机身只有 84px 宽，型号去掉后缀只留器件名（AT24C02 / DS1302）
      const model = def.label.replace(/\s*\(.*/, '').replace(/\s*(实时时钟|EEPROM)$/, '').trim();
      const baseY = Y + g2p(def.h) - 12;
      const screen = isOled
        ? `<rect x="${X + 12}" y="${Y + 22}" width="${W - 24}" height="${H - 52}" rx="2" fill="#0b1220" stroke="#11151a"/>
           <text x="${X + W / 2}" y="${Y + 22 + (H - 52) / 2 + 4}" text-anchor="middle" font-size="7.4"
                 fill="#5fb4ff" font-family="ui-monospace,monospace">OLED 128×64</text>`
        : `<circle cx="${X + W / 2}" cy="${Y + 26}" r="2.8" fill="#4a525e"/>`;
      body = `<g ${rot}>
        <rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="3" fill="#2b3038" stroke="#11151a" stroke-width="1.5"/>
        <rect x="${X + 10}" y="${Y - 10}" width="${W - 20}" height="12" rx="6" fill="#3d4652" stroke="#11151a"/>
        ${screen}
        <text x="${X + W / 2}" y="${baseY + 9}" text-anchor="middle" font-size="8" font-weight="700"
              fill="#e6e9ef" font-family="ui-monospace,monospace">${esc(model)}</text>
        ${st?.i2c ? `<text x="${X + W / 2}" y="${baseY + 22}" text-anchor="middle" font-size="7.4"
              fill="#7fb0ff" font-family="ui-monospace,monospace">I2C ${(st.i2c.bytes || []).length ? '0x' + (st.i2c.bytes[0] || 0).toString(16) : '空闲'}</text>` : ''}
        ${pins}</g>`;
      break;
    }
    case 'npn': case 'pnp': {
      const on = st?.on;
      /*
       * 引脚定义在包围盒上：B=(0,2格) 左中、C/E=(5,0)/(5,4格) 右上与右下。
       * 旧画法把符号画在盒子正中、引线只到 X+44，与真正的引脚位置差 16px，
       * 于是圆点"飘"在符号外面。这里让引线一路画到引脚坐标上。
       */
      const cy = Y + g2p(2);              // B 引脚所在行（dy=2 格）
      const bx = X + 26;                  // 基极竖条
      const isNpn = part.type === 'npn';
      /*
       * 引脚坐标必须取自 def.pins（dx/dy 以格为单位），不能用包围盒的 W/H 推：
       * npn 的 E 在 dy=4 格 = 48px，而 H=60px，差 12px —— 之前就是这样漏接的。
       * 这里用未旋转的局部坐标（外层 <g rot> 负责旋转），与 pinGrid 的旋转互不干扰。
       */
      const gOf = (name) => part.def.pins.find(x => x.name === name) || { dx: 5, dy: 0 };
      const gC = gOf('C'), gE = gOf('E');
      const pinC = { x: X + g2p(gC.dx), y: Y + g2p(gC.dy) };
      const pinE = { x: X + g2p(gE.dx), y: Y + g2p(gE.dy) };
      const cStart = { x: bx, y: cy - 8 };
      const eStart = { x: bx, y: cy + 8 };

      // 箭头：沿引线方向 62% 处，reverse 用于 PNP（指向基极）
      const arrowAt = (s0, e0, reverse) => {
        const dx = e0.x - s0.x, dy = e0.y - s0.y;
        const L = Math.hypot(dx, dy) || 1;
        const ux = (reverse ? -dx : dx) / L, uy = (reverse ? -dy : dy) / L;
        const px = s0.x + dx * 0.62, py = s0.y + dy * 0.62;
        const nx = -uy, ny = ux, size = 5.5, half = 3.4;
        return `<polygon points="${px + ux * size},${py + uy * size} `
          + `${px - ux * 2 + nx * half},${py - uy * 2 + ny * half} `
          + `${px - ux * 2 - nx * half},${py - uy * 2 - ny * half}" fill="#3a4250"/>`;
      };

      body = `<g ${rot}>
        <circle cx="${X + 30}" cy="${cy}" r="20" fill="${on ? '#dff0ff' : '#f5f7fa'}" stroke="#3a4250" stroke-width="1.3"/>
        <line x1="${X}" y1="${cy}" x2="${bx}" y2="${cy}" stroke="#3a4250" stroke-width="1.6"/>
        <line x1="${bx}" y1="${cy - 12}" x2="${bx}" y2="${cy + 12}" stroke="#3a4250" stroke-width="2.4"/>
        <line x1="${cStart.x}" y1="${cStart.y}" x2="${pinC.x}" y2="${pinC.y}" stroke="#3a4250" stroke-width="1.6"/>
        <line x1="${eStart.x}" y1="${eStart.y}" x2="${pinE.x}" y2="${pinE.y}" stroke="#3a4250" stroke-width="1.6"/>
        ${arrowAt(eStart, pinE, !isNpn)}
        <text x="${X + 4}" y="${cy - 7}" font-size="7" fill="#5a6474">B</text>
        <text x="${pinC.x - 11}" y="${pinC.y <= Y + 6 ? pinC.y + 12 : pinC.y - 5}" font-size="7" fill="#5a6474">C</text>
        <text x="${pinE.x - 11}" y="${pinE.y <= Y + 6 ? pinE.y + 12 : pinE.y - 5}" font-size="7" fill="#5a6474">E</text></g>`;
      break;
    }
    case 'probe': {
      const v = st?.value;
      body = `<g>
        <rect x="${X + 14}" y="${Y + 4}" width="44" height="26" rx="4" fill="${v ? '#e8f5e9' : '#eceff1'}" stroke="#3a4250"/>
        <text x="${X + 36}" y="${Y + 22}" text-anchor="middle" font-size="13" font-weight="700"
              fill="${v ? '#1a7f37' : '#5a6474'}">${v ? '1' : '0'}</text>
        <text x="${X + 36}" y="${Y + 44}" text-anchor="middle" font-size="7.5" fill="#5a6474">${esc(part.props?.label || 'CH')}</text></g>`;
      break;
    }
    case 'uart_term': {
      body = `<g>
        <rect x="${X + 6}" y="${Y + 6}" width="${W - 12}" height="${H - 12}" rx="4" fill="#101820" stroke="#2b3038"/>
        <text x="${X + 12}" y="${Y + 22}" font-size="8" fill="#7ee787">TXD→RXD  GND</text>
        <text x="${X + 12}" y="${Y + 38}" font-size="8" fill="#7ee787">${part.props?.baud || 9600} 8N1</text></g>`;
      break;
    }
    default: {
      body = `<rect x="${X}" y="${Y}" width="${W}" height="${H}" rx="4" fill="${C.body}" stroke="${C.bodyStroke}" stroke-width="1.2"/>
              <text x="${X + W / 2}" y="${Y + H / 2}" text-anchor="middle" font-size="9" fill="#26303c">${def.label}</text>`;
    }
  }
  /*
   * 命中区：默认就是包围盒，但电源符号的箭头与文字画在包围盒**上方**，
   * 点"VCC"三个字时若只认包围盒，事件会漏到画布上 → 表现为"点 VCC 却在拖整张图"。
   * 这里按符号类型把热区撑到真正的可见范围。
   */
  const hb = hitBox(part, X, Y, W, H);
  // 选中态：虚线描边 + 淡蓝底 + 一层浅阴影，与未选中一眼可分
  const selected = sch?.sel?.has(part.id);
  /*
   * 选中态：外扩 4px 的蓝色虚线框 + 柔光。
   * 必须画在元件**之后**（盖在上面）：单片机、数码管这类深色填充的符号，
   * 画在底下的高亮只露出 3px 边，几乎看不出来 —— 学生就会觉得"点了没反应"。
   * 填充用极淡的蓝色（.06）而不是透明，这样即使元件本身是深色，
   * 也能一眼看出"这块被选中了"。
   */
  const hl = selected ? `<g ${rot}>
      <rect x="${hb.x - 4}" y="${hb.y - 4}" width="${hb.w + 8}" height="${hb.h + 8}" rx="7"
            fill="rgba(26,115,232,.06)" stroke="#1a73e8" stroke-width="2.2" stroke-dasharray="7 4"
            filter="url(#selGlow)"/></g>` : '';
  // 命中区也要跟着旋转，否则转过之后点击位置对不上
  const hit = `<g ${rot}><rect class="part-hit" x="${hb.x}" y="${hb.y}" width="${hb.w}" height="${hb.h}" fill="transparent"/></g>`;
  /* 所有器件名称/标注统一黑体加粗（用户要求）；屏幕显示字符在 lcd case 里显式覆盖为 400。 */
  return `<g class="part${selected ? ' part-selected' : ''}" data-part="${part.id}" font-weight="700">${body}${hl}${hit}${pinDots(part)}</g>`;
}


/**
 * 在器件体内标出每个引脚的名字（数码管 a..dp/COM、DS1302 的 CE/IO/SCLK…）。
 * 有些模块类器件（AT24C02、DS1302、OLED）原来只画一个方框加型号，
 * 学生根本不知道哪个脚是 SCL、哪个是 VCC，只能靠数位置猜。
 *
 * 文字贴边放在体内：左侧引脚靠左、右侧引脚靠右、上下引脚居中，
 * 颜色按底色深浅自动选（深色底用浅字）。
 */
function pinLabelsIn(part, X, Y, opts = {}) {
  const def = part.def;
  const light = opts.light;                 // 深色器件（数码管）用浅色字
  const color = light ? '#9fb2c9' : '#26303c';
  const size = opts.size || 6.6;
  let out = '';
  for (const p of def.pins) {
    const px = X + g2p(p.dx), py = Y + g2p(p.dy);
    const side = p.side || (p.dx === 0 ? 'left' : p.dx === def.w ? 'right' : (p.dy === 0 ? 'top' : 'bottom'));
    let tx = px, ty = py + 2.4, anchor = 'start';
    // 往体内缩 5px：贴着边框会被引脚圆点压住一半
    if (side === 'left') { tx = px + 5; anchor = 'start'; }
    else if (side === 'right') { tx = px - 5; anchor = 'end'; }
    else if (side === 'top') { tx = px; ty = py + 8; anchor = 'middle'; }
    else { tx = px; ty = py - 3; anchor = 'middle'; }
    out += `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" font-size="${size}"
      fill="${color}" font-family="ui-monospace,Consolas,monospace">${esc(p.name)}</text>`;
  }
  return out;
}

/** 各类型的点击热区（px）。默认等于包围盒。 */
function hitBox(part, X, Y, W, H) {
  switch (part.type) {
    case 'vcc': return { x: X - 5, y: Y - 24, w: W + 10, h: H + 28 };   // 箭头 + "VCC" 文字在上方
    case 'gnd': return { x: X - 5, y: Y - 4, w: W + 10, h: H + 8 };
    case 'crystal': return { x: X - 2, y: Y - 6, w: W + 4, h: H + 12 };
    case 'probe': return { x: X + 6, y: Y, w: 56, h: H };
    default: return { x: X, y: Y, w: W, h: H };
  }
}

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/** 数码管渲染：segments 按 a..g,dp 位序（bit0=a） */
function renderSeg7Body(part, X, Y, segs, active, multi) {
  const n = multi ? 4 : 1;
  const dw = multi ? (part.def.w - 2) / 4 : (part.def.w - 2);
  let out = `<rect x="${X + 3}" y="${Y + 6}" width="${g2p(part.def.w) - 6}" height="${g2p(part.def.h) - 12}" rx="3" fill="#1a1d21" stroke="#0c0e11"/>`;
  // 引脚名（a..dp / COM）贴内侧标出来，深色管身用浅色字
  if (!multi) out += pinLabelsIn(part, X, Y, { light: true, size: 6.2 });
  for (let d = 0; d < n; d++) {
    const ox = X + (multi ? 6 + d * g2p(dw) : 6);
    const on = !!active[d];
    const S = on ? segs[d] : 0;
    const seg = (bit, x1, y1, x2, y2) => {
      const lit = (S >> bit) & 1;
      return `<line x1="${ox + x1}" y1="${Y + y1}" x2="${ox + x2}" y2="${Y + y2}" stroke="${lit ? C.segOn : '#2a2f36'}" stroke-width="4" stroke-linecap="round"/>`;
    };
    const w = g2p(dw) - 8;
    const top = 14, mid = 40, bot = 66;
    const lx = 8, rx = 8 + w;
    out += seg(0, lx + 2, top, rx - 2, top);        // a
    out += seg(1, rx, top + 3, rx, mid - 3);        // b
    out += seg(2, rx, mid + 3, rx, bot - 3);        // c
    out += seg(3, lx + 2, bot, rx - 2, bot);        // d
    out += seg(4, lx, mid + 3, lx, bot - 3);        // e
    out += seg(5, lx, top + 3, lx, mid - 3);        // f
    out += seg(6, lx + 2, mid, rx - 2, mid);        // g
    const dp = (S >> 7) & 1;
    out += `<circle cx="${rx + 4}" cy="${bot}" r="2.6" fill="${dp ? C.segOn : '#2a2f36'}"/>`;
  }
  return out;
}

function renderPassive(part, X, Y, W, H) {
  const cx = X + W / 2;
  /*
   * 旧代码用 Y + H/2 当电气轴，而引脚定义是 dy=0（元件的上边缘行），
   * 两者相差 12px —— 于是"电阻的引脚浮在符号上方"。
   * 电气连接以 pinGrid 为准，符号必须画在引脚所在的那条线上。
   */
  const cy = Y + g2p(part.def.pins[0].dy);
  if (part.type === 'resistor') {
    return `<g><line x1="${X}" y1="${cy}" x2="${X + 8}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
      <rect x="${X + 8}" y="${cy - 7}" width="${W - 16}" height="14" fill="#f3e9d8" stroke="#8a7a5c"/>
      ${[0, 1, 2].map(i => `<rect x="${X + 12 + i * 8}" y="${cy - 7}" width="3.5" height="14" fill="#7a5c3a" opacity="0.5"/>`).join('')}
      <line x1="${X + W - 8}" y1="${cy}" x2="${X + W}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
      </g>`;
  }
  if (part.type === 'resistor_net') {
    /* 电阻数量决定内部串联电阻的条数（视觉）；封装引脚仍按 def.pins 固定。 */
    const count = Math.max(2, Math.min(16, Number(part.props?.count ?? 8)));
    let s = `<rect x="${X + 4}" y="${Y + 2}" width="${W - 8}" height="${H - 4}" rx="3" fill="#f3e9d8" stroke="#8a7a5c"/>`;
    for (let i = 1; i < count; i++) {
      const gy = Y + 2 + (H - 4) * i / count;
      s += `<line x1="${X + 4}" y1="${gy}" x2="${X + W - 4}" y2="${gy}" stroke="#7a5c3a" stroke-width="0.6" opacity="0.4"/>`;
    }
    return s;
  }
  if (part.type === 'inductor') {
    let s = `<line x1="${X}" y1="${cy}" x2="${X + W}" y2="${cy}" stroke="#5a6474" stroke-width="1.4"/>`;
    for (let i = 0; i < 4; i++) s += `<path d="M${X + 6 + i * 9},${cy} a4.5,4.5 0 0 1 9,0" fill="none" stroke="#8a5a2b" stroke-width="1.8"/>`;
    s += ``;
    return s;
  }
  if (part.type === 'crystal') {
    return `<g><line x1="${X}" y1="${cy}" x2="${X + 8}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
      <line x1="${X + 10}" y1="${cy - 12}" x2="${X + 10}" y2="${cy + 12}" stroke="#3a4250" stroke-width="2.4"/>
      <rect x="${X + 14}" y="${cy - 8}" width="${W - 28}" height="16" fill="#e8eef5" stroke="#3a4250"/>
      <line x1="${X + W - 10}" y1="${cy - 12}" x2="${X + W - 10}" y2="${cy + 12}" stroke="#3a4250" stroke-width="2.4"/>
      <line x1="${X + W - 8}" y1="${cy}" x2="${X + W}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
      </g>`;
  }
  // 电容
  const pol = part.type === 'capacitor_pol';
  return `<g><line x1="${X}" y1="${cy}" x2="${X + W / 2 - 3}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
    <line x1="${X + W / 2 - 3}" y1="${cy - 12}" x2="${X + W / 2 - 3}" y2="${cy + 12}" stroke="#3a4250" stroke-width="2.6"/>
    ${pol ? `<path d="M${X + W / 2 + 6},${cy - 12} a12,12 0 0 0 0,24" fill="none" stroke="#3a4250" stroke-width="2.6"/>`
      : `<line x1="${X + W / 2 + 3}" y1="${cy - 12}" x2="${X + W / 2 + 3}" y2="${cy + 12}" stroke="#3a4250" stroke-width="2.6"/>`}
    <line x1="${X + W / 2 + 6}" y1="${cy}" x2="${X + W}" y2="${cy}" stroke="#5a6474" stroke-width="1.6"/>
    </g>`;
}

/** 渲染整张原理图 */
export function renderSchematic(sch, sim, opts = {}) {
  const bb = schematicBounds(sch);
  const pad = 60;
  const viewBox = `${bb.x - pad} ${bb.y - pad} ${Math.max(bb.w + pad * 2, 400)} ${Math.max(bb.h + pad * 2, 300)}`;
  let wires = '';
  let handles = '';
  for (const w of sch.wires) {
    const pts = w.vertices.map(v => `${g2p(v.x)},${g2p(v.y)}`).join(' ');
    const sel = sch.sel.has(w.id);
    // 透明加粗热区：细线（2.4px）点不中，故加宽；但不超过 GRID(12) 太多，
    // 否则密集导线(按键横排)热区互相覆盖→点A命中B。配合 pointerdown 的 nearestWire 几何校正。
    wires += `<polyline points="${pts}" fill="none" stroke="rgba(0,0,0,0)" stroke-width="10"
      stroke-linejoin="round" stroke-linecap="round" data-wire="${w.id}" style="cursor:move"/>`;
    // 锁定导线用虚线描边标识（一眼看出它不会被元件拖动带乱）
    wires += `<polyline points="${pts}" fill="none" stroke="${sel ? '#1a73e8' : (crossWarnOn && w.crossings ? '#e8710a' : w.color)}"
      stroke-width="${sel ? 3.4 : 2.4}" stroke-linejoin="round" stroke-linecap="round"
      ${w.locked ? 'stroke-dasharray="7 4"' : ''} data-wire="${w.id}" pointer-events="none"/>`;
    // 选中导线后给顶点手柄，可拖动拐点（手绘折线的基本操作）
    if (sel) {
      w.vertices.forEach((v, i) => {
        const free = !v.comp;                 // 绑在引脚上的端点不允许拖走
        handles += `<circle data-wire="${w.id}" data-vertex="${i}" cx="${g2p(v.x)}" cy="${g2p(v.y)}"
          r="${free ? 5 : 3.4}" fill="${free ? '#ffffff' : '#c3cad6'}" stroke="#1a73e8" stroke-width="1.6"
          style="cursor:${free ? 'move' : 'not-allowed'}"/>`;
      });
    }
  }
  /*
   * 不再给"自由端点恰好重合"画绿色实心点。
   * 旧逻辑只要两个自由顶点落在同一格点就画绿点，暗示"这里相连"；但本项目的
   * 电气语义是端点重合≠相连（必须显式放接线结点），且网表并未合并它们。
   * 于是移动元件让两条线端点挨到一起时，就冒出一个"看起来连了其实没连"的
   * 绿点，与真正表示相连的黑色接线结点混淆。真实连接一律由 junction(黑圆点)
   * 或导线绑在同一引脚体现，这里不再画任何自动 T 点。
   */
  const dots = '';
  /* 接线结点：实心圆点画在导线之上，表示交叉处相连。
   * 样式与导线一致（导线默认 #1a7f37 绿），不再用突兀的黑色大圆点+白边；
   * 半径缩到 3.2 与线宽匹配，选中时仍用蓝色标识。 */
  let junctionSvg = '';
  for (const j of sch.junctions) {
    const jcol = sch.sel.has(j.id) ? '#1a73e8' : '#1a7f37';
    /*
     * N+104：结点必须与导线同色但**看得见**。旧版绿点填充+深绿0.6描边画在绿色导线上，
     * 与导线完全融为一体，用户"一个都没看见"。改为白色描边(1.6px)形成强对比轮廓，
     * 内部仍是导线绿(选中蓝)，r 增到 4.2；与白色自由端点(白底蓝边)也能区分。
     */
    /* 导线 2.4px；结点无白圈，直径略大于线宽（r=2.4→4.8px），选中时稍大便于识别 */
    const r = sch.sel.has(j.id) ? 3.4 : 2.4;
    junctionSvg += `<circle cx="${g2p(j.x)}" cy="${g2p(j.y)}" r="${r}" fill="${jcol}"
      data-junction="${j.id}" style="cursor:pointer"/>`;
  }
  // 引脚名标注（MCU 之外）
  let labels = '';
  for (const p of sch.parts) {
    // 接线端子自身已画出网络名大字，这里再补一个蓝色小字就是重复
    if (p.type === 'terminal') continue;
    // 1 格高的紧凑符号（led_s / resistor_s）没有空白放网络名，硬标就是糊成一片
    if (p.def.h <= 1) continue;
    /*
     * 两脚小器件（按键、蜂鸣器、LED、电阻等）不显示网络名标注：
     * 它们通常用导线直接连到引脚，图标上再补 KEY1/KEY2 只是冗余，反而误导成
     * "端子名"。网络名只由导线标注和接线端子显示。
     */
    if (p.def.pins.length <= 2) continue;
    /*
     * 多脚模块（LCD1602、74HC595 这类）自己会把引脚名画在符号上，
     * 再在这儿补一行"P0.4 P0.5 P0.6"只会在模块左上角糊一坨，反而看不清。
     */
    if (p.def.pins.length > 4) continue;
    const extra = Object.entries(p.netNames || {}).filter(([k, v]) => v && v !== '-' && !/^(VCC|GND|N\d+)$/.test(v));
    if (extra.length && !p.def.isMcu) {
      labels += `<text x="${g2p(p.x) + 4}" y="${g2p(p.y) - 6}" font-size="8" fill="#1a73e8" font-family="ui-monospace,monospace">${esc(extra.slice(0, 3).map(e => e[1]).join(' '))}</text>`;
    }
  }
  const parts = sch.parts.map(p => renderPart(p, sim, sch)).join('');
  // 选中态用的柔光阴影（定义在 defs 里，避免每个元件重复写一遍 filter）
  const defs = `<defs>
    <filter id="selGlow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="0" stdDeviation="3" flood-color="#1a73e8" flood-opacity="0.45"/>
    </filter>
  </defs>`;
  /* 绘制顺序：导线→标注→器件→手柄→结点。
   * 结点必须画在【最后】——既在器件之上(否则被按键/VCC符号/电阻/运放盖住)，
   * 也在手柄之上(否则选中导线时白色空心手柄盖住结点，用户误以为"没有结点")。
   * 手柄仍可抓取(pointer 事件按 DOM 顺序命中，结点不设 pointer-events 拦截时手柄仍可点；
   * 结点本身有 data-junction 供删除/选中，两者不冲突)。 */
  return { viewBox, svg: `${defs}${wires}${dots}${labels}${parts}${handles}${junctionSvg}` };
}

export function schematicBounds(sch) {
  if (!sch.parts.length) return { x: 0, y: 0, w: 600, h: 400 };
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of sch.parts) {
    const b = p.bbox();
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return { x: g2p(x0), y: g2p(y0), w: g2p(x1 - x0), h: g2p(y1 - y0) };
}

/* ================================================================ 预设原理图
 * 每个实验的默认接线（教师/学生可直接加载，也可另存为自己的版本）
 */
function place(sch, type, x, y, props) {
  const p = sch.addPart(type, x, y, { checkOverlap: false });
  if (props) Object.assign(p.props, props);
  return p;
}
/**
 * 在 (x,y) 放一个接线端子（网络标号），用一小段导线把它接到 (part,pinName) 引脚，
 * 并把端子名设为 text。同名端子在网表里电气相连，可替代元件之间的长距离交叉导线。
 */
function netTerminal(sch, part, pinName, x, y, text, keepText = false) {
  const t = place(sch, 'terminal', x, y, keepText ? { text, keepText: true } : { text });
  wire(sch, part, pinName, t, 'T');
  return t;
}
function wire(sch, a, ap, b, bp) {
  const A = sch.parts.find(p => p.id === a.id), B = sch.parts.find(p => p.id === b.id);
  const ia = A.def.pins.findIndex(x => x.name === ap), ib = B.def.pins.findIndex(x => x.name === bp);
  if (ia < 0 || ib < 0) return null;
  const ga = A.pinGrid(ia), gb = B.pinGrid(ib);
  /*
   * legacy：预设按作者排版的原规则布线，版面稳定可复现；重叠由 settle() 统一消解。
   * DAC 波形发生器改用自动布线：该预设元件多、直线走线会产生几十处交叉，
   * 自动绕行能显著减少交叉，避免"看起来连成一团"。
   */
  const legacy = sch._autoRoute !== true;
  return sch.connectPin({ comp: A.id, pin: ia, gx: ga.x, gy: ga.y }, { comp: B.id, pin: ib, gx: gb.x, gy: gb.y }, { legacy });
}

/**
 * 给单片机就近配一组电源符号：VCC 贴上方 VCC 脚，GND 贴下方 GND 脚，EA 拉高。
 *
 * 旧预设把 vcc/gnd 放在画布最左边当"公共电源轨"，于是单片机的 VCC（右上角）
 * 和 GND（左下角）都得横穿整张图去接 —— 线一绕就从芯片身上划过去，或者贴着
 * 引脚列跑。把电源符号贴到自己引脚旁边，这类"被迫横穿"就从根本上没有了；
 * 远处的模块各自配一只本地电源符号（电气上都是同一电源），也更像真实的原理图。
 */
function mcuPower(s, u) {
  const idx = (n) => u.def.pins.findIndex(p => p.name === n);
  const pv = u.pinGrid(idx('VCC')), pg = u.pinGrid(idx('GND')), pe = u.pinGrid(idx('EA'));
  const vcc = place(s, 'vcc', pv.x - 1, pv.y - 8);   // 引脚落在 (pv.x, pv.y-4)
  const gnd = place(s, 'gnd', pg.x - 1, pg.y + 2);   // 引脚落在 (pg.x, pg.y+2)
  wire(s, u, 'VCC', vcc, 'VCC');
  wire(s, u, 'GND', gnd, 'GND');
  // EA 沿芯片外侧 2 格上行接同一只 VCC，不贴边
  wirePath(s, u, 'EA', vcc, 'VCC', [[pe.x + 2, pe.y], [pe.x + 2, pv.y - 4]]);
  return { vcc, gnd };
}

/**
 * 按给定折点手工布一根线（预设专用）。
 *
 * 为什么需要它：多条同网络的支线（比如 8 个 LED 的阴极要汇到同一个地）如果
 * 交给自动布线，布线器会各挑各的路，结果七拐八绕、互相压线。手写折点可以排成
 * "阶梯"（每跳占一条独占的竖线），既不重叠也不交叉，看起来就是一个地母线。
 * 网表仍然按端点引脚建连，拓扑和自动布线完全一致。
 */
function wirePath(sch, a, ap, b, bp, pts) {
  const A = sch.parts.find(p => p.id === a.id), B = sch.parts.find(p => p.id === b.id);
  const ia = A.def.pins.findIndex(x => x.name === ap), ib = B.def.pins.findIndex(x => x.name === bp);
  if (ia < 0 || ib < 0) return null;
  const ga = A.pinGrid(ia), gb = B.pinGrid(ib);
  const verts = [{ comp: A.id, pin: ia, x: ga.x, y: ga.y }];
  for (const [x, y] of pts) verts.push({ x, y });
  verts.push({ comp: B.id, pin: ib, x: gb.x, y: gb.y });
  const w = new Wire(verts);
  // 打上标记：折点是人工排好的，自动整理别再动它
  w.pinned = true;
  sch.wires.push(w);
  sch.refresh();
  return w;
}

/**
 * 8×8 点阵预设的共用装配函数（两种单片机型号只差芯片，接线完全相同）。
 * 版面：点阵在左（x=0..20），单片机在右（x=36..48），16 根线全是水平线。
 */
function buildMatrixPreset(mcuType) {
  const s = new Schematic(); s.onStatus = () => { };
  const m = place(s, 'matrix8x8', 0, 6);
  const u = place(s, mcuType, 36, 6);
  for (let i = 0; i < 8; i++) wire(s, m, 'C' + (8 - i), u, 'P1.' + i);   // 列 → P1（P1.0 接 C8，P1.7 接 C1）
  for (let i = 0; i < 8; i++) wire(s, m, 'R' + (i + 1), u, 'P3.' + i);   // 行 → P3
  const vcc = place(s, 'vcc', 49, -1);          // 引脚 (50,3)
  const vccEa = place(s, 'vcc', 51, 7);         // 引脚 (52,11)
  const gnd = place(s, 'gnd', 35, 26);          // 引脚 (36,26)
  wire(s, u, 'VCC', vcc, 'VCC');
  wire(s, u, 'EA', vccEa, 'VCC');
  wire(s, u, 'GND', gnd, 'GND');
  s.refresh(); return s;
}

export const PRESETS = {
  /**
   * 流水灯（教科书版接线）
   * 主链路：VCC → 限流电阻 → LED 阳极 → 阴极 → P1.0..P1.7，低电平点亮。
   * 因为改用 1 格高的紧凑符号，8 路可以严格按引脚间距直排，整排只需 8 条水平线，
   * 不再需要竖直扇出通道，也就不会出现线压线。
   */
  led_min: () => {
    const s = new Schematic(); s.onStatus = () => { };
    /*
     * 版面分区（格坐标，1 格 = 12px）：
     *   x=2..13   y=14..34   复位电路（竖排一条链：VCC–C3–按键–R9–GND）
     *   x=10..24  y=6..13    8 路 LED 排（VCC 母线 → 电阻 → LED）
     *   x=28..38  y=22..32   晶振与两只 30pF
     *   x=46..58  y=6..25    单片机
     * 每组分到互不重叠的矩形，导线一律先出引脚法线方向再拐弯，因此不会有线穿元件。
     */
    const u = place(s, 'mcu', 46, 6);

    /* ---- 8 路流水灯 ---- */
    const rs = [], leds = [];
    for (let i = 0; i < 8; i++) {
      rs.push(place(s, 'resistor_s', 26, 6 + i, { text: '1k' }));
      leds.push(place(s, 'led_s', 34, 6 + i, { color: i < 4 ? 'red' : 'green' }));
    }
    const vccRail = place(s, 'vcc', 25, 0);
    wire(s, vccRail, 'VCC', rs[0], '1');                                 // VCC 下引到母线顶端
    for (let i = 0; i < 7; i++) wire(s, rs[i], '1', rs[i + 1], '1');     // 左端串成母线
    for (let i = 0; i < 8; i++) wire(s, rs[i], '2', leds[i], 'A');       // 电阻 → LED 阳极
    for (let i = 0; i < 8; i++) wire(s, leds[i], 'K', u, 'P1.' + i);     // LED 阴极 → P1 直连

    /* ---- 单片机供电与 EA ---- */
    const vccMcu = place(s, 'vcc', 58, 0);        // 引脚在 (59,4)，从芯片右上角引下来
    const vccEa = place(s, 'vcc', 61, 11);        // 引脚在 (62,15)，EA 向右引出
    const gndMcu = place(s, 'gnd', 45, 27);       // 引脚在 (46,27)，GND 向下引出
    wire(s, u, 'VCC', vccMcu, 'VCC');
    wire(s, u, 'EA', vccEa, 'VCC');
    wire(s, u, 'GND', gndMcu, 'GND');

    /* ---- 晶振：竖放，两只 30pF 横向摆在左侧，接地端在下方汇成一点 ---- */
    const x1 = place(s, 'crystal', 36, 23, { text: '11.0592M' }); x1.rot = 90;
    const c1 = place(s, 'capacitor', 28, 22, { text: '30p' });
    const c2 = place(s, 'capacitor', 28, 28, { text: '30p' });
    const gndX = place(s, 'gnd', 33, 32);
    wire(s, x1, '1', u, 'XTAL2');        // 晶振上端 → XTAL2
    wire(s, x1, '2', u, 'XTAL1');        // 晶振下端 → XTAL1
    wire(s, c1, '2', x1, '1');           // C1 信号端 → 晶振上端
    wire(s, c2, '2', x1, '2');           // C2 信号端 → 晶振下端
    wire(s, c1, '1', c2, '1');           // 两只电容的接地端先并在一起
    wire(s, c2, '1', gndX, 'GND');       // 再一起下地

    /*
     * 复位电路（8051 是高电平复位，教科书接法）：
     *   VCC — C3(10µF) — RST — R9(10k) — GND，按键与电容并联（按下把 RST 拉高）。
     * 元件沿 x=8 竖排成一条链，按键挂在右侧，两条短支路并到电容两端，
     * 拓扑一眼能看出来，也不用任何斜线或跨芯片走线。
     */
    const vccR = place(s, 'vcc', 7, 10);                                          // 引脚 (8,14)
    const c3 = place(s, 'capacitor_pol', 6, 16, { text: '10u' }); c3.rot = 90;    // 引脚 (8,16) + / (8,19) -
    const r9 = place(s, 'resistor', 6, 21, { text: '10k' }); r9.rot = 90;         // 引脚 (8,21)/(8,25)
    const key = place(s, 'key', 10, 17, { name: 'S1' });                          // 引脚 (10,18)/(14,18)
    const gndR = place(s, 'gnd', 7, 26);                                          // 引脚 (8,26)
    wire(s, vccR, 'VCC', c3, '+');            // VCC → 电容正极
    wire(s, c3, '-', r9, '1');                // 电容负极 → RST 节点 → 下拉电阻
    wire(s, r9, '2', gndR, 'GND');            // 下拉电阻 → 地
    {
      const node = (part, idx) => { const g = part.pinGrid(idx); return { comp: part.id, pin: idx, x: g.x, y: g.y }; };
      // 按键左端 → 电容负极（RST 节点）
      s.wires.push(new Wire([node(key, 0), { x: 8, y: 18 }, node(c3, 1)]));
      // 按键右端 → 绕到电容上方回到 VCC（与电容并联）
      s.wires.push(new Wire([node(key, 1), { x: 14, y: 14 }, node(vccR, 0)]));
      // RST 节点（下拉电阻上端）→ 单片机 RST，走 LED 排下方、晶振左侧
      s.wires.push(new Wire([
        node(r9, 0), { x: 24, y: 21 }, { x: 24, y: 14 },
        node(u, u.def.pins.findIndex(x => x.name === 'RST'))
      ]));
    }

    s.refresh(); return s;
  },
  /** 蜂鸣器（三极管驱动） */
  buzzer: () => {
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const r = place(s, 'resistor', 40, 22, { text: '1k' });
    const q = place(s, 'npn', 48, 20);
    const gndQ = place(s, 'gnd', 50, 26);          // 三极管发射极就地接地
    const bz = place(s, 'buzzer', 58, 8, { type: 'passive' });
    const vccB = place(s, 'vcc', 60, 2);           // 蜂鸣器正极就地取 VCC
    wire(s, u, 'P1.0', r, '1'); wire(s, r, '2', q, 'B');
    wire(s, q, 'E', gndQ, 'GND');
    wire(s, bz, '-', q, 'C');
    wire(s, bz, '+', vccB, 'VCC');
    s.refresh(); return s;
  },
  /** 数码管静态显示（共阴，P0 段码经排阻上拉） */
  /**
   * DAC0832 波形发生器（配合"模拟示波器"观察）
   *   分区：x=2..8 五个波形键（正弦/方波/三角/梯形/锯齿）→ P1.0~P1.4
   *         x=24..36 单片机；x=44..54 DAC0832（P2.0~P2.7 → DI0~DI7）
   *         x=62..70 UA741 反相放大；x=76 稳压管限幅；x=82 两路示波器探头
   *   探头 A 看放大限幅后的输出，探头 B 看 DAC 原始输出（画面上可叠加对比）。
   */
  dac_wave: () => {
    /*
     * DAC0832 波形发生器 —— 全部用正常导线（与 Proteus 教材参考图一致），不用接线端子。
     * DAC0832 严格按 DIP-20 数据手册脚位：左列 1(CS)~10(GND)，右列 20(VCC)~11(IOUT1)，
     * 数据线 DI0~DI3 在左、DI4~DI7 在右（仿真按引脚名读，交叉不影响波形正确性）。
     * 排阻旋转 180° 使 R8→R1 自上而下对应 P2.7→P2.0。
     * T 型分叉处（晶振地、VREF 滤波）放接线结点。
     * P2 口输出波形（起始代码 P2=SIN_code[i]），题目说明 P2.0~P2.7，参考图 P20~P27。
     */
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 30, 6);
    mcuPower(s, u);

    /* ---- 晶振：两只 30pF 接地汇到一点，汇合处放结点 ---- */
    const x1 = place(s, 'crystal', 22, 27, { text: '11.0592M' }); x1.rot = 90;
    const c1 = place(s, 'capacitor', 14, 26, { text: '30p' });
    const c2 = place(s, 'capacitor', 14, 32, { text: '30p' });
    const gndX = place(s, 'gnd', 17, 36);
    wire(s, x1, '1', u, 'XTAL2'); wire(s, x1, '2', u, 'XTAL1');
    wire(s, c1, '2', x1, '1'); wire(s, c2, '2', x1, '2');
    wire(s, c1, '1', gndX, 'GND'); wire(s, c2, '1', gndX, 'GND');
    const gxp = gndX.pinGrid(0); s.addJunction(gxp.x, gxp.y);

    /* ---- 五个波形选择键：P1.0~P1.4 → 按键 → 地（正常导线） ---- */
    const names = ['正弦', '方波', '三角', '梯形', '锯齿'];
    for (let i = 0; i < 5; i++) {
      const k = place(s, 'key', 2 + i * 5, 6, { text: names[i] });
      const g = place(s, 'gnd', 3 + i * 5, 14);
      wire(s, u, 'P1.' + i, k, '1'); wire(s, k, '2', g, 'GND');
    }

    /* ---- 数据总线：P2 口 → 上拉排阻 → DAC0832 DI0~DI7，全部正常导线 ----
     * 排阻 rot=180：R8 在上(y小)→R1 在下(y大)，与 P2.7 在上、P2.0 在下一致；
     * DAC0832 DI7 在上、DI0 在下。三者对齐后 8 根线平行、零交叉。 */
    const rn = place(s, 'resistor_net', 44, 17, { text: '10k' }); rn.rot = 180;
    const vccPull = place(s, 'vcc', 45, 27);
    wire(s, rn, 'COM', vccPull, 'VCC');
    const dac = place(s, 'dac0832', 54, 16);
    for (let i = 0; i < 8; i++) {
      wire(s, u, 'P2.' + i, rn, 'R' + (i + 1));
      wire(s, rn, 'R' + (i + 1), dac, 'DI' + i);
    }

    /* ---- DAC 控制与电源/地：正常导线，就近摆放 ----
     * VCC 放在 DAC 右上角上方（y=8），避开右侧 DI4~DI7 数据线所在的 y=20~23 走线通道，
     * 否则横线会穿过 VCC 电源符号（check_layout 报 wire-through-part）。 */
    const vccDac = place(s, 'vcc', 66, 8);
    wire(s, dac, 'VCC', vccDac, 'VCC'); wire(s, dac, 'ILE', vccDac, 'VCC');
    wire(s, u, 'P3.2', dac, 'CS'); wire(s, u, 'P3.6', dac, 'WR1'); wire(s, u, 'P3.6', dac, 'WR2');
    const gndDac = place(s, 'gnd', 60, 32);
    wire(s, dac, 'XFER', gndDac, 'GND'); wire(s, dac, 'AGND', gndDac, 'GND'); wire(s, dac, 'DGND', gndDac, 'GND');

    /* ---- VREF 基准：+5V→680Ω→5.1V 稳压→100n 滤波，正常导线 + 结点 ---- */
    const rRef = place(s, 'resistor', 58, 4, { text: '680' });
    const zRef = place(s, 'zener', 64, 4, { vz: 5.1, text: '5.1V' });
    const cRef = place(s, 'capacitor', 70, 4, { text: '100n' }); cRef.rot = 180;
    const gndRef = place(s, 'gnd', 74, 8);
    const vRefTop = place(s, 'vcc', 58, -1);
    wire(s, vRefTop, 'VCC', rRef, '1');
    wire(s, rRef, '2', zRef, 'K');
    wire(s, zRef, 'K', cRef, '1');
    wire(s, zRef, 'A', gndRef, 'GND');
    wire(s, cRef, '2', gndRef, 'GND');
    wire(s, zRef, 'K', dac, 'VREF');
    const zk = zRef.pinGrid(zRef.def.pins.findIndex(p => p.name === 'K'));
    s.addJunction(zk.x, zk.y);

    /* ---- UA741 反相放大：DAC↔运放、运放↔电源/地，全部正常导线 ---- */
    const op = place(s, 'opamp741', 80, 18, { mode: 'inv', gain: 2, vsat: 12 });
    wire(s, dac, 'IOUT1', op, 'IN-');
    wire(s, dac, 'Rfb', op, 'OUT');
    const opGnd = place(s, 'gnd', 78, 28);
    wire(s, op, 'IN+', opGnd, 'GND'); wire(s, dac, 'IOUT2', opGnd, 'GND');
    const vp = place(s, 'vcc12', 84, 12); const vn = place(s, 'vee12', 84, 30);
    wire(s, op, 'V+', vp, 'VCC'); wire(s, op, 'V-', vn, 'VCC');

    /* ---- 示波器：CHA/CHB/GND 全正常导线 ---- */
    const osc = place(s, 'oscillo', 94, 16);
    wire(s, op, 'OUT', osc, 'CHA');
    wire(s, dac, 'IOUT1', osc, 'CHB');
    wire(s, dac, 'AGND', osc, 'GND');

    s.refresh(); return s;
  },
  seg_static: () => {
    /* 静态数码管：P0.0~P0.7 经 470Ω 上拉排阻驱动 a~dp，全部正常导线。
     * P0 口、排阻 R1~R8、数码管 a~dp 都是自上而下同序，8 根线平行接入不交叉。 */
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const rn = place(s, 'resistor_net', 36, 4, { text: '470' });
    const seg = place(s, 'seg7', 52, 4, { type: 'cc' });
    const vccR = place(s, 'vcc', 37, -2);
    const gndS = place(s, 'gnd', 54, 16);
    wire(s, rn, 'COM', vccR, 'VCC');
    const names = ['P0.0', 'P0.1', 'P0.2', 'P0.3', 'P0.4', 'P0.5', 'P0.6', 'P0.7'];
    const segs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp'];
    for (let i = 0; i < 8; i++) { wire(s, u, names[i], rn, 'R' + (i + 1)); wire(s, rn, 'R' + (i + 1), seg, segs[i]); }
    wire(s, seg, 'COM', gndS, 'GND');
    s.refresh(); return s;
  },
  /** 四位数码管动态扫描 */
  seg_scan: () => {
    /* 动态扫描：段线同静态、位选 P2.0~P2.3 接 D1~D4，全部正常导线。 */
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const rn = place(s, 'resistor_net', 36, 4, { text: '470' });
    const seg = place(s, 'seg7x4', 52, 4, { type: 'cc' });
    const vccR = place(s, 'vcc', 37, -2);
    wire(s, rn, 'COM', vccR, 'VCC');
    const names = ['P0.0', 'P0.1', 'P0.2', 'P0.3', 'P0.4', 'P0.5', 'P0.6', 'P0.7'];
    const segs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp'];
    for (let i = 0; i < 8; i++) { wire(s, u, names[i], rn, 'R' + (i + 1)); wire(s, rn, 'R' + (i + 1), seg, segs[i]); }
    for (let d = 0; d < 4; d++) wire(s, u, 'P2.' + d, seg, 'D' + (d + 1));
    s.refresh(); return s;
  },
  /** 矩阵键盘 + 数码管显示键值 */
  matrix_keypad: () => {
    /* 4×4 矩阵键盘：P1.0~P1.3 接行 R1~R4，P1.4~P1.7 接列 C1~C4，正常导线。 */
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const kp = place(s, 'keypad4x4', 46, 8);
    for (let i = 0; i < 4; i++) wire(s, u, 'P1.' + i, kp, 'R' + (i + 1));
    for (let i = 0; i < 4; i++) wire(s, u, 'P1.' + (i + 4), kp, 'C' + (i + 1));
    s.refresh(); return s;
  },
  /**
   * LCD1602 4 位总线
   *
   * 版面分区（格坐标，1 格 = 12px）：
   *   x=20..32  y=6..26   单片机
   *   x=50..66  y=6..18   LCD1602（信号脚在左，电源脚在顶/底）
   *   x=32..50  y=11..14  4 位数据总线，四根纯水平线
   *   x=33..48  y=15..23  控制线与 EA 上拉，各有各的竖直通道
   *   x=51..66  y=19..23  LCD 的四个接地符号
   *
   * 为什么 RS/E 用 P2.0/P2.1 而不是常见的 P2.5/P2.6：
   *   P2.5/P2.6 在 DIP-40 右列的 y 位置正好把"EA → 上拉电阻/电源符号"的通道
   *   夹在中间，无论怎么绕，EA 那根线都要横穿 P2.5 或 P2.6，或者钻过电源符号。
   *   换到 P2.0/P2.1 之后，两条控制线走 MCU 下方再折上来，EA 的上拉符号就能
   *   安安静静地待在数据总线和控制线之间 —— 全场没有一根交叉线。
   *   源码里的 sbit 定义与此对应（RS=P2^0，EN=P2^1）。
   */
  lcd1602: () => {
    const s = new Schematic(); s.onStatus = () => { };
    /** 取引脚节点（带 comp/pin 绑定，网表才认） */
    const N = (part, name) => {
      const i = part.def.pins.findIndex(x => x.name === name);
      const g = part.pinGrid(i);
      return { comp: part.id, pin: i, x: g.x, y: g.y };
    };
    const line = (...pts) => s.wires.push(new Wire(pts));

    const u = place(s, 'mcu', 20, 6);
    const lcd = place(s, 'lcd1602', 50, 6);

    /* ---- 4 位数据总线：P0.4..P0.7 → D4..D7，两边行号对齐，四根全是水平线 ---- */
    for (const [a, b] of [['P0.4', 'D4'], ['P0.5', 'D5'], ['P0.6', 'D6'], ['P0.7', 'D7']]) {
      line(N(u, a), N(lcd, b));
    }

    /* ---- RS / E：从 MCU 右下角引出，走下方通道再折上去 ---- */
    // P2.0(32,25) → RS(50,16)
    line(N(u, 'P2.0'), { x: 48, y: 25 }, { x: 48, y: 16 }, N(lcd, 'RS'));
    // P2.1(32,24) → E(50,15)
    line(N(u, 'P2.1'), { x: 46, y: 24 }, { x: 46, y: 15 }, N(lcd, 'E'));

    /* ---- 单片机供电、复位脚上拉 ---- */
    const vccMcu = place(s, 'vcc', 33, 0);            // 引脚 (34,4)
    const gndMcu = place(s, 'gnd', 19, 26);           // 引脚 (20,26)
    line(N(u, 'VCC'), { x: 34, y: 6 }, N(vccMcu, 'VCC'));
    line(N(u, 'GND'), N(gndMcu, 'GND'));
    /*
     * EA 上拉：VCC 符号必须"由下往上"接进引脚（符号的脚在自身底边），
     * 所以线从 EA 出来先往右一格、往下走、再折回来向上插进符号。
     * 这一段看着绕，但它把线全部关在数据总线和控制线之间的空白带里，
     * 不会与任何其他网络相交。
     */
    const vccEa = place(s, 'vcc', 35, 16);            // 引脚 (36,20)
    line(N(u, 'EA'), { x: 33, y: 15 }, { x: 33, y: 22 }, { x: 36, y: 22 }, N(vccEa, 'VCC'));

    /* ---- LCD 电源：顶边朝上接 VCC，底边朝下接 GND，一个脚一个符号 ---- */
    const vdd = place(s, 'vcc', 53, 1);               // 引脚 (54,5)
    const backA = place(s, 'vcc', 61, 1);             // 引脚 (62,5)
    line(N(lcd, 'VDD'), N(vdd, 'VCC'));
    line(N(lcd, 'A'), N(backA, 'VCC'));
    const gndPins = [['VSS', 51], ['V0', 55], ['RW', 59], ['K', 63]];
    for (const [name, gx] of gndPins) {
      const g = place(s, 'gnd', gx, 19);              // 引脚 (gx+1,19)
      line(N(lcd, name), N(g, 'GND'));
    }

    s.refresh(); return s;
  },
  /**
   * 8×8 LED 点阵（行扫描）
   *
   * 版面：点阵在左（x=0..20），单片机在右（x=36..48），16 根线全是水平线。
   * 引脚分配：P1 = 列（C1..C8，高电平点亮）；P3 = 行（R1..R8，低电平选中）。
   *
   * 为什么不用教科书里常见的 P0 送列、P2 送行：P0/P2 在 DIP-40 的右列，
   * 点阵就得摆到芯片右边，8 列在上一段、8 行在下一段，中间还夹着 EA，
   * 上拉符号无论放哪儿都要被一堵横线墙挡住（改 P0/P2 时实测有 4 处交叉）。
   * 全部走左列后，16 根线一根交叉都没有，EA 也能在右侧空白处安静上拉。
   */
  matrix8x8: () => buildMatrixPreset('mcu'),
  /**
   * 同上，但单片机换成原理图原型号 IAP12C5A62S2（22.1184MHz 晶振）。
   * 引脚完全兼容，所以接线一模一样 —— 这也正是"换芯片不用改接线"的教学点。
   */
  matrix8x8_iap: () => buildMatrixPreset('mcu12c5a'),
  /** UART 串口通信（接虚拟终端） */
  uart: () => {
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);                 // 右列 x=32（VCC/EA），左列 x=20（P3/GND）
    const vcc = place(s, 'vcc', 31, -2);              // 引脚 (32,2)
    const gnd = place(s, 'gnd', 19, 27);              // 引脚 (20,27)
    const gndT = place(s, 'gnd', 47, 16);             // 串口终端的本地地，避免地线横穿芯片
    const term = place(s, 'uart_term', 48, 10, { baud: 9600 });
    wire(s, u, 'VCC', vcc, 'VCC');
    wire(s, u, 'GND', gnd, 'GND');
    wirePath(s, u, 'EA', vcc, 'VCC', [[34, 15], [34, 2]]);
    wire(s, u, 'P3.1', term, 'RXD'); wire(s, u, 'P3.0', term, 'TXD');
    wire(s, term, 'GND', gndT, 'GND');
    s.refresh(); return s;
  },
  /** I2C：AT24C02 */
  i2c: () => {
    /* I2C EEPROM：正常导线。EEPROM 的 SDA/SCL/WP/VCC 在右列、GND 在左列，
     * 电源/上拉电阻放右侧、地放左侧，就近接入，不穿器件本体。 */
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const mem = place(s, 'at24c02', 48, 18);
    const gndM = place(s, 'gnd', 44, 25);          // GND 在 EEPROM 左侧（GND 脚在左列）
    wire(s, mem, 'GND', gndM, 'GND');
    const gndW = place(s, 'gnd', 62, 21);
    wire(s, mem, 'WP', gndW, 'GND');
    // 电源与上拉电阻放 EEPROM 右侧（SDA/SCL/VCC 都在右列）
    const vccM = place(s, 'vcc', 58, 25);
    wire(s, mem, 'VCC', vccM, 'VCC');
    const r1 = place(s, 'resistor', 58, 18, { text: '4.7k' });
    const r2 = place(s, 'resistor', 58, 21, { text: '4.7k' });
    wire(s, vccM, 'VCC', r1, '1'); wire(s, vccM, 'VCC', r2, '1');
    wire(s, r1, '2', mem, 'SCL'); wire(s, r2, '2', mem, 'SDA');
    wire(s, u, 'P2.0', mem, 'SCL');
    wire(s, u, 'P2.1', mem, 'SDA');
    s.refresh(); return s;
  },
  /** SPI：74HC595 驱动 8 位 LED */
  /*
   * 74HC595 移位寄存器 + 8 路 LED（实验十三）
   *
   * 版面按"新符号"重排：595 现在是逻辑符号，左侧 6 个控制脚（VCC/DS/SHCP/
   * STCP/OE/MR），右侧 Q0..Q7 + Q7S + GND。所以 LED 必须排成一列、与 Q0..Q7
   * 同高，才能做到"一个 Q 对一根水平线"，不绕不急拐。
   *
   * 电源单独就近给：595 上方一只 VCC、下方一只 GND，MCU 自己一套。
   * 平台按"网络里有 pwr/gnd 引脚即为 5V/0V"建模，多只 VCC/GND 符号在电气上
   * 等价于同一电源，这样就不必让电源线横穿整个图。
   *
   * 8 个阴极用"阶梯"接到一个地上：第 i 跳独占第 i 条竖线，彼此不重叠也不交叉。
   */
  spi_595: () => {
    const s = new Schematic(); s.onStatus = () => { };
    /*
     * 版面（格坐标，从左到右）：
     *   x=1..3    阳极 VCC 母线符号
     *   x=4..7    LED 列（Q0 独占 y=4，Q1..Q7 顺排 y=6..12）
     *   x=10..14  限流电阻列
     *   x=28..39  74HC595（DIP-16：左列 1..8 = Q1..Q7/GND，右列 16..9 = VCC/Q0/DS/OE/STCP/SHCP/MR/Q7S）
     *   x=46..58  STC89C52
     * 电流方向：VCC → LED → 电阻 → 595 输出（灌电流）。
     * 三根 SPI 信号从 MCU 右列（P2 在下半部）向下绕过芯片底部，再沿 x=42..44
     * 三条独立竖线上升，各自进入 DS / SHCP / STCP，互不重叠。
     */
    const u = place(s, 'mcu', 46, 6);              // 左列 x=46，右列 x=58
    const sh = place(s, 'hc595', 28, 6);           // 左列 x=28，右列 x=39

    /* ---- 单片机供电 ---- */
    const vccU = place(s, 'vcc', 59, 0);           // 引脚 (60,4)
    const vccEa = place(s, 'vcc', 59, 10);         // 引脚 (60,14)
    const gndU = place(s, 'gnd', 44, 31);          // 引脚 (45,31)
    wire(s, u, 'VCC', vccU, 'VCC');
    wire(s, u, 'EA', vccEa, 'VCC');
    wire(s, u, 'GND', gndU, 'GND');

    /* ---- 595 供电：VCC 与 MR 并到上方一只 VCC；GND 与 OE 各就近接地 ---- */
    const vccS = place(s, 'vcc', 41, 0);           // 引脚 (42,4)
    const gndS = place(s, 'gnd', 24, 15);          // 引脚 (25,15)
    const gndOE = place(s, 'gnd', 36, 19);         // 引脚 (37,19)
    wirePath(s, sh, 'GND', gndS, 'GND', [[26, 13], [26, 15]]);
    wirePath(s, sh, 'VCC', vccS, 'VCC', [[39, 5], [42, 5]]);
    wirePath(s, sh, 'MR', vccS, 'VCC', [[45, 12], [45, 5], [42, 5]]);
    wirePath(s, sh, 'OE', gndOE, 'GND', [[40, 9], [40, 19]]);

    /* ---- 三根 SPI 信号：绕过芯片底部，各占一条竖线 ---- */
    wirePath(s, u, 'P2.0', sh, 'DS', [[59, 25], [59, 27], [42, 27], [42, 8]]);
    wirePath(s, u, 'P2.1', sh, 'SHCP', [[60, 24], [60, 28], [43, 28], [43, 11]]);
    wirePath(s, u, 'P2.2', sh, 'STCP', [[62, 23], [62, 29], [44, 29], [44, 10]]);

    /* ---- 8 路 LED：阳极并到 VCC 母线，阴极 → 电阻 → 595 输出 ---- */
    const rows = [4, 6, 7, 8, 9, 10, 11, 12];      // Q0 独占一行，Q1..Q7 顺排
    const led = [], rs = [];
    for (let i = 0; i < 8; i++) {
      led.push(place(s, 'led_s', 4, rows[i], { color: i < 4 ? 'red' : 'green' }));
      rs.push(place(s, 'resistor_s', 10, rows[i], { text: '470' }));
      wire(s, led[i], 'K', rs[i], '1');
    }
    /* 阳极母线：相邻阳极直接用一格竖线串起来，形成一条 VCC 竖排 */
    for (let i = 0; i < 7; i++) wire(s, led[i], 'A', led[i + 1], 'A');
    const vccRail = place(s, 'vcc', 1, 0);          // 引脚 (2,4)
    wire(s, vccRail, 'VCC', led[0], 'A');

    /* Q1..Q7 的电阻右端与 595 左列同高，直连 */
    for (let i = 1; i < 8; i++) wire(s, rs[i], '2', sh, 'Q' + i);
    /* Q0 在第 15 脚（右列），从芯片上方绕回最上面那一路 */
    wirePath(s, sh, 'Q0', rs[0], '2', [[40, 7], [40, 3], [14, 3]]);

    s.refresh(); return s;
  },
  /** 外部中断 + 按键 */
  external_int: () => {
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 20, 6);
    mcuPower(s, u);
    const k1 = place(s, 'key', 44, 12), k2 = place(s, 'key', 44, 20);
    const gndK = place(s, 'gnd', 45, 25);          // 两个按键共用的地，就在按键下方
    wire(s, u, 'P3.2', k1, '1'); wire(s, k1, '2', gndK, 'GND');
    wire(s, u, 'P3.3', k2, '1'); wire(s, k2, '2', gndK, 'GND');
    const led = place(s, 'led', 46, 4);
    const r = place(s, 'resistor', 40, 4, { text: '470' });
    const gndL = place(s, 'gnd', 48, 7);   // LED 阴极就地接地（避开下方按键）
    wire(s, u, 'P1.0', r, '1'); wire(s, r, '2', led, 'A'); wire(s, led, 'K', gndL, 'GND');
    s.refresh(); return s;
  },
  /** 最小系统：只有单片机 + 供电 + EA 拉高（学生从这张图起步自己加外设） */
  minimal: () => {
    const s = new Schematic(); s.onStatus = () => { };
    const u = place(s, 'mcu', 24, 6);              // 右列 x=36（VCC/EA），左列 x=24（GND）
    /*
     * 电源符号就近贴在自己的引脚旁，而不是拉到画布左边缘：
     * 拉远之后导线必须绕开芯片，一旦绕不好就会从芯片身上划过去，
     * 或者贴着引脚列跑，看着像"一根线连了八个脚"。
     */
    const vcc = place(s, 'vcc', 35, -2);           // 引脚 (36,2)
    const gnd = place(s, 'gnd', 23, 27);           // 引脚 (24,27)
    wire(s, u, 'VCC', vcc, 'VCC');
    wire(s, u, 'GND', gnd, 'GND');
    // EA 接高电平（使能内部 ROM）；沿芯片右侧 2 格上行，不贴边
    wirePath(s, u, 'EA', vcc, 'VCC', [[38, 15], [38, 2]]);
    s.refresh(); return s;
  }
};

/*
 * 所有预设出口统一包一层"整图整理"。
 *
 * 为什么放在出口而不是逐个 preset 里改：预设是手工排版的，作者算的通道
 * 未必真的互不重叠；一旦某个元件尺寸调整（比如 74HC595 改成功能符号），
 * 原来算好的通道就会撞上。集中在这里做一次 settle()，新增预设自动获得
 * 同样的保证，检查工具（tools/check_*.mjs）拿到的也是整理后的成品。
 */
for (const key of Object.keys(PRESETS)) {
  const raw = PRESETS[key];
  PRESETS[key] = () => {
    const s = raw();
    try { s.settle(); s.refresh(); } catch (e) { console.warn('[preset] settle 失败：' + key, e); }
    return s;
  };
}

