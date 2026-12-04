/**
 * lib/ai/modelPolicy.js — 全站 AI 模型使用规范（20261126a · 任务卡 #054）
 * ==================================================================================
 * 背景：20 个 AI 调用点原本靠各处手写 pickModelFor(cfg,'web'/'local') 决定模型，
 *   写错不报错、只在账单上体现。实测「个股复盘」「大盘复盘」两处任务已明确
 *   webSearch:false（纯本地数据推理），却仍取 modelWeb，白耗联网模型额度。
 *
 * 规范（完整版见 docs/ai-model-policy.md）：
 *   判据A 本地无源 —— 数据工作台采集不到（公告/研报/股吧/官方统计/可比公司），必须检索；
 *   判据B 需外部共识 —— 判断「市场是否已定价/已被预期」，本地数据无法回答。
 *   两条都不命中 → needsWeb:false，用 modelLocal，禁止开搜索（local-first）。
 *
 * 本文件只做「纯策略」：不发起请求、不读盘、不依赖 lib/ai/llm.js（避免循环依赖）。
 * 回退统一由调用方拿 fallbackModel() 的返回值自行重试。
 *
 * 【当前状态 · 20261126b 已接线】个股复盘与大盘复盘此前取 modelWeb 却 webSearch:false，
 *   白耗联网模型额度；现已改为 pickModelFor('local')（见 lib/stockReview.js、lib/reviewLlm.js）。
 *   当初撤回接线的障碍是 modelLocal 位填了 decision-model（TypeSafe System One 协议、
 *   不生成文本，chat 端点直接 400）；#055 把 modelLocal 换成豆包后该障碍消失。
 *   其余 6 个本地任务已逐个核对：本地分支本就用 pickLocalSummaryModel / pickModelFor('local')，
 *   'web' 只出现在「本地数据不可用」的降级分支，符合规范，无需改动。
 */
'use strict';

// 已接线的任务 id（与 scripts/test_model_policy.js 的静态断言互为守卫）
const WIRED_TASKS = ['stock_review', 'daily_review'];


const RULES = {
  A: '本地无源（工作台采集不到该数据，只能检索）',
  B: '需外部共识（是否已定价/已被预期，本地数据无法回答）',
};

// 本地任务默认上下文字符预算（无单条配置时的兜底）
const DEFAULT_LOCAL_CTX_BUDGET = 6000;

/**
 * 全站 20 个 AI 调用点登记表。
 * 字段：title 人话名称 / site 代码位置 / needsWeb 是否必须联网（默认 false）
 *      webJustification 联网举证（needsWeb:true 必填） / ctxBudget 本地上下文字符预算
 *      qualityGate 本地模型必须过的质量线（minChars）
 *      fallback 失败回退策略（'web-retry-once' 表示失败时用 modelWeb 重试一次，仍不联网）
 */
