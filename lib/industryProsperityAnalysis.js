/**
 * lib/industryProsperityAnalysis.js — 第 52 条 S1：行业景气度「外部分析层」
 * ============================================================================
 * 注意文件名（施工偏离 D5，见 progress.md）：02-提案写的是 lib/industryAnalysis.js，
 *   但该文件名已被既有「行业分析页」模块占用（lib/industryAnalysis.js 导出 industryAnalysis，
 *   被 longTermJudgment.js / sameDayJudgment.js / server.js 三处 require）。同名会直接把这些链路带崩，
 *   故本条新模块改用 lib/industryProsperityAnalysis.js，语义不变。
 *
 * 为什么要有它（第 52 条 00-任务）：
 *   底座 lib/industryProsperity.js 只做「两数查表」——申万二级行业营收 TTM 同比 × 行业市值同比
 *   的正负四档，零 LLM、只有 0 分界无幅度门槛，且市值同比混了估值情绪、季度频率滞后。
 *   本模块在底座之上加一层「外部可追溯证据」的景气方向判断（up/flat/down/unknown），
 *   再由 composeProsperity 合成，**只降不升**（02-提案 v1.2 §二）。
 *
 * 铁律（§S1，缺一不可）：
 *   ① 只降不升：合成不得把底座抬档；bear + up 仍 bear，只记 diffLog。
 *   ② 证据不足 = unknown：无合格证据（title + url + date 全须可核）一律 unknown，绝不猜。
 *   ③ 冲突记 diffLog：量化与外部相反时写 data/cache/industry_analysis/diff-<YYYYMMDD>.jsonl。
 *   ④ 检索预算硬限制：required ≤4、optional ≤2、合计 ≤6，超限即停并标 budgetExhausted。
 *   ⑤ 缓存 7 天（行业景气是季度级），命中不触发模型；refresh=1 由调用方 force 绕过。
 *   ⑥ 不重试：解析失败直接 unknown（M6：一次重试=再打一次带检索的 callLLM，成本翻倍）。
 *
 * 本模块**不碰** industryProsperity 的四档算法、longTermJudgment 权重、DECISION_SCHEMA_VERSION。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const ai = require('./aiAugment');
const { localDate } = require('./localDate');
const { ensureDir, ensureDirSafe } = require('./fsUtil');

const CONTRACT = 'r52-analysis-v1';
const PROMPT_VERSION = 'r52-s1-v1';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;   // 7 天（仅有效档 up/flat/down）
// R2（14-验收 §六 P2）：unknown / PROVIDER_BLOCKED 这类「没取到证据」的结果不许占 7 天坑位，
// 否则一次搜索空转就把该行业冻结一周（与去固化精神相悖）。unknown 只落 1 小时短缓存，
// 有效档仍 7 天；cacheHit 按记录里的 tier 选 TTL，旧文件（无 tier 之外字段差异）无需迁移。
const SHORT_TTL_MS = 60 * 60 * 1000;      // 1 小时
const KEEP_DAYS = 90;                     // 落盘裁剪
const MAX_EVIDENCE = 6;
const MAX_DRIVERS = 3;
const MAX_FALSIFY = 2;
// 检索预算（industry-analysis SKILL.md：required≤4 / optional≤2，两工具共享计数）
const SEARCH_BUDGET = { required: 4, optional: 2, total: 6 };
const TIERS = ['up', 'flat', 'down', 'unknown'];
const CONFS = ['high', 'mid', 'low'];
const EVIDENCE_TYPES = ['observed', 'estimate', 'forecast'];
// 第129条：活跃服务商统一为阿里百炼（qwen）；保留屏蔽能力但默认不屏蔽任何 provider
const BLOCKED_PROVIDERS = [];

// 非致命错误留痕（不静默吞错：cache 写失败/裁剪失败要能查，但仍不影响主流程返回）
let LAST_ERR = null;

const DEFAULT_DIR = path.join(__dirname, '..', 'data', 'cache', 'industry_analysis');

// ---------------------------------------------------------------- 小工具
function dirOf(opts) {
  return (opts && opts.dir) ? opts.dir : DEFAULT_DIR;
}

function safeName(s) {
  return String(s == null ? '' : s).replace(/[\\/:*?"<>|\s]/g, '_').slice(0, 40) || 'UNKNOWN';
}

function todayStr(opts) {
  return (opts && opts.date) ? String(opts.date) : localDate();
}

/** 只认 YYYY-MM-DD 且能反解成真实日期（2026-02-30 这类假日期一律拒） */
function isDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  if (!isFinite(t)) return false;
  return new Date(t).toISOString().slice(0, 10) === s;
}

