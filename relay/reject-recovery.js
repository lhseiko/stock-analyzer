'use strict';
// relay/reject-recovery.js — W8 拒收恢复：精确释放 AI 锁 → 重建活跃会签 WAKE → 退避重派（上限可配）
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');
const st = require('./ai-state');

const DEFAULT_RETRY_MAX = 2;
const DEFAULT_BACKOFF_MS = 30000;

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function retryFile(task) { return path.join(task.itemDir, 'outbox', 'cosign-retries.json'); }
function loadRetries(task) {
  try { return JSON.parse(fs.readFileSync(retryFile(task), 'utf8')) || {}; } catch (_) { return {}; }
}
function saveRetries(task, obj) { ensureDir(path.dirname(retryFile(task))); audit.writeAtomic(retryFile(task), JSON.stringify(obj, null, 2) + '\n'); }
function retryKey(task, agent) { return String(task.itemNo) + ':' + String(agent); }
function clearRetry(task, agent) {
  const all = loadRetries(task); const k = retryKey(task, agent);
  if (all[k]) { delete all[k]; saveRetries(task, all); }
}

function appendFailure(task, rec) {
  try {
    const L = require('../lib/runtimeBugLedger');
    const outboxDir = require('path').join(task.itemDir, 'outbox');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'reject-recovery' });
  } catch (_) {}
  try { audit.appendJsonl(path.join(task.itemDir, 'outbox', 'failures.jsonl'), Object.assign({ ts: audit.nowIso(), item: task.itemNo }, rec)); return true; } catch (_) { return false; }
}
function appendAsk(task, text) {
  try {
    const f = path.join(task.itemDir, 'ASK.md');
    const pre = exists(f) ? fs.readFileSync(f, 'utf8') : '# ASK\n';
    audit.writeAtomic(f, pre.replace(/\s*$/, '') + '\n\n## ' + audit.nowIso() + ' · 会签拒收重试\n' + String(text).replace(/\n\s*$/,'') + '\n');
  } catch (_) {}
}

function lockMatches(lock, wakeId, taskNo, lockId, agent) {
  if (!lock || lock.corrupt) return false;
  if (agent && lock.agent !== agent) return false;
  if (wakeId && lock.wake_id && String(lock.wake_id) !== String(wakeId)) return false;
  if (taskNo && lock.task_no && String(lock.task_no) !== String(taskNo)) return false;
  if (lockId && lock.lock_id !== lockId) return false;
  return true;
}

function reclaimAiLock({ projectRoot, task, agent, wakeId, lockId, now, auditObj, pidAlive, startTime }) {
  const dialogueDir = task.dialogueDir;
  const lock = st.readAiLock(dialogueDir, agent);
  if (!lock) return { ok: true, reclaimed: false, action: 'no_lock', lock_id: null, holder: null };
  const holder = { agent: lock.agent || agent, task_no: lock.task_no || null, wake_id: lock.wake_id || null, lock_id: lock.lock_id || null, worker_pid: lock.worker_pid || null, lease_until: lock.lease_until || null };
  if (!lockMatches(lock, wakeId, task.itemNo, lockId, agent)) {
    // 精确匹配失败：绝不误释同 agent 其他任务锁
    return { ok: false, reclaimed: false, action: 'skipped_lock_mismatch', lock_id: lock.lock_id || null, holder };
  }
  if (!lockId) {
    // 无 lock_id 时仅在 worker 已退出或租约过期时回收
    const until = Date.parse(lock.lease_until || '');
    const expired = !Number.isNaN(until) && (now || Date.now()) >= until;
    const id = lock.worker_pid ? st.checkProcessIdentity(lock.worker_pid, lock.worker_started_at, { pidAlive, startTime }) : { alive: null, reason: 'no_pid' };
    if (!expired && id.alive !== false) return { ok: false, reclaimed: false, action: 'skipped_unverified_fallback', lock_id: lock.lock_id || null, holder, pid: id };
  }
  const rel = st.releaseAiLock(dialogueDir, agent, lock.lock_id);
  return { ok: !!rel.ok, reclaimed: !!rel.ok, action: rel.ok ? 'released' : 'release_failed', lock_id: lock.lock_id || null, holder, error: rel.error || null };
}

