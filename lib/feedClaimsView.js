// lib/feedClaimsView.js — 第 35 条 P-2 步 A：观点层「只读展示」视图
//
// 硬边界（24 号计划 §二 + 验收方 §七 边界 5）：
//   1. 只读展示：不参与 verdict / dir / score / weightsUsed 任何计算，不写事实库、不进 sections.conclusion。
//   2. 只取同五元组最新版（复用 externalClaims.latestClaims，MAX(version_seq)）。
//   3. 时效闸：claim_date 距 as-of 超过 5 个交易日丢弃；未来日期一律丢弃（防回填未来观点）。
//      周末/节假日的 claim_date 先折算到「最近的前一交易日」再判窗（U5，2026-12-09），
//      「今天」取北京时间自然日（U6），不用 UTC。
//   4. 边界 5（XSS）：claim_text 是外部 AI 自由文本，本模块同时返回
//       text       —— 原文（仅用于逐字比对 / textContent 渲染）
//       text_html  —— 已 HTML 转义（& < > " '），供只能拼 HTML 串的调用方使用
//      前端禁止对 text 做 markdown 解析或 innerHTML 直塞。
//   5. 一键停用：SA_CLAIMS_VIEW=off 时 getClaimsBlock 恒返回 null，attach 会主动删除字段（P2-6）。
const claims = require('./externalClaims');
const { localDate } = require('./localDate');

const DEFAULT_MAX = 5;
const FRESH_TRADING_DAYS = 5;
const MAX_LOOKBACK_ROWS = 50;

function viewOff() {
  return String(process.env.SA_CLAIMS_VIEW || '').trim().toLowerCase() === 'off';
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// 北京时间自然日（U6）：必须用本地日期工具，不能用 toISOString()（UTC 在 00:00–08:00 会差一天）
function today() {
  return localDate();
}

function loadCal() {
  try {
    const cal = require('./cnTradingCalendar');
    return (cal && typeof cal.previousTradingDay === 'function' && typeof cal.isTradingDay === 'function') ? cal : null;
  } catch (e) { return null; }
}

// U5：非交易日（周末/节假日）的 claim_date 折算到「最近的前一交易日」，再参与 5 交易日窗判定
function foldToTradingDay(dateStr, cal) {
  const d = String(dateStr || '').slice(0, 10);
  if (!cal || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  let cur = d;
  for (let i = 0; i < 30; i++) {
    if (cal.isTradingDay(cur)) return cur;
    const prev = cal.previousTradingDay(cur);
    if (!prev || prev >= cur) return d;   // 日历异常：不折算，交回原判定
    cur = prev;
  }
  return d;
}

// 返回 dateStr 距 asOf 的交易日数：0=同日，正数=过去，负数=未来（不可信），null=无法判定（按丢弃处理）
function tradingDaysBehind(dateStr, asOfStr) {
  const raw = String(dateStr || '').slice(0, 10);
  const a = String(asOfStr || today()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  if (raw > a) return -1;                 // 未来日期先判，不折算（否则周末回填会被折成"当日"）
  const cal = loadCal();
  const d = foldToTradingDay(raw, cal);   // 周末/节假日 → 前一交易日
  if (d > a) return -1;
  if (d === a) return 0;
  if (!cal) return null;
  let cur = a;
  for (let i = 1; i <= 60; i++) {
    cur = cal.previousTradingDay(cur);
    if (!cur || cur === a) break;
    if (cur === d) return i;
    if (cur < d) return null;
  }
  return null;
}

function evidenceCount(evidenceJson) {
  if (!evidenceJson) return 0;
  try {
    const v = typeof evidenceJson === 'string' ? JSON.parse(evidenceJson) : evidenceJson;
    if (Array.isArray(v)) return v.length;
    if (v && typeof v === 'object') return Object.keys(v).length;
  } catch (e) { /* 非 JSON 证据按 0 计 */ }
  return 0;
}

function getClaimsBlock(symbol, opts) {
  if (viewOff()) return null;
  const o = opts || {};
  const max = Number(o.max) > 0 ? Number(o.max) : DEFAULT_MAX;
  const asOf = String(o.asOf || today()).slice(0, 10);
  let rows = [];
  try {
    rows = claims.latestClaims(symbol == null ? '' : symbol, MAX_LOOKBACK_ROWS) || [];
  } catch (e) {
    console.error('[ClaimsView] latestClaims failed:', e.message);
    return null;
  }
  const items = [];
  const dropped = [];
  for (const r of rows) {
    const behind = tradingDaysBehind(r.claim_date, asOf);
    if (behind == null || behind < 0 || behind > FRESH_TRADING_DAYS) {
      dropped.push({ date: String(r.claim_date || '').slice(0, 10), reason: behind == null ? 'unparsed' : (behind < 0 ? 'future' : 'stale') });
      continue;
    }
    const text = String(r.claim_text || '');
    items.push({
      agent: String(r.agent_name || ''),
      model: String(r.model_name || ''),
      promptVersion: String(r.prompt_version || ''),
      date: String(r.claim_date || '').slice(0, 10),
      seq: Number(r.version_seq) || 1,
      type: String(r.claim_type || 'opinion'),
      text,
      text_html: escapeHtml(text),
      evidenceCount: evidenceCount(r.evidence_json),
      insertedAt: String(r.entry_time || ''),
    });
    if (items.length >= max) break;
  }
  if (!items.length) return null;
  return {
    items,
    meta: {
      symbol: String(symbol == null ? '' : symbol),
      asOf,
      count: items.length,
      freshnessTradingDays: FRESH_TRADING_DAYS,
      dropped,
      source: 'external_claims',
      readOnly: true,
      disclaimer: '外部 AI 观点原文，仅供参考，不构成判断依据',
    },
  };
}

// 旁挂：只写 result.sections.externalClaims（不碰 conclusion / verdict / 任何评分字段）
function attach(result, symbol, opts) {
  if (!result || typeof result !== 'object') return result;
  if (!result.sections || typeof result.sections !== 'object') return result;
  const block = getClaimsBlock(symbol == null || symbol === '' ? result.symbol : symbol, opts);
  if (block) result.sections.externalClaims = block;
  else delete result.sections.externalClaims;
  return result;
}

module.exports = {
  getClaimsBlock, attach, escapeHtml, tradingDaysBehind, foldToTradingDay, today,
  FRESH_TRADING_DAYS, DEFAULT_MAX, viewOff,
};
