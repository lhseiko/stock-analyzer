// 第142条：Muse 电脑端小帮手的工作台后台托管器（A 方案）
// - 隐藏 spawn helper.js、单实例锁（N-1 原子发布）、takeover 互斥与崩溃残留回收（N-2）、看门狗。
// - 不改白名单/派活/138-140 判定；不写 OS 服务/计划任务；不新增网络监听；0 业务模型调用。
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const aiState = require('../ai-state');

const DEFAULT_HELPER_CFG = {
  enabled: true,
  intervalMs: 10000,
  ensureTimeoutMs: 12000
};
const TAKEOVER_STALE_MS = 15000;
const MAX_TAKEOVER_RETRIES = 3;
const LOCK_BASENAME = 'helper.lock';
const TAKEOVER_BASENAME = 'helper.lock.takeover';
const LOG_BASENAME = 'supervisor.log';

function helperPaths(root) {
  const r = path.resolve(String(root || path.join(__dirname, '..', '..')));
  const base = path.join(r, 'relay', 'muse-bridge');
  return {
    root: r,
    base,
    helper: path.join(base, 'helper.js'),
    lock: path.join(base, LOCK_BASENAME),
    takeover: path.join(base, TAKEOVER_BASENAME),
    log: path.join(base, LOG_BASENAME),
    config: path.join(r, 'relay', 'secretary.config.json')
  };
}
function helperLockPath(root) { return helperPaths(root).lock; }
function takeoverPath(root) { return helperPaths(root).takeover; }

function safeReadRaw(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const st = fs.statSync(file);
    return { exists: true, raw, stat: { mtimeMs: st.mtimeMs, size: st.size, mtime: st.mtime } };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false };
    return { exists: false, readError: e && e.message ? String(e.message) : String(e) };
  }
}
function sameSnapshot(a, b) {
  return !!(a && b && a.exists && b.exists && a.raw === b.raw && a.stat && b.stat &&
    a.stat.mtimeMs === b.stat.mtimeMs && a.stat.size === b.stat.size);
}
function randomToken() { return crypto.randomBytes(12).toString('hex'); }
function nowIso() { return new Date().toISOString(); }

function logSupervisor(root, level, event, data) {
  try {
    const p = helperPaths(root);
    fs.mkdirSync(p.base, { recursive: true });
    const rec = Object.assign({ ts: nowIso(), level: level || 'info', event: event || 'event' }, data || {});
    fs.appendFileSync(p.log, JSON.stringify(rec) + '\r\n', 'utf8');
  } catch (_) { /* 记日志失败不影响主流程 */ }
}

function loadHelperConfig(root) {
  let raw = {};
  let corrupt = false;
  try {
    const p = helperPaths(root);
    const fallback = path.join(__dirname, '..', 'secretary.config.json');
    const src = fs.existsSync(p.config) ? p.config : fallback;
    raw = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, 'utf8')) : {};
  } catch (e) {
    corrupt = true;
    raw = {};
  }
  const rh = raw && typeof raw === 'object' && raw.helper && typeof raw.helper === 'object' ? raw.helper : {};
  // 只认显式白名单字段；有意不接收/不暴露 lockStaleMs（第142条）
  const cfg = {
    enabled: rh.enabled === false ? false : true,
    intervalMs: Number(rh.intervalMs) > 0 ? Number(rh.intervalMs) : DEFAULT_HELPER_CFG.intervalMs,
    ensureTimeoutMs: Number(rh.ensureTimeoutMs) > 0 ? Number(rh.ensureTimeoutMs) : DEFAULT_HELPER_CFG.ensureTimeoutMs,
    configCorrupt: corrupt,
    configPath: helperPaths(root).config
  };
  if (process.env.SA_NO_MUSE_HELPER === '1') cfg.enabled = false;
  return cfg;
}

function readHelperLock(root) {
  const p = helperPaths(root);
  const snap = safeReadRaw(p.lock);
  if (!snap.exists) return { exists: false, valid: false, corrupt: false, lockPath: p.lock, ...(snap.readError ? { readError: snap.readError } : {}) };
  let payload = null;
  let parseOk = false;
  try { payload = JSON.parse(snap.raw); parseOk = !!(payload && typeof payload === 'object' && Number(payload.pid) > 0); } catch (_) { parseOk = false; }
  return {
    exists: true, valid: parseOk, corrupt: !parseOk, raw: snap.raw, stat: snap.stat,
    payload: parseOk ? payload : null, lockPath: p.lock
  };
}

