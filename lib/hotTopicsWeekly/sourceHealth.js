/**
 * 板块舆情热度周榜 · 源健康台账（任务卡 #038 · 20261121）
 * --------------------------------------------------------------
 * #031 只做了一次性审计，没有每日台账。本模块建立连续每日源健康记录：
 * - 每次出榜把当日各源状态（ok/blocked/error）按日期去重落盘；
 * - 计算每个源从今天往前数的连续失败天数；
 * - 达到阈值（默认 3 天）→ 产出告警，前端标注 + 自动降级提示（不静默用旧数据冒充当日）。
 * 纯函数 + 本地 JSON 落盘，零 LLM、零联网、不进入 A/B/D/E 计分。
 */
'use strict';

const TRACKED_SOURCES = ['news', 'guba', 'gubaEm', 'market', 'xq'];
const DEFAULT_FAIL_STREAK_ALERT = 3;

function statusOf(v) {
  const s = String(v == null ? '' : v).toLowerCase();
  if (s === 'ok') return 'ok';
  if (s === 'blocked') return 'blocked';
  if (!s || s === 'unknown') return 'unknown';
  return 'error';
}
function isFail(status) { return status !== 'ok'; }

/**
 * 纯评估：只读台账，不修改 ledger / days，按与周榜相同口径算连续失败天数。
 * @param {object|null} ledger 台账 { days: { 'YYYY-MM-DD': {news,guba,...} } }
 * @param {string} today 'YYYY-MM-DD'（用于取 snapshot；streak 从台账最新日期往前数）
 * @param {object} [opt] { failStreakAlert }
 */
function evaluateHealth(ledger, today, opt) {
  const threshold = Math.max(1, (opt && opt.failStreakAlert) || DEFAULT_FAIL_STREAK_ALERT);
  const days = (ledger && ledger.days && typeof ledger.days === 'object') ? ledger.days : {};
  const snap = {};
  const dayObj = (days[today] && typeof days[today] === 'object') ? days[today] : {};
  for (const k of TRACKED_SOURCES) snap[k] = statusOf(dayObj[k]);

  const sortedDates = Object.keys(days).sort().reverse(); // 今天在前
  const streaks = {};
  const alerts = [];
  for (const k of TRACKED_SOURCES) {
    let streak = 0;
    for (const d of sortedDates) {
      const row = days[d];
      if (row && isFail(statusOf(row[k]))) streak++;
      else break;
    }
    streaks[k] = streak;
    if (streak >= threshold) {
      alerts.push({ source: k, status: snap[k], streak, message: `${k} 连续 ${streak} 天不可用（当前 ${snap[k]}），已持续降级` });
    }
  }
  return {
    snapshot: snap,
    streaks,
    alerts,
    degraded: alerts.length > 0,
    note: '源健康台账按日去重；连续失败达阈值告警并提示降级，不静默用旧数据冒充当日。',
  };
}

/**
 * 更新台账并计算连续失败告警。
 * @param {object|null} ledger 既有台账 { days: { 'YYYY-MM-DD': {news,guba,...} } }
 * @param {string} today 'YYYY-MM-DD'
 * @param {object} sources 当日 sources 状态对象
 * @param {object} [opt] { failStreakAlert }
 * @returns {{ledger:object, health:object}}
 */
function updateHealth(ledger, today, sources, opt) {
  const threshold = Math.max(1, (opt && opt.failStreakAlert) || DEFAULT_FAIL_STREAK_ALERT);
  const days = (ledger && ledger.days && typeof ledger.days === 'object') ? ledger.days : {};
  const snap = {};
  for (const k of TRACKED_SOURCES) snap[k] = statusOf(sources && sources[k]);
  days[today] = snap; // 当日去重覆盖（同日多次刷新不累积）

  const newLedger = {
    version: 1,
    failStreakAlert: threshold,
    updatedAt: today,
    days,
  };
  const health = evaluateHealth(newLedger, today, { failStreakAlert: threshold });
  return { ledger: newLedger, health };
}

module.exports = { TRACKED_SOURCES, DEFAULT_FAIL_STREAK_ALERT, statusOf, evaluateHealth, updateHealth };
