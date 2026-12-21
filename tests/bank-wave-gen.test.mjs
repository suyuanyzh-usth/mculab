/**
 * bank-wave-gen.test.mjs — 题库「实物波形发生器」接线正确 + 仿真出连续波形
 * ======================================================================
 * 该题是 LCD 题 + DAC 波形发生器题的结合，多次平台改造（端子/结点画法重定义）
 * 导致 DI0~DI3 数据线断头、LCD.VSS 误接 VCC（SHORT_VCC_GND）、IOUT1 悬空，
 * 仿真无波形。本用例锁定修复后状态，防止回归。
 */
import fs from 'node:fs';
import path from 'node:path';
import { CPU8051 } from '../public/js/core/cpu8051.js';
import { CircuitSim } from '../public/js/core/circuit.js';
import { Schematic, Diagnostics } from '../public/js/schematic/schematic.js';
import { Compiler } from '../server/compile.js';

const ROOT = path.resolve(import.meta.dirname, '..');
let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? ' → ' + e : '')); } };

const SNAP = path.join(ROOT, 'tests', 'fixtures', 'bank_wave_gen.json');
const item = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
ok('题库快照含实物波形发生器题', item && item.id === 'bank_mxvya3hf');

const sch = new Schematic(); sch.onStatus = () => { };
sch.loadJSON(JSON.parse(item.schematic_data));
const mcu = sch.parts.find(p => p.type === 'mcu');
const dac = sch.parts.find(p => p.type === 'dac0832');
const osc = sch.parts.find(p => p.type === 'oscillo');
ok('图含 MCU / DAC0832 / 示波器', !!mcu && !!dac && !!osc);

// DI0~DI7 全接 P1.0~P1.7（程序用 P1 输出）
const conn = {};
for (let b = 0; b < 8; b++) {
  const i = dac.def.pins.findIndex(p => p.name === 'DI' + b);
  const n = sch.netlist.netOf(sch.netlist.pinNet, dac.id, i);
  conn['DI' + b] = sch.netMembers(n).filter(x => x.comp === mcu.id).map(x => x.name)[0] || '';
}
ok('DAC DI0~DI7 全接 P1.0~P1.7', [0,1,2,3,4,5,6,7].every(b => conn['DI'+b] === 'P1.'+b), JSON.stringify(conn));

// 无电源-地短路
const issues = Diagnostics.run(sch);
ok('诊断无 SHORT_VCC_GND', !issues.some(i => i.code === 'SHORT_VCC_GND'), issues.map(i=>i.code).join(','));

// IOUT1 接示波器 CHB
const ioIdx = dac.def.pins.findIndex(p => p.name === 'IOUT1');
const ioNet = sch.netlist.netOf(sch.netlist.pinNet, dac.id, ioIdx);
ok('DAC IOUT1 接示波器 CHB', sch.netMembers(ioNet).some(x => x.comp === osc.id && x.name === 'CHB'));

// 编译 + 仿真：CHA/CHB 各 >50 个电平（连续波形，非 1 个电平的死图）
const cr = await new Compiler().compile(item.starter);
ok('起始代码编译成功', cr.ok && (cr.hex||'').length > 0, JSON.stringify(cr.errors||[]).slice(0,200));
if (cr.ok) {
  const sim = new CircuitSim(); const cpu = new CPU8051({ fosc: 11059200 });
  sim.cpu = cpu; sim.setCircuit(sch.parts, sch.wires, sch.junctions);
  cpu.loadHex(cr.hex); cpu.pc = 0;
  const st = sim.devices.get(osc.id);
  sim.run(800000);
  const uniq = (buf, head, n) => { const s = new Set(); const cap = buf.length; const start = (head - n + cap*2) % cap; for (let i=0;i<n;i++) s.add(buf[(start+i)%cap].toFixed(2)); return s.size; };
  const cha = uniq(st.buf[0], st.head, 2000), chb = uniq(st.buf[1], st.head, 2000);
  ok('CHA 连续波形（>50 电平，非死图）', cha > 50, 'CHA=' + cha);
  ok('CHB 连续波形（>50 电平，非死图）', chb > 50, 'CHB=' + chb);
}

console.log(`bank-wave-gen.test.mjs: ${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
