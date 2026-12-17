#!/usr/bin/env node
/**
 * tools/shot_manual.mjs — 批量生成手册插图（两套）
 * ==================================================================
 * 手册截图长期不更新（停留在初代界面）。本脚本用 CDP 自动登录、切视图、
 * 定位教师后台面板，逐张截图，覆盖手册引用的 21 张图。
 *
 * 两套界面：
 *   --mode=real  真实界面（带校徽/外观背景），给面向师生的手册用
 *   --mode=soft  基础界面（URL 带 ?softcopy=1，无校徽无外观按钮），给软著说明书用
 *   基础模式只影响截图这一份页面，不改主平台外观功能。
 *
 * 用法：
 *   node tools/shot_manual.mjs --mode=real [--base=http://127.0.0.1:8080]
 *   node tools/shot_manual.mjs --mode=soft
 * 输出到 .playwright-cli/real/ 或 .playwright-cli/soft/。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT || 9341);
const arg = (k, d) => {
  const eq = process.argv.find(x => x.startsWith(k + '='));
  if (eq) return eq.slice(k.length + 1);
  const i = process.argv.indexOf(k);
  return i >= 0 ? process.argv[i + 1] : d;
};
const MODE = (arg('--mode', 'real') === 'soft') ? 'soft' : 'real';
const BASE = arg('--base', 'http://127.0.0.1:8080').replace(/\/$/, '');
const OUT = path.join(ROOT, '.playwright-cli', MODE);
const START = BASE + '/' + (MODE === 'soft' ? '?softcopy=1' : '');
const USER = arg('--user', 'teacher'), PWD = arg('--pwd', 'teacher123');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function launch() {
  fs.mkdirSync(OUT, { recursive: true });
  const args = ['--headless=new', `--remote-debugging-port=${PORT}`, '--disable-gpu',
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
    '--window-size=1500,940', '--no-proxy-server', '--proxy-bypass-list=*',
    '--user-data-dir=' + path.join(ROOT, '.tmp', 'chrome-shot-' + MODE), 'about:blank'];
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) return proc; } catch { }
  }
  throw new Error('Chrome 启动超时');
}

class Tab {
  constructor(ws) { this.ws = ws; this.id = 0; this.wait = new Map(); }
  static async open() {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = list.find(t => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const tab = new Tab(ws);
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && tab.wait.has(m.id)) { tab.wait.get(m.id)(m); tab.wait.delete(m.id); }
    });
    return tab;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.wait.set(id, (m) => m.error ? rej(new Error(m.error.message)) : res(m.result));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  async goto(url) { await this.send('Page.navigate', { url }); await sleep(1000); }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64'));
    console.log('  📸', name + '.png');
  }
}

/* 21 张图的配方：name → { view, panel? }
 * view 是 data-view；panel 是教师后台里要滚动到的 h2 文本（空表示不滚动）。
 */
const SHOTS = [
  ['sw-01-problems', { view: 'problems' }],
  ['stu-assign', { view: 'problems' }],
  ['sw-03-compile', { view: 'ide' }],
  ['sw-04-circuit', { view: 'circuit' }],
  ['sw-05-sim', { view: 'sim' }],
  ['sw-06-scope', { view: 'scope' }],
  ['sw-07-report', { view: 'report' }],
  ['sw-08-qa', { view: 'qa' }],
  ['sw-09-teacher-stats', { view: 'teacher', panel: '班级与学情' }],
  ['sw-10-teacher-students', { view: 'teacher', panel: '学生名单' }],
  ['sw-11-teacher-import', { view: 'teacher', panel: '批量导入学生' }],
  ['sw-18-teacher-activity', { view: 'teacher', panel: '学情分析' }],
  ['sw-19-manage', { view: 'teacher', panel: '实验管理' }],
  ['sw-20-grade', { view: 'grade' }],
  ['sw-21-open', { view: 'open' }],
  ['sw-12-teacher-kb', { view: 'teacher', panel: 'AI 知识库' }],
  ['sw-13-teacher-websearch', { view: 'teacher', panel: '联网搜索' }],
  ['sw-14-teacher-errors', { view: 'teacher', panel: '高频错误' }],
  ['sw-15-teacher-llm', { view: 'teacher', panel: 'AI 大模型设置' }],
  ['sw-16-teacher-invite', { view: 'teacher', panel: '教师邀请码' }],
  ['sw-17-teacher-platform', { view: 'teacher', panel: '平台设置' }]
];

async function main() {
  console.log(`模式=${MODE} 基础地址=${BASE} 输出=${OUT}`);
  const proc = await launch();
  const tab = await Tab.open();
  try {
    await tab.send('Page.enable'); await tab.send('Runtime.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
    tab.ws.addEventListener('message', async (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Page.javascriptDialogOpening') {
        try { await tab.send('Page.handleJavaScriptDialog', { accept: true, promptText: 'x' }); } catch { }
      }
    });
    await tab.goto(START);
    await sleep(1200);
    // 登录（若已在会话则跳过）
    await tab.eval(`(async()=>{ const f=document.querySelector('#loginForm'); if(f){
      f.querySelector('input[name=username]').value=${JSON.stringify(USER)};
      f.querySelector('input[name=password]').value=${JSON.stringify(PWD)};
      f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); }
      await new Promise(r=>setTimeout(r,2200)); })()`);
    const logged = await tab.eval(`(()=>{const f=document.querySelector('#loginForm');
      return f ? f.offsetParent===null : !!document.querySelector('[data-view=teacher]');})()`);
    console.log('  登录状态:', logged);
    if (!logged) throw new Error('登录失败，请检查账号密码或服务地址');

    for (const [name, cfg] of SHOTS) {
      // 回基础地址以复位 URL（soft 模式保留参数），再切视图
      await tab.eval(`(async()=>{
        document.querySelector('[data-view="${cfg.view}"]')?.click();
        await new Promise(r=>setTimeout(r,700));
        ${cfg.panel ? `const hs=[...document.querySelectorAll('#view-teacher h2')];
          const h=hs.find(x=>x.textContent.includes(${JSON.stringify(cfg.panel)}));
          if(h){ h.scrollIntoView({block:'start'}); await new Promise(r=>setTimeout(r,300)); }` : ''}
      })()`);
      await sleep(250);
      await tab.shot(name);
    }
    console.log(`完成：${SHOTS.length} 张 → ${OUT}`);
  } finally {
    try { await tab.send('Browser.close'); } catch { }
    proc.kill();
  }
}
main().catch(e => { console.error('失败：', e.message); process.exit(1); });
