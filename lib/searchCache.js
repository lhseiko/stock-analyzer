'use strict';
/**
 * lib/searchCache.js —— 第 07 条 S3′ 白名单缓存（20261202）
 * ----------------------------------------------------------------
 * 只服务「搜索结果」这一路（volc）。公告列表沿用 cnscraperAdapter / cninfoAnnouncements
 * 既有入口缓存（TTL 改为 30 分钟），F10 纯静态沿用 f10Status 7 天磁盘缓存 ——
 * **禁止在通用 HTTP 封装层加缓存**，也禁止在 volcSearch.js 内部加缓存
 * （函数内 return 仍会走 finally 记一次出站，命中就失去意义）。
 *
 * 硬约束（13-任务卡 S3′ 步骤 3/4/5/6/7/8）：
 *   1. key = provider|model|maxResults|maxChars|endpoint|normalizedParams；
 *      model 在 volcSearch.js:93 请求体、limit 在 :101 tools，均不在 URL → 必须显式入 key。
 *   2. 命中短路在 lib/ai/llm.js 的 getUsageCount 与 bumpUsageCount 之间：
 *      命中不 bump 额度、不调 channel.run、不写 outbound，只写 logs/cache-*.jsonl。
 *   3. TTL：搜索 ≤15 分钟；命中时效词 → 5 分钟 + opts.forceSearch 强刷。
 *   4. 失败退避：进程内、半开（成功清零）、窗口 ≤5 分钟、不落盘。
 *   5. 未登记端点一律直通（mode !== 'volc' 返回 null）。
 */
const fs = require('fs');
const path = require('path');
const aiLog = require('./aiUsageLog');

const LOG_ROOT = path.join(__dirname, '..', 'logs');
const MAX_ENTRIES = 500;              // 进程内条目上限，防止长时间运行无界增长
const FAIL_OPEN_MS = 5 * 60 * 1000;   // 退避窗口 ≤5 分钟
const FAIL_THRESHOLD = 3;             // 同端点连续失败 ≥3 次才打开

// 时效词表（13-任务卡 S3′ 步骤 6 初版，逐字对齐）
const TIME_SENSITIVE_WORDS = [
  '今日', '今天', '最新', '刚刚', '刚', '今早', '本周',
  '涨停', '跌停', '异动', '公告', '财报', '突发', '盘中',
];

// ── 白名单端点登记表（唯一登记处；未登记一律直通）──
const SPECS = {
  volc_search: {
    id: 'volc_search',
    provider: 'volc',
    endpoint: '火山豆包搜索',
    ttlMs: 15 * 60 * 1000,
    tsTtlMs: 5 * 60 * 1000,
    keepParams: ['q'],
  },
};

// ── 进程内存储 ──
const _store = new Map();   // cacheKey -> { value, ts, ttlMs, endpoint }
const _backoff = new Map(); // endpoint -> { fails, openUntil, halfOpen }

function _dateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

function _appendCacheLog(obj) {
  try {
    const dir = LOG_ROOT;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `cache-${_dateStr()}.jsonl`), JSON.stringify(obj) + '\n', 'utf8');
  } catch (e) {
    // 非空 catch：观测失败只打调试日志，绝不影响业务
    if (process.env.DEBUG_SEARCH_CACHE) console.warn('[search-cache] 落盘失败：', e && e.message);
  }
}

/** 时效词判定：判定对象是规范化后的 query 字符串 */
function isTimeSensitive(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return false;
  return TIME_SENSITIVE_WORDS.some((w) => q.includes(w.toLowerCase()));
}

/** 缓存 key：provider|model|maxResults|maxChars|endpoint|normalizedParams */
function buildKey({ provider, model, maxResults, maxChars, endpoint, params }) {
  const norm = Object.keys(params || {})
    .sort()
    .map((k) => k + '=' + String(params[k] == null ? '' : params[k]).trim())
    .join('&');
  return [provider || '', model || '', maxResults == null ? '' : maxResults,
    maxChars == null ? '' : maxChars, endpoint || '', norm].join('|');
}

/**
 * 取某搜索通道的缓存规格；未登记（mcp/baidu 等）返回 null → 直通。
 * @param {string} mode searchMode（volc/mcp/baidu）
 * @param {{model?:string, maxResults?:number, maxChars?:number, query?:string}} opts
 */
