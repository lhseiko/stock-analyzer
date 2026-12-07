'use strict';
/**
 * lib/channelGateway.js — 多通道绕行网关（第 12 条 S3 · 20261203d）
 * ============================================================================
 * 只服务三类用途：kline / intraday / capitalflow。**报价不在网关内**
 * （lib/quoteHub.js 是唯一权威出口，再开一个就是「同一指标两个值」）。
 *
 * 五条红线（任务卡 S3）：
 *   1. 报价不进网关；
 *   2. 日K 只保留一套链：本模块委托 stockData.getDailyBarsWithTurnover，
 *      不删原链、不上收；
 *   3. 超时单主：剩余预算以 { deadline } 下传 stockData（内层每主机 min(8s, 剩余预算)），
 *      外层判定只在本模块；
 *   4. 埋点单 owner：只有真正跨源切换才 markDegraded，名字收敛既有四键
 *      tencent / eastmoney / sina / yahoo；
 *   5. 覆写顺序：本模块只返回 { data, usedChannel, fallbacks } 原始结果，
 *      当日终值覆写仍由 capitalFlow 在网关返回之后执行；缓存键含 usedChannel。
 *
 * 缓存：仅内存（不落盘、不写业务缓存），TTL 60s，按 usedChannel 分桶；
 *   key = `${purpose}|symbol=<sym>|params=<paramsKey>|channel=<usedChannel>`。
 */
const { getDailyBarsWithTurnover, getHistoryPeriod, fetchThsHistory, fetchEastmoneyHistoryMultiHost, fetchSinaKline60m, detectMarket } = require('./stockData');
const { markDegraded, noteSource } = require('./requestLogger');
const channelDrill = require('./channelDrill'); // [S4] 请求级断源演练（文件开关按请求读取）
const channelEvents = require('./channelEvents');

const PURPOSES = Object.freeze(['kline', 'intraday', 'capitalflow']); // 报价 quote 明确不在枚举内
const DEFAULT_BUDGET_MS = 18000;
const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX_KEYS = 2000;

const _cache = new Map(); // baseKey → Map(usedChannel → { at, value })

function cacheKey(purpose, symbol, paramsKey, usedChannel) {
  return `${purpose}|symbol=${symbol}|params=${paramsKey}|channel=${usedChannel}`;
}

function _inferChannel(bars) {
  const src = String((bars && bars.meta && bars.meta.source) || '');
  if (src.includes('东财')) return 'eastmoney';
  if (src.includes('同花顺')) return 'ths';
  if (src.includes('腾讯')) return 'tencent';
  if (src.includes('新浪')) return 'sina';
  return 'none';
}

function _readCache(baseKey) {
  const bucket = _cache.get(baseKey);
  if (!bucket) return null;
  for (const ch of ['eastmoney', 'ths', 'tencent', 'sina', 'yahoo']) {
    const e = bucket.get(ch);
    if (e && Date.now() - e.at < CACHE_TTL_MS) return e.value;
  }
  return null;
}

function _writeCache(baseKey, value) {
  if (!value || !value.usedChannel || value.usedChannel === 'none') return;
  let bucket = _cache.get(baseKey);
  if (!bucket) { bucket = new Map(); _cache.set(baseKey, bucket); }
  bucket.set(value.usedChannel, { at: Date.now(), value });
  if (_cache.size > CACHE_MAX_KEYS) {
    const first = _cache.keys().next().value;
    _cache.delete(first);
  }
}

function _timer(ms) {
  return new Promise((_, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('gateway timeout'), { code: 'GW_TIMEOUT' })), Math.max(500, ms));
    if (typeof t.unref === 'function') t.unref();
  });
}

async function _withBudget(fn, budgetMs) {
  const budget = Math.max(1000, Number(budgetMs) || DEFAULT_BUDGET_MS);
  return Promise.race([fn(), _timer(budget)]);
}

/**
 * kline：日K + 成交额 + 换手率（委托 stockData 的唯一链）。
 * @returns {{data:Array, usedChannel:string, fallbacks:string[], purpose:string}}
 */
