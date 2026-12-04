#!/usr/bin/env node
/**
 * 第 10 条 0-2 · G2 口径重复表（只读扫描）
 * 1) 自动扫描 lib/**、public/js/**、server.js 的同名函数（跨文件 ≥2 次）；
 * 2) 输出人工判定的首批双口径点（种子：ratio20 / changePct / moneyFlow.source /
 *    capitalCharts 计分 / 时点口径 / 结论文案），每点带双侧 `文件:行号`。
 * 产物：docs/inventory-g2-caliber.md（只读，无业务副作用）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'inventory-g2-caliber.md');

function walk(dir, acc) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      walk(p, acc);
    } else if (ent.isFile() && p.endsWith('.js')) acc.push(p);
  }
  return acc;
}
const files = [];
walk(path.join(ROOT, 'lib'), files);
walk(path.join(ROOT, 'public', 'js'), files);
files.push(path.join(ROOT, 'server.js'));
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

const fnMap = new Map();
for (const abs of files) {
  const f = rel(abs);
  // 按行剔除注释行后再匹配，避免文档示例里的 function 被计为同名实现
  const src = fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  }).join('\n');
  const re = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  let m;
  const seen = new Set();
  while ((m = re.exec(src))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    if (!fnMap.has(m[1])) fnMap.set(m[1], []);
    fnMap.get(m[1]).push(f);
  }
}
const dupFns = Array.from(fnMap.entries())
  .filter(([, arr]) => arr.length >= 2)
  .sort((a, b) => a[0].localeCompare(b[0]));

const seeds = [
  {
    id: 'G2-1',
    topic: 'ratio20（当日量 ÷ 前20日均量）',
    locations: [
      { ref: 'lib/volumeCaliber.js:10,33-34', note: '判定层口径定义：ratio20 = 当日量 ÷ 前 20 日均量，放量 1.3 / 缩量 0.8' },
      { ref: 'lib/capitalFlow.js:728-730', note: '序列口径注释：前 20 日均量不含当日，与判定层同源' },
      { ref: 'public/js/capitalCharts.js:334-339', note: '前端图注复述同一口径（含盘中半天累计量提示）' },
      { ref: 'public/js/capitalCharts.js:365-366', note: '前端消费 volumeIndicators.series.ratio20Series' },
    ],
    judge: '同义异层：后端算、前端只消费；当前同源，无独立实现。风险是前端若回退自算会分叉。',
    status: '已同源（保留监控）',
  },
  {
    id: 'G2-2',
    topic: 'changePct（涨跌幅）',
    locations: [
      { ref: 'lib/stockData.js:855-867', note: '行情接口字段直取（东财 f3/f170 等）' },
      { ref: 'lib/marketTechnical.js:616', note: '由收盘价与昨收推算：((last-prev)/prev)*100' },
      { ref: 'lib/db.js:141-146', note: '历史库由收盘价推算并四舍五入两位' },
      { ref: 'lib/stockData.js:688', note: '另一接口按字段下标解析' },
    ],
    judge: '同名跨域：行情接口口径 vs 本地历史推算口径。两者可能因复权/精度不同产生小数差；当同一卡片同时混用两源时判为须统一。',
    status: '待判定（跨域，当前按来源隔离）',
  },
  {
    id: 'G2-3',
    topic: 'moneyFlow.source（资金流来源标记）',
    locations: [
      { ref: 'public/js/app.js:3040-3041', note: '前端只认根部 moneyFlow.source === estimated' },
      { ref: 'lib/sameDayJudgment.js:333', note: '同日判定：estimated → 追加「资金流向为接口估算」' },
      { ref: 'lib/stockReview.js:348', note: '复盘元信息透传 moneyFlow.source' },
    ],
    judge: '同一字段三处读，若写入方新增枚举（如 api/estimated/fallback）而读方未同步，会静默漏标注。',
    status: '统一字段名，枚举未集中登记',
  },
  {
    id: 'G2-4',
    topic: 'capitalCharts 资金结论计分',
    locations: [
      { ref: 'lib/capitalFlow.js:1173,1329', note: '后端判定层计分（changePct/ratio20 → vpScore）' },
      { ref: 'public/js/capitalCharts.js:969-981', note: '前端优先消费后端 data.conclusion.score' },
      { ref: 'public/js/capitalCharts.js:991-1072', note: '后端 conclusion 缺失时前端仍有自算回退（score=50 起步）' },
    ],
    judge: '第 13 条已删主自算路径，但回退分支仍在；两套权重若只改后端，前端回退时会给出旧口径分数。',
    status: '主路径已统一，回退分支待登记',
  },
  {
    id: 'G2-5',
    topic: '时点口径（盘中 / 收盘定稿）',
    locations: [
      { ref: 'lib/capitalFlow.js:1450', note: '后端以 dayFinal 区分盘中与收盘定稿' },
      { ref: 'public/js/app.js:2936', note: '前端文案：盘中为半天累计量，收盘后定论' },
    ],
    judge: '同义多处表述：判断「是否定稿」必须只认后端 dayFinal，不得前端按本地时间自判。',
    status: '口径已定，前端需继续只读 dayFinal',
  },
  {
    id: 'G2-6',
    topic: '资金结论文案模板',
    locations: [
      { ref: 'lib/capitalFlow.js:386', note: '后端结论文案：量能 + 当日量÷20日均量模板' },
      { ref: 'public/js/capitalCharts.js:981', note: '前端摘要模板：资金热度 X 分 — 等级' },
    ],
    judge: '前后端各有一套展示文案；改口径措辞时两处须同步，否则同卡上下句矛盾。',
    status: '待统一（第 2 期自证头一并处理）',
  },
];

let generated = 'unknown';
try { generated = execSync('git log -1 --format=%cI', { cwd: ROOT }).toString().trim(); } catch (e) { /* ignore */ }

