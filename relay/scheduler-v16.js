'use strict';
// relay/scheduler-v16.js — 第121条 07 v16 调度器核心：可信名字解析、唯一队列/CAS、安全阀、
// worker 注册表、execution-state 跃迁、两段式报告与文件策略应用。所有调用方应在 secretary.lock 内调用写函数。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sha256, writeAtomic, nowIso } = require('./audit');

const STATE_SCHEMA = 'ai-consensus-execution-state/v1';
const QUEUE_SCHEMA = 'ai-consensus-pending-dispatches/v1';
const REG_SCHEMA = 'ai-consensus-worker-registry/v1';
const MAIN_STATES = ['DISCOVERED', 'QUEUED', 'DISPATCHED', 'RUNNING', 'RESULT_STAGED', 'APPLYING', 'APPLIED', 'NEXT_TRIGGERED', 'DONE'];
const SIDE_STATES = ['PENDING_CONFLICT', 'RETRY_WAIT', 'NEEDS_USER', 'SUPERSEDED', 'EXPIRED', 'FAILED_TERMINAL'];
const TERMINAL_STATES = ['DONE', 'SUPERSEDED', 'EXPIRED', 'FAILED_TERMINAL'];
const FILE_LIMITS = { singleBytes: 256 * 1024, totalBytes: 1024 * 1024, blocks: 10 };

function readJson(file, fallback) {
  try { if (!fs.existsSync(file)) return fallback; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); writeAtomic(file, JSON.stringify(obj, null, 2) + '\n'); }