function checkIdentity(pid, processStart, opts) {
  const o = opts || {};
  try {
    if (typeof o.checkIdentity === 'function') return o.checkIdentity(pid, processStart, o.identityOpts);
    return aiState.checkProcessIdentity(pid, processStart, o.identityOpts);
  } catch (e) {
    return { alive: null, reason: 'identity_check_exception:' + (e && e.message || e) };
  }
}

function readHelperStatus(root, opts) {
  const o = opts || {};
  const lock = readHelperLock(root);
  if (!lock.exists) {
    return { state: 'stale', running: false, identityUnknown: false, pid: null, process_alive: false, reason: 'lock_missing', lock };
  }
  if (!lock.valid) {
    return { state: 'stale', running: false, identityUnknown: false, pid: null, process_alive: false, corrupt: true, reason: 'lock_corrupt', lock };
  }
  const ident = checkIdentity(lock.payload.pid, lock.payload.process_start, o);
  const alive = ident && (ident.alive === true || ident.alive === false) ? ident.alive : null;
  if (alive === true) {
    return { state: 'running', running: true, identityUnknown: false, pid: lock.payload.pid, process_alive: true, reason: (ident && ident.reason) || 'same_process', lock };
  }
  if (alive === null) {
    return { state: 'identityUnknown', running: false, identityUnknown: true, pid: lock.payload.pid, process_alive: null, reason: (ident && ident.reason) || 'unknown', lock };
  }
  return { state: 'stale', running: false, identityUnknown: false, pid: lock.payload.pid, process_alive: false, reason: (ident && ident.reason) || 'dead', lock };
}

function mkdirForLock(root) { fs.mkdirSync(helperPaths(root).base, { recursive: true }); }

// N-1：完整 payload 写同目录唯一临时文件 -> fsync -> linkSync 原子发布；绝不经 openSync(lockPath,'wx') 先建空锁
function publishHelperLock(root, payload) {
  mkdirForLock(root);
  const lockPath = helperLockPath(root);
  const tmp = path.join(path.dirname(lockPath), 'helper.lock.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'));
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    try {
      fs.linkSync(tmp, lockPath);
      return { ok: true, lockPath };
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, eexist: true, error: 'lock_exists' };
      throw e;
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    if (created) { try { fs.unlinkSync(tmp); } catch (_) {} }
  }
}

function acquireTakeoverMutex(root, opts) {
  const o = opts || {};
  mkdirForLock(root);
  const tp = takeoverPath(root);
  const token = o.token || randomToken();
  const payload = {
    pid: Number(o.pid > 0 ? o.pid : process.pid),
    process_start: o.processStart !== undefined ? o.processStart : null,
    token,
    ts: typeof o.now === 'function' ? o.now() : Date.now()
  };
  const tryCreate = () => {
    const raw = JSON.stringify(payload);
    let fd = null;
    try {
      fd = fs.openSync(tp, 'wx', 0o600);
      try { fs.writeFileSync(fd, raw, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); fd = null; }
      return { ok: true, token, takeoverPath: tp, payload };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
      if (e && e.code === 'EEXIST') return { ok: false, eexist: true };
      throw e;
    }
  };
  const first = tryCreate();
  if (first.ok) return first;
  if (!first.eexist) return { ok: false, error: 'takeover_create_failed' };

  // EEXIST：读身份；活/未知持有者绝不删
  const snap = safeReadRaw(tp);
  if (!snap.exists) return tryCreate(); // 刚消失，允许再抢一次
  let old = null; let oldValid = false;
  try { old = JSON.parse(snap.raw); oldValid = !!(old && typeof old === 'object' && Number(old.pid) > 0); } catch (_) { oldValid = false; }
  let shouldReclaim = false;
  let staleKind = '';
  if (oldValid) {
    const ident = checkIdentity(old.pid, old.process_start || null, o);
    const alive = ident && (ident.alive === true || ident.alive === false) ? ident.alive : null;
    if (alive === true || alive === null) {
      logSupervisor(root, 'info', 'takeover_mutex_busy', { holderPid: old.pid, alive, reason: ident && ident.reason || null, token: old.token || null });
      return { ok: false, error: 'lock_busy', holderPid: old.pid, alive };
    }
    shouldReclaim = true; staleKind = 'dead_holder';
  } else {
    const now = typeof o.now === 'function' ? o.now() : Date.now();
    const age = now - Number(snap.stat && snap.stat.mtimeMs || 0);
    if (age <= TAKEOVER_STALE_MS) {
      logSupervisor(root, 'info', 'takeover_mutex_busy', { holderPid: null, corrupt: true, ageMs: age, staleMs: TAKEOVER_STALE_MS });
      return { ok: false, error: 'lock_busy', corrupt: true, ageMs: age };
    }
    const snap2 = safeReadRaw(tp);
    if (!sameSnapshot(snap, snap2)) return { ok: false, error: 'lock_busy', changedDuringCheck: true };
    shouldReclaim = true; staleKind = 'stale_corrupt';
  }
  if (!shouldReclaim) return { ok: false, error: 'lock_busy' };

  // 在互斥保护下：先原子 rename 为唯一 .takeover.stale-*，再 wx 独占发布自己的 takeover
  const stalePath = path.join(path.dirname(tp), 'helper.lock.takeover.stale-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'));
  try { fs.renameSync(tp, stalePath); }
  catch (e) { return { ok: false, error: 'lock_busy', renameError: e && e.message || String(e) }; }
  const second = tryCreate();
  if (second.ok) {
    try { fs.unlinkSync(stalePath); } catch (_) {}
    logSupervisor(root, 'info', 'takeover_mutex_takeover', {
      oldPid: oldValid ? old.pid : null, oldToken: oldValid ? old.token || null : null,
      oldTs: oldValid ? old.ts || null : null, kind: staleKind, newToken: token
    });
    return second;
  }
  // 创建时再 EEXIST：清理自己挪走的 stale 副本并返回 lock_busy，不删对方文件
  try { fs.unlinkSync(stalePath); } catch (_) {}
  return { ok: false, error: 'lock_busy', raced: true };
}

