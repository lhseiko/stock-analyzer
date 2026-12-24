'use strict';
// relay/ai-state.js — 第117条 运行态权威（每任务 outbox/ai-state.json）、单写者锁/CAS、全局 ai-locks 与开关矩阵
// 默认全关；任何自动推进都必须显式打开总开关 + 对应子开关。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const audit = require('./audit');

const SCHEMA = 'ai-consensus-ai-state/v1';
const WAKE_RUN_STATES = ['排队', '启动中', '执行任务中', '完成', '失败', '无回复待处理', '已取消'];
const TERMINAL_STATES = ['完成', '失败', '无回复待处理', '已取消'];
const AI_LOCK_SCHEMA = 'ai-consensus-ai-lock/v1';
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const DEFAULT_NO_REPLY_MS = 60 * 60 * 1000; // 60 分钟 T3
const DEFAULT_HEARTBEAT_MS = 5000;
const DEFAULT_T3_MARGIN_MS = 5 * 60 * 1000; // reclaim 阈值不得短于 T3+余量

function sha256(d) { return crypto.createHash('sha256').update(d).digest('hex'); }
function nowMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v) { const t = Date.parse(v); if (!Number.isNaN(t)) return t; }
  return Date.now();
}
function iso(v) { return new Date(nowMs(v)).toISOString(); }
function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

// ---------- 开关矩阵（M4） ----------
// master 关：所有自动推进子开关强制 false（禁止半开）；reportWrite 仍可写事件但标未消费。
function resolveSwitches(input) {
  const c = input || {};
  const master = c.master === true;
  const on = (k) => master && c[k] === true;
  return {
    master,
    reportWrite: c.reportWrite !== false,
    asyncDispatch: on('asyncDispatch'),
    implicitSummaryAsync: on('implicitSummaryAsync'),
    reportConsume: on('reportConsume'),
    t3Watchdog: on('t3Watchdog'),
    generatedViews: on('generatedViews'),
    derivedLedger: on('derivedLedger'),
    watchdogRecheckOnWake: on('watchdogRecheckOnWake')
  };
}
function switchesFromEnv(env) {
  const e = env || process.env;
  const flag = (k) => e[k] === '1' || e[k] === 'true';
  return resolveSwitches({
    master: flag('RELAY_117_ENABLED'),
    reportWrite: e.RELAY_117_REPORT_WRITE !== '0',
    asyncDispatch: flag('RELAY_117_ASYNC_DISPATCH'),
    implicitSummaryAsync: flag('RELAY_117_IMPLICIT_SUMMARY_ASYNC'),
    reportConsume: flag('RELAY_117_REPORT_CONSUME'),
    t3Watchdog: flag('RELAY_117_T3_WATCHDOG'),
    generatedViews: flag('RELAY_117_GENERATED_VIEWS'),
    derivedLedger: flag('RELAY_117_DERIVED_LEDGER'),
    watchdogRecheckOnWake: flag('RELAY_117_WATCHDOG_RECHECK_ON_WAKE')
  });
}

// 项目级持久化开关（用户批准启用后使用）：环境变量优先（逐项覆盖），其次 dialogue/.scheduler/relay-117.json；文件缺失/损坏 fail-closed 默认全关
const PROJECT_SWITCH_FILE = path.join('dialogue', '.scheduler', 'relay-117.json');
function loadProjectSwitches(projectRoot, env) {
  const e = env || process.env;
  const keys = {
    master: 'RELAY_117_ENABLED', reportWrite: 'RELAY_117_REPORT_WRITE', asyncDispatch: 'RELAY_117_ASYNC_DISPATCH',
    implicitSummaryAsync: 'RELAY_117_IMPLICIT_SUMMARY_ASYNC', reportConsume: 'RELAY_117_REPORT_CONSUME',
    t3Watchdog: 'RELAY_117_T3_WATCHDOG', generatedViews: 'RELAY_117_GENERATED_VIEWS',
    derivedLedger: 'RELAY_117_DERIVED_LEDGER', watchdogRecheckOnWake: 'RELAY_117_WATCHDOG_RECHECK_ON_WAKE'
  };
  let fileCfg = null;
  const file = projectRoot ? path.join(projectRoot, PROJECT_SWITCH_FILE) : null;
  if (file && exists(file)) {
    try {
      const o = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (o && typeof o === 'object' && !Array.isArray(o)) fileCfg = o;
    } catch (_) { fileCfg = null; }
  }
  const merged = {};
  for (const [k, envKey] of Object.entries(keys)) {
    if (e[envKey] !== undefined) {
      merged[k] = k === 'reportWrite' ? e[envKey] !== '0' : (e[envKey] === '1' || e[envKey] === 'true');
    } else if (fileCfg && Object.prototype.hasOwnProperty.call(fileCfg, k)) {
      merged[k] = fileCfg[k] === true;
    }
  }
  return resolveSwitches(merged);
}

