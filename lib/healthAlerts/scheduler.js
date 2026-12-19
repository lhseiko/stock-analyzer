/**
 * [第104条] 运行健康汇聚层 · 定时巡检调度
 * ----------------------------------------------------------------------------
 * 启动后 START_DELAY_MS=15s 首跑（全量含慢道一次）；
 * 之后每 FAST_MS=5min 快道：channel（探针+事故档案）、arrival、request_anomaly、global_error；
 * 每 SLOW_MS=30min 慢道额外：source_health、cache_expiry、valuation_expiry（由 lastSlowRunAt 判断）。
 * 单进程串行；异常隔离；定时器 unref；启动失败只 console.error，不阻断监听。
 * 测试隔离：SA_DISABLE_HEALTH_ALERTS=1 或 opts.startDelayMs/fastMs/slowMs/healthDir/dirs/now 注入。
 */
'use strict';

const index = require('./index');

const FAST_MS = 5 * 60 * 1000;
const SLOW_MS = 30 * 60 * 1000;
const START_DELAY_MS = 15 * 1000;

let _startTimer = null;
let _interval = null;
let _started = false;
let _running = false;
let _cfg = null;
let _lastSlowRunAt = null;
let _lastError = null;
let _skippedTicks = 0;

function nowForCfg(cfg) {
  if (cfg && typeof cfg.now === 'function') {
    const n = Number(cfg.now());
    if (Number.isFinite(n)) return n;
  }
  if (cfg && Number.isFinite(Number(cfg.now))) return Number(cfg.now);
  return Date.now();
}

function logErr(msg, e) {
  try { console.error('[HealthAlerts] ' + msg + ':', (e && e.message) || e); }
  catch (e2) { console.error('[HealthAlerts] logErr fallback:', (e2 && e2.message) || e2); }
}

function runTick(first, forceSlow) {
  if (_running) {
    _skippedTicks++;
    return { ok: true, skipped: true, reason: 'RUN_IN_PROGRESS' };
  }
  _running = true;
  try {
    const cfg = _cfg || {};
    const now = nowForCfg(cfg);
    let includeSlow = !!(first || forceSlow);
    if (!includeSlow) {
      if (!_lastSlowRunAt) {
        includeSlow = true;
      } else {
        const lastMs = Date.parse(_lastSlowRunAt);
        includeSlow = !Number.isFinite(lastMs) || (now - lastMs >= (Number(cfg.slowMs) || SLOW_MS));
      }
    }
    const extra = Object.assign({}, cfg.extra || {});
    const res = index.runOnce(Object.assign(extra, {
      includeSlow,
      healthDir: cfg.healthDir,
      dirs: cfg.dirs,
      now,
    }));
    if (res && res.ok) {
      _lastError = null;
      if (res.state && res.state.lastSlowRunAt) _lastSlowRunAt = res.state.lastSlowRunAt;
      else if (includeSlow) _lastSlowRunAt = new Date(now).toISOString();
    } else if (res && res.skipped) {
      _skippedTicks++;
    } else {
      _lastError = (res && res.error) || 'RUN_FAILED';
      logErr('巡检轮次失败', _lastError);
    }
    return res;
  } catch (e) {
    _lastError = (e && e.message) || String(e);
    logErr('巡检轮次异常', e);
    return { ok: false, error: _lastError };
  } finally {
    _running = false;
  }
}

/**
 * 启动调度（幂等）。失败只 console.error 不抛出、不阻断监听。
 */
function start(opts) {
  const o = opts || {};
  if (process.env.SA_DISABLE_HEALTH_ALERTS === '1' && !o.force) {
    return { started: false, disabled: true };
  }
  if (_started) return { started: true, alreadyStarted: true };
  try {
    const fastMs = Number.isFinite(Number(o.fastMs)) ? Math.max(1, Number(o.fastMs)) : FAST_MS;
    const slowMs = Number.isFinite(Number(o.slowMs)) ? Math.max(1, Number(o.slowMs)) : SLOW_MS;
    const startDelayMs = Number.isFinite(Number(o.startDelayMs)) ? Math.max(0, Number(o.startDelayMs)) : START_DELAY_MS;
    _cfg = {
      fastMs,
      slowMs,
      startDelayMs,
      healthDir: o.healthDir,
      dirs: o.dirs,
      now: o.now,
      extra: o,
    };
    _lastSlowRunAt = o.lastSlowRunAt || null;
    _lastError = null;
    _skippedTicks = 0;
    _started = true;
    _startTimer = setTimeout(() => {
      _startTimer = null;
      try { runTick(true, true); } catch (e) { logErr('首跑异常', e); }
    }, startDelayMs);
    if (_startTimer && typeof _startTimer.unref === 'function') _startTimer.unref();
    _interval = setInterval(() => {
      try { runTick(false, false); } catch (e) { logErr('定时轮次异常', e); }
    }, fastMs);
    if (_interval && typeof _interval.unref === 'function') _interval.unref();
    return { started: true };
  } catch (e) {
    _started = false;
    logErr('调度启动失败（不阻断监听）', e);
    return { started: false, error: (e && e.message) || 'START_FAILED' };
  }
}

function stop() {
  if (_startTimer) { clearTimeout(_startTimer); _startTimer = null; }
  if (_interval) { clearInterval(_interval); _interval = null; }
  _started = false;
  _running = false;
  return true;
}

/** 供测试/脚本手动跑一轮（默认全量）；与定时器共享同一 index.runOnce 串行锁。 */
function runOnce(opts) {
  const res = index.runOnce(opts || {});
  if (res && res.ok && res.state && res.state.lastSlowRunAt) _lastSlowRunAt = res.state.lastSlowRunAt;
  return res;
}

function getState() {
  return {
    started: _started,
    running: _running,
    lastSlowRunAt: _lastSlowRunAt,
    lastError: _lastError,
    skippedTicks: _skippedTicks,
  };
}

function _resetForTests() {
  stop();
  _cfg = null;
  _lastSlowRunAt = null;
  _lastError = null;
  _skippedTicks = 0;
}

module.exports = {
  FAST_MS,
  SLOW_MS,
  START_DELAY_MS,
  start,
  stop,
  runOnce,
  getState,
  _runTickForTests: runTick,
  _resetForTests,
};