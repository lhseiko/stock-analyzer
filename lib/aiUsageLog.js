'use strict';
/**
 * lib/aiUsageLog.js —— 第 07 条 S0 基线观测层（20261201）
 * ----------------------------------------------------------------
 * 把「LLM 真实模型调用」与「出站搜索/MCP 调用」写成结构化 JSONL，按日滚动、保留上限。
 * 用途：① 给「输入字符数降 ≥30% / 出站调用降 ≥30%」提供前后可比对的真实基线；
 *       ② S3 白名单缓存的 key 归一化与去重率分母（仅 ok=true）口径在这里固化。
 * 铁律：本模块任何写入失败一律 try/catch 吞掉，观测不得影响主流程。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOG_ROOT = path.join(__dirname, '..', 'logs');
const RETAIN_DAYS = 14;          // 仅保留最近 14 天，避免日志自身膨胀反向侵蚀瘦身成果
const PRUNE_INTERVAL_MS = 6 * 3600 * 1000;

// 归一化时剔除的「易变/追踪/鉴权」参数：这些不构成语义请求，去重时必须忽略。
// 语义参数（搜索词 query/q、页码 pn/page、代码 code/symbol/secid、市场 market 等）不预设白名单，
// 除黑名单外全部保留，避免后续漏记新语义字段。
const VOLATILE_PARAMS = new Set([
  '_', 't', 'ts', 'timestamp', 'time', '_t', '_ts', 'rnd', 'random', 'rn', 'nonce',
  'sign', 'signature', 'token', 'access_token', 'callback', '_callback', 'cb',
  'appkey', 'appid', 'secret', 'key', 'apikey', 'sessionid', 'session_id', 'sid',
  'traceid', 'trace_id', 'requestid', 'request_id', 'reqid', 'x-trace-id', 'ut',
  'spm', 'fbclid', 'gclid', 'msclkid', // [P2-3] 投放/追踪类
]);
// [P2-3] 前缀通配（utm_source/utm_medium/utm_campaign… 整族剔除）
const VOLATILE_PREFIXES = ['utm_', '_utm_'];

// [P2-3 / S3′ 步骤1] 例外表：这些「裸名」在特定端点上可能是语义参数（如 t=1 表示榜单类型）。
// 命中保留词优先于黑名单；按端点（protocol//host/pathname 或 host）登记，避免全局放宽导致
// 其他端点的真·时间戳/鉴权参数被保留、缓存键永不命中。
// 当前登记：volc 搜索端点保留 q（见 lib/searchCache.js 初始化处）；其余白名单端点无裸名语义参数。
const KEEP_PARAMS = new Map(); // endpointBase -> Set<lowercased param>

function registerKeepParams(endpointBase, names) {
  const base = String(endpointBase || '').trim();
  if (!base) return;
  KEEP_PARAMS.set(base, new Set((names || []).map((n) => String(n).toLowerCase())));
}

function _ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 忽略 */ }
}

function _dateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

function _append(file, obj) {
  try {
    _ensureDir(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
  } catch (e) { /* 写入失败吞掉，不影响业务 */ }
}

/**
 * URL 归一化（S3 去重 key 的口径来源，07 v3 L48 固化）：
 *   key = 端点 + 规范化参数；去时间戳/随机数/追踪参数，保留搜索词、页码等语义参数。
 * 返回规范化后的可比较字符串（urlHash 再对其取摘要）。
 */
function normalizeUrlForDedup(url) {
  if (!url) return '';
  let u;
  try { u = new URL(String(url), 'http://x'); } catch (e) { return String(url); }
  const keepSet = KEEP_PARAMS.get(u.protocol + '//' + u.host + u.pathname) || KEEP_PARAMS.get(u.host) || null;
  const pairs = [];
  for (const [k, v] of u.searchParams) {
    const key = String(k).toLowerCase();
    if (keepSet && keepSet.has(key)) { pairs.push([k, v]); continue; }
    if (VOLATILE_PARAMS.has(key) || VOLATILE_PREFIXES.some((p) => key.startsWith(p))) continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] + '=' + a[1]).localeCompare(b[0] + '=' + b[1]));
  const base = u.protocol + '//' + u.host + u.pathname;
  const qs = pairs.map(([k, v]) => k + '=' + v).join('&');
  return qs ? base + '?' + qs : base;
}

function urlHash(url) {
  try {
    return crypto.createHash('sha1').update(normalizeUrlForDedup(url), 'utf8').digest('hex').slice(0, 16);
  } catch (e) { return ''; }
}

// [P2-1] 按前缀分别节流：此前共享单变量会让 ai-usage 写入吃掉 outbound 的 6h 窗口，
// 导致 outbound-*.jsonl 永不清理。
const _lastPrune = {};
function _pruneOld(prefix) {
  try {
    const now = Date.now();
    if (_lastPrune[prefix] && now - _lastPrune[prefix] < PRUNE_INTERVAL_MS) return;
    _lastPrune[prefix] = now;
    const files = fs.readdirSync(LOG_ROOT)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'));
    if (files.length <= RETAIN_DAYS) return;
    files.sort();
    const remove = files.slice(0, files.length - RETAIN_DAYS);
    for (const f of remove) { try { fs.unlinkSync(path.join(LOG_ROOT, f)); } catch (e) { /* 忽略 */ } }
  } catch (e) { /* 忽略 */ }
}

/**
 * 记一次真实 LLM 上游调用（singleflight 合并等待、预算耗尽短路均不记——未实际发请求）。
 * @param {Object} p
 * @param {string} p.task  稳定任务枚举（earnings/stockReview/changeAnalysis/…）
 * @param {string} p.model 实际请求模型
 * @param {number} p.promptChars  messages 内文本字符总数
 * @param {number} p.inputChars   序列化请求体总字符数（含参数）
 * @param {number} p.outputChars  返回文本长度
 * @param {number} p.ms           本次调用耗时
 * @param {boolean} p.ok          是否成功
 */
function logAiUsage(p) {
  const file = path.join(LOG_ROOT, `ai-usage-${_dateStr()}.jsonl`);
  _append(file, {
    ts: Date.now(),
    task: (p && p.task) || 'unknown',
    model: (p && p.model) || '',
    promptChars: (p && p.promptChars) | 0,
    inputChars: (p && p.inputChars) | 0,
    outputChars: (p && p.outputChars) | 0,
    ms: (p && p.ms) | 0,
    ok: !!(p && p.ok),
  });
  _pruneOld('ai-usage-');
}

/**
 * 记一次出站搜索/MCP 调用。
 * @param {Object} p
 * @param {string} p.provider  来源标识（ali/baidu/volc/miaoxiang）
 * @param {string} p.endpoint  端点/厂商标识
 * @param {string} p.url       原始 URL（含语义参数，用于归一化取 hash）
 * @param {number} p.chars     返回文本长度（失败记 0）
 * @param {boolean} p.ok       是否成功（去重率分母仅 ok=true，S3 再算）
 */
function logOutbound(p) {
  const file = path.join(LOG_ROOT, `outbound-${_dateStr()}.jsonl`);
  _append(file, {
    ts: Date.now(),
    provider: (p && p.provider) || '',
    endpoint: (p && p.endpoint) || '',
    url_hash: urlHash(p && p.url),
    chars: (p && p.chars) | 0,
    ok: !!(p && p.ok),
  });
  _pruneOld('outbound-');
}

module.exports = { logAiUsage, logOutbound, normalizeUrlForDedup, urlHash, registerKeepParams };
