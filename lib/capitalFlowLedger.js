// lib/capitalFlowLedger.js — 资金流日账本（第 22 条 20261205d / 第 23 条 20261206a）
//
// 为什么要有这本账：
//   2026-12-05 起东财 push2 族 `/api/qt/stock/fflow/daykline/get` 路径级封锁（ECONNRESET），
//   原先「一次请求拿 120 天主力资金流」的历史序列来源彻底断掉。新浪
//   `MoneyFlow.ssi_ssfx_flzjtj` 只给「当日」四档，没有历史。因此 5 日 / 20 日累计只能
//   靠自己逐日攒 —— 这本账就是那个「攒」的落点。
//
// 铁律（用户 2026-12-05 确认的三条施工硬约束）：
//   1. 不满窗口不得输出「近 N 日」汇总（见 capitalFlow.summarizeMoneyFlow 的满位校验）。
//   2. 停用 K 线量价编造兜底（estimateMoneyFlowFromHistory 不再被调用）。
//   3. 当日有、累计前向积累；攒够才显示，攒不够显示 `--` + 已积累天数。
//
// [第 23 条 20261206a] 主力净额改为「外部回补」独立源落库：
//   - 新增 main_net 列，source='external-manual'（精确到元）/'external-manual-approx'（亿级两位小数近似）。
//   - 读取走 getDaysMerged()：同日四档只认 sina、主力只认 external，字段级溯源，行上带
//     tierSource / mainSource 两个独立字段（v3 外审条件 2b：不用笼统 source 概括整行）。
//   - **禁止任何「四档 r0+r1 相加冒充主力」的回退路径**（capitalFlow.js:113-121 口径红线）。
//
// 写入纪律：
//   - 采集失败 **跳过、只记日志、不写空行**；`status` 列只写 'ok'。
//     不写 0、不写 missing 行 —— 空行日后会被统计当成「当天真实为零」，比缺行更危险。
//   - 同一 (symbol, trade_date, source) 幂等覆盖。
'use strict';

const { getDb } = require('./db');

const TABLE = 'capital_flow_daily';
// 合并读取的源清单（顺序无关；同日去重规则见 getDaysMerged）
// [第39条 20261209a] 新增 'em-api'：东财 fflow/kline 自动取数（服务端确定性任务，≥15:40）。
//   它与 external-manual 是**两种事实**：manual=人工抄录（可能带舍入），em-api=机器直取（元级）。
//   第 23 条「source 落库即永久事实」要求两者各自成源，禁止把机器取数记成人抄。
const DEFAULT_MERGED_SOURCES = ['sina', 'external-manual', 'external-manual-approx', 'em-api'];
const EXTERNAL_SOURCES = ['external-manual', 'external-manual-approx', 'em-api'];
// 主力来源的展示口径（前端角标唯一文案来源，避免各处自拼字符串）
const SOURCE_LABELS = Object.freeze({
  sina: '新浪资金流四档',
  'external-manual': '外部回补（东方财富网页人工抄录）',
  'external-manual-approx': '外部回补（亿级两位小数近似抄录）',
  'em-api': '东财 API 自动取数（fflow/kline，≥15:40 定稿后取）',
});
function sourceLabel(src) {
  return SOURCE_LABELS[src] || (src ? String(src) : null);
}
let ensured = false;

function initLedger(db) {
  if (ensured) return true;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      symbol TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      source TEXT NOT NULL,
      caliber TEXT,
      super_large_net REAL,
      large_net REAL,
      medium_net REAL,
      small_net REAL,
      net_amount REAL,
      main_net REAL,
      fetched_at TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      PRIMARY KEY (symbol, trade_date, source)
    );`);
    // [第 23 条] 存量表补列：CREATE IF NOT EXISTS 对已有表不生效，必须单独 ALTER。
    // 先 pragma 判列存在，避免重复 ALTER 抛 duplicate column。
    const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all() || [];
    const hasMainNet = cols.some(c => c && c.name === 'main_net');
    if (!hasMainNet) {
      db.exec(`ALTER TABLE ${TABLE} ADD COLUMN main_net REAL;`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_cfd_sym_date ON ${TABLE}(symbol, trade_date);`);
    ensured = true;
    return true;
  } catch (e) {
    console.error('[CapitalFlowLedger] init failed:', e && e.message);
    return false;
  }
}

function dbOrNull() {
  try {
    const db = getDb();
    if (!initLedger(db)) return null;
    return db;
  } catch (e) {
    console.error('[CapitalFlowLedger] db unavailable:', e && e.message);
    return null;
  }
}

