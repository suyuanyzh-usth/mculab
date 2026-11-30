/*
 * submission-view.js — 一份提交的"详情正文"（教师批改 / 学生回看共用）
 *
 * 之前这里只有"元件 30 个 · 导线 39 条"这种统计，等于什么都没看到。
 * 现在按顺序给出：代码 → 原理图（真图）→ 仿真现象（截图 + 端口/LED）→ 报告。
 */
import { esc, md } from './core.js';
import { schematicImgHtml } from './schematic-image.js';

function bytes(n) {
  if (!n) return '—';
  return n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
}

function parseFiles(s) {
  try {
    const f = typeof s.files === 'string' ? JSON.parse(s.files || '[]') : (s.files || []);
    if (Array.isArray(f) && f.length) return f;
  } catch { /* 忽略损坏数据 */ }
  return s.code ? [{ name: '主文件', content: s.code }] : [];
}

function parseEvidence(s) {
  if (!s.evidence) return null;
  try {
    const e = typeof s.evidence === 'string' ? JSON.parse(s.evidence) : s.evidence;
    return e && typeof e === 'object' ? e : null;
  } catch { return null; }
}

/** 仿真现象：截图 + 一行摘要 */
function evidenceHtml(s) {
  const e = parseEvidence(s);
  if (!e) {
    return '<p class="small muted">这份提交没有记录仿真现象（可能是较早的提交，或提交时还没跑过仿真）。</p>';
  }
  /*
   * 历史提交（由 assignment_events 补齐）：当年没有存截图，如实说明，
   * 不拿别的图冒充。代码/原理图/报告已按平台留痕尽力还原。
   */
  if (e.backfilled) {
    return `<div class="diag-item warn">
      <b>历史提交（已尽力还原）</b>
      ${esc(e.note || '当时只记录了提交时间。')}
      ${s.code ? '<br>代码取自该生当年在此实验下最近一次编译的源码。' : ''}
    </div>`;
  }
  const ports = e.ports
    ? `P0=${hex(e.ports.P0)} P1=${hex(e.ports.P1)} P2=${hex(e.ports.P2)} P3=${hex(e.ports.P3)}`
    : '';
  const lit = Array.isArray(e.leds) ? e.leds.reduce((a, b) => a + (b ? 1 : 0), 0) : null;
  const leds = Array.isArray(e.leds)
    ? `LED ${lit}/${e.leds.length} 亮（${e.leds.join('')}）`
    : '';
  const comp = e.compiled
    ? `<span style="color:var(--ok)">编译通过</span>${e.compiled.size ? ' · ' + bytes(e.compiled.size) : ''}`
    : '<span class="muted">本次未编译</span>';
  /*
   * 有多帧就做成"循环播放"：单张图看不出流水灯在动，
   * 10 帧循环播放正好是一个完整周期。教师可暂停定格看某一刻。
   */
  const frames = Array.isArray(e.frames) ? e.frames.filter(Boolean) : [];
  let shot = '';
  if (frames.length > 1) {
    const key = 'anim' + (++animSeq);
    pendingAnim.set(key, frames);
    shot = `
      <div class="sim-anim" data-anim="${key}">
        <img class="sim-thumb js-frame" src="${frames[0]}" alt="仿真现象" />
        <div class="row" style="gap:6px;margin:6px 0 0">
          <button class="btn sm js-play" type="button">⏸ 暂停</button>
          <span class="small muted js-info">第 1 / ${frames.length} 帧 · ${e.framesSource === 'manual' ? '学生手动录制' + (e.framesSeconds ? '（约 ' + e.framesSeconds + ' 秒）' : '') : '提交时自动抓取'}</span>
        </div>
      </div>`;
  } else if (e.shot) {
    shot = `<img class="sim-thumb" src="${e.shot}" alt="提交时的仿真画面" />`;
  } else {
    shot = '<p class="small muted">提交时没有可用的仿真画面（可能还没点过「运行」）。</p>';
  }
  return `
    <div class="small" style="margin-bottom:6px">
      ${comp}${ports ? '　·　' + esc(ports) : ''}${leds ? '　·　' + esc(leds) : ''}
      ${e.simRunning ? '　·　仿真运行中' : ''}
      ${e.capturedAt ? `<span class="muted">　·　采集于 ${esc(e.capturedAt)}</span>` : ''}
    </div>
    ${shot}`;
}

const hex = (v) => (v == null ? '--' : '0x' + (v & 0xFF).toString(16).toUpperCase().padStart(2, '0'));

/* 帧序列按 key 暂存：innerHTML 里塞 <script> 是不会执行的，只能渲染后由 JS 绑 */
let animSeq = 0;
const pendingAnim = new Map();

/**
 * 渲染完详情后调用：把"仿真现象"的帧序列做成循环播放。
 * 单张截图看不出流水灯在动，10 帧循环正好一个完整周期，教师也能暂停定格。
 */
export function bindSimPlayback(root) {
  if (!root) return;
  root.querySelectorAll('[data-anim]').forEach(box => {
    const frames = pendingAnim.get(box.dataset.anim);
    if (!frames || frames.length < 2) return;
    pendingAnim.delete(box.dataset.anim);
    const img = box.querySelector('.js-frame');
    const btn = box.querySelector('.js-play');
    const info = box.querySelector('.js-info');
    let i = 0, timer = 0, playing = true;
    const tick = () => {
      i = (i + 1) % frames.length;
      img.src = frames[i];
      if (info) info.textContent = `第 ${i + 1} / ${frames.length} 帧 · ` + (info.dataset.src || '');
    };
    const start = () => { if (!timer) timer = setInterval(tick, 160); playing = true; if (btn) btn.textContent = '⏸ 暂停'; };
    const stop = () => { clearInterval(timer); timer = 0; playing = false; if (btn) btn.textContent = '▶ 播放'; };
    if (info) info.dataset.src = info.textContent.split('· ').pop();
    if (btn) btn.addEventListener('click', () => (playing ? stop() : start()));
    start();
  });
}

/**
 * @param {object} s 提交对象（含 code/files/schematic/report/evidence/...）
 * @param {object} opt { title, headHtml }
 */
export function submissionBodyHtml(s, opt = {}) {
  const files = parseFiles(s);
  return `
    ${opt.headHtml || ''}
    <h3>代码（${files.length} 个文件）</h3>
    ${files.map(f => `
      <div class="small"><b>${esc(f.name)}</b></div>
      <pre class="code-preview">${esc(f.content || '')}</pre>`).join('') || '<p class="small muted">未提交代码</p>'}

    <h3>原理图</h3>
    ${schematicImgHtml(s.schematic, { maxWidth: 900, scale: 1.6 })}

    <h3>仿真实验现象</h3>
    ${evidenceHtml(s)}

    <h3>实验报告</h3>
    <div>${s.report ? md(s.report) : '<span class="small muted">未提交报告</span>'}</div>
  `;
}