// 在失败收尾后调用：记录 cosign_rejected → lock_reclaimed → retry_scheduled
function handleCosignReject(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot;
  const task = o.task;
  const agent = o.agent;
  const reason = o.reason || 'cosign_text_invalid';
  const wakeId = o.wakeId || null;
  const lockId = o.lockId || null;
  const nowMs = o.now !== undefined ? Number(o.now) : Date.now();
  const nowIso = audit.nowIso(new Date(nowMs));
  const auditObj = o.auditObj || audit.createAudit(path.join(task.itemDir, 'outbox'));
  const retryMax = Number.isFinite(Number(o.retryMax)) ? Number(o.retryMax) : DEFAULT_RETRY_MAX;
  const backoffMs = Number.isFinite(Number(o.backoffMs)) ? Number(o.backoffMs) : DEFAULT_BACKOFF_MS;

  auditObj.log('cosign_rejected', {
    agent, wake_id: wakeId, reason, error: o.error || reason, lock_id: lockId,
    lock_holder: (() => { const l = st.readAiLock(task.dialogueDir, agent); return l ? { lock_id: l.lock_id || null, task_no: l.task_no || null, wake_id: l.wake_id || null } : null; })()
  });

  // 先在全局 secretary.lock 临界区内释放，避免与同 agent 新派发双开；拿不到锁也按精确匹配继续清理
  let rc;
  try {
    const S = require('./scheduler-v16');
    const fn = () => reclaimAiLock({ projectRoot, task, agent, wakeId, lockId, now: nowMs, auditObj, pidAlive: o.pidAlive, startTime: o.startTime });
    const locked = S.withSecretaryLock(projectRoot, 'cosign-reject-reclaim:' + (wakeId || agent), fn, { leaseMs: 5 * 60 * 1000 });
    rc = locked.locked === false ? { ok: false, reclaimed: false, action: 'secretary_lock_busy', lock_id: lockId } : locked;
  } catch (_) {
    rc = reclaimAiLock({ projectRoot, task, agent, wakeId, lockId, now: nowMs, auditObj, pidAlive: o.pidAlive, startTime: o.startTime });
  }
  auditObj.log('lock_reclaimed', {
    agent, wake_id: wakeId, lock_id: rc.lock_id || lockId, action: rc.action, reclaimed: !!rc.reclaimed,
    holder: rc.holder || null, error: rc.error || null
  });

  const all = loadRetries(task);
  const k = retryKey(task, agent);
  const cur = all[k] || { count: 0 };
  const nextCount = (Number(cur.count) || 0) + 1;
  const nextRetryAt = new Date(nowMs + Math.max(0, backoffMs)).toISOString();
  let retryScheduled;
  if (nextCount <= retryMax) {
    all[k] = { count: nextCount, last_reject_at: nowIso, next_retry_at: nextRetryAt, reason, wake_id: wakeId };
    saveRetries(task, all);
    const router = require('./router');
    const status = sc.readStatus(path.join(task.itemDir, 'STATUS.md'));
    const basis = router.statusBasisOf(status);
    const wakeFile = path.join(task.dialogueDir, 'WAKE.md');
    const spec = {
      time: nowIso, target: '评审方(' + agent + ')', reason: '评审', item: task.itemLabel, state: '待接', basis,
      note: '会签拒收重试 ' + nextCount + '/' + retryMax + '；拒收原因=' + reason + '；retry_after=' + nextRetryAt + '；wake_id=' + (wakeId || 'none')
    };
    let added = { ok: false, error: 'wake_update_failed' };
    let wakeLocked = false;
    const lockOwner = 'reject-recovery-' + process.pid;
    try {
      const wl = router.acquireWakeLock(task.dialogueDir, lockOwner);
      if (!wl || !wl.ok) added = { ok: false, error: 'wake_lock_busy' };
      else {
        wakeLocked = true;
        try {
          const text = exists(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
          added = router.addWakeRowIdempotent(text, spec, { relay: false, summary: '会签拒收重试' });
          if (added.ok && added.text) audit.writeAtomic(wakeFile, added.text);
        } finally { router.releaseWakeLock(task.dialogueDir, lockOwner); wakeLocked = false; }
      }
    } catch (e) { added = { ok: false, error: e && e.message ? e.message : String(e) }; }
    retryScheduled = { action: 'retry_scheduled', line_no: added.lineNo || null, retry_count: nextCount, retry_max: retryMax, next_retry_at: nextRetryAt, backoff_ms: Math.max(0, backoffMs), ok: !!added.ok, error: added.error || null };
    if (!added.ok) {
      appendFailure(task, { error: 'retry_schedule_failed:' + (added.error || 'unknown'), error_class: 'relay_control', stage: 'cosign_reject_retry', agent, wake_id: wakeId || null, retry_count: nextCount });
      appendAsk(task, '会签拒收重试行写入失败（不假装已重排）：agent=' + agent + '，原因=' + (added.error || 'unknown') + '，重试次数=' + nextCount + '/' + retryMax + '，wake_id=' + (wakeId || 'none'));
    }
    auditObj.log('retry_scheduled', Object.assign({ agent, wake_id: wakeId, reason }, retryScheduled));
  } else {
    all[k] = { count: nextCount, last_reject_at: nowIso, next_retry_at: null, reason, exceeded: true, wake_id: wakeId };
    saveRetries(task, all);
    const router = require('./router');
    const status = sc.readStatus(path.join(task.itemDir, 'STATUS.md'));
    const wakeFile = path.join(task.dialogueDir, 'WAKE.md');
    let lineNo = null;
    let exceedLockOk = true;
    let exceedErr = null;
    const owner2 = 'reject-recovery-' + process.pid;
    try {
      const wl = router.acquireWakeLock(task.dialogueDir, owner2);
      if (!wl || !wl.ok) { exceedLockOk = false; exceedErr = 'wake_lock_busy'; }
      else {
        try {
          const text = exists(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
          const spec = {
            time: nowIso, target: '评审方(' + agent + ')', reason: '评审', item: task.itemLabel, state: '待用户',
            basis: router.statusBasisOf(status), note: '会签拒收重试超限（' + nextCount + '/' + retryMax + '）；转待用户裁决'
          };
          const added = router.addWakeRowIdempotent(text, spec, { relay: false, summary: '会签拒收超限' });
          if (added.ok && added.text) { audit.writeAtomic(wakeFile, added.text); lineNo = added.lineNo || null; }
          else exceedErr = added.error || 'wake_update_failed';
        } finally { router.releaseWakeLock(task.dialogueDir, owner2); }
      }
    } catch (e) { exceedErr = e && e.message ? e.message : String(e); }
    if (exceedErr) appendFailure(task, { error: 'retry_exceeded_wake_failed:' + exceedErr, error_class: 'relay_control', stage: 'cosign_reject_exceeded', agent, wake_id: wakeId || null, retry_count: nextCount });
    appendAsk(task, '会签拒收重试已达上限（' + nextCount + ' 次，agent=' + agent + '，原因=' + reason + '），已转待用户；WAKE 行号=' + (lineNo || '未写入(' + (exceedErr || '未知') + ')'));
    retryScheduled = { action: 'retry_exceeded_ask', line_no: lineNo, retry_count: nextCount, retry_max: retryMax, next_retry_at: null, backoff_ms: 0, ok: !!lineNo, error: exceedErr };
    auditObj.log('retry_scheduled', Object.assign({ agent, wake_id: wakeId, reason }, retryScheduled));
  }
  return { ok: true, retry: retryScheduled, lock: rc };
}

// 从 WAKE 行备注提取 retry_after；未到期返回未来时间
function retryAfterOf(row) {
  const m = /retry_after=(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/.exec(String(row && row.note || ''));
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isNaN(t) ? null : t;
}
function retryCountOf(row) {
  const m = /会签拒收重试\s*(\d+)\s*\//.exec(String(row && row.note || ''));
  return m ? Number(m[1]) : 0;
}

module.exports = { handleCosignReject, reclaimAiLock, retryAfterOf, retryCountOf, clearRetry, DEFAULT_RETRY_MAX, DEFAULT_BACKOFF_MS };