const TASKS = {
  /* ────────── 本地推理（数据由代码采集，模型只做归纳） ────────── */
  stock_review: {
    title: '个股每日复盘',
    site: 'lib/stockReview.js:1117',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 24000,          // 实测 Context 10671 字符 + 系统提示 4683 字符 ≈ 15354，留余量
    qualityGate: { minChars: 900 },  // 实测正常输出 1779~3831 字，取约一半为「明显不行」线
    fallback: 'web-retry-once',
    factSource: ['capitalFlow.factPack', 'priceAction.factPack', 'marginTrading.factPack'], // [第3期 3-2] 声明事实来源
  },
  daily_review: {
    title: '大盘每日复盘',
    site: 'lib/reviewLlm.js:117',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 24000,          // 实测 Context 10828 字符 + 系统提示 7159 字符 ≈ 17987
    qualityGate: { minChars: 1400 }, // 实测正常输出 3784~3831 字
    fallback: 'web-retry-once',
    factSource: ['indexWeight.factPack', 'sectorFlow.factPack'], // [第3期 3-2] 声明事实来源
  },
  deep_summary: {
    title: '个股全卡片总结',
    site: 'lib/ai/deepSummary.js:107',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 12000,          // 卡片 digest 较长
    qualityGate: { minChars: 200 },
    fallback: 'web-retry-once',
    factSource: ['capitalFlow.factPack', 'priceAction.factPack', 'valuation.factPack'], // [第3期 3-2]
  },
  research_summary: {
    title: '研报总结（本地分支）',
    site: 'lib/ai/research.js:84',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 8000,
    qualityGate: { minChars: 200 },
    fallback: 'web-retry-once',
    factSource: ['factStore.research'], // [第3期 3-2]
  },
  announcement_summary: {
    title: '公告总结（本地分支）',
    site: 'lib/ai/research.js:180',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 8000,
    qualityGate: { minChars: 200 },
    fallback: 'web-retry-once',
    factSource: ['factStore.announcements'], // [第3期 3-2]
  },
  augment_local: {
    title: '公司资料补全（本地 F10 分支）',
    site: 'lib/ai/augmentStock.js:228',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 8000,
    qualityGate: { minChars: 200 },
    fallback: 'web-retry-once',
    factSource: ['factStore.research', 'factStore.announcements', 'factStore.profile', 'factStore.segment'], // [第3期 3-2]
  },
  event_triage: {
    title: '事件定性分档 T2',
    site: 'lib/eventEngine.js:481',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 12000,          // 候选快讯 JSON 列表
    qualityGate: { minChars: 40 },
    fallback: 'web-retry-once',
  },
  company_deep_local: {
    title: '公司深度分析（本地兜底）',
    site: 'lib/ai/companyDeep.js:256',
    needsWeb: false,
    webJustification: null,
    ctxBudget: 20000,
    qualityGate: { minChars: 400 },
    fallback: 'web-retry-once',
  },

  /* ────────── 必须联网（模型要自己去找数据 / 判断外部共识） ────────── */
  hot_price_change: {
    title: '个股异动归因',
    site: 'lib/hotTopics.js:450',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需当日最新公告、新闻、板块异动原因，本地库无此项' },
    fallback: null,
  },
  hot_topics: {
    title: '个股热议话题',
    site: 'lib/hotTopics.js:621',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需股吧/雪球/微博等平台的真实讨论帖' },
    fallback: null,
  },
  market_overview: {
    title: '大盘三段解读',
    site: 'lib/ai/market.js:79',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需宏观政策与事件解释板块涨跌，本地无事件库' },
    fallback: null,
  },
  market_industry: {
    title: '行业板块指数',
    site: 'lib/ai/market.js:201',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需识别代表指数代码、点位、年初至今涨跌幅' },
    fallback: null,
  },
  change_attribution: {
    title: '财务变化归因',
    site: 'lib/changeAnalysis.js:173',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需年报/公告/研报解释同比变化原因' },
    fallback: null,
  },
  earnings_read: {
    title: '财报解读',
    site: 'lib/ai/earnings.js:601',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '本地财务库存在跨公司串号污染，改由联网原文为准（代码注释已记录）' },
    fallback: null,
  },
  valuation: {
    title: '估值分析',
    site: 'lib/ai/valuation.js:410',
    needsWeb: true,
    webJustification: { rule: 'B', evidence: '需可比公司估值、实时行情、宏观利率等外部共识与实时数据' },
    fallback: null,
  },
  event_heat: {
    title: '事件论坛热度',
    site: 'lib/eventEngine.js:547',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '提示词要求去东财股吧/同花顺/雪球/新浪搜索关键词' },
    fallback: null,
  },
  event_verify: {
    title: '事件核查（已定价/已证实）',
    site: 'lib/eventEngine.js:565',
    needsWeb: true,
    webJustification: { rule: 'B', evidence: '要判断 pricedIn 与官方证实，属外部共识' },
    fallback: null,
  },
  cpi_food: {
    title: 'CPI 食品烟酒子项抓取',
    site: 'lib/dedicatedFactor.js:227',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '需检索国家统计局官方月度数据' },
    fallback: null,
  },
  company_deep_web: {
    title: '公司深度分析（主路径）',
    site: 'lib/ai/companyDeep.js:244',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '客户/供应商/竞争对手/专利等外部资料，本地无源' },
    fallback: null,
  },
  augment_web: {
    title: '公司资料补全（联网降级分支）',
    site: 'lib/ai/augmentStock.js:228',
    needsWeb: true,
    webJustification: { rule: 'A', evidence: '仅当本地 F10 事实不可用时才走此分支' },
    fallback: null,
  },
};

