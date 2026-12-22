/*
 * app.js — 应用入口
 * 职责：登录/注册、会话恢复、视图路由、全局快捷键、各视图模块装配。
 * 所有业务视图在 js/ui/view-*.js 中；本文件只做编排。
 */
import { $, $$, api, state, bus, toast, modal, closeModal, setView, setUnauthorizedHandler, esc, normalizeCredential } from './ui/core.js';

import * as vProblems from './ui/view-problems.js';
import * as vIde from './ui/view-ide.js';
import * as vCircuit from './ui/view-circuit.js';
import * as vSim from './ui/view-sim.js';
import * as vScope from './ui/view-scope.js';
import * as vOscope from './ui/view-oscope.js';
import * as vBank from './ui/view-bank.js';
import * as vReport from './ui/view-report.js';
import * as vQa from './ui/view-qa.js';
import * as vTeacher from './ui/view-teacher.js';
import * as vManage from './ui/view-manage.js';
import * as vGrade from './ui/view-grade.js';
import * as vSubs from './ui/view-subs.js';
import * as appearance from './ui/appearance.js';
import * as vOpen from './ui/view-open.js';

const VIEWS = {
  problems: vProblems, ide: vIde, circuit: vCircuit,
  sim: vSim, scope: vScope, oscope: vOscope, report: vReport, qa: vQa,
  open: vOpen, manage: vManage, bank: vBank, grade: vGrade, subs: vSubs, teacher: vTeacher
};

/*
 * 视图切换时通知上一个视图"你被切走了"（可选实现 hide()）。
 * 目前用于仪器页：切走后停掉器件管脚采样，避免一直挂在仿真刷新里。
 */
let lastView = 'problems';
bus.on('view', (v) => {
  if (lastView === v) return;
  try { VIEWS[lastView]?.hide?.(); } catch { /* 单个视图的清理失败不影响切换 */ }
  lastView = v;
});

/* ================================================================ 启动 */
boot();
appearance.init();   // 背景图/透明度：与登录状态无关，进页面就生效
bindNetBar();

/* ------------------------------------------------------------------
 * 网络/安全上下文提示
 * ------------------------------------------------------------------
 * "任意网络可用"要落到用户可感知的层面：
 *   ① 断网：告知"已缓存部分仍可用，编译/提交需要联网"，避免误以为平台坏了；
 *   ② 非安全上下文（公网 HTTP）：Web Serial 会被浏览器禁用，
 *      必须明确告诉学生"仿真照常，真机烧录需 HTTPS"，而不是让按钮静默失效。
 */
function bindNetBar() {
  const bar = $('#netBar');
  if (!bar) return;

  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(location.hostname);
  const insecure = !window.isSecureContext && !isLocal;
  let dismissed = false;
  try { dismissed = sessionStorage.getItem('mculab.netbar.dismissed') === '1'; } catch { }

  function render() {
    if (state.offline && dismissed !== 'offline') {
      bar.className = 'netbar offline';
      bar.innerHTML = '<span>当前处于离线状态：已加载过的页面与仿真可继续使用；编译、登录、提交需要联网。</span>';
      document.body.classList.add('has-netbar');
      return;
    }
    if (insecure && !dismissed) {
      bar.className = 'netbar';
      bar.innerHTML = '<span>当前通过 HTTP 访问：仿真与实验全部可用；「连接真实开发板 / STC 烧录」需要 HTTPS 或 localhost。</span>'
        + '<button class="btn sm" id="netBarClose">知道了</button>';
      document.body.classList.add('has-netbar');
      const b = $('#netBarClose');
      if (b) b.onclick = () => {
        dismissed = true;
        try { sessionStorage.setItem('mculab.netbar.dismissed', '1'); } catch { }
        bar.classList.add('hidden');
        document.body.classList.remove('has-netbar');
      };
      return;
    }
    bar.classList.add('hidden');
    document.body.classList.remove('has-netbar');
  }

  state.offline = !navigator.onLine;
  window.addEventListener('online', async () => {
    state.offline = false; dismissed = false; render();
    toast('网络已恢复', 'ok');
    // 从离线模式回到在线：重新拉取题库与身份
    try {
      const me = await api('/api/me');
      if (me && me.user) { cacheUser(me.user); vProblems.reload(); }
      else location.reload();
    } catch { }
  });
  window.addEventListener('offline', () => { state.offline = true; render(); });
  bus.on('view', render);
  render();
}

