/**
 * lib/ai/techCardSummary.js —— 技术面页「技术面总结」（第 93 条）
 * ---------------------------------------------------------------------------
 * 物理两阶段：
 *   阶段一 summarizeCards：12 张技术面卡片逐一出一句解读（≤60 字，批量 1 次 JSON 数组）；
 *   阶段二 summarizeOverall：只吃 12 条单卡解读 + 白名单上下文，整合成一段整页总结
 *                           （目标 180~320 字，硬顶 800 字按句截断）。
 *
 * 纪律：
 *  - 不取数、不联网（webSearch:false），仅归纳前端上送的原料，由阿里百炼（通义千问）本地模型生成；
 *  - 数字只来自输入（代码做算术），缺数据写「暂无数据」，拒绝空白与编造；
 *  - 多信号交叉验证，矛盾显式保留，不合并单向结论；降噪去重、翻译黑话；
 *  - 不改写页面既有判定/概率，不给买卖指令；
 *  - provider 硬闸：仅 cfg.provider === 'qwen' 放行（PROVIDER_NOT_QWEN）。
 *
 * 缓存：data/ai_cache/{裸6位码}_tech_card_summary.json
 *       字段：symbol/stockName/quoteDate/cards/overall/date/model/promptVersion/cardsHash
 *       GET 只读由 lib/ai/freshness.js 的 serveReadonlyCache 统一出站（北京自然日 + promptVersion）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { CACHE_DIR, ensureDirs, loadConfig } = require('./config');
const { callLLM, pickModelFor } = require('./llm');
const { localDate } = require('../localDate');

const TECH_CARD_SUMMARY_VERSION = '20261218a';
const MAX_CARDS = 16;             // 规范化封顶（实际白名单 12 卡）
const MAX_CARD_CHARS = 60;        // 单卡输出上限
const MAX_OVERALL_CHARS = 800;    // 整页总结硬上限（目标 180~320 字）
const MAX_RAW_CHARS = 400;        // 单条原料上限
const MAX_INPUT_CHARS = 8000;     // 喂模型原料总长上限
const SUBSTANCE_MIN_LEN = 10;     // 剔除占位与空白后至少 10 字才算有效卡
const MIN_SUBSTANTIVE_CARDS = 3;

// 12 卡白名单（与 public/index.html 技术面 Tab 标题一致）
const CARD_LABELS = [
  '①长期趋势定性',
  '②短期动向预判',
  '③长短周期协调性评估',
  '④趋势延续与反转的量化边界',
  '月线趋势结构（长期视角）',
  '成交密集区与价格引力（近3年）',
  '技术指标信号',
  'MACD 指标',
  'RSI (14)',
  'KDJ 指标',
  '布林带 + 均线',
  '成交量分析',
];

// 兼容标题空格/括号/旧简称的别名（只做输入对齐，不改变输出白名单顺序）
const LABEL_ALIASES = {
  '①长期趋势定性': '①长期趋势定性',
  '长期趋势定性': '①长期趋势定性',
  '②短期动向预判': '②短期动向预判',
  '短期动向预判': '②短期动向预判',
  '③长短周期协调性': '③长短周期协调性评估',
  '长短周期协调性评估': '③长短周期协调性评估',
  '长短周期协调性': '③长短周期协调性评估',
  '④趋势延续与反转边界': '④趋势延续与反转的量化边界',
  '趋势延续与反转的量化边界': '④趋势延续与反转的量化边界',
  '趋势延续与反转边界': '④趋势延续与反转的量化边界',
  '月线趋势结构': '月线趋势结构（长期视角）',
  '成交密集区与价格引力': '成交密集区与价格引力（近3年）',
  'MACD': 'MACD 指标',
  'MACD指标': 'MACD 指标',
  'RSI(14)': 'RSI (14)',
  'RSI': 'RSI (14)',
  'KDJ': 'KDJ 指标',
  'KDJ指标': 'KDJ 指标',
  '布林带+均线': '布林带 + 均线',
  '布林带＋均线': '布林带 + 均线',
  '成交量': '成交量分析',
};

function compactLabel(s) {
  return String(s == null ? '' : s)
    .replace(/\s+/g, '')
    .replace(/＋/g, '+')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[：:]/g, '')
    .trim();
}

const _LABEL_LOOKUP = (() => {
  const m = {};
  for (const l of CARD_LABELS) m[compactLabel(l)] = l;
  for (const [k, v] of Object.entries(LABEL_ALIASES)) m[compactLabel(k)] = v;
  return m;
})();

function canonicalLabel(label) {
  const raw = String(label == null ? '' : label).trim();
  if (!raw) return '';
  if (CARD_LABELS.indexOf(raw) >= 0) return raw;
  return _LABEL_LOOKUP[compactLabel(raw)] || '';
}

const STAGE1_SYSTEM_PROMPT = `你是 A 股技术面分析师的助理。给你「技术面」页上 12 张卡片的数据（JSON 数组），逐张写一句解读。

每张卡的要求：
- 一句话，不超过 60 字，必须点明「数值或状态 → 方向含义」，例如「年线 7.21 走平、价格在年线下方 8.46%，长期震荡（score=-0.5，未达 ±1.0 阈值）」。若该卡存在评分与判定不一致、结构失效或临界，必须如实点出，不得简化为单向结论。
- 只解释这张卡本身，不预测股价、不给买卖建议、不引用其他卡。
- 数字只能来自输入（代码做算术），不得自行计算、估算或编造；数据缺失的卡写「暂无数据」，拒绝空白与编造。
- 同一证据不要重复计权（降噪去重）；月度趋势线与边界卡的趋势线是同一证据时不得当两条独立证据。
- 严格输出 JSON 数组，元素形如 {"label":"卡片名","summary":"解读"}，顺序与输入一致，不增不减、不加任何解释文字。`;

const STAGE2_SYSTEM_PROMPT = `你是顶级商业主编与资深技术面分析师。下面只给你「技术面」页 12 张卡的单卡解读和页面上下文（长期判定、短期方向与概率、推演场景、主导力量、准确率等），不回喂原始数字表。

请把它们提炼理顺成「一段」整页技术面总结，直接放在技术面页最上方的总结卡里。要求：
1. 长度 180~320 字（硬顶 800 字，按句截断），一段话，不分点、不用 Markdown 标题/加粗、不用 emoji、不用编号、不加「总结：」前缀。
2. 内部顺序固定四段逻辑：①总判断（长期＋短期＋场景，保留页面判定字样与概率，但若 score 与 verdict 不一致/存在缠绕覆盖/临界/结构失效，必须在第③段矛盾与失效边界如实并写「信号有分歧/矛盾」，不得简化为单向结论；不得改写页面判定字样与概率）→ ②2~3 条关键数值/价位依据（必须来自单卡解读）→ ③最值得盯的矛盾、风险或失效边界（多信号交叉验证，相互矛盾的卡必须显式写「信号有分歧/矛盾」，不得合并成单向结论或取平均）→ ④一句大白话收尾（可用比喻，不引入新数字）。
3. 不要把 12 条单卡解读逐条复述，要降噪去重、合并同类项、只留能支撑结论的；同一证据不重复计权。
4. 数字只能来自单卡解读与上下文（代码做算术），输入没有的一律不写；拒绝空白与编造，缺数据就写「暂无数据」。
5. 翻译黑话成大白话；不得给买卖指令；不得预测具体涨跌幅；只输出这段总结正文。`;

function normalizeSymbol(symbol) {
  return String(symbol == null ? '' : symbol).trim().replace(/^(sh|sz|bj)/i, '');
}

function cacheFile(symbol) {
  return path.join(CACHE_DIR, `${normalizeSymbol(symbol)}_tech_card_summary.json`);
}

/** DJB2（初值 5381、32 位无符号回绕） */
function hashOf(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj || {});
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/** 按字符上限截断；超长时尽量在句末截断，返回值长度不超过 max */
function clampText(s, max) {
  let v = String(s == null ? '' : s).replace(/\r\n/g, '\n').trim();
  if (v.length <= max) return v;
  const budget = Math.max(1, max - 1);
  const cut = v.slice(0, budget);
  const idx = Math.max(
    cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'),
    cut.lastIndexOf('；'), cut.lastIndexOf('\n')
  );
  const head = (idx >= Math.floor(max * 0.45)) ? cut.slice(0, idx + 1) : cut;
  return head.slice(0, max - 1).replace(/[，,、；;：:\s]+$/, '') + '…';
}

