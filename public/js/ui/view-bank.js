/*
 * view-bank.js — 教师端「题库」
 *
 * 与「实验项目」分开的教师私有素材库：存题目说明、起始代码、对应的原理图预设
 * （PRESETS 键名）。学生端没有这个视图，也没有对应接口；后续"发布实验 / 开放题"
 * 会从这里调用条目（届时再选择是否公布原理图与代码）。
 */
import { $, api, toast, modal, confirmBox, esc, el } from './core.js';
import { PRESETS } from '../schematic/schematic.js';

let items = [];

export function init() {
  $('#bankNew').addEventListener('click', () => editItem(null));
}

export async function show() {
  await load();
}

export function hide() { }

async function load() {
  try {
    const r = await api('/api/teacher/bank');
    items = r.items || [];
    render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

function render() {
  const box = $('#bankList');
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<div class="empty">题库为空——点右上角「新建题目」添加。</div>';
    return;
  }
  for (const it of items) {
    const presetName = it.preset ? (PRESETS[it.preset] ? it.preset : it.preset + '（缺失）') : '无';
    const node = el('div', { class: 'bank-item' }, [
      el('div', { class: 'bi-top' }, [
        el('b', { text: it.title }),
        el('span', { class: 'tag ' + (it.published ? 'done' : 'warn'), text: it.published ? '已启用' : '未启用' })
      ]),
      el('div', { class: 'bi-meta muted small', text: '原理图预设：' + presetName }),
      el('div', { class: 'bi-actions' }, [
        el('button', { class: 'btn sm', text: '查看', onclick: () => viewItem(it) }),
        el('button', { class: 'btn sm ghost', text: '编辑', onclick: () => editItem(it) }),
        el('button', { class: 'btn sm ghost', text: '删除', onclick: () => removeItem(it) })
      ])
    ]);
    box.append(node);
  }
}

function viewItem(it) {
  modal(it.title, `
    <div class="bank-view"><b>题目说明</b><pre>${esc(it.statement || '（无）')}</pre>
    <b>起始代码</b><pre>${esc(it.starter || '（无）')}</pre></div>`);
}

function editItem(it) {
  const presetOpts = Object.keys(PRESETS).map(k =>
    `<option value="${k}" ${it && it.preset === k ? 'selected' : ''}>${k}</option>`).join('');
  modal(it ? '编辑题库题目' : '新建题库题目', `
    <label class="fld">标题 <input id="bkTitle" value="${esc(it?.title || '')}"></label>
    <label class="fld">原理图预设（PRESETS 键，可留空）
      <select id="bkPreset"><option value="">（无）</option>${presetOpts}</select></label>
    <label class="fld">题目说明 <textarea id="bkStatement" rows="6">${esc(it?.statement || '')}</textarea></label>
    <label class="fld">起始代码 <textarea id="bkStarter" rows="8">${esc(it?.starter || '')}</textarea></label>
    <label class="fld chk"><input type="checkbox" id="bkPub" ${(!it || it.published) ? 'checked' : ''}> 启用（供发布实验/开放题调用）</label>`,
    [{
      label: '保存', primary: true, onClick: async () => {
        try {
          await api('/api/teacher/bank', {
            method: 'POST',
            body: {
              id: it?.id || undefined,
              title: $('#bkTitle').value,
              statement: $('#bkStatement').value,
              starter: $('#bkStarter').value,
              preset: $('#bkPreset').value,
              published: $('#bkPub').checked
            }
          });
          toast('已保存', 'ok');
          await load();
          return true;   // 关闭弹窗
        } catch (e) {
          toast(e.message, 'err');
          return false;  // 保存失败保持弹窗
        }
      }
    }]);
}

async function removeItem(it) {
  const ok = await confirmBox('删除题库题目', `确定删除「${it.title}」？此操作不可恢复。`);
  if (!ok) return;
  try {
    await api('/api/teacher/bank/delete', { method: 'POST', body: { id: it.id } });
    toast('已删除', 'ok');
    await load();
  } catch (e) { toast(e.message, 'err'); }
}
