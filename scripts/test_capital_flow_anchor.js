#!/usr/bin/env node
// scripts/test_capital_flow_anchor.js — 第45条 S2 窗口锚点（A2 / A3 / A4）
//
// A2 fixture A：账本 12-03~12-09（主力齐）+ 12-10（main=null 盘中行）→ 5d 有值、asOf=2026-12-09、
//    recent5 含 12-10 但标 intraday。
// A3 fixture B：12-10 补上 main → 5d 含今日、asOf=2026-12-10。
// A4 窗口断言：任何输出窗口末日 ≤ asOf；conclusion reasons 含 asOf；factPack asOf 与 summary asOf 一致。
//
// 纯函数，零网络（不调 analyzeCapitalFlow 的抓取链）。
// @test-scope: local
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const CF = require(path.join(ROOT, 'lib', 'capitalFlow'));

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
const bj = (dateStr, hh, mm, ss = 0) => new Date(`${dateStr}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+08:00`);

const row = (date, mainNet, netAmount = mainNet) => ({
  date, mainNet, netAmount,
  superLargeNet: mainNet, largeNet: 0, mediumNet: 0, smallNet: 0,
});

// fixture A：5 个已定稿交易日 + 今日盘中行（main=null）
const FIX_A = [
  row('2026-12-03', 1e8), row('2026-12-04', 2e8), row('2026-12-07', 3e8),
  row('2026-12-08', 4e8), row('2026-12-09', 5e8),
  row('2026-12-10', null, -1e8),
];

console.log('=== 第45条 S2 · 窗口锚点（A2/A3/A4） ===');

// ---------- A2 ----------
{
  const at = bj('2026-12-10', 14, 0); // 盘中
  const anchor = CF.resolveFlowAnchor(FIX_A, at);
  ok('A2-1 asOf = 2026-12-09（今日未定稿被裁出窗口）', anchor.asOf === '2026-12-09', anchor.asOf);
  ok('A2-2 今日行被识别为 intraday', !!anchor.intraday && anchor.intraday.date === '2026-12-10');
  ok('A2-3 累计窗口已截断到 asOf', anchor.finalized.length === 5 && anchor.finalized.every(d => d.date <= anchor.asOf));

  const sum = CF.summarizeMoneyFlow(anchor.finalized, { asOf: anchor.asOf, intraday: anchor.intraday });
  ok('A2-4 5d 主力有值 = 15 亿', sum.summary['5d'] && sum.summary['5d'].mainNet === 15, JSON.stringify(sum.summary['5d']));
  ok('A2-5 summary.asOf = 2026-12-09', sum.asOf === '2026-12-09');
  const last = sum.recent5[sum.recent5.length - 1];
  ok('A2-6 recent5 末行 = 12-10 且 intraday:true', last.date === '2026-12-10' && last.intraday === true, JSON.stringify(last));
  ok('A2-7 intraday 行 mainNet 为 null（不冒充 0）', last.mainNet === null);
}

// ---------- A3 ----------
{
  const FIX_B = FIX_A.map(d => (d.date === '2026-12-10' ? row('2026-12-10', -2e8, -2e8) : d));
  const at = bj('2026-12-10', 16, 0); // 已过 15:40
  const anchor = CF.resolveFlowAnchor(FIX_B, at);
  ok('A3-1 主力补齐后 asOf = 2026-12-10', anchor.asOf === '2026-12-10', anchor.asOf);
  ok('A3-2 不再有 intraday 行', anchor.intraday === null);
  const sum = CF.summarizeMoneyFlow(anchor.finalized, { asOf: anchor.asOf, intraday: anchor.intraday });
  // 5d = 最近 5 个已定稿交易日：12-04(2)+12-07(3)+12-08(4)+12-09(5)+12-10(-2) = 12 亿
  ok('A3-3 5d 含今日 = 12 亿（2+3+4+5-2）', sum.summary['5d'] && sum.summary['5d'].mainNet === 12, JSON.stringify(sum.summary['5d']));
  ok('A3-4 recent5 末行 intraday:false', sum.recent5[sum.recent5.length - 1].intraday === false);
}

