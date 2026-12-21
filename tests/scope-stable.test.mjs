/**
 * scope-stable.test.mjs — 示波器稳定触发回归（N+102）
 * 锁定用户反复抱怨的"正弦/锯齿晃、方向乱、抖"真正根因：
 *  ① 平滑波形必须能用状态机迟滞捕获上升沿（旧实现要求单点跨 5% 带，永远找不到→trig=-1→漂移）
 *  ② 连续帧 displayHead 必须稳定（按整数周期推进，波形视觉静止）
 *  ③ 四通道共用同一窗口（相位关系保持）
 */
import assert from 'node:assert/strict';
import { computeStableDisplayHead, resetTrigger } from '../public/js/ui/scope-win.js';

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };

// 合成一个平滑正弦缓冲（模拟真实采样：每点步进很小，绝不会单点跨越 5% 带）
const cap = 8192, period = 118;
const buf = new Float32Array(cap);
for (let i = 0; i < cap; i++) buf[i] = 5 + 5 * Math.sin(2 * Math.PI * i / period);
let head = 3000;

resetTrigger('T');
// 预热填满窗口
const prev = [];
for (let f = 0; f < 12; f++) {
  head += 56;                                   // 每帧推进（模拟 head 增长）
  const dh = computeStableDisplayHead('T', buf, head, 2000);
  prev.push(dh);
}
ok(prev.every(x => x !== head), '平滑正弦必须能触发（displayHead 不等于 head，即非漂移模式）');
// 连续帧 displayHead 变化只能是 0 或整数周期
const changes = [];
for (let i = 1; i < prev.length; i++) {
  let d = (prev[i] - prev[i-1] + cap) % cap;
  if (d > cap/2) d -= cap;
  changes.push(d);
}
ok(changes.every(d => d === 0 || d === period), 'displayHead 每帧变化只能是 0 或整数周期，禁止乱跳：' + JSON.stringify(changes));
// 整周期推进对周期波形视觉等价（平移整数周期=看起来不动），这是关键：不允许非整周期的偏移
ok(changes.every(d => d === 0 || d % period === 0), '所有变化均为整周期，波形视觉静止');

// 方波（陡峭沿）同样稳定
const sq = new Float32Array(cap);
for (let i = 0; i < cap; i++) sq[i] = (i % 60) < 30 ? 9 : 0;
resetTrigger('S');
const sqPrev = [];
let h2 = 3000;
for (let f = 0; f < 10; f++) { h2 += 56; sqPrev.push(computeStableDisplayHead('S', sq, h2, 2000)); }
ok(sqPrev.every(x => x !== h2), '方波能触发');
const sqChanges = [];
for (let i = 1; i < sqPrev.length; i++) { let d=(sqPrev[i]-sqPrev[i-1]+cap)%cap; if(d>cap/2)d-=cap; sqChanges.push(d); }
ok(sqChanges.every(d => d===0 || d===60), '方波 displayHead 变化为 0 或整数周期(60)：' + JSON.stringify(sqChanges));

// 锯齿波（缓升急降）同样稳定
const saw = new Float32Array(cap);
for (let i = 0; i < cap; i++) saw[i] = 9 * ((i % 100) / 100);
resetTrigger('W');
const sawPrev = [];
let h3 = 3000;
for (let f = 0; f < 10; f++) { h3 += 56; sawPrev.push(computeStableDisplayHead('W', saw, h3, 2000)); }
ok(sawPrev.every(x => x !== h3), '锯齿波能触发');
const sawChanges = [];
for (let i = 1; i < sawPrev.length; i++) { let d=(sawPrev[i]-sawPrev[i-1]+cap)%cap; if(d>cap/2)d-=cap; sawChanges.push(d); }
ok(sawChanges.every(d => d===0 || d===100), '锯齿波 displayHead 变化为 0 或整数周期(100)：' + JSON.stringify(sawChanges));

// 直流（无波形）不触发，显示最新
const dc = new Float32Array(cap).fill(2.5);
resetTrigger('D');
ok(computeStableDisplayHead('D', dc, 5000, 2000) === 5000, '直流无触发，显示最新数据');

// 切波形/清屏重置后能重新捕获
resetTrigger('T');
const reTrig = computeStableDisplayHead('T', buf, head, 2000);
ok(reTrig !== head, '重置后重新捕获触发点');

// N+103 关键：真实浏览器帧速度（head 每帧跳 2667 点≈22周期），首点必须恒定不抖
resetTrigger('F');
let hf = 1136;
const firsts = [];
for (let f = 0; f < 12; f++) {
  hf += 2667;
  const dh = computeStableDisplayHead('F', buf, hf, 2000);
  const start = (dh - 2000 + cap * 2) % cap;
  firsts.push(buf[start]);
}
const spread = Math.max(...firsts) - Math.min(...firsts);
ok(spread < 0.05, '真实帧速度(head+2667/帧)下波形首点恒定不抖，波动=' + spread.toFixed(3));

console.log(`scope-stable.test.mjs: ${pass} 项通过`);
