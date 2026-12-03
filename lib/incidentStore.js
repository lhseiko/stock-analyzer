'use strict';
/**
 * lib/incidentStore.js — 事故档案落盘（第 12 条 S4 · 20261203b）
 * ============================================================================
 * 文件：data/incidents/YYYYMMDD-<slug>.json
 * 字段：startedAt / recoveredAt / channels[] / events[] / affectedModules[] / usedFallbacks[] / drill
 *
 * 只在内存里维护「当前未闭合事故」一条；red 通道出现时 open，全部恢复绿时 close。
 * drill === true 的档案不计入真实事故统计。
 */
const fs = require('fs');
const path = require('path');
const { localCompact } = require('./localDate');

const DIR = path.join(__dirname, '..', 'data', 'incidents');
let _current = null; // { file, data }

function _slug(s) {
  return String(s || 'channel').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'channel';
}

function _write() {
  if (!_current) return;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(_current.file, JSON.stringify(_current.data, null, 2), 'utf8');
  } catch (e) {
    console.error('[IncidentStore] 落盘失败（不影响业务）:', e && e.message);
  }
}

function open(opts = {}) {
  if (_current) return _current.data; // 已有未闭合档案：不覆盖其 drill 标记
  const now = new Date();
  const slug = _slug(opts.reason || (opts.drill ? 'drill' : 'channel-red'));
  const file = path.join(DIR, `${localCompact(now)}-${slug}.json`);
  _current = {
    file,
    data: {
      startedAt: now.toISOString(),
      recoveredAt: null,
      channels: Array.isArray(opts.channels) ? opts.channels : [],
      events: [],
      affectedModules: [],
      usedFallbacks: [],
      drill: !!opts.drill,
    },
  };
  _write();
  return _current.data;
}

function append(event, moduleName) {
  if (!_current || !event) return _current && _current.data;
  _current.data.events.push(event);
  if (_current.data.events.length > 2000) _current.data.events.splice(0, _current.data.events.length - 2000);
  if (event.key && !_current.data.channels.includes(event.key)) _current.data.channels.push(event.key);
  if (moduleName && !_current.data.affectedModules.includes(moduleName)) _current.data.affectedModules.push(moduleName);
  const fbs = Array.isArray(event.fallbacks) ? event.fallbacks : [];
  for (const f of fbs) if (f && !_current.data.usedFallbacks.includes(f)) _current.data.usedFallbacks.push(f);
  _write();
  return _current.data;
}

function close(reason) {
  if (!_current) return null;
  _current.data.recoveredAt = new Date().toISOString();
  if (reason) _current.data.closeReason = String(reason);
  _write();
  const done = _current.data;
  _current = null;
  return done;
}

function isOpen() { return !!_current; }
function current() { return _current ? _current.data : null; }

function _resetForTests() { _current = null; }

module.exports = { DIR, open, append, close, isOpen, current, _resetForTests };
