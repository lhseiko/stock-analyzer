#!/usr/bin/env node
/**
 * test_market_snapshot.js — [任务卡 #052] 大盘复盘落盘结构化市场快照守卫（零网络）
 *
 * 用户裁决（2026-11-26）：大盘复盘 → 落盘市场快照 → 个股复盘读取对照；
 *   快照含大盘涨跌幅、涨跌家数、行情分类，不回填历史复盘，不新增数据源。
 *
 * 验证方式：直接 require 真实导出的纯函数，覆盖取值/分类边界；
 *   静态断言落盘接线同源、导出在位、历史不回填。
 * 运行： node scripts/test_market_snapshot.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const rv = require('../lib/reviewService');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.error('  ✗ ' + m); } };
const section = t => console.log('\n===== ' + t + ' =====');

const { indexChangePctOf: idxOf, buildMarketSnapshot: build, MARKET_SNAPSHOT_RULES: R } = rv;

section('§1 阈值口径（复用既有常量）');
ok(R.bigMovePct === 1.0, '指数±1%明显涨跌（对齐 capitalFlow 五档）');
ok(R.upRatioWide === 0.6 && R.upRatioNarrow === 0.4, '家数占比 0.6/0.4（对齐 marketEmotionModel 宽度因子）');

section('§2 指数日K取涨跌幅（脏值降级、可回溯）');
const bars = [{ date: 'd1', close: 100 }, { date: 'd2', close: 110 }, { date: 'd3', close: 108 }];
ok(idxOf(bars, 'd2') === 10, '按指定日取涨跌幅（110/100-1=+10%）');
ok(idxOf(bars, null) === -1.82, '缺省取末根（-1.82%）');
ok(idxOf(bars, 'd1') === null, '首根无前一日 → null');
ok(idxOf(bars, 'none') === null, '查无此日 → null');
ok(idxOf([{ date: 'a', close: 'x' }, { date: 'b', close: 100 }]) === null, '脏值 → null');
ok(idxOf(null) === null, '无 bars → null');

section('§3 行情分类（五档 + 边界）');
const E = (pct, up, down) => ({ index: { bars: [{ date: 'a', close: 100 }, { date: 'b', close: 100 * (1 + pct / 100) }] }, breadth: { up, down } });
ok(build(E(3, 3500, 900), 'b').regime === 'bigUp', '大涨 → bigUp');
ok(build(E(-2, 600, 3000), 'b').regime === 'bigDown', '大跌 → bigDown');
ok(build(E(0.3, 3600, 800), 'b').regime === 'broadUp', '小涨但普涨 → broadUp');
ok(build(E(-0.3, 700, 3100), 'b').regime === 'broadDown', '小跌但普跌 → broadDown');
ok(build(E(0.1, 2050, 1950), 'b').regime === 'mixed', '涨跌都不够格 → mixed');
ok(build(E(1.0, 2000, 1900), 'b').regime === 'bigUp', '恰好+1%命中大涨（含等号）');
const s = build(E(0.5, 3417, 1613), 'b');
ok(s.regime === 'broadUp' && s.upRatio === 0.679 && s.indexChangePct === 0.5, '真实量级：+0.5%/涨3417跌1613 → 普涨，比率0.679');
ok(s.breadthUp === 3417 && s.breadthDown === 1613 && s.date === 'b', '快照含家数原值与日期');
ok(build({}, 'b').regime === 'unknown', '两维皆缺 → unknown 不臆判');
ok(build(E(2, null, null), 'b').regime === 'bigUp', '仅指数可得也能判');
ok(build(E(null, 3600, 900), 'b').regime === 'broadUp', '仅家数可得也能判（bars 脏值时）');

section('§4 落盘接线（同源、不回填、导出）');
const src = read('lib/reviewService.js');
ok(/marketSnapshot: buildMarketSnapshot\(bb, date\)/.test(src), '快照用 breadth 源 bb 组装，与大盘复盘同源');
ok(/const emotionPromise = \(async \(\) => \{[\s\S]{0,200}getMarketEmotionData/.test(src), 'getMarketEmotionData 仍单次共享调用，未新增取数');
ok(/MARKET_SNAPSHOT_BEGIN/.test(src) && /MARKET_SNAPSHOT_END/.test(src), '纯函数标记块在位');
ok(/MARKET_SNAPSHOT_RULES, indexChangePctOf, buildMarketSnapshot/.test(src), '纯函数导出供单测');
ok(!/marketSnapshot[\s\S]{0,80}backfill/.test(src), '快照不参与历史回填');
// 历史落盘文件不含快照字段即为「不回填」的直接证据。
// #052 上线日 = 2026-11-26：该日及之后生成的复盘天然带快照（新产出正常行为），
// 故断言只覆盖上线前的老文件，守卫「老文件不被回填」；另加一条正向断言，
// 保证上线后确有新文件按新规则落盘，否则该断言随时间推移形同虚设。
const SNAPSHOT_LAUNCH_DATE = '2026-11-26';
const allRev = fs.readdirSync(path.join(ROOT, 'data', 'reviews')).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
const preLaunch = allRev.filter(f => f.slice(0, 10) < SNAPSHOT_LAUNCH_DATE);
const postLaunch = allRev.filter(f => f.slice(0, 10) >= SNAPSHOT_LAUNCH_DATE);
let histWithSnapshot = 0;
for (const f of preLaunch) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews', f), 'utf8'));
    for (const v of (d.versions || [])) if (v.snapshot && v.snapshot.marketSnapshot) histWithSnapshot++;
  } catch (_) { /* 坏文件跳过，不影响断言 */ }
}
ok(preLaunch.length > 0, `存在上线前历史复盘 ${preLaunch.length} 份，断言有效覆盖`);
ok(histWithSnapshot === 0, `上线前（<${SNAPSHOT_LAUNCH_DATE}）历史复盘 ${preLaunch.length} 份零回填（含快照字段 0 处）`);
let postWithSnapshot = 0;
for (const f of postLaunch) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews', f), 'utf8'));
    for (const v of (d.versions || [])) if (v.snapshot && v.snapshot.marketSnapshot) postWithSnapshot++;
  } catch (_) { /* 坏文件跳过 */ }
}
ok(postLaunch.length === 0 || postWithSnapshot > 0, `上线后 ${postLaunch.length} 份复盘按新规则落盘（含快照 ${postWithSnapshot} 处）`);

console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
process.exit(fail ? 1 : 0);
