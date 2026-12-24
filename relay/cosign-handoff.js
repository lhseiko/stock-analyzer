'use strict';
// relay/cosign-handoff.js — W7 汇总完成→会签交接自动闭环（同步/异步/扫描共用唯一入口）
const fs = require('fs');
const path = require('path');
const audit = require('./audit');
const sc = require('./scanner');
const wr = require('./writer');
const rr = require('./review-roster');
const ar = require('./agent-roster');

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }
function seenLedgerPath(outboxDir) { return path.join(outboxDir, 'plan-skip-seen.json'); }
function readSeenLedger(outboxDir) {
  try {
    const f = seenLedgerPath(outboxDir);
    if (!exists(f)) return { version: 1, keys: {} };
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!doc || typeof doc !== 'object' || !doc.keys || typeof doc.keys !== 'object') return { version: 1, keys: {} };
    return doc;
  } catch (_) { return { version: 1, keys: {} }; }
}
function writeSeenLedger(outboxDir, doc) {
  try {
    audit.ensureDir(outboxDir);
    audit.writeAtomic(seenLedgerPath(outboxDir), JSON.stringify(doc || { version: 1, keys: {} }, null, 2));
    return true;
  } catch (_) { return false; }
}
// 跨运行持久去重账本：首次计入返回 isNew=true；重复返回 isNew=false。账本损坏按空处理，不阻断主流程。
function markSeen(outboxDir, key, meta) {
  try {
    if (!outboxDir || !key) return { isNew: true };
    const doc = readSeenLedger(outboxDir);
    if (doc.keys[key]) {
      doc.keys[key].last_seen_at = audit.nowIso();
      doc.keys[key].seen_count = (Number(doc.keys[key].seen_count) || 1) + 1;
      writeSeenLedger(outboxDir, doc);
      return { isNew: false, entry: doc.keys[key] };
    }
    doc.keys[key] = Object.assign({ first_seen_at: audit.nowIso(), seen_count: 1 }, meta || {});
    const ok = writeSeenLedger(outboxDir, doc);
    return { isNew: ok, entry: doc.keys[key] };
  } catch (_) { return { isNew: true }; }
}
function logAlertDedup(outboxDir, category, key, rec) {
  try {
    audit.appendJsonl(path.join(outboxDir, 'audit.jsonl'), {
      ts: audit.nowIso(), event: 'cosign_handoff_dedup', dedup: true, category,
      key, error: rec && rec.error ? rec.error : null, agent: rec && rec.agent ? rec.agent : null
    });
  } catch (_) {}
}
function failureDedupeKey(rec) {
  const r = rec || {};
  const parts = [
    'cosign_failure', r.item == null ? '' : String(r.item), r.stage || '', r.error || '',
    r.agent || '', r.phase || '', r.source || '',
    r.line_no == null ? '' : String(r.line_no),
    r.raw == null ? '' : String(r.raw),
    Array.isArray(r.participant_reviewers) ? r.participant_reviewers.join(',') : '',
    Array.isArray(r.cosign_names) ? r.cosign_names.join(',') : ''
  ];
  return audit.sha256(parts.join('|'));
}
function askDedupeKey(text) { return audit.sha256('cosign_ask|' + normAsk(text)); }
function normAsk(text) { return String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(); }
function appendFailure(outboxDir, rec) {
  const key = failureDedupeKey(rec);
  let seen = false;
  try { seen = !!(outboxDir && readSeenLedger(outboxDir).keys[key]); } catch (_) {}
  if (seen) {
    markSeen(outboxDir, key, { type: 'cosign_failure', error: rec && rec.error || null, stage: rec && rec.stage || null });
    logAlertDedup(outboxDir, 'failure', key, rec);
    return true;
  }
  try {
    const L = require('../lib/runtimeBugLedger');
    const root = L.rootFromOutboxDir(outboxDir);
    if (L.hookEnabled(root)) L.recordFailureHook(rec, { source: 'scheduler', component: 'cosign-handoff' });
  } catch (_) {}
  try { audit.appendJsonl(path.join(outboxDir, 'failures.jsonl'), Object.assign({ ts: audit.nowIso() }, rec)); } catch (_) { return false; }
  markSeen(outboxDir, key, { type: 'cosign_failure', error: rec && rec.error || null, stage: rec && rec.stage || null });
  return true;
}
function appendAsk(itemDir, text) {
  const outboxDir = path.join(itemDir, 'outbox');
  const key = askDedupeKey(text);
  let seen = false;
  try { seen = !!readSeenLedger(outboxDir).keys[key]; } catch (_) {}
  if (seen) {
    markSeen(outboxDir, key, { type: 'cosign_ask' });
    logAlertDedup(outboxDir, 'ask', key, { error: null });
    return true;
  }
  try {
    const f = path.join(itemDir, 'ASK.md');
    const pre = exists(f) ? fs.readFileSync(f, 'utf8') : '# ASK\n';
    const block = (pre.endsWith('\n') ? '' : '\n') + '\n## ' + audit.nowIso() + ' · 会签交接\n' + text + '\n';
    audit.writeAtomic(f, pre + block);
  } catch (_) { return false; }
  markSeen(outboxDir, key, { type: 'cosign_ask' });
  return true;
}
function activeCosignRow(text, itemLabel, name) {
  const rows = sc.parseWake(text);
  for (const r of rows) {
    if (!r.ok) continue;
    if (r.item !== itemLabel || r.reason !== '评审') continue;
    if (!sc.targetIncludes(r, name)) continue;
    if (!/会签/.test(r.note || '')) continue;
    if (r.state === '待接' || r.state === '派发中') return r;
  }
  return null;
}