function releaseTakeoverMutex(root, token) {
  if (!token) return false;
  try {
    const tp = takeoverPath(root);
    const snap = safeReadRaw(tp);
    if (!snap.exists) return false;
    let old = null;
    try { old = JSON.parse(snap.raw); } catch (_) { return false; }
    if (!old || old.token !== token) return false;
    fs.unlinkSync(tp);
    return true;
  } catch (_) { return false; }
}

function releaseHelperLock(root, token) {
  if (!token) return false;
  try {
    const lp = helperLockPath(root);
    const snap = safeReadRaw(lp);
    if (!snap.exists) return false;
    let payload = null;
    try { payload = JSON.parse(snap.raw); } catch (_) { return false; }
    if (!payload || payload.token !== token) return false;
    fs.unlinkSync(lp);
    return true;
  } catch (_) { return false; }
}

function acquireHelperLock(root, opts) {
  const o = opts || {};
  const pid = Number(o.pid > 0 ? o.pid : process.pid);
  const token = o.token || randomToken();
  let processStart = o.processStart;
  const parentPidRaw = o.parentPid !== undefined ? o.parentPid : (process.env.SA_HELPER_PARENT_PID ? Number(process.env.SA_HELPER_PARENT_PID) : null);
  const parentPid = Number(parentPidRaw) > 0 ? Number(parentPidRaw) : null;
  let payload = null;
  const buildPayload = () => {
    if (payload) return payload;
    if (processStart === undefined) {
      try { processStart = typeof o.getProcessStartTime === 'function' ? o.getProcessStartTime(pid) : aiState.getProcessStartTime(pid); }
      catch (_) { processStart = null; }
    }
    if (!processStart) {
      logSupervisor(root, 'warn', 'helper_lock_null_start', { pid, process_start_null: true });
    }
    payload = {
      pid,
      process_start: processStart || null,
      token,
      started_at: nowIso(),
      parent_pid: parentPid
    };
    return payload;
  };
  const buildStaleCopy = () => path.join(path.dirname(helperLockPath(root)), 'helper.lock.stale-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'));

  for (let attempt = 1; attempt <= MAX_TAKEOVER_RETRIES; attempt++) {
    const snap = readHelperLock(root);
    if (!snap.exists) {
      const pub = publishHelperLock(root, buildPayload());
      if (pub.ok) return { ok: true, token, pid, payload, lockPath: pub.lockPath, attempts: attempt };
      if (pub.eexist) continue;
      return { ok: false, error: pub.error || 'publish_failed', pid };
    }
    if (snap.valid) {
      const ident = checkIdentity(snap.payload.pid, snap.payload.process_start, o);
      const alive = ident && (ident.alive === true || ident.alive === false) ? ident.alive : null;
      if (alive === true) {
        logSupervisor(root, 'info', 'already_running', { pid: snap.payload.pid, reason: ident.reason || 'alive' });
        return { ok: false, error: 'already_running', running: true, pid: snap.payload.pid };
      }
      if (alive === null) {
        logSupervisor(root, 'warn', 'identity_unknown', { pid: snap.payload.pid, reason: ident && ident.reason || 'unknown' });
        return { ok: false, error: 'identity_unknown', pid: snap.payload.pid };
      }
    }
    // 已有锁：死进程或损坏 -> 必须经受控互斥接管
    const tk = acquireTakeoverMutex(root, { pid, token: randomToken(), processStart, now: o.now, checkIdentity: o.checkIdentity, identityOpts: o.identityOpts });
    if (!tk.ok) {
      logSupervisor(root, 'warn', 'lock_busy', { error: tk.error || 'lock_busy', holderPid: tk.holderPid || null });
      return { ok: false, error: tk.error || 'lock_busy', holderPid: tk.holderPid || null };
    }
    try {
      const re = readHelperLock(root);
      if (!re.exists) {
        // 锁在接管期间消失：直接尝试发布，不删/不动任何未知文件
        const newPayload = buildPayload();
        const pub = publishHelperLock(root, newPayload);
        if (pub.ok) return { ok: true, token, pid, payload: newPayload, lockPath: pub.lockPath, attempts: attempt };
        if (pub.eexist) continue;
        return { ok: false, error: pub.error || 'publish_failed', pid };
      }
      if (!sameSnapshot(snap, re)) {
        // 接管期间锁变化：放弃本次，外层重读重判（最多3次）
        continue;
      }
      if (re.valid) {
        const ident2 = checkIdentity(re.payload.pid, re.payload.process_start, o);
        const alive2 = ident2 && (ident2.alive === true || ident2.alive === false) ? ident2.alive : null;
        if (alive2 === true) return { ok: false, error: 'already_running', running: true, pid: re.payload.pid };
        if (alive2 === null) return { ok: false, error: 'identity_unknown', pid: re.payload.pid };
      }
      // 受控互斥内且 raw/stat 稳定一致：把旧主锁 rename 成唯一 .stale-* 留档，再原子发布新主锁
      const stalePath = buildStaleCopy();
      fs.renameSync(helperLockPath(root), stalePath);
      logSupervisor(root, 'info', 'helper_lock_takeover', {
        oldPid: re.valid ? re.payload.pid : null,
        oldToken: re.valid ? re.payload.token || null : null,
        oldProcessStart: re.valid ? re.payload.process_start || null : null,
        oldStartedAt: re.valid ? re.payload.started_at || null : null,
        corrupt: !re.valid,
        stalePath: path.basename(stalePath),
        newPid: pid,
        attempt
      });
      const publishedPayload = buildPayload();
      const pub = publishHelperLock(root, publishedPayload);
      if (pub.ok) {
        try { fs.unlinkSync(stalePath); } catch (_) {}
        return { ok: true, token, pid, payload: publishedPayload, lockPath: pub.lockPath, attempts: attempt, takeover: true };
      }
      // 第三方抢先创建了新锁：不得删 helper.lock 本体，清理自己的 stale 副本后重读重判
      try { fs.unlinkSync(stalePath); } catch (_) {}
      if (pub.eexist) continue;
      return { ok: false, error: pub.error || 'publish_failed', pid };
    } finally {
      releaseTakeoverMutex(root, tk.token);
    }
  }
  logSupervisor(root, 'warn', 'lock_busy', { error: 'lock_busy', retries: MAX_TAKEOVER_RETRIES });
  return { ok: false, error: 'lock_busy', retries: MAX_TAKEOVER_RETRIES };
}