async function boot() {
  bindAuth();
  try {
    const info = await api('/api/info');
    state.info = info;
    applySiteInfo(info);
  } catch (e) { /* 服务未就绪时也允许渲染登录页 */ }

  /*
   * 一律先显示登录页。
   *
   * 这里曾经用 sessionStorage 做过"同标签页刷新直接进入"，但实际使用中反复
   * 出现"打开网页就自动进了某个账号"的情况（浏览器恢复标签、同标签内再次
   * 打开链接都会命中），在公共机房尤其危险 —— 学生可能顶着上一个同学的账号。
   * 现在的规则很简单：**每次打开/刷新页面都必须登录**；登录状态只存在于
   * 当前页面会话里，刷新即失效。代码草稿仍存在 localStorage，不会丢。
   */
  try { sessionStorage.removeItem('mculab.tabAuthed'); } catch { }

  $('#authView').classList.remove('hidden');
  $('#appView').classList.add('hidden');
}

/* 本地记住上次登录的身份，用于断网时的离线恢复（不含任何凭据） */
function cacheUser(u) {
  try { localStorage.setItem('mculab.lastUser', JSON.stringify({ id: u.id, username: u.username, role: u.role, name: u.name, className: u.className, studentNo: u.studentNo })); } catch { }
}
function readCachedUser() {
  try { const s = localStorage.getItem('mculab.lastUser'); return s ? JSON.parse(s) : null; } catch { return null; }
}

function applySiteInfo(info) {
  if (!info) return;
  // 供各视图读取（例如答疑页要判断"大模型是否启用、用的哪个模型"）
  state.info = { ...(state.info || {}), ...info };
  if (info.siteName) {
    document.title = info.siteName;
    $('#siteName').textContent = info.siteName;
    $('#siteNameInput') && ($('#siteNameInput').value = info.siteName);
  }
  $('#siteAnnounce').textContent = info.announce || '';
  const tc = info.toolchain || {};
  const badge = $('#compileBadge');
  if (badge) {
    badge.textContent = tc.sdccPresent ? '编译器：SDCC 就绪' : '编译器：内置汇编通路';
    badge.className = 'muted small ' + (tc.sdccPresent ? 'ok' : 'off');
  }
  // 不要写死版本号：云端用的是 Linux 版 SDCC（4.2），本机是 4.6，写死会误导排障
  $('#toolchainInfo').textContent = tc.sdccPresent ? '工具链：SDCC 已就绪' : '工具链：内置汇编器（未检测到 SDCC）';

  /*
   * 注册入口随教师设置联动：
   *   · 关闭自助注册 → 禁用"学生注册"页签，并说明原因；
   *   · 关闭名单匹配 → 学号/班级不再必填（公开课场景）；
   *   · 两者都开 → 学号与班级必填，且必须命中教师导入的名单。
   */
  const regTab = document.querySelector('.tab-btn[data-auth=register]');
  const regForm = $('#registerForm');
  if (regTab && regForm) {
    const allow = info.allowSelfRegister !== false;
    regTab.disabled = !allow;
    regTab.style.opacity = allow ? '' : '.45';
    regTab.title = allow ? '' : '教师已关闭自助注册';
    const noInp = regForm.querySelector('input[name=studentNo]');
    const clsInp = regForm.querySelector('input[name=className]');
    const nameInp = regForm.querySelector('input[name=name]');
    /*
     * 必填项由服务端下发的"匹配项模式"决定，而不是一律把学号设成必填：
     * 名单只有"班级+姓名"（教务直接导出的那种）时，学号根本不存在，
     * 强制必填等于把所有人都挡在门外。
     */
    const needNo = info.needStudentNo === true;
    const needCls = info.needClassName === true;
    const needName = info.needName === true;
    if (noInp) {
      noInp.required = needNo;
      noInp.placeholder = needNo ? '教师名单中的学号' : '可留空（本校名单未收录学号）';
    }
    if (clsInp) clsInp.required = needCls;
    if (nameInp) {
      nameInp.required = needName;
      nameInp.placeholder = needName ? '必须与教师名单一致' : '真实姓名';
    }
    // 不要求学号时，"登录账号建议用学号"这句就不成立了，换个说法
    const unameInp = regForm.querySelector('input[name=username]');
    if (unameInp) unameInp.placeholder = needNo ? '留空则自动使用学号' : '自己设一个（如姓名拼音）';
    const hint = regForm.querySelector('.hint');
    if (hint) {
      hint.innerHTML = !allow
        ? '当前已关闭自助注册，请使用教师下发的账号密码登录。'
        : info.registerHint
          ? info.registerHint
          : '当前允许自由注册，学号可留空（教师可在后台开启名单校验）。';
    }
    if (!allow && !regForm.classList.contains('hidden')) {
      regForm.classList.add('hidden');
      $('#loginForm').classList.remove('hidden');
      $$('.tab-btn[data-auth]').forEach(x => x.classList.toggle('active', x.dataset.auth === 'login'));
    }
  }
}