async function getKline(symbol, count, opts = {}) {
  const purpose = opts.purpose === 'capitalflow' ? 'capitalflow' : 'kline';
  const paramsKey = `count=${count}`;
  const baseKey = `${purpose}|symbol=${symbol}|params=${paramsKey}`;
  const drill = opts.drill === true || channelDrill.isDrill(); // [S4] 真实链路演练：走备源且禁写缓存
  if (!drill && opts.useCache !== false) {
    const hit = _readCache(baseKey);
    if (hit) return hit;
  }
  const budgetMs = Math.max(1000, Number(opts.budgetMs) || DEFAULT_BUDGET_MS);
  const deadline = Date.now() + budgetMs;
  let data = [];
  if (drill) {
    // 备源 = 同花顺（noCache：不读不写 data/cache/ths-daily，满足演练不产生缓存文件）
    try {
      data = await _withBudget(() => fetchThsHistory(symbol, Math.max(count, 140), { noCache: true }), budgetMs);
      if (Array.isArray(data)) {
        data = data.map(b => ({
          date: b.date, open: b.open, close: b.close, high: b.high, low: b.low,
          volume: b.volume || 0, amount: b.amount || 0, turnover: b.turnover || 0,
        }));
        data.meta = { source: '同花顺日K(ths last.js)', volumeUnit: '股' };
      }
    } catch (e) {
      console.warn('[ChannelGateway] drill kline failed:', e && e.message);
      data = [];
    }
  } else {
    try {
      data = await _withBudget(() => getDailyBarsWithTurnover(symbol, count, { deadline }), budgetMs);
    } catch (e) {
      console.warn('[ChannelGateway] kline failed:', e && e.message);
      data = [];
    }
  }
  const usedChannel = _inferChannel(data);
  const triedSources = Array.isArray(data && data.meta && data.meta.triedSources)
    ? data.meta.triedSources
    : (usedChannel === 'none' ? [] : [usedChannel]);
  const fallbacks = triedSources.filter(source => source !== usedChannel);
  // 主链首位已是同花顺；只有实际落到东财才记东财降级。
  if (usedChannel === 'eastmoney') markDegraded('eastmoney');
  if (usedChannel !== 'none') noteSource(usedChannel); // 1-1：实际命中通道进 RunRecord.sources
  const result = { data: Array.isArray(data) ? data : [], usedChannel, fallbacks, purpose, drill };
  if (drill) {
    channelEvents.push({ type: 'drill', purpose, symbol, usedChannel, at: new Date().toISOString() });
  } else {
    _writeCache(baseKey, result); // drill 请求禁写业务缓存
  }
  return result;
}

/**
 * capitalflow：换手率序列（字段与 stockData.getEastmoneyTurnover 完全一致：
 * {date, turnover, close}，仅 turnover>0 且 close 为数字）。
 * 返回原始结果，当日终值覆写由 capitalFlow 在拿到本结果之后执行。
 */
async function getTurnoverSeries(symbol, count, opts = {}) {
  const r = await getKline(symbol, Math.max(count, 60), { ...opts, purpose: 'capitalflow' });
  const bars = r.data;
  const series = (Array.isArray(bars) && bars.length >= 6)
    ? bars
      .map(h => ({ date: h.date, turnover: (typeof h.turnover === 'number' ? h.turnover : 0), close: h.close }))
      .filter(h => h.turnover > 0 && typeof h.close === 'number')
    : [];
  return { data: series, usedChannel: r.usedChannel, fallbacks: r.fallbacks, purpose: 'capitalflow' };
}

/**
 * intraday：60 分钟 K 线（正常走 stockData.getHistoryPeriod('60m')，链为「腾讯 → 新浪」）。
 *
 * [R1-2 20261205d] drill 备源由「东财多主机」改为新浪，裁决理由：
 *   东财 push2/push2his 已被路径级封锁（`/api/qt/stock/kline/get` 全 ECONNRESET），
 *   drill 直打它等于演练一个**不存在的备源** —— 永远拿到空数组，只在 channelEvents 里
 *   留一条「drill 失败」的噪声，既不能证明降级链可用，又会误导排障。
 *   现链第二级就是新浪，drill 跳过腾讯直取新浪，才是对「主源挂掉后能否接管」的真实演练。
 *   内层 getHistoryPeriod 按真实切换记录失败源，本模块不重复记。
 */
async function getIntraday(symbol, count, opts = {}) {
  const budgetMs = Math.max(1000, Number(opts.budgetMs) || DEFAULT_BUDGET_MS);
  const drill = opts.drill === true || channelDrill.isDrill();
  let data = [];
  try {
    if (drill) {
      const info = detectMarket(symbol);
      const code = (info && info.tencentCode) || symbol;
      const bars = await _withBudget(() => fetchSinaKline60m(code, count), budgetMs);
      data = Array.isArray(bars) ? bars : [];
      // 新浪 60m 出口本身返回纯数组（不挂 meta），此处按链口径补挂，供 _inferChannel 识别来源
      if (Array.isArray(data)) {
        data.meta = {
          source: '新浪60m(quotes_service)',
          triedSources: ['tencent', 'sina'],
          volumeUnit: '手',
          drill: true,
        };
      }
    } else {
      data = await _withBudget(() => getHistoryPeriod(symbol, '60m', count), budgetMs);
    }
  } catch (e) {
    console.warn('[ChannelGateway] intraday failed:', e && e.message);
    data = [];
  }
  const usedChannel = _inferChannel(data);
  const triedSources = Array.isArray(data && data.meta && data.meta.triedSources)
    ? data.meta.triedSources
    : (usedChannel === 'none' ? [] : [usedChannel]);
  const fallbacks = triedSources.filter(source => source !== usedChannel);
  if (usedChannel !== 'none') noteSource(usedChannel); // 1-1：实际命中通道进 RunRecord.sources
  if (drill) channelEvents.push({ type: 'drill', purpose: 'intraday', symbol, usedChannel, at: new Date().toISOString() });
  return { data: Array.isArray(data) ? data : [], usedChannel, fallbacks, purpose: 'intraday', drill };
}

function _resetForTests() { _cache.clear(); }

module.exports = {
  PURPOSES, DEFAULT_BUDGET_MS, CACHE_TTL_MS,
  cacheKey, getKline, getTurnoverSeries, getIntraday, _resetForTests,
};