/** 去 Markdown / 前缀 / emoji / 分点，压空白；整页总结再限长 */
function cleanSummary(text, max) {
  let out = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  out = out.replace(/^#{1,6}\s+/gm, '');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/^\s*(?:[-*•·]+|\d+[.、)）]|[一二三四五六七八九十]+[、.）)])\s*/gm, '');
  out = out.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '');
  out = out.replace(/^(总结|总览|综上)[：:]\s*/, '');
  out = out.replace(/[ \t]+/g, ' ');
  out = out.replace(/\s*\n+\s*/g, ' ');
  out = out.replace(/\s{2,}/g, ' ').trim();
  return clampText(out, max);
}

/** 卡片原料规范化：白名单过滤、去重、字段截断、封顶 16 张 */
function normalizeCards(cards) {
  const arr = Array.isArray(cards) ? cards : [];
  const seen = new Set();
  const out = [];
  for (const c of arr) {
    const o = c && typeof c === 'object' ? c : {};
    const label = canonicalLabel(o.label);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({
      label,
      raw: String(o.raw == null ? '' : o.raw).replace(/\r\n/g, '\n').trim().slice(0, MAX_RAW_CHARS),
    });
    if (out.length >= MAX_CARDS) break;
  }
  return out;
}

function normalizeContext(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;
  return {
    symbol: normalizeSymbol(c.symbol).slice(0, 12),
    stockName: String(c.stockName == null ? (c.name == null ? '' : c.name) : c.stockName).slice(0, 24),
    quoteDate: String(c.quoteDate == null ? '' : c.quoteDate).slice(0, 10),
    price: num(c.price),
    changePct: num(c.changePct),
    longTermVerdict: String(c.longTermVerdict == null ? '' : c.longTermVerdict).slice(0, 24),
    longTermScore: num(c.longTermScore),
    longTermComponents: (() => {
      const v = c.longTermComponents;
      if (v == null) return '';
      if (typeof v === 'string') return v.slice(0, 240);
      if (typeof v === 'object') {
        try {
          return Object.keys(v).map(k => `${k}=${v[k]}`).join('，').slice(0, 240);
        } catch (e) { return ''; }
      }
      return String(v).slice(0, 240);
    })(),
    longTermWinding: c.longTermWinding === true,
    longTermGate: String(c.longTermGate == null ? '' : c.longTermGate).slice(0, 120),
    shortTermDirection: String(c.shortTermDirection == null ? '' : c.shortTermDirection).slice(0, 24),
    shortTermProbability: String(c.shortTermProbability == null ? '' : c.shortTermProbability).slice(0, 12),
    scenario: String(c.scenario == null ? '' : c.scenario).slice(0, 60),
    dominant: String(c.dominant == null ? '' : c.dominant).slice(0, 24),
    consistent: c.consistent === true,
    accuracy: num(c.accuracy),
    meta: String(c.meta == null ? '' : c.meta).slice(0, 160),
  };
}

