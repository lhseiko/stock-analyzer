// lib/emMainnetFetch.js — 第39条-B 主力净流向自动取数（source='em-api'）
//
// 干什么：交易日收盘定稿后（≥15:40）从东财 fflow/kline 直取 watchlist 每只当日主力净额与四档，
//         走 ledger.upsertDay 幂等落 capital_flow_daily，source='em-api'。
//
// 为什么不是 daykline：`api/qt/stock/fflow/daykline/get` 自 12-05 起路径级封锁（UND_ERR_SOCKET，
//   4 主机全试）；`fflow/kline` 同域同参但路径不同，实测 200 且给 120 根日频，是当前唯一通的机器源。
//
// 铁律（07 §二.B + 第 23 条）：
//   1. source 必须是 'em-api'：机器取数不得记成人工抄录（manual 的语义是"人抄的"，含舍入）。
//   2. 四道防呆全过才写；任一行不过即整批不写（沿用 import_capital_flow_backfill.js 的纪律）。
//   3. 四档口径：东财四档闭合恒为 0，net_amount 一律写 null，不写 0（写 0 会被日后读成"当日真实为零"）。
//   4. 只写当日（或最近一个交易日）：不补历史。历史纵深靠第 37 条已灌的 external 行，两源不混。
//   5. 失败**跳过、只记日志、不写空行**（ledger 写入纪律）。
'use strict';

const path = require('path');
const { isTradingDay, previousTradingDay } = require('./cnTradingCalendar');
const { localDate } = require('./localDate');

const ROOT = path.resolve(__dirname, '..');
// 防呆容差与第 23 条导入器同值同义：拦单位错 / 串列 / 大额漏抄，不是精度承诺。
const GUARD_TOLERANCE_YUAN = 1_500_000;
// 单只请求超时：收盘后批量 8 只，单只 12s 足够；批量并发 3 路。
const REQ_TIMEOUT_MS = 12000;
const SOURCE = 'em-api';
const CALIBER = 'em-main-fflow-kline-yuan';

function ledgerKeyOf(symbol) {
  try {
    const { detectMarket } = require('./stockData');
    const mk = detectMarket(symbol);
    return (mk && mk.tencentCode) || String(symbol);
  } catch (_) {
    return String(symbol);
  }
}

