#!/usr/bin/env node
/**
 * scripts/test_finance_history.js — 任务卡 #062 月末财务历史守卫（零外网）
 *
 * 覆盖：
 *   ① 月末最后交易日判定（周末/节假日/普通交易日不误判）
 *   ② 白名单口径：只存 PE(TTM)/PEG/PS(TTM)/滚动归母净利润，不存 PB/ROE 等财报可回溯指标；
 *      PS 只收东财 PS_TTM，本地「总市值÷营收」兜底不是 TTM，不入库（2026-11-30 裁决 B）
 *   ③ 历史不足/充足两态同比环比计算，文案带真实 as_of，不估算
 *   ④ 采集器：仅自选股、非月末拒绝、同月幂等跳过、status/month/source 可追踪
 *   ⑤ 接线断言：metricAnalysis 读 DB 历史，server 仅自选股 + 收盘后月末调度
 *
 * 运行： node scripts/test_finance_history.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

// 先切到隔离临时库，再加载 db/financeHistory（db.js 在 require 时固化 DB_PATH）。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-finance-hist-'));
process.env.SA_DB_PATH = path.join(tmpDir, 'test.db');
const fh = require('../lib/financeHistory');
const db = require('../lib/db');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.error('  ✗ ' + m); } };
const section = t => console.log('\n===== ' + t + ' =====');

async function main() {
  section('§1 本月最后交易日（单一权威交易日日历）');
  ok(fh.isLastTradingDayOfMonth('2026-11-30') === true, '2026-11-30 周一，下个交易日 12-01 跨月 → 是月末');
  ok(fh.isLastTradingDayOfMonth('2026-11-27') === false, '2026-11-27 周五但下个交易日仍在本月 → 不是月末');
  ok(fh.isLastTradingDayOfMonth('2026-11-29') === false, '周日非交易日 → 不是月末');
  ok(fh.isLastTradingDayOfMonth('2026-09-30') === true, '国庆休市前 09-30 是 9 月最后交易日（跨月判定生效）');
  ok(fh.isLastTradingDayOfMonth('bad-date') === false, '非法日期保守 false');

  section('§2 白名单：只存财报不披露/平台不保历史的滚动快照');
  const keys = Object.keys(fh.HISTORY_METRICS).sort().join(',');
  ok(keys === 'net_profit_ttm,pe_ttm,peg,ps_ttm', `白名单仅 4 项（${keys}）`);
  ok(!/pb|roe|grossMargin|dividend/.test(keys), 'PB/ROE/毛利率/股息率等财报可回溯指标不入白名单');
  ok(fh.HISTORY_METRICS.ps_ttm.higherBetter === false, 'PS(TTM) 与 PE(TTM) 同为估值越低越好，信号方向一致');

  section('§3 同比/环比：历史充足 / 不足两态');
  const rowsFull = [
    { as_of: '2025-11-28', value: 9.2, extra: { status: 'ready' } },
    { as_of: '2026-10-30', value: 9.8, extra: { status: 'ready' } },
  ];
  let d = fh.buildHistoryDims({ rows: rowsFull, metricKey: 'pe_ttm', current: 10.11, asOfDate: '2026-11-30' });
  ok(d.yoy.available && d.yoy.signal === 'bear', 'PE 同比上升（估值变贵）判利空，确定性信号');
  ok(d.yoy.text.includes('2025-11-28'), '同比文案使用真实 as_of（不是运行日）');
  ok(d.qoq.available && d.qoq.text.includes('2026-10-30'), '环比文案使用上一月月末快照日期');
  ok(d.marginal.available && d.marginal.text.includes('边际'), '两维齐全时给出边际');

  d = fh.buildHistoryDims({ rows: [rowsFull[1]], metricKey: 'pe_ttm', current: 10.11, asOfDate: '2026-11-30' });
  ok(!d.yoy.available && /历史不足（已有 1 期月末快照，需 13 期/.test(d.yoy.text), '缺去年同月 → 明确「历史不足」而非无同比口径');
  ok(d.qoq.available, '缺同比不影响环比独立计算');

  const psRows = [
    { as_of: '2025-11-28', value: 0.9, extra: { status: 'ready' } },
    { as_of: '2026-10-30', value: 1.0, extra: { status: 'ready' } },
  ];
  d = fh.buildHistoryDims({ rows: psRows, metricKey: 'ps_ttm', current: 1.07, asOfDate: '2026-11-30' });
  ok(d.yoy.available && d.yoy.signal === 'bear', 'PS(TTM) 同比上升判利空（与 PE 同向，估值越低越好）');
  ok(d.qoq.available && /月末快照/.test(d.qoq.text), 'PS(TTM) 环比文案标注月末快照来源');

  const profitRows = [{ as_of: '2025-11-28', value: 10, extra: { status: 'ready' } }];
  d = fh.buildHistoryDims({ rows: profitRows, metricKey: 'net_profit_ttm', current: 12, asOfDate: '2026-11-30' });
  ok(d.yoy.available && d.yoy.signal === 'bull' && d.yoy.text.includes('12.00亿'), '利润 TTM 增长判利好，带「亿」单位');

  section('§4 快照提取：东财优先 + 利润 TTM 本机还原');
  const quote = {
    symbol: '600460', date: '2026-11-27',
    fundamentals: {
      pe: 63.6, peSource: '腾讯行情',
      peg: 1.0604, pegPeTtm: 63.597, pegSource: '东方财富估值(stock_value_em)',
      ps: 8.88, psSource: '东方财富估值(PS_TTM)',
      zyzbHistory: [
        { REPORT_DATE: '2026-09-30', PARENTNETPROFIT: 300000000 },
        { REPORT_DATE: '2025-12-31', PARENTNETPROFIT: 800000000 },
        { REPORT_DATE: '2025-09-30', PARENTNETPROFIT: 250000000 },
      ],
    },
  };
  const snap = fh.extractSnapshot(quote);
  ok(Math.abs(snap.pe_ttm.value - 63.597) < 1e-6 && /东方财富/.test(snap.pe_ttm.source), 'PE(TTM) 优先取东财 pegPeTtm 口径');
  ok(Math.abs(snap.peg.value - 1.0604) < 1e-6, 'PEG 取东财估值原值，不从 PE 推算');
  ok(Math.abs(snap.ps_ttm.value - 8.88) < 1e-6 && /PS_TTM/.test(snap.ps_ttm.source), 'PS(TTM) 取东财 PS_TTM 原值与来源标注');
  ok(Math.abs(snap.net_profit_ttm.value - 8.5) < 1e-6, '滚动归母净利润 = 上年报 + 本期累计 − 去年同期累计 = 8.5亿');
  ok(/本机TTM计算/.test(snap.net_profit_ttm.source), '利润 TTM 标注本机计算来源，不冒充财报直供');
  const snapLocal = fh.extractSnapshot({ fundamentals: { ps: 7.77, psSource: '本地计算（总市值/营业收入）' } });
  ok(snapLocal.ps_ttm.value === null && /非 TTM/.test(snapLocal.ps_ttm.source), '本地单期 PS 兜底不写进 ps_ttm，不冒充滚动口径');

  section('§5 采集器：非月末拒绝 + 幂等 + 状态可追踪');
  const getQuote = async () => quote;
  let r = await fh.collectMonthEnd({ dateStr: '2026-11-27', getQuote, symbols: ['600460'] });
  ok(r.ok === false && r.reason === 'not_last_trading_day', '普通交易日拒绝采集');
  r = await fh.collectMonthEnd({ dateStr: '2026-11-29', getQuote, symbols: ['600460'] });
  ok(r.ok === false && r.reason === 'not_trading_day', '非交易日拒绝采集');

  r = await fh.collectMonthEnd({ dateStr: '2026-11-30', getQuote, symbols: ['600460'] });
  ok(r.ok && r.ready === 4 && r.symbols.join() === '600460', '月末采集 4 个白名单指标全部 ready（含 PS(TTM)）');
  r = await fh.collectMonthEnd({ dateStr: '2026-11-30', getQuote, symbols: ['600460'] });
  ok(r.skipped === 4 && r.ready === 0, '同月同日重跑幂等跳过（不覆盖）');
  const psSt = fh.getCollectionStatus('600460', 'ps_ttm');
  ok(psSt.length === 1 && psSt[0].status === 'ready' && Math.abs(psSt[0].value - 8.88) < 1e-6, 'PS(TTM) 快照状态与值可查，口径来源可追溯');

  const st = fh.getCollectionStatus('600460', 'pe_ttm');
  ok(st.length === 1 && st[0].as_of === '2026-11-30' && st[0].status === 'ready', '状态含真实 as_of + status=ready');
  ok(!!st[0].source && !!st[0].fetched_at, '状态含 source + fetched_at（五要素）');
  const raw = db.getSeries('600460', 'pe_ttm')[0];
  ok(raw.extra && raw.extra.month === '2026-11' && raw.extra.method === 'month_end', 'extra 记录月份与采集方法');

  section('§6 接线断言（生产默认范围未被测试注入污染）');
  const ma = read('lib/metricAnalysis.js');
  ok(ma.includes("require('./financeHistory')"), 'metricAnalysis 引用财务历史单一出口');
  ok(ma.includes("key === 'pe' ? 'pe_ttm' : key === 'ps' ? 'ps_ttm' : null"), 'PE/PS(TTM) 均映射到月末快照白名单键');
  ok(ma.includes("financeHistory.dimsFor(histSymbol, histKey, c, histAsOf)"), 'PE/PS(TTM) 同比环比统一经 financeHistory 单一出口读快照');
  ok(ma.includes("/PS_TTM/.test(String(f.psSource || ''))"), 'PS 本地兜底非 TTM 时不读快照，禁止口径混算');
  ok(ma.includes("financeHistory.dimsFor(histSymbol, 'peg'"), 'PEG 同比环比读月末快照');
  ok(/histAsOf = String\(\(quote && quote\.date\)/.test(ma), '历史切分用行情数据日而非运行日');
  const sv = read('server.js');
  const vmh = read('lib/valuationModelHash.js');
  ok(vmh.includes("'lib', 'valuation'") && vmh.includes('readdirSync'), '估值哈希抽离至 lib/valuationModelHash.js：自动扫描 lib/valuation/*.js 纳入缓存失效');
  ok(sv.includes("app.post('/api/finance-history/collect'"), '提供手动触发接口');
  ok(sv.includes('startFinanceHistoryScheduler()') && sv.includes('financeHistory.isLastTradingDayOfMonth(dateStr)'), '月末最后交易日调度已接线');
  ok(sv.includes('Number(p.hour) < 15'), '收盘后才留档，禁止盘中快照冒充月末');
  ok(/readWatchlistFile\(\)\[0\]/.test(sv) && /readWatchlistSymbols\(\)/.test(read('lib/financeHistory.js')), '生产只扫自选股，不扫最近查看');

  console.log(`\n============================================================\n结果：${pass} 通过 / ${fail} 失败\n============================================================`);
  process.exitCode = fail ? 1 : 0;
}

main().catch(e => {
  console.error('测试异常:', e && e.stack || e);
  process.exitCode = 1;
}).finally(() => {
  try { db.closeDb(); } catch (e) { console.error('临时库关闭失败:', (e && e.message) || e); process.exitCode = 1; }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { console.error('临时目录清理失败:', (e && e.message) || e); process.exitCode = 1; }
});
