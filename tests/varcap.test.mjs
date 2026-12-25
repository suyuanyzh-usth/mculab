/**
 * varcap.test.mjs — 可调电容器件定义、渲染、序列化
 */
import { DEVICE_DEFS, PORT_PREFIX } from '../public/js/core/circuit.js';
import { Schematic, renderPart } from '../public/js/schematic/schematic.js';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

const def = DEVICE_DEFS.capvar;
ok('1 器件已注册', !!def && def.label === '可调电容');
ok('2 两个引脚(两端 1/2)', def.pins.map(p => p.name).join(',') === '1,2');
ok('3 端口前缀 CV', PORT_PREFIX.capvar === 'CV');
ok('4 默认属性含最大容值与百分比', def.props.farad === 100e-12 && def.props.pct === 50);
ok('5 归类无源元件', def.category === 'passive' && !def.noPalette);

const sch = new Schematic(); sch.onStatus = () => { };
const part = sch.addPart('capvar', 10, 10, { checkOverlap: false });
ok('6 可放置到画布', !!part && part.type === 'capvar');

const svg = renderPart(part, null, null);
for (const role of ['track', 'knob', 'arrow', 'label']) {
  ok('7 渲染含 ' + role, svg.includes(`data-var-role="${role}"`));
}
ok('8 默认标注 100pF 50%', svg.includes('100pF 50%'));

part.props.pct = 80;
const svg2 = renderPart(part, null, null);
ok('9 百分比更新后标注同步', svg2.includes('100pF 80%'), svg2.match(/data-var-role="label"[^>]*>([^<]*)/)?.[1]);
part.props.farad = 10e-9; part.props.text = '10nF';
const svg3 = renderPart(part, null, null);
ok('10 改最大容值后标注为 10nF 80%', svg3.includes('10nF 80%'));

// 序列化往返：pct/farad 不丢
const j = JSON.stringify(sch.toJSON());
const sch2 = new Schematic(); sch2.onStatus = () => { }; sch2.loadJSON(JSON.parse(j));
const p2 = sch2.parts.find(x => x.type === 'capvar');
ok('11 序列化往返保留 pct/farad', p2 && p2.props.pct === 80 && p2.props.farad === 10e-9);

// 有效容值约定
const eff = (farad, pct) => farad * Math.max(0, Math.min(100, pct)) / 100;
ok('12 有效容值计算 100p×50%=50p', eff(100e-12, 50) === 50e-12);

// 旋转后仍可渲染百分比条
part.rot = 90;
const svg4 = renderPart(part, null, null);
ok('13 旋转 90° 后拖拽条仍在', svg4.includes('data-var-role="track"') && svg4.includes('data-var-role="knob"'));

// 与滑动变阻器共存，属性互不串扰
const potPart = sch.addPart('pot', 20, 10, { checkOverlap: false });
const potSvg = renderPart(potPart, null, null);
ok('14 与滑动变阻器共存互不干扰', potSvg.includes('data-pot-role="track"') && !potSvg.includes('data-var-role'));

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
