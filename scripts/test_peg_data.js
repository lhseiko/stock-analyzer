#!/usr/bin/env node
/**
 * scripts/test_peg_data.js — 任务卡 #061 A 股 PEG 取数接线守卫（零网络）
 *
 * 覆盖：
 *   ① 取数脚本 stock_value_em.py 的输出契约（ok/peg/peTtm/date/source，PEG<=0 降级）
 *   ② lib/stockData.js：A 股 fundamentals 注入 peg + 口径字段，失败返回 null
 *   ③ lib/analysis.js：metrics 透出 pegSource/pegPeTtm/pegDate + persistPeg 落盘
 *   ④ 前端 app.js：PEG 显示真值 / 失败显示 --，PE 口径只在悬停提示、不与本卡 PE 并列
 *
 * 运行： node scripts/test_peg_data.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.error('  ✗ ' + m); } };
const section = t => console.log('\n===== ' + t + ' =====');

section('§1 取数脚本存在与输出契约');
const py = read('scripts/stock_value_em.py');
ok(py.includes('stock_value_em'), '调用 akshare.stock_value_em');
ok(py.includes("'PEG值'"), '读取 PEG值 列');
ok(py.includes("'PE(TTM)'"), '同读取 PE(TTM) 列（口径标注用）');
ok(py.includes('iloc[::-1]'), '从最近一日往前取（末行=最新交易日）');
ok(/if p is None:\s*\n\s*continue/.test(py), 'PEG 无效时继续往前找，不编造');
ok(py.includes("'peg': None"), '失败时 peg=null 降级');
ok(py.includes('ensure_ascii=False'), 'JSON 输出 UTF-8 中文不转义');

section('§2 stockData.js 注入接线');
const sd = read('lib/stockData.js');
ok(/async function fetchPeg\(/.test(sd), 'fetchPeg 异步取数函数存在');
ok(/findPythonForScript\(\)/.test(sd.slice(sd.indexOf('async function fetchPeg'), sd.indexOf('async function fetchPeg') + 900)), '复用 findPythonForScript 选解释器');
ok(/PEG_CACHE_TTL\s*=\s*60\s*\*\s*1000/.test(sd), '60s 缓存（防频繁调用）');
ok(/stock_value_em\.py/.test(sd), '指向取数脚本');
ok(/j\.ok && typeof j\.peg === 'number' && j\.peg > 0/.test(sd), '仅 peg>0 才采纳，其余 null');
ok(/return null; \/\/ 失败静默降级/.test(sd), '取数失败返回 null 不阻断');
ok(/quote\.fundamentals\.peg = pegInfo\.peg/.test(sd), 'A 股 fundamentals 注入 peg');
ok(/quote\.fundamentals\.pegPeTtm = pegInfo\.peTtm/.test(sd), '注入 pegPeTtm（口径标注，不改 pe）');
ok(!/quote\.fundamentals\.pe\s*=.*peg/.test(sd), '未用 PEG 覆盖腾讯 PE（口径隔离）');

section('§3 analysis.js 透出与落盘');
const an = read('lib/analysis.js');
ok(/result\.metrics\.peg = f\.peg \|\| 0/.test(an), 'metrics.peg 读 fundamentals.peg');
ok(/result\.metrics\.pegSource = f\.pegSource/.test(an), '透出 pegSource');
ok(/result\.metrics\.pegPeTtm = f\.pegPeTtm/.test(an), '透出 pegPeTtm');
ok(/result\.metrics\.pegDate = f\.pegDate/.test(an), '透出 pegDate');
ok(/persistPeg\([\s\S]{0,120}result\.metrics\.peg, f\.pegSource\)/.test(an), 'persistPeg 带 source 落盘');
ok(/const result = computeFundamentalScore\([\s\S]{0,500}result\.metrics\.pegSource = f\.pegSource/.test(an), '新引擎正常路径同样透出 PEG 口径（非仅 legacy 兜底）');

section('§4 前端展示（口径隔离）');
const fe = read('public/js/app.js');
const feLines = fe.split('\n');
const pegStart = feLines.findIndex(l => l.includes("['PEG'") && l.includes('m.peg'));
// PEG 行跨多行（显示值/提示/周期），从起始行向后拼到该行结束符 ],
let pegLine = pegStart >= 0 ? feLines[pegStart] : '';
for (let i = pegStart + 1; i < feLines.length && pegStart >= 0; i++) {
  pegLine += '\n' + feLines[i];
  if (feLines[i].includes("],")) break;
}
ok(pegStart >= 0, 'PEG 行存在');
// 20261129f：PEG 有效性 = 有值 且 取数日 ≤400 天。过期口径（如 688289 停在 2020-12-31）
// 显示 `--`，不得把旧值当当前信号 —— 与 lib/valueTrap.js 的 400 天口径必须同源。
ok(/const pegOk = m\.peg > 0 && pegFresh\(m\.pegDate\)/.test(fe), '前端 PEG 有效性 = 有值 且 取数日新鲜');
ok(/pegOk \? m\.peg\.toFixed\(2\) : '--'/.test(pegLine), 'peg 有效显示数值、否则 --（失败/过期回退）');
ok(/m\.peg > 0\s*\n?\s*\?\s*`PEG · 东财取数日停在/.test(pegLine), '过期时提示「取数日停在 X，不作为当前估值信号」');
ok(/pegOk \? \(m\.pegDate \|\| '--'\) : '--'/.test(pegLine), '过期时期间列同样置 --，不残留旧日期');
const pfBlock = (() => {
  const b = fe.indexOf('PEG_FRESH_BEGIN');
  const e = fe.indexOf('PEG_FRESH_END');
  return (b < 0 || e < 0) ? '' : fe.slice(b, e);
})();
ok(/const PEG_MAX_AGE_DAYS = 400/.test(pfBlock), 'pegFresh 阈值常量 400 天显式命名');
ok(/PEG_MAX_AGE_DAYS/.test(pfBlock.slice(pfBlock.indexOf('function pegFresh('))), 'pegFresh 内部引用同一常量，无魔法数字');
// 与引擎同口径：lib/valueTrap.js 也用 400 天，不允许两边各自漂移
const vtSrc = read('lib/valueTrap.js');
const vtMax = (vtSrc.match(/const PEG_MAX_AGE_DAYS = (\d+)/) || [])[1];
const feMax = (pfBlock.match(/const PEG_MAX_AGE_DAYS = (\d+)/) || [])[1];
ok(vtMax && feMax && vtMax === feMax, `前端与引擎 PEG 时效阈值同值（前端 ${feMax} / 引擎 ${vtMax}）`);
ok(/m\.pegPeTtm/.test(pegLine) && /m\.pegDate/.test(pegLine), 'PE 口径与取数日在提示中出现');
ok(/此 PE 与本卡腾讯 PE 口径不同/.test(pegLine), '明确提示两 PE 口径不同，防误读为同一回事');
ok(!/m\.pe\b/.test(pegLine.split('· 来源')[0]), '显示值不引用 m.pe（PEG 与 PE 分离）');

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
