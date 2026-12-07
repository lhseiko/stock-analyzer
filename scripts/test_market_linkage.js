#!/usr/bin/env node
/**
 * test_market_linkage.js — [任务卡 #053] 个股复盘「大盘—个股关联性判定层」守卫（零网络）
 *
 * 用户裁决：这是对两类复盘建立的关联性判定层，不替换原有因子；
 *   个股先经「大盘涨跌幅 / 涨跌家数 / 板块当天行情」三项判定，再决定是否条件引入；
 *   不改历史复盘记录、不升 SCHEMA、不做展示标记。
 *
 * 验证：直接 require 真实导出的纯函数，覆盖判定分支与边界；
 *   静态断言 Context 只新增 marketLinkage 字段、原因子不动、SCHEMA 未升、历史零回填。
 * 运行： node scripts/test_market_linkage.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sr = require('../lib/stockReview');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.error('  ✗ ' + m); } };
const section = t => console.log('\n===== ' + t + ' =====');

const { LINKAGE_RULES: R, sectorSignalOf, readMarketSnapshot, buildMarketLinkage, buildMarketLinkage: build } = sr;

section('§1 阈值口径（与 #052 市场快照同源）');
ok(R.bigMovePct === 1.0 && R.upRatioWide === 0.6 && R.upRatioNarrow === 0.4, '大盘±1% / 家数 0.6·0.4 与 #052 同口径');
ok(R.divergencePct === 0.5, '个股相对大盘乖离阈值 0.5%');

section('§2 判定③ 板块信号（复用既有涨跌停家数，不新增取数）');
ok(sectorSignalOf({ missing: true }) === null, '板块缺失 → null 不臆判');
ok(sectorSignalOf({ limitUp: null, limitDown: 2 }) === null, '家数脏值 → null');
ok(sectorSignalOf({ limitUp: 20, limitDown: 2, total: 100 }) === 1, '净占比×20 钳制：(0.20-0.02)×20=3.6→+1');
ok(sectorSignalOf({ limitUp: 2, limitDown: 20, total: 100 }) === -1, '偏弱反向对称钳制 -1');
ok(sectorSignalOf({ limitUp: 5, limitDown: 5, total: 100 }) === 0, '持平 → 0');
ok(sectorSignalOf({ limitUp: 9, limitDown: 1 }) === 1, '无 total 时退化为方向信号（钳制 +1）');

section('§3 数据不足 → 不引入（insufficient）');
let l = build({ market: null, stockChangePct: 2, source: 'none' });
ok(l.type === 'insufficient' && l.introduce === false && l.available === false, '无快照 → insufficient / 不引入');
l = build({ market: { indexChangePct: null, upRatio: null }, sector: null, stockChangePct: 1, source: 'snapshot' });
ok(l.type === 'insufficient' && l.introduce === false, '快照两维皆空 → 不引入');
l = build({ market: { indexChangePct: 0.5, upRatio: 0.5 }, stockChangePct: 3, source: 'snapshot' });
ok(l.type === 'weak' && l.introduce === false, '大盘温和 + 家数均衡 + 无板块数据 → weak 弱化');

section('§4 系统性行情识别（普涨/大涨/普跌/大跌）');
const M = (pct, ratio) => ({ indexChangePct: pct, upRatio: ratio, breadthUp: 3000, breadthDown: 1000, regime: 'mixed', tone: 'neutral' });
ok(build({ market: M(2, 0.52), stockChangePct: 0, source: 'snapshot' }).details.marketTone === 'neutral', '原 tone 透传不改市场分类字段');
ok(build({ market: M(-2, 0.48), stockChangePct: 0, source: 'snapshot' }).reasons.some(r => r.includes('大盘明显下跌')), '大跌识别');
ok(build({ market: M(0.3, 0.7), stockChangePct: 0, source: 'snapshot' }).reasons.some(r => r.includes('普涨')), '普涨识别（家数优先）');
ok(build({ market: M(-0.3, 0.3), stockChangePct: 0, source: 'snapshot' }).reasons.some(r => r.includes('普跌')), '普跌识别（家数优先）');

section('§5 同步 / 逆势 / 背离 判定（引入边界）');
// 同步：大盘 +2%，个股 +1.8%，差 0.2% → systemicAligned，引入且优先归因环境
l = build({ market: M(2, 0.55), stockChangePct: 1.8, source: 'snapshot' });
ok(l.type === 'systemicAligned' && l.introduce === true && l.introducible === true, '随大盘同步上涨 → 引入，优先归因环境');
ok(l.note.includes('优先归因市场整体环境'), '同步 note 明确不归因个股基本面/资金/技术');
// 逆势：大盘 +2%，个股 -1.5% → counterTrend
l = build({ market: M(2, 0.55), stockChangePct: -1.5, source: 'snapshot' });
ok(l.type === 'counterTrend' && l.introduce === true, '大盘涨而个股跌 → counterTrend 逆势引入');
ok(l.note.includes('逆势表现') && l.note.includes('风险'), '逆势 note 含原因/持续性/风险且客观');
// 逆势反向：大盘 -2%，个股 +1.5%
l = build({ market: M(-2, 0.45), stockChangePct: 1.5, source: 'snapshot' });
ok(l.type === 'counterTrend' && l.introduce === true, '大盘跌而个股涨 → counterTrend 引入');
// 背离：大盘 +2%，个股 +3.2%（差 1.2% > 0.5） → divergent
l = build({ market: M(2, 0.55), stockChangePct: 3.2, source: 'snapshot' });
ok(l.type === 'divergent' && l.note.includes('强于大盘'), '明显强于大盘 → divergent 重点分析自身差异');
l = build({ market: M(2, 0.55), stockChangePct: 0.6, source: 'snapshot' });
ok(l.type === 'divergent' && l.note.includes('弱于大盘'), '明显弱于大盘 → divergent');
// 边界：差正好 0.5% → 同步
l = build({ market: M(2, 0.55), stockChangePct: 2.5, source: 'snapshot' });
ok(l.type === 'systemicAligned', '乖离恰好 0.5% 计同步（含等号）');
// 大盘系统性但个股无涨跌幅 → 仍引入大盘环境说明，details.gapPct=null，不臆判方向
l = build({ market: M(2, 0.55), stockChangePct: null, source: 'snapshot' });
ok(l.type === 'systemicContext' && l.introduce === true && l.details.gapPct === null, '个股涨跌幅缺失仍引入大盘环境说明，但不臆造乖离');

section('§6 板块单独驱动（大盘温和、板块极端）');
const secStrong = { limitUp: 20, limitDown: 2, total: 100 };
const secWeak = { limitUp: 2, limitDown: 20, total: 100 };
// 个股涨跌幅贴近大盘（差 0.1% < 0.5%），避免落入 divergent 分支
l = build({ market: M(0.2, 0.55), sector: secStrong, stockChangePct: 0.3, source: 'snapshot' });
ok(l.type === 'sectorDriven' && l.introduce === true, '大盘温和+板块偏强 → sectorDriven 引入');
ok(l.reasons.some(r => r.includes('板块当日偏强')), '板块判定理由入列');
l = build({ market: M(0.2, 0.55), sector: secWeak, stockChangePct: 0.1, source: 'snapshot' });
ok(l.type === 'sectorDriven' && l.note.includes('偏弱'), '板块偏弱对称判定');

section('§7 降级来源如实标注');
l = build({ market: M(2, 0.55), stockChangePct: 1.8, source: 'live' });
ok(l.source === 'live' && l.note.includes('降级来源'), '实时降级来源在 note 明示，不冒充当日复盘快照');
l = build({ market: M(2, 0.55), stockChangePct: 1.8, source: 'snapshot' });
ok(!l.note.includes('降级来源'), '当日快照来源不误标降级');

section('§8 读取落盘快照（现网实证）');
// #052 上线日 = 2026-11-26：上线前的复盘读快照必须为 null（证明不回填）；
// 上线后新产出的复盘应能读到快照（证明读取链路真实生效）。
const SNAPSHOT_LAUNCH_DATE = '2026-11-26';
const allFiles = fs.readdirSync(path.join(ROOT, 'data', 'reviews')).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
const preLaunch = allFiles.filter(f => f.slice(0, 10) < SNAPSHOT_LAUNCH_DATE);
const postLaunch = allFiles.filter(f => f.slice(0, 10) >= SNAPSHOT_LAUNCH_DATE);
ok(readMarketSnapshot('not-a-date') === null, '非法日期 → null');
ok(readMarketSnapshot('2000-01-01') === null, '无该文件 → null');
let snapFound = 0;
for (const f of preLaunch) if (readMarketSnapshot(f.replace('.json', ''))) snapFound++;
ok(snapFound === 0, `上线前（<${SNAPSHOT_LAUNCH_DATE}）${preLaunch.length} 份大盘复盘读取快照均为 null（不回填）`);
let snapLive = 0;
for (const f of postLaunch) if (readMarketSnapshot(f.replace('.json', ''))) snapLive++;
ok(postLaunch.length === 0 || snapLive > 0, `上线后 ${postLaunch.length} 份中 ${snapLive} 份可读到快照（读取链路生效）`);

section('§9 不替换原因子 / 历史零回填 / #059 落盘 + 升 SCHEMA（静态断言）');
const src = read('lib/stockReview.js');
ok(/const SCHEMA_VERSION = 'stock-review-20261206a'/.test(src), 'SCHEMA_VERSION 升至 stock-review-20261206a（第24条 资金子项兜底变更；第20条批D 已归档）');
// [任务卡 #059] 落盘守卫：rec 必须写入 marketLinkage，否则前端 GET 读不到、全站归因失效。
ok(/marketLinkage: context\.marketLinkage \|\| null/.test(src), 'rec 落盘含 marketLinkage 字段（#059 根因修复）');
ok(!/marketLinkage: context\.marketLinkage \|\| null[\s\S]{0,80}backfill/.test(src), '落盘字段不参与历史回填');
ok(/\/\/ \[任务卡 #053\] 附加联动判定[\s\S]{0,120}marketLinkage,[\s\S]{0,160}quote: \{ raw/.test(src), 'Context 只新增 marketLinkage 字段（紧邻原 quote 字段）');
ok(/isHistorical\s*\?\s*buildMarketLinkage\(\{ date, market: null[\s\S]{0,120}resolveMarketLinkage/.test(src), '历史日期强制 insufficient，不拿最新数据冒充');
// 原有因子字段仍在（逐一核对，防误删）
for (const f of ['capital,', 'sector,', 'news,', 'volume:', 'lhb,', 'intraday,', 'history: {']) {
  ok(src.includes(f), '原有 Context 字段保留：' + f);
}
ok(/MARKET_LINKAGE_BEGIN/.test(src) && /MARKET_LINKAGE_END/.test(src), '纯函数标记块在位');
ok(/LINKAGE_RULES, sectorSignalOf, readMarketSnapshot, buildMarketLinkage/.test(src), '纯函数导出供单测');
ok(!/marketLinkage[\s\S]{0,60}backfill/.test(src), '联动判定不参与历史回填');
// [任务卡 #059] 历史复盘不回填 marketLinkage；上线后新生成的复盘带字段是预期行为。
// 按「#059 上线日」切分而不是「今天」：上线日之后生成的复盘即使现在是历史日期也不算回填。
// 实测落盘：13 份带 marketLinkage 全为 2026-11-27（#059 上线日），上线前 133 份零字段。
const LINKAGE_LAUNCH_DATE = '2026-11-27';
const sd = path.join(ROOT, 'data', 'stock-reviews');
let symbolDirs = [];
try { symbolDirs = fs.readdirSync(sd).filter(n => /^\d{6}$/.test(n)); } catch (_) {}
let preRecs = 0, preWithLinkage = 0, postRecs = 0, postWithLinkage = 0;
for (const d of symbolDirs) {
  for (const f of fs.readdirSync(path.join(sd, d)).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))) {
    try {
      const dateStr = f.replace('.json', '');
      const j = JSON.parse(fs.readFileSync(path.join(sd, d, f), 'utf8'));
      const has = Object.prototype.hasOwnProperty.call(j, 'marketLinkage');
      if (dateStr < LINKAGE_LAUNCH_DATE) { preRecs++; if (has) preWithLinkage++; }
      else { postRecs++; if (has) postWithLinkage++; }
    } catch (_) {}
  }
}
ok(preWithLinkage === 0, `上线前（<${LINKAGE_LAUNCH_DATE}）${preRecs} 份个股复盘零回填 marketLinkage 字段`);
ok(postRecs === 0 || postWithLinkage > 0, `上线后 ${postRecs} 份中 ${postWithLinkage} 份带 marketLinkage（#059 新生成预期）`);

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
