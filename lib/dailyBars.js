// lib/dailyBars.js — 第39条-C 个股日K持久化（daily_bars）
//
// 为什么要有这张表：日K是「寄生数据」的典型——同花顺 last.js/all.js 每次现取，腾讯通道只给 OHLCV
//   不带 amount/turnover。截止 2026-12-09 实测（士兰微 600460）：
//     · 同花顺 320 根，amount/turnover 320/320 有值（其中 180 根是 _backfillThsFields 推算、已打标）；
//     · 腾讯 321 根，`amount`/`turnover` 字段**不存在**；
//     · 选源规则「末根最新者胜」→ 同花顺末根 12-08、腾讯末根 12-09 → 腾讯接管 → 字段全 0。
//   这就是 07 §二.C.1 要复现的 E4 真因：回填**触发了**，产物**没被选中**。
//   把同花顺的 320 根落本地，读侧先查本地，就不再被「腾讯更新一根」抢走整段字段。
//
// 口径与纪律（07 §二.C + volumeEngine.js:5）：
//   1. volume 一律归一为「股」入库（同花顺原生股；腾讯/新浪的「手」×100），
//      volume_unit 恒 '股'，读出来也按股交付，避免 100 倍量纲错（lib/volUnit.js 的教训）。
//   2. 只写 status='ok'；停牌/无 bar 不写空行。
//   3. 不臆造：amount/turnover 为 0 就存 0，不拿「估算值」冒充原值；
//      推算（volume×close、流通盘中位数）只发生在读侧回填，并带 amountEstimated/turnoverEstimated 标记。
//   4. 幂等：PRIMARY KEY(symbol, trade_date, source)，同键覆盖。
'use strict';

const { getDb } = require('./db');
const { barVolumeUnit } = require('./volUnit');

const TABLE = 'daily_bars';
let ensured = false;

// 第134条：同日多源冲突仲裁阈值（相对差，分母取两行中较大的绝对值）。
const PRICE_CONFLICT_RATIO = 0.005;
const VOLUME_CONFLICT_RATIO = 0.01;

function relDiffAbs(a, b) {
  const x = Math.abs(Number(a) || 0);
  const y = Math.abs(Number(b) || 0);
  return Math.abs(x - y) / Math.max(x, y, 1e-9);
}

function isConflictPair(a, b) {
  return relDiffAbs(a.close, b.close) > PRICE_CONFLICT_RATIO
    || relDiffAbs(a.volume, b.volume) > VOLUME_CONFLICT_RATIO;
}

