/**
 * scripts/test_marketcap_ttm_current.js — 第 44 条守卫（20261211d）
 * 覆盖：当年点 TTM/MRQ 组装、缺季报 isProxy、完整性缺口、S0 透传、前端标注、哈希/版本升版。
 * 纯函数 + 固定 fixture，不联网。fixture 值按「当年累计 + 上年全年 − 上年同期累计」手算核验，不复用被测逻辑产出。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { analyzeValuation } = require('../lib/deep/statements');
const { marketCapGap } = require('../lib/deep/pipeline');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
const eq = (a, b, tol) => Math.abs(Number(a) - Number(b)) <= (tol == null ? 0.005 : tol);
const YI = (v) => Math.round(v * 1e8);

function buildFixture(opts) {
  const o = opts || {};
  const income = [
    { REPORT_DATE: '2023-12-31', REPORT_DATE_NAME: '2023年报', TOTAL_OPERATE_INCOME: YI(100), TOTAL_OPERATE_COST: YI(80), OPERATE_COST: YI(70), PARENT_NETPROFIT: YI(10), OPERATE_PROFIT: YI(12) },
    { REPORT_DATE: '2024-12-31', REPORT_DATE_NAME: '2024年报', TOTAL_OPERATE_INCOME: YI(200), TOTAL_OPERATE_COST: YI(165), OPERATE_COST: YI(145), PARENT_NETPROFIT: YI(40), OPERATE_PROFIT: YI(45) },
    { REPORT_DATE: '2025-12-31', REPORT_DATE_NAME: '2025年报', TOTAL_OPERATE_INCOME: YI(288.73), TOTAL_OPERATE_COST: YI(206), OPERATE_COST: YI(172.6), PARENT_NETPROFIT: YI(70.38), OPERATE_PROFIT: YI(86.64) },
    { REPORT_DATE: '2025-09-30', REPORT_DATE_NAME: '2025三季报', TOTAL_OPERATE_INCOME: YI(217), TOTAL_OPERATE_COST: YI(155), OPERATE_COST: YI(130), PARENT_NETPROFIT: YI(52), OPERATE_PROFIT: YI(63) },
    { REPORT_DATE: '2026-09-30', REPORT_DATE_NAME: '2026三季报', TOTAL_OPERATE_INCOME: YI(226.23), TOTAL_OPERATE_COST: YI(160), OPERATE_COST: YI(135.8), PARENT_NETPROFIT: YI(52.62), OPERATE_PROFIT: YI(64) },
  ];
  if (o.dropPrevQ3) {
    const idx = income.findIndex(r => r.REPORT_DATE === '2025-09-30');
    income.splice(idx, 1);
  }
  const balance = [
    { REPORT_DATE: '2024-12-31', REPORT_DATE_NAME: '2024年报', TOTAL_PARENT_EQUITY: YI(308.89), SHARE_CAPITAL: 5.57e9 },
    { REPORT_DATE: '2025-12-31', REPORT_DATE_NAME: '2025年报', TOTAL_PARENT_EQUITY: YI(413.3), SHARE_CAPITAL: 5.57e9 },
  ];
  const partialBalance = o.dropPartialBalance ? [] : [
    { REPORT_DATE: '2026-09-30', REPORT_DATE_NAME: '2026三季报', TOTAL_PARENT_EQUITY: 39358851251.53, SHARE_CAPITAL: 5.57e9 },
  ];
  const emValuation = { series: [
    { year: '2024', pe: 20, pb: 4, ps: 5, marketCap: 1500, isCurrent: false, date: '2024-12-31' },
    { year: '2025', pe: 30.78, pb: 5.24, ps: 7.50, marketCap: 2166.35, isCurrent: false, date: '2025-12-31' },
    { year: '2026', pe: 30.05, pb: 5.42, ps: 7.16, marketCap: 2133.63, isCurrent: true, date: '2026-12-09' },
  ] };
  return {
    financialData: { income, balance, cashflow: [], partialBalance },
    quote: { price: 1 },
    shareholders: { totalShares: 5.57e9 },
    emValuation,
  };
}

console.log('\n[A1] 当年点 TTM + MRQ（603288 fixture，手算基准）');
{
  const f = buildFixture({});
  const v = analyzeValuation(f.financialData, f.quote, f.shareholders, f.emValuation).valuationData;
  const y25 = v.find(x => x.year === '2025');
  const y26 = v.find(x => x.year === '2026');
  ok('2025 年报值保持 288.73 / 70.38 / 413.3', eq(y25.revenue, 288.73) && eq(y25.netProfit, 70.38) && eq(y25.netAssets, 413.3));
  ok('2026 营收 = 226.23 + 288.73 − 217 = 297.96', eq(y26.revenue, 297.96), String(y26.revenue));
  ok('2026 归母 = 52.62 + 70.38 − 52 = 71.00', eq(y26.netProfit, 71), String(y26.netProfit));
  ok('2026 净资产 = 最新季报 393.59', eq(y26.netAssets, 393.59), String(y26.netAssets));
  ok('2026 净资产报告期 = 2026-09-30', y26.netAssetsDate === '2026-09-30', String(y26.netAssetsDate));
  ok('2026 当年点 ttm=true 且 isProxy=false', y26.ttm === true && y26.isProxy === false);
  ok('2026 三字段均不等于 2025', !eq(y26.revenue, y25.revenue) && !eq(y26.netProfit, y25.netProfit) && !eq(y26.netAssets, y25.netAssets));
  ok('marketCapData 过滤后当年点带 S0 五字段', ['isCurrent', 'ttm', 'isProxy', 'netAssetsDate', 'proxyFrom'].every(k => k in y26));
}

console.log('\n[A2] 缺上年同期季报 → isProxy，不冒充真 TTM');
{
  const f = buildFixture({ dropPrevQ3: true });
  const v = analyzeValuation(f.financialData, f.quote, f.shareholders, f.emValuation).valuationData;
  const y26 = v.find(x => x.year === '2026');
  ok('缺 2025Q3 时 ttm=false、isProxy=true', y26.ttm === false && y26.isProxy === true);
  ok('近似值取当期累计 226.23（非复制 2025 全年 288.73）', eq(y26.revenue, 226.23) && !eq(y26.revenue, 288.73));
  ok('proxyFrom 写明原因', typeof y26.proxyFrom === 'string' && y26.proxyFrom.length > 0);
}

console.log('\n[A3] 缺 2026Q3 资产负债表 → 净资产回退并标 isProxy');
{
  const f = buildFixture({ dropPartialBalance: true });
  const v = analyzeValuation(f.financialData, f.quote, f.shareholders, f.emValuation).valuationData;
  const y26 = v.find(x => x.year === '2026');
  ok('净资产回退 2025 年报 413.3 且 isProxy=true', eq(y26.netAssets, 413.3) && y26.isProxy === true);
}

console.log('\n[A4] 完整性缺口市场级检查');
{
  const fixed = [
    { year: '2025', revenue: 288.73, netProfit: 70.38, netAssets: 413.3, isCurrent: false },
    { year: '2026', revenue: 297.96, netProfit: 71, netAssets: 393.59, isCurrent: true, isProxy: false },
  ];
  ok('修正后无缺口', marketCapGap(fixed) === null);
  const dup = [
    { year: '2025', revenue: 288.73, netProfit: 70.38, netAssets: 413.3, isCurrent: false },
    { year: '2026', revenue: 288.73, netProfit: 70.38, netAssets: 413.3, isCurrent: true, isProxy: false },
  ];
  const g = marketCapGap(dup);
  ok('整列复制 → 硬告警（回退逻辑疑似未替换）', !!g && /回退逻辑疑似未被替换/.test(g.note) && g.level === 'degraded');
  const g2 = marketCapGap(dup.map(x => ({ ...x, isProxy: true })));
  ok('复制但已标近似 → 软告警（非当期口径）', !!g2 && /非当期口径/.test(g2.note));
}

console.log('\n[A5] S0/S3/S4/哈希/版本接线');
{
  const pipeline = fs.readFileSync(path.join(ROOT, 'lib/deep/pipeline.js'), 'utf8');
  ok('pipeline 透传 isCurrent/ttm/isProxy/netAssetsDate/proxyFrom', ['isCurrent: !!v.isCurrent', 'ttm: !!v.ttm', 'isProxy: !!v.isProxy', 'netAssetsDate: v.netAssetsDate', 'proxyFrom: v.proxyFrom'].every(s => pipeline.includes(s)));
  ok('pipeline 缺口写入 dataGaps（含 marketCapData）', pipeline.includes("field: 'marketCapData'"));
  const charts = fs.readFileSync(path.join(ROOT, 'public/js/deepCharts.js'), 'utf8');
  ok('三图当年点标 (TTM)', charts.includes("(TTM)"));
  ok('净资产提示显示 netAssetsDate', charts.includes('d.netAssetsDate'));
  ok('isProxy 点显示 ⚠', charts.includes('⚠ 近似'));
  const hashSrc = fs.readFileSync(path.join(ROOT, 'lib/valuationModelHash.js'), 'utf8');
  ok('哈希扫描已纳入 lib/deep/*.js', hashSrc.includes("'lib', 'deep'"));
  // [第74条] 改为动态读当前版本：旧写法把版本钉死在断言里（且「healthRoutes 版本同步」那条
  //   写的是旧串），每次 bump 都要手改、漏改必红——这是 73 条那类「版本串分散、改动看不见」的又一实例。
  const _srvSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const _curVer = (_srvSrc.match(/const APP_VERSION = '(\d{8}[a-z])'/) || [])[1];
  ok('APP_VERSION 已是当前版本', !!_curVer && _srvSrc.includes(`const APP_VERSION = '${_curVer}'`));
  ok('healthRoutes 版本同步', !!_curVer && fs.readFileSync(path.join(ROOT, 'routes/healthRoutes.js'), 'utf8').includes(`const APP_VERSION = '${_curVer}'`));
  ok('无 20261209c 残留（server/routes/public/scripts）', !['server.js', 'routes/healthRoutes.js', 'public/index.html', 'scripts/r40_verify.js'].some(p => fs.readFileSync(path.join(ROOT, p), 'utf8').includes('20261209c')));
}

console.log('\n[A6] 三通道独立降级 / 缓存语义未动');
{
  const fin = fs.readFileSync(path.join(ROOT, 'lib/deep/financials.js'), 'utf8');
  ok('年报三通道 allSettled 独立降级', fin.includes('const [rIncome, rBalance, rCashflow] = await Promise.allSettled') && fin.includes("const pick = (r, label)"));
  ok('补拉三通道 allSettled 独立降级', fin.includes("fetchFinancialStatement('zcfzbAjaxNew', code, partDates)") && fin.includes("if (rBal.status === 'fulfilled')"));
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const m = srv.match(/function isAnalysisCacheValid[\s\S]{0,300}/);
  ok('isAnalysisCacheValid 仍只判数组非空（未改就绪语义）', !!m && /marketCapData/.test(m[0]) && !/isProxy|ttmReal|netAssetsDate/.test(m[0]));
}

console.log('\n=== 结果 ' + pass + '/' + (pass + fail) + ' ===');
process.exit(fail ? 1 : 0);
