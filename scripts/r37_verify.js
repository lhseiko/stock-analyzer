// scripts/r37_verify.js — 第 37 条 V1 步骤 4 核验：external 补录后 5/20 日主力累计是否恢复、有无串日重复计数
// 判据（07 §二.4）：
//   ① 8 只 12-07/08/09 均有 external 行（main_net 非空）；
//   ② getDaysMerged 读出的交易日**唯一**（无同日两行），且 12-09 为最新一日；
//   ③ 最近 5 日与 20 日主力净额窗口内 external 行数 = 窗口交易日数（未断档）；
//   ④ 3 只已标 stale-dup 的串日行不再进入读取结果。
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..');
const ledger = require(path.join(ROOT, 'lib', 'capitalFlowLedger'));
const { DatabaseSync } = require('node:sqlite');

const SYMBOLS = [
  ['sh600460', '士兰微'], ['sh600909', '华安证券'], ['sh601318', '中国平安'], ['sh603014', '威高血净'],
  ['sh603288', '海天味业'], ['sh688289', '圣湘生物'], ['sz000783', '长江证券'], ['sz000902', '新洋丰'],
];
const DATES = ['2026-12-07', '2026-12-08', '2026-12-09'];

let pass = 0; const fails = [];
const ok = (n, c, x) => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fails.push(n + (x ? ' → ' + x : '')); console.log(`  ✗ ${n}${x ? ' → ' + x : ''}`); } };

const db = new DatabaseSync(path.join(ROOT, 'data', 'stock_analyzer.db'), { readOnly: true });
const extRow = db.prepare(`SELECT main_net, source FROM capital_flow_daily WHERE symbol=? AND trade_date=? AND main_net IS NOT NULL AND status='ok'`);

console.log('[1] 8 只 × 3 天 external 行是否齐');
for (const [sym, name] of SYMBOLS) {
  const missing = [];
  for (const d of DATES) if (!extRow.get(sym, d)) missing.push(d);
  ok(`${sym} ${name} 三天齐`, missing.length === 0, '缺 ' + missing.join(','));
}

console.log('\n[2] getDaysMerged 读取：交易日唯一、最新日=12-09、5/20 日窗口无断档');
for (const [sym, name] of SYMBOLS) {
  const days = ledger.getDaysMerged(sym, 40) || [];
  const dates = days.map((x) => x.date);
  const dup = dates.length - new Set(dates).size;
  ok(`${sym} 交易日无重复`, dup === 0, `重复 ${dup} 条`);
  ok(`${sym} 最新交易日=2026-12-09`, dates[dates.length - 1] === '2026-12-09', dates[dates.length - 1]);
  // 最近 5 / 20 个交易日窗口内，主力（external）覆盖是否满窗
  const last5 = days.slice(-5), last20 = days.slice(-20);
  const main5 = last5.filter((x) => x.mainNet != null).length;
  const main20 = last20.filter((x) => x.mainNet != null).length;
  ok(`${sym} 近 5 日主力覆盖 5/5`, main5 === 5, `${main5}/5`);
  ok(`${sym} 近 20 日主力覆盖 20/20`, main20 === 20, `${main20}/20`);
  const sum5 = last5.reduce((a, x) => a + (x.mainNet || 0), 0);
  const sum20 = last20.reduce((a, x) => a + (x.mainNet || 0), 0);
  console.log(`     ${sym} 近 5 日主力合计 ${(sum5 / 1e8).toFixed(3)} 亿｜近 20 日 ${(sum20 / 1e8).toFixed(3)} 亿｜最新一日 ${(days[days.length - 1].mainNet / 1e8).toFixed(3)} 亿`);
}

console.log('\n[3] 串日行不再参与读取（三只 12-08）');
for (const s of ['sz000786', 'sz000889', 'sz002173']) {
  const days = ledger.getDaysMerged(s, 10) || [];
  ok(`${s} 12-08 已不在读到序列中`, !days.some((x) => x.date === '2026-12-08'), days.map((x) => x.date).join(','));
}

console.log('\n[4] 页面消费口径：summarizeMoneyFlow 的 5 日 / 20 日主力累计是否不再为 null');
const CF = require(path.join(ROOT, 'lib', 'capitalFlow'));
for (const [sym, name] of SYMBOLS) {
  const sum = CF.summarizeMoneyFlow(ledger.getDaysMerged(sym, 60));
  const s5 = sum.summary && sum.summary['5d'];
  const s20 = sum.summary && sum.summary['20d'];
  ok(`${sym} ${name} 5 日主力累计有值`, !!s5, JSON.stringify(s5));
  ok(`${sym} ${name} 20 日主力累计有值`, !!s20, JSON.stringify(s20));
  if (s5 && s20) console.log(`     ${sym} 5d=${JSON.stringify(s5).slice(0, 120)}\n         20d=${JSON.stringify(s20).slice(0, 120)}`);
}

console.log(`\n结果：${pass}/${pass + fails.length}`);
if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exitCode = 1; }