function substantiveLength(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return 0;
  return s
    .replace(/暂无数据|暂无单卡解读|暂无|无数据/g, '')
    .replace(/[\s:：,，。.;；!！?？()（）\[\]【】\-—_~～·]/g, '')
    .length;
}

function isSubstantiveCard(card) {
  return !!card && substantiveLength(card.raw) >= SUBSTANCE_MIN_LEN;
}

/** 有效卡计数（有效卡＝剔除占位与空白后长度 ≥ 10 字符） */
function countSubstantiveCards(cards) {
  return normalizeCards(cards).filter(isSubstantiveCard).length;
}

function hasSubstance(cards) {
  return countSubstantiveCards(cards) >= MIN_SUBSTANTIVE_CARDS;
}

/** provider 硬闸：仅阿里百炼（qwen）本地模型可用 */
function isTechSummaryProviderAllowed(cfg) {
  return !!(cfg && cfg.provider === 'qwen');
}

function buildStage1Messages(cards) {
  const norm = normalizeCards(cards);
  let body = JSON.stringify(norm.map(c => ({ label: c.label, raw: c.raw })), null, 1);
  if (body.length > MAX_INPUT_CHARS) body = body.slice(0, MAX_INPUT_CHARS) + '\n…（过长已截断）';
  return [
    { role: 'system', content: STAGE1_SYSTEM_PROMPT },
    { role: 'user', content: '技术面 12 张卡片原料（JSON 数组）：\n' + body },
  ];
}

