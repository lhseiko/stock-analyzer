#!/usr/bin/env node
/**
 * financeHistory.js — 任务卡 #062：月末财务历史采集与同比/环比历史化
 * ============================================================================
 * 边界（用户裁决）：
 *   1. 只采集自选股（data/watchlist.json），不采最近查看、不采全市场。
 *   2. “每月最后一天”= 本月最后一个交易日；非交易日不触发。
 *   3. 只持久化「财报不直接披露、免费平台不保存历史」的累计/滚动快照：
 *      PE(TTM) / PEG / PS(TTM) / 滚动归母净利润(TTM)；不保存 PB/ROE/毛利率等财报可回溯指标。
 *      2026-11-30 用户裁决 B：PS(TTM) 与 PE(TTM) 同为「每日市值 ÷ 滚动 12 个月财务数」，
 *      按同一口径纳入月末留档；但只收东财 PS_TTM，本地「总市值÷营收」兜底不是 TTM，不冒充快照。
 *   4. 采集状态写在 series.extra（status/ready|missing|failed、month、collectedAt、source），
 *      不新增数据库 schema。as_of 只允许真实交易日，禁止用运行日冒充数据日。
 *   5. 同比/环比一律基于已落盘月末快照；历史不足返回明确缺失状态，不估算。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('./db');
const { isTradingDay, nextTradingDay } = require('./cnTradingCalendar');
const { localDate } = require('./localDate');

const ROOT = path.join(__dirname, '..');
const WATCHLIST_FILE = path.join(ROOT, 'data', 'watchlist.json');
// 最近一次读库/读清单错误（不静默吞错；供状态查询和排障，不进主数据）。
let lastError = null;

// 白名单：只存财报不披露/免费平台不保历史的滚动快照，不是所有关键财务指标。
const HISTORY_METRICS = {
  pe_ttm: { label: 'PE(TTM)', higherBetter: false, unit: '', sourceHint: '东方财富估值(优先)' },
  peg: { label: 'PEG', higherBetter: false, unit: '', sourceHint: '东方财富估值(stock_value_em)' },
  ps_ttm: { label: 'PS(TTM)', higherBetter: false, unit: '', sourceHint: '东方财富估值(PS_TTM)' },
  net_profit_ttm: { label: '滚动归母净利润(TTM)', higherBetter: true, unit: '亿', sourceHint: '东方财富F10利润表(本机TTM计算)' },
};

function num(v) {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
  return isFinite(n) ? n : null;
}

/** 是否本月最后一个交易日（单一权威交易日日历；下个交易日跨月即为月末） */
function isLastTradingDayOfMonth(dateStr) {
  const d = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !isTradingDay(d)) return false;
  const nxt = nextTradingDay(d);
  if (nxt === d) return false; // 日历无法判断时保守返回 false，不把不确定的日子当月末
  return nxt.slice(0, 7) !== d.slice(0, 7);
}

function readWatchlistSymbols() {
  try {
    if (!fs.existsSync(WATCHLIST_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(WATCHLIST_FILE, 'utf8'));
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    return arr.map(x => String((x && x.symbol) || '').replace(/^(sh|sz|bj)/i, '').slice(0, 6))
      .filter(s => /^\d{6}$/.test(s) && !seen.has(s) && seen.add(s));
  } catch (e) { lastError = `readWatchlist: ${(e && e.message) || e}`; return []; }
}

/** 从季报累计序列还原滚动归母净利润（亿元）；财报不直接披露该值，故需本地落盘。 */
function netProfitTtmYi(f) {
  const rows = Array.isArray(f && f.zyzbHistory) ? f.zyzbHistory : [];
  const pick = (r) => num(r && (r.PARENTNETPROFIT != null ? r.PARENTNETPROFIT : r.PARENT_NETPROFIT));
  const rowsD = rows.map(r => ({ r, d: String((r && r.REPORT_DATE) || '').slice(0, 10) }))
    .filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.d) && pick(x.r) != null)
    .sort((a, b) => b.d.localeCompare(a.d));
  if (!rowsD.length) return null;
  const latest = rowsD[0];
  if (latest.d.slice(5) === '12-31') return pick(latest.r) / 1e8;
  const y = latest.d.slice(0, 4);
  const py = String(parseInt(y, 10) - 1);
  const same = rowsD.find(x => x.d === py + latest.d.slice(4));
  const fy = rowsD.find(x => x.d === py + '-12-31');
  if (!same || !fy) return null;
  return (pick(fy.r) + pick(latest.r) - pick(same.r)) / 1e8;
}