/* ================================================================ 离开确认
 * 登录后启用：误点关闭标签页/刷新时浏览器会弹出确认框，避免实验做到一半丢失。
 * 退出登录时解除，避免"想走又被拦"。
 */
let unloadGuard = false;
function armUnloadGuard(on) { unloadGuard = !!on; }
window.addEventListener('beforeunload', (e) => {
  if (!unloadGuard) return;
  e.preventDefault();
  e.returnValue = '';
  return '';
});

/* ================================================================ 登录 / 注册 */
/* 登录/注册的内联错误提示：比一闪而过的 toast 可靠得多 */
function showAuthError(sel, msg, extra = '') {
  const box = $(sel);
  if (!box) return;
  box.innerHTML = '<b>' + esc(msg) + '</b>' + (extra ? '<br>' + extra : '');
  box.classList.add('show');
}
function clearAuthError(sel) {
  const box = $(sel);
  if (box) { box.classList.remove('show'); box.textContent = ''; }
}

function bindAuth() {
  // "显示密码"开关：输错时最常见的原因就是打错了/被自动填充了旧密码
  $$('input[data-pwd-toggle]').forEach(cb => {
    cb.addEventListener('change', () => {
      const form = cb.closest('form');
      const inp = form && form.querySelector('input[name=password]');
      if (inp) inp.type = cb.checked ? 'text' : 'password';
    });
  });
  // 用户一改动输入就清掉上一次的错误，避免"红字一直挂着"
  [['#loginForm', '#authError'], ['#registerForm', '#authError2'], ['#teacherRegForm', '#authError3']].forEach(([f, e]) => {
    const form = $(f);
    if (form) form.addEventListener('input', () => clearAuthError(e));
  });

  $$('.tab-btn[data-auth]').forEach(b => b.addEventListener('click', () => {
    $$('.tab-btn[data-auth]').forEach(x => x.classList.toggle('active', x === b));
    const map = { login: '#loginForm', register: '#registerForm', teacherReg: '#teacherRegForm' };
    for (const [k, sel] of Object.entries(map)) {
      const f = $(sel);
      if (f) f.classList.toggle('hidden', b.dataset.auth !== k);
    }
  }));

  const tForm = $('#teacherRegForm');
  if (tForm) {
    tForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const btn = e.target.querySelector('button[type=submit]');
      btn.classList.add('busy');
      try {
        clearAuthError('#authError3');
        const r = await api('/api/auth/register-teacher', {
          method: 'POST',
          body: {
            username: normalizeCredential(f.get('username')),
            password: normalizeCredential(f.get('password')),
            name: String(f.get('name') || '').trim(),
            inviteCode: normalizeCredential(f.get('inviteCode'))
          }
        });
        cacheUser(r.user);
        toast('教师账号已创建。你的邀请码：' + r.inviteCode, 'ok', 8000);
        if (r.inviteCode) try { localStorage.setItem('mculab.myInvite', r.inviteCode); } catch { }
        enterApp(r.user);
      } catch (err) {
        showAuthError('#authError3', err.message, err.authFailed ? '' : '');
        toast(err.message, 'err');
      } finally { btn.classList.remove('busy'); }
    });
  }

  // 教师注册提示随"是否已有教师"变化
  (async () => {
    try {
      const st = await api('/api/auth/teacher-registration');
      const hint = $('#teacherRegHint');
      const codeInp = tForm && tForm.querySelector('input[name=inviteCode]');
      if (hint) {
        hint.textContent = st.hasTeacher
          ? '教师注册需要邀请码，请向已有教师索取（教师后台可查看自己的邀请码）。'
          : '当前还没有教师账号：第一个注册的教师将自动成为管理员，并立即获得自己的邀请码。';
      }
      if (codeInp) codeInp.required = !!st.hasTeacher;
    } catch { }
  })();

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = e.target.querySelector('button[type=submit]');
    btn.classList.add('busy');
    try {
      clearAuthError('#authError');
      const r = await api('/api/auth/login', {
        method: 'POST',
        body: { username: normalizeCredential(f.get('username')), password: normalizeCredential(f.get('password')) }
      });
      cacheUser(r.user);
      toast('登录成功', 'ok');
      enterApp(r.user);
    } catch (err) {
      let extra = '';
      if (err.authFailed) {
        extra = '请确认大小写与输入法（可用上方"显示密码"核对）。'
          + '<br>教师忘记密码：在服务器上运行 <code>node tools/reset_password.mjs teacher 新密码</code> 重置。'
          + '<br>学生忘记密码：请任课教师在「教师后台 → 学情」里点"改密"。';
      }
      showAuthError('#authError', err.message, extra);
      toast(err.message, 'err');
    }
    finally { btn.classList.remove('busy'); }
  });

  $('#registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = e.target.querySelector('button[type=submit]');
    btn.classList.add('busy');
    try {
      const r = await api('/api/auth/register', {
        method: 'POST',
        body: {
          username: normalizeCredential(f.get('username')), password: normalizeCredential(f.get('password')),
          name: f.get('name'),
          className: normalizeCredential(f.get('className')), studentNo: normalizeCredential(f.get('studentNo'))
        }
      });
      toast('注册成功', 'ok');
      enterApp(r.user);
    } catch (err) {
      showAuthError('#authError2', err.message);
      toast(err.message, 'err');
    }
    finally { btn.classList.remove('busy'); }
  });

  // 退出：右下角悬浮球（顶栏不再放退出按钮）
  $('#logoutFab').addEventListener('click', async () => {
    armUnloadGuard(false);
    try { sessionStorage.removeItem('mculab.tabAuthed'); } catch { }
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { }
    location.reload();
  });

  // 顶栏用户名：点击展开账号菜单（账号信息 + 修改密码）
  const userMenu = $('#userMenu');
  $('#userLabel').addEventListener('click', (e) => {
    e.stopPropagation();
    userMenu.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!userMenu.classList.contains('hidden') && !e.target.closest('.user-menu-wrap')) {
      userMenu.classList.add('hidden');
    }
  });
  $('#menuChangeName').addEventListener('click', () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <label>新昵称<input class="input" id="nickInput" maxlength="30" value="${esc(state.user?.name || '')}" placeholder="请输入昵称"></label>
      <div class="small muted">昵称用于页面显示，学生仍以学号登录；教师端学生名单仍按名单姓名显示。</div>`;
    modal('修改昵称', wrap, [
      { label: '取消' },
      {
        label: '确定修改', primary: true, onClick: async () => {
          const name = $('#nickInput').value.trim();
          if (!name) { toast('昵称不能为空', 'err'); return false; }
          try {
            const r = await api('/api/auth/change-name', { method: 'POST', body: { name } });
            state.user = r.user || { ...state.user, name };
            $('#userLabel').textContent = state.user.name ? `${state.user.name}${state.user.studentNo ? ' · ' + state.user.studentNo : ''}` : state.user.username;
            $('#userMenuInfo').innerHTML =
              `<div class="um-name">${esc(state.user.name || state.user.username)}</div>` +
              `<div class="um-line">${state.user.role === 'teacher' ? '教师' : '学生'}${state.user.username ? ' · ' + esc(state.user.username) : ''}${state.user.studentNo ? ' · 学号 ' + esc(state.user.studentNo) : ''}${state.user.className ? ' · ' + esc(state.user.className) : ''}</div>`;
            toast('昵称已更新', 'ok');
          } catch (e) { toast(e.message, 'err'); return false; }
        }
      }
    ]);
    setTimeout(() => { const i = $('#nickInput'); if (i) { i.focus(); i.select(); } }, 50);
  });

  $('#menuChangePwd').addEventListener('click', () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <label>原密码<input class="input" id="pwdOld" type="password" autocomplete="current-password"></label>
      <label>新密码（至少 6 位）<input class="input" id="pwdNew" type="password" autocomplete="new-password"></label>
      <label>确认新密码<input class="input" id="pwdNew2" type="password" autocomplete="new-password"></label>
      <div class="small muted">忘记密码请联系任课教师重置。</div>`;
    modal('修改密码', wrap, [
      { label: '取消' },
      {
        label: '确定修改', primary: true, onClick: async () => {
          const o = $('#pwdOld').value, n = $('#pwdNew').value, n2 = $('#pwdNew2').value;
          if (n !== n2) { toast('两次输入的新密码不一致', 'err'); return false; }
          try {
            await api('/api/auth/change-password', { method: 'POST', body: { oldPassword: o, newPassword: n } });
            toast('密码已更新', 'ok');
          } catch (e) { toast(e.message, 'err'); return false; }
        }
      }
    ]);
  });

  $('#modalClose').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      if (state.view === 'ide') bus.emit('compile-request');
    }
  });

  setUnauthorizedHandler(() => {
    $('#appView').classList.add('hidden');
    $('#authView').classList.remove('hidden');
    toast('登录状态已失效，请重新登录', 'warn');
  });
}

