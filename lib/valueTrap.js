'use strict';
/**
 * lib/valueTrap.js — 任务卡 #064「低估值陷阱」确定性规则引擎
 * ---------------------------------------------------------------------------
 * 唯一判定出口：Step 1 低估值门禁 → Step 2 陷阱排雷。
 * 铁律：
 *   1. 两个门禁串联，低估值未通过直接 NOT_APPLICABLE，不跑陷阱、不给警告；
 *   2. 周期股豁免通用 2/3 组合，走 PB<1.2 && ROE_TTM<5% 独立路径；
 *   3. 取不到的指标一律进 unavailable，不参与判定、不用 0 兜底、不调 LLM 猜测；
 *   4. 净现比坚持 3–5 年合计；窗口不足按裁决降级为 2 条扣分项 + data_gap_warning；
 *   5. 单季毛利率用累计报表差分反推，不用 TTM；
 *   6. 纯函数、零网络、零写盘、零副作用，可被守卫测试直接 require。
 *
 * 20261129e 修复（用户质疑「激活标签的个股为什么这么多数据缺失」）：
 *   · 现金流取数拆两次请求绕过接口 5 行上限 → 年报从 2 期恢复到 4 期，净现比回硬否决；
 *   · 新增资产负债表判据（应收/存货、短借vs现金、在建工程/固定资产、CAPEX 连续萎缩）；
 *   · unavailable 分级 blocking / uncovered / industry_na，用户提示只列「影响本次判定」的项；
 *   · 定性项（结构性衰退/技术替代）移出 unavailable，改 not_judged，不再冒充「数据缺失」。
 *
 * 输出契约：{ status, lowValuation, trapLevel, hardVetoes, deductions, unavailable,
 *            data_gap_warnings, evidence, windowNote, reversalNotes, not_judged, version }
 */

const VALUE_TRAP_BEGIN = 'VALUE_TRAP_BEGIN';
const VALUE_TRAP_END = 'VALUE_TRAP_END';
const VALUE_TRAP_VERSION = '20261129j';

// 周期股行业关键词（用户裁决 5：含半导体/芯片/集成电路）
const CYCLICAL_KEYWORDS = [
  '半导体', '芯片', '集成电路', '钢铁', '煤炭', '有色', '化工',
  '石油', '建材', '汽车', '地产', '航运'
];
// PEG 有效期限（天）：超过则视为过期口径，不作当前估值信号（圣湘生物实测取数日 2020-12-31，距今 2160 天）
const PEG_MAX_AGE_DAYS = 400;
// 金融企业：无「销售商品收到现金」「存货」「利息保障」等科目，判据按行业不适用处理
const FINANCIAL_RE = /银行|保险|证券|券商|信托|多元金融|期货|基金/;
// 公用事业：资产负债率判据豁免（用户裁决：非金融/公用事业）
const UTILITY_RE = /电力|燃气|水务|公用事业|环保|热力/;

// ── [任务卡 #064-A] 资本回报判据常量（用户 2026-11-29 21:0x 裁决） ──────────────────────
// ① WACC 不自算（自算会引入 beta 窗口 / ERP 取值 / 资本结构权重三处不透明假设，且同股在不同
//    系统算出的值经常矛盾），改为固定税后基准 6%，作为「宏观基准锚」保证判定确定性。
// ② 必须与税后口径比较：ROIC = NOPAT ÷ 投入资本。若用税前 ROCE 比税后 WACC，属口径错配，
//    会把临界股（实测华安证券 税前 6.27% vs 税后 6%）漏判。两种自洽口径结论一致，错配才漏判。
// ③ 实际税率限定在 [0, 40%]，超出视为报表异常，改用法定 25% 并在 evidence 标注。
const WACC_FIXED = 6.0;
const STATUTORY_TAX_RATE = 0.25;
const EFFECTIVE_TAX_MAX = 0.4;
// ROCE 判据权重：用户裁决「设为扣分项（1 条即计入，或按高权重折算）」。
// 取 2 与「净现比降级按 2 条计」同一处理逻辑 —— 资本回报低于资本成本是「价值毁灭」的直接定义，
// 单条权重 1 不足以让临界股进入 TRAP_SUSPECT，会与判定意图背离。
const ROCE_DEDUCTION_WEIGHT = 2;

// ── [任务卡 #064-B] 券商专用判据常量（用户 2026-11-29 指令：杠杆率 + 短债占比） ────────────
// 作用域严格限定「证券/券商」，不含保险/银行：保险公司权益乘数天然 8–12 倍（保费负债驱动），
// 用券商阈值套保险会造成系统性误判，故单独用 SECURITIES_RE 收口，不塞进 FINANCIAL_RE。
const SECURITIES_RE = /证券|券商/;
// 权益乘数（总资产 ÷ 净资产）：券商行业常态 4–5.5 倍，头部更高。取 5 作为「偏高」筛线。
const EQUITY_MULTIPLIER_MAX = 5;
// 短债占比（1 年内到期的有息负债 ÷ 有息负债合计）：券商以卖出回购为主要融资工具，
// 行业常态 40–60%。取 50% 是「偏高」筛线（不是异常报警线），意味着过半债务需在一年内滚续。
const SHORT_DEBT_RATIO_MAX = 50;
// 两条券商判据均为单条权重 1：单独一条不足以定性「疑似陷阱」，需与 ROCE 或另一条叠加才触发。
const SECURITIES_DEDUCTION_WEIGHT = 1;

// ── [任务卡 #064-C] 公告驱动判据常量（减持 / 质押） ──────────────────────────
// 质押比例阈值沿用原卡口径 10%（用户裁决「质押>10%」）
const PLEDGE_RATIO_MAX = 10;
// 减持与质押各权重 1：均为「治理/流动性」层面的风险信号，单独一条不足以定性疑似陷阱
const SELLING_DEDUCTION_WEIGHT = 1;