/** 提取本次快照的三个白名单指标；优先东财口径，缺失不编造。 */
function extractSnapshot(quote) {
  const f = (quote && quote.fundamentals) || {};
  const emPe = num(f.pegPeTtm);
  const pe = emPe != null && emPe > 0 ? emPe : num(f.pe);
  const peg = num(f.peg);
  const np = netProfitTtmYi(f);
  // PS 口径闸门：只有「东方财富估值(PS_TTM)」才是滚动 12 个月口径；
  // 本地兜底「总市值÷营业收入」是单期口径，不写入 ps_ttm，避免两种口径混算（数据一致性铁律）。
  const isPsTtm = /PS_TTM/.test(String(f.psSource || ''));
  const ps = isPsTtm ? num(f.ps) : null;
  return {
    pe_ttm: { value: pe != null && pe > 0 ? pe : null, source: emPe != null && emPe > 0 ? (f.pegSource || '东方财富估值') : (f.peSource || '腾讯行情') },
    peg: { value: peg != null && peg > 0 ? peg : null, source: f.pegSource || HISTORY_METRICS.peg.sourceHint },
    ps_ttm: {
      value: ps != null && ps > 0 ? ps : null,
      source: isPsTtm ? (f.psSource || HISTORY_METRICS.ps_ttm.sourceHint) : '未取到东财 PS_TTM（本地兜底非 TTM，不入库）',
    },
    net_profit_ttm: { value: np, source: HISTORY_METRICS.net_profit_ttm.sourceHint },
  };
}

function rowAsOf(row) { return String((row && row.as_of) || '').slice(0, 10); }
function rowMonth(row) { return rowAsOf(row).slice(0, 7); }
function rowReady(row) {
  return !!row && row.value != null && !(row.extra && (row.extra.status === 'failed' || row.extra.status === 'missing'));
}

/**
 * 月末快照同比/环比（纯函数，可零网络守卫）。
 * rows: db.getSeries 结果；current: 当前展示值（来自接口，不作为落盘数据）。
 */
function buildHistoryDims({ rows, metricKey, current, asOfDate } = {}) {
  const def = HISTORY_METRICS[metricKey];
  if (!def) return null;
  const valid = (Array.isArray(rows) ? rows : []).filter(rowReady).sort((a, b) => rowAsOf(a).localeCompare(rowAsOf(b)));
  const asOf = String(asOfDate || '').slice(0, 10);
  const ym = asOf.slice(0, 7);
  const cur = num(current);
  const months = new Set(valid.map(rowMonth));
  const histCount = months.size;

  const naCount = (need, label) => ({ available: false, text: `历史不足（已有 ${histCount} 期月末快照，需 ${need} 期，暂不计算${label}）`, signal: null });

  const qoqRow = ym ? valid.filter(r => rowMonth(r) < ym).pop() : null;
  const ymLastYear = ym ? (String(parseInt(ym.slice(0, 4), 10) - 1) + ym.slice(4)) : '';
  const yoyRow = ymLastYear ? valid.filter(r => rowMonth(r) === ymLastYear).pop() : null;

  const unit = def.unit;
  const valTxt = (v) => `${v.toFixed(2)}${unit}`;
  const sigOf = (pct) => {
    if (pct == null || Math.abs(pct) < 0.05) return 'neutral';
    return (pct > 0) === def.higherBetter ? 'bull' : 'bear';
  };
  const dimOf = (prevRow, label) => {
    if (cur == null || !prevRow) return naCount(label === '同比' ? 13 : 2, label);
    const base = num(prevRow.value);
    if (base == null || base === 0) return { available: false, text: '不可比（历史快照基期为 0）', signal: null };
    if (base < 0 && def.higherBetter) return { available: false, text: '不可比（历史快照基期为负）', signal: null };
    const pct = ((cur - base) / Math.abs(base)) * 100;
    const sig = sigOf(pct);
    const dir = pct >= 0 ? '+' : '';
    return { available: true, text: `${label}(月末快照) ${dir}${pct.toFixed(2)}%（当前 ${valTxt(cur)} vs ${rowAsOf(prevRow)} ${valTxt(base)}）`, signal: sig, pct };
  };

  const yoy = dimOf(yoyRow, '同比');
  const qoq = dimOf(qoqRow, '环比');
  let marginal;
  if (yoy.available && qoq.available) {
    const dpp = yoy.pct - qoq.pct;
    marginal = { available: true, text: `同比 ${yoy.pct.toFixed(2)}% / 环比 ${qoq.pct.toFixed(2)}%，边际 ${dpp >= 0 ? '+' : ''}${dpp.toFixed(2)}pp`, signal: sigOf(dpp) };
  } else {
    marginal = { available: false, text: '不可得（同比/环比月末快照历史不足）', signal: null };
  }
  return { yoy, qoq, marginal, histCount };
}

