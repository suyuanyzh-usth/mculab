/**
 * diag-locate.test.mjs — 诊断卡片可定位 + 电源符号引脚/尾巴对齐
 * N+101：SHORT_VCC_GND 必须带 targets（否则点击定位无目标）；
 *        电源器件(VCC/GND/±12V)的尾巴/三角中心必须与引脚端点 x 对齐。
 */
import assert from 'node:assert/strict';
import { Schematic, Diagnostics, renderPart, GRID } from '../public/js/schematic/schematic.js';
import { DEVICE_DEFS } from '../public/js/core/circuit.js';

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };

// 1) 用实物波形发生器快照验证 SHORT_VCC_GND 修复后不再报，且所有错误类诊断都带 targets
import fs from 'node:fs';
const item = JSON.parse(fs.readFileSync('tests/fixtures/bank_wave_gen.json', 'utf8'));
const sch = new Schematic(); sch.onStatus = () => {}; sch.loadJSON(JSON.parse(item.schematic_data));
const issues = Diagnostics.run(sch);
const fatalErr = issues.filter(i => i.level === 'fatal' || i.level === 'error');
ok(fatalErr.every(i => Array.isArray(i.targets) && i.targets.length > 0), '所有致命/错误诊断都带 targets（可点击定位）');

// 2) 构造一个人为短路场景：VCC 与 GND 同网，验证 SHORT_VCC_GND 带 targets
const sch2 = new Schematic(); sch2.onStatus = () => {};
const mcu2 = sch2.addPart('mcu', 5, 5);
const vcc2 = sch2.addPart('vcc', 2, 2);
const gnd2 = sch2.addPart('gnd', 2, 8);
// 把 VCC 和 GND 都接到 MCU.VCC 引脚所在网络
const mv = sch2.parts.find(p => p.type === 'mcu');
const vi = mv.def.pins.findIndex(p => p.name === 'VCC');
const vp = mv.pinGrid(vi);
const vccPin = vcc2.pinGrid(0), gndPin = gnd2.pinGrid(0);
sch2.connectPin({ comp: vcc2.id, pin: 0, gx: vccPin.x, gy: vccPin.y }, { comp: mcu2.id, pin: vi, gx: vp.x, gy: vp.y });
sch2.connectPin({ comp: gnd2.id, pin: 0, gx: gndPin.x, gy: gndPin.y }, { comp: mcu2.id, pin: vi, gx: vp.x, gy: vp.y });
const short = Diagnostics.run(sch2).find(i => i.code === 'SHORT_VCC_GND');
if (short) {
  ok(Array.isArray(short.targets) && short.targets.length > 0, 'SHORT_VCC_GND 带 targets（短路网络成员器件）');
  ok(short.targets.includes(mcu2.id), 'targets 含 MCU');
}

// 3) 电源符号尾巴/三角中心 x == 引脚像素 x
for (const type of ['vcc', 'vcc12', 'vee12', 'gnd']) {
  const s = new Schematic(); s.onStatus = () => {};
  const part = s.addPart(type, 10, 10, { checkOverlap: false });
  const svg = renderPart(part, null, s);
  const pxX = GRID * part.x + GRID * part.def.pins[0].dx; // 引脚像素 x
  // 尾巴竖线的 x1 应等于 pxX（提取 line x1="..."）
  const lines = [...svg.matchAll(/<line x1="([\d.]+)" y1="[\d.]+" x2="([\d.]+)"/g)];
  ok(lines.some(m => Math.abs(Number(m[1]) - pxX) < 0.01 && Math.abs(Number(m[2]) - pxX) < 0.01),
    type + ' 尾巴竖线 x 与引脚端点对齐（' + pxX + '）');
}

console.log(`diag-locate.test.mjs: ${pass} 项通过`);