// [2-3 版本门控] 每个任务必须有 cacheKey 前缀 + cacheVersion 策略。
// 未显式声明 cacheKey 的任务默认用任务 id 作前缀；cacheVersion 缺省用 12 段全局版本号。
// 任一段变化（如 2-0 换源 sourceOrderVer、2-2 自证头 metaVer）即触发缓存 flush。
const { buildVersion } = require('./cacheVersion');
const GLOBAL_CACHE_VERSION = buildVersion({
  build: '20261203d',
  sourceOrderVer: '2',   // 2-0 同花顺→腾讯→东财
  metaVer: '1',          // 2-2 结论自证头
  caliberVer: '1',       // 2-1 口径登记首批 3 项
});
for (const [id, t] of Object.entries(TASKS)) {
  if (!t.cacheKey) t.cacheKey = id;
  if (!t.cacheVersion) t.cacheVersion = GLOBAL_CACHE_VERSION;
  // [2-4] 思考开关白名单：on / off / auto；未声明默认 off（安全默认，不烧思考额度）
  if (!t.thinking) t.thinking = 'off';
}

/**
 * 取任务的 cacheKey 前缀与 cacheVersion（供 cache.js 读写门控）。
 * 未登记任务返回 null → cache.js 拒绝入缓存。
 */
function getCachePolicy(id) {
  const t = TASKS[id];
  if (!t) return null;
  return { cacheKey: t.cacheKey, cacheVersion: t.cacheVersion };
}

/**
 * 按任务 id 取模型策略。
 * 未登记的任务按 local-first 处理（规范五：默认本地，联网需举证），并打告警——
 * 这样「新功能忘记登记」不会静默烧联网模型额度。
 * @param {string} id 任务 id
 * @param {object} cfg loadConfig() 结果（provider/apiKey/modelWeb/modelLocal）
 */
function resolveTask(id, cfg) {
  const c = cfg || {};
  const t = TASKS[id];

  if (!t) {
    console.warn(`[modelPolicy] 未登记任务「${id}」，按 local-first 默认走本地模型（请补登记）`);
    return {
      id, registered: false,
      model: c.modelLocal || c.modelWeb || '',
      webSearch: false,
      isLocal: !!c.modelLocal,
      ctxBudget: DEFAULT_LOCAL_CTX_BUDGET,
      qualityGate: null,
      fallback: 'web-retry-once',
      thinking: 'off', // [2-4] 未登记任务默认关思考
    };
  }

  if (t.needsWeb === true) {
    return {
      id, registered: true,
      model: c.modelWeb || '',
      webSearch: true,
      isLocal: false,
      ctxBudget: 0,               // 联网任务不设本地预算
      qualityGate: null,
      fallback: null,
      thinking: t.thinking || 'off',
    };
  }

  return {
    id, registered: true,
    model: c.modelLocal || c.modelWeb || '',
    webSearch: false,
    isLocal: !!c.modelLocal,
    ctxBudget: t.ctxBudget || DEFAULT_LOCAL_CTX_BUDGET,
    qualityGate: t.qualityGate || null,
    fallback: t.fallback || null,
    thinking: t.thinking || 'off',
  };
}

/**
 * 本地模型失败时的回退模型。
 * 只用 modelWeb 换模型、不开联网（复盘类任务本来就 webSearch:false，
 * 回退是为了「有内容」而不是「去检索」）。返回 null 表示无可回退。
 */
function fallbackModel(cfg, pick) {
  if (!pick || !pick.isLocal) return null;
  if (!pick.fallback) return null;
  const web = (cfg && cfg.modelWeb) || '';
  if (!web || web === pick.model) return null;
  return web;
}

/**
 * 输出质量自检（客观、二值）。
 * 用于真实对比与事后审计，不在运行时强制拦截——拦截会退回数据快照，得不偿失。
 * @param {string} text 模型输出
 * @param {object} gate resolveTask() 给出的 qualityGate
 * @returns {{ok:boolean, issues:Array<{code:string,msg:string}>}}
 */
