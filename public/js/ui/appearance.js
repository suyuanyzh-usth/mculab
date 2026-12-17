/*
 * appearance.js — 界面外观（背景图 / 透明度 / 模糊）
 *
 * 学生和教师都能用：顶栏「外观」按钮打开，设置存在浏览器本地（localStorage）。
 * 背景层是 body 下的固定 div，配合 CSS：开启背景后面板变成半透明白，
 * 既能看到底图又不影响读代码。
 */
import { $, el, toast, modal } from './core.js';

const KEY = 'mculab.appearance';
/*
 * 两张内置背景是"备选项"：科技蓝、图纸。
 * 不再提供"无"，想关掉把透明度拉到 0 即可；另外保留自定义上传。
 */
/*
 * 两张内置背景（用户指定）：
 *   科技蓝  = 蓝色电路 + 校徽
 *   高级灰  = 网格图纸 + 校徽 + 芯片插画
 * 文件名带版本后缀是有意的：之前同名的图片被浏览器/SW 缓存住，
 * 换成新图后缩略图仍显示旧图（"图纸"一直是张深色截图，就是这么来的）。
 */
/*
 * 两张内置背景（用户指定）。它们本身都很淡（均值都在 234~242），
 * 单靠原图在缩略图或加了模糊之后几乎分不出来，所以这里给每张配一个
 * 渲染滤镜，把各自的调性拉开：科技蓝更蓝、高级灰更中性。
 */
/*
 * 文件名带 -v2：这三轮里 bg-tech.jpg 这个地址先后放过多张不同的图，
 * 浏览器按 URL 缓存，于是"科技蓝"一直显示的是某次缓存下来的灰图。
 * 换名（并保留 -v2 后缀）是唯一可靠的破缓存办法。
 */
const PRESETS = [
  {
    id: 'tech', name: '科技蓝', url: 'assets/bg-blue-v2.jpg', accent: '#2f6fdb',
    filter: 'saturate(2.3) brightness(.95)',
    // 半透明覆盖层用"淡蓝"而不是白：这样即使把模糊拉到 14px、只看得到一片色块，
    // 科技蓝也还是蓝的，不会和高级灰混淆。
    veil: [208, 224, 250]
  },
  {
    id: 'gray', name: '高级灰', url: 'assets/bg-gray-v2.jpg', accent: '#7a838f',
    filter: 'saturate(.55) brightness(1.02)',
    veil: [232, 232, 230]
  }
];

let cfg = { bg: 'tech', custom: '', opacity: 55, blur: 2 };

/**
 * 基础模式（软著截图用）：URL 带 ?softcopy=1 时启用。
 * 目的：软著说明书不能用学校专用界面（校徽背景），但又必须展示最新功能，
 * 因此用同一份代码加开关，切到"无背景、隐藏外观入口"的基础界面。
 * 关键：不带参数时行为完全不变——主平台的外观功能不受任何影响。
 * 只改本页外观，不写 localStorage，不污染正常账号的外观设置。
 */
export function isSoftcopy() {
  try { return new URLSearchParams(location.search).get('softcopy') === '1'; }
  catch { return false; }
}

