// lib/dailyBarsGapHeal.js — 第62条 S4：日K当日缺口自愈（两个触发点共用）
// ======================================================================
// 干什么：日K该入库的当日根没进来时，调一次 `scripts/r39_daily_bars.js --incremental` 补。
// 触发点（07 §二 S4，WB H1 阻塞级补充）：
//   1. 启动钩子：服务启动 150s + 随机 0-30s 错峰（覆盖「服务晚间才起来」）；
//   2. 15:40 对账后：`scripts/r39_daily_jobs.js` 末尾现调一次（覆盖「服务常驻不重启」）。
//   两个点互不依赖，撞车由「每次 attempt 前重查库 + CLI 自带 r39-dailybars 锁」双重挡住。
//
// 硬约束（照 lib/mainnetGapHeal.js 范式）：
//   1. 复用同名文件锁：本模块不自持锁，spawn CLI 由 CLI 内部 acquire('r39-dailybars')；
//      CLI 退出码 2 = 拿不到锁 → 本次跳过，不重试。
//   2. 重试 3 次、退避 1/2/4s、总预算 10s（07 §二 S4 修正 1）。预算到点即停、记 failed、不排队、
//      不杀在跑子进程（WB H3 截断语义）。
//   3. 异步 spawn，不用 spawnSync（07 §二 S4 修正 2）。
//   4. 全程不 await 主链、不阻断启动/不阻断定时任务收尾；日志只有一行。
'use strict';

const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'r39_daily_bars.js');

const RETRY_DELAYS_MS = [1000, 2000, 4000];
const TOTAL_BUDGET_MS = 10000;
const MAX_ATTEMPTS = 3;
const LOCK_EXIT_CODE = 2; // scripts/r39_daily_bars.js：单实例锁被占

// 退避等待：**不要 unref**。若把它 unref 掉，调用方（CLI / 守卫）没有其它待处理句柄时
// 事件循环会直接空转退出，await 永远不回，进程静默结束——F8 第一版就是这么挂的。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 给单次 spawn 套一层剩余预算超时；超时不杀子进程，只放弃等待 */
function withTimeout(promise, ms) {
  if (!(ms > 0)) return Promise.resolve({ code: 'BUDGET', stdout: '', stderr: '预算耗尽未启动' });
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ code: 'BUDGET', stdout: '', stderr: '本次超过剩余预算，放弃等待' });
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then((r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    });
  });
}

function spawnIncremental() {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [CLI, '--incremental'], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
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

/**
 * 单次自愈判定 + 执行。
 * @param {{now?:any, db?:object, snapshot?:Function, spawn?:Function, dryRun?:boolean,
 *          sleep?:Function, retryDelays?:number[], totalBudgetMs?:number}} opts
 * @returns {Promise<{action:'skip'|'would-run'|'ran'|'locked'|'failed', date?:string, reason?:string, attempt?:number}>}
 */
async function healOnce(opts) {
  const o = opts || {};
  const dataArrival = require('./dataArrival');
  const takeSnap = typeof o.snapshot === 'function'
    ? o.snapshot
    : () => dataArrival.snapshot({ db: o.db, date: o.now != null ? String(o.now).slice(0, 10) : undefined });

  let snap;
  try {
    snap = takeSnap();
  } catch (e) {
    return { action: 'skip', reason: `对账不可用：${(e && e.message) || e}` };
  }
  if (!snap || snap.stale) return { action: 'skip', reason: `对账不可用：${(snap && snap.reason) || 'unknown'}` };
  if (snap.finalized === false) return { action: 'skip', date: snap.dueDate, reason: '未到定稿时刻（15:40 前不补）' };
  const missingTotal = snap.dailyBars ? Number(snap.dailyBars.missingTotal || 0) : 0;
  if (missingTotal === 0) return { action: 'skip', date: snap.dueDate, reason: '日K 当日已齐' };
  if (o.dryRun) return { action: 'would-run', date: snap.dueDate, reason: `dry-run（缺 ${missingTotal} 只：${(snap.dailyBars.missing || []).join(',')}）` };

  const run = o.spawn || spawnIncremental;
  const wait = o.sleep || sleep;
  const delays = Array.isArray(o.retryDelays) ? o.retryDelays : RETRY_DELAYS_MS;
  const budget = Number.isFinite(o.totalBudgetMs) ? o.totalBudgetMs : TOTAL_BUDGET_MS;
  const startedAt = Date.now();
  let attempt = 0;
  let lastRes = null;

  while (attempt < MAX_ATTEMPTS) {
    if (attempt > 0) {
      const gap = delays[attempt - 1] || 0;
      if (Date.now() - startedAt + gap > budget) break; // 预算不足再等 → 截断
      // eslint-disable-next-line no-await-in-loop
      await wait(gap);
      // 每次 attempt 前重查库（幂等靠库状态，不靠内存标志）
      let again = null;
      try { again = takeSnap(); } catch (e) { void e; }
      if (again && !again.stale && again.dailyBars && Number(again.dailyBars.missingTotal || 0) === 0) {
        return { action: 'skip', date: snap.dueDate, attempt, reason: '重查已齐' };
      }
    }
    attempt += 1;
    const remain = budget - (Date.now() - startedAt);
    // eslint-disable-next-line no-await-in-loop
    const r = await withTimeout(run(snap.dueDate, attempt), remain);
    if (r && r.code === 0) return { action: 'ran', date: snap.dueDate, attempt };
    if (r && r.code === LOCK_EXIT_CODE) {
      return { action: 'locked', date: snap.dueDate, attempt, reason: 'r39-dailybars 锁被占，跳过' };
    }
    if (r && r.code === 'BUDGET') {
      lastRes = r;
      break; // 预算截断：记 failed，交给下一次触发点
    }
    lastRes = r;
  }
  const tail = lastRes && lastRes.stderr ? String(lastRes.stderr).slice(0, 200) : `退出码 ${lastRes && lastRes.code}`;
  return { action: 'failed', date: snap.dueDate, attempt, reason: tail };
}

/** 启动钩子：延时 150s + 随机 0-30s（07 §二 S4），不 await 主链 */
function scheduleStartupHeal(opts) {
  const o = opts || {};
  const base = Number.isFinite(o.baseDelayMs) ? o.baseDelayMs : 150000;
  const jitter = Number.isFinite(o.jitterMs) ? o.jitterMs : 30000;
  const delay = base + Math.floor(Math.random() * jitter);
  const timer = setTimeout(() => {
    healOnce(o.heal || {}).then((r) => {
      if (r.action === 'skip') return; // 静默：正常情况不打扰日志
      const tail = r.reason ? `｜${r.reason}` : '';
      console.log(`  [日K缺口自愈] ${r.action}｜应到位日 ${r.date || '?'}｜第 ${r.attempt || 0} 次${tail}`);
    }).catch((e) => console.error('  [日K缺口自愈] 异常:', (e && e.message) || e));
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = {
  RETRY_DELAYS_MS, TOTAL_BUDGET_MS, MAX_ATTEMPTS, LOCK_EXIT_CODE,
  spawnIncremental, healOnce, scheduleStartupHeal, withTimeout,
};
