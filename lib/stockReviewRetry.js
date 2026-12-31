/**
 * lib/stockReviewRetry.js — [第151条 S2(a)] 个股复盘降级后的一次性自动重试调度器
 * ---------------------------------------------------------------------------
 * 口径（02 v3 S2 / 07 v3）：
 *   - 每批降级后延迟 60s 再查一次 EXAM_OUTSOURCE 闸门；
 *   - 15:30 自选股只跑 runWatchlistBatch，20:35 观察池只跑 runPoolBatch（由调用方显式传入）；
 *   - 同一 kind+date 只排一次（Set 去重），到点回调一次性执行、绝不递归再次 schedule；
 *   - 到点撞批次互斥（batch-running）只记日志不二次补偿；EXAM_OUTSOURCE=on 跳过且不调本地模型。
 */
'use strict';

const RETRY_DELAY_MS = 60000;

function createStockReviewRetryScheduler(deps) {
  const d = deps || {};
  if (typeof d.runWatchlist !== 'function' || typeof d.runPool !== 'function') {
    throw new TypeError('createStockReviewRetryScheduler 必须显式传 runWatchlist 与 runPool');
  }
  const runWatchlist = d.runWatchlist;
  const runPool = d.runPool;
  const setTimeoutFn = typeof d.setTimeout === 'function' ? d.setTimeout : global.setTimeout;
  const delayMs = typeof d.delayMs === 'number' && d.delayMs >= 0 ? d.delayMs : RETRY_DELAY_MS;
  // 默认闸门位于 lib/ 内：./examGate 解析到 lib/examGate.js；不用未绑定裸标识符（H3）。
  const shortCircuit = typeof d.shortCircuit === 'function'
    ? d.shortCircuit
    : () => require('./examGate').shortCircuitLocalM099();
  const log = typeof d.log === 'function' ? d.log : console.log;
  const warn = typeof d.warn === 'function' ? d.warn : console.error;
  const scheduled = new Set();

  function schedule(kind, date) {
    if (kind !== 'watchlist' && kind !== 'pool') return false;
    const key = kind + ':' + String(date || '');
    if (scheduled.has(key)) return false;
    scheduled.add(key);
    setTimeoutFn(() => {
      try {
        if (shortCircuit()) {
          log(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} 跳过：第155条 v17 本地生成链已停用`);
          return;
        }
        const runner = kind === 'watchlist' ? runWatchlist : runPool;
        Promise.resolve(runner(date))
          .then(rs => {
            const r = rs || {};
            const skipReasons = r.skipReasons || {};
            log(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} retryRound=${!!r.retryRound} generated=${r.generated || 0} degraded=${r.degraded || 0} skipped=${r.skipped || 0} failed=${r.failed || 0}`);
            if (skipReasons['batch-running'] > 0) {
              log(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} 撞 batch-running 跳过 ${skipReasons['batch-running']} 只，本轮不二次补偿`);
            }
            if (r.degraded > 0) {
              log(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} 重试后仍降级 ${r.degraded} 只，不递归再试`);
            }
          })
          .catch(e => {
            warn(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} 异常：${String((e && e.message) || e)}`);
          });
      } catch (e) {
        warn(`[个股复盘][降级自动重试轮] kind=${kind} date=${date} 异常：${String((e && e.message) || e)}`);
      }
    }, delayMs);
    return true;
  }

  return { schedule, RETRY_DELAY_MS };
}

module.exports = { RETRY_DELAY_MS, createStockReviewRetryScheduler };