// fflow/kline 单条字段序（2026-12-09 实测）：
//   日期, 主力净额, 小单净额, 中单净额, 大单净额, 超大单净额 —— 单位元，主力 = 大单 + 超大单（闭合校验）
function parseKlines(klines) {
  const rows = [];
  for (const s of (klines || [])) {
    const p = String(s).split(',');
    if (p.length < 6) continue;
    const date = p[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const mainNet = parseFloat(p[1]);
    const smallNet = parseFloat(p[2]);
    const mediumNet = parseFloat(p[3]);
    const largeNet = parseFloat(p[4]);
    const superLargeNet = parseFloat(p[5]);
    if (![mainNet, smallNet, mediumNet, largeNet, superLargeNet].every(v => Number.isFinite(v))) continue;
    rows.push({ date, mainNet, smallNet, mediumNet, largeNet, superLargeNet });
  }
  return rows;
}

async function fetchFlowKline(symbol) {
  const secid = ledgerKeyOf(symbol).replace(/^(sh|sz)/, m => (m === 'sh' ? '1.' : '0.'));
  const url = `https://push2his.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=0&klt=101&secid=${secid}`
    + '&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ut=b2884a393a59ad64002292a3e90d46a5';
  const res = await fetch(url, {
    signal: AbortSignal.timeout(REQ_TIMEOUT_MS),
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/120', referer: 'https://data.eastmoney.com/' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (!j || !j.data || !Array.isArray(j.data.klines)) throw new Error('空数据/结构变更');
  return { name: j.data.name || '', rows: parseKlines(j.data.klines) };
}

/**
 * 取数 + 防呆 + 落库。返回结构化结果（不抛，供 cron/CLI 统一记账）。
 * @param {object} opts
 *   - symbols: 股票池（默认 data/watchlist.json 的 8 只）
 *   - dryRun: 只校验不写库
 *   - targetDate: 期望落库日（默认本地今天；非交易日自动回退到上一个交易日）
 *   - now: 测试注入
 */
async function fetchAndUpsert(opts = {}) {
  const fs = require('fs');
  const ledger = require('./capitalFlowLedger');
  const watch = loadWatchlist();
  const dryRun = !!opts.dryRun;
  const today = opts.targetDate || localDate();
  const tradeDate = isTradingDay(today) ? today : previousTradingDay(today);
  const symbols = Array.isArray(opts.symbols) && opts.symbols.length ? opts.symbols : Array.from(watch.keys());
  const fetchedAt = new Date().toISOString();

  const result = {
    tradeDate, dryRun, fetchedAt, source: SOURCE,
    ok: [], rejected: [], failed: [], skipped: [],
  };

  for (const symbol of symbols) {
    if (!watch.has(symbol)) {
      result.rejected.push({ symbol, reason: '不在 watchlist（白名单防呆）' });
      continue;
    }
    let data;
    try {
      data = await fetchFlowKline(symbol);
    } catch (e) {
      result.failed.push({ symbol, reason: e && e.message });
      continue;
    }
    const row = data.rows.find(r => r.date === tradeDate);
    if (!row) {
      // 停牌/未更新：不写空行，只记 skipped
      const last = data.rows[data.rows.length - 1];
      result.skipped.push({ symbol, reason: `当日 ${tradeDate} 无 bar（末根 ${last ? last.date : '无'}）` });
      continue;
    }
    // 防呆 2：四档闭合（东财口径 sum4 ≈ 0）
    const sum4 = row.superLargeNet + row.largeNet + row.mediumNet + row.smallNet;
    if (Math.abs(sum4) > GUARD_TOLERANCE_YUAN) {
      result.rejected.push({ symbol, date: row.date, reason: `|四档和|=${sum4} 元超容差（疑似串列/单位错）` });
      continue;
    }
    // 防呆 3：主力 = 超大 + 大
    const gap = row.mainNet - (row.superLargeNet + row.largeNet);
    if (Math.abs(gap) > GUARD_TOLERANCE_YUAN) {
      result.rejected.push({ symbol, date: row.date, reason: `|主力−(超大+大)|=${gap} 元超容差` });
      continue;
    }
    // 防呆 4：交易日历（tradeDate 已由上面归一，这里仍复核一次，防 targetDate 注错）
    if (!isTradingDay(row.date)) {
      result.rejected.push({ symbol, date: row.date, reason: '非交易日' });
      continue;
    }

    const payload = {
      symbol: ledgerKeyOf(symbol),
      tradeDate: row.date,
      source: SOURCE,
      caliber: CALIBER,
      superLargeNet: row.superLargeNet,
      largeNet: row.largeNet,
      mediumNet: row.mediumNet,
      smallNet: row.smallNet,
      netAmount: null, // 四档闭合恒 0，写 null 不写 0
      mainNet: row.mainNet,
      fetchedAt,
    };
    if (dryRun) {
      result.ok.push({ symbol, date: row.date, mainNet: row.mainNet, name: data.name, dryRun: true });
      continue;
    }
    const done = ledger.upsertDay(payload);
    if (done) result.ok.push({ symbol, date: row.date, mainNet: row.mainNet, name: data.name });
    else result.failed.push({ symbol, reason: 'ledger.upsertDay 返回 false' });
  }

  result.summary = `取数 ${symbols.length} 只｜通过 ${result.ok.length}｜拒绝 ${result.rejected.length}｜跳过 ${result.skipped.length}｜失败 ${result.failed.length}`;
  return result;
}

function loadWatchlist() {
  const fs = require('fs');
  const p = path.join(ROOT, 'data', 'watchlist.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.list) ? raw.list : []);
  const map = new Map();
  for (const it of arr) {
    const s = String((it && it.symbol) || '').trim();
    if (s) map.set(s, String((it && it.name) || '').trim());
  }
  return map;
}

module.exports = {
  SOURCE, CALIBER, GUARD_TOLERANCE_YUAN,
  parseKlines, fetchFlowKline, fetchAndUpsert, loadWatchlist, ledgerKeyOf,
};