export function init() {
  if (isSoftcopy()) {
    // 基础界面：清掉背景层与面板背景，隐藏「外观」按钮，不读取也不写入本地外观设置
    document.body.classList.add('softcopy');
    const layer = $('#appBg');
    if (layer) { layer.style.backgroundImage = ''; layer.style.opacity = '0'; }
    document.body.style.removeProperty('--app-bg-url');
    document.body.classList.remove('has-app-bg');
    const btn = $('#btnAppearance');
    if (btn) btn.hidden = true;
    return;
  }
  load();
  apply();
  const btn = $('#btnAppearance');
  if (btn) btn.addEventListener('click', openAppearance);
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && typeof s === 'object') cfg = { ...cfg, ...s };
    // 旧版本存的是 blueprint / none，统一迁到新的两项上
    if (cfg.bg === 'blueprint') cfg.bg = 'gray';
    if (cfg.bg === 'none') cfg.bg = 'tech';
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
    document.body.style.removeProperty('--app-bg-url');
    return;
  }
  /*
   * 关键：背景层本身保持**不透明**，用一层白色纱（linear-gradient）来调"浓淡"。
   * 早先用 layer.opacity 做透明度，Chromium 合成器在半透明固定层上会复用旧纹理，
   * 表现为半透明面板下透出上一个页面的内容（切到 IDE 能看到实验题目页的鬼影）。
   * 让这一层不透明，就逼着合成器重新绘制。
   */
  const veil = 1 - Math.max(0, Math.min(1, cfg.opacity / 100));
  const preset = PRESETS.find(p => p.id === cfg.bg);
  const [vr, vg, vb] = preset?.veil || [255, 255, 255];
  layer.style.backgroundColor = '#f7f9fc';
  layer.style.backgroundImage = `linear-gradient(rgba(${vr},${vg},${vb},${veil.toFixed(3)}), rgba(${vr},${vg},${vb},${veil.toFixed(3)})), url("${url}")`;
  layer.style.opacity = '1';
  /*
   * 同时把背景"贴"进每个面板（background-attachment: fixed 会让各面板共用同一张图，
   * 视觉上仍是一整块全局背景）。这样面板自身是不透明的，不依赖合成器叠加，
   * 也就不会再出现"半透明面板透出上一页"的怪象。
   */
  document.body.style.setProperty('--app-bg-url', `url("${url}")`);
  document.body.style.setProperty('--app-bg-veil', veil.toFixed(3));
  /*
   * 这两张底图本身非常淡（均值 RGB≈234,237,244），直接铺在磨砂面板后面
   * 看起来还是白的。这里压一点亮度、提对比与饱和度，纹路（校徽、电路）
   * 才能透出来；模糊仍由滑块控制。
   */
  const blur = cfg.blur ? `blur(${cfg.blur}px) ` : '';
  /*
   * 注意：contrast 会把"比中灰亮"的像素推得更亮（底图均值 234 左右，加对比反而更白），
   * 有效的是 brightness 压暗 + saturate 提色。
   * 每张图用各自的滤镜：科技蓝提饱和到 2.3（否则就是一盘灰白），
   * 高级灰反而降饱和，保持"图纸"的中性感 —— 这样两张一眼能分开。
   */
  layer.style.filter = `${blur}${preset?.filter || 'brightness(0.92) saturate(1.2)'}`;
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
        el('span', { class: 'bg-thumb', style: p.accent ? `--accent:${p.accent}` : '' }, [
          // 用 <img> 而不是 background：background 的 cover 会把整幅图裁成一条，
          // 两张图的区别恰好都在边缘（图框 / 走线），一裁就看不出来了。
          p.url ? el('img', { src: p.url, alt: p.name, loading: 'lazy' }) : el('span', { class: 'bg-none', text: '无' })
        ]),
        el('span', { class: 'bg-name', text: p.name })
      ]);
      item.addEventListener('click', () => { cfg.bg = p.id; renderPicker(); live(); });
      picker.append(item);
    }
    /* 自定义上传 */
    const custom = el('button', {
      class: 'bg-item' + (cfg.bg === 'custom' ? ' active' : ''), type: 'button'
    }, [
      el('span', {
        class: 'bg-thumb',
        style: cfg.custom ? `background-image:url("${cfg.custom}");background-size:cover;background-position:center` : '',
        text: cfg.custom ? '' : '＋'
      }),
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
    { label: '恢复默认', onClick: () => { cfg = { bg: 'tech', custom: '', opacity: 55, blur: 2 }; save(); apply(); return false; } },
    { label: '取消' },
    { label: '保存', primary: true, onClick: () => { save(); apply(); toast('外观已保存', 'ok'); } }
  ]);
}
