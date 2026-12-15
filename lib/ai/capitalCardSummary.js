/**
 * lib/ai/capitalCardSummary.js —— 资金量能页「本卡总结」（第 66 条，位置＝绿框 B 方案）
 * ---------------------------------------------------------------------------
 * 用户 2026-12-14 21:3x 拍板：
 *   「B 把绿框里「资金面中性偏空」那句换成一段完整总结，
 *    先对页面内的每一个卡片的内容进行解读生成单个卡片总结，
 *    再整合所有卡片总结生成一个当前页面即资金量能的总结」
 *
 * 因此本模块是**物理两阶段**：
 *   阶段一 summarizeCards()：11 张指标卡逐张出一句单卡解读（中间产物，可展示、可审计）；
 *   阶段二 summarizeOverall()：只用阶段一的 11 条单卡总结 + 页面上下文，整合成整页总结。
 * 阶段二**不再**把原始 11 组数字整份喂进去，避免它绕过单卡总结自己重算一遍。
 *
 * 纪律：
 *  - 不取数、不联网，只归纳前端上送的卡片原料；
 *  - 数字只能来自输入，缺数据写「暂无数据」；
 *  - 不给买卖指令；
 *  - 结论档位以页面上下文（finalRank / label）为准，模型不得改写。
 *
 * 缓存：data/ai_cache/{裸6位码}_capital_card_summary.json
 *       门控 = promptVersion + cardsHash + TTL，卡片变了旧总结自动失效。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { CACHE_DIR, CACHE_TTL_MS, ensureDirs, loadConfig } = require('./config');
const { callLLM, pickModelFor } = require('./llm');

const CAPITAL_CARD_SUMMARY_VERSION = '20261214c';
const MAX_CARDS = 20;            // 卡片数上限（防前端误传整页 JSON）
const MAX_CARD_CHARS = 260;      // 单卡输出上限
const MAX_OVERALL_CHARS = 900;   // 整页总结输出硬上限（目标 150-280 字）
const MAX_INPUT_CHARS = 8000;    // 喂模型原料上限

const STAGE1_SYSTEM_PROMPT = `你是 A 股量能分析师的助理。给你一张「资金量能」页上若干指标卡的数据（JSON 数组），逐张写一句解读。

每张卡的输出要求：
- 一句话，不超过 40 字，必须点明「数值或状态 → 方向含义」，例如「主力 20 日净流出 3.97 亿（占流通市值 1.19%），中期资金在撤」。
- 只解释这张卡本身，不预测股价、不给买卖建议、不引用其他卡。
- 数据缺失的卡写「暂无数据」，不要编。
- 输出严格为 JSON 数组，元素形如 {"label":"卡片名","summary":"解读"}，顺序与输入一致，不增不减、不加任何解释文字。`;

const STAGE2_SYSTEM_PROMPT = `你是顶级商业主编。下面给你一张「资金量能」卡的全部单卡解读，以及页面上下文（结论档位、净率、权重、前置否决、口径说明）。

把它们整合成「一段」整页总结，直接放进页面顶部的横幅里。要求：
1. 长度 150~280 字，一段话，不分点、不用 Markdown 井号、不用 emoji。
2. 内部顺序固定：①一句结论（方向 + 档位，档位必须与上下文一致，不得改写）→ ②最关键的 2~3 个数值依据（必须来自单卡解读）→ ③当前最值得盯的矛盾或风险点 → ④一句大白话收尾（可用比喻）。
3. 不要把 11 条单卡解读逐条复述一遍，要合并同类项、只留能支撑结论的。
4. 数字只能来自输入，输入没有的一律不写；不得给买卖指令；不得预测具体涨跌幅度。
5. 只输出这段总结正文，不要标题、不要「总结：」前缀。`;

function normalizeSymbol(symbol) {
  return String(symbol == null ? '' : symbol).trim().replace(/^(sh|sz|bj)/i, '');
}

function cacheFile(symbol) {
  return path.join(CACHE_DIR, `${normalizeSymbol(symbol)}_capital_card_summary.json`);
}

function hashOf(obj) {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj || {});
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

function clampText(s, max) {
  let v = String(s == null ? '' : s).replace(/\r\n/g, '\n').trim();
  if (v.length > max) {
    const cut = v.slice(0, max);
    const idx = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('\n'));
    v = (idx > max * 0.5 ? cut.slice(0, idx + 1) : cut) + '…';
  }
  return v;
}

/** 去 Markdown 装饰、压空白；整页总结再限长 */
function cleanSummary(text, max) {
  let out = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  out = out.replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/^(总结|总览|综上)[：:]\s*/, '');
  out = out.replace(/[ \t]+/g, ' ');
  out = out.replace(/\n{2,}/g, '\n').trim();
  return clampText(out, max);
}

