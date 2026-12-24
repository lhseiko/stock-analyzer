/**
 * AI / 妙想 / 行业指数 / 产品图片 路由（20260906 自 server.js 拆出·第一阶段）
 * ----------------------------------------------------------------------------
 * 仅做路由搬运：处理器主体与 server.js 原实现逐字一致，输出格式零变化。
 * 挂载方式：server.js 中 app.use(aiRoutes)（路由内部保留完整 /api 前缀路径）。
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const {
  analyzeMarketOverview, publicConfig, loadConfig, saveConfig, augmentStock,
  analyzeAspects, readCache, analyzeCompanyDeep, analyzeValuation,
  analyzeResearchReports,
  analyzeAnnouncements, analyzeIndustryIndex,
  readIndustryIndexCache, readEarningsCache,
} = require('../lib/aiAugment');
const { readEarningsFeedDetailed } = require('../lib/earningsFeed');
const factStore = require('../lib/factStore');
const mx = require('../lib/miaoxiang');
const { getIndustryIndexHistory } = require('../lib/industryIndexHistory');
const { getSectorMarketCapHistory } = require('../lib/sectorMarketCapHistory');
const { resolveStockSectorLevels } = require('../lib/stockSectorLevels');
const { getIndustryProsperity } = require('../lib/industryProsperity');
const { findPython } = require('../lib/pyRuntime');
// 20260913d：行业指数运行状态侧车（running/error）与僵死阈值。
// 直接 require 子模块，不经 aiAugment 门面 —— 门面导出基线（24 键）受 scripts/export-snapshot.js 守卫，不得增删。
const { readIndustryIndexState, STALE_RUNNING_MS } = require('../lib/ai/market');
// 20261209：行业分析卡片改为「外部研究」内容优先（data/industry-analysis/<code>.json）
const { loadDeskAnalysis } = require('../lib/industryDeskAnalysis');
// [第73条] 只读缓存时效契约唯一出站口（三态：success=可显示 / expired=时效标记 / unavailable=无内容）。
//   【红线】过期只标记、内容保留，绝不自动重新生成。
const { serveReadonlyCache, generatedAtOf } = require('../lib/ai/freshness');
// [第73条] 财报期锚点探测门槛（与 AI 估值 GET 同一常量，避免两套阈值）
const { ANCHOR_PROBE_MS } = require('../lib/ai/cache');

const router = express.Router();

// 首页大盘/板块 AI 解读（滚动字幕）
// [第73条·白名单豁免] 本接口已有「按当前交易日 asOfTradingDate 比对 + 4h TTL」门控（lib/ai/market.js:34-48），
//   跨交易日即返回 success:false，不存在「旧解读冒充当日」的路径；不接 freshness 闸，避免两套时效口径打架。
router.get('/api/ai/market-overview', async (req, res) => {
  try {
    const cached = await analyzeMarketOverview({ data: null, force: false, readOnly: true });
    res.json(cached || { success: false, cached: false });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/ai/market-overview', async (req, res) => {
  try {
    const { data, force } = req.body || {};
    const result = await analyzeMarketOverview({ data, force: !!force });
    // 20261024m：无论本次是「新生成」还是「命中缓存」，只要 success 就 upsert 到「大盘记录」。
    // 旧逻辑 `cached !== true` 会漏掉「缓存已存在但从未落盘」的情况（用户 16:24 报障：点了 AI 解读
    // 仍没进大盘记录——正是命中了 16:08 旧缓存而被跳过）。upsert 幂等，同一交易日只更新不重复。
    if (result && result.success) {
      try {
        const dailyReview = require('../lib/dailyMarketReview');
        const { asOfTradingDate } = require('../lib/cnTradingCalendar');
        const { localDate } = require('../lib/localDate');
        const date = result.asOfTradingDate || asOfTradingDate(localDate());
        const saved = dailyReview.saveMarketReviewNote({ date, data: data || {}, ai: result });
        if (saved && saved.saved) result.savedToNotes = true;
      } catch (e) {
        console.warn('[AI] 写入大盘记录失败:', e && e.message ? e.message : e);
      }
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// AI 联网资料补全（需用户自行配置带联网搜索的大模型 API Key）
router.get('/api/ai/config', (req, res) => {
  res.json(publicConfig(loadConfig()));
});

router.post('/api/ai/config', (req, res) => {
  try {
    // 20260902d：双模型配置。旧前端只传 model，视为「联网模型」以保持兼容。
    // 20260903n：新增 volc/baidu 搜索通道凭据（searchMode = builtin|mcp|volc|baidu）。
    const {
      provider, apiKey, model, modelWeb, modelLocal, modelBackup, useCustomProtocol, searchMode,
      volcApiKey, volcModel, baiduApiKey,
    } = req.body || {};
    const saved = saveConfig({
      provider,
      apiKey,
      model,
      modelWeb: modelWeb || model,
      modelLocal,
      modelBackup,
      useCustomProtocol,
      searchMode,
      volcApiKey,
      volcModel,
      baiduApiKey,
    });
    const cfg = saved && saved.config ? saved.config : saved;
    const warnings = [];
    // 20261126b：不兼容组合提示（只提示、不改行为）。
    // 阿里 MCP 复用主 Key，而主 Key 随服务商变化：非 qwen 服务商拿不到百炼 Key，
    // 该通道会因缺 Key 降级为纯推理（不会真去 401 打阿里）。
    if (cfg.searchMode === 'mcp' && cfg.provider !== 'qwen') {
      const label = (cfg.profiles && cfg.profiles[cfg.provider] && cfg.profiles[cfg.provider].label) || cfg.provider;
      warnings.push(`搜索方式「阿里百炼 MCP」只认百炼 Key，当前服务商是「${label}」，该通道会降级为纯推理；要用阿里搜索请把服务商切回通义千问，或把搜索方式改成火山/百度`);
    }
    // 第130条 S4：配置隔离/审计 warning 合并进响应顶层 warnings（仅警告码与字段名，无密钥/配置原文）
    if (saved && Array.isArray(saved.warnings)) warnings.push(...saved.warnings);
    res.json({ success: true, config: cfg, warnings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/ai/augment', async (req, res) => {
  try {
    const { symbol, stockName, industry, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await augmentStock({ symbol, stockName, industry, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// AI 联网分析个股亮点 / 雷点（结构化，可自动写入个股笔记）
router.post('/api/ai/aspects', async (req, res) => {
  try {
    const { symbol, stockName, industry, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeAspects({ symbol, stockName, industry, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 只读缓存接口：打开个股页时自动拉取已存的 AI 补全 / 亮点雷点（不联网、不限 TTL）
router.get('/api/ai/augment/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // [第73条] 过时效闸：90 天上限（Q1★；augment 缓存无 factAnchor 字段，锚点判据自动跳过=缺一不判）
  return serveReadonlyCache(res, { policyKey: 'ai.augment', payload: readCache(symbol, '') });
});

router.get('/api/ai/aspects/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // [第73条] 过时效闸：90 天上限（Q1★，同 ai.augment 族）
  return serveReadonlyCache(res, { policyKey: 'ai.aspects', payload: readCache(symbol, '_aspects') });
});

// 公司深度分析（CFA 统一框架 · 20260914f）：合并原「公司综合介绍/供应链与成本/主要产品&客户」三模块为单一分析
// 输出七段：①一句话定位与投资摘要 ②基本面画像 ③供应链与成本 ④客户与竞争 ⑤跨模块联动 ⑥风险提示 ⑦来源/缺失说明
router.post('/api/ai/company-deep', async (req, res) => {
  try {
    const { symbol, stockName, industry, force, companyName, companyType } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeCompanyDeep({ symbol, stockName, industry, force: !!force, companyName, companyType });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// 估值大模型（提示词驱动，读取 prompts/valuation-system.md）：AI 联网估值
router.post('/api/ai/valuation', async (req, res) => {
  try {
    const { symbol, stockName, industry, force, companyName } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeValuation({ symbol, stockName, industry, force: !!force, companyName });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// 20260908：个股专属估值模型（确定性计算，无 LLM 参与）。
// 20260909l：闸门从硬编码 601318 改为 hasDedicatedValuation 动态判定（平安/圣湘/海天/士兰/华安/长江/麦捷/电气风电/券商）；
// 本端点同步计算实现仍仅 601318 平安——其余专属股结果统一走 /api/ai/valuation/:symbol 的 analyzeValuation 专属分支。
router.get('/api/valuation/model/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').trim().replace(/^(sh|sz|bj)/i, '');
    const { hasDedicatedValuation } = require('../lib/ai/valuation');
    if (!hasDedicatedValuation(symbol)) {
      return res.json({ ok: false, error: 'NO_MODEL', message: `该标的暂无专属估值模型` });
    }
    if (symbol !== '601318') {
      return res.json({ ok: true, dedicated: true, message: '该标的拥有专属确定性估值模型，结果请走 /api/ai/valuation/:symbol 获取' });
    }
    const paModel = require('../lib/valuation/pingAn601318.js');
    const cfg = paModel.loadInputs();
    if (!cfg) return res.json({ ok: false, error: 'NO_INPUTS', message: '缺少输入配置 data/valuation/601318.json' });
    // 现价跟随实时行情（唯一随时间变化的输入；其余为财报锁死值）
    // 20261001a：原 require('../lib/quoteService') 是死引用（该模块不存在），实时价从未生效过；
    // 改走 lib/stockData.getQuote（与 lib/ai/valuation.js 同源），getQuote 为 async 需 await。
    try {
      const { getQuote } = require('../lib/stockData');
      if (typeof getQuote === 'function') {
        const q = await getQuote('sh601318');
        const px = q && (q.price != null ? q.price : (q.latest && q.latest.price));
        if (px) cfg.inputs.P = Object.assign({}, cfg.inputs.P, { value: px, source: '实时行情' });
      }
    } catch (e) { /* 取不到实时价则用配置文件中的收盘价 */ }
    res.json(paModel.compute(cfg));
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 券商分类 + 估值（确定性：分类见 lib/brokerClassification，估值见 lib/brokerValuation）
router.post('/api/broker/classify', (req, res) => {
  try {
    const { classify } = require('../lib/brokerClassification');
    const { metrics } = req.body || {};
    if (!metrics) return res.status(400).json({ ok: false, error: 'NO_METRICS', message: '缺少 metrics（6 核心指标）' });
    res.json(classify(metrics));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
router.post('/api/broker/valuation', (req, res) => {
  try {
    const { classifyAndValue } = require('../lib/brokerValuation');
    const { metrics, valuationInputs } = req.body || {};
    if (!metrics) return res.status(400).json({ ok: false, error: 'NO_METRICS', message: '缺少 metrics（6 核心指标）' });
    res.json(classifyAndValue(metrics, valuationInputs || {}));
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/api/ai/valuation/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').trim();
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const bare = symbol.replace(/^(sh|sz|bj)/i, '');
    // 20260909l：专属确定性估值标的（601318/圣湘/海天/士兰/华安/长江/麦捷/电气风电/券商）一律优先实时计算——
    // 根因修复：旧顺序「先缓存后专属」会让专属模型上线前遗留的 AI 自由发挥旧缓存被命中
    // （电气风电 688660：20260909h 上线 DCAVM 时未删 2026-09-06 旧缓存，打开页面下卡显示旧 AI 文本
    // 区间 3.00~5.20，与上卡 DCAVM 确定性 5.39~9.62 不一致）。专属股打开页面即确定性计算
    // （无 LLM、不消耗额度），模型失败时也不回落旧 AI 文本——返回 cached:false，前端保持规则版结论。
    const { hasDedicatedValuation } = require('../lib/ai/valuation');
    if (hasDedicatedValuation(bare)) {
      try {
        const r = await analyzeValuation({ symbol: bare });
        if (r && r.dedicated) return res.json(r);
      } catch (e) { /* 失败 → 下方 cached:false，绝不回落旧 AI 文本缓存 */ }
      return res.json({ success: false, cached: false, dedicated: true });
    }
    // 20260906：非专属股 GET 纯只读——仅返回有效缓存，绝不自动联网重算。
    // 20261127a（用户裁决）：补 factAnchor 门控——新财报入库后旧 AI 结论必须失效。
    // [第73条·白名单豁免] 本接口不接 freshness 闸：它已有更强的两道门控——
    //   ① 120 天 TTL + 财报期锚点（readValuationCache，20261127a 用户裁决产物，禁区不动）；
    //   ② 锚点不符直接 success:false，前端回落规则卡（估值有替代内容，与文本卡语义不可移植）。
    // 为不拖慢打开速度：只有「缓存已超过 ANCHOR_PROBE_MS（30 天）」时才探测一次当前财报期
    // （探测结果按 symbol 缓存 6 小时，见 lib/ai/valuationAnchor.js）；其余情况零额外开销。
    const { readValuationCache } = require('../lib/aiAugment');
    const { ANCHOR_PROBE_MS } = require('../lib/ai/cache');
    const cached = readValuationCache(symbol);
    if (cached) {
      const age = Date.now() - new Date(cached.date).getTime();
      if (age >= ANCHOR_PROBE_MS) {
        let anchor = null;
        try { anchor = await require('../lib/ai/valuationAnchor').getFactAnchor(bare); } catch (e) { anchor = null; }
        const rechecked = readValuationCache(symbol, { anchor });
        if (!rechecked) {
          console.log(`[AI 估值] ${symbol} 缓存因财报期变化失效，前端回落到规则版`);
          return res.json({ success: false, cached: false, expiredByAnchor: true });
        }
        return res.json({ success: true, ...rechecked, cached: true });
      }
      return res.json({ success: true, ...cached, cached: true });
    }
    res.json({ success: false, cached: false });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// 公司深度分析：GET 纯只读（仅返回有效缓存，不自动联网）；用户点「✨ AI 联网获取」才 POST 重算
// [第73条] 过时效闸：90 天上限 + 财报期锚点（companyDeep 缓存自带 factAnchor）。
//   锚点探测只在「缓存已超过 ANCHOR_PROBE_MS=30 天」时做一次（与估值 GET 同款做法，常态零开销）。
router.get('/api/ai/company-deep/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  const cached = readCache(symbol, '_companyDeep');
  let anchor = null;
  const bornAt = generatedAtOf(cached);
  if (cached && bornAt && (Date.now() - bornAt) >= ANCHOR_PROBE_MS) {
    try {
      const { getFactAnchor } = require('../lib/ai/valuationAnchor');
      anchor = await getFactAnchor(symbol.replace(/^(sh|sz|bj)/i, ''));
    } catch (e) { anchor = null; }
  }
  return serveReadonlyCache(res, { policyKey: 'ai.company-deep', payload: cached, anchor });
});
// 产品图片本地服务（仅允许白名单扩展名，防目录穿越）
const PRODUCT_IMG_DIR = path.join(__dirname, '..', 'data', 'ai_cache', 'img');

// 研报 · AI 联网总结（近一年券商研报观点与评级）
router.post('/api/ai/research', async (req, res) => {
  try {
    const { symbol, stockName, industry, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeResearchReports({ symbol, stockName, industry, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.get('/api/ai/research/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // [第73条] 过时效闸：90 天（Q1★ 慢变量）
  return serveReadonlyCache(res, { policyKey: 'ai.research', payload: readCache(symbol, '_research') });
});
// 公告 · AI 联网总结（近一年增持/减持/回购/高管/立案/诉讼）
router.post('/api/ai/announcements', async (req, res) => {
  try {
    const { symbol, stockName, industry, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeAnnouncements({ symbol, stockName, industry, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.get('/api/ai/announcements/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // [第73条] 过时效闸：90 天（Q1★ 慢变量）
  return serveReadonlyCache(res, { policyKey: 'ai.announcements', payload: readCache(symbol, '_announcements') });
});
// 本地事实库预热（20260903f 降费）：自选股打开时静默预下载研报/公告/概况/主营到 SQLite，
// 后续 AI 分析走不联网模型纯推理，不产生联网搜索费用
router.post('/api/ai/prefetch-facts', async (req, res) => {
  try {
    const { symbol, stockName } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await factStore.prefetchFacts({ symbol, stockName });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// 最新财报解读 · 已改为「外部供料」（第 103 条，2026-12-19）：
// POST 固定 410，不再调用模型 / 检索 / 写缓存；外部 AI 按 docs/earnings-feed-供料模板.md 写 data/feed/earnings/<代码>.json。
router.post('/api/ai/earnings', (req, res) => {
  return res.status(410).json({
    success: false,
    error: 'EXTERNAL_FEED_ONLY',
    message: '财报解读已改为外部供料，工作台不再生成或改写该内容；请按 docs/earnings-feed-供料模板.md 写入 data/feed/earnings/<6位代码>.json 后刷新读取。',
  });
});
// GET 只读外部供料（唯一读取入口 lib/earningsFeed；无/坏分别 NO_FEED/BAD_FEED，不 500、不曝路径）。
router.get('/api/ai/earnings/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  const detail = readEarningsFeedDetailed(symbol);
  if (!detail.ok) {
    const missing = detail.problems.length === 1 && detail.problems[0].code === 'file-missing';
    return res.json({
      success: false, cached: false, unavailable: true,
      error: missing ? 'NO_FEED' : 'BAD_FEED',
      problems: missing ? [] : detail.problems,
      policyKey: 'ai.earnings',
    });
  }
  // [第73条] 过时效闸：7 天（沿用 ai.earnings policy，不自动重算，过期只标记内容保留）。
  return serveReadonlyCache(res, {
    policyKey: 'ai.earnings',
    payload: detail.feed,
    hasContent: !!(detail.feed && (detail.feed.summary || detail.feed.reportPeriod)),
    extra: { feedSchemaVersion: detail.feed.feedSchemaVersion, supplier: detail.feed.supplier, asOf: detail.feed.asOf },
  });
});

// 全卡片总结（任务卡 #028）：POST 按需生成（消耗一次额度），GET 只读缓存（打开页面不耗额度）
const { analyzeDeepSummary } = require('../lib/ai/deepSummary');
const { readDeepSummaryCache } = require('../lib/ai/cache');
router.post('/api/ai/deep-summary', async (req, res) => {
  try {
    const { symbol, stockName, digest, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeDeepSummary({ symbol, stockName, digest, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.get('/api/ai/deep-summary/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // [第79条 B] 补读缓存：原 handler 直接用了未声明的 `cached`（ReferenceError → GET 必然 500，
  //   已生成的总结在页面初始 payload 不带 summary 时读不出来）。`readDeepSummaryCache` 在 :364 已 import、此前从未调用。
  //   形状对齐：返回体字段（summary / reportPeriod / date / stale / expired）由 serveReadonlyCache 原样展开，与下游读法一致。
  const cached = readDeepSummaryCache(symbol);
  // [第73条] 过时效闸：7 天。无 summary 即无内容（原逻辑就是「没有 summary 不给」）。
  return serveReadonlyCache(res, {
    policyKey: 'ai.deep-summary',
    payload: cached,
    hasContent: !!(cached && cached.summary),
  });
});

// [20261214c 第66条] 资金量能页「本卡总结」：两阶段（逐卡解读 → 整页整合）。
// 只有用户打开资金量能页且无新鲜缓存时才 POST 生成；GET 只读缓存，不耗额度。
const { analyzeCapitalCardSummary, CAPITAL_CARD_SUMMARY_VERSION, _readCache: readCapitalCardSummaryCache } = require('../lib/ai/capitalCardSummary');
router.post('/api/ai/capital-card-summary', async (req, res) => {
  try {
    const { symbol, stockName, cards, context, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeCapitalCardSummary({ symbol, stockName, cards, context, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// [第73条] 本接口是事故现场（601318 旧总结冒充当日结论）：当日驱动类，跨自然日即过期 + 输入指纹叠加。
//   ?cardsHash= 是「按当前输入精确索取」语义：传了且与缓存不符 → 无内容（hash-mismatch）；
//   不传（常规打开）→ 有内容但标 input-changed，前端只加黄条，绝不自动重生成。
router.get('/api/ai/capital-card-summary/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  const cached = readCapitalCardSummaryCache(symbol);
  const qHash = req.query && req.query.cardsHash ? String(req.query.cardsHash) : '';
  return serveReadonlyCache(res, {
    policyKey: 'ai.capital-card-summary',
    payload: cached,
    hasContent: !!(cached && cached.overall),
    // 旧提示词口径的结论不当最新展示（71 条同款：版本不符即弃）
    versionOk: !cached || cached.promptVersion === CAPITAL_CARD_SUMMARY_VERSION,
    fingerprint: qHash || null,
    strictHash: !!qHash,
  });
});

// [20261217a 第93条] 技术面页「技术面总结」：两阶段（12 卡逐卡解读 → 一段整页总结）。
// POST 仅在用户点「生成/重新生成」时调用；GET 只读缓存，不耗额度。provider 硬闸在 analyze 内（仅 qwen / 阿里百炼）。
const {
  analyzeTechCardSummary,
  TECH_CARD_SUMMARY_VERSION,
  _readCache: readTechCardSummaryCache,
} = require('../lib/ai/techCardSummary');
router.post('/api/ai/tech-card-summary', async (req, res) => {
  try {
    const { symbol, stockName, cards, context, force } = req.body || {};
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL', message: '缺少股票代码' });
    const data = await analyzeTechCardSummary({ symbol, stockName, cards, context, force: !!force });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// [第73条] 只读缓存三态：不带 hash（一期常规打开）→ 新鲜/跨自然日过期保留旧内容；
//   ?cardsHash= 保留「按当前输入精确索取」strict 能力（二期前端启用，一期不传）。
router.get('/api/ai/tech-card-summary/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  const cached = readTechCardSummaryCache(symbol);
  const qHash = req.query && req.query.cardsHash ? String(req.query.cardsHash) : '';
  return serveReadonlyCache(res, {
    policyKey: 'ai.tech-card-summary',
    payload: cached,
    hasContent: !!(cached && cached.overall),
    versionOk: !cached || cached.promptVersion === TECH_CARD_SUMMARY_VERSION,
    fingerprint: qHash || null,
    strictHash: !!qHash,
  });
});

// ========== 东方财富「妙想」数据（股东户数 / 机构评级 / 业绩预告 / 龙虎榜 / 资讯）==========
// 开始授权：返回 authUrl 供用户扫码/打开授权；已授权则直接 authed
router.get('/api/miaoxiang/auth', async (req, res) => {
  try {
    const r = await mx.startAuth();
    res.json(r);
  } catch (e) {
    res.status(500).json({ authed: false, error: e.message });
  }
});
// 查询授权状态：pending 已完成则落盘 key
router.get('/api/miaoxiang/auth/status', async (req, res) => {
  try {
    const r = await mx.getAuthStatus();
    res.json(r);
  } catch (e) {
    res.status(500).json({ authed: false, error: e.message });
  }
});
// 结构化取数（股东户数 / 评级 / 业绩预告 / 龙虎榜 等）
router.post('/api/miaoxiang/data', async (req, res) => {
  try {
    const { query } = req.body || {};
    if (!query || !query.trim()) return res.status(400).json({ error: 'NO_QUERY', message: '缺少查询语句' });
    const r = await mx.searchData(query.trim());
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// 资讯 / 研报 / 公告聚合
router.post('/api/miaoxiang/news', async (req, res) => {
  try {
    const { query } = req.body || {};
    if (!query || !query.trim()) return res.status(400).json({ error: 'NO_QUERY', message: '缺少查询语句' });
    const r = await mx.searchNews(query.trim());
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// 手动保存 apiKey（桌面用户无法扫码时，到 mxClaw 复制后粘贴）
router.post('/api/miaoxiang/apikey', async (req, res) => {
  try {
    const key = (req.body && req.body.apiKey || '').trim();
    if (!key) return res.status(400).json({ ok: false, error: 'apiKey 为空' });
    mx.saveKey(key);
    mx.clearPending();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 行业板块指数：AI 联网结构化获取（按行业代码缓存，跨个股共享）
router.post('/api/ai/industry-index', async (req, res) => {
  try {
    const { symbol, industry, induName, induCode } = req.body || {};
    if (!symbol && !industry && !induCode) {
      return res.status(400).json({ success: false, error: 'NO_INPUT', message: '缺少行业信息' });
    }
    // 20261209：该股已有外部研究卡片时不触发 AI 联网，避免白跑一次调用后又被外部内容盖住
    const desk = loadDeskAnalysis(symbol);
    if (desk) return res.json(Object.assign({}, desk, { skippedAi: true }));
    const data = await analyzeIndustryIndex({ symbol, industryName: industry, induName, induCode, force: true, background: true });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.get('/api/ai/industry-index/:symbol', (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
  // 20261209：先查 symbol 级「外部研究」文件；命中则直接返回，回退才走 AI 缓存
  const desk = loadDeskAnalysis(symbol);
  if (desk) return res.json(desk);
  const { induCode, induName, industry } = req.query;
  // 优先用东方财富行业代码定位缓存，否则退回行业名
  const cacheName = industry || induName;
  const cached = readIndustryIndexCache(induCode, cacheName);   // 主缓存 = 最近一次成功结果（永不被 running/error 覆盖）
  const state = readIndustryIndexState(induCode, cacheName);    // 侧车 = running / error
  const running = !!(state && state.status === 'running' && (Date.now() - (Number(state.startedAt) || 0)) < STALE_RUNNING_MS);
  const lastError = (state && state.status === 'error') ? String(state.message || '') : '';

  // ① 只要有成功内容就优先返回（即使后台正在刷新、或上次刷新失败）——彻底消除"打开页面内容消失"
  // [第73条] 有内容分支过时效闸：1 天（跨自然日即过期，指数点位时效性强）。
  //   extra 显式带 status='done'/hasContent=true：前端按 status 渲染，不靠 success 判有无内容。
  if (cached && cached.status === 'done') {
    return serveReadonlyCache(res, {
      policyKey: 'ai.industry-index',
      payload: cached,
      extra: { hasContent: true, status: 'done', refreshing: running, lastError },
    });
  }
  // ②–④ 是「无内容」态（后台生成中 / 上次失败 / 从未生成），本就没有可冒充最新结论的旧内容，
  //   保留既有 status 契约不动（前端轮询依赖 status），故不过 freshness 闸。
  // ② 无内容 + 正在后台生成
  if (running) {
    return res.json({ success: true, cached: false, hasContent: false, status: 'running', startedAt: state.startedAt });
  }
  // ③ 无内容 + 上次失败
  if (state && state.status === 'error') {
    return res.json({ success: true, cached: false, hasContent: false, status: 'error', message: lastError || 'AI 获取失败', at: state.at });
  }
  // ④ 从未生成过
  return res.json({ success: false, cached: false, hasContent: false });
});

// 行业指数历史行情（同花顺行业指数日线 OHLC，供行业分析页 K 线走势）
router.get('/api/industry-index-history/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').trim();
    const { industry, induName, days } = req.query;
    const industryName = (industry || induName || '').trim();
    if (!industryName) {
      return res.status(400).json({ success: false, error: 'NO_INDUSTRY', message: '缺少行业名称' });
    }
    const data = await getIndustryIndexHistory(industryName, {
      days: Math.min(Math.max(parseInt(days, 10) || 250, 30), 500),
      pythonPath: findPython(),
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 板块成分股总市值「合计」日频走势（20260913d 新增）
// 供行业分析页「板块总市值走势」卡片：BK 板块全部成分股总市值合计 + 当前个股自身市值对比。
// 与 /api/stock-market-cap-history 同源（东方财富TTM），口径一致。
router.get('/api/sector-market-cap-history/:sectorCode', async (req, res) => {
  try {
    const sectorCode = String(req.params.sectorCode || '').trim();
    if (!sectorCode) return res.status(400).json({ success: false, error: 'NO_SECTOR' });
    const { name, benchmark, benchmarkName, days, force } = req.query;
    const data = await getSectorMarketCapHistory(sectorCode, {
      sectorName: (name || '').trim(),
      benchmark: (benchmark || '603288').trim(),
      benchmarkName: (benchmarkName || '').trim(),
      days: Math.min(Math.max(parseInt(days, 10) || 250, 30), 1000),
      force: force === '1' || force === 'true',
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 个股所属「申万一级/二级/三级」行业板块解析（20260916 新增）
// 供行业分析页「板块总市值走势」统一模板：每只个股分别与所属一级/二级/三级行业板块做市值走势比对（三张图）。
router.get('/api/stock-sector-levels/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').trim();
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
    const { name, force } = req.query;
    const data = await resolveStockSectorLevels(symbol, {
      name: (name || '').trim(),
      force: force === '1' || force === 'true',
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 行业景气度（20260920a 新增）
// 供个股页「行业分析」tab 下方独立卡片：个股所属**申万二级行业**内全部公司的
// 「总营收（TTM 滚动12个月合计）」vs「总市值（报告期末合计）」双坐标走势对比。
// 数据源：东方财富业绩报表 RPT_LICO_FN_CPD（按 PUBLISHNAME=申万二级行业名 全量汇总）
//        + 东方财富估值明细 RPT_VALUEANALYSIS_DET（按 BOARD_NAME 同行业口径）
//        + 板块成分股（行业公司总数）。口径已在 lib/industryProsperity.js 内逐项标注。
router.get('/api/industry-prosperity/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol || '').trim();
    if (!symbol) return res.status(400).json({ success: false, error: 'NO_SYMBOL' });
    const { name, force, periods } = req.query;
    const data = await getIndustryProsperity(symbol, {
      name: (name || '').trim(),
      force: force === '1' || force === 'true',
      periods: parseInt(periods, 10) || undefined,
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 产品图片本地服务（仅允许白名单扩展名，防目录穿越）
router.get('/api/ai/img/:file', (req, res) => {
  try {
    const file = String(req.params.file || '');
    if (!/^[\w\-]+\.(jpg|jpeg|png|webp)$/i.test(file)) return res.status(400).end();
    const fpath = path.join(PRODUCT_IMG_DIR, file);
    if (!fs.existsSync(fpath)) return res.status(404).end();
    const ext = file.split('.').pop().toLowerCase();
    const ct = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', ct);
    res.sendFile(fpath);
  } catch (e) {
    res.status(500).end();
  }
});

module.exports = router;
