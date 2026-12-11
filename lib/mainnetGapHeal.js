// lib/mainnetGapHeal.js — 第45条 S3：主力定稿缺口自愈（启动钩子）
// ======================================================================
// 干什么：服务启动后（延时 120s + 随机 0-30s）检查 `capital_flow_daily` 的主力覆盖末日，
//   若落后于「最近应定稿日」，就调 `scripts/r39_mainnet_fetch.js --date <缺口日>` 补跑一次。
// 为什么：15:40 的 Windows 计划任务遇到关机/休眠会整晚缺失，而服务往往晚间才启动——
//   启动钩子是最后一道兜底（07-最终方案 v1 §一 S3）。
//
// 硬约束（13-任务卡 §2 S3，碰了即退回）：
//   1. **复用同名 r39-mainnet 文件锁**：本模块不自持锁，直接 spawn CLI，由 CLI 内部
//      `singleInstanceLock.acquire('r39-mainnet')` 持锁；CLI 退出码 2 = 拿不到锁 → 本次跳过。
//      若在父进程先持锁再 spawn，子进程必然拿不到同一把锁，反而永远补不了。
//   2. 失败重试 3 次，指数退避 1s/2s/4s，总预算 10s，放弃只记日志。
//   3. **禁止**在补跑成功后重算已生成的复盘（本模块只调取数 CLI，不碰 review 链）。
//   4. 全程静默、不 await 主链、不阻断启动；日志只有一行。
'use strict';

const path = require('path');
const { spawn } = require('child_process');
const { isTradingDay, previousTradingDay } = require('./cnTradingCalendar');
const { localDate } = require('./localDate');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'r39_mainnet_fetch.js');

// 与 lib/emMainnetFetch.js / lib/capitalFlow.js 的定稿线同口径（Asia/Shanghai 15:40，容差 20 秒）
const FINALIZE_HOUR = 15;
const FINALIZE_MINUTE = 40;
const FINALIZE_TOLERANCE_SEC = 20;

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const TOTAL_BUDGET_MS = 10000;
const LOCK_EXIT_CODE = 2;   // scripts/r39_mainnet_fetch.js：锁被占
const GUARD_EXIT_CODE = 3;  // scripts/r39_mainnet_fetch.js：未到定稿时刻（不该在钩子里出现，出现即记日志不重试）

function bjSecondsOfDay(now) {
  const t = (now instanceof Date) ? now.getTime() : new Date(now == null ? Date.now() : now).getTime();
  if (!Number.isFinite(t)) return null;
  const dayMs = ((t + 8 * 3600 * 1000) % 86400000 + 86400000) % 86400000;
  return Math.floor(dayMs / 1000);
}

/**
 * 最近应定稿日：交易日且已过 15:40 → 今日；否则 → 上一交易日。
 * （07 §四 更正 3：原 P3 写「最后一日 < 上一交易日」是写反的，今日 15:40 失败时永远不补。）
 */
function recentlyDueDate(now) {
  const day = localDate(now);
  if (!day) return null;
  if (!isTradingDay(day)) return previousTradingDay(day);
  const secs = bjSecondsOfDay(now);
  if (secs === null) return null;
  const threshold = FINALIZE_HOUR * 3600 + FINALIZE_MINUTE * 60 - FINALIZE_TOLERANCE_SEC;
  return secs >= threshold ? day : previousTradingDay(day);
}

/**
 * 主力覆盖末日：watchlist 全部标的中 em-api/人工回补行的最大 trade_date。
 * 取 max 而非 min 是幂等判据：只要「今天这一跑」写进去了，任何一只停牌股都不该让钩子天天重跑。
 */
function lastMainDate() {
  try {
    const ledger = require('./capitalFlowLedger');
    const { loadWatchlist } = require('./emMainnetFetch');
    const watch = loadWatchlist();
    let max = null;
    for (const symbol of watch.keys()) {
      const { detectMarket } = require('./stockData');
      const mk = detectMarket(symbol);
      const key = (mk && mk.tencentCode) || String(symbol);
      const cov = ledger.getExternalCoverage(key);
      if (cov && cov.lastDate && (!max || cov.lastDate > max)) max = cov.lastDate;
    }
    return max;
  } catch (e) {
    return null;
  }
}

function spawnFetch(date) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [CLI, '--date', date], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e) });
      return;
    }
    let out = ''; let err = '';
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => resolve({ code: -1, stdout: out, stderr: String((e && e.message) || e) }));
    child.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 单次自愈判定 + 执行（可注入 now / lastMainDate / spawn 供测试）。
 * @returns {{action:'skip'|'would-run'|'ran'|'locked'|'failed', date?:string, reason?:string, attempt?:number}}
 */
async function healOnce(opts = {}) {
  const now = opts.now != null ? new Date(opts.now) : new Date();
  const due = recentlyDueDate(now);
  if (!due) return { action: 'skip', reason: '无法判定最近应定稿日' };

  const last = (opts.lastMainDate !== undefined) ? opts.lastMainDate : lastMainDate();
  if (last && last >= due) return { action: 'skip', date: due, reason: `主力已定稿至 ${last}` };
  if (opts.dryRun) return { action: 'would-run', date: due, reason: `dry-run（末次 ${last || '无'}）` };

  const run = opts.spawn || spawnFetch;
  const startedAt = Date.now();
  let attempt = 0;
  let lastRes = null;
  while (attempt < 3) {
    if (attempt > 0) {
      const wait = RETRY_DELAYS_MS[attempt - 1];
      if (Date.now() - startedAt + wait > TOTAL_BUDGET_MS) break;
      await sleep(wait);
    }
    attempt += 1;
    // eslint-disable-next-line no-await-in-loop
    const r = await run(due, attempt);
    if (r && r.code === 0) return { action: 'ran', date: due, attempt };
    if (r && r.code === LOCK_EXIT_CODE) return { action: 'locked', date: due, attempt, reason: 'r39-mainnet 锁被占，跳过' };
    if (r && r.code === GUARD_EXIT_CODE) return { action: 'failed', date: due, attempt, reason: '守卫拒写（时刻线不一致，请查时区）' };
    lastRes = r;
  }
  return { action: 'failed', date: due, attempt, reason: (lastRes && lastRes.stderr ? lastRes.stderr : '').slice(0, 200) || `退出码 ${lastRes && lastRes.code}` };
}

/** 启动钩子：延时 120s + 随机 0-30s 错开其它补偿，全程不 await 主链 */
function scheduleStartupHeal(opts = {}) {
  const delay = (opts.baseDelayMs || 120000) + Math.floor(Math.random() * (opts.jitterMs == null ? 30000 : opts.jitterMs));
  const timer = setTimeout(() => {
    healOnce(opts.heal || {}).then((r) => {
      if (r.action === 'skip') return; // 静默：正常情况不打扰日志
      const tail = r.reason ? `｜${r.reason}` : '';
      console.log(`  [主力缺口自愈] ${r.action}｜应定稿日 ${r.date || '?'}｜第 ${r.attempt || 0} 次${tail}`);
    }).catch((e) => console.error('  [主力缺口自愈] 异常:', (e && e.message) || e));
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = {
  FINALIZE_HOUR, FINALIZE_MINUTE, FINALIZE_TOLERANCE_SEC,
  RETRY_DELAYS_MS, TOTAL_BUDGET_MS,
  bjSecondsOfDay, recentlyDueDate, lastMainDate, spawnFetch, healOnce, scheduleStartupHeal,
};
