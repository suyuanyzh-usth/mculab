/**
 * lcd-busy.test.mjs — LCD1602 标准读忙程序（check_busy / while(dt&0x80)）必须能跑通
 * ==================================================================
 * 教材 Proteus 例程普遍用 `while(dt & 0x80)` 等 HD44780 的 BF 忙标志。
 * 平台仿真此前不输出 BF，P0 悬空读成 0xFF（D7=1）→ check_busy 死循环，
 * 字符一个也写不进去。仿真内核已修：读状态时把 D7 所连 CPU 引脚拉低（BF=0），
 * 写状态恢复，且不污染随后写入的命令/数据。本用例锁定该能力，防止回归。
 *
 * 图：题库 LCD1602 题的正确接线（P0=D0~D7，RS=P2.7、RW=P2.1、E=P2.6）。
 * 代码：教材原版（含 check_busy），预编译为 public/hex/lcd_busy.hex。
 */
import fs from 'node:fs';
import path from 'node:path';
import { CPU8051 } from '../public/js/core/cpu8051.js';
import { CircuitSim } from '../public/js/core/circuit.js';
import { Schematic } from '../public/js/schematic/schematic.js';

const ROOT = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

try {
  const hex = fs.readFileSync(path.join(ROOT, 'public', 'hex', 'lcd_busy.hex'), 'utf8');
  const schJson = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'lcd_busy_sch.json'), 'utf8');
  const sch = new Schematic(); sch.onStatus = () => { }; sch.loadJSON(JSON.parse(schJson));
  const lcd = sch.parts.find(p => p.type === 'lcd1602');
  ok('测试图含 LCD1602', !!lcd);

  // 核对关键接线：D0~D7=P0.0~P0.7，RS=P2.7、RW=P2.1、E=P2.6
  const mcu = sch.parts.find(p => p.type === 'mcu');
  const conn = {};
  for (const nm of ['D0','D1','D2','D3','D4','D5','D6','D7','RS','RW','E']) {
    const i = lcd.def.pins.findIndex(p => p.name === nm);
    const n = sch.netlist.netOf(sch.netlist.pinNet, lcd.id, i);
    conn[nm] = sch.netMembers(n).filter(x => x.comp === mcu.id).map(x => x.name)[0] || '';
  }
  ok('数据总线 D0~D7 接 P0.0~P0.7', [0,1,2,3,4,5,6,7].every(i => conn['D'+i] === 'P0.'+i), JSON.stringify(conn));
  ok('RS=P2.7、RW=P2.1、E=P2.6', conn.RS==='P2.7' && conn.RW==='P2.1' && conn.E==='P2.6');

  const cpu = new CPU8051(), sim = new CircuitSim();
  sim.setCircuit(sch.parts, sch.wires, sch.junctions); sim.cpu = cpu; sim.rebuild();
  const r = cpu.loadHex(hex); ok('HEX 载入', r.loaded > 0); sim.refresh();
  const st = sim.devices.get(lcd.id);

  let best = '', maxCmd = 0;
  for (let i = 0; i < 10_000_000; i += 8000) {
    sim.run(8000); sim.refresh();
    const t = Array.from(st.ctrl.ddram.slice(0, 32)).map(b => (b >= 32 && b < 127) ? String.fromCharCode(b) : ' ').join('').trim();
    if (t.length > best.length) best = t;
    maxCmd = Math.max(maxCmd, st.ctrl.log.filter(x => x.t === 'cmd').length);
  }
  ok('check_busy 不死循环（命令数正常，非百万级）', maxCmd < 1000, 'maxCmd=' + maxCmd);
  ok('标准读忙程序显示 "Welcome"', best.includes('Welcome'), 'DDRAM="' + best + '"');
  ok('显示已开启', st.ctrl.displayOn === true);
  ok('无未定义操作码', (cpu.undefinedOpcode || []).length === 0);
} catch (e) {
  ok('测试执行异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
