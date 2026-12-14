// lib/dataArrival.js — 第62条 S1：数据到位对账层
// ======================================================================
// 干什么：回答一个问题——「该在 dueDate 入库的那几只，库里真有这一行吗？」
// 判据从「调用成功 / 退出码 0」换成「库里 count(distinct symbol) 够不够」。
//
// 为什么必须 DISTINCT：daily_bars 与 capital_flow_daily 的主键都含 source
//   （`daily_bars` PK = (symbol, trade_date, source)），同一只同日可能同时有 ths / tencent / sina 三行，
//   直接 count(*) 会把 8 只算成 20+ 只，永远「已到位」。这是本条最容易静默出错的一处。
//
// 分工（07 §二 S1 原文）：
//   - 本模块只回答「库状态」：arrivalOf 的 ok 只看库；
//   - 「要不要亮灯 / 要不要补」交给调用方，用 shouldAlert 判条件。
//   - 不写库、不发请求、不调业务 AI。
'use strict';

const { asOfTradingDate, previousTradingDay, isTradingDay } = require('./cnTradingCalendar');
const { localDate } = require('./localDate');

// 定稿时刻线：与 lib/mainnetGapHeal.js / lib/emMainnetFetch.js 同口径（Asia/Shanghai 15:40，容差 20 秒）。
// 为什么本模块需要它：dueDate 只按日历算（非交易日回落），会把「今天还没到 15:40」也算成应到位，
// 于是早上 9 点打开工作台就会看到「今日日K缺 8 只」。alert / 自愈都必须等定稿线过了再成立。
const FINALIZE_HOUR = 15;
const FINALIZE_MINUTE = 40;
const FINALIZE_TOLERANCE_SEC = 20;

// 表名白名单：表名会拼进 SQL，只允许这两张（07 §二 S1）
const ALLOWED_TABLES = new Set(['daily_bars', 'capital_flow_daily']);
// 新标的宽限：该表总行数 < 5 视为新上市/新入池，不计入 missing（07 §三）
const NEW_SYMBOL_MAX_ROWS = 5;
// 长期停牌候选：近 5 个交易日每天都缺（07 §三 条件 B 误判缓解）
const CHRONIC_LOOKBACK_DAYS = 5;
const MISSING_PREVIEW_LIMIT = 10;

/** 北京时间当日秒数（0–86399），无法解析返回 null */
function bjSecondsOfDay(now) {
  const t = (now instanceof Date) ? now.getTime() : new Date(now == null ? Date.now() : now).getTime();
  if (!Number.isFinite(t)) return null;
  const dayMs = ((t + 8 * 3600 * 1000) % 86400000 + 86400000) % 86400000;
  return Math.floor(dayMs / 1000);
}

/**
 * 该 dueDate 是否已过定稿线。
 * - 非交易日：dueDate 是过去的交易日，必然已定稿 → true
 * - 交易日但 dueDate 不是今天（理论上不该出现）：保守放行 → true
 * - 交易日且 dueDate 是今天：15:40（容差 20s）之后才 true
 */
function isFinalized(dueDate, now) {
  const day = localDate(now == null ? undefined : now);
  if (!day) return false;
  if (!isTradingDay(day)) return true;
  if (String(dueDate) !== String(day)) return true;
  const secs = bjSecondsOfDay(now);
  if (secs === null) return false;
  return secs >= FINALIZE_HOUR * 3600 + FINALIZE_MINUTE * 60 - FINALIZE_TOLERANCE_SEC;
}

function assertTable(table) {  const t = String(table || '');
  if (!ALLOWED_TABLES.has(t)) throw new Error(`dataArrival: 非法表名 ${t}`);
  return t;
}

function resolveDb(opts) {
  if (opts && opts.db) return opts.db;
  // 延迟 require：避免 lib/db → feedIngest → ... 的循环在任何 require 顺序下爆掉
  return require('./db').getDb();
}

/**
 * 原始代码 → 该表实际存储的 symbol 形态。
 *
 * **这是本条最容易静默出错的地方**（施工实测发现）：
 *   - `daily_bars.symbol` 存 6 位代码（600460 / 000783）；
 *   - `capital_flow_daily.symbol` 存腾讯格式（sh600460 / sz000783），与 lib/mainnetGapHeal.js 的 key 口径一致。
 * 不映射的后果不是报错，而是「查不到 → 全被当新标的 → missing 恒空 → 永远绿灯」，
 * 即本条要根治的假绿，反而制造了一个新的假绿。实测：修前 capitalFlow present=0/8 且 ok=true。
 */
function toStorageSymbol(symbol, table) {
  const raw = String(symbol == null ? '' : symbol).trim();
  if (table !== 'capital_flow_daily') return raw;
  if (/^(sh|sz|bj)\d{6}$/i.test(raw)) return raw.toLowerCase();
  try {
    const { detectMarket } = require('./stockData');
    const mk = detectMarket(raw);
    return (mk && mk.tencentCode) ? String(mk.tencentCode).toLowerCase() : raw;
  } catch (e) {
    return raw;
  }
}