function refreshActiveRow(text, lineNo, time, basis) {
  const lines = String(text || '').split('\n');
  const i = Number(lineNo) - 1;
  if (!Number.isInteger(i) || i < 0 || i >= lines.length) return { ok: false, error: 'line_not_found' };
  const cr = lines[i].endsWith('\r');
  const raw = cr ? lines[i].slice(0, -1) : lines[i];
  const cols = sc.splitWakeLine(raw);
  if (cols.length < 6) return { ok: false, error: 'columns_lt_6' };
  const before = cols.slice(0, 6).join(' | ');
  cols[0] = time;
  cols[5] = basis;
  const after = cols.slice(0, 6).join(' | ');
  lines[i] = cols.join(' | ') + (cr ? '\r' : '');
  return { ok: true, text: lines.join('\n'), changed: before !== after };
}

// 返回 {ok, required, unsigned, wantChange, written:[{name,lineNo}], reused:[{name,lineNo}], errors}
function ensureCosignWakes(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot;
  if (!projectRoot || o._inSecretaryLock) return ensureCosignWakesInner(o);
  let locked;
  try {
    const S = require('./scheduler-v16');
    locked = S.withSecretaryLock(projectRoot, 'cosign-handoff:' + (o.source || 'scan') + ':' + process.pid,
      () => ensureCosignWakesInner(Object.assign({}, o, { _inSecretaryLock: true })), { leaseMs: 5 * 60 * 1000 });
  } catch (e) {
    locked = { ok: false, error: 'secretary_lock_error:' + (e && e.message ? e.message : String(e)), locked: false };
  }
  if (locked && locked.locked === false) {
    const err = 'secretary_lock_busy';
    const task = o.task || {};
    const outboxDir = task.itemDir ? path.join(task.itemDir, 'outbox') : null;
    if (outboxDir) appendFailure(outboxDir, { item: task.itemNo || null, error: err, stage: 'cosign_handoff', source: o.source || 'scan_reconcile', detail: locked.error || null });
    if (task.itemDir && !o.dryRun) appendAsk(task.itemDir, '会签交接未执行：全局秘书锁忙（secretary_lock_busy），已 fail-closed，待下一触发点重试，不会假装已交接。');
    const auditObj = o.auditObj || (outboxDir ? audit.createAudit(outboxDir) : null);
    if (auditObj) { try { auditObj.log('cosign_handoff_failed', { source: o.source || 'scan_reconcile', error: err, lock_error: locked.error || null }); } catch (_) {} }
    return { ok: false, error: err, locked: false, required: [], unsigned: [], wantChange: [], want_change: [], written: [], reused: [], errors: [{ error: err }] };
  }
  return locked;
}

