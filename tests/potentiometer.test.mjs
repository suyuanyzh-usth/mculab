/**
 * potentiometer.test.mjs — 滑动变阻器器件定义、渲染、序列化
 */
import { DEVICE_DEFS, PORT_PREFIX } from '../public/js/core/circuit.js';
import { Schematic, Part, renderPart, PRESETS } from '../public/js/schematic/schematic.js';

let pass = 0, fail = 0;
const ok = (n, c, e = '') => { if (c) { pass++; console.log('  [PASS] ' + n); } else { fail++; console.log('  [FAIL] ' + n + (e ? '  → ' + e : '')); } };

const def = DEVICE_DEFS.pot;
ok('1 器件已注册', !!def && def.label === '滑动变阻器');
ok('2 三个引脚(两端+滑动端W)', def.pins.map(p => p.name).join(',') === '1,2,W');
ok('3 端口前缀 RV', PORT_PREFIX.pot === 'RV');
ok('4 默认属性含总阻值与百分比', def.props.ohm === 1000 && def.props.pct === 50);

const sch = new Schematic(); sch.onStatus = () => { };
const part = sch.addPart('pot', 10, 10, { checkOverlap: false });
ok('5 可放置到画布', !!part && part.type === 'pot');

const svg = renderPart(part, null, null);
for (const role of ['track', 'knob', 'arm', 'arrow', 'label']) {
  ok('6 渲染含 ' + role, svg.includes(`data-pot-role="${role}"`));
}
ok('7 默认标注 1kΩ 50%', svg.includes('1kΩ 50%'));

part.props.pct = 80;
const svg2 = renderPart(part, null, null);
ok('8 百分比更新后标注同步', svg2.includes('1kΩ 80%'), svg2.match(/data-pot-role="label"[^>]*>([^<]*)/)?.[1]);
part.props.ohm = 10000; part.props.text = '10kΩ';
const svg3 = renderPart(part, null, null);
ok('9 改总阻值后标注为 10kΩ 80%', svg3.includes('10kΩ 80%'));

// 序列化往返：pct/ohm 不丢
const j = JSON.stringify(sch.toJSON());
const sch2 = new Schematic(); sch2.onStatus = () => { }; sch2.loadJSON(JSON.parse(j));
const p2 = sch2.parts.find(x => x.type === 'pot');
ok('10 序列化往返保留 pct/ohm', p2 && p2.props.pct === 80 && p2.props.ohm === 10000);

// 有效阻值约定
const eff = (ohm, pct) => ohm * Math.max(0, Math.min(100, pct)) / 100;
ok('11 有效阻值计算 1k×50%=500', eff(1000, 50) === 500);

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
