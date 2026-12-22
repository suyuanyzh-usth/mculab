/*
 * submit-work.js — 组装"一次提交"的内容（两个入口共用）
 *
 * 学生有两条路交作业：题目页的实验任务卡、实验报告页的提交面板。
 * 两边必须交同样的东西，否则教师看到的内容会不一样。这里统一收口：
 *   代码工程 + 原理图 + 实验报告 + 仿真现象（端口状态 / LED 亮灭 / 截图）
 *
 * "仿真现象"是后来补的：教师反馈"只看元件数和导线数，看不到电路长什么样，
 * 也看不到学生到底跑出了什么现象"，所以提交时顺手把当前仿真画面截一张图、
 * 把端口和 LED 状态记下来。
 */
import { state } from './core.js';
import { htmlToMarkdown } from './report-doc.js';
import { svgToJpeg } from './exports.js';

/**
 * 当前工程属于哪个实验（null = 自由练习）。
 *
 * 以前这里拿它当"要不要提交代码"的开关：工程属于别的实验就整份丢掉，
 * 结果学生明明在 IDE 里写着代码，提交确认框却显示"0 个代码文件"。
 * 现在改成：始终提交当前工程，只把这个 id 带回去给调用方做提醒。
 */
function projectProblemId() {
  return state.project?.problemId || state.pendingProblem || null;
}

function currentFiles() {
  if (Array.isArray(state.files) && state.files.length) {
    return state.files.map(f => ({ name: f.name, content: f.content || '' }));
  }
  const code = state.cm ? state.cm.getValue() : (state.code || '');
  return code ? [{ name: (state.problem?.id || 'main') + '.c', content: code }] : [];
}

/** 8 只 LED 的亮灭位图（按元件摆放顺序）+ 单片机端口值 */
function captureRuntime() {
  const out = { ports: null, leds: null, simRunning: false, cycles: 0 };
  try {
    const cpu = state.cpu;
    if (cpu && typeof cpu.readPort === 'function') {
      out.ports = { P0: cpu.readPort(0), P1: cpu.readPort(1), P2: cpu.readPort(2), P3: cpu.readPort(3) };
      out.cycles = cpu.cycles || cpu.cycleCount || 0;
    }
    out.simRunning = !!state.running;
    const parts = state.sch?.parts || [];
    const leds = parts.filter(p => p.type === 'led_s' || p.type === 'led');
    if (leds.length) {
      out.leds = leds.map(p => (state.sim?.devices?.get(p.id)?.on ? 1 : 0));
    }
  } catch { /* 采集失败不影响提交 */ }
  return out;
}

/**
 * 连续抓若干帧，形成"一段动画"。
 * 单张截图看不出流水灯在动，抓 10 帧（约 1.6s，正好一个 200ms×8 的循环）
 * 教师端就能循环播放看到完整一圈。
 */
export async function captureSimFrames(count = 10, gap = 160) {
  const svg = document.getElementById('simCanvas');
  if (!svg || !state.sch || !state.sch.parts?.length) return [];
  const frames = [];
  let bytes = 0;
  let captureScopeCanvas = null;
  try { ({ captureScopeCanvas } = await import('./scope-win.js')); } catch { /* 示波器未加载时只录原理图 */ }
  for (let i = 0; i < count; i++) {
    try {
      const { dataUrl } = await svgToJpeg(svg, { maxWidth: 620, scale: 1, quality: 0.6, padding: 6 });
      // 做法一：把示波器浮窗当前画面合成到右下角，让录屏同时包含电路与波形动态
      let finalUrl = dataUrl;
      const scopeCv = captureScopeCanvas ? captureScopeCanvas() : null;
      if (scopeCv) {
        try { finalUrl = await overlayScope(dataUrl, scopeCv); } catch { /* 合成失败则退回原理图帧 */ }
      }
      // 总量封顶 700KB，超了就停下（宁可少几帧，也不要把库撑爆）
      if (bytes + finalUrl.length > 700000) break;
      bytes += finalUrl.length;
      frames.push(finalUrl);
    } catch { break; }
    if (i < count - 1) await new Promise(r => setTimeout(r, gap));
  }
  return frames;
}

