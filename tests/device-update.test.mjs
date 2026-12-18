/**
 * device-update.test.mjs — 端子对齐/LCD1602高度/LCD12864/排阻命名
 */
import { DEVICE_DEFS, PORT_PREFIX } from '../public/js/core/circuit.js';
import { Schematic, Part, renderPart, PRESETS } from '../public/js/schematic/schematic.js';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

try {
  // LCD1602 显示区只容 2 行（56px）
  const l2 = new Part('lcd1602', 2, 2);
  const s2 = renderPart(l2, null, null);
  const h2 = Number(s2.match(/height="(\d+)" rx="2" fill="#9fdb8a"/)?.[1] || 0);
  ok('1 LCD1602 屏幕高度 56px(2行)', h2 === 56, String(h2));
  ok('2 LCD1602 显示 2 行', (s2.match(/font-size="12" font-weight="400"/g) || []).length === 2);

  // LCD12864：4 行 + PSB 引脚 + 端口前缀
  const l28 = new Part('lcd12864', 2, 20);
  const s28 = renderPart(l28, null, null);
  ok('3 LCD12864 器件已注册', !!DEVICE_DEFS.lcd12864 && DEVICE_DEFS.lcd12864.label === 'LCD12864');
  ok('4 LCD12864 端口前缀 LCD', PORT_PREFIX.lcd12864 === 'LCD');
  ok('5 LCD12864 有 PSB 引脚', DEVICE_DEFS.lcd12864.pins.some(p => p.name === 'PSB'));
  const h28 = Number(s28.match(/height="(\d+)" rx="2" fill="#9fdb8a"/)?.[1] || 0);
  ok('6 LCD12864 屏幕高度 98px(4行)', h28 === 98, String(h28));
  ok('7 LCD12864 显示 4 行', (s28.match(/font-size="12" font-weight="400"/g) || []).length === 4);

  // 排阻：默认纯阻值标注、count 属性、图形中间、加粗
  ok('8 排阻默认 text 为空、count=8', DEVICE_DEFS.resistor_net.props.text === '' && DEVICE_DEFS.resistor_net.props.count === 8);
  const rn = new Part('resistor_net', 10, 10);
  const sr = renderPart(rn, null, null);
  ok('9 排阻标注为 1kΩ(不带×N)', /fill="#5a6474">1kΩ</.test(sr), sr.match(/fill="#5a6474">([^<]*)</)?.[1]);
  ok('10 排阻标注居中(text-anchor=middle)', sr.includes('text-anchor="middle" font-size="8" font-weight="700" fill="#5a6474"'));
  ok('11 器件名称黑体加粗', /data-part="[^"]+" font-weight="700"/.test(sr));
  rn.props.count = 4; rn.props.ohm = 220;
  const sr2 = renderPart(rn, null, null);
  ok('12 count/ohm 改后标注 220Ω', /fill="#5a6474">220Ω</.test(sr2));

  // 端子缩小：本体高 1 格、引脚在左上角 (0,0)
  ok('13 端子本体高 1 格', DEVICE_DEFS.terminal.h === 1);
  ok('14 端子引脚落在左上角(0,0)', DEVICE_DEFS.terminal.pins[0].dx === 0 && DEVICE_DEFS.terminal.pins[0].dy === 0);

  // 连续引脚放端子：本体 1 格可紧贴、导线水平等长
  const s = new Schematic(); s.onStatus = () => { };
  const u = s.addPart('mcu', 2, 5, { checkOverlap: false });
  const lens = [];
  for (const nm of ['P0.4', 'P0.5', 'P0.6']) {
    const pi = u.def.pins.findIndex(p => p.name === nm), pg = u.pinGrid(pi);
    const t = s.addPart('terminal', 14, pg.y, { checkOverlap: false });  // 同列、引脚同行
    const tg = t.pinGrid(0);
    const w = s.connectPin({ comp: u.id, pin: pi, gx: pg.x, gy: pg.y }, { comp: t.id, pin: 0, gx: tg.x, gy: tg.y });
    lens.push({ horiz: w.vertices[0].y === w.vertices[1].y, len: Math.abs(w.vertices[1].x - w.vertices[0].x) });
  }
  ok('15 连续引脚端子导线水平等长并列', lens.every(x => x.horiz) && new Set(lens.map(x => x.len)).size === 1);

  // UA741 管脚排列与 Proteus 参考图一致：3(+)左上、2(-)左下、7(V+)顶、4/1/5 底、6(OUT)右
  const od = DEVICE_DEFS.opamp741;
  const pinOf = (n) => od.pins.find(p => p.name === n);
  ok('16 UA741 IN+(3) 在左上、IN-(2) 在左下', pinOf('IN+').num === 3 && pinOf('IN+').dy < pinOf('IN-').dy);
  ok('17 UA741 V+(7) 在顶部', pinOf('V+').side === 'top');
  ok('18 UA741 V-(4)/OA(1)/OB(5) 在底部', ['V-','OA','OB'].every(n => pinOf(n)?.side === 'bottom'));
  ok('19 UA741 OUT(6) 在右侧', pinOf('OUT').side === 'right' && pinOf('OUT').num === 6);

  // DAC 预设布局：电气连通 + 交叉显著减少
  const dp = PRESETS.dac_wave();
  const crossings = dp.wires.reduce((a, w) => a + (w.crossings || 0), 0);
  const dacp = dp.parts.find(p => p.type === 'dac0832'), opp = dp.parts.find(p => p.type === 'opamp741');
  const net = dp.netlist;
  const nA = net.netOf(net.pinNet, dacp.id, dacp.def.pins.findIndex(p => p.name === 'DI0'));
  const mcuP = dp.parts.find(p => p.type === 'mcu');
  const nB = net.netOf(net.pinNet, mcuP.id, mcuP.def.pins.findIndex(p => p.name === 'P2.0'));
  ok('20 DAC预设 P2.0→DAC.DI0 连通', nA !== undefined && nA === nB);
  const nI = net.netOf(net.pinNet, dacp.id, dacp.def.pins.findIndex(p => p.name === 'IOUT1'));
  const nO = net.netOf(net.pinNet, opp.id, opp.def.pins.findIndex(p => p.name === 'IN-'));
  ok('21 DAC预设 IOUT1→运放IN- 连通', nI !== undefined && nI === nO);
  // 用户要求：局部电路用正常导线、不滥用端子；T型分叉放结点
  ok('22 DAC预设零接线端子(全正常导线)', dp.parts.filter(p => p.type === 'terminal').length === 0);
  ok('23 DAC预设含接线结点(晶振/VREF分叉)', dp.junctions.length >= 2, '结点=' + dp.junctions.length);
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
