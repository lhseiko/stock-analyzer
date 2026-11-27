/**
 * lib/ai/valuationAnchor.js —— 「本地财报最新报告期」锚点探测（带内存缓存）
 * ----------------------------------------------------------------
 * 为什么单独成模块：cache.js 被 earnings.js 反向依赖，若在 cache.js 里直接 require earnings 会形成循环。
 *
 * 使用场景：GET /api/ai/valuation/:symbol 的 factAnchor 门控。
 * 只在估值缓存较老（≥ ANCHOR_PROBE_MS，见 ai/cache.js）时由路由调用一次，
 * 结果按 symbol 缓存 6 小时；探测失败返回 null（不判定，宁可放行也不误杀）。
 */
const { buildLocalEarningsContext } = require('./earnings');

const MEMO_TTL_MS = 6 * 60 * 60 * 1000;
const memo = new Map(); // symbol -> { at:number, anchor:string|null }

async function getFactAnchor(symbol, opts) {
  const key = String(symbol || '').trim();
  if (!key) return null;
  const ttl = (opts && opts.ttlMs) || MEMO_TTL_MS;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.anchor;
  try {
    // pdfCharCap=0：只取结构化财务与报告期，不解析年报 PDF（省时）
    const r = await buildLocalEarningsContext(key, { pdfCharCap: 0 });
    const anchor = r && r.ok ? String(r.reportDate || '').slice(0, 10) : '';
    memo.set(key, { at: Date.now(), anchor: anchor || null });
    return anchor || null;
  } catch (e) {
    console.warn(`[估值锚点] ${key} 探测失败（本次不判财报期）: ${e.message}`);
    return hit ? hit.anchor : null;
  }
}

module.exports = { getFactAnchor, _memo: memo };
