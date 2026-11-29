/**
 * check_layout.mjs — 原理图预设版面检查（离线，不需要浏览器）
 * ------------------------------------------------------------------
 * 检查项（全部是"学生一眼就能看出不对"的硬错误）：
 *   1. 元件包围盒互不重叠；
 *   2. 导线每段都横平竖直（无斜线）；
 *   3. 导线不能穿过任何元件内部（压线/穿件）；
 *   4. 导线两端都必须落在引脚上（不能有悬空端）；
 *   5. 不同元件的引脚不能落在同一格点（会画出假连接，且网表并不连通）；
 *   6. 导线端点不能落在另一条导线的中间（同样是"看着连着、其实没连"）。
 *
 * 用法：node tools/check_layout.mjs [预设名...]
 */
import { PRESETS } from '../public/js/schematic/schematic.js';

const EPS = 1e-6;

function bboxOf(p) { return { x: p.x, y: p.y, w: p.w, h: p.h, label: p.label, id: p.id }; }
function inside(bb, x, y, eps = EPS) {
  return x > bb.x + eps && x < bb.x + bb.w - eps && y > bb.y + eps && y < bb.y + bb.h - eps;
}
function inRange(v, a, b, eps = EPS) { return v > Math.min(a, b) + eps && v < Math.max(a, b) - eps; }

function checkPreset(name) {
  const sch = PRESETS[name]();
  const bad = [];
  const boxes = sch.parts.map(bboxOf);

  // 1. 元件重叠
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
        bad.push(`元件重叠：${a.label}(${a.x},${a.y},${a.w}×${a.h}) 与 ${b.label}(${b.x},${b.y},${b.w}×${b.h})`);
      }
    }
  }

  // 5. 引脚重合（不同元件）
  const pinAt = new Map();
  for (const p of sch.parts) {
    for (let i = 0; i < p.def.pins.length; i++) {
      const g = p.pinGrid(i);
      const k = g.x + ',' + g.y;
      const prev = pinAt.get(k);
      if (prev && prev.id !== p.id) bad.push(`引脚重合：${prev.label}.${prev.name} 与 ${p.label}.${g.name} 都在 (${k})`);
      else pinAt.set(k, { id: p.id, label: p.label, name: g.name });
    }
  }

  for (const w of sch.wires) {
    const vs = w.vertices;
    // 4. 悬空端
    for (const v of [vs[0], vs[vs.length - 1]]) {
      if (!v || !v.comp) bad.push(`导线有悬空端点 (${v && v.x},${v && v.y})`);
    }
    for (let i = 0; i + 1 < vs.length; i++) {
      const a = vs[i], b = vs[i + 1];
      // 2. 斜线
      if (a.x !== b.x && a.y !== b.y) bad.push(`斜线段 (${a.x},${a.y})→(${b.x},${b.y})`);
      // 3. 穿件
      for (const bb of boxes) {
        if (a.x === b.x) {
          const xOk = a.x > bb.x + EPS && a.x < bb.x + bb.w - EPS;
          const yOverlap = Math.max(Math.min(a.y, b.y), bb.y) < Math.min(Math.max(a.y, b.y), bb.y + bb.h) - EPS;
          if (xOk && yOverlap) bad.push(`导线穿过 ${bb.label} 内部：竖线 x=${a.x} y=${Math.min(a.y, b.y)}..${Math.max(a.y, b.y)}`);
        } else {
          const yOk = a.y > bb.y + EPS && a.y < bb.y + bb.h - EPS;
          const xOverlap = Math.max(Math.min(a.x, b.x), bb.x) < Math.min(Math.max(a.x, b.x), bb.x + bb.w) - EPS;
          if (yOk && xOverlap) bad.push(`导线穿过 ${bb.label} 内部：横线 y=${a.y} x=${Math.min(a.x, b.x)}..${Math.max(a.x, b.x)}`);
        }
      }
      // 6. 端点压在别的导线中段
      for (const other of sch.wires) {
        if (other === w) continue;
        const ovs = other.vertices;
        for (const v of [vs[0], vs[vs.length - 1]]) {
          if (v.comp) continue;
          for (let k = 0; k + 1 < ovs.length; k++) {
            const c = ovs[k], d = ovs[k + 1];
            if (c.x === d.x === v.x && inRange(v.y, c.y, d.y)) bad.push(`端点 (${v.x},${v.y}) 落在另一条导线中段（看着连着其实没连）`);
            if (c.y === d.y === v.y && inRange(v.x, c.x, d.x)) bad.push(`端点 (${v.x},${v.y}) 落在另一条导线中段（看着连着其实没连）`);
          }
        }
      }
    }
  }
  return { name, parts: sch.parts.length, wires: sch.wires.length, bad };
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PRESETS);
let total = 0;
console.log('\n===== 原理图预设版面检查 =====\n');
for (const n of names) {
  if (!PRESETS[n]) { console.log(`  [SKIP] 未知预设 ${n}`); continue; }
  const r = checkPreset(n);
  total += r.bad.length;
  const tag = r.bad.length ? 'FAIL' : 'PASS';
  console.log(`  [${tag}] ${n}  （${r.parts} 个元件 / ${r.wires} 条导线）`);
  for (const b of r.bad.slice(0, 8)) console.log(`         · ${b}`);
  if (r.bad.length > 8) console.log(`         · …… 另有 ${r.bad.length - 8} 条`);
}
console.log(`\n合计问题：${total}\n`);
process.exit(total === 0 ? 0 : 1);