/** 卡片原料规范化：只留渲染所需字段，挡掉前端误传的整页 JSON */
function normalizeCards(cards) {
  const arr = Array.isArray(cards) ? cards : [];
  return arr.slice(0, MAX_CARDS).map((c) => {
    const o = c && typeof c === 'object' ? c : {};
    return {
      label: String(o.label == null ? '' : o.label).slice(0, 24),
      raw: String(o.raw == null ? '' : o.raw).slice(0, 60),
      weight: (typeof o.weight === 'number' && isFinite(o.weight)) ? o.weight : null,
      points: (typeof o.points === 'number' && isFinite(o.points)) ? o.points : null,
      display: String(o.display == null ? '' : o.display).slice(0, 24),
      counted: o.counted !== false,
      missing: !!o.missing,
      note: String(o.note == null ? '' : o.note).slice(0, 80),
    };
  }).filter(c => c.label);
}

function normalizeContext(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;
  return {
    symbol: String(c.symbol == null ? '' : c.symbol).slice(0, 12),
    name: String(c.name == null ? '' : c.name).slice(0, 20),
    label: String(c.label == null ? '' : c.label).slice(0, 24),
    finalRank: num(c.finalRank),
    scoreRank: num(c.scoreRank),
    rankDropped: num(c.rankDropped),
    netRate: num(c.netRate),
    avail: num(c.avail),
    evidence: String(c.evidence == null ? '' : c.evidence).slice(0, 160),
    constraint: String(c.constraint == null ? '' : c.constraint).slice(0, 160),
    stageConclusion: String(c.stageConclusion == null ? '' : c.stageConclusion).slice(0, 160),
    vetoHits: Array.isArray(c.vetoHits) ? c.vetoHits.slice(0, 8).map(v => String(v).slice(0, 24)) : [],
    gateNote: String(c.gateNote == null ? '' : c.gateNote).slice(0, 200),
    flowSourceLabel: String(c.flowSourceLabel == null ? '' : c.flowSourceLabel).slice(0, 120),
    extraNotes: Array.isArray(c.extraNotes) ? c.extraNotes.slice(0, 6).map(v => String(v).slice(0, 120)) : [],
  };
}

function hasSubstance(cards) {
  return normalizeCards(cards).length >= 3;
}

function buildStage1Messages(cards) {
  return [
    { role: 'system', content: STAGE1_SYSTEM_PROMPT },
    { role: 'user', content: '各指标卡数据（JSON 数组）：\n' + JSON.stringify(normalizeCards(cards), null, 1) },
  ];
}

function buildStage2Messages(cardSummaries, context) {
  const ctx = normalizeContext(context);
  const payload = {
    page: '资金量能（量价 × 价格位置 × 量能行为）',
    stock: ctx.name ? `${ctx.name}（${ctx.symbol}）` : ctx.symbol,
    conclusion: {
      档位: ctx.finalRank,
      计分档: ctx.scoreRank,
      压档数: ctx.rankDropped,
      定性: ctx.label,
      净率: ctx.netRate,
      可计权重: ctx.avail,
    },
    三段账: { 证据: ctx.evidence, 前置约束: ctx.constraint, 结论: ctx.stageConclusion },
    前置否决命中: ctx.vetoHits,
    闸门说明: ctx.gateNote,
    资金口径: ctx.flowSourceLabel,
    其他口径: ctx.extraNotes,
    单卡解读: cardSummaries,
  };
  let s = JSON.stringify(payload, null, 1);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS) + '\n…（过长已截断）';
  return [
    { role: 'system', content: STAGE2_SYSTEM_PROMPT },
    { role: 'user', content: '页面上下文与单卡解读（JSON）：\n' + s },
  ];
}

/** 阶段一输出解析：容错取 JSON 数组；失败则按行兜底 */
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
      const label = String(it.label == null ? '' : it.label).trim();
      const summary = cleanSummary(it.summary, MAX_CARD_CHARS);
      if (label && summary) out.push({ label, summary });
    }
  }
  if (!out.length) {
    // 兜底：按行「卡片名：解读」解析，避免整段失败
    for (const line of src.split('\n')) {
      const m = line.match(/^\s*[-*\d.、]*\s*([^：:]{1,24})[：:]\s*(.+)$/);
      if (m) out.push({ label: m[1].trim(), summary: cleanSummary(m[2], MAX_CARD_CHARS) });
    }
  }
  // 顺序对齐到输入卡片：模型漏掉的补「暂无单卡解读」，多出来的丢弃
  const map = new Map(out.map(o => [o.label, o.summary]));
  return labels.map(label => ({ label, summary: map.get(label) || '暂无单卡解读' }));
}

