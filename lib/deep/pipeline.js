/**
 * lib/deep/pipeline.js —— deepAnalysis 领域子模块：主流程编排（deepAnalysis 入口）+ 小节结论装配 + 筹码分布接线
 * ----------------------------------------------------------------
 * 由 lib/deepAnalysis.js 拆分而来（202609 拆分重构）。
 * 循环依赖切割点（唯一非纯搬运的代码变更）：原主文件顶层 require('./aiAugment') 的 readCache
 * 改为静态 require('../ai/cache')——deepAnalysis 门面不再依赖 aiAugment，加载期环彻底消失。
 * 函数体零改动（仅块内 1 处懒加载 require 的相对路径 +1 层级）。
 */
const { isInsuranceCompany, analyzeInsuranceCompany } = require('../insuranceAnalysis');
const { classifyCompanyType } = require('../companyType');
const { analyzeChangesForSymbol } = require('../changeAnalysis');
const { fetchValuationTTM } = require('../eastmoneyValuation');
const { getValuationHub, beginSnapshot } = require('../valuationHub');
const { getFinanceHub } = require('../financeHub');
const { wrapQuote } = require('../quoteHub');
const db = require('../db'); // 本地 SQLite 数据层（node:sqlite，零额外依赖）
const { readCache, readEarningsCache } = require('../ai/cache'); // 202609 拆分重构：替代原 require('./aiAugment')（循环依赖切割点）
const { toYi, withTimeout } = require('./shared');
const { computeChipDistribution } = require('../chipDistribution'); // 20261105j U1：筹码分布统一到锚点三本地 CYQ 模块
const { fetchFinancialData, fetchShareholders, buildShareholderStats, fetchTopShareholders } = require('./financials');
const { fetchDividends, persistDividends, classifyDividendStage, dividendLabel, normalizeSymbol, persistValuationScalars } = require('./dividends');
const { analyzeDividendYield } = require('./yield');
const { analyzeRevenueCost, analyzeBalanceSheet, analyzeCashFlow, analyzeValuation, analyzeGrowth, calculateDCF } = require('./statements');
const {
  buildRevenueConclusion, buildCashFlowConclusion, buildGrowthConclusion, buildMarginConclusion,
  analyzeRoeMarginTrend, buildBalanceConclusion, buildDividendConclusion, buildDCFConclusion,
  buildAssetCompConclusion, buildLiabCompConclusion, buildMarketCapConclusion, buildProfitVsCashConclusion,
  buildRevVsCostConclusion, buildRevVsExpConclusion, buildPayableConclusion, buildValuationMetricConclusion,
  buildDivYieldConclusion, buildSegmentProductConclusion, buildSegmentRegionConclusion, buildProductMarginConclusion,
  buildInsurancePremiumConclusion, buildInsuranceCombinedRatioConclusion, buildInsuranceInvestmentYieldConclusion,
  buildInsuranceNBVConclusion, buildInsuranceProfitCompConclusion, buildInsurancePEVConclusion, buildInsuranceDDMConclusion,
  buildBusinessLineConclusion, buildValuationReasoning,
} = require('./conclusions');
const { generateConclusion } = require('./conclusion');
const { getLocalDocuments, fetchSegmentData, buildProductGrossMargin } = require('./research');