/** 某表在 dueDate 已入库的标的集合（同日多源只留一个 symbol） */
function symbolsPresentOn(table, dueDate, db) {
  assertTable(table);
  const rows = db.prepare(`SELECT DISTINCT symbol FROM ${table} WHERE trade_date = ?`).all(dueDate);
  const set = new Set();
  for (const r of rows) {
    const s = r && r.symbol != null ? String(r.symbol) : '';
    if (s) set.add(s);
  }
  return set;
}

/** 某标的在该表的历史总行数（判新标的用；入参是原始代码，内部映射） */
function totalRowsOf(table, symbol, db) {
  const t = assertTable(table);
  const r = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE symbol = ?`).get(toStorageSymbol(symbol, t));
  return Number(r && r.n) || 0;
}

/** 某标的在该表的最大 trade_date（给橙条展开「最后入库日」用；入参是原始代码） */
function lastDateOf(table, symbol, db) {
  const t = assertTable(table);
  const r = db.prepare(`SELECT MAX(trade_date) AS d FROM ${t} WHERE symbol = ?`).get(toStorageSymbol(symbol, t));
  return r && r.d ? String(r.d) : null;
}

/**
 * 对账主函数（07 §二 S1）。
 * @param {'daily_bars'|'capital_flow_daily'} table
 * @param {{symbols:string[], dueDate:string, db?:object}} opts
 * @returns {{table, dueDate, checkedAt, expected, present, missing:string[], isNewSymbol:object, ok:boolean}}
 *
 * ok 语义（本条一处对 07 字面的收紧，已在 progress「偏离披露」记录）：
 *   07 写 `ok = present === expected`。但新标的被宽限过滤后，present 永远追不上 expected，
 *   会让「启动钩子 / 对账后自愈」天天为一只新股空跑。故取 `ok = (missing.length === 0)`：
 *   宽限过滤后没人缺 = 库状态合格。present / expected 照原样返回，供人看原始覆盖。
 */
function arrivalOf(table, opts) {
  const t = assertTable(table);
  const o = opts || {};
  const db = resolveDb(o);
  const dueDate = String(o.dueDate || '');
  if (!dueDate) throw new Error('dataArrival: 缺 dueDate');
  const symbols = Array.from(new Set((o.symbols || []).map((s) => String(s || '').trim()).filter(Boolean)));

  const expected = symbols.length;
  const presentSet = symbolsPresentOn(t, dueDate, db); // 元素是存储形态
  let present = 0;
  for (const s of symbols) if (presentSet.has(toStorageSymbol(s, t))) present += 1;

  const isNewSymbol = {};
  const missing = [];
  for (const s of symbols) {
    if (presentSet.has(toStorageSymbol(s, t))) continue;
    const total = totalRowsOf(t, s, db);
    if (total < NEW_SYMBOL_MAX_ROWS) {
      isNewSymbol[s] = total; // 宽限：不进 missing
      continue;
    }
    missing.push(s); // 对外一律回原始代码，用户看到的是 6 位
  }

  return {
    table: t,
    dueDate,
    checkedAt: new Date().toISOString(),
    expected,
    present,
    missing,
    isNewSymbol,
    ok: missing.length === 0,
  };
}

/**
 * 告警触发条件（07 §二 S1 + §三）。
 * @param {string[]} missing
 * @param {{prevDayMissing?:string[], history5Days?:Record<string, boolean[]>}} opts
 * @returns {boolean}
 *
 * A 紧急路径：当日 ≥2 只同时缺 → 亮
 * B 持续路径：任一标的上一交易日也缺 → 亮
 * C 抑制：missing 全是「长期停牌候选」（近 5 个交易日每天都缺）→ 不亮，只进日志
 */
function shouldAlert(missing, opts) {
  const list = Array.isArray(missing) ? missing.filter(Boolean) : [];
  if (!list.length) return false;
  const o = opts || {};

  const h5 = o.history5Days && typeof o.history5Days === 'object' ? o.history5Days : null;
  if (h5) {
    const chronic = list.filter((s) => {
      const days = h5[s];
      return Array.isArray(days) && days.length >= CHRONIC_LOOKBACK_DAYS && days.slice(0, CHRONIC_LOOKBACK_DAYS).every(Boolean);
    });
    if (chronic.length === list.length) return false; // 全部长期停牌 → 整体抑制
  }

  if (list.length >= 2) return true; // A

  const prev = Array.isArray(o.prevDayMissing) ? o.prevDayMissing : null;
  if (prev && prev.length) {
    const prevSet = new Set(prev.map(String));
    if (list.some((s) => prevSet.has(String(s)))) return true; // B
  }
  return false;
}

/** 近 N 个交易日某表「该标的是否缺」的布尔数组（按日期从近到远；入参原始代码） */
function recentMissingFlags(table, symbol, dueDate, db, days) {
  const t = assertTable(table);
  const storeSym = toStorageSymbol(symbol, t);
  const n = days || CHRONIC_LOOKBACK_DAYS;
  const flags = [];
  let d = previousTradingDay(String(dueDate));
  for (let i = 0; i < n; i += 1) {
    const hit = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE trade_date = ? AND symbol = ?`).get(d, storeSym);
    flags.push((Number(hit && hit.n) || 0) > 0 ? false : true); // true = 那天缺
    d = previousTradingDay(d);
  }
  return flags;
}

