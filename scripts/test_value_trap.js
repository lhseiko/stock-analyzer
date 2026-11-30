#!/usr/bin/env node
/**
 * test_value_trap.js — 任务卡 #064「低估值陷阱」确定性规则守卫（零网络）
 * ---------------------------------------------------------------------------
 * 覆盖：
 *   1. 状态机四态 + 串联门禁（Step1 未过不跑 Step2、不显示警告）；
 *   2. 通用股 2/3 组合（纵向/横向至少 1 类）与周期股独立 PB+ROE 路径；
 *   3. 硬否决（净现比 3–5 年合计 / 扣非依赖 / 周期顶点防御项）；
 *   4. 净现比窗口不足降级为 2 条扣分 + data_gap_warning；
 *   5. 零兜底：不可得项只在 unavailable，绝不进 hardVetoes/deductions；
 *   6. 单季毛利率累计差分、data_gap_warnings 仅在低估值通过后出现；
 *   7. 前端 valueTrapLabelSpec 四态（vm 沙箱抽真实函数真跑）与 server 接线顺序。
 * 运行： node scripts/test_value_trap.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
  evaluateValueTrap, lowValuationGate, trapScreen, valuationWindow,
  percentileRank, singleQuarterGrossMargins, annualCashQualityPairs,
  computeCapitalReturn, annualizeFactor,
  VALUE_TRAP_VERSION, CYCLICAL_KEYWORDS, WACC_FIXED, ROCE_DEDUCTION_WEIGHT,
  STATUTORY_TAX_RATE, EFFECTIVE_TAX_MAX,
  SECURITIES_RE, EQUITY_MULTIPLIER_MAX, SHORT_DEBT_RATIO_MAX, SECURITIES_DEDUCTION_WEIGHT,
  computeSecuritiesRisk, PLEDGE_RATIO_MAX, SELLING_DEDUCTION_WEIGHT
} = require('../lib/valueTrap');
const {
  isReductionAnn, annKind, resolveReduction, parsePlanRatio, parsePlanShares,
  parseShareholder, parsePeriod, parseSoldRatio, COVERAGE_MIN, PLEDGE_FRESH_DAYS
} = require('../lib/announcementEvents');

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓', msg); }
  else { fail++; console.log('  ✗', msg); }
}
function section(t) { console.log('\n' + t); }

// ---------- 样本构造（纯对象，零网络） ----------
function valHistory(n, peTop, pbTop, peNow, pbNow) {
  const out = [];
  const start = Date.UTC(2021, 0, 1);
  for (let i = 0; i < n; i++) {
    // 交易日 ≈ 自然日 × 1.46：1250 交易日对应真实约 5 年，避免把窗口误判为 3.4 年
    const d = new Date(start + i * 1.46 * 86400000).toISOString().slice(0, 10);
    const frac = (n - i) / n;
    out.push({ date: d, pe: peNow + frac * peTop, pb: pbNow + frac * pbTop });
  }
  return out;
}
function zRow(date, o) {
  return Object.assign({
    REPORT_DATE: date, PARENTNETPROFIT: 2e9, KCFJCXSYJLR: 1.8e9,
    TOTALOPERATEREVE: 1e10, MLR: 4e9, ZCFZL: 40, NCO_NETPROFIT: 1.5,
    XSMLL: 40, INTEREST_COVERAGE_RATIO: null
  }, o || {});
}
function baseZyzb() {
  return [
    zRow('2026-09-30', { PARENTNETPROFIT: 1e9, KCFJCXSYJLR: 0.9e9, TOTALOPERATEREVE: 1.5e10, MLR: 5.5e9 }),
    zRow('2026-06-30', { TOTALOPERATEREVE: 1e10, MLR: 3.8e9 }),
    zRow('2026-03-31', { TOTALOPERATEREVE: 5e9, MLR: 2e9 }),
    zRow('2025-12-31', { TOTALOPERATEREVE: 2e10, MLR: 8e9 }),
    zRow('2025-09-30', { TOTALOPERATEREVE: 1.5e10, MLR: 6e9 }),
    zRow('2024-12-31', { TOTALOPERATEREVE: 2e10, MLR: 8e9 }),
    zRow('2023-12-31', { TOTALOPERATEREVE: 2e10, MLR: 8e9 })
  ];
}
function baseCashflow(ocfAnnual) {
  const v = ocfAnnual == null ? 5e9 : ocfAnnual;
  return [
    { reportDate: '2026-09-30', operatingCashFlow: 1.5e9, cashFromSales: 1.65e10, dividends: 1e8, capex: 1e8, capexYoyPct: -3.2 },
    { reportDate: '2025-12-31', operatingCashFlow: v, dividends: 1e8 },
    { reportDate: '2024-12-31', operatingCashFlow: v, dividends: 1e8 },
    { reportDate: '2023-12-31', operatingCashFlow: v, dividends: 1e8 }
  ];
}
function baseFundamentals(overrides) {
  return Object.assign({
    industryName: '调味发酵品Ⅱ', pe: 8, pb: 0.8, roeTtm: 8,
    dividendYield: 5, peg: 0.8, reportDate: '2026-09-30',
    grossMarginTtm: 38, grossMarginTtmPrevQ: 37,
    valuationHistory: valHistory(1250, 20, 2, 8, 0.8),
    zyzbHistory: baseZyzb(),
    cashflowHistory: baseCashflow(),
    cashFromSales: 1.65e10
  }, overrides || {});
}
function baseComparison() {
  return { percentiles: { pe: 5, pb: 5 }, industryAvg: { pe: 20, pb: 2, roe: 10 } };
}
function baseGoodwill() {
  return { available: true, ratio: 2, source: '单测商誉快照', date: '2026-09-30' };
}
function run(f, cmp, gw) {
  return evaluateValueTrap({ quote: { fundamentals: f || baseFundamentals() }, comparison: cmp === undefined ? baseComparison() : cmp, goodwill: gw === undefined ? baseGoodwill() : gw });
}

// ---------- §1 纯函数基础口径 ----------
section('===== §1 数值/窗口/分位纯函数 =====');
ok(require('../lib/valueTrap').VALUE_TRAP_VERSION === VALUE_TRAP_VERSION, '版本常量导出一致：' + VALUE_TRAP_VERSION);
ok([...CYCLICAL_KEYWORDS].filter(k => ['半导体', '芯片', '集成电路'].includes(k)).length === 3,
  '周期股关键词含半导体/芯片/集成电路');
const win = valuationWindow(valHistory(1250, 20, 2, 8, 0.8));
ok(win.years >= 4.5 && win.count === 1250 && /近\s*[\d.]+\s*年/.test(win.note), '5 年窗口标注真实年数与交易日数');
ok(!/窗口受限/.test(win.note), '完整 5 年窗口不加「窗口受限」标注');
const shortWin = valuationWindow(valHistory(200, 20, 2, 8, 0.8));
ok(/窗口受限/.test(shortWin.note) && /近\s*[\d.]+\s*年/.test(shortWin.note), '短窗口降级标注真实年数');
ok(valuationWindow([]).years === 0 && /不足/.test(valuationWindow([]).note), '空序列诚实返回不足，不臆造');
ok(percentileRank([10, 20, 30, 40], 5) === null, '样本不足 60 时分位返回 null，不用小样本猜测');
ok(percentileRank(Array.from({ length: 100 }, (_, i) => i + 1), 50) === 50, '百分位算法正确（中位数=50）');
const gmPts = singleQuarterGrossMargins(baseZyzb());
ok(gmPts.length >= 4 && gmPts.slice(-3)[0].value > gmPts.slice(-3)[1].value && gmPts.slice(-3)[1].value > gmPts.slice(-3)[2].value,
  '累计差分反推单季毛利率，识别连续 3 季下滑');
ok(annualCashQualityPairs(baseCashflow(), baseZyzb()).length >= 3, '年报现金流/归母净利配对成功（3 期）');

// ---------- §2 状态机串联 ----------
section('===== §2 状态机四态与串联门禁 =====');
const trapHigh = run(baseFundamentals({ cashflowHistory: baseCashflow(0.8e9) }), baseComparison(), baseGoodwill());
ok(trapHigh.status === 'TRAP_HIGH', `净现比 3 年合计 <0.7 → TRAP_HIGH（实际 ${trapHigh.status}）`);
ok(trapHigh.lowValuation === true && trapHigh.trapLevel === 'TRAP_HIGH', 'TRAP_HIGH 的 lowValuation/trapLevel 一致');
ok(trapHigh.hardVetoes.some(x => x.key === 'NCFO_LOW'), '净现比硬否决进入 hardVetoes');
ok(trapHigh.evidence.every(e => 'value' in e && 'source' in e), '每条 evidence 均带数值与来源');
ok(trapHigh.evidence.every(e => 'reportDate' in e), '每条 evidence 均带报告期字段');

const notApplicable = run(baseFundamentals({ pe: 30, pb: 3, dividendYield: 1, peg: 2 }));
ok(notApplicable.status === 'NOT_APPLICABLE' && notApplicable.lowValuation === false, '低估值未过 → NOT_APPLICABLE');
ok(notApplicable.hardVetoes.length === 0 && notApplicable.deductions.length === 0, 'Step1 未过不跑 Step2（无硬否决/扣分）');
ok(notApplicable.data_gap_warnings.length === 0, 'Step1 未过不显示 data_gap_warnings（零噪声）');
ok(notApplicable.trapLevel === null, 'NOT_APPLICABLE 的 trapLevel 为 null');
ok(notApplicable.version === VALUE_TRAP_VERSION, '输出携带规则版本');

const trueUndervaluation = run(baseFundamentals({ zyzbHistory: baseZyzb().map((z, i) =>
  i === 0 ? zRow('2026-09-30', { PARENTNETPROFIT: 1e9, KCFJCXSYJLR: 0.9e9, TOTALOPERATEREVE: 1.5e10, MLR: 6e9 }) : z) })
  , baseComparison(), baseGoodwill());
// 修正毛利率回升样本：Q1=40%、Q2=(4-2)/(10-5)=40%、Q3=(6-4)/(15-10)=40%
ok(trueUndervaluation.status === 'TRUE_UNDERVALUATION',
  `低估值通过 + 净现比达标 + 无扣分 → TRUE_UNDERVALUATION（实际 ${trueUndervaluation.status}）`);

const suspect = run(baseFundamentals({ cashflowHistory: baseCashflow().filter(x => !x.reportDate.endsWith('12-31') || x.reportDate === '2025-12-31') }),
  baseComparison(), baseGoodwill());
ok(suspect.status === 'TRAP_SUSPECT', `年报不足 3 期降级 → TRAP_SUSPECT（实际 ${suspect.status}）`);
ok(suspect.deductions.some(d => d.key === 'NCFO_INSUFFICIENT' && d.weight === 2), '净现比降级按 2 条扣分项计');
ok(suspect.data_gap_warnings.some(w => /净现比仅 1 期年报/.test(w)), '降级写入 data_gap_warning');

// ---------- §3 门禁口径 ----------
section('===== §3 通用 2/3 组合与周期股独立路径 =====');
// 历史分位全部高于当前值（当前 PE/PB 处于历史高位）→ 纵向不命中；行业均值也低于个股 → 横向不命中
const absOnlyHist = valHistory(1250, 10, 0.5, 1, 0.1);
const absOnly = lowValuationGate(baseFundamentals({
  pe: 30, pb: 0.8, dividendYield: 5, peg: 2,
  valuationHistory: absOnlyHist
}), { percentiles: {}, industryAvg: { pe: 10, pb: 0.5 } },
  absOnlyHist, valuationWindow(absOnlyHist));
ok(absOnly.hits.length === 1 && absOnly.low === false, '仅绝对维度命中（PB<1）不通过 2/3 组合');

const crossHist = valHistory(1250, 1, 0.3, 5, 0.5);
const twoAbsoluteNoCross = lowValuationGate(baseFundamentals({
  pe: 8, pb: 0.8, dividendYield: 5, peg: 0.8,
  valuationHistory: crossHist
}), { percentiles: {}, industryAvg: { pe: 5, pb: 0.4 } },
  crossHist, valuationWindow(crossHist));
ok(twoAbsoluteNoCross.low === false, '纵向+横向均未命中时，即使绝对类命中多条也不通过');

const cycLow = lowValuationGate(baseFundamentals({ industryName: '半导体', pe: 12, pb: 1.0, roeTtm: 3, peg: 0.5 }),
  null, [], { years: 0, count: 0, note: 'n/a' });
ok(cycLow.isCyclical === true && cycLow.low === true, '半导体走周期独立门禁 PB<1.2 且 ROE<5');
ok(cycLow.hits.join('').includes('周期底部'), '周期路径不使用通用 2/3 组合标签');
const cycHighPb = lowValuationGate(baseFundamentals({ industryName: '半导体', pb: 3, roeTtm: 3 }),
  null, [], { years: 0, count: 0, note: 'n/a' });
ok(cycHighPb.low === false, '周期股 PB=3 不通过（即便 ROE 低）');
ok(CYCLICAL_KEYWORDS.includes('芯片') && CYCLICAL_KEYWORDS.includes('集成电路'), '关键词清单含芯片/集成电路');

// ---------- §4 硬否决与零兜底 ----------
section('===== §4 硬否决 / 零兜底纪律 =====');
const kcfTrap = run(baseFundamentals({ zyzbHistory: baseZyzb().map((z, i) => i === 0 ? zRow('2026-09-30', {
  PARENTNETPROFIT: 1e9, KCFJCXSYJLR: 0.2e9, TOTALOPERATEREVE: 1.5e10, MLR: 5.5e9
}) : z) }));
ok(kcfTrap.hardVetoes.some(x => x.key === 'NONRECURRING_DEPENDENCY'), '扣非/归母<0.5 触发硬否决（代理口径）');
ok(kcfTrap.hardVetoes.find(x => x.key === 'NONRECURRING_DEPENDENCY').label.includes('代理'), '代理口径已被明确标注');

const peak = trapScreen(baseFundamentals({ industryName: '半导体', pe: 12, pb: 2.5, roeTtm: 18, cashflowHistory: baseCashflow() }),
  baseComparison(), baseGoodwill(), true);
ok(peak.hardVetoes.some(x => x.key === 'CYCLICAL_PEAK_ILLUSION'), '周期顶点假象防御项可独立触发（不经过门禁）');
const noData = run(baseFundamentals({ zyzbHistory: [], cashflowHistory: [] }), null, null);
ok(noData.hardVetoes.length === 0,
  '极端缺数据不臆判：无任何硬否决凭空产生');
ok(noData.deductions.every(d => d.key === 'NCFO_INSUFFICIENT'),
  '极端缺数据时只有净现比降级扣分，其余不可得项一律不扣分');
const keysNeverZero = noData.unavailable.every(u => u.what && u.why);
ok(keysNeverZero, 'unavailable 每条写明缺什么与为何不可得');
const cycGateMiss = lowValuationGate(baseFundamentals({ industryName: '半导体', pb: null, roeTtm: null }),
  null, [], { years: 0, count: 0, note: 'n/a' });
ok(cycGateMiss.unavailable.some(u => u.key === 'cyclical_gate'), '周期门禁字段缺失进 unavailable，不用 0 兜底');
const capexU = run(baseFundamentals()).unavailable.map(x => x.key);
ok(capexU.includes('capex_vs_depreciation') && capexU.includes('cip_ratio') && capexU.includes('capex_shrink'),
  'CAPEX 探针部分通过：折旧/在建工程/连续萎缩三项保持 unavailable');
ok(!run(baseFundamentals()).deductions.some(d => /capex|depreciation|cip/i.test(d.key)),
  '不可得 CAPEX 相关项绝不进入 deductions');

// ---------- §5 前端渲染契约（vm 沙箱抽真实函数）----------
section('===== §5 前端标签四态（沙箱真跑） =====');
const appJs = read('public/js/app.js');
const m = appJs.match(/\/\/ === VALUE_TRAP_LABEL_BEGIN ===([\s\S]*?)\/\/ === VALUE_TRAP_LABEL_END ===/);
ok(!!m, 'app.js 存在 VALUE_TRAP_LABEL 标记块');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(m ? m[1] : '', sandbox);
const spec = sandbox.valueTrapLabelSpec;
ok(typeof spec === 'function', '沙箱成功抽取 valueTrapLabelSpec');
const sHigh = spec({
  lowValuation: true, status: 'TRAP_HIGH', decision: '通用股路径：命中 3 类', windowNote: '近 5.1 年（1250 交易日）',
  hardVetoes: [{ label: '净现比低' }], data_gap_warnings: ['⚠ 缺少利息保障']
});
ok(sHigh.active && /value-trap-high/.test(sHigh.cls) && sHigh.text.includes('高风险') && sHigh.text.includes('⚠'), 'TRAP_HIGH → 红实心 + 文字 + 警示图标');
const sSus = spec({ lowValuation: true, status: 'TRAP_SUSPECT', deductions: [{ label: '收现比低' }], data_gap_warnings: [] });
ok(sSus.active && /value-trap-suspect/.test(sSus.cls) && sSus.text.includes('疑似'), 'TRAP_SUSPECT → 橙空心 + 疑似文字');
for (const st of ['NOT_APPLICABLE', 'TRUE_UNDERVALUATION']) {
  const s = spec({ lowValuation: st !== 'NOT_APPLICABLE', status: st });
  ok(s.active === false && s.text === '', `${st} → 空态无标签`);
}
ok(sHigh.title.includes('判定：') && sHigh.title.includes('窗口：') && sHigh.title.includes('硬否决：') && sHigh.title.includes('⚠ 缺少利息保障'),
  '悬停说明含判定/窗口/硬否决/数据缺口');
ok(spec(null).active === false, 'null 输入安全降级为空态');

// 前端 PEG 时效纯函数（与规则引擎 400 天阈值一致）
const pegBlock = appJs.match(/\/\/ === PEG_FRESH_BEGIN ===([\s\S]*?)\/\/ === PEG_FRESH_END ===/);
ok(!!pegBlock, 'app.js 存在 PEG_FRESH 标记块');
const pegSandbox = {};
vm.createContext(pegSandbox);
vm.runInContext(pegBlock ? pegBlock[1] : '', pegSandbox);
const pf = pegSandbox.pegFresh;
ok(typeof pf === 'function', '沙箱成功抽取 pegFresh');
const nowRef = Date.parse('2026-11-29T00:00:00Z');
ok(pf('2026-11-27', nowRef) === true, '取数日 2 天前 → 有效');
ok(pf('2025-11-29', nowRef) === true, '取数日 365 天前 → 仍在 400 天内，有效');
ok(pf('2020-12-31', nowRef) === false, '取数日 2160 天前 → 过期（圣湘生物场景）');
ok(pf('', nowRef) === false && pf(null, nowRef) === false, '空/无效日期 → 判过期而非放行');
ok(/pegOk/.test(appJs) && /pegFresh\(m\.pegDate\)/.test(appJs), '指标行用 pegOk 控制 PEG 展示');
ok(/已超过 400 天/.test(appJs), '过期 PEG 有明确文案，不静默显示旧值');

// ---------- §7 #064 修复：补数判据 + 缺失项分级（20261129e）----------
section('===== §7 补数判据与缺失项分级 =====');
function bsBase(over) {
  return Object.assign({
    reportDate: '2026-09-30',
    accountsReceivable: 1e8, inventory: 1e8, shortLoan: 1e8, monetaryFunds: 1e9,
    cip: 5e8, fixedAsset: 4e9,
    totalAssets: 1e10, totalLiabilities: 4e9, totalParentEquity: 6e9,
    yoy: { accountsReceivable: 5, inventory: 5, shortLoan: 5, monetaryFunds: 5, cip: 5, fixedAsset: 5 },
    source: '单测资产负债表'
  }, over || {});
}
function fWith(over) { return baseFundamentals(Object.assign({ balanceSheet: bsBase() }, over || {})); }
const annualZ = ['2025', '2024', '2023', '2022'].map(y => zRow(`${y}-12-31`, { PARENTNETPROFIT: 2e9 }));

// 7.1 净现比用年报专用序列（季报序列只有 2 个年报时也能凑够 3–5 年）
const cfLow = baseCashflow(0.5e9); // 4 个年报 OCF 各 0.5e9 → 合计 2e9 ÷ 净利 8e9 = 0.25
const vAnnual = run(fWith({ zyzbAnnual: annualZ, cashflowHistory: cfLow }), baseComparison(), baseGoodwill());
ok(vAnnual.evidence.some(e => e.key === 'ncfo_multi_year' && e.value.years >= 3),
  '季报仅 2 个年报时改用 zyzbAnnual，净现比凑够 3–5 年');
ok(vAnnual.hardVetoes.some(h => h.key === 'NCFO_LOW'), '净现比多年合计 <0.7 恢复硬否决');
ok(!vAnnual.deductions.some(d => d.key === 'NCFO_INSUFFICIENT'), '不再因窗口不足降级为扣分项');
const vAnnualGood = run(fWith({ zyzbAnnual: annualZ, cashflowHistory: baseCashflow(5e9) }), baseComparison(), baseGoodwill());
ok(!vAnnualGood.hardVetoes.some(h => h.key === 'NCFO_LOW'), '净现比达标时不误报硬否决');

// 7.2 缺失项分级与定性项剥离
const vGap = run(fWith(), baseComparison(), baseGoodwill());
ok(vGap.unavailable.length > 0 && vGap.unavailable.every(u => ['blocking', 'uncovered', 'industry_na'].includes(u.severity)),
  '每项缺失都带 severity 分级（blocking/uncovered/industry_na）');
ok(vGap.unavailable.filter(u => u.severity === 'uncovered').length >= 4, '扩展未接入项标 uncovered');
ok(vGap.not_judged.length === 2 && vGap.not_judged.every(x => x.what && x.why), '定性项进 not_judged 且写明待判内容');
ok(!vGap.unavailable.some(u => /结构性衰退|技术替代/.test(u.what)), '定性项不再冒充「数据缺失」');
ok(vGap.data_gap_warnings.every(w => !/结构性衰退|技术替代/.test(w)), '用户提示不列定性项');
ok(vGap.data_gap_warnings.some(w => /不影响本次标签判定/.test(w)), 'uncovered 合并为一句「不影响本次判定」');

// 7.3 金融行业按「不适用」处理，不扣分、不算缺失
const vFin = run(fWith({ industryName: '证券', balanceSheet: bsBase({ accountsReceivable: null, inventory: null, shortLoan: null }) }),
  baseComparison(), baseGoodwill());
ok(vFin.evidence.some(e => e.key === 'cash_received_ratio' && /不适用/.test(e.label)), '金融企业收现比标「不适用」');
ok(!vFin.deductions.some(d => d.key === 'CASH_RECEIVED_LOW'), '金融企业不因收现比缺失扣分');
ok(!vFin.unavailable.some(u => u.key === 'cash_received_ratio' && u.severity === 'blocking'), '金融企业收现比不算 blocking 缺失');

// 7.4 应收/存货占营收 >50% 且增速快于营收
const vAr = run(fWith({
  zyzbHistory: baseZyzb().map((z, i) => i === 0 ? zRow('2026-09-30', { TOTALOPERATEREVETZ: 10, TOTALOPERATEREVE: 1.5e10, MLR: 5.5e9, PARENTNETPROFIT: 1e9, KCFJCXSYJLR: 0.9e9 }) : z),
  balanceSheet: bsBase({ accountsReceivable: 1e10, yoy: { accountsReceivable: 50, inventory: 5 } })
}), baseComparison(), baseGoodwill());
ok(vAr.deductions.some(d => d.key === 'RECEIVABLE_INVENTORY_HIGH'), '应收占比 >50% 且增速快于营收 → 扣分');
const vArOk = run(fWith({ balanceSheet: bsBase({ accountsReceivable: 1e10, yoy: { accountsReceivable: -20, inventory: 5 } }) }),
  baseComparison(), baseGoodwill());
ok(!vArOk.deductions.some(d => d.key === 'RECEIVABLE_INVENTORY_HIGH'), '占比高但增速低于营收 → 不扣分');

// 7.5 资产负债率 >70% 且短借 > 现金
const vDebt = run(fWith({ zyzbHistory: baseZyzb().map((z, i) => i === 0 ? zRow('2026-09-30', { ZCFZL: 75, TOTALOPERATEREVE: 1.5e10, MLR: 5.5e9, PARENTNETPROFIT: 1e9, KCFJCXSYJLR: 0.9e9 }) : z),
  balanceSheet: bsBase({ shortLoan: 2e9, monetaryFunds: 1e9 }) }), baseComparison(), baseGoodwill());
ok(vDebt.deductions.some(d => d.key === 'DEBT_SHORT_LOAN_RISK'), '负债率>70% 且短借>现金 → 扣分');
const vFinDebt = run(fWith({ industryName: '证券', zyzbHistory: baseZyzb().map((z, i) => i === 0 ? zRow('2026-09-30', { ZCFZL: 89 }) : z) }),
  baseComparison(), baseGoodwill());
ok(!vFinDebt.deductions.some(d => d.key === 'DEBT_SHORT_LOAN_RISK'), '金融企业豁免资产负债率组合判据');

// 7.6 在建工程/固定资产 <5%
const vCip = run(fWith({ balanceSheet: bsBase({ cip: 1e8, fixedAsset: 4e9 }) }), baseComparison(), baseGoodwill());
ok(vCip.deductions.some(d => d.key === 'CIP_LOW'), '在建工程/固定资产 2.5% → 扣分');
const vCipOk = run(fWith({ balanceSheet: bsBase({ cip: 5e8, fixedAsset: 4e9 }) }), baseComparison(), baseGoodwill());
ok(!vCipOk.deductions.some(d => d.key === 'CIP_LOW'), '在建工程/固定资产 12.5% → 不扣分');

// 7.7 CAPEX 连续萎缩（连续 2 年同比为负 + 累计萎缩 ≥30%）
const cfShrink = [
  { reportDate: '2026-09-30', operatingCashFlow: 1.5e9, cashFromSales: 1.65e10, dividends: 1e8, capex: 1e8, capexYoyPct: 5 },
  { reportDate: '2025-12-31', operatingCashFlow: 5e9, dividends: 1e8, capex: 45, capexYoyPct: -35.7 },
  { reportDate: '2024-12-31', operatingCashFlow: 5e9, dividends: 1e8, capex: 70, capexYoyPct: -30 },
  { reportDate: '2023-12-31', operatingCashFlow: 5e9, dividends: 1e8, capex: 100, capexYoyPct: 5 }
];
const vCapex = run(fWith({ cashflowHistory: cfShrink }), baseComparison(), baseGoodwill());
ok(vCapex.deductions.some(d => d.key === 'CAPEX_SHRINK'), 'CAPEX 连续 2 年下滑且累计萎缩 ≥30% → 扣分');
ok(vCapex.evidence.some(e => e.key === 'capex_shrink' && e.value.cumulativeRatio === 0.45), 'CAPEX 证据含累计萎缩比例');
const cfMild = cfShrink.map(x => x.reportDate === '2025-12-31' ? Object.assign({}, x, { capex: 83, capexYoyPct: -9.8 })
  : x.reportDate === '2024-12-31' ? Object.assign({}, x, { capex: 92, capexYoyPct: -8 }) : x);
const vCapexMild = run(fWith({ cashflowHistory: cfMild }), baseComparison(), baseGoodwill());
ok(!vCapexMild.deductions.some(d => d.key === 'CAPEX_SHRINK'), '连续下滑但累计仅 -17% → 不扣分（需大幅萎缩）');

// 7.9 有息负债率（短借+长借+应付债券）÷ 总资产 >40%
const vIbd = run(fWith({ balanceSheet: bsBase({ shortLoan: 1e9, longLoan: 2e9, bondPayable: 1.5e9, totalAssets: 1e10 }) }),
  baseComparison(), baseGoodwill());
ok(vIbd.deductions.some(d => d.key === 'INTEREST_BEARING_DEBT_HIGH'), '有息负债率 45% → 扣分');
const vIbdOk = run(fWith({ balanceSheet: bsBase({ shortLoan: 1e9, longLoan: 2e9, bondPayable: 0, totalAssets: 1e10 }) }),
  baseComparison(), baseGoodwill());
ok(!vIbdOk.deductions.some(d => d.key === 'INTEREST_BEARING_DEBT_HIGH'), '有息负债率 30% → 不扣分');
ok(vIbd.evidence.some(e => e.key === 'interest_bearing_debt_ratio' && e.value.ratio === 0.45), '有息负债率证据带分子分母');

// 7.10 货币资金 ÷ 短期债务 <0.5
const vCash = run(fWith({ balanceSheet: bsBase({ monetaryFunds: 1e9, shortLoan: 1.5e9, currentLiab1Year: 1e9 }) }),
  baseComparison(), baseGoodwill());
ok(vCash.deductions.some(d => d.key === 'CASH_TO_SHORT_DEBT_LOW'), '现金/短期债务 0.4 → 扣分');
const vCashOk = run(fWith({ balanceSheet: bsBase({ monetaryFunds: 3e9, shortLoan: 1.5e9, currentLiab1Year: 1e9 }) }),
  baseComparison(), baseGoodwill());
ok(!vCashOk.deductions.some(d => d.key === 'CASH_TO_SHORT_DEBT_LOW'), '现金/短期债务 1.2 → 不扣分');
const vNoDebt = run(fWith({ balanceSheet: bsBase({ monetaryFunds: 1e9, shortLoan: 0, currentLiab1Year: 0 }) }),
  baseComparison(), baseGoodwill());
ok(!vNoDebt.deductions.some(d => d.key === 'CASH_TO_SHORT_DEBT_LOW'), '无短期债务 → 不适用，不扣分');
const vFinProxy = run(fWith({ industryName: '证券', balanceSheet: bsBase({ shortLoan: null, longLoan: null, bondPayable: 2e10, totalAssets: 1e10 }) }),
  baseComparison(), baseGoodwill());
ok(!vFinProxy.deductions.some(d => d.key === 'INTEREST_BEARING_DEBT_HIGH'), '金融企业豁免有息负债率判据');
ok(vFinProxy.evidence.some(e => e.key === 'interest_bearing_debt_ratio' && /不适用/.test(e.label)), '金融企业有息负债率标「不适用」');

// 7.8 利息保障 <1.5
const vIcr = run(fWith({ zyzbHistory: baseZyzb().map((z, i) => i === 0 ? zRow('2026-09-30', { INTEREST_COVERAGE_RATIO: 1.0 }) : z) }),
  baseComparison(), baseGoodwill());
ok(vIcr.hardVetoes.some(h => h.key === 'INTEREST_COVERAGE_LOW'), '利息保障 1.0 <1.5 → 硬否决');
ok(!vIcr.unavailable.some(u => u.key === 'interest_coverage'), '利息保障有值时不再列为缺失');

// 7.11 PEG 有效性（过期 / 净利负增长不纳入「绝对低估」维度）
const baseNoCross = { percentiles: {}, industryAvg: { pe: 10, pb: 0.5 } };
const pegSample = (over) => run(
  baseFundamentals(Object.assign({ pe: 30, pb: 3, dividendYield: 1, valuationHistory: absOnlyHist }, over)),
  baseNoCross
);
const vPegStale = pegSample({ peg: 0.1, profitYoy: 50, pegDate: '2020-12-31' });
const abStale = vPegStale.evidence.find(e => e.key === 'absolute_valuation');
ok(abStale.pegValid === false && !abStale.value.some(x => /PEG/.test(x)),
  'PEG 取数超 400 天 → 不纳入绝对维度（圣湘生物 2020 旧值场景）');
ok(/超过 400 天/.test(abStale.pegRejectReason || ''), '过期 PEG 写明拒绝原因');
const vPegNeg = pegSample({ peg: 0.1, profitYoy: -20, pegDate: '2026-11-27' });
const abNeg = vPegNeg.evidence.find(e => e.key === 'absolute_valuation');
ok(abNeg.pegValid === false && !abNeg.value.some(x => /PEG/.test(x)), '净利同比为负 → PEG 不纳入（分母失真）');
ok(/非正增长/.test(abNeg.pegRejectReason || ''), '负增长 PEG 写明拒绝原因');
const vPegOk = pegSample({ peg: 0.1, profitYoy: 20, pegDate: '2026-11-27' });
const abOk = vPegOk.evidence.find(e => e.key === 'absolute_valuation');
ok(abOk.pegValid === true && abOk.value.some(x => /PEG/.test(x)), '取数在 400 天内且净利正增长 → PEG 正常纳入');

// ---------- §6 接口接线顺序 ----------
section('===== §6 服务端接线 =====');
const serverJs = read('server.js');
ok(/require\('\.\/lib\/valueTrap'\)/.test(serverJs), 'server.js 引入规则引擎');
const injIdx = serverJs.indexOf('valueTrap, // [任务卡 #064]');
const cacheIdx = serverJs.indexOf('analysisWarm.setCached(symbol, range, result)', injIdx);
ok(injIdx > 0 && cacheIdx > injIdx, 'valueTrap 注入早于 analysisWarm.setCached（不被旧缓存复用）');
ok(/evaluateValueTrap\(\{ quote, comparison, goodwill \}\)/.test(serverJs), '引擎入参包含 quote/comparison/goodwill 单一数据源');
ok(/valueTrap evaluation failed/.test(serverJs), '引擎异常有日志降级，不静默吞错');

// ══════════════════════════════════════════════════════════════════════════════
// §7 [任务卡 #064-A] 资本回报判据 —— 用户裁决纪律逐条锁死
// ══════════════════════════════════════════════════════════════════════════════
section('===== §7-A 常量与年化（口径不可漂移） =====');
ok(WACC_FIXED === 6.0, 'WACC 固定基准常量 = 6.0（不自算）');
ok(ROCE_DEDUCTION_WEIGHT === 2, 'ROCE 扣分权重 = 2（用户裁决「1 条即计入或高权重折算」）');
ok(STATUTORY_TAX_RATE === 0.25 && EFFECTIVE_TAX_MAX === 0.4, '税率兜底 25% / 上限 40% 常量存在');
ok(annualizeFactor('2026-09-30') === 1.3333, '三季报年化 ×4/3');
ok(annualizeFactor('2026-06-30') === 2, '半年报年化 ×2');
ok(annualizeFactor('2026-03-31') === 4, '一季报年化 ×4');
ok(annualizeFactor('2025-12-31') === 1, '年报年化 ×1');
ok(annualizeFactor('bad-date') === null, '报告期非法 → null（不猜系数）');

section('===== §7-B 纪律 1：缺利润总额禁止用归母净利凑分子 =====');
const bsFixture = {
  reportDate: '2026-09-30',
  totalAssets: 1000e8, totalLiabilities: 600e8,
  shortLoan: 100e8, longLoan: 100e8, bondPayable: 0,
};
const noProfit = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: null, parentNetProfit: 50e8, incomeTax: 10e8 },
  bsFixture, false
);
ok(noProfit.ok === false, '利润总额为空 → 不做判定');
ok(/不采用归母净利替代分子/.test(noProfit.reason), '失败理由显式写明拒绝归母净利替代');
ok(noProfit.roicAfterTax === undefined, '失败结果不产出任何 ROIC 数值（防止下游误用）');
const noBs = computeCapitalReturn({ reportDate: '2026-09-30', totalProfit: 1e8 }, null, false);
ok(noBs.ok === false && /资产负债表/.test(noBs.reason), '无资产负债表 → 失败，不凑数');
const badCapital = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 1e8, incomeTax: 0.25e8 },
  { reportDate: '2026-09-30', totalAssets: 100e8, totalLiabilities: 200e8, shortLoan: 0, longLoan: 0, bondPayable: 0 },
  false
);
ok(badCapital.ok === false && /投入资本非正/.test(badCapital.reason), '投入资本 ≤0 → 失败，不算出负比值');

section('===== §7-C 纪律 2：券商口径剥离公允价值 + 利息项按行业取 =====');
// 华安证券实测结构：利润总额 67.09亿 / 利息支出 7.08亿 / 公允价值变动 +50.61亿
const ha = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 67.09e8, incomeTax: 16.33e8, interestExpense: 7.08e8, fairValueChange: 50.61e8 },
  { reportDate: '2026-09-30', totalAssets: 1227.70e8, totalLiabilities: 924.25e8, shortLoan: 0, longLoan: 0, bondPayable: 197.38e8 },
  true
);
ok(ha.ok === true, '金融股结构 → 计算成功');
ok(ha.interestAddedBack === 7.08e8, '金融股利息加回取 INTEREST_EXPENSE（利息支出），不取财务费用');
ok(ha.fvAdjusted === true, '金融股已剥离公允价值变动');
ok(Math.abs(ha.ebit - 74.17e8) < 1e6, 'EBIT = 利润总额 + 利息支出 = 74.17亿');
ok(Math.abs(ha.ebitAfterFvAdjust - 23.56e8) < 1e6, '剥离公允价值后 EBIT = 23.56亿');
ok(Math.abs(ha.investedCapital - 500.83e8) < 1e7, '投入资本 = 权益 303.45 + 有息负债 197.38 = 500.83亿');
ok(Math.abs(ha.roicAfterTax - 4.74) < 0.05, `华安税后 ROIC ≈ 4.74%（实测 ${ha.roicAfterTax}%）`);
ok(Math.abs(ha.rocePretax - 6.27) < 0.05, `华安税前 ROCE ≈ 6.27%（实测 ${ha.rocePretax}%）`);
ok(ha.roicAfterTax < WACC_FIXED && ha.rocePretax > WACC_FIXED,
  '复现「税前过线、税后破线」：证明必须用税后 ROIC 比税后 WACC，否则漏判');
ok(Math.abs(ha.pretaxWaccEquivalent - (6.0 / (1 - 0.2434))) < 0.05, '税前 WACC 折算 = 6%/(1−实际税率)');

// 浮亏场景：公允价值变动为负 → 剥离后 EBIT 应上升（平滑波动，不是单向惩罚）
const changjiang = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 46.51e8, incomeTax: 9.90e8, interestExpense: 11.73e8, fairValueChange: -8.36e8 },
  { reportDate: '2026-09-30', totalAssets: 2168.05e8, totalLiabilities: 1736.06e8, shortLoan: 0, longLoan: 0, bondPayable: 366.20e8 },
  true
);
ok(changjiang.ebitAfterFvAdjust > changjiang.ebit, '浮亏时剥离公允价值使 EBIT 上升（双向平滑）');
ok(Math.abs(changjiang.roicAfterTax - 8.76) < 0.06, `长江税后 ROIC ≈ 8.76%（实测 ${changjiang.roicAfterTax}%）`);

// 非金融：利息加回取财务费用中的利息费用
const tul = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 3.61e8, incomeTax: 0.356e8, feInterestExpense: 2.03e8, interestExpense: 99e8, fairValueChange: 1.37e8 },
  { reportDate: '2026-09-30', totalAssets: 291.14e8, totalLiabilities: 156.98e8, shortLoan: 50e8, longLoan: 20e8, bondPayable: 11.6e8 },
  false
);
ok(tul.interestAddedBack === 2.03e8, '非金融股利息加回取 FE_INTEREST_EXPENSE，不取 INTEREST_EXPENSE');
ok(tul.fvAdjusted === false, '非金融股不剥离公允价值变动');
ok(tul.fairValueChange === null, '非金融股不读取公允价值变动字段');

section('===== §7-D 纪律 3：税率异常降级 + 常量标签 =====');
const taxAnomaly = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 10e8, incomeTax: 6e8 }, // 60% 税率，超上限
  bsFixture, false
);
ok(taxAnomaly.taxFallback === true, '税率超 40% → 标记 taxFallback');
ok(taxAnomaly.effectiveTaxRate === 25, '税率异常 → 采用法定 25%');
const taxNegative = computeCapitalReturn(
  { reportDate: '2026-09-30', totalProfit: 10e8, incomeTax: -3e8 }, // 负税率
  bsFixture, false
);
ok(taxNegative.taxFallback === true && taxNegative.effectiveTaxRate === 25, '负税率同样降级为 25%');

section('===== §7-E 引擎接线：只进扣分、绝不进硬否决 =====');
const roceFixtures = {
  quote: {
    fundamentals: {
      industryName: '证券',
      pe: 10, pb: 0.9, roeTtm: 3, peg: null, pegDate: null, dividendYield: 1.5,
      reportDate: '2026-09-30',
      valuationHistory: [],
      zyzbHistory: [{ REPORT_DATE: '2026-09-30 00:00:00', TOTALOPERATEREVE: 100e8, PARENTNETPROFIT: 10e8, MLR: 30e8, KCFJCXSYJLR: 9e8, NCO_NETPROFIT: 0.9 }],
      cashflowHistory: [],
      // 利润表：ROIC 远低于 6%
      incomeStatement: { reportDate: '2026-09-30', totalProfit: 1e8, incomeTax: 0.25e8, interestExpense: 0.1e8, fairValueChange: 0 },
      balanceSheet: { reportDate: '2026-09-30', totalAssets: 1000e8, totalLiabilities: 700e8, shortLoan: 0, longLoan: 0, bondPayable: 0, monetaryFunds: 100e8, accountsReceivable: 0, inventory: 0, cip: 0, fixedAsset: 100e8, totalParentEquity: 300e8 },
    },
  },
  comparison: { industryAvg: { pe: 30, pb: 3 } },
  goodwill: null,
};
const rRoce = evaluateValueTrap(roceFixtures);
const roceEv = (rRoce.evidence || []).find(x => x.key === 'roce_vs_wacc');
ok(!!roceEv, '引擎输出 roce_vs_wacc evidence（低估值门禁已通过）');
ok(roceEv && roceEv.value.waccFixed === WACC_FIXED, 'evidence 透出固定 WACC 值');
ok(roceEv && /非精算/.test(roceEv.note || ''), 'evidence 明确标注「非精算」（防日后误导用户）');
ok(roceEv && /固定基准值 6%/.test(roceEv.note || ''), '标注含「固定基准值 6%」原文');
ok(!(rRoce.hardVetoes || []).some(x => x.key === 'ROCE_BELOW_WACC'), 'ROIC 低于资本成本不进硬否决（不改 TRAP_HIGH 语义）');
const roceDed = (rRoce.deductions || []).find(x => x.key === 'ROCE_BELOW_WACC');
ok(!!roceDed, 'ROIC 低于 6% → 产生 ROCE_BELOW_WACC 扣分项');
ok(roceDed && roceDed.weight === ROCE_DEDUCTION_WEIGHT, `扣分项带权重 ${ROCE_DEDUCTION_WEIGHT}`);
ok(roceEv && roceEv.passed === (roceEv.value.roicAfterTax >= WACC_FIXED), 'passed 与 ROIC 阈值判定一致');
ok(roceEv && roceEv.value.roicAfterTax < WACC_FIXED, '本例 ROIC 确实低于 6%（构造 1 亿利润 / 300 亿投入资本）');

section('===== §7-F 数据源接线：利润表必须真取 =====');
const stockDataSrc = read('lib/stockData.js');
ok(/tryStatement\('lrbAjaxNew'/.test(stockDataSrc), 'stockData 通过行业通道回退取利润表');
ok(/result\.incomeStatement\s*=/.test(stockDataSrc), 'stockData 透出 incomeStatement');
ok(/totalProfit:\s*ln\(L\.TOTAL_PROFIT\)/.test(stockDataSrc), '利润总额取 TOTAL_PROFIT');
ok(/feInterestExpense:\s*ln\(L\.FE_INTEREST_EXPENSE\)/.test(stockDataSrc), '财务费用中的利息费用取 FE_INTEREST_EXPENSE');
ok(/interestExpense:\s*ln\(L\.INTEREST_EXPENSE\)/.test(stockDataSrc), '券商利息支出取 INTEREST_EXPENSE');
ok(/fairValueChange:\s*ln\(L\.FAIRVALUE_CHANGE_INCOME\)/.test(stockDataSrc), '公允价值变动取 FAIRVALUE_CHANGE_INCOME');

// §7-G 行业通道缓存必须按报表接口分键（2026-11-29 实测回归）
// 真实故障：600909 华安证券的现金流表只有 companyType=1（券商通道）有数据，若把该命中值复用给
// 利润表，lrbAjaxNew 只回 185 字段且 INTEREST_EXPENSE 不存在 → 利息加回被迫 null → EBIT 退化成
// 「利润总额」→ ROIC 由真值 4.75% 虚假降到 3.32%（分子系统性偏小，会让本可及格的股票被误判毁灭价值）。
// 断言锁死：必须是「按 path 分键的 Map」，且不得存在跨接口共用的单一 hitType 变量。
section('===== §7-G 行业通道命中缓存必须按接口分键 =====');
ok(/hitTypes\s*=\s*new Map\(\)/.test(stockDataSrc), '通道命中缓存以 Map 存储（可按接口分键）');
ok(/hitTypes\.get\(path\)/.test(stockDataSrc), '取命中值时按 path 读取，不复用其他接口的结果');
ok(/hitTypes\.set\(path,\s*companyType\)/.test(stockDataSrc), '写入命中值时按 path 记录');
ok(!/let\s+hitType\s*=\s*null/.test(stockDataSrc), '不存在跨接口共用的单一 hitType 变量（该写法即本 bug 根因）');
// 局部 hitType 必须**先**由 hitTypes.get(path) 派生，再进回退链；顺序反了就等于用了未分键的值
{
  const iGet = stockDataSrc.indexOf('const hitType = hitTypes.get(path)');
  const iUse = stockDataSrc.indexOf('const types = hitType ?');
  ok(iGet > 0 && iUse > iGet, '回退链使用的是按 path 查出的局部命中值（声明先于使用）');
}

// ═══════════════ §8 任务卡 #064-B：券商专用判据组（杠杆率 / 短债占比） ═══════════════
// 实测原始值（东财 F10 zcfzbAjaxNew companyType=1，2026-09-30），非构造数，保证守卫可对账。
const HUANG_BS = {
  reportDate: '2026-09-30', totalAssets: 122770296477.01, totalLiabilities: 92424828280.11,
  shortLoan: null, longLoan: null, bondPayable: 19738143490.19,
  sellRepo: 13854409853.04, shortFinPayable: 11239723545.64, borrowFund: 1350247611.11,
};
const CJ_BS = {
  reportDate: '2026-09-30', totalAssets: 216804674676.85, totalLiabilities: 173605660995.67,
  shortLoan: 30018750, longLoan: null, bondPayable: 36590079728.34,
  sellRepo: 21053969699.88, shortFinPayable: 13861157145.92, borrowFund: 3675480340.26,
};

section('===== §8-A 券商判据作用域：绝不套用保险/银行 =====');
ok(SECURITIES_RE.test('证券') && SECURITIES_RE.test('券商'), '证券/券商 命中');
ok(!SECURITIES_RE.test('保险') && !SECURITIES_RE.test('银行') && !SECURITIES_RE.test('信托'), '保险/银行/信托 不命中（权益乘数天然 8–12 倍，套券商阈值必误判）');
ok(EQUITY_MULTIPLIER_MAX === 5, '权益乘数阈值 = 5 倍（券商常态 4–5.5）');
ok(SHORT_DEBT_RATIO_MAX === 50, '短债占比阈值 = 50%（券商常态 40–60）');
ok(SECURITIES_DEDUCTION_WEIGHT === 1, '券商两条判据权重各 1（单条不足以定性，需叠加）');

section('===== §8-B computeSecuritiesRisk 纯函数（实测值对账） =====');
const srH = computeSecuritiesRisk(HUANG_BS);
ok(srH.ok && srH.equityMultiplier === 4.05, '华安 权益乘数 = 4.05（对账实测）');
ok(srH.shortDebtRatio === 57.26, '华安 短债占比 = 57.26%（对账实测）');
const srC = computeSecuritiesRisk(CJ_BS);
ok(srC.ok && srC.equityMultiplier === 5.02, '长江 权益乘数 = 5.02（对账实测）');
ok(srC.shortDebtRatio === 51.35, '长江 短债占比 = 51.35%（对账实测）');
ok(!computeSecuritiesRisk(null).ok, '无资产负债表 → ok:false（不估算）');
ok(!computeSecuritiesRisk({ reportDate: 'x', totalAssets: null, totalLiabilities: 1 }).ok, '总资产缺失 → ok:false');
ok(!computeSecuritiesRisk({ reportDate: 'x', totalAssets: 100, totalLiabilities: 120 }).ok, '净资产为负 → ok:false（权益乘数无意义）');
{
  const noDebt = computeSecuritiesRisk({ reportDate: 'x', totalAssets: 100, totalLiabilities: 40 });
  ok(noDebt.ok && noDebt.shortDebtRatio === null, '有息负债为 0 → 短债占比 null（不写 0、不写 100）');
}

section('===== §8-C 券商有息负债补齐：分母不得漏项 =====');
const isH = { reportDate: '2026-09-30', totalProfit: 6708953944.44, incomeTax: null, interestExpense: 708367364.75, feInterestExpense: null, fairValueChange: 5061284091.13 };
const crSec = computeCapitalReturn(isH, HUANG_BS, true, true);
const crNoSec = computeCapitalReturn(isH, HUANG_BS, true, false);
ok(crSec.ok && crNoSec.ok, '两种作用域均可算');
ok(crSec.interestBearingDebt === 46182524499.98, '券商口径有息负债含卖出回购+短融+拆入 = 461.83 亿（对账实测）');
ok(crNoSec.interestBearingDebt === 19738143490.19, '非券商口径只算应付债券 = 197.38 亿（隔离对照）');
ok(crSec.roicAfterTax < crNoSec.roicAfterTax, '补齐后 ROIC 必须更低（漏项会让分母偏小、ROIC 虚高）');
ok(crSec.roicAfterTax === 3.08, '华安 修正后 ROIC = 3.08%（修正前虚高为 4.75%，偏差 +54%）');
ok(crSec.debtBreakdown.sellRepo === 13854409853.04 && crSec.debtBreakdown.shortFinPayable === 11239723545.64, 'debtBreakdown 透出券商融资科目（可审计）');
ok(crNoSec.debtBreakdown.sellRepo === 0 && crNoSec.debtBreakdown.shortFinPayable === 0, '非券商分支这三项强制为 0（保证其他个股数值零变化）');
// 反证：非金融股（无这些科目，全 null）在两分支下结果必须完全一致
{
  const bsNF = { reportDate: '2026-09-30', totalAssets: 29113763505.76, totalLiabilities: 15698134102.24, shortLoan: 1527835741.32, longLoan: 6632025747.54, bondPayable: null, sellRepo: null, shortFinPayable: null, borrowFund: null };
  const isNF = { reportDate: '2026-09-30', totalProfit: 360778267.57, incomeTax: 35568187.84, interestExpense: null, feInterestExpense: 202761058.52, fairValueChange: 137028816 };
  const a = computeCapitalReturn(isNF, bsNF, false, false);
  const b = computeCapitalReturn(isNF, bsNF, false, true);
  ok(a.roicAfterTax === b.roicAfterTax && a.investedCapital === b.investedCapital, '非金融股在 isSecurities 两取值下 ROIC 完全一致（隔离铁律）');
}

section('===== §8-D 引擎接线：券商才跑、权重可叠加到 TRAP_SUSPECT =====');
{
  const f = {
    industryName: '证券',
    pe: 9.5, pb: 0.9, dividendYield: 1.2, pePercentile: 10, pbPercentile: 12,
    roeTtm: 6, valuationHistory: valHistory(300, 30, 2.2, 9.5, 0.9),
    incomeStatement: isH, balanceSheet: HUANG_BS,
  };
  const r = evaluateValueTrap({ quote: { fundamentals: f }, comparison: { industryAvg: { pe: 20, pb: 2 } } });
  const keys = r.deductions.map(d => d.key);
  ok(keys.includes('ROCE_BELOW_WACC'), '华安：ROCE 扣分项命中');
  ok(keys.includes('SHORT_DEBT_RATIO_HIGH'), '华安：短债占比 57.26% 命中扣分');
  ok(!keys.includes('SECURITIES_LEVERAGE_HIGH'), '华安：权益乘数 4.05 未超 5，不误判');
  ok(r.deductions.length >= 2, '华安：扣分项 ≥2 条（用户验收条件）');
  ok(r.status === 'TRAP_SUSPECT', '华安：落到 TRAP_SUSPECT');
}
{
  const f = {
    industryName: '保险',
    pe: 9.5, pb: 0.9, dividendYield: 1.2, pePercentile: 10, pbPercentile: 12,
    roeTtm: 6, valuationHistory: valHistory(300, 30, 2.2, 9.5, 0.9),
    incomeStatement: isH, balanceSheet: HUANG_BS,
  };
  const r = evaluateValueTrap({ quote: { fundamentals: f }, comparison: { industryAvg: { pe: 20, pb: 2 } } });
  const keys = r.evidence.map(e => e.key);
  ok(!keys.includes('securities_leverage') && !keys.includes('short_debt_ratio'), '保险股不走券商判据（作用域隔离）');
  ok(!r.deductions.some(d => /SECURITIES_LEVERAGE|SHORT_DEBT_RATIO/.test(d.key)), '保险股不产生券商类扣分');
}

section('===== §8-E 数据源接线：券商融资科目必须真取 =====');
ok(/sellRepo:\s*bn\(b\.SELL_REPO_FINASSET\)/.test(stockDataSrc), '资产负债表取 SELL_REPO_FINASSET（卖出回购）');
ok(/shortFinPayable:\s*bn\(b\.SHORT_FIN_PAYABLE\)/.test(stockDataSrc), '资产负债表取 SHORT_FIN_PAYABLE（应付短期融资款）');
ok(/borrowFund:\s*bn\(b\.BORROW_FUND\)/.test(stockDataSrc), '资产负债表取 BORROW_FUND（拆入资金）');



// ═══════════════ §9 任务卡 #064-C：公告驱动判据（减持 / 质押） ═══════════════
section('===== §9-A 减持公告分类：预披露/进展/结果必须分开 =====');
ok(isReductionAnn({ title: '华安证券:股东减持股份计划公告', columnName: '股东/实际控制人股份减持' }), '计划公告 → 属于减持类');
ok(isReductionAnn({ title: '巨人网络:关于控股股东的一致行动人减持股份预披露公告', columnName: '股东/实际控制人股份减持' }), '「减持股份预披露」→ 属于减持类（旧正则漏这个词，实测 002558 被漏）');
ok(!isReductionAnn({ title: '某公司:关于股东增持股份的预披露公告', columnName: '' }), '「增持预披露」→ 不属于减持类（含增持且不含减持）');
ok(annKind({ title: '某公司:股东减持股份计划公告' }) === 'plan', '计划 → plan');
ok(annKind({ title: '某公司:关于股东减持进展的公告' }) === 'progress', '进展 → progress');
ok(annKind({ title: '华安证券:股东减持计划时间届满暨未减持股份的结果公告' }) === 'result', '届满暨未减持 → result');
ok(annKind({ title: '格力电器:关于大股东减持计划期限届满暨减持结果的公告' }) === 'result', '期限届满暨减持结果 → result');

section('===== §9-B 正文解析：真实措辞对账 =====');
// 华安（表格版）
const HUA_PLAN_TEXT = '减持计划的主要内容 为满足自身发展资金需求，安徽出版集团本次拟通过集中竞价及大宗交易方式减持公司股份不超过 50,000,000 股 一、减持主体的基本情况 股东名称 安徽出版集团有限责任公司 计划减持数量 不超过：50000000 股 计划减持比例 不超过：0.9952% 减持期间 2026 年 7 月 21 日～2026 年 10 月 21 日';
ok(parsePlanRatio(HUA_PLAN_TEXT) === 0.9952, '华安 计划减持比例 = 0.9952%（表格「计划减持比例 不超过：X%」）');
ok(parsePlanShares(HUA_PLAN_TEXT) === 50000000, '华安 计划减持数量 = 5000 万股');
ok(parseShareholder(HUA_PLAN_TEXT, '华安证券') === '安徽出版集团有限责任公司', '华安 股东 = 安徽出版集团有限责任公司');
{
  const p = parsePeriod(HUA_PLAN_TEXT);
  ok(p && p.start === '2026-07-21' && p.end === '2026-10-21', '华安 减持期间 = 2026-07-21~2026-10-21');
}
// 巨人网络（叙述版，比例藏在「占公司总股本」里，前面还有持股比例干扰）
const JU_TEXT = '腾澎投资持有公司股份 195,574,676 股，占公司总股本的 10.29%。腾澎投资计划减持公司股份不超过 56,806,974 股，占其持有公司股份的 29.05%，占公司总股本的 2.99%。';
ok(parsePlanRatio(JU_TEXT) === 2.99, '巨人网络 计划比例 = 2.99%（不得取前面 10.29% 持股比例、也不得取 29.05% 占其持股）');
ok(parseShareholder('1. 股东名称：上海腾澎投资合伙企业（有限合伙）。2. 持股情况', '巨人网络') === '上海腾澎投资合伙企业（有限合伙）', '巨人网络 股东 = 上海腾澎（冒号版标签）');
ok(parseShareholder('系巨人网络集团股份有限公司（以下简称“公司”）第二大股东', '巨人网络') === null, '把发行人自己误抓成股东时必须被剔除');
ok(parseShareholder('股东珠海明骏投资合伙企业（有限合伙）保证向本公司提供的信息内容真实', '格力电器') === '珠海明骏投资合伙企业（有限合伙）', '「股东XXX保证向本公司提供」句式可解析');
// 已减持：结果公告先复述计划上限，不能取错
const JU_RESULT_TEXT = '腾澎投资计划减持公司股份不超过 56,806,974 股，占公司总股本的 2.99%。腾澎投资于 2026 年 7 月 16 日—2026 年 8 月 7 日通过集中竞价方式合计减持公司股份 1,893.5561 万股，占公司总股本比例 0.9963%。';
ok(parseSoldRatio(JU_RESULT_TEXT) === 0.9963, '已减比例 = 0.9963%（不得取计划上限 2.99%：含「不超过/计划」的句子必须排除）');

section('===== §9-C 减持状态机：届满未减持绝不扣分 =====');
{
  const anns = [
    { title: '华安证券:股东减持股份计划公告', date: '2026-06-30', art_code: 'A1', columnName: '股东/实际控制人股份减持' },
    { title: '华安证券:股东减持计划时间届满暨未减持股份的结果公告', date: '2026-10-22', art_code: 'A2', columnName: '股东/实际控制人股份减持' },
  ];
  const r = resolveReduction(anns, { A1: HUA_PLAN_TEXT, A2: '截至本公告披露日，本次减持计划期限已届满，安徽出版集团未减持公司股份。' });
  ok(r.status === 'planned_expired_unsold', '华安真实场景 → planned_expired_unsold（届满未减持）');
  ok(r.planRatio === 0.9952 && r.shareholder === '安徽出版集团有限责任公司', '证据链保留计划比例与股东名，供人工复核');
}
{
  const anns = [{ title: 'X:股东减持股份计划公告', date: '2026-11-20', art_code: 'B1' }];
  const r = resolveReduction(anns, { B1: '股东名称 某某集团有限公司 计划减持比例 不超过：2% 减持期间 2026 年 12 月 1 日～2027 年 3 月 1 日' });
  ok(r.status === 'planned_active', '计划在执行期内 → planned_active（现存减持压力）');
}
{
  const anns = [{ title: 'X:股东减持计划期限届满暨减持结果的公告', date: '2026-06-22', art_code: 'C1' }];
  const r = resolveReduction(anns, { C1: JU_RESULT_TEXT });
  ok(r.status === 'executed' && r.soldRatio === 0.9963, '已实际减持 → executed 且带已减比例');
}
ok(resolveReduction([], {}).status === 'none', '无减持类公告 → none');

section('===== §9-D 引擎接线：减持/质押判据只进扣分、权重 1 =====');
const HR_SOLD = { ok: true, reduction: { status: 'planned_expired_unsold', shareholder: '安徽出版集团有限责任公司', planRatio: 0.9952, soldRatio: null, planDate: '2026-06-30', resultDate: '2026-10-22', period: { start: '2026-07-21', end: '2026-10-21' } }, pledge: { ok: true, ratio: 0, tradeDate: '2021-01-29', stale: true, note: '视为当前无质押' } };
const HR_ACTIVE = { ok: true, reduction: { status: 'planned_active', shareholder: '某某集团', planRatio: 2, soldRatio: null, planDate: '2026-11-20', period: { start: '2026-12-01', end: '2027-03-01' } }, pledge: { ok: true, ratio: 12, tradeDate: '2026-11-27', stale: false, note: '12%' } };
function lowValFixture(holdingRisk) {
  const f = { industryName: '证券', pe: 9.5, pb: 0.9, dividendYield: 1.2, pePercentile: 10, pbPercentile: 12, roeTtm: 6, valuationHistory: valHistory(300, 30, 2.2, 9.5, 0.9) };
  return evaluateValueTrap({ quote: { fundamentals: f }, comparison: { industryAvg: { pe: 20, pb: 2 } }, holdingRisk });
}
{
  const r = lowValFixture(HR_SOLD);
  const ev = r.evidence.find(e => e.key === 'management_selling');
  ok(!!ev && ev.passed === true, '届满未减持 → evidence passed=true（不扣分）');
  ok(!r.deductions.some(d => d.key === 'MANAGEMENT_SELLING'), '届满未减持 → 不产生减持扣分项');
  ok(/安徽出版集团有限责任公司于2026-06-30发布减持计划，拟减持不超过0.9952%/.test(ev.note), '证据文案精确到「股东+日期+拟减持不超过X%」');
  const pv = r.evidence.find(e => e.key === 'pledge_ratio');
  ok(!!pv && pv.passed === true && pv.value.stale === true, '过旧质押记录 → 按当前 0% 处理、passed=true');
}
{
  const r = lowValFixture(HR_ACTIVE);
  const sell = r.deductions.find(d => d.key === 'MANAGEMENT_SELLING');
  const pled = r.deductions.find(d => d.key === 'PLEDGE_HIGH');
  ok(!!sell && sell.weight === 1, '计划期内减持 → MANAGEMENT_SELLING 扣分（权重 1）');
  ok(!!pled && pled.weight === 1, '质押 12% > 10% → PLEDGE_HIGH 扣分（权重 1）');
  ok(!r.hardVetoes.some(v => /SELLING|PLEDGE/.test(v.key)), '减持/质押绝不进硬否决（不改 TRAP_HIGH 语义）');
}
{
  const r = lowValFixture(null);
  const keys = r.unavailable.map(u => u.key);
  ok(keys.includes('management_selling') && keys.includes('pledge_ratio'), '无 holdingRisk → 如实落 unavailable（不臆判）');
}
{
  const r = lowValFixture({ ok: false, error: '覆盖率 80% < 95%' });
  const u = r.unavailable.find(x => x.key === 'management_selling');
  ok(!!u && /覆盖率/.test(u.why), '覆盖率不达标 → 退回 uncovered 并写明原因');
}

section('===== §9-E 覆盖率纪律与接线 =====');
ok(COVERAGE_MIN === 0.95, '覆盖率门槛常量 = 95%（用户裁决）');
ok(PLEDGE_FRESH_DAYS === 45, '质押新鲜度窗口 = 45 天（过期即视为当前无质押）');
const annSrc = read('lib/announcementEvents.js');
ok(/coverage < COVERAGE_MIN/.test(annSrc), '覆盖率低于门槛时 buildHoldingRisk 拒绝出结论');
ok(/RPT_CSDC_LIST/.test(annSrc), '质押走中登 RPT_CSDC_LIST（最新快照，非历史事件流）');
ok(/stale \? 0 : latestRatio/.test(annSrc), '质押记录过旧 → 比例按 0，不沿用历史值');
const serverSrc = read('server.js');
ok(/buildHoldingRisk/.test(serverSrc) && /holdingRisk/.test(serverSrc), 'server.js 取数后作为 holdingRisk 传入引擎');
// 反证：lowValuation 是布尔值。曾误写 probe.lowValuation.passed（恒 undefined）→ 取数永不触发，
// 而断言只查源码形状反而把这个 bug 一起「锁」通过。改为同时锁「必须用布尔比较」+「禁止 .passed」。
ok(/probe\.lowValuation === true/.test(serverSrc), '两段式：用布尔比较判断是否通过低估值门禁');
ok(!/lowValuation\.passed/.test(serverSrc), '禁止写 lowValuation.passed（该字段不存在，恒 undefined，会静默跳过取数）');

console.log(`\n${'='.repeat(60)}\n结果：${pass} 通过 / ${fail} 失败\n${'='.repeat(60)}`);
process.exit(fail ? 1 : 0);
