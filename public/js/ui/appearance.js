/*
 * appearance.js — 界面外观（背景图 / 透明度 / 模糊）
 *
 * 学生和教师都能用：顶栏「外观」按钮打开，设置存在浏览器本地（localStorage）。
 * 背景层是 body 下的固定 div，配合 CSS：开启背景后面板变成半透明白，
 * 既能看到底图又不影响读代码。
 */
import { $, el, toast, modal } from './core.js';

const KEY = 'mculab.appearance';
const PRESETS = [
  { id: 'none', name: '无背景', url: '' },
  { id: 'blueprint', name: '图纸', url: 'assets/bg-blueprint.jpg' },
  { id: 'tech', name: '科技蓝', url: 'assets/bg-tech.jpg' }
];

let cfg = { bg: 'none', custom: '', opacity: 70, blur: 2 };

export function init() {
  load();
  apply();
  const btn = $('#btnAppearance');
  if (btn) btn.addEventListener('click', openAppearance);
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && typeof s === 'object') cfg = { ...cfg, ...s };
  } catch { /* 坏数据就用默认 */ }
}

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* 配额满就只在本次生效 */ }
}

function urlOf(c) {
  if (c.bg === 'custom') return c.custom || '';
  return PRESETS.find(p => p.id === c.bg)?.url || '';
}

export function apply() {
  const layer = $('#appBg');
  if (!layer) return;
  const url = urlOf(cfg);
  if (!url) {
    layer.style.backgroundImage = '';
    layer.style.opacity = '0';
    document.body.classList.remove('has-app-bg');
    return;
  }
  layer.style.backgroundImage = `url("${url}")`;
  layer.style.opacity = String(Math.max(0, Math.min(1, cfg.opacity / 100)));
  layer.style.filter = cfg.blur ? `blur(${cfg.blur}px)` : 'none';
  document.body.classList.add('has-app-bg');
}

/** 打开设置弹窗 */
export function openAppearance() {
  const wrap = el('div', { class: 'appearance-form' });

  const picker = el('div', { class: 'bg-picker' });
  const renderPicker = () => {
    picker.innerHTML = '';
    for (const p of PRESETS) {
      const item = el('button', {
        class: 'bg-item' + (cfg.bg === p.id ? ' active' : ''),
        type: 'button',
        dataset: { bg: p.id }
      }, [
        el('span', { class: 'bg-thumb', style: p.url ? `background-image:url("${p.url}")` : '' , text: p.url ? '' : '无' }),
        el('span', { class: 'bg-name', text: p.name })
      ]);
      item.addEventListener('click', () => { cfg.bg = p.id; renderPicker(); live(); });
      picker.append(item);
    }
    /* 自定义上传 */
    const custom = el('button', {
      class: 'bg-item' + (cfg.bg === 'custom' ? ' active' : ''), type: 'button'
    }, [
      el('span', { class: 'bg-thumb', style: cfg.custom ? `background-image:url("${cfg.custom}")` : '', text: cfg.custom ? '' : '＋' }),
      el('span', { class: 'bg-name', text: '自定义' })
    ]);
    const file = el('input', { type: 'file', accept: 'image/*', style: 'display:none' });
    custom.append(file);
    custom.addEventListener('click', () => { if (!cfg.custom) file.click(); else { cfg.bg = 'custom'; renderPicker(); live(); } });
    file.addEventListener('change', async () => {
      const f = file.files?.[0];
      if (!f) return;
      if (f.size > 3 * 1024 * 1024) return toast('图片超过 3MB，请先压缩', 'warn');
      const reader = new FileReader();
      reader.onload = () => {
        cfg.custom = String(reader.result || '');
        cfg.bg = 'custom';
        renderPicker();
        live();
      };
      reader.readAsDataURL(f);
    });
    picker.append(custom);
  };
  renderPicker();

  const op = el('input', { type: 'range', min: '0', max: '100', value: String(cfg.opacity), class: 'range' });
  const opv = el('span', { class: 'small muted', text: cfg.opacity + '%' });
  const bl = el('input', { type: 'range', min: '0', max: '20', value: String(cfg.blur), class: 'range' });
  const blv = el('span', { class: 'small muted', text: cfg.blur + ' px' });

  const live = () => { apply(); opv.textContent = cfg.opacity + '%'; blv.textContent = cfg.blur + ' px'; };
  op.addEventListener('input', () => { cfg.opacity = Number(op.value); live(); });
  bl.addEventListener('input', () => { cfg.blur = Number(bl.value); live(); });

  wrap.append(
    el('p', { class: 'small muted', text: '背景只影响你自己的界面，不影响别人，也不会写进数据库。' }),
    picker,
    el('label', { class: 'row', style: 'gap:8px;align-items:center;margin-top:10px' }, [el('span', { text: '透明度', style: 'width:64px' }), op, opv]),
    el('label', { class: 'row', style: 'gap:8px;align-items:center' }, [el('span', { text: '模糊', style: 'width:64px' }), bl, blv])
  );

  modal('界面外观', wrap, [
    { label: '恢复默认', onClick: () => { cfg = { bg: 'none', custom: '', opacity: 70, blur: 2 }; save(); apply(); return false; } },
    { label: '取消' },
    { label: '保存', primary: true, onClick: () => { save(); apply(); toast('外观已保存', 'ok'); } }
  ]);
}
