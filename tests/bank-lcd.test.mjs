/**
 * bank-lcd.test.mjs — 题库「LCD1602 显示」题必须能编译并显示 Welcome
 * ==================================================================
 * 该题曾三重损坏：① 起始代码函数名拼错（LCD_Init/ckeck_busy）编译失败；
 * ② 手绘原理图 D4 数据线断头、RS/RW/E 三根控制线没接 MCU；③ 并联支路无结点。
 * 本用例锁定修复后的正确状态，防止回归。
 */
import fs from 'node:fs';
import path from 'node:path';
import { CPU8051 } from '../public/js/core/cpu8051.js';
import { CircuitSim } from '../public/js/core/circuit.js';
import { Schematic } from '../public/js/schematic/schematic.js';
import { Compiler } from '../server/compile.js';

const ROOT = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? ' → ' + e : '')); } };

// 题库种子里没有这道题（它是教师手绘发布），用随库附带的快照 JSON 作为权威数据
const SNAP = path.join(ROOT, 'tests', 'fixtures', 'bank_lcd1602.json');
try {
  const item = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  ok('题库快照含 LCD1602 题', item && item.id === 'bank_mxpgb6d3');

  const sch = new Schematic(); sch.onStatus = () => { };
  sch.loadJSON(JSON.parse(item.schematic_data));
  const lcd = sch.parts.find(p => p.type === 'lcd1602');
  const mcu = sch.parts.find(p => p.type === 'mcu');
  ok('图含 LCD1602 与 MCU', !!lcd && !!mcu);

  // 接线：D0~D7 全部到 P0，RS=P2.7 RW=P2.1 E=P2.6
  const conn = {};
  for (const nm of ['D0','D1','D2','D3','D4','D5','D6','D7','RS','RW','E']) {
    const i = lcd.def.pins.findIndex(p => p.name === nm);
    const n = sch.netlist.netOf(sch.netlist.pinNet, lcd.id, i);
    conn[nm] = sch.netMembers(n).filter(x => x.comp === mcu.id).map(x => x.name)[0] || '';
  }
  ok('数据总线 D0~D7 全接 P0（含 D4）', [0,1,2,3,4,5,6,7].every(i => conn['D'+i] === 'P0.'+i), JSON.stringify(conn));
  ok('控制线 RS=P2.7 RW=P2.1 E=P2.6', conn.RS==='P2.7' && conn.RW==='P2.1' && conn.E==='P2.6', JSON.stringify(conn));
  ok('并联支路有结点（晶振地+V0分压）', sch.junctions.length >= 2, 'junctions=' + sch.junctions.length);

  // 编译起始代码
  const compiler = new Compiler();
  const cr = await compiler.compile(item.starter);
  ok('起始代码编译成功', cr.ok && (cr.hex||'').length > 0, JSON.stringify(cr.errors||[]).slice(0,200));
  if (cr.ok) {
    const sim = new CircuitSim(sch.netlist); const cpu = new CPU8051({ fosc: 11059200 });
    sim.cpu = cpu; sim.setCircuit(sch.parts, sch.wires, sch.junctions);
    cpu.loadHex(cr.hex); cpu.pc = 0;
    const st = sim.devices.get(lcd.id);
    let best = '', maxCmd = 0;
    for (let i = 0; i < 12; i++) {
      sim.run(1000000);
      const t = Array.from(st.ctrl.ddram.slice(0,32)).map(b => (b>=32&&b<127)?String.fromCharCode(b):' ').join('').trim();
      if (t.length > best.length) best = t;
      maxCmd = Math.max(maxCmd, (st.ctrl.log||[]).filter(x => x.t==='cmd').length);
    }
    ok('读忙不死循环（命令数正常）', maxCmd < 1000, 'maxCmd=' + maxCmd);
    ok('显示 "Welcome"', best.includes('Welcome'), 'DDRAM="' + best + '"');
  }
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