function defaultSpawnHelper(root, opts) {
  const o = opts || {};
  const p = helperPaths(root);
  const parentPid = Number(o.parentPid) > 0 ? Number(o.parentPid) : process.pid;
  const args = [p.helper];
  const options = {
    cwd: p.root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: Object.assign({}, process.env, {
      SA_HELPER_ROOT: p.root,
      SA_HELPER_PARENT_PID: String(parentPid)
    })
  };
  const spawnFn = typeof o.spawn === 'function' ? o.spawn : cp.spawn;
  const child = spawnFn(process.execPath, args, options);
  let exitCode = null;
  let spawnError = null;
  if (child && typeof child.once === 'function') {
    child.once('exit', (code) => { exitCode = code; });
    child.once('error', (e) => { spawnError = e && e.message ? String(e.message) : String(e); });
  }
  if (child && typeof child.unref === 'function') child.unref();
  return {
    pid: child && child.pid ? child.pid : null,
    child,
    execPath: process.execPath,
    args,
    spawnOptions: options,
    unrefCalled: !!(child && typeof child.unref === 'function'),
    getExitCode: () => exitCode,
    getSpawnError: () => spawnError
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function ensureHelper(root, opts) {
  const o = opts || {};
  const cfg = o.cfg || loadHelperConfig(root);
  if (process.env.SA_NO_MUSE_HELPER === '1' || !cfg.enabled) {
    return { ok: true, running: false, disabled: true, reason: 'helper_disabled', cfg };
  }
  const stt = readHelperStatus(root, { checkIdentity: o.checkIdentity, identityOpts: o.identityOpts });
  if (stt.state === 'running') {
    logSupervisor(root, 'info', 'already_running', { pid: stt.pid, reason: stt.reason });
    return { ok: true, running: true, already: true, pid: stt.pid, reason: 'already_running', status: stt, cfg };
  }
  if (stt.state === 'identityUnknown') {
    logSupervisor(root, 'warn', 'identity_unknown', { pid: stt.pid, reason: stt.reason });
    return { ok: false, running: false, error: 'identity_unknown', pid: stt.pid, reason: stt.reason, status: stt, cfg };
  }

  const timeoutMs = Number(o.ensureTimeoutMs) > 0 ? Number(o.ensureTimeoutMs) : cfg.ensureTimeoutMs;
  const parentPid = Number(o.parentPid) > 0 ? Number(o.parentPid) : process.pid;
  let spawned = null;
  try {
    if (typeof o.spawnHelper === 'function') spawned = o.spawnHelper(root, { parentPid });
    else spawned = defaultSpawnHelper(root, { parentPid, spawn: o.spawn });
  } catch (e) {
    const err = e && e.message ? String(e.message) : String(e);
    logSupervisor(root, 'error', 'ensure_helper_failed', { childPid: null, exitCode: null, lastState: 'spawn_threw', error: err, timeoutMs });
    return { ok: false, running: false, error: 'spawn_failed:' + err, childPid: null, cfg };
  }
  const childPid = spawned && spawned.pid ? spawned.pid : null;
  if (!childPid) {
    const spErr = spawned && typeof spawned.getSpawnError === 'function' ? spawned.getSpawnError() : null;
    logSupervisor(root, 'error', 'ensure_helper_failed', { childPid: null, exitCode: null, lastState: stt.state, error: spErr || 'spawn_no_pid', timeoutMs });
    return { ok: false, running: false, error: spErr || 'spawn_no_pid', childPid: null, cfg };
  }
  logSupervisor(root, 'info', 'ensure_helper_spawned', { childPid, parentPid, timeoutMs });
  const deadline = Date.now() + timeoutMs;
  let lastLockState = stt.state;
  let lastExitCode = null;
  while (Date.now() <= deadline) {
    const lock = readHelperLock(root);
    if (lock.valid && lock.payload && Number(lock.payload.pid) === Number(childPid)) {
      logSupervisor(root, 'info', 'ensure_helper_started', { childPid, pid: childPid, token: lock.payload.token || null });
      return { ok: true, running: true, started: true, pid: childPid, lock: lock.payload, cfg };
    }
    lastLockState = !lock.exists ? 'lock_missing' : (!lock.valid ? 'lock_corrupt' : 'lock_other_pid');
    lastExitCode = spawned && typeof spawned.getExitCode === 'function' ? spawned.getExitCode() : null;
    const spErr = spawned && typeof spawned.getSpawnError === 'function' ? spawned.getSpawnError() : null;
    if (spErr) {
      logSupervisor(root, 'error', 'ensure_helper_failed', { childPid, exitCode: lastExitCode, lastState: lastLockState, error: spErr, timeoutMs });
      return { ok: false, running: false, error: 'spawn_error:' + spErr, childPid, exitCode: lastExitCode, cfg };
    }
    if (lastExitCode !== null && lastExitCode !== undefined) {
      logSupervisor(root, 'error', 'ensure_helper_failed', { childPid, exitCode: lastExitCode, lastState: lastLockState, error: 'child_exited_before_lock', timeoutMs });
      return { ok: false, running: false, error: 'child_exited_before_lock', childPid, exitCode: lastExitCode, cfg };
    }
    if (o.disableWait) break;
    await sleep(100);
  }
  logSupervisor(root, 'error', 'ensure_helper_failed', {
    childPid, exitCode: lastExitCode, lastState: lastLockState,
    lastSummary: 'identity_unknown/already_running/lock_busy 均未在超时内确认新锁', error: 'helper_lock_not_acquired', timeoutMs
  });
  return { ok: false, running: false, error: 'helper_lock_not_acquired', childPid, exitCode: lastExitCode, lastState: lastLockState, timeoutMs, cfg };
}

function startHelperWatchdog(root, opts) {
  const o = opts || {};
  const cfg = o.cfg || loadHelperConfig(root);
  if (process.env.SA_NO_MUSE_HELPER === '1' || !cfg.enabled) {
    return { ok: true, disabled: true, stop: () => {} };
  }
  let stopped = false;
  let timer = null;
  let consecutiveFailures = 0;
  let detecting = false;
  const checkOnce = async () => {
    if (stopped || detecting) return { ok: true, skipped: true };
    detecting = true;
    try {
      const stt = readHelperStatus(root, { checkIdentity: o.checkIdentity, identityOpts: o.identityOpts });
      if (stt.state === 'running') {
        if (consecutiveFailures) {
          consecutiveFailures = 0;
          logSupervisor(root, 'info', 'host_helper_watchdog_recovered', { pid: stt.pid, via: 'observed_running' });
        }
        return { ok: true, running: true, pid: stt.pid, state: stt.state };
      }
      if (stt.state === 'identityUnknown') {
        logSupervisor(root, 'warn', 'watchdog_identity_unknown', { pid: stt.pid, reason: stt.reason });
        return { ok: false, error: 'identity_unknown', pid: stt.pid, state: stt.state };
      }
      const detectedAt = Date.now();
      logSupervisor(root, 'warn', 'host_helper_watchdog_detected_dead', {
        pid: stt.pid || null, reason: stt.reason || null, state: stt.state, corrupt: !!stt.corrupt
      });
      const res = await ensureHelper(root, Object.assign({}, o, { cfg, parentPid: o.parentPid || process.pid }))
        .catch((e) => ({ ok: false, error: e && e.message ? String(e.message) : String(e) }));
      if (res && res.ok) {
        consecutiveFailures = 0;
        const recoveryMs = Date.now() - detectedAt;
        logSupervisor(root, 'info', 'host_helper_watchdog_recovered', {
          pid: res.pid || null, childPid: res.childPid || res.pid || null, recoveryMs,
          withinLimit: recoveryMs <= cfg.intervalMs + cfg.ensureTimeoutMs
        });
        return res;
      }
      consecutiveFailures++;
      logSupervisor(root, 'error', 'host_helper_watchdog_recover_failed', {
        consecutiveFailures, error: res && res.error || 'ensure_failed',
        childPid: res && res.childPid || null, exitCode: res && res.exitCode !== undefined ? res.exitCode : null
      });
      return res || { ok: false, error: 'ensure_failed' };
    } catch (e) {
      consecutiveFailures++;
      logSupervisor(root, 'error', 'host_helper_watchdog_recover_failed', {
        consecutiveFailures, error: e && e.message ? String(e.message) : String(e), exception: true
      });
      return { ok: false, error: e && e.message ? String(e.message) : String(e) };
    } finally {
      detecting = false;
    }
  };
  const initial = o.noInitialEnsure ? Promise.resolve({ ok: true, skipped: true })
    : ensureHelper(root, Object.assign({}, o, { cfg, parentPid: o.parentPid || process.pid }))
      .catch((e) => ({ ok: false, error: e && e.message ? String(e.message) : String(e) }));
  timer = setInterval(() => { checkOnce().catch(() => {}); }, cfg.intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    ok: true,
    startPromise: initial,
    checkOnce,
    stop: () => { stopped = true; if (timer) clearInterval(timer); }
  };
}

module.exports = {
  DEFAULT_HELPER_CFG, TAKEOVER_STALE_MS, MAX_TAKEOVER_RETRIES,
  loadHelperConfig, helperPaths, helperLockPath, takeoverPath,
  readHelperLock, readHelperStatus, defaultSpawnHelper, ensureHelper, startHelperWatchdog,
  acquireHelperLock, releaseHelperLock, acquireTakeoverMutex, releaseTakeoverMutex,
  publishHelperLock, logSupervisor
};