function buildStage2Messages(cardSummaries, context) {
  const ctx = normalizeContext(context);
  const summaries = (Array.isArray(cardSummaries) ? cardSummaries : [])
    .slice(0, MAX_CARDS)
    .map(it => ({
      label: canonicalLabel(it && it.label) || String((it && it.label) == null ? '' : it.label).slice(0, 40),
      summary: cleanSummary(it && it.summary, MAX_CARD_CHARS),
    }))
    .filter(it => it.label);
  const payload = {
    page: '技术面（价格行为趋势推演 + 技术指标 + 成交量分析）',
    stock: ctx.stockName ? `${ctx.stockName}（${ctx.symbol}）` : ctx.symbol,
    pageContext: {
      行情日期: ctx.quoteDate,
      现价: ctx.price,
      涨跌幅: ctx.changePct,
      长期趋势判定: ctx.longTermVerdict,
      长期趋势评分: ctx.longTermScore,
      评分构成: ctx.longTermComponents,
      缠绕覆盖: ctx.longTermWinding,
      位置闸门: ctx.longTermGate,
      短期动向: ctx.shortTermDirection,
      短期概率: ctx.shortTermProbability,
      推演场景: ctx.scenario,
      主导力量: ctx.dominant,
      长短一致: ctx.consistent,
      技术面准确率: ctx.accuracy,
      数据窗口: ctx.meta,
    },
    单卡解读: summaries,
  };
  let s = JSON.stringify(payload, null, 1);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS) + '\n…（过长已截断）';
  return [
    { role: 'system', content: STAGE2_SYSTEM_PROMPT },
    { role: 'user', content: '页面上下文与 12 条单卡解读（JSON）：\n' + s },
  ];
}

/** 阶段一输出解析：JSON 数组优先，失败按行兜底，按 label 对齐回输入顺序 */
function parseCardSummaries(text, cards) {
  const src = String(text || '').trim();
  const labels = normalizeCards(cards).map(c => c.label);
  let arr = null;
  const i = src.indexOf('[');
  const j = src.lastIndexOf(']');
  if (i >= 0 && j > i) {
    try { arr = JSON.parse(src.slice(i, j + 1)); } catch { arr = null; }
  }
  const out = [];
  if (Array.isArray(arr)) {
    for (const it of arr) {
      if (!it || typeof it !== 'object') continue;
      const label = canonicalLabel(it.label) || String(it.label == null ? '' : it.label).trim();
      const summary = cleanSummary(it.summary, MAX_CARD_CHARS);
      if (label && summary) out.push({ label, summary });
    }
  }
  if (!out.length) {
    for (const line of src.split('\n')) {
      const m = line.match(/^\s*(?:[-*•·]+|\d+[.、)）]|①|②|③|④|⑤|⑥|⑦|⑧|⑨|⑩|⑪|⑫)?\s*([^：:]{1,40})[：:]\s*(.+)$/);
      if (m) {
        const label = canonicalLabel(m[1]) || m[1].trim();
        out.push({ label, summary: cleanSummary(m[2], MAX_CARD_CHARS) });
      }
    }
  }
  const map = new Map();
  for (const o of out) {
    const l = canonicalLabel(o.label) || o.label;
    if (!map.has(l)) map.set(l, o.summary);
  }
  return labels.map(label => ({ label, summary: map.get(label) || '暂无单卡解读' }));
}

