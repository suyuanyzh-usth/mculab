/**
 * device-update.test.mjs — 端子对齐/LCD1602高度/LCD12864/排阻命名
 */
import { DEVICE_DEFS, PORT_PREFIX } from '../public/js/core/circuit.js';
import { Schematic, Part, renderPart } from '../public/js/schematic/schematic.js';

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

  // 端子对齐：Proteus 式放置让端子引脚与起点引脚同行
  const s = new Schematic(); s.onStatus = () => { };
  const u = s.addPart('mcu', 2, 5, { checkOverlap: false });
  const pi = u.def.pins.findIndex(p => p.name === 'P0.4');
  const pg = u.pinGrid(pi);
  const t = s.addPart('terminal', pg.x + 8, pg.y - 1, { checkOverlap: false });
  const tg = t.pinGrid(0);
  const w = s.connectPin({ comp: u.id, pin: pi, gx: pg.x, gy: pg.y }, { comp: t.id, pin: 0, gx: tg.x, gy: tg.y });
  s.refresh();
  ok('13 端子引脚与起点引脚同行', pg.y === tg.y);
  ok('14 导线水平(两点同y、无弯折)', w.vertices.length === 2 && w.vertices[0].y === w.vertices[1].y);
  const n1 = s.netlist.netOf(s.netlist.pinNet, u.id, pi);
  const n2 = s.netlist.netOf(s.netlist.pinNet, t.id, 0);
  ok('15 端子与引脚同网', n1 !== undefined && n1 === n2);
} catch (e) {
  ok('测试异常', false, e.stack || e.message);
}
console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