/** 严格数值化：非有限数一律 null，禁止 0 兜底 */
function num(v) {
  if (v === null || v === undefined || v === '' || v === '--') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function round(v, d) {
  const p = Math.pow(10, d == null ? 4 : d);
  return Math.round(v * p) / p;
}
function dateOf(v) {
  const s = String(v || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function item(key, label, value, threshold, source, reportDate, extra) {
  return Object.assign({ key, label, value, threshold, source, reportDate: reportDate || null }, extra || {});
}

/** 报告期年化系数：一季报 ×4 / 半年报 ×2 / 三季报 ×4/3 / 年报 ×1。无法解析返回 null（不猜）。 */
function annualizeFactor(reportDate) {
  const d = dateOf(reportDate);
  if (!d) return null;
  const m = Number(d.slice(5, 7));
  if (!Number.isFinite(m) || m < 1 || m > 12) return null;
  return round(12 / m, 4);
}

/**
 * [任务卡 #064-A] 资本回报计算 —— 纯函数、零 I/O、可被守卫直接 require。
 *
 * 口径（用户 2026-11-29 21:0x 裁决）：
 *  · 分子：EBIT = 利润总额 + 利息费用
 *      - 通用股：利息费用取「财务费用中的利息费用 FE_INTEREST_EXPENSE」
 *      - 金融股：利息支出取「营业支出中的利息支出 INTEREST_EXPENSE」，并**剥离公允价值变动收益**
 *        （券商自营浮盈浮亏反映市场波动而非资本效率；剥离后浮盈降 EBIT、浮亏升 EBIT，起平滑作用）
 *  · 分母：投入资本 = 股东权益 + 有息负债，其中权益 = 总资产 − 总负债
 *      - 金融股用此口径可天然剔除「代理买卖证券款」等客户资金（与总负债对冲），
 *        若直接用总资产作分母，券商 ROCE 会被客户资金稀释成假精度
 *  · 比较：ROIC(税后 NOPAT) 与 WACC 6%（税后）比；同时输出税前 ROCE 与折算税前 WACC 供参考
 *  · 年化：按报告期月份折算，否则三季报的 9 个月利润与年度 WACC 不可比
 *
 * 纪律：任一关键输入缺失 → 返回 { ok:false, reason }，**绝不改用归母净利润替代分子**
 *       （那样得到的是 ROE 变体，判据语义完全改变，属偷换口径）。
 *
 * @returns {{ok:true, ...明细}|{ok:false, reason:string}} 百分数字段单位为「百分数」（4.75 表示 4.75%）
 */
function computeCapitalReturn(incomeStatement, balanceSheet, isFinancial, isSecurities) {
  const fail = (reason) => ({ ok: false, reason });
  if (!incomeStatement) return fail('利润表未取到（lrbAjaxNew 返回空），ROIC 不可计算');
  const totalProfit = num(incomeStatement.totalProfit);
  if (totalProfit === null) return fail('利润表利润总额（TOTAL_PROFIT）为空，ROIC 不可计算（不采用归母净利替代分子）');
  if (!balanceSheet) return fail('资产负债表未取到，投入资本不可计算');
  const totalAssets = num(balanceSheet.totalAssets);
  const totalLiabilities = num(balanceSheet.totalLiabilities);
  if (totalAssets === null || totalLiabilities === null) {
    return fail('资产负债表总资产或总负债为空，投入资本不可计算');
  }
  const equity = totalAssets - totalLiabilities;
  // 资产负债表科目「无该项」语义为 0，非缺数据；整表未取到已在上方排除
  const shortLoan = num(balanceSheet.shortLoan) || 0;
  const longLoan = num(balanceSheet.longLoan) || 0;
  const bondPayable = num(balanceSheet.bondPayable) || 0;
  // [任务卡 #064-B 口径修复] 券商有息负债必须含「卖出回购 + 应付短期融资款 + 拆入资金」。
  // 原实现只认 shortLoan/longLoan/bondPayable，而券商 SHORT_LOAN/LONG_LOAN 普遍 null，
  // 导致这三项被漏掉 → 分母系统性偏小 → ROIC 虚高（实测 600909 由 3.10% 虚高到 4.75%、+53%）。
  // 非金融股不走该分支，保证其他个股数值零变化（隔离修改）。
  const sellRepo = isSecurities ? (num(balanceSheet.sellRepo) || 0) : 0;
  const shortFinPayable = isSecurities ? (num(balanceSheet.shortFinPayable) || 0) : 0;
  const borrowFund = isSecurities ? (num(balanceSheet.borrowFund) || 0) : 0;
  const interestBearingDebt = shortLoan + longLoan + bondPayable + sellRepo + shortFinPayable + borrowFund;
  const investedCapital = equity + interestBearingDebt;
  if (!(investedCapital > 0)) return fail(`投入资本非正（${investedCapital}），比值无意义`);

  const annualize = annualizeFactor(incomeStatement.reportDate);
  if (annualize === null) return fail('报告期无法解析，不能年化，拒绝输出不可比数值');

  // 利息费用加回：对应项为空时按 0 处理（该项未单列时 EBIT≈利润总额），并在明细里留痕
  const interestRaw = isFinancial
    ? num(incomeStatement.interestExpense)
    : num(incomeStatement.feInterestExpense);
  const ebit = totalProfit + (interestRaw === null ? 0 : interestRaw);

  // 金融股剥离公允价值变动收益
  let fairValueChange = null;
  let ebitAfterFvAdjust = ebit;
  let fvAdjusted = false;
  if (isFinancial) {
    fairValueChange = num(incomeStatement.fairValueChange);
    if (fairValueChange !== null) {
      ebitAfterFvAdjust = ebit - fairValueChange;
      fvAdjusted = true;
    }
  }

  // 实际税率：限定 [0, 40%]，超出视为报表异常（如亏损年份），改用法定 25% 并标注
  const incomeTax = num(incomeStatement.incomeTax);
  let effectiveTaxRate = null;
  let taxFallback = false;
  if (incomeTax !== null && totalProfit > 0) {
    const r = incomeTax / totalProfit;
    if (r >= 0 && r <= EFFECTIVE_TAX_MAX) effectiveTaxRate = r;
  }
  if (effectiveTaxRate === null) {
    effectiveTaxRate = STATUTORY_TAX_RATE;
    taxFallback = true;
  }

  const nopat = ebitAfterFvAdjust * (1 - effectiveTaxRate);
  const roicAfterTax = round((nopat / investedCapital) * annualize * 100, 2);      // 税后，与 WACC 6% 同口径
  const rocePretax = round((ebitAfterFvAdjust / investedCapital) * annualize * 100, 2); // 税前，供交叉核对
  const pretaxWaccEquivalent = round(WACC_FIXED / (1 - effectiveTaxRate), 2);     // 6% 税后折税前

  return {
    ok: true,
    reportDate: dateOf(incomeStatement.reportDate),
    annualize,
    totalProfit,
    incomeTax,
    interestAddedBack: interestRaw,
    ebit: round(ebit, 2),
    fairValueChange,
    fvAdjusted,
    ebitAfterFvAdjust: round(ebitAfterFvAdjust, 2),
    effectiveTaxRate: round(effectiveTaxRate * 100, 2), // 百分数
    taxFallback,
    nopat: round(nopat, 2),
    equity: round(equity, 2),
    interestBearingDebt: round(interestBearingDebt, 2),
    debtBreakdown: {
      shortLoan: round(shortLoan, 2),
      longLoan: round(longLoan, 2),
      bondPayable: round(bondPayable, 2),
      sellRepo: round(sellRepo, 2),
      shortFinPayable: round(shortFinPayable, 2),
      borrowFund: round(borrowFund, 2),
    },
    investedCapital: round(investedCapital, 2),
    roicAfterTax,
    rocePretax,
    waccFixed: WACC_FIXED,
    pretaxWaccEquivalent,
    isFinancial: !!isFinancial,
    isSecurities: !!isSecurities,
  };
}

/**
 * [任务卡 #064-B] 券商专用风险口径：杠杆率 + 短债占比。
 * 只对「证券/券商」生效——保险公司权益乘数天然 8–12 倍，套用券商阈值必然误判。
 * 全部字段来自资产负债表同一期快照，不跨期拼接；任一分母缺失/非正即拒绝，绝不估算。
 */
function computeSecuritiesRisk(balanceSheet) {
  const fail = (reason) => ({ ok: false, reason });
  if (!balanceSheet) return fail('资产负债表未取到');
  const totalAssets = num(balanceSheet.totalAssets);
  const totalLiabilities = num(balanceSheet.totalLiabilities);
  if (totalAssets === null || totalLiabilities === null) return fail('总资产或总负债为空');
  const equity = totalAssets - totalLiabilities;
  if (!(equity > 0)) return fail(`净资产非正（${round(equity, 2)}），权益乘数无意义`);

  const shortLoan = num(balanceSheet.shortLoan) || 0;
  const shortFinPayable = num(balanceSheet.shortFinPayable) || 0;
  const borrowFund = num(balanceSheet.borrowFund) || 0;
  const sellRepo = num(balanceSheet.sellRepo) || 0;
  const bondPayable = num(balanceSheet.bondPayable) || 0;
  const longLoan = num(balanceSheet.longLoan) || 0;
  const shortDebt = shortLoan + shortFinPayable + borrowFund + sellRepo;
  const totalDebt = shortDebt + bondPayable + longLoan;

  const equityMultiplier = round(totalAssets / equity, 2);
  // 无有息负债时短债占比无意义（分母为 0），返回 null 而不是 0 或 100
  const shortDebtRatio = totalDebt > 0 ? round(shortDebt / totalDebt * 100, 2) : null;

  return {
    ok: true,
    reportDate: dateOf(balanceSheet.reportDate),
    totalAssets: round(totalAssets, 2),
    equity: round(equity, 2),
    equityMultiplier,
    shortDebt: round(shortDebt, 2),
    totalDebt: round(totalDebt, 2),
    shortDebtRatio,
  };
}
/** 缺失项：severity = blocking（影响本次判定）/ uncovered（扩展未接入）/ industry_na（行业不适用） */
function gap(key, what, why, severity) {
  return { key, what, why, severity: severity || 'blocking' };
}

/** 当前值在历史序列中的百分位（0–100）；样本过少返回 null 而不是猜 */
function percentileRank(series, current) {
  const cur = num(current);
  if (!Array.isArray(series) || cur === null) return null;
  const vals = series.map(num).filter(v => v !== null && v > 0);
  if (vals.length < 60) return null;
  let le = 0;
  for (const v of vals) if (v <= cur) le++;
  return round(le / vals.length * 100, 1);
}

/** 估值历史窗口说明：真实年数 + 受限降级标注 */
function valuationWindow(history) {
  const rows = Array.isArray(history) ? history.filter(x => x && dateOf(x.date)) : [];
  if (rows.length < 2) {
    return { years: 0, count: rows.length, note: '估值历史不足 2 个交易日，历史分位不可得' };
  }
  const sorted = rows.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const first = dateOf(sorted[0].date);
  const last = dateOf(sorted[sorted.length - 1].date);
  const days = (Date.parse(last) - Date.parse(first)) / 86400000;
  const years = Math.floor(days / 365.25 * 10) / 10;
  const limited = years < 4.5;
  return {
    years, count: rows.length, first, last,
    note: `估值分位窗口：近 ${years} 年（${rows.length} 交易日，${first} ~ ${last}）`
      + (limited ? `；窗口受限（${years} 年），参考性下降` : '')
  };
}

/** Step 1：低估值门禁 —— 周期股独立路径 / 通用股 2-of-3 且纵向或横向至少一类 */
function lowValuationGate(f, comparison, valuationHistory, win) {
  const gate = {
    low: false, isCyclical: false, hits: [], unavailable: [], evidence: [],
    detail: '', pePct: null, pbPct: null
  };
  const industry = String(f.industryName || '');
  gate.isCyclical = CYCLICAL_KEYWORDS.some(k => industry.includes(k));
  const pe = num(f.pe);
  const pb = num(f.pb);
  const roeTtm = num(f.roeTtm);
  const divYield = num(f.dividendYield);
  const peg = num(f.peg);
  const avg = (comparison && comparison.industryAvg) || {};

  // ── 周期股：豁免通用组合，强制 PB + ROE_TTM 底部区域 ──
  if (gate.isCyclical) {
    const miss = [];
    if (pb === null) miss.push('PB');
    if (roeTtm === null) miss.push('ROE(TTM)');
    if (miss.length) {
      gate.detail = `周期股门禁数据不足（缺 ${miss.join('、')}），按不可得处理`;
      gate.unavailable.push(gap('cyclical_gate', miss.join('、'), '东财估值/主要指标接口未返回该字段，周期股门禁无法判定', 'blocking'));
      return gate;
    }
    gate.hits.push('周期底部 PB+ROE');
    gate.evidence.push(item('cyclical_pb', '周期股 PB', pb, '<1.2', '东财估值分析', null, { passed: pb < 1.2 }));
    gate.evidence.push(item('cyclical_roe', '周期股 ROE(TTM)', round(roeTtm, 4), '<5%', '东财主要指标 TTM', f.reportDate || null, { passed: roeTtm < 5 }));
    gate.low = pb < 1.2 && roeTtm < 5;
    gate.detail = `周期股路径（行业「${industry}」）：PB=${round(pb, 4)} ${pb < 1.2 ? '<' : '≥'}1.2，ROE(TTM)=${round(roeTtm, 4)}% ${roeTtm < 5 ? '<' : '≥'}5%`;
    return gate;
  }

  // ── 通用股：纵向 / 横向 / 绝对 三类 ──
  if (win.years >= 1 && pe !== null) gate.pePct = percentileRank((valuationHistory || []).map(x => x.pe), pe);
  if (win.years >= 1 && pb !== null) gate.pbPct = percentileRank((valuationHistory || []).map(x => x.pb), pb);
  const vertical = (gate.pePct !== null && gate.pePct <= 20) || (gate.pbPct !== null && gate.pbPct <= 20);
  if (gate.pePct !== null) {
    gate.evidence.push(item('pe_percentile', 'PE 历史分位', gate.pePct, '≤20%', '东财估值分析历史序列', win.last, { passed: gate.pePct <= 20, windowNote: win.note }));
  }
  if (gate.pbPct !== null) {
    gate.evidence.push(item('pb_percentile', 'PB 历史分位', gate.pbPct, '≤20%', '东财估值分析历史序列', win.last, { passed: gate.pbPct <= 20, windowNote: win.note }));
  }
  if (gate.pePct === null && gate.pbPct === null) {
    gate.unavailable.push(gap('valuation_percentile', 'PE/PB 历史分位', `估值历史只有 ${win.count} 个交易日（${win.years} 年），不足以计算可靠分位`, 'blocking'));
  }
  if (vertical) gate.hits.push('纵向历史分位');

  // 横向：个股 PE/PB < 所属行业均值 × 70%
  const avgPe = num(avg.pe);
  const avgPb = num(avg.pb);
  const horizontalPe = pe !== null && avgPe !== null && avgPe > 0 && pe < avgPe * 0.7;
  const horizontalPb = pb !== null && avgPb !== null && avgPb > 0 && pb < avgPb * 0.7;
  if (horizontalPe || horizontalPb) gate.hits.push('横向行业对比');
  if (avgPe !== null && avgPb !== null) {
    gate.evidence.push(item('industry_compare', '行业估值对比', {
      pe, pb, industryAvgPe: avgPe, industryAvgPb: avgPb,
      peRatio: pe !== null && avgPe > 0 ? round(pe / avgPe, 4) : null,
      pbRatio: pb !== null && avgPb > 0 ? round(pb / avgPb, 4) : null
    }, 'PE/PB < 行业均值×70%', '东财行业估值（comparison.industryAvg）', null,
      { passed: horizontalPe || horizontalPb, industry: industry || null }));
  } else {
    gate.unavailable.push(gap('industry_compare', '行业均值 PE/PB', 'comparison.industryAvg 未提供有效数值，横向维度不可判定', 'blocking'));
  }

  // 绝对：PE<10 / PB<1 / 股息率>4% / PEG<1（周期股禁用 PEG）
  // PEG 有效性两道校验（不满足则不纳入）：① 取数日距今 ≤400 天；② 净利同比 >0（负增长时 PEG 数学失真）
  const profitYoy = num(f.profitYoy);
  const pegDate = dateOf(f.pegDate);
  const pegAgeDays = pegDate ? Math.round((Date.now() - Date.parse(pegDate)) / 86400000) : null;
  const pegFresh = pegAgeDays !== null && pegAgeDays <= PEG_MAX_AGE_DAYS;
  const pegGrowthPositive = profitYoy !== null && profitYoy > 0;
  const pegValid = peg !== null && peg > 0 && peg < 1 && pegFresh && pegGrowthPositive;
  const absolutes = [];
  if (pe !== null && pe < 10) absolutes.push(`PE=${round(pe, 4)}<10`);
  if (pb !== null && pb < 1) absolutes.push(`PB=${round(pb, 4)}<1`);
  if (divYield !== null && divYield > 4) absolutes.push(`股息率=${round(divYield, 4)}%>4%`);
  if (pegValid) absolutes.push(`PEG=${round(peg, 4)}<1`);
  if (absolutes.length) gate.hits.push('绝对估值阈值');
  gate.evidence.push(item('absolute_valuation', '绝对估值阈值命中', absolutes, '任一', '行情/东财估值/股息/PEG', null,
    {
      passed: absolutes.length > 0,
      peg: peg !== null ? round(peg, 4) : null,
      pegDate: pegDate,
      pegAgeDays,
      pegValid,
      pegRejectReason: peg === null ? '无 PEG 数据'
        : !pegFresh ? `PEG 取数日 ${pegDate || '缺失'}（距今 ${pegAgeDays == null ? '未知' : pegAgeDays + ' 天'}），超过 ${PEG_MAX_AGE_DAYS} 天不采用`
          : !pegGrowthPositive ? `净利同比 ${profitYoy === null ? '缺失' : round(profitYoy, 2) + '%'}，非正增长时 PEG 失真不采用`
            : null
    }));

  const hasCross = vertical || horizontalPe || horizontalPb;
  gate.low = gate.hits.length >= 2 && hasCross;
  gate.detail = `通用股路径：命中 ${gate.hits.length} 类（${gate.hits.join('、') || '无'}）`
    + `；${hasCross ? '纵向/横向至少 1 类已满足' : '纵向与横向均未命中'}`;
  return gate;
}

/** 从现金流年报 + 主要指标年报配对净现比序列 */
function annualCashQualityPairs(cashflowHistory, zyzbHistory) {
  const cf = Array.isArray(cashflowHistory) ? cashflowHistory : [];
  const zs = Array.isArray(zyzbHistory) ? zyzbHistory : [];
  const cfByDate = new Map(cf.filter(x => x && dateOf(x.reportDate)).map(x => [dateOf(x.reportDate), x]));
  const zByDate = new Map(zs.filter(x => x && dateOf(x.REPORT_DATE)).map(x => [dateOf(x.REPORT_DATE), x]));
  const dates = [...new Set([...cfByDate.keys(), ...zByDate.keys()])]
    .filter(d => d.endsWith('-12-31')).sort();
  const pairs = [];
  for (const d of dates) {
    const c = cfByDate.get(d);
    const z = zByDate.get(d);
    if (!c || !z) continue;
    const ocf = num(c.operatingCashFlow);
    const np = num(z.PARENTNETPROFIT);
    if (ocf === null || np === null || np <= 0) continue;
    pairs.push({ date: d, ocf, netProfit: np, ratio: round(ocf / np, 4) });
  }
  return pairs;
}

/** 单季毛利率 = (本期累计毛利 − 上期累计毛利) / (本期累计营收 − 上期累计营收) */
function singleQuarterGrossMargins(zyzbHistory) {
  const zs = (Array.isArray(zyzbHistory) ? zyzbHistory : [])
    .filter(x => x && dateOf(x.REPORT_DATE))
    .slice().sort((a, b) => String(a.REPORT_DATE).localeCompare(String(b.REPORT_DATE)));
  const pts = [];
  for (let i = 0; i < zs.length; i++) {
    const d = dateOf(zs[i].REPORT_DATE);
    const mlr = num(zs[i].MLR);
    const rev = num(zs[i].TOTALOPERATEREVE);
    if (mlr === null || rev === null || rev <= 0) continue;
    let gm;
    if (d.endsWith('03-31')) {
      gm = mlr / rev; // 一季报累计即单季
    } else {
      if (i === 0) continue; // 起点无上期累计，禁止用累计值冒充单季
      const pMlr = num(zs[i - 1].MLR);
      const pRev = num(zs[i - 1].TOTALOPERATEREVE);
      if (pMlr === null || pRev === null || rev - pRev <= 0) continue;
      gm = (mlr - pMlr) / (rev - pRev);
    }
    pts.push({ date: d, value: round(gm * 100, 4) });
  }
  return pts;
}

/**
 * Step 2：陷阱排雷。
 * 判据全部基于可得数据；行业无该科目按 industry_na 标注而非记为缺失；
 * 真正影响判定的缺失标 blocking，扩展未接入标 uncovered，定性项进 notJudged。
 */
function trapScreen(f, comparison, goodwill, isCyclical, holdingRisk) {
  const out = {
    hardVetoes: [], deductions: [], unavailable: [], evidence: [],
    dataGapDetail: [], reversalNotes: [], notJudged: []
  };
  const cf = Array.isArray(f.cashflowHistory) ? f.cashflowHistory : [];
  const zs = (Array.isArray(f.zyzbHistory) ? f.zyzbHistory : [])
    .filter(x => x && dateOf(x.REPORT_DATE))
    .slice().sort((a, b) => String(b.REPORT_DATE).localeCompare(String(a.REPORT_DATE)));
  const latest = zs[0] || {};
  const cfLatest = cf[0] || {};
  const repDate = dateOf(latest.REPORT_DATE) || dateOf(cfLatest.reportDate);
  const cfDate = dateOf(cfLatest.reportDate);
  // 净现比优先用「年报专用序列」（zyzbAnnual，近 9 个年报），季报序列只有 2 个年报会误判降级；
  // 其余判据仍用最新季报序列 zs，互不影响。
  const zsAnnual = (Array.isArray(f.zyzbAnnual) && f.zyzbAnnual.length > 0 ? f.zyzbAnnual : zs)
    .filter(x => x && dateOf(x.REPORT_DATE));
  const pairs = annualCashQualityPairs(cf, zsAnnual);
  const industry = String(f.industryName || '');
  const isFinancial = FINANCIAL_RE.test(industry);
  // [任务卡 #064-B] 券商判据作用域：只认「证券/券商」，保险/银行/信托一律不套用券商杠杆阈值
  const isSecurities = SECURITIES_RE.test(industry);
  const isUtility = UTILITY_RE.test(industry);
  const bs = f.balanceSheet || null;
  const bsDate = bs ? dateOf(bs.reportDate) : null;
  const bsv = (k) => (bs ? num(bs[k]) : null);
  const bsYoy = (k) => (bs && bs.yoy ? num(bs.yoy[k]) : null);
  const revenue = num(latest.TOTALOPERATEREVE);
  const revenueYoy = num(latest.TOTALOPERATEREVETZ);

  // ── 硬否决 1：净现比近 3–5 年合计 <0.7；窗口不足才按裁决 4 降级 ──
  if (pairs.length >= 3) {
    const sumOcf = pairs.reduce((a, x) => a + x.ocf, 0);
    const sumNp = pairs.reduce((a, x) => a + x.netProfit, 0);
    const ratio = sumNp > 0 ? round(sumOcf / sumNp, 4) : null;
    if (ratio !== null) {
      out.evidence.push(item('ncfo_multi_year', '净现比（3–5 年合计）', {
        ratio, years: pairs.length, periods: pairs
      }, '<0.7 触发硬否决', '东财现金流表 + 主要指标年报', pairs[pairs.length - 1].date, { passed: ratio >= 0.7 }));
      if (ratio < 0.7) {
        out.hardVetoes.push(item('NCFO_LOW', '净现比 3–5 年合计 <0.7', ratio, '<0.7', '东财现金流表 + 主要指标年报', pairs[pairs.length - 1].date));
      }
    } else {
      out.unavailable.push(gap('ncfo_multi_year', '净现比 3–5 年合计', '年报净利润合计非正数，比值无意义', 'blocking'));
    }
  } else {
    out.deductions.push(item('NCFO_INSUFFICIENT', '净现比多年数据不足（降级）',
      { availableYears: pairs.length, requiredYears: 3, weight: 2 }, '需 3–5 年年报',
      '东财现金流表 + 主要指标年报', pairs.length ? pairs[pairs.length - 1].date : null, { weight: 2 }));
    out.dataGapDetail.push(`净现比仅 ${pairs.length} 期年报，无法作硬否决，已按 2 条扣分项降级处理`);
    out.unavailable.push(gap('ncfo_multi_year', '净现比 3–5 年合计', `接口仅返回 ${pairs.length} 个完整年报（需 3–5 个），不足部分不估算`, 'blocking'));
  }
  const ncfoSingle = num(latest.NCO_NETPROFIT);
  if (ncfoSingle !== null) {
    out.evidence.push(item('ncfo_single', '净现比（最新单期，仅参考）', round(ncfoSingle, 4), '不参与判定', '东财主要指标 NCO_NETPROFIT', repDate, { passed: null }));
  }

  // ── 硬否决 2：扣非净利 ≤0 或 扣非/归母 <0.5（代理口径） ──
  const kcf = num(latest.KCFJCXSYJLR);
  const np = num(latest.PARENTNETPROFIT);
  if (kcf !== null && np !== null && np > 0) {
    const kcfRatio = round(kcf / np, 4);
    out.evidence.push(item('deducted_profit_ratio', '扣非/归母（代理口径）', kcfRatio, '≥0.5', '东财主要指标 KCFJCXSYJLR / PARENTNETPROFIT', repDate, { passed: kcfRatio >= 0.5 && kcf > 0 }));
    if (kcf <= 0 || kcfRatio < 0.5) {
      out.hardVetoes.push(item('NONRECURRING_DEPENDENCY',
        `扣非净利${kcf <= 0 ? '≤0' : '/归母 <0.5'}（一次性收益依赖代理）`,
        { kcf, netProfit: np, ratio: kcfRatio }, '扣非>0 且 扣非/归母≥0.5',
        '东财主要指标（代理口径，非完整一次性收益表）', repDate));
    }
  } else {
    out.unavailable.push(gap('deducted_profit', '扣非归母净利润', '东财主要指标未返回 KCFJCXSYJLR 或 PARENTNETPROFIT，不可判定', 'blocking'));
  }

  // ── 硬否决 3：利息保障 <1.5（本次已补：主要指标有值即判定，无值才记缺失） ──
  const icr = num(latest.INTEREST_COVERAGE_RATIO);
  if (icr !== null) {
    out.evidence.push(item('interest_coverage', '利息保障倍数', round(icr, 4), '<1.5 触发硬否决', '东财主要指标 INTEREST_COVERAGE_RATIO', repDate, { passed: icr >= 1.5 }));
    if (icr < 1.5) {
      out.hardVetoes.push(item('INTEREST_COVERAGE_LOW', '利息保障倍数 <1.5', round(icr, 4), '<1.5', '东财主要指标', repDate));
    }
  } else if (isFinancial) {
    out.evidence.push(item('interest_coverage', '利息保障倍数（金融企业不适用）', '—', '不适用', '东财主要指标', repDate, { passed: null }));
  } else {
    out.unavailable.push(gap('interest_coverage', '利息保障倍数', '东财主要指标 INTEREST_COVERAGE_RATIO 该股多期为空，不可判定', 'uncovered'));
  }

  // ── 硬否决 4：周期顶点假象（仅周期股） ──
  if (isCyclical) {
    const pe = num(f.pe), pb = num(f.pb), roe = num(f.roeTtm);
    if (pe !== null && pb !== null && roe !== null) {
      const peak = roe > 15 && pb > 2 && pe < 15;
      out.evidence.push(item('cyclical_peak', '周期顶部假象检查',
        { roeTtm: round(roe, 4), pb: round(pb, 4), pe: round(pe, 4) }, 'ROE>15 且 PB>2 且 PE<15',
        '东财估值 + 主要指标 TTM', repDate, { passed: !peak }));
      if (peak) out.hardVetoes.push(item('CYCLICAL_PEAK_ILLUSION', '周期顶点假象',
        { roeTtm: round(roe, 4), pb: round(pb, 4), pe: round(pe, 4) }, 'ROE>15 且 PB>2 且 PE<15',
        '东财估值 + 主要指标 TTM', repDate));
    } else {
      out.unavailable.push(gap('cyclical_peak', 'PE/PB/ROE(TTM)', '周期顶点三条件所需字段不全，不可判定', 'blocking'));
    }
  }

  // ── 扩展指标（数据源无同口径）→ uncovered，不参与判定 ──
  out.unavailable.push(gap('net_debt_ebitda', '净债务/EBITDA', '免费接口无 EBITDA 同口径序列；已用「有息负债率」与「货币资金/短期债务」作代理扣分项', 'uncovered'));
  // [任务卡 #064-A] 单期 ROCE 已落地（键 roce_vs_wacc，见上方资本回报接线），此处只保留**多年趋势**缺口。
  // 不再重复申报「无 ROCE 与 WACC 口径数据」——那句话现在不成立了，留着会让缺口清单与实际能力矛盾。
  out.unavailable.push(gap('roce_wacc_trend', 'ROCE 多年趋势（vs WACC）', '已实现最新报告期单期口径（roce_vs_wacc）；3–5 年逐年 EBIT 趋势需多期利润表逐年对齐，本 Sprint 未接入', 'uncovered'));
  // [任务卡 #064-C] 质押与减持已实装（见文件末尾「公告驱动判据」段），此处不再申报缺口。
  // 只有取数失败/覆盖率不达标时才由该段回填 unavailable，避免「明明查了却说没查」。

  // ── 扣分项 1：收现比 <0.9 ──
  const cashFromSales = num(f.cashFromSales != null ? f.cashFromSales : cfLatest.cashFromSales);
  if (isFinancial) {
    out.evidence.push(item('cash_received_ratio', '收现比（金融企业不适用）', '—', '不适用', '东财现金流表', cfDate || repDate, { passed: null }));
  } else if (cashFromSales !== null && revenue !== null && revenue > 0) {
    const ratio = round(cashFromSales / revenue, 4);
    out.evidence.push(item('cash_received_ratio', '收现比', ratio, '≥0.9',
      '东财现金流表 SALES_SERVICES ÷ 主要指标营业总收入', cfDate || repDate,
      { passed: ratio >= 0.9, revenue, cashFromSales }));
    if (ratio < 0.9) {
      out.deductions.push(item('CASH_RECEIVED_LOW', '收现比 <0.9', ratio, '<0.9',
        '东财现金流表 SALES_SERVICES', cfDate || repDate));
    }
  } else {
    out.unavailable.push(gap('cash_received_ratio', '收现比（销售商品收到现金）', 'SALES_SERVICES 或营业收入未返回，不可判定', 'blocking'));
  }

  // ── 扣分项 2：应收/存货占营收 >50% 且增速快于营收（本次已补资产负债表） ──
  const ar = bsv('accountsReceivable');
  const inv = bsv('inventory');
  if (isFinancial) {
    out.evidence.push(item('receivable_inventory', '应收/存货占营收（金融企业不适用）', '—', '不适用', '东财 F10 资产负债表', bsDate, { passed: null }));
  } else if ((ar !== null || inv !== null) && revenue !== null && revenue > 0) {
    const arRatio = ar !== null ? round(ar / revenue, 4) : null;
    const invRatio = inv !== null ? round(inv / revenue, 4) : null;
    const arYoy = bsYoy('accountsReceivable');
    const invYoy = bsYoy('inventory');
    const arBad = arRatio !== null && arRatio > 0.5 && arYoy !== null && revenueYoy !== null && arYoy > revenueYoy;
    const invBad = invRatio !== null && invRatio > 0.5 && invYoy !== null && revenueYoy !== null && invYoy > revenueYoy;
    out.evidence.push(item('receivable_inventory', '应收/存货占营收',
      { arRatio, invRatio, arYoy, invYoy, revenueYoy }, '>50% 且增速快于营收',
      '东财 F10 资产负债表 ÷ 主要指标累计营收', bsDate,
      { passed: !(arBad || invBad), note: '占最新报告期累计营收，非年化' }));
    if (arBad || invBad) {
      out.deductions.push(item('RECEIVABLE_INVENTORY_HIGH', '应收或存货占营收 >50% 且增速快于营收',
        { arRatio, invRatio, arYoy, invYoy, revenueYoy }, '>50% 且增速快于营收',
        '东财 F10 资产负债表', bsDate));
    }
  } else {
    out.unavailable.push(gap('receivable_inventory', '应收账款/存货占营收及增速', '资产负债表未返回应收/存货，不可判定', 'blocking'));
  }

  // ── 扣分项 3：资产负债率 >70%（非金融/公用）且短期借款 > 账面现金 ──
  const debtPct = num(latest.ZCFZL);
  const shortLoan = bsv('shortLoan');
  const cashFunds = bsv('monetaryFunds');
  if (isFinancial || isUtility) {
    out.evidence.push(item('debt_ratio', '资产负债率（金融/公用事业不适用该组合）', round(debtPct, 4), '不适用', '东财主要指标 ZCFZL', repDate, { passed: null }));
  } else if (debtPct !== null && shortLoan !== null && cashFunds !== null) {
    const bad = debtPct > 70 && shortLoan > cashFunds;
    out.evidence.push(item('debt_ratio', '资产负债率 + 短借 vs 现金',
      { debtPct: round(debtPct, 4), shortLoan, monetaryFunds: cashFunds }, '>70% 且短借>现金',
      '东财主要指标 + F10 资产负债表', bsDate || repDate, { passed: !bad }));
    if (bad) {
      out.deductions.push(item('DEBT_SHORT_LOAN_RISK', '资产负债率 >70% 且短期借款 > 账面现金',
        { debtPct: round(debtPct, 4), shortLoan, monetaryFunds: cashFunds }, '>70% 且短借>现金',
        '东财主要指标 + F10 资产负债表', bsDate || repDate));
    }
  } else {
    out.unavailable.push(gap('short_debt_vs_cash', '短期借款与账面现金', '资产负债表未返回短期借款或货币资金，组合条件不可判定', 'blocking'));
  }

  // ── 扣分项 4：商誉占归母净资产 >30% ──
  if (goodwill && goodwill.available !== false) {
    const gr = num(goodwill.ratio != null ? goodwill.ratio : goodwill.ratioRaw);
    if (gr !== null) {
      out.evidence.push(item('goodwill_ratio', '商誉占归母净资产', round(gr, 4), '≤30%',
        goodwill.source || '东财 F10 资产负债表', dateOf(goodwill.date), { passed: gr <= 30 }));
      if (gr > 30) {
        out.deductions.push(item('GOODWILL_HIGH', '商誉占归母净资产 >30%', round(gr, 4), '>30%',
          goodwill.source || '东财 F10 资产负债表', dateOf(goodwill.date)));
      }
    } else {
      out.unavailable.push(gap('goodwill_ratio', '商誉占归母净资产', '商誉快照未返回有效 ratio', 'blocking'));
    }
  } else {
    out.unavailable.push(gap('goodwill_ratio', '商誉占归母净资产', '商誉取数失败，沿用缺失规则', 'blocking'));
  }

  // ── 扣分项 5：股利支付率 >70%（最新年报分红 ÷ 年报归母净利） ──
  if (pairs.length > 0) {
    const y = pairs[pairs.length - 1].date;
    const div = num((cf.find(c => dateOf(c.reportDate) === y) || {}).dividends);
    const yNp = num((zsAnnual.find(z => dateOf(z.REPORT_DATE) === y) || {}).PARENTNETPROFIT);
    if (div !== null && yNp !== null && yNp > 0) {
      const payout = round(div / yNp, 4);
      out.evidence.push(item('payout_ratio', '股利支付率', payout, '≤70%', '东财现金流表分红 ÷ 主要指标年报归母净利', y, { passed: payout <= 0.7 }));
      if (payout > 0.7) {
        out.deductions.push(item('PAYOUT_HIGH', '股利支付率 >70%', payout, '>70%', '东财现金流表分红', y));
      }
    } else {
      out.unavailable.push(gap('payout_ratio', '股利支付率', '年报分红或归母净利未返回，不可判定', 'blocking'));
    }
  } else {
    out.unavailable.push(gap('payout_ratio', '股利支付率', '无完整年报现金流，不可判定', 'blocking'));
  }

  // ── 扣分项 6：单季毛利率连续 3 季下滑（累计差分，不用 TTM） ──
  const gmPts = singleQuarterGrossMargins(zs);
  if (isFinancial) {
    out.evidence.push(item('gross_margin_single_q', '单季毛利率（金融企业不适用）', '—', '不适用', '东财主要指标', repDate, { passed: null }));
  } else if (gmPts.length >= 4) {
    const last3 = gmPts.slice(-3);
    const falling = last3[0].value > last3[1].value && last3[1].value > last3[2].value;
    out.evidence.push(item('gross_margin_single_q', '单季毛利率（累计差分）',
      last3, '连续 3 季下滑触发扣分', '东财主要指标 MLR ÷ TOTALOPERATEREVE 累计差分', last3[2].date,
      { passed: !falling }));
    if (falling) {
      out.deductions.push(item('GROSS_MARGIN_3Q_FALL', '单季毛利率连续 3 季下滑', last3, '连续 3 季下滑',
        '东财主要指标累计差分', last3[2].date));
    }
  } else {
    out.unavailable.push(gap('gross_margin_single_q', '单季毛利率差分序列', `累计毛利/营收样本仅 ${gmPts.length} 期（需至少 4 期），不可判定`, 'blocking'));
  }

  // ── 扣分项 7：在建工程/固定资产 <5%（产能扩张停滞；金融/公用不适用） ──
  const cip = bsv('cip');
  const fa = bsv('fixedAsset');
  if (isFinancial || isUtility) {
    out.evidence.push(item('cip_ratio', '在建工程/固定资产（金融/公用事业不适用）', '—', '不适用', '东财 F10 资产负债表', bsDate, { passed: null }));
  } else if (cip !== null && fa !== null && fa > 0) {
    const ratio = round(cip / fa, 4);
    out.evidence.push(item('cip_ratio', '在建工程/固定资产', ratio, '≥5%',
      '东财 F10 资产负债表 CIP ÷ FIXED_ASSET', bsDate, { passed: ratio >= 0.05 }));
    if (ratio < 0.05) {
      out.deductions.push(item('CIP_LOW', '在建工程/固定资产 <5%（扩张停滞迹象）', ratio, '<5%',
        '东财 F10 资产负债表', bsDate));
    }
  } else {
    out.unavailable.push(gap('cip_ratio', '在建工程/固定资产', '资产负债表未返回在建工程或固定资产，不可计算', 'blocking'));
  }

  // ── 扣分项 7b：有息负债率 =（短借 + 长借 + 应付债券）÷ 总资产 > 40%（非金融）──
  // 用户 2026-11-29 口径：免费源没有净债务/EBITDA，用肯定有的有息负债率作扣分项替代，不改硬否决。
  const longLoan = bsv('longLoan');
  const bondPayable = bsv('bondPayable');
  const totalAssets = bsv('totalAssets');
  if (isFinancial) {
    out.evidence.push(item('interest_bearing_debt_ratio', '有息负债率（金融企业不适用）', '—', '不适用',
      '东财 F10 资产负债表', bsDate, { passed: null }));
  } else if (bs && totalAssets !== null && totalAssets > 0) {
    // 资产负债表科目「无该项」语义是 0（非缺数据）；整表未取到已由 bs 判空排除。
    const debtSum = (shortLoan || 0) + (longLoan || 0) + (bondPayable || 0);
    const ratio = round(debtSum / totalAssets, 4);
    out.evidence.push(item('interest_bearing_debt_ratio', '有息负债率', {
      ratio, debtSum, totalAssets, shortLoan, longLoan, bondPayable
    }, '≤40%', '东财 F10 资产负债表（短借+长借+应付债券）÷ 总资产', bsDate, { passed: ratio <= 0.4 }));
    if (ratio > 0.4) {
      out.deductions.push(item('INTEREST_BEARING_DEBT_HIGH', '有息负债率 >40%', ratio, '>40%',
        '东财 F10 资产负债表（短借+长借+应付债券）÷ 总资产', bsDate));
    }
  } else {
    out.unavailable.push(gap('interest_bearing_debt_ratio', '有息负债率', '资产负债表未取到总资产，不可判定', 'blocking'));
  }

  // ── 扣分项 7c：货币资金 ÷ 短期债务 < 0.5（非金融）──
  // 短期债务 = 短期借款 + 一年内到期的非流动负债；两项皆 0 时视为无短债，不适用而非扣分。
  const currentLiab1Y = bsv('currentLiab1Year');
  if (isFinancial) {
    out.evidence.push(item('cash_to_short_debt', '现金/短期债务（金融企业不适用）', '—', '不适用',
      '东财 F10 资产负债表', bsDate, { passed: null }));
  } else if (bs && cashFunds !== null) {
    const shortDebt = (shortLoan || 0) + (currentLiab1Y || 0);
    if (shortDebt <= 0) {
      out.evidence.push(item('cash_to_short_debt', '现金/短期债务', { cash: cashFunds, shortDebt: 0 },
        '无短期债务，不适用', '东财 F10 资产负债表', bsDate, { passed: null }));
    } else {
      const cover = round(cashFunds / shortDebt, 4);
      out.evidence.push(item('cash_to_short_debt', '现金/短期债务',
        { cover, cash: cashFunds, shortDebt, shortLoan, currentLiab1Year: currentLiab1Y },
        '≥0.5', '东财 F10 资产负债表（货币资金 ÷ 短借+一年内到期）', bsDate, { passed: cover >= 0.5 }));
      if (cover < 0.5) {
        out.deductions.push(item('CASH_TO_SHORT_DEBT_LOW', '货币资金不足覆盖一半短期债务（<0.5）', cover, '<0.5',
          '东财 F10 资产负债表', bsDate));
      }
    }
  } else {
    out.unavailable.push(gap('cash_to_short_debt', '货币资金/短期债务', '资产负债表未取到货币资金，不可判定', 'blocking'));
  }

  // ── 扣分项 8：CAPEX 连续萎缩（连续 2 年同比为负 + 累计萎缩 ≥30%）──
  // 用户 2026-11-29 口径：CAPEX 绝对值可得，用「绝对数值连续 2–3 年大幅萎缩」作扣分项，不改硬否决。
  // 金融企业豁免：券商/银行的「资本开支」是 IT 与场地投入，绝对额远小于资产规模，
  // 其同比波动不构成产能扩张/收缩信号（实测长江证券 1.5 亿 vs 总资产 2168 亿，萎缩 36% 无经营含义）。
  const annualCf = cf.filter(x => dateOf(x.reportDate) && dateOf(x.reportDate).endsWith('12-31'))
    .sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)));
  if (isFinancial) {
    out.evidence.push(item('capex_shrink', 'CAPEX 连续萎缩（金融企业不适用）', '—', '不适用',
      '东财现金流表', cfDate, { passed: null }));
  } else if (annualCf.length >= 3) {
    const y0 = num(annualCf[0].capexYoyPct);
    const y1 = num(annualCf[1].capexYoyPct);
    const latestCapexAmt = num(annualCf[0].capex);
    const earliestCapexAmt = num(annualCf[annualCf.length - 1].capex);
    const cumulativeRatio = latestCapexAmt !== null && earliestCapexAmt !== null && earliestCapexAmt > 0
      ? round(latestCapexAmt / earliestCapexAmt, 4) : null;
    if (y0 !== null && y1 !== null) {
      const shrinking = y0 < 0 && y1 < 0;
      const deepShrink = cumulativeRatio !== null && cumulativeRatio <= 0.7;
      const hit = shrinking && deepShrink;
      out.evidence.push(item('capex_shrink', 'CAPEX 连续萎缩', {
        latestYoy: y0, prevYoy: y1, latestCapex: latestCapexAmt, earliestCapex: earliestCapexAmt,
        cumulativeRatio, spanYears: annualCf.length - 1
      }, '连续 2 年同比<0 且累计萎缩≥30%', '东财现金流表 CONSTRUCT_LONG_ASSET / _YOY',
        dateOf(annualCf[0].reportDate), { passed: !hit }));
      if (hit) {
        out.deductions.push(item('CAPEX_SHRINK', 'CAPEX 连续 2 年下滑且累计萎缩 ≥30%', {
          latestYoy: y0, prevYoy: y1, cumulativeRatio
        }, '连续 2 年<0 且累计≤70%', '东财现金流表', dateOf(annualCf[0].reportDate)));
      }
    } else {
      out.unavailable.push(gap('capex_shrink', 'CAPEX 连续萎缩（同比）', '年报 CAPEX 同比字段为空，不可判定', 'blocking'));
    }
  } else {
    out.unavailable.push(gap('capex_shrink', 'CAPEX 连续萎缩（同比）', `完整年报仅 ${annualCf.length} 期，不足以判定连续萎缩`, 'blocking'));
  }

  // ── CAPEX/折旧摊销：折旧字段数据源确实没有 → uncovered ──
  const capexLatest = num(cfLatest.capex);
  if (capexLatest !== null) {
    out.evidence.push(item('capex', '购建长期资产支付的现金（CAPEX）', round(capexLatest, 2), '不作硬门槛',
      '东财现金流表 CONSTRUCT_LONG_ASSET', cfDate, { passed: null }));
  }
  out.unavailable.push(gap('capex_vs_depreciation', 'CAPEX/折旧摊销', '现金流接口只有无形资产/长待摊摊销，无固定资产折旧；已用「CAPEX 绝对值连续萎缩」作代理扣分项', 'uncovered'));

  // ── [任务卡 #064-A] 扣分项 9：资本回报低于资本成本（ROIC < 6% 税后固定基准） ──
  // 用户裁决 2026-11-29 21:0x：设为扣分项不改硬否决；WACC 固定 6%（非精算）；
  // 券商单独口径（分母用权益+有息负债，剔除客户资金；分子剥离公允价值变动）。
  // 纪律：利润总额取不到 → unavailable，禁止改用归母净利凑分子（会把 ROCE 偷换成 ROE 变体）。
  const cr = computeCapitalReturn(f.incomeStatement, bs, isFinancial, isSecurities);
  if (cr.ok) {
    const below = cr.roicAfterTax !== null && cr.roicAfterTax < WACC_FIXED;
    out.evidence.push(item('roce_vs_wacc', 'ROIC 与资本成本比较', {
      roicAfterTax: cr.roicAfterTax,
      rocePretax: cr.rocePretax,
      waccFixed: WACC_FIXED,
      pretaxWaccEquivalent: cr.pretaxWaccEquivalent,
      ebit: cr.ebit,
      ebitAfterFvAdjust: cr.ebitAfterFvAdjust,
      fairValueChange: cr.fairValueChange,
      fvAdjusted: cr.fvAdjusted,
      interestAddedBack: cr.interestAddedBack,
      nopat: cr.nopat,
      investedCapital: cr.investedCapital,
      equity: cr.equity,
      interestBearingDebt: cr.interestBearingDebt,
      effectiveTaxRate: cr.effectiveTaxRate,
      taxFallback: cr.taxFallback,
      annualize: cr.annualize,
      reportDate: cr.reportDate,
    }, `ROIC < ${WACC_FIXED}%（税后）`, '东财利润表(lrbAjaxNew) + F10 资产负债表',
      cr.reportDate, {
        passed: !below,
        note: `WACC 采用固定基准值 ${WACC_FIXED}%（非精算）：不自算 beta/ERP/资本结构权重，避免同股多套 WACC 互相矛盾。`
          + `分子口径：${isFinancial ? '金融服务口径——利润总额 + 利息支出，并剥离公允价值变动收益' : '通用口径——利润总额 + 财务费用中的利息费用'}；`
          + `分母口径：股东权益 + 有息负债${isFinancial ? '（剔除代理买卖证券款等客户资金，避免分母虚高导致假精度）' : ''}；`
          + `已按报告期月份年化（×${cr.annualize}）。`,
      }));
    if (below) {
      out.deductions.push(item('ROCE_BELOW_WACC', `ROIC 低于资本成本（${round(cr.roicAfterTax, 4)}% < ${WACC_FIXED}%）`, {
        roicAfterTax: cr.roicAfterTax,
        rocePretax: cr.rocePretax,
        waccFixed: WACC_FIXED,
        investedCapital: cr.investedCapital,
        weight: ROCE_DEDUCTION_WEIGHT,
      }, `<${WACC_FIXED}%（税后）`, '东财利润表+资产负债表', cr.reportDate,
      { weight: ROCE_DEDUCTION_WEIGHT }));
      out.dataGapDetail.push(`ROIC ${round(cr.roicAfterTax, 2)}% 低于固定基准 ${WACC_FIXED}%，按 ${ROCE_DEDUCTION_WEIGHT} 条扣分权重计`);
    }
  } else {
    // 不降级、不估算：缺什么就报什么
    out.unavailable.push(gap('roce_vs_wacc', 'ROIC 与资本成本比较', cr.reason, 'uncovered'));
  }

  // ── [任务卡 #064-B] 扣分项 10–11：券商专用风险口径（杠杆率 / 短债占比） ──
  // 只对「证券/券商」生效：保险公司权益乘数天然 8–12 倍（保费负债驱动），套券商阈值会系统性误判。
  // 判据本身不读利润表，仅用资产负债表同一期快照；两项权重各 1，需与 ROCE 或彼此叠加才触发。
  if (isSecurities) {
    const sr = computeSecuritiesRisk(bs);
    if (sr.ok) {
      const levHigh = sr.equityMultiplier > EQUITY_MULTIPLIER_MAX;
      out.evidence.push(item('securities_leverage', '权益乘数（券商杠杆率）', {
        equityMultiplier: sr.equityMultiplier,
        threshold: EQUITY_MULTIPLIER_MAX,
        totalAssets: sr.totalAssets,
        equity: sr.equity,
        reportDate: sr.reportDate,
      }, `≤${EQUITY_MULTIPLIER_MAX} 倍`, '东财 F10 资产负债表', sr.reportDate, {
        passed: !levHigh,
        note: `权益乘数 = 总资产 ÷ 净资产。券商行业常态 4–5.5 倍，取 ${EQUITY_MULTIPLIER_MAX} 为「偏高」筛线；`
          + `保险公司权益乘数天然更高（保费负债驱动），故本判据不适用于保险。`,
      }));
      if (levHigh) {
        out.deductions.push(item('SECURITIES_LEVERAGE_HIGH', `杠杆率偏高（权益乘数 ${sr.equityMultiplier} 倍 > ${EQUITY_MULTIPLIER_MAX}）`, {
          equityMultiplier: sr.equityMultiplier,
          threshold: EQUITY_MULTIPLIER_MAX,
          weight: SECURITIES_DEDUCTION_WEIGHT,
        }, `>${EQUITY_MULTIPLIER_MAX} 倍`, '东财 F10 资产负债表', sr.reportDate, { weight: SECURITIES_DEDUCTION_WEIGHT }));
      }

      if (sr.shortDebtRatio !== null) {
        const shortHigh = sr.shortDebtRatio > SHORT_DEBT_RATIO_MAX;
        out.evidence.push(item('short_debt_ratio', '短债占比（1 年内到期有息负债）', {
          shortDebtRatio: sr.shortDebtRatio,
          threshold: SHORT_DEBT_RATIO_MAX,
          shortDebt: sr.shortDebt,
          totalDebt: sr.totalDebt,
          reportDate: sr.reportDate,
        }, `≤${SHORT_DEBT_RATIO_MAX}%`, '东财 F10 资产负债表', sr.reportDate, {
          passed: !shortHigh,
          note: `短债 = 短期借款 + 应付短期融资款 + 拆入资金 + 卖出回购金融资产款；`
            + `总债务再加应付债券 + 长期借款。衡量一年内需滚续的债务比例，占比越高对流动性越敏感。`,
        }));
        if (shortHigh) {
          out.deductions.push(item('SHORT_DEBT_RATIO_HIGH', `短债占比偏高（${sr.shortDebtRatio}% > ${SHORT_DEBT_RATIO_MAX}%）`, {
            shortDebtRatio: sr.shortDebtRatio,
            threshold: SHORT_DEBT_RATIO_MAX,
            shortDebt: sr.shortDebt,
            totalDebt: sr.totalDebt,
            weight: SECURITIES_DEDUCTION_WEIGHT,
          }, `>${SHORT_DEBT_RATIO_MAX}%`, '东财 F10 资产负债表', sr.reportDate, { weight: SECURITIES_DEDUCTION_WEIGHT }));
        }
      } else {
        out.unavailable.push(gap('short_debt_ratio', '短债占比', '该期有息负债合计为 0，占比无意义', 'blocking'));
      }
    } else {
      out.unavailable.push(gap('securities_leverage', '权益乘数（券商杠杆率）', sr.reason, 'blocking'));
      out.unavailable.push(gap('short_debt_ratio', '短债占比', sr.reason, 'blocking'));
    }
  }

  // ── [任务卡 #064-C] 扣分项 12–13：公告驱动判据（股东减持 / 股权质押） ──
  // 数据由 lib/announcementEvents.buildHoldingRisk 取好后作为 holdingRisk 传入，引擎本身仍零网络。
  // 减持必须区分「计划期内 / 已减持 / 届满未减持」——实测 600909 华安 2026-06-30 计划减持
  // 不超过 0.9952%，2026-10-22 公告届满**未减持**；只按标题命中就扣分会造成假阳性。
  // 质押只认「最新状态」，不累加历史事件——实测 600909 最后一条中登记录是 2021-01-29 且为 0%。
  const hr = holdingRisk && typeof holdingRisk === 'object' ? holdingRisk : null;
  const red = hr && hr.ok && hr.reduction ? hr.reduction : null;
  const pledge = hr && hr.pledge && hr.pledge.ok ? hr.pledge : null;
  const pct = (v) => (v === null || v === undefined ? '未披露' : `${round(v, 4)}%`);

  if (red) {
    const st = String(red.status || 'none');
    const who = red.shareholder || '大股东';
    const detail = st === 'none'
      ? '近一年公告中未检索到股东减持类公告'
      : `${who}于${red.planDate || '—'}发布减持计划，拟减持不超过${pct(red.planRatio)}，累计已减持${red.soldRatio === null ? '未披露（结果公告显示未减持）' : pct(red.soldRatio)}`;
    const statusText = {
      none: '未检索到减持类公告',
      planned_active: `减持计划执行期内（${red.period && red.period.start ? red.period.start + '~' + red.period.end : '期间未披露'}），尚未见结果公告 → 现存减持压力`,
      planned_expired_unsold: `计划已届满且未减持（${red.resultDate || '—'} 结果公告），已了结，不计利空`,
      terminated: `减持计划已提前终止（${red.resultDate || '—'}），已了结`,
      executed: `已实际减持（${red.resultDate || '—'} 结果公告）`,
    }[st] || st;
    const risk = st === 'planned_active' || st === 'executed';
    out.evidence.push(item('management_selling', '股东减持（公告驱动）', {
      status: st,
      shareholder: red.shareholder || null,
      planRatio: red.planRatio,
      soldRatio: red.soldRatio,
      planDate: red.planDate,
      resultDate: red.resultDate,
      period: red.period || null,
    }, '计划期内或已实际减持 → 扣分', '东财公告(np-anotice + np-cnotice 正文)', red.resultDate || red.planDate || null, {
      passed: !risk,
      note: `${detail}。状态：${statusText}。`,
    }));
    if (risk) {
      out.deductions.push(item('MANAGEMENT_SELLING',
        `股东减持（${who}${st === 'executed' ? ' 已减持' : ' 计划期内'}）`, {
          status: st, shareholder: red.shareholder || null,
          planRatio: red.planRatio, soldRatio: red.soldRatio,
          weight: SELLING_DEDUCTION_WEIGHT,
        }, '计划期内或已实际减持', '东财公告', red.resultDate || red.planDate || null,
        { weight: SELLING_DEDUCTION_WEIGHT }));
      out.dataGapDetail.push(detail);
    }
  } else if (hr && hr.ok === false) {
    out.unavailable.push(gap('management_selling', '股东减持', hr.error || '公告解析未达标', 'uncovered'));
  } else {
    out.unavailable.push(gap('management_selling', '股东减持', '未提供公告数据（holdingRisk 缺失）', 'uncovered'));
  }

  if (pledge) {
    const ratio = num(pledge.ratio);
    const high = ratio !== null && ratio > PLEDGE_RATIO_MAX;
    out.evidence.push(item('pledge_ratio', '股权质押比例（最新状态）', {
      ratio,
      rawRatio: pledge.rawRatio,
      threshold: PLEDGE_RATIO_MAX,
      tradeDate: pledge.tradeDate || null,
      stale: !!pledge.stale,
    }, `≤${PLEDGE_RATIO_MAX}%`, '中登·RPT_CSDC_LIST', pledge.tradeDate || null, {
      passed: !high,
      note: (pledge.note || '') + `。口径：只取最近一条中登快照，不累加历史质押事件；记录过旧即视为当前无质押。`,
    }));
    if (high) {
      out.deductions.push(item('PLEDGE_HIGH', `股权质押比例偏高（${ratio}% > ${PLEDGE_RATIO_MAX}%）`, {
        ratio, threshold: PLEDGE_RATIO_MAX, tradeDate: pledge.tradeDate || null,
        weight: SELLING_DEDUCTION_WEIGHT,
      }, `>${PLEDGE_RATIO_MAX}%`, '中登·RPT_CSDC_LIST', pledge.tradeDate || null,
      { weight: SELLING_DEDUCTION_WEIGHT }));
    }
  } else {
    out.unavailable.push(gap('pledge_ratio', '股权质押比例',
      (hr && hr.pledge && hr.pledge.error) || '未提供质押数据（holdingRisk 缺失）', 'uncovered'));
  }

  // ── 反转信号：只写悬停说明，不改标签状态 ──
  const gmTtm = num(f.grossMarginTtm);
  const gmPrevQ = num(f.grossMarginTtmPrevQ);
  if (gmTtm !== null && gmPrevQ !== null && gmTtm > gmPrevQ) {
    out.reversalNotes.push(`毛利率环比转正（TTM ${round(gmPrevQ, 2)}% → ${round(gmTtm, 2)}%，仅作悬停说明）`);
  }
  if (capexLatest !== null) {
    const capexYoy = num(cfLatest.capexYoyPct);
    if (capexYoy !== null) out.reversalNotes.push(`CAPEX 同比 ${round(capexYoy, 2)}%（仅作悬停说明）`);
  }

  // ── 定性项：不进 unavailable（不是数据缺失），单列待人工判断 ──
  out.notJudged.push({ key: 'structural_decline', what: '结构性衰退', why: '定性判断，需人工结合行业景气与公司收入结构变化评估' });
  out.notJudged.push({ key: 'tech_displacement', what: '技术替代', why: '定性判断，需人工结合技术路线与产品迭代评估' });

  return out;
}

