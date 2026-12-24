/*
 * 把现行 30 章手册按 6 大模块重组，内容完整保留，只做：
 *   1. 章标题 h2 → 归入大章下的 h3（小节），原 h3 → h4
 *   2. 删除少量实现细节（cron/API 命令/并发参数/脉冲时长）
 *   3. 27/28/29 章内容并入对应模块
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const blocks = JSON.parse(fs.readFileSync(path.join(ROOT, '.tmp', 'manual-blocks.json'), 'utf8'));
const css = fs.readFileSync(path.join(ROOT, '.tmp', 'manual-css.txt'), 'utf8');
const archSvg = fs.readFileSync(path.join(ROOT, '.tmp', 'manual-svg0.txt'), 'utf8');
const flowSvg = fs.readFileSync(path.join(ROOT, '.tmp', 'manual-svg1.txt'), 'utf8');
/* 原手册正文里的 ${img(...)} / ${note(...)} 是模板插值，
 * 提取成纯字符串后需要在此求值，否则 21 张界面实拍图会丢失。 */
function evalInterpolations(text, chapterNo) {
  let n = 0;
  return String(text)
    .replace(/\$\{img\('([^']+)',\s*'([^']*)'\)\}/g, (m, file, cap) => {
      // 软著说明书用基础界面截图（无校徽），师生手册用真实界面：与 manual.mjs 同口径
      const sub = process.env.MCULAB_MANUAL_IMAGES === 'soft' ? 'soft' : 'real';
      const pick = file.replace(/^\.playwright-cli\//, `.playwright-cli/${sub}/`);
      let fp = path.join(ROOT, pick);
      if (!fs.existsSync(fp)) fp = path.join(ROOT, file);
      if (!fs.existsSync(fp)) return '';
      const b64 = fs.readFileSync(fp).toString('base64');
      n++;
      const newCap = cap.replace(/^图\s*[\d.]+\s*/, '') || '界面截图';
      return `<figure><img src="data:image/png;base64,${b64}"><figcaption>图 ${chapterNo}-${n} ${newCap}</figcaption></figure>`;
    })
    .replace(/\$\{note\('([^']*)'\)\}/g, (m, t) => `<div class="note"><b>注意</b>${t}</div>`)
    .replace(/\$\{warn\('([^']*)'\)\}/g, (m, t) => `<div class="warn"><b>警告</b>${t}</div>`);
}


const byIdx = (i) => blocks[i].body;
const stripH2 = (body) => body.replace(/^<h2>[^<]+<\/h2>/, '');
// h3 → h4（原小节降级）；章内没有其他 h2
const demote = (body) => stripH2(body)
  .replace(/<h3>\d+(?:\.\d+)*\s*/g, '<h4>')   // 去原小节编号
  .replace(/<\/h3>/g, '</h4>');

/* 删实现细节（精确片段，只删这些，其余全留） */
const dropFragments = [
  // 24 章：备份脚本与运维动作（保留数据存放与安全措施）
  /  <h3>24\.2 备份与恢复<\/h3>[\s\S]*?<\/ol>\n  <p>建议每次实验课后执行一次备份。<\/p>\n/,
  /  <h3>24\.4 常见运维动作<\/h3>[\s\S]*?<\/table>`?;?$/,
  // 29 章名单补全：API 与命令行执行方式 → 换成界面操作
  /  <h3>29\.2 执行方式<\/h3>\n  <ul>[\s\S]*?<\/ul>/,
  // 27 章：并发路数与调用成本
  /（每页 6 人、3 路并发，进度实时显示）/,
  /\n  \$\{note\('AI 只在教师点击时调用，平台从不后台自动评分；每次调用消耗约 0\.002~0\.004 元（按文本计）。'\)\}/,
  // 28 章：按键补丁说明
  /\n  \$\{note\('仿真页面板同时提供"按键（点击 = 按一下）"一行：运行中直接点按钮即可按下对应按键，不必回到原理图。'\)\}/
];
function clean(body) {
  let s = body;
  for (const re of dropFragments) s = s.replace(re, '');
  return s;
}

/* 6 大模块 → 原章节映射（序号为 blocks 索引；null 表示并入别处或已删） */
const GROUPS = [
  {
    title: '一、软件概述',
    parts: [
      { n: '1.1', t: '软件概述与功能组成', i: 0 },
      { n: '1.2', t: '软件架构与实验流程', i: 2 }
    ]
  },
  {
    title: '二、运行环境与启动',
    parts: [{ n: '2.1', t: '运行环境与启动', i: 1 }]
  },
  {
    title: '三、学生端功能',
    parts: [
      { n: '3.1', t: '账号与登录', i: 3 },
      { n: '3.2', t: '实验题目与实验任务', i: 4 },
      { n: '3.3', t: '代码编辑与在线编译', i: 5 },
      { n: '3.4', t: '原理图编辑', i: 6 },
      { n: '3.5', t: '仿真运行', i: 7 },
      { n: '3.6', t: '虚拟仪器（含示波器）', i: 8, extra: 27 },
      { n: '3.7', t: '实验报告', i: 9 },
      { n: '3.8', t: '答疑', i: 10 }
    ]
  },
  {
    title: '四、教师端功能',
    parts: [
      { n: '4.1', t: '教师后台总览', i: 11 },
      { n: '4.2', t: '班级与学情统计', i: 12 },
      { n: '4.3', t: '学生名单管理（含批量导入与名单匹配）', i: 13, extra: 14, extra2: 28 },
      { n: '4.4', t: '学情明细与高频错误分析', i: 15, extra: 20 },
      { n: '4.5', t: '实验任务管理与批量发布', i: 16, extra: 24 },
      { n: '4.6', t: '成绩册与评分（含 AI 辅助评分）', i: 17, extra: 26 },
      { n: '4.7', t: '开放性命题', i: 18 },
      { n: '4.8', t: 'AI 知识库与联网搜索', i: 19 },
      { n: '4.9', t: '大模型设置与平台设置', i: 21, extra: 22 },
      // 软著说明书采用基础界面（无外观功能），故不收录"界面外观"一章
      { n: '4.10', t: '数据、安全与账户管理', i: 23 },
      { n: '4.11', t: '题库条目管理', i: 30 },
      { n: '4.12', t: '报告图片、录制回看与 AI 消耗统计', i: 31 }
    ]
  },
  {
    title: '五、典型使用流程',
    parts: [{ n: '5.1', t: '实验流程', i: 2, flowOnly: true }]
  },
  {
    title: '六、常见问题',
    parts: [{ n: '6.1', t: '常见问题', i: 29 }]
  }
];

export function buildManualV2Full({ name, version }) {
  const s = [];
  // 封面与目录
  s.push(`<section class="cover">
    <h1>${name}</h1><h2>用 户 手 册</h2>
    <table class="cover-tb">
      <tr><th>版本号</th><td>${version}</td></tr>
      <tr><th>适用对象</th><td>教师与学生</td></tr>
      <tr><th>软件类型</th><td>浏览器端教学仿真软件</td></tr>
    </table>
  </section>`);
  s.push(`<section class="toc"><h2>目　录</h2><ol>
    <li>软件概述</li><li>运行环境与启动</li><li>学生端功能</li>
    <li>教师端功能</li><li>典型使用流程</li><li>常见问题</li>
  </ol></section>`);

  for (const g of GROUPS) {
    const body = [];
    body.push(`<h2>${g.title}</h2>`);
    for (const p of g.parts) {
      body.push(`<h3>${p.n} ${p.t}</h3>`);
      if (p.flowOnly) {
        body.push('<p>一次完整实验包含八个环节。编译失败时返回编辑环节，处理后可再次编译。</p>');
        body.push(`<figure class="diagram">${flowSvg}<figcaption>图 5-1 实验流程</figcaption></figure>`);
        continue;
      }
      const add = (i) => {
        if (i == null) return;
        let b = evalInterpolations(demote(clean(byIdx(i))), g.title.match(/^[一二三四五六]/)[0] && '一二三四五六'.indexOf(g.title[0]) + 1);
        // 原 27/28/29 的小节编号保留会与新编号冲突，统一改为"参见"式标题
        if ([26, 27, 28].includes(i)) b = b.replace(/<h4>2[789]\.\d+[^<]*<\/h4>/g, '');
        body.push(b);
      };
      add(p.i); add(p.extra); add(p.extra2);
    }
    s.push(`<section>${body.join('\n')}</section>`);
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${name} ${version} 用户手册</title>
<style>${css}</style><body>${s.join('')}</body></html>`;
}