function readCache(symbol) {
  const f = cacheFile(symbol);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function sameNaturalDay(iso, now) {
  if (!iso) return false;
  const a = localDate(iso);
  const b = localDate(now || new Date());
  return !!a && a === b;
}

let callLLMImpl = callLLM;
function _setCallLLMForTest(fn) {
  callLLMImpl = typeof fn === 'function' ? fn : callLLM;
}

/**
 * 主入口：两阶段生成。force=false 且同日同版本缓存命中时直接返回缓存，不耗额度。
 * @param {object} opts { symbol, stockName, cards, context, force, cfg, _callLLM }
 */
async function analyzeTechCardSummary(opts) {
  const o = opts || {};
  const sym = normalizeSymbol(o.symbol);
  if (!sym) return { success: false, error: 'NO_SYMBOL', message: '缺少股票代码' };

  const normCards = normalizeCards(o.cards);
  const substantive = normCards.filter(isSubstantiveCard).length;
  if (substantive < MIN_SUBSTANTIVE_CARDS) {
    return { success: false, error: 'NO_CARDS', message: '有效卡片不足 3 张，请先让技术面卡加载完成' };
  }

  const cfg = (o.cfg && typeof o.cfg === 'object') ? o.cfg : loadConfig();
  if (!isTechSummaryProviderAllowed(cfg)) {
    return { success: false, error: 'PROVIDER_NOT_QWEN', message: '技术面总结仅允许使用阿里百炼（通义千问）本地模型' };
  }

  const normCtx = normalizeContext(Object.assign({ symbol: sym, stockName: o.stockName }, o.context || {}));
  const hash = hashOf({ cards: normCards, context: normCtx });

  const cached = readCache(sym);
  if (!o.force && cached && cached.overall && cached.promptVersion === TECH_CARD_SUMMARY_VERSION
      && cached.cardsHash === hash && sameNaturalDay(cached.date)) {
    return {
      success: true, cached: true, symbol: sym, stockName: cached.stockName || normCtx.stockName,
      quoteDate: cached.quoteDate || normCtx.quoteDate,
      cards: cached.cards || [], overall: cached.overall, date: cached.date,
      model: cached.model, promptVersion: cached.promptVersion, cardsHash: cached.cardsHash || '',
    };
  }

  if (!cfg.apiKey) return { success: false, error: 'NO_KEY', message: '请先在「⚙️ AI 设置」中配置 API Key' };
  const modelPick = pickModelFor(cfg, 'local');
  const llmCall = typeof o._callLLM === 'function' ? o._callLLM : callLLMImpl;

  const t0 = Date.now();
  // ---- 阶段一：1 次批量调用，逐卡解读 ----
  const raw1 = await llmCall(cfg.provider, cfg.apiKey, modelPick.model, buildStage1Messages(normCards), {
    webSearch: false, symbol: sym, __taskId: 'tech_card_stage1', __factPack: null,
  });
  const cardSummaries = parseCardSummaries(raw1, normCards);

  // ---- 阶段二：1 次调用，只吃单卡总结 + 白名单上下文（不回喂 raw）----
  const raw2 = await llmCall(cfg.provider, cfg.apiKey, modelPick.model, buildStage2Messages(cardSummaries, normCtx), {
    webSearch: false, symbol: sym, __taskId: 'tech_card_stage2', __factPack: null,
  });
  const overall = cleanSummary(raw2, MAX_OVERALL_CHARS);
  if (!overall) return { success: false, error: 'EMPTY', message: 'AI 返回为空，请重试' };

  const record = {
    symbol: sym,
    stockName: o.stockName || normCtx.stockName || '',
    quoteDate: normCtx.quoteDate || '',
    cards: cardSummaries,
    overall,
    date: new Date().toISOString(),
    model: modelPick.model,
    promptVersion: TECH_CARD_SUMMARY_VERSION,
    cardsHash: hash,
  };
  try {
    ensureDirs();
    fs.writeFileSync(cacheFile(sym), JSON.stringify(record, null, 2), 'utf8');
  } catch (e) {
    console.warn('[技术面总结] 缓存写入失败：' + e.message);
  }
  console.log(`[技术面总结] ${sym} 两阶段完成（${Date.now() - t0}ms，卡片 ${cardSummaries.length} 张，model=${modelPick.model}）`);
  return { success: true, cached: false, ...record };
}

module.exports = {
  analyzeTechCardSummary,
  TECH_CARD_SUMMARY_VERSION,
  CARD_LABELS,
  MAX_CARDS,
  MAX_CARD_CHARS,
  MAX_OVERALL_CHARS,
  MAX_RAW_CHARS,
  MAX_INPUT_CHARS,
  SUBSTANCE_MIN_LEN,
  MIN_SUBSTANTIVE_CARDS,
  isTechSummaryProviderAllowed,
  countSubstantiveCards,
  hasSubstance,
  canonicalLabel,
  // 内部函数导出（守卫脚本用，避免真实调 LLM）
  _normalizeCards: normalizeCards,
  _normalizeContext: normalizeContext,
  _isSubstantiveCard: isSubstantiveCard,
  _substantiveLength: substantiveLength,
  _parseCardSummaries: parseCardSummaries,
  _cleanSummary: cleanSummary,
  _clampText: clampText,
  _hashOf: hashOf,
  _cacheFile: cacheFile,
  _readCache: readCache,
  _buildStage1Messages: buildStage1Messages,
  _buildStage2Messages: buildStage2Messages,
  _setCallLLMForTest,
  STAGE1_SYSTEM_PROMPT,
  STAGE2_SYSTEM_PROMPT,
};