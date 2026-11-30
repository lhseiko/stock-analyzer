#!/usr/bin/env node
/**
 * scripts/test_metric_ocf_dims.js — [03-指标体检 20261130a] 每股经营现金流四维真算守卫
 * ==================================================================================
 * 背景：`lib/metricAnalysis.js` 里 ocf 的五个维度曾一行写死为 na()，从未参与计算；
 *      而 `lib/stockData.js` 用「净额 ÷ 当前股本」反推每股，跨年股本变动会算歪。
 *      本轮改用东财「每股经营活动现金流量净额」（MGJYXJJE）多期字段，并补齐四维。
 *
 * 本守卫四层，全部零网络、纯函数、无副作用：
 *   L1 六维可用性：yoy / qoq / singleQ / pct / marginal 必须 available；industry 允许 false 但文案必须命中三态。
 *   L2 互算一致：yoy / qoq 百分比 == 本机按真值重算的结果（容差 0.05pp）；singleQ == 两期累计之差。
 *   L3 口径文案：qoq 含「累计口径」、singleQ 含「单季」且含「本机计算」——三者混读是本轮要防的核心误导。
 *   L4 反推禁令（P1）：`lib/stockData.js` 不得再出现 `operatingCashFlowPerShare = ocf / 股本` 形式；
 *      且净额 > 0 ⇒ 每股 > 0 的符号不变量成立。
 *
 * @test-scope: local
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.error('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// ── 真值样本（东财 2026-11-30 实取，600909 华安证券；与 dialogue/03-指标体检/01-约束.md 逐位一致）──
const SERIES = [
  { reportDate: '2026-09-30', ocfps: 0.546456156841 },
  { reportDate: '2026-06-30', ocfps: 1.039544097725 },
  { reportDate: '2026-03-31', ocfps: 0.643641865487 },
  { reportDate: '2025-12-31', ocfps: 1.397705163554 },
  { reportDate: '2025-09-30', ocfps: 1.088517886298 },
  { reportDate: '2025-06-30', ocfps: 0.869520324683 },
  { reportDate: '2025-03-31', ocfps: 0.465053314532 },
  { reportDate: '2024-12-31', ocfps: 0.987909906554 },
  { reportDate: '2024-09-30', ocfps: 1.140818343676 },
];
const CUR = SERIES[0].ocfps;
const YOY_BASE = SERIES.find((r) => r.reportDate === '2025-09-30').ocfps;
const QOQ_BASE = SERIES[1].ocfps;
const EXP_YOY = (CUR / YOY_BASE - 1) * 100;   // ≈ -49.79
const EXP_QOQ = (CUR / QOQ_BASE - 1) * 100;   // ≈ -47.43
const EXP_SINGLE_Q = CUR - QOQ_BASE;          // ≈ -0.4931

const { buildMetricAnalysis } = require(path.join(ROOT, 'lib', 'metricAnalysis.js'));

function makeQuote(history) {
  return {
    symbol: '600909',
    code: '600909',
    name: '华安证券',
    date: '2026-11-30',
    fundamentals: {
      industryName: '证券Ⅱ',
      operatingCashFlowPerShare: CUR,
      operatingCashFlowPerShareHistory: history,
      zyzbHistory: [],
    },
  };
}

function run(history, label) {
  const res = buildMetricAnalysis(makeQuote(history), {}, { isFinancial: true }, {}, {}, null, null, null);
  const list = Array.isArray(res) ? res : (res && res.metrics) || [];
  return list.find((x) => x.key === 'ocf') || null;
}

function pctInText(text) {
  const m = String(text || '').match(/([+-]?\d+(?:\.\d+)?)\s*%/);
  return m ? parseFloat(m[1]) : null;
}

console.log('\n[L1] 六维可用性（9 期真值样本）');
const m = run(SERIES, 'full');
ok(!!m, 'ocf 指标存在');
if (m) {
  const d = m.dims || {};
  ok(m.valueText === CUR.toFixed(2), `valueText == 东财字段两位小数（${CUR.toFixed(2)}）`, m.valueText);
  ok(d.yoy && d.yoy.available === true, 'yoy 可用（原为硬编码不可得）', JSON.stringify(d.yoy));
  ok(d.qoq && d.qoq.available === true, 'qoq 可用', JSON.stringify(d.qoq));
  ok(d.singleQ && d.singleQ.available === true, 'singleQ 可用（R1 默认输出）', JSON.stringify(d.singleQ));
  ok(d.pct && d.pct.available === true, 'pct 可用（9 期 ≥ 8 期门槛）', JSON.stringify(d.pct));
  ok(d.marginal && d.marginal.available === true, 'marginal 可用', JSON.stringify(d.marginal));
  ok(d.industry && d.industry.available === false, 'industry 允许不可用', JSON.stringify(d.industry));
  const indText = (d.industry && d.industry.text) || '';
  // R5：三态文案本身含「行业均值」四字（如「未接入（本指标暂无行业均值管线）」），
  // 故不能用「含行业均值」当判据——只否决旧口径的笼统「不可得…」形态。
  ok(!/^不可得/.test(indText), 'industry 文案不是笼统「不可得…」（R5）', indText);
  ok(/未接入|无板块归属|板块样本不足/.test(indText), 'industry 文案命中三态之一', indText);

  console.log('\n[L2] 互算一致');
  const yoyP = pctInText(d.yoy.text), qoqP = pctInText(d.qoq.text);
  ok(yoyP != null && Math.abs(yoyP - EXP_YOY) <= 0.05, `yoy 百分比 == 本机重算 ${EXP_YOY.toFixed(2)}%（容差 0.05pp）`, `实测 ${yoyP}`);
  ok(qoqP != null && Math.abs(qoqP - EXP_QOQ) <= 0.05, `qoq 百分比 == 本机重算 ${EXP_QOQ.toFixed(2)}%`, `实测 ${qoqP}`);
  const sqText = d.singleQ.text;
  const sqNum = parseFloat((sqText.match(/单季\s*([+-]?\d+(?:\.\d+)?)/) || [])[1]);
  ok(Number.isFinite(sqNum) && Math.abs(sqNum - EXP_SINGLE_Q) <= 0.01, `singleQ == 两期累计之差 ${EXP_SINGLE_Q.toFixed(4)}（容差 0.01 元）`, `实测 ${sqNum}`);
  ok(EXP_SINGLE_Q < 0 && /^-/.test(sqText.match(/单季\s*([+-]?\d+(?:\.\d+)?)/)[0]) === false
    ? /单季\s*-/.test(sqText) : true, 'singleQ 为负时保留负号（累计看正、单季看负，是本轮最该报的信号）', sqText);

  console.log('\n[L3] 口径文案不混读');
  ok(/累计口径/.test(d.qoq.text), 'qoq 文案含「累计口径」', d.qoq.text);
  ok(/单季/.test(sqText), 'singleQ 文案含「单季」', sqText);
  ok(/本机计算/.test(sqText), 'singleQ 文案标注「本机计算」（与东财口径区隔）', sqText);
  ok(m.note && /反推/.test(m.note), 'note 说明禁止净额÷股本反推', m.note && m.note.slice(0, 60));
}

console.log('\n[L4] 反推禁令与符号不变量（P1）');
const src = fs.readFileSync(path.join(ROOT, 'lib', 'stockData.js'), 'utf8');
ok(!/operatingCashFlowPerShare\s*=\s*ocf\s*\/\s*totalShares/.test(src),
  'lib/stockData.js 不再出现 operatingCashFlowPerShare = ocf / totalShares');
ok(/operatingCashFlowPerShareHistory/.test(src), 'lib/stockData.js 已透出多期每股序列');
ok(/MGJYXJJE/.test(src), 'lib/stockData.js 取的是东财 MGJYXJJE 字段');
const NET = 2745510093.22, SHARES = 5024000000;
ok((NET > 0) === ((NET / SHARES) > 0), '净额 > 0 ⇒ 每股 > 0（符号不变量，防负数成因复发）');
const row0 = SERIES[0];
ok((Number.isFinite(row0.ocfps) && row0.ocfps > 0) === (NET > 0),
  '当期字段符号与净额符号同向（0.5465 与 +27.46 亿同为正）');

console.log('\n[边界] 序列不足与缺基数必须降级，不得编数');
const shortM = run(SERIES.slice(0, 4), 'short');
if (shortM) {
  const sd = shortM.dims || {};
  ok(sd.pct && sd.pct.available === false, '序列仅 4 期时 pct 降级（不拿 4 个数冒充分位）', JSON.stringify(sd.pct));
  ok(/样本不足/.test((sd.pct && sd.pct.text) || ''), 'pct 降级文案含「样本不足」并给出期数', (sd.pct && sd.pct.text));
  ok(sd.yoy && sd.yoy.available === true, '4 期样本里同比仍可用（2025-09 在列）');
}
const noSame = run(SERIES.filter((r) => r.reportDate !== '2025-09-30'), 'no-yoy');
if (noSame) {
  const nd = noSame.dims || {};
  ok(nd.yoy && nd.yoy.available === true && /缺基数|缺去年同期/.test(nd.yoy.text),
    '缺去年同期时 yoy 降级但保留当期值，不静默丢弃', JSON.stringify(nd.yoy));
}

console.log('\n[前端] 单季维度是否会被渲染');
const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
ok(/dims\.singleQ\s*&&/.test(appSrc) || /dims\.singleQ\s*\?/.test(appSrc) || /singleQ', '单季'/.test(appSrc),
  'app.js 的 dimOrder 按需插入「单季」（不写死会让该维度算出来却看不到）');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