// 写一行。失败返回 false（不抛，绝不阻塞主链路）。
function upsertDay(row) {
  const db = dbOrNull();
  if (!db) return false;
  const {
    symbol, tradeDate, source, caliber,
    superLargeNet, largeNet, mediumNet, smallNet, netAmount, mainNet, fetchedAt,
  } = row || {};
  if (!symbol || !tradeDate || !source) return false;
  try {
    db.prepare(
      `INSERT INTO ${TABLE}
        (symbol, trade_date, source, caliber, super_large_net, large_net, medium_net, small_net, net_amount, main_net, fetched_at, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'ok')
       ON CONFLICT(symbol, trade_date, source) DO UPDATE SET
         caliber=excluded.caliber, super_large_net=excluded.super_large_net, large_net=excluded.large_net,
         medium_net=excluded.medium_net, small_net=excluded.small_net, net_amount=excluded.net_amount,
         main_net=COALESCE(excluded.main_net, main_net),
         fetched_at=excluded.fetched_at, status='ok'`
    ).run(
      symbol, tradeDate, source, caliber || null,
      numOrNull(superLargeNet), numOrNull(largeNet), numOrNull(mediumNet), numOrNull(smallNet),
      numOrNull(netAmount), numOrNull(mainNet), fetchedAt || new Date().toISOString()
    );
    return true;
  } catch (e) {
    console.error('[CapitalFlowLedger] upsert failed:', e && e.message);
    return false;
  }
}

// 读最近 limit 个交易日（按日期升序）。只读 status='ok' 防御性过滤。
function getDays(symbol, limit = 60, source = 'sina') {
  const db = dbOrNull();
  if (!db) return [];
  try {
    const rows = db.prepare(
      `SELECT * FROM ${TABLE}
        WHERE symbol=? AND source=? AND status='ok'
        ORDER BY trade_date DESC LIMIT ?`
    ).all(symbol, source, Math.max(1, limit));
    return rows.reverse().map(r => ({
      date: r.trade_date,
      superLargeNet: r.super_large_net,
      largeNet: r.large_net,
      mediumNet: r.medium_net,
      smallNet: r.small_net,
      netAmount: r.net_amount,
      mainNet: r.main_net,
      tierSource: r.source,
      mainSource: (r.main_net == null ? null : r.source),
      source: r.source,
      caliber: r.caliber,
      fetchedAt: r.fetched_at,
    }));
  } catch (e) {
    console.error('[CapitalFlowLedger] getDays failed:', e && e.message);
    return [];
  }
}

/**
 * [第 23 条] 多源字段级溯源合并读取。
 *
 * 规则（07 v3 Q2，施工不再讨论）：
 *   - 四档（super_large/large/medium/small/netAmount）**只认 sina**：同日有 sina 行就用 sina 的，
 *     没有则四档视为 null —— 绝不拿 external 的四档顶，因为 external 的 net_amount 是
 *     东财四档闭合值（恒等于 0），与新浪「主动买卖差」口径不同，混用会产出「当日净额为 0」的假象。
 *   - 主力（mainNet）**只认 external 两个源**：mainSource 记录实际来源，
 *     external-manual-approx 的 approx 标志随行带出。
 *   - 各源各取 limit 行 → 按 trade_date 并集合并 → 取最后 limit 个日期 → 升序返回。
 *     LIMIT 语义是「合并后的日期数」，不是「每个源的日期数」。
 *
 * @param {string} symbol
 * @param {number} limit 合并后保留的交易日数
 * @param {string[]} sources 参与合并的源
 * @returns {Array<object>} 升序行，含 tierSource / mainSource / approx
 */