/**
 * 唯一出口：评估个股低估值陷阱状态
 * @param {object} input { quote, comparison, goodwill }
 * @returns {object} valueTrap 契约对象
 */
function evaluateValueTrap(input) {
  const src = input || {};
  const quote = src.quote || {};
  const f = quote.fundamentals || {};
  const win = valuationWindow(f.valuationHistory);
  const gate = lowValuationGate(f, src.comparison || null, f.valuationHistory, win);

  const base = {
    status: 'NOT_APPLICABLE',
    lowValuation: gate.low,
    trapLevel: null,
    hardVetoes: [],
    deductions: [],
    unavailable: [],
    data_gap_warnings: [],
    evidence: gate.evidence.slice(),
    windowNote: win.note,
    reversalNotes: [],
    not_judged: [],
    decision: gate.detail,
    version: VALUE_TRAP_VERSION
  };

  // Step 1 未通过：不跑陷阱，不显示警告（零噪声）
  if (!gate.low) return base;

  const screen = trapScreen(f, src.comparison || null, src.goodwill || null, gate.isCyclical, src.holdingRisk || null);
  base.hardVetoes = screen.hardVetoes;
  base.deductions = screen.deductions;
  base.unavailable = screen.unavailable;
  base.evidence = base.evidence.concat(screen.evidence);
  base.reversalNotes = screen.reversalNotes;
  base.not_judged = screen.notJudged;

  const deductionWeight = screen.deductions.reduce((a, d) => a + (num(d.weight) || 1), 0);
  if (screen.hardVetoes.length >= 1) {
    base.status = 'TRAP_HIGH';
    base.trapLevel = 'TRAP_HIGH';
  } else if (deductionWeight >= 2) {
    base.status = 'TRAP_SUSPECT';
    base.trapLevel = 'TRAP_SUSPECT';
  } else {
    base.status = 'TRUE_UNDERVALUATION';
  }

  // data_gap_warnings 仅在低估值门禁通过后生成，且只列「影响本次判定」的缺失（降噪）
  if (screen.unavailable.length > 0) {
    const blocking = screen.unavailable.filter(x => x.severity === 'blocking');
    const uncovered = screen.unavailable.filter(x => x.severity === 'uncovered');
    if (blocking.length > 0) {
      const whats = blocking.map(x => x.what);
      base.data_gap_warnings.push(
        `⚠ 影响本次判定：缺少【${whats.slice(0, 4).join('、')}】${whats.length > 4 ? `等 ${whats.length} 项` : ''}，对应判据未生效，请人工复核`
      );
    }
    if (uncovered.length > 0) {
      const whats = uncovered.map(x => x.what);
      base.data_gap_warnings.push(
        `ℹ 另有 ${uncovered.length} 项扩展指标未接入（${whats.slice(0, 4).join('、')}${whats.length > 4 ? '等' : ''}），不影响本次标签判定`
      );
    }
  }
  for (const d of screen.dataGapDetail) base.data_gap_warnings.push(`⚠ ${d}`);
  return base;
}

module.exports = {
  VALUE_TRAP_BEGIN, VALUE_TRAP_END, VALUE_TRAP_VERSION, CYCLICAL_KEYWORDS,
  FINANCIAL_RE, UTILITY_RE, PEG_MAX_AGE_DAYS,
  WACC_FIXED, STATUTORY_TAX_RATE, EFFECTIVE_TAX_MAX, ROCE_DEDUCTION_WEIGHT,
  SECURITIES_RE, EQUITY_MULTIPLIER_MAX, SHORT_DEBT_RATIO_MAX, SECURITIES_DEDUCTION_WEIGHT,
  PLEDGE_RATIO_MAX, SELLING_DEDUCTION_WEIGHT,
  evaluateValueTrap, lowValuationGate, trapScreen, valuationWindow,
  percentileRank, singleQuarterGrossMargins, annualCashQualityPairs,
  computeCapitalReturn, computeSecuritiesRisk, annualizeFactor
};

// [S4′ @unused] 本文件以下导出在仓库内静态零引用（含 tests / docs / dialogue；门面 re-export 已排除）：
// VALUE_TRAP_BEGIN, FINANCIAL_RE —— 仅标注，不删除（常量仍在内部使用）。

