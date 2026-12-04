'use strict';
/**
 * lib/channelEvents.js — 通道事件总线（第 12 条 S4 · 20261203d）
 * ============================================================================
 * 模块级环形缓冲（默认最近 5000 条），**不依赖 als**：
 * 内部/定时调用没有 HTTP 上下文时，requestLogger.markDegraded 改写本总线，
 * 不再静默丢弃（这正是 15:32/15:36 大盘复盘降级无记录的根因）。
 *
 * 事件形状（最少含 type / at）：
 *   { type:'channel', key, level, previousLevel, ok, reason, lastMs, at }
 *   { type:'degraded', source, at }
 *   { type:'drill', purpose, at }
 */
const MAX_EVENTS = 5000;
const _buf = [];
let _seq = 0;

function push(event) {
  if (!event || !event.type) return null;
  const rec = { seq: ++_seq, at: event.at || new Date().toISOString(), ...event };
  _buf.push(rec);
  if (_buf.length > MAX_EVENTS) _buf.splice(0, _buf.length - MAX_EVENTS);
  return rec;
}

function list(filter = {}) {
  let out = _buf;
  if (filter.type) out = out.filter(e => e.type === filter.type);
  if (filter.key) out = out.filter(e => e.key === filter.key);
  const limit = Math.max(1, Math.min(Number(filter.limit) || 200, MAX_EVENTS));
  return out.slice(-limit);
}

function size() { return _buf.length; }

function _resetForTests() { _buf.length = 0; _seq = 0; }

module.exports = { push, list, size, MAX_EVENTS, _resetForTests };
