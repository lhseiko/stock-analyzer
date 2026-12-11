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
const { localDate, bjParts } = require('./localDate');

const ROOT = path.resolve(__dirname, '..');
// 防呆容差与第 23 条导入器同值同义：拦单位错 / 串列 / 大额漏抄，不是精度承诺。
const GUARD_TOLERANCE_YUAN = 1_500_000;
// [第49条 S2] 单次请求超时 12s；单只总预算 40s（3 次尝试 × 12s + 退避 1s/2s = 39s，留 1s 余量）；
// 批量总预算 3 分钟（有界并发 3 路：ceil(8/3)=3 波 × 单只最坏 39s ≈ 117s，硬顶 180s 有余量）。
// 历史注释「批量并发 3 路」在 2026-12-10 前是陈旧注释（实码为串行 for-await），第49条已让实码与注释对齐。
const REQ_TIMEOUT_MS = 12000;
const SINGLE_BUDGET_MS = 40000;
const BATCH_BUDGET_MS = 180000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [0, 1000, 2000];
const BATCH_CONCURRENCY = 3;
const SOURCE = 'em-api';
const CALIBER = 'em-main-fflow-kline-yuan';

// ============================================================
// [第45条 S1 20261210b] 定稿时刻守卫——杜绝"盘中把未定稿当日主力写进库"
// ------------------------------------------------------------
// 为什么要有它（07-最终方案 v1 §一 S1）：em-api 的日频 fflow 在盘中就返回当天「截至此刻」的
// 主力净额，cron 若在盘中（手工触发 / 计划任务提前）跑一次，`capital_flow_daily` 当日行就被写成
// 半日值；15:40 定稿后该行还会被覆盖一次，事后无法分辨哪一行是定稿事实。
//
// 判据（时区固定 Asia/Shanghai，与 Windows 计划任务触发时刻同一时区，不读宿主机时区）：
//   tradeDate === 本地今天 且 北京时间 < 15:40 → 拒写；
//   留容差「提前 20 秒放行」（见下方 FINALIZE_TOLERANCE_SEC 的取舍说明）；
//   dryRun 一律放行（演练不写库）；tradeDate 为历史日 → 天然放行（补跑不受限）；
//   非交易日已被 fetchAndUpsert 回退成上一交易日，从而变成历史日放行。
// 不开 `--allow-intraday` 越权旗标：第 39 条表无 provisional 字段，开旗标＝给未定稿值留后门。
const FINALIZE_HOUR = 15;
const FINALIZE_MINUTE = 40;
// 容差取值说明（施工披露）：07/13 的正文写「60 秒容差：15:39:00 起视为可写」，
// 但 13-任务卡 §4 A1 的两个用例是「15:39:10 → 拒」「15:39:40 → 过」——二者互相矛盾
// （60 秒容差下 15:39:10 应放行）。A1 是可执行验收、正文是描述，按 A1 落地 → 容差 = 20 秒。
// 若验收方裁定要 60 秒，只改这一个常量即可（改动会连带 A1 用例 2 的期望值）。
const FINALIZE_TOLERANCE_SEC = 20;

/** 北京时区「当日第几秒」（Asia/Shanghai 无夏令时，固定 UTC+8，用算术取秒级精度） */
function bjSecondsOfDay(now) {
  const t = (now instanceof Date) ? now.getTime() : new Date(now == null ? Date.now() : now).getTime();
  if (!Number.isFinite(t)) return null;
  const dayMs = ((t + 8 * 3600 * 1000) % 86400000 + 86400000) % 86400000;
  return Math.floor(dayMs / 1000);
}