/** 从 SQLite 读历史快照并生成维度；读库失败静默返回 null，不阻断主流程。 */
function dimsFor(symbol, metricKey, current, asOfDate) {
  const sym = String(symbol || '').replace(/^(sh|sz|bj)/i, '').slice(0, 6);
  if (!/^\d{6}$/.test(sym) || !HISTORY_METRICS[metricKey]) return null;
  try {
    return buildHistoryDims({ rows: db.getSeries(sym, metricKey), metricKey, current, asOfDate });
  } catch (e) { lastError = `dimsFor: ${(e && e.message) || e}`; return null; }
}

/** 月末采集：仅自选股；同月同日已 ready 幂等跳过；每条快照 status 可追踪。 */
async function collectMonthEnd({ dateStr, getQuote, force = false, symbols: explicitSymbols } = {}) {
  const d = String(dateStr || localDate()).slice(0, 10);
  const result = { ok: false, date: d, reason: '', symbols: [], ready: 0, missing: 0, failed: 0, skipped: 0, errors: [] };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !isTradingDay(d)) {
    result.reason = 'not_trading_day';
    return result;
  }
  if (!force && !isLastTradingDayOfMonth(d)) {
    result.reason = 'not_last_trading_day';
    return result;
  }
  if (typeof getQuote !== 'function') {
    result.reason = 'getQuote_required';
    return result;
  }
  // 生产只读自选股；explicitSymbols 仅用于零网络守卫注入，不改变默认范围。
  const symbols = (Array.isArray(explicitSymbols) ? explicitSymbols : readWatchlistSymbols())
    .map(s => String(s || '').replace(/^(sh|sz|bj)/i, '').slice(0, 6))
    .filter(s => /^\d{6}$/.test(s));
  result.symbols = symbols;
  result.ok = true;
  const collectedAt = new Date().toISOString();
  const month = d.slice(0, 7);

  for (const symbol of symbols) {
    let quote = null;
    try { quote = await getQuote(symbol); } catch (e) { quote = null; result.errors.push(`${symbol}: ${(e && e.message) || 'quote failed'}`); }
    const snap = quote ? extractSnapshot(quote) : null;
    for (const metricKey of Object.keys(HISTORY_METRICS)) {
      const def = HISTORY_METRICS[metricKey];
      try {
        const existing = db.getSeries(symbol, metricKey).find(r => rowAsOf(r) === d);
        if (existing && existing.extra && existing.extra.status === 'ready' && !force) { result.skipped++; continue; }
        const item = snap && snap[metricKey];
        const value = item && item.value != null ? item.value : null;
        const status = value != null ? 'ready' : (quote ? 'missing' : 'failed');
        db.upsertSeries({
          symbol, metric: metricKey, asOf: d, value,
          source: (item && item.source) || def.sourceHint,
          fetchedAt: collectedAt,
          extra: { status, month, collectedAt, method: 'month_end', sourcePriority: 'eastmoney_first' },
        });
        if (status === 'ready') result.ready++;
        else if (status === 'missing') result.missing++;
        else result.failed++;
      } catch (e) {
        result.failed++;
        result.errors.push(`${symbol}/${metricKey}: ${(e && e.message) || 'write failed'}`);
      }
    }
  }
  return result;
}

function getCollectionStatus(symbol, metricKey) {
  const sym = String(symbol || '').replace(/^(sh|sz|bj)/i, '').slice(0, 6);
  if (!/^\d{6}$/.test(sym) || !HISTORY_METRICS[metricKey]) return null;
  try {
    return db.getSeries(sym, metricKey).map(r => ({
      as_of: rowAsOf(r), value: r.value, source: r.source, fetched_at: r.fetched_at,
      status: (r.extra && r.extra.status) || (r.value != null ? 'ready' : 'missing'),
    }));
  } catch (e) { lastError = `getCollectionStatus: ${(e && e.message) || e}`; return null; }
}

module.exports = {
  HISTORY_METRICS,
  isLastTradingDayOfMonth,
  readWatchlistSymbols,
  netProfitTtmYi,
  extractSnapshot,
  buildHistoryDims,
  dimsFor,
  collectMonthEnd,
  getCollectionStatus,
  getLastError: () => lastError,
};

// [S4′ @unused] 本文件以下导出在仓库内静态零引用（含 tests / docs / dialogue；门面 re-export 已排除）：
// netProfitTtmYi —— 仅标注，不删除（函数仍在内部使用）。

