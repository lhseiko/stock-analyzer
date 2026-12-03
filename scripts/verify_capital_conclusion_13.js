#!/usr/bin/env node
/**
 * 第13条 · 资金量能结论闸门 —— 12 条固定 fixture 回归（零网络 / 零 LLM）
 * 运行：node scripts/verify_capital_conclusion_13.js
 *
 * 依据：dialogue/13-资金量能误判/07-最终方案.md v3 · S3 表（#1/#2/#10 逐字断言）
 * 注意：本文件刻意不命名为 test_*.js，避免改变 run_all_tests.js 的 179 条 quick 基线；
 *       由施工/验收方手动执行，退出码非 0 即失败。
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { computeCapitalConclusion } = require(path.join(ROOT, 'lib/capitalFlow'));
const { CapitalCharts } = require(path.join(ROOT, 'public/js/capitalCharts'));

let pass = 0, fail = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail === undefined ? '' : ' → ' + JSON.stringify(detail))); }
};
const section = t => console.log('\n===== ' + t + ' =====');

const AMT_601318_YI = 125.4; // 601318 fixture：近 5 日累计成交额 125.4 亿

function mkInput(o) {
  o = o || {};
  const amountSumYi = o.amountSumYi === undefined ? AMT_601318_YI : o.amountSumYi;
  let history = null;
  if (amountSumYi !== null) {
    const per = (amountSumYi * 1e8) / 5;
    history = [0, 1, 2, 3, 4].map(i => ({ date: '2026-11-2' + i, amount: per }));
  }
  if (o.historyBars) history = o.historyBars;
  const indicators = {};
  if (o.obv) indicators.obvTrend = o.obv;
  else indicators.obvTrend = '中性';
  if (o.vr) indicators.vrSignal = o.vr;
  else indicators.vrSignal = '中性';
  indicators.vr = 1.0;
  indicators.mfiSignal = '中性';
  indicators.mfi = 50;
  const summary = { summary: {} };
  if (o.mainNet5 !== undefined) summary.summary['5d'] = { mainNet: o.mainNet5, direction: o.mainNet5 > 0 ? '净流入' : '净流出' };
  const latest = {};
  if (o.rzChange !== undefined && o.rzChange !== null) latest.rzChange = o.rzChange;
  return {
    volumeIndicators: {
      volumePrice: { signal: o.signal || '缩量震荡', description: 'fixture' },
      indicators,
    },
    moneyFlow: { summary, source: o.source || 'api' },
    marginTrading: o.marginHasData === false ? {} : { hasData: true, latest },
    positionLabel: o.positionLabel || null,
    changePct: o.chg === undefined ? null : o.chg,
    ratio20: o.ratio20 === undefined ? null : o.ratio20,
    history: history,
    quoteAmount: o.quoteAmount === undefined ? null : o.quoteAmount,
  };
}

function bd(result, key) {
  return (result.scoreBreakdown || []).find(x => x.key === key) || null;
}

// ---------- #1 复刻 601318（逐字断言） ----------
section('#1 复刻 601318：bull-bear == 2 + label 不含「支撑上涨」');
const base601318 = () => mkInput({
  signal: '缩量回调', chg: -1.14, ratio20: 0.68,
  mainNet5: 0.08, amountSumYi: AMT_601318_YI,
  obv: '上升趋势', vr: '偏多', rzChange: 1.91e8,
});
const r1 = computeCapitalConclusion(base601318());
ok(r1.bullScore - r1.bearScore === 2, '#1 bull-bear == 2', { bull: r1.bullScore, bear: r1.bearScore });
ok(!r1.label.includes('支撑上涨'), '#1 label 不含「支撑上涨」', r1.label);
ok(bd(r1, 'volumePrice') && bd(r1, 'volumePrice').score === 0, '#1 量价（缩量回调，chg≤-1）0 分', bd(r1, 'volumePrice'));
ok(bd(r1, 'net5d') && bd(r1, 'net5d').score === 0, '#1 净额（0.064%<0.3%）0 分', bd(r1, 'net5d'));
ok(bd(r1, 'obv') && bd(r1, 'obv').score === 1, '#1 OBV +1', bd(r1, 'obv'));
ok(bd(r1, 'vr') && bd(r1, 'vr').score === 1, '#1 VR +1', bd(r1, 'vr'));
ok(bd(r1, 'margin') && bd(r1, 'margin').score === 0 && bd(r1, 'margin').capped === true,
  '#1 融资 +1 被「OBV→VR→融资」封顶截断（capped）', bd(r1, 'margin'));

// ---------- #2 闸门关 / 开（逐字断言） ----------
section('#2 同一 fixture：关闸门 → 中性偏多；开闸门 → 中性偏空');
const r2off = computeCapitalConclusion(base601318(), { __skipGateForFixture: true });
const r2on = computeCapitalConclusion(base601318());
ok(r2off.label === '资金面中性偏多', '#2 关闸门 label ==「资金面中性偏多」', r2off.label);
ok(r2on.label === '资金面中性偏空', '#2 开闸门 label ==「资金面中性偏空」', r2on.label);
ok((r2off.bullScore - r2off.bearScore) === (r2on.bullScore - r2on.bearScore),
  '#2 两次 diff 相同（闸门只降 label，不改分数）', [r2off.bullScore - r2off.bearScore, r2on.bullScore - r2on.bearScore]);

// ---------- #3 放量上涨 ----------
section('#3 放量上涨 chg +3 / ratio 1.6 / netRatio 2%');
const r3 = computeCapitalConclusion(mkInput({
  signal: '放量上涨', chg: 3, ratio20: 1.6, mainNet5: 2.508, amountSumYi: AMT_601318_YI,
}));
ok(r3.label.includes('支撑上涨'), '#3 偏多且可出现「支撑上涨」', r3.label);
const r3est = computeCapitalConclusion(mkInput({
  signal: '放量上涨', chg: 3, ratio20: 1.6, mainNet5: 2.508, amountSumYi: AMT_601318_YI, source: 'estimated',
}));
ok(bd(r3est, 'net5d').score === 0 && /估算/.test(bd(r3est, 'net5d').note || ''),
  '#3 资金流 estimated → 净额项 0 分并注明「接口估算」', bd(r3est, 'net5d'));

// ---------- #4 放量下跌 ----------
section('#4 放量下跌 chg -3 / ratio 1.6');
const r4 = computeCapitalConclusion(mkInput({
  signal: '放量下跌', chg: -3, ratio20: 1.6, mainNet5: -2.508, amountSumYi: AMT_601318_YI,
}));
ok(r4.label === '资金面偏空，注意风险', '#4 偏空', r4.label);

// ---------- #5 平量下跌（Trae 盲区用例） ----------
section('#5 平量下跌 chg -1.2 / ratio 1.0');
const r5 = computeCapitalConclusion(mkInput({
  signal: '缩量下跌', chg: -1.2, ratio20: 1.0, mainNet5: 0, amountSumYi: AMT_601318_YI,
}));
ok(!r5.label.includes('支撑上涨'), '#5 不得出现「支撑上涨」', r5.label);

// ---------- #6 高位 + 缩量上涨 ----------
section('#6 高位 + 缩量上涨');
const r6 = computeCapitalConclusion(mkInput({
  signal: '缩量上涨', chg: 0.8, ratio20: 0.7, mainNet5: 0, positionLabel: '高位区间',
}));
ok(r6.bearScore >= r6.bullScore, '#6 bear ≥ bull（沿用既有行为）', { bull: r6.bullScore, bear: r6.bearScore });

// ---------- #7 平盘 ----------
section('#7 平盘 chg 0 / ratio 1.0');
const r7 = computeCapitalConclusion(mkInput({
  signal: '量价平衡', chg: 0, ratio20: 1.0, mainNet5: 0,
}));
ok(r7.label.includes('中性') && !r7.label.includes('偏多'), '#7 中性，不偏多', r7.label);

// ---------- #8 chg 边界：含等于归紧侧 ----------
section('#8 边界 chg -0.99 / -1.00 / -2.00');
const mk8 = chg => computeCapitalConclusion(mkInput({
  signal: '缩量回调', chg, ratio20: 0.7, mainNet5: 0,
}));
const r8a = mk8(-0.99), r8b = mk8(-1.00), r8c = mk8(-2.00);
ok(bd(r8a, 'volumePrice').score === 1, '#8 chg -0.99 → 缩量回调 +1（-1.0 < chg < 0）', bd(r8a, 'volumePrice'));
ok(bd(r8b, 'volumePrice').score === 0, '#8 chg -1.00 → 缩量回调 0（含等于归紧侧）', bd(r8b, 'volumePrice'));
ok(r8a.label === '资金面中性偏空' && r8b.label === '资金面中性偏空', '#8 -0.99 / -1.00 均被 L0-2 压到中性偏空', [r8a.label, r8b.label]);
ok(r8c.label === '资金面偏空，注意风险', '#8 chg -2.00 →「资金面偏空，注意风险」', r8c.label);

// ---------- #9 边界 ratio / netRatio ----------
section('#9 边界 ratio 0.79 / 0.80 / 1.30；netRatio 0.29% / 0.30% / 1.00%');
const mk9r = ratio20 => computeCapitalConclusion(mkInput({
  signal: '缩量回调', chg: -1.0, ratio20, mainNet5: 0,
}));
const r9a = mk9r(0.79), r9b = mk9r(0.80), r9c = mk9r(1.30);
ok(r9a.label === '资金面中性偏空', '#9 ratio 0.79 → 中性偏空', r9a.label);
ok(r9b.label === '资金面中性偏空', '#9 ratio 0.80 → 中性偏空（0.80 不算 <0.8，但 L0-2 的 <1.0 仍生效）', r9b.label);
ok(r9c.label === '资金面中性，方向不明', '#9 ratio 1.30（≥1.0）→ 中性方向不明', r9c.label);
const mk9n = mainNet5 => computeCapitalConclusion(mkInput({
  signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5, amountSumYi: 100,
}));
const r9n29 = mk9n(0.29), r9n30 = mk9n(0.30), r9n100 = mk9n(1.00);
ok(bd(r9n29, 'net5d').score === 0, '#9 netRatio 0.29% → 0 分', bd(r9n29, 'net5d'));
ok(bd(r9n30, 'net5d').score === 1, '#9 netRatio 0.30% → +1（含等于取紧侧）', bd(r9n30, 'net5d'));
ok(bd(r9n100, 'net5d').score === 2, '#9 netRatio 1.00% → +2（含等于取紧侧）', bd(r9n100, 'net5d'));

// ---------- #10 缩量小跌但资金真进（逐字断言） ----------
section('#10 chg -0.6% / ratio 0.7 / netRatio 2%');
const r10 = computeCapitalConclusion(mkInput({
  signal: '缩量回调', chg: -0.6, ratio20: 0.7, mainNet5: 2.508, amountSumYi: AMT_601318_YI,
}));
ok(r10.label === '资金面中性偏空', '#10 label ==「资金面中性偏空」', r10.label);
ok(r10.label !== '资金面偏空，注意风险', '#10 不得出现强措辞「资金面偏空，注意风险」', r10.label);

// ---------- #11 margin.rzChange 缺失 ----------
section('#11 margin.rzChange 缺失 / null');
const r11 = computeCapitalConclusion(mkInput({
  signal: '缩量回调', chg: -1.14, ratio20: 0.68, mainNet5: 0.08, obv: '上升趋势', vr: '偏多',
}));
ok(!bd(r11, 'margin'), '#11 分里无 margin 项', r11.scoreBreakdown && r11.scoreBreakdown.map(x => x.key));
{
  const parts = CapitalCharts.buildConclusionParts({
    volumeIndicators: { volumePrice: { signal: '缩量回调', description: 'fixture' }, indicators: { obvTrend: '上升趋势', vrSignal: '偏多', mfiSignal: '中性' } },
    moneyFlow: { summary: { summary: { '5d': { mainNet: 0.08, direction: '净流入' } } } },
    marginTrading: { hasData: true, latest: { rzBalance: 1e10, rzRatio: 5.0, rzNetBuy: 0 }, trend: '融资减少' },
    conclusion: r11,
  });
  const row = (parts.rows || []).find(x => x.label === '融资融券');
  ok(!!row && /融资余额/.test(row.text) && !/NaN|undefined/.test(row.text),
    '#11 卡片照常展示融资行，不出现 NaN/undefined', row && row.text);
}

// ---------- #12 conclusion 缺失（前端占位 + warn） ----------
section('#12 conclusion 字段被删');
{
  const warns = [];
  const oldWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  let parts = null, err = null;
  try {
    parts = CapitalCharts.buildConclusionParts({
      volumeIndicators: { volumePrice: { signal: '缩量回调', description: 'fixture' }, indicators: { obvTrend: '中性', vrSignal: '中性', mfiSignal: '中性' } },
      moneyFlow: { summary: { summary: {} } },
      marginTrading: {},
    });
  } catch (e) { err = e; }
  console.warn = oldWarn;
  ok(err === null, '#12 实跑不抛错', err && err.message);
  ok(!!parts && parts.verdict.label === '结论暂不可用（后端未返回）', '#12 显示占位「结论暂不可用（后端未返回）」', parts && parts.verdict);
  ok(warns.some(w => w.includes('[CapitalFlow] conclusion missing')), '#12 已 console.warn 占位', warns);
}

// ---------- 附：强度分分母/估算口径 ----------
section('附：强度分「近5日累计成交额」口径');
const rQuoteFallback = computeCapitalConclusion(mkInput({
  signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5: 0.08, amountSumYi: null, quoteAmount: 25.07e8,
}));
ok(/当日成交额×5估算/.test(bd(rQuoteFallback, 'net5d').note || ''), '缺 amount → 退回 quote.amount×5 并标「估算」', bd(rQuoteFallback, 'net5d'));
const rNoDenom = computeCapitalConclusion(mkInput({
  signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5: 2.5, amountSumYi: null, quoteAmount: null,
}));
ok(bd(rNoDenom, 'net5d').score === 0 && /缺失/.test(bd(rNoDenom, 'net5d').note || ''), '分母缺失 → 该项 0 分（不回退按符号 ±2）', bd(rNoDenom, 'net5d'));

// ---------- N1–N6（第 13 条重开第 2 轮 · 展示层字段） ----------
section('N1–N6 展示层字段（gateApplied / gateNote / flowSourceLabel / breakdown）');

// N1：601318 场景必须判「已降档」，且 gateNote 解释到 0.8 与「中性偏空」
const n1 = computeCapitalConclusion(base601318());
ok(n1.gateApplied === true
  && typeof n1.gateNote === 'string' && n1.gateNote.includes('0.8') && n1.gateNote.includes('中性偏空'),
  'N1 601318：gateApplied===true 且 gateNote 含「0.8」「中性偏空」', { applied: n1.gateApplied, note: n1.gateNote });

// N2：反例 chg=+0.5 / ratio20=1.20 —— 未降档，且 label 写死
const n2 = computeCapitalConclusion(mkInput({
  signal: '缩量回调', chg: 0.5, ratio20: 1.2, mainNet5: 0,
  obv: '上升趋势', vr: '偏多', rzChange: 1.91e8,
}));
ok(n2.gateApplied === false && n2.gateNote === null && n2.label === '资金面中性偏多',
  "N2 反例：gateApplied===false、gateNote===null、label==='资金面中性偏多'",
  { applied: n2.gateApplied, note: n2.gateNote, label: n2.label });

// N3：flowSourceLabel 三态（单点派生，禁 || 'api'）
const n3est = computeCapitalConclusion(mkInput({ signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5: 0.08, source: 'estimated' }));
const n3api = computeCapitalConclusion(mkInput({ signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5: 0.08, source: 'api' }));
const n3missingInp = mkInput({ signal: '量价平衡', chg: 1, ratio20: 1.5, mainNet5: 0.08 });
delete n3missingInp.moneyFlow.source;
const n3missing = computeCapitalConclusion(n3missingInp);
ok(/估算/.test(n3est.flowSourceLabel || '') && n3api.flowSourceLabel === null && /未标注/.test(n3missing.flowSourceLabel || ''),
  'N3 flowSourceLabel 三态：estimated→含「估算」、api→null、缺失→含「未标注」',
  { est: n3est.flowSourceLabel, api: n3api.flowSourceLabel, missing: n3missing.flowSourceLabel });

// N4：稀疏 scoreBreakdown —— 只给 vr/margin 也要返回 5 项，obv 显示「—」
const n4parts = CapitalCharts.buildConclusionParts({
  volumeIndicators: { volumePrice: { signal: '缩量震荡', description: 'fixture' }, indicators: { obvTrend: '中性', vrSignal: '中性', mfiSignal: '中性' } },
  moneyFlow: { summary: { summary: {} }, source: 'api' },
  marginTrading: { hasData: true, latest: { rzBalance: 1e10, rzRatio: 5.0 } },
  conclusion: { label: '资金面中性偏空', bullScore: 1, bearScore: 0, gateApplied: false, gateNote: null, flowSourceLabel: null, scoreBreakdown: [{ key: 'vr', score: 1 }, { key: 'margin', score: 1 }] },
});
const n4bd = (n4parts && n4parts.verdict && n4parts.verdict.breakdown) || null;
const n4obv = n4bd && n4bd.find(x => x.key === 'obv');
ok(Array.isArray(n4bd) && n4bd.length === 5 && !!n4obv && n4obv.display === '—',
  'N4 稀疏 breakdown：仍 5 项，obv 缺键显示「—」', n4bd && n4bd.map(x => x.key + ':' + x.display));

// N5：无 scoreBreakdown 的 conclusion —— 不抛错，breakdown 为 null/空
let n5parts = null, n5err = null;
try {
  n5parts = CapitalCharts.buildConclusionParts({
    volumeIndicators: { volumePrice: { signal: '缩量震荡', description: 'fixture' }, indicators: { obvTrend: '中性', vrSignal: '中性', mfiSignal: '中性' } },
    moneyFlow: { summary: { summary: {} }, source: 'api' },
    marginTrading: {},
    conclusion: { label: '资金面中性，方向不明', bullScore: 0, bearScore: 0 },
  });
} catch (e) { n5err = e; }
const n5bd = n5parts && n5parts.verdict ? n5parts.verdict.breakdown : undefined;
ok(n5err === null && (n5bd === null || (Array.isArray(n5bd) && n5bd.length === 0)),
  'N5 无 scoreBreakdown：不抛错，breakdown 为 null/空', { err: n5err && n5err.message, bd: n5bd });

// N6：既有 8 键逐字快照（本轮施工前基线；S1 只加键不改值）+ 接口 label 无 E2 后缀
const N6_GOLDEN = '{"signal":0.68,"score":81,"label":"资金面中性偏空","bullScore":2,"bearScore":0,"reasons":["量能（交易量）：量能平稳，0","近5日主力净流入0.08亿，+15","OBV 上升趋势，+6","VR 信号偏多，+4","融资余额增加1.91亿，+6"],"grade":"非常活跃","scoreBreakdown":[{"key":"volumePrice","raw":"缩量回调","score":0},{"key":"net5d","raw":"0.064%","score":0,"capped":false,"note":"噪声级，不计分"},{"key":"obv","score":1,"capped":false},{"key":"vr","score":1,"capped":false},{"key":"margin","score":0,"capped":true}]}';
{
  const r = computeCapitalConclusion(base601318());
  const eight = JSON.stringify({
    signal: r.signal, score: r.score, label: r.label, bullScore: r.bullScore, bearScore: r.bearScore,
    reasons: r.reasons, grade: r.grade, scoreBreakdown: r.scoreBreakdown,
  });
  ok(eight === N6_GOLDEN && !/[（(]资金流为估算[）)]/.test(r.label),
    'N6 既有 8 键 JSON 逐字不变，且接口 label 无 E2 后缀', eight);
}

console.log('\n' + '='.repeat(56));
console.log(`===== 第13条 fixture 回归：${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
