/**
 * circuit-edit.test.mjs — 编辑交互的底层不变量
 * 1) Proteus 式端子：端子经导线接到引脚后同网络
 * 2) 移动器件：端点跟随引脚、电气连通不变、远端拐点不被整图重排
 */
import { Schematic } from '../public/js/schematic/schematic.js';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

try {
  // 1) 端子经导线连接
  const s1 = new Schematic(); s1.onStatus = () => { };
  const mcu = s1.addPart('mcu', 2, 5, { checkOverlap: false });
  const t = s1.addPart('terminal', 20, 10, { checkOverlap: false });
  const pa = mcu.pinGrid(0), pt = t.pinGrid(0);
  s1.connectPin({ comp: mcu.id, pin: 0, gx: pa.x, gy: pa.y }, { comp: t.id, pin: 0, gx: pt.x, gy: pt.y });
  s1.refresh();
  const n1 = s1.netlist.netOf(s1.netlist.pinNet, mcu.id, 0);
  const n2 = s1.netlist.netOf(s1.netlist.pinNet, t.id, 0);
  ok('1 端子经导线与引脚同网', n1 !== undefined && n1 === n2);
  ok('2 端子默认未绑定端口名（待双击定义）', !t.props.bind);

  // 2) 移动器件：端点跟随 + 连通不变 + 远端拐点不动
  const s2 = new Schematic(); s2.onStatus = () => { };
  const a = s2.addPart('mcu', 2, 5, { checkOverlap: false });
  const b = s2.addPart('resistor', 20, 5, { checkOverlap: false });
  const wa = a.pinGrid(0), wb = b.pinGrid(0);
  const w = s2.connectPin({ comp: a.id, pin: 0, gx: wa.x, gy: wa.y }, { comp: b.id, pin: 0, gx: wb.x, gy: wb.y });
  const far = w.vertices.filter(v => !v.comp).slice(0, 2).map(v => [v.x, v.y]);
  const netBefore = s2.netlist.netOf(s2.netlist.pinNet, a.id, 0);
  b.x = 24; b.y = 8;
  const nb = b.pinGrid(0);
  s2.rebindWireEndpoints([b.id]);
  s2.refresh();
  const endB = w.vertices.find(v => v.comp === b.id);
  ok('3 端点跟随移动到新引脚', endB && endB.x === nb.x && endB.y === nb.y, JSON.stringify(endB) + ' vs ' + JSON.stringify(nb));
  const netAfter = s2.netlist.netOf(s2.netlist.pinNet, a.id, 0);
  const netB = s2.netlist.netOf(s2.netlist.pinNet, b.id, 0);
  ok('4 移动后电气仍连通', netAfter !== undefined && netAfter === netB);
  const farAfter = w.vertices.filter(v => !v.comp).slice(0, 2).map(v => [v.x, v.y]);
  ok('5 远端拐点未被整图重排', JSON.stringify(far) === JSON.stringify(farAfter), JSON.stringify(far) + ' → ' + JSON.stringify(farAfter));
  const diagonal = w.vertices.slice(1).some((v, i) => {
    const p = w.vertices[i];
    return v.x !== p.x && v.y !== p.y;
  });
  ok('6 导线保持正交无斜段', !diagonal);
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