function initDailyBars(db) {
  if (ensured) return true;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      symbol TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume REAL,
      amount REAL,
      turnover REAL,
      volume_unit TEXT NOT NULL DEFAULT '股',
      amount_estimated INTEGER NOT NULL DEFAULT 0,
      turnover_estimated INTEGER NOT NULL DEFAULT 0,
      amount_basis TEXT,
      source TEXT NOT NULL,
      fetched_at TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      PRIMARY KEY (symbol, trade_date, source)
    );`);
    // 存量表补列（同 ledger 的教训：CREATE IF NOT EXISTS 对已有表不生效）
    const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all() || [];
    const has = (name) => cols.some(c => c && c.name === name);
    if (!has('amount_estimated')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN amount_estimated INTEGER NOT NULL DEFAULT 0;`);
    if (!has('turnover_estimated')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN turnover_estimated INTEGER NOT NULL DEFAULT 0;`);
    if (!has('amount_basis')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN amount_basis TEXT;`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_db_sym_date ON ${TABLE}(symbol, trade_date);`);
    ensured = true;
    return true;
  } catch (e) {
    console.error('[DailyBars] init failed:', e && e.message);
    return false;
  }
}

function dbOrNull() {
  try {
    const db = getDb();
    if (!initDailyBars(db)) return null;
    return db;
  } catch (e) {
    console.error('[DailyBars] db unavailable:', e && e.message);
    return null;
  }
}

function num(v, def = null) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : def;
}

// 把任意通道的 bar 归一为「股」口径入库行；无效行返回 null（不写空行/脏行）
function normalizeBar(symbol, b, source, fetchedAt) {
  if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ''))) return null;
  const close = num(b.close);
  const open = num(b.open);
  const high = num(b.high);
  const low = num(b.low);
  const volume = num(b.volume, 0);
  if (!(close > 0) || !(open > 0) || !(high > 0) || !(low > 0)) return null;
  if (!(volume >= 0)) return null;
  const toShares = barVolumeUnit(source) === 'share' ? 1 : 100;
  return {
    symbol,
    tradeDate: b.date,
    open, high, low, close,
    volume: volume * toShares,
    amount: num(b.amount, 0),
    turnover: num(b.turnover, 0),
    amountEstimated: b.amountEstimated === true ? 1 : 0,
    turnoverEstimated: b.turnoverEstimated === true ? 1 : 0,
    amountBasis: b.amountBasis || null,
    source,
    fetchedAt,
  };
}

/** 批量写一批 bar（同 symbol+source）。返回 { written, skipped } */
function upsertBars(symbol, bars, { source, fetchedAt = new Date().toISOString() } = {}) {
  const db = dbOrNull();
  if (!db || !symbol || !source || !Array.isArray(bars) || !bars.length) {
    return { written: 0, skipped: 0 };
  }
  const stmt = db.prepare(
    `INSERT INTO ${TABLE}
      (symbol, trade_date, open, high, low, close, volume, amount, turnover, volume_unit,
       amount_estimated, turnover_estimated, amount_basis, source, fetched_at, status)
     VALUES (?,?,?,?,?,?,?,?,?,'股',?,?,?,?,?,'ok')
     ON CONFLICT(symbol, trade_date, source) DO UPDATE SET
       open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
       volume=excluded.volume,
       amount=CASE WHEN excluded.amount > 0 THEN excluded.amount ELSE amount END,
       turnover=CASE WHEN excluded.turnover > 0 THEN excluded.turnover ELSE turnover END,
       amount_estimated=CASE WHEN excluded.amount > 0 THEN excluded.amount_estimated ELSE amount_estimated END,
       turnover_estimated=CASE WHEN excluded.turnover > 0 THEN excluded.turnover_estimated ELSE turnover_estimated END,
       amount_basis=CASE WHEN excluded.amount > 0 THEN excluded.amount_basis ELSE amount_basis END,
       fetched_at=excluded.fetched_at, status='ok'`
  );
  let written = 0;
  let skipped = 0;
  // node:sqlite 的 DatabaseSync 没有 better-sqlite3 的 transaction() 包装，用显式事务。
  try {
    db.exec('BEGIN');
    for (const b of bars) {
      const row = normalizeBar(symbol, b, source, fetchedAt);
      if (!row) { skipped += 1; continue; }
      stmt.run(row.symbol, row.tradeDate, row.open, row.high, row.low, row.close,
        row.volume, row.amount, row.turnover,
        row.amountEstimated, row.turnoverEstimated, row.amountBasis,
        row.source, row.fetchedAt);
      written += 1;
    }
    db.exec('COMMIT');
    return { written, skipped };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* 事务可能已结束 */ }
    console.error('[DailyBars] upsert failed:', e && e.message);
    return { written: 0, skipped: skipped + written };
  }
}

/**
 * 读最近 count 根（日期升序）。多源同日去重：
 *   - 无冲突：沿用原评分（字段更全优先，再按 ths>sina>tencent）；
 *   - 有冲突：优先 tencent，其次 sina，再无则取 fetched_at 最晚（相同再按原评分）；
 *   - 冲突只影响选行，不向被淘汰行借 amount/turnover（缺失返回 0）。
 * 返回的 bar 带 estimate 相关标记字段的原值（amount/turnover 为 0 即真缺，不做任何补值）。
 */
function readBars(symbol, count = 320) {
  const db = dbOrNull();
  if (!db) return [];
  try {
    const rows = db.prepare(
      `SELECT * FROM ${TABLE} WHERE symbol=? AND status='ok' ORDER BY trade_date DESC LIMIT ?`
    ).all(symbol, Math.max(1, count) * 3);
    const score = (x) => (x.amount > 0 ? 100 : 0) + (x.turnover > 0 ? 50 : 0) + ({ ths: 3, sina: 2, tencent: 1 }[x.source] || 0);
    const grouped = new Map();
    for (const r of rows) {
      if (!grouped.has(r.trade_date)) grouped.set(r.trade_date, []);
      grouped.get(r.trade_date).push(r);
    }
    const byDate = new Map();
    for (const [date, group] of grouped) {
      if (group.length === 1) {
        byDate.set(date, group[0]);
        continue;
      }
      let conflict = false;
      for (let i = 0; i < group.length && !conflict; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          if (isConflictPair(group[i], group[j])) { conflict = true; break; }
        }
      }
      if (!conflict) {
        let best = group[0];
        for (let i = 1; i < group.length; i += 1) {
          if (score(group[i]) > score(best)) best = group[i];
        }
        byDate.set(date, best);
        continue;
      }
      // 有冲突：tencent > sina > fetched_at 最晚（相同再按原评分）；不向冲突行借字段。
      const pick = group.find(x => x.source === 'tencent')
        || group.find(x => x.source === 'sina')
        || group.slice().sort((a, b) => {
          const ta = String(a.fetched_at || '');
          const tb = String(b.fetched_at || '');
          if (ta !== tb) return tb.localeCompare(ta);
          return score(b) - score(a);
        })[0];
      byDate.set(date, pick);
      console.warn(`[DailyBars] 同日多源冲突 ${symbol} ${date}：选择 ${pick.source}（close=${pick.close}, volume=${pick.volume}）；候选 ${group.map(x => `${x.source}(close=${x.close}, volume=${x.volume})`).join(', ')}`);
    }
    const dates = Array.from(byDate.keys()).sort().slice(-Math.max(1, count));
    return dates.map(d => {
      const r = byDate.get(d);
      return {
        date: r.trade_date,
        open: r.open, high: r.high, low: r.low, close: r.close,
        volume: r.volume,
        amount: r.amount || 0,
        turnover: r.turnover || 0,
        // 推算标记必须原样带出：读侧回填出来的值不能在看板上冒充原值（volumeEngine 会据此出 dataNotes）
        amountEstimated: !!r.amount_estimated,
        turnoverEstimated: !!r.turnover_estimated,
        amountBasis: r.amount_basis || null,
        volumeUnit: '股',
        source: r.source,
        fetchedAt: r.fetched_at,
      };
    });
  } catch (e) {
    console.error('[DailyBars] read failed:', e && e.message);
    return [];
  }
}

function countBars(symbol) {
  const db = dbOrNull();
  if (!db) return 0;
  try {
    const r = db.prepare(`SELECT COUNT(DISTINCT trade_date) AS n FROM ${TABLE} WHERE symbol=? AND status='ok'`).get(symbol);
    return (r && r.n) || 0;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  TABLE, initDailyBars, normalizeBar, upsertBars, readBars, countBars, dbOrNull,
};