// 给各 section 附加 conclusion / reasoning
// 注意：部分 section 本身是数组（如 revenueCostData / cashFlowData），数组上的
// 自定义属性在 JSON 序列化时会被丢弃，因此统一收集到 sections._conclusions 这个
// 普通对象中，确保前端能稳定拿到结论与论证。
function augmentSections(sections, ctx) {
  const c = {};

  // ---- 营收与盈利趋势（含毛利率维度）----
  const rc = buildRevenueConclusion(sections.revenueCostData);
  if (rc) c.revenueCost = rc;

  // ---- 现金流 ----
  const cf = buildCashFlowConclusion(sections.cashFlowData);
  if (cf) c.cashFlow = cf;

  const g = buildGrowthConclusion(sections.growth);
  if (g) c.growth = g;

  const m = buildMarginConclusion(sections.revenueCostData);
  if (m) c.margin = m;

  const bal = buildBalanceConclusion(sections.shortTermRisk, sections.assetComposition, sections.liabilityComposition, ctx.balanceAnalysis);
  if (bal) c.balance = bal;

  const div = buildDividendConclusion(sections.dividendData);
  if (div) c.dividend = div;

  const dcfC = buildDCFConclusion(sections.dcf);
  c.dcf = dcfC;

  if (sections.conclusion) {
    const vr = buildValuationReasoning(sections.conclusion);
    c.valuation = { conclusion: sections.conclusion.conclusionText, reasoning: vr };
  }

  // ---- 资产 / 负债构成 ----
  const assetConcl = buildAssetCompConclusion(sections.assetComposition, sections.totalAssets);
  if (assetConcl) c.asset = assetConcl;

  const liabConcl = buildLiabCompConclusion(sections.liabilityComposition, sections.totalLiabilities);
  if (liabConcl) c.liability = liabConcl;

  // ---- 市值对比（营收 / 净利润 / 净资产 vs 市值）----
  const mcRevenue = buildMarketCapConclusion(sections.marketCapData, 'revenue', '营业总收入', '市销率');
  if (mcRevenue) c.marketCapRevenue = mcRevenue;
  const mcProfit = buildMarketCapConclusion(sections.marketCapData, 'netProfit', '归母净利润', '市盈率');
  if (mcProfit) c.marketCapProfit = mcProfit;
  const mcNav = buildMarketCapConclusion(sections.marketCapData, 'netAssets', '净资产', '市净率');
  if (mcNav) c.marketCapNav = mcNav;

  // ---- 净利润 vs 经营现金流（业绩真实性）----
  const pvc = buildProfitVsCashConclusion(sections.cashFlowData);
  if (pvc) c.profitVsCash = pvc;

  // ---- 营收 vs 总成本 ----
  const rvc = buildRevVsCostConclusion(sections.revenueCostData);
  if (rvc) c.revVsCost = rvc;

  // ---- 营收 vs 三费 ----
  const rve = buildRevVsExpConclusion(sections.expenseData);
  if (rve) c.revVsExp = rve;

  // ---- 营收 vs 应付账款 ----
  const pay = buildPayableConclusion(sections.payableData);
  if (pay) c.payable = pay;

  // ---- 估值指标（PE / PB / PS）----
  const vPE = buildValuationMetricConclusion(sections.valuation, 'PE');
  if (vPE) c.valuationPE = vPE;
  const vPB = buildValuationMetricConclusion(sections.valuation, 'PB');
  if (vPB) c.valuationPB = vPB;
  const vPS = buildValuationMetricConclusion(sections.valuation, 'PS');
  if (vPS) c.valuationPS = vPS;

  // ---- 股息率趋势 ----
  const dy = buildDivYieldConclusion(sections.dividendYieldData);
  if (dy) c.divYield = dy;

  // ---- 分产品 / 分地区主营构成 ----
  const segP = buildSegmentProductConclusion(sections.segmentData);
  if (segP) c.segmentProduct = segP;
  const segR = buildSegmentRegionConclusion(sections.segmentData);
  if (segR) c.segmentRegion = segR;

  // ---- 细分产品毛利率 ----
  const pm = buildProductMarginConclusion(sections.productGrossMargin);
  if (pm) c.productMargin = pm;

  // ---- 保险公司专属结论 ----
  const insurance = sections.insuranceAnalysis;
  if (insurance && insurance.sections) {
    const s = insurance.sections;
    const premium = buildInsurancePremiumConclusion(s.premiumAnalysis);
    if (premium) c.premium = premium;
    const cr = buildInsuranceCombinedRatioConclusion(s.combinedRatioAnalysis);
    if (cr) c.combinedRatio = cr;
    const iy = buildInsuranceInvestmentYieldConclusion(s.investmentYieldAnalysis);
    if (iy) c.investmentYield = iy;
    const nbv = buildInsuranceNBVConclusion(s.nbvAnalysis);
    if (nbv) c.nbv = nbv;
    const pc = buildInsuranceProfitCompConclusion(s.profitDivergence);
    if (pc) c.insuranceProfit = pc;
    const pev = buildInsurancePEVConclusion(s.pevValuation);
    if (pev) c.pev = pev;
    const ddm = buildInsuranceDDMConclusion(s.ddmValuation);
    if (ddm) c.ddm = ddm;
    const bl = s.businessLines || {};
    const life = buildBusinessLineConclusion(bl.life, '寿险保费');
    if (life) c.businessLife = life;
    const prop = buildBusinessLineConclusion(bl.property, '财产险保费');
    if (prop) c.businessProperty = prop;
    const pens = buildBusinessLineConclusion(bl.pension, '养老险保费');
    if (pens) c.businessPension = pens;
    const health = buildBusinessLineConclusion(bl.health, '健康险保费');
    if (health) c.businessHealth = health;
  }

  sections._conclusions = c;

  return sections;
}

