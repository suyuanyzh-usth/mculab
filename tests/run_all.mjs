import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const suites = [
  ['oracle.test.mjs', '内核交叉验证（对照 SDCC/ucsim_51）'],
  ['core.test.mjs', '内核 / 汇编器 / HEX 单元测试'],
  ['circuit.test.mjs', '原理图 / 网表 / 器件仿真'],
  ['experiments.test.mjs', '内置实验端到端行为验证'],
  ['compile.test.mjs', '编译服务（SDCC 调用链 + Keil 兼容）'],
  ['api.test.mjs', '服务端 API 与数据库'],
  ['client.test.mjs', '前端 API 客户端契约（登录 401 语义/输入归一化）'],
  ['roster.test.mjs', '名单准入与注册安全'],
  ['report-assets.test.mjs', '报告图片拆存与AI Token统计'],
  ['assignment-bank.test.mjs', '题库发布实验可新建实验任务'],
  ['login-fallback.test.mjs', '学号/姓名登录不被停用账号抢占'],
  ['deploy.test.mjs', '部署关键假设（PORT/数据目录/无 SDCC 降级）'],
  ['invite.test.mjs', '教师注册与邀请码'],
  ['grade.test.mjs', '实验任务过程记录与成绩册'],
  ['kb-open.test.mjs', '知识库检索与开放性命题'],
  ['bank-publish.test.mjs', '题库发布为实验携带手绘原理图'],
  ['draft.test.mjs', '预设只保存不发布草稿流程'],
  ['problem-delete.test.mjs', '删除实验题目与内置题保护'],
  ['publish-persist.test.mjs', '发布状态重启持久化(不被seed覆盖)'],
  ['publish-switches.test.mjs', '两层独立公开开关与AI参考代码'],
  ['bank-lcd.test.mjs', '题库LCD1602题(接线/结点/显示Welcome)'],
  ['junction-sim.test.mjs', '结点入仿真网表+按键连通性+删线清结点'],
  ['scope-trigger.test.mjs', '示波器触发公式(不越界/40%位置/环绕)'],
  ['scope-stable.test.mjs', '示波器稳定触发(平滑正弦/方波/锯齿整周期推进)'],
  ['bank-wave-gen.test.mjs', '题库实物波形发生器(接线/无短路/连续波形)'],
  ['bank-junctions.test.mjs', '题库手绘图T型交叉结点完整性+电源域'],
  ['diag-locate.test.mjs', '诊断卡片可定位targets+电源端点对齐'],
  ['lcd-busy.test.mjs', 'LCD1602标准读忙程序仿真'],
  ['potentiometer.test.mjs', '滑动变阻器器件'],
  ['varcap.test.mjs', '可调电容器件'],
  ['circuit-edit.test.mjs', '编辑交互不变量(端子/移动导线)'],
  ['device-update.test.mjs', '器件更新(端子对齐/LCD/排阻)'],
  ['network.test.mjs', '网络适应性（gzip/304/PWA/反代感知）'],
  ['settings-restore.test.mjs', '快照恢复携带 settings（AI 配置/名单/发布开关）']
];

console.log('================================================================');
console.log(' 芯跳实验室 —— 全量测试');
console.log('================================================================\n');

let totalFail = 0, totalPass = 0, skipped = 0;
for (const [file, title] of suites) {
  const p = path.join(ROOT, 'tests', file);
  if (!fs.existsSync(p)) { console.log(`— 跳过 ${title}（缺少 ${file}）\n`); skipped++; continue; }
  console.log(`▶ ${title}  [${file}]`);
  const r = spawnSync(node, [p], { cwd: ROOT, encoding: 'utf8', timeout: 600000 });
  const out = (r.stdout || '') + (r.stderr || '');
  // 只打印关键行，避免刷屏
  const lines = out.split('\n');
  const keep = lines.filter(l => /\[FAIL\]|\[ERR \]|结果:|Error|error:|异常|失败/.test(l));
  console.log(keep.length ? keep.join('\n') : '  （无输出摘要）');
  if (r.status !== 0) { totalFail++; console.log(`  ✗ 该套件未通过（exit=${r.status}）`); }
  else totalPass++;
  console.log('');
}

console.log('================================================================');
console.log(` 套件: ${totalPass} 通过 / ${totalFail} 失败 / ${skipped} 跳过`);
console.log('================================================================');

// 软著材料新鲜度：与代码同步更新，是每轮必做项，漏掉直接判失败
{
  const sw = spawnSync(node, [path.join(ROOT, 'tools', 'check_sw_freshness.mjs')], { cwd: ROOT, encoding: 'utf8' });
  const o = ((sw.stdout || '') + (sw.stderr || '')).trim();
  if (o) console.log(o);
  if (sw.status !== 0) totalFail++;
}

// 可选的 bash 侧前置步骤提示
if (!fs.existsSync(path.join(ROOT, 'tests', 'fixtures'))) {
  console.log('\n提示：oracle 交叉验证需要先用 bash 生成参照数据：');
  console.log('  bash tools/make_oracle_fixtures.sh');
}
process.exit(totalFail === 0 ? 0 : 1);
