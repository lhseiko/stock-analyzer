#!/usr/bin/env node
/**
 * scripts/r95_capital_summary_daily.js — 第 95 条 资金总结日更（外部 cron 多槽幂等）
 * ---------------------------------------------------------------------------
 * 目标：每个交易日盘后，把自选股的「资金量能综合判断」两阶段 AI 总结
 *      （逐卡解读 11 卡 → 整页总结）自动刷新到 data/ai_cache/<6位>_capital_card_summary.json。
 *
 * 用户已拍板（07-最终方案.md v1）：Q1=甲（15:45 起 + 数据到位才生成 + 5 槽）、
 * Q2=仅交易日、Q3=确认 8 只 / 16 次/日 / 约 3–4.5 万 token。
 *
 * 铁律：
 *  - 北京 now < 15:45 → skip/pending、exit 0、0 次 LLM（Trae 17:04 会签附注①）；
 *  - 数据到位闸：moneyFlow.asOf===today && moneyFlow.mainNetMeta.lastDate===today
 *    且 history 末根 date===today；不满足 → pending、0 次 LLM、不写缓存；
 *  - 不写空缓存；失败不覆盖旧缓存（模块自身 :248 行为也已保证）；
 *  - 只处理 loadWatchlist() 自选股；非交易日跳过；不改任何前端/服务端文件。
 *
 * 用法：node scripts/r95_capital_summary_daily.js [--dry-run] [--symbols=601318,600909]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LOCK_NAME = 'r95-capital-summary';
const ENTRY_HOUR = 15;
const ENTRY_MINUTE = 45;
const ENTRY_MINUTES = ENTRY_HOUR * 60 + ENTRY_MINUTE;
const LAST_SLOT_MINUTES = 20 * 60 + 15;
const SLOTS = ['15:45', '16:10', '16:45', '17:30', '20:15'];
const STOCK_TIMEOUT_MS = 15000;

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const dryRun = args.includes('--dry-run');
  let symbols = null;
  for (const a of args) {
    if (String(a).startsWith('--symbols=')) {
      const raw = String(a).slice('--symbols='.length);
      const arr = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (arr.length) symbols = arr;
    }
  }
  return { dryRun, symbols };
}

function bjMinutesOfDay(bjPartsFn, now) {
  const p = bjPartsFn(now) || {};
  return Number(p.hour) * 60 + Number(p.minute);
}

function isBeforeEntryTime(bjPartsFn, now) {
  return bjMinutesOfDay(bjPartsFn, now) < ENTRY_MINUTES;
}

function isAtOrAfterLastSlot(bjPartsFn, now) {
  return bjMinutesOfDay(bjPartsFn, now) >= LAST_SLOT_MINUTES;
}

function resolveSlot(bjPartsFn, now) {
  const mins = bjMinutesOfDay(bjPartsFn, now);
  let chosen = 'pre';
  for (const s of SLOTS) {
    if (parseHHMM(s) <= mins) chosen = s;
  }
  return chosen;
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(1, Number(ms) || STOCK_TIMEOUT_MS));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    timeout,
  ]);
}

/**
 * 与 public/js/app.js `_collectCapitalCards`（:2895-2930）逐字段同构。
 * 本轮不改前端（不改 app.js / capitalCharts.js、不 bump_version），故脚本内保留这份映射，
 * 由 scripts/test_r95_capital_summary_daily.js A3 用全字段 deepEqual 守卫防漂移。
 * 源：public/js/app.js _collectCapitalCards。
 */
function buildCapitalCardInput(data, CapitalChartsImpl) {
  const CC = CapitalChartsImpl || require(path.join(ROOT, 'public', 'js', 'capitalCharts.js')).CapitalCharts;
  const parts = (CC && typeof CC.buildConclusionParts === 'function')
    ? CC.buildConclusionParts(data) : null;
  const v = (parts && parts.verdict) || {};
  const items = Array.isArray(v.digestItems) ? v.digestItems : [];
  const ts = v.threeStage || {};
  const dg = v.digest || {};
  const cards = items.map(it => ({
    label: it.label,
    raw: it.raw,
    weight: it.weight,
    points: it.points,
    display: it.display,
    counted: it.counted !== false,
    missing: !!it.missing,
    note: it.note || '',
  }));
  const context = {
    symbol: data && data.symbol,
    name: data && data.name,
    label: v.label || '',
    finalRank: v.finalRank,
    scoreRank: v.scoreRank,
    rankDropped: v.rankDropped,
    netRate: dg.netRate,
    avail: dg.avail,
    evidence: ts.evidence ? `净率 ${ts.evidence.netRate}（可计 ${ts.evidence.avail}/15 分权重）→ 计分档 ${ts.evidence.scoreRank}` : '',
    constraint: ts.constraint ? `命中「${(ts.constraint.hitLabels || []).join('、') || '无'}」→ 折损 ${ts.constraint.loss}` : '',
    stageConclusion: ts.conclusion ? `结论档 ${ts.conclusion.finalRank}` : '',
    vetoHits: Array.isArray(v.veto) ? v.veto.filter(x => x && x.hit).map(x => x.label) : [],
    gateNote: v.gateNote || '',
    flowSourceLabel: v.flowSourceLabel || '',
    extraNotes: [],
  };
  return { cards, context };
}