function auditPath(projectRoot) { return path.join(projectRoot, 'dialogue', '.scheduler', 'secretary-audit.jsonl'); }
function auditLog(projectRoot, event, data) {
  try {
    const f = auditPath(projectRoot);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(Object.assign({ at: nowIso(), event }, data || {})) + '\n');
  } catch (_) {}
}
function safeId(s) { return String(s || '').replace(/[^A-Za-z0-9._-]/g, '_'); }
function uuid() { return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'); }
function parseMs(v) { if (typeof v === 'number') return v; const t = Date.parse(String(v || '').replace(' ', 'T')); return Number.isNaN(t) ? NaN : t; }

// ---------- M1 施工方可信解析 ----------
function resolveConstructionAgent(statusText, opts) {
  const o = opts || {};
  const raw = String(statusText || '');
  let roster = o.roster || null;
  if (!roster) {
    try { roster = require('./agent-roster').loadRoster(o.projectRoot || path.join(__dirname, '..'), { noSnapshot: true, noAlert: true }); } catch (_) { roster = null; }
  }
  const ar = require('./agent-roster');
  const known = o.knownAgents && o.knownAgents.length ? o.knownAgents : (roster && roster.agents ? roster.agents.map((a) => a.name) : []);
  const rosterBuilder = roster ? ar.firstWithRole(roster, 'builder') : null;
  const fallback = Object.prototype.hasOwnProperty.call(o, 'fallback') ? o.fallback : rosterBuilder;
  let normalized = null;
  const lineMatch = /^.*?施工方\s*([：:=（(])?([^\n]*)$/m.exec(raw);
  if (lineMatch) {
    let tail = String(lineMatch[2] || '');
    tail = tail.replace(/^[：:=（(]\s*/, '');
    const m = /^\s*([^\s（）()；;，,。.：:=]+)/.exec(tail);
    if (m) normalized = m[1];
  }
  if (!normalized) {
    const inline = /施工方\s*[（(]\s*([^\s）)；;，,。.]+)/.exec(raw);
    if (inline) normalized = inline[1];
  }
  if (!normalized) {
    const eq = /施工方\s*[=:：]\s*([^\s（(；;，,。.]+)/.exec(raw);
    if (eq) normalized = eq[1];
  }
  const valid = normalized && known.includes(normalized) && !/[（(；;，,。.\s]/.test(normalized);
  if (valid) return { ok: true, name: normalized, raw, normalized, reason: 'parsed', fallback_used: false };
  if (fallback && known.includes(fallback)) {
    const out = { ok: true, name: fallback, raw, normalized: normalized || null, reason: normalized ? 'unknown_agent' : 'missing', fallback_used: true };
    auditLog(o.projectRoot, 'construction_agent_fallback', Object.assign({ raw, normalized: out.normalized, reason: out.reason, fallback_used: true }, o.extra || {}));
    return out;
  }
  auditLog(o.projectRoot, 'construction_agent_fallback', { raw, normalized: normalized || null, reason: 'no_fallback', fallback_used: false });
  return { ok: false, error: 'construction_agent_unresolved', raw, normalized: normalized || null, reason: 'no_fallback', fallback_used: false };
}

// ---------- M7 汇总方解析 ----------
// 仅解析字段写法（提案方= / 提案方: / 提案方： / 提案方(X) / 提案方（X），允许行首列表符），
// 名字在空白、括号、分号、逗号、句号、冒号处截断；不从普通正文猜名。
function collectRoleFieldNames(text) {
  const out = [];
  const s = String(text || '');
  const re = /(提案方|施工方)[^\S\r\n]*(?:[=:：][^\S\r\n]*|[（(][^\S\r\n]*)([^\s（）()；;，,。.：:=、]+)/g;
  for (const m of s.matchAll(re)) out.push(m[2]);
  return out;
}
function resolveSummarizer({ statusText, card11Text, config, participants, lastReviewer, projectRoot, allowedSummarizers, forbiddenSummarizers }) {
  const names = Array.from(new Set((participants || []).filter(Boolean)));
  const allowed = new Set((allowedSummarizers || []).filter(Boolean));
  const candidates = [];
  for (const src of [statusText, card11Text]) {
    const s = String(src || '');
    for (const m of s.matchAll(/汇总方\s*[=:：]\s*([^\s；;，,。.\n]+)/g)) candidates.push({ name: m[1], source: 'explicit' });
    for (const m of s.matchAll(/汇总方\s*[（(]\s*([^\s）)；;，,。.]+)/g)) candidates.push({ name: m[1], source: 'explicit' });
  }
  const uniqExplicit = Array.from(new Set(candidates.map((c) => c.name)));
  let chosen = null;
  let source = null;
  if (uniqExplicit.length > 1) return { ok: false, error: 'summarizer_conflict', reason: 'multiple_explicit', candidates: uniqExplicit, audit: 'summarizer_conflict' };
  if (uniqExplicit.length === 1) { chosen = uniqExplicit[0]; source = 'explicit'; }
  if (!chosen && config && config.fixedSummarizer) { chosen = config.fixedSummarizer; source = 'fixed'; }
  if (!chosen && config && config.summarizer) { chosen = config.summarizer; source = 'fixed'; }
  if (!chosen && !lastReviewer && names.length === 1) { chosen = names[0]; source = 'participants'; }
  if (!chosen && config && config.summarizerRule === 'sole_participant' && names.length === 1) { chosen = names[0]; source = 'participants'; }
  if (!chosen) {
    auditLog(projectRoot, 'summarizer_conflict', { reason: 'missing', candidates: names });
    return { ok: false, error: 'summarizer_conflict', reason: 'missing', candidates: names, audit: 'summarizer_conflict' };
  }
  if (source === 'explicit') {
    const forbidden = new Set((forbiddenSummarizers || []).filter(Boolean));
    for (const src of [statusText, card11Text]) {
      for (const n of collectRoleFieldNames(src)) forbidden.add(n);
    }
    if (forbidden.has(chosen)) {
      auditLog(projectRoot, 'summarizer_conflict', { reason: 'role_mutex_forbidden', chosen, candidates: names });
      return { ok: false, error: 'summarizer_conflict', reason: 'role_mutex_forbidden', candidates: names, audit: 'summarizer_conflict' };
    }
    // 兼容边界：显式名已在 participants 中时仍放行（即使名册未给其 summarizer 角色）。
    // 但旧实现 participants 为空会跳过成员检查；此处收紧为显式名必须命中 participants 或 allowedSummarizers（T4）。
    if (!names.includes(chosen) && !allowed.has(chosen)) {
      auditLog(projectRoot, 'summarizer_conflict', { reason: 'not_member', chosen, candidates: names });
      return { ok: false, error: 'summarizer_conflict', reason: 'not_member', candidates: names, audit: 'summarizer_conflict' };
    }
  } else if (names.length && !names.includes(chosen)) {
    auditLog(projectRoot, 'summarizer_conflict', { reason: 'not_member', chosen, candidates: names });
    return { ok: false, error: 'summarizer_conflict', reason: 'not_member', candidates: names, audit: 'summarizer_conflict' };
  }
  if (lastReviewer && chosen === lastReviewer && source === 'participants') {
    return { ok: false, error: 'summarizer_conflict', reason: 'lastReviewer_forbidden', candidates: names, audit: 'summarizer_conflict' };
  }
  return { ok: true, name: chosen, source };
}

// ---------- 安全阀 ----------
function safetyValveFile(itemDir) { return path.join(itemDir, 'outbox', 'safety-valve.json'); }
function loadSafetyValve(itemDir) { return readJson(safetyValveFile(itemDir), { schema: 'ai-consensus-safety-valve/v1', blocked: false, epoch: 0, updated_at: null }); }
function isSafetyBlocked(projectRoot) {
  try {
    const d = path.join(projectRoot, 'dialogue'); if (!fs.existsSync(d)) return false;
    for (const name of fs.readdirSync(d)) { const f = path.join(d, name, 'outbox', 'safety-valve.json'); if (fs.existsSync(f) && readJson(f, {}).blocked === true) return true; }
  } catch (_) {}
  return false;
}
function setSafetyValve(projectRoot, itemDir, blocked, reason, now) {
  const cur = loadSafetyValve(itemDir);
  cur.blocked = !!blocked;
  if (blocked) cur.epoch = (cur.epoch || 0) + 1;
  cur.reason = reason || cur.reason || null;
  cur.updated_at = now || nowIso();
  writeJson(safetyValveFile(itemDir), cur);
  auditLog(projectRoot, blocked ? 'safety_valve_tripped' : 'safety_valve_reset', { blocked: cur.blocked, epoch: cur.epoch, reason: cur.reason });
  return cur;
}

// ---------- M4b 队列 ----------
function queueFile(projectRoot) { return path.join(projectRoot, 'dialogue', '.scheduler', 'pending-dispatches.json'); }
function loadQueue(projectRoot) {
  const q = readJson(queueFile(projectRoot), null);
  if (!q || !Array.isArray(q.items)) return { schema: QUEUE_SCHEMA, version: 1, next_seq: 1, updated_at: null, items: [] };
  return q;
}
function saveQueue(projectRoot, q) { q.schema = QUEUE_SCHEMA; q.version = 1; q.updated_at = nowIso(); writeJson(queueFile(projectRoot), q); }
function queueItem(queue, id) { return queue.items.find((x) => x.queue_id === id); }
function enqueuePending(projectRoot, input, opts) {
  const o = opts || {};
  const q = loadQueue(projectRoot);
  const nowMs = o.nowMs || Date.now();
  const maxItems = o.maxItems || 100;
  const ttlMs = o.ttlMs || 24 * 3600 * 1000;
  const existing = q.items.find((x) => x.task_no === input.task_no && x.wake_id === input.wake_id && x.owner_agent === (input.owner_agent || input.target) && ['queued', 'claimed'].includes(x.status));
  if (existing) return { ok: true, idempotent: true, item: existing };
  const activeCount = q.items.filter((x) => ['queued', 'claimed'].includes(x.status)).length;
  if (activeCount >= maxItems) {
    auditLog(projectRoot, 'queue_full', { task_no: input.task_no, wake_id: input.wake_id, owner_agent: input.owner_agent || input.target });
    return { ok: false, error: 'queue_full' };
  }
  const seq = q.next_seq || 1;
  const item = {
    queue_id: 'q-' + seq, task_no: input.task_no, wake_id: input.wake_id, wake_line_ref: input.wake_line_ref || null,
    owner_agent: input.owner_agent || input.target, status: 'queued', version: 1,
    paused_by_safety_valve: false, paused_from_claim: false, previous_claimed_at: null, safety_valve_epoch: null,
    created_at: new Date(nowMs).toISOString(), attempts: 0, last_error: null, expires_at: new Date(nowMs + ttlMs).toISOString(),
    claimed_by: null, claimed_at: null,
  };
  q.items.push(item); q.next_seq = seq + 1;
  saveQueue(projectRoot, q);
  auditLog(projectRoot, 'queue_enqueued', { queue_id: item.queue_id, task_no: item.task_no, wake_id: item.wake_id, owner_agent: item.owner_agent });
  return { ok: true, idempotent: false, item };
}
function claimNextQueued(projectRoot, { owner_agent, nowMs, expectedWake, excludes }) {
  if (isSafetyBlocked(projectRoot)) return { ok: false, error: 'paused_safety_valve' };
  const q = loadQueue(projectRoot);
  const now = nowMs || Date.now();
  const item = q.items.filter((x) => x.status === 'queued' && x.owner_agent === owner_agent && x.paused_by_safety_valve !== true && parseMs(x.expires_at) > now && !(Array.isArray(excludes) && excludes.includes(x.wake_id)))
    .sort((a, b) => parseMs(a.created_at) - parseMs(b.created_at) || String(a.queue_id).localeCompare(String(b.queue_id)))[0];
  if (!item) return { ok: false, error: 'queue_empty' };
  if (expectedWake && (expectedWake.wake_id !== item.wake_id || (expectedWake.phase && expectedWake.phase !== expectedWake.expected_phase))) return { ok: false, error: 'queue_item_stale' };
  item.status = 'claimed'; item.version += 1; item.claimed_by = owner_agent; item.claimed_at = new Date(now).toISOString(); item.attempts += 1;
  saveQueue(projectRoot, q);
  auditLog(projectRoot, 'queue_claimed', { queue_id: item.queue_id, version: item.version, owner_agent });
  return { ok: true, item };
}
function rollbackClaim(projectRoot, queueId, expectedVersion, opts) {
  const o = opts || {};
  const q = loadQueue(projectRoot);
  const item = queueItem(q, queueId);
  if (!item) return { ok: false, error: 'queue_item_missing' };
  if (item.status !== 'claimed' || item.version !== expectedVersion) return { ok: false, error: 'queue_cas_failed' };
  item.previous_claimed_at = item.claimed_at;
  item.claimed_at = null; item.claimed_by = null; item.status = 'queued';
  item.paused_from_claim = true;
  if (o.safety) {
    item.paused_by_safety_valve = true;
    item.last_error = 'PAUSED_SAFETY';
    item.safety_valve_epoch = o.safetyValveEpoch || loadSafetyValve(o.itemDir || '').epoch || 0;
  } else {
    item.last_error = o.reason || item.last_error;
  }
  item.version += 1;
  saveQueue(projectRoot, q);
  auditLog(projectRoot, o.safety ? 'queue_paused_by_safety_valve' : 'queue_claim_rolled_back', { queue_id: queueId, version: item.version, last_error: item.last_error });
  return { ok: true, item };
}
function pauseClaimedForSafety(projectRoot, itemDir) {
  const q = loadQueue(projectRoot);
  const sv = loadSafetyValve(itemDir);
  const rolled = [];
  for (const item of q.items) {
    if (item.status !== 'claimed') continue;
    // 在途 OR 判定：execution-state 或队列项有 dispatch_confirmed_at/worker_pid/worker_job_id 任一即在途，不回退
    const esRec = itemDir ? getExecutionState(itemDir, item.task_no, item.wake_id) : null;
    if ((esRec && (esRec.dispatch_confirmed_at || esRec.worker_pid || esRec.worker_job_id)) || item.dispatch_confirmed_at || item.worker_pid || item.worker_job_id) continue;
    item.previous_claimed_at = item.claimed_at;
    item.status = 'queued'; item.paused_by_safety_valve = true; item.paused_from_claim = true;
    item.last_error = 'PAUSED_SAFETY'; item.safety_valve_epoch = sv.epoch; item.claimed_by = null; item.claimed_at = null;
    item.version += 1; rolled.push({ queue_id: item.queue_id, version: item.version });
  }
  if (rolled.length) { saveQueue(projectRoot, q); auditLog(projectRoot, 'queue_paused_by_safety_valve', { count: rolled.length, epoch: sv.epoch }); }
  return rolled;
}
function markQueuedDispatched(projectRoot, { task_no, wake_id, owner_agent }) {
  const q = loadQueue(projectRoot);
  const item = q.items.find((x) => x.task_no === task_no && x.wake_id === wake_id && x.owner_agent === owner_agent && ['queued', 'claimed'].includes(x.status) && x.paused_by_safety_valve !== true);
  if (!item) return { ok: false, error: 'queue_item_missing' };
  if (item.status === 'claimed') {
    if (!item.dispatched_at) { item.dispatched_at = nowIso(); item.version += 1; saveQueue(projectRoot, q); auditLog(projectRoot, 'queue_claimed_dispatched', { queue_id: item.queue_id, version: item.version, wake_id }); }
    return { ok: true, already_claimed: true, item };
  }
  item.status = 'claimed'; item.version += 1; item.claimed_by = owner_agent; item.claimed_at = nowIso(); item.attempts += 1;
  saveQueue(projectRoot, q);
  auditLog(projectRoot, 'queue_claimed_on_dispatch', { queue_id: item.queue_id, version: item.version, wake_id });
  return { ok: true, item };
}
function recoverQueue(projectRoot, nowMs, ttlMs, itemDir) {
  const q = loadQueue(projectRoot);
  const now = nowMs || Date.now();
  let changed = false;
  const starved = [];
  for (const item of q.items) {
    if (item.status === 'claimed' && parseMs(item.claimed_at) + (ttlMs || 30 * 60 * 1000) < now) {
      item.status = 'abandoned'; item.version += 1; item.last_error = 'claimed_ttl_expired'; changed = true;
      auditLog(projectRoot, 'queue_item_abandoned', { queue_id: item.queue_id, reason: 'claimed_ttl_expired' });
    } else if (item.status === 'queued' && parseMs(item.expires_at) < now) {
      item.status = 'expired'; item.version += 1; item.last_error = 'queue_item_expired'; changed = true;
      auditLog(projectRoot, 'queue_item_expired', { queue_id: item.queue_id });
    }
    // 队列 5 分钟无完成告警：只通知 + 写 ASK 一次，不认领、不自动派发
    if (item.status === 'queued' && !item.starved_review_at && parseMs(item.created_at) + 5 * 60 * 1000 < now) {
      item.starved_review_at = nowIso(); item.version += 1; changed = true;
      starved.push(item.queue_id);
      auditLog(projectRoot, 'queue_starved_review', { queue_id: item.queue_id, task_no: item.task_no, wake_id: item.wake_id, owner_agent: item.owner_agent, waited_ms: now - parseMs(item.created_at), notify_only: true });
      if (itemDir) {
        applyAskOnce(projectRoot, itemDir, 'queue_starved_review',
          `${item.task_no}|${item.wake_id}|${item.queue_id}`,
          `- [${nowIso()}] queue_starved_review task_no=${item.task_no} wake_id=${item.wake_id} queue_id=${item.queue_id} 队列超过 5 分钟无完成；仅通知不认领，请人工核对 reconcile。`);
      }
    }
  }
  if (changed) saveQueue(projectRoot, q);
  return { recovered: changed, starved };
}
function resumeQueue(projectRoot, { queue_id, expect_version, actor }) {
  if (isSafetyBlocked(projectRoot)) return { ok: false, error: 'resume_blocked_by_safety_valve' };
  const q = loadQueue(projectRoot); const item = queueItem(q, queue_id);
  if (!item) return { ok: false, error: 'queue_resume_cas_failed' };
  if (expect_version !== undefined && item.version !== expect_version) return { ok: false, error: 'queue_resume_cas_failed' };
  if (item.status !== 'queued') return { ok: false, error: 'queue_resume_cas_failed' };
  if (!item.paused_by_safety_valve) return { ok: true, noop: true, item };
  item.paused_by_safety_valve = false; item.version += 1; item.resumed_at = nowIso(); item.resumed_by = actor || null;
  saveQueue(projectRoot, q); auditLog(projectRoot, 'queue_resume_requested', { queue_id, version: item.version, actor });
  return { ok: true, item };
}
function resumeTask(projectRoot, { task_no, wake_id, actor, hasConflict }) {
  if (isSafetyBlocked(projectRoot)) return { ok: false, error: 'resume_blocked_by_safety_valve' };
  if (hasConflict) return { ok: false, error: 'resume_blocked_by_unresolved_conflict' };
  const q = loadQueue(projectRoot);
  const targets = q.items.filter((x) => x.task_no === task_no && x.status === 'queued' && x.paused_by_safety_valve === true && (!wake_id || x.wake_id === wake_id));
  if (!targets.length) return { ok: true, noop: true };
  for (const item of targets) { item.paused_by_safety_valve = false; item.version += 1; item.resumed_at = nowIso(); item.resumed_by = actor || null; }
  saveQueue(projectRoot, q); auditLog(projectRoot, 'queue_resume_requested', { task_no, wake_id: wake_id || null, count: targets.length, actor });
  return { ok: true, items: targets };
}

// ---------- M4b/M10.5 全局 secretary.lock（与 secretary-trigger/watch 同一临界区；独占 wx 创建 + pid 存活接管死锁） ----------
const SECRETARY_LOCK_SCHEMA = 'secretary-lock/v1';
function secretaryLockPath(projectRoot) { return path.join(projectRoot, 'dialogue', '.scheduler', 'secretary.lock'); }
function acquireSecretaryLock(projectRoot, owner, opts) {
  const o = opts || {};
  const f = secretaryLockPath(projectRoot);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const lock = { schema: SECRETARY_LOCK_SCHEMA, pid: process.pid, owner: owner || 'scheduler', acquired_at: nowIso(), lease_ms: o.leaseMs || 5 * 60 * 1000 };
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(f, 'wx');
      fs.writeSync(fd, JSON.stringify(lock, null, 2)); fs.closeSync(fd);
      return { ok: true, lock, reclaimed: null };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
      if (!e || e.code !== 'EEXIST') return { ok: false, error: 'secretary_lock_io' };
      const cur = readJson(f, null);
      if (!cur || !cur.pid) return { ok: false, error: 'secretary_lock_corrupt_unverifiable', holder: cur };
      let alive = true;
      try { const ast = require('./ai-state'); alive = ast.pidAlive(Number(cur.pid)) === true; } catch (_) { alive = true; }
      if (alive !== false) return { ok: false, error: 'secretary_lock_busy', holder: cur };
      try { fs.unlinkSync(f); } catch (_) { return { ok: false, error: 'secretary_lock_reclaim_failed', holder: cur }; }
    }
  }
  return { ok: false, error: 'secretary_lock_busy' };
}
function releaseSecretaryLock(projectRoot) {
  const f = secretaryLockPath(projectRoot);
  try {
    const cur = readJson(f, null);
    if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(f);
  } catch (_) {}
}
function withSecretaryLock(projectRoot, owner, fn, opts) {
  const acq = acquireSecretaryLock(projectRoot, owner, opts);
  if (!acq.ok) return { ok: false, error: acq.error, holder: acq.holder || null, locked: false };
  try { const r = fn(); return Object.assign({ locked: true }, r || {}); } finally { releaseSecretaryLock(projectRoot); }
}

// ---------- M10 execution-state ----------
function stateFile(itemDir) { return path.join(itemDir, 'outbox', 'execution-state.json'); }
function loadExecutionState(itemDir) {
  const s = readJson(stateFile(itemDir), null);
  if (!s || typeof s.states !== 'object') return { schema: STATE_SCHEMA, version: 1, updated_at: null, states: {} };
  return s;
}
function stateKey(taskNo, wakeId) { return taskNo + '::' + wakeId; }
function getExecutionState(itemDir, taskNo, wakeId) { return loadExecutionState(itemDir).states[stateKey(taskNo, wakeId)] || null; }
function saveExecutionState(itemDir, s) { s.schema = STATE_SCHEMA; s.version = 1; s.updated_at = nowIso(); writeJson(stateFile(itemDir), s); return sha256(fs.readFileSync(stateFile(itemDir))); }
function executionStateHash(itemDir) { return fs.existsSync(stateFile(itemDir)) ? sha256(fs.readFileSync(stateFile(itemDir))) : null; }
function describeState(state) { return { state, wake: wakeStateFor(state) }; }
function wakeStateFor(state) {
  if (['DISCOVERED', 'QUEUED', 'RETRY_WAIT', 'PENDING_CONFLICT'].includes(state)) return '待接';
  if (['DISPATCHED', 'RUNNING', 'RESULT_STAGED', 'APPLYING'].includes(state)) return '派发中';
  if (['APPLIED', 'NEXT_TRIGGERED', 'DONE'].includes(state)) return '已接';
  if (state === 'NEEDS_USER') return '待用户';
  if (state === 'FAILED_TERMINAL') return '失败';
  if (['EXPIRED', 'SUPERSEDED'].includes(state)) return '过期';
  return null;
}
function initState(projectRoot, itemDir, rec, opts) {
  const s = loadExecutionState(itemDir); const k = stateKey(rec.task_no, rec.wake_id);
  if (s.states[k]) return { ok: true, idempotent: true, rec: s.states[k] };
  s.states[k] = Object.assign({ task_no: rec.task_no, wake_id: rec.wake_id, state: rec.state || 'DISCOVERED', created_at: nowIso(), updated_at: nowIso(), history: [] }, rec);
  saveExecutionState(itemDir, s);
  auditLog(projectRoot, 'state_discovered', { task_no: rec.task_no, wake_id: rec.wake_id });
  return { ok: true, rec: s.states[k] };
}
function transitionState(projectRoot, itemDir, { task_no, wake_id, from, to, intentField, confirmField, patch, expectHash }) {
  const s = loadExecutionState(itemDir); const k = stateKey(task_no, wake_id); const rec = s.states[k];
  if (!rec) return { ok: false, error: 'state_missing' };
  if (expectHash && executionStateHash(itemDir) !== expectHash) return { ok: false, error: 'state_cas_failed' };
  const allowed = MAIN_STATES.includes(to) || SIDE_STATES.includes(to);
  if (!allowed) return { ok: false, error: 'invalid_state' };
  if (from && rec.state !== from && rec.state !== to) return { ok: false, error: 'state_transition_invalid', current: rec.state };
  rec.state = to; rec.updated_at = nowIso();
  if (intentField) rec[intentField] = nowIso();
  if (confirmField) rec[confirmField] = nowIso();
  if (patch) Object.assign(rec, patch);
  (rec.history = rec.history || []).push({ from: from || null, to, at: rec.updated_at });
  saveExecutionState(itemDir, s);
  auditLog(projectRoot, 'state_transition', { task_no, wake_id, from: from || null, to, confirmField: confirmField || null });
  return { ok: true, rec, hash: executionStateHash(itemDir) };
}
function markNextBlocked(projectRoot, itemDir, taskNo, wakeId, nextWakeId) {
  const s = loadExecutionState(itemDir); const rec = s.states[stateKey(taskNo, wakeId)];
  if (!rec) return { ok: false, error: 'state_missing' };
  rec.next_wake_id = nextWakeId || rec.next_wake_id || null;
  rec.next_dispatch_intent_at = rec.next_dispatch_intent_at || nowIso();
  rec.next_dispatch_blocked = 'PAUSED_SAFETY'; rec.blocked_at = nowIso(); rec.updated_at = nowIso();
  saveExecutionState(itemDir, s);
  auditLog(projectRoot, 'next_dispatch_blocked', { task_no: taskNo, wake_id: wakeId, next_wake_id: nextWakeId, reason: 'PAUSED_SAFETY' });
  return { ok: true, rec };
}
function resumeNext(projectRoot, itemDir, input) {
  if (loadSafetyValve(itemDir).blocked) return { ok: false, error: 'resume_blocked_by_safety_valve' };
  const s = loadExecutionState(itemDir); const rec = s.states[stateKey(input.task_no, input.wake_id)];
  if (!rec) return { ok: false, error: 'state_missing' };
  if (input.expect_hash && executionStateHash(itemDir) !== input.expect_hash) return { ok: false, error: 'next_resume_cas_failed' };
  if (input.expect_next_wake_id && rec.next_wake_id !== input.expect_next_wake_id) return { ok: false, error: 'next_resume_cas_failed' };
  if (!rec.next_dispatch_blocked) {
    // v11/v13 resume-next 失步三态：仅在存在伪确认/desync_hold 标记时判定，正常一致态仍直接 no-op
    if (!rec.next_dispatch_confirmed_at && !rec.desync_hold) return { ok: true, noop: true, rec };
    auditLog(projectRoot, 'resume_state_desync', { task_no: input.task_no, wake_id: input.wake_id, next_wake_id: rec.next_wake_id || null, next_dispatch_confirmed_at: rec.next_dispatch_confirmed_at || null, desync_hold: !!rec.desync_hold });
    const w = inspectWorker(itemDir, { task_no: rec.task_no, wake_id: rec.wake_id, next_wake_id: rec.next_wake_id }, input.nowMs || Date.now());
    if (w.state === 'alive') {
      rec.state = 'DISPATCHED'; rec.dispatch_confirmed_at = rec.dispatch_confirmed_at || rec.next_dispatch_confirmed_at || nowIso();
      if (w.rec && w.rec.worker_pid) rec.worker_pid = w.rec.worker_pid;
      rec.desync_hold = false; rec.updated_at = nowIso(); saveExecutionState(itemDir, s);
      auditLog(projectRoot, 'resume_state_desync_repaired', { task_no: input.task_no, wake_id: input.wake_id, branch: 'alive', no_duplicate_dispatch: true });
      return { ok: true, repaired: 'alive', rec };
    }
    if (w.state === 'none' && !rec.dispatch_confirmed_at) {
      delete rec.next_dispatch_confirmed_at; delete rec.next_wake_id;
      rec.next_dispatch_blocked = 'STATE_DESYNC_REVIEW'; rec.desync_hold = true; rec.updated_at = nowIso(); saveExecutionState(itemDir, s);
      auditLog(projectRoot, 'resume_state_desync_repaired', { task_no: input.task_no, wake_id: input.wake_id, branch: 'false_confirm_removed' });
      applyAskOnce(projectRoot, itemDir, 'dispatch_state_desync_review',
        `${rec.task_no}|${rec.wake_id}|false_confirm`,
        `- [${nowIso()}] dispatch_state_desync_review task_no=${rec.task_no} wake_id=${rec.wake_id} 无创建记录，已去伪确认并暂停；请 --resolve-dispatch-desync ${rec.task_no} ${rec.wake_id} --decision no_dispatch --confirm --actor <user>。`);
      return { ok: false, error: 'dispatch_state_desync_review', repaired: 'false_confirm_removed', rec };
    }
    rec.desync_hold = true; rec.next_dispatch_blocked = 'STATE_DESYNC_REVIEW'; rec.updated_at = nowIso(); saveExecutionState(itemDir, s);
    applyAskOnce(projectRoot, itemDir, 'dispatch_state_desync_review',
      `${rec.task_no}|${rec.wake_id}|state_unknown`,
      `- [${nowIso()}] dispatch_state_desync_review task_no=${rec.task_no} wake_id=${rec.wake_id} 无法判定是否已派发（注册表=${w.state}）；请人工 --resolve-dispatch-desync --confirm --actor <user>。`);
    auditLog(projectRoot, 'dispatch_state_desync_review', { task_no: rec.task_no, wake_id: rec.wake_id, registry_state: w.state });
    return { ok: false, error: 'dispatch_state_desync_review', registry_state: w.state, rec };
  }
  rec.next_dispatch_blocked = null; rec.resumed_at = nowIso(); rec.resumed_by = input.actor || null; rec.updated_at = nowIso();
  saveExecutionState(itemDir, s);
  auditLog(projectRoot, 'next_dispatch_resumed', { task_no: input.task_no, wake_id: input.wake_id, actor: input.actor || null });
  return { ok: true, rec };
}

// ---------- worker 注册表 ----------
function registryFile(itemDir) { return path.join(itemDir, 'outbox', 'worker-registry.json'); }
function loadRegistry(itemDir) {
  const r = readJson(registryFile(itemDir), null);
  if (!r || !Array.isArray(r.records)) return { schema: REG_SCHEMA, version: 1, updated_at: null, records: [] };
  return r;
}
function saveRegistry(itemDir, r) { r.schema = REG_SCHEMA; r.version = 1; r.updated_at = nowIso(); writeJson(registryFile(itemDir), r); }
function registerWorker(projectRoot, itemDir, rec, opts) {
  const o = opts || {}; const r = loadRegistry(itemDir);
  const recId = rec.record_id || uuid();
  const full = Object.assign({ record_id: recId, task_no: rec.task_no, wake_id: rec.wake_id, next_wake_id: rec.next_wake_id || null,
    agent: rec.agent || null, cli: rec.cli || null, worker_job_id: rec.worker_job_id || uuid(), worker_pid: rec.worker_pid || null,
    job_file: rec.job_file || null, spawn_state: 'registered', created_at: nowIso(), spawned_at: null, exited_at: null,
    heartbeat_at: null, heartbeat_ttl_ms: o.heartbeatTtlMs || 120000, exit_code: null,
    spawn_window_ms: o.spawnWindowMs || 30000, spawn_error: null }, rec);
  r.records.push(full); saveRegistry(itemDir, r);
  auditLog(projectRoot, 'worker_registered', { record_id: full.record_id, task_no: full.task_no, wake_id: full.wake_id });
  return full;
}
function updateWorkerRecord(projectRoot, itemDir, recordId, patch) {
  const r = loadRegistry(itemDir); const rec = r.records.find((x) => x.record_id === recordId);
  if (!rec) return { ok: false, error: 'worker_record_missing' };
  Object.assign(rec, patch, { updated_at: nowIso() });
  if (patch.spawn_state === 'spawned') { rec.spawned_at = rec.spawned_at || nowIso(); rec.heartbeat_at = rec.heartbeat_at || nowIso(); }
  if (patch.spawn_state === 'exited') rec.exited_at = rec.exited_at || nowIso();
  saveRegistry(itemDir, r);
  return { ok: true, rec };
}
function workerHeartbeat(projectRoot, itemDir, recordId, nowMs) {
  const r = loadRegistry(itemDir); const rec = r.records.find((x) => x.record_id === recordId);
  if (!rec) return { ok: false, error: 'worker_record_missing' };
  rec.heartbeat_at = new Date(nowMs || Date.now()).toISOString(); saveRegistry(itemDir, r); return { ok: true };
}
function inspectWorker(itemDir, query, nowMs) {
  const now = nowMs || Date.now(); const r = loadRegistry(itemDir);
  const matches = r.records.filter((x) => x.task_no === query.task_no && x.wake_id === query.wake_id && (query.next_wake_id == null || x.next_wake_id === query.next_wake_id));
  if (!matches.length) return { state: 'none' };
  const rec = matches[matches.length - 1];
  if (rec.spawn_state === 'failed' && !rec.worker_pid) return { state: 'failed', rec };
  if (rec.spawn_state === 'registered') {
    if (now - parseMs(rec.created_at) <= (rec.spawn_window_ms || 30000)) return { state: 'window', rec };
    return { state: 'unknown', rec };
  }
  if (rec.spawn_state === 'spawned') {
    let alive = false; try { process.kill(rec.worker_pid, 0); alive = true; } catch (_) {}
    if (alive && rec.heartbeat_at && now - parseMs(rec.heartbeat_at) <= (rec.heartbeat_ttl_ms || 120000)) return { state: 'alive', rec };
    return { state: 'unknown', rec };
  }
  return { state: 'unknown', rec };
}

// ---------- M8 两段式报告 ----------
function reportsRoot(itemDir) { return path.join(itemDir, 'outbox', 'reports'); }
function envelopePath(itemDir, wakeId) { return path.join(reportsRoot(itemDir), safeId(wakeId), 'envelope.json'); }
function loadEnvelope(itemDir, wakeId) {
  return readJson(envelopePath(itemDir, wakeId), { schema: 'ai-consensus-report-envelope/v1', wake_id: wakeId, state: 'staged', reports: [] });
}
function saveEnvelope(itemDir, wakeId, env) { env.updated_at = nowIso(); writeJson(envelopePath(itemDir, wakeId), env); }
function validateRelTarget(file, allowed) {
  if (typeof file !== 'string' || !file) return { ok: false, error: 'empty_file' };
  if (/^[A-Za-z]:/.test(file) || file.startsWith('/') || file.includes('\\')) return { ok: false, error: 'path_escape' };
  if (file.includes('..')) return { ok: false, error: 'dotdot' };
  if (file !== path.posix.basename(file)) return { ok: false, error: 'subpath' };
  if (allowed && !allowed.includes(file)) return { ok: false, error: 'target_not_whitelisted' };
  return { ok: true };
}
function stageReport(projectRoot, itemDir, input, opts) {
  const o = opts || {};
  const vt = validateRelTarget(input.expected_file, o.allowedFiles);
  if (!vt.ok) { auditLog(projectRoot, 'report_target_unknown', { target: input.expected_file, error: vt.error }); return { ok: false, error: 'report_target_unknown', detail: vt.error }; }
  const bodyBuf = Buffer.isBuffer(input.body) ? input.body : Buffer.from(String(input.body || ''), 'utf8');
  const stdoutBuf = Buffer.isBuffer(input.stdout) ? input.stdout : Buffer.from(String(input.stdout || ''), 'utf8');
  const bodySha = sha256(bodyBuf), stdoutSha = sha256(stdoutBuf);
  const env = loadEnvelope(itemDir, input.wake_id);
  const same = env.reports.find((r) => r.task_no === input.task_no && r.wake_id === input.wake_id && r.expected_file === input.expected_file && r.body_sha256 === bodySha && r.stdout_sha256 === stdoutSha);
  if (same) return { ok: true, idempotent: true, report: same, envelope: env };
  const dir = path.join(reportsRoot(itemDir), safeId(input.wake_id));
  fs.mkdirSync(dir, { recursive: true });
  let round = input.round;
  if (!round) {
    const allRounds = [];
    try {
      for (const d of fs.readdirSync(reportsRoot(itemDir))) {
        const ep = envelopePath(itemDir, d); const e = readJson(ep, null);
        if (e && e.reports) for (const rr of e.reports) if (rr.task_no === input.task_no && rr.expected_file === input.expected_file) allRounds.push(rr.round || 0);
      }
    } catch (_) {}
    round = (Math.max(0, ...allRounds) || 0) + 1;
  }
  // M9：仅同 wake 同 round 同目标不同 body/stdout hash 才冲突；新 round 允许 stage/apply 追加（旧结论保留）
  const diff = env.reports.find((r) => r.task_no === input.task_no && r.wake_id === input.wake_id && r.expected_file === input.expected_file && Number(r.round) === Number(round) && !(r.body_sha256 === bodySha && r.stdout_sha256 === stdoutSha));
  const ref = `r${round}-${input.expected_file}`;
  const full = path.join(dir, ref);
  fs.writeFileSync(full, bodyBuf);
  const readback = sha256(fs.readFileSync(full));
  if (readback !== bodySha) { auditLog(projectRoot, 'report_stage_failed', { wake_id: input.wake_id, expected: bodySha, actual: readback }); return { ok: false, error: 'report_stage_readback_mismatch' }; }
  const report = { round, ref, path: path.join('outbox', 'reports', safeId(input.wake_id), ref), task_no: input.task_no, wake_id: input.wake_id,
    expected_file: input.expected_file, agent: input.agent || null, cli_name: input.cli_name || null, body_sha256: bodySha, stdout_sha256: stdoutSha,
    staged_at: nowIso(), state: 'staged', applied: false, conflict: diff ? { reason: 'same_wake_diff_hash', prior_round: diff.round } : null };
  env.reports.push(report); if (!env.latest_round || round > env.latest_round) env.latest_round = round;
  saveEnvelope(itemDir, input.wake_id, env);
  auditLog(projectRoot, 'report_staged', { wake_id: input.wake_id, round, target: input.expected_file, body_sha256: bodySha });
  if (diff) { report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'same_wake_diff_hash', prior_round: diff.round }; saveEnvelope(itemDir, input.wake_id, env); auditLog(projectRoot, 'report_pending_conflict', { wake_id: input.wake_id, round, target: input.expected_file, reason: 'same_wake_diff_hash' }); return { ok: false, conflict: true, error: 'same_wake_diff_hash', report, envelope: env }; }
  return { ok: true, report, envelope: env };
}
function filePolicy(file) {
  if (/^03-评审-[^/]+\.md$/.test(file)) return 'append';
  // 第123条：14 是新验收报告；历史 04-验收 只作兼容回放（04 红队不归验收）
  if (/^14-验收-[^/]+\.md$/.test(file)) return 'append';
  if (/^04-验收-[^/]+\.md$/.test(file)) return 'append';
  if (['progress.md', '09-接力包.md', '11-拍板.md', '12-外审回复.md', 'ASK.md', '05-汇总.md'].includes(file)) return 'append';
  if (['07-最终方案.md', '08-外审包.md', '13-任务卡.md'].includes(file)) return 'version-bump';
  if (['01-约束.md', '02-提案.md'].includes(file)) return 'new-only';
  if (['STATUS.md', 'WAKE.md', 'INDEX.md', '00-原话.md'].includes(file)) return 'special';
  return 'unknown';
}
function resultMarker(report) { return require('./writer').relayResultMarker(report); }
function sectionFor(report, body) {
  const wr = require('./writer');
  if (report.expected_file.startsWith('14-验收-') || report.expected_file.startsWith('04-验收-')) {
    return wr.acceptanceSection(report, body);
  }
  const title = `## 第 ${report.round} 轮追加（${report.agent || 'agent'}）`;
  return `${title}\n\n${resultMarker(report)}\n- wake_id：${report.wake_id}\n- round：r${report.round}\n- body_sha256：${report.body_sha256}\n- 记录时间：${nowIso()}\n\n${body.replace(/\s+$/, '')}\n`;
}
function applyStagedReport(projectRoot, itemDir, wakeId, round, opts) {
  const o = opts || {};
  const env = loadEnvelope(itemDir, wakeId);
  // F6：同 round 可能同时存在已 apply 报告与 PENDING_CONFLICT 报告；未放行时冲突报告必须返回 PENDING_CONFLICT，不得静默幂等复用另一条
  const conflictReport = env.reports.find((x) => x.round === round && x.state === 'PENDING_CONFLICT');
  if (conflictReport && !o.allowConflict) return { ok: false, error: 'PENDING_CONFLICT', reason: conflictReport.conflict && conflictReport.conflict.reason };
  const report = (o.allowConflict && conflictReport) || env.reports.find((x) => x.round === round);
  if (!report) return { ok: false, error: 'report_not_found' };
  if (report.applied) return { ok: true, idempotent: true, report };
  if (report.state === 'PENDING_CONFLICT' && !o.allowConflict) return { ok: false, error: 'PENDING_CONFLICT', reason: report.conflict && report.conflict.reason };
  const targetRel = report.expected_file; const v = validateRelTarget(targetRel);
  if (!v.ok) { auditLog(projectRoot, 'report_target_unknown', { wake_id: wakeId, target: targetRel, error: v.error }); report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'report_target_unknown' }; saveEnvelope(itemDir, wakeId, env); return { ok: false, error: 'report_target_unknown' }; }
  const policy = filePolicy(targetRel);
  if (policy === 'special' || policy === 'unknown') { auditLog(projectRoot, 'report_target_unknown', { wake_id: wakeId, target: targetRel, policy }); report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'report_target_unknown' }; saveEnvelope(itemDir, wakeId, env); return { ok: false, error: 'report_target_unknown' }; }
  const stagedPath = path.join(itemDir, report.path);
  if (!fs.existsSync(stagedPath)) return { ok: false, error: 'report_staged_missing' };
  const body = fs.readFileSync(stagedPath, 'utf8');
  if (sha256(Buffer.from(body, 'utf8')) !== report.body_sha256) { report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'staged_body_hash_changed' }; saveEnvelope(itemDir, wakeId, env); return { ok: false, error: 'staged_body_hash_changed' }; }
  const full = path.join(itemDir, targetRel); const existed = fs.existsSync(full);
  const oldBuf = existed ? fs.readFileSync(full) : Buffer.alloc(0); const oldHash = existed ? sha256(oldBuf) : null;
  if (o.expectOldHash !== undefined && o.expectOldHash !== oldHash) { auditLog(projectRoot, 'report_resolve_failed', { wake_id: wakeId, round, expected: o.expectOldHash, actual: oldHash }); return { ok: false, error: 'expect_hash_mismatch' }; }
  const marker = resultMarker(report);
  const isAcceptance = /^14-验收-|^04-验收-/.test(targetRel);
  const oldTextForIdem = oldBuf.toString('utf8');
  const alreadyByKey = isAcceptance && oldTextForIdem.split(/\r?\n/).some((ln) => ln.includes('relay-result:')
    && ln.includes(`wake_id=${report.wake_id};`) && ln.includes(`body_sha256=${report.body_sha256}`) && ln.includes(`file=${targetRel}`));
  if (existed && (oldTextForIdem.includes(marker) || alreadyByKey)) { report.applied = true; report.state = 'applied'; saveEnvelope(itemDir, wakeId, env); return { ok: true, idempotent: true, report }; }
  let newBuf; let backup = null;
  if (policy === 'append') {
    const header = !existed ? `<!-- relay-provenance: cli=${report.cli_name || 'unknown'}; time=${nowIso()}; stdout_sha256=${report.stdout_sha256}; body_sha256=${report.body_sha256} -->\n` : '';
    const sep = oldBuf.length ? (oldBuf.toString('utf8').endsWith('\n') ? '\n' : '\n\n') : '';
    let section;
    if (isAcceptance) {
      const wr = require('./writer');
      const roundNow = wr.nextAcceptanceRound(oldBuf.toString('utf8'), report.round);
      const effReport = Object.assign({}, report, { round: roundNow });
      section = wr.acceptanceSection(effReport, body);
    } else {
      section = sectionFor(report, body);
    }
    newBuf = Buffer.concat([oldBuf, Buffer.from(sep + header + section, 'utf8')]);
  } else if (policy === 'new-only') {
    if (existed && oldHash !== report.body_sha256) { report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'target_exists_diff_hash' }; saveEnvelope(itemDir, wakeId, env); auditLog(projectRoot, 'report_pending_conflict', { wake_id: wakeId, target: targetRel, reason: 'target_exists_diff_hash' }); return { ok: false, error: 'PENDING_CONFLICT', reason: 'target_exists_diff_hash' }; }
    if (existed) { report.applied = true; report.state = 'applied'; saveEnvelope(itemDir, wakeId, env); return { ok: true, idempotent: true, report }; }
    newBuf = Buffer.from(body, 'utf8');
  } else { // version-bump
    const curText = oldBuf.toString('utf8');
    const versions = [...curText.matchAll(/\bv(\d+)\b/g)].map((m) => Number(m[1]));
    const n = versions.length ? Math.max(...versions) : 0;
    if (n > 0 && o.expectedCurrentVersion && o.expectedCurrentVersion !== n) { return { ok: false, error: 'PENDING_CONFLICT', reason: 'version_conflict' }; }
    const next = n + 1;
    if (existed) {
      const stem = targetRel.replace(/\.md$/, '');
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      let bpath = path.join(itemDir, 'outbox', 'versions', `${stem}-v${n}-${stamp}.md`);
      let i = 1; while (fs.existsSync(bpath)) bpath = path.join(itemDir, 'outbox', 'versions', `${stem}-v${n}-${stamp}-${i++}.md`);
      fs.mkdirSync(path.dirname(bpath), { recursive: true }); fs.copyFileSync(full, bpath, fs.constants.COPYFILE_EXCL); backup = path.relative(itemDir, bpath);
    }
    let text = body.replace(/\bv\d+\b/, `v${next}`);
    if (targetRel === '08-外审包.md') {
      // 第131条 W3：08 只基于 02（本包基于 02 vN）；禁止用 07 前缀覆盖 02 基线 08。
      // 旧 07 兼容路径仅留给历史/旧任务（既有 08 非 02 基线且新正文也非 02 基线）。
      const is02Txt = (t) => /本包基于\s*02\b/.test(String(t || ''));
      const bodyIs02 = is02Txt(body);
      const oldIs02 = is02Txt(curText);
      if (oldIs02 && !bodyIs02) {
        report.state = 'PENDING_CONFLICT'; report.conflict = { reason: '07_prefix_over_02_baseline' }; saveEnvelope(itemDir, wakeId, env);
        auditLog(projectRoot, 'report_pending_conflict', { wake_id: wakeId, round, target: targetRel, reason: '07_prefix_over_02_baseline' });
        return { ok: false, error: 'PENDING_CONFLICT', reason: '07_prefix_over_02_baseline' };
      }
      const seven = path.join(itemDir, '07-最终方案.md');
      if (!bodyIs02 && !oldIs02 && fs.existsSync(seven)) {
        const h = sha256(fs.readFileSync(seven)); const m = /v(\d+)/.exec(fs.readFileSync(seven, 'utf8'));
        text = `> 本包基于 07 v${m ? m[1] : '?'}，hash=${h}\n\n` + text;
      }
    }
    newBuf = Buffer.from(text, 'utf8');
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  // M8.2 append/version-bump CAS：rename 前二次核对旧文件 hash，外部修改则中止转冲突
  const beforeRename = fs.existsSync(full) ? sha256(fs.readFileSync(full)) : null;
  if (beforeRename !== oldHash) {
    auditLog(projectRoot, targetRel === '05-汇总.md' ? 'summary_append_conflict' : 'report_append_conflict',
      { wake_id: wakeId, round, target: targetRel, expected_old_hash: oldHash, actual_old_hash: beforeRename });
    report.state = 'PENDING_CONFLICT'; report.conflict = { reason: 'external_change_during_apply' }; saveEnvelope(itemDir, wakeId, env);
    return { ok: false, error: 'PENDING_CONFLICT', reason: 'external_change_during_apply' };
  }
  writeAtomic(full, newBuf);
  const readback = sha256(fs.readFileSync(full));
  report.applied = true; report.state = 'applied'; report.applied_ref = report.path; report.applied_hash = readback;
  report.applied_at = nowIso(); report.target_before_sha256 = oldHash; report.target_after_sha256 = readback;
  if (backup) report.backup = backup;
  saveEnvelope(itemDir, wakeId, env);
  auditLog(projectRoot, 'report_applied', { wake_id: wakeId, round, target: targetRel, policy, before: oldHash, after: readback, backup });
  // M3：CLI 只读沙箱不自写稿件，最终目标一律由父进程（调度器/worker）代写并留 parent_write 审计
  auditLog(projectRoot, 'parent_write', { wake_id: wakeId, round, target: targetRel, policy, applied_by: 'scheduler_parent', cli_sandbox: 'readonly', after: readback });
  return { ok: true, report, before: oldHash, after: readback };
}
function reportNeedsConflict(itemDir, wakeId) { const e = loadEnvelope(itemDir, wakeId); return e.reports.some((r) => r.state === 'PENDING_CONFLICT'); }
// M8：自动重评（纯本地，最多 5 次或 10 分钟先到为准）；耗尽转 NEEDS_USER + ASK，不改 WAKE 为失败
function reevaluatePendingConflicts(projectRoot, itemDir, nowMs, opts) {
  const o = opts || {}; const now = nowMs || Date.now(); const maxTries = o.maxTries || 5; const maxMs = o.maxMs || 10 * 60 * 1000;
  const root = reportsRoot(itemDir); if (!fs.existsSync(root)) return { checked: 0, applied: 0, escalated: 0 };
  let checked = 0, applied = 0, escalated = 0;
  for (const dir of fs.readdirSync(root)) {
    const ep = path.join(root, dir, 'envelope.json'); const env = readJson(ep, null); if (!env || !Array.isArray(env.reports)) continue;
    for (const rp of env.reports.filter((x) => x.state === 'PENDING_CONFLICT')) {
      checked++; rp.reeval_count = (rp.reeval_count || 0) + 1;
      const since = parseMs(rp.pending_since || rp.staged_at || nowIso());
      if (rp.reeval_count > maxTries || now - since > maxMs) {
        rp.state = 'NEEDS_USER'; rp.escalated_at = nowIso(); escalated++;
        const s = loadExecutionState(itemDir); const rec = s.states[stateKey(rp.task_no, rp.wake_id)];
        if (rec) { rec.state = 'NEEDS_USER'; rec.updated_at = nowIso(); rec.conflict_unresolved = true; saveExecutionState(itemDir, s); }
        const askFile = path.join(itemDir, 'ASK.md');
        const line = `- [${nowIso()}] report_conflict_escalated wake_id=${rp.wake_id} round=${rp.round} target=${rp.expected_file} reason=${rp.conflict && rp.conflict.reason || 'unknown'}；请 --resolve-report --wake-id ${rp.wake_id} --round ${rp.round} --mode append|replace|discard --expect-hash <old> --confirm --actor <user>。\n`;
        try { fs.appendFileSync(askFile, line); } catch (_) {}
        auditLog(projectRoot, 'report_conflict_escalated', { wake_id: rp.wake_id, round: rp.round, attempts: rp.reeval_count });
      } else {
        if (!rp.pending_since) rp.pending_since = nowIso();
        const cr = rp.conflict && rp.conflict.reason;
        let ar = { ok: false };
        if (cr !== 'same_wake_diff_hash' && cr !== 'target_exists_diff_hash' && cr !== 'report_target_unknown') {
          ar = applyStagedReport(projectRoot, itemDir, rp.wake_id, rp.round, { allowConflict: true });
        }
        if (ar.ok) { applied++; const s = loadExecutionState(itemDir); const rec = s.states[stateKey(rp.task_no, rp.wake_id)]; if (rec && rec.state === 'PENDING_CONFLICT') { rec.state = 'APPLIED'; rec.updated_at = nowIso(); saveExecutionState(itemDir, s); } }
        auditLog(projectRoot, 'report_reeval', { wake_id: rp.wake_id, round: rp.round, attempts: rp.reeval_count, ok: !!ar.ok });
      }
    }
    saveEnvelope(itemDir, env.wake_id, env);
  }
  return { checked, applied, escalated };
}

