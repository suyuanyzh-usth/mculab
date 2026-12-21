/*
 * 示波器触发公式回归测试（N+99）
 * 锁定两个历史 bug：
 *  1) displayHead 公式符号写反（head-trig+0.4n）导致越过 head 读环形缓冲旧数据 → 波形右端竖直跳变
 *  2) 触发点无钳制导致越界
 * 正确公式：displayHead = head + trig - floor(n*0.4)，且 trig∈[0,0.4n] 时恒 ≤ head。
 */
import assert from 'node:assert/strict';
import { computeDisplayHead } from '../public/js/ui/scope-win.js';

let pass = 0;
function ok(cond, msg) { assert.ok(cond, msg); pass++; }

const CAP = 8192, N = 2000;
const anchor = Math.floor(N * 0.4); // 800

// 1) trig 全范围内，displayHead 相对 head 的偏移必须落在 [-0.4n, 0]，绝不 > head
for (let trig = 0; trig <= anchor; trig++) {
  const head = 5000;
  const dh = computeDisplayHead(head, trig, N, CAP);
  let rel = (dh - head + CAP) % CAP;
  if (rel > CAP / 2) rel -= CAP;              // 还原环绕前的最近偏移
  ok(rel <= 0 && rel >= -anchor, `trig=${trig}: displayHead 偏移 ${rel} 应在 [-${anchor},0]，不得越过 head`);
}

// 2) 触发点应落在屏幕 40% 处：窗口起点 = displayHead - n，触发点 = head - n + trig
//    触发点相对窗口起点的比例应恒为 0.4
for (const trig of [0, 100, 400, anchor]) {
  const head = 5000;
  const dh = computeDisplayHead(head, trig, N, CAP);
  const winStart = dh - N;
  const trigPos = head - N + trig;             // 触发点绝对位置
  const ratio = (trigPos - winStart) / N;
  ok(Math.abs(ratio - 0.4) < 1e-9, `trig=${trig}: 触发点屏幕位置比 ${ratio} 应为 0.4`);
}

// 3) 环绕正确性：head 接近 0 时公式仍给出正确模值
ok(computeDisplayHead(100, 400, 2000, 8192) === ((100 + 400 - 800) % 8192 + 8192) % 8192, 'head 小值环绕正确');

// 4) 旧错误公式对照：head - trig + 0.4n 在 trig<0.4n 时必然越过 head（证明 bug 确实存在）
const oldBug = (head, trig, n) => head - trig + Math.floor(n * 0.4);
ok(oldBug(5000, 4, N) > 5000, '旧公式在 trig 小时越过 head（畸变根源，已修复）');

// 5) trig<0（本帧无沿、不触发）时 displayHead=head，显示最新数据，不越界
ok(computeDisplayHead(5000, -1, N, CAP) === 5000, 'trig=-1 时 displayHead=head');

console.log(`scope-trigger.test.mjs: ${pass} 项通过`);