function computeCardsHash(cards, context, cardSummary) {
  return cardSummary._hashOf({
    cards: cardSummary._normalizeCards(cards),
    ctx: cardSummary._normalizeContext(context),
  });
}

function checkDataReady(data, history, today) {
  if (!data) return { ok: false, reason: 'no-data' };
  const mf = data.moneyFlow;
  if (!mf) return { ok: false, reason: 'moneyFlow-missing' };
  if (mf.asOf !== today) return { ok: false, reason: `moneyFlow.asOf=${mf.asOf == null ? '-' : mf.asOf}` };
  const meta = mf.mainNetMeta;
  if (!meta || meta.lastDate !== today) {
    return { ok: false, reason: `mainNetMeta.lastDate=${meta && meta.lastDate != null ? meta.lastDate : '-'}` };
  }
  const lastBar = Array.isArray(history) && history.length ? history[history.length - 1] : null;
  if (!lastBar || lastBar.date !== today) {
    return { ok: false, reason: `lastBar.date=${lastBar && lastBar.date != null ? lastBar.date : '-'}` };
  }
  return { ok: true };
}

function createDefaultDeps() {
  const { localDate, bjParts, localDateTime } = require(path.join(ROOT, 'lib', 'localDate'));
  const { isTradingDay } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));
  const { loadConfig } = require(path.join(ROOT, 'lib', 'ai', 'config'));
  const lock = require(path.join(ROOT, 'lib', 'singleInstanceLock'));
  const { loadWatchlist } = require(path.join(ROOT, 'lib', 'emMainnetFetch'));
  const stockData = require(path.join(ROOT, 'lib', 'stockData'));
  const capitalFlow = require(path.join(ROOT, 'lib', 'capitalFlow'));
  const cardSummary = require(path.join(ROOT, 'lib', 'ai', 'capitalCardSummary'));
  const CapitalCharts = require(path.join(ROOT, 'public', 'js', 'capitalCharts.js')).CapitalCharts;
  const logDir = path.join(ROOT, 'logs');
  const stateFile = path.join(ROOT, 'data', 'r95_capital_summary_run.json');

  function logFileOf(date) {
    return path.join(logDir, `r95-capital-summary-${String(date || '').replace(/-/g, '')}.log`);
  }
  return {
    localDate,
    bjParts,
    localDateTime,
    isTradingDay,
    loadConfig,
    acquireLock: (name, opts) => lock.acquire(name, opts),
    releaseLock: (handle) => lock.release(handle),
    loadWatchlist,
    readCache: (sym) => cardSummary._readCache(sym),
    getQuote: stockData.getQuote,
    getHistory: stockData.getHistory,
    analyzeCapitalFlow: capitalFlow.analyzeCapitalFlow,
    analyzeCapitalCardSummary: cardSummary.analyzeCapitalCardSummary,
    cardSummary,
    CapitalCharts,
    stockTimeoutMs: STOCK_TIMEOUT_MS,
    appendLog: (date, line) => {
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(logFileOf(date), line + '\n', 'utf8');
    },
    readState: () => {
      try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return null; }
    },
    writeState: (obj) => {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8');
    },
    log: (...a) => console.log(...a),
    error: (...a) => console.error(...a),
    env: process.env,
  };
}

/**
 * 主入口（测试可注入 now 与 deps）。
 * @param {Date|string|number} now
 * @param {object} depsInput 覆盖默认依赖，便于零网络测试
 * @returns {Promise<{exitCode:number, today:string, reason?:string, results:object, state?:object}>}
 */
