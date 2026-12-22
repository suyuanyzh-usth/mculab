/**
 * bank-junctions.test.mjs — 题库手绘图 T 型交叉结点完整性回归（N+106）
 * 锁定用户反复强调的"并联支路/交叉处必须有结点"：所有导线端点落在另一导线
 * 线段内部的真实 T 型点都必须有 junction，否则电气上没连、视觉上没点。
 * 同时校验电源域正确（无 VCC-GND 短路、LCD VSS/VDD 分离）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Schematic } from '../public/js/schematic/schematic.js';

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };
const P = 'C:/Users/user/WorkBuddy/2026-09-26-10-47-58/mculab/';
const EPS = 0.5;
function onSegInterior(px, py, a, b) {
  if (a.y === b.y && Math.abs(py - a.y) <= EPS) {
    const lo = Math.min(a.x, b.x), hi = Math.max(a.x, b.x);
    return px > lo + EPS && px < hi - EPS;
  }
  if (a.x === b.x && Math.abs(px - a.x) <= EPS) {
    const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y);
    return py > lo + EPS && py < hi - EPS;
  }
  return false;
}

// 从测试夹具读（题库修复快照）
const rows = JSON.parse(fs.readFileSync(P + 'tests/fixtures/bank_all.json', 'utf8'))
  .map(r => ({ id: r.id, title: r.title, schematic_data: r.schematic_data }));

for (const row of rows) {
  const sch = new Schematic(); sch.onStatus = () => {}; sch.loadJSON(JSON.parse(row.schematic_data));
  const jset = new Set(sch.junctions.map(j => j.x + ',' + j.y));
  // 找所有真实 T 型点（本线端点落在另一线内部，非十字直通）
  const missing = [];
  for (let wi = 0; wi < sch.wires.length; wi++) {
    const v = sch.wires[wi].vertices;
    for (let vi = 0; vi < v.length; vi++) {
      const p = v[vi];
      if (p.x === undefined) continue;
      for (let oj = 0; oj < sch.wires.length; oj++) {
        if (oj === wi) continue;
        const ovs = sch.wires[oj].vertices;
        for (let k = 0; k < ovs.length - 1; k++) {
          if (onSegInterior(p.x, p.y, ovs[k], ovs[k + 1])) {
            const prev = v[vi - 1], next = v[vi + 1];
            const through = prev && next && prev.x !== undefined && next.x !== undefined
              && ((prev.x === p.x && next.x === p.x) || (prev.y === p.y && next.y === p.y));
            // 本导线两端都绑在器件引脚（comp）→ 是完整信号线，中间穿过别的线属交叉不连，无需结点
            const bothEndsBound = v.length >= 2 && v[0].comp !== undefined && v[v.length - 1].comp !== undefined;
            if (!through && !bothEndsBound && !jset.has(p.x + ',' + p.y)) missing.push(p.x + ',' + p.y);
          }
        }
      }
    }
  }
  const uniqMissing = [...new Set(missing)];
  ok(uniqMissing.length === 0, `${row.title} 所有 T 型交叉有结点（缺: ${uniqMissing.join(' ')}）`);

  // 电源域正确
  const shortN = sch.netlist.nets.filter(n => n.hasVcc && n.hasGnd).length;
  ok(shortN === 0, `${row.title} 无 VCC-GND 短路`);
  const lcd = sch.parts.find(p => p.type === 'lcd1602');
  if (lcd) {
    const netOf = (name) => { const i = lcd.def.pins.findIndex(p => p.name === name); return i < 0 ? -1 : sch.netlist.netOf(sch.netlist.pinNet, lcd.id, i); };
    const vss = netOf('VSS'), vdd = netOf('VDD');
    ok(vss !== vdd, `${row.title} LCD VSS/VDD 不同网络`);
  }
  // 按键公共端应接地
  const keys = sch.parts.filter(p => p.type === 'key');
  const grounded = keys.filter(k => {
    const i = k.def.pins.findIndex(p => p.name === '1');
    const n = sch.netlist.netOf(sch.netlist.pinNet, k.id, i);
    return sch.netMembers(n).some(x => x.name === 'GND');
  }).length;
  ok(grounded >= keys.length - 1, `${row.title} 按键公共端接地（${grounded}/${keys.length}）`);
}

console.log(`bank-junctions.test.mjs: ${pass} 项通过`);
