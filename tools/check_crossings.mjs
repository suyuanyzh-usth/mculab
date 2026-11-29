/**
 * check_crossings.mjs — 导线交叉 / T 型接点统计
 * ------------------------------------------------------------------
 * check_layout.mjs 管的是"硬错误"（穿件、斜线、悬空端……），
 * 这里统计两类"能连上但看着容易误会"的情况：
 *   1. 两条不同网络的导线十字交叉（图上不画点，但学生会以为连上了）；
 *   2. 一条导线的端点落在另一条导线中段（T 型），网表其实并不连通。
 *
 * 用法：node tools/check_crossings.mjs [预设名...]
 */
import { PRESETS } from '../public/js/schematic/schematic.js';

const EPS = 1e-6;
const inRange = (v, a, b) => v > Math.min(a, b) + EPS && v < Math.max(a, b) - EPS;

function scan(name) {
  const sch = PRESETS[name]();
  const segs = [];
  for (const w of sch.wires) {
    const v = w.vertices;
    for (let i = 0; i + 1 < v.length; i++) segs.push({ w: w.id, a: v[i], b: v[i + 1] });
  }
  const crosses = [];
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s = segs[i], t = segs[j];
      if (s.w === t.w) continue;
      const sv = s.a.x === s.b.x, tv = t.a.x === t.b.x;
      if (sv === tv) continue;
      const vs = sv ? s : t, hs = sv ? t : s;
      if (inRange(hs.a.y, vs.a.y, vs.b.y) && inRange(vs.a.x, hs.a.x, hs.b.x)) {
        crosses.push(`(${vs.a.x},${hs.a.y})`);
      }
    }
  }
  const tees = [];
  for (const a of sch.wires) {
    for (const p of [a.vertices[0], a.vertices[a.vertices.length - 1]]) {
      for (const o of sch.wires) {
        if (o === a) continue;
        for (const s of segs) {
          if (s.w !== o.id) continue;
          if (s.a.x === s.b.x && p.x === s.a.x && inRange(p.y, s.a.y, s.b.y)) tees.push(`(${p.x},${p.y})`);
          else if (s.a.y === s.b.y && p.y === s.a.y && inRange(p.x, s.a.x, s.b.x)) tees.push(`(${p.x},${p.y})`);
        }
      }
    }
  }
  return { name, wires: sch.wires.length, crosses, tees: [...new Set(tees)] };
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PRESETS);
console.log('\n===== 导线交叉 / T 型接点 =====\n');
let total = 0;
for (const n of names) {
  if (!PRESETS[n]) { console.log(`  [SKIP] 未知预设 ${n}`); continue; }
  const r = scan(n);
  total += r.crosses.length + r.tees.length;
  const tag = (r.crosses.length + r.tees.length) ? 'WARN' : 'OK  ';
  console.log(`  [${tag}] ${n}  （${r.wires} 条导线）`);
  for (const c of r.crosses.slice(0, 6)) console.log(`         · 交叉点在 ${c}`);
  if (r.crosses.length > 6) console.log(`         · …… 另有 ${r.crosses.length - 6} 处交叉`);
  for (const t of r.tees.slice(0, 6)) console.log(`         · T 型端点 ${t} 落在别的导线中段（图上看像连着，网表没连）`);
  if (r.tees.length > 6) console.log(`         · …… 另有 ${r.tees.length - 6} 处 T 型`);
}
console.log(`\n合计：${total}\n`);