/* ================================================================ 进入应用 */
async function enterApp(user, opts = {}) {
  state.user = user;
  /*
   * 调试入口：把应用状态挂到 window 上。
   * 教师/学生在控制台里可以查 state.sim.devices、state.cpu.pc 等，
   * 排查"灯不亮/没现象"这类问题时比截图猜快得多（本项目就靠它定位过
   * 595 输出没有参与电平判定的 bug）。只读用途，不影响业务逻辑。
   */
  try { window.__mculab = state; } catch { }
  armUnloadGuard(true);
  $('#authView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#rolePill').textContent = user.role === 'teacher' ? '教师' : '学生';
  $('#rolePill').className = 'pill' + (user.role === 'teacher' ? ' teacher' : '');
  $('#userLabel').textContent = user.name ? `${user.name}${user.studentNo ? ' · ' + user.studentNo : ''}` : user.username;
  $('#userMenuInfo').innerHTML =
    `<div class="um-name">${esc(user.name || user.username)}</div>` +
    `<div class="um-line">${user.role === 'teacher' ? '教师' : '学生'}${user.username ? ' · ' + esc(user.username) : ''}${user.studentNo ? ' · 学号 ' + esc(user.studentNo) : ''}${user.className ? ' · ' + esc(user.className) : ''}</div>`;
  $('#logoutFab').classList.remove('hidden');
  $('#teacherNavBtn').classList.toggle('hidden', user.role !== 'teacher');
  // 教师专属视图：实验任务 / 成绩册
  $$('.teacher-only').forEach(b => b.classList.toggle('hidden', user.role !== 'teacher'));

  // 导航
  $$('.nav-btn').forEach(b => {
    b.onclick = () => {
      if ((b.dataset.view === 'teacher' || b.classList.contains('teacher-only')) && user.role !== 'teacher') return;
      setView(b.dataset.view);
    };
  });

  // 初始化各视图（仅一次）
  for (const [name, mod] of Object.entries(VIEWS)) {
    try { if (mod.init) mod.init(); }
    catch (e) { console.error('视图初始化失败:', name, e); }
  }
  bus.on('view', (name) => {
    const mod = VIEWS[name];
    if (mod && mod.show) { try { mod.show(); } catch (e) { console.error(e); } }
  });

  setView('problems');
  vProblems.show();

  // 编译器状态
  try {
    const st = await api('/api/compiler/status');
    const badge = $('#compileBadge');
    if (badge) {
      badge.textContent = st.sdccUsable ? '编译器：SDCC 就绪' : (st.sdccPresent ? '编译器：SDCC 异常' : '编译器：内置汇编通路');
      badge.className = 'muted small ' + (st.sdccUsable ? 'ok' : 'off');
      badge.title = st.sdccUsable ? `SDCC ${st.version}` : (st.error || 'SDCC 不可用，已启用内置汇编器降级通路');
    }
    state.compiler = st;
  } catch { }

  if (user.mustChangePwd) {
    setTimeout(() => toast('你正在使用初始密码，请尽快修改（右上角「改密码」）', 'warn', 6000), 900);
  }
}

/* 供视图模块调用：外部定位到某个视图 */
bus.on('request-view', (name) => setView(name));

export { VIEWS };