// 市值对比三图完整性检查（纯函数，便于离线单测）：当年点与上一年 ≥2 个财务字段同值 → 数据缺口
function marketCapGap(marketCapData) {
  const arr = Array.isArray(marketCapData) ? marketCapData : [];
  const cur = arr.find(d => d && d.isCurrent);
  if (!cur) return null;
  const prev = arr.filter(d => d && !d.isCurrent && String(d.year) < String(cur.year)).slice(-1)[0];
  if (!prev) return null;
  const eq = ['revenue', 'netProfit', 'netAssets']
    .filter(k => cur[k] != null && prev[k] != null && Math.abs(cur[k] - prev[k]) < 0.005);
  if (eq.length < 2) return null;
  const hard = eq.length === 3 && !cur.isProxy;
  return {
    field: 'marketCapData',
    level: 'degraded',
    note: hard
      ? `市值对比：${cur.year} 点与 ${prev.year} 年报三字段完全同值，回退逻辑疑似未被替换（${eq.join('/')}）`
      : `市值对比：${cur.year} 点沿用 ${prev.year} 年报近似（${eq.join('/')}），非当期口径`,
  };
}

// Main deep analysis function
async function deepAnalysis(symbol, name, quote, history, opts) {
  // [20261110g P1-1] 深度分析同 symbol 在途合并：同一股票同时多次打开深度分析 tab 只跑一轮全链路，
  // 等待者共享同一结果。force=true（用户点「重新分析」）绕过合并直接执行。
  const { inflight: _sf, get: _sfGet } = require('../inflight');
  const DK = 'deepAnalysis:' + String(symbol);
  if (!(opts && opts.force)) {
    const running = _sfGet(DK);
    if (running) return running;
  }
  return _sf(DK, () => _deepAnalysisInner(symbol, name, quote, history), { maxMs: 10 * 60 * 1000 });
}

