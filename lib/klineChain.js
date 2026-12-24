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
    // 20261221 修正：落后的是备选源，不能复用「量能结论基于旧日期」的口径（已选源才是结论依据），
    // 否则选源已取到最新 bar 时仍会误报“结论基于旧 bar”。
    const lag = _tradingDayLag(c.lastDate, chosen.lastDate);
    texts.push(`备选日K源(${c.source})最新为 ${c.lastDate}，相对已选源(${chosen.source}, ${chosen.lastDate})落后 ${lag} 个交易日，未采用该备选源旧 bar`);
  }
  return texts.length ? texts.join('；') : null;
}

// [第39条 20261209b] 本地日K候选（只给 volume 链的 localFirst 开关用）。
// 不在 DAILY_CHAIN 登记：五条链的源顺序是拍板结果，本地表只是「同一批数据换个更全的载体」，
// 不能作为第六个源参与排序。它自带 priority=-1，选源判据仍是「末根最新者胜」。
const LOCAL_SOURCE = 'local-daily-bars';
const LOCAL_MAX_LAG_DAYS = 3; // 本地末根落后远端超过 3 个交易日 → 本地表视为失效，交回远端链

function _localCandidate(symbol, remoteList) {
  let daily;
  try {
    daily = require('./dailyBars');
  } catch (_) {
    return null;
  }
  let local = [];
  try {
    local = daily.readBars(symbol, 320) || [];
  } catch (_) {
    return null;
  }
  if (local.length < 10) return null;
  const localLast = local[local.length - 1].date;
  const remotes = (remoteList || [])
    .filter(c => c && Array.isArray(c.bars) && c.bars.length)
    .map(c => ({ source: c.source, last: c.bars[c.bars.length - 1].date }));
  remotes.sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
  const remoteBest = remotes[0] || null;
  if (remoteBest && localLast && _tradingDayLag(localLast, remoteBest.last) > LOCAL_MAX_LAG_DAYS) {
    // 本地表太久没增量（同花顺连挂）→ 不硬上，如实回退远端链
    return null;
  }
  const merged = local.slice();
  let appended = 0;
  if (remoteBest) {
    const cand = (remoteList || []).find(c => c && c.source === remoteBest.source);
    const extra = (cand && Array.isArray(cand.bars) ? cand.bars : []).filter(b => b && b.date > localLast).slice(-3);
    const { barVolumeUnit } = require('./volUnit');
    const toShares = barVolumeUnit(remoteBest.source) === 'share' ? 1 : 100;
    for (const b of extra) {
      merged.push({
        ...b,
        volume: (typeof b.volume === 'number' ? b.volume : 0) * toShares,
        amount: typeof b.amount === 'number' ? b.amount : 0,
        turnover: typeof b.turnover === 'number' ? b.turnover : 0,
        volumeUnit: '股',
      });
      appended += 1;
    }
    // [第119条] 回填不再只在「追加了远端新 bar」时触发：本地表已有当日 tencent 行（amount/turnover=0）
    // 或历史上存在零值行时，也要用同花顺权威段补缺，否则 250 日样本会被零值行挤掉。
    // 补缺沿用同花顺历史段同一套 fail-closed 规则并打标（流通盘跨期离散 >3% 不回填换手率）。
    try {
      const { _backfillThsFields } = require('./stockData');
      const authority = local.filter(b => b && b.turnover > 0 && b.volume > 0);
      if (authority.length >= 20) _backfillThsFields(merged, authority);
    } catch (_) { /* 回填失败不阻断，字段保持 0，引擎自会如实报缺口 */ }
  }
  return {
    source: LOCAL_SOURCE,
    bars: merged,
    priority: -1,
    localLastDate: localLast,
    appendedBars: appended,
  };
}

function pickDailyBars(candidates, { count, now, chain = DAILY_CHAIN, minBars = 10, symbol, localFirst = false } = {}) {
  // count 的根数守卫留在各调用链；此处不新增第二套选源判据。
  void count;
  const list = Array.isArray(candidates)
    ? candidates
    : Object.entries(candidates || {}).map(([source, bars]) => ({ source, bars }));
  // [第39条 20261209b] 本地优先开关（只给 volume 链用；history/deep 仍走远端登记链）。
  // 只改这一个入口：本地表有货 → 作为 -1 优先级候选并入，选源判据（末根最新者胜）原样不动。
  const local = (localFirst && symbol) ? _localCandidate(symbol, list) : null;
  if (local) list.unshift(local);
  const ordered = list
    .map(c => ({
      ...c,
      // 本地候选自带 priority=-1（不在 DAILY_CHAIN 里登记，避免污染五条链的源顺序）
      priority: (c.priority === undefined || c.priority === null) ? _priorityOf(c && c.source, chain) : c.priority,
    }))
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

module.exports = { DAILY_CHAIN, KLINE_CHAINS, LOCAL_SOURCE, _chooseDailyBars, pickDailyBars, _localCandidate };