/** 把示波器画布按右上角小窗叠加到原理图 JPEG 上 */
async function overlayScope(baseUrl, scopeCv) {
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = baseUrl; });
  const cv = document.createElement('canvas');
  cv.width = img.width; cv.height = img.height;
  const g = cv.getContext('2d');
  g.drawImage(img, 0, 0);
  // 示波器窗口占宽度的 38%，放右上角，留白边与深色底框
  const sw = Math.round(cv.width * 0.38);
  const sh = Math.round(sw * (scopeCv.height / Math.max(1, scopeCv.width)));
  const sx = cv.width - sw - 8, sy = 8;
  g.fillStyle = '#0c1424';
  g.fillRect(sx - 3, sy - 3, sw + 6, sh + 6);
  g.strokeStyle = '#4ad6a8'; g.lineWidth = 2;
  g.strokeRect(sx - 3, sy - 3, sw + 6, sh + 6);
  g.drawImage(scopeCv, sx, sy, sw, sh);
  return cv.toDataURL('image/jpeg', 0.62);
}

/** 抓一张仿真画面（没跑过仿真、或没有画布就跳过） */
async function captureSimShot() {
  try {
    if (!state.sch || !state.sch.parts?.length) return '';
    const svg = document.getElementById('simCanvas') || document.getElementById('schCanvas');
    if (!svg) return '';
    const { dataUrl } = await svgToJpeg(svg, { maxWidth: 900, scale: 1.4, quality: 0.72, padding: 10 });
    // 单张图控制在 ~600KB 以内，避免 100 个学生把库撑爆
    if (dataUrl.length > 600000) return '';
    return dataUrl;
  } catch {
    return '';
  }
}

/**
 * @returns {Promise<{code,files,schematic,report,evidence}>}
 */
export async function buildSubmissionPayload(pid) {
  const payload = { code: '', files: [], schematic: '', report: '', evidence: '', projectPid: '' };
  payload.projectPid = projectProblemId() || '';

  // 无论工程属不属于这道题，都交当前编辑器里的内容（学生看到什么就交什么）
  const files = currentFiles();
  payload.files = files;
  payload.code = files[0]?.content || (state.cm ? state.cm.getValue() : '');

  // 原理图只在"当前画布确实属于这个实验"时提交
  if (state.sch && state.sch.parts?.length && (!state.circuitProblem || state.circuitProblem === pid)) {
    try { payload.schematic = JSON.stringify(state.sch.toJSON()); } catch { payload.schematic = ''; }
  }

  // 报告：报告页若停在这道题就带上
  const rp = document.getElementById('reportProblem');
  if (rp && (!rp.value || rp.value === pid)) {
    // 报告编辑器是 contenteditable，取内容要走 Markdown 转换
    const repEl = document.getElementById('reportEditor');
    payload.report = repEl ? htmlToMarkdown(repEl).trim() : '';
  }

  const rt = captureRuntime();
  const shot = await captureSimShot();
  /*
   * 优先用学生手动录的那一段（state.recordedFrames），没有就自动抓 10 帧。
   * 自动抓的这一段正好覆盖流水灯一个完整循环。
   */
  const manual = Array.isArray(state.recordedFrames) && state.recordedFrames.length > 1;
  const frames = manual ? state.recordedFrames.slice(0, 80) : await captureSimFrames(10, 160);
  const comp = {
    ok: state.evidence?.compileOk === true,
    size: state.evidence?.hexSize || 0,
    at: state.evidence?.compileAt || 0,
    via: state.lastCompile?.via || ''
  };
  payload.evidence = JSON.stringify({
    compiled: comp,
    ports: rt.ports,
    leds: rt.leds,
    simRunning: rt.simRunning,
    cycles: rt.cycles,
    shot,
    frames,
    framesSource: manual ? 'manual' : 'auto',
    framesSeconds: manual ? (state.recordedSeconds || Math.round(frames.length * 0.15)) : Math.round(frames.length * 0.16),
    capturedAt: new Date().toLocaleString('sv-SE').replace('T', ' ')
  });
  return payload;
}

/** 有没有"实质内容"（决定要不要建一条提交记录） */
export function hasRealWork(p) {
  return !!(String(p.code || '').trim() || String(p.report || '').trim()
    || String(p.schematic || '').trim()
    || (p.files || []).some(f => String(f.content || '').trim()));
}