function readCache(symbol) {
  const f = cacheFile(symbol);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

/**
 * 主入口：两阶段生成。force=false 且缓存新鲜时直接返回缓存，不耗额度。
 * 返回 { success, cached, cards:[{label,summary}], overall, ... }
 */
async function analyzeCapitalCardSummary({ symbol, stockName, cards, context, force } = {}) {
  const sym = normalizeSymbol(symbol);
  if (!sym) return { success: false, error: 'NO_SYMBOL', message: '缺少股票代码' };
  const normCards = normalizeCards(cards);
  if (!hasSubstance(normCards)) {
    return { success: false, error: 'NO_CARDS', message: '缺少指标卡数据，请先让资金量能卡加载完成' };
  }
  const normCtx = normalizeContext(context);
  const hash = hashOf({ cards: normCards, ctx: normCtx });

  const cached = readCache(sym);
  if (!force && cached && cached.overall && cached.promptVersion === CAPITAL_CARD_SUMMARY_VERSION && cached.cardsHash === hash) {
    const t = cached.date ? new Date(cached.date).getTime() : 0;
    if (t && Date.now() - t < CACHE_TTL_MS) {
      // [第73条] 命中缓存也把 cardsHash/promptVersion 一并返回：
      //   GET 侧要拿它跟当前输入比对（input-changed 判据），返回体缺 hash 就只能空转（Trae M4）。
      return {
        success: true, cached: true, symbol: sym, stockName: cached.stockName || stockName,
        cards: cached.cards || [], overall: cached.overall, date: cached.date,
        model: cached.model, promptVersion: cached.promptVersion, cardsHash: cached.cardsHash || '',
      };
    }
  }

  const cfg = loadConfig();
  if (!cfg || !cfg.apiKey) return { success: false, error: 'NO_KEY', message: '请先在「⚙️ AI 设置」中配置 API Key' };
  const modelPick = pickModelFor(cfg, 'local');

  const t0 = Date.now();
  // ---- 阶段一：逐卡解读 ----
  const raw1 = await callLLM(cfg.provider, cfg.apiKey, modelPick.model, buildStage1Messages(normCards), {
    webSearch: false, symbol: sym, __taskId: 'capital_card_stage1', __factPack: null,
  });
  const cardSummaries = parseCardSummaries(raw1, normCards);

  // ---- 阶段二：只拿单卡总结整合（不再回喂原始数字表）----
  const raw2 = await callLLM(cfg.provider, cfg.apiKey, modelPick.model, buildStage2Messages(cardSummaries, normCtx), {
    webSearch: false, symbol: sym, __taskId: 'capital_card_stage2', __factPack: null,
  });
  const overall = cleanSummary(raw2, MAX_OVERALL_CHARS);
  if (!overall) return { success: false, error: 'EMPTY', message: 'AI 返回为空，请重试' };

  const record = {
    symbol: sym,
    stockName: stockName || normCtx.name || '',
    cards: cardSummaries,
    overall,
    date: new Date().toISOString(),
    model: modelPick.model,
    promptVersion: CAPITAL_CARD_SUMMARY_VERSION,
    cardsHash: hash,
  };
  try {
    ensureDirs();
    fs.writeFileSync(cacheFile(sym), JSON.stringify(record, null, 2), 'utf8');
  } catch (e) {
    // 缓存写失败不影响本次展示，但要留痕
    console.warn('[资金量能总结] 缓存写入失败：' + e.message);
  }
  console.log(`[资金量能总结] ${sym} 两阶段完成（${Date.now() - t0}ms，卡片 ${cardSummaries.length} 张，model=${modelPick.model}）`);
  return { success: true, cached: false, ...record };
}

module.exports = {
  analyzeCapitalCardSummary,
  CAPITAL_CARD_SUMMARY_VERSION,
  // 内部函数导出（守卫脚本用，避免真实调 LLM）
  _normalizeCards: normalizeCards,
  _normalizeContext: normalizeContext,
  _hasSubstance: hasSubstance,
  _parseCardSummaries: parseCardSummaries,
  _cleanSummary: cleanSummary,
  _hashOf: hashOf,
  _cacheFile: cacheFile,
  _readCache: readCache,
  _buildStage1Messages: buildStage1Messages,
  _buildStage2Messages: buildStage2Messages,
  STAGE1_SYSTEM_PROMPT,
  STAGE2_SYSTEM_PROMPT,
};