// ---------- 每任务 ai-state ----------
function statePath(itemDir) { return path.join(itemDir, 'outbox', 'ai-state.json'); }
function emptyAiState(taskNo) {
  return { schema: SCHEMA, version: 0, task_no: String(taskNo || ''), updated_at: null, wakes: {} };
}
function loadAiState(itemDir, taskNo) {
  const f = statePath(itemDir);
  if (!exists(f)) return emptyAiState(taskNo);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error('ai_state_corrupt:' + e.message); }
  if (!doc || doc.schema !== SCHEMA) throw new Error('ai_state_bad_schema');
  if (!doc.wakes || typeof doc.wakes !== 'object' || Array.isArray(doc.wakes)) throw new Error('ai_state_bad_wakes');
  doc.version = Number.isFinite(doc.version) ? doc.version : 0;
  doc.task_no = String(doc.task_no || taskNo || '');
  return doc;
}
function saveAiStateAtomic(itemDir, state) {
  audit.writeAtomic(statePath(itemDir), JSON.stringify(state, null, 2));
  return state;
}
function releaseFileLock(lockPath, owner) {
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (info.owner === owner) fs.unlinkSync(lockPath);
    return true;
  } catch (_) { return false; }
}
function acquireFileLock(lockPath, owner, staleMs) {
  ensureDir(path.dirname(lockPath));
  const t = Date.now();
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ owner, time: t, pid: process.pid }));
    fs.closeSync(fd);
    return { ok: true, owner };
  } catch (e) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
    if (info && t - Number(info.time || 0) > (staleMs || 60000)) {
      try { fs.unlinkSync(lockPath); } catch (_) {}
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, JSON.stringify({ owner, time: Date.now(), tookOverStale: true }));
        fs.closeSync(fd);
        return { ok: true, owner, tookOverStale: true };
      } catch (e2) { return { ok: false, error: 'ai_state_lock_busy' }; }
    }
    return { ok: false, error: 'ai_state_lock_busy', holder: info };
  }
}

// 专用 ai-state.lock + version CAS 单写者协议：mutator(draft) 只能改自己 wake 的字段；
// opts.expectedVersion 冲突即返回 version_conflict（不覆盖）；opts.now 可注入假时钟。
function updateAiState(itemDir, opts, mutator) {
  const o = opts || {};
  const taskNo = o.task_no != null ? String(o.task_no) : '';
  const owner = o.owner || ('ai-state-' + process.pid);
  const lockPath = path.join(itemDir, 'outbox', 'ai-state.lock');
  const lock = acquireFileLock(lockPath, owner, o.lockStaleMs || 60000);
  if (!lock.ok) return { ok: false, error: lock.error || 'ai_state_lock_busy', holder: lock.holder || null };
  try {
    let cur;
    try { cur = loadAiState(itemDir, taskNo); } catch (e) { return { ok: false, error: e.message }; }
    if (o.expectedVersion !== undefined && o.expectedVersion !== null && cur.version !== o.expectedVersion) {
      return { ok: false, error: 'version_conflict', version: cur.version };
    }
    const draft = JSON.parse(JSON.stringify(cur));
    if (o.task_no != null) draft.task_no = String(o.task_no);
    draft.wakes = draft.wakes || {};
    const r = mutator ? mutator(draft) : null;
    if (r && r.abort) return { ok: false, error: r.error || 'aborted', version: cur.version };
    draft.schema = SCHEMA;
    draft.version = (cur.version || 0) + 1;
    draft.updated_at = iso(o.now !== undefined ? o.now : Date.now());
    saveAiStateAtomic(itemDir, draft);
    return { ok: true, state: draft, wake: (o.wake_id && draft.wakes[o.wake_id]) ? draft.wakes[o.wake_id] : null };
  } finally {
    releaseFileLock(lockPath, owner);
  }
}

