/**
 * junction-sim.test.mjs — 接线结点/按键连通性平台修复回归（N+98）
 * 1) 仿真网表必须使用 sch.junctions：经结点连接的两根导线在仿真里也同网
 * 2) 按键是开关：只有另一端确实接低（GND）时才拉低 MCU 引脚；悬空按键按下无效
 * 3) 删除导线：与它相连的结点一并删除（主干还在经过该点时也不能留）
 */
import { CPU8051 } from '../public/js/core/cpu8051.js';
import { CircuitSim } from '../public/js/core/circuit.js';
import { Schematic } from '../public/js/schematic/schematic.js';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? ' → ' + e : '')); } };

try {
  // ---------- 1) 结点进入仿真网表 ----------
  {
    const s = new Schematic(); s.onStatus = () => { };
    const mcu = s.addPart('mcu', 2, 5, { checkOverlap: false });
    const r = s.addPart('resistor', 20, 6, { checkOverlap: false });
    const p0 = mcu.pinGrid(0), pr = r.pinGrid(0);
    s.connectPin({ comp: mcu.id, pin: 0, gx: p0.x, gy: p0.y }, { comp: r.id, pin: 0, gx: pr.x, gy: pr.y });
    s.refresh();
    const w = s.wires[0];
    const seg = w.segments()[0];
    const mx = Math.round((seg.x1 + seg.x2) / 2), my = Math.round((seg.y1 + seg.y2) / 2);
    s.addJunction(mx, my);
    const p1 = mcu.pinGrid(1);
    s.connectPinToPoint({ comp: mcu.id, pin: 1, gx: p1.x, gy: p1.y }, mx, my);
    s.refresh();
    const schNet0 = s.netlist.netOf(s.netlist.pinNet, mcu.id, 0);
    const schNet1 = s.netlist.netOf(s.netlist.pinNet, mcu.id, 1);
    ok('1 原理图网表：经结点连接的两引脚同网', schNet0 !== undefined && schNet0 === schNet1);

    const sim = new CircuitSim();
    sim.setCircuit(s.parts, s.wires, s.junctions);
    const simNet0 = sim.netlist.netOf(sim.netlist.pinNet, mcu.id, 0);
    const simNet1 = sim.netlist.netOf(sim.netlist.pinNet, mcu.id, 1);
    ok('2 仿真网表：同样经结点同网（修复前缺 junctions）', simNet0 !== undefined && simNet0 === simNet1,
      `simNet0=${simNet0} simNet1=${simNet1}`);

    // 删除支路导线：结点必须一并消失（主干仍经过该点）
    const branch = s.wires[s.wires.length - 1];
    const removed = s.removeJunctionsOnWire(branch);
    s.wires = s.wires.filter(x => x !== branch);
    s.refresh();
    ok('3 删除交叉支路导线时结点一并删除', removed === 1 && s.junctions.length === 0,
      `removed=${removed} junctions=${s.junctions.length}`);
    ok('4 主干导线仍保留', s.wires.length === 1);
  }

  // ---------- 2) 按键连通性 ----------
  {
    const s = new Schematic(); s.onStatus = () => { };
    const mcu = s.addPart('mcu', 2, 5, { checkOverlap: false });
    const k1 = s.addPart('key', 30, 5, { checkOverlap: false });
    const g1 = s.addPart('gnd', 30, 12, { checkOverlap: false });
    const k2 = s.addPart('key', 36, 5, { checkOverlap: false });
    const link = (a, ap, b, bp) => {
      const ia = a.def.pins.findIndex(x => x.name === ap), ib = b.def.pins.findIndex(x => x.name === bp);
      const ga = a.pinGrid(ia), gb = b.pinGrid(ib);
      s.connectPin({ comp: a.id, pin: ia, gx: ga.x, gy: ga.y }, { comp: b.id, pin: ib, gx: gb.x, gy: gb.y });
    };
    link(mcu, 'P1.0', k1, '2'); link(k1, '1', g1, 'GND');
    link(mcu, 'P1.1', k2, '2');            // k2 的 1 脚悬空（不接地）
    s.refresh();
    const sim = new CircuitSim(); const cpu = new CPU8051();
    sim.cpu = cpu; sim.setCircuit(s.parts, s.wires, s.junctions); cpu.reset();
    sim.devices.get(k1.id).pressed = true;
    sim.devices.get(k2.id).pressed = true;
    sim.refresh();
    ok('5 接地按键按下：MCU 引脚被拉低', sim.pinLevel(k1, 1) === 0);
    ok('6 悬空按键按下：MCU 引脚不被拉低（物理上未接通）', sim.pinLevel(k2, 1) === 1,
      '实际 pinLevel=' + sim.pinLevel(k2, 1));
    // 断开接地按键的 GND 后：也不应再生效
    sim.devices.get(k1.id).pressed = false; sim.devices.get(k2.id).pressed = false;
  }
  // ---------- 4) 结点跟随：移动器件时压在导线端点上的结点一起移动（N+109） ----------
  {
    const s = new Schematic(); s.onStatus = () => { };
    const mcu = s.addPart('mcu', 20, 20, { checkOverlap: false });
    const key = s.addPart('key', 2, 20, { checkOverlap: false });   // 负坐标Canvas允许，此处用正坐标避免其它干扰
    const g = key.pinGrid(0);
    // 先画导线：从按键 1 脚到自由终点（终点落在 g.x-3），再在该点放结点
    s.connectPinToPoint({ comp: key.id, pin: 0, gx: g.x, gy: g.y }, g.x - 3, g.y);
    const j0 = s.addJunction(g.x - 3, g.y);
    s.refresh();
    const hadJ = s.junctions.some(j => j.x === g.x - 3 && j.y === g.y);
    s.moveParts([key.id], 0, -2);
    const movedJ = s.junctions.some(j => j.x === g.x - 3 && j.y === g.y - 2);
    ok('7 移动器件时结点跟随导线端点（不脱开）', hadJ && movedJ,
      'hadJ=' + hadJ + ' movedJ=' + movedJ + ' junctions=' + JSON.stringify(s.junctions));
  }
  // ---------- 5) 负坐标器件可移动（N+109） ----------
  {
    const s = new Schematic(); s.onStatus = () => { };
    const k = s.addPart('key', -8, 15, { checkOverlap: false });
    s.moveParts([k.id], 0, -1);
    ok('8 负坐标器件可拖动（旧 nx<0 拦截 bug）', k.y === 14, 'y=' + k.y);
  }

  // ---------- 6) 加载原理图必须恢复结点（N+110 致命bug：加载丢结点→用户永远看不到） ----------
  {
    const s = new Schematic(); s.onStatus = () => { };
    const a = s.addPart('mcu', 10, 10, { checkOverlap: false });
    const b = s.addPart('resistor', 20, 10, { checkOverlap: false });
    const pa = a.pinGrid(0), pb = b.pinGrid(0);
    s.connectPin({ comp: a.id, pin: 0, gx: pa.x, gy: pa.y }, { comp: b.id, pin: 0, gx: pb.x, gy: pb.y });
    s.refresh();
    const w = s.wires[0], seg = w.segments()[0];
    const mx = Math.round((seg.x1 + seg.x2) / 2), my = Math.round((seg.y1 + seg.y2) / 2);
    s.addJunction(mx, my);
    const saved = JSON.stringify(s.toJSON());
    ok('9 保存数据含结点', JSON.parse(saved).junctions.length === 1);
    // 模拟"加载"：只 restoreJunctions 也必须恢复（loadPresetData 走的路径）
    const s2 = new Schematic(); s2.onStatus = () => { };
    s2.restoreJunctions(JSON.parse(saved));
    ok('10 加载原理图恢复结点（loadPresetData 漏加载bug）', s2.junctions.length === 1,
      '实际 ' + s2.junctions.length);
    // 完整 loadJSON 也要恢复
    const s3 = new Schematic(); s3.onStatus = () => { };
    s3.loadJSON(JSON.parse(saved));
    ok('11 loadJSON 恢复结点', s3.junctions.length === 1);
  }
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
