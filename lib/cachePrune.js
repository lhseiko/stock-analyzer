'use strict';
/**
 * lib/cachePrune.js —— 第07条 S1-4：data/cache 日频快照按「保留窗口」清理
 * ----------------------------------------------------------------
 * 保留窗口由 07-最终方案 v3 会签固化，施工方不得改动：
 *   industry_index_history → 120 交易日
 *   sector_market_cap      → 60 交易日
 *   industry_prosperity    → 30 天（自然日）
 * 只删「文件名带 YYYY-MM-DD 且日期早于截止日」的 .json；`.constituents.json` 这类
 * 无日期旁车文件一律不碰。任何失败都不影响主流程（返回统计而不是抛异常）。
 */
const fs = require('fs');
const path = require('path');
const { previousTradingDay } = require('./cnTradingCalendar');

const DATE_IN_NAME = /(\d{4}-\d{2}-\d{2})\.json$/;

function _fmt(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** N 个交易日之前的日期（YYYY-MM-DD）；从今天起逐个向前跳交易日 */
function cutoffByTradingDays(n, from = new Date()) {
  let cur = _fmt(new Date(from.getFullYear(), from.getMonth(), from.getDate()));
  for (let i = 0; i < n; i++) {
    const prev = previousTradingDay(cur);
    if (!prev || prev === cur) break;
    cur = prev;
  }
  return cur;
}

/** N 个自然日之前的日期（YYYY-MM-DD） */
function cutoffByCalendarDays(n, from = new Date()) {
  const t = new Date(from.getFullYear(), from.getMonth(), from.getDate() - n);
  return _fmt(t);
}

/** 删除目录内日期早于 cutoffDate 的 *.json，返回 {removed, bytes} */
function pruneDirByDate(dir, cutoffDate) {
  let removed = 0, bytes = 0, errors = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return { removed, bytes, errors: 1 }; }
  for (const name of names) {
    const m = name.match(DATE_IN_NAME);
    if (!m || m[1] >= cutoffDate) continue;
    const fp = path.join(dir, name);
    try {
      const sz = fs.statSync(fp).size;
      fs.unlinkSync(fp);
      removed++; bytes += sz;
    } catch (e) { errors++; }
  }
  return { removed, bytes, errors };
}

// 节流：同一 key 6 小时内最多扫一次目录，避免每次写缓存都遍历
const _lastRun = {};
function maybePrune(key, dir, cutoffFn, minIntervalMs = 6 * 3600 * 1000) {
  try {
    const now = Date.now();
    if (_lastRun[key] && now - _lastRun[key] < minIntervalMs) return null;
    _lastRun[key] = now;
    return pruneDirByDate(dir, cutoffFn());
  } catch (e) { return { removed: 0, bytes: 0, errors: 1 }; }
}

module.exports = { cutoffByTradingDays, cutoffByCalendarDays, pruneDirByDate, maybePrune };