// 写者只能操作自己的 wake：禁止覆盖其他 wake
function newWakeRecord(spec) {
  const s = spec || {};
  return {
    wake_id: s.wake_id, task_no: String(s.task_no || ''), agent: s.agent, role: s.role || null,
    reason: s.reason || null, line_no: s.line_no !== undefined ? s.line_no : null,
    attempt: s.attempt || 1, state: s.state || '排队',
    started_at: s.started_at || null,
    last_reply_at: s.last_reply_at || null,
    last_signal_at: s.last_signal_at || null,
    last_artifact_at: s.last_artifact_at || null,
    last_heartbeat_at: s.last_heartbeat_at || null,
    worker_pid: s.worker_pid || null,
    worker_started_at: s.worker_started_at || null,
    worker_exit_code: null,
    cli_started_at: null, startup_confirmed_at: null,
    card_issued_at: s.card_issued_at || null,
    updated_at: iso(s.now !== undefined ? s.now : Date.now()),
    terminal_reason: null, budget_deducted_at: null, event_consumed_at: null,
    implicit: !!s.implicit, meta: s.meta || null
  };
}
function isTerminalWake(state) { return TERMINAL_STATES.includes(state); }

function makeWakeId(spec) {
  const s = spec || {};
  const safe = (x) => String(x == null ? '' : x).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_');
  if (s.implicit) return 'w' + safe(s.task_no) + '-implicit-summary-' + safe(s.agent);
  const line = (s.line_no !== undefined && s.line_no !== null) ? ('L' + s.line_no) : 'L0';
  return 'w' + safe(s.task_no) + '-' + line + '-' + safe(s.agent) + '-' + safe(s.reason || 'task');
}

// 兼容 WAKE 7态与 ai-state 投影：只读解析，不改 WAKE 闭集
function wakeProjectionState(aiWake) {
  if (!aiWake) return '待接';
  if (aiWake.state === '排队' || aiWake.state === '启动中' || aiWake.state === '执行任务中') return '派发中';
  if (aiWake.state === '完成') return '已接';
  if (aiWake.state === '失败' || aiWake.state === '无回复待处理') return '失败';
  if (aiWake.state === '已取消') return '过期';
  return '择机';
}

// ---------- 进程身份（Windows PID 复用防护） ----------
function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
function getProcessStartTime(pid) {
  if (!pid || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + Number(pid) + ' -ErrorAction Stop).StartTime.ToUniversalTime().ToString("o")'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const s = String(out || '').trim();
      return s || null;
    }
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/' + Number(pid) + '/stat', 'utf8');
      const idx = stat.lastIndexOf(')');
      const fields = stat.slice(idx + 2).split(' ');
      const ticks = Number(fields[19]);
      const btime = Number((/^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8')) || [])[1] || 0);
      if (!Number.isFinite(ticks) || !btime) return null;
      return new Date((btime + ticks / 100) * 1000).toISOString();
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(Number(pid))], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    const t = Date.parse(String(out || '').trim());
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  } catch (_) { return null; }
}
// 返回 {alive:true|false|null, reason}；null=无法确认（不抢锁/不重派）
function checkProcessIdentity(pid, startedAt, opts) {
  const o = opts || {};
  if (!pid) return { alive: null, reason: 'no_pid' };
  const aliveFn = o.pidAlive || pidAlive;
  let aliveNow;
  try { aliveNow = aliveFn(pid); } catch (_) { aliveNow = null; }
  if (aliveNow === false) return { alive: false, reason: 'pid_dead' };
  if (aliveNow === null) return { alive: null, reason: 'pid_check_failed' };
  if (!startedAt) return { alive: true, reason: 'no_started_at' };
  const startFn = o.startTime || getProcessStartTime;
  let cur;
  try { cur = startFn(pid); } catch (_) { cur = null; }
  if (!cur) return { alive: null, reason: 'start_time_unavailable' };
  const a = Date.parse(startedAt); const b = Date.parse(cur);
  if (Number.isNaN(a) || Number.isNaN(b)) return { alive: null, reason: 'start_time_unparsable' };
  if (Math.abs(a - b) > 2000) return { alive: false, reason: 'pid_start_time_mismatch' };
  return { alive: true, reason: 'same_process' };
}

