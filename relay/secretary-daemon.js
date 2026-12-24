'use strict';
/**
 * 第 122 条 Phase 1e · 调度器常驻值班器
 * - 工作台托管（server.js ensureDaemon/watchdog），10 秒一拍，单实例锁（PID+启动时间）
 * - 事件门控调 relay/entry.js + 低频拉取式失联 reconcile；游标 daemon-state.json
 * - 不修改操作系统，不写任务台账/audit（只读扫描），日志独立 daemon.log
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const st = require('./ai-state');
const sc = require('./scanner');
const audit = require('./audit');
const status = require('./status');
const entryMod = require('./entry');

const STATE_SCHEMA = 'r122-daemon-state-v1';
const HOST_STATUS_SCHEMA = 'r122-daemon-host-v1';
const DEFAULT_DAEMON_CFG = {
  enabled: true,
  intervalMs: 10000,
  idleIntervalMs: 30000,
  daemonHeartbeatMissMs: 30000,
  reconcileIntervalMs: 30000,
  backoffBaseMs: 30000,
  backoffMaxMs: 600000,
  failureThreshold: 5,
  cursorFailThreshold: 3,
  maxRecoverFailures: 3,
  ensureTimeoutMs: 5000,
  entryTimeoutMs: 120000,
  lockStaleMs: 60000
};
const RUNNING_ITEMS = new Set();
let DAEMON_STOP = false;

function schedulerDir(root) { return path.join(root, 'dialogue', '.scheduler'); }
function daemonPaths(root) {
  const d = schedulerDir(root);
  return {
    dir: d, lock: path.join(d, 'daemon.lock'), heartbeat: path.join(d, 'daemon-heartbeat.json'),
    state: path.join(d, 'daemon-state.json'), log: path.join(d, 'daemon.log'), hostStatus: path.join(d, 'daemon-host-status.json'),
    degraded: path.join(d, 'daemon-degraded.json')
  };
}
function iso(ms) { return new Date(ms).toISOString(); }
function sha256(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function norm(s) { return String(s === undefined || s === null ? '' : s).replace(/\r\n/g, '\n').replace(/\r/g, '\n'); }
function exists(p) { try { fs.accessSync(p); return true; } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function nowMs(o) { if (o && o.now !== undefined) { const n = typeof o.now === 'number' ? o.now : Date.parse(String(o.now)); if (Number.isFinite(n)) return n; } return Date.now(); }
function logDaemon(root, level, event, data) {
  try {
    const p = daemonPaths(root);
    ensureDir(p.dir);
    const rec = Object.assign({ ts: new Date().toISOString(), level: level || 'info', event: event || 'info' }, data || {});
    fs.appendFileSync(p.log, JSON.stringify(rec) + '\n', 'utf8');
  } catch (_) {}
  // 第127条：仅真实项目根（或显式测试接缝）登记 error 事件与看门狗发现 daemon 死亡；失败不影响日志/业务
  try {
    const ev = String(event || '');
    if (level === 'error' || ev === 'host_watchdog_detected_daemon_dead') {
      const L = require('../lib/runtimeBugLedger');
      if (L.hookEnabled(root)) {
        const isWd = ev.startsWith('host_watchdog');
        const d = data && typeof data === 'object' ? data : {};
        const errText = d.error !== undefined ? String(d.error) : (d.message !== undefined ? String(d.message) : JSON.stringify(d));
        L.recordBug({
          source: isWd ? 'host_watchdog' : 'secretary_daemon',
          component: isWd ? 'host_watchdog' : 'daemon',
          event: ev || 'daemon_error', severity: 'high',
          title: (isWd ? '看门狗:' : '秘书守护:') + (ev || 'error'),
          error_text: errText
        }, { auto: true });
      }
    }
  } catch (_) {}
}
function loadDaemonConfig(root) {
  let raw = {};
  try {
    const f = path.join(root, 'relay', 'secretary.config.json');
    const fallback = path.join(__dirname, 'secretary.config.json');
    const src = exists(f) ? f : fallback;
    raw = exists(src) ? JSON.parse(fs.readFileSync(src, 'utf8')) : {};
  } catch (_) { raw = {}; }
  const d = Object.assign({}, DEFAULT_DAEMON_CFG, (raw && raw.daemon) || {});
  // 统一数值合理化：默认 heartbeat miss = 3 × intervalMs（10s → 30s），绝不使用 T3 60 分钟
  d.intervalMs = Number(d.intervalMs) > 0 ? Number(d.intervalMs) : DEFAULT_DAEMON_CFG.intervalMs;
  d.idleIntervalMs = Number(d.idleIntervalMs) > 0 ? Number(d.idleIntervalMs) : DEFAULT_DAEMON_CFG.idleIntervalMs;
  if (!Number.isFinite(Number(d.daemonHeartbeatMissMs)) || Number(d.daemonHeartbeatMissMs) <= 0) d.daemonHeartbeatMissMs = Math.min(30000, 3 * d.intervalMs);
  else d.daemonHeartbeatMissMs = Number(d.daemonHeartbeatMissMs);
  d.daemonHeartbeatMissMs = Math.max(1000, d.daemonHeartbeatMissMs);
  d.reconcileIntervalMs = Number(d.reconcileIntervalMs) > 0 ? Number(d.reconcileIntervalMs) : DEFAULT_DAEMON_CFG.reconcileIntervalMs;
  d.backoffBaseMs = Number(d.backoffBaseMs) > 0 ? Number(d.backoffBaseMs) : DEFAULT_DAEMON_CFG.backoffBaseMs;
  d.backoffMaxMs = Number(d.backoffMaxMs) > 0 ? Number(d.backoffMaxMs) : DEFAULT_DAEMON_CFG.backoffMaxMs;
  d.failureThreshold = Number(d.failureThreshold) > 0 ? Number(d.failureThreshold) : DEFAULT_DAEMON_CFG.failureThreshold;
  d.cursorFailThreshold = Number(d.cursorFailThreshold) > 0 ? Number(d.cursorFailThreshold) : DEFAULT_DAEMON_CFG.cursorFailThreshold;
  d.maxRecoverFailures = Number(d.maxRecoverFailures) > 0 ? Number(d.maxRecoverFailures) : DEFAULT_DAEMON_CFG.maxRecoverFailures;
  d.ensureTimeoutMs = Number(d.ensureTimeoutMs) > 0 ? Number(d.ensureTimeoutMs) : DEFAULT_DAEMON_CFG.ensureTimeoutMs;
  d.entryTimeoutMs = Number(d.entryTimeoutMs) > 0 ? Number(d.entryTimeoutMs) : DEFAULT_DAEMON_CFG.entryTimeoutMs;
  d.lockStaleMs = Number(d.lockStaleMs) > 0 ? Number(d.lockStaleMs) : DEFAULT_DAEMON_CFG.lockStaleMs;
  return d;
}
function writeAtomic(file, data) { ensureDir(path.dirname(file)); const tmp = file + '.' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.tmp'; fs.writeFileSync(tmp, data, 'utf8'); fs.renameSync(tmp, file); }
function safeReadJson(file) { try { return exists(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch (e) { return { __error: e.message }; } }

// ---------------- 第133条 R4：游标写失败降级状态跨 tick 保持 ----------------
const DEGRADED_MEMORY = new Map();
let LAST_STAMP_MS = 0;
function nextStampMs() { const n = Date.now(); LAST_STAMP_MS = Math.max(n, LAST_STAMP_MS + 1); return LAST_STAMP_MS; }
function degradedRootKey(root) { return path.resolve(root); }
function degradedAlertFilter(alerts) {
  const drop = new Set(['游标写入失败 / 值班降级', '停派发告警', '停派发告警：游标写入连续失败超过阈值']);
  return (Array.isArray(alerts) ? alerts : []).filter((a) => !drop.has(String(a)));
}
function mergeDegradedPayload(prev, next) {
  const out = Object.assign({}, prev || {}, next || {});
  out.cursor_write_failed = !!(prev && prev.cursor_write_failed) || !!(next && next.cursor_write_failed);
  out.cursor_fail_count = Math.max(Number(prev && prev.cursor_fail_count) || 0, Number(next && next.cursor_fail_count) || 0);
  out.paused_global = !!(prev && prev.paused_global) || !!(next && next.paused_global);
  out.alerts = Array.from(new Set([].concat((prev && prev.alerts) || [], (next && next.alerts) || []).map(String)));
  out.updated_at_ms = Math.max(Number(prev && prev.updated_at_ms) || 0, Number(next && next.updated_at_ms) || 0);
  out.updated_at = iso(out.updated_at_ms || Date.now());
  return out;
}
function recordDegradedState(root, state, o) {
  const opts = o || {};
  const p = daemonPaths(root);
  const key = degradedRootKey(root);
  const stamp = nextStampMs();
  const base = {
    schema: 'r133-daemon-degraded-v1',
    cursor_write_failed: !!state.cursor_write_failed,
    cursor_fail_count: Number(state.cursor_fail_count) || 0,
    paused_global: !!state.paused_global,
    alerts: Array.isArray(state.alerts) ? state.alerts.slice() : [],
    updated_at: iso(stamp), updated_at_ms: stamp, clean: false
  };
  const prev = DEGRADED_MEMORY.get(key);
  const payload = mergeDegradedPayload(prev && !prev.clean ? prev : null, base);
  payload.updated_at_ms = stamp; payload.updated_at = iso(stamp); payload.clean = false;
  try {
    ensureDir(p.dir);
    if (typeof opts.writeDegraded === 'function') opts.writeDegraded(p.degraded, payload);
    else writeAtomic(p.degraded, JSON.stringify(payload, null, 2));
    DEGRADED_MEMORY.set(key, Object.assign({}, payload));
    return { ok: true, via: 'sidecar', payload };
  } catch (e) {
    DEGRADED_MEMORY.set(key, Object.assign({}, payload));
    logDaemon(root, 'warn', 'degraded_sidecar_write_failed', { error: e && e.message || String(e) });
    return { ok: false, via: 'memory', error: e && e.message || String(e), payload };
  }
}
function mergeDegraded(root, state) {
  if (!state || typeof state !== 'object') return state;
  const key = degradedRootKey(root);
  const sideRaw = safeReadJson(daemonPaths(root).degraded);
  const side = sideRaw && !sideRaw.__error && typeof sideRaw === 'object' ? sideRaw : null;
  const mem = DEGRADED_MEMORY.get(key) || null;
  const cleared = Number(state.degraded_cleared_at_ms) || 0;
  let applySide = false;
  if (side && side.clean !== true) {
    const stt = Number(side.updated_at_ms) || 0;
    if (!(cleared && stt <= cleared)) applySide = true;
  }
  let applyMem = false;
  if (mem && mem.clean !== true) {
    const mtt = Number(mem.updated_at_ms) || 0;
    if (!(cleared && mtt <= cleared)) applyMem = true;
  }
  if (!applySide && !applyMem) return state;
  const out = Object.assign({}, state);
  const sources = [];
  if (applySide) sources.push(side);
  if (applyMem) sources.push(mem);
  out.cursor_write_failed = !!out.cursor_write_failed;
  out.cursor_fail_count = Number(out.cursor_fail_count) || 0;
  out.paused_global = !!out.paused_global;
  out.alerts = Array.isArray(out.alerts) ? out.alerts.slice() : [];
  for (const s of sources) {
    out.cursor_write_failed = out.cursor_write_failed || !!s.cursor_write_failed;
    out.cursor_fail_count = Math.max(out.cursor_fail_count, Number(s.cursor_fail_count) || 0);
    out.paused_global = out.paused_global || !!s.paused_global;
    for (const a of (Array.isArray(s.alerts) ? s.alerts : [])) if (!out.alerts.includes(a)) out.alerts.push(a);
  }
  return out;
}
function cleanupDegraded(root, cleanStamp, o, reason) {
  const opts = o || {};
  const p = daemonPaths(root);
  const key = degradedRootKey(root);
  const cleanPayload = {
    schema: 'r133-daemon-degraded-v1', cursor_write_failed: false, cursor_fail_count: 0,
    paused_global: false, alerts: [], updated_at: iso(cleanStamp), updated_at_ms: cleanStamp, clean: true
  };
  let removed = false; let rewritten = false; const errs = [];
  if (!exists(p.degraded)) removed = true;
  else {
    try {
      if (typeof opts.removeDegraded === 'function') opts.removeDegraded(p.degraded);
      else fs.unlinkSync(p.degraded);
      removed = true;
    } catch (e) {
      errs.push(e && e.message || String(e));
      try {
        ensureDir(p.dir);
        if (typeof opts.writeDegraded === 'function') opts.writeDegraded(p.degraded, cleanPayload);
        else audit.writeAtomic(p.degraded, JSON.stringify(cleanPayload, null, 2));
        rewritten = true;
      } catch (e2) { errs.push(e2 && e2.message || String(e2)); }
    }
  }
  DEGRADED_MEMORY.delete(key);
  if (!removed && !rewritten) logDaemon(root, 'warn', 'degraded_cleanup_failed', { reason: reason || 'recovered', errors: errs });
  return { removed, rewritten, errors: errs };
}

// ---------------- 单实例锁 ----------------
function acquireDaemonLock(root, opts) {
  const o = opts || {};
  const p = daemonPaths(root);
  ensureDir(p.dir);
  if (exists(p.lock)) {
    const cur = safeReadJson(p.lock);
    let alive = null; let reason = 'no_lock_info';
    if (cur && !cur.__error && cur.pid) {
      const id = identityCheck(cur.pid, cur.process_start, o);
      alive = id.alive; reason = id.reason;
    }
    if (alive === true) return { ok: false, error: 'already_running', lock: cur, identity: { alive, reason } };
    // 进程确认死亡/锁损坏：接管并留痕
    logDaemon(root, 'warn', 'daemon_lock_takeover', { stale_pid: cur && cur.pid, stale_process_start: cur && cur.process_start, identity_reason: reason });
    try { fs.unlinkSync(p.lock); } catch (_) {}
  }
  const token = crypto.randomBytes(12).toString('hex');
  let processStart = null;
  try { processStart = st.getProcessStartTime(process.pid); } catch (_) {}
  const payload = { pid: process.pid, process_start: processStart || null, token, time: Date.now(), started_at: iso(Date.now()), parent_pid: o.parentPid || null };
  try {
    const fd = fs.openSync(p.lock, 'wx');
    fs.writeSync(fd, JSON.stringify(payload));
    fs.closeSync(fd);
    return { ok: true, token, lock: payload };
  } catch (e) { return { ok: false, error: 'lock_busy', detail: e.message }; }
}
function releaseDaemonLock(root, token) {
  const p = daemonPaths(root);
  try {
    const cur = safeReadJson(p.lock);
    if (cur && !cur.__error && cur.token === token) { fs.unlinkSync(p.lock); return true; }
  } catch (_) {}
  return false;
}
function identityCheck(pid, startedAt, opts) {
  const o = opts || {};
  if (typeof o.checkIdentity === 'function') return o.checkIdentity(pid, startedAt);
  if (o.identityOpts && o.identityOpts.aliveOverride !== undefined) return { alive: o.identityOpts.aliveOverride, reason: o.identityOpts.reason || 'injected' };
  return st.checkProcessIdentity(pid, startedAt, o.identityOpts || {});
}
function readDaemonLock(root) { const x = safeReadJson(daemonPaths(root).lock); return x && !x.__error ? x : null; }

// ---------------- heartbeat / host status ----------------
function writeHeartbeat(root, data) {
  const p = daemonPaths(root);
  ensureDir(p.dir);
  const rec = Object.assign({ schema: 'r122-daemon-heartbeat-v1', pid: process.pid, written_at: iso(Date.now()) }, data || {});
  writeAtomic(p.heartbeat, JSON.stringify(rec, null, 2));
  return rec;
}
function readHeartbeat(root) { const x = safeReadJson(daemonPaths(root).heartbeat); return x && !x.__error ? x : null; }
function readHostStatus(root) { const x = safeReadJson(daemonPaths(root).hostStatus); return x && !x.__error ? x : null; }
function writeHostStatus(root, obj) { const p = daemonPaths(root); ensureDir(p.dir); const rec = Object.assign({ schema: HOST_STATUS_SCHEMA, updated_at: iso(Date.now()) }, obj || {}); writeAtomic(p.hostStatus, JSON.stringify(rec, null, 2)); return rec; }

// ---------------- state (cursor) ----------------
function emptyState(now) {
  return {
    schema: STATE_SCHEMA, version: 1, created_at: iso(now || Date.now()), updated_at: iso(now || Date.now()),
    consumed: {}, pending: {}, failures: {}, paused: {}, paused_global: false,
    manual_retry: {}, audit_seqs: [], card_hashes: {},
    cursor_write_failed: false, cursor_fail_count: 0, rebuild_failed: false,
    last_scan_at: null, last_reconcile_at: null, last_written_at: null,
    rebuild: null, alerts: []
  };
}
function validateState(doc) {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.schema !== STATE_SCHEMA) return false;
  if (!doc.consumed || typeof doc.consumed !== 'object' || Array.isArray(doc.consumed)) return false;
  if (!doc.pending || typeof doc.pending !== 'object' || Array.isArray(doc.pending)) return false;
  if (!doc.failures || typeof doc.failures !== 'object') return false;
  return true;
}
function readStateFile(root) {
  const p = daemonPaths(root);
  if (!exists(p.state)) return { missing: true };
  const stt = fs.statSync(p.state);
  const raw = fs.readFileSync(p.state, 'utf8');
  const doc = JSON.parse(raw);
  if (!validateState(doc)) throw new Error('state_bad_schema');
  return { state: doc, mtimeMs: stt.mtimeMs };
}
function latestEvidenceMtime(root) {
  let max = 0;
  const consider = (f) => { try { const m = fs.statSync(f).mtimeMs; if (m > max) max = m; } catch (_) {} };
  consider(path.join(root, 'dialogue', 'WAKE.md'));
  const dialogueDir = path.join(root, 'dialogue');
  let dirs = [];
  try { dirs = fs.readdirSync(dialogueDir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d+-/.test(d.name)); } catch (_) {}
  for (const d of dirs) {
    const itemDir = path.join(dialogueDir, d.name);
    consider(path.join(itemDir, 'STATUS.md'));
    consider(path.join(itemDir, 'outbox', 'audit.jsonl'));
    const wd = path.join(itemDir, 'outbox', 'workers');
    let workers = [];
    try { workers = fs.readdirSync(wd, { withFileTypes: true }).filter((x) => x.isDirectory()); } catch (_) {}
    for (const w of workers) consider(path.join(wd, w.name, 'event.json'));
  }
  return max;
}
function stateMayBeStale(root, state, mtimeMs) {
  if (!state) return false;
  if (state.cursor_write_failed || state.rebuild_failed) return true;
  const evidence = latestEvidenceMtime(root);
  if (evidence > 0 && mtimeMs > 0 && evidence > mtimeMs + 5) return true;
  return false;
}
function workerEventFingerprint(itemNo, wakeId, event, rawHash) {
  const eventId = (event && (event.event_id || event.id || event.event)) || 'event';
  return 'worker_event:' + itemNo + ':' + (wakeId || 'unknown') + ':' + eventId + ':' + rawHash;
}
function rebuildFingerprints(root, opts) {
  const o = opts || {};
  const p = daemonPaths(root);
  const consumed = {};
  const auditSeqs = [];
  let sources = 0;
  // 1) WAKE 行状态（已终态/已处理行）
  const wakeFile = path.join(root, 'dialogue', 'WAKE.md');
  if (exists(wakeFile)) {
    try {
      const rows = sc.parseWake(fs.readFileSync(wakeFile, 'utf8'));
      sources++;
      for (const r of rows) {
        if (!r.ok) continue;
        if (sc.isTerminal(r.state) || r.state === '派发中') {
          const n = String(parseInt(String(r.item).match(/\d+/)?.[0] || '0', 10));
          consumed['wake:' + n + ':' + r.lineNo + ':' + sha256(norm(r.raw))] = { rebuilt: true, from: 'wake', ts: iso(Date.now()) };
        }
      }
    } catch (e) {
      return { ok: false, error: 'cursor_rebuild_failed:' + e.message, consumed, auditSeqs };
    }
  }
  // 2) audit seq / dispatch 记录
  const dialogueDir = path.join(root, 'dialogue');
  let dirs = [];
  try { dirs = fs.readdirSync(dialogueDir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d+-/.test(d.name)); } catch (_) {}
  for (const d of dirs) {
    const itemNo = String(parseInt(d.name.match(/^\d+/)[0], 10));
    const sf = path.join(dialogueDir, d.name, 'STATUS.md');
    if (o.includeStatus && exists(sf)) {
      try {
        const statusRaw = fs.readFileSync(sf, 'utf8');
        consumed['status:' + itemNo + ':' + sha256(norm(statusRaw))] = { rebuilt: true, from: 'status', ts: iso(Date.now()) };
        sources++;
      } catch (e) {
        return { ok: false, error: 'cursor_rebuild_failed:status_read:' + e.message, consumed, auditSeqs };
      }
    }
    const af = path.join(dialogueDir, d.name, 'outbox', 'audit.jsonl');
    if (!exists(af)) continue;
    try {
      const lines = fs.readFileSync(af, 'utf8').split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        const e = JSON.parse(line);
        if (e && e.seq !== undefined && e.seq !== null) { consumed['audit_seq:' + itemNo + ':' + e.seq] = { rebuilt: true, from: 'audit_seq', ts: iso(Date.now()) }; auditSeqs.push({ item: itemNo, seq: e.seq }); }
      }
      sources++;
    } catch (e) {
      return { ok: false, error: 'cursor_rebuild_failed:audit_corrupt:' + e.message, consumed, auditSeqs };
    }
  }
  // 3) worker event.json 文件
  for (const d of dirs) {
    const itemNo = String(parseInt(d.name.match(/^\d+/)[0], 10));
    const wd = path.join(dialogueDir, d.name, 'outbox', 'workers');
    let workers = [];
    try { workers = fs.readdirSync(wd, { withFileTypes: true }).filter((x) => x.isDirectory()); } catch (_) { continue; }
    for (const w of workers) {
      const ef = path.join(wd, w.name, 'event.json');
      if (!exists(ef)) continue;
      try {
        const raw = fs.readFileSync(ef, 'utf8');
        const ev = JSON.parse(raw);
        const wakeId = ev.wake_id || w.name;
        const fp = workerEventFingerprint(itemNo, wakeId, ev, sha256(norm(raw)));
        consumed[fp] = { rebuilt: true, from: 'worker_event', ts: iso(Date.now()) };
        sources++;
      } catch (e) {
        return { ok: false, error: 'cursor_rebuild_failed:event_corrupt:' + e.message, consumed, auditSeqs };
      }
    }
  }
  if (!sources && !Object.keys(consumed).length) {
    return { ok: false, error: 'cursor_rebuild_failed:no_rebuild_source', consumed, auditSeqs };
  }
  return { ok: true, consumed, auditSeqs, sources };
}
function loadStateOrRebuild(root, opts) {
  const o = opts || {};
  const now = nowMs(o);
  try {
    const r = readStateFile(root);
    if (r.missing) {
      const rb = rebuildFingerprints(root, o);
      if (!rb.ok) return { ok: false, rebuildFailed: true, error: rb.error, state: mergeDegraded(root, Object.assign(emptyState(now), { rebuild_failed: true, alerts: ['游标重建失败 / 值班降级'] })) };
      const stt = Object.assign(emptyState(now), { consumed: rb.consumed, audit_seqs: rb.auditSeqs, rebuild: { rebuilt_at: iso(now), sources: rb.sources, from: 'missing' } });
      return { ok: true, state: mergeDegraded(root, stt), rebuilt: true };
    }
    if (o.startup && stateMayBeStale(root, r.state, r.mtimeMs)) {
      const rb = rebuildFingerprints(root, Object.assign({}, o, { includeStatus: true }));
      if (!rb.ok) {
        logDaemon(root, 'error', 'cursor_rebuild_failed', { error: rb.error, original_error: 'startup_stale_parseable' });
        return { ok: false, rebuildFailed: true, error: rb.error, state: mergeDegraded(root, Object.assign(emptyState(now), r.state, { rebuild_failed: true, alerts: Array.from(new Set((r.state.alerts || []).concat(['游标重建失败 / 值班降级']))) })) };
      }
      const merged = Object.assign({}, r.state.consumed || {}, rb.consumed);
      const oldSeqs = Array.isArray(r.state.audit_seqs) ? r.state.audit_seqs : [];
      const seenSeq = new Set(oldSeqs.map((x) => String(x.item) + ':' + String(x.seq)));
      const auditSeqs = oldSeqs.concat(rb.auditSeqs.filter((x) => { const k = String(x.item) + ':' + String(x.seq); if (seenSeq.has(k)) return false; seenSeq.add(k); return true; }));
      const pending = Object.assign({}, r.state.pending || {});
      const failures = Object.assign({}, r.state.failures || {});
      const manualRetry = Object.assign({}, r.state.manual_retry || {});
      for (const k of Object.keys(rb.consumed)) {
        if (pending[k]) { delete pending[k]; delete failures[k]; delete manualRetry[k]; }
      }
      const stt = Object.assign({}, r.state, {
        consumed: merged, pending, failures, manual_retry: manualRetry, audit_seqs: auditSeqs,
        rebuild: Object.assign({}, r.state.rebuild || {}, { rebuilt_at: iso(now), sources: rb.sources, from: 'startup_stale_parseable', previous_rebuild: r.state.rebuild || null }),
        rebuild_failed: false
      });
      logDaemon(root, 'warn', 'cursor_rebuilt', { original_error: 'startup_stale_parseable', sources: rb.sources, consumed: Object.keys(rb.consumed).length, state_mtime_ms: r.mtimeMs, latest_evidence_mtime_ms: latestEvidenceMtime(root) });
      return { ok: true, state: mergeDegraded(root, stt), rebuilt: true, merged: true };
    }
    return { ok: true, state: mergeDegraded(root, r.state), rebuilt: false };
  } catch (e) {
    // 损坏 / 旧于 audit：先重建，失败则降级停派发
    const rb = rebuildFingerprints(root, o);
    if (!rb.ok) {
      logDaemon(root, 'error', 'cursor_rebuild_failed', { error: rb.error, original_error: e.message });
      return { ok: false, rebuildFailed: true, error: rb.error, state: mergeDegraded(root, Object.assign(emptyState(now), { rebuild_failed: true, alerts: ['游标重建失败 / 值班降级'] })) };
    }
    logDaemon(root, 'warn', 'cursor_rebuilt', { original_error: e.message, sources: rb.sources, consumed: Object.keys(rb.consumed).length });
    const stt = Object.assign(emptyState(now), { consumed: rb.consumed, audit_seqs: rb.auditSeqs, rebuild: { rebuilt_at: iso(now), sources: rb.sources, from: 'corrupt_or_stale', original_error: e.message } });
    return { ok: true, state: mergeDegraded(root, stt), rebuilt: true };
  }
}
function persistState(root, state, opts) {
  const o = opts || {};
  state.updated_at = iso(nowMs(o));
  state.last_written_at = state.updated_at;
  try {
    if (typeof o.writeState === 'function') o.writeState(state);
    else writeAtomic(daemonPaths(root).state, JSON.stringify(state, null, 2));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------- 扫描触发条件 ----------------
function waitingUserPhase(phase) { return /待拍板|待外审|暂停|待用户/.test(String(phase || '')); }
function stopPresent(root, itemDir) { return exists(path.join(root, 'dialogue', 'STOP')) || (itemDir && exists(path.join(itemDir, 'STOP'))); }
function statusFileFor(task) { return task.itemDir ? path.join(task.itemDir, 'STATUS.md') : null; }
function readTaskStatus(task) {
  try { const f = statusFileFor(task); if (f && exists(f)) return sc.parseStatus(fs.readFileSync(f, 'utf8')); } catch (_) {}
  return { phase: '未知', waiting: '未知', basis: null, hash: null };
}
function workerEventFiles(task) {
  const out = [];
  if (!task.itemDir) return out;
  const wd = path.join(task.itemDir, 'outbox', 'workers');
  let ents = [];
  try { ents = fs.readdirSync(wd, { withFileTypes: true }).filter((x) => x.isDirectory()); } catch (_) { return out; }
  for (const ent of ents) {
    const ef = path.join(wd, ent.name, 'event.json');
    if (!exists(ef)) continue;
    try {
      const raw = fs.readFileSync(ef, 'utf8');
      out.push({ dirName: ent.name, file: ef, raw, event: JSON.parse(raw) });
    } catch (_) {}
  }
  return out;
}
function progressSignature(root, task) {
  const parts = [];
  try { parts.push('STATUS:' + (task.itemDir && exists(path.join(task.itemDir, 'STATUS.md')) ? sha256(norm(fs.readFileSync(path.join(task.itemDir, 'STATUS.md'), 'utf8'))) : 'MISSING')); } catch (_) {}
  try { const wf = path.join(root, 'dialogue', 'WAKE.md'); const n = String(parseInt(task.itemNo, 10)); const rows = exists(wf) ? sc.parseWake(fs.readFileSync(wf, 'utf8')).filter((r) => r.ok && String(parseInt(String(r.item).match(/\d+/)?.[0] || '0', 10)) === n) : []; parts.push('WAKE:' + sha256(rows.map((r) => r.raw).join('\n'))); } catch (_) {}
  try { const af = task.itemDir ? path.join(task.itemDir, 'outbox', 'ai-state.json') : null; parts.push('AI:' + (af && exists(af) ? sha256(norm(fs.readFileSync(af, 'utf8'))) : 'MISSING')); } catch (_) {}
  try { const auf = task.itemDir ? path.join(task.itemDir, 'outbox', 'audit.jsonl') : null; parts.push('AUDIT:' + (auf && exists(auf) ? sha256(norm(fs.readFileSync(auf, 'utf8'))) : 'MISSING')); } catch (_) {}
  try { parts.push('WORKERS:' + workerEventFiles(task).map((w) => w.dirName + ':' + sha256(norm(w.raw))).sort().join(',')); } catch (_) {}
  return sha256(parts.join('|'));
}
function collectTriggers(root, opts) {
  const o = opts || {};
  const now = nowMs(o);
  const disc = status.discoverActiveTasks(root, {});
  const tasks = disc.tasks || [];
  const result = [];
  for (const task of tasks) {
    const statusInfo = readTaskStatus(task);
    if (stopPresent(root, task.itemDir)) { result.push({ task, statusInfo, triggers: [], skipped: 'STOP' }); continue; }
    if (waitingUserPhase(statusInfo.phase)) { result.push({ task, statusInfo, triggers: [], waiting_user: true }); continue; }
    const triggers = [];
    const itemNo = task.itemNo;
    // 1) 新任务/STATUS 变化
    if (statusInfo.hash) triggers.push({ type: 'status', key: 'status:' + itemNo + ':' + statusInfo.hash, item: itemNo });
    else triggers.push({ type: 'status', key: 'status:' + itemNo + ':MISSING', item: itemNo });
    // 2) WAKE 待接行
    const wakeFile = path.join(root, 'dialogue', 'WAKE.md');
    if (exists(wakeFile)) {
      try {
        const rows = sc.parseWake(fs.readFileSync(wakeFile, 'utf8')).filter((r) => r.ok && String(parseInt(String(r.item).match(/\d+/)?.[0] || '0', 10)) === String(parseInt(String(itemNo), 10)));
        for (const r of rows) {
          if (!sc.isTerminal(r.state) && r.state !== '已接') {
            triggers.push({ type: 'wake', key: 'wake:' + itemNo + ':' + r.lineNo + ':' + sha256(norm(r.raw)), item: itemNo, line_no: r.lineNo });
          }
        }
      } catch (_) {}
    }
    // 3) worker 事件（未消费）
    let auditEvents = [];
    try { const af = task.itemDir ? path.join(task.itemDir, 'outbox', 'audit.jsonl') : null; if (af && exists(af)) auditEvents = audit.readJsonl(af); } catch (_) {}
    const consumedEvents = new Set(auditEvents.filter((e) => e && e.event === 'worker_event_consumed' && e.ok !== false && e.wake_id).map((e) => e.wake_id));
    for (const wf of workerEventFiles(task)) {
      const wid = wf.event.wake_id || wf.dirName;
      if (consumedEvents.has(wid)) continue;
      const fp = workerEventFingerprint(itemNo, wid, wf.event, sha256(norm(wf.raw)));
      triggers.push({ type: 'worker_event', key: fp, item: itemNo, wake_id: wid });
    }
    result.push({ task, statusInfo, triggers, skipped: null, waiting_user: false, progress_sig: progressSignature(root, task) });
  }
  return { tasks: result, activeCount: tasks.length, indexMissingFallback: disc.scopeMode === 'index_missing_fallback' };
}
function collectLostTriggers(root, opts, state) {
  // 低频拉取式失联 reconcile：拆分 死亡失联 / 活但超 T3（禁止 heartbeat 作活档指纹）
  const o = opts || {};
  const now = nowMs(o);
  const out = [];
  const disc = status.discoverActiveTasks(root, {});
  for (const task of disc.tasks || []) {
    const statusInfo = readTaskStatus(task);
    if (stopPresent(root, task.itemDir) || waitingUserPhase(statusInfo.phase)) continue;
    let snap;
    try { snap = status.buildStatusSnapshot(root, { item: task.itemNo, now, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity }); } catch (_) { continue; }
    const tv = snap.tasks && snap.tasks[0];
    if (!tv) continue;
    for (const w of tv.workers || []) {
      if (w.has_event) continue;
      if (w.stuck && w.stuck.level === 'red') {
        const key = 'lost_dead:' + task.itemNo + ':worker_lost:' + (w.last_heartbeat_at || 'none') + ':' + (w.pid || 'none') + ':' + (w.started_at || 'none');
        out.push({ item: task.itemNo, task, key, type: 'lost_dead', wake_id: w.wake_id, worker: w });
      } else if (w.stuck && w.stuck.level === 'yellow') {
        const key = 'lost_t3:' + task.itemNo + ':no_reply_t3:' + (w.last_reply_at || 'none') + ':' + (w.pid || 'none') + ':' + (w.started_at || 'none');
        out.push({ item: task.itemNo, task, key, type: 'lost_t3', wake_id: w.wake_id, worker: w });
      }
    }
  }
  return out;
}
function backoffDelay(cfg, attempts) {
  const n = Math.max(1, attempts);
  return Math.min(cfg.backoffMaxMs, cfg.backoffBaseMs * Math.pow(2, n - 1));
}

// ---------------- entry 调用 ----------------
function defaultEntryRunnerAsync(root, itemNo, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    const args = [path.join(__dirname, 'entry.js'), '--item', String(itemNo), '--project', root, '--max-steps', '1', '--json'];
    let out = ''; let err = ''; let timedOut = false;
    let child;
    try { child = cp.spawn(process.execPath, args, { cwd: root, windowsHide: true }); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch (_) {} }, o.timeoutMs || 120000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message, stdout: out, stderr: err }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(out.trim()); } catch (_) {
        const last = out.split(/\r?\n/).reverse().find((l) => /^\{/.test(l.trim()));
        if (last) { try { parsed = JSON.parse(last); } catch (_) {} }
      }
      resolve({ ok: !timedOut && !err && code === 0, code, parsed, stdout: out, stderr: err, error: timedOut ? 'entry_timeout' : null });
    });
  });
}
function runEntryAsync(root, itemNo, opts) {
  const o = opts || {};
  const runner = typeof o.entryRunner === 'function' ? o.entryRunner : defaultEntryRunnerAsync;
  return Promise.resolve().then(() => runner(root, itemNo, { timeoutMs: o.entryTimeoutMs || DEFAULT_DAEMON_CFG.entryTimeoutMs }));
}
function resultReason(res) {
  const p = res && res.parsed;
  return String((p && (p.reason || p.error || (p.stopped && p.reason))) || (res && res.error) || '');
}
function gateBlockedReason(reason) { return /STOP_present|blocked_by_stop|cooldown|NEEDS_USER|PENDING_CONFLICT|safety|ai_lock_busy|instance_lock_busy|async_ai_lock_|budget_block|gate/i.test(String(reason || '')); }

// 第133条：显式等待分支（lock_wait / retry_backoff_wait / recoverable_plan_wait / no_actionable / no_progress_wait）
function handleWaitDispatch(root, itemNo, keys, state, cfg, o, now, reason, gateBlocked, waitInfo, progressSig) {
  const kind = waitInfo.kind;
  if (kind === 'no_actionable' || kind === 'no_progress_wait') {
    const via = kind === 'no_actionable' ? 'no_actionable' : 'wait_no_progress';
    for (const k of keys) {
      state.consumed[k] = { resolved_noop: true, via, reason, ts: iso(now) };
      delete state.pending[k]; delete state.failures[k]; delete state.manual_retry[k];
    }
    logDaemon(root, 'info', 'dispatch_wait_consumed', { item: itemNo, keys, via, reason });
    const w = persistState(root, state, o);
    if (!w.ok) handleCursorWriteFail(root, state, cfg, o, w.error);
    return { ok: true, item: itemNo, resolved: true, noop: true, via, wait_kind: kind };
  }
  for (const k of keys) {
    const pe = state.pending[k] || (state.pending[k] = { item: itemNo, type: 'unknown', since: iso(now), attempts: 0, baseline: null });
    if (state.manual_retry[k]) { state.manual_retry[k].remaining = 0; delete state.manual_retry[k]; }
    pe.attempts = (pe.attempts || 0) + 1;
    pe.last_attempt = iso(now);
    // 等待路径下 entry 自身可能写 audit/failure/ASK，更新基线避免下一 tick 被 auto-resume 误判为“状态推进”
    if (progressSig) pe.baseline = progressSig;
    pe.last_error = (kind === 'lock_wait' && gateBlocked) ? ('gate:' + reason) : ('wait:' + reason);
    let nextMs = now + backoffDelay(cfg, Math.max(1, pe.attempts));
    if (kind === 'retry_backoff_wait' && Number(waitInfo.next_retry_at_max) > 0) nextMs = Math.max(nextMs, Number(waitInfo.next_retry_at_max));
    pe.next_at = iso(nextMs);
    const isGate = kind === 'lock_wait' && gateBlocked;
    logDaemon(root, isGate ? 'warn' : 'info', isGate ? 'dispatch_gate_blocked' : 'dispatch_wait_backoff', {
      item: itemNo, key: k, wait_kind: kind, gate_blocked: isGate, error: pe.last_error,
      attempts: pe.attempts, next_at: pe.next_at, reason
    });
  }
  const w = persistState(root, state, o);
  if (!w.ok) handleCursorWriteFail(root, state, cfg, o, w.error);
  return { ok: false, item: itemNo, resolved: false, waiting: true, wait_kind: kind, reason };
}
function cardHashFromResult(res) {
  const p = res && res.parsed;
  if (!p) return null;
  const cards = p.cards || (p.card ? [p.card] : null);
  if (!cards || !cards.length) return p.card_hash || null;
  return sha256(JSON.stringify(cards));
}

// ---------------- 单次 tick ----------------
async function runTickOnce(root, opts) {
  const o = opts || {};
  const cfg = loadDaemonConfig(root);
  const now = nowMs(o);
  const stateRes = loadStateOrRebuild(root, o);
  let state = stateRes.state;
  const alerts = [];
  let heartbeatState = 'running';
  let rebuildFailed = !!stateRes.rebuildFailed || !!state.rebuild_failed;
  if (rebuildFailed) {
    alerts.push('游标重建失败 / 值班降级');
    state.rebuild_failed = true;
    state.paused_global = true;
    writeHeartbeat(root, { state: 'degraded', last_heartbeat_at: iso(now), last_scan_at: state.last_scan_at || null, alerts, degraded: { rebuild_failed: true, cursor_write_failed: false, dispatch_paused: true }, cursor: cursorInfo(state), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: alerts.join('；') });
    return { ok: false, degraded: true, rebuild_failed: true, alerts, dispatches: [], activeCount: 0, state };
  }
  // 刚重建 → 尝试写回（先构造 clean 重建态，成功后清理侧车/内存）
  if (stateRes.rebuilt) {
    const cleanStamp = nextStampMs();
    const rebuiltState = Object.assign({}, state, {
      cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, rebuild_failed: false,
      degraded_cleared_at: iso(cleanStamp), degraded_cleared_at_ms: cleanStamp,
      alerts: degradedAlertFilter(state.alerts)
    });
    const w = persistState(root, rebuiltState, o);
    if (!w.ok) {
      logDaemon(root, 'error', 'cursor_write_failed', { error: w.error, pending: Object.keys(state.pending || {}).length, phase: 'rebuilt' });
      handleCursorWriteFail(root, state, cfg, o, w.error);
      alerts.push('游标写入失败 / 值班降级');
      if (state.paused_global) alerts.push('停派发告警');
      writeHeartbeat(root, { state: 'degraded', last_heartbeat_at: iso(now), last_scan_at: state.last_scan_at || null, alerts, degraded: { rebuild_failed: false, cursor_write_failed: true, dispatch_paused: !!state.paused_global }, cursor: cursorInfo(state), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: alerts.join('；') });
      return { ok: true, degraded: true, cursor_write_failed: true, alerts, dispatches: [], activeCount: (status.discoverActiveTasks(root, {}).tasks || []).length, state };
    }
    state = rebuiltState;
    cleanupDegraded(root, cleanStamp, o, 'rebuilt_saved');
    logDaemon(root, 'info', 'state_rebuilt_saved', { consumed: Object.keys(state.consumed || {}).length, rebuild: state.rebuild });
  }

  // 游标写失败处理：不清空，不派发新触发；先写 clean 主 state，成功后再清侧车/内存
  if (state.cursor_write_failed) {
    const cleanStamp = nextStampMs();
    const cleanState = Object.assign({}, state, {
      cursor_write_failed: false, cursor_fail_count: 0, paused_global: false, rebuild_failed: false,
      degraded_cleared_at: iso(cleanStamp), degraded_cleared_at_ms: cleanStamp,
      alerts: degradedAlertFilter(state.alerts)
    });
    const w = persistState(root, cleanState, o);
    if (w.ok) {
      state = cleanState;
      cleanupDegraded(root, cleanStamp, o, 'cursor_write_recovered');
      logDaemon(root, 'info', 'cursor_write_recovered', { pending: Object.keys(state.pending || {}).length });
    } else {
      state.cursor_fail_count = (state.cursor_fail_count || 0) + 1;
      logDaemon(root, 'error', 'cursor_write_failed_retry', { error: w.error, cursor_fail_count: state.cursor_fail_count, threshold: cfg.cursorFailThreshold, pending: Object.keys(state.pending || {}).length });
      alerts.push('游标写入失败 / 值班降级');
      if (state.cursor_fail_count > cfg.cursorFailThreshold) {
        state.paused_global = true;
        state.alerts = Array.from(new Set((state.alerts || []).concat(['停派发告警：游标写入连续失败超过阈值'])));
        alerts.push('停派发告警');
        logDaemon(root, 'error', 'dispatch_paused_cursor_write_failed', { cursor_fail_count: state.cursor_fail_count });
      }
      recordDegradedState(root, state, o);
      writeHeartbeat(root, { state: 'degraded', last_heartbeat_at: iso(now), last_scan_at: state.last_scan_at || null, alerts, degraded: { rebuild_failed: false, cursor_write_failed: true, dispatch_paused: !!state.paused_global }, cursor: cursorInfo(state), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: alerts.join('；') });
      return { ok: true, degraded: true, cursor_write_failed: true, alerts, dispatches: [], activeCount: (status.discoverActiveTasks(root, {}).tasks || []).length, state };
    }
  }

  const scan = collectTriggers(root, { now, entryRunner: o.entryRunner, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity });
  const activeCount = scan.activeCount;
  // 空闲保活：全部归档后低频（默认 30s）扫描，不退出
  const lastScanMs = state.last_scan_at ? Date.parse(state.last_scan_at) : 0;
  let idle = activeCount === 0;
  if (idle && !o.forceScan && lastScanMs && (now - lastScanMs) < cfg.idleIntervalMs) {
    writeHeartbeat(root, { state: 'idle', last_heartbeat_at: iso(now), last_scan_at: state.last_scan_at, alerts: [], crashed_alerts: state.alerts || [], degraded: { rebuild_failed: false, cursor_write_failed: false, dispatch_paused: !!state.paused_global }, cursor: cursorInfo(state), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: '空闲保活（全部归档）' });
    return { ok: true, idle: true, skipped_scan: true, dispatches: [], activeCount, state };
  }
  state.last_scan_at = iso(now);

  // 低频拉取式失联 reconcile
  let lostTriggers = [];
  const lastReconcileMs = state.last_reconcile_at ? Date.parse(state.last_reconcile_at) : 0;
  const doReconcile = activeCount > 0 && (o.forceReconcile || !lastReconcileMs || (now - lastReconcileMs) >= cfg.reconcileIntervalMs);
  if (doReconcile) {
    state.last_reconcile_at = iso(now);
    lostTriggers = collectLostTriggers(root, { now, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity }, state);
  }
  for (const lt of lostTriggers) {
    const hit = scan.tasks.find((x) => x.task.itemNo === lt.item);
    if (hit) hit.triggers.push({ type: lt.type, key: lt.key, item: lt.item, wake_id: lt.wake_id, lost: true });
  }

  // 合并 pending 与新触发（同一任务一个 entry）
  const tasksWithTriggers = [];
  for (const t of scan.tasks) {
    if (t.waiting_user) continue;
    if (t.skipped === 'STOP') { logDaemon(root, 'info', 'task_skipped_stop', { item: t.task.itemNo }); continue; }
    const itemNo = t.task.itemNo;
    const pendingForTask = Object.keys(state.pending || {}).filter((k) => state.pending[k] && String(state.pending[k].item) === itemNo);
    const newOnes = (t.triggers || []).filter((tr) => !state.consumed[tr.key] && !pendingForTask.includes(tr.key));
    // 自动恢复：状态实际推进 => 未解决拦截解除、清零计数、自动恢复停派发
    for (const k of pendingForTask) {
      const pe = state.pending[k];
      if (pe && pe.baseline && pe.baseline !== t.progress_sig) {
        state.consumed[k] = { resolved_auto: true, ts: iso(now) };
        delete state.pending[k]; delete state.failures[k]; delete state.manual_retry[k];
        if (state.paused[itemNo]) { delete state.paused[itemNo]; logDaemon(root, 'warn', 'dispatch_auto_resumed', { item: itemNo, key: k, reason: 'state_progressed' }); }
      }
    }
    const keys = newOnes.map((x) => x.key).concat(Object.keys(state.pending).filter((k) => String((state.pending[k] || {}).item) === itemNo));
    // 如果暂停，检查是否有 manual retry
    if (state.paused[itemNo] || state.paused_global) {
      const manualKeys = keys.filter((k) => state.manual_retry[k] && (state.manual_retry[k].remaining || 0) > 0);
      if (!manualKeys.length) continue;
      keys.length = 0; keys.push(...manualKeys);
    }
    if (!keys.length) continue;
    // 退避：同指纹未解决在 next_at 前不重复调 entry
    const dueKeys = keys.filter((k) => {
      const pe = state.pending[k];
      if (!pe) return true;
      if (state.manual_retry[k] && (state.manual_retry[k].remaining || 0) > 0) return true;
      return !pe.next_at || Date.parse(pe.next_at) <= now;
    });
    if (!dueKeys.length) continue;
    // 把新触发记录到 pending（指纹稳定；last_attempt 不入指纹）
    for (const tr of newOnes) {
      state.pending[tr.key] = { item: itemNo, type: tr.type, wake_id: tr.wake_id || null, since: iso(now), attempts: 0, next_at: null, baseline: t.progress_sig, last_error: null };
    }
    tasksWithTriggers.push({ itemNo, task: t.task, keys: dueKeys, progress_sig: t.progress_sig });
  }

  // 如果刚自动恢复，保存状态并重新允许触发（本 tick 的 keys 已计算，可能未包含新触发，下 tick 处理）
  const dispatches = [];
  for (const tt of tasksWithTriggers) {
    if (RUNNING_ITEMS.has(tt.itemNo)) { logDaemon(root, 'info', 'entry_already_running', { item: tt.itemNo }); continue; }
    const p = dispatchTask(root, tt, state, { now, cfg, o }).catch((e) => {
      logDaemon(root, 'error', 'dispatch_task_error', { item: tt.itemNo, error: e && e.message || String(e) });
      return { ok: false, error: e && e.message || String(e) };
    });
    dispatches.push(p);
  }

  // 无派发（空闲/等待用户/暂停等）：落盘 last_scan_at / last_reconcile_at，空闲 30s 低频才有基线
  if (!tasksWithTriggers.length) {
    const sw = persistState(root, state, o);
    if (!sw.ok) handleCursorWriteFail(root, state, cfg, o, sw.error);
  }

  // 本 tick 状态先落盘（若处于 pending/backoff 等）
  let hbState = idle ? 'idle' : (state.paused_global || Object.keys(state.paused || {}).length ? 'paused' : 'running');
  let degraded = {
    rebuild_failed: false, cursor_write_failed: !!state.cursor_write_failed,
    dispatch_paused: !!state.paused_global || Object.keys(state.paused || {}).length > 0,
    alerts: (state.paused_global ? ['停派发告警'] : [])
  };
  writeHeartbeat(root, { state: hbState, last_heartbeat_at: iso(now), last_scan_at: state.last_scan_at, last_reconcile_at: state.last_reconcile_at, alerts: degraded.alerts, degraded, cursor: cursorInfo(state), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: idle ? '空闲保活（全部归档）' : (degraded.dispatch_paused ? '停派发告警' : '运行中') });
  return { ok: true, idle, activeCount, triggers: tasksWithTriggers.map((x) => ({ item: x.itemNo, keys: x.keys })), dispatches, state };
}
function cursorInfo(state) {
  const consumed = Object.keys(state.consumed || {}).length;
  const pending = Object.keys(state.pending || {}).length;
  const lastKey = Object.keys(state.consumed || {}).slice(-1)[0] || null;
  return { consumed_count: consumed, pending_count: pending, last_written_at: state.last_written_at || null, position: lastKey || '0', cursor_write_failed: !!state.cursor_write_failed, cursor_fail_count: state.cursor_fail_count || 0, rebuild_failed: !!state.rebuild_failed };
}

async function dispatchTask(root, tt, state, ctx) {
  const { itemNo, keys } = tt;
  const cfg = ctx.cfg;
  const o = ctx.o;
  const now = nowMs(o);
  RUNNING_ITEMS.add(itemNo);
  const lockFile = path.join(schedulerDir(root), 'entry-item-' + String(itemNo).padStart(2, '0') + '.lock');
  try { ensureDir(schedulerDir(root)); fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, item: itemNo, time: now }), 'utf8'); } catch (_) {}
  logDaemon(root, 'info', 'entry_dispatch_start', { item: itemNo, keys, attempts: keys.map((k) => (state.failures[k] && state.failures[k].count) || 0) });
  let res;
  try {
    res = await runEntryAsync(root, itemNo, o);
  } catch (e) { res = { ok: false, error: e && e.message || String(e) }; }
  finally { RUNNING_ITEMS.delete(itemNo); try { fs.unlinkSync(lockFile); } catch (_) {} }
  const reason = resultReason(res);
  const gateBlocked = gateBlockedReason(reason);
  const parsed = res && res.parsed;
  const cardHash = cardHashFromResult(res);
  const waitInfo = entryMod.classifyEntryWait(reason);
  const newSig = progressSignature(root, tt.task);
  // M2：锁忙/可恢复等待必须先于 advanced/card 幂等判断，避免临时锁忙或仅写 audit 被当已推进消费
  if (waitInfo && (waitInfo.kind === 'lock_wait' || waitInfo.kind === 'retry_backoff_wait' || waitInfo.kind === 'recoverable_plan_wait')) {
    return handleWaitDispatch(root, itemNo, keys, state, cfg, o, now, reason, gateBlocked, waitInfo, newSig);
  }
  if (cardHash && state.card_hashes && state.card_hashes[cardHash]) {
    logDaemon(root, 'info', 'card_hash_dedup', { item: itemNo, card_hash: cardHash });
    for (const k of keys) { state.consumed[k] = { via: 'card_hash_dedup', card_hash: cardHash, ts: iso(now) }; delete state.pending[k]; delete state.failures[k]; }
    persistState(root, state, o);
    return { ok: true, item: itemNo, card_dedup: true };
  }
  // 判断状态是否实际推进
  const advanced = newSig !== tt.progress_sig;
  const okish = !!(res && !res.error && (res.ok === true || (res.code === 0 && !gateBlocked)));
  const hasCard = !!cardHash;
  if (okish && advanced) {
    for (const k of keys) {
      state.consumed[k] = { resolved: true, ts: iso(now), via: 'entry' };
      delete state.pending[k]; delete state.failures[k]; delete state.manual_retry[k];
    }
    delete state.paused[itemNo];
    if (hasCard && state.card_hashes) state.card_hashes[cardHash] = { ts: iso(now), item: itemNo };
    logDaemon(root, 'info', 'dispatch_resolved', { item: itemNo, keys, progress_changed: true });
    const w = persistState(root, state, o);
    if (!w.ok) handleCursorWriteFail(root, state, cfg, o, w.error);
    return { ok: true, item: itemNo, resolved: true, advanced: true };
  }
  // 无 CLI 复制卡：entry 生成复制卡属于已处理（按内容哈希幂等，不重复写卡/刷 audit）；若状态未推进也消费本触发，避免空转
  if (okish && hasCard && !advanced) {
    for (const k of keys) {
      state.consumed[k] = { resolved: true, ts: iso(now), via: 'card_hash', card_hash: cardHash };
      delete state.pending[k]; delete state.failures[k]; delete state.manual_retry[k];
    }
    if (state.card_hashes) state.card_hashes[cardHash] = { ts: iso(now), item: itemNo };
    logDaemon(root, 'info', 'card_written_idempotent', { item: itemNo, card_hash: cardHash });
    const w = persistState(root, state, o);
    if (!w.ok) handleCursorWriteFail(root, state, cfg, o, w.error);
    return { ok: true, item: itemNo, resolved: true, card_hash: cardHash };
  }
  // 显式无进展/无待办等待：按 02 v5 消费 keys，不累计失败、不暂停、不无限重跑
  if (waitInfo && (waitInfo.kind === 'no_actionable' || waitInfo.kind === 'no_progress_wait')) {
    return handleWaitDispatch(root, itemNo, keys, state, cfg, o, now, reason, gateBlocked, waitInfo, newSig);
  }
  // 未解决 / 临时失败 / 闸门拦截：不推进游标，按指数退避；状态未推进=未解决
  for (const k of keys) {
    const pe = state.pending[k] || (state.pending[k] = { item: itemNo, type: 'unknown', since: iso(now), attempts: 0, baseline: tt.progress_sig });
    const f = state.failures[k] || (state.failures[k] = { count: 0, first_at: iso(now) });
    const manual = state.manual_retry[k] && (state.manual_retry[k].remaining || 0) > 0;
    if (manual) {
      // 人工确认重试一次仍失败：重新计次（从 1 开始），不立即沿用旧计数
      state.manual_retry[k].remaining = 0;
      delete state.manual_retry[k];
      f.count = 1;
      f.manual_restart = true;
      logDaemon(root, 'warn', 'manual_retry_failed_recount', { item: itemNo, key: k, count_after: f.count });
    } else {
      f.count = (f.count || 0) + 1;
    }
    pe.attempts = (pe.attempts || 0) + 1;
    pe.last_attempt = iso(now);
    pe.last_error = gateBlocked ? ('gate:' + reason) : (res && res.error ? res.error : (advanced ? 'entry_ok_but_not_resolved' : 'entry_ok_state_not_advanced'));
    pe.next_at = iso(now + backoffDelay(cfg, Math.max(1, pe.attempts)));
    f.last_error = pe.last_error;
    if (f.count >= cfg.failureThreshold) {
      state.paused[itemNo] = true;
      state.alerts = Array.from(new Set((state.alerts || []).concat(['停派发告警：任务 ' + itemNo + ' 连续 ' + f.count + ' 次未解决/失败（key=' + k + '）'])));
      logDaemon(root, 'error', 'dispatch_paused_threshold', { item: itemNo, key: k, count: f.count, threshold: cfg.failureThreshold, reason: pe.last_error });
    }
    logDaemon(root, gateBlocked ? 'warn' : 'warn', gateBlocked ? 'dispatch_gate_blocked' : 'dispatch_unresolved', { item: itemNo, key: k, gate_blocked: gateBlocked, error: pe.last_error, attempts: pe.attempts, count: f.count, next_at: pe.next_at, advanced, okish });
  }
  const w = persistState(root, state, o);
  if (!w.ok) handleCursorWriteFail(root, state, cfg, o, w.error);
  return { ok: false, item: itemNo, resolved: false, gate_blocked: gateBlocked, reason: reason || (res && res.error) || (advanced ? 'entry_ok_but_not_resolved' : 'entry_ok_state_not_advanced') };
}
function handleCursorWriteFail(root, state, cfg, o, error) {
  state.cursor_write_failed = true;
  state.cursor_fail_count = (state.cursor_fail_count || 0) + 1;
  logDaemon(root, 'error', 'cursor_write_failed', { error, pending_fingerprints: Object.keys(state.pending || {}).length, cursor_fail_count: state.cursor_fail_count });
  if (state.cursor_fail_count > cfg.cursorFailThreshold) {
    state.paused_global = true;
    state.alerts = Array.from(new Set((state.alerts || []).concat(['停派发告警：游标写入连续失败超过阈值'])));
    logDaemon(root, 'error', 'dispatch_paused_cursor_write_failed', { cursor_fail_count: state.cursor_fail_count, threshold: cfg.cursorFailThreshold });
  }
  recordDegradedState(root, state, o);
}

// ---------------- 人工确认恢复 ----------------
function manualConfirm(root, target, opts) {
  const o = opts || {};
  const now = nowMs(o);
  const stateRes = loadStateOrRebuild(root, o);
  const state = stateRes.state;
  const t = String(target === undefined || target === null ? '' : target);
  const keys = Object.keys(state.pending || {}).filter((k) => {
    const pe = state.pending[k] || {};
    return k === t || String(pe.item) === String(parseInt(t, 10)) || state.paused[k] || state.paused[pe.item];
  });
  if (!keys.length) return { ok: false, error: 'no_paused_trigger', message: '没有找到可恢复的停派发触发' };
  for (const k of keys) {
    const pe = state.pending[k] || { item: parseInt(t, 10) || null };
    delete state.paused[pe.item]; delete state.paused[k];
    state.manual_retry[k] = { remaining: 1, created_at: iso(now), previous_count: (state.failures[k] && state.failures[k].count) || 0 };
  }
  if (state.paused[t]) delete state.paused[t];
  state.paused_global = Object.keys(state.paused || {}).length ? !!state.paused_global : false;
  // 人工确认后重新计次：清除暂停但保留 failures，下一次失败时按重试失败重新计
  logDaemon(root, 'warn', 'manual_confirm_resume', { target: t, keys, retry_once: true });
  const w = persistState(root, state, o);
  return { ok: w.ok, keys, retry_once: true, message: '已解除停派发；按同一指纹只重试一次（不重复写 dispatch audit）', error: w.ok ? null : w.error };
}
function autoResumeIfProgressed(root, opts) {
  const o = opts || {};
  const now = nowMs(o);
  const stateRes = loadStateOrRebuild(root, o);
  const state = stateRes.state;
  const disc = status.discoverActiveTasks(root, {});
  let resumed = [];
  for (const task of disc.tasks || []) {
    if (!state.paused[task.itemNo]) continue;
    const sig = progressSignature(root, task);
    const pendingKeys = Object.keys(state.pending || {}).filter((k) => String((state.pending[k] || {}).item) === task.itemNo);
    const baseline = pendingKeys.length ? state.pending[pendingKeys[0]].baseline : null;
    if (pendingKeys.length && baseline && sig !== baseline) {
      for (const k of pendingKeys) { state.consumed[k] = { auto_resumed: true, ts: iso(now) }; delete state.pending[k]; delete state.failures[k]; delete state.manual_retry[k]; }
      delete state.paused[task.itemNo]; resumed.push(task.itemNo);
      logDaemon(root, 'warn', 'dispatch_auto_resumed', { item: task.itemNo, reason: 'state_progressed' });
    }
  }
  if (resumed.length) persistState(root, state, o);
  return { ok: true, resumed };
}

// ---------------- ensureDaemon / watchdog ----------------
function readDaemonStatus(root, opts) {
  const o = opts || {};
  const cfg = o.cfg || loadDaemonConfig(root);
  const now = nowMs(o);
  const missMs = cfg.daemonHeartbeatMissMs;
  const lock = readDaemonLock(root);
  const hb = readHeartbeat(root);
  const host = readHostStatus(root);
  let state = null; try { state = readStateFile(root).state || null; } catch (_) { state = null; }
  const identity = lock && lock.pid ? identityCheck(lock.pid, lock.process_start, o) : { alive: false, reason: 'no_lock' };
  const hbAt = hb && hb.last_heartbeat_at ? Date.parse(hb.last_heartbeat_at) : NaN;
  const hbAge = Number.isFinite(hbAt) ? now - hbAt : null;
  const heartbeatFresh = hbAge !== null && hbAge <= missMs;
  const alive = identity.alive === true;
  const alerts = [];
  let degraded = false;
  let running = alive && heartbeatFresh;
  let summary;
  if (host && host.recovery_failed) {
    degraded = true; running = false; alerts.push('值班恢复失败（停派发）');
  }
  if (alive && heartbeatFresh) {
    if (!alerts.length) summary = '运行中';
  } else if (alive && !heartbeatFresh) {
    degraded = true; alerts.push('值班异常：心跳超阈（阈值 ' + missMs + 'ms，进程仍活）');
  } else {
    degraded = true; alerts.push('值班已停止（工作台未运行或值班器未启动；无 OS 自启动）');
  }
  if (state) {
    if (state.cursor_write_failed) { degraded = true; alerts.push('游标写入失败 / 值班降级'); }
    if (state.rebuild_failed) { degraded = true; alerts.push('游标重建失败 / 值班降级'); }
    if (state.paused_global || Object.keys(state.paused || {}).length) { degraded = true; alerts.push('停派发告警'); }
  }
  if (host && (host.consecutive_failures || 0) > 0 && host.recovery_failed) {
    alerts.push('连续恢复失败 ' + host.consecutive_failures + ' 次');
  }
  if (alerts.length) summary = alerts[0];
  else summary = '运行中';
  const detailParts = [];
  detailParts.push('上次心跳：' + (hb && hb.last_heartbeat_at ? hb.last_heartbeat_at : '无') + (hbAge !== null ? '（距今 ' + hbAge + 'ms）' : ''));
  detailParts.push('上次扫描：' + (hb && hb.last_scan_at ? hb.last_scan_at : (state && state.last_scan_at ? state.last_scan_at : '无')));
  detailParts.push('阈值 daemonHeartbeatMissMs=' + missMs + 'ms（独立短阈值，非 T3 ' + (o.t3Ms || 3600000) + 'ms）');
  detailParts.push('游标位置：' + (state ? cursorInfo(state).consumed_count + ' 已消费 / ' + cursorInfo(state).pending_count + ' 待处理（' + (cursorInfo(state).position || '0') + '）' : '不可得'));
  return {
    running, stopped: !running, pid: lock ? lock.pid : null, process_alive: identity.alive, process_reason: identity.reason,
    heartbeat_fresh: heartbeatFresh, last_heartbeat_at: hb && hb.last_heartbeat_at || null, heartbeat_age_ms: hbAge,
    threshold_ms: missMs, last_scan_at: hb && hb.last_scan_at || (state && state.last_scan_at) || null,
    cursor: state ? cursorInfo(state) : null, degraded, alerts, summary,
    detail: detailParts.join('；'), host_recovery_failed: !!(host && host.recovery_failed),
    state_alert: state && state.alerts && state.alerts.length ? state.alerts[0] : null,
    cfg
  };
}
function defaultSpawnDaemon(root, opts) {
  const o = opts || {};
  const child = cp.spawn(process.execPath, [path.join(__dirname, 'secretary-daemon.js'), '--project', root, '--run'], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
    env: Object.assign({}, process.env, { SA_DAEMON_PARENT_PID: String(o.parentPid || process.pid) })
  });
  child.unref();
  return { pid: child.pid };
}
async function ensureDaemon(root, opts) {
  const o = opts || {};
  const cfg = o.cfg || loadDaemonConfig(root);
  const now = nowMs(o);
  if (!cfg.enabled) return { ok: true, running: false, disabled: true, reason: 'daemon_disabled', cfg };
  const timeoutMs = o.ensureTimeoutMs || cfg.ensureTimeoutMs;
  const stt = readDaemonStatus(root, { cfg, now, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity, t3Ms: o.t3Ms });
  if (stt.running) return { ok: true, running: true, already: true, pid: stt.pid, heartbeat_fresh: true, status: stt };
  if (stt.process_alive === true && !stt.heartbeat_fresh) {
    // 进程活着但心跳超阈：不重复拉起（单实例锁），记录异常
    logDaemon(root, 'warn', 'heartbeat_missing_but_process_alive', { pid: stt.pid, heartbeat_age_ms: stt.heartbeat_age_ms, threshold_ms: stt.threshold_ms });
    return { ok: false, running: true, hung: true, pid: stt.pid, error: 'daemon_alive_heartbeat_stale', status: stt, cfg };
  }
  logDaemon(root, 'warn', 'heartbeat_missing_detected', {
    decision: 'process_dead_or_no_lock', pid: stt.pid || null, process_alive: stt.process_alive, process_reason: stt.process_reason,
    heartbeat_age_ms: stt.heartbeat_age_ms, threshold_ms: stt.threshold_ms, threshold_source: 'daemonHeartbeatMissMs', threshold_is_t3: false
  });
  const spawnFn = typeof o.spawnDaemon === 'function' ? o.spawnDaemon : defaultSpawnDaemon;
  let spawned;
  try { spawned = spawnFn(root, { parentPid: o.parentPid || process.pid }); } catch (e) { spawned = { error: e.message }; }
  const spawnedPid = spawned && spawned.pid ? spawned.pid : null;
  const deadline = Date.now() + timeoutMs;
  let ok = false; let lastHb = null;
  while (Date.now() <= deadline) {
    lastHb = readHeartbeat(root);
    if (lastHb && lastHb.pid && (!spawnedPid || Number(lastHb.pid) === Number(spawnedPid) || Number(lastHb.pid) === Number(spawnedPid))) {
      const at = Date.parse(lastHb.last_heartbeat_at || '');
      if (Number.isFinite(at) && Date.now() - at <= Math.max(2000, cfg.daemonHeartbeatMissMs)) { ok = true; break; }
    }
    if (o.disableWait) break;
    await new Promise((r) => setTimeout(r, Math.min(100, Math.max(10, Math.floor(timeoutMs / 20)))));
  }
  if (!ok) {
    logDaemon(root, 'error', 'ensure_daemon_failed', { spawned_pid: spawnedPid, error: spawned && spawned.error || 'heartbeat_not_written_within_timeout', timeout_ms: timeoutMs });
    return { ok: false, running: false, started: false, pid: spawnedPid, error: spawned && spawned.error || 'heartbeat_not_written_within_timeout', timeout_ms: timeoutMs, cfg };
  }
  logDaemon(root, 'info', 'ensure_daemon_ok', { pid: lastHb.pid, spawned_pid: spawnedPid, heartbeat_at: lastHb.last_heartbeat_at, recovery_ms: timeoutMs - (deadline - Date.now()) });
  return { ok: true, running: true, started: true, pid: lastHb.pid, heartbeat_at: lastHb.last_heartbeat_at, cfg };
}

function startHostWatchdog(root, opts) {
  const o = opts || {};
  const cfg = o.cfg || loadDaemonConfig(root);
  if (!cfg.enabled) return { ok: true, disabled: true, stop: () => {} };
  let stopped = false;
  let timer = null;
  let consecutiveFailures = 0;
  let detecting = false;
  const checkOnce = async () => {
    if (stopped || detecting) return;
    detecting = true;
    try {
      const now = nowMs(o);
      const stt = readDaemonStatus(root, { cfg, now, identityOpts: o.identityOpts, checkIdentity: o.checkIdentity });
      if (stt.running) { if (consecutiveFailures) { consecutiveFailures = 0; writeHostStatus(root, { consecutive_failures: 0, recovery_failed: false, last_ok_at: iso(now) }); } return; }
      if (!stt.heartbeat_fresh && stt.process_alive !== true) {
        const detectedAt = Date.now();
        logDaemon(root, 'warn', 'host_watchdog_detected_daemon_dead', { heartbeat_age_ms: stt.heartbeat_age_ms, threshold_ms: cfg.daemonHeartbeatMissMs, process_alive: stt.process_alive, process_reason: stt.process_reason });
        const res = await ensureDaemon(root, Object.assign({}, o, { cfg, parentPid: process.pid }));
        if (res.ok) {
          const recoveryMs = Date.now() - detectedAt;
          const withinLimit = recoveryMs <= cfg.daemonHeartbeatMissMs + cfg.ensureTimeoutMs;
          consecutiveFailures = 0;
          writeHostStatus(root, { consecutive_failures: 0, recovery_failed: false, last_ok_at: iso(Date.now()), last_recovery_ms: recoveryMs, within_limit: withinLimit, threshold_ms: cfg.daemonHeartbeatMissMs, ensure_timeout_ms: cfg.ensureTimeoutMs });
          logDaemon(root, 'info', 'host_watchdog_recovered', { recovery_ms: recoveryMs, within_limit: withinLimit, pid: res.pid });
        } else {
          consecutiveFailures++;
          const failed = consecutiveFailures >= (cfg.maxRecoverFailures || 3);
          writeHostStatus(root, { consecutive_failures: consecutiveFailures, recovery_failed: failed, last_failure_at: iso(Date.now()), last_error: res.error || 'ensure_failed', threshold_ms: cfg.daemonHeartbeatMissMs, ensure_timeout_ms: cfg.ensureTimeoutMs });
          logDaemon(root, 'error', 'host_watchdog_recover_failed', { consecutive_failures: consecutiveFailures, recovery_failed: failed, error: res.error || 'ensure_failed' });
        }
      }
    } finally { detecting = false; }
  };
  const ensureStart = o.noInitialEnsure ? Promise.resolve({ ok: true, skipped: true }) : ensureDaemon(root, Object.assign({}, o, { cfg, parentPid: process.pid })).catch((e) => ({ ok: false, error: e.message }));
  timer = setInterval(() => { checkOnce().catch(() => {}); }, cfg.intervalMs);
  if (timer.unref) timer.unref();
  return {
    ok: true, startPromise: ensureStart, checkOnce,
    stop: () => { stopped = true; if (timer) clearInterval(timer); }
  };
}

// ---------------- CLI / daemon process ----------------
function parseArgs(argv) {
  const a = { project: null, ensure: false, once: false, run: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--ensure') a.ensure = true;
    else if (s === '--once') a.once = true;
    else if (s === '--run') a.run = true;
    else if (s === '--json') a.json = true;
    else if (s === '--project') { const v = argv[i + 1]; if (!v || /^--/.test(v)) return { error: 'missing_value:--project' }; a.project = v; i++; }
    else return { error: 'unknown_option:' + s };
  }
  return a;
}
async function runDaemonProcess(root, opts) {
  const o = opts || {};
  const cfg = loadDaemonConfig(root);
  if (!cfg.enabled) { process.stderr.write('值班器未启用（daemon.enabled=false）\n'); return 0; }
  const lock = acquireDaemonLock(root, o);
  if (!lock.ok) {
    if (lock.error === 'already_running') { process.stderr.write('值班器已在运行（pid=' + (lock.lock && lock.lock.pid) + '），单实例锁复用\n'); return 0; }
    process.stderr.write('值班器启动失败：' + lock.error + '\n'); return 1;
  }
  DAEMON_STOP = false;
  const startedAt = Date.now();
  const parentPid = Number(process.env.SA_DAEMON_PARENT_PID || o.parentPid || 0) || null;
  logDaemon(root, 'info', 'daemon_started', { pid: process.pid, token: lock.token, interval_ms: cfg.intervalMs, idle_interval_ms: cfg.idleIntervalMs, heartbeat_miss_ms: cfg.daemonHeartbeatMissMs, parent_pid: parentPid });
  const baseHb = { pid: process.pid, process_start: lock.lock.process_start, started_at: iso(startedAt), state: 'starting', last_heartbeat_at: iso(Date.now()), last_scan_at: null, cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: '启动中' };
  writeHeartbeat(root, baseHb);
  let hbCount = 0;
  const hbTimer = setInterval(() => {
    try {
      const hb = readHeartbeat(root) || {};
      writeHeartbeat(root, Object.assign({}, hb, { pid: process.pid, process_start: lock.lock.process_start, started_at: iso(startedAt), last_heartbeat_at: iso(Date.now()), heartbeat_count: ++hbCount }));
    } catch (e) { logDaemon(root, 'error', 'heartbeat_write_failed', { error: e.message }); }
  }, cfg.intervalMs);
  if (hbTimer.unref) hbTimer.unref();
  let stopped = false;
  async function cleanup(sig) {
    if (stopped) return; stopped = true; DAEMON_STOP = true;
    clearInterval(hbTimer);
    try { const hb = readHeartbeat(root) || {}; writeHeartbeat(root, Object.assign({}, hb, { state: 'stopped', stopped_at: iso(Date.now()), stop_signal: sig || 'stop' })); } catch (_) {}
    releaseDaemonLock(root, lock.token);
    logDaemon(root, 'info', 'daemon_stopped', { signal: sig || 'stop', pid: process.pid });
  }
  process.on('SIGTERM', () => { cleanup('SIGTERM').then(() => process.exit(0)); });
  process.on('SIGINT', () => { cleanup('SIGINT').then(() => process.exit(0)); });
  process.on('exit', () => { try { if (!stopped) { releaseDaemonLock(root, lock.token); } } catch (_) {} });
  let lastActive = 0;
  let firstTick = true;
  while (!DAEMON_STOP) {
    // 工作台父进程关闭 => 值班器随之退出，避免孤儿
    if (parentPid) {
      let pidOk = null;
      try { const id = st.checkProcessIdentity(parentPid, null, o.identityOpts || {}); pidOk = id.alive; } catch (_) { pidOk = null; }
      if (pidOk === false) { logDaemon(root, 'info', 'daemon_exit_parent_gone', { parent_pid: parentPid }); await cleanup('parent_gone'); break; }
    }
    try {
      const res = await runTickOnce(root, { startup: firstTick, awaitDispatch: false, entryTimeoutMs: cfg.entryTimeoutMs, parentPid });
      firstTick = false;
      lastActive = res.activeCount || 0;
      if (res && res.idle) {
        const hb = readHeartbeat(root) || {};
        writeHeartbeat(root, Object.assign({}, hb, { state: 'idle', last_heartbeat_at: iso(Date.now()), summary: '空闲保活（全部归档）' }));
      }
      const hb = readHeartbeat(root) || {};
      writeHeartbeat(root, Object.assign({}, hb, { pid: process.pid, process_start: lock.lock.process_start, started_at: iso(startedAt), last_heartbeat_at: iso(Date.now()), heartbeat_count: ++hbCount }));
    } catch (e) { logDaemon(root, 'error', 'daemon_tick_error', { error: e && e.message || String(e) }); }
    const wait = lastActive > 0 ? cfg.intervalMs : cfg.idleIntervalMs;
    await new Promise((r) => setTimeout(r, wait));
  }
  await cleanup('loop_end');
  return 0;
}

async function main(argv) {
  const args = parseArgs(argv || []);
  if (args.error) { process.stderr.write('用法错误：' + args.error + '\n用法：node relay/secretary-daemon.js [--project <根>] [--ensure|--once|--run] [--json]\n'); return 2; }
  const root = args.project ? path.resolve(args.project) : path.resolve(__dirname, '..');
  if (args.ensure) {
    const res = await ensureDaemon(root, {});
    if (args.json) process.stdout.write(JSON.stringify({ ok: res.ok, running: res.running, started: !!res.started, already: !!res.already, pid: res.pid || null, error: res.error || null, threshold_ms: res.cfg && res.cfg.daemonHeartbeatMissMs }) + '\n');
    else process.stdout.write((res.ok ? (res.already ? '值班器已在运行（pid=' + res.pid + '，心跳正常）' : '值班器已启动（pid=' + (res.pid || '未知') + '，heartbeat 已写）') : ('值班器启动失败：' + (res.error || '未知原因'))) + '\n');
    return res.ok ? 0 : 1;
  }
  if (args.once) {
    const cfg = loadDaemonConfig(root);
    const lock = acquireDaemonLock(root, {});
    if (!lock.ok && lock.error === 'already_running') { process.stderr.write('值班器已在运行，--once 不重复启动\n'); return 0; }
    try {
      writeHeartbeat(root, { pid: process.pid, process_start: lock.lock && lock.lock.process_start || null, started_at: iso(Date.now()), state: 'running', last_heartbeat_at: iso(Date.now()), cfg: { intervalMs: cfg.intervalMs, idleIntervalMs: cfg.idleIntervalMs, daemonHeartbeatMissMs: cfg.daemonHeartbeatMissMs }, summary: '运行中' });
      const res = await runTickOnce(root, { startup: true, awaitDispatch: true });
      if (res.dispatches && res.dispatches.length) await Promise.all(res.dispatches);
      const out = { ok: !!res.ok, idle: !!res.idle, activeCount: res.activeCount, degraded: !!res.degraded, alerts: res.alerts || [], triggers: res.triggers || [] };
      process.stdout.write((args.json ? JSON.stringify(out) : ('值班器单拍完成：任务 ' + out.activeCount + ' 个，触发 ' + out.triggers.length + ' 组' + (out.degraded ? '；降级：' + out.alerts.join('、') : ''))) + '\n');
      return 0;
    } finally { releaseDaemonLock(root, lock.ok ? lock.token : ''); }
  }
  if (args.run) return runDaemonProcess(root, {});
  // 默认也运行常驻（等价 --run）
  return runDaemonProcess(root, {});
}

module.exports = {
  STATE_SCHEMA, DEFAULT_DAEMON_CFG,
  loadDaemonConfig, daemonPaths, logDaemon, acquireDaemonLock, releaseDaemonLock, readDaemonLock,
  writeHeartbeat, readHeartbeat, readHostStatus, writeHostStatus,
  emptyState, readStateFile, rebuildFingerprints, loadStateOrRebuild, persistState,
  recordDegradedState, mergeDegraded, cleanupDegraded, nextStampMs, handleCursorWriteFail, handleWaitDispatch,
  collectTriggers, collectLostTriggers, progressSignature, runTickOnce, dispatchTask,
  manualConfirm, autoResumeIfProgressed, readDaemonStatus, ensureDaemon, startHostWatchdog,
  defaultEntryRunnerAsync, parseArgs, main, identityCheck
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    try { process.stderr.write('[secretary-daemon] 失败：' + (e && e.message || e) + '\n'); } catch (_) {}
    process.exitCode = 1;
  });
}