async function main(now = new Date(), depsInput = {}) {
  const deps = Object.assign({}, createDefaultDeps(), depsInput || {});
  const nowDate = now instanceof Date ? now : new Date(now);
  const today = deps.localDate(nowDate);
  const env = deps.env || process.env;
  const args = Object.assign({ dryRun: false, symbols: null }, deps.args || {});
  const logLine = (msg) => {
    try { deps.appendLog(today, msg); } catch (_) { /* 日志失败不阻断主流程 */ }
  };
  const logBoth = (msg) => { logLine(msg); deps.log(msg); };

  // ① 交易日闸（Q2=仅交易日）
  if (!deps.isTradingDay(today)) {
    logBoth(`[skip] non-trading-day date=${today}`);
    return { exitCode: 0, today, reason: 'non-trading-day', results: {} };
  }

  // ② 时间闸（Trae 附注① / A11）：北京 now < 15:45 → 不取数、不调 LLM、exit 0
  if (isBeforeEntryTime(deps.bjParts, nowDate)) {
    logBoth(`[skip] pending-entry-time date=${today} bj=${deps.localDateTime(nowDate)} entry=${ENTRY_HOUR}:${String(ENTRY_MINUTE).padStart(2, '0')}`);
    return { exitCode: 0, today, reason: 'before-15:45', results: {} };
  }

  // ③ 后台 AI 关闭开关（沿用既有 SA_NO_BG_AI 约定 + 本条专用开关）
  if (env.SA_NO_BG_AI === '1' || env.SA_NO_R95_CAPITAL_AI === '1') {
    logBoth(`[skip] disabled-by-env date=${today}`);
    return { exitCode: 0, today, reason: 'disabled-by-env', results: {} };
  }

  // ④ provider 运行时硬校验（不只看测试配置）
  let cfg = null;
  try { cfg = deps.loadConfig(); } catch (_) { cfg = null; }
  if (!cfg || cfg.provider !== 'volc') {
    logBoth(`[fail] provider-not-volc date=${today} provider=${(cfg && cfg.provider) || 'none'}`);
    return { exitCode: 1, today, reason: 'provider-not-volc', results: {} };
  }

  // ⑤ 单实例锁
  const lock = deps.acquireLock(LOCK_NAME, { meta: { job: LOCK_NAME, date: today } });
  if (!lock || !lock.ok) {
    logBoth(`[skip] lock-held date=${today} reason=${(lock && lock.reason) || 'held'}`);
    return { exitCode: 2, today, reason: 'lock-held', results: {} };
  }

  const results = {};
  try {
    const watchMap = deps.loadWatchlist();
    let entries = Array.from((watchMap && typeof watchMap.entries === 'function' ? watchMap.entries() : []) || [])
      .map(([s, n]) => [String(s || '').trim(), String(n || '').trim()])
      .filter(([s]) => !!s);
    if (Array.isArray(args.symbols) && args.symbols.length) {
      const allow = new Set(args.symbols.map(s => String(s || '').trim()));
      entries = entries.filter(([s]) => allow.has(s));
    }

    const slot = resolveSlot(deps.bjParts, nowDate);
    const afterLast = isAtOrAfterLastSlot(deps.bjParts, nowDate);

    for (const [sym, name] of entries) {
      const t0 = Date.now();
      try {
        // 当日已成功？按北京自然日、逐只判
        const cached = deps.readCache(sym);
        if (cached && deps.localDate(cached.date) === today
          && cached.promptVersion === deps.cardSummary.CAPITAL_CARD_SUMMARY_VERSION
          && cached.overall) {
          const ms = Date.now() - t0;
          results[sym] = { status: 'skip', reason: 'already-done-today', ms, hash: cached.cardsHash || '' };
          logLine(`[skip] ${sym} already-done-today hash=${cached.cardsHash || ''} ms=${ms}`);
          continue;
        }

        // 取数（与 routes/capitalFlowRoutes.js 同路径）
        const quote = await deps.getQuote(sym);
        if (!quote) {
          const ms = Date.now() - t0;
          results[sym] = { status: 'fail', reason: 'empty-quote', ms, hash: '' };
          logLine(`[fail] ${sym} empty-quote ms=${ms}`);
          continue;
        }
        let history = await deps.getHistory(sym, 'daily');
        if (!Array.isArray(history)) history = [];

        const stockName = name || (quote && quote.name) || '';
        const data = await withTimeout(
          Promise.resolve().then(() => deps.analyzeCapitalFlow(sym, stockName, quote, history)),
          deps.stockTimeoutMs,
          `资金量能分析超时（>${Math.round((Number(deps.stockTimeoutMs) || STOCK_TIMEOUT_MS) / 1000)}s）`
        );

        // 数据到位闸（must）
        const ready = checkDataReady(data, history, today);
        if (!ready.ok) {
          const ms = Date.now() - t0;
          const reason = afterLast
            ? `data-not-ready(${ready.reason});skipped-after-20:15`
            : `data-not-ready(${ready.reason})`;
          results[sym] = { status: 'pending', reason, ms, hash: '', skippedToday: afterLast };
          logLine(`[${afterLast ? 'skip-today' : 'pending'}] ${sym} ${reason} ms=${ms}`);
          continue;
        }

        const { cards, context } = buildCapitalCardInput(data, deps.CapitalCharts);
        const calcHash = computeCardsHash(cards, context, deps.cardSummary);

        if (args.dryRun) {
          const ms = Date.now() - t0;
          results[sym] = { status: 'dry-run', reason: `ready-cards-${cards.length}`, ms, hash: calcHash };
          logLine(`[dry-run] ${sym} cards=${cards.length} hash=${calcHash} ms=${ms}`);
          continue;
        }

        const tLlm = Date.now();
        const res = await deps.analyzeCapitalCardSummary({
          symbol: sym,
          stockName,
          cards,
          context,
          force: true,
        });
        const ms = Date.now() - tLlm;
        if (res && res.success === true) {
          const hash = res.cardsHash || calcHash;
          results[sym] = { status: 'ok', ms, hash };
          logLine(`[ok] ${sym} cards=${cards.length} hash=${hash} ms=${ms}`);
        } else {
          const reason = (res && (res.error || res.message)) || 'summary-failed';
          results[sym] = { status: 'fail', reason, ms, hash: '' };
          logLine(`[fail] ${sym} summary-failed reason=${reason} ms=${ms}`);
        }
      } catch (e) {
        const ms = Date.now() - t0;
        const reason = (e && e.message) || String(e);
        results[sym] = { status: 'fail', reason, ms, hash: '' };
        logLine(`[fail] ${sym} error=${reason} ms=${ms}`);
      }
    }

    // 收尾：状态文件（dry-run 不写缓存/状态）+ 汇总日志
    const state = { date: today, at: nowDate.toISOString(), slot, results };
    if (!args.dryRun) {
      const prev = typeof deps.readState === 'function' ? deps.readState() : null;
      if (prev && prev.date === today && prev.results && typeof prev.results === 'object') {
        const merged = {};
        for (const [sym, r] of Object.entries(prev.results)) merged[sym] = r;
        for (const [sym, r] of Object.entries(results)) {
          // 同日后续槽已成功过的，不把 ok 降级成 skip
          if (merged[sym] && merged[sym].status === 'ok' && r.status === 'skip') {
            merged[sym] = Object.assign({}, merged[sym], { lastSkippedAt: nowDate.toISOString() });
          } else {
            merged[sym] = r;
          }
        }
        state.results = merged;
      }
      try { deps.writeState(state); } catch (e) { logLine(`[warn] write-state-failed reason=${(e && e.message) || e}`); }
    }

    const vals = Object.values(results);
    const counts = {
      ok: vals.filter(r => r.status === 'ok').length,
      skip: vals.filter(r => r.status === 'skip').length,
      pending: vals.filter(r => r.status === 'pending').length,
      fail: vals.filter(r => r.status === 'fail').length,
      dryRun: vals.filter(r => r.status === 'dry-run').length,
    };
    const summary = `[summary] date=${today} slot=${slot} ok=${counts.ok} skip=${counts.skip} pending=${counts.pending} fail=${counts.fail}${args.dryRun ? ` dryRun=${counts.dryRun}` : ''}`;
    logBoth(summary);
    const exitCode = counts.fail > 0 ? 1 : 0;
    return { exitCode, today, slot, results, state: args.dryRun ? null : state };
  } finally {
    try { deps.releaseLock(lock); } catch (_) { /* ignore */ }
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  main(new Date(), { args }).then((r) => {
    process.exitCode = r.exitCode;
  }).catch((e) => {
    console.error('[r95] fatal error:', (e && e.stack) || e);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  buildCapitalCardInput,
  checkDataReady,
  computeCardsHash,
  parseArgs,
  resolveSlot,
  isBeforeEntryTime,
  isAtOrAfterLastSlot,
  SLOTS,
  ENTRY_HOUR,
  ENTRY_MINUTE,
  LOCK_NAME,
  STOCK_TIMEOUT_MS,
};