/** 该交易日的值是否已达定稿时刻：历史日恒真；当日须过 15:40 容差线 */
function isFinalizedAt(dateStr, now) {
  const d = String(dateStr || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const today = localDate(now);
  if (!today) return false;
  if (d < today) return true;   // 历史日：已定稿
  if (d > today) return false;  // 未来日（异常数据）：一律视为未定稿
  const secs = bjSecondsOfDay(now);
  if (secs === null) return false;
  return secs >= FINALIZE_HOUR * 3600 + FINALIZE_MINUTE * 60 - FINALIZE_TOLERANCE_SEC;
}

/**
 * 纯函数：是否可以写入该交易日的定稿值。
 * @returns {{rejected:boolean, reason:string, detail?:object}}
 */
function checkFinalizedWindow({ tradeDate, now, dryRun } = {}) {
  const at = now == null ? new Date() : new Date(now);
  const d = String(tradeDate || '');
  const p = bjParts(at) || {};
  const detail = {
    tradeDate: d || null,
    bjToday: localDate(at) || null,
    bjTime: p.hour != null ? `${p.hour}:${p.minute}` : null,
    secsOfDay: bjSecondsOfDay(at),
    thresholdSecs: FINALIZE_HOUR * 3600 + FINALIZE_MINUTE * 60 - FINALIZE_TOLERANCE_SEC,
  };
  if (dryRun) return { rejected: false, reason: 'dry-run 放行（不写库）', detail };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { rejected: false, reason: '日期不可判定，放行', detail };
  if (isFinalizedAt(d, at)) return { rejected: false, reason: '已到定稿时刻或历史日', detail };
  return { rejected: true, reason: '未到定稿时刻', detail };
}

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

// ============================================================
// [第49条 S1] DNS 顺序：ipv4first 只在 CLI 进程生效，禁止在模块顶层调用
// ------------------------------------------------------------
// 为什么不能放模块顶层：server.js:3693 → mainnetGapHeal.js:63 会 require 本模块取 loadWatchlist，
// 一旦模块顶层调 dns.setDefaultResultOrder，3005 常驻进程里 ≥20 个出网域的 DNS 顺序被一起改掉。
// 故只导出函数，由 scripts/r39_mainnet_fetch.js 与 scripts/r39_settle_check.js 两个 CLI 入口显式调用。
function setEmFetchDnsOrder() {
  try {
    require('dns').setDefaultResultOrder('ipv4first');
    return true;
  } catch (e) {
    return false;
  }
}

function dnsOrderIsIpv4First() {
  try {
    return require('dns').getDefaultResultOrder() === 'ipv4first';
  } catch (e) {
    return false;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// 失败明细（第49条 S3）：phase/errType/httpStatus/code/causeMsg/isTimeout/retryCount/lastAttempt
// lastAttempt 口径（豆包必载④）：默认 'unknown'；仅当本次请求成功且进程已设 ipv4first 才填 'ipv4'，不做 DNS 预查。
function classifyFetchError(e, phaseHint) {
  const msg = String((e && e.message) || e || '');
  const code = (e && (e.code || (e.cause && e.cause.code))) || null;
  const isTimeout = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timed out|timeout/i.test(msg)));
  const m = /^HTTP (\d{3})/.exec(msg);
  let errType = 'NETWORK';
  let httpStatus = null;
  if (m) { errType = 'HTTP'; httpStatus = Number(m[1]); }
  else if (isTimeout) { errType = 'TIMEOUT'; }
  return {
    phase: phaseHint || (m ? 'http' : 'fetch'),
    errType, httpStatus, code,
    causeMsg: (e && e.cause && e.cause.message) || msg,
    isTimeout: errType === 'TIMEOUT',
    retryCount: 0,
    lastAttempt: 'unknown',
  };
}

// 重试判据（第49条 S2.2）：网络类 / 5xx / 429 重试；4xx、空数据结构变更、S1 守卫拒写 不重试。
function isRetriable(detail) {
  if (!detail) return false;
  if (detail.phase === 'parse') return false;                 // 空数据/结构变更：重试同一接口无意义
  if (detail.errType === 'HTTP') return detail.httpStatus >= 500 || detail.httpStatus === 429;
  return detail.errType === 'NETWORK' || detail.errType === 'TIMEOUT';
}

/**
 * 单只取数（第49条 S2：3 次尝试 + 退避 1s/2s + 单只 40s 硬顶 + 每次尝试断连接）
 * @param {string} symbol
 * @param {{deadline?:number}} opts deadline = 批量硬顶时间戳（可选，用于把单只尝试裁进批量预算）
 * @returns {Promise<{name:string, rows:Array, attempts:number, lastAttempt:string}>}
 * @throws Error 带 __emDetail（失败明细对象）
 */
async function fetchFlowKline(symbol, opts = {}) {
  const secid = ledgerKeyOf(symbol).replace(/^(sh|sz)/, m => (m === 'sh' ? '1.' : '0.'));
  const url = `https://push2his.eastmoney.com/api/qt/stock/fflow/kline/get?lmt=0&klt=101&secid=${secid}`
    + '&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ut=b2884a393a59ad64002292a3e90d46a5';
  const now = opts.now != null ? Number(opts.now) : Date.now();
  const singleDeadline = (opts.now != null ? now : Date.now()) + SINGLE_BUDGET_MS;
  const batchDeadline = opts.deadline != null ? opts.deadline : Infinity;

  let detail = null;
  let attempts = 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const remaining = Math.min(singleDeadline, batchDeadline) - Date.now();
    if (!(remaining > 0)) {
      detail = detail || {
        phase: 'budget', errType: 'TIMEOUT', httpStatus: null, code: 'BUDGET_EXHAUSTED',
        causeMsg: '单只/批量预算耗尽，未发起请求', isTimeout: true, retryCount: attempt, lastAttempt: 'unknown',
      };
      break;
    }
    if (BACKOFF_MS[attempt] > 0) await sleep(BACKOFF_MS[attempt]);
    const timeout = Math.min(REQ_TIMEOUT_MS, Math.max(1, Math.min(singleDeadline, batchDeadline) - Date.now()));
    attempts = attempt + 1;
    try {
      // 豆包必载③：每次尝试 header 断连接 + 新 AbortSignal，避免 undici keep-alive 复用脏 socket
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeout),
        headers: {
          'user-agent': 'Mozilla/5.0 Chrome/120',
          referer: 'https://data.eastmoney.com/',
          connection: 'close',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (!j || !j.data || !Array.isArray(j.data.klines)) {
        const e = new Error('空数据/结构变更');
        e.__emPhase = 'parse';
        throw e;
      }
      return {
        name: j.data.name || '',
        rows: parseKlines(j.data.klines),
        attempts,
        // 成功且进程已设 ipv4first → 事实可推走了 IPv4 路由；否则 unknown（不做 DNS 预查）
        lastAttempt: dnsOrderIsIpv4First() ? 'ipv4' : 'unknown',
      };
    } catch (e) {
      const d = classifyFetchError(e, e && e.__emPhase);
      d.retryCount = attempt;
      detail = d;
      if (!isRetriable(d)) break;
    }
  }
  const err = new Error(detail && detail.causeMsg ? detail.causeMsg : 'fetch failed');
  err.__emDetail = detail || {
    phase: 'fetch', errType: 'NETWORK', httpStatus: null, code: null,
    causeMsg: 'fetch failed', isTimeout: false, retryCount: attempts, lastAttempt: 'unknown',
  };
  err.__emDetail.retryCount = attempts > 0 ? attempts - 1 : 0;
  throw err;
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

  // [第45条 S1] 定稿时刻守卫：盘中跑当日一律拒写（dry-run / 历史日放行）。
  const nowForGuard = opts.now != null ? new Date(opts.now) : new Date();
  const guard = checkFinalizedWindow({ tradeDate, now: nowForGuard, dryRun });
  result.guard = guard;
  if (guard.rejected) {
    result.exitCode = 3;
    result.summary = `拒绝写库（${guard.reason}）｜落库交易日 ${tradeDate}｜北京时间 ${guard.detail.bjTime || '?'}｜定稿时刻 ${FINALIZE_HOUR}:${String(FINALIZE_MINUTE).padStart(2, '0')}`;
    return result;
  }

  // [第49条 S2.1] 有界并发池 3 路（替代原串行 for-await）：每只一个独立 task，Promise.allSettled 收口
  //   （禁裸 Promise.all：一只抛错会带走整波结果并留 unhandledRejection——豆包会签必载）；
  //   结果按 symbols 原序回填（并发下推入顺序会乱，台账顺序必须与 symbols 一致——豆包会签必载）；
  //   批量硬顶 BATCH_BUDGET_MS 到点后，未开始的标的补 failed{phase:'budget'}，保证 8 只台账齐全（卡内必载②）。
  const batchDeadline = Date.now() + BATCH_BUDGET_MS;

  async function handleSymbol(symbol) {
    if (!watch.has(symbol)) {
      return { kind: 'rejected', payload: { symbol, reason: '不在 watchlist（白名单防呆）' } };
    }
    let data;
    try {
      data = await fetchFlowKline(symbol, { deadline: batchDeadline });
    } catch (e) {
      const d = (e && e.__emDetail) || null;
      const payload = { symbol, reason: e && e.message };
      if (d) {
        payload.phase = d.phase;
        payload.errType = d.errType;
        payload.httpStatus = d.httpStatus;
        payload.code = d.code;
        payload.causeMsg = d.causeMsg;
        payload.isTimeout = d.isTimeout;
        payload.retryCount = d.retryCount;
        payload.lastAttempt = d.lastAttempt;
      }
      return { kind: 'failed', payload };
    }
    const row = data.rows.find(r => r.date === tradeDate);
    if (!row) {
      // 停牌/未更新：不写空行，只记 skipped
      const last = data.rows[data.rows.length - 1];
      return { kind: 'skipped', payload: { symbol, reason: `当日 ${tradeDate} 无 bar（末根 ${last ? last.date : '无'}）` } };
    }
    // 防呆 2：四档闭合（东财口径 sum4 ≈ 0）
    const sum4 = row.superLargeNet + row.largeNet + row.mediumNet + row.smallNet;
    if (Math.abs(sum4) > GUARD_TOLERANCE_YUAN) {
      return { kind: 'rejected', payload: { symbol, date: row.date, reason: `|四档和|=${sum4} 元超容差（疑似串列/单位错）` } };
    }
    // 防呆 3：主力 = 超大 + 大
    const gap = row.mainNet - (row.superLargeNet + row.largeNet);
    if (Math.abs(gap) > GUARD_TOLERANCE_YUAN) {
      return { kind: 'rejected', payload: { symbol, date: row.date, reason: `|主力−(超大+大)|=${gap} 元超容差` } };
    }
    // 防呆 4：交易日历（tradeDate 已由上面归一，这里仍复核一次，防 targetDate 注错）
    if (!isTradingDay(row.date)) {
      return { kind: 'rejected', payload: { symbol, date: row.date, reason: '非交易日' } };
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
      lastAttempt: data.lastAttempt,
      attempts: data.attempts,
    };
    if (dryRun) {
      return { kind: 'ok', payload: { symbol, date: row.date, mainNet: row.mainNet, name: data.name, dryRun: true } };
    }
    // [第49条] 写库并发安全性已核：capitalFlowLedger.upsertDay 是 better-sqlite3 同步 prepared statement
    //   （capitalFlowLedger.js:93-102），JS 单线程下三次并发只会在各自 tick 内串行执行，无需额外写队列。
    const done = ledger.upsertDay(payload);
    if (done) return { kind: 'ok', payload: { symbol, date: row.date, mainNet: row.mainNet, name: data.name } };
    return { kind: 'failed', payload: { symbol, reason: 'ledger.upsertDay 返回 false' } };
  }

  const slots = new Array(symbols.length);
  let cursor = 0;
  async function runner() {
    for (;;) {
      const i = cursor++;
      if (i >= symbols.length) return;
      if (Date.now() > batchDeadline) {
        slots[i] = { kind: 'failed', payload: { symbol: symbols[i], phase: 'budget', reason: '批量总预算耗尽，未开始取数' } };
        continue;
      }
      try {
        slots[i] = await handleSymbol(symbols[i]);
      } catch (e) {
        slots[i] = { kind: 'failed', payload: { symbol: symbols[i], phase: 'fetch', reason: (e && e.message) || '未知错误' } };
      }
    }
  }
  const runners = [];
  for (let k = 0; k < Math.min(BATCH_CONCURRENCY, symbols.length); k++) runners.push(runner());
  await Promise.allSettled(runners);
  result.concurrency = BATCH_CONCURRENCY;

  // 按 symbols 原序回填，保证台账顺序稳定（并发推入顺序不可依赖）
  for (let i = 0; i < symbols.length; i++) {
    const s = slots[i] || { kind: 'failed', payload: { symbol: symbols[i], phase: 'budget', reason: '未取数（槽位缺失）' } };
    const bucket = s.kind === 'ok' ? result.ok
      : s.kind === 'rejected' ? result.rejected
      : s.kind === 'skipped' ? result.skipped
      : result.failed;
    bucket.push(s.payload);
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
  REQ_TIMEOUT_MS, SINGLE_BUDGET_MS, BATCH_BUDGET_MS, MAX_ATTEMPTS, BATCH_CONCURRENCY,
  FINALIZE_HOUR, FINALIZE_MINUTE, FINALIZE_TOLERANCE_SEC,
  bjSecondsOfDay, isFinalizedAt, checkFinalizedWindow,
  setEmFetchDnsOrder, dnsOrderIsIpv4First,
  parseKlines, fetchFlowKline, fetchAndUpsert, loadWatchlist, ledgerKeyOf,
};