function qaCheck(text, gate) {
  const issues = [];
  const t = String(text == null ? '' : text);

  if (!t.trim()) {
    issues.push({ code: 'EMPTY', msg: '输出为空' });
    return { ok: false, issues };
  }
  if (gate && gate.minChars && t.length < gate.minChars) {
    issues.push({ code: 'SHORT', msg: `输出 ${t.length} 字，低于下限 ${gate.minChars} 字` });
  }
  if (/\[object Object\]/.test(t)) {
    issues.push({ code: 'OBJ_LEAK', msg: '出现 [object Object]（对象未序列化）' });
  }
  if (/\bundefined\b/.test(t)) {
    issues.push({ code: 'UNDEFINED', msg: '出现 undefined（字段取值失败）' });
  }
  // 复读检测：连续 3 行完全相同（且每行 >10 字）视为复读
  const lines = t.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  let repeat = 0;
  for (let i = 2; i < lines.length; i++) {
    if (lines[i].length > 10 && lines[i] === lines[i - 1] && lines[i] === lines[i - 2]) repeat++;
  }
  if (repeat > 0) {
    issues.push({ code: 'REPEAT', msg: `连续重复行 ${repeat} 处（复读）` });
  }
  return { ok: issues.length === 0, issues };
}

/**
 * 注册表自检（合入前必跑）。
 * 断言两条硬约束：
 *   ① needsWeb:true 的任务必须写 webJustification（rule ∈ A/B + evidence 非空）
 *   ② 本地任务必须有 ctxBudget（否则回落默认 6000，复盘类会被守卫误判超限）
 */
function auditRegistry() {
  const problems = [];
  const ids = Object.keys(TASKS);
  for (const id of ids) {
    const t = TASKS[id];
    if (t.needsWeb === true) {
      const j = t.webJustification;
      if (!j || !RULES[j.rule] || !String(j.evidence || '').trim()) {
        problems.push(`${id}: needsWeb:true 但缺少有效 webJustification（须写明判据 A/B 与证据）`);
      }
    } else {
      if (!t.ctxBudget || !Number.isFinite(t.ctxBudget)) {
        problems.push(`${id}: 本地任务缺少 ctxBudget`);
      }
      if (!t.qualityGate || !Number.isFinite(t.qualityGate.minChars)) {
        problems.push(`${id}: 本地任务缺少 qualityGate.minChars`);
      }
    }
  }
  const webIds = ids.filter(id => TASKS[id].needsWeb === true);
  return {
    ok: problems.length === 0,
    problems,
    total: ids.length,
    localCount: ids.length - webIds.length,
    webCount: webIds.length,
  };
}

/** 列出联网豁免清单（= needsWeb:true 的任务，文档与审计必须与之一致）。 */
function webExemptions() {
  return Object.keys(TASKS)
    .filter(id => TASKS[id].needsWeb === true)
    .map(id => ({
      id,
      title: TASKS[id].title,
      site: TASKS[id].site,
      rule: TASKS[id].webJustification && TASKS[id].webJustification.rule,
      evidence: TASKS[id].webJustification && TASKS[id].webJustification.evidence,
    }));
}

// [第3期 D2] 启动时审计 factSource 声明（只打日志，不影响业务）
try {
  const { auditFactSources } = require('./factSourceCheck');
  const audit = auditFactSources(TASKS);
  if (audit.missingSource.length > 0) {
    console.warn(`[factSource审计] ${audit.missingSource.length} 个任务未声明 factSource：`, audit.missingSource.map(m => `${m.id}(${m.title})`).join(', '));
  }
  console.log(`[factSource审计] ${audit.withSource.length}/${Object.keys(TASKS).length} 个任务已声明 factSource`);
} catch (_) { void _; /* factSourceCheck 不可用不影响主流程 */ }

module.exports = {
  RULES,
  TASKS,
  WIRED_TASKS,
  DEFAULT_LOCAL_CTX_BUDGET,
  resolveTask,
  fallbackModel,
  qaCheck,
  auditRegistry,
  webExemptions,
  getCachePolicy,
  GLOBAL_CACHE_VERSION,
};
