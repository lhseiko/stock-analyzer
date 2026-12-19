/**
 * lib/ai/cache.js —— aiAugment 领域子模块：只读缓存层（拆分重构 202609）
 * ----------------------------------------------------------------
 * 循环依赖切割点：deepAnalysis 主流程对 readCache 的唯一依赖（原 L13 顶层 require('./aiAugment')）
 * 改为 lib/deep/pipeline.js 静态 require 本模块，加载期环消失。
 *
 * 版本常量随缓存函数迁入（版本号语义本就是「缓存门控」）：
 *   - EARNINGS_PROMPT_VERSION：readEarningsCache 门控（earnings.js 反向 require）
 *   - VALUATION_VER：readValuationCache 门控（valuation.js 反向 require）
 */
const fs = require('fs');
const path = require('path');
const { CACHE_DIR, SEMI_STATIC_TTL_MS, CACHE_TTL_MS } = require('./config');
const { flushIfMismatch } = require('./cacheVersion');
const { readEarningsFeed, normalizeEarningsSymbol } = require('../earningsFeed');
const { getVerifiedInsuranceFacts } = require('../insuranceAnalysis');

/**
 * [2-3] 只读缓存读取。
 * @param {string} symbol
 * @param {string} [suffix]
 * @param {object} [opts]
 * @param {string} [opts.cacheVersion] 若提供且与缓存中存储版本不一致 → 返回 null（flush，不返回旧值）
 * @returns {object|null}
 */
function readCache(symbol, suffix, opts) {
  const cacheFile = path.join(CACHE_DIR, `${symbol}${suffix || ''}.json`);
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (opts && opts.cacheVersion && cached && cached._cacheVersion) {
      if (flushIfMismatch(cached._cacheVersion, opts.cacheVersion)) return null;
    }
    return cached;
  } catch {
    return null;
  }
}

/**
 * [2-3] 缓存写入。必须带 cacheVersion；未提供则拒绝写入（未登记任务不得入缓存）。
 * @param {string} symbol
 * @param {string} suffix
 * @param {object} data
 * @param {string} cacheVersion
 * @returns {boolean} true=写入成功
 */