/** url 可点：只收 http(s)，其余（空/相对/伪造）一律判不合格 */
function isUrl(s) {
  return typeof s === 'string' && /^https?:\/\/[^\s]+$/i.test(s);
}


function cacheFile(industry, date, opts) {
  return path.join(dirOf(opts), `${safeName(industry)}_${date}.json`);
}

// ------------------------------------------------------- ① 缓存（M7 独立函数）
/**
 * 缓存命中判定（独立函数，M7 硬要求：不许埋在 getIndustryAnalysis 内部，
 * 否则守卫只能靠文件系统打桩）。命中返回含 cached:true 的对象，未命中/过期返回 null。
 * @param {string} industry 申万二级行业名
 * @param {string} [date] YYYYMMDD（默认今天）
 * @param {{dir?:string,date?:string,now?:number}} [opts]
 */
function cacheHit(industry, date, opts) {
  const d = date || todayStr(opts);
  try {
    const f = cacheFile(industry, d, opts);
    if (!fs.existsSync(f)) return null;
    const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!obj || obj.contract !== CONTRACT) return null;
    if (obj.industry !== industry) return null;
    const at = Date.parse(obj.fetchedAt || '');
    const now = (opts && opts.now != null) ? opts.now : Date.now();
    if (!isFinite(at) || now - at > ttlOf(obj)) return null;
    if (TIERS.indexOf(obj.tier) < 0) return null;
    return Object.assign({}, obj, { cached: true });
  } catch {
    return null;
  }
}

/** R2：按档位取该条缓存的有效期（unknown=1h，有效档=7 天） */
function ttlOf(obj) {
  const t = obj && obj.tier;
  return (TIERS.indexOf(t) >= 0 && t !== 'unknown') ? TTL_MS : SHORT_TTL_MS;
}

function writeCache(industry, date, obj, opts) {
  ensureDirSafe(dirOf(opts), e => { LAST_ERR = 'MKDIR:' + e.message; });
  try { fs.writeFileSync(cacheFile(industry, date, opts), JSON.stringify(obj, null, 2), 'utf8'); } catch (e) { LAST_ERR = 'CACHE_WRITE:' + e.message; }
}