function ensureCosignWakesInner(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot;
  const task = o.task;
  const status = o.status || sc.readStatus(path.join(task.itemDir, 'STATUS.md'));
  const f07 = o.f07 || path.join(task.itemDir, '07-最终方案.md');
  const auditObj = o.auditObj || audit.createAudit(path.join(task.itemDir, 'outbox'));
  const source = o.source || 'scan_reconcile';
  const nowIso = audit.nowIso(o.now ? new Date(o.now) : undefined);
  if (!exists(f07)) {
    const err = '07_missing';
    appendFailure(path.join(task.itemDir, 'outbox'), { item: task.itemNo, error: err, stage: 'cosign_handoff', source });
    if (!o.dryRun) appendAsk(task.itemDir, '会签交接失败：07-最终方案.md 缺失，无法解析应签名单。');
    return { ok: false, error: err, required: [], unsigned: [], wantChange: [], written: [], reused: [] };
  }
  const txt07 = fs.readFileSync(f07, 'utf8');
  const roster = ar.loadRoster(projectRoot, { noSnapshot: true });
  const resolved = rr.resolveCosignRosterForTask({ statusText: status.raw, txt07, roster, itemDir: task.itemDir });
  if (resolved.ok && resolved.legacy_fallback) auditObj.log('cosign_roster_legacy_fallback', { source, fallback: resolved.legacy_fallback, original_error: resolved.original_error, required: resolved.required });
  if (!resolved.ok) {
    const outboxDir = path.join(task.itemDir, 'outbox');
    const rosterErr = 'cosign_roster_invalid:' + (resolved.error || 'unknown');
    appendFailure(outboxDir, { item: task.itemNo, error: rosterErr, stage: 'cosign_handoff', source, participant_reviewers: resolved.participantReviewers || [], cosign_names: resolved.cosignNames || [] });
    if (!o.dryRun) appendAsk(task.itemDir, '会签交接失败（fail-closed）：' + rosterErr + '\n- 参与方评审方：' + (resolved.participantReviewers || []).join(',') + '\n- 07 会签节：' + (resolved.cosignNames || []).join(','));
    auditObj.log('cosign_handoff_failed', { source, error: rosterErr, required: resolved.required, participant_reviewers: resolved.participantReviewers, cosign_names: resolved.cosignNames });
    return { ok: false, error: rosterErr, required: resolved.required || [], unsigned: [], wantChange: [], written: [], reused: [] };
  }
  const ev = wr.evaluateCosigns(txt07, resolved.required);
  if (ev.wantChange.length) {
    if (!o.dryRun) appendAsk(task.itemDir, '会签有人要改：' + ev.wantChange.join(',') + '；不派会签 WAKE，转汇总方处理。');
    auditObj.log('cosign_want_change_detected', { source, want_change: ev.wantChange, required: resolved.required });
  }
  const written = [];
  const reused = [];
  const errors = [];
  const wakeFile = path.join(task.dialogueDir, 'WAKE.md');
  for (const name of ev.unsigned) {
    if (o.dryRun) { reused.push({ name, lineNo: null, dryRun: true }); continue; }
    let r = { ok: false, error: 'wake_read_failed' };
    let wakeLocked = false;
    const lockOwner = 'cosign-handoff-' + process.pid;
    try {
      const router = require('./router');
      const wl = router.acquireWakeLock(task.dialogueDir, lockOwner);
      if (!wl || !wl.ok) {
        errors.push({ name, error: 'wake_lock_busy' });
        appendFailure(path.join(task.itemDir, 'outbox'), { item: task.itemNo, error: 'wake_lock_busy', stage: 'cosign_handoff', source, agent: name });
        continue;
      }
      wakeLocked = true;
      try {
        const text = exists(wakeFile) ? fs.readFileSync(wakeFile, 'utf8') : '';
        const act = activeCosignRow(text, task.itemLabel, name);
        if (act) {
          const basisNow = router.statusBasisOf(status);
          const refreshed = refreshActiveRow(text, act.lineNo, nowIso, basisNow);
          if (refreshed.ok && refreshed.changed) {
            audit.writeAtomic(wakeFile, refreshed.text);
            auditObj.log('cosign_active_row_refreshed', { source, agent: name, lineNo: act.lineNo, basis: basisNow, time: nowIso });
          }
          r = { ok: true, reused: true, lineNo: act.lineNo, refreshed: !!(refreshed.ok && refreshed.changed) };
        } else {
          const basis = router.statusBasisOf(status);
          const spec = {
            time: nowIso, target: '评审方(' + name + ')', reason: '评审', item: task.itemLabel,
            state: '待接', basis, note: '会签 07-最终方案.md（只签自己一行；依 07 §3.5；source=' + source + '）'
          };
          const added = router.addWakeRowIdempotent(text, spec, { relay: false, summary: '会签交接' });
          if (!added.ok) r = { ok: false, error: added.error || 'wake_add_failed' };
          else if (added.added) {
            audit.writeAtomic(wakeFile, added.text);
            const rows = sc.parseWake(added.text);
            const hit = rows.find((x) => x.ok && x.item === task.itemLabel && x.reason === '评审' && sc.targetIncludes(x, name) && /会签/.test(x.note || ''));
            r = { ok: true, added: true, lineNo: hit ? hit.lineNo : null };
          } else {
            const upd = router.setWakeState(text, added.lineNo, '待接', null);
            if (upd.ok) audit.writeAtomic(wakeFile, upd.text);
            r = { ok: true, reused: true, lineNo: added.lineNo };
          }
        }
      } finally { if (wakeLocked) router.releaseWakeLock(task.dialogueDir, lockOwner); }
    } catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
    if (r.ok && r.added) written.push({ name, lineNo: r.lineNo });
    else if (r.ok) reused.push({ name, lineNo: r.lineNo });
    else { errors.push({ name, error: r.error }); appendFailure(path.join(task.itemDir, 'outbox'), { item: task.itemNo, error: r.error, stage: 'cosign_handoff', source, agent: name }); }
  }
  // 汇总 WAKE 完成判据：每个未签人都有活跃行（written 或 reused）
  const activeNames = new Set(written.concat(reused).map((x) => x.name));
  const ok = errors.length === 0 && ev.unsigned.every((n) => activeNames.has(n));
  const rec = { source, required: resolved.required, unsigned: ev.unsigned, wantChange: ev.wantChange, want_change: ev.wantChange, written, reused, errors, ok };
  auditObj.log('cosign_handoff_reconciled', { source, written: written.length, reused: reused.length, ok, required: resolved.required, unsigned: ev.unsigned, want_change: ev.wantChange, written_rows: written, reused_rows: reused, errors });
  if (!ok && !o.dryRun) appendAsk(task.itemDir, '会签交接未全部成功：失败 ' + JSON.stringify(errors));
  const topError = ok ? undefined : ((errors[0] && errors[0].error) || 'wake_add_failed');
  return Object.assign({ ok }, topError ? { error: topError } : {}, rec);
}

// 实际派发尝试审计：含每人 WAKE 行号 + 结果（CLI dispatched/card/skipped）
function recordDispatchAttempt(auditObj, data) {
  try { auditObj.log('cosign_dispatch_attempted', Object.assign({ source: 'cosign_handoff' }, data || {})); return true; } catch (_) { return false; }
}
function recordDispatchSkipped(auditObj, data) {
  try { auditObj.log('cosign_dispatch_skipped', Object.assign({ source: 'cosign_handoff' }, data || {})); return true; } catch (_) { return false; }
}

module.exports = { ensureCosignWakes, refreshActiveRow, recordDispatchAttempt, recordDispatchSkipped, appendAsk, appendFailure, activeCosignRow, exists, markSeen, readSeenLedger, seenLedgerPath };