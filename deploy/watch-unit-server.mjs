/*
 * watch-unit-server.mjs — 单位服务器随时监测与自动同步
 * ==================================================================
 * 每 20 秒轻量探测 10.119.200.59:8080，一旦连通立即执行官方同步脚本
 * deploy/sync-unit-server.mjs（云端权威库 → 单位服务器），并核对版本。
 * 不可达时静默等待下一轮，不做任何改动。日志写入 data/unit-watch.log。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const UNIT = 'http://10.119.200.59:8080';
const CLOUD = 'https://mcu-lab-00765.app.workbuddy.host';
const SHARE = '66BKSCXL7J';
const LOG = path.join(ROOT, 'data', 'unit-watch.log');
const LOCK = path.join(ROOT, 'data', '.unit-sync.lock');
const GAP_MS = 20_000;

function locked() {
  try {
    if (!fs.existsSync(LOCK)) return false;
    return Date.now() - fs.statSync(LOCK).mtimeMs < 5 * 60_000;
  } catch { return false; }
}

function log(msg) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}`;
  fs.appendFileSync(LOG, line + '\n');
  console.log(line);
}
async function reachable() {
  try {
    const r = await fetch(UNIT + '/api/info', { signal: AbortSignal.timeout(3500) });
    return r.ok;
  } catch { return false; }
}
async function getSw(base, withShare = false) {
  try {
    const headers = {};
    if (withShare) {
      const r = await fetch(base + '/?sharecode=' + SHARE, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const ck = (r.headers.getSetCookie ? r.headers.getSetCookie() : []).map(c => c.split(';')[0]).join('; ');
      headers.Cookie = ck;
    }
    const r = await fetch(base + '/sw.js', { headers, signal: AbortSignal.timeout(8000) });
    return (await r.text()).match(/mculab-v\d+/)?.[0] || '?';
  } catch { return 'unreachable'; }
}

async function getDigest(base, withShare = false) {
  try {
    const h = { 'Content-Type': 'application/json' };
    if (withShare) {
      const r = await fetch(base + '/?sharecode=' + SHARE, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const ck = (r.headers.getSetCookie ? r.headers.getSetCookie() : []).map(c => c.split(';')[0]).join('; ');
      h.Cookie = ck;
    }
    const lg = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: h, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ username: 'teacher', password: 'yangzhou123' })
    });
    const j = await lg.json();
    if (!j.token) return null;
    const r = await fetch(base + '/api/admin/data-digest', {
      headers: { ...h, 'x-mculab-token': j.token }, signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return null;   // 老版本服务端尚无摘要接口
    const d = await r.json();
    // events 为各环境本地日志（登录/恢复等），ai_usage 含本地调用，不参与权威数据一致性判定
    const t = { ...(d.tables || {}) };
    delete t.events; delete t.ai_usage;
    return JSON.stringify(t);
  } catch { return null; }
}

log('监测启动：每 20 秒探测 ' + UNIT + '，连通即自动同步');
let lastDown = '';
for (;;) {
  const up = await reachable();
  if (!up) {
    const nowMin = new Date().toISOString().slice(0, 16);
    if (nowMin !== lastDown) { log('单位服务器暂不可达（不在校园内网/VPN），继续监测'); lastDown = nowMin; }
    await new Promise(r => setTimeout(r, GAP_MS));
    continue;
  }
  lastDown = '';
  const uSw = await getSw(UNIT), cSw = await getSw(CLOUD, true);
  if (uSw !== cSw) {
    log(`单位服务器已连通但代码版本落后（单位 ${uSw} / 云端 ${cSw}），等待服务器 cron 自动拉取新代码…`);
    await new Promise(r => setTimeout(r, 60_000));
    continue;
  }
  const uDig = await getDigest(UNIT), cDig = await getDigest(CLOUD, true);
  if (uDig && cDig && uDig === cDig) {
    log(`已完全一致（${cSw}，数据摘要一致），监测进程结束`);
    break;
  }
  log(`单位服务器已连通且版本一致（${cSw}），数据有差异，执行数据同步…`);
  if (locked()) {
    log('检测到 5 分钟内的同步锁，跳过本轮避免并发');
    await new Promise(r => setTimeout(r, 60_000));
    continue;
  }
  fs.writeFileSync(LOCK, String(process.pid));
  let r;
  try {
    r = spawnSync(process.execPath, ['deploy/sync-unit-server.mjs'], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000
    });
  } finally { try { fs.rmSync(LOCK, { force: true }); } catch { } }
  const out = ((r.stdout || '') + (r.stderr || '')).trim().split('\n').filter(l => /版本核对|同步完成|恢复报告|服务器恢复|错误|Error|⚠/.test(l)).join(' | ');
  log(`同步结果 exit=${r.status} ${out.slice(0, 400)}`);
  const after = await getSw(UNIT);
  log(`同步后版本核对：单位 ${after} / 云端 ${await getSw(CLOUD, true)}`);
  // 同步完成退出，由每小时的自动任务继续兜底；若版本仍不一致则继续监测重试
  if (after === cSw && r.status === 0) { log('已完全一致，监测进程结束'); break; }
  await new Promise(r => setTimeout(r, 60_000));
}
