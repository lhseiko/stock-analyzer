'use strict';

const { asOfTradingDate, isDataCurrent, nextTradingDay } = require('./cnTradingCalendar');
const { localDate } = require('./localDate');

// 日K源顺序与并列选源的唯一登记处；调用链只增减候选，不另写顺序。
const DAILY_CHAIN = Object.freeze(['ths', 'tencent', 'sina']);
// 五条调用链共用此登记；所有顺序均由 DAILY_CHAIN 派生，不在消费方另排源顺序。
const KLINE_CHAINS = Object.freeze({
  history: DAILY_CHAIN,
  turnover: Object.freeze(DAILY_CHAIN.slice(0, 3)),
  volume: Object.freeze(DAILY_CHAIN.slice(0, 3)),
  // 拍板例外：长历史保新浪容量优先，再落腾讯。
  deep: Object.freeze(['sina', 'tencent']),
  // 拍板：60m 腾讯 → 新浪。
  intraday60m: Object.freeze(DAILY_CHAIN.slice(1)),
});

function _priorityOf(source, chain = DAILY_CHAIN) {
  const priority = chain.indexOf(source);
  if (priority < 0) throw new Error(`Unknown daily K-line source: ${source}`);
  return priority;
}

function _dateString(value) {
  if (value === undefined || value === null) return localDate();
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return localDate(value);
}

// 从 volumeEngine 整体迁入：相对比较取末根最新者，同末根按链序；绝对新鲜度走交易日历。
function _chooseDailyBars(candidates, todayStr, minBars = 10) {
  const ok = (candidates || []).filter(c => c && Array.isArray(c.bars) && c.bars.length >= minBars);
  if (!ok.length) return null;
  const meta = ok.map(c => ({
    bars: c.bars,
    source: c.source,
    // 缺省时必须按唯一链序反查；不允许静默回退成东财的 0。
    priority: c.priority === undefined || c.priority === null ? _priorityOf(c.source) : c.priority,
    lastDate: c.bars[c.bars.length - 1] && c.bars[c.bars.length - 1].date,
  }));
  const maxDate = meta.map(c => c.lastDate).sort().pop();
  const winners = meta.filter(c => c.lastDate === maxDate).sort((a, b) => a.priority - b.priority);
  const chosen = winners[0];
  const expectedDate = asOfTradingDate(_dateString(todayStr));
  return {
    bars: chosen.bars,
    source: chosen.source,
    lastDate: chosen.lastDate,
    stale: !isDataCurrent(chosen.lastDate, expectedDate),
  };
}

function _tradingDayLag(lastDate, latestDate) {
  if (!lastDate || !latestDate || lastDate >= latestDate) return 0;
  let cursor = lastDate;
  let days = 0;
  while (cursor < latestDate && days < 370) {
    cursor = nextTradingDay(cursor);
    days += 1;
  }
  return cursor <= latestDate ? days : 0;
}

function _gapText(chosen, candidates, dateStr) {
  // 延迟 require 避免 volumeEngine -> klineChain -> volumeEngine 加载环；文案仍只有原函数一份。
  const { _staleBarGapText } = require('./volumeEngine');
  const texts = [];
  const selectedText = _staleBarGapText(chosen.lastDate, dateStr);
  if (selectedText) texts.push(selectedText);
  for (const c of candidates) {
    if (c.source === chosen.source || !c.lastDate || c.lastDate >= chosen.lastDate) continue;
    const base = _staleBarGapText(c.lastDate, chosen.lastDate);
    const lag = _tradingDayLag(c.lastDate, chosen.lastDate);
    if (base) texts.push(`${base}（相对最新候选落后 ${lag} 个交易日）`);
  }
  return texts.length ? texts.join('；') : null;
}

function pickDailyBars(candidates, { count, now, chain = DAILY_CHAIN, minBars = 10 } = {}) {
  // count 的根数守卫留在各调用链；此处不新增第二套选源判据。
  void count;
  const list = Array.isArray(candidates)
    ? candidates
    : Object.entries(candidates || {}).map(([source, bars]) => ({ source, bars }));
  const ordered = list
    .map(c => ({ ...c, priority: _priorityOf(c && c.source, chain) }))
    .sort((a, b) => a.priority - b.priority);
  const dateStr = _dateString(now);
  const chosen = _chooseDailyBars(ordered, dateStr, minBars);
  if (!chosen) return null;
  const eligible = ordered
    .filter(c => c && Array.isArray(c.bars) && c.bars.length >= minBars)
    .map(c => ({ source: c.source, lastDate: c.bars[c.bars.length - 1].date }));
  const gap = _gapText(chosen, eligible, dateStr);
  return { ...chosen, gap, dataGaps: gap ? [gap] : [] };
}

module.exports = { DAILY_CHAIN, KLINE_CHAINS, _chooseDailyBars, pickDailyBars };