// ---------- A4：窗口末日 ≤ asOf + conclusion/factPack 同源 ----------
{
  const at = bj('2026-12-10', 14, 0);
  const anchor = CF.resolveFlowAnchor(FIX_A, at);
  const sum = CF.summarizeMoneyFlow(anchor.finalized, { asOf: anchor.asOf, intraday: anchor.intraday });

  // 窗口末日断言：periods 的 actualDays 行必须都 ≤ asOf（由 finalized 截断保证，这里做外部复核）
  const latestInWindow = anchor.finalized[anchor.finalized.length - 1].date;
  ok('A4-1 窗口末日 ≤ asOf', latestInWindow <= anchor.asOf, `${latestInWindow} vs ${anchor.asOf}`);

  const conclusion = CF.computeCapitalConclusion({
    volumeIndicators: {},
    moneyFlow: { summary: sum, source: 'sina-ledger' },
    marginTrading: {},
    floatMarketCapYi: 100,
    changePct: null,
    ratio20: null,
    history: null,
    dayFinal: false,
    quoteAmount: null,
  });
  const hit5 = (conclusion.reasons || []).find(r => r.indexOf('近5日主力') === 0);
  ok('A4-2 conclusion reasons 带「截至 2026-12-09」', !!hit5 && hit5.indexOf('截至 2026-12-09') > 0, hit5);
  ok('A4-3 conclusion 仍能出分（不再因今日 null 整期 --）', typeof conclusion.score === 'number' && typeof conclusion.signal === 'number');
  const fpAsOf = conclusion.factPack && conclusion.factPack.asOf;
  ok('A4-4 factPack.asOf 与 summary.asOf 一致', fpAsOf === sum.asOf && fpAsOf === '2026-12-09', String(fpAsOf));
  const fpFlow = conclusion.factPack && conclusion.factPack.facts
    ? conclusion.factPack.facts.find(f => f.key === '全单净额5日') : null;
  ok('A4-5 资金类事实 asOf = 窗口锚点（不是今天）', !!fpFlow && fpFlow.asOf === '2026-12-09', fpFlow && fpFlow.asOf);
}

// ---------- 附加：无已定稿主力行时退化为 finalized-only，不拿全单顶替主力 ----------
{
  const rowsOnlyNet = [row('2026-12-09', null, 1e8), row('2026-12-10', null, 2e8)];
  const anchor = CF.resolveFlowAnchor(rowsOnlyNet, bj('2026-12-10', 14, 0));
  ok('附加 无主力行 → 锚点退化为最后已定稿日', anchor.asOf === '2026-12-09' && anchor.basis === 'finalized-only', anchor.basis);
  const sum = CF.summarizeMoneyFlow(anchor.finalized, { asOf: anchor.asOf, intraday: anchor.intraday });
  ok('附加 主力仍为 null（不冒充）', !sum.summary['5d'] || sum.summary['5d'].mainNet === null);
}

// ---------- 附加：asOf 之前的历史缺口不补、不部分和 ----------
{
  const gapRows = [row('2026-12-03', 1e8), row('2026-12-04', null), row('2026-12-07', 3e8), row('2026-12-08', 4e8), row('2026-12-09', 5e8)];
  const anchor = CF.resolveFlowAnchor(gapRows, bj('2026-12-10', 14, 0));
  const sum = CF.summarizeMoneyFlow(anchor.finalized, { asOf: anchor.asOf, intraday: null });
  ok('附加 窗口内历史缺主力 → 5d 整期 null（绝不部分和）', sum.summary['5d'] && sum.summary['5d'].mainNet === null, JSON.stringify(sum.summary['5d']));
}

console.log(`\n结果：${pass}/${pass + fail} 通过，${fail} 失败`);
process.exitCode = fail ? 1 : 0;
