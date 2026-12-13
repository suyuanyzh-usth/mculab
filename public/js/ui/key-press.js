/*
 * key-press.js —— 全局按键交互语义（所有视图、所有实验统一）
 * ================================================================
 * 一个虚拟按键必须同时具备物理按键的两种用法，不能混为一谈：
 *
 *   ① 短按（点一下，< SHORT_MS）：
 *      按下立即拉低，松开后仍维持低电平一小段（MIN_PULSE_MS），再自动抬起。
 *      效果 = 一个干净稳定的低脉冲，程序可用"松开→按下"边沿做锁存/选择
 *      （如波形选择器：点一下切波形，之后一直输出）。
 *
 *   ② 长按（按住 ≥ SHORT_MS）：
 *      一直保持低电平，直到真正松开才抬起。
 *      效果 = 持续有效的电平（如开关/使能：按住多久就工作多久）。
 *
 * 之所以短按要"补一个最小脉宽"：浏览器 click/pointer 事件太快（几毫秒），
 * 8051 主循环可能扫不到这么短的脉冲；补到 120ms 保证 CPU 稳定捕获。
 *
 * 这个函数不知道任何具体实验——它是平台级的"按键器件"行为。
 */

const SHORT_MS = 250;      // 超过这个时长算"长按"（鼠标正常点击 50~120ms，远小于此值）
const MIN_PULSE_MS = 80;   // 短按保证的最小低电平宽度（主循环约 5ms 一圈，80ms 可扫到十余次，足够锁存）
const HARD_LIMIT_MS = 4000; // 兜底：任何情况下按住超过这个时长都强制抬起（防事件丢失导致卡死）

/**
 * 开始一次按键（在 pointerdown / click 时调用）
 * @param {object} sim       CircuitSim 实例
 * @param {string} partId    按键器件 id
 * @param {HTMLElement} el   可选：按钮/图元元素，用于视觉反馈（加 .is-down）
 * @returns {function} 结束函数（在 pointerup / pointercancel 时调用）
 */
export function pressKey(sim, partId, el) {
  if (!sim || !partId) return () => {};
  const st = sim.devices && sim.devices.get(partId);
  if (!st) return () => {};

  const t0 = Date.now();
  st.pressed = true;                       // 按下即拉低
  if (el && el.classList) el.classList.add('is-down');

  let timer = null;
  let ended = false;
  // 兜底定时器：即使 pointerup/leave 事件全部丢失，也一定会抬起，不会卡成"开关"
  const hard = setTimeout(() => { if (!ended) { ended = true; st.pressed = false; if (el && el.classList) el.classList.remove('is-down'); } }, HARD_LIMIT_MS);

  const finish = () => {
    if (ended) return;
    ended = true;
    clearTimeout(hard);
    if (timer) { clearTimeout(timer); timer = null; }
    const held = Date.now() - t0;
    if (held < SHORT_MS) {
      // 短按：补一个最小脉宽（从按下算起 MIN_PULSE_MS），保证 CPU 扫到
      const remain = Math.max(0, MIN_PULSE_MS - held);
      timer = setTimeout(() => {
        st.pressed = false;
        if (el && el.classList) el.classList.remove('is-down');
      }, remain);
    } else {
      // 长按：松开即断
      st.pressed = false;
      if (el && el.classList) el.classList.remove('is-down');
    }
  };
  return finish;
}

/** 供"点一下就走"的场景（没有 pointerup，如老代码里的 click）：按下 + 自动最小脉冲 */
export function tapKey(sim, partId, el) {
  const finish = pressKey(sim, partId, el);
  finish();   // 立刻松开 → pressKey 内部补 MIN_PULSE_MS 脉冲
}