// ---------- M10 token / 安全阀账本（actual 优先，缺失用 estimated，mixed 逐字段补齐） ----------
function tokenUsageFile(itemDir) { return path.join(itemDir, 'outbox', 'token-usage.json'); }
function loadTokenUsage(itemDir) {
  return readJson(tokenUsageFile(itemDir), { schema: 'ai-consensus-token-usage/v1', records: {}, baseline_offset: {}, updated_at: null });
}
// 07 v16 M10.4 v9：actual 覆盖 estimated、mixed 逐字段折算，绝不双计；兼容旧字段 actual_tokens/estimated_tokens
function effectiveTokens(record) {
  const r = record || {};
  const n = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const aIn = n(r.actual_input_tokens), aOut = n(r.actual_output_tokens);
  const eIn = n(r.estimated_input_tokens), eOut = n(r.estimated_output_tokens);
  const hasSpecFields = aIn !== null || aOut !== null || eIn !== null || eOut !== null || r.actual_usage != null || r.usage != null;
  if (hasSpecFields) {
    const usage = r.actual_usage || (r.usage && (r.usage.total_tokens !== undefined ? r.usage : null)) || null;
    const totalActual = usage && n(usage.total_tokens) !== null ? n(usage.total_tokens) : (r.actual_tokens !== undefined && r.actual_tokens !== null ? Number(r.actual_tokens) : null);
    const inTokens = aIn !== null ? aIn : (eIn !== null ? eIn : 0);
    const outTokens = aOut !== null ? aOut : (eOut !== null ? eOut : 0);
    const anyActual = aIn !== null || aOut !== null || totalActual !== null;
    const anyEstimated = eIn !== null || eOut !== null;
    if (totalActual !== null) {
      return { effective_tokens: totalActual, effective_basis: anyEstimated && aIn === null && aOut === null ? 'mixed_fieldwise' : 'actual_full', usage_source: anyEstimated || anyActual ? 'mixed' : 'actual',
        actual_input_tokens: aIn, actual_output_tokens: aOut, estimated_input_tokens: eIn, estimated_output_tokens: eOut };
    }
    const allActual = aIn !== null && aOut !== null;
    const allEstimated = aIn === null && aOut === null && anyEstimated;
    const usageSource = allActual ? 'actual' : (allEstimated ? 'estimated' : 'mixed');
    const basis = allActual ? 'actual_full' : (allEstimated ? 'estimated_full' : 'mixed_fieldwise');
    return { effective_tokens: inTokens + outTokens, effective_basis: basis, usage_source: usageSource,
      actual_input_tokens: aIn, actual_output_tokens: aOut, estimated_input_tokens: eIn, estimated_output_tokens: eOut };
  }
  const hasActual = r.actual_tokens !== undefined && r.actual_tokens !== null;
  const hasEst = r.estimated_tokens !== undefined && r.estimated_tokens !== null;
  if (hasActual && hasEst) return { effective_tokens: Number(r.actual_tokens), effective_basis: 'mixed_fieldwise', usage_source: 'mixed' };
  if (hasActual) return { effective_tokens: Number(r.actual_tokens), effective_basis: 'actual_full', usage_source: 'actual' };
  return { effective_tokens: Number(hasEst ? r.estimated_tokens : 0), effective_basis: 'estimated_full', usage_source: 'estimated' };
}
function canonicalRecordKey(input) {
  return sha256(Buffer.from([
    input.task_no || '', input.wake_id || '', input.round || '', input.attempt || '',
    input.queue_id || '', input.agent || '', input.cli || '', input.call_id || ''
  ].join('|'), 'utf8'));
}
function recordTokenUsage(projectRoot, itemDir, input, cfg) {
  const u = loadTokenUsage(itemDir);
  const key = input.record_key || canonicalRecordKey(input);
  if (u.records[key]) return { ok: true, idempotent: true, record: u.records[key], threshold: evaluateTokenThreshold(u, cfg) };
  const eff = effectiveTokens(input);
  const rec = Object.assign({
    record_key: key, task_no: input.task_no || null, wake_id: input.wake_id || null,
    round: input.round || null, attempt: input.attempt || null, queue_id: input.queue_id || null,
    agent: input.agent || null, cli: input.cli || null, call_id: input.call_id || null,
    input_chars: input.input_chars || 0, estimated_input_tokens: input.estimated_input_tokens !== undefined ? input.estimated_input_tokens : (input.estimated_tokens !== undefined ? input.estimated_tokens : null),
    estimated_output_tokens: input.estimated_output_tokens !== undefined ? input.estimated_output_tokens : null,
    actual_input_tokens: input.actual_input_tokens !== undefined ? input.actual_input_tokens : null,
    actual_output_tokens: input.actual_output_tokens !== undefined ? input.actual_output_tokens : null,
    actual_usage: input.actual_usage || null,
    estimate_formula_version: input.estimate_formula_version || 'v1-chars4',
    counted_once: true, created_at: nowIso(), archived: false
  }, input, eff, { record_key: key });
  u.records[key] = rec;
  u.updated_at = nowIso();
  writeJson(tokenUsageFile(itemDir), u);
  auditLog(projectRoot, 'token_usage_recorded', {
    scope: cScope(cfg), wake_id: rec.wake_id, task_no: rec.task_no,
    estimated_total: Number(rec.estimated_tokens || 0) + Number(rec.estimated_input_tokens || 0) + Number(rec.estimated_output_tokens || 0),
    actual_total: Number(rec.actual_tokens || 0) + Number(rec.actual_input_tokens || 0) + Number(rec.actual_output_tokens || 0),
    effective_total: rec.effective_tokens, baseline_offset: 0, evaluated_total: rec.effective_tokens,
    threshold: Number(cfg && (cfg.token_limit || cfg.limit) || 0),
    usage_source: rec.usage_source, effective_basis: rec.effective_basis,
    record_key: key, counted_once: true
  });
  return { ok: true, idempotent: false, record: rec, threshold: evaluateTokenThreshold(u, cfg) };
}
function cScope(cfg) { return (cfg && cfg.scope) || 'global'; }
function sumTokens(u, scope) {
  const o = scope || 'global';
  const base = (u && u.baseline_offset && Number(u.baseline_offset[o])) || 0;
  let total = 0;
  for (const rec of Object.values((u && u.records) || {})) {
    if (rec.archived) continue;
    if (o === 'wake' && (rec.wake_id !== u._scope_wake || rec.task_no !== u._scope_task)) continue;
    if (o === 'task' && rec.task_no !== u._scope_task) continue;
    if (o !== 'global' && o !== 'task' && o !== 'wake' && rec.task_no !== o && rec.wake_id !== o) continue;
    total += Number(rec.effective_tokens) || 0;
  }
  return total - base;
}
function evaluateTokenThreshold(u, cfg) {
  const c = cfg || {};
  const warnPct = Number(c.warn_pct !== undefined ? c.warn_pct : 80);
  const blockPct = Number(c.block_pct !== undefined ? c.block_pct : 100);
  const scope = cScope(c);
  const defaultLimit = Number(c.token_limit || c.limit || 0);
  const limits = c.limits || {};
  const limit = Number(limits[scope] !== undefined ? limits[scope] : defaultLimit);
  const scoped = (scope === 'wake' || scope === 'task') ? Object.assign({}, u, { _scope_task: c.task_no, _scope_wake: c.wake_id }) : u;
  const used = sumTokens(scoped, scope);
  const pct = limit > 0 ? (used / limit) * 100 : 0;
  const base = Object.assign({ level: 'normal', pct, used, warn_pct: warnPct, block_pct: blockPct, scope, threshold: limit, evaluated_total: used, baseline_offset: (u && u.baseline_offset && u.baseline_offset[scope]) || 0, dispatch_blocked: false, blocked: false });
  // 第123条：token 只记录/提示，不因超阈值阻断派发；兼容视图也不再作为派发门
  if (limit > 0 && pct >= blockPct) return Object.assign({}, base, { level: 'warning', over_block_threshold: true, would_block: true, failed_scope: scope });
  if (limit > 0 && pct >= warnPct) return Object.assign({}, base, { level: 'warning', over_warn_threshold: true });
  return base;
}
function safetyValveConfigFile(itemDir) { return path.join(itemDir, 'outbox', 'safety-valve-config.json'); }
function loadSafetyValveConfig(itemDir) {
  return readJson(safetyValveConfigFile(itemDir), {
    schema: 'ai-consensus-safety-valve-config/v1',
    limits: { global: 2000000, task: 500000, wake: 100000 },
    dispatch_rate_per_min: 10, consecutive_failures: 3, warn_pct: 80, block_pct: 100
  });
}
function updateSafetyValveConfig(projectRoot, itemDir, patch, actor) {
  const cur = loadSafetyValveConfig(itemDir);
  const next = Object.assign({}, cur, patch || {}, { schema: 'ai-consensus-safety-valve-config/v1', updated_at: nowIso() });
  writeJson(safetyValveConfigFile(itemDir), next);
  auditLog(projectRoot, 'safety_valve_config_changed', { actor: actor || null, before: cur, after: next });
  return next;
}
function applyAskOnce(projectRoot, itemDir, type, key, text) {
  const f = path.join(itemDir, 'ASK.md');
  let cur = '';
  try { cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; } catch (_) {}
  if (key && cur.includes(key)) return { ok: true, noop: true };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.appendFileSync(f, text + '\n', 'utf8');
  auditLog(projectRoot, 'ask_created', { type, key });
  return { ok: true, noop: false };
}
function resetSafetyValveWithCounters(projectRoot, itemDir, opts) {
  const o = opts || {};
  const sv = loadSafetyValve(itemDir);
  const u = loadTokenUsage(itemDir);
  const combined = !!o.resetCounters;
  const scope = o.scope || 'global';
  const before = { blocked: sv.blocked, reset_epoch: sv.reset_epoch || 0, baseline: (u.baseline_offset && u.baseline_offset[scope]) || 0 };
  if (combined) {
    u.baseline_offset = u.baseline_offset || {};
    const scoped = (scope === 'wake' || scope === 'task') ? Object.assign({}, u, { _scope_task: o.task_no, _scope_wake: o.wake_id }) : u;
    u.baseline_offset[scope] = sumTokens(scoped, scope);
  }
  sv.blocked = false; sv.updated_at = nowIso();
  sv.reset_epoch = (sv.reset_epoch || 0) + 1;
  sv.reblock_epoch = sv.reset_epoch;
  writeJson(safetyValveFile(itemDir), sv);
  if (combined) { u.updated_at = nowIso(); writeJson(tokenUsageFile(itemDir), u); }
  const combinedEvent = {
    actor: o.actor || null, reset_epoch_before: before.reset_epoch, reset_epoch_after: sv.reset_epoch,
    blocked_before: before.blocked, blocked_after: false, counters_unchanged: !combined,
    scope: combined ? scope : null, baseline_offset: u.baseline_offset || {}
  };
  if (combined) auditLog(projectRoot, 'safety_valve_reset_with_counters', combinedEvent);
  else auditLog(projectRoot, 'safety_valve_reset', Object.assign({}, combinedEvent, { counters_unchanged: true }));
  return { ok: true, safety_valve: sv, baseline_offset: u.baseline_offset || {}, reset_epoch: sv.reset_epoch };
}
function reblockAfterReset(projectRoot, itemDir, cfg) {
  const c = cfg || {};
  const u = loadTokenUsage(itemDir);
  const sv = loadSafetyValve(itemDir);
  const scopes = c.scope ? [c.scope] : ['wake', 'task', 'global'];
  let th = null;
  for (const scope of scopes) {
    if (scope === 'wake' && !c.wake_id) continue;
    if (scope === 'task' && !c.task_no) continue;
    th = evaluateTokenThreshold(u, Object.assign({}, c, { scope }));
    if (th.level === 'blocked') break;
    th = null;
  }
  if (!th) return { ok: true, blocked: false, threshold: evaluateTokenThreshold(u, c) };
  const reblockEpoch = sv.reblock_epoch || sv.reset_epoch || 0;
  const askKey = `(${reblockEpoch},${th.failed_scope},${th.scope},${th.scope === 'wake' ? c.wake_id : (th.scope === 'task' ? c.task_no : 'global')})`;
  sv.reblock_events = sv.reblock_events || {};
  const firstForEpoch = !sv.reblock_events[askKey];
  sv.blocked = true; sv.epoch = (sv.epoch || 0) + 1; sv.updated_at = nowIso(); sv.reason = 'SAFETY_REBLOCKED_AFTER_RESET';
  sv.reblock_events[askKey] = { epoch: sv.epoch, at: nowIso() };
  writeJson(safetyValveFile(itemDir), sv);
  if (firstForEpoch) auditLog(projectRoot, 'safety_valve_reblocked_after_reset', { epoch: sv.epoch, reblock_epoch: reblockEpoch, failed_scope: th.failed_scope, scope: th.scope, pct: th.pct, ask_key: askKey });
  applyAskOnce(projectRoot, itemDir, 'safety_valve_reblocked_review', askKey,
    `- [${nowIso()}] safety_valve_reblocked_review key=${askKey} 安全阀 reset 后仍超阈；请 --reset-counters --scope ${th.scope} --confirm --actor <user> 或调高阈值。`);
  return { ok: true, blocked: true, threshold: th, epoch: sv.epoch };
}
// ---------- M4/M4b/M10 派发闸门、cooldown 有界重试与完成后同锁自动认领 ----------
function checkDispatchGate(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir;
  const nowMs = o.nowMs || Date.now();
  if (o.stopCheck && o.stopCheck()) return { ok: false, reason: 'STOP', wake: '过期' };
  if (loadSafetyValve(itemDir).blocked || isSafetyBlocked(projectRoot)) return { ok: false, reason: 'PAUSED_SAFETY', wake: '额度暂停' };
  const rec = o.rec || (itemDir && o.task_no && o.wake_id ? getExecutionState(itemDir, o.task_no, o.wake_id) : null);
  if (rec) {
    if (rec.state === 'NEEDS_USER' || rec.conflict_unresolved) return { ok: false, reason: 'NEEDS_USER', wake: '待用户' };
    if (rec.state === 'PENDING_CONFLICT') return { ok: false, reason: 'PENDING_CONFLICT', wake: '待接' };
    if (rec.next_dispatch_blocked) return { ok: false, reason: rec.next_dispatch_blocked, wake: '额度暂停' };
    if (rec.desync_hold) return { ok: false, reason: 'STATE_DESYNC_REVIEW', wake: '待用户' };
    if (o.cooldownMs && rec.last_dispatched_at && nowMs - parseMs(rec.last_dispatched_at) < o.cooldownMs) {
      const retryCount = Number(rec.retry_count || 0);
      if (retryCount >= (o.maxRetries || 3)) return { ok: false, reason: 'RETRY_WAIT_EXHAUSTED', wake: '待用户', retry_count: retryCount };
      return { ok: false, reason: 'RETRY_WAIT', wake: '待接', retry_count: retryCount };
    }
  }
  if (o.cooldownMs && o.agent && o.cooldownState && o.cooldownState[o.agent] && nowMs - parseMs(o.cooldownState[o.agent]) < o.cooldownMs) {
    return { ok: false, reason: 'RETRY_WAIT', wake: '待接', retry_count: Number((rec && rec.retry_count) || 0) };
  }
  return { ok: true, reason: null };
}
function enterRetryWait(projectRoot, itemDir, { task_no, wake_id, nowMs, maxRetries }) {
  const s = loadExecutionState(itemDir), k = stateKey(task_no, wake_id), rec = s.states[k];
  if (!rec) return { ok: false, error: 'state_missing' };
  const next = Number(rec.retry_count || 0) + 1;
  if (next > (maxRetries || 3)) return escalateRetryWaitExhausted(projectRoot, itemDir, { task_no, wake_id, nowMs });
  rec.state = 'RETRY_WAIT'; rec.retry_count = next; rec.retry_wait_since = new Date(nowMs || Date.now()).toISOString(); rec.updated_at = nowIso();
  saveExecutionState(itemDir, s);
  auditLog(projectRoot, 'retry_wait_entered', { task_no, wake_id, retry_count: next, max_retries: maxRetries || 3 });
  return { ok: true, state: 'RETRY_WAIT', retry_count: next, rec };
}
function escalateRetryWaitExhausted(projectRoot, itemDir, { task_no, wake_id, nowMs }) {
  const s = loadExecutionState(itemDir), k = stateKey(task_no, wake_id), rec = s.states[k];
  if (rec) { rec.state = 'NEEDS_USER'; rec.retry_wait_exhausted = true; rec.updated_at = nowIso(); saveExecutionState(itemDir, s); }
  const key = `(${task_no},${wake_id},retry_wait_exhausted)`;
  applyAskOnce(projectRoot, itemDir, 'retry_wait_exhausted', key,
    `- [${nowIso()}] retry_wait_exhausted task_no=${task_no} wake_id=${wake_id} key=${key} 冷却重试≤${3}次耗尽；请 --resume-task ${task_no} --wake-id ${wake_id} --confirm --actor <user>。`);
  auditLog(projectRoot, 'retry_wait_exhausted', { task_no, wake_id, ask_key: key });
  return { ok: true, state: 'NEEDS_USER', error: 'RETRY_WAIT_EXHAUSTED', ask_key: key, rec };
}
// M4b/M10.5 完成确认 + 释放 AI busy + 读队列 CAS 认领（返回待启动的下一项，不在此函数内启 CLI）。
// 锁边界：调用方（worker 消费成功尾部）必须把本调用包进全局 secretary.lock（withSecretaryLock），
// 保证「完成确认→释放 busy→读队列→CAS 认领」在同一 secretary.lock 临界区；本函数自身不持锁。
function completeWorkerAndAutoClaim(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, agent = o.owner_agent || o.agent;
  const taskNo = o.task_no, wakeId = o.wake_id, nextWakeId = o.next_wake_id;
  const gate = checkDispatchGate(Object.assign({}, o, { task_no: taskNo, wake_id: wakeId }));
  // ④ 先检查 STOP/关闭/安全阀：阻断则不做任何 queued→claimed CAS
  if (!gate.ok && ['STOP', 'PAUSED_SAFETY'].includes(gate.reason)) {
    // 已 claimed 未 DISPATCHED 项同事务回退
    const q = loadQueue(projectRoot);
    const rolled = [];
    for (const item of q.items) {
      if (item.status !== 'claimed' || item.owner_agent !== agent || item.dispatched_at) continue;
      // OR 判定：execution-state 有 dispatch_confirmed_at/worker_pid/worker_job_id 任一即属在途，不回退
      const esRec = itemDir ? getExecutionState(itemDir, item.task_no, item.wake_id) : null;
      if ((esRec && (esRec.dispatch_confirmed_at || esRec.worker_pid || esRec.worker_job_id)) || item.dispatch_confirmed_at || item.worker_pid || item.worker_job_id) continue;
      item.previous_claimed_at = item.claimed_at;
      item.claimed_at = null; item.claimed_by = null; item.status = 'queued';
      item.paused_by_safety_valve = true; item.paused_from_claim = true; item.last_error = 'PAUSED_SAFETY';
      item.safety_valve_epoch = (loadSafetyValve(itemDir).epoch || 0);
      item.version += 1; rolled.push(item.queue_id);
    }
    if (rolled.length) { saveQueue(projectRoot, q); auditLog(projectRoot, 'queue_paused_by_safety_valve', { count: rolled.length, queue_ids: rolled, reason: gate.reason }); }
    return { ok: true, claimed: null, blocked: gate.reason, rolled_back: rolled };
  }
  // ⑤b 全局/agent 级闸门阻断时一律不认领（cooldown RETRY_WAIT 期间同 agent 所有队列项不认领、≤3 耗尽转 NEEDS_USER）；
  //    本 task 局部态（NEEDS_USER/PENDING_CONFLICT/STATE_DESYNC_REVIEW）只停本 task，不阻断其他 task 的队列认领。
  if (!gate.ok && !['NEEDS_USER', 'PENDING_CONFLICT', 'STATE_DESYNC_REVIEW'].includes(gate.reason)) {
    return { ok: true, claimed: null, blocked: gate.reason, rolled_back: [] };
  }
  // ② 当前 WAKE 已接 + 状态 APPLIED
  if (itemDir && taskNo && wakeId && o.markApplied !== false) {
    transitionState(projectRoot, itemDir, { task_no: taskNo, wake_id: wakeId, to: 'APPLIED', confirmField: 'status_confirmed_at' });
  }
  // ③ AI busy 释放由父进程（worker.js applyWorkerEvent 的 claimOnce）在本锁临界区内先行完成；
  //    子进程已不再提前释放（F7，Trae §9.2），本函数自身不释放 busy、只做读队列→CAS 认领
  // ⑤ 读该 agent queued FIFO、paused=false，CAS queued→claimed
  const claim = claimNextQueued(projectRoot, { owner_agent: agent, nowMs: o.nowMs, expectedWake: o.expectedWake, excludes: o.excludes });
  if (!claim.ok) return { ok: true, claimed: null, reason: claim.error };
  const item = claim.item;
  // ⑥ 写下一 execution-state=DISPATCHED（含 queue_id），不再写 QUEUED
  if (itemDir) {
    initState(projectRoot, itemDir, { task_no: item.task_no, wake_id: item.wake_id, state: 'DISPATCHED', queue_id: item.queue_id, owner_agent: agent, next_wake_id: nextWakeId || null });
    transitionState(projectRoot, itemDir, { task_no: item.task_no, wake_id: item.wake_id, from: 'DISCOVERED', to: 'DISPATCHED', intentField: 'dispatch_intent_at', confirmField: 'dispatch_confirmed_at', patch: { queue_id: item.queue_id, owner_agent: agent } });
  }
  auditLog(projectRoot, 'm4b_auto_claimed', { queue_id: item.queue_id, task_no: item.task_no, wake_id: item.wake_id, owner_agent: agent, version: item.version, tx: o.tx || null });
  return { ok: true, claimed: item, blocked: null };
}
// M10.6 重启扫描非终态并按「已确认副作用」恢复
function reconcileExecutionState(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, nowMs = o.nowMs || Date.now();
  const s = loadExecutionState(itemDir);
  const summary = { recovered: [], conflicted: [], applied: 0 };
  for (const rec of Object.values(s.states || {})) {
    if (TERMINAL_STATES.includes(rec.state)) continue;
    if (rec.state === 'RESULT_STAGED' && rec.stage_file_sha256) {
      const env = loadEnvelope(itemDir, rec.wake_id);
      const rp = env.reports.find((x) => x.round === rec.round);
      if (rp && rp.body_sha256 === rec.stage_file_sha256) {
        rec.state = 'APPLYING'; rec.apply_intent_at = rec.apply_intent_at || nowIso();
        rec.apply_target_before_sha256 = rec.apply_target_before_sha256 || null;
        summary.recovered.push({ task_no: rec.task_no, wake_id: rec.wake_id, to: 'APPLYING' });
      }
    } else if (rec.state === 'APPLYING') {
      const env = loadEnvelope(itemDir, rec.wake_id);
      const rp = env.reports.find((x) => x.round === rec.round && x.applied);
      const target = rp && rp.expected_file ? path.join(itemDir, rp.expected_file) : null;
      const curHash = target && fs.existsSync(target) ? sha256(fs.readFileSync(target)) : null;
      if (curHash && rec.apply_expected_after_sha256 && curHash === rec.apply_expected_after_sha256) {
        rec.state = 'APPLIED'; rec.apply_confirmed_at = nowIso(); rec.apply_actual_after_sha256 = curHash; summary.applied++;
      } else if (rec.apply_target_before_sha256 && curHash === rec.apply_target_before_sha256) {
        summary.recovered.push({ task_no: rec.task_no, wake_id: rec.wake_id, to: 'APPLYING_RETRY' });
      } else if (curHash && rec.apply_target_before_sha256 && curHash !== rec.apply_target_before_sha256) {
        rec.state = 'PENDING_CONFLICT'; rec.conflict_unresolved = true; summary.conflicted.push({ task_no: rec.task_no, wake_id: rec.wake_id });
      }
    } else if (rec.state === 'DISPATCHED' || rec.state === 'RUNNING') {
      const w = inspectWorker(itemDir, { task_no: rec.task_no, wake_id: rec.wake_id, next_wake_id: rec.next_wake_id }, nowMs);
      if (w.state === 'failed' && !w.rec.worker_pid) {
        rec.state = rec.queue_id ? 'QUEUED' : 'DISCOVERED'; delete rec.dispatch_confirmed_at; delete rec.worker_pid; delete rec.worker_job_id;
        auditLog(projectRoot, 'spawn_failed_rollback', { task_no: rec.task_no, wake_id: rec.wake_id, to: rec.state });
        summary.recovered.push({ task_no: rec.task_no, wake_id: rec.wake_id, to: rec.state });
      } else if (w.state === 'alive') {
        if (rec.state === 'DISPATCHED') { rec.state = 'RUNNING'; rec.run_confirmed_at = nowIso(); }
      } else if (w.state === 'window' || w.state === 'unknown') {
        // 启动窗口/不明：保留 DISPATCHED 意图等待窗口，不回退不写 ASK
      } else if (w.state === 'none' && !rec.dispatch_confirmed_at && !rec.worker_pid && !rec.worker_job_id) {
        rec.state = rec.queue_id ? 'QUEUED' : 'DISCOVERED';
        summary.recovered.push({ task_no: rec.task_no, wake_id: rec.wake_id, to: rec.state });
      }
    }
    rec.updated_at = nowIso();
  }
  saveExecutionState(itemDir, s);
  return summary;
}
// M3 全量安全校验后 stage（多块整批拒收，不写最终目标）
function stageFileBlocks(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot, itemDir = o.itemDir, stdout = o.stdout || '';
  const wr = require('./writer');
  const parsed = wr.parseFileBlocks(stdout, { limits: o.limits });
  if (!parsed.ok) {
    try {
      const rej = path.join(itemDir, 'outbox', 'rejected');
      fs.mkdirSync(rej, { recursive: true });
      fs.writeFileSync(path.join(rej, `rejected-${Date.now()}.txt`), Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8'));
    } catch (_) {}
    auditLog(projectRoot, parsed.error === 'status_marker_missing' || parsed.error === 'no_block' ? 'report_truncated' : 'report_blocks_rejected', { error: parsed.error });
    return { ok: false, error: parsed.error, blocks: [] };
  }
  const results = [];
  for (const b of parsed.blocks) {
    const v = validateRelTarget(b.file, o.allowedFiles);
    if (!v.ok) { auditLog(projectRoot, 'report_target_unknown', { target: b.file, error: v.error }); return { ok: false, error: 'report_target_unknown', detail: v.error, blocks: [] }; }
    const r = stageReport(projectRoot, itemDir, {
      task_no: o.task_no, wake_id: o.wake_id, expected_file: b.file, agent: o.agent,
      cli_name: o.cli_name, body: b.body, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8'), round: o.round
    });
    results.push(r);
    if (!r.ok && !r.conflict) return { ok: false, error: r.error, staged: results };
  }
  return { ok: results.every((r) => r.ok), staged: results, blocks: parsed.blocks };
}

module.exports = {
  STATE_SCHEMA, QUEUE_SCHEMA, REG_SCHEMA, MAIN_STATES, SIDE_STATES, TERMINAL_STATES, FILE_LIMITS,
  resolveConstructionAgent, resolveSummarizer, auditLog,
  loadSafetyValve, isSafetyBlocked, setSafetyValve, loadTokenUsage, effectiveTokens, canonicalRecordKey, recordTokenUsage, sumTokens, evaluateTokenThreshold, loadSafetyValveConfig, updateSafetyValveConfig, resetSafetyValveWithCounters, reblockAfterReset, applyAskOnce,
  loadQueue, saveQueue, enqueuePending, claimNextQueued, markQueuedDispatched, rollbackClaim, pauseClaimedForSafety, recoverQueue, resumeQueue, resumeTask,
  loadExecutionState, saveExecutionState, getExecutionState, initState, transitionState, markNextBlocked, resumeNext, executionStateHash, wakeStateFor, stateKey, stateFile,
  loadRegistry, registerWorker, updateWorkerRecord, workerHeartbeat, inspectWorker,
  loadEnvelope, saveEnvelope, stageReport, applyStagedReport, filePolicy, validateRelTarget, resultMarker, reportNeedsConflict, reevaluatePendingConflicts,
  checkDispatchGate, enterRetryWait, escalateRetryWaitExhausted, completeWorkerAndAutoClaim, reconcileExecutionState, stageFileBlocks,
  secretaryLockPath, acquireSecretaryLock, releaseSecretaryLock, withSecretaryLock
};