const lines = [];
lines.push('# G2 · 口径重复表（第 10 条第 0 期盘点）');
lines.push('');
lines.push('- 生成方式：`node scripts/inventory_g2_caliber.js`（只读扫描，无副作用）');
lines.push('- 生成时间基准：git 最后提交 `' + generated + '`');
lines.push('- 扫描范围：`lib/**/*.js` + `public/js/**/*.js` + `server.js`，共 **' + files.length + '** 个文件');
lines.push('- 判定口径（灰区规则）：①「同名不同义」仅在两口径会进入同一卡片/同一结论时才列为须统一；②「同义不同名」按实际消费链判断；③纯域隔离的同名字段（如不同业务的 changePct）列为备查、不强行合并。');
lines.push('');
lines.push('## 1 首批双口径点（种子，逐点双侧引用）');
lines.push('');
lines.push('| # | 口径点 | 位置一（文件:行号） | 位置二（文件:行号） | 判定口径 | 现状 |');
lines.push('|---|---|---|---|---|---|');
for (const s of seeds) {
  const a = s.locations[0];
  const b = s.locations[1] || { ref: '—' };
  const extra = s.locations.slice(2).map((x) => x.ref).join('；');
  lines.push('| ' + s.id + ' | ' + s.topic + ' | `' + a.ref + '`（' + a.note + '） | `' + b.ref + '`（' + (b.note || '') + '）' + (extra ? '；另：`' + extra + '`' : '') + ' | ' + s.judge + ' | ' + s.status + ' |');
}
lines.push('');
lines.push('## 2 同名函数跨文件清单（自动扫描，供人工复核）');
lines.push('');
lines.push('> 说明：同名函数不等于双口径；本表只负责把「同名/疑似同义」摊开，是否合并由第 2 期口径登记表逐个裁决。共 **' + dupFns.length + '** 组。');
lines.push('');
if (dupFns.length === 0) {
  lines.push('无。');
} else {
  lines.push('| # | 函数名 | 出现文件（' + '跨文件数' + '） |');
  lines.push('|---|---|---|');
  dupFns.slice(0, 60).forEach(([name, arr], i) => {
    lines.push('| ' + (i + 1) + ' | `' + name + '` | ' + arr.length + '：' + arr.map((x) => '`' + x + '`').join('、') + ' |');
  });
  if (dupFns.length > 60) lines.push('');
  if (dupFns.length > 60) lines.push('> 仅列前 60 组（按字母序），其余见脚本输出（本文件由脚本生成，可直接重跑）。');
}
lines.push('');
lines.push('## 3 复现命令');
lines.push('');
lines.push('```bash');
lines.push('node scripts/inventory_g2_caliber.js');
lines.push('```');
lines.push('');

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log('[0-2 G2] 已生成 ' + rel(OUT) + '：种子双口径点 ' + seeds.length + ' · 同名函数组 ' + dupFns.length);