/** 给 shouldAlert 用的 history5Days：只算当日 missing 里的标的 */
function historyOfMissing(table, missing, dueDate, db, days) {
  const out = {};
  for (const s of (missing || [])) {
    out[s] = recentMissingFlags(table, s, dueDate, db, days);
  }
  return out;
}

/**
 * 指标层快照（07 §二 S3）：直接查库，不读任何落盘 json。
 * 只在查库/日历/watchlist 异常时返回 {stale:true, reason}，绝不让 /api/health 500。
 */
function snapshot(opts) {
  const o = opts || {};
  try {
    const db = resolveDb(o);
    const baseDate = o.date ? String(o.date) : localDate();
    const dueDate = asOfTradingDate(baseDate);
    if (!dueDate) return { stale: true, reason: '无法判定应到位交易日' };

    const { loadWatchlist } = require('./emMainnetFetch');
    const watch = Array.from(loadWatchlist().keys()).filter(Boolean);
    if (!watch.length) return { stale: true, reason: 'watchlist 为空', dueDate };

    const prevDate = previousTradingDay(dueDate);
    const dailyBars = arrivalOf('daily_bars', { symbols: watch, dueDate, db });
    const capitalFlow = arrivalOf('capital_flow_daily', { symbols: watch, dueDate, db });
    const prevBars = arrivalOf('daily_bars', { symbols: watch, dueDate: prevDate, db });
    const prevFlow = arrivalOf('capital_flow_daily', { symbols: watch, dueDate: prevDate, db });

    const alertBars = shouldAlert(dailyBars.missing, {
      prevDayMissing: prevBars.missing,
      history5Days: historyOfMissing('daily_bars', dailyBars.missing, dueDate, db),
    });
    const alertFlow = shouldAlert(capitalFlow.missing, {
      prevDayMissing: prevFlow.missing,
      history5Days: historyOfMissing('capital_flow_daily', capitalFlow.missing, dueDate, db),
    });

    const pack = (r) => {
      const lastDates = {};
      for (const s of r.missing.slice(0, MISSING_PREVIEW_LIMIT)) lastDates[s] = lastDateOf(r.table, s, db);
      return {
        lastDate: null, // 全表最大日期，调用方在 pack 之后统一填
        dueDate: r.dueDate,
        expected: r.expected,
        present: r.present,
        missing: r.missing.slice(0, MISSING_PREVIEW_LIMIT),
        missingTotal: r.missing.length,
        lastDates,
        ok: r.ok,
      };
    };
    const bars = pack(dailyBars);
    const flow = pack(capitalFlow);
    // 全表最大日期（「数据整体到哪儿了」）；单只末日期见 lastDates
    bars.lastDate = (db.prepare('SELECT MAX(trade_date) AS d FROM daily_bars').get() || {}).d || null;
    flow.lastDate = (db.prepare('SELECT MAX(trade_date) AS d FROM capital_flow_daily').get() || {}).d || null;

    const totalMissing = bars.missingTotal + flow.missingTotal;
    const finalized = isFinalized(dueDate, o.now);
    const rawAlert = !!(alertBars || alertFlow);
    return {
      stale: false,
      checkedAt: new Date().toISOString(),
      dueDate,
      prevDueDate: prevDate,
      finalized,
      dailyBars: bars,
      capitalFlow: flow,
      // 未过 15:40 不亮灯：数据还没到该到的时候，报「缺」只会制造假告警
      alert: finalized && rawAlert,
      alertDetail: { dailyBars: alertBars, capitalFlow: alertFlow, suppressedByNotFinalized: !finalized && rawAlert },
      totalMissing,
    };
  } catch (e) {
    return { stale: true, reason: String((e && e.message) || e) };
  }
}

module.exports = {
  ALLOWED_TABLES,
  NEW_SYMBOL_MAX_ROWS,
  CHRONIC_LOOKBACK_DAYS,
  FINALIZE_HOUR,
  FINALIZE_MINUTE,
  FINALIZE_TOLERANCE_SEC,
  bjSecondsOfDay,
  isFinalized,
  toStorageSymbol,
  arrivalOf,
  shouldAlert,
  symbolsPresentOn,
  totalRowsOf,
  lastDateOf,
  recentMissingFlags,
  historyOfMissing,
  snapshot,
};