async function _deepAnalysisInner(symbol, name, quote, history) {
  console.log(`[DeepAnalysis] Starting for ${symbol}...`);
  
  const info = require('../stockData').detectMarket(symbol);
  if (info.market !== 'CN') {
    return { error: '深度分析目前仅支持A股市场', sections: [] };
  }
  
  const code = info.tencentCode.replace(/^(sh|sz)/, m => m.toUpperCase());
  const emCode = `${info.exchange}${info.tencentCode.replace(/^(sh|sz)/, '')}`;
  const stockCode = info.tencentCode.replace(/^(sh|sz)/, '');

  // 规则一：确立「当前价」的唯一权威来源（行情网关 → 腾讯行情）。
  // 此前 currentPrice 存在 quote.price 与 history末日close 两套取法（同指标两值）。
  // 这里用 wrapQuote 包装「已获取」的 quote/history（不二次请求），
  // 避免再发一次网络请求导致两次取价不一致——取数只发生一次，包装也只有一层。
  let priceRef = null;
  let quoteRules = null;
  try {
    const qh = wrapQuote(quote, history);
    if (qh && qh.ok && qh.latest && qh.latest.price && qh.latest.price.value > 0) {
      priceRef = qh.latest.price;
      quoteRules = beginSnapshot(qh);
    }
  } catch (e) {
    console.error('[DeepAnalysis] wrapQuote failed:', e.message);
  }
  // 权威价不可用时，不做静默替换：标记来源为降级，保证可追溯
  if (!priceRef) {
    const fallbackClose = (history && history.length) ? history[history.length - 1].close : 0;
    priceRef = {
      name: '当前价', value: fallbackClose || 0,
      dataTime: (history && history.length) ? history[history.length - 1].date : null,
      source: '日线末日收盘价（行情接口不可用，降级）',
      fetchTime: new Date().toISOString(),
      degraded: true,
    };
  }
  const authoritativePrice = priceRef.value || 0;

  // 规则一·五要素 + 规则二·TTL：把「当前价」这一标量事实落地到 data_points（来源/实际时间/获取时间齐全，5 分钟有效）。
  try {
    db.upsertDataPoint({
      symbol: normalizeSymbol(emCode),
      key: 'current_price',
      value: authoritativePrice,
      asOf: priceRef.dataTime || null,
      source: priceRef.source || 'quote',
      ttlType: 'realtime',
      extra: { degraded: !!priceRef.degraded },
    });
  } catch (e) { console.error('[DB] upsertDataPoint current_price failed:', e.message); }

  // Check local document store first (for historical reports and announcements)
  const localDocuments = getLocalDocuments(stockCode);

  // Detect company type (insurance vs product)
  const isInsurance = isInsuranceCompany(symbol, name, quote);
  console.log(`[DeepAnalysis] Company type: ${isInsurance ? 'Insurance' : 'Product'}`);

  console.log(`[DeepAnalysis] Fetching financial data for ${emCode}...`);

  // Fetch all financial data in parallel
  const [finData, shareholders, dividends] = await Promise.all([
    fetchFinancialData(emCode),
    fetchShareholders(code),
    fetchDividends(emCode),
  ]);

  // 规则一/二/三：分红原始记录落地 SQLite（五要素 + 时序，支撑边际分析）；失败不阻断主流程。
  try { persistDividends(symbol, emCode, dividends); } catch (e2) { console.error('[DeepAnalysis] persistDividends failed:', e2.message); }
  
  const { income, balance, cashflow } = finData;

  // 三规则铺开：财务模块（报告期 + 90 天时效 + 同比增速的边际）
  let financeRules = null;
  try {
    const fh = getFinanceHub(finData);
    if (fh && fh.ok) financeRules = beginSnapshot(fh);
  } catch (e) {
    console.error('[DeepAnalysis] financeHub failed:', e.message);
  }
  
  console.log(`[DeepAnalysis] Income: ${income.length}, Balance: ${balance.length}, Cashflow: ${cashflow.length}`);
  
  if (income.length === 0) {
    return { error: '无法获取财务数据', sections: [] };
  }
  
  // Compute all analysis sections
  const revenueCostData = analyzeRevenueCost(income);
  const balanceAnalysis = analyzeBalanceSheet(balance);
  const cashFlowData = analyzeCashFlow(cashflow, income, revenueCostData);
  // 东方财富 TTM 估值历史（填充当年 2026 数据空缺、修正历史 PE/PB/PS 口径），失败则回退年报口径
  let emValuation = null;
  try {
    emValuation = await fetchValuationTTM(emCode);
    console.log(`[DeepAnalysis] EastMoney TTM valuation: ${emValuation ? emValuation.series.length + ' points (' + emValuation.source + ')' : 'unavailable'}`);
  } catch (e) {
    console.error('[DeepAnalysis] fetchValuationTTM failed:', e.message);
  }
  const valuation = analyzeValuation(finData, quote, shareholders, emValuation);

  // 三规则样板：估值模块统一走 valuationHub（单一数据源 + 五要素 + 时效体检 + 变化与边际）
  // 规则一③：分析期数据锁定——快照后本次分析全程使用冻结数据，中途源更新不影响。
  let valuationRules = null;
  try {
    const hub = await getValuationHub(emCode);
    if (hub && hub.ok) {
      valuationRules = beginSnapshot({
        latest: hub.latest,
        freshness: hub.freshness,
        staleNote: hub.staleNote,
        sanity: hub.sanity,
        analysis: hub.analysis,
        shortTerm: hub.shortTerm,
        source: hub.source,
        fetchedAt: hub.fetchedAt,
      });
    }
  } catch (e) {
    console.error('[DeepAnalysis] valuationHub failed:', e.message);
  }
  // 规则一：估值模块对外只暴露这一份带血缘的数据
  if (valuationRules) valuation.rules = valuationRules;
  // 规则一/二：把估值标量（PE/PB/PS）落地 data_points（五要素 + 90 天 TTL）；失败不阻断主流程。
  try { persistValuationScalars(symbol, emCode, valuation); } catch (e2) { console.error('[DeepAnalysis] persistValuationScalars failed:', e2.message); }
  // 规则一：权威价来源可追溯（供排查；对外输出走 sections.quoteRules）
  if (priceRef) quote.__priceRef = priceRef;
  const growth = analyzeGrowth(revenueCostData);
  const dcf = calculateDCF(finData, balance, quote, shareholders);
  
  // Classify company type (growth / value / dividend / balanced) — 兜底防止整页 500
  let companyType;
  try {
    companyType = classifyCompanyType(symbol, name, quote, finData, shareholders, dividends);
    console.log(`[DeepAnalysis] Company classification: ${companyType.typeName} (${companyType.type})`);
    console.log(`[DeepAnalysis] Classification data: marketCap=${companyType.classificationData.marketCap}亿, PE=${companyType.classificationData.pe}, divYield=${companyType.classificationData.dividendYield}%, revGrowth=${companyType.classificationData.revenueGrowth}%, roe=${companyType.classificationData.roe}%`);
  } catch (e) {
    console.error('[DeepAnalysis] classifyCompanyType failed:', e.message);
    companyType = { type: 'balanced', typeName: '均衡型', typeIcon: '⚖️', description: '', focusText: '各维度均衡评估', classificationData: {}, weights: { valuation: 0.25, profitability: 0.25, growth: 0.25, health: 0.25 } };
  }

  // Audit opinion check
  const latestIncome = income[income.length - 1];
  const auditOpinion = latestIncome?.OPINION_TYPE || '';
  const auditWarning = auditOpinion && !auditOpinion.includes('标准无保留') 
    ? `⚠️ 最新一期审计意见为"${auditOpinion}"，非标准无保留意见，请重点关注！`
    : null;
  
  // Insurance-specific analysis：必须在 generateConclusion 之前拿到 P/EV、DDM，
  // 分业务趋势所需的板块构成数据（8s 超时，绝不拖垮主流程）；提前抓取以便保险分析复用
  const [segmentData] = await Promise.all([
    withTimeout(fetchSegmentData(emCode), 8000, null),
  ]);
  console.log(`[DeepAnalysis] Optional: segment=${segmentData ? 'ok' : 'null'}`);

  // 以便对保险公司压降 DCF 权重并纳入合适的估值口径。
  let insuranceAnalysis = null;
  if (isInsurance) {
    console.log(`[DeepAnalysis] Running insurance-specific analysis...`);
    try {
      insuranceAnalysis = await analyzeInsuranceCompany(emCode, symbol, name, quote, income, balance, cashflow, shareholders, dividends, segmentData);
    } catch (e) {
      console.error('[DeepAnalysis] Insurance analysis failed:', e.message);
      insuranceAnalysis = { isInsurance: true, error: e.message };
    }
  }

  // Generate valuation conclusion (with company type)
  // [20261111d] 当前价「单一权威源」闭环：此前 generateConclusion 内部用 quote?.price 独立取价，
  // 与 sections.currentPrice = priceRef 形成两套价格；行情接口降级时 quote 无 price，
  // conclusion.currentPrice 会退回 dcf.currentPrice / 0，导致前端显示旧价或「--」。
  // 这里把 authoritativePrice 注入结论入参（浅拷贝，不污染上游 quote），
  // 使 conclusion.currentPrice、EPS 反推、六只专属估值模型、股息率全部与 priceRef 同源。
  // 结论对象里保留 currentPrice 仅为兼容既有渲染契约，其值恒等于 sections.currentPrice.value。
  const conclusionQuote = Object.assign({}, quote || {}, { price: authoritativePrice });
  let conclusion;
  try {
    conclusion = await generateConclusion(dcf, valuation, growth, cashFlowData, revenueCostData, balanceAnalysis, auditOpinion, shareholders, companyType, dividends, conclusionQuote, insuranceAnalysis);
  } catch (e) {
    console.error('[DeepAnalysis] generateConclusion failed:', e.message);
    conclusion = { overallRating: '数据不足', currentPrice: authoritativePrice, methodsUsed: [], ratings: [], conclusionText: '估值结论生成失败：' + e.message, companyType: companyType.type, companyTypeName: companyType.typeName };
  }

  // 20261105j U1：筹码分布统一到锚点三（lib/chipDistribution.js 本地 CYQ，东财同款 250 日窗口+前复权），
  // 与量价判定「锚点三」同源，替换本文件原 120 日窗口/50 档/指数衰减的过时算法。
  // 流通股本 = 腾讯行情流通市值(亿)×1e8 / 权威价——与 volumeEngine.js 锚点三取法逐行一致；
  // history 日K volume 单位为「手」，与 CYQ 模块入参约定一致（getHistory 三个数据源均统一到手）。
  // 口径诚实约束：新模块不产出 50 档分布曲线/峰值价/价格区间，这些旧字段一律置 null，禁止编造数值。
  const chipDistribution = (() => {
    try {
      const fv = quote && typeof quote.circulationValue === 'number' && quote.circulationValue > 0 ? quote.circulationValue : null;
      const px = authoritativePrice > 0 ? authoritativePrice : (quote && typeof quote.price === 'number' && quote.price > 0 ? quote.price : null);
      if (!fv || !px) return null; // 流通股本或权威价不可得 → 不上报筹码，不做静默估算
      const chip = computeChipDistribution(history, fv * 1e8 / px, {});
      if (!chip) return null;
      return {
        ...chip,
        currentPrice: Math.round(px * 100) / 100,
        dataDate: (history && history.length) ? history[history.length - 1].date : null,
        // 兼容旧字段名（已核实零下游消费）：仅保留可由新模块真实推导者，不伪造
        profitRatio: chip.benefitPct,
        chartData: null, peakPrice: null, minPrice: null, maxPrice: null,
      };
    } catch (e) {
      console.error('[DeepAnalysis] chipDistribution failed:', e.message);
      return null;
    }
  })();

  // Build dividend data with net profit for comparison (Section 22)
  // dividends[].dividend is in 元, netProfit is in 亿
  const dividendData = revenueCostData.map(rc => {
    const div = dividends.find(d => d.year === rc.year);
    const divYi = div ? toYi(div.dividend) : 0; // Convert to 亿
    return {
      year: rc.year,
      netProfit: rc.netProfit,
      dividend: divYi,
      dividendPerShare: div?.dividendPerShare || 0,
      dividendRate: rc.netProfit > 0 && divYi > 0 ? Math.round(divYi / rc.netProfit * 10000) / 100 : 0,
    };
  });

  // 分红派次明细（近5年每次分红，含公告未分配）——供前端「每次/每年」柱状图
  // 来源：东方财富分红方案 RPT_SHAREBONUS_DET（fetchDividends 返回的原始每次派息记录，
  // 含董事会预案/股东大会通过等尚未实施（公告未分配）的记录，progress 字段标记进度）。
  const recentYears = revenueCostData.map(rc => rc.year);
  let maxShares = 0;
  for (const d of (dividends || [])) { const s = parseFloat(d.totalShares) || 0; if (s > maxShares) maxShares = s; }
  const dividendPayouts = (dividends || [])
    .filter(d => d.year && recentYears.includes(d.year))
    .map(d => {
      const shares = parseFloat(d.totalShares) || maxShares;
      const amountYi = toYi((parseFloat(d.dividendPerShare) || 0) * shares); // 元→亿
      const plan = d.plan || '';
      const reportDate = d.reportDate || '';
      // 复用统一阶段判定（单一展示口径，规则一）：中报/年报由 REPORT_DATE 月份决定，特别股息由 plan 决定。
      const stage = classifyDividendStage(reportDate, plan);
      const isPending = !/实施|派发|派息/.test(d.progress || ''); // 公告未分配（董事会预案/股东大会通过等）
      const sortKey = `${d.year}-${stage === '中期' ? '1' : stage === '特别' ? '2' : '9'}-${d.exDate || ''}`;
      return {
        year: d.year,
        label: dividendLabel(d.year, stage),
        amountYi: Math.round(amountYi * 100) / 100,
        perShare: d.dividendPerShare || 0,
        progress: d.progress || '',
        isPending,
        sortKey,
      };
    })
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  // 股息率趋势（近10年 + 均值±标准差参考线 + 行业对比）
  // 诚实原则：默认即为"未成功获取"状态，绝不用零值聚合伪装成功；
  // 仅在 analyzeDividendYield 真正返回成功结果时才覆盖。
  let dividendYieldData = { success: false, errorType: 'NOT_COMPUTED', error: '股息率分析未执行', reason: '股息率分析未执行', series: [], stats: null, latest: null, current: null, industry: null };
  try {
    const dy = await analyzeDividendYield(dividends, quote, symbol, name);
    if (dy && dy.success === false) {
      dividendYieldData = dy; // 函数已诚实声明失败（含 reason），原样透传
    } else {
      dividendYieldData = dy || dividendYieldData;
    }
    console.log(`[DeepAnalysis] Dividend yield: ${dividendYieldData.series ? dividendYieldData.series.length : 0} years, mean=${dividendYieldData.stats ? dividendYieldData.stats.mean : '-'}%, current=${dividendYieldData.current && dividendYieldData.current.yield != null ? dividendYieldData.current.yield : '-'}%`);
  } catch (e) {
    dividendYieldData = { success: false, errorType: 'YIELD_ANALYSIS_THREW', error: e.message, reason: '股息率分析执行异常：' + e.message, source: '东方财富分红明细 / 腾讯行情', series: [], stats: null, latest: null, current: null, industry: null, note: '股息率分析执行异常：' + e.message };
  }

  // Revenue vs market cap (Section 10, 11, 12)
  // 估值序列含当年(2026)当前 TTM 点（无年报营收），此处仅取有营收的年报口径年份，避免空值
  const marketCapData = valuation.valuationData
    .filter(v => v.revenue != null && v.revenue > 0)
    .map(v => ({
      year: v.year,
      revenue: v.revenue,
      netProfit: v.netProfit,
      netAssets: v.netAssets,
      marketCap: v.marketCap,
      isCurrent: !!v.isCurrent,
      ttm: !!v.ttm,
      isProxy: !!v.isProxy,
      netAssetsDate: v.netAssetsDate || null,
      proxyFrom: v.proxyFrom || null,
    }));

  // 研报 / 公告 / 最新财报解读：读取已存的 AI 联网总结缓存（由对应 /api/ai/* 按需生成），不在此处联网
  let aiResearch = null, aiAnnc = null, aiEarnings = null;
  try { aiResearch = readCache(symbol, '_research'); } catch {}
  try { aiAnnc = readCache(symbol, '_announcements'); } catch {}
  // [第103条 20261219] 财报解读改外部供料：唯一读取入口 readEarningsCache（只读 data/feed/earnings/）。
  // 不再读取旧 data/ai_cache/*_earnings.json；无供料/坏供料 → null，前端展示空态/错误态，不再自动触发生成。
  try { aiEarnings = readEarningsCache(symbol); } catch {}

  // 细分产品/业务毛利率（营收占比 / 成本占比 / 毛利率）
  let productGrossMargin = null;
  try {
    productGrossMargin = buildProductGrossMargin(segmentData);
  } catch (e) { console.error('[DeepAnalysis] productGrossMargin failed:', e.message); }
  
  // 前十大股东 + 机构统计（用于饼图与机构持股说明）
  let topHolders = [];
  try { topHolders = await fetchTopShareholders(emCode); } catch (e) { console.error('Top shareholders failed:', e.message); }
  const shareholderStats = buildShareholderStats(topHolders, shareholders?.totalShares || 0);

  // 规则一·透出：把「当前价」权威来源（含降级标记与来源）随响应返回，使前端/下游能识别价格是否来自降级口径（P0-1 价格口径可见性）
  // [20261111d] 前端契约：价格数值与降级状态只认 sections.currentPrice + sections.dataGaps；
  // sections.conclusion.currentPrice 仅作兼容镜像（已由 conclusionQuote 保证恒等于 priceRef.value），不得另立口径。
  const dataGaps = (priceRef && priceRef.degraded)
    ? [{ field: 'currentPrice', level: 'degraded', note: priceRef.source || '当前价来自降级口径' }]
    : [];
  // 市值对比三图当年点完整性检查：当年点若与上一年 ≥2 个财务字段整列同值，写入数据缺口（不再静默）
  try {
    const gap = marketCapGap(marketCapData);
    if (gap) dataGaps.push(gap);
  } catch (e) {
    console.error('[DeepAnalysis] marketCapData gap check failed:', e.message);
  }
  const sections = {
      // 行情三规则（当前价权威来源 + 时效 + 涨跌边际）；此前挂在 quote 对象上不会随响应返回
      quoteRules,
      // 当前价权威来源（含降级标记 + 来源文案），前端据此判断价格是否降级口径
      currentPrice: priceRef,
      // 数据缺口披露（降级/缺失项），供前端角标
      dataGaps,
      // 财务三规则（报告期 + 90 天时效 + 同比增速边际）
      financeRules,
      // 估值结论
      conclusion,
      // 公司类型分类
      companyClassification: companyType,
      // 本地资料库文档列表
      localDocuments,
      // 筹码分布
      chipDistribution,
      // 保险公司专属分析
      insuranceAnalysis,
      // Section 4: Product revenue trend
      revenueCostData,
      // Section 6: Short-term financial risk
      shortTermRisk: balanceAnalysis?.shortTermRisk,
      // Section 7: Asset composition
      assetComposition: balanceAnalysis?.assetComposition,
      totalAssets: balanceAnalysis?.totalAssets,
      goodwill: balanceAnalysis?.goodwill,
      // Section 8: Liability composition
      liabilityComposition: balanceAnalysis?.liabilityComposition,
      totalLiabilities: balanceAnalysis?.totalLiabilities,
      netAssets: balanceAnalysis?.netAssets,
      // Section 9, 13: Cash flow
      cashFlowData,
      // Section 10, 11, 12: Market cap vs fundamentals
      marketCapData,
      // Section 14: Revenue vs cost
      // (already in revenueCostData)
      // Section 15: Gross margin trend
      grossMarginTrend: revenueCostData.map(d => ({ year: d.year, grossMargin: d.grossMargin, netMargin: d.netMargin })),
      // Section 15b: 近5年 ROE 与毛利率走势（含文字解读）
      roeMarginTrend: analyzeRoeMarginTrend(revenueCostData, quote),
      // Section 16: Revenue vs expenses
      expenseData: revenueCostData.map(d => ({
        year: d.year,
        revenue: d.revenue,
        saleExpense: d.saleExpense,
        manageExpense: d.manageExpense,
        researchExpense: d.researchExpense,
        ttm: d.ttm,
      })),
      // Section 17: Growth rates
      growth,
      // Section 18: Revenue vs accounts payable
      payableData: balanceAnalysis?.netAssetsTrend.map(d => ({
        year: d.year,
        revenue: revenueCostData.find(rc => rc.year === d.year)?.revenue || 0,
        accountsPayable: d.accountsPayable,
      })) || [],
      // Section 19, 20, 21: Valuation indicators
      valuation,
      // Section 22: Dividends
      dividendData,
      // Section 22c: 每次/每年分红金额柱状图（近5年派次明细）
      dividendPayouts,
      // Section 22b: Dividend yield trend (10y + stats + industry)
      dividendYieldData,
      // Section 23: DCF valuation
      dcf,
      // Section 25: Shareholders
      shareholders,
      topShareholders: topHolders,
      shareholderStats,
      // Net assets trend
      netAssetsTrend: balanceAnalysis?.netAssetsTrend,
      // ---- 新增小节（第4/25节）----
      segmentData,                                // 第4/5节：分产品 / 分地区主营构成
      productGrossMargin,                         // 第4节补充：细分产品/业务毛利率（营收占比·成本占比·毛利率）
      // ---- 第24/25节：研报与公告改为 AI 联网总结（缓存优先，结构化抓取已弃用）----
      researchReports: [],
      announcements: [],
      researchAI: aiResearch || null,
      announcementAI: aiAnnc || null,
      earningsReport: aiEarnings || null,
    };

  // 为各分析小节附加「结论 + 论证」
  augmentSections(sections, { balanceAnalysis, companyType, dividends, quote });

  // [20261209][第 35 条 P-2 步 A] 外部观点旁挂（只读展示）
  // 边界：只写 sections.externalClaims，不写入 sections.conclusion、不改 verdict/评分字段；
  // 视图模块自带 5 交易日时效闸与 SA_CLAIMS_VIEW 开关，失败不阻断深度分析主流程。
  try {
    require('../feedClaimsView').attach({ symbol, sections }, symbol);
  } catch (e) { console.error('[DeepAnalysis] externalClaims attach failed:', e.message); }

  // 重大财务变化 AI 归因与历史留存
  // 第149条：M039/M046/M052 上游入口短路，避免 on 时触发任何变化归因 LLM
  try {
    const _g = require('../examGate');
    if (_g.localAiBlocked('M039') || _g.localAiBlocked('M046') || _g.localAiBlocked('M052')) {
      sections.changeAnalysis = { changes: [], analyses: [], hasChanges: false, skipped: true, examOutsource: true, code: 'EXAM_OUTSOURCE_ON', error: 'EXAM_OUTSOURCE_ON' };
    } else {
      const changeAnalysis = await analyzeChangesForSymbol(symbol, name, sections);
      sections.changeAnalysis = changeAnalysis;
    }
  } catch (e) {
    console.error('[DeepAnalysis] changeAnalysis failed:', e.message);
    sections.changeAnalysis = { hasChanges: false, analyses: [], error: e.message };
  }

  // 规则二·分析期数据锁定：把本次分析的完整数据冻结进 SQLite（可复现/审计），失败不影响主流程。
  const result = {
    symbol,
    name,
    market: info.market,
    exchange: info.exchange,
    companyType: isInsurance ? 'insurance' : 'product',
    companyClassification: companyType,
    localDocuments,
    auditOpinion,
    auditWarning,
    sections,
    timestamp: new Date().toISOString(),
  };

  try {
    db.saveSnapshot({
      symbol: normalizeSymbol(emCode),
      snapshotId: `${normalizeSymbol(emCode)}-${Date.now()}`,
      range: (history && history.range) || 'daily',
      payload: result,
    });
  } catch (e) { console.error('[DB] saveSnapshot failed:', e.message); }

  return result;
}

module.exports = { deepAnalysis, marketCapGap };