function getDaysMerged(symbol, limit = 60, sources = DEFAULT_MERGED_SOURCES) {
  const db = dbOrNull();
  if (!db) return [];
  const n = Math.max(1, limit);
  const srcList = Array.isArray(sources) && sources.length ? sources : DEFAULT_MERGED_SOURCES;
  const byDate = new Map();
  try {
    for (const source of srcList) {
      const rows = db.prepare(
        `SELECT * FROM ${TABLE}
          WHERE symbol=? AND source=? AND status='ok'
          ORDER BY trade_date DESC LIMIT ?`
      ).all(symbol, source, n);
      for (const r of rows) {
        const d = r.trade_date;
        let slot = byDate.get(d);
        if (!slot) {
          slot = { date: d, tier: null, main: null };
          byDate.set(d, slot);
        }
        if (source === 'sina') {
          slot.tier = {
            superLargeNet: r.super_large_net,
            largeNet: r.large_net,
            mediumNet: r.medium_net,
            smallNet: r.small_net,
            netAmount: r.net_amount,
            tierCaliber: r.caliber,
            fetchedAt: r.fetched_at,
          };
        } else {
          // external 源：主力优先取「精确」源；同源再覆盖时为幂等重跑，直接采用
          if (!slot.main || slot.main.mainSource !== 'external-manual') {
            slot.main = {
              mainNet: r.main_net,
              mainSource: source,
              mainCaliber: r.caliber,
              approx: source === 'external-manual-approx',
              fetchedAt: r.fetched_at,
            };
          }
        }
      }
    }
    const dates = Array.from(byDate.keys()).sort().slice(-n);
    return dates.map(d => {
      const s = byDate.get(d);
      const tier = s.tier;
      const main = s.main;
      return {
        date: d,
        superLargeNet: tier ? tier.superLargeNet : null,
        largeNet: tier ? tier.largeNet : null,
        mediumNet: tier ? tier.mediumNet : null,
        smallNet: tier ? tier.smallNet : null,
        netAmount: tier ? tier.netAmount : null,
        mainNet: main ? main.mainNet : null,
        tierSource: tier ? 'sina' : null,
        mainSource: main ? main.mainSource : null,
        approx: main ? !!main.approx : false,
        // 兼容旧消费方：整行 source 取四档来源（有 sina 即 sina），无四档时回落主力来源
        source: tier ? 'sina' : (main ? main.mainSource : null),
        caliber: tier ? tier.tierCaliber : (main ? main.mainCaliber : null),
        fetchedAt: (tier && tier.fetchedAt) || (main && main.fetchedAt) || null,
      };
    });
  } catch (e) {
    console.error('[CapitalFlowLedger] getDaysMerged failed:', e && e.message);
    return [];
  }
}

// 该股该源实际积累的交易日数（用于 5/20 的「已积累 X/N」与满位校验）。
function countDays(symbol, source = 'sina') {
  const db = dbOrNull();
  if (!db) return 0;
  try {
    const r = db.prepare(
      `SELECT COUNT(*) AS n FROM ${TABLE} WHERE symbol=? AND source=? AND status='ok'`
    ).get(symbol, source);
    return (r && r.n) || 0;
  } catch (e) {
    return 0;
  }
}

/**
 * [第 23 条] 外部回补覆盖区间实算（步 4 mainNetMeta 的唯一数据来源）。
 * 不写死 20 —— 12-07 之后 external 不再增长，写死会立刻变假话。
 */
function getExternalCoverage(symbol, sources = EXTERNAL_SOURCES) {
  const db = dbOrNull();
  const empty = { days: 0, firstDate: null, lastDate: null, approxDays: 0, dates: [] };
  if (!db) return empty;
  const srcList = Array.isArray(sources) && sources.length ? sources : EXTERNAL_SOURCES;
  try {
    const marks = srcList.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT trade_date, source, main_net FROM ${TABLE}
        WHERE symbol=? AND source IN (${marks}) AND status='ok'
        ORDER BY trade_date ASC`
    ).all(symbol, ...srcList);
    if (!rows.length) return empty;
    const dates = [];
    let approxDays = 0;
    let hasMain = false;
    const bySource = {};
    for (const r of rows) {
      if (typeof r.main_net === 'number' && Number.isFinite(r.main_net)) hasMain = true;
      if (r.source === 'external-manual-approx') approxDays += 1;
      bySource[r.source] = (bySource[r.source] || 0) + 1;
      if (dates[dates.length - 1] !== r.trade_date) dates.push(r.trade_date);
    }
    return {
      days: dates.length,
      firstDate: dates[0] || null,
      lastDate: dates[dates.length - 1] || null,
      approxDays,
      hasMain,
      dates,
      // [第39条] 末日的实际来源：前端角标要标「今天这行是谁写的」，不能只看历史累计。
      lastSource: rows.length ? rows[rows.length - 1].source : null,
      bySource,
      hasEmApi: !!bySource['em-api'],
    };
  } catch (e) {
    console.error('[CapitalFlowLedger] getExternalCoverage failed:', e && e.message);
    return empty;
  }
}

function numOrNull(v) {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return (typeof n === 'number' && Number.isFinite(n)) ? n : null;
}

module.exports = {
  upsertDay, getDays, getDaysMerged, countDays, getExternalCoverage,
  TABLE, DEFAULT_MERGED_SOURCES, EXTERNAL_SOURCES, SOURCE_LABELS, sourceLabel,
};