/** 落盘裁剪：只保留 90 天内的 <行业>_<YYYYMMDD>.json，diff-*.jsonl 不动 */
function pruneOld(opts) {
  const dir = dirOf(opts);
  const now = (opts && opts.now != null) ? opts.now : Date.now();
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('diff-')) continue;
      const m = name.match(/_(\d{8})\.json$/);
      if (!m) continue;
      const t = Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T00:00:00Z`);
      if (isFinite(t) && now - t > KEEP_DAYS * 86400000) { fs.unlinkSync(path.join(dir, name)); removed += 1; }
    }
  } catch (e) { LAST_ERR = 'PRUNE:' + e.message; return removed; }
  return removed;
}

// ------------------------------------------------------------- ② 校验
/**
 * 校验 + 归一化模型输出。规则（§S1）：
 *   - tier 闭集，非法 → 整条判死（不出方向）
 *   - confidence 闭集，非法 → low（不因置信度崩整条）
 *   - evidence 逐条校验 title + url + date，不合格逐条丢弃；全丢 → tier 强制 unknown
 *   - drivers ≤3、falsify ≤2，超长截断（叙事不参与判定）
 * @returns {{ok:boolean, analysis:object|null, droppedEvidence:number, reason:string|null}}
 */
function validateAnalysis(raw, ctx) {
  const c = ctx || {};
  let obj = raw;
  if (typeof obj === 'string') {
    const cleaned = obj.replace(/^[\s\S]*?```(?:json)?/i, '').replace(/```[\s\S]*$/, '');
    const m = cleaned.match(/\{[\s\S]*\}/);
    try { obj = m ? JSON.parse(m[0]) : JSON.parse(cleaned); } catch { return { ok: false, analysis: null, droppedEvidence: 0, reason: 'JSON_PARSE_FAILED' }; }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, analysis: null, droppedEvidence: 0, reason: 'NOT_OBJECT' };

  const tierIn = TIERS.indexOf(obj.tier) >= 0 ? obj.tier : null;
  if (!tierIn) return { ok: false, analysis: null, droppedEvidence: 0, reason: 'TIER_NOT_IN_ENUM' };

  const conf = CONFS.indexOf(obj.confidence) >= 0 ? obj.confidence : 'low';
  const headline = String(obj.headline == null ? '' : obj.headline).trim().slice(0, 40);
  const asOf = isDateStr(obj.asOf) ? obj.asOf : (c.asOf || localDate());

  const rawEv = Array.isArray(obj.evidence) ? obj.evidence : [];
  const dropped = [];
  const evidence = [];
  for (const e of rawEv) {
    if (!e || typeof e !== 'object') { dropped.push('NOT_OBJECT'); continue; }
    const title = String(e.title == null ? '' : e.title).trim();
    if (!title) { dropped.push('NO_TITLE'); continue; }
    if (!isUrl(e.url)) { dropped.push('BAD_URL'); continue; }
    if (!isDateStr(e.date)) { dropped.push('BAD_DATE'); continue; }
    evidence.push({
      title: title.slice(0, 140),
      url: String(e.url),
      date: String(e.date),
      metric: String(e.metric == null ? '' : e.metric).trim().slice(0, 60),
      type: EVIDENCE_TYPES.indexOf(e.type) >= 0 ? e.type : 'observed',
    });
    if (evidence.length >= MAX_EVIDENCE) break;
  }

  const pick = (arr, max) => (Array.isArray(arr) ? arr : [])
    .map(d => (typeof d === 'string' ? d : (d && d.text)))
    .map(t => String(t == null ? '' : t).trim())
    .filter(Boolean).slice(0, max);

  const drivers = pick(obj.drivers, MAX_DRIVERS);
  const falsify = pick(obj.falsify, MAX_FALSIFY);
  const searches = Array.isArray(obj.searches) ? obj.searches.filter(s => typeof s === 'string' && s.trim()) : [];
  const overBudget = searches.length > SEARCH_BUDGET.total || obj.budgetExhausted === true;

  // 铁律②：声明了方向却拿不出任何可核证据 = 没判
  let tier = tierIn;
  let unknownReason = String(obj.unknownReason == null ? '' : obj.unknownReason).trim().slice(0, 120);
  if (tier !== 'unknown' && evidence.length === 0) {
    tier = 'unknown';
    unknownReason = unknownReason || 'NO_QUALIFIED_EVIDENCE';
  }

  const analysis = {
    contract: CONTRACT,
    industry: c.industry || null,
    date: c.date || todayStr(c),
    tier,
    confidence: overBudget ? (conf === 'high' ? 'mid' : conf) : conf, // 超预算不得标 high
    headline,
    drivers,
    falsify,
    evidence,
    asOf,
    unknownReason,
    budget: {
      requiredUsed: Math.min(searches.length, SEARCH_BUDGET.required),
      optionalUsed: Math.max(0, Math.min(searches.length, SEARCH_BUDGET.total) - SEARCH_BUDGET.required),
      total: searches.length,
      exhausted: overBudget,
    },
    droppedEvidence: dropped.length,
    promptVersion: PROMPT_VERSION,
    provider: c.provider || null,
    model: c.model || null,
    elapsedMs: c.elapsedMs == null ? null : c.elapsedMs,
    retried: false,                    // M6：重试默认关闭，字段留痕
    cached: false,
    fetchedAt: new Date(c.now == null ? Date.now() : c.now).toISOString(),
  };
  return { ok: true, analysis, droppedEvidence: dropped.length, reason: null };
}

// ------------------------------------------------------------- ③ prompt
function buildPrompt(industryName, baseVerdict) {
  const baseTag = baseVerdict && baseVerdict.tag ? baseVerdict.tag : '未知';
  const baseTone = baseVerdict && baseVerdict.tone ? baseVerdict.tone : '未知';
  return [
    `你是行业景气度分析员。分析对象：申万二级行业「${industryName}」，今天 ${localDate()}。`,
    '',
    '任务（industry-analysis brief 四问，逐条回答）：',
    '1) 该行业当前景气是扩张（up）/ 持平（flat）/ 收缩（down）？以未来约 2 个季度为窗口。',
    '2) 决定性驱动是什么？需求、价格、库存、产能利用率、政策，最多 3 条，每条注明是事实（observed）/ 估计（estimate）/ 预测（forecast）。',
    '3) 最有力的反驳或证伪信号是什么？最多 2 条。',
    '4) 支撑证据逐条给出：标题、可点击 URL、发布日期（YYYY-MM-DD）。没有可核证据就不要给方向。',
    '',
    `参照基线：工作台量化底座已给出「${baseTag}」（内部枚举 ${baseTone}）。你可以与之不同，但必须在证据里说清依据；底座只做正负号查表，混入了估值情绪。`,
    '',
    `检索预算（硬限制）：必做检索 ≤${SEARCH_BUDGET.required} 次，可选检索 ≤${SEARCH_BUDGET.optional} 次，合计 ≤${SEARCH_BUDGET.total} 次；搜索工具与网页抓取共享这一个计数。到上限立即停止，并在输出里置 budgetExhausted=true。`,
    '',
    '铁律：不得编造数字、链接或日期；证据不足时 tier 必须给 "unknown" 并写 unknownReason；不输出投资建议、目标价。',
    '',
    '只输出一个 JSON 对象（不要 markdown 代码块、不要解释文字）：',
    '{"tier":"up|flat|down|unknown","confidence":"high|mid|low","headline":"≤40字结论","drivers":[{"text":"…","type":"observed|estimate|forecast"}],"falsify":["…"],"evidence":[{"title":"…","url":"https://…","date":"YYYY-MM-DD","metric":"…","type":"observed"}],"searches":["实际用过的检索词"],"budgetExhausted":false,"unknownReason":"","asOf":"YYYY-MM-DD"}',
  ].join('\n');
}

// --------------------------------------------- ③.5 检索词（R1，14-验收 §六 P1）
/**
 * R1：显式给联网检索用的 query。
 * 为什么不靠 llm.js 的兜底：llm.js:685 只在未传 opts.searchQuery 时才走 extractUserQueryFallback，
 * 它会从 prompt 里挑「最后一条 user 消息」的首句 → 实测挑出角色扮演句「你是行业景气度分析员」，
 * 检索等于白打（err.log `[volcSearch] …零引用来源` 实证）。故本层自己拼一条正常检索串，
 * 与 buildPrompt 同源（同一行业名），**不动 llm.js 共享路径**（隔离原则）。
 */
function buildSearchQuery(industry) {
  const name = String(industry == null ? '' : industry).trim();
  if (!name) return '';
  return `${name} 行业景气 供需 价格 产能利用率 最新研报`;
}

// --------------------------------------------------------- ④ 模型调用
function defaultDeps() {
  return { callLLM: ai.callLLM, loadConfig: ai.loadConfig };
}

function blankAnalysis(reason, ctx) {
  return validateAnalysis({ tier: 'unknown', confidence: 'low', unknownReason: reason, evidence: [] }, ctx).analysis;
}

/**
 * 取外部分析层结论。命中 7 天缓存直接回（M7）；否则打一次 callLLM（不重试，M6）。
 * 任何异常一律降级为 unknown，绝不把异常抛给路由（H7：决策页不许 5xx）。
 * @param {string} industryName 申万二级行业名
 * @param {{baseVerdict?:object, force?:boolean, dir?:string, date?:string, now?:number, deps?:object}} [opts]
 */
async function getIndustryAnalysis(industryName, opts) {
  const o = opts || {};
  const industry = String(industryName == null ? '' : industryName).trim();
  const date = todayStr(o);
  if (!industry) return { ok: false, analysis: null, reason: 'NO_INDUSTRY', cached: false };

  if (!o.force) {
    // ← M7：先查独立函数；守卫可用 deps.cacheHit 打桩，断言命中时 callLLM 计数 = 0
    const cacheLookup = (o.deps && typeof o.deps.cacheHit === 'function') ? o.deps.cacheHit : cacheHit;
    const hit = cacheLookup(industry, date, o);
    if (hit) return { ok: true, analysis: Object.assign({ cached: true }, hit), reason: null, cached: true };
  }

  const deps = Object.assign(defaultDeps(), o.deps || {});
  // 第149条：M080 生成/刷新门禁（只读缓存命中已在上方返回；on+无有效缓存时不调用 LLM）
  {
    const _blocked = require('./examGate').localAiBlockResult('M080');
    if (_blocked) return { ok: false, analysis: null, reason: 'EXAM_OUTSOURCE_ON', cached: false, skipped: true, examOutsource: true, code: 'EXAM_OUTSOURCE_ON' };
  }
  const cfg = (() => { try { return deps.loadConfig() || {}; } catch { return {}; } })();
  const model = String(cfg.modelWeb || '').trim();

  // 通用屏蔽分支：若将来需要屏蔽某 provider，可将其加入 BLOCKED_PROVIDERS（当前默认空）
  if (BLOCKED_PROVIDERS.indexOf(String(cfg.provider || '')) >= 0) {
    return { ok: true, analysis: blankAnalysis('PROVIDER_BLOCKED', { industry, date, provider: cfg.provider, model, now: o.now }), reason: 'PROVIDER_BLOCKED', cached: false };
  }
  if (!cfg.apiKey || !model) {
    return { ok: true, analysis: blankAnalysis('NO_API_KEY_OR_MODEL', { industry, date, provider: cfg.provider || null, model: model || null, now: o.now }), reason: 'NO_API_KEY_OR_MODEL', cached: false };
  }

  const started = Date.now();
  const messages = [
    { role: 'system', content: '你是严谨的行业景气度分析员，只依据可核证据下结论，证据不足就说不知道。' },
    { role: 'user', content: buildPrompt(industry, o.baseVerdict) },
  ];

  let text = null;
  let callErr = null;
  try {
    const r = await deps.callLLM(cfg.provider, cfg.apiKey, model, messages, { webSearch: true, searchQuery: buildSearchQuery(industry) });
    text = (r && typeof r === 'object') ? (r.content != null ? r.content : (r.text != null ? r.text : '')) : r;
  } catch (e) {
    callErr = e;
  }

  if (callErr || !text) {
    const why = 'CALL_FAILED:' + String((callErr && callErr.message) || 'EMPTY').slice(0, 60);
    return { ok: true, analysis: blankAnalysis(why, { industry, date, provider: cfg.provider, model, elapsedMs: Date.now() - started, now: o.now }), reason: 'CALL_FAILED', cached: false, error: callErr ? callErr.message : 'EMPTY' };
  }

  const v = validateAnalysis(text, { industry, date, provider: cfg.provider, model, elapsedMs: Date.now() - started, now: o.now, asOf: localDate() });
  if (!v.ok) {
    // M6：解析失败不重试，直接 unknown 并如实记原因
    return { ok: true, analysis: blankAnalysis('PARSE_FAILED:' + v.reason, { industry, date, provider: cfg.provider, model, elapsedMs: Date.now() - started, now: o.now }), reason: 'PARSE_FAILED', cached: false };
  }

  writeCache(industry, date, v.analysis, o);
  pruneOld(o);
  return { ok: true, analysis: v.analysis, reason: null, cached: false };
}

// -------------------------------------------------- ⑤ 合成（唯一改判定的地方）
const BASE_TAG_OF = { bull: '景气上行', neutral: '景气中性', bear: '景气下行' };

/**
 * 合成判定（§S2 表逐格实现，纯函数：不写盘、不调模型、不读文件）。
 * 铁律：只降不升；unknown 不惩罚底座（回原档）；矛盾必须写进 note，不许静默吞掉底座。
 * @param {{tone:string, tag?:string}|null} baseVerdict 底座四档
 * @param {object|null} analysis 外部分析层（null = 根本没调）
 * @returns {{tone:string|null, note:string|null, hit:boolean, applied:boolean, diffLog:object|null, analysisTier:string|null}}
 */
function composeProsperity(baseVerdict, analysis) {
  const base = baseVerdict || null;
  const baseTone = base && ['bull', 'neutral', 'bear'].indexOf(base.tone) >= 0 ? base.tone : null;
  const baseTag = (base && base.tag) || (baseTone ? BASE_TAG_OF[baseTone] : null);
  if (!baseTone) {
    return { tone: base ? (base.tone == null ? null : base.tone) : null, note: baseTag, hit: false, applied: false, diffLog: null, analysisTier: null };
  }

  const tier = analysis && TIERS.indexOf(analysis.tier) >= 0 ? analysis.tier : null;

  // 两种「没有方向」的入口：没调（analysis=null）/ 调了但证据不足（tier=unknown）→ 回底座原档
  if (!tier || tier === 'unknown') {
    // note 硬上限 18 字（§S3）：底座长 tag「基本面改善·市场未反映」+9 字后缀会到 20 字，
    // 此时退回该档短名「景气中性」，后缀统一为「未取到外部证据」（施工披露 D6）
    const SUFFIX = '（未取到外部证据）';
    const tag = (baseTag && (baseTag.length + SUFFIX.length) <= 18) ? baseTag : BASE_TAG_OF[baseTone];
    return {
      tone: baseTone,
      note: tag + SUFFIX,
      hit: baseTone === 'bull',
      applied: false,
      diffLog: null,
      analysisTier: tier || 'unknown',
    };
  }

  let tone = baseTone;
  let note = baseTag;
  let diff = null;

  if (baseTone === 'bull') {
    if (tier === 'up') { tone = 'bull'; note = '景气上行（双源一致）'; }
    else if (tier === 'flat') { tone = 'neutral'; note = '量化上行·外部不支持'; }
    else { tone = 'neutral'; note = '量化上行·外部证据相反'; }
  } else if (baseTone === 'neutral') {
    if (tier === 'down') { tone = 'bear'; note = '外部转弱·量化中性'; }
    else if (tier === 'up') { tone = 'neutral'; note = '基本面改善·市场未反映（外部亦转暖）'; }
    else { tone = 'neutral'; note = '基本面改善·市场未反映'; }
  } else { // bear：不抬档（O1），抬档须走「用户手动作废 + 全量重跑」
    if (tier === 'up') {
      tone = 'bear';
      note = '外部转暖·量化未反映';
      diff = { industry: analysis.industry || null, base: baseTone, analysis: 'up', tier, 阈值: '只降不升', 裁决: 'bear', 降级: false, kind: 'BASE_LOWER_KEPT' };
    } else if (tier === 'flat') { tone = 'bear'; note = '景气下行（外部未恶化）'; }
    else { tone = 'bear'; note = '景气下行'; }
  }

  // 降档（bull→neutral、neutral→bear）同样记 diffLog，保证「矛盾不静默」
  if (!diff && tone !== baseTone) {
    diff = { industry: analysis.industry || null, base: baseTone, analysis: tier, tier, 阈值: '只降不升', 裁决: tone, 降级: true, kind: 'DOWNGRADE' };
  }

  return { tone, note, hit: tone === 'bull', applied: true, diffLog: diff, analysisTier: tier };
}

/** diffLog 落盘（JSONL，一天一文件） */
function appendDiffLog(rec, opts) {
  if (!rec) return null;
  const dir = dirOf(opts);
  ensureDirSafe(dir, e => { LAST_ERR = 'MKDIR:' + e.message; });
  const f = path.join(dir, `diff-${todayStr(opts)}.jsonl`);
  const line = JSON.stringify(Object.assign({ at: new Date().toISOString(), promptVersion: PROMPT_VERSION }, rec));
  try { fs.appendFileSync(f, line + '\n', 'utf8'); return f; } catch { return null; }
}

module.exports = {
  CONTRACT,
  PROMPT_VERSION,
  SEARCH_BUDGET,
  TTL_MS,
  SHORT_TTL_MS,
  TIERS,
  CONFS,
  EVIDENCE_TYPES,
  cacheHit,
  cacheFile,
  validateAnalysis,
  buildPrompt,
  buildSearchQuery,
  getIndustryAnalysis,
  composeProsperity,
  appendDiffLog,
  pruneOld,
  _internal: { safeName, isDateStr, isUrl, dirOf, DEFAULT_DIR },
};