function writeCache(symbol, suffix, data, cacheVersion) {
  if (!cacheVersion) {
    console.warn('[ai/cache] writeCache 缺少 cacheVersion，拒绝写入（未登记任务不得入缓存）');
    return false;
  }
  const cacheFile = path.join(CACHE_DIR, `${symbol}${suffix || ''}.json`);
  const payload = Object.assign({}, data, { _cacheVersion: cacheVersion });
  try {
    fs.writeFileSync(cacheFile, JSON.stringify(payload, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// [第103条 20261219] 财报解读改外部供料：旧 data/ai_cache/*_earnings.json 不再读取/改写。
// 本包装只读 lib/earningsFeed（data/feed/earnings/<裸6位码>.json），把过期/验证状态如实透传；
// 保留 EARNINGS_PROMPT_VERSION 导出给旧守卫/旧数据识别（不参与新供料读取）。
// 第 08 条保险备查事实（原由模型写进缓存，现直出）：仅报告期与供料一致时附加，旧期不贴新财报。
function _insurancePeriodKey(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return '';
  const m1 = s.match(/(20\d{2})\s*年?\s*(Q[1-4]|H[12]|FY)/i);
  if (m1) return m1[1] + m1[2].toUpperCase();
  const m2 = s.match(/(20\d{2})\s*年/);
  if (!m2) return '';
  const y = m2[1];
  if (/(半年|中报|中期)/.test(s)) return y + 'H1';
  if (/(一季|第一季度|1\s*季)/.test(s)) return y + 'Q1';
  if (/(三季|第三季度|3\s*季)/.test(s)) return y + 'Q3';
  if (/(年报|年度)/.test(s)) return y + 'FY';
  return '';
}

function readEarningsCache(symbol, opts) {
  const feed = readEarningsFeed(symbol, opts);
  if (!feed) return null;
  const out = Object.assign({}, feed);
  try {
    const facts = getVerifiedInsuranceFacts(feed.symbol);
    if (facts && facts.ok && Array.isArray(facts.facts) && facts.facts.length) {
      const feedKey = _insurancePeriodKey(feed.reportPeriod);
      const factsKey = _insurancePeriodKey(facts.period);
      if (feedKey && factsKey && feedKey === factsKey) {
        out.insuranceFacts = {
          ok: true, code: facts.code, company: facts.company, period: facts.period,
          facts: facts.facts.map(f => ({ key: f.key, label: f.label, value: f.value, unit: f.unit, grade: f.grade, source: f.source })),
        };
      }
    }
  } catch (e) { console.warn('[earnings] 保险事实附加跳过:', e && e.message); }
  return out;
}

// 20260906：AI 估值 GET 只读缓存（版本+TTL 门控，不校验 factAnchor 以免打开页面拉取东财数据）。
// 供前端打开个股时自动展示已存结果；版本过期/无缓存返回 null——前端保持规则版，
// 用户点「✨ AI 估值」（force=true）才联网重算。此前 GET 走 analyzeValuation(force:false)
// 会在缓存 ver 过期时静默触发 LLM 重算：既违背单按钮口径（打开不消耗额度），失败时前端又无感知。
// 20261127a（用户裁决）：GET 侧补齐 factAnchor 门控——新财报入库后，旧 AI 结论必须失效，
// 否则会出现「规则卡已用新财报算、下面 AI 文字还是上个财报期」并存。
// 为不牺牲打开速度：路由层仅在缓存较老（≥ ANCHOR_PROBE_MS = 30 天）时才做一次锚点探测
// （探测结果按 symbol 做 6 小时内存缓存，见 ./valuationAnchor），其余场景零额外开销。
const VALUATION_TTL_MS = 120 * 24 * 60 * 60 * 1000; // 20261126d：估值复用窗口（原 SEMI_STATIC_TTL_MS = 30 天）
const ANCHOR_PROBE_MS = 30 * 24 * 60 * 60 * 1000;   // 缓存超过此龄才触发事实锚点探测

/**
 * 读 AI 估值缓存。
 * @param {string} symbol
 * @param {{anchor?: string|null}} [opts] anchor = 当前本地财报最新报告期；给出且缓存锚点不同 → 判失效
 * @returns {object|null} 含 frozen / frozenReason（冻结结论不受 TTL 约束，只受财报锚点约束）
 */
function readValuationCache(symbol, opts) {
  const cacheFile = path.join(CACHE_DIR, `${symbol}_valuation.json`);
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!cached || cached.ver !== VALUATION_VER) return null;
    // 财报锚点门控：只在「调用方给出当前锚点」且「缓存自带锚点」时才判定，缺一不判（避免误杀）
    if (opts && opts.anchor && cached.factAnchor && String(cached.factAnchor) !== String(opts.anchor)) {
      console.log(`[AI 估值缓存] ${symbol} 财报期已变（缓存 ${cached.factAnchor} → 当前 ${opts.anchor}），判失效`);
      return null;
    }
    const view = {
      symbol: cached.symbol, stockName: cached.stockName, industry: cached.industry,
      content: cached.content, date: cached.date, model: cached.model, mode: cached.mode,
      localDataUsed: cached.localDataUsed, factAnchor: cached.factAnchor, ver: cached.ver,
      frozen: !!cached.frozen, frozenReason: cached.frozenReason || '',
    };
    // 冻结结论：财报期未变即长期有效，不看 TTL
    if (view.frozen) return view;
    if (Date.now() - new Date(cached.date).getTime() >= VALUATION_TTL_MS) return null;
    return view;
  } catch { return null; }
}

// [20261118c] 深度分析页「全卡片总结」只读缓存（任务卡 #028）：打开页面不耗额度，
// stale = 提示词版本过期，expired = 超过 7 天 TTL；另带 digestHash 供前端判断卡片数据是否已变化。
function readDeepSummaryCache(symbol) {
  const cached = readCache(normalizeEarningsSymbol(symbol), '_deep_summary');
  if (!cached) return null;
  if (cached.promptVersion !== DEEP_SUMMARY_VERSION) cached.stale = true;
  const t = cached.date ? new Date(cached.date).getTime() : 0;
  cached.stale = !!cached.stale;
  cached.expired = !t || !isFinite(t) || (Date.now() - t >= CACHE_TTL_MS);
  return cached;
}

// ---------- 缓存版本常量（随对应 read*Cache 迁入，语义为「缓存门控」） ----------

// prompt 有变时递增此版本号，使旧缓存自动失效重拉（避免 7 天 TTL 内继续展示旧解读口径）
const EARNINGS_PROMPT_VERSION = '20261202b'; // 20261202b：按用户 2026-12-02 20:31 裁决改为单一权威值——备查库升 2026Q3（NBV 309.87 / 综合成本率 95.6 / 非年化综合投资收益率 2.3，均核自三季报原文 P7/P6/P12）、提示词禁止并列检索值；强制失效 20261202a 的双轨正文缓存。20261202a：第 08 条财报解读数据打通——注入已核实/已交叉核对/未核实三档保险事实块（NBV/综合成本率/投资收益率）、earnings.js 提示词 :56 增 cross 档白名单与 :71 数值边界措辞调整、检索词 :680 补新业务价值/综合成本率/综合投资收益率/归母营运利润、twoRoundGap 同步补保险指标；强制失效旧缓存，触发 1 次真实重生成。20261023h：修复「最新报告期窗口」——三季报 10 月披露即取，不再等到 11 月（原 getLatestPartialQuarterDates 按月份 q=2 只请求 03-31/06-30，导致三季报已出仍解读半年报，用户 2026-10-23 洲明科技 300232 报障）；同时强制失效旧的中报缓存，前端无 summary 时自动触发重新解读。20260909i：中报环比口径改为「Q2单季 vs Q1单季」（严禁「上半年累计 vs 上一年年报」跨口径比较）；强制逐条「已核实/未核实」来源标注；雪球/股吧/论坛/自媒体降级（禁止作为数字依据）；注入系统确定性核算的单季事实块。20260906c：恢复详细 8 维度输出（用户分工：深度分析卡=详细解读），保留 ≤1000 字精简提炼；行情判断小卡改为只引用 verdict 精简结论（sameDayJudgment 侧）。20260906b（4 行极简版）废弃。20260906a：取消 800 字上限。20260904c：修正 reportPeriod 提取 + summary 无条件剥离「报告期/标的」行；联网 AI 主路径 + 身份确认（防串公司）保持不变

// 缓存版本：v4=三表全注入+财报解读复用（旧缓存含 AI 自搜错误数据，强制失效重算）；v3=本地事实+规则模型交叉验证
const VALUATION_VER = 'v4';

// 全卡片总结提示词版本（任务卡 #028 首版）：变更输出结构/取数口径时递增，旧总结随即标记 stale
const DEEP_SUMMARY_VERSION = '20261118a';

module.exports = { EARNINGS_PROMPT_VERSION, VALUATION_VER, DEEP_SUMMARY_VERSION, VALUATION_TTL_MS, ANCHOR_PROBE_MS, readCache, writeCache, readEarningsCache, normalizeEarningsSymbol, _insurancePeriodKey, readValuationCache, readDeepSummaryCache };