// ---------- 全局 ai-locks（M2/P2） ----------
function aiLocksDir(dialogueDir) { return path.join(dialogueDir, '.scheduler', 'ai-locks'); }
function aiLockPath(dialogueDir, agent) { return path.join(aiLocksDir(dialogueDir), String(agent) + '.json'); }
function readAiLock(dialogueDir, agent) {
  const f = aiLockPath(dialogueDir, agent);
  if (!exists(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return { corrupt: true }; }
}
function acquireAiLock(dialogueDir, spec, opts) {
  const s = spec || {};
  const o = opts || {};
  const now = nowMs(o.now !== undefined ? o.now : Date.now());
  const leaseMs = o.leaseMs || DEFAULT_LEASE_MS;
  const agent = s.agent;
  if (!agent) return { ok: false, error: 'agent_required' };
  const dir = aiLocksDir(dialogueDir);
  ensureDir(dir);
  const f = aiLockPath(dialogueDir, agent);
  const make = (version, extra) => Object.assign({
    schema: AI_LOCK_SCHEMA, lock_id: sha256([agent, s.task_no || '', s.wake_id || '', String(now), String(Math.random())].join('|')).slice(0, 24),
    agent, task_no: s.task_no || null, wake_id: s.wake_id || null,
    worker_pid: s.worker_pid || null, worker_started_at: s.worker_started_at || null,
    acquired_at: iso(now), lease_until: iso(now + leaseMs), heartbeat_at: iso(now), version: version || 1
  }, extra || {});
  try {
    const doc = make(1);
    const fd = fs.openSync(f, 'wx');
    fs.writeSync(fd, JSON.stringify(doc, null, 2));
    fs.closeSync(fd);
    return { ok: true, lock: doc };
  } catch (e) {
    if (!e || e.code !== 'EEXIST') return { ok: false, error: 'ai_lock_io:' + (e && e.message) };
  }
  const holder = readAiLock(dialogueDir, agent);
  if (!holder || holder.corrupt) return { ok: false, error: 'ai_lock_corrupt_unverified', pending: true, holder: holder || null };
  const until = Date.parse(holder.lease_until || '');
  // 未过期：忙（不抢占、不双开）
  if (!Number.isNaN(until) && now < until) return { ok: false, error: 'ai_lock_busy', holder };
  // lease 过期：必须核实 worker 已死/终态，不能凭纯 TTL 抢
  let verdict = null;
  if (typeof o.verify === 'function') {
    try { verdict = o.verify(holder); } catch (_) { verdict = null; }
  }
  if (!verdict) {
    if (o.aiStateTerminal === true) verdict = { dead: true, reason: 'ai_state_terminal' };
    else if (holder.worker_pid) {
      const id = checkProcessIdentity(holder.worker_pid, holder.worker_started_at, o);
      if (id.alive === false) verdict = { dead: true, reason: id.reason };
      else if (id.alive === null) verdict = { dead: null, reason: id.reason };
      else verdict = { dead: false, reason: id.reason };
    } else verdict = { dead: null, reason: 'no_worker_identity' };
  }
  if (verdict.dead !== true) {
    return { ok: false, error: verdict.dead === false ? 'ai_lock_holder_alive' : 'ai_lock_unverified', pending: true, holder, reason: verdict.reason || null };
  }
  // 接管串行化：takeover 小锁，避免两个进程同时改写
  const tkPath = f + '.takeover';
  let tk;
  try {
    const fd = fs.openSync(tkPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ owner: (o.owner || ('pid-' + process.pid)), time: Date.now() }));
    fs.closeSync(fd);
    tk = true;
  } catch (_) { return { ok: false, error: 'ai_lock_takeover_busy', pending: true, holder }; }
  try {
    const again = readAiLock(dialogueDir, agent);
    if (!again || again.lock_id !== holder.lock_id) return { ok: false, error: 'ai_lock_changed', pending: true, holder: again };
    const doc = make((Number(holder.version) || 1) + 1, { took_over_from: holder.lock_id, took_over_reason: verdict.reason || 'stale_dead' });
    audit.writeAtomic(f, JSON.stringify(doc, null, 2));
    return { ok: true, lock: doc, tookOver: true, tookOverFrom: holder.lock_id };
  } finally {
    try { fs.unlinkSync(tkPath); } catch (_) {}
  }
}
function releaseAiLock(dialogueDir, agent, lockId) {
  const f = aiLockPath(dialogueDir, agent);
  try {
    const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (lockId && cur.lock_id !== lockId) return { ok: false, error: 'ai_lock_owner_mismatch' };
    fs.unlinkSync(f);
    return { ok: true };
  } catch (e) { return { ok: false, error: 'ai_lock_release_failed:' + (e && e.message) }; }
}
function touchAiLock(dialogueDir, agent, lockId, now, leaseMs) {
  const f = aiLockPath(dialogueDir, agent);
  const cur = readAiLock(dialogueDir, agent);
  if (!cur || cur.corrupt) return { ok: false, error: 'ai_lock_missing' };
  if (lockId && cur.lock_id !== lockId) return { ok: false, error: 'ai_lock_owner_mismatch' };
  const t = nowMs(now !== undefined ? now : Date.now());
  const next = Object.assign({}, cur, { heartbeat_at: iso(t), lease_until: iso(t + (leaseMs || DEFAULT_LEASE_MS)), version: (Number(cur.version) || 1) + 1 });
  audit.writeAtomic(f, JSON.stringify(next, null, 2));
  return { ok: true, lock: next };
}
// 回收时判断某 WAKE 异步行是否允许被 reclaim（P1 细则4）
function canReclaimWakeRow(row, aiState, opts) {
  const o = opts || {};
  const note = String((row && (row.note || row.claimInfo)) || '');
  const m = /wake_id=([^\s‖|]+)/.exec(note);
  const wakeId = o.wake_id || (m ? m[1] : null);
  if (!wakeId) return { allowed: true, reason: 'non_async_row' };
  const rec = aiState && aiState.wakes ? aiState.wakes[wakeId] : null;
  if (!rec) return { allowed: false, pending: true, reason: 'wake_id_not_in_ai_state' };
  if (isTerminalWake(rec.state)) return { allowed: true, reason: 'ai_state_terminal:' + rec.state };
  if (rec.worker_pid) {
    const id = checkProcessIdentity(rec.worker_pid, rec.worker_started_at, o);
    if (id.alive === false) return { allowed: true, reason: 'worker_dead:' + id.reason };
    return { allowed: false, pending: true, reason: 'worker_alive_or_unknown:' + id.reason };
  }
  return { allowed: false, pending: true, reason: 'worker_identity_unknown' };
}

module.exports = {
  SCHEMA, WAKE_RUN_STATES, TERMINAL_STATES, AI_LOCK_SCHEMA, DEFAULT_LEASE_MS, DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_NO_REPLY_MS, DEFAULT_HEARTBEAT_MS, DEFAULT_T3_MARGIN_MS,
  sha256, nowMs, iso, resolveSwitches, switchesFromEnv, loadProjectSwitches, PROJECT_SWITCH_FILE,
  statePath, emptyAiState, loadAiState, saveAiStateAtomic, updateAiState, newWakeRecord, isTerminalWake,
  makeWakeId, wakeProjectionState,
  acquireFileLock, releaseFileLock, pidAlive, getProcessStartTime, checkProcessIdentity,
  aiLocksDir, aiLockPath, readAiLock, acquireAiLock, releaseAiLock, touchAiLock, canReclaimWakeRow
};