function specForSearch(mode, opts) {
  if (mode !== 'volc') return null;
  const s = SPECS.volc_search;
  const o = opts || {};
  return {
    id: s.id,
    provider: s.provider,
    endpoint: s.endpoint,
    ttlMs: s.ttlMs,
    tsTtlMs: s.tsTtlMs,
    key: buildKey({
      provider: s.provider,
      model: o.model,
      maxResults: o.maxResults,
      maxChars: o.maxChars,
      endpoint: s.endpoint,
      params: { q: o.query },
    }),
    timeSensitive: isTimeSensitive(o.query),
  };
}

/**
 * 读取缓存。
 * @param {Object} spec specForSearch 的返回值
 * @returns {{value:*, ts:number, ageMs:number}|null}
 */
function lookup(spec) {
  if (!spec || !spec.key) return null;
  const hit = _store.get(spec.key);
  if (!hit) return null;
  const age = Date.now() - hit.ts;
  const ttl = spec.timeSensitive ? spec.tsTtlMs : hit.ttlMs;
  if (age >= ttl) { _store.delete(spec.key); return null; }
  return { value: hit.value, ts: hit.ts, ageMs: age };
}

/** 写入缓存（深拷贝一份，避免调用方就地排序/裁剪污染缓存值） */
function store(spec, value) {
  if (!spec || !spec.key || value == null) return;
  try {
    if (_store.size >= MAX_ENTRIES) {
      // 简单淘汰：删最早插入的 1/10，避免无界增长
      const drop = Math.max(1, Math.floor(MAX_ENTRIES / 10));
      let i = 0;
      for (const k of _store.keys()) { _store.delete(k); if (++i >= drop) break; }
    }
    const ttl = spec.timeSensitive ? spec.tsTtlMs : spec.ttlMs;
    _store.set(spec.key, {
      value: typeof value === 'string' ? value : JSON.parse(JSON.stringify(value)),
      ts: Date.now(),
      ttlMs: ttl,
      endpoint: spec.endpoint,
    });
  } catch (e) {
    // 非空 catch：序列化失败只打调试日志，本次不缓存
    if (process.env.DEBUG_SEARCH_CACHE) console.warn('[search-cache] 序列化失败，本次不缓存：', e && e.message);
  }
}

/** 命中日志：logs/cache-YYYYMMDD.jsonl（不进 outbound 统计、不扣额度） */
function logHit(endpoint, key, ageMs) {
  _appendCacheLog({ ts: Date.now(), endpoint: endpoint || '', key: key || '', hit: true, ms: Number(ageMs) || 0 });
  return null;
}

// ── 失败退避（进程内、半开、窗口 ≤5 分钟、不落盘）──
function isBackoffOpen(endpoint) {
  const st = _backoff.get(endpoint);
  if (!st) return false;
  const now = Date.now();
  if (st.openUntil && now < st.openUntil) return true;      // 窗口内：直通（不读缓存）
  if (st.openUntil && now >= st.openUntil) {
    if (st.halfOpen) { st.halfOpen = false; return false; }  // 半开：放行一次试探
    return false;
  }
  return false;
}

function noteFailure(endpoint) {
  const st = _backoff.get(endpoint) || { fails: 0, openUntil: 0, halfOpen: false };
  st.fails += 1;
  if (st.fails >= FAIL_THRESHOLD) {
    st.openUntil = Date.now() + FAIL_OPEN_MS;
    st.halfOpen = true;
  }
  _backoff.set(endpoint, st);
}

function noteSuccess(endpoint) {
  _backoff.delete(endpoint); // 成功即清零
}

/** 仅供单测：清空进程内状态 */
function _reset() {
  _store.clear();
  _backoff.clear();
}

// 把 volc 搜索端点的语义参数登记到出站归一化例外表（q 保留，裸 t/key 见判定表）
try {
  if (typeof aiLog.registerKeepParams === 'function') {
    aiLog.registerKeepParams('https://ark.cn-beijing.volces.com/api/v3/responses', ['q']);
  }
} catch (e) {
  // 非空 catch：登记失败只打调试日志，缓存照常可用
  if (process.env.DEBUG_SEARCH_CACHE) console.warn('[search-cache] KEEP_PARAMS 登记失败：', e && e.message);
}

module.exports = {
  isTimeSensitive,
  specForSearch,
  lookup,
  store,
  logHit,
  isBackoffOpen,
  noteFailure,
  noteSuccess,
  _reset,
};
