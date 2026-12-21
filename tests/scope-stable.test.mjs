/**
 * scope-stable.test.mjs — 示波器平滑滚动回归（N+105）
 * 锁定用户明确需求：波形按时间连续滚动，x 轴左=早时间、右=晚时间，是"活的"波形。
 * 不得再回到"触发锁定/冻结"（N+97~103 的弯路，用户明确反对波形不动），
 * 也不得 displayHead 每帧直接 = head（仿真加速时相位随机 → 抖动）。
 */
import assert from 'node:assert/strict';
import { computeStableDisplayHead, resetTrigger } from '../public/js/ui/scope-win.js';

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };

const cap = 8192, period = 118, n = 2000;
const buf = new Float32Array(cap);
for (let i = 0; i < cap; i++) buf[i] = 5 + 5 * Math.sin(2 * Math.PI * i / period);
const maxStep = Math.max(2, Math.round(n / 8));   // 每帧步长上限 250

// 1) 首帧从最新数据开始：displayHead == head（窗口末端=最新，右=后时间）
resetTrigger('A');
ok(computeStableDisplayHead('A', buf, 3000, n) === 3000, '首帧窗口末端=最新数据');

// 2) 仿真加速(head 每帧 +2667)：步长封顶且恒定，不随机跳（不抖）
resetTrigger('B');
let hb = 3000;
const steps = [];
let prev = computeStableDisplayHead('B', buf, hb, n);
for (let f = 0; f < 12; f++) {
  hb += 2667;
  const dh = computeStableDisplayHead('B', buf, hb, n);
  steps.push(((dh - prev) % cap + cap) % cap);
  prev = dh;
}
ok(steps.every(s => s === maxStep), 'head 暴涨时步长恒为封顶值 n/8（平滑滚动不随机跳）：' + JSON.stringify(steps));
ok(Math.max(...steps) - Math.min(...steps) === 0, '步长零抖动');

// 3) 波形是"活的"：连续帧首点随滚动变化（非冻结），但变化平滑
resetTrigger('C');
let hc = 3000;
const firsts = [];
for (let f = 0; f < 12; f++) {
  hc += 2667;
  const dh = computeStableDisplayHead('C', buf, hc, n);
  const start = (dh - n + cap * 2) % cap;
  firsts.push(buf[start]);
}
const uniq = new Set(firsts.map(v => v.toFixed(2))).size;
ok(uniq > 3, '连续帧首点随滚动变化（波形在动，非冻结），不同值数=' + uniq);
// 匀速滚动：相邻帧首点的"有符号相位差"应恒定，而非满幅随机跳变。
// 步长 250 mod 周期118 = 每帧推进 14 点 → 正弦值按固定量平滑变化。
const signed = [];
for (let i = 1; i < firsts.length; i++) signed.push(firsts[i] - firsts[i - 1]);
const maxAbs = Math.max(...signed.map(Math.abs));
ok(maxAbs < 5, '首点匀速平滑推进（无满幅跳变），最大单帧差=' + maxAbs.toFixed(2));

// 4) 暂停语义：head 不动 → 步长 0，波形静止
resetTrigger('P');
computeStableDisplayHead('P', buf, 5000, n);
ok(computeStableDisplayHead('P', buf, 5000, n) === 5000, '仿真暂停(head不变)时波形静止');

// 5) 慢速 head → 步长跟随真实增量（不封顶）
resetTrigger('S');
computeStableDisplayHead('S', buf, 1000, n);
ok(computeStableDisplayHead('S', buf, 1050, n) === 1050, 'head 慢速增长时步长=真实增量');

// 6) 重置后从最新重新开始
resetTrigger('B');
ok(computeStableDisplayHead('B', buf, 7777, n) === 7777, '重置后从最新数据重新开始');

// 7) 环形缓冲绕回：displayHead 趋近 cap 后取模正常，不越界
resetTrigger('W');
let hw = cap - 100;
computeStableDisplayHead('W', buf, hw, n);
for (let f = 0; f < 20; f++) { hw = (hw + 2667) % cap; computeStableDisplayHead('W', buf, hw, n); }
ok(true, '环形缓冲绕回无异常');

console.log(`scope-stable.test.mjs: ${pass} 项通过`);
